import {
  PayloadTooLargeException,
  type INestApplication,
} from '@nestjs/common';
import { raw, type NextFunction, type Request, type Response } from 'express';

/**
 * CRM WEBHOOK TANASI — `POST /webhooks/crm/:slug/:token` (amoCRM / Bitrix24).
 *
 * NEGA ALOHIDA PARSER. amoCRM va Bitrix24 `application/x-www-form-urlencoded`
 * yuboradi va ommaviy o'zgarishda (bir nechta bitim + maxsus maydonlar)
 * juftlar soni Express `urlencoded` ning `parameterLimit` (1000) chegarasidan
 * oshib, so'rov bizning kodimizga yetmasdan 413 bo'lardi. Bu yerda tana XOM
 * holda (Buffer) olinadi va integration-service o'zi o'qiydi (o'z
 * cheklovlari bilan, `crm-webhook-parse.ts`).
 *
 * Chegara — 64 KB (CRM xabari kichik; katta tana — suiiste'mol). Faqat
 * `/webhooks/crm/<slug>/<kalit>` shakli: `/webhooks/crm` nomli oddiy ulanish
 * (`POST /webhooks/:slug`, HMAC) umumiy parserda qoladi.
 *
 * ⚠️ `app.init()` dan OLDIN chaqiriladi (`old-mails-body-limit.ts` kabi);
 * funksiya nomi `jsonParser`/`urlencodedParser` EMAS — Nest umumiy
 * parserlarini qo'yishdan to'xtamasin.
 */
export const CRM_WEBHOOK_BODY_LIMIT_BYTES = 64 * 1024;

export const CRM_WEBHOOK_PATHS: string[] = [
  '/webhooks/crm',
  '/v1/webhooks/crm',
];

export function applyCrmWebhookBodyParser(app: INestApplication): void {
  const parse = raw({ type: () => true, limit: CRM_WEBHOOK_BODY_LIMIT_BYTES });
  const crmWebhookRawBody = (
    req: Request & { rawBody?: Buffer },
    res: Response,
    next: NextFunction,
  ): void => {
    // Mount nuqtasidan keyingi qism: `/<slug>/<kalit>` — aynan 2 bo'lak.
    const segments = req.path.split('/').filter(Boolean);
    if (req.method !== 'POST' || segments.length !== 2) {
      next();
      return;
    }
    parse(req, res, (error?: unknown) => {
      if (
        (error as { type?: unknown } | undefined)?.type === 'entity.too.large'
      ) {
        next(new PayloadTooLargeException('CRM xabari juda katta'));
        return;
      }
      if (!error && Buffer.isBuffer(req.body)) {
        req.rawBody = req.body;
      }
      next(error);
    });
  };
  app.use(CRM_WEBHOOK_PATHS, crmWebhookRawBody);
}
