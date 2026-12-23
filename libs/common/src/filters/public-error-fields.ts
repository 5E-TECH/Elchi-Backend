import { PAYMENT_CORRECTION_ERROR_CODES as PC } from '../finance/payment-correction';
import { CASHBOX_RECEIPT_ERROR_CODES as RC } from '../finance/cashbox-receipt';
import { SHIFT_LATE_PHOTO_ERROR_CODES as SLP } from '../finance/shift-account-check';
import { WAREHOUSE_ERROR_CODES } from '../catalog/warehouse';
import { CONTACT_ERROR_CODES } from '../contacts/contacts';
import { SPECIAL_CATEGORIES_ERROR_CODES } from '../order/order-special-categories';
import { ORDER_OPERATOR_ERROR_CODES } from '../order/order-operator-assign';
import { ORDER_CREATE_ERROR_CODES } from '../order/order-create-error-codes';
import { ORDER_ROLLBACK_ERROR_CODES } from '../order/order-rollback';
import {
  PARTNER_MARKET_ERROR_CODES,
  PARTNER_SHIPMENT_CANCEL_ERROR_CODES,
} from '../integration/partner-markets';
import { IDEMPOTENCY_ERROR_CODES } from '../idempotency/idempotency-error-codes';
import {
  ORDER_INTAKE_CLOSED,
  ORDER_RECEIVE_CLOSED,
} from '../order/order-intake';
import { CARRIER_ERROR_CODES as CARRIER } from '../integration/carrier-error-codes';
import { TEZKOR_APPROVAL_ERROR_CODES as TZA } from '../tezkor/approval.contract';
import { TEZKOR_SETTINGS_ERROR_CODES as TZS } from '../tezkor/settings.contract';
import { CITY_STATUS_ERROR_CODES as TZCS } from '../tezkor/city-status';
import { TEZKOR_CITY_ORDER_ERROR_CODES as TZCO } from '../tezkor/city-order.contract';
import { AI_ADVISOR_PUBLIC_ERROR_FIELDS } from '../ai/advisor.contract';
import { AI_CONFIG_PUBLIC_ERROR_FIELDS } from '../ai/ai-config.contract';
import { TEZKOR_DISPATCH_ERROR_CODES as TZD } from '../tezkor/dispatch.contract';
import { COURIER_WORK_STATE_ERROR_CODES as TZW } from '../tezkor/courier-work-state';
import { TEZKOR_DISPATCH_OFFER_ERROR_CODES as TZO } from '../tezkor/dispatch-offer.contract';
import {
  AI_CHECKS_NOT_ACKNOWLEDGED,
  AI_CHECKS_UNAVAILABLE,
  AI_DRAFT_ITEM_NOT_FOUND,
  AI_DRAFT_NOT_FOUND,
  AI_DRAFT_REQUIRED,
} from '../ai/ai-draft.contract';

/**
 * (Elchi Pochta #3) Xato javobidagi mashina o'qiydigan qo'shimcha maydonlar.
 *
 * Gateway xato konverti doim `{ statusCode, message, trace_id? }` edi.
 * Ba'zi xatolarda FE matnni emas, aniq KODni tekshirishi kerak (masalan,
 * yangi sessiya boshqa sessiyalarni yopa olmaydi va qachondan mumkinligini
 * ko'rsatish kerak). Shunday xato servisda `code` (+ ruxsat etilgan
 * maydonlar) bilan tashlanadi:
 *
 *   throw new RpcException({ statusCode: 403, message, data: null,
 *     code: SESSION_TOO_NEW, available_at: '2026-10-25T07:00:00.000Z' });
 *
 * va gateway filtrlari javobga `code` va FAQAT shu kod uchun ro'yxatdagi
 * maydonlarni qo'shadi:
 *
 *   { statusCode: 403, message, code: 'SESSION_TOO_NEW',
 *     available_at: '…', trace_id? }
 *
 * RO'YXAT ATAYLAB YOPIQ: ro'yxatda yo'q `code` (Postgres `23505`, Node
 * `ECONNREFUSED`, kutubxona xatolari) va ro'yxatda yo'q maydonlar javobga
 * CHIQMAYDI — ichki tafsilot tasodifan FE'ga sizib chiqmasin. Qiymat faqat
 * oddiy tur (satr ≤256 / chekli son / boolean / null). Yangi kod — shu
 * jadvalga bitta qator.
 */
export const SESSION_TOO_NEW = 'SESSION_TOO_NEW';
/**
 * (NDmZMzCP) Gateway sessiya holatini identity'dan bila olmadi — 503
 * (fail closed). 401 EMAS: FE foydalanuvchini chiqarib yubormaydi.
 */
export const SESSION_CHECK_UNAVAILABLE = 'SESSION_CHECK_UNAVAILABLE';
/**
 * (NDmZMzCP) Telefon (+IP) bo'yicha ketma-ket xato login — vaqtinchalik qulf,
 * 429. `retry_after_seconds` — qachon qayta urinish mumkin.
 */
export const LOGIN_LOCKED = 'LOGIN_LOCKED';
/**
 * (NDmZMzCP / aidsxJ2H) Parolni almashtirish shart — token faqat parol
 * almashtirish oqimiga ruxsat beradi (gateway `PASSWORD_CHANGE_GATE=on`), 403.
 */
export const PASSWORD_CHANGE_REQUIRED = 'PASSWORD_CHANGE_REQUIRED';
/**
 * (BOT-2 #2) Telegram Mini App tokeni (`POST /auth/telegram`) faqat kuryerga
 * beriladi — boshqa rol 403.
 */
export const TELEGRAM_COURIER_ONLY = 'TELEGRAM_COURIER_ONLY';
/**
 * (BOT-2 #2) Telegram Mini App tokenining `scope` claim'i — gateway u bilan
 * faqat skan oqimini (`POST /orders/scan-assign`, `POST /telegram/scan/done`)
 * o'tkazadi.
 */
export const TELEGRAM_SCAN_SCOPE = 'tg_scan';
/**
 * (aidsxJ2H) O'z parolini almashtirishda joriy (eski) parol berilmagan /
 * noto'g'ri — 400 (401 EMAS: FE foydalanuvchini chiqarib yubormasin).
 */
export const OLD_PASSWORD_REQUIRED = 'OLD_PASSWORD_REQUIRED';
export const OLD_PASSWORD_INVALID = 'OLD_PASSWORD_INVALID';
/**
 * (aidsxJ2H) Vaqtinchalik parol SMS'ini qayta yuborish chegarasi — 429:
 * 60 soniyada bir marta (`PASSWORD_SMS_COOLDOWN`) va kuniga 5 marta
 * (`PASSWORD_SMS_DAILY_LIMIT`); `retry_after_seconds` — qachon mumkin.
 */
export const PASSWORD_SMS_COOLDOWN = 'PASSWORD_SMS_COOLDOWN';
export const PASSWORD_SMS_DAILY_LIMIT = 'PASSWORD_SMS_DAILY_LIMIT';
/**
 * («Kun tartibi», 2026-11-11) Smena jadvalida bir vaqt ham ochish, ham yopish
 * ro'yxatida — 400; `times` — to'qnashgan vaqtlar (`"09:00, 23:00"`).
 */
export const SHIFT_SCHEDULE_CONFLICT = 'SHIFT_SCHEDULE_CONFLICT';

export const PUBLIC_ERROR_CODES: Readonly<Record<string, readonly string[]>> = {
  // (BOT-3d) kuryer amali Idempotency-Key: boshqa amal/buyurtma/tana — 422;
  // ayni kalitli so'rov hali bajarilmoqda — 409.
  [IDEMPOTENCY_ERROR_CODES.KEY_MISMATCH]: [],
  [IDEMPOTENCY_ERROR_CODES.IN_PROGRESS]: [],
  // (T6) to'lovni qaytarish / summasini tuzatish — superadmin.
  [PC.NOT_FOUND]: [],
  // `reason`: unsupported_type | reversal_row | cashbox_deleted (iPlY5yop) |
  // reverse_only (filial to'lovi — faqat qaytarish, 2026-11-26).
  [PC.NOT_CORRECTABLE]: ['reason'],
  [PC.LEGACY_UNLINKED]: [],
  [PC.ALREADY_CORRECTED]: [],
  // Muddat o'tgan: `deadline` — qachongacha tuzatish mumkin edi (ISO),
  // `window_days` — amaldagi sozlama.
  [PC.WINDOW_EXPIRED]: ['deadline', 'window_days'],
  [PC.SHIFT_REQUIRED]: [],
  [PC.BRANCH_SHIFT_REQUIRED]: [],
  // `required` — kassa (usul / karta) qoldig'ida kerak bo'lgan summa.
  [PC.INSUFFICIENT_BALANCE]: ['required'],
  [PC.CARD_ARCHIVED]: [],
  [PC.SAME_AMOUNT]: [],
  // Yangi summa chegarasi: `max` (kuryer qoldig'i + X; market qarzi + X).
  [PC.AMOUNT_EXCEEDS]: ['max'],
  [PC.IDEMPOTENCY_KEY_REUSED]: [],
  [PC.IDEMPOTENCY_KEY_REQUIRED]: [],
  [PC.PAYMENT_CORRECTED]: [],
  [PC.COURIER_MOVED]: [],
  // Sessiya yaratilganiga SESSION_REVOKE_LOCK_HOURS (sukut 48) to'lmagan:
  // `available_at` — qachondan boshqa sessiyalarni yopish mumkin (ISO).
  [SESSION_TOO_NEW]: ['available_at'],
  // (NDmZMzCP) identity javob bermadi — 503, qayta urinish (chiqish emas).
  [SESSION_CHECK_UNAVAILABLE]: [],
  // Carrier API (`/carrier/*`) — tashqi yetkazuvchi kodga tayanadi (§3).
  [CARRIER.KEY_CHECK_UNAVAILABLE]: [],
  [CARRIER.COURIER_INACTIVE]: [],
  [CARRIER.IDEMPOTENCY_KEY_REQUIRED]: [],
  [CARRIER.IDEMPOTENCY_KEY_STALE]: [],
  [CARRIER.TEMPORARILY_UNAVAILABLE]: [],
  // (NDmZMzCP) login qulfi — 429, qancha soniyadan keyin urinish mumkin.
  [LOGIN_LOCKED]: ['retry_after_seconds'],
  // (NDmZMzCP) zaif/vaqtinchalik parol — avval parolni almashtirish, 403.
  [PASSWORD_CHANGE_REQUIRED]: [],
  // (BOT-2) Telegram Mini App tokeni faqat kuryerga — 403.
  [TELEGRAM_COURIER_ONLY]: [],
  // (aidsxJ2H) o'z parolini almashtirish — eski parol yo'q / noto'g'ri, 400.
  [OLD_PASSWORD_REQUIRED]: [],
  [OLD_PASSWORD_INVALID]: [],
  // (aidsxJ2H) parol SMS'ini qayta yuborish chegarasi — 429.
  [PASSWORD_SMS_COOLDOWN]: ['retry_after_seconds'],
  [PASSWORD_SMS_DAILY_LIMIT]: ['retry_after_seconds'],
  // («Kun tartibi») smena jadvali: ochish va yopish vaqti bir xil — 400.
  [SHIFT_SCHEDULE_CONFLICT]: ['times'],
  // (XtcEyQjb) to'xtatilgan omborga kirim — 409.
  [WAREHOUSE_ERROR_CODES.PAUSED]: [],
  // (2026-11-13) band mahsulotni ombordan o'chirish — 409. FE
  // `isWarehouseStockReservedError` shu kodga qaraydi; allowlist'da yo'qligi
  // uchun poygada umumiy «Ma'lumot boshqa amal bilan o'zgargan» chiqardi
  // (ombor auditi 2026-12-12 №10).
  [WAREHOUSE_ERROR_CODES.STOCK_RESERVED]: ['product_id', 'reserved'],
  // (XtcEyQjb) market operatoriga «Ombordagi qoldiq» yopiq — 403.
  [WAREHOUSE_ERROR_CODES.STOCK_FORBIDDEN]: [],
  // (VkKDSNNn) Markaziy ombor buyurtmasi marketga topshirilmaydi — 409.
  [WAREHOUSE_ERROR_CODES.ORDER_RETURNS_TO_STOCK]: [],
  // (T7 QPq2C1co) aloqa sozlamalari va market mas'uli — 400.
  [CONTACT_ERROR_CODES.SUPPORT_PHONES_INVALID]: [],
  [CONTACT_ERROR_CODES.RESPONSIBLE_ROLE_INVALID]: [],
  [CONTACT_ERROR_CODES.RESPONSIBLE_INACTIVE]: [],
  [CONTACT_ERROR_CODES.NOT_A_MARKET]: [],
  // (T8 0OUcHZ7R) maxsus belgi bu holatda o'zgarmaydi — 409.
  [SPECIAL_CATEGORIES_ERROR_CODES.LOCKED]: [],
  // (2026-11-16) buyurtmaga keyin operator biriktirish — 409: operator bor,
  // integratsiya buyurtmasi yoki tekshiruvdan keyin market o'zgardi.
  [ORDER_OPERATOR_ERROR_CODES.ALREADY_ASSIGNED]: [],
  [ORDER_OPERATOR_ERROR_CODES.EXTERNAL]: [],
  [ORDER_OPERATOR_ERROR_CODES.MARKET_CHANGED]: [],
  // Buyurtma yaratish (POST /orders) — 400: operator raqami majburiy,
  // tanlangan operator shu marketniki/faol emas, market operatori faqat o'zi.
  ...Object.fromEntries(
    Object.values(ORDER_CREATE_ERROR_CODES).map((code) => [
      code,
      [] as readonly string[],
    ]),
  ),
  // (2026-11-19, D1–D4) buyurtma rollback — 400 / 403 rad etish kodlari.
  ...Object.fromEntries(
    Object.values(ORDER_ROLLBACK_ERROR_CODES).map((code) => [
      code,
      [] as readonly string[],
    ]),
  ),
  // (2026-11-09) bugungi buyurtma qabuli yopiq — 409; `reopens_at` — kun
  // almashadigan lahza (ISO), `cutoff_time` — qo'yilgan qabul vaqti (HH:MM).
  [ORDER_INTAKE_CLOSED]: ['reopens_at', 'cutoff_time'],
  // (2026-11-11 «Kun tartibi») buyurtmani qabul qilish vaqti tugagan — 409;
  // `receive_cutoff_time` — qo'yilgan qabul chegarasi (HH:MM).
  [ORDER_RECEIVE_CLOSED]: ['reopens_at', 'receive_cutoff_time'],
  // (T1 K1 s6xY4f5C) hamkor sotuvchisi / market allaqachon bog'langan — 409.
  [PARTNER_MARKET_ERROR_CODES.SELLER_TAKEN]: [],
  [PARTNER_MARKET_ERROR_CODES.MARKET_TAKEN]: [],
  // «Yangi market yaratish» — sotuvchi ilgari bog'langan edi: eski market id.
  [PARTNER_MARKET_ERROR_CODES.SELLER_DETACHED]: ['elchi_market_id'],
  // qaytish-2 — hamkor bekor qilishi rad etildi (409); `status` — joriy holat.
  [PARTNER_SHIPMENT_CANCEL_ERROR_CODES.DELIVERED]: ['status'],
  [PARTNER_SHIPMENT_CANCEL_ERROR_CODES.NOT_CANCELLABLE]: ['status'],
  // (BE-B) avto-yopilgan ASOSIY kassa smenasiga karta rasmini keyin yuklash:
  // 400 MAIN_ONLY, 409 NOT_AUTO_CLOSED / EXPIRED (`deadline` — ISO, oyna
  // qachon tugagan), 404 CARD_NOT_IN_SHIFT.
  [SLP.MAIN_ONLY]: [],
  [SLP.NOT_AUTO_CLOSED]: [],
  [SLP.EXPIRED]: ['deadline'],
  [SLP.CARD_NOT_IN_SHIFT]: [],
  // (AI ack) ai-confirm: bloklovchi AI tekshiruvi tasdiqlanmagan — 409.
  // `missing` — tasdiqlanmagan kodlar, `orders` — `[{ index, missing }]`
  // (ikkalasi ham ro'yxat — `PUBLIC_ERROR_LIST_FIELDS`).
  [AI_CHECKS_NOT_ACKNOWLEDGED]: ['missing', 'orders'],
  // (AI ack) 503 — tekshiruvlarni o'qib bo'lmadi, qayta urinish mumkin.
  [AI_CHECKS_UNAVAILABLE]: ['retryable', 'retry_after_seconds'],
  // (AI ack) 400 — draft_id / ai_item_index yo'q buyurtmalar (`indexes` —
  // so'rovdagi `orders[]` o'rinlari).
  [AI_DRAFT_REQUIRED]: ['indexes'],
  // (AI ack) 400 — draft shu market uchun topilmadi (`indexes`).
  [AI_DRAFT_NOT_FOUND]: ['indexes'],
  // (AI ack B2) 400 — snapshot'da shu `ai_item_index` yo'q (`indexes`).
  [AI_DRAFT_ITEM_NOT_FOUND]: ['indexes'],
  // (T3 QlLf33Ma) kassa cheki — sozlama, yuklash, bog'lash, AI.
  ...Object.fromEntries(
    Object.values(RC).map((code) => [code, [] as readonly string[]]),
  ),
  // (BE-5 LhTIno57) AI maslahatchi — ogohlantirishlar va sozlamalar:
  // 404 ALERT_NOT_FOUND, 409 ALERT_CLOSED `alert_status`, 400 NOTE_INVALID
  // `reason/min_length/max_length`, 400 INVALID_RULE `field/min/max`,
  // 400 INVALID_SETTING `field`, 409 SETTINGS_CONFLICT `version`,
  // 429 BUDGET_EXCEEDED `scope/period/reset_at/retry_after_seconds`,
  // 503 AI_DISABLED `reason`.
  ...AI_ADVISOR_PUBLIC_ERROR_FIELDS,
  // «AI kalit va modellar» (be-brief §6.2, spec §5.3): 409 CONFLICT
  // `version`, 400 INVALID `field`, 429 `retry_after_seconds`, 400
  // MODEL_NOT_ALLOWED `slot/model/reason`. Hech biri 401 emas.
  ...AI_CONFIG_PUBLIC_ERROR_FIELDS,
  // (Elchi Tezkor BE-01) 2 bosqichli tasdiq: 403 SAME_USER / NOT_REQUESTER /
  // ROLE_FORBIDDEN, 404 NOT_FOUND, 409 NOT_PENDING `status`, 409
  // PENDING_EXISTS `approval_id`, 400 KIND_NOT_SUPPORTED.
  [TZA.SAME_USER]: [],
  [TZA.NOT_PENDING]: ['status'],
  [TZA.NOT_FOUND]: [],
  [TZA.NOT_REQUESTER]: [],
  [TZA.ROLE_FORBIDDEN]: [],
  [TZA.PENDING_EXISTS]: ['approval_id'],
  [TZA.KIND_NOT_SUPPORTED]: [],
  // (Elchi Tezkor BE-01) sozlamalar: 400 GROUP_INVALID, 400 PAYLOAD_INVALID `field`.
  [TZS.GROUP_INVALID]: [],
  [TZS.PAYLOAD_INVALID]: ['field'],
  // (Elchi Tezkor BE-02) shahar buyurtmasi statusi: 409 TRANSITION_NOT_ALLOWED
  // `from_status`/`to_status`, 409 VERSION_CONFLICT `current_version`/
  // `city_status`, 404 NOT_FOUND, 400 INPUT_REQUIRED `field`.
  [TZCS.TRANSITION_NOT_ALLOWED]: ['from_status', 'to_status'],
  [TZCO.VERSION_CONFLICT]: ['current_version', 'city_status'],
  [TZCO.NOT_FOUND]: [],
  [TZCO.INPUT_REQUIRED]: ['field'],
  // BE-02 PR-B: hub amali Tezkor buyurtmasiga — 409, `order_id`.
  [TZCO.HUB_FLOW_FORBIDDEN]: ['order_id'],
  // BE-02 PR-B: do'kon kabineti (`/tezkor/quote`, `/tezkor/orders*`,
  // `/tezkor/pickup-points*`, `/tezkor/drafts*`).
  [TZCO.CUTOFF_PASSED]: ['reason', 'draft_allowed'],
  [TZCO.PICKUP_POINT_CLOSED]: ['reason', 'draft_allowed'],
  [TZCO.OUTSIDE_SERVICE_AREA]: ['field'],
  [TZCO.DISTANCE_TOO_LONG]: ['distance_m', 'max_distance_km'],
  [TZCO.COD_LIMIT_EXCEEDED]: ['max'],
  [TZCO.DECLARED_VALUE_LIMIT_EXCEEDED]: ['max'],
  [TZCO.MARKET_REQUISITES_PENDING]: ['field'],
  // BE-03 PR-A: pauza — `public_text_key` (umumiy matn kaliti; ichki sabab
  // do'konga HECH QACHON chiqmaydi).
  [TZCO.SERVICE_PAUSED]: ['scope', 'public_text_key'],
  [TZCO.ACTIVE_ORDERS_EXIST]: ['count'],
  // BE-03 PR-A: kuryer smenasi, preflight, tanaffus, pauza kalitlari.
  [TZD.COURIER_NOT_APPROVED]: ['reason'],
  [TZD.DEVICE_NOT_APPROVED]: [],
  [TZD.SHIFT_PREFLIGHT_FAILED]: ['failed'],
  [TZD.SHIFT_PREFLIGHT_REQUIRED]: ['reason', 'valid_minutes'],
  [TZD.SHIFT_NOT_OPEN]: [],
  [TZD.BREAK_LIMIT_REACHED]: ['used', 'max_per_day'],
  [TZD.BREAK_NOT_ACTIVE]: [],
  [TZD.SWITCH_NOT_FOUND]: [],
  [TZD.SWITCH_ALREADY_ACTIVE]: ['switch_id'],
  [TZD.INPUT_INVALID]: ['field'],
  [TZW.TRANSITION_NOT_ALLOWED]: ['from_state', 'event'],
  [TZCO.TARIFF_NOT_CONFIGURED]: ['field'],
  [TZCO.SERVICE_AREA_NOT_CONFIGURED]: [],
  [TZCO.QUOTE_EXPIRED]: ['reason'],
  [TZCO.NOT_EDITABLE]: ['city_status', 'field'],
  [TZCO.COD_INCREASE_NOT_ALLOWED]: [],
  [TZCO.CHANGE_NOT_PENDING]: ['status'],
  [TZCO.PICKUP_POINT_NOT_FOUND]: [],
  [TZCO.PICKUP_POINT_INACTIVE]: [],
  [TZCO.DRAFT_NOT_FOUND]: [],
  [TZCO.DRAFT_SUBMITTED]: ['order_id'],
  // BE-03 PR-B: takliflar, biriktirish, qo'lda biriktirish (`reasons` —
  // `DISPATCH_CANDIDATE_REJECT_REASONS` kodlari ro'yxati).
  [TZO.OFFER_NOT_FOUND]: [],
  [TZO.OFFER_EXPIRED]: [],
  [TZO.OFFER_ALREADY_TAKEN]: [],
  [TZO.JOB_NOT_SEARCHING]: ['status'],
  [TZO.JOB_NOT_FOUND]: [],
  [TZO.COURIER_NOT_ELIGIBLE]: ['reasons'],
  [TZO.COD_BLOCKED]: ['reasons'],
  [TZO.CASH_LIMIT_EXCEEDED]: [
    'cash_on_hand',
    'max_cash_exposure',
    'cash_limit',
    'max_override_pct',
  ],
  [TZO.CASH_OVERRIDE_FORBIDDEN]: [],
  [TZO.TRANSPORT_SIZE_MISMATCH]: ['transport', 'size_class', 'reasons'],
  [TZO.ORDER_NOT_ASSIGNED]: [],
  // BE-03 PR-C: dispetcher T-05 (tovar olingan — `city_status`), E-05 paneli.
  [TZO.UNASSIGN_NOT_ALLOWED]: ['city_status'],
  [TZO.GPS_ALERT_NOT_FOUND]: [],
};

/**
 * (AI ack) RO'YXAT bo'lishi mumkin bo'lgan maydonlar — faqat shu kod/maydon
 * juftligi uchun. Element: oddiy qiymat yoki tekis obyekt (qiymati oddiy tur
 * yoki oddiy qiymatlar ro'yxati), ≤50 ta. Boshqa kodlarda ro'yxat avvalgidek
 * tashlab yuboriladi.
 */
export const PUBLIC_ERROR_LIST_FIELDS: Readonly<
  Record<string, readonly string[]>
> = {
  // BE-03 PR-A: yiqilgan preflight tekshiruvlari kodlari.
  [TZD.SHIFT_PREFLIGHT_FAILED]: ['failed'],
  // BE-03 PR-B: nomzod mos kelmaslik sabablari.
  [TZO.COURIER_NOT_ELIGIBLE]: ['reasons'],
  [TZO.COD_BLOCKED]: ['reasons'],
  [TZO.TRANSPORT_SIZE_MISMATCH]: ['reasons'],
  [AI_CHECKS_NOT_ACKNOWLEDGED]: ['missing', 'orders'],
  [AI_DRAFT_REQUIRED]: ['indexes'],
  [AI_DRAFT_NOT_FOUND]: ['indexes'],
  [AI_DRAFT_ITEM_NOT_FOUND]: ['indexes'],
};

export type PublicErrorValue = string | number | boolean | null;

export type PublicErrorListItem =
  PublicErrorValue | Record<string, PublicErrorValue | PublicErrorValue[]>;

export type PublicErrorField = PublicErrorValue | PublicErrorListItem[];

const MAX_STRING = 256;

function publicValue(value: unknown): PublicErrorValue | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    return value.length <= MAX_STRING ? value : undefined;
  }
  return undefined;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Oddiy qiymatlar ro'yxati (≤50); oddiy bo'lmagan element tashlanadi. */
function primitiveList(value: unknown[]): PublicErrorValue[] {
  const out: PublicErrorValue[] = [];
  for (const item of value.slice(0, 50)) {
    const primitive = publicValue(item);
    if (primitive !== undefined) out.push(primitive);
  }
  return out;
}

/** (AI ack) ro'yxat maydoni — `PUBLIC_ERROR_LIST_FIELDS` izohi. */
function publicListField(value: unknown): PublicErrorListItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PublicErrorListItem[] = [];
  for (const item of value.slice(0, 50)) {
    const primitive = publicValue(item);
    if (primitive !== undefined) {
      out.push(primitive);
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    const flat: Record<string, PublicErrorValue | PublicErrorValue[]> = {};
    for (const key of Object.keys(record).slice(0, 50)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) continue;
      const v = record[key];
      if (Array.isArray(v)) {
        flat[key] = primitiveList(v);
        continue;
      }
      const p = publicValue(v);
      if (p !== undefined) flat[key] = p;
    }
    out.push(flat);
  }
  return out;
}

/**
 * Xato obyektidan (yoki ichidagi `response` / `error` obyektidan) javobga
 * chiqadigan `code` va uning ruxsat etilgan maydonlari. Ro'yxatda yo'q kod
 * yoki kodi yo'q xato → `{}` (konvert avvalgidek).
 */
export function publicErrorFields(
  error: unknown,
): Record<string, PublicErrorField> {
  const root = asRecord(error);
  if (!root) return {};
  const candidates = [root, asRecord(root.response), asRecord(root.error)];
  for (const source of candidates) {
    if (!source) continue;
    const code = source.code;
    if (typeof code !== 'string') continue;
    const allowed = Object.prototype.hasOwnProperty.call(
      PUBLIC_ERROR_CODES,
      code,
    )
      ? PUBLIC_ERROR_CODES[code]
      : null;
    if (!allowed) continue;
    const fields: Record<string, PublicErrorField> = { code };
    const lists = PUBLIC_ERROR_LIST_FIELDS[code] ?? [];
    for (const key of allowed) {
      const value = lists.includes(key)
        ? publicListField(source[key])
        : publicValue(source[key]);
      if (value !== undefined) fields[key] = value;
    }
    return fields;
  }
  return {};
}

/**
 * (AF0fvJbw) Xato javobidagi `data` — servis xatoni sabab/son bilan
 * tashlasa (masalan, tuman o'chirishda 400:
 * `errorRes(msg, 400, { reason: 'district_in_use', usage: { orders: 5 } })`),
 * FE matnni tahlil qilmasdan oyna ko'rsatishi uchun. Gateway konvertiga
 * ixtiyoriy `data` qo'shiladi — FAQAT shu uch kalit:
 *
 *   - `reason`  — mashina kodi: `^[a-z][a-z0-9_]{0,63}$` (`district_in_use`);
 *     boshqa satr (inson matni, ID'li xabar) o'tmaydi;
 *   - `usage`   — tekis `{ kalit: son }` (sanoqlar), kalit ham mashina kodi;
 *   - `details` — tekis obyekt yoki (≤50 ta) tekis obyekt/oddiy qiymatlar
 *     ro'yxati; qiymat faqat oddiy tur (satr ≤256 / chekli son / boolean /
 *     null), kalit — mashina kodi. Ichma-ich obyekt tashlab yuboriladi.
 *     (tf324cXN) Istisno — `details` OBYEKT bo'lsa, uning qiymati (≤50 ta)
 *     oddiy qiymat/tekis obyektlar RO'YXATI ham bo'lishi mumkin (masalan
 *     tuman birlashtirishda `details.mismatches: [{ kind, district,
 *     expected, actual }]`); undan chuqurroq qism baribir tashlanadi.
 *
 * Boshqa kalitlar (`hint`, `post_id`, `blocked`, integratsiya javobi …) va
 * stack/ichki xabar javobga CHIQMAYDI. Hech biri qolmasa — `data` umuman
 * yo'q (konvert avvalgidek). Manba — faqat ataylab qurilgan xato: RPC xato
 * obyekti (`{ statusCode, message, data }`), `RpcException.getError()` yoki
 * `HttpException.getResponse()`; kutubxona xatolarining (axios
 * `response.data` va h.k.) ichiga qaralmaydi.
 */
export const PUBLIC_ERROR_DATA_KEYS = ['reason', 'usage', 'details'] as const;

export type PublicErrorDetailsItem =
  PublicErrorValue | Record<string, PublicErrorValue>;

export type PublicErrorData = {
  reason?: string;
  usage?: Record<string, number>;
  details?:
    | Record<string, PublicErrorValue | PublicErrorDetailsItem[]>
    | PublicErrorDetailsItem[];
};

const MACHINE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_ENTRIES = 50;

const isMachineKey = (key: string) => MACHINE_KEY_RE.test(key);

/** Tekis obyekt: faqat mashina kalitli, oddiy turdagi qiymatlar. */
function flatRecord<T>(
  value: unknown,
  pick: (item: unknown) => T | undefined,
): Record<string, T> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const out: Record<string, T> = {};
  let count = 0;
  for (const key of Object.keys(record)) {
    if (count >= MAX_ENTRIES) break;
    if (!isMachineKey(key)) continue;
    const picked = pick(record[key]);
    if (picked === undefined) continue;
    out[key] = picked;
    count += 1;
  }
  return count ? out : undefined;
}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Oddiy qiymat / tekis obyektlar ro'yxati (≤50); bo'sh bo'lsa — `undefined`. */
function publicList(value: unknown[]): PublicErrorDetailsItem[] | undefined {
  const items: PublicErrorDetailsItem[] = [];
  for (const item of value.slice(0, MAX_ENTRIES)) {
    const primitive = publicValue(item);
    if (primitive !== undefined) {
      items.push(primitive);
      continue;
    }
    const record = flatRecord(item, publicValue);
    if (record) items.push(record);
  }
  return items.length ? items : undefined;
}

function publicDetails(value: unknown): PublicErrorData['details'] {
  if (Array.isArray(value)) return publicList(value);
  // (tf324cXN) obyekt qiymati — oddiy tur yoki tekis ro'yxat (bir daraja).
  return flatRecord(value, (item) =>
    Array.isArray(item) ? publicList(item) : publicValue(item),
  );
}

/**
 * Xato manbasidagi `data` dan javobga chiqadigan qism (yuqoridagi izoh).
 * `source` — RPC xato obyekti / `getError()` / `getResponse()`.
 */
export function publicErrorData(source: unknown): PublicErrorData | undefined {
  const data = asRecord(asRecord(source)?.data);
  if (!data) return undefined;
  const out: PublicErrorData = {};
  if (typeof data.reason === 'string' && isMachineKey(data.reason)) {
    out.reason = data.reason;
  }
  const usage = flatRecord(data.usage, finiteNumber);
  if (usage) out.usage = usage;
  const details = publicDetails(data.details);
  if (details) out.details = details;
  return Object.keys(out).length ? out : undefined;
}
