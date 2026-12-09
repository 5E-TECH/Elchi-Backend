jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return { ...actual, rmqSend: jest.fn() };
});

import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { rmqSend as rmqSendFn } from '@app/common';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { OrderServiceService } from './order-service.service';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { Branch } from './entities/branch.entity';

/**
 * Rizo qopi (ega 2026-12-09) — skanergacha yashirin hamkor posilkasi
 * HAQIQIY Postgres'da:
 *   - qabulning shartli UPDATE'i (TypeORM QueryBuilder) `createdAt` ni
 *     tashlab yubormaydi; CASE ESKI `intake_hidden` qiymatini ko'radi —
 *     yashirin qatorning sanasi skan vaqtiga o'tadi, oddiy qatorniki — yo'q;
 *   - xodim ro'yxati (`findAllExternal` → `buildOrderListQuery`) va
 *     `meta.batches` yashirinni ko'rmaydi, qabuldan keyin ko'radi.
 *
 * Faqat lokal `/elchi_e_test`:
 *   ORDER_WAREHOUSE_PG_TEST_URI=postgres://<user>@127.0.0.1:5432/elchi_e_test
 */
const uri = process.env.ORDER_WAREHOUSE_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_e_test'
  );
})();

const rmqSend = rmqSendFn as unknown as jest.Mock;
const SCHEMA = `intake_hidden_${process.pid}`;
const PRELOAD_DAY = '2026-12-05T09:00:00.000Z';
const SUPERADMIN = { id: '1', roles: ['superadmin'] };

type Row = Record<string, any>;

/** RMQ javoblari: mijoz, tuman va pochtaga biriktirish (logistics). */
function respond(pattern: { cmd: string }, payload: any): unknown {
  switch (pattern.cmd) {
    case 'identity.customer.find_by_ids':
      return { data: [{ id: '77', name: 'Dilnoza' }] };
    case 'logistics.district.find_by_ids':
      return { data: [{ id: '120', name: 'Chilonzor', region_id: '13' }] };
    case 'logistics.post.receive_orders':
      return {
        data: (payload.orders as Row[]).map((o) => ({
          order_id: String(o.order_id),
          post_id: '48',
        })),
      };
    default:
      return null;
  }
}

(localTestDatabase ? describe : describe.skip)(
  'intake_hidden — haqiqiy Postgres (pg)',
  () => {
    let db: DataSource;
    let lifecycle: OrderLifecycleService & Row;
    let service: OrderServiceService;

    const insert = async (over: {
      hidden: boolean;
      token: string;
      batch?: string | null;
    }): Promise<string> => {
      const [row] = await db.query<Array<{ id: string }>>(
        `INSERT INTO "${SCHEMA}".orders
           (market_id, customer_id, district_id, status, source, qr_code_token,
            external_batch_token, external_batch_size, branch_id, holder_type,
            total_price, is_deleted, intake_hidden, "createdAt")
         VALUES (500, 77, 120, 'new', 'external', $1, $2, $3, 1, 'HQ',
                 100000, false, $4, $5::timestamptz)
         RETURNING id`,
        [
          over.token,
          over.batch ?? null,
          over.batch ? 2 : null,
          over.hidden,
          PRELOAD_DAY,
        ],
      );
      return String(row.id);
    };

    const read = async (id: string) => {
      const [row] = await db.query<
        Array<{ status: string; intake_hidden: boolean; createdAt: Date }>
      >(
        `SELECT status, intake_hidden, "createdAt" FROM "${SCHEMA}".orders WHERE id = $1`,
        [id],
      );
      return row;
    };

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: SCHEMA,
        entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
      });
      await db.initialize();
      await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await db.query(`CREATE SCHEMA "${SCHEMA}"`);
      await db.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');
      await db.synchronize();

      rmqSend.mockImplementation(
        (_client: unknown, pattern: { cmd: string }, payload: any) =>
          Promise.resolve(respond(pattern, payload)),
      );

      lifecycle = Object.create(OrderLifecycleService.prototype) as never;
      Object.assign(lifecycle, {
        dataSource: db,
        orderRepo: db.getRepository(Order),
        identityClient: {},
        logisticsClient: {},
        resolveReceiveBranchScope: jest.fn().mockResolvedValue(null),
        lookup: { getHqBranchId: jest.fn().mockResolvedValue('1') },
        custody: {
          createTrackingEvent: jest.fn().mockResolvedValue(undefined),
          createCustodyEvent: jest.fn().mockResolvedValue(undefined),
          toTrackingRole: jest.fn(() => 'superadmin'),
        },
        syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
        activityLog: { log: jest.fn().mockResolvedValue(undefined) },
        queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
        logger: new Logger('spec'),
      });

      service = Object.create(
        OrderServiceService.prototype,
      ) as OrderServiceService;
      Object.assign(service as object, {
        orderRepo: db.getRepository(Order),
        logger: new Logger('spec'),
      });
      jest
        .spyOn(service as never, 'enrichOrders' as never)
        .mockImplementation(((rows: Order[]) =>
          Promise.resolve(rows)) as never);
    }, 30_000);

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
        await db.destroy();
      }
    });

    beforeEach(async () => {
      await db.query(`TRUNCATE "${SCHEMA}".orders CASCADE`);
    });

    it('⭐ qabul: yashirin qator ochiladi va sanasi skan vaqtiga o‘tadi; oddiy qator sanasi saqlanadi', async () => {
      const hiddenId = await insert({ hidden: true, token: 'P-H' });
      const plainId = await insert({ hidden: false, token: 'P-V' });
      const before = Date.now();

      const res = (await lifecycle.receiveNewOrders(
        [hiddenId, plainId],
        undefined,
        SUPERADMIN,
        { scanVerified: true },
      )) as Row;

      expect(res.data.received_ids.sort()).toEqual([hiddenId, plainId].sort());
      const hidden = await read(hiddenId);
      const plain = await read(plainId);
      expect(hidden.status).toBe('received');
      expect(hidden.intake_hidden).toBe(false);
      // `now()` — tranzaksiya boshlanishi: testdan oldin emas.
      expect(new Date(hidden.createdAt).getTime()).toBeGreaterThanOrEqual(
        before - 5_000,
      );
      expect(plain.status).toBe('received');
      expect(plain.intake_hidden).toBe(false);
      expect(new Date(plain.createdAt).toISOString()).toBe(PRELOAD_DAY);
    });

    it('⭐ xodim ro‘yxati va qop soni yashirinni ko‘rmaydi; qabuldan keyin ko‘radi', async () => {
      const hiddenId = await insert({
        hidden: true,
        token: 'P-H',
        batch: 'QOP-R',
      });
      await insert({ hidden: false, token: 'P-V', batch: 'QOP-V' });

      const list = async () =>
        (await service.findAllExternal({ limit: 100 })) as unknown as {
          data: Array<{ id: string }>;
          meta: { batches: Array<{ external_batch_token: string }> };
        };

      const hiddenView = await list();
      expect(hiddenView.data.map((o) => String(o.id))).not.toContain(hiddenId);
      expect(
        hiddenView.meta.batches.map((b) => b.external_batch_token),
      ).toEqual(['QOP-V']);

      await lifecycle.receiveNewOrders([hiddenId], undefined, SUPERADMIN, {
        scanVerified: true,
      });

      const afterView = await list();
      expect(afterView.data.map((o) => String(o.id))).toContain(hiddenId);
      expect(
        afterView.meta.batches.map((b) => b.external_batch_token).sort(),
      ).toEqual(['QOP-R', 'QOP-V']);
    });
  },
);
