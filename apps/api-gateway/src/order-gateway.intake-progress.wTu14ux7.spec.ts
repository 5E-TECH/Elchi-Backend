import 'reflect-metadata';
import {
  BadRequestException,
  ForbiddenException,
  RequestMethod,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { of } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';
import { ROLES_KEY } from './auth/roles.decorator';

/**
 * wTu14ux7 — `GET /orders/intake-progress` («Qabul va yaratish»: bugun nechta
 * buyurtma bor va nechtasi qabul qilingan):
 *   - doira `GET /orders/markets/new` bilan AYNI (`resolveNewMarketsScope`):
 *     SA/admin — `exclude_branch_source`, menejer/filial/registrator — o'z
 *     filiali, market — faqat o'zi (`market_id` query e'tiborsiz);
 *   - noto'g'ri `market_id` — 400, order-service'ga so'rov yo'q;
 *   - market profili boyitiladi; menejerga telefon va tarif yo'q;
 *   - route `:id` dan OLDIN, rollar — markets/new bilan bir xil.
 */
const PROGRESS = {
  business_day: '2026-12-01',
  day_start: '2026-11-30T19:00:00.000Z',
  day_end: '2026-12-01T18:59:59.999Z',
  totals: { total: 12, received: 8, waiting: 4 },
  markets: [
    { market_id: '37', total: 10, received: 6, waiting: 4 },
    { market_id: '16', total: 2, received: 2, waiting: 0 },
  ],
};

const MARKETS = [
  {
    id: '37',
    name: 'TEST market',
    phone_number: '+998901112233',
    tariff_home: 30000,
    tariff_center: 25000,
  },
  {
    id: '16',
    name: 'Boshqa do‘kon',
    phone_number: '+998935556677',
    tariff_home: 30000,
    tariff_center: 25000,
  },
];

function makeController(progress: unknown = PROGRESS) {
  const orderClient = {
    send: jest.fn((pattern: { cmd: string }) =>
      of(pattern.cmd === 'order.intake_progress' ? progress : []),
    ),
  };
  const identityClient = {
    send: jest.fn((pattern: { cmd: string }, payload: { ids?: string[] }) =>
      of(
        pattern.cmd === 'identity.market.find_by_ids'
          ? {
              data: MARKETS.filter((m) => (payload?.ids ?? []).includes(m.id)),
            }
          : { data: null },
      ),
    ),
  };
  const controller = new OrderGatewayController(
    orderClient as never,
    identityClient as never,
    { send: jest.fn(() => of({ data: [] })) } as never,
    { send: jest.fn(() => of({ data: null })) } as never,
  );
  const internals = controller as unknown as {
    resolveBranchAssignment: jest.Mock;
  };
  internals.resolveBranchAssignment = jest
    .fn()
    .mockResolvedValue({ branch_id: '13', role: 'MANAGER' });
  const progressCalls = () =>
    (orderClient.send.mock.calls as unknown[][])
      .filter(
        (call) =>
          (call[0] as { cmd?: string })?.cmd === 'order.intake_progress',
      )
      .map((call) => call[1] as Record<string, unknown>);
  const run = (
    user: unknown,
    marketId?: string,
    startDay?: string,
    endDay?: string,
  ) =>
    controller.getIntakeProgress(
      { user } as never,
      marketId,
      startDay,
      endDay,
    ) as Promise<{
      statusCode: number;
      data: typeof PROGRESS & {
        markets: Array<
          (typeof PROGRESS.markets)[number] & {
            market: Record<string, unknown> | null;
          }
        >;
      };
    }>;
  return { controller, orderClient, identityClient, progressCalls, run };
}

const superadmin = { sub: '1', roles: ['superadmin'] };
const admin = { sub: '2', roles: ['admin'] };
const manager = { sub: '25', roles: ['manager'] };
const registrator = { sub: '30', roles: ['registrator'] };
const market = { sub: '37', roles: ['market'] };

describe('wTu14ux7 — GET /orders/intake-progress', () => {
  it('⭐ SA/admin — boshqa filialda yaratilganlarsiz, filial yo`q; javob successRes + market profili', async () => {
    for (const user of [superadmin, admin]) {
      const { run, progressCalls } = makeController();
      const res = await run(user);
      expect(progressCalls()).toEqual([{ exclude_branch_source: true }]);
      expect(res.statusCode).toBe(200);
      expect(res.data.totals).toEqual({ total: 12, received: 8, waiting: 4 });
      expect(res.data.business_day).toBe('2026-12-01');
      expect(res.data.markets.map((m) => m.market_id)).toEqual(['37', '16']);
      expect(res.data.markets[1].market).toMatchObject({
        id: '16',
        name: 'Boshqa do‘kon',
      });
    }
  });

  it('⭐ SA: market_id → bitta market (market sahifasi sarlavhasi)', async () => {
    const { run, progressCalls } = makeController();
    await run(superadmin, ' 37 ');
    expect(progressCalls()).toEqual([
      { exclude_branch_source: true, market_id: '37' },
    ]);
  });

  it('⭐ rW9GHdyU: start_day / end_day — uzatiladi; bo`shi yuborilmaydi (eski payload)', async () => {
    const { run, progressCalls } = makeController();
    await run(superadmin, undefined, ' 2026-11-30 ', '2026-12-01');
    await run(superadmin, undefined, '', ' ');
    expect(progressCalls()).toEqual([
      {
        exclude_branch_source: true,
        start_day: '2026-11-30',
        end_day: '2026-12-01',
      },
      { exclude_branch_source: true },
    ]);
  });

  it('⭐ menejer / registrator — o`z filiali; market profili telefonsiz va tarifsiz (menejer)', async () => {
    const { run, progressCalls } = makeController();
    const res = await run(manager);
    expect(progressCalls()).toEqual([
      { branch_id: '13', exclude_branch_source: false },
    ]);
    const profile = res.data.markets[0].market!;
    expect(profile.name).toBe('TEST market');
    expect(profile).not.toHaveProperty('phone_number');
    expect(profile).not.toHaveProperty('tariff_home');
    expect(profile).not.toHaveProperty('tariff_center');

    const second = makeController();
    await second.run(registrator, '16');
    expect(second.progressCalls()).toEqual([
      { branch_id: '13', exclude_branch_source: false, market_id: '16' },
    ]);
  });

  it('⭐ filialga biriktirilmagan xodim — 400 (markets/new kabi), order-service`ga yetmaydi', async () => {
    const { controller, run, progressCalls } = makeController();
    (
      controller as unknown as { resolveBranchAssignment: jest.Mock }
    ).resolveBranchAssignment.mockResolvedValue(null);
    await expect(run(manager)).rejects.toBeInstanceOf(BadRequestException);
    expect(progressCalls()).toHaveLength(0);
  });

  it('⭐ market — faqat o`zi: boshqa market_id bersa ham o`z id; begona qator sizmaydi', async () => {
    const { run, progressCalls } = makeController();
    const res = await run(market, '16');
    expect(progressCalls()).toEqual([
      { exclude_branch_source: true, market_id: '37' },
    ]);
    // order-service (noto'g'ri) begona qator qaytarsa ham — faqat o'zi.
    expect(res.data.markets.map((m) => m.market_id)).toEqual(['37']);
  });

  it('⭐ noto`g`ri market_id — 400, order-service`ga so`rov yo`q', async () => {
    const { run, progressCalls } = makeController();
    await expect(run(superadmin, '37abc')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(run(superadmin, '-1')).rejects.toThrow(/market_id noto'g'ri/);
    expect(progressCalls()).toHaveLength(0);
  });

  it('market JWT`da id yo`q — 403 (fail-closed)', async () => {
    const { run, progressCalls } = makeController();
    await expect(run({ sub: '', roles: ['market'] })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(progressCalls()).toHaveLength(0);
  });

  it('bo`sh kun — markets bo`sh, identity chaqirilmaydi', async () => {
    const { run, identityClient } = makeController({
      ...PROGRESS,
      totals: { total: 0, received: 0, waiting: 0 },
      markets: [],
    });
    const res = await run(superadmin);
    expect(res.data.markets).toEqual([]);
    expect(res.data.totals.total).toBe(0);
    expect(identityClient.send).not.toHaveBeenCalled();
  });

  it('⭐ rollar markets/new bilan AYNI; GET intake-progress `:id` dan oldin e`lon qilingan', () => {
    const proto = OrderGatewayController.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const roles = (name: string) =>
      Reflect.getMetadata(ROLES_KEY, proto[name]) as string[];
    expect([...roles('getIntakeProgress')].sort()).toEqual(
      [...roles('findNewMarkets')].sort(),
    );
    expect(Reflect.getMetadata(PATH_METADATA, proto.getIntakeProgress)).toBe(
      'intake-progress',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, proto.getIntakeProgress)).toBe(
      RequestMethod.GET,
    );
    const names = Object.getOwnPropertyNames(OrderGatewayController.prototype);
    const byIdIndex = names.findIndex(
      (name) =>
        typeof proto[name] === 'function' &&
        Reflect.getMetadata(PATH_METADATA, proto[name]) === ':id' &&
        Reflect.getMetadata(METHOD_METADATA, proto[name]) === RequestMethod.GET,
    );
    expect(byIdIndex).toBeGreaterThan(-1);
    expect(names.indexOf('getIntakeProgress')).toBeLessThan(byIdIndex);
  });
});
