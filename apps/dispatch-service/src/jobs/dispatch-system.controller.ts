import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  IdempotencyService,
  RmqService,
  TEZKOR_DISPATCH_SYSTEM_CMD as CMD,
  executeAndAck,
} from '@app/common';
import { runDispatchIdempotent } from '../common/dispatch-idempotency';
import {
  DispatchSystemService,
  type GpsAlertAckPayload,
  type ManualModePayload,
} from './dispatch-system.service';

/**
 * Elchi Tezkor (BE-03 PR-C) — tizim RPC'lari: J-35 sog'liq va qo'lda rejim
 * (gateway), E-05 paneli, J-08 kun oxiri ro'yxati.
 */
@Controller()
export class DispatchSystemController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly idempotency: IdempotencyService,
    private readonly system: DispatchSystemService,
  ) {}

  @MessagePattern({ cmd: CMD.health })
  health(@Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () => this.system.health());
  }

  @MessagePattern({ cmd: CMD.manualMode })
  manualMode(
    @Payload() payload: ManualModePayload,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.system.manualMode(payload),
    );
  }

  @MessagePattern({ cmd: CMD.gpsAlertList })
  gpsAlertList(
    @Payload() payload: { page?: unknown; limit?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.system.gpsAlertList(payload),
    );
  }

  @MessagePattern({ cmd: CMD.gpsAlertAck })
  gpsAlertAck(
    @Payload() payload: GpsAlertAckPayload,
    @Ctx() context: RmqContext,
  ) {
    return runDispatchIdempotent(
      this.rmqService,
      this.idempotency,
      context,
      CMD.gpsAlertAck,
      payload,
      () => this.system.gpsAlertAck(payload),
    );
  }

  @MessagePattern({ cmd: CMD.dayEndGet })
  dayEndGet(
    @Payload() payload: { date?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.system.dayEndGet(payload),
    );
  }
}
