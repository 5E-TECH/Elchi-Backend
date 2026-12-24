import { Order_status } from '@app/common';
import type { RegionPeriodStatsRow } from '../logistics-service.service';

/**
 * TEST yordamchisi (2026-12-24): buyurtma fixture'laridan
 * `order.analytics.region_period_stats` qatorlarini yasaydi. Fixture'da
 * hamma buyurtma davrda yaratilgan, sotilgan/bekori ham shu davrda deb
 * olinadi (order-service SQL'i alohida pg testida tekshiriladi).
 */
const SOLD = new Set<string>([
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
]);
const CANCELLED = new Set<string>([
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
]);
const ACTIVE = new Set<string>([
  Order_status.CREATED,
  Order_status.NEW,
  Order_status.RECEIVED,
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
]);

export function periodRowsFromOrders(
  orders: ReadonlyArray<{
    region_id?: string | number | null;
    district_id?: string | number | null;
    courier_id?: string | number | null;
    status?: string | null;
    total_price?: number | string | null;
  }>,
  payload: { region_id?: string; group?: 'region' | 'district_courier' } = {},
): RegionPeriodStatsRow[] {
  const id = (value: string | number | null | undefined) =>
    value === null || value === undefined || value === ''
      ? null
      : String(value);
  return orders
    .filter(
      (order) =>
        !payload.region_id || id(order.region_id) === payload.region_id,
    )
    .map((order) => {
      const status = String(order.status ?? '');
      const sold = SOLD.has(status);
      return {
        region_id: id(order.region_id),
        ...(payload.group === 'district_courier'
          ? {
              district_id: id(order.district_id),
              courier_id: id(order.courier_id),
            }
          : {}),
        accepted: 1,
        in_progress: ACTIVE.has(status) ? 1 : 0,
        sold: sold ? 1 : 0,
        cancelled: CANCELLED.has(status) ? 1 : 0,
        revenue: sold ? Number(order.total_price ?? 0) : 0,
      };
    });
}
