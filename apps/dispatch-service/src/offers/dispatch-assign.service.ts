import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  type DispatchEarningSnapshot,
  type DispatchOfferWithdrawReason,
} from '@app/common';
import { DispatchEventsService } from './dispatch-events.service';
import {
  OFFER_COLUMNS,
  capNextAction,
  clearPendingOffer,
  lockCourierState,
  occupyCourier,
  returnedRows,
  type DispatchTables,
  type JobRow,
  type OfferRow,
} from './dispatch-rows';

/** T-04 aktori (order-service `CityActorRole`). */
export interface DispatchAssignActor {
  id: string | null;
  role: 'courier' | 'system' | 'dispatcher' | 'senior_dispatcher';
}

/**
 * Elchi Tezkor (BE-03 PR-B) — qulflangan ish ICHIDA bajariladigan umumiy
 * amallar (J-01 tick, qabul qilish, qo'lda biriktirish, bekor qilish):
 * taklif yaratish, taklifsiz biriktirish, ochiq taklifni olib qo'yish.
 *
 * Qulf tartibi (deadlock yo'q): `dispatch_job` → `courier_state` →
 * `dispatch_offer`. Kuryer holati SHART bilan yangilanadi (smenada, band
 * emas, ochiq taklifi yo'q) — parallel ishlar bitta kuryerni ikki marta
 * olmaydi; `UQ_dispatch_offer_pending_courier` / `_order` — oxirgi himoya.
 */
@Injectable()
export class DispatchAssignService {
  constructor(private readonly events: DispatchEventsService) {}

  /**
   * Taklif (o'zini o'zi band kuryer): `pending` qator, kuryerning
   * `pending_offer_id`, ish `offered`, `next_action_at = expires_at`, push.
   * Kuryer shu orada band bo'lib qolgan bo'lsa — null (keyingi nomzod).
   */
  async createOffer(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    input: {
      courierId: string;
      kind: 'auto' | 'dispatcher';
      ttlSeconds: number;
      now: Date;
      score: Record<string, unknown> | null;
      earning: DispatchEarningSnapshot;
      createdBy: string | null;
    },
  ): Promise<OfferRow | null> {
    const expiresAt = new Date(input.now.getTime() + input.ttlSeconds * 1000);
    const inserted = await manager.query<OfferRow[]>(
      `INSERT INTO ${tables.offer}
         ("order_id", "courier_id", "kind", "status", "attempt", "sent_at",
          "expires_at", "score", "earning_snapshot", "created_by")
       VALUES ($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9)
       ON CONFLICT DO NOTHING
       RETURNING ${OFFER_COLUMNS}`,
      [
        job.order_id,
        input.courierId,
        input.kind,
        job.attempt + 1,
        input.now,
        expiresAt,
        input.score === null ? null : JSON.stringify(input.score),
        JSON.stringify(input.earning),
        input.createdBy,
      ],
    );
    const offer = inserted[0];
    if (!offer) return null;
    const claimed = returnedRows<{ courier_id: string }>(
      await manager.query(
        `UPDATE ${tables.state} SET "pending_offer_id" = $2, "updated_at" = $3
        WHERE "courier_id" = $1
          AND "pending_offer_id" IS NULL
          AND "shift_id" IS NOT NULL
          AND "work_state" IN ('online', 'on_order')
        RETURNING "courier_id"::text AS courier_id`,
        [input.courierId, offer.id, input.now],
      ),
    );
    if (!claimed.length) {
      await manager.query(`DELETE FROM ${tables.offer} WHERE "id" = $1`, [
        offer.id,
      ]);
      return null;
    }
    const auto = input.kind === 'auto' ? 1 : 0;
    await manager.query(
      `UPDATE ${tables.job} SET
          "status" = 'offered',
          "attempt" = "attempt" + 1,
          "radius_m" = $2,
          "radius_attempts" = $3::int + $4::int,
          "next_action_at" = $5,
          "version" = "version" + 1,
          "updated_at" = $6
        WHERE "order_id" = $1`,
      [
        job.order_id,
        job.radius_m,
        job.radius_attempts,
        auto,
        capNextAction(job, expiresAt),
        input.now,
      ],
    );
    await this.events.notifyCourier(manager, input.courierId, RT.offerNew, {
      offer_id: offer.id,
      order_id: job.order_id,
      kind: input.kind,
      expires_at: expiresAt.toISOString(),
    });
    return offer;
  }

  /**
   * Taklifsiz biriktirish (shtat kuryeri — tizim; dispetcher): kuryer band
   * qilinadi, ish `assigned`, «Ko'rdim, boshladim» muddati, order-service'ga
   * T-04 buyrug'i, push. Kuryer band bo'lib qolgan bo'lsa — false.
   */
  async forceAssign(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    input: {
      courierId: string;
      assignedBy: 'auto' | 'dispatcher';
      actor: DispatchAssignActor;
      ackSeconds: number;
      maxActive: number;
      now: Date;
      earning: DispatchEarningSnapshot;
      cashOverride?: Record<string, unknown> | null;
    },
  ): Promise<boolean> {
    const occupied = await occupyCourier(manager, tables, {
      courierId: input.courierId,
      maxActive: input.maxActive,
      now: input.now,
    });
    if (!occupied) return false;
    const ackDue = new Date(input.now.getTime() + input.ackSeconds * 1000);
    await manager.query(
      `UPDATE ${tables.job} SET
          "status" = 'assigned',
          "assigned_courier_id" = $2,
          "assigned_by" = $3,
          "assigned_at" = $4,
          "assignment_ack_due_at" = $5,
          "assignment_ack_at" = NULL,
          "radius_m" = $6,
          "radius_attempts" = $7,
          "cash_override" = COALESCE($8::jsonb, "cash_override"),
          "next_action_at" = NULL,
          "version" = "version" + 1,
          "updated_at" = $4
        WHERE "order_id" = $1`,
      [
        job.order_id,
        input.courierId,
        input.assignedBy,
        input.now,
        ackDue,
        job.radius_m,
        job.radius_attempts,
        input.cashOverride ? JSON.stringify(input.cashOverride) : null,
      ],
    );
    await this.events.orderCommand(manager, TEZKOR_CITY_ORDER_CMD.assign, {
      order_id: job.order_id,
      courier_id: input.courierId,
      offer_id: null,
      assigned_by: input.assignedBy,
      actor: input.actor,
      assigned_at: input.now.toISOString(),
      ack_due_at: ackDue.toISOString(),
      earning_snapshot: input.earning,
      request_id: `dispatch:assign:${job.order_id}:${job.version + 1}`,
    });
    await this.events.notifyCourier(
      manager,
      input.courierId,
      RT.orderAssigned,
      {
        order_id: job.order_id,
        ack_due_at: ackDue.toISOString(),
      },
    );
    return true;
  }

  /**
   * Ishdagi ochiq taklifni olib qo'yadi (`expired` — muddati o'tdi, qolgani
   * — `cancelled`), kuryerning `pending_offer_id` bo'shaydi, push.
   * Ish qulflangan bo'lishi shart.
   */
  async withdrawPending(
    manager: EntityManager,
    tables: DispatchTables,
    orderId: string,
    reason: DispatchOfferWithdrawReason,
    now: Date,
  ): Promise<OfferRow | null> {
    const [pending] = await manager.query<OfferRow[]>(
      `SELECT ${OFFER_COLUMNS} FROM ${tables.offer}
        WHERE "order_id" = $1 AND "status" = 'pending' LIMIT 1`,
      [orderId],
    );
    if (!pending) return null;
    await lockCourierState(manager, tables, pending.courier_id);
    const updated = returnedRows<OfferRow>(
      await manager.query(
        `UPDATE ${tables.offer} SET "status" = $2
          WHERE "id" = $1 AND "status" = 'pending'
          RETURNING ${OFFER_COLUMNS}`,
        [pending.id, reason === 'expired' ? 'expired' : 'cancelled'],
      ),
    );
    if (!updated.length) return null;
    await clearPendingOffer(
      manager,
      tables,
      pending.courier_id,
      pending.id,
      now,
      reason === 'expired' && pending.kind === 'auto',
    );
    await this.events.notifyCourier(
      manager,
      pending.courier_id,
      RT.offerWithdrawn,
      { offer_id: pending.id, order_id: orderId, reason },
    );
    return updated[0];
  }
}
