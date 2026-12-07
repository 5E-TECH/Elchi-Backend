import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { executeAndAck, RmqService, SALARY_PATTERNS } from '@app/common';
import { SalaryTermsService } from './salary-terms.service';

/** (2026-12-07) Maosh shartlari — ichki RMQ naqshlari (finance, gateway). */
@Controller()
export class SalaryTermsController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly salaryTerms: SalaryTermsService,
  ) {}

  @MessagePattern({ cmd: SALARY_PATTERNS.RECIPIENTS })
  recipients(
    @Payload() payload: { include_ids?: unknown; user_ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.salaryTerms.recipients(payload ?? {}),
    );
  }

  @MessagePattern({ cmd: SALARY_PATTERNS.CHANGES })
  changes(
    @Payload() payload: { user_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.salaryTerms.changesOf(payload ?? {}),
    );
  }
}
