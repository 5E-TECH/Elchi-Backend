import { of } from 'rxjs';
import { DataSource } from 'typeorm';
import { OrderServiceService } from './order-service.service';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { Branch } from './entities/branch.entity';

/**
 * rW9GHdyU — «Qabul va yaratish»: qabul qilinganlar ro'yxati va kunlar bo'yicha
 * tarix HAQIQIY Postgres'da (`findIntakeReceivedByMarket`, `getIntakeProgress`
 * sana bilan): sonlar teng, kim/qachon, hozirgi holat, doira qabul JOYI bo'yicha.
 *
 * Ishga tushirish: ORDER_INTAKE_RECEIVED_PG_TEST_URI=postgres://...@127.0.0.1:PORT/<nom>_test
 * (faqat lokal *_test baza).
 */
const uri = process.env.ORDER_INTAKE_RECEIVED_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname.endsWith('_test')
  );
})();

const SCHEMAS = ['order_schema', 'branch_schema'];
const HQ = '1';
const REGIONAL = '2';
/** 2026-12-01 15:00 Toshkent. */
const NOW = new Date('2026-12-01T10:00:00.000Z');
const TODAY = '2026-12-01';
const YESTERDAY = '2026-11-30';
const TODAY_08 = '2026-12-01T03:00:00.000Z';
const TODAY_12 = '2026-12-01T07:00:00.000Z';
const YESTERDAY_10 = '2026-11-30T05:00:00.000Z';
const YESTERDAY_17 = '2026-11-30T12:00:00.000Z';

type Receipt = { at: string; by?: string; action?: string };
type Seed = {
  market?: string;
  /** Buyurtma HOZIR qayerda (`branch_id`). */
  branch: string;
  /** Yaratilgan joy (`home_branch_id`). */
  home: string | null;
  source?: 'internal' | 'branch' | 'external';
  status: string;
  price: number;
  deleted?: boolean;
  warehouse?: boolean;
  /** Birinchi saqlash hodisasi (`Initial custody assigned`). */
  custody?: ['HQ' | 'BRANCH', string | null];
  receipts: Receipt[];
};

const SEED = {
  // Kecha HQ'da qabul qilingan, keyin viloyat filialiga jo'natilgan.
  sentToRegion: {
    branch: REGIONAL,
    home: HQ,
    status: 'waiting',
    price: 100,
    receipts: [{ at: YESTERDAY_10, by: '9' }],
  },
  soldYesterday: {
    branch: HQ,
    home: HQ,
    status: 'sold',
    price: 200,
    receipts: [{ at: YESTERDAY_17, by: '8' }],
  },
  cancelledToday: {
    branch: HQ,
    home: HQ,
    status: 'cancelled',
    price: 300,
    receipts: [{ at: TODAY_08, by: '9' }],
  },
  // Kecha va bugun qabul qilingan (paket bekor bo'lib «Yangi» ga qaytgan).
  receivedTwice: {
    branch: HQ,
    home: HQ,
    status: 'received',
    price: 400,
    receipts: [
      { at: YESTERDAY_10, by: '9' },
      { at: TODAY_12, by: '8' },
    ],
  },
  // Qabuli qaytarilgan — hozir yana «Yangi»: ro'yxatga kirmaydi.
  backToNew: {
    branch: HQ,
    home: HQ,
    status: 'new',
    price: 1000,
    receipts: [{ at: TODAY_08, by: '9' }],
  },
  deleted: {
    branch: HQ,
    home: HQ,
    status: 'received',
    price: 1000,
    deleted: true,
    receipts: [{ at: TODAY_08, by: '9' }],
  },
  branchBatch: {
    branch: HQ,
    home: REGIONAL,
    source: 'branch',
    status: 'received',
    price: 1000,
    receipts: [{ at: TODAY_08, by: '9', action: 'branch_batch_received' }],
  },
  branchBatchScan: {
    branch: HQ,
    home: REGIONAL,
    source: 'branch',
    status: 'received',
    price: 1000,
    receipts: [
      { at: TODAY_08, by: '9', action: 'branch_batch_received_by_scan' },
    ],
  },
  // Viloyat filialining o'zida yaratilgan va qabul qilingan.
  regionalOwn: {
    branch: REGIONAL,
    home: REGIONAL,
    source: 'branch',
    status: 'received',
    price: 500,
    receipts: [{ at: YESTERDAY_10, by: '25' }],
  },
  // HQ ro'yxatchisi yaratgan (source = branch), keyin filialga ketgan.
  hqStaffCreated: {
    branch: REGIONAL,
    home: HQ,
    source: 'branch',
    status: 'on the road',
    price: 600,
    receipts: [{ at: YESTERDAY_17, by: '9' }],
  },
  // HQ'da yaratilgan, viloyat omboridan (uyi — ombor filiali).
  warehouseAtHq: {
    branch: HQ,
    home: REGIONAL,
    warehouse: true,
    status: 'received',
    price: 700,
    custody: ['HQ', null],
    receipts: [{ at: YESTERDAY_17, by: 'system' }],
  },
  // Viloyat menejeri Markaziy ombordan yaratgan (uyi — HQ).
  warehouseAtRegion: {
    branch: REGIONAL,
    home: HQ,
    source: 'branch',
    warehouse: true,
    status: 'received',
    price: 800,
    custody: ['BRANCH', REGIONAL],
    receipts: [{ at: YESTERDAY_10, by: '25' }],
  },
  otherMarket: {
    market: '16',
    branch: HQ,
    home: HQ,
    status: 'received',
    price: 900,
    receipts: [{ at: YESTERDAY_10, by: '9' }],
  },
} satisfies Record<string, Seed>;
type SeedKey = keyof typeof SEED;

(localTestDatabase ? describe : describe.skip)(
  'rW9GHdyU — qabul qilinganlar ro`yxati va tarixi (haqiqiy Postgres)',
  () => {
    let db: DataSource;
    let service: OrderServiceService;
    let schemasCreated = false;
    const ids = {} as Record<SeedKey, string>;
    const identitySend = jest.fn();

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: 'order_schema',
        entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
        synchronize: false,
      });
      await db.initialize();
      for (const schema of SCHEMAS) {
        await db.query(`CREATE SCHEMA "${schema}"`);
      }
      schemasCreated = true;
      await db.synchronize();

      for (const [key, seed] of Object.entries(SEED) as Array<
        [SeedKey, Seed]
      >) {
        const [row] = await db.query<Array<{ id: string }>>(
          `INSERT INTO order_schema.orders (
             market_id, customer_id, status, branch_id, home_branch_id, source,
             total_price, is_deleted, fulfillment_source, district_id, region_id
           )
           VALUES ($1::bigint, 2, $2, $3::bigint, $4::bigint, $5, $6, $7, $8, 12, 3)
           RETURNING id`,
          [
            seed.market ?? '37',
            seed.status,
            seed.branch,
            seed.home,
            seed.source ?? 'internal',
            seed.price,
            seed.deleted ?? false,
            seed.warehouse ? 'WAREHOUSE' : 'HQ',
          ],
        );
        ids[key] = String(row.id);
        if (seed.custody) {
          // Birinchi hodisa — yaratilgan joy; keyingisi e'tiborga olinmaydi.
          for (const [type, branch, at] of [
            [...seed.custody, '2026-11-29T05:00:00.000Z'],
            ['COURIER', null, '2026-12-01T09:00:00.000Z'],
          ]) {
            await db.query(
              `INSERT INTO order_schema.order_custody_events (
                 order_id, to_holder_type, to_branch_id, changed_by,
                 changed_by_role, created_at
               )
               VALUES ($1, $2, $3::bigint, '1', 'superadmin', $4::timestamptz)`,
              [row.id, type, branch, at],
            );
          }
        }
        for (const receipt of seed.receipts) {
          await db.query(
            `INSERT INTO order_schema.order_tracking (
               order_id, from_status, to_status, action, changed_by,
               changed_by_role, created_at
             )
             VALUES ($1, 'new', 'received', $2, $3, 'registrator', $4::timestamptz)`,
            [row.id, receipt.action ?? null, receipt.by ?? '9', receipt.at],
          );
        }
      }

      identitySend.mockImplementation(
        (pattern: { cmd: string }, payload: { ids: string[] }) =>
          of({
            data: payload.ids.map((id) =>
              pattern.cmd === 'identity.customer.find_by_ids'
                ? {
                    id,
                    name: 'TEST mijoz',
                    phone_number: '+998900000000',
                    salary: 1,
                  }
                : {
                    id,
                    name: `Xodim ${id}`,
                    role: id === '25' ? 'manager' : 'registrator',
                    phone_number: '+998901111111',
                  },
            ),
          }),
      );
      service = Object.create(
        OrderServiceService.prototype,
      ) as OrderServiceService;
      Object.assign(service, {
        orderRepo: db.getRepository(Order),
        lookup: { getHqBranchId: () => Promise.resolve(HQ) },
        identityClient: { send: identitySend },
        logisticsClient: {
          send: jest.fn((pattern: { cmd: string }, p: { ids: string[] }) =>
            of({
              data: p.ids.map((id) => ({
                id,
                name: pattern.cmd.includes('district')
                  ? 'TEST tuman'
                  : 'TEST viloyat',
              })),
            }),
          ),
        },
      });
    }, 30_000);

    afterAll(async () => {
      if (db?.isInitialized) {
        if (schemasCreated) {
          for (const schema of SCHEMAS) {
            await db.query(`DROP SCHEMA "${schema}" CASCADE`);
          }
        }
        await db.destroy();
      }
    });

    type Scope = { branch_id?: string; exclude_branch_source?: boolean };
    const SA: Scope = { exclude_branch_source: true };
    const HQ_STAFF: Scope = { branch_id: HQ };
    const MANAGER: Scope = { branch_id: REGIONAL };
    const list = (
      scope: Scope,
      days: { start_day?: string; end_day?: string } = {},
      extra: { page?: number; limit?: number; market_id?: string } = {},
    ) =>
      service.findIntakeReceivedByMarket({
        market_id: '37',
        ...scope,
        ...days,
        ...extra,
        now: NOW,
      });
    const keys = (rows: Array<{ id: string }>) =>
      rows.map((row) =>
        (Object.keys(ids) as SeedKey[]).find((k) => ids[k] === row.id)!,
      );

    it('⭐ TC1/TC4: sanasiz — bugun; o`chirilgan, qaytarilgan va filial paketi yo`q', async () => {
      const res = await list(SA);
      expect(res).toMatchObject({
        market_id: '37',
        business_day: TODAY,
        start_day: TODAY,
        end_day: TODAY,
        total: 2,
        page: 1,
        limit: 50,
        totals: { orders: 2, amount: 700 },
      });
      expect(keys(res.data)).toEqual(['receivedTwice', 'cancelledToday']);
    });

    it('⭐ TC2/TC3: kechagi kun — har qator kim, qachon va HOZIRGI holati bilan', async () => {
      const res = await list(SA, { start_day: YESTERDAY, end_day: YESTERDAY });
      expect(keys(res.data)).toEqual([
        // 17:00 dagilar (id kamayish tartibida), keyin 10:00 dagilar.
        'warehouseAtHq',
        'hqStaffCreated',
        'soldYesterday',
        'receivedTwice',
        'sentToRegion',
      ]);
      expect(res.totals).toEqual({ orders: 5, amount: 2000 });
      const sent = res.data.find((row) => row.id === ids.sentToRegion);
      expect(sent).toEqual({
        id: ids.sentToRegion,
        order_number: expect.stringMatching(/^EL-\d+$/) as string,
        market_id: '37',
        status: 'waiting',
        display_status: 'waiting',
        returned_to_warehouse_at: null,
        total_price: 100,
        product_quantity: 0,
        where_deliver: 'center',
        customer: {
          id: '2',
          name: 'TEST mijoz',
          phone_number: '+998900000000',
        },
        district: { id: '12', name: 'TEST tuman' },
        region: { id: '3', name: 'TEST viloyat' },
        received_at: YESTERDAY_10,
        received_by: { id: '9', name: 'Xodim 9', role: 'registrator' },
      });
      // Tizim (hamkor) qabuli — xodimsiz.
      expect(
        res.data.find((row) => row.id === ids.warehouseAtHq)?.received_by,
      ).toBeNull();
    });

    it('⭐ oraliqda ikki marta qabul qilingani — bitta qator, oxirgi qabul bilan', async () => {
      const res = await list(SA, { start_day: YESTERDAY, end_day: TODAY });
      const twice = res.data.filter((row) => row.id === ids.receivedTwice);
      expect(twice).toHaveLength(1);
      expect(twice[0]).toMatchObject({
        received_at: TODAY_12,
        received_by: { id: '8', name: 'Xodim 8' },
      });
      expect(res.totals).toEqual({ orders: 6, amount: 2300 });
    });

    it('⭐ TC5: doira qabul JOYI bo`yicha — yo`lga chiqqani HQ xodimida qoladi, menejerga o`tmaydi', async () => {
      const day = { start_day: YESTERDAY };
      expect(keys((await list(HQ_STAFF, day)).data).sort()).toEqual(
        [
          'hqStaffCreated',
          'receivedTwice',
          'sentToRegion',
          'soldYesterday',
          'warehouseAtHq',
        ].sort(),
      );
      const manager = await list(MANAGER, day);
      expect(keys(manager.data).sort()).toEqual([
        'regionalOwn',
        'warehouseAtRegion',
      ]);
      expect(manager.data[0].received_by).toEqual({
        id: '25',
        name: 'Xodim 25',
        role: 'manager',
      });
    });

    it('⭐ son va summa intake-progress bilan AYNI — har doira va har davr', async () => {
      for (const scope of [SA, HQ_STAFF, MANAGER]) {
        for (const days of [
          {},
          { start_day: YESTERDAY, end_day: YESTERDAY },
          { start_day: YESTERDAY, end_day: TODAY },
          { start_day: '2026-11-01', end_day: '2026-11-10' },
        ]) {
          const progress = await service.getIntakeProgress({
            ...scope,
            ...days,
            now: NOW,
          });
          for (const market_id of ['37', '16']) {
            const res = await list(scope, days, { market_id });
            const row = progress.markets.find((m) => m.market_id === market_id);
            expect(res.totals).toEqual({
              orders: row?.received ?? 0,
              amount: row?.received_amount ?? 0,
            });
            expect(res.data).toHaveLength(res.total);
          }
          expect(progress).toMatchObject({
            business_day: TODAY,
            start_day: days.start_day ?? TODAY,
            end_day: days.end_day ?? TODAY,
          });
        }
      }
    });

    it('⭐ o`tgan kun tanlansa ham waiting — hozirgi ro`yxat', async () => {
      const today = await service.getIntakeProgress({ ...SA, now: NOW });
      const past = await service.getIntakeProgress({
        ...SA,
        start_day: YESTERDAY,
        now: NOW,
      });
      expect(today.totals.waiting).toBe(1);
      expect(past.totals.waiting).toBe(1);
      expect(past.totals).toMatchObject({ received: 6, received_amount: 2900 });
    });

    it('sahifalash: tartib barqaror, takror va tushib qolish yo`q; totals — butun davr', async () => {
      const days = { start_day: YESTERDAY, end_day: TODAY };
      const all = await list(SA, days);
      const seen: string[] = [];
      for (const page of [1, 2, 3, 4]) {
        const res = await list(SA, days, { page, limit: 2 });
        expect(res).toMatchObject({ page, limit: 2, total: 6 });
        expect(res.totals).toEqual(all.totals);
        seen.push(...res.data.map((row) => row.id));
      }
      expect(seen).toEqual(all.data.map((row) => row.id));
    });

    it('nomlar kelmasa (identity ishlamasa) ham ro`yxat qaytadi', async () => {
      identitySend.mockImplementationOnce(() => {
        throw new Error('identity down');
      });
      const res = await list(SA);
      expect(res.total).toBe(2);
      expect(res.data[0].customer).toEqual({
        id: '2',
        name: null,
        phone_number: null,
      });
    });

    it('⭐ HQ id noma`lum — SA filialda yaratilganlarni ko`rmaydi (fail-closed)', async () => {
      const blind = Object.create(service) as OrderServiceService;
      Object.assign(blind, {
        lookup: { getHqBranchId: () => Promise.resolve(null) },
      });
      const res = await blind.findIntakeReceivedByMarket({
        market_id: '37',
        ...SA,
        start_day: YESTERDAY,
        now: NOW,
      });
      expect(keys(res.data)).not.toContain('hqStaffCreated');
      expect(keys(res.data)).not.toContain('regionalOwn');
    });

    it('noto`g`ri market yoki kun — 400', async () => {
      await expect(list(SA, {}, { market_id: '37abc' })).rejects.toMatchObject({
        error: { statusCode: 400 },
      });
      await expect(
        list(SA, { start_day: TODAY, end_day: YESTERDAY }),
      ).rejects.toMatchObject({ error: { statusCode: 400 } });
    });
  },
);
