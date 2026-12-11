import { RpcException } from '@nestjs/microservices';
import { Between, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';
import { FinanceServiceService } from './finance-service.service';

const captureExceptionMock = jest.fn();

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
  // Haqiqiy Toshkent kun helperlari (SqVMuhKo) — servis ularni barrel'dan
  // oladi, sana filtri chegaralari haqiqiy kod bilan hisoblanishi kerak.
  ...jest.requireActual('@app/common/time/tashkent-time'),
  // xhiXv3w3 — ish kuni helperlari (servis barrel'dan oladi).
  ...jest.requireActual('@app/common/time/business-day'),
  // 2WRzdWpZ — jurnal gaplari quruvchisi (sof funksiyalar).
  ...jest.requireActual('@app/common/activity-log/describe-uz'),
  Cashbox_type: {
    MAIN: 'main',
    FOR_COURIER: 'for_courier',
    FOR_MARKET: 'for_market',
    BRANCH: 'branch',
  },
  Operation_type: { INCOME: 'income', EXPENSE: 'expense' },
  Source_type: {
    BRANCH_TO_MAIN: 'branch_to_main',
    SELL: 'sell',
    COURIER_PAYMENT: 'courier_payment',
    MARKET_PAYMENT: 'market_payment',
    EXTRA_COST: 'extra_cost',
    MANUAL_INCOME: 'manual_income',
    MANUAL_EXPENSE: 'manual_expense',
    SALARY: 'salary',
  },
  FinancialSource_type: {
    SELL_PROFIT: 'sell_profit',
    MANUAL_INCOME: 'manual_income',
    MANUAL_EXPENSE: 'manual_expense',
    SALARY: 'salary',
    CORRECTION: 'correction',
    BILLS: 'bills',
  },
  PaymentMethod: {
    CASH: 'cash',
    CARD: 'card',
    CLICK_TO_MARKET: 'click_to_market',
  },
  Commission_type: { PERCENT: 'percent', FIXED: 'fixed' },
  ActivityAction: {
    CREATED: 'created',
    DELETED: 'deleted',
    UPDATED: 'updated',
    PAYMENT: 'payment',
    STATUS_CHANGE: 'status_change',
  },
  ActivityLogService: class {},
  captureException: (...args: any[]) => captureExceptionMock(...args),
  rmqSend: (...args: any[]) => rmqSendMock(...args),
}));

// Shape stub for entity classes — Jest doesn't need real metadata when we
// only assert on save() inputs, not TypeORM behaviour itself.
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

interface MockManager {
  findOne: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
}

interface MockQueryRunner {
  manager: MockManager;
  connect: jest.Mock;
  startTransaction: jest.Mock;
  commitTransaction: jest.Mock;
  rollbackTransaction: jest.Mock;
  release: jest.Mock;
  query: jest.Mock;
}

function makeQueryRunner(manager: MockManager): MockQueryRunner {
  return {
    manager,
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue(undefined),
  };
}

function makeManager(overrides: Partial<MockManager> = {}): MockManager {
  return {
    findOne: jest.fn(),
    save: jest.fn((entity: any) => Promise.resolve({ id: '99', ...entity })),
    create: jest.fn((_entity: any, dto: any) => dto),
    ...overrides,
  };
}

function makeService(manager: MockManager) {
  const queryRunner = makeQueryRunner(manager);
  const dataSource: any = {
    createQueryRunner: jest.fn().mockReturnValue(queryRunner),
  };

  const cashboxRepo: any = { findOne: jest.fn(), save: jest.fn() };
  const historyRepo: any = {
    find: jest.fn(),
    findAndCount: jest.fn(),
    // GaBIPi3Z (2-band): GET /finance/history tab sonlari.
    count: jest.fn().mockResolvedValue(0),
    createQueryBuilder: jest.fn(),
  };
  const shiftRepo: any = { findOne: jest.fn(), save: jest.fn() };
  const salaryRepo: any = {};
  const earningRepo: any = {
    findOne: jest.fn(),
    save: jest.fn((entity: any) => Promise.resolve({ id: 'e1', ...entity })),
    create: jest.fn((dto: any) => dto),
    createQueryBuilder: jest.fn(),
    findAndCount: jest.fn(),
  };
  const paymentRepo: any = {
    findOne: jest.fn(),
    save: jest.fn((entity: any) => Promise.resolve({ id: 'p1', ...entity })),
    create: jest.fn((dto: any) => dto),
    createQueryBuilder: jest.fn(),
    findAndCount: jest.fn(),
    softDelete: jest.fn().mockResolvedValue(undefined),
  };
  const financialHistoryRepo: any = {
    findOne: jest.fn(),
    findAndCount: jest.fn(),
  };
  const activityLog: any = {
    log: jest.fn().mockResolvedValue(undefined),
    logChange: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({
      items: [],
      meta: { page: 1, limit: 50, total: 0, totalPages: 1 },
    }),
    findByEntity: jest.fn().mockResolvedValue([]),
    findByUser: jest.fn().mockResolvedValue([]),
  };
  const orderClient: any = {};
  const identityClient: any = {};
  const outbox: any = { enqueue: jest.fn().mockResolvedValue(undefined) };

  const integrationClient: any = {
    send: jest.fn(() => ({ subscribe: jest.fn() })),
  };
  const service = new FinanceServiceService(
    cashboxRepo,
    historyRepo,
    shiftRepo,
    salaryRepo,
    earningRepo,
    paymentRepo,
    financialHistoryRepo,
    dataSource,
    activityLog,
    orderClient,
    // INTEGRATION klienti (audit M5) — kargo qarzi holat formulasiga kiradi.
    integrationClient,
    identityClient,
    outbox,
  );

  return {
    service,
    queryRunner,
    dataSource,
    cashboxRepo,
    historyRepo,
    earningRepo,
    paymentRepo,
    financialHistoryRepo,
    activityLog,
    outbox,
  };
}

describe('FinanceServiceService.findCashboxByUser', () => {
  it('filters typed cashbox history by the requested source type', async () => {
    const manager = makeManager();
    const { service, cashboxRepo, historyRepo } = makeService(manager);
    const cashbox = {
      id: '16',
      user_id: '24',
      cashbox_type: 'markets',
      balance: 30290000,
    };
    const marketPayment = {
      id: '50',
      cashbox_id: '16',
      source_type: 'market_payment',
      amount: 1000000,
    };

    cashboxRepo.findOne.mockResolvedValue(cashbox);
    historyRepo.findAndCount.mockResolvedValue([[marketPayment], 1]);

    const response = await service.findCashboxByUser({
      user_id: '24',
      cashbox_type: 'markets' as any,
      history_source_type: 'market_payment' as any,
      with_history: true,
      page: 1,
      limit: 20,
    });

    expect(historyRepo.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          cashbox_id: '16',
          isDeleted: false,
          source_type: 'market_payment',
        },
      }),
    );
    expect(response.data.history).toEqual([marketPayment]);
    expect(response.data.pagination.total).toBe(1);
  });
});

describe('FinanceServiceService.myCashbox', () => {
  // vf4513Zn — getCashboxByUserId tarixi enrichHistoryWithUsers dan o'tadi
  // (identity bu yerda topmaydi — null).
  const withUsers = (row: Record<string, unknown>) => ({
    ...row,
    createdByUser: null,
    created_by_user: null,
    sourceUser: null,
    source_user: null,
  });

  it('shows all market cashbox history by default', async () => {
    const manager = makeManager();
    const { service, cashboxRepo, historyRepo } = makeService(manager);
    const cashbox = {
      id: '16',
      user_id: '24',
      cashbox_type: 'markets',
      balance: 4950000,
    };
    const hqMarketPayment = {
      id: '90',
      cashbox_id: '16',
      source_type: 'market_payment',
      amount: 1950000,
    };

    cashboxRepo.findOne.mockResolvedValue(cashbox);
    historyRepo.find.mockResolvedValue([hqMarketPayment]);

    const response = await service.myCashbox({
      user_id: '24',
      roles: ['market'],
    });

    expect(historyRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          cashbox_id: '16',
          isDeleted: false,
        },
      }),
    );
    // vf4513Zn — tarix qatorlariga xodim/kontragent maydonlari qo'shiladi.
    expect(response.data.cashboxHistory).toEqual([withUsers(hqMarketPayment)]);
  });

  it('shows all branch cashbox history by default for manager users', async () => {
    const manager = makeManager();
    const { service, cashboxRepo, historyRepo } = makeService(manager);
    const cashbox = {
      id: '20',
      user_id: '7',
      cashbox_type: 'branch',
      balance: 1000000,
    };
    const branchPayment = {
      id: '91',
      cashbox_id: '20',
      source_type: 'branch_to_main',
      amount: 1000000,
    };

    cashboxRepo.findOne.mockResolvedValue(cashbox);
    historyRepo.find.mockResolvedValue([branchPayment]);

    const response = await service.myCashbox({
      user_id: '55',
      branch_id: '7',
      roles: ['manager'],
    });

    expect(historyRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          cashbox_id: '20',
          isDeleted: false,
        },
      }),
    );
    // vf4513Zn — tarix qatorlariga xodim/kontragent maydonlari qo'shiladi;
    // 63HO6cBU — filial kassasi qatori `branch_leg: true` (proyeksiya uchun).
    expect(response.data.cashboxHistory).toEqual([
      { ...withUsers(branchPayment), branch_leg: true },
    ]);
  });

  it('shows all courier cashbox history by default', async () => {
    const manager = makeManager();
    const { service, cashboxRepo, historyRepo } = makeService(manager);
    const cashbox = {
      id: '21',
      user_id: '8',
      cashbox_type: 'for_courier',
      balance: 500000,
    };
    const courierPayment = {
      id: '92',
      cashbox_id: '21',
      source_type: 'courier_payment',
      amount: 500000,
    };

    cashboxRepo.findOne.mockResolvedValue(cashbox);
    historyRepo.find.mockResolvedValue([courierPayment]);

    const response = await service.myCashbox({
      user_id: '8',
      roles: ['courier'],
    });

    expect(historyRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          cashbox_id: '21',
          isDeleted: false,
        },
      }),
    );
    // vf4513Zn — tarix qatorlariga xodim/kontragent maydonlari qo'shiladi.
    // 63HO6cBU (Y-3): manbasi kuryer bo'lmagan qator — `branch_leg` yo'q.
    expect(response.data.cashboxHistory).toEqual([withUsers(courierPayment)]);
  });

  it('filters cashbox history by sourceTypes when requested', async () => {
    const manager = makeManager();
    const { service, cashboxRepo, historyRepo } = makeService(manager);
    const cashbox = {
      id: '21',
      user_id: '8',
      cashbox_type: 'for_courier',
      balance: 500000,
    };
    const courierPayment = {
      id: '92',
      cashbox_id: '21',
      source_type: 'courier_payment',
      amount: 500000,
    };

    cashboxRepo.findOne.mockResolvedValue(cashbox);
    historyRepo.find.mockResolvedValue([courierPayment]);

    const response = await service.myCashbox({
      user_id: '8',
      roles: ['courier'],
      sourceTypes: 'courier_payment,market_payment',
    });

    expect(historyRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          cashbox_id: '21',
          isDeleted: false,
        }),
      }),
    );
    expect(
      (historyRepo.find.mock.calls[0][0].where as Record<string, unknown>)
        .source_type,
    ).toBeDefined();
    // vf4513Zn — tarix qatorlariga xodim/kontragent maydonlari qo'shiladi.
    // 63HO6cBU (Y-3): manbasi kuryer bo'lmagan qator — `branch_leg` yo'q.
    expect(response.data.cashboxHistory).toEqual([withUsers(courierPayment)]);
  });
});

describe('FinanceServiceService.financialBalance', () => {
  /**
   * AUDIT M1. Kompaniya holati = MAIN + zanjirdagi qarz − marketga qarz.
   * "Zanjirdagi qarz" buyurtma boshiga BIR MARTA hisoblanadi (kuryerda ham,
   * filialda ham bo'lishi mumkin), shuning uchun kassa yig'indilari formulaga
   * QO'SHILMAYDI — aks holda ayni pul ikki marta sanalardi.
   */
  it('uses main + chain receivable - market cashbox payable', async () => {
    const manager = makeManager();
    const { service, cashboxRepo } = makeService(manager);
    cashboxRepo.findOne.mockResolvedValue({
      id: 'main-1',
      user_id: '0',
      cashbox_type: 'main',
      balance: 500000,
    });
    // sumCashboxBalanceByType chaqirilish tartibi: market → courier → branch.
    const getRawOne = jest
      .fn()
      .mockResolvedValueOnce({ total: '900000' })
      .mockResolvedValueOnce({ total: '400000' })
      .mockResolvedValueOnce({ total: '100000' });
    cashboxRepo.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne,
    });
    rmqSendMock.mockResolvedValue({
      data: {
        chain_receivable: 950000,
        branch_receivable: 200000,
        hq_receivable: 750000,
        market_payable: 900000,
        branches: [{ branch_id: '10', amount: 200000 }],
        markets: [{ market_id: '20', amount: 900000 }],
      },
    });

    const response: any = await service.financialBalance();

    // 500 000 + 950 000 − 900 000
    expect(response.data.currentSituation).toBe(550000);
    expect(response.data.chain.chainReceivable).toBe(950000);
    expect(response.data.chain.hqReceivable).toBe(750000);
    expect(response.data.branches.branchReceivable).toBe(200000);
    expect(response.data.markets.marketPayable).toBe(900000);
    expect(response.data.markets.marketsTotalBalans).toBe(-900000);
    // The unbounded full list + per-row items array are intentionally gone.
    expect(response.data.markets.allMarketCashboxes).toBeUndefined();
    expect(response.data.markets.items).toBeUndefined();
    // Ilgari bu qiymat 0 deb qotib qolgan edi — endi haqiqiy yig'indi.
    expect(response.data.couriers.couriersTotalBalanse).toBe(400000);
    expect(response.data.branches.branchCashboxTotal).toBe(100000);
    expect(response.data.formula).toBe(
      'main_cashbox + chain_receivable + provider_receivable - market_cashbox_payable',
    );
  });

  /**
   * AUDIT M5. Kargo orqali sotilgan buyurtmada marketga qarz darhol
   * yoziladi, naqd esa kargoda qoladi. Kargoning qarzi hisobga olinmasa
   * balans aynan o'sha summaga manfiyga og'ib turardi.
   */
  it('kargo qarzini ham hisobga oladi', async () => {
    const manager = makeManager();
    const { service, cashboxRepo } = makeService(manager);
    cashboxRepo.findOne.mockResolvedValue({
      id: 'main-1',
      user_id: '0',
      cashbox_type: 'main',
      balance: 0,
    });
    cashboxRepo.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest
        .fn()
        .mockResolvedValueOnce({ total: '475000' })
        .mockResolvedValue({ total: '0' }),
    });
    rmqSendMock.mockImplementation((_client: unknown, pattern: any) => {
      if (pattern?.cmd === 'integration.receivable.outstanding_total') {
        return Promise.resolve({ data: { outstanding_amount: 500000 } });
      }
      return Promise.resolve({
        data: { chain_receivable: 0, market_payable: 475000 },
      });
    });

    const response: any = await service.financialBalance();

    // 0 (MAIN) + 0 (zanjir) + 500 000 (kargo) − 475 000 (market) = 25 000
    // — ya'ni aynan market tarifi, kutilgan foyda.
    expect(response.data.chain.providerReceivable).toBe(500000);
    expect(response.data.currentSituation).toBe(25000);
  });

  describe('kargo puli bir marta sanaladi', () => {
    const balanceWith = async (
      providerHeld: number,
      outstanding: number | Error,
    ) => {
      const manager = makeManager();
      const { service, cashboxRepo } = makeService(manager);
      cashboxRepo.findOne.mockResolvedValue({
        id: 'main-1',
        user_id: '0',
        cashbox_type: 'main',
        balance: 0,
      });
      cashboxRepo.createQueryBuilder = jest.fn().mockReturnValue({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawOne: jest
          .fn()
          .mockResolvedValueOnce({ total: '170000' })
          .mockResolvedValue({ total: '0' }),
      });
      rmqSendMock.mockImplementation((_client: unknown, pattern: any) => {
        if (pattern?.cmd === 'integration.receivable.outstanding_total') {
          return outstanding instanceof Error
            ? Promise.reject(outstanding)
            : Promise.resolve({ data: { outstanding_amount: outstanding } });
        }
        return Promise.resolve({
          data: { chain_receivable: 0, provider_held: providerHeld },
        });
      });
      const response: any = await service.financialBalance();
      return response.data;
    };

    it.each([
      ['ikkala manba teng', 200000, 200000],
      ['kargo yozuvi yo`qolgan yoki bekor qilingan', 200000, 0],
      ['daftar qatori yo`q', 0, 200000],
    ])('%s', async (_name, held, outstanding) => {
      const data = await balanceWith(held, outstanding);

      expect(data.chain.providerReceivable).toBe(200000);
      expect(data.currentSituation).toBe(30000);
    });

    it('integratsiya javob bermasa, daftar bo`yicha sanaladi', async () => {
      const data = await balanceWith(200000, new Error('timeout'));

      expect(data.chain.providerReceivable).toBe(200000);
      expect(data.currentSituation).toBe(30000);
    });
  });

  /**
   * 03avx8hG — filial 13 kassasida 280 000, daftarda qarzi 0: bu naqd holat
   * raqamlarining hech birida ko'rinmasdi. Endi nazorat ro'yxatiga tushadi;
   * holat formulasi esa o'zgarmaydi (ikki marta sanash bo'lmasin).
   */
  it('⭐ kassasi "berilishi kerak" dan ko`p filiallar nazorat ro`yxatida', async () => {
    const manager = makeManager();
    const { service, cashboxRepo } = makeService(manager);
    cashboxRepo.findOne.mockResolvedValue({
      id: 'main-1',
      user_id: '0',
      cashbox_type: 'main',
      balance: 0,
    });
    cashboxRepo.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ total: '0' }),
    });
    cashboxRepo.find = jest.fn().mockResolvedValue([
      { user_id: '13', balance: 280000 },
      { user_id: '10', balance: 150000 },
      { user_id: '11', balance: 50000 },
      { user_id: '12', balance: 0 },
    ]);
    rmqSendMock.mockResolvedValue({
      data: {
        chain_receivable: 250000,
        branches: [
          { branch_id: '10', amount: 200000 },
          { branch_id: '11', amount: 30000 },
        ],
      },
    });

    const response: any = await service.financialBalance();

    expect(response.data.branches.cashExceedingPayable).toEqual([
      { branch_id: '13', cashbox_balance: 280000, payable: 0, excess: 280000 },
      {
        branch_id: '11',
        cashbox_balance: 50000,
        payable: 30000,
        excess: 20000,
      },
    ]);
    // Formula o'zgarmagan: 0 + 250 000 − 0.
    expect(response.data.currentSituation).toBe(250000);
  });

  it('nazorat yiqilsa ham holat hisoboti qaytadi (bo`sh ro`yxat)', async () => {
    const manager = makeManager();
    const { service, cashboxRepo } = makeService(manager);
    cashboxRepo.findOne.mockResolvedValue({
      id: 'main-1',
      user_id: '0',
      cashbox_type: 'main',
      balance: 0,
    });
    cashboxRepo.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ total: '0' }),
    });
    cashboxRepo.find = jest.fn().mockRejectedValue(new Error('db down'));
    rmqSendMock.mockResolvedValue({ data: { chain_receivable: 0 } });

    const response: any = await service.financialBalance();

    expect(response.data.branches.cashExceedingPayable).toEqual([]);
  });

  it('eski javobga (chain_receivable yo`q) ham chidaydi', async () => {
    const manager = makeManager();
    const { service, cashboxRepo } = makeService(manager);
    cashboxRepo.findOne.mockResolvedValue({
      id: 'main-1',
      user_id: '0',
      cashbox_type: 'main',
      balance: 0,
    });
    cashboxRepo.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ total: '0' }),
    });
    rmqSendMock.mockResolvedValue({
      data: { branch_receivable: 120000, markets: [], branches: [] },
    });

    const response: any = await service.financialBalance();

    expect(response.data.currentSituation).toBe(120000);
  });
});

describe('FinanceServiceService.updateBalance', () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
  });

  it('returns idempotent response when history row already exists for the same source', async () => {
    const existingCashbox = {
      id: '10',
      balance: 1000,
      balance_cash: 1000,
      balance_card: 0,
      user_id: '7',
      cashbox_type: 'for_courier',
    };
    const existingHistory = {
      id: 'h1',
      cashbox_id: '10',
      source_type: 'sell',
      source_id: '42',
      operation_type: 'income',
      amount: 500,
    };

    const manager = makeManager({
      findOne: jest
        .fn()
        // first call: getCashboxBySelectorWithManager (locked cashbox lookup)
        .mockResolvedValueOnce(existingCashbox)
        // second call: idempotency history lookup
        .mockResolvedValueOnce(existingHistory),
    });

    const { service, queryRunner } = makeService(manager);

    const res = await service.updateBalance({
      cashbox_id: '10',
      amount: 500,
      operation_type: 'income' as any,
      source_type: 'sell' as any,
      source_id: '42',
    });

    // Cashbox NOT saved a second time → balance left intact
    expect(manager.save).not.toHaveBeenCalled();
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      statusCode: 200,
      data: { idempotent: true, history: existingHistory },
    });
  });

  it('applies the balance and writes history on a first delivery (source_id present)', async () => {
    const cashbox = {
      id: '10',
      balance: 0,
      balance_cash: 0,
      balance_card: 0,
      user_id: '7',
      cashbox_type: 'for_courier',
    };

    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(cashbox)
        // no existing history → first delivery
        .mockResolvedValueOnce(null),
      save: jest
        .fn()
        // 1st save: cashbox with updated balance
        .mockImplementationOnce((entity: any) =>
          Promise.resolve({
            ...entity,
            id: '10',
          }),
        )
        // 2nd save: history row
        .mockImplementationOnce((entity: any) =>
          Promise.resolve({
            ...entity,
            id: 'h-new',
          }),
        ),
    });

    const { service, queryRunner } = makeService(manager);

    const res = await service.updateBalance({
      cashbox_id: '10',
      amount: 500,
      operation_type: 'income' as any,
      source_type: 'sell' as any,
      source_id: '42',
      payment_method: 'cash' as any,
    });

    // Cashbox AND history both persisted
    expect(manager.save).toHaveBeenCalledTimes(2);
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
    // Income increases balance_cash by amount
    const savedCashbox = manager.save.mock.calls[0][0];
    expect(savedCashbox.balance_cash).toBe(500);
    // History row snapshots the cash/card split after the operation, not just
    // the total — cash payment leaves 500 in cash, 0 on card.
    const savedHistory = manager.save.mock.calls[1][0];
    expect(savedHistory.balance_after).toBe(500);
    expect(savedHistory.balance_cash_after).toBe(500);
    expect(savedHistory.balance_card_after).toBe(0);
    expect(res.statusCode).toBe(200);
  });

  it('skips the idempotency pre-check when source_id is absent (manual adjustment)', async () => {
    const cashbox = {
      id: '10',
      balance: 0,
      balance_cash: 0,
      balance_card: 0,
      user_id: '7',
      cashbox_type: 'main',
    };

    const manager = makeManager({
      // Only the cashbox lookup runs — no idempotency lookup
      findOne: jest.fn().mockResolvedValueOnce(cashbox),
    });

    const { service, queryRunner } = makeService(manager);

    await service.updateBalance({
      cashbox_id: '10',
      amount: 100,
      operation_type: 'income' as any,
      source_type: 'sell' as any,
      // no source_id
    });

    expect(manager.findOne).toHaveBeenCalledTimes(1);
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('acquires a pessimistic_write lock on the cashbox row', async () => {
    const cashbox = {
      id: '10',
      balance: 0,
      balance_cash: 0,
      balance_card: 0,
      user_id: '7',
      cashbox_type: 'main',
    };

    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(cashbox)
        .mockResolvedValueOnce(null),
    });

    const { service } = makeService(manager);

    await service.updateBalance({
      cashbox_id: '10',
      amount: 50,
      operation_type: 'income' as any,
      source_type: 'sell' as any,
      source_id: '99',
    });

    const firstCall = manager.findOne.mock.calls[0];
    // [Cashbox, { where: {...}, lock: { mode: 'pessimistic_write' } }]
    expect(firstCall[1].lock).toEqual({ mode: 'pessimistic_write' });
  });

  it('rolls back the transaction on save failure', async () => {
    const cashbox = {
      id: '10',
      balance: 0,
      balance_cash: 0,
      balance_card: 0,
      user_id: '7',
      cashbox_type: 'main',
    };

    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(cashbox)
        .mockResolvedValueOnce(null),
      save: jest.fn().mockRejectedValueOnce(new Error('db blip')),
    });

    const { service, queryRunner } = makeService(manager);

    await expect(
      service.updateBalance({
        cashbox_id: '10',
        amount: 50,
        operation_type: 'income' as any,
        source_type: 'sell' as any,
        source_id: '99',
      } as any),
    ).rejects.toBeTruthy();

    expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
  });
});

describe('FinanceServiceService operator earnings & payments', () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
    rmqSendMock.mockReset();
  });

  it('records a PERCENT commission earning for a sold order', async () => {
    const manager = makeManager();
    const { service, earningRepo, activityLog } = makeService(manager);

    // D3: identity returns the operator's commission for THIS market
    rmqSendMock.mockResolvedValueOnce({
      found: true,
      commission_type: 'percent',
      commission_value: 5,
    });
    earningRepo.findOne.mockResolvedValueOnce(null); // no existing earning

    const res = await service.recordOperatorEarning({
      order_id: '1001',
      operator_id: '42',
      market_id: '7',
      total_price: 200000,
    });

    expect(res.statusCode).toBe(201);
    expect(rmqSendMock).toHaveBeenCalledTimes(1);
    expect(rmqSendMock.mock.calls[0][1]).toEqual({
      cmd: 'identity.market_operator.commission',
    });
    expect(rmqSendMock.mock.calls[0][2]).toEqual({
      operator_id: '42',
      market_id: '7',
    });
    // 5% of 200000 = 10000
    expect(earningRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 10000,
        operator_id: '42',
        order_id: '1001',
        market_id: '7',
      }),
    );
    expect(activityLog.log).toHaveBeenCalled();
  });

  it('D3: stavka (operator, market) a`zoligidan — boshqa marketdagi stavka emas; a`zolik yo`q yoki eski identity — operator qatoridagi stavka', async () => {
    const recordWith = async (
      membership: unknown,
      marketId: string | null = '7',
    ) => {
      rmqSendMock.mockReset();
      const manager = makeManager();
      const { service, earningRepo } = makeService(manager);
      if (membership instanceof Error) {
        rmqSendMock.mockRejectedValueOnce(membership);
      } else if (membership !== undefined) {
        rmqSendMock.mockResolvedValueOnce(membership);
      }
      rmqSendMock.mockResolvedValueOnce({
        data: { commission_type: 'fixed', commission_value: 3000 },
      });
      earningRepo.findOne.mockResolvedValueOnce(null);
      await service.recordOperatorEarning({
        order_id: '1002',
        operator_id: '42',
        market_id: marketId,
        total_price: 100000,
      });
      return {
        saved: (earningRepo.save as jest.Mock).mock.calls[0]?.[0] as
          Record<string, unknown> | undefined,
        cmds: rmqSendMock.mock.calls.map(
          (call) => (call[1] as { cmd: string }).cmd,
        ),
      };
    };

    // A'zolik bor — o'sha market stavkasi (10% → 10000), find_by_id so'ralmaydi.
    const own = await recordWith({
      found: true,
      commission_type: 'percent',
      commission_value: 10,
    });
    expect(own.saved).toMatchObject({ amount: 10000, commission_value: 10 });
    expect(own.cmds).toEqual(['identity.market_operator.commission']);

    // A'zolik topilmadi — operator qatoridagi stavka (fixed 3000).
    const missing = await recordWith({ found: false });
    expect(missing.saved).toMatchObject({ amount: 3000 });
    expect(missing.cmds).toEqual([
      'identity.market_operator.commission',
      'identity.user.find_by_id',
    ]);

    // Eski identity (handler yo'q) — eski yo'l.
    const legacy = await recordWith(
      new Error(
        'There is no matching message handler defined in the remote service.',
      ),
    );
    expect(legacy.saved).toMatchObject({ amount: 3000 });

    // Market yo'q (eski buyurtma) — to'g'ridan-to'g'ri operator qatori.
    const noMarket = await recordWith(undefined, null);
    expect(noMarket.saved).toMatchObject({ amount: 3000 });
    expect(noMarket.cmds).toEqual(['identity.user.find_by_id']);
  });

  it('D3: a`zolik so`rovi boshqa xato bersa — earning YOZILMAYDI (outbox qayta urinadi), noto`g`ri stavka snapshot qilinmaydi', async () => {
    const manager = makeManager();
    const { service, earningRepo } = makeService(manager);
    rmqSendMock.mockRejectedValueOnce(new Error('identity timeout'));
    await expect(
      service.recordOperatorEarning({
        order_id: '1003',
        operator_id: '42',
        market_id: '7',
        total_price: 100000,
      }),
    ).rejects.toBeDefined();
    expect(earningRepo.save).not.toHaveBeenCalled();
    expect(rmqSendMock).toHaveBeenCalledTimes(1);
  });

  it('records a FIXED commission regardless of total_price', async () => {
    const manager = makeManager();
    const { service, earningRepo } = makeService(manager);

    rmqSendMock.mockResolvedValueOnce({
      data: { commission_type: 'fixed', commission_value: 3000 },
    });
    earningRepo.findOne.mockResolvedValueOnce(null);

    await service.recordOperatorEarning({
      order_id: '1002',
      operator_id: '42',
      total_price: 999999,
    });

    expect(earningRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 3000 }),
    );
  });

  it('skips earning when the operator has no commission config', async () => {
    const manager = makeManager();
    const { service, earningRepo } = makeService(manager);

    rmqSendMock.mockResolvedValueOnce({
      data: { commission_type: null, commission_value: 0 },
    });

    const res = await service.recordOperatorEarning({
      order_id: '1003',
      operator_id: '42',
      total_price: 200000,
    });

    expect(res.message).toMatch(/skipped/);
    expect(earningRepo.save).not.toHaveBeenCalled();
  });

  it('skips earning for orders with no operator', async () => {
    const manager = makeManager();
    const { service, earningRepo } = makeService(manager);

    const res = await service.recordOperatorEarning({
      order_id: '1004',
      operator_id: null,
      total_price: 200000,
    });

    expect(res.message).toMatch(/no operator/);
    expect(rmqSendMock).not.toHaveBeenCalled();
    expect(earningRepo.save).not.toHaveBeenCalled();
  });

  it('updates an existing earning instead of inserting a duplicate (idempotent)', async () => {
    const manager = makeManager();
    const { service, earningRepo } = makeService(manager);

    rmqSendMock.mockResolvedValueOnce({
      data: { commission_type: 'percent', commission_value: 10 },
    });
    earningRepo.findOne.mockResolvedValueOnce({
      id: 'e9',
      order_id: '1005',
      amount: 5000,
    });

    const res = await service.recordOperatorEarning({
      order_id: '1005',
      operator_id: '42',
      total_price: 100000,
    });

    expect(res.message).toMatch(/updated/);
    // 10% of 100000 = 10000 overwrites the prior 5000
    expect(earningRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e9', amount: 10000 }),
    );
  });

  it('restores a rolled-back earning when the order is sold again', async () => {
    const manager = makeManager();
    const { service, earningRepo } = makeService(manager);

    rmqSendMock.mockResolvedValueOnce({
      data: { commission_type: 'percent', commission_value: 10 },
    });
    earningRepo.findOne.mockResolvedValueOnce({
      id: 'e9',
      order_id: '1005',
      amount: 15000,
      isDeleted: true,
    });

    await service.recordOperatorEarning({
      order_id: '1005',
      operator_id: '42',
      total_price: 150000,
    });

    expect(earningRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e9', amount: 15000, isDeleted: false }),
    );
  });

  it('logs the restore even when the amount is unchanged', async () => {
    const manager = makeManager();
    const { service, earningRepo, activityLog } = makeService(manager);

    rmqSendMock.mockResolvedValueOnce({
      data: { commission_type: 'percent', commission_value: 10 },
    });
    earningRepo.findOne.mockResolvedValueOnce({
      id: 'e9',
      order_id: '1005',
      amount: 15000,
      isDeleted: true,
    });
    earningRepo.save.mockImplementationOnce((row: unknown) =>
      Promise.resolve(row),
    );

    await service.recordOperatorEarning({
      order_id: '1005',
      operator_id: '42',
      total_price: 150000,
    });

    expect(activityLog.logChange).toHaveBeenCalledWith(
      expect.objectContaining({
        old_value: expect.objectContaining({ isDeleted: true }),
        new_value: expect.objectContaining({ isDeleted: false }),
      }),
    );
  });

  it('soft-removes an earning on rollback', async () => {
    const manager = makeManager();
    const { service, earningRepo, activityLog } = makeService(manager);

    earningRepo.findOne.mockResolvedValueOnce({
      id: 'e7',
      order_id: '1006',
      amount: 8000,
    });

    const res = await service.removeOperatorEarning({ order_id: '1006' });

    expect(res.statusCode).toBe(200);
    expect(earningRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e7', isDeleted: true }),
    );
    expect(activityLog.log).toHaveBeenCalled();
  });

  /** findOperatorBalance qb taqlidi: market bo'yicha guruhlangan qatorlar. */
  const groupedQb = (
    rows: Array<{ market_id: string | null; total: string }>,
    clauses: string[] = [],
  ) => {
    const qb = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn((clause: string) => {
        clauses.push(clause);
        return qb;
      }),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    };
    return qb;
  };

  it('computes operator balance as earned - paid', async () => {
    const manager = makeManager();
    const { service, earningRepo, paymentRepo } = makeService(manager);

    earningRepo.createQueryBuilder.mockReturnValue(
      groupedQb([{ market_id: '7', total: '50000' }]),
    );
    paymentRepo.createQueryBuilder.mockReturnValue(
      groupedQb([{ market_id: '7', total: '20000' }]),
    );

    const res = await service.findOperatorBalance({ operator_id: '42' });

    expect(res.data).toMatchObject({
      earned: 50000,
      paid: 20000,
      balance: 30000,
    });
  });

  it('3-bosqich: bir nechta marketli operator — `by_market` (har market alohida qoldiq), `market_id` filtri', async () => {
    const manager = makeManager();
    const { service, earningRepo, paymentRepo } = makeService(manager);
    earningRepo.createQueryBuilder.mockReturnValue(
      groupedQb([
        { market_id: '20', total: '30000' },
        { market_id: '7', total: '50000' },
        { market_id: null, total: '100' },
      ]),
    );
    paymentRepo.createQueryBuilder.mockReturnValue(
      groupedQb([{ market_id: '7', total: '60000' }]),
    );

    const res = await service.findOperatorBalance({ operator_id: '42' });
    expect(res.data).toEqual({
      operator_id: '42',
      earned: 80100,
      paid: 60000,
      balance: 20100,
      by_market: [
        { market_id: '7', earned: 50000, paid: 60000, balance: -10000 },
        { market_id: '20', earned: 30000, paid: 0, balance: 30000 },
        { market_id: null, earned: 100, paid: 0, balance: 100 },
      ],
    });

    const earnedClauses: string[] = [];
    const paidClauses: string[] = [];
    earningRepo.createQueryBuilder.mockReturnValue(
      groupedQb([{ market_id: '20', total: '30000' }], earnedClauses),
    );
    paymentRepo.createQueryBuilder.mockReturnValue(groupedQb([], paidClauses));
    const filtered = await service.findOperatorBalance({
      operator_id: '42',
      market_id: '20',
    });
    expect(earnedClauses).toContain('e.market_id = :marketId');
    expect(paidClauses).toContain('p.market_id = :marketId');
    expect(filtered.data).toMatchObject({
      market_id: '20',
      earned: 30000,
      paid: 0,
      balance: 30000,
    });
    await expect(
      service.findOperatorBalance({ operator_id: '42', market_id: 'x' }),
    ).rejects.toBeDefined();
  });

  /**
   * F2qp6FtE (ega qarori 2026-11-16): operatorga to'lov endi Elchi Asosiy
   * kassasidan CHIQMAYDI — market o'zi to'laydi va kassasiz yozadi
   * (`OperatorPaymentService`). Eski `finance.operator.payment.create` faqat
   * deploy oynasidagi eski gateway uchun qoldi: 410, hech narsa yozmaydi.
   */
  it('F2qp6FtE: eski operator to`lovi yo`li 410 — kassa, tarix va daftarga tegmaydi', async () => {
    const manager = makeManager();
    const { service, paymentRepo, queryRunner } = makeService(manager);
    const balanceSpy = jest.spyOn(service, 'findOperatorBalance');

    await expect(service.createOperatorPayment()).rejects.toMatchObject({
      error: { statusCode: 410 },
    });

    expect(balanceSpy).not.toHaveBeenCalled();
    expect(paymentRepo.save).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
    expect(manager.findOne).not.toHaveBeenCalled();
    expect(queryRunner.startTransaction).not.toHaveBeenCalled();
  });

  it('F2qp6FtE: balans bekor qilingan to`lovlarni chiqarib tashlaydi va tiyin aniqligida', async () => {
    const manager = makeManager();
    const { service, earningRepo, paymentRepo } = makeService(manager);
    const paymentWhere: string[] = [];
    earningRepo.createQueryBuilder.mockReturnValue(
      groupedQb([{ market_id: '7', total: '0.3' }]),
    );
    paymentRepo.createQueryBuilder.mockReturnValue(
      groupedQb([{ market_id: '7', total: '0.1' }], paymentWhere),
    );

    const res = await service.findOperatorBalance({ operator_id: '42' });

    expect(paymentWhere).toContain('p.cancelled_at IS NULL');
    expect(res.data).toMatchObject({ earned: 0.3, paid: 0.1, balance: 0.2 });
  });
});

describe('FinanceServiceService manual branch cashbox operations', () => {
  it('63HO6cBU — menejer qo`lda kirim (BRANCH) → 400, updateBalance chaqirilmaydi', async () => {
    const manager = makeManager();
    const { service } = makeService(manager);
    const updateBalance = jest.spyOn(service, 'updateBalance');

    await expect(
      service.fillTheCashbox({
        user_id: '13',
        created_by: '54',
        amount: 150000,
        cashbox_type: 'branch' as any,
      }),
    ).rejects.toMatchObject({
      error: {
        statusCode: 400,
        message: "Filial kassasini qo'lda to'ldirib bo'lmaydi",
      },
    });
    expect(updateBalance).not.toHaveBeenCalled();
  });

  it('63HO6cBU — menejer qo`lda chiqim (BRANCH) → 400, updateBalance chaqirilmaydi', async () => {
    const manager = makeManager();
    const { service } = makeService(manager);
    const updateBalance = jest.spyOn(service, 'updateBalance');

    await expect(
      service.spendMoney({
        user_id: '13',
        created_by: '54',
        amount: 150000,
        cashbox_type: 'branch' as any,
      }),
    ).rejects.toMatchObject({
      error: {
        statusCode: 400,
        message:
          'Filial kassasidan xarajat qilinmaydi — filial puli bosh ofisga topshiriladi',
      },
    });
    expect(updateBalance).not.toHaveBeenCalled();
  });

  it('carries the dedup token in dedup_epoch ONLY (not the bigint source_id)', async () => {
    const manager = makeManager();
    const { service } = makeService(manager);
    const updateBalance = jest
      .spyOn(service, 'updateBalance')
      .mockResolvedValue({ data: { id: 'history-3' } } as any);

    await service.spendMoney({
      user_id: '13',
      created_by: '54',
      amount: 50000,
      dedup_epoch: 'tok-abc',
    });

    // The gateway's free-form idempotency token goes ONLY into dedup_epoch (a
    // varchar). It must NOT be written to source_id — that is a BIGINT column,
    // so a hex/idempotency-key token there throws "invalid input syntax for
    // bigint" and 500s every manual spend/fill. Idempotency is enforced by
    // updateBalance's token pre-check under the cashbox row lock.
    const arg = updateBalance.mock.calls[0][0] as any;
    expect(arg.dedup_epoch).toBe('tok-abc');
    expect(arg.source_id).toBeUndefined();
    expect(arg.source_type).toBe('manual_expense');
  });

  it('updateBalance dedupes a manual op on dedup_epoch alone (source_id NULL)', async () => {
    const cashbox = {
      id: '10',
      balance: 100,
      balance_cash: 100,
      balance_card: 0,
      user_id: '7',
      cashbox_type: 'main',
    };
    const priorHistory = { id: 'h-1', amount: 50000 };
    // 1st findOne = cashbox lookup, 2nd = the idempotency pre-check (must run
    // even though source_id is absent, because a dedup_epoch token is present).
    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(cashbox)
        .mockResolvedValueOnce(priorHistory),
    });
    const { service, queryRunner } = makeService(manager);

    const res: any = await service.updateBalance({
      cashbox_id: '10',
      amount: 50000,
      operation_type: 'expense' as any,
      source_type: 'manual_expense' as any,
      dedup_epoch: 'tok-abc',
      // no source_id — manual op
    });

    // pre-check ran (2 findOne) and found the prior row → idempotent skip
    expect(manager.findOne).toHaveBeenCalledTimes(2);
    expect(res.data.idempotent).toBe(true);
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    // the pre-check matched on source_id IS NULL + the token, not a bigint value
    const where = manager.findOne.mock.calls[1][1].where;
    expect(where.dedup_epoch).toBe('tok-abc');
  });

  it.each(['spendMoney', 'fillTheCashbox'] as const)(
    'TMgL1zvq: %s takroriy kalitni aniq bildiradi va auditni takrorlamaydi',
    async (method) => {
      const manager = makeManager();
      const { service, activityLog } = makeService(manager);
      jest.spyOn(service, 'updateBalance').mockResolvedValue({
        data: { idempotent: true, history: { id: 'h1' } },
      } as never);

      const result = await service[method]({
        user_id: '9',
        amount: 1000,
        dedup_epoch: 'fe-key-1',
      });

      expect(result.data.idempotent).toBe(true);
      expect(result.message).toMatch(/takror|already/i);
      expect(activityLog.log).not.toHaveBeenCalled();
    },
  );
});

describe('FinanceServiceService.paymentsToMarket', () => {
  it('clears the market payable via EXPENSE on the same payout (no double-count)', async () => {
    const mainCashbox = {
      id: 'main-1',
      user_id: '0',
      cashbox_type: 'main',
      balance: 100000,
      balance_cash: 100000,
      balance_card: 0,
    };
    // The market cashbox already holds an 80000 sale-time payable accrual (HQ
    // owes the market). Paying the market must DECREASE this payable, not grow
    // it — otherwise financial-balanse double-counts (the live-E2E bug).
    const marketCashbox = {
      id: 'market-1',
      user_id: '24',
      cashbox_type: 'markets',
      balance: 80000,
      balance_cash: 80000,
      balance_card: 0,
    };
    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(mainCashbox)
        .mockResolvedValueOnce(marketCashbox),
      create: jest.fn((_entity: any, dto: any) => dto),
      save: jest.fn((entity: any) => Promise.resolve(entity)),
    });
    const { service } = makeService(manager);
    jest
      .spyOn(service as any, 'syncMarketPaymentsSafely')
      .mockResolvedValue(undefined);

    await service.paymentsToMarket({
      market_id: '24',
      amount: 12000,
      payment_method: 'cash' as any,
      created_by: '1',
    });

    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'main-1',
        balance: 88000,
        balance_cash: 88000,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        cashbox_id: 'main-1',
        source_type: 'market_payment',
        operation_type: 'expense',
        amount: 12000,
      }),
    );
    // Market payable drops 80000 → 68000 (EXPENSE clears the debt), NOT grows.
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'market-1',
        balance: 68000,
        balance_cash: 68000,
      }),
    );
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        cashbox_id: 'market-1',
        source_type: 'market_payment',
        operation_type: 'expense',
        amount: 12000,
      }),
    );
  });
});

describe('FinanceServiceService financial balance ledger', () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
    rmqSendMock.mockReset();
  });

  it('appends a ledger entry with running balance from the previous row', async () => {
    const manager = makeManager({
      findOne: jest
        .fn()
        // idempotency check (order_id present) → none
        .mockResolvedValueOnce(null)
        // last row → previous balance 100000
        .mockResolvedValueOnce({ balance_after: 100000 }),
      create: jest.fn((_e: any, dto: any) => dto),
      save: jest.fn((e: any) => Promise.resolve({ id: 'fbh1', ...e })),
    });
    const { service, queryRunner, activityLog } = makeService(manager);

    const res = await service.recordFinancialBalance({
      amount: 25000,
      source_type: 'sell_profit' as any,
      order_id: '1001',
    });

    expect(res.statusCode).toBe(201);
    // balance_before = 100000, balance_after = 125000
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 25000,
        balance_before: 100000,
        balance_after: 125000,
      }),
    );
    // advisory lock acquired before reading the running total
    expect(queryRunner.query).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'),
      expect.anything(),
    );
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(activityLog.log).toHaveBeenCalled();
  });

  it('starts the ledger at 0 when there is no prior row', async () => {
    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(null) // no order_id idempotency hit
        .mockResolvedValueOnce(null), // no previous row
      create: jest.fn((_e: any, dto: any) => dto),
      save: jest.fn((e: any) => Promise.resolve({ id: 'fbh1', ...e })),
    });
    const { service } = makeService(manager);

    await service.recordFinancialBalance({
      amount: -40000,
      source_type: 'manual_expense' as any,
    });

    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: -40000,
        balance_before: 0,
        balance_after: -40000,
      }),
    );
  });

  it('is idempotent for order-linked entries — returns existing row', async () => {
    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce({ id: 'fbh-old', balance_after: 5000 }),
      create: jest.fn(),
      save: jest.fn(),
    });
    const { service, queryRunner } = makeService(manager);

    const res = await service.recordFinancialBalance({
      amount: 25000,
      source_type: 'sell_profit' as any,
      order_id: '1001',
    });

    expect(res.message).toMatch(/already recorded/);
    expect(manager.save).not.toHaveBeenCalled();
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('records a manual entry once for the same dedup_key', async () => {
    const entry = {
      id: 'fbh-1',
      amount: -50000,
      source_type: 'manual_expense',
      dedup_key: 'manual-1',
      created_by: '9',
      related_user_id: null,
      comment: 'Rent',
    };
    const manager = makeManager({
      findOne: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(entry),
      create: jest.fn((_e: any, dto: any) => dto),
      save: jest.fn().mockResolvedValue(entry),
    });
    const { service, queryRunner } = makeService(manager);
    const input = {
      amount: -50000,
      source_type: 'manual_expense' as any,
      dedup_key: 'manual-1',
      created_by: '9',
      comment: 'Rent',
    };

    const first = await service.recordFinancialBalance(input);
    const second = await service.recordFinancialBalance(input);

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    // (cSNJN7GP) takroriy so'rov aniq belgilanadi.
    expect(second.data).toEqual({ ...entry, idempotent: true });
    expect(manager.save).toHaveBeenCalledTimes(1);
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(2);
  });

  it('cSNJN7GP: buyurtma yozuvining takroriy yetkazilishi summa farq qilsa ham 409 EMAS (outbox DLQ ga tushmasin)', async () => {
    const manager = makeManager({
      findOne: jest.fn().mockResolvedValue({
        id: 'fbh-sale',
        amount: 25000,
        created_by: null,
        related_user_id: null,
        comment: 'Sotuv foydasi',
      }),
      save: jest.fn(),
    });
    const { service, queryRunner } = makeService(manager);

    const res = await service.recordFinancialBalance({
      amount: 30000,
      source_type: 'sell_profit' as any,
      order_id: '1001',
      dedup_key: 'sale:1700000000000',
      comment: 'Sotuv foydasi (qayta)',
    });

    expect(res.statusCode).toBe(200);
    expect(res.data).toMatchObject({ id: 'fbh-sale', idempotent: true });
    expect(manager.save).not.toHaveBeenCalled();
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
  });

  it('rejects reusing a manual key for a different amount', async () => {
    const manager = makeManager({
      findOne: jest.fn().mockResolvedValue({
        id: 'fbh-1',
        amount: -50000,
        created_by: '9',
        related_user_id: null,
        comment: 'Rent',
      }),
      save: jest.fn(),
    });
    const { service, queryRunner } = makeService(manager);

    await expect(
      service.recordFinancialBalance({
        amount: -60000,
        source_type: 'manual_expense' as any,
        dedup_key: 'manual-1',
        created_by: '9',
        comment: 'Rent',
      }),
    ).rejects.toMatchObject({
      error: { statusCode: 409 },
    });
    expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('skips a zero-amount entry without opening a transaction', async () => {
    const manager = makeManager();
    const { service, dataSource } = makeService(manager);

    const res = await service.recordFinancialBalance({
      amount: 0,
      source_type: 'correction' as any,
    });

    expect(res.message).toMatch(/zero amount/);
    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('b1QxU3qa: enumga kirmagan source_type — 400 (Postgres 500 emas), so`rov bazaga bormaydi', async () => {
    const manager = makeManager();
    const { service, financialHistoryRepo } = makeService(manager);

    await expect(
      service.findFinancialBalanceHistory({ source_type: 'sell' as any }),
    ).rejects.toMatchObject({ error: { statusCode: 400 } });
    expect(financialHistoryRepo.findAndCount).not.toHaveBeenCalled();
  });

  it('returns history rows plus the current balance', async () => {
    const manager = makeManager();
    const { service, financialHistoryRepo } = makeService(manager);

    financialHistoryRepo.findAndCount.mockResolvedValue([
      [
        { id: '2', amount: 25000 },
        { id: '1', amount: 100000 },
      ],
      2,
    ]);
    financialHistoryRepo.findOne.mockResolvedValue({ balance_after: 125000 });

    const res = await service.findFinancialBalanceHistory({ limit: 10 });

    expect(res.data.total).toBe(2);
    expect(res.data.currentBalance).toBe(125000);
    expect(res.data.rows).toHaveLength(2);
  });
});

describe('FinanceServiceService.paymentsFromCourier over-remit guard (Faza 1c)', () => {
  it('rejects a remit larger than the courier cashbox balance (no negative drive)', async () => {
    const manager = makeManager();
    // 1st findOne → courier cashbox (balance 500); 2nd findOne → duplicate
    // pre-check returns null (not a replay) so we reach the over-remit guard.
    manager.findOne
      .mockResolvedValueOnce({
        id: 'cb-courier',
        user_id: '7',
        cashbox_type: 'for_courier',
        balance: 500,
        balance_cash: 500,
        balance_card: 0,
      })
      .mockResolvedValueOnce(null);
    const { service } = makeService(manager);

    await expect(
      service.paymentsFromCourier({
        courier_id: '7',
        amount: 1000, // > 500 balance
        payment_method: 'cash' as any,
        dedup_epoch: 'tok-new',
      }),
    ).rejects.toThrow();

    // The cashbox was never saved (no balance mutation) — guard fired first.
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('returns idempotent for a replay BEFORE the over-remit guard runs', async () => {
    const manager = makeManager();
    // Courier cashbox at balance 0; duplicate pre-check finds an existing row.
    manager.findOne
      .mockResolvedValueOnce({
        id: 'cb-courier',
        user_id: '7',
        cashbox_type: 'for_courier',
        balance: 0,
        balance_cash: 0,
        balance_card: 0,
      })
      .mockResolvedValueOnce({ id: 'existing-history-row' });
    const { service, outbox } = makeService(manager);

    // amount 1000 > balance 0, but the replay short-circuits first → no throw.
    const res: any = await service.paymentsFromCourier({
      courier_id: '7',
      amount: 1000,
      payment_method: 'cash' as any,
      dedup_epoch: 'tok-replayed',
    });

    expect(res.data.idempotent).toBe(true);
    // A replay must NOT enqueue another settlement advance (the original did).
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });
});

describe('FinanceServiceService.paymentsFromCourier settlement advance via outbox (Faza 2a)', () => {
  it('enqueues order.settlement.advance INSIDE the cashbox tx, keyed by the payment token', async () => {
    const manager = makeManager();
    manager.findOne
      // 1) courier cashbox (balance covers the remit)
      .mockResolvedValueOnce({
        id: 'cb-courier',
        user_id: '7',
        cashbox_type: 'for_courier',
        balance: 1000,
        balance_cash: 1000,
        balance_card: 0,
      })
      // 2) duplicate pre-check → not a replay
      .mockResolvedValueOnce(null)
      // 3) receiver (main) cashbox
      .mockResolvedValueOnce({
        id: 'cb-main',
        user_id: '1',
        cashbox_type: 'main',
        balance: 0,
        balance_cash: 0,
        balance_card: 0,
      });
    const { service, queryRunner, outbox } = makeService(manager);

    await service.paymentsFromCourier({
      courier_id: '7',
      amount: 1000,
      payment_method: 'cash' as any,
      created_by: '42',
      dedup_epoch: 'tok-1',
    });

    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(outbox.enqueue).toHaveBeenCalledWith(
      'ORDER',
      'order.settlement.advance',
      expect.objectContaining({
        level: 'courier_to_branch',
        match_value: '7',
        amount: 1000,
        requester_id: '42',
      }),
      expect.objectContaining({
        manager: queryRunner.manager,
        requestId: 'tok-1',
      }),
    );
    // The outbox row is written before the transaction commits (atomicity).
    expect(queryRunner.commitTransaction).toHaveBeenCalled();
  });
});

describe('FinanceServiceService.allCashboxesTotal', () => {
  it('sums courier/market balances in SQL instead of loading every row', async () => {
    const manager = makeManager();
    const { service, cashboxRepo, historyRepo } = makeService(manager);

    // main cashbox
    cashboxRepo.findOne.mockResolvedValue({ balance: 5000 });

    // history query builder (paged list + count)
    historyRepo.createQueryBuilder.mockReturnValue({
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    });

    // cashbox SUM query builder — returns a total keyed off the cashbox_type filter
    const sumByType: Record<string, string> = {
      for_courier: '1200',
      for_market: '800',
    };
    cashboxRepo.createQueryBuilder = jest.fn().mockImplementation(() => {
      let capturedType = '';
      const qb: any = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn((_sql: string, params: { cashboxType: string }) => {
          capturedType = params.cashboxType;
          return qb;
        }),
        andWhere: jest.fn().mockReturnThis(),
        getRawOne: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve({ total: sumByType[capturedType] }),
          ),
      };
      return qb;
    });

    const response = await service.allCashboxesTotal({ page: 1, limit: 20 });

    // Never materialised the cashbox rows just to add them up.
    expect(cashboxRepo.find).toBeUndefined();
    expect(response.data.mainCashboxTotal).toBe(5000);
    expect(response.data.courierCashboxTotal).toBe(1200);
    expect(response.data.marketCashboxTotal).toBe(800);
  });
});

/**
 * SqVMuhKo. Kassa tarixi sana filtri ilgari UTC kuni edi ('YYYY-MM-DD' — UTC
 * yarim tuni, oxiri server TZ'idagi setHours), findAllHistory esa kun oxirini
 * umuman qo'ymasdi (bitta kun → Between(x, x) → bo'sh jadval). Endi hammasi
 * Toshkent kuni — dashboard va GET /orders bilan bir xil.
 */
describe('Toshkent kun chegarasi (SqVMuhKo)', () => {
  const OCT_1_START = new Date('2026-09-30T19:00:00.000Z');
  const OCT_1_END = new Date('2026-10-01T18:59:59.999Z');

  function setup() {
    const ctx = makeService(makeManager());
    ctx.cashboxRepo.findOne.mockResolvedValue({
      id: '1',
      user_id: '1',
      cashbox_type: 'main',
      balance: 0,
    });
    ctx.historyRepo.find.mockResolvedValue([]);
    ctx.historyRepo.findAndCount.mockResolvedValue([[], 0]);
    return ctx;
  }

  const whereOf = (mock: jest.Mock) =>
    (mock.mock.calls[0][0] as { where: Record<string, unknown> }).where;

  describe('getMainCashbox', () => {
    it('bitta kun — Toshkent 00:00 dan 23:59:59.999 gacha', async () => {
      const { service, historyRepo } = setup();

      await service.getMainCashbox({
        fromDate: '2026-10-01',
        toDate: '2026-10-01',
      });

      expect(whereOf(historyRepo.find).createdAt).toEqual(
        Between(OCT_1_START, OCT_1_END),
      );
    });

    it('faqat boshlanish yoki faqat oxiri', async () => {
      const onlyFrom = setup();
      await onlyFrom.service.getMainCashbox({ fromDate: '2026-10-01' });
      expect(whereOf(onlyFrom.historyRepo.find).createdAt).toEqual(
        MoreThanOrEqual(OCT_1_START),
      );

      const onlyTo = setup();
      await onlyTo.service.getMainCashbox({ toDate: '2026-10-01' });
      expect(whereOf(onlyTo.historyRepo.find).createdAt).toEqual(
        LessThanOrEqual(OCT_1_END),
      );
    });

    it("to'liq ISO qiymat o'zgarishsiz ishlatiladi", async () => {
      const { service, historyRepo } = setup();

      await service.getMainCashbox({
        fromDate: '2026-10-01T00:00:00.000Z',
        toDate: '2026-10-01T23:59:59.999Z',
      });

      expect(whereOf(historyRepo.find).createdAt).toEqual(
        Between(
          new Date('2026-10-01T00:00:00.000Z'),
          new Date('2026-10-01T23:59:59.999Z'),
        ),
      );
    });

    it('yaroqsiz sana — avvalgidek 400', async () => {
      const { service, historyRepo } = setup();

      const error: unknown = await service
        .getMainCashbox({ fromDate: 'abc' })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toEqual({
        statusCode: 400,
        message: "Sana formati noto'g'ri: abc",
      });
      expect(historyRepo.find).not.toHaveBeenCalled();
    });

    it("sana filtrisiz — createdAt sharti yo'q (avvalgidek)", async () => {
      const { service, historyRepo } = setup();

      await service.getMainCashbox({});

      expect(whereOf(historyRepo.find)).not.toHaveProperty('createdAt');
    });
  });

  it('findCashboxByUser — oy/yil chegarasi ham Toshkent kuni', async () => {
    const { service, historyRepo } = setup();

    await service.findCashboxByUser({
      user_id: '24',
      cashbox_type: 'markets' as any,
      with_history: true,
      fromDate: '2026-12-31',
      toDate: '2027-01-01',
      page: 1,
      limit: 20,
    });

    expect(whereOf(historyRepo.findAndCount).createdAt).toEqual(
      Between(
        new Date('2026-12-30T19:00:00.000Z'),
        new Date('2027-01-01T18:59:59.999Z'),
      ),
    );
  });

  describe('myCashbox (getCashboxByUserId)', () => {
    it('YYYY-MM-DD — Toshkent kuni', async () => {
      const { service, historyRepo } = setup();

      await service.myCashbox({
        user_id: '8',
        roles: ['courier'],
        fromDate: '2026-10-01',
        toDate: '2026-10-01',
      });

      expect(whereOf(historyRepo.find).createdAt).toEqual(
        Between(OCT_1_START, OCT_1_END),
      );
    });

    it("MyCashboxPage'ning UTC ISO chegaralari o'zgarishsiz qoladi", async () => {
      const { service, historyRepo } = setup();

      await service.myCashbox({
        user_id: '8',
        roles: ['courier'],
        fromDate: '2026-10-01T00:00:00.000Z',
        toDate: '2026-10-01T23:59:59.999Z',
      });

      expect(whereOf(historyRepo.find).createdAt).toEqual(
        Between(
          new Date('2026-10-01T00:00:00.000Z'),
          new Date('2026-10-01T23:59:59.999Z'),
        ),
      );
    });
  });

  describe('findAllHistory (GET /finance/history)', () => {
    it('bitta kun endi bo`sh emas — Toshkent kunining butun oynasi', async () => {
      const { service, historyRepo } = setup();

      await service.findAllHistory({
        from_date: '2026-10-01',
        to_date: '2026-10-01',
        page: 1,
        limit: 20,
      });

      // Ilgari Between(2026-10-01T00:00Z, 2026-10-01T00:00Z) edi.
      expect(whereOf(historyRepo.findAndCount).createdAt).toEqual(
        Between(OCT_1_START, OCT_1_END),
      );
    });

    it('yaroqsiz sana — avvalgidek 400', async () => {
      const { service, historyRepo } = setup();

      const error: unknown = await service
        .findAllHistory({ from_date: 'abc', page: 1, limit: 20 })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toEqual({
        statusCode: 400,
        message: "Sana formati noto'g'ri: abc",
      });
      expect(historyRepo.findAndCount).not.toHaveBeenCalled();
    });

    it("sana filtrisiz — createdAt sharti yo'q (avvalgidek)", async () => {
      const { service, historyRepo } = setup();

      await service.findAllHistory({ page: 1, limit: 20 });

      expect(whereOf(historyRepo.findAndCount)).not.toHaveProperty('createdAt');
    });
  });

  describe('GaBIPi3Z (2-band) — GET /finance/history tab sonlari {all, income, expense}', () => {
    it('⭐ AYNI filtrlar (kassa turi, sana, manba), operation_type SIZ; all = income + expense + o`tkazma izi juftlari', async () => {
      const { service, historyRepo, cashboxRepo } = setup();
      (cashboxRepo as { find?: jest.Mock }).find = jest
        .fn()
        .mockResolvedValue([{ id: '1' }, { id: '2' }]);
      historyRepo.findAndCount.mockResolvedValue([[], 2]);
      // Tartib: kirim (izsiz), chiqim (izsiz), iz juftlari (har juftda bitta kirim).
      historyRepo.count
        .mockResolvedValueOnce(9)
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1);

      const res = (await service.findAllHistory({
        cashbox_type: 'main' as never,
        operation_type: 'expense' as never,
        source_type: 'manual_expense' as never,
        from_date: '2026-10-01',
        to_date: '2026-10-01',
        page: 1,
        limit: 20,
      })) as { data: { counts: unknown; pagination: { total: number } } };

      expect(res.data.counts).toEqual({ all: 12, income: 9, expense: 2 });
      // Ro'yxat — tanlangan tab (chiqim) bo'yicha, sonlar — tabsiz.
      expect(res.data.pagination.total).toBe(2);
      expect(whereOf(historyRepo.findAndCount).operation_type).toBe('expense');
      // (2026-11-26) «Chiqim» tabida o'tkazma izi yo'q (Raw filtr).
      expect(whereOf(historyRepo.findAndCount).transfer_id).toMatchObject({
        type: 'raw',
      });
      const countWheres = (historyRepo.count.mock.calls as unknown[][]).map(
        (args) => (args[0] as { where: Record<string, unknown> }).where,
      );
      expect(countWheres.map((w) => w.operation_type).sort()).toEqual([
        'expense',
        'income',
        'income',
      ]);
      for (const where of countWheres) {
        expect(where.transfer_id).toMatchObject({ type: 'raw' });
        expect(where.createdAt).toEqual(Between(OCT_1_START, OCT_1_END));
        expect(where.source_type).toBe('manual_expense');
        expect(where.cashbox_id).toEqual(
          whereOf(historyRepo.findAndCount).cashbox_id,
        );
      }
    });

    it('kassa topilmasa — bo`sh javobda ham counts nol', async () => {
      const { service, cashboxRepo } = setup();
      (cashboxRepo as { find?: jest.Mock }).find = jest
        .fn()
        .mockResolvedValue([]);
      const res = (await service.findAllHistory({
        cashbox_type: 'main' as never,
        page: 1,
        limit: 20,
      })) as { data: { counts: unknown } };
      expect(res.data.counts).toEqual({ all: 0, income: 0, expense: 0 });
    });
  });
});
