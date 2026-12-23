import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import {
  OutboxService,
  Roles,
  TEZKOR_DISPATCH_REALTIME_EVENTS,
} from '@app/common';

export const DISPATCH_ORDER_TARGET = 'ORDER';
export const DISPATCH_GATEWAY_TARGET = 'GATEWAY';
export const REALTIME_NOTIFY_PATTERN = 'realtime.notify';

type RealtimeEvent =
  (typeof TEZKOR_DISPATCH_REALTIME_EVENTS)[keyof typeof TEZKOR_DISPATCH_REALTIME_EVENTS];

/** Eskalatsiya xabarini oladigan rollar (`role:<rol>` xonalari). */
const DISPATCHER_ROOMS = [
  Roles.DISPATCHER,
  Roles.SENIOR_DISPATCHER,
  Roles.ADMIN,
  Roles.SUPERADMIN,
] as const;

/**
 * Elchi Tezkor (BE-03 PR-B) — dispatch tranzaksiyasi ICHIDA outbox
 * qatorlari:
 *  - `ORDER` — T-04 / T-05 / T-03 buyruqlari va «Ko'rdim» (`order.city.*`,
 *    doimiy: yetkazilguncha qayta urinadi; order-service handler'lari holat
 *    bo'yicha idempotent);
 *  - `GATEWAY` / `realtime.notify` — kuryerga (`user:<id>`) va
 *    dispetcherlarga push (fire-and-forget). `RABBITMQ_GATEWAY_QUEUE`
 *    sozlanmagan bo'lsa push yozilmaydi (ilova `offers/current` ni so'raydi).
 *
 * Tranzaksiya rollback bo'lsa — buyruq ham, push ham yo'q.
 */
@Injectable()
export class DispatchEventsService {
  private readonly realtime: boolean;

  constructor(
    private readonly outbox: OutboxService,
    @Optional() config?: ConfigService,
  ) {
    const queue = config
      ? config.get<string>('RABBITMQ_GATEWAY_QUEUE')
      : process.env.RABBITMQ_GATEWAY_QUEUE;
    this.realtime = typeof queue === 'string' && queue.trim().length > 0;
  }

  /** order-service buyrug'i (`TEZKOR_CITY_ORDER_CMD.*`). */
  async orderCommand(
    manager: EntityManager,
    pattern: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.outbox.enqueue(DISPATCH_ORDER_TARGET, pattern, payload, {
      manager,
    });
  }

  async notifyCourier(
    manager: EntityManager,
    courierId: string,
    event: RealtimeEvent,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.realtime) return;
    await this.outbox.enqueue(
      DISPATCH_GATEWAY_TARGET,
      REALTIME_NOTIFY_PATTERN,
      { event, payload, targets: [{ user_id: String(courierId) }] },
      { manager },
    );
  }

  async notifyDispatchers(
    manager: EntityManager,
    event: RealtimeEvent,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.realtime) return;
    await this.outbox.enqueue(
      DISPATCH_GATEWAY_TARGET,
      REALTIME_NOTIFY_PATTERN,
      { event, payload, targets: DISPATCHER_ROOMS.map((role) => ({ role })) },
      { manager },
    );
  }
}
