import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { DispatchServiceModule } from './dispatch-service.module';
import {
  RmqService,
  RmqTraceInterceptor,
  initSentry,
  flushSentry,
  registerLiveness,
} from '@app/common';

/**
 * Elchi Tezkor (BE-01 PR-2): dispatch-service — shahar ichidagi yetkazishni
 * taqsimlash servisi (taklif, biriktirish, marshrut, muammolar, pauza
 * kalitlari). Hozircha SKELET: faqat `dispatch.health`; jadvallar va biznes
 * mantiq keyingi epiklarda. Port 3025, navbat `dispatch_queue`
 * (RABBITMQ_DISPATCH_QUEUE), sxema `dispatch_schema`.
 */
async function bootstrap() {
  initSentry({ serviceName: 'dispatch-service' });
  const app = await NestFactory.create(DispatchServiceModule, {
    bufferLogs: true,
  });
  app.enableShutdownHooks();
  app.useLogger(app.get(Logger));
  app.useGlobalInterceptors(new RmqTraceInterceptor());
  process.on('SIGTERM', () => {
    void (async () => {
      await flushSentry();
      await app.close();
      process.exit(0);
    })();
  });
  process.on('SIGINT', () => {
    void (async () => {
      await flushSentry();
      await app.close();
      process.exit(0);
    })();
  });
  const rmqService = app.get<RmqService>(RmqService);

  await rmqService.setupDlqTopology('DISPATCH');
  // (f2Ud5tju) Hybrid app: `inheritAppConfig` siz RMQ handler'larida
  // RmqTraceInterceptor ishlamaydi (trace_id / IP / qurilma yetib bormaydi).
  // Enhancer'lar shu chaqiruvda nusxalanadi: bu yerdan KEYIN qo'shilgan
  // global pipe/filter RMQ'ga ta'sir qilmaydi.
  app.connectMicroservice(rmqService.getOptions('DISPATCH'), {
    inheritAppConfig: true,
  });

  await app.startAllMicroservices();
  registerLiveness(app, 'dispatch-service');
  await app.listen(3025);
}
void bootstrap();
