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

/**
 * Ro'yxat / son so'rovlaridagi `delivery_mode` filtri (BE-02 PR-B hub
 * himoyasi). `hub` — SUKUT (mavjud hub endpointlari), `city` — faqat Tezkor,
 * `all` — ikkalasi (faqat pul/settlement va pochta a'zolari kabi ichki
 * chaqiruvchilar AYNAN shuni yuboradi).
 */
export const ORDER_LIST_DELIVERY_MODES = ['hub', 'city', 'all'] as const;
export type OrderListDeliveryMode = (typeof ORDER_LIST_DELIVERY_MODES)[number];

/** Noma'lum / bo'sh qiymat — `hub` (xavfsiz sukut: Tezkor sizib chiqmaydi). */
export function normalizeOrderListDeliveryMode(
  value: unknown,
): OrderListDeliveryMode {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (ORDER_LIST_DELIVERY_MODES as readonly string[]).includes(text)
    ? (text as OrderListDeliveryMode)
    : 'hub';
}

/** Filtr sharti; `all` — `null` (shart qo'shilmaydi). */
export function orderListDeliveryModeSql(
  alias: string,
  mode: OrderListDeliveryMode,
): string | null {
  if (mode === 'all') return null;
  return mode === 'city'
    ? cityDeliveryModeSql(alias)
    : hubDeliveryModeSql(alias);
}

/** 409 matni — hub amali (qabul, skan, pochta, biriktirish) Tezkor buyurtmasiga. */
export const CITY_ORDER_HUB_FLOW_FORBIDDEN_MESSAGE =
  'Bu Elchi Tezkor (shahar) buyurtmasi — hub oqimida bu amal bajarilmaydi';

/**
 * Hub mutatsiyasi (qabul, skan, pochtaga qo'shish, kuryerga biriktirish)
 * Tezkor buyurtmasiga urinilganda — `RpcException` / `ConflictException`
 * yuki (409, `CITY_ORDER_HUB_FLOW_FORBIDDEN`, `order_id`).
 */
export function cityOrderHubFlowForbidden(orderId?: string | number | null): {
  statusCode: 409;
  message: string;
  code: 'CITY_ORDER_HUB_FLOW_FORBIDDEN';
  order_id: string | null;
  data: null;
} {
  return {
    statusCode: 409,
    message: CITY_ORDER_HUB_FLOW_FORBIDDEN_MESSAGE,
    code: 'CITY_ORDER_HUB_FLOW_FORBIDDEN',
    order_id:
      orderId === null || orderId === undefined ? null : String(orderId),
    data: null,
  };
}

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

/* ─── RMQ ─────────────────────────────────────────────────────────────── */

/**
 * order-service buyruqlari (`order.city.*`). PR-B: do'kon kabineti
 * (`/tezkor/quote`, `/tezkor/orders*`, `/tezkor/pickup-points*`,
 * `/tezkor/drafts*`). `transition`, `assign`, `status_log` — keyingi
 * epiklar (dispatch, kuryer, dispetcher) uchun band.
 */
export const TEZKOR_CITY_ORDER_CMD = {
  /** M-04: narx (Yandex → zaxira), qisqa muddatli imzolangan `quote_id`. */
  quote: 'order.city.quote',
  /** T-01 → T-02: do'kon buyurtmasi (narx qotiriladi). */
  create: 'order.city.create',
  get: 'order.city.get',
  list: 'order.city.list',
  /** M-14 tahrir; narx o'zgarsa — `city_order_change(pending_market)`. */
  update: 'order.city.update',
  /** Do'kon narx o'zgargan tahrirni tasdiqlaydi / rad etadi. */
  changeConfirm: 'order.city.change_confirm',
  changeReject: 'order.city.change_reject',
  /** T-10: ushlanadigan summa (oldindan ko'rish). */
  cancelPreview: 'order.city.cancel_preview',
  /** T-10: bekor qilish. */
  cancel: 'order.city.cancel',
  /** Status o'tishi (versiya bilan, `CityOrderTransitionService`). */
  transition: 'order.city.transition',
  /**
   * T-04: dispatch-service biriktirdi (taklif qabul qilindi / shtat kuryeri /
   * dispetcher). dispatch outbox'idan (`ORDER`, doimiy) — idempotent.
   */
  assign: 'order.city.assign',
  /** T-05: kuryer «Bajara olmayman» — qidiruvga qaytadi (dispatch outbox'i). */
  unassign: 'order.city.unassign',
  /** T-03: kuryer topilmadi — eskalatsiya (dispatch J-01 outbox'i). */
  escalate: 'order.city.escalate',
  /** Shtat kuryeri «Ko'rdim, boshladim» (`assignment_ack_at`). */
  assignmentAck: 'order.city.assignment_ack',
  /**
   * dispatch uchun buyurtma surati: `order_ids` bo'yicha (holatidan qat'i
   * nazar) yoki `searching`/`escalated` ro'yxati (`after_order_id` kursori).
   * J-01 sverkasi — ishsiz qolgan / bekor qilingan buyurtmalar.
   */
  dispatchSnapshots: 'order.city.dispatch_snapshots',
  /**
   * BE-03 PR-C, qo'lda rejim (DP-09): dispatch-service ishlamaganda gateway
   * dispetcher biriktirishini to'g'ridan-to'g'ri shu yerga yuboradi —
   * order-service transport, limit va blokni identity profili bo'yicha
   * o'zi tekshiradi, T-04 ni qo'llaydi va dispatch'ga
   * `dispatch.city_order.assigned` (tiklanganda solishtirish) yozadi.
   */
  assignManual: 'order.city.assign_manual',
  /** Qo'lda rejim navbati: `searching` + `escalated`, yaratilish vaqti bo'yicha. */
  manualQueue: 'order.city.manual_queue',
  /** Bitta buyurtmaning status jurnali. */
  statusLog: 'order.city.status_log',
  /* M-02 olish nuqtalari */
  pickupPointList: 'order.city.pickup_point_list',
  pickupPointGet: 'order.city.pickup_point_get',
  pickupPointCreate: 'order.city.pickup_point_create',
  pickupPointUpdate: 'order.city.pickup_point_update',
  pickupPointDelete: 'order.city.pickup_point_delete',
  /* M-19 qoralamalar */
  draftList: 'order.city.draft_list',
  draftGet: 'order.city.draft_get',
  draftCreate: 'order.city.draft_create',
  draftUpdate: 'order.city.draft_update',
  draftDelete: 'order.city.draft_delete',
  /** Qoralamani yuborish — `create` bilan bir xil yo'l. */
  draftSubmit: 'order.city.draft_submit',
} as const;

/** logistics-service (`logistics.city.*`). */
export const TEZKOR_CITY_LOGISTICS_CMD = {
  /** T-11 olishda `new → … → waiting` + Tezkor kunlik pochtasi (keyingi epik). */
  pickup: 'logistics.city.pickup',
  /** Narx: faol tarif, xizmat hududi, masofa (Yandex → zaxira jadval → to'g'ri chiziq). */
  quote: 'logistics.city.quote',
} as const;

/** identity-service: do'kon rekvizitlari (`admins.legal_form`, `inn`). */
export const TEZKOR_IDENTITY_CMD = {
  marketRequisites: 'identity.market.tezkor_requisites',
} as const;

/**
 * Outbox hodisalari order → dispatch (`DISPATCH` navbati). `created` —
 * `dispatch_job` ochiladi (`CityDispatchSnapshot` maydonlari bilan; eski
 * hodisada maydon yetishmasa dispatch `dispatchSnapshots` dan o'qiydi),
 * `cancelled` — ish va takliflar bekor, kuryer bo'shatiladi.
 */
export const TEZKOR_CITY_ORDER_EVENTS = {
  /** T-02: qidiruv boshlanadi. */
  created: 'dispatch.city_order.created',
  /** T-10: ish va taklif bekor. */
  cancelled: 'dispatch.city_order.cancelled',
  /**
   * BE-03 PR-C: qo'lda rejimda (dispatch ishlamagan payt) dispetcher
   * order-service orqali biriktirdi — dispatch tiklanganda ish `assigned`,
   * `mode = manual` bo'lib solishtiriladi, kuryer band qilinadi.
   */
  assigned: 'dispatch.city_order.assigned',
} as const;

/**
 * dispatch uchun buyurtma surati (BE-03 PR-B): `dispatch.city_order.created`
 * payload'i va `order.city.dispatch_snapshots` elementi. Pul — so'm.
 */
export interface CityDispatchSnapshot {
  order_id: string;
  market_id: string;
  city_status: string;
  service_level: CityServiceLevel;
  size_class: CitySizeClass;
  pickup_point_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  pickup_district_id: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  dropoff_district_id: string | null;
  payment_method: CityPaymentMethod;
  fee_payer: CityFeePayer;
  /** Kuryer oluvchidan oladigan naqd (tovar + oluvchi to'laydigan haq). */
  cod_amount: number;
  declared_value: number;
  is_food: boolean;
  /** Yo'l masofasi (pickup → dropoff), m. */
  distance_m: number | null;
  /** Yetkazish haqi (tovarsiz), so'm. */
  delivery_fee: number | null;
  created_at: string;
  /** Biriktirilgan kuryer (suratlar RPC'si; hodisada yo'q). */
  assigned_courier_id?: string | null;
}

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
  /**
   * 409 — hub amali (qabul, skan, pochta, biriktirish) Tezkor buyurtmasiga;
   * `order_id` (`cityOrderHubFlowForbidden`).
   */
  HUB_FLOW_FORBIDDEN: 'CITY_ORDER_HUB_FLOW_FORBIDDEN',
  /* ─── PR-B: do'kon kabineti ─── */
  /**
   * 409 — ish vaqti / cut-off / bayram; `reason` (`holiday`,
   * `non_working_day`, `outside_working_hours`, `cutoff`), `draft_allowed`
   * (M-19: qoralama saqlash mumkin).
   */
  CUTOFF_PASSED: 'TEZKOR_CUTOFF_PASSED',
  /** 409 — olish nuqtasi yopiq / tez yopiladi; `reason`, `draft_allowed`. */
  PICKUP_POINT_CLOSED: 'PICKUP_POINT_CLOSED',
  /** 409 — nuqta xizmat hududidan tashqarida; `field` (`pickup` | `dropoff`). */
  OUTSIDE_SERVICE_AREA: 'OUTSIDE_SERVICE_AREA',
  /** 409 — masofa tarifdagi chegaradan uzun; `distance_m`, `max_distance_km`. */
  DISTANCE_TOO_LONG: 'DISTANCE_TOO_LONG',
  /** 409 — COD > chegara; `max`. */
  COD_LIMIT_EXCEEDED: 'COD_LIMIT_EXCEEDED',
  /** 409 — e'lon qilingan qiymat > chegara; `max`. */
  DECLARED_VALUE_LIMIT_EXCEEDED: 'DECLARED_VALUE_LIMIT_EXCEEDED',
  /** 409 — do'kon rekviziti (huquqiy shakl, STIR) yo'q; `field`. */
  MARKET_REQUISITES_PENDING: 'MARKET_REQUISITES_PENDING',
  /** 409 — xizmat (yoki tezkor) pauzada; `scope` (`all` | `express`). */
  SERVICE_PAUSED: 'SERVICE_PAUSED',
  /** 409 — olish nuqtasida faol buyurtma bor (o'chirish / o'chirib qo'yish); `count`. */
  ACTIVE_ORDERS_EXIST: 'ACTIVE_ORDERS_EXIST',
  /** 409 — amaldagi tasdiqlangan tarif yo'q yoki parametrlari noto'g'ri; `field`. */
  TARIFF_NOT_CONFIGURED: 'CITY_TARIFF_NOT_CONFIGURED',
  /** 409 — faol xizmat hududi sozlanmagan. */
  SERVICE_AREA_NOT_CONFIGURED: 'CITY_SERVICE_AREA_NOT_CONFIGURED',
  /**
   * 409 — `quote_id` muddati o'tgan, buzilgan yoki boshqa ma'lumotga tegishli
   * (tarif almashgan); `reason`. FE narxni qayta so'raydi.
   */
  QUOTE_EXPIRED: 'CITY_QUOTE_EXPIRED',
  /** 409 — bu statusda tahrir mumkin emas; `city_status`. */
  NOT_EDITABLE: 'CITY_ORDER_NOT_EDITABLE',
  /** 400 — tovar olingandan keyin COD faqat kamayadi (M-14). */
  COD_INCREASE_NOT_ALLOWED: 'CITY_COD_INCREASE_NOT_ALLOWED',
  /** 409 — tahrir so'rovi kutilmayapti; `status`. */
  CHANGE_NOT_PENDING: 'CITY_ORDER_CHANGE_NOT_PENDING',
  /** 404 — olish nuqtasi topilmadi (yoki boshqa do'konniki / o'chirilgan). */
  PICKUP_POINT_NOT_FOUND: 'PICKUP_POINT_NOT_FOUND',
  /** 409 — olish nuqtasi o'chirib qo'yilgan (`is_active = false`). */
  PICKUP_POINT_INACTIVE: 'PICKUP_POINT_INACTIVE',
  /** 404 — qoralama topilmadi. */
  DRAFT_NOT_FOUND: 'CITY_DRAFT_NOT_FOUND',
  /** 409 — qoralama allaqachon yuborilgan; `order_id`. */
  DRAFT_SUBMITTED: 'CITY_DRAFT_ALREADY_SUBMITTED',
} as const;
