import { randomUUID } from 'node:crypto';
import { of } from 'rxjs';
import { DataSource } from 'typeorm';
import { RpcException } from '@nestjs/microservices';
import {
  Cashbox_type,
  Operation_type,
  PaymentMethod,
  Source_type,
} from '@app/common';
import { CashboxReceiptService } from '../cashbox-receipt/cashbox-receipt.service';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxCard } from '../entities/cashbox-card.entity';
import { CashboxCardMovement } from '../entities/cashbox-card-movement.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { CashboxReceipt } from '../entities/cashbox-receipt.entity';
import { FinanceSetting } from '../entities/finance-setting.entity';
import { FinancialBalanceHistory } from '../entities/financial-balance-history.entity';
import { PaymentCorrection } from '../entities/payment-correction.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { FinanceServiceService } from '../finance-service.service';
import { FinanceNotificationService } from '../notification/finance-notification.service';
import { FinanceRealtimeService } from '../realtime/finance-realtime.service';
import { ShiftReportService } from '../shift-report/shift-report.service';
import { PaymentCorrectionService } from './payment-correction.service';

/**
 * (2026-12-19, ega) Oddiy «Filialdan bosh ofisga o'tkazma» (naqd va `click`):
 * QAYTARISH va SUMMANI TAHRIRLASH — haqiqiy Postgres. Filial +X, MAIN −X
 * (o'tkazmada — pul tushgan karta ham), daftar `branch_to_hq` orqaga.
 * Daftarning o'zi: `settlement-retreat-branch.pg.spec.ts` (order-service).
 */
const pgUri =
  process.env.FINANCE_OPERATOR_PG_TEST_URI ?? process.env.FINANCE_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

const BRANCH = '15';
const MANAGER = '15001';
const SA = { requester_id: '1', requester_roles: ['superadmin'] };
const { CASH, CLICK } = PaymentMethod;
const { MAIN, BRANCH: BRANCH_BOX } = Cashbox_type;

const errorBody = async (promise: Promise<unknown>): Promise<any> => {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof RpcException) return error.getError();
    throw error;
  }
  throw new Error('xato kutilgan edi');
};

describePg('T6 — filialdan bosh ofisga o`tkazma (haqiqiy Postgres)', () => {
  const schema = `spec_t6bm_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  let finance: FinanceServiceService;
  let corrections: PaymentCorrectionService;
  let receipts: CashboxReceiptService;
  let corrected: jest.SpyInstance;
  let branchDebt = false;
  const outbox = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const activityLog = { log: jest.fn().mockResolvedValue(undefined) };
  const branchClient = {
    send: jest.fn(() =>
      of({
        statusCode: 200,
        data: {
          id: BRANCH,
          name: 'Samarqand',
          type: 'REGIONAL',
          cashbox_debt_enabled: branchDebt,
        },
      }),
    ),
  };
  const identityClient = {
    send: jest.fn((pattern: { cmd: string }, payload: any) => {
      if (pattern.cmd === 'identity.audience.resolve') {
        return of({
          data: {
            items: (payload.user_ids as string[]).map((id) => ({
              id,
              language: 'uz',
            })),
          },
        });
      }
      // Id si filialnikiga (15) teng begona odam — «Qayerdan» ga chiqmasin.
      return of({
        data: ((payload?.ids as string[]) ?? []).map((id) => ({
          id,
          name: `Foydalanuvchi ${id}`,
        })),
      });
    }),
  };

  beforeAll(async () => {
    process.env.RABBITMQ_GATEWAY_QUEUE = 'gateway_queue';
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = new DataSource({
      type: 'postgres',
      url: pgUri,
      schema,
      entities: [
        Cashbox,
        CashboxHistory,
        CashboxCard,
        CashboxCardMovement,
        CashboxReceipt,
        FinancialBalanceHistory,
        FinanceSetting,
        PaymentCorrection,
        Shift,
      ],
      synchronize: true,
    });
    await db.initialize();
    const notifications = new FinanceNotificationService(outbox as never);
    const realtime = new FinanceRealtimeService(outbox as never);
    receipts = new CashboxReceiptService(
      db,
      activityLog as never,
      { send: jest.fn(() => of({})) } as never,
      realtime,
    );
    finance = new FinanceServiceService(
      db.getRepository(Cashbox),
      db.getRepository(CashboxHistory),
      db.getRepository(Shift),
      {} as never,
      {} as never,
      {} as never,
      db.getRepository(FinancialBalanceHistory),
      db,
      activityLog as never,
      { send: jest.fn(() => of({ statusCode: 200, data: {} })) } as never,
      { send: jest.fn(() => of({})) } as never,
      identityClient as never,
      outbox as never,
      notifications,
      undefined,
      undefined,
      realtime,
      undefined,
      undefined,
      receipts,
      undefined,
      branchClient as never,
    );
    jest
      .spyOn(finance as never, 'tryPublishAdvanceNow')
      .mockResolvedValue(undefined as never);
    corrected = jest.spyOn(notifications, 'paymentCorrected');
    corrections = new PaymentCorrectionService(
      db,
      finance,
      activityLog as never,
      outbox as never,
      identityClient as never,
      notifications,
      realtime,
      receipts,
    );
  }, 30_000);

  afterAll(async () => {
    delete process.env.RABBITMQ_GATEWAY_QUEUE;
    delete process.env.FINANCE_REQUIRE_OPEN_SHIFT;
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  let cardId: string;
  beforeEach(async () => {
    delete process.env.FINANCE_REQUIRE_OPEN_SHIFT;
    branchDebt = false;
    await db.query(
      `TRUNCATE TABLE "${schema}".cashbox_history, "${schema}".cashboxes,
        "${schema}".financial_balance_history, "${schema}".payment_corrections,
        "${schema}".finance_settings, "${schema}".cashbox_cards,
        "${schema}".cashbox_receipts, "${schema}".shifts
        RESTART IDENTITY CASCADE`,
    );
    const main = await seed('0', MAIN, 2_000_000, 500_000);
    await seed(BRANCH, BRANCH_BOX, 900_000);
    const card = await db.getRepository(CashboxCard).save(
      db.getRepository(CashboxCard).create({
        cashbox_id: String(main.id),
        name: 'Humo HQ',
        balance: 200_000,
        is_active: true,
        is_default: false,
      } as never),
    );
    cardId = String((card as unknown as { id: string }).id);
    outbox.enqueue.mockClear();
    activityLog.log.mockClear();
    corrected.mockClear();
  });

  const seed = (
    user_id: string,
    cashbox_type: Cashbox_type,
    cash = 0,
    card = 0,
  ) =>
    db.getRepository(Cashbox).save(
      db.getRepository(Cashbox).create({
        user_id,
        cashbox_type,
        balance: cash + card,
        balance_cash: cash,
        balance_card: card,
      }),
    );

  /** Hamma pul: kassalar (naqd / karta) va nomli karta. */
  const money = async () => {
    const boxes = await db
      .getRepository(Cashbox)
      .find({ order: { id: 'ASC' } });
    const card = await db
      .getRepository(CashboxCard)
      .findOneByOrFail({ id: cardId });
    return {
      ...Object.fromEntries(
        boxes.map((row) => [
          row.cashbox_type,
          [
            Number(row.balance),
            Number(row.balance_cash),
            Number(row.balance_card),
          ],
        ]),
      ),
      named: Number(card.balance),
    };
  };

  const pay = async (
    amount: number,
    method: PaymentMethod = CASH,
    extra: Record<string, unknown> = {},
  ) =>
    (await finance.paymentFromBranchToMain({
      branch_id: BRANCH,
      amount,
      payment_method: method,
      created_by: '1',
      dedup_epoch: `gw:${randomUUID()}`,
      ...extra,
    })) as any;

  const rows = (where: Record<string, unknown> = {}) =>
    db.getRepository(CashboxHistory).find({
      where,
      relations: ['cashbox'],
      order: { id: 'ASC' },
    });
  const legOf = async (
    type: Cashbox_type,
    source: Source_type = Source_type.BRANCH_TO_MAIN,
  ) =>
    (await rows({ source_type: source }))
      .filter((row) => row.cashbox.cashbox_type === type)
      .pop()!;

  const reverse = (
    history_id: string,
    extra: Record<string, unknown> = {},
  ): Promise<any> =>
    corrections.reverse({
      history_id,
      reason: 'Adashib kiritilgan summa',
      idempotency_key: randomUUID(),
      ...SA,
      ...extra,
    });
  const correct = (
    history_id: string,
    new_amount: number,
    extra: Record<string, unknown> = {},
  ): Promise<any> =>
    corrections.correctAmount({
      history_id,
      new_amount,
      reason: 'Summa xato yozilgan',
      idempotency_key: randomUUID(),
      ...SA,
      ...extra,
    });

  const ledger = () =>
    outbox.enqueue.mock.calls
      .filter((call) => String(call[1]).startsWith('order.settlement.'))
      .map((call) => {
        const payload = call[2] as Record<string, unknown>;
        return [
          String(call[1]).split('.').pop(),
          payload.level,
          payload.match_value,
          payload.amount,
        ];
      });

  const correctable = async (id: string) =>
    (
      (await finance.findHistoryById(id, {
        include_correctable: true,
      })) as any
    ).data.correctable;

  it('⭐ yangi to`lov: ikkala oyoqda bitta transfer_id; ikkala oyoqdan ham «Qaytarish» va «Tahrirlash» ochiq', async () => {
    await pay(300_000);
    const legs = await rows();
    expect(legs).toHaveLength(2);
    expect(legs[0].transfer_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(legs[1].transfer_id).toBe(legs[0].transfer_id);
    for (const leg of legs) {
      expect(await correctable(String(leg.id))).toMatchObject({
        allowed: true,
        edit_allowed: true,
        transfer: {
          kind: 'branch_payment',
          variant: 'branch',
          receiver: { cashbox_type: 'branch', branch_id: BRANCH },
          courier: null,
          market: null,
        },
      });
    }
  });

  describe.each([
    ['naqd', CASH, false],
    ['o`tkazma, Asosiy karta', CLICK, false],
    ['o`tkazma, nomli karta', CLICK, true],
  ] as const)('%s', (_name, method, named) => {
    const extra = () => (named ? { card_id: cardId } : {});

    it.each([BRANCH_BOX, MAIN])(
      '⭐ to`lov → qaytarish (%s oyog`idan): hamma pul boshlang`ich holatda, daftar branch_to_hq orqaga',
      async (from) => {
        const before = await money();
        await pay(150_000, method, extra());
        expect(await money()).not.toEqual(before);
        const original = await rows();
        outbox.enqueue.mockClear();

        const res = await reverse(String((await legOf(from)).id), {
          notify_user_ids: [MANAGER],
        });
        expect(res.statusCode).toBe(201);
        expect(res.data.correction).toMatchObject({
          action: 'reverse',
          payment_kind: 'branch_payment',
          original_amount: 150_000,
        });
        expect(await money()).toEqual(before);

        // Asl qatorlar o'zgarmagan, har biriga bitta ko'zgu qator.
        const all = await rows();
        expect(all).toHaveLength(4);
        for (const leg of original) {
          const mirror = all.find(
            (row) => String(row.reverses_history_id) === String(leg.id),
          )!;
          expect(mirror.source_type).toBe(Source_type.PAYMENT_REVERSAL);
          expect(mirror.operation_type).not.toBe(leg.operation_type);
          expect(Number(mirror.amount)).toBe(150_000);
          expect(mirror.payment_method).toBe(method);
          expect(mirror.card_id ?? null).toBe(leg.card_id ?? null);
          expect(String(mirror.source_user_id)).toBe(BRANCH);
        }
        expect(ledger()).toEqual([
          ['retreat', 'branch_to_hq', BRANCH, 150_000],
        ]);
        // Faqat filial menejeri — kuryer / market bu to'lovda yo'q.
        expect(
          corrected.mock.calls.map(
            (call) => (call[0] as { recipient_id: string }).recipient_id,
          ),
        ).toEqual([MANAGER]);
      },
    );

    it.each([
      ['kamaytirish', 40_000],
      ['oshirish', 260_000],
    ])(
      '⭐ summa tahriri (%s): natija — xuddi yangi summada to`langandek',
      async (_title, next) => {
        await pay(next, method, extra());
        const expected = await money();
        await reverse(String((await legOf(MAIN)).id));

        await pay(150_000, method, extra());
        const wrong = await legOf(MAIN);
        outbox.enqueue.mockClear();
        const res = await correct(String(wrong.id), next);
        expect(res.statusCode).toBe(201);
        expect(res.data.correction).toMatchObject({
          action: 'edit',
          payment_kind: 'branch_payment',
          original_amount: 150_000,
          new_amount: next,
        });
        expect(await money()).toEqual(expected);
        expect(ledger()).toEqual([
          ['retreat', 'branch_to_hq', BRANCH, 150_000],
          ['advance', 'branch_to_hq', BRANCH, next],
        ]);

        const main = await legOf(MAIN);
        const branch = await legOf(BRANCH_BOX);
        expect(main.transfer_id).toBe(branch.transfer_id);
        expect(main.transfer_id).not.toBe(wrong.transfer_id);
        expect(main.payment_method).toBe(method);
        expect(main.card_id ?? null).toBe(wrong.card_id ?? null);

        // Zanjir: yangi to'lov ham qaytariladi.
        const again = await reverse(String(branch.id));
        expect(again.statusCode).toBe(201);
      },
    );
  });

  it('⭐ bir to`lov bir marta: o`sha kalit — 200 idempotent; boshqa kalit yoki boshqa oyoq — 409', async () => {
    const before = await money();
    await pay(300_000);
    const key = randomUUID();
    const id = String((await legOf(MAIN)).id);
    expect((await reverse(id, { idempotency_key: key })).statusCode).toBe(201);
    const replay = await reverse(id, { idempotency_key: key });
    expect(replay.statusCode).toBe(200);
    expect(replay.data.idempotent).toBe(true);
    for (const type of [MAIN, BRANCH_BOX]) {
      const leg = await legOf(type);
      expect(await errorBody(reverse(String(leg.id)))).toMatchObject({
        statusCode: 409,
        code: 'ALREADY_CORRECTED',
      });
      expect(await errorBody(correct(String(leg.id), 10_000))).toMatchObject({
        statusCode: 409,
        code: 'ALREADY_CORRECTED',
      });
    }
    expect(await money()).toEqual(before);
    expect(await rows()).toHaveLength(4);
  });

  it('⭐ ikki parallel qaytarish (har xil oyoqdan) + parallel yangi to`lov — bittasi o`tadi, deadlock yo`q', async () => {
    await pay(300_000);
    const [a, b, c] = await Promise.allSettled([
      reverse(String((await legOf(MAIN)).id)),
      reverse(String((await legOf(BRANCH_BOX)).id)),
      pay(50_000),
    ]);
    expect(c.status).toBe('fulfilled');
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    const lost = [a, b].find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    )!;
    expect(lost.reason.getError()).toMatchObject({
      statusCode: 409,
      code: 'ALREADY_CORRECTED',
    });
    expect(await money()).toMatchObject({
      branch: [850_000, 850_000, 0],
      main: [2_550_000, 2_050_000, 500_000],
    });
    expect(await db.getRepository(PaymentCorrection).count()).toBe(1);
  });

  it('⭐ asosiy kassada (naqd / nomli karta) pul yetmasa — 409 INSUFFICIENT_BALANCE, hech narsa o`zgarmaydi', async () => {
    await pay(300_000);
    const cashLeg = String((await legOf(MAIN)).id);
    await pay(150_000, CLICK, { card_id: cardId });
    const cardLeg = String((await legOf(MAIN)).id);
    await db.query(
      `UPDATE "${schema}".cashboxes SET balance_cash = 100000, balance = 100000 + balance_card WHERE user_id = '0'`,
    );
    await db.query(`UPDATE "${schema}".cashbox_cards SET balance = 149999`);
    const before = await money();
    outbox.enqueue.mockClear();

    expect(await errorBody(reverse(cashLeg))).toMatchObject({
      statusCode: 409,
      code: 'INSUFFICIENT_BALANCE',
      required: 300_000,
    });
    expect(await errorBody(reverse(cardLeg))).toMatchObject({
      statusCode: 409,
      code: 'INSUFFICIENT_BALANCE',
      required: 150_000,
    });
    expect(await money()).toEqual(before);
    expect(ledger()).toEqual([]);
    expect(await db.getRepository(PaymentCorrection).count()).toBe(0);
  });

  it('⭐ tahrir: filialda bor puldan ortiq — AMOUNT_EXCEEDS + max; «Kassa qarzga ishlaydi» da chegara yo`q', async () => {
    await pay(300_000);
    const id = String((await legOf(MAIN)).id);
    const after = await money();
    // Filialda 600 000 qoldi + qaytadigan 300 000.
    expect(await errorBody(correct(id, 900_001))).toMatchObject({
      statusCode: 409,
      code: 'AMOUNT_EXCEEDS',
      max: 900_000,
    });
    expect(await money()).toEqual(after);

    branchDebt = true;
    expect((await correct(id, 1_000_000)).statusCode).toBe(201);
    expect(await money()).toMatchObject({
      branch: [-100_000, -100_000, 0],
      main: [3_500_000, 3_000_000, 500_000],
    });
  });

  it('⭐ tahrirda chek yangi oyoqlarga ko`chadi (MAIN kirimi + filial chiqimi)', async () => {
    const draft = (await receipts.createDraft({
      kind: 'branch_to_hq',
      file_key: `cashbox-receipt-${randomUUID()}-receipt.jpg`,
      file_sha256: 'd'.repeat(64),
      mime: 'image/jpeg',
      size_bytes: 1000,
      ...SA,
    })) as { data: { receipt_id: string } };
    const receiptId = draft.data.receipt_id;
    const paid = await pay(150_000, CLICK, {
      receipt_policy: { kind: 'branch_to_hq' },
      receipt_id: receiptId,
    });
    expect(paid.data.receipt).toMatchObject({ id: receiptId });

    await correct(String((await legOf(BRANCH_BOX)).id), 120_000);
    const receipt = await db
      .getRepository(CashboxReceipt)
      .findOneByOrFail({ id: receiptId });
    expect(receipt).toMatchObject({
      state: 'linked',
      history_id: String((await legOf(MAIN)).id),
      counter_history_id: String((await legOf(BRANCH_BOX)).id),
    });
    expect(Number(receipt.entered_amount)).toBe(120_000);
  });

  it('eski yozuv (bog`lanmagan) — LEGACY_UNLINKED; muddat o`tgan — WINDOW_EXPIRED; admin — 403', async () => {
    await pay(300_000);
    const id = String((await legOf(MAIN)).id);
    expect(
      await errorBody(reverse(id, { requester_roles: ['admin'] })),
    ).toMatchObject({ statusCode: 403 });

    await db.query(
      `UPDATE "${schema}".cashbox_history SET "createdAt" = now() - interval '31 days'`,
    );
    expect(await correctable(id)).toMatchObject({
      allowed: false,
      code: 'WINDOW_EXPIRED',
    });
    expect(await errorBody(reverse(id))).toMatchObject({
      statusCode: 409,
      code: 'WINDOW_EXPIRED',
    });

    await db.query(`UPDATE "${schema}".cashbox_history SET transfer_id = NULL`);
    expect(await correctable(id)).toMatchObject({
      allowed: false,
      code: 'LEGACY_UNLINKED',
    });
    expect(await errorBody(reverse(id))).toMatchObject({
      statusCode: 409,
      code: 'LEGACY_UNLINKED',
    });
    expect(await db.getRepository(PaymentCorrection).count()).toBe(0);
  });

  it('⭐ smena yopiq (darvoza yoqiq) — qaytarish va tahrir baribir o`tadi', async () => {
    await pay(300_000);
    process.env.FINANCE_REQUIRE_OPEN_SHIFT = 'all';
    const edited = await correct(String((await legOf(MAIN)).id), 200_000);
    expect(edited.statusCode).toBe(201);
    const reversed = await reverse(String((await legOf(MAIN)).id));
    expect(reversed.statusCode).toBe(201);
    expect(await money()).toMatchObject({
      branch: [900_000, 900_000, 0],
      main: [2_500_000, 2_000_000, 500_000],
    });
  });

  it('⭐ teskari qator tafsiloti: «Qayerdan» — filial, id si teng begona odam emas; ro`yxatda ham', async () => {
    await pay(300_000);
    await reverse(String((await legOf(MAIN)).id));
    const mirror = await legOf(MAIN, Source_type.PAYMENT_REVERSAL);
    const detail: any = await finance.findHistoryById(String(mirror.id), {});
    expect(detail.data.source_branch).toMatchObject({
      id: BRANCH,
      name: 'Samarqand',
    });
    expect(detail.data.source_user ?? null).toBeNull();

    const list: any = await finance.findAllHistory({
      cashbox_type: MAIN,
      source_type: Source_type.PAYMENT_REVERSAL,
      page: 1,
      limit: 10,
      include_route: true,
    });
    expect(list.data.items).toHaveLength(1);
    expect(list.data.items[0].source_user ?? null).toBeNull();
    expect(list.data.items[0].route).toMatchObject({
      variant: 'branch',
      branch_id: BRANCH,
      courier: null,
      market: null,
    });
  });

  it('⭐ smena hisoboti (asosiy kassa va filial): qaytarilgan o`tkazma jamidan ayiriladi', async () => {
    // Bir xodim — bitta ochiq smena.
    const open = (cashbox_user_id: string, opened_by: string) =>
      db.getRepository(Shift).save(
        db.getRepository(Shift).create({
          cashbox_user_id,
          opened_by,
          opened_at: new Date(Date.now() - 60_000),
          status: ShiftStatus.OPEN,
        } as never),
      ) as unknown as Promise<Shift>;
    const mainShift = await open('0', '1');
    const branchShift = await open(BRANCH, MANAGER);
    await pay(300_000);
    await reverse(String((await legOf(MAIN)).id));
    await pay(100_000);

    const reports = new ShiftReportService(
      db,
      activityLog as never,
      { listForShift: jest.fn().mockResolvedValue([]) } as never,
      branchClient as never,
      { send: jest.fn(() => of({ data: [] })) } as never,
    );
    const closed_at = new Date(Date.now() + 1_000);
    const main = await reports.buildSnapshot(
      Object.assign(mainShift, { closed_at }),
      1,
    );
    expect(main.branches).toEqual([
      expect.objectContaining({ branch_id: BRANCH, total: 100_000 }),
    ]);
    const branch = await reports.buildSnapshot(
      Object.assign(branchShift, { closed_at }),
      1,
    );
    expect(branch.hq_transfers).toMatchObject({
      total: 100_000,
      reversed: 300_000,
    });
  });

  it('operatsiya amallari: asl kirim va teskari chiqim — alohida qatorlar (iz emas), kassa jamilarida sof 0', async () => {
    const before = await money();
    await pay(300_000);
    await reverse(String((await legOf(MAIN)).id));
    const list: any = await finance.findAllHistory({
      cashbox_type: MAIN,
      page: 1,
      limit: 10,
    });
    expect(
      list.data.items.map((row: { operation_type: string }) =>
        String(row.operation_type),
      ),
    ).toEqual([Operation_type.EXPENSE, Operation_type.INCOME]);
    expect(await money()).toEqual(before);
  });
});
