import { of } from 'rxjs';
import { Order_status, Post_status } from '@app/common';
import { RpcException } from '@nestjs/microservices';
import { LogisticsServiceService } from './logistics-service.service';
import {
  expandUpdateMany,
  isUpdateManyCmd,
  routeUpdateMany,
} from './testing/order-update-many.mock';

/** Holatli soxta order-service: `order.update` qatorni o'zgartiradi, ro'yxat filtrlanadi. */
function statefulOrders(rows: Array<Record<string, unknown>>) {
  const client = {
    send: jest.fn(
      (
        pattern: { cmd: string },
        payload?: {
          id?: string;
          dto?: Record<string, unknown>;
          query?: { canceled_post_id?: string; search_order_ids?: string[] };
        },
      ): unknown => {
        if (isUpdateManyCmd(pattern.cmd)) {
          return expandUpdateMany(client.send, payload as never);
        }
        if (pattern.cmd === 'order.find_all') {
          const ids = payload?.query?.search_order_ids;
          return of({
            data: {
              data: rows
                .filter((row) =>
                  ids
                    ? ids.includes(String(row.id))
                    : row.status === Order_status.CANCELLED_SENT &&
                      row.canceled_post_id === payload?.query?.canceled_post_id,
                )
                .map((row) => ({ ...row })),
            },
          });
        }
        if (pattern.cmd === 'order.update') {
          const row = rows.find(({ id }) => id === payload?.id);
          if (row) Object.assign(row, payload?.dto);
        }
        return of({ statusCode: 200 });
      },
    ),
  };
  return client;
}

/**
 * `sendCanceledOrders` (2026-12-19): jo'natish advisory qulf tranzaksiyasida,
 * buyurtmaning joriy pochtasi esa `find({ id: In(...) })` bilan o'qiladi.
 */
function withSendLock<T extends { findOne: jest.Mock }>(repo: T) {
  return {
    ...repo,
    find: jest.fn(async ({ where }: { where: { id: { value: string[] } } }) => {
      const posts = await Promise.all(
        where.id.value.map((id) => repo.findOne({ where: { id } })),
      );
      return posts.filter(Boolean);
    }),
    manager: {
      transaction: jest.fn((run: (manager: unknown) => unknown) =>
        run({ query: jest.fn().mockResolvedValue([]) }),
      ),
    },
  };
}

describe('LogisticsServiceService createCanceledPost', () => {
  it('uses live canceled order stats for rejected post cards', async () => {
    const post = {
      id: '70',
      courier_id: '8',
      branch_id: '1',
      region_id: '12',
      status: Post_status.CANCELED,
      order_quantity: 7,
      post_total_price: 30_000_000,
    };
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.post_totals') {
          return of({
            data: [{ post_id: '70', count: 4, total: 22_500_000 }],
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = {
      find: jest.fn().mockResolvedValue([post]),
    };
    const branchClient = {
      send: jest.fn(() => of({ data: { id: '1', type: 'HQ' } })),
    };
    const identityClient = {
      send: jest.fn(() => of({ data: [{ id: '8', name: 'Manager' }] })),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      identityClient as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    const response = await service.rejectedPosts({ id: '1', roles: ['admin'] });

    expect(response.data[0]).toEqual(
      expect.objectContaining({
        id: '70',
        order_quantity: 4,
        post_total_price: 22_500_000,
      }),
    );
  });

  it('marks canceled orders as sent with the courier requester', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED,
                  courier_id: '7',
                  holder_type: 'COURIER',
                  holder_branch_id: '10',
                  holder_courier_id: '7',
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '55' }),
      ),
    });
    const branchClient = {
      send: jest.fn(() =>
        of({
          data: {
            branch_id: '10',
            role: 'COURIER',
          },
        }),
      ),
    };
    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      activityLog as any,
    );

    await service.createCanceledPost(
      { id: '7', roles: ['courier'] },
      { order_ids: ['101'] },
    );

    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      {
        id: '101',
        dto: {
          canceled_post_id: '55',
          status: Order_status.CANCELLED_SENT,
          branch_id: '10',
          courier_id: null,
          assigned_at: null,
        },
        requester: {
          id: '7',
          roles: ['courier'],
          note: 'Canceled post created',
          // O'qilgan holat: shu orada o'zgargan buyurtma yozilmaydi (409).
          canceled_send_guard: expect.objectContaining({
            status: Order_status.CANCELLED,
            canceled_post_id: null,
          }) as unknown,
        },
      },
    );
    expect(postRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        courier_id: '7',
        branch_id: '10',
        status: Post_status.CANCELED,
      }),
    );
    // Yakunda faqat son va summa yoziladi (holat eski nusxadan emas).
    expect(postRepo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: '55',
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
    );
  });

  it('allows courier-held canceled orders even when holder branch differs from courier branch', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED,
                  courier_id: null,
                  holder_type: 'COURIER',
                  holder_branch_id: '99',
                  holder_courier_id: '7',
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '55' }),
      ),
    });
    const branchClient = {
      send: jest.fn(() => of({ data: { branch_id: '10', role: 'COURIER' } })),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    );

    await expect(
      service.createCanceledPost(
        { id: '7', roles: ['courier'] },
        { order_ids: ['101'] },
      ),
    ).resolves.toMatchObject({ statusCode: 200 });
  });

  it('does not fail or duplicate when courier sends an already sent canceled order', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED_SENT,
                  canceled_post_id: '55',
                  branch_id: '10',
                  courier_id: null,
                  holder_type: 'BRANCH',
                  holder_branch_id: '10',
                  holder_courier_id: null,
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({
        id: '55',
        courier_id: '7',
        branch_id: '10',
        status: Post_status.CANCELED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) => Promise.resolve(post)),
    });
    const branchClient = {
      send: jest.fn(() =>
        of({
          data: {
            branch_id: '10',
            role: 'COURIER',
          },
        }),
      ),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    const response = await service.createCanceledPost(
      { id: '7', roles: ['courier'] },
      { order_ids: ['101'] },
    );

    expect(response.statusCode).toBe(200);
    expect(response.data).toMatchObject({
      post_id: '55',
      order_ids: ['101'],
      sent_count: 0,
      already_sent_count: 1,
    });
    expect(
      orderClient.send.mock.calls.some(
        ([pattern]) => pattern.cmd === 'order.update',
      ),
    ).toBe(false);
    expect(postRepo.save).not.toHaveBeenCalled();
  });

  it('repairs an already sent canceled order that is still held by the courier', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED_SENT,
                  canceled_post_id: '55',
                  branch_id: '10',
                  courier_id: '7',
                  holder_type: 'COURIER',
                  holder_branch_id: null,
                  holder_courier_id: '7',
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({
        id: '55',
        courier_id: '7',
        branch_id: '10',
        status: Post_status.CANCELED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) => Promise.resolve(post)),
    });
    const branchClient = {
      send: jest.fn(() =>
        of({
          data: {
            branch_id: '10',
            role: 'COURIER',
          },
        }),
      ),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    const response = await service.createCanceledPost(
      { id: '7', roles: ['courier'] },
      { order_ids: ['101'] },
    );

    expect(response.statusCode).toBe(200);
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '101',
        dto: {
          canceled_post_id: '55',
          status: Order_status.CANCELLED_SENT,
          branch_id: '10',
          courier_id: null,
          assigned_at: null,
        },
      }),
    );
    expect(postRepo.save).not.toHaveBeenCalled();
  });

  it('repairs an already sent canceled order with a missing holder branch', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED_SENT,
                  canceled_post_id: '55',
                  branch_id: '10',
                  courier_id: null,
                  holder_type: 'BRANCH',
                  holder_branch_id: null,
                  holder_courier_id: null,
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue({
        id: '55',
        courier_id: '7',
        branch_id: '10',
        status: Post_status.CANCELED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) => Promise.resolve(post)),
    });
    const branchClient = {
      send: jest.fn(() =>
        of({
          data: {
            branch_id: '10',
            role: 'COURIER',
          },
        }),
      ),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    const response = await service.createCanceledPost(
      { id: '7', roles: ['courier'] },
      { order_ids: ['101'] },
    );

    expect(response.statusCode).toBe(200);
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '101',
        dto: {
          canceled_post_id: '55',
          status: Order_status.CANCELLED_SENT,
          branch_id: '10',
          courier_id: null,
          assigned_at: null,
        },
      }),
    );
    expect(postRepo.save).not.toHaveBeenCalled();
  });

  it('moves already sent canceled orders from an inactive post into the active post', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED_SENT,
                  canceled_post_id: 'old-post',
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      find: jest.fn().mockResolvedValue([]),
      // Faol CANCELED pochta yo'q; 'old-post' — kuryerning O'Z nofaol
      // (filial qisman qabul qilgan) qaytish pochtasi: egalik tekshiruvi uni
      // holat filtrisiz o'qiydi va ruxsat beradi (qonuniy hol).
      findOne: jest.fn(
        (query: { where?: { id?: string; status?: Post_status } }) =>
          Promise.resolve(
            query?.where?.id === 'old-post' && query.where.status === undefined
              ? {
                  id: 'old-post',
                  courier_id: '7',
                  branch_id: '10',
                  status: Post_status.CANCELED_RECEIVED,
                }
              : null,
          ),
      ),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '55' }),
      ),
    });
    const branchClient = {
      send: jest.fn(() =>
        of({
          data: {
            branch_id: '10',
            role: 'COURIER',
          },
        }),
      ),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    const response = await service.createCanceledPost(
      { id: '7', roles: ['courier'] },
      { order_ids: ['101'] },
    );

    expect(response.statusCode).toBe(200);
    expect(postRepo.save).toHaveBeenCalled();
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '101',
        dto: expect.objectContaining({
          canceled_post_id: '55',
          status: Order_status.CANCELLED_SENT,
          branch_id: '10',
          courier_id: null,
          assigned_at: null,
        }),
      }),
    );
  });

  it('rejects a canceled order owned by another courier', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED,
                  courier_id: '99',
                  holder_type: 'COURIER',
                  holder_branch_id: '10',
                  holder_courier_id: '99',
                  total_price: 1_000_000,
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '55' }),
      ),
    });
    const branchClient = {
      send: jest.fn(() => of({ data: { branch_id: '10', role: 'COURIER' } })),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    await expect(
      service.createCanceledPost(
        { id: '7', roles: ['courier'] },
        { order_ids: ['101'] },
      ),
    ).rejects.toBeInstanceOf(RpcException);
    expect(postRepo.save).not.toHaveBeenCalled();
  });

  it('keeps received branch orders sent until HQ receives them', async () => {
    const orderClient = statefulOrders([
      {
        id: '101',
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '55',
        total_price: 1_000_000,
        region_id: '14',
      },
    ]);
    const postRepo = {
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query: jest.fn().mockResolvedValue([]) }),
        ),
      },
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({
        id: '55',
        courier_id: '7',
        branch_id: '10',
        status: Post_status.CANCELED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
      save: jest.fn((post) => Promise.resolve(post)),
    };
    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };
    // o10nrbkB (BG5): jo'natuvchi (post.courier_id=7) — filial 10 kuryeri.
    const branchClient = {
      send: jest.fn((pattern: { cmd: string }) =>
        pattern.cmd === 'branch.user.find_by_user'
          ? of({ data: { branch_id: '10', role: 'COURIER' } })
          : of({ data: { id: '1', type: 'HQ' } }),
      ),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      activityLog as any,
    );

    await service.receiveCanceledPost(
      { id: '8', roles: ['manager'], branch_id: '10' },
      '55',
      { order_ids: ['101'] },
    );

    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      {
        id: '101',
        dto: {
          status: Order_status.CANCELLED,
          branch_id: '10',
          courier_id: null,
          assigned_at: null,
          canceled_post_id: null,
        },
        requester: {
          id: '8',
          roles: ['manager'],
          note: 'Canceled order received by branch manager',
          canceled_post_sender: {
            user_id: '7',
            role: 'COURIER',
            branch_id: '10',
          },
          // Filial qabuli ham qulf ostida tekshiriladi (2026-12-19).
          canceled_post_guard: { post_id: '55' },
        },
      },
    );
    // Eski pochtalar: qabul qilingan bekor pochta hisoblagichlari nolga
    // tushmaydi — AYNAN qabul qilingan buyurtmalar soni/summasi qoladi.
    expect(postRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: Post_status.CANCELED_RECEIVED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
    );
  });

  it('returns unreceived courier canceled orders to the courier ordinary list', async () => {
    const orderClient = statefulOrders([
      {
        id: '101',
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '55',
        total_price: 1_000_000,
        region_id: '14',
      },
      {
        id: '102',
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '55',
        total_price: 500_000,
        region_id: '14',
      },
    ]);
    const sourcePost = {
      id: '55',
      courier_id: '7',
      branch_id: '10',
      region_id: '14',
      status: Post_status.CANCELED,
      order_quantity: 2,
      post_total_price: 1_500_000,
    };
    const postRepo = {
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query: jest.fn().mockResolvedValue([]) }),
        ),
      },
      find: jest.fn().mockResolvedValue([]),
      // Qaytarish pochtasi hali yo'q; manba pochta — id bo'yicha.
      findOne: jest.fn(({ where }: { where: { id?: string } }) =>
        Promise.resolve(where.id === '55' ? { ...sourcePost } : null),
      ),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '66' }),
      ),
    };
    const branchClient = {
      send: jest.fn(() => of({ data: { id: '1', type: 'HQ' } })),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    );

    const response = await service.receiveCanceledPost(
      { id: '8', roles: ['manager'], branch_id: '10' },
      '55',
      { order_ids: ['101'] },
    );

    expect(response.data).toEqual(
      expect.objectContaining({
        order_ids: ['101'],
        returned_order_ids: ['102'],
        returned_to: 'COURIER',
        remaining_order_ids: [],
        requeued_post_ids: [],
        post_closed: true,
      }),
    );
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '102',
        dto: {
          status: Order_status.CANCELLED,
          branch_id: '10',
          courier_id: '7',
          assigned_at: null,
          canceled_post_id: null,
        },
      }),
    );
    expect(postRepo.create).not.toHaveBeenCalled();
    // Eski pochtalar: qabul qilingani hisobda qoladi, kelmagani (102) — iz.
    expect(postRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '55',
        status: Post_status.CANCELED_RECEIVED,
        order_quantity: 1,
        post_total_price: 1_000_000,
        unreceived_orders: [{ order_id: '102', at: expect.any(String) }],
      }),
    );
  });

  it('creates an HQ canceled post from the manager branch', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED,
                  branch_id: '10',
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const branchClient = {
      send: jest.fn(() => of({ data: { id: '1', type: 'HQ' } })),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '77' }),
      ),
    });
    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      activityLog as any,
    );

    const response = await service.createCanceledPost(
      { id: '8', roles: ['manager'], branch_id: '10' },
      { order_ids: ['101'] },
    );

    expect(response.data).toEqual(
      expect.objectContaining({
        post_id: '77',
        source_branch_id: '10',
        destination_branch_id: '1',
      }),
    );
    expect(postRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        branch_id: '1',
        status: Post_status.CANCELED,
      }),
    );
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      {
        id: '101',
        dto: {
          canceled_post_id: '77',
          status: Order_status.CANCELLED_SENT,
          branch_id: '1',
          courier_id: null,
          assigned_at: null,
        },
        requester: {
          id: '8',
          roles: ['manager'],
          note: 'Branch canceled post sent to HQ',
          // O'qilgan holat: shu orada o'zgargan buyurtma yozilmaydi (409).
          canceled_send_guard: expect.objectContaining({
            status: Order_status.CANCELLED,
            canceled_post_id: null,
          }) as unknown,
        },
      },
    );
  });

  it('uses current holder branch when manager sends a received courier cancellation to HQ', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED,
                  branch_id: '1',
                  holder_type: 'BRANCH',
                  holder_branch_id: '10',
                  canceled_post_id: null,
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const branchClient = {
      send: jest.fn(() => of({ data: { id: '1', type: 'HQ' } })),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '77' }),
      ),
    });
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    );

    const response = await service.createCanceledPost(
      { id: '8', roles: ['manager'], branch_id: '10' },
      { order_ids: ['101'] },
    );

    expect(response.statusCode).toBe(200);
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '101',
        dto: {
          canceled_post_id: '77',
          status: Order_status.CANCELLED_SENT,
          branch_id: '1',
          courier_id: null,
          assigned_at: null,
        },
      }),
    );
  });

  it('sends a courier cancellation already received by the manager to HQ', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED,
                  branch_id: '10',
                  canceled_post_id: null,
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const branchClient = {
      send: jest.fn(() => of({ data: { id: '1', type: 'HQ' } })),
    };
    const postRepo = withSendLock({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) =>
        Promise.resolve({ ...post, id: post.id ?? '77' }),
      ),
    });
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    );

    await service.createCanceledPost(
      { id: '8', roles: ['manager'], branch_id: '10' },
      { order_ids: ['101'] },
    );

    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '101',
        dto: {
          canceled_post_id: '77',
          status: Order_status.CANCELLED_SENT,
          branch_id: '1',
          courier_id: null,
          assigned_at: null,
        },
      }),
    );
  });

  it('does not reject or duplicate an already sent manager cancellation', async () => {
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({
            data: {
              data: [
                {
                  id: '101',
                  status: Order_status.CANCELLED_SENT,
                  canceled_post_id: '77',
                  branch_id: '1',
                  holder_type: 'BRANCH',
                  holder_branch_id: '1',
                  total_price: 1_000_000,
                  region_id: '1',
                },
              ],
            },
          });
        }
        return of({ statusCode: 200 });
      }),
    };
    const branchClient = {
      send: jest.fn(() => of({ data: { id: '1', type: 'HQ' } })),
    };
    const postRepo = withSendLock({
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({
        id: '77',
        courier_id: '8',
        branch_id: '1',
        status: Post_status.CANCELED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) => Promise.resolve(post)),
    });
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn(), query: jest.fn() } as any,
    );

    const response = await service.createCanceledPost(
      { id: '8', roles: ['manager'], branch_id: '10' },
      { order_ids: ['101'] },
    );

    expect(response.statusCode).toBe(200);
    expect(response.data).toMatchObject({
      post_id: '77',
      order_ids: ['101'],
      sent_count: 0,
      already_sent_count: 1,
    });
    expect(
      orderClient.send.mock.calls.some(
        ([pattern]) => pattern.cmd === 'order.update',
      ),
    ).toBe(false);
    expect(postRepo.save).not.toHaveBeenCalled();
  });

  it('keeps canceled orders open when HQ receives the manager post', async () => {
    const orderClient = statefulOrders([
      {
        id: '101',
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '77',
        total_price: 1_000_000,
        region_id: '14',
      },
    ]);
    const branchClient = {
      send: jest.fn((pattern: { cmd: string }) =>
        pattern.cmd === 'branch.user.find_by_user'
          ? of({ data: { branch_id: '10', role: 'MANAGER' } })
          : of({ data: { id: '1', type: 'HQ' } }),
      ),
    };
    const postRepo = {
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query: jest.fn().mockResolvedValue([]) }),
        ),
      },
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({
        id: '77',
        courier_id: '8',
        branch_id: '1',
        status: Post_status.CANCELED,
        order_quantity: 1,
        post_total_price: 1_000_000,
      }),
      save: jest.fn((post) => Promise.resolve(post)),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    );

    await service.receiveCanceledPost({ id: '1', roles: ['admin'] }, '77', {
      order_ids: ['101'],
    });

    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      {
        id: '101',
        dto: {
          status: Order_status.CANCELLED,
          branch_id: '1',
          courier_id: null,
          assigned_at: null,
          canceled_post_id: null,
        },
        requester: {
          id: '1',
          roles: ['admin'],
          note: 'Canceled order received by HQ and held for market handover',
          canceled_post_sender: {
            user_id: '8',
            role: 'MANAGER',
            branch_id: '10',
          },
          // Shu orada boshqa xodim qabul qilgan/qaytargan bo'lsa — 409.
          canceled_post_guard: { post_id: '77' },
        },
      },
    );
  });

  it('keeps unreceived HQ canceled orders in the post until HQ returns them', async () => {
    // Egasi qarori (2026-11-03): HQ qisman qabul qilsa qolgani o'zi filialga
    // qaytmaydi — pochtada kutadi (qaytarish — `returnCanceledOrdersToSender`).
    const rows = [
      {
        id: '101',
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '77',
        total_price: 1_000_000,
        region_id: '14',
      },
      {
        id: '102',
        status: Order_status.CANCELLED_SENT,
        canceled_post_id: '77',
        total_price: 500_000,
        region_id: '14',
      },
    ];
    const orderClient: { send: jest.Mock } = {
      send: jest.fn(
        (
          pattern: { cmd: string },
          payload?: { id?: string; dto?: Record<string, unknown> },
        ): unknown => {
          if (isUpdateManyCmd(pattern.cmd)) {
            return expandUpdateMany(orderClient.send, payload as never);
          }
          if (pattern.cmd === 'order.find_all') {
            return of({
              data: {
                data: rows
                  .filter((row) => row.status === Order_status.CANCELLED_SENT)
                  .map((row) => ({ ...row })),
              },
            });
          }
          if (pattern.cmd === 'order.update') {
            const row = rows.find(({ id }) => id === payload?.id);
            if (row) Object.assign(row, payload?.dto);
          }
          return of({ statusCode: 200 });
        },
      ),
    };
    const sourcePost = {
      id: '77',
      courier_id: '8',
      branch_id: '1',
      region_id: '14',
      status: Post_status.CANCELED,
      order_quantity: 2,
      post_total_price: 1_500_000,
    };
    const branchClient = {
      send: jest.fn((pattern: { cmd: string }) =>
        pattern.cmd === 'branch.user.find_by_user'
          ? of({ data: { branch_id: '10', role: 'MANAGER' } })
          : of({ data: { id: '1', type: 'HQ' } }),
      ),
    };
    const postRepo = {
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query: jest.fn().mockResolvedValue([]) }),
        ),
      },
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({ ...sourcePost }),
      create: jest.fn((payload) => payload),
      save: jest.fn((post) => Promise.resolve(post)),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      routeUpdateMany(orderClient) as any,
      branchClient as any,
      {} as any,
      {} as any,
      { log: jest.fn().mockResolvedValue(undefined), query: jest.fn() } as any,
    );

    const response = await service.receiveCanceledPost(
      { id: '1', roles: ['admin'] },
      '77',
      { order_ids: ['101'] },
    );

    expect(response.data).toEqual(
      expect.objectContaining({
        order_ids: ['101'],
        remaining_order_ids: ['102'],
        requeued_post_ids: [],
        post_status: Post_status.CANCELED,
        post_closed: false,
      }),
    );
    expect(postRepo.create).not.toHaveBeenCalled();
    expect(
      orderClient.send.mock.calls.some(
        ([pattern, payload]) =>
          pattern.cmd === 'order.update' &&
          (payload as { id?: string })?.id === '102',
      ),
    ).toBe(false);
    // Hisob o'zgarmadi (qabul qilingan + kutayotgan) — saqlash shart emas.
    expect(postRepo.save).not.toHaveBeenCalled();
  });
});
