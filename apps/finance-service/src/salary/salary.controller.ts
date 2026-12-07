import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  executeAndAck,
  RmqService,
  Roles,
  SALARY_PATTERNS,
} from '@app/common';
import { RpcException } from '@nestjs/microservices';
import { SalaryService } from './salary.service';

type Payload_ = Record<string, unknown> & {
  requester?: { id?: string | number | null; roles?: string[] };
};

/** (2026-12-07) Maosh hisobi RMQ naqshlari (gateway `/finance/salaries`). */
@Controller()
export class SalaryController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly salary: SalaryService,
  ) {}

  private run<T>(context: RmqContext, handler: () => Promise<T> | T) {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: SALARY_PATTERNS.LIST })
  list(@Payload() payload: Payload_, @Ctx() context: RmqContext) {
    return this.run(context, () => this.salary.list(payload ?? {}));
  }

  @MessagePattern({ cmd: SALARY_PATTERNS.ACCOUNT })
  account(@Payload() payload: Payload_, @Ctx() context: RmqContext) {
    return this.run(context, () => this.salary.account(payload ?? {}));
  }

  @MessagePattern({ cmd: SALARY_PATTERNS.PAY })
  pay(@Payload() payload: Payload_, @Ctx() context: RmqContext) {
    return this.run(context, () => this.salary.pay(payload ?? {}));
  }

  @MessagePattern({ cmd: SALARY_PATTERNS.REVERSE })
  reverse(@Payload() payload: Payload_, @Ctx() context: RmqContext) {
    return this.run(context, () => this.salary.reverse(payload ?? {}));
  }

  @MessagePattern({ cmd: SALARY_PATTERNS.ADJUST })
  adjust(@Payload() payload: Payload_, @Ctx() context: RmqContext) {
    return this.run(context, () => this.salary.adjust(payload ?? {}));
  }

  /** Superadmin: oylik hisoblashni hozir yurgizish (cron kutmasdan). */
  @MessagePattern({ cmd: SALARY_PATTERNS.ACCRUE_NOW })
  accrueNow(@Payload() payload: Payload_, @Ctx() context: RmqContext) {
    return this.run(context, async () => {
      const roles = (payload?.requester?.roles ?? []).map((role) =>
        String(role).toLowerCase(),
      );
      if (!roles.includes(Roles.SUPERADMIN)) {
        throw new RpcException({
          statusCode: 403,
          message: 'Faqat superadmin',
        });
      }
      return {
        statusCode: 200,
        message: 'Oylik hisoblandi',
        data: await this.salary.accrueAll(),
      };
    });
  }
}
