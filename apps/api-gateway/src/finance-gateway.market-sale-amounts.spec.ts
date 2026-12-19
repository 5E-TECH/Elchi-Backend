import 'reflect-metadata';
import { of, throwError } from 'rxjs';
import { FinanceGatewayController } from './finance-gateway.controller';

/**
 * HQ «Marketga to'lov» kartasi (ega 2026-12-10): SA/admin market kassasini
 * ochganda `GET finance/cashbox/user/:id` javobida `sale_amounts` — market
 * dashboard'idagi summalar bilan AYNI hisob (order-service
 * `order.analytics.market_amounts`): marketga berilgan pul ayrilgan «Sotilgan»
 * va «Tasdiqlangan» (sotgan filial muddati — 2026-12-11; `confirm_enabled` —
 * market toggle'i).
 *  • `cashbox_type=markets` (frontend shunday so'raydi) va turisiz so'rov
 *    (identity'da market roli) — ikkalasida ham bor;
 *  • order-service javob bermasa — `sale_amounts: null`, kassa javobi qaytadi;
 *  • kuryer kassasi va marketning o'z kassasi — so'ralmaydi.
 */
describe('HQ «Marketga to`lov» kartasi — sale_amounts', () => {
  const AMOUNTS = {
    in_process: 12_186_111,
    in_process_net: 11_906_111,
    in_process_count: 5,
    sold_net: 66_111,
    sold_count: 1,
    confirmed: 66_111,
    confirm_hours: 72,
    confirm_hours_min: 24,
    confirm_hours_max: 72,
    confirm_enabled: true,
  };
  const financeReply = () => ({
    statusCode: 200,
    data: {
      cashbox: { id: '7', cashbox_type: 'markets', balance: 66_111 },
      history: [],
    },
  });

  const make = (
    opts: {
      order?: () => unknown;
      branchFails?: boolean;
      identityRoles?: string[];
      identityFails?: boolean;
    } = {},
  ) => {
    const finance = { send: jest.fn(() => of(financeReply())) };
    const identity = {
      send: jest.fn(() =>
        opts.identityFails
          ? throwError(() => new Error('identity down'))
          : of({
              data: {
                id: '14',
                name: 'Test Market',
                phone_number: '+998900000014',
                role: 'market',
                status: 'active',
                password: 'hash',
                roles: opts.identityRoles ?? ['market'],
              },
            }),
      ),
    };
    const branch = {
      send: jest.fn(() =>
        opts.branchFails
          ? throwError(() => new Error('not a branch'))
          : of({ statusCode: 200, data: { id: '14' } }),
      ),
    };
    const order = {
      send: jest.fn((pattern: { cmd: string }) =>
        pattern.cmd === 'order.analytics.market_amounts'
          ? (opts.order?.() ?? of(AMOUNTS))
          : of({}),
      ),
    };
    const controller = new FinanceGatewayController(
      finance as never,
      identity as never,
      branch as never,
      order as never,
    );
    return { controller, finance, order };
  };
  const user = (roles: string[], sub = '1') =>
    ({ user: { sub, roles } }) as never as { user: never };
  const amountCalls = (order: { send: jest.Mock }) =>
    order.send.mock.calls.filter(
      ([pattern]) =>
        (pattern as { cmd: string }).cmd === 'order.analytics.market_amounts',
    );

  it.each([[['superadmin']], [['admin']]])(
    '%j: cashbox_type=markets — sale_amounts dashboard summalari bilan',
    async (roles) => {
      const { controller, order } = make();
      const response = await controller.findCashboxByUser(
        '14',
        { cashbox_type: 'markets' } as never,
        user(roles),
      );
      expect(amountCalls(order)).toEqual([
        [{ cmd: 'order.analytics.market_amounts' }, { market_id: '14' }],
      ]);
      expect(response.data.sale_amounts).toEqual({
        sold_net: 66_111,
        sold_count: 1,
        confirmed: 66_111,
        confirm_hours: 72,
        confirm_hours_min: 24,
        confirm_hours_max: 72,
        confirm_enabled: true,
      });
      // Kassa javobi o'zgarmagan.
      expect(response.data.cashbox.balance).toBe(66_111);
    },
  );

  it('turisiz so`rov (identity: market) — ham bor', async () => {
    const { controller, order, finance } = make({ branchFails: true });
    const response = await controller.findCashboxByUser(
      '14',
      {},
      user(['superadmin']),
    );
    expect(finance.send).toHaveBeenLastCalledWith(
      { cmd: 'finance.cashbox.find_by_user' },
      expect.objectContaining({ user_id: '14', cashbox_type: 'markets' }),
    );
    expect(amountCalls(order)).toHaveLength(1);
    expect(response.data.sale_amounts).toMatchObject({
      sold_net: 66_111,
      confirmed: 66_111,
    });
  });

  it('toggle o`chiq / eski order-service javobi (yangi maydonlarsiz)', async () => {
    const off = make({
      order: () => of({ ...AMOUNTS, confirm_enabled: false }),
    });
    const offResponse = await off.controller.findCashboxByUser(
      '14',
      { cashbox_type: 'markets' } as never,
      user(['admin']),
    );
    expect(offResponse.data.sale_amounts).toMatchObject({
      confirm_enabled: false,
      confirmed: 66_111,
    });

    const legacy = make({
      order: () =>
        of({ sold_net: 10, sold_count: 1, confirmed: 5, confirm_hours: 48 }),
    });
    const legacyResponse = await legacy.controller.findCashboxByUser(
      '14',
      { cashbox_type: 'markets' } as never,
      user(['admin']),
    );
    expect(legacyResponse.data.sale_amounts).toEqual({
      sold_net: 10,
      sold_count: 1,
      confirmed: 5,
      confirm_hours: 48,
      confirm_hours_min: 48,
      confirm_hours_max: 48,
      confirm_enabled: true,
    });
  });

  it.each([[['superadmin']], [['admin']]])(
    '%j: data.user — market nomi va telefoni (havola / F5 bilan ochilganda ham)',
    async (roles) => {
      const { controller } = make();
      const response = await controller.findCashboxByUser(
        '14',
        { cashbox_type: 'markets' } as never,
        user(roles),
      );
      // Faqat qisqa ma'lumot — identity qatori to'liq chiqmaydi.
      expect(response.data.user).toEqual({
        id: '14',
        name: 'Test Market',
        phone_number: '+998900000014',
        role: 'market',
        status: 'active',
      });
    },
  );

  it('identity javob bermasa — user: null, kassa va summalar qaytadi', async () => {
    const { controller } = make({ identityFails: true });
    const response = await controller.findCashboxByUser(
      '14',
      { cashbox_type: 'markets' } as never,
      user(['superadmin']),
    );
    expect(response.data.user).toBeNull();
    expect(response.data.cashbox.balance).toBe(66_111);
    expect(response.data.sale_amounts).toMatchObject({ sold_net: 66_111 });
  });

  it('order-service javob bermasa — sale_amounts: null, kassa javobi qaytadi', async () => {
    const { controller } = make({
      order: () => throwError(() => new Error('order down')),
    });
    const response = await controller.findCashboxByUser(
      '14',
      { cashbox_type: 'markets' } as never,
      user(['superadmin']),
    );
    expect(response.data.sale_amounts).toBeNull();
    expect(response.data.cashbox.balance).toBe(66_111);
  });

  it('buzuq javob (summa yo`q) — null', async () => {
    const { controller } = make({ order: () => of({ sold_count: 2 }) });
    const response = await controller.findCashboxByUser(
      '14',
      { cashbox_type: 'markets' } as never,
      user(['admin']),
    );
    expect(response.data.sale_amounts).toBeNull();
  });

  it('kuryer kassasi (SA) va marketning o`z kassasi — so`ralmaydi', async () => {
    const courierView = make();
    const courierResponse = await courierView.controller.findCashboxByUser(
      '20',
      { cashbox_type: 'couriers' } as never,
      user(['superadmin']),
    );
    expect(amountCalls(courierView.order)).toHaveLength(0);
    expect(courierResponse.data).not.toHaveProperty('sale_amounts');

    const marketView = make();
    const marketResponse = await marketView.controller.findCashboxByUser(
      '14',
      { cashbox_type: 'markets' } as never,
      user(['market'], '14'),
    );
    expect(amountCalls(marketView.order)).toHaveLength(0);
    expect(marketResponse.data).not.toHaveProperty('sale_amounts');
    expect(marketResponse.data).not.toHaveProperty('user');
  });
});
