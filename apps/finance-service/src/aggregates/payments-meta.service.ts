import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import { Cashbox_type, rmqSend } from '@app/common';
import { Cashbox } from '../entities/cashbox.entity';
import { money } from './finance-day.util';

const DEFAULT_TOP = 3;
const MAX_TOP = 10;
const MAX_HQ_COURIER_IDS = 5000;
const BIGINT_RE = /^\d{1,19}$/;

const quote = (tablePath: string) =>
  tablePath
    .split('.')
    .map((part) => `"${part}"`)
    .join('.');

/**
 * uzWcMR1C — /payments KPI meta sanoqlari (moliya spec §7, maket
 * `*-payments-overview`): «6 ta marketga» + top-market taqsimoti (segbar) va
 * «2 ta HQ kuryeri». 10 000 lik ro'yxat so'ramasdan — faqat SQL COUNT/SUM va
 * eng katta N ta qator.
 *
 * Qoidalar mavjud kartalar bilan AYNI:
 *   • market — «Berilishi kerak» = barcha faol market kassalarining IMZOLI
 *     yig'indisi (2026-12-15, Dilshod: «minus bo'lsa ham ayrilsin»; avval
 *     audit M16 bo'yicha faqat musbat edi): `amount` == all-info
 *     `berilishi_kerak` == Moliyaviy balans market qarzi. Taqsimot shu
 *     summaga yig'iladi: top marketlar (faqat musbat kassalar — HQ
 *     to'laydiganlar) + «yana N ta» = qolgan barcha nol bo'lmagan kassalar
 *     (avans / qarzdor marketlar ham shu yerda ayriladi). `markets_count` —
 *     summaga kirgan (nol bo'lmagan) kassalar soni == top + «yana N ta» ==
 *     «Berilishi kerak» oynasidagi «N ta market»;
 *   • HQ kuryeri — `GET /finance/cashbox/hq-couriers` oynasi bilan bir xil
 *     to'plam: HQ filialiga COURIER sifatida biriktirilgan va kuryer kassasi
 *     MUSBAT (id'larni gateway beradi).
 * FAQAT O'QIYDI.
 */
@Injectable()
export class PaymentsMetaService {
  private readonly logger = new Logger(PaymentsMetaService.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional()
    @Inject('IDENTITY')
    private readonly identityClient?: ClientProxy,
  ) {}

  private cashboxesTable(): string {
    return quote(this.dataSource.getMetadata(Cashbox).tablePath);
  }

  private normalizeTop(value: unknown): number {
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0) return DEFAULT_TOP;
    return Math.min(num, MAX_TOP);
  }

  async paymentsMeta(input?: { hq_courier_ids?: unknown; top?: unknown }) {
    const top = this.normalizeTop(input?.top ?? DEFAULT_TOP);
    const rawIds: unknown = input?.hq_courier_ids;
    const hqCourierIds = Array.from(
      new Set(
        (Array.isArray(rawIds) ? (rawIds as unknown[]) : [])
          .map((id) =>
            typeof id === 'string' || typeof id === 'number'
              ? String(id).trim()
              : '',
          )
          .filter((id) => BIGINT_RE.test(id)),
      ),
    ).slice(0, MAX_HQ_COURIER_IDS);
    const cashboxes = this.cashboxesTable();

    type TotalsRow = { cnt: string | number; total: string };
    type TopRow = { cashbox_id: string; user_id: string; balance: string };
    // Imzoli jami (finance `sumCashboxBalanceByType` bilan AYNI filtr) va
    // summaga kirgan — nol bo'lmagan — kassalar soni, bitta so'rovda.
    const marketTotalsQuery: Promise<TotalsRow[]> = this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE "balance" <> 0) AS cnt,
              COALESCE(SUM("balance"), 0) AS total
         FROM ${cashboxes}
        WHERE "cashbox_type"::text = $1 AND "is_deleted" = false`,
      [Cashbox_type.FOR_MARKET],
    );
    const topQuery: Promise<TopRow[]> =
      top > 0
        ? this.dataSource.query(
            `SELECT "id"::text AS cashbox_id, "user_id"::text AS user_id, "balance"
               FROM ${cashboxes}
              WHERE "cashbox_type"::text = $1 AND "is_deleted" = false AND "balance" > 0
              ORDER BY "balance" DESC, "id" ASC
              LIMIT $2`,
            [Cashbox_type.FOR_MARKET, top],
          )
        : Promise.resolve([]);
    const courierQuery: Promise<TotalsRow[]> = hqCourierIds.length
      ? this.dataSource.query(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM("balance"), 0) AS total
             FROM ${cashboxes}
            WHERE "cashbox_type"::text = $1 AND "is_deleted" = false
              AND "balance" > 0 AND "user_id" = ANY($2::bigint[])`,
          [Cashbox_type.FOR_COURIER, hqCourierIds],
        )
      : Promise.resolve([{ cnt: 0, total: '0' }]);
    const [marketTotals, topRows, courierTotals] = await Promise.all([
      marketTotalsQuery,
      topQuery,
      courierQuery,
    ]);

    const names = await this.marketNames(topRows.map((row) => row.user_id));
    const marketsCount = Number(marketTotals?.[0]?.cnt ?? 0);
    const marketsAmount = money(marketTotals?.[0]?.total);
    const topAmount = money(
      topRows.reduce((sum, row) => sum + money(row.balance), 0),
    );
    const othersAmount = money(marketsAmount - topAmount);
    // Ulush — segbar chizig'iga mos: chiziq faqat musbat bo'laklardan iborat
    // (FE manfiy «yana N ta» ni chiziqqa qo'ymaydi, faqat izohda yozadi).
    // «Yana N ta» musbat bo'lsa maxraj == `amount`; aks holda — faqat top.
    const barTotal = topAmount + Math.max(othersAmount, 0);
    const shareOf = (value: number) =>
      barTotal > 0 && value > 0
        ? Math.round((value / barTotal) * 1000) / 10
        : 0;
    const topMarkets = topRows.map((row) => {
      const amount = money(row.balance);
      return {
        market_id: String(row.user_id),
        cashbox_id: String(row.cashbox_id),
        name: names.get(String(row.user_id)) ?? null,
        amount,
        share: shareOf(amount),
      };
    });

    return {
      statusCode: 200,
      message: "To'lovlar KPI meta",
      data: {
        payable: {
          markets_count: marketsCount,
          amount: marketsAmount,
          top_markets: topMarkets,
          // Qolgan barcha nol bo'lmagan kassalar (manfiylari ham): top + others
          // == amount (kartadagi summa), soni ham markets_count ga yig'iladi.
          others: {
            count: Math.max(marketsCount - topMarkets.length, 0),
            amount: othersAmount,
            share: shareOf(othersAmount),
          },
        },
        hq_couriers: {
          count: Number(courierTotals?.[0]?.cnt ?? 0),
          amount: money(courierTotals?.[0]?.total),
        },
      },
    };
  }

  /** Top marketlar nomi — identity'dan BITTA batch; xato bo'lsa null nomlar. */
  private async marketNames(ids: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (!ids.length || !this.identityClient) return names;
    try {
      const response = await rmqSend<{
        data?: Array<{ id?: unknown; name?: unknown }>;
      }>(this.identityClient, { cmd: 'identity.market.find_by_ids' }, { ids });
      for (const user of Array.isArray(response?.data) ? response.data : []) {
        const id =
          typeof user?.id === 'string' || typeof user?.id === 'number'
            ? String(user.id)
            : '';
        const name = typeof user?.name === 'string' ? user.name.trim() : '';
        if (id && name) names.set(id, name);
      }
    } catch (error) {
      this.logger.warn(
        `Top marketlar nomlanmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return names;
  }
}
