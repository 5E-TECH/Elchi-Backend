/**
 * CRM ULAGICHLARI (amoCRM / Kommo, Bitrix24) — umumiy turlar.
 *
 * Integratsiyalar qayta dizayni 4-bosqich (ega, 2026-12-06: «CRM tizimlar
 * kamchiliklarini ham tuzatib tayyorlab qo'y»). Eski umumiy CRM yo'li
 * (`/webhooks/:slug` + `inbound_order_config`, HMAC) «Boshqa CRM (dasturchi
 * uchun)» bo'lib o'zgarishsiz qoladi; bu yerdagi ulagichlar esa CRM'ning
 * O'Z API'si bilan ishlaydi: voronka, bosqich va maydonlar ro'yxatdan
 * tanlanadi, bitim API'dan o'qiladi, natija bitimning bosqichiga qaytadi.
 */

export const CRM_PROVIDERS = ['amocrm', 'bitrix24'] as const;
export type CrmProvider = (typeof CRM_PROVIDERS)[number];

export function isCrmProvider(value: unknown): value is CrmProvider {
  return (
    typeof value === 'string' &&
    (CRM_PROVIDERS as readonly string[]).includes(value)
  );
}

/** Bitimga qaytariladigan yetkazish natijalari (saytlardagi 4 ta status). */
export const CRM_RESULT_ACTIONS = [
  'sold',
  'canceled',
  'rollback',
  'waiting',
] as const;
export type CrmResultAction = (typeof CRM_RESULT_ACTIONS)[number];

/** Elchi maydoni → CRM maydoni havolasi (`contact.PHONE`, `lead.cf.123`…). */
export const CRM_FIELD_KEYS = [
  'customer_name',
  'phone',
  'extra_phone',
  'address',
  'district',
  'region',
  'total_price',
  'items',
  'comment',
] as const;
export type CrmFieldKey = (typeof CRM_FIELD_KEYS)[number];
export type CrmFieldMap = Partial<Record<CrmFieldKey, string>>;

/**
 * `external_integrations.crm_config` (migratsiya 269) — BAZADAGI shakl.
 *
 * ⚠️ Sir qismlar (`token`, `webhook_url`, `inbound_token`,
 * `bitrix_application_token`, `webhook_destination`) AES bilan shifrlangan
 * (`enc:<iv>:<hex>`, `INTEGRATION_CREDENTIAL_SECRET`) va HECH QACHON javobga
 * chiqmaydi — faqat `has_*` belgisi (`sanitizeCrmConfig`).
 */
export interface StoredCrmConfig {
  provider: CrmProvider;
  /** amoCRM: `https://<subdomain>.amocrm.ru`; Bitrix24: portal manzili (sirsiz). */
  base_url: string;
  /** amoCRM uzoq muddatli kalit (shifrlangan). */
  token?: string | null;
  /** Bitrix24 kiruvchi webhook havolasi `…/rest/<user>/<kalit>/` (shifrlangan). */
  webhook_url?: string | null;
  /** amoCRM voronkasi. */
  pipeline_id?: string | null;
  /** Bitrix24 yo'nalishi (voronka) — `0` umumiy. */
  category_id?: string | null;
  /** Shu bosqichga o'tgan bitimdan buyurtma yaratiladi. */
  create_stage_id?: string | null;
  field_map?: CrmFieldMap;
  /** CRM qiymati (matn yoki ro'yxat id'si) → Elchi tuman id'si. */
  district_value_map?: Record<string, string>;
  result_stage_map?: Partial<Record<CrmResultAction, string | null>>;
  add_note?: boolean;
  /** Maxfiy havola kaliti `/webhooks/crm/<slug>/<inbound_token>` (shifrlangan). */
  inbound_token?: string | null;
  /** Bitrix24 chiquvchi webhookining `application_token` i (shifrlangan). */
  bitrix_application_token?: string | null;
  /** amoCRM'da o'rnatilgan webhook manzili (shifrlangan) — o'chirish uchun. */
  webhook_destination?: string | null;
  webhook_installed_at?: string | null;
}

/** CRM voronkasi va bosqichlari (CRM'dagi tartibda). */
export interface CrmPipeline {
  id: string;
  name: string;
  stages: Array<{ id: string; name: string; sort: number }>;
}

/** CRM maydoni — 3-qadamdagi ro'yxat uchun. */
export interface CrmField {
  /** Xaritada saqlanadigan havola, masalan `lead.cf.123`, `contact.PHONE`. */
  ref: string;
  name: string;
  /** `deal` (amoCRM'da lead), `contact` yoki `products`. */
  entity: 'deal' | 'contact' | 'products';
  type: string;
  /** Ro'yxat maydonining qiymatlari — tuman moslash uchun. */
  enums?: Array<{ id: string; value: string }>;
}

/** CRM qiymati: ko'rinadigan matn/son yoki bo'sh. */
export type CrmValue = string | number | null;

/**
 * Bitim — provayderdan qat'i nazar BIR shakl. Xaritalash shu shakl bilan
 * ishlaydi, ya'ni yangi CRM qo'shilsa faqat adapter yoziladi.
 */
export interface CrmDeal {
  id: string;
  name: string | null;
  pipeline_id: string | null;
  stage_id: string | null;
  price: number | null;
  contact_id: string | null;
  /** havola → ko'rinadigan qiymat (ro'yxat maydonida — qiymat MATNI). */
  values: Record<string, CrmValue>;
  /** havola → xom qiymat (ro'yxat maydonida — qiymat id'si). */
  raw: Record<string, CrmValue>;
  products: Array<{ name: string; quantity: number; price: number | null }>;
  /** CRM'da bitimni ochish havolasi (operator uchun). */
  url: string | null;
}

/** Kiruvchi xabardan ajratilgan bitta bitim hodisasi. */
export interface CrmInboundDealEvent {
  deal_id: string;
  /** `add` — bitim yaratildi, `status` — bosqich o'zgardi, `update` — boshqa. */
  event: 'add' | 'status' | 'update';
  /** amoCRM xabarida bor (Bitrix24'da yo'q — API'dan o'qiladi). */
  stage_id?: string | null;
  pipeline_id?: string | null;
}

/**
 * Bitim natijasi (`crm_deal_events.status`):
 *  - `pending` — qabul qilindi, hali ishlanmagan (qayta ishga tushganda
 *    rejalashtiruvchi yakunlaydi);
 *  - `created` — buyurtma yaratildi;
 *  - `skipped` — bitim yaratish bosqichida, lekin buyurtma bo'lmadi —
 *    operator tuzatishi kerak («Buyurtma bo'lmagan bitimlar»);
 *  - `ignored` — bizga tegishli emas (boshqa voronka / bosqich, dublikat).
 */
export type CrmDealEventStatus = 'pending' | 'created' | 'skipped' | 'ignored';

export type CrmSkipReason =
  | 'not_configured'
  | 'wrong_pipeline'
  | 'wrong_stage'
  | 'duplicate'
  | 'deal_not_found'
  | 'api_error'
  | 'phone_missing'
  | 'phone_invalid'
  | 'district_missing'
  | 'district_unresolved'
  | 'region_mismatch'
  | 'region_unresolved'
  | 'price_invalid'
  | 'price_missing'
  | 'customer_create_failed'
  | 'intake_closed'
  | 'order_timeout'
  | 'order_error'
  | 'integration_inactive';

/** Sabab — operator tilida (o'zbekcha). */
export const CRM_SKIP_REASON_TEXT: Record<CrmSkipReason, string> = {
  not_configured: "Ulanish to'liq sozlanmagan (voronka, bosqich yoki market)",
  wrong_pipeline: 'Boshqa voronka',
  wrong_stage: 'Bitim buyurtma bosqichida emas',
  duplicate: 'Bu bitimdan buyurtma allaqachon yaratilgan',
  deal_not_found: "Bitim CRM'da topilmadi",
  api_error: "CRM'dan bitimni o'qib bo'lmadi",
  phone_missing: "Telefon bo'sh",
  phone_invalid: "Telefon noto'g'ri",
  district_missing: "Tuman bo'sh",
  district_unresolved: "Tuman Elchi'da moslanmagan",
  region_mismatch: 'Viloyat tumanga mos emas',
  region_unresolved: 'Tumanning viloyati aniqlanmadi',
  price_invalid: "Summa noto'g'ri yoki 0",
  price_missing: "Summa bo'sh",
  customer_create_failed:
    "Mijozni yaratib bo'lmadi (telefon xodim yoki marketniki)",
  intake_closed: 'Bugungi buyurtma qabuli yopilgan — ertaga qayta uriniladi',
  order_timeout: 'Buyurtma xizmati javob bermadi',
  order_error: 'Buyurtma yaratishda xato',
  integration_inactive: "Ulanish o'chirilgan",
};

/**
 * Avtomatik qayta urinishga arziydigan sabablar — vaqtinchalik nosozlik
 * (CRM yoki buyurtma xizmati, kunlik qabul yopilgan). Qolganlarini operator
 * tuzatadi va «Qayta ishlash» bosadi.
 */
export const CRM_RETRYABLE_REASONS: ReadonlySet<string> = new Set([
  'api_error',
  'intake_closed',
  'order_error',
]);
