import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';
import { HqLeftoverService } from './hq-leftover.service';

/** Trello ZQ5cb1KC TC7/TC8 — Bosh ofis qoldiqlari (gateway `hq-leftovers/*`). */
@Controller()
export class HqLeftoverController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly hqLeftover: HqLeftoverService,
  ) {}

  @MessagePattern({ cmd: 'branch.hq_leftover.summary' })
  summary(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.hqLeftover.summary(data?.requester),
    );
  }

  @MessagePattern({ cmd: 'branch.hq_leftover.lookup' })
  lookup(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.hqLeftover.lookup(data?.token, data?.requester),
    );
  }

  @MessagePattern({ cmd: 'branch.hq_leftover.receive' })
  receive(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.hqLeftover.receive(data?.token, data?.requester),
    );
  }
}
