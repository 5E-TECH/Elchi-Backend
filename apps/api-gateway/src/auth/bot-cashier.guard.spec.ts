import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BOT_CASHIER_DISABLED_MESSAGE } from '@app/common';
import { FinanceGatewayController } from '../finance-gateway.controller';
import { SalaryGatewayController } from '../salary-gateway.controller';
import { BOT_CASHIER_ROUTE_KEY, BotCashierGuard } from './bot-cashier.guard';

/**
 * Bot kassir yordamchisi — gateway himoyasi: kassa pul endpointlari Telegram
 * tokeni bilan faqat `bot_cashier` claim'li admin/superadmin uchun ochiq;
 * kabinet (veb) tokeni va belgisiz route'larga ta'sir yo'q.
 */
describe('BotCashierGuard', () => {
  const reflector = new Reflector();
  const guard = new BotCashierGuard(reflector);
  const ctx = (handler: string, user: Record<string, unknown> | null) =>
    ({
      getType: () => 'http',
      getHandler: () =>
        (
          FinanceGatewayController.prototype as unknown as Record<
            string,
            unknown
          >
        )[handler],
      getClass: () => FinanceGatewayController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as unknown as ExecutionContext;

  const telegram = (over: Record<string, unknown> = {}) => ({
    sub: '7',
    roles: ['admin'],
    auth: 'telegram',
    tg_id: '5550007',
    bot_cashier: true,
    ...over,
  });

  /** Bot oqimi chaqiradigan yo'llar — har biri belgilangan bo'lishi shart. */
  const MONEY_HANDLERS = [
    'spendMoney',
    'paymentFromCourier',
    'paymentToMarket',
    'paymentBranchToMain',
    'transferCashboxCards',
    'convertCashboxCard',
    'uploadReceipt',
  ];

  it.each(MONEY_HANDLERS)('⭐ %s — belgilangan', (handler) => {
    const fn = (
      FinanceGatewayController.prototype as unknown as Record<string, unknown>
    )[handler] as () => unknown;
    expect(typeof fn).toBe('function');
    expect(reflector.get(BOT_CASHIER_ROUTE_KEY, fn)).toBe('when_telegram');
  });

  it('⭐ maosh to`lash (bot «Maosh / avans») — belgilangan', () => {
    const pay = (
      SalaryGatewayController.prototype as unknown as Record<string, unknown>
    ).pay as () => unknown;
    expect(reflector.get(BOT_CASHIER_ROUTE_KEY, pay)).toBe('when_telegram');
  });

  it.each(MONEY_HANDLERS)(
    '⭐ %s — yoqilgan admin/superadmin Telegram tokeni o`tadi',
    (handler) => {
      expect(guard.canActivate(ctx(handler, telegram()))).toBe(true);
      expect(
        guard.canActivate(ctx(handler, telegram({ roles: ['superadmin'] }))),
      ).toBe(true);
    },
  );

  it.each([
    ['claim yo`q', telegram({ bot_cashier: undefined })],
    ['claim false', telegram({ bot_cashier: false })],
    ['claim "true" (satr)', telegram({ bot_cashier: 'true' })],
    ['kuryer claim bilan', telegram({ roles: ['courier'] })],
    ['menejer claim bilan', telegram({ roles: ['manager'] })],
  ])('⭐ Telegram tokeni: %s — 403', (_label, user) => {
    for (const handler of MONEY_HANDLERS) {
      let error: unknown;
      try {
        guard.canActivate(ctx(handler, user));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toEqual(
        expect.objectContaining({
          statusCode: 403,
          message: BOT_CASHIER_DISABLED_MESSAGE,
        }),
      );
    }
  });

  it('⭐ kabinet (veb) tokeni — ta`sir yo`q (claim kerak emas)', () => {
    for (const handler of MONEY_HANDLERS) {
      expect(
        guard.canActivate(ctx(handler, { sub: '7', roles: ['admin'] })),
      ).toBe(true);
    }
  });

  it('belgisiz route — Telegram tokeni claim`siz ham tegilmaydi', () => {
    expect(
      guard.canActivate(
        ctx(
          'myCashbox',
          telegram({ roles: ['courier'], bot_cashier: undefined }),
        ),
      ),
    ).toBe(true);
  });

  it('RMQ / http bo`lmagan kontekst — o`tadi', () => {
    expect(
      guard.canActivate({
        getType: () => 'rpc',
      } as unknown as ExecutionContext),
    ).toBe(true);
  });
});
