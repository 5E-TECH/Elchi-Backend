import { Injectable, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  COURIER_COD_BLOCK_REASONS,
  DISPATCH_DECLINE_REASONS,
  DISPATCH_OFFER_REJECT_REASONS,
  DISPATCH_UNASSIGN_REASONS,
  TEZKOR_CASH_OVERRIDE_ROLES,
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_DISPATCH_ERROR_CODES,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
  TEZKOR_DISPATCH_JOB_ROLES,
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  buildDispatchEarningSnapshot,
  classifyManualAssign,
  dispatchActiveOrders,
  dispatchJobIsCod,
  dispatchRouteDistanceM,
  isCourierCodBlockReason,
  normalizeCourierCodBlockReasons,
  type CourierCodBlockReason,
} from '@app/common';
import {
  dispatchFail,
  requireId,
  rethrowRemote,
} from '../common/dispatch-fail';
import { DispatchExternalsService } from '../common/dispatch-externals.service';
import { DispatchSettingsService } from '../common/dispatch-settings.service';
import {
  DispatchAssignService,
  type DispatchAssignActor,
} from './dispatch-assign.service';
import { DispatchCandidateService } from './dispatch-candidate.service';
import { DispatchEventsService } from './dispatch-events.service';
import {
  JOB_COLUMNS,
  OFFER_COLUMNS,
  candidateJobOf,
  dispatchTables,
  lockCourierState,
  lockJob,
  releaseCourier,
  type JobRow,
  type OfferRow,
  type StateRow,
} from './dispatch-rows';

export interface CourierOfferPayload {
  courier_id?: unknown;
  id?: unknown;
  reason?: unknown;
  comment?: unknown;
  request_id?: string;
}

export interface DispatchRequester {
  id?: unknown;
  roles?: unknown;
}

export interface JobListPayload {
  status?: unknown;
  escalated?: unknown;
  /** PR-C: `true` — J-06 «Ko'rdim» muddati o'tgan biriktirishlar. */
  ack_overdue?: unknown;
  page?: unknown;
  limit?: unknown;
}

export interface JobUnassignPayload {
  id?: unknown;
  reason?: unknown;
  comment?: unknown;
  requester?: DispatchRequester;
  request_id?: string;
}

export interface ManualAssignPayload {
  id?: unknown;
  courier_id?: unknown;
  cash_override_reason?: unknown;
  requester?: DispatchRequester;
  request_id?: string;
}

export interface CodBlockChangedPayload {
  courier_id?: unknown;
  reasons?: unknown;
  reason?: unknown;
  blocked?: unknown;
}

const JOB_STATUSES = ['searching', 'offered', 'assigned', 'cancelled', 'done'];
const ACTIVE_JOB_STATUSES = ['searching', 'offered', 'assigned'];
const MAX_LIMIT = 100;
const COMMENT_MAX = 500;

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

const invalid = (field: string, message: string): never =>
  dispatchFail(400, message, {
    code: TEZKOR_DISPATCH_ERROR_CODES.INPUT_INVALID,
    field,
  });

/** Rollar ichidan eng kattasi (T-04 aktori va limit oshirish uchun). */
export function dispatchRequesterRole(roles: unknown): string | null {
  const list = Array.isArray(roles) ? roles.map(String) : [];
  const override = TEZKOR_CASH_OVERRIDE_ROLES.find((role) =>
    list.includes(role),
  );
  if (override) return override;
  return TEZKOR_DISPATCH_JOB_ROLES.find((role) => list.includes(role)) ?? null;
}

/**
 * Elchi Tezkor (BE-03 PR-B) — kuryer va dispetcher amallari:
 *  - kuryer: joriy taklif, qabul (T-04), rad etish, «Ko'rdim, boshladim»,
 *    «Bajara olmayman» (T-05);
 *  - dispetcher: ishlar ro'yxati, ish va takliflar tarixi, qo'lda
 *    biriktirish (shtat — darhol, o'zini o'zi band — dispetcher taklifi);
 *  - finance: COD bloki sabablari.
 *
 * Poygalar: hamma o'zgarish bitta tranzaksiyada, qulf tartibi `dispatch_job`
 * → `courier_state` → `dispatch_offer`. Ikki kuryer bir vaqtda qabul qilsa —
 * ish qulfi ularni ketma-ket qiladi: birinchisi `assigned`, ikkinchisi 409
 * `TEZKOR_OFFER_ALREADY_TAKEN`. Muddat o'tgan — 409 `TEZKOR_OFFER_EXPIRED`,
 * bekor qilingan buyurtma — 409 `TEZKOR_JOB_NOT_SEARCHING`.
 */
@Injectable()
export class DispatchOfferService {
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly settings: DispatchSettingsService,
    private readonly candidates: DispatchCandidateService,
    private readonly assign: DispatchAssignService,
    private readonly events: DispatchEventsService,
    // PR-C: dispetcher T-05 oldidan buyurtma holati (tovar olinmaganmi).
    @Optional() private readonly externals?: DispatchExternalsService,
  ) {}

  /* ─── kuryer ─────────────────────────────────────────────────────────── */

  async current(payload: CourierOfferPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const tables = dispatchTables(this.dataSource.manager);
    const now = this.now();
    const [offer] = await this.dataSource.query<OfferRow[]>(
      `SELECT ${OFFER_COLUMNS} FROM ${tables.offer}
        WHERE "courier_id" = $1 AND "status" = 'pending' AND "expires_at" > $2
        ORDER BY "sent_at" DESC LIMIT 1`,
      [courierId, now],
    );
    const job = offer
      ? await lockJob(this.dataSource.manager, tables, offer.order_id, '')
      : null;
    const assigned = await this.dataSource.query<JobRow[]>(
      `SELECT ${JOB_COLUMNS} FROM ${tables.job}
        WHERE "assigned_courier_id" = $1 AND "status" = 'assigned'
        ORDER BY "assigned_at"`,
      [courierId],
    );
    return {
      success: true,
      data: {
        offer: offer && job ? this.offerView(offer, job, now) : null,
        assignments: assigned.map((row) => ({
          order_id: row.order_id,
          assigned_by: row.assigned_by,
          assigned_at: iso(row.assigned_at),
          ack_due_at: iso(row.assignment_ack_due_at),
          acked_at: iso(row.assignment_ack_at),
        })),
      },
    };
  }

  /**
   * T-04: qabul. Idempotent: o'sha kuryerning allaqachon qabul qilingan
   * taklifi — o'sha javob.
   */
  async accept(payload: CourierOfferPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const offerId = requireId(payload?.id, 'id');
    const settings = await this.settings.current();
    const result = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const now = this.now();
      const offer0 = await this.offerOf(manager, offerId, courierId);
      const job = await lockJob(manager, tables, offer0.order_id);
      if (!job) return this.notFound();
      const state = await lockCourierState(manager, tables, courierId);
      const [offer] = await manager.query<OfferRow[]>(
        `SELECT ${OFFER_COLUMNS} FROM ${tables.offer} WHERE "id" = $1 FOR UPDATE`,
        [offerId],
      );
      if (offer.status === 'accepted') {
        return { offer, job, replay: true };
      }
      this.assertOfferOpen(offer, job, courierId, now);
      this.assertCourierCanTake(job, state, settings.max_active_city_orders);

      await manager.query(
        `UPDATE ${tables.offer} SET "status" = 'accepted', "responded_at" = $2
          WHERE "id" = $1`,
        [offerId, now],
      );
      await manager.query(
        `UPDATE ${tables.state} SET
            "active_city_orders" = "active_city_orders" + 1,
            "work_state" = 'on_order',
            "state_changed_at" = CASE WHEN "work_state" <> 'on_order' THEN $2::timestamptz ELSE "state_changed_at" END,
            "pending_offer_id" = NULL,
            "consecutive_unanswered" = 0,
            "updated_at" = $2
          WHERE "courier_id" = $1`,
        [courierId, now],
      );
      const assignedBy = offer.kind === 'dispatcher' ? 'dispatcher' : 'auto';
      await manager.query(
        `UPDATE ${tables.job} SET
            "status" = 'assigned', "assigned_courier_id" = $2,
            "assigned_by" = $3, "assigned_at" = $4,
            "assignment_ack_due_at" = NULL, "assignment_ack_at" = NULL,
            "next_action_at" = NULL, "version" = "version" + 1,
            "updated_at" = $4
          WHERE "order_id" = $1`,
        [job.order_id, courierId, assignedBy, now],
      );
      await this.events.orderCommand(manager, TEZKOR_CITY_ORDER_CMD.assign, {
        order_id: job.order_id,
        courier_id: courierId,
        offer_id: offerId,
        assigned_by: assignedBy,
        actor: { id: courierId, role: 'courier' },
        assigned_at: now.toISOString(),
        ack_due_at: null,
        earning_snapshot: offer.earning_snapshot,
        request_id: `dispatch:assign:${job.order_id}:offer:${offerId}`,
      });
      return {
        offer: { ...offer, status: 'accepted' as const, responded_at: now },
        job,
        replay: false,
      };
    });
    return {
      success: true,
      data: {
        offer_id: result.offer.id,
        order_id: result.job.order_id,
        status: 'accepted',
        assigned_at: iso(result.offer.responded_at),
        earning: result.offer.earning_snapshot,
      },
    };
  }

  async reject(payload: CourierOfferPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const offerId = requireId(payload?.id, 'id');
    const reason = this.rejectReason(payload?.reason);
    await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const now = this.now();
      const offer0 = await this.offerOf(manager, offerId, courierId);
      const job = await lockJob(manager, tables, offer0.order_id);
      if (!job) return this.notFound();
      await lockCourierState(manager, tables, courierId);
      const [offer] = await manager.query<OfferRow[]>(
        `SELECT ${OFFER_COLUMNS} FROM ${tables.offer} WHERE "id" = $1 FOR UPDATE`,
        [offerId],
      );
      if (offer.status === 'rejected') return;
      this.assertOfferOpen(offer, job, courierId, now);
      await manager.query(
        `UPDATE ${tables.offer} SET "status" = 'rejected', "responded_at" = $2,
            "reject_reason" = $3
          WHERE "id" = $1`,
        [offerId, now, reason],
      );
      await manager.query(
        `UPDATE ${tables.state} SET "pending_offer_id" = NULL,
            "consecutive_unanswered" = 0, "updated_at" = $3
          WHERE "courier_id" = $1 AND "pending_offer_id" = $2::bigint`,
        [courierId, offerId, now],
      );
      await manager.query(
        `UPDATE ${tables.job} SET "status" = 'searching', "next_action_at" = $2,
            "version" = "version" + 1, "updated_at" = $2
          WHERE "order_id" = $1 AND "status" = 'offered'`,
        [job.order_id, now],
      );
    });
    return {
      success: true,
      data: { offer_id: offerId, status: 'rejected', reject_reason: reason },
    };
  }

  /** Shtat kuryeri «Ko'rdim, boshladim» (idempotent). */
  async ack(payload: CourierOfferPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const orderId = requireId(payload?.id, 'id');
    const ackedAt = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const now = this.now();
      const job = await lockJob(manager, tables, orderId);
      this.assertAssignedTo(job, courierId);
      if (job!.assignment_ack_at) return new Date(job!.assignment_ack_at);
      await manager.query(
        `UPDATE ${tables.job} SET "assignment_ack_at" = $2, "updated_at" = $2
          WHERE "order_id" = $1`,
        [orderId, now],
      );
      await this.events.orderCommand(
        manager,
        TEZKOR_CITY_ORDER_CMD.assignmentAck,
        {
          order_id: orderId,
          courier_id: courierId,
          acked_at: now.toISOString(),
          request_id: `dispatch:ack:${orderId}:${courierId}`,
        },
      );
      return now;
    });
    return {
      success: true,
      data: { order_id: orderId, acked_at: ackedAt.toISOString() },
    };
  }

  /**
   * T-05 «Bajara olmayman»: ish qidiruvga qaytadi (shu kuryer chiqariladi),
   * kuryer bo'shatiladi, order-service'ga T-05 (sabab bilan).
   */
  async decline(payload: CourierOfferPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const orderId = requireId(payload?.id, 'id');
    const reason =
      typeof payload?.reason === 'string' ? payload.reason.trim() : '';
    if (!(DISPATCH_DECLINE_REASONS as readonly string[]).includes(reason)) {
      invalid('reason', 'Sabab tanlanishi shart');
    }
    const comment = this.comment(payload?.comment);
    await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const now = this.now();
      const job = await lockJob(manager, tables, orderId);
      this.assertAssignedTo(job, courierId);
      await lockCourierState(manager, tables, courierId);
      await manager.query(
        `UPDATE ${tables.job} SET
            "status" = 'searching', "assigned_courier_id" = NULL,
            "assigned_by" = NULL, "assigned_at" = NULL,
            "assignment_ack_due_at" = NULL, "assignment_ack_at" = NULL,
            "excluded_courier_ids" = CASE
              WHEN $2::bigint = ANY("excluded_courier_ids") THEN "excluded_courier_ids"
              ELSE array_append("excluded_courier_ids", $2::bigint) END,
            "next_action_at" = $3, "version" = "version" + 1, "updated_at" = $3
          WHERE "order_id" = $1`,
        [orderId, courierId, now],
      );
      await releaseCourier(manager, tables, courierId, now);
      await this.events.orderCommand(manager, TEZKOR_CITY_ORDER_CMD.unassign, {
        order_id: orderId,
        courier_id: courierId,
        reason_code: reason,
        comment,
        actor: { id: courierId, role: 'courier' },
        request_id: `dispatch:unassign:${orderId}:${job!.version + 1}`,
      });
    });
    return { success: true, data: { order_id: orderId, status: 'searching' } };
  }

  /* ─── dispetcher ─────────────────────────────────────────────────────── */

  async list(payload: JobListPayload) {
    const status =
      payload?.status === undefined || payload?.status === ''
        ? null
        : typeof payload.status === 'string'
          ? payload.status
          : '';
    if (status !== null && !JOB_STATUSES.includes(status)) {
      invalid('status', 'Holat noto‘g‘ri');
    }
    const escalated =
      payload?.escalated === true || payload?.escalated === 'true'
        ? true
        : payload?.escalated === false || payload?.escalated === 'false'
          ? false
          : null;
    const ackOverdue =
      payload?.ack_overdue === true || payload?.ack_overdue === 'true';
    const page = Math.max(1, Math.floor(Number(payload?.page) || 1));
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, Math.floor(Number(payload?.limit) || 20)),
    );
    const tables = dispatchTables(this.dataSource.manager);
    const statuses = status ? [status] : ACTIVE_JOB_STATUSES;
    const where = `"status" = ANY($1::text[])
       AND ($2::boolean IS NULL
            OR ($2::boolean AND "escalated_at" IS NOT NULL)
            OR (NOT $2::boolean AND "escalated_at" IS NULL))
       ${
         ackOverdue
           ? `AND "status" = 'assigned' AND "assignment_ack_at" IS NULL
              AND "ack_escalated_at" IS NOT NULL`
           : ''
       }`;
    const [{ total }] = await this.dataSource.query<Array<{ total: number }>>(
      `SELECT count(*)::int AS total FROM ${tables.job} WHERE ${where}`,
      [statuses, escalated],
    );
    const rows = await this.dataSource.query<
      Array<JobRow & { offers_count: number }>
    >(
      `SELECT ${JOB_COLUMNS},
              (SELECT count(*)::int FROM ${tables.offer} o
                WHERE o."order_id" = j."order_id") AS offers_count
         FROM ${tables.job} j
        WHERE ${where}
        ORDER BY ("escalated_at" IS NOT NULL
                  OR ("ack_escalated_at" IS NOT NULL AND "assignment_ack_at" IS NULL)) DESC,
                 "priority" DESC, "created_at" ASC, "order_id" ASC
        LIMIT $3 OFFSET $4`,
      [statuses, escalated, limit, (page - 1) * limit],
    );
    return {
      success: true,
      data: {
        items: rows.map((row) => ({
          ...this.jobView(row),
          offers_count: Number(row.offers_count),
        })),
        meta: { page, limit, total },
      },
    };
  }

  async get(payload: { id?: unknown }) {
    const orderId = requireId(payload?.id, 'id');
    const tables = dispatchTables(this.dataSource.manager);
    const job = await lockJob(this.dataSource.manager, tables, orderId, '');
    if (!job) this.jobNotFound();
    const offers = await this.dataSource.query<OfferRow[]>(
      `SELECT ${OFFER_COLUMNS} FROM ${tables.offer}
        WHERE "order_id" = $1 ORDER BY "sent_at" DESC, "id" DESC`,
      [orderId],
    );
    return {
      success: true,
      data: {
        ...this.jobView(job),
        offers: offers.map((offer) => ({
          id: offer.id,
          courier_id: offer.courier_id,
          kind: offer.kind,
          status: offer.status,
          attempt: offer.attempt,
          sent_at: iso(offer.sent_at),
          expires_at: iso(offer.expires_at),
          responded_at: iso(offer.responded_at),
          reject_reason: offer.reject_reason,
          score: offer.score,
          created_by: offer.created_by,
        })),
      },
    };
  }

  /**
   * Qo'lda biriktirish (T-04, dizayn): filtr (`classifyManualAssign`) —
   * COD bloki va transport qattiq; naqd limitidan oshirish faqat katta
   * dispetcher, sabab bilan, ≤ `cash_override_max_pct`; radius / eski
   * signal / oldingi rad etish / ish kuni oxiri — chetlab o'tiladi.
   * Shtat kuryeri — darhol (`assigned_by = dispatcher`, «Ko'rdim»
   * taymeri), o'zini o'zi band — dispetcher taklifi (`kind = dispatcher`).
   */
  async assignManual(payload: ManualAssignPayload) {
    const orderId = requireId(payload?.id, 'id');
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const requesterId = requireId(payload?.requester?.id, 'requester.id');
    const role = dispatchRequesterRole(payload?.requester?.roles);
    if (!role) {
      dispatchFail(403, 'Bu amal faqat dispetcher uchun');
    }
    const overrideReason =
      typeof payload?.cash_override_reason === 'string'
        ? payload.cash_override_reason.trim().slice(0, COMMENT_MAX)
        : '';
    const settings = await this.settings.current();
    const now = this.now();
    const ctx = await this.candidates.context(now);
    const profile = await this.candidates.profile(courierId, true);
    const actor: DispatchAssignActor = {
      id: requesterId,
      role: role === 'dispatcher' ? 'dispatcher' : 'senior_dispatcher',
    };
    const outcome = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const job = await lockJob(manager, tables, orderId);
      if (!job) return this.jobNotFound();
      if (job.status !== 'searching' && job.status !== 'offered') {
        dispatchFail(409, 'Buyurtma qidiruvda emas', {
          code: CODES.JOB_NOT_SEARCHING,
          status: job.status,
        });
      }
      const state = await lockCourierState(manager, tables, courierId);
      const [jobPending] = await manager.query<OfferRow[]>(
        `SELECT ${OFFER_COLUMNS} FROM ${tables.offer}
          WHERE "order_id" = $1 AND "status" = 'pending' LIMIT 1`,
        [orderId],
      );
      // Shu ishning o'z taklifi (aynan shu kuryerga) — to'siq emas.
      const stateForCheck: StateRow =
        jobPending && state.pending_offer_id === jobPending.id
          ? { ...state, pending_offer_id: null }
          : state;
      const evaluation = this.candidates.evaluate(
        job,
        stateForCheck,
        profile,
        job.radius_m,
        settings,
        ctx,
      );
      const decision = classifyManualAssign({
        evaluation,
        role,
        overrideReason,
        cashOnHand: Number(state.cash_on_hand),
        maxCashExposure: Number(job.max_cash_exposure),
        cashLimit: Number(profile?.cash_limit ?? 0),
        maxOverridePct: settings.cash_override_max_pct,
      });
      if (!decision.ok) {
        const message =
          decision.code === CODES.COD_BLOCKED
            ? 'Kuryerda COD bloki — naqd buyurtma berilmaydi'
            : decision.code === CODES.TRANSPORT_SIZE_MISMATCH
              ? 'Transport buyurtma o‘lchamiga mos emas'
              : decision.code === CODES.CASH_OVERRIDE_FORBIDDEN
                ? 'Naqd limitidan oshirish faqat katta dispetcher uchun'
                : decision.code === CODES.CASH_LIMIT_EXCEEDED
                  ? 'Kuryerning naqd limiti yetmaydi'
                  : 'Kuryer bu buyurtmaga mos emas';
        dispatchFail(decision.statusCode, message, {
          code: decision.code,
          reasons: decision.reasons,
          ...(decision.code === CODES.CASH_LIMIT_EXCEEDED
            ? {
                cash_on_hand: Number(state.cash_on_hand),
                max_cash_exposure: Number(job.max_cash_exposure),
                cash_limit: Number(profile?.cash_limit ?? 0),
                max_override_pct: decision.max_override_pct ?? null,
              }
            : {}),
          ...(decision.code === CODES.TRANSPORT_SIZE_MISMATCH
            ? {
                transport: profile?.transport ?? null,
                size_class: job.size_class,
              }
            : {}),
        });
      }
      const cashOverride =
        decision.ok && decision.cash_override
          ? {
              by: requesterId,
              role,
              reason: overrideReason,
              cash_on_hand: Number(state.cash_on_hand),
              max_cash_exposure: Number(job.max_cash_exposure),
              cash_limit: Number(profile?.cash_limit ?? 0),
              at: now.toISOString(),
            }
          : null;
      if (jobPending) {
        await this.assign.withdrawPending(
          manager,
          tables,
          orderId,
          'reassigned',
          now,
        );
      }
      const earning = buildDispatchEarningSnapshot({
        job: candidateJobOf(job),
        pickupDistanceM: evaluation.pickup_distance_m,
      });
      if (profile?.employment_type === 'staff') {
        const ok = await this.assign.forceAssign(manager, tables, job, {
          courierId,
          assignedBy: 'dispatcher',
          actor,
          ackSeconds: settings.staff_ack_seconds,
          maxActive: settings.max_active_city_orders,
          now,
          earning,
          cashOverride,
        });
        if (!ok) this.courierBusy();
        return 'assigned' as const;
      }
      const offer = await this.assign.createOffer(manager, tables, job, {
        courierId,
        kind: 'dispatcher',
        ttlSeconds: settings.dispatcher_offer_ttl_seconds,
        now,
        score: {
          manual: true,
          overridden: decision.ok ? decision.overridden : [],
          pickup_distance_m: evaluation.pickup_distance_m,
        },
        earning,
        createdBy: requesterId,
      });
      if (!offer) this.courierBusy();
      if (cashOverride) {
        await manager.query(
          `UPDATE ${tables.job} SET "cash_override" = $2 WHERE "order_id" = $1`,
          [orderId, JSON.stringify(cashOverride)],
        );
      }
      return 'offered' as const;
    });
    const view = await this.get({ id: orderId });
    return { success: true, data: { ...view.data, outcome } };
  }

  /**
   * Dispetcher T-05 (PR-C: J-06 «Ko'rdim» bosilmadi, E-05 aloqa yo'q,
   * kuryer so'radi): faqat tovar olinguncha (`city_status = assigned`).
   * Ish qidiruvga qaytadi (shu kuryer bu ishdan chiqariladi), kuryer
   * bo'shaydi va `tezkor.order.unassigned` oladi, order-service'ga
   * `order.city.unassign` (dispetcher aktori, sabab).
   */
  async unassign(payload: JobUnassignPayload) {
    const orderId = requireId(payload?.id, 'id');
    const requesterId = requireId(payload?.requester?.id, 'requester.id');
    const role = dispatchRequesterRole(payload?.requester?.roles);
    if (!role) dispatchFail(403, 'Bu amal faqat dispetcher uchun');
    const reason =
      typeof payload?.reason === 'string' ? payload.reason.trim() : '';
    if (!(DISPATCH_UNASSIGN_REASONS as readonly string[]).includes(reason)) {
      invalid('reason', 'Sabab tanlanishi shart');
    }
    const comment = this.comment(payload?.comment);
    if (reason === 'other' && !comment) {
      invalid('comment', '«Boshqa» sababida izoh shart');
    }
    const actor: DispatchAssignActor = {
      id: requesterId,
      role: role === 'dispatcher' ? 'dispatcher' : 'senior_dispatcher',
    };
    // Tovar olinganmi — order-service haqiqati (tranzaksiyadan oldin).
    if (this.externals) {
      let snapshot: { city_status?: string } | undefined;
      try {
        [snapshot] = await this.externals.orderSnapshots({
          order_ids: [orderId],
        });
      } catch (error) {
        rethrowRemote(
          error,
          "Buyurtma holati olinmadi — birozdan keyin qayta urinib ko'ring",
        );
      }
      if (snapshot && snapshot.city_status !== 'assigned') {
        dispatchFail(
          409,
          'Kuryer tovarni olgan yoki buyurtma yopilgan — biriktirishni olib bo‘lmaydi',
          {
            code: CODES.UNASSIGN_NOT_ALLOWED,
            city_status: snapshot.city_status,
          },
        );
      }
    }
    const courierId = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const now = this.now();
      const job = await lockJob(manager, tables, orderId);
      if (!job) this.jobNotFound();
      if (job.status !== 'assigned' || !job.assigned_courier_id) {
        dispatchFail(409, 'Buyurtma kuryerga biriktirilmagan', {
          code: CODES.ORDER_NOT_ASSIGNED,
        });
      }
      const courier = job.assigned_courier_id;
      await lockCourierState(manager, tables, courier);
      await manager.query(
        `UPDATE ${tables.job} SET
            "status" = 'searching', "assigned_courier_id" = NULL,
            "assigned_by" = NULL, "assigned_at" = NULL,
            "assignment_ack_due_at" = NULL, "assignment_ack_at" = NULL,
            "ack_escalated_at" = NULL,
            "excluded_courier_ids" = CASE
              WHEN $2::bigint = ANY("excluded_courier_ids") THEN "excluded_courier_ids"
              ELSE array_append("excluded_courier_ids", $2::bigint) END,
            "next_action_at" = $3, "version" = "version" + 1, "updated_at" = $3
          WHERE "order_id" = $1`,
        [orderId, courier, now],
      );
      await releaseCourier(manager, tables, courier, now);
      await this.events.orderCommand(manager, TEZKOR_CITY_ORDER_CMD.unassign, {
        order_id: orderId,
        courier_id: courier,
        reason_code: reason,
        comment,
        actor,
        request_id: `dispatch:unassign:${orderId}:${job.version + 1}`,
      });
      await this.events.notifyCourier(manager, courier, RT.orderUnassigned, {
        order_id: orderId,
        reason,
      });
      return courier;
    });
    const view = await this.get({ id: orderId });
    return {
      success: true,
      data: { ...view.data, unassigned_courier_id: courierId },
    };
  }

  /* ─── finance: COD bloki ─────────────────────────────────────────────── */

  async codBlockChanged(payload: CodBlockChangedPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    let full: CourierCodBlockReason[] | null = null;
    let single: { reason: CourierCodBlockReason; blocked: boolean } | null =
      null;
    if (Array.isArray(payload?.reasons)) {
      if (!payload.reasons.every(isCourierCodBlockReason)) {
        invalid('reasons', 'COD bloki sababi noma’lum');
      }
      full = normalizeCourierCodBlockReasons(payload.reasons);
    } else if (
      isCourierCodBlockReason(payload?.reason) &&
      typeof payload?.blocked === 'boolean'
    ) {
      single = { reason: payload.reason, blocked: payload.blocked };
    } else {
      invalid('reasons', '`reasons[]` yoki `reason` + `blocked` kerak');
    }
    const reasons = await this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const state = await lockCourierState(manager, tables, courierId);
      const current = normalizeCourierCodBlockReasons(state.cod_block_reasons);
      const next =
        full ??
        normalizeCourierCodBlockReasons(
          single!.blocked
            ? [...current, single!.reason]
            : current.filter((item) => item !== single!.reason),
        );
      await manager.query(
        `UPDATE ${tables.state} SET "cod_block_reasons" = $2::text[], "updated_at" = $3
          WHERE "courier_id" = $1`,
        [courierId, next, this.now()],
      );
      return next;
    });
    return {
      success: true,
      data: {
        courier_id: courierId,
        cod_block_reasons: reasons,
        known_reasons: COURIER_COD_BLOCK_REASONS,
      },
    };
  }

  /* ─── yordamchilar ───────────────────────────────────────────────────── */

  private async offerOf(
    manager: EntityManager,
    offerId: string,
    courierId: string,
  ): Promise<{ order_id: string }> {
    const tables = dispatchTables(manager);
    const [row] = await manager.query<
      Array<{ order_id: string; courier_id: string }>
    >(
      `SELECT "order_id"::text AS order_id, "courier_id"::text AS courier_id
         FROM ${tables.offer} WHERE "id" = $1`,
      [offerId],
    );
    if (!row || row.courier_id !== courierId) this.notFound();
    return row;
  }

  /** Taklif ochiqmi; aks holda aniq 409 (yoki 404). */
  private assertOfferOpen(
    offer: OfferRow,
    job: JobRow,
    courierId: string,
    now: Date,
  ): void {
    if (job.status === 'cancelled' || job.status === 'done') {
      dispatchFail(409, 'Buyurtma bekor qilingan', {
        code: CODES.JOB_NOT_SEARCHING,
        status: job.status,
      });
    }
    if (job.status === 'assigned' && job.assigned_courier_id !== courierId) {
      dispatchFail(409, 'Buyurtmani boshqa kuryer oldi', {
        code: CODES.OFFER_ALREADY_TAKEN,
      });
    }
    if (
      offer.status !== 'pending' ||
      new Date(offer.expires_at).getTime() <= now.getTime()
    ) {
      dispatchFail(409, 'Taklif muddati o‘tgan', {
        code: CODES.OFFER_EXPIRED,
      });
    }
    if (job.status !== 'offered') {
      dispatchFail(409, 'Buyurtma qidiruvda emas', {
        code: CODES.JOB_NOT_SEARCHING,
        status: job.status,
      });
    }
  }

  /** Qabul paytida kuryer hali ham olishi mumkinmi (smena, band, COD). */
  private assertCourierCanTake(
    job: JobRow,
    state: StateRow,
    maxActive: number,
  ): void {
    const reasons: string[] = [];
    if (state.work_state === 'offline' || !state.shift_id) {
      reasons.push('not_on_shift');
    } else if (
      state.work_state !== 'online' &&
      state.work_state !== 'on_order'
    ) {
      reasons.push('not_available');
    }
    if (dispatchActiveOrders(state) >= maxActive) reasons.push('busy');
    if (reasons.length) {
      dispatchFail(409, 'Hozir buyurtma olib bo‘lmaydi', {
        code: CODES.COURIER_NOT_ELIGIBLE,
        reasons,
      });
    }
    const cod = normalizeCourierCodBlockReasons(state.cod_block_reasons);
    if (dispatchJobIsCod(job) && cod.length) {
      dispatchFail(409, 'COD bloki — naqd buyurtma olib bo‘lmaydi', {
        code: CODES.COD_BLOCKED,
        reasons: cod,
      });
    }
  }

  private assertAssignedTo(job: JobRow | null, courierId: string): void {
    if (
      !job ||
      job.status !== 'assigned' ||
      job.assigned_courier_id !== courierId
    ) {
      dispatchFail(409, 'Buyurtma sizga biriktirilmagan', {
        code: CODES.ORDER_NOT_ASSIGNED,
      });
    }
  }

  private rejectReason(value: unknown): string {
    if (value === undefined || value === null || value === '') return 'other';
    const reason = typeof value === 'string' ? value : '';
    if (
      !(DISPATCH_OFFER_REJECT_REASONS as readonly string[]).includes(reason)
    ) {
      invalid('reason', 'Rad etish sababi noto‘g‘ri');
    }
    return reason;
  }

  private comment(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') invalid('comment', 'Izoh matn bo‘lsin');
    return (value as string).trim().slice(0, COMMENT_MAX) || null;
  }

  private notFound(): never {
    dispatchFail(404, 'Taklif topilmadi', { code: CODES.OFFER_NOT_FOUND });
  }

  private jobNotFound(): never {
    dispatchFail(404, 'Dispatch ishi topilmadi', { code: CODES.JOB_NOT_FOUND });
  }

  private courierBusy(): never {
    dispatchFail(409, 'Kuryer hozir band yoki smenada emas', {
      code: CODES.COURIER_NOT_ELIGIBLE,
      reasons: ['busy'],
    });
  }

  /** Kuryerga taklif: olish nuqtasi aniq, topshirish — faqat tuman va masofa. */
  private offerView(offer: OfferRow, job: JobRow, now: Date) {
    const expires = new Date(offer.expires_at);
    return {
      offer_id: offer.id,
      order_id: job.order_id,
      kind: offer.kind,
      sent_at: iso(offer.sent_at),
      expires_at: expires.toISOString(),
      seconds_left: Math.max(
        0,
        Math.floor((expires.getTime() - now.getTime()) / 1000),
      ),
      service_level: job.service_level,
      size_class: job.size_class,
      requires_thermo: job.requires_thermo,
      pickup: {
        point_id: job.pickup_point_id,
        lat: Number(job.pickup_lat),
        lng: Number(job.pickup_lng),
        district_id: job.pickup_district_id,
      },
      dropoff: { district_id: job.dropoff_district_id },
      route_distance_m: dispatchRouteDistanceM(candidateJobOf(job)),
      payment_method: job.payment_method,
      cash_to_collect: Number(job.cod_amount),
      max_cash_exposure: Number(job.max_cash_exposure),
      earning: offer.earning_snapshot,
    };
  }

  private jobView(job: JobRow) {
    return {
      order_id: job.order_id,
      market_id: job.market_id,
      status: job.status,
      mode: job.mode,
      priority: job.priority,
      service_level: job.service_level,
      size_class: job.size_class,
      pickup: {
        point_id: job.pickup_point_id,
        lat: Number(job.pickup_lat),
        lng: Number(job.pickup_lng),
        district_id: job.pickup_district_id,
      },
      dropoff: {
        lat: job.dropoff_lat === null ? null : Number(job.dropoff_lat),
        lng: job.dropoff_lng === null ? null : Number(job.dropoff_lng),
        district_id: job.dropoff_district_id,
      },
      payment_method: job.payment_method,
      cod_amount: Number(job.cod_amount),
      max_cash_exposure: Number(job.max_cash_exposure),
      requires_thermo: job.requires_thermo,
      distance_m: job.distance_m,
      attempt: job.attempt,
      radius_m: job.radius_m,
      radius_attempts: job.radius_attempts,
      excluded_courier_ids: job.excluded_courier_ids ?? [],
      next_action_at: iso(job.next_action_at),
      escalate_at: iso(job.escalate_at),
      escalated_at: iso(job.escalated_at),
      assigned_courier_id: job.assigned_courier_id,
      assigned_by: job.assigned_by,
      assigned_at: iso(job.assigned_at),
      assignment_ack_due_at: iso(job.assignment_ack_due_at),
      assignment_ack_at: iso(job.assignment_ack_at),
      ack_escalated_at: iso(job.ack_escalated_at),
      ack_overdue:
        job.status === 'assigned' &&
        !job.assignment_ack_at &&
        Boolean(job.ack_escalated_at),
      cash_override: job.cash_override,
      cancelled_at: iso(job.cancelled_at),
      version: job.version,
      created_at: iso(job.created_at),
    };
  }
}
