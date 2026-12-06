import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';
import {
  AiFeeService,
  type AiBalanceTransferInput,
  type AiFeeSettleInput,
} from './ai-fee.service';

/**
 * AI hamyon (ega 2026-12-06) — faqat ai-service chaqiradi (gateway'da
 * route YO'Q): «kassadan yechish» kunlik haqi va oldindan to'lov qoldig'ini
 * market kassasiga o'tkazish. Ikkalasi idempotent.
 */
@Controller()
export class AiFeeController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly aiFee: AiFeeService,
  ) {}

  @MessagePattern({ cmd: 'finance.ai_fee.settle' })
  settle(@Payload() data: AiFeeSettleInput, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.aiFee.settle(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'finance.ai_fee.transfer' })
  transfer(
    @Payload() data: AiBalanceTransferInput,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.aiFee.transfer(data ?? {}),
    );
  }
}
