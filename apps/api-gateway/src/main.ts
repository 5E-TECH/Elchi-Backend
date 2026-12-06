import { NestFactory } from '@nestjs/core';
import { VersioningType, VERSION_NEUTRAL } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { MicroserviceOptions } from '@nestjs/microservices';
import { Logger } from 'nestjs-pino';
import { ApiGatewayModule } from './api-gateway.module';
import { UzValidationPipe } from './validation/uz-validation.pipe';
import {
  ensureGatewayRealtimeQueue,
  gatewayRealtimeConsumerOptions,
} from './realtime/realtime-consumer.options';
import { requestContextMiddleware } from './context/request-context.middleware';
import {
  applyGatewaySecurityHeaders,
  applyServerTimeouts,
  gatewayCorsDelegate,
  setupGatewaySwagger,
} from './gateway-http.setup';
import { applyOldMailsBodyLimit } from './order-export/old-mails-body-limit';
import { applyCrmWebhookBodyParser } from './crm-webhook-body';
import { CARRIER_SWAGGER_PATH, setupCarrierSwagger } from './carrier-swagger';
import {
  RpcExceptionFilter,
  AllExceptionsFilter,
  RmqService,
  initSentry,
  flushSentry,
  registerMetrics,
  setRmqSignerKind,
} from '@app/common';
import { aiParseStageSeconds } from './ai-order/ai-parse-metrics';
import { aiConfirmAckTotal } from './ai-order/ai-ack-metrics';

async function bootstrap() {
  // Initialise Sentry before app creation so any boot-time errors are captured.
  // No-op if SENTRY_DSN is unset (dev/local).
  initSentry({ serviceName: 'api-gateway' });

  const app = await NestFactory.create<NestExpressApplication>(
    ApiGatewayModule,
    // rawBody: true exposes req.rawBody (Buffer) so inbound provider webhooks
    // can be HMAC-verified against the exact bytes received, before JSON
    // re-serialisation could change them.
    { bufferLogs: true, rawBody: true },
  );

  // (gShYHHGj) Shu jarayon yuborgan requester da'volari `gateway` sifatida
  // imzolanadi; qolgan servislarda sukut — `internal`.
  setRmqSignerKind('gateway');
  app.enableShutdownHooks();
  // Replace the built-in Nest logger with Pino so every line (incl. ones
  // emitted by Nest internals) goes through the structured pipeline.
  app.useLogger(app.get(Logger));

  // API versioning (audit api-design) — NON-BREAKING. URI versioning with both
  // the neutral (un-prefixed) and v1 default versions, so EVERY existing route
  // keeps working at its current path (`/orders`) for the current frontend AND
  // is simultaneously reachable at `/v1/orders`. New/changed endpoints can now
  // opt into `@Version('2')` without touching v1 clients. Raw adapter routes
  // (/health, /metrics) are unaffected — versioning applies to Nest controllers
  // only.
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: [VERSION_NEUTRAL, '1'],
  });

  // Gateway Cloudflare Tunnel ortida ishlaydi. "trust proxy" yoqilganda
  // Express req.ip va rate-limiter X-Forwarded-For / CF-Connecting-IP'dan
  // haqiqiy mijoz IP'sini oladi — tunnel konteyneri IP'sini emas.
  app.set('trust proxy', true);

  // Trace correlation + audit konteksti (f2Ud5tju): x-request-id (yoki yangi
  // UUID) va haqiqiy mijoz IP'si / User-Agent / qurilma. Hammasi pino
  // loglari, chiquvchi RMQ xabarlari (AMQP sarlavhalari) va pastdagi har
  // servisga — u yerda `ActivityLogService.log()` metadata'siga — yetib boradi.
  // IP manbai `ClientIpThrottlerGuard` bilan AYNI (`resolveTrustedClientIp`).
  app.use(requestContextMiddleware);

  // Helmet (HSTS yoqilgan — oFfOWGuo) va CORS (preflight keshi 7200 s,
  // `Retry-After` JS'ga ochiq — oFfOWGuo; localhost faqat dev'da — audit S4).
  // Batafsil: gateway-http.setup.ts.
  applyGatewaySecurityHeaders(app);
  app.enableCors(gatewayCorsDelegate());
  // «Eski pochtalar» eksporti tanasi (10 000 qator) — faqat shu yo'lda.
  applyOldMailsBodyLimit(app);
  // CRM webhooklari (amoCRM / Bitrix24) — xom tana, 64 KB (crm-webhook-body.ts).
  applyCrmWebhookBodyParser(app);

  app.useGlobalPipes(
    // (ZDweRm02) class-validator standart xabarlari — o'zbekcha.
    new UzValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new AllExceptionsFilter(), new RpcExceptionFilter());

  try {
    // (oFfOWGuo) Production'da Swagger o'chiq; `/` endi /api ga yo'naltirilmaydi.
    if (setupGatewaySwagger(app) === 'disabled_in_production') {
      app
        .get(Logger)
        .log('Swagger UI production rejimida o`chirilgan (oFfOWGuo)');
    }
  } catch (error) {
    // Swagger schema xatosi bo'lsa ham API ishlashda davom etadi.
    app.get(Logger).error({ err: error }, 'Swagger initialization failed');
  }

  // Carrier API — tashqi yetkazuvchi uchun ALOHIDA Swagger (faqat /carrier/*).
  // Asosiy Swagger'dan mustaqil: production'da ham aniq yoqilsa ishlaydi.
  try {
    const carrierDocs = setupCarrierSwagger(app);
    app
      .get(Logger)
      .log(
        carrierDocs === 'mounted'
          ? `Carrier API Swagger: /${CARRIER_SWAGGER_PATH}`
          : carrierDocs === 'disabled_no_password'
            ? 'Carrier API Swagger o`chiq: production’da CARRIER_SWAGGER_PASSWORD shart'
            : 'Carrier API Swagger o`chiq (CARRIER_SWAGGER_ENABLED)',
      );
  } catch (error) {
    app
      .get(Logger)
      .error({ err: error }, 'Carrier Swagger initialization failed');
  }

  // Flush pending Sentry events on SIGTERM/SIGINT so the process exits
  // without losing in-flight error reports.
  const shutdown = async () => {
    await flushSentry().catch(() => undefined);
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  // Hybrid RMQ consumer: lets any service push to socket.io clients by emitting
  // { cmd: 'realtime.notify' } to the gateway queue (see realtime.controller).
  const gatewayQueue = process.env.RABBITMQ_GATEWAY_QUEUE;
  // (rWdLuoP3) Handlerlar xabarni o'zi ack qiladi — `noAck: false`
  // (realtime-consumer.options.ts).
  if (gatewayQueue) {
    // Yangi RabbitMQ'da navbatni hech kim yaratmaydi (`noAssert: true`) —
    // yo'q bo'lsa shu yerda bir marta yaratiladi; mavjudiga tegilmaydi.
    // Broker yetib bo'lmasa boot yiqilmaydi: transport o'zi qayta ulanadi.
    try {
      const status = await ensureGatewayRealtimeQueue(
        process.env.RABBITMQ_URI!,
        gatewayQueue,
      );
      if (status === 'created') {
        app.get(Logger).log(`Gateway navbati yaratildi: ${gatewayQueue}`);
      }
    } catch (error) {
      // nestjs-pino: oxirgi argument — context; matn `msg` ga tushishi uchun.
      app
        .get(Logger)
        .warn(
          { err: error },
          `Gateway navbati (${gatewayQueue}) tekshirilmadi — yo'q bo'lsa realtime hodisalar kelmaydi`,
          'GatewayRealtimeQueue',
        );
    }
    app.connectMicroservice<MicroserviceOptions>(
      gatewayRealtimeConsumerOptions(process.env.RABBITMQ_URI!, gatewayQueue),
    );
    await app.startAllMicroservices();
  }

  /**
   * (BOT-3a) Telegram webhook update'lari alohida `NOTIFICATION_BOT`
   * navbatiga ketadi. Navbatni notification-service (iste'molchi) yaratadi;
   * u hali ko'tarilmagan bo'lsa (bir vaqtda deploy, yangi broker) gateway
   * yuborgan update JIM yo'qolardi — shuning uchun gateway ham ayni
   * argumentlar bilan e'lon qiladi. Xato deploy'ni to'xtatmaydi.
   */
  /**
   * (AI ack B1) ai-service TEZ navbati (`AI_FAST`). Iste'molchi — ai-service
   * (avval deploy qilinadi); u hali yangilanmagan bo'lsa ham navbat mavjud
   * bo'lsin — xabar JIM yo'qolmasin (ai-confirm baribir 503 qaytaradi,
   * buyurtma yaratilmaydi). `ensureQueue` xatoni o'zi faqat log qiladi.
   */
  await app.get(RmqService).ensureQueue('AI_FAST');

  try {
    await app.get(RmqService).ensureQueue('NOTIFICATION_BOT');
  } catch (error) {
    app
      .get(Logger)
      .warn(
        { err: error },
        "NOTIFICATION_BOT navbati e'lon qilinmadi — notification-service yaratadi",
        'NotificationBotQueue',
      );
  }

  // «AI kalit va modellar» (be-brief §6.1): `ai_config_queue` publisher
  // tomonida ham e'lon qilinadi (ayni argumentlar: DLX'siz, TTL 8 s).
  // ⚠️ Deploy tartibi: ai-service OLDIN.
  try {
    await app.get(RmqService).ensureQueue('AI_CONFIG');
  } catch (error) {
    app
      .get(Logger)
      .warn(
        { err: error },
        "AI_CONFIG navbati e'lon qilinmadi — ai-service yaratadi",
        'AiConfigQueue',
      );
  }

  // Prometheus metrics: /metrics + request histogram + process/GC defaults.
  // (oFfOWGuo) /metrics faqat `Authorization: Bearer <METRICS_TOKEN>` bilan;
  // production'da token yo'q bo'lsa 404 (tunnel orqali ochiq edi).
  // Registered before listen so the middleware wraps all routes.
  // WHMAIqyo #5: ai-parse bosqichlari histogrammasi (p50/p95).
  // (AI ack S7) ai-confirm ack darvozasi hisoblagichi.
  registerMetrics(app, 'api-gateway', [aiParseStageSeconds, aiConfirmAckTotal]);

  // AWS va Docker interfeyslari uchun 0.0.0.0 majburiy
  const port = Number(process.env.PORT || 3004);
  await app.listen(port, '0.0.0.0');
  // (oFfOWGuo) keepAlive 75 s / headers 76 s — cloudflared'dan uzunroq.
  applyServerTimeouts(app.getHttpServer());

  app.get(Logger).log(`Gateway is running on: http://localhost:${port}/api`);
}
bootstrap();
