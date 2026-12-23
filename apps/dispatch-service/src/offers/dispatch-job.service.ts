import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  dispatchEscalateAt,
  dispatchJobFromSnapshot,
  isCompleteDispatchSnapshot,
  type CityDispatchSnapshot,
} from '@app/common';
import { requireId } from '../common/dispatch-fail';
import { DispatchExternalsService } from '../common/dispatch-externals.service';
import { DispatchSettingsService } from '../common/dispatch-settings.service';
import { DispatchAssignService } from './dispatch-assign.service';
import { DispatchEventsService } from './dispatch-events.service';
import {
  dispatchTables,
  lockCourierState,
  lockJob,
  releaseCourier,
} from './dispatch-rows';

/** Sverka: bir chaqiruvda o'qiladigan buyurtma / ish soni. */
export const DISPATCH_RECONCILE_BATCH = 100;
/** Faol ish holati order-service bilan shuncha vaqtdan keyin solishtiriladi. */
export const DISPATCH_RECONCILE_MIN_AGE_MS = 30_000;
/** Qidiruvdagi buyurtma holatlari (`dispatch_job` bo'lishi shart). */
const SEARCHING_STATUSES = ['searching', 'escalated'];

export interface DispatchJobCreateResult {
  created: boolean;
  order_id: string;
  reason?: 'exists' | 'not_searching' | 'order_not_found';
}

/**
 * Elchi Tezkor (BE-03 PR-B) — `dispatch_job` hayot sikli (buyurtma
 * tomoni):
 *  - `dispatch.city_order.created` → `dispatch_job(searching)` — `order_id`
 *    PK + `ON CONFLICT DO NOTHING` (takroriy hodisa / sverka xavfsiz). Eski
 *    hodisada surat maydonlari bo'lmasa — `order.city.dispatch_snapshots`.
 *  - `dispatch.city_order.cancelled` → ish `cancelled`, ochiq taklif olib
 *    qo'yiladi (push), biriktirilgan kuryer bo'shatiladi.
 *  - sverka (J-01 ichida, ~15 s): order-service'dagi `searching` /
 *    `escalated` buyurtmalar ishsiz qolmasin (hodisa yo'qolsa — fire-and-
 *    forget), faol ishlarning buyurtmasi bekor qilingan bo'lsa — ish ham.
 */
@Injectable()
export class DispatchJobService {
  private readonly logger = new Logger(DispatchJobService.name);
  private searchingCursor: string | null = null;
  private activeCursor: string | null = null;
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly externals: DispatchExternalsService,
    private readonly settings: DispatchSettingsService,
    private readonly assign: DispatchAssignService,
    private readonly events: DispatchEventsService,
  ) {}

  async createFromEvent(payload: unknown): Promise<DispatchJobCreateResult> {
    const orderId = requireId(
      (payload as { order_id?: unknown } | null)?.order_id,
      'order_id',
    );
    let snapshot: CityDispatchSnapshot | undefined;
    if (isCompleteDispatchSnapshot(payload)) {
      snapshot = payload;
    } else {
      const [found] = await this.externals.orderSnapshots({
        order_ids: [orderId],
      });
      snapshot = found;
    }
    if (!snapshot) {
      return { created: false, order_id: orderId, reason: 'order_not_found' };
    }
    if (
      snapshot.city_status &&
      !SEARCHING_STATUSES.includes(snapshot.city_status)
    ) {
      return { created: false, order_id: orderId, reason: 'not_searching' };
    }
    return this.insert(snapshot);
  }

  /** Surat → ish (bor bo'lsa — o'zgarmaydi). */
  async insert(
    snapshot: CityDispatchSnapshot,
  ): Promise<DispatchJobCreateResult> {
    const settings = await this.settings.current();
    const seed = dispatchJobFromSnapshot(snapshot);
    const now = this.now();
    const tables = dispatchTables(this.dataSource.manager);
    const escalateAt = dispatchEscalateAt(
      seed.created_at,
      seed.service_level,
      settings,
    );
    const escalated = snapshot.city_status === 'escalated';
    const steps = settings.radius_steps_m;
    const rows = await this.dataSource.query<Array<{ order_id: string }>>(
      `INSERT INTO ${tables.job}
         ("order_id", "market_id", "priority", "status", "mode",
          "service_level", "size_class", "pickup_point_id", "pickup_lat",
          "pickup_lng", "pickup_district_id", "dropoff_lat", "dropoff_lng",
          "dropoff_district_id", "payment_method", "cod_amount",
          "max_cash_exposure", "requires_thermo", "distance_m",
          "delivery_fee", "radius_m", "next_action_at", "escalate_at",
          "escalated_at", "created_at", "updated_at")
       VALUES ($1, $2, $3, 'searching', 'auto', $4, $5, $6, $7, $8, $9, $10,
               $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22,
               $20, $20)
       ON CONFLICT ("order_id") DO NOTHING
       RETURNING "order_id"::text AS order_id`,
      [
        seed.order_id,
        seed.market_id,
        seed.priority,
        seed.service_level,
        seed.size_class,
        seed.pickup_point_id,
        seed.pickup_lat,
        seed.pickup_lng,
        seed.pickup_district_id,
        seed.dropoff_lat,
        seed.dropoff_lng,
        seed.dropoff_district_id,
        seed.payment_method.slice(0, 16),
        seed.cod_amount,
        seed.max_cash_exposure,
        seed.requires_thermo,
        seed.distance_m === null ? null : Math.round(seed.distance_m),
        seed.delivery_fee,
        escalated ? steps[steps.length - 1] : steps[0],
        now,
        escalateAt,
        escalated ? now : null,
      ],
    );
    return rows.length
      ? { created: true, order_id: seed.order_id }
      : { created: false, order_id: seed.order_id, reason: 'exists' };
  }

  async cancelFromEvent(payload: unknown) {
    const orderId = requireId(
      (payload as { order_id?: unknown } | null)?.order_id,
      'order_id',
    );
    return this.dataSource.transaction((manager) =>
      this.cancelIn(manager, orderId),
    );
  }

  /** Ish bekor (idempotent): taklif olib qo'yiladi, kuryer bo'shatiladi. */
  async cancelIn(manager: EntityManager, orderId: string) {
    const tables = dispatchTables(manager);
    const now = this.now();
    const job = await lockJob(manager, tables, orderId);
    if (!job) return { cancelled: false, order_id: orderId, status: null };
    if (job.status === 'cancelled' || job.status === 'done') {
      return { cancelled: false, order_id: orderId, status: job.status };
    }
    await this.assign.withdrawPending(
      manager,
      tables,
      orderId,
      'order_cancelled',
      now,
    );
    if (job.status === 'assigned' && job.assigned_courier_id) {
      await lockCourierState(manager, tables, job.assigned_courier_id);
      await releaseCourier(manager, tables, job.assigned_courier_id, now);
      await this.events.notifyCourier(
        manager,
        job.assigned_courier_id,
        RT.orderCancelled,
        { order_id: orderId },
      );
    }
    await manager.query(
      `UPDATE ${tables.job} SET
          "status" = 'cancelled', "cancelled_at" = $2,
          "next_action_at" = NULL, "assignment_ack_due_at" = NULL,
          "version" = "version" + 1, "updated_at" = $2
        WHERE "order_id" = $1`,
      [orderId, now],
    );
    return { cancelled: true, order_id: orderId, status: 'cancelled' };
  }

  /**
   * Sverka (bir bosqich, chegaralangan): (a) qidiruvdagi buyurtmalar —
   * ishsizlariga ish ochiladi; (b) faol ishlar — buyurtmasi bekor
   * qilinganlari bekor. Kursorlar xotirada aylanadi.
   */
  async reconcile(): Promise<{ created: number; cancelled: number }> {
    let created = 0;
    let cancelled = 0;
    const searching = await this.externals.orderSnapshots({
      after_order_id: this.searchingCursor,
      limit: DISPATCH_RECONCILE_BATCH,
    });
    this.searchingCursor =
      searching.length < DISPATCH_RECONCILE_BATCH
        ? null
        : String(searching[searching.length - 1].order_id);
    for (const snapshot of searching) {
      if (!isCompleteDispatchSnapshot(snapshot)) continue;
      if ((await this.insert(snapshot)).created) created += 1;
    }

    const tables = dispatchTables(this.dataSource.manager);
    const before = new Date(
      this.now().getTime() - DISPATCH_RECONCILE_MIN_AGE_MS,
    );
    const active = await this.dataSource.query<
      Array<{ order_id: string; status: string }>
    >(
      `SELECT "order_id"::text AS order_id, "status" FROM ${tables.job}
        WHERE "status" IN ('searching', 'offered', 'assigned')
          AND "updated_at" < $1
          AND ($2::bigint IS NULL OR "order_id" > $2::bigint)
        ORDER BY "order_id"
        LIMIT ${DISPATCH_RECONCILE_BATCH}`,
      [before, this.activeCursor],
    );
    this.activeCursor =
      active.length < DISPATCH_RECONCILE_BATCH
        ? null
        : active[active.length - 1].order_id;
    if (active.length) {
      const snapshots = await this.externals.orderSnapshots({
        order_ids: active.map((row) => row.order_id),
      });
      const byId = new Map(snapshots.map((s) => [String(s.order_id), s]));
      for (const row of active) {
        const snapshot = byId.get(row.order_id);
        if (snapshot?.city_status === 'cancelled') {
          const result = await this.dataSource.transaction((manager) =>
            this.cancelIn(manager, row.order_id),
          );
          if (result.cancelled) cancelled += 1;
        }
      }
    }
    if (created || cancelled) {
      this.logger.warn(
        `Sverka: ${created} ta ish ochildi, ${cancelled} ta bekor qilindi (hodisa yo'qolgan)`,
      );
    }
    return { created, cancelled };
  }
}
