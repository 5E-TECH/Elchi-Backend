import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { OutboxService, hubDeliveryModeSql } from '@app/common';
import { Order } from '../entities/order.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { intakeVisibleSql } from '../intake/intake-hidden';
import { OrderLookupService } from '../lookup/order-lookup.service';
import {
  NOTIFICATION_DISPATCH_PATTERN,
  NOTIFICATION_OUTBOX_TARGET,
} from '../notification/order-notification.service';
import { cancelReturnBranchId } from './cancel-return';
import { CANCELLED_POST_SETTLED_TRACKING_ACTIONS } from './cancel-unreceived';
import {
  buildCancelDailyDigestPayload,
  type CancelDailyDigestSlot,
  type CancelDigestMarket,
} from './cancel-daily-digest';
import {
  cancelReturnAwaitingSql,
  cancelReturnReceivedAtSql,
  loadBranchNames,
  quoteTablePath,
} from './cancel-return-waiting';

/**
 * Ko'p replika: bir vaqtda faqat BITTA yugurish (`pg_try_advisory_xact_lock`,
 * tranzaksiya tugashi bilan bo'shaydi). Ikkinchi replika kutmaydi.
 */
export const CANCEL_DAILY_DIGEST_LOCK = 'order:cancel_daily_digest';

/** Bekor buyurtmaning keyingi holatlari (bekorligicha qolgan). */
const CANCELLED_FAMILY_SQL = `'cancelled', 'cancelled (sent)', 'closed', 'returned_to_market'`;

export interface CancelDailyDigestResult {
  /** `false` — boshqa replika ayni paytda ishlayapti (hech narsa qilinmadi). */
  locked: boolean;
  /** Xabar yozilgan marketlar. */
  markets: number;
  /** Olib ketishga tayyor deb birinchi marta aytilgan posilkalar. */
  marked: number;
}

type WaitingRow = {
  market_id: unknown;
  holder_type: unknown;
  holder_branch_id: unknown;
  branch_id: unknown;
  waiting: unknown;
  arrived: unknown;
};

const idText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const countOf = (value: unknown): number => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
};

/**
 * Marketga kunlik bekorlar jamlanmasi. Qoidalar va matn —
 * `cancel-daily-digest.ts`; jadval — `CancelDailyDigestScheduler`.
 *
 * ⚠️ TAKROR YUBORILMAYDI: yugurish bitta tranzaksiyada (advisory qulf), xabar
 * OUTBOX'ga yoziladi, `client_request_id` — market + kundan. Qayta ishga
 * tushgan servis yana yugursa ham notification-service ikkinchisini
 * yubormaydi; birinchisida xabar olmagan market esa oladi. Outbox yozuvi
 * yiqilsa — hammasi qaytadi, keyingi tikda qayta urinadi.
 *
 * Holat, custody, pul — TEGILMAYDI: faqat `handover_notified_at` (marketga shu
 * posilka haqida birinchi marta aytilgan payt) bo'sh bo'lsa to'ldiriladi.
 */
@Injectable()
export class CancelDailyDigestService {
  private readonly logger = new Logger(CancelDailyDigestService.name);

  constructor(
    @InjectRepository(Order) private readonly orders: Repository<Order>,
    @InjectRepository(OrderTracking)
    private readonly tracking: Repository<OrderTracking>,
    private readonly outbox: OutboxService,
    @Optional() private readonly lookup?: OrderLookupService,
  ) {}

  async run(
    slot: CancelDailyDigestSlot,
    now: Date = new Date(),
  ): Promise<CancelDailyDigestResult> {
    // HQ id — RPC (keshlangan); tranzaksiyadan OLDIN (qulf ushlab RPC kutilmasin).
    const hqBranchId = await Promise.resolve(this.lookup?.getHqBranchId())
      .then((id) => (id ? String(id) : null))
      .catch(() => null);

    const result = await this.orders.manager.transaction(async (manager) => {
      const [lock] = await manager.query<Array<{ locked?: boolean }>>(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS "locked"',
        [CANCEL_DAILY_DIGEST_LOCK],
      );
      if (!lock?.locked) return { locked: false, markets: 0, marked: 0 };

      const notified: string[] = [];
      for (const market of await this.collect(manager, slot, hqBranchId)) {
        const payload = buildCancelDailyDigestPayload(market, slot);
        if (!payload) continue;
        await this.outbox.enqueue(
          NOTIFICATION_OUTBOX_TARGET,
          NOTIFICATION_DISPATCH_PATTERN,
          payload,
          { manager },
        );
        notified.push(market.market_id);
      }
      return {
        locked: true,
        markets: notified.length,
        marked: await this.markNotified(manager, notified, now),
      };
    });

    if (result.markets) {
      this.logger.log(
        `Kunlik bekorlar jamlanmasi (${slot.day}): ${result.markets} ta marketga`,
      );
    }
    return result;
  }

  /** Marketlar bo'yicha uch son (a, b, c); market id bo'yicha tartibda. */
  private async collect(
    manager: EntityManager,
    slot: CancelDailyDigestSlot,
    hqBranchId: string | null,
  ): Promise<CancelDigestMarket[]> {
    const markets = new Map<string, CancelDigestMarket>();
    const marketOf = (id: string): CancelDigestMarket => {
      const found = markets.get(id) ?? {
        market_id: id,
        cancelled: 0,
        arrived: 0,
        places: [],
      };
      markets.set(id, found);
      return found;
    };

    for (const row of await this.cancelledRows(manager, slot)) {
      const id = idText(row.market_id);
      if (id) marketOf(id).cancelled = countOf(row.cancelled);
    }

    const waiting = (await this.waitingRows(manager, slot)).map((row) => {
      const stage: 'hq' | 'branch' =
        idText(row.holder_type).toUpperCase() === 'HQ' ? 'hq' : 'branch';
      return {
        market_id: idText(row.market_id),
        stage,
        place_id: cancelReturnBranchId(
          {
            holder_type: row.holder_type,
            holder_branch_id: row.holder_branch_id,
            branch_id: row.branch_id,
          },
          stage,
          hqBranchId,
        ),
        waiting: countOf(row.waiting),
        arrived: countOf(row.arrived),
      };
    });
    const names = await loadBranchNames(
      manager,
      waiting.map((row) => row.place_id).filter((id): id is string => !!id),
    );
    for (const row of waiting) {
      if (!row.market_id) continue;
      const market = marketOf(row.market_id);
      market.arrived += row.arrived;
      const name =
        (row.place_id ? names.get(row.place_id) : undefined) ??
        (row.stage === 'hq' ? 'Bosh ofis' : 'Filial');
      const place = market.places.find((item) => item.name === name);
      if (place) place.waiting += row.waiting;
      else market.places.push({ id: row.place_id, name, waiting: row.waiting });
    }
    for (const market of markets.values()) {
      market.places.sort(
        (a, b) => b.waiting - a.waiting || a.name.localeCompare(b.name),
      );
    }
    return [...markets.values()].sort(
      (a, b) => Number(a.market_id) - Number(b.market_id),
    );
  }

  /**
   * (a) Oynada bekor bo'lganlar — `order_tracking` dagi HAQIQIY o'tishdan:
   * allaqachon bekor buyurtmaning keyingi bosqichlari (`cancelled → cancelled
   * (sent)`, bekor pochta qabuli, qabul qilinmay qaytishi) qayta sanalmaydi.
   * Keyin bekorligi qaytarilgan buyurtma ham sanalmaydi (hozirgi holat sharti).
   */
  private async cancelledRows(
    manager: EntityManager,
    slot: CancelDailyDigestSlot,
  ): Promise<Array<{ market_id: unknown; cancelled: unknown }>> {
    const orders = quoteTablePath(this.orders.metadata.tablePath);
    const tracking = quoteTablePath(this.tracking.metadata.tablePath);
    return manager.query(
      `SELECT o.market_id::text AS market_id,
              COUNT(DISTINCT o.id)::int AS cancelled
         FROM ${tracking} t
         JOIN ${orders} o ON o.id = t.order_id
        WHERE t.created_at >= $1 AND t.created_at < $2
          AND t.to_status = 'cancelled'
          AND (t.from_status IS NULL
               OR t.from_status::text NOT IN (${CANCELLED_FAMILY_SQL}))
          AND (t.action IS NULL OR NOT (t.action = ANY($3::text[])))
          AND o.status::text IN (${CANCELLED_FAMILY_SQL})
          AND o.is_deleted = false AND o.deleted_at IS NULL
          AND ${intakeVisibleSql('o')}
          AND ${hubDeliveryModeSql('o')}
        GROUP BY o.market_id`,
      [slot.from, slot.to, [...CANCELLED_POST_SETTLED_TRACKING_ACTIONS]],
    );
  }

  /** (b) va (c) — hozir ofis/filialda turgan bekorlar, joy bo'yicha. */
  private async waitingRows(
    manager: EntityManager,
    slot: CancelDailyDigestSlot,
  ): Promise<WaitingRow[]> {
    const orders = quoteTablePath(this.orders.metadata.tablePath);
    const tracking = quoteTablePath(this.tracking.metadata.tablePath);
    return manager.query(
      `WITH waiting AS (
         SELECT o.market_id, o.holder_type, o.holder_branch_id, o.branch_id,
                ${cancelReturnReceivedAtSql(tracking, 'o')} AS received_at
           FROM ${orders} o
          WHERE ${cancelReturnAwaitingSql('o')}
            AND ${intakeVisibleSql('o')}
            AND ${hubDeliveryModeSql('o')}
       )
       SELECT w.market_id::text AS market_id,
              w.holder_type::text AS holder_type,
              w.holder_branch_id::text AS holder_branch_id,
              w.branch_id::text AS branch_id,
              COUNT(*)::int AS waiting,
              COUNT(*) FILTER (
                WHERE w.received_at >= $1 AND w.received_at < $2
              )::int AS arrived
         FROM waiting w
        GROUP BY 1, 2, 3, 4`,
      [slot.from, slot.to],
    );
  }

  /**
   * Xabar olgan marketlarning kutayotgan posilkalari — `handover_notified_at`
   * (faqat bo'sh bo'lsa). Ayni paytda topshirilayotgan (qulflangan) qator
   * kutilmaydi: belgi ma'lumot uchun, skanerni to'xtatib turmasin.
   */
  private async markNotified(
    manager: EntityManager,
    marketIds: string[],
    now: Date,
  ): Promise<number> {
    if (!marketIds.length) return 0;
    const orders = quoteTablePath(this.orders.metadata.tablePath);
    const raw: unknown = await manager.query(
      `WITH due AS (
         SELECT o.id
           FROM ${orders} o
          WHERE ${cancelReturnAwaitingSql('o')}
            AND ${intakeVisibleSql('o')}
            AND ${hubDeliveryModeSql('o')}
            AND o.market_id = ANY($1::bigint[])
            AND o.handover_notified_at IS NULL
          FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE ${orders} AS u
          SET handover_notified_at = $2
         FROM due
        WHERE u.id = due.id`,
      [marketIds, now],
    );
    // TypeORM (postgres) UPDATE uchun `[rows, rowCount]` qaytaradi.
    return Array.isArray(raw) ? countOf(raw[1]) : 0;
  }
}
