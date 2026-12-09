import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { of } from 'rxjs';
import { RpcException } from '@nestjs/microservices';
import { Cashbox_type, Roles, Status } from '@app/common';
import { SalaryLedgerFinance1716000000280 } from '../../../../migrations/1716000000280-SalaryLedgerFinance';
import { FinanceServiceService } from '../finance-service.service';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { Shift } from '../entities/shift.entity';
import { FinancialBalanceHistory } from '../entities/financial-balance-history.entity';
import { OperatorEarning } from '../entities/operator-earning.entity';
import { OperatorPayment } from '../entities/operator-payment.entity';
import { UserSalary } from '../entities/user-salary.entity';
import { SalaryEntry } from '../entities/salary-entry.entity';
import { SalaryRecipient, SalaryService } from './salary.service';

/**
 * Maosh hisobi va to'lovi (ega 2026-12-07) — HAQIQIY Postgres:
 * migratsiya 280 (prod holati, eski qoldiq), oylik hisoblash (proporsional,
 * qayta yurgizish, to'lov kuni surilishi, faol emas, o'tgan oylar), Asosiy
 * kassa / bank / filial kassasidan to'lash, takroriy so'rov, avans,
 * qaytarish, tuzatish, ro'yxat va ruxsatlar.
 *
 * Env (`FINANCE_PG_TEST_URI`) berilmasa skip. O'z vaqtinchalik bazasi.
 */
const pgUri = process.env.FINANCE_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

type Row = Record<string, unknown>;
type Branch = {
  id: string;
  name: string;
  type: string;
  ownership: string;
};

const SA = { id: '1', roles: [Roles.SUPERADMIN] };
const ADMIN = { id: '2', roles: [Roles.ADMIN] };
const M7 = { id: '70', roles: [Roles.MANAGER] };
const M8 = { id: '80', roles: [Roles.MANAGER] };

const OWNED: Branch = { id: '7', name: 'Samarqand', type: 'REGIONAL', ownership: 'owned' };
const PARTNER: Branch = { id: '8', name: 'Hamkor', type: 'REGIONAL', ownership: 'partner' };

const person = (
  id: string,
  over: Partial<SalaryRecipient> = {},
): SalaryRecipient => ({
  id,
  name: `Xodim ${id}`,
  phone_number: null,
  role: Roles.COURIER,
  status: Status.ACTIVE,
  is_deleted: false,
  salary: 3_000_000,
  payment_day: 10,
  hired_at: '2026-01-10',
  salary_payer: null,
  salary_segments: [{ effective_from: '2026-01-10', amount: 3_000_000 }],
  ...over,
});

const statusOf = async (promise: Promise<unknown>): Promise<number | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof RpcException) {
      return Number((error.getError() as { statusCode?: number }).statusCode);
    }
    return -1;
  }
};

describePg('2026-12-07 maosh hisobi — haqiqiy Postgres', () => {
  const dbName = `spec_salary_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  let admin: DataSource;
  let db: DataSource;
  let service: SalaryService;
  const outbox = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const orderClient = {
    send: jest.fn(() => of({ statusCode: 200, data: { leftover: 0 } })),
  };
  const ORIGINAL_SHIFT_ENV = process.env.FINANCE_REQUIRE_OPEN_SHIFT;

  const people: Record<string, SalaryRecipient> = {
    '1': person('1', { role: Roles.SUPERADMIN, salary: 0, salary_segments: [] }),
    '2': person('2', { role: Roles.ADMIN, salary: 0, salary_segments: [] }),
    '70': person('70', { role: Roles.MANAGER, salary: 0, salary_segments: [] }),
    '80': person('80', { role: Roles.MANAGER, salary: 0, salary_segments: [] }),
    // Oylik hisoblash
    '101': person('101', {
      hired_at: '2026-11-25',
      salary_segments: [{ effective_from: '2026-11-25', amount: 3_000_000 }],
    }),
    '103': person('103', { status: Status.INACTIVE }),
    '109': person('109'),
    // To'lov
    '102': person('102', { role: Roles.REGISTRATOR }),
    '104': person('104'),
    '105': person('105', { salary_payer: 'branch' }),
    '106': person('106'),
    '200': person('200', { role: 'market', salary: 0, salary_segments: [] }),
  };
  const branchOfUser: Record<string, Branch> = {
    '70': OWNED,
    '105': OWNED,
    '106': OWNED,
    '80': PARTNER,
    '104': PARTNER,
  };

  const identityClient = {
    send: jest.fn((_pattern: unknown, payload: { user_ids?: string[] }) => {
      const list = Array.isArray(payload?.user_ids)
        ? payload.user_ids.map((id) => people[id]).filter(Boolean)
        : Object.values(people);
      return of({ statusCode: 200, data: list });
    }),
  };
  const branchClient = {
    send: jest.fn(
      (
        pattern: { cmd: string },
        payload: { user_ids?: string[]; id?: string },
      ) => {
        if (pattern.cmd === 'branch.user.find_by_user_ids') {
          return of({
            statusCode: 200,
            data: (payload.user_ids ?? []).map((id) => ({
              user_id: id,
              branch: branchOfUser[id] ?? null,
            })),
          });
        }
        const branch = [OWNED, PARTNER].find((b) => b.id === payload.id);
        return of({ statusCode: branch ? 200 : 404, data: branch ?? null });
      },
    ),
  };

  const dbUrl = () => {
    const url = new URL(pgUri!);
    url.pathname = `/${dbName}`;
    return url.toString();
  };

  const runMigration = async (target: DataSource) => {
    const runner = target.createQueryRunner();
    await runner.connect();
    try {
      await new SalaryLedgerFinance1716000000280().up(runner);
    } finally {
      await runner.release();
    }
  };

  const entries = (userId: string) =>
    db.query<Row[]>(
      `SELECT kind, amount::float AS amount, balance_after::float AS balance_after,
              period, period_start::text AS period_start, period_end::text AS period_end,
              worked_days, period_days, payment_method, cashbox_type,
              branch_id::text AS branch_id, cashbox_history_id::text AS history_id,
              reverses_entry_id::text AS reverses, dedup_key
         FROM finance_schema.salary_entries WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
  const balanceOf = async (userId: string) =>
    Number(
      (
        await db.query<Row[]>(
          `SELECT have_to_pay FROM finance_schema.user_salaries WHERE user_id = $1`,
          [userId],
        )
      )[0]?.have_to_pay ?? 0,
    );
  const cashOf = async (userId: string, type: Cashbox_type) =>
    Number(
      (
        await db.query<Row[]>(
          `SELECT balance FROM finance_schema.cashboxes
            WHERE user_id = $1 AND cashbox_type = $2`,
          [userId, type],
        )
      )[0]?.balance,
    );
  const ledgerFor = (userId: string) =>
    db.query<Row[]>(
      `SELECT amount::float AS amount, source_type::text AS source_type,
              expense_category::text AS expense_category, dedup_key
         FROM finance_schema.financial_balance_history
        WHERE related_user_id = $1 ORDER BY id`,
      [userId],
    );
  const seedAccount = (userId: string, accrualStart: string) =>
    db.getRepository(UserSalary).save(
      db.getRepository(UserSalary).create({
        user_id: userId,
        salary_amount: 0,
        have_to_pay: 0,
        payment_day: 10,
        accrual_start: new Date(accrualStart),
      }),
    );
  /** To'lov testlari: hisoblash boshlanmagan (2099), qoldiq — tuzatish bilan. */
  const fundAccount = async (userId: string, amount: number) => {
    await seedAccount(userId, '2099-01-01T00:00:00Z');
    await service.adjust({
      user_id: userId,
      amount,
      comment: "Boshlang'ich qoldiq",
      idempotency_key: `seed-${userId}`,
      requester: SA,
    });
  };

  beforeAll(async () => {
    process.env.FINANCE_REQUIRE_OPEN_SHIFT = 'off';
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);

    // Prod holati: migratsiya 280 dan oldin — ustunlar va daftar jadvali yo'q.
    const base = new DataSource({
      type: 'postgres',
      url: dbUrl(),
      schema: 'finance_schema',
      entities: [
        Cashbox,
        CashboxHistory,
        Shift,
        FinancialBalanceHistory,
        OperatorEarning,
        OperatorPayment,
        UserSalary,
      ],
      synchronize: false,
    });
    await base.initialize();
    await base.query('CREATE SCHEMA IF NOT EXISTS "finance_schema"');
    await base.synchronize();
    await base.query(
      `ALTER TABLE finance_schema.user_salaries
         DROP COLUMN last_accrued_period,
         DROP COLUMN last_accrued_end,
         DROP COLUMN accrual_start`,
    );
    await base.query(
      `INSERT INTO finance_schema.user_salaries
         (user_id, salary_amount, have_to_pay, payment_day, is_deleted)
       VALUES (900, 2000000, 500000, 5, false),
              (901, 2000000, 0, 5, false),
              (902, 2000000, -100000, 5, true)`,
    );
    await base.destroy();

    db = new DataSource({
      type: 'postgres',
      url: dbUrl(),
      schema: 'finance_schema',
      entities: [
        Cashbox,
        CashboxHistory,
        Shift,
        FinancialBalanceHistory,
        OperatorEarning,
        OperatorPayment,
        UserSalary,
        SalaryEntry,
      ],
      synchronize: false,
      extra: { max: 10 },
    });
    await db.initialize();

    const finance = new FinanceServiceService(
      db.getRepository(Cashbox),
      db.getRepository(CashboxHistory),
      db.getRepository(Shift),
      db.getRepository(UserSalary),
      db.getRepository(OperatorEarning),
      db.getRepository(OperatorPayment),
      db.getRepository(FinancialBalanceHistory),
      db,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      orderClient as never,
      { send: jest.fn() } as never,
      { send: jest.fn(() => of({ statusCode: 200, data: null })) } as never,
      outbox as never,
    );
    service = new SalaryService(
      db,
      finance,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      identityClient as never,
      branchClient as never,
    );
  }, 60_000);

  afterAll(async () => {
    if (ORIGINAL_SHIFT_ENV === undefined) {
      delete process.env.FINANCE_REQUIRE_OPEN_SHIFT;
    } else {
      process.env.FINANCE_REQUIRE_OPEN_SHIFT = ORIGINAL_SHIFT_ENV;
    }
    await db?.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  describe('migratsiya 280', () => {
    it('eski qoldiq — bitta tuzatish yozuvi; o`chirilgan va nol — yo`q; qayta yurgizish xavfsiz', async () => {
      await runMigration(db);
      await runMigration(db);
      const rows = await db.query<Row[]>(
        `SELECT user_id::text AS user_id, kind, amount::float AS amount,
                balance_after::float AS balance_after, dedup_key
           FROM finance_schema.salary_entries ORDER BY id`,
      );
      expect(rows).toEqual([
        {
          user_id: '900',
          kind: 'adjustment',
          amount: 500_000,
          balance_after: 500_000,
          dedup_key: 'legacy-balance:900',
        },
      ]);
      const accounts = await db.query<Row[]>(
        `SELECT count(*)::int AS n FROM finance_schema.user_salaries
          WHERE accrual_start IS NULL`,
      );
      expect(accounts[0].n).toBe(0);
    });

    it('entity jadvalga mos: hisob qatori o`qiladi', async () => {
      const account = await db
        .getRepository(UserSalary)
        .findOneByOrFail({ user_id: '900' });
      expect(account.have_to_pay).toBe(500_000);
      expect(account.last_accrued_end).toBeNull();
      expect(account.accrual_start).toBeInstanceOf(Date);
    });
  });

  describe('oylik hisoblash', () => {
    it('davr o`rtasida ishga kirgan — ishlagan kunlar ulushi; qayta yurgizish — 0', async () => {
      await seedAccount('101', '2026-11-01T00:00:00Z');
      const now = new Date('2026-12-10T05:00:00Z');
      expect(await service.accrueRecipient(people['101'], now)).toBe(1);
      expect(await service.accrueRecipient(people['101'], now)).toBe(0);
      expect(await entries('101')).toEqual([
        expect.objectContaining({
          kind: 'accrual',
          amount: 1_500_000,
          balance_after: 1_500_000,
          period: '2026-12',
          period_start: '2026-11-25',
          period_end: '2026-12-10',
          worked_days: 15,
          period_days: 30,
          dedup_key: 'accrual:101:2026-12-10',
        }),
      ]);
    });

    it('to`lov kuni surildi (10 → 20) — hisoblangan kunlar qayta qo`shilmaydi', async () => {
      people['101'] = { ...people['101'], payment_day: 20 };
      expect(
        await service.accrueRecipient(
          people['101'],
          new Date('2026-12-20T05:00:00Z'),
        ),
      ).toBe(1);
      expect(
        await service.accrueRecipient(
          people['101'],
          new Date('2026-12-25T05:00:00Z'),
        ),
      ).toBe(0);
      const rows = await entries('101');
      expect(rows[1]).toEqual(
        expect.objectContaining({
          amount: 1_000_000,
          period_start: '2026-12-10',
          period_end: '2026-12-20',
          worked_days: 10,
        }),
      );
      expect(await balanceOf('101')).toBe(2_500_000);
      const [account] = await db.query<Row[]>(
        `SELECT last_accrued_period, last_accrued_end::text AS last_end, payment_day
           FROM finance_schema.user_salaries WHERE user_id = 101`,
      );
      expect(account).toEqual({
        last_accrued_period: '2026-12',
        last_end: '2026-12-20',
        payment_day: 20,
      });
    });

    it('faol emas — hisoblanmaydi, lekin kun suriladi (qaytsa o`tgan oy yig`ilmaydi)', async () => {
      await seedAccount('103', '2026-11-01T00:00:00Z');
      expect(
        await service.accrueRecipient(
          people['103'],
          new Date('2026-12-10T05:00:00Z'),
        ),
      ).toBe(0);
      expect(await entries('103')).toEqual([]);
      people['103'] = { ...people['103'], status: Status.ACTIVE };
      expect(
        await service.accrueRecipient(
          people['103'],
          new Date('2027-01-10T05:00:00Z'),
        ),
      ).toBe(1);
      expect(await entries('103')).toEqual([
        expect.objectContaining({
          amount: 3_000_000,
          period_start: '2026-12-10',
          period_end: '2027-01-10',
          period_days: 31,
        }),
      ]);
    });

    it('o`tkazib yuborilgan oylar — hisob boshlanganidan beri har biri (accrual_start)', async () => {
      await seedAccount('109', '2026-09-01T00:00:00Z');
      expect(
        await service.accrueRecipient(
          people['109'],
          new Date('2026-12-10T05:00:00Z'),
        ),
      ).toBe(4);
      expect((await entries('109')).map((row) => row.period)).toEqual([
        '2026-09',
        '2026-10',
        '2026-11',
        '2026-12',
      ]);
      expect(await balanceOf('109')).toBe(12_000_000);
    });
  });

  describe('Asosiy kassadan to`lash', () => {
    beforeAll(async () => {
      await db.getRepository(Cashbox).save(
        db.getRepository(Cashbox).create({
          user_id: '0',
          cashbox_type: Cashbox_type.MAIN,
          balance: 10_000_000,
          balance_cash: 10_000_000,
          balance_card: 0,
        }),
      );
      await fundAccount('102', 2_000_000);
    });

    it('admin naqd to`laydi: kassa −, daftar (maosh, xodim bilan) −, hisob −', async () => {
      const reply = await service.pay({
        user_id: '102',
        amount: 1_500_000,
        method: 'cash',
        comment: 'Noyabr',
        idempotency_key: 'k1',
        requester: ADMIN,
      });
      expect(reply.statusCode).toBe(201);
      expect(reply.data).toEqual(
        expect.objectContaining({
          balance_after: 500_000,
          advance: false,
          idempotent: false,
        }),
      );
      expect(await cashOf('0', Cashbox_type.MAIN)).toBe(8_500_000);
      const [history] = await db.query<Row[]>(
        `SELECT id::text AS id, operation_type::text AS op, source_type::text AS source_type,
                source_id::text AS source_id, source_user_id::text AS source_user_id,
                amount::float AS amount
           FROM finance_schema.cashbox_history WHERE source_type = 'salary'`,
      );
      expect(history).toEqual(
        expect.objectContaining({
          op: 'expense',
          source_id: '102',
          source_user_id: '102',
          amount: 1_500_000,
        }),
      );
      expect(await ledgerFor('102')).toEqual([
        expect.objectContaining({
          amount: -1_500_000,
          source_type: 'salary',
          expense_category: 'salary',
          dedup_key: `cashbox-history:${history.id}`,
        }),
      ]);
      const rows = await entries('102');
      expect(rows[rows.length - 1]).toEqual(
        expect.objectContaining({
          kind: 'payment',
          amount: -1_500_000,
          payment_method: 'cash',
          cashbox_type: 'main',
          history_id: history.id,
        }),
      );
    });

    it('takroriy so`rov (o`sha kalit) — 200, ikkinchi marta yozilmaydi', async () => {
      const reply = await service.pay({
        user_id: '102',
        amount: 1_500_000,
        method: 'cash',
        idempotency_key: 'k1',
        requester: ADMIN,
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.data.idempotent).toBe(true);
      expect(await cashOf('0', Cashbox_type.MAIN)).toBe(8_500_000);
      expect(await ledgerFor('102')).toHaveLength(1);
    });

    it('qoldiqdan ortiq — avans (ega: ruxsat, ogohlantirish bilan)', async () => {
      const reply = await service.pay({
        user_id: '102',
        amount: 1_000_000,
        method: 'cash',
        idempotency_key: 'k2',
        requester: SA,
      });
      expect(reply.data).toEqual(
        expect.objectContaining({ balance_after: -500_000, advance: true }),
      );
    });

    it('kassada pul yetmasa — rad, hech narsa yozilmaydi', async () => {
      const before = (await entries('102')).length;
      expect(
        await statusOf(
          service.pay({
            user_id: '102',
            amount: 9_000_000,
            method: 'cash',
            idempotency_key: 'k3',
            requester: ADMIN,
          }),
        ),
      ).toBe(400);
      expect(await entries('102')).toHaveLength(before);
      expect(await cashOf('0', Cashbox_type.MAIN)).toBe(7_500_000);
    });

    it('smena darvozasi yoqilgan, smena yo`q — rad', async () => {
      process.env.FINANCE_REQUIRE_OPEN_SHIFT = 'main';
      try {
        expect(
          await statusOf(
            service.pay({
              user_id: '102',
              amount: 1000,
              method: 'cash',
              idempotency_key: 'k-shift',
              requester: ADMIN,
            }),
          ),
        ).toBe(400);
      } finally {
        process.env.FINANCE_REQUIRE_OPEN_SHIFT = 'off';
      }
    });

    it('bank: faqat superadmin; kassa o`zgarmaydi, daftar yoziladi', async () => {
      expect(
        await statusOf(
          service.pay({
            user_id: '102',
            amount: 100_000,
            method: 'bank',
            idempotency_key: 'b-admin',
            requester: ADMIN,
          }),
        ),
      ).toBe(403);
      const reply = await service.pay({
        user_id: '102',
        amount: 100_000,
        method: 'bank',
        idempotency_key: 'b1',
        requester: SA,
      });
      expect(reply.statusCode).toBe(201);
      expect(await cashOf('0', Cashbox_type.MAIN)).toBe(7_500_000);
      const ledger = await ledgerFor('102');
      expect(ledger[ledger.length - 1]).toEqual(
        expect.objectContaining({
          amount: -100_000,
          source_type: 'salary',
          expense_category: 'salary',
        }),
      );
    });

    it('rad: maosh olmaydigan rol, filial to`laydigan xodim, menejer Asosiy kassadan', async () => {
      expect(
        await statusOf(
          service.pay({
            user_id: '200',
            amount: 1000,
            method: 'cash',
            idempotency_key: 'x1',
            requester: ADMIN,
          }),
        ),
      ).toBe(400);
      expect(
        await statusOf(
          service.pay({
            user_id: '104',
            amount: 1000,
            method: 'cash',
            idempotency_key: 'x2',
            requester: ADMIN,
          }),
        ),
      ).toBe(400);
      expect(
        await statusOf(
          service.pay({
            user_id: '102',
            amount: 1000,
            method: 'cash',
            idempotency_key: 'x3',
            requester: M7,
          }),
        ),
      ).toBe(403);
    });

    it('qaytarish (superadmin, izoh majburiy): kassaga va daftarga qaytadi, ikkinchisi — takroriy', async () => {
      const payment = (await entries('102')).find(
        (row) => row.dedup_key === 'payment:2:k1',
      )!;
      const [{ id: paymentId }] = await db.query<Row[]>(
        `SELECT id::text AS id FROM finance_schema.salary_entries WHERE dedup_key = 'payment:2:k1'`,
      );
      expect(payment).toBeDefined();
      expect(
        await statusOf(
          service.reverse({
            entry_id: paymentId,
            comment: 'Xato',
            requester: ADMIN,
          }),
        ),
      ).toBe(403);
      expect(
        await statusOf(
          service.reverse({ entry_id: paymentId, comment: '', requester: SA }),
        ),
      ).toBe(400);

      const balanceBefore = await balanceOf('102');
      const reply = await service.reverse({
        entry_id: paymentId,
        comment: 'Xato summa',
        requester: SA,
      });
      expect(reply.statusCode).toBe(201);
      expect(await balanceOf('102')).toBe(balanceBefore + 1_500_000);
      expect(await cashOf('0', Cashbox_type.MAIN)).toBe(9_000_000);
      const ledger = await ledgerFor('102');
      expect(ledger[ledger.length - 1]).toEqual(
        expect.objectContaining({ amount: 1_500_000, source_type: 'salary' }),
      );
      const again = await service.reverse({
        entry_id: paymentId,
        comment: 'Xato summa',
        requester: SA,
      });
      expect(again.statusCode).toBe(200);
      expect(await cashOf('0', Cashbox_type.MAIN)).toBe(9_000_000);

      const account = await service.account({ user_id: '102', requester: SA });
      const reversed = account.data.entries.find(
        (entry) => entry.id === paymentId,
      );
      expect(reversed?.reversed).toBe(true);
    });
  });

  describe('filial kassasidan (menejer)', () => {
    beforeAll(async () => {
      for (const branch of [OWNED, PARTNER]) {
        await db.getRepository(Cashbox).save(
          db.getRepository(Cashbox).create({
            user_id: branch.id,
            cashbox_type: Cashbox_type.BRANCH,
            balance: 3_000_000,
            balance_cash: 3_000_000,
            balance_card: 0,
          }),
        );
      }
      await fundAccount('105', 1_000_000);
      await fundAccount('104', 1_000_000);
      await fundAccount('106', 1_000_000);
      outbox.enqueue.mockClear();
      orderClient.send.mockClear();
    });

    it('o`zimizning filial: kassa −, HQ xarajati (daftar), filialning HQ qarzi kamayadi (advance)', async () => {
      const reply = await service.pay({
        user_id: '105',
        amount: 800_000,
        method: 'cash',
        idempotency_key: 'f1',
        requester: M7,
      });
      expect(reply.statusCode).toBe(201);
      expect(await cashOf('7', Cashbox_type.BRANCH)).toBe(2_200_000);
      expect(await ledgerFor('105')).toEqual([
        expect.objectContaining({ amount: -800_000, source_type: 'salary' }),
      ]);
      const [history] = await db.query<Row[]>(
        `SELECT h.id::text AS id FROM finance_schema.cashbox_history h
           JOIN finance_schema.cashboxes c ON c.id = h.cashbox_id
          WHERE c.user_id = 7 AND h.source_type = 'salary'`,
      );
      expect(outbox.enqueue).toHaveBeenCalledWith(
        'ORDER',
        'order.settlement.advance',
        expect.objectContaining({
          level: 'branch_to_hq',
          match_value: '7',
          amount: 800_000,
          request_id: `salary-payment:${history.id}`,
        }),
        expect.anything(),
      );
      expect(orderClient.send).toHaveBeenCalledWith(
        { cmd: 'order.settlement.advance' },
        expect.objectContaining({ request_id: `salary-payment:${history.id}` }),
      );
      expect((await entries('105')).pop()).toEqual(
        expect.objectContaining({
          kind: 'payment',
          cashbox_type: 'branch',
          branch_id: '7',
        }),
      );
    });

    it('o`zimizning filial to`lovi qaytarilmaydi (HQ qarzi bilan bog`liq)', async () => {
      const [{ id }] = await db.query<Row[]>(
        `SELECT id::text AS id FROM finance_schema.salary_entries WHERE dedup_key = 'payment:70:f1'`,
      );
      expect(
        await statusOf(
          service.reverse({ entry_id: id, comment: 'Xato', requester: SA }),
        ),
      ).toBe(400);
    });

    it('menejer: boshqa filial xodimi, HQ to`laydigan xodim — 403', async () => {
      expect(
        await statusOf(
          service.pay({
            user_id: '104',
            amount: 1000,
            method: 'cash',
            idempotency_key: 'f2',
            requester: M7,
          }),
        ),
      ).toBe(403);
      expect(
        await statusOf(
          service.pay({
            user_id: '106',
            amount: 1000,
            method: 'cash',
            idempotency_key: 'f3',
            requester: M7,
          }),
        ),
      ).toBe(403);
    });

    it('hamkor filial: faqat filial kassasi, kompaniya daftari va advance yo`q; qaytarish — filial kassasiga', async () => {
      outbox.enqueue.mockClear();
      const reply = await service.pay({
        user_id: '104',
        amount: 300_000,
        method: 'cash',
        idempotency_key: 'p1',
        requester: M8,
      });
      expect(reply.statusCode).toBe(201);
      expect(await cashOf('8', Cashbox_type.BRANCH)).toBe(2_700_000);
      expect(await ledgerFor('104')).toEqual([]);
      expect(outbox.enqueue).not.toHaveBeenCalled();

      const [{ id }] = await db.query<Row[]>(
        `SELECT id::text AS id FROM finance_schema.salary_entries WHERE dedup_key = 'payment:80:p1'`,
      );
      const reversed = await service.reverse({
        entry_id: id,
        comment: 'Qaytarildi',
        requester: SA,
      });
      expect(reversed.statusCode).toBe(201);
      expect(await cashOf('8', Cashbox_type.BRANCH)).toBe(3_000_000);
      expect(await ledgerFor('104')).toEqual([]);
      expect(await balanceOf('104')).toBe(1_000_000);
    });
  });

  describe('ro`yxat va ko`rish', () => {
    it('main: admin — HQ to`laydiganlar; filial to`laydiganlar yo`q; menejer — 403', async () => {
      const reply = await service.list({ scope: 'main', requester: ADMIN });
      const ids = reply.data.rows.map((row) => row.user_id);
      expect(ids).toEqual(expect.arrayContaining(['102', '106']));
      expect(ids).not.toContain('104');
      expect(ids).not.toContain('105');
      expect(ids).not.toContain('200');
      expect(
        await statusOf(service.list({ scope: 'main', requester: M7 })),
      ).toBe(403);
    });

    it('branch: menejer — faqat o`z filialining filial to`laydigan xodimlari', async () => {
      const own = await service.list({ scope: 'branch', requester: M7 });
      expect(own.data.rows.map((row) => row.user_id)).toEqual(['105']);
      expect(own.data.rows[0]).toEqual(
        expect.objectContaining({ payer: 'branch', balance: 200_000 }),
      );
      expect(
        await statusOf(
          service.list({ scope: 'branch', branch_id: '8', requester: M7 }),
        ),
      ).toBe(403);
      expect(
        await statusOf(service.list({ scope: 'branch', requester: SA })),
      ).toBe(400);
      const partner = await service.list({
        scope: 'branch',
        branch_id: '8',
        requester: SA,
      });
      expect(partner.data.rows.map((row) => row.user_id)).toEqual(
        expect.arrayContaining(['104', '80']),
      );
    });

    it('ro`yxatdagi «Oxirgi to`lov» — qaytarilgan to`lov emas, undan oldingi amaldagisi', async () => {
      const lastOf102 = async () =>
        (await service.list({ scope: 'main', requester: SA })).data.rows.find(
          (row) => row.user_id === '102',
        )?.last_payment;
      // Eng oxirgisi — bank 100 000 (b1).
      expect(await lastOf102()).toEqual(
        expect.objectContaining({ amount: 100_000, method: 'bank' }),
      );
      const [{ id: bankId }] = await db.query<Row[]>(
        `SELECT id::text AS id FROM finance_schema.salary_entries WHERE dedup_key = 'payment:1:b1'`,
      );
      const reply = await service.reverse({
        entry_id: bankId,
        comment: 'Bank xato',
        requester: SA,
      });
      expect(reply.statusCode).toBe(201);
      // b1 va k1 qaytarilgan — amaldagi oxirgisi k2 (naqd 1 000 000).
      expect(await lastOf102()).toEqual(
        expect.objectContaining({ amount: 1_000_000, method: 'cash' }),
      );
    });

    it('hisobni ko`rish: o`zi, menejer — o`z filiali, boshqalar — 403', async () => {
      expect(
        (
          await service.account({
            user_id: '102',
            requester: { id: '102', roles: [Roles.REGISTRATOR] },
          })
        ).data.balance,
      ).toBe(await balanceOf('102'));
      expect(
        (await service.account({ user_id: '105', requester: M7 })).data.user
          .payer,
      ).toBe('branch');
      expect(
        await statusOf(service.account({ user_id: '102', requester: M7 })),
      ).toBe(403);
      expect(
        await statusOf(
          service.account({
            user_id: '102',
            requester: { id: '105', roles: [Roles.COURIER] },
          }),
        ),
      ).toBe(403);
    });

    it('tuzatish: faqat superadmin, izoh majburiy, 0 — rad', async () => {
      expect(
        await statusOf(
          service.adjust({
            user_id: '102',
            amount: 1000,
            comment: 'Bonus',
            idempotency_key: 'adj-a',
            requester: ADMIN,
          }),
        ),
      ).toBe(403);
      expect(
        await statusOf(
          service.adjust({
            user_id: '102',
            amount: 0,
            comment: 'Bonus',
            idempotency_key: 'adj-0',
            requester: SA,
          }),
        ),
      ).toBe(400);
      const before = await balanceOf('102');
      await service.adjust({
        user_id: '102',
        amount: -50_000,
        comment: 'Jarima',
        idempotency_key: 'adj-1',
        requester: SA,
      });
      await service.adjust({
        user_id: '102',
        amount: -50_000,
        comment: 'Jarima',
        idempotency_key: 'adj-1',
        requester: SA,
      });
      expect(await balanceOf('102')).toBe(before - 50_000);
    });

    it('accrueAll — qulf bilan, xatosiz (to`lov hisoblari 2099 dan — yozuvsiz)', async () => {
      const before = await db.query<Row[]>(
        `SELECT count(*)::int AS n FROM finance_schema.salary_entries`,
      );
      const result = await service.accrueAll(new Date('2026-12-26T05:00:00Z'));
      expect(result).toEqual(
        expect.objectContaining({ locked: true, failed: 0, entries: 0 }),
      );
      const after = await db.query<Row[]>(
        `SELECT count(*)::int AS n FROM finance_schema.salary_entries`,
      );
      expect(after[0].n).toBe(before[0].n);
    });

    it('daftar yig`indisi = qoldiq (har xodim)', async () => {
      const rows = await db.query<Row[]>(
        `SELECT s.user_id::text AS user_id, s.have_to_pay::float AS balance,
                COALESCE(sum(e.amount), 0)::float AS total
           FROM finance_schema.user_salaries s
           LEFT JOIN finance_schema.salary_entries e ON e.user_id = s.user_id
          WHERE s.is_deleted = false
          GROUP BY s.user_id, s.have_to_pay`,
      );
      for (const row of rows) {
        expect({ user: row.user_id, total: row.total }).toEqual({
          user: row.user_id,
          total: row.balance,
        });
      }
    });
  });
});
