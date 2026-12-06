import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import { DataSource, EntityManager } from 'typeorm';
import {
  AI_LOW_BALANCE_ORDERS_DEFAULT,
  AI_PARSE_DAILY_BASE_DEFAULT,
  AI_PARSE_DAILY_LIMIT_MAX,
  AI_PARSE_DAILY_PER_ORDER_DEFAULT,
  AI_WALLET_AMOUNT_MAX_UZS,
  AI_WALLET_DEBT_LIMIT_DEFAULT_UZS,
  AI_WALLET_NOTE_MAX_CHARS,
  isAiWalletSettableMode,
  type AiBillingSettings,
  type AiWalletBillingMode,
  type AiWalletDenyReason,
  type AiWalletFinalizeRequest,
  type AiWalletFinalizeResponse,
  type AiWalletGateRequest,
  type AiWalletGateResponse,
  type AiWalletListItem,
  type AiWalletMode,
  type AiWalletReserveRequest,
  type AiWalletReserveResponse,
  type AiWalletState,
  type AiWalletTxKind,
  type AiWalletTxStatus,
  type AiWalletTxView,
} from '@app/common';
import {
  effectiveAiOrderPriceUzs,
  globalAiOrderPriceUzs,
} from '../usage/ai-order-price';
import { nextTashkentMidnight, tashkentDay } from '../usage/tashkent-day';
import { AiWalletNotifier } from './ai-wallet.notifier';

/**
 * AI HAMYON (ega qarorlari 2026-12-06, Beepost modeli) — ai-service ichida,
 * `ai_schema.ai_wallets` / `ai_wallet_tx` / `ai_wallet_daily` /
 * `ai_billing_settings` (mig 271). Pul amallari Postgres'da ATOMIK:
 *
 *  - oldindan to'lov: `UPDATE … SET balance = balance − narx WHERE
 *    balance >= narx RETURNING` (Beepost `ai-balance.service.ts:107-118`) va
 *    jurnal qatori BITTA tranzaksiyada; `CHECK (balance >= 0)` — manfiy
 *    balans bo'lmaydi;
 *  - yechim yaratishdan OLDIN band qilinadi (`reserved`), buyurtma
 *    yaratilsa `captured`, aniq yaratilmasa `refunded` (pul qaytadi);
 *    natija noma'lum qolsa — tiklovchi (`AiWalletReconciler`) hal qiladi;
 *  - `idempotency_key` UNIQUE (`ai:<market>:<draft>:<idx>`) — bitta
 *    buyurtma uchun pul ikki marta yechilmaydi;
 *  - kassa rejimi: yechim faqat qayd qilinadi (`balance_delta = 0`), kunlik
 *    yig'indi 00:00 da market kassasiga o'tadi (keyingi PR);
 *  - legacy: bepul davr (`legacy_cutoff_at` gacha) — 0 so'mli yechim
 *    (hisob uchun), sanadan keyin `off`.
 *
 * Bu servis ROLLARNI bilmaydi: xodim (darvoza/yechimdan ozod) — gateway
 * qarori. ⚠️ Global kunlik $ shift (`AiBudgetService`) bundan MUSTAQIL —
 * u avariya to'xtatgichi bo'lib qoladi (`no-quota.guard.spec.ts`).
 */

/** `ai:<market>:<draft>:<idx>` (gateway `aiStableRequestId`). */
const KEY_RE = /^ai:\d{1,19}:[0-9a-f-]{36}:\d{1,4}$/;
/** To'ldirishning ixtiyoriy kaliti (FE `Idempotency-Key`). */
const TOPUP_KEY_RE = /^[A-Za-z0-9:_-]{8,120}$/;
const ID_RE = /^\d{1,19}$/;
const HISTORY_LIMIT_DEFAULT = 50;
/** Kassa qoldig'ini o'qish (finance) — darvoza yo'lida, qisqa. */
const CASHBOX_READ_TIMEOUT_MS = 3_000;
const HISTORY_LIMIT_MAX = 200;

/** Band qilishda xuddi shu kalit bilan parallel so'rov — tranzaksiya bekor. */
class ReserveRaceError extends Error {}

interface StateRow {
  market_id: string;
  has_wallet: boolean;
  mode: string | null;
  balance_uzs: string | number | null;
  debt_limit_uzs: string | number | null;
  parse_daily_limit: number | null;
  legacy_cutoff_at: Date | string | null;
  parses: number | string | null;
  orders: number | string | null;
}

interface TxRow {
  id: string;
  market_id: string;
  kind: AiWalletTxKind;
  status: AiWalletTxStatus;
  billing_mode: AiWalletBillingMode | null;
  amount_uzs: string | number;
  balance_delta_uzs: string | number;
  balance_after_uzs: string | number | null;
  order_id: string | null;
  actor_id: string | null;
  note: string | null;
  created_at: Date | string;
}

const num = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
};
const money2 = (value: number): number => Math.round(value * 100) / 100;
const iso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const isMode = (value: unknown): value is AiWalletMode =>
  value === 'off' ||
  value === 'prepaid' ||
  value === 'cashbox' ||
  value === 'legacy';

/** `pg` natijasi: UPDATE … RETURNING `[rows, count]` yoki to'g'ridan rows. */
function rowsOf<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  return (Array.isArray(result[0]) ? result[0] : result) as T[];
}

function assertMarketId(value: unknown): string {
  const id =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  if (!ID_RE.test(id)) throw new BadRequestException("market_id noto'g'ri");
  return id;
}

function optionalId(value: unknown): string | null {
  const id =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return ID_RE.test(id) ? id : null;
}

function cleanNote(value: unknown, required = false): string | null {
  const text =
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!text) {
    if (required) throw new BadRequestException('Izoh majburiy');
    return null;
  }
  if (text.length > AI_WALLET_NOTE_MAX_CHARS) {
    throw new BadRequestException(
      `Izoh ${AI_WALLET_NOTE_MAX_CHARS} belgidan oshmasin`,
    );
  }
  return text;
}

function assertAmount(value: unknown, label = 'Summa'): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > AI_WALLET_AMOUNT_MAX_UZS) {
    throw new BadRequestException(
      `${label} 0 dan katta va ${AI_WALLET_AMOUNT_MAX_UZS} so'mdan oshmasin`,
    );
  }
  if (Math.round(n * 100) !== n * 100) {
    throw new BadRequestException(`${label} ko'pi bilan 2 kasr xonali bo'lsin`);
  }
  return money2(n);
}

export function toTxView(row: TxRow): AiWalletTxView {
  return {
    id: String(row.id),
    market_id: String(row.market_id),
    kind: row.kind,
    status: row.status,
    billing_mode: row.billing_mode ?? null,
    amount_uzs: num(row.amount_uzs),
    balance_delta_uzs: num(row.balance_delta_uzs),
    balance_after_uzs:
      row.balance_after_uzs === null || row.balance_after_uzs === undefined
        ? null
        : num(row.balance_after_uzs),
    order_id: row.order_id ? String(row.order_id) : null,
    actor_id: row.actor_id ? String(row.actor_id) : null,
    note: row.note ?? null,
    created_at: iso(row.created_at) ?? '',
  };
}

const STATE_SQL = `
  SELECT m.market_id::text AS market_id,
         (w.market_id IS NOT NULL) AS has_wallet,
         w.mode, w.balance_uzs, w.debt_limit_uzs, w.parse_daily_limit,
         s.legacy_cutoff_at,
         d.parses, d.orders
    FROM (SELECT $1::bigint AS market_id) m
    LEFT JOIN ai_schema.ai_wallets w ON w.market_id = m.market_id
    LEFT JOIN ai_schema.ai_billing_settings s ON s.id = 1
    LEFT JOIN ai_schema.ai_wallet_daily d
           ON d.market_id = m.market_id AND d.day = $2::date
`;

/** Kunlik tahlil hisoblagichi: limit ichida bo'lsa +1, aks holda qator yo'q. */
const PARSE_INCREMENT_SQL = `
  INSERT INTO ai_schema.ai_wallet_daily AS d (market_id, day, parses)
  VALUES ($1::bigint, $2::date, 1)
  ON CONFLICT (market_id, day) DO UPDATE
     SET parses = d.parses + 1
   WHERE d.parses < COALESCE($3::int, $4::int + $5::int * d.orders)
  RETURNING d.parses, d.orders
`;

const ORDER_INCREMENT_SQL = `
  INSERT INTO ai_schema.ai_wallet_daily AS d (market_id, day, orders)
  VALUES ($1::bigint, $2::date, 1)
  ON CONFLICT (market_id, day) DO UPDATE SET orders = d.orders + 1
`;

const TX_COLUMNS = `id::text, market_id::text, kind, status, billing_mode,
  amount_uzs, balance_delta_uzs, balance_after_uzs, order_id::text,
  actor_id::text, note, created_at`;

@Injectable()
export class AiWalletService {
  private readonly logger = new Logger(AiWalletService.name);
  private readonly globalPriceUzs: number;
  readonly debtLimitDefault: number;
  readonly parseBase: number;
  readonly parsePerOrder: number;
  readonly lowBalanceOrders: number;

  constructor(
    private readonly ds: DataSource,
    config: ConfigService,
    // Kassa rejimi qarz chegarasi uchun market kassasi qoldig'i (faqat o'qish).
    @Optional() @Inject('FINANCE') private readonly finance?: ClientProxy,
    // Market va superadmin bildirishnomalari (fire-and-forget).
    @Optional() private readonly notifier?: AiWalletNotifier,
  ) {
    this.globalPriceUzs = globalAiOrderPriceUzs(config);
    const nonNeg = (key: string, fallback: number): number => {
      const n = Number(config.get<unknown>(key));
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    this.debtLimitDefault = nonNeg(
      'AI_WALLET_DEBT_LIMIT_UZS',
      AI_WALLET_DEBT_LIMIT_DEFAULT_UZS,
    );
    this.parseBase = Math.trunc(
      nonNeg('AI_PARSE_DAILY_BASE', AI_PARSE_DAILY_BASE_DEFAULT),
    );
    this.parsePerOrder = Math.trunc(
      nonNeg('AI_PARSE_DAILY_PER_ORDER', AI_PARSE_DAILY_PER_ORDER_DEFAULT),
    );
    this.lowBalanceOrders = Math.max(
      1,
      Math.trunc(
        nonNeg('AI_LOW_BALANCE_ORDERS', AI_LOW_BALANCE_ORDERS_DEFAULT),
      ),
    );
  }

  /** Market narxi (so'm): override (0 ham — bepul) yoki global. */
  priceFor(priceOverride: unknown): number {
    return effectiveAiOrderPriceUzs(priceOverride, this.globalPriceUzs);
  }

  /** Legacy sanasi o'tgan bo'lsa `off`. */
  effectiveMode(
    mode: AiWalletMode,
    cutoff: string | null,
    now: Date = new Date(),
  ): AiWalletMode {
    if (mode !== 'legacy' || !cutoff) return mode;
    return now.getTime() >= new Date(cutoff).getTime() ? 'off' : 'legacy';
  }

  // ─── Holat va darvoza ───

  private async loadStateRow(
    marketId: string,
    day: string,
    manager?: EntityManager,
  ): Promise<StateRow> {
    const runner = manager ?? this.ds;
    const rows = rowsOf<StateRow>(
      await runner.query(STATE_SQL, [marketId, day]),
    );
    return (
      rows[0] ?? {
        market_id: marketId,
        has_wallet: false,
        mode: null,
        balance_uzs: 0,
        debt_limit_uzs: null,
        parse_daily_limit: null,
        legacy_cutoff_at: null,
        parses: 0,
        orders: 0,
      }
    );
  }

  /** Bugungi tahlil limiti: market override yoki base + per_order × orders. */
  parseLimitFor(override: number | null, ordersToday: number): number {
    if (override !== null && override !== undefined) {
      return Math.max(0, Math.trunc(num(override)));
    }
    return this.parseBase + this.parsePerOrder * Math.max(0, ordersToday);
  }

  /** Saqlangan rejim va legacy sanasidan amaldagi rejim. */
  private effectiveOf(row: StateRow, now: Date): AiWalletMode {
    const mode: AiWalletMode = isMode(row.mode) ? row.mode : 'off';
    return this.effectiveMode(mode, iso(row.legacy_cutoff_at), now);
  }

  /**
   * Kassa rejimi: market kassasi qoldig'i (finance, 3 s) va hali kassaga
   * o'tmagan yechimlar. Qoldiqni o'qib bo'lmasa `balance: null` — qarz
   * chegarasi tekshirilmaydi (FAIL-OPEN: pul baribir yoziladi, faqat kredit
   * chegarasi bir lahza ishlamaydi; WARN).
   */
  private async cashboxInfo(
    marketId: string,
  ): Promise<{ balance: number | null; unsettled: number }> {
    const unsettledRow = rowsOf<{ total: string | number | null }>(
      await this.ds.query(
        `SELECT COALESCE(SUM(amount_uzs), 0) AS total
           FROM ai_schema.ai_wallet_tx
          WHERE market_id = $1::bigint AND kind = 'charge'
            AND billing_mode = 'cashbox'
            AND status IN ('reserved', 'captured') AND settled_at IS NULL`,
        [marketId],
      ),
    )[0];
    const unsettled = num(unsettledRow?.total);
    if (!this.finance) return { balance: null, unsettled };
    try {
      const response: unknown = await firstValueFrom(
        this.finance
          .send(
            { cmd: 'finance.cashbox.market_balances' },
            { market_ids: [marketId] },
          )
          .pipe(timeout(CASHBOX_READ_TIMEOUT_MS)),
      );
      const items = (response as { data?: { items?: unknown } } | null)?.data
        ?.items;
      const item = (Array.isArray(items) ? items : []).find(
        (row: { market_id?: unknown }) => String(row?.market_id) === marketId,
      ) as { balance?: unknown } | undefined;
      return {
        balance: item === undefined ? null : num(item.balance),
        unsettled,
      };
    } catch (error) {
      this.logger.warn(
        `ai_wallet: market ${marketId} kassa qoldig'i o'qilmadi — qarz chegarasi tekshirilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { balance: null, unsettled };
    }
  }

  buildState(
    row: StateRow,
    priceOverride: unknown,
    now: Date = new Date(),
    cashbox: { balance: number | null; unsettled: number } = {
      balance: null,
      unsettled: 0,
    },
  ): AiWalletState {
    const mode: AiWalletMode = isMode(row.mode) ? row.mode : 'off';
    const cutoff = iso(row.legacy_cutoff_at);
    const effective = this.effectiveMode(mode, cutoff, now);
    const price = this.priceFor(priceOverride);
    const balance = num(row.balance_uzs);
    const parses = Math.trunc(num(row.parses));
    const orders = Math.trunc(num(row.orders));
    const limit = this.parseLimitFor(
      row.parse_daily_limit === null || row.parse_daily_limit === undefined
        ? null
        : num(row.parse_daily_limit),
      orders,
    );
    const debtLimit =
      row.debt_limit_uzs === null || row.debt_limit_uzs === undefined
        ? this.debtLimitDefault
        : num(row.debt_limit_uzs);
    const isCashbox = effective === 'cashbox';
    let deny: AiWalletDenyReason | null = null;
    if (effective === 'off') deny = 'market_disabled';
    else if (effective === 'prepaid' && price > 0 && balance < price) {
      deny = 'no_balance';
    } else if (
      isCashbox &&
      cashbox.balance !== null &&
      cashbox.balance - cashbox.unsettled < -debtLimit
    ) {
      // Market qarzi (kassa minus + hali yechilmagan AI) chegaradan oshgan.
      deny = 'debt_limit';
    } else if (parses >= limit) deny = 'daily_limit';
    return {
      market_id: String(row.market_id),
      mode,
      effective_mode: effective,
      price_uzs: price,
      balance_uzs: balance,
      orders_left:
        effective === 'prepaid' && price > 0
          ? Math.floor(balance / price)
          : null,
      parses_today: parses,
      parse_limit_today: limit,
      debt_limit_uzs: debtLimit,
      cashbox_balance_uzs: isCashbox ? cashbox.balance : null,
      unsettled_uzs: isCashbox ? cashbox.unsettled : 0,
      legacy_cutoff_at: mode === 'legacy' ? cutoff : null,
      can_parse: deny === null,
      deny_reason: deny,
    };
  }

  /** Market holati (o'qish) — `ai-availability`, market sahifasi, bot. */
  async state(
    marketIdRaw: unknown,
    priceOverride: unknown,
    now: Date = new Date(),
  ): Promise<AiWalletState> {
    const marketId = assertMarketId(marketIdRaw);
    const row = await this.loadStateRow(marketId, tashkentDay(now));
    const cashbox =
      this.effectiveOf(row, now) === 'cashbox'
        ? await this.cashboxInfo(marketId)
        : undefined;
    return this.buildState(row, priceOverride, now, cashbox);
  }

  /**
   * Tahlil darvozasi (Claude chaqiruvidan OLDIN). Ruxsat bo'lsa kunlik
   * hisoblagich ATOMIK +1 (limitdan oshmaydi). Pul yechilmaydi.
   */
  async gate(
    req: AiWalletGateRequest,
    now: Date = new Date(),
  ): Promise<AiWalletGateResponse> {
    const marketId = assertMarketId(req?.market_id);
    const day = tashkentDay(now);
    const row = await this.loadStateRow(marketId, day);
    const cashbox =
      this.effectiveOf(row, now) === 'cashbox'
        ? await this.cashboxInfo(marketId)
        : undefined;
    const state = this.buildState(row, req?.price_override, now, cashbox);
    if (state.deny_reason) {
      return {
        ok: false,
        reason: state.deny_reason,
        state,
        ...(state.deny_reason === 'daily_limit'
          ? { reset_at: nextTashkentMidnight(now) }
          : {}),
      };
    }
    const bumped = rowsOf<{ parses: number; orders: number }>(
      await this.ds.query(PARSE_INCREMENT_SQL, [
        marketId,
        day,
        row.parse_daily_limit,
        this.parseBase,
        this.parsePerOrder,
      ]),
    )[0];
    if (!bumped) {
      // Parallel tahlillar limitni shu orada to'ldirdi.
      return {
        ok: false,
        reason: 'daily_limit',
        state: {
          ...state,
          parses_today: state.parse_limit_today,
          can_parse: false,
          deny_reason: 'daily_limit',
        },
        reset_at: nextTashkentMidnight(now),
      };
    }
    return {
      ok: true,
      state: { ...state, parses_today: Math.trunc(num(bumped.parses)) },
    };
  }

  // ─── Yaratish: band qilish va yakunlash ───

  /**
   * Yaratishdan OLDIN. Takroriy kalit — avvalgi yozuv (`replay`). `refunded`
   * yozuv (avvalgi urinish aniq yaratilmagan) — qayta yechiladi.
   */
  async reserve(
    req: AiWalletReserveRequest,
    now: Date = new Date(),
  ): Promise<AiWalletReserveResponse> {
    const marketId = assertMarketId(req?.market_id);
    const key = typeof req?.key === 'string' ? req.key.trim() : '';
    if (!KEY_RE.test(key) || key.split(':')[1] !== marketId) {
      throw new BadRequestException("Yechim kaliti noto'g'ri");
    }
    try {
      return await this.ds.transaction((manager) =>
        this.reserveInTx(manager, key, marketId, req, now),
      );
    } catch (error) {
      if (!(error instanceof ReserveRaceError)) throw error;
      const existing = await this.findTx(key);
      if (!existing) throw error;
      return this.replayOf(existing, marketId);
    }
  }

  private async findTx(
    key: string,
    manager?: EntityManager,
    lock = false,
  ): Promise<TxRow | null> {
    const runner = manager ?? this.ds;
    const rows = rowsOf<TxRow>(
      await runner.query(
        `SELECT ${TX_COLUMNS} FROM ai_schema.ai_wallet_tx
          WHERE idempotency_key = $1 ${lock ? 'FOR UPDATE' : ''}`,
        [key],
      ),
    );
    return rows[0] ?? null;
  }

  private async replayOf(
    row: TxRow,
    marketId: string,
  ): Promise<AiWalletReserveResponse> {
    const balance = rowsOf<{ balance_uzs: string }>(
      await this.ds.query(
        `SELECT balance_uzs FROM ai_schema.ai_wallets WHERE market_id = $1`,
        [marketId],
      ),
    )[0];
    return {
      ok: true,
      replay: true,
      status: row.status,
      billing_mode: row.billing_mode ?? 'legacy',
      amount_uzs: num(row.amount_uzs),
      balance_uzs: num(balance?.balance_uzs),
    };
  }

  private async reserveInTx(
    manager: EntityManager,
    key: string,
    marketId: string,
    req: AiWalletReserveRequest,
    now: Date,
  ): Promise<AiWalletReserveResponse> {
    const existing = await this.findTx(key, manager, true);
    if (existing && existing.status !== 'refunded') {
      return {
        ok: true,
        replay: true,
        status: existing.status,
        billing_mode: existing.billing_mode ?? 'legacy',
        amount_uzs: num(existing.amount_uzs),
        balance_uzs: num(
          (await this.loadStateRow(marketId, tashkentDay(now), manager))
            .balance_uzs,
        ),
      };
    }
    const row = await this.loadStateRow(marketId, tashkentDay(now), manager);
    const state = this.buildState(row, req.price_override, now);
    const price = state.price_uzs;
    let billing: AiWalletBillingMode;
    let amount = 0;
    let delta = 0;
    let balanceAfter: number | null = null;
    switch (state.effective_mode) {
      case 'off':
        return {
          ok: false,
          reason: 'market_disabled',
          balance_uzs: state.balance_uzs,
          price_uzs: price,
        };
      case 'legacy':
        billing = 'legacy';
        break;
      case 'cashbox':
        billing = 'cashbox';
        amount = price;
        break;
      case 'prepaid': {
        billing = 'prepaid';
        if (price > 0) {
          const updated = rowsOf<{ balance_uzs: string }>(
            await manager.query(
              `UPDATE ai_schema.ai_wallets
                  SET balance_uzs = balance_uzs - $2::numeric,
                      updated_at = now()
                WHERE market_id = $1::bigint AND mode = 'prepaid'
                  AND balance_uzs >= $2::numeric
              RETURNING balance_uzs`,
              [marketId, price],
            ),
          )[0];
          if (!updated) {
            return {
              ok: false,
              reason: 'no_balance',
              balance_uzs: state.balance_uzs,
              price_uzs: price,
            };
          }
          amount = price;
          delta = -price;
          balanceAfter = num(updated.balance_uzs);
        } else {
          balanceAfter = state.balance_uzs;
        }
        break;
      }
      default:
        return {
          ok: false,
          reason: 'market_disabled',
          balance_uzs: state.balance_uzs,
          price_uzs: price,
        };
    }
    const draftId =
      typeof req.draft_id === 'string' &&
      /^[0-9a-f-]{36}$/i.test(req.draft_id.trim())
        ? req.draft_id.trim().toLowerCase()
        : null;
    if (existing) {
      // Avvalgi urinish qaytarilgan — xuddi shu qator qayta band qilinadi.
      await manager.query(
        `UPDATE ai_schema.ai_wallet_tx
            SET status = 'reserved', billing_mode = $2, amount_uzs = $3,
                balance_delta_uzs = $4, balance_after_uzs = $5,
                order_id = NULL, actor_id = $6, updated_at = now()
          WHERE id = $1::bigint`,
        [
          existing.id,
          billing,
          amount,
          delta,
          balanceAfter,
          optionalId(req.actor_id),
        ],
      );
    } else {
      const inserted = rowsOf<{ id: string }>(
        await manager.query(
          `INSERT INTO ai_schema.ai_wallet_tx
             (market_id, kind, status, billing_mode, amount_uzs,
              balance_delta_uzs, balance_after_uzs, idempotency_key,
              draft_id, actor_id, note)
           VALUES ($1::bigint, 'charge', 'reserved', $2, $3, $4, $5, $6,
                   $7::uuid, $8::bigint, 'AI buyurtma')
           ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
           DO NOTHING
           RETURNING id::text`,
          [
            marketId,
            billing,
            amount,
            delta,
            balanceAfter,
            key,
            draftId,
            optionalId(req.actor_id),
          ],
        ),
      );
      // Ayni kalit bilan parallel so'rov ulgurdi — balans o'zgarishi bekor.
      if (!inserted[0]) throw new ReserveRaceError('reserve race');
    }
    return {
      ok: true,
      replay: false,
      status: 'reserved',
      billing_mode: billing,
      amount_uzs: amount,
      balance_uzs: balanceAfter ?? state.balance_uzs,
    };
  }

  /**
   * Yaratishdan KEYIN: `capture` — buyurtma yaratildi (kunlik `orders` +1);
   * `refund` — aniq yaratilmadi (oldindan to'lovda pul qaytadi). Faqat
   * `reserved` qator o'zgaradi — takroriy chaqiruv xavfsiz.
   */
  async finalize(
    req: AiWalletFinalizeRequest,
    now: Date = new Date(),
  ): Promise<AiWalletFinalizeResponse> {
    const key = typeof req?.key === 'string' ? req.key.trim() : '';
    if (!KEY_RE.test(key)) {
      throw new BadRequestException("Yechim kaliti noto'g'ri");
    }
    if (req.outcome === 'capture') {
      const orderId = optionalId(req.order_id);
      const updated = rowsOf<{
        market_id: string;
        billing_mode: string | null;
        amount_uzs: string | number;
      }>(
        await this.ds.query(
          `UPDATE ai_schema.ai_wallet_tx
              SET status = 'captured',
                  order_id = COALESCE($2::bigint, order_id),
                  updated_at = now()
            WHERE idempotency_key = $1 AND status = 'reserved'
          RETURNING market_id::text, billing_mode, amount_uzs`,
          [key, orderId],
        ),
      )[0];
      if (updated) {
        if (updated.billing_mode === 'prepaid' && num(updated.amount_uzs) > 0) {
          void this.balanceAlert(updated.market_id, num(updated.amount_uzs));
        }
        await this.ds
          .query(ORDER_INCREMENT_SQL, [updated.market_id, tashkentDay(now)])
          .catch((error: unknown) =>
            this.logger.warn(
              `ai_wallet_daily orders +1 yozilmadi: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        return { ok: true, status: 'captured' };
      }
      const row = await this.findTx(key);
      return { ok: row?.status === 'captured', status: row?.status ?? null };
    }
    if (req.outcome === 'refund') {
      return this.ds.transaction(async (manager) => {
        const updated = rowsOf<{
          market_id: string;
          balance_delta_uzs: string;
        }>(
          await manager.query(
            `UPDATE ai_schema.ai_wallet_tx
                SET status = 'refunded', updated_at = now()
              WHERE idempotency_key = $1 AND status = 'reserved'
            RETURNING market_id::text, balance_delta_uzs`,
            [key],
          ),
        )[0];
        if (!updated) {
          const row = await this.findTx(key, manager);
          return {
            ok: row?.status === 'refunded',
            status: row?.status ?? null,
          };
        }
        const back = -num(updated.balance_delta_uzs);
        if (back > 0) {
          await manager.query(
            `UPDATE ai_schema.ai_wallets
                SET balance_uzs = balance_uzs + $2::numeric, updated_at = now()
              WHERE market_id = $1::bigint`,
            [updated.market_id, back],
          );
        }
        return { ok: true, status: 'refunded' as const };
      });
    }
    throw new BadRequestException("outcome noto'g'ri");
  }

  /**
   * Oldindan to'lov: yechimdan keyin balans kam qoldimi / tugadimi — har
   * holat uchun BIR marta (belgi atomik qo'yiladi; to'ldirish va rejim
   * o'zgarishi belgilarni tozalaydi). Xato faqat WARN.
   */
  async balanceAlert(marketId: string, price: number): Promise<void> {
    try {
      const empty = rowsOf<{ balance_uzs: string }>(
        await this.ds.query(
          `UPDATE ai_schema.ai_wallets
              SET empty_notified_at = now()
            WHERE market_id = $1::bigint AND mode = 'prepaid'
              AND balance_uzs < $2::numeric AND empty_notified_at IS NULL
          RETURNING balance_uzs`,
          [marketId, price],
        ),
      )[0];
      if (empty) {
        await this.notifier?.market(marketId, {
          kind: 'empty',
          balance: num(empty.balance_uzs),
          price,
        });
        return;
      }
      const low = rowsOf<{ balance_uzs: string }>(
        await this.ds.query(
          `UPDATE ai_schema.ai_wallets
              SET low_balance_notified_at = now()
            WHERE market_id = $1::bigint AND mode = 'prepaid'
              AND balance_uzs >= $2::numeric
              AND balance_uzs < $2::numeric * $3::int
              AND low_balance_notified_at IS NULL
          RETURNING balance_uzs`,
          [marketId, price, this.lowBalanceOrders],
        ),
      )[0];
      if (low) {
        await this.notifier?.market(marketId, {
          kind: 'low_balance',
          balance: num(low.balance_uzs),
          price,
        });
      }
    } catch (error) {
      this.logger.warn(
        `ai_wallet: market ${marketId} kam balans tekshiruvi ishlamadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Superadmin kunlik ro'yxati: kam / tugagan balansli oldindan to'lov
   * marketlari (belgilari qo'yilganlar). Kuniga BIR marta — replikalar
   * orasida `last_digest_day` bilan da'vo qilinadi. `true` — yuborildi.
   */
  async lowBalanceDigest(now: Date = new Date()): Promise<boolean> {
    const today = tashkentDay(now);
    const claimed = rowsOf<{ id: number }>(
      await this.ds.query(
        `UPDATE ai_schema.ai_billing_settings
            SET last_digest_day = $1::date
          WHERE id = 1
            AND (last_digest_day IS NULL OR last_digest_day < $1::date)
        RETURNING id`,
        [today],
      ),
    )[0];
    if (!claimed) return false;
    const rows = rowsOf<{
      market_id: string;
      balance_uzs: string;
      empty: boolean;
    }>(
      await this.ds.query(
        `SELECT market_id::text, balance_uzs,
                (empty_notified_at IS NOT NULL) AS empty
           FROM ai_schema.ai_wallets
          WHERE mode = 'prepaid'
            AND (low_balance_notified_at IS NOT NULL
                 OR empty_notified_at IS NOT NULL)
          ORDER BY balance_uzs, market_id`,
      ),
    );
    await this.notifier?.superadminDigest(
      rows.map((r) => ({
        market_id: r.market_id,
        balance_uzs: num(r.balance_uzs),
        empty: r.empty === true,
      })),
    );
    return true;
  }

  // ─── Superadmin ───

  private async lockWallet(
    manager: EntityManager,
    marketId: string,
  ): Promise<{ mode: AiWalletMode; balance_uzs: number }> {
    await manager.query(
      `INSERT INTO ai_schema.ai_wallets (market_id) VALUES ($1::bigint)
       ON CONFLICT (market_id) DO NOTHING`,
      [marketId],
    );
    const row = rowsOf<{ mode: string; balance_uzs: string }>(
      await manager.query(
        `SELECT mode, balance_uzs FROM ai_schema.ai_wallets
          WHERE market_id = $1::bigint FOR UPDATE`,
        [marketId],
      ),
    )[0];
    return {
      mode: isMode(row?.mode) ? row.mode : 'off',
      balance_uzs: num(row?.balance_uzs),
    };
  }

  /**
   * Rejim: `off` | `prepaid` | `cashbox`. Oldindan to'lov → kassa: qolgan
   * balans market kassasiga o'tadi (ega qarori) — `transfer_out` qatori
   * `pending` holatida yoziladi, balans 0; kassaga o'tkazish (finance) —
   * keyingi PR'dagi ishlovchi. Boshqa o'tishlarda balans o'zgarmaydi.
   */
  async setMode(input: {
    market_id: unknown;
    mode: unknown;
    actor_id: unknown;
    note?: unknown;
    /** Bildirishnomadagi narx uchun (gateway market yozuvidan). */
    price_override?: unknown;
  }): Promise<{
    mode: AiWalletMode;
    previous_mode: AiWalletMode;
    transferred_uzs: number;
  }> {
    const marketId = assertMarketId(input?.market_id);
    if (!isAiWalletSettableMode(input?.mode)) {
      throw new BadRequestException(
        "Rejim noto'g'ri: off, prepaid yoki cashbox",
      );
    }
    const mode = input.mode;
    const actor = optionalId(input?.actor_id);
    const note = cleanNote(input?.note);
    const result = await this.ds.transaction(async (manager) => {
      const wallet = await this.lockWallet(manager, marketId);
      if (wallet.mode === mode) {
        return { mode, previous_mode: wallet.mode, transferred_uzs: 0 };
      }
      let transferred = 0;
      if (
        wallet.mode === 'prepaid' &&
        mode === 'cashbox' &&
        wallet.balance_uzs > 0
      ) {
        transferred = wallet.balance_uzs;
        await manager.query(
          `INSERT INTO ai_schema.ai_wallet_tx
             (market_id, kind, status, amount_uzs, balance_delta_uzs,
              balance_after_uzs, actor_id, note)
           VALUES ($1::bigint, 'transfer_out', 'pending', $2, $3, 0,
                   $4::bigint, $5)`,
          [
            marketId,
            transferred,
            -transferred,
            actor,
            note ?? "Rejim kassaga o'zgardi — qoldiq market kassasiga",
          ],
        );
      }
      await manager.query(
        `UPDATE ai_schema.ai_wallets
            SET mode = $2,
                balance_uzs = balance_uzs - $3::numeric,
                mode_changed_at = now(), mode_changed_by = $4::bigint,
                low_balance_notified_at = NULL, empty_notified_at = NULL,
                updated_at = now()
          WHERE market_id = $1::bigint`,
        [marketId, mode, transferred, actor],
      );
      return { mode, previous_mode: wallet.mode, transferred_uzs: transferred };
    });
    if (result.previous_mode !== result.mode) {
      void this.notifier?.market(marketId, {
        kind: 'mode',
        mode,
        price: this.priceFor(input?.price_override ?? null),
      });
    }
    return result;
  }

  /**
   * Oldindan to'lovni kiritish (market pul to'lagan). Kalit berilsa takror
   * ikkinchi marta qo'shmaydi. Kassa rejimida rad — u yerda balans
   * ishlatilmaydi.
   */
  async topup(input: {
    market_id: unknown;
    amount_uzs: unknown;
    actor_id: unknown;
    note?: unknown;
    idempotency_key?: unknown;
    /** Bildirishnomadagi «≈ N ta buyurtma» uchun (gateway market yozuvidan). */
    price_override?: unknown;
  }): Promise<{ replay: boolean; balance_uzs: number; tx: AiWalletTxView }> {
    const marketId = assertMarketId(input?.market_id);
    const amount = assertAmount(input?.amount_uzs);
    const note = cleanNote(input?.note);
    const rawKey =
      typeof input?.idempotency_key === 'string'
        ? input.idempotency_key.trim()
        : '';
    if (rawKey && !TOPUP_KEY_RE.test(rawKey)) {
      throw new BadRequestException("Idempotency-Key noto'g'ri");
    }
    const key = rawKey ? `topup:${marketId}:${rawKey}` : null;
    const result = await this.ds.transaction(async (manager) => {
      if (key) {
        const existing = await this.findTx(key, manager, true);
        if (existing) {
          const wallet = await this.lockWallet(manager, marketId);
          return {
            replay: true,
            balance_uzs: wallet.balance_uzs,
            tx: toTxView(existing),
          };
        }
      }
      const wallet = await this.lockWallet(manager, marketId);
      if (wallet.mode === 'cashbox') {
        throw new BadRequestException(
          "Market «kassadan yechish» rejimida — oldindan to'lov balansi ishlatilmaydi",
        );
      }
      const balance = money2(wallet.balance_uzs + amount);
      await manager.query(
        `UPDATE ai_schema.ai_wallets
            SET balance_uzs = $2::numeric,
                low_balance_notified_at = NULL, empty_notified_at = NULL,
                updated_at = now()
          WHERE market_id = $1::bigint`,
        [marketId, balance],
      );
      const tx = rowsOf<TxRow>(
        await manager.query(
          `INSERT INTO ai_schema.ai_wallet_tx
             (market_id, kind, status, amount_uzs, balance_delta_uzs,
              balance_after_uzs, idempotency_key, actor_id, note)
           VALUES ($1::bigint, 'topup', 'done', $2, $2, $3, $4, $5::bigint, $6)
           RETURNING ${TX_COLUMNS}`,
          [marketId, amount, balance, key, optionalId(input?.actor_id), note],
        ),
      )[0];
      return { replay: false, balance_uzs: balance, tx: toTxView(tx) };
    });
    if (!result.replay) {
      void this.notifier?.market(marketId, {
        kind: 'topup',
        amount,
        balance: result.balance_uzs,
        price: this.priceFor(input?.price_override ?? null),
      });
    }
    return result;
  }

  /**
   * Qo'lda tuzatish (±, izoh majburiy) yoki bonus (+). Balans manfiyga
   * tushmaydi (400).
   */
  async adjust(input: {
    market_id: unknown;
    delta_uzs: unknown;
    kind?: unknown;
    actor_id: unknown;
    note?: unknown;
  }): Promise<{ balance_uzs: number; tx: AiWalletTxView }> {
    const marketId = assertMarketId(input?.market_id);
    const kind: 'adjust' | 'bonus' =
      input?.kind === 'bonus' ? 'bonus' : 'adjust';
    const rawDelta = Number(input?.delta_uzs);
    if (!Number.isFinite(rawDelta) || rawDelta === 0) {
      throw new BadRequestException('Summa 0 bo‘lmasin');
    }
    if (kind === 'bonus' && rawDelta < 0) {
      throw new BadRequestException('Bonus faqat musbat bo‘ladi');
    }
    const amount = assertAmount(Math.abs(rawDelta));
    const delta = rawDelta < 0 ? -amount : amount;
    const note = cleanNote(input?.note, true);
    return this.ds.transaction(async (manager) => {
      const wallet = await this.lockWallet(manager, marketId);
      const balance = money2(wallet.balance_uzs + delta);
      if (balance < 0) {
        throw new BadRequestException(
          `Balans manfiy bo‘lib qoladi (hozir ${wallet.balance_uzs} so‘m)`,
        );
      }
      await manager.query(
        `UPDATE ai_schema.ai_wallets
            SET balance_uzs = $2::numeric, updated_at = now()
          WHERE market_id = $1::bigint`,
        [marketId, balance],
      );
      const tx = rowsOf<TxRow>(
        await manager.query(
          `INSERT INTO ai_schema.ai_wallet_tx
             (market_id, kind, status, amount_uzs, balance_delta_uzs,
              balance_after_uzs, actor_id, note)
           VALUES ($1::bigint, $2, 'done', $3, $4, $5, $6::bigint, $7)
           RETURNING ${TX_COLUMNS}`,
          [
            marketId,
            kind,
            amount,
            delta,
            balance,
            optionalId(input?.actor_id),
            note,
          ],
        ),
      )[0];
      return { balance_uzs: balance, tx: toTxView(tx) };
    });
  }

  /** Market bo'yicha chegaralar (null — env sukuti). */
  async setLimits(input: {
    market_id: unknown;
    debt_limit_uzs?: unknown;
    parse_daily_limit?: unknown;
  }): Promise<{
    debt_limit_uzs: number | null;
    parse_daily_limit: number | null;
  }> {
    const marketId = assertMarketId(input?.market_id);
    const sets: string[] = [];
    const params: unknown[] = [marketId];
    if (input && 'debt_limit_uzs' in input) {
      const raw = input.debt_limit_uzs;
      let value: number | null = null;
      if (raw !== null && raw !== undefined && raw !== '') {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > AI_WALLET_AMOUNT_MAX_UZS) {
          throw new BadRequestException("Qarz chegarasi noto'g'ri");
        }
        value = money2(n);
      }
      params.push(value);
      sets.push(`debt_limit_uzs = $${params.length}::numeric`);
    }
    if (input && 'parse_daily_limit' in input) {
      const raw = input.parse_daily_limit;
      let value: number | null = null;
      if (raw !== null && raw !== undefined && raw !== '') {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > AI_PARSE_DAILY_LIMIT_MAX) {
          throw new BadRequestException("Kunlik tahlil limiti noto'g'ri");
        }
        value = n;
      }
      params.push(value);
      sets.push(`parse_daily_limit = $${params.length}::int`);
    }
    if (!sets.length) {
      throw new BadRequestException("O'zgartiriladigan maydon yo'q");
    }
    await this.ds.query(
      `INSERT INTO ai_schema.ai_wallets (market_id) VALUES ($1::bigint)
       ON CONFLICT (market_id) DO NOTHING`,
      [marketId],
    );
    const row = rowsOf<{
      debt_limit_uzs: string | null;
      parse_daily_limit: number | null;
    }>(
      await this.ds.query(
        `UPDATE ai_schema.ai_wallets SET ${sets.join(', ')}, updated_at = now()
          WHERE market_id = $1::bigint
        RETURNING debt_limit_uzs, parse_daily_limit`,
        params,
      ),
    )[0];
    return {
      debt_limit_uzs:
        row?.debt_limit_uzs === null || row?.debt_limit_uzs === undefined
          ? null
          : num(row.debt_limit_uzs),
      parse_daily_limit: row?.parse_daily_limit ?? null,
    };
  }

  /** Hamyonlar ro'yxati (qatori bor marketlar; qolganlari `off`). */
  async list(now: Date = new Date()): Promise<AiWalletListItem[]> {
    const rows = rowsOf<{
      market_id: string;
      mode: string;
      balance_uzs: string;
      debt_limit_uzs: string | null;
      parse_daily_limit: number | null;
      updated_at: Date | string | null;
      legacy_cutoff_at: Date | string | null;
      orders_30d: number | string | null;
      charged_30d: number | string | null;
      last_topup_at: Date | string | null;
    }>(
      await this.ds.query(
        `SELECT w.market_id::text, w.mode, w.balance_uzs, w.debt_limit_uzs,
                w.parse_daily_limit, w.updated_at, s.legacy_cutoff_at,
                t.orders_30d, t.charged_30d, t.last_topup_at
           FROM ai_schema.ai_wallets w
           LEFT JOIN ai_schema.ai_billing_settings s ON s.id = 1
           LEFT JOIN LATERAL (
             SELECT COUNT(*) FILTER (
                      WHERE x.kind = 'charge' AND x.status = 'captured'
                        AND x.created_at >= now() - interval '30 days')::int
                      AS orders_30d,
                    COALESCE(SUM(x.amount_uzs) FILTER (
                      WHERE x.kind = 'charge' AND x.status = 'captured'
                        AND x.created_at >= now() - interval '30 days'), 0)::float8
                      AS charged_30d,
                    MAX(x.created_at) FILTER (WHERE x.kind = 'topup')
                      AS last_topup_at
               FROM ai_schema.ai_wallet_tx x
              WHERE x.market_id = w.market_id
           ) t ON true
          ORDER BY w.updated_at DESC, w.market_id`,
      ),
    );
    return rows.map((row) => {
      const mode: AiWalletMode = isMode(row.mode) ? row.mode : 'off';
      return {
        market_id: row.market_id,
        mode,
        effective_mode: this.effectiveMode(
          mode,
          iso(row.legacy_cutoff_at),
          now,
        ),
        balance_uzs: num(row.balance_uzs),
        debt_limit_uzs:
          row.debt_limit_uzs === null ? null : num(row.debt_limit_uzs),
        parse_daily_limit: row.parse_daily_limit ?? null,
        orders_30d: Math.trunc(num(row.orders_30d)),
        charged_30d_uzs: num(row.charged_30d),
        last_topup_at: iso(row.last_topup_at),
        updated_at: iso(row.updated_at),
      };
    });
  }

  /** Jurnal (yangisi birinchi). `before_id` — keyingi sahifa. */
  async history(input: {
    market_id: unknown;
    limit?: unknown;
    before_id?: unknown;
  }): Promise<{ items: AiWalletTxView[]; next_before_id: string | null }> {
    const marketId = assertMarketId(input?.market_id);
    const rawLimit = Number(input?.limit);
    const limit =
      Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, HISTORY_LIMIT_MAX)
        : HISTORY_LIMIT_DEFAULT;
    const before = optionalId(input?.before_id);
    const rows = rowsOf<TxRow>(
      await this.ds.query(
        `SELECT ${TX_COLUMNS} FROM ai_schema.ai_wallet_tx
          WHERE market_id = $1::bigint
            AND ($2::bigint IS NULL OR id < $2::bigint)
          ORDER BY id DESC
          LIMIT $3`,
        [marketId, before, limit + 1],
      ),
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map(toTxView),
      next_before_id:
        rows.length > limit ? String(page[page.length - 1].id) : null,
    };
  }

  async getSettings(): Promise<AiBillingSettings> {
    const row = rowsOf<{ legacy_cutoff_at: Date | string | null }>(
      await this.ds.query(
        `SELECT legacy_cutoff_at FROM ai_schema.ai_billing_settings WHERE id = 1`,
      ),
    )[0];
    return {
      legacy_cutoff_at: iso(row?.legacy_cutoff_at),
      default_price_uzs: this.globalPriceUzs,
      default_debt_limit_uzs: this.debtLimitDefault,
      parse_daily_base: this.parseBase,
      parse_daily_per_order: this.parsePerOrder,
      low_balance_orders: this.lowBalanceOrders,
    };
  }

  /** Legacy bepul davr tugash sanasi (null — sana yo'q). */
  async updateSettings(input: {
    legacy_cutoff_at?: unknown;
    actor_id: unknown;
  }): Promise<AiBillingSettings> {
    if (!input || !('legacy_cutoff_at' in input)) {
      throw new BadRequestException("O'zgartiriladigan maydon yo'q");
    }
    let cutoff: string | null = null;
    const raw = input.legacy_cutoff_at;
    if (raw !== null && raw !== undefined && raw !== '') {
      const d = typeof raw === 'string' ? new Date(raw) : null;
      if (!d || Number.isNaN(d.getTime())) {
        throw new BadRequestException(
          "legacy_cutoff_at ISO sana bo'lsin (masalan 2027-01-01T00:00:00+05:00)",
        );
      }
      cutoff = d.toISOString();
    }
    const before = await this.getSettings();
    await this.ds.query(
      `INSERT INTO ai_schema.ai_billing_settings (id, legacy_cutoff_at, updated_by, updated_at)
       VALUES (1, $1::timestamptz, $2::bigint, now())
       ON CONFLICT (id) DO UPDATE
          SET legacy_cutoff_at = EXCLUDED.legacy_cutoff_at,
              updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [cutoff, optionalId(input.actor_id)],
    );
    if (cutoff && cutoff !== before.legacy_cutoff_at) {
      void this.notifyLegacyMarkets(cutoff);
    }
    return this.getSettings();
  }

  /** Yangi legacy sana — har legacy marketga bir xabar (ketma-ket). */
  private async notifyLegacyMarkets(cutoff: string): Promise<void> {
    if (!this.notifier) return;
    try {
      const rows = rowsOf<{ market_id: string }>(
        await this.ds.query(
          `SELECT market_id::text FROM ai_schema.ai_wallets
            WHERE mode = 'legacy' ORDER BY market_id`,
        ),
      );
      for (const row of rows) {
        await this.notifier.market(row.market_id, {
          kind: 'legacy_cutoff',
          cutoff,
        });
      }
    } catch (error) {
      this.logger.warn(
        `ai_wallet: legacy xabarlari yuborilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ─── Tiklovchi uchun ───

  /** Shundan eski `reserved` yechimlar (bozor bo'yicha guruhlash chaqiruvchida). */
  async staleReserved(
    olderThanMs: number,
    limit: number,
  ): Promise<Array<{ key: string; market_id: string; created_at: string }>> {
    const rows = rowsOf<{
      idempotency_key: string;
      market_id: string;
      created_at: Date | string;
    }>(
      await this.ds.query(
        `SELECT idempotency_key, market_id::text, created_at
           FROM ai_schema.ai_wallet_tx
          WHERE status = 'reserved' AND idempotency_key IS NOT NULL
            AND created_at < now() - ($1::int * interval '1 millisecond')
          ORDER BY created_at
          LIMIT $2`,
        [Math.trunc(olderThanMs), limit],
      ),
    );
    return rows.map((row) => ({
      key: row.idempotency_key,
      market_id: row.market_id,
      created_at: iso(row.created_at) ?? '',
    }));
  }
}
