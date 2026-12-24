import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OrderAnalyticsService } from './order-analytics.service';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { Branch } from '../entities/branch.entity';

/**
 * (2026-12-24, ega «Davrda nima bo'ldi») `/regions` va bosh sahifa — BITTA
 * ta'rif. Staging'da «Bu oy» bosh sahifada bekor 698 / jarayonda 158,
 * `/regions` da bekor 667 / jarayonda 189 edi (jami 918 ikkalasida ham).
 *
 * Bu test haqiqiy SQL'ni (FILTER, GROUP BY, kuzatuv DISTINCT) tekshiradi:
 * viloyat qatorlari yig'indisi `getOverviewStats` bilan AYNAN teng.
 *
 * Faqat lokal bazada yuradi (CI'da skip):
 *   REGION_PERIOD_STATS_PG_TEST_URI=postgres://postgres@localhost:<port>/elchi_region_period_test
 */
const uri = process.env.REGION_PERIOD_STATS_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_region_period_test'
  );
})();

/** Toshkent devor vaqti → Date (`+05:00`). */
const tash = (wall: string) => new Date(`${wall}+05:00`);

(localTestDatabase ? describe : describe.skip)(
  '/regions davr statistikasi = bosh sahifa overview (haqiqiy Postgres)',
  () => {
    const schema = `spec_region_period_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    let admin: DataSource;
    let db: DataSource;
    let analytics: OrderAnalyticsService;

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      admin = new DataSource({ type: 'postgres', url: uri });
      await admin.initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema,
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
        {} as never,
      );

      const order = (
        id: number,
        status: string,
        createdAt: string,
        geo: { region: number; district: number; courier: number | null },
        extra: {
          soldAt?: string;
          price?: number;
          deleted?: boolean;
          hidden?: boolean;
        } = {},
      ) =>
        db.query(
          `INSERT INTO "${schema}".orders
             (id, market_id, customer_id, status, source, total_price,
              branch_id, home_branch_id, is_deleted, intake_hidden,
              region_id, district_id, courier_id, sold_at, "createdAt")
           VALUES ($1, 501, 801, $2, 'internal', $3, 15, 1, $4, $5,
                   $6, $7, $8, $9, $10)`,
          [
            id,
            status,
            extra.price ?? 100000,
            extra.deleted ?? false,
            extra.hidden ?? false,
            geo.region,
            geo.district,
            geo.courier,
            extra.soldAt ? String(tash(extra.soldAt).getTime()) : null,
            tash(createdAt).toISOString(),
          ],
        );
      const track = (orderId: number, from: string, to: string, at: string) =>
        db.query(
          `INSERT INTO "${schema}".order_tracking
             (order_id, from_status, to_status, changed_by, changed_by_role, created_at)
           VALUES ($1, $2, $3, '26', 'courier', $4)`,
          [orderId, from, to, tash(at).toISOString()],
        );

      const samarqandA = { region: 10, district: 101, courier: 501 };
      const samarqandB = { region: 10, district: 102, courier: 502 };
      const samarqandNoCourier = { region: 10, district: 102, courier: null };
      const buxoro = { region: 20, district: 201, courier: 503 };

      // 1 — noyabrda qabul, noyabrda sotildi.
      await order(1, 'sold', '2026-11-05T10:00:00', samarqandA, {
        soldAt: '2026-11-06T12:00:00',
        price: 150000,
      });
      // 2 — noyabrda qabul, hali yo'lda → «Jarayonda».
      await order(2, 'waiting', '2026-11-10T10:00:00', samarqandA);
      // 3 — noyabrda qabul, noyabrda bekor.
      await order(3, 'cancelled', '2026-11-12T10:00:00', samarqandB);
      await track(3, 'waiting', 'cancelled', '2026-11-13T09:00:00');
      // 4 — OKTABRDA qabul, noyabrda bekor (keyin dekabrda topshirildi):
      //     noyabr bekoriga kiradi, qabuliga emas.
      await order(4, 'closed', '2026-10-20T10:00:00', samarqandNoCourier);
      await track(4, 'waiting', 'cancelled', '2026-11-03T09:00:00');
      await track(4, 'cancelled', 'closed', '2026-12-01T09:00:00');
      // 5 — oktabrda qabul, noyabrda to'landi.
      await order(5, 'paid', '2026-10-28T10:00:00', buxoro, {
        soldAt: '2026-11-02T12:00:00',
        price: 200000,
      });
      // 6 — noyabrda qabul, bekor → topshirildi (CLOSED): jarayonda EMAS,
      //     bekor BIR marta.
      await order(6, 'closed', '2026-11-15T10:00:00', buxoro);
      await track(6, 'waiting', 'cancelled', '2026-11-16T09:00:00');
      await track(6, 'cancelled', 'closed', '2026-11-20T09:00:00');
      // 7 — noyabrda qabul, bekor → marketga qaytdi.
      await order(7, 'returned_to_market', '2026-11-18T10:00:00', buxoro);
      await track(7, 'waiting', 'cancelled', '2026-11-19T09:00:00');
      await track(7, 'cancelled', 'returned_to_market', '2026-11-21T09:00:00');
      // 8 — o'chirilgan, 9 — skanergacha yashirin, 10 — dekabrda: sanalmaydi.
      await order(8, 'new', '2026-11-08T10:00:00', samarqandA, {
        deleted: true,
      });
      await order(9, 'new', '2026-11-09T10:00:00', samarqandA, {
        hidden: true,
      });
      await order(10, 'new', '2026-12-02T10:00:00', samarqandA);
    }, 60_000);

    afterAll(async () => {
      if (db?.isInitialized) await db.destroy();
      if (admin?.isInitialized) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.query('DROP SCHEMA IF EXISTS "branch_schema" CASCADE');
        await admin.destroy();
      }
    });

    const november = { startDate: '2026-11-01', endDate: '2026-11-30' };
    const byKey = <T extends { region_id: string | null }>(
      rows: T[],
      key: (row: T) => string,
    ) => Object.fromEntries(rows.map((row) => [key(row), row]));

    it('viloyat kesimi: qabul/jarayonda — davrda yaratilganlar, sotilgan/bekor — davrda sodir bo`lganlar', async () => {
      const res = await analytics.getRegionPeriodStats({
        ...november,
        group: 'region',
      });

      expect(res.group).toBe('region');
      expect(byKey(res.items, (row) => String(row.region_id))).toEqual({
        '10': {
          region_id: '10',
          accepted: 3, // 1, 2, 3
          in_progress: 1, // 2
          sold: 1, // 1
          cancelled: 2, // 3 va oktabrdagi 4
          revenue: 150000,
        },
        '20': {
          region_id: '20',
          accepted: 2, // 6, 7
          in_progress: 0, // closed va returned_to_market — jarayonda emas
          sold: 1, // oktabrdagi 5
          cancelled: 2, // 6 (bir marta), 7
          revenue: 200000,
        },
      });
    });

    it('⭐ viloyatlar yig`indisi = bosh sahifa overview (bitta ta`rif)', async () => {
      const [regions, overview] = await Promise.all([
        analytics.getRegionPeriodStats({ ...november, group: 'region' }),
        analytics.getOverviewStats(november.startDate, november.endDate),
      ]);
      const sum = (field: 'accepted' | 'in_progress' | 'sold' | 'cancelled') =>
        regions.items.reduce((total, row) => total + row[field], 0);

      expect({
        accepted: sum('accepted'),
        inProgress: sum('in_progress'),
        sold: sum('sold'),
        cancelled: sum('cancelled'),
      }).toEqual({
        accepted: overview.acceptedCount,
        inProgress: overview.inProgress,
        sold: overview.soldAndPaid,
        cancelled: overview.cancelled,
      });
      expect(overview).toMatchObject({
        acceptedCount: 5,
        inProgress: 1,
        soldAndPaid: 2,
        cancelled: 4,
      });
    });

    it('tuman × kuryer kesimi faqat so`ralgan viloyat ichida (kuryersiz qator ham)', async () => {
      const res = await analytics.getRegionPeriodStats({
        ...november,
        region_id: '10',
        group: 'district_courier',
      });

      expect(
        byKey(res.items, (row) => `${row.district_id}|${row.courier_id}`),
      ).toEqual({
        '101|501': {
          region_id: '10',
          district_id: '101',
          courier_id: '501',
          accepted: 2,
          in_progress: 1,
          sold: 1,
          cancelled: 0,
          revenue: 150000,
        },
        '102|502': {
          region_id: '10',
          district_id: '102',
          courier_id: '502',
          accepted: 1,
          in_progress: 0,
          sold: 0,
          cancelled: 1,
          revenue: 0,
        },
        '102|null': {
          region_id: '10',
          district_id: '102',
          courier_id: null,
          accepted: 0,
          in_progress: 0,
          sold: 0,
          cancelled: 1,
          revenue: 0,
        },
      });
    });

    it('tuman × kuryer kesimi viloyatsiz — 400', async () => {
      await expect(
        analytics.getRegionPeriodStats({
          ...november,
          group: 'district_courier',
        }),
      ).rejects.toMatchObject({ error: { statusCode: 400 } });
    });
  },
);
