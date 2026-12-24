import { FinanceServiceService } from './finance-service.service';

const rmqSendMock = jest.fn();

// T6 — tuzatish ko'rinishi o'z spec'larida; bu yerda qatorlar o'zgarishsiz.
jest.mock('./payment-correction/payment-correction.rules', () => ({
  attachCorrectionViews: jest.fn((_manager: unknown, rows: unknown) =>
    Promise.resolve(rows),
  ),
  evaluateCorrectable: jest.fn(),
  readWindowSetting: jest.fn(),
}));
jest.mock('@app/common', () => ({
  // vf4513Zn — tarixdagi foydalanuvchi proyeksiyasi (sof funksiya) haqiqiy.
  ...jest.requireActual('@app/common/security/user-summary'),
  ...jest.requireActual('@app/common/time/tashkent-time'),
  // xhiXv3w3 — ish kuni helperlari (servis barrel'dan oladi).
  ...jest.requireActual('@app/common/time/business-day'),
  ...jest.requireActual('@app/common/activity-log/describe-uz'),
  Cashbox_type: {
    MAIN: 'main',
    FOR_COURIER: 'couriers',
    FOR_MARKET: 'markets',
    BRANCH: 'branch',
  },
  Operation_type: { INCOME: 'income', EXPENSE: 'expense' },
  Source_type: {
    COURIER_PAYMENT: 'courier_payment',
    BRANCH_TO_MAIN: 'branch_to_main',
    MARKET_PAYMENT: 'market_payment',
    MANUAL_EXPENSE: 'manual_expense',
    MANUAL_INCOME: 'manual_income',
    SELL: 'sell',
  },
  FinancialSource_type: { SELL_PROFIT: 'sell_profit' },
  PaymentMethod: { CASH: 'cash', CARD: 'card' },
  Commission_type: { PERCENT: 'percent', FIXED: 'fixed' },
  ActivityAction: {
    CREATED: 'created',
    DELETED: 'deleted',
    UPDATED: 'updated',
    PAYMENT: 'payment',
    STATUS_CHANGE: 'status_change',
  },
  ActivityLogService: class {},
  captureException: jest.fn(),
  rmqSend: (...args: unknown[]) => rmqSendMock(...args),
}));

jest.mock('./entities/cashbox.entity', () => ({ Cashbox: class Cashbox {} }));
jest.mock('./entities/cashbox-history.entity', () => ({
  CashboxHistory: class CashboxHistory {},
}));
jest.mock('./entities/shift.entity', () => ({
  Shift: class Shift {},
  ShiftStatus: { OPEN: 'open', CLOSED: 'closed' },
}));
jest.mock('./entities/user-salary.entity', () => ({
  UserSalary: class UserSalary {},
}));
jest.mock('./entities/operator-earning.entity', () => ({
  OperatorEarning: class OperatorEarning {},
}));
jest.mock('./entities/operator-payment.entity', () => ({
  OperatorPayment: class OperatorPayment {},
}));
jest.mock('./entities/financial-balance-history.entity', () => ({
  FinancialBalanceHistory: class FinancialBalanceHistory {},
}));
// 3PE0B03q — nomli kartalar (servis importi; entity BaseEntity'ga bog'liq).
jest.mock('./entities/cashbox-card.entity', () => ({
  CashboxCard: class CashboxCard {},
}));
jest.mock('./entities/cashbox-card-movement.entity', () => ({
  CashboxCardMovement: class CashboxCardMovement {},
  CardMovementType: {
    CARD_TO_CARD: 'card_to_card',
    CARD_TO_CASH: 'card_to_cash',
    CASH_TO_CARD: 'cash_to_card',
  },
}));
// Elchi Pochta №1 — xarajat kategoriyalari (servis importi; entity BaseEntity'ga bog'liq).
jest.mock('./entities/cashbox-expense-category.entity', () => ({
  CashboxExpenseCategory: class CashboxExpenseCategory {},
}));

/**
 * (2026-12-24) Bosh sahifa birinchi ochilganda «Kassa balansi» «Ma'lumotni
 * yuklab bo'lmadi» edi: `financialBalance` 6 ta mustaqil o'qishni KETMA-KET
 * kutardi (main → market SUM → order RPC → integration RPC → kuryer/filial
 * SUM), bir vaqtda ~20 ta analitika so'rovi yuklamasida yig'indi analytics'ning
 * 2,5 s «finance» chegarasidan oshardi. Endi ular bitta parallel bosqichda;
 * faqat `findBranchCashExceedingPayable` settlement natijasini kutadi.
 */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const SETTLEMENT = {
  data: {
    chain_receivable: 900,
    branch_receivable: 600,
    hq_receivable: 300,
    provider_held: 0,
    branches: [{ branch_id: '2', amount: 600 }],
  },
};

const make = () => {
  const started: string[] = [];
  const main = deferred<{ id: string; balance: number }>();
  const sums: Record<string, Deferred<number>> = {
    markets: deferred<number>(),
    couriers: deferred<number>(),
    branch: deferred<number>(),
  };
  const settlement = deferred<typeof SETTLEMENT>();
  const integration = deferred<{ data: { outstanding_amount: number } }>();
  const exceeding = jest.fn(() => {
    started.push('exceeding');
    return Promise.resolve([]);
  });

  rmqSendMock
    .mockReset()
    .mockImplementation((_client: unknown, pattern: { cmd: string }) => {
      started.push(pattern.cmd);
      if (pattern.cmd === 'order.settlement.financial_balance_summary') {
        return settlement.promise;
      }
      if (pattern.cmd === 'integration.receivable.outstanding_total') {
        return integration.promise;
      }
      return Promise.reject(new Error(`kutilmagan ${pattern.cmd}`));
    });

  const svc = Object.create(FinanceServiceService.prototype) as Record<
    string,
    unknown
  >;
  Object.assign(svc, {
    orderClient: {},
    integrationClient: {},
    ensureMainCashbox: jest.fn(() => {
      started.push('main');
      return main.promise;
    }),
    sumCashboxBalanceByType: jest.fn((type: string) => {
      started.push(`sum:${type}`);
      return sums[type].promise;
    }),
    listNonZeroCashboxesWithOwners: jest.fn((type: string) => {
      started.push(`list:${type}`);
      return Promise.resolve({ items: [], nonZeroCount: 0, truncated: false });
    }),
    findBranchCashExceedingPayable: exceeding,
  });
  const run = (options?: { include_party_lists?: boolean }) =>
    (
      svc as unknown as {
        financialBalance: (o?: unknown) => Promise<{ data: any }>;
      }
    ).financialBalance(options);

  const resolveAll = () => {
    main.resolve({ id: 'm', balance: 1_000 });
    sums.markets.resolve(400);
    sums.couriers.resolve(250);
    sums.branch.resolve(150);
    settlement.resolve(SETTLEMENT);
    integration.resolve({ data: { outstanding_amount: 0 } });
  };
  return { run, started, resolveAll, exceeding };
};

describe('financialBalance — mustaqil o`qishlar parallel', () => {
  it('⭐ hech biri tugamasdan oldin 6 ta o`qish ham boshlanadi (ilgari faqat main)', async () => {
    const { run, started, resolveAll, exceeding } = make();
    const pending = run();
    await flush();

    expect(started).toEqual(
      expect.arrayContaining([
        'main',
        'sum:markets',
        'order.settlement.financial_balance_summary',
        'integration.receivable.outstanding_total',
        'sum:couriers',
        'sum:branch',
      ]),
    );
    // Settlement'ga bog'liq yagona qadam hali boshlanmagan.
    expect(exceeding).not.toHaveBeenCalled();

    resolveAll();
    const res = await pending;
    expect(exceeding).toHaveBeenCalledWith(SETTLEMENT.data.branches);
    // Formula o'zgarmagan: main 1000 + zanjir 900 − marketga 400.
    expect(res.data.currentSituation).toBe(1_500);
    expect(res.data.couriers.couriersTotalBalanse).toBe(250);
    expect(res.data.branches.branchCashboxTotal).toBe(150);
    expect(res.data.branches.items).toEqual(SETTLEMENT.data.branches);
    expect(res.data.couriers.allCourierCashboxes).toEqual([]);
    expect(started).not.toContain('list:couriers');
  });

  it('include_party_lists — ro`yxatlar ham shu bosqichda', async () => {
    const { run, started, resolveAll } = make();
    const pending = run({ include_party_lists: true });
    await flush();
    expect(started).toEqual(
      expect.arrayContaining(['list:couriers', 'list:markets']),
    );
    resolveAll();
    const res = await pending;
    expect(res.data.markets.allMarketCashboxes).toEqual([]);
  });

  it('integration xatosi parallel bosqichni to`xtatmaydi — kargo qarzi 0', async () => {
    const second = make();
    rmqSendMock.mockImplementation(
      (_client: unknown, pattern: { cmd: string }) =>
        pattern.cmd === 'integration.receivable.outstanding_total'
          ? Promise.reject(new Error('integration yo`q'))
          : Promise.resolve(SETTLEMENT),
    );
    const pending = second.run();
    await flush();
    second.resolveAll();
    const res = await pending;
    expect(res.data.chain.providerReceivable).toBe(0);
  });
});
