import { Order_status } from '../../enums';

/**
 * ELCHI TEZKOR — `city_order.city_status` STATUS MASHINASI (BE-02 PR-A).
 *
 * Manba: texnik dizayn v0.2 «Statuslar va Elchi oqimiga ulanish» (jonli
 * hujjat, 2026-12-22 ega qarori bilan): 16 ta status, o'tishlar T-01…T-27.
 * Tezkor buyurtmasining TO'LIQ hayot sikli shu yerda yuradi; Elchi'ning
 * `orders.status` i faqat pul nuqtalarida o'zgaradi (`orderStatusEffect`):
 * olishda `waiting`, topshirishda `sellOrder`, yetkazilmaganda `cancelOrder`,
 * qaytarilganda `markReturnedToMarket`, moliya tuzatishida `rollback_waiting`.
 *
 * Bu modul SOF (DB'siz, Nest'siz): jadval + tekshiruv. Atomik qo'llash —
 * order-service `city/city-order-transition.service.ts` (optimistik qulf
 * `city_order.version` + `city_order_status_log` bitta tranzaksiyada).
 * DB'dagi CHECK ro'yxati — migratsiya 1716000000306 (spec tengligini
 * tekshiradi).
 */
export enum CityStatus {
  /** Narx tasdiqlandi, buyurtma yaratildi; qayta urinishda — do'kon tasdig'ini kutadi. */
  CREATED = 'created',
  /** Avtomatik qidiruv. */
  SEARCHING = 'searching',
  /** Eskalatsiya chegarasi o'tdi; dispetcherda, qidiruv 8 km da davom etadi. */
  ESCALATED = 'escalated',
  /** Kuryer biriktirildi, olishga ketmoqda (`orders.courier_id` hali NULL). */
  ASSIGNED = 'assigned',
  /** Kuryer olish nuqtasida (kutish shu statusda). */
  AT_PICKUP = 'at_pickup',
  /** Kuryer bo'shatildi; do'kon tuzatadi yoki bekor qiladi. */
  PICKUP_FAILED = 'pickup_failed',
  /** Tovar kuryerda. */
  PICKED_UP = 'picked_up',
  /** Kuryer oluvchi oldida; bepul kutish 10 daqiqa. */
  AT_DROPOFF = 'at_dropoff',
  /** Topshirildi (terminal; faqat moliya tuzatishi T-26 qaytaradi). */
  DELIVERED = 'delivered',
  /** Yetkazilmadi; tizim keyingi qadamni tanlaydi (T-17 / T-20). */
  FAILED = 'failed',
  /** Do'konga qaytarilmoqda; kuryer uchun faol buyurtma. */
  RETURNING = 'returning',
  /** Do'kon qaytarish PIN'i bilan qabul qildi (terminal). */
  RETURNED = 'returned',
  /** Filial omborida (pilotda — HQ ombori). */
  IN_STORAGE = 'in_storage',
  /** Tovar olinmasdan bekor qilindi (terminal). */
  CANCELLED = 'cancelled',
  /** Hodisa ochilgan yoki 30 kunlik dalolatnoma (terminal). */
  LOST = 'lost',
  /**
   * Qayta yetkazish YANGI buyurtma R bilan yurdi: R kuryeri tovarni
   * filialdan oldi, eski buyurtma yopildi (terminal, T-27; ega 2026-12-22).
   */
  REPLACED = 'replaced',
}

/** Dizayndagi tartib (1…16). */
export const CITY_STATUSES: readonly CityStatus[] = Object.freeze([
  CityStatus.CREATED,
  CityStatus.SEARCHING,
  CityStatus.ESCALATED,
  CityStatus.ASSIGNED,
  CityStatus.AT_PICKUP,
  CityStatus.PICKUP_FAILED,
  CityStatus.PICKED_UP,
  CityStatus.AT_DROPOFF,
  CityStatus.DELIVERED,
  CityStatus.FAILED,
  CityStatus.RETURNING,
  CityStatus.RETURNED,
  CityStatus.IN_STORAGE,
  CityStatus.CANCELLED,
  CityStatus.LOST,
  CityStatus.REPLACED,
]);

export const isCityStatus = (value: unknown): value is CityStatus =>
  typeof value === 'string' &&
  (CITY_STATUSES as readonly string[]).includes(value);

/**
 * Terminal statuslar — `city_order.closed_at` qo'yiladi (DB CHECK). Ulardan
 * yagona chiqish: `delivered → at_dropoff` (T-26, moliya tuzatishi).
 */
export const CITY_TERMINAL_STATUSES: readonly CityStatus[] = Object.freeze([
  CityStatus.DELIVERED,
  CityStatus.RETURNED,
  CityStatus.CANCELLED,
  CityStatus.LOST,
  CityStatus.REPLACED,
]);

export const isCityTerminalStatus = (status: CityStatus): boolean =>
  CITY_TERMINAL_STATUSES.includes(status);

/**
 * O'tishni bajaruvchi (status jurnalidagi `actor_role`). `system` — fon
 * ishlari va ichki zanjirlar (J-01, J-16, J-17, T-16 → T-17 …). Qolganlari
 * `Roles` qiymatlari bilan bir xil satr. `senior_dispatcher` dispetcher
 * qila oladigan hamma o'tishni qiladi.
 */
export const CITY_ACTOR_ROLES = [
  'system',
  'market',
  'courier',
  'dispatcher',
  'senior_dispatcher',
  'finance',
  'branch_cashier',
] as const;
export type CityActorRole = (typeof CITY_ACTOR_ROLES)[number];

export const isCityActorRole = (value: unknown): value is CityActorRole =>
  typeof value === 'string' &&
  (CITY_ACTOR_ROLES as readonly string[]).includes(value);

/**
 * O'tish uchun kerak bo'ladigan kirishlar (METAMA'LUMOT — PR-B endpointlari
 * tekshiradi). PR-A qo'llovchisi faqat `reason` (har aktor) va `gps`
 * (faqat kuryer aktori) ni majburlaydi — `requiredCityTransitionInputs`.
 *
 *  - `reason` — sabab kodi yoki izoh;
 *  - `gps` — kuryer joylashuvi (server geozona tekshiruvi);
 *  - `photo` — surat (`city_order_photo`);
 *  - `code` — olish PIN / yorliq QR, 4 xonali topshirish kodi yoki qaytarish PIN'i;
 *  - `price_confirmed` — do'kon yangi narxni tasdiqlagan;
 *  - `incident` — ochilgan hodisa raqami (`tezkor_incident`);
 *  - `approval` — 2 bosqichli tasdiq (`approval_request`).
 */
export const CITY_TRANSITION_INPUTS = [
  'reason',
  'gps',
  'photo',
  'code',
  'price_confirmed',
  'incident',
  'approval',
] as const;
export type CityTransitionInput = (typeof CITY_TRANSITION_INPUTS)[number];

/**
 * O'tishning `orders.status` ga ta'siri — qaysi Elchi metodi chaqiriladi
 * (PR-B). `null` — `orders.status` o'zgarmaydi.
 */
export type CityOrderStatusEffect =
  /** `logistics.city.pickup`: `new → … → waiting`, `orders.courier_id`. */
  | 'city_pickup'
  /** `sellOrder` → `sold` / `paid`. */
  | 'sell'
  /** `cancelOrder` → `cancelled` (faqat `orders.status = waiting` bo'lsa). */
  | 'cancel'
  /** `cancelPreDeliveryOrder` → `cancelled` (`orders.status = new`). */
  | 'cancel_pre_delivery'
  /** `markReturnedToMarket` → `returned_to_market`. */
  | 'mark_returned_to_market'
  /** `order.rollback_waiting` → `waiting`. */
  | 'rollback_waiting';

export const CITY_TRANSITION_IDS = [
  'T-01',
  'T-02',
  'T-03',
  'T-04',
  'T-05',
  'T-06',
  'T-07',
  'T-08',
  'T-09',
  'T-10',
  'T-11',
  'T-12',
  'T-13',
  'T-14',
  'T-15',
  'T-16',
  'T-17',
  'T-18',
  'T-19',
  'T-20',
  'T-21',
  'T-22',
  'T-23',
  'T-24',
  'T-25',
  'T-26',
  'T-27',
] as const;
export type CityTransitionId = (typeof CITY_TRANSITION_IDS)[number];

export const isCityTransitionId = (value: unknown): value is CityTransitionId =>
  typeof value === 'string' &&
  (CITY_TRANSITION_IDS as readonly string[]).includes(value);

export interface CityTransitionDef {
  id: CityTransitionId;
  /** `null` — buyurtma yaratilishi (T-01). */
  from: readonly (CityStatus | null)[];
  to: CityStatus;
  actors: readonly CityActorRole[];
  requires: readonly CityTransitionInput[];
  orderStatusEffect: CityOrderStatusEffect | null;
  /**
   * O'tishdan OLDIN `orders.status` qaysi bo'lishi shart (metama'lumot,
   * PR-B tekshiradi). Bo'sh — shart yo'q.
   */
  orderStatusGuard: readonly Order_status[];
  /** Qisqa izoh (dizayndagi «Kim / trigger»). */
  note: string;
}

const S = CityStatus;
const DISPATCH: readonly CityActorRole[] = ['dispatcher', 'senior_dispatcher'];

const def = (
  id: CityTransitionId,
  from: readonly (CityStatus | null)[],
  to: CityStatus,
  actors: readonly CityActorRole[],
  note: string,
  extra: {
    requires?: readonly CityTransitionInput[];
    effect?: CityOrderStatusEffect;
    guard?: readonly Order_status[];
  } = {},
): CityTransitionDef =>
  Object.freeze({
    id,
    from: Object.freeze([...from]),
    to,
    actors: Object.freeze([...actors]),
    requires: Object.freeze([...(extra.requires ?? [])]),
    orderStatusEffect: extra.effect ?? null,
    orderStatusGuard: Object.freeze([...(extra.guard ?? [])]),
    note,
  });

/**
 * O'tishlar jadvali T-01…T-27 (jonli dizayn, 2026-12-23 holati). Jadvalda
 * yo'q (from, to, aktor) — `409 CITY_STATUS_TRANSITION_NOT_ALLOWED`.
 *
 * Bir xil (from, to) juftligi ikki o'tishda: `in_storage → lost` — T-24
 * (tizim, 30 kun) va T-25 (hodisa). Aktor bo'yicha ajraladi; tizim uchun
 * aniq o'tish kerak bo'lsa `transitionId` beriladi.
 */
export const CITY_TRANSITIONS: readonly CityTransitionDef[] = Object.freeze([
  def(
    'T-01',
    [null],
    S.CREATED,
    ['market', 'system'],
    "Do'kon POST /tezkor/orders; tizim J-16 (qayta yetkazish buyurtmasi R)",
  ),
  def(
    'T-02',
    [S.CREATED],
    S.SEARCHING,
    ['system', 'market'],
    "Tizim darhol; R da — do'kon tasdig'i yoki muddat o'tishi",
  ),
  def(
    'T-03',
    [S.SEARCHING],
    S.ESCALATED,
    ['system'],
    'Tizim (J-01): eskalatsiya chegarasi',
  ),
  def(
    'T-04',
    [S.SEARCHING, S.ESCALATED],
    S.ASSIGNED,
    ['courier', 'system', ...DISPATCH],
    'Kuryer taklifni qabul qildi; tizim (shtat); dispetcher',
  ),
  def(
    'T-05',
    [S.ASSIGNED],
    S.SEARCHING,
    // `system` — J-02 (E-05): aloqa yo'q kuryerdan tovar olinmagan buyurtma
    // avtomatik olinadi (BE-03 PR-C).
    ['courier', 'system', ...DISPATCH],
    'Kuryer «Bajara olmayman»; dispetcher biriktirishni olib tashladi; tizim (J-02, E-05)',
    { requires: ['reason'] },
  ),
  def(
    'T-06',
    [S.ASSIGNED],
    S.AT_PICKUP,
    ['courier', ...DISPATCH],
    "Kuryer «Do'kondaman» (≤ 300 m; aks holda dispetcher geozona tasdig'i)",
    { requires: ['gps'] },
  ),
  def(
    'T-07',
    [S.AT_PICKUP],
    S.SEARCHING,
    ['courier', ...DISPATCH],
    'Kuryer pullik kutishdan keyin voz kechdi; dispetcher «tovar tayyor emas»',
  ),
  def(
    'T-08',
    [S.AT_PICKUP],
    S.PICKUP_FAILED,
    [...DISPATCH],
    "Kuryer «Olishda muammo» → dispetcher bo'shatadi",
    { requires: ['reason', 'photo'] },
  ),
  def(
    'T-09',
    [S.PICKUP_FAILED],
    S.SEARCHING,
    ['market'],
    "Do'kon tuzatdi (o'lcham yoki narxni tasdiqladi)",
    { requires: ['price_confirmed'] },
  ),
  def(
    'T-10',
    [
      S.CREATED,
      S.SEARCHING,
      S.ESCALATED,
      S.ASSIGNED,
      S.AT_PICKUP,
      S.PICKUP_FAILED,
    ],
    S.CANCELLED,
    ['market', ...DISPATCH],
    "Do'kon yoki dispetcher bekor qildi (tovar olinmagan)",
    {
      requires: ['reason'],
      effect: 'cancel_pre_delivery',
      guard: [Order_status.NEW],
    },
  ),
  def(
    'T-11',
    [S.AT_PICKUP],
    S.PICKED_UP,
    ['courier'],
    'Kuryer: yorliq QR yoki 6 xonali olish PIN + tovar va qadoq surati',
    {
      requires: ['gps', 'photo', 'code'],
      effect: 'city_pickup',
      guard: [Order_status.NEW],
    },
  ),
  def(
    'T-12',
    [S.IN_STORAGE],
    S.PICKED_UP,
    ['courier', 'branch_cashier'],
    "Filialdan olib chiqish: do'konga qaytarib olib kelish (→ T-18) yoki T-22 dan keyin yetkazishni davom ettirish (E-07)",
    { requires: ['photo', 'code'] },
  ),
  def(
    'T-13',
    [S.PICKED_UP],
    S.PICKED_UP,
    ['courier', ...DISPATCH],
    "Kuryer almashdi (K-16, E-07): yangi kuryer QR + surat; status o'zgarmaydi",
    { requires: ['photo', 'code'] },
  ),
  def(
    'T-14',
    [S.PICKED_UP],
    S.AT_DROPOFF,
    ['courier', ...DISPATCH],
    "Kuryer «Yetib keldim» (≤ 300 m; aks holda dispetcher tasdig'i)",
    { requires: ['gps'], guard: [Order_status.WAITING] },
  ),
  def(
    'T-15',
    [S.AT_DROPOFF],
    S.DELIVERED,
    ['courier', ...DISPATCH],
    'Topshirildi: 4 xonali kod yoki dispetcherning bir martalik ruxsati (E-14)',
    {
      requires: ['gps', 'code'],
      effect: 'sell',
      guard: [Order_status.WAITING],
    },
  ),
  def(
    'T-16',
    [S.AT_DROPOFF, S.PICKED_UP],
    S.FAILED,
    ['courier', ...DISPATCH],
    "Kuryer «Yetkazilmadi»; shartlar bajarilmasa — dispetcher tasdig'i («xavfsizlik» da surat ixtiyoriy)",
    {
      requires: ['reason', 'photo', 'gps'],
      effect: 'cancel',
      guard: [Order_status.WAITING],
    },
  ),
  def(
    'T-17',
    [S.FAILED],
    S.RETURNING,
    ['system'],
    'Tizim: shu kuni qaytarish (on_fail / sabab / qayta urinish bo‘lgan)',
  ),
  def(
    'T-18',
    [S.PICKED_UP, S.AT_DROPOFF],
    S.RETURNING,
    ['market', 'system', ...DISPATCH],
    "Do'kon «Qaytarishni so'rash», E-12 qarori; T-12 dan keyin qaytarib olib kelish",
    { effect: 'cancel' },
  ),
  def(
    'T-19',
    [S.RETURNING],
    S.RETURNED,
    ['courier'],
    "Kuryer olish nuqtasida: xodim aytgan 6 xonali qaytarish PIN'i + surat",
    {
      requires: ['code', 'photo', 'gps'],
      effect: 'mark_returned_to_market',
      guard: [Order_status.CANCELLED],
    },
  ),
  def(
    'T-20',
    [S.FAILED],
    S.IN_STORAGE,
    ['branch_cashier'],
    'Ertangi qayta urinish: kuryer filialga topshiradi, kassir QR va surat bilan qabul qiladi',
    { requires: ['photo'] },
  ),
  def(
    'T-21',
    [S.RETURNING],
    S.IN_STORAGE,
    ['branch_cashier'],
    "Qaytarib bo'lmadi: kuryer filialga topshiradi, kassir qabul qiladi",
    { requires: ['photo'] },
  ),
  def(
    'T-22',
    [S.PICKED_UP],
    S.IN_STORAGE,
    ['branch_cashier', ...DISPATCH],
    'Dispetcher «Filialga topshirish» (K-16, E-07); orders.status waiting qoladi',
    { requires: ['photo'], guard: [Order_status.WAITING] },
  ),
  def(
    'T-23',
    [S.IN_STORAGE],
    S.RETURNED,
    ['branch_cashier'],
    "Filial kassiri: do'kon vakili 6 xonali PIN'ni aytdi",
    { requires: ['code'], effect: 'mark_returned_to_market' },
  ),
  def(
    'T-24',
    [S.IN_STORAGE],
    S.LOST,
    ['system'],
    '30 kun olib ketilmagan (J-17): dalolatnoma',
  ),
  def(
    'T-25',
    [S.PICKED_UP, S.AT_DROPOFF, S.RETURNING, S.IN_STORAGE],
    S.LOST,
    ['finance', 'system', ...DISPATCH],
    'Hodisa ochildi (dispetcher/moliya); E-05 da [N] soatdan keyin tizim',
    { requires: ['reason', 'incident'] },
  ),
  def(
    'T-26',
    [S.DELIVERED],
    S.AT_DROPOFF,
    ['finance'],
    'Moliya tuzatishi (MO-10), 2 bosqichli tasdiq, T+1 reestrga kirguncha',
    { requires: ['reason', 'approval'], effect: 'rollback_waiting' },
  ),
  def(
    'T-27',
    [S.IN_STORAGE],
    S.REPLACED,
    ['system'],
    'Qayta yetkazish R ning T-11 i: R kuryeri tovarni filialdan oldi, eski buyurtma yopiladi',
    { guard: [Order_status.CANCELLED] },
  ),
]);

export const CITY_TRANSITIONS_BY_ID: Readonly<
  Record<CityTransitionId, CityTransitionDef>
> = Object.freeze(
  Object.fromEntries(CITY_TRANSITIONS.map((item) => [item.id, item])) as Record<
    CityTransitionId,
    CityTransitionDef
  >,
);

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga ham kiritilgan). */
export const CITY_STATUS_ERROR_CODES = {
  /** 409 — (from, to, aktor) jadvalda yo'q; `from_status`, `to_status`. */
  TRANSITION_NOT_ALLOWED: 'CITY_STATUS_TRANSITION_NOT_ALLOWED',
} as const;

/**
 * Domen xatosi (Nest'siz). Servis uni `RpcException({ statusCode: 409,
 * code, from_status, to_status })` ga aylantiradi — `toRpcError()`.
 */
export class CityStatusTransitionError extends Error {
  readonly statusCode = 409;
  readonly code = CITY_STATUS_ERROR_CODES.TRANSITION_NOT_ALLOWED;

  constructor(
    readonly fromStatus: CityStatus | null,
    readonly toStatus: CityStatus,
    readonly actor: string,
    /** `transition` — jadvalda yo'q; `actor` — o'tish bor, bu aktorga emas. */
    readonly reason: 'transition' | 'actor',
  ) {
    super(
      reason === 'actor'
        ? `«${fromStatus ?? '—'} → ${toStatus}» o'tishini «${actor}» bajara olmaydi`
        : `«${fromStatus ?? '—'} → ${toStatus}» o'tishi ruxsat etilmagan`,
    );
    this.name = 'CityStatusTransitionError';
  }

  toRpcError(): {
    statusCode: number;
    message: string;
    data: null;
    code: string;
    from_status: string | null;
    to_status: string;
  } {
    return {
      statusCode: this.statusCode,
      message: this.message,
      data: null,
      code: this.code,
      from_status: this.fromStatus,
      to_status: this.toStatus,
    };
  }
}

/** (from, to) bo'yicha jadvaldagi o'tishlar (aktorga qaramay). */
export function findCityTransitions(
  from: CityStatus | null,
  to: CityStatus,
): CityTransitionDef[] {
  return CITY_TRANSITIONS.filter(
    (item) => item.to === to && item.from.includes(from),
  );
}

/**
 * O'tish ruxsat etilganmi — topilgan o'tishni qaytaradi, aks holda
 * `CityStatusTransitionError` (409). `transitionId` berilsa — faqat shu
 * o'tish (masalan T-24 / T-25 ni aniq tanlash).
 */
export function assertCityTransition(
  from: CityStatus | null,
  to: CityStatus,
  actorRole: string,
  transitionId?: CityTransitionId,
): CityTransitionDef {
  const candidates = findCityTransitions(from, to).filter(
    (item) => transitionId === undefined || item.id === transitionId,
  );
  if (candidates.length === 0) {
    throw new CityStatusTransitionError(from, to, actorRole, 'transition');
  }
  const allowed = candidates.find((item) =>
    (item.actors as readonly string[]).includes(actorRole),
  );
  if (!allowed) {
    throw new CityStatusTransitionError(from, to, actorRole, 'actor');
  }
  return allowed;
}

export function canCityTransition(
  from: CityStatus | null,
  to: CityStatus,
  actorRole: string,
  transitionId?: CityTransitionId,
): boolean {
  try {
    assertCityTransition(from, to, actorRole, transitionId);
    return true;
  } catch (error) {
    if (error instanceof CityStatusTransitionError) return false;
    throw error;
  }
}

/** Shu statusdan aktor bajara oladigan o'tishlar (UI tugmalari, PR-B). */
export function cityTransitionsFrom(
  from: CityStatus,
  actorRole?: string,
): CityTransitionDef[] {
  return CITY_TRANSITIONS.filter(
    (item) =>
      item.from.includes(from) &&
      (actorRole === undefined ||
        (item.actors as readonly string[]).includes(actorRole)),
  );
}

/**
 * Qo'llovchi majburlaydigan kirishlar: `reason` — har aktor; `gps` — faqat
 * kuryer (dispetcher tasdig'i va tizim zanjirlari GPS'siz). Qolganlari
 * (`photo`, `code`, …) — PR-B endpointlari tekshiradi.
 */
export function requiredCityTransitionInputs(
  transition: CityTransitionDef,
  actorRole: string,
): CityTransitionInput[] {
  return transition.requires.filter(
    (input) =>
      input === 'reason' || (input === 'gps' && actorRole === 'courier'),
  );
}

/**
 * `city_status` ga mos keladigan `orders.status` qiymatlari (dizayn
 * jadvali). `null` — cheklanmagan (`lost`: `orders.status` o'zgarmaydi,
 * pul hodisa qarori orqali, Q-09).
 *
 * Dizayn noaniq joylar (hujjatlangan qaror):
 *  - `picked_up`: odatda `waiting`; lekin `in_storage` (`failed`/`returning`
 *    dan, `cancelled`) → T-12 «qaytarib olib kelish» yo'lida `cancelled`
 *    QOLADI (keyin T-18 → `returning`, T-19 → `returned_to_market`).
 *  - `in_storage`: `failed`/`returning` dan — `cancelled`, `picked_up` dan
 *    (T-22) — `waiting`.
 *  - `at_dropoff`: T-26 dan keyin ham `waiting` (`rollback_waiting`).
 *  - `replaced`: eski buyurtma `cancelled` da qoladi (T-27 o'zgartirmaydi).
 */
export const CITY_STATUS_ORDER_STATUSES: Readonly<
  Record<CityStatus, readonly Order_status[] | null>
> = Object.freeze({
  [S.CREATED]: [Order_status.NEW],
  [S.SEARCHING]: [Order_status.NEW],
  [S.ESCALATED]: [Order_status.NEW],
  [S.ASSIGNED]: [Order_status.NEW],
  [S.AT_PICKUP]: [Order_status.NEW],
  [S.PICKUP_FAILED]: [Order_status.NEW],
  [S.PICKED_UP]: [Order_status.WAITING, Order_status.CANCELLED],
  [S.AT_DROPOFF]: [Order_status.WAITING],
  // `partly_paid` — MVP'da yo'q (qisman topshirish 2-bosqichda).
  [S.DELIVERED]: [Order_status.SOLD, Order_status.PAID],
  [S.FAILED]: [Order_status.CANCELLED],
  [S.RETURNING]: [Order_status.CANCELLED],
  [S.RETURNED]: [Order_status.RETURNED_TO_MARKET],
  [S.IN_STORAGE]: [Order_status.CANCELLED, Order_status.WAITING],
  [S.CANCELLED]: [Order_status.CANCELLED],
  [S.LOST]: null,
  [S.REPLACED]: [Order_status.CANCELLED],
});

/** `orders.status` shu `city_status` ga mosmi (solishtiruv, monitoring). */
export function isOrderStatusConsistentWithCity(
  cityStatus: CityStatus,
  orderStatus: string,
): boolean {
  const allowed = CITY_STATUS_ORDER_STATUSES[cityStatus];
  return (
    allowed === null || (allowed as readonly string[]).includes(orderStatus)
  );
}
