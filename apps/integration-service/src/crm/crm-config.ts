import { CrmSecretBox, generateCrmInboundToken } from './crm-secret';
import {
  CRM_FIELD_KEYS,
  CRM_RESULT_ACTIONS,
  type CrmFieldMap,
  type CrmProvider,
  type CrmResultAction,
  isCrmProvider,
  type StoredCrmConfig,
} from './crm.types';

/**
 * `crm_config` — kiritishni tekshirish, shifrlash va javob uchun tozalash.
 *
 * Bu yerda HECH QANDAY tarmoq yo'q: faqat shakl va qoidalar. CRM'ga haqiqiy
 * ulanish `POST /integrations/crm/connect-test` da sinaladi.
 */

/** Foydalanuvchiga ko'rinadigan sozlama xatosi (400). */
export class CrmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrmConfigError';
  }
}

/** amoCRM / Kommo domenlari — boshqa host'ga kalit yuborilmaydi. */
const AMO_HOST_RE =
  /^[a-z0-9][a-z0-9-]{0,62}\.(amocrm\.ru|amocrm\.com|kommo\.com)$/;

/**
 * amoCRM manzili: `mebelsavdo.amocrm.ru`, `https://mebelsavdo.amocrm.ru/leads`
 * → `https://mebelsavdo.amocrm.ru`. Faqat amoCRM/Kommo domeni (kalit begona
 * serverga ketmasin).
 */
export function normalizeAmoBaseUrl(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new CrmConfigError('amoCRM manzili kiritilmagan');
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new CrmConfigError("amoCRM manzili noto'g'ri");
  }
  const host = url.hostname.toLowerCase();
  if (!AMO_HOST_RE.test(host) || url.port) {
    throw new CrmConfigError(
      "amoCRM manzili <subdomen>.amocrm.ru, .amocrm.com yoki .kommo.com bo'lishi kerak",
    );
  }
  return `https://${host}`;
}

/**
 * Bitrix24 kiruvchi webhook havolasi: `https://<portal>/rest/<user>/<kalit>/`
 * (oxiridagi usul nomi — `profile.json` va h.k. — kesiladi). Faqat https.
 */
export function normalizeBitrixWebhookUrl(input: unknown): {
  webhook_url: string;
  base_url: string;
} {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new CrmConfigError('Bitrix24 webhook havolasi kiritilmagan');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CrmConfigError("Bitrix24 webhook havolasi noto'g'ri");
  }
  if (url.protocol !== 'https:') {
    throw new CrmConfigError(
      'Bitrix24 havolasi https:// bilan boshlanishi kerak',
    );
  }
  if (url.username || url.password) {
    throw new CrmConfigError(
      "Bitrix24 havolasida login/parol bo'lmasligi kerak",
    );
  }
  const match = /^\/rest\/(\d{1,10})\/([A-Za-z0-9_-]{8,64})(?:\/|$)/.exec(
    url.pathname,
  );
  if (!match) {
    throw new CrmConfigError(
      "Bitrix24 havolasi https://<portal>/rest/<raqam>/<kalit>/ ko'rinishida bo'lishi kerak",
    );
  }
  const origin = `https://${url.host.toLowerCase()}`;
  return {
    webhook_url: `${origin}/rest/${match[1]}/${match[2]}/`,
    base_url: origin,
  };
}

/** Ulanishda CRM ulagichi bormi (amoCRM / Bitrix24) — aks holda `null`. */
export function crmProviderOf(
  integration: { crm_config?: unknown } | null | undefined,
): CrmProvider | null {
  const provider = (integration?.crm_config as { provider?: unknown } | null)
    ?.provider;
  return isCrmProvider(provider) ? provider : null;
}

/** Natija uchun bosqich (`null` — «o'zgartirmaslik»). */
export function crmResultStage(
  cfg: StoredCrmConfig | null | undefined,
  action: string,
): string | null {
  const key = String(action ?? '').toLowerCase() as CrmResultAction;
  if (!(CRM_RESULT_ACTIONS as readonly string[]).includes(key)) return null;
  const stage = cfg?.result_stage_map?.[key];
  return typeof stage === 'string' && stage.trim() ? stage.trim() : null;
}

/** Shu hodisa uchun CRM'ga biror narsa yuboriladimi (bosqich yoki izoh). */
export function crmResultPlanned(
  cfg: StoredCrmConfig | null | undefined,
  action: string,
): boolean {
  const key = String(action ?? '').toLowerCase();
  if (!(CRM_RESULT_ACTIONS as readonly string[]).includes(key)) return false;
  return Boolean(crmResultStage(cfg, key)) || cfg?.add_note === true;
}

/** Bitimdan buyurtma yaratish uchun yetarli sozlama bormi. */
export function crmInboundReady(
  cfg: StoredCrmConfig | null | undefined,
): boolean {
  if (!cfg || !isCrmProvider(cfg.provider)) return false;
  if (!cfg.create_stage_id) return false;
  return cfg.provider === 'amocrm'
    ? Boolean(cfg.token && cfg.pipeline_id)
    : Boolean(cfg.webhook_url);
}

const REF_RE = /^(?:(?:lead|deal|contact)\.[A-Za-z0-9_.]{1,100}|products)$/;
const ID_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const DISTRICT_ID_RE = /^[0-9]{1,19}$/;

function optionalId(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new CrmConfigError(`${label} noto'g'ri`);
  }
  const text = String(value).trim();
  if (!text) return null;
  if (!ID_RE.test(text)) throw new CrmConfigError(`${label} noto'g'ri`);
  return text;
}

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CrmConfigError(`${label} obyekt bo'lishi kerak`);
  }
  return value as Record<string, unknown>;
}

/** Xarita qismlab yangilanadi: `null` / `''` — kalitni o'chiradi. */
function mergeFieldMap(current: CrmFieldMap, input: unknown): CrmFieldMap {
  const patch = plainObject(input, 'field_map');
  const next: CrmFieldMap = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!(CRM_FIELD_KEYS as readonly string[]).includes(key)) {
      throw new CrmConfigError(`field_map: noma'lum maydon «${key}»`);
    }
    const k = key as keyof CrmFieldMap;
    if (value === null || value === undefined || value === '') {
      delete next[k];
      continue;
    }
    if (typeof value !== 'string' || !REF_RE.test(value.trim())) {
      throw new CrmConfigError(`field_map.${key}: CRM maydoni noto'g'ri`);
    }
    next[k] = value.trim();
  }
  return next;
}

function mergeDistrictMap(
  current: Record<string, string>,
  input: unknown,
): Record<string, string> {
  const patch = plainObject(input, 'district_value_map');
  const next: Record<string, string> = { ...current };
  for (const [rawKey, value] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key || key.length > 128) {
      throw new CrmConfigError('district_value_map: CRM qiymati 1–128 belgi');
    }
    if (['__proto__', 'constructor', 'prototype'].includes(key)) {
      throw new CrmConfigError('district_value_map: taqiqlangan kalit');
    }
    if (value === null || value === undefined || value === '') {
      delete next[key];
      continue;
    }
    const id = String(value as string | number).trim();
    if (!DISTRICT_ID_RE.test(id)) {
      throw new CrmConfigError(
        `district_value_map[«${key}»]: Elchi tuman id'si noto'g'ri`,
      );
    }
    next[key] = id;
  }
  if (Object.keys(next).length > 1000) {
    throw new CrmConfigError("district_value_map: 1000 tadan ko'p qiymat");
  }
  return next;
}

function mergeResultStageMap(
  current: Partial<Record<CrmResultAction, string | null>>,
  input: unknown,
): Partial<Record<CrmResultAction, string | null>> {
  const patch = plainObject(input, 'result_stage_map');
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!(CRM_RESULT_ACTIONS as readonly string[]).includes(key)) {
      // «To'landi» (paid) CRM'ga yuborilmaydi — ega qarori.
      throw new CrmConfigError(
        `result_stage_map: «${key}» qo'llab-quvvatlanmaydi (faqat sold, canceled, rollback, waiting)`,
      );
    }
    next[key as CrmResultAction] = optionalId(value, `result_stage_map.${key}`);
  }
  return next;
}

/**
 * Kiritilgan `crm_config` ni BAZA shakliga keltiradi (`existing` bilan
 * birlashtirib). Sir maydonlar shifrlanadi; berilmagani saqlanib qoladi.
 * `inbound_token` foydalanuvchidan QABUL QILINMAYDI — tizim yaratadi
 * (`rotate_inbound_token: true` — yangisi).
 */
export function buildCrmConfigForStorage(
  input: unknown,
  existing: StoredCrmConfig | null,
  box: CrmSecretBox,
): StoredCrmConfig {
  const patch = plainObject(input, 'crm_config');
  const providerInput = patch.provider ?? existing?.provider;
  if (!isCrmProvider(providerInput)) {
    throw new CrmConfigError(
      "crm_config.provider: 'amocrm' yoki 'bitrix24' bo'lishi kerak",
    );
  }
  const provider: CrmProvider = providerInput;
  const sameProvider = existing?.provider === provider;
  const base: StoredCrmConfig = sameProvider
    ? { ...existing }
    : {
        provider,
        base_url: '',
        field_map: {},
        district_value_map: {},
        result_stage_map: {},
        add_note: existing?.add_note ?? true,
        inbound_token: existing?.inbound_token ?? null,
      };
  base.provider = provider;

  if (provider === 'amocrm') {
    if (patch.base_url !== undefined || !base.base_url) {
      base.base_url = normalizeAmoBaseUrl(patch.base_url ?? base.base_url);
    }
    if (
      patch.token !== undefined &&
      patch.token !== null &&
      patch.token !== ''
    ) {
      const token = String(patch.token as string).trim();
      if (token.length < 20 || token.length > 4096 || /\s/.test(token)) {
        throw new CrmConfigError("amoCRM kaliti noto'g'ri");
      }
      base.token = box.encrypt(token);
    }
    if (!base.token) throw new CrmConfigError('amoCRM kaliti kiritilmagan');
    base.webhook_url = null;
  } else {
    if (
      patch.webhook_url !== undefined &&
      patch.webhook_url !== null &&
      patch.webhook_url !== ''
    ) {
      const normalized = normalizeBitrixWebhookUrl(patch.webhook_url);
      base.webhook_url = box.encrypt(normalized.webhook_url);
      base.base_url = normalized.base_url;
    }
    if (!base.webhook_url) {
      throw new CrmConfigError('Bitrix24 webhook havolasi kiritilmagan');
    }
    base.token = null;
  }

  if (patch.pipeline_id !== undefined) {
    base.pipeline_id = optionalId(patch.pipeline_id, 'pipeline_id');
  }
  if (patch.category_id !== undefined) {
    base.category_id = optionalId(patch.category_id, 'category_id');
  }
  if (patch.create_stage_id !== undefined) {
    base.create_stage_id = optionalId(patch.create_stage_id, 'create_stage_id');
  }
  if (patch.field_map !== undefined && patch.field_map !== null) {
    base.field_map = mergeFieldMap(base.field_map ?? {}, patch.field_map);
  }
  if (
    patch.district_value_map !== undefined &&
    patch.district_value_map !== null
  ) {
    base.district_value_map = mergeDistrictMap(
      base.district_value_map ?? {},
      patch.district_value_map,
    );
  }
  if (patch.result_stage_map !== undefined && patch.result_stage_map !== null) {
    base.result_stage_map = mergeResultStageMap(
      base.result_stage_map ?? {},
      patch.result_stage_map,
    );
  }
  if (patch.add_note !== undefined) {
    if (typeof patch.add_note !== 'boolean') {
      throw new CrmConfigError("add_note true yoki false bo'lishi kerak");
    }
    base.add_note = patch.add_note;
  }
  if (patch.bitrix_application_token !== undefined) {
    const value = patch.bitrix_application_token;
    if (value === null || value === '') {
      base.bitrix_application_token = null;
    } else {
      const text = String(value as string).trim();
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(text)) {
        throw new CrmConfigError("Bitrix24 application_token noto'g'ri");
      }
      base.bitrix_application_token = box.encrypt(text);
    }
  }
  if (provider !== 'bitrix24') base.bitrix_application_token = null;
  if (!base.inbound_token || patch.rotate_inbound_token === true) {
    base.inbound_token = box.encrypt(generateCrmInboundToken());
    // Eski havola bilan o'rnatilgan amoCRM webhooki endi ishlamaydi.
    if (existing?.inbound_token) {
      base.webhook_installed_at = null;
    }
  }
  base.add_note = base.add_note ?? true;
  base.field_map = base.field_map ?? {};
  base.district_value_map = base.district_value_map ?? {};
  base.result_stage_map = base.result_stage_map ?? {};
  return base;
}

/** Javob uchun: sirlarsiz, faqat `has_*` belgilari. */
export function sanitizeCrmConfig(
  cfg: StoredCrmConfig | null | undefined,
): Record<string, unknown> | null {
  if (!cfg || typeof cfg !== 'object' || !isCrmProvider(cfg.provider)) {
    return null;
  }
  return {
    provider: cfg.provider,
    base_url: cfg.base_url ?? null,
    pipeline_id: cfg.pipeline_id ?? null,
    category_id: cfg.category_id ?? null,
    create_stage_id: cfg.create_stage_id ?? null,
    field_map: cfg.field_map ?? {},
    district_value_map: cfg.district_value_map ?? {},
    result_stage_map: cfg.result_stage_map ?? {},
    add_note: cfg.add_note ?? true,
    has_token: Boolean(cfg.token),
    has_webhook_url: Boolean(cfg.webhook_url),
    has_inbound_token: Boolean(cfg.inbound_token),
    has_bitrix_application_token: Boolean(cfg.bitrix_application_token),
    webhook_installed: Boolean(cfg.webhook_installed_at),
    webhook_installed_at: cfg.webhook_installed_at ?? null,
    ready: crmInboundReady(cfg),
  };
}
