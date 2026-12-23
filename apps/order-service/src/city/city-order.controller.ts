import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import {
  IdempotencyService,
  RmqService,
  TEZKOR_CITY_ORDER_CMD as CMD,
  executeAndAck,
  executeIdempotent,
} from '@app/common';
import { CityOrderService } from './city-order.service';
import {
  CityOrderLabelService,
  type CityLabelPayload,
  type CityRecipientLookupPayload,
} from './city-order-label.service';
import {
  CityPickupPointService,
  type PickupPointPayload,
} from './city-pickup-point.service';
import {
  CityOrderDraftService,
  type CityDraftPayload,
} from './city-order-draft.service';
import type {
  CityCancelPayload,
  CityChangeDecisionPayload,
  CityCreatePayload,
  CityListPayload,
  CityOrderIdPayload,
  CityQuotePayload,
  CityScopePayload,
  CityUpdatePayload,
} from './city-order.types';

/** Gateway `Idempotency-Key` shakli (`resolveOrderCreateRequestId`). */
const CLIENT_KEY_REQUEST_ID_RE = /^idem:\d{1,19}:[0-9a-f]{64}$/;
/** Lease gateway 8 s timeout'idan uzun — takror ishlayotganini egallamaydi. */
const CITY_OP_LEASE_MS = 30_000;

/** Idempotentlik bog'lamasi uchun yozuv id'si (bo'lmasa — bo'sh). */
const idOf = (payload: { id?: unknown } | null | undefined): string => {
  const id = payload?.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
};

/** So'rov tanasining barmoq izi (kalit boshqa tana bilan kelsa — 422). */
export function cityPayloadFingerprint(payload: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .filter(
            (key) =>
              key !== 'request_id' && key !== 'requester' && key !== 'trace_id',
          )
          .sort()
          .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
      );
    }
    return value ?? null;
  };
  return createHash('sha256')
    .update(JSON.stringify(stable(payload ?? null)))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon kabineti RPC'lari (`order.city.*`).
 * Doira (`market_id` / `market_ids`) gateway'da tokendan hal qilinadi.
 *
 * Pul/status o'zgartiradigan amallar (yaratish, tahrir, bekor qilish,
 * qoralamani yuborish, tahrirni tasdiqlash) — `Idempotency-Key`
 * (`idem:<user>:<sha256>`): takror — keshdagi javob (`idempotent_replay`),
 * ishlayotgan takror — 409, boshqa tana bilan — 422.
 */
@Controller()
export class CityOrderController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly idempotencyService: IdempotencyService,
    private readonly orders: CityOrderService,
    private readonly pickupPoints: CityPickupPointService,
    private readonly drafts: CityOrderDraftService,
    private readonly labels: CityOrderLabelService,
  ) {}

  private run<T>(context: RmqContext, handler: () => Promise<T> | T) {
    return executeAndAck(this.rmqService, context, handler);
  }

  private runIdempotent<T>(
    context: RmqContext,
    pattern: string,
    payload: CityScopePayload & { id?: unknown },
    handler: () => Promise<T> | T,
  ): Promise<T> {
    const requestId = payload?.request_id;
    if (!requestId || !CLIENT_KEY_REQUEST_ID_RE.test(requestId)) {
      return this.run(context, handler);
    }
    return executeIdempotent(
      this.rmqService,
      this.idempotencyService,
      context,
      {
        requestId,
        pattern,
        keyPrefix: 'tezkor',
        binding: `${pattern}:${idOf(payload)}:${cityPayloadFingerprint(
          payload,
        )}`.slice(0, 128),
        reclaimFailed: true,
        markReplay: true,
        inProgressConflict: true,
        ackOnFailure: true,
        leaseMs: CITY_OP_LEASE_MS,
      },
      handler,
    );
  }

  /* ─── buyurtmalar ─── */

  /** M-15: yorliq ma'lumoti (PDF — gateway). */
  @MessagePattern({ cmd: CMD.labelData })
  labelData(@Payload() payload: CityLabelPayload, @Ctx() context: RmqContext) {
    return this.run(context, () => this.labels.labelData(payload));
  }

  /** M-03: do'konning oldingi oluvchisi (telefon bo'yicha). */
  @MessagePattern({ cmd: CMD.recipientsLookup })
  recipientsLookup(
    @Payload() payload: CityRecipientLookupPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.labels.recipientsLookup(payload));
  }

  @MessagePattern({ cmd: CMD.quote })
  quote(@Payload() payload: CityQuotePayload, @Ctx() context: RmqContext) {
    return this.run(context, () => this.orders.quote(payload));
  }

  @MessagePattern({ cmd: CMD.create })
  create(@Payload() payload: CityCreatePayload, @Ctx() context: RmqContext) {
    return this.runIdempotent(context, CMD.create, payload, () =>
      this.orders.create(payload),
    );
  }

  @MessagePattern({ cmd: CMD.list })
  list(@Payload() payload: CityListPayload, @Ctx() context: RmqContext) {
    return this.run(context, () => this.orders.list(payload));
  }

  @MessagePattern({ cmd: CMD.get })
  get(@Payload() payload: CityOrderIdPayload, @Ctx() context: RmqContext) {
    return this.run(context, () => this.orders.get(payload));
  }

  @MessagePattern({ cmd: CMD.update })
  update(@Payload() payload: CityUpdatePayload, @Ctx() context: RmqContext) {
    return this.runIdempotent(context, CMD.update, payload, () =>
      this.orders.update(payload),
    );
  }

  @MessagePattern({ cmd: CMD.changeConfirm })
  changeConfirm(
    @Payload() payload: CityChangeDecisionPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(context, CMD.changeConfirm, payload, () =>
      this.orders.confirmChange(payload),
    );
  }

  @MessagePattern({ cmd: CMD.changeReject })
  changeReject(
    @Payload() payload: CityChangeDecisionPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(context, CMD.changeReject, payload, () =>
      this.orders.rejectChange(payload),
    );
  }

  @MessagePattern({ cmd: CMD.cancelPreview })
  cancelPreview(
    @Payload() payload: CityOrderIdPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.orders.cancelPreview(payload));
  }

  @MessagePattern({ cmd: CMD.cancel })
  cancel(@Payload() payload: CityCancelPayload, @Ctx() context: RmqContext) {
    return this.runIdempotent(context, CMD.cancel, payload, () =>
      this.orders.cancel(payload),
    );
  }

  /* ─── olish nuqtalari ─── */

  @MessagePattern({ cmd: CMD.pickupPointList })
  pickupPointList(
    @Payload() payload: CityScopePayload & { include_inactive?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.pickupPoints.list(payload));
  }

  @MessagePattern({ cmd: CMD.pickupPointGet })
  pickupPointGet(
    @Payload() payload: CityOrderIdPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.pickupPoints.get(payload));
  }

  @MessagePattern({ cmd: CMD.pickupPointCreate })
  pickupPointCreate(
    @Payload() payload: PickupPointPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.pickupPoints.create(payload));
  }

  @MessagePattern({ cmd: CMD.pickupPointUpdate })
  pickupPointUpdate(
    @Payload() payload: PickupPointPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.pickupPoints.update(payload));
  }

  @MessagePattern({ cmd: CMD.pickupPointDelete })
  pickupPointDelete(
    @Payload() payload: CityOrderIdPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.pickupPoints.remove(payload));
  }

  /* ─── qoralamalar ─── */

  @MessagePattern({ cmd: CMD.draftList })
  draftList(@Payload() payload: CityDraftPayload, @Ctx() context: RmqContext) {
    return this.run(context, () => this.drafts.list(payload));
  }

  @MessagePattern({ cmd: CMD.draftGet })
  draftGet(@Payload() payload: CityDraftPayload, @Ctx() context: RmqContext) {
    return this.run(context, () => this.drafts.get(payload));
  }

  @MessagePattern({ cmd: CMD.draftCreate })
  draftCreate(
    @Payload() payload: CityDraftPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.drafts.create(payload));
  }

  @MessagePattern({ cmd: CMD.draftUpdate })
  draftUpdate(
    @Payload() payload: CityDraftPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.drafts.update(payload));
  }

  @MessagePattern({ cmd: CMD.draftDelete })
  draftDelete(
    @Payload() payload: CityDraftPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.run(context, () => this.drafts.remove(payload));
  }

  @MessagePattern({ cmd: CMD.draftSubmit })
  draftSubmit(
    @Payload() payload: CityDraftPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(context, CMD.draftSubmit, payload, () =>
      this.drafts.submit(payload),
    );
  }
}
