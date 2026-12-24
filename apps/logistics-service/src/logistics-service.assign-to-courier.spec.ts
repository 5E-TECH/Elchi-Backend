import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import { LogisticsServiceService } from './logistics-service.service';
import { Order_status, Post_status, startOfTashkentDay } from '@app/common';

describe('LogisticsServiceService assignOrdersToCourier', () => {
  function setup(options?: {
    orders?: Array<Record<string, unknown>>;
    managerBranchId?: string;
    managerRole?: string;
    branchUsers?: Array<Record<string, unknown>>;
    openPost?: Record<string, unknown> | null;
  }) {
    const ordersMap = new Map<string, any>();
    const baseOrders = options?.orders ?? [
      {
        id: '101',
        branch_id: '10',
        status: Order_status.RECEIVED,
        courier_id: null,
        post_id: null,
        total_price: 100000,
        region_id: '1',
      },
      {
        id: '102',
        branch_id: '10',
        status: Order_status.NEW,
        courier_id: null,
        post_id: null,
        total_price: 150000,
        region_id: '1',
      },
    ];

    for (const order of baseOrders) {
      ordersMap.set(String(order.id), { ...order });
    }

    const orderClient = {
      send: jest.fn((pattern: { cmd: string }, payload: any) => {
        // (2026-12-24) biriktirish buyurtmalarni bitta find_all (search_order_ids) bilan o'qiydi.
        if (pattern.cmd === 'order.find_all') {
          const ids: string[] = payload?.query?.search_order_ids ?? [];
          return of({
            data: {
              data: ids.map((id) => ordersMap.get(String(id))).filter(Boolean),
            },
          });
        }
        if (pattern.cmd === 'order.find_by_id') {
          const row = ordersMap.get(String(payload.id));
          if (!row) {
            throw new RpcException({ statusCode: 404, message: 'not found' });
          }
          return of(row);
        }
        if (pattern.cmd === 'order.update') {
          const row = ordersMap.get(String(payload.id));
          if (!row) {
            throw new Error('not found');
          }
          Object.assign(row, payload.dto ?? {});
          return of({ ok: true });
        }
        return of({});
      }),
    };

    const branchClient = {
      send: jest.fn((pattern: { cmd: string }, payload: any) => {
        if (pattern.cmd === 'branch.user.find_by_user') {
          return of({
            data: {
              branch_id: options?.managerBranchId ?? '10',
              role: options?.managerRole ?? 'MANAGER',
              user_id: payload.user_id,
              // Filial qatori (tuman qamrovi): 1-viloyat = buyurtmalar viloyati.
              branch: {
                id: options?.managerBranchId ?? '10',
                type: 'REGIONAL',
                region_id: '1',
              },
            },
          });
        }
        if (pattern.cmd === 'branch.user.find_by_branch') {
          return of({
            data: options?.branchUsers ?? [
              { user_id: '44', role: 'COURIER' },
              { user_id: '77', role: 'MANAGER' },
            ],
          });
        }
        return of({ data: null });
      }),
    };

    const postRepo = {
      findOne: jest.fn((query: any) => {
        if (query?.where?.status === Post_status.SENT) {
          return Promise.resolve(
            options?.openPost === undefined
              ? {
                  id: 'p-open',
                  courier_id: '44',
                  status: Post_status.SENT,
                  order_quantity: 3,
                  post_total_price: 300000,
                }
              : options.openPost,
          );
        }
        return Promise.resolve(null);
      }),
      create: jest.fn((payload: Record<string, unknown>) => payload),
      save: jest.fn((entity: Record<string, unknown>) =>
        Promise.resolve({
          ...entity,
          id: String((entity.id as string | number | undefined) ?? 'p-new'),
        }),
      ),
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query: jest.fn().mockResolvedValue([]) }),
        ),
      },
      remove: jest.fn(() => Promise.resolve(undefined)),
    };

    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      logChange: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({
        items: [],
        meta: { page: 1, limit: 50, total: 0, totalPages: 1 },
      }),
      findByEntity: jest.fn().mockResolvedValue([]),
      findByUser: jest.fn().mockResolvedValue([]),
    };

    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      orderClient as any,
      branchClient as any,
      { send: jest.fn(() => of({})) } as any,
      { send: jest.fn(() => of({})) } as any,
      activityLog as any,
    );

    return {
      service,
      orderClient,
      branchClient,
      postRepo,
      ordersMap,
      activityLog,
    };
  }

  async function expectRpcStatus(
    promise: Promise<unknown>,
    expectedStatus: number,
    expectedMessagePart?: string,
  ) {
    try {
      await promise;
      throw new Error('Expected RpcException');
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      const payload = (error as RpcException).getError() as {
        statusCode?: number;
        message?: string;
      };
      expect(payload?.statusCode).toBe(expectedStatus);
      if (expectedMessagePart) {
        expect(String(payload?.message ?? '')).toContain(expectedMessagePart);
      }
    }
  }

  it('assigns multiple orders to one courier and reuses existing open post', async () => {
    const { service, orderClient, postRepo } = setup();

    const result: any = await service.assignOrdersToCourier(
      { id: '77', roles: ['branch'] },
      { order_ids: ['101', '102'], courier_id: '44' },
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls.length).toBeGreaterThanOrEqual(3);
    expect(postRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'p-open',
        order_quantity: 5,
      }),
    );
    expect(result.data.assigned_count).toBe(2);
    expect(result.data.post_id).toBe('p-open');
  });

  it('⭐ (2026-12-24) buyurtmalar bitta `order.find_all` bilan o‘qiladi — har biriga `order.find_by_id` emas', async () => {
    const orders = Array.from({ length: 40 }, (_, index) => ({
      id: String(201 + index),
      branch_id: '10',
      status: Order_status.RECEIVED,
      courier_id: null,
      post_id: null,
      total_price: 1000,
      region_id: '1',
    }));
    const { service, orderClient } = setup({ orders });

    const result: any = await service.assignOrdersToCourier(
      { id: '77', roles: ['branch'] },
      { order_ids: orders.map((order) => order.id), courier_id: '44' },
    );

    const calls = (cmd: string) =>
      orderClient.send.mock.calls.filter(
        ([pattern]: [{ cmd: string }]) => pattern.cmd === cmd,
      );
    expect(calls('order.find_by_id')).toHaveLength(0);
    expect(calls('order.find_all')).toHaveLength(1);
    expect(calls('order.find_all')[0][1].query).toEqual(
      expect.objectContaining({
        search_order_ids: orders.map((order) => order.id),
        fetch_all: true,
      }),
    );
    expect(result.data.assigned_count).toBe(40);
  });

  it('har kun alohida pochta: faqat bugungi ochiq pochta qayta ishlatiladi (Toshkent kuni)', async () => {
    const { service, postRepo } = setup();

    await service.assignOrdersToCourier(
      { id: '77', roles: ['branch'] },
      { order_ids: ['101', '102'], courier_id: '44' },
    );

    const sentLookup = postRepo.findOne.mock.calls
      .map(([query]: [any]) => query?.where)
      .find((where: any) => where?.status === Post_status.SENT);
    expect(sentLookup?.createdAt?.type).toBe('moreThanOrEqual');
    expect(sentLookup?.createdAt?.value).toEqual(
      startOfTashkentDay(new Date()),
    );
  });

  it('creates new post when courier has no open SENT post', async () => {
    const { service, postRepo } = setup({ openPost: null });

    const result: any = await service.assignOrdersToCourier(
      { id: '77', roles: ['branch'] },
      { order_ids: ['101', '102'], courier_id: '44' },
    );

    expect(postRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        courier_id: '44',
        status: Post_status.SENT,
      }),
    );
    expect(result.data.post_created).toBe(true);
    expect(result.data.post_id).toBe('p-new');
  });

  it('⭐ bittasi yozilmasa — qolganlari kuryerda qoladi, pochta o‘chirilmaydi, sababi javobda', async () => {
    const { service, orderClient, postRepo, ordersMap } = setup({
      openPost: null,
    });
    const original = orderClient.send.getMockImplementation()!;
    orderClient.send.mockImplementation((pattern, payload) => {
      if (pattern.cmd === 'order.update' && String(payload.id) === '102') {
        throw new RpcException({
          statusCode: 409,
          message: 'x',
          reason: 'courier_scan_conflict',
        });
      }
      return original(pattern, payload);
    });

    const result: any = await service.assignOrdersToCourier(
      { id: '77', roles: ['branch'] },
      { order_ids: ['101', '102'], courier_id: '44' },
    );

    expect(result.data).toMatchObject({
      assigned_count: 1,
      assigned_order_ids: ['101'],
      already_assigned_order_ids: [],
      failed: [
        {
          order_id: '102',
          reason: 'changed',
          message: expect.stringContaining("ro'yxatni yangilang") as unknown,
        },
      ],
    });
    expect(postRepo.remove).not.toHaveBeenCalled();
    expect(ordersMap.get('101')).toMatchObject({
      status: Order_status.ON_THE_ROAD,
      courier_id: '44',
      post_id: 'p-new',
    });
    expect(postRepo.save).toHaveBeenLastCalledWith({
      id: 'p-new',
      order_quantity: 1,
      post_total_price: 100000,
    });
  });

  it('⭐ qayta bosish — 200, hech narsa qayta yozilmaydi', async () => {
    const { service, orderClient } = setup();
    const dto = { order_ids: ['101', '102'], courier_id: '44' };
    const manager = { id: '77', roles: ['branch'] };

    await service.assignOrdersToCourier(manager, dto);
    const updates = () =>
      orderClient.send.mock.calls.filter(
        ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
      ).length;
    const before = updates();
    const again: any = await service.assignOrdersToCourier(manager, dto);

    expect(again.data).toMatchObject({
      assigned_count: 0,
      already_assigned_order_ids: ['101', '102'],
      failed: [],
      post_id: 'p-open',
    });
    expect(updates()).toBe(before);
  });

  it('boshqa kuryerdagi yo‘ldagi buyurtma — avvalgidek 400', async () => {
    const { service } = setup({
      orders: [
        {
          id: '101',
          branch_id: '10',
          status: Order_status.ON_THE_ROAD,
          courier_id: '45',
        },
      ],
    });
    await expectRpcStatus(
      service.assignOrdersToCourier(
        { id: '77', roles: ['branch'] },
        { order_ids: ['101'], courier_id: '44' },
      ),
      400,
      'holati mos emas',
    );
  });

  it('fails when orders are from mixed branches (no order update)', async () => {
    const { service, orderClient } = setup({
      orders: [
        {
          id: '101',
          branch_id: '10',
          status: Order_status.RECEIVED,
          courier_id: null,
          post_id: null,
          total_price: 100000,
          region_id: '1',
        },
        {
          id: '102',
          branch_id: '11',
          status: Order_status.NEW,
          courier_id: null,
          post_id: null,
          total_price: 150000,
          region_id: '1',
        },
      ],
    });

    await expectRpcStatus(
      service.assignOrdersToCourier(
        { id: '77', roles: ['branch'] },
        { order_ids: ['101', '102'], courier_id: '44' },
      ),
      400,
      'turli filiallardan',
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  it('fails when courier is not COURIER in manager branch', async () => {
    const { service, orderClient } = setup({
      branchUsers: [{ user_id: '44', role: 'OPERATOR' }],
    });

    await expectRpcStatus(
      service.assignOrdersToCourier(
        { id: '77', roles: ['branch'] },
        { order_ids: ['101', '102'], courier_id: '44' },
      ),
      400,
      'kuryer sifatida biriktirilmagan',
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  it('fails when any order already assigned to another courier', async () => {
    const { service, orderClient } = setup({
      orders: [
        {
          id: '101',
          branch_id: '10',
          status: Order_status.RECEIVED,
          courier_id: null,
          post_id: null,
          total_price: 100000,
          region_id: '1',
        },
        {
          id: '102',
          branch_id: '10',
          status: Order_status.RECEIVED,
          courier_id: '99',
          post_id: 'p-99',
          total_price: 150000,
          region_id: '1',
        },
      ],
    });

    await expectRpcStatus(
      service.assignOrdersToCourier(
        { id: '77', roles: ['branch'] },
        { order_ids: ['101', '102'], courier_id: '44' },
      ),
      400,
      'Buyurtma №EL-100102 allaqachon boshqa kuryerga biriktirilgan',
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  it("sotilgan buyurtma: 400, oddiy o'zbekcha sabab (ichki holat kodlarisiz), hech narsa yozilmaydi", async () => {
    const { service, orderClient } = setup({
      orders: [
        {
          id: '101',
          branch_id: '10',
          status: Order_status.RECEIVED,
          courier_id: null,
          post_id: null,
          total_price: 100000,
          region_id: '1',
        },
        {
          id: '588',
          branch_id: '10',
          status: Order_status.SOLD,
          courier_id: null,
          post_id: null,
          total_price: 150000,
          region_id: '1',
        },
      ],
    });

    await expectRpcStatus(
      service.assignOrdersToCourier(
        { id: '77', roles: ['branch'] },
        { order_ids: ['101', '588'], courier_id: '44' },
      ),
      400,
      'Buyurtma №EL-100588 holati mos emas: kuryerga faqat yangi, qabul qilingan yoki kutilayotgan buyurtma biriktiriladi',
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  describe("biriktirib bo'lmaydigan buyurtmalar — hammasi bitta javobda (eskirgan savat)", () => {
    const order = (
      id: string,
      status: Order_status,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      branch_id: '10',
      status,
      courier_id: null,
      post_id: null,
      total_price: 100000,
      region_id: '1',
      ...extra,
    });
    const reject = async (
      orders: Array<Record<string, unknown>>,
      ids: string[],
      requester: { id: string; roles: string[] } = {
        id: '77',
        roles: ['branch'],
      },
    ) => {
      const { service, orderClient } = setup({ orders });
      const error = await service
        .assignOrdersToCourier(requester, { order_ids: ids, courier_id: '44' })
        .then(
          () => {
            throw new Error('Expected RpcException');
          },
          (caught: unknown) => caught,
        );
      expect(error).toBeInstanceOf(RpcException);
      const updates = orderClient.send.mock.calls.filter(
        ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
      );
      expect(updates).toHaveLength(0);
      return (error as RpcException).getError() as {
        statusCode: number;
        message: string;
        data: {
          reason?: string;
          details?: { order_ids: string[]; statuses: string[] };
        } | null;
      };
    };

    it('sotilgan, yopilgan va topilmagan — id va holatlari `details` da, matnda hamma raqam', async () => {
      const body = await reject(
        [
          order('101', Order_status.RECEIVED),
          order('588', Order_status.SOLD),
          order('589', Order_status.CLOSED),
        ],
        ['588', '101', '589', '700'],
      );

      expect(body.statusCode).toBe(400);
      expect(body.message).toContain(
        'Buyurtmalar №EL-100588, №EL-100589 holati mos emas',
      );
      expect(body.data).toMatchObject({
        reason: 'orders_not_assignable',
        details: {
          order_ids: ['588', '589', '700'],
          statuses: [Order_status.SOLD, Order_status.CLOSED, 'deleted'],
        },
      });
    });

    it('faqat topilmagan buyurtma — avvalgidek 404, id si bilan', async () => {
      const body = await reject(
        [order('101', Order_status.RECEIVED)],
        ['101', '700'],
      );
      expect(body.statusCode).toBe(404);
      expect(body.data?.details).toEqual({
        order_ids: ['700'],
        statuses: ['deleted'],
      });
    });

    it('filial xodimi: begona filial buyurtmasining holati ochilmaydi — `other_branch`, 403 matni avvalgidek', async () => {
      const body = await reject(
        [order('900', Order_status.SOLD, { holder_branch_id: '11' })],
        ['900'],
      );
      expect(body.statusCode).toBe(403);
      expect(body.message).toContain("faqat o'z filiali");
      expect(body.data?.details).toEqual({
        order_ids: ['900'],
        statuses: ['other_branch'],
      });
    });

    it("SA: sotilgan buyurtma boshqa filialda bo'lsa ham «filialga mos emas» emas, holati aytiladi", async () => {
      const body = await reject(
        [
          order('588', Order_status.SOLD, { branch_id: '11' }),
          order('101', Order_status.RECEIVED),
        ],
        ['588', '101'],
        { id: '1', roles: ['superadmin'] },
      );
      expect(body.statusCode).toBe(400);
      expect(body.message).toContain('Buyurtma №EL-100588 holati mos emas');
      expect(body.data?.details).toEqual({
        order_ids: ['588'],
        statuses: [Order_status.SOLD],
      });
    });

    it('buyurtmani o`qib bo`lmadi (502) «topilmadi» emas — yuqoriga chiqadi', async () => {
      const { service, orderClient } = setup();
      orderClient.send.mockImplementation((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') throw new Error('timeout');
        return of({});
      });
      await expectRpcStatus(
        service.assignOrdersToCourier(
          { id: '77', roles: ['branch'] },
          { order_ids: ['101'], courier_id: '44' },
        ),
        502,
      );
    });
  });
});
