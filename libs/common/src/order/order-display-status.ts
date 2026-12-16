import { Order_status } from '../../enums';

/**
 * Ega 2026-12-16 («Omborga qaytdi», B varianti — «faqat ekranda»).
 *
 * Ombor buyurtmasi (`fulfillment_source = 'WAREHOUSE'`) bekor bo'lib omborga
 * qaytganda holat `returned_to_market` QOLADI: holat to'plamlari pul, hisob-
 * kitob va hamkor holat katalogida (`return`) ishlatiladi — ularga tegilmaydi.
 * Ekranda esa «Marketga topshirildi» emas, «Omborga qaytdi» ko'rinadi:
 *
 *   - `orders.returned_to_warehouse_at` — omborga qaytgan payt (migratsiya
 *     1716000000294; `OrderWarehouseService.returnToWarehouse` yozadi);
 *   - `display_status` — ko'rsatish holati: `status`, faqat omborga
 *     qaytganida `returned_to_warehouse`;
 *   - ro'yxat filtri `status=returned_to_warehouse` — VIRTUAL qiymat;
 *     `status=returned_to_market` endi omborga qaytganlarni chiqarmaydi.
 */
export const ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE =
  'returned_to_warehouse' as const;

export type OrderDisplayStatus =
  Order_status | typeof ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE;

const RETURNED_TO_MARKET: string = Order_status.RETURNED_TO_MARKET;

/** «Omborga qaytdi» — ekran yorlig'i (Excel, xabarlar). */
export const ORDER_RETURNED_TO_WAREHOUSE_LABEL = 'Omborga qaytdi';

/** Ro'yxat filtri qabul qiladigan qiymatlar: haqiqiy holatlar + virtual. */
export const ORDER_LIST_STATUS_FILTER_VALUES: readonly string[] = [
  ...Object.values(Order_status),
  ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE,
];

export function isOrderListStatusFilterValue(value: string): boolean {
  return ORDER_LIST_STATUS_FILTER_VALUES.includes(value);
}

export function resolveOrderDisplayStatus(
  status: unknown,
  returnedToWarehouseAt: unknown,
): string {
  const value = typeof status === 'string' ? status : '';
  return value === RETURNED_TO_MARKET &&
    returnedToWarehouseAt != null &&
    returnedToWarehouseAt !== ''
    ? ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE
    : value;
}

/**
 * Ro'yxat filtri uchun SQL sharti (`alias` — TypeORM buyurtma aliasi).
 * `returned_to_market` va `returned_to_warehouse` ikkalasi tanlansa —
 * oddiy `status IN`. Parametrlar: `statuses` (agar bo'lsa) va
 * `display_rtm_status`.
 */
export function buildOrderStatusFilterSql(
  alias: string,
  values: readonly string[],
): { sql: string; params: Record<string, unknown> } | null {
  const set = new Set(values);
  const warehouse = set.has(ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE);
  const market = set.has(RETURNED_TO_MARKET);
  // Ikkalasi tanlansa — `returned_to_market` oddiy holat sifatida qoladi.
  const plain = [...set].filter(
    (value) =>
      value !== ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE &&
      (value !== RETURNED_TO_MARKET || warehouse),
  );
  const parts: string[] = [];
  const params: Record<string, unknown> = {};
  if (plain.length) {
    parts.push(`${alias}.status IN (:...statuses)`);
    params.statuses = plain;
  }
  if (market !== warehouse) {
    params.display_rtm_status = Order_status.RETURNED_TO_MARKET;
    parts.push(
      `(${alias}.status = :display_rtm_status AND ${alias}.returned_to_warehouse_at IS ${warehouse ? 'NOT ' : ''}NULL)`,
    );
  }
  if (!parts.length) return null;
  return {
    sql: parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`,
    params,
  };
}
