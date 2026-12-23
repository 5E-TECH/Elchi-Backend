import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  IdempotencyService,
  RmqService,
  TEZKOR_DISPATCH_COD_BLOCK_CHANGED,
  TEZKOR_DISPATCH_OFFER_CMD as CMD,
  executeAndAck,
} from '@app/common';
import { runDispatchIdempotent } from '../common/dispatch-idempotency';
import {
  DispatchOfferService,
  type CodBlockChangedPayload,
  type CourierOfferPayload,
  type JobListPayload,
  type JobUnassignPayload,
  type ManualAssignPayload,
} from './dispatch-offer.service';

/**
 * Elchi Tezkor (BE-03 PR-B) — takliflar va biriktirish RPC'lari
 * (`dispatch.offer.*`, `dispatch.order.*`, `dispatch.job.*`) va finance
 * hodisasi `dispatch.courier.cod_block_changed`. `courier_id` /
 * `requester` — gateway'da tokendan. Ilova qayta yuborishi mumkin bo'lgan
 * amallar — `Idempotency-Key` bilan (`request_id`).
 */
@Controller()
export class DispatchOfferController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly idempotency: IdempotencyService,
    private readonly offers: DispatchOfferService,
  ) {}

  private idempotent<T>(
    context: RmqContext,
    pattern: string,
    payload: { courier_id?: unknown; id?: unknown; request_id?: string },
    handler: () => Promise<T>,
  ) {
    return runDispatchIdempotent(
      this.rmqService,
      this.idempotency,
      context,
      pattern,
      payload,
      handler,
    );
  }

  @MessagePattern({ cmd: CMD.offerCurrent })
  current(@Payload() payload: CourierOfferPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.offers.current(payload),
    );
  }

  @MessagePattern({ cmd: CMD.offerAccept })
  accept(@Payload() payload: CourierOfferPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.offerAccept, payload, () =>
      this.offers.accept(payload),
    );
  }

  @MessagePattern({ cmd: CMD.offerReject })
  reject(@Payload() payload: CourierOfferPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.offerReject, payload, () =>
      this.offers.reject(payload),
    );
  }

  @MessagePattern({ cmd: CMD.orderAck })
  ack(@Payload() payload: CourierOfferPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.orderAck, payload, () =>
      this.offers.ack(payload),
    );
  }

  @MessagePattern({ cmd: CMD.orderDecline })
  decline(@Payload() payload: CourierOfferPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.orderDecline, payload, () =>
      this.offers.decline(payload),
    );
  }

  @MessagePattern({ cmd: CMD.jobList })
  list(@Payload() payload: JobListPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.offers.list(payload),
    );
  }

  @MessagePattern({ cmd: CMD.jobGet })
  get(@Payload() payload: { id?: unknown }, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.offers.get(payload),
    );
  }

  @MessagePattern({ cmd: CMD.jobAssignManual })
  assignManual(
    @Payload() payload: ManualAssignPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.idempotent(context, CMD.jobAssignManual, payload, () =>
      this.offers.assignManual(payload),
    );
  }

  /** PR-C: dispetcher T-05 (`Idempotency-Key` majburiy — gateway). */
  @MessagePattern({ cmd: CMD.jobUnassign })
  unassign(@Payload() payload: JobUnassignPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.jobUnassign, payload, () =>
      this.offers.unassign(payload),
    );
  }

  /** finance → dispatch (outbox emit yoki ichki RPC). */
  @MessagePattern({ cmd: TEZKOR_DISPATCH_COD_BLOCK_CHANGED })
  codBlockChanged(
    @Payload() payload: CodBlockChangedPayload,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.offers.codBlockChanged(payload),
    );
  }
}
