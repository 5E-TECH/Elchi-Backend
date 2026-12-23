import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_CITY_ORDER_EVENTS,
  executeAndAck,
} from '@app/common';
import { DispatchJobService } from './offers/dispatch-job.service';

/** `dispatch.health` javobi — gateway readiness (`/health/readiness`) uchun. */
export interface DispatchHealthResponse {
  service: 'dispatch-service';
  status: 'ok';
  timestamp: string;
}

/** Tezkor outbox hodisasini qabul qilish javobi (dispatch epikigacha — jim). */
export interface DispatchCityOrderEventAck {
  accepted: true;
  order_id: string | null;
  /** `created` — ish ochildimi; `cancelled` — ish bekor qilindimi. */
  applied: boolean;
  reason?: string | null;
}

const ORDER_ID_RE = /^[1-9]\d{0,18}$/;

const orderIdOf = (payload: unknown): string | null => {
  const id = (payload as { order_id?: unknown } | null)?.order_id;
  const value =
    typeof id === 'string' || typeof id === 'number' ? String(id).trim() : '';
  return ORDER_ID_RE.test(value) ? value : null;
};

@Controller()
export class DispatchServiceController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly jobs: DispatchJobService,
  ) {}

  /**
   * Gateway `HealthController` har servisni `{service}.health` bilan so'raydi
   * (`SERVICE_HEALTH_PROBES`, token `DISPATCH`). `status: 'ok'` — readiness
   * yashil; `degraded`/`down` qaytarilsa qator `down` bo'ladi.
   */
  @MessagePattern({ cmd: 'dispatch.health' })
  health(@Ctx() context: RmqContext): Promise<DispatchHealthResponse> {
    return executeAndAck(this.rmqService, context, () => ({
      service: 'dispatch-service' as const,
      status: 'ok' as const,
      timestamp: new Date().toISOString(),
    }));
  }

  /**
   * Elchi Tezkor (BE-03 PR-B) — order-service outbox'i T-02 da
   * `dispatch.city_order.created` yuboradi → `dispatch_job(searching)`
   * (idempotent: `order_id` PK). Noto'g'ri payload — ACK, ish ochilmaydi
   * (outbox poison bo'lmaydi); surat olinmasa — xato (outbox qayta
   * urinadi, sverka ham ochadi).
   */
  @MessagePattern({ cmd: TEZKOR_CITY_ORDER_EVENTS.created })
  cityOrderCreated(
    @Payload() payload: unknown,
    @Ctx() context: RmqContext,
  ): Promise<DispatchCityOrderEventAck> {
    return executeAndAck(this.rmqService, context, async () => {
      const orderId = orderIdOf(payload);
      if (!orderId) {
        return {
          accepted: true as const,
          order_id: null,
          applied: false,
          reason: 'invalid_payload',
        };
      }
      const result = await this.jobs.createFromEvent(payload);
      return {
        accepted: true as const,
        order_id: orderId,
        applied: result.created,
        reason: result.reason ?? null,
      };
    });
  }

  /** T-10: buyurtma bekor — ish va takliflar yopiladi, kuryer bo'shatiladi. */
  @MessagePattern({ cmd: TEZKOR_CITY_ORDER_EVENTS.cancelled })
  cityOrderCancelled(
    @Payload() payload: unknown,
    @Ctx() context: RmqContext,
  ): Promise<DispatchCityOrderEventAck> {
    return executeAndAck(this.rmqService, context, async () => {
      const orderId = orderIdOf(payload);
      if (!orderId) {
        return {
          accepted: true as const,
          order_id: null,
          applied: false,
          reason: 'invalid_payload',
        };
      }
      const result = await this.jobs.cancelFromEvent(payload);
      return {
        accepted: true as const,
        order_id: orderId,
        applied: result.cancelled,
        reason: result.cancelled ? null : (result.status ?? 'no_job'),
      };
    });
  }

  /**
   * BE-03 PR-C (DP-09): dispatch ishlamagan payt dispetcher order-service
   * orqali biriktirgan — ish `assigned`, `mode = manual`, kuryer band.
   * Takror — `already_assigned`; noto'g'ri payload — ACK.
   */
  @MessagePattern({ cmd: TEZKOR_CITY_ORDER_EVENTS.assigned })
  cityOrderAssigned(
    @Payload() payload: unknown,
    @Ctx() context: RmqContext,
  ): Promise<DispatchCityOrderEventAck> {
    return executeAndAck(this.rmqService, context, async () => {
      const orderId = orderIdOf(payload);
      const courierId = (payload as { courier_id?: unknown } | null)
        ?.courier_id;
      const courier =
        typeof courierId === 'string' || typeof courierId === 'number'
          ? String(courierId)
          : '';
      if (!orderId || !ORDER_ID_RE.test(courier)) {
        return {
          accepted: true as const,
          order_id: orderId,
          applied: false,
          reason: 'invalid_payload',
        };
      }
      const result = await this.jobs.adoptAssigned(
        payload as Parameters<DispatchJobService['adoptAssigned']>[0],
      );
      return {
        accepted: true as const,
        order_id: orderId,
        applied: result.adopted,
        reason: result.reason ?? null,
      };
    });
  }
}
