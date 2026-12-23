import {
  ORDER_OVERDUE_HOLDERS,
  ORDER_OVERDUE_STATUSES,
  type OrderOverdueHolder,
  type OrderOverdueHours,
} from '@app/common';
import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

/**
 * «LIMITDAN OSHGANLAR» (ega 2026-12-23) — `GET /orders?overdue=` SQL'i.
 * Qoidalar (qaysi buyurtma, soat qachondan, muddat) — `@app/common`
 * (`order/order-overdue.ts`).
 *
 * Literal holat va joy ro'yxati — qism indeks `IDX_orders_overdue` sharti
 * bilan AYNAN bir xil (migratsiya 1716000000307), aks holda planner indeksni
 * olmaydi. Vaqt ifodasi ham indeks ifodasi bilan bir xil:
 * `COALESCE(last_handover_at, createdAt)`.
 */

const HOUR_MS = 60 * 60 * 1000;

const sqlList = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(', ');

/** Bizning qo'limizdagi ochiq buyurtma (joy va holat), o'chirilmagan. */
export function orderOverdueOpenSql(alias = 'order'): string {
  return (
    `${alias}.holder_type IN (${sqlList(ORDER_OVERDUE_HOLDERS)})` +
    ` AND ${alias}.status IN (${sqlList(ORDER_OVERDUE_STATUSES)})` +
    ` AND ${alias}.is_deleted = false`
  );
}

/**
 * Hozirgi joyiga o'tgan payt (bo'sh bo'lsa — yaratilgan payt). Xom ifoda:
 * TypeORM `alias.prop` ni ustunga almashtiradi (`createdAt` → `"createdAt"`).
 */
export const orderOverdueSinceSql = (alias = 'order'): string =>
  `COALESCE(${alias}.last_handover_at, ${alias}.createdAt)`;

/** Saralash aliasi (skip/take + join'da xom ifoda emas, alias ko'chadi). */
export const ORDER_OVERDUE_SINCE_ALIAS = 'order_overdue_since';

/** `hours` soatdan oldin (yoki teng) — chegara payti. */
export const orderOverdueBefore = (hours: OrderOverdueHours, now: Date): Date =>
  new Date(now.getTime() - hours * HOUR_MS);

/**
 * `GET /orders?overdue=&holder=` sharti (ro'yxat, eksport va holat sonlari
 * — `buildOrderListQuery` orqali bitta joydan).
 */
export function applyOrderOverdueFilter<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  hours: OrderOverdueHours,
  holders: readonly OrderOverdueHolder[] | undefined,
  now: Date,
  alias = 'order',
): void {
  qb.andWhere(orderOverdueOpenSql(alias));
  qb.andWhere(`${orderOverdueSinceSql(alias)} <= :order_overdue_before`, {
    order_overdue_before: orderOverdueBefore(hours, now),
  });
  const picked = (holders ?? []).filter((holder) =>
    (ORDER_OVERDUE_HOLDERS as readonly string[]).includes(holder),
  );
  if (picked.length && picked.length < ORDER_OVERDUE_HOLDERS.length) {
    qb.andWhere(`${alias}.holder_type IN (:...order_overdue_holders)`, {
      order_overdue_holders: picked,
    });
  }
}

/** Buyurtma necha soatdan beri hozirgi joyida (to'liq soat, kamida 0). */
export const orderOverdueHoursOf = (since: Date, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - since.getTime()) / HOUR_MS));
