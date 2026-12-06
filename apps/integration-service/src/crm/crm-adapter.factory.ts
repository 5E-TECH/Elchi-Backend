import { Injectable } from '@nestjs/common';
import { AmoCrmAdapter } from './amocrm.adapter';
import { Bitrix24Adapter } from './bitrix24.adapter';
import type { CrmAdapter, CrmAdapterCredentials } from './crm-adapter';
import { CrmConfigError } from './crm-config';
import { CrmHttpClient } from './crm-http';

/** amoCRM: 7 so'rov/soniya → ~150 ms oraliq. */
export const AMO_MIN_INTERVAL_MS = 150;
/** Bitrix24: 2 so'rov/soniya → 500 ms oraliq. */
export const BITRIX_MIN_INTERVAL_MS = 500;

/**
 * Adapter yaratuvchi — alohida provayder sifatida: testlar soxta adapter
 * beradi, HTTP mock qilinmaydi.
 */
@Injectable()
export class CrmAdapterFactory {
  private readonly allowPrivate =
    String(process.env.INTEGRATION_ALLOW_PRIVATE_HOSTS ?? '').toLowerCase() ===
    'true';

  create(creds: CrmAdapterCredentials): CrmAdapter {
    if (creds.provider === 'amocrm') {
      if (!creds.token) throw new CrmConfigError("amoCRM kaliti yo'q");
      return new AmoCrmAdapter(
        creds.base_url.replace(/\/+$/, ''),
        creds.token,
        new CrmHttpClient({
          minIntervalMs: AMO_MIN_INTERVAL_MS,
          allowPrivate: this.allowPrivate,
        }),
      );
    }
    if (!creds.webhook_url) {
      throw new CrmConfigError("Bitrix24 webhook havolasi yo'q");
    }
    return new Bitrix24Adapter(
      creds.webhook_url,
      new CrmHttpClient({
        minIntervalMs: BITRIX_MIN_INTERVAL_MS,
        allowPrivate: this.allowPrivate,
      }),
    );
  }
}
