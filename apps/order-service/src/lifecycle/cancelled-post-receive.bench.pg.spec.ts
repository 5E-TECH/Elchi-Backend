import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import { DataSource, Logger as TypeOrmLogger } from 'typeorm';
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
 * UNUMDORLIK O'LCHOVI — bekor pochtani qabul qilish (staging 2026-12-22:
 * filial №328 dagi 150 ta bekorni 9,75 s da qabul qildi).
 *
 * Logistics `receiveCanceledPost` har buyurtma uchun `order.update_full`
 * yuboradi (8 ta parallel). Bu spec AYNAN o'sha chaqiruvni — `updateFull`
 * ni o'sha dto va requester bilan — haqiqiy Postgres'da, 8 ta parallel
 * bajaradi va vaqtni, SQL sonini, boshqa servislarga RPC sonini o'lchaydi.
 * RPC (branch / identity) — mock, kechikishi parametr (0 ms — sof servis+DB;
 * 10 ms — har RMQ hop taqlidi). Logistics↔order hop'i va gateway KIRMAYDI.
 *
 * FAQAT `ORDER_PG_TEST_URI` berilganda ishlaydi (oddiy `jest` va CI'da skip).
 * Baza migratsiya qilingan bo'lishi SHART:
 *
 *   POSTGRES_URI=… DB_SCHEMA=order_schema node -r ts-node/register \
 *     -r tsconfig-paths/register node_modules/typeorm/cli.js \
 *     migration:run -d typeorm.config.ts -t each
 *   ORDER_PG_TEST_URI=postgres://… npx jest \
 *     apps/order-service/src/lifecycle/cancelled-post-receive.bench.pg.spec.ts --runInBand
 *
 * ⚠️ FAQAT TEST BAZASIDA: yozuvlar `market_id = BENCH_MARKET` bilan va oxirida
 * o'chiriladi.
 */
const PG_URI = process.env.ORDER_PG_TEST_URI;
const describePg = PG_URI ? describe : describe.skip;

const BENCH_MARKET = '990000002';
const HQ_ID = '1';
const BRANCH_ID = '6';
const COURIER_ID = '319';
const MANAGER = { id: '578', roles: ['manager'] };
const CONCURRENCY = 8; // logistics POST_RECEIVE_UPDATE_CONCURRENCY

class CountingLogger implements TypeOrmLogger {
  count = 0;
  readonly seen = new Map<string, number>();
  logQuery(query: string) {
    this.count += 1;
    if (process.env.BENCH_SQL_DUMP) {
      const key = query
        .replace(/\s+/g, ' ')
        .replace(/\$\d+/g, '?')
        .slice(0, 260);
      this.seen.set(key, (this.seen.get(key) ?? 0) + 1);
    }
  }
  logQueryError() {}
  logQuerySlow() {}
  logSchemaBuild() {}
  logMigration() {}
  log() {}
}

async function runInPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<unknown>,
): Promise<number> {
  let next = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        try {
          await worker(item);
        } catch {
          failed += 1;
        }
      }
    }),
  );
  return failed;
}

describePg('bekor pochta qabuli — PG unumdorlik (150 / 300 ta)', () => {
  let ds: DataSource;
  let service: OrderLifecycleService;
  const sql = new CountingLogger();
  const marker = randomUUID().slice(0, 8);
  let rpcLatencyMs = 0;
  const rpcByCmd = new Map<string, number>();
  let nextPost = 9100;
  const results: Record<string, unknown> = {};

  const seedPost = async (count: number) => {
    const postId = String(nextPost++);
    const rows = await ds.query<Array<{ id: string }>>(
      `INSERT INTO order_schema.orders
         (market_id, customer_id, status, source, district_id, region_id,
          total_price, branch_id, courier_id, holder_type, holder_branch_id,
          canceled_post_id, address, comment)
       SELECT $1::bigint, 800000 + g, 'cancelled (sent)', 'internal', 12, 5,
              150000, $2::bigint, $3::bigint, 'BRANCH', $2::bigint,
              $4::bigint, 'Buxoro', $5
         FROM generate_series(1, $6::int) AS g
       RETURNING id`,
      [BENCH_MARKET, BRANCH_ID, COURIER_ID, postId, marker, count],
    );
    return { postId, ids: rows.map((r) => String(r.id)) };
  };

  const DTO = {
    status: Order_status.CANCELLED,
    branch_id: BRANCH_ID,
    courier_id: null,
    assigned_at: null,
    canceled_post_id: null,
  };
  const requesterFor = (postId: string) =>
    ({
      ...MANAGER,
      note: 'Canceled order received by branch manager',
      canceled_post_sender: {
        user_id: COURIER_ID,
        role: 'courier',
        branch_id: BRANCH_ID,
      },
      canceled_post_guard: { post_id: postId },
    }) as never;
  const hop = () =>
    rpcLatencyMs > 0
      ? new Promise((resolve) => setTimeout(resolve, rpcLatencyMs))
      : Promise.resolve();

  /**
   * ESKI yo'l: logistics har buyurtmaga alohida `order.update` (8 parallel).
   * logistics → order RMQ aylanishi `hop()` bilan taqlid qilinadi.
   */
  const receivePerOrder = async (postId: string, ids: string[]) =>
    runInPool(ids, CONCURRENCY, async (id) => {
      await hop();
      await service.updateFull(id, { ...DTO }, requesterFor(postId));
    });

  /** YANGI yo'l: 100 talik `order.update_many` (har to'plamga bitta aylanish). */
  const receiveBatched = async (postId: string, ids: string[]) => {
    let failed = 0;
    for (let start = 0; start < ids.length; start += 100) {
      await hop();
      const { results: rows } = await service.updateFullMany(
        ids.slice(start, start + 100),
        { ...DTO },
        requesterFor(postId),
      );
      failed += rows.filter((row) => !row.ok).length;
    }
    return failed;
  };

  const measure = async (
    label: string,
    count: number,
    latency: number,
    mode: 'per_order' | 'batched',
  ) => {
    rpcLatencyMs = latency;
    const { postId, ids } = await seedPost(count);
    rpcByCmd.clear();
    sql.count = 0;
    const t0 = performance.now();
    const failed =
      mode === 'batched'
        ? await receiveBatched(postId, ids)
        : await receivePerOrder(postId, ids);
    const ms = Math.round(performance.now() - t0);
    const rpc = Object.fromEntries(rpcByCmd);
    const rpcTotal = [...rpcByCmd.values()].reduce((a, b) => a + b, 0);
    const row = {
      mode,
      count,
      rpc_latency_ms: latency,
      total_ms: ms,
      per_order_ms: Math.round((ms / count) * 10) / 10,
      failed,
      sql_per_order: Math.round((sql.count / count) * 10) / 10,
      rpc_per_order: Math.round((rpcTotal / count) * 10) / 10,
      rpc,
    };
    results[label] = row;
    // eslint-disable-next-line no-console
    console.log(`[bench] ${label}`, JSON.stringify(row));
    if (process.env.BENCH_SQL_DUMP) {
      // eslint-disable-next-line no-console
      console.log(
        '[sql]\n' +
          [...sql.seen]
            .sort((x, y) => y[1] - x[1])
            .map(([q, n]) => `${n}\t${q}`)
            .join('\n'),
      );
      sql.seen.clear();
    }
    const left = await ds.query<Array<{ n: string }>>(
      `SELECT count(*)::text AS n FROM order_schema.orders
        WHERE canceled_post_id = $1::bigint`,
      [postId],
    );
    expect(left[0].n).toBe('0');
    expect(failed).toBe(0);
    return row;
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    mockRmqSend.mockImplementation(
      async (_client: unknown, pattern: { cmd: string }, payload: any) => {
        rpcByCmd.set(pattern.cmd, (rpcByCmd.get(pattern.cmd) ?? 0) + 1);
        if (rpcLatencyMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, rpcLatencyMs));
        }
        switch (pattern.cmd) {
          case 'branch.find_by_id':
            return {
              data: { id: payload?.id, name: 'TEST Filial', code: 'TF' },
            };
          case 'branch.find_hq':
            return { data: { id: HQ_ID } };
          case 'identity.user.find_by_ids':
            return {
              data: (payload?.ids ?? []).map((id: string) => ({
                id,
                name: 'TEST Kuryer',
              })),
            };
          default:
            return null;
        }
      },
    );

    ds = new DataSource({
      type: 'postgres',
      url: PG_URI,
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
      synchronize: false,
      logging: ['query'],
      logger: sql,
      extra: { max: 10 }, // prod sukuti (DB_POOL_MAX)
    });
    await ds.initialize();

    const outbox = new OutboxService(ds.getRepository(OutboxEvent));
    const notifications = new OrderNotificationService(
      outbox,
      ds.getRepository(Order),
      {} as never,
      {} as never,
      {} as never,
    );
    const custody = new OrderCustodyService(
      ds.getRepository(OrderTracking),
      ds.getRepository(OrderCustodyEvent),
      notifications,
    );
    service = new OrderLifecycleService(
      ds,
      ds.getRepository(Order),
      ds.getRepository(OrderItem),
      ds.getRepository(OrderTracking),
      ds.getRepository(OrderCustodyEvent),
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
      new ActivityLogService(ds.getRepository(ActivityLog), 'order-service'),
      { getHqBranchId: () => Promise.resolve(HQ_ID) } as never,
      custody,
      notifications,
    );

    // Isitish: ulanish puli va rejalar.
    const warm = await seedPost(16);
    await receivePerOrder(warm.postId, warm.ids);
  }, 600_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      const ids = (
        await ds.query<Array<{ id: string }>>(
          `SELECT id::text FROM order_schema.orders WHERE market_id = $1 AND comment = $2`,
          [BENCH_MARKET, marker],
        )
      ).map((r) => r.id);
      if (ids.length) {
        for (const table of ['order_tracking', 'order_custody_events']) {
          await ds.query(
            `DELETE FROM order_schema.${table} WHERE order_id = ANY($1::bigint[])`,
            [ids],
          );
        }
        await ds.query(
          `DELETE FROM order_schema.activity_logs WHERE entity_type = 'Order' AND entity_id = ANY($1::text[])`,
          [ids],
        );
        await ds.query(
          `DELETE FROM order_schema.orders WHERE id = ANY($1::bigint[])`,
          [ids],
        );
      }
      // eslint-disable-next-line no-console
      console.log('[bench] RESULTS', JSON.stringify(results, null, 2));
      await ds.destroy();
    }
  });

  // RMQ aylanishi (logistics → order va order → branch/identity) — 0, 10,
  // 50 ms. Staging'dagi 9,75 s eski yo'lda ~65 ms aylanishga to'g'ri keladi.
  const LATENCIES = (process.env.BENCH_LATENCIES ?? '0,10,50')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((x) => Number.isFinite(x) && x >= 0);
  for (const latency of LATENCIES) {
    for (const mode of ['per_order', 'batched'] as const) {
      it(`150 ta, aylanish ${latency} ms, ${mode}`, async () => {
        await measure(`150@${latency}ms ${mode}`, 150, latency, mode);
      }, 300_000);
    }
  }
  for (const mode of process.env.BENCH_SKIP_300
    ? []
    : (['per_order', 'batched'] as const)) {
    it(`300 ta, aylanish 50 ms, ${mode}`, async () => {
      await measure(`300@50ms ${mode}`, 300, 50, mode);
    }, 300_000);
  }
});
