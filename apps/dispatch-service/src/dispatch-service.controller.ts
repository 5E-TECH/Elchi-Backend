import { Controller } from '@nestjs/common';
import { Ctx, MessagePattern, RmqContext } from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';

/** `dispatch.health` javobi — gateway readiness (`/health/readiness`) uchun. */
export interface DispatchHealthResponse {
  service: 'dispatch-service';
  status: 'ok';
  timestamp: string;
}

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
}
