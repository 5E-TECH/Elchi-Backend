import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { Order_status, Post_status } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';

/**
 * Pochta butunligi (audit 2026-12-19): buyurtmasi bor pochta o'chmaydi,
 * jo'natilmay qolganlar hisobdan chiqadi, ro'yxat ochilganda ortiqcha so'rov
 * ketmaydi, branch-service kechiksa — «ruxsat yo'q» emas, 503.
 */
type Row = Record<string, any>;

function setup(options: {
  posts?: Row[];
  orders?: Row[];
  totals?: Partial<Record<'post' | 'canceled', Row[]>> | 'down';
  branchUser?: () => unknown;
  /** O'chirish oldidan boshqa so'rov nima qilib ulgurgani. */
  beforeDelete?: (posts: Map<string, Row>) => void;
}) {
  const posts = new Map(
    (options.posts ?? []).map((row) => [String(row.id), { ...row }]),
  );
  const decrements: Row[] = [];
  const qb: Row = {};
  qb.update = jest.fn(() => qb);
  qb.set = jest.fn((value: Row) => {
    decrements.push({
      order_quantity: value.order_quantity(),
      post_total_price: value.post_total_price(),
    });
    return qb;
  });
  qb.where = jest.fn((_sql: string, params: Row) => {
    const row = posts.get(String(params.id));
    const count = Number(
      /- (\d+),/.exec(String(decrements.at(-1)?.order_quantity))?.[1] ?? 0,
    );
    if (row) row.order_quantity = Math.max(0, row.order_quantity - count);
    return qb;
  });
  qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
  const lockQuery = jest.fn().mockResolvedValue([]);
  const postRepo: Row = {
    find: jest.fn(() => Promise.resolve([...posts.values()])),
    findOne: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(posts.get(String(where.id)) ?? null),
    ),
    save: jest.fn((row: Row) => Promise.resolve(row)),
    remove: jest.fn((row: Row) => {
      posts.delete(String(row.id));
      return Promise.resolve(row);
    }),
    delete: jest.fn((where: Row) => {
      options.beforeDelete?.(posts);
      const row = posts.get(String(where.id));
      const hit = !!row && row.order_quantity === where.order_quantity;
      if (hit) posts.delete(String(where.id));
      return Promise.resolve({ affected: hit ? 1 : 0 });
    }),
    createQueryBuilder: jest.fn(() => qb),
    manager: {
      transaction: jest.fn((run: (manager: unknown) => unknown) =>
        run({ query: lockQuery, getRepository: () => postRepo }),
      ),
    },
  };
  const orderClient = {
    send: jest.fn((pattern: { cmd: string }, payload: Row) => {
      if (pattern.cmd === 'order.post_totals') {
        if (options.totals === 'down') return throwError(() => new Error('x'));
        return of({
          data: options.totals?.[payload.kind as 'post' | 'canceled'] ?? [],
        });
      }
      return of({ data: { data: options.orders ?? [] } });
    }),
  };
  const branchClient = {
    send: jest.fn(() => (options.branchUser?.() ?? of({ data: null })) as any),
  };
  const service = new LogisticsServiceService(
    postRepo as any,
    {} as any,
    {} as any,
    orderClient as any,
    branchClient as any,
    { send: jest.fn(() => of({})) } as any,
    { send: jest.fn(() => of({})) } as any,
    { log: jest.fn().mockResolvedValue(undefined) } as any,
  );
  return { service, postRepo, orderClient, posts, decrements, lockQuery };
}

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof RpcException)) throw error;
    return error.getError() as Row;
  }
  throw new Error('xato kutilgan edi');
};

describe('Pochta butunligi', () => {
  it('deletePost: ichida (oddiy yoki bekor) buyurtma bor — 409, pochta qoladi', async () => {
    for (const totals of [
      { post: [{ post_id: '5', count: 3, total: 0 }] },
      { canceled: [{ post_id: '5', count: 3, total: 0 }] },
    ]) {
      const ctx = setup({ posts: [{ id: '5' }], totals });
      const error = await codeOf(ctx.service.deletePost('5'));
      expect(error).toMatchObject({
        statusCode: 409,
        data: { reason: 'post_not_empty' },
      });
      expect(error.message).toContain('3 ta buyurtma');
      expect(ctx.postRepo.remove).not.toHaveBeenCalled();
    }
  });

  it("deletePost: tekshirib bo'lmadi — 503, pochta qoladi; bo'sh — o'chadi", async () => {
    const down = setup({ posts: [{ id: '5' }], totals: 'down' });
    expect(await codeOf(down.service.deletePost('5'))).toMatchObject({
      statusCode: 503,
    });
    expect(down.postRepo.remove).not.toHaveBeenCalled();

    const empty = setup({ posts: [{ id: '5' }] });
    await empty.service.deletePost('5');
    expect(empty.posts.has('5')).toBe(false);
  });

  it("releaseUnassignedOrders: hisob kamayadi; bo'sh qolgani o'chadi, buyurtmalisi qoladi", async () => {
    const partial = setup({
      posts: [{ id: '9', order_quantity: 5, status: Post_status.SENT }],
    });
    const left: any = await partial.service.releaseUnassignedOrders('9', 2, 70);
    expect(left.data.post_deleted).toBe(false);
    expect(partial.posts.get('9')).toMatchObject({ order_quantity: 3 });
    expect(partial.decrements).toEqual([
      {
        order_quantity: 'GREATEST(order_quantity - 2, 0)',
        post_total_price: 'GREATEST(post_total_price - 70, 0)',
      },
    ]);

    const empty = setup({
      posts: [{ id: '9', order_quantity: 2, status: Post_status.SENT }],
    });
    await empty.service.releaseUnassignedOrders('9', 2, 70);
    expect(empty.posts.has('9')).toBe(false);

    // Son 0, lekin buyurtma bog'langan (kechikkan yozuv) — o'chmaydi.
    const late = setup({
      posts: [{ id: '9', order_quantity: 2, status: Post_status.SENT }],
      totals: { post: [{ post_id: '9', count: 1, total: 0 }] },
    });
    await late.service.releaseUnassignedOrders('9', 2, 70);
    expect(late.posts.has('9')).toBe(true);

    // O'chirish paytida boshqa xodim shu pochtaga buyurtma qo'shdi — qoladi.
    const raced = setup({
      posts: [
        {
          id: '9',
          order_quantity: 2,
          status: Post_status.SENT,
          region_id: '8',
          branch_id: '20',
        },
      ],
      beforeDelete: (posts) => {
        posts.get('9')!.order_quantity = 4;
      },
    });
    const kept: any = await raced.service.releaseUnassignedOrders('9', 2, 70);
    expect(kept.data.post_deleted).toBe(false);
    expect(raced.posts.has('9')).toBe(true);
    // `receiveOrdersIntoPosts` bilan bitta navbat.
    expect(raced.lockQuery).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['post_receive_orders:sent:8:20'],
    );
  });

  it("ro'yxat ochilganda: begona o'tkazmalar BITTA yengil so'rovda tekshiriladi", async () => {
    const ctx = setup({
      posts: [
        { id: '1', courier_id: '0', branch_id: '20' },
        { id: '2', courier_id: '0', branch_id: '30' },
        { id: '3', courier_id: '7', branch_id: '30' },
        { id: '4', courier_id: '0', branch_id: '10' },
      ],
      orders: [
        {
          id: 'a',
          post_id: '1',
          holder_branch_id: '10',
          status: Order_status.ON_THE_ROAD,
        },
        { id: 'b', post_id: '2', holder_branch_id: '30' },
      ],
    });
    await (ctx.service as any).repairSentPostBranchAssignments('10');

    expect(ctx.orderClient.send).toHaveBeenCalledTimes(1);
    expect(ctx.orderClient.send.mock.calls[0][1].query).toMatchObject({
      post_ids: ['1', '2'],
      light: true,
    });
    expect(ctx.postRepo.save.mock.calls).toEqual([
      [{ id: '1', branch_id: '10' }],
    ]);
  });

  it('branch-service kechiksa — 503; biriktirilmagan (404) — 403', async () => {
    const requester = { id: '8', roles: ['manager'] };
    const lookup = (branchUser: () => unknown) =>
      codeOf(
        setup({ branchUser }).service.assignOrdersToCourier(requester, {
          order_ids: ['1'],
          courier_id: '7',
        }),
      );
    expect(
      await lookup(() => throwError(() => new Error('timeout'))),
    ).toMatchObject({
      statusCode: 503,
      data: { reason: 'branch_lookup_unavailable' },
    });
    expect(
      await lookup(() =>
        throwError(() => new RpcException({ statusCode: 404, message: 'x' })),
      ),
    ).toMatchObject({ statusCode: 403 });
  });
});
