/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { RpcException } from '@nestjs/microservices';
import { createMemoryBranchService } from '../test/branch-memory-repo';

/**
 * (2026-12-11) «Market pulini tasdiqlash muddati» (`sale_confirm_hours`,
 * mig 291; ega: «Xorazm 72, Andijon 48, Toshkent 24»): PATCH faqat
 * admin/superadmin, 0..720 butun soat, `null` / '' — sukut (48), HQ ham;
 * GET qaytaradi, jurnal eski/yangi.
 */
describe('Filial «Market pulini tasdiqlash muddati» — sale_confirm_hours', () => {
  const ADMIN = { id: '1', roles: ['admin'] };
  const SUPERADMIN = { id: '2', roles: ['superadmin'] };

  const rpcErrorOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      return (error as RpcException).getError() as {
        statusCode?: number;
        message?: string;
      };
    }
    throw new Error('chaqiruv rad etilishi kutilgandi');
  };

  async function world() {
    const w = createMemoryBranchService();
    const hq: any = await w.service.createBranch(
      { name: 'Bosh ofis', type: 'HQ', code: 'HQ' },
      SUPERADMIN,
    );
    const branch: any = await w.service.createBranch(
      {
        name: 'Xorazm',
        type: 'REGIONAL',
        code: 'XOR',
        parent_id: String(hq.data.id),
      },
      ADMIN,
    );
    return { ...w, hqId: String(hq.data.id), id: String(branch.data.id) };
  }

  const hoursOf = async (
    service: { findBranchById: (id: string, r: unknown) => Promise<unknown> },
    id: string,
  ) =>
    ((await service.findBranchById(id, ADMIN)) as any).data.sale_confirm_hours;

  it('sukut — bo`sh (null, ya`ni 48)', async () => {
    const { service, id } = await world();
    expect(await hoursOf(service, id)).toBeNull();
  });

  it('⭐ admin 72 yozadi — saqlanadi, GET qaytaradi, jurnal eski/yangi; null — sukutga', async () => {
    const { service, id, activityLog } = await world();

    const set: any = await service.updateBranch(
      id,
      { sale_confirm_hours: 72 },
      ADMIN,
    );
    expect(set.data.sale_confirm_hours).toBe(72);
    expect(await hoursOf(service, id)).toBe(72);
    expect(activityLog.logChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        old_value: expect.objectContaining({ sale_confirm_hours: null }),
        new_value: expect.objectContaining({ sale_confirm_hours: 72 }),
      }),
    );

    // Boshqa maydon o'zgarsa soat saqlanadi.
    await service.updateBranch(id, { name: 'Xorazm 2' }, SUPERADMIN);
    expect(await hoursOf(service, id)).toBe(72);

    // Satr ham qabul qilinadi (forma).
    await service.updateBranch(id, { sale_confirm_hours: '24' }, SUPERADMIN);
    expect(await hoursOf(service, id)).toBe(24);

    await service.updateBranch(id, { sale_confirm_hours: null }, ADMIN);
    expect(await hoursOf(service, id)).toBeNull();
    await service.updateBranch(id, { sale_confirm_hours: 0 }, ADMIN);
    expect(await hoursOf(service, id)).toBe(0);
    await service.updateBranch(id, { sale_confirm_hours: '' }, ADMIN);
    expect(await hoursOf(service, id)).toBeNull();
  });

  it('HQ (Toshkent) ham — 24 yoziladi', async () => {
    const { service, hqId } = await world();
    await service.updateBranch(hqId, { sale_confirm_hours: 24 }, SUPERADMIN);
    expect(await hoursOf(service, hqId)).toBe(24);
  });

  it.each([[-1], [721], [1.5], ['abc'], [true]])(
    'noto`g`ri qiymat (%p) — 400, o`zgarmaydi',
    async (value) => {
      const { service, id } = await world();
      await service.updateBranch(id, { sale_confirm_hours: 48 }, ADMIN);
      const err = await rpcErrorOf(
        service.updateBranch(id, { sale_confirm_hours: value as never }, ADMIN),
      );
      expect(err.statusCode).toBe(400);
      expect(await hoursOf(service, id)).toBe(48);
    },
  );

  it('menejer — 403, o`zgarmaydi', async () => {
    const { service, id } = await world();
    jest
      .spyOn(service as any, 'assertCanWriteBranch')
      .mockResolvedValue(undefined);
    const err = await rpcErrorOf(
      service.updateBranch(
        id,
        { sale_confirm_hours: 72 },
        { id: '9', roles: ['manager'] },
      ),
    );
    expect(err.statusCode).toBe(403);
    expect(await hoursOf(service, id)).toBeNull();
  });
});
