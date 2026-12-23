import { RpcException } from '@nestjs/microservices';
import { Observable, of, throwError } from 'rxjs';
import { Order_status, Post_status } from '@app/common';
import {
  CANCELED_SEND_BUSY_MESSAGE,
  LogisticsServiceService,
} from './logistics-service.service';
import { routeUpdateMany } from './testing/order-update-many.mock';

type Row = Record<string, any>;

/**
 * 2026-12-19 (prod): Qiziltepa menejeri 50 + 63 ta bekor buyurtmani Bosh
 * ofisga jo'natganda ikki marta 504 ko'rgan, ish esa orqada tugagan.
 */
describe('bekor buyurtmalarni ommaviy jo‘natish', () => {
  function setup(options: {
    orders: Row[];
    posts?: Row[];
    openPost?: Row | null;
    failIds?: string[];
    lockError?: unknown;
    branchOf?: string;
  }) {
    const orders = new Map(options.orders.map((row) => [String(row.id), row]));
    const posts = new Map(
      (options.posts ?? []).map((row) => [String(row.id), row]),
    );
    let openPost = options.openPost ?? null;
    let inFlight = 0;
    let maxInFlight = 0;
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }, payload: Row) => {
        if (pattern.cmd === 'order.find_all') {
          const { search_order_ids: ids } = payload.query;
          const rows = ids
            ? ids.flatMap((id: string) => orders.get(String(id)) ?? [])
            : [...orders.values()];
          return of({ data: { data: rows.map((row: Row) => ({ ...row })) } });
        }
        if (pattern.cmd === 'order.update') {
          if (options.failIds?.includes(String(payload.id))) {
            return throwError(
              () =>
                new RpcException({ statusCode: 409, message: 'Buyurtma band' }),
            );
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          Object.assign(orders.get(String(payload.id))!, payload.dto, {
            holder_type: payload.dto.branch_id === '1' ? 'HQ' : 'BRANCH',
            holder_branch_id:
              payload.dto.branch_id === '1' ? null : payload.dto.branch_id,
            holder_courier_id: null,
          });
          return new Observable((subscriber) => {
            setTimeout(() => {
              inFlight -= 1;
              subscriber.next({ statusCode: 200 });
              subscriber.complete();
            }, 2);
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const query = jest.fn((sql: string) =>
      options.lockError && sql.includes('pg_advisory_xact_lock')
        ? Promise.reject(options.lockError as Error)
        : Promise.resolve([]),
    );
    const postRepo = {
      findOne: jest.fn(() => Promise.resolve(openPost)),
      find: jest.fn(({ where }: Row) =>
        Promise.resolve(
          where.id.value.flatMap((id: string) => posts.get(String(id)) ?? []),
        ),
      ),
      create: jest.fn((payload: Row) => payload),
      save: jest.fn((post: Row) => {
        // TypeORM `save`: berilgan ustunlargina o'zgaradi.
        openPost = {
          ...(post.id ? (posts.get(String(post.id)) ?? openPost) : {}),
          ...post,
          id: post.id ?? '77',
        };
        posts.set(String(openPost.id), openPost);
        return Promise.resolve(openPost);
      }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query }),
        ),
      },
    };
    const branchClient = {
      send: jest.fn((pattern: { cmd: string }) =>
        pattern.cmd === 'branch.find_hq'
          ? of({ data: { id: '1', type: 'HQ' } })
          : of({
              data: { branch_id: options.branchOf ?? '10', role: 'COURIER' },
            }),
      ),
    };
    const activityLog = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      { send: jest.fn(() => of({})) } as any,
      { send: jest.fn(() => of({})) } as any,
      activityLog as any,
    );
    const calls = (cmd: string) =>
      orderClient.send.mock.calls.filter(([pattern]) => pattern.cmd === cmd);
    return {
      service,
      postRepo,
      orderClient,
      query,
      activityLog,
      branchClient,
      calls,
      maxInFlight: () => maxInFlight,
      openPost: () => openPost,
    };
  }

  const manager = { id: '8', roles: ['manager'], branch_id: '10' };
  const courier = { id: '7', roles: ['courier'] };
  const atBranch = (id: number, extra: Row = {}): Row => ({
    id: String(id),
    status: Order_status.CANCELLED,
    branch_id: '10',
    holder_type: 'BRANCH',
    holder_branch_id: '10',
    total_price: 1000,
    region_id: '8',
    ...extra,
  });
  const withCourier = (id: number, extra: Row = {}): Row => ({
    id: String(id),
    status: Order_status.CANCELLED,
    branch_id: '10',
    courier_id: '7',
    holder_type: 'COURIER',
    holder_courier_id: '7',
    total_price: 1000,
    region_id: '8',
    ...extra,
  });
  const ids = (count: number) =>
    Array.from({ length: count }, (_, index) => String(index + 1));
  const rpcError = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return (error as RpcException).getError() as Row;
    }
    throw new Error('xato kutilgan edi');
  };

  it('⭐ 120 ta: bitta o‘qish, yozuvlar parallel (ko‘pi bilan 8), pochta hisobi to‘g‘ri', async () => {
    const ctx = setup({
      orders: ids(120).map((id) => atBranch(Number(id))),
    });

    const res = await ctx.service.createCanceledPost(manager, {
      order_ids: ids(120),
    });

    expect(res.data).toMatchObject({
      post_id: '77',
      sent_count: 120,
      already_sent_count: 0,
      skipped: [],
      failed: [],
    });
    expect(ctx.calls('order.find_by_id')).toHaveLength(0);
    expect(ctx.calls('order.find_all')).toHaveLength(1);
    expect(ctx.calls('order.update')).toHaveLength(120);
    expect(ctx.maxInFlight()).toBeGreaterThan(1);
    expect(ctx.maxInFlight()).toBeLessThanOrEqual(8);
    expect(ctx.openPost()).toMatchObject({
      order_quantity: 120,
      post_total_price: 120_000,
    });
  });

  it('⭐ qayta bosish (Bosh ofis): «allaqachon jo‘natilgan», hech narsa qayta yozilmaydi', async () => {
    const ctx = setup({ orders: ids(50).map((id) => atBranch(Number(id))) });
    await ctx.service.createCanceledPost(manager, { order_ids: ids(50) });

    const res = await ctx.service.createCanceledPost(manager, {
      order_ids: ids(50),
    });

    expect(res.statusCode).toBe(200);
    expect(res.data).toMatchObject({
      post_id: '77',
      sent_count: 0,
      already_sent_count: 50,
    });
    expect(ctx.calls('order.update')).toHaveLength(50);
    expect(ctx.openPost()).toMatchObject({ order_quantity: 50 });
    expect(ctx.activityLog.log).toHaveBeenCalledTimes(1);
  });

  it('⭐ qayta bosish (Bosh ofis kuryeri): HQ bir marta so‘raladi, qayta yozilmaydi', async () => {
    const ctx = setup({
      orders: ids(30).map((id) => withCourier(Number(id), { branch_id: '1' })),
      branchOf: '1',
    });
    await ctx.service.createCanceledPost(courier, { order_ids: ids(30) });
    ctx.branchClient.send.mockClear();

    const res = await ctx.service.createCanceledPost(courier, {
      order_ids: ids(30),
    });

    expect(res.data).toMatchObject({ sent_count: 0, already_sent_count: 30 });
    expect(ctx.calls('order.update')).toHaveLength(30);
    expect(
      ctx.branchClient.send.mock.calls.filter(
        ([pattern]) => pattern.cmd === 'branch.find_hq',
      ),
    ).toHaveLength(1);
  });

  it('⭐ pochtada, lekin hali kuryer qo‘lida ko‘rinadi: tuzatilmasa «jo‘natildi» deyilmaydi', async () => {
    const openPost = {
      id: '77',
      courier_id: '7',
      branch_id: '10',
      status: Post_status.CANCELED,
      order_quantity: 2,
      post_total_price: 2000,
      createdAt: new Date(),
    };
    const stuck = (id: number) =>
      withCourier(id, {
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '77',
      });
    const ctx = setup({
      orders: [stuck(1), stuck(2)],
      posts: [openPost],
      openPost,
      failIds: ['2'],
    });

    const res: any = await ctx.service.createCanceledPost(courier, {
      order_ids: ['1', '2'],
    });

    expect(res.data).toMatchObject({
      order_ids: ['1'],
      already_sent_count: 1,
      failed: [{ order_id: '2' }],
    });
  });

  it('⭐ aralash ro‘yxat: yaroqlilari ketadi, qolganlari sababi bilan qaytadi', async () => {
    const ctx = setup({
      orders: [
        atBranch(1),
        atBranch(2, { status: Order_status.SOLD }),
        atBranch(3, { holder_type: 'COURIER', holder_courier_id: '7' }),
        atBranch(4, { holder_branch_id: '20', branch_id: '20' }),
        atBranch(5, {
          status: Order_status.CANCELLED_SENT,
          canceled_post_id: '90',
        }),
      ],
      posts: [
        {
          id: '90',
          courier_id: '99',
          branch_id: '10',
          status: Post_status.CANCELED,
        },
      ],
    });

    const res = await ctx.service.createCanceledPost(manager, {
      order_ids: ['1', '2', '3', '4', '5', '6'],
    });

    expect(res.data.order_ids).toEqual(['1']);
    expect(
      res.data.skipped.map((row: Row) => [row.order_id, row.reason]),
    ).toEqual([
      ['6', 'not_found'],
      ['2', 'not_cancelled'],
      ['3', 'not_in_branch'],
      ['4', 'not_in_branch'],
      ['5', 'sent_by_other'],
    ]);
    expect(ctx.calls('order.update')).toHaveLength(1);
  });

  it('hech biri yaroqli emas — 403, buyurtma raqami va sabab bilan', async () => {
    const ctx = setup({
      orders: [atBranch(1, { holder_type: 'COURIER', holder_courier_id: '7' })],
    });

    const error = await rpcError(
      ctx.service.createCanceledPost(manager, { order_ids: ['1'] }),
    );

    expect(error.statusCode).toBe(403);
    expect(error.message).toContain('EL-100001');
    expect(error.data.reason).toBe('not_in_branch');
    expect(ctx.postRepo.save).not.toHaveBeenCalled();
  });

  it('⭐ all: menejer — filialda turgan hammasi, kuryerdagisi va boshqa filialniki tegilmaydi', async () => {
    const ctx = setup({
      orders: [
        atBranch(1),
        atBranch(2),
        withCourier(3),
        atBranch(4, { holder_branch_id: '20' }),
      ],
    });

    const res = await ctx.service.createCanceledPost(manager, { all: true });

    expect(res.data).toMatchObject({
      order_ids: ['1', '2'],
      sent_count: 2,
      skipped: [],
    });
  });

  it('⭐ «Hammasini …» soni aynan jo‘natiladiganlarga teng (boshqa filialda turgani va partiyadagisi sanalmaydi)', async () => {
    const orders = [
      atBranch(1),
      atBranch(2, { total_price: 3000 }),
      withCourier(3),
      // Shu filialda yaratilgan, lekin boshqa filialda turibdi.
      atBranch(4, {
        branch_id: '20',
        holder_branch_id: '20',
        home_branch_id: '10',
      }),
      atBranch(5, { current_batch_id: '9' }),
    ];
    const ctx = setup({ orders });

    const counted: any = await ctx.service.countUnsentCanceledOrders(manager);
    expect(counted.data).toEqual({ count: 2, total_price: 4000 });

    const sent: any = await ctx.service.createCanceledPost(manager, {
      all: true,
    });
    expect(sent.data.sent_count).toBe(2);
    const rest: any = await ctx.service.countUnsentCanceledOrders(manager);
    expect(rest.data.count).toBe(0);

    const mine = setup({ orders: [withCourier(1), atBranch(2)] });
    const courierCount: any =
      await mine.service.countUnsentCanceledOrders(courier);
    expect(courierCount.data.count).toBe(1);
  });

  it('⭐ all: kuryer — faqat o‘z qo‘lidagilar; hech narsa qolmasa xato emas', async () => {
    const ctx = setup({
      orders: [withCourier(1), withCourier(2, { holder_courier_id: '99' })],
    });

    const first = await ctx.service.createCanceledPost(courier, { all: true });
    const second = await ctx.service.createCanceledPost(courier, { all: true });

    expect(first.data.order_ids).toEqual(['1']);
    expect(second.statusCode).toBe(200);
    expect(second.data).toMatchObject({ sent_count: 0, post_id: null });
    expect(second.message).toBe(
      "Sizda jo'natiladigan bekor qilingan buyurtma yo'q",
    );
  });

  it('⭐ bitta buyurtma yozilmasa — qolganlari ketadi, hisob faqat ketganlariniki', async () => {
    const ctx = setup({
      orders: ids(10).map((id) => atBranch(Number(id))),
      failIds: ['4'],
    });

    const res = await ctx.service.createCanceledPost(manager, {
      order_ids: ids(10),
    });

    expect(res.data.sent_count).toBe(9);
    expect(res.data.failed).toEqual([
      { order_id: '4', reason: 'update_failed', message: 'Buyurtma band' },
    ]);
    expect(ctx.openPost()).toMatchObject({
      order_quantity: 9,
      post_total_price: 9000,
    });
  });

  it('hammasi yozilmasa — birinchi xato, bo‘sh pochta qolmaydi', async () => {
    const ctx = setup({ orders: [atBranch(1)], failIds: ['1'] });

    const error = await rpcError(
      ctx.service.createCanceledPost(manager, { order_ids: ['1'] }),
    );

    expect(error).toMatchObject({ statusCode: 409, message: 'Buyurtma band' });
    expect(ctx.postRepo.delete).toHaveBeenCalledWith({ id: '77' });
  });

  it('jo‘natuvchi bo‘yicha advisory qulf; band bo‘lsa — 409 tushunarli matn bilan', async () => {
    const ok = setup({ orders: [atBranch(1)] });
    await ok.service.createCanceledPost(manager, { order_ids: ['1'] });
    expect(ok.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['canceled_send:8'],
    );

    const busy = setup({ orders: [atBranch(1)], lockError: { code: '55P03' } });
    const error = await rpcError(
      busy.service.createCanceledPost(manager, { order_ids: ['1'] }),
    );
    expect(error).toMatchObject({
      statusCode: 409,
      message: CANCELED_SEND_BUSY_MESSAGE,
      data: { reason: 'canceled_send_busy' },
    });
    expect(busy.calls('order.update')).toHaveLength(0);
  });

  it('bo‘sh tanlov — 400', async () => {
    const ctx = setup({ orders: [] });
    for (const requester of [manager, courier]) {
      const error = await rpcError(
        ctx.service.createCanceledPost(requester, { order_ids: [] }),
      );
      expect(error).toMatchObject({
        statusCode: 400,
        message: 'Buyurtmalar tanlanmagan',
      });
    }
  });

  it('⭐ ikkinchi menejer hamkasbi jo‘natganini tanlasa — «allaqachon jo‘natilgan», xato emas', async () => {
    const ctx = setup({
      orders: [
        atBranch(1, {
          status: Order_status.CANCELLED_SENT,
          canceled_post_id: '70',
          branch_id: '1',
          holder_type: 'HQ',
          holder_branch_id: null,
        }),
        atBranch(2),
      ],
      posts: [
        {
          id: '70',
          courier_id: '9',
          branch_id: '1',
          source_branch_id: '10',
          status: Post_status.CANCELED,
        },
      ],
    });

    const res: any = await ctx.service.createCanceledPost(manager, {
      order_ids: ['1', '2'],
    });

    expect(res.data).toMatchObject({
      sent_count: 1,
      already_sent_count: 1,
      skipped: [],
    });
    expect(ctx.calls('order.update')).toHaveLength(1);
  });

  it('⭐ yozuv o‘qilgan holatga shartli: guard yuboriladi, 409 — `changed`', async () => {
    const ctx = setup({ orders: [withCourier(1), withCourier(2)] });
    const original = ctx.orderClient.send.getMockImplementation()!;
    ctx.orderClient.send.mockImplementation((pattern, payload) =>
      pattern.cmd === 'order.update' && payload.id === '2'
        ? throwError(
            () =>
              new RpcException({
                statusCode: 409,
                message: "Buyurtma #2 shu orada o'zgardi",
                reason: 'canceled_send_conflict',
              }),
          )
        : original(pattern, payload),
    );

    const res: any = await ctx.service.createCanceledPost(courier, {
      order_ids: ['1', '2'],
    });

    expect(
      ctx.calls('order.update')[0][1].requester.canceled_send_guard,
    ).toEqual({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
      holder_type: 'COURIER',
      holder_courier_id: '7',
      holder_branch_id: null,
    });
    expect(res.data).toMatchObject({
      sent_count: 1,
      failed: [{ order_id: '2', reason: 'changed' }],
    });
  });
});
