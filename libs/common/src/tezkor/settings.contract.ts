import { Roles } from '../../enums';
import {
  checkCityCalendarPayload,
  checkCityCutoffPayload,
  type CitySettingsPayloadCheck,
} from './city-calendar';

/**
 * ELCHI TEZKOR — DEPLOY'SIZ SOZLAMALAR (BE-01, TZ v0.2 AD-02…AD-05).
 *
 * Jadval: `order_schema.tezkor_settings` (migratsiya 1716000000305), egasi —
 * order-service. Har guruhning BITTA faol (`is_active`) versiyasi bor
 * (partial UNIQUE); o'zgarish faqat 2 bosqichli tasdiq orqali:
 *
 *   POST /tezkor/admin/settings/:group (admin)
 *     → order `order.tezkor.settings.propose` (guruh + payload tekshiruvi)
 *     → finance `approval_request(kind = settings_change)`
 *   POST /tezkor/approvals/:id/approve (BOSHQA admin)
 *     → finance bajaruvchisi outbox orqali `order.tezkor.settings.apply`
 *     → yangi versiya faol, eskisi `is_active = false` (tarixda qoladi).
 *
 * `payload` — guruhning TO'LIQ qiymati (qisman yangilash yo'q): taklif
 * qilingan obyekt aynan shunday faol bo'ladi.
 */
export const TEZKOR_SETTINGS_GROUPS = [
  'calendar',
  'cutoff',
  'cash_deadlines',
  'registry',
  'retry',
  'geofence',
  'control_thresholds',
  'sms',
  'storage',
  'pilot',
  'dispatch',
] as const;
export type TezkorSettingsGroup = (typeof TEZKOR_SETTINGS_GROUPS)[number];

export const isTezkorSettingsGroup = (
  value: unknown,
): value is TezkorSettingsGroup =>
  typeof value === 'string' &&
  (TEZKOR_SETTINGS_GROUPS as readonly string[]).includes(value);

/**
 * Qatori yo'q guruhning sukut qiymati (`is_default: true` bilan qaytadi).
 * `pilot` qatori migratsiyada ham yoziladi (1-versiya) — qiymat shu bilan
 * bir xil. Qolgan guruhlar o'z epiklarida to'ldiriladi.
 */
export const TEZKOR_SETTINGS_DEFAULTS: Readonly<
  Record<TezkorSettingsGroup, Readonly<Record<string, unknown>>>
> = Object.freeze({
  calendar: Object.freeze({}),
  cutoff: Object.freeze({}),
  cash_deadlines: Object.freeze({}),
  registry: Object.freeze({}),
  retry: Object.freeze({}),
  geofence: Object.freeze({}),
  control_thresholds: Object.freeze({}),
  sms: Object.freeze({}),
  storage: Object.freeze({}),
  // TZ 4.12: pilotda faqat HQ kuryerlari (`branch_settled` avtomatik).
  pilot: Object.freeze({ hq_couriers_only: true }),
  dispatch: Object.freeze({}),
});

/** `settings_change` so'rovining `entity_type` qiymati. */
export const TEZKOR_SETTINGS_ENTITY_TYPE = 'tezkor_settings';

/** Bitta guruh qiymati (JSON) — eng ko'pi, bayt. */
export const TEZKOR_SETTINGS_PAYLOAD_MAX_BYTES = 16_384;
/** Versiyalar tarixi — sukut va chegara. */
export const TEZKOR_SETTINGS_VERSIONS_LIMIT_DEFAULT = 50;
export const TEZKOR_SETTINGS_VERSIONS_LIMIT_MAX = 200;

/** Sozlamalarni KO'RA oladiganlar (TZ: admin; moliya — o'qish). */
export const TEZKOR_SETTINGS_READ_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.FINANCE,
]);
/** O'zgarish TAKLIF qila oladiganlar (tasdiqni boshqa admin beradi). */
export const TEZKOR_SETTINGS_WRITE_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
]);

/** order-service RMQ buyruqlari (`order.tezkor.settings.*`). */
export const TEZKOR_SETTINGS_CMD = {
  /** Barcha guruhlarning faol qiymati (yo'q bo'lsa — sukut). */
  list: 'order.tezkor.settings.list',
  /** Bitta guruh: faol qiymat + versiyalar tarixi. */
  get: 'order.tezkor.settings.get',
  /** O'zgarish taklifi → finance `approval_request(settings_change)`. */
  propose: 'order.tezkor.settings.propose',
  /**
   * Tasdiqlangan o'zgarishni qo'llash — FAQAT finance outbox chaqiradi
   * (gateway'da marshruti yo'q). `approval_id` bo'yicha idempotent.
   */
  apply: 'order.tezkor.settings.apply',
} as const;

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga ham kiritilgan). */
export const TEZKOR_SETTINGS_ERROR_CODES = {
  /** 400 — noma'lum guruh. */
  GROUP_INVALID: 'TEZKOR_SETTINGS_GROUP_INVALID',
  /** 400 — qiymat obyekt emas, juda katta yoki guruh sxemasiga mos emas; `field`. */
  PAYLOAD_INVALID: 'TEZKOR_SETTINGS_PAYLOAD_INVALID',
} as const;

/** Faol (yoki sukut) qiymat ko'rinishi. */
export interface TezkorSettingsView {
  group: TezkorSettingsGroup;
  /** 0 — qatori yo'q, sukut qiymat. */
  version: number;
  payload: Record<string, unknown>;
  effective_from: string | null;
  approval_id: string | null;
  created_by: string | null;
  created_at: string | null;
  is_active: boolean;
  is_default: boolean;
}

/** `order.tezkor.settings.apply` kirishi (finance bajaruvchisi yuboradi). */
export interface TezkorSettingsApplyInput {
  approval_id?: unknown;
  group?: unknown;
  payload?: unknown;
  requested_by?: unknown;
  approved_by?: unknown;
  approved_at?: unknown;
}

/**
 * Guruh sxemasi (ma'lum bo'lgan guruhlar uchun): kalit → tur. Sxemasi bor
 * guruhda payload AYNAN shu kalitlardan iborat bo'lishi shart (to'liq
 * qiymat, ortiqcha kalit yo'q). Sxemasiz guruhlar (qiymatlari o'z
 * epiklarida aniqlanadi) — istalgan JSON obyekt, faqat kalit nomi va hajm
 * tekshiriladi.
 */
const TEZKOR_SETTINGS_SCHEMAS: Partial<
  Record<
    TezkorSettingsGroup,
    Readonly<Record<string, 'boolean' | 'number' | 'string'>>
  >
> = Object.freeze({
  pilot: Object.freeze({ hq_couriers_only: 'boolean' as const }),
});

/**
 * Murakkab tuzilmali guruhlar uchun qat'iy validator (BE-02 PR-C):
 * `calendar`, `cutoff` — `city-calendar.ts` dagi sxema. Validator qaytargan
 * `value` (normallashgan) saqlanadi.
 */
const TEZKOR_SETTINGS_VALIDATORS: Partial<
  Record<
    TezkorSettingsGroup,
    (value: Record<string, unknown>) => CitySettingsPayloadCheck
  >
> = Object.freeze({
  calendar: checkCityCalendarPayload,
  cutoff: checkCityCutoffPayload,
});

/** Guruhning qat'iy sxemasi bormi (`calendar`, `cutoff`, `pilot`). */
export const hasTezkorSettingsSchema = (group: TezkorSettingsGroup): boolean =>
  Boolean(TEZKOR_SETTINGS_VALIDATORS[group] ?? TEZKOR_SETTINGS_SCHEMAS[group]);

const SETTINGS_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

export type TezkorSettingsPayloadCheck =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; field: string; message: string };

/**
 * Taklif va qo'llashda (`propose` / `apply`) bir xil tekshiruv: obyekt,
 * hajm ≤ `TEZKOR_SETTINGS_PAYLOAD_MAX_BYTES`, yuqori daraja kalitlari
 * `snake_case`, sxemasi bor guruhda — aniq kalitlar va turlar; `calendar`
 * va `cutoff` — qat'iy validator (normallashgan qiymat qaytadi).
 */
export function checkTezkorSettingsPayload(
  group: TezkorSettingsGroup,
  payload: unknown,
): TezkorSettingsPayloadCheck {
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    Object.getPrototypeOf(payload) !== Object.prototype
  ) {
    return {
      ok: false,
      field: 'payload',
      message: "payload JSON obyekt bo'lishi kerak",
    };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return {
      ok: false,
      field: 'payload',
      message: "payload JSON ko'rinishiga o'tmadi",
    };
  }
  if (
    Buffer.byteLength(serialized, 'utf8') > TEZKOR_SETTINGS_PAYLOAD_MAX_BYTES
  ) {
    return {
      ok: false,
      field: 'payload',
      message: `payload ${TEZKOR_SETTINGS_PAYLOAD_MAX_BYTES} baytdan oshmasin`,
    };
  }
  const value = payload as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!SETTINGS_KEY_RE.test(key)) {
      return {
        ok: false,
        field: key,
        message: `«${key}» kaliti snake_case bo'lishi kerak`,
      };
    }
  }
  const validator = TEZKOR_SETTINGS_VALIDATORS[group];
  if (validator) return validator(value);
  const schema = TEZKOR_SETTINGS_SCHEMAS[group];
  if (schema) {
    for (const key of Object.keys(value)) {
      if (!(key in schema)) {
        return {
          ok: false,
          field: key,
          message: `«${group}» guruhida «${key}» sozlamasi yo'q`,
        };
      }
    }
    for (const [key, type] of Object.entries(schema)) {
      const item = value[key];
      const valid =
        type === 'number'
          ? typeof item === 'number' && Number.isFinite(item)
          : typeof item === type;
      if (!valid) {
        return {
          ok: false,
          field: key,
          message: `«${key}» majburiy va ${type} turida bo'lishi kerak`,
        };
      }
    }
  }
  return { ok: true, value };
}
