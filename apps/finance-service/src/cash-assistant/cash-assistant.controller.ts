import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  FINANCE_CASH_ASSISTANT_PRECHECK,
  RmqService,
  executeAndAck,
  type CashAssistantPrecheckRequest,
} from '@app/common';
import { CashAssistantService } from './cash-assistant.service';

/** Bot kassir yordamchisi — tasdiqdan oldingi tekshiruv (faqat o'qish). */
@Controller()
export class CashAssistantController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly cashAssistant: CashAssistantService,
  ) {}

  @MessagePattern({ cmd: FINANCE_CASH_ASSISTANT_PRECHECK })
  precheck(
    @Payload() data: CashAssistantPrecheckRequest,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.cashAssistant.precheck(data ?? ({} as CashAssistantPrecheckRequest)),
    );
  }
}
