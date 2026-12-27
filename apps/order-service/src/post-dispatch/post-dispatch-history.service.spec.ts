import { Order_status } from '@app/common';
import { PostDispatchHistoryService } from './post-dispatch-history.service';

/**
 * Trello ZQ5cb1KC (1-bosqich): Bosh ofis jo'natishidagi tarix yozuvlari —
 * qoldirilgan (sabab, xodim, vaqt), skansiz (superadmin sababi) va qo'lda
 * kiritilgan EL raqami; «qolib ketgan»larni o'qish.
 */
describe('PostDispatchHistoryService', () => {
  type Row = Record<string, unknown>;

  function setup(opts: { orders?: Row[]; rawQueue?: Row[][] } = {}) {
    const orders = opts.orders ?? [];
    const rawQueue = [...(opts.rawQueue ?? [])];
    const txTrackingRepo = { tag: 'tx-tracking' };
    const manager = {
      getRepository: jest.fn((entity: { name?: string }) =>
        entity?.name === 'Order'
          ? {
              find: jest.fn(
                ({ where }: { where: { id: { _value: string[] } } }) =>
                  Promise.resolve(
                    orders.filter((order) =>
                      where.id._value.includes(String(order.id)),
                    ),
                  ),
              ),
            }
          : txTrackingRepo,
      ),
    };
    const dataSource = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
        cb(manager),
      ),
    };
    const qbCalls: Array<{ method: string; args: unknown[] }> = [];
    const makeQb = () => {
      const qb: Record<string, jest.Mock> = {};
      for (const method of [
        'select',
        'addSelect',
        'where',
        'andWhere',
        'orderBy',
        'groupBy',
        'innerJoin',
      ]) {
        qb[method] = jest.fn((...args: unknown[]) => {
          qbCalls.push({ method, args });
          return qb;
        });
      }
      qb.getRawMany = jest.fn(() => Promise.resolve(rawQueue.shift() ?? []));
      return qb;
    };
    const trackingRepo = { createQueryBuilder: jest.fn(makeQb) };
    const custody = {
      createTrackingEvent: jest.fn().mockResolvedValue(undefined),
      toTrackingRole: jest.fn((roles: string[]) =>
        roles.includes('superadmin') ? 'superadmin' : 'registrator',
      ),
    };
    const service = new PostDispatchHistoryService(
      dataSource as never,
      {} as never,
      trackingRepo as never,
      custody as never,
    );
    return {
      service,
      custody,
      dataSource,
      trackingRepo,
      txTrackingRepo,
      qbCalls,
    };
  }

  const rpcError = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return (error as { getError: () => Row }).getError();
    }
    throw new Error('xato kutilgan edi');
  };

  describe('annotate', () => {
    const received = (id: string) => ({ id, status: Order_status.RECEIVED });

    it('⭐ TC2: qoldirilgan buyurtmaga sabab, xodim va vaqt — holat o‘zgarmaydi, bildirishnoma yo‘q', async () => {
      const ctx = setup({ orders: [received('103'), received('104')] });
      const res = await ctx.service.annotate({
        post_id: '500',
        destination: { kind: 'branch', id: '20' },
        requester: { id: '90', roles: ['registrator'] },
        left_behind: {
          order_ids: ['103', '104'],
          reason: 'other',
          note: '  Qop   ochilmagan ',
        },
      });
      expect(res).toMatchObject({
        statusCode: 200,
        data: { written: 2, missing_order_ids: [] },
      });
      expect(ctx.custody.createTrackingEvent).toHaveBeenCalledTimes(2);
      expect(ctx.custody.createTrackingEvent).toHaveBeenCalledWith(
        {
          order_id: '103',
          from_status: Order_status.RECEIVED,
          to_status: Order_status.RECEIVED,
          changed_by: '90',
          changed_by_role: 'registrator',
          action: 'post_left_behind',
          old_value: { status: Order_status.RECEIVED, post_id: '500' },
          new_value: { status: Order_status.RECEIVED, post_id: '500' },
          description:
            "Pochta #500 jo'natilganda Bosh ofisda qoldirildi: Boshqa — Qop ochilmagan",
          metadata: {
            post_id: '500',
            reason: 'other',
            reason_label: 'Boshqa',
            note: 'Qop ochilmagan',
            destination: { kind: 'branch', id: '20' },
          },
          note: 'Qop ochilmagan',
          skip_notification: true,
        },
        ctx.txTrackingRepo,
      );
    });

    it('⭐ TC4: skansiz (superadmin sababi) va qo‘lda kiritilgan — «qo‘lda» belgisi bilan', async () => {
      const ctx = setup({ orders: [received('101'), received('102')] });
      await ctx.service.annotate({
        post_id: '500',
        destination: { kind: 'courier', id: '93' },
        requester: { id: '1', roles: ['superadmin'] },
        unscanned: { order_ids: ['101'], reason: 'Skaner buzilgan' },
        manual: { order_ids: ['102'] },
      });
      const calls = ctx.custody.createTrackingEvent.mock.calls.map(
        ([event]) => event as Row,
      );
      expect(calls).toEqual([
        expect.objectContaining({
          order_id: '101',
          action: 'post_unscanned_selected',
          description:
            "Bosh ofis jo'natishida skansiz tanlandi (superadmin): Skaner buzilgan",
          note: 'Skaner buzilgan',
          changed_by_role: 'superadmin',
          skip_notification: true,
        }),
        expect.objectContaining({
          order_id: '102',
          action: 'post_manual_entry',
          note: "qo'lda",
          metadata: {
            post_id: '500',
            destination: { kind: 'courier', id: '93' },
          },
        }),
      ]);
    });

    it('⭐ TC8: Bosh ofis skanerlamagan — filialda olingan buyurtmaga «Bosh ofis skanerlamagan» qatori', async () => {
      const ctx = setup({
        orders: [{ id: '417', status: Order_status.WAITING }],
      });
      const res = await ctx.service.annotate({
        post_id: '73',
        destination: { kind: 'branch', id: '7' },
        requester: { id: '578', roles: ['manager'] },
        hq_unscanned_received: {
          order_ids: ['417'],
          branch_name: '  Filial   E ',
        },
      });
      expect(res).toMatchObject({ data: { written: 1 } });
      expect(ctx.custody.createTrackingEvent).toHaveBeenCalledWith(
        {
          order_id: '417',
          from_status: Order_status.WAITING,
          to_status: Order_status.WAITING,
          changed_by: '578',
          changed_by_role: 'registrator',
          action: 'post_hq_unscanned_received',
          description:
            'Bosh ofis skanerlamagan: pochta #73 dan qolgan buyurtma filial qabulida skanerlanib olindi (Filial E)',
          metadata: {
            post_id: '73',
            destination: { kind: 'branch', id: '7' },
            branch_name: 'Filial E',
          },
          note: 'Bosh ofis skanerlamagan',
          skip_notification: true,
        },
        ctx.txTrackingRepo,
      );
    });

    it('topilmagan buyurtma o‘tkazib yuboriladi va javobda aytiladi', async () => {
      const ctx = setup({ orders: [received('101')] });
      const res = await ctx.service.annotate({
        post_id: '500',
        manual: { order_ids: ['101', '999'] },
      });
      expect(res.data).toEqual({ written: 1, missing_order_ids: ['999'] });
    });

    it('yozadigan narsa yo‘q — tranzaksiya ochilmaydi', async () => {
      const ctx = setup();
      const res = await ctx.service.annotate({ post_id: '500' });
      expect(res.data).toEqual({ written: 0, missing_order_ids: [] });
      expect(ctx.dataSource.transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['post_id noto‘g‘ri', { post_id: 'x', manual: { order_ids: ['1'] } }],
      [
        'qoldiq sababi noto‘g‘ri',
        { post_id: '5', left_behind: { order_ids: ['1'], reason: 'lost' } },
      ],
      [
        'skansiz sababsiz',
        { post_id: '5', unscanned: { order_ids: ['1'], reason: ' ' } },
      ],
    ])('%s — 400, hech narsa yozilmaydi', async (_title, payload) => {
      const ctx = setup({ orders: [received('1')] });
      const error = await rpcError(ctx.service.annotate(payload));
      expect(error).toMatchObject({ statusCode: 400 });
      expect(ctx.custody.createTrackingEvent).not.toHaveBeenCalled();
    });
  });

  describe('summarizeLeftBehind (TC7)', () => {
    it('⭐ HQ qoldiqlari: soni, pochtalari va eng eskisi — jo‘natilgani hisobga olinmaydi', async () => {
      const ctx = setup({
        rawQueue: [
          // Nomzodlar: HQ'dagi, `post_left_behind` qatori borlar.
          [{ order_id: '101' }, { order_id: '102' }, { order_id: '103' }],
          [
            {
              order_id: '101',
              created_at: '2026-12-24T08:00:00.000Z',
              metadata: { reason: 'not_found', post_id: '500' },
              changed_by: '90',
            },
            {
              order_id: '102',
              created_at: '2026-12-25T08:00:00.000Z',
              metadata: { reason: 'damaged', post_id: '500' },
              changed_by: '90',
            },
            {
              order_id: '103',
              created_at: '2026-12-22T08:00:00.000Z',
              metadata: { reason: 'next_bag', post_id: '501' },
              changed_by: '90',
            },
          ],
          // 103 keyin jo'natilgan — endi qoldiq emas.
          [{ order_id: '103', changed_at: '2026-12-23T08:00:00.000Z' }],
        ],
      });
      await expect(
        ctx.service.summarizeLeftBehind({ hq_branch_id: '9' }),
      ).resolves.toEqual({
        count: 2,
        posts_count: 1,
        oldest_left_at: '2026-12-24T08:00:00.000Z',
      });
      expect(ctx.qbCalls).toEqual(
        expect.arrayContaining([
          {
            method: 'andWhere',
            args: ['o.branch_id = :hqBranchId', { hqBranchId: '9' }],
          },
          {
            method: 'andWhere',
            args: ['o.isDeleted = :isDeleted', { isDeleted: false }],
          },
        ]),
      );
    });

    it('qoldiq yo‘q yoki HQ noma’lum — 0', async () => {
      const empty = setup({ rawQueue: [[]] });
      await expect(
        empty.service.summarizeLeftBehind({ hq_branch_id: '9' }),
      ).resolves.toEqual({ count: 0, posts_count: 0, oldest_left_at: null });
      const noHq = setup();
      await expect(
        noHq.service.summarizeLeftBehind({ hq_branch_id: '' }),
      ).resolves.toEqual({ count: 0, posts_count: 0, oldest_left_at: null });
      expect(noHq.trackingRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('findLeftBehind', () => {
    it('⭐ TC6: oxirgi holat o‘zgarishidan keyingi qoldirishlar — birinchisi «N kundan beri», oxirgisi sabab', async () => {
      const ctx = setup({
        rawQueue: [
          [
            // 101: eski davr (keyin jo'natilgan va qaytgan) — hisobga olinmaydi.
            {
              order_id: '101',
              created_at: '2026-12-20T08:00:00.000Z',
              metadata: { reason: 'damaged', post_id: '400' },
              changed_by: '90',
            },
            {
              order_id: '101',
              created_at: '2026-12-24T08:00:00.000Z',
              metadata: { reason: 'not_found', post_id: '500' },
              changed_by: '90',
            },
            {
              order_id: '101',
              created_at: '2026-12-25T08:00:00.000Z',
              metadata: {
                reason: 'other',
                note: 'Qop ochilmagan',
                post_id: '501',
              },
              changed_by: '91',
            },
            // 102: qoldirilgan, keyin jo'natilgan — endi qoldiq emas.
            {
              order_id: '102',
              created_at: '2026-12-24T08:00:00.000Z',
              metadata: { reason: 'next_bag', post_id: '500' },
              changed_by: '90',
            },
          ],
          [
            { order_id: '101', changed_at: '2026-12-22T08:00:00.000Z' },
            { order_id: '102', changed_at: '2026-12-25T09:00:00.000Z' },
          ],
        ],
      });
      const res = await ctx.service.findLeftBehind({
        order_ids: ['101', '102', '103'],
      });
      expect(res.data).toEqual([
        {
          order_id: '101',
          reason: 'other',
          reason_label: 'Boshqa',
          note: 'Qop ochilmagan',
          first_left_at: '2026-12-24T08:00:00.000Z',
          last_left_at: '2026-12-25T08:00:00.000Z',
          times: 2,
          left_by: '91',
          post_id: '501',
        },
      ]);
      expect(ctx.qbCalls).toEqual(
        expect.arrayContaining([
          {
            method: 'andWhere',
            args: ['t.action = :action', { action: 'post_left_behind' }],
          },
          {
            method: 'andWhere',
            args: ['t.from_status IS DISTINCT FROM t.to_status'],
          },
        ]),
      );
    });

    it('holat o‘zgarishi umuman yo‘q — hamma qoldirish hisoblanadi', async () => {
      const ctx = setup({
        rawQueue: [
          [
            {
              order_id: '7',
              created_at: '2026-12-25T08:00:00.000Z',
              metadata: { reason: 'damaged' },
              changed_by: null,
            },
          ],
          [],
        ],
      });
      const res = await ctx.service.findLeftBehind({ order_ids: ['7'] });
      expect(res.data).toEqual([
        expect.objectContaining({
          order_id: '7',
          reason: 'damaged',
          reason_label: 'Shikastlangan',
          times: 1,
          left_by: null,
          post_id: null,
        }),
      ]);
    });

    it('bo‘sh / noto‘g‘ri ro‘yxat — so‘rov yuborilmaydi', async () => {
      const ctx = setup();
      const res = await ctx.service.findLeftBehind({ order_ids: ['x', -1] });
      expect(res.data).toEqual([]);
      expect(ctx.trackingRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('1000 tadan ortiq — bo‘laklab so‘raladi', async () => {
      const ctx = setup();
      const ids = Array.from({ length: 1500 }, (_, i) => String(i + 1));
      await ctx.service.findLeftBehind({ order_ids: ids });
      // Har bo'lak — bitta so'rov (qoldiq yo'q, ikkinchi so'rov kerak emas).
      expect(ctx.trackingRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    });
  });
});
