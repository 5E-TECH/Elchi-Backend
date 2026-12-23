import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  ActivityLog,
  ActivityLogService,
  Order_status,
  OutboxEvent,
  OutboxService,
} from '@app/common';
import { OrderCustodyService } from '../custody/order-custody.service';
import { Branch } from '../entities/branch.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { Order } from '../entities/order.entity';
import { OrderNotificationService } from '../notification/order-notification.service';
import { OrderTelegramCardPublisher } from '../notification/order-telegram-card.publisher';
import { OrderLifecycleService } from './order-lifecycle.service';

const mockRmqSend = jest.fn();

jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return {
    ...actual,
    rmqSend: (...args: unknown[]) => mockRmqSend(...args),
  };
});

/**
 * To'plam yozuvi (`updateFullMany`, staging 2026-12-22: bekor pochtadan 150 ta
 * qabul 11 s) — ESKI yo'l (har buyurtma alohida `updateFull`) bilan TENGLIK,
 * haqiqiy Postgres'da (ORDER_BATCH_PG_TEST_URI bo'lmasa skip; spec o'z
 * vaqtinchalik bazasini yaratadi va o'chiradi).
 *
 * Bir xil boshlang'ich buyurtmalar ikki nusxada: biri eski yo'l bilan, biri
 * to'plam bilan o'sha zanjirdan o'tadi (jo'natish → qabul → qabul qilinmadi).
 * Keyin buyurtma qatorlari, tracking, custody, outbox (bildirishnoma, Telegram
 * kartasi, qidiruv, carrier) va jurnal — id va vaqtdan tashqari — bir xil.
 *
 * Lokal: ORDER_BATCH_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/postgres
 */
const pgUri = process.env.ORDER_BATCH_PG_TEST_URI;
// Faqat lokal Postgres: spec vaqtinchalik baza yaratib, oxirida o'chiradi.
if (pgUri && !['127.0.0.1', 'localhost'].includes(new URL(pgUri).hostname)) {
  throw new Error(
    'ORDER_BATCH_PG_TEST_URI faqat lokal Postgres bo‘lishi kerak',
  );
}
const describePg = pgUri ? describe : describe.skip;

const HQ_ID = '1';
const BRANCH_ID = '6';
const COURIER_ID = '319';
const MANAGER_ID = '578';
const REGISTRATOR_ID = '9';
const MARKET_ID = '990000003';

type Mode = 'legacy' | 'batch';
type Requester = Parameters<OrderLifecycleService['updateFull']>[2];
type Dto = Parameters<OrderLifecycleService['updateFull']>[1];

interface SeedRow {
  status: Order_status;
  branch_id: string;
  courier_id: string | null;
  holder_type: 'HQ' | 'BRANCH' | 'COURIER';
  holder_branch_id: string | null;
  holder_courier_id: string | null;
  external_id?: string | null;
}

describePg(
  'to‘plam yozuvi = eski yo‘l (bekor pochta, haqiqiy Postgres)',
  () => {
    const dbName = `spec_batch_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let admin: DataSource;
    let db: DataSource;
    let service: OrderLifecycleService;
    let nextPost = 1_900_000_001;
    const externalSync = jest.fn();

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockRmqSend.mockImplementation(
        (_client: unknown, pattern: { cmd: string }, payload: any) => {
          switch (pattern.cmd) {
            case 'branch.find_by_id':
              return Promise.resolve({
                data: {
                  id: payload?.id,
                  name: payload?.id === HQ_ID ? 'Bosh ofis' : 'TEST Filial',
                  code: 'TF',
                },
              });
            case 'branch.find_hq':
              return Promise.resolve({ data: { id: HQ_ID } });
            case 'identity.user.find_by_ids':
              return Promise.resolve({
                data: (payload?.ids ?? []).map((id: string) => ({
                  id,
                  name: `TEST Xodim ${id}`,
                })),
              });
            default:
              return Promise.resolve(null);
          }
        },
      );

      admin = new DataSource({ type: 'postgres', url: pgUri });
      await admin.initialize();
      await admin.query(`CREATE DATABASE "${dbName}"`);
      const url = new URL(pgUri as string);
      url.pathname = `/${dbName}`;
      const bootstrap = new DataSource({
        type: 'postgres',
        url: url.toString(),
      });
      await bootstrap.initialize();
      await bootstrap.query('CREATE SCHEMA order_schema');
      await bootstrap.query('CREATE SCHEMA branch_schema');
      await bootstrap.destroy();
      db = new DataSource({
        type: 'postgres',
        url: url.toString(),
        schema: 'order_schema',
        entities: [
          Order,
          OrderItem,
          OrderTracking,
          OrderCustodyEvent,
          Branch,
          OutboxEvent,
          ActivityLog,
        ],
        synchronize: true,
      });
      await db.initialize();
      // Buyurtma id'lari filial / xodim id'lari bilan adashmasin (normallash).
      await db.query(
        `SELECT setval(pg_get_serial_sequence('order_schema.orders', 'id'), 5000000)`,
      );

      const outbox = new OutboxService(db.getRepository(OutboxEvent));
      const notifications = new OrderNotificationService(
        outbox,
        db.getRepository(Order),
        {} as never,
        {} as never,
        {} as never,
      );
      const custody = new OrderCustodyService(
        db.getRepository(OrderTracking),
        db.getRepository(OrderCustodyEvent),
        notifications,
        new OrderTelegramCardPublisher(outbox, db.getRepository(Order)),
      );
      service = new OrderLifecycleService(
        db,
        db.getRepository(Order),
        db.getRepository(OrderItem),
        db.getRepository(OrderTracking),
        db.getRepository(OrderCustodyEvent),
        {} as never,
        {} as never,
        {} as never,
        {} as never, // IDENTITY (rmqSend mock)
        {} as never, // LOGISTICS
        {} as never, // FINANCE
        {} as never, // INTEGRATION
        {} as never, // BRANCH (rmqSend mock)
        {} as never, // FILE
        outbox,
        new ActivityLogService(db.getRepository(ActivityLog), 'order-service'),
        { getHqBranchId: () => Promise.resolve(HQ_ID) } as never,
        custody,
        notifications,
      );
      // Hamkor sinxroni (tranzaksiyadan keyin, fire-and-forget) — chaqiruvlar
      // solishtiriladi.
      jest
        .spyOn(service as any, 'queueExternalStatusSync')
        .mockImplementation((...args: unknown[]) => {
          externalSync(...args);
          return Promise.resolve();
        });
    }, 120_000);

    afterAll(async () => {
      if (db?.isInitialized) await db.destroy();
      if (admin?.isInitialized) {
        await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        await admin.destroy();
      }
    });

    const seed = async (rows: SeedRow[]): Promise<string[]> => {
      const ids: string[] = [];
      for (const [index, row] of rows.entries()) {
        const inserted = await db.query<Array<{ id: string }>>(
          `INSERT INTO order_schema.orders
           (market_id, customer_id, status, source, district_id, region_id,
            total_price, branch_id, courier_id, holder_type, holder_branch_id,
            holder_courier_id, address, comment, external_id, home_branch_id)
         VALUES ($1, $2, $3, $4, 12, 5, 150000, $5, $6, $7, $8, $9,
                 'Buxoro', 'TEST to''plam', $10, $5)
         RETURNING id::text AS id`,
          [
            MARKET_ID,
            String(800001 + index),
            row.status,
            row.external_id ? 'external' : 'internal',
            row.branch_id,
            row.courier_id,
            row.holder_type,
            row.holder_branch_id,
            row.holder_courier_id,
            row.external_id ?? null,
          ],
        );
        ids.push(inserted[0].id);
      }
      return ids;
    };

    const orderRows = async (ids: string[]) =>
      db.query<Array<Record<string, unknown>>>(
        `SELECT * FROM order_schema.orders WHERE id = ANY($1::bigint[]) ORDER BY id`,
        [ids],
      );

    /** Bitta qadam: eski yo'l (to'plamsiz) yoki to'plam. */
    const step = async (
      mode: Mode,
      ids: string[],
      dto: Dto,
      requester: Requester,
      perOrder?: Record<string, { canceled_send_guard: unknown }>,
    ) => {
      const canBatch = jest.spyOn(service as any, 'canBatchUpdate');
      if (mode === 'legacy') canBatch.mockReturnValue(false);
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      try {
        const { results } = await service.updateFullMany(
          ids,
          dto,
          requester,
          perOrder as never,
        );
        if (mode === 'batch') {
          // To'plam haqiqatan ishladi — eski yo'lga qaytilmadi.
          expect(warn.mock.calls.map(([m]) => String(m))).not.toEqual(
            expect.arrayContaining([
              expect.stringContaining("to'plam yozilmadi"),
            ]),
          );
        }
        return results;
      } finally {
        canBatch.mockRestore();
        warn.mockRestore();
      }
    };

    const sendGuards = async (ids: string[]) =>
      Object.fromEntries(
        (await orderRows(ids)).map((row) => [
          String(row.id),
          {
            canceled_send_guard: {
              status: row.status,
              canceled_post_id: row.canceled_post_id ?? null,
              holder_type: row.holder_type ?? null,
              holder_courier_id: row.holder_courier_id ?? null,
              holder_branch_id: row.holder_branch_id ?? null,
            },
          },
        ]),
      );

    /** Zanjir: jo'natish → qabul (qisman) → qabul qilinmaganlar qaytadi. */
    interface Chain {
      seed: SeedRow[];
      sender: { id: string; roles: string[]; note: string };
      target: string;
      receiver: { id: string; roles: string[]; note: string; byHq: boolean };
      senderMeta: { user_id: string; role: string; branch_id: string };
      returnTo: { branch_id: string; courier_id: string | null; note: string };
      receiveCount: number;
    }

    const runChain = async (mode: Mode, chain: Chain, postId: string) => {
      const ids = await seed(chain.seed);
      const results: unknown[] = [];
      results.push(
        await step(
          mode,
          ids,
          {
            canceled_post_id: postId,
            status: Order_status.CANCELLED_SENT,
            branch_id: chain.target,
            courier_id: null,
            assigned_at: null,
          },
          {
            id: chain.sender.id,
            roles: chain.sender.roles,
            note: chain.sender.note,
          },
          await sendGuards(ids),
        ),
      );
      const received = ids.slice(0, chain.receiveCount);
      const unreceived = ids.slice(chain.receiveCount);
      results.push(
        await step(
          mode,
          // Yo'q buyurtma va boshqa pochtadagi buyurtma — ikkala yo'lda ham rad.
          [...received, '4999999'],
          {
            status: Order_status.CANCELLED,
            branch_id: chain.target,
            courier_id: null,
            assigned_at: null,
            canceled_post_id: null,
          },
          {
            id: chain.receiver.id,
            roles: chain.receiver.roles,
            note: chain.receiver.note,
            canceled_post_sender: chain.senderMeta,
            canceled_post_guard: { post_id: postId },
          },
        ),
      );
      results.push(
        await step(
          mode,
          [...unreceived, received[0]],
          {
            status: Order_status.CANCELLED,
            branch_id: chain.returnTo.branch_id,
            courier_id: chain.returnTo.courier_id,
            assigned_at: null,
            canceled_post_id: null,
          },
          {
            id: chain.receiver.id,
            roles: chain.receiver.roles,
            note: chain.returnTo.note,
            canceled_post_guard: { post_id: postId },
            canceled_post_unreceived: {
              post_id: postId,
              by_hq: chain.receiver.byHq,
              by_branch_id: chain.target,
              by_branch_name: chain.receiver.byHq ? null : 'TEST Filial',
              to_branch_name: chain.returnTo.courier_id ? null : 'TEST Filial',
            },
          },
        ),
      );
      return { ids, results };
    };

    /** Id → `#k`, vaqt → `<t>`; jadval id'lari va avtomatik vaqtlar olib tashlanadi. */
    const normalize = (value: unknown, ids: string[]): unknown => {
      let text = JSON.stringify(value);
      ids.forEach((id, index) => {
        text = text
          .split(`EL-${Number(id) + 100000}`)
          .join(`EL-#${index}`)
          .replace(new RegExp(`(?<![0-9])${id}(?![0-9])`, 'g'), `#${index}`);
      });
      text = text.replace(
        /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})/g,
        '<t>',
      );
      return JSON.parse(text);
    };

    const drop = (row: Record<string, unknown>, keys: string[]) =>
      Object.fromEntries(
        Object.entries(row).filter(([key]) => !keys.includes(key)),
      );

    const snapshot = async (ids: string[], outboxFrom: number) => {
      const orders = (await orderRows(ids)).map((row) =>
        drop(row, ['id', 'createdAt', 'updatedAt']),
      );
      const tracking = (
        await db.query<Array<Record<string, unknown>>>(
          `SELECT * FROM order_schema.order_tracking t
          WHERE order_id = ANY($1::bigint[])
          ORDER BY order_id, created_at,
                   (to_jsonb(t) - 'id' - 'created_at')::text`,
          [ids],
        )
      ).map((row) => drop(row, ['id', 'created_at']));
      const custody = (
        await db.query<Array<Record<string, unknown>>>(
          `SELECT * FROM order_schema.order_custody_events t
          WHERE order_id = ANY($1::bigint[])
          ORDER BY order_id, created_at,
                   (to_jsonb(t) - 'id' - 'created_at')::text`,
          [ids],
        )
      ).map((row) => drop(row, ['id', 'created_at']));
      const outbox = (
        await db.query<Array<Record<string, unknown>>>(
          `SELECT target, pattern, payload, status, attempts
           FROM order_schema.outbox_events WHERE id > $1 ORDER BY id`,
          [outboxFrom],
        )
      ).filter((row) => {
        const text = JSON.stringify(row.payload);
        return ids.some((id) =>
          new RegExp(`(?<![0-9])${id}(?![0-9])`).test(text),
        );
      });
      const activity = (
        await db.query<Array<Record<string, unknown>>>(
          `SELECT * FROM order_schema.activity_logs
          WHERE entity_type = 'Order' AND entity_id = ANY($1::text[])
          ORDER BY entity_id::bigint, id`,
          [ids],
        )
      ).map((row) => drop(row, ['id', 'created_at']));
      // Eski yo'l 8 yo'lakda parallel — buyurtmalar orasidagi navbat har xil;
      // buyurtma ichidagi hodisalar tartibi saqlanadi (barqaror saralash).
      const orderOf = (row: Record<string, unknown>) => {
        const payload = (row.payload ?? {}) as Record<string, unknown>;
        const raw = payload.order_id ?? payload.sourceId;
        const ref =
          typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
        const index = ids.indexOf(ref);
        return index < 0 ? Number.MAX_SAFE_INTEGER : index;
      };
      const outboxByOrder = outbox
        .map((row, position) => ({ row, position }))
        .sort(
          (a, b) => orderOf(a.row) - orderOf(b.row) || a.position - b.position,
        )
        .map(({ row }) => ({
          ...row,
          payload: drop(row.payload as Record<string, unknown>, ['request_id']),
        }));
      return normalize(
        { orders, tracking, custody, outbox: outboxByOrder, activity },
        ids,
      );
    };

    const maxOutboxId = async () =>
      Number(
        (
          await db.query<Array<{ id: string | null }>>(
            `SELECT max(id)::text AS id FROM order_schema.outbox_events`,
          )
        )[0].id ?? 0,
      );

    const compare = async (chain: Chain) => {
      // Ikkala yo'lda bir xil pochta raqami — qatorlar to'g'ridan-to'g'ri solishtiriladi.
      const postId = String(nextPost++);
      const outboxLegacy = await maxOutboxId();
      externalSync.mockClear();
      const legacy = await runChain('legacy', chain, postId);
      const legacySync = normalize(
        externalSync.mock.calls.map(([order, ...rest]) => [
          (order as Order).id,
          ...rest,
        ]),
        legacy.ids,
      );
      const legacySnap = await snapshot(legacy.ids, outboxLegacy);

      const outboxBatch = await maxOutboxId();
      externalSync.mockClear();
      const batch = await runChain('batch', chain, postId);
      const batchSync = normalize(
        externalSync.mock.calls.map(([order, ...rest]) => [
          (order as Order).id,
          ...rest,
        ]),
        batch.ids,
      );
      const batchSnap = await snapshot(batch.ids, outboxBatch);

      expect(normalize(batch.results, batch.ids)).toEqual(
        normalize(legacy.results, legacy.ids),
      );
      expect(batchSnap).toEqual(legacySnap);
      // Hamkor sinxroni — har buyurtmaga bir xil chaqiruv (navbat parallel yo'lda har xil).
      const sorted = (calls: unknown) =>
        (calls as unknown[]).map((call) => JSON.stringify(call)).sort();
      expect(sorted(batchSync)).toEqual(sorted(legacySync));
      return { legacySnap, legacy };
    };

    const atCourier = (branchId: string, external?: string): SeedRow => ({
      status: Order_status.CANCELLED,
      branch_id: branchId,
      courier_id: COURIER_ID,
      holder_type: 'COURIER',
      holder_branch_id: branchId,
      holder_courier_id: COURIER_ID,
      external_id: external ?? null,
    });

    it('kuryer → Bosh ofis: jo‘natish, qisman qabul, qolgani kuryerga', async () => {
      const { legacySnap, legacy } = await compare({
        seed: [
          atCourier(HQ_ID),
          atCourier(HQ_ID, 'SITE-1'),
          atCourier(HQ_ID),
          atCourier(HQ_ID),
          atCourier(HQ_ID),
        ],
        sender: {
          id: COURIER_ID,
          roles: ['courier'],
          note: 'Canceled post created',
        },
        target: HQ_ID,
        receiver: {
          id: REGISTRATOR_ID,
          roles: ['registrator'],
          note: 'Canceled order received by HQ and held for market handover',
          byHq: true,
        },
        senderMeta: { user_id: COURIER_ID, role: 'courier', branch_id: HQ_ID },
        returnTo: {
          branch_id: HQ_ID,
          courier_id: COURIER_ID,
          note: 'Canceled order not received, returned to courier',
        },
        receiveCount: 3,
      });
      // Natija mazmunli: 3 tasi HQ'da, 2 tasi kuryerga qaytdi, rad etilganlar bor.
      const snap = legacySnap as { orders: Array<Record<string, unknown>> };
      expect(snap.orders.map((row) => row.holder_type)).toEqual([
        'HQ',
        'HQ',
        'HQ',
        'COURIER',
        'COURIER',
      ]);
      expect(
        normalize(legacy.results, legacy.ids) as Array<
          Array<{ ok: boolean; error?: { statusCode: number } }>
        >,
      ).toEqual([
        expect.arrayContaining([expect.objectContaining({ ok: true })]),
        expect.arrayContaining([
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ statusCode: 404 }),
          }),
        ]),
        expect.arrayContaining([
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ statusCode: 409 }),
          }),
        ]),
      ]);
    }, 120_000);

    it('filial → Bosh ofis: jo‘natish, qisman qabul, qolgani filialga', async () => {
      const atBranch: SeedRow = {
        status: Order_status.CANCELLED,
        branch_id: BRANCH_ID,
        courier_id: null,
        holder_type: 'BRANCH',
        holder_branch_id: BRANCH_ID,
        holder_courier_id: null,
      };
      await compare({
        seed: [atBranch, atBranch, atBranch, atBranch],
        sender: {
          id: MANAGER_ID,
          roles: ['manager'],
          note: 'Branch canceled post sent to HQ',
        },
        target: HQ_ID,
        receiver: {
          id: REGISTRATOR_ID,
          roles: ['registrator'],
          note: 'Canceled order received by HQ and held for market handover',
          byHq: true,
        },
        senderMeta: {
          user_id: MANAGER_ID,
          role: 'manager',
          branch_id: BRANCH_ID,
        },
        returnTo: {
          branch_id: BRANCH_ID,
          courier_id: null,
          note: 'Canceled order not received, returned to sender branch',
        },
        receiveCount: 2,
      });
    }, 120_000);

    it('kuryer → filial menejeri: jo‘natish, qisman qabul, qolgani kuryerga', async () => {
      await compare({
        seed: [
          atCourier(BRANCH_ID),
          atCourier(BRANCH_ID),
          atCourier(BRANCH_ID),
        ],
        sender: {
          id: COURIER_ID,
          roles: ['courier'],
          note: 'Canceled post created',
        },
        target: BRANCH_ID,
        receiver: {
          id: MANAGER_ID,
          roles: ['manager'],
          note: 'Canceled order received by branch manager',
          byHq: false,
        },
        senderMeta: {
          user_id: COURIER_ID,
          role: 'courier',
          branch_id: BRANCH_ID,
        },
        returnTo: {
          branch_id: BRANCH_ID,
          courier_id: COURIER_ID,
          note: 'Canceled order not received, returned to courier',
        },
        receiveCount: 2,
      });
    }, 120_000);

    it('150 ta: bitta UPDATE va ko‘p qatorli INSERT, hammasi yoziladi', async () => {
      const ids = await seed(
        Array.from({ length: 150 }, () => atCourier(HQ_ID)),
      );
      const postId = String(nextPost++);
      const send = await step(
        'batch',
        ids,
        {
          canceled_post_id: postId,
          status: Order_status.CANCELLED_SENT,
          branch_id: HQ_ID,
          courier_id: null,
          assigned_at: null,
        },
        { id: COURIER_ID, roles: ['courier'], note: 'Canceled post created' },
        await sendGuards(ids),
      );
      expect(send.every((row) => row.ok)).toBe(true);
      const receive = await step(
        'batch',
        ids,
        {
          status: Order_status.CANCELLED,
          branch_id: HQ_ID,
          courier_id: null,
          assigned_at: null,
          canceled_post_id: null,
        },
        {
          id: REGISTRATOR_ID,
          roles: ['registrator'],
          note: 'Canceled order received by HQ and held for market handover',
          canceled_post_sender: {
            user_id: COURIER_ID,
            role: 'courier',
            branch_id: HQ_ID,
          },
          canceled_post_guard: { post_id: postId },
        },
      );
      expect(receive.every((row) => row.ok)).toBe(true);
      const left = await db.query<Array<{ n: string }>>(
        `SELECT count(*)::text AS n FROM order_schema.orders
        WHERE id = ANY($1::bigint[]) AND (status <> 'cancelled' OR holder_type <> 'HQ')`,
        [ids],
      );
      expect(left[0].n).toBe('0');
    }, 120_000);
  },
);
