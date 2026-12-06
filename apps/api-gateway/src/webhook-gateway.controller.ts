import {
  Controller,
  GatewayTimeoutException,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Throttle } from '@nestjs/throttler';
import { Public } from './auth/public.decorator';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { firstValueFrom, TimeoutError, timeout } from 'rxjs';
import { CRM_WEBHOOK_BODY_LIMIT_BYTES } from './crm-webhook-body';

/**
 * CRM webhooklari uchun per-IP chegara: amoCRM/Bitrix24 ommaviy o'zgarishda
 * (masalan 50 bitimni bosqichga ko'chirish) bir necha xabarni ketma-ket
 * yuboradi — global 60/daqiqa yetmasdi. `CRM_WEBHOOK_THROTTLE_LIMIT`
 * (sukut 300/daqiqa).
 */
const CRM_WEBHOOK_THROTTLE = {
  default: {
    limit: (() => {
      const n = Number(process.env.CRM_WEBHOOK_THROTTLE_LIMIT);
      return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 300;
    })(),
    ttl: 60_000,
  },
};

interface CrmWebhookReceiveResult {
  ok?: boolean;
  code?: number;
  accepted?: number;
  reason?: string | null;
}

/**
 * Inbound provider webhooks (cargo / post / marketplace callbacks).
 *
 * Deliberately UNAUTHENTICATED at the JWT layer — providers can't carry our
 * tokens. Authenticity is established downstream by HMAC signature in
 * integration-service, using the per-provider secret. The gateway is a thin
 * pass-through: it captures the exact raw bytes (for signature verification)
 * and forwards them with the request headers to integration-service.
 *
 * Secrets never reach the gateway; verification happens where the secret
 * lives. A forged request is logged and rejected by integration-service.
 */
interface WebhookReceiveResult {
  ok?: boolean;
  code?: number;
  reason?: string | null;
}

@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhookGatewayController {
  constructor(
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
  ) {}

  /**
   * CRM ULAGICHI (amoCRM / Kommo, Bitrix24) — maxfiy havola bilan.
   *
   * amoCRM webhooklari IMZOSIZ, Bitrix24'niki faqat `application_token`
   * bilan — shuning uchun havolaning o'zida tasodifiy kalit bor (integration-
   * service doimiy vaqtli solishtiradi). Tana — form-urlencoded yoki JSON,
   * xom holda (`crm-webhook-body.ts`, ≤ 64 KB). Javob tez: bitimlar fonda
   * ishlanadi (amoCRM 2 soniya kutadi).
   *
   * ⚠️ `:slug` (bitta bo'lak) bilan to'qnashmaydi — bu yo'l uch bo'lakli.
   */
  @Public()
  @Throttle(CRM_WEBHOOK_THROTTLE)
  @Post('crm/:slug/:token')
  @ApiOperation({
    summary:
      'Inbound CRM webhook (amoCRM / Bitrix24) — secret URL token, no JWT',
  })
  @ApiParam({ name: 'slug', description: 'CRM integration slug' })
  @ApiParam({ name: 'token', description: 'Secret inbound token' })
  async receiveCrm(
    @Param('slug') slug: string,
    @Param('token') token: string,
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    const raw = Buffer.isBuffer(req.body)
      ? req.body
      : req.rawBody && Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.alloc(0);
    if (raw.length > CRM_WEBHOOK_BODY_LIMIT_BYTES) {
      res.status(413).json({ ok: false, reason: 'payload_too_large' });
      return;
    }
    try {
      const result = await firstValueFrom(
        this.integrationClient
          .send<CrmWebhookReceiveResult>(
            { cmd: 'integration.crm.webhook.receive' },
            {
              slug,
              token,
              raw_body_base64: raw.toString('base64'),
              content_type:
                typeof req.headers['content-type'] === 'string'
                  ? req.headers['content-type']
                  : null,
            },
          )
          .pipe(timeout(10_000)),
      );
      const code = typeof result?.code === 'number' ? result.code : 200;
      res.status(code).json({
        ok: result?.ok ?? false,
        accepted: result?.accepted ?? 0,
        reason: result?.reason ?? null,
      });
    } catch (error) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException('Integration service timeout');
      }
      throw error;
    }
  }

  @Public()
  @Post(':slug')
  @ApiOperation({
    summary: 'Inbound provider webhook (HMAC-verified downstream, no JWT)',
  })
  @ApiParam({ name: 'slug', description: 'Provider integration slug' })
  async receive(
    @Param('slug') slug: string,
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    // Prefer the exact bytes captured by rawBody; fall back to re-serialising
    // the parsed body if rawBody is unavailable (signature may then fail,
    // which is the correct, safe outcome).
    const raw =
      req.rawBody && Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
    }

    const traceId =
      (typeof req.headers['x-request-id'] === 'string'
        ? req.headers['x-request-id']
        : undefined) ?? null;

    try {
      const result = await firstValueFrom(
        this.integrationClient
          .send<WebhookReceiveResult>(
            { cmd: 'integration.webhook.receive' },
            {
              slug,
              raw_body_base64: raw.toString('base64'),
              headers,
              trace_id: traceId,
            },
          )
          .pipe(timeout(10_000)),
      );

      const code = typeof result?.code === 'number' ? result.code : 200;
      res.status(code).json({
        ok: result?.ok ?? false,
        reason: result?.reason ?? null,
      });
    } catch (error) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException('Integration service timeout');
      }
      throw error;
    }
  }
}
