import { Controller, Logger } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
  RpcException,
} from '@nestjs/microservices';
import {
  RmqService,
  TEZKOR_CITY_ORDER_CMD as CMD,
  executeAndAck,
} from '@app/common';
import {
  CityDispatchSyncService,
  type CityAssignCommand,
  type CitySyncResult,
  type CityUnassignCommand,
} from './city-dispatch-sync.service';

/** 400 (noto'g'ri buyruq) — qayta urinish foydasiz: ACK, `applied: false`. */
async function tolerant(
  logger: Logger,
  pattern: string,
  handler: () => Promise<CitySyncResult>,
): Promise<CitySyncResult | { applied: false; reason: 'invalid_payload' }> {
  try {
    return await handler();
  } catch (error) {
    const body =
      error instanceof RpcException
        ? (error.getError() as { statusCode?: unknown })
        : null;
    if (body && typeof body === 'object' && body.statusCode === 400) {
      logger.warn(`${pattern}: noto'g'ri buyruq tashlandi`);
      return { applied: false, reason: 'invalid_payload' };
    }
    throw error;
  }
}

/**
 * Elchi Tezkor (BE-03 PR-B) — dispatch-service buyruqlari (`order.city.*`):
 * T-04 biriktirish, T-05 «Bajara olmayman», T-03 eskalatsiya, «Ko'rdim»
 * va sverka suratlari. dispatch outbox'idan (doimiy) — handler'lar holat
 * bo'yicha idempotent; vaqtinchalik xato (versiya poygasi, DB) — xato
 * javob, outbox qayta urinadi.
 */
@Controller()
export class CityDispatchSyncController {
  private readonly logger = new Logger(CityDispatchSyncController.name);

  constructor(
    private readonly rmqService: RmqService,
    private readonly sync: CityDispatchSyncService,
  ) {}

  @MessagePattern({ cmd: CMD.assign })
  assign(@Payload() payload: CityAssignCommand, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmqService, context, () =>
      tolerant(this.logger, CMD.assign, () => this.sync.assign(payload)),
    );
  }

  @MessagePattern({ cmd: CMD.unassign })
  unassign(
    @Payload() payload: CityUnassignCommand,
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      tolerant(this.logger, CMD.unassign, () => this.sync.unassign(payload)),
    );
  }

  @MessagePattern({ cmd: CMD.escalate })
  escalate(
    @Payload() payload: { order_id?: unknown; reason_code?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      tolerant(this.logger, CMD.escalate, () => this.sync.escalate(payload)),
    );
  }

  @MessagePattern({ cmd: CMD.assignmentAck })
  assignmentAck(
    @Payload()
    payload: { order_id?: unknown; courier_id?: unknown; acked_at?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      tolerant(this.logger, CMD.assignmentAck, () =>
        this.sync.assignmentAck(payload),
      ),
    );
  }

  @MessagePattern({ cmd: CMD.dispatchSnapshots })
  snapshots(
    @Payload()
    payload: { order_ids?: unknown; after_order_id?: unknown; limit?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return executeAndAck(this.rmqService, context, () =>
      this.sync.snapshots(payload),
    );
  }
}
