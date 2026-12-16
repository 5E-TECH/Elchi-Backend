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
 *  Market (`getMarketStat` → `amounts`), HAMMA VAQT bo'yicha, marketga
 *  BERILGAN PUL AYRILGAN (ega 2026-12-10):
 *   • «Jarayondagi buyurtmalar» — pochta qabul qilgan (Yangi emas), puli
 *     marketga to'liq berilmagan (`paid` emas), «Marketga topshirildi»
 *     (`cancel_stage=market`) emas; ikki qiymat: narx (`in_process`) va
 *     narx − pochta puli (`in_process_net`: qotirilgan / dvigatel taxmini /
 *     marketning markaz-uy tarifi, otkazdan olinmaydi); ikkalasidan ham
 *     qisman to'langanning `paid_amount` i ayriladi;
 *   • «Sotuvdan sof tushum» — sotilganlarning berilmagan qoldig'i: narx −
 *     `market_tariff` − qo'shimcha xarajat − `paid_amount` (`paid` da narx −
 *     tarif − `paid_amount`), minus sotilmaganlarning qo'shimcha xarajati;
 *   • «Tasdiqlangan summa» — shundan `sold_at` ≤ hozir − SOTGAN FILIAL
 *     muddati (`branches.sale_confirm_hours`, bo'sh — 48; ega 2026-12-11:
 *     «Xorazm 72, Andijon 48, Toshkent 24»), o'zgartirilsa darhol qo'llanadi;
 *   • marketga berilgan pul AVVAL tasdiqlangandan ayriladi (ega 2026-12-11,
 *     «1-yo'l»): finance FIFO eski, hali kutayotgan buyurtmani yopsa ham;
 *   • `confirm_enabled` — market toggle'i (identity `sale_confirm_enabled`);
 *   • market operatori javobida `amounts` yo'q.
 *  Filial (`getBranchDashboardStats` → `amounts`): sof tushum = narx −
 *  (`courier_share` ?? `courier_tariff`) − `branch_share`, tasdiq — 24 soat,
 *  panel davriga bog'liq emas; filialning market muddati (72) unga ta'sir
 *  qilmaydi.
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
  /** Dilshod misoli (2026-12-10): to'lov va otkaz topshirish ketma-ketligi. */
  const PAY_MARKET = '12';
  /** Filial bo'yicha muddat (2026-12-11) va market toggle'i. */
  const HOURS_MARKET = '13';
  /** Berilgan pul avval tasdiqlangandan (2026-12-11, «1-yo'l»). */
  const FIFO_MARKET = '14';
  /** Kassa asosidagi summa (2026-12-15) — prod Yasinshop holati. */
  const KASSA_MARKET = '15';
  /** Kassa: onlayn to'langan sotuv, filial muddatlari, eski qatorlar, takror kassa. */
  const KASSA_EDGE_MARKET = '16';
  const MARKET_SETTINGS: Record<string, { sale_confirm_enabled?: boolean }> =
    {};
  /** Market tariflari (identity) — sotilmaganlarning pochta puli. */
  const TARIFFS: Record<
    string,
    { tariff_center: number; tariff_home: number }
  > = {
    [MARKET]: { tariff_center: 15, tariff_home: 25 },
    [PAY_MARKET]: { tariff_center: 25_000, tariff_home: 30_000 },
    [HOURS_MARKET]: { tariff_center: 10, tariff_home: 10 },
    [FIFO_MARKET]: { tariff_center: 25_000, tariff_home: 25_000 },
  };
  const marketsLookup = {
    getMarketsByIds: jest.fn((ids: string[]) =>
      Promise.resolve(
        ids
          .filter((id) => TARIFFS[id])
          .map((id) => ({ id, ...TARIFFS[id], ...MARKET_SETTINGS[id] })),
      ),
    ),
    getCouriersByIds: jest.fn().mockResolvedValue([]),
  };
  const payIds: Record<string, string> = {};
  const OPERATOR = '501';
  const BRANCH = '5';
  /** Filiallar (`branch_schema.branches`) va market muddatlari. */
  const HQ_BRANCH = '1';
  const ANDIJON = '2';
  const XORAZM = '3';

  type Row = {
    market?: string;
    status: string;
    total: number;
    soldHoursAgo?: number;
    holder?: 'HQ' | 'BRANCH' | 'COURIER' | 'MARKET';
    source?: 'HQ' | 'WAREHOUSE';
    marketHandoverAt?: boolean;
    /** «Omborga qaytdi» belgisi (`returned_to_warehouse_at`, mig 294). */
    returnedToWarehouse?: boolean;
    deleted?: boolean;
    branch?: string;
    operator?: string;
    /** `market_tariff` (Elchi tarifi). */
    tariff?: number;
    courierShare?: number;
    courierTariff?: number;
    branchShare?: number;
    createdDaysAgo?: number;
    /** Marketga berilgan qism (finance FIFO). */
    paidAmount?: number;
    extraCost?: number;
    deliver?: 'center' | 'address';
    /** Dvigatel taxmini (`quoted_market_tariff`). */
    quoted?: number;
  };

  const insert = async (row: Row) => {
    const now = Date.now();
    const result = await db.query(
      `INSERT INTO order_schema.orders
         (market_id, customer_id, status, total_price, sold_at, holder_type,
          fulfillment_source, market_handover_at, is_deleted, branch_id,
          operator_id, market_tariff, courier_share, courier_tariff,
          branch_share, "createdAt", paid_amount, extra_cost, where_deliver,
          quoted_market_tariff, returned_to_warehouse_at)
       VALUES ($1, 2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               $14, $15, $16, $17, $18, $19, $20)
       RETURNING id`,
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
        row.paidAmount ?? 0,
        row.extraCost ?? 0,
        row.deliver ?? 'center',
        row.quoted ?? null,
        row.returnedToWarehouse ? new Date(now - HOUR) : null,
      ],
    );
    return String((result as Array<{ id: string }>)[0].id);
  };

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri as string);
    url.pathname = `/${dbName}`;
    const bootstrap = new DataSource({ type: 'postgres', url: url.toString() });
    await bootstrap.initialize();
    for (const schema of ['order_schema', 'branch_schema', 'finance_schema']) {
      await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    }
    // Market kassasi (finance) — prod jadvali tuzilishi (baseline migratsiya +
    // numeric balans); kassasi yo'q market — eski buyurtma hisobi.
    await bootstrap.query(
      `CREATE TYPE finance_schema.cashboxes_cashbox_type_enum
         AS ENUM ('main', 'couriers', 'markets', 'branch')`,
    );
    await bootstrap.query(
      `CREATE TABLE finance_schema.cashboxes (
         id BIGSERIAL PRIMARY KEY,
         "createdAt" timestamptz NOT NULL DEFAULT now(),
         "updatedAt" timestamptz NOT NULL DEFAULT now(),
         is_deleted boolean NOT NULL DEFAULT false,
         balance numeric(20,2) NOT NULL DEFAULT 0,
         cashbox_type finance_schema.cashboxes_cashbox_type_enum NOT NULL DEFAULT 'main',
         user_id bigint NOT NULL
       )`,
    );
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
      marketsLookup as never,
    );

    await db.query(
      `INSERT INTO branch_schema.branches (id, name, sale_confirm_hours)
       VALUES ($1, 'HQ Toshkent', 24), ($2, 'Andijon', NULL),
              ($3, 'Xorazm', 72), ($4, 'Filial 5', 72)`,
      [HQ_BRANCH, ANDIJON, XORAZM, BRANCH],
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
      // Qisman to'langan (200 berilgan) — «Jarayondagi» da QOLADI, berilgani ayriladi.
      {
        status: 'partly_paid',
        total: 600,
        soldHoursAgo: 50,
        tariff: 40,
        paidAmount: 200,
      },
      // Puli marketga to'liq berilgan (finance: paid_amount = to_be_paid) —
      // «Jarayondagi» dan CHIQADI, sotilgan / tasdiqlangan qoldig'i 0.
      {
        status: 'paid',
        total: 700,
        soldHoursAgo: 72,
        tariff: 50,
        paidAmount: 650,
      },
      // Bekor, hali kuryerda — QOLADI (pochta puli olinmaydi); bekordagi
      // qo'shimcha xarajat marketdan yechilgan — sotilgan/tasdiqdan ayriladi.
      { status: 'cancelled', total: 800, holder: 'COURIER', extraCost: 40 },
      // Bekor, marketga topshirilgan — CHIQADI (xarajati baribir ayriladi).
      { status: 'cancelled', total: 900, holder: 'MARKET', extraCost: 10 },
      { status: 'closed', total: 1100, holder: 'MARKET' },
      {
        status: 'returned_to_market',
        total: 1000,
        holder: 'MARKET',
        marketHandoverAt: true,
      },
      // Ombor buyurtmasi omborga qaytgan (marketga topshirilmagan) —
      // «Marketga topshirildi» tabida yo'q, shuning uchun QOLADI. D10:
      // buni `returned_to_warehouse_at` belgisi hal qiladi.
      {
        status: 'returned_to_market',
        total: 1200,
        source: 'WAREHOUSE',
        returnedToWarehouse: true,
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
      // Uyga yetkaziladigan, sotilmagan — pochta puli marketning uy tarifi (25).
      { status: 'received', total: 1_000, deliver: 'address' },
      // Dvigatel taxmini bor (33) — markaz tarifi (15) emas, taxmin olinadi.
      { status: 'received', total: 2_000, quoted: 33 },
      // Sotilgan, qo'shimcha xarajat 20: sotilgan/tasdiqdan ayriladi,
      // «Jarayondagi» dan esa yo'q.
      {
        status: 'sold',
        total: 100,
        soldHoursAgo: 60,
        tariff: 30,
        extraCost: 20,
      },
      // Narx tarifdan kam (10 < 30) — qoldiq manfiy (kassadan yechilgan).
      { status: 'sold', total: 10, soldHoursAgo: 60, tariff: 30 },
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

    // Dilshod misoli: 100 000 lik tovarlar, pochta puli 25 000 (markaz).
    payIds.a = await insert({
      market: PAY_MARKET,
      status: 'sold',
      total: 100_000,
      tariff: 25_000,
      soldHoursAgo: 72,
      createdDaysAgo: 5,
    });
    payIds.b = await insert({
      market: PAY_MARKET,
      status: 'sold',
      total: 100_000,
      tariff: 25_000,
      soldHoursAgo: 72,
      createdDaysAgo: 4,
    });
    payIds.c = await insert({
      market: PAY_MARKET,
      status: 'sold',
      total: 100_000,
      tariff: 25_000,
      soldHoursAgo: 1,
      createdDaysAgo: 3,
    });
    // Otkaz, hali HQ da.
    payIds.d = await insert({
      market: PAY_MARKET,
      status: 'cancelled',
      total: 100_000,
      holder: 'HQ',
      createdDaysAgo: 2,
    });
    // Pochtada, hali sotilmagan.
    payIds.e = await insert({
      market: PAY_MARKET,
      status: 'received',
      total: 100_000,
      createdDaysAgo: 1,
    });

    // Filial bo'yicha muddat: HQ 24, Andijon bo'sh (48), Xorazm 72.
    const hoursRows: Row[] = [
      // HQ kuryeri sotgan, 30 soat — tasdiqlangan (24).
      {
        market: HOURS_MARKET,
        status: 'sold',
        total: 1_000,
        tariff: 100,
        soldHoursAgo: 30,
        branch: HQ_BRANCH,
      },
      // Andijon, 30 soat — kutmoqda (48).
      {
        market: HOURS_MARKET,
        status: 'sold',
        total: 2_000,
        tariff: 0,
        soldHoursAgo: 30,
        branch: ANDIJON,
      },
      // Xorazm, 50 soat — kutmoqda (72); 73 soat — tasdiqlangan.
      {
        market: HOURS_MARKET,
        status: 'sold',
        total: 3_000,
        tariff: 0,
        soldHoursAgo: 50,
        branch: XORAZM,
      },
      {
        market: HOURS_MARKET,
        status: 'sold',
        total: 4_000,
        tariff: 0,
        soldHoursAgo: 73,
        branch: XORAZM,
      },
    ];
    for (const row of hoursRows) await insert(row);
  }, 60_000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.destroy();
    }
  });

  const MARKET_AMOUNTS = {
    // 200 + 300 + 70 + 400 + 500 + 50 + (600−200) + 800 + 1200 + 30 + 5000
    //   + 1000 + 2000 + 100 + 10
    // (new/created, paid, marketga topshirilgan, o'chirilgan, boshqa market yo'q)
    in_process: 12_060,
    // pochta puli: 15·3 (markaz) + 30 + 30 + 20 + 40 + 10 + 100 + 25 (uy)
    //   + 33 (taxmin) + 30 + 30 = 393; bekor 800 va ombor 1200 — olinmaydi
    in_process_net: 12_060 - 393,
    in_process_count: 15,
    // berilmagan qoldiq: 370 + 470 + 30 + (560−200) + (650−650) + 20 + 4900
    //   + (70−20) + (−20) = 6180; minus bekorlardagi xarajat 40 + 10
    sold_net: 6_180 - 50,
    // sold / partly_paid (paid — puli berilgan)
    sold_count: 8,
    // 47 va 1 soatlik sotuvlar kirmaydi: 470 + 360 + 0 + 20 + 4900 + 50 − 20
    confirmed: 5_780 - 50,
    // Filialsiz buyurtmalar — sukut 48.
    confirm_hours: 48,
    confirm_hours_min: 48,
    confirm_hours_max: 48,
    confirm_enabled: true,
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
    expect(stat.soldOrders).toBe(8);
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
  it('⭐ HQ kartasi (`getMarketSaleAmounts`) = dashboard summalari — bitta hisob', async () => {
    const amounts = await analytics.getMarketSaleAmounts(MARKET);
    expect(amounts).toEqual(MARKET_AMOUNTS);
  });

  it('market tarifini o`qib bo`lmasa — faqat «pochta puli ayrilgan» null, qolgani chiqadi', async () => {
    marketsLookup.getMarketsByIds.mockResolvedValueOnce([]);
    const amounts = await analytics.getMarketSaleAmounts(MARKET);
    expect(amounts).toEqual({ ...MARKET_AMOUNTS, in_process_net: null });
  });

  it('⭐ filial muddati: HQ 24 / Andijon bo`sh (48) / Xorazm 72 — sotgan filialniki', async () => {
    const amounts = await analytics.getMarketSaleAmounts(HOURS_MARKET);
    expect(amounts).toMatchObject({
      sold_net: 900 + 2_000 + 3_000 + 4_000,
      sold_count: 4,
      // HQ 30 soat (≥24) + Xorazm 73 soat (≥72); Andijon 30 < 48, Xorazm 50 < 72.
      confirmed: 900 + 4_000,
      confirm_hours: 72,
      confirm_hours_min: 24,
      confirm_hours_max: 72,
      confirm_enabled: true,
    });
    // Market dashboardi — xuddi shu hisob.
    const stat = await analytics.getMarketStat(
      HOURS_MARKET,
      undefined,
      undefined,
      true,
    );
    expect(stat.amounts).toEqual(amounts);
  });

  it('⭐ filial muddati o`zgartirilsa — allaqachon sotilganlarga darhol qo`llanadi', async () => {
    await db.query(
      `UPDATE branch_schema.branches SET sale_confirm_hours = 48 WHERE id = $1`,
      [XORAZM],
    );
    try {
      const amounts = await analytics.getMarketSaleAmounts(HOURS_MARKET);
      // Xorazmning 50 soatlik sotuvi ham endi tasdiqlangan.
      expect(amounts.confirmed).toBe(900 + 3_000 + 4_000);
      expect(amounts.confirm_hours_max).toBe(48);
      // Bo'shatilsa — sukut 48 (Andijon kabi).
      await db.query(
        `UPDATE branch_schema.branches SET sale_confirm_hours = NULL WHERE id = $1`,
        [HQ_BRANCH],
      );
      const after = await analytics.getMarketSaleAmounts(HOURS_MARKET);
      expect(after.confirmed).toBe(3_000 + 4_000);
      expect(after.confirm_hours_min).toBe(48);
      expect(after.confirm_hours).toBe(48);
    } finally {
      await db.query(
        `UPDATE branch_schema.branches SET sale_confirm_hours = CASE id
           WHEN $1 THEN 24 WHEN $2 THEN 72 ELSE sale_confirm_hours END`,
        [HQ_BRANCH, XORAZM],
      );
    }
  });

  it('market toggle o`chiq — `confirm_enabled: false`, summalar o`sha', async () => {
    MARKET_SETTINGS[HOURS_MARKET] = { sale_confirm_enabled: false };
    try {
      const amounts = await analytics.getMarketSaleAmounts(HOURS_MARKET);
      expect(amounts.confirm_enabled).toBe(false);
      expect(amounts.confirmed).toBe(900 + 4_000);
    } finally {
      delete MARKET_SETTINGS[HOURS_MARKET];
    }
  });

  it('⭐ Dilshod misoli: marketga to`lov uchala summadan, otkaz topshirish — jarayondagidan ayriladi', async () => {
    const read = () => analytics.getMarketSaleAmounts(PAY_MARKET);
    const pick = (a: Awaited<ReturnType<typeof read>>) => ({
      gross: a.in_process,
      net: a.in_process_net,
      sold: a.sold_net,
      soldCount: a.sold_count,
      confirmed: a.confirmed,
    });

    // 5 ta tovar (500 000): 3 tasi sotilgan (2 tasi 72 soat oldin), 1 otkaz HQ da.
    expect(pick(await read())).toEqual({
      gross: 500_000,
      net: 75_000 * 4 + 100_000,
      sold: 225_000,
      soldCount: 3,
      confirmed: 150_000,
    });

    // HQ 150 000 berdi — finance FIFO ikki eskisini yopdi (paid = to_be_paid).
    await db.query(
      `UPDATE order_schema.orders SET status = 'paid', paid_amount = 75000
        WHERE id IN ($1, $2)`,
      [payIds.a, payIds.b],
    );
    expect(pick(await read())).toEqual({
      gross: 300_000,
      net: 75_000 + 100_000 + 75_000,
      sold: 75_000,
      soldCount: 1,
      confirmed: 0,
    });

    // Yana 30 000 — uchinchisi qisman to'langan.
    await db.query(
      `UPDATE order_schema.orders SET status = 'partly_paid', paid_amount = 30000
        WHERE id = $1`,
      [payIds.c],
    );
    expect(pick(await read())).toEqual({
      gross: 270_000,
      net: 220_000,
      sold: 45_000,
      soldCount: 1,
      confirmed: 0,
    });

    // Otkaz marketga topshirildi — faqat «Jarayondagi» dan chiqadi.
    await db.query(
      `UPDATE order_schema.orders SET holder_type = 'MARKET' WHERE id = $1`,
      [payIds.d],
    );
    expect(pick(await read())).toEqual({
      gross: 170_000,
      net: 120_000,
      sold: 45_000,
      soldCount: 1,
      confirmed: 0,
    });
  });
  it('⭐ 1-yo`l: FIFO eski KUTAYOTGAN buyurtmani yopsa ham, berilgan pul avval tasdiqlangandan ayriladi', async () => {
    // A — eskiroq, Xorazm (72) sotgan, 30 soat: kutmoqda. B — yangiroq, HQ (24): tasdiqlangan.
    const a = await insert({
      market: FIFO_MARKET,
      status: 'sold',
      total: 225_000,
      tariff: 25_000,
      soldHoursAgo: 30,
      branch: XORAZM,
      createdDaysAgo: 3,
    });
    const b = await insert({
      market: FIFO_MARKET,
      status: 'sold',
      total: 325_000,
      tariff: 25_000,
      soldHoursAgo: 30,
      branch: HQ_BRANCH,
      createdDaysAgo: 2,
    });
    const read = async () => {
      const amounts = await analytics.getMarketSaleAmounts(FIFO_MARKET);
      return { sold: amounts.sold_net, confirmed: amounts.confirmed };
    };
    expect(await read()).toEqual({ sold: 500_000, confirmed: 300_000 });

    // HQ 300 000 berdi — finance FIFO (yaratilgan vaqt bo'yicha) A ni yopdi, B ga 100 000.
    await db.query(
      `UPDATE order_schema.orders SET status = 'paid', paid_amount = 200000 WHERE id = $1`,
      [a],
    );
    await db.query(
      `UPDATE order_schema.orders SET status = 'partly_paid', paid_amount = 100000 WHERE id = $1`,
      [b],
    );
    // Eski hisob 200 000 «tasdiqlangan» ko'rsatardi; to'g'risi — 0, kutmoqda 200 000.
    expect(await read()).toEqual({ sold: 200_000, confirmed: 0 });
    const stat = await analytics.getMarketStat(
      FIFO_MARKET,
      undefined,
      undefined,
      true,
    );
    expect(stat.amounts).toEqual(
      await analytics.getMarketSaleAmounts(FIFO_MARKET),
    );

    // A ning muddati ham o'tdi (Xorazm 24) — qolgan hammasi tasdiqlangan.
    await db.query(
      `UPDATE branch_schema.branches SET sale_confirm_hours = 24 WHERE id = $1`,
      [XORAZM],
    );
    try {
      expect(await read()).toEqual({ sold: 200_000, confirmed: 200_000 });
    } finally {
      await db.query(
        `UPDATE branch_schema.branches SET sale_confirm_hours = 72 WHERE id = $1`,
        [XORAZM],
      );
    }
  });

  it('⭐ kassadan (2026-12-15, prod Yasinshop): eski ayirmalar ikki marta ayrilmaydi, karta = kassa', async () => {
    const T = 40_000;
    // To'lov bilan allaqachon yopilgan eski ayirmalar (kassadan o'z vaqtida yechilgan):
    // 0 so'mlik qisman sotuvlar (#457, #5137) va otkazlar xarajati (#157, #3335, #2931).
    await insert({
      market: KASSA_MARKET,
      status: 'paid',
      total: 0,
      tariff: T,
      soldHoursAgo: 37 * 24,
    });
    await insert({
      market: KASSA_MARKET,
      status: 'paid',
      total: 0,
      tariff: T,
      soldHoursAgo: 13 * 24,
    });
    await insert({
      market: KASSA_MARKET,
      status: 'cancelled',
      total: 230_000,
      holder: 'MARKET',
      extraCost: 25_000,
    });
    await insert({
      market: KASSA_MARKET,
      status: 'returned_to_market',
      total: 230_000,
      holder: 'MARKET',
      marketHandoverAt: true,
      extraCost: 30_000,
    });
    await insert({
      market: KASSA_MARKET,
      status: 'cancelled',
      total: 230_000,
      holder: 'MARKET',
      extraCost: 20_000,
    });
    // Eski to'langan sotuv (#2935) — to'liq yopilgan.
    await insert({
      market: KASSA_MARKET,
      status: 'paid',
      total: 385_000,
      tariff: T,
      paidAmount: 345_000,
      soldHoursAgo: 6 * 24,
    });
    // 10.12 dagi ortiqcha to'lov (172 000) keyingi sotuvdan «qarzdan» yopilgan (#14352).
    await insert({
      market: KASSA_MARKET,
      status: 'partly_paid',
      total: 485_000,
      tariff: T,
      paidAmount: 172_000,
      soldHoursAgo: 83,
    });
    await insert({
      market: KASSA_MARKET,
      status: 'sold',
      total: 385_000,
      tariff: T,
      soldHoursAgo: 54,
    }); // #9211
    await insert({
      market: KASSA_MARKET,
      status: 'sold',
      total: 385_000,
      tariff: T,
      soldHoursAgo: 51,
    }); // #14355
    // 31 soat oldingi 0 so'mlik qisman sotuv (#14986) — hali tasdiqlanmagan, −40 000.
    await insert({
      market: KASSA_MARKET,
      status: 'sold',
      total: 0,
      tariff: T,
      soldHoursAgo: 31,
    });
    // 1 soat oldingi sotuv (#15022).
    const fresh = await insert({
      market: KASSA_MARKET,
      status: 'sold',
      total: 485_000,
      tariff: T,
      soldHoursAgo: 1,
    });

    const read = async () => {
      const amounts = await analytics.getMarketSaleAmounts(KASSA_MARKET);
      return { sold: amounts.sold_net, confirmed: amounts.confirmed };
    };

    // Kassasi yo'q — eski buyurtma hisobi: prod kartasidagi xato raqamlar.
    expect(await read()).toEqual({ sold: 1_213_000, confirmed: 808_000 });

    // Market kassasi (prod: «Hozir 1 368 000»).
    await db.query(
      `INSERT INTO finance_schema.cashboxes (user_id, cashbox_type, balance)
       VALUES ($1, 'markets', 1368000), ($1, 'couriers', 999)`,
      [KASSA_MARKET],
    );
    // Sotilgan = kassa; tasdiqlangan = 273 000 + 345 000 + 345 000
    // (kassa − kutayotganlar: 445 000 va −40 000).
    expect(await read()).toEqual({ sold: 1_368_000, confirmed: 963_000 });
    const stat = await analytics.getMarketStat(
      KASSA_MARKET,
      undefined,
      undefined,
      true,
    );
    expect(stat.amounts).toEqual(
      await analytics.getMarketSaleAmounts(KASSA_MARKET),
    );

    // Dilshod skrinshoti payti (#15022 hali sotilmagan, kassa 923 000): kutayotgan
    // faqat −40 000 — «Tasdiqlangan» kassadan oshmaydi.
    await db.query(
      `UPDATE order_schema.orders SET status = 'waiting', sold_at = NULL WHERE id = $1`,
      [fresh],
    );
    await db.query(
      `UPDATE finance_schema.cashboxes SET balance = 923000
        WHERE user_id = $1 AND cashbox_type = 'markets'`,
      [KASSA_MARKET],
    );
    expect(await read()).toEqual({ sold: 923_000, confirmed: 923_000 });

    // #15022 sotildi va muddatidan oldin to'liq to'landi (1-yo'l): avans
    // tasdiqlangandan ayriladi — 963 000 − 445 000.
    await db.query(
      `UPDATE order_schema.orders
          SET status = 'paid', paid_amount = 445000, sold_at = $2 WHERE id = $1`,
      [fresh, String(Date.now() - HOUR)],
    );
    expect(await read()).toEqual({ sold: 923_000, confirmed: 518_000 });

    // Ortiqcha to'lov — kassa manfiy: sotilgan manfiy (kassa kabi), tasdiqlangan 0.
    await db.query(
      `UPDATE finance_schema.cashboxes SET balance = -172000
        WHERE user_id = $1 AND cashbox_type = 'markets'`,
      [KASSA_MARKET],
    );
    expect(await read()).toEqual({ sold: -172_000, confirmed: 0 });

    // O'chirilgan kassa olinmaydi — eski hisob.
    await db.query(
      `UPDATE finance_schema.cashboxes SET is_deleted = true
        WHERE user_id = $1 AND cashbox_type = 'markets'`,
      [KASSA_MARKET],
    );
    const fallback = await analytics.getMarketSaleAmounts(KASSA_MARKET);
    expect(fallback.sold_net).toBe(1_213_000 - 445_000 + 0);
  });

  it('⭐ kassadan: kutayotgan sotuv kassaga TUSHGAN naqd bilan (onlayn qism kirmaydi), filial muddati, eski qatorlar, takror kassa', async () => {
    const M = KASSA_EDGE_MARKET;
    const setCash = (id: string, online: number, collectible: number | null) =>
      db.query(
        `UPDATE order_schema.orders
            SET paid_online_amount = $2, sale_collectible_amount = $3
          WHERE id = $1`,
        [id, online, collectible],
      );
    // Tasdiqlangan (48 soatdan oshgan) — pending'ga kirmaydi.
    await insert({
      market: M,
      status: 'sold',
      total: 300_000,
      tariff: 30_000,
      soldHoursAgo: 100,
    });
    // HQ filiali 24 soat: 30 soat oldin — tasdiqlangan.
    await insert({
      market: M,
      status: 'sold',
      total: 150_000,
      tariff: 15_000,
      soldHoursAgo: 30,
      branch: HQ_BRANCH,
    });
    // Xorazm 72 soat: 50 soat oldin — hali kutmoqda (+180 000).
    await insert({
      market: M,
      status: 'sold',
      total: 200_000,
      tariff: 20_000,
      soldHoursAgo: 50,
      branch: XORAZM,
    });
    // To'liq onlayn to'langan (naqd 0): kassaga −30 000 tushgan (pochta puli).
    const prepaid = await insert({
      market: M,
      status: 'sold',
      total: 500_000,
      tariff: 30_000,
      soldHoursAgo: 1,
    });
    await setCash(prepaid, 500_000, 0);
    // Qisman onlayn: naqd 300 000 → kassaga +270 000.
    const partOnline = await insert({
      market: M,
      status: 'sold',
      total: 400_000,
      tariff: 30_000,
      soldHoursAgo: 2,
    });
    await setCash(partOnline, 100_000, 300_000);
    // Snapshot ustunidan oldingi sotuv (NULL) — oyoqlar total_price bilan: +180 000.
    const legacy = await insert({
      market: M,
      status: 'sold',
      total: 200_000,
      tariff: 20_000,
      soldHoursAgo: 3,
    });
    await setCash(legacy, 50_000, null);
    // `sold_at` yo'q eski sotuv — berilmagan qoldig'i (90 000 − 20 000 = 70 000).
    await insert({
      market: M,
      status: 'sold',
      total: 100_000,
      tariff: 10_000,
      paidAmount: 20_000,
    });
    // `sold_at` yo'q va paid — to'liq yopilgan, kirmaydi.
    await insert({
      market: M,
      status: 'paid',
      total: 100_000,
      tariff: 10_000,
      paidAmount: 90_000,
    });

    const read = async () => {
      const amounts = await analytics.getMarketSaleAmounts(M);
      return { sold: amounts.sold_net, confirmed: amounts.confirmed };
    };

    // pending = 180 000 − 30 000 + 270 000 + 180 000 + 70 000 = 670 000.
    await db.query(
      `INSERT INTO finance_schema.cashboxes (user_id, cashbox_type, balance)
       VALUES ($1, 'markets', 1200000)`,
      [M],
    );
    expect(await read()).toEqual({ sold: 1_200_000, confirmed: 530_000 });

    // Poygada paydo bo'lgan ikkinchi kassa qatori (0) — yig'indi o'zgarmaydi.
    await db.query(
      `INSERT INTO finance_schema.cashboxes (user_id, cashbox_type, balance)
       VALUES ($1, 'markets', 0)`,
      [M],
    );
    expect(await read()).toEqual({ sold: 1_200_000, confirmed: 530_000 });
    // Finance tartibsiz `findOne` bilan keyingi deltani ikkinchi qatorga
    // yozdi (+50 000) — kassa = qatorlar yig'indisi.
    await db.query(
      `UPDATE finance_schema.cashboxes SET balance = 50000
        WHERE user_id = $1 AND cashbox_type = 'markets' AND balance = 0`,
      [M],
    );
    expect(await read()).toEqual({ sold: 1_250_000, confirmed: 580_000 });
    // O'chirilgan qator yig'indiga kirmaydi.
    await db.query(
      `UPDATE finance_schema.cashboxes SET is_deleted = true
        WHERE user_id = $1 AND cashbox_type = 'markets' AND balance = 50000`,
      [M],
    );
    expect(await read()).toEqual({ sold: 1_200_000, confirmed: 530_000 });
  });
});
