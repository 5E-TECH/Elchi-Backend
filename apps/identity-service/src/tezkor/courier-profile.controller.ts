import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_COURIER_PROFILE_CMD,
  executeAndAck,
} from '@app/common';
import { CourierProfileService } from './courier-profile.service';

/** Elchi Tezkor (BE-03 PR-A) — `identity.courier_profile.get`. */
@Controller()
export class CourierProfileController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly profiles: CourierProfileService,
  ) {}

  @MessagePattern({ cmd: TEZKOR_COURIER_PROFILE_CMD.get })
  get(
    @Payload() payload: { courier_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.profiles.get(payload),
    );
  }
}
