import type { EntityManager } from 'typeorm';
import { quoteTablePath } from '../common/dispatch-fail';
import { CourierShiftBreak } from '../entities/courier-shift-break.entity';
import { CourierShift } from '../entities/courier-shift.entity';
import { CourierState } from '../entities/courier-state.entity';

/** `courier_shift.end_reason` (migratsiya 309 CHECK). */
export type CourierShiftEndReason =
  'courier' | 'gps_lost' | 'dispatcher' | 'auto_day_end' | 'blocked';

export interface CourierShiftCloseResult {
  shift_id: string;
  started_at: string;
  ended_at: string;
  online_seconds: number;
  break_seconds: number;
  cash_on_hand: number;
}

/**
 * Smenani yopish (kuryer K-02, J-02 «aloqa yo'q», J-08 kun oxiri): ochiq
 * tanaffus yopiladi (`shift_end`), smena jami vaqtlari yoziladi,
 * `courier_state` → `offline` (smena, qurilma, tanaffus, ochiq taklif,
 * javobsizlar, preflight, «aloqa yo'q» ogohlantirishi tozalanadi).
 *
 * Chaqiruvchi `courier_state` qatorini qulflagan, holat o'tishini
 * (`nextCourierWorkState`) tekshirgan va kutilayotgan taklifni olib qo'ygan.
 */
export async function closeCourierShift(
  manager: EntityManager,
  input: {
    courierId: string;
    shiftId: string;
    cashOnHand: number;
    now: Date;
    reason: CourierShiftEndReason;
    /** Kim yopdi (kuryer / dispetcher); tizim — null. */
    endedBy: string | null;
  },
): Promise<CourierShiftCloseResult> {
  const table = (
    entity:
      typeof CourierShift | typeof CourierShiftBreak | typeof CourierState,
  ) => quoteTablePath(manager.connection.getMetadata(entity).tablePath);
  const { now } = input;
  await manager.query(
    `UPDATE ${table(CourierShiftBreak)} SET
       "ended_at" = GREATEST($2::timestamptz, "started_at"), "end_reason" = 'shift_end'
     WHERE "shift_id" = $1 AND "ended_at" IS NULL`,
    [input.shiftId, now],
  );
  const [totals] = await manager.query<
    Array<{ started_at: Date; break_seconds: number }>
  >(
    `SELECT s."started_at",
            COALESCE((
              SELECT sum(EXTRACT(EPOCH FROM (COALESCE(b."ended_at", $2) - b."started_at")))
                FROM ${table(CourierShiftBreak)} b
               WHERE b."shift_id" = s."id"
            ), 0)::int AS break_seconds
       FROM ${table(CourierShift)} s
      WHERE s."id" = $1`,
    [input.shiftId, now],
  );
  const startedAt = totals ? new Date(totals.started_at) : now;
  const total = Math.max(
    0,
    Math.floor((now.getTime() - startedAt.getTime()) / 1000),
  );
  const breakSeconds = Math.min(
    total,
    Math.max(0, Number(totals?.break_seconds ?? 0)),
  );
  await manager.query(
    `UPDATE ${table(CourierShift)} SET
       "ended_at" = GREATEST($2::timestamptz, "started_at"), "end_reason" = $3,
       "ended_by" = $4, "cash_at_end" = $5, "online_seconds" = $6,
       "break_seconds" = $7, "updated_at" = now()
     WHERE "id" = $1 AND "ended_at" IS NULL`,
    [
      input.shiftId,
      now,
      input.reason,
      input.endedBy,
      input.cashOnHand,
      total - breakSeconds,
      breakSeconds,
    ],
  );
  await manager.query(
    `UPDATE ${table(CourierState)} SET
       "work_state" = 'offline', "shift_id" = NULL, "device_id" = NULL,
       "break_ends_at" = NULL, "pending_offer_id" = NULL,
       "consecutive_unanswered" = 0, "last_preflight_ok" = false,
       "gps_alert_stage" = 0, "gps_alert_at" = NULL,
       "gps_alert_escalated_at" = NULL, "gps_alert_acked_at" = NULL,
       "gps_alert_acked_by" = NULL,
       "state_changed_at" = $2, "updated_at" = now()
     WHERE "courier_id" = $1`,
    [input.courierId, now],
  );
  return {
    shift_id: input.shiftId,
    started_at: startedAt.toISOString(),
    ended_at: now.toISOString(),
    online_seconds: total - breakSeconds,
    break_seconds: breakSeconds,
    cash_on_hand: input.cashOnHand,
  };
}
