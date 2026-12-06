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
import { DataSource } from 'typeorm';
import { AI_FEE_FINANCE_CMD } from '@app/common';
import {
  TASHKENT_UTC_OFFSET_MS,
  tashkentDay,
  tashkentDayStartIso,
} from '../usage/tashkent-day';
import { AiWalletService } from './ai-wallet.service';

/** Superadmin kunlik «kam balans» ro'yxati shu soatdan keyin (Toshkent). */
const DIGEST_HOUR = 9;

/** Tekshiruv oralig'i — kun almashgach (00:00) shu muddat ichida yechiladi. */
export const AI_WALLET_SETTLE_INTERVAL_MS = 5 * 60_000;
/** Ishga tushgandan keyin birinchi urinish (boot tugasin). */
const FIRST_RUN_DELAY_MS = 60_000;
/** Bir marta qulflanadigan yechimlar. */
const CLAIM_LIMIT = 5_000;
/** Bir urinishda finance'ga yuboriladigan partiyalar / o'tkazmalar. */
const POST_LIMIT = 200;
const FINANCE_TIMEOUT_MS = 10_000;

interface Batch {
  settlement_key: string;
  market_id: string;
  day: string;
  batch_id: string;
  orders: number;
  amount: string | number;
}

interface PendingTransfer {
  id: string;
  market_id: string;
  amount_uzs: string | number;
  actor_id: string | null;
}

function rowsOf<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  return (Array.isArray(result[0]) ? result[0] : result) as T[];
}

/**
 * AI hamyon — «KASSADAN YECHISH» rejimining kunlik yechimi (ega 2026-12-06:
 * «kun davomida yig'ilib, kuniga 1 marta 00:00 da hammasi bir vaqtda»).
 *
 * Har 5 daqiqada, faqat TUGAGAN Toshkent kunlari (bugundan oldingi):
 *  1. CLAIM — `captured` kassa yechimlari (`settled_at IS NULL`,
 *     `settlement_key IS NULL`) `FOR UPDATE SKIP LOCKED` bilan olinadi va
 *     (market, kun) bo'yicha partiyaga `settlement_key` yoziladi
 *     (`ai_fee:<market>:<kun>:<eng katta id>`). Kech tasdiqlangan yechim
 *     (tiklovchi) — keyingi urinishda alohida partiya.
 *  2. POST — `settlement_key` bor, `settled_at` yo'q partiyalar finance'ga
 *     (`finance.ai_fee.settle`, `batch_id` = eng katta id) — market
 *     kassasidan BITTA chiqim + P&L kirimi; finance IDEMPOTENT, shuning
 *     uchun yiqilishdan keyin qayta yuborish xavfsiz. Muvaffaqiyatda
 *     `settled_at = now()`. 0 so'mli partiya (narx 0) — finance'siz yopiladi.
 *  3. O'TKAZMA — oldindan to'lov → kassa: `transfer_out` `pending` qatorlari
 *     (`finance.ai_fee.transfer`, idempotent) → `done`.
 *
 * Bir nechta replika: claim `SKIP LOCKED`, yozuvlar finance'da idempotent.
 */
@Injectable()
export class AiWalletSettler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiWalletSettler.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstRun: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly ds: DataSource,
    @Optional() @Inject('FINANCE') private readonly finance?: ClientProxy,
    // Superadmin kunlik «kam balans» ro'yxati (ixtiyoriy: spec'lar usiz).
    @Optional() private readonly wallet?: AiWalletService,
  ) {}

  onModuleInit(): void {
    if (!this.finance || this.timer) return;
    this.firstRun = setTimeout(() => void this.run(), FIRST_RUN_DELAY_MS);
    this.firstRun.unref?.();
    this.timer = setInterval(
      () => void this.run(),
      AI_WALLET_SETTLE_INTERVAL_MS,
    );
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstRun) clearTimeout(this.firstRun);
    this.timer = null;
    this.firstRun = null;
  }

  async run(now: Date = new Date()): Promise<{
    claimed: number;
    settled: number;
    transferred: number;
  }> {
    const out = { claimed: 0, settled: 0, transferred: 0 };
    if (this.running || !this.finance) return out;
    this.running = true;
    try {
      out.claimed = await this.claim(now);
      out.settled = await this.postBatches();
      out.transferred = await this.postTransfers();
      const hour = new Date(
        now.getTime() + TASHKENT_UTC_OFFSET_MS,
      ).getUTCHours();
      if (this.wallet && hour >= DIGEST_HOUR) {
        await this.wallet.lowBalanceDigest(now);
      }
      if (out.claimed || out.settled || out.transferred) {
        this.logger.log(
          `ai_wallet_settle claimed=${out.claimed} settled=${out.settled} transferred=${out.transferred}`,
        );
      }
      return out;
    } catch (error) {
      this.logger.warn(
        `ai_wallet_settle xato: ${error instanceof Error ? error.message : String(error)}`,
      );
      return out;
    } finally {
      this.running = false;
    }
  }

  /** 1-bosqich: tugagan kunlar yechimlariga partiya kaliti. */
  async claim(now: Date = new Date()): Promise<number> {
    const todayStart = tashkentDayStartIso(tashkentDay(now));
    return this.ds.transaction(async (manager) => {
      const rows = rowsOf<{ id: string; market_id: string; day: string }>(
        await manager.query(
          `SELECT id::text, market_id::text,
                  to_char((created_at AT TIME ZONE 'Asia/Tashkent')::date,
                          'YYYY-MM-DD') AS day
             FROM ai_schema.ai_wallet_tx
            WHERE kind = 'charge' AND billing_mode = 'cashbox'
              AND status = 'captured' AND settled_at IS NULL
              AND settlement_key IS NULL
              AND created_at < $1::timestamptz
            ORDER BY id
            LIMIT $2
            FOR UPDATE SKIP LOCKED`,
          [todayStart, CLAIM_LIMIT],
        ),
      );
      if (!rows.length) return 0;
      const groups = new Map<string, { ids: string[]; maxId: bigint }>();
      for (const row of rows) {
        const group = `${row.market_id}:${row.day}`;
        const entry = groups.get(group) ?? { ids: [], maxId: 0n };
        entry.ids.push(row.id);
        const id = BigInt(row.id);
        if (id > entry.maxId) entry.maxId = id;
        groups.set(group, entry);
      }
      for (const [group, entry] of groups) {
        await manager.query(
          `UPDATE ai_schema.ai_wallet_tx
              SET settlement_key = $2, updated_at = now()
            WHERE id = ANY($1::bigint[])`,
          [entry.ids, `ai_fee:${group}:${entry.maxId.toString()}`],
        );
      }
      return rows.length;
    });
  }

  /** 2-bosqich: partiyalarni market kassasiga yozish (idempotent). */
  async postBatches(): Promise<number> {
    const batches = rowsOf<Batch>(
      await this.ds.query(
        `SELECT settlement_key, market_id::text,
                split_part(settlement_key, ':', 3) AS day,
                MAX(id)::text AS batch_id,
                COUNT(*)::int AS orders,
                COALESCE(SUM(amount_uzs), 0) AS amount
           FROM ai_schema.ai_wallet_tx
          WHERE settlement_key IS NOT NULL AND settled_at IS NULL
          GROUP BY settlement_key, market_id
          ORDER BY MIN(id)
          LIMIT $1`,
        [POST_LIMIT],
      ),
    );
    let settled = 0;
    for (const batch of batches) {
      const amount = Number(batch.amount) || 0;
      if (amount > 0) {
        try {
          await firstValueFrom(
            this.finance!.send(
              { cmd: AI_FEE_FINANCE_CMD.settle },
              {
                market_id: batch.market_id,
                batch_id: batch.batch_id,
                amount_uzs: amount,
                orders: batch.orders,
                day: batch.day,
              },
            ).pipe(timeout(FINANCE_TIMEOUT_MS)),
          );
        } catch (error) {
          this.logger.warn(
            `ai_wallet_settle: market ${batch.market_id} ${batch.day} (${amount} so'm) kassaga yozilmadi — keyingi urinishda: ${this.describe(error)}`,
          );
          continue;
        }
      }
      await this.ds.query(
        `UPDATE ai_schema.ai_wallet_tx
            SET settled_at = now(), updated_at = now()
          WHERE settlement_key = $1 AND settled_at IS NULL`,
        [batch.settlement_key],
      );
      settled += 1;
    }
    return settled;
  }

  /** 3-bosqich: oldindan to'lov qoldig'ini market kassasiga o'tkazish. */
  async postTransfers(): Promise<number> {
    const rows = rowsOf<PendingTransfer>(
      await this.ds.query(
        `SELECT id::text, market_id::text, amount_uzs, actor_id::text
           FROM ai_schema.ai_wallet_tx
          WHERE kind = 'transfer_out' AND status = 'pending'
          ORDER BY id
          LIMIT $1`,
        [POST_LIMIT],
      ),
    );
    let done = 0;
    for (const row of rows) {
      const amount = Number(row.amount_uzs) || 0;
      if (amount > 0) {
        try {
          await firstValueFrom(
            this.finance!.send(
              { cmd: AI_FEE_FINANCE_CMD.transfer },
              {
                market_id: row.market_id,
                transfer_id: row.id,
                amount_uzs: amount,
                created_by: row.actor_id,
              },
            ).pipe(timeout(FINANCE_TIMEOUT_MS)),
          );
        } catch (error) {
          this.logger.warn(
            `ai_wallet_settle: market ${row.market_id} AI balansi qoldig'i (${amount} so'm) kassaga o'tmadi — keyingi urinishda: ${this.describe(error)}`,
          );
          continue;
        }
      }
      await this.ds.query(
        `UPDATE ai_schema.ai_wallet_tx
            SET status = 'done', updated_at = now()
          WHERE id = $1::bigint AND status = 'pending'`,
        [row.id],
      );
      done += 1;
    }
    return done;
  }

  private describe(error: unknown): string {
    if (error instanceof Error) return error.message.slice(0, 200);
    const message = (error as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? message.slice(0, 200) : 'xato';
  }
}
