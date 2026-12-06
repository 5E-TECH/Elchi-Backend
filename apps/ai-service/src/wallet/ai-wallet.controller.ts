import { Controller, HttpException, Logger } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
  RpcException,
} from '@nestjs/microservices';
import {
  AI_WALLET_CMD,
  RmqService,
  executeAndAck,
  type AiWalletFinalizeRequest,
  type AiWalletGateRequest,
  type AiWalletReserveRequest,
} from '@app/common';
import { errorRes } from '../../../../libs/common/helpers/response';
import { AiWalletService } from './ai-wallet.service';

/**
 * AI hamyon RPC'lari (ega 2026-12-06). `gate`/`state`/`reserve`/`finalize`
 * tez navbatda ham (`AI_FAST_PATTERNS`), admin buyruqlari — `ai_queue` da.
 *
 * Rol tekshiruvi GATEWAY'da (faqat SUPERADMIN yozadi; market faqat o'zini
 * o'qiydi). Bu yerda faqat qiymatlar tekshiriladi; 400 — `RpcException`
 * status bilan, kutilmagan xato — 500 (payload logga chiqmaydi).
 */
@Controller()
export class AiWalletController {
  private readonly logger = new Logger(AiWalletController.name);

  constructor(
    private readonly rmqService: RmqService,
    private readonly wallet: AiWalletService,
  ) {}

  @MessagePattern({ cmd: AI_WALLET_CMD.gate })
  gate(@Payload() data: AiWalletGateRequest, @Ctx() ctx: RmqContext) {
    return this.run(ctx, AI_WALLET_CMD.gate, () => this.wallet.gate(data));
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.state })
  state(
    @Payload() data: { market_id?: unknown; price_override?: unknown },
    @Ctx() ctx: RmqContext,
  ) {
    return this.run(ctx, AI_WALLET_CMD.state, () =>
      this.wallet.state(data?.market_id, data?.price_override ?? null),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.reserve })
  reserve(@Payload() data: AiWalletReserveRequest, @Ctx() ctx: RmqContext) {
    return this.run(ctx, AI_WALLET_CMD.reserve, () =>
      this.wallet.reserve(data),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.finalize })
  finalize(@Payload() data: AiWalletFinalizeRequest, @Ctx() ctx: RmqContext) {
    return this.run(ctx, AI_WALLET_CMD.finalize, () =>
      this.wallet.finalize(data),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.list })
  list(@Ctx() ctx: RmqContext) {
    return this.run(ctx, AI_WALLET_CMD.list, () => this.wallet.list());
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.history })
  history(
    @Payload()
    data: { market_id?: unknown; limit?: unknown; before_id?: unknown },
    @Ctx() ctx: RmqContext,
  ) {
    return this.run(ctx, AI_WALLET_CMD.history, () =>
      this.wallet.history({
        market_id: data?.market_id,
        limit: data?.limit,
        before_id: data?.before_id,
      }),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.setMode })
  setMode(
    @Payload()
    data: {
      market_id?: unknown;
      mode?: unknown;
      actor_id?: unknown;
      note?: unknown;
      price_override?: unknown;
    },
    @Ctx() ctx: RmqContext,
  ) {
    return this.run(ctx, AI_WALLET_CMD.setMode, () =>
      this.wallet.setMode({
        market_id: data?.market_id,
        mode: data?.mode,
        actor_id: data?.actor_id,
        note: data?.note,
        price_override: data?.price_override,
      }),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.topup })
  topup(
    @Payload()
    data: {
      market_id?: unknown;
      amount_uzs?: unknown;
      actor_id?: unknown;
      note?: unknown;
      idempotency_key?: unknown;
      price_override?: unknown;
    },
    @Ctx() ctx: RmqContext,
  ) {
    return this.run(ctx, AI_WALLET_CMD.topup, () =>
      this.wallet.topup({
        market_id: data?.market_id,
        amount_uzs: data?.amount_uzs,
        actor_id: data?.actor_id,
        note: data?.note,
        idempotency_key: data?.idempotency_key,
        price_override: data?.price_override,
      }),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.adjust })
  adjust(
    @Payload()
    data: {
      market_id?: unknown;
      delta_uzs?: unknown;
      kind?: unknown;
      actor_id?: unknown;
      note?: unknown;
    },
    @Ctx() ctx: RmqContext,
  ) {
    return this.run(ctx, AI_WALLET_CMD.adjust, () =>
      this.wallet.adjust({
        market_id: data?.market_id,
        delta_uzs: data?.delta_uzs,
        kind: data?.kind,
        actor_id: data?.actor_id,
        note: data?.note,
      }),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.setLimits })
  setLimits(@Payload() data: Record<string, unknown>, @Ctx() ctx: RmqContext) {
    return this.run(ctx, AI_WALLET_CMD.setLimits, () =>
      this.wallet.setLimits({
        market_id: data?.market_id,
        ...(data && 'debt_limit_uzs' in data
          ? { debt_limit_uzs: data.debt_limit_uzs }
          : {}),
        ...(data && 'parse_daily_limit' in data
          ? { parse_daily_limit: data.parse_daily_limit }
          : {}),
      }),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.settingsGet })
  settingsGet(@Ctx() ctx: RmqContext) {
    return this.run(ctx, AI_WALLET_CMD.settingsGet, () =>
      this.wallet.getSettings(),
    );
  }

  @MessagePattern({ cmd: AI_WALLET_CMD.settingsUpdate })
  settingsUpdate(
    @Payload() data: Record<string, unknown>,
    @Ctx() ctx: RmqContext,
  ) {
    return this.run(ctx, AI_WALLET_CMD.settingsUpdate, () =>
      this.wallet.updateSettings({
        ...(data && 'legacy_cutoff_at' in data
          ? { legacy_cutoff_at: data.legacy_cutoff_at }
          : {}),
        actor_id: data?.actor_id,
      }),
    );
  }

  /** `executeAndAck` + xato xaritasi (ai-service `adminCall` bilan bir xil). */
  private run<T>(
    ctx: RmqContext,
    cmd: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return executeAndAck(this.rmqService, ctx, async () => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof RpcException) throw err;
        if (err instanceof HttpException) {
          throw new RpcException(errorRes(err.message, err.getStatus()));
        }
        this.logger.error(
          `ai_wallet_failed cmd=${cmd}: ${err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : 'non-error throw'}`,
        );
        throw new RpcException(errorRes(`${cmd} bajarilmadi`, 500));
      }
    });
  }
}
