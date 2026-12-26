import { of, throwError } from 'rxjs';
import { Order_status, Post_status } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';

/**
 * Trello ZQ5cb1KC (1-bosqich, TC6): «Bugungi pochtalar» kartasida «M ta qolib
 * ketgan · N kundan beri» belgisi — Bosh ofis jo'natishida sabab bilan
 * qoldirilgan buyurtmalar (`order.post_left_behind.find`).
 */
describe('ZQ5cb1KC — newPosts: qolib ketganlar soni va eng eski sanasi', () => {
  type Row = Record<string, unknown>;

  const posts: Row[] = [
    {
      id: '500',
      courier_id: '0',
      region_id: '14',
      branch_id: null,
      status: Post_status.NEW,
      createdAt: new Date('2026-12-20T00:00:00.000Z'),
    },
    {
      id: '501',
      courier_id: '0',
      region_id: '15',
      branch_id: null,
      status: Post_status.NEW,
      createdAt: new Date('2026-12-21T00:00:00.000Z'),
    },
  ];

  const postOrders: Row[] = [
    {
      id: '101',
      post_id: '500',
      status: Order_status.RECEIVED,
      total_price: 1000,
    },
    {
      id: '102',
      post_id: '500',
      status: Order_status.RECEIVED,
      total_price: 1000,
    },
    {
      id: '103',
      post_id: '500',
      status: Order_status.RECEIVED,
      total_price: 1000,
    },
    // Holati boshqa — so'ralmaydi.
    { id: '104', post_id: '500', status: Order_status.NEW, total_price: 1000 },
    {
      id: '201',
      post_id: '501',
      status: Order_status.RECEIVED,
      total_price: 1000,
    },
  ];

  function setup(leftBehind: () => unknown) {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }, payload: { query?: Row }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: { data: payload.query?.post_ids ? postOrders : [] },
          });
        }
        if (pattern.cmd === 'order.post_left_behind.find') {
          return leftBehind() as ReturnType<typeof of>;
        }
        return of({});
      }),
    };
    const branchClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'branch.find_hq') return of({ data: { id: '1' } });
        if (pattern.cmd === 'branch.user.find_by_user') {
          return of({
            data: {
              branch_id: '1',
              role: 'REGISTRATOR',
              branch: { id: '1', type: 'HQ', region_id: '14' },
            },
          });
        }
        return of({ data: null });
      }),
    };
    const postRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn((query?: { where?: Row }) => {
        if (query?.where?.status === Post_status.NEW) {
          return Promise.resolve(posts.map((post) => ({ ...post })));
        }
        const idFilter = query?.where?.id as { value?: unknown } | undefined;
        return Promise.resolve(
          idFilter && Array.isArray(idFilter.value)
            ? (idFilter.value as string[]).map((id) => ({ id }))
            : [],
        );
      }),
      create: jest.fn((payload: Row) => payload),
      save: jest.fn((entity: Row) => Promise.resolve(entity)),
      remove: jest.fn().mockResolvedValue(undefined),
      createQueryBuilder: jest.fn(() => ({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      })),
    };
    const service = new LogisticsServiceService(
      postRepo as never,
      { find: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      orderClient as never,
      branchClient as never,
      { send: jest.fn(() => of({})) } as never,
      { send: jest.fn(() => of({})) } as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
    );
    const postsOf = (result: unknown) => {
      const data = (result as { data?: unknown }).data;
      const list = Array.isArray(data)
        ? data
        : ((data as { data?: unknown[] })?.data ?? []);
      return new Map((list as Row[]).map((post) => [String(post.id), post]));
    };
    return { service, orderClient, postsOf };
  }

  it('⭐ TC6: karta belgisi — soni va eng eski «birinchi qoldirilgan» sana', async () => {
    const ctx = setup(() =>
      of({
        statusCode: 200,
        data: [
          {
            order_id: '101',
            reason: 'not_found',
            first_left_at: '2026-12-24T08:00:00.000Z',
          },
          {
            order_id: '103',
            reason: 'damaged',
            first_left_at: '2026-12-22T08:00:00.000Z',
          },
        ],
      }),
    );
    const result = await ctx.service.newPosts(
      {},
      { id: '1', roles: ['superadmin'] },
    );
    const byId = ctx.postsOf(result);
    expect(byId.get('500')).toMatchObject({
      order_quantity: 4,
      left_behind_count: 2,
      left_behind_since: '2026-12-22T08:00:00.000Z',
    });
    expect(byId.get('501')).toMatchObject({
      left_behind_count: 0,
      left_behind_since: null,
    });
    // Faqat Bosh ofisda qabul qilingan (RECEIVED) buyurtmalar so'raladi.
    expect(ctx.orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.post_left_behind.find' },
      { order_ids: ['101', '102', '103', '201'] },
    );
  });

  it('order-service javob bermasa — ro‘yxat belgisiz ochiladi (xato emas)', async () => {
    const ctx = setup(() => throwError(() => new Error('down')));
    const result = await ctx.service.newPosts(
      {},
      { id: '1', roles: ['superadmin'] },
    );
    expect((result as { statusCode?: number }).statusCode).toBe(200);
    expect(ctx.postsOf(result).get('500')).toMatchObject({
      left_behind_count: 0,
      left_behind_since: null,
    });
  });
});
