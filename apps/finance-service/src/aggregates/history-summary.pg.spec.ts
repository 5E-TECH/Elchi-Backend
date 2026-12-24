import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { of } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  Cashbox_type,
  Operation_type,
  PaymentMethod,
  Source_type,
  setBusinessDaySchedule,
} from '@app/common';
import { FinanceServiceService } from '../finance-service.service';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxCard } from '../entities/cashbox-card.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { FinanceCashboxDaily } from '../entities/finance-cashbox-daily.entity';
import { FinanceDailySnapshot } from '../entities/finance-daily-snapshot.entity';
import { FinanceSetting } from '../entities/finance-setting.entity';
import { FinancialBalanceHistory } from '../entities/financial-balance-history.entity';
import { PaymentCorrection } from '../entities/payment-correction.entity';
import { Shift } from '../entities/shift.entity';
import { FinanceDailyService } from './finance-daily.service';

/**
 * «Asosiy kassa» sahifasi: tarix endi sahifama-sahifa, davr jamlari va oy
 * manbalari `finance.history.summary` dan (SQL). Haqiqiy Postgres'da eski yo'l
 * bilan TENGLIK: ilgari frontend `limit=10000` javobidan o'zi hisoblagan —
 * quyidagi `legacy*` funksiyalar Elchi-Frontend `mainCashboxStats.ts` va
 * `passThrough.ts` ning nusxasi (brauzer vaqti o'rniga aniq Toshkent, +5).
 *
 * Asosiy kassa (superadmin / admin) va filial kassasi (menejer), filtrlar
 * bilan va filtrsiz, oy va hafta chegaralarida.
 */
const pgUri =
  process.env.FINANCE_OPERATOR_PG_TEST_URI ?? process.env.FINANCE_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

const BRANCH = '15';
const OTHER_BRANCH = '16';

// ─────────────── eski frontend hisobi (nusxa) ───────────────

type Row = Record<string, any>;

const localDay = (at: Date) =>
  new Date(at.getTime() + 5 * 3_600_000).toISOString().slice(0, 10);
const shiftDay = (key: string, days: number) =>
  new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);

const legacyRowDate = (row: Row): string => {
  const created = row.createdAt || row.created_at || '';
  if (row.correction?.role === 'replacement' && created) return created;
  return row.payment_date || created;
};

const legacyRangeStart = (key: 'today' | 'week' | 'month', now: Date) => {
  const today = localDay(now);
  if (key === 'today') return today;
  if (key === 'month') return `${today.slice(0, 7)}-01`;
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  return shiftDay(today, -(weekday === 0 ? 6 : weekday - 1));
};

const legacyRowsFrom = (rows: Row[], from: string, now: Date) => {
  const to = localDay(now);
  return rows.filter((row) => {
    const at = new Date(legacyRowDate(row));
    if (!Number.isFinite(at.getTime())) return false;
    const day = localDay(at);
    return day >= from && day <= to;
  });
};

const cents = (value: number) => Math.round(value * 100) / 100;

const legacyTotals = (rows: Row[]) => {
  const totals = { income: 0, expense: 0 };
  for (const row of rows) {
    if (row.pass_through === true) continue;
    const amount = Math.abs(Number(row.amount));
    if (row.operation_type === 'income') totals.income += amount;
    else if (row.operation_type === 'expense') totals.expense += amount;
  }
  return { income: cents(totals.income), expense: cents(totals.expense) };
};

const legacySources = (rows: Row[], operation: 'income' | 'expense') => {
  const totals = new Map<string, number>();
  for (const row of rows) {
    if (row.operation_type !== operation || row.pass_through === true) continue;
    const key =
      String(row.source_type ?? '')
        .trim()
        .toLowerCase() || 'unknown';
    totals.set(key, (totals.get(key) ?? 0) + Math.abs(Number(row.amount)));
  }
  return [...totals.entries()]
    .filter(([, amount]) => amount > 0)
    .map(([source_type, amount]) => ({ source_type, amount: cents(amount) }))
    .sort((a, b) => b.amount - a.amount);
};

const legacySummary = (rows: Row[], now: Date) => {
  const period = (key: 'today' | 'week' | 'month') => {
    const from = legacyRangeStart(key, now);
    return {
      from,
      to: localDay(now),
      ...legacyTotals(legacyRowsFrom(rows, from, now)),
    };
  };
  const month = legacyRowsFrom(rows, legacyRangeStart('month', now), now);
  return {
    periods: {
      today: period('today'),
      week: period('week'),
      month: period('month'),
    },
    month_sources: {
      income: legacySources(month, 'income'),
      expense: legacySources(month, 'expense'),
    },
  };
};

/** `collapsePassThroughPairs` (frontend) nusxasi. */
const legacyCollapse = (rows: Row[]): Row[] => {
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const consumed = new Set<string>();
  const out: Row[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (consumed.has(id)) continue;
    const pairId = row.pass_through_pair_id
      ? String(row.pass_through_pair_id)
      : '';
    const partner = pairId && pairId !== id ? byId.get(pairId) : undefined;
    if (row.pass_through === true && partner?.pass_through === true) {
      consumed.add(pairId);
      out.push({ ...row, pass_through_partner: partner });
    } else {
      out.push(row);
    }
  }
  return out;
};

/** Takrorlanadigan «tasodif» (mulberry32) — test har safar bir xil. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

const tashkent = (value: string) => new Date(`${value}+05:00`);

describePg('Kassa tarixi: server jamlari = eski klient hisobi', () => {
  const schema = `spec_hsum_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  let service: FinanceServiceService;
  let daily: FinanceDailyService;
  const box: Record<string, string> = {};
  let namedCard = '';
  let defaultCard = '';

  type Scope = { cashbox_type: Cashbox_type; user_id?: string };
  const MAIN: Scope = { cashbox_type: Cashbox_type.MAIN };
  const OWN_BRANCH: Scope = {
    cashbox_type: Cashbox_type.BRANCH,
    user_id: BRANCH,
  };

  /** Gateway javobi kabi — JSON orqali (sanalar satr). */
  const list = async (
    scope: Scope,
    filters: Record<string, unknown>,
    page: number,
    limit: number,
  ): Promise<{ items: Row[]; pagination: Row }> => {
    const response = await service.findAllHistory({
      ...filters,
      ...scope,
      page,
      limit,
      collapse_pass_through: true,
    } as never);
    return JSON.parse(JSON.stringify((response as Row).data));
  };

  const compare = async (
    scope: Scope,
    filters: Record<string, unknown>,
    now: Date,
  ) => {
    const full = await list(scope, filters, 1, 10_000);
    const expected = legacySummary(full.items, now);
    const actual = await daily.historySummary({ ...filters, ...scope }, now);
    expect({
      periods: actual.data.periods,
      month_sources: actual.data.month_sources,
    }).toEqual(expected);
    return expected;
  };

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = new DataSource({
      type: 'postgres',
      url: pgUri,
      schema,
      entities: [
        Cashbox,
        CashboxCard,
        CashboxHistory,
        FinanceCashboxDaily,
        FinanceDailySnapshot,
        FinanceSetting,
        FinancialBalanceHistory,
        PaymentCorrection,
        Shift,
      ],
      synchronize: true,
    });
    await db.initialize();
    service = new FinanceServiceService(
      db.getRepository(Cashbox),
      db.getRepository(CashboxHistory),
      db.getRepository(Shift),
      {} as never,
      {} as never,
      {} as never,
      db.getRepository(FinancialBalanceHistory),
      db,
      { log: jest.fn() } as never,
      { send: jest.fn(() => of({ data: {} })) } as never,
      { send: jest.fn(() => of({})) } as never,
      { send: jest.fn(() => of({ data: [] })) } as never,
      { enqueue: jest.fn() } as never,
    );
    daily = new FinanceDailyService(db);

    const makeBox = async (user_id: string, cashbox_type: Cashbox_type) =>
      String(
        (
          await db.getRepository(Cashbox).save(
            db.getRepository(Cashbox).create({
              user_id,
              cashbox_type,
              balance: 0,
              balance_cash: 0,
              balance_card: 0,
            }),
          )
        ).id,
      );
    box.main = await makeBox('0', Cashbox_type.MAIN);
    box.branch = await makeBox(BRANCH, Cashbox_type.BRANCH);
    box.other = await makeBox(OTHER_BRANCH, Cashbox_type.BRANCH);
    box.courier = await makeBox('301', Cashbox_type.FOR_COURIER);

    const cards = db.getRepository(CashboxCard);
    const makeCard = async (name: string, is_default: boolean) =>
      String(
        (
          await cards.save(
            cards.create({
              cashbox_id: box.main,
              name,
              is_default,
              balance: 0,
            } as never) as unknown as CashboxCard,
          )
        ).id,
      );
    defaultCard = await makeCard('Asosiy', true);
    namedCard = await makeCard('Humo', false);

    await seed();
  });

  afterAll(async () => {
    setBusinessDaySchedule([]);
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  /** 2026-11-10 … 2026-12-31: oddiy qatorlar, iz juftlari, tuzatishlar. */
  async function seed() {
    const random = seeded(20261224);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const start = tashkent('2026-11-10T00:00:00').getTime();
    const end = tashkent('2026-12-31T12:00:00').getTime();
    const moment = () => new Date(start + random() * (end - start));
    /** Butun va tiyinli summalar aralash. */
    const amount = () =>
      random() < 0.2
        ? Math.round(random() * 9_000_000) / 100
        : Math.ceil(random() * 900) * 1000;
    const paymentDate = (created: Date): Date | null => {
      const kind = random();
      if (kind < 0.45) return null;
      if (kind < 0.7) return created;
      // Orqaga (boshqa kun / hafta / oy) yoki oldinga (ertangi) yozilgan sana.
      const days = kind < 0.92 ? -random() * 40 : random() * 6;
      return new Date(created.getTime() + days * 86_400_000);
    };
    const rows: Row[] = [];
    const add = (row: Row) =>
      rows.push({
        operation_type: Operation_type.INCOME,
        source_type: Source_type.COURIER_PAYMENT,
        payment_method: PaymentMethod.CASH,
        payment_date: null,
        balance_after: 0,
        dedup_epoch: randomUUID(),
        ...row,
      });
    const incomes = [
      Source_type.COURIER_PAYMENT,
      Source_type.BRANCH_TO_MAIN,
      Source_type.SELL,
      Source_type.CORRECTION,
    ];
    const expenses = [
      Source_type.MARKET_PAYMENT,
      Source_type.MANUAL_EXPENSE,
      Source_type.BRANCH_TO_MAIN,
      Source_type.CORRECTION,
    ];
    for (const cashbox_id of [box.main, box.branch, box.other, box.courier]) {
      for (let i = 0; i < 420; i += 1) {
        const createdAt = moment();
        const income = random() < 0.55;
        const payment_method = pick([
          PaymentMethod.CASH,
          PaymentMethod.CLICK,
          PaymentMethod.CLICK_TO_MARKET,
        ]);
        add({
          cashbox_id,
          operation_type: income
            ? Operation_type.INCOME
            : Operation_type.EXPENSE,
          source_type: pick(income ? incomes : expenses),
          amount: amount(),
          payment_method,
          card_id:
            cashbox_id === box.main &&
            payment_method === PaymentMethod.CLICK &&
            random() < 0.5
              ? namedCard
              : null,
          createdAt,
          payment_date: paymentDate(createdAt),
          // Bog'langan, lekin juftsiz oyoqlar ham bor.
          transfer_id: random() < 0.3 ? randomUUID() : null,
          isDeleted: random() < 0.05,
        });
      }
      // O'tkazma izi: bitta to'lovda +X va −X (bir lahzada).
      for (let i = 0; i < 40; i += 1) {
        const createdAt = moment();
        const leg = {
          cashbox_id,
          amount: amount(),
          payment_method: PaymentMethod.CLICK_TO_MARKET,
          transfer_id: randomUUID(),
          createdAt,
          payment_date: paymentDate(createdAt),
        };
        add(leg);
        add({
          ...leg,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.MARKET_PAYMENT,
          // Jufti o'chirilgan oyoq — iz emas, jamlarga kiradi.
          isDeleted: i % 13 === 0,
        });
        // Bir lahzadagi uchinchi, boshqa summali qator — iz emas.
        if (i % 7 === 0) add({ ...leg, amount: leg.amount + 1 });
      }
      // Kun chegaralari (Toshkent): oy, hafta va kunning ikki tomoni.
      for (const day of [
        '2026-11-30',
        '2026-12-01',
        '2026-12-06',
        '2026-12-07',
        '2026-12-13',
        '2026-12-14',
        '2026-12-24',
      ]) {
        for (const time of ['00:00:00.000', '04:59:59.999', '23:59:59.999']) {
          add({
            cashbox_id,
            amount: 777,
            createdAt: tashkent(`${day}T${time}`),
          });
          add({
            cashbox_id,
            amount: 333.33,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.MANUAL_EXPENSE,
            createdAt: tashkent('2026-12-12T12:00:00'),
            payment_date: tashkent(`${day}T${time}`),
          });
        }
      }
    }
    const history = db.getRepository(CashboxHistory);
    for (let i = 0; i < rows.length; i += 200) {
      await history.insert(rows.slice(i, i + 200) as never);
    }

    // Tuzatishlar: tahrir (asl → teskari + yangi), yangisi yana tahrirlangan,
    // va faqat qaytarish. Yangi to'lovda `payment_date` asl nusxasi.
    const corrections = db.getRepository(PaymentCorrection);
    const correct = async (input: {
      cashbox_id: string;
      original: string;
      at: Date;
      next: number | null;
      paid: Date;
      sum: number;
      deleted?: boolean;
    }): Promise<string | null> => {
      const reversal = randomUUID();
      const replacement = input.next === null ? null : randomUUID();
      await corrections.insert({
        action: input.next === null ? 'reverse' : 'edit',
        payment_kind: 'courier_payment',
        original_transfer_id: input.original,
        root_transfer_id: input.original,
        reversal_transfer_id: reversal,
        replacement_transfer_id: replacement,
        original_amount: input.sum,
        new_amount: input.next,
        payment_method: 'cash',
        counterparty_user_id: '301',
        receiver_cashbox_id: input.cashbox_id,
        reason: 'Sinov',
        created_by: '1',
        idempotency_key: randomUUID(),
        root_created_at: input.paid,
        isDeleted: input.deleted ?? false,
      });
      const base = {
        cashbox_id: input.cashbox_id,
        payment_method: PaymentMethod.CASH,
        balance_after: 0,
        createdAt: input.at,
      };
      await history.insert({
        ...base,
        operation_type: Operation_type.EXPENSE,
        source_type: Source_type.PAYMENT_REVERSAL,
        amount: input.sum,
        transfer_id: reversal,
        payment_date: input.at,
        dedup_epoch: randomUUID(),
      });
      if (replacement) {
        await history.insert({
          ...base,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.COURIER_PAYMENT,
          amount: input.next as number,
          transfer_id: replacement,
          payment_date: input.paid,
          dedup_epoch: randomUUID(),
        });
      }
      return replacement;
    };
    for (const cashbox_id of [box.main, box.branch]) {
      for (let i = 0; i < 30; i += 1) {
        const paid = moment();
        const at = new Date(
          Math.min(end, paid.getTime() + random() * 20 * 86_400_000),
        );
        const sum = amount();
        const original = randomUUID();
        await history.insert({
          cashbox_id,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.COURIER_PAYMENT,
          payment_method: PaymentMethod.CASH,
          amount: sum,
          balance_after: 0,
          transfer_id: original,
          createdAt: paid,
          payment_date: paid,
          dedup_epoch: randomUUID(),
        });
        const replacement = await correct({
          cashbox_id,
          original,
          at,
          paid,
          sum,
          next: i % 3 === 0 ? null : sum + 5000,
          deleted: i % 11 === 0,
        });
        if (replacement && i % 4 === 0) {
          await correct({
            cashbox_id,
            original: replacement,
            at: new Date(Math.min(end, at.getTime() + 3 * 86_400_000)),
            paid,
            sum: sum + 5000,
            next: sum + 9000,
          });
        }
      }
    }
  }

  const MOMENTS: Array<[string, string]> = [
    ['oy o‘rtasi, payshanba', '2026-12-24T15:30:00'],
    ['dushanba, yarim tundan 1 daqiqa keyin', '2026-12-14T00:01:00'],
    ['yakshanba, kun oxiri', '2026-12-13T23:59:59.999'],
    ['oyning 1-kuni (hafta o‘tgan oydan boshlangan)', '2026-12-01T03:00:00'],
    ['oyning 3-kuni', '2026-12-03T09:00:00'],
  ];

  describe.each([
    ['superadmin / admin — asosiy kassa', MAIN],
    ['menejer — o‘z filiali kassasi', OWN_BRANCH],
  ])('%s', (_label, scope) => {
    it.each(MOMENTS)(
      'davrlar va oy manbalari eski hisob bilan teng: %s',
      async (_name, at) => {
        const expected = await compare(scope, {}, tashkent(at));
        // Bo'sh taqqoslash emas.
        expect(expected.periods.month.income).toBeGreaterThan(0);
        expect(expected.periods.week.expense).toBeGreaterThan(0);
      },
    );

    it('sana, usul va karta filtrlari bilan ham teng', async () => {
      const now = tashkent('2026-12-24T15:30:00');
      const filters: Array<Record<string, unknown>> = [
        { from_date: '2026-12-10', to_date: '2026-12-24' },
        { from_date: '2026-11-15', to_date: '2026-12-02' },
        { from_date: '2026-12-24', to_date: '2026-12-24' },
        { from_date: '2026-12-20' },
        { to_date: '2026-12-15' },
        { payment_method: 'cash' },
        { payment_method: 'click,click_to_market' },
        { payment_method: 'none' },
        { card_id: namedCard },
        { card_id: defaultCard },
        { card_id: `${namedCard},none`, payment_method: 'click' },
        {
          from_date: '2026-12-01',
          to_date: '2026-12-20',
          payment_method: 'click',
        },
        { source_types: 'courier_payment,market_payment' },
        { created_by: '99' },
      ];
      for (const filter of filters) await compare(scope, filter, now);
    });

    it('sahifalar yig‘indisi = to‘liq ro‘yxat (takror ham, tushib qolgan qator ham yo‘q)', async () => {
      const full = await list(scope, {}, 1, 10_000);
      const expected = legacyCollapse(full.items);
      // Server juftni o'zi birlashtirgan — klientga ish qolmaydi.
      expect(expected).toHaveLength(full.items.length);
      expect(full.pagination.total).toBe(full.items.length);
      expect(
        full.items.filter((row) => row.pass_through_partner).length,
      ).toBeGreaterThan(20);

      const limit = 50;
      const pages: Row[] = [];
      for (let page = 1; page <= Math.ceil(full.items.length / limit); page++) {
        const chunk = await list(scope, {}, page, limit);
        expect(chunk.pagination.total).toBe(full.items.length);
        pages.push(...chunk.items);
      }
      expect(pages.map((row) => row.id)).toEqual(
        full.items.map((row) => row.id),
      );
      expect(pages).toEqual(full.items);
    });
  });

  it('kun almashish soati kartalarga ta‘sir qilmaydi (avvalgidek kalendar kuni), sana filtriga — qiladi', async () => {
    setBusinessDaySchedule([{ from: '2026-12-01', time: '05:00' }]);
    try {
      for (const at of ['2026-12-24T02:00:00', '2026-12-24T15:30:00']) {
        await compare(MAIN, {}, tashkent(at));
        await compare(
          MAIN,
          { from_date: '2026-12-24', to_date: '2026-12-24' },
          tashkent(at),
        );
      }
    } finally {
      setBusinessDaySchedule([]);
    }
  });

  it('boshqa filial kassasi aralashmaydi; kassasi yo‘q filial — nol', async () => {
    const now = tashkent('2026-12-24T15:30:00');
    const own = await daily.historySummary(OWN_BRANCH, now);
    const other = await daily.historySummary(
      { ...OWN_BRANCH, user_id: OTHER_BRANCH },
      now,
    );
    expect(own.data.periods.month).not.toEqual(other.data.periods.month);
    const none = await daily.historySummary(
      { ...OWN_BRANCH, user_id: '999' },
      now,
    );
    expect(none.data.periods.month).toEqual({
      from: '2026-12-01',
      to: '2026-12-24',
      income: 0,
      expense: 0,
    });
    expect(none.data.month_sources).toEqual({ income: [], expense: [] });
  });

  it('noto‘g‘ri sana va usul — 400', async () => {
    await expect(
      daily.historySummary({ from_date: '2026-02-30' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      daily.historySummary({ payment_method: 'bitcoin' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
