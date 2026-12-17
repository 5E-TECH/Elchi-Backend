import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { of } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';
import { operatorMarketScopeFromProfile } from './auth/market-operator-market';

/**
 * «Pul holati» filtri (ega 2026-12-07 «Topshirish» holati; rollback rejasi
 * 2-bosqich qoldig'i) — `GET /orders?cash_handover=open|partial|handed`:
 *   - order-service `findAll` ga `cash_handover: { stage, viewer }` — kim
 *     ko'rishi TOKEN dan (kuryer — o'zi, menejer — o'z filiali, superadmin —
 *     hammasi), so'rovdagi courier_id / branch_id ko'ruvchini o'zgartirmaydi;
 *   - noto'g'ri qiymat — 400; registrator / market / logist — 403.
 */
type Resolver = (
  filters: Record<string, unknown>,
  user: unknown,
) => Promise<{ kind: string; query?: Record<string, unknown> }>;

function makeResolver() {
  const controller = new OrderGatewayController(
    { send: jest.fn(() => of({ data: [], total: 0 })) } as never,
    { send: jest.fn(() => of({ data: null })) } as never,
    { send: jest.fn(() => of({ data: [] })) } as never,
    { send: jest.fn(() => of({ data: null })) } as never,
  );
  const internals = controller as unknown as {
    resolveOrderListRequest: Resolver;
    resolveBranchAssignment: jest.Mock;
    isHqRegistrator: jest.Mock;
    logistRegionIds: jest.Mock;
    operatorMarketScope: jest.Mock;
  };
  internals.resolveBranchAssignment = jest
    .fn()
    .mockResolvedValue({ branch_id: '13', role: 'MANAGER' });
  internals.isHqRegistrator = jest.fn().mockResolvedValue(false);
  internals.logistRegionIds = jest.fn().mockResolvedValue(['5']);
  internals.operatorMarketScope = jest
    .fn()
    .mockResolvedValue(operatorMarketScopeFromProfile({ market_id: '37' }));
  return internals.resolveOrderListRequest.bind(controller) as Resolver;
}

const superadmin = { sub: '1', roles: ['superadmin'] };
const admin = { sub: '2', roles: ['admin'] };
const manager = { sub: '25', roles: ['manager'] };
const branch = { sub: '27', roles: ['branch'] };
const courier = { sub: '26', roles: ['courier'] };
const registrator = { sub: '30', roles: ['registrator'] };
const market = { sub: '37', roles: ['market'] };
const logist = { sub: '32', roles: ['logist'] };

describe('GET /orders cash_handover («Pul holati»)', () => {
  it('⭐ qiymatlar → query.cash_handover.stage (kichik harf); berilmasa — kalit yo‘q', async () => {
    const resolve = makeResolver();
    for (const stage of ['open', 'partial', 'handed']) {
      await expect(
        resolve({ cash_handover: stage.toUpperCase() }, superadmin),
      ).resolves.toMatchObject({
        kind: 'query',
        query: { cash_handover: { stage, viewer: { role: 'admin' } } },
      });
    }
    expect((await resolve({}, admin)).query).not.toHaveProperty(
      'cash_handover',
    );
    expect(
      (await resolve({ cash_handover: '' }, admin)).query,
    ).not.toHaveProperty('cash_handover');
  });

  it('⭐ ko‘ruvchi tokendan: kuryer — o‘zi, menejer / filial — o‘z filiali', async () => {
    const resolve = makeResolver();
    await expect(
      resolve({ cash_handover: 'open', courier_id: '999' }, courier),
    ).resolves.toMatchObject({
      query: {
        courier_ids: ['26'],
        cash_handover: { stage: 'open', viewer: { role: 'courier', id: '26' } },
      },
    });
    for (const user of [manager, branch]) {
      await expect(
        resolve({ cash_handover: 'partial', branch_id: '77' }, user),
      ).resolves.toMatchObject({
        query: {
          branch_id: '13',
          cash_handover: {
            stage: 'partial',
            viewer: { role: 'manager', branch_id: '13' },
          },
        },
      });
    }
  });

  it('⭐ noto‘g‘ri qiymat — 400', async () => {
    const resolve = makeResolver();
    await expect(
      resolve({ cash_handover: 'paid' }, superadmin),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      resolve({ cash_handover: 'covered' }, courier),
    ).rejects.toThrow(/cash_handover noto'g'ri/);
  });

  it('⭐ belgini ko‘rmaydigan rol — 403', async () => {
    const resolve = makeResolver();
    for (const user of [registrator, market, logist]) {
      await expect(
        resolve({ cash_handover: 'open' }, user),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });
});
