import { DataSource } from 'typeorm';
import { OrderServiceService } from './order-service.service';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { Branch } from './entities/branch.entity';
import { IntakeProgressTrackingIndex1716000000258 } from '../../../migrations/1716000000258-IntakeProgressTrackingIndex';

/**
 * wTu14ux7 — «Qabul va yaratish» kunlik hisobi HAQIQIY Postgres'da:
 * `getIntakeProgress` — `waiting` (`findNewMarkets` bilan AYNI son), `received`
 * (ish kunidagi `new` → `received`), doira va mig 258 indeksi.
 *
 * Ishga tushirish: ORDER_INTAKE_PROGRESS_PG_TEST_URI=postgres://...@127.0.0.1:PORT/<nom>_test
 * (faqat lokal *_test baza).
 */
const uri = process.env.ORDER_INTAKE_PROGRESS_PG_TEST_URI;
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
const OTHER_BRANCH = '2';
/** 2026-12-01 15:00 Toshkent — ish kuni 2026-11-30T19:00Z … 2026-12-01T18:59:59.999Z. */
const NOW = new Date('2026-12-01T10:00:00.000Z');
const TODAY_MORNING = '2026-12-01T03:00:00.000Z';
const TODAY_NOON = '2026-12-01T07:00:00.000Z';
const YESTERDAY = '2026-11-30T12:00:00.000Z';
const TOMORROW_0030 = '2026-12-01T19:30:00.000Z';

type Seed = {
  market: string;
  branch: string;
  source?: 'internal' | 'branch';
  status: string;
  batch?: string;
  deleted?: boolean;
  /** [from, to, created_at, action?] */
  tracking?: Array<[string, string, string, string?]>;
};

(localTestDatabase ? describe : describe.skip)(
  'wTu14ux7 — «Qabul va yaratish» kunlik hisobi (haqiqiy Postgres)',
  () => {
    let db: DataSource;
    let service: OrderServiceService;
    let schemasCreated = false;

    const SEED: Record<string, Seed> = {
      // Kutayotganlar (market 37, HQ)
      A1: { market: '37', branch: HQ, status: 'new' },
      A2: { market: '37', branch: HQ, status: 'new' },
      A3: { market: '37', branch: HQ, status: 'new' },
      A4: { market: '37', branch: HQ, status: 'new', batch: '50' }, // paketda
      A5: { market: '37', branch: HQ, status: 'new', deleted: true },
      // Bugun qabul qilinganlar
      B1: {
        market: '37',
        branch: HQ,
        status: 'received',
        tracking: [['new', 'received', TODAY_MORNING]],
      },
      B2: {
        market: '37',
        branch: HQ,
        status: 'sold',
        tracking: [
          ['new', 'received', TODAY_MORNING],
          ['received', 'on the road', TODAY_NOON],
        ],
      },
      B3: {
        market: '37',
        branch: HQ,
        status: 'received',
        tracking: [['new', 'received', YESTERDAY]], // kecha
      },
      B4: {
        market: '37',
        branch: HQ,
        status: 'new', // qabul qaytarilgan — faqat waiting
        tracking: [
          ['new', 'received', TODAY_MORNING],
          ['received', 'new', TODAY_NOON],
        ],
      },
      B5: {
        market: '37',
        branch: HQ,
        status: 'received',
        deleted: true,
        tracking: [['new', 'received', TODAY_MORNING]],
      },
      B6: {
        market: '37',
        branch: HQ,
        status: 'received',
        tracking: [['new', 'received', TODAY_MORNING, 'branch_batch_received']],
      },
      B7: {
        market: '37',
        branch: HQ,
        status: 'received',
        tracking: [
          ['new', 'received', TODAY_MORNING],
          ['received', 'new', TODAY_MORNING],
          ['new', 'received', TODAY_NOON],
        ],
      },
      B8: {
        market: '16',
        branch: HQ,
        status: 'cancelled',
        tracking: [
          ['new', 'received', TODAY_MORNING],
          ['received', 'cancelled', TODAY_NOON],
        ],
      },
      // Boshqa filialda yaratilgan (source = branch)
      C1: {
        market: '16',
        branch: OTHER_BRANCH,
        source: 'branch',
        status: 'new',
      },
      C2: {
        market: '16',
        branch: OTHER_BRANCH,
        source: 'branch',
        status: 'received',
        tracking: [['new', 'received', TODAY_MORNING]],
      },
      // HQ filialining o'zida yaratilgan (source = branch) — SA ga ko'rinadi
      D1: { market: '16', branch: HQ, source: 'branch', status: 'new' },
      // Ish kuni tugagandan keyin qabul qilingan
      E1: {
        market: '37',
        branch: HQ,
        status: 'received',
        tracking: [['new', 'received', TOMORROW_0030]],
      },
    };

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

      for (const seed of Object.values(SEED)) {
        const [row] = await db.query<Array<{ id: string }>>(
          `INSERT INTO order_schema.orders (
             market_id, customer_id, status, branch_id, source,
             current_batch_id, is_deleted
           )
           VALUES ($1::bigint, 2, $2, $3::bigint, $4, $5::bigint, $6)
           RETURNING id`,
          [
            seed.market,
            seed.status,
            seed.branch,
            seed.source ?? 'internal',
            seed.batch ?? null,
            seed.deleted ?? false,
          ],
        );
        for (const [from, to, at, action] of seed.tracking ?? []) {
          await db.query(
            `INSERT INTO order_schema.order_tracking (
               order_id, from_status, to_status, action, changed_by,
               changed_by_role, created_at
             )
             VALUES ($1, $2, $3, $4, '1', 'superadmin', $5::timestamptz)`,
            [row.id, from, to, action ?? null, at],
          );
        }
      }

      service = Object.create(
        OrderServiceService.prototype,
      ) as OrderServiceService;
      Object.assign(service, {
        orderRepo: db.getRepository(Order),
        lookup: { getHqBranchId: () => Promise.resolve(HQ) },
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

    it('⭐ SA doirasi: waiting = ro`yxat, received = bugungi new → received; total = ikkalasi', async () => {
      const res = await service.getIntakeProgress({
        exclude_branch_source: true,
        now: NOW,
      });
      expect(res.business_day).toBe('2026-12-01');
      expect(res.day_start).toBe('2026-11-30T19:00:00.000Z');
      expect(res.day_end).toBe('2026-12-01T18:59:59.999Z');
      // 37: waiting A1–A3 + B4 (qaytarilgan) = 4; received B1, B2, B7 = 3.
      // 16: waiting D1 (HQ'da yaratilgan) = 1; received B8 (keyin bekor) = 1.
      expect(res.markets).toEqual([
        {
          market_id: '37',
          total: 7,
          received: 3,
          waiting: 4,
          received_amount: 0,
        },
        {
          market_id: '16',
          total: 2,
          received: 1,
          waiting: 1,
          received_amount: 0,
        },
      ]);
      expect(res.totals).toEqual({
        total: 9,
        received: 4,
        waiting: 5,
        received_amount: 0,
      });
    });

    it('⭐ waiting — GET /orders/markets/new (findNewMarkets) bilan AYNI son', async () => {
      for (const scope of [
        { branch: undefined, exclude: true },
        { branch: OTHER_BRANCH, exclude: false },
        { branch: HQ, exclude: false },
      ]) {
        const list = await service.findNewMarkets(scope.branch, scope.exclude);
        const progress = await service.getIntakeProgress({
          branch_id: scope.branch,
          exclude_branch_source: scope.exclude,
          now: NOW,
        });
        const waitingByMarket = Object.fromEntries(
          progress.markets
            .filter((m) => m.waiting > 0)
            .map((m) => [m.market_id, m.waiting]),
        );
        expect(waitingByMarket).toEqual(
          Object.fromEntries(
            list.map((row) => [String(row.market_id), row.orders_count]),
          ),
        );
      }
    });

    it('⭐ filial doirasi (menejer): faqat shu filialda yaratilganlar', async () => {
      const res = await service.getIntakeProgress({
        branch_id: OTHER_BRANCH,
        now: NOW,
      });
      expect(res.markets).toEqual([
        {
          market_id: '16',
          total: 2,
          received: 1,
          waiting: 1,
          received_amount: 0,
        },
      ]);
    });

    it('⭐ market_id — bitta market', async () => {
      const res = await service.getIntakeProgress({
        exclude_branch_source: true,
        market_id: '16',
        now: NOW,
      });
      expect(res.markets).toEqual([
        {
          market_id: '16',
          total: 2,
          received: 1,
          waiting: 1,
          received_amount: 0,
        },
      ]);
      expect(res.totals).toEqual({
        total: 2,
        received: 1,
        waiting: 1,
        received_amount: 0,
      });
    });

    it('⭐ ertangi ish kuni — received 0 dan (E1 bitta), waiting o`zgarmaydi', async () => {
      const res = await service.getIntakeProgress({
        exclude_branch_source: true,
        now: new Date('2026-12-02T03:00:00.000Z'),
      });
      expect(res.business_day).toBe('2026-12-02');
      expect(res.totals).toEqual({
        total: 6,
        received: 1,
        waiting: 5,
        received_amount: 0,
      });
    });

    it('mig 258: indeks yaratiladi va o`chiriladi; received so`rovi uni ishlata oladi', async () => {
      const exists = async () =>
        (
          await db.query<unknown[]>(
            `SELECT 1 FROM pg_indexes
             WHERE schemaname = 'order_schema'
               AND indexname = 'IDX_order_tracking_new_received_at'`,
          )
        ).length > 0;
      // synchronize entity `@Index` dan yaratgan — migratsiya bilan bir xil.
      expect(await exists()).toBe(true);
      const migration = new IntakeProgressTrackingIndex1716000000258();
      const runner = db.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await exists()).toBe(false);
        await migration.up(runner);
        await migration.up(runner); // qayta ishga tushsa — xato yo'q
        expect(await exists()).toBe(true);
        const [{ indexdef }] = await db.query<Array<{ indexdef: string }>>(
          `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'IDX_order_tracking_new_received_at'`,
        );
        expect(indexdef).toMatch(/\(created_at\)/);
        expect(indexdef).toMatch(/from_status = 'new'/);
        expect(indexdef).toMatch(/to_status = 'received'/);
      } finally {
        await runner.release();
      }
    });
  },
);
