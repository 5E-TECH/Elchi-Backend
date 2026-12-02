import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Branch } from '../entities/branch.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { Order } from '../entities/order.entity';
import { OrderAnalyticsService } from './order-analytics.service';

/**
 * 8Bn5CEjh — dashboard summalari haqiqiy Postgres'da (ega 2026-12-02,
 * aniqlashtirish bilan):
 *
 *  Market (`getMarketStat` → `amounts`), HAMMA VAQT bo'yicha:
 *   • «Jarayondagi buyurtmalar» — pochta qabul qilgan (Yangi emas), puli
 *     marketga to'liq berilmagan (`paid` emas), «Marketga topshirildi»
 *     (`cancel_stage=market`) emas; NARX, tarif ayirilmaydi;
 *   • «Sotuvdan sof tushum» — sotilganlar: narx − `market_tariff`;
 *   • «Tasdiqlangan summa» — shundan `sold_at` ≤ hozir − 48 soat;
 *   • market operatori javobida `amounts` yo'q.
 *  Filial (`getBranchDashboardStats` → `amounts`): sof tushum = narx −
 *  (`courier_share` ?? `courier_tariff`) − `branch_share`, tasdiq — 24 soat,
 *  panel davriga bog'liq emas.
 *
 * Spec o'z VAQTINCHALIK BAZASINI yaratadi va oxirida o'chiradi
 * (ORDER_MARKET_STAT_PG_TEST_URI bo'lmasa skip).
 * Lokal: ORDER_MARKET_STAT_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/postgres
 */
const pgUri = process.env.ORDER_MARKET_STAT_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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
    /** `market_tariff` (Elchi tarifi). */
    tariff?: number;
    courierShare?: number;
    courierTariff?: number;
    branchShare?: number;
    createdDaysAgo?: number;
  };

  const insert = async (row: Row) => {
    const now = Date.now();
    await db.query(
      `INSERT INTO order_schema.orders
         (market_id, customer_id, status, total_price, sold_at, holder_type,
          fulfillment_source, market_handover_at, is_deleted, branch_id,
          operator_id, market_tariff, courier_share, courier_tariff,
          branch_share, "createdAt")
       VALUES ($1, 2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               $14, $15)`,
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
        row.tariff ?? null,
        row.courierShare ?? null,
        row.courierTariff ?? null,
        row.branchShare ?? null,
        new Date(now - (row.createdDaysAgo ?? 0) * DAY),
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
      // Sotuv ortga qaytarilgan (sold_at o'chgan) — faqat «Jarayondagi».
      { status: 'waiting', total: 70 },
      // Sotilgan, puli marketga berilmagan: 1 soat (tasdiqlanmagan), 49 soat.
      { status: 'sold', total: 400, soldHoursAgo: 1, tariff: 30 },
      { status: 'sold', total: 500, soldHoursAgo: 49, tariff: 30 },
      // 47 soat — hali tasdiqlanmagan.
      { status: 'sold', total: 50, soldHoursAgo: 47, tariff: 20 },
      // Qisman to'langan — «Jarayondagi» da QOLADI.
      { status: 'partly_paid', total: 600, soldHoursAgo: 50, tariff: 40 },
      // Puli marketga to'liq berilgan — «Jarayondagi» dan CHIQADI, sotilganda bor.
      { status: 'paid', total: 700, soldHoursAgo: 72, tariff: 50 },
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
      {
        status: 'sold',
        total: 30,
        soldHoursAgo: 60,
        tariff: 10,
        operator: OPERATOR,
      },
      // 2 yil oldingi sotuv — dashboard davridan (366 kun) TASHQARI, lekin
      // summalar hamma vaqt bo'yicha — KIRADI.
      {
        status: 'sold',
        total: 5_000,
        soldHoursAgo: 800 * 24,
        tariff: 100,
        createdDaysAgo: 800,
      },
      // Filial buyurtmalari (boshqa market) — filial testi uchun.
      {
        market: OTHER_MARKET,
        status: 'sold',
        total: 1_000,
        soldHoursAgo: 2,
        branch: BRANCH,
        courierShare: 100,
        branchShare: 50,
      },
      // Eski qator: `courier_share` yo'q — `courier_tariff` ga tushadi.
      {
        market: OTHER_MARKET,
        status: 'sold',
        total: 2_000,
        soldHoursAgo: 25,
        branch: BRANCH,
        courierTariff: 200,
      },
      {
        market: OTHER_MARKET,
        status: 'paid',
        total: 4_000,
        soldHoursAgo: 30,
        branch: BRANCH,
        courierShare: 300,
        branchShare: 0,
      },
      {
        market: OTHER_MARKET,
        status: 'sold',
        total: 3_000,
        soldHoursAgo: 700 * 24,
        branch: BRANCH,
        courierShare: 0,
        createdDaysAgo: 700,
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

  const MARKET_AMOUNTS = {
    // 200 + 300 + 70 + 400 + 500 + 50 + 600 + 800 + 1200 + 30 + 5000
    // (new/created, paid, marketga topshirilgan, o'chirilgan, boshqa market yo'q)
    in_process: 9_150,
    in_process_count: 11,
    // (400−30) + (500−30) + (50−20) + (600−40) + (700−50) + (30−10) + (5000−100)
    sold_net: 7_000,
    sold_count: 7,
    // 47 va 1 soatlik sotuvlar kirmaydi
    confirmed: 470 + 560 + 650 + 20 + 4_900,
    confirm_hours: 48,
  };
  // (1000−100−50) + (2000−200) + (4000−300−0) + (3000−0)
  const BRANCH_AMOUNTS = {
    sold_net: 9_350,
    sold_count: 4,
    confirmed: 1_800 + 3_700 + 3_000,
    confirm_hours: 24,
  };

  it('⭐ market: jarayondagi / sof tushum / 48 soatda tasdiqlangan — hamma vaqt', async () => {
    const stat = await analytics.getMarketStat(
      MARKET,
      undefined,
      undefined,
      true,
    );
    expect(stat.amounts).toEqual(MARKET_AMOUNTS);
    // «Sotilgan» kartasi — davr (366 kun) bilan: 2 yil oldingisi yo'q.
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

  it('dashboard davri summalarni o`zgartirmaydi (2020 oynasi — kartalar 0, summalar o`sha)', async () => {
    const stat = await analytics.getMarketStat(
      MARKET,
      '2020-01-01',
      '2020-01-02',
    );
    expect(stat.soldOrders).toBe(0);
    expect(stat.amounts).toEqual(MARKET_AMOUNTS);
  });

  it('⭐ filial: sof tushum (narx − filial tarifi) va 24 soatda tasdiqlangan — hamma vaqt', async () => {
    const stats = await analytics.getBranchDashboardStats({
      branch_ids: [BRANCH],
      courier_ids: [],
      start: null,
      end: null,
      today_start: new Date(Date.now() - 2 * HOUR).toISOString(),
      week_start: new Date(Date.now() - 48 * HOUR).toISOString(),
    });
    expect(stats.orders_card.delivered).toBe(4);
    expect(stats.amounts).toEqual(BRANCH_AMOUNTS);
  });

  it('filial panel davri (oxirgi 3 soat) summalarni o`zgartirmaydi', async () => {
    const stats = await analytics.getBranchDashboardStats({
      branch_ids: [BRANCH],
      courier_ids: [],
      start: new Date(Date.now() - 3 * HOUR).toISOString(),
      end: new Date().toISOString(),
      today_start: new Date(Date.now() - 3 * HOUR).toISOString(),
      week_start: new Date(Date.now() - 48 * HOUR).toISOString(),
    });
    expect(stats.orders_card.delivered).toBe(1);
    expect(stats.amounts).toEqual(BRANCH_AMOUNTS);
  });
});
