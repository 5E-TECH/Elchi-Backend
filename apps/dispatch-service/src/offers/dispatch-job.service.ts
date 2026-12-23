import { Injectable, Logger, Optional } from '@nestjs/common';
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
import { DispatchRuntimeService } from '../jobs/dispatch-runtime.service';
import { DispatchAssignService } from './dispatch-assign.service';
import { DispatchEventsService } from './dispatch-events.service';
import {
  dispatchTables,
  lockCourierState,
  lockJob,
  releaseCourier,
  withdrawUnavailableOffer,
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

/** `dispatch.city_order.assigned` (order-service qo'lda rejim, DP-09). */
export interface CityOrderAssignedEvent {
  order_id?: unknown;
  courier_id?: unknown;
  assigned_at?: unknown;
  actor?: { id?: unknown; role?: unknown } | null;
  snapshot?: unknown;
}

export interface DispatchAdoptResult {
  order_id: string;
  adopted: boolean;
  reason?:
    'already_assigned' | 'job_closed' | 'order_not_found' | 'released_other';
  previous_courier_id?: string | null;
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
    // PR-C (DP-09): qo'lda rejim ijarasi faol — yangi ish `mode = manual`.
    @Optional() private readonly runtime?: DispatchRuntimeService,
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

  /**
   * Surat → ish (bor bo'lsa — o'zgarmaydi). Rejim: aniq berilmasa — qo'lda
   * rejim ijarasi faol bo'lsa `manual` (J-01 tegmaydi; tiklanganda
   * avtomatikka qaytadi), aks holda `auto`.
   */
  async insert(
    snapshot: CityDispatchSnapshot,
    options: { mode?: 'auto' | 'manual' } = {},
  ): Promise<DispatchJobCreateResult> {
    const settings = await this.settings.current();
    const seed = dispatchJobFromSnapshot(snapshot);
    const now = this.now();
    const mode =
      options.mode ??
      ((await this.runtime?.manualMode(now))?.active ? 'manual' : 'auto');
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
       VALUES ($1, $2, $3, 'searching', $23, $4, $5, $6, $7, $8, $9, $10,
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
        mode,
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
   * DP-09: dispatch ishlamagan payt dispetcher order-service orqali
   * biriktirdi (`dispatch.city_order.assigned`) — ish (yo'q bo'lsa —
   * suratdan) `assigned`, `mode = manual`; ochiq taklif olib qo'yiladi,
   * oldin boshqa kuryerga biriktirilgan bo'lsa — u bo'shatiladi va xabar
   * oladi; yangi kuryer band (faol +1, `online` → `on_order`) — smena /
   * limit tekshirilmaydi (order-service tekshirgan; haqiqat — buyurtma).
   * Takror hodisa — `already_assigned`.
   */
  async adoptAssigned(
    payload: CityOrderAssignedEvent,
  ): Promise<DispatchAdoptResult> {
    const orderId = requireId(payload?.order_id, 'order_id');
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const tables = dispatchTables(this.dataSource.manager);
    const exists = await lockJob(this.dataSource.manager, tables, orderId, '');
    if (!exists) {
      const snapshot = isCompleteDispatchSnapshot(payload?.snapshot)
        ? payload.snapshot
        : (await this.externals.orderSnapshots({ order_ids: [orderId] }))[0];
      if (!snapshot) {
        return { order_id: orderId, adopted: false, reason: 'order_not_found' };
      }
      await this.insert(
        { ...snapshot, city_status: 'searching' },
        { mode: 'manual' },
      );
    }
    const at =
      typeof payload?.assigned_at === 'string'
        ? new Date(payload.assigned_at)
        : new Date(NaN);
    return this.dataSource.transaction((manager) =>
      this.adoptIn(
        manager,
        orderId,
        courierId,
        Number.isFinite(at.getTime()) ? at : this.now(),
      ),
    );
  }

  async adoptIn(
    manager: EntityManager,
    orderId: string,
    courierId: string,
    assignedAt: Date,
  ): Promise<DispatchAdoptResult> {
    const tables = dispatchTables(manager);
    const now = this.now();
    const job = await lockJob(manager, tables, orderId);
    if (!job) {
      return { order_id: orderId, adopted: false, reason: 'order_not_found' };
    }
    if (job.status === 'cancelled' || job.status === 'done') {
      return { order_id: orderId, adopted: false, reason: 'job_closed' };
    }
    if (job.status === 'assigned' && job.assigned_courier_id === courierId) {
      return { order_id: orderId, adopted: false, reason: 'already_assigned' };
    }
    await this.assign.withdrawPending(
      manager,
      tables,
      orderId,
      'reassigned',
      now,
    );
    let previous: string | null = null;
    if (job.status === 'assigned' && job.assigned_courier_id) {
      previous = job.assigned_courier_id;
      await lockCourierState(manager, tables, previous);
      await releaseCourier(manager, tables, previous, now);
      await this.events.notifyCourier(manager, previous, RT.orderUnassigned, {
        order_id: orderId,
        reason: 'reassigned',
      });
    }
    const state = await lockCourierState(manager, tables, courierId);
    // Boshqa ishning ochiq taklifi — endi band, olib qo'yiladi.
    await withdrawUnavailableOffer(
      manager,
      tables,
      (m, id, body) =>
        this.events.notifyCourier(m, id, RT.offerWithdrawn, body),
      { courierId, offerId: state.pending_offer_id, now },
    );
    await manager.query(
      `UPDATE ${tables.state} SET
          "active_city_orders" = "active_city_orders" + 1,
          "state_changed_at" = CASE WHEN "work_state" = 'online' THEN $2::timestamptz ELSE "state_changed_at" END,
          "work_state" = CASE WHEN "work_state" = 'online' THEN 'on_order' ELSE "work_state" END,
          "pending_offer_id" = NULL, "consecutive_unanswered" = 0,
          "updated_at" = $2
        WHERE "courier_id" = $1`,
      [courierId, now],
    );
    await manager.query(
      `UPDATE ${tables.job} SET
          "status" = 'assigned', "mode" = 'manual',
          "assigned_courier_id" = $2, "assigned_by" = 'dispatcher',
          "assigned_at" = $3, "assignment_ack_due_at" = NULL,
          "assignment_ack_at" = NULL, "ack_escalated_at" = NULL,
          "next_action_at" = NULL, "version" = "version" + 1, "updated_at" = $4
        WHERE "order_id" = $1`,
      [orderId, courierId, assignedAt, now],
    );
    await this.events.notifyCourier(manager, courierId, RT.orderAssigned, {
      order_id: orderId,
      assigned_by: 'dispatcher',
      manual: true,
    });
    this.logger.log(
      `Qo'lda biriktirish solishtirildi (DP-09): buyurtma ${orderId} → kuryer ${courierId}${
        previous ? ` (oldingi ${previous} bo'shatildi)` : ''
      }`,
    );
    return {
      order_id: orderId,
      adopted: true,
      previous_courier_id: previous,
      ...(previous ? { reason: 'released_other' as const } : {}),
    };
  }

  /**
   * Sverka (bir bosqich, chegaralangan): (a) qidiruvdagi buyurtmalar —
   * ishsizlariga ish ochiladi; (b) faol ishlar — buyurtmasi bekor
   * qilinganlari bekor, qo'lda biriktirilganlari (DP-09) solishtiriladi.
   * Kursorlar xotirada aylanadi.
   */
  async reconcile(): Promise<{
    created: number;
    cancelled: number;
    adopted: number;
  }> {
    let created = 0;
    let cancelled = 0;
    let adopted = 0;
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
      Array<{
        order_id: string;
        status: string;
        excluded_courier_ids: string[];
      }>
    >(
      `SELECT "order_id"::text AS order_id, "status",
              "excluded_courier_ids"::text[] AS excluded_courier_ids
         FROM ${tables.job}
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
          continue;
        }
        // DP-09 xavfsizlik to'ri: buyurtma qo'lda biriktirilgan, ish hali
        // qidiruvda (hodisa yo'qolgan / kechikkan). Shu ishdan chiqarilgan
        // kuryer (T-05 yo'lda) qayta olinmaydi.
        const courierId = snapshot?.assigned_courier_id
          ? String(snapshot.assigned_courier_id)
          : null;
        if (
          courierId &&
          snapshot?.city_status === 'assigned' &&
          row.status !== 'assigned' &&
          !row.excluded_courier_ids.includes(courierId)
        ) {
          const result = await this.dataSource.transaction((manager) =>
            this.adoptIn(manager, row.order_id, courierId, this.now()),
          );
          if (result.adopted) adopted += 1;
        }
      }
    }
    if (created || cancelled || adopted) {
      this.logger.warn(
        `Sverka: ${created} ta ish ochildi, ${cancelled} ta bekor qilindi, ${adopted} ta qo'lda biriktirish solishtirildi (hodisa yo'qolgan)`,
      );
    }
    return { created, cancelled, adopted };
  }
}
