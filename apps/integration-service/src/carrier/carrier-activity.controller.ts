import { Controller, Logger } from '@nestjs/common';
import {
  Ctx,
  EventPattern,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  CARRIER_REQUEST_LOG_EVENT,
  RmqService,
  executeAndAck,
} from '@app/common';
import { CarrierActivityService } from './carrier-activity.service';

/**
 * Carrier API faolligi — RMQ kirish nuqtalari.
 *
 *  - `integration.carrier.request_log` (EVENT, javobsiz): gateway har Carrier
 *    API so'rovidan keyin yuboradi. Ishlovdan KEYIN ack; xato yutiladi —
 *    jurnal yozilmasligi hech narsani buzmaydi, qayta yetkazish kerak emas.
 *  - `integration.carrier.requests` / `integration.carrier.activity` — admin
 *    (`GET /admin/carriers/:id/requests|activity`, SUPERADMIN/ADMIN).
 */
@Controller()
export class CarrierActivityController {
  private readonly logger = new Logger(CarrierActivityController.name);

  constructor(
    private readonly rmqService: RmqService,
    private readonly activity: CarrierActivityService,
  ) {}

  @EventPattern({ cmd: CARRIER_REQUEST_LOG_EVENT })
  async recordRequest(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    try {
      await this.activity.record(data);
    } catch (error) {
      this.logger.warn(
        `carrier request log: ${(error as Error)?.message ?? String(error)}`,
      );
    } finally {
      this.rmqService.ack(context);
    }
  }

  @MessagePattern({ cmd: 'integration.carrier.requests' })
  requests(
    @Payload()
    data: {
      id?: string;
      page?: unknown;
      limit?: unknown;
      only_errors?: unknown;
      kind?: unknown;
    },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.activity.listRequests(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.carrier.activity' })
  activitySummary(
    @Payload() data: { id?: string },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.activity.activity(data ?? {}),
    );
  }
}
