import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import { Order_status, Post_status } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';

/**
 * Kuryer «Bu buyurtma kelmagan — qaytarish so'rovi» (egasi qarori 2026-11-03,
 * BeePost kabi): yangi (SENT) pochtadagi hali qabul qilinmagan buyurtmaga
 * `return_requested` qo'yiladi va «Qaytarish» ro'yxatiga tushadi.
 * Ega talabi 2026-12-04: buyurtma KURYERDA «Kutilmoqda» (WAITING) qoladi —
 * admin tasdiqlasa kuryerdan olinadi, rad etsa kuryer sotadi. Pochtada
 * yo'ldagi buyurtma qolmasa pochta RECEIVED bo'ladi.
 */
describe('requestCourierOrderReturn — «Bu buyurtma kelmagan»', () => {
  type Row = Record<string, unknown>;

  const courier = { id: 'c1', roles: ['courier'], branch_id: '5' };
  const onTheRoad = (id: string, extra: Row = {}): Row => ({
    id,
    status: Order_status.ON_THE_ROAD,
    post_id: '98',
    courier_id: 'c1',
    holder_type: 'COURIER',
    holder_courier_id: 'c1',
    holder_branch_id: '5',
    branch_id: '5',
    last_handover_by: 'manager-7',
    return_requested: false,
    total_price: 100_000,
    ...extra,
  });

  function setup(options: { post?: Row | null; orders: Row[] }) {
    const orders = new Map(options.orders.map((o) => [String(o.id), { ...o }]));
    const orderClient = {
      send: jest.fn(
        (
          pattern: { cmd: string },
          payload: { id?: string; dto?: Row; query?: Row },
        ) => {
          if (pattern.cmd === 'order.find_by_id') {
            return of(orders.get(String(payload.id)) ?? null);
          }
          if (pattern.cmd === 'order.find_all') {
            const query = payload.query ?? {};
            const statuses =
              query.status === undefined
                ? null
                : Array.isArray(query.status)
                  ? query.status
                  : [query.status];
            const rows = [...orders.values()].filter(
              (row) =>
                String(row.post_id) === String(query.post_id) &&
                (!statuses || statuses.includes(row.status)),
            );
            return of({ data: { data: rows } });
          }
          if (pattern.cmd === 'order.update') {
            Object.assign(orders.get(String(payload.id)) ?? {}, payload.dto);
            return of({ statusCode: 200 });
          }
          return of({});
        },
      ),
    };
    const post: Row | null =
      options.post === undefined
        ? { id: '98', courier_id: 'c1', status: Post_status.SENT }
        : options.post
          ? { ...options.post }
          : null;
    const postRepo = {
      findOne: jest.fn(() => Promise.resolve(post ? { ...post } : null)),
      save: jest.fn((row: Row) => Promise.resolve(row)),
      // Shartli yopish: `{ id, status: SENT }` mos kelsa yoziladi.
      update: jest.fn((where: Row, patch: Row) => {
        if (
          post &&
          String(where.id) === String(post.id) &&
          (where.status === undefined || where.status === post.status)
        ) {
          Object.assign(post, patch);
          return Promise.resolve({ affected: 1 });
        }
        return Promise.resolve({ affected: 0 });
      }),
    };
    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      orderClient as any,
      { send: jest.fn(() => of({ data: null })) } as any,
      { send: jest.fn(() => of({})) } as any,
      { send: jest.fn(() => of({})) } as any,
      activityLog as any,
    );
    const updates = () =>
      orderClient.send.mock.calls
        .filter(([pattern]) => pattern.cmd === 'order.update')
        .map(
          ([, payload]) => payload as { id: string; dto: Row; requester: Row },
        );
    return { service, postRepo, activityLog, orders, updates, post };
  }

  async function expectStatus(promise: Promise<unknown>, status: number) {
    try {
      await promise;
      throw new Error('Expected RpcException');
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      expect(
        ((error as RpcException).getError() as { statusCode?: number })
          .statusCode,
      ).toBe(status);
    }
  }

  it('⭐ 12-04: belgi qo‘yiladi, buyurtma kuryerda «Kutilmoqda» qoladi; yo‘ldagi qolsa pochta yopilmaydi', async () => {
    const ctx = setup({ orders: [onTheRoad('101'), onTheRoad('102')] });

    const response: any = await ctx.service.requestCourierOrderReturn(
      courier,
      '98',
      '101',
    );

    expect(response.data).toEqual({
      order_id: '101',
      post_id: '98',
      return_requested: true,
      already_requested: false,
      status: Order_status.WAITING,
      post_status: Post_status.SENT,
      remaining_receivable: 1,
    });
    const [update] = ctx.updates();
    expect(update.dto).toEqual({
      status: Order_status.WAITING,
      return_requested: true,
      branch_id: '5',
    });
    expect(update.requester).toEqual(
      expect.objectContaining({
        id: 'c1',
        courier_return_request: { post_id: '98' },
        courier_return_hold: { post_id: '98', source: 'not_arrived' },
      }),
    );
    // Buyurtma kuryerda (custody o'zgarmaydi — courier_id/post_id yo'q dto da).
    expect(update.dto).not.toHaveProperty('courier_id');
    expect(update.dto).not.toHaveProperty('post_id');
    expect(ctx.orders.get('101')?.status).toBe(Order_status.WAITING);
    expect(ctx.postRepo.update).not.toHaveBeenCalled();
    expect(ctx.post?.status).toBe(Post_status.SENT);
    expect(ctx.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_type: 'Order',
        entity_id: '101',
        action: 'logistics.return_request',
        user_id: 'c1',
        new_value: { return_requested: true, status: Order_status.WAITING },
      }),
    );
  });

  it('⭐ 12-04: oxirgi yo‘ldagi buyurtma — pochta RECEIVED (shartli, hisobga tegilmaydi)', async () => {
    const ctx = setup({
      orders: [
        onTheRoad('101'),
        onTheRoad('102', { status: Order_status.WAITING }),
      ],
    });
    const response: any = await ctx.service.requestCourierOrderReturn(
      courier,
      '98',
      '101',
    );
    expect(response.data.remaining_receivable).toBe(0);
    expect(response.data.post_status).toBe(Post_status.RECEIVED);
    expect(ctx.postRepo.update).toHaveBeenCalledWith(
      { id: '98', status: Post_status.SENT },
      { status: Post_status.RECEIVED },
    );
    const [, patch] = ctx.postRepo.update.mock.calls[0];
    expect(patch).not.toHaveProperty('order_quantity');
    expect(patch).not.toHaveProperty('post_total_price');
    expect(ctx.post?.status).toBe(Post_status.RECEIVED);
    expect(ctx.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_type: 'Post',
        entity_id: '98',
        new_value: { status: Post_status.RECEIVED },
      }),
    );
  });

  it('eski oqim: boshqa buyurtma yo‘lda + belgili — pochta ochiq qoladi, qabul qilinadigan 0', async () => {
    const ctx = setup({
      orders: [onTheRoad('101'), onTheRoad('102', { return_requested: true })],
    });
    const response: any = await ctx.service.requestCourierOrderReturn(
      courier,
      '98',
      '101',
    );
    expect(response.data.remaining_receivable).toBe(0);
    // 102 hali ON_THE_ROAD — pochta SENT qoladi (keyingi qabul uni ham ushlaydi).
    expect(response.data.post_status).toBe(Post_status.SENT);
    expect(ctx.postRepo.update).not.toHaveBeenCalled();
  });

  it('qayta bosish — idempotent, hech narsa yozilmaydi', async () => {
    const ctx = setup({
      orders: [onTheRoad('101', { return_requested: true })],
    });
    const response: any = await ctx.service.requestCourierOrderReturn(
      courier,
      '98',
      '101',
    );
    expect(response.data.already_requested).toBe(true);
    expect(ctx.updates()).toHaveLength(0);
  });

  it('⭐ 12-04: qayta bosish — buyurtma «Kutilmoqda» + belgi, pochta yopilgan bo‘lsa ham idempotent (200)', async () => {
    const ctx = setup({
      post: { id: '98', courier_id: 'c1', status: Post_status.RECEIVED },
      orders: [
        onTheRoad('101', {
          status: Order_status.WAITING,
          return_requested: true,
        }),
      ],
    });
    const response: any = await ctx.service.requestCourierOrderReturn(
      courier,
      '98',
      '101',
    );
    expect(response.statusCode).toBe(200);
    expect(response.data).toEqual(
      expect.objectContaining({
        already_requested: true,
        status: Order_status.WAITING,
        post_status: Post_status.RECEIVED,
      }),
    );
    expect(ctx.updates()).toHaveLength(0);
  });

  it('⭐ 12-04: eski sabab (return_reason) qolgan bo‘lsa — tozalanadi (kelmagan ≠ marketga qaytarish)', async () => {
    const ctx = setup({
      orders: [
        onTheRoad('101', { return_reason: 'eski bekor sababi' }),
        onTheRoad('102'),
      ],
    });
    await ctx.service.requestCourierOrderReturn(courier, '98', '101');
    const [update] = ctx.updates();
    expect(update.dto).toEqual(
      expect.objectContaining({
        status: Order_status.WAITING,
        return_requested: true,
        return_reason: null,
      }),
    );
  });

  it('boshqa kuryerning pochtasi — 404', async () => {
    const ctx = setup({ post: null, orders: [onTheRoad('101')] });
    await expectStatus(
      ctx.service.requestCourierOrderReturn(courier, '98', '101'),
      404,
    );
    expect(ctx.updates()).toHaveLength(0);
  });

  it('qabul qilingan pochta — 400', async () => {
    const ctx = setup({
      post: { id: '98', courier_id: 'c1', status: Post_status.RECEIVED },
      orders: [onTheRoad('101')],
    });
    await expectStatus(
      ctx.service.requestCourierOrderReturn(courier, '98', '101'),
      400,
    );
  });

  it('buyurtma boshqa pochtada — 409', async () => {
    const ctx = setup({ orders: [onTheRoad('101', { post_id: '99' })] });
    await expectStatus(
      ctx.service.requestCourierOrderReturn(courier, '98', '101'),
      409,
    );
  });

  it('allaqachon qabul qilingan (WAITING) — 400', async () => {
    const ctx = setup({
      orders: [onTheRoad('101', { status: Order_status.WAITING })],
    });
    await expectStatus(
      ctx.service.requestCourierOrderReturn(courier, '98', '101'),
      400,
    );
    expect(ctx.updates()).toHaveLength(0);
  });

  it('kuryer hisobida emas — 409', async () => {
    const ctx = setup({
      orders: [onTheRoad('101', { holder_type: 'BRANCH' })],
    });
    await expectStatus(
      ctx.service.requestCourierOrderReturn(courier, '98', '101'),
      409,
    );
  });

  // COURIER-SCAN: skan = qabul — o'zi skanerlab olgan posilka WAITING
  // (qo'lida), «kelmagan» deb bo'lmaydi (yo'lda emas — 400).
  it('o‘zi skanerlab olgan posilka — 400 (u kuryer qo‘lida, WAITING)', async () => {
    const ctx = setup({
      orders: [
        onTheRoad('101', {
          status: Order_status.WAITING,
          last_handover_by: 'c1',
        }),
      ],
    });
    await expectStatus(
      ctx.service.requestCourierOrderReturn(courier, '98', '101'),
      400,
    );
    expect(ctx.updates()).toHaveLength(0);
  });
});
