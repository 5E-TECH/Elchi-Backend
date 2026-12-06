import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { IntegrationOrderViewsService } from './integration-order-views.service';

type Payloadish = Record<string, unknown> | undefined;

/**
 * Integratsiyalar sahifalari uchun yengil o'qishlar
 * (`integration-order-views.service.ts`). Faqat o'qish.
 */
@Controller()
export class IntegrationOrderViewsController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly views: IntegrationOrderViewsService,
  ) {}

  /** Sayt: navbat yozuvi yo'q yakuniy buyurtmalar (`exclude_ids` — yozuvi borlar). */
  @MessagePattern({ cmd: 'order.external.unsynced_terminal' })
  externalUnsynced(@Payload() data: Payloadish, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, async () =>
      successRes(await this.views.externalUnsynced(data ?? {})),
    );
  }

  /** Sayt: shu saytdan olingan buyurtmalar (sahifa, `today`). */
  @MessagePattern({ cmd: 'order.external.orders' })
  externalOrders(@Payload() data: Payloadish, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, async () =>
      successRes(await this.views.externalOrders(data ?? {})),
    );
  }

  /** 2-xil yetkazuvchi: kuryerga biriktirilgan, hali «yo'lda» buyurtma id'lari. */
  @MessagePattern({ cmd: 'order.courier.assigned_open_ids' })
  courierAssignedOpenIds(
    @Payload() data: Payloadish,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, async () =>
      successRes(await this.views.courierAssignedOpenIds(data ?? {})),
    );
  }

  /** 1-xil yetkazuvchi: kuryer qo'lidagi posilkalar soni va summasi. */
  @MessagePattern({ cmd: 'order.courier.held_summary' })
  courierHeldSummary(@Payload() data: Payloadish, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, async () =>
      successRes(await this.views.courierHeldSummary(data ?? {})),
    );
  }

  /** Hamkor / marketplace: market bo'yicha bugun kelgan, yo'lda, kutilmoqda. */
  @MessagePattern({ cmd: 'order.market.flow_counts' })
  marketFlowCounts(@Payload() data: Payloadish, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, async () =>
      successRes(await this.views.marketFlowCounts(data ?? {})),
    );
  }
}
