import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_CITY_LOGISTICS_CMD,
  executeAndAck,
  type CityQuoteRequest,
} from '@app/common';
import { CityPricingService } from './city-pricing.service';

/** Elchi Tezkor (BE-02 PR-B) — narx RPC (faqat order-service chaqiradi). */
@Controller()
export class CityPricingController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly pricing: CityPricingService,
  ) {}

  @MessagePattern({ cmd: TEZKOR_CITY_LOGISTICS_CMD.quote })
  quote(@Payload() payload: CityQuoteRequest, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.pricing.quote(payload),
    );
  }
}
