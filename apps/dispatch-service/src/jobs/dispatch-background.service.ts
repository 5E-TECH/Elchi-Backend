import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  GPS_ALERT_STAGES,
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  dispatchActiveOrders,
  dispatchDayEnd,
  gpsSilenceAction,
  nextCourierWorkState,
  type CityDispatchSnapshot,
  type CourierWorkState,
  type DispatchSettings,
} from '@app/common';
import { quoteTablePath } from '../common/dispatch-fail';
import { DispatchExternalsService } from '../common/dispatch-externals.service';
import { DispatchSettingsService } from '../common/dispatch-settings.service';
import { closeCourierShift } from '../courier/courier-shift-close';
import { CourierShiftBreak } from '../entities/courier-shift-break.entity';
import { DispatchRuntime } from '../entities/dispatch-runtime.entity';
import { DispatchEventsService } from '../offers/dispatch-events.service';
import {
  STATE_COLUMNS,
  dispatchTables,
  releaseCourier,
  returnedRows,
  withdrawUnavailableOffer,
  type DispatchTables,
  type StateRow,
} from '../offers/dispatch-rows';
import { DispatchRuntimeService } from './dispatch-runtime.service';

/** Bir yurishda ko'riladigan qatorlar (keyingisi — keyingi yurishda). */
export const DISPATCH_JOB_BATCH = 100;

interface JobStateRow extends StateRow {
  last_gps_at: Date | null;
  state_changed_at: Date;
  break_ends_at: Date | null;
  gps_alert_stage: number;
  gps_alert_at: Date | null;
  gps_alert_escalated_at: Date | null;
  gps_alert_acked_at: Date | null;
  gps_alert_acked_by: string | null;
}

export const JOB_STATE_COLUMNS = `${STATE_COLUMNS}, "last_gps_at",
  "state_changed_at", "break_ends_at", "gps_alert_stage", "gps_alert_at",
  "gps_alert_escalated_at", "gps_alert_acked_at",
  "gps_alert_acked_by"::text AS gps_alert_acked_by`;

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

export interface AckOverdueResult {
  escalated: number;
}
export interface AutoBreakResult {
  started: number;
  ended: number;
}
export interface GpsSilenceResult {
  offline: number;
  alerted: number;
  escalated: number;
  released_orders: number;
  restored: number;
}
export interface DayEndResult {
  due: boolean;
  date: string;
  closed: number;
  report_created: boolean;
}

/**
 * Elchi Tezkor (BE-03 PR-C) — dispatch fon ishlari (dizayn J-jadvali).
 * Har usul idempotent: har kuryer / ish O'Z tranzaksiyasida, qator
 * `FOR UPDATE SKIP LOCKED` (band bo'lsa — keyingi yurishda) va shartli
 * UPDATE; qulf tartibi PR-B bilan bir xil (`dispatch_job` → `courier_state`
 * → `dispatch_offer`). Vaqt — `now()` (spec'larda almashtiriladi),
 * chegaralar — `dispatch_settings`.
 *
 *  - J-06 `ackOverdue` — shtat kuryeri `assignment_ack_due_at` gacha «Ko'rdim,
 *    boshladim» ni bosmadi → dispetcherlarga (bir marta, `ack_escalated_at`).
 *    Avtomatik olinmaydi — dispetcher qaror qiladi (`…/unassign`).
 *  - J-07 `autoBreak` — `unanswered_break_threshold` ketma-ket javobsiz
 *    avto-taklif → `auto_unanswered` tanaffus (`auto_break_minutes`; kunlik
 *    kvotaga kirmaydi), hisoblagich 0; muddati o'tgan tanaffus → `auto_timeout`,
 *    holat buyurtmalar bo'yicha.
 *  - J-02 `gpsSilence` — «aloqa yo'q» (`gpsSilenceAction`): bo'sh kuryer →
 *    smena yopiladi (`gps_lost`); buyurtma / naqd bor → E-05 dispetcherga,
 *    keyin tovar olinmagan buyurtmalar T-05 (tizim), olinganlari — katta
 *    dispetcherga (blok va do'kon/oluvchiga «kechikmoqda» — 6/11-epik).
 *  - J-08 `dayEnd` — 21:00 dan keyin (taqvim): faol buyurtmasiz kuryerlar
 *    smenasi yopiladi (`auto_day_end`); kuniga bir marta — E-18 ro'yxati
 *    (`dispatch_runtime`), buyurtmasi borlarga eslatma, dispetcherlarga push.
 *    Yangi takliflar J-01 da allaqachon to'xtaydi (`after_cutoff`).
 */
@Injectable()
export class DispatchBackgroundService {
  private readonly logger = new Logger(DispatchBackgroundService.name);
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly settings: DispatchSettingsService,
    private readonly externals: DispatchExternalsService,
    private readonly events: DispatchEventsService,
    private readonly runtime: DispatchRuntimeService,
  ) {}

  private breakTable(manager: EntityManager): string {
    return quoteTablePath(
      manager.connection.getMetadata(CourierShiftBreak).tablePath,
    );
  }

  private async lockStateSkip(
    manager: EntityManager,
    tables: DispatchTables,
    courierId: string,
  ): Promise<JobStateRow | null> {
    const rows = await manager.query<JobStateRow[]>(
      `SELECT ${JOB_STATE_COLUMNS} FROM ${tables.state}
        WHERE "courier_id" = $1 FOR UPDATE SKIP LOCKED`,
      [courierId],
    );
    return rows[0] ?? null;
  }

  private withdrawOffer(
    manager: EntityManager,
    tables: DispatchTables,
    state: JobStateRow,
    now: Date,
  ) {
    return withdrawUnavailableOffer(
      manager,
      tables,
      (m, courierId, payload) =>
        this.events.notifyCourier(m, courierId, RT.offerWithdrawn, payload),
      { courierId: state.courier_id, offerId: state.pending_offer_id, now },
    );
  }

  /* ─── J-06 ─────────────────────────────────────────────────────────── */

  async ackOverdue(): Promise<AckOverdueResult> {
    const now = this.now();
    const rows = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const updated = returnedRows<{
        order_id: string;
        courier_id: string;
        assigned_at: Date | null;
        ack_due_at: Date;
      }>(
        await manager.query(
          `UPDATE ${tables.job} SET "ack_escalated_at" = $1, "updated_at" = $1
            WHERE "order_id" IN (
              SELECT "order_id" FROM ${tables.job}
               WHERE "status" = 'assigned' AND "assignment_ack_at" IS NULL
                 AND "ack_escalated_at" IS NULL
                 AND "assignment_ack_due_at" IS NOT NULL
                 AND "assignment_ack_due_at" <= $1
               ORDER BY "assignment_ack_due_at"
               LIMIT ${DISPATCH_JOB_BATCH}
               FOR UPDATE SKIP LOCKED)
              AND "status" = 'assigned' AND "assignment_ack_at" IS NULL
              AND "ack_escalated_at" IS NULL
            RETURNING "order_id"::text AS order_id,
                      "assigned_courier_id"::text AS courier_id,
                      "assigned_at", "assignment_ack_due_at" AS ack_due_at`,
          [now],
        ),
      );
      for (const row of updated) {
        await this.events.notifyDispatchers(manager, RT.jobAckOverdue, {
          order_id: row.order_id,
          courier_id: row.courier_id,
          assigned_at: iso(row.assigned_at),
          ack_due_at: iso(row.ack_due_at),
          overdue_seconds: Math.max(
            0,
            Math.floor(
              (now.getTime() - new Date(row.ack_due_at).getTime()) / 1000,
            ),
          ),
        });
      }
      return updated;
    });
    if (rows.length) {
      this.logger.warn(
        `J-06: ${rows.length} ta shtat biriktirishi «Ko'rdim»siz — dispetcherga (${rows
          .map((row) => row.order_id)
          .join(', ')})`,
      );
    }
    return { escalated: rows.length };
  }

  /* ─── J-07 ─────────────────────────────────────────────────────────── */

  async autoBreak(): Promise<AutoBreakResult> {
    const settings = await this.settings.current();
    const now = this.now();
    const tables = dispatchTables(this.dataSource.manager);
    let started = 0;
    let ended = 0;

    const unanswered = await this.dataSource.query<Array<{ id: string }>>(
      `SELECT "courier_id"::text AS id FROM ${tables.state}
        WHERE "consecutive_unanswered" >= $1 AND "shift_id" IS NOT NULL
          AND "work_state" IN ('online', 'on_order')
        ORDER BY "courier_id" LIMIT ${DISPATCH_JOB_BATCH}`,
      [settings.unanswered_break_threshold],
    );
    for (const { id } of unanswered) {
      if (await this.startAutoBreak(id, settings, now)) started += 1;
    }

    const due = await this.dataSource.query<Array<{ id: string }>>(
      `SELECT "courier_id"::text AS id FROM ${tables.state}
        WHERE "work_state" = 'break' AND "break_ends_at" <= $1
        ORDER BY "break_ends_at" LIMIT ${DISPATCH_JOB_BATCH}`,
      [now],
    );
    for (const { id } of due) {
      if (await this.endBreak(id, now)) ended += 1;
    }
    if (started || ended) {
      this.logger.log(
        `J-07: ${started} ta avtomatik tanaffus (javobsiz takliflar), ${ended} ta tanaffus muddati tugadi`,
      );
    }
    return { started, ended };
  }

  private async startAutoBreak(
    courierId: string,
    settings: DispatchSettings,
    now: Date,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const state = await this.lockStateSkip(manager, tables, courierId);
      if (
        !state?.shift_id ||
        Number(state.consecutive_unanswered) <
          settings.unanswered_break_threshold
      ) {
        return false;
      }
      const transition = nextCourierWorkState(
        state.work_state as CourierWorkState,
        'break_start',
        { activeOrders: dispatchActiveOrders(state) },
      );
      if (!transition.ok) return false;
      const endsAt = new Date(
        now.getTime() + settings.auto_break_minutes * 60_000,
      );
      // Bitta ochiq tanaffus (`UQ_courier_shift_break_open`) — qolib ketgan bo'lsa, yopiladi.
      await manager.query(
        `UPDATE ${this.breakTable(manager)} SET
           "ended_at" = GREATEST($2::timestamptz, "started_at"), "end_reason" = 'auto_timeout'
         WHERE "shift_id" = $1 AND "ended_at" IS NULL`,
        [state.shift_id, now],
      );
      await manager.query(
        `INSERT INTO ${this.breakTable(manager)}
           ("shift_id", "courier_id", "kind", "started_at", "planned_end_at")
         VALUES ($1, $2, 'auto_unanswered', $3, $4)`,
        [state.shift_id, courierId, now, endsAt],
      );
      await this.withdrawOffer(manager, tables, state, now);
      await manager.query(
        `UPDATE ${tables.state} SET
           "work_state" = 'break', "break_ends_at" = $2,
           "pending_offer_id" = NULL, "consecutive_unanswered" = 0,
           "state_changed_at" = $3, "updated_at" = $3
         WHERE "courier_id" = $1`,
        [courierId, endsAt, now],
      );
      await this.events.notifyCourier(manager, courierId, RT.courierState, {
        work_state: 'break',
        reason: 'auto_unanswered',
        unanswered: Number(state.consecutive_unanswered),
        break_ends_at: endsAt.toISOString(),
      });
      return true;
    });
  }

  private async endBreak(courierId: string, now: Date): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const state = await this.lockStateSkip(manager, tables, courierId);
      if (
        !state ||
        state.work_state !== 'break' ||
        !state.break_ends_at ||
        new Date(state.break_ends_at).getTime() > now.getTime()
      ) {
        return false;
      }
      const transition = nextCourierWorkState('break', 'break_end', {
        activeOrders: dispatchActiveOrders(state),
      });
      if (!transition.ok) return false;
      if (state.shift_id) {
        await manager.query(
          `UPDATE ${this.breakTable(manager)} SET
             "ended_at" = GREATEST($2::timestamptz, "started_at"), "end_reason" = 'auto_timeout'
           WHERE "shift_id" = $1 AND "ended_at" IS NULL`,
          [state.shift_id, now],
        );
      }
      await manager.query(
        `UPDATE ${tables.state} SET
           "work_state" = $2, "break_ends_at" = NULL,
           "state_changed_at" = $3, "updated_at" = $3
         WHERE "courier_id" = $1`,
        [courierId, transition.to, now],
      );
      await this.events.notifyCourier(manager, courierId, RT.courierState, {
        work_state: transition.to,
        reason: 'break_timeout',
      });
      return true;
    });
  }

  /* ─── J-02 ─────────────────────────────────────────────────────────── */

  async gpsSilence(): Promise<GpsSilenceResult> {
    const settings = await this.settings.current();
    const now = this.now();
    const tables = dispatchTables(this.dataSource.manager);
    const result: GpsSilenceResult = {
      offline: 0,
      alerted: 0,
      escalated: 0,
      released_orders: 0,
      restored: 0,
    };
    // Eng qisqa chegara — undan yangi signal bo'lsa (va ogohlantirish yo'q) — ko'rilmaydi.
    const minMinutes = Math.min(
      settings.gps_silent_offline_minutes,
      settings.gps_silent_alert_minutes,
    );
    const candidates = await this.dataSource.query<JobStateRow[]>(
      `SELECT ${JOB_STATE_COLUMNS} FROM ${tables.state}
        WHERE "gps_alert_stage" > 0
           OR ("shift_id" IS NOT NULL
               AND "work_state" IN ('online', 'on_order', 'break', 'emergency')
               AND COALESCE("last_seen_at", "state_changed_at") <= $1)
        ORDER BY "courier_id" LIMIT ${DISPATCH_JOB_BATCH * 2}`,
      [new Date(now.getTime() - minMinutes * 60_000)],
    );
    for (const row of candidates) {
      const action = this.decide(row, settings, now);
      try {
        switch (action) {
          case 'offline':
            if (await this.gpsOffline(row.courier_id, settings, now)) {
              result.offline += 1;
            }
            break;
          case 'alert':
            if (await this.gpsAlert(row.courier_id, settings, now)) {
              result.alerted += 1;
            }
            break;
          case 'escalate': {
            const released = await this.gpsEscalate(
              row.courier_id,
              settings,
              now,
            );
            if (released !== null) {
              result.escalated += 1;
              result.released_orders += released;
            }
            break;
          }
          case 'restore':
            if (await this.gpsRestore(row.courier_id, now))
              result.restored += 1;
            break;
          default:
            break;
        }
      } catch (error) {
        const e = error as Error;
        this.logger.error(
          `J-02: kuryer ${row.courier_id} (${action}) yiqildi: ${e.message}`,
          e.stack,
        );
      }
    }
    if (
      result.offline ||
      result.alerted ||
      result.escalated ||
      result.restored
    ) {
      this.logger.warn(
        `J-02 «aloqa yo'q»: offline ${result.offline}, E-05 ${result.alerted}, ` +
          `bosqich 2 ${result.escalated} (qaytarildi ${result.released_orders} ta buyurtma), tiklandi ${result.restored}`,
      );
    }
    return result;
  }

  /** Bir kuryer qarori tranzaksiya ichida qayta hisoblanadi (signal kelgan bo'lishi mumkin). */
  private decide(state: JobStateRow, settings: DispatchSettings, now: Date) {
    return gpsSilenceAction({
      now,
      workState: state.work_state,
      shiftOpen: Boolean(state.shift_id),
      lastSeenAt: state.last_seen_at ?? state.state_changed_at,
      activeOrders: dispatchActiveOrders(state),
      cashOnHand: Number(state.cash_on_hand ?? 0),
      stage: Number(state.gps_alert_stage ?? 0),
      alertAt: state.gps_alert_at,
      settings,
    }).kind;
  }

  private async gpsOffline(
    courierId: string,
    settings: DispatchSettings,
    now: Date,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const state = await this.lockStateSkip(manager, tables, courierId);
      if (!state?.shift_id || this.decide(state, settings, now) !== 'offline') {
        return false;
      }
      const transition = nextCourierWorkState(
        state.work_state as CourierWorkState,
        'gps_lost',
        { activeOrders: dispatchActiveOrders(state) },
      );
      if (!transition.ok) return false;
      await this.withdrawOffer(manager, tables, state, now);
      await closeCourierShift(manager, {
        courierId,
        shiftId: state.shift_id,
        cashOnHand: Number(state.cash_on_hand ?? 0),
        now,
        reason: 'gps_lost',
        endedBy: null,
      });
      await this.events.notifyCourier(manager, courierId, RT.courierState, {
        work_state: 'offline',
        reason: 'gps_lost',
        last_seen_at: iso(state.last_seen_at),
      });
      return true;
    });
  }

  private async gpsAlert(
    courierId: string,
    settings: DispatchSettings,
    now: Date,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const state = await this.lockStateSkip(manager, tables, courierId);
      if (!state || this.decide(state, settings, now) !== 'alert') return false;
      await this.withdrawOffer(manager, tables, state, now);
      await manager.query(
        `UPDATE ${tables.state} SET
           "gps_alert_stage" = ${GPS_ALERT_STAGES.alert}, "gps_alert_at" = $2,
           "gps_alert_escalated_at" = NULL, "gps_alert_acked_at" = NULL,
           "gps_alert_acked_by" = NULL, "pending_offer_id" = NULL,
           "updated_at" = $2
         WHERE "courier_id" = $1`,
        [courierId, now],
      );
      await this.events.notifyDispatchers(manager, RT.gpsAlert, {
        stage: 'alert',
        courier_id: courierId,
        work_state: state.work_state,
        last_seen_at: iso(state.last_seen_at),
        active_orders: dispatchActiveOrders(state),
        cash_on_hand: Number(state.cash_on_hand ?? 0),
        order_ids: await this.assignedOrderIds(manager, tables, courierId),
      });
      return true;
    });
  }

  private assignedOrderIds(
    manager: EntityManager,
    tables: DispatchTables,
    courierId: string,
  ): Promise<string[]> {
    return manager
      .query<Array<{ order_id: string }>>(
        `SELECT "order_id"::text AS order_id FROM ${tables.job}
          WHERE "status" = 'assigned' AND "assigned_courier_id" = $1
          ORDER BY "order_id"`,
        [courierId],
      )
      .then((rows) => rows.map((row) => row.order_id));
  }

  /**
   * Bosqich 2: buyurtmalar holati order-service'dan (tranzaksiyadan
   * oldin); `assigned` (tovar olinmagan) — T-05 tizim (`gps_lost`), kuryer
   * shu ishdan chiqariladi; qolganlari — katta dispetcherga. Surat o'qilmasa
   * — keyingi yurishda qayta (bosqich 1 da qoladi). Qaytaradi: qaytarilgan
   * buyurtmalar soni (`null` — o'tkazib yuborildi).
   */
  private async gpsEscalate(
    courierId: string,
    settings: DispatchSettings,
    now: Date,
  ): Promise<number | null> {
    const tables = dispatchTables(this.dataSource.manager);
    const orderIds = await this.assignedOrderIds(
      this.dataSource.manager,
      tables,
      courierId,
    );
    let snapshots: CityDispatchSnapshot[] = [];
    if (orderIds.length) {
      try {
        snapshots = await this.externals.orderSnapshots({
          order_ids: orderIds,
        });
      } catch (error) {
        this.logger.warn(
          `J-02: kuryer ${courierId} buyurtmalari holati olinmadi (${(error as Error).message}) — keyingi yurishda`,
        );
        return null;
      }
    }
    const notPicked = new Set(
      snapshots
        .filter(
          (s) =>
            s.city_status === 'assigned' &&
            String(s.assigned_courier_id ?? '') === courierId,
        )
        .map((s) => String(s.order_id)),
    );
    return this.dataSource.transaction(async (manager) => {
      const tx = dispatchTables(manager);
      // Qulf tartibi: ishlar → kuryer.
      const jobs = await manager.query<
        Array<{ order_id: string; version: number }>
      >(
        `SELECT "order_id"::text AS order_id, "version" FROM ${tx.job}
          WHERE "status" = 'assigned' AND "assigned_courier_id" = $1
          ORDER BY "order_id" FOR UPDATE`,
        [courierId],
      );
      const state = await this.lockStateSkip(manager, tx, courierId);
      if (!state || this.decide(state, settings, now) !== 'escalate') {
        return null;
      }
      const released: string[] = [];
      const kept: string[] = [];
      for (const job of jobs) {
        if (!notPicked.has(job.order_id)) {
          kept.push(job.order_id);
          continue;
        }
        await manager.query(
          `UPDATE ${tx.job} SET
              "status" = 'searching', "assigned_courier_id" = NULL,
              "assigned_by" = NULL, "assigned_at" = NULL,
              "assignment_ack_due_at" = NULL, "assignment_ack_at" = NULL,
              "ack_escalated_at" = NULL,
              "excluded_courier_ids" = CASE
                WHEN $2::bigint = ANY("excluded_courier_ids") THEN "excluded_courier_ids"
                ELSE array_append("excluded_courier_ids", $2::bigint) END,
              "next_action_at" = $3, "version" = "version" + 1, "updated_at" = $3
            WHERE "order_id" = $1`,
          [job.order_id, courierId, now],
        );
        await releaseCourier(manager, tx, courierId, now);
        await this.events.orderCommand(
          manager,
          TEZKOR_CITY_ORDER_CMD.unassign,
          {
            order_id: job.order_id,
            courier_id: courierId,
            reason_code: 'gps_lost',
            comment: null,
            actor: { id: null, role: 'system' },
            request_id: `dispatch:unassign:${job.order_id}:${Number(job.version) + 1}`,
          },
        );
        await this.events.notifyCourier(
          manager,
          courierId,
          RT.orderUnassigned,
          {
            order_id: job.order_id,
            reason: 'gps_lost',
          },
        );
        released.push(job.order_id);
      }
      await manager.query(
        `UPDATE ${tx.state} SET
           "gps_alert_stage" = ${GPS_ALERT_STAGES.escalated},
           "gps_alert_escalated_at" = $2, "updated_at" = $2
         WHERE "courier_id" = $1`,
        [courierId, now],
      );
      await this.events.notifyDispatchers(manager, RT.gpsAlert, {
        stage: 'escalated',
        courier_id: courierId,
        last_seen_at: iso(state.last_seen_at),
        alert_at: iso(state.gps_alert_at),
        released_order_ids: released,
        kept_order_ids: kept,
        cash_on_hand: Number(state.cash_on_hand ?? 0),
        // Katta dispetcherga (N-30): tovar kuryerda — qo'ng'iroq / blok qarori.
        senior_required: kept.length > 0 || Number(state.cash_on_hand ?? 0) > 0,
      });
      return released.length;
    });
  }

  private async gpsRestore(courierId: string, now: Date): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const rows = returnedRows<{ stage: number }>(
        await manager.query(
          `UPDATE ${tables.state} s SET
             "gps_alert_stage" = 0, "gps_alert_at" = NULL,
             "gps_alert_escalated_at" = NULL, "gps_alert_acked_at" = NULL,
             "gps_alert_acked_by" = NULL, "updated_at" = $2
           FROM (SELECT "courier_id", "gps_alert_stage" AS stage
                   FROM ${tables.state}
                  WHERE "courier_id" = $1 AND "gps_alert_stage" > 0
                    AND ("shift_id" IS NULL
                         OR COALESCE("last_seen_at", "state_changed_at") > "gps_alert_at")
                  FOR UPDATE SKIP LOCKED) prev
          WHERE s."courier_id" = prev."courier_id"
          RETURNING prev.stage AS stage`,
          [courierId, now],
        ),
      );
      if (!rows.length) return false;
      await this.events.notifyDispatchers(manager, RT.gpsAlert, {
        stage: 'restored',
        courier_id: courierId,
        previous_stage: Number(rows[0].stage),
      });
      return true;
    });
  }

  /* ─── J-08 ─────────────────────────────────────────────────────────── */

  async dayEnd(): Promise<DayEndResult> {
    const settings = await this.settings.current();
    const tezkor = await this.externals.tezkorSettings();
    const now = this.now();
    const day = dispatchDayEnd(now, tezkor.calendar, settings);
    if (!day.due) {
      return { due: false, date: day.date, closed: 0, report_created: false };
    }
    const tables = dispatchTables(this.dataSource.manager);
    const free = await this.dataSource.query<Array<{ id: string }>>(
      `SELECT "courier_id"::text AS id FROM ${tables.state}
        WHERE "shift_id" IS NOT NULL AND "work_state" IN ('online', 'break')
          AND "active_city_orders" + "active_hub_orders"
              + CASE WHEN "has_returning" THEN 1 ELSE 0 END = 0
        ORDER BY "courier_id" LIMIT ${DISPATCH_JOB_BATCH}`,
    );
    let closed = 0;
    for (const { id } of free) {
      if (await this.closeDayEnd(id, now)) closed += 1;
    }
    const reportCreated = await this.dayEndReport(day.date, now, tables);
    if (closed || reportCreated) {
      this.logger.log(
        `J-08 kun oxiri (${day.date}): ${closed} ta smena yopildi${
          reportCreated ? ', E-18 ro‘yxati tuzildi' : ''
        }`,
      );
    }
    return { due: true, date: day.date, closed, report_created: reportCreated };
  }

  private async closeDayEnd(courierId: string, now: Date): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const state = await this.lockStateSkip(manager, tables, courierId);
      if (!state?.shift_id) return false;
      const transition = nextCourierWorkState(
        state.work_state as CourierWorkState,
        'shift_end',
        { activeOrders: dispatchActiveOrders(state) },
      );
      if (!transition.ok) return false;
      await this.withdrawOffer(manager, tables, state, now);
      const closed = await closeCourierShift(manager, {
        courierId,
        shiftId: state.shift_id,
        cashOnHand: Number(state.cash_on_hand ?? 0),
        now,
        reason: 'auto_day_end',
        endedBy: null,
      });
      await this.events.notifyCourier(manager, courierId, RT.courierState, {
        work_state: 'offline',
        reason: 'day_end',
        cash_on_hand: closed.cash_on_hand,
      });
      return true;
    });
  }

  /**
   * E-18 (kuniga bir marta, `dispatch_runtime.day_end:<sana>`): qidiruvdagi
   * va biriktirilgan ishlar, buyurtmasi bor kuryerlar. Buyurtmasi borlarga
   * eslatma, dispetcherlarga `tezkor.dispatch.day_end`.
   */
  private async dayEndReport(
    date: string,
    now: Date,
    tables: DispatchTables,
  ): Promise<boolean> {
    const key = `day_end:${date}`;
    if (await this.runtime.read(key)) return false;
    const jobs = await this.dataSource.query<
      Array<{
        order_id: string;
        status: string;
        service_level: string;
        assigned_courier_id: string | null;
        escalated_at: Date | null;
        created_at: Date;
      }>
    >(
      `SELECT "order_id"::text AS order_id, "status", "service_level",
              "assigned_courier_id"::text AS assigned_courier_id,
              "escalated_at", "created_at"
         FROM ${tables.job}
        WHERE "status" IN ('searching', 'offered', 'assigned')
        ORDER BY "created_at", "order_id" LIMIT 500`,
    );
    const couriers = await this.dataSource.query<
      Array<{
        courier_id: string;
        work_state: string;
        active_city_orders: number;
        has_returning: boolean;
        cash_on_hand: number;
        last_seen_at: Date | null;
      }>
    >(
      `SELECT "courier_id"::text AS courier_id, "work_state",
              "active_city_orders", "has_returning",
              "cash_on_hand"::float8 AS cash_on_hand, "last_seen_at"
         FROM ${tables.state}
        WHERE "shift_id" IS NOT NULL
          AND ("active_city_orders" > 0 OR "has_returning")
        ORDER BY "courier_id" LIMIT 500`,
    );
    const report = {
      date,
      created_at: now.toISOString(),
      searching: jobs
        .filter((job) => job.status !== 'assigned')
        .map((job) => ({
          order_id: job.order_id,
          status: job.status,
          service_level: job.service_level,
          escalated_at: iso(job.escalated_at),
          created_at: iso(job.created_at),
        })),
      assigned: jobs
        .filter((job) => job.status === 'assigned')
        .map((job) => ({
          order_id: job.order_id,
          courier_id: job.assigned_courier_id,
          service_level: job.service_level,
        })),
      couriers_with_orders: couriers.map((row) => ({
        courier_id: row.courier_id,
        work_state: row.work_state,
        active_city_orders: Number(row.active_city_orders),
        has_returning: Boolean(row.has_returning),
        cash_on_hand: Number(row.cash_on_hand ?? 0),
        last_seen_at: iso(row.last_seen_at),
      })),
    };
    return this.dataSource.transaction(async (manager) => {
      const inserted = await manager.query<Array<{ key: string }>>(
        `INSERT INTO ${quoteTablePath(
          manager.connection.getMetadata(DispatchRuntime).tablePath,
        )} ("key", "value", "updated_at")
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT ("key") DO NOTHING RETURNING "key"`,
        [key, JSON.stringify(report), now],
      );
      if (!inserted.length) return false;
      for (const row of report.couriers_with_orders) {
        await this.events.notifyCourier(
          manager,
          row.courier_id,
          RT.courierState,
          {
            work_state: row.work_state,
            reason: 'day_end_finish_orders',
            active_orders: row.active_city_orders + (row.has_returning ? 1 : 0),
          },
        );
      }
      await this.events.notifyDispatchers(manager, RT.dayEnd, {
        date,
        searching: report.searching.length,
        assigned: report.assigned.length,
        couriers_with_orders: report.couriers_with_orders.length,
      });
      return true;
    });
  }
}
