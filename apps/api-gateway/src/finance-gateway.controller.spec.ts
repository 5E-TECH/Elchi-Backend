import 'reflect-metadata';
import { of } from 'rxjs';

jest.mock('@app/common', () => ({
  // vf4513Zn — tarixdagi foydalanuvchi proyeksiyasi (sof funksiya) haqiqiy.
  ...jest.requireActual('@app/common/security/user-summary'),
  Cashbox_type: {
    BRANCH: 'branch',
    FOR_COURIER: 'for_courier',
    FOR_MARKET: 'for_market',
    MAIN: 'main',
  },
  FinancialSource_type: { MANUAL_EXPENSE: 'manual_expense' },
  Operation_type: { EXPENSE: 'expense', INCOME: 'income' },
  Order_status: { PAID: 'paid', PARTLY_PAID: 'partly_paid', SOLD: 'sold' },
  PaymentMethod: { CASH: 'cash' },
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

import {
  BRANCH_TO_MAIN_HQ_ONLY_MESSAGE,
  FinanceGatewayController,
} from './finance-gateway.controller';
import { ROLES_KEY } from './auth/roles.decorator';

describe('FinanceGatewayController', () => {
  function setup() {
    const financeClient = { send: jest.fn() };
    const identityClient = { send: jest.fn() };
    const branchClient = { send: jest.fn() };
    const orderClient = { send: jest.fn() };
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

  it('IjqTYQks: branch-to-main — only superadmin/admin (owner decision #7: managers do not remit to HQ)', () => {
    // Metadata `@Roles` orqali metodning o'ziga (descriptor.value) yoziladi;
    // metodni to'g'ridan-to'g'ri bog'lanmasdan olish o'rniga descriptordan olamiz.
    const descriptor = Object.getOwnPropertyDescriptor(
      FinanceGatewayController.prototype,
      'paymentBranchToMain',
    );
    const roles = Reflect.getMetadata(ROLES_KEY, descriptor?.value);

    expect(roles).toEqual(['superadmin', 'admin']);
  });

  it.each([
    ['own branch', 'B1'],
    ['another branch', 'B2'],
    ['no branch_id', undefined],
  ])(
    'IjqTYQks: a manager is forbidden (%s) — nothing is sent to branch/finance',
    async (_case, branchId) => {
      const { controller, financeClient, branchClient } = setup();
      const req = {
        user: { sub: 'm1', roles: ['manager'], branch_id: 'B1' },
      } as any;

      await expect(
        controller.paymentBranchToMain(req, {
          branch_id: branchId,
          amount: 1000,
          payment_method: 'cash',
        } as any),
      ).rejects.toThrow(BRANCH_TO_MAIN_HQ_ONLY_MESSAGE);
      expect(financeClient.send).not.toHaveBeenCalled();
      expect(branchClient.send).not.toHaveBeenCalled();
    },
  );

  it.each([['superadmin'], ['admin']])(
    'IjqTYQks: %s receives branch money into the main cashbox',
    async (role) => {
      const { controller, financeClient, branchClient } = setup();
      branchClient.send.mockReturnValue(of({ data: { id: 'B1' } }));
      financeClient.send.mockReturnValue(of({ statusCode: 201, data: {} }));
      const req = { user: { sub: 'hq-1', roles: [role] } } as any;

      await controller.paymentBranchToMain(req, {
        branch_id: 'B1',
        amount: 1000,
        payment_method: 'cash',
      } as any);

      expect(financeClient.send).toHaveBeenCalledWith(
        { cmd: 'finance.cashbox.payment_branch_main' },
        expect.objectContaining({
          branch_id: 'B1',
          amount: 1000,
          created_by: 'hq-1',
        }),
      );
    },
  );

  it('shows all payment history from the manager branch cashbox', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: 'manager-1', roles: ['manager'], branch_id: '16' },
    } as any;
    financeClient.send.mockReturnValue(of({ data: { items: [] } }));

    await controller.findHistory(
      {
        user_id: '999',
        cashbox_type: 'main',
        source_type: 'courier_payment',
      } as any,
      req,
    );

    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.history.find_all' },
      expect.objectContaining({
        user_id: '16',
        cashbox_type: 'branch',
        source_type: 'courier_payment',
      }),
    );
    expect(financeClient.send.mock.calls[0][1]).not.toHaveProperty(
      'operation_type',
    );
  });

  it('asks finance to collapse pass-through pairs for the screen list (2026-11-26)', async () => {
    const { controller, financeClient } = setup();
    financeClient.send.mockReturnValue(of({ data: { items: [] } }));
    const roles: Array<Record<string, unknown>> = [
      { sub: 'sa-1', roles: ['superadmin'] },
      { sub: 'manager-1', roles: ['manager'], branch_id: '16' },
    ];
    for (const user of roles) {
      financeClient.send.mockClear();
      await controller.findHistory(
        { cashbox_type: 'main' } as any,
        {
          user,
        } as any,
      );
      expect(financeClient.send).toHaveBeenCalledWith(
        { cmd: 'finance.history.find_all' },
        expect.objectContaining({ collapse_pass_through: true }),
      );
    }
  });

  it('shows manager branch-to-HQ history from the branch cashbox', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: 'manager-1', roles: ['manager'], branch_id: '16' },
    } as any;
    financeClient.send.mockReturnValue(of({ data: { items: [{ id: 'h1' }] } }));

    await controller.findHistory(
      {
        user_id: 'manager-1',
        cashbox_type: 'main',
        source_type: 'branch_to_main',
        page: 1,
        limit: 100,
      } as any,
      req,
    );

    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.history.find_all' },
      expect.objectContaining({
        user_id: '16',
        cashbox_type: 'branch',
        source_type: 'branch_to_main',
        operation_type: 'expense',
        page: 1,
        limit: 100,
      }),
    );
  });

  it('returns pending manager branch-to-HQ payable when payment history is empty', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: 'manager-1', roles: ['manager'], branch_id: '16' },
    } as any;
    financeClient.send.mockReturnValue(
      of({
        data: {
          items: [],
          pagination: { total: 0, page: 1, limit: 100, totalPages: 0 },
        },
      }),
    );
    jest.spyOn(controller as any, 'buildManagerSettlement').mockResolvedValue({
      berilishi_kerak: 24830000,
      cashbox: {
        id: 'cashbox-16',
        user_id: '16',
        cashbox_type: 'branch',
        balance: 0,
      },
    });

    const response = await controller.findHistory(
      {
        source_type: 'branch_to_main',
        page: 1,
        limit: 100,
      } as any,
      req,
    );

    expect(response.data.items).toEqual([
      expect.objectContaining({
        id: 'pending-branch-to-hq-16',
        is_virtual: true,
        status: 'pending',
        source_type: 'branch_to_main',
        operation_type: 'expense',
        source_user_id: '16',
        amount: 24830000,
      }),
    ]);
    expect(response.data.pagination).toEqual(
      expect.objectContaining({ total: 1, totalPages: 1 }),
    );
  });

  /**
   * AUDIT C1/C2. Ilgari manager paneli bu ikki raqamni gateway'da hisoblardi:
   * har kuryer uchun alohida identity+kassa chaqiruvi va `order.find_all` ni
   * IKKI marta 5 000 qator bilan tortib olish. Filialning jamlanma
   * buyurtmalari 5 000 dan oshgan kuni summa jimgina qirqilib KAM ko'rsata
   * boshlardi. Endi yig'indi ledgerdan, SQL SUM bilan keladi.
   */
  it('yig`indilarni settlement ledgeridan oladi, buyurtmalarni tortmaydi', async () => {
    const {
      controller,
      financeClient,
      identityClient,
      branchClient,
      orderClient,
    } = setup();

    financeClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'finance.cashbox.my') {
        return of({
          data: {
            cashbox: {
              id: 'branch-cashbox-16',
              user_id: '16',
              cashbox_type: 'branch',
              balance: 0,
            },
          },
        });
      }
      if (pattern.cmd === 'finance.history.find_all') {
        return of({ data: { items: [] } });
      }
      return of({ data: {} });
    });

    identityClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'identity.courier.find_by_ids') {
        return of({ data: [{ id: 'courier-1', name: 'Kuryer' }] });
      }
      return of({ data: { id: 'manager-1', branch_id: '16' } });
    });

    branchClient.send.mockReturnValue(
      of({ data: [{ user_id: 'courier-1', role: 'COURIER' }] }),
    );

    orderClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'order.settlement.branch_summary') {
        return of({
          data: { branch_payable: 90_000, courier_receivable: 90_000 },
        });
      }
      return of({ data: {} });
    });

    const response = await (controller as any).buildManagerSettlement({
      sub: 'manager-1',
      roles: ['manager'],
      branch_id: '16',
    });

    expect(response.olinishi_kerak).toBe(90_000);
    expect(response.berilishi_kerak).toBe(90_000);

    // C1: buyurtmalar endi umuman tortilmaydi.
    const orderCmds = orderClient.send.mock.calls.map(
      (call: any[]) => call[0]?.cmd,
    );
    expect(orderCmds).not.toContain('order.find_all');
    expect(orderCmds).toContain('order.settlement.branch_summary');

    // C2: kuryerlar bitta to'plamli chaqiruv bilan olinadi, har biri uchun
    // alohida emas.
    const identityCmds = identityClient.send.mock.calls.map(
      (call: any[]) => call[0]?.cmd,
    );
    expect(identityCmds).toContain('identity.courier.find_by_ids');
    expect(
      identityCmds.filter((cmd: string) => cmd === 'identity.user.find_by_id')
        .length,
    ).toBeLessThanOrEqual(1);
    // Kuryer kassalari endi bittalab so'ralmaydi.
    const financeCmds = financeClient.send.mock.calls.map(
      (call: any[]) => call[0]?.cmd,
    );
    expect(financeCmds).not.toContain('finance.cashbox.find_by_user');
  });

  /**
   * Ledger faqat HQ'ga yetib kelmagan buyurtmalarni sanaydi, shuning uchun
   * "to'langanini ayirish" kerak emas — ilgari o'sha ayirish sana oynasiga
   * bog'liq edi va davr tanlanganda raqam noto'g'ri chiqardi.
   */
  it('to`langan summani ikkinchi marta ayirmaydi', async () => {
    const {
      controller,
      financeClient,
      identityClient,
      branchClient,
      orderClient,
    } = setup();

    financeClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'finance.cashbox.my') {
        return of({
          data: { cashbox: { id: 'c16', user_id: '16', balance: 0 } },
        });
      }
      if (pattern.cmd === 'finance.history.find_all') {
        // Davr ichida HQ'ga 40 000 topshirilgan. (2026-12-19) Qaytarilgan
        // 15 000 000 sanalmaydi; tahrirdan keyingi yangi to'lov — sanaladi.
        return of({
          data: {
            items: [
              { amount: 30_000, correction: null },
              { amount: 15_000_000, correction: { role: 'original' } },
              { amount: 10_000, correction: { role: 'replacement' } },
            ],
          },
        });
      }
      return of({ data: {} });
    });
    identityClient.send.mockReturnValue(of({ data: { id: 'manager-1' } }));
    branchClient.send.mockReturnValue(of({ data: [] }));
    orderClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'order.settlement.branch_summary') {
        return of({ data: { branch_payable: 90_000, courier_receivable: 0 } });
      }
      return of({ data: {} });
    });

    const response = await (controller as any).buildManagerSettlement({
      sub: 'manager-1',
      roles: ['manager'],
      branch_id: '16',
    });

    expect(response.berilishi_kerak).toBe(90_000);
    expect(response.hq_ga_tollangan).toBe(40_000);
    expect(response.hq_qarzi).toBe(0);
  });

  /**
   * (2026-11-11) Filial «Kassa qarzga ishlaydi»: HQ qarzidan ortiq qabul
   * qilgan — daftar `branch_payable` manfiy. Menejer «HQ'ga berilishi kerak»
   * 0 ni, «HQ'dan olinishi kerak» (`hq_qarzi`) musbat summani ko'radi.
   */
  it('manfiy branch_payable — berilishi_kerak 0, hq_qarzi musbat (manager settlement + payable-to-hq)', async () => {
    const {
      controller,
      financeClient,
      identityClient,
      branchClient,
      orderClient,
    } = setup();

    financeClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'finance.cashbox.my') {
        return of({
          data: {
            cashbox: {
              id: 'c16',
              user_id: '16',
              balance: -500_000,
              balance_cash: -500_000,
              balance_card: 0,
            },
          },
        });
      }
      if (pattern.cmd === 'finance.history.find_all') {
        return of({ data: { items: [] } });
      }
      return of({ data: {} });
    });
    identityClient.send.mockReturnValue(of({ data: { id: 'manager-1' } }));
    branchClient.send.mockReturnValue(of({ data: [] }));
    orderClient.send.mockImplementation((pattern: { cmd: string }) => {
      if (pattern.cmd === 'order.settlement.branch_summary') {
        return of({
          data: { branch_payable: -500_000, courier_receivable: 0 },
        });
      }
      return of({ data: {} });
    });
    const user = { sub: 'manager-1', roles: ['manager'], branch_id: '16' };

    const settlement = await (controller as any).buildManagerSettlement(user);
    expect(settlement.berilishi_kerak).toBe(0);
    expect(settlement.hq_qarzi).toBe(500_000);

    const managerView: any = await controller.managerSettlement(
      { user } as any,
      {} as any,
    );
    expect(managerView.data).toMatchObject({
      berilishi_kerak: 0,
      hq_qarzi: 500_000,
    });
    const payable: any = await controller.managerPayableToHq(
      { user } as any,
      {} as any,
    );
    expect(payable.data).toMatchObject({
      berilishi_kerak: 0,
      hq_qarzi: 500_000,
    });
  });

  it('scopes market payment history to the current market cashbox', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: '16', roles: ['market'] },
    } as any;
    financeClient.send.mockReturnValue(of({ data: { items: [] } }));

    await controller.findHistory({ cashbox_type: 'main' } as any, req);

    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.history.find_all' },
      expect.objectContaining({
        user_id: '16',
        cashbox_type: 'for_market',
      }),
    );
  });

  it('requests the market cashbox explicitly for my cashbox', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: '3', role: 'market' },
    } as any;
    financeClient.send.mockReturnValue(of({ data: { cashboxHistory: [] } }));

    await controller.myCashbox(req, {} as any);

    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.cashbox.my' },
      expect.objectContaining({
        user_id: '3',
        roles: ['market'],
        cashbox_type: 'for_market',
      }),
    );
  });

  it('scopes courier payment history to the current courier cashbox', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: '8', roles: ['courier'] },
    } as any;
    financeClient.send.mockReturnValue(of({ data: { items: [] } }));

    await controller.findHistory({ cashbox_type: 'main' } as any, req);

    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.history.find_all' },
      expect.objectContaining({
        user_id: '8',
        cashbox_type: 'for_courier',
      }),
    );
  });

  it('resolves manager user ID to their branch cashbox without 403', async () => {
    const { controller, financeClient, branchClient } = setup();
    const req = {
      user: { sub: '2', roles: ['manager'], branch_id: '16' },
    } as any;
    branchClient.send.mockReturnValue(of({ data: { branch_id: '16' } }));
    financeClient.send.mockReturnValue(
      of({
        data: {
          cashbox: { user_id: '16', cashbox_type: 'branch' },
          history: [],
        },
      }),
    );

    await controller.findCashboxByUser(
      '2',
      { with_history: true, page: 1, limit: 100 } as any,
      req,
    );

    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.cashbox.find_by_user' },
      {
        user_id: '16',
        with_history: true,
        page: 1,
        limit: 100,
        cashbox_type: 'branch',
        // T3 — menejer chekni ko'radi (finance faqat shu bayroq bilan qo'shadi).
        include_receipts: true,
      },
    );
  });

  it('allows a manager to open only their branch history detail', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: '2', roles: ['manager'], branch_id: '16' },
    } as any;
    financeClient.send.mockReturnValue(
      of({
        data: {
          id: 'history-1',
          cashbox: { user_id: '16', cashbox_type: 'branch' },
        },
      }),
    );

    await expect(controller.findHistoryById('1', req)).resolves.toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ id: 'history-1' }),
      }),
    );

    financeClient.send.mockReturnValue(
      of({
        data: {
          id: 'history-2',
          cashbox: { user_id: '99', cashbox_type: 'branch' },
        },
      }),
    );

    await expect(controller.findHistoryById('2', req)).rejects.toThrow(
      "Siz faqat o'z branch'ingiz tarixini ko'ra olasiz",
    );
  });

  it('2crjWf7v: a manager opens a courier cashbox entry of their branch (same rule as the history list)', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: '25', roles: ['manager'], branch_id: '3' },
    } as any;
    const access = jest
      .spyOn(controller as any, 'canManagerAccessUser')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    financeClient.send.mockReturnValue(
      of({
        data: {
          id: '47',
          // Bu faylda @app/common mock: Cashbox_type.FOR_COURIER = 'for_courier'.
          cashbox: { user_id: '26', cashbox_type: 'for_courier' },
        },
      }),
    );

    await expect(controller.findHistoryById('47', req)).resolves.toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ id: '47' }),
      }),
    );
    expect(access).toHaveBeenLastCalledWith(req.user, '26');

    // Boshqa filial kuryeri — yopiq.
    await expect(controller.findHistoryById('47', req)).rejects.toThrow(
      "Siz faqat o'z filialingiz kuryerlari tarixini ko'ra olasiz",
    );
  });

  it('(2026-12-17) history/:id — `include_market_transfer` faqat xodimlarga (SA, admin, menejer, registrator); kuryer va market — false', async () => {
    const cases: Array<
      [Record<string, unknown>, Record<string, unknown>, boolean]
    > = [
      [
        { sub: '1', roles: ['superadmin'] },
        { user_id: '0', cashbox_type: 'main' },
        true,
      ],
      [
        { sub: '3', roles: ['admin'] },
        { user_id: '0', cashbox_type: 'main' },
        true,
      ],
      [
        { sub: '2', roles: ['manager'], branch_id: '16' },
        { user_id: '16', cashbox_type: 'branch' },
        true,
      ],
      [
        { sub: '16', roles: ['market'] },
        { user_id: '16', cashbox_type: 'for_market' },
        false,
      ],
      [
        { sub: '26', roles: ['courier'] },
        { user_id: '26', cashbox_type: 'for_courier' },
        false,
      ],
    ];
    for (const [user, cashbox, expected] of cases) {
      const { controller, financeClient } = setup();
      financeClient.send.mockReturnValue(of({ data: { id: '9', cashbox } }));
      await controller.findHistoryById('9', { user } as any);
      expect(financeClient.send).toHaveBeenCalledWith(
        { cmd: 'finance.history.find_by_id' },
        expect.objectContaining({ id: '9', include_market_transfer: expected }),
      );
    }

    const { controller, financeClient } = setup();
    jest.spyOn(controller as any, 'resolveOwnBranchId').mockResolvedValue('16');
    financeClient.send.mockReturnValue(
      of({
        data: { id: '9', cashbox: { user_id: '16', cashbox_type: 'branch' } },
      }),
    );
    await controller.findHistoryById('9', {
      user: { sub: '7', roles: ['registrator'] },
    });
    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.history.find_by_id' },
      expect.objectContaining({ include_market_transfer: true }),
    );
  });

  it('(2026-12-21) history/:id — `include_transfer_card` (kuryer / market qatorida HQ kartasi) FAQAT superadmin va admin; menejer, registrator, kuryer, market — false', async () => {
    const cases: Array<
      [Record<string, unknown>, Record<string, unknown>, boolean]
    > = [
      [
        { sub: '1', roles: ['superadmin'] },
        { user_id: '37', cashbox_type: 'for_market' },
        true,
      ],
      [
        { sub: '3', roles: ['admin'] },
        { user_id: '37', cashbox_type: 'for_market' },
        true,
      ],
      [
        { sub: '3', role: 'ADMIN' },
        { user_id: '26', cashbox_type: 'for_courier' },
        true,
      ],
      [
        { sub: '2', roles: ['manager'], branch_id: '16' },
        { user_id: '16', cashbox_type: 'branch' },
        false,
      ],
      [
        { sub: '16', roles: ['market'] },
        { user_id: '16', cashbox_type: 'for_market' },
        false,
      ],
      [
        { sub: '26', roles: ['courier'] },
        { user_id: '26', cashbox_type: 'for_courier' },
        false,
      ],
    ];
    for (const [user, cashbox, expected] of cases) {
      const { controller, financeClient } = setup();
      financeClient.send.mockReturnValue(of({ data: { id: '9', cashbox } }));
      await controller.findHistoryById('9', { user } as any);
      expect(financeClient.send).toHaveBeenCalledWith(
        { cmd: 'finance.history.find_by_id' },
        expect.objectContaining({ id: '9', include_transfer_card: expected }),
      );
    }

    const { controller, financeClient } = setup();
    jest.spyOn(controller as any, 'resolveOwnBranchId').mockResolvedValue('16');
    financeClient.send.mockReturnValue(
      of({
        data: { id: '9', cashbox: { user_id: '16', cashbox_type: 'branch' } },
      }),
    );
    await controller.findHistoryById('9', {
      user: { sub: '7', roles: ['registrator'] },
    });
    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.history.find_by_id' },
      expect.objectContaining({ include_transfer_card: false }),
    );
  });

  it('forbids market users from opening non-market cashbox history details', async () => {
    const { controller, financeClient } = setup();
    const req = {
      user: { sub: '16', roles: ['market'] },
    } as any;
    financeClient.send.mockReturnValue(
      of({
        data: {
          id: 'history-branch',
          cashbox: { user_id: '16', cashbox_type: 'branch' },
        },
      }),
    );

    await expect(controller.findHistoryById('1', req)).rejects.toThrow(
      "Siz faqat o'zingizning kassa tarixingizni ko'ra olasiz",
    );
  });

  /**
   * m2DAhYid. Kompaniya holati faqat finance-service'da hisoblanadi —
   * gateway'da ikkinchi (raqobatdosh) formula bo'lsa bu test yiqiladi.
   */
  describe('financialBalance', () => {
    const financeBalance = {
      statusCode: 200,
      message: 'Financial balance infos',
      data: {
        // Misol: MAIN + zanjir (HQ kuryeridagi naqd bilan) − market qarzi
        currentSituation: 40748235.57,
        main: { balance: 94213635.57 },
        chain: {
          chainReceivable: 110336500,
          branchReceivable: 64712000,
          hqReceivable: 45624500,
          providerReceivable: 0,
        },
        branches: {
          branchReceivable: 64712000,
          branchCashboxTotal: 0,
          items: [],
        },
        markets: { marketPayable: 163801900, marketsTotalBalans: -163801900 },
        couriers: { allCourierCashboxes: [], couriersTotalBalanse: 52674500 },
        difference: -53465400,
        formula:
          'main_cashbox + chain_receivable + provider_receivable - market_cashbox_payable',
      },
    };

    it('uzatadi finance-service formulasiga va javobni o`zgartirmaydi', async () => {
      const { controller, financeClient, branchClient } = setup();
      financeClient.send.mockReturnValue(of(financeBalance));

      const response: any = await controller.financialBalance();

      expect(financeClient.send).toHaveBeenCalledTimes(1);
      // G1 / financial-balance-lists — sahifa ro'yxatlarni chizadi, shuning
      // uchun gateway ularni aniq so'raydi (flag'siz finance ro'yxat bermaydi:
      // prod'da "Kuryerlar 0 ta", lekin "jami 90 000").
      expect(financeClient.send).toHaveBeenCalledWith(
        { cmd: 'finance.cashbox.financial_balance' },
        { include_party_lists: true },
      );
      // Filiallar ro'yxatidan o'z hisobini QILMAYDI (HQ tashlab yuborilardi).
      expect(branchClient.send).not.toHaveBeenCalled();
      expect(response).toEqual(financeBalance);
    });

    it('HQ kuryeridagi naqd holatni o`zgartiradi, "Kuryerlar" filial qarzini takrorlamaydi', async () => {
      const { controller, financeClient } = setup();
      financeClient.send.mockReturnValue(of(financeBalance));

      const response: any = await controller.financialBalance();

      expect(response.data.formula).toBe(
        'main_cashbox + chain_receivable + provider_receivable - market_cashbox_payable',
      );
      expect(response.data.chain.hqReceivable).toBeGreaterThan(0);
      expect(response.data.currentSituation).toBeGreaterThan(0);
      expect(response.data.couriers.couriersTotalBalanse).not.toBe(
        response.data.branches.branchReceivable,
      );
    });
  });
});
