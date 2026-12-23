import { RpcException } from '@nestjs/microservices';
import { of, throwError, timer } from 'rxjs';
import { map } from 'rxjs/operators';
import { Order_status, Post_status } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';
import {
  expandUpdateMany,
  isUpdateManyCmd,
  routeUpdateMany,
} from './testing/order-update-many.mock';

/**
 * Bekor pochtani ommaviy qabul qilish va ro'yxatlari (ega 2026-12-19: «bir
 * martada jo'natishda ko'p xatoliklar», «rad etilgan pochta kuryer o'zida
 * ko'rinmayapti»). Xotiradagi order-service + pochta jadvali; HQ = '1',
 * filial = '10', kuryer = '7', menejer = '8'.
 */
type Row = Record<string, any>;

const order = (id: string, over: Row = {}): Row => ({
  id,
  status: Order_status.CANCELLED_SENT,
  canceled_post_id: '55',
  total_price: 10_000,
  region_id: '14',
  branch_id: '10',
  holder_type: 'BRANCH',
  holder_branch_id: '10',
  ...over,
});
const courierPost = (over: Row = {}): Row => ({
  id: '55',
  courier_id: '7',
  branch_id: '10',
  source_branch_id: '10',
  region_id: '14',
  status: Post_status.CANCELED,
  order_quantity: 0,
  post_total_price: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});
const manager10 = { id: '8', roles: ['manager'], branch_id: '10' };
const admin = { id: '1', roles: ['admin'] };
const courier7 = { id: '7', roles: ['courier'], branch_id: '10' };

function setup(options: {
  posts: Row[];
  orders: Row[];
  /** order.update javobi shuncha ms kechikadi. */
  updateDelayMs?: number;
  updateErrors?: Record<string, unknown>;
  /** Xato qaytadi, lekin yozuv o'tgan (timeout). */
  appliedDespiteError?: string[];
  totalsDown?: boolean;
  /** `LogisticsNotificationService` o'rnida (9-argument). */
  notifier?: unknown;
}) {
  const orders = new Map(options.orders.map((row) => [String(row.id), row]));
  const posts = new Map(options.posts.map((row) => [String(row.id), row]));
  let nextId = 900;
  let inFlight = 0;
  let peak = 0;
  const updates: Row[] = [];
  const orderClient: { send: jest.Mock } = {
    send: jest.fn((pattern: { cmd: string }, payload: Row): unknown => {
      if (isUpdateManyCmd(pattern.cmd)) {
        return expandUpdateMany(orderClient.send, payload as never);
      }
      if (pattern.cmd === 'order.find_all') {
        const query = payload.query as Row;
        const ids = query.search_order_ids as string[] | undefined;
        const rows = [...orders.values()].filter(
          (row) =>
            (!ids || ids.includes(String(row.id))) &&
            (query.canceled_post_id === undefined ||
              String(row.canceled_post_id) ===
                String(query.canceled_post_id)) &&
            (query.status === undefined || row.status === query.status),
        );
        return of({ data: { data: rows.map((row) => ({ ...row })) } });
      }
      if (pattern.cmd === 'order.post_totals') {
        if (options.totalsDown) return throwError(() => new Error('down'));
        const byPost = new Map<string, Row>();
        for (const row of orders.values()) {
          if (row.status !== Order_status.CANCELLED_SENT) continue;
          const id = String(row.canceled_post_id);
          if (!(payload.post_ids as string[]).includes(id)) continue;
          const entry = byPost.get(id) ?? { post_id: id, count: 0, total: 0 };
          entry.count += 1;
          entry.total += row.total_price;
          byPost.set(id, entry);
        }
        return of({ data: [...byPost.values()] });
      }
      if (pattern.cmd === 'order.update') {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return timer(options.updateDelayMs ?? 0).pipe(
          map(() => {
            inFlight -= 1;
            const id = String(payload.id);
            const row = orders.get(id)!;
            const guard = payload.requester?.canceled_post_guard as
              { post_id: string } | undefined;
            if (
              guard &&
              (row.status !== Order_status.CANCELLED_SENT ||
                String(row.canceled_post_id) !== guard.post_id)
            ) {
              throw new RpcException({
                statusCode: 409,
                message: `Buyurtma #${id} holati o'zgardi`,
                reason: 'canceled_post_conflict',
              });
            }
            const error = options.updateErrors?.[id];
            if (error && !options.appliedDespiteError?.includes(id)) {
              throw error as Error;
            }
            const toHq = payload.dto.branch_id === '1';
            Object.assign(row, payload.dto, {
              holder_type: payload.dto.courier_id
                ? 'COURIER'
                : toHq
                  ? 'HQ'
                  : 'BRANCH',
              holder_branch_id: toHq ? null : payload.dto.branch_id,
            });
            updates.push(payload);
            if (error) throw error as Error;
            return { statusCode: 200 };
          }),
        );
      }
      return of({});
    }),
  };
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, expected]) => {
      const actual = row[key];
      if (
        expected !== null &&
        typeof expected === 'object' &&
        '_type' in expected
      ) {
        const operator = expected as { type: string; value: unknown };
        if (operator.type === 'isNull') return actual == null;
        // SQL kabi: NULL <> x — rost emas.
        if (operator.type === 'not') {
          return actual != null && String(actual) !== String(operator.value);
        }
        if (operator.type === 'in') {
          return (operator.value as unknown[])
            .map(String)
            .includes(String(actual));
        }
        if (operator.type === 'moreThanOrEqual') {
          return new Date(actual as Date) >= (operator.value as Date);
        }
        return false;
      }
      return String(actual) === String(expected);
    });
  const select = (where: Row | Row[]) =>
    [...posts.values()].filter((row) =>
      (Array.isArray(where) ? where : [where]).some((part) =>
        matches(row, part),
      ),
    );
  // Bitta haqiqiy navbat: advisory qulf kabi ketma-ket.
  const postRepo = {
    find: jest.fn(({ where }: { where: Row | Row[] }) =>
      Promise.resolve(select(where).map((row) => ({ ...row }))),
    ),
    findOne: jest.fn(({ where }: { where: Row }) => {
      const [row] = select(where);
      return Promise.resolve(row ? { ...row } : null);
    }),
    create: jest.fn((row: Row) => ({ ...row })),
    save: jest.fn((row: Row) => {
      const id = String(row.id ?? nextId++);
      const saved = {
        createdAt: new Date(),
        updatedAt: new Date(),
        ...posts.get(id),
        ...row,
        id,
      };
      posts.set(id, saved);
      return Promise.resolve({ ...saved });
    }),
    delete: jest.fn(({ id }: { id: string }) => {
      posts.delete(String(id));
      return Promise.resolve();
    }),
    manager: {
      transaction: jest.fn((run: (manager: unknown) => unknown) =>
        run({ query: jest.fn().mockResolvedValue([]) }),
      ),
    },
  };
  const BRANCH_BY_USER: Record<string, Row> = {
    '7': {
      branch_id: '10',
      role: 'COURIER',
      branch: { id: '10', name: 'Navoiy' },
    },
    '8': {
      branch_id: '10',
      role: 'MANAGER',
      branch: { id: '10', name: 'Navoiy' },
    },
  };
  const branchClient = {
    send: jest.fn((pattern: { cmd: string }, payload: Row) => {
      switch (pattern.cmd) {
        case 'branch.find_hq':
          return of({ data: { id: '1', name: 'Bosh ofis', type: 'HQ' } });
        case 'branch.user.find_by_user':
          return of({ data: BRANCH_BY_USER[String(payload.user_id)] ?? null });
        case 'branch.user.find_by_user_ids':
          return of({
            data: (payload.user_ids as string[]).map((id) => ({
              user_id: id,
              branch: BRANCH_BY_USER[id]?.branch ?? null,
            })),
          });
        case 'branch.user.find_by_branch':
          return of({ data: [{ user_id: '8', role: 'MANAGER' }] });
        case 'branch.find_by_id':
          return of({
            data: {
              id: String(payload.id),
              name: String(payload.id) === '1' ? 'Bosh ofis' : 'Navoiy',
            },
          });
        default:
          return of({ data: null });
      }
    }),
  };
  const identityClient = {
    send: jest.fn((pattern: { cmd: string }, payload: Row) =>
      of({
        data:
          pattern.cmd === 'identity.user.summary_by_ids'
            ? (payload.ids as string[]).map((id) => ({
                id,
                name: `user-${id}`,
                role: id === '7' ? 'courier' : 'manager',
              }))
            : [],
      }),
    ),
  };
  const service = new LogisticsServiceService(
    postRepo as any,
    {} as any,
    {} as any,
    routeUpdateMany(orderClient) as any,
    branchClient as any,
    identityClient as any,
    { send: jest.fn(() => of({})) } as any,
    { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    options.notifier as any,
  );
  return {
    service,
    orders,
    posts,
    updates,
    postRepo,
    orderClient,
    peak: () => peak,
  };
}

const rejection = async (promise: Promise<unknown>): Promise<Row> => {
  try {
    await promise;
  } catch (error) {
    return (error as RpcException).getError() as Row;
  }
  throw new Error('rad javobi kutilgan edi');
};

describe('receiveCanceledPost — ommaviy qabul', () => {
  const hundred = () =>
    Array.from({ length: 100 }, (_, index) => order(String(index + 1)));

  it('⭐ 100 ta buyurtma: 8 tadan parallel, pochta yopiladi, hisobi to‘g‘ri', async () => {
    const ctx = setup({
      posts: [courierPost({ order_quantity: 100, post_total_price: 1e6 })],
      orders: hundred(),
      updateDelayMs: 5,
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: hundred().map((row) => String(row.id)),
    });

    expect(res.data.order_ids).toHaveLength(100);
    expect(res.data).toMatchObject({
      failed: [],
      remaining_order_ids: [],
      post_closed: true,
      post_status: Post_status.CANCELED_RECEIVED,
    });
    expect(ctx.peak()).toBe(8);
    expect(ctx.posts.get('55')).toMatchObject({
      order_quantity: 100,
      post_total_price: 1e6,
    });
  });

  it('⭐ qayta bosish (504 dan keyin) — 200, hech narsa qayta yozilmaydi', async () => {
    const ctx = setup({
      posts: [courierPost({ order_quantity: 2, post_total_price: 20_000 })],
      orders: [order('1'), order('2')],
    });
    const dto = { order_ids: ['1', '2'] };

    await ctx.service.receiveCanceledPost(manager10, '55', dto);
    const again: any = await ctx.service.receiveCanceledPost(
      manager10,
      '55',
      dto,
    );

    expect(again.statusCode).toBe(200);
    expect(again.data).toMatchObject({
      order_ids: [],
      already_received_order_ids: ['1', '2'],
      failed: [],
      post_closed: true,
    });
    expect(ctx.updates).toHaveLength(2);
  });

  it('⭐ ikki xodim bir vaqtda — ikkinchisi kutadi va «allaqachon» oladi', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [order('1'), order('2'), order('3')],
      updateDelayMs: 5,
    });
    const dto = { order_ids: ['1', '2', '3'] };

    const [first, second]: any[] = await Promise.all([
      ctx.service.receiveCanceledPost(manager10, '55', dto),
      ctx.service.receiveCanceledPost(manager10, '55', dto),
    ]);

    expect(first.data.order_ids).toEqual(['1', '2', '3']);
    expect(second.data.order_ids).toEqual([]);
    expect(second.data.already_received_order_ids).toEqual(['1', '2', '3']);
    expect(ctx.updates).toHaveLength(3);
  });

  it('⭐ bittasi yozilmasa — qolganlari qabul, pochta ochiq, sababi javobda', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [order('1'), order('2'), order('3')],
      updateErrors: {
        '2': new RpcException({ statusCode: 500, message: 'Buyurtma band' }),
      },
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1', '2', '3'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1', '3'],
      remaining_order_ids: ['2'],
      returned_order_ids: [],
      post_closed: false,
      failed: [
        { order_id: '2', reason: 'update_failed', message: 'Buyurtma band' },
      ],
    });
    expect(ctx.posts.get('55')?.status).toBe(Post_status.CANCELED);
  });

  it('javob kechikdi, lekin yozuv o‘tgan — qabul qilingan hisoblanadi', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [order('1'), order('2')],
      updateErrors: { '2': new Error('Timeout has occurred') },
      appliedDespiteError: ['2'],
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1', '2'],
    });

    expect(res.data).toMatchObject({ failed: [], post_closed: true });
    expect([...res.data.order_ids].sort()).toEqual(['1', '2']);
  });

  it('⭐ `return_order_ids` — faqat shular kuryerga, qolgani pochtada kutadi', async () => {
    const ctx = setup({
      posts: [courierPost({ order_quantity: 3, post_total_price: 30_000 })],
      orders: [order('1'), order('2'), order('3')],
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1'],
      return_order_ids: ['2'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1'],
      returned_order_ids: ['2'],
      remaining_order_ids: ['3'],
      post_closed: false,
    });
    // Kuryerning oddiy bekor ro'yxatida, yangi pochta ochilmaydi.
    expect(ctx.orders.get('2')).toMatchObject({
      status: Order_status.CANCELLED,
      holder_type: 'COURIER',
      courier_id: '7',
      canceled_post_id: null,
    });
    expect([...ctx.posts.keys()]).toEqual(['55']);
    expect(ctx.posts.get('55')).toMatchObject({
      order_quantity: 2,
      unreceived_orders: [{ order_id: '2', at: expect.any(String) }],
    });
    expect(ctx.orders.get('3')?.canceled_post_id).toBe('55');

    // Bo'sh ro'yxat — hech kim qaytmaydi.
    const rest: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['3'],
      return_order_ids: [],
    });
    expect(rest.data).toMatchObject({
      order_ids: ['3'],
      returned_order_ids: [],
      post_closed: true,
    });
  });

  it('qaytarish yozilmasa — buyurtma yopilgan pochtada qolib ketmaydi', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [order('1'), order('2')],
      updateErrors: {
        '2': new RpcException({ statusCode: 500, message: 'band' }),
      },
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1'],
      remaining_order_ids: ['2'],
      post_closed: false,
    });
    expect(ctx.posts.get('55')?.status).toBe(Post_status.CANCELED);
  });

  it('begona buyurtma — 400, sababi va raqami bilan; hech narsa yozilmaydi', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [order('1'), order('9', { canceled_post_id: '70' })],
    });

    const error = await rejection(
      ctx.service.receiveCanceledPost(manager10, '55', { order_ids: ['9'] }),
    );

    expect(error.statusCode).toBe(400);
    expect(error.data).toMatchObject({
      reason: 'not_in_post',
      details: { skipped: [{ order_id: '9', reason: 'not_in_post' }] },
    });
    expect(ctx.updates).toHaveLength(0);
  });

  it('⭐ faqat qaytarish belgilangan, biri ham shu pochtada emas — 400, «allaqachon qabul qilingan» emas', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [order('1'), order('9', { canceled_post_id: '70' })],
    });

    const error = await rejection(
      ctx.service.receiveCanceledPost(manager10, '55', {
        order_ids: [],
        return_order_ids: ['9'],
      }),
    );

    expect(error).toMatchObject({
      statusCode: 400,
      data: { reason: 'not_in_post' },
    });
    expect(ctx.updates).toHaveLength(0);
  });

  it('⭐ biri avval qabul qilingan, boshqasi yozilmadi — xabar yozilmaganini aytadi', async () => {
    const ctx = setup({
      posts: [courierPost()],
      orders: [
        order('1', { status: Order_status.CANCELLED, canceled_post_id: null }),
        order('2'),
      ],
      updateErrors: {
        '2': new RpcException({ statusCode: 500, message: 'band' }),
      },
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1', '2'],
      return_order_ids: [],
    });

    expect(res.data).toMatchObject({
      order_ids: [],
      already_received_order_ids: ['1'],
      failed: [{ order_id: '2' }],
    });
    expect(res.message).toBe("1 tasini qabul qilib bo'lmadi");
  });

  it('⭐ yopilgan pochtaga kechikib tushgan buyurtma ham qabul qilinadi; tanlanmagani kuryerga qaytmaydi', async () => {
    const ctx = setup({
      posts: [
        courierPost({
          status: Post_status.CANCELED_RECEIVED,
          order_quantity: 5,
        }),
      ],
      orders: [order('1'), order('2')],
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1'],
      returned_order_ids: [],
    });
    expect(ctx.orders.get('1')).toMatchObject({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
    });
    expect(ctx.orders.get('2')).toMatchObject({ canceled_post_id: '55' });
    expect(ctx.posts.get('55')).toMatchObject({
      status: Post_status.CANCELED_RECEIVED,
      order_quantity: 5,
    });
  });
});

/**
 * Ega 2026-12-20: «bosh ofis unga kelgan buyurtmalarni skanerlab qabul qildi va
 * qolgani xuddi BeePost'ga o'xshab kuryer bekor buyurtmalarida qaytadan paydo
 * bo'lib qolishi kerak … kuryerlar qachon qaysi bekor buyurtma qabul
 * qilinmaganini o'zlari ko'rib turishi kerak».
 */
describe('Bosh ofis qabuli — kelmagani jo‘natuvchiga qaytadi', () => {
  const atHq = (id: string): Row =>
    order(id, { branch_id: '1', holder_type: 'HQ', holder_branch_id: null });
  const hqCourierPost = (over: Row = {}): Row =>
    courierPost({
      branch_id: '1',
      source_branch_id: '1',
      order_quantity: 3,
      post_total_price: 30_000,
      ...over,
    });
  const managerPost = (over: Row = {}): Row =>
    courierPost({
      courier_id: '8',
      branch_id: '1',
      source_branch_id: '10',
      order_quantity: 3,
      post_total_price: 30_000,
      ...over,
    });
  const three = () => [atHq('1'), atHq('2'), atHq('3')];

  it('⭐ kuryer pochtasi: 2 tasi qabul, 1 tasi kuryer bekorlariga qaytadi, pochta yopiladi va izi qoladi', async () => {
    const ctx = setup({ posts: [hqCourierPost()], orders: three() });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1', '2'],
      return_order_ids: ['3'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1', '2'],
      returned_order_ids: ['3'],
      returned_to: 'COURIER',
      remaining_order_ids: [],
      failed: [],
      post_closed: true,
    });
    expect(res.message).toBe(
      '2 ta buyurtma qabul qilindi, 1 tasi qabul qilinmadi — kuryerga qaytdi',
    );
    expect(ctx.orders.get('3')).toMatchObject({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
      holder_type: 'COURIER',
      courier_id: '7',
    });
    const release = ctx.updates.find((row) => row.id === '3');
    expect(release?.requester).toMatchObject({
      canceled_post_guard: { post_id: '55' },
      canceled_post_unreceived: {
        post_id: '55',
        by_hq: true,
        by_branch_id: '1',
      },
    });
    // Qabul qilinganlarida bu belgi yo'q.
    expect(
      ctx.updates.find((row) => row.id === '1')?.requester
        .canceled_post_unreceived,
    ).toBeUndefined();
    expect(ctx.posts.get('55')).toMatchObject({
      status: Post_status.CANCELED_RECEIVED,
      order_quantity: 2,
      unreceived_orders: [{ order_id: '3', at: expect.any(String) }],
    });
  });

  it('⭐ filial pochtasi: kelmagani jo‘natgan FILIAL ro‘yxatiga qaytadi, menejer kuryer bo‘lib yozilmaydi', async () => {
    const ctx = setup({ posts: [managerPost()], orders: three() });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1'],
      return_order_ids: ['2', '3'],
    });

    expect(res.data).toMatchObject({
      returned_order_ids: ['2', '3'],
      returned_to: 'BRANCH',
      post_closed: true,
    });
    expect(ctx.orders.get('2')).toMatchObject({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
      holder_type: 'BRANCH',
      holder_branch_id: '10',
      courier_id: null,
    });
  });

  it('⭐ hech biri kelmadi (`order_ids: []`) — hammasi qaytadi, pochta 0 ta bilan yopiladi', async () => {
    const ctx = setup({ posts: [managerPost()], orders: three() });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: [],
      return_order_ids: ['1', '2', '3'],
    });

    expect(res.data).toMatchObject({
      order_ids: [],
      returned_order_ids: ['1', '2', '3'],
      post_closed: true,
    });
    expect(ctx.posts.get('55')).toMatchObject({
      status: Post_status.CANCELED_RECEIVED,
      order_quantity: 0,
      post_total_price: 0,
    });
  });

  it('⭐ `return_order_ids` yo‘q (tezkor skan-qabul, eski ekran) — qolgani pochtada kutadi', async () => {
    const ctx = setup({ posts: [hqCourierPost()], orders: three() });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1'],
    });

    expect(res.data).toMatchObject({
      returned_order_ids: [],
      remaining_order_ids: ['2', '3'],
      post_closed: false,
    });
    expect(ctx.orders.get('2')?.canceled_post_id).toBe('55');
  });

  it('⭐ belgilanmagani (na qabul, na qaytarish) pochtada qoladi', async () => {
    const ctx = setup({ posts: [hqCourierPost()], orders: three() });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1'],
      return_order_ids: ['2'],
    });

    expect(res.data).toMatchObject({
      returned_order_ids: ['2'],
      remaining_order_ids: ['3'],
      post_closed: false,
    });
    expect(ctx.posts.get('55')).toMatchObject({ order_quantity: 2 });
  });

  it('⭐ qayta bosish — 200, hech narsa qayta yozilmaydi', async () => {
    const ctx = setup({ posts: [hqCourierPost()], orders: three() });
    const dto = { order_ids: ['1', '2'], return_order_ids: ['3'] };

    await ctx.service.receiveCanceledPost(admin, '55', dto);
    const again: any = await ctx.service.receiveCanceledPost(admin, '55', dto);

    expect(again.data).toMatchObject({
      order_ids: [],
      already_received_order_ids: ['1', '2'],
      returned_order_ids: ['3'],
      failed: [],
      post_closed: true,
    });
    expect(ctx.updates).toHaveLength(3);
  });

  it('hamkasbi «kelmagan» deb qaytarganini qabul qilmoqchi — aniq sabab', async () => {
    const ctx = setup({ posts: [hqCourierPost()], orders: three() });
    await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1'],
      return_order_ids: ['2'],
    });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['2', '3'],
      return_order_ids: [],
    });

    expect(res.data).toMatchObject({
      order_ids: ['3'],
      failed: [{ order_id: '2', reason: 'returned_to_sender' }],
    });
  });

  it('⭐ kuryer qayta jo‘natdi: shu ochiq pochtadagi «qabul qilinmadi» izi o‘chadi', async () => {
    const ctx = setup({
      posts: [courierPost({ order_quantity: 3, post_total_price: 30_000 })],
      orders: [order('1'), order('2'), order('3')],
    });
    await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1'],
      return_order_ids: ['2'],
    });
    Object.assign(ctx.orders.get('2')!, { holder_courier_id: '7' });

    const sent: any = await ctx.service.createCanceledPost(courier7, {
      order_ids: ['2'],
    });

    expect(sent.data.post_id).toBe('55');
    expect(ctx.posts.get('55')).toMatchObject({
      order_quantity: 3,
      unreceived_orders: [],
    });
  });

  it('⭐ yozuv yiqilgani pochtada qoladi, qolganlari bajariladi', async () => {
    const ctx = setup({
      posts: [hqCourierPost()],
      orders: three(),
      updateErrors: {
        '3': new RpcException({ statusCode: 500, message: 'band' }),
      },
    });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1', '2'],
      return_order_ids: ['3'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1', '2'],
      returned_order_ids: [],
      failed: [{ order_id: '3' }],
      remaining_order_ids: ['3'],
      post_closed: false,
    });
    expect(ctx.posts.get('55')?.unreceived_orders).toBeUndefined();
  });

  it('⭐ HQ filialga qaytargan pochta: kelmagani qaytmaydi — pochtada kutadi, sababi aytiladi', async () => {
    const ctx = setup({
      posts: [
        courierPost({
          courier_id: '8',
          source_branch_id: '10',
          returned_from_post_id: '40',
        }),
      ],
      orders: [order('1'), order('2')],
    });

    const res: any = await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1'],
      return_order_ids: ['2'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1'],
      returned_order_ids: [],
      failed: [{ order_id: '2', reason: 'sender_unknown' }],
      remaining_order_ids: ['2'],
    });
    const alone = await rejection(
      ctx.service.receiveCanceledPost(manager10, '55', {
        order_ids: [],
        return_order_ids: ['2'],
      }),
    );
    expect(alone).toMatchObject({
      statusCode: 400,
      data: { reason: 'sender_unknown' },
    });
  });

  it('⭐ kuryer ro‘yxati: yopilgan pochtada qaysi buyurtma qachon qabul qilinmagani bor', async () => {
    const ctx = setup({ posts: [hqCourierPost()], orders: three() });
    await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1', '2'],
      return_order_ids: ['3'],
    });

    const list: any = await ctx.service.rejectedPostsForCourier(courier7, {
      withReceived: true,
    });

    expect(list.data).toEqual([
      expect.objectContaining({
        id: '55',
        order_quantity: 2,
        unreceived_orders: [{ order_id: '3', at: expect.any(String) }],
      }),
    ]);
  });
});

describe('kuryer jo‘natishi va qaytgan pochta aralashmaydi', () => {
  it('bugungi qaytgan pochta bor — yangi jo‘natma alohida pochtaga tushadi', async () => {
    const ctx = setup({
      posts: [courierPost({ id: '60', returned_from_post_id: '55' })],
      orders: [
        order('1', {
          status: Order_status.CANCELLED,
          canceled_post_id: null,
          holder_type: 'COURIER',
          holder_courier_id: '7',
          courier_id: '7',
        }),
      ],
    });

    const res: any = await ctx.service.createCanceledPost(courier7, {
      order_ids: ['1'],
    });

    expect(res.data.post_id).not.toBe('60');
    expect(ctx.posts.get(String(res.data.post_id))).toMatchObject({
      courier_id: '7',
      branch_id: '10',
      source_branch_id: '10',
    });
  });

  it('qaytarish partiyasidagi buyurtma pochtaga solinmaydi — sababi aytiladi', async () => {
    const ctx = setup({
      posts: [],
      orders: [
        order('1', {
          status: Order_status.CANCELLED,
          canceled_post_id: null,
        }),
        order('2', {
          status: Order_status.CANCELLED,
          canceled_post_id: null,
          current_batch_id: '500',
        }),
      ],
    });

    const res: any = await ctx.service.createCanceledPost(manager10, {
      order_ids: ['1', '2'],
    });

    expect(res.data).toMatchObject({
      sent_count: 1,
      skipped: [{ order_id: '2', reason: 'order_in_return_batch' }],
    });
  });
});

describe('bekor pochtalar ro‘yxati', () => {
  const toHq = (over: Row = {}): Row =>
    courierPost({
      id: '77',
      courier_id: '8',
      branch_id: '1',
      source_branch_id: '10',
      ...over,
    });

  it('⭐ outgoing — filial Bosh ofisga jo‘natganlari: ochiq, yaqinda qabul qilingan va eski (filiali yozilmagan)', async () => {
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const ctx = setup({
      posts: [
        toHq(),
        toHq({
          id: '78',
          status: Post_status.CANCELED_RECEIVED,
          order_quantity: 4,
          post_total_price: 40_000,
        }),
        toHq({
          id: '79',
          status: Post_status.CANCELED_RECEIVED,
          updatedAt: monthAgo,
        }),
        toHq({ id: '80', source_branch_id: null }),
        toHq({ id: '81', source_branch_id: '20', courier_id: '99' }),
        courierPost(),
      ],
      orders: [
        order('1', { canceled_post_id: '77' }),
        order('2', { canceled_post_id: '80' }),
      ],
    });

    const res: any = await ctx.service.rejectedPosts(manager10, 'outgoing');

    expect(res.data.map((row: Row) => row.id).sort()).toEqual([
      '77',
      '78',
      '80',
    ]);
    expect(res.data.find((row: Row) => row.id === '77')).toMatchObject({
      order_quantity: 1,
      sender: {
        id: '8',
        name: 'user-8',
        role: 'manager',
        branch: { id: '10', name: 'Navoiy' },
      },
      destination_branch: { id: '1', name: 'Bosh ofis' },
      returned_from_post_id: null,
    });
    expect(res.data.find((row: Row) => row.id === '78').order_quantity).toBe(4);

    const hq: any = await ctx.service.rejectedPosts(admin, 'outgoing');
    expect(hq.data).toEqual([]);
  });

  it('⭐ branches — admin filiallar hali qabul qilmagan pochtalarni ko‘radi: Bosh ofisniki, qabul qilingani va bo‘shi yo‘q', async () => {
    const ctx = setup({
      posts: [
        courierPost(),
        courierPost({ id: '57', status: Post_status.CANCELED_RECEIVED }),
        courierPost({ id: '58' }),
        courierPost({ id: '59', branch_id: null }),
        toHq(),
      ],
      orders: [
        order('1'),
        order('2', { canceled_post_id: '57' }),
        order('3', { canceled_post_id: '77' }),
        order('4', { canceled_post_id: '59' }),
      ],
    });

    const res: any = await ctx.service.rejectedPosts(admin, 'branches');

    // 59 — qabul qiluvchisi yozilmagan eski pochta: hech kimning ro'yxatida yo'q.
    expect(res.data.map((row: Row) => row.id)).toEqual(['55', '59']);
    expect(res.data[0]).toMatchObject({
      order_quantity: 1,
      destination_branch: { id: '10', name: 'Navoiy' },
    });
  });

  it('⭐ branches — filial xodimiga 403 (boshqa filialnikini ko‘rmaydi)', async () => {
    const ctx = setup({ posts: [courierPost()], orders: [order('1')] });

    const error = await rejection(
      ctx.service.rejectedPosts(manager10, 'branches'),
    );

    expect(error).toMatchObject({ statusCode: 403 });
  });

  it('⭐ kuryer: filial qabul qilgan pochtasini ham ko‘radi (`withReceived`)', async () => {
    const ctx = setup({
      posts: [
        courierPost(),
        courierPost({
          id: '56',
          status: Post_status.CANCELED_RECEIVED,
          order_quantity: 3,
        }),
      ],
      orders: [order('1')],
    });

    const open: any = await ctx.service.rejectedPostsForCourier(courier7);
    const all: any = await ctx.service.rejectedPostsForCourier(courier7, {
      withReceived: true,
    });

    expect(open.data.map((row: Row) => row.id)).toEqual(['55']);
    expect(all.data.map((row: Row) => row.id)).toEqual(['55', '56']);
  });

  it('sonlar olinmasa ham ro‘yxat ochiladi (saqlangan son bilan)', async () => {
    const ctx = setup({
      posts: [courierPost({ order_quantity: 5, post_total_price: 50_000 })],
      orders: [],
      totalsDown: true,
    });

    const res: any = await ctx.service.rejectedPosts(manager10);

    expect(res.data).toHaveLength(1);
    expect(res.data[0]).toMatchObject({
      order_quantity: 5,
      post_total_price: 50_000,
    });
  });

  it('jo‘natgan filial xodimi pochta ichini ko‘radi, begona filial — 403', async () => {
    const ctx = setup({
      posts: [toHq()],
      orders: [order('1', { canceled_post_id: '77' })],
    });

    const own: any = await ctx.service.getRejectedPostOrders('77', {
      id: '12',
      roles: ['registrator'],
      branch_id: '10',
    });
    expect(own.data).toHaveLength(1);

    const error = await rejection(
      ctx.service.getRejectedPostOrders('77', {
        id: '30',
        roles: ['manager'],
        branch_id: '20',
      }),
    );
    expect(error.statusCode).toBe(403);
  });

  it('⭐ eski pochta (filiali yozilmagan), qabul qilingan: jo‘natgan filial xodimi ochadi, begona — 403', async () => {
    const ctx = setup({
      posts: [
        toHq({
          source_branch_id: null,
          status: Post_status.CANCELED_RECEIVED,
        }),
      ],
      orders: [],
    });
    const viewer = (branchId: string) => ({
      id: '12',
      roles: ['registrator'],
      branch_id: branchId,
    });

    await expect(
      ctx.service.getPostOrders('77', viewer('10'), { view: 'all' }),
    ).resolves.toMatchObject({ statusCode: 200 });
    const error = await rejection(
      ctx.service.getPostOrders('77', viewer('20'), { view: 'current' }),
    );
    expect(error.statusCode).toBe(403);
  });

  it('⭐ kuryer — faqat o‘z pochtasi: shu filialning boshqa kuryeri pochtasi 403', async () => {
    const ctx = setup({ posts: [courierPost()], orders: [order('1')] });

    const own: any = await ctx.service.getRejectedPostOrders('55', courier7);
    expect(own.data).toHaveLength(1);

    const error = await rejection(
      ctx.service.getRejectedPostOrders('55', {
        id: '70',
        roles: ['courier'],
        branch_id: '10',
      }),
    );
    expect(error.statusCode).toBe(403);
  });
});

describe('returnCanceledOrdersToSender — jo‘natuvchi filial pochtada yozilgan', () => {
  it('menejer keyin boshqa filialga o‘tgan bo‘lsa ham jo‘natgan filialga qaytadi', async () => {
    const ctx = setup({
      posts: [
        courierPost({
          id: '77',
          courier_id: '8',
          branch_id: '1',
          source_branch_id: '30',
        }),
      ],
      orders: [
        order('1', {
          canceled_post_id: '77',
          branch_id: '1',
          holder_type: 'HQ',
          holder_branch_id: null,
        }),
      ],
    });

    const res: any = await ctx.service.returnCanceledOrdersToSender(
      admin,
      '77',
      { order_ids: ['1'] },
    );
    expect(res.data).toMatchObject({
      return_branch_id: '30',
      post_closed: true,
      failed: [],
    });

    // Qayta bosish — xato emas.
    const again: any = await ctx.service.returnCanceledOrdersToSender(
      admin,
      '77',
      { order_ids: ['1'] },
    );
    expect(again.data.order_ids).toEqual(['1']);
    expect(ctx.updates).toHaveLength(1);
  });
});

/**
 * Ega 2026-12-22: «Qabul qilinmay qaytdi» haqida xabar yo'q edi. Endi pochtani
 * jo'natgan kuryer yoki filial menejeri BITTA bildirishnoma oladi (pochtaga
 * bitta: «Pochta №55: 1 ta buyurtma qabul qilinmadi»).
 */
describe('qabul qilinmadi — jo‘natuvchiga bildirishnoma', () => {
  const atHq = (id: string): Row =>
    order(id, { branch_id: '1', holder_type: 'HQ', holder_branch_id: null });
  const three = () => [atHq('1'), atHq('2'), atHq('3')];
  const makeNotifier = () => ({
    onPostUnreceived: jest.fn().mockResolvedValue(undefined),
    resolveBranchStaffIds: jest.fn().mockResolvedValue(['8', '18']),
    // `receivePost` uchun (bu yerda chaqirilmaydi).
    onBatchArrived: jest.fn(),
  });

  it('⭐ kuryer pochtasi, Bosh ofis 1 tasini olmadi — kuryerga bitta xabar', async () => {
    const notifier = makeNotifier();
    const ctx = setup({
      posts: [courierPost({ branch_id: '1', order_quantity: 3 })],
      orders: three(),
      notifier,
    });

    await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1', '2'],
      return_order_ids: ['3'],
    });

    expect(notifier.onPostUnreceived).toHaveBeenCalledTimes(1);
    expect(notifier.onPostUnreceived).toHaveBeenCalledWith({
      post_id: '55',
      unreceived_count: 1,
      returned_count: 1,
      returned_to: 'COURIER',
      by_hq: true,
      by_branch_name: null,
      recipient_ids: ['7'],
    });
    expect(notifier.resolveBranchStaffIds).not.toHaveBeenCalled();
  });

  it('⭐ filial pochtasi — jo‘natgan filial MENEJERLARIGA (tizim nomidan qidiriladi)', async () => {
    const notifier = makeNotifier();
    const ctx = setup({
      posts: [
        courierPost({
          courier_id: '8',
          branch_id: '1',
          source_branch_id: '10',
          order_quantity: 3,
        }),
      ],
      orders: three(),
      notifier,
    });

    await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1'],
      return_order_ids: ['2', '3'],
    });

    expect(notifier.resolveBranchStaffIds).toHaveBeenCalledWith(
      '10',
      { id: 'system', roles: ['superadmin'] },
      ['MANAGER'],
    );
    expect(notifier.onPostUnreceived).toHaveBeenCalledWith(
      expect.objectContaining({
        returned_to: 'BRANCH',
        returned_count: 2,
        unreceived_count: 2,
        recipient_ids: ['8', '18'],
      }),
    );
  });

  it('filial qabul qildi, belgilanmagani kuryerga — «Navoiy» filiali olmadi', async () => {
    const notifier = makeNotifier();
    const ctx = setup({
      posts: [courierPost({ order_quantity: 2 })],
      orders: [order('1'), order('2')],
      notifier,
    });

    await ctx.service.receiveCanceledPost(manager10, '55', {
      order_ids: ['1'],
    });

    expect(notifier.onPostUnreceived).toHaveBeenCalledWith(
      expect.objectContaining({
        returned_to: 'COURIER',
        by_hq: false,
        by_branch_name: 'Navoiy',
        recipient_ids: ['7'],
      }),
    );
  });

  it('hammasi qabul qilindi — xabar yo‘q', async () => {
    const notifier = makeNotifier();
    const ctx = setup({
      posts: [courierPost({ branch_id: '1', order_quantity: 3 })],
      orders: three(),
      notifier,
    });

    await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1', '2', '3'],
    });

    expect(notifier.onPostUnreceived).not.toHaveBeenCalled();
  });

  it('bildirishnoma yiqilsa ham qabul natijasi o‘zgarmaydi', async () => {
    const notifier = makeNotifier();
    notifier.onPostUnreceived.mockRejectedValue(new Error('outbox down'));
    const ctx = setup({
      posts: [courierPost({ branch_id: '1', order_quantity: 3 })],
      orders: three(),
      notifier,
    });

    const res: any = await ctx.service.receiveCanceledPost(admin, '55', {
      order_ids: ['1', '2'],
      return_order_ids: ['3'],
    });

    expect(res.data).toMatchObject({
      returned_order_ids: ['3'],
      post_closed: true,
    });
  });
});
