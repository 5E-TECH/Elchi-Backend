import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_SETTINGS_CMD,
  executeAndAck,
  type TezkorSettingsApplyInput,
} from '@app/common';
import {
  TezkorSettingsService,
  type TezkorSettingsProposeInput,
} from './tezkor-settings.service';

/**
 * Elchi Tezkor (BE-01) — deploy'siz sozlamalar (`order.tezkor.settings.*`).
 * `list` / `get` / `propose` — gateway `/tezkor/admin/settings*`;
 * `apply` — faqat finance outbox (tasdiqlangan `settings_change`).
 */
@Controller()
export class TezkorSettingsController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly settings: TezkorSettingsService,
  ) {}

  @MessagePattern({ cmd: TEZKOR_SETTINGS_CMD.list })
  list(@Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () => this.settings.list());
  }

  @MessagePattern({ cmd: TEZKOR_SETTINGS_CMD.get })
  get(
    @Payload() data: { group?: unknown; limit?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.settings.get(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_SETTINGS_CMD.propose })
  propose(
    @Payload() data: TezkorSettingsProposeInput,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.settings.propose(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_SETTINGS_CMD.apply })
  apply(@Payload() data: TezkorSettingsApplyInput, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.settings.apply(data ?? {}),
    );
  }
}
