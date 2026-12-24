/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { of, throwError } from 'rxjs';
import { createMemoryBranchService } from '../test/branch-memory-repo';

/**
 * (2026-12-24) GET /branches (`branch.find_all`) — HQ'ning `olinishi_kerak`
 * (kuryerlar qo'lidagi musbat balanslar) uchun kuryer kassalari BITTA
 * `finance.cashbox.find_by_users` bilan. Ilgari har kuryerga alohida
 * `finance.cashbox.find_by_user` edi: yuzlab RPC finance navbatini to'ldirib,
 * bosh sahifa «Kassa balansi» va `/branches?limit=1000` (1,7 s) sekinlashardi.
 */
describe('branch.find_all — kuryer kassalari bitta batch RPC', () => {
  const ADMIN = { id: '1', roles: ['admin'] };

  async function world() {
    const w = createMemoryBranchService();
    const hq: any = await w.service.createBranch(
      { name: 'Bosh ofis', type: 'HQ', code: 'HQ' },
      ADMIN,
    );
    const hqId = String(hq.data.id);
    const a: any = await w.service.createBranch(
      { name: 'Andijon', type: 'REGIONAL', code: 'AND', parent_id: hqId },
      ADMIN,
    );
    const andijon = String(a.data.id);
    for (const row of [
      { branch_id: hqId, user_id: '31', role: 'COURIER' },
      { branch_id: hqId, user_id: '32', role: 'COURIER' },
      { branch_id: hqId, user_id: '33', role: 'COURIER' },
      { branch_id: andijon, user_id: '41', role: 'COURIER' },
    ]) {
      await w.branchUserRepo.save(row);
    }
    const finance = (w.service as any).financeClient as { send: jest.Mock };
    const logger = { warn: jest.fn() };
    (w.service as any).logger = logger;
    return { ...w, hqId, andijon, finance, logger };
  }

  const cmdsOf = (send: jest.Mock) =>
    (send.mock.calls as Array<[{ cmd: string }, unknown]>).map(
      ([pattern]) => pattern.cmd,
    );

  it('⭐ 4 kuryer — 1 ta find_by_users, 0 ta find_by_user; HQ olinishi_kerak = musbat balanslar yig`indisi', async () => {
    const { service, hqId, andijon, finance } = await world();
    finance.send.mockImplementation((pattern: { cmd: string }) =>
      pattern.cmd === 'finance.cashbox.find_by_users'
        ? of({
            data: {
              items: [
                { user_id: '31', balance: 100_000 },
                { user_id: '32', balance: '-5000' }, // HQ kuryerga qarzdor — sanalmaydi
                { user_id: '41', balance: 70_000 }, // Andijon kuryeri — HQ yig'indisiga kirmaydi
                // 33 — kassasi yo'q → 0
              ],
            },
          })
        : of({ data: [] }),
    );

    const list: any = await service.findAllBranches({ limit: 1000 }, ADMIN);

    const cmds = cmdsOf(finance.send);
    expect(
      cmds.filter((c) => c === 'finance.cashbox.find_by_users'),
    ).toHaveLength(1);
    expect(cmds).not.toContain('finance.cashbox.find_by_user');
    const payload = finance.send.mock.calls.find(
      ([pattern]: [{ cmd: string }]) =>
        pattern.cmd === 'finance.cashbox.find_by_users',
    )[1];
    expect([...payload.user_ids].sort()).toEqual(['31', '32', '33', '41']);
    expect(payload.cashbox_type).toBe('couriers');

    const row = (id: string) =>
      list.data.items.find((item: any) => String(item.id) === id);
    expect(row(hqId).olinishi_kerak).toBe(100_000);
    expect(row(andijon).olinishi_kerak).toBe(0);
  });

  it('finance javob bermasa — ro`yxat yiqilmaydi, HQ olinishi_kerak 0 (avvalgidek), ogohlantirish', async () => {
    const { service, hqId, finance, logger } = await world();
    finance.send.mockImplementation((pattern: { cmd: string }) =>
      pattern.cmd === 'finance.cashbox.find_by_users'
        ? throwError(() => new Error('timeout'))
        : of({ data: [] }),
    );

    const list: any = await service.findAllBranches({ limit: 1000 }, ADMIN);

    const hq = list.data.items.find((item: any) => String(item.id) === hqId);
    expect(hq.olinishi_kerak).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
