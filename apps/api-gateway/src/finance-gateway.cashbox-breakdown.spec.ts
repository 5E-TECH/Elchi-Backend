import 'reflect-metadata';
import { isObservable, of, throwError } from 'rxjs';

jest.mock('@app/common', () => ({
  // vf4513Zn — tarixdagi foydalanuvchi proyeksiyasi (sof funksiya) haqiqiy.
  ...jest.requireActual('@app/common/security/user-summary'),
  Cashbox_type: {
    BRANCH: 'branch',
    FOR_COURIER: 'couriers',
    FOR_MARKET: 'markets',
    MAIN: 'main',
  },
  FinancialSource_type: { MANUAL_EXPENSE: 'manual_expense' },
  Operation_type: { EXPENSE: 'expense', INCOME: 'income' },
  Order_status: { PAID: 'paid', PARTLY_PAID: 'partly_paid', SOLD: 'sold' },
  PaymentMethod: {
    CASH: 'cash',
    CLICK: 'click',
    CLICK_TO_MARKET: 'click_to_market',
  },
  Roles: {
    SUPERADMIN: 'superadmin',
    ADMIN: 'admin',
    REGISTRATOR: 'registrator',
    COURIER: 'courier',
    MARKET: 'market',
    MANAGER: 'manager',
    BRANCH: 'branch',
  },
  Source_type: {
    BRANCH_TO_MAIN: 'branch_to_main',
    COURIER_PAYMENT: 'courier_payment',
    MARKET_PAYMENT: 'market_payment',
  },
  Where_deliver: { CENTER: 'center' },
}));

import { FinanceGatewayController } from './finance-gateway.controller';

/**
 * Ega 2026-12-07 — «Kassa tarkibi» endpoint'lari: kim qaysi kassani ko'radi,
 * kassa bilan farq va menejer paneli qoidalari (olinishi / berilishi / HQ qarzi).
 */
type Handler = (payload: any) => unknown;
type Client = { send: jest.Mock };

function route(client: Client, handlers: Record<string, Handler>) {
  client.send.mockImplementation((pattern: { cmd: string }, payload: any) => {
    const handler = handlers[pattern.cmd];
    if (!handler) {
      return throwError(
        () =>
          new Error(
            `kutilmagan RPC: ${pattern.cmd} ${JSON.stringify(payload)}`,
          ),
      );
    }
    const result = handler(payload);
    return isObservable(result) ? result : of(result);
  });
}

const BRANCH_ID = '15';

function setup(opts: { courierBalance?: number | null; toHq?: number } = {}) {
  const financeClient: Client = { send: jest.fn() };
  const identityClient: Client = { send: jest.fn() };
  const branchClient: Client = { send: jest.fn() };
  const orderClient: Client = { send: jest.fn() };
  const controller = new FinanceGatewayController(
    financeClient as any,
    identityClient as any,
    branchClient as any,
    orderClient as any,
  );
  route(branchClient, {
    'branch.user.find_by_branch': () => ({
      data: [
        { role: 'MANAGER', user_id: '208' },
        { role: 'COURIER', user_id: '301' },
        { role: 'COURIER', user_id: '302' },
      ],
    }),
  });
  route(identityClient, {
    'identity.courier.find_by_ids': () => ({
      data: [
        { id: '301', name: 'Ali' },
        { id: '302', name: 'Vali' },
      ],
    }),
  });
  const courierBreakdown = jest.fn((payload: any) => ({
    data: {
      courier_id: payload.courier_id,
      rows: [],
      carry: 0,
      leftover: 0,
      debt: 0,
      total: 220000,
    },
  }));
  const branchBreakdown = jest.fn(() => ({
    data: {
      branch_id: BRANCH_ID,
      from_couriers: {
        couriers: [
          { courier_id: '301', total: 100000 },
          { courier_id: '302', total: 20000 },
        ],
        total: 120000,
      },
      to_hq: { total: opts.toHq ?? 500000 },
    },
  }));
  route(orderClient, {
    'order.handover.courier_breakdown': courierBreakdown,
    'order.handover.branch_breakdown': branchBreakdown,
  });
  route(financeClient, {
    'finance.cashbox.find_by_user': (payload: any) =>
      payload.cashbox_type === 'couriers'
        ? opts.courierBalance === null
          ? throwError(() => ({ statusCode: 404, message: 'yo`q' }))
          : { data: { balance: opts.courierBalance ?? 220000 } }
        : { data: { balance: 900000 } },
  });
  return { controller, courierBreakdown, branchBreakdown };
}

const as = (sub: string, roles: string[], branch_id?: string) =>
  ({ user: { sub, roles, ...(branch_id ? { branch_id } : {}) } }) as any;

describe('GET finance/cashbox/courier/breakdown', () => {
  it('⭐ kuryer — o`z kassasi, farq 0', async () => {
    const env = setup();
    const res: any = await env.controller.courierCashboxBreakdown(
      as('301', ['courier']),
    );
    expect(env.courierBreakdown).toHaveBeenCalledWith({ courier_id: '301' });
    expect(res.data).toMatchObject({
      total: 220000,
      cashbox_balance: 220000,
      difference: 0,
    });
  });

  it('kuryer boshqa kuryerni so`rasa — 403', async () => {
    const env = setup();
    await expect(
      env.controller.courierCashboxBreakdown(as('301', ['courier']), '302'),
    ).rejects.toMatchObject({ status: 403 });
    expect(env.courierBreakdown).not.toHaveBeenCalled();
  });

  it('menejer — o`z filiali kuryeri: ha; boshqa filial kuryeri: 403', async () => {
    const env = setup();
    await expect(
      env.controller.courierCashboxBreakdown(
        as('208', ['manager'], BRANCH_ID),
        '302',
      ),
    ).resolves.toMatchObject({ data: { courier_id: '302' } });
    await expect(
      env.controller.courierCashboxBreakdown(
        as('208', ['manager'], BRANCH_ID),
        '999',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('kassa bilan farq ko`rsatiladi (eski / qo`lda tuzatilgan yozuv)', async () => {
    const env = setup({ courierBalance: 230000.5 });
    const res: any = await env.controller.courierCashboxBreakdown(
      as('301', ['courier']),
    );
    expect(res.data.difference).toBe(10000.5);
  });

  it('kassa yo`q (404) — balans null, farq null', async () => {
    const env = setup({ courierBalance: null });
    const res: any = await env.controller.courierCashboxBreakdown(
      as('301', ['courier']),
    );
    expect(res.data).toMatchObject({ cashbox_balance: null, difference: null });
  });

  it('noto`g`ri courier_id — 400', async () => {
    const env = setup();
    await expect(
      env.controller.courierCashboxBreakdown(as('1', ['superadmin']), 'abc'),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('GET finance/cashbox/manager/breakdown', () => {
  it('⭐ menejer — o`z filiali, kuryer ismlari, panel qoidalari', async () => {
    const env = setup();
    const res: any = await env.controller.managerCashboxBreakdown(
      as('208', ['manager'], BRANCH_ID),
      '99',
    );
    expect(env.branchBreakdown).toHaveBeenCalledWith({
      branch_id: BRANCH_ID,
      courier_ids: ['301', '302'],
    });
    expect(res.data).toMatchObject({
      kassa: 900000,
      olinishi_kerak: 120000,
      berilishi_kerak: 500000,
      hq_qarzi: 0,
    });
    expect(
      res.data.from_couriers.couriers.map((c: any) => c.courier_name),
    ).toEqual(['Ali', 'Vali']);
  });

  it('manfiy berilishi — HQ qarzi', async () => {
    const env = setup({ toHq: -30000 });
    const res: any = await env.controller.managerCashboxBreakdown(
      as('208', ['manager'], BRANCH_ID),
    );
    expect(res.data).toMatchObject({ berilishi_kerak: 0, hq_qarzi: 30000 });
  });

  it('superadmin — branch_id shart', async () => {
    const env = setup();
    await expect(
      env.controller.managerCashboxBreakdown(as('1', ['superadmin'])),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      env.controller.managerCashboxBreakdown(
        as('1', ['superadmin']),
        BRANCH_ID,
      ),
    ).resolves.toMatchObject({ data: { branch_id: BRANCH_ID } });
  });
});
