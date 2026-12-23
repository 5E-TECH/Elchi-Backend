/**
 * ELCHI TEZKOR — SHAHAR BUYURTMASI MODELI (BE-02 PR-A).
 *
 * `order_schema.orders.delivery_mode` (`hub` | `city`) Tezkor buyurtmasini
 * hub (viloyat) oqimidan ajratadi; Tezkor'ga xos hamma narsa 1:1
 * `order_schema.city_order` va yonidagi jadvallarda (migratsiya
 * 1716000000306). Ustun qiymatlari ro'yxatlari DB CHECK bilan bir xil
 * (migratsiya spec'i tengligini tekshiradi).
 *
 * PR-A — faqat model va status mashinasi: endpointlar, narx (quote),
 * qoralamalar oqimi, yorliqlar — PR-B / PR-C.
 */

/** `orders.delivery_mode`. Eski va hub buyurtmalari — `hub` (sukut). */
export const ORDER_DELIVERY_MODES = ['hub', 'city'] as const;
export type OrderDeliveryMode = (typeof ORDER_DELIVERY_MODES)[number];
export const ORDER_DELIVERY_MODE_DEFAULT: OrderDeliveryMode = 'hub';

export const isOrderDeliveryMode = (
  value: unknown,
): value is OrderDeliveryMode =>
  typeof value === 'string' &&
  (ORDER_DELIVERY_MODES as readonly string[]).includes(value);

/**
 * Hub (viloyat) ro'yxati / soni / hisobotiga Tezkor buyurtmasi sizib
 * kirmasin — SQL sharti (`intakeVisibleSql` bilan bir xil uslub):
 *
 *   qb.andWhere(hubDeliveryModeSql('order'));
 *   `… WHERE ${hubDeliveryModeSql('o')}`
 *
 * ⚠️ PR-A da hech qayerga QO'SHILMAGAN (Tezkor buyurtmasi PR-B gacha
 * yaratilmaydi). Qo'shiladigan joylar ro'yxati — docs/BACKEND_MAP.md
 * «Elchi Tezkor — city order model» bo'limi. Pul nuqtalari (finance FIFO,
 * market to'lovi, settlement) va post a'zolari bo'yicha o'qishlarga
 * QO'SHILMAYDI — Tezkor buyurtmasi u yerda ham hisoblanadi.
 */
export function hubDeliveryModeSql(alias: string): string {
  return `${alias}.delivery_mode = 'hub'`;
}

/** Tezkor buyurtmalari sharti (`delivery_mode = 'city'`, qisman indeks bor). */
export function cityDeliveryModeSql(alias: string): string {
  return `${alias}.delivery_mode = 'city'`;
}

/** Yuklangan buyurtma hub'nikimi (ustun yo'q eski obyekt — hub). */
export const isHubOrder = (order: { delivery_mode?: string | null }): boolean =>
  (order.delivery_mode ?? ORDER_DELIVERY_MODE_DEFAULT) === 'hub';

/* ─── city_order ustunlari (DB CHECK bilan bir xil) ─────────────────────── */

export const CITY_SERVICE_LEVELS = ['standard', 'express'] as const;
export type CityServiceLevel = (typeof CITY_SERVICE_LEVELS)[number];

export const CITY_SIZE_CLASSES = ['S', 'M', 'L'] as const;
export type CitySizeClass = (typeof CITY_SIZE_CLASSES)[number];

export const CITY_PICKUP_KINDS = ['market_point', 'branch'] as const;
export type CityPickupKind = (typeof CITY_PICKUP_KINDS)[number];

export const CITY_RECIPIENT_LANGS = ['uz', 'ru'] as const;
export type CityRecipientLang = (typeof CITY_RECIPIENT_LANGS)[number];

export const CITY_GEO_SOURCES = [
  'pin',
  'map_link',
  'coords',
  'geocoder',
] as const;
export type CityGeoSource = (typeof CITY_GEO_SOURCES)[number];

/** DB ruxsat beradi; pilotda faqat `CITY_PILOT_PAYMENT_METHODS`. */
export const CITY_PAYMENT_METHODS = [
  'cash',
  'prepaid',
  'card_qr',
  'online',
] as const;
export type CityPaymentMethod = (typeof CITY_PAYMENT_METHODS)[number];
/** Pilot (MVP): naqd yoki oldindan to'langan; `card_qr`, `online` — 2-bosqich. */
export const CITY_PILOT_PAYMENT_METHODS: readonly CityPaymentMethod[] =
  Object.freeze(['cash', 'prepaid']);

export const CITY_FEE_PAYERS = ['market', 'recipient'] as const;
export type CityFeePayer = (typeof CITY_FEE_PAYERS)[number];

export const CITY_PRICE_SOURCES = [
  'yandex',
  'fallback_table',
  'straight_line',
  'manual',
] as const;
export type CityPriceSource = (typeof CITY_PRICE_SOURCES)[number];

export const CITY_ON_FAIL_POLICIES = [
  'return_same_day',
  'retry_next_day',
] as const;
export type CityOnFailPolicy = (typeof CITY_ON_FAIL_POLICIES)[number];

export const CITY_RECEIVED_BY = ['recipient', 'other'] as const;
export type CityReceivedBy = (typeof CITY_RECEIVED_BY)[number];

export const CITY_DELIVERED_VIA = [
  'code',
  'dispatcher_permission',
  'dispatcher_phone',
] as const;
export type CityDeliveredVia = (typeof CITY_DELIVERED_VIA)[number];

/** `fail_reason` → `CancelReason` xaritasi dizaynda («Yetkazilmadi sabablari»). */
export const CITY_FAIL_REASONS = [
  'no_answer',
  'wait_exceeded',
  'refused',
  'cannot_pay',
  'wrong_address',
  'amount_dispute',
  'damaged',
  'other_time',
  'safety',
  'other',
] as const;
export type CityFailReason = (typeof CITY_FAIL_REASONS)[number];

/** `refused` ning ichki sababi (`fail_sub_reason`). */
export const CITY_FAIL_SUB_REASONS = [
  'size_or_model',
  'quality_defect',
  'wrong_item',
  'price_differs',
  'changed_mind',
  'not_ordered',
  'open_check_denied',
] as const;
export type CityFailSubReason = (typeof CITY_FAIL_SUB_REASONS)[number];

export const CITY_CULPRITS = [
  'none',
  'market',
  'courier',
  'elchi',
  'recipient',
] as const;
export type CityCulprit = (typeof CITY_CULPRITS)[number];

/* ─── yon jadvallar ──────────────────────────────────────────────────────── */

export const CITY_PHOTO_KINDS = [
  'pickup_item',
  'pickup_package',
  'pickup_problem',
  'delivery',
  'fail',
  'return',
  'storage_in',
  'storage_out',
  'courier_takeover',
  'permission',
] as const;
export type CityPhotoKind = (typeof CITY_PHOTO_KINDS)[number];

export const CITY_CALL_SOURCES = ['app_tap', 'telephony'] as const;
export type CityCallSource = (typeof CITY_CALL_SOURCES)[number];

export const CITY_CHANGE_KINDS = [
  'address',
  'pin',
  'phone',
  'name',
  'items',
  'cod_decrease',
  'size',
  'service_level',
  'note',
] as const;
export type CityChangeKind = (typeof CITY_CHANGE_KINDS)[number];

export const CITY_CHANGE_STATUSES = [
  'applied',
  'pending_market',
  'rejected',
  'expired',
] as const;
export type CityChangeStatus = (typeof CITY_CHANGE_STATUSES)[number];

/** Do'kon tanlovlari (E-katalog) — izohda E-kod. */
export const CITY_REQUEST_KINDS = [
  'courier_not_found', // E-01
  'pickup_problem', // E-03
  'wait_or_return', // E-09
  'pin_far', // E-10
  'cancel_request', // E-12
  'cod_dispute', // E-15
  'storage_choice', // E-17
  'retry_confirm', // M-16
] as const;
export type CityRequestKind = (typeof CITY_REQUEST_KINDS)[number];

export const CITY_REQUEST_CHANNELS = [
  'telegram',
  'cabinet',
  'dispatcher',
  'default',
] as const;
export type CityRequestChannel = (typeof CITY_REQUEST_CHANNELS)[number];

/** `logistics_schema.city_tariff_version.status` (2 bosqichli, AD-02). */
export const CITY_TARIFF_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type CityTariffStatus = (typeof CITY_TARIFF_STATUSES)[number];

/* ─── chegaralar (dizayn; ilova qatlami tekshiradi) ─────────────────────── */

/** Q7: COD va e'lon qilingan qiymat chegarasi, so'm. */
export const CITY_MAX_DECLARED_VALUE = 5_000_000;
/** Topshirish kodini qayta yuborish — ko'pi bilan. */
export const CITY_HANDOVER_CODE_RESEND_MAX = 3;
/** Topshirish kodini kiritish urinishlari — ko'pi bilan. */
export const CITY_HANDOVER_ATTEMPTS_MAX = 5;
/** Kuzatish arxivi: yopilgandan keyin, kun. */
export const CITY_TRACKING_ARCHIVE_DAYS = 7;
/** `city_order.courier_note` uzunligi (dizaynda [N] — PR-A qarori). */
export const CITY_COURIER_NOTE_MAX = 500;

/* ─── RMQ (PR-B ulaydi) ──────────────────────────────────────────────────── */

/**
 * order-service buyruqlari (`order.city.*`). PR-A da handler YO'Q — nomlar
 * PR-B uchun oldindan qotiriladi (gateway `/tezkor/*` va dispatch-service).
 */
export const TEZKOR_CITY_ORDER_CMD = {
  /** T-01: do'kon buyurtmasi (narx qotiriladi). */
  create: 'order.city.create',
  get: 'order.city.get',
  list: 'order.city.list',
  /** Status o'tishi (versiya bilan, `CityOrderTransitionService`). */
  transition: 'order.city.transition',
  /** T-04: dispatch-service yoki dispetcher biriktiradi. */
  assign: 'order.city.assign',
  /** Bitta buyurtmaning status jurnali. */
  statusLog: 'order.city.status_log',
} as const;

/** logistics-service: T-11 olishda `new → … → waiting` + Tezkor kunlik pochtasi. */
export const TEZKOR_CITY_LOGISTICS_CMD = {
  pickup: 'logistics.city.pickup',
} as const;

/** Outbox hodisalari (T-02 → dispatch_job). */
export const TEZKOR_CITY_ORDER_EVENTS = {
  created: 'city_order.created',
} as const;

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga ham kiritilgan). */
export const TEZKOR_CITY_ORDER_ERROR_CODES = {
  /** 404 — `city_order` qatori yo'q. */
  NOT_FOUND: 'CITY_ORDER_NOT_FOUND',
  /**
   * 409 — optimistik qulf: buyurtmani boshqa amal o'zgartirgan.
   * `current_version`, `city_status` — joriy holat (FE qayta o'qiydi).
   */
  VERSION_CONFLICT: 'CITY_ORDER_VERSION_CONFLICT',
  /** 400 — o'tish uchun majburiy kirish yo'q; `field` (`reason_code` | `gps`). */
  INPUT_REQUIRED: 'CITY_TRANSITION_INPUT_REQUIRED',
} as const;
