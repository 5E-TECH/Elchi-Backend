import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import { AiWalletService } from './ai-wallet.service';

/** Tekshiruv oralig'i. */
export const AI_WALLET_RECONCILE_INTERVAL_MS = 5 * 60_000;
/** Shundan eski `reserved` tekshiriladi (ai-confirm muddatidan ancha katta). */
export const AI_WALLET_RECONCILE_MIN_AGE_MS = 15 * 60_000;
/** Buyurtma topilmasa shundan keyin pul qaytariladi. */
export const AI_WALLET_REFUND_AFTER_MS = 30 * 60_000;
const BATCH = 200;
/** order-service `COMPLETED_LOOKUP_MAX` dan oshmasin. */
const LOOKUP_CHUNK = 50;
const LOOKUP_TIMEOUT_MS = 8_000;

/**
 * AI hamyon TIKLOVCHISI: ai-confirm'da pul band qilingan (`reserved`), lekin
 * natija noma'lum qolgan (gateway timeout, deploy, yiqilish) yechimlar.
 *
 * Har kalit (`ai:<market>:<draft>:<idx>`) order-service'dan
 * (`order.ai_confirm.completed`, faqat o'qish) so'raladi:
 *  - buyurtma bor → `capture` (order_id bilan);
 *  - yo'q va 30 daqiqadan eski → `refund` (oldindan to'lovda pul qaytadi);
 *  - order-service javob bermadi → keyingi safar (hech narsa o'zgarmaydi).
 *
 * Bir nechta replika: `finalize` faqat `reserved` qatorni o'zgartiradi —
 * ikki marta qaytarish bo'lmaydi.
 */
@Injectable()
export class AiWalletReconciler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiWalletReconciler.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly wallet: AiWalletService,
    @Optional() @Inject('ORDER') private readonly orderClient?: ClientProxy,
  ) {}

  onModuleInit(): void {
    if (!this.orderClient || this.timer) return;
    this.timer = setInterval(
      () => void this.run(),
      AI_WALLET_RECONCILE_INTERVAL_MS,
    );
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async run(now: Date = new Date()): Promise<{
    captured: number;
    refunded: number;
  }> {
    const out = { captured: 0, refunded: 0 };
    if (this.running || !this.orderClient) return out;
    this.running = true;
    try {
      const stale = await this.wallet.staleReserved(
        AI_WALLET_RECONCILE_MIN_AGE_MS,
        BATCH,
      );
      const byMarket = new Map<string, typeof stale>();
      for (const row of stale) {
        const list = byMarket.get(row.market_id) ?? [];
        list.push(row);
        byMarket.set(row.market_id, list);
      }
      for (const [marketId, rows] of byMarket) {
        for (let i = 0; i < rows.length; i += LOOKUP_CHUNK) {
          const chunk = rows.slice(i, i + LOOKUP_CHUNK);
          const found = await this.lookup(
            marketId,
            chunk.map((r) => r.key),
          );
          if (!found) continue;
          for (const row of chunk) {
            const orderId = found.get(row.key);
            if (orderId) {
              const res = await this.wallet.finalize({
                key: row.key,
                outcome: 'capture',
                order_id: orderId,
              });
              if (res.ok) out.captured += 1;
              continue;
            }
            const age = now.getTime() - new Date(row.created_at).getTime();
            if (age < AI_WALLET_REFUND_AFTER_MS) continue;
            const res = await this.wallet.finalize({
              key: row.key,
              outcome: 'refund',
            });
            if (res.ok) out.refunded += 1;
          }
        }
      }
      if (out.captured || out.refunded) {
        this.logger.log(
          `ai_wallet_reconcile captured=${out.captured} refunded=${out.refunded}`,
        );
      }
      return out;
    } catch (error) {
      this.logger.warn(
        `ai_wallet_reconcile xato: ${error instanceof Error ? error.message : String(error)}`,
      );
      return out;
    } finally {
      this.running = false;
    }
  }

  /** Kalit → order_id; null — order-service javob bermadi (hech narsa qilinmaydi). */
  private async lookup(
    marketId: string,
    keys: string[],
  ): Promise<Map<string, string> | null> {
    try {
      const response: unknown = await firstValueFrom(
        this.orderClient!.send(
          { cmd: 'order.ai_confirm.completed' },
          { market_id: marketId, request_ids: keys },
        ).pipe(timeout(LOOKUP_TIMEOUT_MS)),
      );
      const items = (response as { data?: { items?: unknown } } | null)?.data
        ?.items;
      const map = new Map<string, string>();
      for (const row of Array.isArray(items) ? items : []) {
        const r = row as { request_id?: unknown; order_id?: unknown };
        const key = typeof r?.request_id === 'string' ? r.request_id : '';
        const orderId =
          typeof r?.order_id === 'string' || typeof r?.order_id === 'number'
            ? String(r.order_id)
            : '';
        if (key && /^\d{1,19}$/.test(orderId)) map.set(key, orderId);
      }
      return map;
    } catch (error) {
      this.logger.warn(
        `ai_wallet_reconcile: order-service javob bermadi (market ${marketId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
