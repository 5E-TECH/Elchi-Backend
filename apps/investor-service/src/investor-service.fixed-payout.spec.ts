import { of, throwError } from 'rxjs';
import { Status } from '@app/common';
import { makeTermRepo } from './testing/term-repo.mock';
import { InvestorServiceService } from './investor-service.service';

/**
 * Ega 2026-12-07: investor turlari — sof foydadan, daromaddan va BELGILANGAN
 * OYLIK TO'LOV (summa yoki kapital foizi, har to'liq oy o'tgach, ixtiyoriy
 * tugash sanasi); kabinetdan «To'lov qilish» (Asosiy kassadan).
 */

const NOW = new Date('2026-12-07T07:00:00.000Z'); // 12:00 Toshkent

const INVESTOR = {
  id: '7',
  user_id: '25',
  name: 'Vali Investor',
  phone_number: '+998901112233',
  status: Status.ACTIVE,
  description: null,
  share_percent: null,
  profit_basis: 'fixed',
  monthly_amount: 5_000_000,
  monthly_percent: null,
  share_ends_at: null,
  createdAt: new Date('2026-09-01T00:00:00.000Z'),
  updatedAt: new Date('2026-09-01T00:00:00.000Z'),
  isDeleted: false,
};

const qb = (raw: Record<string, unknown>) => {
  const builder: any = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue(raw),
  };
  return builder;
};

function makeService(
  opts: {
    terms?: any[];
    investor?: Record<string, unknown>;
    investments?: Array<{ amount: number; invested_at: string }>;
    paid?: string;
    spendError?: boolean;
  } = {},
) {
  const investor: any = { ...INVESTOR, ...(opts.investor ?? {}) };
  const investorRepo: any = {
    find: jest.fn().mockResolvedValue([investor]),
    findOne: jest.fn().mockResolvedValue(investor),
    create: jest.fn((dto: any) => dto),
    save: jest.fn((row: any) =>
      Promise.resolve(Object.assign(row, { id: row.id ?? '99' })),
    ),
  };
  const investmentRepo: any = {
    createQueryBuilder: jest.fn(() =>
      qb({ total: '0', count: '0', first_at: null, last_at: null }),
    ),
    find: jest.fn().mockResolvedValue(
      (opts.investments ?? []).map((row, index) => ({
        id: String(index + 1),
        investor_id: '7',
        amount: row.amount,
        invested_at: new Date(row.invested_at),
        isDeleted: false,
      })),
    ),
  };
  const profitRows: any[] = [];
  const profitShareRepo: any = {
    rows: profitRows,
    createQueryBuilder: jest.fn(() =>
      qb({
        paid: opts.paid ?? '0',
        unpaid: '0',
        count: '0',
        last_paid_at: null,
      }),
    ),
    findOne: jest.fn(({ where }: any) =>
      Promise.resolve(
        where?.id
          ? (profitRows.find((row) => row.id === where.id && !row.isDeleted) ??
              null)
          : null,
      ),
    ),
    create: jest.fn((dto: any) => ({ ...dto })),
    save: jest.fn((row: any) => {
      if (!row.id) {
        row.id = String(profitRows.length + 100);
        row.isDeleted = row.isDeleted ?? false;
        profitRows.push(row);
      }
      return Promise.resolve(row);
    }),
  };
  const activityLog: any = {
    log: jest.fn().mockResolvedValue(undefined),
    logChange: jest.fn().mockResolvedValue(undefined),
  };
  const financeClient: any = {
    send: jest.fn((pattern: { cmd: string }) => {
      if (pattern.cmd === 'finance.cashbox.spend' && opts.spendError) {
        return throwError(() => ({
          statusCode: 400,
          message: 'Insufficient cash balance',
        }));
      }
      return of({ data: { to_day: '2026-12-07', items: [] } });
    }),
  };
  const termRepo = makeTermRepo(opts.terms ?? [], investorRepo);
  const service = new InvestorServiceService(
    investorRepo,
    investmentRepo,
    profitShareRepo,
    activityLog,
    financeClient,
    termRepo,
  );
  return {
    service,
    investor,
    investorRepo,
    profitShareRepo,
    financeClient,
    termRepo,
  };
}

const statusOf = (err: unknown): number | undefined =>
  (err as any)?.getError?.()?.statusCode;

const SA = { id: '1', roles: ['superadmin'] };

const FIXED_AMOUNT_TERM = {
  investor_id: '7',
  share_percent: null,
  profit_basis: 'fixed',
  monthly_amount: 5_000_000,
  monthly_percent: null,
  effective_from: '2026-09-15',
};

beforeAll(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout'],
  });
});
afterAll(() => jest.useRealTimers());

describe('belgilangan oylik to`lov — dashboard', () => {
  it('⭐ summa: har to`liq oy o`tgach (15-sentabrdan — 15-okt, 15-noy), moliyaga so`rov yo`q', async () => {
    const { service, financeClient } = makeService({
      terms: [FIXED_AMOUNT_TERM],
    });
    const res: any = await service.getInvestorDashboard('7', 4);

    expect(financeClient.send).not.toHaveBeenCalled();
    // 15-dekabr hali kelmagan (bugun 7-dekabr).
    expect(res.data.summary).toMatchObject({
      accrued_profit: 10_000_000,
      total_unpaid_profit: 10_000_000,
      profit_basis: 'fixed',
      share_started_at: '2026-09-15',
      accrued_through: '2026-12-07',
    });
    expect(
      res.data.monthly.items.map((i: any) => [i.month, i.accrued_amount]),
    ).toEqual([
      ['2026-09', 0],
      ['2026-10', 5_000_000],
      ['2026-11', 5_000_000],
      ['2026-12', 0],
    ]);
    expect(res.data.monthly.items[1]).toMatchObject({
      profit_basis: 'fixed',
      share_percent: null,
    });
    expect(res.data.investor).toMatchObject({
      profit_basis: 'fixed',
      monthly_amount: 5_000_000,
      monthly_percent: null,
      share_ends_at: null,
    });
  });

  it('⭐ foiz: o`sha oy oxirigacha kiritilgan kapitaldan', async () => {
    const { service } = makeService({
      investor: { monthly_amount: null, monthly_percent: 3 },
      terms: [
        {
          ...FIXED_AMOUNT_TERM,
          monthly_amount: null,
          monthly_percent: 3,
          effective_from: '2026-10-01',
        },
      ],
      investments: [
        { amount: 100_000_000, invested_at: '2026-10-01T05:00:00Z' },
        // 1-dekabrdan keyin — 2-oylikka (1-dekabr) kirmaydi.
        { amount: 50_000_000, invested_at: '2026-12-02T05:00:00Z' },
      ],
    });
    const res: any = await service.getInvestorDashboard('7', 2);
    // 1-noyabr: 3% × 100 mln; 1-dekabr: 3% × 100 mln.
    expect(res.data.summary.accrued_profit).toBe(6_000_000);
  });

  it('tugash sanasi: undan keyin oylik hisoblanmaydi', async () => {
    const { service } = makeService({
      investor: { share_ends_at: '2026-11-10' },
      terms: [FIXED_AMOUNT_TERM],
    });
    const res: any = await service.getInvestorDashboard('7', 4);
    // 15-okt — bor; 15-noy — davr 10-noyabrda tugagan, to'liq oy emas.
    expect(res.data.summary.accrued_profit).toBe(5_000_000);
    expect(res.data.summary.accrued_through).toBe('2026-11-10');
  });
});

describe('PUT /investors/:id/share-terms — turlar', () => {
  it('⭐ sof foydadan → oylik summa: yangi versiya, investor nusxasi', async () => {
    const { service, termRepo, investorRepo } = makeService({
      investor: {
        profit_basis: 'net',
        share_percent: 10,
        monthly_amount: null,
      },
      terms: [
        {
          investor_id: '7',
          share_percent: 10,
          profit_basis: 'net',
          effective_from: '2026-11-01',
        },
      ],
    });
    await service.setShareTerms(
      '7',
      {
        profit_basis: 'fixed',
        monthly_amount: 4_000_000,
        effective_from: '2026-12-01',
      },
      SA,
    );
    expect(
      termRepo.rows.map((r: any) => [
        r.profit_basis,
        r.share_percent,
        r.monthly_amount,
        r.effective_from,
        r.effective_to,
      ]),
    ).toEqual([
      ['net', 10, undefined, '2026-11-01', '2026-12-01'],
      ['fixed', null, 4_000_000, '2026-12-01', null],
    ]);
    expect(investorRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        profit_basis: 'fixed',
        share_percent: null,
        monthly_amount: 4_000_000,
        monthly_percent: null,
      }),
    );
  });

  it('tugash sanasi (kelajak ham) saqlanadi; null — muddatsiz', async () => {
    const { service, investor } = makeService({ terms: [FIXED_AMOUNT_TERM] });
    await service.setShareTerms(
      '7',
      {
        profit_basis: 'fixed',
        monthly_amount: 5_000_000,
        effective_from: '2026-09-15',
        ends_at: '2027-09-15',
      },
      SA,
    );
    expect(investor.share_ends_at).toBe('2027-09-15');
    await service.setShareTerms(
      '7',
      {
        profit_basis: 'fixed',
        monthly_amount: 5_000_000,
        effective_from: '2026-09-15',
        ends_at: null,
      },
      SA,
    );
    expect(investor.share_ends_at).toBeNull();
  });

  it.each([
    [
      { profit_basis: 'fixed', monthly_amount: null, monthly_percent: null },
      'summa ham, foiz ham yo`q',
    ],
    [
      { profit_basis: 'fixed', monthly_amount: 1, monthly_percent: 2 },
      'ikkalasi ham',
    ],
    [{ profit_basis: 'fixed', monthly_amount: -5 }, 'manfiy summa'],
    [{ profit_basis: 'fixed', monthly_percent: 120 }, 'foiz > 100'],
    [
      { profit_basis: 'net', share_percent: 10, monthly_amount: 5 },
      'ulushga oylik summa',
    ],
    [
      { profit_basis: 'fixed', monthly_amount: 5, ends_at: '2026-01-01' },
      'tugash investorlik sanasidan oldin',
    ],
  ])('%p → 400 (%s)', async (dto) => {
    const { service, termRepo } = makeService({ terms: [FIXED_AMOUNT_TERM] });
    const err = await service.setShareTerms('7', dto, SA).catch((e) => e);
    expect(statusOf(err)).toBe(400);
    expect(termRepo.update).not.toHaveBeenCalled();
    expect(termRepo.save).not.toHaveBeenCalled();
  });
});

describe('yangi investor — belgilangan oylik to`lov bilan', () => {
  it('⭐ summa va investorlik sanasi bilan birinchi shart', async () => {
    const { service, termRepo, investorRepo } = makeService();
    investorRepo.findOne.mockResolvedValue(null);
    await service.createInvestor(
      {
        name: 'Ali',
        phone_number: '+998901234567',
        profit_basis: 'fixed',
        monthly_amount: 3_000_000,
        share_started_at: '2026-11-01',
      } as any,
      SA,
    );
    expect(investorRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        profit_basis: 'fixed',
        share_percent: null,
        monthly_amount: 3_000_000,
      }),
    );
    expect(termRepo.rows).toEqual([
      expect.objectContaining({
        profit_basis: 'fixed',
        share_percent: null,
        monthly_amount: 3_000_000,
        monthly_percent: null,
        effective_from: '2026-11-01',
      }),
    ]);
  });

  it('turi `fixed`, summa yo`q — 400, investor yozilmaydi', async () => {
    const { service, investorRepo } = makeService();
    investorRepo.findOne.mockResolvedValue(null);
    const err = await service
      .createInvestor(
        {
          name: 'Ali',
          phone_number: '+998901234567',
          profit_basis: 'fixed',
        } as any,
        SA,
      )
      .catch((e) => e);
    expect(statusOf(err)).toBe(400);
    expect(investorRepo.save).not.toHaveBeenCalled();
  });
});

describe('POST /investors/:id/payouts — «To`lov qilish»', () => {
  it('⭐ qator yaratiladi va Asosiy kassadan chiqim bilan «to`landi»', async () => {
    const { service, profitShareRepo, financeClient } = makeService({
      terms: [FIXED_AMOUNT_TERM],
    });
    const res: any = await service.payInvestor(
      '7',
      { amount: 5_000_000, comment: 'Noyabr' },
      SA,
    );
    expect(res.statusCode).toBe(201);
    expect(profitShareRepo.rows).toHaveLength(1);
    expect(profitShareRepo.rows[0]).toMatchObject({
      amount: 5_000_000,
      is_paid: true,
      description: 'Noyabr',
      isDeleted: false,
    });
    expect(financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.cashbox.spend' },
      expect.objectContaining({
        amount: 5_000_000,
        cashbox_type: 'main',
        user_id: '1',
      }),
    );
  });

  it('kassada pul yetmasa — xato, qator o`chiriladi', async () => {
    const { service, profitShareRepo } = makeService({
      terms: [FIXED_AMOUNT_TERM],
      spendError: true,
    });
    const err = await service
      .payInvestor('7', { amount: 5_000_000 }, SA)
      .catch((e) => e);
    expect(err).toBeDefined();
    expect(profitShareRepo.rows[0]).toMatchObject({
      is_paid: false,
      isDeleted: true,
    });
  });

  it.each([[0], [-1], ['abc'], [undefined]])(
    'summa %p — 400, hech narsa yozilmaydi',
    async (amount) => {
      const { service, profitShareRepo } = makeService();
      const err = await service
        .payInvestor('7', { amount }, SA)
        .catch((e) => e);
      expect(statusOf(err)).toBe(400);
      expect(profitShareRepo.rows).toHaveLength(0);
    },
  );

  it('aktorsiz — 403', async () => {
    const { service } = makeService();
    const err = await service
      .payInvestor('7', { amount: 100 }, null)
      .catch((e) => e);
    expect(statusOf(err)).toBe(403);
  });
});
