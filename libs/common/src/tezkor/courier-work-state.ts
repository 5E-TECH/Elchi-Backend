/**
 * ELCHI TEZKOR — KURYER ISH HOLATI VA COD BLOKI (BE-03 PR-A; texnik dizayn
 * v0.2 «Yordamchi holat mashinalari», K-02, K-12, E-06).
 *
 * Toza modul (DB'siz): `dispatch_schema.courier_state.work_state` o'tishlari
 * va `cod_block_reasons[]` sabablari. dispatch-service smena, tanaffus va
 * (keyingi PR'larda) taklif/biriktirish, SOS, blok shu jadval bo'yicha
 * o'tadi; jadvalda yo'q o'tish — 409
 * `COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED`.
 *
 *   offline ──shift_start──▶ online ⇄ on_order
 *   online | on_order ──break_start──▶ break ──break_end──▶ online | on_order
 *   online | break ──shift_end──▶ offline        (on_order — 409 ACTIVE_ORDERS_EXIST)
 *   har qanday (offline/blocked'dan tashqari) ──sos_opened──▶ emergency
 *   emergency ──sos_closed──▶ online | on_order
 *   har qanday ──block──▶ blocked ──unblock──▶ offline
 *   online ──gps_lost──▶ offline                 (J-02; faol buyurtma/naqd bo'lsa — yo'q)
 */

export const COURIER_WORK_STATES = [
  'offline',
  'online',
  'on_order',
  'break',
  'emergency',
  'blocked',
] as const;
export type CourierWorkState = (typeof COURIER_WORK_STATES)[number];

export const isCourierWorkState = (value: unknown): value is CourierWorkState =>
  typeof value === 'string' &&
  (COURIER_WORK_STATES as readonly string[]).includes(value);

/** Smena ochiq hisoblanadigan holatlar (`courier_state.shift_id` bor). */
export const COURIER_SHIFT_OPEN_STATES: readonly CourierWorkState[] =
  Object.freeze(['online', 'on_order', 'break', 'emergency']);

export const COURIER_WORK_EVENTS = [
  'shift_start',
  'shift_end',
  'order_assigned',
  'orders_cleared',
  'break_start',
  'break_end',
  'sos_opened',
  'sos_closed',
  'block',
  'unblock',
  'gps_lost',
] as const;
export type CourierWorkEvent = (typeof COURIER_WORK_EVENTS)[number];

/** Natija holatini aniqlash uchun kontekst (faol buyurtmalar soni). */
export interface CourierWorkContext {
  /** Tezkor + hub + `returning` — faol buyurtmalar. */
  activeOrders?: number;
}

type Target = CourierWorkState | 'by_orders';

interface CourierWorkRule {
  from: readonly CourierWorkState[];
  /** `by_orders` — faol buyurtma bo'lsa `on_order`, aks holda `online`. */
  to: Target;
  /** Faol buyurtma bo'lsa o'tish taqiqlangan (smenani yopish, J-02). */
  requiresNoActiveOrders?: boolean;
}

export const COURIER_WORK_RULES: Readonly<
  Record<CourierWorkEvent, CourierWorkRule>
> = Object.freeze({
  shift_start: { from: ['offline'], to: 'online' },
  shift_end: {
    from: ['online', 'break'],
    to: 'offline',
    requiresNoActiveOrders: true,
  },
  order_assigned: { from: ['online', 'on_order'], to: 'on_order' },
  orders_cleared: { from: ['on_order'], to: 'online' },
  break_start: { from: ['online', 'on_order'], to: 'break' },
  break_end: { from: ['break'], to: 'by_orders' },
  sos_opened: {
    from: ['online', 'on_order', 'break', 'emergency'],
    to: 'emergency',
  },
  sos_closed: { from: ['emergency'], to: 'by_orders' },
  block: {
    from: ['offline', 'online', 'on_order', 'break', 'emergency', 'blocked'],
    to: 'blocked',
  },
  unblock: { from: ['blocked'], to: 'offline' },
  gps_lost: { from: ['online'], to: 'offline', requiresNoActiveOrders: true },
});

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` da: `from_state`, `event`). */
export const COURIER_WORK_STATE_ERROR_CODES = {
  TRANSITION_NOT_ALLOWED: 'COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED',
  /** Faol buyurtma bor — smena yopilmaydi (`count`). */
  ACTIVE_ORDERS_EXIST: 'ACTIVE_ORDERS_EXIST',
} as const;

export type CourierWorkTransition =
  | { ok: true; from: CourierWorkState; to: CourierWorkState }
  | {
      ok: false;
      code: (typeof COURIER_WORK_STATE_ERROR_CODES)[keyof typeof COURIER_WORK_STATE_ERROR_CODES];
      from: CourierWorkState;
      event: CourierWorkEvent;
      active_orders?: number;
    };

const activeOf = (context?: CourierWorkContext): number => {
  const value = Number(context?.activeOrders ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
};

/**
 * O'tishni tekshiradi va natija holatini qaytaradi (toza; DB'ga yozmaydi).
 * `shift_end` / `gps_lost` faol buyurtmada — `ACTIVE_ORDERS_EXIST`.
 */
export function nextCourierWorkState(
  from: CourierWorkState,
  event: CourierWorkEvent,
  context?: CourierWorkContext,
): CourierWorkTransition {
  const rule = COURIER_WORK_RULES[event];
  const active = activeOf(context);
  if (!rule || !rule.from.includes(from)) {
    if (event === 'shift_end' && from === 'on_order') {
      return {
        ok: false,
        code: COURIER_WORK_STATE_ERROR_CODES.ACTIVE_ORDERS_EXIST,
        from,
        event,
        active_orders: Math.max(active, 1),
      };
    }
    return {
      ok: false,
      code: COURIER_WORK_STATE_ERROR_CODES.TRANSITION_NOT_ALLOWED,
      from,
      event,
    };
  }
  if (rule.requiresNoActiveOrders && active > 0) {
    return {
      ok: false,
      code: COURIER_WORK_STATE_ERROR_CODES.ACTIVE_ORDERS_EXIST,
      from,
      event,
      active_orders: active,
    };
  }
  const to: CourierWorkState =
    rule.to === 'by_orders' ? (active > 0 ? 'on_order' : 'online') : rule.to;
  return { ok: true, from, to };
}

/** O'tish mumkinmi (UI tugmalari va guard'lar uchun qisqa yo'l). */
export const canCourierWorkTransition = (
  from: CourierWorkState,
  event: CourierWorkEvent,
  context?: CourierWorkContext,
): boolean => nextCourierWorkState(from, event, context).ok;

/** Holatdan chiqish mumkin bo'lgan hodisalar (ilova tugmalari). */
export function courierWorkEventsFrom(
  from: CourierWorkState,
): CourierWorkEvent[] {
  return COURIER_WORK_EVENTS.filter((event) =>
    COURIER_WORK_RULES[event].from.includes(from),
  );
}

/** Holatning o'zbekcha nomi (panel va ilova). */
export const COURIER_WORK_STATE_LABELS_UZ: Readonly<
  Record<CourierWorkState, string>
> = Object.freeze({
  offline: 'Smenada emas',
  online: 'Onlayn',
  on_order: 'Buyurtmada',
  break: 'Tanaffusda',
  emergency: 'SOS',
  blocked: 'Bloklangan',
});

/* ─── COD bloki (`courier_state.cod_block_reasons[]`) ─────────────────── */

/**
 * COD (kuryer naqd oladigan) buyurtmalarni to'sadigan sabablar. Bo'sh
 * massiv = COD ruxsat. Pulsiz (`prepaid`, haqni do'kon to'laydi)
 * buyurtmalarga ta'sir qilmaydi; blokni HECH KIM chetlab o'tmaydi
 * (katta dispetcher ham). Ega qarori 2026-12-22: depozitdan ushlanma —
 * `deposit_deficit`, depozit to'ldirilguncha.
 */
export const COURIER_COD_BLOCK_REASONS = [
  /** 21:30 gacha naqd topshirilmadi (J-10). */
  'cash_not_handed',
  /** 10:00 — muddati o'tgan qarz (J-11). */
  'overdue_debt',
  /** Ochiq tafovut akti. */
  'open_discrepancy',
  /** Depozitdan ushlandi — to'ldirilguncha (ega, 2026-12-22). */
  'deposit_deficit',
  /** Depozit to'liq to'lanmagan (Q-05). */
  'deposit_incomplete',
  /** Shtat kuryerida to'liq moddiy javobgarlik shartnomasi yo'q. */
  'no_liability_contract',
] as const;
export type CourierCodBlockReason = (typeof COURIER_COD_BLOCK_REASONS)[number];

export const isCourierCodBlockReason = (
  value: unknown,
): value is CourierCodBlockReason =>
  typeof value === 'string' &&
  (COURIER_COD_BLOCK_REASONS as readonly string[]).includes(value);

export const COURIER_COD_BLOCK_REASON_LABELS_UZ: Readonly<
  Record<CourierCodBlockReason, string>
> = Object.freeze({
  cash_not_handed: 'Naqd pul vaqtida topshirilmagan',
  overdue_debt: "Muddati o'tgan qarz bor",
  open_discrepancy: 'Kassada ochiq tafovut akti bor',
  deposit_deficit: "Depozitdan ushlandi — to'ldirish kerak",
  deposit_incomplete: "Depozit to'liq to'lanmagan",
  no_liability_contract: 'Moddiy javobgarlik shartnomasi imzolanmagan',
});

/**
 * Noma'lum qiymatlarni tashlab, takrorsiz va tartiblangan ro'yxat
 * (`COURIER_COD_BLOCK_REASONS` tartibida) qaytaradi.
 */
export function normalizeCourierCodBlockReasons(
  value: unknown,
): CourierCodBlockReason[] {
  const list = Array.isArray(value) ? value : [];
  const set = new Set(list.filter(isCourierCodBlockReason));
  return COURIER_COD_BLOCK_REASONS.filter((reason) => set.has(reason));
}

/** COD buyurtma olish mumkinmi (bo'sh massiv). */
export const courierCodAllowed = (reasons: unknown): boolean =>
  normalizeCourierCodBlockReasons(reasons).length === 0;

export function addCourierCodBlockReason(
  reasons: unknown,
  reason: CourierCodBlockReason,
): CourierCodBlockReason[] {
  return normalizeCourierCodBlockReasons([
    ...normalizeCourierCodBlockReasons(reasons),
    reason,
  ]);
}

export function removeCourierCodBlockReason(
  reasons: unknown,
  reason: CourierCodBlockReason,
): CourierCodBlockReason[] {
  return normalizeCourierCodBlockReasons(reasons).filter(
    (item) => item !== reason,
  );
}

/**
 * Profildan kelib chiqadigan sabab: shtat kuryeri + javobgarlik shartnomasi
 * yo'q → `no_liability_contract`. `stored` — `courier_state` dagi
 * (finance hodisalari bilan yangilanadigan) sabablar.
 */
export function effectiveCourierCodBlockReasons(input: {
  stored: unknown;
  employmentType?: string | null;
  staffLiabilityContract?: boolean | null;
}): CourierCodBlockReason[] {
  const reasons = normalizeCourierCodBlockReasons(input.stored);
  if (
    input.employmentType === 'staff' &&
    input.staffLiabilityContract !== true
  ) {
    return addCourierCodBlockReason(reasons, 'no_liability_contract');
  }
  return reasons;
}
