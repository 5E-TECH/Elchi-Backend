import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_CITY_ADMIN_CMD as CMD,
  executeAndAck,
  type TezkorCityTariffCalculateInput,
  type TezkorCityTariffDecisionInput,
  type TezkorCityTariffProposeInput,
  type TezkorFallbackDistancesPutInput,
  type TezkorServiceAreaPutInput,
} from '@app/common';
import { CityAdminService } from './city-admin.service';

/**
 * Elchi Tezkor (BE-02 PR-C) — admin RPC'lari (`logistics.city.*`).
 * O'qish/yozish — gateway (`/tezkor/admin/*`, rollar u yerda);
 * `tariff.apply` / `tariff.release` — FAQAT finance outbox.
 */
@Controller()
export class CityAdminController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly admin: CityAdminService,
  ) {}

  private run<T>(context: RmqContext, handler: () => Promise<T> | T) {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: CMD.tariffList })
  tariffList(
    @Payload() payload: { status?: unknown; limit?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.listTariffs(payload));
  }

  @MessagePattern({ cmd: CMD.tariffGet })
  tariffGet(@Payload() payload: { id?: unknown }, @Ctx() context: RmqContext) {
    return this.run(context, () => this.admin.getTariff(payload));
  }

  @MessagePattern({ cmd: CMD.tariffPropose })
  tariffPropose(
    @Payload() payload: TezkorCityTariffProposeInput,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.propose(payload));
  }

  @MessagePattern({ cmd: CMD.tariffApply })
  tariffApply(
    @Payload() payload: TezkorCityTariffDecisionInput,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.apply(payload));
  }

  @MessagePattern({ cmd: CMD.tariffRelease })
  tariffRelease(
    @Payload() payload: TezkorCityTariffDecisionInput,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.release(payload));
  }

  @MessagePattern({ cmd: CMD.tariffCalculate })
  tariffCalculate(
    @Payload() payload: TezkorCityTariffCalculateInput,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.calculate(payload));
  }

  @MessagePattern({ cmd: CMD.serviceAreaGet })
  serviceAreaGet(@Ctx() context: RmqContext) {
    return this.run(context, () => this.admin.getServiceArea());
  }

  @MessagePattern({ cmd: CMD.serviceAreaPut })
  serviceAreaPut(
    @Payload() payload: TezkorServiceAreaPutInput,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.putServiceArea(payload));
  }

  @MessagePattern({ cmd: CMD.fallbackList })
  fallbackList(
    @Payload() payload: { district_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.listFallbackDistances(payload));
  }

  @MessagePattern({ cmd: CMD.fallbackPut })
  fallbackPut(
    @Payload() payload: TezkorFallbackDistancesPutInput,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.admin.putFallbackDistances(payload));
  }
}
