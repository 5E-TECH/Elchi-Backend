import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Between,
  ILike,
  In,
  IsNull,
  LessThanOrEqual,
  MoreThan,
  MoreThanOrEqual,
  Not,
  Repository,
} from 'typeorm';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'crypto';
import {
  ActivityAction,
  ActivityLogService,
  ActivityLogQuery,
  Cashbox_type,
  HmacAlgorithm,
  Order_status,
  productNeedsMeasurement,
  productSystemRequester,
  Roles,
  Where_deliver,
  rmqSend,
  verifyHmacSignature,
  computeHmacSignature,
  assertPublicUrl,
  fetchPinned,
  SsrfBlockedError,
  normalizeUzPhone,
  maskPiiPayload,
  resolvePartnerMoneyFields,
  tashkentDayRange,
  PARTNER_MARKET_ERROR_CODES,
  PARTNER_SHIPMENT_CANCEL_ERROR_CODES,
  ORDER_INTAKE_CLOSED,
  IDEMPOTENCY_ERROR_CODES,
  orderIntakeClosedPartnerMessage,
  readOrderIntakeClosed,
  SsrfRedirectBlockedError,
  DEFAULT_PARTNER_KIND,
  PARTNER_KINDS,
  PARTNER_STATUS_MAP_CATALOG,
  PartnerKind,
  isPartnerKind,
  normalizePartnerStatusMap,
  toPartnerStatus,
  hasPartnerReceipt,
  partnerReceiptProblem,
  partnerReceiptTotal,
  receiptColumnsOfItem,
  samePartnerReceipt,
  type PartnerItemFiscal,
  type PartnerReceiptInput,
  type PartnerReceiptLine,
  type ReceiptItemColumns,
} from '@app/common';
import {
  type DispatchConfig,
  ExternalIntegration,
  type IntegrationCategory,
  type IntegrationMode,
  type IntegrationRole,
} from './entities/external-integration.entity';
import { SyncQueue } from './entities/sync-queue.entity';
import { SyncHistory } from './entities/sync-history.entity';
import { ProviderWebhookLog } from './entities/provider-webhook-log.entity';
import {
  ProviderShipment,
  type ShipmentDispatchState,
} from './entities/provider-shipment.entity';
import {
  CARRIER_LINK_PROVIDER,
  type CarrierLinkProvider,
} from './dispatch/carrier-link.token';
import {
  autoDispatchEnabled,
  autoRetryEnabled,
  buildCancelRequest,
  buildCreateRequest,
  defaultInboundStatusMapping,
  defaultWebhookSettings,
  dispatchTemplateOf,
  DispatchConfigError,
  extractTemplateWebhookRef,
  generateWebhookSecret,
  isAlreadyExistsMessage,
  LDG_DEFAULT_API_URL,
  normalizeDispatchConfig,
  parcelFromOrder,
  parseCreateResponse,
  readinessChecklist,
  templateStatusQuery,
  verifyTemplateSignature,
} from './dispatch/dispatch-templates';
import {
  buildTestParcel,
  isSameOrigin,
  redactedExcerpt,
} from './dispatch/dispatch-test';
import {
  ProviderReceivable,
  ReceivableStatus,
} from './entities/provider-receivable.entity';
import {
  ProviderRemittance,
  RemittanceStatus,
} from './entities/provider-remittance.entity';
import { Partner } from './entities/partner.entity';
import { PartnerMarketRef } from './entities/partner-market-ref.entity';
import { PartnerShipmentRef } from './entities/partner-shipment-ref.entity';
import { InboundDealRef } from './entities/inbound-deal-ref.entity';
import { PaymentTransaction } from './entities/payment-transaction.entity';
import { PartnerProductRef } from './entities/partner-product-ref.entity';
import { PartnerWebhookOutbox } from './entities/partner-webhook-outbox.entity';
import {
  buildExternalProductIdMap,
  buildPartialSaleFields,
  buildShipmentRemainderFields,
  collectProductIds,
  hasPartnerRemaindersList,
  normalizePartnerItems,
  normalizePartnerRemainders,
  PARTNER_REMAINDER_EVENT,
  PARTNER_REMAINDER_MERGED_STATUS,
  PARTNER_STATUS_EVENT,
  toPartnerItems,
  type PartialSaleInput,
  type PartnerItemInput,
} from './partner-webhook-remainder';
import { errorRes, successRes } from '../../../libs/common/helpers/response';
import { CrmService } from './crm/crm.service';
import {
  buildCrmConfigForStorage,
  CrmConfigError,
  crmProviderOf,
  crmResultPlanned,
  crmResultStage,
  sanitizeCrmConfig,
} from './crm/crm-config';
import { CrmSecretBox, toSecretText } from './crm/crm-secret';

/**
 * SOTUV HOLATLARI — bu holatlarda mijozdan pul yig'ilgan bo'ladi.
 *
 * `cod_collected` / `market_paid_amount` FAQAT shu holatlarda ma'noli.
 * Bekor qilingan yoki qaytarilgan posilkada pul yig'ilmagan va u yerda
 * qiymat 0 bo'lishi kerak — aks holda hamkor bekor qilingan buyurtma uchun
 * pul olgandek yozib qo'yardi.
 */
/**
 * Pul maydonini hamkor payloadiga tayyorlaydi.
 *
 * ⚠️ `null` NI 0 GA AYLANTIRMAYDI. Bu ataylab: 0 — "hisoblandi va hech
 * narsa chiqmadi" degan ma'noli da'vo, `null` esa "hali hisoblanmagan".
 * Ikkisini aralashtirish hamkor tomonida jim pul xatosiga olib keladi
 * (aynan `cod_collected` bilan bo'lgan hol — audit M2).
 */
/**
 * Bo'sh satrni `null` ga aylantiradi.
 *
 * ⚠️ Bo'sh satr bilan `null` FARQ QILADI: bo'sh satr bo'yicha guruhlash
 * barcha qopsiz posilkalarni bitta soxta qopga yig'ib qo'yardi.
 */
/**
 * Primitivni matnga aylantiradi. Obyekt yoki `null`/`undefined` → bo'sh satr.
 *
 * ⚠️ `String(obj)` "[object Object]" beradi — bu bir maydonni jimgina buzadi.
 * Bu yerda obyekt matn EMAS degani, shuning uchun bo'sh satr qaytadi.
 */
const toText = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return '';
  return String(value as string | number | boolean | bigint | symbol);
};

/** Musbat BIGINT id (satr) yoki `null`; `'0'` (kuryersiz pochta) — `null`. */
const idText = (value: unknown): string | null => {
  const s =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return /^[1-9]\d{0,18}$/.test(s) ? s : null;
};

/** RMQ `requester` → audit uchun `{ id, roles }` (shakli noto'g'ri — `null`). */
const asRequester = (
  value: unknown,
): { id?: string; roles?: string[] } | null => {
  if (!value || typeof value !== 'object') return null;
  const v = value as { id?: unknown; roles?: unknown };
  return {
    id:
      typeof v.id === 'string' || typeof v.id === 'number'
        ? String(v.id)
        : undefined,
    roles: Array.isArray(v.roles)
      ? v.roles.filter((r): r is string => typeof r === 'string')
      : undefined,
  };
};

/** Kompaniyaga jo'natsa bo'ladigan buyurtma holatlari (kuryer qo'lida). */
const CARRIER_DISPATCHABLE_ORDER_STATUSES = new Set<string>([
  Order_status.RECEIVED,
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
]);

/** Elchi'da shu holatga o'tgan buyurtma — 2-xil kompaniyaga bekor so'rovi. */
const CARRIER_CANCEL_ORDER_STATUSES = new Set<string>([
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
  Order_status.RETURNED_TO_MARKET,
]);

/** Posilkaning yakuniy ichki holatlari (kompaniya tomonida tugagan). */
const SHIPMENT_TERMINAL_INTERNAL_STATUSES = new Set<string>([
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
  Order_status.RETURNED_TO_MARKET,
]);

/** Buyurtma holatini yurituvchi kompaniya amallari (`order.provider.mark`). */
const PROVIDER_ORDER_ACTIONS = new Set<string>([
  'sell',
  'cancel',
  'return',
  'return_to_sender',
]);

/**
 * Q-A (ega, 2026-12-09): hamkor posilkasida kompaniyaning `return` amali
 * shunga almashtiriladi — sukut shablonlaridagi «qaytdi» bilan AYNI
 * (`defaultInboundStatusMapping`: bekor + qaytarish pochtasi).
 */
const PARTNER_PROVIDER_RETURN_MAPPING: Readonly<{
  status: string;
  action: string;
}> = Object.freeze({
  status: Order_status.CANCELLED_SENT,
  action: 'return_to_sender',
});

/** `order.provider.mark` javobi (order-service `markByProvider`). */
type ProviderMarkReply = {
  status?: string;
  total_price?: number;
  cod_collected?: number;
  where_deliver?: string;
  skipped?: boolean;
  /** Q-B: sotilgan buyurtmani bekor qilish to'xtatildi. */
  refused?: boolean;
  reason?: string;
  sale_reversed?: boolean;
};

const PROVIDER_SALE_EXIT_STATUSES: readonly string[] = [
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
  // Qayta urinishgacha posilka sotuvchiga yetib ulgurgan bo'lishi mumkin.
  Order_status.RETURNED_TO_MARKET,
];

/**
 * Q-B — kargo «bekor» / «qaytdi» dan keyin buyurtma haqiqatan sotuvdan
 * chiqdimi (kargo qarzini yopish mumkinmi). Javob yo'q, rad etilgan yoki
 * holat hali sotilgan — yo'q.
 */
export function isProviderSaleExitConfirmed(
  reply: ProviderMarkReply | null | undefined,
): boolean {
  if (!reply || reply.refused === true) return false;
  return PROVIDER_SALE_EXIT_STATUSES.includes(String(reply.status ?? ''));
}

/** Navbat qatorini «band qilish» muddati (jarayon yiqilsa qayta olinadi). */
const DISPATCH_CLAIM_LEASE_MS = 5 * 60_000;

import {
  normalizeInboundStatusMap,
  SHIPMENT_DELIVERED_STATUSES,
  SHIPMENT_FILTER_SQL,
  SHIPMENT_FILTERS,
  SHIPMENT_MISMATCH_BY_INTEGRATION_SQL,
  type ShipmentFilter,
} from './shipment-filters';

/** 6tGZzupr: hamkor posilkasi qatoridagi o'lchov (DTO tekshirgan). */
type PartnerItemMeasure = {
  weight_kg?: number;
  length_cm?: number;
  width_cm?: number;
  height_cm?: number;
};

type PartnerShipmentItemInput = PartnerItemMeasure & {
  name?: string;
  quantity?: number;
  external_product_id?: string | null;
  /** BE-135 — fiskal chek maydonlari (ixtiyoriy, `partner-receipt.ts`). */
  price?: number | null;
  fiscal?: PartnerItemFiscal | null;
};

/** Yuborilgan o'lchov maydonlarigina; hech biri yo'q bo'lsa — null. */
const partnerItemMeasure = (
  item: PartnerShipmentItemInput,
): PartnerItemMeasure | null => {
  const measure: PartnerItemMeasure = {};
  for (const field of [
    'weight_kg',
    'length_cm',
    'width_cm',
    'height_cm',
  ] as const) {
    const value = item?.[field];
    if (value !== null && value !== undefined) measure[field] = value;
  }
  return Object.keys(measure).length ? measure : null;
};

const nullableText = (value: unknown): string | null => {
  const text = toText(value).trim();
  return text || null;
};

const nullableMoney = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * Hamkor ochgan marketning texnik paroli — hech kim u bilan kirmaydi.
 *
 * ⚠️ Ilgari `randomBytes(16).toString('hex')` edi: faqat [0-9a-f], KATTA
 * HARF YO'Q. 2026-11-02 dagi parol siyosati (`passwordPolicyError`) katta
 * harf talab qiladi — identity har bir yangi market'ni 400 bilan rad etardi,
 * hamkor esa 502 «identity javob bermadi» ko'rardi. `P` + `m` + `7` katta,
 * kichik harf va raqamni kafolatlaydi (51 belgi < 72 bayt).
 */
export const partnerMarketTechnicalPassword = (): string =>
  `Pm${randomBytes(24).toString('hex')}7`;

/** qop-3: hamkor POST'idagi qop maydonlari (order ustunlari nomi bilan). */
type PartnerSentBatch = {
  external_batch_ref: string | null;
  external_batch_token: string | null;
  external_batch_size: number | null;
};

/**
 * qop-3: POST'dan olingan qop. `size_given: false` — `batch_size` umuman
 * berilmagan (hajm aytilmagan; `null` yozish EMAS, pastga qara).
 */
type PartnerSentBatchInput = PartnerSentBatch & { size_given: boolean };

/** BE-135: `order.partner_receipt` javobi — buyurtmada saqlangan chek. */
type StoredPartnerReceipt = {
  delivery_price: number | null;
  items: Array<PartnerReceiptLine & { product_id?: string | null }>;
};

/**
 * E2 (Rizo qop auditi, 2026-12-09) — hamkor bekor qilishining `order.cancel`
 * idempotency kaliti: `partner-cancel:<pid>:<order_id>:v<updatedAt ms>`.
 *
 * MUAMMO. Ilgari kalit `partner-cancel:<pid>:<order_id>` — buyurtma uchun
 * ABADIY bitta edi:
 *  - birinchi bekor qilish 400 olsa, kalit `failed` da qotib, keyingi har
 *    urinish o'sha xatoni olardi (bekor qilib bo'lmasdi);
 *  - bekor qilingan buyurtma rollback bilan `waiting` ga qaytgach, hamkor
 *    yana bekor qilsa ESKI `completed` javob qaytardi — hamkor 200
 *    «bekor qilindi» olardi, buyurtma esa `waiting` da qolardi. Moliya dedup
 *    davri (`req:<request_id>`) ham eski bo'lib, xarajat qayta yozilmasdi.
 *
 * YECHIM. Versiya — buyurtmaning `updatedAt` i. Bir bekor qilishning takrori
 * (buyurtma o'zgarmagan) AYNI kalitni oladi; rollbackdan keyin `updatedAt`
 * o'zgaradi → yangi kalit → haqiqiy bekor qilish. Yiqilgan urinishni
 * order-service `reclaimFailed` bilan qayta bajaradi. `updatedAt` o'qilmasa —
 * eski shakl (versiyasiz).
 */
export const partnerCancelRequestId = (
  partnerId: string,
  orderId: string,
  updatedAt: unknown,
): string => {
  const base = `partner-cancel:${partnerId}:${orderId}`;
  const ms =
    updatedAt instanceof Date
      ? updatedAt.getTime()
      : typeof updatedAt === 'string' || typeof updatedAt === 'number'
        ? new Date(updatedAt).getTime()
        : NaN;
  return Number.isFinite(ms) && ms > 0 ? `${base}:v${Math.trunc(ms)}` : base;
};

/**
 * HAMKORGA SABAB BILAN UZATILADIGAN `order.create` RAD JAVOBLARI (E1 davomi,
 * Rizo so'rovi 2026-12-09).
 *
 * MUAMMO. `requestPartnerOrderCreate` faqat `ORDER_INTAKE_CLOSED` ni
 * uzatardi, qolgan har qanday xato `null` → 502 «Buyurtma yaratib
 * bo'lmadi» bo'lardi. Validatsiya xatosi (tuman topilmadi, narx, telefon…)
 * ham 502 edi: hamkor uni server xatosi deb 6 marta behuda qayta yuborardi,
 * admini esa faqat «502» ni ko'rib, nimani tuzatishni bilmasdi. Hujjat
 * (MARKETPLACE_API §xatolar) esa 400/404/409 «qayta urinmang, so'rovni
 * tuzating» deydi.
 *
 * QOIDA. Faqat hamkor TUZATA OLADIGAN biznes rad javoblari uzatiladi:
 * 400, 404, 409, 410, 422. Qolganlari avvalgidek 502 (hamkor qayta urinadi):
 *  • 401/403 — bizning ichki so'rovimiz (requester SUPERADMIN) rad etilgan,
 *    ya'ni bizdagi nosozlik — hamkor tuzata olmaydi;
 *  • 408/425/429/5xx, timeout, oddiy `Error` — vaqtinchalik;
 *  • `IDEMPOTENCY_IN_PROGRESS` (409) — ayni kalitli so'rov hali bajarilmoqda,
 *    ya'ni vaqtinchalik — uzatilsa hamkor uni doimiy ziddiyat deb to'xtardi.
 * `ORDER_INTAKE_CLOSED` bu yerga kelmaydi — undan oldin alohida ishlanadi,
 * shartnomasi (inglizcha matn, `reopens_at`) o'zgarmaydi.
 *
 * Xato shakllari `readOrderIntakeClosed` dagidek: RMQ'dan kelgan oddiy
 * obyekt, `RpcException`, yoki `{ error }` / `{ response }` ichida.
 */
const PARTNER_ORDER_REJECTION_STATUSES = new Set<number>([
  400, 404, 409, 410, 422,
]);
const PARTNER_ORDER_REJECTION_MESSAGE_MAX = 500;

export const readPartnerOrderRejection = (
  error: unknown,
): { statusCode: number; message: string; code: string | null } | null => {
  if (!error || typeof error !== 'object') return null;
  const source: unknown =
    error instanceof RpcException ? error.getError() : error;
  if (!source || typeof source !== 'object') return null;
  const candidates: unknown[] = [
    source,
    (source as { error?: unknown }).error,
    (source as { response?: unknown }).response,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const record = candidate as Record<string, unknown>;
    const statusCode = Number(record.statusCode);
    if (!PARTNER_ORDER_REJECTION_STATUSES.has(statusCode)) continue;
    const code =
      typeof record.code === 'string' && record.code.trim()
        ? record.code.trim()
        : null;
    if (
      code === IDEMPOTENCY_ERROR_CODES.IN_PROGRESS ||
      code === ORDER_INTAKE_CLOSED
    ) {
      return null;
    }
    // class-validator `message` massiv bo'lishi mumkin.
    const rawMessage = record.message;
    const message = (
      Array.isArray(rawMessage)
        ? rawMessage
            .filter((part): part is string => typeof part === 'string')
            .join('; ')
        : typeof rawMessage === 'string'
          ? rawMessage
          : ''
    )
      .trim()
      .slice(0, PARTNER_ORDER_REJECTION_MESSAGE_MAX);
    return {
      statusCode,
      message: message || 'Order rejected by Elchi',
      code,
    };
  }
  return null;
};

const PAID_STATUSES = new Set<string>([
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
]);

/**
 * `external_order_id` uchun KELISHILGAN SHAKL (kontrakt: docs/public/MARKETPLACE_API.md §6).
 *
 * NEGA TEKSHIRILADI. Qiymat hamkorda odatda UUID ustuniga yoziladi. Shakli
 * buzilgan qiymat (bo'sh joy, satr ko'chirish, qo'shtirnoq, juda uzun matn)
 * tushsa, qabul qiluvchi tomonda Postgres `22P02` beradi va so'rov **500**
 * bilan tugaydi. Elchi 500 ni VAQTINCHALIK xato deb hisoblaydi: 4 marta
 * qayta uradi, so'ng qator `permanently_failed` bo'lib hodisa yo'qoladi —
 * ya'ni pul ma'lumoti hamkorga umuman yetmaydi (jonli E2E testda aynan shu
 * bo'lgan: jo'natish 6/6 ishlagan, pul ma'lumoti yetmagan).
 *
 * Shakl UUIDdan KENGROQ ataylab: hamkorlarning bir qismi raqamli yoki
 * `ord-9` ko'rinishidagi id ishlatadi va ular muammosiz yetib boradi.
 * Rad etilayotgani — HECH QAYSI qabul qiluvchida ishlamaydigan qiymat.
 */
const EXTERNAL_ORDER_ID_MAX_LEN = 64;
const EXTERNAL_ORDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Shakl buzilgan bo'lsa SABABNI qaytaradi, to'g'ri bo'lsa `null`.
 *
 * Sabab matn bo'lib qaytadi — u jurnalga va outbox qatoridagi `last_error`ga
 * tushadi, ya'ni admin nima noto'g'ri ekanini "HTTP 500" o'rniga aniq ko'radi.
 */
const externalOrderIdRejection = (
  value: string | null | undefined,
): string | null => {
  const raw = value ?? '';
  if (!raw.trim()) return "bo'sh";
  // Chekka bo'sh joy ham nosozlik: qabul qiluvchi uni trim qilmasligi mumkin.
  if (raw !== raw.trim()) return "chekkasida bo'sh joy bor";
  if (raw.length > EXTERNAL_ORDER_ID_MAX_LEN) {
    return `uzunligi ${EXTERNAL_ORDER_ID_MAX_LEN} belgidan oshdi (${raw.length})`;
  }
  if (!EXTERNAL_ORDER_ID_RE.test(raw)) {
    return 'ruxsat etilmagan belgi bor (faqat harf, raqam va `.` `_` `:` `-`)';
  }
  return null;
};

/**
 * Posilka natijasi SHULARDAN biri bo'lsa, kiruvchi buyurtma yo'li sinaladi.
 *
 * Uchalasi ham "bu hodisa mavjud posilkaga tegishli emas" degani:
 *   `no_paths`    — `webhook_payload_paths` sozlanmagan (faqat buyurtma
 *                   qabul qiladigan CRM'da u umuman kerak emas)
 *   `no_status`   — payload'da status yo'q (bitim hodisasida bo'lmaydi)
 *   `no_shipment` — bu havola bo'yicha posilka topilmadi
 *
 * Qolgan natijalar (`updated`, `unchanged`, `unmapped`) MAVJUD posilkaga
 * tegishli — ular yo'lida buyurtma yaratish dublikat yasardi.
 */
const INBOUND_ORDER_OUTCOMES = new Set<string>([
  'no_paths',
  'no_status',
  'no_shipment',
]);

/** Saytdan olingan buyurtmalar (`order.external.import_stats`). */
interface ImportedOrdersStats {
  total: number;
  today: number;
  last_at: string | null;
}

/** «Aloqani sinash» yiqilganda sababi — frontend shu bo'yicha matn tanlaydi. */
export type IntegrationHealthReason =
  | 'auth_failed'
  | 'auth_rejected'
  | 'timeout'
  | 'unreachable'
  | 'server_error'
  | 'endpoint_failed';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

type ExternalRequestInput = {
  slug: string;
  endpoint?: string;
  method?: HttpMethod;
  params?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
  use_auth?: boolean;
  timeout_ms?: number;
  response_path?: string;
  /**
   * Bosh manzil o'rniga (faqat ichki: shablon sinov rejimi —
   * `dispatch_config.sandbox_api_url`). SSRF tekshiruvi baribir ishlaydi.
   */
  base_url?: string | null;
};

type QrSearchInput = {
  slug: string;
  qr_code: string;
  endpoint?: string;
  method?: HttpMethod;
  qr_field?: string;
  response_path?: string;
  timeout_ms?: number;
};

type AuthConfig = {
  token_path?: string;
  login_method?: HttpMethod;
  login_payload_template?: Record<string, unknown>;
  header_prefix?: string;
};

type ExternalSearchConfig = {
  endpoint?: string;
  method?: HttpMethod;
  qr_field?: string;
  use_auth?: boolean;
  query_template?: Record<string, unknown>;
  body_template?: Record<string, unknown>;
  headers?: Record<string, string>;
  response_path?: string;
  timeout_ms?: number;
};

type ExternalUpdateConfig = {
  endpoint?: string;
  method?: HttpMethod;
  order_id_field?: string;
  status_field?: string;
  /**
   * Buyurtma ID so'rov TANASIDA ham yuborilsinmi (Beepost hujjati:
   * `include_order_id_in_body`). Sukut `true` — Courier API (Lidershop,
   * Alion) `{ order_id, status }` talab qiladi. `false` — faqat `{status}`,
   * ID yo'lda (`/orders/{id}/status`).
   */
  include_order_id_in_body?: boolean;
  use_auth?: boolean;
  query_template?: Record<string, unknown>;
  body_template?: Record<string, unknown>;
  headers?: Record<string, string>;
  response_path?: string;
  timeout_ms?: number;
};

/**
 * SOLISHTIRUVCHI (DOZ6dtJn) — tashuvchidan bitta posilka holatini so'rash.
 *
 * `endpoint`/`query_template`/`body_template` da `{{external_ref}}`,
 * `{{tracking_number}}`, `{{order_id}}` o'rnatiladi. `status_path` — javobdan
 * TASHUVCHI holatini olish yo'li; u keyin webhook bilan AYNI xarita
 * (`status_mapping`) orqali ichki holatga aylanadi. Javobdagi summalar
 * O'QILMAYDI.
 */
type StatusQueryConfig = {
  endpoint?: string;
  method?: HttpMethod;
  use_auth?: boolean;
  query_template?: Record<string, unknown>;
  body_template?: Record<string, unknown>;
  headers?: Record<string, string>;
  status_path?: string;
  timeout_ms?: number;
  /** Ichki: shablon sinov rejimi bosh manzili (`sandbox_api_url`). */
  base_url?: string | null;
};

type StatusSyncConfig = {
  /**
   * Saytga status yuborish yoqilganmi. `false` — navbatga HECH NARSA
   * yozilmaydi (ilgari o'chiq saytda ham har status xato qator bo'lib
   * yig'ilardi). Berilmagan — eski yozuvlar: endpoint bo'lsa yoqilgan.
   */
  enabled?: boolean;
  /**
   * Operator «Yuborilsin»ni o'chirgan hodisalar (`sold`, `canceled`,
   * `rollback`, `waiting`). Qiymati xaritada saqlanib qoladi — qayta
   * yoqilganda yo'qolmaydi.
   */
  skip_actions?: string[];
  auth?: AuthConfig;
  external_search?: ExternalSearchConfig;
  external_update?: ExternalUpdateConfig;
  status_query?: StatusQueryConfig;
};

type FindAllIntegrationsQuery = {
  is_active?: boolean | string;
  status?: string;
  /** Rol bo'yicha filtr — UI ulanishlarni rol guruhlariga ajratadi. */
  role?: string;
  category?: string;
  market_id?: string;
  from_date?: string;
  to_date?: string;
  page?: number;
  limit?: number;
  /** Qidiruv (2026-11-27): integratsiya nomi yoki slug'i (ILIKE) — sahifalashdan OLDIN. */
  search?: string;
};

type SyncHistoryQuery = {
  integration_id?: string;
  /** Odatda 'success' yoki 'failed'; erkin satr sifatida filtrlanadi. */
  status?: string;
  from_date?: string;
  to_date?: string;
  page?: number;
  limit?: number;
};

/**
 * Hamkorda `webhook_url` yo'q — yuborishga manzil yo'q degan SIGNAL.
 *
 * Oddiy xatodan ajratish SHART: oddiy xato retry hisobini yoqadi va
 * 4 urinishdan keyin `permanently_failed` beradi. Sozlama yo'qligi esa
 * hodisaning aybi emas — u kutib turishi va sozlangach yetkazilishi kerak.
 */
class PartnerWebhookNotConfiguredError extends Error {
  constructor(message = 'hamkorda webhook_url sozlanmagan') {
    super(message);
    this.name = 'PartnerWebhookNotConfiguredError';
  }
}

/**
 * Hamkorda `webhook_secret` yo'q (yoki deshifrlanmadi) — IMZOLASH MUMKIN
 * EMAS degan signal.
 *
 * ⚠️ NEGA ALOHIDA XATO, NEGA BO'SH KALIT EMAS. Ilgari bu yerda `?? ''`
 * turardi: sekret bo'lmasa imzo BO'SH kalit bilan hisoblanib yuborilardi.
 * Qabul qiluvchi uni yaroqsiz deb 401 qaytarardi, Elchi esa 401'ni oddiy
 * yetkazish xatosi deb bilib qayta urinardi — ya'ni sozlama yo'qligi
 * "tarmoq muammosi"dek ko'rinardi va hech qayerda to'g'ri sabab yozilmasdi.
 * Jonli E2E'da aynan shu bo'ldi: qaytgan imzo `hmac('', body)` bilan mos
 * keldi va pul ma'lumoti BeePostga yetmadi.
 *
 * `PartnerWebhookNotConfiguredError` dan MEROS: sozlama yo'qligi baribir
 * hodisaning aybi emas — qator `awaiting_config`da kutadi, urinish
 * hisoblanmaydi (yuqoridagi izohga qarang).
 */
class PartnerWebhookSecretMissingError extends PartnerWebhookNotConfiguredError {
  constructor(
    message = "hamkorda webhook_secret sozlanmagan — imzo qo'yib bo'lmaydi",
  ) {
    super(message);
    this.name = 'PartnerWebhookSecretMissingError';
  }
}

/**
 * Xato DOIMIY — ayni tanani qayta yuborish ayni javobni beradi.
 *
 * Ilgari yetkazuvchi hamma xatoni bir xil ko'rardi va har birini 4 marta
 * qayta urardi. Vaqtinchalik xato (tarmoq, hamkor serveri yiqilgan — 5xx)
 * uchun bu to'g'ri, lekin 4xx uchun BEKOR: qabul qiluvchi "bu so'rov
 * noto'g'ri" deyapti, kutish uni to'g'rilamaydi. Natijada nosozlik 4
 * urinish + 21 daqiqa backoff davomida yashirinib turardi, monitorda esa
 * hammasi `pending` bo'lib ko'rinardi.
 *
 * Shuning uchun 4xx darhol `permanently_failed` bo'ladi — aniq sabab bilan,
 * admin monitoriga ko'rinadigan holda (qo'lda "retry" yo'li ochiq qoladi).
 */
export class PartnerWebhookPermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PartnerWebhookPermanentError';
  }
}

/**
 * 4xx ichidagi ISTISNOLAR — bular vaqtinchalik va qayta urinishga arziydi:
 *   408 Request Timeout · 409 Conflict · 423 Locked · 425 Too Early ·
 *   429 Too Many Requests
 *
 * 429 ni doimiy deb belgilash ayniqsa xato bo'lardi: hamkor "hozir emas,
 * keyinroq" deyapti, biz esa hodisani butunlay tashlab yuborardik.
 *
 * E5 (Rizo qop auditi, 2026-12-09): 409 va 423 qo'shildi. Qabul qiluvchilar
 * ularni odatda «hozir shu yozuv band / parallel yangilanish» uchun
 * qaytaradi (optimistik qulf, buyurtma boshqa tranzaksiyada) — bir necha
 * daqiqadan keyin ayni tana qabul qilinadi. Doimiy deb belgilash hodisani
 * (masalan `sold` ni) birinchi to'qnashuvdayoq yo'qotardi. Takrorni hamkor
 * `event_id` bo'yicha ajratadi (MARKETPLACE_API §6.4), shuning uchun qayta
 * yuborish xavfsiz. Qolgan 4xx (400/401/403/404/410/413/422…) — DOIMIY.
 * Hujjat: docs/public/MARKETPLACE_API.md §6.3.
 */
const RETRYABLE_4XX = new Set<number>([408, 409, 423, 425, 429]);

@Injectable()
export class IntegrationServiceService {
  private readonly logger = new Logger(IntegrationServiceService.name);
  private readonly tokenCache = new Map<
    string,
    { token: string; expiresAt: number }
  >();
  // No default fallback by design: an environment without INTEGRATION_CREDENTIAL_SECRET
  // must not boot, otherwise stored credentials would silently encrypt with a
  // publicly-known key. Joi validation guarantees presence at startup.
  // Optional PREVIOUS key supports rotation: rows encrypted with the older
  // secret can still be decrypted, then re-encrypted with the primary on next save.
  private readonly primaryKey = createHash('sha256')
    .update(process.env.INTEGRATION_CREDENTIAL_SECRET!)
    .digest();
  private readonly previousKey = process.env
    .INTEGRATION_CREDENTIAL_SECRET_PREVIOUS
    ? createHash('sha256')
        .update(process.env.INTEGRATION_CREDENTIAL_SECRET_PREVIOUS)
        .digest()
    : null;

  constructor(
    @InjectRepository(ExternalIntegration)
    private readonly integrationRepo: Repository<ExternalIntegration>,
    @InjectRepository(SyncQueue)
    private readonly syncQueueRepo: Repository<SyncQueue>,
    @InjectRepository(SyncHistory)
    private readonly syncHistoryRepo: Repository<SyncHistory>,
    @InjectRepository(ProviderWebhookLog)
    private readonly webhookLogRepo: Repository<ProviderWebhookLog>,
    @InjectRepository(ProviderShipment)
    private readonly shipmentRepo: Repository<ProviderShipment>,
    @InjectRepository(ProviderReceivable)
    private readonly receivableRepo: Repository<ProviderReceivable>,
    @InjectRepository(ProviderRemittance)
    private readonly remittanceRepo: Repository<ProviderRemittance>,
    @InjectRepository(Partner)
    private readonly partnerRepo: Repository<Partner>,
    @InjectRepository(PartnerMarketRef)
    private readonly partnerMarketRefRepo: Repository<PartnerMarketRef>,
    @InjectRepository(PartnerShipmentRef)
    private readonly partnerShipmentRefRepo: Repository<PartnerShipmentRef>,
    @InjectRepository(PartnerProductRef)
    private readonly partnerProductRefRepo: Repository<PartnerProductRef>,
    @InjectRepository(PartnerWebhookOutbox)
    private readonly partnerWebhookOutboxRepo: Repository<PartnerWebhookOutbox>,
    @InjectRepository(InboundDealRef)
    private readonly inboundDealRefRepo: Repository<InboundDealRef>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentTxnRepo: Repository<PaymentTransaction>,
    private readonly activityLog: ActivityLogService,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('CATALOG') private readonly catalogClient: ClientProxy,
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('NOTIFICATION') private readonly notificationClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    /**
     * fix3b (LC-13) — hamkor posilkasining viloyatini tumandan aniqlash
     * uchun. Oxirida va `@Optional()`: pozitsion konstruktor bilan
     * yaratiladigan eski speclar buzilmasin. Yo'q bo'lsa viloyat
     * aniqlanmaydi (aniq xato bilan rad etiladi, NULL yozilmaydi).
     */
    @Optional()
    @Inject('LOGISTICS')
    private readonly logisticsClient?: ClientProxy,
    /**
     * 2-xil yetkazuvchi (2026-12-03): kuryerni ulanish bilan birga yaratish
     * yoki mavjud HQ kuryerini tekshirish — 1-xil (Carrier API) bilan AYNI
     * identity/branch buyruqlari. Ixtiyoriy: eski speclar buzilmasin.
     */
    @Optional()
    @Inject(CARRIER_LINK_PROVIDER)
    private readonly carrierAccounts?: CarrierLinkProvider,
    /**
     * CRM ulagichi (amoCRM / Bitrix24, 2026-12-06) — status navbati CRM
     * ulanishida natijani shu orqali bitim bosqichiga qaytaradi. Oxirida va
     * `@Optional()`: pozitsion konstruktorli eski speclar buzilmasin.
     */
    @Optional()
    private readonly crmService?: CrmService,
  ) {}

  /** `crm_config` sirlari — `encryptCredential` bilan AYNI format. */
  private readonly crmSecretBox = new CrmSecretBox();

  /**
   * `crm_config` ni tekshirib BAZA shakliga keltiradi (sirlar shifrlanadi).
   * Noto'g'ri qiymat — 400, hech narsa yozilmaydi.
   */
  private buildCrmConfig(
    input: unknown,
    existing: ExternalIntegration['crm_config'],
  ): NonNullable<ExternalIntegration['crm_config']> {
    try {
      return buildCrmConfigForStorage(
        input,
        existing ?? null,
        this.crmSecretBox,
      );
    } catch (error) {
      if (error instanceof CrmConfigError) this.badRequest(error.message);
      throw error;
    }
  }

  private badRequest(message: string): never {
    throw new RpcException(errorRes(message, 400));
  }

  private notFound(message: string): never {
    throw new RpcException(errorRes(message, 404));
  }

  private conflict(message: string): never {
    throw new RpcException(errorRes(message, 409));
  }

  private forbidden(message: string): never {
    throw new RpcException(errorRes(message, 403));
  }

  // ===== Partner API (Elchi Partner API) — C1.2 + C1.3 =====

  /** API kalitni SHA-256 hash'ga aylantiradi (parol kabi — ochiq saqlanmaydi). */
  private hashApiKey(apiKey: string): string {
    return createHash('sha256').update(apiKey).digest('hex');
  }

  /** Tasodifiy (crypto) API kalit yaratadi. Faqat bir marta ko'rsatiladi. */
  private generatePartnerApiKey(): string {
    return `elp_${randomBytes(32).toString('hex')}`;
  }

  /**
   * Webhook imzo kaliti (avto). Ilgari operator kalitni o'zi o'ylab yozardi
   * (qisqa, takroriy, chatda yuborilgan). Endi yaratishda berilmasa shu
   * yerda yaratiladi va yaratish javobida BIR MARTA ko'rsatiladi; bazada —
   * AES-shifrlangan (qo'lda berilgani kabi).
   */
  private generatePartnerWebhookSecret(): string {
    return `whsec_${randomBytes(32).toString('hex')}`;
  }

  /** `kind` maydoni: berilmasa — sukut, noma'lum qiymat — 400. */
  private resolvePartnerKind(
    raw: unknown,
    fallback: PartnerKind = DEFAULT_PARTNER_KIND,
  ): PartnerKind {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const kind = toText(raw).trim();
    if (!isPartnerKind(kind)) {
      this.badRequest(`kind faqat: ${PARTNER_KINDS.join(' | ')}`);
    }
    return kind;
  }

  /**
   * Tashqi hamkorning `X-Api-Key` kalitini tekshiradi (gateway guardidan
   * chaqiriladi). Kalit hash bo'yicha topiladi. `is_active` ham qaytadi —
   * guard qaror qiladi: topilmasa 401, faol emas 403, aks holda o'tadi.
   */
  /**
   * API kalitni tekshiradi va guard qaror qabul qilishi uchun kerakli
   * ma'lumotni qaytaradi.
   *
   * ⚠️ `ip_allowlist` HAM qaytariladi. Ilgali qaytarilmasdi va guard uni
   * tekshirmasdi — ya'ni maydon bazada, admin API'da va UI'da bor edi, lekin
   * HECH NARSA QILMASDI. Operator uni to'ldirib, kirish cheklangan deb
   * o'ylardi; aslida har qanday IP'dan ishlardi. Bu yolg'on xavfsizlik
   * hissi — yo'qligidan yomonroq.
   */
  async validatePartnerKey(apiKey: string): Promise<{
    id: string;
    name: string;
    is_active: boolean;
    ip_allowlist: string[] | null;
  } | null> {
    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      return null;
    }
    const partner = await this.partnerRepo.findOne({
      where: { api_key_hash: this.hashApiKey(apiKey), isDeleted: false },
      select: {
        id: true,
        name: true,
        is_active: true,
        ip_allowlist: true as never,
      },
    });
    return partner
      ? {
          id: partner.id,
          name: partner.name,
          is_active: partner.is_active,
          ip_allowlist: partner.ip_allowlist ?? null,
        }
      : null;
  }

  /**
   * Yangi hamkor yaratadi. API kalit shu javobda BIR MARTA qaytadi; bazada
   * faqat uning hash'i saqlanadi. webhook_secret AES bilan shifrlanadi.
   */
  async createPartner(dto: {
    name?: string;
    kind?: string | null;
    webhook_url?: string | null;
    webhook_secret?: string | null;
    sandbox_webhook_url?: string | null;
    sandbox_webhook_secret?: string | null;
    ip_allowlist?: string[] | null;
    intake_cutoff_exempt?: boolean;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    if (!dto?.name?.trim()) {
      this.badRequest('name majburiy');
    }
    // P0-3: faqat aniq boolean (gateway ham `@IsBoolean`), sukut false.
    if (
      dto.intake_cutoff_exempt !== undefined &&
      typeof dto.intake_cutoff_exempt !== 'boolean'
    ) {
      this.badRequest('intake_cutoff_exempt true yoki false bo‘lishi kerak');
    }
    const kind = this.resolvePartnerKind(dto.kind);
    // SSRF himoyasi: webhook_url ichki/loopback/metadata host'ga yo'naltirmasin —
    // C2.3 outbound webhook dispatcher aynan shu URL'ga POST qiladi.
    if (dto.webhook_url) {
      await this.assertOutboundUrlSafe(dto.webhook_url);
    }
    /**
     * ⚠️ MANZIL BOR, SEKRET YO'Q — BU HOLAT SAQLANMAYDI.
     *
     * Bunday hamkor "sozlangandek" ko'rinadi, amalda esa har hodisa
     * imzosiz qoladi: qabul qiluvchi 401 qaytaradi va qator sozlama
     * yo'qligi sababli emas, "yetkazib bo'lmadi" deb aylanaveradi.
     * Shart YOZISH vaqtida tekshiriladi — o'shanda operator ekranda
     * sababni ko'radi.
     */
    /**
     * 2026-12-03 (Integratsiyalar qayta dizayni): sekret berilmasa (yoki
     * bo'sh bo'lsa) — AVTO yaratiladi va javobda bir marta qaytadi. Shu bois
     * «manzil bor, sekret yo'q» holati yaratishda endi umuman yuzaga
     * kelmaydi. Qo'lda berilgan sekret avvalgidek qabul qilinadi.
     */
    const explicitSecret = String(dto.webhook_secret ?? '').trim();
    const generatedSecret = explicitSecret
      ? null
      : this.generatePartnerWebhookSecret();
    const webhookSecret = explicitSecret || generatedSecret!;
    /**
     * ⚠️ SANDBOX MAYDONLARI YARATISHDA HAM SAQLANADI.
     *
     * Ilgari bu metod ularni UMUMAN o'qimasdi — ya'ni gateway DTO'si
     * qabul qilgan taqdirda ham qiymat jimgina yo'qolardi. Operator
     * "Sandbox manzili" ni to'ldirib ulanish yaratardi, keyin panelda
     * maydon BO'SH turardi va nima uchun ekanini tushunmasdi.
     */
    if (dto.sandbox_webhook_url) {
      // Asosiy manzil bilan AYNI guard — sandbox ham tashqi so'rov qiladi.
      await this.assertOutboundUrlSafe(dto.sandbox_webhook_url);
    }
    const apiKey = this.generatePartnerApiKey();
    const saved = await this.partnerRepo.save(
      this.partnerRepo.create({
        name: dto.name.trim(),
        kind,
        api_key_hash: this.hashApiKey(apiKey),
        webhook_url: dto.webhook_url ?? null,
        webhook_secret: this.encryptCredential(webhookSecret),
        sandbox_webhook_url: dto.sandbox_webhook_url ?? null,
        sandbox_webhook_secret: this.encryptCredential(
          dto.sandbox_webhook_secret ?? null,
        ),
        /**
         * ⚠️ YARATISHDA HAR DOIM O'CHIQ — ataylab.
         *
         * Usta yarim to'ldirilib yakunlanishi mumkin (manzil bor, sekret
         * yo'q yoki manzil xato). Kalit avtomatik yoqilsa, HAQIQIY
         * hodisalar nusxasi tekshirilmagan manzilga darhol oqib ketardi.
         * Operator sozlamani ko'rib chiqib, keyin o'zi yoqadi — va
         * o'shanda shartlar tekshiriladi.
         */
        sandbox_enabled: false,
        ip_allowlist: dto.ip_allowlist ?? null,
        /**
         * P0-3 (ega 2026-12-09): ustada (Integratsiyalar → yangi ulanish)
         * katak bor — yaratishda ham qabul qilinadi. Sandboxdan farqi:
         * ma'lumot tashqariga oqmaydi, bu faqat operatorning aniq tanlovi.
         */
        intake_cutoff_exempt: dto.intake_cutoff_exempt === true,
        is_active: true,
      }),
    );

    // Sir (kalit/secret) HECH QACHON log qilinmaydi — faqat identifikatsiya.
    await this.activityLog.log({
      entity_type: 'Partner',
      entity_id: String(saved.id),
      action: ActivityAction.CREATED,
      new_value: {
        name: saved.name,
        kind: saved.kind ?? kind,
        is_active: saved.is_active,
        intake_cutoff_exempt: Boolean(saved.intake_cutoff_exempt),
        // Sir QIYMATI emas — faqat avto yaratilgani.
        webhook_secret_generated: Boolean(generatedSecret),
      },
      ...this.auditActor(dto?.requester),
    });

    // api_key (va avto sekret) faqat SHU javobda — keyin qayta ko'rsatilmaydi.
    return successRes(
      {
        id: saved.id,
        name: saved.name,
        kind: saved.kind ?? kind,
        api_key: apiKey,
        /**
         * Faqat AVTO yaratilganda qaytadi (qo'lda berilganini operator
         * biladi — javobda takrorlash uni yana bir joyda qoldirardi).
         */
        ...(generatedSecret ? { webhook_secret: generatedSecret } : {}),
        webhook_secret_generated: Boolean(generatedSecret),
        is_active: saved.is_active,
      },
      201,
      'partner created',
    );
  }

  /**
   * Hamkor sozlamalarini yangilaydi: nom, webhook manzili/sekreti, IP ro'yxati.
   *
   * NEGA KERAK: avval bu maydonlar FAQAT yaratishda berilardi. Webhook manzili
   * o'zgarsa (tunnel, domen ko'chishi) yagona yo'l — yangi hamkor yaratish
   * bo'lardi, ya'ni API kalit ham almashardi va ulangan tomon qayta
   * sozlanishi kerak bo'lardi.
   *
   * MAYDON SEMANTIKASI:
   *   • `undefined` — TEGILMAYDI (mavjud qiymat saqlanadi);
   *   • bo'sh satr  — TOZALANADI (webhook o'chiriladi).
   * Ikkisi ataylab ajratilgan: bo'sh forma maydonini "o'chir" deb tushunish
   * ishlab turgan webhookni jimgina uzib qo'yardi.
   *
   * API kalit bu yerda O'ZGARMAYDI — buning uchun alohida `rotate_key` bor.
   */
  async updatePartner(
    id: string,
    dto: {
      name?: string;
      webhook_url?: string | null;
      webhook_secret?: string | null;
      sandbox_webhook_url?: string | null;
      sandbox_webhook_secret?: string | null;
      sandbox_enabled?: boolean;
      intake_cutoff_exempt?: boolean;
      ip_allowlist?: string[] | null;
      kind?: string;
      status_map?: Record<string, unknown> | null;
    },
    requester?: { id?: string; roles?: string[] } | null,
  ) {
    const partner = await this.partnerRepo.findOne({
      where: { id: String(id), isDeleted: false },
    });
    if (!partner) {
      this.notFound('Partner topilmadi');
    }

    const changed: Record<string, unknown> = {};

    if (dto.name !== undefined) {
      const name = String(dto.name).trim();
      if (!name) {
        this.badRequest("name bo'sh bo'lishi mumkin emas");
      }
      partner.name = name;
      changed.name = name;
    }

    // Tur — qaysi tabda turishi (API'ga ta'sir qilmaydi).
    if (dto.kind !== undefined) {
      partner.kind = this.resolvePartnerKind(dto.kind, partner.kind);
      changed.kind = partner.kind;
    }

    /**
     * STATUS LUG'ATI — butun lug'at almashtiriladi (qismlab emas): ekran
     * jadvalni to'liq yuboradi, bo'sh qiymat = «sozlanmagan». `null` / `{}`
     * — lug'at o'chadi (bugungi xatti-harakat). Xato — 400, hech narsa
     * saqlanmaydi.
     */
    if (dto.status_map !== undefined) {
      const result = normalizePartnerStatusMap(dto.status_map);
      if (!result.ok) {
        this.badRequest(result.message);
      }
      changed.status_map = {
        old: partner.status_map ?? null,
        new: result.map,
      };
      partner.status_map = result.map;
    }

    if (dto.webhook_url !== undefined) {
      const url =
        dto.webhook_url === null ? '' : String(dto.webhook_url).trim();
      if (url) {
        // SSRF himoyasi yaratishdagi bilan AYNI — tahrir orqali ichki
        // manzilga o'tib ketish yo'li ochilib qolmasin.
        await this.assertOutboundUrlSafe(url);
        partner.webhook_url = url;
      } else {
        partner.webhook_url = null;
      }
      changed.webhook_url = partner.webhook_url;
    }

    if (dto.webhook_secret !== undefined) {
      const secret =
        dto.webhook_secret === null ? '' : String(dto.webhook_secret).trim();
      partner.webhook_secret = secret ? this.encryptCredential(secret) : null;
      // Sir QIYMATI hech qachon loglanmaydi — faqat o'zgargani.
      changed.webhook_secret_changed = true;
    }

    /**
     * ⚠️ YAKUNIY HOLAT TEKSHIRILADI, ALOHIDA MAYDON EMAS.
     *
     * "Manzil bor, sekret yo'q" ikki yo'l bilan yuzaga keladi: manzil
     * QO'SHILADI (sekretsiz) yoki sekret O'CHIRILADI (manzil qolib).
     * Ikkalasi ham imzosiz webhookka olib keladi — 401 va cheksiz qayta
     * urinish. Shu bois shart ikkala maydon qo'llangandan KEYIN, saqlashdan
     * OLDIN tekshiriladi.
     */
    if (
      (dto.webhook_url !== undefined || dto.webhook_secret !== undefined) &&
      partner.webhook_url &&
      !partner.webhook_secret
    ) {
      this.badRequest(
        '`webhook_url` bor hamkorda `webhook_secret` ham bo‘lishi shart — ' +
          'imzosiz (bo‘sh kalitli) webhook qabul qiluvchida 401 bo‘ladi. ' +
          'Webhookni butunlay o‘chirish uchun `webhook_url` ni tozalang.',
      );
    }

    if (dto.sandbox_webhook_url !== undefined) {
      const url =
        dto.sandbox_webhook_url === null
          ? ''
          : String(dto.sandbox_webhook_url).trim();
      if (url) {
        // Asosiy manzil bilan AYNI guard — sandbox ham tashqi so'rov qiladi,
        // ya'ni SSRF xavfi bir xil.
        await this.assertOutboundUrlSafe(url);
        partner.sandbox_webhook_url = url;
      } else {
        partner.sandbox_webhook_url = null;
      }
      changed.sandbox_webhook_url = partner.sandbox_webhook_url;
    }

    if (dto.sandbox_webhook_secret !== undefined) {
      const secret =
        dto.sandbox_webhook_secret === null
          ? ''
          : String(dto.sandbox_webhook_secret).trim();
      partner.sandbox_webhook_secret = secret
        ? this.encryptCredential(secret)
        : null;
      // Sir QIYMATI hech qachon loglanmaydi — faqat o'zgargani.
      changed.sandbox_webhook_secret_changed = true;
    }

    /**
     * SANDBOX KALITI.
     *
     * ⚠️ YOQISHDA SHARTLAR TEKSHIRILADI. Manzil yoki o'z sekreti bo'lmasa
     * kalit yoqilsa — operator "yoqdim" deb o'ylab yuradi, nusxa esa
     * ketmaydi va sabab faqat server logida qoladi. Shu bois xato YOZISH
     * vaqtida qaytariladi.
     */
    if (dto.sandbox_enabled !== undefined) {
      const next = Boolean(dto.sandbox_enabled);
      if (next) {
        const url = String(partner.sandbox_webhook_url ?? '').trim();
        if (!url) {
          this.badRequest(
            'Sandbox yoqish uchun sandbox manzili shart — hodisa nusxasi ' +
              'qayerga yuborilishi noma‘lum.',
          );
        }
        if (!partner.sandbox_webhook_secret) {
          this.badRequest(
            'Sandbox yoqish uchun ALOHIDA sandbox sekreti shart. Prodakshn ' +
              'sekreti sinov muhitiga yuborilmaydi: sinov muhitlari kamroq ' +
              'himoyalangan va kalit oqib ketsa u bilan haqiqiy webhook ' +
              'imzolash mumkin bo‘lardi.',
          );
        }
      }
      partner.sandbox_enabled = next;
      changed.sandbox_enabled = next;
    }

    /**
     * KUNLIK CHEGARADAN OZOD (ega 2026-12-09, P0-3). Faqat aniq `boolean` —
     * `"false"` satri `Boolean()` bilan `true` bo'lib qolardi. O'zgarish
     * order-service'da ≤60 s ichida kuchga kiradi (ozod marketlar keshi).
     */
    if (dto.intake_cutoff_exempt !== undefined) {
      if (typeof dto.intake_cutoff_exempt !== 'boolean') {
        this.badRequest('intake_cutoff_exempt true yoki false bo‘lishi kerak');
      }
      partner.intake_cutoff_exempt = dto.intake_cutoff_exempt;
      changed.intake_cutoff_exempt = dto.intake_cutoff_exempt;
    }

    if (dto.ip_allowlist !== undefined) {
      const list = Array.isArray(dto.ip_allowlist)
        ? dto.ip_allowlist.map((v) => String(v).trim()).filter(Boolean)
        : [];
      partner.ip_allowlist = list.length ? list : null;
      changed.ip_allowlist = partner.ip_allowlist;
    }

    if (!Object.keys(changed).length) {
      this.badRequest("O'zgartirish uchun hech qanday maydon berilmadi");
    }

    await this.partnerRepo.save(partner);

    /**
     * `webhook_url` QO'YILGAN bo'lsa, sozlama yo'qligi tufayli kutib turgan
     * hodisalarni navbatga qaytaramiz.
     *
     * Busiz `awaiting_config` qatorlari abadiy o'sha holatda qolardi va
     * operator ularni qo'lda bittalab "qayta yuborish" qilishi kerak bo'lardi
     * — sozlashning ma'nosi esa aynan shu hodisalarni yetkazish edi.
     */
    let requeued = 0;
    if (partner.webhook_url) {
      /**
       * ⚠️ DEDUP-XAVFSIZ REQUEUE (bug: PATCH -> 500, lekin saqlaydi).
       *
       * Ilgari bu yer BARCHA `awaiting_config` qatorlarni BIR VAQTDA `pending`
       * ga o'girardi. `IDX_PWO_DEDUP` esa `(partner_id, order_id, new_status)`
       * bo'yicha QISMAN unique — faqat `status IN ('pending','processing')`
       * ustida. Shu bois:
       *   - bir xil (order, new_status) uchun ikkita `awaiting_config` qator
       *     bo'lsa (takroriy hodisa, webhook_url null turganda), ikkalasi ham
       *     `pending` bo'lib IKKI pending -> 23505 unique violation, YOKI
       *   - `awaiting_config` qator kaliti allaqachon `pending`/`processing`
       *     qatorники bilan bir xil bo'lsa,
       * `UPDATE` butunlay yiqilardi. `partnerRepo.save` esa undan OLDIN
       * bajarilgani uchun webhook_url SAQLANARDI — natijada 500 qaytsa ham
       * o'zgarish qolib ketardi (aynan shu chalg'ituvchi bug).
       *
       * Endi: har bir (order_id, new_status) kaliti uchun FAQAT bitta qator
       * `pending` ga ko'tariladi va faol (pending/processing) kalit bilan
       * to'qnashadigani ko'tarilmaydi. Qolgan takroriy qatorlar terminal
       * `completed` ga o'tkaziladi (bir xil hodisa sibling qator orqali
       * yetkaziladi; qayta yuborish shart emas) — aks holda ular abadiy
       * `awaiting_config` bo'lib qolib, keyingi requeue'da yana to'qnashardi.
       */
      const waiting = await this.partnerWebhookOutboxRepo.find({
        where: { partner_id: String(partner.id), status: 'awaiting_config' },
        select: ['id', 'order_id', 'new_status'],
      });
      if (waiting.length > 0) {
        const active = await this.partnerWebhookOutboxRepo.find({
          where: {
            partner_id: String(partner.id),
            status: In(['pending', 'processing']),
          },
          select: ['order_id', 'new_status'],
        });
        const dedupKey = (r: { order_id: string; new_status: string | null }) =>
          `${r.order_id} ${r.new_status ?? ''}`;
        const blocked = new Set(active.map(dedupKey));
        const seen = new Set<string>();
        const promoteIds: string[] = [];
        const supersededIds: string[] = [];
        for (const row of waiting) {
          const key = dedupKey(row);
          if (blocked.has(key) || seen.has(key)) {
            supersededIds.push(row.id);
          } else {
            seen.add(key);
            promoteIds.push(row.id);
          }
        }
        if (promoteIds.length > 0) {
          await this.partnerWebhookOutboxRepo.update(
            { id: In(promoteIds) },
            { status: 'pending', next_retry_at: new Date(), last_error: null },
          );
          requeued = promoteIds.length;
        }
        if (supersededIds.length > 0) {
          await this.partnerWebhookOutboxRepo.update(
            { id: In(supersededIds) },
            {
              status: 'completed',
              last_error:
                'dedup: bir xil hodisa boshqa qator orqali yetkazildi',
            },
          );
        }
      }
      if (requeued > 0) {
        this.logger.log(
          `partner ${partner.id}: webhook_url sozlandi — ${requeued} ta ` +
            `kutib turgan hodisa navbatga qaytarildi`,
        );
        // Darhol urinamiz — operator natijani kutib turgan bo'ladi.
        void this.processPendingPartnerWebhooks(Math.min(requeued, 50)).catch(
          () => undefined,
        );
      }
    }

    await this.activityLog.log({
      entity_type: 'Partner',
      entity_id: String(partner.id),
      action: ActivityAction.UPDATED,
      new_value:
        requeued > 0 ? { ...changed, requeued_webhooks: requeued } : changed,
      ...this.auditActor(requester),
    });

    return successRes(
      {
        id: partner.id,
        name: partner.name,
        kind: partner.kind ?? DEFAULT_PARTNER_KIND,
        webhook_url: partner.webhook_url,
        sandbox_webhook_url: partner.sandbox_webhook_url,
        sandbox_enabled: partner.sandbox_enabled,
        intake_cutoff_exempt: Boolean(partner.intake_cutoff_exempt),
        is_active: partner.is_active,
        status_map: partner.status_map ?? {},
        requeued_webhooks: requeued,
      },
      200,
      'partner updated',
    );
  }

  /**
   * Bitta hamkor (admin sahifasi) — SIRLARSIZ: kalit hash va sekretlar
   * qaytmaydi, faqat «sozlanganmi» bayroqlari. `status_map_catalog` —
   * lug'at jadvalining qatorlari (bizning 10 ta chiquvchi statusimiz),
   * frontend ro'yxatni o'zi yozmasin.
   */
  async getPartner(id: string) {
    const partnerId = String(id ?? '').trim();
    const partner = /^\d{1,18}$/.test(partnerId)
      ? await this.partnerRepo.findOne({
          where: { id: partnerId, isDeleted: false },
        })
      : null;
    if (!partner) {
      this.notFound('Partner topilmadi');
    }
    const counts = await this.partnerParcelCounts([String(partner.id)]);
    return successRes(
      {
        id: String(partner.id),
        name: partner.name,
        kind: partner.kind ?? DEFAULT_PARTNER_KIND,
        /** «Bugun kelgan», «Yo'lda» (`partnerParcelCounts`); `null` — olinmadi. */
        parcels: counts?.get(String(partner.id)) ?? null,
        is_active: partner.is_active,
        webhook_url: partner.webhook_url ?? null,
        has_webhook_secret: Boolean(partner.webhook_secret),
        sandbox_webhook_url: partner.sandbox_webhook_url ?? null,
        sandbox_enabled: Boolean(partner.sandbox_enabled),
        has_sandbox_secret: Boolean(partner.sandbox_webhook_secret),
        intake_cutoff_exempt: Boolean(partner.intake_cutoff_exempt),
        ip_allowlist: partner.ip_allowlist ?? null,
        status_map: partner.status_map ?? {},
        status_map_catalog: PARTNER_STATUS_MAP_CATALOG,
        created_at: partner.createdAt,
      },
      200,
      'partner',
    );
  }

  /**
   * API kalitni yangilaydi (rotate). Eski kalit darhol ishlamay qoladi (hash
   * o'zgaradi → validate topa olmaydi → 401), yangisi shu javobda bir marta.
   */
  async rotatePartnerKey(
    id: string,
    requester?: { id?: string; roles?: string[] } | null,
  ) {
    const partner = await this.partnerRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!partner) {
      this.notFound('Partner topilmadi');
    }
    const apiKey = this.generatePartnerApiKey();
    partner.api_key_hash = this.hashApiKey(apiKey);
    await this.partnerRepo.save(partner);

    await this.activityLog.log({
      entity_type: 'Partner',
      entity_id: String(id),
      action: ActivityAction.UPDATED,
      new_value: { key_rotated: true },
      ...this.auditActor(requester),
    });

    return successRes(
      { id: partner.id, api_key: apiKey },
      200,
      'partner key rotated',
    );
  }

  /** Hamkorni faollashtiradi/o'chiradi. Faol bo'lmaganда /partner/* → 403. */
  async setPartnerActive(
    id: string,
    isActive: boolean,
    requester?: { id?: string; roles?: string[] } | null,
  ) {
    const partner = await this.partnerRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!partner) {
      this.notFound('Partner topilmadi');
    }
    partner.is_active = Boolean(isActive);
    await this.partnerRepo.save(partner);

    await this.activityLog.log({
      entity_type: 'Partner',
      entity_id: String(id),
      action: ActivityAction.UPDATED,
      new_value: { is_active: partner.is_active },
      ...this.auditActor(requester),
    });

    return successRes(
      { id: partner.id, is_active: partner.is_active },
      200,
      'partner status updated',
    );
  }

  /**
   * Hamkorlar ro'yxati (sirlarsiz — hash/secret hech qachon qaytmaydi).
   *
   * Har hamkorga webhook outbox xulosasi qo'shiladi: kutilayotgan, butunlay
   * muvaffaqiyatsiz va oxirgi yetkazilgan vaqt. Busiz admin panel hamkor
   * "tirikmi yoki webhooklari jimgina yiqilyaptimi" degan savolga javob
   * bera olmasdi.
   */
  /**
   * Kunlik chegaradan ozod hamkorlarga (`intake_cutoff_exempt`) bog'langan
   * Elchi marketlari (ega 2026-12-09, P0-3). order-service FAQAT darvoza
   * yopiq paytda so'raydi va 60 s keshlaydi
   * (`PartnerIntakeExemptionService`). Faol bo'lmagan (`is_active=false`)
   * hamkor ham hisoblanadi: uning qopi jismonan kelgan bo'lishi mumkin, yangi
   * posilka esa baribir yarata olmaydi (API kaliti rad etiladi).
   */
  async listIntakeExemptMarketIds() {
    const partners = await this.partnerRepo.find({
      where: { isDeleted: false, intake_cutoff_exempt: true },
      select: { id: true },
    });
    if (!partners.length) {
      return successRes({ market_ids: [] }, 200, 'intake exempt markets');
    }
    const refs = await this.partnerMarketRefRepo.find({
      where: {
        isDeleted: false,
        partner_id: In(partners.map((partner) => String(partner.id))),
      },
      select: { elchi_market_id: true },
    });
    const marketIds = Array.from(
      new Set(refs.map((ref) => String(ref.elchi_market_id))),
    );
    return successRes({ market_ids: marketIds }, 200, 'intake exempt markets');
  }

  async listPartners(query?: { kind?: string | null }) {
    /**
     * `?kind=` — «Biz yetkazamiz» (`delivery_service`) va «Marketplace'lar»
     * (`marketplace`) tablari. Berilmasa — hammasi; noma'lum — 400.
     */
    const rawKind = query?.kind;
    const kind =
      rawKind === undefined || rawKind === null || rawKind === ''
        ? null
        : this.resolvePartnerKind(rawKind);
    const partners = await this.partnerRepo.find({
      where: { isDeleted: false, ...(kind ? { kind } : {}) },
      select: {
        id: true,
        name: true,
        kind: true,
        webhook_url: true,
        /**
         * ⚠️ SANDBOX MAYDONLARI RO'YXATDA HAM QAYTADI.
         *
         * Ilgari ular `select` da yo'q edi, UI esa ularni o'qiydi
         * (`ConnectionOverview` — "Sandbox sozlangan" qatori). Natijada
         * qiymat HAR DOIM `undefined` bo'lib, operator sandbox manzilini
         * saqlagandan keyin ham "sozlanmagan" ko'rardi va qayta-qayta
         * saqlashga urinardi — tugamaydigan halqa.
         *
         * ⚠️ SEKRET QAYTMAYDI: u shifrlangan holda saqlanadi va tashqariga
         * chiqmasligi kerak. UI faqat "sozlanganmi" ni bilishi kifoya.
         */
        sandbox_webhook_url: true,
        sandbox_enabled: true,
        /**
         * Sekretning O'ZI javobga CHIQMAYDI — pastda `has_sandbox_secret`
         * bayrog'iga aylantirilib, xom qiymat o'chiriladi. UI uchun
         * "sozlanganmi" degan javob kifoya (`has_webhook_secret` naqshi).
         */
        sandbox_webhook_secret: true,
        intake_cutoff_exempt: true,
        is_active: true,
        createdAt: true,
      },
      order: { createdAt: 'DESC' },
    });

    if (!partners.length) return successRes([], 200, 'partners');

    // Bitta guruhlangan so'rov — hamkor sonicha alohida so'rov EMAS.
    const summaryRows = await this.partnerWebhookOutboxRepo
      .createQueryBuilder('w')
      .select('w.partner_id', 'partner_id')
      .addSelect('w.status', 'status')
      .addSelect('COUNT(*)', 'cnt')
      .addSelect('MAX(w.delivered_at)', 'last_delivered_at')
      .where('w.isDeleted = false')
      .groupBy('w.partner_id')
      .addGroupBy('w.status')
      .getRawMany<{
        partner_id: string;
        status: string;
        cnt: string;
        last_delivered_at: Date | null;
      }>();

    const summary = new Map<
      string,
      {
        pending: number;
        failed: number;
        completed: number;
        // `awaiting_config` — webhook_url hali qo'yilmagani uchun kutayotgan
        // qatorlar (W1zECdbv). Ilgari umuman sanalmasdi va kartochkada
        // "ko'rinmas" bo'lib qolardi.
        awaiting: number;
        last_delivered_at: Date | null;
      }
    >();
    for (const row of summaryRows) {
      const key = String(row.partner_id);
      const entry = summary.get(key) ?? {
        pending: 0,
        failed: 0,
        completed: 0,
        awaiting: 0,
        last_delivered_at: null,
      };
      const cnt = Number(row.cnt ?? 0);
      if (row.status === 'pending' || row.status === 'processing') {
        entry.pending += cnt;
      } else if (row.status === 'permanently_failed') {
        entry.failed += cnt;
      } else if (row.status === 'completed') {
        entry.completed += cnt;
      } else if (row.status === 'awaiting_config') {
        entry.awaiting += cnt;
      }
      if (
        row.last_delivered_at &&
        (!entry.last_delivered_at ||
          row.last_delivered_at > entry.last_delivered_at)
      ) {
        entry.last_delivered_at = row.last_delivered_at;
      }
      summary.set(key, entry);
    }

    const parcelCounts = await this.partnerParcelCounts(
      partners.map((p) => String(p.id)),
    );
    return successRes(
      partners.map(({ sandbox_webhook_secret, ...p }) => ({
        ...p,
        /** «Bugun kelgan», «Yo'lda» (`partnerParcelCounts`); `null` — olinmadi. */
        parcels: parcelCounts?.get(String(p.id)) ?? null,
        /**
         * ⚠️ SHIFRLANGAN SEKRET JAVOBDAN OLIB TASHLANDI, faqat bayroq
         * qoladi. Sekretni qaytarish hech qanday foyda bermaydi va uni
         * brauzer tarixida, log'da, ekran suratida qoldiradi.
         */
        has_sandbox_secret: Boolean(sandbox_webhook_secret),
        webhooks: summary.get(String(p.id)) ?? {
          pending: 0,
          failed: 0,
          completed: 0,
          awaiting: 0,
          last_delivered_at: null,
        },
      })),
      200,
      'partners',
    );
  }

  /**
   * Hamkor webhook outbox jurnali (admin monitori).
   *
   * NEGA KERAK: jadvalda qatorlar bor edi, lekin UI yo'q edi — ya'ni
   * `permanently_failed` bo'lgan webhook HECH KIMGA ko'rinmasdi va hamkor
   * tomondagi buyurtma jimgina eskirgan holatda qolardi.
   */
  async listPartnerWebhooks(query: {
    partner_id?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 20));

    const qb = this.partnerWebhookOutboxRepo
      .createQueryBuilder('w')
      .where('w.isDeleted = false')
      .orderBy('w.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const partnerId = String(query?.partner_id ?? '').trim();
    if (partnerId) qb.andWhere('w.partner_id = :pid', { pid: partnerId });

    const status = String(query?.status ?? '').trim();
    if (status && status !== 'all') {
      qb.andWhere('w.status = :status', { status });
    }

    const [rows, total] = await qb.getManyAndCount();

    return successRes(
      {
        data: rows.map((r) => ({
          id: r.id,
          partner_id: r.partner_id,
          order_id: r.order_id,
          external_order_id: r.external_order_id,
          event_type: r.event_type,
          new_status: r.new_status,
          status: r.status,
          attempts: r.attempts,
          max_attempts: r.max_attempts,
          last_error: r.last_error,
          next_retry_at: r.next_retry_at,
          delivered_at: r.delivered_at,
          created_at: r.createdAt,
          payload: r.payload,
        })),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
      200,
      'partner webhooks',
    );
  }

  /**
   * Muvaffaqiyatsiz webhookni QAYTA navbatga qo'yish.
   *
   * `max_attempts` ATAYLAB ko'tariladi: yetkazuvchi `attempts < max_attempts`
   * shartiga qaraydi, ya'ni chegarani oshirmasdan qatorni `pending` qilish
   * birinchi xatodayoq uni yana `permanently_failed` qilardi — tugma
   * "ishlayotgandek" ko'rinib, aslida hech nima o'zgarmasdi.
   */
  async retryPartnerWebhook(
    id: string,
    requester?: { id?: string; roles?: string[] } | null,
  ) {
    const row = await this.partnerWebhookOutboxRepo.findOne({
      where: { id: String(id), isDeleted: false },
    });
    if (!row) {
      this.notFound('Webhook yozuvi topilmadi');
    }
    if (row.status === 'completed') {
      return successRes(
        { id: row.id, status: row.status },
        200,
        'already delivered',
      );
    }

    const attempts = Number(row.attempts ?? 0);
    try {
      await this.partnerWebhookOutboxRepo.update(
        { id: row.id },
        {
          status: 'pending',
          max_attempts: attempts + 1,
          next_retry_at: new Date(),
        },
      );
    } catch (error) {
      /**
       * Qisman unique indeks: ayni (partner, order, status) uchun allaqachon
       * uchuvchi qator bo'lsa, bu qatorni `pending` qilib bo'lmaydi. Bu XATO
       * emas — yangi urinish allaqachon navbatda turibdi.
       */
      if (this.isUniqueViolation(error)) {
        return successRes(
          { id: row.id, status: row.status, skipped: 'already_queued' },
          200,
          'newer attempt already queued',
        );
      }
      throw error;
    }

    await this.activityLog.log({
      entity_type: 'PartnerWebhookOutbox',
      entity_id: String(row.id),
      action: ActivityAction.UPDATED,
      new_value: { status: 'pending', retried: true },
      ...this.auditActor(requester),
    });

    // Kutmasdan darhol urinib ko'ramiz — scheduler tick'ini kutish shart emas.
    await this.processPendingPartnerWebhooks(1);

    const fresh = await this.partnerWebhookOutboxRepo.findOne({
      where: { id: String(row.id) },
    });
    return successRes(
      { id: row.id, status: fresh?.status ?? 'pending' },
      200,
      'partner webhook requeued',
    );
  }

  /**
   * Per-seller market provisioning (C1.5). Hamkorning tashqi sotuvchisi uchun
   * Elchi'da market akkaunt (+ avtomat cashbox) ochadi. Idempotent:
   * (partner_id, external_seller_id) bo'yicha ikkinchi marta yangi market
   * ochilmaydi — mavjud elchi_market_id qaytadi. Kontrakt: docs/public/MARKETPLACE_API.md §5.1.
   */
  async provisionPartnerMarket(dto: {
    partner_id?: string;
    external_seller_id?: string;
    name?: string;
    phone?: string;
    tariff_home?: number;
    tariff_center?: number;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const partnerId = String(dto?.partner_id ?? '').trim();
    const externalSellerId = String(dto?.external_seller_id ?? '').trim();
    if (!partnerId) this.badRequest('partner_id majburiy');
    if (!externalSellerId) this.badRequest('external_seller_id majburiy');
    if (!dto?.name?.trim()) this.badRequest('name majburiy');
    if (!dto?.phone?.trim()) this.badRequest('phone majburiy');

    // Idempotentlik: shu (partner, sotuvchi) uchun market allaqachon bormi?
    const existing = await this.partnerMarketRefRepo.findOne({
      where: {
        partner_id: partnerId,
        external_seller_id: externalSellerId,
        isDeleted: false,
      },
    });
    if (existing) {
      /**
       * TARIF YANGILANADI, market QAYTA YARATILMAYDI.
       *
       * Avval bu shox faqat mavjud id'ni qaytarardi va tarifga TEGMASDI.
       * Oqibati jimgina pul xatosi edi: hamkor o'z tomonida tarifni
       * o'zgartirsa (masalan viloyat bo'yicha boshqa kelishuv), Elchi'dagi
       * market eski tarifda qolardi — biz bir summani, hamkor boshqasini
       * ushlab qolardi va ikki daftar ajralardi.
       *
       * "Idempotent" bu yerda "dublikat market ochilmasin" degani, "tarif
       * muzlatilsin" degani EMAS. Shu bois identity'dagi market yozuvi
       * yangilanadi va javobda `tariff_updated` qaytadi.
       */
      /**
       * ⚠️ QISMAN YANGILASH YUBORILMAGAN TARIFNI NOLGA TUSHIRMAYDI.
       *
       * Ilgari `Number(dto.tariff_home ?? 0)` edi. Hamkor FAQAT
       * `tariff_center` yuborsa (masalan markaz kelishuvi o'zgargan),
       * `tariff_home` jimgina 0 ga tushardi — ya'ni UYGA YETKAZISH BEPUL
       * bo'lib qolardi. Hech qanday xato chiqmasdi.
       *
       * Endi yuborilmagan maydon MAVJUD qiymatida qoladi. Shu bois hozirgi
       * tarif QIYOSDAN OLDIN o'qiladi.
       */
      const sentHome =
        dto.tariff_home !== undefined && dto.tariff_home !== null;
      const sentCenter =
        dto.tariff_center !== undefined && dto.tariff_center !== null;
      let tariffUpdated = false;

      if (sentHome || sentCenter) {
        const current = await this.rmqRequest<{
          data?: { tariff_home?: number; tariff_center?: number } | null;
        }>(
          this.identityClient,
          { cmd: 'identity.market.find_by_id' },
          { id: existing.elchi_market_id },
          8000,
        ).catch(() => null);

        const curHome = Number(current?.data?.tariff_home ?? 0);
        const curCenter = Number(current?.data?.tariff_center ?? 0);

        const nextHome = sentHome ? Number(dto.tariff_home) : curHome;
        const nextCenter = sentCenter ? Number(dto.tariff_center) : curCenter;

        if (curHome !== nextHome || curCenter !== nextCenter) {
          // Rad etilsa (masalan tarif Pochtaga zarar — identity 400) market
          // eski tarifda qoladi va javob `tariff_updated: false` bo'ladi.
          const updated = await this.rmqRequest(
            this.identityClient,
            { cmd: 'identity.market.update' },
            {
              id: existing.elchi_market_id,
              dto: { tariff_home: nextHome, tariff_center: nextCenter },
              requester: {
                id: `partner:${partnerId}`,
                roles: [Roles.SUPERADMIN],
              },
            },
            8000,
          );
          tariffUpdated = Boolean(updated);

          if (tariffUpdated) {
            await this.activityLog.log({
              entity_type: 'PartnerMarketRef',
              entity_id: String(existing.elchi_market_id),
              action: ActivityAction.UPDATED,
              old_value: { tariff_home: curHome, tariff_center: curCenter },
              new_value: { tariff_home: nextHome, tariff_center: nextCenter },
              ...this.auditActor(dto?.requester),
            });
          }
        }
      }

      await this.refreshPartnerSellerName(existing, dto.name);

      return successRes(
        {
          elchi_market_id: existing.elchi_market_id,
          idempotent: true,
          tariff_updated: tariffUpdated,
        },
        200,
        tariffUpdated
          ? 'market already provisioned, tariff updated'
          : 'market already provisioned',
      );
    }

    // Elchi'da market yaratamiz (createMarket ichida cashbox AVTOMAT ochiladi).
    // Username deterministik — poyga holatida ikkinchi market yaratilmaydi.
    const username = this.buildMarketUsername(partnerId, externalSellerId);
    /**
     * `rmqRequestStrict`: identity'ning 4xx javobi (masalan 409 «telefon
     * band», 400 parol siyosati) hamkorga ASL status va xabar bilan boradi.
     * Ilgari `rmqRequest` har qanday xatoni yutib `null` qaytarardi — hamkor
     * 502 ko'rib, foydasiz qayta urinardi. `null` endi faqat TIMEOUT.
     */
    const marketRes = await this.rmqRequestStrict<{
      data?: { id?: string | number };
    }>(
      this.identityClient,
      { cmd: 'identity.market.create' },
      {
        dto: {
          name: dto.name.trim(),
          phone_number: dto.phone.trim(),
          username,
          // Parolni BIZ beramiz (SMS ketmasin): `generate_sms` sukutiga tushmaydi.
          password_mode: 'manual',
          password: partnerMarketTechnicalPassword(),
          // Berilmasa — identity eng kam ruxsat etilgan narxni qo'yadi (0
          // yozilsa marketning birorta buyurtmasini sotib bo'lmasdi).
          tariff_home:
            dto.tariff_home == null ? undefined : Number(dto.tariff_home),
          tariff_center:
            dto.tariff_center == null ? undefined : Number(dto.tariff_center),
          default_tariff: Where_deliver.CENTER,
          // API-only hamkor (BeePost) MHA-QR yarata olmaydi, shuning uchun
          // bekor qilingan mol tokensiz yopilsin — aks holda HQ omborida qoladi.
          cancelled_handover_qr_required: false,
        },
        requester: { id: `partner:${partnerId}`, roles: [Roles.SUPERADMIN] },
      },
      8000,
    );
    const elchiMarketId = marketRes?.data?.id;
    if (!elchiMarketId) {
      throw new RpcException(
        errorRes('Market yaratib bo‘lmadi (identity javob bermadi)', 502),
      );
    }

    // Bog'lanishni saqlaymiz (idempotency + egalik). Poyga bo'lsa — unique
    // indeks ushlaydi, mavjudni qaytaramiz.
    try {
      await this.partnerMarketRefRepo.save(
        this.partnerMarketRefRepo.create({
          partner_id: partnerId,
          external_seller_id: externalSellerId,
          elchi_market_id: String(elchiMarketId),
          // Hamkor tomonidagi nom («Ulardagi sotuvchi», migratsiya 266).
          seller_name: dto.name.trim(),
        }),
      );
    } catch {
      const raced = await this.partnerMarketRefRepo.findOne({
        where: { partner_id: partnerId, external_seller_id: externalSellerId },
      });
      if (raced) {
        return successRes(
          { elchi_market_id: raced.elchi_market_id, idempotent: true },
          200,
          'market already provisioned',
        );
      }
      throw new RpcException(
        errorRes('Market bog‘lanishini saqlab bo‘lmadi', 500),
      );
    }

    await this.activityLog.log({
      entity_type: 'PartnerMarketRef',
      entity_id: String(elchiMarketId),
      action: ActivityAction.CREATED,
      new_value: {
        partner_id: partnerId,
        external_seller_id: externalSellerId,
        elchi_market_id: String(elchiMarketId),
      },
      ...this.auditActor(dto?.requester),
    });

    return successRes(
      { elchi_market_id: String(elchiMarketId) },
      201,
      'market provisioned',
    );
  }

  /**
   * Takroriy `POST /partner/markets` da hamkor yuborgan sotuvchi nomi
   * saqlanganidan farq qilsa — yangilanadi (market nomiga TEGILMAYDI).
   * Eng yaxshi harakat: xato idempotent javobni buzmaydi.
   */
  private async refreshPartnerSellerName(
    ref: PartnerMarketRef,
    rawName: unknown,
  ): Promise<void> {
    const name = toText(rawName).trim().slice(0, 255);
    if (!name || !ref?.id || ref.seller_name === name) return;
    try {
      await this.partnerMarketRefRepo.update(
        { id: ref.id },
        { seller_name: name },
      );
    } catch (error) {
      this.logger?.warn(
        `partner_market_ref ${ref.id}: seller_name yangilanmadi: ` +
          `${(error as Error)?.message ?? error}`,
      );
    }
  }

  /** Deterministik, unique market username (idempotency uchun ham foydali). */
  private buildMarketUsername(
    partnerId: string,
    externalSellerId: string,
  ): string {
    const raw = `mp${partnerId}_${externalSellerId}`
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '');
    return (raw || `mp${partnerId}`).slice(0, 60);
  }

  /**
   * T1 K1 (s6xY4f5C) — hamkorning faol sotuvchilari (admin paneli).
   *
   * Sahifalash YO'Q (hamkorda sotuvchi soni o'nlab). Market ma'lumoti
   * BITTA `identity.market.find_by_ids` bilan olinadi; market topilmasa
   * (o'chirilgan / identity javob bermadi) — maydonlar `null`, qator qoladi.
   */
  async listPartnerMarkets(partnerIdRaw: string) {
    const partnerId = await this.requirePartnerId(partnerIdRaw);
    const refs = await this.partnerMarketRefRepo.find({
      where: { partner_id: partnerId, isDeleted: false },
      order: { createdAt: 'DESC', id: 'DESC' },
    });
    const marketIds = refs.map((ref) => String(ref.elchi_market_id));
    const [markets, flow] = await Promise.all([
      this.findPartnerMarketsByIds(marketIds),
      this.partnerMarketFlowCounts(marketIds).catch(() => null),
    ]);
    return successRes(
      refs.map((ref) => {
        const market = markets?.get(String(ref.elchi_market_id)) ?? null;
        const counts = flow
          ? (flow.get(String(ref.elchi_market_id)) ?? {
              today: 0,
              in_transit: 0,
              awaiting_intake: 0,
            })
          : null;
        return {
          /**
           * Sotuvchilar jadvali «Bugun» ustuni (dizayn `market-detail`) va
           * «yo'lda» — shu Elchi marketiga hamkor API'si orqali kelgan
           * posilkalar; order-service javob bermasa `null`.
           */
          today: counts ? counts.today : null,
          in_transit: counts ? counts.in_transit : null,
          awaiting_intake: counts ? counts.awaiting_intake : null,
          ref_id: String(ref.id),
          external_seller_id: ref.external_seller_id,
          /** Hamkor tomonidagi nom (migratsiya 266); eski qatorlarda null. */
          seller_name: ref.seller_name ?? null,
          elchi_market_id: String(ref.elchi_market_id),
          /**
           * «Sotuvchilar» tabi uchun: `linked` — market bor; `missing` —
           * identity javob berdi, market yo'q (o'chirilgan) = amalda
           * bog'lanmagan; `unknown` — identity javob bermadi.
           */
          market_status:
            markets === null ? 'unknown' : market ? 'linked' : 'missing',
          market_name: market?.name ?? null,
          phone_number: market?.phone_number ?? null,
          tariff_home: market ? this.nullableNumber(market.tariff_home) : null,
          tariff_center: market
            ? this.nullableNumber(market.tariff_center)
            : null,
          created_at: ref.createdAt,
        };
      }),
      200,
      'partner markets',
    );
  }

  /**
   * «HISOB-KITOB» TABI (2026-12-03) — hamkor marketlari bo'yicha balans.
   *
   * Yangi pul hisobi YO'Q: har market uchun finance'ning mavjud
   * `finance.cashbox.market_balances` (FOR_MARKET kassasi qoldig'i —
   * «To'lovlar» sahifasi ham shuni ishlatadi) olinadi va faqat yig'iladi:
   *   musbat qoldiq — biz marketga qarzdormiz (`we_owe`);
   *   manfiy qoldiq — market bizga qarzdor (`they_owe`).
   * «Biz ularga berishimiz kerak» = `totals.we_owe`.
   *
   * Oxirgi to'lov — hamkorga yuborilgan `settlement.payment` hodisalaridan
   * (outbox, shu servisning o'z jadvali): `paid_at` va `amount`. Bu
   * «hamkorga xabar qilingan oxirgi to'lov»; hodisa joriy qilinishidan
   * oldingi to'lovlar ko'rinmaydi — bo'lmasa `null`.
   *
   * FAIL-SOFT: finance javob bermasa marketlar baribir qaytadi, `balance`
   * va jami summalar `null`, `finance_available: false`. Identity javob
   * bermasa — faqat `market_name` null.
   */
  async getPartnerBalance(partnerIdRaw: string) {
    const partnerId = await this.requirePartnerId(partnerIdRaw);
    const refs = await this.partnerMarketRefRepo.find({
      where: { partner_id: partnerId, isDeleted: false },
      order: { createdAt: 'DESC', id: 'DESC' },
    });
    const marketIds = [
      ...new Set(refs.map((ref) => String(ref.elchi_market_id))),
    ];
    const [markets, balances, payments] = await Promise.all([
      this.findPartnerMarketsByIds(marketIds),
      this.loadPartnerMarketBalances(marketIds),
      this.loadLastSettlementPayments(partnerId),
    ]);
    const financeAvailable = balances !== null;
    const round = (n: number) => Math.round(n * 100) / 100;

    let weOwe = 0;
    let theyOwe = 0;
    let net = 0;
    let lastPaymentAt: number | null = null;
    const rows = refs.map((ref) => {
      const marketId = String(ref.elchi_market_id);
      const balance = balances ? (balances.get(marketId) ?? 0) : null;
      if (balance !== null) {
        net += balance;
        if (balance > 0) weOwe += balance;
        else theyOwe -= balance;
      }
      const payment = payments.get(marketId) ?? null;
      if (
        payment &&
        (lastPaymentAt === null || payment.paid_at > lastPaymentAt)
      ) {
        lastPaymentAt = payment.paid_at;
      }
      return {
        ref_id: String(ref.id),
        external_seller_id: ref.external_seller_id,
        seller_name: ref.seller_name ?? null,
        elchi_market_id: marketId,
        market_name: markets?.get(marketId)?.name ?? null,
        balance: balance === null ? null : round(balance),
        we_owe: balance === null ? null : round(Math.max(balance, 0)),
        they_owe: balance === null ? null : round(Math.max(-balance, 0)),
        last_payment_at: payment
          ? new Date(payment.paid_at).toISOString()
          : null,
        last_payment_amount: payment?.amount ?? null,
      };
    });

    return successRes(
      {
        partner_id: partnerId,
        finance_available: financeAvailable,
        totals: {
          markets: rows.length,
          we_owe: financeAvailable ? round(weOwe) : null,
          they_owe: financeAvailable ? round(theyOwe) : null,
          net: financeAvailable ? round(net) : null,
          last_payment_at:
            lastPaymentAt === null
              ? null
              : new Date(lastPaymentAt).toISOString(),
        },
        markets: rows,
      },
      200,
      'partner balance',
    );
  }

  /**
   * FOR_MARKET qoldiqlari (finance, ≤ 500 id bir chaqiruvda — bo'laklab).
   * Bitta bo'lak ham javob bermasa — `null` (yarim summa ko'rsatilmaydi).
   */
  private async loadPartnerMarketBalances(
    marketIds: string[],
  ): Promise<Map<string, number> | null> {
    const result = new Map<string, number>();
    if (!marketIds.length) return result;
    const chunks: string[][] = [];
    for (let i = 0; i < marketIds.length; i += 500) {
      chunks.push(marketIds.slice(i, i + 500));
    }
    const replies = await Promise.all(
      chunks.map((chunk) =>
        this.rmqRequest<{
          data?: { items?: Array<{ market_id?: unknown; balance?: unknown }> };
        }>(
          this.financeClient,
          { cmd: 'finance.cashbox.market_balances' },
          { market_ids: chunk },
          8000,
        ),
      ),
    );
    for (const reply of replies) {
      if (!Array.isArray(reply?.data?.items)) return null;
      for (const row of reply.data.items) {
        const balance = Number(row?.balance);
        result.set(
          String(row?.market_id),
          Number.isFinite(balance) ? balance : 0,
        );
      }
    }
    return result;
  }

  /**
   * Har market bo'yicha hamkorga xabar qilingan OXIRGI to'lov
   * (`settlement.payment` outbox qatorlari, yangi → eski, 2000 tagacha).
   * O'qib bo'lmasa — bo'sh (to'lov sanasi ko'rsatilmaydi, xato emas).
   */
  private async loadLastSettlementPayments(
    partnerId: string,
  ): Promise<Map<string, { paid_at: number; amount: number | null }>> {
    const out = new Map<string, { paid_at: number; amount: number | null }>();
    try {
      const rows = await this.partnerWebhookOutboxRepo.find({
        where: {
          partner_id: partnerId,
          event_type: 'settlement.payment',
          isDeleted: false,
        },
        select: { id: true, payload: true, createdAt: true },
        order: { createdAt: 'DESC' },
        take: 2000,
      });
      for (const row of rows) {
        const marketId = toText(row.payload?.market_id).trim();
        if (!marketId) continue;
        const paidAt =
          Number(row.payload?.paid_at) ||
          new Date(row.createdAt ?? 0).getTime();
        if (!Number.isFinite(paidAt) || paidAt <= 0) continue;
        const prev = out.get(marketId);
        if (!prev || paidAt > prev.paid_at) {
          out.set(marketId, {
            paid_at: paidAt,
            amount: nullableMoney(row.payload?.amount),
          });
        }
      }
    } catch (error) {
      this.logger?.warn(
        `partner ${partnerId}: oxirgi to'lovlarni o'qib bo'lmadi: ` +
          `${(error as Error)?.message ?? error}`,
      );
    }
    return out;
  }

  /**
   * T1 K1 (s6xY4f5C) — hamkor sotuvchisini MAVJUD Elchi marketiga bog'lash.
   *
   * `POST /partner/markets` (provisionPartnerMarket) har doim YANGI market
   * ochadi; Elchi'da allaqachon ishlayotgan market hamkorga o'tganda admin
   * shu yerda bog'laydi. Keyin hamkorning `POST /partner/markets` chaqiruvi
   * idempotent (200) bo'ladi va `POST /partner/shipments` egalik
   * tekshiruvidan o'tadi.
   *
   * Tekshiruv tartibi: hamkor yo'q → 404; market yo'q / o'chirilgan / market
   * emas → 404; shu sotuvchi faol bog'langan → 409 PARTNER_SELLER_TAKEN;
   * market boshqa hamkorning faol sotuvchisida → 409 PARTNER_MARKET_TAKEN.
   * Shu juftlikning O'CHIRILGAN qatori bo'lsa — yangi qator emas, o'sha
   * TIKLANADI (unique indeks o'chirilganlarni ham qamraydi).
   *
   * ⚠️ Market tarifi va `cancelled_handover_qr_required` ga TEGILMAYDI —
   * bu ichki market, uning sozlamalari admin qo'lida.
   */
  async linkPartnerMarket(dto: {
    partner_id?: string;
    mode?: string;
    external_seller_id?: string;
    elchi_market_id?: string | number;
    name?: string;
    phone?: string;
    tariff_home?: number;
    tariff_center?: number;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const mode = toText(dto?.mode).trim() || 'link';
    if (mode === 'create') {
      return this.createPartnerSellerMarket(dto);
    }
    if (mode !== 'link') {
      this.badRequest("mode faqat 'link' yoki 'create'");
    }
    const partnerId = await this.requirePartnerId(dto?.partner_id);
    const externalSellerId = String(dto?.external_seller_id ?? '').trim();
    const marketId = String(dto?.elchi_market_id ?? '').trim();
    if (!externalSellerId || externalSellerId.length > 100) {
      this.badRequest('external_seller_id 1..100 belgi bo‘lishi kerak');
    }
    if (!/^\d{1,18}$/.test(marketId)) {
      this.badRequest('elchi_market_id faqat raqam bo‘lishi kerak');
    }

    // find_by_ids faqat FAOL (o'chirilmagan) `market` rolini qaytaradi:
    // kuryer / admin id'si ham, o'chirilgan market ham shu yerda 404.
    const markets = await this.findPartnerMarketsByIds([marketId]);
    if (!markets) {
      throw new RpcException(
        errorRes('Marketni tekshirib bo‘lmadi (identity javob bermadi)', 502),
      );
    }
    const market = markets.get(marketId);
    if (!market) {
      this.notFound('Market topilmadi');
    }

    const sameSeller = await this.partnerMarketRefRepo.findOne({
      where: { partner_id: partnerId, external_seller_id: externalSellerId },
    });
    if (sameSeller && !sameSeller.isDeleted) {
      this.partnerMarketConflict(
        PARTNER_MARKET_ERROR_CODES.SELLER_TAKEN,
        'Bu sotuvchi shu hamkorda allaqachon bog‘langan',
      );
    }
    const marketOwner = await this.partnerMarketRefRepo.findOne({
      where: {
        elchi_market_id: marketId,
        partner_id: Not(partnerId),
        isDeleted: false,
      },
    });
    if (marketOwner) {
      this.partnerMarketConflict(
        PARTNER_MARKET_ERROR_CODES.MARKET_TAKEN,
        'Market boshqa hamkorga bog‘langan',
      );
    }

    const restoredFrom = sameSeller ? String(sameSeller.elchi_market_id) : null;
    let ref: PartnerMarketRef;
    try {
      if (sameSeller) {
        // O'chirilgan qator — tiklanadi (shartli: poygada boshqasi tiklagan
        // bo'lsa 0 qator yangilanadi → SELLER_TAKEN).
        const res = await this.partnerMarketRefRepo.update(
          { id: sameSeller.id, isDeleted: true },
          { isDeleted: false, elchi_market_id: marketId },
        );
        if (!res.affected) {
          this.partnerMarketConflict(
            PARTNER_MARKET_ERROR_CODES.SELLER_TAKEN,
            'Bu sotuvchi shu hamkorda allaqachon bog‘langan',
          );
        }
        ref = { ...sameSeller, isDeleted: false, elchi_market_id: marketId };
      } else {
        ref = await this.partnerMarketRefRepo.save(
          this.partnerMarketRefRepo.create({
            partner_id: partnerId,
            external_seller_id: externalSellerId,
            elchi_market_id: marketId,
          }),
        );
      }
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        this.partnerMarketConflict(
          PARTNER_MARKET_ERROR_CODES.SELLER_TAKEN,
          'Bu sotuvchi shu hamkorda allaqachon bog‘langan',
        );
      }
      throw error;
    }

    await this.activityLog.log({
      entity_type: 'PartnerMarketRef',
      entity_id: marketId,
      action: sameSeller ? ActivityAction.UPDATED : ActivityAction.CREATED,
      ...(sameSeller
        ? {
            old_value: { is_deleted: true, elchi_market_id: restoredFrom },
          }
        : {}),
      new_value: {
        ref_id: String(ref.id),
        partner_id: partnerId,
        external_seller_id: externalSellerId,
        elchi_market_id: marketId,
        linked_existing: true,
      },
      ...this.auditActor(dto?.requester),
    });

    return successRes(
      {
        ref_id: String(ref.id),
        external_seller_id: externalSellerId,
        elchi_market_id: marketId,
        tariff_home: this.nullableNumber(market.tariff_home),
        tariff_center: this.nullableNumber(market.tariff_center),
      },
      201,
      sameSeller ? 'partner market link restored' : 'partner market linked',
    );
  }

  /**
   * «Sotuvchini marketga bog'lash» → «Yangi market yaratish» (2026-12-03).
   *
   * Hamkor sotuvchisi uchun Elchi'da YANGI market ochadi — Hamkor API'ning
   * `POST /partner/markets` (provisionPartnerMarket) bilan AYNI yo'l: market
   * + kassa, deterministik username `mp<partner>_<seller>`, ref. Keyin
   * hamkorning o'z chaqiruvi idempotent (200) bo'ladi.
   *
   * Tekshiruv: hamkor yo'q → 404; sotuvchi faol bog'langan → 409
   * PARTNER_SELLER_TAKEN; bog'lanishi yopilgan (o'chirilgan ref) → 409
   * PARTNER_SELLER_DETACHED + eski `elchi_market_id` — yangi market
   * ochilmaydi (username eski marketniki), «Mavjud marketga» rejimida qayta
   * bog'lanadi.
   */
  private async createPartnerSellerMarket(dto: {
    partner_id?: string;
    external_seller_id?: string;
    elchi_market_id?: string | number;
    name?: string;
    phone?: string;
    tariff_home?: number;
    tariff_center?: number;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const partnerId = await this.requirePartnerId(dto?.partner_id);
    const externalSellerId = toText(dto?.external_seller_id).trim();
    if (!externalSellerId || externalSellerId.length > 100) {
      this.badRequest('external_seller_id 1..100 belgi bo‘lishi kerak');
    }
    if (toText(dto?.elchi_market_id).trim()) {
      this.badRequest(
        '«Yangi market» rejimida elchi_market_id berilmaydi — mavjud marketga ' +
          "bog'lash uchun mode: 'link'",
      );
    }
    const name = toText(dto?.name).trim();
    if (!name || name.length > 255) {
      this.badRequest('name 1..255 belgi bo‘lishi kerak');
    }
    const phone = toText(dto?.phone).trim();
    if (!phone) {
      this.badRequest('phone majburiy');
    }
    const tariff = (value: unknown, field: string): number | undefined => {
      if (value === undefined || value === null || value === '') {
        return undefined;
      }
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        this.badRequest(`${field} 0 yoki musbat son bo‘lishi kerak`);
      }
      return n;
    };
    const tariffHome = tariff(dto?.tariff_home, 'tariff_home');
    const tariffCenter = tariff(dto?.tariff_center, 'tariff_center');

    const sameSeller = await this.partnerMarketRefRepo.findOne({
      where: { partner_id: partnerId, external_seller_id: externalSellerId },
    });
    if (sameSeller && !sameSeller.isDeleted) {
      this.partnerMarketConflict(
        PARTNER_MARKET_ERROR_CODES.SELLER_TAKEN,
        'Bu sotuvchi shu hamkorda allaqachon bog‘langan',
      );
    }
    if (sameSeller) {
      throw new RpcException({
        ...errorRes(
          `Bu sotuvchi ilgari #${sameSeller.elchi_market_id} marketiga ` +
            "bog'langan edi — yangi market ochilmaydi. «Mavjud marketga» " +
            "rejimida qayta bog'lang.",
          409,
        ),
        code: PARTNER_MARKET_ERROR_CODES.SELLER_DETACHED,
        elchi_market_id: String(sameSeller.elchi_market_id),
      });
    }

    const provisioned = (await this.provisionPartnerMarket({
      partner_id: partnerId,
      external_seller_id: externalSellerId,
      name,
      phone,
      tariff_home: tariffHome,
      tariff_center: tariffCenter,
      requester: dto?.requester ?? null,
    })) as { statusCode?: number; data?: { elchi_market_id?: string } };
    // 200 — poyga: shu orada hamkorning o'zi ochib qo'ydi.
    if (provisioned?.statusCode !== 201) {
      this.partnerMarketConflict(
        PARTNER_MARKET_ERROR_CODES.SELLER_TAKEN,
        'Bu sotuvchi shu hamkorda allaqachon bog‘langan',
      );
    }
    const marketId = String(provisioned.data?.elchi_market_id ?? '');
    const ref = await this.partnerMarketRefRepo.findOne({
      where: {
        partner_id: partnerId,
        external_seller_id: externalSellerId,
        isDeleted: false,
      },
    });
    return successRes(
      {
        ref_id: ref ? String(ref.id) : null,
        external_seller_id: externalSellerId,
        seller_name: name,
        elchi_market_id: marketId,
        tariff_home: tariffHome ?? 0,
        tariff_center: tariffCenter ?? 0,
        created_market: true,
      },
      201,
      'partner market created',
    );
  }

  /** Hamkor mavjud (o'chirilmagan) bo'lsa — uning id'si, aks holda 404. */
  private async requirePartnerId(raw?: string): Promise<string> {
    const id = String(raw ?? '').trim();
    const partner = /^\d{1,18}$/.test(id)
      ? await this.partnerRepo.findOne({
          where: { id, isDeleted: false },
          select: { id: true },
        })
      : null;
    if (!partner) {
      this.notFound('Hamkor topilmadi');
    }
    return String(partner.id);
  }

  /**
   * Marketlar (id → qator) BITTA `identity.market.find_by_ids` bilan.
   * identity javob bermasa — `null` (chaqiruvchi qaror qiladi).
   */
  /**
   * HAMKOR / MARKETPLACE POSILKA SANOQLARI (dizayn `deliver`, `deliver-detail`,
   * `markets`, `market-detail`): hamkor marketlari bo'yicha order-service
   * `order.market.flow_counts` (faqat hamkor API'si orqali kelganlar —
   * `source = external`):
   *  - `today` — bugungi ish kunida kelgan (Toshkent, `startOfBusinessDay`);
   *  - `in_transit` — «yo'lda»: Elchi qo'lida, yakunlanmagan (`received`,
   *    `on the road`, `waiting`, `waiting_customer`);
   *  - `awaiting_intake` — hamkor yubordi, Elchi hali qabul qilmagan
   *    (`created`, `new`).
   * FAIL-SOFT: order-service javob bermasa — `null` (0 EMAS).
   */
  private async partnerMarketFlowCounts(
    marketIds: string[],
  ): Promise<Map<
    string,
    { today: number; in_transit: number; awaiting_intake: number }
  > | null> {
    const ids = [...new Set(marketIds.filter(Boolean))];
    const out = new Map<
      string,
      { today: number; in_transit: number; awaiting_intake: number }
    >();
    if (!ids.length) return out;
    for (let i = 0; i < ids.length; i += 2000) {
      const res = await this.rmqRequest<{
        data?: { items?: Array<Record<string, unknown>> };
      }>(
        this.orderClient,
        { cmd: 'order.market.flow_counts' },
        { market_ids: ids.slice(i, i + 2000) },
        3000,
      );
      if (!Array.isArray(res?.data?.items)) return null;
      for (const row of res.data.items) {
        const id = idText(row.market_id);
        if (!id) continue;
        out.set(id, {
          today: Number(row.today ?? 0) || 0,
          in_transit: Number(row.in_transit ?? 0) || 0,
          awaiting_intake: Number(row.awaiting_intake ?? 0) || 0,
        });
      }
    }
    return out;
  }

  /** Hamkorlar bo'yicha yig'indi (`partnerMarketFlowCounts`); fail-soft — `null`. */
  private async partnerParcelCounts(
    partnerIds: string[],
  ): Promise<Map<
    string,
    { today: number; in_transit: number; awaiting_intake: number }
  > | null> {
    try {
      const refs = partnerIds.length
        ? await this.partnerMarketRefRepo.find({
            where: { partner_id: In(partnerIds), isDeleted: false },
            select: { id: true, partner_id: true, elchi_market_id: true },
          })
        : [];
      const byMarket = await this.partnerMarketFlowCounts(
        refs.map((ref) => String(ref.elchi_market_id)),
      );
      if (!byMarket) return null;
      const out = new Map<
        string,
        { today: number; in_transit: number; awaiting_intake: number }
      >();
      for (const partnerId of partnerIds) {
        out.set(partnerId, { today: 0, in_transit: 0, awaiting_intake: 0 });
      }
      for (const ref of refs) {
        const total = out.get(String(ref.partner_id));
        const market = byMarket.get(String(ref.elchi_market_id));
        if (!total || !market) continue;
        total.today += market.today;
        total.in_transit += market.in_transit;
        total.awaiting_intake += market.awaiting_intake;
      }
      return out;
    } catch (error) {
      this.logger.warn(
        `partner parcel counts unavailable: ${(error as Error)?.message ?? error}`,
      );
      return null;
    }
  }

  private async findPartnerMarketsByIds(
    ids: string[],
  ): Promise<Map<string, Record<string, any>> | null> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const res = await this.rmqRequest<{ data?: Record<string, any>[] }>(
      this.identityClient,
      { cmd: 'identity.market.find_by_ids' },
      { ids: unique },
      8000,
    );
    if (!res || !Array.isArray(res.data)) return null;
    return new Map(res.data.map((row) => [String(row.id), row]));
  }

  private nullableNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  private partnerMarketConflict(code: string, message: string): never {
    throw new RpcException({ ...errorRes(message, 409), code });
  }

  /**
   * LC-13 (fix3b) — hamkor posilkasining viloyati (`order.region_id`).
   *
   * ⚠️ NEGA KERAK. `region_id` kontraktda ixtiyoriy edi va berilmasa NULL
   * yozilardi. Filial dispatch esa buyurtmaning `region_id` siga tayanadi —
   * NULL da Postgres 22P02 bilan yarim yo'lda yiqilardi (A6 faqat alomatni
   * tuzatgan).
   *
   * Qoida: raqamli `region_id` berilsa — o'sha; aks holda (yo'q yoki matn)
   * tumandan: `logistics.district.find_by_id` → `assigned_region` (HQ qabuli
   * ham pochtani shu bo'yicha tanlaydi), bo'lmasa tumanning o'z `region_id`
   * si. Baribir aniqlanmasa — 400 (tuman topilmadi / viloyatsiz). Logistika
   * javob bermasa (timeout, 5xx) — 503: bu hamkor xatosi emas, qayta urinish
   * kerak (400 bo'lsa hamkor uni doimiy rad deb tashlab yuborardi).
   */
  private async resolvePartnerShipmentRegionId(
    regionId: unknown,
    districtId: unknown,
  ): Promise<string> {
    const explicit = toText(regionId).trim();
    if (/^\d+$/.test(explicit)) {
      return explicit;
    }

    type DistrictReply = Record<string, any> | null;
    const district = toText(districtId).trim();
    let found: DistrictReply = null;
    let lookupFailed = false;
    if (/^\d+$/.test(district)) {
      if (!this.logisticsClient) {
        lookupFailed = true;
      } else {
        try {
          const res = await firstValueFrom(
            this.logisticsClient
              .send<DistrictReply>(
                { cmd: 'logistics.district.find_by_id' },
                { id: district },
              )
              .pipe(timeout(5000)),
          );
          found = (res?.data ?? res ?? null) as DistrictReply;
        } catch (error) {
          const status = Number(
            (error as { statusCode?: unknown } | null)?.statusCode,
          );
          // 4xx (masalan 404 — tuman topilmadi) — hamkor ma'lumoti xato;
          // qolgani (timeout, 5xx, transport) — vaqtinchalik.
          lookupFailed = !(status >= 400 && status < 500);
        }
      }
    }

    const candidates: unknown[] = [
      found?.assigned_region,
      found?.assignedToRegion?.id,
      found?.region_id,
      found?.region?.id,
    ];
    for (const candidate of candidates) {
      const value = toText(candidate).trim();
      if (/^\d+$/.test(value)) {
        return value;
      }
    }

    if (lookupFailed) {
      throw new RpcException(
        errorRes(
          "Viloyatni aniqlab bo'lmadi (logistika xizmati javob bermadi) — birozdan so'ng qayta urinib ko'ring",
          503,
        ),
      );
    }
    this.badRequest(
      "region_id aniqlanmadi: district_id bo'yicha viloyat topilmadi — " +
        "to'g'ri district_id yoki raqamli region_id yuboring",
    );
  }

  /**
   * C2.1 — Partner shipment → Elchi `order.create`. Marketplace buyurtmasini
   * Elchi'ga posilka sifatida uzatadi. Idempotent (partner_shipment_ref bo'yicha
   * (partner_id, external_order_id)). `to_be_paid = cod_amount` (0 = prepaid/online,
   * kuryer pul yig'maydi; >0 = COD). Customer avval `identity.customer.create`
   * bilan yaratiladi/topiladi (phone bo'yicha idempotent). Item nomlari hozircha
   * `product_id=null`, `product_name` va quantity bilan order item sifatida
   * saqlanadi (C2.5).
   * Kontrakt: docs/public/MARKETPLACE_API.md §5.2.
   */
  async createPartnerShipment(dto: {
    partner_id?: string;
    external_order_id?: string;
    elchi_market_id?: string;
    customer?: { name?: string; phone?: string };
    address?: string | null;
    region_id?: string | null;
    district_id?: string | null;
    where_deliver?: string;
    items?: PartnerShipmentItemInput[];
    cod_amount?: number;
    subtotal?: number;
    /** BE-135: mijoz to'laydigan yetkazish — chek uchun, pulga kirmaydi. */
    delivery_price?: number | null;
    /** Hamkor yorlig'idagi QR qiymati (K3). */
    label_token?: string | null;
    /**
     * KIRUVCHI QOP (batch) — hamkor bir qopda yuborgan posilkalar guruhi.
     *
     * `batch_ref`         — hamkor tomonidagi qop id'si (guruhlash)
     * `batch_label_token` — QOP USTIDAGI QR (bitta skan bilan butun qop)
     * `batch_size`        — hamkor AYTGAN son (biz sanagan son emas)
     */
    batch_ref?: string | null;
    batch_label_token?: string | null;
    batch_size?: number | null;
    // Operator izohi — Elchi kuryeri yetkazishda ko'radi (TzuuOKI3).
    comment?: string | null;
  }) {
    const partnerId = String(dto?.partner_id ?? '').trim();
    const externalOrderId = String(dto?.external_order_id ?? '').trim();
    if (!partnerId) this.badRequest('partner_id majburiy');
    if (!externalOrderId) this.badRequest('external_order_id majburiy');
    if (!dto?.elchi_market_id) this.badRequest('elchi_market_id majburiy');
    if (!dto?.customer?.name?.trim() || !dto?.customer?.phone?.trim()) {
      this.badRequest('customer.name va customer.phone majburiy');
    }
    /**
     * ⚠️ TELEFON KANONIK SHAKLDA (zfPNDCCr). Mijoz telefon bo'yicha
     * idempotent, taqqoslash esa satr ustida — normallashtirilmasa bitta odam
     * formatiga qarab bir nechta mijozga bo'linardi, "not-a-phone" esa
     * kuryerga qo'ng'iroq qilib bo'lmaydigan raqam bo'lib tushardi. Gateway
     * DTO'si ham shuni qiladi; bu — ichki chaqiruvlar uchun himoya chuqurligi.
     */
    const customerPhone = normalizeUzPhone(dto.customer.phone);
    if (!customerPhone) {
      this.badRequest(
        "customer.phone noto'g'ri — +998XXXXXXXXX formatidagi raqam kerak",
      );
    }
    if (!dto?.district_id) {
      this.badRequest('district_id majburiy (customer uchun)');
    }
    const cod = Number(dto.cod_amount ?? 0);
    if (!Number.isFinite(cod) || cod < 0) {
      this.badRequest('cod_amount manfiy bo‘lmasligi kerak');
    }

    /**
     * ⚠️ MARKET EGALIGI — IDOR himoyasi (audit F3).
     *
     * MUAMMO. Ilgari `elchi_market_id` faqat MAVJUDLIGI tekshirilardi. Har
     * hamkor so'rovi esa ichkarida `Roles.SUPERADMIN` bilan bajariladi
     * (pastdagi `requester`), ya'ni tekshiruvsiz market id = to'liq huquqli
     * IDOR: hamkor B boshqa hamkorning yoki ichki marketning id'sini yozib,
     * o'sha marketga buyurtma (va pul harakati) yaratib yuborardi.
     *
     * YECHIM. `partner_market_refs` — bu bog'lanish `POST /partner/markets`
     * da yaratiladi, ya'ni har hamkor o'z sotuvchilarini oldin ro'yxatdan
     * o'tkazadi. Shu jadvalda `(partner_id, elchi_market_id)` juftligi
     * bo'lmasa — rad etiladi.
     *
     * ⚠️ XABAR "yo'q" va "sizning emas" HOLATINI AJRATMAYDI: ikkisi ham
     * bir xil 403 beradi. Aks holda hamkor id'larni sanab chiqib qaysi
     * market mavjudligini aniqlay olardi.
     */
    const ownsMarket = await this.partnerMarketRefRepo.findOne({
      where: {
        partner_id: partnerId,
        elchi_market_id: String(dto.elchi_market_id),
        isDeleted: false,
      },
    });
    if (!ownsMarket) {
      this.forbidden(
        'elchi_market_id shu hamkorga tegishli emas — sotuvchini avval ' +
          'POST /partner/markets bilan ro‘yxatdan o‘tkazish kerak',
      );
    }

    // Idempotentlik: shu (partner, external_order_id) uchun shipment bormi?
    const existing = await this.partnerShipmentRefRepo.findOne({
      where: {
        partner_id: partnerId,
        external_order_id: externalOrderId,
        isDeleted: false,
      },
    });
    /**
     * qop-3: shu POST'dagi qop (berilmagan bo'lsa `null` — qop haqida hech
     * narsa aytilmagan, mavjud qopga TEGILMAYDI). Yaratishdagi normallashtirish
     * bilan AYNI (`nullableText`/`nullableMoney`).
     */
    const sentBatch = this.partnerSentBatch(dto);
    /** BE-135: chek maydonlari yuborilganmi (yo'q — eski so'rov, `null`). */
    const sentReceipt: PartnerReceiptInput | null = hasPartnerReceipt(dto)
      ? { items: dto.items, delivery_price: dto.delivery_price }
      : null;
    if (existing) {
      return this.idempotentShipmentRes(String(existing.order_id), {
        cod_amount: cod,
        subtotal: dto.subtotal,
        batch: sentBatch,
        receipt: sentReceipt,
      });
    }

    // BE-135: chala yoki jami COD ga teng bo'lmagan chek — 400. Mijoz /
    // mahsulot / buyurtma yaratilishidan OLDIN: `order.create` kaliti band
    // bo'lmaydi, hamkor ayni external_order_id bilan qayta yubora oladi.
    if (sentReceipt) {
      this.assertPartnerReceipt(
        sentReceipt,
        cod,
        `partner=${partnerId}, external_order_id=${externalOrderId}`,
      );
    }

    // 0) Viloyat (fix3b, LC-13) — mijoz/mahsulot yaratilishidan OLDIN, rad
    //    etilsa hech narsa yetim qolmasin.
    const regionId = await this.resolvePartnerShipmentRegionId(
      dto.region_id,
      dto.district_id,
    );

    // 1) Customer (lightweight, phone bo'yicha idempotent)
    const customerRes = await this.rmqRequestStrict<Record<string, any>>(
      this.identityClient,
      { cmd: 'identity.customer.create' },
      {
        dto: {
          name: dto.customer.name.trim(),
          phone_number: customerPhone,
          district_id: String(dto.district_id),
        },
      },
      8000,
    );
    const customerId = this.pluckId(customerRes);
    if (!customerId) {
      // rmqRequestStrict endi identity'ning 409/4xx javobini HAMKORGA o'tkazadi;
      // bu yerga faqat TIMEOUT (strict null qaytaradi) yetib keladi.
      throw new RpcException(
        errorRes('Customer yaratib bo‘lmadi (identity javob bermadi)', 504),
      );
    }

    // 2) Mahsulotlarni Elchi katalogiga bog'lash (yo'q bo'lsa yaratiladi).
    //    order.create'dan OLDIN: buyurtma qatorlari product_id bilan yozilishi
    //    kerak, aks holda UI nomni katalogdan olib bo'lmaydi.
    const orderItems = await this.resolvePartnerOrderItems(
      String(partnerId),
      String(dto.elchi_market_id),
      dto.items,
    );

    /**
     * YORLIQ TOKENI VA TO'QNASHUV QO'RIQCHISI (audit K3 + K11).
     *
     * ⚠️ `qr_code_token` bazada NOYOB EMAS (order entity'da unique indeks
     * yo'q). Tashqi manba token qiymatini belgilay olishi esa xavfli: ikki
     * buyurtmada bir xil token bo'lsa, skan NOTO'G'RI posilkani topadi va
     * operator boshqa buyurtmani qabul qilib yuboradi.
     *
     * Shu bois yozishdan OLDIN tekshiramiz. DB darajasidagi unique indeks
     * qo'yilmadi: mavjud ma'lumotda dublikat bo'lishi mumkin
     * (`CANCEL-${Date.now()}` naqshi bir ms ichida ikki marta tug'ilishi
     * mumkin) va migratsiya deploy'ni yiqitardi. Avval haqiqiy ma'lumot
     * sanalishi kerak — reja: docs/integrations/08-qabul-skaneri.md.
     */
    const labelTokenRaw = String(dto.label_token ?? '').trim();
    let labelToken: string | undefined;
    if (labelTokenRaw) {
      const clash = await this.rmqRequest<Record<string, any>>(
        this.orderClient,
        { cmd: 'order.find_by_qr' },
        // ⚠️ Kalit `token` — `qr_code_token` EMAS
        // (`order-service.controller.ts:170`). Noto'g'ri nom bersak
        // `data.token` undefined bo'lib, qo'riqchi JIMGINA ishlamasdi.
        { token: labelTokenRaw },
        8000,
      );
      const clashId = this.pluckId(clash);
      /**
       * E1: token AYNAN shu posilkaning yetim buyurtmasida (shu market,
       * shu `external_order_id`, `external` manba) — oldingi urinish
       * buyurtmani yaratgan, lekin bog'lanish (ref) saqlanmagan (create
       * javobi kelmagan / ref yozish yiqilgan). Bu to'qnashuv EMAS: davom
       * etamiz — `order.create` kaliti keshdan yoki yetim-qidiruvdan
       * (order-service `findActivePartnerOrderId`) O'SHA buyurtmani qaytaradi
       * va bog'lanish yoziladi. Ilgari bu holat abadiy 409 edi.
       */
      const clashIsOwnOrphan =
        !!clashId &&
        toText(this.pluck(clash, 'external_id')) === externalOrderId &&
        toText(this.pluck(clash, 'market_id')) ===
          String(dto.elchi_market_id) &&
        toText(this.pluck(clash, 'source')) === 'external';
      if (clashId && !clashIsOwnOrphan) {
        /**
         * Ayni posilkani qayta yuborish — xato EMAS: idempotentlik
         * yuqorida allaqachon ishlangan, bu yerga faqat YANGI posilka
         * keladi. Demak token boshqa buyurtmada band.
         */
        this.conflict(
          'label_token allaqachon boshqa buyurtmada ishlatilgan — ' +
            'har posilkaga noyob yorliq tokeni kerak',
        );
      }
      labelToken = labelTokenRaw;
    }

    // 3) order.create (to_be_paid = cod_amount; source=external; external_id)
    const totalPrice = Number(dto.subtotal ?? cod);
    // Bugungi qabul yopiq (2026-11-09) — `requestPartnerOrderCreate` 409
    // `ORDER_INTAKE_CLOSED` ni inglizcha matn bilan hamkorga o'tkazadi.
    const orderRes = await this.requestPartnerOrderCreate<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.create' },
      {
        dto: {
          market_id: String(dto.elchi_market_id),
          customer_id: String(customerId),
          where_deliver:
            dto.where_deliver === 'address'
              ? Where_deliver.ADDRESS
              : Where_deliver.CENTER,
          // fix3b (LC-13): DOIM raqamli viloyat — berilgani yoki tumandan
          // aniqlangani. NULL bo'lsa filial dispatch 22P02 bilan yiqilardi.
          region_id: regionId,
          district_id: dto.district_id ?? null,
          address: dto.address ?? null,
          total_price: totalPrice,
          to_be_paid: cod,
          /**
           * QOP MA'LUMOTI — kiruvchi ekranda guruhlash va qop yorlig'ini
           * skanerlash uchun. Bo'sh satr `null` ga aylantiriladi: bo'sh
           * satr bo'yicha guruhlash barcha qopsiz posilkalarni BITTA
           * soxta qopga yig'ib qo'yardi.
           */
          external_batch_ref: nullableText(dto.batch_ref),
          external_batch_token: nullableText(dto.batch_label_token),
          external_batch_size: nullableMoney(dto.batch_size),
          /**
           * ⚠️ PREPAID POSILKA — OLDINDAN TO'LANGAN QISM (topilma).
           *
           * Hamkor `cod_amount: 0` (yoki `subtotal` dan kichik COD) yuborsa,
           * farq mijoz TOMONIDAN ALLAQACHON to'langan degani. Bu maydonsiz
           * sotuv `total_price` ni naqd deb hisoblardi: kuryer qo'liga
           * olMAGAN pulni topshirgandek, biz esa olMAGAN pulni marketga
           * qarzdek yozardik. Sotuv oqimi endi `total_price − bu maydon`
           * bo'yicha ishlaydi, ya'ni bitta tushuncha ikkala yo'lni ham
           * qamrab oladi (onlayn to'lov webhooki ham shu maydonni oshiradi).
           */
          paid_online_amount: Math.max(totalPrice - cod, 0),
          source: 'external',
          external_id: externalOrderId,
          items: orderItems,
          // BE-135: chekdagi yetkazish. Berilmasa kalit UMUMAN yo'q — eski
          // so'rov yuklamasi o'zgarmaydi. Summa `total_price` ichida.
          ...(sentReceipt
            ? { customer_delivery_price: Number(dto.delivery_price) }
            : {}),
          // OPERATOR IZOHI (TzuuOKI3): hamkor yuborgan izoh bo'lsa uni
          // ishlatamiz (Elchi kuryeri yetkazishda ko'radi), aks holda eski
          // xatti-harakat — mahsulotlardan sintez qilingan izoh.
          comment:
            nullableText(dto.comment) ?? this.shipmentItemsComment(dto.items),
          /**
           * ⚠️ YORLIQ TOKENI (audit K3).
           *
           * MUAMMO. Operator hamkor posilkasini skanerlaganda qo'lidagi
           * yorliqdagi QR o'qiladi — u HAMKOR tizimida chop etilgan.
           * Elchi esa `order.create`da O'Z tokenini yaratardi
           * (`qr_code_token` uzatilmasdi), ya'ni skan HECH QACHON mos
           * kelmasdi va xato "skaner buzuq" kabi ko'rinardi.
           *
           * Berilmasa avvalgidek Elchi o'zi yaratadi — eski hamkorlar
           * buzilmaydi.
           */
          qr_code_token: labelToken,
        },
        requester: { id: `partner:${partnerId}`, roles: [Roles.SUPERADMIN] },
        // Partner-scope the idempotency key so two different partners reusing
        // the same external_order_id do NOT collide on order.create (the
        // idempotency helper keys on `order.create:${request_id}`). Without the
        // partner prefix, partner B's shipment with external_order_id "1001"
        // would be deduped against partner A's order "1001".
        request_id: await this.partnerShipmentCreateRequestId(
          partnerId,
          externalOrderId,
        ),
      },
      10000,
    );
    const orderId = this.pluckId(orderRes);
    if (!orderId) {
      throw new RpcException(errorRes('Buyurtma yaratib bo‘lmadi', 502));
    }

    // 4) Bog'lanishni saqlash (idempotency + teskari qidiruv; poyga → mavjudni qaytar)
    try {
      await this.partnerShipmentRefRepo.save(
        this.partnerShipmentRefRepo.create({
          partner_id: partnerId,
          external_order_id: externalOrderId,
          order_id: String(orderId),
        }),
      );
    } catch {
      // yokjwjXG: faqat FAOL bog'lanish — yopilgan (o'chirilgan buyurtmaga
      // ishora qilgan) ref poyga g'olibi emas.
      const raced = await this.partnerShipmentRefRepo.findOne({
        where: {
          partner_id: partnerId,
          external_order_id: externalOrderId,
          isDeleted: false,
        },
      });
      if (raced) {
        return this.idempotentShipmentRes(String(raced.order_id), {
          cod_amount: cod,
          subtotal: dto.subtotal,
          batch: sentBatch,
          receipt: sentReceipt,
        });
      }
      throw new RpcException(
        errorRes('Shipment bog‘lanishini saqlab bo‘lmadi', 500),
      );
    }

    return successRes(
      {
        shipment_id: String(orderId),
        order_status: this.pluck(orderRes, 'status'),
        qr_code_token: this.pluck(orderRes, 'qr_code_token'),
        to_be_paid: cod,
      },
      201,
      'shipment created',
    );
  }

  /**
   * C2.2 — Partner shipment holatini ko'rish. `:id` = Elchi `order_id` (C2.1
   * javobidagi `shipment_id`). Faqat shu hamkorning o'z posilkasi ko'rinadi:
   * partner_shipment_ref (partner_id, order_id) bo'yicha scope tekshiriladi —
   * topilmasa 404 (boshqa hamkor posilkasi ham 404, ma'lumot sizib chiqmaydi).
   * Kontrakt: docs/public/MARKETPLACE_API.md §5.3.
   */
  /**
   * `GET|POST /partner/shipments/:id` uchun posilkani topadi.
   *
   * MUAMMO. Ilgari qidiruv TO'G'RIDAN-TO'G'RI `order_id` (bigint) ustunida
   * bajarilardi. Hujjat esa marshrutni `:external_order_id` deb yozgan. Hamkor
   * hujjatdagidek UUID yuborsa, Postgres bigint ustunga matnni sig'dirolmay
   * `22P02` beradi va API **500** qaytaradi — "topilmadi" emas, "server
   * buzildi". Bu `last_handover_by` bilan bir xil turdagi xato edi.
   *
   * YECHIM. Ikki shakl ham qabul qilinadi:
   *   • faqat raqam  → Elchi `order_id` (POST javobidagi `shipment_id`);
   *     topilmasa, hamkorning raqamli `external_order_id`'si ham sinaladi;
   *   • raqam emas   → faqat `external_order_id` (bigint ustunga UMUMAN
   *     tegilmaydi, shuning uchun 22P02 bo'lishi mumkin emas).
   *
   * Topilmasa — 404. Buzilgan kirish endi hech qachon 500 bermaydi.
   */
  /**
   * Idempotent shipment javobi (audit NrapO7Zq). Mavjud buyurtmani
   * `order.find_by_id` bilan o'qib, `qr_code_token`/`order_status`/`to_be_paid`
   * ni yangi-yaratish javobi bilan BIR XIL shaklda qaytaradi. Ilgari faqat
   * `{ shipment_id, idempotent }` qaytardi — natijada qayta jo'natishda
   * BeePost ko'zgu ustuni (qr_code_token) BO'SH qolardi. Buyurtma o'qib
   * bo'lmasa (rmqRequest null) — eski minimal shaklga xavfsiz qaytamiz.
   */
  /**
   * ⚠️ TAKRORIY POST YANGI QIYMATNI QO'LLAMAYDI (Fnu6PRya). Shuning uchun
   * javob Elchi'da HAQIQATAN turgan narxni (`cod_amount`, `total_price`) va
   * yuborilganidan farq qilgan maydonlarni (`mismatched_fields`) aytadi —
   * hamkor "yuborildi" deb o'ylab, ikki tizimda narx jimgina ajralib
   * qolmasin. Farqni qo'llash yo'li: `PATCH /partner/shipments/:id`.
   */
  private async idempotentShipmentRes(
    orderId: string,
    sent?: {
      cod_amount?: number;
      subtotal?: number;
      batch?: PartnerSentBatchInput | null;
      /** BE-135: yuborilgan chek ma'lumoti; yuborilmagan bo'lsa `null`. */
      receipt?: PartnerReceiptInput | null;
    },
  ) {
    const order = await this.rmqRequest<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.find_by_id' },
      { id: String(orderId) },
      8000,
    );
    if (!order) {
      return successRes(
        { shipment_id: String(orderId), idempotent: true },
        200,
        'shipment already exists',
      );
    }
    const totalPrice = Number(this.pluck(order, 'total_price') ?? 0);
    const codAmount =
      totalPrice - Number(this.pluck(order, 'paid_online_amount') ?? 0);
    const mismatchedFields: string[] = [];
    if (sent) {
      const differs = (a: number, b: number) => Math.abs(a - b) > 0.005;
      const sentCod = Number(sent.cod_amount ?? NaN);
      if (Number.isFinite(sentCod) && differs(sentCod, codAmount)) {
        mismatchedFields.push('cod_amount');
      }
      const sentTotal = Number(sent.subtotal ?? sent.cod_amount ?? NaN);
      if (Number.isFinite(sentTotal) && differs(sentTotal, totalPrice)) {
        mismatchedFields.push('subtotal');
      }
      if (sent.receipt) {
        // BE-135: takroriy POST chekni ham YANGILAMAYDI — farq jim qolmasin.
        const stored = await this.loadStoredReceipt(String(orderId), order);
        if (stored !== null && !samePartnerReceipt(sent.receipt, stored)) {
          mismatchedFields.push('receipt');
          this.logger.warn(
            `BE-135: takroriy POST — posilka ${orderId} da saqlangan chek ` +
              "ma'lumoti yuborilganidan farq qiladi, QO'LLANMADI (PATCH kerak)",
          );
        }
      }
    }
    const batch = sent?.batch
      ? await this.applyPartnerResendBatch(orderId, order, sent.batch)
      : null;
    return successRes(
      {
        shipment_id: String(orderId),
        order_status: this.pluck(order, 'status'),
        qr_code_token: this.pluck(order, 'qr_code_token') ?? null,
        to_be_paid: Number(this.pluck(order, 'to_be_paid') ?? 0),
        cod_amount: codAmount,
        total_price: totalPrice,
        idempotent: true,
        ...(sent ? { mismatched_fields: mismatchedFields } : {}),
        ...(batch ?? {}),
      },
      200,
      mismatchedFields.length
        ? 'shipment already exists — yuborilgan qiymatlar QO‘LLANMADI, PATCH /partner/shipments/:id ishlating'
        : 'shipment already exists',
    );
  }

  /** qop-3: POST'dagi qop maydonlari; qop aytilmagan bo'lsa `null`. */
  private partnerSentBatch(dto: {
    batch_ref?: string | null;
    batch_label_token?: string | null;
    batch_size?: number | null;
  }): PartnerSentBatchInput | null {
    const ref = nullableText(dto?.batch_ref);
    const token = nullableText(dto?.batch_label_token);
    if (!ref && !token) return null;
    const size = nullableMoney(dto?.batch_size);
    return {
      external_batch_ref: ref,
      external_batch_token: token,
      external_batch_size: size,
      size_given: size !== null,
    };
  }

  /**
   * qop-3 (Rizo, 2026-12-09) — QAYTA YUBORILGAN POSILKA YANGI QOPDA.
   *
   * Rizo pochtani bekor qilib yoki qayta yig'ib, ayni buyurtmani boshqa
   * qopga soladi va `POST /partner/shipments` ni qayta yuboradi. Ilgari
   * idempotent javob yangi qopni JIMGINA tashlab yuborardi: posilka jismonan
   * yangi qopda, Elchi'da eski qopda — yangi qop QR skanida chiqmasdi.
   *
   *   • posilka hali `new` (Elchi qabul qilmagan) → qop yangilanadi,
   *     `batch_updated: true`;
   *   • qabul qilingan → hech narsa o'zgarmaydi, `batch_mismatch: true` va
   *     JORIY qop (`batch_ref`/`batch_label_token`/`batch_size`) —
   *     hamkor nomuvofiqlik chiqaradi;
   *   • qop bir xil → hech narsa yozilmaydi, ikkala belgi `false`.
   *
   * ⚠️ `batch_size` BERILMASA (hajm aytilmagan):
   *   • qop o'sha (ref + QR bir xil) → joriy hajm saqlanadi, yozuv yo'q —
   *     aks holda `null` yozilib «11/12» sanog'i buzilardi;
   *   • qop yangi → `null` (bu posilka uchun noma'lum). Eski qop hajmi
   *     ko'chirilMAYDI: qop sanog'i a'zolarning `MAX(external_batch_size)`
   *     dan olinadi, eski qopning kattaroq hajmi yangi qopda soxta kamomad
   *     ko'rsatardi; yangi qopning boshqa a'zolari o'z hajmini beradi.
   *
   * `new` sharti order-service'da BITTA shartli UPDATE ichida — qop skani
   * bilan poyga bo'lsa ham qabul qilingan posilkaning qopi o'zgarmaydi.
   * order-service javob bermasa (timeout) — `batch_mismatch: true`:
   * qo'llangani isbotlanmagan; takroriy POST yana urinadi.
   */
  private async applyPartnerResendBatch(
    orderId: string,
    order: unknown,
    sentInput: PartnerSentBatchInput,
  ) {
    const current: PartnerSentBatch = {
      external_batch_ref: nullableText(this.pluck(order, 'external_batch_ref')),
      external_batch_token: nullableText(
        this.pluck(order, 'external_batch_token'),
      ),
      external_batch_size: nullableMoney(
        this.pluck(order, 'external_batch_size'),
      ),
    };
    const view = (
      b: PartnerSentBatch,
      updated: boolean,
      mismatch: boolean,
    ) => ({
      batch_ref: b.external_batch_ref,
      batch_label_token: b.external_batch_token,
      batch_size: b.external_batch_size,
      batch_updated: updated,
      batch_mismatch: mismatch,
    });
    const sameBag =
      current.external_batch_ref === sentInput.external_batch_ref &&
      current.external_batch_token === sentInput.external_batch_token;
    const sent: PartnerSentBatch = {
      external_batch_ref: sentInput.external_batch_ref,
      external_batch_token: sentInput.external_batch_token,
      external_batch_size: sentInput.size_given
        ? sentInput.external_batch_size
        : sameBag
          ? current.external_batch_size
          : null,
    };
    const same =
      sameBag && current.external_batch_size === sent.external_batch_size;
    if (same) return view(current, false, false);

    const res = await this.rmqRequest<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.partner_batch.update' },
      { id: String(orderId), ...sent },
      8000,
    );
    if (!res) return view(current, false, true);
    const applied = this.pluck(res, 'applied') === true;
    const after: PartnerSentBatch = {
      external_batch_ref: nullableText(this.pluck(res, 'external_batch_ref')),
      external_batch_token: nullableText(
        this.pluck(res, 'external_batch_token'),
      ),
      external_batch_size: nullableMoney(
        this.pluck(res, 'external_batch_size'),
      ),
    };
    return view(after, applied, !applied);
  }

  private async findPartnerShipmentRef(
    partnerId: string,
    shipmentId: string,
  ): Promise<PartnerShipmentRef> {
    const isNumeric = /^\d+$/.test(shipmentId);

    if (isNumeric) {
      const byOrderId = await this.partnerShipmentRefRepo.findOne({
        where: {
          partner_id: partnerId,
          order_id: shipmentId,
          isDeleted: false,
        },
      });
      if (byOrderId) return byOrderId;
    }

    const byExternal = await this.partnerShipmentRefRepo.findOne({
      where: {
        partner_id: partnerId,
        external_order_id: shipmentId,
        isDeleted: false,
      },
    });
    if (byExternal) return byExternal;

    this.notFound('Shipment topilmadi');
  }

  async getPartnerShipment(dto: { partner_id?: string; shipment_id?: string }) {
    const partnerId = String(dto?.partner_id ?? '').trim();
    const shipmentId = String(dto?.shipment_id ?? '').trim();
    if (!partnerId) this.badRequest('partner_id majburiy');
    if (!shipmentId) this.badRequest('shipment_id majburiy');

    const ref = await this.findPartnerShipmentRef(partnerId, shipmentId);

    // ⚠️ Buyurtma `ref.order_id` bo'yicha olinadi, kirishdagi id bo'yicha EMAS:
    // hamkor `external_order_id` yuborgan bo'lishi mumkin, u esa Elchi
    // buyurtma id'si emas.
    const order = await this.rmqRequest<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.find_by_id' },
      { id: String(ref.order_id) },
      8000,
    );
    if (!order) {
      throw new RpcException(errorRes('Elchi buyurtmasi topilmadi', 502));
    }

    /**
     * ⚠️ `cod_amount` va `cod_collected` — IKKI XIL narsa, aralashtirmaslik
     * kerak:
     *
     *   `cod_amount`    = `to_be_paid`  — TO'LANISHI KERAK summa. Sotuvdan
     *                     keyin Elchi undan o'z tarifini ushlab qoladi, ya'ni
     *                     bu "marketga qoladigan" qiymatga aylanadi.
     *   `cod_collected` = `paid_amount` — ⚠️ NOMI YOLG'ON. Bu kuryer
     *                     mijozdan yiqqan pul EMAS. U MARKET QARZINING
     *                     avtomatik to'langan qismi: `sellOrder` da
     *                     `paidAfter = min(netToBePaid, currentPaid + autoPay)`
     *                     va `autoPay` market kassasining MANFIY balansidan
     *                     kelib chiqadi
     *                     (`order-lifecycle.service.ts` — `sellOrder`).
     *                     Market qarzi bo'lmasa oddiy sotuvda 0 bo'lib
     *                     qoladi — kuryer butun summani yiqqan bo'lsa ham.
     *
     *                     Nom hamkor kontraktida allaqachon e'lon qilingan,
     *                     shu bois o'zgartirilmaydi; yoniga aniq nomli
     *                     `market_paid_amount` qo'shilgan (audit F1).
     *                     Bu izoh ilgari TESKARISINI yozardi va pul
     *                     nomuvofiqligini tekshirgan odamni chalg'itardi.
     *
     * `cod_collected` ilgari FAQAT chiquvchi webhookda bor edi. Hamkorda
     * webhook ishlamasa (masalan PCS lokalda turgan bo'lsa), yig'ilgan summa
     * unga umuman yetib bormasdi — natijada hamkor tomonidagi PUL
     * NOMUVOFIQLIGI tekshiruvi jim qolardi: Elchi biz kutgandan boshqa summa
     * yiqqan bo'lsa ham hech kim sezmasdi.
     *
     * Shu bois endi solishtirish (`GET`) yo'lida ham qaytariladi — himoya
     * webhookka bog'liq bo'lmasin.
     */
    /**
     * HAQIQIY PUL MAYDONLARI (audit M2) — webhook payloadi bilan AYNI.
     *
     * ⚠️ Tortib olish (bu yer) va webhook BIR XIL raqam berishi SHART.
     * Ikkisi ajralsa, hamkor qaysi biriga ishonishni bilmaydi va
     * solishtiruv har safar "nomuvofiqlik" chiqaradi. Shu bois formula
     * bu yerda YOZILMAYDI — order-service webhooki ham ishlatadigan
     * `resolvePartnerMoneyFields` (libs/common) chaqiriladi.
     *
     * Lx5oONlP: snapshot (`sale_collectible_amount`) bo'lmagan ESKI sotuvda
     * ilgari `null` qaytardi (#122, #123) — endi sotuv formulasi bilan
     * tiklanadi (`total_price − paid_online_amount`), shuning uchun
     * `status`, `sold_at`, `paid_online_amount` ham uzatiladi.
     */
    const money = resolvePartnerMoneyFields({
      status: this.pluck(order, 'status'),
      sold_at: this.pluck(order, 'sold_at'),
      sale_collectible_amount: this.pluck(order, 'sale_collectible_amount'),
      total_price: this.pluck(order, 'total_price'),
      paid_online_amount: this.pluck(order, 'paid_online_amount'),
      market_tariff: this.pluck(order, 'market_tariff'),
    });
    // E6 — qisman sotuv va qolgan qism (faqat qo'shimcha maydonlar, oxirida).
    const remainderFields = await this.loadShipmentRemainderFields(
      partnerId,
      String(ref.order_id),
      order,
    );
    // BE-135 — saqlangan chek ma'lumoti (faqat chek bilan kelgan posilkada).
    const receiptFields = await this.loadShipmentReceiptFields(
      partnerId,
      String(ref.order_id),
      order,
    );
    return successRes(
      {
        shipment_id: String(ref.order_id),
        external_order_id: ref.external_order_id,
        status: this.pluck(order, 'status'),
        cod_amount: Number(this.pluck(order, 'to_be_paid') ?? 0),
        /** @deprecated Nomi yolg'on — `collected_from_customer` ishlatilsin. */
        cod_collected: Number(this.pluck(order, 'paid_amount') ?? 0),
        // Yuqoridagi izohga qarang (M2, Lx5oONlP) — webhook bilan AYNI manba.
        collected_from_customer: money.collected_from_customer,
        elchi_fee: money.elchi_fee,
        market_amount: money.market_amount,
        total_price: Number(this.pluck(order, 'total_price') ?? 0),
        /**
         * Kuryer yozgan qo'shimcha xarajat. Hamkor buni o'z tomonida ham
         * marketdan yechishi kerak — aks holda ikki daftar shu summaga
         * ajralib qoladi (hamkorda market hech narsa to'lamaydi).
         */
        extra_cost: Number(this.pluck(order, 'extra_cost') ?? 0),
        tracking: this.pluck(order, 'qr_code_token') ?? null,
        ...remainderFields,
        ...receiptFields,
      },
      200,
      'shipment',
    );
  }

  /**
   * BE-135 — chek ma'lumoti to'liq va jami COD ga teng bo'lmasa 400 [taklif].
   * Sabab LOGGA ham yoziladi: marketplace 400 olsa posilkani chek
   * maydonlarisiz qayta yuboradi, ya'ni ma'lumot shu yerda yo'qoladi.
   */
  private assertPartnerReceipt(
    receipt: PartnerReceiptInput,
    codAmount: number,
    context: string,
  ): void {
    const problem = partnerReceiptProblem(receipt, codAmount);
    if (!problem) return;
    this.logger.warn(
      `BE-135: posilka cheki rad etildi (400), ${context}: ${problem}`,
    );
    this.badRequest(
      `Fiskal chek ma'lumoti noto'g'ri: ${problem}. Chek maydonlari ` +
        '(items[].price, items[].fiscal, delivery_price) hammasi birga yuboriladi yoki hech biri',
    );
  }

  /**
   * Buyurtmada saqlangan chek. `{ items: [], … }` — chek ma'lumoti yo'q
   * (qo'shimcha so'rov yuborilmaydi: chekli qatorda `mxik_code` doim bor va u
   * `order.find_by_id` da keladi); `null` — order-service javob bermadi.
   */
  private async loadStoredReceipt(
    orderId: string,
    order: Record<string, any>,
  ): Promise<StoredPartnerReceipt | null> {
    const rows = this.pluck(order, 'items');
    const hasReceipt =
      Array.isArray(rows) &&
      rows.some((row: { mxik_code?: unknown } | null) => row?.mxik_code);
    if (!hasReceipt) return { delivery_price: null, items: [] };
    const res = await this.rmqRequest<unknown>(
      this.orderClient,
      { cmd: 'order.partner_receipt' },
      { order_id: orderId },
      3000,
    );
    const items = this.pluck(res, 'items');
    if (!Array.isArray(items)) {
      this.logger?.warn(`BE-135: posilka ${orderId} cheki o'qilmadi`);
      return null;
    }
    return {
      delivery_price: nullableMoney(this.pluck(res, 'delivery_price')),
      items: items as StoredPartnerReceipt['items'],
    };
  }

  /**
   * BE-135 — `GET /partner/shipments/:id` ga `receipt` [taklif]: hamkor
   * yuborgan chek ma'lumoti Elchi'da qanday saqlangan. Chek kelmagan
   * posilkada maydon UMUMAN yo'q (javob avvalgidek), vaqtincha o'qib
   * bo'lmasa — `null`.
   *
   * `complete` / `problem` — JORIY holatdan: qatorlar, narx yoki COD keyin
   * o'zgarsa (PATCH, xodim tahriri, qisman sotuv, narx tushirish) saqlangan
   * chek jami COD ga teng bo'lmay qoladi — bu yerda ko'rinadi.
   */
  private async loadShipmentReceiptFields(
    partnerId: string,
    orderId: string,
    order: Record<string, any>,
  ): Promise<{ receipt?: Record<string, unknown> | null }> {
    const stored = await this.loadStoredReceipt(orderId, order);
    if (stored === null) return { receipt: null };
    if (!stored.items.some((item) => item.fiscal)) return {};
    const externalIds = await this.loadPartnerExternalProductIds(
      partnerId,
      stored.items.flatMap((item) =>
        item.product_id ? [String(item.product_id)] : [],
      ),
    );
    const codAmount =
      Number(this.pluck(order, 'total_price') ?? 0) -
      Number(this.pluck(order, 'paid_online_amount') ?? 0);
    const problem = partnerReceiptProblem(stored, codAmount);
    return {
      receipt: {
        complete: problem === null,
        problem,
        total: partnerReceiptTotal(stored),
        delivery_price: stored.delivery_price,
        items: stored.items.map(({ product_id, ...item }) => ({
          ...item,
          external_product_id: product_id
            ? (externalIds.get(String(product_id)) ?? null)
            : null,
        })),
      },
    };
  }

  /**
   * E6 — `GET /partner/shipments/:id` (va `POST /partner/shipments/status`)
   * uchun qolgan qism maydonlari (`buildShipmentRemainderFields`).
   *
   * Fail-soft: order-service javob bermasa (yoki javobda `remainders`
   * massivi yo'q) — `{}`: tana avvalgidek, faqat qo'shimcha maydonlarsiz
   * (posilkaning asosiy holati baribir qaytadi; qolgan qism webhook bilan
   * ham keladi). Buzilgan qo'shimcha o'qish solishtiruvchining butun
   * so'rovini 502 ga aylantirmasin.
   *
   * O'qish muvaffaqiyatli bo'lsa `remainders` HAR DOIM bor (bo'sh bo'lsa
   * `[]`) — `buildShipmentRemainderFields` izohiga qarang.
   */
  private async loadShipmentRemainderFields(
    partnerId: string,
    shipmentId: string,
    order: Record<string, any>,
  ): Promise<Record<string, unknown>> {
    try {
      const response = await this.rmqRequest<unknown>(
        this.orderClient,
        { cmd: 'order.partner_remainders' },
        { order_id: shipmentId },
        3000,
      );
      if (response === null || !hasPartnerRemaindersList(response)) {
        this.logger?.warn(
          `partner ${partnerId}: posilka ${shipmentId} qolgan qismlari o'qilmadi — ` +
            'GET javobi qisman sotuv maydonlarisiz',
        );
        return {};
      }
      const remainders = normalizePartnerRemainders(response);
      const priceCutOriginalTotal = this.pluck(
        order,
        'partly_sell_original_total_price',
      );
      if (
        !remainders.length &&
        (priceCutOriginalTotal === null || priceCutOriginalTotal === undefined)
      ) {
        // Qisman sotilmagan (yoki hamma qolgan qism asl posilkaga qayta
        // qo'shilgan) — mahsulot id'lari so'rovi kerak emas.
        return { remainders: [] };
      }
      const soldItems = normalizePartnerItems(this.pluck(order, 'items'));
      const externalIds = await this.loadPartnerExternalProductIds(
        partnerId,
        collectProductIds(soldItems, ...remainders.map((row) => row.items)),
      );
      return buildShipmentRemainderFields({
        shipmentId,
        status: this.pluck(order, 'status'),
        totalPrice: this.pluck(order, 'total_price'),
        priceCutOriginalTotal,
        soldItems,
        remainders,
        externalIds,
      });
    } catch (error) {
      this.logger?.warn(
        `partner ${partnerId}: posilka ${shipmentId} qolgan qism maydonlari ` +
          `qurilmadi: ${(error as Error)?.message ?? error}`,
      );
      return {};
    }
  }

  /**
   * KO'P POSILKA HOLATI — BITTA SO'ROVDA (Andijon E2E, M4ViM9jz).
   *
   * Hamkor solishtiruvchisi har posilkani alohida `GET` bilan so'rardi:
   * 17 posilka ~14 s, 500 tasi bitta siklda 7–14 daqiqa — va parallel
   * qilinsa Partner API limitiga (daqiqasiga 120) urilib 429 olardi. Endi
   * 100 tagacha id bitta so'rovda. Har element `GET /partner/shipments/:id`
   * bilan AYNI shaklda (shu metod orqali) — ikki javob ajralib ketmasin.
   * Topilmagan (yoki boshqa hamkorniki) — `not_found`, vaqtinchalik xato —
   * `failed`; bittasi qolganlarini to'xtatmaydi.
   */
  async getPartnerShipmentsBulk(dto: {
    partner_id?: string;
    shipment_ids?: unknown;
  }) {
    const partnerId = String(dto?.partner_id ?? '').trim();
    if (!partnerId) this.badRequest('partner_id majburiy');
    const ids = Array.from(
      new Set(
        (Array.isArray(dto?.shipment_ids) ? dto.shipment_ids : [])
          .map((id) => toText(id).trim())
          .filter(Boolean),
      ),
    );
    if (!ids.length) this.badRequest('shipment_ids majburiy');
    if (ids.length > 100) {
      this.badRequest(
        "bir so'rovda 100 tadan ko'p shipment_id yuborib bo'lmaydi",
      );
    }

    const found = new Map<string, unknown>();
    const notFound: string[] = [];
    const failed: Array<{ shipment_id: string; error: string }> = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < ids.length) {
        const id = ids[cursor];
        cursor += 1;
        try {
          const res = (await this.getPartnerShipment({
            partner_id: partnerId,
            shipment_id: id,
          })) as { data?: unknown };
          found.set(id, res?.data ?? null);
        } catch (error) {
          const status = Number(
            error instanceof RpcException
              ? (error.getError() as { statusCode?: unknown })?.statusCode
              : undefined,
          );
          if (status === 404) notFound.push(id);
          else
            failed.push({
              shipment_id: id,
              error: (error as Error)?.message ?? 'xato',
            });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, ids.length) }, worker));

    return successRes(
      {
        items: ids.filter((id) => found.has(id)).map((id) => found.get(id)),
        not_found: ids.filter((id) => notFound.includes(id)),
        failed,
      },
      200,
      'shipments',
    );
  }

  /**
   * C2.2 — Partner shipment bekor qilish. Faqat o'z posilkasi (ref scope).
   * Yetkazib bo'lingan (`SOLD`) posilkani bekor qilib bo'lmaydi → 409. Allaqachon
   * bekor qilingan bo'lsa — idempotent 200. Aks holda Elchi `order.cancel`
   * chaqiriladi. Kontrakt: docs/public/MARKETPLACE_API.md §5.4.
   */
  async cancelPartnerShipment(dto: {
    partner_id?: string;
    shipment_id?: string;
  }) {
    const partnerId = String(dto?.partner_id ?? '').trim();
    const shipmentId = String(dto?.shipment_id ?? '').trim();
    if (!partnerId) this.badRequest('partner_id majburiy');
    if (!shipmentId) this.badRequest('shipment_id majburiy');

    const ref = await this.findPartnerShipmentRef(partnerId, shipmentId);
    // Kirishdagi id `external_order_id` bo'lishi mumkin — Elchi tomoniga
    // HAMISHA `ref.order_id` beriladi.
    const orderId = String(ref.order_id);

    const order = await this.rmqRequest<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.find_by_id' },
      { id: orderId },
      8000,
    );
    if (!order) {
      throw new RpcException(errorRes('Elchi buyurtmasi topilmadi', 502));
    }

    const status = this.pluck(order, 'status') as Order_status | undefined;
    /**
     * qaytish-2 (Rizo qop auditi, 2026-12-09) — HAR HOLAT ANIQ JAVOB OLADI.
     *
     * `order.cancel` faqat `WAITING` (kuryerda) ni qabul qiladi. Ilgari qolgan
     * holatlar ham unga yuborilardi va hamkor ichki 400 «not in waiting
     * status» matnini olardi — nima qilishni bilmasdi (qayta urinish foydasiz,
     * xato ham uniki emas). Endi:
     *   • yetkazilgan (sold / paid / partly_paid) → 409 `SHIPMENT_DELIVERED`;
     *   • bekor qilingan / sotuvchiga qaytgan → idempotent 200;
     *   • Elchi qo'lidagi qolgan holatlar (received, on the road,
     *     waiting_customer, closed) → 409 `SHIPMENT_NOT_CANCELLABLE`.
     * Qabul qilingan posilkani hamkor bekor qila olishi — ega qarori (Q3);
     * hozirgi xulq («yo'q») saqlanadi, faqat javob aniq.
     */
    if (
      status === Order_status.SOLD ||
      status === Order_status.PAID ||
      status === Order_status.PARTLY_PAID
    ) {
      throw new RpcException({
        ...errorRes('Yetkazib bo‘lingan posilkani bekor qilib bo‘lmaydi', 409),
        code: PARTNER_SHIPMENT_CANCEL_ERROR_CODES.DELIVERED,
        status,
      });
    }
    // Allaqachon bekor qilingan — idempotent javob (qayta cancel emit qilmaymiz).
    if (
      status === Order_status.CANCELLED ||
      status === Order_status.CANCELLED_SENT ||
      status === Order_status.RETURNED_TO_MARKET
    ) {
      return successRes(
        {
          shipment_id: orderId,
          status:
            status === Order_status.RETURNED_TO_MARKET
              ? Order_status.RETURNED_TO_MARKET
              : Order_status.CANCELLED,
          idempotent: true,
        },
        200,
        'shipment already cancelled',
      );
    }

    /**
     * ⚠️ IKKI YO'L, HOLATGA QARAB (audit F4).
     *
     * `order.cancel` `WAITING` holat va `post_id` ni TALAB qiladi, chunki u
     * pochta/kuryer/kassa qaytarishini bajaradi. Hamkor posilkasi esa
     * yaratilgandan keyin `NEW` da turadi (skanerlanmaguncha) — va mijoz
     * aynan shu oynada bekor qiladi. Ilgari shu holatda `order.cancel`
     * chaqirilardi, xato bersa `rmqRequest` uni YUTIB hamkorga 502
     * qaytarardi: ya'ni bekor qilishning eng ko'p uchraydigan holati
     * umuman ishlamasdi va sabab ham ko'rinmasdi.
     */
    const preDelivery =
      status === Order_status.CREATED || status === Order_status.NEW;
    if (!preDelivery && status !== Order_status.WAITING) {
      throw new RpcException({
        ...errorRes(
          `Posilka Elchi'da «${String(status ?? '')}» holatida — hamkor uni ` +
            "bekor qila olmaydi. Elchi operatori bilan bog'laning; " +
            'yetkazilmasa posilka odatdagi qaytish bilan qaytadi.',
          409,
        ),
        code: PARTNER_SHIPMENT_CANCEL_ERROR_CODES.NOT_CANCELLABLE,
        status: status ?? null,
      });
    }

    const cancelled = await this.rmqRequestStrict<Record<string, any>>(
      this.orderClient,
      preDelivery
        ? { cmd: 'order.cancel_pre_delivery' }
        : { cmd: 'order.cancel' },
      preDelivery
        ? {
            order_id: orderId,
            reason: 'Partner tomonidan bekor qilindi',
            actor: `partner:${partnerId}`,
          }
        : {
            id: orderId,
            dto: { comment: 'Partner tomonidan bekor qilindi' },
            requester: {
              id: `partner:${partnerId}`,
              roles: [Roles.SUPERADMIN],
            },
            request_id: partnerCancelRequestId(
              partnerId,
              orderId,
              this.pluck(order, 'updatedAt'),
            ),
          },
      10000,
    );
    if (!cancelled) {
      throw new RpcException(errorRes('Posilkani bekor qilib bo‘lmadi', 502));
    }

    return successRes(
      { shipment_id: orderId, status: Order_status.CANCELLED },
      200,
      'shipment cancelled',
    );
  }

  /**
   * Partner posilkasini YANGILASH (Fnu6PRya) — `PATCH /partner/shipments/:id`.
   *
   * Ilgari yo'l yo'q edi: idempotent `POST` birinchi narx/manzilni abadiy
   * muzlatardi, hamkorda o'zgargan narx kuryerga yetmasdi. Qoidalar Elchi'ning
   * ichki tahrir qoidalari bilan AYNI (`updateFull` qo'riqchilari):
   *
   *   • narx/mahsulot — faqat `created`/`new` (HQ qabul qilmaguncha). Qabul
   *     qilingan posilka summasi pochta va kassa bilan bog'langan — 409;
   *   • manzil — filialga jo'natilmaguncha (order-service tekshiradi);
   *   • yakuniy holat — hech narsa o'zgarmaydi, 409.
   *
   * Narx yaratishdagi kabi yoziladi: `total_price = subtotal`,
   * `to_be_paid = cod_amount`, `paid_online_amount = total − cod`.
   */
  async updatePartnerShipment(dto: {
    partner_id?: string;
    shipment_id?: string;
    cod_amount?: number;
    subtotal?: number;
    address?: string | null;
    region_id?: string | null;
    district_id?: string | null;
    where_deliver?: string;
    items?: PartnerShipmentItemInput[];
    /** BE-135: chekdagi yetkazish — chek maydonlari bilan birga keladi. */
    delivery_price?: number | null;
    comment?: string | null;
  }) {
    const partnerId = String(dto?.partner_id ?? '').trim();
    const shipmentId = String(dto?.shipment_id ?? '').trim();
    if (!partnerId) this.badRequest('partner_id majburiy');
    if (!shipmentId) this.badRequest('shipment_id majburiy');

    const ref = await this.findPartnerShipmentRef(partnerId, shipmentId);
    const orderId = String(ref.order_id);
    const order = await this.rmqRequest<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.find_by_id' },
      { id: orderId },
      8000,
    );
    if (!order) {
      throw new RpcException(errorRes('Elchi buyurtmasi topilmadi', 502));
    }

    const status = this.pluck(order, 'status') as Order_status | undefined;
    const editable: Array<Order_status | undefined> = [
      Order_status.CREATED,
      Order_status.NEW,
      Order_status.RECEIVED,
      Order_status.ON_THE_ROAD,
      Order_status.WAITING,
      Order_status.WAITING_CUSTOMER,
    ];
    if (!editable.includes(status)) {
      this.conflict(
        `Posilka '${String(status)}' holatida — yakuniy holatdagi posilkani yangilab bo'lmaydi`,
      );
    }

    const has = (key: keyof typeof dto) =>
      Object.prototype.hasOwnProperty.call(dto, key) &&
      typeof dto[key] !== 'undefined';
    const patch: Record<string, unknown> = {};
    const updatedFields: string[] = [];

    const sentReceipt = hasPartnerReceipt(dto);
    if (has('cod_amount') || has('subtotal') || has('items') || sentReceipt) {
      if (status !== Order_status.CREATED && status !== Order_status.NEW) {
        this.conflict(
          "Posilka Elchi'da qabul qilingan — narx va mahsulotlarni o'zgartirib " +
            "bo'lmaydi. Posilkani bekor qilib, qaytadan yuboring",
        );
      }
    }

    if (has('cod_amount') || has('subtotal')) {
      const currentTotal = Number(this.pluck(order, 'total_price') ?? 0);
      const currentCod =
        currentTotal - Number(this.pluck(order, 'paid_online_amount') ?? 0);
      const nextCod = has('cod_amount') ? Number(dto.cod_amount) : currentCod;
      // Faqat COD berilsa va posilka prepaid qismsiz bo'lsa — yaratishdagi
      // `subtotal ?? cod` qoidasi: qiymat COD bilan birga o'zgaradi.
      const nextTotal = has('subtotal')
        ? Number(dto.subtotal)
        : currentTotal === currentCod
          ? nextCod
          : currentTotal;
      if (
        !Number.isFinite(nextCod) ||
        !Number.isFinite(nextTotal) ||
        nextCod < 0 ||
        nextTotal < 0
      ) {
        this.badRequest(
          'cod_amount va subtotal manfiy bo‘lmagan son bo‘lishi kerak',
        );
      }
      if (nextCod > nextTotal) {
        this.badRequest(
          `cod_amount (${nextCod}) subtotal (${nextTotal}) dan oshmasligi kerak`,
        );
      }
      patch.total_price = nextTotal;
      patch.to_be_paid = nextCod;
      patch.paid_online_amount = nextTotal - nextCod;
      if (has('cod_amount')) updatedFields.push('cod_amount');
      if (has('subtotal') || nextTotal !== currentTotal) {
        updatedFields.push('subtotal');
      }
    }

    /**
     * BE-135: chek yuborilsa — POST'dagi qoida, yangilangandan KEYINGI COD
     * bilan. Yuborilmasa saqlangani qoladi (`items` almashsa ham ayni
     * mahsulotniki ko'chadi — order-service `carryReceiptColumns`).
     */
    if (sentReceipt) {
      const codAfter =
        typeof patch.to_be_paid === 'number'
          ? patch.to_be_paid
          : Number(this.pluck(order, 'total_price') ?? 0) -
            Number(this.pluck(order, 'paid_online_amount') ?? 0);
      this.assertPartnerReceipt(
        { items: dto.items, delivery_price: dto.delivery_price },
        codAfter,
        `partner=${partnerId}, shipment_id=${orderId}`,
      );
      patch.customer_delivery_price = Number(dto.delivery_price);
      updatedFields.push('delivery_price');
    }

    if (has('items')) {
      patch.items = await this.resolvePartnerOrderItems(
        partnerId,
        toText(this.pluck(order, 'market_id')),
        dto.items,
      );
      updatedFields.push('items');
    }
    if (has('address')) {
      patch.address = nullableText(dto.address);
      updatedFields.push('address');
    }
    if (has('district_id') || has('region_id')) {
      const districtId = has('district_id')
        ? String(dto.district_id)
        : toText(this.pluck(order, 'district_id'));
      patch.district_id = districtId || null;
      patch.region_id = await this.resolvePartnerShipmentRegionId(
        dto.region_id,
        districtId,
      );
      updatedFields.push(has('district_id') ? 'district_id' : 'region_id');
    }
    if (has('where_deliver')) {
      if (dto.where_deliver !== 'address' && dto.where_deliver !== 'center') {
        this.badRequest("where_deliver faqat 'center' yoki 'address'");
      }
      patch.where_deliver =
        dto.where_deliver === 'address'
          ? Where_deliver.ADDRESS
          : Where_deliver.CENTER;
      updatedFields.push('where_deliver');
    }
    if (has('comment')) {
      patch.comment = nullableText(dto.comment);
      updatedFields.push('comment');
    }

    if (!updatedFields.length) {
      this.badRequest('Yangilanadigan maydon yuborilmadi');
    }

    const updated = await this.rmqRequestStrict<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.update_full' },
      {
        id: orderId,
        dto: patch,
        requester: {
          id: `partner:${partnerId}`,
          roles: [Roles.SUPERADMIN],
          note: `Partner tomonidan yangilandi: ${updatedFields.join(', ')}`,
        },
      },
      10000,
    );
    if (!updated) {
      throw new RpcException(errorRes('Posilkani yangilab bo‘lmadi', 504));
    }

    const view = (await this.getPartnerShipment({
      partner_id: partnerId,
      shipment_id: orderId,
    })) as { data?: Record<string, unknown> };
    return successRes(
      {
        ...(view?.data ?? { shipment_id: orderId }),
        updated_fields: updatedFields,
      },
      200,
      'shipment updated',
    );
  }

  // ===== C2.3 — Elchi → hamkor chiquvchi webhook (outbox) =====

  /**
   * Order statusi o'zgarganda hamkor webhook'ini navbatga qo'yadi. order-service
   * `queueExternalStatusSync` ichidan (external_id bo'lgan har order uchun)
   * chaqiriladi; partner order EMAS bo'lsa (partner_shipment_ref yo'q) — no-op.
   * Dedup: `(partner_id, order_id, new_status, dedup_after_id)` qisman UNIQUE —
   * ayni o'tishning takroriy emiti bir marta navbatga tushadi; status boshqa
   * status orqali qayta yuz bersa yangi davr bilan o'tadi (E7).
   * `sold`da yig'ilgan pul (`cod_collected`) uzatiladi.
   */
  async enqueuePartnerWebhook(dto: {
    order_id?: string;
    external_order_id?: string;
    action?: string;
    old_status?: string;
    new_status?: string;
    cod_collected?: number;
    /** Sotuvda kuryer yig'gan naqd (snapshot). `null` = hali sotilmagan. */
    collected_from_customer?: number | null;
    /** Elchi ushlab qolgan tarif (snapshot). */
    elchi_fee?: number | null;
    /** Elchi hamkorga qarzi: yig'ilgan naqd minus tarif. */
    market_amount?: number | null;
    market_paid_amount?: number;
    cod_amount?: number;
    total_price?: number;
    extra_cost?: number;
    /**
     * E6 — qisman sotuv tafsiloti (`partlySellOrder`). Faqat qisman sotuv
     * hodisasida keladi; hamkorga qo'shimcha maydonlar bo'lib boradi.
     */
    partial_sale?: PartialSaleInput | null;
    /**
     * E6 — bu buyurtma hamkor posilkasining QOLGAN QISMI (qisman sotuvdagi
     * bola buyurtma). Qiymat — hamkor ref'i bor OTA buyurtma id'si. Berilsa
     * hodisa `shipment.remainder_status_changed` bo'lib, ota posilkaning
     * `external_order_id` / `shipment_id` si bilan ketadi.
     */
    remainder_of_order_id?: string | null;
    /**
     * Qolgan qism TO'G'RIDAN-TO'G'RI qaysi buyurtmadan ajralgan
     * (`parent_order_id`): bolada — asl posilka, nabirada — bola.
     */
    remainder_parent_order_id?: string | null;
    /** Qolgan qism mahsulotlari (Elchi katalog id'si bilan). */
    remainder_items?: PartnerItemInput[] | null;
    /** Qolgan qism posilkasining QR tokeni (Elchi yorlig'i). */
    remainder_qr_code_token?: string | null;
    /** `merged` hodisasida: qolgan qism qaysi buyurtmaga qo'shildi. */
    merged_into_order_id?: string | null;
  }) {
    const orderId = String(dto?.order_id ?? '').trim();
    if (!orderId) return successRes({ skipped: 'no order_id' }, 200, 'skipped');

    /**
     * E6 — qolgan qism (bola buyurtma) o'z hamkor ref'iga ega emas: hodisa
     * OTA posilkaning ref'i bo'yicha yuboriladi (hamkor faqat o'shani
     * biladi), outbox qatori esa bola id'si bilan yoziladi — dedup davri
     * bolaniki bo'lib qoladi.
     */
    const remainderOf = String(dto?.remainder_of_order_id ?? '').trim();
    const isRemainder = Boolean(remainderOf) && remainderOf !== orderId;

    // Partner order emasligini arzon tekshirish.
    const ref = await this.partnerShipmentRefRepo.findOne({
      where: {
        order_id: isRemainder ? remainderOf : orderId,
        isDeleted: false,
      },
    });
    if (!ref) {
      return successRes({ skipped: 'not a partner order' }, 200, 'skipped');
    }

    const newStatus = String(dto?.new_status ?? dto?.action ?? '');
    const codCollected = Number(dto?.cod_collected ?? 0);
    /**
     * STATUS LUG'ATI (2026-12-03). Hamkorda shu status uchun o'z qiymati
     * bo'lsa — `partner_status` maydoni QO'SHILADI; `status` (bizning kod)
     * O'ZGARMAYDI. Lug'atsiz hamkor (Beepost) uchun tana bayt-baytga
     * avvalgidek. Qiymat navbatga qo'yilganda yoziladi: imzo va admin
     * monitori aynan yuborilgan tanani ko'radi.
     */
    const partnerStatus = toPartnerStatus(
      await this.loadPartnerStatusMap(String(ref.partner_id)),
      newStatus,
    );
    /**
     * Pul va narx maydonlari — `shipment.status_changed` va
     * `shipment.remainder_status_changed` da AYNI qoida bilan (E6).
     */
    const moneyFields = {
      /**
       * ⚠️ ILGARI BU MAYDON MATEMATIK JIHATDAN HAR DOIM 0 EDI (audit F1).
       *
       * Ikki shart bir-birini yo'q qilardi:
       *   • qiymat FAQAT `newStatus === 'sold'` bo'lganda yuborilardi;
       *   • status `sold` bo'lishining YAGONA sharti esa `paidAfter === 0`
       *     (`order-lifecycle.service.ts:3910` — `paidAfter > 0` bo'lsa
       *     status `paid`/`partly_paid` bo'ladi).
       * Ya'ni `sold` ⟺ `paid_amount = 0`. Hamkor har doim 0 olardi.
       *
       * TUZATISH: darvoza `sold` dan SOTUV HOLATLARI to'plamiga kengaytirildi
       * (`sold`, `paid`, `partly_paid`). Darvozani butunlay olib tashlash
       * XATO bo'lardi: bekor qilingan yoki qaytarilgan posilkada pul
       * yig'ilmagan, ya'ni u yerda qiymat 0 bo'lishi KERAK — aks holda
       * hamkor bekor qilingan buyurtma uchun pul olgandek yozib qo'yardi.
       *
       * Nomi tarixiy va chalg'itadi (`paid_amount` mijozdan yig'ilgan pul
       * emas), shu bois yoniga aniq nomli maydon qo'shildi.
       */
      cod_collected:
        PAID_STATUSES.has(newStatus) && Number.isFinite(codCollected)
          ? codCollected
          : 0,
      /** `cod_collected` ning to'g'ri nomi — market qarzining to'langan qismi. */
      market_paid_amount:
        PAID_STATUSES.has(newStatus) && Number.isFinite(codCollected)
          ? codCollected
          : 0,
      /**
       * HAQIQIY PUL MAYDONLARI (audit M2) — `cod_collected` nomi yolg'on
       * bo'lgani uchun qo'shildi. Manbasi buyurtmadagi SNAPSHOT, ya'ni
       * sotuvdan keyin tarif yoki onlayn to'lov o'zgarsa ham qiymat
       * o'zgarmaydi.
       *
       * ⚠️ `null` MA'NOLI: "hali sotilmagan / hisoblanmagan". 0 ga
       * aylantirilmaydi, aks holda hamkor uni qarz hisobiga qo'shardi.
       */
      collected_from_customer: nullableMoney(dto?.collected_from_customer),
      elchi_fee: nullableMoney(dto?.elchi_fee),
      market_amount: nullableMoney(dto?.market_amount),
      /*
        ⚠️ `cod_amount` FAQAT chaqiruvchi uni ANIQ uzatganda qo'shiladi.

        Uni buyurtmadan olish MUMKIN EMAS: `order.to_be_paid` ikki xil
        ma'noda ishlatiladi va sotuvdan keyin `netToBePaid` bilan ustiga
        yoziladi (`order-lifecycle.service.ts:4081`). Ya'ni buyurtmadan
        olingan qiymat sotuvdan keyin yolg'on bo'lardi.
      */
      ...(Number.isFinite(Number(dto?.cod_amount))
        ? { cod_amount: Number(dto?.cod_amount) }
        : {}),
      /**
       * YAKUNIY narx va qo'shimcha xarajat — hamkor o'z daftarida ham
       * shu qiymatlar bo'yicha yozishi uchun.
       *
       * Ilgari yuborilmasdi: hamkor o'zining ESKI narxi bilan sotardi va
       * kuryer yozgan xarajatni umuman bilmasdi, natijada ikki daftar
       * jimgina ajralib ketardi.
       */
      total_price: Number.isFinite(Number(dto?.total_price))
        ? Number(dto?.total_price)
        : undefined,
      extra_cost: Number.isFinite(Number(dto?.extra_cost))
        ? Number(dto?.extra_cost)
        : undefined,
    };

    /**
     * E6 — mahsulot qatorlari hamkorning `external_product_id` siga
     * o'giriladi (bitta so'rov). Faqat qisman sotuv / qolgan qism
     * hodisasida — oddiy hodisa tanasi bayt-baytga avvalgidek qoladi.
     */
    const partial =
      !isRemainder && dto?.partial_sale && typeof dto.partial_sale === 'object'
        ? dto.partial_sale
        : null;
    const soldItemsRaw = normalizePartnerItems(partial?.sold_items);
    const remainingItemsRaw = normalizePartnerItems(
      isRemainder ? dto?.remainder_items : partial?.remaining_items,
    );
    const externalProductIds =
      partial || isRemainder
        ? await this.loadPartnerExternalProductIds(
            String(ref.partner_id),
            collectProductIds(soldItemsRaw, remainingItemsRaw),
          )
        : new Map<string, string | null>();
    const remainingItems = toPartnerItems(
      remainingItemsRaw,
      externalProductIds,
    );

    const eventType = isRemainder
      ? PARTNER_REMAINDER_EVENT
      : PARTNER_STATUS_EVENT;
    // Hodisaning unikal id'si — qabul qiluvchi TAKRORNI shu bo'yicha ajratadi.
    // Zarur, chunki (a) muvaffaqiyatsiz yetkazishda outbox qayta yuboradi va
    // (b) bir status qayta yuz berishi mumkin (sold → rollback → sold), ya'ni
    // `status`ning o'zi dedup kaliti bo'la olmaydi. Insertdan OLDIN
    // generatsiya qilinadi — imzo aynan shu tana ustidan hisoblanadi.
    const payload = isRemainder
      ? {
          event: eventType,
          event_id: randomUUID(),
          // Hamkor biladigan OTA posilka — bog'lanish kaliti.
          external_order_id: ref.external_order_id,
          shipment_id: String(ref.order_id),
          // Qolgan qism (bola buyurtma) — Elchi'dagi alohida posilka.
          remaining_shipment_id: orderId,
          /**
           * Qolgan qism TO'G'RIDAN-TO'G'RI qaysi posilkadan ajralgan: bolada
           * — `shipment_id` (asl posilka), nabirada (qolgan qism o'zi qisman
           * sotildi) — bola. Ma'lum bo'lmasa (eski order-service) `null` —
           * taxmin yuborilmaydi.
           */
          parent_shipment_id: toText(dto?.remainder_parent_order_id) || null,
          status: newStatus,
          ...(partnerStatus !== null ? { partner_status: partnerStatus } : {}),
          ...moneyFields,
          remaining_items: remainingItems,
          remaining_qr_code_token: toText(dto?.remainder_qr_code_token) || null,
          ...(newStatus === PARTNER_REMAINDER_MERGED_STATUS
            ? {
                merged_into_shipment_id:
                  toText(dto?.merged_into_order_id) || String(ref.order_id),
              }
            : {}),
          occurred_at: new Date().toISOString(),
        }
      : {
          event: eventType,
          event_id: randomUUID(),
          external_order_id: ref.external_order_id,
          shipment_id: orderId,
          status: newStatus,
          ...(partnerStatus !== null ? { partner_status: partnerStatus } : {}),
          ...moneyFields,
          ...(partial
            ? buildPartialSaleFields(
                partial,
                toPartnerItems(soldItemsRaw, externalProductIds),
                remainingItems,
                moneyFields.total_price,
              )
            : {}),
          occurred_at: new Date().toISOString(),
        };

    /**
     * ⚠️ SHAKL TEKSHIRUVI — YUBORISHDAN OLDIN.
     *
     * Yaroqsiz `external_order_id` qabul qiluvchida Postgres xatosi (`22P02`)
     * → 500 beradi; 500 esa "vaqtinchalik" deb 4 marta qayta uriladi va
     * hodisa oxirida butunlay yo'qoladi. Bu yerda sabab ANIQ ma'lum, ya'ni
     * urinishning o'zi ortiqcha.
     *
     * ⚠️ QATOR BARIBIR YOZILADI — `permanently_failed` holatida. Jimgina
     * tashlab yuborish bu kodda allaqachon bir marta og'riq bergan
     * (`awaiting_config` izohiga qarang): nosozlik hech qaysi ekranda
     * ko'rinmasdi. Endi u outbox monitorida sababi bilan turadi va
     * `partner_shipment_ref` tuzatilgach "retry" bilan yuboriladi.
     */
    const idRejection = externalOrderIdRejection(ref.external_order_id);
    // E7: dedup davri — ayni o'tishning takrori to'siladi, status boshqa
    // status orqali QAYTA yuz bersa o'tadi (`dedup_after_id` izohi).
    const dedupAfterId = await this.partnerWebhookDedupAfterId(
      String(ref.partner_id),
      orderId,
      newStatus,
    );

    try {
      const saved = await this.partnerWebhookOutboxRepo.save(
        this.partnerWebhookOutboxRepo.create({
          partner_id: String(ref.partner_id),
          order_id: orderId,
          external_order_id: ref.external_order_id,
          event_type: eventType,
          new_status: newStatus,
          dedup_after_id: dedupAfterId,
          payload,
          status: idRejection ? 'permanently_failed' : 'pending',
          attempts: 0,
          max_attempts: 4,
          last_error: idRejection
            ? `external_order_id yaroqsiz: ${idRejection}`
            : null,
        }),
      );
      if (idRejection) {
        this.logger.error(
          `partner webhook ${saved.id}: external_order_id yaroqsiz ` +
            `(${idRejection}) — yuborilmadi. partner=${ref.partner_id} ` +
            `order=${orderId} status=${newStatus}`,
        );
        return successRes(
          {
            outbox_id: saved.id,
            rejected: 'invalid external_order_id',
            reason: idRejection,
          },
          200,
          'partner webhook rejected',
        );
      }
      // Darhol bir marta urinib ko'ramiz (scheduler ham keyingi tick'da oladi).
      void this.processPendingPartnerWebhooks(1).catch(() => undefined);
      return successRes(
        { outbox_id: saved.id },
        201,
        'partner webhook enqueued',
      );
    } catch (error) {
      // DEDUP: qisman unique (partner_id, order_id, new_status, dedup_after_id)
      // buzilsa — AYNI davrdagi shu status uchun UCHUVCHI qator bor
      // (pending/processing), ya'ni bu takroriy EMIT; qayta navbatga
      // qo'ymaymiz. Yetkazib bo'lingan status indeksdan chiqadi (G2), boshqa
      // status orqali qayta yuz bergan status esa yangi davr oladi (E7).
      if (this.isUniqueViolation(error)) {
        return successRes({ skipped: 'duplicate' }, 200, 'dedup');
      }
      throw new RpcException(errorRes('Webhook navbatga qo‘yib bo‘lmadi', 500));
    }
  }

  /**
   * E7 (Rizo qop auditi, 2026-12-09) — webhook dedup DAVRI: ayni buyurtmaning
   * `newStatus` dan BOSHQA statusli oxirgi outbox qatori id'si ('0' — yo'q).
   *
   * Ilgari dedup kaliti `(partner, order, status)` edi: `waiting` hali
   * uchuvchi (masalan hamkor serveri vaqtincha javob bermayapti) bo'lsa,
   * `sold` → rollback → `waiting` dagi OXIRGI `waiting` tashlanardi va hamkor
   * buyurtmani sotilgan deb qolardi. Endi u yangi davr oladi (oldida `sold`),
   * ayni o'tishning takroriy emiti esa ayni davrni — hamon to'siladi.
   *
   * Fail-soft: o'qib bo'lmasa '0' (G2 dagi eski xulq) — hodisa baribir
   * navbatga tushadi, faqat E7 himoyasi shu bitta qatorda ishlamaydi.
   */
  private async partnerWebhookDedupAfterId(
    partnerId: string,
    orderId: string,
    newStatus: string,
  ): Promise<string> {
    try {
      const previous = await this.partnerWebhookOutboxRepo.findOne({
        where: {
          partner_id: partnerId,
          order_id: orderId,
          new_status: Not(newStatus),
        },
        select: { id: true },
        order: { id: 'DESC' },
      });
      return previous ? String(previous.id) : '0';
    } catch (error) {
      this.logger?.warn(
        `partner webhook dedup davri o'qilmadi (partner=${partnerId} ` +
          `order=${orderId}) — '0': ${(error as Error)?.message ?? error}`,
      );
      return '0';
    }
  }

  /**
   * E6 — Elchi katalog id'lari → hamkorning `external_product_id` (bitta
   * so'rov). Fail-soft: o'qib bo'lmasa bo'sh xarita — qatorlar `name` bilan
   * baribir ketadi (`external_product_id: null`), hodisa yo'qolmaydi.
   */
  private async loadPartnerExternalProductIds(
    partnerId: string,
    productIds: string[],
  ): Promise<Map<string, string | null>> {
    if (!productIds.length) return new Map();
    try {
      const refs = await this.partnerProductRefRepo.find({
        where: { partner_id: partnerId, elchi_product_id: In(productIds) },
        select: { id: true, elchi_product_id: true, external_product_id: true },
        order: { id: 'ASC' },
      });
      return buildExternalProductIdMap(refs ?? []);
    } catch (error) {
      this.logger?.warn(
        `partner ${partnerId}: mahsulot bog'lanishlari o'qilmadi — ` +
          `external_product_id null: ${(error as Error)?.message ?? error}`,
      );
      return new Map();
    }
  }

  /**
   * Hamkorning status lug'ati (chiquvchi webhook uchun). Fail-soft: o'qib
   * bo'lmasa `null` — webhook bizning `status` bilan baribir ketadi (u
   * asosiy maydon), faqat `partner_status` qo'shilmaydi; hodisa yo'qolmaydi.
   */
  private async loadPartnerStatusMap(
    partnerId: string,
  ): Promise<Record<string, string> | null> {
    try {
      const partner = await this.partnerRepo.findOne({
        where: { id: partnerId, isDeleted: false },
        select: { id: true, status_map: true },
      });
      return partner?.status_map ?? null;
    } catch (error) {
      this.logger?.warn(
        `partner ${partnerId}: status lug'atini o'qib bo'lmadi — ` +
          `partner_status qo'shilmaydi: ${(error as Error)?.message ?? error}`,
      );
      return null;
    }
  }

  /**
   * yokjwjXG — superadmin hamkor buyurtmasini pochtadan O'CHIRDI
   * (order-service `order.post.delete_orders`, outbox orqali keladi).
   *
   * Ikki qadam, TARTIB MUHIM:
   *   1. hamkorga `status: 'cancelled'` webhooki (mavjud `enqueuePartnerWebhook`
   *      — u FAOL ref bo'yicha hamkorni topadi, shuning uchun ref yopilishidan
   *      OLDIN). Hamkor lug'atida `cancelled` — terminal "Bekor qilindi"
   *      (docs/public/MARKETPLACE_API.md §6.5; BeePost uni CANCELLED,
   *      terminal_action 'cancel' ga moslaydi). Yuklangan webhook qatori
   *      `external_order_id` ni o'zida saqlaydi — yetkazish ref'ga muhtoj emas;
   *   2. `partner_shipment_refs` bog'lanishi yopiladi (soft-delete). Unique
   *      indeks endi faqat faol qatorlar uchun (migratsiya 1716000000098),
   *      ya'ni hamkor ayni `external_order_id` bilan qayta yaratsa YANGI
   *      buyurtma ochiladi — eski o'chirilgan id "dublikat" sifatida qaytmaydi.
   *
   * Idempotent: ref allaqachon yopilgan bo'lsa (outbox qayta yuborsa) — no-op.
   * Webhook navbatga qo'yilmasa (500) ref YOPILMAYDI va outbox qayta uradi.
   */
  async detachDeletedPartnerShipment(dto: {
    order_id?: string;
    external_order_id?: string;
    old_status?: string;
    reason?: string;
    post_id?: string;
    total_price?: number;
    extra_cost?: number;
  }) {
    const orderId = String(dto?.order_id ?? '').trim();
    if (!orderId) {
      return successRes({ skipped: 'no order_id' }, 200, 'skipped');
    }
    const ref = await this.partnerShipmentRefRepo.findOne({
      where: { order_id: orderId, isDeleted: false },
    });
    if (!ref) {
      return successRes(
        { skipped: 'not a partner order or already detached' },
        200,
        'skipped',
      );
    }

    const webhook = await this.enqueuePartnerWebhook({
      order_id: orderId,
      external_order_id: ref.external_order_id,
      action: 'canceled',
      old_status: dto?.old_status,
      new_status: Order_status.CANCELLED,
      cod_collected: 0,
      market_paid_amount: 0,
      collected_from_customer: null,
      elchi_fee: null,
      market_amount: null,
      total_price: dto?.total_price,
      extra_cost: dto?.extra_cost,
    });

    await this.partnerShipmentRefRepo.update(
      { id: ref.id, isDeleted: false },
      { isDeleted: true },
    );

    await this.activityLog.log({
      entity_type: 'PartnerShipmentRef',
      entity_id: String(ref.id),
      action: ActivityAction.DELETED,
      old_value: {
        partner_id: String(ref.partner_id),
        external_order_id: ref.external_order_id,
        order_id: orderId,
      },
      metadata: {
        source: 'post.delete_orders',
        reason: dto?.reason ?? null,
        post_id: dto?.post_id ?? null,
        webhook: (webhook as { data?: unknown })?.data ?? null,
      },
      description: `Hamkor #${ref.partner_id} posilkasi (${ref.external_order_id}) bog'lanishi yopildi — Elchi buyurtmasi #${orderId} pochtadan o'chirildi`,
    });

    return successRes(
      {
        ref_id: String(ref.id),
        partner_id: String(ref.partner_id),
        external_order_id: ref.external_order_id,
        webhook: (webhook as { data?: unknown })?.data ?? null,
      },
      200,
      'partner shipment detached',
    );
  }

  /**
   * `order.create` idempotency kaliti (order-service `idempotency_keys`,
   * MUDDATSIZ). Asl kalit `partner:<pid>:<ext>` — o'zgarmaydi.
   *
   * ⚠️ yokjwjXG: bog'lanish yopilgan (buyurtma o'chirilgan) bo'lsa asl kalit
   * ESKI, o'chirilgan buyurtma javobini keshdan qaytarardi — hamkor qayta
   * yaratganda yana o'chirilgan id'ni olardi. Shuning uchun oxirgi yopilgan
   * ref id'si kalitga qo'shiladi: deterministik (shu qayta yaratishning
   * takrori ayni kalitni oladi), har yopilishdan keyin esa yangi.
   */
  private async partnerShipmentCreateRequestId(
    partnerId: string,
    externalOrderId: string,
  ): Promise<string> {
    const base = `partner:${partnerId}:${externalOrderId}`;
    const lastDetached = await this.partnerShipmentRefRepo.findOne({
      where: {
        partner_id: partnerId,
        external_order_id: externalOrderId,
        isDeleted: true,
      },
      order: { id: 'DESC' },
    });
    return lastDetached ? `${base}:after-ref-${lastDetached.id}` : base;
  }

  /**
   * HISOB-KITOB TO'LOVI WEBHOOKI — hamkorga "men senga to'ladim" signali.
   *
   * ⚠️ MUAMMO (Andijon E2E). HQ bir marketga pul to'laganda (MARKET_PAYMENT),
   * agar o'sha market bir HAMKORNIKI bo'lsa (masalan BeePost), hamkor bu
   * haqda HECH QANDAY signal olmasdi — "hamkorga qarz" summasi hech qachon
   * o'z-o'zidan kamaymasdi, moliyachi har to'lovni QO'LDA kiritishi kerak edi
   * va unutilsa qarz raqami abadiy noto'g'ri qolardi.
   *
   * Bu metod aynan `shipment.status_changed` bilan BIR XIL outbox → scheduler
   * → HMAC-POST quvuridan foydalanadi (durable, retry bilan). Farqi: hodisa
   * MARKET darajasida, buyurtmaga bog'liq emas.
   *
   * IDEMPOTENTLIK IKKI QATLAM:
   *   1) Outbox qisman-unique `(partner_id, order_id, new_status)` — bu yerda
   *      `order_id = '0'` (buyurtma yo'q) va `new_status = payment_key`
   *      (hamkor uchun to'lovning barqaror id'si). Ayni to'lov ikki marta
   *      emit qilinsa ikkinchisi dedupga tushadi.
   *   2) Qabul qiluvchi (BeePost) `external_payment_id` bo'yicha yakuniy
   *      himoya beradi — outbox retry qilsa ham daftar bittagina yozuv.
   */
  async enqueueSettlementPayment(dto: {
    market_id?: string | number;
    amount?: number;
    /** To'lov sanasi (epoch ms). */
    paid_at?: number;
    /** Hamkor uchun to'lovning BARQAROR id'si (dedup kaliti). */
    payment_key?: string;
    note?: string | null;
  }) {
    const marketId = String(dto?.market_id ?? '').trim();
    const paymentKey = String(dto?.payment_key ?? '').trim();
    const amount = Number(dto?.amount ?? 0);

    if (!marketId || !paymentKey) {
      return successRes(
        { skipped: 'market_id/payment_key required' },
        200,
        'skipped',
      );
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return successRes({ skipped: 'amount must be positive' }, 200, 'skipped');
    }

    // Bu market bir hamkornikimi? (teskari lookup — IDX_PMR_MARKET indeksi).
    // O'chirilgan bog'lanish hisobga olinmaydi: market hamkordan ajratilgan
    // bo'lsa (yoki K1 da boshqa hamkorga o'tgan) to'lov eski hamkorga ketmasin.
    const ref = await this.partnerMarketRefRepo.findOne({
      where: { elchi_market_id: marketId, isDeleted: false },
    });
    if (!ref) {
      // Oddiy market — hamkorga yuboradigan hech narsa yo'q. Bu NORMAL
      // (marketlarning aksariyati hamkorniki emas), xato emas.
      return successRes({ skipped: 'not a partner market' }, 200, 'skipped');
    }

    const paidAt = Number(dto?.paid_at) || Date.now();
    const payload = {
      event: 'settlement.payment',
      // Qabul qiluvchi TAKRORNI shu bo'yicha ajratadi (outbox retry / poyga).
      event_id: randomUUID(),
      // Hamkor daftarida DEDUP kaliti bo'ladi (BeePost `external_payment_id`).
      payment_id: paymentKey,
      amount,
      paid_at: paidAt,
      market_id: marketId,
      occurred_at: new Date(paidAt).toISOString(),
      note: dto?.note ?? null,
    };

    try {
      const saved = await this.partnerWebhookOutboxRepo.save(
        this.partnerWebhookOutboxRepo.create({
          partner_id: String(ref.partner_id),
          // Buyurtma darajasida emas — sentinel. Dedup `new_status` orqali.
          order_id: '0',
          external_order_id: '',
          event_type: 'settlement.payment',
          new_status: paymentKey,
          payload,
          status: 'pending',
          attempts: 0,
          max_attempts: 4,
        }),
      );
      void this.processPendingPartnerWebhooks(1).catch(() => undefined);
      return successRes({ outbox_id: saved.id }, 201, 'settlement enqueued');
    } catch (error) {
      // DEDUP: ayni to'lov (partner_id, '0', payment_key) uchun uchuvchi qator
      // bor — takroriy emit, qayta navbatga qo'ymaymiz.
      if (this.isUniqueViolation(error)) {
        return successRes({ skipped: 'duplicate' }, 200, 'dedup');
      }
      throw new RpcException(
        errorRes('Settlement webhook navbatga qo‘yib bo‘lmadi', 500),
      );
    }
  }

  /**
   * Pending (va muddati kelgan) hamkor webhook qatorlarini yuboradi. Har qatorni
   * atomik ravishda `processing`ga claim qiladi (ikki worker bir rowni ikki marta
   * yubormasin), keyin HMAC POST qiladi. Scheduler tick'idan va enqueue'dan
   * chaqiriladi.
   */
  async processPendingPartnerWebhooks(
    limit = 20,
  ): Promise<{ processed: number; delivered: number; failed: number }> {
    const now = new Date();

    // REAPER (sY4BsVGH): claim (`pending`→`processing`) bilan HTTP natijasi
    // orasida jarayon KRASH bo'lsa, qator abadiy `processing`da qolardi
    // (scheduler faqat `pending`ni tanlaydi) va qisman unique indeks o'sha
    // (partner, order, status) juftligini ABADIY bloklardi. Eskirgan claim'larni
    // `pending`ga qaytaramiz — quyidagi `find` ularni AYNI tick'da qayta oladi.
    await this.reapStalePartnerWebhooks(now);

    const rows = await this.partnerWebhookOutboxRepo.find({
      where: [
        { status: 'pending', next_retry_at: IsNull(), isDeleted: false },
        {
          status: 'pending',
          next_retry_at: LessThanOrEqual(now),
          isDeleted: false,
        },
      ],
      order: { createdAt: 'ASC' },
      take: Math.max(1, Math.min(500, limit)),
    });

    let delivered = 0;
    let failed = 0;
    for (const row of rows) {
      const ok = await this.deliverPartnerWebhookRow(row);
      if (ok) delivered += 1;
      else failed += 1;
    }
    return { processed: rows.length, delivered, failed };
  }

  /**
   * Krashda `processing`da qotib qolgan outbox qatorlarini `pending`ga
   * qaytaradi (sY4BsVGH). Ikki holatni qamrab oladi:
   *   1) `processing_started_at` yozilgan, lekin timeout'dan oshgan — claim'dan
   *      keyin jarayon o'lgan;
   *   2) LEGACY: `processing` lekin `processing_started_at` YO'Q (shu
   *      migratsiyadan oldin qotib qolgan). Yangi kod vaqtni claim bilan ATOMIK
   *      yozadi, demak vaqtsiz `processing` = eski qator; `createdAt` darvozasi
   *      yangi qatorni xato tiklamaslikni kafolatlaydi.
   *
   * `attempts` O'ZGARTIRILMAYDI (claim'da allaqachon oshirilgan): doimiy krash
   * qiladigan "zaharli" qator max_attempts'dan o'tib `permanently_failed`ga
   * tushadi — cheksiz reap-sikliga tushmaydi.
   */
  private async reapStalePartnerWebhooks(now: Date): Promise<number> {
    const staleBefore = new Date(now.getTime() - this.getProcessingStaleMs());
    const reapedTimed = await this.partnerWebhookOutboxRepo.update(
      {
        status: 'processing',
        processing_started_at: LessThanOrEqual(staleBefore),
        isDeleted: false,
      },
      { status: 'pending', next_retry_at: null },
    );
    const reapedLegacy = await this.partnerWebhookOutboxRepo.update(
      {
        status: 'processing',
        processing_started_at: IsNull(),
        createdAt: LessThanOrEqual(staleBefore),
        isDeleted: false,
      },
      { status: 'pending', next_retry_at: null },
    );
    const total =
      Number(reapedTimed.affected ?? 0) + Number(reapedLegacy.affected ?? 0);
    if (total > 0) {
      this.logger.warn(
        `partner webhook reaper: ${total} ta qotib qolgan 'processing' qator ` +
          `'pending'ga qaytarildi (krash-tiklash).`,
      );
    }
    return total;
  }

  /**
   * `processing` claim shu muddatdan uzoq tursa — jarayon krash deb
   * hisoblanadi. Yetkazish POST'i soniyalar ichida tugaydi (statement_timeout
   * 30s), shuning uchun DAQIQALAB davom etgan claim = o'lgan jarayon. Env bilan
   * sozlanadi (`PARTNER_WEBHOOK_PROCESSING_STALE_MS`), sukut 5 daqiqa.
   */
  private getProcessingStaleMs(): number {
    const raw = Number(process.env.PARTNER_WEBHOOK_PROCESSING_STALE_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 5 * 60_000;
  }

  /**
   * Webhook sekreti rotatsiya oynasi hali OCHIQmi? (Q82QPgih). Eski sekret
   * (`webhook_secret_previous`) FAQAT shu oyna ichida qabul qilinadi; aks holda
   * sizib chiqqan eski sekret abadiy amal qilardi. `webhook_secret_previous_at`
   * YO'Q bo'lsa (rotatsiya emas yoki legacy tozalangan) oyna YOPIQ hisoblanadi.
   */
  private isWebhookPreviousSecretWithinWindow(
    integration: ExternalIntegration,
  ): boolean {
    if (!integration.webhook_secret_previous) return false;
    const at = integration.webhook_secret_previous_at;
    if (!at) return false;
    const windowMs = this.getWebhookSecretRotationWindowMs();
    return Date.now() - new Date(at).getTime() <= windowMs;
  }

  /**
   * Eski webhook sekreti amal qiladigan oyna uzunligi (ms). Tashqi tizim
   * sekretni bir zumda almashtira olmaydi — qisqa oyna beriladi, so'ng eski
   * sekret rad etiladi. Env: `WEBHOOK_SECRET_ROTATION_WINDOW_MS`, sukut 24 soat.
   */
  private getWebhookSecretRotationWindowMs(): number {
    const raw = Number(process.env.WEBHOOK_SECRET_ROTATION_WINDOW_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 24 * 60 * 60 * 1000;
  }

  /**
   * Noma'lum-slug webhook'lari uchun audit log THROTTLE'i (3nZ3dsgR). Xotirada,
   * instance darajasida. `Object.create` bilan qurilgan testlarda konstruktor
   * ishlamagani uchun Map LAZY yaratiladi (`??=`).
   */
  private unknownSlugLogAt?: Map<string, number>;
  private shouldLogUnknownSlug(slug: string): boolean {
    const now = Date.now();
    const windowMs = this.getUnknownSlugLogWindowMs();
    const map = (this.unknownSlugLogAt ??= new Map<string, number>());
    const key = slug || '(empty)';
    const last = map.get(key) ?? 0;
    if (now - last < windowMs) return false;
    // ⚠️ Map CHEKSIZ o'smasin — har xil soxta slug bilan hujum bo'lsa, xotira
    // o'zi yangi vektor bo'lardi. Chegaradan oshsa tozalaymiz.
    if (map.size > 5000) map.clear();
    map.set(key, now);
    return true;
  }
  private getUnknownSlugLogWindowMs(): number {
    const raw = Number(process.env.WEBHOOK_UNKNOWN_SLUG_LOG_WINDOW_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
  }

  /**
   * Davriy RETENTION (3nZ3dsgR): eski `provider_webhook_logs` ni tozalaydi.
   * (i6Nyedea) `activity_logs` endi bu yerda emas — umumiy siyosat cron'i
   * (`ActivityLogRetentionScheduler`, sukut DRY-RUN); `activityLogs` har
   * doim 0 (javob shakli saqlangan).
   *
   * Scheduler tick'idan (har 30s) chaqiriladi, lekin O'ZI gate qiladi: DELETE
   * sukut bo'yicha soatiga ~1 marta bajariladi. Barcha xato YUTILADI — retention
   * tick'ni yiqitmasligi kerak.
   */
  private lastRetentionPruneAt?: number;
  async maybePruneWebhookRetention(): Promise<{
    skipped?: boolean;
    webhookLogs?: number;
    activityLogs?: number;
  }> {
    const now = Date.now();
    const last = this.lastRetentionPruneAt ?? 0;
    if (now - last < this.getRetentionPruneIntervalMs()) {
      return { skipped: true };
    }
    this.lastRetentionPruneAt = now;

    let webhookLogs = 0;
    try {
      const cutoff = new Date(now - this.getProviderWebhookLogRetentionMs());
      const r = await this.webhookLogRepo.delete({
        createdAt: LessThanOrEqual(cutoff),
      });
      webhookLogs = r.affected ?? 0;
    } catch (e) {
      this.logger.warn(
        `provider_webhook_logs retention xato: ${(e as Error).message}`,
      );
    }

    // i6Nyedea — `activity_logs` bu yerda ENDI o'chirilmaydi. Avval har soatda
    // integratsiya jurnalining 90 kundan eski BARCHA qatorlari (moliyaviy
    // `external_sync`/webhook dalillari ham) o'chirilardi. Endi — umumiy
    // fe'l-sinfi siyosati (`ActivityLogRetentionScheduler`, har servisda
    // kunlik cron) va u ham `ACTIVITY_LOG_PRUNE_ENABLED=true` bo'lmaguncha
    // faqat DRY-RUN. `ACTIVITY_LOG_RETENTION_MS` env'i e'tiborsiz.
    const activityLogs = 0;

    if (webhookLogs) {
      this.logger.log(
        `retention: provider_webhook_logs=${webhookLogs}, activity_logs=${activityLogs} o'chirildi`,
      );
    }
    return { webhookLogs, activityLogs };
  }
  private getRetentionPruneIntervalMs(): number {
    const raw = Number(process.env.WEBHOOK_RETENTION_PRUNE_INTERVAL_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 60 * 60 * 1000; // 1 soat
  }
  private getProviderWebhookLogRetentionMs(): number {
    const raw = Number(process.env.PROVIDER_WEBHOOK_LOG_RETENTION_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 30 * 24 * 60 * 60 * 1000; // 30 kun (replay/debug oynasi)
  }

  /**
   * Bitta outbox qatorini yetkazadi. Atomik claim (`pending`→`processing`) →
   * HMAC POST → muvaffaqiyat: `completed`+`delivered_at`; xato: attempts<max bo'lsa
   * `pending`+backoff (`getRetryDelayMs`), aks holda `permanently_failed`.
   */
  private async deliverPartnerWebhookRow(
    row: PartnerWebhookOutbox,
  ): Promise<boolean> {
    const attempts = Number(row.attempts ?? 0) + 1;
    // Atomik claim — faqat hali `pending` bo'lsa. affected=0 → boshqa worker oldi.
    const claim = await this.partnerWebhookOutboxRepo.update(
      { id: row.id, status: 'pending' },
      // `processing_started_at` claim bilan BIR update'da yoziladi (sY4BsVGH):
      // reaper shu vaqtga qarab krashda qotib qolgan qatorni aniqlaydi.
      { status: 'processing', attempts, processing_started_at: new Date() },
    );
    if (!claim.affected) return false;

    /**
     * Javob vaqtini O'LCHAYMIZ. Panelda "o'rtacha javob vaqti" ko'rsatiladi
     * va u sekinlashuvni erta aniqlashning yagona belgisi: hamkor hali 200
     * qaytarib turadi-yu, vaqt 200 ms dan 8 s ga o'sgan bo'lsa — keyingi
     * qadam timeout va yo'qolgan hodisa.
     */
    const startedAt = Date.now();

    try {
      const result = await this.dispatchPartnerWebhook(row, attempts);
      await this.partnerWebhookOutboxRepo.update(
        { id: row.id },
        {
          status: 'completed',
          delivered_at: new Date(),
          last_error: null,
          last_response: result,
          next_retry_at: null,
          processing_started_at: null,
          duration_ms: Date.now() - startedAt,
        },
      );
      return true;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'partner webhook dispatch failed';

      if (error instanceof PartnerWebhookNotConfiguredError) {
        /**
         * Urinish QAYTARILADI: yuborishga harakat ham qilinmadi, shuning
         * uchun bu hodisaning "urinishi" sifatida hisoblanmasligi kerak —
         * aks holda sozlash kechiksa qator `permanently_failed`ga tushib
         * ketardi.
         */
        await this.partnerWebhookOutboxRepo.update(
          { id: row.id },
          {
            status: 'awaiting_config',
            attempts: Number(row.attempts ?? 0),
            last_error: message,
            next_retry_at: null,
            processing_started_at: null,
          },
        );
        // Sabab XATODAN olinadi: sozlanmagani `webhook_url` ham,
        // `webhook_secret` ham bo'lishi mumkin — logda ular farq qilsin.
        this.logger.warn(
          `partner webhook ${row.id}: ${message} — ` +
            `kutish holatiga o'tdi (partner=${row.partner_id})`,
        );
        return false;
      }

      /**
       * Vaqt xato shoxida HAM yoziladi: sekin javob keyin timeout'ga
       * aylanadi va o'sha sekinlikni ko'rish kerak. Tarmoq xatosida
       * (javob umuman kelmagan) ham o'lchov foydali — u timeout chegarasiga
       * qanchalik yaqin kelganini ko'rsatadi.
       */
      const durationMs = Date.now() - startedAt;

      /**
       * DOIMIY xato (4xx yoki yaroqsiz `external_order_id`) — backoff
       * BERILMAYDI: ayni tana ayni javobni oladi. Qator darhol yopiladi,
       * lekin monitorda sababi bilan ko'rinadi va sabab tuzatilgach qo'lda
       * "retry" qilish mumkin.
       */
      if (error instanceof PartnerWebhookPermanentError) {
        await this.partnerWebhookOutboxRepo.update(
          { id: row.id },
          {
            status: 'permanently_failed',
            last_error: message,
            next_retry_at: null,
            processing_started_at: null,
            duration_ms: durationMs,
          },
        );
        this.logger.error(
          `partner webhook ${row.id}: DOIMIY xato — qayta urinilmaydi ` +
            `(partner=${row.partner_id}): ${message}`,
        );
        await this.notifyAdminsAboutPartnerWebhookFailure(
          row,
          message,
          attempts,
        );
        return false;
      }

      if (attempts < Number(row.max_attempts ?? 4)) {
        await this.partnerWebhookOutboxRepo.update(
          { id: row.id },
          {
            status: 'pending',
            last_error: message,
            next_retry_at: new Date(
              Date.now() + this.getRetryDelayMs(attempts),
            ),
            processing_started_at: null,
            duration_ms: durationMs,
          },
        );
      } else {
        await this.partnerWebhookOutboxRepo.update(
          { id: row.id },
          {
            status: 'permanently_failed',
            last_error: message,
            next_retry_at: null,
            processing_started_at: null,
            duration_ms: durationMs,
          },
        );
        await this.notifyAdminsAboutPartnerWebhookFailure(
          row,
          message,
          attempts,
        );
      }
      return false;
    }
  }

  /**
   * Hamkorning `webhook_url`'iga HMAC-imzoli (`X-Elchi-Signature`) POST. SSRF
   * guard + imzo `computeHmacSignature(body, decrypt(webhook_secret))`. 2xx emas
   * bo'lsa xato tashlaydi (chaqiruvchi retry qiladi).
   */
  private async dispatchPartnerWebhook(
    row: PartnerWebhookOutbox,
    /**
     * Nechanchi urinish (1 dan boshlanadi). Sandbox nusxasi FAQAT
     * birinchisida yuboriladi — pastdagi izohga qarang.
     */
    attempt = 1,
  ): Promise<Record<string, any>> {
    /**
     * ⚠️ IKKINCHI DARVOZA. Shakl `enqueuePartnerWebhook`da ham tekshiriladi,
     * lekin qator bu yerga BOSHQA yo'l bilan ham keladi: admin monitoridagi
     * "retry" eski qatorni qayta navbatga qo'yadi. Tekshiruvsiz o'sha tugma
     * yaroqsiz id'ni yana yuborib, yana 500 olardi.
     *
     * Sandbox nusxasi ham yuborilmaydi (shu satr `fetch`largacha turadi):
     * buzuq hodisaning nusxasi sinov muhitini ham chalg'itadi.
     */
    /**
     * ⚠️ `settlement.payment` ISTISNO. Bu hodisa MARKET darajasida —
     * buyurtmaga bog'liq EMAS, shuning uchun `external_order_id` ATAYLAB
     * bo'sh. external_order_id tekshiruvini qo'llasak, u DOIM yaroqsiz deb
     * `permanently_failed` bo'lardi va hamkorga HECH QACHON yetmasdi
     * (settlement.payment emiti). Shu bois faqat buyurtma-hodisalari uchun
     * tekshiramiz.
     */
    const idRejection =
      row.event_type === 'settlement.payment'
        ? null
        : externalOrderIdRejection(
            String(
              row.payload?.external_order_id ?? row.external_order_id ?? '',
            ),
          );
    if (idRejection) {
      throw new PartnerWebhookPermanentError(
        `external_order_id yaroqsiz: ${idRejection} — qayta urinish foyda bermaydi`,
      );
    }

    const partner = await this.partnerRepo.findOne({
      where: { id: String(row.partner_id), isDeleted: false },
    });
    /**
     * SANDBOX NUSXASI — ASOSIY YO'LDAN MUSTAQIL.
     *
     * ⚠️ NEGA BU YERDA, YETKAZISHDAN OLDIN (UI/UX auditi). Ilgari chaqiruv
     * asosiy `fetch` dan KEYIN va `!webhook_url` tekshiruvidan keyin
     * turardi. Ikki oqibati bor edi:
     *
     *  1. Prodakshn webhooki hali SOZLANMAGAN bo'lsa metod yuqorida
     *     `PartnerWebhookNotConfiguredError` tashlab chiqib ketardi — ya'ni
     *     sinov muhitiga HECH NARSA yetmasdi. "Avval sandbox'da sinab
     *     ko'rish" — integratsiyaning eng birinchi qadami — imkonsiz edi.
     *  2. Prodakshn manzili yiqilsa (tarmoq xatosi) `fetch` otib yuborardi
     *     va nusxa ham ketmasdi.
     *
     * ⚠️ INVARIANT BUZILMAYDI: `void` + metod ichidagi `try/catch` —
     * sandbox xatosi hech qachon asosiy hodisaga ta'sir qilmaydi.
     *
     * ⚠️ FAQAT BIRINCHI URINISHDA. Ilgari nusxa har urinishda ketardi:
     * hamkor 500 qaytarsa sinov muhiti AYNI hodisaning 4 nusxasini olardi
     * va u yerda bitta buyurtma to'rt marta ishlangandek ko'rinib,
     * sinovning O'ZI yolg'on natija berardi.
     */
    if (partner && attempt <= 1) {
      void this.mirrorToSandbox(partner, row);
    }

    if (!partner?.webhook_url) {
      /**
       * ⚠️ ILGARI bu yerda `{ skipped: 'no webhook_url' }` qaytarilardi va
       * chaqiruvchi qatorni `completed` deb yopardi — ya'ni sozlama yo'qligi
       * jimgina "muvaffaqiyat" bo'lib, hodisa BUTUNLAY yo'qolardi. Keyinroq
       * `webhook_url` qo'yilganda ham hech narsa yetkazilmasdi.
       *
       * Endi signal tashlanadi: qator `awaiting_config`da kutadi.
       */
      throw new PartnerWebhookNotConfiguredError();
    }
    await this.assertOutboundUrlSafe(partner.webhook_url);

    const rawBody = JSON.stringify(row.payload ?? {});
    /**
     * ⚠️ BO'SH KALIT BILAN IMZOLANMAYDI. Ilgari shu yerda `?? ''` turardi:
     * sekret yo'q bo'lsa ham imzo hisoblanib yuborilardi va qabul qiluvchi
     * 401 qaytarardi — Elchi buni oddiy tarmoq xatosi deb qayta urinardi.
     */
    const secret = this.resolvePartnerWebhookSecret(partner.webhook_secret);
    if (!secret) {
      throw new PartnerWebhookSecretMissingError();
    }
    const signature = computeHmacSignature(rawBody, secret, 'sha256', 'hex');

    const res = await this.outboundFetch(partner.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Elchi-Signature': signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      /**
       * Javob tanasi (qisqartirilgan) xabarga QO'SHILADI. "HTTP 400" o'zi
       * hech narsa aytmaydi; qabul qiluvchining "invalid input syntax for
       * type uuid" degan javobi esa sababni bir qarashda ko'rsatadi.
       */
      const snippet = await this.readResponseSnippet(res);
      const detail =
        `partner webhook HTTP ${res.status}` + (snippet ? `: ${snippet}` : '');

      /**
       * 4xx — SO'ROV noto'g'ri, kutish uni to'g'rilamaydi → doimiy xato.
       * 5xx va tarmoq xatolari esa vaqtinchalik: ular eski yo'l bilan
       * backoff orqali qayta uriladi.
       */
      if (
        res.status >= 400 &&
        res.status < 500 &&
        !RETRYABLE_4XX.has(res.status)
      ) {
        throw new PartnerWebhookPermanentError(detail);
      }
      throw new Error(detail);
    }
    return { http_status: res.status };
  }

  /**
   * Xato javobining tanasini diagnostika uchun qisqartirib o'qiydi.
   *
   * Hech qachon otmaydi: tana o'qilmasligi (stream yopilgan, matn emas)
   * asosiy xato xabarini yo'qotishga sabab bo'lmasligi kerak.
   */
  private async readResponseSnippet(res: Response): Promise<string> {
    try {
      const text = await res.text();
      return String(text ?? '')
        .trim()
        .slice(0, 300);
    } catch {
      return '';
    }
  }

  /**
   * Hodisa nusxasini hamkorning SANDBOX manziliga yuboradi.
   *
   * Prodakshnda `webhook_url` haqiqiy qabul qiluvchiga qaratilgan va unga
   * tegib bo'lmaydi. Integratsiyani tekshirish uchun esa haqiqiy hodisalar
   * oqimini ko'rish kerak — sinov buyurtmasi yaratmasdan. Shu bois nusxa.
   *
   * ⚠️ HECH QACHON XATO TASHLAMAYDI va hech narsani qayta urinmaydi.
   * Outbox qatoriga ham tegmaydi: sandbox holati asosiy hodisaning holati
   * EMAS.
   */
  private async mirrorToSandbox(
    partner: Partner,
    row: PartnerWebhookOutbox,
  ): Promise<void> {
    /**
     * ⚠️ ANIQ KALIT. Ilgari yagona shart manzilning bo'sh emasligi edi —
     * ya'ni sinovni to'xtatish uchun manzilni O'CHIRIB TASHLASH kerak
     * bo'lardi. Endi kalit alohida: manzil saqlanib qoladi, oqim esa
     * to'xtaydi.
     */
    if (!partner.sandbox_enabled) return;

    const target = String(partner.sandbox_webhook_url ?? '').trim();
    if (!target) {
      this.logger.warn(
        `sandbox yoqilgan, lekin manzil yo'q (partner=${partner.id}) — ` +
          'nusxa yuborilmadi',
      );
      return;
    }

    /**
     * ⚠️ PRODAKSHN SEKRETI SINOV MUHITIGA CHIQMAYDI.
     *
     * Ilgari sandbox sekreti bo'sh bo'lsa ASOSIY sekret ishlatilardi va
     * kod izohi buni "qulaylik" deb tushuntirardi. Amalda bu prodakshn
     * imzo kalitini dev hostga yuborish edi: sinov muhitlari odatda
     * kamroq himoyalangan (umumiy log, ochiq tunnel, uchinchi tomon
     * xizmati) va kalit oqib ketsa, u bilan HAQIQIY webhook imzolash
     * mumkin bo'lardi.
     *
     * Endi sandbox o'z sekretiga ega bo'lishi SHART.
     */
    const sandboxSecret = this.decryptCredential(
      partner.sandbox_webhook_secret,
    );
    if (!sandboxSecret) {
      this.logger.warn(
        `sandbox yoqilgan, lekin O'Z sekreti yo'q (partner=${partner.id}) — ` +
          'nusxa yuborilmadi. Prodakshn sekreti sinov muhitiga yuborilmaydi.',
      );
      return;
    }

    try {
      await this.assertOutboundUrlSafe(target);

      /**
       * `sandbox: true` — qabul qiluvchi buni haqiqiy hodisadan ajratishi
       * uchun. Busiz sinov muhiti va prodakshn bir xil yukni ko'rib,
       * loglarda ularni farqlash imkonsiz bo'lardi.
       */
      const body = JSON.stringify({ ...(row.payload ?? {}), sandbox: true });

      const signature = computeHmacSignature(
        body,
        sandboxSecret,
        'sha256',
        'hex',
      );

      const res = await this.outboundFetch(target, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Elchi-Signature': signature,
          // Sinov muhiti so'rovni sarlavha bo'yicha ham ajrata olsin.
          'X-Elchi-Sandbox': '1',
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        this.logger.warn(
          `sandbox webhook ${row.id}: HTTP ${res.status} (e'tiborsiz)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `sandbox webhook ${row.id} yuborilmadi (e'tiborsiz): ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * SINOV WEBHOOKI — hamkor manzilini haqiqiy buyurtmaga TEGMASDAN tekshiradi.
   *
   * NEGA KERAK. Webhook zanjiri uch narsaga bog'liq: manzil yetib boradimi,
   * imzo mos keladimi, qabul qiluvchi 2xx qaytaradimi. Ilgari bularni bilish
   * uchun HAQIQIY sotuvni kutish kerak edi — ya'ni prodakshnda sozlamani
   * "ko'r-ko'rona" qo'yib, birinchi real buyurtmada natijani ko'rish.
   * Xato bo'lsa esa o'sha buyurtmaning hodisasi yo'qolardi.
   *
   * Bu metod SINXRON ishlaydi va to'liq diagnostika qaytaradi: HTTP kodi,
   * javob tanasi (qisqartirilgan), kechikish, yuborilgan imzo. Outbox'ga
   * QATOR YOZILMAYDI — bu tekshiruv, hodisa emas.
   *
   * `url` berilsa hamkorda saqlanganidan ustun turadi: yangi manzilni
   * SAQLASHDAN OLDIN sinab ko'rish mumkin.
   */
  async testPartnerWebhook(
    id: string,
    dto?: { url?: string | null; target?: string | null },
    requester?: { id?: string; roles?: string[] } | null,
  ) {
    const partner = await this.partnerRepo.findOne({
      where: { id: String(id), isDeleted: false },
    });
    if (!partner) {
      this.notFound('Partner topilmadi');
    }

    /**
     * QAYSI MANZIL VA QAYSI SEKRET (jeU3eztP). Ilgari sinov FAQAT asosiy
     * `webhook_url` ga qarardi: sandbox yoqilib, manzili to'ldirilgan bo'lsa
     * ham "manzil yo'q" derdi; `url` berilganda esa doim asosiy sekret bilan
     * imzolardi — sandbox qabul qiluvchi 401 qaytarib, sinov "yiqildi"
     * bo'lib ko'rinardi. Endi:
     *   - `target: 'sandbox' | 'main'` — aniq tanlov;
     *   - berilmasa: sandbox yoqiq va manzili bor → sandbox, aks holda asosiy;
     *   - `url` saqlangan sandbox manziliga teng bo'lsa — sandbox sekreti;
     *   - sandbox HECH QACHON asosiy sekretga qaytmaydi (prodakshn kaliti
     *     sinov muhitiga chiqmaydi — dispatchSandboxCopy bilan bir xil).
     * Javobda `target` va `secret_used` aniq ko'rsatiladi.
     */
    const override = String(dto?.url ?? '').trim();
    const mainUrl = String(partner.webhook_url ?? '').trim();
    const sandboxUrl = String(partner.sandbox_webhook_url ?? '').trim();
    const requestedTarget = String(dto?.target ?? '')
      .trim()
      .toLowerCase();
    if (requestedTarget && !['main', 'sandbox'].includes(requestedTarget)) {
      this.badRequest("`target` faqat 'main' yoki 'sandbox' bo'lishi mumkin");
    }
    const useSandbox =
      requestedTarget === 'sandbox' ||
      (!requestedTarget &&
        (override
          ? Boolean(sandboxUrl) && override === sandboxUrl
          : Boolean(partner.sandbox_enabled) && Boolean(sandboxUrl)));
    const savedUrl = useSandbox ? sandboxUrl : mainUrl;
    const target = override || savedUrl;
    if (!target) {
      if (useSandbox) {
        this.badRequest(
          "Sinov uchun manzil yo'q — sandbox tanlangan, lekin " +
            "`sandbox_webhook_url` bo'sh. `url` bering yoki sandbox manzilini sozlang",
        );
      }
      this.badRequest(
        "Sinov uchun manzil yo'q — hamkorda `webhook_url` ham, " +
          (partner.sandbox_enabled
            ? "`sandbox_webhook_url` ham bo'sh (sandbox yoqilgan, lekin manzili yo'q)"
            : "`sandbox_webhook_url` ham bo'sh (sandbox o'chiq)") +
          '. `url` bering yoki manzillardan birini sozlang',
      );
    }
    // Haqiqiy yuborish bilan AYNI guard — sinov prodakshndan yumshoqroq
    // bo'lmasligi kerak, aks holda "sinov o'tdi, real yiqildi" bo'lardi.
    await this.assertOutboundUrlSafe(target);

    /**
     * ⚠️ HAQIQIY YUBORISH BILAN AYNI QOIDA: sekret yo'q bo'lsa BO'SH kalit
     * bilan imzolanmaydi. Aks holda sinov "HTTP 401" ko'rsatib, operator
     * sababni qabul qiluvchi tomondan izlardi — holbuki nuqson Elchida.
     */
    const secretUsed: 'main' | 'sandbox' = useSandbox ? 'sandbox' : 'main';
    const secret = useSandbox
      ? this.decryptCredential(partner.sandbox_webhook_secret)
      : this.resolvePartnerWebhookSecret(partner.webhook_secret);
    if (!secret) {
      this.badRequest(
        useSandbox
          ? "Hamkorda `sandbox_webhook_secret` yo'q — sandbox o'z sekreti bilan " +
              'imzolanadi (prodakshn sekreti sinov muhitiga yuborilmaydi); avval uni sozlang.'
          : "Hamkorda `webhook_secret` yo'q — imzo qo'yib bo'lmaydi. Bo'sh " +
              'kalit bilan imzolangan so‘rovni qabul qiluvchi 401 qaytaradi; ' +
              'avval sekretni sozlang.',
      );
    }

    /**
     * Sinov yuki haqiqiy hodisa SHAKLIDA, lekin `event` boshqa
     * (`webhook.test`) va `test: true` bayrog'i bor — qabul qiluvchi buni
     * buyurtma sifatida ishlab yubormasligi kerak.
     */
    const payload = {
      event: 'webhook.test',
      event_id: randomUUID(),
      test: true,
      partner_id: String(partner.id),
      message: "Elchi sinov webhooki — buyurtmaga ta'sir qilmaydi",
      occurred_at: new Date().toISOString(),
    };
    const rawBody = JSON.stringify(payload);
    const signature = computeHmacSignature(rawBody, secret, 'sha256', 'hex');

    const startedAt = Date.now();
    let httpStatus: number | null = null;
    let responseBody = '';
    let error: string | null = null;

    try {
      const res = await this.outboundFetch(target, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Elchi-Signature': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(15000),
      });
      httpStatus = res.status;
      // Javob tanasi diagnostika uchun MUHIM: qabul qiluvchi 200 qaytarib
      // ham "imzo yaroqsiz" deyishi mumkin.
      responseBody = (await res.text().catch(() => '')).slice(0, 1000);
    } catch (e) {
      error = e instanceof Error ? e.message : 'so‘rov bajarilmadi';
    }

    const durationMs = Date.now() - startedAt;
    const ok = httpStatus != null && httpStatus >= 200 && httpStatus < 300;

    await this.activityLog.log({
      entity_type: 'Partner',
      entity_id: String(partner.id),
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: {
        webhook_test: true,
        url: target,
        target: useSandbox ? 'sandbox' : 'main',
        secret_used: secretUsed,
        ok,
        http_status: httpStatus,
        duration_ms: durationMs,
        note: ok
          ? 'Sinov webhooki muvaffaqiyatli yetdi'
          : 'Sinov webhooki yetmadi',
      },
      ...this.auditActor(requester),
    });

    return successRes(
      {
        ok,
        url: target,
        target: useSandbox ? 'sandbox' : 'main',
        // Qaysi kalit bilan imzolangani — qabul qiluvchi 401 qaytarsa
        // sabab darhol ko'rinsin (jeU3eztP).
        secret_used: secretUsed,
        used_saved_url: !override,
        http_status: httpStatus,
        duration_ms: durationMs,
        response_body: responseBody || null,
        error,
        // Imzo qaytariladi: qabul qiluvchi tomonda solishtirib, sekret
        // mos kelmasligini aniqlash uchun.
        signature_sent: signature,
        secret_configured: !!secret,
        event_id: payload.event_id,
      },
      200,
      ok ? 'webhook test ok' : 'webhook test failed',
    );
  }

  /**
   * INTEGRATSIYA METRIKASI — panel uchun jonli raqamlar.
   *
   * NEGA KERAK. Integratsiya paneli ilgari faqat checklist ko'rsatardi:
   * "sozlangan / sozlanmagan". Lekin operatorning haqiqiy savoli boshqa —
   * "ISHLAYAPTIMI?". Sozlama to'g'ri bo'lib, hodisalar yetmayotgan bo'lishi
   * mumkin (hamkor 500 qaytaradi, sekret almashtirilgan, manzil o'zgargan).
   * Busiz muammo faqat hamkor telefon qilganda ma'lum bo'lardi.
   *
   * IKKI MANBA, chunki yo'nalish boshqa:
   *   inbound (`partner`)     — `partner_webhook_outbox`: BIZ yuborgan
   *                             hodisalar, ularning holati va javob vaqti
   *   outbound (`integration`)— `sync_queue`: BIZ yuborgan holat hodisalari
   *                             (har hodisa bir marta, urinishlar emas)
   *
   * ⚠️ SO'ROVLAR AGREGAT, qator-qator emas. Har ulanish uchun alohida
   * `find()` qilib mijozda hisoblash 6 ulanishda ham 6 so'rov demak, va
   * jadval o'sgach bu sekinlashadi. Bu yerda har manba bitta `GROUP BY`
   * bilan bir martada olinadi (so'rovlar soni ulanish soniga bog'liq emas).
   *
   * 6qfzLBcR — «Umumiy holat» bloklari (har ulanishda):
   *   `shipments` {total, delivered, failed, mismatch} — OYNA ichida;
   *   `webhooks`  {success, failed, invalid_signature} — OYNA ichida;
   *   `cod`       {dispatched, collected, remitted, debt} — BUTUN VAQT.
   * O'lchanmagan qiymat `null` (0 EMAS), blok umuman tegishli bo'lmasa —
   * blokning o'zi `null`. Qoidalar `loadConnectionBlocks` izohida.
   */
  async integrationMetrics(hours = 24) {
    const windowHours = Math.max(1, Math.min(168, Number(hours) || 24));
    const since = new Date(Date.now() - windowHours * 3600_000);

    /**
     * `COUNT(*) FILTER (WHERE ...)` — PostgreSQL'ning shartli agregati.
     * `CASE WHEN` bilan yozsa ham bo'lardi, lekin `FILTER` o'qilishi
     * ancha aniq va rejalashtiruvchi uni bir xil bajaradi.
     *
     * `queued` 24 SOAT OYNASIDAN TASHQARI hisoblanadi: navbatda turgan
     * hodisa eski bo'lishi mumkin (`awaiting_config` haftalar yotishi
     * mumkin) va uni oynadan chiqarib tashlash "navbat bo'sh" degan
     * yolg'on natija berardi.
     */
    const partnerRows = await this.partnerWebhookOutboxRepo
      .createQueryBuilder('w')
      .select('w.partner_id', 'id')
      .addSelect('COUNT(*) FILTER (WHERE w."createdAt" >= :since)', 'events')
      .addSelect(
        `COUNT(*) FILTER (WHERE w."createdAt" >= :since AND w.status = 'completed')`,
        'delivered',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE w."createdAt" >= :since AND w.status = 'permanently_failed')`,
        'failed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE w.status IN ('pending','processing','awaiting_config'))`,
        'queued',
      )
      .addSelect(
        'AVG(w.duration_ms) FILTER (WHERE w."createdAt" >= :since AND w.duration_ms IS NOT NULL)',
        'avg_ms',
      )
      .addSelect('MAX(w."createdAt")', 'last_at')
      .where('w.is_deleted = false')
      .setParameter('since', since)
      .groupBy('w.partner_id')
      .getRawMany<{
        id: string;
        events: string;
        delivered: string;
        failed: string;
        queued: string;
        avg_ms: string | null;
        last_at: Date | null;
      }>();

    /**
     * OUTBOUND HODISA = `sync_queue` QATORI, URINISH EMAS (2026-12-03).
     *
     * Ilgari hodisalar `sync_history` dan sanalardi — u yerda HAR URINISH
     * alohida qator (bitta hodisa 4 tagacha). Natija:
     *   - bitta yiqilgan hodisa panelda 4 ta "yetkazilmadi" bo'lib chiqardi;
     *   - DNS uzilishida yiqilib, keyingi urinishda YETGAN hodisa ham
     *     "yetkazilmadi" sanalardi (Lidershop: 724/724 yetgan, panel
     *     "1 tasi yetmadi, 99,2%" ko'rsatgan).
     * Endi hamkor (outbox) bilan bir xil qoida: har hodisa bir marta, YAKUNIY
     * holati bo'yicha. Yiqilgan = qayta urinish tugagan (`permanently_failed`)
     * yoki umuman urinib bo'lmagan (`failed`: endpoint / ulanish yo'q).
     * Hali qayta urinilayotgani — navbatda. Urinishlar jurnali (`sync_history`)
     * o'zgarmaydi — u ulanish sahifasidagi Jurnal uchun.
     */
    const integrationRows = await this.syncQueueRepo
      .createQueryBuilder('q')
      .select('q.integration_id', 'id')
      // `superseded` — yangisi bilan almashgan, alohida hodisa emas.
      .addSelect(
        `COUNT(*) FILTER (WHERE q."createdAt" >= :since AND q.status <> 'superseded')`,
        'events',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE q."createdAt" >= :since AND q.status IN ('completed','success'))`,
        'delivered',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE q."createdAt" >= :since AND q.status IN ('failed','permanently_failed'))`,
        'failed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE q.status IN ('pending','processing'))`,
        'queued',
      )
      .addSelect('MAX(q."createdAt")', 'last_at')
      .where('q.is_deleted = false')
      .setParameter('since', since)
      .groupBy('q.integration_id')
      .getRawMany<{
        id: string;
        events: string;
        delivered: string;
        failed: string;
        queued: string;
        last_at: Date | null;
      }>();

    const blocks = await this.loadConnectionBlocks(since);

    const n = (v: unknown) => Number(v ?? 0) || 0;

    /**
     * Muvaffaqiyat foizi — FAQAT yakunlangan hodisalar ustida
     * (`delivered + failed`). Navbatda turganini hisobga olsak, foiz
     * hodisalar ko'paygan sayin sun'iy tushib ketardi: "98% -> 62%" degan
     * o'zgarish operatorni bejiz qo'rqitardi.
     *
     * Yakunlangani BO'LMASA `null` — 0% deb ko'rsatish "hammasi yiqildi"
     * degan yolg'on xabar bo'lardi.
     */
    const rate = (delivered: number, failed: number): number | null => {
      const done = delivered + failed;
      return done > 0 ? Math.round((delivered / done) * 1000) / 10 : null;
    };

    /**
     * Ulanishlar ro'yxati — hodisa manbalari (outbox, sync tarixi, navbat)
     * VA yangi bloklar manbalari (posilka, webhook jurnali, COD daftari)
     * birlashmasi. Ilgari faqat hodisasi bor ulanish chiqardi: hodisasiz,
     * lekin posilkasi yoki COD qarzi bor ulanishda bloklar bo'sh qolardi.
     * Hech bir manbada qatori yo'q ulanish ro'yxatga kirmaydi (UI uni
     * "hodisa bo'lmagan" deb ko'rsatadi — avvalgidek).
     */
    const partnerById = new Map(partnerRows.map((r) => [String(r.id), r]));
    const partnerIds = new Set<string>([
      ...partnerById.keys(),
      ...blocks.partnerShipmentsById.keys(),
    ]);
    const historyById = new Map(integrationRows.map((r) => [String(r.id), r]));
    const integrationIds = new Set<string>([
      ...historyById.keys(),
      ...blocks.shipmentsById.keys(),
      ...blocks.webhooksById.keys(),
      ...blocks.receivablesById.keys(),
      ...blocks.remittancesById.keys(),
    ]);

    const connections = [
      ...[...partnerIds].map((id) => {
        const r = partnerById.get(id);
        const delivered = n(r?.delivered);
        const failed = n(r?.failed);
        return {
          kind: 'partner' as const,
          id,
          uid: `partner:${id}`,
          events: n(r?.events),
          delivered,
          failed,
          queued: n(r?.queued),
          success_rate: rate(delivered, failed),
          avg_ms: r?.avg_ms == null ? null : Math.round(Number(r.avg_ms)),
          last_event_at: r?.last_at ? new Date(r.last_at).toISOString() : null,
          ...blocks.partnerBlocks(id, { delivered, failed }),
        };
      }),
      ...[...integrationIds].map((id) => {
        const r = historyById.get(id);
        return {
          kind: 'integration' as const,
          id,
          uid: `integration:${id}`,
          events: n(r?.events),
          delivered: n(r?.delivered),
          failed: n(r?.failed),
          queued: n(r?.queued),
          success_rate: rate(n(r?.delivered), n(r?.failed)),
          /**
           * Outbound uchun javob vaqti O'LCHANMAYDI — `sync_history` da bunday
           * ustun yo'q. `null` qaytariladi va UI "—" ko'rsatadi. 0 yozish
           * "bir zumda javob berdi" degan yolg'on bo'lardi.
           */
          avg_ms: null as number | null,
          last_event_at: r?.last_at ? new Date(r.last_at).toISOString() : null,
          ...blocks.integrationBlocks(id),
        };
      }),
    ];

    const totals = connections.reduce(
      (acc, c) => ({
        events: acc.events + c.events,
        failed: acc.failed + c.failed,
        queued: acc.queued + c.queued,
      }),
      { events: 0, failed: 0, queued: 0 },
    );

    return successRes(
      { window_hours: windowHours, totals, connections },
      200,
      'integration metrics',
    );
  }

  /**
   * 6qfzLBcR — «UMUMIY HOLAT» BLOKLARI uchun agregatlar (integratsiya
   * metrikasi). Har manba BITTA `GROUP BY`; migratsiya yo'q — faqat mavjud
   * jadvallar.
   *
   * ⚠️ O'LCHANMAGAN = `null`, HECH QACHON 0. `0` "hammasi joyida / qarz
   * yo'q" degan yolg'on xabar bo'lardi. Qoidalar:
   *
   * POSILKALAR (`shipments`, OYNA ichida — yaratilgan YOKI holati o'zgargan):
   *   integratsiya — `provider_shipments` (Posilkalar tabi bilan AYNI
   *     filtrlar, `SHIPMENT_FILTER_SQL`); `mismatch` ulanishning kiruvchi
   *     status xaritasiga tayanadi — xarita bo'sh bo'lsa `null` (aks holda
   *     hamma qator nomuvofiq bo'lib ko'rinardi). To'lov / ko'zgu rolida
   *     posilka yo'q — blok `null` (qatori bo'lsa baribir sanaladi).
   *   hamkor — `partner_shipment_refs` faqat bog'lanish (status va summa
   *     buyurtmaning o'zida, boshqa sxemada): `total` sanaladi, `delivered`
   *     / `failed` / `mismatch` — `null`.
   *
   * KIRUVCHI WEBHOOKLAR (`webhooks`, OYNA ichida):
   *   integratsiya — `provider_webhook_logs` (Hodisalar tabi pillari bilan
   *     bir xil): `success` — qo'llanilgan (`processed`), `failed` — rad
   *     etilgan yoki qo'llashda yiqilgan (`rejected`, `failed`),
   *     `invalid_signature` — `signature_valid = false`.
   *   hamkor — webhookni BIZ yuboramiz, imzoni ular tekshiradi:
   *     `success` / `failed` — outbox yetkazishlari (yuqoridagi
   *     `delivered` / `failed`), `invalid_signature` — `null`.
   *
   * COD (`cod`, BUTUN VAQT — davr bilan kesilmaydi). Manba FAQAT
   * `provider_receivables` / `provider_remittances` (moliya va Hisob-kitob
   * tabi bilan bitta manba, alohida hisob yo'q):
   *   `collected` — tashuvchi yig'gan COD: qarz qatorlari (kutilayotgan +
   *     yopilgan; bekor qilingani kirmaydi);
   *   `remitted`  — tashuvchi bizga to'lagani: faol to'lovlar summasi;
   *   `debt`      — kutilayotgan qarz (`getProviderBalance.outstanding_amount`
   *     bilan AYNI so'rov);
   *   `dispatched` — HAR DOIM `null`: daftar qarzni faqat sotuvda ochadi,
   *     jo'natilgan COD unda yozilmaydi. Boshqa manbadan hisoblash ikki
   *     manba bo'lardi.
   *   COD faqat tashuvchi (`carrier`) ulanishida (yoki daftarda qatori
   *   bo'lsa); qolganida va hamkorda — `null`.
   */
  private async loadConnectionBlocks(since: Date) {
    const integrations = await this.integrationRepo.find({
      where: { isDeleted: false },
      select: { id: true, role: true, inbound_status_mapping: true },
    });
    const roleById = new Map<string, string>();
    const statusMaps: Record<string, Record<string, string>> = {};
    for (const row of integrations) {
      const id = String(row.id);
      roleById.set(id, String(row.role ?? ''));
      const map = normalizeInboundStatusMap(row.inbound_status_mapping);
      if (Object.keys(map).length > 0) statusMaps[id] = map;
    }

    const shipmentRows = await this.shipmentRepo
      .createQueryBuilder('s')
      .select('s.integration_id', 'id')
      .addSelect('COUNT(*)', 'total')
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_FILTER_SQL.delivered})`,
        'delivered',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_FILTER_SQL.failed})`,
        'failed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_MISMATCH_BY_INTEGRATION_SQL})`,
        'mismatch',
      )
      .where('s.is_deleted = false')
      .andWhere('(s."createdAt" >= :since OR s.status_changed_at >= :since)')
      .setParameters({
        since,
        delivered: [...SHIPMENT_DELIVERED_STATUSES],
        status_maps: JSON.stringify(statusMaps),
      })
      .groupBy('s.integration_id')
      .getRawMany<{
        id: string;
        total: string;
        delivered: string;
        failed: string;
        mismatch: string;
      }>();

    const partnerShipmentRows = await this.partnerShipmentRefRepo
      .createQueryBuilder('p')
      .select('p.partner_id', 'id')
      .addSelect('COUNT(*)', 'total')
      .where('p.is_deleted = false')
      .andWhere('p."createdAt" >= :since', { since })
      .groupBy('p.partner_id')
      .getRawMany<{ id: string; total: string }>();

    const webhookRows = await this.webhookLogRepo
      .createQueryBuilder('wl')
      .select('wl.integration_id', 'id')
      .addSelect(`COUNT(*) FILTER (WHERE wl.status = 'processed')`, 'success')
      .addSelect(
        `COUNT(*) FILTER (WHERE wl.status IN ('rejected','failed'))`,
        'failed',
      )
      .addSelect(
        'COUNT(*) FILTER (WHERE wl.signature_valid = false)',
        'invalid_signature',
      )
      .where('wl.integration_id IS NOT NULL')
      .andWhere('wl.is_deleted = false')
      .andWhere('wl."createdAt" >= :since', { since })
      .groupBy('wl.integration_id')
      .getRawMany<{
        id: string;
        success: string;
        failed: string;
        invalid_signature: string;
      }>();

    const receivableRows = await this.receivableRepo
      .createQueryBuilder('r')
      .select('r.integration_id', 'id')
      .addSelect(
        'COALESCE(SUM(r.amount) FILTER (WHERE r.status IN (:...collected)), 0)',
        'collected',
      )
      .addSelect(
        'COALESCE(SUM(r.amount) FILTER (WHERE r.status = :pending), 0)',
        'debt',
      )
      .where('r.is_deleted = false')
      .setParameters({
        collected: [ReceivableStatus.PENDING, ReceivableStatus.SETTLED],
        pending: ReceivableStatus.PENDING,
      })
      .groupBy('r.integration_id')
      .getRawMany<{ id: string; collected: string; debt: string }>();

    const remittanceRows = await this.remittanceRepo
      .createQueryBuilder('m')
      .select('m.integration_id', 'id')
      .addSelect('COALESCE(SUM(m.amount), 0)', 'remitted')
      .where('m.is_deleted = false')
      .andWhere('m.status = :active', { active: RemittanceStatus.ACTIVE })
      .groupBy('m.integration_id')
      .getRawMany<{ id: string; remitted: string }>();

    const byId = <T extends { id: string }>(rows: T[]) =>
      new Map(rows.map((row) => [String(row.id), row]));
    const shipmentsById = byId(shipmentRows);
    const partnerShipmentsById = byId(partnerShipmentRows);
    const webhooksById = byId(webhookRows);
    const receivablesById = byId(receivableRows);
    const remittancesById = byId(remittanceRows);

    const n = (v: unknown) => Number(v ?? 0) || 0;

    const integrationBlocks = (id: string) => {
      const role = roleById.get(id);
      const shipment = shipmentsById.get(id);
      const webhook = webhooksById.get(id);
      const receivable = receivablesById.get(id);
      const remittance = remittancesById.get(id);
      const hasShipmentsTab = role !== 'payment' && role !== 'mirror';
      const hasLedger = role === 'carrier' || !!receivable || !!remittance;
      return {
        shipments:
          hasShipmentsTab || shipment
            ? {
                total: n(shipment?.total),
                delivered: n(shipment?.delivered),
                failed: n(shipment?.failed),
                mismatch: statusMaps[id] ? n(shipment?.mismatch) : null,
              }
            : null,
        webhooks: {
          success: n(webhook?.success),
          failed: n(webhook?.failed),
          invalid_signature: n(webhook?.invalid_signature),
        },
        cod: hasLedger
          ? {
              dispatched: null as number | null,
              collected: n(receivable?.collected),
              remitted: n(remittance?.remitted),
              debt: n(receivable?.debt),
            }
          : null,
      };
    };

    const partnerBlocks = (
      id: string,
      outbox: { delivered: number; failed: number },
    ) => ({
      shipments: {
        total: n(partnerShipmentsById.get(id)?.total),
        delivered: null as number | null,
        failed: null as number | null,
        mismatch: null as number | null,
      },
      webhooks: {
        success: outbox.delivered,
        failed: outbox.failed,
        invalid_signature: null as number | null,
      },
      cod: null,
    });

    return {
      shipmentsById,
      partnerShipmentsById,
      webhooksById,
      receivablesById,
      remittancesById,
      integrationBlocks,
      partnerBlocks,
    };
  }

  /** Postgres unique-violation (23505) — dedup uchun. */
  private isUniqueViolation(error: unknown): boolean {
    const e = error as { code?: string; driverError?: { code?: string } };
    return e?.code === '23505' || e?.driverError?.code === '23505';
  }

  /** External shipment itemlarini nullable product_id kontraktiga o‘giradi. */
  /**
   * Hamkor posilkasidagi mahsulotlarni Elchi KATALOGIGA bog'laydi.
   *
   * Avval bu yerda `product_id: null` qaytarilardi va nom faqat matn bo'lib
   * qolardi. Oqibati ikkita edi: UI mahsulot nomini katalogdan olgani uchun
   * bunday qatorda yiqilardi, va mahsulot bo'yicha hisobot/qidiruvda hamkor
   * mahsulotlari umuman ko'rinmasdi.
   *
   * Endi: mahsulot yo'q bo'lsa YARATILADI, bor bo'lsa QAYTA ISHLATILADI.
   *
   * Bog'lanish `external_product_id` (hamkor tomonidagi id) bo'yicha, NOM
   * bo'yicha emas — nom o'zgaruvchan va nom bo'yicha bog'lansak, hamkor
   * nomni tuzatgan zahoti katalogda dublikat paydo bo'lardi.
   *
   * Id bermagan hamkor uchun eski xulq saqlanadi (faqat matn) — integratsiya
   * buzilmasin.
   *
   * 6tGZzupr: hamkor yuborgan o'lchov mahsulotga yoziladi. O'lchovsiz ham
   * posilka RAD ETILMAYDI: mahsulot «o'lchov kutilmoqda» bo'lib qoladi va narx
   * baza tarifga tushadi. `external_product_id` siz o'lchovni saqlaydigan
   * mahsulot yo'q — buyurtma qatorida o'lchov snapshoti yo'q (qulflangan qaror).
   */
  private async resolvePartnerOrderItems(
    partnerId: string,
    elchiMarketId: string,
    items?: PartnerShipmentItemInput[],
  ): Promise<
    Array<
      {
        product_id: string | null;
        product_name: string;
        quantity: number;
      } & Partial<ReceiptItemColumns>
    >
  > {
    const out: Array<
      {
        product_id: string | null;
        product_name: string;
        quantity: number;
      } & Partial<ReceiptItemColumns>
    > = [];

    for (const item of items ?? []) {
      const name = String(item?.name ?? '').trim();
      const quantity = Number(item?.quantity ?? 1);
      if (!name || !Number.isFinite(quantity) || quantity <= 0) continue;

      const externalId = String(item?.external_product_id ?? '').trim();
      const measure = partnerItemMeasure(item);
      let productId: string | null = null;

      if (externalId) {
        try {
          productId = await this.resolveCatalogProductId(
            partnerId,
            elchiMarketId,
            externalId,
            name,
            measure,
          );
        } catch (error) {
          /**
           * Katalogga bog'lab bo'lmasa posilka YARATILAVERADI — nom matn
           * bo'lib qoladi. Yetkazish mahsulot ma'lumotnomasidan MUHIMROQ:
           * bog'lanish keyin ham tuzatilishi mumkin, yetkazilmagan posilka
           * esa yo'qolgan pul.
           */
          this.logger.warn(
            `Katalogga bog'lab bo'lmadi (partner=${partnerId}, ` +
              `external_product_id=${externalId}): ${
                error instanceof Error ? error.message : String(error)
              }`,
          );
        }
      } else if (measure) {
        this.logger.warn(
          `6tGZzupr: o'lchov saqlanmadi — external_product_id yo'q ` +
            `(partner=${partnerId}, mahsulot="${name}")`,
        );
      }

      out.push({
        product_id: productId,
        product_name: name,
        quantity,
        // BE-135: chek ustunlari; chek kelmagan qatorda hech narsa qo'shilmaydi.
        ...receiptColumnsOfItem(item),
      });
    }

    return out;
  }

  /**
   * `external_product_id` → Elchi katalogidagi mahsulot id.
   *
   * Tartib: mavjud bog'lanish → o'sha market katalogidan NOM bo'yicha qidirish
   * → yangi mahsulot yaratish. Ikkinchi qadam kerak, chunki katalogda mahsulot
   * `(name, user_id)` bo'yicha NOYOQ: nomi bir xil mahsulot allaqachon bo'lsa,
   * yaratish xato beradi va biz mavjudini olishimiz kerak.
   */
  private async resolveCatalogProductId(
    partnerId: string,
    elchiMarketId: string,
    externalProductId: string,
    name: string,
    measure: PartnerItemMeasure | null,
  ): Promise<string | null> {
    const existingRef = await this.partnerProductRefRepo.findOne({
      where: {
        partner_id: partnerId,
        external_product_id: externalProductId,
        isDeleted: false,
      },
    });
    if (existingRef) {
      const linkedId = String(existingRef.elchi_product_id);
      await this.fillCatalogProductMeasure(
        partnerId,
        elchiMarketId,
        linkedId,
        measure,
      );
      return linkedId;
    }

    const foundId = await this.findCatalogProductByName(elchiMarketId, name);
    if (foundId) {
      await this.fillCatalogProductMeasure(
        partnerId,
        elchiMarketId,
        foundId,
        measure,
      );
    }
    const productId =
      foundId ??
      (await this.createCatalogProduct(
        partnerId,
        elchiMarketId,
        externalProductId,
        name,
        measure,
      ));

    if (!productId) return null;

    try {
      await this.partnerProductRefRepo.save(
        this.partnerProductRefRepo.create({
          partner_id: partnerId,
          external_product_id: externalProductId,
          elchi_product_id: String(productId),
          elchi_market_id: String(elchiMarketId),
        }),
      );
    } catch (error) {
      // Poyga: boshqa oqim shu bog'lanishni yozib ulgurgan — mavjudini olamiz.
      if (!this.isUniqueViolation(error)) throw error;
      const raced = await this.partnerProductRefRepo.findOne({
        where: {
          partner_id: partnerId,
          external_product_id: externalProductId,
        },
      });
      return raced ? String(raced.elchi_product_id) : String(productId);
    }

    return String(productId);
  }

  /** Market katalogidan AYNAN shu nomli mahsulotni qidiradi. */
  private async findCatalogProductByName(
    elchiMarketId: string,
    name: string,
  ): Promise<string | null> {
    const res = await this.rmqRequest<{ data?: unknown }>(
      this.catalogClient,
      { cmd: 'catalog.product.find_all' },
      { query: { user_id: String(elchiMarketId), search: name, limit: 50 } },
      8000,
    ).catch(() => null);

    const rows = this.extractRows(res);
    const match = rows.find(
      (row) =>
        toText((row as { name?: unknown })?.name)
          .trim()
          .toLowerCase() === name.toLowerCase(),
    );
    const id = (match as { id?: unknown })?.id;
    return id === undefined || id === null ? null : toText(id);
  }

  /**
   * Katalogda yangi mahsulot yaratadi.
   *
   * `rmqRequest` HAR QANDAY xatoni `null` ga aylantiradi (u shunday yozilgan),
   * shuning uchun "dublikat" bilan "catalog javob bermadi"ni farqlab bo'lmaydi.
   * Ikkalasida ham xulq bir xil: nom bo'yicha QAYTA qidiramiz. Agar mahsulot
   * poygada boshqa oqim tomonidan yaratilgan bo'lsa (`(name, user_id)` noyob),
   * shu ikkinchi qidiruv uni topadi.
   *
   * 6tGZzupr: bu yo'l gateway rol qoidasidan o'tmaydi — ATAYLAB `system`
   * sifatida belgilanadi, catalog jurnalida ko'rinadi. O'lchovsiz yaratilgani
   * shu yerda ham ogohlantiriladi.
   */
  private async createCatalogProduct(
    partnerId: string,
    elchiMarketId: string,
    externalProductId: string,
    name: string,
    measure: PartnerItemMeasure | null,
  ): Promise<string | null> {
    const res = await this.rmqRequest<Record<string, any>>(
      this.catalogClient,
      { cmd: 'catalog.product.create' },
      {
        dto: { name, user_id: String(elchiMarketId), ...measure },
        requester: productSystemRequester(`partner:${partnerId}`),
      },
      8000,
    );
    const created = this.pluckId(res);
    if (created) {
      if (productNeedsMeasurement(measure ?? {})) {
        this.logger.warn(
          `6tGZzupr: o'lchovsiz avtomatik mahsulot #${created} — narx baza ` +
            `tarifga tushadi (partner=${partnerId}, ` +
            `external_product_id=${externalProductId})`,
        );
      }
      return created;
    }

    return this.findCatalogProductByName(elchiMarketId, name);
  }

  /**
   * 6tGZzupr: avval o'lchovsiz yaratilgan mahsulot — bo'sh o'lchovi hamkor
   * yuborgani bilan to'ldiriladi (xodim kiritgani almashtirilmaydi, catalog
   * qoidasi). `rmqRequest` xatoni `null` ga aylantiradi — posilka to'xtamaydi.
   */
  private async fillCatalogProductMeasure(
    partnerId: string,
    elchiMarketId: string,
    productId: string,
    measure: PartnerItemMeasure | null,
  ): Promise<void> {
    if (!measure) return;
    await this.rmqRequest(
      this.catalogClient,
      { cmd: 'catalog.product.fill_missing_measure' },
      {
        id: productId,
        dto: { user_id: String(elchiMarketId), ...measure },
        requester: productSystemRequester(`partner:${partnerId}`),
      },
      8000,
    );
  }

  /** Javob qobig'idan qatorlar ro'yxatini himoyalangan ochish. */
  private extractRows(res: unknown): unknown[] {
    const candidates = [
      (res as { data?: { data?: unknown } })?.data?.data,
      (res as { data?: unknown })?.data,
      res,
    ];
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) return candidate;
    }
    return [];
  }

  /** Item nomlarini operatorlar uchun order comment'ida ham ko‘rsatadi. */
  private shipmentItemsComment(
    items?: Array<{ name?: string; quantity?: number }>,
  ): string | null {
    if (!Array.isArray(items) || items.length === 0) return null;
    const parts = items
      .map((i) => `${i?.quantity ?? 1}x ${String(i?.name ?? '').trim()}`.trim())
      .filter((s) => s && !s.startsWith('0x'));
    return parts.length
      ? `Marketplace: ${parts.join(', ')}`.slice(0, 500)
      : null;
  }

  /** RMQ javobidan (wrap/unwrap) qiymatni oladi. */
  private pluck(res: unknown, key: string): unknown {
    const r = res as Record<string, any> | null;
    return r?.[key] ?? r?.data?.[key] ?? r?.data?.data?.[key];
  }
  private pluckId(res: unknown): string | undefined {
    const id = this.pluck(res, 'id');
    return id === undefined || id === null ? undefined : toText(id);
  }

  private auditActor(requester?: { id?: string; roles?: string[] } | null): {
    user_id: string | null;
    user_role: string | null;
  } {
    const roles = requester?.roles ?? [];
    return {
      user_id: requester?.id ? String(requester.id) : null,
      user_role: roles.length ? roles.join(',') : null,
    };
  }

  // --- Audit-log read fan-in (consumed by the gateway) ---
  async auditLogQuery(q: ActivityLogQuery) {
    return this.activityLog.query(q ?? {});
  }

  async auditLogByEntity(
    entity_type: string,
    entity_id: string,
    limit?: number,
  ) {
    return this.activityLog.findByEntity(entity_type, entity_id, limit ?? 50);
  }

  // Dev/testing escape hatch for talking to local providers. Off by default so
  // production blocks private/loopback/metadata targets.
  private readonly allowPrivateHosts =
    String(process.env.INTEGRATION_ALLOW_PRIVATE_HOSTS ?? '').toLowerCase() ===
    'true';

  /**
   * Delivery-id yo'q, imzosi to'g'ri webhookni rad etish (audit S7).
   *
   * ⚠️ SUKUT QIYMATI `false` DAN `true` GA O'ZGARTIRILDI. Replay himoyasi
   * aynan shu id'ga tayanadi: ushlangan haqiqiy webhook qayta-qayta
   * yuborilsa, faqat delivery-id takrorlanishi uni to'sadi. `false` bo'lsa,
   * webhook_id_header e'lon qilgan provayder uni yubormay qo'yganida himoya
   * JIMGINA o'chib qolardi — bu esa himoya yo'qligidan yomonroq, chunki
   * sozlamada u "bor" bo'lib ko'rinadi.
   *
   * Rad etish faqat `webhook_id_header` e'lon qilingan provayderlarga
   * tegishli. Zarur bo'lsa `INTEGRATION_REQUIRE_DELIVERY_ID=false` bilan
   * ataylab o'chirish mumkin.
   */
  private readonly requireDeliveryId =
    String(
      process.env.INTEGRATION_REQUIRE_DELIVERY_ID ?? 'true',
    ).toLowerCase() !== 'false';

  // Bounds for operator-supplied JSON config blobs (mapping/dispatch/sync).
  private static readonly MAX_CONFIG_BYTES = 64 * 1024; // 64 KB serialized
  private static readonly MAX_CONFIG_DEPTH = 16;

  private jsonDepth(value: unknown, depth = 0): number {
    if (depth > IntegrationServiceService.MAX_CONFIG_DEPTH) return depth;
    if (value === null || typeof value !== 'object') return depth;
    let max = depth;
    for (const v of Object.values(value as Record<string, unknown>)) {
      const d = this.jsonDepth(v, depth + 1);
      if (d > max) max = d;
    }
    return max;
  }

  /**
   * Reject oversized or pathologically nested JSON config (DoS / malformed). The
   * config columns are free-form JSONB, so this is the guard that keeps an
   * operator (or a compromised admin token) from storing a huge/recursive blob.
   */
  private assertSafeJsonConfig(value: unknown, field: string): void {
    if (value === null || typeof value === 'undefined') return;
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      this.badRequest(`${field} is not serializable JSON`);
    }
    if (serialized.length > IntegrationServiceService.MAX_CONFIG_BYTES) {
      this.badRequest(
        `${field} is too large (max ${IntegrationServiceService.MAX_CONFIG_BYTES} bytes)`,
      );
    }
    if (this.jsonDepth(value) > IntegrationServiceService.MAX_CONFIG_DEPTH) {
      this.badRequest(
        `${field} is nested too deeply (max ${IntegrationServiceService.MAX_CONFIG_DEPTH})`,
      );
    }
  }

  /** Validate every known JSON config field present on a create/update dto. */
  private assertSafeConfigFields(dto: Record<string, unknown>): void {
    const fields = [
      'credentials',
      'field_mapping',
      'status_mapping',
      'status_sync_config',
      'dispatch_config',
      'inbound_status_mapping',
      'webhook_payload_paths',
      'inbound_order_config',
      'payment_config',
      'crm_config',
    ];
    for (const f of fields) {
      if (typeof dto[f] !== 'undefined') {
        this.assertSafeJsonConfig(dto[f], f);
      }
    }
  }

  /**
   * KIRUVCHI BUYURTMA SOZLAMASINI TEKSHIRISH (audit P7).
   *
   * ⚠️ ENG MUHIM QOIDA: `enabled: true` bo'lsa KAMIDA BITTA DARVOZA shart.
   *
   * Darvozasiz har bir webhook buyurtma yaratishga urinardi. CRM esa
   * "bitim yaratildi" hodisasini mijoz manzili va telefoni to'lmasdan
   * OLDIN yuboradi — ya'ni chala buyurtma tug'ilardi. Dublikat tekshiruvi
   * bundan QUTQARMAYDI: aksincha, u birinchi chala yozuvni saqlab qolib,
   * to'g'ri ma'lumot kelganda "allaqachon bor" deb tashlab yuborardi.
   *
   * Shuning uchun xato YOZISH vaqtida qaytariladi, webhook vaqtida emas:
   * operator formani saqlayotganda tushuntirish o'qiydi, kechasi
   * kelgan webhook logidan izlab yurmaydi.
   */
  private assertInboundOrderConfig(dto: Record<string, unknown>): void {
    const raw = dto.inbound_order_config;
    if (typeof raw === 'undefined' || raw === null) return;

    if (typeof raw !== 'object' || Array.isArray(raw)) {
      this.badRequest('inbound_order_config obyekt bo‘lishi kerak');
    }
    const cfg = raw as Record<string, unknown>;
    if (!cfg.enabled) return;

    const arrayGate = (key: string): string[] => {
      const value = cfg[key];
      if (typeof value === 'undefined' || value === null) return [];
      if (!Array.isArray(value)) {
        this.badRequest(`inbound_order_config.${key} massiv bo‘lishi kerak`);
      }
      const cleaned = (value as unknown[])
        .map((v) => toText(v).trim())
        .filter(Boolean);
      if (cleaned.length !== (value as unknown[]).length) {
        this.badRequest(
          `inbound_order_config.${key} ichida bo‘sh qiymat bo‘lmasligi kerak`,
        );
      }
      return cleaned;
    };

    /**
     * ⚠️ YO'L MAYDONLARI SATR BO'LISHI SHART (adversarial tekshiruv).
     *
     * `@IsObject()` faqat "obyektmi" deb qaraydi, ICHINI tekshirmaydi.
     * `stage_path: 123` bazaga tushsa, webhook vaqtida `extractPath`
     * `path.trim()` chaqirib TypeError bilan yiqilardi — ya'ni butun
     * webhook 500 beradi va CRM qayta yuborishni boshlaydi.
     */
    for (const key of ['deal_path', 'funnel_path', 'stage_path', 'funnel_id']) {
      const value = cfg[key];
      if (value != null && typeof value !== 'string') {
        this.badRequest(`inbound_order_config.${key} satr bo‘lishi kerak`);
      }
    }

    const stages = arrayGate('create_on_stages');
    const events = arrayGate('create_on_events');

    if (!stages.length && !events.length) {
      this.badRequest(
        'inbound_order_config yoqilgan, lekin darvoza yo‘q: ' +
          '`create_on_stages` yoki `create_on_events` dan kamida bittasi ' +
          'to‘ldirilishi shart. Aks holda CRM ning har bir hodisasi ' +
          'buyurtma yaratardi — hatto mijoz manzili hali to‘lmagan ' +
          '"bitim yaratildi" hodisasi ham.',
      );
    }

    /**
     * Bosqich bo'yicha darvoza BOSQICH YO'LINI talab qiladi — aks holda
     * qiymat hech qachon o'qilmaydi va darvoza jimgina hamma narsani
     * o'tkazib yuborardi (ochiq qolgan darvoza eng yomon holat).
     */
    if (stages.length && !toText(cfg.stage_path).trim()) {
      this.badRequest(
        '`create_on_stages` berilgan bo‘lsa `stage_path` ham shart — ' +
          'bosqich qiymati payload‘da qayerda turganini bilmasak, ' +
          'darvoza tekshirib bo‘lmaydi.',
      );
    }
    if (toText(cfg.funnel_id).trim() && !toText(cfg.funnel_path).trim()) {
      this.badRequest('`funnel_id` berilgan bo‘lsa `funnel_path` ham shart.');
    }
  }

  /**
   * KIRUVCHI BUYURTMA YO'LINING SHARTLARI — YAKUNIY holatga qarab.
   *
   * ⚠️ NEGA `assertInboundOrderConfig` DAN AYRIM (adversarial tekshiruv).
   * U faqat `dto` ni ko'radi, bu esa SAQLANADIGAN qatorni. Shartlar
   * boshqa maydonlarga bog'liq:
   *
   *   • `role` — buyurtma faqat `source` orqali kiradi. Ishlash vaqtida
   *     ham tekshiriladi, lekin u yerda hodisa JIMGINA tashlanadi:
   *     operator formani saqlab "bo'ldi" deb o'ylab yurardi.
   *   • `market_id` — `receiveExternalOrders` busiz 400 qaytaradi, ya'ni
   *     darvoza to'g'ri sozlangan bo'lsa ham HAR BIR bitim yiqilardi.
   *
   * Ikkisi ham yozish vaqtida to'sildi: xato formada ko'rinadi, kechasi
   * kelgan webhook logida emas.
   */
  private assertInboundOrderPrereqs(row: {
    role?: string | null;
    market_id?: string | null;
    inbound_order_config?: { enabled?: boolean } | null;
  }): void {
    if (!row.inbound_order_config?.enabled) return;

    if (row.role !== 'source') {
      this.badRequest(
        'Voronkadan buyurtma yaratish faqat "Buyurtma manbasi" (source) ' +
          `rolida ishlaydi — hozir rol "${row.role ?? 'yo‘q'}". Kargo bizga ` +
          'buyurtma bermaydi, biz unga beramiz.',
      );
    }
    if (!String(row.market_id ?? '').trim()) {
      this.badRequest(
        'Voronkadan buyurtma yaratish uchun market bog‘lanishi shart — ' +
          'busiz har bir bitim "market_id is required" bilan yiqiladi.',
      );
    }
  }

  /**
   * SSRF guard for every outbound request to an operator-configured URL. Rejects
   * non-http(s) schemes and hosts that resolve to non-public addresses
   * (loopback, private ranges, link-local, cloud metadata). Used both at
   * config time (create/update) and right before each fetch.
   */
  private async assertOutboundUrlSafe(url: string): Promise<void> {
    try {
      await assertPublicUrl(url, { allowPrivate: this.allowPrivateHosts });
    } catch (error) {
      if (error instanceof SsrfBlockedError) {
        this.badRequest(`Blocked outbound URL: ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * (dgvwZasd B) Operator sozlagan manzilga chiqishning yagona yo'li: tekshirilgan
   * IP'ga ulanadi, redirect'ga ergashmaydi. `assertOutboundUrlSafe` chaqiruv
   * joyida qoladi — u aniq 400 beradi, bu esa tekshiruv va ulanish orasidagi
   * DNS rebinding'ni yopadi.
   */
  private outboundFetch(url: string, init: RequestInit): Promise<Response> {
    return fetchPinned(url, init, { allowPrivate: this.allowPrivateHosts });
  }

  private extractPath(source: unknown, path?: string): unknown {
    if (!path || !path.trim()) {
      return source;
    }

    return path.split('.').reduce<unknown>((acc, key) => {
      if (acc === null || typeof acc !== 'object') {
        return undefined;
      }
      return (acc as Record<string, unknown>)[key];
    }, source);
  }

  private interpolate(template: unknown, ctx: Record<string, string>): unknown {
    if (typeof template === 'string') {
      return template.replace(
        /\{\{\s*(\w+)\s*\}\}/g,
        (_, key: string) => ctx[key] ?? '',
      );
    }

    if (Array.isArray(template)) {
      return template.map((item) => this.interpolate(item, ctx));
    }

    if (template && typeof template === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(template)) {
        out[key] = this.interpolate(value, ctx);
      }
      return out;
    }

    return template;
  }

  private toSyncConfig(integration: ExternalIntegration): StatusSyncConfig {
    const raw = integration.status_sync_config;
    if (!raw || typeof raw !== 'object') {
      return {};
    }
    return raw as StatusSyncConfig;
  }

  private async findActiveBySlug(slug: string): Promise<ExternalIntegration> {
    const integration = await this.integrationRepo.findOne({
      where: { slug, is_active: true, isDeleted: false },
    });
    if (!integration) {
      this.notFound(`Active integration not found for slug: ${slug}`);
    }
    return integration;
  }

  private resolveTokenFromResponse(
    response: unknown,
    tokenPath?: string,
  ): string | null {
    if (tokenPath) {
      const byConfiguredPath = this.extractPath(response, tokenPath);
      if (typeof byConfiguredPath === 'string' && byConfiguredPath.length > 0) {
        return byConfiguredPath;
      }
    }

    const candidates = [
      this.extractPath(response, 'access_token'),
      this.extractPath(response, 'token'),
      this.extractPath(response, 'data.access_token'),
      this.extractPath(response, 'data.token'),
      this.extractPath(response, 'result.access_token'),
      this.extractPath(response, 'result.token'),
    ];

    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) {
        return candidate;
      }
    }

    return null;
  }

  private async loginAndGetToken(
    integration: ExternalIntegration,
  ): Promise<string> {
    const decryptedPassword = this.decryptCredential(integration.password);
    if (!integration.auth_url || !integration.username || !decryptedPassword) {
      this.badRequest('Integration login config is incomplete');
    }

    const syncConfig = this.toSyncConfig(integration);
    const authConfig = syncConfig.auth ?? {};
    const method = (
      authConfig.login_method ?? 'POST'
    ).toUpperCase() as HttpMethod;
    const context = {
      username: integration.username,
      password: decryptedPassword,
    };
    const payload =
      authConfig.login_payload_template &&
      Object.keys(authConfig.login_payload_template).length
        ? this.interpolate(authConfig.login_payload_template, context)
        : { username: integration.username, password: decryptedPassword };

    await this.assertOutboundUrlSafe(integration.auth_url);
    try {
      const response = await this.outboundFetch(integration.auth_url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        // Bound the outbound call so a slow/hung provider cannot wedge the sync
        // worker (which holds the session advisory lock). (Audit P1-11.)
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        const text = await response.text();
        this.badRequest(
          `Integration login failed: ${text || response.statusText}`,
        );
      }

      const responseData = (await response.json()) as unknown;
      const token = this.resolveTokenFromResponse(
        responseData,
        authConfig.token_path,
      );
      if (!token) {
        this.badRequest('Token could not be extracted from auth response');
      }

      this.tokenCache.set(integration.id, {
        token,
        expiresAt: Date.now() + 55 * 60 * 1000,
      });

      return token;
    } catch (error: any) {
      const message = error?.message ?? 'Login request failed';
      this.badRequest(`Integration login failed: ${String(message)}`);
    }
  }

  private async getValidToken(
    integration: ExternalIntegration,
  ): Promise<string | null> {
    if (integration.auth_type === 'api_key') {
      return this.decryptCredential(integration.api_key) ?? null;
    }

    const cached = this.tokenCache.get(integration.id);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.token;
    }

    return this.loginAndGetToken(integration);
  }

  private clearTokenCache(integrationId: string): void {
    this.tokenCache.delete(integrationId);
  }

  /**
   * `rmqRequest` bilan AYNI (har qanday xato / timeout → `null`, chaqiruvchi
   * avvalgidek 502 qaytaradi), bitta istisno — bugungi qabul yopiq (2026-11-09):
   * order-service 409 `ORDER_INTAKE_CLOSED` hamkorga INGLIZCHA matn,
   * `reopens_at` (qachon qayta urinish mumkin) va `cutoff_time` bilan
   * o'tkaziladi. order-service darvozasi idempotency'dan OLDIN — kalit band
   * qilinmaydi, `reopens_at` dan keyin ayni `external_order_id` ishlaydi.
   *
   * Ikkinchi istisno (2026-12-09): biznes rad javobi (400/404/409/410/422)
   * hamkorga ASL status va sabab matni bilan uzatiladi — qoida va sabablari
   * `readPartnerOrderRejection` da. Hamkor kaliti `reclaimFailed` bilan
   * ishlaydi (E1), ya'ni so'rov tuzatilgach ayni `external_order_id` o'tadi.
   */
  private async requestPartnerOrderCreate<T>(
    client: ClientProxy,
    pattern: { cmd: string },
    payload: Record<string, any>,
    ttlMs = 5000,
  ): Promise<T | null> {
    try {
      return await firstValueFrom(
        client.send(pattern, payload).pipe(timeout(ttlMs)),
      );
    } catch (error) {
      const closed = readOrderIntakeClosed(error);
      if (!closed) {
        const rejection = readPartnerOrderRejection(error);
        if (!rejection) return null;
        this.logger?.warn(
          `partner order.create rad etildi (${rejection.statusCode}${
            rejection.code ? ` ${rejection.code}` : ''
          }): ${rejection.message}`,
        );
        throw new RpcException({
          statusCode: rejection.statusCode,
          message: rejection.message,
          ...(rejection.code ? { code: rejection.code } : {}),
          data: null,
        });
      }
      throw new RpcException({
        statusCode: 409,
        message: orderIntakeClosedPartnerMessage(closed),
        code: ORDER_INTAKE_CLOSED,
        reopens_at: closed.reopens_at,
        cutoff_time: closed.cutoff_time,
        data: null,
      });
    }
  }

  private async rmqRequest<T>(
    client: ClientProxy,
    pattern: { cmd: string },
    payload: Record<string, any>,
    ttlMs = 5000,
  ): Promise<T | null> {
    try {
      return await firstValueFrom(
        client.send(pattern, payload).pipe(timeout(ttlMs)),
      );
    } catch (error) {
      if (error instanceof TimeoutError) {
        return null;
      }
      return null;
    }
  }

  /**
   * `rmqRequest` bilan bir xil, LEKIN xatoni YUTMAYDI.
   *
   * ⚠️ `rmqRequest` har qanday xatoda `null` qaytaradi (`:2477`). Bu ko'p
   * joyda to'g'ri (signal yo'qolsa ish davom etsin), lekin hamkor
   * so'roviga javob berishda YOMON: order-service "buyurtma boshqa
   * holatda" desa ham hamkor 502 "server buzildi" ko'rardi va so'rovni
   * takrorlab yurardi.
   *
   * Faqat TIMEOUT `null` qaytaradi — u haqiqatan "javob kelmadi" holati.
   */
  private async rmqRequestStrict<T>(
    client: ClientProxy,
    pattern: { cmd: string },
    payload: Record<string, any>,
    ttlMs = 5000,
  ): Promise<T | null> {
    try {
      return await firstValueFrom(
        client.send(pattern, payload).pipe(timeout(ttlMs)),
      );
    } catch (error) {
      if (error instanceof TimeoutError) {
        return null;
      }
      // Asl statusCode va xabarni hamkorga o'tkazamiz.
      throw new RpcException(
        errorRes(
          (error as { message?: string })?.message ?? 'order service error',
          Number((error as { statusCode?: number })?.statusCode) || 502,
        ),
      );
    }
  }

  private getRetryDelayMs(attempt: number): number {
    // Exponential-like backoff requested for retries: 1m, 5m, 15m
    const retryDelays = [60_000, 5 * 60_000, 15 * 60_000];
    const index = Math.max(0, Math.min(retryDelays.length - 1, attempt - 1));
    return retryDelays[index];
  }

  private adminNotificationGroupId(): string {
    return (
      process.env.NOTIFICATION_ADMIN_GROUP_ID ||
      process.env.TELEGRAM_ADMIN_GROUP_ID ||
      ''
    );
  }

  /** Admin Telegram guruhiga best-effort xabar — xato ishni to'xtatmaydi. */
  private async sendAdminNotification(message: string): Promise<boolean> {
    const adminGroupId = this.adminNotificationGroupId();
    if (!adminGroupId) {
      return false;
    }
    try {
      await this.rmqRequest(
        this.notificationClient,
        { cmd: 'notification.send' },
        {
          group_id: adminGroupId,
          message,
          token: process.env.TELEGRAM_BOT_TOKEN || undefined,
        },
        5000,
      );
      return true;
    } catch {
      return false;
    }
  }

  private async partnerDisplayName(partnerId: string): Promise<string> {
    const partner = await this.partnerRepo
      .findOne({ where: { id: String(partnerId) } })
      .catch(() => null);
    return partner?.name ? String(partner.name) : 'noma’lum';
  }

  /**
   * vy9gakYq: hamkor webhook outbox'i `permanently_failed` bo'lganda HECH KIM
   * bilmasdi (SyncQueue yo'lidagi ogohlantirish bu yerda yo'q edi) — pul bilan
   * bog'liq status hodisasi jimgina yo'qolardi. Endi admin guruhiga hamkor,
   * buyurtma, yangi holat va oxirgi xato bilan xabar ketadi. Guruh sozlanmagan
   * bo'lsa jim o'tadi — yetkazish oqimi hech qachon yiqilmaydi.
   */
  private async notifyAdminsAboutPartnerWebhookFailure(
    row: PartnerWebhookOutbox,
    errorMessage: string,
    attempts: number,
  ): Promise<void> {
    if (!this.adminNotificationGroupId()) {
      return;
    }
    try {
      const partnerName = await this.partnerDisplayName(row.partner_id);
      await this.sendAdminNotification(
        `Hamkor webhooki YETKAZILMADI (permanently_failed)\n` +
          `hamkor: ${partnerName} (#${row.partner_id})\n` +
          `order_id: ${row.order_id}\n` +
          `external_order_id: ${row.external_order_id}\n` +
          `new_status: ${row.new_status ?? '-'}\n` +
          `attempts: ${attempts}\n` +
          `last_error: ${errorMessage}`,
      );
    } catch {
      // Best-effort: ogohlantirish yetkazish oqimini to'xtatmasligi shart.
    }
  }

  private static readonly WEBHOOK_DIGEST_ADVISORY_LOCK_KEY =
    0x5057484447535421n;

  /**
   * vy9gakYq: `awaiting_config` (hamkorda webhook_url yo'q) qatorlari uchun
   * KUNLIK yig'ma ogohlantirish. Ilgari faqat `logger.warn` edi — hodisalar
   * haftalab kutib yotardi (prod: id 7, 8 — 8 kun) va buni hech kim sezmasdi.
   * Ikki replika bir vaqtda ishga tushsa advisory qulf bittasini o'tkazadi.
   */
  async digestAwaitingConfigPartnerWebhooks(): Promise<{
    total: number;
    partners: Array<{ partner_id: string; name: string; count: number }>;
    notified: boolean;
    skipped?: 'locked';
  }> {
    const queryRunner =
      this.integrationRepo.manager.connection.createQueryRunner();
    await queryRunner.connect();
    let acquired = false;
    try {
      const lock = await queryRunner.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
        [IntegrationServiceService.WEBHOOK_DIGEST_ADVISORY_LOCK_KEY.toString()],
      );
      acquired = Boolean(lock?.[0]?.acquired);
      if (!acquired) {
        return { total: 0, partners: [], notified: false, skipped: 'locked' };
      }

      const rows = await this.partnerWebhookOutboxRepo
        .createQueryBuilder('w')
        .select('w.partner_id', 'partner_id')
        .addSelect('COUNT(*)', 'count')
        .where('w.status = :status', { status: 'awaiting_config' })
        .andWhere('w.isDeleted = :isDeleted', { isDeleted: false })
        .groupBy('w.partner_id')
        .getRawMany<{ partner_id: string; count: string }>();

      const partners: Array<{
        partner_id: string;
        name: string;
        count: number;
      }> = [];
      for (const row of rows) {
        partners.push({
          partner_id: String(row.partner_id),
          name: await this.partnerDisplayName(String(row.partner_id)),
          count: Number(row.count ?? 0),
        });
      }
      const total = partners.reduce((sum, p) => sum + p.count, 0);
      if (!total) {
        return { total: 0, partners: [], notified: false };
      }

      const lines = partners.map(
        (p) =>
          `• ${p.name} (#${p.partner_id}): ${p.count} ta hodisa webhook_url yo'qligi sababli kutmoqda`,
      );
      const notified = await this.sendAdminNotification(
        `Hamkor webhooklari kutmoqda (awaiting_config) — jami ${total} ta\n` +
          `${lines.join('\n')}\n` +
          `Hamkor sozlamasida webhook_url qo'yilsa navbat o'zi yuboriladi.`,
      );
      if (!notified) {
        this.logger.warn(
          `awaiting_config: ${total} ta hamkor webhooki kutmoqda — admin guruhiga yuborilmadi (NOTIFICATION_ADMIN_GROUP_ID yo'q yoki xato)`,
        );
      }
      return { total, partners, notified };
    } finally {
      if (acquired) {
        await queryRunner
          .query('SELECT pg_advisory_unlock_all()')
          .catch(() => undefined);
      }
      await queryRunner.release();
    }
  }

  private async notifyAdminsAboutPermanentFailure(
    queue: SyncQueue,
    integration: ExternalIntegration | null,
    errorMessage: string,
  ): Promise<void> {
    const adminGroupId = this.adminNotificationGroupId();

    if (!adminGroupId) {
      return;
    }

    const message =
      `Integration retry permanently failed\n` +
      `integration_id: ${queue.integration_id}\n` +
      `integration_slug: ${integration?.slug ?? 'unknown'}\n` +
      `order_id: ${queue.order_id}\n` +
      `attempts: ${queue.attempts}\n` +
      `error: ${errorMessage}`;

    try {
      await this.rmqRequest(
        this.notificationClient,
        { cmd: 'notification.send' },
        {
          group_id: adminGroupId,
          message,
          token: process.env.TELEGRAM_BOT_TOKEN || undefined,
        },
        5000,
      );
    } catch {
      // Best-effort notification only; queue processing must continue.
    }
  }

  private toSafeInt(value: unknown): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return 0;
    }
    return Math.trunc(parsed);
  }

  private slugify(value: string): string {
    return value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  private normalizeStatus(value: unknown): 'active' | 'inactive' {
    const normalized = toText(value ?? 'active').toLowerCase();
    return normalized === 'inactive' ? 'inactive' : 'active';
  }

  /**
   * ROL normalizatori — noma'lum qiymat `carrier`ga tushadi.
   *
   * Nega `carrier` standart: mavjud integratsiyalarning hammasi shu naqshda
   * (`dispatch_config` bilan posilka yaratamiz, ular COD qarzdor). Noma'lum
   * qiymatni rad etish o'rniga eng ehtimolli rolga tushirish — mavjud
   * chaqiruvchilar buzilmasin (ular `role` yubormaydi).
   */
  private normalizeRole(value: unknown): IntegrationRole {
    const v = toText(value).toLowerCase().trim();
    return v === 'source' || v === 'payment' || v === 'mirror' ? v : 'carrier';
  }

  private normalizeCategory(value: unknown): IntegrationCategory {
    const v = toText(value).toLowerCase().trim();
    const allowed: IntegrationCategory[] = [
      'site',
      'marketplace',
      'crm',
      'cargo',
      'payment',
      'spreadsheet',
      'other',
    ];
    return (allowed as string[]).includes(v)
      ? (v as IntegrationCategory)
      : 'other';
  }

  private normalizeIntegrationMode(value: unknown): IntegrationMode {
    // `adapter` standart: `spec` rejimi biz kontrakt e'lon qilganimizni
    // bildiradi va bu ATAYLAB tanlanadigan holat.
    return toText(value).toLowerCase().trim() === 'spec' ? 'spec' : 'adapter';
  }

  private normalizeType(value: unknown): 'api' | 'webhook' | 'ftp' {
    const normalized = toText(value ?? 'api').toLowerCase();
    if (normalized === 'webhook' || normalized === 'ftp') {
      return normalized;
    }
    return 'api';
  }

  private maskCredentials(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object') {
      return null;
    }

    const masked = { ...(value as Record<string, unknown>) };
    const sensitiveKeys = [
      'api_key',
      'api_secret',
      'password',
      'token',
      'access_token',
    ];
    for (const key of sensitiveKeys) {
      const current = masked[key];
      // Bo'sh satrni maskalamaymiz (sir yo'q); satr bo'lmagan har qanday
      // to'ldirilgan qiymat (obyekt/raqam) esa maskalanadi — sir sizib
      // chiqmasin.
      const hasContent =
        typeof current === 'string' ? current.length > 0 : current != null;
      if (hasContent) {
        masked[key] = '***';
      }
    }
    return masked;
  }

  private normalizeCredentialsForStorage(
    value: unknown,
  ): Record<string, unknown> | null {
    if (!value || typeof value !== 'object') {
      return null;
    }

    const raw = { ...(value as Record<string, unknown>) };
    const encryptKeys = [
      'api_key',
      'api_secret',
      'password',
      'token',
      'access_token',
    ];
    for (const key of encryptKeys) {
      const val = raw[key];
      if (typeof val === 'string' && val.length > 0) {
        raw[key] = this.encryptCredential(val);
      }
    }
    return raw;
  }

  private encryptCredential(value?: string | null): string | null {
    if (!value) {
      return null;
    }

    if (value.startsWith('enc:')) {
      return value;
    }

    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', this.primaryKey, iv);
    const encrypted = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return `enc:${iv.toString('hex')}:${encrypted.toString('hex')}`;
  }

  /**
   * Decrypt with the primary key; on auth failure fall back to the previous
   * key (rotation window). Returns the raw value if both keys fail, matching
   * the legacy "treat unparseable as plaintext" contract.
   *
   * ⚠️ `final()` xato bermagani kalit TO'G'RI degani EMAS. AES-CBC
   * autentifikatsiyasiz: begona kalit bilan ham ~1/256 hollarda PKCS#7
   * to'ldirishi to'g'ri chiqadi va tasodifiy baytlar «ochiladi». Avval shu
   * axlat qaytarilardi — rotatsiyada yangi asosiy kalit eski yozuvni
   * «ochib», oldingi kalitga navbat bermasdi: hamkor webhook sekreti,
   * `api_key`/`password` jimgina buzilardi. Endi ochilgan baytlar
   * `toSecretText` dan (qat'iy UTF-8, bo'sh emas, C0/C1 boshqaruv belgisi
   * yo'q) o'tmasa, keyingi kalit sinaladi. Format va «ikkala kalit mos
   * kelmasa qiymat o'zgarmay qaytadi» shartnomasi o'zgarmadi
   * (`resolvePartnerWebhookSecret` shunga tayanadi).
   */
  private decryptCredential(value?: string | null): string | null {
    if (!value) {
      return null;
    }

    if (!value.startsWith('enc:')) {
      return value;
    }

    const [, ivHex, encryptedHex] = value.split(':');
    if (!ivHex || !encryptedHex) {
      return value;
    }

    const iv = Buffer.from(ivHex, 'hex');
    const encrypted = Buffer.from(encryptedHex, 'hex');

    const tryKey = (key: Buffer): string | null => {
      let decrypted: Buffer;
      try {
        const decipher = createDecipheriv('aes-256-cbc', key, iv);
        decrypted = Buffer.concat([
          decipher.update(encrypted),
          decipher.final(),
        ]);
      } catch {
        return null; // to'ldirish buzuq — kalit begona
      }
      // To'ldirish tasodifan to'g'ri chiqqan bo'lsa ham matn axlat bo'ladi —
      // `null`, ya'ni keyingi kalit.
      return toSecretText(decrypted);
    };

    const primary = tryKey(this.primaryKey);
    if (primary !== null) {
      return primary;
    }

    if (this.previousKey) {
      const fromPrevious = tryKey(this.previousKey);
      if (fromPrevious !== null) {
        this.logger.warn(
          'Credential decrypted with previous key — re-encrypt with primary on next save (rotation in progress)',
        );
        return fromPrevious;
      }
    }

    // Both keys failed — leave value untouched; an audit script can re-key it
    // manually once the right secret is known.
    return value;
  }

  /**
   * Hamkor webhook sekretini OCHIQ ko'rinishda qaytaradi, bo'lmasa `null`.
   *
   * ⚠️ NEGA `decryptCredential` O'ZI YETARLI EMAS. U kalitlar mos kelmasa
   * qiymatni O'ZGARTIRMAY qaytaradi (`enc:` prefiksi saqlanib qoladi) — bu
   * ochiq sekret emas, shifrmatn. U bilan imzolash ham, bo'sh kalit bilan
   * imzolash ham bir xil natija beradi: qabul qiluvchi uchun YAROQSIZ imzo
   * va 401. Ikkala holat ham "sekret yo'q" deb qaraladi, chunki imzoni
   * TO'G'RI qo'yib bo'lmaydi.
   */
  private resolvePartnerWebhookSecret(
    encrypted?: string | null,
  ): string | null {
    const secret = this.decryptCredential(encrypted);
    if (!secret || secret.startsWith('enc:')) {
      return null;
    }
    return secret;
  }

  private async getProductsCountByMarket(marketId: string): Promise<number> {
    const response = await this.rmqRequest<{ total?: number }>(
      this.catalogClient,
      { cmd: 'catalog.product.find_all' },
      { query: { user_id: marketId, page: 1, limit: 1 } },
    );
    return this.toSafeInt(response?.total);
  }

  private async getOrderCountByMarket(
    marketId: string,
    status?: Order_status,
  ): Promise<number> {
    const query: Record<string, any> = {
      market_id: marketId,
      page: 1,
      limit: 1,
    };
    if (status) {
      query.status = status;
    }

    const response = await this.rmqRequest<{ total?: number }>(
      this.orderClient,
      { cmd: 'order.find_all' },
      { query },
    );
    return this.toSafeInt(response?.total);
  }

  private async getOrderStatsByMarket(marketId: string): Promise<{
    total_orders: number;
    successful_orders: number;
    cancelled_orders: number;
  }> {
    const [total, cancelled, sold, paid, partlyPaid] = await Promise.all([
      this.getOrderCountByMarket(marketId),
      this.getOrderCountByMarket(marketId, Order_status.CANCELLED),
      this.getOrderCountByMarket(marketId, Order_status.SOLD),
      this.getOrderCountByMarket(marketId, Order_status.PAID),
      this.getOrderCountByMarket(marketId, Order_status.PARTLY_PAID),
    ]);

    return {
      total_orders: total,
      successful_orders: sold + paid + partlyPaid,
      cancelled_orders: cancelled,
    };
  }

  private async fetchMarketsByIds(
    marketIds: string[],
  ): Promise<Record<string, any>> {
    if (!marketIds.length) {
      return {};
    }

    const identityResponse = await this.rmqRequest<{ data?: any[] }>(
      this.identityClient,
      { cmd: 'identity.market.find_by_ids' },
      { ids: marketIds },
    );
    const markets = Array.isArray(identityResponse?.data)
      ? identityResponse.data
      : [];
    if (!markets.length) {
      return {};
    }

    const rows = await Promise.all(
      markets.map(async (market) => {
        const marketId = String(market.id);
        const [productsCount, orderStats] = await Promise.all([
          this.getProductsCountByMarket(marketId),
          this.getOrderStatsByMarket(marketId),
        ]);

        return {
          id: marketId,
          name: market.name ?? null,
          phone_number: market.phone_number ?? null,
          status: market.status ?? null,
          role: market.role ?? null,
          products_count: productsCount,
          total_orders: orderStats.total_orders,
          successful_orders: orderStats.successful_orders,
          cancelled_orders: orderStats.cancelled_orders,
        };
      }),
    );

    return rows.reduce<Record<string, any>>((acc, row) => {
      acc[String(row.id)] = row;
      return acc;
    }, {});
  }

  private async attachMarkets<T extends { market_id?: string | null }>(
    rows: T[],
  ): Promise<Array<T & { market: any }>> {
    const marketIds = Array.from(
      new Set(
        rows
          .map((row) => (row.market_id ? String(row.market_id) : null))
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const marketsById = await this.fetchMarketsByIds(marketIds);

    return rows.map((row) => ({
      ...row,
      market: row.market_id
        ? (marketsById[String(row.market_id)] ?? null)
        : null,
    }));
  }

  /**
   * `imported_orders` — shu saytdan olingan buyurtmalar (order-service sanaydi).
   * Best-effort: javob kelmasa `null` («noma'lum» — 0 EMAS), ro'yxat baribir
   * qaytadi.
   */
  private async attachImportStats<T extends { slug?: string | null }>(
    rows: T[],
  ): Promise<Array<T & { imported_orders: ImportedOrdersStats | null }>> {
    const slugs = rows
      .map((row) => String(row.slug ?? '').trim())
      .filter(Boolean);
    const response = slugs.length
      ? await this.rmqRequest<{
          data?: Array<ImportedOrdersStats & { slug: string }>;
        }>(
          this.orderClient,
          { cmd: 'order.external.import_stats' },
          { slugs },
          2000,
        )
      : null;
    const bySlug = Array.isArray(response?.data)
      ? new Map(response.data.map((stat) => [stat.slug, stat]))
      : null;
    return rows.map((row) => {
      const stat = bySlug?.get(String(row.slug ?? '').trim());
      return {
        ...row,
        imported_orders: bySlug
          ? {
              total: Number(stat?.total ?? 0),
              today: Number(stat?.today ?? 0),
              last_at: stat?.last_at ?? null,
            }
          : null,
      };
    });
  }

  /** Market nomlari va import sonlari bir-biriga bog'liq emas — parallel. */
  private async attachMarketsAndImports(rows: any[]): Promise<any[]> {
    const [withMarkets, withImports] = await Promise.all([
      this.attachMarkets(rows),
      this.attachImportStats(rows),
    ]);
    return withMarkets.map((row, index) => ({
      ...row,
      imported_orders: withImports[index].imported_orders,
    }));
  }

  private sanitizeMarket(market: any): any {
    if (!market || typeof market !== 'object') {
      return null;
    }

    const safeMarket = { ...market };
    delete safeMarket.password;
    delete safeMarket.refresh_token;
    delete safeMarket.market_tg_token;
    return safeMarket;
  }

  private sanitizeIntegrationRow(row: any): any {
    if (!row || typeof row !== 'object') {
      return row;
    }

    const safe = { ...row };
    delete safe.api_key;
    delete safe.api_secret;
    delete safe.password;
    delete safe.token;
    delete safe.access_token;
    // Webhook HMAC secret is the ONLY auth for inbound provider webhooks — it
    // must never leave the service, even to a SUPERADMIN read. Expose only
    // whether one is configured.
    safe.has_webhook_secret = !!safe.webhook_secret;
    const hasApiKey = !!row.api_key;
    delete safe.webhook_secret;
    delete safe.webhook_secret_previous;
    safe.credentials = this.maskCredentials(safe.credentials);
    // CRM ulagichi: kalit / webhook havolasi / maxfiy havola kaliti — faqat
    // `has_*` belgisi (`sanitizeCrmConfig`).
    if ('crm_config' in safe) {
      safe.crm_config = sanitizeCrmConfig(safe.crm_config);
    }

    /**
     * 2-xil yetkazuvchi: kompaniya status yuboradigan manzil (biz beramiz),
     * shablon va «Tayyorlik» bandlari (dizayn `carrier2-detail`). Sekret
     * qiymatlari qaytmaydi — faqat bayroqlar.
     */
    if (typeof safe.slug === 'string' && safe.slug) {
      safe.inbound_webhook_path = `/webhooks/${safe.slug}`;
      safe.inbound_webhook_url = this.inboundWebhookUrl(safe.slug);
    }
    safe.dispatch_template = dispatchTemplateOf(safe.dispatch_config);
    safe.has_api_key = hasApiKey;
    if (safe.dispatch_template !== 'custom' || safe.courier_user_id) {
      safe.readiness = readinessChecklist({
        dispatch_config: safe.dispatch_config ?? null,
        has_api_key: hasApiKey,
        has_webhook_secret: safe.has_webhook_secret,
        courier_user_id: safe.courier_user_id ?? null,
        is_active: safe.is_active === true,
      });
    }

    return {
      ...safe,
      market: this.sanitizeMarket(safe.market ?? null),
    };
  }

  private sanitizeIntegrationRows(rows: any[]): any[] {
    return rows.map((row) => this.sanitizeIntegrationRow(row));
  }

  private extractMarketsFromItems(items: any[]): {
    items: any[];
    market: any;
    markets: any[];
  } {
    if (!Array.isArray(items) || items.length === 0) {
      return { items: [], market: null, markets: [] };
    }

    const marketsById = new Map<string, any>();
    const itemsWithoutMarket = items.map((item) => {
      const market = item?.market ?? null;
      if (market?.id) {
        marketsById.set(String(market.id), market);
      }
      const next = { ...item };
      delete next.market;
      return next;
    });

    const markets = Array.from(marketsById.values());
    const market = markets.length === 1 ? markets[0] : null;

    return { items: itemsWithoutMarket, market, markets };
  }

  private buildExternalUrl(baseUrl: string, endpoint?: string): string {
    if (!endpoint || !endpoint.trim()) {
      this.badRequest('External endpoint is required');
    }

    if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
      return endpoint;
    }

    return `${baseUrl.replace(/\/+$/, '')}/${endpoint.replace(/^\/+/, '')}`;
  }

  /**
   * Hamkor xato javobidagi `message`. class-validator uni MASSIV qilib
   * qaytaradi (`["status must be one of ..."]`) — qo'shib o'qiladi.
   * Bo'sh yoki yo'q bo'lsa `null`: chaqiruvchi o'z matnini qo'yadi.
   */
  private externalErrorMessage(responseData: unknown): string | null {
    if (!responseData || typeof responseData !== 'object') return null;
    const body = responseData as Record<string, unknown>;
    // Courier API (Lidershop, Alion) sababni `msg` da beradi.
    for (const key of ['message', 'msg', 'error']) {
      const value = body[key];
      if (Array.isArray(value)) {
        const parts = value.map((item) => toText(item).trim()).filter(Boolean);
        if (parts.length) return parts.join('; ');
        continue;
      }
      const text = toText(value).trim();
      if (text) return text;
    }
    return null;
  }

  /**
   * 2xx javob tanasida hamkor RAD ETGANINI bildirsa (`success: false`) —
   * sabab va (bo'lsa) tanadagi kod; aks holda `null`.
   */
  private partnerBodyRejection(
    raw: unknown,
  ): { message: string; status: number | null } | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const body = raw as Record<string, unknown>;
    const success = body.success;
    if (success !== false && toText(success).toLowerCase() !== 'false') {
      return null;
    }
    const reason =
      this.externalErrorMessage(body) ??
      this.externalBodySnippet(body).replace(/^: /, '');
    const status = Number(body.status);
    return {
      message: `${IntegrationServiceService.PARTNER_REJECTED_PREFIX}${reason}`,
      status: Number.isInteger(status) && status >= 400 ? status : null,
    };
  }

  /**
   * «ALLAQACHON SHU HOLATDA» — rad emas (2026-12-07, Lidershop).
   *
   * Lidershop buyurtmani bizga «Yetkazilmoqda» (1) holatida beradi. Bizning
   * birinchi «Kutilmoqda» (1) xabarimizga u `success:false` + «Buyurtma
   * holati allaqachon "Yetkazilmoqda" holatida» qaytaradi. Saytdagi holat biz
   * yubormoqchi bo'lgani bilan bir xil — lekin bu 4 urinishli xato bo'lib
   * panelda «rad etildi» ko'rinardi.
   *
   * FAQAT `waiting` uchun: yakuniy statusda (sotildi / bekor) «allaqachon»
   * ziddiyat bo'lishi mumkin («allaqachon bekor qilingan») — u yashirilmaydi.
   */
  private isAlreadyInStatus(action: string, message: string): boolean {
    if (action.toLowerCase() !== 'waiting') return false;
    return /allaqachon|already|уже/i.test(message);
  }

  /** Jurnal / navbatdagi "hamkor rad etdi" xabari boshi (migratsiya 261 ham). */
  private static readonly PARTNER_REJECTED_PREFIX =
    'hamkor rad etdi (javobda success=false): ';

  /**
   * Standart qiymat turi: faqat raqamlardan iborat satr (boshida 0 siz)
   * SON bo'lib ketadi, qolgani o'zgarmaydi.
   */
  private standardSyncValue(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    const text = value.trim();
    if (!/^(0|[1-9]\d*)$/.test(text)) return value;
    const asNumber = Number(text);
    return Number.isSafeInteger(asNumber) ? asNumber : value;
  }

  /** Javob tanasining qisqa parchasi (`: ...`), tana bo'sh bo'lsa `''`. */
  private externalBodySnippet(responseData: unknown, max = 300): string {
    if (responseData === null || responseData === undefined) return '';
    const raw =
      typeof responseData === 'string'
        ? responseData
        : JSON.stringify(responseData);
    const text = String(raw ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    return `: ${text.length > max ? `${text.slice(0, max)}…` : text}`;
  }

  /**
   * STATUS YUBORISH ENDPOINTIDAGI BUYURTMA ID (2026-12-03, Inhayat).
   *
   * Eski tizim (post_control_system) hujjati hamkorlarga
   * `/orders/{id}/status` yo'lini bergan va `{id}` o'rniga HAMKORNING
   * buyurtma ID'sini qo'ygan. Yangi tizimga ko'chganda bu almashtirish
   * tushib qolgan: so'rov tom ma'noda `/orders/{id}/status` ga ketardi va
   * hamkor hech bir buyurtmani yangilay olmasdi.
   *
   * Qo'llanadi: `{id}` (eski hujjat) va `{{kalit}}` (yangi shablonlar bilan
   * bir xil sintaksis; `{{id}}` / `{{external_order_id}}` — hamkor ID'si,
   * qolgani navbat payload'idan). Qiymat URL-kodlanadi — ID'dagi `/`, `?`,
   * `#` yo'lni buzmasin.
   */
  private renderStatusUpdateEndpoint(
    endpoint: string,
    externalOrderId: string,
    ctx: Record<string, unknown>,
  ): string {
    const encode = (value: unknown) => encodeURIComponent(toText(value));
    return endpoint
      .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) =>
        encode(
          key === 'id' || key === 'external_order_id'
            ? externalOrderId
            : ctx[key],
        ),
      )
      .replace(/\{id\}/g, encode(externalOrderId));
  }

  /**
   * Navbat urinishi yiqilganda — panel jurnaliga (`result.error`) va navbat
   * yozuviga (`last_error`, `last_response`) nima yozilishi.
   *
   * ⚠️ `RpcException` da tafsilot `.response` da EMAS, `getError()` da.
   * Ilgari `error.response` o'qilardi va u HAR DOIM `undefined` edi: prod'da
   * 700+ yiqilgan urinishning birortasida ham hamkor javobi saqlanmagan.
   *
   * Haqiqiy HTTP javobi bo'lsa xabar oldiga `HTTP <kod>:` qo'yiladi (matnda
   * kod allaqachon bo'lmasa) — operator 400 / 401 / 404 ni darhol ajratsin.
   * Tana katta bo'lishi mumkin (HTML xato sahifasi) — qisqartirib saqlanadi.
   */
  private describeSyncFailure(error: unknown): {
    message: string;
    response: Record<string, unknown> | null;
  } {
    const err = error as { message?: unknown; response?: unknown } | null;
    const raw =
      error instanceof RpcException ? error.getError() : err?.response;
    const info =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;

    const base =
      (typeof info?.message === 'string' && info.message.trim()) ||
      (typeof raw === 'string' && raw.trim()) ||
      (typeof err?.message === 'string' && err.message.trim()) ||
      'external status sync failed';
    const httpStatus = Number(info?.http_status) || null;
    const message =
      httpStatus && !base.includes(String(httpStatus))
        ? `HTTP ${httpStatus}: ${base}`
        : base;

    if (!info) {
      return { message, response: null };
    }
    const limit = 2000;
    const data = info.data;
    const serialized =
      data === null || data === undefined
        ? ''
        : typeof data === 'string'
          ? data
          : JSON.stringify(data);
    return {
      message,
      response: {
        ...info,
        data:
          serialized.length > limit
            ? { truncated: true, preview: serialized.slice(0, limit) }
            : (data ?? null),
      },
    };
  }

  private async executeExternalRequest(input: ExternalRequestInput) {
    const integration = await this.findActiveBySlug(input.slug);
    const method = (input.method ?? 'POST').toUpperCase() as HttpMethod;
    const url = this.buildExternalUrl(
      input.base_url?.trim() || integration.api_url,
      input.endpoint,
    );
    const useAuth = input.use_auth ?? true;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(input.headers ?? {}),
    };

    const syncConfig = this.toSyncConfig(integration);
    const headerPrefix = syncConfig.auth?.header_prefix ?? 'Bearer';

    if (useAuth) {
      const token = await this.getValidToken(integration);
      if (token) {
        headers.Authorization = `${headerPrefix} ${token}`;
      }
    }

    try {
      const query =
        input.params && Object.keys(input.params).length > 0
          ? `?${new URLSearchParams(
              Object.entries(input.params).reduce<Record<string, string>>(
                (acc, [k, v]) => {
                  if (typeof v === 'undefined' || v === null) {
                    return acc;
                  }
                  acc[k] = toText(v);
                  return acc;
                },
                {},
              ),
            ).toString()}`
          : '';
      const finalUrl = `${url}${query}`;
      await this.assertOutboundUrlSafe(finalUrl);

      // Apply the (now-honoured) request timeout so a stalled provider can't
      // wedge the sync pipeline while holding the advisory lock. (Audit P1-11.)
      const timeoutMs = Math.min(
        Math.max(Number(input.timeout_ms ?? 0) || 15_000, 1_000),
        60_000,
      );
      const response = await this.outboundFetch(finalUrl, {
        method,
        headers,
        body:
          typeof input.body === 'undefined' || method === 'GET'
            ? undefined
            : JSON.stringify(input.body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const rawText = await response.text();
      const responseData =
        rawText && rawText.trim().length
          ? (() => {
              try {
                return JSON.parse(rawText);
              } catch {
                return rawText;
              }
            })()
          : null;

      if (!response.ok) {
        if (response.status === 401) {
          this.clearTokenCache(integration.id);
        }
        /**
         * ⚠️ JAVOB TANASI YO'QOLMASIN (2026-12-03, Alion). Ilgari hamkor
         * `message` maydonisiz javob qaytarsa, faqat "status 400" yozilardi
         * va SABAB (tana) hech qayerda qolmasdi — navbat yozuviga ham, logga
         * ham. Endi tananing qisqa parchasi xabarga qo'shiladi. `http_status`
         * — haqiqiy HTTP javobi bo'lganini tarmoq xatosidan (502) ajratadi.
         */
        throw new RpcException({
          ...errorRes(
            this.externalErrorMessage(responseData) ??
              `External request failed with status ${response.status}${this.externalBodySnippet(responseData)}`,
            response.status,
            responseData,
          ),
          http_status: response.status,
        });
      }

      return successRes({
        integration: {
          id: integration.id,
          slug: integration.slug,
          name: integration.name,
        },
        request: {
          method,
          url: finalUrl,
        },
        raw: responseData,
        data: this.extractPath(responseData, input.response_path),
      });
    } catch (error: any) {
      if (error instanceof RpcException) {
        throw error;
      }

      const message = error?.message ?? 'External request failed';
      throw new RpcException(errorRes(String(message), 502));
    }
  }

  async createIntegration(dto: Partial<ExternalIntegration>) {
    const name = String(dto.name ?? '').trim();
    const slug = String(dto.slug ?? this.slugify(name)).trim();
    if (!slug) {
      this.badRequest('slug is required');
    }

    const existing = await this.integrationRepo.findOne({
      where: { slug, isDeleted: false },
    });
    if (existing) {
      this.badRequest('integration slug already exists');
    }

    /**
     * CRM ULAGICHI (amoCRM / Bitrix24). Manzil CRM sozlamasidan olinadi
     * (Bitrix24 havolasining sirsiz qismi), rol va toifa — `source` / `crm`.
     */
    const crmInput = (dto as { crm_config?: unknown }).crm_config;
    const crmConfig =
      crmInput !== undefined && crmInput !== null
        ? this.buildCrmConfig(crmInput, null)
        : null;

    /**
     * 2-XIL YETKAZUVCHI SHABLONI (2026-12-03). `ldg` / `elchi_standard`
     * tanlansa operator faqat kalit, tenant (LDG), jo'natuvchi, haq va sinov
     * rejimini kiritadi; qolgani (manzil, status lug'ati, imzo sarlavhalari,
     * webhook sekreti) shablondan to'ldiriladi.
     */
    const dispatchConfig = this.normalizeDispatchConfigOrFail(
      dto.dispatch_config,
      null,
    );
    const template = dispatchTemplateOf(dispatchConfig);
    if (template !== 'custom') {
      const role = (dto as any).role;
      if (role !== undefined && role !== null && role !== 'carrier') {
        this.badRequest(
          `"${template}" shabloni faqat yetkazuvchi (role=carrier) uchun`,
        );
      }
    }

    if (crmConfig && template !== 'custom') {
      this.badRequest(
        "CRM ulagichi va yetkazuvchi shabloni bitta ulanishda bo'lmaydi",
      );
    }

    const baseUrl = String(
      (dto as any).base_url ??
        dto.api_url ??
        crmConfig?.base_url ??
        (template === 'ldg' ? LDG_DEFAULT_API_URL : ''),
    ).trim();
    if (!baseUrl) {
      this.badRequest('base_url is required');
    }

    const status = this.normalizeStatus(
      (dto as any).status ?? (dto.is_active === false ? 'inactive' : 'active'),
    );
    const integrationType = this.normalizeType((dto as any).type);

    const credentialsInput =
      ((dto as any).credentials && typeof (dto as any).credentials === 'object'
        ? ((dto as any).credentials as Record<string, unknown>)
        : null) ?? {};
    const authType =
      String(
        dto.auth_type ??
          (credentialsInput.auth_type as string | undefined) ??
          (credentialsInput.api_key ? 'api_key' : 'login'),
      ).toLowerCase() === 'login'
        ? 'login'
        : 'api_key';
    const apiKey =
      dto.api_key ?? (credentialsInput.api_key as string | undefined) ?? null;
    const apiSecret =
      dto.api_secret ??
      (credentialsInput.api_secret as string | undefined) ??
      null;
    const username =
      dto.username ?? (credentialsInput.username as string | undefined) ?? null;
    const password =
      dto.password ?? (credentialsInput.password as string | undefined) ?? null;
    const authUrl =
      dto.auth_url ?? (credentialsInput.auth_url as string | undefined) ?? null;
    const mergedCredentials = {
      ...credentialsInput,
      ...(apiKey ? { api_key: apiKey } : {}),
      ...(apiSecret ? { api_secret: apiSecret } : {}),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(authUrl ? { auth_url: authUrl } : {}),
      auth_type: authType,
    };

    // Defense-in-depth: reject private/loopback/metadata targets at config time,
    // not only at request time, and bound the free-form JSON config blobs.
    await this.assertOutboundUrlSafe(baseUrl);
    if (authUrl) {
      await this.assertOutboundUrlSafe(authUrl);
    }
    this.assertSafeConfigFields(dto as Record<string, unknown>);
    this.assertInboundOrderConfig(dto as Record<string, unknown>);
    if (dispatchConfig?.sandbox_api_url) {
      await this.assertOutboundUrlSafe(dispatchConfig.sandbox_api_url);
    }
    const webhookDefaults = defaultWebhookSettings(template);
    // Shablonli ulanish: sekret berilmasa YARATILADI (faqat shu javobda ochiq).
    const providedSecret =
      String(
        (dto as { webhook_secret?: string | null }).webhook_secret ?? '',
      ).trim() || null;
    const generatedSecret =
      template !== 'custom' && !providedSecret ? generateWebhookSecret() : null;
    const courierRole =
      template !== 'custom' ? 'carrier' : this.normalizeRole((dto as any).role);
    if (
      ((dto as any).courier_user_id ?? (dto as any).courier) !== undefined &&
      ((dto as any).courier_user_id ?? (dto as any).courier) !== null &&
      courierRole !== 'carrier'
    ) {
      this.badRequest(
        "Kuryer faqat yetkazuvchi (role=carrier) ulanishga bog'lanadi",
      );
    }

    const entity = this.integrationRepo.create({
      name: name || slug,
      slug,
      type: integrationType,
      role: crmConfig ? 'source' : courierRole,
      category: crmConfig
        ? 'crm'
        : this.normalizeCategory(
            (dto as any).category ??
              (template !== 'custom' ? 'cargo' : undefined),
          ),
      integration_mode: this.normalizeIntegrationMode(
        (dto as any).integration_mode ??
          (template === 'elchi_standard'
            ? 'spec'
            : template === 'ldg'
              ? 'adapter'
              : undefined),
      ),
      base_url: baseUrl,
      credentials: this.normalizeCredentialsForStorage(mergedCredentials),
      status,
      api_url: baseUrl,
      api_key: this.encryptCredential(apiKey),
      api_secret: this.encryptCredential(apiSecret),
      auth_type: authType,
      auth_url: authUrl,
      username,
      password: this.encryptCredential(password),
      market_id: dto.market_id ?? null,
      is_active: status === 'active',
      field_mapping: dto.field_mapping ?? null,
      status_mapping: dto.status_mapping ?? null,
      status_sync_config: dto.status_sync_config ?? null,

      /*
        KIRUVCHI WEBHOOK VA JO'NATISH SOZLAMALARI.

        ⚠️ ILGARI BU MAYDONLAR YARATISHDA UMUMAN YOZILMASDI. Entity'da ustun
        bor, kod ularni o'qiydi (`receiveWebhook`, `dispatchShipment`), lekin
        `createIntegration` ularni tushirib qoldirardi va gateway DTO'sida
        ham yo'q edi. Natija: yangi ulanish har doim webhook'siz va
        dispatch'siz tug'ilardi — uchta funksiya jimgina o'lik edi.

        ⚠️ `webhook_secret` SHIFRLANADI. Xom saqlansa `receiveWebhook` dagi
        `decryptCredential` uni o'qiy olmaydi va har kiruvchi webhook 401
        bo'lardi — sababi esa hech qayerda ko'rinmasdi.
      */
      webhook_secret: this.encryptCredential(
        generatedSecret ??
          (dto as { webhook_secret?: string | null }).webhook_secret ??
          null,
      ),
      // Rotatsiya oynasi TIZIM tomonidan boshqariladi — yaratishda bo'sh.
      webhook_secret_previous: null,
      webhook_secret_previous_at: null,
      webhook_signature_header:
        dto.webhook_signature_header ??
        webhookDefaults?.webhook_signature_header ??
        null,
      webhook_signature_prefix: dto.webhook_signature_prefix ?? null,
      webhook_algorithm:
        dto.webhook_algorithm ?? webhookDefaults?.webhook_algorithm ?? null,
      webhook_id_header:
        dto.webhook_id_header ?? webhookDefaults?.webhook_id_header ?? null,
      inbound_status_mapping:
        dto.inbound_status_mapping ??
        defaultInboundStatusMapping(template) ??
        null,
      webhook_payload_paths:
        dto.webhook_payload_paths ??
        webhookDefaults?.webhook_payload_paths ??
        null,
      dispatch_config: dispatchConfig,
      courier_user_id: null,
      inbound_order_config: dto.inbound_order_config ?? null,
      payment_config: dto.payment_config ?? null,
      crm_config: crmConfig,

      last_sync_at: null,
      total_synced_orders: 0,
    });

    this.assertInboundOrderPrereqs(entity);

    // Kuryer — HAMMA tekshiruvdan KEYIN (oddiy xatoda kuryer yaratilmaydi),
    // ulanish yozilishidan OLDIN (yozuv yiqilsa yangi kuryer o'chiriladi).
    const courierLink = await this.resolveCourierLink(dto, entity.name, null);
    if (courierLink) {
      entity.courier_user_id = courierLink.courier_user_id;
      entity.courier_linked_at = new Date();
    }

    let saved: ExternalIntegration;
    try {
      saved = await this.integrationRepo.save(entity);
    } catch (error) {
      if (courierLink?.created) {
        await this.carrierAccounts
          ?.compensateLinkedCourier(
            courierLink.courier_user_id,
            entity.name,
            asRequester((dto as Record<string, unknown>).requester),
          )
          .catch(() => undefined);
      }
      if (this.isUniqueViolation(error)) {
        this.conflict(
          "Ulanish yozilmadi: slug yoki kuryer allaqachon boshqa ulanishda — qayta urinib ko'ring",
        );
      }
      throw error;
    }
    this.invalidateLinkedCarrierCache();
    const [enriched] = await this.attachMarkets([saved as any]);

    // Never log credentials/api keys — only non-secret identity of the row.
    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: String(saved.id),
      action: ActivityAction.CREATED,
      new_value: {
        name: saved.name,
        slug: saved.slug,
        type: saved.type,
        status: saved.status,
        is_active: saved.is_active,
      },
      metadata: {
        market_id: saved.market_id ?? null,
        provider: saved.slug,
        dispatch_template: template,
        courier_user_id: saved.courier_user_id ?? null,
        courier_created: courierLink?.created === true,
      },
      ...this.auditActor((dto as any)?.requester),
    });

    return successRes(
      {
        ...this.sanitizeIntegrationRow(enriched),
        ...(courierLink
          ? {
              courier_name: courierLink.name,
              courier_created: courierLink.created,
            }
          : {}),
        // Faqat SHU javobda — keyin hech qachon ko'rsatilmaydi (rotate bilan yangisi).
        ...(generatedSecret ? { webhook_secret: generatedSecret } : {}),
      },
      201,
      'integration created',
    );
  }

  async findAllIntegrations(query?: FindAllIntegrationsQuery) {
    const where: Record<string, unknown> = { isDeleted: false };

    const normalizedStatus = String(query?.status ?? '').toLowerCase();
    if (normalizedStatus === 'active') {
      where.is_active = true;
    } else if (normalizedStatus === 'inactive') {
      where.is_active = false;
    } else if (typeof query?.is_active !== 'undefined') {
      if (typeof query.is_active === 'boolean') {
        where.is_active = query.is_active;
      } else {
        where.is_active = ['true', '1', 'yes'].includes(
          String(query.is_active).toLowerCase(),
        );
      }
    }

    /**
     * Rol/kategoriya filtri — UI ulanishlarni rol guruhlariga ajratadi.
     * Noma'lum qiymat normalizatorda eng ehtimolli rolga tushib, "hech narsa
     * topilmadi" degan chalkash natija bermasligi uchun XOM qiymat bilan
     * filtrlanadi: operator nima yozgan bo'lsa shuni qidiradi.
     */
    if (query?.role) {
      where.role = String(query.role).toLowerCase().trim();
    }
    if (query?.category) {
      where.category = String(query.category).toLowerCase().trim();
    }

    if (query?.market_id) {
      where.market_id = query.market_id;
    }

    const fromDate = query?.from_date ? new Date(query.from_date) : undefined;
    const toDate = query?.to_date ? new Date(query.to_date) : undefined;
    if (fromDate && Number.isNaN(fromDate.getTime())) {
      this.badRequest('from_date is invalid');
    }
    if (toDate && Number.isNaN(toDate.getTime())) {
      this.badRequest('to_date is invalid');
    }
    if (fromDate && toDate) {
      if (fromDate > toDate) {
        this.badRequest('from_date must be <= to_date');
      }
      where.createdAt = Between(fromDate, toDate);
    } else if (fromDate) {
      where.createdAt = Between(fromDate, new Date());
    } else if (toDate) {
      where.createdAt = Between(new Date(0), toDate);
    }

    // Qidiruv limitlari (2026-11-27): ilgari «Integratsiya nomi bo'yicha qidirish» faqat yuklangan sahifa ichida
    // edi (sukut 10 ta) — 11-integratsiya topilmasdi. Endi nomi yoki slug'i bo'yicha serverda, sahifalashdan oldin.
    const search = String(query?.search ?? '').trim();
    const pattern = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const whereClause = search
      ? [
          { ...where, name: ILike(pattern) },
          { ...where, slug: ILike(pattern) },
        ]
      : where;

    const hasPagination =
      typeof query?.page !== 'undefined' || typeof query?.limit !== 'undefined';
    const page = Math.max(1, Number(query?.page ?? 1));
    const limit = Math.min(200, Math.max(1, Number(query?.limit ?? 10)));
    if (!Number.isFinite(page) || !Number.isFinite(limit)) {
      this.badRequest('page and limit must be numbers');
    }

    if (!hasPagination) {
      const rows = await this.integrationRepo.find({
        where: whereClause,
        order: { createdAt: 'DESC' },
      });
      const enriched = await this.attachMarketsAndImports(rows as any);
      return successRes(this.sanitizeIntegrationRows(enriched as any[]));
    }

    const [items, total] = await this.integrationRepo.findAndCount({
      where: whereClause,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    const enriched = await this.attachMarketsAndImports(items as any);
    const sanitizedItems = this.sanitizeIntegrationRows(enriched as any[]);
    const {
      items: itemsWithoutMarket,
      market,
      markets,
    } = this.extractMarketsFromItems(sanitizedItems);

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const rows = {
      items: itemsWithoutMarket,
      market,
      markets,
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };

    return successRes(rows);
  }

  async findIntegrationById(id: string) {
    const row = await this.integrationRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!row) {
      this.notFound('integration not found');
    }
    const [enriched] = await this.attachMarketsAndImports([row as any]);
    const view = this.sanitizeIntegrationRow(enriched);
    /**
     * 2-xil yetkazuvchi sahifasi (dizayn `carrier2-detail`): bog'langan kuryer
     * (ism, kompaniya haqi = tarif) va posilka KPI'lari. Fail-soft.
     */
    if (
      row.courier_user_id ||
      dispatchTemplateOf(row.dispatch_config) !== 'custom'
    ) {
      const [courier, summary] = await Promise.all([
        this.linkedCourierView(row.courier_user_id).catch(() => null),
        this.dispatchSummary(String(row.id)).catch(() => null),
      ]);
      view.linked_courier = courier;
      view.dispatch_summary = summary;
    }
    return successRes(view);
  }

  async updateIntegration(id: string, dto: Partial<ExternalIntegration>) {
    const row = await this.integrationRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!row) {
      this.notFound('integration not found');
    }

    if (dto.slug && dto.slug !== row.slug) {
      const exists = await this.integrationRepo.findOne({
        where: { slug: dto.slug, isDeleted: false },
      });
      if (exists) {
        this.badRequest('integration slug already exists');
      }
    }

    // Snapshot only non-secret fields BEFORE mutating — credentials/api keys
    // must never reach the audit log.
    const auditSnapshot = (
      r: ExternalIntegration,
    ): Record<string, unknown> => ({
      name: r.name,
      slug: r.slug,
      type: r.type,
      base_url: r.base_url,
      api_url: r.api_url,
      status: r.status,
      is_active: r.is_active,
      auth_type: r.auth_type,
      market_id: r.market_id ?? null,
      courier_user_id: r.courier_user_id ?? null,
      dispatch_template: dispatchTemplateOf(r.dispatch_config),
    });
    const before = auditSnapshot(row);
    /**
     * Eski shifrlangan sekret — `Object.assign` uni ustiga yozib yuborishidan
     * OLDIN saqlab qolinadi (rotatsiya oynasi uchun kerak).
     */
    const before_webhook_secret = row.webhook_secret;
    /**
     * 2-xil yetkazuvchi: shablon sozlamasi mavjudining USTIGA yoziladi
     * (`normalizeDispatchConfig`), kuryer bog'lash alohida tekshiriladi —
     * `Object.assign` ularni xom holida yozmasin.
     */
    const beforeDispatchConfig = row.dispatch_config;
    const beforeCourierId = row.courier_user_id ?? null;
    const courierPatch: Record<string, unknown> = {};
    if (
      (dto as any).courier_user_id !== undefined ||
      (dto as any).courier !== undefined
    ) {
      courierPatch.courier_user_id = (dto as any).courier_user_id;
      courierPatch.courier = (dto as any).courier;
      courierPatch.requester = (dto as any).requester;
    }
    {
      const rest = { ...(dto as Record<string, unknown>) };
      delete rest.courier_user_id;
      delete rest.courier;
      dto = rest;
    }
    if (
      (dto as Record<string, unknown>).status_sync_config !== undefined &&
      (dto as Record<string, unknown>).status_sync_config !== null
    ) {
      dto = {
        ...dto,
        status_sync_config: this.mergeSyncConfig(
          row.status_sync_config,
          (dto as Record<string, unknown>).status_sync_config,
        ),
      } as Partial<ExternalIntegration>;
    }

    /**
     * CRM ULAGICHI — `Object.assign` XOM qiymatni (ochiq kalit bilan)
     * yozib yubormasin: avval tekshirib shifrlanadi, keyin qo'yiladi.
     * Qismlab birlashtiriladi (kalit berilmasa — saqlangani qoladi);
     * `null` — CRM ulagichini olib tashlash.
     */
    const crmInput = (dto as { crm_config?: unknown }).crm_config;
    let nextCrmConfig: ExternalIntegration['crm_config'] | undefined;
    if (crmInput !== undefined) {
      nextCrmConfig =
        crmInput === null
          ? null
          : this.buildCrmConfig(crmInput, row.crm_config);
      dto = { ...dto };
      delete (dto as { crm_config?: unknown }).crm_config;
    }

    Object.assign(row, dto);
    if ((dto as Record<string, unknown>).dispatch_config !== undefined) {
      row.dispatch_config =
        (dto as Record<string, unknown>).dispatch_config === null
          ? null
          : this.normalizeDispatchConfigOrFail(
              (dto as Record<string, unknown>).dispatch_config,
              beforeDispatchConfig,
            );
    }
    const updatedTemplate = dispatchTemplateOf(row.dispatch_config);
    let generatedSecret: string | null = null;
    if (updatedTemplate !== 'custom') {
      if (
        row.role &&
        row.role !== 'carrier' &&
        (dto as any).role !== undefined
      ) {
        this.badRequest(
          `"${updatedTemplate}" shabloni faqat yetkazuvchi (role=carrier) uchun`,
        );
      }
      // Shablonga o'tkazilganda bo'sh joylar shablondan to'ldiriladi
      // (operator yozgan qiymat USTIGA yozilmaydi).
      const defaults = defaultWebhookSettings(updatedTemplate);
      row.webhook_signature_header ??=
        defaults?.webhook_signature_header ?? null;
      row.webhook_id_header ??= defaults?.webhook_id_header ?? null;
      row.webhook_algorithm ??= defaults?.webhook_algorithm ?? null;
      row.webhook_payload_paths ??= defaults?.webhook_payload_paths ?? null;
      if (
        !row.inbound_status_mapping ||
        !Object.keys(row.inbound_status_mapping).length
      ) {
        row.inbound_status_mapping =
          defaultInboundStatusMapping(updatedTemplate);
      }
      if (
        !before_webhook_secret &&
        (dto as { webhook_secret?: unknown }).webhook_secret === undefined
      ) {
        generatedSecret = generateWebhookSecret();
        (dto as { webhook_secret?: string }).webhook_secret = generatedSecret;
      }
    }
    if (row.dispatch_config?.sandbox_api_url) {
      await this.assertOutboundUrlSafe(row.dispatch_config.sandbox_api_url);
    }

    if (nextCrmConfig !== undefined) {
      row.crm_config = nextCrmConfig;
      if (nextCrmConfig) {
        row.role = 'source';
        row.category = 'crm';
        if (
          typeof (dto as any).base_url === 'undefined' &&
          typeof dto.api_url === 'undefined' &&
          nextCrmConfig.base_url
        ) {
          row.base_url = nextCrmConfig.base_url;
          row.api_url = nextCrmConfig.base_url;
        }
      }
    }

    /**
     * Rol/kategoriya/rejim — `Object.assign`dan KEYIN normallashtiriladi.
     *
     * `Object.assign` xom qiymatni to'g'ridan-to'g'ri yozadi, ya'ni
     * "Marketplace" yoki "CARRIER" kabi yozuv bazaga o'sha holida tushib,
     * filtr va UI guruhlash buzilardi. Faqat BERILGAN maydon tegiladi —
     * berilmasa mavjud qiymat saqlanadi.
     */
    if ((dto as any).role !== undefined) {
      row.role = this.normalizeRole((dto as any).role);
    }
    if ((dto as any).category !== undefined) {
      row.category = this.normalizeCategory((dto as any).category);
    }
    if ((dto as any).integration_mode !== undefined) {
      row.integration_mode = this.normalizeIntegrationMode(
        (dto as any).integration_mode,
      );
    }
    if (typeof (dto as any).type !== 'undefined') {
      row.type = this.normalizeType((dto as any).type);
    }
    if (typeof (dto as any).base_url !== 'undefined') {
      const baseUrl = String((dto as any).base_url ?? '').trim();
      if (!baseUrl) {
        this.badRequest('base_url cannot be empty');
      }
      row.base_url = baseUrl;
      row.api_url = baseUrl;
    } else if (typeof dto.api_url !== 'undefined') {
      const apiUrl = String(dto.api_url ?? '').trim();
      if (!apiUrl) {
        this.badRequest('api_url cannot be empty');
      }
      row.api_url = apiUrl;
      row.base_url = apiUrl;
    }
    if (typeof (dto as any).status !== 'undefined') {
      row.status = this.normalizeStatus((dto as any).status);
      row.is_active = row.status === 'active';
    } else if (typeof dto.is_active !== 'undefined') {
      row.status = dto.is_active ? 'active' : 'inactive';
      row.is_active = Boolean(dto.is_active);
    }
    if (typeof (dto as any).credentials !== 'undefined') {
      const credentialsInput = ((dto as any).credentials ?? null) as Record<
        string,
        unknown
      > | null;
      row.credentials = this.normalizeCredentialsForStorage(credentialsInput);
      if (credentialsInput && typeof credentialsInput === 'object') {
        if (typeof credentialsInput.auth_type === 'string') {
          row.auth_type =
            credentialsInput.auth_type === 'login' ? 'login' : 'api_key';
        }
        if (typeof credentialsInput.api_key === 'string') {
          row.api_key = this.encryptCredential(credentialsInput.api_key);
        }
        if (typeof credentialsInput.api_secret === 'string') {
          row.api_secret = this.encryptCredential(credentialsInput.api_secret);
        }
        if (typeof credentialsInput.username === 'string') {
          row.username = credentialsInput.username;
        }
        if (typeof credentialsInput.password === 'string') {
          row.password = this.encryptCredential(credentialsInput.password);
        }
        if (typeof credentialsInput.auth_url === 'string') {
          row.auth_url = credentialsInput.auth_url;
        }
      }
    }
    /**
     * ESKI KALIT `credentials` JSON'IDA QOLMASIN (2026-12-06). Yaratishda
     * kalit ikki joyga yoziladi: `api_key` ustuni va `credentials.api_key`
     * (shifrlangan nusxa). Ilgari tahrirda faqat ustun almashardi — eski kalit
     * JSON'da saqlanib qolardi. Endi ustun bilan birga JSON'dagi nusxa ham
     * almashadi (bo'sh qiymat — ikkalasidan ham o'chiriladi).
     */
    const syncCredentialCopy = (
      key: 'api_key' | 'api_secret' | 'password',
      encrypted: string | null,
    ) => {
      const creds = row.credentials;
      if (!creds || typeof creds !== 'object' || !(key in creds)) return;
      const next = { ...creds };
      if (encrypted) next[key] = encrypted;
      else delete next[key];
      row.credentials = next;
    };
    if (typeof dto.api_key !== 'undefined') {
      row.api_key = this.encryptCredential(dto.api_key ?? null);
      syncCredentialCopy('api_key', row.api_key);
    }
    if (typeof dto.api_secret !== 'undefined') {
      row.api_secret = this.encryptCredential(dto.api_secret ?? null);
      syncCredentialCopy('api_secret', row.api_secret);
    }
    if (typeof dto.password !== 'undefined') {
      row.password = this.encryptCredential(dto.password ?? null);
      syncCredentialCopy('password', row.password);
    }

    /**
     * WEBHOOK SEKRETI — shifrlash + ROTATSIYA OYNASI.
     *
     * ⚠️ `Object.assign(row, dto)` yuqorida XOM qiymatni yozib qo'ygan bo'ladi.
     * Uni shu yerda shifrlangan qiymat bilan ALMASHTIRISH shart, aks holda
     * bazada ochiq sekret qolardi va `receiveWebhook` dagi
     * `decryptCredential` uni o'qiy olmay har webhookni 401 qilardi.
     *
     * ⚠️ ROTATSIYA: yangi sekret qo'yilganda ESKISI `webhook_secret_previous`
     * ga ko'chadi. Sabab — tashqi tizim sekretni bir zumda almashtira
     * olmaydi; oyna bo'lmasa almashtirish paytida kelgan har webhook
     * yo'qolardi. `verifyHmacSignature` ikkinchi sekretni ham sinaydi.
     *
     * `webhook_secret_previous` DTO'da ATAYLAB yo'q — u faqat shu yerda
     * to'ldiriladi, qo'lda kiritilmaydi.
     */
    if (
      typeof (dto as { webhook_secret?: unknown }).webhook_secret !==
      'undefined'
    ) {
      const raw = (dto as { webhook_secret?: string | null }).webhook_secret;
      const next = raw === null ? '' : String(raw).trim();
      if (next) {
        /**
         * ⚠️ SHIFRMATNLARNI SOLISHTIRIB BO'LMAYDI. `encryptCredential` har
         * safar tasodifiy IV ishlatadi (`randomBytes(16)`), ya'ni AYNI
         * sekret har safar BOSHQA shifrmatn beradi. Shifrmatnni solishtirsak
         * "o'zgardi" har doim rost bo'lib, oyna bekorga surilardi.
         *
         * Shu bois OCHIQ MATNLAR solishtiriladi.
         */
        const previousPlain = before_webhook_secret
          ? this.decryptCredential(before_webhook_secret)
          : null;
        if (previousPlain !== next) {
          row.webhook_secret_previous = before_webhook_secret;
          // ⚠️ Oyna FAQAT haqiqiy rotatsiyada ochiladi (eski sekret BOR edi) —
          // va `now()` dan boshlab muddatli (Q82QPgih). Birinchi marta sekret
          // qo'yilganda (eski yo'q) oyna ham, vaqt ham bo'lmaydi.
          row.webhook_secret_previous_at = before_webhook_secret
            ? new Date()
            : null;
        }
        row.webhook_secret = this.encryptCredential(next);
      } else {
        // Bo'sh satr — tozalash. Oyna ham yopiladi, aks holda o'chirilgan
        // sekret `previous` orqali ishlashda davom etardi.
        row.webhook_secret = null;
        row.webhook_secret_previous = null;
        row.webhook_secret_previous_at = null;
      }
    }
    if (typeof dto.auth_type !== 'undefined') {
      row.auth_type = dto.auth_type === 'login' ? 'login' : 'api_key';
    }
    // Re-validate the effective outbound URLs after the merge (config-time SSRF)
    // and bound any JSON config supplied in the update.
    if (row.api_url) {
      await this.assertOutboundUrlSafe(row.api_url);
    }
    if (row.auth_url) {
      await this.assertOutboundUrlSafe(row.auth_url);
    }
    this.assertSafeConfigFields(dto as Record<string, unknown>);
    this.assertInboundOrderConfig(dto as Record<string, unknown>);
    // Yakuniy holat bo'yicha — `Object.assign` dan KEYIN.
    this.assertInboundOrderPrereqs(row);

    // Kuryer: `null` — uzish; id — mavjud HQ kuryeri; `courier` — yangisi.
    let courierLink: {
      courier_user_id: string;
      name: string | null;
      created: boolean;
    } | null = null;
    if (Object.keys(courierPatch).length) {
      if (
        courierPatch.courier_user_id === null &&
        courierPatch.courier == null
      ) {
        row.courier_user_id = null;
        row.courier_linked_at = null;
      } else {
        if (row.role && row.role !== 'carrier') {
          this.badRequest(
            "Kuryer faqat yetkazuvchi (role=carrier) ulanishga bog'lanadi",
          );
        }
        if (
          courierPatch.courier == null &&
          idText(courierPatch.courier_user_id) === idText(beforeCourierId)
        ) {
          // O'zgarmagan — qayta tekshirilmaydi.
        } else {
          courierLink = await this.resolveCourierLink(
            courierPatch,
            row.name,
            String(row.id),
          );
          if (courierLink) {
            row.courier_user_id = courierLink.courier_user_id;
            row.courier_linked_at = new Date();
          }
        }
      }
    }

    let saved: ExternalIntegration;
    try {
      saved = await this.integrationRepo.save(row);
    } catch (error) {
      if (courierLink?.created) {
        await this.carrierAccounts
          ?.compensateLinkedCourier(
            courierLink.courier_user_id,
            row.name,
            asRequester(courierPatch.requester),
          )
          .catch(() => undefined);
      }
      if (this.isUniqueViolation(error)) {
        this.conflict(
          "Saqlanmadi: slug yoki kuryer allaqachon boshqa ulanishda — qayta urinib ko'ring",
        );
      }
      throw error;
    }
    this.invalidateLinkedCarrierCache();
    const [enriched] = await this.attachMarkets([saved as any]);

    await this.activityLog.logChange({
      entity_type: 'ExternalIntegration',
      entity_id: String(saved.id),
      action: ActivityAction.UPDATED,
      old_value: before,
      new_value: auditSnapshot(saved),
      metadata: { market_id: saved.market_id ?? null, provider: saved.slug },
      ...this.auditActor((dto as any)?.requester),
    });

    return successRes(
      {
        ...this.sanitizeIntegrationRow(enriched),
        ...(courierLink
          ? {
              courier_name: courierLink.name,
              courier_created: courierLink.created,
            }
          : {}),
        // Shablonga o'tkazilganda yaratilgan sekret — faqat shu javobda.
        ...(generatedSecret ? { webhook_secret: generatedSecret } : {}),
      },
      200,
      'integration updated',
    );
  }

  async deleteIntegration(
    id: string,
    requester?: { id?: string; roles?: string[] } | null,
  ) {
    const row = await this.integrationRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!row) {
      this.notFound('integration not found');
    }

    if (row.is_active) {
      this.badRequest('integration must be inactive before delete');
    }

    row.isDeleted = true;
    row.is_active = false;
    row.status = 'inactive';
    const saved = await this.integrationRepo.save(row);
    this.clearTokenCache(saved.id);
    this.invalidateLinkedCarrierCache();

    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: String(saved.id),
      action: ActivityAction.DELETED,
      old_value: { name: saved.name, slug: saved.slug, type: saved.type },
      ...this.auditActor(requester),
      metadata: { market_id: saved.market_id ?? null, provider: saved.slug },
    });

    return successRes({ id: saved.id }, 200, 'integration deleted');
  }

  /**
   * «ALOQANI SINASH» (`POST /integrations/:id/healthcheck`, `/test`).
   *
   * ⚠️ 2026-11-25 (ega): ishlab turgan sayt «xato» chiqardi. Sinov API'ning
   * BOSH manziliga `GET /` yuboradi, API'larda esa u yo'q — 404 «ulanmadi» deb
   * olinardi va muvaffaqiyat matni («healthcheck completed») qizil xabar bo'lib
   * chiqardi. Endi savol aniq: server javob beradimi, login o'tadimi, kalit
   * rad etilmaydimi.
   *
   *  - `endpoint` berilmasa (tugma): har qanday HTTP javob — server bor. Yiqilgan
   *    hisoblanadi: ulanib bo'lmadi, login o'tmadi, 401, 5xx; 403 — faqat login
   *    o'tmagan (kalitli) turda (login yangi token olgan bo'lsa bosh manzildagi
   *    403 kalit haqida hech narsa demaydi).
   *  - `endpoint` berilsa — avvalgidek qat'iy: faqat 2xx muvaffaqiyat.
   *  - SAYT (`category='site'`, 2026-12-17, Meya): kalit bosh manzilda emas,
   *    QR qidiruv yo'lida sinaladi — `siteHealthProbe` ga qarang.
   *
   * Login turida token DOIM yangi olinadi: keshdagi token bilan sinov
   * almashtirilgan parolni «ishlayapti» deb ko'rsatardi.
   */
  async healthcheckIntegration(input: {
    id?: string;
    slug?: string;
    endpoint?: string;
    method?: HttpMethod;
    use_auth?: boolean;
    timeout_ms?: number;
  }) {
    const id = String(input?.id ?? '').trim();
    const slug = String(input?.slug ?? '').trim();

    let integration: ExternalIntegration | null = null;
    if (id) {
      integration = await this.integrationRepo.findOne({
        where: { id, isDeleted: false },
      });
    } else if (slug) {
      integration = await this.integrationRepo.findOne({
        where: { slug, isDeleted: false },
      });
    }

    if (!integration) {
      this.notFound('integration not found');
    }

    const explicitEndpoint = String(input?.endpoint ?? '').trim();
    const probe = explicitEndpoint ? null : this.siteHealthProbe(integration);
    const method =
      probe?.method ?? ((input?.method ?? 'GET').toUpperCase() as HttpMethod);
    const url =
      probe?.url ??
      this.buildExternalUrl(integration.api_url, explicitEndpoint || '/');
    const isLogin = integration.auth_type === 'login';
    const useAuth = input?.use_auth ?? true;
    const startedAt = Date.now();
    const target = {
      id: integration.id,
      slug: integration.slug,
      name: integration.name,
      is_active: integration.is_active,
    };
    const details = (status: number | null, authVerified: boolean) => ({
      status,
      auth_verified: authVerified,
      response_time_ms: Date.now() - startedAt,
      method,
      url,
      /** Kalit qayerda sinaldi: `qr_search` — sayt QR yo'li, `base` — bosh manzil. */
      probe: probe ? ('qr_search' as const) : ('base' as const),
      integration: target,
    });
    const failed = (
      reason: IntegrationHealthReason,
      message: string,
      status: number | null,
      authVerified = false,
    ) =>
      errorRes(message, 502, {
        ok: false,
        reason,
        ...details(status, authVerified),
      });

    const headers: Record<string, string> = { ...(probe?.headers ?? {}) };
    let authVerified = false;
    if (useAuth) {
      try {
        if (isLogin) this.clearTokenCache(integration.id);
        const token = await this.getValidToken(integration);
        if (token) {
          const prefix =
            this.toSyncConfig(integration).auth?.header_prefix ?? 'Bearer';
          headers.Authorization = `${prefix} ${token}`;
          authVerified = isLogin;
        }
      } catch (error) {
        return failed(
          'auth_failed',
          `Login o'tmadi — login, parol yoki login manzilini tekshiring (${this.healthErrorText(error)})`,
          null,
        );
      }
    }

    await this.assertOutboundUrlSafe(url);
    const timeoutMs = Math.max(1000, input?.timeout_ms ?? 8000);
    let status: number;
    try {
      const response = await this.outboundFetch(url, {
        method,
        headers,
        ...(probe?.body !== undefined ? { body: probe.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
    } catch (error) {
      /**
       * QR yo'li boshqa sahifaga yo'naltirsa — ko'pincha kalitsiz so'rov
       * login sahifasiga ketgani (yoki yo'l noto'g'ri). «Aloqa bor» deyilmaydi.
       */
      if (error instanceof SsrfRedirectBlockedError && probe) {
        return failed(
          'endpoint_failed',
          "QR yo'li boshqa sahifaga yo'naltirdi — kalit yoki QR yo'li noto'g'ri bo'lishi mumkin",
          null,
          authVerified,
        );
      }
      // Yo'naltirish (bosh manzil → hujjat sahifasi) — server javob berdi;
      // unga ergashilmaydi (SSRF), sinov uchun shu yetarli.
      if (error instanceof SsrfRedirectBlockedError && !explicitEndpoint) {
        return successRes(
          { ok: true, reason: null, ...details(null, authVerified) },
          200,
          'Aloqa bor',
        );
      }
      const timedOut =
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError');
      return failed(
        timedOut ? 'timeout' : 'unreachable',
        timedOut
          ? `Sayt ${Math.round(timeoutMs / 1000)} soniyada javob bermadi`
          : `Saytga ulanib bo'lmadi (${this.healthErrorText(error)})`,
        null,
        authVerified,
      );
    }

    /**
     * 403: bosh manzilda login o'tgan bo'lsa kalit haqida hech narsa demaydi;
     * QR yo'lida esa — shu yo'lga ruxsat yo'q, ya'ni kalit yaramaydi.
     */
    if (status === 401 || (status === 403 && (!authVerified || probe))) {
      return failed(
        'auth_rejected',
        `Sayt kirish kalitini qabul qilmadi (HTTP ${status})`,
        status,
        authVerified,
      );
    }
    if (status >= 500) {
      return failed(
        'server_error',
        `Saytning o'zida xato (HTTP ${status})`,
        status,
        authVerified,
      );
    }
    if (probe && status === 405) {
      return failed(
        'endpoint_failed',
        `QR yo'li ${method} so'rovini qabul qilmadi (HTTP 405) — QR sozlamasidagi usulni tekshiring`,
        status,
        authVerified,
      );
    }
    if (explicitEndpoint && (status < 200 || status >= 300)) {
      return failed(
        'endpoint_failed',
        `So'ralgan manzil xato qaytardi (HTTP ${status})`,
        status,
        authVerified,
      );
    }
    return successRes(
      { ok: true, reason: null, ...details(status, authVerified) },
      200,
      'Aloqa bor',
    );
  }

  /** Sayt kalitini sinashda yuboriladigan soxta QR — hech bir buyurtmaga mos emas. */
  static readonly SITE_HEALTH_PROBE_QR = 'ELCHI-ALOQA-SINOVI';

  /**
   * SAYT «KIRISH» SINOVI — QR QIDIRUV YO'LIDA (2026-12-17, Meya).
   *
   * ⚠️ Bosh manzildagi `GET /` kalitni tekshirmaydi: ko'p saytda u yerda yo'l
   * yo'q va javob kalitga bog'liq emas. Meya
   * (`…/integrations/elchi_pochta/5/`) u yerda kalit bilan ham, kalitsiz ham
   * `401 {"ok":false}` qaytaradi — to'g'ri kalit «Sayt kirish kalitini qabul
   * qilmadi» deb chiqardi.
   *
   * Endi saytning O'Z QR yo'liga (`external_search`: yo'l, usul, maydon,
   * shablon, sarlavhalar — `searchByQr` bilan bir xil) soxta QR yuboriladi:
   * 401/403 — kalit yaramaydi; «topilmadi» (404, 400, `success:false`) —
   * kalit o'tdi. Soxta QR hech bir buyurtmaga mos emas, saytda hech narsa
   * o'zgarmaydi.
   *
   * `null` — sayt emas yoki QR so'rovi kalitsiz (`use_auth: false`):
   * avvalgidek bosh manzil sinaladi.
   */
  private siteHealthProbe(integration: ExternalIntegration): {
    method: HttpMethod;
    url: string;
    headers: Record<string, string>;
    body?: string;
  } | null {
    if (integration.category !== 'site') return null;
    const search = this.toSyncConfig(integration).external_search ?? {};
    if (search.use_auth === false) return null;

    const qr = IntegrationServiceService.SITE_HEALTH_PROBE_QR;
    const method = (search.method ?? 'POST').toUpperCase() as HttpMethod;
    const qrField = toText(search.qr_field).trim() || 'qr_code';
    const endpoint =
      toText(search.endpoint).trim() ||
      this.defaultQrSearchEndpoint(integration);
    const context = { qr_code: qr };
    const fromTemplate = (template?: Record<string, unknown>) =>
      (this.interpolate(template ?? {}, context) as Record<string, unknown>) ??
      {};
    const url = this.buildExternalUrl(integration.api_url, endpoint);

    if (method === 'GET') {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries({
        ...fromTemplate(search.query_template),
        [qrField]: qr,
      })) {
        if (value !== undefined && value !== null) {
          query.set(key, toText(value));
        }
      }
      return {
        method,
        url: `${url}${url.includes('?') ? '&' : '?'}${query.toString()}`,
        headers: { ...(search.headers ?? {}) },
      };
    }
    return {
      method,
      url,
      headers: {
        'Content-Type': 'application/json',
        ...(search.headers ?? {}),
      },
      body: JSON.stringify({
        ...fromTemplate(search.body_template),
        [qrField]: qr,
      }),
    };
  }

  /** Sinov xabari uchun qisqa sabab (login xatosining ichki takrori olinadi). */
  private healthErrorText(error: unknown): string {
    const rpc = error instanceof RpcException ? error.getError() : null;
    const message =
      rpc && typeof rpc === 'object'
        ? (rpc as { message?: unknown }).message
        : error instanceof Error
          ? error.message
          : null;
    const raw = typeof message === 'string' ? message.trim() : '';
    const text = raw.replace(/^(Integration login failed:\s*)+/i, '').trim();
    return (text || "noma'lum sabab").slice(0, 160);
  }

  async externalRequest(input: ExternalRequestInput) {
    if (input?.endpoint) {
      const integration = await this.findActiveBySlug(input.slug);
      this.assertIntegrationHostEndpoint(integration, input.endpoint);
    }
    return this.executeExternalRequest(input);
  }

  /**
   * MIJOZ BERGAN ENDPOINT FAQAT ULANISH HOSTIGA (2026-12-03).
   *
   * `search-by-qr` va `:slug/request` registratorga ham ochiq va `endpoint`
   * ni so'rovdan oladi. To'liq manzil (`https://boshqa-host/...`) berilsa,
   * so'rov saytning KALITI yoki TOKENI bilan o'sha hostga ketardi — ya'ni
   * registrator sayt kalitini istalgan serverga yubora olardi. Endi to'liq
   * manzil faqat ulanishning o'z hostida (API manzili bilan bir xil origin)
   * qabul qilinadi; nisbiy yo'l avvalgidek.
   */
  private assertIntegrationHostEndpoint(
    integration: ExternalIntegration,
    endpoint: string,
  ): void {
    const raw = toText(endpoint).trim();
    if (!/^https?:\/\//i.test(raw)) return;
    const base = toText(integration.api_url || integration.base_url).trim();
    let same = false;
    try {
      same = !!base && new URL(raw).origin === new URL(base).origin;
    } catch {
      same = false;
    }
    if (!same) {
      this.badRequest(
        "endpoint faqat ulanishning o'z manzilida bo'lishi mumkin (nisbiy yo'l yoki API manzili bilan bir xil host)",
      );
    }
  }

  /**
   * QR QIDIRUV STANDART YO'LI — Beepost hujjati va Courier API:
   * `POST {api_url}/qrorder/find`. API manzilining o'zi shu bilan tugasa —
   * to'liq manzil (yo'l ikki marta qo'shilmasin). Ilgari endpoint
   * sozlanmagan saytda backend 400 berardi va frontend o'zi `/qrorder/find`
   * ni yuborishga majbur edi.
   */
  /**
   * `searchByQr` javobidan saytning buyurtmasini ochadi.
   *
   * ⚠️ Ilgari `scan-intake` `successRes` qobig'ini (`{ integration, request,
   * raw, data }`) buyurtma deb olardi va har skan `phone_missing` bilan
   * o'tib ketardi. Qatlamlar: `successRes.data` → `{ data }` (response_path
   * qo'llangan qiymat) → saytning o'z qobig'i `{ success, msg, data }`
   * (Courier API / Beepost). `success:false` — topilmadi.
   */
  private unwrapSiteOrderResponse(found: unknown): unknown {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      !!v && typeof v === 'object' && !Array.isArray(v);
    let value: unknown =
      isRecord(found) && 'data' in found ? found.data : found;
    if (isRecord(value) && 'raw' in value && 'data' in value) {
      value = value.data;
    }
    for (let depth = 0; depth < 3 && isRecord(value); depth += 1) {
      if (value.success === false) return null;
      const looksLikeOrder = 'id' in value || 'phone' in value;
      if (looksLikeOrder || !('data' in value)) break;
      value = value.data;
    }
    return value ?? null;
  }

  /**
   * `status_sync_config` YANGILANISHI — QISMLAB BIRLASHTIRISH (2026-12-03).
   *
   * Ilgari `Object.assign` butun obyektni almashtirardi: Sozlamalarda faqat
   * status yo'li saqlansa, API orqali qo'yilgan `external_search` (QR
   * qidiruv) va `auth` (token yo'li) jimgina o'chib ketardi. Endi har bir
   * ma'lum qism (`auth`, `external_search`, `external_update`,
   * `status_query`) o'z kalitlari bo'yicha birlashtiriladi; qolgan yuqori
   * kalitlar (`enabled`, `skip_actions`) almashtiriladi. Qismni o'chirish
   * uchun `null` yuboriladi.
   */
  private mergeSyncConfig(current: unknown, patch: unknown): unknown {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      !!v && typeof v === 'object' && !Array.isArray(v);
    if (!isRecord(patch)) return patch;
    const base: Record<string, unknown> = isRecord(current)
      ? { ...current }
      : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete base[key];
      } else if (
        ['auth', 'external_search', 'external_update', 'status_query'].includes(
          key,
        ) &&
        isRecord(value) &&
        isRecord(base[key])
      ) {
        base[key] = { ...base[key], ...value };
      } else {
        base[key] = value;
      }
    }
    return base;
  }

  private defaultQrSearchEndpoint(integration: ExternalIntegration): string {
    const base = toText(integration.api_url || integration.base_url).trim();
    return /\/qrorder\/find\/?$/i.test(base) ? base : '/qrorder/find';
  }

  /**
   * SKANERLAB QABUL QILISH — kichik saytlar uchun ODDIY yo'l.
   *
   * NEGA SHUNDAY. Kichik saytlar (Donoxon kabi) webhook qurmaydi va bizga
   * buyurtma yubormaydi. Ular oddiy: posilkada QR bor, biz o'sha QR bo'yicha
   * ularning API'sidan buyurtmani so'raymiz. Operator skanerlaydi — buyurtma
   * tizimga tushadi. PCS'da aynan shu naqsh (Adosh) ishlab turadi.
   *
   * ZANJIR: QR → saytning API'si → maydon xaritasi → buyurtma.
   *
   * ⚠️ ILGARI ZANJIR UZUQ EDI (audit EI-01). `search-by-qr` FAQAT ma'lumot
   * olib kelardi, buyurtma yaratmasdi; `receiveExternalOrders` esa JWT
   * ortida turgan alohida endpoint edi. Ya'ni operator uchun ishlaydigan
   * yo'l yo'q edi — Swagger'dan qo'lda JSON tashlash kerak bo'lardi.
   *
   * ⚠️ BIR SO'ROV = BIR POSILKA. Skaner har posilkani alohida o'qiydi va
   * har biri darhol tizimga tushishi kerak: to'da yig'ib oxirida yuborish
   * brauzer yopilganda butun sessiyani yo'qotardi.
   */
  async scanIntake(input: {
    slug: string;
    qr_code: string;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const qr = String(input.qr_code ?? '').trim();
    if (!qr) {
      this.badRequest('qr_code majburiy');
    }

    const integration = await this.findActiveBySlug(input.slug);
    if (!integration.market_id) {
      /**
       * Sababni ANIQ aytamiz: bu eng ko'p uchraydigan sozlama xatosi
       * (audit EI-02) va "400 bad request" operatorga hech narsa bermaydi.
       */
      this.badRequest(
        `"${integration.name}" ulanishida market bog'lanmagan — ` +
          'Sozlamalarda "Market" maydonini to‘ldirish kerak',
      );
    }

    // 1) Saytdan buyurtmani so'raymiz.
    const found = await this.searchByQr({ slug: input.slug, qr_code: qr });
    /**
     * ⚠️ `?? ` ISHLATILMAYDI. `{ data: null }` kelganda `?? ` `null`ni "yo'q"
     * deb hisoblab BUTUN QOBIQQA qaytardi — u esa truthy, ya'ni "topilmadi"
     * qo'riqchisi ishlamasdi va bo'sh buyurtma yaratishga ketardi.
     * Kalit MAVJUDLIGI bo'yicha tekshiramiz.
     */
    const raw = this.unwrapSiteOrderResponse(found);
    if (!raw || (Array.isArray(raw) && !raw.length)) {
      this.notFound('Bu QR bo‘yicha saytda buyurtma topilmadi');
    }

    /**
     * Sayt bitta obyekt ham, massiv ham qaytarishi mumkin. Ikkisini ham
     * qabul qilamiz — aks holda har sayt uchun alohida shakl talab qilardi.
     */
    const orders = Array.isArray(raw) ? raw : [raw];

    /**
     * QR qiymatini yozib qo'yamiz: shu token buyurtmaning
     * `qr_code_token`iga tushadi va POSILKANI SKANERLASH keyin ham ishlaydi
     * (yorliq saytda chop etilgan). Sayt payload'ida QR bo'lmasa, biz
     * skanerlangan qiymatni ishlatamiz.
     */
    const qrField = integration.field_mapping?.qr_code_field ?? 'qr_code';
    const enriched = orders.map((o) =>
      o && typeof o === 'object' && !(qrField in (o as object))
        ? { ...(o as Record<string, unknown>), [qrField]: qr }
        : o,
    );

    // 2) Buyurtmaga aylantiramiz — mavjud import yo'lidan.
    const created = await this.rmqRequestStrict<Record<string, any>>(
      this.orderClient,
      { cmd: 'order.receive_external' },
      { integration_id: String(integration.id), orders: enriched },
      15000,
    );
    if (!created) {
      throw new RpcException(
        errorRes(
          'Buyurtmani yaratib bo‘lmadi — order service javob bermadi',
          502,
        ),
      );
    }

    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: String(integration.id),
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: { qr_code: qr, source: 'scan_intake' },
      metadata: { provider: integration.slug },
      ...this.auditActor(input.requester),
    });

    return successRes(
      (created as { data?: unknown })?.data ?? created,
      200,
      'Scanned order imported',
    );
  }

  async searchByQr(input: QrSearchInput) {
    if (!input.qr_code?.trim()) {
      this.badRequest('qr_code is required');
    }

    const integration = await this.findActiveBySlug(input.slug);
    const syncConfig = this.toSyncConfig(integration);
    const searchConfig = syncConfig.external_search ?? {};
    const method = (
      input.method ??
      searchConfig.method ??
      'POST'
    ).toUpperCase() as HttpMethod;
    const qrField = input.qr_field ?? searchConfig.qr_field ?? 'qr_code';
    if (input.endpoint) {
      this.assertIntegrationHostEndpoint(integration, input.endpoint);
    }
    const endpoint =
      input.endpoint ??
      searchConfig.endpoint ??
      this.defaultQrSearchEndpoint(integration);
    const responsePath = input.response_path ?? searchConfig.response_path;

    const context = { qr_code: input.qr_code };
    const paramsFromTemplate =
      (this.interpolate(searchConfig.query_template ?? {}, context) as Record<
        string,
        unknown
      >) ?? {};
    const bodyFromTemplate =
      (this.interpolate(searchConfig.body_template ?? {}, context) as Record<
        string,
        unknown
      >) ?? {};

    const params =
      method === 'GET'
        ? { ...paramsFromTemplate, [qrField]: input.qr_code }
        : paramsFromTemplate;
    const body =
      method === 'GET'
        ? undefined
        : { ...bodyFromTemplate, [qrField]: input.qr_code };

    return this.executeExternalRequest({
      slug: input.slug,
      endpoint,
      method,
      params,
      body,
      headers: searchConfig.headers ?? undefined,
      use_auth: searchConfig.use_auth ?? true,
      timeout_ms: input.timeout_ms ?? searchConfig.timeout_ms,
      response_path: responsePath,
    });
  }

  async getQueueStatus() {
    const [
      pending,
      processing,
      completed,
      failed,
      permanentlyFailed,
      legacySuccess,
      superseded,
    ] = await Promise.all([
      this.syncQueueRepo.count({ where: { status: 'pending' } }),
      this.syncQueueRepo.count({ where: { status: 'processing' } }),
      this.syncQueueRepo.count({ where: { status: 'completed' as any } }),
      this.syncQueueRepo.count({ where: { status: 'failed' } }),
      this.syncQueueRepo.count({
        where: { status: 'permanently_failed' as any },
      }),
      this.syncQueueRepo.count({ where: { status: 'success' as any } }),
      this.syncQueueRepo.count({ where: { status: 'superseded' } }),
    ]);

    return successRes({
      pending,
      processing,
      completed: completed + legacySuccess,
      failed,
      permanently_failed: permanentlyFailed,
      superseded,
    });
  }

  async getSyncHistory(query?: SyncHistoryQuery) {
    const where: Record<string, unknown> = {};

    if (query?.integration_id) {
      where.integration_id = query.integration_id;
    }

    const normalizedStatus = String(query?.status ?? '').toLowerCase();
    if (normalizedStatus === 'success' || normalizedStatus === 'failed') {
      where.status = normalizedStatus;
    }

    const fromDate = query?.from_date ? new Date(query.from_date) : undefined;
    const toDate = query?.to_date ? new Date(query.to_date) : undefined;
    if (fromDate && Number.isNaN(fromDate.getTime())) {
      this.badRequest('from_date is invalid');
    }
    if (toDate && Number.isNaN(toDate.getTime())) {
      this.badRequest('to_date is invalid');
    }
    if (fromDate && toDate) {
      if (fromDate > toDate) {
        this.badRequest('from_date must be <= to_date');
      }
      where.sync_date = Between(fromDate.getTime(), toDate.getTime());
    } else if (fromDate) {
      where.sync_date = Between(fromDate.getTime(), Date.now());
    } else if (toDate) {
      where.sync_date = Between(0, toDate.getTime());
    }

    const page = Math.max(1, Number(query?.page ?? 1));
    const limit = Math.min(200, Math.max(1, Number(query?.limit ?? 20)));
    if (!Number.isFinite(page) || !Number.isFinite(limit)) {
      this.badRequest('page and limit must be numbers');
    }

    const [items, total] = await this.syncHistoryRepo.findAndCount({
      where,
      order: { sync_date: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    const successCount = await this.syncHistoryRepo.count({
      where: { ...where, status: 'success' as any },
    });
    const failedCount = await this.syncHistoryRepo.count({
      where: { ...where, status: 'failed' as any },
    });
    const totalAttempts = successCount + failedCount;
    const success_rate =
      totalAttempts > 0
        ? Number(((successCount * 100) / totalAttempts).toFixed(2))
        : 0;

    return successRes({
      items,
      summary: {
        total_attempts: totalAttempts,
        success_count: successCount,
        failed_count: failedCount,
        success_rate,
      },
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  }

  private async writeSyncHistoryAttempt(params: {
    queue: SyncQueue;
    integration_name?: string | null;
    status: 'success' | 'failed';
    result?: Record<string, any> | null;
  }) {
    await this.syncHistoryRepo.save(
      this.syncHistoryRepo.create({
        sync_queue_id: params.queue.id,
        integration_id: params.queue.integration_id,
        integration_name: params.integration_name ?? 'unknown',
        synced_orders: params.status === 'success' ? 1 : 0,
        status: params.status,
        result: params.result ?? null,
        sync_date: Date.now(),
        attempted_at: new Date(),
      }),
    );
  }

  /**
   * SAYTGA KETADIGAN STATUS QIYMATI (Beepost hujjati, 2026-12-03).
   *
   * Tartib: 1) xaritada HODISA kaliti (`sold`, `canceled`, `rollback`,
   * `waiting` — Beepost formasidagi kalitlar); 2) xaritada ELCHI HOLATI
   * kodi (eski 13 qatorli xarita: `sold`, `cancelled`, `waiting`…);
   * 3) Beepost standart qiymati (`completed`, `cancelled`, `returned`,
   * `pending`); 4) xom hodisa.
   *
   * ⚠️ NEGA HODISA BIRINCHI. Qaytarish (`rollback`) buyurtmani `waiting` ga
   * o'tkazadi. Ilgari holat kodi birinchi qidirilardi va xaritadagi `waiting`
   * kaliti «Qaytarildi» qiymatini bosib ketardi — sayt `returned` o'rniga
   * `pending` olardi. Hodisa kaliti bo'lmagan eski xaritalarda natija
   * o'zgarmaydi (2-qadam ishlaydi).
   */
  private resolveExternalStatus(
    integration: ExternalIntegration,
    action: string,
    newStatus?: string,
  ): string {
    return (
      this.statusMappingValue(integration, action) ??
      this.statusMappingValue(integration, newStatus) ??
      IntegrationServiceService.SITE_DEFAULT_STATUS[
        String(action ?? '').toLowerCase()
      ] ??
      String(action || newStatus || '')
    );
  }

  /** Sayt xaritasida shu kalitga qo'lda yozilgan qiymat (bo'sh — `null`). */
  private statusMappingValue(
    integration: ExternalIntegration,
    key?: string,
  ): string | null {
    if (!key) return null;
    const mapping = (integration.status_mapping ?? {}) as Record<
      string,
      unknown
    >;
    for (const candidate of [key, key.toLowerCase(), key.toUpperCase()]) {
      const value = mapping[candidate];
      if (value !== undefined && value !== null && toText(value) !== '') {
        return toText(value);
      }
    }
    return null;
  }

  /**
   * «MARKETGA TOPSHIRILDI» HODISASI (2026-12-07, Alion).
   *
   * Bekor posilka marketga topshirilganda order-service `canceled` +
   * `new_status=returned_to_market` yuboradi (hamkorlar shuni kutadi).
   * Saytda esa bu bekorning TAKRORI deb tashlanardi (`duplicate`): Alion
   * xaritasida `returned_to_market: 8` yozilgan bo'lsa ham 8 hech qachon
   * ketmasdi.
   *
   * Endi sayt xaritasida `returned_to_market` kalitiga qiymat yozilgan
   * bo'lsa — bu alohida hodisa. Yozilmagan saytda (Beepost shaklidagi
   * xarita) hammasi avvalgidek: bitta bekor. CRM ulagichiga tegilmaydi.
   */
  static readonly HANDOVER_SYNC_ACTION = 'returned_to_market';

  private siteSyncAction(
    integration: ExternalIntegration,
    action: string,
    newStatus?: string,
  ): string {
    if (
      action.toLowerCase() !== 'canceled' ||
      toText(newStatus).toLowerCase() !== Order_status.RETURNED_TO_MARKET ||
      crmProviderOf(integration)
    ) {
      return action;
    }
    const handover = IntegrationServiceService.HANDOVER_SYNC_ACTION;
    return this.statusMappingValue(integration, handover) ? handover : action;
  }

  /**
   * Beepost hujjatidagi standart qiymatlar (`DEFAULT_STATUS_MAPPING`). Sayt
   * xaritasida yo'q bo'lsa shular ketadi — Elchi'ning ichki kodlari
   * (`returned_to_market`) saytga chiqmaydi.
   */
  private static readonly SITE_DEFAULT_STATUS: Record<string, string> = {
    sold: 'completed',
    canceled: 'cancelled',
    rollback: 'returned',
    waiting: 'pending',
    paid: 'paid',
  };

  /**
   * SAYTGA YUBORILMAYDIGAN HODISALAR (ega qarori, 2026-12-03). «To'landi»
   * marketga pul o'tkazilganini bildiradi; saytga faqat sotildi, bekor,
   * qaytarildi va kutilmoqda ketadi.
   */
  private static readonly NEVER_SENT_SYNC_ACTIONS = new Set(['paid']);

  /**
   * Status navbatga qo'yilmasligi sababi yoki `null` (yuboriladi).
   *
   *  - `disabled`    — status yuborish o'chiq (`status_sync_config.enabled`);
   *  - `no_endpoint` — status yo'li sozlanmagan (ilgari har hodisa xato qator
   *                    bo'lib yig'ilardi);
   *  - `not_sent`    — «To'landi»: saytga yuborilmaydi;
   *  - `action_off`  — operator shu statusni o'chirgan;
   *  - `duplicate`   — shu buyurtma uchun oxirgi hodisa ham aynan shu edi.
   *    Bekor posilka 3 bosqichdan o'tadi (bekor → pochtaga → marketga),
   *    «mijoz kutilmoqda» bir necha marta takrorlanadi — sayt bitta xabar
   *    oladi. Qaytarishdan keyingi yangi bekor YUBORILADI (oxirgi hodisa
   *    `rollback` bo'ladi). «Marketga topshirildi» qiymati bekor bilan bir
   *    xil bo'lsa (Inhayat, Lidershop: ikkalasi `7`) — u ham takror.
   */
  private async syncSkipReason(
    integration: ExternalIntegration,
    action: string,
    orderId: string,
    externalStatus?: string | null,
  ): Promise<string | null> {
    const config = this.toSyncConfig(integration);
    if (config.enabled === false) return 'disabled';
    /**
     * CRM ULAGICHI (amoCRM / Bitrix24): manzil shabloni yo'q — natija
     * bitim bosqichiga adapter orqali qaytadi. Shu hodisa uchun bosqich
     * tanlanmagan («o'zgartirmaslik») va izoh o'chiq bo'lsa — `no_stage`.
     */
    const crmProvider = crmProviderOf(integration);
    if (!crmProvider && !toText(config.external_update?.endpoint).trim()) {
      return 'no_endpoint';
    }
    const normalized = action.toLowerCase();
    if (IntegrationServiceService.NEVER_SENT_SYNC_ACTIONS.has(normalized)) {
      return 'not_sent';
    }
    const off = Array.isArray(config.skip_actions)
      ? config.skip_actions.map((a) => toText(a).toLowerCase())
      : [];
    if (off.includes(normalized)) return 'action_off';
    if (crmProvider && !crmResultPlanned(integration.crm_config, normalized)) {
      return 'no_stage';
    }
    const last = await this.syncQueueRepo.findOne({
      where: {
        integration_id: String(integration.id),
        order_id: String(orderId),
        isDeleted: false,
      },
      order: { createdAt: 'DESC' },
    });
    if (!last) return null;
    const lastAction = toText(last.action).toLowerCase();
    if (lastAction === normalized) return 'duplicate';
    if (
      normalized === IntegrationServiceService.HANDOVER_SYNC_ACTION &&
      lastAction === 'canceled' &&
      externalStatus != null &&
      toText(last.external_status) === externalStatus
    ) {
      return 'duplicate';
    }
    return null;
  }

  async enqueueSync(input: {
    order_id?: string;
    external_order_id?: string;
    operator?: string;
    integration_id?: string;
    action:
      | 'sold'
      | 'canceled'
      | 'paid'
      | 'rollback'
      | 'waiting'
      | 'returned_to_market'
      | 'create'
      | 'update'
      | 'delete';
    entity_type?: string;
    entity_id?: string;
    payload?: Record<string, unknown>;
    old_status?: string;
    new_status?: string;
  }) {
    const action = String(input?.action ?? '').toLowerCase();
    const isGenericAction = ['create', 'update', 'delete'].includes(action);
    if (!isGenericAction && !input?.order_id) {
      this.badRequest('order_id is required');
    }
    if (isGenericAction) {
      if (!input?.integration_id) {
        this.badRequest('integration_id is required');
      }
      if (!input?.entity_type?.trim()) {
        this.badRequest('entity_type is required');
      }
      if (!input?.entity_id?.trim()) {
        this.badRequest('entity_id is required');
      }
    }

    const operator = String(input?.operator ?? '').trim();
    const slugFromOperator = operator.startsWith('external_')
      ? operator.slice('external_'.length)
      : '';

    const integration = input?.integration_id
      ? await this.integrationRepo.findOne({
          where: { id: String(input.integration_id), isDeleted: false },
        })
      : await this.integrationRepo.findOne({
          where: { slug: slugFromOperator, isDeleted: false },
        });

    if (!integration) {
      return errorRes('integration not found for sync enqueue', 404, {
        operator,
        integration_id: input?.integration_id ?? null,
      });
    }

    const syncAction = isGenericAction
      ? String(input.action)
      : this.siteSyncAction(
          integration,
          String(input.action),
          input.new_status,
        );

    const externalStatus = isGenericAction
      ? null
      : this.resolveExternalStatus(integration, syncAction, input.new_status);

    if (!isGenericAction) {
      const skip = await this.syncSkipReason(
        integration,
        syncAction,
        String(input.order_id),
        externalStatus,
      );
      if (skip) {
        this.logger.log(
          `status navbatga qo'yilmadi (${skip}): integration=${integration.id} ` +
            `order=${input.order_id} action=${syncAction}`,
        );
        return successRes(
          { skipped: true, reason: skip },
          200,
          `sync skipped: ${skip}`,
        );
      }
    }

    const context = {
      order_id: String(input.order_id),
      external_order_id: String(input.external_order_id ?? ''),
      external_status: String(externalStatus),
      action: syncAction,
      old_status: String(input.old_status ?? ''),
      new_status: String(input.new_status ?? ''),
    };

    const queue = this.syncQueueRepo.create({
      order_id: input.order_id ? String(input.order_id) : null,
      integration_id: String(integration.id),
      action: syncAction as SyncQueue['action'],
      entity_type: isGenericAction ? String(input.entity_type) : null,
      entity_id: isGenericAction ? String(input.entity_id) : null,
      old_status: input.old_status ?? null,
      new_status: input.new_status ?? null,
      external_status: externalStatus,
      payload: (input.payload as Record<string, string> | undefined) ?? context,
      status: 'pending',
      attempts: 0,
      retry_count: 0,
      // initial attempt + max 3 retries
      max_attempts: 4,
      external_order_id:
        !isGenericAction && input.external_order_id
          ? String(input.external_order_id)
          : null,
      last_error: null,
      last_response: null,
      synced_at: null,
      next_retry_at: null,
    });
    const savedQueue = await this.syncQueueRepo.save(queue);

    await this.activityLog.log({
      entity_type: 'SyncQueue',
      entity_id: String(savedQueue.id),
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: { action: savedQueue.action, status: savedQueue.status },
      metadata: {
        order_id: savedQueue.order_id ?? null,
        integration_id: String(integration.id),
        external_order_id: savedQueue.external_order_id ?? null,
      },
    });

    await this.processPendingSyncQueue(1);
    const updated = await this.syncQueueRepo.findOne({
      where: { id: savedQueue.id },
    });
    return successRes(updated ?? savedQueue, 201, 'sync enqueued');
  }

  /**
   * Master kaliti o'chiq (`is_active=false`), lekin o'chirilmagan ulanishlar —
   * ularning navbati to'xtatib turiladi (DOZ6dtJn). Ro'yxat kichik: har
   * navbat yurishida bir marta o'qiladi.
   */
  private async pausedSyncIntegrationIds(): Promise<string[]> {
    const rows = await this.integrationRepo.find({
      where: { is_active: false, isDeleted: false },
      select: { id: true },
    });
    return (rows ?? []).map((row) => String(row.id));
  }

  /**
   * SAYTGA STATUS SO'ROVI — navbat (`processQueueItem`) va «Status sinovi»
   * (`testStatusUpdate`) AYNI qoidadan quriladi: sinovda ko'rgan narsa jonli
   * oqimda ham shunday ketadi.
   */
  private buildStatusUpdateRequest(
    integration: ExternalIntegration,
    input: {
      endpoint: string;
      action: string;
      entity_type?: string | null;
      entity_id?: string | null;
      order_id?: string | null;
      external_order_id?: string | null;
      external_status?: string | null;
      new_status?: string | null;
      payload?: Record<string, unknown>;
    },
  ) {
    const updateConfig = this.toSyncConfig(integration).external_update ?? {};
    const method = (updateConfig.method ?? 'POST').toUpperCase() as HttpMethod;
    /**
     * STANDART MAYDON — `order_id` (2026-12-03).
     *
     * Hamkorlarga berilgan yo'riqnoma (eski tizim hujjati) va Courier API
     * Swagger'i (Lidershop, Alion) `{ order_id, status }` talab qiladi. Yangi
     * tizimda standart `id` bo'lib qolgan edi: Lidershop 789 so'rovning
     * HAMMASIGA `{"success":false,"msg":"order_id kiritilmagan"}` qaytargan
     * (HTTP 200 bo'lgani uchun "yetkazildi" ko'rinardi), Alion — 400. Boshqa
     * nom kerak bo'lsa `order_id_field` / `status_field` bilan almashtiriladi;
     * bo'sh satr standartga qaytadi (forma bo'sh maydonni `""` yuboradi).
     */
    const orderIdField =
      toText(updateConfig.order_id_field).trim() || 'order_id';
    const statusField = toText(updateConfig.status_field).trim() || 'status';
    const isGenericAction = ['create', 'update', 'delete'].includes(
      String(input.action),
    );
    const payload = {
      ...((input.payload ?? {}) as Record<string, string>),
      ...(isGenericAction ? {} : { external_status: input.external_status }),
    } as Record<string, string>;
    const queryFromTemplate =
      (this.interpolate(updateConfig.query_template ?? {}, payload) as Record<
        string,
        unknown
      >) ?? {};
    const bodyFromTemplate =
      (this.interpolate(updateConfig.body_template ?? {}, payload) as Record<
        string,
        unknown
      >) ?? {};

    const externalOrderId =
      input.external_order_id ?? input.order_id ?? input.entity_id;
    const externalStatus =
      input.external_status ?? input.new_status ?? input.action;
    /** Beepost `include_order_id_in_body` — sukut `true` (Courier API). */
    const idInBody = updateConfig.include_order_id_in_body !== false;

    const params =
      method === 'GET'
        ? isGenericAction
          ? {
              ...queryFromTemplate,
              entity_type: input.entity_type,
              entity_id: input.entity_id,
              action: input.action,
            }
          : {
              ...queryFromTemplate,
              [orderIdField]: externalOrderId,
              [statusField]: externalStatus,
            }
        : queryFromTemplate;
    const body =
      method === 'GET'
        ? undefined
        : isGenericAction
          ? {
              ...bodyFromTemplate,
              entity_type: input.entity_type,
              entity_id: input.entity_id,
              action: input.action,
              ...(input.payload ?? {}),
            }
          : {
              ...bodyFromTemplate,
              /**
               * Raqamli qiymat SON bo'lib ketadi (`"43296"` → `43296`,
               * `"12"` → `12`): Courier API sxemasida ikkalasi ham `integer`.
               * Hex ID (Inhayat) va status nomlari (`completed`) — satr.
               */
              ...(idInBody
                ? { [orderIdField]: this.standardSyncValue(externalOrderId) }
                : {}),
              [statusField]: this.standardSyncValue(externalStatus),
            };

    return {
      endpoint: this.renderStatusUpdateEndpoint(
        input.endpoint,
        toText(externalOrderId),
        payload,
      ),
      method,
      params,
      body,
      headers: updateConfig.headers ?? undefined,
      use_auth: updateConfig.use_auth ?? true,
      response_path: updateConfig.response_path,
    };
  }

  private async processQueueItem(queue: SyncQueue): Promise<SyncQueue> {
    const integration = await this.integrationRepo.findOne({
      where: { id: String(queue.integration_id), isDeleted: false },
    });

    /**
     * ⚠️ POYGA QO'RIQCHISI (DOZ6dtJn): master navbat yurishi o'rtasida
     * o'chirilgan bo'lsa ham qator yiqitilmaydi — urinish sarflanmaydi,
     * `pending` qoladi va keyinroq qayta ko'riladi (shu yurishda qayta
     * olinmasligi uchun `next_retry_at` biroz suriladi).
     */
    if (integration && integration.is_active === false) {
      queue.status = 'pending';
      queue.next_retry_at = new Date(Date.now() + this.getRetryDelayMs(1));
      await this.syncQueueRepo.save(queue);
      return queue;
    }

    /**
     * ⚠️ ESKI HOLAT YANGISINI BOSIB KETMASIN (2026-12-03). Shu buyurtmaning
     * yangiroq hodisasi allaqachon yetkazilgan bo'lsa (masalan eski "sotildi"
     * qayta urinish kutayotganda buyurtma qaytarilib "kutilmoqda" yetgan),
     * eski hodisa yuborilmaydi: urinish sarflanmaydi, jurnalga yozilmaydi,
     * qator `superseded` bo'ladi. Navbatdagi (hali yetmagan) yangiroq hodisa
     * bunga sabab EMAS — jonli oqimda tartib o'zgarmaydi.
     */
    if (integration && (await this.hasNewerDeliveredSyncEvent(queue))) {
      queue.status = 'superseded';
      queue.next_retry_at = null;
      queue.last_error = IntegrationServiceService.SUPERSEDED_NOTE;
      await this.syncQueueRepo.save(queue);
      return queue;
    }

    queue.status = 'processing';
    queue.attempts = Number(queue.attempts ?? 0) + 1;
    queue.retry_count = Math.min(
      Math.max(0, Number(queue.max_attempts ?? 4) - 1),
      Math.max(0, Number(queue.attempts ?? 0) - 1),
    );
    queue.last_error = null;
    await this.syncQueueRepo.save(queue);

    if (!integration) {
      queue.status = 'failed';
      queue.last_error = 'integration not found for queue item';
      queue.next_retry_at = null;
      await this.syncQueueRepo.save(queue);
      await this.writeSyncHistoryAttempt({
        queue,
        integration_name: null,
        status: 'failed',
        result: { error: queue.last_error },
      });
      return queue;
    }

    const syncConfig = this.toSyncConfig(integration);
    const updateConfig = syncConfig.external_update ?? {};
    const endpoint = updateConfig.endpoint;
    /**
     * CRM ULAGICHI — HTTP shablon (`buildStatusUpdateRequest`) ISHLATILMAYDI:
     * natija bitimning bosqichiga va izohiga adapter orqali yoziladi
     * (`CrmService.sendResult`). Navbat, qayta urinish va o'tkazish
     * qoidalari umumiy.
     */
    const crmProvider = crmProviderOf(integration);

    if (!endpoint && !crmProvider) {
      queue.status = 'failed';
      queue.last_error =
        'status_sync_config.external_update.endpoint is required';
      queue.next_retry_at = null;
      await this.syncQueueRepo.save(queue);
      await this.writeSyncHistoryAttempt({
        queue,
        integration_name: integration.name,
        status: 'failed',
        result: { error: queue.last_error },
      });
      return queue;
    }

    const isGenericAction = ['create', 'update', 'delete'].includes(
      String(queue.action),
    );
    /**
     * TASHQI STATUS YUBORISH PAYTIDA XARITADAN OLINADI (2026-12-03).
     *
     * Ilgari u navbatga qo'yilgan paytdagi xaritadan muzlatib saqlanardi.
     * Natijada operator noto'g'ri xaritani (Inhayat: "12" o'rniga
     * "completed" kutiladi) tuzatib, yiqilgan hodisalarni "Qayta yuborish"
     * qilsa ham ESKI qiymat ketardi va hodisa yana yiqilardi. Yangi navbat
     * uchun natija avvalgidek (navbatga qo'yish ham shu funksiyani chaqiradi).
     */
    if (!isGenericAction) {
      queue.external_status = crmProvider
        ? (crmResultStage(integration.crm_config, String(queue.action)) ??
          'note')
        : this.resolveExternalStatus(
            integration,
            String(queue.action),
            queue.new_status ?? undefined,
          );
    }

    try {
      let requestResult: unknown;
      if (crmProvider) {
        if (!this.crmService) {
          throw new Error('CRM ulagichi xizmati mavjud emas');
        }
        requestResult = await this.crmService.sendResult(integration, queue);
      } else {
        const request = this.buildStatusUpdateRequest(integration, {
          endpoint: String(endpoint),
          action: String(queue.action),
          entity_type: queue.entity_type,
          entity_id: queue.entity_id,
          order_id: queue.order_id,
          external_order_id: queue.external_order_id,
          external_status: queue.external_status,
          new_status: queue.new_status,
          payload: (queue.payload ?? {}) as Record<string, unknown>,
        });
        requestResult = await this.executeExternalRequest({
          slug: integration.slug,
          ...request,
          timeout_ms: 30000,
        });

        /**
         * ⚠️ HTTP 200 HALI "QABUL QILINDI" EMAS. Courier API (Olcha uslubi)
         * xatoni ham 200 bilan, tanada `{"success": false, "status": 400,
         * "msg": ...}` qilib qaytaradi. Ilgari bu "yetkazildi" deb yozilardi —
         * Lidershop'ga birorta status yetmagan bo'lsa ham panel 100% ko'rsatgan.
         */
        const rejection = this.partnerBodyRejection(
          (requestResult as { data?: { raw?: unknown } } | null)?.data?.raw,
        );
        if (
          rejection &&
          !this.isAlreadyInStatus(String(queue.action), rejection.message)
        ) {
          throw new RpcException({
            statusCode: rejection.status ?? 400,
            message: rejection.message,
            data: (requestResult as { data?: { raw?: unknown } }).data?.raw,
          });
        }
      }

      queue.status = 'completed' as any;
      queue.last_error = null;
      queue.last_response = requestResult as Record<string, unknown>;
      queue.synced_at = new Date();
      queue.next_retry_at = null;
      await this.syncQueueRepo.save(queue);

      integration.last_sync_at = new Date();
      integration.total_synced_orders =
        Number(integration.total_synced_orders ?? 0) + 1;
      await this.integrationRepo.save(integration);

      await this.writeSyncHistoryAttempt({
        queue,
        integration_name: integration.name,
        status: 'success',
        result: requestResult as Record<string, any>,
      });

      return queue;
    } catch (error: unknown) {
      const { message, response } = this.describeSyncFailure(error);

      queue.last_error = message;
      queue.last_response = response;
      if (Number(queue.attempts) < Number(queue.max_attempts ?? 4)) {
        queue.status = 'pending';
        queue.retry_count = Math.min(
          Math.max(0, Number(queue.max_attempts ?? 4) - 1),
          Math.max(0, Number(queue.attempts ?? 0)),
        );
        queue.next_retry_at = new Date(
          Date.now() + this.getRetryDelayMs(Number(queue.attempts)),
        );
      } else {
        queue.status = 'permanently_failed' as any;
        queue.retry_count = Math.max(0, Number(queue.max_attempts ?? 4) - 1);
        queue.next_retry_at = null;
        await this.notifyAdminsAboutPermanentFailure(
          queue,
          integration,
          message,
        );
      }
      await this.syncQueueRepo.save(queue);
      await this.writeSyncHistoryAttempt({
        queue,
        integration_name: integration.name,
        status: 'failed',
        result: {
          error: message,
          response,
        },
      });
      return queue;
    }
  }

  // 0x494e5447524543 = "INTGREC" ASCII — solishtiruvchining O'Z kaliti:
  // navbat protsessori bilan bir-birini to'smaydi, lekin ikki replikadagi
  // ikki solishtiruv bir posilkani ikki marta qayta ishlamaydi (DOZ6dtJn).
  private static readonly RECONCILE_ADVISORY_LOCK_KEY = 0x494e5447524543n;
  private static readonly RECONCILE_CONCURRENCY = 5;

  /**
   * Ichki holati YAKUNIY bo'lgan posilka endi so'ralmaydi — solishtiruv
   * faqat "ochiq" posilkalar uchun (yo'qolgan webhookni tutish).
   */
  private static readonly RECONCILE_TERMINAL_STATUSES: string[] = [
    Order_status.SOLD,
    Order_status.PAID,
    Order_status.PARTLY_PAID,
    Order_status.CANCELLED,
    Order_status.CANCELLED_SENT,
    Order_status.RETURNED_TO_MARKET,
    Order_status.CLOSED,
  ];

  private statusQueryConfig(
    integration: ExternalIntegration,
  ): StatusQueryConfig | null {
    /**
     * Shablonli ulanish (LDG `GET /orders/{id}` → `data.status.code`; Elchi
     * standarti `GET /shipments/{external_ref}` → `status`) — so'rov kodda,
     * operator `status_query` yozmaydi. Kalit sarlavhada (`use_auth: false`).
     */
    const template = dispatchTemplateOf(integration.dispatch_config);
    if (template !== 'custom') {
      const q = templateStatusQuery(
        template,
        integration.dispatch_config ?? {},
        {
          api_key: this.decryptCredential(integration.api_key),
        },
      );
      return q
        ? {
            endpoint: q.endpoint,
            method: q.method,
            use_auth: false,
            headers: q.headers,
            status_path: q.status_path,
            base_url: q.base_url,
          }
        : null;
    }
    const cfg = this.toSyncConfig(integration).status_query;
    return cfg?.endpoint?.trim() && cfg?.status_path?.trim() ? cfg : null;
  }

  /**
   * Session advisory lock ostida ishlatish. Qulf band bo'lsa `null` —
   * boshqa replika (yoki qo'lda bosilgan tugma) allaqachon solishtiryapti.
   */
  private async withReconcileLock<T>(
    work: () => Promise<T>,
  ): Promise<T | null> {
    const queryRunner =
      this.integrationRepo.manager.connection.createQueryRunner();
    await queryRunner.connect();
    let acquired = false;
    try {
      const rows = await queryRunner.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
        [IntegrationServiceService.RECONCILE_ADVISORY_LOCK_KEY.toString()],
      );
      acquired = Boolean(rows?.[0]?.acquired);
      if (!acquired) {
        this.logger.log(
          'reconcile: qulf band — boshqa nusxa solishtiryapti, bu safar o`tkazib yuborildi',
        );
        return null;
      }
      return await work();
    } finally {
      if (acquired) {
        try {
          await queryRunner.query('SELECT pg_advisory_unlock_all()');
        } catch (err) {
          this.logger.warn(
            `reconcile unlock failed: ${(err as Error)?.message ?? err}`,
          );
        }
      }
      await queryRunner.release();
    }
  }

  /**
   * DAVRIY SOLISHTIRISH (cron) — master VA `reconcile_enabled` yoqiq,
   * `status_query` sozlangan har ulanish uchun. Bitta ulanish xatosi
   * qolganlarini to'xtatmaydi.
   */
  async reconcileDueIntegrations(limitPerIntegration = 200) {
    const result = await this.withReconcileLock(async () => {
      const integrations = await this.integrationRepo.find({
        where: { is_active: true, reconcile_enabled: true, isDeleted: false },
      });
      const results: Array<Record<string, unknown>> = [];
      for (const integration of integrations) {
        if (!this.statusQueryConfig(integration)) continue;
        try {
          results.push(
            await this.reconcileIntegration(integration, limitPerIntegration),
          );
        } catch (error) {
          this.logger.warn(
            `reconcile ${integration.slug} failed: ${(error as Error)?.message ?? error}`,
          );
          results.push({
            integration_id: String(integration.id),
            error: (error as Error)?.message ?? String(error),
          });
        }
      }
      return results;
    });
    return successRes(
      result === null
        ? { skipped: 'already_running', results: [] }
        : { results: result },
      200,
      'reconcile tick',
    );
  }

  /**
   * "HOZIROQ TENGLASHTIRISH" (integration.connection.reconcile_now).
   *
   * Master o'chiq — 409 (UI matni: master ustun, o'chiq bo'lsa quyi kalitlar
   * ta'sir qilmaydi). `reconcile_enabled` faqat cron'ni boshqaradi — qo'lda
   * bosish uni talab qilmaydi.
   */
  async reconcileNow(input: {
    id?: string;
    requester?: { id?: string | null; roles?: string[] };
  }) {
    const id = String(input?.id ?? '').trim();
    if (!id) this.badRequest('id majburiy');
    const integration = await this.integrationRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!integration) this.notFound('integration not found');
    if (!integration.is_active) {
      this.conflict(
        "Ulanish o'chiq (master kalit) — solishtirish uchun avval ulanishni yoqing",
      );
    }
    if (!this.statusQueryConfig(integration)) {
      this.badRequest(
        'status_sync_config.status_query (endpoint, status_path) sozlanmagan — ' +
          "solishtiruvchi tashuvchidan holatni so'ray olmaydi",
      );
    }
    const result = await this.withReconcileLock(() =>
      this.reconcileIntegration(integration, 500),
    );
    if (result === null) {
      this.conflict(
        "Solishtirish allaqachon ishlayapti — birozdan so'ng qayta urining",
      );
    }
    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: String(integration.id),
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: { reconcile: result },
      metadata: {
        trigger: 'manual',
        requester_id: input?.requester?.id ?? null,
      },
    });
    return successRes(result, 200, 'reconciled');
  }

  /**
   * Bitta ulanishning OCHIQ posilkalarini tashuvchidan so'rab, holat farq
   * qilsa ichki holatni yangilaydi (`applyProviderStatusToShipment` — webhook
   * bilan AYNI yo'l). Oxirida `last_reconcile_at` yoziladi. Cheklangan
   * parallellik: tashuvchini bosib qo'ymaslik uchun.
   */
  private async reconcileIntegration(
    integration: ExternalIntegration,
    limit: number,
  ) {
    const cfg = this.statusQueryConfig(integration);
    const startedAt = Date.now();
    const counts = {
      checked: 0,
      applied: 0,
      unchanged: 0,
      unmapped: 0,
      failed: 0,
      skipped: 0,
    };
    if (!cfg) {
      return { integration_id: String(integration.id), ...counts };
    }

    const open = {
      integration_id: String(integration.id),
      isDeleted: false,
    };
    const shipments = await this.shipmentRepo.find({
      where: [
        { ...open, internal_status: IsNull() },
        {
          ...open,
          internal_status: Not(
            In(IntegrationServiceService.RECONCILE_TERMINAL_STATUSES),
          ),
        },
      ],
      order: { updatedAt: 'ASC' },
      take: Math.max(1, Math.min(limit, 1000)),
    });

    const reconcileOne = async (shipment: ProviderShipment) => {
      const ctx = {
        external_ref: String(shipment.external_ref ?? ''),
        tracking_number: String(shipment.tracking_number ?? ''),
        order_id: String(shipment.order_id),
      };
      if (!ctx.external_ref && !ctx.tracking_number) {
        counts.skipped += 1;
        return;
      }
      counts.checked += 1;
      try {
        const response = (await this.executeExternalRequest({
          slug: integration.slug,
          method: cfg.method ?? 'GET',
          endpoint: String(this.interpolate(cfg.endpoint, ctx)),
          use_auth: cfg.use_auth,
          headers: cfg.headers,
          params: this.interpolate(cfg.query_template ?? {}, ctx) as Record<
            string,
            unknown
          >,
          body: cfg.body_template
            ? this.interpolate(cfg.body_template, ctx)
            : undefined,
          timeout_ms: cfg.timeout_ms,
          base_url: cfg.base_url ?? null,
        })) as { data?: { raw?: unknown } };
        // FAQAT holat o'qiladi — javobdagi summalar daftarga tegmaydi.
        const providerStatus = this.stringifyPath(
          this.extractPath(response?.data?.raw, cfg.status_path),
        );
        if (!providerStatus) {
          counts.failed += 1;
          return;
        }
        const applied = await this.applyProviderStatusToShipment(
          integration,
          shipment,
          providerStatus,
          null,
        );
        if (applied.outcome === 'updated') counts.applied += 1;
        else if (applied.outcome === 'unchanged') counts.unchanged += 1;
        else counts.unmapped += 1;
      } catch (error) {
        counts.failed += 1;
        this.logger.warn(
          `reconcile ${integration.slug} order ${shipment.order_id}: ${(error as Error)?.message ?? error}`,
        );
      }
    };

    let cursor = 0;
    const workers = Array.from(
      {
        length: Math.min(
          IntegrationServiceService.RECONCILE_CONCURRENCY,
          shipments.length,
        ),
      },
      async () => {
        while (cursor < shipments.length) {
          const shipment = shipments[cursor];
          cursor += 1;
          await reconcileOne(shipment);
        }
      },
    );
    await Promise.all(workers);

    const finishedAt = new Date();
    await this.integrationRepo.update(
      { id: String(integration.id) },
      { last_reconcile_at: finishedAt },
    );
    return {
      integration_id: String(integration.id),
      ...counts,
      duration_ms: finishedAt.getTime() - startedAt,
      last_reconcile_at: finishedAt.toISOString(),
    };
  }

  // 0x494e5447515545 = "INTGQUE" ASCII. Postgres advisory locks are
  // session-scoped → released automatically if the connection dies, so a
  // crashed processor never leaves the queue blocked.
  private static readonly QUEUE_ADVISORY_LOCK_KEY = 0x494e5447515545n;

  async processPendingSyncQueue(limit = 20, integration_id?: string) {
    // Advisory locks are session-scoped — acquire/release MUST run on the
    // same connection. A dedicated QueryRunner pins one connection for the
    // entire critical section (pooled queries elsewhere don't interfere).
    const queryRunner =
      this.syncQueueRepo.manager.connection.createQueryRunner();
    await queryRunner.connect();

    let acquired = false;
    let auditSummary: {
      processed: number;
      completed: number;
      failed: number;
    } | null = null;
    try {
      const lockRows = await queryRunner.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
        [IntegrationServiceService.QUEUE_ADVISORY_LOCK_KEY.toString()],
      );
      acquired = Boolean(lockRows?.[0]?.acquired);
      if (!acquired) {
        return successRes({ message: 'queue processor is already running' });
      }

      /**
       * ⚠️ MASTER O'CHIQ ULANISH NAVBATI KUTADI (DOZ6dtJn).
       *
       * Ilgari o'chiq ulanishning navbat qatorlari ham olinardi: so'rov
       * `findActiveBySlug` da 404 bilan yiqilar, har safar urinish sarflanar
       * va ~21 daqiqada (1m/5m/15m) qator `permanently_failed` bo'lib,
       * adminlarga xabar ketardi. Ya'ni master kalit "to'xtatish" emas,
       * "navbatni yo'qotish" edi — UI esa "navbat to'planib turadi" deydi.
       * Endi bunday qatorlar umuman olinmaydi: urinish sarflanmaydi, ulanish
       * qayta yoqilganda navbat o'z tartibida ketadi. `webhook_enabled` va
       * `reconcile_enabled` bu chiquvchi yo'lga ta'sir qilmaydi.
       */
      const pausedIds = await this.pausedSyncIntegrationIds();
      if (integration_id && pausedIds.includes(String(integration_id))) {
        return successRes(
          { processed: 0, completed: 0, failed: 0, paused: true },
          200,
          "ulanish o'chiq (master kalit) — navbat ulanish yoqilishini kutmoqda",
        );
      }
      const notPaused = pausedIds.length
        ? { integration_id: Not(In(pausedIds)) }
        : {};

      let processed = 0;
      let completed = 0;
      let failed = 0;
      let superseded = 0;

      while (processed < Math.max(1, limit)) {
        const now = new Date();
        const pendingWhere = integration_id
          ? [
              { status: 'pending', next_retry_at: IsNull(), integration_id },
              {
                status: 'pending',
                next_retry_at: LessThanOrEqual(now),
                integration_id,
              },
            ]
          : [
              { status: 'pending', next_retry_at: IsNull(), ...notPaused },
              {
                status: 'pending',
                next_retry_at: LessThanOrEqual(now),
                ...notPaused,
              },
            ];

        const queue = await this.syncQueueRepo.findOne({
          where: pendingWhere as any,
          order: { createdAt: 'ASC' },
        });

        if (!queue) {
          break;
        }

        const result = await this.processQueueItem(queue);
        processed += 1;
        if (
          result.status === ('completed' as any) ||
          result.status === ('success' as any)
        ) {
          completed += 1;
        } else if (
          result.status === 'failed' ||
          result.status === ('permanently_failed' as any)
        ) {
          failed += 1;
        } else if (result.status === 'superseded') {
          superseded += 1;
        }
      }

      auditSummary = { processed, completed, failed };
      return successRes(
        { processed, completed, failed, superseded },
        200,
        'sync queue processed',
      );
    } finally {
      if (acquired) {
        try {
          // unlock_all is bulletproof: even if our explicit unlock fails (or
          // is somehow skipped), the connection cannot return to the pool
          // still holding our lock. Pooled connections persist across users,
          // so a stuck lock would silently block every future processor.
          await queryRunner.query('SELECT pg_advisory_unlock_all()');
        } catch (err) {
          this.logger.warn(
            `pg_advisory_unlock_all failed: ${(err as Error)?.message ?? err}`,
          );
        }
      }
      await queryRunner.release();
      // Audit AFTER the advisory lock is released — one batch row per run that
      // actually processed work; log() is fail-safe so it never breaks the run.
      if (auditSummary && auditSummary.processed > 0) {
        await this.activityLog.log({
          entity_type: 'SyncQueue',
          entity_id: 'batch',
          action: ActivityAction.EXTERNAL_SYNC,
          new_value: {
            completed: auditSummary.completed,
            failed: auditSummary.failed,
          },
          metadata: {
            integration_id: integration_id ?? null,
            processed_count: auditSummary.processed,
          },
        });
      }
    }
  }

  /**
   * «STATUS SINOVI» — sayt sahifasidagi «Ulanishni tekshirish» 3-qadami.
   *
   * Saytga HAQIQIY so'rov yuboradi, navbatsiz va hisobsiz: jonli oqim bilan
   * AYNI qoidadan (`buildStatusUpdateRequest`) quriladi. Sukut hodisa —
   * `waiting` («Kutilmoqda»): buyurtmani yopmaydigan xavfsiz status.
   * O'chiq status yuborish (`enabled=false`) sinovga to'sqinlik qilmaydi —
   * operator yoqishdan oldin sinab ko'radi.
   */
  async testStatusUpdate(input: {
    integration_id: string;
    external_order_id: string;
    action?: string;
  }) {
    const integration = await this.integrationRepo.findOne({
      where: { id: String(input.integration_id), isDeleted: false },
    });
    if (!integration) this.notFound('integration not found');
    const externalOrderId = toText(input.external_order_id).trim();
    if (!externalOrderId) this.badRequest('external_order_id majburiy');
    const endpoint = toText(
      this.toSyncConfig(integration).external_update?.endpoint,
    ).trim();
    if (!endpoint) this.badRequest("status yo'li sozlanmagan");
    const action = toText(input.action).trim().toLowerCase() || 'waiting';
    const externalStatus = this.resolveExternalStatus(integration, action);
    const request = this.buildStatusUpdateRequest(integration, {
      endpoint,
      action,
      external_order_id: externalOrderId,
      external_status: externalStatus,
      payload: {
        external_order_id: externalOrderId,
        external_status: externalStatus,
        action,
      },
    });
    const sentRequest = {
      method: request.method,
      endpoint: request.endpoint,
      body: request.body ?? null,
    };
    try {
      const result = await this.executeExternalRequest({
        slug: integration.slug,
        ...request,
        timeout_ms: 15000,
      });
      const raw = (result as { data?: { raw?: unknown } } | null)?.data?.raw;
      const rejection = this.partnerBodyRejection(raw);
      if (rejection && !this.isAlreadyInStatus(action, rejection.message)) {
        return successRes({
          ok: false,
          request: sentRequest,
          error: rejection.message,
          response: raw ?? null,
        });
      }
      return successRes({
        ok: true,
        request: sentRequest,
        error: null,
        response: raw ?? null,
      });
    } catch (error: unknown) {
      const { message, response } = this.describeSyncFailure(error);
      return successRes({
        ok: false,
        request: sentRequest,
        error: message,
        response,
      });
    }
  }

  /**
   * SAYT SAHIFASI «STATUS YUBORISH» TABI — navbat hodisalari (har biri bir
   * marta, yakuniy holati bilan), filtr va sanoqlar.
   *
   *  `delivered` — yetdi (`completed`, eski `success`);
   *  `failed`    — yetmadi (`failed`, `permanently_failed`);
   *  `queued`    — navbatda (`pending`, `processing`).
   * `superseded` (yangirog'i yetgani uchun yuborilmagan) ro'yxatga
   * kirmaydi — bu ichki holat.
   */
  async listSyncEvents(input: {
    integration_id: string;
    status?: string;
    page?: number | string;
    limit?: number | string;
  }) {
    const groups: Record<string, string[]> = {
      delivered: ['completed', 'success'],
      failed: ['failed', 'permanently_failed'],
      queued: ['pending', 'processing'],
    };
    const visible = [...groups.delivered, ...groups.failed, ...groups.queued];
    const integrationId = String(input.integration_id);
    const filter = toText(input.status).trim().toLowerCase();
    const page = Math.max(1, Number(input.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(input.limit ?? 20) || 20));
    const count = (list: string[]) =>
      this.syncQueueRepo.count({
        where: {
          integration_id: integrationId,
          isDeleted: false,
          status: In(list) as any,
        },
      });
    /**
     * «Yuborilmagan eski» (dizayn `site-sync` 5-filtri) — navbat qatori EMAS:
     * navbatda umuman yozuvi yo'q yakuniy buyurtmalar (`listNeverSentSync`).
     * Qatorlar shu ro'yxat shaklida (`id: null`, `status: 'never_sent'`),
     * qo'shimcha `would_send` / `skip_reason`. Boshqa filtrlarda sanoq
     * fail-soft: order-service javob bermasa `counts.never_sent = null`.
     */
    if (filter === 'never_sent') {
      const list = (await this.listNeverSentSync({
        integration_id: integrationId,
        page,
        limit,
      })) as {
        data: {
          total: number;
          items: Array<Record<string, any>>;
          blocked_reason: string | null;
        };
      };
      const [delivered, failed, queued] = await Promise.all([
        count(groups.delivered),
        count(groups.failed),
        count(groups.queued),
      ]);
      const total = list.data.total;
      return successRes({
        items: list.data.items.map((row) => ({
          id: null,
          order_id: row.order_id,
          external_order_id: row.external_order_id,
          action: row.action,
          new_status: row.status,
          external_status: row.external_status,
          status: 'never_sent',
          attempts: 0,
          max_attempts: 0,
          last_error: null,
          synced_at: null,
          next_retry_at: null,
          created_at: row.updated_at,
          would_send: row.would_send,
          skip_reason: row.skip_reason,
        })),
        counts: {
          all: delivered + failed + queued,
          delivered,
          failed,
          queued,
          never_sent: total,
        },
        blocked_reason: list.data.blocked_reason,
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      });
    }
    const statuses = groups[filter] ?? visible;
    const [items, total] = await this.syncQueueRepo.findAndCount({
      where: {
        integration_id: integrationId,
        isDeleted: false,
        status: In(statuses) as any,
      },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    const [delivered, failed, queued, neverSent] = await Promise.all([
      count(groups.delivered),
      count(groups.failed),
      count(groups.queued),
      this.countNeverSent(integrationId),
    ]);
    return successRes({
      items: items.map((row) => ({
        id: String(row.id),
        order_id: row.order_id ?? null,
        external_order_id: row.external_order_id ?? null,
        action: row.action,
        new_status: row.new_status ?? null,
        external_status: row.external_status ?? null,
        status: row.status,
        attempts: Number(row.attempts ?? 0),
        max_attempts: Number(row.max_attempts ?? 4),
        last_error: row.last_error ?? null,
        synced_at: row.synced_at ?? null,
        next_retry_at: row.next_retry_at ?? null,
        created_at: (row as { createdAt?: Date }).createdAt ?? null,
      })),
      counts: {
        all: delivered + failed + queued,
        delivered,
        failed,
        queued,
        never_sent: neverSent,
      },
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  }

  /**
   * TANLANGANLARNI QAYTA YUBORISH — «Status yuborish» tabidagi belgilangan
   * qatorlar. Har biri yagona qayta urinish qoidasi bilan (urinishlar
   * noldan); yangirog'i yetgan hodisa navbatda `superseded` bo'ladi.
   */
  async retrySyncQueueMany(input: {
    integration_id: string;
    queue_ids: unknown;
  }) {
    const ids = Array.isArray(input.queue_ids)
      ? [...new Set(input.queue_ids.map((id) => toText(id).trim()))].filter(
          Boolean,
        )
      : [];
    if (!ids.length) this.badRequest('queue_ids majburiy');
    if (ids.length > 200) this.badRequest('bir martada 200 tagacha');
    const rows = await this.syncQueueRepo.find({
      where: {
        id: In(ids),
        integration_id: String(input.integration_id),
        status: In(['failed', 'permanently_failed']) as any,
        isDeleted: false,
      },
    });
    for (const row of rows) {
      this.restartSyncAttempts(row);
      await this.syncQueueRepo.save(row);
    }
    if (rows.length) {
      await this.activityLog.log({
        entity_type: 'ExternalIntegration',
        entity_id: String(input.integration_id),
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { retried: rows.length },
        metadata: { queue_ids: rows.map((row) => String(row.id)) },
      });
      await this.processPendingSyncQueue(
        Math.min(rows.length, 50),
        String(input.integration_id),
      );
    }
    return successRes({
      requeued: rows.length,
      skipped: ids.length - rows.length,
    });
  }

  // ==================== Sayt: yuborilmagan eski buyurtmalar ====================

  /** Bitta «Navbatga qo'shish» bosishida ko'pi bilan shuncha buyurtma. */
  static readonly NEVER_SENT_ENQUEUE_MAX = 1000;

  /**
   * Shu ulanish navbatida (`sync_queue`) yozuvi BOR buyurtmalar — har qanday
   * holatda (yetgan, yiqilgan, `superseded`, navbatda). «Yuborilmagan eski»
   * = yakuniy holatdagi buyurtma, bu ro'yxatda YO'Q.
   */
  private async syncedOrderIds(integrationId: string): Promise<string[]> {
    const rows = await this.syncQueueRepo
      .createQueryBuilder('q')
      .select('DISTINCT q.order_id', 'order_id')
      .where('q.integration_id = :integrationId', { integrationId })
      .andWhere('q.order_id IS NOT NULL')
      .andWhere('q.isDeleted = false')
      .getRawMany<{ order_id: unknown }>();
    return (rows ?? [])
      .map((row) => idText(row.order_id))
      .filter((id): id is string => Boolean(id));
  }

  /**
   * Butun ulanish bo'yicha nega yuborilmaydi (`null` — yuboriladi):
   * `inactive` — ulanish o'chiq (navbat to'xtatilgan), `disabled` — status
   * yuborish o'chiq, `no_endpoint` — status yo'li sozlanmagan.
   */
  private neverSentBlockedReason(
    integration: ExternalIntegration,
  ): 'inactive' | 'disabled' | 'no_endpoint' | null {
    if (integration.is_active === false) return 'inactive';
    const config = this.toSyncConfig(integration);
    if (config.enabled === false) return 'disabled';
    if (
      !crmProviderOf(integration) &&
      !toText(config.external_update?.endpoint).trim()
    ) {
      return 'no_endpoint';
    }
    return null;
  }

  /** Bitta hodisa nega yuborilmaydi (operator o'chirgan / CRM bosqichi yo'q). */
  private neverSentActionSkip(
    integration: ExternalIntegration,
    action: string,
  ): 'action_off' | 'no_stage' | null {
    const config = this.toSyncConfig(integration);
    const off = Array.isArray(config.skip_actions)
      ? config.skip_actions.map((a) => toText(a).toLowerCase())
      : [];
    if (off.includes(action)) return 'action_off';
    if (
      crmProviderOf(integration) &&
      !crmResultPlanned(integration.crm_config, action)
    ) {
      return 'no_stage';
    }
    return null;
  }

  private static readonly NEVER_SENT_BLOCKED_MESSAGES: Record<
    'inactive' | 'disabled' | 'no_endpoint',
    string
  > = {
    inactive:
      "Ulanish o'chiq (to'xtatilgan) — navbatga qo'yilgan status yuborilmaydi. Avval ulanishni yoqing.",
    disabled:
      "Saytga status yuborish o'chiq — avval sayt sozlamalarida «Status yuborish»ni yoqing.",
    no_endpoint:
      "Saytning status yo'li (manzili) sozlanmagan — avval sayt sozlamalarida status yo'lini kiriting.",
  };

  private async findIntegrationOrFail(
    id: unknown,
  ): Promise<ExternalIntegration> {
    const integrationId = idText(id);
    const integration = integrationId
      ? await this.integrationRepo.findOne({
          where: { id: integrationId, isDeleted: false },
        })
      : null;
    if (!integration) this.notFound('integration not found');
    return integration;
  }

  /** `counts.never_sent` — fail-soft: ulanish yo'q / order-service javob bermasa `null`. */
  private async countNeverSent(integrationId: string): Promise<number | null> {
    try {
      const integration = await this.integrationRepo.findOne({
        where: { id: integrationId, isDeleted: false },
      });
      if (!integration?.slug) return null;
      const res = await this.fetchNeverSent(
        integration,
        { page: 1, limit: 1 },
        3000,
      );
      return res.total;
    } catch {
      return null;
    }
  }

  /**
   * «YUBORILMAGAN ESKI BUYURTMALAR» (dizayn `site-sync`, Beepost «Eski
   * buyurtmalar»). Shu saytdan olingan, sotilgan yoki bekor qilingan, lekin
   * navbatda bu ulanish uchun HECH QANDAY yozuvi yo'q buyurtmalar — odatda
   * status yuborish keyinroq yoqilganda shunday bo'ladi.
   *
   * Har qatorda saytga nima ketishi (`action`, `external_status`) va
   * ketadimi (`would_send`, aks holda `skip_reason`). Butun ulanish
   * to'silgan bo'lsa — `blocked_reason` (navbatga qo'shish 409 beradi).
   * order-service javob bermasa — 503.
   */
  async listNeverSentSync(input: {
    integration_id: string;
    page?: number | string;
    limit?: number | string;
  }) {
    const integration = await this.findIntegrationOrFail(input.integration_id);
    const page = Math.max(1, Math.trunc(Number(input.page ?? 1)) || 1);
    const limit = Math.min(
      100,
      Math.max(1, Math.trunc(Number(input.limit ?? 20)) || 20),
    );
    const res = await this.fetchNeverSent(integration, { page, limit });
    const blocked = this.neverSentBlockedReason(integration);
    const items = res.items.map((row) => {
      const skip = blocked ?? this.neverSentActionSkip(integration, row.action);
      return {
        order_id: row.order_id,
        order_number: row.order_number,
        external_order_id: row.external_id,
        status: row.status,
        action: row.action,
        external_status: this.resolveExternalStatus(
          integration,
          row.action,
          row.status,
        ),
        updated_at: row.updated_at,
        would_send: !skip,
        skip_reason: skip,
      };
    });
    return successRes({
      total: res.total,
      items,
      blocked_reason: blocked,
      meta: {
        page,
        limit,
        total: res.total,
        totalPages: Math.max(1, Math.ceil(res.total / limit)),
      },
    });
  }

  private async fetchNeverSent(
    integration: ExternalIntegration,
    opts: { page?: number; limit?: number; all?: boolean; max?: number },
    /** Ro'yxat / navbatga qo'yish — 15 s; «Status yuborish» tabi sanog'i — 3 s. */
    ttlMs = 15_000,
  ): Promise<{
    total: number;
    items: Array<{
      order_id: string;
      order_number: string | null;
      external_id: string;
      status: string;
      action: 'sold' | 'canceled';
      updated_at: string | null;
    }>;
  }> {
    const excludeIds = await this.syncedOrderIds(String(integration.id));
    const res = await this.rmqRequest<{
      data?: { total?: unknown; items?: unknown };
    }>(
      this.orderClient,
      { cmd: 'order.external.unsynced_terminal' },
      {
        slug: integration.slug,
        exclude_ids: excludeIds,
        ...opts,
      },
      ttlMs,
    );
    if (!res?.data || !Array.isArray(res.data.items)) {
      throw new RpcException(
        errorRes(
          "Buyurtmalar xizmati javob bermadi — keyinroq qayta urinib ko'ring",
          503,
        ),
      );
    }
    const items = (res.data.items as Array<Record<string, unknown>>)
      .map((row) => ({
        order_id: idText(row.order_id) ?? '',
        order_number: toText(row.order_number) || null,
        external_id: toText(row.external_id).trim(),
        status: toText(row.status),
        action:
          row.action === 'sold' ? ('sold' as const) : ('canceled' as const),
        updated_at: toText(row.updated_at) || null,
      }))
      .filter((row) => row.order_id && row.external_id);
    return { total: Number(res.data.total ?? 0) || 0, items };
  }

  /**
   * «N TASINI NAVBATGA QO'SHISH». Yuborilmagan eski buyurtmalarni oddiy
   * status hodisasi sifatida navbatga yozadi (jonli oqim bilan AYNI qator:
   * `external_status` sayt lug'atidan, 4 urinish) — yuborishni navbat
   * ishchisi qiladi (har 30 s partiya).
   *
   * Qoidalar:
   *  - ulanish o'chiq / status yuborish o'chiq / status yo'li yo'q — 409
   *    (`data.reason`), hech narsa yozilmaydi;
   *  - operator o'chirgan hodisa (`skip_actions`) va CRM'da bosqichi
   *    tanlanmagani yozilmaydi (`skipped`);
   *  - bekor — buyurtmaga BITTA `canceled` (bekor bosqichlari alohida
   *    yuborilmaydi), sotilgan / to'langan — bitta `sold` («To'landi»
   *    hodisasi saytga ketmaydi);
   *  - IDEMPOTENT: navbatda yozuvi bor buyurtma hech qachon qayta
   *    qo'yilmaydi; ikki parallel bosish — ikkinchisi 409 (ulanish qulfi);
   *  - bitta chaqiruvda ko'pi bilan `NEVER_SENT_ENQUEUE_MAX` (1000) ta,
   *    qolgani `remaining` — qayta bosish keyingilarini qo'yadi.
   */
  async enqueueNeverSentSync(input: {
    integration_id: string;
    limit?: number | string;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const integration = await this.findIntegrationOrFail(input.integration_id);
    const blocked = this.neverSentBlockedReason(integration);
    if (blocked) {
      throw new RpcException(
        errorRes(
          IntegrationServiceService.NEVER_SENT_BLOCKED_MESSAGES[blocked],
          409,
          { reason: blocked },
        ),
      );
    }
    const max = Math.min(
      IntegrationServiceService.NEVER_SENT_ENQUEUE_MAX,
      Math.max(
        1,
        Math.trunc(
          Number(
            input.limit ?? IntegrationServiceService.NEVER_SENT_ENQUEUE_MAX,
          ),
        ) || IntegrationServiceService.NEVER_SENT_ENQUEUE_MAX,
      ),
    );

    // Ikki parallel bosish bitta buyurtmani ikki marta qo'ymasin — ulanish
    // bo'yicha sessiya qulfi (bir ulanishda bir vaqtda bitta to'ldirish).
    const queryRunner =
      this.syncQueueRepo.manager.connection.createQueryRunner();
    await queryRunner.connect();
    let locked = false;
    try {
      const lockRows = await queryRunner.query(
        'SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS acquired',
        [`never-sent:${String(integration.id)}`],
      );
      locked = Boolean(lockRows?.[0]?.acquired);
      if (!locked) {
        throw new RpcException(
          errorRes(
            "Shu sayt uchun eski buyurtmalar hozir navbatga qo'yilmoqda — biroz kutib qayta urinib ko'ring",
            409,
            { reason: 'busy' },
          ),
        );
      }

      const candidates = await this.fetchNeverSent(integration, {
        all: true,
        max,
      });
      const skipped = { action_off: 0, no_stage: 0, already_queued: 0 };
      const eligible = candidates.items.filter((row) => {
        const skip = this.neverSentActionSkip(integration, row.action);
        if (skip) skipped[skip] += 1;
        return !skip;
      });

      // Ro'yxat olingandan keyin jonli hodisa yozilgan bo'lishi mumkin —
      // oxirgi tekshiruv (bitta so'rov).
      const fresh = eligible.length
        ? await this.syncQueueRepo.find({
            where: {
              integration_id: String(integration.id),
              order_id: In(eligible.map((row) => row.order_id)),
              isDeleted: false,
            },
            select: { id: true, order_id: true },
          })
        : [];
      const taken = new Set(fresh.map((row) => idText(row.order_id)));
      const toQueue = eligible.filter((row) => !taken.has(row.order_id));
      skipped.already_queued = eligible.length - toQueue.length;

      const rows = toQueue.map((row) => {
        const externalStatus = this.resolveExternalStatus(
          integration,
          row.action,
          row.status,
        );
        return this.syncQueueRepo.create({
          order_id: row.order_id,
          integration_id: String(integration.id),
          action: row.action,
          entity_type: null,
          entity_id: null,
          old_status: null,
          new_status: row.status,
          external_status: externalStatus,
          payload: {
            order_id: row.order_id,
            external_order_id: row.external_id,
            external_status: String(externalStatus),
            action: row.action,
            old_status: '',
            new_status: row.status,
          },
          status: 'pending',
          attempts: 0,
          retry_count: 0,
          max_attempts: 4,
          external_order_id: row.external_id,
          last_error: null,
          last_response: null,
          synced_at: null,
          next_retry_at: null,
        });
      });
      for (let i = 0; i < rows.length; i += 200) {
        await this.syncQueueRepo.save(rows.slice(i, i + 200));
      }

      const remaining = Math.max(0, candidates.total - candidates.items.length);
      await this.activityLog.log({
        entity_type: 'ExternalIntegration',
        entity_id: String(integration.id),
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { never_sent_queued: rows.length },
        metadata: {
          provider: integration.slug,
          skipped,
          remaining,
          order_ids: rows.slice(0, 20).map((row) => String(row.order_id)),
        },
        ...this.auditActor(input.requester),
      });

      return successRes(
        {
          queued: rows.length,
          skipped,
          remaining,
          limit: max,
        },
        200,
        rows.length
          ? `${rows.length} ta buyurtma navbatga qo'yildi`
          : "Navbatga qo'yiladigan buyurtma yo'q",
      );
    } finally {
      if (locked) {
        await queryRunner
          .query('SELECT pg_advisory_unlock_all()')
          .catch(() => undefined);
      }
      await queryRunner.release();
    }
  }

  /**
   * SAYT — «OLINGAN BUYURTMALAR» (dizayn `site-detail`: «Oxirgi olingan
   * buyurtmalar» va «Hammasi»). Shu saytdan olingan buyurtmalar, eng
   * yangisi birinchi; `today=true` — bugungi ish kuni (Toshkent). Har qatorga
   * shu buyurtmaning OXIRGI navbat hodisasi (`sync`, yo'q bo'lsa `null`).
   * Sanoqlar (`imported_orders`) — ulanish tafsilotida.
   */
  async listSiteOrders(input: {
    integration_id: string;
    page?: number | string;
    limit?: number | string;
    today?: unknown;
  }) {
    const integration = await this.findIntegrationOrFail(input.integration_id);
    const page = Math.max(1, Math.trunc(Number(input.page ?? 1)) || 1);
    const limit = Math.min(
      100,
      Math.max(1, Math.trunc(Number(input.limit ?? 20)) || 20),
    );
    const today =
      input.today === true ||
      toText(input.today).trim().toLowerCase() === 'true';
    const res = await this.rmqRequest<{
      data?: { total?: unknown; items?: unknown };
    }>(
      this.orderClient,
      { cmd: 'order.external.orders' },
      { slug: integration.slug, page, limit, today },
      8000,
    );
    if (!res?.data || !Array.isArray(res.data.items)) {
      throw new RpcException(
        errorRes(
          "Buyurtmalar xizmati javob bermadi — keyinroq qayta urinib ko'ring",
          503,
        ),
      );
    }
    const orders = res.data.items as Array<Record<string, unknown>>;
    const orderIds = orders
      .map((row) => idText(row.order_id))
      .filter((id): id is string => Boolean(id));
    const latest = new Map<string, SyncQueue>();
    if (orderIds.length) {
      const queueRows = await this.syncQueueRepo.find({
        where: {
          integration_id: String(integration.id),
          order_id: In(orderIds),
          isDeleted: false,
        },
        order: { createdAt: 'DESC', id: 'DESC' },
      });
      for (const row of queueRows) {
        const key = idText(row.order_id);
        if (key && !latest.has(key)) latest.set(key, row);
      }
    }
    const total = Number(res.data.total ?? 0) || 0;
    return successRes({
      items: orders.map((row) => {
        const orderId = idText(row.order_id) ?? '';
        const sync = latest.get(orderId);
        return {
          order_id: orderId,
          order_number: toText(row.order_number) || null,
          external_order_id: toText(row.external_id) || null,
          status: toText(row.status),
          total_price: Number(row.total_price ?? 0),
          created_at: toText(row.created_at) || null,
          sync: sync
            ? {
                id: String(sync.id),
                action: sync.action,
                external_status: sync.external_status ?? null,
                status: sync.status,
                attempts: Number(sync.attempts ?? 0),
                max_attempts: Number(sync.max_attempts ?? 4),
                last_error: sync.last_error ?? null,
                synced_at: sync.synced_at ?? null,
                created_at: (sync as { createdAt?: Date }).createdAt ?? null,
              }
            : null,
        };
      }),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  }

  async retrySyncQueue(queue_id?: string, integration_id?: string) {
    if (queue_id) {
      const row = await this.syncQueueRepo.findOne({
        where: integration_id
          ? [
              { id: String(queue_id), integration_id, status: 'failed' as any },
              {
                id: String(queue_id),
                integration_id,
                status: 'permanently_failed' as any,
              },
            ]
          : [
              { id: String(queue_id), status: 'failed' as any },
              { id: String(queue_id), status: 'permanently_failed' as any },
            ],
      });
      if (!row) {
        this.notFound('failed/permanently_failed sync queue item not found');
      }
      this.restartSyncAttempts(row);
      await this.syncQueueRepo.save(row);

      await this.activityLog.log({
        entity_type: 'SyncQueue',
        entity_id: String(row.id),
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { status: 'pending', retried: true },
        metadata: {
          integration_id: integration_id ?? row.integration_id ?? null,
        },
      });

      return this.processPendingSyncQueue(1, integration_id);
    }

    /**
     * «YIQILGANLARNI QAYTA URINISH» — HAR BUYURTMANING FAQAT OXIRGI HOLATI
     * (2026-12-03, Alion/Inhayat).
     *
     * Ilgari eng eski 20 ta yiqilgan qator olinardi va har biri bittadan
     * yuborilardi. Bu to'rt muammo berardi:
     *   1. bitta buyurtmaning BUTUN tarixi (6 tagacha holat) qayta
     *      yuborilardi — hamkor oraliq o'tishlarni rad etishi mumkin;
     *   2. eski hodisa yangisi yetgandan KEYIN yuborilsa, hamkorda ESKI
     *      holat qolardi;
     *   3. doimiy yiqiladigan 20 ta eski qator har bosishda qayta olinib,
     *      yangilariga navbat kelmasdi;
     *   4. `attempts` tiklanmasdi — har qatorga BITTA urinish, tasodifiy
     *      tarmoq uzilishida darhol `permanently_failed`.
     * Endi:
     *   - buyurtma hodisalaridan faqat ENG YANGISI yuboriladi, u ham shu
     *     buyurtmaning eng yangi qatori bo'lsa (yangirog'i yetgan yoki
     *     navbatda bo'lsa — yuborilmaydi). Qolgan yiqilganlar `superseded`;
     *   - navbatga eng uzoq tegilmaganlari (`updatedAt`) birinchi olinadi —
     *     qayta yiqilgani oxiriga o'tadi, bosishlar hammasini aylanib chiqadi;
     *   - urinish hisobi noldan boshlanadi (1m / 5m / 15m qayta urinishlar
     *     bilan, adminga xabar faqat oxirida).
     * Buyurtmaga bog'lanmagan (create/update/delete) qatorlar avvalgidek
     * har biri alohida.
     */
    const candidates = await this.syncQueueRepo.find({
      where: {
        ...(integration_id ? { integration_id } : {}),
        status: In(['failed', 'permanently_failed']),
        isDeleted: false,
      },
      order: { createdAt: 'ASC' },
      take: IntegrationServiceService.RETRY_SCAN_LIMIT,
    });

    const orderKey = (row: SyncQueue): string | null =>
      row.order_id && !this.isGenericSyncAction(row.action)
        ? `${String(row.integration_id)}:${String(row.order_id)}`
        : null;

    const orderIds = [
      ...new Set(
        candidates
          .filter((row) => orderKey(row))
          .map((row) => String(row.order_id)),
      ),
    ];
    const integrationIds = [
      ...new Set(candidates.map((row) => String(row.integration_id))),
    ];
    // Shu buyurtmalarning BARCHA qatorlari — eng yangisi qaysi ekanini bilish
    // uchun (yetgan / navbatdagi yangiroq qator ham hisobga kiradi).
    const related = orderIds.length
      ? await this.syncQueueRepo.find({
          where: {
            integration_id: In(integrationIds),
            order_id: In(orderIds),
            isDeleted: false,
          },
          order: { createdAt: 'ASC' },
        })
      : [];
    const latestByOrder = new Map<string, SyncQueue>();
    const ordered = [...related].sort((a, b) =>
      IntegrationServiceService.byCreation(a, b),
    );
    for (const row of ordered) {
      const key = orderKey(row);
      if (key) latestByOrder.set(key, row);
    }

    const heads: SyncQueue[] = [];
    const superseded: SyncQueue[] = [];
    for (const row of candidates) {
      const key = orderKey(row);
      const latest = key ? latestByOrder.get(key) : null;
      if (!key || !latest || String(latest.id) === String(row.id)) {
        heads.push(row);
      } else {
        superseded.push(row);
      }
    }

    if (superseded.length) {
      await this.syncQueueRepo.update(
        { id: In(superseded.map((row) => String(row.id))) },
        {
          status: 'superseded',
          next_retry_at: null,
          last_error: IntegrationServiceService.SUPERSEDED_NOTE,
        },
      );
    }

    const time = (value: unknown) =>
      value instanceof Date
        ? value.getTime()
        : new Date(String(value)).getTime() || 0;
    const batch = [...heads]
      .sort(
        (a, b) =>
          time(a.updatedAt) - time(b.updatedAt) ||
          IntegrationServiceService.byCreation(a, b),
      )
      .slice(0, IntegrationServiceService.RETRY_BATCH_SIZE);

    for (const row of batch) {
      this.restartSyncAttempts(row);
      await this.syncQueueRepo.save(row);
    }

    if (batch.length || superseded.length) {
      await this.activityLog.log({
        entity_type: 'SyncQueue',
        entity_id: 'batch',
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { status: 'pending', retried: true },
        metadata: {
          integration_id: integration_id ?? null,
          order_count: batch.length,
          superseded_count: superseded.length,
          order_ids: batch.slice(0, 10).map((r) => String(r.id)),
        },
      });
    }

    const processed = (await this.processPendingSyncQueue(
      Math.max(1, batch.length),
      integration_id,
    )) as { statusCode?: number; message?: string; data?: unknown };
    const data =
      processed?.data && typeof processed.data === 'object'
        ? (processed.data as Record<string, unknown>)
        : {};
    return successRes(
      {
        ...data,
        retried: batch.length,
        superseded: superseded.length,
        // Shu bosishda olinmagan, keyingi bosishni kutayotgan yiqilganlar.
        remaining: heads.length - batch.length,
      },
      processed?.statusCode ?? 200,
      processed?.message ?? 'sync queue retried',
    );
  }

  /**
   * Bir bosishda qayta yuboriladigan buyurtmalar. Gateway 65 s kutadi;
   * hamkor odatda < 1 s javob beradi (Lidershop ~279 buyurtma — 6 bosish).
   */
  private static readonly RETRY_BATCH_SIZE = 50;
  /** Bir bosishda ko'rib chiqiladigan yiqilgan qatorlar yuqori chegarasi. */
  private static readonly RETRY_SCAN_LIMIT = 5000;
  private static readonly SUPERSEDED_NOTE =
    'yuborilmadi: shu buyurtmaning yangiroq holati yuborilgan yoki navbatda';

  /** Yaratilish tartibi; bir xil vaqtda — `id` (bigint ketma-ketligi). */
  private static byCreation(a: SyncQueue, b: SyncQueue): number {
    const diff =
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (diff) return diff;
    const ia = BigInt(String(a.id ?? '0').replace(/\D/g, '') || '0');
    const ib = BigInt(String(b.id ?? '0').replace(/\D/g, '') || '0');
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  }

  private isGenericSyncAction(action: unknown): boolean {
    return ['create', 'update', 'delete'].includes(String(action));
  }

  private async hasNewerDeliveredSyncEvent(queue: SyncQueue): Promise<boolean> {
    if (
      !queue.order_id ||
      !queue.createdAt ||
      this.isGenericSyncAction(queue.action)
    ) {
      return false;
    }
    const newer = await this.syncQueueRepo.findOne({
      where: {
        integration_id: String(queue.integration_id),
        order_id: String(queue.order_id),
        status: In(['completed', 'success']),
        createdAt: MoreThan(new Date(queue.createdAt)),
        isDeleted: false,
      },
    });
    return Boolean(newer);
  }

  /**
   * Qo'lda qayta urinish — hisob NOLDAN: hodisa yana to'liq 4 urinish
   * (darhol, 1m, 5m, 15m) oladi. Ilgari `attempts` saqlanib qolardi va qayta
   * urinish bitta so'rov bilan tugardi.
   */
  private restartSyncAttempts(row: SyncQueue): void {
    row.status = 'pending';
    row.attempts = 0;
    row.retry_count = 0;
    row.next_retry_at = null;
  }

  // ===========================================================================
  // Inbound webhooks (provider → Elchi)
  // ===========================================================================

  /**
   * Receive and authenticate an inbound webhook from any provider.
   *
   * Provider-agnostic: the integration is resolved by slug, its webhook config
   * (secret, signature header/scheme, id header) drives verification, and the
   * result is logged for audit + replay protection. This is the single entry
   * point all carriers/marketplaces call back into.
   *
   * Returns a small status object; the caller (gateway) maps it to an HTTP
   * code. We deliberately return 200-style success even when processing of a
   * verified event fails downstream — the event is logged and can be replayed
   * — but signature failures return an auth error so a misconfigured or
   * malicious sender gets a clear rejection and the event never enters the
   * processing path.
   */
  async receiveWebhook(input: {
    slug: string;
    raw_body_base64?: string;
    raw_body?: string;
    headers?: Record<string, string>;
    trace_id?: string | null;
  }) {
    const slug = String(input.slug ?? '').trim();
    const headers = this.lowercaseHeaders(input.headers);
    const rawBody = input.raw_body_base64
      ? Buffer.from(input.raw_body_base64, 'base64')
      : Buffer.from(input.raw_body ?? '', 'utf8');

    const integration = slug
      ? await this.integrationRepo.findOne({
          where: { slug, isDeleted: false },
        })
      : null;

    if (!integration) {
      /**
       * ⚠️ AUTENTIFIKATSIYASIZ VEKTOR (3nZ3dsgR). Bu yo'lga IMZO
       * TEKSHIRUVIDAN OLDIN, ochiq internetdan har kim kiradi. Ilgari HAR
       * noma'lum-slug so'rovi uchun ~20KB `raw_body` bilan audit qatori
       * yozilardi — ya'ni autentifikatsiyasiz so'rovchi audit jadvalini
       * cheksiz shishira olardi (DoS / disk). Endi:
       *   (a) `raw_body` SAQLANMAYDI — u hujumchi nazoratidagi bulk;
       *   (b) slug boshiga THROTTLE (sukut 60s) — takroriy suiiste'mol qator
       *       SELINI yozmaydi.
       * Suiiste'mol hali KO'RINADI (slug + rejected), lekin arzon.
       */
      if (this.shouldLogUnknownSlug(slug)) {
        await this.saveWebhookLog({
          integration_id: null,
          provider_slug: slug || null,
          delivery_id: null,
          event_type: null,
          signature_valid: false,
          status: 'rejected',
          raw_body: null,
          parsed_payload: null,
          error: 'integration not found',
          trace_id: input.trace_id ?? null,
        });
      }
      return { ok: false, code: 401, reason: 'unknown_provider' };
    }

    const secret = this.decryptCredential(integration.webhook_secret);
    if (!secret) {
      await this.saveWebhookLog({
        integration_id: String(integration.id),
        provider_slug: integration.slug,
        delivery_id: null,
        event_type: null,
        signature_valid: false,
        status: 'rejected',
        raw_body: this.truncateBody(rawBody.toString('utf8')),
        parsed_payload: null,
        error: 'webhook_secret not configured',
        trace_id: input.trace_id ?? null,
      });
      return { ok: false, code: 401, reason: 'not_configured' };
    }

    const signatureHeader = (
      integration.webhook_signature_header ?? 'x-signature'
    ).toLowerCase();
    const signature = headers[signatureHeader] ?? '';
    const algorithm = (integration.webhook_algorithm ??
      'sha256') as HmacAlgorithm;
    // ⚠️ Eski sekret FAQAT rotatsiya oynasi OCHIQ bo'lsa sinaladi (Q82QPgih).
    // Oyna yopiq (yoki vaqt yo'q) bo'lsa `null` uzatiladi — sizib chiqqan
    // eski sekret endi abadiy amal qilmaydi.
    const previousSecret = this.isWebhookPreviousSecretWithinWindow(integration)
      ? this.decryptCredential(integration.webhook_secret_previous)
      : null;

    /**
     * 2-xil SHABLON imzosi (2026-12-03): LDG `X-FCargo-Signature`
     * (`t.d.body`), Elchi standarti `X-Elchi-Timestamp` + `X-Elchi-Signature`
     * (`timestamp.body`) — ikkalasida vaqt ±300 s (eski xabarni qayta
     * yuborish rad etiladi). `custom` — avvalgi umumiy HMAC(body).
     */
    const template = dispatchTemplateOf(integration.dispatch_config);
    const verification =
      template !== 'custom'
        ? verifyTemplateSignature(template, {
            rawBody,
            headers,
            secret,
            previousSecret,
          })
        : verifyHmacSignature({
            rawBody,
            signature,
            secret,
            previousSecret,
            stripPrefix: integration.webhook_signature_prefix ?? undefined,
            algorithm,
          });

    /**
     * ⚠️ SARLAVHA QIYMATI KESILADI (adversarial topilma).
     *
     * `delivery_id` va `event_type` — `varchar` ustunlar, sarlavha esa
     * imzolanmagan va uzunligi cheklanmagan. Haddan tashqari uzun qiymat
     * `INSERT` ni yiqitardi, `saveWebhookLog` esa xatoni YUTIB `null`
     * qaytaradi va oqim davom etardi: ya'ni audit yozuvi ham, replay
     * himoyasi ham JIMGINA o'chib qolardi.
     */
    const deliveryIdHeader =
      integration.webhook_id_header ??
      defaultWebhookSettings(template)?.webhook_id_header ??
      null;
    const deliveryId = deliveryIdHeader
      ? this.clampHeader(headers[deliveryIdHeader.toLowerCase()])
      : null;
    const parsed = this.tryParseJson(rawBody.toString('utf8'));
    const eventType = this.clampHeader(
      this.extractEventType(parsed, headers) ?? undefined,
    );

    if (!verification.valid) {
      await this.saveWebhookLog({
        integration_id: String(integration.id),
        provider_slug: integration.slug,
        delivery_id: deliveryId,
        event_type: eventType,
        signature_valid: false,
        status: 'rejected',
        raw_body: this.truncateBody(rawBody.toString('utf8')),
        parsed_payload: parsed,
        error: `signature ${verification.reason ?? 'invalid'}`,
        trace_id: input.trace_id ?? null,
      });
      this.logger.warn(
        `webhook signature rejected for ${integration.slug}: ${verification.reason}`,
      );
      // Admin Telegram — ulanish bo'yicha soatiga bitta; javobni kutdirmaydi.
      void this.alertRejectedSignature(
        integration,
        String(verification.reason ?? 'invalid'),
      ).catch(() => undefined);
      return { ok: false, code: 401, reason: 'invalid_signature' };
    }

    // Replay protection depends on a per-delivery id. Surface (and optionally
    // enforce) its absence so a provider silently shipping no delivery id can't
    // leave replay protection quietly disabled.
    if (!deliveryId) {
      if (this.requireDeliveryId && integration.webhook_id_header) {
        await this.saveWebhookLog({
          integration_id: String(integration.id),
          provider_slug: integration.slug,
          delivery_id: null,
          event_type: eventType,
          signature_valid: true,
          status: 'rejected',
          raw_body: this.truncateBody(rawBody.toString('utf8')),
          parsed_payload: parsed,
          error: `missing delivery id header '${integration.webhook_id_header}'`,
          trace_id: input.trace_id ?? null,
        });
        return { ok: false, code: 400, reason: 'missing_delivery_id' };
      }
      this.logger.warn(
        `webhook for ${integration.slug} has no delivery id — replay protection inactive for this event`,
      );
    }

    // Replay protection: if this provider sends a delivery id and we've
    // already logged it, treat as an idempotent re-delivery.
    if (deliveryId) {
      const existing = await this.webhookLogRepo.findOne({
        where: {
          integration_id: String(integration.id),
          delivery_id: deliveryId,
        },
      });
      if (existing) {
        return { ok: true, code: 200, reason: 'duplicate', replay: true };
      }
    }

    const logResult = await this.saveWebhookLog({
      integration_id: String(integration.id),
      provider_slug: integration.slug,
      delivery_id: deliveryId,
      event_type: eventType,
      signature_valid: true,
      status: 'verified',
      raw_body: this.truncateBody(rawBody.toString('utf8')),
      parsed_payload: parsed,
      error: null,
      trace_id: input.trace_id ?? null,
    });

    /**
     * ⚠️ BIR VAQTDA KELGAN NUSXA — HODISA QO'LLANMAYDI (audit P1).
     *
     * `:4875` dagi oldindan tekshiruv poyga oynasida ikkinchi nusxani
     * ko'rmaydi; unikal indeks esa ko'radi. Ilgari bu holat jimgina `null`
     * bo'lib o'tib ketardi va hodisa IKKI MARTA qo'llanardi.
     *
     * 200 qaytaramiz: provayder uchun bu muvaffaqiyatli yetkazish — u
     * haqiqatan yetkazgan, biz esa allaqachon qabul qilganmiz.
     */
    if (logResult === 'duplicate') {
      return { ok: true, code: 200, reason: 'duplicate', replay: true };
    }
    const log = logResult;

    await this.activityLog.log({
      entity_type: 'ProviderWebhook',
      entity_id: log?.id ?? deliveryId ?? integration.slug,
      action: ActivityAction.WEBHOOK_RECEIVED,
      new_value: { event_type: eventType, provider: integration.slug },
      metadata: { delivery_id: deliveryId },
    });

    // Apply the event to the linked shipment (status tracking). Best-effort:
    // a payload we can't map, or an order we don't have a shipment for, is
    // logged but never fails the webhook — the provider still gets a 200 and
    // the raw event stays in the log for replay.
    return this.applyVerifiedWebhook(
      integration,
      parsed,
      log?.id ?? null,
      eventType,
      deliveryId,
    );
  }

  /**
   * IMZOSI TEKSHIRILGAN HODISANI QO'LLASH — kiruvchi webhook VA qayta ishlash
   * (Xd88lHGq) shu bitta yo'ldan o'tadi.
   *
   * Ikki nusxa bo'lsa darvozalar (master, `webhook_enabled`, to'lov shoxi)
   * asta bir-biridan farq qila boshlardi va qayta ishlash o'chiq ulanish
   * hodisasini jimgina qo'llab yuborardi.
   */
  private async applyVerifiedWebhook(
    integration: ExternalIntegration,
    parsed: Record<string, unknown> | null,
    logId: string | null,
    eventType: string | null,
    deliveryId: string | null,
  ) {
    const log = logId ? { id: logId } : null;
    /**
     * ⚠️ KILL-SWITCH ASIMMETRIYASI (audit H2).
     *
     * `receiveWebhook` `is_active` ni TEKSHIRMASDI: o'chirilgan kargoning
     * webhooki hamon buyurtma statusini o'zgartirardi va COD qarzini
     * yozardi. Ya'ni "to'xtatish" tugmasi faqat yarim ishlardi va operator
     * ulanish o'chiq deb o'ylab yurardi.
     *
     * ⚠️ 200 QAYTARAMIZ, rad etmaymiz. Non-2xx bo'lsa provayder qayta
     * yuborishni boshlaydi va navbatini to'ldiradi — holbuki muammo bizda
     * emas, qaror bizda. Hodisa JURNALGA yoziladi (qayta ijro uchun), lekin
     * QO'LLANMAYDI. PCS'dagi boshqaruv paneli ham aynan shu xatti-harakatni
     * tasvirlaydi: "o'chirilsa hodisalar jurnalga yoziladi, lekin
     * qo'llanmaydi".
     */
    if (!integration.is_active) {
      this.logger.warn(
        `webhook SKIPPED for ${integration.slug}: ulanish o'chirilgan — ` +
          "hodisa jurnalga yozildi, lekin qo'llanmadi",
      );
      if (log?.id) {
        await this.markWebhookProcessed(log.id, 'integration_inactive');
      }
      return {
        ok: true,
        code: 200,
        reason: 'integration_inactive',
        event_type: eventType,
        delivery_id: deliveryId,
        log_id: log?.id ?? null,
        shipment: { outcome: 'skipped_inactive' as const },
      };
    }

    /**
     * ⚠️ KIRUVCHI WEBHOOK O'CHIQ (DOZ6dtJn) — master yoqiq, lekin operator
     * faqat kiruvchi oqimni to'xtatgan. Hodisa jurnalga `skipped_disabled`
     * bilan yoziladi (keyin qayta ishlatish mumkin), lekin QO'LLANMAYDI.
     * Provayderga 200: muammo bizda emas, qaror bizda — non-2xx bo'lsa u
     * qayta yuborishni boshlab navbatini to'ldirardi. Chiquvchi jo'natish
     * bu kalitga bog'liq emas.
     */
    if (integration.webhook_enabled === false) {
      this.logger.warn(
        `webhook SKIPPED for ${integration.slug}: kiruvchi webhook o'chirilgan — ` +
          "hodisa jurnalga yozildi, lekin qo'llanmadi",
      );
      if (log?.id) {
        await this.markWebhookSkippedDisabled(log.id);
      }
      return {
        ok: true,
        code: 200,
        reason: 'webhook_disabled',
        event_type: eventType,
        delivery_id: deliveryId,
        log_id: log?.id ?? null,
        shipment: { outcome: 'skipped_disabled' as const },
      };
    }

    /**
     * TO'LOV SHOXI — posilka yo'lidan OLDIN (audit P1/P2).
     *
     * ⚠️ NEGA OLDIN. To'lov hodisasida posilka YO'Q: mijoz pul to'lagan,
     * bu jo'natma haqidagi xabar emas. `applyWebhookToShipment` esa mavjud
     * posilka izlaydi va topmasa `no_shipment` qaytaradi — undan keyin
     * kiruvchi buyurtma yo'li sinaladi va u `role !== 'source'` deb rad
     * etadi. Natijada to'lov hodisasi imzo tekshiruvidan o'tib, keyin
     * JIMGINA yo'qolardi.
     *
     * Shox `role === 'payment'` bo'lganda ishlaydi va o'z natijasini
     * qaytarib, qolgan yo'llarni umuman ishga tushirmaydi.
     */
    if (integration.role === 'payment') {
      const payment = await this.applyWebhookToPayment(
        integration,
        parsed,
        log?.id ?? null,
      );
      if (log?.id) {
        await this.markWebhookProcessed(
          log.id,
          payment.outcome,
          payment.reason ?? undefined,
        );
      }
      return {
        ok: true,
        code: 200,
        reason: 'accepted',
        event_type: eventType,
        delivery_id: deliveryId,
        log_id: log?.id ?? null,
        payment,
      };
    }

    const applied = await this.applyWebhookToShipment(integration, parsed);

    /**
     * KIRUVCHI BUYURTMA — CRM voronkasi yo'li (audit P5/EI-10).
     *
     * Tartib ATAYLAB shunday: avval MAVJUD posilka qidiriladi, topilmasa
     * buyurtma yaratishga o'tiladi. Nega:
     *
     *  1. Mavjud xatti-harakat o'zgarmaydi — posilka topilsa, ilgarigidek
     *     status yangilanadi. Ya'ni bu qo'shimcha, almashtirish emas.
     *  2. `no_shipment` bugun BOSHI BERK ko'cha: hodisa jurnalga tushadi va
     *     hech narsa bo'lmaydi. Aynan shu yerda CRM bitimi buyurtmaga
     *     aylanishi kerak.
     *
     * `no_paths`/`no_status` ham ro'yxatda, chunki faqat buyurtma qabul
     * qiladigan CRM'da `webhook_payload_paths` umuman sozlanmaydi — u
     * posilka kuzatish uchun kerak.
     */
    const inbound = INBOUND_ORDER_OUTCOMES.has(applied.outcome)
      ? await this.applyWebhookToInboundOrder(integration, parsed)
      : null;

    /**
     * Jurnalga YAKUNIY natija yoziladi. Buyurtma yaratish urinishi bo'lsa,
     * operator uchun muhim natija o'shanisi: `no_shipment` deb yozib qo'ysak,
     * buyurtma yaratilgani logda KO'RINMASDI.
     */
    if (log?.id) {
      /**
       * ⚠️ SABAB HAM YOZILADI (adversarial tekshiruv). Ilgari jurnalda
       * faqat `apply: inbound_failed` turardi — "market_id sozlanmagan",
       * "tuman aniqlanmadi" va "telefon yo'q" bir xil ko'rinardi, ya'ni
       * operator nima tuzatishini BILMASDI.
       */
      const outcome =
        inbound && inbound.outcome !== 'inbound_disabled'
          ? inbound.outcome
          : applied.outcome;
      await this.markWebhookProcessed(
        log.id,
        outcome,
        inbound?.reason ?? undefined,
      );
    }

    return {
      ok: true,
      code: 200,
      reason: 'accepted',
      event_type: eventType,
      delivery_id: deliveryId,
      log_id: log?.id ?? null,
      shipment: applied,
      ...(inbound && inbound.outcome !== 'inbound_disabled'
        ? { inbound_order: inbound }
        : {}),
    };
  }

  /**
   * TO'LOV HODISASI → BUYURTMA (audit P1/P2).
   *
   * ⚠️ PULNI KASSAGA KO'CHIRMAYDI. Foydalanuvchi qarori (2026-09-13):
   * onlayn pul hozircha kassaga yozilmaydi, faqat daftarga
   * (`payment_transactions`) va buyurtmaning to'lov maydonlariga. Kompaniya
   * balansi bu pulni hali ko'rmaydi — bu BILIB QILINGAN vaqtinchalik holat.
   *
   * ⚠️ HECH QACHON XATO OTMAYDI. To'lov tizimi non-2xx olsa tranzaksiyani
   * BEKOR qilishi yoki qayta-qayta yuborishi mumkin — ikkisi ham pul bilan
   * bog'liq zarar. Natija jurnalga yoziladi, javob esa 200.
   */
  private async applyWebhookToPayment(
    integration: ExternalIntegration,
    parsed: Record<string, unknown> | null,
    webhookLogId: string | null,
  ): Promise<{
    outcome:
      | 'payment_disabled'
      | 'payment_no_config'
      | 'payment_no_transaction_id'
      | 'payment_no_status'
      | 'payment_unmapped_status'
      | 'payment_no_order_ref'
      | 'payment_duplicate'
      | 'payment_recorded'
      | 'payment_not_applied'
      | 'payment_failed';
    reason?: string;
    transaction_id?: string;
    order_id?: string | null;
    amount?: number;
    status?: string;
  }> {
    const cfg = integration.payment_config;
    if (!cfg?.enabled) return { outcome: 'payment_disabled' };
    if (!parsed) {
      return { outcome: 'payment_no_config', reason: 'JSON tana yo‘q' };
    }

    /**
     * ⚠️ XARITA SHART. Provayderlarning holat qiymatlari butunlay boshqacha
     * ("paid", 2, "CONFIRMED") — taxmin qilib bo'lmaydi. Xaritasiz hech bir
     * hodisa qo'llanmaydi, aks holda noma'lum qiymat "to'landi" deb
     * o'qilib ketardi.
     */
    if (!cfg.status_map || !Object.keys(cfg.status_map).length) {
      this.logger.warn(
        `payment SKIPPED for ${integration.slug}: status_map sozlanmagan`,
      );
      return { outcome: 'payment_no_config', reason: 'status_map yo‘q' };
    }

    const txnId = this.stringifyPath(
      this.extractPath(parsed, cfg.transaction_id_path),
    );
    if (!txnId) {
      this.logger.warn(
        `payment SKIPPED for ${integration.slug}: tranzaksiya id yo‘q ` +
          `(transaction_id_path='${cfg.transaction_id_path ?? ''}')`,
      );
      return { outcome: 'payment_no_transaction_id' };
    }

    const providerStatus = this.stringifyPath(
      this.extractPath(parsed, cfg.status_path),
    );
    if (!providerStatus) {
      return { outcome: 'payment_no_status' };
    }

    /**
     * Xom holatni BIZNING holatga aylantirish. Solishtirish satr sifatida
     * va registrga sezgir emas: provayderlar 2 (son) ham, "PAID" ham
     * yuboradi.
     */
    const needle = providerStatus.toLowerCase();
    let ourStatus: string | null = null;
    for (const [ours, theirs] of Object.entries(cfg.status_map)) {
      const list = Array.isArray(theirs) ? theirs : [];
      if (list.some((v) => String(v ?? '').toLowerCase() === needle)) {
        ourStatus = ours;
        break;
      }
    }
    if (!ourStatus) {
      this.logger.warn(
        `payment UNMAPPED for ${integration.slug}: provider status ` +
          `'${providerStatus}' xaritada yo‘q`,
      );
      return {
        outcome: 'payment_unmapped_status',
        reason: `xaritada yo‘q: ${providerStatus}`,
        transaction_id: txnId,
      };
    }

    /**
     * SUMMA havoladan OLDIN o'qiladi — adversarial topilma.
     *
     * Ilgari havola yo'q bo'lganda yozuv `amount: 0` bilan saqlanardi:
     * ya'ni pulni kuzatish uchun yaratilgan YAGONA qator summani
     * YO'QOTARDI. "Pul keldi, lekin qancha ekani ma'lum emas" — bu
     * kuzatuvning ma'nosini butunlay yo'q qiladi.
     *
     * `amount_in_tiyin` bo'lsa 100 ga bo'linadi — to'lov tizimlari
     * (Payme, Click) summani tiyinda yuboradi va 100 000 so'm 10 000 000
     * bo'lib kelardi: buyurtma narxidan 100 baravar oshib, ortiqcha to'lov
     * darvozasiga urilib, HAR BIR to'lov rad etilardi.
     */
    const rawAmount = this.extractPath(parsed, cfg.amount_path);
    const parsedAmount = Number(
      typeof rawAmount === 'string' ? rawAmount.trim() : rawAmount,
    );
    const amount = Number.isFinite(parsedAmount)
      ? cfg.amount_in_tiyin
        ? parsedAmount / 100
        : parsedAmount
      : NaN;
    const currency =
      this.stringifyPath(this.extractPath(parsed, cfg.currency_path)) ?? 'UZS';

    const orderRef = this.stringifyPath(
      this.extractPath(parsed, cfg.order_ref_path),
    );
    if (!orderRef) {
      /**
       * Buyurtma havolasi yo'q — pul kelgan, lekin kimga tegishli ekani
       * ma'lum emas. Yozuv SAQLANADI (pulni kuzatish shart), buyurtmaga
       * qo'llanmaydi.
       */
      await this.recordPaymentTxn({
        integration,
        txnId,
        orderRef: null,
        // Summa YOZILADI — pulni kuzatishning butun maqsadi shu.
        amount: Number.isFinite(amount) ? amount : 0,
        currency,
        ourStatus,
        providerStatus,
        outcome: 'order_ref_missing',
        webhookLogId,
      });
      return { outcome: 'payment_no_order_ref', transaction_id: txnId };
    }

    /**
     * ⚠️ QAT'IY DUBLIKAT TO'SIG'I — QO'LLASHDAN OLDIN.
     *
     * To'lov tizimlari bir hodisani qayta-qayta yuboradi (bu ularning
     * normal xatti-harakati). UNIQUE `(integration_id, transaction_id)`
     * ikkinchi nusxani DB darajasida to'sadi — pulni ikki marta qo'llash
     * eng qimmat xato bo'lardi.
     */
    const txnRow = await this.claimPaymentTxn({
      integration,
      txnId,
      orderRef,
      amount: Number.isFinite(amount) ? amount : 0,
      currency,
      ourStatus,
      providerStatus,
      webhookLogId,
    });
    if (!txnRow) {
      return {
        outcome: 'payment_duplicate',
        transaction_id: txnId,
        status: ourStatus,
      };
    }

    try {
      const res = await this.rmqRequestStrict<{
        data?: {
          outcome?: string;
          order_id?: string;
          paid_online_amount?: number;
          payment_status?: string | null;
        };
      }>(
        this.orderClient,
        { cmd: 'order.payment.record' },
        {
          integration_slug: integration.slug,
          provider_transaction_id: txnId,
          /**
           * Tenant darvozasi uchun: ulanish marketga bog'langan bo'lsa,
           * to'lov faqat o'sha marketning buyurtmasiga yozilishi mumkin.
           */
          integration_market_id: integration.market_id ?? null,
          order_ref: orderRef,
          order_ref_field: cfg.order_ref_field ?? 'id',
          amount,
          currency,
          status: ourStatus,
        },
        30_000,
      );

      /**
       * ⚠️ `null` = TIMEOUT. Buyurtma YANGILANGAN bo'lishi mumkin — yozuv
       * o'chirilmaydi, aks holda keyingi nusxa to'lovni IKKI MARTA
       * qo'llardi. Natija ko'rinadigan qilinadi.
       */
      if (res === null) {
        await this.paymentTxnRepo
          .update({ id: txnRow.id }, { apply_outcome: 'timeout' })
          .catch(() => undefined);
        this.logger.error(
          `payment TIMEOUT for ${integration.slug} (txn=${txnId}) — ` +
            'buyurtma yangilangan bo‘lishi mumkin, tekshirish kerak',
        );
        return {
          outcome: 'payment_failed',
          reason: 'order service javob bermadi (30s)',
          transaction_id: txnId,
        };
      }

      const outcome = String(res?.data?.outcome ?? 'unknown');
      await this.paymentTxnRepo
        .update(
          { id: txnRow.id },
          {
            apply_outcome: outcome.slice(0, 32),
            order_id: res?.data?.order_id ?? null,
          },
        )
        .catch(() => undefined);

      if (outcome === 'recorded') {
        return {
          outcome: 'payment_recorded',
          transaction_id: txnId,
          order_id: res?.data?.order_id ?? null,
          amount,
          status: ourStatus,
        };
      }

      /**
       * Qo'llanmadi (buyurtma topilmadi, yopilgan, summa oshdi) — yozuv
       * SAQLANADI. Pul kelgan; uni kuzatmasak yo'qolgan pul bo'lardi.
       */
      this.logger.warn(
        `payment NOT applied for ${integration.slug} (txn=${txnId}): ${outcome}`,
      );
      return {
        outcome: 'payment_not_applied',
        reason: outcome,
        transaction_id: txnId,
        amount,
        status: ourStatus,
      };
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'order service error';
      await this.paymentTxnRepo
        .update({ id: txnRow.id }, { apply_outcome: 'error' })
        .catch(() => undefined);
      this.logger.error(
        `payment FAILED for ${integration.slug} (txn=${txnId}): ${reason}`,
      );
      return { outcome: 'payment_failed', reason, transaction_id: txnId };
    }
  }

  /**
   * To'lov yozuvini "band qilish" — UNIQUE indeks orqali.
   *
   * `null` qaytsa: shu tranzaksiya allaqachon qayd etilgan (takroriy
   * yetkazish yoki bir vaqtda kelgan nusxa). Xato OTILMAYDI.
   *
   * ⚠️ Faqat unique buzilishi (`23505`) dublikat deb hisoblanadi. Boshqa DB
   * xatosini dublikat deb yutib yuborsak, to'lov jimgina qo'llanmay
   * qolardi — pul kelib, tizim buni bilmasdi.
   */
  private async claimPaymentTxn(input: {
    integration: ExternalIntegration;
    txnId: string;
    orderRef: string | null;
    amount: number;
    currency: string;
    ourStatus: string;
    providerStatus: string;
    webhookLogId: string | null;
  }): Promise<PaymentTransaction | null> {
    try {
      const row = this.paymentTxnRepo.create({
        integration_id: String(input.integration.id),
        provider_transaction_id: input.txnId,
        order_id: null,
        order_ref: input.orderRef,
        amount: input.amount,
        currency: input.currency.slice(0, 8),
        status: input.ourStatus.slice(0, 24),
        provider_status: input.providerStatus,
        apply_outcome: null,
        webhook_log_id: input.webhookLogId,
      });
      return await this.paymentTxnRepo.save(row);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === '23505') {
        this.logger.warn(
          `payment txn ${input.txnId} allaqachon qayd etilgan ` +
            `(integration=${input.integration.id}) — qo‘llanmaydi`,
        );
        return null;
      }
      throw error;
    }
  }

  /** Buyurtmaga bog'lanmagan to'lovni ham yozib qo'yish (pul kuzatilishi shart). */
  private async recordPaymentTxn(input: {
    integration: ExternalIntegration;
    txnId: string;
    orderRef: string | null;
    amount: number;
    currency: string;
    ourStatus: string;
    providerStatus: string;
    outcome: string;
    webhookLogId: string | null;
  }): Promise<void> {
    const row = await this.claimPaymentTxn(input).catch(() => null);
    if (row) {
      await this.paymentTxnRepo
        .update({ id: row.id }, { apply_outcome: input.outcome.slice(0, 32) })
        .catch(() => undefined);
    }
  }

  /**
   * CRM BITIMI → BUYURTMA (audit P5/P7/EI-10).
   *
   * Buyurtma yaratishning O'ZI bu yerda YOZILMAYDI — `order.receive_external`
   * ga topshiriladi. Nega: u yo'lda dublikat tekshiruvi
   * (`external_id` + `operator`), telefon normalizatsiyasi, tuman aniqlash,
   * mahsulot qatorlari va viloyat FK himoyasi ALLAQACHON bor va testlangan
   * (EI-02/05/06/12 tuzatishlari). Ikkinchi nusxa yozish o'sha
   * tuzatishlarning hammasini qaytadan takrorlashni talab qilardi va bir
   * kuni ikkisi bir-biridan uzoqlashardi.
   *
   * ⚠️ HECH QACHON XATO OTMAYDI. Webhook 200 olishi kerak: non-2xx bo'lsa
   * CRM qayta yuborishni boshlaydi, holbuki muammo sozlamada (masalan
   * `market_id` yo'q) va qayta yuborish yordam bermaydi. Natija jurnalga
   * yoziladi — operator shu yerdan ko'radi.
   */
  private async applyWebhookToInboundOrder(
    integration: ExternalIntegration,
    parsed: Record<string, unknown> | null,
  ): Promise<{
    outcome:
      | 'inbound_disabled'
      | 'inbound_wrong_role'
      | 'inbound_no_gate'
      | 'inbound_no_deal'
      | 'inbound_other_funnel'
      | 'inbound_no_funnel'
      | 'inbound_no_stage'
      | 'inbound_stage_skipped'
      | 'inbound_no_external_id'
      | 'inbound_race'
      | 'inbound_timeout'
      | 'inbound_failed'
      | 'inbound_duplicate'
      | 'inbound_created';
    order_id?: string;
    external_id?: string | null;
    stage?: string | null;
    reason?: string;
  }> {
    const cfg = integration.inbound_order_config;
    if (!cfg?.enabled) return { outcome: 'inbound_disabled' };

    /**
     * ROL DARVOZASI (H1 naqshi). Buyurtma faqat `source` roli orqali
     * kiradi. Kargo yoki to'lov tizimi ulanishida bu yo'l yoqilgan bo'lsa
     * — sozlama xatosi: kargo bizga buyurtma bermaydi, biz unga beramiz.
     */
    if (integration.role !== 'source') {
      this.logger.warn(
        `inbound order SKIPPED for ${integration.slug}: role='${integration.role}', ` +
          "faqat 'source' buyurtma yaratadi",
      );
      return { outcome: 'inbound_wrong_role' };
    }

    const stages = (cfg.create_on_stages ?? [])
      .map((v) => String(v ?? '').trim())
      .filter(Boolean);
    const events = (cfg.create_on_events ?? [])
      .map((v) => String(v ?? '').trim())
      .filter(Boolean);

    /**
     * ⚠️ DARVOZASIZ YARATMAYMIZ — hatto yozish validatsiyasi o'tib ketgan
     * bo'lsa ham (eski qator, qo'lda SQL, migratsiyadan keyingi holat).
     * Ochiq qolgan darvoza "bitim yaratildi" hodisasidan chala buyurtma
     * yasardi va dublikat tekshiruvi keyin to'g'ri ma'lumotni to'sardi.
     */
    if (!stages.length && !events.length) {
      this.logger.warn(
        `inbound order SKIPPED for ${integration.slug}: darvoza sozlanmagan ` +
          "(create_on_stages/create_on_events bo'sh)",
      );
      return { outcome: 'inbound_no_gate' };
    }

    const dealRaw = this.extractPath(parsed, cfg.deal_path);
    /**
     * CRM ba'zan bitimlarni MASSIV qilib yuboradi (Bitrix batch, amoCRM
     * `leads.status[]`). Bir elementli massivni ochib olamiz; ko'p
     * elementli bo'lsa ham hammasini emas, BIRINCHISINI olmaymiz —
     * jimgina yo'qotish eng yomon holat, shuning uchun rad etamiz.
     */
    const deal = Array.isArray(dealRaw)
      ? dealRaw.length === 1
        ? dealRaw[0]
        : null
      : dealRaw;

    if (!deal || typeof deal !== 'object') {
      this.logger.warn(
        `inbound order SKIPPED for ${integration.slug}: bitim obyekti topilmadi ` +
          `(deal_path='${cfg.deal_path ?? ''}'` +
          (Array.isArray(dealRaw)
            ? `, massivda ${dealRaw.length} element`
            : '') +
          ')',
      );
      return { outcome: 'inbound_no_deal' };
    }
    const dealObj = deal as Record<string, unknown>;

    // Voronka darvozasi — boshqa voronkaning bitimi bizga tegishli emas.
    if (cfg.funnel_id) {
      const funnel = this.stringifyPath(
        this.extractPath(dealObj, cfg.funnel_path),
      );
      /**
       * ⚠️ IKKI HOLAT AJRATILADI (adversarial topilma).
       *
       * Qiymat UMUMAN topilmasa — bu `funnel_path` XATO yozilgani, ya'ni
       * sozlama nuqsoni: darvoza HAR BIR bitimni to'sib turadi va jurnalda
       * hech qanday xato ko'rinmasdi ("processed", sababsiz). Operator
       * "nega buyurtma kelmayapti?" degan savolga javob topa olmasdi.
       *
       * Qiymat bor, lekin boshqa — bu KUTILGAN holat (boshqa voronkaning
       * bitimi) va jurnalni ifloslantirmasligi kerak.
       */
      if (!funnel) {
        this.logger.warn(
          `inbound order SKIPPED for ${integration.slug}: voronka qiymati yo'q ` +
            `(funnel_path='${cfg.funnel_path ?? ''}')`,
        );
        return { outcome: 'inbound_no_funnel' };
      }
      if (funnel !== String(cfg.funnel_id)) {
        return { outcome: 'inbound_other_funnel', stage: null };
      }
    }

    const stage = stages.length
      ? this.stringifyPath(this.extractPath(dealObj, cfg.stage_path))
      : null;

    /**
     * Darvozalar OR bilan birlashadi: bosqich mos kelsa YOKI hodisa turi
     * mos kelsa yaratiladi. Nega OR: CRM'lar ikki xil ishlaydi — biri
     * bosqich id'sini payload ichida beradi, ikkinchisi alohida hodisa
     * turini yuboradi (`deal.won`). Ikkisini AND qilsak, faqat ikkisini
     * ham yuboradigan CRM ishlardi.
     */
    const stageMatch = Boolean(stage && stages.includes(stage));
    /**
     * ⚠️ Hodisa turi TANADAN o'qiladi, sarlavhadan EMAS — sarlavha imzoga
     * kirmaydi va uni o'zgartirib darvozani ochib yuborish mumkin edi.
     */
    const bodyEvent = this.extractEventTypeFromBody(parsed);
    const eventMatch = Boolean(bodyEvent && events.includes(bodyEvent));

    if (!stageMatch && !eventMatch) {
      if (stages.length && !stage) {
        this.logger.warn(
          `inbound order SKIPPED for ${integration.slug}: bosqich qiymati yo'q ` +
            `(stage_path='${cfg.stage_path ?? ''}')`,
        );
        return { outcome: 'inbound_no_stage' };
      }
      // Kutilgan holat: bitim boshqa bosqichda yurgan — shovqin qilmaymiz.
      return { outcome: 'inbound_stage_skipped', stage };
    }

    /**
     * ⚠️ BITIM ID'SI SHART — DUBLIKAT TO'SIG'INING YAGONA TAYANCHI.
     *
     * `receiveExternalOrders` dublikatni `(external_id, operator)` bo'yicha
     * tekshiradi, LEKIN `external_id` null bo'lsa tekshiruvni butunlay
     * o'tkazib yuboradi (`order-lifecycle.service.ts:3747` — `if (externalId)`).
     *
     * Tortib olish yo'lida bu chidamli edi: importni operator qo'lda ishga
     * tushiradi. CRM webhooki esa bitim hayotining HAR qadamida keladi —
     * ya'ni id bo'lmasa bitta bitim o'nlab buyurtma yasardi va hech kim
     * sababini tushunmasdi.
     *
     * Shu bois id yo'q bo'lsa YARATMAYMIZ. Kalit nomi `field_mapping.id_field`
     * dan olinadi — order-service'dagi AYNI sukut qiymati bilan (`'id'`),
     * aks holda bu yerda o'tib, o'sha yerda null bo'lib qolardi.
     */
    const idField = integration.field_mapping?.id_field ?? 'id';
    const dealId = this.stringifyPath(this.extractPath(dealObj, idField));
    if (!dealId) {
      this.logger.warn(
        `inbound order SKIPPED for ${integration.slug}: bitim id'si yo'q ` +
          `(id_field='${idField}') — dublikat to'sig'i ishlamaydi, ` +
          'shuning uchun buyurtma yaratilmadi',
      );
      return { outcome: 'inbound_no_external_id', stage };
    }

    /**
     * ⚠️ QAT'IY DUBLIKAT TO'SIG'I — YARATISHDAN OLDIN (adversarial topilma).
     *
     * `receiveExternalOrders` dublikatni O'QIB tekshiradi, keyin yaratadi;
     * ikkisi orasida tuman aniqlash va mijoz yaratish uchun RMQ borish-
     * kelishlari bor, ya'ni poyga oynasi yuzlab millisekund. CRM esa bitta
     * harakat uchun bir nechta webhook yuboradi (bosqich + mas'ul + maydon
     * o'zgardi) va hammasi AYNI bosqichni tashiydi — ya'ni hammasi
     * darvozadan o'tadi. Ikkisi bir vaqtda kelsa ikkisi ham "yo'q" deb
     * o'qib, IKKI buyurtma yasardi.
     *
     * `inbound_deal_refs` dagi UNIQUE indeks buni DB darajasida to'sadi:
     * ikkinchi yozuv xato oladi. `orders` ustiga unique qo'yib bo'lmaydi —
     * eski ma'lumotdagi dublikat migratsiyani yiqitardi.
     */
    const dealRef = await this.claimInboundDeal(
      String(integration.id),
      dealId,
      stage,
    );
    if (!dealRef) {
      return { outcome: 'inbound_race', external_id: dealId, stage };
    }

    /**
     * Yaratishni order-service bajaradi. `rmqRequestStrict` — oddiy
     * `rmqRequest` HAMMA xatoni yutib `null` qaytaradi, ya'ni "market_id
     * sozlanmagan" kabi aniq sabab jurnalga umuman tushmasdi.
     */
    try {
      const res = await this.rmqRequestStrict<{
        data?: {
          created?: Array<{ id: string; external_id: string | null }>;
          skipped?: Array<{ external_id: string | null; reason: string }>;
        };
      }>(
        this.orderClient,
        { cmd: 'order.receive_external' },
        {
          integration_id: String(integration.id),
          orders: [dealObj],
          /**
           * ⚠️ QAT'IY REJIM — CRM yo'lida TAXMIN QILISH TAQIQLANADI.
           *
           * Tortib olishni operator qo'lda ishga tushiradi va natijani
           * ko'radi; CRM webhooki esa to'xtovsiz keladi va hech kim
           * qaramaydi. Shu bois "aniqlanmasa taxmin qil" bu yerda xavfli:
           * tuman mos kelmasa posilka jimgina boshqa viloyatga ketardi,
           * narx kaliti mos kelmasa COD 0 bo'lib pul yo'qolardi.
           */
          options: { strict: true },
        },
        /**
         * ⚠️ 30 SEKUND, sukutdagi 5 EMAS (adversarial topilma).
         *
         * Buyurtma yaratish yo'lida bir nechta RMQ borish-kelishi bor
         * (tuman, mijoz, keyin yozish). 5 sekund yetmasa `rmqRequestStrict`
         * `null` qaytaradi — holbuki buyurtma YARATILGAN bo'lishi mumkin.
         */
        30_000,
      );

      /**
       * ⚠️ `null` = TIMEOUT (`rmqRequestStrict` shunda `null` qaytaradi).
       *
       * Bu "yaratilmadi" DEGANI EMAS: order-service ishni tugatgan, faqat
       * javob yetib kelmagan bo'lishi mumkin. Shu bois:
       *   • natija `inbound_timeout` — `inbound_failed` emas (jurnalda
       *     "yiqildi" deb yozish noto'g'ri xulosaga olib borardi);
       *   • band qilish BEKOR QILINMAYDI — aks holda keyingi webhook
       *     ikkinchi buyurtma yasashi mumkin edi.
       */
      if (res === null) {
        this.logger.error(
          `inbound order TIMEOUT for ${integration.slug} (deal=${dealId}) — ` +
            "buyurtma yaratilgan bo'lishi mumkin, band qilish saqlanadi",
        );
        return {
          outcome: 'inbound_timeout',
          external_id: dealId,
          stage,
          reason: 'order service javob bermadi (30s)',
        };
      }

      const created = res?.data?.created ?? [];
      const skipped = res?.data?.skipped ?? [];

      if (created.length) {
        // Bog'lanishni yozib qo'yamiz — keyin "qaysi bitim qaysi buyurtma"
        // savoliga javob shu yerdan chiqadi.
        await this.inboundDealRefRepo
          .update({ id: dealRef.id }, { order_id: String(created[0].id) })
          .catch(() => undefined);

        await this.activityLog.log({
          entity_type: 'Order',
          entity_id: created[0].id,
          action: ActivityAction.CREATED,
          new_value: {
            source: 'crm_webhook',
            provider: integration.slug,
            stage,
            external_id: created[0].external_id,
          },
          metadata: { integration_id: String(integration.id) },
        });
        return {
          outcome: 'inbound_created',
          order_id: created[0].id,
          external_id: created[0].external_id,
          stage,
        };
      }

      /**
       * `already_exists` — KUTILGAN holat, xato emas: CRM bir bitimni
       * bosqich o'zgargan sayin qayta yuboradi. Dublikat tekshiruvi
       * (`external_id` + `operator`) aynan shuni to'sadi.
       */
      const reason = skipped[0]?.reason ?? 'unknown';
      if (reason === 'already_exists') {
        return {
          outcome: 'inbound_duplicate',
          external_id: skipped[0]?.external_id ?? null,
          stage,
        };
      }

      /**
       * ⚠️ YARATILMADI — REF O'CHIRILADI. Aks holda bog'lanish qolib,
       * buyurtma esa hech qachon yaratilmasdi: keyingi webhook "dublikat"
       * deb to'silib, muammo ABADIY qotib qolardi. Sozlama tuzatilgach
       * CRM keyingi hodisada qayta urinishi kerak.
       */
      await this.releaseInboundDeal(dealRef.id);
      this.logger.warn(
        `inbound order NOT created for ${integration.slug}: ${reason}`,
      );
      return { outcome: 'inbound_failed', reason, stage };
    } catch (error) {
      /**
       * Sozlama xatosi (market_id yo'q, tuman topilmadi) yoki
       * order-service yiqilgan. Webhook baribir 200 oladi — qayta
       * yuborish yordam bermaydi, sozlamani tuzatish kerak.
       */
      const reason =
        error instanceof Error ? error.message : 'order service unavailable';
      // Yuqoridagi bilan ayni sabab: qayta urinish imkoni ochiq qolishi kerak.
      await this.releaseInboundDeal(dealRef.id);
      this.logger.error(
        `inbound order FAILED for ${integration.slug}: ${reason}`,
      );
      return { outcome: 'inbound_failed', reason, stage };
    }
  }

  /**
   * Resolve a webhook payload to a shipment status update. Returns an outcome
   * tag (rather than throwing) so the caller can record it on the log without
   * the webhook failing.
   *
   * Steps: read the configured payload paths → find the shipment by
   * external_ref/tracking → map the provider status → persist the new status.
   * A terminal action (sell/cancel/return) is surfaced in the outcome for the
   * order-driving step (D3b) but not acted upon here.
   */
  private async applyWebhookToShipment(
    integration: ExternalIntegration,
    parsed: Record<string, unknown> | null,
  ): Promise<{
    outcome:
      | 'no_paths'
      | 'no_status'
      | 'no_shipment'
      | 'unmapped'
      | 'unchanged'
      | 'updated'
      | 'test_event';
    internal_status?: string;
    action?: string;
    order_id?: string;
  }> {
    const template = dispatchTemplateOf(integration.dispatch_config);
    if (template !== 'custom') {
      return this.applyTemplateWebhookToShipment(integration, template, parsed);
    }
    const paths = integration.webhook_payload_paths;
    if (!paths || !parsed) return { outcome: 'no_paths' };

    const providerStatus = paths.status
      ? this.stringifyPath(this.extractPath(parsed, paths.status))
      : null;
    if (!providerStatus) return { outcome: 'no_status' };

    const externalRef = paths.external_ref
      ? this.stringifyPath(this.extractPath(parsed, paths.external_ref))
      : null;
    const trackingNumber = paths.tracking_number
      ? this.stringifyPath(this.extractPath(parsed, paths.tracking_number))
      : null;

    const shipment = await this.findShipmentByRef({
      external_ref: externalRef,
      tracking_number: trackingNumber,
      integration_id: String(integration.id),
    });
    if (!shipment) {
      this.logger.warn(
        `webhook for ${integration.slug}: no shipment for ref=${externalRef} tracking=${trackingNumber}`,
      );
      return { outcome: 'no_shipment' };
    }

    return this.applyProviderStatusToShipment(
      integration,
      shipment,
      providerStatus,
      trackingNumber,
    );
  }

  /**
   * Shablonli ulanish webhooki: maydonlar kodda o'qiladi (LDG — chuqur
   * qidiruv, BeePost `extractPackageRef`). Posilka kompaniya raqami / kuzatuv
   * kodi bo'yicha, topilmasa BIZNING buyurtma id'si (`external_order_id` /
   * `order_id`) bo'yicha topiladi va raqamlari to'ldiriladi — «allaqachon
   * bor» bo'lib qolgan posilka ham shu yerda bog'lanadi.
   */
  private async applyTemplateWebhookToShipment(
    integration: ExternalIntegration,
    template: ReturnType<typeof dispatchTemplateOf>,
    parsed: Record<string, unknown> | null,
  ): Promise<{
    outcome:
      | 'no_status'
      | 'no_shipment'
      | 'unmapped'
      | 'unchanged'
      | 'updated'
      | 'test_event';
    internal_status?: string;
    action?: string;
    order_id?: string;
  }> {
    const ref = extractTemplateWebhookRef(template, parsed);
    if (ref.test) return { outcome: 'test_event' };
    if (!ref.status) return { outcome: 'no_status' };
    let shipment = await this.findShipmentByRef({
      external_ref: ref.external_ref,
      tracking_number: ref.tracking_number,
      integration_id: String(integration.id),
    });
    if (!shipment && idText(ref.order_id)) {
      shipment = await this.shipmentRepo.findOne({
        where: {
          order_id: idText(ref.order_id)!,
          integration_id: String(integration.id),
          isDeleted: false,
        },
      });
    }
    if (!shipment) {
      this.logger.warn(
        `webhook for ${integration.slug}: no shipment for ref=${ref.external_ref} tracking=${ref.tracking_number} order=${ref.order_id}`,
      );
      return { outcome: 'no_shipment' };
    }
    const patch: Pick<
      Partial<ProviderShipment>,
      | 'external_ref'
      | 'tracking_number'
      | 'dispatch_state'
      | 'next_attempt_at'
      | 'last_error'
    > = {};
    if (!shipment.external_ref && ref.external_ref) {
      patch.external_ref = ref.external_ref;
    }
    if (!shipment.tracking_number && ref.tracking_number) {
      patch.tracking_number = ref.tracking_number;
    }
    if (Object.keys(patch).length) {
      if (
        shipment.dispatch_state === 'queued' ||
        shipment.dispatch_state === 'failed'
      ) {
        // Kompaniyada BOR ekan — qayta yuborilmaydi.
        patch.dispatch_state = 'sent';
        patch.next_attempt_at = null;
        patch.last_error = null;
      }
      await this.shipmentRepo.update({ id: shipment.id }, patch);
      Object.assign(shipment, patch);
    }
    return this.applyProviderStatusToShipment(
      integration,
      shipment,
      ref.status,
      ref.tracking_number,
    );
  }

  /**
   * Tashuvchi aytgan holatni posilka va buyurtmaga qo'llash — webhook VA
   * solishtiruvchi (DOZ6dtJn) shu bitta yo'ldan o'tadi: xarita, idempotentlik,
   * buyurtmani yuritish va COD qarzi ikki joyda farq qilmasin.
   *
   * ⚠️ PUL SUMMASI TASHUVCHI JAVOBIDAN OLINMAYDI. Qarz summasi
   * `order.provider.mark` javobidagi `cod_collected` dan (bizning daftar)
   * olinadi; tashuvchi so'rov javobidagi summa "to'lanishi kerak" bo'lishi
   * mumkin va aralashtirilsa pul daftari jimgina buzilardi.
   */
  private async applyProviderStatusToShipment(
    integration: ExternalIntegration,
    shipment: ProviderShipment,
    providerStatus: string,
    trackingNumber: string | null,
  ): Promise<{
    outcome: 'unmapped' | 'unchanged' | 'updated';
    internal_status?: string;
    action?: string;
    order_id?: string;
    /** Qaytarish pochtasi natijasi (`return_to_sender`); ochilmasa ko'rinadi. */
    return_post?:
      | 'ok'
      | 'skipped'
      | 'failed'
      | 'not_opened_sale_kept'
      | 'deferred_order_unknown';
  }> {
    let mapped = this.mapProviderStatus(integration, providerStatus);
    if (!mapped?.status) {
      // Record the raw provider status even when unmapped, so operators can
      // see what the carrier reported and extend the mapping.
      await this.upsertShipment({
        order_id: shipment.order_id,
        integration_id: String(integration.id),
        provider_status: providerStatus,
        tracking_number: trackingNumber ?? undefined,
      });
      return { outcome: 'unmapped', order_id: shipment.order_id };
    }

    /**
     * HAMKOR POSILKASI «QAYTDI» — DOIM ELCHI ORQALI HAMKORGA (ega qarori
     * 2026-12-09, Q-A: «Elchi orqali Rizo'ga»).
     *
     * `return` amali buyurtmani CLOSED qiladi (status-only). Lekin kompaniyaga
     * jo'natuvchi sifatida Elchi manzili beriladi (`dispatch_config.sender`),
     * ya'ni posilka jismonan Elchi'ga qaytadi — CLOSED dan esa
     * `returned_to_market` ga yo'l yo'q va HQ skan-qabul uni rad etadi:
     * hamkorga (Rizo) tizim orqali qaytarib bo'lmasdi.
     *
     * Hamkor posilkasida (`partner_shipment_ref` bor — hamkor webhookini
     * oladigan AYNI shart) `return` standart `return_to_sender` ga
     * almashtiriladi: bekor → bog'langan kuryer nomidan qaytarish pochtasi
     * (`cancelled (sent)`) → HQ odatdagidek qabul qiladi → hamkorga
     * `returned_to_market`. Hamkor bo'lmagan buyurtmada xarita o'zgarmaydi.
     *
     * `partner_shipment_ref` o'qilmasa xato yuqoriga ketadi (hali hech narsa
     * yozilmagan): kompaniya webhookni qayta yuboradi / solishtiruvchi qayta
     * yuritadi — jimgina CLOSED ga tushib qolmaydi.
     */
    const partnerReturnRerouted =
      mapped.action === 'return' &&
      (await this.isPartnerShipmentOrder(shipment.order_id));
    if (partnerReturnRerouted) {
      mapped = { ...PARTNER_PROVIDER_RETURN_MAPPING };
    }

    /**
     * ⚠️ ORQAGA QAYTMAYDI (shablonli ulanish, BeePost `LDG_FINAL_ORDER_STATUSES`):
     * kechikkan / tartibsiz oraliq status (masalan DELIVERED dan keyin
     * IN_TRANSIT) yakunlangan posilkani «tiriltirmaydi» — faqat kompaniya
     * statusi yoziladi. Yakuniy amal (sell/cancel) baribir o'tadi: uning
     * order-service tomoni idempotent, sotilganni esa faqat sotuvni to'liq
     * teskari yozib bekor qiladi yoki to'xtatadi (Q-B, `reverseProviderSale`).
     */
    if (
      dispatchTemplateOf(integration.dispatch_config) !== 'custom' &&
      SHIPMENT_TERMINAL_INTERNAL_STATUSES.has(
        String(shipment.internal_status ?? ''),
      ) &&
      !PROVIDER_ORDER_ACTIONS.has(String(mapped.action ?? ''))
    ) {
      await this.upsertShipment({
        order_id: shipment.order_id,
        integration_id: String(integration.id),
        provider_status: providerStatus,
      });
      return {
        outcome: 'unchanged',
        internal_status: shipment.internal_status ?? undefined,
        order_id: shipment.order_id,
      };
    }

    // Idempotent: if the internal status is unchanged, just refresh the raw
    // provider status and stop — no churn, no duplicate order-driving.
    if (shipment.internal_status === mapped.status) {
      await this.upsertShipment({
        order_id: shipment.order_id,
        integration_id: String(integration.id),
        provider_status: providerStatus,
      });
      return {
        outcome: 'unchanged',
        internal_status: mapped.status,
        order_id: shipment.order_id,
      };
    }

    await this.upsertShipment({
      order_id: shipment.order_id,
      integration_id: String(integration.id),
      provider_status: providerStatus,
      internal_status: mapped.status,
      tracking_number: trackingNumber ?? undefined,
    });

    await this.activityLog.log({
      entity_type: 'ProviderShipment',
      entity_id: shipment.order_id,
      action: ActivityAction.EXTERNAL_SYNC,
      old_value: { internal_status: shipment.internal_status },
      new_value: {
        internal_status: mapped.status,
        provider_status: providerStatus,
      },
      metadata: {
        provider: integration.slug,
        action: mapped.action ?? null,
        // Q-A: xaritadagi `return` hamkor posilkasi uchun almashtirildi.
        ...(partnerReturnRerouted ? { mapped_action: 'return' } : {}),
      },
    });

    /**
     * 2-xil: kompaniya posilkani qabul qildi (`receive`) — bog'langan kuryer
     * nomidan skan-qabul (`on the road` → `waiting`), Carrier API `scan` bilan
     * bir xil. Pul yo'q, best-effort.
     */
    if (mapped.action === 'receive') {
      await this.actAsLinkedCourier(integration, 'receive', shipment.order_id);
    }

    /**
     * Kompaniya yakuniy holat aytdi — navbatdagi bekor so'rovi endi ortiqcha
     * (sotildi — bekor o'tmaydi; bekor/qaytdi — allaqachon bekor).
     */
    if (
      shipment.dispatch_state === 'cancel_pending' &&
      PROVIDER_ORDER_ACTIONS.has(String(mapped.action ?? ''))
    ) {
      await this.shipmentRepo.update(
        { id: shipment.id },
        {
          dispatch_state: mapped.action === 'sell' ? 'sent' : 'cancelled',
          next_attempt_at: null,
        },
      );
    }

    // `return_to_sender` (2-xil, «qaytdi»): buyurtma tomonida — bekor.
    const orderAction =
      mapped.action === 'return_to_sender' ? 'cancel' : mapped.action;

    // Terminal action (sell/cancel/return) → drive the order's status. The
    // order side is status-only (no cashbox) and idempotent, so a best-effort
    // call is safe: if it fails, the shipment status is already recorded and a
    // later webhook / reconcile re-drives it. Never let it fail the webhook.
    let saleReturnRefused = false;
    let markReplyUnknown = false;
    if (orderAction && ['sell', 'cancel', 'return'].includes(orderAction)) {
      let markResult: { data?: ProviderMarkReply } | null = null;
      /**
       * Q-B (ega 2026-12-09): kargo pulni allaqachon topshirgan bo'lsa
       * (qarz SETTLED), order-service sotilgan buyurtmani avtomatik bekor
       * QILMAYDI — superadmin ko'rib chiqadi. Settlement qatori remittance'da
       * best-effort o'tkaziladi, shuning uchun manba — shu qarz jadvali.
       */
      const receivableSettled =
        orderAction === 'sell'
          ? false
          : await this.isProviderReceivableSettled(
              String(integration.id),
              String(shipment.order_id),
            );
      const markPayload = {
        order_id: shipment.order_id,
        action: orderAction,
        provider_slug: integration.slug,
        external_ref: shipment.external_ref,
        ...(receivableSettled ? { receivable_settled: true } : {}),
      };
      /**
       * Q-B ko'rib chiqish (1): bekor / qaytdi javobi o'qilmasa (5 s
       * timeout — order-service qulf kutib sekin commit qilgan bo'lishi
       * mumkin) BIR MARTA qayta so'raladi. Amal idempotent: allaqachon
       * bajarilgan bo'lsa holatni qaytaradi, parallel urinish esa qulfda
       * kutib haqiqiy natijani beradi.
       */
      const markAttempts = orderAction === 'sell' ? 1 : 2;
      for (
        let attempt = 0;
        attempt < markAttempts && !markResult?.data;
        attempt += 1
      ) {
        try {
          const pattern = { cmd: 'order.provider.mark' };
          // Qayta urinishda kutish uzunroq: birinchisi qulfni ushlab turgan
          // bo'lishi mumkin.
          markResult =
            attempt === 0
              ? await this.rmqRequest<{ data?: ProviderMarkReply }>(
                  this.orderClient,
                  pattern,
                  markPayload,
                )
              : await this.rmqRequest<{ data?: ProviderMarkReply }>(
                  this.orderClient,
                  pattern,
                  markPayload,
                  10000,
                );
        } catch (err) {
          this.logger.warn(
            `order.provider.mark failed for order ${shipment.order_id}: ${(err as Error).message}`,
          );
        }
      }
      markReplyUnknown = orderAction !== 'sell' && !markResult?.data;

      // COD reconciliation: a provider 'sell' creates a receivable (the COD it
      // collected is owed back to Elchi); a 'cancel'/'return' voids any pending
      // receivable. Best-effort — never fail the webhook over it.
      try {
        if (orderAction === 'sell' && markResult?.data?.refused === true) {
          /**
           * Q-B ko'rib chiqish (3): order-service sotuvni RAD ETDI (buyurtma
           * bekor / qaytarish zanjirida). Kargo qarzi yozilmaydi va bekor
           * qilingani qayta OCHILMAYDI — superadmin bildirishnomasi
           * order-service'dan ketgan.
           */
          this.logger.warn(
            `provider receivable SKIPPED for order ${shipment.order_id}: ` +
              `sotuv rad etildi (${String(markResult.data.reason ?? 'refused')}).`,
          );
          await this.activityLog.log({
            entity_type: 'ProviderShipment',
            entity_id: String(shipment.order_id),
            action: ActivityAction.EXTERNAL_SYNC,
            new_value: { receivable: 'skipped', reason: 'sell_refused' },
            metadata: { provider: integration.slug },
          });
        } else if (orderAction === 'sell') {
          /**
           * ⚠️ NOL SUMMALI QARZ YOZILMAYDI.
           *
           * MUAMMO. Summa `markResult?.data?.total_price` dan olinadi, lekin
           * yuqoridagi `order.provider.mark` chaqiruvi "best-effort": xato
           * bo'lsa `rmqRequest` uni YUTIB `null` qaytaradi va catch faqat
           * ogohlantirish yozadi. O'sha holda `?? 0` ishga tushib, kargoning
           * qarzi **0 so'm** bo'lib yozilardi.
           *
           * Nol qarz YO'Q qarzdan YOMONROQ: u "hisob yopilgan" kabi
           * ko'rinadi, qoldiqda ko'rinmaydi va hech kim yo'qolgan pulni
           * qidirmaydi. Order service bir zumga yiqilsa, kargo bizga
           * qarzdorligi jimgina o'chib ketardi.
           *
           * Endi: summa o'qilmasa qarz YARATILMAYDI va bu ogohlantirish
           * bilan yoziladi. Qarzni keyin solishtiruvchi yoki takroriy
           * webhook tiklaydi — posilka statusi allaqachon saqlangan.
           *
           * fix3c (MONEY-01) — QARZ = KARGO HAQIQATAN YIG'GAN NAQD.
           * order-service endi `cod_collected` (= `total_price −
           * paid_online_amount`, dispatchda kargoga aytilgan COD) qaytaradi.
           * `total_price` dan yozilsa prepaid posilkada kargo hech qachon
           * ushlamagan pulga qarzdor bo'lib, qarz abadiy ochiq qolardi.
           * To'liq prepaid posilkada u 0 — qarz shu tarmoqda yozilmaydi
           * (bu xato emas, sabab `nothing_collected`). `cod_collected` yo'q
           * (eski order-service javobi) — avvalgidek `total_price`.
           */
          const markData = markResult?.data;
          const rawCodAmount = markData?.cod_collected ?? markData?.total_price;
          const codAmount = Number(rawCodAmount);
          if (!Number.isFinite(codAmount) || codAmount <= 0) {
            // `Number(null)` ham 0 — u "o'qilmadi", "yig'ilmadi" emas.
            const nothingCollected = rawCodAmount != null && codAmount === 0;
            if (nothingCollected) {
              this.logger.log(
                `provider receivable SKIPPED for order ${shipment.order_id}: ` +
                  "kargo naqd yig'magan (oldindan to'langan posilka). " +
                  'Nol summali qarz yozilmadi.',
              );
            } else {
              this.logger.warn(
                `provider receivable SKIPPED for order ${shipment.order_id}: ` +
                  `summa o'qilmadi (cod_collected=${String(
                    markData?.cod_collected,
                  )}, total_price=${String(
                    markData?.total_price,
                  )}). Nol summali qarz yozilmadi.`,
              );
            }
            await this.activityLog.log({
              entity_type: 'ProviderShipment',
              entity_id: String(shipment.order_id),
              action: ActivityAction.EXTERNAL_SYNC,
              new_value: {
                receivable: 'skipped',
                reason: nothingCollected
                  ? 'nothing_collected'
                  : 'amount_unreadable',
              },
              metadata: { provider: integration.slug },
            });
          } else {
            // 2-xil: kompaniya haqi (bog'langan kuryer tarifi). Kuryersiz — 0.
            const fee = await this.resolveCarrierFee(
              integration,
              String(shipment.order_id),
              markData?.where_deliver,
            );
            await this.recordProviderReceivable({
              integration_id: String(integration.id),
              order_id: shipment.order_id,
              provider_slug: integration.slug,
              external_ref: shipment.external_ref,
              amount: codAmount,
              fee: fee.fee,
              fee_source: fee.source,
            });
          }
        } else if (isProviderSaleExitConfirmed(markResult?.data)) {
          /**
           * Q-B — QARZ FAQAT SOTUV HAQIQATAN BEKOR BO'LGANDA YOPILADI.
           * Ilgari bu shartsiz edi: order-service sotilgan buyurtmani bekor
           * qilishni rad etsa ham (buyurtma `sold`, sotuvchiga to'lov
           * navbatda) kargo qarzi CANCELLED bo'lardi — Elchi zarar ko'rardi.
           * Endi: javob o'qilmasa yoki rad etilsa qarz ochiq qoladi.
           */
          await this.cancelProviderReceivable(
            String(integration.id),
            shipment.order_id,
          );
        } else {
          saleReturnRefused = markResult?.data?.refused === true;
          this.logger.warn(
            `provider receivable KEPT for order ${shipment.order_id}: ` +
              (saleReturnRefused
                ? `sotuv bekor qilinmadi (${String(markResult?.data?.reason ?? 'refused')})`
                : "order-service javobi o'qilmadi") +
              (receivableSettled
                ? " — kargo qarzi allaqachon yopilgan (pul Elchi'da), tegilmadi."
                : ' — kargo qarzi yopilmadi.'),
          );
        }
      } catch (err) {
        this.logger.warn(
          `provider receivable update failed for order ${shipment.order_id}: ${(err as Error).message}`,
        );
      }

      if (markReplyUnknown) {
        await this.reportProviderMarkUnknown(
          integration,
          shipment,
          providerStatus,
          orderAction,
          receivableSettled,
        );
      }
    }

    /**
     * 2-xil «qaytdi»: posilka bizga qaytmoqda — kuryer nomidan qaytarish
     * pochtasi (Carrier API `returns` kabi) → `cancelled (sent)`; HQ uni
     * odatdagidek qabul qiladi. CLOSED faqat skanerdan.
     */
    let returnPost:
      | 'ok'
      | 'skipped'
      | 'failed'
      | 'not_opened_sale_kept'
      | 'deferred_order_unknown'
      | undefined;
    if (mapped.action === 'return_to_sender') {
      if (saleReturnRefused) {
        // Q-B: sotuv bekor qilinmagan (to'xtatilgan) — buyurtma hali
        // sotilgan, qaytarish pochtasi ochilmaydi; superadmin qaror qiladi
        // (order-service bildirishnomasi).
        returnPost = 'not_opened_sale_kept';
      } else if (markReplyUnknown) {
        // Q-B ko'rib chiqish (5): buyurtma bekor bo'lgani noma'lum (hali
        // sotilgan bo'lishi mumkin) — pochta ochilmaydi; qayta yuritishda
        // (posilka holati eski holatga qaytarildi) ochiladi.
        returnPost = 'deferred_order_unknown';
      } else {
        returnPost = await this.actAsLinkedCourier(
          integration,
          'return_post',
          shipment.order_id,
        );
        if (returnPost !== 'ok') {
          await this.reportReturnPostNotOpened(
            integration,
            shipment,
            returnPost,
          );
        }
      }
    }

    return {
      outcome: 'updated',
      internal_status: mapped.status,
      action: mapped.action,
      order_id: shipment.order_id,
      ...(returnPost ? { return_post: returnPost } : {}),
    };
  }

  /**
   * #903 ko'rib chiqish izohi: «qaytdi» dan keyin qaytarish pochtasi
   * ochilmasa (bog'langan kuryer yo'q — `skipped`, logistika rad etdi yoki
   * javob bermadi — `failed`) buyurtma `cancelled` da qoladi, `cancelled
   * (sent)` bo'lmaydi. Ilgari faqat warn log edi — hech kim bilmasdi. Endi
   * jurnalda (buyurtma tarixi) va admin Telegram guruhida ko'rinadi:
   * operator qaytarish pochtasini qo'lda ochadi.
   */
  private async reportReturnPostNotOpened(
    integration: ExternalIntegration,
    shipment: ProviderShipment,
    result: 'skipped' | 'failed',
  ): Promise<void> {
    const reason =
      result === 'skipped'
        ? "integratsiyaga kuryer bog'lanmagan"
        : 'logistika qaytarish pochtasini ochmadi';
    try {
      await this.activityLog.log({
        entity_type: 'ProviderShipment',
        entity_id: String(shipment.order_id),
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { return_post: result },
        metadata: {
          provider: integration.slug,
          external_ref: shipment.external_ref ?? null,
          reason,
        },
      });
    } catch (err) {
      this.logger.warn(
        `return_post ${result} jurnalga yozilmadi (order=${String(shipment.order_id)}): ${(err as Error).message}`,
      );
    }
    await this.sendAdminNotification(
      `Kargo «qaytdi»: qaytarish pochtasi ochilmadi\n` +
        `kargo: ${integration.slug}\n` +
        `buyurtma: ${String(shipment.order_id)}\n` +
        `sabab: ${reason}\n` +
        `Buyurtma «bekor qilingan» holatida — qaytarish pochtasini qo'lda oching.`,
    );
  }

  /**
   * Q-B ko'rib chiqish (1): bekor / qaytdi uchun order-service javobi ikki
   * urinishda ham o'qilmadi. Ilgari posilkaning ichki holati javobdan OLDIN
   * saqlanardi: keyingi har webhook / solishtiruv «o'zgarmagan» deb
   * to'xtardi — order-service bekor qilgan bo'lsa ham kargo qarzi abadiy
   * ochiq qolardi (soxta qarz, keyingi umumiy kargo to'lovi unga ketardi).
   * Endi ichki holat ESKISIGA qaytariladi — kargo statusni qayta yuborsa
   * (yoki solishtiruv) amal to'liq qayta yuritiladi; admin ogohlantiriladi.
   *
   * Xabar kargo qarzini HAQIQIY holatiga qarab aytadi: qarz allaqachon
   * SETTLED bo'lsa (kargo pulni topshirgan) «ochiq qoldi» deyish noto'g'ri
   * (staging, 2026-12-10).
   */
  private async reportProviderMarkUnknown(
    integration: ExternalIntegration,
    shipment: ProviderShipment,
    providerStatus: string,
    orderAction: string,
    receivableSettled = false,
  ): Promise<void> {
    const receivableState = receivableSettled
      ? "Kargo qarzi allaqachon yopilgan (pul Elchi'da)"
      : 'Kargo qarzi yopilmadi';
    const previous = shipment.internal_status ?? null;
    try {
      await this.upsertShipment({
        order_id: shipment.order_id,
        integration_id: String(integration.id),
        internal_status: previous,
      });
      await this.activityLog.log({
        entity_type: 'ProviderShipment',
        entity_id: String(shipment.order_id),
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { internal_status: previous, order_reply: 'unknown' },
        metadata: {
          provider: integration.slug,
          external_ref: shipment.external_ref ?? null,
          action: orderAction,
          provider_status: providerStatus,
        },
      });
    } catch (err) {
      this.logger.warn(
        `provider mark unknown: holat tiklanmadi (order=${String(shipment.order_id)}): ${(err as Error).message}`,
      );
    }
    this.logger.warn(
      `order.provider.mark javobi o'qilmadi (order=${String(shipment.order_id)}, ` +
        `action=${orderAction}) — ` +
        (receivableSettled
          ? "kargo qarzi allaqachon yopilgan (pul Elchi'da)"
          : 'kargo qarzi yopilmadi') +
        ', posilka ' +
        'holati qayta yuritish uchun eskisiga qaytarildi.',
    );
    await this.sendAdminNotification(
      `Kargo holati: buyurtma javob bermadi\n` +
        `kargo: ${integration.slug}\n` +
        `buyurtma: ${String(shipment.order_id)}\n` +
        `kargo statusi: ${providerStatus}\n` +
        `${receivableState}, qaytarish pochtasi ochilmadi. Kargo statusni ` +
        `qayta yuborsa avtomatik qayta yuritiladi. Buyurtma holatini tekshiring.`,
    );
  }

  /**
   * KIRUVCHI WEBHOOK JURNALI — O'QISH (adversarial topilma, HIGH).
   *
   * ⚠️ NEGA KERAK BO'LDI. Butun kiruvchi diagnostika (`inbound_created`,
   * `inbound_failed`, `no_shipment`, imzo rad etildi…) `provider_webhook_logs`
   * ga yozilardi, lekin uni O'QIYDIGAN yo'l UMUMAN YO'Q edi — na endpoint,
   * na UI. Ya'ni "xato jurnalda ko'rinadi" degan butun loyiha amalda
   * ishlamasdi: operator sababni faqat DB'ga kirib yoki konteyner
   * loglaridan topa olardi.
   *
   * ⚠️ TANA QAYTARILMAYDI. `raw_body` va `parsed_payload` ichida mijozning
   * telefoni va manzili turadi. Ro'yxatda ular KERAK EMAS — savol "nima
   * bo'ldi", "mijoz kim" emas. Shu bois maydonlar tanlab olinadi.
   */
  async listWebhookLogs(input: {
    integration_id?: string;
    status?: string;
    /** `true` — faqat imzosi xato (`signature_valid = false`) yozuvlar. */
    invalid_signature?: boolean | string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(input?.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(input?.limit ?? 20) || 20));

    const scope: Record<string, unknown> = {};
    if (input?.integration_id) {
      scope.integration_id = String(input.integration_id);
    }
    const where: Record<string, unknown> = { ...scope };
    if (input?.status) {
      where.status = String(input.status);
    }
    if (
      input?.invalid_signature === true ||
      input?.invalid_signature === 'true'
    ) {
      where.signature_valid = false;
    }

    // Pill sanoqlari — BITTA agregat so'rov (har pill uchun alohida COUNT emas).
    const countsQb = this.webhookLogRepo
      .createQueryBuilder('w')
      .select('COUNT(*)', 'all')
      .addSelect("COUNT(*) FILTER (WHERE w.status = 'processed')", 'processed')
      .addSelect("COUNT(*) FILTER (WHERE w.status = 'verified')", 'verified')
      .addSelect("COUNT(*) FILTER (WHERE w.status = 'rejected')", 'rejected')
      .addSelect(
        'COUNT(*) FILTER (WHERE w.signature_valid = false)',
        'invalid_signature',
      );
    if (scope.integration_id) {
      countsQb.where('w.integration_id = :iid', { iid: scope.integration_id });
    }
    const countsRaw =
      await countsQb.getRawOne<Record<string, string | number | null>>();
    const counts = Object.fromEntries(
      ['all', 'processed', 'verified', 'rejected', 'invalid_signature'].map(
        (key) => [key, Number(countsRaw?.[key] ?? 0)],
      ),
    );

    const [rows, total] = await this.webhookLogRepo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        createdAt: true,
        integration_id: true,
        provider_slug: true,
        delivery_id: true,
        event_type: true,
        signature_valid: true,
        status: true,
        error: true,
        processed_at: true,
        trace_id: true,
      },
    });

    return successRes(
      {
        items: rows,
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
        counts,
      },
      200,
      'webhook logs',
    );
  }

  /**
   * Qayta ishlash mumkinmi — sabab bilan (Xd88lHGq). UI tugmani shu sabab
   * bilan o'chirib qo'yadi (Tooltip), server esa ayni qoidani qo'llaydi.
   */
  private webhookReprocessBlockReason(row: {
    signature_valid?: boolean;
    status?: string;
    error?: string | null;
    parsed_payload?: unknown;
    integration_id?: string | null;
  }): string | null {
    if (!row.signature_valid) {
      return "Imzo noto'g'ri — imzo XOM tana ustidan tekshiriladi, bunday hodisani qayta ishlatib bo'lmaydi";
    }
    if (row.status === 'processed' && !row.error) {
      return 'Allaqachon ishlangan';
    }
    if (row.status === 'reprocessing') {
      return 'Qayta ishlanmoqda';
    }
    if (!row.parsed_payload) {
      return "Tana JSON emas edi — qayta ishlatib bo'lmaydi";
    }
    if (!row.integration_id) {
      return 'Ulanish aniqlanmagan';
    }
    return null;
  }

  /**
   * BITTA WEBHOOK YOZUVI — MASKALANGAN PAYLOAD BILAN (Xd88lHGq).
   *
   * ⚠️ XOM `raw_body` HECH QACHON QAYTARILMAYDI — Elchi uni ataylab yopgan
   * (ichida mijoz telefoni va manzili). Faqat `parsed_payload`, maskalangan.
   * Maskasiz ko'rish — faqat SUPERADMIN, va bu harakatning O'ZI jurnalga
   * yoziladi. Tana JSON bo'lmagan holat (eng ko'p tekshiriladigani) uchun
   * bo'sh modal o'rniga sabab qaytariladi.
   */
  async getWebhookLogDetail(input: {
    id?: string;
    unmasked?: boolean;
    requester?: { id?: string | null; roles?: string[] };
  }) {
    const id = String(input?.id ?? '').trim();
    if (!/^\d+$/.test(id)) this.badRequest("id noto'g'ri");
    const roles = (input?.requester?.roles ?? []).map((r) =>
      String(r).toLowerCase(),
    );
    const unmasked = Boolean(input?.unmasked);
    if (unmasked && !roles.includes(Roles.SUPERADMIN)) {
      this.forbidden("Maskasiz payload'ni faqat superadmin ko'ra oladi");
    }
    const row = await this.webhookLogRepo.findOne({
      where: { id },
      select: {
        id: true,
        createdAt: true,
        integration_id: true,
        provider_slug: true,
        delivery_id: true,
        event_type: true,
        signature_valid: true,
        status: true,
        error: true,
        processed_at: true,
        trace_id: true,
        parsed_payload: true,
      },
    });
    if (!row) this.notFound('Webhook yozuvi topilmadi');

    if (unmasked) {
      await this.activityLog.log({
        entity_type: 'ProviderWebhook',
        entity_id: String(row.id),
        action: 'webhook.payload.unmasked_view',
        metadata: {
          requester_id: input?.requester?.id ?? null,
          provider: row.provider_slug,
        },
        // Ijrochi ustunlarda bo'lmasa Activity log ekranida "kim ko'rdi"
        // bo'sh chiqadi — PII ko'rish auditining asosiy savoli (Xd88lHGq).
        ...this.auditActor({
          id: input?.requester?.id ?? undefined,
          roles: input?.requester?.roles,
        }),
      });
    }

    const { parsed_payload: parsed, ...meta } = row;
    const blockedReason = this.webhookReprocessBlockReason(row);
    return successRes(
      {
        ...meta,
        masked: !unmasked,
        payload: parsed ? (unmasked ? parsed : maskPiiPayload(parsed)) : null,
        payload_note: parsed
          ? null
          : "Tana JSON emas edi (yoki saqlanmagan) — xom tana xavfsizlik uchun ko'rsatilmaydi" +
            (row.error ? `. Sabab: ${row.error}` : ''),
        can_reprocess: !blockedReason,
        reprocess_blocked_reason: blockedReason,
        signature_note:
          "Imzo XOM tana ustidan tekshiriladi. Parse qilingan JSON'ni qayta " +
          'imzolash bir xil natija berishiga kafolat yo‘q — shuning uchun ' +
          'faqat imzosi to‘g‘ri bo‘lgan hodisa qayta ishlanadi va imzo qayta ' +
          'tekshirilmaydi.',
      },
      200,
      'webhook log',
    );
  }

  /**
   * HODISANI QAYTA ISHLASH (Xd88lHGq) — operator sozlamani tuzatgandan keyin.
   *
   * Faqat imzosi to'g'ri va hali muvaffaqiyatli QO'LLANMAGAN yozuv. Qo'llash
   * kiruvchi webhook bilan AYNI yo'l (`applyVerifiedWebhook`) — master va
   * `webhook_enabled` darvozalari ham amal qiladi. Yangi jurnal qatori
   * OCHILMAYDI: natija shu yozuvga yoziladi, ya'ni `delivery_id` bo'yicha
   * hodisa bitta qoladi.
   *
   * ⚠️ IKKI PARALLEL BOSISH. Yozuv avval shartli UPDATE bilan `reprocessing`
   * ga "egallanadi" — ikkinchisi 0 qator oladi va 409 qaytadi. Buyurtma
   * yaratish yo'lining o'z dublikat to'sig'i ham bor (`claimInboundDeal`).
   */
  async reprocessWebhookLog(input: {
    id?: string;
    requester?: { id?: string | null; roles?: string[] };
  }) {
    const id = String(input?.id ?? '').trim();
    if (!/^\d+$/.test(id)) this.badRequest("id noto'g'ri");
    const row = await this.webhookLogRepo.findOne({ where: { id } });
    if (!row) this.notFound('Webhook yozuvi topilmadi');
    const blockedReason = this.webhookReprocessBlockReason(row);
    if (blockedReason) this.conflict(blockedReason);

    const integration = await this.integrationRepo.findOne({
      where: { id: String(row.integration_id), isDeleted: false },
    });
    if (!integration) this.notFound('Ulanish topilmadi');

    const claimed =
      Number(
        (
          await this.webhookLogRepo.update(
            {
              id,
              signature_valid: true,
              status: In([
                'verified',
                'failed',
                'received',
                'rejected',
                'skipped_disabled',
              ]),
            },
            { status: 'reprocessing' },
          )
        )?.affected ?? 0,
      ) ||
      Number(
        (
          await this.webhookLogRepo.update(
            {
              id,
              signature_valid: true,
              status: 'processed',
              error: Not(IsNull()),
            },
            { status: 'reprocessing' },
          )
        )?.affected ?? 0,
      );
    if (!claimed) {
      this.conflict('Allaqachon ishlangan yoki qayta ishlanmoqda');
    }

    let result: Record<string, unknown>;
    try {
      result = (await this.applyVerifiedWebhook(
        integration,
        row.parsed_payload,
        String(row.id),
        row.event_type,
        row.delivery_id,
      )) as Record<string, unknown>;
    } catch (error) {
      await this.webhookLogRepo
        .update(
          { id, status: 'reprocessing' },
          {
            status: 'failed',
            processed_at: new Date(),
            error: `reprocess: ${(error as Error)?.message ?? String(error)}`,
          },
        )
        .catch(() => undefined);
      throw error;
    }
    // Har shox o'z natijasini yozadi; yozmagan bo'lsa egallash qolib
    // ketmasin.
    await this.webhookLogRepo
      .update(
        { id, status: 'reprocessing' },
        { status: 'processed', processed_at: new Date() },
      )
      .catch(() => undefined);

    await this.activityLog.log({
      entity_type: 'ProviderWebhook',
      entity_id: String(row.id),
      action: 'webhook.reprocess',
      new_value: { reason: result?.reason ?? null },
      metadata: {
        requester_id: input?.requester?.id ?? null,
        provider: integration.slug,
        delivery_id: row.delivery_id,
      },
      ...this.auditActor({
        id: input?.requester?.id ?? undefined,
        roles: input?.requester?.roles,
      }),
    });

    return successRes(
      { log_id: String(row.id), ...result },
      200,
      'reprocessed',
    );
  }

  /**
   * ONLAYN TO'LOVLAR RO'YXATI (7-bosqich).
   *
   * ⚠️ NEGA KERAK. 6-bosqichning asosiy darsi: JURNALGA YOZISH ≠ KO'RINISH.
   * To'lov yozuvlari bazaga tushardi, lekin ularni o'qiydigan yo'l bo'lmasa
   * "pul keldi, lekin buyurtmaga bog'lanmadi" holati hech kimga ko'rinmaydi
   * — ya'ni yo'qolgan pul.
   *
   * `apply_outcome` bo'yicha filtr shuning uchun bor: operatorning birinchi
   * savoli "qaysi to'lov qo'llanmadi?".
   */
  async listPaymentTransactions(input: {
    integration_id?: string;
    /** `recorded` dan boshqa hammasi = e'tibor talab qiladigan to'lovlar. */
    unapplied_only?: boolean;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(input?.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(input?.limit ?? 20) || 20));

    /**
     * ⚠️ `t.isDeleted` — TIRNOQSIZ. TypeORM tirnoqsiz `alias.property` ni
     * ustun nomiga xaritalaydi; `t."isDeleted"` esa XOM SQL bo'lib ketadi va
     * haqiqiy ustun `is_deleted` bo'lgani uchun `42703` bilan yiqilardi
     * (`BaseEntity` da `@Column({ name: 'is_deleted' })`).
     */
    const qb = this.paymentTxnRepo
      .createQueryBuilder('t')
      .where('t.isDeleted = false');

    if (input?.integration_id) {
      qb.andWhere('t.integration_id = :iid', {
        iid: String(input.integration_id),
      });
    }
    if (input?.unapplied_only) {
      /**
       * `apply_outcome IS NULL` ham kiradi: yozuv band qilingan, lekin
       * natija yozilmagan — ya'ni jarayon yarim yo'lda uzilgan. Bu aynan
       * ko'rinishi kerak bo'lgan holat.
       */
      qb.andWhere('(t.apply_outcome IS NULL OR t.apply_outcome <> :ok)', {
        ok: 'recorded',
      });
    }

    const [rows, total] = await qb
      .orderBy('t.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return successRes(
      {
        items: rows,
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
      200,
      'payment transactions',
    );
  }

  /**
   * Kiruvchi webhook o'chiq ulanishda (DOZ6dtJn) — hodisa jurnalda
   * `skipped_disabled` holatida qoladi: qayta ishlatish (reprocess) uni
   * "hali qo'llanmagan" deb taniydi.
   */
  private async markWebhookSkippedDisabled(logId: string): Promise<void> {
    try {
      await this.webhookLogRepo.update(
        { id: logId },
        {
          status: 'skipped_disabled',
          processed_at: new Date(),
          error: "apply: webhook_disabled — kiruvchi webhook o'chirilgan",
        },
      );
    } catch {
      // Non-fatal — the webhook already succeeded.
    }
  }

  private async markWebhookProcessed(
    logId: string,
    outcome: string,
    detail?: string,
  ): Promise<void> {
    // Surface diagnostic outcomes (couldn't attach / map) in `error` so they
    // stand out in the log; a clean apply leaves error NULL.
    /**
     * `integration_inactive` ham diagnostika: hodisa qabul qilingan, lekin
     * QO'LLANMAGAN. Jurnalda sababsiz "processed" bo'lib turishi chalg'itardi
     * — operator "nega status o'zgarmadi?" degan savolga javob topolmasdi.
     */
    /**
     * Kiruvchi buyurtma natijalari IKKIGA bo'linadi:
     *
     *   Diagnostika (sozlama xatosi — operator ko'rishi SHART):
     *     `inbound_failed`      — yaratish yiqildi (market_id yo'q va h.k.)
     *     `inbound_no_gate`     — darvoza sozlanmagan
     *     `inbound_wrong_role`  — rol `source` emas
     *     `inbound_no_deal`     — `deal_path` xato
     *     `inbound_no_stage`    — `stage_path` xato
     *     `inbound_no_external_id` — bitim id'si yo'q (dublikat to'sig'i
     *                             ishlamaydi, shuning uchun yaratilmaydi)
     *     `inbound_no_funnel`   — `funnel_path` xato (qiymat topilmadi)
     *     `inbound_timeout`     — javob kelmadi; buyurtma YARATILGAN
     *                             bo'lishi mumkin, tekshirish kerak
     *
     *   Kutilgan holat (jurnalni ifloslantirmasligi kerak):
     *     `inbound_created`       — buyurtma yaratildi
     *     `inbound_duplicate`     — bitim allaqachon buyurtmaga aylangan
     *     `inbound_stage_skipped` — bitim boshqa bosqichda yuribdi
     *     `inbound_race`          — bitim allaqachon band (bir vaqtda
     *                             kelgan ikkinchi webhook)
     *     `inbound_other_funnel`  — boshqa voronkaning bitimi
     *
     * ⚠️ Ikkinchi guruh NEGA xato emas: CRM bitimni bosqich o'zgargan sayin
     * yuboradi, ya'ni bu hodisalar ASOSIY oqim. Ularni xato deb belgilasak
     * jurnal soxta ogohlantirish bilan to'lib, haqiqiy xato ko'rinmay
     * qolardi.
     */
    const diagnostic = [
      'no_paths',
      'no_status',
      'no_shipment',
      'unmapped',
      'integration_inactive',
      'inbound_failed',
      'inbound_no_gate',
      'inbound_wrong_role',
      'inbound_no_deal',
      'inbound_no_stage',
      'inbound_no_external_id',
      'inbound_timeout',
      'inbound_no_funnel',
      // To'lov: pul bilan bog'liq har qanday nomuvofiqlik KO'RINISHI shart.
      // ⚠️ `payment_disabled` HAM diagnostika: to'lov roli ulanishiga hodisa
      // kelgan, lekin sozlama o'chirilgan. Jurnalda "toza" ko'rinsa,
      // operator sozlamani yoqishni unutganini bilmasdi.
      'payment_disabled',
      'payment_no_config',
      'payment_no_transaction_id',
      'payment_no_status',
      'payment_unmapped_status',
      'payment_no_order_ref',
      'payment_not_applied',
      'payment_failed',
    ];
    try {
      await this.webhookLogRepo.update(
        { id: logId },
        {
          status: 'processed',
          processed_at: new Date(),
          error: diagnostic.includes(outcome)
            ? // Sabab bo'lsa yoniga qo'shiladi, bo'lmasa natija yolg'iz.
              `apply: ${outcome}${detail ? ` — ${detail}` : ''}`
            : null,
        },
      );
    } catch {
      // Non-fatal — the webhook already succeeded.
    }
  }

  private stringifyPath(value: unknown): string | null {
    if (typeof value === 'string') {
      const s = value.trim();
      return s.length > 0 ? s : null;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    // Objects, arrays, null, undefined, symbols, functions → not a scalar path.
    return null;
  }

  private async saveWebhookLog(data: {
    integration_id: string | null;
    provider_slug: string | null;
    delivery_id: string | null;
    event_type: string | null;
    signature_valid: boolean;
    status: ProviderWebhookLog['status'];
    raw_body: string | null;
    parsed_payload: Record<string, unknown> | null;
    error: string | null;
    trace_id: string | null;
    /** `'duplicate'` — bir vaqtda kelgan nusxa; chaqiruvchi to'xtashi kerak. */
  }): Promise<ProviderWebhookLog | null | 'duplicate'> {
    try {
      const entity = this.webhookLogRepo.create({
        ...data,
        processed_at: data.status === 'processed' ? new Date() : null,
      });
      return await this.webhookLogRepo.save(entity);
    } catch (err) {
      /**
       * ⚠️ IKKI XIL YIQILISH — IKKI XIL JAVOB (audit P1).
       *
       * Ilgari ikkisi ham `null` qaytarardi va `receiveWebhook` hodisani
       * BARIBIR qo'llardi. Status yangilash uchun bu zararsiz edi (idempotent),
       * lekin PUL uchun halokatli: bir vaqtda kelgan ikki nusxa ikki marta
       * qo'llanardi.
       *
       *   `23505` (unique buzilishi) — bu AYNI `delivery_id` bilan bir vaqtda
       *     kelgan ikkinchi nusxa. `:4875` dagi oldindan tekshiruv poyga
       *     oynasida uni ko'rmagan. Chaqiruvchi TO'XTASHI kerak.
       *
       *   boshqa xato (ulanish uzildi, ustun sig'maydi) — hodisaning o'zi
       *     haqiqiy. To'xtatsak, provayder 200 olgani uchun qayta
       *     yubormaydi va hodisa JIMGINA yo'qolardi. Shu bois oqim davom
       *     etadi, lekin ERROR darajasida yoziladi.
       */
      const code = (err as { code?: string })?.code;
      if (code === '23505') {
        this.logger.warn(
          `webhook log duplicate (delivery_id=${data.delivery_id}) — ` +
            "bir vaqtda kelgan nusxa, qo'llanmaydi",
        );
        return 'duplicate';
      }
      this.logger.error(
        `webhook log write FAILED (audit yozuvi yo'q!): ${(err as Error).message}`,
      );
      return null;
    }
  }

  private lowercaseHeaders(
    headers?: Record<string, string>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      out[k.toLowerCase()] = v;
    }
    return out;
  }

  private tryParseJson(body: string): Record<string, unknown> | null {
    if (!body.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { value: parsed };
    } catch {
      return null;
    }
  }

  private extractEventType(
    parsed: Record<string, unknown> | null,
    headers: Record<string, string>,
  ): string | null {
    const fromHeader =
      headers['x-event'] ??
      headers['x-event-type'] ??
      headers['x-webhook-event'];
    if (fromHeader) return fromHeader;
    const candidate =
      parsed?.['event'] ?? parsed?.['event_type'] ?? parsed?.['type'];
    return this.stringifyPath(candidate);
  }

  /**
   * Bitimni "band qilish" — UNIQUE indeks orqali.
   *
   * `null` qaytsa: bu bitim allaqachon band (boshqa webhook oldinda) —
   * ya'ni dublikat yoki poyga. Xato OTILMAYDI: webhook 200 olishi kerak.
   *
   * ⚠️ Faqat unique buzilishi (`23505`) dublikat deb hisoblanadi. Boshqa
   * DB xatosi (ulanish uzildi va h.k.) YUQORIGA otiladi — uni dublikat deb
   * yutib yuborsak, buyurtma jimgina yaratilmay qolardi.
   */
  private async claimInboundDeal(
    integrationId: string,
    dealId: string,
    stage: string | null,
  ): Promise<InboundDealRef | null> {
    try {
      const row = this.inboundDealRefRepo.create({
        integration_id: integrationId,
        deal_id: dealId,
        order_id: null,
        stage: stage ?? null,
      });
      return await this.inboundDealRefRepo.save(row);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === '23505') {
        this.logger.warn(
          `inbound deal ${dealId} allaqachon band (integration=${integrationId}) — ` +
            'dublikat yoki bir vaqtda kelgan webhook',
        );
        return null;
      }
      throw error;
    }
  }

  /** Band qilishni bekor qilish — yaratish yiqilganda. */
  private async releaseInboundDeal(id: string): Promise<void> {
    /**
     * ⚠️ HAQIQIY o'chirish (`delete`), soft-delete EMAS. Soft-delete
     * qatorni joyida qoldiradi va UNIQUE indeks `isDeleted` ni bilmaydi —
     * ya'ni qayta urinish o'sha to'siqqa urilib, buyurtma hech qachon
     * yaratilmasdi.
     */
    await this.inboundDealRefRepo.delete({ id }).catch(() => undefined);
  }

  /**
   * HODISA TURI — FAQAT TANADAN (imzolangan qismdan).
   *
   * ⚠️ NEGA ALOHIDA METOD KERAK BO'LDI. `extractEventType` sarlavhani
   * tanadan USTUN qo'yadi (`x-event` va h.k.) — jurnal uchun bu qulay,
   * lekin QAROR qabul qilish uchun XAVFLI: HMAC imzo faqat TANANI qamraydi
   * (`libs/common/src/webhook/hmac.ts` — `update(rawBody)`), sarlavhalar
   * imzoga kirmaydi va gateway ularni o'zgarishsiz uzatadi.
   *
   * Ya'ni to'g'ri imzolangan bitta tanani qo'lga olgan odam uni
   * `x-event: <create_on_events dagi qiymat>` sarlavhasi bilan qayta
   * yuborib, BOSQICH darvozasini butunlay chetlab o'tardi — va natijada
   * manzili to'lmagan chala bitimdan buyurtma tug'ilardi. Dublikat to'sig'i
   * esa o'sha chala yozuvni abadiy qulflab qo'yardi.
   *
   * Shu bois darvoza faqat imzolangan ma'lumotga qaraydi.
   */
  private extractEventTypeFromBody(
    parsed: Record<string, unknown> | null,
  ): string | null {
    const candidate =
      parsed?.['event'] ?? parsed?.['event_type'] ?? parsed?.['type'];
    return this.stringifyPath(candidate);
  }

  /** Sarlavhadan kelgan qiymatni ustun sig'imiga kesish. */
  private clampHeader(value?: string | null, max = 255): string | null {
    if (value == null) return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
  }

  private truncateBody(body: string, max = 20_000): string {
    return body.length > max ? body.slice(0, max) : body;
  }

  // ===========================================================================
  // Provider shipments (order ↔ external shipment tracking)
  // ===========================================================================

  /**
   * Create or update the shipment row for an order (upsert on order_id).
   * Used by outbound dispatch (after creating a shipment at the provider) and
   * by reconcile/webhook updates. One shipment per order — a re-dispatch to a
   * different provider overwrites the provider fields on the same row.
   */
  async upsertShipment(input: {
    order_id: string;
    integration_id: string;
    provider_slug?: string | null;
    external_ref?: string | null;
    tracking_number?: string | null;
    provider_status?: string | null;
    internal_status?: string | null;
    last_request_id?: string | null;
    meta?: Record<string, unknown> | null;
    increment_attempt?: boolean;
    last_error?: string | null;
    /** Avtomatik jo'natish navbati holati (migratsiya 267). */
    dispatch_state?: ShipmentDispatchState | null;
    next_attempt_at?: Date | null;
  }) {
    const orderId = String(input.order_id);
    let shipment = await this.shipmentRepo.findOne({
      where: { order_id: orderId },
    });

    if (!shipment) {
      shipment = this.shipmentRepo.create({
        order_id: orderId,
        integration_id: String(input.integration_id),
        send_attempts: 0,
      });
    }

    shipment.integration_id = String(input.integration_id);
    if (input.provider_slug !== undefined)
      shipment.provider_slug = input.provider_slug;
    if (input.external_ref !== undefined)
      shipment.external_ref = input.external_ref;
    if (input.tracking_number !== undefined)
      shipment.tracking_number = input.tracking_number;
    if (input.provider_status !== undefined) {
      shipment.provider_status = input.provider_status;
      shipment.status_changed_at = new Date();
    }
    if (input.internal_status !== undefined)
      shipment.internal_status = input.internal_status;
    if (input.last_request_id !== undefined)
      shipment.last_request_id = input.last_request_id;
    if (input.meta !== undefined) shipment.meta = input.meta;
    if (input.last_error !== undefined) shipment.last_error = input.last_error;
    if (input.dispatch_state !== undefined)
      shipment.dispatch_state = input.dispatch_state;
    if (input.next_attempt_at !== undefined)
      shipment.next_attempt_at = input.next_attempt_at;
    if (input.increment_attempt) {
      shipment.send_attempts = Number(shipment.send_attempts ?? 0) + 1;
    }

    const saved = await this.shipmentRepo.save(shipment);

    await this.activityLog.log({
      entity_type: 'ProviderShipment',
      entity_id: String(saved.id),
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: {
        provider_status: saved.provider_status ?? null,
        internal_status: saved.internal_status ?? null,
        external_ref: saved.external_ref ?? null,
        tracking_number: saved.tracking_number ?? null,
      },
      metadata: {
        order_id: orderId,
        integration_id: String(input.integration_id),
      },
    });

    return successRes(saved, 200, 'shipment upserted');
  }

  async getShipmentByOrder(order_id: string) {
    const shipment = await this.shipmentRepo.findOne({
      where: { order_id: String(order_id) },
    });
    if (!shipment) {
      return successRes(null, 200, 'no shipment for order');
    }
    return successRes(shipment, 200, 'shipment found');
  }

  /**
   * Look up a shipment from a webhook payload — providers reference an order
   * by either their own id (external_ref) or the tracking number.
   */
  async findShipmentByRef(input: {
    external_ref?: string | null;
    tracking_number?: string | null;
    integration_id?: string | null;
  }): Promise<ProviderShipment | null> {
    const { external_ref, tracking_number, integration_id } = input;
    if (external_ref) {
      const byRef = await this.shipmentRepo.findOne({
        where: integration_id
          ? { external_ref, integration_id: String(integration_id) }
          : { external_ref },
      });
      if (byRef) return byRef;
    }
    if (tracking_number) {
      const byTracking = await this.shipmentRepo.findOne({
        where: integration_id
          ? { tracking_number, integration_id: String(integration_id) }
          : { tracking_number },
      });
      if (byTracking) return byTracking;
    }
    return null;
  }

  async dispatchShipment(input: {
    slug?: string;
    integration_id?: string;
    order_id: string;
    context?: Record<string, string>;
    /**
     * Ichki (avtomatik jo'natish ishchisi): buyurtma allaqachon o'qilgan —
     * ikkinchi marta so'ralmaydi. RMQ'dan kelgan qiymat e'tiborga olinmaydi.
     */
    prefetched_order?: Record<string, any> | null;
  }) {
    const orderId = String(input.order_id);
    const integration = await this.integrationRepo.findOne({
      where: input.integration_id
        ? { id: String(input.integration_id), isDeleted: false }
        : { slug: String(input.slug ?? ''), isDeleted: false },
    });
    if (!integration) {
      this.notFound('integration not found for dispatch');
    }

    /**
     * ⚠️ KILL-SWITCH VA ROL QO'RIQCHILARI (audit H1, H2).
     *
     * `is_active` TEKSHIRILMASDI: o'chirilgan kargoga ham posilka
     * jo'natilardi. Ya'ni "to'xtatish" tugmasi jo'natishni to'smasdi va
     * operator ulanish o'chiq deb o'ylab yurardi.
     *
     * `role` ham TEKSHIRILMASDI: to'lov tizimiga yoki ko'zguga posilka
     * jo'natish mumkin edi. Bu nafaqat ma'nosiz — sotuvda ular uchun COD
     * QARZI yozilardi (`recordProviderReceivable`), ya'ni soxta qarz paydo
     * bo'lardi va hisob-kitob buzilardi.
     */
    if (!integration.is_active) {
      this.badRequest(
        `"${integration.name}" ulanishi o'chirilgan — posilka jo'natilmaydi`,
      );
    }
    if (integration.role && integration.role !== 'carrier') {
      this.badRequest(
        `"${integration.name}" yetkazuvchi emas (roli: ${integration.role}) — ` +
          'posilka faqat yetkazuvchiga jo‘natiladi',
      );
    }

    const cfg = integration.dispatch_config;
    /**
     * SHABLONLI ULANISH (2026-12-03): `ldg` / `elchi_standard` — so'rov,
     * javob va sarlavhalar kodda (`dispatch-templates.ts`), operator faqat
     * kalit va jo'natuvchini kiritadi. `custom` — pastdagi eski yo'l.
     */
    const template = dispatchTemplateOf(cfg);
    if (template !== 'custom') {
      return this.dispatchViaTemplate(integration, orderId, {
        order: input.prefetched_order ?? null,
        idempotencyKey: input.context?.idempotency_key ?? null,
      });
    }
    if (!cfg?.endpoint) {
      this.badRequest('dispatch_config.endpoint is required for this provider');
    }

    /**
     * ⚠️ KONTEKSTNI BACKEND O'ZI YIG'ADI (audit C3).
     *
     * MUAMMO. Ilgari kontekst FAQAT chaqiruvchidan kelardi
     * (`input.context`), frontend esa faqat `{ order_id }` yuborardi. Ya'ni
     * shablondagi barcha `{{customer_name}}`, `{{cod_amount}}`, `{{address}}`
     * BO'SH SATRGA aylanardi.
     *
     * Bu PUL xavfi: kargo `cod_amount` ni bo'sh/0 olsa, kuryer mijozdan
     * HECH NARSA undirmaydi. PCS'da aynan shu turdagi xato bir marta yuz
     * bergan va izohda yozilgan.
     *
     * Chaqiruvchiga ishonib bo'lmaydi: har yangi chaqiruv joyi kerakli
     * maydonlarni bilishi kerak bo'lardi va bittasi esdan chiqsa xato
     * JIMGINA yuz berardi. Shu bois kontekst buyurtmadan YIG'ILADI,
     * chaqiruvchi esa faqat USTIGA yozishi mumkin.
     */
    const orderRes = input.prefetched_order
      ? { data: input.prefetched_order }
      : await this.rmqRequest<Record<string, any>>(
          this.orderClient,
          { cmd: 'order.find_by_id_enriched' },
          { id: orderId },
          8000,
        );
    const order = (orderRes?.data ?? orderRes ?? {}) as Record<string, any>;
    const customer = (order.customer ?? {}) as Record<string, any>;

    /**
     * Bo'sh/null qiymat kontekstga QO'SHILMAYDI.
     *
     * ⚠️ Lekin bu o'zi yetarli EMAS: `interpolate` yo'q kalitni BO'SH SATR
     * bilan almashtiradi (`:2450` — `ctx[key] ?? ''`). Ya'ni maydon
     * jimgina bo'sh ketadi. Shu bois pastda ALOHIDA tekshiruv bor: qaysi
     * o'rin egallari to'ldirilmaganini ogohlantirish bilan yozadi.
     */
    const put = (
      target: Record<string, string>,
      key: string,
      value: unknown,
    ) => {
      if (value === null || typeof value === 'undefined') return;
      const str = toText(value).trim();
      if (str) target[key] = str;
    };

    const fromOrder: Record<string, string> = {};
    put(fromOrder, 'order_number', order.order_number);
    put(fromOrder, 'customer_name', customer.name);
    put(fromOrder, 'customer_phone', customer.phone_number);
    put(fromOrder, 'extra_phone', customer.extra_number);
    put(fromOrder, 'address', order.address ?? customer.address);
    put(fromOrder, 'district', order.district?.name ?? customer.district?.name);
    put(fromOrder, 'district_sato', order.district?.sato_code);
    put(fromOrder, 'region', order.region?.name);
    put(fromOrder, 'total_price', order.total_price);
    /**
     * `cod_amount` — mijozdan yig'ilishi kerak bo'lgan summa.
     *
     * ⚠️ ILGARI `order.to_be_paid ?? order.total_price` edi va bu IKKI
     * sababdan noto'g'ri:
     *
     *  1. `to_be_paid` NULLABLE EMAS (`default: 0`), ya'ni `??` hech qachon
     *     ishlamaydi. Oddiy Elchi buyurtmasida sotuvdan oldin u 0 — demak
     *     kargoga `cod_amount: 0` ketardi va ularning kuryeri mijozdan
     *     HECH NARSA yig'masdi.
     *  2. `to_be_paid` sotuvdan keyin MARKET QARZI ma'nosini oladi
     *     (`netToBePaid`), ya'ni bitta maydon ikki xil narsani anglatadi.
     *
     * Endi qiymat aniq: `total_price` dan mijoz oldindan to'lagan qismi
     * ayiriladi. Onlayn to'langan buyurtmada 0 chiqadi — kargo mijozdan
     * ikkinchi marta pul so'ramaydi.
     *
     * ⚠️ `total_price` YO'Q bo'lsa qiymat QO'YILMAYDI, 0 ham emas: 0 yozish
     * "mijozdan hech narsa olinmasin" degan MA'NOLI buyruq. Buzuq
     * ma'lumotda bo'sh qoldirilsa quyidagi "to'ldirilmagan o'rin egallari"
     * ogohlantirishi ishlaydi.
     */
    const rawTotal = order.total_price;
    const hasTotal =
      rawTotal !== null &&
      rawTotal !== undefined &&
      Number.isFinite(Number(rawTotal));
    put(
      fromOrder,
      'cod_amount',
      hasTotal
        ? Math.max(Number(rawTotal) - Number(order.paid_online_amount ?? 0), 0)
        : undefined,
    );
    put(fromOrder, 'comment', order.comment);
    put(
      fromOrder,
      'items',
      Array.isArray(order.items)
        ? order.items
            .map(
              (i: Record<string, any>) =>
                `${String(i.product_name ?? i.product?.name ?? '')} x${
                  i.quantity ?? 1
                }`,
            )
            .filter((t: string) => t.trim().length > 2)
            .join(', ')
        : undefined,
    );

    const ctx: Record<string, string> = {
      order_id: orderId,
      ...fromOrder,
      // Chaqiruvchi ATAYLAB oxirida — u buyurtmadan olinganini ustiga yozishi mumkin.
      ...(input.context ?? {}),
    };
    const method = (cfg.method ?? 'POST').toUpperCase() as HttpMethod;
    /**
     * ⚠️ TO'LDIRILMAGAN O'RIN EGALLARI — OGOHLANTIRISH.
     *
     * `interpolate` yo'q kalitni bo'sh satr qiladi, ya'ni shablon
     * `{{cod_amount}}` deb yozilgan-u kontekstda qiymat bo'lmasa, kargo
     * BO'SH summa oladi va kuryer mijozdan hech narsa undirmaydi — sabab
     * esa hech qayerda ko'rinmasdi.
     *
     * Jo'natishni TO'XTATMAYMIZ: ba'zi maydon ataylab bo'sh bo'lishi
     * mumkin (izoh, qo'shimcha telefon). Lekin ro'yxat logda va posilka
     * yozuvida qoladi, ya'ni muammo ko'rinadi.
     */
    const templateText = JSON.stringify([
      cfg.body_template ?? {},
      cfg.query_template ?? {},
      cfg.headers ?? {},
    ]);
    const missingPlaceholders = Array.from(
      new Set(
        [...templateText.matchAll(/\{\{\s*(\w+)\s*\}\}/g)]
          .map((m) => m[1])
          .filter((key) => !ctx[key]),
      ),
    );
    if (missingPlaceholders.length) {
      this.logger.warn(
        `dispatch ${integration.slug} order ${orderId}: ` +
          `to'ldirilmagan o'rin egallari — ${missingPlaceholders.join(', ')}`,
      );
    }

    const body = this.interpolate(cfg.body_template ?? {}, ctx) as Record<
      string,
      unknown
    >;
    const params = this.interpolate(cfg.query_template ?? {}, ctx) as Record<
      string,
      unknown
    >;
    const headers = this.interpolate(cfg.headers ?? {}, ctx) as Record<
      string,
      string
    >;

    try {
      const result = await this.executeExternalRequest({
        slug: integration.slug,
        endpoint: cfg.endpoint,
        method,
        params,
        body,
        headers,
        use_auth: cfg.use_auth ?? true,
        timeout_ms: cfg.timeout_ms ?? 30_000,
      });

      const raw = (result?.data as { raw?: unknown })?.raw ?? null;
      const paths = cfg.response_paths ?? {};
      const externalRef = paths.external_ref
        ? this.stringifyPath(this.extractPath(raw, paths.external_ref))
        : null;
      const trackingNumber = paths.tracking_number
        ? this.stringifyPath(this.extractPath(raw, paths.tracking_number))
        : null;
      const providerStatus = paths.status
        ? this.stringifyPath(this.extractPath(raw, paths.status))
        : null;

      await this.upsertShipment({
        order_id: orderId,
        integration_id: String(integration.id),
        provider_slug: integration.slug,
        external_ref: externalRef,
        tracking_number: trackingNumber,
        provider_status: providerStatus ?? undefined,
        last_request_id: ctx.idempotency_key ?? null,
        last_error: null,
        increment_attempt: true,
      });

      await this.activityLog.log({
        entity_type: 'ProviderShipment',
        entity_id: orderId,
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: {
          provider: integration.slug,
          external_ref: externalRef,
          tracking_number: trackingNumber,
        },
        metadata: { dispatch: true },
      });

      return successRes(
        {
          order_id: orderId,
          external_ref: externalRef,
          tracking_number: trackingNumber,
        },
        201,
        'shipment dispatched',
      );
    } catch (error) {
      const message =
        error instanceof RpcException
          ? JSON.stringify(error.getError())
          : (error as Error).message;
      // Record the failure on the shipment so operators can see + redispatch.
      await this.upsertShipment({
        order_id: orderId,
        integration_id: String(integration.id),
        provider_slug: integration.slug,
        last_error: message,
        increment_attempt: true,
      });
      throw error;
    }
  }

  // ==================== 2-xil yetkazuvchi: shablon va navbat ====================

  /**
   * SHABLONLI JO'NATISH (`ldg` / `elchi_standard`). Qo'lda (`POST
   * :slug/dispatch`) ham, avtomatik ishchi ham shu yerdan o'tadi. Xato
   * chaqiruvchiga qaytadi (RpcException) — posilka qatorida `last_error`
   * va urinishlar soni yoziladi (avvalgi `custom` yo'li bilan bir xil).
   *
   * ⚠️ `Idempotency-Key` urinish emas, RAUNDGA xos: qayta urinish ayni
   * kalit bilan ketadi, kompaniya ikkinchi posilka yaratmaydi. Yangi raund
   * (posilka qaytib, yana berildi) — yangi kalit (`enqueueAutoDispatch`).
   */
  private async dispatchViaTemplate(
    integration: ExternalIntegration,
    orderId: string,
    opts: {
      order?: Record<string, any> | null;
      idempotencyKey?: string | null;
    },
  ) {
    const template = dispatchTemplateOf(integration.dispatch_config);
    const cfg = integration.dispatch_config ?? {};
    let order = opts.order ?? null;
    if (!order) {
      const res = await this.rmqRequest<{ data?: Record<string, any> }>(
        this.orderClient,
        { cmd: 'order.find_by_id_enriched' },
        { id: orderId },
        8000,
      );
      order = res?.data ?? null;
    }
    if (!order || order.id === undefined || order.id === null) {
      // Bo'sh kontekst bilan jo'natilmaydi: COD noma'lum bo'lib qolardi.
      throw new RpcException(
        errorRes(
          "Buyurtma o'qilmadi (order-service javob bermadi) — keyinroq qayta uriniladi",
          503,
        ),
      );
    }

    const existing = await this.shipmentRepo.findOne({
      where: { order_id: orderId },
    });
    const sameIntegration =
      !!existing && String(existing.integration_id) === String(integration.id);
    const key =
      String(opts.idempotencyKey ?? '').trim() ||
      (sameIntegration ? existing?.last_request_id : null) ||
      this.newDispatchKey(orderId);
    const base = {
      order_id: orderId,
      integration_id: String(integration.id),
      provider_slug: integration.slug,
      last_request_id: key,
    };

    let request: ReturnType<typeof buildCreateRequest>;
    try {
      request = buildCreateRequest(
        template,
        cfg,
        parcelFromOrder(orderId, order),
        key,
        { api_key: this.decryptCredential(integration.api_key) },
      );
    } catch (error) {
      if (error instanceof DispatchConfigError) {
        await this.upsertShipment({
          ...base,
          last_error: error.message,
          increment_attempt: true,
        });
        this.badRequest(error.message);
      }
      throw error;
    }

    try {
      const result = (await this.executeExternalRequest({
        slug: integration.slug,
        endpoint: request.endpoint,
        method: request.method,
        body: request.body,
        headers: request.headers,
        // Kalit sarlavhada (shablon) — `Authorization: Bearer` qo'shilmaydi.
        use_auth: false,
        timeout_ms: cfg.timeout_ms ?? 30_000,
        base_url: request.base_url ?? null,
      })) as { data?: { raw?: unknown } };
      const parsed = parseCreateResponse(template, result?.data?.raw ?? null);
      if (parsed.rejected) {
        throw new RpcException({
          ...errorRes(parsed.rejected, 422),
          http_status: 422,
        });
      }
      if (!parsed.external_ref && !parsed.tracking_number) {
        // Ayni kalit bilan qayta urinish dublikat yaratmaydi — vaqtinchalik.
        throw new RpcException(
          errorRes(
            `${integration.name} javobida posilka raqami (external_ref / tracking_number) yo'q`,
            502,
          ),
        );
      }
      await this.upsertShipment({
        ...base,
        external_ref: parsed.external_ref,
        tracking_number: parsed.tracking_number,
        provider_status: parsed.status ?? undefined,
        last_error: null,
        increment_attempt: true,
        dispatch_state: 'sent',
        next_attempt_at: null,
      });
      await this.activityLog.log({
        entity_type: 'ProviderShipment',
        entity_id: orderId,
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: {
          provider: integration.slug,
          template,
          external_ref: parsed.external_ref,
          tracking_number: parsed.tracking_number,
        },
        metadata: { dispatch: true, sandbox: cfg.sandbox === true },
      });
      return successRes(
        {
          order_id: orderId,
          external_ref: parsed.external_ref,
          tracking_number: parsed.tracking_number,
          template,
        },
        201,
        'shipment dispatched',
      );
    } catch (error) {
      const message = this.rpcErrorMessage(error);
      /**
       * LDG «allaqachon bor» (BeePost `isAlreadyExistsError`): posilka
       * kompaniyada YARATILGAN. Qayta yaratilmaydi — status webhooki
       * `external_order_id` (bizning buyurtma id'si) orqali bog'laydi.
       */
      if (template === 'ldg' && isAlreadyExistsMessage(message)) {
        await this.upsertShipment({
          ...base,
          last_error: `LDG'da allaqachon mavjud — status xabari bog'laydi (${message.slice(0, 160)})`,
          increment_attempt: true,
          dispatch_state: 'sent',
          next_attempt_at: null,
        });
        return successRes(
          {
            order_id: orderId,
            external_ref: null,
            tracking_number: null,
            template,
            already_exists: true,
          },
          200,
          'shipment already exists at provider',
        );
      }
      await this.upsertShipment({
        ...base,
        last_error: message,
        increment_attempt: true,
      });
      throw error;
    }
  }

  private newDispatchKey(orderId: string): string {
    return `elchi-${orderId}-${Date.now().toString(36)}`;
  }

  /** RpcException / Error → qisqa, o'qiladigan matn (`last_error` uchun). */
  private rpcErrorMessage(error: unknown): string {
    if (error instanceof RpcException) {
      const e = error.getError() as unknown;
      if (typeof e === 'string') return e.slice(0, 1000);
      const msg = (e as { message?: unknown })?.message;
      if (Array.isArray(msg)) return msg.map((m) => toText(m)).join('; ');
      if (typeof msg === 'string' && msg.trim()) return msg.slice(0, 1000);
      return JSON.stringify(e).slice(0, 1000);
    }
    return String((error as Error)?.message ?? error).slice(0, 1000);
  }

  /**
   * Xato vaqtinchalikmi. Kompaniyaning HTTP javobi (`http_status`): 5xx,
   * 408, 425, 429 — qayta urinish; boshqa 4xx — so'rov noto'g'ri (sozlama
   * yoki ma'lumot), kutish tuzatmaydi. Tarmoq / timeout (502) va bizning 503
   * — vaqtinchalik. Bizning 400/404 (shablon, ulanish) — doimiy.
   */
  private classifyDispatchError(error: unknown): {
    retryable: boolean;
    rateLimited: boolean;
  } {
    if (!(error instanceof RpcException)) {
      return { retryable: true, rateLimited: false };
    }
    const e = error.getError() as {
      http_status?: unknown;
      statusCode?: unknown;
    };
    const http = Number(e?.http_status);
    if (Number.isFinite(http) && http > 0) {
      if (http === 429) return { retryable: true, rateLimited: true };
      return {
        retryable: http >= 500 || http === 408 || http === 425,
        rateLimited: false,
      };
    }
    const code = Number(e?.statusCode);
    return {
      retryable: !Number.isFinite(code) || code >= 500,
      rateLimited: false,
    };
  }

  private dispatchMaxAttempts(): number {
    const n = Number(process.env.DISPATCH_MAX_ATTEMPTS);
    return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 8;
  }

  /** 2, 4, 6 … daqiqa (≤ 30) — dizayndagi «har 2 daqiqa», toshqinsiz. */
  private dispatchRetryDelayMs(attempts: number): number {
    const step = Number(process.env.DISPATCH_RETRY_DELAY_MS);
    const unit = Number.isFinite(step) && step >= 1000 ? step : 120_000;
    return Math.min(unit * Math.max(1, attempts), 30 * 60_000);
  }

  // ---------- Bog'langan kuryerlar (kesh) ----------

  private linkedCarrierCache: {
    at: number;
    byCourier: Map<string, ExternalIntegration>;
  } | null = null;

  /**
   * `courier_user_id` bog'langan, faol yetkazuvchi ulanishlar. Har kuryer
   * biriktirilishida chaqiriladi (order-service hodisasi) — 30 s kesh, bu
   * replikada yaratish/tahrirlash/o'chirishda darhol tozalanadi.
   */
  private async linkedCarrierIntegrations(): Promise<
    Map<string, ExternalIntegration>
  > {
    const cached = this.linkedCarrierCache;
    if (cached && Date.now() - cached.at < 30_000) return cached.byCourier;
    const rows = await this.integrationRepo.find({
      where: {
        courier_user_id: Not(IsNull()),
        is_active: true,
        isDeleted: false,
        role: 'carrier',
      },
    });
    const byCourier = new Map<string, ExternalIntegration>();
    for (const row of rows) {
      if (row.courier_user_id) byCourier.set(String(row.courier_user_id), row);
    }
    this.linkedCarrierCache = { at: Date.now(), byCourier };
    return byCourier;
  }

  private invalidateLinkedCarrierCache(): void {
    this.linkedCarrierCache = null;
  }

  /**
   * `/dispatch` «KURYERNI TANLANG» (dizayn `carrier2-assign`): 2-xil
   * kompaniyaga bog'langan kuryerlar — menejer va registrator ham ko'radi
   * (`GET /integrations` faqat SA/ADMIN). SIRSIZ: faqat kuryer id, ulanish
   * id va nomi, shablon, avtomatik jo'natish. Faol, `role = carrier`,
   * kuryeri bog'langan ulanishlar (avtomatik jo'natish ishlatadigan AYNI
   * to'plam, 30 s kesh).
   */
  async listDispatchCarrierLinks() {
    const links = await this.linkedCarrierIntegrations();
    const items = [...links.values()]
      .filter((row) => row.is_active && idText(row.courier_user_id))
      .map((row) => ({
        courier_user_id: idText(row.courier_user_id) as string,
        integration_id: String(row.id),
        name: row.name,
        template: dispatchTemplateOf(row.dispatch_config),
        auto_dispatch: autoDispatchEnabled(row.dispatch_config),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return successRes({ items }, 200, 'dispatch carrier links');
  }

  // ---------- order-service hodisalari ----------

  /**
   * `integration.dispatch.courier_changed` — order-service `updateFull` /
   * `create` dan (kuryer o'zgargan tranzaksiyaning o'zida, outbox). Har
   * qanday biriktirish yo'li shu ikki nuqtadan o'tadi (`docs/BACKEND_MAP.md`).
   *
   *  - yangi kuryer 2-xil ulanishga bog'langan → jo'natish navbatga;
   *  - eski kuryer bog'langan (posilka undan olindi) → kompaniyaga bekor.
   *
   * TEZ: faqat navbatga yozadi (tarmoq yo'q) — outbox ketma-ket, sekin ishlov
   * ortidagi pul hodisalarini kechiktirardi. Jo'natishni ishchi qiladi.
   */
  async onCarrierCourierChanged(input: {
    order_id?: unknown;
    courier_id?: unknown;
    previous_courier_id?: unknown;
  }): Promise<Record<string, unknown>> {
    const orderId = idText(input?.order_id);
    if (!orderId) return { skipped: 'bad_order_id' };
    const next = idText(input?.courier_id);
    const prev = idText(input?.previous_courier_id);
    if (next === prev) return { skipped: 'unchanged' };
    const links = await this.linkedCarrierIntegrations();
    const out: Record<string, unknown> = {};
    const prevLink = prev ? links.get(prev) : undefined;
    const nextLink = next ? links.get(next) : undefined;
    if (prevLink && prevLink.id !== nextLink?.id) {
      out.cancel = await this.requestShipmentCancel(
        orderId,
        prevLink,
        'courier_changed',
        nextLink ?? null,
      );
    }
    if (nextLink) {
      out.dispatch = await this.enqueueAutoDispatch(
        nextLink,
        orderId,
        'courier_assigned',
      );
    }
    if (out.dispatch === 'queued' || out.cancel === 'cancel_pending') {
      this.kickDispatchQueue();
    }
    return out;
  }

  /**
   * `integration.dispatch.order_status` — buyurtma Elchi'da bekor / yopiq
   * holatga o'tdi (order-service `createTrackingEvent`, outbox). Posilka
   * 2-xil kompaniyada ochiq bo'lsa — bekor so'rovi.
   *
   * ⚠️ AKS SADO YO'Q: holatni kompaniyaning o'zi (webhook) o'zgartirgan
   * bo'lsa, posilkaning ichki holati `order.provider.mark` dan OLDIN yozilgan
   * (`applyProviderStatusToShipment`) — `requestShipmentCancel` uni yakuniy
   * deb ko'radi va kompaniyaga hech narsa yubormaydi.
   */
  async onCarrierOrderStatusChanged(input: {
    order_id?: unknown;
    from_status?: unknown;
    to_status?: unknown;
  }): Promise<Record<string, unknown>> {
    const orderId = idText(input?.order_id);
    const toStatus = toText(input?.to_status);
    if (!orderId || !CARRIER_CANCEL_ORDER_STATUSES.has(toStatus)) {
      return { skipped: 'not_a_cancel' };
    }
    const shipment = await this.shipmentRepo.findOne({
      where: { order_id: orderId, isDeleted: false },
    });
    if (!shipment) return { skipped: 'no_shipment' };
    const integration = await this.integrationRepo.findOne({
      where: { id: String(shipment.integration_id), isDeleted: false },
    });
    if (!integration?.courier_user_id) {
      // Faqat 2-xil (kuryerga bog'langan) ulanishlar: eski qo'lda jo'natish
      // ulanishlarida bekor yo'li sozlanmagan — har bekor ogohlantirish bo'lardi.
      return { skipped: 'not_linked' };
    }
    const cancel = await this.requestShipmentCancel(
      orderId,
      integration,
      'order_cancelled',
      null,
    );
    if (cancel === 'cancel_pending') this.kickDispatchQueue();
    return { cancel };
  }

  /**
   * Avtomatik jo'natishni navbatga qo'yish — buyurtma+ulanish bo'yicha
   * IDEMPOTENT:
   *  - `queued` / ochiq `sent` — hech narsa (takroriy hodisa);
   *  - `cancel_pending` / `cancel_failed` — posilka hali kompaniyada: bekor
   *    bekor qilinadi, qator `sent` ga qaytadi (yangi posilka yaratilmaydi);
   *  - `failed` — qayta navbatga (qayta biriktirish = qayta urinish);
   *  - yakunlangan / o'tkazib yuborilgan / boshqa ulanishniki — YANGI raund
   *    (yangi `Idempotency-Key`). Boshqa ulanishda ochiq posilka bo'lsa,
   *    avval o'sha yerda bekor qilinadi (`meta.next_dispatch`).
   */
  async enqueueAutoDispatch(
    integration: ExternalIntegration,
    orderId: string,
    reason: string,
  ): Promise<'queued' | 'already' | 'disabled' | 'after_cancel'> {
    if (!autoDispatchEnabled(integration.dispatch_config)) return 'disabled';
    const row = await this.shipmentRepo.findOne({
      where: { order_id: orderId },
    });
    const now = new Date();
    if (!row) {
      try {
        await this.shipmentRepo.save(
          this.shipmentRepo.create({
            order_id: orderId,
            integration_id: String(integration.id),
            provider_slug: integration.slug,
            send_attempts: 0,
            cancel_attempts: 0,
            dispatch_state: 'queued',
            next_attempt_at: now,
            last_request_id: this.newDispatchKey(orderId),
            meta: { auto: true, reason, queued_at: now.toISOString() },
          }),
        );
      } catch (error) {
        // Parallel hodisa allaqachon yozgan (noyob `order_id`).
        if (this.isUniqueViolation(error)) return 'already';
        throw error;
      }
      return 'queued';
    }

    const state = row.dispatch_state;
    const sameIntegration =
      String(row.integration_id) === String(integration.id) && !row.isDeleted;
    const hasRef = Boolean(row.external_ref || row.tracking_number);
    const terminal = SHIPMENT_TERMINAL_INTERNAL_STATUSES.has(
      String(row.internal_status ?? ''),
    );

    if (sameIntegration) {
      if (state === 'queued') return 'already';
      if (state === 'cancel_pending' || state === 'cancel_failed') {
        // Posilka kuryerga qaytdi, bekor hali ketmagan / o'tmagan — u kompaniyada.
        await this.shipmentRepo.update(
          { id: row.id },
          { dispatch_state: 'sent', next_attempt_at: null },
        );
        return 'already';
      }
      if (state === 'failed') {
        await this.shipmentRepo.update(
          { id: row.id },
          {
            dispatch_state: 'queued',
            next_attempt_at: now,
            send_attempts: 0,
          },
        );
        return 'queued';
      }
      if ((state === 'sent' || (state === null && hasRef)) && !terminal) {
        return 'already';
      }
    } else if (
      !row.isDeleted &&
      hasRef &&
      !terminal &&
      (state === 'sent' ||
        state === null ||
        state === 'cancel_pending' ||
        state === 'cancel_failed')
    ) {
      // Boshqa kompaniyada ochiq posilka: avval u yerda bekor, keyin bu yerga.
      await this.shipmentRepo.update(
        { id: row.id },
        {
          dispatch_state: 'cancel_pending',
          next_attempt_at: now,
          meta: {
            ...(row.meta ?? {}),
            next_dispatch: {
              integration_id: String(integration.id),
              reason,
            },
          },
        },
      );
      return 'after_cancel';
    }

    await this.resetShipmentRound(row, integration, reason);
    return 'queued';
  }

  /** Qatorni yangi raundga tayyorlaydi (kompaniya maydonlari tozalanadi). */
  private async resetShipmentRound(
    row: ProviderShipment,
    integration: ExternalIntegration,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    await this.shipmentRepo.update(
      { id: row.id },
      {
        integration_id: String(integration.id),
        provider_slug: integration.slug,
        external_ref: null,
        tracking_number: null,
        provider_status: null,
        internal_status: null,
        status_changed_at: null,
        last_error: null,
        send_attempts: 0,
        cancel_attempts: 0,
        dispatch_state: 'queued',
        next_attempt_at: now,
        last_request_id: this.newDispatchKey(String(row.order_id)),
        isDeleted: false,
        meta: {
          auto: true,
          reason,
          queued_at: now.toISOString(),
          previous: {
            integration_id: String(row.integration_id),
            external_ref: row.external_ref ?? null,
            tracking_number: row.tracking_number ?? null,
            provider_status: row.provider_status ?? null,
            internal_status: row.internal_status ?? null,
            dispatch_state: row.dispatch_state ?? null,
          },
        },
      },
    );
  }

  /**
   * Kompaniyadagi posilkani bekor qilishni so'rash (ishchi yuboradi).
   * Natija: `cancel_pending` | `skipped` (hali yuborilmagan — kompaniyaga
   * hech narsa kerak emas) | `terminal` (kompaniyada yakunlangan) | `already`
   * | `no_shipment` | `not_sent`.
   */
  async requestShipmentCancel(
    orderId: string,
    integration: ExternalIntegration,
    reason: string,
    nextIntegration: ExternalIntegration | null,
  ): Promise<string> {
    const row = await this.shipmentRepo.findOne({
      where: { order_id: orderId, isDeleted: false },
    });
    if (!row || String(row.integration_id) !== String(integration.id)) {
      return 'no_shipment';
    }
    const state = row.dispatch_state;
    if (state === 'queued' || state === 'failed') {
      await this.markShipmentSkipped(row, reason);
      return 'skipped';
    }
    if (
      state === 'cancel_pending' ||
      state === 'cancelled' ||
      state === 'cancel_failed' ||
      state === 'skipped'
    ) {
      return 'already';
    }
    if (!row.external_ref && !row.tracking_number) return 'not_sent';
    if (
      SHIPMENT_TERMINAL_INTERNAL_STATUSES.has(String(row.internal_status ?? ''))
    ) {
      return 'terminal';
    }
    await this.shipmentRepo.update(
      { id: row.id },
      {
        dispatch_state: 'cancel_pending',
        next_attempt_at: new Date(),
        cancel_attempts: 0,
        meta: {
          ...(row.meta ?? {}),
          cancel_reason: reason,
          cancel_requested_at: new Date().toISOString(),
          ...(nextIntegration
            ? {
                next_dispatch: {
                  integration_id: String(nextIntegration.id),
                  reason: 'courier_assigned',
                },
              }
            : {}),
        },
      },
    );
    return 'cancel_pending';
  }

  private async markShipmentSkipped(
    row: ProviderShipment,
    reason: string,
  ): Promise<void> {
    await this.shipmentRepo.update(
      { id: row.id },
      {
        dispatch_state: 'skipped',
        next_attempt_at: null,
        last_error: null,
        meta: {
          ...(row.meta ?? {}),
          skip_reason: reason,
          skipped_at: new Date().toISOString(),
        },
      },
    );
  }

  // ---------- Ishchi ----------

  private dispatchQueueRunning = false;
  private dispatchQueueRerun = false;
  private dispatchKickTimer: ReturnType<typeof setTimeout> | null = null;

  /** Hodisadan keyin navbatni tezroq aylantirish (debounce 1,5 s, fon). */
  private kickDispatchQueue(): void {
    if (this.dispatchKickTimer) return;
    const timer = setTimeout(() => {
      this.dispatchKickTimer = null;
      void this.processDispatchQueue().catch((error) =>
        this.logger.warn(
          `dispatch queue kick failed: ${(error as Error)?.message ?? error}`,
        ),
      );
    }, 1500);
    timer.unref?.();
    this.dispatchKickTimer = timer;
  }

  /**
   * NAVBAT ISHCHISI (`DispatchQueueScheduler`, har 20 s + hodisadan keyin).
   * Vaqti kelgan `queued` / `cancel_pending` qatorlarni KETMA-KET bajaradi
   * (kompaniya API'sini bosib qo'ymaslik uchun; BeePost LDG yozish navbati
   * kabi). Ko'p replika: har qator shartli UPDATE bilan «band qilinadi»
   * (`next_attempt_at` 5 daqiqaga suriladi) — ikki replika bitta posilkani
   * ikki marta yubormaydi; jarayon yiqilsa 5 daqiqadan keyin qayta olinadi.
   */
  async processDispatchQueue(limit = 30) {
    const counts = {
      claimed: 0,
      sent: 0,
      retry: 0,
      failed: 0,
      skipped: 0,
      cancelled: 0,
      cancel_failed: 0,
    };
    if (this.dispatchQueueRunning) {
      this.dispatchQueueRerun = true;
      return { ...counts, busy: true };
    }
    this.dispatchQueueRunning = true;
    try {
      let rounds = 0;
      do {
        this.dispatchQueueRerun = false;
        rounds += 1;
        const due = await this.shipmentRepo.find({
          where: {
            next_attempt_at: LessThanOrEqual(new Date()),
            dispatch_state: In(['queued', 'cancel_pending']),
            isDeleted: false,
          },
          order: { next_attempt_at: 'ASC' },
          take: Math.max(1, Math.min(limit, 200)),
        });
        for (const row of due) {
          if (!(await this.claimShipmentRow(row))) continue;
          counts.claimed += 1;
          try {
            if (row.dispatch_state === 'cancel_pending') {
              await this.processCancelRow(row, counts);
            } else {
              await this.processDispatchRow(row, counts);
            }
          } catch (error) {
            // Kutilmagan xato (baza) — qator 5 daqiqalik ijaradan keyin qaytadi.
            this.logger.error(
              `dispatch queue row ${String(row.id)} (order ${row.order_id}) crashed: ${
                (error as Error)?.message ?? error
              }`,
            );
          }
        }
      } while (this.dispatchQueueRerun && rounds < 5);
    } finally {
      this.dispatchQueueRunning = false;
    }
    return counts;
  }

  private async claimShipmentRow(row: ProviderShipment): Promise<boolean> {
    const res = await this.shipmentRepo.update(
      {
        id: row.id,
        next_attempt_at: LessThanOrEqual(new Date()),
        dispatch_state: row.dispatch_state ?? IsNull(),
      },
      { next_attempt_at: new Date(Date.now() + DISPATCH_CLAIM_LEASE_MS) },
    );
    return (res?.affected ?? 0) > 0;
  }

  private async processDispatchRow(
    row: ProviderShipment,
    counts: Record<string, number>,
  ): Promise<void> {
    const integration = await this.integrationRepo.findOne({
      where: { id: String(row.integration_id), isDeleted: false },
    });
    if (
      !integration ||
      !integration.is_active ||
      (integration.role && integration.role !== 'carrier')
    ) {
      await this.markShipmentSkipped(row, 'integration_inactive');
      counts.skipped += 1;
      return;
    }

    const res = await this.rmqRequest<{ data?: Record<string, any> }>(
      this.orderClient,
      { cmd: 'order.find_by_id_enriched' },
      { id: String(row.order_id) },
      8000,
    );
    const order = res?.data ?? null;
    if (!order || order.id === undefined || order.id === null) {
      await this.scheduleDispatchRetry(
        row,
        integration,
        "Buyurtma o'qilmadi (order-service javob bermadi)",
        { retryable: true, rateLimited: false },
        false,
      );
      counts.retry += 1;
      return;
    }
    const courierId = idText(integration.courier_user_id);
    if (courierId && idText(order.courier_id) !== courierId) {
      await this.markShipmentSkipped(row, 'courier_changed');
      counts.skipped += 1;
      return;
    }
    if (!CARRIER_DISPATCHABLE_ORDER_STATUSES.has(toText(order.status))) {
      await this.markShipmentSkipped(
        row,
        `order_status:${toText(order.status)}`,
      );
      counts.skipped += 1;
      return;
    }

    try {
      await this.dispatchShipment({
        integration_id: String(integration.id),
        order_id: String(row.order_id),
        context: row.last_request_id
          ? { idempotency_key: row.last_request_id }
          : undefined,
        prefetched_order: order,
      });
      // `custom` yo'li holatni yozmaydi — bu yerda bir xil qilinadi.
      await this.shipmentRepo.update(
        { id: row.id },
        { dispatch_state: 'sent', next_attempt_at: null },
      );
      counts.sent += 1;
    } catch (error) {
      const cls = this.classifyDispatchError(error);
      const terminal = await this.scheduleDispatchRetry(
        row,
        integration,
        this.rpcErrorMessage(error),
        cls,
        true,
      );
      counts[terminal ? 'failed' : 'retry'] += 1;
    }
  }

  /**
   * Urinish yiqildi: vaqtinchalik va urinish qolgan — navbatga (2, 4, 6 …
   * daqiqa); aks holda `failed` + admin Telegram. 429 urinishga sanalmaydi
   * (BeePost kabi: toshqin paytida urinishlar «yeyilib» ketmasin).
   * `true` — yakuniy yiqildi.
   */
  private async scheduleDispatchRetry(
    row: ProviderShipment,
    integration: ExternalIntegration,
    message: string,
    cls: { retryable: boolean; rateLimited: boolean },
    attemptRecorded: boolean,
  ): Promise<boolean> {
    const fresh = await this.shipmentRepo.findOne({ where: { id: row.id } });
    let attempts = Number(fresh?.send_attempts ?? row.send_attempts ?? 0);
    if (!attemptRecorded) attempts += 1;
    if (cls.rateLimited) attempts = Math.max(0, attempts - 1);
    const canRetry =
      cls.retryable &&
      (cls.rateLimited || autoRetryEnabled(integration.dispatch_config)) &&
      attempts < this.dispatchMaxAttempts();
    if (canRetry) {
      await this.shipmentRepo.update(
        { id: row.id },
        {
          dispatch_state: 'queued',
          send_attempts: attempts,
          last_error: message,
          next_attempt_at: new Date(
            Date.now() +
              (cls.rateLimited ? 60_000 : this.dispatchRetryDelayMs(attempts)),
          ),
        },
      );
      return false;
    }
    await this.shipmentRepo.update(
      { id: row.id },
      {
        dispatch_state: 'failed',
        send_attempts: attempts,
        last_error: message,
        next_attempt_at: null,
      },
    );
    await this.alertCarrierFailure(integration, {
      kind: 'dispatch',
      order_id: String(row.order_id),
      attempts,
      message,
    });
    return true;
  }

  private async processCancelRow(
    row: ProviderShipment,
    counts: Record<string, number>,
  ): Promise<void> {
    const integration = await this.integrationRepo.findOne({
      where: { id: String(row.integration_id), isDeleted: false },
    });
    const finish = async (
      state: 'cancelled' | 'cancel_failed',
      lastError: string | null,
      attempts: number,
    ) => {
      await this.shipmentRepo.update(
        { id: row.id },
        {
          dispatch_state: state,
          next_attempt_at: null,
          cancel_attempts: attempts,
          last_error: lastError,
        },
      );
      if (state === 'cancelled') counts.cancelled += 1;
      else counts.cancel_failed += 1;
      await this.continueAfterCancel(row);
    };

    if (!integration || !integration.is_active) {
      await finish(
        'cancel_failed',
        "Ulanish o'chirilgan — kompaniyaga bekor so'rovi yuborilmadi, qo'lda xabar bering",
        row.cancel_attempts ?? 0,
      );
      if (integration) {
        await this.alertCarrierFailure(integration, {
          kind: 'cancel',
          order_id: String(row.order_id),
          attempts: row.cancel_attempts ?? 0,
          message: "ulanish o'chirilgan",
        });
      }
      return;
    }

    const template = dispatchTemplateOf(integration.dispatch_config);
    const cfg = integration.dispatch_config ?? {};
    const ref = {
      external_ref: row.external_ref ?? null,
      tracking_number: row.tracking_number ?? null,
      order_id: String(row.order_id),
    };
    const reason = toText((row.meta ?? {}).cancel_reason) || 'elchi_cancelled';
    let request: {
      method: string;
      endpoint: string;
      headers?: Record<string, string>;
      body?: unknown;
      use_auth: boolean;
      base_url?: string | null;
    } | null = null;
    try {
      if (template === 'custom') {
        if (cfg.cancel?.endpoint) {
          const ctx: Record<string, string> = {
            order_id: ref.order_id,
            external_ref: ref.external_ref ?? '',
            tracking_number: ref.tracking_number ?? '',
            reason,
          };
          request = {
            method: (cfg.cancel.method ?? 'POST').toUpperCase(),
            endpoint: String(this.interpolate(cfg.cancel.endpoint, ctx)),
            body: cfg.cancel.body_template
              ? this.interpolate(cfg.cancel.body_template, ctx)
              : undefined,
            headers: cfg.headers
              ? (this.interpolate(cfg.headers, ctx) as Record<string, string>)
              : undefined,
            use_auth: cfg.use_auth ?? true,
          };
        }
      } else {
        const built = buildCancelRequest(
          template,
          cfg,
          ref,
          { api_key: this.decryptCredential(integration.api_key) },
          reason,
        );
        request = built ? { ...built, use_auth: false } : null;
      }
    } catch (error) {
      request = null;
      this.logger.warn(
        `cancel request build failed for order ${ref.order_id}: ${(error as Error)?.message ?? error}`,
      );
    }

    if (!request) {
      const msg =
        "Kompaniya API'sida bekor qilish yo'li yo'q (yoki posilka raqami yo'q) — kompaniyaga qo'lda xabar bering";
      await finish('cancel_failed', msg, row.cancel_attempts ?? 0);
      await this.alertCarrierFailure(integration, {
        kind: 'cancel',
        order_id: ref.order_id,
        attempts: row.cancel_attempts ?? 0,
        message: msg,
      });
      return;
    }

    try {
      await this.executeExternalRequest({
        slug: integration.slug,
        endpoint: request.endpoint,
        method: request.method as HttpMethod,
        body: request.body,
        headers: request.headers,
        use_auth: request.use_auth,
        timeout_ms: cfg.timeout_ms ?? 30_000,
        base_url: request.base_url ?? null,
      });
      await finish('cancelled', null, (row.cancel_attempts ?? 0) + 1);
      await this.activityLog.log({
        entity_type: 'ProviderShipment',
        entity_id: ref.order_id,
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: {
          provider: integration.slug,
          cancel: 'sent',
          external_ref: ref.external_ref,
        },
        metadata: { reason },
      });
    } catch (error) {
      const cls = this.classifyDispatchError(error);
      const attempts = (row.cancel_attempts ?? 0) + (cls.rateLimited ? 0 : 1);
      const message = this.rpcErrorMessage(error);
      if (cls.retryable && attempts < this.dispatchMaxAttempts()) {
        await this.shipmentRepo.update(
          { id: row.id },
          {
            cancel_attempts: attempts,
            last_error: `Bekor so'rovi: ${message}`,
            next_attempt_at: new Date(
              Date.now() +
                (cls.rateLimited
                  ? 60_000
                  : this.dispatchRetryDelayMs(attempts)),
            ),
          },
        );
        counts.retry += 1;
        return;
      }
      await finish('cancel_failed', `Bekor so'rovi: ${message}`, attempts);
      await this.alertCarrierFailure(integration, {
        kind: 'cancel',
        order_id: ref.order_id,
        attempts,
        message,
      });
    }
  }

  /** Bekor tugadi: posilka boshqa 2-xil kuryerga o'tgan bo'lsa — o'sha yerga navbat. */
  private async continueAfterCancel(row: ProviderShipment): Promise<void> {
    const next = (row.meta ?? {}).next_dispatch as
      { integration_id?: unknown; reason?: unknown } | undefined;
    const nextId = idText(next?.integration_id);
    if (!nextId) return;
    const integration = await this.integrationRepo.findOne({
      where: { id: nextId, isDeleted: false },
    });
    if (
      !integration?.is_active ||
      !autoDispatchEnabled(integration.dispatch_config)
    ) {
      return;
    }
    const fresh = await this.shipmentRepo.findOne({ where: { id: row.id } });
    if (!fresh) return;
    await this.resetShipmentRound(
      fresh,
      integration,
      toText(next?.reason) || 'courier_assigned',
    );
  }

  /**
   * «Qayta yuborish» (`POST /integrations/:id/shipments/retry`): yiqilgan
   * (`failed`) jo'natishlar va bekor so'rovlari (`cancel_failed`) qaytadan
   * navbatga, urinishlar 0 dan. `order_ids` berilmasa — hammasi (≤ 500).
   */
  async retryFailedShipments(input: {
    integration_id?: unknown;
    order_ids?: unknown;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const integrationId = idText(input?.integration_id);
    if (!integrationId) this.badRequest('integration_id majburiy');
    const integration = await this.integrationRepo.findOne({
      where: { id: integrationId, isDeleted: false },
    });
    if (!integration) this.notFound('integration not found');
    if (!integration.is_active) {
      this.conflict("Ulanish o'chiq — avval ulanishni yoqing");
    }
    const ids = Array.isArray(input?.order_ids)
      ? Array.from(
          new Set(
            (input.order_ids as unknown[])
              .map((v) => idText(v))
              .filter((v): v is string => !!v),
          ),
        ).slice(0, 500)
      : [];
    const where = {
      integration_id: integrationId,
      isDeleted: false,
      ...(ids.length ? { order_id: In(ids) } : {}),
    };
    const now = new Date();
    const dispatchRes = await this.shipmentRepo.update(
      { ...where, dispatch_state: 'failed' },
      {
        dispatch_state: 'queued',
        next_attempt_at: now,
        send_attempts: 0,
      },
    );
    const cancelRes = await this.shipmentRepo.update(
      { ...where, dispatch_state: 'cancel_failed' },
      {
        dispatch_state: 'cancel_pending',
        next_attempt_at: now,
        cancel_attempts: 0,
      },
    );
    const requeued = {
      dispatch: dispatchRes?.affected ?? 0,
      cancel: cancelRes?.affected ?? 0,
    };
    if (requeued.dispatch || requeued.cancel) this.kickDispatchQueue();
    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: integrationId,
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: { retry_failed_shipments: requeued },
      metadata: { order_ids: ids.slice(0, 10) },
      ...this.auditActor(input?.requester),
    });
    return successRes(requeued, 200, 'failed shipments re-queued');
  }

  /**
   * Buyurtma Partner API hamkorining posilkasimi — `enqueuePartnerWebhook`
   * bilan AYNI shart (`partner_shipment_ref`, o'chirilmagan): hamkor webhook
   * oladigan har buyurtma shu yerda ham hamkorniki hisoblanadi.
   */
  private async isPartnerShipmentOrder(orderId: string): Promise<boolean> {
    const id = String(orderId ?? '').trim();
    if (!id) return false;
    const ref = await this.partnerShipmentRefRepo.findOne({
      where: { order_id: id, isDeleted: false },
    });
    return Boolean(ref);
  }

  // ---------- Bog'langan kuryer nomidan logistika amallari ----------

  /**
   * Kompaniya posilkani qabul qildi (`receive`) yoki bizga qaytaryapti
   * (`return_to_sender`) — bog'langan kuryer nomidan MAVJUD kuryer buyruqlari
   * (Carrier API `scan` / `returns` bilan bir xil): `logistics.post.receive_order`
   * (`on the road` → `waiting`) va `logistics.post.cancel.create` (qaytarish
   * pochtasi → `cancelled (sent)`). Best-effort: rad javobi (masalan buyurtma
   * allaqachon boshqa holatda) holatni buzmaydi, faqat logga.
   */
  private async actAsLinkedCourier(
    integration: ExternalIntegration,
    action: 'receive' | 'return_post',
    orderId: string,
  ): Promise<'ok' | 'skipped' | 'failed'> {
    const courierId = idText(integration.courier_user_id);
    if (!courierId || !this.logisticsClient) return 'skipped';
    const requester = {
      id: courierId,
      roles: [Roles.COURIER],
      branch_id: null,
    };
    try {
      if (action === 'receive') {
        await rmqSend(
          this.logisticsClient,
          { cmd: 'logistics.post.receive_order' },
          { id: orderId, requester },
          { timeoutMs: 8000, retries: 0 },
        );
      } else {
        await rmqSend(
          this.logisticsClient,
          { cmd: 'logistics.post.cancel.create' },
          { dto: { order_ids: [orderId] }, requester },
          { timeoutMs: 10_000, retries: 0 },
        );
      }
      return 'ok';
    } catch (error) {
      this.logger.warn(
        `carrier ${integration.slug} ${action} as courier ${courierId} for order ${orderId}: ${
          (error as Error)?.message ?? String(error)
        }`,
      );
      return 'failed';
    }
  }

  // ---------- Kompaniya haqi ----------

  /**
   * Yetkazilgan posilka uchun kompaniya haqi — bog'langan kuryer tarifidan
   * (`where_deliver`: `center` → `tariff_center`, aks holda `tariff_home`).
   * Kuryer bog'lanmagan — 0 (`fee_source` NULL, eski ma'no). Tarif yoki yetkazish
   * turi o'qilmadi — 0 + `unavailable` (qarz kattaroq ko'rinadi, kamroq emas:
   * yo'qolgan haq «ortiqcha qarz» bo'lib ko'rinadi va to'lovda seziladi).
   */
  private async resolveCarrierFee(
    integration: ExternalIntegration,
    orderId: string,
    whereDeliverHint: unknown,
  ): Promise<{ fee: number; source: 'courier_tariff' | 'unavailable' | null }> {
    const courierId = idText(integration.courier_user_id);
    if (!courierId) return { fee: 0, source: null };
    let whereDeliver = toText(whereDeliverHint);
    if (!whereDeliver) {
      const res = await this.rmqRequest<{ data?: { where_deliver?: unknown } }>(
        this.orderClient,
        { cmd: 'order.find_by_id' },
        { id: orderId },
        5000,
      );
      whereDeliver = toText(res?.data?.where_deliver);
    }
    const couriers = await this.rmqRequest<{
      data?: Array<{
        id?: unknown;
        tariff_home?: unknown;
        tariff_center?: unknown;
      }>;
    }>(
      this.identityClient,
      { cmd: 'identity.courier.find_by_ids' },
      { ids: [courierId] },
      5000,
    );
    const courier = (Array.isArray(couriers?.data) ? couriers.data : []).find(
      (c) => idText(c?.id) === courierId,
    );
    if (!courier || !whereDeliver) {
      this.logger.warn(
        `carrier fee for order ${orderId} (${integration.slug}): kuryer tarifi yoki yetkazish turi o'qilmadi — haq 0 yozildi (fee_source=unavailable)`,
      );
      return { fee: 0, source: 'unavailable' };
    }
    const raw =
      whereDeliver === Where_deliver.CENTER
        ? courier.tariff_center
        : courier.tariff_home;
    const fee = Number(raw);
    if (!Number.isFinite(fee) || fee < 0) {
      return { fee: 0, source: 'unavailable' };
    }
    return { fee, source: 'courier_tariff' };
  }

  // ---------- Admin ogohlantirishlari ----------

  /**
   * Jo'natish / bekor so'rovi YAKUNIY yiqildi — admin Telegram guruhiga.
   * Ulanish bo'yicha 30 daqiqada BITTA xabar (`dispatch_alert_at` shartli
   * UPDATE bilan band qilinadi — ko'p replika, toshqin yo'q); xabarda
   * yiqilganlar soni. Yuborilmasa band bo'shatiladi (keyingi xatoda qayta).
   */
  private async alertCarrierFailure(
    integration: ExternalIntegration,
    info: {
      kind: 'dispatch' | 'cancel';
      order_id: string;
      attempts: number;
      message: string;
    },
  ): Promise<boolean> {
    try {
      if (!this.adminNotificationGroupId()) return false;
      const previous = integration.dispatch_alert_at ?? null;
      const claimed = await this.claimIntegrationAlert(
        String(integration.id),
        'dispatch_alert_at',
        30 * 60,
      );
      if (!claimed) return false;
      const failedCount = await this.shipmentRepo.count({
        where: {
          integration_id: String(integration.id),
          isDeleted: false,
          dispatch_state: In(['failed', 'cancel_failed']),
        },
      });
      const title =
        info.kind === 'dispatch'
          ? 'Tashqi yetkazuvchiga posilka YUBORILMADI'
          : "Tashqi yetkazuvchiga bekor so'rovi YUBORILMADI";
      const sent = await this.sendAdminNotification(
        `${title}\n` +
          `kompaniya: ${integration.name} (${integration.slug})\n` +
          `buyurtma: #${info.order_id}\n` +
          `urinishlar: ${info.attempts}\n` +
          `xato: ${info.message.slice(0, 300)}\n` +
          `jami yiqilgan: ${failedCount} ta — Integratsiyalar → ${integration.name} → «Xatolar»da qayta yuborish mumkin`,
      );
      if (!sent) {
        await this.releaseIntegrationAlert(
          String(integration.id),
          'dispatch_alert_at',
          previous,
        );
      }
      return sent;
    } catch (error) {
      this.logger.warn(
        `carrier failure alert (${integration.slug}): ${(error as Error)?.message ?? error}`,
      );
      return false;
    }
  }

  /**
   * Kiruvchi webhook imzosi RAD ETILDI — admin Telegram (ulanish bo'yicha
   * soatiga bitta, `signature_alert_at`). Sekret almashtirilgan yoki kimdir
   * soxta status yubormoqda — ikkalasini ham bilish kerak.
   */
  private async alertRejectedSignature(
    integration: ExternalIntegration,
    reason: string,
  ): Promise<boolean> {
    try {
      if (!this.adminNotificationGroupId()) return false;
      const previous = integration.signature_alert_at ?? null;
      const claimed = await this.claimIntegrationAlert(
        String(integration.id),
        'signature_alert_at',
        60 * 60,
      );
      if (!claimed) return false;
      const sent = await this.sendAdminNotification(
        `Kiruvchi status xabari RAD ETILDI (imzo noto'g'ri)\n` +
          `ulanish: ${integration.name} (${integration.slug})\n` +
          `sabab: ${reason}\n` +
          `Kompaniyadagi maxfiy kalit Elchi'dagi bilan mos emas yoki so'rov soxta. ` +
          `Integratsiyalar → «Status xabarlari»da ko'ring (soatiga bitta xabar).`,
      );
      if (!sent) {
        await this.releaseIntegrationAlert(
          String(integration.id),
          'signature_alert_at',
          previous,
        );
      }
      return sent;
    } catch (error) {
      this.logger.warn(
        `signature alert (${integration.slug}): ${(error as Error)?.message ?? error}`,
      );
      return false;
    }
  }

  /** Ogohlantirishni atomik band qilish (`updatedAt` o'zgarmaydi). */
  private async claimIntegrationAlert(
    id: string,
    column: 'dispatch_alert_at' | 'signature_alert_at',
    windowSec: number,
  ): Promise<boolean> {
    const result = await this.integrationRepo
      .createQueryBuilder()
      .update(ExternalIntegration)
      .set({ [column]: () => 'now()', updatedAt: () => '"updatedAt"' })
      .where('id = :id', { id })
      .andWhere(
        `(${column} IS NULL OR ${column} < now() - make_interval(secs => :secs))`,
        { secs: windowSec },
      )
      .execute();
    return (result.affected ?? 0) > 0;
  }

  private async releaseIntegrationAlert(
    id: string,
    column: 'dispatch_alert_at' | 'signature_alert_at',
    previous: Date | null,
  ): Promise<void> {
    await this.integrationRepo
      .createQueryBuilder()
      .update(ExternalIntegration)
      .set({ [column]: previous, updatedAt: () => '"updatedAt"' })
      .where('id = :id', { id })
      .execute()
      .catch(() => undefined);
  }

  // ---------- Sozlama yordamchilari ----------

  /**
   * Webhook sekretini yangilash (`POST /integrations/:id/webhook-secret/rotate`).
   * Yangi sekret FAQAT shu javobda ko'rsatiladi; eskisi rotatsiya oynasida
   * (sukut 24 soat) ishlashda davom etadi — kompaniya kabinetida almashtirib
   * ulguradi.
   */
  async rotateWebhookSecret(input: {
    id?: unknown;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const id = idText(input?.id);
    if (!id) this.badRequest('id majburiy');
    const row = await this.integrationRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!row) this.notFound('integration not found');
    const secret = generateWebhookSecret();
    const previous = row.webhook_secret;
    await this.integrationRepo.update(
      { id },
      {
        webhook_secret: this.encryptCredential(secret),
        webhook_secret_previous: previous ?? null,
        webhook_secret_previous_at: previous ? new Date() : null,
      },
    );
    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: id,
      action: ActivityAction.UPDATED,
      // Sekret HECH QACHON jurnalga yozilmaydi.
      new_value: { webhook_secret: 'rotated' },
      metadata: { provider: row.slug },
      ...this.auditActor(input?.requester),
    });
    return successRes(
      {
        id,
        webhook_secret: secret,
        inbound_webhook_path: `/webhooks/${row.slug}`,
        inbound_webhook_url: this.inboundWebhookUrl(row.slug),
        previous_secret_valid_hours: Math.round(
          this.getWebhookSecretRotationWindowMs() / 3_600_000,
        ),
      },
      200,
      'webhook secret rotated',
    );
  }

  /** `dispatch_config` → tekshirilgan sozlama; xato — 400. `undefined`/`null` → `null`. */
  private normalizeDispatchConfigOrFail(
    raw: unknown,
    current: ExternalIntegration['dispatch_config'],
  ): ExternalIntegration['dispatch_config'] {
    if (raw === undefined || raw === null) return null;
    try {
      return normalizeDispatchConfig(raw, current);
    } catch (error) {
      if (error instanceof DispatchConfigError) this.badRequest(error.message);
      throw error;
    }
  }

  /** Kompaniya status yuboradigan to'liq manzil (`PUBLIC_API_BASE_URL` bo'lsa). */
  private inboundWebhookUrl(slug: string): string | null {
    const base = String(process.env.PUBLIC_API_BASE_URL ?? '').trim();
    return base ? `${base.replace(/\/+$/, '')}/webhooks/${slug}` : null;
  }

  /**
   * Kuryer bog'lash (yaratish / tahrirlash): `courier_user_id` (mavjud HQ
   * kuryeri) YOKI `courier` (yangi kuryer: nom, telefon, kompaniya haqi —
   * uyga/markazga). 1-xil (Carrier API) bilan AYNI qoidalar va identity
   * buyrug'i (`CarrierAccountService`): faol, HQ'da, 1-xil akkauntga
   * bog'lanmagan. Yangi kuryer — `created: true` (ulanish yozilmasa
   * chaqiruvchi `compensateLinkedCourier` qiladi).
   */
  private async resolveCourierLink(
    dto: Record<string, unknown>,
    accountName: string,
    selfId: string | null,
  ): Promise<{
    courier_user_id: string;
    name: string | null;
    created: boolean;
  } | null> {
    const rawId = dto.courier_user_id;
    const hasId = rawId !== undefined && rawId !== null && rawId !== '';
    const hasNew = dto.courier !== undefined && dto.courier !== null;
    if (hasId && hasNew) {
      this.badRequest(
        'Kuryer: courier_user_id (mavjud bosh ofis kuryeri) YOKI courier (yangi kuryer) — faqat bittasi',
      );
    }
    if (!hasId && !hasNew) return null;
    if (!this.carrierAccounts) {
      throw new RpcException(
        errorRes("Kuryer xizmati ulanmagan — qayta urinib ko'ring", 503),
      );
    }
    const requester = asRequester(dto.requester);
    if (hasId) {
      const courierId = idText(rawId);
      if (!courierId) {
        this.badRequest('courier_user_id musbat butun son bo‘lsin');
      }
      const other = await this.integrationRepo.findOne({
        where: { courier_user_id: courierId, isDeleted: false },
        select: { id: true, name: true },
      });
      if (other && String(other.id) !== String(selfId ?? '')) {
        this.conflict(
          `Bu kuryer allaqachon "${other.name}" ulanishiga bog'langan (id ${String(other.id)})`,
        );
      }
      const courier =
        await this.carrierAccounts.assertLinkableCourier(courierId);
      return { courier_user_id: courierId, name: courier.name, created: false };
    }
    const created = await this.carrierAccounts.createLinkedCourier(
      accountName,
      dto.courier,
      requester,
    );
    return { courier_user_id: created.id, name: created.name, created: true };
  }

  /** Bog'langan kuryer (detal uchun): ism va tariflar. Fail-soft. */
  private async linkedCourierView(courierId: string | null) {
    const id = idText(courierId);
    if (!id) return null;
    const res = await this.rmqRequest<{
      data?: Array<{
        id?: unknown;
        name?: unknown;
        tariff_home?: unknown;
        tariff_center?: unknown;
      }>;
    }>(
      this.identityClient,
      { cmd: 'identity.courier.find_by_ids' },
      { ids: [id] },
      3000,
    );
    const row = (Array.isArray(res?.data) ? res.data : []).find(
      (c) => idText(c?.id) === id,
    );
    return {
      id,
      name: row ? toText(row.name) || null : null,
      tariff_home: row ? Number(row.tariff_home ?? 0) : null,
      tariff_center: row ? Number(row.tariff_center ?? 0) : null,
    };
  }

  /** Detal sahifasi KPI'lari (dizayn `carrier2-detail`) — bitta agregat so'rov. */
  private async dispatchSummary(integrationId: string) {
    const raw = await this.shipmentRepo
      .createQueryBuilder('s')
      .select(
        `COUNT(*) FILTER (WHERE s.dispatch_state = 'sent' AND s."updatedAt" >= now() - interval '24 hours')`,
        'sent_24h',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE (s.external_ref IS NOT NULL OR s.tracking_number IS NOT NULL) AND (s.internal_status IS NULL OR s.internal_status NOT IN (:...terminal)) AND COALESCE(s.dispatch_state, 'sent') NOT IN ('cancelled', 'skipped'))`,
        'open',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE s.internal_status IN (:...delivered) AND s.status_changed_at >= now() - interval '7 days')`,
        'delivered_7d',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE s.dispatch_state IN ('failed', 'cancel_failed'))`,
        'failed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE s.dispatch_state IN ('queued', 'cancel_pending'))`,
        'queued',
      )
      .where('s.integration_id = :id', { id: integrationId })
      .andWhere('s.is_deleted = false')
      .setParameters({
        terminal: [...SHIPMENT_TERMINAL_INTERNAL_STATUSES],
        delivered: [...SHIPMENT_DELIVERED_STATUSES],
      })
      .getRawOne<Record<string, string | number | null>>();
    const n = (k: string) => Number(raw?.[k] ?? 0);
    const flow = await this.dispatchFlow(integrationId).catch(() => null);
    return {
      sent_24h: n('sent_24h'),
      open: n('open'),
      delivered_7d: n('delivered_7d'),
      failed: n('failed'),
      queued: n('queued'),
      flow,
    };
  }

  /** «Oqim» sukut davri (kun) — dizayn `carrier2-detail`. */
  static readonly DISPATCH_FLOW_DEFAULT_DAYS = 30;

  /**
   * «OQIM» (dizayn `carrier2-detail`): biriktirildi → yuborildi → kompaniya
   * qabul qildi → yetkazildi · bekor. Faqat `provider_shipments` dan (shu
   * ulanish), davr — posilka RAUNDI boshlangan payt (`meta.queued_at`, yo'q
   * bo'lsa `createdAt`) oxirgi `days` kun ichida:
   *
   *  - `assigned`  — davrdagi barcha raundlar (kuryerga biriktirilgan);
   *  - `sent`      — kompaniyaga yetgan: raqami bor (`external_ref` /
   *                  `tracking_number`) yoki holati `sent | cancel_pending |
   *                  cancelled | cancel_failed`;
   *  - `accepted`  — kompaniya «yaratildi»dan keyingi status yuborgan
   *                  (`internal_status` bor va `on the road` emas);
   *  - `delivered` — `internal_status` ∈ sotildi / to'landi / yopildi;
   *  - `cancelled` — `internal_status` ∈ bekor / bekor (jo'natilgan) /
   *                  marketga qaytarildi yoki biz kompaniyada bekor qildik
   *                  (`dispatch_state = cancelled`).
   * Yuborilmaganlari (navbat / xato / o'tkazib yuborilgan) — `assigned − sent`.
   */
  async dispatchFlow(integrationId: string, daysRaw?: unknown) {
    const parsed = Math.trunc(Number(daysRaw));
    const days =
      Number.isFinite(parsed) && parsed >= 1
        ? Math.min(parsed, 365)
        : IntegrationServiceService.DISPATCH_FLOW_DEFAULT_DAYS;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const roundAt = `(CASE WHEN s.meta->>'queued_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (s.meta->>'queued_at')::timestamptz ELSE s."createdAt" END)`;
    const raw = await this.shipmentRepo
      .createQueryBuilder('s')
      .select('COUNT(*)', 'assigned')
      .addSelect(
        `COUNT(*) FILTER (WHERE s.external_ref IS NOT NULL OR s.tracking_number IS NOT NULL OR s.dispatch_state IN ('sent', 'cancel_pending', 'cancelled', 'cancel_failed'))`,
        'sent',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE s.internal_status IS NOT NULL AND s.internal_status <> :onTheRoad)`,
        'accepted',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE s.internal_status IN (:...delivered))`,
        'delivered',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE s.internal_status IN (:...cancelStatuses) OR s.dispatch_state = 'cancelled')`,
        'cancelled',
      )
      .where('s.integration_id = :id', { id: integrationId })
      .andWhere('s.is_deleted = false')
      .andWhere(`${roundAt} >= :since`, { since })
      .setParameters({
        onTheRoad: Order_status.ON_THE_ROAD,
        delivered: [...SHIPMENT_DELIVERED_STATUSES],
        cancelStatuses: [
          Order_status.CANCELLED,
          Order_status.CANCELLED_SENT,
          Order_status.RETURNED_TO_MARKET,
        ],
      })
      .getRawOne<Record<string, string | number | null>>();
    const n = (k: string) => Number(raw?.[k] ?? 0) || 0;
    return {
      days,
      since: since.toISOString(),
      assigned: n('assigned'),
      sent: n('sent'),
      accepted: n('accepted'),
      delivered: n('delivered'),
      cancelled: n('cancelled'),
    };
  }

  /** `GET /integrations/:id/dispatch-flow?days=` — ulanish bo'lishi shart. */
  async getDispatchFlow(input: { integration_id: string; days?: unknown }) {
    const integration = await this.findIntegrationOrFail(input.integration_id);
    return successRes(
      await this.dispatchFlow(String(integration.id), input.days),
    );
  }

  // ==================== 2-xil: sinov posilkasi ====================

  /**
   * «SINOV POSILKASI BILAN TEKSHIRISH» (dizayn `carrier2-new` 6-belgi):
   * sinov rejimida kompaniyaga BITTA sintetik posilka yuboradi va javob /
   * kuzatuv raqamini qaytaradi. Saqlangan ulanish (`integration_id`) yoki
   * yaratish formasining o'zi (`dto`, yaratish tanasi bilan bir xil) —
   * ikkinchisida HECH NARSA saqlanmaydi.
   *
   * Xavfsizlik:
   *  - FAQAT sinov rejimi: `dispatch_config.sandbox = true` VA
   *    `sandbox_api_url` berilgan, asosiy API bilan bir xil xost emas —
   *    aks holda 400 (prod API'ga sinov posilkasi ketmaydi);
   *  - Elchi buyurtmasi yaratilmaydi, navbat/posilka qatori yozilmaydi;
   *  - SSRF: `assertOutboundUrlSafe` + `fetchPinned` (redirect'siz);
   *  - API kalit javobda ham, jurnalda ham ko'rinmaydi (`redactedExcerpt`).
   *
   * Kompaniya xatosi 200 bilan qaytadi (`ok: false`, `http_status`, `error`);
   * 400 — faqat sozlama noto'g'ri bo'lsa.
   */
  async testDispatchParcel(input: {
    integration_id?: unknown;
    dto?: unknown;
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    let cfg: DispatchConfig;
    let apiKey: string | null;
    let baseUrl: string;
    let integrationId: string | null = null;
    if (input.integration_id !== undefined && input.integration_id !== null) {
      const integration = await this.findIntegrationOrFail(
        input.integration_id,
      );
      if (integration.role && integration.role !== 'carrier') {
        this.badRequest(
          'Sinov posilkasi faqat yetkazuvchi (role=carrier) ulanish uchun',
        );
      }
      integrationId = String(integration.id);
      cfg = integration.dispatch_config ?? {};
      apiKey = this.decryptCredential(integration.api_key);
      baseUrl = toText(integration.api_url || integration.base_url).trim();
    } else {
      const dto = (
        input.dto && typeof input.dto === 'object' ? input.dto : {}
      ) as Record<string, unknown>;
      if (
        dto.role !== undefined &&
        dto.role !== null &&
        dto.role !== 'carrier'
      ) {
        this.badRequest(
          'Sinov posilkasi faqat yetkazuvchi (role=carrier) ulanish uchun',
        );
      }
      cfg = this.normalizeDispatchConfigOrFail(dto.dispatch_config, null) ?? {};
      const credentials =
        dto.credentials && typeof dto.credentials === 'object'
          ? (dto.credentials as Record<string, unknown>)
          : {};
      apiKey =
        toText(dto.api_key).trim() ||
        toText(credentials.api_key).trim() ||
        null;
      baseUrl = toText(
        dto.base_url ??
          dto.api_url ??
          (dispatchTemplateOf(cfg) === 'ldg' ? LDG_DEFAULT_API_URL : ''),
      ).trim();
    }

    const template = dispatchTemplateOf(cfg);
    if (template === 'custom') {
      this.badRequest(
        'Sinov posilkasi faqat tayyor shablonlarda (LDG, «Elchi standarti») yuboriladi',
      );
    }
    const sandboxUrl = toText(cfg.sandbox_api_url).trim();
    if (cfg.sandbox !== true || !sandboxUrl) {
      this.badRequest(
        "Sinov posilkasi faqat sinov rejimida yuboriladi: «Sinov rejimi»ni yoqing va sinov serveri manzilini kiriting. Asosiy API'ga sinov posilkasi yuborilmaydi.",
      );
    }
    if (isSameOrigin(sandboxUrl, baseUrl)) {
      this.badRequest(
        'Sinov serveri manzili asosiy API manzili bilan bir xil — sinov posilkasi haqiqiy kompaniyaga ketardi. Sinov serveri manzilini tekshiring.',
      );
    }
    if (!apiKey) {
      this.badRequest('API kalit kiritilmagan');
    }
    const sender = cfg.sender ?? {};
    if (
      !toText(sender.phone).trim() ||
      !/^\d{4}$/.test(toText(sender.region_soato)) ||
      !/^\d{7}$/.test(toText(sender.district_soato))
    ) {
      this.badRequest(
        "Jo'natuvchi telefoni va viloyat / tuman SOATO kodi kerak — sinov posilkasi jo'natuvchining o'z manziliga yuboriladi",
      );
    }
    await this.assertOutboundUrlSafe(sandboxUrl);

    const parcel = buildTestParcel(cfg);
    let request: ReturnType<typeof buildCreateRequest>;
    try {
      request = buildCreateRequest(template, cfg, parcel, parcel.order_id, {
        api_key: apiKey,
      });
    } catch (error) {
      if (error instanceof DispatchConfigError) this.badRequest(error.message);
      throw error;
    }
    // Himoya qatlami: shablon sinov manzilini tanlagan bo'lishi SHART.
    if (toText(request.base_url).trim() !== sandboxUrl) {
      this.badRequest('Sinov posilkasi faqat sinov serveriga yuboriladi');
    }
    const url = this.buildExternalUrl(sandboxUrl, request.endpoint);
    await this.assertOutboundUrlSafe(url);

    const timeoutMs = Math.min(
      Math.max(Number(cfg.timeout_ms ?? 0) || 15_000, 1_000),
      30_000,
    );
    const sentRequest = {
      method: request.method,
      url,
      body: request.body ?? null,
    };
    let result: {
      ok: boolean;
      http_status: number | null;
      external_ref: string | null;
      tracking_number: string | null;
      provider_status: string | null;
      response_excerpt: string | null;
      error: string | null;
    };
    try {
      const response = await this.outboundFetch(url, {
        method: request.method,
        headers: { 'Content-Type': 'application/json', ...request.headers },
        body:
          request.method === 'GET' || request.body === undefined
            ? undefined
            : JSON.stringify(request.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rawText = await response.text();
      let data: unknown = null;
      try {
        data = rawText.trim() ? JSON.parse(rawText) : null;
      } catch {
        data = rawText;
      }
      const parsed = parseCreateResponse(template, data);
      const hasRef = Boolean(parsed.external_ref || parsed.tracking_number);
      const error = !response.ok
        ? (this.externalErrorMessage(data) ?? `HTTP ${response.status}`)
        : (parsed.rejected ??
          (hasRef
            ? null
            : "Javobda posilka raqami (external_ref / tracking_number) yo'q"));
      result = {
        ok: response.ok && !parsed.rejected && hasRef,
        http_status: response.status,
        external_ref: parsed.external_ref,
        tracking_number: parsed.tracking_number,
        provider_status: parsed.status,
        response_excerpt: redactedExcerpt(rawText, [apiKey]),
        error: error ? redactedExcerpt(error, [apiKey], 500) : null,
      };
    } catch (error) {
      const name = (error as { name?: string })?.name;
      result = {
        ok: false,
        http_status: null,
        external_ref: null,
        tracking_number: null,
        provider_status: null,
        response_excerpt: null,
        error:
          name === 'TimeoutError' || name === 'AbortError'
            ? `Sinov serveri ${Math.round(timeoutMs / 1000)} s ichida javob bermadi`
            : redactedExcerpt(
                `Sinov serveriga ulanib bo'lmadi: ${(error as Error)?.message ?? error}`,
                [apiKey],
                500,
              ),
      };
    }

    // Sir yozilmaydi: faqat natija va sinov xosti.
    await this.activityLog.log({
      entity_type: 'ExternalIntegration',
      entity_id: integrationId ?? 'draft',
      action: ActivityAction.EXTERNAL_SYNC,
      new_value: {
        dispatch_test: true,
        ok: result.ok,
        http_status: result.http_status,
      },
      metadata: {
        template,
        sandbox_host: (() => {
          try {
            return new URL(sandboxUrl).host;
          } catch {
            return null;
          }
        })(),
        test_order_id: parcel.order_id,
      },
      ...this.auditActor(input.requester),
    });

    return successRes(
      { ...result, template, sandbox: true, request: sentRequest },
      200,
      result.ok
        ? 'sinov posilkasi qabul qilindi'
        : 'sinov posilkasi rad etildi',
    );
  }

  // ==================== 2-xil: navbat tekshiruvi (sweep) ====================

  /**
   * DAVRIY NAVBAT TEKSHIRUVI (`DispatchSweepScheduler`). Hodisa
   * (`integration.dispatch.courier_changed`) yo'qolsa ham posilka
   * kompaniyaga ketsin: har faol (`is_active`), avtomatik jo'natishi yoqiq
   * (`auto_dispatch`) va kuryeri bog'langan ulanish uchun — shu kuryerga
   * biriktirilgan, hali «yo'lda» (kompaniya qabul qilmagan), `lookbackHours`
   * ichida biriktirilgan (ulanish yaratilgandan va kuryer bog'langandan —
   * `courier_linked_at` — keyin) buyurtmalardan
   * `provider_shipments` da UMUMAN qatori yo'qlari navbatga qo'yiladi
   * (`enqueueAutoDispatch`, sabab `sweep`). Qatori borlari (yuborilgan,
   * xato, o'tkazib yuborilgan, boshqa ulanishniki) TEGILMAYDI — ular hodisa
   * yo'lida allaqachon ko'rilgan. Ulanish bo'yicha ≤ `limit`.
   */
  async sweepCarrierDispatch(
    opts: { lookbackHours?: number; limit?: number } = {},
  ): Promise<{
    integrations: number;
    checked: number;
    queued: number;
    failed: number;
  }> {
    const lookbackHours = Math.min(
      Math.max(Math.trunc(Number(opts.lookbackHours)) || 72, 1),
      720,
    );
    const limit = Math.min(
      Math.max(Math.trunc(Number(opts.limit)) || 200, 1),
      500,
    );
    const out = { integrations: 0, checked: 0, queued: 0, failed: 0 };
    const links = await this.linkedCarrierIntegrations();
    for (const integration of links.values()) {
      if (!integration.is_active) continue;
      if (!autoDispatchEnabled(integration.dispatch_config)) continue;
      const courierId = idText(integration.courier_user_id);
      if (!courierId) continue;
      // Kuryer bog'langan payt (migratsiya 271): mavjud HQ kuryeri keyinroq
      // bog'lansa, uning qo'lida ilgaridan turgan posilkalar kompaniyaga
      // ketmasin. Vaqt yo'q — tekshiruv o'tkazib yuboriladi (xavfsiz tomon).
      const linkedAt = integration.courier_linked_at
        ? new Date(integration.courier_linked_at).getTime()
        : NaN;
      if (!Number.isFinite(linkedAt)) continue;
      out.integrations += 1;
      const lookbackStart = Date.now() - lookbackHours * 60 * 60 * 1000;
      const createdAt = new Date(
        (integration as { createdAt?: Date | string }).createdAt ?? 0,
      ).getTime();
      const since = new Date(
        Math.max(
          lookbackStart,
          Number.isFinite(createdAt) ? createdAt : 0,
          linkedAt,
        ),
      );
      const res = await this.rmqRequest<{ data?: { ids?: unknown } }>(
        this.orderClient,
        { cmd: 'order.courier.assigned_open_ids' },
        {
          courier_id: courierId,
          assigned_since: since.toISOString(),
          limit,
        },
        8000,
      );
      if (!Array.isArray(res?.data?.ids)) {
        out.failed += 1;
        continue;
      }
      const ids = (res.data.ids as unknown[])
        .map((id) => idText(id))
        .filter((id): id is string => Boolean(id));
      out.checked += ids.length;
      if (!ids.length) continue;
      const existing = await this.shipmentRepo.find({
        where: { order_id: In(ids) },
        select: { id: true, order_id: true },
      });
      const known = new Set(existing.map((row) => idText(row.order_id)));
      for (const orderId of ids.filter((id) => !known.has(id))) {
        try {
          const state = await this.enqueueAutoDispatch(
            integration,
            orderId,
            'sweep',
          );
          if (state === 'queued') out.queued += 1;
        } catch (error) {
          out.failed += 1;
          this.logger.warn(
            `dispatch sweep: order ${orderId} → ${integration.slug} navbatga qo'yilmadi: ${(error as Error)?.message ?? error}`,
          );
        }
      }
    }
    if (out.queued > 0) {
      this.logger.warn(
        `dispatch sweep: ${out.queued} ta posilka navbatga qo'yildi (hodisa yo'qolgan)`,
      );
      await this.activityLog.log({
        entity_type: 'ProviderShipment',
        entity_id: 'sweep',
        action: ActivityAction.EXTERNAL_SYNC,
        new_value: { queued: out.queued },
        metadata: { ...out, lookback_hours: lookbackHours },
      });
      this.kickDispatchQueue();
    }
    return out;
  }

  // ==================== Provider COD reconciliation ====================

  /**
   * Record (idempotently) the COD a provider owes Elchi after delivering an
   * order. Called best-effort from the webhook 'sell' path. No-ops on amount
   * <= 0 or when an active receivable already exists for the (integration,
   * order) pair. A previously CANCELLED receivable is revived to PENDING.
   */
  async recordProviderReceivable(input: {
    integration_id: string;
    order_id: string;
    provider_slug?: string | null;
    external_ref?: string | null;
    amount: number;
    /**
     * 2-xil: kompaniya haqi (shu posilka uchun). Berilmasa 0 — eski ma'no.
     * COD dan oshmaydi: kompaniya o'z haqini yig'ilgan naqddan ushlaydi.
     */
    fee?: number | null;
    fee_source?: string | null;
  }): Promise<ProviderReceivable | null> {
    const amount = Number(input.amount ?? 0);
    if (!input.integration_id || !input.order_id || !(amount > 0)) {
      return null;
    }
    const rawFee = Number(input.fee ?? 0);
    const fee =
      Number.isFinite(rawFee) && rawFee > 0 ? Math.min(rawFee, amount) : 0;
    if (Number.isFinite(rawFee) && rawFee > amount) {
      this.logger.warn(
        `provider fee ${rawFee} > COD ${amount} (order ${input.order_id}) — qarzda COD gacha kesildi, farq qo'lda hisoblanadi`,
      );
    }

    const existing = await this.receivableRepo.findOne({
      where: {
        integration_id: String(input.integration_id),
        order_id: String(input.order_id),
        isDeleted: false,
      },
    });

    let saved: ProviderReceivable;
    if (existing) {
      // Already settled → leave it. Pending → keep amount in sync. Cancelled →
      // the delivery happened again, revive it.
      if (existing.status === ReceivableStatus.SETTLED) {
        return existing;
      }
      existing.status = ReceivableStatus.PENDING;
      existing.amount = amount.toFixed(2);
      if (input.fee !== undefined) {
        existing.fee = fee.toFixed(2);
        existing.fee_source = input.fee_source ?? null;
      }
      existing.provider_slug = input.provider_slug ?? existing.provider_slug;
      existing.external_ref = input.external_ref ?? existing.external_ref;
      existing.remittance_id = null;
      existing.settled_at = null;
      saved = await this.receivableRepo.save(existing);
    } else {
      const created = this.receivableRepo.create({
        integration_id: String(input.integration_id),
        order_id: String(input.order_id),
        provider_slug: input.provider_slug ?? null,
        external_ref: input.external_ref ?? null,
        amount: amount.toFixed(2),
        fee: fee.toFixed(2),
        fee_source: input.fee_source ?? null,
        status: ReceivableStatus.PENDING,
      });
      saved = await this.receivableRepo.save(created);
    }

    await this.activityLog.log({
      entity_type: 'ProviderReceivable',
      entity_id: String(saved.id ?? input.order_id),
      action: ActivityAction.PAYMENT,
      new_value: {
        amount: saved.amount,
        fee: saved.fee ?? '0.00',
        status: saved.status,
      },
      metadata: {
        integration_id: String(input.integration_id),
        order_id: String(input.order_id),
        amount,
        fee,
        fee_source: input.fee_source ?? null,
      },
    });

    return saved;
  }

  /**
   * Cancel a still-pending receivable — the delivery was reversed (cancel /
   * return), so the provider no longer owes for it. Settled rows are untouched
   * (the money already came in; a reversal there is a finance correction).
   */
  async cancelProviderReceivable(
    integration_id: string,
    order_id: string,
  ): Promise<void> {
    const row = await this.receivableRepo.findOne({
      where: {
        integration_id: String(integration_id),
        order_id: String(order_id),
        status: ReceivableStatus.PENDING,
        isDeleted: false,
      },
    });
    /**
     * Q-B ko'rib chiqish (4): o'qib-keyin-saqlash emas — shartli UPDATE.
     * Remittance shu orada qarzni SETTLED qilgan bo'lsa (sotuv bekor, kargo
     * esa pulni topshirgan) uni CANCELLED ustidan yozib yubormaydi va
     * adminga aytadi.
     */
    const moved = row
      ? await this.receivableRepo.update(
          { id: row.id, status: ReceivableStatus.PENDING },
          { status: ReceivableStatus.CANCELLED },
        )
      : null;
    if (!row || !moved?.affected) {
      // O'qish xatosi bu yerda «topshirgan» deb olinmaydi (soxta ogohlantirish).
      const settled = await this.receivableRepo
        .findOne({
          where: {
            integration_id: String(integration_id),
            order_id: String(order_id),
            status: ReceivableStatus.SETTLED,
            isDeleted: false,
          },
        })
        .catch(() => null);
      if (settled) {
        this.logger.warn(
          `provider receivable for order ${order_id} SETTLED — sotuv bekor ` +
            "bo'ldi, lekin kargo pulni topshirgan; qarz bekor qilinmadi.",
        );
        await this.sendAdminNotification(
          `Kargo qarzi: sotuv bekor bo'ldi, lekin kargo pulni topshirgan\n` +
            `buyurtma: ${String(order_id)}\n` +
            `Kargo bu posilka pulini Elchi'ga bergan — hisob-kitobni qo'lda tuzating.`,
        );
      }
      return;
    }

    await this.activityLog.log({
      entity_type: 'ProviderReceivable',
      entity_id: String(row.id ?? order_id),
      action: ActivityAction.STATUS_CHANGE,
      old_value: { status: ReceivableStatus.PENDING },
      new_value: { status: ReceivableStatus.CANCELLED },
      metadata: {
        integration_id: String(integration_id),
        order_id: String(order_id),
      },
    });
  }

  /**
   * Q-B — shu buyurtma bo'yicha kargo qarzi allaqachon SETTLED (kargo pulni
   * Elchi'ga topshirgan). O'qish xatosi — «topshirgan» deb olinadi: sotuv
   * avtomatik bekor qilinmaydi (xavfsiz tomon), superadmin ko'radi.
   */
  private async isProviderReceivableSettled(
    integration_id: string,
    order_id: string,
  ): Promise<boolean> {
    try {
      const row = await this.receivableRepo.findOne({
        where: {
          integration_id: String(integration_id),
          order_id: String(order_id),
          status: ReceivableStatus.SETTLED,
          isDeleted: false,
        },
      });
      return Boolean(row);
    } catch (err) {
      this.logger.warn(
        `provider receivable read failed for order ${order_id}: ` +
          `${(err as Error).message} — settled deb olinadi`,
      );
      return true;
    }
  }

  async listReceivables(query: {
    integration_id?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? query.limit : 20;
    const where: Record<string, unknown> = { isDeleted: false };
    if (query.integration_id) {
      where.integration_id = String(query.integration_id);
    }
    if (query.status) {
      where.status = query.status as ReceivableStatus;
    }

    const [rows, total] = await this.receivableRepo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    // 2-xil: «bizga berishi kerak» = COD − kompaniya haqi (eski qatorlarda haq 0).
    const items = rows.map((row) => ({
      ...row,
      net_amount: IntegrationServiceService.fromTiyin(
        IntegrationServiceService.receivableNetTiyin(row),
      ),
    }));

    return successRes(
      {
        items,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      200,
      'Provider receivables',
    );
  }

  /** Outstanding (pending) COD total a provider still owes. */
  /**
   * Map a provider's raw status string to our internal handling using the
   * integration's inbound_status_mapping. Case-insensitive on the provider
   * code. Returns null when the provider status isn't mapped (caller decides
   * whether that's an intermediate status to ignore or a config gap to log).
   */
  mapProviderStatus(
    integration: Pick<ExternalIntegration, 'inbound_status_mapping'>,
    providerStatus: string,
  ): { status?: string; action?: string } | null {
    const mapping = integration.inbound_status_mapping ?? {};
    if (!providerStatus) return null;

    // Exact match first, then case-insensitive.
    if (mapping[providerStatus]) return mapping[providerStatus];
    const upper = providerStatus.toUpperCase();
    for (const [key, value] of Object.entries(mapping)) {
      if (key.toUpperCase() === upper) return value;
    }
    return null;
  }

  /**
   * Outbound: create a shipment for an order at the provider.
   *
   * Provider-agnostic — the request is built from the integration's
   * dispatch_config templates interpolated with `context` (flat order fields
   * the caller supplies; integration-service never imports the order schema).
   * On success we record external_ref + tracking on the shipment; on failure
   * we stamp last_error and bump send_attempts so a retry/redispatch is
   * visible. Idempotent at the provider via an Idempotency-Key header the
   * caller can template in.
   */
  /**
   * JO'NATMALAR RO'YXATI — tashuvchiga berilgan posilkalar.
   *
   * NEGA KERAK BO'LDI. `provider_shipments` jadvalida boy ma'lumot bor
   * (tashqi raqam, kuzatuv kodi, ikki tomonning statusi, urinishlar soni,
   * oxirgi xato), lekin uni KO'RISH yo'li yo'q edi: faqat bitta buyurtma
   * bo'yicha olish mumkin (`GET shipments/:order_id`). Ya'ni "qaysi posilka
   * yetmadi?" degan savolga javob topish uchun buyurtmalarni bittalab
   * ochib chiqish kerak edi.
   *
   * `status` — `internal_status` bo'yicha filtr. Ataylab ichki status:
   * tashuvchining o'z statusi har provayderda boshqacha nomlanadi va
   * ro'yxatni filtrlash uchun yaroqsiz.
   */
  async listProviderShipments(query: {
    integration_id?: string;
    status?: string;
    /** `true` — faqat xato bilan yiqilganlar (qayta jo'natish kerak). */
    failed_only?: boolean;
    /** Pill filtri (tokhPLMP). `failed_only` = `filter: 'failed'`. */
    filter?: string;
    page?: number;
    limit?: number;
  }) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit =
      query.limit && query.limit > 0 ? Math.min(query.limit, 100) : 20;
    const filter: ShipmentFilter = query.failed_only
      ? 'failed'
      : SHIPMENT_FILTERS.has(query.filter as ShipmentFilter)
        ? (query.filter as ShipmentFilter)
        : 'all';

    // Nomuvofiqlik ulanishning kiruvchi status xaritasiga tayanadi.
    const statusMap = query.integration_id
      ? normalizeInboundStatusMap(
          (
            await this.integrationRepo.findOne({
              where: { id: String(query.integration_id) },
              select: { id: true, inbound_status_mapping: true },
            })
          )?.inbound_status_mapping,
        )
      : {};
    const hasStatusMap = Object.keys(statusMap).length > 0;

    const base = () => {
      const qb = this.shipmentRepo
        .createQueryBuilder('s')
        .where('s.isDeleted = :d', { d: false });
      if (query.integration_id) {
        qb.andWhere('s.integration_id = :iid', {
          iid: String(query.integration_id),
        });
      }
      if (query.status) {
        qb.andWhere('s.internal_status = :st', { st: String(query.status) });
      }
      return qb.setParameters({
        delivered: [...SHIPMENT_DELIVERED_STATUSES],
        status_map: JSON.stringify(statusMap),
      });
    };

    const qb = base();
    if (filter === 'mismatch' && !hasStatusMap) {
      // Xarita yo'q — nomuvofiqlikni aniqlab bo'lmaydi (hammasi emas, hech biri).
      qb.andWhere('1 = 0');
    } else if (filter !== 'all') {
      qb.andWhere(SHIPMENT_FILTER_SQL[filter]);
    }

    /**
     * Pill sanoqlari BITTA agregat so'rovda (N ta COUNT emas). Status
     * xaritasi bo'sh bo'lsa `mismatch: null` — UI pillni umuman ko'rsatmaydi.
     */
    const countsRaw = await base()
      .select('COUNT(*)', 'all')
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_FILTER_SQL.not_sent})`,
        'not_sent',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_FILTER_SQL.failed})`,
        'failed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_FILTER_SQL.delivered})`,
        'delivered',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${SHIPMENT_FILTER_SQL.mismatch})`,
        'mismatch',
      )
      .getRawOne<Record<string, string | number | null>>();

    const [items, total] = await qb
      .orderBy('s.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const count = (key: string) => Number(countsRaw?.[key] ?? 0);
    return successRes(
      {
        items,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
        counts: {
          all: count('all'),
          not_sent: count('not_sent'),
          failed: count('failed'),
          delivered: count('delivered'),
          mismatch: hasStatusMap ? count('mismatch') : null,
        },
      },
      200,
      'Provider shipments',
    );
  }

  /**
   * HAMKORDAN KELGAN POSILKALAR — `partner_shipment_refs`.
   *
   * ⚠️ Bu jadval ATAYLAB yupqa: unda faqat bog'lanish bor (hamkor id,
   * ularning buyurtma raqami, bizning buyurtma id'si). Status va summa
   * buyurtmaning o'zida — boshqa sxemada. Ularni bu yerda qo'shish
   * cross-schema so'rov yoki har qator uchun alohida RMQ chaqiruvi talab
   * qilardi (N+1). Shu bois ro'yxat bog'lanishni beradi, UI esa har qatordan
   * buyurtma sahifasiga havola qiladi.
   */
  async listPartnerShipments(query: {
    partner_id?: string;
    page?: number;
    limit?: number;
  }) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit =
      query.limit && query.limit > 0 ? Math.min(query.limit, 100) : 20;

    const where: Record<string, unknown> = { isDeleted: false };
    if (query.partner_id) {
      where.partner_id = String(query.partner_id);
    }

    const [items, total] = await this.partnerShipmentRefRepo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    return successRes(
      {
        items,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      200,
      'Partner shipments',
    );
  }

  /**
   * Barcha kargolarning umumiy qarzi (audit M5). Kompaniya holati formulasiga
   * kiradi: kargo sotuvida marketga qarz darhol yoziladi, uning qarama-qarshi
   * tomoni esa aynan shu qarz — u hisobga olinmasa balans o'sha summaga
   * manfiyga og'ib turadi.
   */
  async getProviderOutstandingTotal() {
    const raw = await this.receivableRepo
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.amount), 0)', 'sum')
      .addSelect('COALESCE(SUM(r.fee), 0)', 'fee')
      .addSelect('COUNT(r.id)', 'count')
      .where('r.is_deleted = false')
      .andWhere('r.status = :status', { status: ReceivableStatus.PENDING })
      .getRawOne<{ sum: string; fee?: string; count: string }>();

    // `outstanding_amount` — avvalgidek YALPI (finance balans formulasi uni
    // daftardagi `provider_held` bilan solishtiradi). Kompaniya haqi alohida.
    const feeAmount = Number(raw?.fee ?? 0);
    return successRes(
      {
        outstanding_amount: Number(raw?.sum ?? 0),
        outstanding_count: Number(raw?.count ?? 0),
        fee_amount: feeAmount,
        net_outstanding_amount: Number(raw?.sum ?? 0) - feeAmount,
      },
      200,
      'Provider outstanding total',
    );
  }

  async getProviderBalance(integration_id: string) {
    if (!integration_id) {
      this.badRequest('integration_id is required');
    }
    const raw = await this.receivableRepo
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.amount), 0)', 'sum')
      .addSelect('COALESCE(SUM(r.fee), 0)', 'fee')
      .addSelect('COUNT(r.id)', 'count')
      .where('r.integration_id = :id', { id: String(integration_id) })
      .andWhere('r.is_deleted = false')
      .andWhere('r.status = :status', { status: ReceivableStatus.PENDING })
      .getRawOne<{ sum: string; fee?: string; count: string }>();

    /**
     * utIffRFx 4-band — hamkor avansi (avvalgi to'lovlarning qarzga
     * sig'magan qoldig'i) va uni hisobga olgan holda TO'LANISHI KERAK summa:
     * `payable_amount = max(0, outstanding − advance)`. Shu summa kelsa
     * barcha PENDING qatorlar yopiladi; undan ortig'i yangi avans bo'ladi.
     */
    /**
     * 2-xil (migratsiya 268) — KOMPANIYA HAQI. `outstanding_amount` avvalgidek
     * kompaniya mijozlardan yig'gan naqd (COD, yalpi); `fee_amount` — shu
     * posilkalar uchun ularning haqi; «ular bizga qarzdor» =
     * `net_outstanding_amount = outstanding − fee`. To'lanishi kerak summa
     * endi NETTO dan hisoblanadi. Eski qatorlarda haq 0 — natija o'zgarmaydi.
     */
    const grossTiyin = IntegrationServiceService.toTiyin(raw?.sum ?? 0);
    const feeTiyin = IntegrationServiceService.toTiyin(raw?.fee ?? 0);
    const outstandingTiyin = grossTiyin - feeTiyin;
    const advanceTiyin = Math.max(
      0,
      await this.computeRemittanceAdvance(
        this.remittanceRepo,
        String(integration_id),
      ),
    );

    return successRes(
      {
        integration_id: String(integration_id),
        outstanding_amount: Number(raw?.sum ?? 0),
        outstanding_count: Number(raw?.count ?? 0),
        fee_amount: IntegrationServiceService.fromTiyin(feeTiyin),
        net_outstanding_amount:
          IntegrationServiceService.fromTiyin(outstandingTiyin),
        advance_balance: IntegrationServiceService.fromTiyin(advanceTiyin),
        payable_amount: IntegrationServiceService.fromTiyin(
          Math.max(0, outstandingTiyin - advanceTiyin),
        ),
      },
      200,
      'Provider outstanding balance',
    );
  }

  /**
   * Record a remittance from a provider and settle pending receivables against
   * it. If `order_ids` is given only those are settled; otherwise pending
   * receivables are settled oldest-first up to `amount`. (N3yNa6rO) Summa
   * MAIN kassaga avtomatik kirim qilinadi (idempotent `dedup_epoch`), natija
   * javobda `cashbox_posted`. Ayni `idempotency_key` bilan takror so'rov
   * birinchi to'lovni qaytaradi: pul ikkinchi marta yozilmaydi.
   */
  async createRemittance(input: {
    integration_id: string;
    amount: number;
    reference?: string | null;
    note?: string | null;
    order_ids?: string[];
    created_by?: string | null;
    idempotency_key?: string | null;
  }) {
    const integrationId = String(input.integration_id ?? '').trim();
    const amount = Number(input.amount ?? 0);
    if (!integrationId) {
      this.badRequest('integration_id is required');
    }
    if (!(amount > 0)) {
      this.badRequest('amount must be greater than 0');
    }

    const integration = await this.integrationRepo.findOne({
      where: { id: integrationId, isDeleted: false },
    });
    if (!integration) {
      this.notFound('Integration not found');
    }

    const idempotencyKey = String(input.idempotency_key ?? '').trim() || null;
    const settledOrderIds: string[] = [];
    const result = await this.receivableRepo.manager.transaction(
      async (manager) => {
        const receivableRepo = manager.getRepository(ProviderReceivable);
        const remittanceRepo = manager.getRepository(ProviderRemittance);

        // utIffRFx 4-band — shu hamkorning to'lov/bekor qilish oqimlari bitta
        // navbatda: avans ikki parallel to'lovda IKKI MARTA ishlatilmasin va
        // bitta qarz qatori ikki to'lov bilan yopilmasin.
        await this.lockRemittanceFlow(manager, integrationId);

        // N3yNa6rO: qulf ostida tekshiriladi — parallel takror ham shu yerda
        // birinchisining natijasini ko'radi.
        if (idempotencyKey) {
          const replayed = await remittanceRepo.findOne({
            where: {
              integration_id: integrationId,
              idempotency_key: idempotencyKey,
            },
          });
          if (replayed) return { replayed } as const;
        }

        const advanceBefore = Math.max(
          0,
          await this.computeRemittanceAdvance(remittanceRepo, integrationId),
        );

        const orderIds = (input.order_ids ?? [])
          .map((x) => String(x))
          .filter(Boolean);

        const where: Record<string, unknown> = {
          integration_id: integrationId,
          status: ReceivableStatus.PENDING,
          isDeleted: false,
        };
        if (orderIds.length) {
          where.order_id = In(orderIds);
        }

        const pending = await receivableRepo.find({
          where,
          order: { createdAt: 'ASC' },
        });

        const remittance = await remittanceRepo.save(
          remittanceRepo.create({
            integration_id: integrationId,
            amount: amount.toFixed(2),
            reference: input.reference ?? null,
            note: input.note ?? null,
            created_by: input.created_by ?? null,
            idempotency_key: idempotencyKey,
            settled_count: 0,
          }),
        );

        /**
         * utIffRFx 4-band — qarz yopishga ishlatiladigan summa = shu to'lov +
         * hamkorning AVVALGI to'lovlardan qolgan avansi. Hisob tiyinda (butun
         * son): suzuvchi nuqta FIFO chegarasini siljitmasin.
         */
        const amountTiyin = IntegrationServiceService.toTiyin(amount);
        let remaining = amountTiyin + advanceBefore;
        let settledCount = 0;
        let settledTiyin = 0;
        const now = new Date();

        for (const row of pending) {
          // 2-xil: qator NETTO (COD − kompaniya haqi) bilan yopiladi — kompaniya
          // haqini o'zida qoldirib topshiradi. Eski qatorlarda haq 0.
          const rowTiyin = IntegrationServiceService.receivableNetTiyin(row);
          // When settling by explicit ids, settle each in full. Otherwise stop
          // once the remitted amount (+ avans) is exhausted (FIFO, full rows
          // only).
          if (!orderIds.length && rowTiyin > remaining) {
            break;
          }
          row.status = ReceivableStatus.SETTLED;
          row.remittance_id = remittance.id;
          row.settled_at = now;
          await receivableRepo.save(row);
          settledOrderIds.push(String(row.order_id));
          remaining -= rowTiyin;
          settledTiyin += rowTiyin;
          settledCount += 1;
        }

        /**
         * utIffRFx — qoldiq endi TARIXDA ham qoladi (migratsiya 080):
         * ilgari faqat javobda qaytardi va yo'qolardi.
         *
         * 4-band (migratsiya 104): avval shu to'lovning o'z puli ishlatiladi,
         * yetmagan qismi avansdan (`advance_applied`, avansdan oshmaydi).
         *   unapplied = amount + advance_applied − settled
         * Musbat qoldiq — hamkorning YANGI avansi (keyingi to'lovda qo'llanadi);
         * manfiy — aniq buyurtmalar ro'yxati to'lov + avansdan ko'p yopdi
         * (ogohlantirish; avansni manfiyga tushirmaydi).
         */
        const advanceApplied = Math.min(
          advanceBefore,
          Math.max(0, settledTiyin - amountTiyin),
        );
        const unappliedTiyin = amountTiyin + advanceApplied - settledTiyin;
        const advanceAfter =
          advanceBefore - advanceApplied + Math.max(0, unappliedTiyin);
        const fromTiyin = (tiyin: number) =>
          IntegrationServiceService.fromTiyin(tiyin);
        const settledAmount = fromTiyin(settledTiyin);
        const unappliedAmount = fromTiyin(unappliedTiyin);
        remittance.settled_count = settledCount;
        remittance.settled_amount = settledAmount.toFixed(2);
        remittance.unapplied_amount = unappliedAmount.toFixed(2);
        remittance.advance_applied = fromTiyin(advanceApplied).toFixed(2);
        await remittanceRepo.save(remittance);

        return {
          response: successRes(
            {
              remittance_id: remittance.id,
              integration_id: integrationId,
              remitted_amount: amount,
              settled_amount: settledAmount,
              settled_count: settledCount,
              unapplied_amount: unappliedAmount,
              // utIffRFx 4-band — avansdan ishlatilgani va to'lovdan keyingi
              // hamkor avansi (keyingi to'lovda avtomatik qo'llanadi).
              advance_applied: fromTiyin(advanceApplied),
              advance_balance: fromTiyin(advanceAfter),
              ...this.remittanceWarning(unappliedAmount),
            },
            201,
            'Remittance recorded',
          ),
          remittance_id: remittance.id,
          settled_count: settledCount,
          settled_amount: settledAmount,
          unapplied_amount: unappliedAmount,
          advance_applied: fromTiyin(advanceApplied),
          advance_balance: fromTiyin(advanceAfter),
        };
      },
    );

    if (result.replayed) {
      const { replayed } = result;
      return successRes(
        {
          remittance_id: replayed.id,
          integration_id: integrationId,
          remitted_amount: Number(replayed.amount),
          settled_amount: Number(replayed.settled_amount ?? 0),
          settled_count: replayed.settled_count,
          unapplied_amount: Number(replayed.unapplied_amount ?? 0),
          advance_applied: Number(replayed.advance_applied ?? 0),
          // ZE5zqXxu — NULL "yozilmadi" EMAS, "noma'lum": kassa yozuvi
          // tranzaksiyadan KEYIN, shuning uchun birinchi so'rov hali kassaga
          // yozayotgan paytda kelgan takror NULL ni ko'radi (yoki bayroq
          // saqlanmay qolgan). `false` qaytsa ekran «Kassaga yozilmadi —
          // qo'lda kiriting» der edi va pul ikki marta kirim bo'lardi.
          cashbox_posted: replayed.cashbox_posted ?? null,
          idempotent_replay: true,
        },
        200,
        'Remittance already recorded',
      );
    }

    /**
     * ⚠️ HISOB-KITOB ENDI KASSAGA HAM YOZILADI (audit M5).
     *
     * Ilgari bu metodning izohida ochiq yozilgan edi: "Reconciliation only —
     * does not post to a cashbox". Ya'ni kargodan kelgan pul faqat
     * `provider_receivables` jadvalida yopilardi, MAIN kassa esa o'zgarmasdi.
     * Marketga to'lov ham qo'lda, hech qanday bog'lanishsiz qilinardi.
     *
     * Endi: kelgan summa MAIN kassaga kirim bo'lib yoziladi va yopilgan
     * buyurtmalarning settlement qatorlari "HQ'ga yetdi" holatiga o'tadi —
     * shundan keyin marketga to'lov FIFO bilan normal yopiladi.
     *
     * Tranzaksiyadan KEYIN, best-effort: kassa yozuvi `dedup_epoch` bilan
     * idempotent, takroriy urinish pulni ikki marta yozmaydi.
     */
    // N3yNa6rO: natija javobda — operator kassa yozuvi bo'lgan-bo'lmaganini
    // ko'rsin (ilgari xato faqat logga tushardi, ekran esa "kassaga
    // yozilmaydi, qo'lda kiriting" derdi — pul ikki marta kirim bo'lardi).
    let cashboxPosted = false;
    try {
      await rmqSend(
        this.financeClient,
        { cmd: 'finance.cashbox.fill' },
        {
          user_id: String(input.created_by ?? '0'),
          cashbox_type: Cashbox_type.MAIN,
          amount,
          comment:
            input.note ??
            `Kargo (${integration.slug ?? integrationId}) hisob-kitobi`,
          created_by: input.created_by ? String(input.created_by) : null,
          dedup_epoch: `provider-remittance:${String(result.remittance_id)}`,
        },
      );
      cashboxPosted = true;
    } catch (err) {
      this.logger.error(
        `provider remittance cashbox posting FAILED for remittance ` +
          `${String(result.remittance_id)}: ${(err as Error)?.message ?? err}. ` +
          `Pul kelgan, lekin MAIN kassaga yozilmadi — qo'lda tekshirilsin.`,
      );
    }

    // DxdZFdIk — bekor qilishda kassani teskari yozish kerakmi — shu bayroq.
    // Saqlanmasa NULL qoladi: bekor qilishda operator `reverse_cashbox` ni
    // aniq beradi (409) — xavfsiz tomonga.
    try {
      await this.remittanceRepo.update(
        { id: String(result.remittance_id) },
        { cashbox_posted: cashboxPosted },
      );
    } catch (err) {
      this.logger.warn(
        `remittance ${String(result.remittance_id)} cashbox_posted saqlanmadi: ${(err as Error)?.message ?? err}`,
      );
    }

    if (settledOrderIds.length) {
      await rmqSend(
        this.orderClient,
        { cmd: 'order.settlement.provider_settled' },
        {
          order_ids: settledOrderIds,
          requester_id: input.created_by ? String(input.created_by) : 'system',
        },
      ).catch((err) => {
        this.logger.warn(
          `provider settlement advance failed for remittance ` +
            `${String(result.remittance_id)}: ${(err as Error)?.message ?? err}`,
        );
      });
    }

    // Audit AFTER the transaction commits — one row per remittance (batch over
    // many receivables), collection summarised in metadata.
    await this.activityLog.log({
      entity_type: 'ProviderRemittance',
      entity_id: String(result.remittance_id),
      action: ActivityAction.PAYMENT,
      new_value: {
        amount,
        settled_amount: result.settled_amount,
        settled_count: result.settled_count,
        unapplied_amount: result.unapplied_amount,
        advance_applied: result.advance_applied,
        advance_balance: result.advance_balance,
      },
      metadata: {
        integration_id: integrationId,
        order_count: result.settled_count,
        order_ids: settledOrderIds.slice(0, 10),
        created_by: input.created_by ?? null,
        amount,
        cashbox_posted: cashboxPosted,
      },
    });

    const response = result.response as { data?: Record<string, unknown> };
    return {
      ...response,
      data: {
        ...(response?.data ?? {}),
        // true — summa MAIN kassaga kirim bo'lib yozildi (qo'lda takrorlanmasin);
        // false — yozilmadi, qo'lda tekshirish kerak.
        cashbox_posted: cashboxPosted,
      },
    };
  }

  /**
   * utIffRFx — to'lov qarzga AYNAN mos kelmasa javobga `warning`.
   *   • qoldiq > 0 — kargo qarzdan ortiq yubordi yoki FIFO butun qatorga
   *     sig'dira olmadi: kassaga to'liq summa kirdi, qarz daftari esa
   *     kamroq yopildi (qoldiq `unapplied_amount` da saqlanadi);
   *   • qoldiq < 0 — aniq buyurtmalar ro'yxati to'lovdan ko'p qarzni yopdi.
   *
   * 4-band: musbat qoldiq endi yo'qolmaydi — hamkor AVANSI bo'lib qoladi va
   * keyingi to'lovda avtomatik qarzlarga (FIFO) qo'llanadi.
   */
  private remittanceWarning(unappliedAmount: number): { warning?: string } {
    if (unappliedAmount > 0) {
      return {
        warning: `To'lovning ${unappliedAmount} so'mi hech bir qarz qatoriga sig'madi (qarzdan ortiq yoki butun qatorga yetmadi). Kassaga to'liq summa yozildi; qoldiq hamkor AVANSIGA o'tdi va keyingi to'lovda avtomatik qarzlarga qo'llanadi.`,
      };
    }
    if (unappliedAmount < 0) {
      return {
        warning: `Yopilgan qarz qatorlari to'lov (va hamkor avansi) dan ${Math.abs(unappliedAmount)} so'mga ko'p (aniq buyurtmalar ro'yxati). Kassaga faqat to'lov summasi yozildi.`,
      };
    }
    return {};
  }

  /** Qarz qatori NETTO (tiyinda): `amount − fee`, manfiy emas. */
  private static receivableNetTiyin(row: {
    amount?: unknown;
    fee?: unknown;
  }): number {
    return Math.max(
      0,
      IntegrationServiceService.toTiyin(row.amount) -
        IntegrationServiceService.toTiyin(row.fee ?? 0),
    );
  }

  /** utIffRFx 4-band — pul tiyinda (butun son), suzuvchi nuqta xatosiz. */
  private static toTiyin(value: unknown): number {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? Math.round(n * 100) : 0;
  }

  private static fromTiyin(tiyin: number): number {
    return Number((tiyin / 100).toFixed(2));
  }

  /**
   * utIffRFx 4-band — hamkorning remittance oqimlari (yaratish / bekor
   * qilish) uchun tranzaksiya oxirigacha advisory qulf. Avans hisobi va FIFO
   * shu qulf ostida: ikki parallel to'lov bitta avansni yoki bitta qarz
   * qatorini ikki marta ishlata olmaydi. `lock_timeout` — band bo'lsa abadiy
   * kutmasdan aniq xato.
   */
  private async lockRemittanceFlow(
    manager: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
    integrationId: string,
  ): Promise<void> {
    await manager.query(`SET LOCAL lock_timeout = '15s'`);
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))',
      [`provider-remittance:${integrationId}`],
    );
  }

  /**
   * utIffRFx 4-band — hamkorning hozirgi AVANSI (tiyinda):
   *   Σ faol, kuzatiladigan to'lovlar (max(unapplied_amount, 0) − advance_applied)
   * "Kuzatiladigan" — `advance_applied IS NOT NULL` (migratsiya 104 dan
   * keyingi yozuv). Eski yozuvlar avansga kirmaydi (migratsiya 104 izohi).
   * Bekor qilingan to'lov avansga ham, ishlatilgan avansga ham kirmaydi —
   * shu bois bekor qilish avansni avtomatik qaytaradi.
   */
  private async computeRemittanceAdvance(
    remittanceRepo: Repository<ProviderRemittance>,
    integrationId: string,
  ): Promise<number> {
    const raw = await remittanceRepo
      .createQueryBuilder('r')
      .select(
        'COALESCE(SUM(GREATEST(COALESCE(r.unapplied_amount, 0), 0) - r.advance_applied), 0)',
        'advance',
      )
      .where('r.integration_id = :id', { id: String(integrationId) })
      .andWhere('r.is_deleted = false')
      .andWhere('r.status = :status', { status: RemittanceStatus.ACTIVE })
      .andWhere('r.advance_applied IS NOT NULL')
      .getRawOne<{ advance: string | number | null }>();
    return IntegrationServiceService.toTiyin(raw?.advance ?? 0);
  }

  /**
   * utIffRFx 4-band — to'lov hamkor avansiga qo'shgan sof hissa (tiyinda):
   * max(unapplied, 0) − advance_applied. Eski yozuv (NULL) — 0.
   */
  private static remittanceAdvanceContribution(
    row: ProviderRemittance,
  ): number {
    if (row.advance_applied === null || row.advance_applied === undefined) {
      return 0;
    }
    return (
      Math.max(0, IntegrationServiceService.toTiyin(row.unapplied_amount)) -
      IntegrationServiceService.toTiyin(row.advance_applied)
    );
  }

  /**
   * DxdZFdIk — kargo to'lovlari RO'YXATI (ilgari yozuv WRITE-ONLY edi:
   * `reference`/`note` faqat bazada yotardi, nizoda dalilni chiqarib
   * bo'lmasdi). Sana — Toshkent kuni (`YYYY-MM-DD`), yangisi birinchi.
   */
  async listRemittances(query: {
    integration_id: string;
    status?: string;
    from_date?: string;
    to_date?: string;
    page?: number;
    limit?: number;
  }) {
    const integrationId = String(query?.integration_id ?? '').trim();
    if (!/^\d+$/.test(integrationId)) {
      this.badRequest('integration_id is required');
    }
    const page = Number(query.page) > 0 ? Math.floor(Number(query.page)) : 1;
    const limit =
      Number(query.limit) > 0
        ? Math.min(Math.floor(Number(query.limit)), 100)
        : 20;
    if (
      query.status &&
      !(Object.values(RemittanceStatus) as string[]).includes(query.status)
    ) {
      this.badRequest(`status noto'g'ri: ${String(query.status)}`);
    }
    const { start, end } = tashkentDayRange(query.from_date, query.to_date);
    if (
      (start && Number.isNaN(start.getTime())) ||
      (end && Number.isNaN(end.getTime()))
    ) {
      this.badRequest("from_date / to_date noto'g'ri (YYYY-MM-DD)");
    }

    const where: Record<string, unknown> = {
      integration_id: integrationId,
      isDeleted: false,
    };
    if (query.status) {
      where.status = query.status;
    }
    if (start && end) {
      where.createdAt = Between(start, end);
    } else if (start) {
      where.createdAt = MoreThanOrEqual(start);
    } else if (end) {
      where.createdAt = LessThanOrEqual(end);
    }

    const [rows, total] = await this.remittanceRepo.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    const num = (value: unknown) =>
      value === null || value === undefined ? null : Number(value);
    const items = rows.map((row) => ({
      id: row.id,
      integration_id: row.integration_id,
      created_at: row.createdAt,
      amount: Number(row.amount),
      settled_count: Number(row.settled_count ?? 0),
      settled_amount: num(row.settled_amount),
      unapplied_amount: num(row.unapplied_amount),
      // utIffRFx 4-band — avvalgi avansdan ishlatilgani (null — eski yozuv).
      advance_applied: num(row.advance_applied),
      reference: row.reference ?? null,
      note: row.note ?? null,
      created_by: row.created_by ?? null,
      status: row.status ?? RemittanceStatus.ACTIVE,
      cashbox_posted: row.cashbox_posted ?? null,
      cancelled_at: row.cancelled_at ?? null,
      cancelled_by: row.cancelled_by ?? null,
      cancel_reason: row.cancel_reason ?? null,
    }));

    return successRes(
      {
        items,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      200,
      'Provider remittances',
    );
  }

  /**
   * DxdZFdIk — kargo to'lovini BEKOR QILISH (to'liq DELETE emas).
   *
   * Yozuv o'zgarmas qoladi: `status = cancelled` + kim/qachon/sabab. Shu
   * to'lov yopgan qarz qatorlari PENDING ga qaytadi ("kargo bizga qarz"
   * shuncha ORTADI) va MAIN kassadan TESKARI chiqim yoziladi (to'lov kassaga
   * kirim bo'lgan bo'lsa).
   *
   * Tartib (R6, 2026-10-15 — teskari chiqim QULF ICHIDA):
   *   1. qulfsiz oldindan tekshiruv (bor, shu kargoniki, bekor qilinmagan,
   *      kassa bayrog'i ma'lum, avans yetadi) — tez 404/409, tranzaksiya
   *      ochilmaydi;
   *   2. tranzaksiya: hamkor advisory qulfi (`createRemittance` bilan bitta
   *      navbat) + yozuv FOR UPDATE; hammasi QAYTA tekshiriladi;
   *   3. o'sha tranzaksiya ichida kassa teskari chiqimi — idempotent token
   *      `provider-remittance-cancel:<id>` (finance kassa qatori qulfi
   *      ostida dedup qiladi). Mablag' yetmasa yoki finance xato bersa —
   *      ROLLBACK, HECH NARSA o'zgarmaydi;
   *   4. qarz qatorlari PENDING, yozuv CANCELLED, COMMIT;
   *   5. order-service: kargo buyurtmalarining "HQ'ga yetdi" holati qaytariladi
   *      (best-effort; marketga to'lab bo'lingan qatorlar o'zgarmaydi).
   *
   * Nega qulf ichida (ilgari pul tranzaksiyadan OLDIN, qulfsiz edi):
   * utIffRFx avansi bilan bekor qilish shartga bog'liq — to'lov avansi
   * keyingi to'lovda ishlatilgan bo'lsa bekor qilib bo'lmaydi. Pul qulfdan
   * tashqarida yechilsa, tekshiruv bilan pul harakati orasida parallel
   * `createRemittance` avansni ishlatib qo'yishi mumkin edi: kassa teskari
   * yozilgan, to'lov esa bekor qilinmagan holat. Qulf ichida bu oyna yo'q;
   * parallel ikkinchi bosish finance'ga umuman bormaydi. Narxi — tranzaksiya
   * RMQ javobini (≤ RMQ timeout) kutadi, faqat SHU hamkor uchun.
   * Qolgan yagona oyna: chiqim yozildi, COMMIT yiqildi — qayta bosish xavfsiz
   * (token bir xil, finance takrorlamaydi), xato logga yoziladi.
   *
   * Migratsiyadan oldingi yozuvda (`cashbox_posted = NULL`) kassa yozilgan-
   * yozilmagani noma'lum — operator `reverse_cashbox` ni ANIQ beradi, aks
   * holda 409.
   */
  async cancelRemittance(input: {
    integration_id: string;
    remittance_id: string;
    reason?: string | null;
    reverse_cashbox?: boolean | null;
    cancelled_by?: string | null;
  }) {
    const integrationId = String(input?.integration_id ?? '').trim();
    const remittanceId = String(input?.remittance_id ?? '').trim();
    if (!/^\d+$/.test(integrationId) || !/^\d+$/.test(remittanceId)) {
      this.badRequest("integration_id va remittance_id raqam bo'lishi shart");
    }
    const cancelledBy =
      input.cancelled_by && /^\d+$/.test(String(input.cancelled_by))
        ? String(input.cancelled_by)
        : null;

    const existing = await this.remittanceRepo.findOne({
      where: {
        id: remittanceId,
        integration_id: integrationId,
        isDeleted: false,
      },
    });
    if (!existing) {
      this.notFound('Remittance not found');
    }
    if (existing.status === RemittanceStatus.CANCELLED) {
      return successRes(
        { ...this.mapCancelledRemittance(existing), idempotent: true },
        200,
        "To'lov allaqachon bekor qilingan",
      );
    }
    // Qulfsiz oldindan tekshiruv — tez javob; tranzaksiyada qayta tekshiriladi.
    this.resolveCancelReverseCashbox(existing, input.reverse_cashbox);
    await this.assertAdvanceNotConsumed(
      this.remittanceRepo,
      existing,
      integrationId,
    );

    const reopenedOrderIds: string[] = [];
    let cashboxReversed = false;
    let spendPosted = false;
    let outcome: {
      remittance: ProviderRemittance;
      alreadyCancelled: boolean;
    };
    try {
      outcome = await this.receivableRepo.manager.transaction(
        async (manager) => {
          const remittanceRepo = manager.getRepository(ProviderRemittance);
          const receivableRepo = manager.getRepository(ProviderReceivable);
          await this.lockRemittanceFlow(manager, integrationId);
          const locked = await remittanceRepo.findOne({
            where: {
              id: remittanceId,
              integration_id: integrationId,
              isDeleted: false,
            },
            lock: { mode: 'pessimistic_write' },
          });
          if (!locked) {
            this.notFound('Remittance not found');
          }
          if (locked.status === RemittanceStatus.CANCELLED) {
            return { remittance: locked, alreadyCancelled: true };
          }
          const reverseCashbox = this.resolveCancelReverseCashbox(
            locked,
            input.reverse_cashbox,
          );
          await this.assertAdvanceNotConsumed(
            remittanceRepo,
            locked,
            integrationId,
          );

          const amount = Number(locked.amount);
          cashboxReversed = reverseCashbox && amount > 0;
          if (cashboxReversed) {
            await this.postRemittanceCancelSpend({
              remittanceId,
              amount,
              cancelledBy,
              reason: input.reason ?? null,
            });
            spendPosted = true;
          }

          const settled = await receivableRepo.find({
            where: {
              remittance_id: remittanceId,
              status: ReceivableStatus.SETTLED,
              isDeleted: false,
            },
          });
          for (const row of settled) {
            row.status = ReceivableStatus.PENDING;
            row.remittance_id = null;
            row.settled_at = null;
            await receivableRepo.save(row);
            reopenedOrderIds.push(String(row.order_id));
          }

          locked.status = RemittanceStatus.CANCELLED;
          locked.cancelled_at = new Date();
          locked.cancelled_by = cancelledBy;
          locked.cancel_reason = input.reason ? String(input.reason) : null;
          const saved = await remittanceRepo.save(locked);
          return { remittance: saved, alreadyCancelled: false };
        },
      );
    } catch (err) {
      if (spendPosted) {
        this.logger.error(
          `remittance ${remittanceId}: kassadan teskari chiqim YOZILDI, lekin bekor qilish tranzaksiyasi yiqildi — qayta bosing (chiqim takrorlanmaydi): ${(err as Error)?.message ?? err}`,
        );
      }
      throw err;
    }

    if (outcome.alreadyCancelled) {
      return successRes(
        {
          ...this.mapCancelledRemittance(outcome.remittance),
          idempotent: true,
        },
        200,
        "To'lov allaqachon bekor qilingan",
      );
    }

    const amount = Number(outcome.remittance.amount);
    let settlementReverted = reopenedOrderIds.length === 0;
    if (reopenedOrderIds.length) {
      try {
        await rmqSend(
          this.orderClient,
          { cmd: 'order.settlement.provider_unsettled' },
          {
            order_ids: reopenedOrderIds,
            requester_id: cancelledBy ?? 'system',
          },
        );
        settlementReverted = true;
      } catch (err) {
        this.logger.warn(
          `remittance ${remittanceId} bekor qilindi, lekin settlement holati qaytarilmadi: ${(err as Error)?.message ?? err}`,
        );
      }
    }

    await this.activityLog.log({
      entity_type: 'ProviderRemittance',
      entity_id: remittanceId,
      action: ActivityAction.STATUS_CHANGE,
      old_value: { status: RemittanceStatus.ACTIVE },
      new_value: { status: RemittanceStatus.CANCELLED },
      user_id: cancelledBy,
      metadata: {
        integration_id: integrationId,
        amount,
        reopened_count: reopenedOrderIds.length,
        order_ids: reopenedOrderIds.slice(0, 10),
        cashbox_reversed: cashboxReversed,
        advance_applied:
          outcome.remittance.advance_applied === null ||
          outcome.remittance.advance_applied === undefined
            ? null
            : Number(outcome.remittance.advance_applied),
        reason: input.reason ?? null,
      },
    });

    return successRes(
      {
        ...this.mapCancelledRemittance(outcome.remittance),
        reopened_count: reopenedOrderIds.length,
        reopened_order_ids: reopenedOrderIds,
        cashbox_reversed: cashboxReversed,
        settlement_reverted: settlementReverted,
      },
      200,
      "To'lov bekor qilindi",
    );
  }

  /**
   * DxdZFdIk — bekor qilishda kassani teskari yozish kerakmi. Yozuvdagi
   * `cashbox_posted` ustun; eski yozuvda (NULL) — operatorning aniq
   * `reverse_cashbox` qarori, bo'lmasa 409.
   */
  private resolveCancelReverseCashbox(
    row: ProviderRemittance,
    requested: boolean | null | undefined,
  ): boolean {
    if (row.cashbox_posted === true || row.cashbox_posted === false) {
      return row.cashbox_posted;
    }
    if (typeof requested === 'boolean') {
      return requested;
    }
    this.conflict(
      "Bu to'lov kassaga yozilgan-yozilmagani noma'lum (eski yozuv). MAIN kassa tarixini tekshirib, reverse_cashbox: true (kassadan teskari chiqim) yoki false ni aniq yuboring.",
    );
  }

  /**
   * utIffRFx 4-band + DxdZFdIk — to'lov bekor qilinsa uning avansga hissasi
   * (max(unapplied,0) − advance_applied) hovuzdan chiqadi. Shu hissa
   * KEYINGI to'lov(lar)da qarz yopishga ishlatib bo'lingan bo'lsa (hovuz
   * manfiyga tushardi) — 409: avval o'sha to'lovlarni bekor qilish kerak
   * (ular qayta ochilganda avans hovuzga qaytadi). Aks holda yopilgan qarz
   * qatorlari ortida kelmagan pul qolardi.
   */
  private async assertAdvanceNotConsumed(
    remittanceRepo: Repository<ProviderRemittance>,
    row: ProviderRemittance,
    integrationId: string,
  ): Promise<void> {
    const contribution =
      IntegrationServiceService.remittanceAdvanceContribution(row);
    if (contribution <= 0) {
      return;
    }
    const pool = await this.computeRemittanceAdvance(
      remittanceRepo,
      integrationId,
    );
    if (pool - contribution >= 0) {
      return;
    }
    const consumers = await remittanceRepo.find({
      where: {
        integration_id: integrationId,
        status: RemittanceStatus.ACTIVE,
        isDeleted: false,
        advance_applied: Not(IsNull()),
        createdAt: MoreThanOrEqual(row.createdAt),
      },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 20,
    });
    const ids = consumers
      .filter(
        (r) =>
          String(r.id) !== String(row.id) &&
          IntegrationServiceService.toTiyin(r.advance_applied) > 0,
      )
      .map((r) => `#${String(r.id)}`);
    const used = IntegrationServiceService.fromTiyin(contribution - pool);
    this.conflict(
      `Bu to'lovdan qolgan avansning ${used} so'mi keyingi to'lov(lar)da qarz yopishga ishlatilgan${
        ids.length ? ` (${ids.join(', ')})` : ''
      } — avval o'sha to'lovlarni (eng oxirgisidan boshlab) bekor qiling, keyin buni.`,
    );
  }

  /**
   * DxdZFdIk — MAIN kassadan teskari chiqim (idempotent token). Xato bo'lsa
   * RpcException (chaqiruvchi tranzaksiyasi ROLLBACK — hech narsa
   * o'zgarmaydi).
   */
  private async postRemittanceCancelSpend(input: {
    remittanceId: string;
    amount: number;
    cancelledBy: string | null;
    reason: string | null;
  }): Promise<void> {
    try {
      await rmqSend(
        this.financeClient,
        { cmd: 'finance.cashbox.spend' },
        {
          user_id: input.cancelledBy ?? '0',
          cashbox_type: Cashbox_type.MAIN,
          amount: input.amount,
          comment: `Kargo to'lovi #${input.remittanceId} bekor qilindi${
            input.reason ? `: ${String(input.reason)}` : ''
          }`,
          created_by: input.cancelledBy,
          dedup_epoch: `provider-remittance-cancel:${input.remittanceId}`,
        },
      );
    } catch (err) {
      const remote = (err instanceof RpcException ? err.getError() : err) as {
        statusCode?: number;
        message?: string;
      } | null;
      const status = Number(remote?.statusCode);
      throw new RpcException(
        errorRes(
          `Kassadan teskari chiqim yozilmadi — to'lov bekor qilinmadi: ${
            remote?.message ?? (err as Error)?.message ?? 'finance xatosi'
          }`,
          status >= 400 && status < 500 ? status : 502,
        ),
      );
    }
  }

  private mapCancelledRemittance(row: ProviderRemittance) {
    return {
      remittance_id: row.id,
      integration_id: row.integration_id,
      amount: Number(row.amount),
      status: row.status,
      cancelled_at: row.cancelled_at ?? null,
      cancelled_by: row.cancelled_by ?? null,
      cancel_reason: row.cancel_reason ?? null,
    };
  }
}
