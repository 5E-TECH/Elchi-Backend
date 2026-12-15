import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { isObservable, of, throwError, TimeoutError } from 'rxjs';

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
  },
  Source_type: {
    BRANCH_TO_MAIN: 'branch_to_main',
    COURIER_PAYMENT: 'courier_payment',
    MARKET_PAYMENT: 'market_payment',
  },
  Where_deliver: { CENTER: 'center' },
}));

import { FinanceGatewayController } from './finance-gateway.controller';
import { FindCashboxByUserQueryDto } from './dto/finance.swagger.dto';

/**
 * FIX3 / A3 — finance-gateway tuzatishlari: C1 (idempotentlik barmoq izi),
 * C2 (kassa sahifasi sana filtri), C3 (menejer kuryer naqdi — faqat o'z
 * filiali), M4 (2026-11-11: menejer marketga o'z filial kassasidan to'laydi va
 * "Marketga o'tkazma" qila oladi), M16, BE-PAY-14,
 * CODE-08 (registrator tarixi).
 *
 * Mock'lar `cmd` bo'yicha javob beradi; ro'yxatda yo'q `cmd` kelsa xato —
 * kutilmagan RPC chaqiruvi ham test xatosi.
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

const cmdsOf = (client: Client) =>
  client.send.mock.calls.map((call: any[]) => call[0]?.cmd);
const payloadsOf = (client: Client, cmd: string) =>
  client.send.mock.calls
    .filter((call: any[]) => call[0]?.cmd === cmd)
    .map((call: any[]) => call[1]);
const payloadOf = (client: Client, cmd: string) => payloadsOf(client, cmd)[0];

function setup() {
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
  return {
    controller,
    financeClient,
    identityClient,
    branchClient,
    orderClient,
  };
}

const superadmin = { user: { sub: '9', roles: ['superadmin'] } } as any;
const manager15 = {
  user: { sub: '208', roles: ['manager'], branch_id: '15' },
} as any;

const courierUser = (id: string) => ({
  id,
  name: 'Ali Valiyev',
  phone_number: '+998901112233',
  role: 'courier',
  status: 'active',
});

describe('TMgL1zvq — tolov tokeni faqat Idempotency-Key dan', () => {
  // Soat qotiriladi: kalitsiz ikki so'rov BIR XIL soniyada kelsa ham (eski
  // 30 s bucket'da yutilardi) ikki alohida token bo'lishi kerak.
  let nowSpy: jest.SpyInstance<number, []>;
  beforeEach(() => {
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_790_000_005_000);
  });
  afterEach(() => {
    nowSpy.mockRestore();
  });

  it('market: kalitsiz ikki bosish dedup qilinmaydi', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.cashbox.payment_market': () => ({ statusCode: 200, data: {} }),
    });
    const base = {
      market_id: '201',
      amount: 2_000_000,
      payment_method: 'cash',
    };

    await env.controller.paymentToMarket(superadmin, {
      ...base,
      payment_date: '2026-10-01T06:00:00.000Z',
      comment: 'birinchi',
    } as any);
    await env.controller.paymentToMarket(superadmin, {
      ...base,
      payment_date: '2026-10-01T06:00:09.000Z',
      comment: 'ikkinchi',
    } as any);

    const [first, second] = payloadsOf(
      env.financeClient,
      'finance.cashbox.payment_market',
    );
    // (TMgL1zvq) Kalitsiz — har so'rovga YANGI tasodifiy token (bo'sh emas:
    // RMQ qayta yetkazilishi baribir dedup bo'ladi), soatga bog'liq emas.
    expect(first.dedup_epoch).toMatch(/^gw:[0-9a-f-]{36}$/);
    expect(second.dedup_epoch).toMatch(/^gw:[0-9a-f-]{36}$/);
    expect(second.dedup_epoch).not.toBe(first.dedup_epoch);
    // payment_date tarixga baribir yoziladi.
    expect(second.payment_date).toBe('2026-10-01T06:00:09.000Z');
  });

  it('market: bir xil summa ham turli kalit bilan ikki alohida tolov', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.cashbox.payment_market': () => ({ statusCode: 200, data: {} }),
    });

    await env.controller.paymentToMarket(
      superadmin,
      {
        market_id: '201',
        amount: 1000,
        payment_method: 'cash',
      } as any,
      'fe-key-1',
    );
    await env.controller.paymentToMarket(
      superadmin,
      {
        market_id: '201',
        amount: 1000,
        payment_method: 'cash',
      } as any,
      'fe-key-2',
    );

    const tokens = payloadsOf(
      env.financeClient,
      'finance.cashbox.payment_market',
    ).map((payload) => payload.dedup_epoch);
    expect(tokens).toEqual(['fe-key-1', 'fe-key-2']);
  });

  it('market: Idempotency-Key kelsa aynan o`sha kalit dedup token bo`ladi', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.cashbox.payment_market': () => ({
        statusCode: 200,
        data: { idempotent: true },
      }),
    });

    const res: any = await env.controller.paymentToMarket(
      superadmin,
      { market_id: '201', amount: 1000, payment_method: 'cash' } as any,
      'fe-key-123',
    );

    expect(
      payloadOf(env.financeClient, 'finance.cashbox.payment_market')
        .dedup_epoch,
    ).toBe('fe-key-123');
    // Takroriy javob o'zgarishsiz uzatiladi (courier to'lovi bilan bir xil).
    expect(res).toEqual({ statusCode: 200, data: { idempotent: true } });
  });

  // IjqTYQks: filial→HQ faqat HQ (superadmin/admin) — menejer endi 403 (ega qarori #7).
  it('filial→HQ: kalitsiz dedup yoq, kalit bolsa aynan kalit', async () => {
    const env = setup();
    route(env.branchClient, {
      'branch.find_by_id': () => ({ data: { id: '15' } }),
    });
    route(env.financeClient, {
      'finance.cashbox.payment_branch_main': () => ({ statusCode: 200 }),
    });
    const base = { branch_id: '15', amount: 300_000, payment_method: 'cash' };

    await env.controller.paymentBranchToMain(superadmin, {
      ...base,
      payment_date: '2026-10-01T06:00:00.000Z',
    } as any);
    await env.controller.paymentBranchToMain(superadmin, {
      ...base,
      payment_date: '2026-10-01T06:00:07.000Z',
    } as any);
    await env.controller.paymentBranchToMain(
      superadmin,
      { ...base, payment_date: '2026-10-01T06:00:08.000Z' } as any,
      'fe-branch-key',
    );

    const tokens = payloadsOf(
      env.financeClient,
      'finance.cashbox.payment_branch_main',
    ).map((payload) => payload.dedup_epoch);
    expect(tokens[0]).toMatch(/^gw:/);
    expect(tokens[1]).toMatch(/^gw:/);
    expect(tokens[1]).not.toBe(tokens[0]);
    expect(tokens[2]).toBe('fe-branch-key');
  });

  it.each([
    ['spend', 'spendMoney', 'finance.cashbox.spend'],
    ['fill', 'fillCashbox', 'finance.cashbox.fill'],
  ] as const)(
    'kassa %s: kalitsiz ikki bir xil so`rov — ikki xil token; kalit — aynan kalit',
    async (_label, method, cmd) => {
      const env = setup();
      route(env.financeClient, {
        [cmd]: () => ({ statusCode: 200, data: {} }),
      });
      const call = (controller: any, key?: string) =>
        controller[method](superadmin, { amount: 100 }, key);

      await call(env.controller);
      await call(env.controller);
      await call(env.controller, ' fe-fill-key ');

      const tokens = payloadsOf(env.financeClient, cmd).map(
        (payload) => payload.dedup_epoch,
      );
      expect(tokens[0]).toMatch(/^gw:/);
      expect(tokens[1]).toMatch(/^gw:/);
      expect(tokens[1]).not.toBe(tokens[0]);
      expect(tokens[2]).toBe('fe-fill-key');
    },
  );

  it('255 belgidan uzun Idempotency-Key — 400, finance chaqirilmaydi', async () => {
    const env = setup();
    route(env.financeClient, {});

    await expect(
      env.controller.paymentToMarket(
        superadmin,
        { market_id: '201', amount: 1000, payment_method: 'cash' } as any,
        'k'.repeat(256),
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });
});

describe('63HO6cBU (PR-C) — menejer «Marketga to`lov»: faqat o`z filiali marketi, filial ulushi doirasida', () => {
  const body = {
    market_id: '201',
    amount: 300_000,
    payment_method: 'cash',
  } as any;
  /** JWT'da `branch_id` yo'q — filial branch-service'dan aniqlanadi. */
  const managerWithoutJwtBranch = {
    user: { sub: '208', roles: ['manager'] },
  } as any;
  const shareReply =
    (inBranch: boolean, share: number) =>
    (payload: { branch_id: string; market_id: string }) => ({
      data: { ...payload, in_branch: inBranch, share },
    });
  const okEnv = (inBranch = true, share = 500_000) => {
    const env = setup();
    route(env.orderClient, {
      'order.settlement.branch_market_share': shareReply(inBranch, share),
    });
    route(env.financeClient, {
      'finance.cashbox.payment_market': () => ({ statusCode: 200 }),
    });
    return env;
  };

  it('o`z filiali marketi, ulush doirasida — finance`ga payer = filial, `cash`, branch_share', async () => {
    const env = okEnv();
    await env.controller.paymentToMarket(manager15, body, 'idem-m4');
    expect(
      payloadOf(env.orderClient, 'order.settlement.branch_market_share'),
    ).toEqual({ branch_id: '15', market_id: '201' });
    // C5 — qat'iy: faqat shu maydonlar (karta / manba yo'q).
    expect(
      payloadOf(env.financeClient, 'finance.cashbox.payment_market'),
    ).toEqual({
      market_id: '201',
      amount: 300_000,
      payment_method: 'cash',
      created_by: '208',
      dedup_epoch: 'idem-m4',
      payer_cashbox_type: 'branch',
      payer_user_id: '15',
      branch_share: 500_000,
    });
  });

  it('eski FE `click` + `card_id` + `source_user_id` — e`tiborsiz: `cash`, karta va manba uzatilmaydi', async () => {
    const env = okEnv();
    await env.controller.paymentToMarket(manager15, {
      ...body,
      payment_method: 'click',
      card_id: '7',
      source_user_id: '9',
    });
    const payload = payloadOf(
      env.financeClient,
      'finance.cashbox.payment_market',
    );
    expect(payload.payment_method).toBe('cash');
    expect(payload.card_id).toBeUndefined();
    expect(payload).not.toHaveProperty('transfer_source_user_id');
  });

  it('usulsiz (yangi FE) — ham `cash`', async () => {
    const env = okEnv();
    const { payment_method: _omit, ...noMethod } = body;
    void _omit;
    await env.controller.paymentToMarket(manager15, noMethod);
    expect(
      payloadOf(env.financeClient, 'finance.cashbox.payment_market')
        .payment_method,
    ).toBe('cash');
  });

  it('filialga aloqasiz market → 403, finance chaqirilmaydi', async () => {
    const env = okEnv(false, 0);
    await expect(
      env.controller.paymentToMarket(manager15, body),
    ).rejects.toMatchObject({ status: 403 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });

  it('B3 — summa chegarasi gateway`da EMAS: ulushdan ortiq ham finance`ga boradi (u idempotentlikdan keyin, qulf ostida hal qiladi)', async () => {
    const env = okEnv(true, 299_999.99);
    route(env.financeClient, {
      'finance.cashbox.payment_market': () => ({
        statusCode: 200,
        data: { idempotent: true },
      }),
    });
    const res: any = await env.controller.paymentToMarket(
      manager15,
      body,
      'idem-retry',
    );
    expect(res.data).toEqual({ idempotent: true });
    expect(
      payloadOf(env.financeClient, 'finance.cashbox.payment_market'),
    ).toMatchObject({ dedup_epoch: 'idem-retry', branch_share: 299_999.99 });
  });

  it.each([
    [
      'order-service xatosi',
      () => {
        throw new Error('down');
      },
    ],
    ['share null', () => ({ data: { in_branch: true, share: null } })],
    ['in_branch yo`q', () => ({ data: { share: 10 } })],
  ])('B5 — %s → 503, finance chaqirilmaydi', async (_label, reply) => {
    const env = setup();
    route(env.orderClient, { 'order.settlement.branch_market_share': reply });
    await expect(
      env.controller.paymentToMarket(manager15, body),
    ).rejects.toMatchObject({ status: 503 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });

  it('B6 — identity`da yo`q market: to`lov 403, ko`rish null (403)', async () => {
    const env = okEnv();
    route(env.identityClient, {
      'identity.market.find_by_ids': () => ({ data: [] }),
    });
    await expect(
      env.controller.paymentToMarket(manager15, body),
    ).rejects.toMatchObject({ status: 403 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
    await expect(
      (env.controller as any).buildManagerMarketView(manager15.user, '201'),
    ).resolves.toBeNull();
  });

  it('«Marketga o`tkazma» (click_to_market) → 400, ulush ham so`ralmaydi', async () => {
    const env = okEnv();
    await expect(
      env.controller.paymentToMarket(manager15, {
        ...body,
        payment_method: 'click_to_market',
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(env.orderClient.send).not.toHaveBeenCalled();
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });

  it('menejer filiali JWT`da yo`q — branch-service`dan aniqlanadi', async () => {
    const env = okEnv();
    route(env.branchClient, {
      'branch.user.find_by_user': () => ({ data: { branch_id: '15' } }),
    });
    await env.controller.paymentToMarket(managerWithoutJwtBranch, body);
    expect(
      payloadOf(env.financeClient, 'finance.cashbox.payment_market'),
    ).toEqual(
      expect.objectContaining({
        payer_cashbox_type: 'branch',
        payer_user_id: '15',
      }),
    );
  });

  it('menejer filiali topilmasa → 403, finance chaqirilmaydi', async () => {
    const env = setup();
    route(env.branchClient, {
      'branch.user.find_by_user': () => ({ data: null }),
    });
    await expect(
      env.controller.paymentToMarket(managerWithoutJwtBranch, body),
    ).rejects.toMatchObject({ status: 403 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });

  it('superadmin — HQ kassasidan (payer / ulush yuborilmaydi, order so`ralmaydi); usulsiz → 400', async () => {
    const env = okEnv();
    await env.controller.paymentToMarket(superadmin, body, 'idem-hq');
    const payload = payloadOf(
      env.financeClient,
      'finance.cashbox.payment_market',
    );
    expect(payload).not.toHaveProperty('payer_cashbox_type');
    expect(payload).not.toHaveProperty('payer_user_id');
    expect(payload).not.toHaveProperty('branch_share');
    expect(env.orderClient.send).not.toHaveBeenCalled();
    const { payment_method: _omit, ...noMethod } = body;
    void _omit;
    await expect(
      env.controller.paymentToMarket(superadmin, noMethod),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('GET manager/markets — nomlar, qidiruv, sahifalash, jami ulush', async () => {
    const env = setup();
    route(env.orderClient, {
      'order.settlement.branch_markets': () => ({
        data: {
          items: [
            { market_id: '201', share: 300_000 },
            { market_id: '202', share: 50_000 },
            { market_id: '203', share: 0 },
          ],
        },
      }),
    });
    route(env.identityClient, {
      'identity.market.find_by_ids': () => ({
        data: [
          { id: '201', name: 'Alfa', status: 'active', phone_number: 'x' },
          { id: '202', name: 'Beta', status: 'active' },
          { id: '203', name: 'Alfa-2', status: 'blocked' },
        ],
      }),
    });
    // A1/B1 — `payable` = min(ulush, max(marketga qarz, 0)).
    route(env.financeClient, {
      'finance.cashbox.market_balances': () => ({
        data: {
          items: [
            { market_id: '201', balance: 120_000 },
            { market_id: '202', balance: -5_000 },
            { market_id: '203', balance: 999 },
          ],
        },
      }),
    });
    const all: any = await env.controller.managerMarkets(manager15);
    expect(all.data).toMatchObject({
      branch_id: '15',
      total_share: 350_000,
      total_payable: 120_000,
      pagination: { total: 3, page: 1, limit: 20, totalPages: 1 },
    });
    expect(all.data.items[0]).toEqual({
      market_id: '201',
      name: 'Alfa',
      status: 'active',
      branch_share: 300_000,
      payable: 120_000,
    });
    expect(all.data.items[1]).toMatchObject({ market_id: '202', payable: 0 });
    expect(all.data.items[2]).toMatchObject({ market_id: '203', payable: 0 });
    const found: any = await env.controller.managerMarkets(
      manager15,
      'alfa',
      '2',
      '1',
    );
    expect(found.data.items).toEqual([
      expect.objectContaining({ market_id: '203', branch_share: 0 }),
    ]);
    expect(found.data.pagination).toMatchObject({ total: 2, totalPages: 2 });
  });

  it('GET cashbox/user/:marketId (menejer, o`z marketi) — summa = filial ulushi, `payable` = min(ulush, qarz); market tarixi so`ralmaydi', async () => {
    const env = setup();
    jest
      .spyOn(env.controller as any, 'resolveManagerBranchCashboxId')
      .mockResolvedValue('');
    jest
      .spyOn(env.controller as any, 'canManagerAccessUser')
      .mockResolvedValue(false);
    route(env.orderClient, {
      'order.settlement.branch_market_share': shareReply(true, 120_000),
    });
    route(env.identityClient, {
      'identity.market.find_by_ids': () => ({
        data: [{ id: '201', name: 'Alfa', status: 'active' }],
      }),
    });
    route(env.financeClient, {
      'finance.cashbox.market_balances': () => ({
        data: { items: [{ market_id: '201', balance: 80_000 }] },
      }),
    });
    const res: any = await env.controller.findCashboxByUser(
      '201',
      { cashbox_type: 'markets' } as FindCashboxByUserQueryDto,
      manager15,
    );
    expect(res.data).toMatchObject({
      cashbox: { cashbox_type: 'markets', balance: 120_000 },
      branch_share: 120_000,
      payable: 80_000,
      user: { id: '201', name: 'Alfa' },
      history: [],
    });
    // Finance'dan faqat market qoldig'i (payable uchun), tarix emas.
    expect(
      env.financeClient.send.mock.calls.map((call: any[]) => call[0].cmd),
    ).toEqual(['finance.cashbox.market_balances']);
  });

  it('⭐ Y-2: 500 dan ortiq market — `market_balances` ≤ 500 lik bo`laklarda, natija birlashtiriladi (503 yo`q)', async () => {
    const env = setup();
    const ids = Array.from({ length: 1201 }, (_, i) => String(1000 + i));
    route(env.orderClient, {
      'order.settlement.branch_markets': () => ({
        data: { items: ids.map((id) => ({ market_id: id, share: 10 })) },
      }),
    });
    route(env.identityClient, {
      'identity.market.find_by_ids': (payload: { ids: string[] }) => ({
        data: payload.ids.map((id) => ({
          id,
          name: `M${id}`,
          status: 'active',
        })),
      }),
    });
    route(env.financeClient, {
      'finance.cashbox.market_balances': (payload: {
        market_ids: string[];
      }) => {
        // Haqiqiy finance kabi: > 500 — 400.
        if (payload.market_ids.length > 500) {
          return throwError(() => new Error("market_ids ro'yxati juda uzun"));
        }
        return {
          data: {
            items: payload.market_ids.map((id) => ({
              market_id: id,
              balance: 7,
            })),
          },
        };
      },
    });
    const res: any = await env.controller.managerMarkets(manager15);
    expect(
      payloadsOf(env.financeClient, 'finance.cashbox.market_balances').map(
        (payload: { market_ids: string[] }) => payload.market_ids.length,
      ),
    ).toEqual([500, 500, 201]);
    expect(
      payloadsOf(env.financeClient, 'finance.cashbox.market_balances').flatMap(
        (payload: { market_ids: string[] }) => payload.market_ids,
      ),
    ).toEqual(ids);
    expect(res.data.pagination).toMatchObject({ total: 1201 });
    expect(res.data.total_share).toBe(12_010);
    expect(res.data.total_payable).toBe(8_407);
    expect(res.data.items[0]).toMatchObject({ branch_share: 10, payable: 7 });
  });

  describe('⭐ Y-7 / Z2: ro`yxat va ko`rish — order-service yoki finance xatosi → 503 (bo`sh ro`yxat / 500 / 504 emas)', () => {
    const listEnv = (
      branchMarkets: Handler,
      balances: Handler = (payload: { market_ids: string[] }) => ({
        data: {
          items: payload.market_ids.map((id) => ({
            market_id: id,
            balance: 1,
          })),
        },
      }),
    ) => {
      const env = setup();
      route(env.orderClient, {
        'order.settlement.branch_markets': branchMarkets,
      });
      route(env.identityClient, {
        'identity.market.find_by_ids': () => ({
          data: [{ id: '201', name: 'Alfa', status: 'active' }],
        }),
      });
      route(env.financeClient, { 'finance.cashbox.market_balances': balances });
      return env;
    };
    const unavailable = {
      status: 503,
      message:
        "Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
    };
    const ok = () => ({ data: { items: [{ market_id: '201', share: 5 }] } });

    it.each([
      ['order-service xom xato', () => throwError(() => new Error('boom'))],
      ['order-service timeout', () => throwError(() => new TimeoutError())],
      ['items massiv emas', () => ({ data: { items: null } })],
      ['data yo`q', () => ({ statusCode: 200 })],
    ])('GET manager/markets: %s → 503', async (_name, handler) => {
      const env = listEnv(handler as Handler);
      await expect(
        env.controller.managerMarkets(manager15),
      ).rejects.toMatchObject(unavailable);
    });

    it.each([
      ['xato', () => throwError(() => new Error('finance down'))],
      ['items massiv emas', () => ({ data: {} })],
    ])(
      'GET manager/markets: market_balances %s → 503',
      async (_name, handler) => {
        const env = listEnv(ok, handler as Handler);
        await expect(
          env.controller.managerMarkets(manager15),
        ).rejects.toMatchObject(unavailable);
      },
    );

    const viewEnv = (share: Handler, balances: Handler) => {
      const env = setup();
      jest
        .spyOn(env.controller as any, 'resolveManagerBranchCashboxId')
        .mockResolvedValue('');
      jest
        .spyOn(env.controller as any, 'canManagerAccessUser')
        .mockResolvedValue(false);
      route(env.orderClient, { 'order.settlement.branch_market_share': share });
      route(env.identityClient, {
        'identity.market.find_by_ids': () => ({
          data: [{ id: '201', name: 'Alfa', status: 'active' }],
        }),
      });
      route(env.financeClient, { 'finance.cashbox.market_balances': balances });
      return env;
    };
    const goodShare = shareReply(true, 100);
    const goodBalances = () => ({
      data: { items: [{ market_id: '201', balance: 50 }] },
    });

    it.each([
      [
        'order-service xatosi',
        () => throwError(() => new Error('boom')),
        goodBalances,
      ],
      [
        'order-service garbage (share null)',
        () => ({ data: { in_branch: true, share: null } }),
        goodBalances,
      ],
      [
        'order-service garbage (in_branch yo`q)',
        () => ({ data: { share: 5 } }),
        goodBalances,
      ],
      [
        'market_balances xatosi',
        goodShare,
        () => throwError(() => new Error('finance down')),
      ],
    ])(
      'GET cashbox/user/:marketId (menejer): %s → 503',
      async (_name, share, balances) => {
        const env = viewEnv(share as Handler, balances as Handler);
        await expect(
          env.controller.findCashboxByUser(
            '201',
            { cashbox_type: 'markets' } as FindCashboxByUserQueryDto,
            manager15,
          ),
        ).rejects.toMatchObject(unavailable);
      },
    );
  });

  it('buildManagerMarketView: aloqasiz market — null (keyin avvalgi 403 tekshiruvi)', async () => {
    const env = setup();
    route(env.orderClient, {
      'order.settlement.branch_market_share': shareReply(false, 0),
    });
    await expect(
      (env.controller as any).buildManagerMarketView(manager15.user, '999'),
    ).resolves.toBeNull();
  });
});

describe('C3 / M7 / RBAC-07 — menejer faqat O`Z filiali kuryeridan naqd oladi', () => {
  /**
   * Eski branch-service resolver'i HQ (ajdod) ni ham "ruxsat" deb qaytaradi —
   * gateway'ning qat'iy tekshiruvi baribir to'xtatishi shart.
   */
  function managerEnv(
    over: { findByBranch?: Handler; resolvedBranch?: string | null } = {},
  ) {
    const env = setup();
    route(env.identityClient, {
      'identity.user.find_by_id': (p) => ({ data: courierUser(String(p.id)) }),
    });
    route(env.branchClient, {
      'branch.cashbox.resolve_for_manager': () => ({
        data: { branch_id: over.resolvedBranch ?? null },
      }),
      'branch.user.find_by_user': () => ({ data: { branch_id: '15' } }),
      'branch.user.find_by_branch':
        over.findByBranch ??
        (() => ({
          data: [
            { user_id: '208', branch_id: '15', role: 'MANAGER' },
            { user_id: '209', branch_id: '15', role: 'COURIER' },
          ],
        })),
    });
    route(env.financeClient, {
      'finance.cashbox.payment_courier': () => ({ statusCode: 201 }),
    });
    return env;
  }

  const dto = (courierId: string) =>
    ({
      courier_id: courierId,
      amount: 250_000,
      payment_method: 'cash',
    }) as any;

  it('HQ kuryeri (179) — resolver ajdod HQ ni qaytarsa ham → 403, pul ko`chmaydi', async () => {
    const env = managerEnv({ resolvedBranch: '1' });

    await expect(
      env.controller.paymentFromCourier(manager15, dto('179')),
    ).rejects.toMatchObject({
      status: 403,
      message: 'Bu kuryer sizning filialingizga tegishli emas',
    });
    expect(cmdsOf(env.financeClient)).not.toContain(
      'finance.cashbox.payment_courier',
    );
    expect(payloadOf(env.branchClient, 'branch.user.find_by_branch')).toEqual(
      expect.objectContaining({
        branch_id: '15',
        requester: expect.objectContaining({ id: '208' }),
      }),
    );
  });

  it('o`z filiali kuryeri (209) → qabul qilinadi, qabul qiluvchi — filial 15', async () => {
    const env = managerEnv({ resolvedBranch: '15' });

    await env.controller.paymentFromCourier(manager15, dto('209'), 'idem-9');

    expect(
      payloadOf(env.financeClient, 'finance.cashbox.payment_courier'),
    ).toEqual(
      expect.objectContaining({
        courier_id: '209',
        receiver_user_id: '15',
        receiver_cashbox_type: 'branch',
        dedup_epoch: 'idem-9',
      }),
    );
  });

  it('63HO6cBU (ilgari M4): menejerning «Marketga o`tkazma»si → 400, finance chaqirilmaydi', async () => {
    const env = managerEnv({ resolvedBranch: '15' });

    await expect(
      env.controller.paymentFromCourier(
        manager15,
        {
          courier_id: '209',
          amount: 300_000,
          payment_method: 'click_to_market',
          market_id: '201',
        } as any,
        'idem-ctm',
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(cmdsOf(env.financeClient)).not.toContain(
      'finance.cashbox.payment_courier',
    );
  });

  it('o`chirilgan (isDeleted) qator hisobga olinmaydi → 403', async () => {
    const env = managerEnv({
      resolvedBranch: '15',
      findByBranch: () => ({
        data: [{ user_id: '209', branch_id: '15', isDeleted: true }],
      }),
    });

    await expect(
      env.controller.paymentFromCourier(manager15, dto('209')),
    ).rejects.toMatchObject({ status: 403 });
    expect(cmdsOf(env.financeClient)).not.toContain(
      'finance.cashbox.payment_courier',
    );
  });

  it('filial xizmati javob bermasa (timeout) → 503, pul ko`chmaydi', async () => {
    const env = managerEnv({
      resolvedBranch: '15',
      findByBranch: () => throwError(() => new TimeoutError()),
    });

    await expect(
      env.controller.paymentFromCourier(manager15, dto('209')),
    ).rejects.toMatchObject({
      status: 503,
      message: "Tekshiruv xizmati javob bermadi, keyinroq urinib ko'ring",
    });
    expect(cmdsOf(env.financeClient)).not.toContain(
      'finance.cashbox.payment_courier',
    );
  });

  it('filial xizmati 403 qaytarsa → 403 (kuryer bu filialda emas)', async () => {
    const env = managerEnv({
      resolvedBranch: '15',
      findByBranch: () =>
        throwError(() => ({ statusCode: 403, message: 'ruxsat yo`q' })),
    });

    await expect(
      env.controller.paymentFromCourier(manager15, dto('209')),
    ).rejects.toMatchObject({
      status: 403,
      message: 'Bu kuryer sizning filialingizga tegishli emas',
    });
  });

  it('resolver ajdod (HQ) ni qaytarsa ham GET cashbox/user/<HQ kuryeri> → 403, kassa ko`rsatilmaydi', async () => {
    const env = setup();
    route(env.identityClient, {
      'identity.user.find_by_id': (p) => ({ data: courierUser(String(p.id)) }),
    });
    route(env.branchClient, {
      // Eski resolver: HQ kuryeri 179 → uning filiali HQ (menejerning ajdodi).
      'branch.cashbox.resolve_for_manager': () => ({
        data: { branch_id: '1' },
      }),
      // Menejer boshqa foydalanuvchining qatorini o'qiy olmaydi (branch-service).
      'branch.user.find_by_user': () =>
        throwError(() => ({ statusCode: 403, message: 'ruxsat yo`q' })),
      'branch.user.find_by_branch': () => ({
        data: [{ user_id: '209', branch_id: '15', role: 'COURIER' }],
      }),
    });
    route(env.financeClient, {});

    await expect(
      env.controller.findCashboxByUser(
        '179',
        { cashbox_type: 'couriers', with_history: true } as any,
        manager15,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      env.controller.cashboxByUserId('179', {} as any, manager15),
    ).rejects.toMatchObject({ status: 403 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });

  it('gateway endi ota filialga (ajdodga) o`zi kirish bermaydi: GET cashbox/user/<HQ id> → 403', async () => {
    const env = setup();
    route(env.branchClient, {
      // branch-service (A6) endi ajdodni qaytarmaydi.
      'branch.cashbox.resolve_for_manager': () => ({ data: null }),
      'branch.user.find_by_user': () => ({ data: null }),
      'branch.user.find_by_branch': () => ({ data: [] }),
    });
    route(env.identityClient, {
      'identity.user.find_by_id': (p) => ({
        data: { id: String(p.id), role: 'superadmin' },
      }),
    });
    route(env.financeClient, {});
    // 63HO6cBU (PR-C) — market ko'rinishi tekshiruvi: bu id filial marketi emas.
    route(env.orderClient, {
      'order.settlement.branch_market_share': () => ({
        data: { in_branch: false, share: 0 },
      }),
    });

    await expect(
      env.controller.findCashboxByUser(
        '1',
        { with_history: true } as any,
        manager15,
      ),
    ).rejects.toMatchObject({ status: 403 });
    // Ilgari gateway `branch.find_by_id` bilan ota filialni o'zi ochardi.
    expect(cmdsOf(env.branchClient)).not.toContain('branch.find_by_id');
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });
});

describe('BE-PAY-14 — menejerning kuryer sahifasi kuryer kassasini ko`rsatadi', () => {
  it('cashbox_type=couriers + filialdagi kuryer → FOR_COURIER (filial kassasi EMAS) + user', async () => {
    const env = setup();
    route(env.branchClient, {
      // Resolver filialdagi kuryer uchun filial id sini qaytaradi.
      'branch.cashbox.resolve_for_manager': () => ({
        data: { branch_id: '15' },
      }),
    });
    route(env.identityClient, {
      'identity.user.find_by_id': (p) => ({ data: courierUser(String(p.id)) }),
    });
    route(env.financeClient, {
      'finance.cashbox.find_by_user': (p) => ({
        data: {
          cashbox: {
            id: `cb-${p.user_id}`,
            user_id: String(p.user_id),
            cashbox_type: p.cashbox_type,
            balance: 250_000,
          },
          history: [],
        },
      }),
    });

    const response: any = await env.controller.findCashboxByUser(
      '209',
      {
        cashbox_type: 'couriers',
        with_history: true,
        page: 1,
        limit: 100,
      } as any,
      manager15,
    );

    expect(
      payloadOf(env.financeClient, 'finance.cashbox.find_by_user'),
    ).toEqual(
      expect.objectContaining({ user_id: '209', cashbox_type: 'couriers' }),
    );
    expect(response.data.cashbox.cashbox_type).toBe('couriers');
    expect(response.data.user).toEqual(
      expect.objectContaining({ id: '209', name: 'Ali Valiyev' }),
    );
  });

  it('turi berilmasa (menejerning o`z id si) — avvalgidek filial kassasi', async () => {
    const env = setup();
    route(env.branchClient, {
      'branch.cashbox.resolve_for_manager': () => ({
        data: { branch_id: '15' },
      }),
    });
    route(env.financeClient, {
      'finance.cashbox.find_by_user': () => ({
        data: { cashbox: { id: 'b15', cashbox_type: 'branch' }, history: [] },
      }),
    });

    await env.controller.findCashboxByUser(
      '208',
      { with_history: true } as any,
      manager15,
    );

    expect(
      payloadOf(env.financeClient, 'finance.cashbox.find_by_user'),
    ).toEqual(
      expect.objectContaining({ user_id: '15', cashbox_type: 'branch' }),
    );
  });

  /**
   * 2026-11-04: menejerning o'z kassasi (with_history berilmagan → bare
   * kassa) javobiga ilgari `meta.couriers` qo'shilardi — identity'dan
   * KO'LAMSIZ kuryerlar, `created_by` bo'yicha filtr: boshqa filialga
   * o'tkazilgan kuryerning to'liq qatori (telefon, maosh) chiqardi. Olib
   * tashlandi — frontend uni o'qimaydi.
   */
  it('⭐ menejerning o`z kassasi — `meta.couriers` yo`q, identity.user.find_all chaqirilmaydi', async () => {
    const env = setup();
    route(env.branchClient, {
      'branch.cashbox.resolve_for_manager': () => ({
        data: { branch_id: '15' },
      }),
    });
    route(env.identityClient, {
      // Boshqa filialga o'tkazilgan, lekin shu menejer yaratgan kuryer.
      'identity.user.find_all': () => ({
        data: {
          items: [
            { ...courierUser('263'), created_by: '208', salary: 3_000_000 },
          ],
        },
      }),
    });
    route(env.financeClient, {
      'finance.cashbox.find_by_user': () => ({
        data: { id: 'b15', cashbox_type: 'branch', balance: 0 },
      }),
      'finance.history.find_all': () => ({ data: { items: [] } }),
    });

    const response: any = await env.controller.findCashboxByUser(
      '208',
      {},
      manager15,
    );

    expect(cmdsOf(env.identityClient)).not.toContain('identity.user.find_all');
    expect(response.meta?.couriers).toBeUndefined();
    expect(JSON.stringify(response)).not.toContain('263');
    expect(response.data.cashboxHistory).toEqual([]);
  });
});

describe('C2 / FE-PAY-04 — kassa sahifasi sana filtri', () => {
  async function validateQuery(plain: Record<string, unknown>) {
    const instance = plainToInstance(FindCashboxByUserQueryDto, plain);
    return validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
  }

  it('DTO fromDate/toDate ni qabul qiladi (forbidNonWhitelisted → 400 EMAS)', async () => {
    const errors = await validateQuery({
      cashbox_type: 'markets',
      with_history: 'true',
      page: '1',
      limit: '100',
      fromDate: '2026-10-01',
      toDate: '2026-10-01',
    });

    expect(errors).toEqual([]);
  });

  it('noma`lum parametr avvalgidek rad etiladi', async () => {
    const errors = await validateQuery({ fromDate: '2026-10-01', foo: '1' });

    expect(errors.map((error) => error.property)).toEqual(['foo']);
  });

  it('fromDate/toDate finance.cashbox.find_by_user ga uzatiladi', async () => {
    const env = setup();
    route(env.branchClient, {
      'branch.find_by_id': () => throwError(() => new Error('branch emas')),
    });
    route(env.identityClient, {
      'identity.user.find_by_id': () => ({
        data: { id: '201', role: 'market' },
      }),
    });
    route(env.financeClient, {
      'finance.cashbox.find_by_user': () => ({
        data: { cashbox: { id: 'mk', cashbox_type: 'markets' }, history: [] },
      }),
    });

    await env.controller.findCashboxByUser(
      '201',
      {
        cashbox_type: 'markets',
        with_history: true,
        fromDate: '2026-10-01',
        toDate: '2026-10-02',
      } as any,
      superadmin,
    );

    expect(
      payloadOf(env.financeClient, 'finance.cashbox.find_by_user'),
    ).toEqual(
      expect.objectContaining({
        user_id: '201',
        cashbox_type: 'markets',
        fromDate: '2026-10-01',
        toDate: '2026-10-02',
      }),
    );
  });

  it('kassalar ro`yxati yo`lida tarix ham sana bilan so`raladi (from_date/to_date)', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.cashbox.find_by_user': () => ({ data: [{ id: 'c7' }] }),
      'finance.history.find_all': () => ({ data: { items: [] } }),
    });
    const courier = { user: { sub: '7', roles: ['courier'] } } as any;

    await env.controller.findCashboxByUser(
      '7',
      {
        with_history: true,
        fromDate: '2026-10-01',
        toDate: '2026-10-01',
      } as any,
      courier,
    );

    expect(payloadOf(env.financeClient, 'finance.history.find_all')).toEqual(
      expect.objectContaining({
        cashbox_id: 'c7',
        from_date: '2026-10-01',
        to_date: '2026-10-01',
      }),
    );
  });
});

describe('M16 — SA "Berilishi kerak" kartasi', () => {
  function allInfoEnv(financeData: Record<string, unknown>) {
    const env = setup();
    route(env.financeClient, {
      'finance.cashbox.all_info': () => ({
        statusCode: 200,
        data: { ...financeData },
      }),
    });
    route(env.branchClient, {
      'branch.find_all': () => ({ data: { items: [] } }),
    });
    return env;
  }

  // 2026-12-15 (Dilshod: «minus bo'lsa ham ayrilishi kerak»): karta — barcha
  // market kassalarining IMZOLI yig'indisi; manfiy kassa (avans / qarzdor
  // market) ham ayriladi. Musbat yig'indi `marketPayableTotal` da qoladi.
  it('imzoli market kassalari yig`indisi (marketCashboxTotal), musbat yig`indi emas', async () => {
    const env = allInfoEnv({
      mainCashboxTotal: 5_000_000,
      marketCashboxTotal: 800_000,
      marketPayableTotal: 1_000_000,
    });

    const res: any = await env.controller.allCashboxesInfo(
      {} as any,
      superadmin,
    );

    expect(res.data.berilishi_kerak).toBe(800_000);
    // Ikkala yig'indi ham o'zgarishsiz uzatiladi.
    expect(res.data.marketCashboxTotal).toBe(800_000);
    expect(res.data.marketPayableTotal).toBe(1_000_000);
  });

  it('500 000 000 avans (bo`sh marketga to`lov) kartadan to`liq ayriladi', async () => {
    // Musbat kassalar 1 218 682 000, bo'sh marketga to'lov −500 000 000 va
    // boshqa manfiylar −29 423 000 → imzoli 689 259 000 (prod 12-15).
    const env = allInfoEnv({
      mainCashboxTotal: 78_725_000,
      marketCashboxTotal: 689_259_000,
      marketPayableTotal: 1_218_682_000,
    });

    const res: any = await env.controller.allCashboxesInfo(
      {} as any,
      superadmin,
    );

    expect(res.data.berilishi_kerak).toBe(689_259_000);
  });

  it('jami manfiy bo`lsa — manfiy son (ko`rsatiladi, 0 ga qisilmaydi)', async () => {
    const env = allInfoEnv({
      mainCashboxTotal: 0,
      marketCashboxTotal: -150_000,
      marketPayableTotal: 50_000,
    });

    const res: any = await env.controller.allCashboxesInfo(
      {} as any,
      superadmin,
    );

    expect(res.data.berilishi_kerak).toBe(-150_000);
  });

  it('finance maydonsiz javobi — 0', async () => {
    const env = allInfoEnv({ mainCashboxTotal: 0 });

    const res: any = await env.controller.allCashboxesInfo(
      {} as any,
      superadmin,
    );

    expect(res.data.berilishi_kerak).toBe(0);
  });
});

describe('CODE-08 — registrator kassa tarixi faqat o`z filiali', () => {
  const registrator = {
    user: { sub: '269', roles: ['registrator'], branch_id: '1' },
  } as any;

  it('GET /finance/history: MAIN/boshqa kassa so`ralsa ham — o`z filiali kassasi', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.history.find_all': () => ({ data: { items: [] } }),
    });

    await env.controller.findHistory(
      { cashbox_type: 'main', user_id: '0' } as any,
      registrator,
    );

    expect(payloadOf(env.financeClient, 'finance.history.find_all')).toEqual(
      expect.objectContaining({ user_id: '1', cashbox_type: 'branch' }),
    );
  });

  it('filiali aniqlanmasa → 403', async () => {
    const env = setup();
    route(env.branchClient, {
      'branch.user.find_by_user': () => ({ data: null }),
    });

    await expect(
      env.controller.findHistory(
        {} as any,
        {
          user: { sub: '269', roles: ['registrator'] },
        } as any,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(env.financeClient.send).not.toHaveBeenCalled();
  });

  it('GET /finance/history/:id: o`z filiali — ok; MAIN yozuvi — 403', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.history.find_by_id': (p) => ({
        data:
          p.id === '10'
            ? { id: '10', cashbox: { user_id: '1', cashbox_type: 'branch' } }
            : { id: '11', cashbox: { user_id: '0', cashbox_type: 'main' } },
      }),
    });

    await expect(
      env.controller.findHistoryById('10', registrator),
    ).resolves.toEqual(
      expect.objectContaining({ data: expect.objectContaining({ id: '10' }) }),
    );
    await expect(
      env.controller.findHistoryById('11', registrator),
    ).rejects.toMatchObject({
      status: 403,
      message: "Siz faqat o'z filialingiz kassa tarixini ko'ra olasiz",
    });
  });

  it('kutilmagan rol → 403 (yopiq)', async () => {
    const env = setup();
    route(env.financeClient, {
      'finance.history.find_by_id': () => ({
        data: { id: '12', cashbox: { user_id: '0', cashbox_type: 'main' } },
      }),
    });

    await expect(
      env.controller.findHistoryById('12', {
        user: { sub: '5', roles: ['investor'] },
      } as any),
    ).rejects.toMatchObject({
      status: 403,
      message: "Siz bu kassa tarixini ko'ra olmaysiz",
    });
  });
});
