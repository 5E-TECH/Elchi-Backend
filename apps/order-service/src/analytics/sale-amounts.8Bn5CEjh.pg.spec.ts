import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Branch } from '../entities/branch.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { Order } from '../entities/order.entity';
import { OrderAnalyticsService } from './order-analytics.service';

/**
 * 8Bn5CEjh — dashboard summalari haqiqiy Postgres'da (ega 2026-12-02):
 *
 *  Market (`getMarketStat` → `amounts`):
 *   • «Pochtaga berilgan» — qabul qilingan (Yangi emas), `paid` emas,
 *     «Marketga topshirildi» (`cancel_stage=market`) emas; `partly_paid`,
 *     bekor-lekin-pochtada, sotilgan-to'lanmagan QOLADI;
 *   • «Sotilgan» — «Sotilgan» kartasidagi buyurtmalar `total_price` yig'indisi;
 *   • «Tasdiqlangan» — shulardan `sold_at` ≤ hozir − 48 soat;
 *   • market operatori javobida `amounts` yo'q.
 *  Filial (`getBranchDashboardStats` → `amounts`): «Sotilgan» kartasi bilan
 *  aynan, tasdiq — 24 soat.
 *
 * Spec o'z VAQTINCHALIK BAZASINI yaratadi va oxirida o'chiradi
 * (ORDER_MARKET_STAT_PG_TEST_URI bo'lmasa skip).
 * Lokal: ORDER_MARKET_STAT_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/postgres
 */
const pgUri = process.env.ORDER_MARKET_STAT_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;

describePg('8Bn5CEjh — dashboard summalari (Postgres)', () => {
  const dbName = `spec_amounts_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  let analytics: OrderAnalyticsService;

  const MARKET = '10';
  const OTHER_MARKET = '11';
  const OPERATOR = '501';
  const BRANCH = '5';

  type Row = {
    market?: string;
    status: string;
    total: number;
    soldHoursAgo?: number;
    holder?: 'HQ' | 'BRANCH' | 'COURIER' | 'MARKET';
    source?: 'HQ' | 'WAREHOUSE';
    marketHandoverAt?: boolean;
    deleted?: boolean;
    branch?: string;
    operator?: string;
  };

  const insert = async (row: Row) => {
    const now = Date.now();
    await db.query(
      `INSERT INTO order_schema.orders
         (market_id, customer_id, status, total_price, sold_at, holder_type,
          fulfillment_source, market_handover_at, is_deleted, branch_id,
          operator_id)
       VALUES ($1, 2, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        row.market ?? MARKET,
        row.status,
        row.total,
        row.soldHoursAgo == null ? null : String(now - row.soldHoursAgo * HOUR),
        row.holder ?? 'HQ',
        row.source ?? 'HQ',
        row.marketHandoverAt ? new Date(now - HOUR) : null,
        row.deleted ?? false,
        row.branch ?? null,
        row.operator ?? null,
      ],
    );
  };

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri as string);
    url.pathname = `/${dbName}`;
    const bootstrap = new DataSource({ type: 'postgres', url: url.toString() });
    await bootstrap.initialize();
    for (const schema of ['order_schema', 'branch_schema']) {
      await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    }
    await bootstrap.destroy();
    db = new DataSource({
      type: 'postgres',
      url: url.toString(),
      schema: 'order_schema',
      entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
      synchronize: true,
    });
    await db.initialize();
    analytics = new OrderAnalyticsService(
      db.getRepository(Order),
      db.getRepository(OrderTracking),
      db.getRepository(OrderCustodyEvent),
      {} as never,
      {} as never,
      {} as never,
      {
        getMarketsByIds: jest.fn().mockResolvedValue([]),
        getCouriersByIds: jest.fn().mockResolvedValue([]),
      } as never,
    );

    const rows: Row[] = [
      // Pochta hali qabul qilmagan — hech qaysi summaga kirmaydi.
      { status: 'new', total: 100 },
      { status: 'created', total: 150 },
      // Pochtada, yo'lda.
      { status: 'received', total: 200 },
      { status: 'on the road', total: 300 },
      // Sotuv ortga qaytarilgan (sold_at o'chgan) — faqat «Pochtaga berilgan».
      { status: 'waiting', total: 70 },
      // Sotilgan, to'lanmagan: 1 soat oldin (tasdiqlanmagan), 49 soat (tasdiq).
      { status: 'sold', total: 400, soldHoursAgo: 1 },
      { status: 'sold', total: 500, soldHoursAgo: 49 },
      // 47 soat — hali tasdiqlanmagan (market), lekin 24 soatdan oshgan.
      { status: 'sold', total: 50, soldHoursAgo: 47 },
      // Qisman to'langan — «Pochtaga berilgan» da QOLADI.
      { status: 'partly_paid', total: 600, soldHoursAgo: 50 },
      // To'liq to'langan — «Pochtaga berilgan» dan CHIQADI, sotilganda bor.
      { status: 'paid', total: 700, soldHoursAgo: 72 },
      // Bekor, hali kuryerda — QOLADI.
      { status: 'cancelled', total: 800, holder: 'COURIER' },
      // Bekor, marketga topshirilgan — CHIQADI.
      { status: 'cancelled', total: 900, holder: 'MARKET' },
      { status: 'closed', total: 1100, holder: 'MARKET' },
      {
        status: 'returned_to_market',
        total: 1000,
        holder: 'MARKET',
        marketHandoverAt: true,
      },
      // Ombor buyurtmasi omborga qaytgan (marketga topshirilmagan) —
      // «Marketga topshirildi» tabida yo'q, shuning uchun QOLADI.
      {
        status: 'returned_to_market',
        total: 1200,
        source: 'WAREHOUSE',
      },
      // O'chirilgan va boshqa market — kirmaydi.
      { status: 'sold', total: 9_000, soldHoursAgo: 49, deleted: true },
      { market: OTHER_MARKET, status: 'sold', total: 9_900, soldHoursAgo: 49 },
      // Operator buyurtmasi (market summasida bor).
      { status: 'sold', total: 30, soldHoursAgo: 60, operator: OPERATOR },
      // Filial buyurtmalari (boshqa market) — filial testi uchun.
      {
        market: OTHER_MARKET,
        status: 'sold',
        total: 1_000,
        soldHoursAgo: 2,
        branch: BRANCH,
      },
      {
        market: OTHER_MARKET,
        status: 'sold',
        total: 2_000,
        soldHoursAgo: 25,
        branch: BRANCH,
      },
      {
        market: OTHER_MARKET,
        status: 'paid',
        total: 4_000,
        soldHoursAgo: 30,
        branch: BRANCH,
      },
      {
        market: OTHER_MARKET,
        status: 'on the road',
        total: 8_000,
        branch: BRANCH,
      },
    ];
    for (const row of rows) await insert(row);
  }, 60_000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.destroy();
    }
  });

  it('⭐ market: pochtaga berilgan / sotilgan / 48 soatda tasdiqlangan', async () => {
    const stat = await analytics.getMarketStat(
      MARKET,
      undefined,
      undefined,
      true,
    );
    // 200 + 300 + 70 + 400 + 500 + 50 + 600 + 800 + 1200 + 30
    // (new/created, paid, marketga topshirilgan, o'chirilgan, boshqa market yo'q)
    expect(stat.amounts).toEqual({
      handed_to_post: 4_150,
      sold: 400 + 500 + 50 + 600 + 700 + 30,
      confirmed: 500 + 600 + 700 + 30,
      confirm_hours: 48,
    });
    // «Sotilgan summa» — «Sotilgan» kartasidagi AYNI buyurtmalar.
    expect(stat.soldOrders).toBe(6);
  });

  it('market operatori dashboardida summalar yo`q', async () => {
    const stat = await analytics.getMarketStat(
      MARKET,
      undefined,
      undefined,
      true,
      OPERATOR,
    );
    expect(stat).not.toHaveProperty('amounts');
    expect(stat.soldOrders).toBe(1);
  });

  it('davr tashqarisida (yaratilgan sana) — summalar 0', async () => {
    const stat = await analytics.getMarketStat(
      MARKET,
      '2020-01-01',
      '2020-01-02',
    );
    expect(stat.amounts).toEqual({
      handed_to_post: 0,
      sold: 0,
      confirmed: 0,
      confirm_hours: 48,
    });
  });

  it('⭐ filial: sotilgan va 24 soatda tasdiqlangan («Sotilgan» kartasi bilan aynan)', async () => {
    const stats = await analytics.getBranchDashboardStats({
      branch_ids: [BRANCH],
      courier_ids: [],
      start: null,
      end: null,
      today_start: new Date(Date.now() - 2 * HOUR).toISOString(),
      week_start: new Date(Date.now() - 48 * HOUR).toISOString(),
    });
    expect(stats.orders_card.delivered).toBe(3);
    expect(stats.amounts).toEqual({
      sold: 1_000 + 2_000 + 4_000,
      confirmed: 2_000 + 4_000,
      confirm_hours: 24,
    });
  });

  it('filial davri `sold_at` bo`yicha: oxirgi 3 soat — faqat 2 soat oldingi sotuv', async () => {
    const stats = await analytics.getBranchDashboardStats({
      branch_ids: [BRANCH],
      courier_ids: [],
      start: new Date(Date.now() - 3 * HOUR).toISOString(),
      end: new Date().toISOString(),
      today_start: new Date(Date.now() - 3 * HOUR).toISOString(),
      week_start: new Date(Date.now() - 48 * HOUR).toISOString(),
    });
    expect(stats.orders_card.delivered).toBe(1);
    expect(stats.amounts).toEqual({
      sold: 1_000,
      confirmed: 0,
      confirm_hours: 24,
    });
  });
});
