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
  TEZKOR_DISPATCH_CMD as CMD,
  executeAndAck,
} from '@app/common';
import { runDispatchIdempotent } from '../common/dispatch-idempotency';
import {
  CourierLocationService,
  type CourierLocationPayload,
} from './courier-location.service';
import {
  CourierShiftService,
  type CourierPayload,
  type CourierPreflightPayload,
  type CourierShiftStartPayload,
} from './courier-shift.service';

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer RPC'lari (`dispatch.shift.*`,
 * `dispatch.courier.state`, `dispatch.location.ingest`). `courier_id`
 * gateway'da tokendan (`sub`) qo'yiladi. Smena va tanaffus —
 * `Idempotency-Key` bilan.
 */
@Controller()
export class CourierController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly idempotency: IdempotencyService,
    private readonly shifts: CourierShiftService,
    private readonly locations: CourierLocationService,
  ) {}

  private idempotent<T>(
    context: RmqContext,
    pattern: string,
    payload: CourierPayload,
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

  @MessagePattern({ cmd: CMD.courierState })
  state(@Payload() payload: CourierPayload, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      this.shifts.state(payload),
    );
  }

  @MessagePattern({ cmd: CMD.shiftPreflight })
  preflight(
    @Payload() payload: CourierPreflightPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.idempotent(context, CMD.shiftPreflight, payload, () =>
      this.shifts.preflight(payload),
    );
  }

  @MessagePattern({ cmd: CMD.shiftStart })
  start(
    @Payload() payload: CourierShiftStartPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.idempotent(context, CMD.shiftStart, payload, () =>
      this.shifts.start(payload),
    );
  }

  @MessagePattern({ cmd: CMD.shiftEnd })
  end(@Payload() payload: CourierPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.shiftEnd, payload, () =>
      this.shifts.end(payload),
    );
  }

  @MessagePattern({ cmd: CMD.breakStart })
  breakStart(@Payload() payload: CourierPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.breakStart, payload, () =>
      this.shifts.breakStart(payload),
    );
  }

  @MessagePattern({ cmd: CMD.breakEnd })
  breakEnd(@Payload() payload: CourierPayload, @Ctx() context: RmqContext) {
    return this.idempotent(context, CMD.breakEnd, payload, () =>
      this.shifts.breakEnd(payload),
    );
  }

  /** GPS: takror nuqtalar PK bilan jim tashlanadi — idempotentlik jadvali kerak emas. */
  @MessagePattern({ cmd: CMD.locationIngest })
  ingest(
    @Payload() payload: CourierLocationPayload,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.locations.ingest(payload),
    );
  }
}
