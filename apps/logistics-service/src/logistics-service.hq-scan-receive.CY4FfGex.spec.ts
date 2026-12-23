import { of, throwError } from 'rxjs';
import { Order_status, Post_status } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';
import { decideHqScanReceive } from './cancelled-hq-scan-receive';
import {
  expandUpdateMany,
  isUpdateManyCmd,
} from './testing/order-update-many.mock';

/**
 * CY4FfGex — «Pochta → Rad etilgan → Tezkor qabul» (ega so'rovi 2026-12-03):
 * bekor qilingan va filialda turgan buyurtma skanerlansa HQ darhol qabul
 * qiladi — viloyati va qaytish pochtasiga solingan-solinmaganidan qat'i nazar.
 * HQ = '1'; filiallar: Samarqand '10' (viloyat 14), Andijon '20' (viloyat 3).
 */
type Row = Record<string, unknown>;

const HQ = '1';

/** «Bekor · filialda» — filial kuryer pochtasini qabul qilgan, HQ ga jo'natmagan. */
const atBranch = (id: string, branchId: string, regionId: string): Row => ({
  id,
  status: Order_status.CANCELLED,
  qr_code_token: `tok-${id}`,
  post_id: '500',
  canceled_post_id: null,
  branch_id: branchId,
  region_id: regionId,
  holder_type: 'BRANCH',
  holder_branch_id: branchId,
  holder_courier_id: null,
  courier_id: null,
  total_price: 100_000,
});

/** Filial menejeri HQ ga jo'natgan bekor pochtadagi («Bekor · yo'lda»). */
const sentToHq = (id: string, postId = '77'): Row => ({
  id,
  status: Order_status.CANCELLED_SENT,
  qr_code_token: `tok-${id}`,
  post_id: '500',
  canceled_post_id: postId,
  branch_id: HQ,
  region_id: '14',
  holder_type: 'HQ',
  holder_branch_id: null,
  holder_courier_id: null,
  courier_id: null,
  total_price: 250_000,
});

describe('CY4FfGex — decideHqScanReceive (sof qoida)', () => {
  it('«Bekor · filialda» → branch (filial id bilan)', () => {
    expect(decideHqScanReceive(atBranch('1', '10', '14'), HQ)).toEqual({
      kind: 'branch',
      branchId: '10',
    });
  });

  it("«Bekor · yo'lda» → post (pochta id bilan)", () => {
    expect(decideHqScanReceive(sentToHq('2', '77'), HQ)).toEqual({
      kind: 'post',
      postId: '77',
    });
  });

  it("«Bekor · kuryerda» → courier (ega 2026-12-21: kuryer qo'lida bo'lsa ham)", () => {
    expect(
      decideHqScanReceive(
        {
          status: 'cancelled',
          holder_type: 'COURIER',
          holder_courier_id: '9',
          holder_branch_id: '10',
        },
        HQ,
      ),
    ).toEqual({ kind: 'courier', courierId: '9', branchId: '10' });
    // Eski qator: holder yozilmagan, kuryer `courier_id` da.
    expect(
      decideHqScanReceive(
        { status: 'cancelled', holder_type: null, courier_id: '9' },
        HQ,
      ),
    ).toEqual({ kind: 'courier', courierId: '9', branchId: null });
    // Bosh ofis kuryeri — filial nomi kerak emas.
    expect(
      decideHqScanReceive(
        {
          status: 'cancelled',
          holder_type: 'COURIER',
          holder_courier_id: '9',
          holder_branch_id: HQ,
          post_id: null,
        },
        HQ,
      ),
    ).toEqual({ kind: 'courier', courierId: '9', branchId: null });
  });

  it('«Bekor · Bosh ofisda» (holder HQ yoki holder_branch = HQ) → already', () => {
    expect(
      decideHqScanReceive(
        { status: 'cancelled', holder_type: 'HQ', post_id: '5' },
        HQ,
      ).kind,
    ).toBe('already');
    expect(
      decideHqScanReceive(
        {
          status: 'cancelled',
          holder_type: 'BRANCH',
          holder_branch_id: HQ,
          post_id: '5',
        },
        HQ,
      ).kind,
    ).toBe('already');
  });

  it.each([
    [{ status: 'on the road' }, 'order_not_cancelled'],
    [{ status: 'sold' }, 'order_not_cancelled'],
    [
      { status: 'waiting', holder_type: 'COURIER', holder_courier_id: '9' },
      'order_not_cancelled',
    ],
    [
      {
        status: 'cancelled',
        holder_type: 'BRANCH',
        holder_branch_id: '10',
        post_id: null,
      },
      'cancelled_before_pickup',
    ],
    [
      { status: 'cancelled (sent)', canceled_post_id: null },
      'cancelled_post_missing',
    ],
    [{ status: 'returned_to_market' }, 'order_handed_to_market'],
    [{ status: 'cancelled', holder_type: 'MARKET' }, 'order_handed_to_market'],
    [{ status: 'closed' }, 'order_closed'],
  ])('rad: %j → %s', (order, reason) => {
    const decision = decideHqScanReceive(order, HQ);
    expect(decision).toMatchObject({ kind: 'reject', reason });
  });

  it("bekor emas — xabarda o'zbekcha holat nomi", () => {
    const decision = decideHqScanReceive({ status: 'on the road' }, HQ);
    expect(decision).toMatchObject({
      kind: 'reject',
      message: expect.stringContaining("«Yo'lda»"),
    });
  });
});

describe('CY4FfGex — hqScanReceiveCanceledOrder', () => {
  function setup(options: {
    orders: Row[];
    posts?: Row[];
    /** `order.update` shu buyurtmada 409 qaytaradi, so'ng `mutate` qo'llanadi. */
    conflictOn?: { orderId: string; mutate: Row };
    senderByUser?: Record<string, Row>;
  }) {
    const orders = new Map<string, Row>(
      options.orders.map((order) => [String(order.id), { ...order }]),
    );
    const posts = new Map<string, Row>(
      (options.posts ?? []).map((post) => [String(post.id), { ...post }]),
    );
    const findOrder = (predicate: (order: Row) => boolean) =>
      [...orders.values()].find(predicate);
    const orderClient = {
      send: jest.fn(
        (
          pattern: { cmd: string },
          payload?: {
            id?: string;
            token?: string;
            ids?: string[];
            dto?: Row;
            query?: Row;
            requester?: Row;
          },
        ): any => {
          if (isUpdateManyCmd(pattern.cmd)) {
            return expandUpdateMany(orderClient.send, payload as any);
          }
          if (pattern.cmd === 'order.find_by_id') {
            const order = orders.get(String(payload?.id));
            return order
              ? of({ ...order })
              : throwError(() => ({ statusCode: 404, message: 'topilmadi' }));
          }
          if (pattern.cmd === 'order.find_by_qr') {
            const order = findOrder(
              (row) => row.qr_code_token === payload?.token,
            );
            return order
              ? of({ statusCode: 200, data: { ...order } })
              : throwError(() => ({
                  statusCode: 404,
                  message: 'Buyurtma topilmadi',
                }));
          }
          if (pattern.cmd === 'order.find_all') {
            const query = payload?.query ?? {};
            const rows = [...orders.values()].filter(
              (order) =>
                (query.canceled_post_id === undefined ||
                  String(order.canceled_post_id) ===
                    String(query.canceled_post_id as string)) &&
                (query.status === undefined || order.status === query.status),
            );
            return of({ data: { data: rows.map((row) => ({ ...row })) } });
          }
          if (pattern.cmd === 'order.update') {
            const orderId = String(payload?.id);
            const order = orders.get(orderId);
            if (options.conflictOn?.orderId === orderId) {
              Object.assign(order ?? {}, options.conflictOn.mutate);
              options.conflictOn = undefined;
              return throwError(() => ({
                statusCode: 409,
                message: `Buyurtma #${orderId} holati o'zgardi`,
                reason: 'hq_cancelled_receive_conflict',
              }));
            }
            // order-service holder qoidasi (resolveHolderFromState) soddalashtirilgan.
            const dto = payload?.dto ?? {};
            Object.assign(order ?? {}, dto);
            if (order && 'branch_id' in dto) {
              const toHq = String(dto.branch_id) === HQ;
              order.holder_type = toHq ? 'HQ' : 'BRANCH';
              order.holder_branch_id = toHq ? null : dto.branch_id;
              order.holder_courier_id = null;
            }
            return of({ statusCode: 200, data: { id: orderId } });
          }
          return of({ statusCode: 200, data: {} });
        },
      ),
    };
    const branchClient = {
      send: jest.fn(
        (
          pattern: { cmd: string },
          payload?: { id?: string; user_id?: string },
        ) => {
          if (pattern.cmd === 'branch.find_hq') {
            return of({ data: { id: HQ, type: 'HQ' } });
          }
          if (pattern.cmd === 'branch.find_by_id') {
            const names: Record<string, string> = {
              '10': 'Samarqand',
              '20': 'Andijon',
            };
            const name = names[String(payload?.id)];
            return of({ data: name ? { id: payload?.id, name } : null });
          }
          if (pattern.cmd === 'branch.user.find_by_user') {
            return of({
              data: options.senderByUser?.[String(payload?.user_id)] ?? null,
            });
          }
          return of({ data: null });
        },
      ),
    };
    const postRepo = {
      find: jest.fn(({ where }: { where: Row }) =>
        Promise.resolve(
          [...posts.values()]
            .filter(
              (post) =>
                post.status === where.status &&
                String(post.courier_id) === String(where.courier_id),
            )
            .map((post) => ({ ...post })),
        ),
      ),
      findOne: jest.fn(({ where }: { where: { id?: unknown } }) => {
        const id = where?.id;
        if (typeof id === 'string' || typeof id === 'number') {
          const post = posts.get(String(id));
          return Promise.resolve(post ? { ...post } : null);
        }
        return Promise.resolve(null);
      }),
      create: jest.fn((payload: Row) => payload),
      save: jest.fn((post: Row) => {
        posts.set(String(post.id), { ...post });
        return Promise.resolve({ ...post });
      }),
      update: jest.fn((id: string, patch: Row) => {
        Object.assign(posts.get(String(id)) ?? {}, patch);
        return Promise.resolve(undefined);
      }),
      delete: jest.fn(() => Promise.resolve(undefined)),
      manager: {
        transaction: jest.fn((run: (manager: unknown) => unknown) =>
          run({ query: jest.fn().mockResolvedValue([]) }),
        ),
      },
    };
    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };
    const identityClient = {
      send: jest.fn((pattern: { cmd: string }, payload?: { ids?: string[] }) =>
        pattern.cmd === 'identity.courier.find_by_ids'
          ? of({
              data: (payload?.ids ?? [])
                .filter((id) => id === '15')
                .map((id) => ({ id, name: 'Ali Valiyev' })),
            })
          : of({ data: [] }),
      ),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      orderClient as any,
      branchClient as any,
      identityClient as any,
      { send: jest.fn(() => of({})) } as any,
      activityLog as any,
    );
    const updates = () =>
      orderClient.send.mock.calls
        .filter(([pattern]) => pattern.cmd === 'order.update')
        .map(
          ([, payload]) => payload as { id: string; dto: Row; requester: Row },
        );
    return { service, orders, posts, updates, activityLog };
  }

  const admin = { id: '2', roles: ['admin'] };
  const hqManager = { id: '3', roles: ['manager'], branch_id: HQ };
  const hqRegistrator = { id: '4', roles: ['registrator'], branch_id: HQ };
  const branchManager = { id: '5', roles: ['manager'], branch_id: '10' };

  const managerPostToHq: Row = {
    id: '77',
    courier_id: '8',
    branch_id: HQ,
    region_id: '14',
    status: Post_status.CANCELED,
    order_quantity: 2,
    post_total_price: 500_000,
    createdAt: new Date(),
  };
  const samarqandManager: Row = {
    branch_id: '10',
    role: 'MANAGER',
    branch: { id: '10', name: 'Samarqand' },
  };

  const rejection = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      const raw = (error as { getError?: () => unknown }).getError?.() ?? error;
      return raw as { statusCode: number; message: string; data: Row | null };
    }
    throw new Error('rad etilishi kerak edi');
  };

  it("pochtasiz «Bekor · filialda» — HQ ga yoziladi, holat o'zgarmaydi, belgi bilan", async () => {
    const ctx = setup({ orders: [atBranch('101', '10', '14')] });

    const response: any = await ctx.service.hqScanReceiveCanceledOrder(admin, {
      qr_token: 'tok-101',
    });

    expect(response.statusCode).toBe(200);
    expect(response.data).toMatchObject({
      order_id: '101',
      qr_code_token: 'tok-101',
      result: 'received',
      source: 'branch',
      from_branch: { id: '10', name: 'Samarqand' },
      post_id: null,
    });
    const [update] = ctx.updates();
    expect(update.id).toBe('101');
    // Holat yuborilmaydi (cancelled qoladi), pul maydonlari yo'q.
    expect(update.dto).toEqual({
      branch_id: HQ,
      courier_id: null,
      assigned_at: null,
    });
    expect(update.requester).toMatchObject({
      id: '2',
      hq_cancelled_receive: { from_branch_id: '10' },
    });
    expect(ctx.orders.get('101')).toMatchObject({
      status: Order_status.CANCELLED,
      holder_type: 'HQ',
    });
    expect(ctx.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_type: 'Order',
        entity_id: '101',
        action: 'logistics.canceled_order_hq_scan_receive',
      }),
    );
  });

  /** Ega 2026-12-21: kuryer qo'lidagi bekor (filialga topshirilmagan). */
  const withCourier = (id: string, courierId = '15'): Row => ({
    ...atBranch(id, '10', '14'),
    holder_type: 'COURIER',
    holder_branch_id: '10',
    holder_courier_id: courierId,
    courier_id: courierId,
  });

  it("kuryerdagi bekor — HQ ga yoziladi, kuryer bo'shaydi, javobda kuryer va filial", async () => {
    const ctx = setup({ orders: [withCourier('601')] });

    const response: any = await ctx.service.hqScanReceiveCanceledOrder(
      hqRegistrator,
      { qr_token: 'tok-601' },
    );

    expect(response.statusCode).toBe(200);
    expect(response.message).toBe(
      'Buyurtma kuryerdan bosh ofisga qabul qilindi',
    );
    expect(response.data).toMatchObject({
      order_id: '601',
      result: 'received',
      source: 'courier',
      from_courier: { id: '15', name: 'Ali Valiyev' },
      from_branch: { id: '10', name: 'Samarqand' },
      post_id: null,
      post_closed: null,
    });
    const [update] = ctx.updates();
    expect(update.dto).toEqual({
      branch_id: HQ,
      courier_id: null,
      assigned_at: null,
    });
    expect(update.requester).toMatchObject({
      id: '4',
      hq_cancelled_receive: { from_courier_id: '15' },
    });
    expect(update.requester.hq_cancelled_receive).not.toHaveProperty(
      'from_branch_id',
    );
    expect(ctx.orders.get('601')).toMatchObject({
      status: Order_status.CANCELLED,
      holder_type: 'HQ',
      courier_id: null,
    });
    expect(ctx.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_id: '601',
        action: 'logistics.canceled_order_hq_scan_receive',
        metadata: expect.objectContaining({
          source: 'courier',
          from_courier_id: '15',
          from_branch_id: '10',
        }),
      }),
    );
  });

  it('Bosh ofis kuryeri — from_branch null; kuryer nomi topilmasa — name null; ikkinchi skan — already', async () => {
    const ctx = setup({
      orders: [
        { ...withCourier('602', '16'), holder_branch_id: HQ, branch_id: HQ },
      ],
    });

    const first: any = await ctx.service.hqScanReceiveCanceledOrder(admin, {
      order_id: '602',
    });
    expect(first.data).toMatchObject({
      source: 'courier',
      from_courier: { id: '16', name: null },
      from_branch: null,
    });

    const second: any = await ctx.service.hqScanReceiveCanceledOrder(admin, {
      order_id: '602',
    });
    expect(second.data.result).toBe('already_received');
    expect(ctx.updates()).toHaveLength(1);
  });

  it("poyga: kuryer shu orada HQ'ga pochta qilib jo'natgan — o'sha pochtadan qabul qilinadi", async () => {
    const ctx = setup({
      orders: [withCourier('603')],
      posts: [
        { ...managerPostToHq, id: '79', courier_id: '15', order_quantity: 1 },
      ],
      conflictOn: {
        orderId: '603',
        mutate: {
          status: Order_status.CANCELLED_SENT,
          canceled_post_id: '79',
          holder_type: 'HQ',
          holder_courier_id: null,
          courier_id: null,
          branch_id: HQ,
        },
      },
    });

    const response: any = await ctx.service.hqScanReceiveCanceledOrder(admin, {
      qr_token: 'tok-603',
    });

    expect(response.data).toMatchObject({
      result: 'received',
      source: 'post',
      post_id: '79',
    });
  });

  it("viloyatdan qat'i nazar: ikki xil viloyat filiali ketma-ket — ikkalasi qabul", async () => {
    const ctx = setup({
      orders: [atBranch('101', '10', '14'), atBranch('201', '20', '3')],
    });

    const first: any = await ctx.service.hqScanReceiveCanceledOrder(hqManager, {
      qr_token: 'tok-101',
    });
    const second: any = await ctx.service.hqScanReceiveCanceledOrder(
      hqManager,
      { qr_token: 'tok-201' },
    );

    expect(first.data.result).toBe('received');
    expect(second.data).toMatchObject({
      result: 'received',
      from_branch: { id: '20', name: 'Andijon' },
    });
    expect(ctx.orders.get('201')).toMatchObject({ holder_type: 'HQ' });
  });

  it('ikkinchi skan — already_received, qayta yozilmaydi', async () => {
    const ctx = setup({ orders: [atBranch('101', '10', '14')] });

    await ctx.service.hqScanReceiveCanceledOrder(admin, {
      qr_token: 'tok-101',
    });
    const again: any = await ctx.service.hqScanReceiveCanceledOrder(admin, {
      qr_token: 'tok-101',
    });

    expect(again.statusCode).toBe(200);
    expect(again.message).toBe(
      'Buyurtma allaqachon bosh ofisda qabul qilingan',
    );
    expect(again.data).toMatchObject({
      result: 'already_received',
      source: null,
    });
    expect(ctx.updates()).toHaveLength(1);
  });

  it("HQ ga jo'natilgan pochtadagi — o'sha pochtadan qabul; pochta izchil (qolgani bor → ochiq, oxirgisi → yopiladi)", async () => {
    const ctx = setup({
      orders: [sentToHq('301'), sentToHq('302')],
      posts: [managerPostToHq],
      senderByUser: { '8': samarqandManager },
    });

    const first: any = await ctx.service.hqScanReceiveCanceledOrder(
      hqRegistrator,
      { qr_token: 'tok-301' },
    );
    expect(first.data).toMatchObject({
      result: 'received',
      source: 'post',
      post_id: '77',
      post_closed: false,
      remaining_count: 1,
      from_branch: { id: '10', name: 'Samarqand' },
    });
    // Mavjud HQ qabuli: pochta qo'riqchisi bilan, HQ ga.
    const [update301] = ctx.updates();
    expect(update301.dto).toEqual({
      status: Order_status.CANCELLED,
      branch_id: HQ,
      courier_id: null,
      assigned_at: null,
      canceled_post_id: null,
    });
    expect(update301.requester).toMatchObject({
      canceled_post_guard: { post_id: '77' },
    });
    expect(ctx.posts.get('77')).toMatchObject({
      status: Post_status.CANCELED,
      order_quantity: 2,
    });

    const second: any = await ctx.service.hqScanReceiveCanceledOrder(
      hqRegistrator,
      { order_id: '302' },
    );
    expect(second.data).toMatchObject({
      result: 'received',
      post_closed: true,
      remaining_count: 0,
    });
    expect(ctx.posts.get('77')).toMatchObject({
      status: Post_status.CANCELED_RECEIVED,
      order_quantity: 2,
      post_total_price: 500_000,
    });
  });

  it("filialga ketayotgan qaytish pochtasidagi (kuryer → filial) — rad, o'zgarmaydi", async () => {
    const courierPostToBranch: Row = {
      ...managerPostToHq,
      id: '78',
      courier_id: '15',
      branch_id: '10',
    };
    const ctx = setup({
      orders: [{ ...sentToHq('401', '78'), branch_id: '10' }],
      posts: [courierPostToBranch],
    });

    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(admin, { qr_token: 'tok-401' }),
    );

    expect(error.statusCode).toBe(400);
    expect(error.data).toMatchObject({
      reason: 'cancelled_in_transit_to_branch',
    });
    expect(ctx.updates()).toHaveLength(0);
  });

  it.each([
    [{ status: 'on the road', holder_type: 'COURIER' }, 'order_not_cancelled'],
    [
      { status: 'returned_to_market', holder_type: 'MARKET' },
      'order_handed_to_market',
    ],
  ])('rad: %j → %s (hech narsa yozilmaydi)', async (patch, reason) => {
    const ctx = setup({
      orders: [{ ...atBranch('501', '10', '14'), ...patch }],
    });

    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(admin, { qr_token: 'tok-501' }),
    );

    expect(error.statusCode).toBe(400);
    expect(error.data).toMatchObject({
      reason,
      details: { order_id: '501' },
    });
    expect(ctx.updates()).toHaveLength(0);
  });

  it("HQ bo'lmagan filial menejeri — 403 hq_scan_receive_hq_only", async () => {
    const ctx = setup({ orders: [atBranch('101', '10', '14')] });

    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(branchManager, {
        qr_token: 'tok-101',
      }),
    );

    expect(error.statusCode).toBe(403);
    expect(error.data).toMatchObject({ reason: 'hq_scan_receive_hq_only' });
    expect(ctx.updates()).toHaveLength(0);
  });

  it("kod ham, raqam ham yo'q — 400", async () => {
    const ctx = setup({ orders: [] });
    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(admin, {}),
    );
    expect(error.statusCode).toBe(400);
  });

  it("noma'lum QR — 404, yozuv yo'q", async () => {
    const ctx = setup({ orders: [atBranch('101', '10', '14')] });
    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(admin, { qr_token: 'nope' }),
    );
    expect(error.statusCode).toBe(404);
    expect(ctx.updates()).toHaveLength(0);
  });

  it('poyga: yozuv 409, shu orada boshqa xodim HQ ga qabul qilgan — already_received', async () => {
    const ctx = setup({
      orders: [atBranch('101', '10', '14')],
      conflictOn: {
        orderId: '101',
        mutate: { holder_type: 'HQ', holder_branch_id: null, branch_id: HQ },
      },
    });

    const response: any = await ctx.service.hqScanReceiveCanceledOrder(admin, {
      qr_token: 'tok-101',
    });

    expect(response.data.result).toBe('already_received');
  });

  it('poyga: 409, shu orada filial pochtaga solgan (filialga) — asl 409 emas, aniq rad', async () => {
    const ctx = setup({
      orders: [atBranch('101', '10', '14')],
      posts: [
        { ...managerPostToHq, id: '90', branch_id: '10', courier_id: '15' },
      ],
      conflictOn: {
        orderId: '101',
        mutate: { status: Order_status.CANCELLED_SENT, canceled_post_id: '90' },
      },
    });

    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(admin, { qr_token: 'tok-101' }),
    );

    expect(error.data).toMatchObject({
      reason: 'cancelled_in_transit_to_branch',
    });
  });

  it("poyga: 409, holat o'zgarmagan — asl 409 qaytadi (bir marta qayta o'qiladi)", async () => {
    const ctx = setup({
      orders: [atBranch('101', '10', '14')],
      conflictOn: { orderId: '101', mutate: {} },
    });

    const error = await rejection(
      ctx.service.hqScanReceiveCanceledOrder(admin, { qr_token: 'tok-101' }),
    );

    expect(error.statusCode).toBe(409);
  });
});
