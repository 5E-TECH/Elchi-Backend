import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { of } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';
import { operatorMarketScopeFromProfile } from './auth/market-operator-market';

/**
 * «Limitdan oshganlar» (ega 2026-12-23) — `GET /orders?overdue=24|48|72&holder=`:
 *   - qiymat → order-service `overdue_hours` (son) va `overdue_holders`;
 *     noto'g'ri soat / joy, `overdue` siz `holder` — 400;
 *   - rol doirasi o'zgarmaydi (market — o'zi, menejer — filiali, logist —
 *     viloyatlari, kuryer — o'zi); registrator, operatorlar — 403;
 *   - ro'yxat, Excel eksporti va holat sonlari bitta `resolveOrderListRequest`
 *     dan o'tadi — uchala handler parametrni oxirida oladi.
 */
type Resolver = (
  filters: Record<string, unknown>,
  user: unknown,
) => Promise<{ kind: string; query?: Record<string, unknown> }>;

function makeController() {
  const orderClient = {
    send: jest.fn(() => of({ data: [], total: 0 })),
  };
  const controller = new OrderGatewayController(
    orderClient as never,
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
  const resolve: Resolver = internals.resolveOrderListRequest.bind(controller);
  return { controller, orderClient, resolve };
}

const superadmin = { sub: '1', roles: ['superadmin'] };
const admin = { sub: '2', roles: ['admin'] };
const market = { sub: '37', roles: ['market'] };
const manager = { sub: '25', roles: ['manager'] };
const courier = { sub: '26', roles: ['courier'] };
const logist = { sub: '32', roles: ['logist'] };
const registrator = { sub: '30', roles: ['registrator'] };
const marketOperator = { sub: '31', roles: ['market_operator'] };
const operator = { sub: '33', roles: ['operator'] };

describe('«Limitdan oshganlar» — GET /orders overdue filtri', () => {
  it('⭐ 24 / 48 / 72 → query.overdue_hours (son); berilmasa — kalit yo`q', async () => {
    const { resolve } = makeController();
    for (const hours of [24, 48, 72]) {
      await expect(
        resolve({ overdue: String(hours) }, admin),
      ).resolves.toMatchObject({
        kind: 'query',
        query: { overdue_hours: hours },
      });
    }
    await expect(resolve({ overdue: '48h' }, admin)).resolves.toMatchObject({
      query: { overdue_hours: 48 },
    });
    const none = await resolve({}, admin);
    expect(none.query).not.toHaveProperty('overdue_hours');
    expect(none.query).not.toHaveProperty('overdue_holders');
    const empty = await resolve({ overdue: '' }, admin);
    expect(empty.query).not.toHaveProperty('overdue_hours');
  });

  it('⭐ holder → overdue_holders (katta harf, vergul, takrorsiz)', async () => {
    const { resolve } = makeController();
    await expect(
      resolve({ overdue: '48', holder: 'courier' }, admin),
    ).resolves.toMatchObject({
      query: { overdue_hours: 48, overdue_holders: ['COURIER'] },
    });
    await expect(
      resolve({ overdue: '72', holder: 'branch,HQ,branch' }, admin),
    ).resolves.toMatchObject({
      query: { overdue_hours: 72, overdue_holders: ['BRANCH', 'HQ'] },
    });
  });

  it('⭐ noto`g`ri soat, noto`g`ri joy va overdue`siz holder — 400', async () => {
    const { resolve } = makeController();
    for (const overdue of ['36', '96', 'over_72', '-48', '48.5']) {
      await expect(resolve({ overdue }, admin)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    await expect(
      resolve({ overdue: '48', holder: 'MARKET' }, admin),
    ).rejects.toThrow(/holder noto'g'ri/);
    await expect(resolve({ holder: 'COURIER' }, admin)).rejects.toThrow(
      /holder faqat overdue bilan/,
    );
  });

  it('⭐ rol doirasi saqlanadi: market, menejer, logist, kuryer, superadmin', async () => {
    const { resolve } = makeController();
    await expect(resolve({ overdue: '48' }, market)).resolves.toMatchObject({
      query: { overdue_hours: 48, market_id: '37' },
    });
    await expect(
      resolve({ overdue: '48', holder: 'BRANCH' }, manager),
    ).resolves.toMatchObject({
      query: { overdue_hours: 48, branch_id: '13' },
    });
    const logistRequest = await resolve({ overdue: '72' }, logist);
    expect(logistRequest).toMatchObject({
      kind: 'query',
      query: { overdue_hours: 72 },
    });
    await expect(resolve({ overdue: '24' }, courier)).resolves.toMatchObject({
      query: { overdue_hours: 24, courier_ids: ['26'] },
    });
    await expect(
      resolve({ overdue: '48', market_id: '37', branch_id: '13' }, superadmin),
    ).resolves.toMatchObject({
      query: { overdue_hours: 48, market_id: '37', branch_id: '13' },
    });
  });

  it('⭐ registrator, market operatori, operator — 403; filtrsiz so`rov ular uchun o`zgarmaydi', async () => {
    const { resolve } = makeController();
    for (const user of [registrator, marketOperator, operator]) {
      await expect(resolve({ overdue: '48' }, user)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
    await expect(resolve({}, registrator)).resolves.toMatchObject({
      kind: 'query',
    });
  });

  it('handler → find_all_enriched: overdue va holder so`rovda (oxirgi ikki parametr)', async () => {
    const { controller, orderClient } = makeController();
    // findAll: 27 ta pozitsion parametr, `overdue`, `holder` — oxirgi ikkitasi.
    const args: unknown[] = Array.from({ length: 27 }, () => undefined);
    args[15] = { user: admin };
    args.push('72', 'COURIER');
    await controller.findAll.call(controller, ...args);
    const sent = (orderClient.send.mock.calls as unknown[][]).find(
      (call) =>
        (call[0] as { cmd?: string })?.cmd === 'order.find_all_enriched',
    );
    expect(
      (sent?.[1] as { query: Record<string, unknown> }).query,
    ).toMatchObject({ overdue_hours: 72, overdue_holders: ['COURIER'] });
  });
});
