import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  GPS_ALERT_STAGES,
  TEZKOR_DISPATCH_ERROR_CODES,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  dispatchActiveOrders,
  tashkentClock,
} from '@app/common';
import { dispatchFail, requireId } from '../common/dispatch-fail';
import { DispatchEventsService } from '../offers/dispatch-events.service';
import { DispatchJobService } from '../offers/dispatch-job.service';
import { dispatchRequesterRole } from '../offers/dispatch-offer.service';
import { dispatchTables, returnedRows } from '../offers/dispatch-rows';
import { DispatchRuntimeService } from './dispatch-runtime.service';
import { JOB_STATE_COLUMNS } from './dispatch-background.service';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LIMIT = 100;
const REASON_MAX = 200;

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

export interface ManualModePayload {
  on?: unknown;
  lease_seconds?: unknown;
  reason?: unknown;
}

export interface GpsAlertAckPayload {
  courier_id?: unknown;
  requester?: { id?: unknown; roles?: unknown };
  request_id?: string;
}

/**
 * Elchi Tezkor (BE-03 PR-C) — tizim RPC'lari:
 *  - `dispatch.system.health` — J-35 (gateway) uchun: J-01 yurak urishi,
 *    navbat kechikishi, qo'lda rejim, fon ishlari yurak urishlari;
 *  - `dispatch.system.manual_mode` — DP-09 ijarasi (yoqish / o'chirish;
 *    o'chirganda qo'lda ishlar avtomatikka va sverka);
 *  - `dispatch.gps_alert.list | ack` — E-05 paneli;
 *  - `dispatch.day_end.get` — J-08 E-18 ro'yxati.
 */
@Injectable()
export class DispatchSystemService {
  private readonly logger = new Logger(DispatchSystemService.name);
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly runtime: DispatchRuntimeService,
    private readonly jobs: DispatchJobService,
    private readonly events: DispatchEventsService,
  ) {}

  async health() {
    return { success: true, data: await this.runtime.health() };
  }

  async manualMode(payload: ManualModePayload) {
    if (typeof payload?.on !== 'boolean') {
      dispatchFail(400, '`on` (true | false) shart', {
        code: TEZKOR_DISPATCH_ERROR_CODES.INPUT_INVALID,
        field: 'on',
      });
    }
    if (payload.on) {
      const view = await this.runtime.enableManualMode({
        leaseSeconds: Number(payload.lease_seconds ?? 60),
        reason:
          typeof payload.reason === 'string'
            ? payload.reason.trim().slice(0, REASON_MAX) || null
            : null,
      });
      return { success: true, data: { manual_mode: view, resumed: 0 } };
    }
    const { resumed } = await this.runtime.disableManualMode();
    // Tiklanish: ishsiz qolgan / qo'lda biriktirilgan buyurtmalar solishtiriladi.
    let reconcile: Awaited<ReturnType<DispatchJobService['reconcile']>> | null =
      null;
    try {
      reconcile = await this.jobs.reconcile();
    } catch (error) {
      this.logger.warn(
        `Qo'lda rejimdan chiqish sverkasi bajarilmadi (${(error as Error).message}) — J-01 keyingi turda`,
      );
    }
    return {
      success: true,
      data: {
        manual_mode: await this.runtime.manualMode(),
        resumed,
        reconcile,
      },
    };
  }

  /* ─── E-05 paneli ──────────────────────────────────────────────────── */

  async gpsAlertList(payload: { page?: unknown; limit?: unknown }) {
    const page = Math.max(1, Math.floor(Number(payload?.page) || 1));
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, Math.floor(Number(payload?.limit) || 50)),
    );
    const tables = dispatchTables(this.dataSource.manager);
    const [{ total }] = await this.dataSource.query<Array<{ total: number }>>(
      `SELECT count(*)::int AS total FROM ${tables.state} WHERE "gps_alert_stage" > 0`,
    );
    const rows = await this.dataSource.query<
      Array<
        Record<string, unknown> & {
          courier_id: string;
          gps_alert_stage: number;
          order_ids: string[] | null;
        }
      >
    >(
      `SELECT ${JOB_STATE_COLUMNS},
              (SELECT array_agg(j."order_id"::text ORDER BY j."order_id")
                 FROM ${tables.job} j
                WHERE j."status" = 'assigned'
                  AND j."assigned_courier_id" = s."courier_id") AS order_ids
         FROM ${tables.state} s
        WHERE "gps_alert_stage" > 0
        ORDER BY "gps_alert_stage" DESC, "gps_alert_at" ASC, "courier_id"
        LIMIT $1 OFFSET $2`,
      [limit, (page - 1) * limit],
    );
    const now = this.now();
    return {
      success: true,
      data: {
        items: rows.map((row) => {
          const lastSeen = (row.last_seen_at ??
            row.state_changed_at) as Date | null;
          return {
            courier_id: row.courier_id,
            stage:
              Number(row.gps_alert_stage) === GPS_ALERT_STAGES.escalated
                ? 'escalated'
                : 'alert',
            work_state: row.work_state,
            last_seen_at: iso(lastSeen),
            silent_seconds: lastSeen
              ? Math.max(
                  0,
                  Math.floor(
                    (now.getTime() - new Date(lastSeen).getTime()) / 1000,
                  ),
                )
              : null,
            lat: row.lat === null ? null : Number(row.lat),
            lng: row.lng === null ? null : Number(row.lng),
            alert_at: iso(row.gps_alert_at as Date | null),
            escalated_at: iso(row.gps_alert_escalated_at as Date | null),
            acked_at: iso(row.gps_alert_acked_at as Date | null),
            acked_by: (row.gps_alert_acked_by as string | null) ?? null,
            active_orders: dispatchActiveOrders(
              row as unknown as Parameters<typeof dispatchActiveOrders>[0],
            ),
            cash_on_hand: Number(row.cash_on_hand ?? 0),
            order_ids: row.order_ids ?? [],
          };
        }),
        meta: { page, limit, total },
      },
    };
  }

  /** Dispetcher «ko'rdim»: panel belgisi (bosqichlarni to'xtatmaydi). */
  async gpsAlertAck(payload: GpsAlertAckPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const requesterId = requireId(payload?.requester?.id, 'requester.id');
    if (!dispatchRequesterRole(payload?.requester?.roles)) {
      dispatchFail(403, 'Bu amal faqat dispetcher uchun');
    }
    const now = this.now();
    const row = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const [updated] = returnedRows<{ stage: number; acked_at: Date }>(
        await manager.query(
          `UPDATE ${tables.state} SET
             "gps_alert_acked_at" = COALESCE("gps_alert_acked_at", $2),
             "gps_alert_acked_by" = COALESCE("gps_alert_acked_by", $3::bigint),
             "updated_at" = $2
           WHERE "courier_id" = $1 AND "gps_alert_stage" > 0
           RETURNING "gps_alert_stage" AS stage, "gps_alert_acked_at" AS acked_at`,
          [courierId, now, requesterId],
        ),
      );
      if (!updated) {
        dispatchFail(404, "Kuryerda ochiq «aloqa yo'q» ogohlantirishi yo'q", {
          code: CODES.GPS_ALERT_NOT_FOUND,
        });
      }
      await this.events.notifyDispatchers(manager, RT.gpsAlert, {
        stage: 'acked',
        courier_id: courierId,
        acked_by: requesterId,
      });
      return updated;
    });
    return {
      success: true,
      data: {
        courier_id: courierId,
        stage:
          Number(row.stage) === GPS_ALERT_STAGES.escalated
            ? 'escalated'
            : 'alert',
        acked_at: iso(row.acked_at),
      },
    };
  }

  /* ─── J-08 E-18 ────────────────────────────────────────────────────── */

  async dayEndGet(payload: { date?: unknown }) {
    const raw = typeof payload?.date === 'string' ? payload.date.trim() : '';
    if (raw && !DATE_RE.test(raw)) {
      dispatchFail(400, 'Sana YYYY-MM-DD bo‘lsin', {
        code: TEZKOR_DISPATCH_ERROR_CODES.INPUT_INVALID,
        field: 'date',
      });
    }
    // Sana berilmasa — bugungi, yo'q bo'lsa kechagi (tun yarmidan keyin).
    const now = this.now();
    const dates = raw
      ? [raw]
      : [
          tashkentClock(now).date,
          tashkentClock(new Date(now.getTime() - 24 * 3_600_000)).date,
        ];
    for (const date of dates) {
      const report = await this.runtime.read(`day_end:${date}`);
      if (report) return { success: true, data: { date, ready: true, report } };
    }
    return {
      success: true,
      data: { date: dates[0], ready: false, report: null },
    };
  }
}
