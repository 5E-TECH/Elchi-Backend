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
  TEZKOR_CITY_ORDER_CMD as CMD,
  executeAndAck,
  executeIdempotent,
} from '@app/common';
import { cityPayloadFingerprint } from './city-order.controller';
import {
  CityManualAssignService,
  type CityManualAssignPayload,
} from './city-manual-assign.service';

/** Gateway `Idempotency-Key` shakli (`tezkorRequestId`). */
const CLIENT_KEY_REQUEST_ID_RE = /^idem:\d{1,19}:[0-9a-f]{64}$/;
const LEASE_MS = 30_000;

/**
 * Elchi Tezkor (BE-03 PR-C) — qo'lda rejim (DP-09) RPC'lari: dispatch
 * ishlamaganda gateway dispetcher biriktirishini va navbatni shu yerga
 * yuboradi. Biriktirish — `Idempotency-Key` bilan (takror — keshdagi javob).
 */
@Controller()
export class CityManualAssignController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly idempotencyService: IdempotencyService,
    private readonly manual: CityManualAssignService,
  ) {}

  @MessagePattern({ cmd: CMD.assignManual })
  assignManual(
    @Payload() payload: CityManualAssignPayload,
    @Ctx() context: RmqContext,
  ) {
    const requestId = payload?.request_id;
    if (!requestId || !CLIENT_KEY_REQUEST_ID_RE.test(requestId)) {
      return executeAndAck(this.rmqService, context, () =>
        this.manual.assignManual(payload),
      );
    }
    const orderId =
      typeof payload?.order_id === 'string' ||
      typeof payload?.order_id === 'number'
        ? String(payload.order_id)
        : '';
    return executeIdempotent(
      this.rmqService,
      this.idempotencyService,
      context,
      {
        requestId,
        pattern: CMD.assignManual,
        keyPrefix: 'tezkor',
        binding: `${CMD.assignManual}:${orderId}:${cityPayloadFingerprint(
          payload,
        )}`.slice(0, 128),
        reclaimFailed: true,
        markReplay: true,
        inProgressConflict: true,
        ackOnFailure: true,
        leaseMs: LEASE_MS,
      },
      () => this.manual.assignManual(payload),
    );
  }

  @MessagePattern({ cmd: CMD.manualQueue })
  manualQueue(
    @Payload() payload: { page?: unknown; limit?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.manual.manualQueue(payload),
    );
  }
}
