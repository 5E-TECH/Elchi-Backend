import { of, throwError } from 'rxjs';
import { BranchType, BranchUserRole } from '@app/common';
import { HqLeftoverService } from './hq-leftover.service';

/**
 * Trello ZQ5cb1KC TC7/TC8 — Bosh ofis qoldig'i: bosh sahifa soni (ruxsat),
 * filial skanerida «Bosh ofisda skanerlanmay qolgan», viloyat tekshiruvi va
 * «Qabul qilish» (jo'natish + qabul + tarix).
 */
describe('HqLeftoverService', () => {
  type Row = Record<string, unknown>;

  const HQ = { id: '9', type: BranchType.HQ, name: 'Bosh ofis' };
  const FILIAL = {
    id: '7',
    type: BranchType.REGIONAL,
    name: 'Filial E',
    region_id: '13',
  };
  const OTHER_FILIAL = {
    id: '8',
    type: BranchType.REGIONAL,
    name: 'Filial B',
    region_id: '5',
  };

  function setup(
    opts: {
      order?: Row | null;
      leftBehind?: Row[];
      post?: Row | null;
      assignments?: Row[];
      branches?: Row[];
      hqRegistrator?: boolean;
      receiveFails?: boolean;
      dispatchResult?: Row;
    } = {},
  ) {
    const order =
      opts.order === undefined
        ? {
            id: '417',
            branch_id: '9',
            status: 'received',
            post_id: '73',
            isDeleted: false,
          }
        : opts.order;
    const branches = opts.branches ?? [HQ, FILIAL, OTHER_FILIAL];
    const branchRepo = {
      findOne: jest.fn(({ where }: { where: Row }) =>
        Promise.resolve(
          where.type === BranchType.HQ
            ? HQ
            : (branches.find((b) => b.id === where.id) ?? null),
        ),
      ),
      find: jest.fn(({ where }: { where: Row[] }) =>
        Promise.resolve(
          branches.filter((b) => where.some((w) => w.id === b.id)),
        ),
      ),
    };
    const branchUserRepo = {
      find: jest.fn(() =>
        Promise.resolve(
          opts.assignments ?? [
            { branch_id: '7', role: BranchUserRole.MANAGER },
          ],
        ),
      ),
      findOne: jest.fn(() =>
        Promise.resolve(opts.hqRegistrator ? { id: '1' } : null),
      ),
    };
    const orderSends: Array<{ cmd: string; payload: Row }> = [];
    const orderClient = {
      send: jest.fn(({ cmd }: { cmd: string }, payload: Row) => {
        orderSends.push({ cmd, payload });
        if (cmd === 'order.find_by_qr') {
          return order
            ? of({ data: order })
            : throwError(() => ({ statusCode: 404, message: 'topilmadi' }));
        }
        if (cmd === 'order.post_left_behind.find') {
          return of({
            data: opts.leftBehind ?? [
              {
                order_id: '417',
                reason: 'not_found',
                reason_label: 'Posilka topilmadi',
                first_left_at: '2026-12-24T08:00:00.000Z',
                post_id: '73',
              },
            ],
          });
        }
        if (cmd === 'order.post_left_behind.summary') {
          return of({
            data: {
              count: 3,
              posts_count: 1,
              oldest_left_at: '2026-12-24T08:00:00.000Z',
            },
          });
        }
        return of({ data: { written: 1 } });
      }),
    };
    const logisticsSends: Array<{ cmd: string; payload: Row }> = [];
    const logisticsClient = {
      send: jest.fn(({ cmd }: { cmd: string }, payload: Row) => {
        logisticsSends.push({ cmd, payload });
        if (cmd === 'logistics.post.find_by_ids') {
          return of({
            data:
              opts.post === null
                ? []
                : [opts.post ?? { id: '73', status: 'new', region_id: '13' }],
          });
        }
        if (cmd === 'logistics.region.find_by_ids') {
          return of({ data: [{ id: '13', name: 'Xorazm' }] });
        }
        if (cmd === 'logistics.post.receive') {
          return opts.receiveFails
            ? throwError(() => ({ statusCode: 409, message: 'band' }))
            : of({ data: [] });
        }
        return of({ data: null });
      }),
    };
    const branchService = {
      dispatchPostToBranch: jest.fn().mockResolvedValue(
        opts.dispatchResult ?? {
          data: { moved_order_ids: ['417'], destination_post_ids: ['880'] },
        },
      ),
    };
    const activityLog = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new HqLeftoverService(
      branchRepo as never,
      branchUserRepo as never,
      logisticsClient as never,
      orderClient as never,
      branchService as never,
      activityLog as never,
    );
    return {
      service,
      orderSends,
      logisticsSends,
      branchService,
      activityLog,
      branchUserRepo,
    };
  }

  const manager = { id: '578', roles: ['manager'], branch_id: '7' };
  const registrator = { id: '605', roles: ['registrator'], branch_id: '7' };

  const rpcError = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return (error as { getError: () => Row }).getError();
    }
    throw new Error('xato kutilgan edi');
  };

  describe('lookup (TC8)', () => {
    it('⭐ «Bosh ofisda skanerlanmay qolgan»: pochta, viloyat va «Qabul qilish» ruxsati', async () => {
      const ctx = setup();
      const res = await ctx.service.lookup('tok-417', manager);
      expect(res).toMatchObject({
        statusCode: 200,
        data: {
          order_id: '417',
          order_number: 'EL-100417',
          hq_post_id: '73',
          left_behind: {
            reason: 'not_found',
            reason_label: 'Posilka topilmadi',
            first_left_at: '2026-12-24T08:00:00.000Z',
          },
          region: { id: '13', name: 'Xorazm' },
          branch: { id: '7', name: 'Filial E' },
          region_match: true,
          can_receive: true,
        },
      });
      // Javobda mijoz ma'lumoti yo'q — faqat cheklangan maydonlar.
      expect(Object.keys(res.data)).not.toContain('customer');
    });

    it('⭐ boshqa viloyat filiali — qaysi viloyat ekani, qabul tugmasi yo‘q', async () => {
      const ctx = setup({
        assignments: [{ branch_id: '8', role: BranchUserRole.MANAGER }],
      });
      const res = await ctx.service.lookup('tok-417', {
        ...manager,
        branch_id: '8',
      });
      expect(res.data).toMatchObject({
        region: { id: '13', name: 'Xorazm' },
        branch: { id: '8' },
        region_match: false,
        can_receive: false,
      });
    });

    it('registrator — ko‘radi, lekin qabul faqat menejerga', async () => {
      const ctx = setup({
        assignments: [{ branch_id: '7', role: BranchUserRole.REGISTRATOR }],
      });
      const res = await ctx.service.lookup('tok-417', registrator);
      expect(res.data).toMatchObject({
        region_match: true,
        can_receive: false,
      });
    });

    it.each([
      ['QR topilmadi', { order: null }],
      [
        'HQ’da emas (boshqa filialniki)',
        {
          order: {
            id: '417',
            branch_id: '8',
            status: 'received',
            post_id: '73',
          },
        },
      ],
      [
        'HQ’da, lekin qoldirilmagan (oddiy turgan)',
        { leftBehind: [] as Row[] },
      ],
      [
        'o‘chirilgan',
        {
          order: {
            id: '417',
            branch_id: '9',
            status: 'received',
            post_id: '73',
            isDeleted: true,
          },
        },
      ],
      ['pochta endi NEW emas', { post: { id: '73', status: 'sent' } }],
    ])(
      'qoldiq emas (%s) — 404 hq_leftover_not_found, ma’lumotsiz',
      async (_label, opts) => {
        const ctx = setup(opts as never);
        const error = await rpcError(ctx.service.lookup('tok-417', manager));
        expect(error).toMatchObject({
          statusCode: 404,
          data: { reason: 'hq_leftover_not_found' },
        });
        expect(JSON.stringify(error)).not.toContain('Xorazm');
      },
    );

    it('Bosh ofis xodimi yoki filialsiz foydalanuvchi — 403', async () => {
      const hqStaff = setup({
        assignments: [{ branch_id: '9', role: BranchUserRole.REGISTRATOR }],
      });
      expect(
        await rpcError(
          hqStaff.service.lookup('tok-417', { id: '9', roles: ['registrator'] }),
        ),
      ).toMatchObject({ statusCode: 403 });
      const courier = setup({
        assignments: [{ branch_id: '7', role: BranchUserRole.COURIER }],
      });
      expect(
        await rpcError(
          courier.service.lookup('tok-417', { id: '328', roles: ['courier'] }),
        ),
      ).toMatchObject({ statusCode: 403 });
    });

    it('noto‘g‘ri token — 400, hech narsa so‘ralmaydi', async () => {
      const ctx = setup();
      expect(
        await rpcError(ctx.service.lookup('a b', manager)),
      ).toMatchObject({ statusCode: 400 });
      expect(ctx.orderSends).toHaveLength(0);
    });
  });

  describe('receive (TC8)', () => {
    it('⭐ Qabul qilish: HQ pochtasidan shu filialga jo‘natish, darhol qabul va «Bosh ofis skanerlamagan»', async () => {
      const ctx = setup();
      const res = await ctx.service.receive('tok-417', manager);

      expect(ctx.branchService.dispatchPostToBranch).toHaveBeenCalledWith(
        '9',
        '73',
        '7',
        ['417'],
        { id: '578', roles: ['manager'], branch_id: '7' },
        undefined,
        { trustedSource: true },
      );
      expect(ctx.orderSends).toContainEqual({
        cmd: 'order.post_dispatch.annotate',
        payload: {
          post_id: '73',
          destination: { kind: 'branch', id: '7' },
          requester: { id: '578', roles: ['manager'] },
          hq_unscanned_received: {
            order_ids: ['417'],
            branch_name: 'Filial E',
          },
        },
      });
      expect(ctx.logisticsSends).toContainEqual({
        cmd: 'logistics.post.receive',
        payload: {
          id: '880',
          dto: { order_ids: ['417'], scan: true },
          requester: { id: '578', roles: ['manager'], branch_id: '7' },
        },
      });
      expect(res).toMatchObject({
        statusCode: 200,
        message: 'Buyurtma filialga qabul qilindi',
        data: { destination_post_id: '880', received: true },
      });
      expect(ctx.activityLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'branch.hq_leftover_receive',
          entity_id: '417',
        }),
      );
    });

    it('qabul yozilmasa — jo‘natilgan, «kiruvchi pochtadan qabul qiling»', async () => {
      const ctx = setup({ receiveFails: true });
      const res = await ctx.service.receive('tok-417', manager);
      expect(res).toMatchObject({
        message: "Buyurtma filialga jo'natildi — kiruvchi pochtadan qabul qiling",
        data: { received: false, receive_error: 'band' },
      });
    });

    it('⭐ boshqa viloyat — 409 hq_leftover_other_region (qaysi viloyat), hech narsa ko‘chmaydi', async () => {
      const ctx = setup({
        assignments: [{ branch_id: '8', role: BranchUserRole.MANAGER }],
      });
      const error = await rpcError(
        ctx.service.receive('tok-417', { ...manager, branch_id: '8' }),
      );
      expect(error).toMatchObject({
        statusCode: 409,
        message: 'Bu buyurtma Xorazmga tegishli — bu filial qabul qila olmaydi',
        data: {
          reason: 'hq_leftover_other_region',
          details: { region: { id: '13', name: 'Xorazm' } },
        },
      });
      expect(ctx.branchService.dispatchPostToBranch).not.toHaveBeenCalled();
    });

    it('registrator — 403 hq_leftover_manager_only, hech narsa ko‘chmaydi', async () => {
      const ctx = setup({
        assignments: [{ branch_id: '7', role: BranchUserRole.REGISTRATOR }],
      });
      const error = await rpcError(ctx.service.receive('tok-417', registrator));
      expect(error).toMatchObject({
        statusCode: 403,
        data: { reason: 'hq_leftover_manager_only' },
      });
      expect(ctx.branchService.dispatchPostToBranch).not.toHaveBeenCalled();
    });

    it('jo‘natish rad etilsa (masalan tuman boshqa filialga xizmat qiladi) — xato o‘zgarmay qaytadi, tarix yozilmaydi', async () => {
      const ctx = setup();
      const rejection = new Error('district_not_served_by_branch');
      ctx.branchService.dispatchPostToBranch.mockRejectedValueOnce(rejection);
      await expect(ctx.service.receive('tok-417', manager)).rejects.toBe(
        rejection,
      );
      expect(
        ctx.orderSends.some((s) => s.cmd === 'order.post_dispatch.annotate'),
      ).toBe(false);
    });
  });

  describe('summary (TC7)', () => {
    it('superadmin — son', async () => {
      const ctx = setup();
      await expect(
        ctx.service.summary({ id: '1', roles: ['superadmin'] }),
      ).resolves.toMatchObject({
        data: {
          count: 3,
          posts_count: 1,
          oldest_left_at: '2026-12-24T08:00:00.000Z',
        },
      });
      expect(ctx.orderSends).toContainEqual({
        cmd: 'order.post_left_behind.summary',
        payload: { hq_branch_id: '9' },
      });
    });

    it('Bosh ofis registratori — ko‘radi; filial registratori — 403', async () => {
      const hq = setup({ hqRegistrator: true });
      await expect(
        hq.service.summary({ id: '9', roles: ['registrator'] }),
      ).resolves.toMatchObject({ data: { count: 3 } });
      expect(hq.branchUserRepo.findOne).toHaveBeenCalledWith({
        where: {
          user_id: '9',
          branch_id: '9',
          role: BranchUserRole.REGISTRATOR,
          isDeleted: false,
        },
        select: ['id'],
      });

      const branch = setup({ hqRegistrator: false });
      expect(
        await rpcError(
          branch.service.summary({ id: '605', roles: ['registrator'] }),
        ),
      ).toMatchObject({ statusCode: 403 });
      expect(
        branch.orderSends.some(
          (s) => s.cmd === 'order.post_left_behind.summary',
        ),
      ).toBe(false);
    });
  });
});
