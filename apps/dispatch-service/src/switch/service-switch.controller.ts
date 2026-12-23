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
  TEZKOR_DISPATCH_CMD as CMD,
  executeAndAck,
} from '@app/common';
import { runDispatchIdempotent } from '../common/dispatch-idempotency';
import {
  ServiceSwitchService,
  type SwitchClearPayload,
  type SwitchListPayload,
  type SwitchSetPayload,
} from './service-switch.service';

/** Elchi Tezkor (BE-03 PR-A) — pauza kalitlari RPC'lari (DP-07). */
@Controller()
export class ServiceSwitchController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly idempotency: IdempotencyService,
    private readonly switches: ServiceSwitchService,
  ) {}

  @MessagePattern({ cmd: CMD.switchList })
  list(@Payload() payload: SwitchListPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.switches.list(payload),
    );
  }

  @MessagePattern({ cmd: CMD.switchActive })
  active(@Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.switches.active(),
    );
  }

  @MessagePattern({ cmd: CMD.switchSet })
  set(@Payload() payload: SwitchSetPayload, @Ctx() context: RmqContext) {
    return runDispatchIdempotent(
      this.rmqService,
      this.idempotency,
      context,
      CMD.switchSet,
      payload,
      () => this.switches.set(payload),
    );
  }

  @MessagePattern({ cmd: CMD.switchClear })
  clear(@Payload() payload: SwitchClearPayload, @Ctx() context: RmqContext) {
    return runDispatchIdempotent(
      this.rmqService,
      this.idempotency,
      context,
      CMD.switchClear,
      payload,
      () => this.switches.clear(payload),
    );
  }
}
