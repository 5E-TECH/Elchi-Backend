import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, TEZKOR_IDENTITY_CMD, executeAndAck } from '@app/common';
import { MarketRequisitesService } from './market-requisites.service';

/** Elchi Tezkor (BE-02 PR-B) — `identity.market.tezkor_requisites`. */
@Controller()
export class MarketRequisitesController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly requisites: MarketRequisitesService,
  ) {}

  @MessagePattern({ cmd: TEZKOR_IDENTITY_CMD.marketRequisites })
  get(@Payload() payload: { market_id?: unknown }, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.requisites.get(payload),
    );
  }
}
