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
}

const cityOrderEventAck = (payload: unknown): DispatchCityOrderEventAck => {
  const id = (payload as { order_id?: unknown } | null)?.order_id;
  return {
    accepted: true,
    order_id:
      typeof id === 'string' || typeof id === 'number' ? String(id) : null,
  };
};

@Controller()
export class DispatchServiceController {
  constructor(private readonly rmqService: RmqService) {}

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
   * Elchi Tezkor (BE-02 PR-B) — order-service outbox'i T-02 da
   * `dispatch.city_order.created` yuboradi. `dispatch_job` / taklif mantiqi
   * dispatch epikida; hozircha hodisa QABUL QILINADI va javob qaytadi —
   * aks holda outbox 10 marta urinib hodisani `failed` (poison) qiladi.
   */
  @MessagePattern({ cmd: TEZKOR_CITY_ORDER_EVENTS.created })
  cityOrderCreated(@Payload() payload: unknown, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      cityOrderEventAck(payload),
    );
  }

  /** T-10: buyurtma bekor — dispatch epikida ish/taklif yopiladi. */
  @MessagePattern({ cmd: TEZKOR_CITY_ORDER_EVENTS.cancelled })
  cityOrderCancelled(@Payload() payload: unknown, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      cityOrderEventAck(payload),
    );
  }
}
