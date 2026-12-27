import 'reflect-metadata';
import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  RequestMethod,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';
import { ROLES_KEY } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';

/**
 * rW9GHdyU — `GET /orders/markets/:marketId/received` («Qabul qilingan» tabi):
 *   - doira `GET /orders/intake-progress` bilan AYNI: SA/admin — hammasi,
 *     menejer/filial/registrator — o'z filiali, market — faqat o'zi
 *     (boshqa `:marketId` bersa ham); kuryer, logist — 403;
 *   - sana va sahifa order-service'ga uzatiladi, noto'g'risi — 400;
 *   - menejerga market to'lovi holati ko'rinmaydi (`paid` → `sold`).
 */
const RECEIVED = {
  market_id: '37',
  business_day: '2026-12-01',
  start_day: '2026-11-30',
  end_day: '2026-11-30',
  data: [
    {
      id: '1024',
      order_number: 'EL-101024',
      market_id: '37',
      status: 'paid',
      display_status: 'paid',
      total_price: 200000,
      customer: {
        id: '501',
        name: 'TEST mijoz',
        phone_number: '+998900000000',
      },
      district: { id: '12', name: 'TEST tuman' },
      region: { id: '3', name: 'TEST viloyat' },
      received_at: '2026-11-30T05:20:00.000Z',
      received_by: { id: '9', name: 'TEST xodim', role: 'registrator' },
    },
  ],
  total: 51,
  page: 1,
  limit: 50,
  totals: { orders: 51, amount: 10200000 },
};

function makeController() {
  const orderClient = { send: jest.fn(() => of(RECEIVED)) };
  const controller = new OrderGatewayController(
    orderClient as never,
    { send: jest.fn(() => of({ data: [] })) } as never,
    { send: jest.fn(() => of({ data: [] })) } as never,
    { send: jest.fn(() => of({ data: null })) } as never,
  );
  const internals = controller as unknown as {
    resolveBranchAssignment: jest.Mock;
  };
  internals.resolveBranchAssignment = jest
    .fn()
    .mockResolvedValue({ branch_id: '13', role: 'MANAGER' });
  const calls = () => orderClient.send.mock.calls as unknown[][];
  const run = (
    user: unknown,
    marketId = '37',
    query: { start?: string; end?: string; page?: string; limit?: string } = {},
  ) =>
    controller.findReceivedByMarket(
      marketId,
      { user } as never,
      query.start,
      query.end,
      query.page,
      query.limit,
    ) as Promise<typeof RECEIVED & Record<string, unknown>>;
  return { internals, calls, run };
}

const superadmin = { sub: '1', roles: ['superadmin'] };
const manager = { sub: '25', roles: ['manager'] };
const registrator = { sub: '30', roles: ['registrator'] };
const market = { sub: '37', roles: ['market'] };

describe('rW9GHdyU — GET /orders/markets/:marketId/received', () => {
  it('⭐ SA — tanlangan market va kunlar; javob sahifa ma`lumoti bilan', async () => {
    const { run, calls } = makeController();
    const res = await run(superadmin, '37', {
      start: '2026-11-30',
      end: '2026-11-30',
      page: '2',
      limit: '20',
    });
    expect(calls()).toEqual([
      [
        { cmd: 'order.intake_received' },
        {
          exclude_branch_source: true,
          market_id: '37',
          start_day: '2026-11-30',
          end_day: '2026-11-30',
          page: 2,
          limit: 20,
        },
      ],
    ]);
    expect(res.data).toEqual(RECEIVED.data);
    expect(res).toMatchObject({
      total: 51,
      totals: RECEIVED.totals,
      total_pages: 3,
      has_next: true,
    });
  });

  it('⭐ sanasiz — kun yuborilmaydi (order-service: bugun), sukut sahifa 1 / 50', async () => {
    const { run, calls } = makeController();
    await run(superadmin);
    expect(calls()[0][1]).toEqual({
      exclude_branch_source: true,
      market_id: '37',
      page: 1,
      limit: 50,
    });
  });

  it('⭐ TC5: menejer / registrator — o`z filiali; menejerga `paid` → `sold`', async () => {
    const first = makeController();
    const res = await first.run(manager);
    expect(first.calls()[0][1]).toMatchObject({
      branch_id: '13',
      exclude_branch_source: false,
      market_id: '37',
    });
    expect(res.data[0]).toMatchObject({
      status: 'sold',
      display_status: 'sold',
      received_by: { id: '9', name: 'TEST xodim', role: 'registrator' },
    });

    const second = makeController();
    await second.run(registrator);
    expect(second.calls()[0][1]).toMatchObject({ branch_id: '13' });
  });

  it('⭐ TC5: market — boshqa market_id bersa ham o`zi', async () => {
    const { run, calls } = makeController();
    const res = await run(market, '16');
    expect(calls()[0][1]).toMatchObject({
      market_id: '37',
      exclude_branch_source: true,
    });
    expect(res.data[0].status).toBe('paid');
  });

  it('⭐ filialsiz xodim — 400, id`siz market — 403: order-service`ga yetmaydi', async () => {
    const { run, calls, internals } = makeController();
    internals.resolveBranchAssignment.mockResolvedValue(null);
    await expect(run(manager)).rejects.toBeInstanceOf(BadRequestException);
    await expect(run({ sub: '', roles: ['market'] })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(calls()).toHaveLength(0);
  });

  it('noto`g`ri market_id yoki limit — 400', async () => {
    const { run, calls } = makeController();
    await expect(run(superadmin, '37abc')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(run(superadmin, ' ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      run(superadmin, '37', { limit: '1000' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(calls()).toHaveLength(0);
  });

  describe('marshrut va rollar', () => {
    const proto = OrderGatewayController.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const rolesOf = (name: string) =>
      Reflect.getMetadata(ROLES_KEY, proto[name]) as string[];

    it('⭐ GET markets/:marketId/received; rollar intake-progress bilan AYNI', () => {
      expect(
        Reflect.getMetadata(PATH_METADATA, proto.findReceivedByMarket),
      ).toBe('markets/:marketId/received');
      expect(
        Reflect.getMetadata(METHOD_METADATA, proto.findReceivedByMarket),
      ).toBe(RequestMethod.GET);
      expect([...rolesOf('findReceivedByMarket')].sort()).toEqual(
        [...rolesOf('getIntakeProgress')].sort(),
      );
    });

    it('⭐ TC5: kuryer, logist, market operatori — kira olmaydi; qolganlar — kiradi', () => {
      const guard = new RolesGuard(new Reflector());
      const allowed = (role: string) => {
        const context = {
          getHandler: () => proto.findReceivedByMarket,
          getClass: () => OrderGatewayController,
          switchToHttp: () => ({
            getRequest: () => ({ user: { sub: '1', roles: [role] } }),
          }),
        } as unknown as ExecutionContext;
        try {
          return guard.canActivate(context);
        } catch (error) {
          expect(error).toBeInstanceOf(ForbiddenException);
          return false;
        }
      };
      for (const role of ['courier', 'logist', 'market_operator', 'customer']) {
        expect([role, allowed(role)]).toEqual([role, false]);
      }
      for (const role of [
        'superadmin',
        'admin',
        'manager',
        'registrator',
        'market',
      ]) {
        expect([role, allowed(role)]).toEqual([role, true]);
      }
    });
  });
});
