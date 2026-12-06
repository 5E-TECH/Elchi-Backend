import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '@app/common';
import type { StoredCrmConfig } from '../crm/crm.types';

export type AuthType = 'api_key' | 'login';
/** TRANSPORT — qanday gaplashamiz. Rol EMAS (`IntegrationRole`ga qara). */
export type IntegrationType = 'api' | 'webhook' | 'ftp';
export type IntegrationStatus = 'active' | 'inactive';

/**
 * INTEGRATSIYANING ROLI — u bizning oqimimizda NIMA QILADI.
 *
 * Ilgari faqat `type` (api/webhook/ftp) bor edi — u TRANSPORT, ya'ni
 * "qanday gaplashamiz". Rol esa "nima qiladi" degan boshqa savol va u
 * hech qayerda yozilmasdi. Oqibati: UI'da barcha ulanish bir uyumda
 * ko'rinardi va yetkazuvchini buyurtma manbasidan ajratib bo'lmasdi.
 *
 *  `carrier` — BIZDAN posilka oladi va yetkazadi (LDG, BeePost). Biz ularga
 *              posilka yaratamiz (`dispatch_config`), ular status qaytaradi.
 *              Pul oqimi bor: ular bizga COD qarzdor.
 *  `source`  — BIZGA buyurtma beradi (marketplace, do'kon, CRM). Pul oqimi
 *              teskari: biz ularning tovarini sotamiz.
 *  `payment` — pul tasdiqlaydi (Payme, Click, bank). Buyurtma yaratmaydi ham,
 *              olmaydi ham — faqat to'lov holatini bildiradi.
 *  `mirror`  — faqat O'QISH uchun ko'zgu (Sheets, BI). Hech narsani
 *              o'zgartirmaydi, shuning uchun xatosi biznesni to'smaydi.
 */
export type IntegrationRole = 'carrier' | 'source' | 'payment' | 'mirror';

/**
 * TIZIM TURI — UI guruhlash va onboarding shabloni uchun.
 *
 * `role` bilan TAKRORLANMAYDI: marketplace ham, CRM ham, o'z do'koni ham
 * `source` roli, lekin ular boshqacha ulanadi (CRM'da voronka webhooki,
 * marketplace'da buyurtma push'i). Ya'ni rol XULQNI, kategoriya esa
 * QANDAY SOZLASHNI belgilaydi.
 */
export type IntegrationCategory =
  /**
   * Tashqi sayt (Alion, Inhayat, Lidershop): posilkadagi QR bo'yicha
   * buyurtma saytdan olinadi, status saytga Beepost hujjati bo'yicha
   * qaytadi. Integratsiyalar → «Saytlar» tabi (2026-12-03).
   */
  | 'site'
  | 'marketplace'
  | 'crm'
  | 'cargo'
  | 'payment'
  | 'spreadsheet'
  | 'other';

/**
 * ULANISH REJIMI.
 *
 *  `spec`    — BIZ kontrakt e'lon qilamiz, ular bajaradi. Kod yozilmaydi,
 *              faqat hujjat beriladi (yangi marketplace'lar uchun asosiy yo'l).
 *  `adapter` — BIZ ularga moslashamiz: config-profil (`dispatch_config`,
 *              `webhook_payload_paths`) orqali. O'zgartirib bo'lmaydigan
 *              tizimlar uchun (Bitrix, amoCRM, eski cargolar).
 */
export type IntegrationMode = 'spec' | 'adapter';

/**
 * Jo'natish sozlamasi (`dispatch_config`). `template` (2026-12-03):
 *
 *  - `custom` (yoki yo'q) — avvalgidek: `endpoint` + `body_template` +
 *    `response_paths` (o'zgarmagan).
 *  - `ldg` — LDG / FCargo shabloni (`src/dispatch/dispatch-templates.ts`):
 *    so'rov, javob, status lug'ati va imzo kodda; operator faqat API kalit,
 *    `tenant_domain`, jo'natuvchi va sinov rejimini kiritadi.
 *  - `elchi_standard` — BIZNING kontrakt (`docs/public/DISPATCH_API.md`).
 */
export type DispatchTemplate = 'custom' | 'ldg' | 'elchi_standard';

export type DispatchConfig = {
  template?: DispatchTemplate;
  endpoint?: string;
  method?: string;
  use_auth?: boolean;
  headers?: Record<string, string>;
  query_template?: Record<string, unknown>;
  body_template?: Record<string, unknown>;
  response_paths?: {
    external_ref?: string;
    tracking_number?: string;
    status?: string;
  };
  timeout_ms?: number;
  /** `custom` uchun ixtiyoriy bekor so'rovi (`{{external_ref}}` bilan). */
  cancel?: {
    endpoint?: string;
    method?: string;
    body_template?: Record<string, unknown>;
  };
  /** Sinov rejimi: LDG — test serveri/kalit; Elchi standarti — `test: true`. */
  sandbox?: boolean;
  /** Sinov rejimidagi bosh manzil (berilmasa `api_url`). */
  sandbox_api_url?: string;
  /** LDG `X-Tenant-Domain`. */
  tenant_domain?: string;
  sender?: {
    name?: string;
    phone?: string;
    region_soato?: string;
    district_soato?: string;
    address?: string;
    branch_id?: number;
  };
  package_defaults?: {
    weight_kg?: number;
    length_cm?: number;
    width_cm?: number;
    height_cm?: number;
    seats?: number;
  };
  /** Yetkazish haqini kim to'laydi (LDG `payer_type`). Sukut `sender`. */
  payer_type?: 'sender' | 'receiver';
  /** Kuryerga biriktirilganda avtomatik jo'natish (sukut true). */
  auto_dispatch?: boolean;
  /** Yiqilgan jo'natishni avtomatik qayta urinish (sukut true). */
  auto_retry?: boolean;
};

@Entity({ name: 'external_integrations' })
@Index('IDX_INTEGRATION_SLUG', ['slug'], { unique: true })
@Index('IDX_INTEGRATION_ACTIVE', ['is_active'])
@Index('IDX_INTEGRATION_MARKET', ['market_id'])
@Index('IDX_INTEGRATION_STATUS', ['status'])
@Index('IDX_INTEGRATION_ROLE', ['role'])
@Index('UQ_INTEGRATION_COURIER_USER', ['courier_user_id'], {
  unique: true,
  where: 'courier_user_id IS NOT NULL AND is_deleted = false',
})
export class ExternalIntegration extends BaseEntity {
  @Column({ type: 'varchar' })
  name!: string;

  @Column({ type: 'varchar', unique: true })
  slug!: string;

  @Column({ type: 'varchar', default: 'api' })
  type!: IntegrationType;

  /**
   * Rol — integratsiya nima qiladi. Batafsil: `IntegrationRole`.
   *
   * ⚠️ MAVJUD QATORLAR uchun standart `carrier`: kod semantikasi shuni
   * ko'rsatadi (`dispatch_config` bilan posilka YARATAMIZ,
   * `ProviderShipment`/`ProviderReceivable` bilan ularning COD qarzini
   * yuritamiz). Operator kerak bo'lsa qo'lda to'g'rilaydi.
   */
  @Column({ type: 'varchar', default: 'carrier' })
  role!: IntegrationRole;

  /** Tizim turi — UI guruhlash va onboarding shabloni. */
  @Column({ type: 'varchar', default: 'other' })
  category!: IntegrationCategory;

  /** `spec` (biz kontrakt beramiz) yoki `adapter` (biz moslashamiz). */
  @Column({ type: 'varchar', default: 'adapter' })
  integration_mode!: IntegrationMode;

  @Column({ type: 'varchar', nullable: true })
  base_url!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  credentials!: Record<string, unknown> | null;

  @Column({ type: 'varchar', default: 'active' })
  status!: IntegrationStatus;

  @Column({ type: 'varchar' })
  api_url!: string;

  @Column({ type: 'varchar', nullable: true })
  api_key!: string | null;

  @Column({ type: 'varchar', nullable: true })
  api_secret!: string | null;

  @Column({ type: 'varchar', default: 'api_key' })
  auth_type!: AuthType;

  @Column({ type: 'varchar', nullable: true })
  auth_url!: string | null;

  @Column({ type: 'varchar', nullable: true })
  username!: string | null;

  @Column({ type: 'varchar', nullable: true })
  password!: string | null;

  @Column({ type: 'bigint', nullable: true })
  market_id!: string | null;

  @Column({ type: 'boolean', default: true })
  is_active!: boolean;

  /**
   * ISH REJIMI kalitlari (DOZ6dtJn) — master (`is_active`) ostida.
   *
   * `webhook_enabled=false` — kiruvchi hodisa jurnalga `skipped_disabled`
   * bilan yoziladi, lekin QO'LLANMAYDI; chiquvchi jo'natish ishlayveradi.
   * `reconcile_enabled=false` — davriy solishtiruvchi bu ulanishni o'tkazib
   * yuboradi. Master o'chiq bo'lsa ikkalasi ham ta'sir qilmaydi.
   */
  @Column({ type: 'boolean', default: true })
  webhook_enabled!: boolean;

  @Column({ type: 'boolean', default: true })
  reconcile_enabled!: boolean;

  /** Oxirgi solishtiruv (davriy yoki "Hoziroq tenglashtirish") vaqti. */
  @Column({ type: 'timestamptz', nullable: true })
  last_reconcile_at!: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  field_mapping!: Record<string, string> | null;

  @Column({ type: 'jsonb', nullable: true })
  status_mapping!: Record<string, string> | null;

  @Column({ type: 'jsonb', nullable: true })
  status_sync_config!: Record<string, any> | null;

  // --- Inbound webhook config (provider → Elchi callbacks) ---

  /** Shared secret for verifying inbound webhook HMAC. AES-encrypted at rest. */
  @Column({ type: 'varchar', nullable: true })
  webhook_secret!: string | null;

  /** Previous secret, accepted during a rotation window. AES-encrypted. */
  @Column({ type: 'varchar', nullable: true })
  webhook_secret_previous!: string | null;

  /**
   * Rotatsiya VAQTI — `webhook_secret_previous` qachon yozilgani (Q82QPgih).
   *
   * NEGA KERAK. Ilgari eski sekret `webhook_secret_previous`da MUDDATSIZ
   * qolardi: rotatsiya oynasi hech qachon yopilmasdi va sizib chiqqan eski
   * sekret ABADIY to'g'ri imzo berardi. `receiveWebhook` endi eski sekretni
   * FAQAT oyna ichida (now − at <= N, sukut 24s) qabul qiladi. `null` — oyna
   * yopiq (rotatsiya bo'lmagan yoki sekret tozalangan).
   */
  @Column({ type: 'timestamptz', nullable: true })
  webhook_secret_previous_at!: Date | null;

  /** Header carrying the signature, e.g. 'x-signature'. Default applied in code. */
  @Column({ type: 'varchar', nullable: true })
  webhook_signature_header!: string | null;

  /** Optional signature prefix to strip, e.g. 'sha256='. */
  @Column({ type: 'varchar', nullable: true })
  webhook_signature_prefix!: string | null;

  /** HMAC algorithm: 'sha256' (default) | 'sha512' | 'sha1'. */
  @Column({ type: 'varchar', nullable: true })
  webhook_algorithm!: string | null;

  /**
   * Header carrying a unique delivery/event id used for replay protection
   * (e.g. 'x-delivery-id'). When absent, replay protection is best-effort.
   */
  @Column({ type: 'varchar', nullable: true })
  webhook_id_header!: string | null;

  /**
   * Inbound status mapping: provider status code → internal handling.
   * e.g. { "DELIVERED": { "status": "sold", "action": "sell" },
   *        "CANCELLED": { "status": "cancelled", "action": "cancel" } }
   * `action` (sell/cancel/return) marks a terminal transition; absent action
   * means an intermediate status that's only recorded, not acted upon.
   */
  @Column({ type: 'jsonb', nullable: true })
  inbound_status_mapping!: Record<
    string,
    { status?: string; action?: string }
  > | null;

  /**
   * Dot-paths telling us where to read shipment fields out of a webhook
   * payload, so the framework stays provider-agnostic:
   *   { "external_ref": "data.order_id",
   *     "tracking_number": "data.tracking",
   *     "status": "data.status.code",
   *     "event": "event" }
   * Each provider's payload shape is config, not code.
   */
  @Column({ type: 'jsonb', nullable: true })
  webhook_payload_paths!: {
    external_ref?: string;
    tracking_number?: string;
    status?: string;
    event?: string;
  } | null;

  /**
   * Outbound dispatch config — how to create a shipment at this provider.
   * The request body/query are templates interpolated from a flat context
   * (order fields) via {{field}}; response_paths say where the provider's
   * order id / tracking number / status live in the create response.
   *   {
   *     "endpoint": "/orders", "method": "POST", "use_auth": true,
   *     "headers": { "Idempotency-Key": "{{idempotency_key}}" },
   *     "body_template": { "external_id": "{{order_id}}",
   *                        "receiver": { "phone": "{{customer_phone}}" },
   *                        "cod_amount": "{{total_price}}" },
   *     "response_paths": { "external_ref": "data.order_id",
   *                         "tracking_number": "data.tracking_number",
   *                         "status": "data.status" }
   *   }
   */
  @Column({ type: 'jsonb', nullable: true })
  dispatch_config!: DispatchConfig | null;

  /**
   * KIRUVCHI BUYURTMA YARATISH — CRM voronkasi uchun (audit P5/P7/EI-10).
   *
   * MUAMMO. Kiruvchi webhook faqat BIZ jo'natgan posilkaning statusini
   * yangilay olardi (`applyWebhookToShipment` → `no_shipment`). CRM esa
   * teskari ishlaydi: bitim voronkada bosqichdan bosqichga o'tadi va
   * KERAKLI bosqichga yetganda buyurtma TUG'ILISHI kerak. Voronka/bosqich
   * tushunchasi kodda umuman yo'q edi.
   *
   *   {
   *     "enabled": true,
   *     "deal_path": "data.lead",        // bitim obyekti qayerda
   *     "funnel_path": "pipeline_id",    // voronka id'si (bitim ichida)
   *     "funnel_id": "7482913",          // FAQAT shu voronka qabul qilinadi
   *     "stage_path": "status_id",       // bosqich id'si
   *     "create_on_stages": ["142"],     // FAQAT shu bosqichda yaratiladi
   *     "create_on_events": ["deal.won"] // yoki hodisa turi bo'yicha
   *   }
   *
   * Maydonlarning O'ZI `field_mapping` dan o'qiladi — u allaqachon
   * import yo'li uchun ishlaydi (telefon normalizatsiyasi, tuman
   * aniqlash, mahsulot qatorlari, dublikat tekshiruvi).
   *
   * ⚠️ KAMIDA BITTA DARVOZA SHART (`create_on_stages` yoki
   * `create_on_events`). Darvozasiz har bir webhook buyurtma yaratishga
   * urinardi — CRM esa "bitim yaratildi" hodisasini manzil va telefon
   * to'lmasdan OLDIN yuboradi, ya'ni chala buyurtma tug'ilardi. Dublikat
   * tekshiruvi bundan qutqarmaydi: u birinchi CHALA yozuvni saqlab qolardi.
   */
  @Column({ type: 'jsonb', nullable: true })
  inbound_order_config!: {
    enabled?: boolean;
    deal_path?: string;
    funnel_path?: string;
    funnel_id?: string;
    stage_path?: string;
    create_on_stages?: string[];
    create_on_events?: string[];
  } | null;

  /**
   * ONLAYN TO'LOV SOZLAMASI — `role='payment'` uchun (audit P1/P2).
   *
   * MUAMMO. `role='payment'` bazaga yozilardi, lekin undan keyin HECH
   * QAYERDA o'qilmasdi: mavjud yo'llarning hammasi uni AKTIV rad etardi
   * (posilka yo'li `role !== 'carrier'`, buyurtma yo'li `role !== 'source'`).
   * Ya'ni to'lov hodisasi imzo tekshiruvidan o'tib, keyin jimgina
   * yo'qolardi.
   *
   *   {
   *     "enabled": true,
   *     "transaction_id_path": "data.transaction.id",
   *     "amount_path": "data.amount",
   *     "currency_path": "data.currency",
   *     "status_path": "data.state",
   *     "order_ref_path": "data.account.order_id",
   *     "order_ref_field": "id",
   *     "status_map": {
   *       "succeeded": ["paid", "2"],
   *       "failed": ["cancelled", "-1"],
   *       "refunded": ["reversed"]
   *     },
   *     "amount_in_tiyin": true
   *   }
   *
   * ⚠️ `amount_in_tiyin` — to'lov tizimlari summani TIYINDA yuboradi
   * (Payme, Click shunday). 100 000 so'm → 10 000 000. Bunday summani
   * to'g'ridan-to'g'ri yozsak, buyurtma narxidan 100 baravar oshib ketardi
   * va ortiqcha to'lov darvozasi uni rad etardi — ya'ni HAR BIR to'lov
   * ishlamasdi va sabab uzoq izlanardi.
   *
   * ⚠️ `status_map` SHART. Provayderlarning holat qiymatlari butunlay
   * boshqacha ("paid", 2, "CONFIRMED") va ularni taxmin qilib bo'lmaydi.
   * Xaritasiz hech bir hodisa qo'llanmaydi.
   */
  @Column({ type: 'jsonb', nullable: true })
  payment_config!: {
    enabled?: boolean;
    transaction_id_path?: string;
    amount_path?: string;
    currency_path?: string;
    status_path?: string;
    order_ref_path?: string;
    order_ref_field?: 'id' | 'external_id' | 'qr_code_token';
    status_map?: Record<string, string[]>;
    amount_in_tiyin?: boolean;
  } | null;

  /**
   * CRM ULAGICHI (amoCRM / Kommo, Bitrix24) — migratsiya 269.
   *
   * `inbound_order_config` dan farqi: u xabar ichidan JSON yo'l bilan o'qiydi
   * (dasturchi uchun), bu esa CRM'ning O'Z API'si bilan ishlaydi — bitim
   * API'dan o'qiladi, natija bitim bosqichiga qaytadi. Batafsil:
   * `src/crm/crm.types.ts` (`StoredCrmConfig`), `docs/public/CRM_GUIDE.md`.
   *
   * ⚠️ Sirlar shifrlangan va javobga chiqmaydi (`sanitizeCrmConfig`).
   * `null` — oddiy (CRM ulagichisiz) ulanish.
   */
  @Column({ type: 'jsonb', nullable: true })
  crm_config!: StoredCrmConfig | null;

  /**
   * «TASHQI YETKAZUVCHI, 2-XIL» (migratsiya 268) — ulanish Elchi'da BITTA HQ
   * kuryeri bo'lib turadi: posilka shu kuryerga (istalgan yo'l bilan)
   * biriktirilsa, Elchi uni ulanishning API'siga AVTOMATIK jo'natadi
   * (`dispatch_config.auto_dispatch`, sukut yoqiq). Kompaniya haqi — shu
   * kuryerning tarifi (`tariff_home` / `tariff_center`). O'chirilmagan
   * qatorlar orasida noyob.
   */
  @Column({ type: 'bigint', nullable: true })
  courier_user_id!: string | null;

  /**
   * Kuryer bog'langan (almashtirilgan) payt — migratsiya 271. Davriy navbat
   * tekshiruvi faqat shundan keyingi biriktirishlarni yuboradi.
   */
  @Column({ type: 'timestamptz', nullable: true })
  courier_linked_at!: Date | null;

  /** Oxirgi «jo'natish yiqildi» admin ogohlantirishi (toshqinsiz, migratsiya 268). */
  @Column({ type: 'timestamptz', nullable: true })
  dispatch_alert_at!: Date | null;

  /** Oxirgi «webhook imzosi rad etildi» admin ogohlantirishi (migratsiya 268). */
  @Column({ type: 'timestamptz', nullable: true })
  signature_alert_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_sync_at!: Date | null;

  @Column({ type: 'int', default: 0 })
  total_synced_orders!: number;
}
