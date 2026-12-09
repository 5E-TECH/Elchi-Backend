import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { of } from 'rxjs';
import { ROLES_KEY } from './auth/roles.decorator';
import { operatorMarketScopeFromProfile } from './auth/market-operator-market';
import { OrderGatewayController } from './order-gateway.controller';

/**
 * Ega 2026-12-09 (BeePost kabi): Telegram botda yaratilgan buyurtma market
 * bot guruhida tasdiqlanguncha `created` — Elchi xodimlari ko'rmaydi.
 *  - `POST /orders/market-confirm`: faqat market / market operatori; doira
 *    tokendan (market — o'zi, operator — faol marketlari), body'dan EMAS;
 *  - `GET /orders` (va status-counts): market / operatordan boshqa rol —
 *    `created` chiqarib tashlanadi; faqat `created` so'rasa — bo'sh.
 * Barcha ma'lumot soxta.
 */
type Handlers = Record<string, unknown>;

function makeClient(handlers: Handlers = {}) {
  return {
    send: jest.fn((pattern: { cmd: string }, payload: unknown) => {
      const handler = handlers[pattern.cmd];
      const value =
        typeof handler === 'function'
          ? (handler as (p: unknown) => unknown)(payload)
          : handler;
      return of(value ?? { statusCode: 200, data: null });
    }),
  };
}

function setup(opts: { operatorMarkets?: string[] } = {}) {
  const order = makeClient({
    'order.market_confirm': {
      statusCode: 200,
      message: '1 ta buyurtma tasdiqlandi',
      data: { results: [{ order_id: '81', ok: true, status: 'new' }] },
    },
    'order.status_counts': { by_status: {}, total: 0 },
  });
  const controller = new OrderGatewayController(
    order as never,
    makeClient() as never,
    makeClient() as never,
    makeClient() as never,
  );
  const internals = controller as unknown as Record<string, jest.Mock>;
  internals.operatorMarketScope = jest.fn().mockResolvedValue({
    ...operatorMarketScopeFromProfile({ market_id: null }),
    active: opts.operatorMarkets ?? ['37', '38'],
  });
  internals.resolveBranchAssignment = jest
    .fn()
    .mockResolvedValue({ branch_id: '3', role: 'MANAGER' });
  internals.isHqRegistrator = jest.fn().mockResolvedValue(false);
  return { controller, order, internals };
}

const user = (sub: string, roles: string[]) => ({
  sub,
  username: 'u',
  roles,
});

const sent = (order: { send: jest.Mock }, cmd: string) =>
  (order.send.mock.calls as unknown[][])
    .filter((args) => (args[0] as { cmd?: string })?.cmd === cmd)
    .map((args) => args[1] as Record<string, any>);

describe('POST /orders/market-confirm', () => {
  it('dekoratorlar: faqat market va market operatori, HTTP 200', () => {
    const handler = Object.getOwnPropertyDescriptor(
      OrderGatewayController.prototype,
      'marketConfirmOrders',
    )?.value as object;
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([
      'market',
      'market_operator',
    ]);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it('⭐ market — doira tokendagi o‘zi (body’dan emas)', async () => {
    const { controller, order } = setup();
    const res = await controller.marketConfirmOrders(
      { order_ids: ['81'], decision: 'confirm' },
      { user: user('501', ['market']) },
    );
    expect(sent(order, 'order.market_confirm')).toEqual([
      {
        order_ids: ['81'],
        decision: 'confirm',
        market_ids: ['501'],
        requester: { id: '501', roles: ['market'] },
      },
    ]);
    expect(res).toMatchObject({
      data: { results: [{ order_id: '81', ok: true }] },
    });
  });

  it('⭐ market operatori — faol marketlari', async () => {
    const { controller, order } = setup({ operatorMarkets: ['37', '38'] });
    await controller.marketConfirmOrders(
      { order_ids: ['81', '82'], decision: 'cancel' },
      { user: user('77', ['market_operator']) },
    );
    expect(sent(order, 'order.market_confirm')[0]).toMatchObject({
      decision: 'cancel',
      market_ids: ['37', '38'],
      requester: { id: '77', roles: ['market_operator'] },
    });
  });

  it('marketga biriktirilmagan operator — 403, RPC ketmaydi', async () => {
    const { controller, order } = setup({ operatorMarkets: [] });
    await expect(
      controller.marketConfirmOrders(
        { order_ids: ['81'], decision: 'confirm' },
        { user: user('77', ['market_operator']) },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(sent(order, 'order.market_confirm')).toHaveLength(0);
  });
});

describe('GET /orders — `created` faqat market tomoniga', () => {
  type Resolve = (
    filters: Record<string, unknown>,
    user: unknown,
  ) => Promise<{ kind: string; query?: Record<string, unknown> }>;
  const resolve = (controller: OrderGatewayController): Resolve =>
    (
      controller as unknown as { resolveOrderListRequest: Resolve }
    ).resolveOrderListRequest.bind(controller);

  it.each([['superadmin'], ['admin']])(
    '⭐ %s: holatsiz ro‘yxat — `exclude_statuses: [created]`',
    async (role) => {
      const { controller } = setup();
      const res = await resolve(controller)({}, user('1', [role]));
      expect(res.kind).toBe('query');
      expect(res.query?.exclude_statuses).toEqual(['created']);
    },
  );

  it('⭐ menejer: «new,created» so‘rasa — faqat `new`', async () => {
    const { controller } = setup();
    const res = await resolve(controller)(
      { status: 'new,created' },
      user('9', ['manager']),
    );
    expect(res.query?.status).toEqual(['new']);
    expect(res.query?.exclude_statuses).toBeUndefined();
  });

  it('⭐ admin faqat `created` so‘rasa — bo‘sh (filtrsiz HAMMASI emas)', async () => {
    const { controller } = setup();
    const res = await resolve(controller)(
      { status: 'created' },
      user('1', ['admin']),
    );
    expect(res.kind).toBe('empty');
  });

  it('⭐ market: «Tasdiqlanmagan» tabi (`status=created`) — o‘z buyurtmalari', async () => {
    const { controller } = setup();
    const res = await resolve(controller)(
      { status: 'created' },
      user('501', ['market']),
    );
    expect(res.kind).toBe('query');
    expect(res.query?.status).toEqual(['created']);
    expect(res.query?.market_id).toBe('501');
    const all = await resolve(controller)({}, user('501', ['market']));
    expect(all.query?.exclude_statuses).toBeUndefined();
  });

  it('market operatori: `created` ko‘rinadi', async () => {
    const { controller } = setup({ operatorMarkets: ['37'] });
    const res = await resolve(controller)(
      { status: 'created' },
      user('77', ['market_operator']),
    );
    expect(res.kind).toBe('query');
    expect(res.query?.status).toEqual(['created']);
  });

  it('status-counts (xodim): «Barchasi» va GROUP BY doirasidan `created` chiqariladi', async () => {
    const { controller, order } = setup();
    await controller.statusCounts({ user: user('1', ['superadmin']) });
    const [payload] = sent(order, 'order.status_counts');
    expect(payload.query.exclude_statuses).toEqual(['created']);
    // «Bekor» tabi baribir GROUP BY dan (alohida so'rov yo'q).
    expect(payload.cancelled_query).toBeNull();
  });
});
