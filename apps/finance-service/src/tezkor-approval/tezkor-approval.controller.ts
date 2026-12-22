import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_APPROVAL_CMD,
  executeAndAck,
  type TezkorApprovalCreateInput,
  type TezkorRequester,
} from '@app/common';
import {
  TezkorApprovalService,
  type TezkorApprovalListInput,
} from './tezkor-approval.service';

type DecisionPayload = {
  id?: unknown;
  reason?: unknown;
  requester?: TezkorRequester;
};

/**
 * Elchi Tezkor (BE-01) — umumiy 2 bosqichli tasdiq
 * (`finance.tezkor.approval.*`). Gateway: `/tezkor/approvals*`; yaratish —
 * servislardan (masalan order-service sozlama taklifi).
 */
@Controller()
export class TezkorApprovalController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly approvals: TezkorApprovalService,
  ) {}

  @MessagePattern({ cmd: TEZKOR_APPROVAL_CMD.create })
  create(
    @Payload() data: TezkorApprovalCreateInput,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.approvals.create(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_APPROVAL_CMD.list })
  list(@Payload() data: TezkorApprovalListInput, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.approvals.list(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_APPROVAL_CMD.get })
  get(@Payload() data: { id?: unknown }, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.approvals.get(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_APPROVAL_CMD.approve })
  approve(@Payload() data: DecisionPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.approvals.approve(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_APPROVAL_CMD.reject })
  reject(@Payload() data: DecisionPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.approvals.reject(data ?? {}),
    );
  }

  @MessagePattern({ cmd: TEZKOR_APPROVAL_CMD.cancel })
  cancel(@Payload() data: DecisionPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.approvals.cancel(data ?? {}),
    );
  }
}
