import type { EntityManager } from 'typeorm';
import type { DispatchCandidateJob, DispatchCandidateState } from '@app/common';
import { quoteTablePath } from '../common/dispatch-fail';
import { CourierState } from '../entities/courier-state.entity';
import { DispatchJob } from '../entities/dispatch-job.entity';
import { DispatchOffer } from '../entities/dispatch-offer.entity';

/** Xom SQL uchun jadval yo'llari (`"schema"."table"`). */
export interface DispatchTables {
  job: string;
  offer: string;
  state: string;
}

/**
 * TypeORM (postgres) `query()`: UPDATE/DELETE … RETURNING → `[rows, rowCount]`,
 * INSERT/SELECT → `rows`. Shartli UPDATE natijasini to'g'ri o'qish uchun.
 */
export function returnedRows<T>(result: unknown): T[] {
  if (
    Array.isArray(result) &&
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return Array.isArray(result) ? (result as T[]) : [];
}

export function dispatchTables(manager: EntityManager): DispatchTables {
  const connection = manager.connection;
  return {
    job: quoteTablePath(connection.getMetadata(DispatchJob).tablePath),
    offer: quoteTablePath(connection.getMetadata(DispatchOffer).tablePath),
    state: quoteTablePath(connection.getMetadata(CourierState).tablePath),
  };
}

/** `dispatch_job` qatori (xom SQL; raqamlar `numeric` → son). */
export interface JobRow {
  order_id: string;
  market_id: string;
  priority: number;
  status: 'searching' | 'offered' | 'assigned' | 'cancelled' | 'done';
  mode: 'auto' | 'manual';
  service_level: 'standard' | 'express';
  size_class: 'S' | 'M' | 'L';
  pickup_point_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  pickup_district_id: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  dropoff_district_id: string | null;
  payment_method: string | null;
  cod_amount: number;
  max_cash_exposure: number;
  requires_thermo: boolean;
  distance_m: number | null;
  delivery_fee: number | null;
  attempt: number;
  radius_m: number;
  radius_attempts: number;
  excluded_courier_ids: string[];
  next_action_at: Date | null;
  escalate_at: Date | null;
  escalated_at: Date | null;
  assigned_courier_id: string | null;
  assigned_by: 'auto' | 'dispatcher' | null;
  assigned_at: Date | null;
  assignment_ack_due_at: Date | null;
  assignment_ack_at: Date | null;
  cash_override: Record<string, unknown> | null;
  cancelled_at: Date | null;
  /** PR-C, J-06: «Ko'rdim» bosilmadi — dispetcherga yuborilgan payt. */
  ack_escalated_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export const JOB_COLUMNS = `
  "order_id"::text AS order_id, "market_id"::text AS market_id, "priority",
  "status", "mode", "service_level", "size_class",
  "pickup_point_id"::text AS pickup_point_id,
  "pickup_lat"::float8 AS pickup_lat, "pickup_lng"::float8 AS pickup_lng,
  "pickup_district_id"::text AS pickup_district_id,
  "dropoff_lat"::float8 AS dropoff_lat, "dropoff_lng"::float8 AS dropoff_lng,
  "dropoff_district_id"::text AS dropoff_district_id, "payment_method",
  "cod_amount"::float8 AS cod_amount,
  "max_cash_exposure"::float8 AS max_cash_exposure, "requires_thermo",
  "distance_m", "delivery_fee"::float8 AS delivery_fee, "attempt", "radius_m",
  "radius_attempts", "excluded_courier_ids"::text[] AS excluded_courier_ids,
  "next_action_at", "escalate_at", "escalated_at",
  "assigned_courier_id"::text AS assigned_courier_id, "assigned_by",
  "assigned_at", "assignment_ack_due_at", "assignment_ack_at",
  "cash_override", "cancelled_at", "ack_escalated_at", "version",
  "created_at", "updated_at"`;

export interface OfferRow {
  id: string;
  order_id: string;
  courier_id: string;
  kind: 'auto' | 'dispatcher';
  status: 'pending' | 'accepted' | 'rejected' | 'expired' | 'cancelled';
  attempt: number;
  sent_at: Date;
  expires_at: Date;
  responded_at: Date | null;
  score: Record<string, unknown> | null;
  earning_snapshot: Record<string, unknown> | null;
  reject_reason: string | null;
  created_by: string | null;
}

export const OFFER_COLUMNS = `
  "id"::text AS id, "order_id"::text AS order_id,
  "courier_id"::text AS courier_id, "kind", "status", "attempt", "sent_at",
  "expires_at", "responded_at", "score", "earning_snapshot", "reject_reason",
  "created_by"::text AS created_by`;

export interface StateRow extends DispatchCandidateState {
  consecutive_unanswered: number;
}

export const STATE_COLUMNS = `
  "courier_id"::text AS courier_id, "work_state", "shift_id"::text AS shift_id,
  "lat"::float8 AS lat, "lng"::float8 AS lng, "last_seen_at", "device_id",
  "cash_on_hand"::float8 AS cash_on_hand, "cod_block_reasons",
  "active_city_orders", "active_hub_orders", "has_returning",
  "pending_offer_id"::text AS pending_offer_id, "consecutive_unanswered"`;

/** Ish → filtr kirishi. */
export function candidateJobOf(job: JobRow): DispatchCandidateJob {
  return {
    service_level: job.service_level,
    size_class: job.size_class,
    pickup_lat: Number(job.pickup_lat),
    pickup_lng: Number(job.pickup_lng),
    dropoff_lat: job.dropoff_lat === null ? null : Number(job.dropoff_lat),
    dropoff_lng: job.dropoff_lng === null ? null : Number(job.dropoff_lng),
    distance_m: job.distance_m === null ? null : Number(job.distance_m),
    cod_amount: Number(job.cod_amount),
    max_cash_exposure: Number(job.max_cash_exposure),
    requires_thermo: job.requires_thermo === true,
    excluded_courier_ids: (job.excluded_courier_ids ?? []).map(String),
  };
}

export async function lockJob(
  manager: EntityManager,
  tables: DispatchTables,
  orderId: string,
  mode: 'FOR UPDATE' | 'FOR UPDATE SKIP LOCKED' | '' = 'FOR UPDATE',
): Promise<JobRow | null> {
  const rows = await manager.query<JobRow[]>(
    `SELECT ${JOB_COLUMNS} FROM ${tables.job} WHERE "order_id" = $1 ${mode}`,
    [orderId],
  );
  return rows[0] ?? null;
}

/** `courier_state` qatorini (bo'lmasa — `offline`) yaratib `FOR UPDATE` qulflaydi. */
export async function lockCourierState(
  manager: EntityManager,
  tables: DispatchTables,
  courierId: string,
): Promise<StateRow> {
  await manager.query(
    `INSERT INTO ${tables.state} ("courier_id") VALUES ($1)
     ON CONFLICT ("courier_id") DO NOTHING`,
    [courierId],
  );
  const rows = await manager.query<StateRow[]>(
    `SELECT ${STATE_COLUMNS} FROM ${tables.state}
      WHERE "courier_id" = $1 FOR UPDATE`,
    [courierId],
  );
  return rows[0];
}

/**
 * Biriktirish: faol Tezkor buyurtma +1, `on_order`, ochiq taklif yo'q.
 * Shart bilan (poyga xavfsiz): smenada, `online`/`on_order`, boshqa ochiq
 * taklifi yo'q (yoki aynan `allowOfferId`) va faol buyurtmalar < chegara.
 * Qaytaradi: yangilandimi.
 */
export async function occupyCourier(
  manager: EntityManager,
  tables: DispatchTables,
  input: {
    courierId: string;
    maxActive: number;
    now: Date;
    allowOfferId?: string | null;
  },
): Promise<boolean> {
  const result: unknown = await manager.query(
    `UPDATE ${tables.state} SET
        "active_city_orders" = "active_city_orders" + 1,
        "work_state" = 'on_order',
        "state_changed_at" = CASE WHEN "work_state" <> 'on_order' THEN $3::timestamptz ELSE "state_changed_at" END,
        "pending_offer_id" = NULL,
        "consecutive_unanswered" = 0,
        "updated_at" = $3
      WHERE "courier_id" = $1
        AND "shift_id" IS NOT NULL
        AND "work_state" IN ('online', 'on_order')
        AND ("pending_offer_id" IS NULL OR "pending_offer_id" = $4::bigint)
        AND "active_city_orders" + "active_hub_orders"
            + CASE WHEN "has_returning" THEN 1 ELSE 0 END < $2
      RETURNING "courier_id"::text AS courier_id`,
    [input.courierId, input.maxActive, input.now, input.allowOfferId ?? null],
  );
  return returnedRows(result).length > 0;
}

/**
 * Buyurtma kuryerdan olindi (bekor / T-05): faol Tezkor −1 (≥ 0); boshqa
 * faol buyurtma qolmasa `on_order` → `online` (tanaffus / favqulodda holat
 * o'zgarmaydi — `orders_cleared` qoidasi).
 */
export async function releaseCourier(
  manager: EntityManager,
  tables: DispatchTables,
  courierId: string,
  now: Date,
): Promise<void> {
  await manager.query(
    `UPDATE ${tables.state} SET
        "active_city_orders" = GREATEST("active_city_orders" - 1, 0),
        "work_state" = CASE
          WHEN "work_state" = 'on_order'
           AND GREATEST("active_city_orders" - 1, 0) + "active_hub_orders"
               + CASE WHEN "has_returning" THEN 1 ELSE 0 END = 0
          THEN 'online' ELSE "work_state" END,
        "state_changed_at" = CASE
          WHEN "work_state" = 'on_order'
           AND GREATEST("active_city_orders" - 1, 0) + "active_hub_orders"
               + CASE WHEN "has_returning" THEN 1 ELSE 0 END = 0
          THEN $2::timestamptz ELSE "state_changed_at" END,
        "updated_at" = $2
      WHERE "courier_id" = $1`,
    [courierId, now],
  );
}

/**
 * PR-C: kuryer taklifni ololmaydigan bo'ldi (tanaffus, smena yopildi,
 * «aloqa yo'q») — kutilayotgan taklifi `cancelled`, kuryerga
 * `tezkor.offer.withdrawn` (`courier_unavailable`). Chaqiruvchi
 * `courier_state` qatorini allaqachon qulflagan; `dispatch_job` ga
 * TEGILMAYDI (qulf tartibi `job → state → offer`): J-01 kutilayotgan
 * taklifsiz `offered` ishni o'zi keyingi nomzodga o'tkazadi.
 */
export async function withdrawUnavailableOffer(
  manager: EntityManager,
  tables: DispatchTables,
  notify:
    | ((
        manager: EntityManager,
        courierId: string,
        payload: Record<string, unknown>,
      ) => Promise<void>)
    | null,
  input: { courierId: string; offerId: string | null; now: Date },
): Promise<{ offer_id: string; order_id: string } | null> {
  if (!input.offerId) return null;
  const [offer] = returnedRows<{ offer_id: string; order_id: string }>(
    await manager.query(
      `UPDATE ${tables.offer} SET "status" = 'cancelled'
        WHERE "id" = $1 AND "courier_id" = $2 AND "status" = 'pending'
        RETURNING "id"::text AS offer_id, "order_id"::text AS order_id`,
      [input.offerId, input.courierId],
    ),
  );
  await clearPendingOffer(
    manager,
    tables,
    input.courierId,
    input.offerId,
    input.now,
  );
  if (!offer) return null;
  if (notify) {
    await notify(manager, input.courierId, {
      offer_id: offer.offer_id,
      order_id: offer.order_id,
      reason: 'courier_unavailable',
    });
  }
  return offer;
}

/** Kuryerning ochiq taklifi shu bo'lsa — bo'shatadi. */
export async function clearPendingOffer(
  manager: EntityManager,
  tables: DispatchTables,
  courierId: string,
  offerId: string,
  now: Date,
  unanswered = false,
): Promise<void> {
  await manager.query(
    `UPDATE ${tables.state} SET
        "pending_offer_id" = NULL,
        "consecutive_unanswered" = CASE WHEN $4::boolean
          THEN LEAST("consecutive_unanswered" + 1, 32767) ELSE "consecutive_unanswered" END,
        "updated_at" = $3
      WHERE "courier_id" = $1 AND "pending_offer_id" = $2::bigint`,
    [courierId, offerId, now, unanswered],
  );
}

/** `null` emas — escalate_at bilan cheklangan keyingi harakat vaqti. */
export function capNextAction(
  job: Pick<JobRow, 'escalate_at' | 'escalated_at'>,
  at: Date,
): Date {
  if (!job.escalated_at && job.escalate_at) {
    const escalate = new Date(job.escalate_at);
    if (escalate.getTime() < at.getTime()) return escalate;
  }
  return at;
}
