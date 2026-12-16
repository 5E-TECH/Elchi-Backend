import { Order_status, Roles as RoleEnum } from '@app/common';

/**
 * Ega (2026-11-27 / 2026-12-07) — HQ marketga to'laganmi-yo'qmi kuryer va
 * filial xodimlarining ishi EMAS va ularga KO'RINMAYDI: ular uchun
 * `paid` / `partly_paid` buyurtma — `sold` («Sotilgan»). O'rniga ular o'z
 * pulini ko'radi (`handover` maydoni, kassa tarkibi).
 *
 * Kimga: KURYER, MENEJER, FILIAL, REGISTRATOR — superadmin/admin bo'lmasa va
 * market tomoni (market, market operatori) bo'lmasa. Market o'z to'lovini
 * ko'rishi kerak — unga tegilmaydi.
 *
 * Nimaga (QIYMAT bo'yicha, faqat `paid` / `partly_paid` → `sold`):
 *   • `status` — FAQAT buyurtma qatorida (pochta, paket, tasdiq, hisob-kitob
 *     qatorlarining `status` i boshqa enum — tegilmaydi);
 *   • `order_status`, `replacement_order_status`, `from_status`, `to_status`
 *     — istalgan joyda (bu kalitlar faqat buyurtma holati);
 *   • tracking hodisasidagi `old_value.status` / `new_value.status`.
 * `payment_status` (mijozning onlayn to'lovi) — boshqa ma'no, tegilmaydi.
 */
const MASK_ROLES: readonly string[] = [
  RoleEnum.COURIER,
  RoleEnum.MANAGER,
  RoleEnum.BRANCH,
  RoleEnum.REGISTRATOR,
];
const UNMASKED_ROLES: readonly string[] = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.MARKET,
  RoleEnum.MARKET_OPERATOR,
];

const MASKED_STATUSES: ReadonlySet<string> = new Set([
  Order_status.PAID,
  Order_status.PARTLY_PAID,
]);
const SOLD = Order_status.SOLD;

const ANYWHERE_KEYS: ReadonlySet<string> = new Set([
  // Ega 2026-12-16: ko'rsatish holati ham niqoblanadi (`paid` → `sold`).
  'display_status',
  'displayStatus',
  'order_status',
  'orderStatus',
  'replacement_order_status',
  'replacementOrderStatus',
  'from_status',
  'fromStatus',
  'to_status',
  'toStatus',
]);
/** Buyurtma qatorini tanish belgilari (`status` faqat shunday obyektda). */
const ORDER_ROW_KEYS: readonly string[] = [
  'market_id',
  'marketId',
  'total_price',
  'totalPrice',
  'where_deliver',
  'whereDeliver',
  'qr_code_token',
  'order_number',
];
const MAX_DEPTH = 12;
const MASKED_DESCRIPTIONS: ReadonlySet<string> = new Set([
  "Buyurtma to'landi",
  'Buyurtma qisman sotildi',
]);

const normalizeRoles = (roles: unknown): string[] =>
  (Array.isArray(roles) ? roles : [])
    .map((role) =>
      String(role ?? '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);

/** Shu rollar uchun market to'lovi holati yashiriladimi. */
export function shouldMaskMarketPayment(roles: unknown): boolean {
  const normalized = normalizeRoles(roles);
  return (
    normalized.some((role) => MASK_ROLES.includes(role)) &&
    !normalized.some((role) => UNMASKED_ROLES.includes(role))
  );
}

/** Bitta holat qiymati (kuryer/filial ko'rinishi). */
export function maskOrderStatusValue(value: unknown): unknown {
  return typeof value === 'string' && MASKED_STATUSES.has(value) ? SOLD : value;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const isOrderRow = (value: Record<string, unknown>): boolean =>
  ORDER_ROW_KEYS.some((key) => key in value);

function maskValue(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const masked = maskValue(item, depth + 1);
      changed = changed || masked !== item;
      return masked;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;
  const orderRow = isOrderRow(value);
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    let result: unknown;
    if (ANYWHERE_KEYS.has(key) || (orderRow && key === 'status')) {
      result = maskOrderStatusValue(nested);
    } else if (
      (key === 'old_value' || key === 'new_value') &&
      isPlainObject(nested) &&
      'status' in nested
    ) {
      // Tracking hodisasi: `{ status }` snapshoti.
      const status = maskOrderStatusValue(nested.status);
      result =
        status === nested.status
          ? maskValue(nested, depth + 1)
          : { ...(maskValue(nested, depth + 1) as object), status };
    } else {
      result = maskValue(nested, depth + 1);
    }
    changed = changed || result !== nested;
    next[key] = result;
  }
  return changed ? next : value;
}

/**
 * Javobdagi buyurtma holatlarini rol uchun niqoblaydi. Niqoblanmaydigan
 * rol yoki o'zgarish yo'q — ASL javob (copy-on-write).
 */
export function maskMarketPaymentStatus<T>(roles: unknown, payload: T): T {
  if (!shouldMaskMarketPayment(roles)) return payload;
  return maskValue(payload, 0) as T;
}

/**
 * Status filtri (GET /orders va o'xshashlar): niqoblangan rol uchun `sold`,
 * `paid`, `partly_paid` dan biri so'ralsa — uchalasi (ular uchun bitta
 * «Sotilgan» holati). Boshqa holatlar o'zgarmaydi. Bo'sh — bo'sh.
 */
export function expandMaskedStatusFilter(
  roles: unknown,
  statuses: string[] | undefined,
): string[] | undefined {
  if (!statuses?.length || !shouldMaskMarketPayment(roles)) return statuses;
  const set = new Set(statuses);
  if ([SOLD, ...MASKED_STATUSES].some((status) => set.has(status))) {
    set.add(SOLD);
    for (const status of MASKED_STATUSES) set.add(status);
  }
  return [...set];
}

/**
 * Tracking hodisalari: niqobdan keyin `sold → sold` bo'lib qoladigan hodisa
 * (HQ marketga to'lagani yoki to'lov qaytarilgani — sold ↔ paid ↔
 * partly_paid) olib tashlanadi; qolganlarida holatlar va `paid` /
 * `partly_paid` amali `sold` ga, «Buyurtma to'landi» tavsifi «Buyurtma
 * sotildi» ga.
 */
export function maskTrackingEvents<T>(roles: unknown, payload: T): T {
  if (!shouldMaskMarketPayment(roles)) return payload;
  const maskEvents = (events: unknown[]): unknown[] =>
    events
      .filter((event) => {
        if (!isPlainObject(event)) return true;
        const from = event.from_status ?? (event.old_value as any)?.status;
        const to = event.to_status ?? (event.new_value as any)?.status;
        const touchesMarket =
          (typeof from === 'string' && MASKED_STATUSES.has(from)) ||
          (typeof to === 'string' && MASKED_STATUSES.has(to));
        return !(
          touchesMarket &&
          maskOrderStatusValue(from) === SOLD &&
          maskOrderStatusValue(to) === SOLD
        );
      })
      .map((event) => {
        if (!isPlainObject(event)) return event;
        const masked = maskValue(event, 0) as Record<string, unknown>;
        const action = masked.action;
        const actionMasked =
          typeof action === 'string' && MASKED_STATUSES.has(action);
        // `inferTrackingAction` ning standart tavsiflari (order-custody):
        // paid — «Buyurtma to'landi», partly_paid — «Buyurtma qisman sotildi».
        const descMasked =
          actionMasked &&
          typeof masked.description === 'string' &&
          MASKED_DESCRIPTIONS.has(masked.description);
        if (!actionMasked && masked === event) return event;
        return {
          ...masked,
          ...(actionMasked ? { action: SOLD } : {}),
          ...(descMasked ? { description: 'Buyurtma sotildi' } : {}),
        };
      });
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > 4) return value;
    if (Array.isArray(value)) return maskEvents(value);
    if (isPlainObject(value)) {
      const next: Record<string, unknown> = {};
      let changed = false;
      for (const [key, nested] of Object.entries(value)) {
        const result =
          key === 'data' || key === 'items' || key === 'events'
            ? visit(nested, depth + 1)
            : nested;
        changed = changed || result !== nested;
        next[key] = result;
      }
      return changed ? next : value;
    }
    return value;
  };
  return visit(payload, 0) as T;
}

const SETTLEMENT_MARKET_STAGE_KEYS: ReadonlySet<string> = new Set([
  'hq_to_market_at',
  'hqToMarketAt',
  'hq_to_market_by',
  'hqToMarketBy',
]);

/**
 * `GET /orders/:id/settlement` (hisob-kitob qatori): niqoblangan rol uchun
 * market bosqichi yo'q — `market_settled` → `branch_settled` (pul HQ'ga
 * yetgan; HQ ↔ market — HQ ishi), `hq_to_market_at/_by` olib tashlanadi.
 */
export function maskSettlementView<T>(roles: unknown, payload: T): T {
  if (!shouldMaskMarketPayment(roles)) return payload;
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return value;
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const result = visit(item, depth + 1);
        changed = changed || result !== item;
        return result;
      });
      return changed ? next : value;
    }
    if (!isPlainObject(value)) return value;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (SETTLEMENT_MARKET_STAGE_KEYS.has(key)) {
        changed = true;
        continue;
      }
      const result =
        key === 'status' && nested === 'market_settled'
          ? 'branch_settled'
          : visit(nested, depth + 1);
      changed = changed || result !== nested;
      next[key] = result;
    }
    return changed ? next : value;
  };
  return visit(payload, 0) as T;
}
