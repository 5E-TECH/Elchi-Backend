import { DynamicModule, Module } from '@nestjs/common';
import { LoggerModule, Params } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { requestContext } from '../context/request-context';
import { scrubAiKeysDeep } from '../ai/ai-key-format';

export interface AppLoggerOptions {
  /** Service name embedded in every log entry. */
  serviceName: string;
  /** Optional level override. Defaults to LOG_LEVEL env or 'info'. */
  level?: string;
}

/**
 * Pino `redact.paths` — barcha servislar uchun yagona ro'yxat (spec shu
 * konstantani tekshiradi). Mavjud bo'lmagan yo'llar no-op.
 *
 * ⚠️ `'*.x'` faqat BIR daraja ichidagi `x` ni ushlaydi (`{ order: { x } }`).
 * nestjs-pino `logger.log({ x }, ctx)` obyektini log qatorining YUQORI
 * darajasiga yoyadi — shuning uchun AI buyurtma PII kalitlari ikkala shaklda
 * ham (`'x'` va `'*.x'`) turibdi.
 *
 * ⚠️ MAXFIYLIK (HD5zOyBp #18): AI buyurtma oqimidagi mijoz ma'lumoti
 * (telefon, qo'shimcha raqam, ism, manzil), rasm base64 va xom/preview
 * buyurtmalar logga CHIQMASIN.
 */
export const PINO_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'password',
  '*.password',
  'token',
  '*.token',
  '*.access_token',
  '*.refresh_token',
  'secret',
  '*.secret',
  '*.api_key',
  '*.apiKey',
  '*.webhook_secret',
  '*.pinfl',
  '*.card_number',
  // AI buyurtma PII (HD5zOyBp) — yuqori daraja + bir daraja ichki.
  'phone_number',
  '*.phone_number',
  'extra_number',
  '*.extra_number',
  'address',
  '*.address',
  'full_address',
  '*.full_address',
  'customer_name',
  '*.customer_name',
  'data_base64',
  '*.data_base64',
  'file_base64',
  '*.file_base64',
  'images',
  '*.images',
  'raw_orders',
  '*.raw_orders',
  'previews',
  '*.previews',
  // AI kalit sozlamasi (be-brief §7): kalit, shifrmatn va muhrlangan konvert.
  'api_key',
  '*.*.api_key',
  'secret_enc',
  '*.secret_enc',
  '*.*.secret_enc',
  'key_envelope',
  '*.key_envelope',
];

/**
 * Pino `hooks.logMethod`: yo'l bo'yicha redaksiyadan tashqari QIYMAT
 * bo'yicha tozalash — chuqur ichki obyekt yoki xato matnidagi
 * `sk-ant-…` ham `sk-ant-[REDACTED]` bo'ladi (be-brief §7).
 */
export function scrubLogArgs(args: unknown[]): unknown[] {
  let changed = false;
  const out = args.map((a) => {
    const s = scrubAiKeysDeep(a);
    if (s !== a) changed = true;
    return s;
  });
  return changed ? out : args;
}

/**
 * Shared Pino configuration used by every service. Centralised here so the
 * log shape stays consistent across the monorepo.
 *
 * - Dev (NODE_ENV !== production): pino-pretty (colourised, single-line)
 * - Prod: raw JSON to stdout (suitable for Loki/Datadog/CloudWatch)
 *
 * Every log line carries:
 *   - `service`     name of the microservice
 *   - `request_id`  taken from x-request-id header (or auto-generated)
 *   - `level`, `time`, `pid`, `hostname` (Pino built-ins)
 */
/**
 * (oFfOWGuo, xavfsizlik P2) Logga yoziladigan URL. Ilgari to'liq `req.url`
 * yozilardi: `/search?q=<telefon>`, `/sms/stop/<token>`, `/scan/<token>`
 * loglarda qolardi.
 *  - query (`?…`) va fragment olib tashlanadi — yo'lning o'zi qoladi;
 *  - yo'ldagi maxfiy token segmenti `***` bilan almashtiriladi:
 *    `/sms/stop/:token`, `/scan/:token`, `/orders/qr-code/:token`,
 *    `/files/signed/:token` (kiZgTybn — smena rasmi havolasi)
 *    (`/v1/…` prefiksi bilan ham).
 */
const LOG_URL_TOKEN_RE =
  /^((?:\/v\d+)?\/(?:sms\/stop|scan|orders\/qr-code|files\/signed))\/[^/]+/i;

/**
 * CRM ulagichi (amoCRM / Bitrix24, 2026-12-06): `/webhooks/crm/<slug>/<kalit>`
 * — kalit yagona himoya (amoCRM xabarlari imzosiz), logda `***`.
 */
const LOG_URL_CRM_WEBHOOK_RE = /^((?:\/v\d+)?\/webhooks\/crm\/[^/]+)\/[^/]+/i;

export function sanitizeLogUrl(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return url;
  const cut = url.search(/[?#]/);
  const path = cut === -1 ? url : url.slice(0, cut);
  return path
    .replace(LOG_URL_TOKEN_RE, '$1/***')
    .replace(LOG_URL_CRM_WEBHOOK_RE, '$1/***');
}

@Module({})
export class AppLoggerModule {
  static forRoot(options: AppLoggerOptions): DynamicModule {
    const isProduction = process.env.NODE_ENV === 'production';
    const level = options.level ?? process.env.LOG_LEVEL ?? 'info';

    const pinoParams: Params = {
      pinoHttp: {
        level,
        // Defense-in-depth PII/secret redaction (Audit observability P1: no
        // redaction was configured). Covers both top-level and one-level-nested
        // sensitive fields in any logged object. Non-existent paths are no-ops.
        redact: {
          paths: [...PINO_REDACT_PATHS],
          censor: '[REDACTED]',
        },
        hooks: {
          logMethod(args, method) {
            return method.apply(this, scrubLogArgs(args));
          },
        },
        // x-request-id roundtrips through gateway → RMQ → service; if absent,
        // generate one so every line still has a correlation key.
        genReqId: (req: IncomingMessage) => {
          const headerId = req.headers['x-request-id'];
          if (typeof headerId === 'string' && headerId.trim()) {
            return headerId.trim();
          }
          if (Array.isArray(headerId) && headerId[0]?.trim()) {
            return headerId[0].trim();
          }
          return randomUUID();
        },
        // mixin runs for EVERY log call — pull trace_id from AsyncLocalStorage
        // so logs originating outside HTTP (RMQ handlers, scheduled jobs)
        // still carry correlation.
        mixin: () => {
          const ctx = requestContext.get();
          return ctx?.traceId ? { trace_id: ctx.traceId } : {};
        },
        customProps: () => ({ service: options.serviceName }),
        // Reduce noise from successful health/metric probes
        customLogLevel: (
          _req: IncomingMessage,
          res: ServerResponse,
          err?: Error,
        ) => {
          if (err || res.statusCode >= 500) return 'error';
          if (res.statusCode >= 400) return 'warn';
          return 'info';
        },
        // Don't dump full HTTP req/res bodies in prod logs
        serializers: {
          req: (req: IncomingMessage & { id?: string }) => ({
            id: req.id,
            method: req.method,
            // (oFfOWGuo) query'siz, token maskalangan (`sanitizeLogUrl`).
            url: sanitizeLogUrl(req.url),
          }),
          res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
        },
        transport: isProduction
          ? undefined
          : {
              target: 'pino-pretty',
              options: {
                colorize: true,
                singleLine: true,
                translateTime: 'SYS:HH:MM:ss.l',
                ignore: 'pid,hostname,req,res,responseTime',
                messageFormat: '{service} | {msg}',
              },
            },
      },
    };

    return {
      module: AppLoggerModule,
      imports: [LoggerModule.forRoot(pinoParams)],
      exports: [LoggerModule],
    };
  }
}
