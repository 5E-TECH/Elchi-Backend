import { BranchOwnership, SalaryPayer } from '../enums';
import {
  computeSalaryAccrual,
  effectiveSalaryPayer,
  isSalaryDateKey,
  latestDueSalaryPeriod,
  paymentDayFromHireDate,
  salaryPeriodEndingIn,
  tashkentDateKey,
} from './salary';

describe('2026-12-07 maosh davri', () => {
  it('sana tekshiruvi', () => {
    expect(isSalaryDateKey('2026-02-28')).toBe(true);
    expect(isSalaryDateKey('2026-02-29')).toBe(false);
    expect(isSalaryDateKey('2028-02-29')).toBe(true);
    expect(isSalaryDateKey('2026-13-01')).toBe(false);
    expect(isSalaryDateKey(20261207)).toBe(false);
  });

  it('Toshkent sanasi UTC+5', () => {
    expect(tashkentDateKey(new Date('2026-12-07T18:59:59Z'))).toBe(
      '2026-12-07',
    );
    expect(tashkentDateKey(new Date('2026-12-07T19:00:00Z'))).toBe(
      '2026-12-08',
    );
  });

  it('to`lov kuni ishga kirgan kundan, 31 → 30', () => {
    expect(paymentDayFromHireDate('2026-11-15')).toBe(15);
    expect(paymentDayFromHireDate('2026-12-31')).toBe(30);
  });

  it('davr: 12-yanvar … 12-fevral; fevralda 30 → oy oxiri', () => {
    expect(salaryPeriodEndingIn(2026, 2, 12)).toEqual({
      key: '2026-02',
      start: '2026-01-12',
      end: '2026-02-12',
    });
    expect(salaryPeriodEndingIn(2026, 2, 30)).toEqual({
      key: '2026-02',
      start: '2026-01-30',
      end: '2026-02-28',
    });
    expect(salaryPeriodEndingIn(2026, 1, 10)).toEqual({
      key: '2026-01',
      start: '2025-12-10',
      end: '2026-01-10',
    });
  });

  it('oxirgi yetib kelgan davr: to`lov kuni bugun — shu oy', () => {
    expect(latestDueSalaryPeriod('2026-12-07', 7).key).toBe('2026-12');
    expect(latestDueSalaryPeriod('2026-12-06', 7).key).toBe('2026-11');
    expect(latestDueSalaryPeriod('2026-01-05', 7).key).toBe('2025-12');
  });
});

describe('2026-12-07 oylik hisoblash', () => {
  const period = { start: '2026-11-10', end: '2026-12-10' }; // 30 kun

  it('to`liq davr — to`liq maosh', () => {
    expect(
      computeSalaryAccrual({
        period,
        hiredAt: '2026-01-01',
        currentSalary: 3_000_000,
      }),
    ).toEqual({
      amount: 3_000_000,
      worked_days: 30,
      period_days: 30,
      rate: 3_000_000,
    });
  });

  it('davr o`rtasida ishga kirgan — ishlagan kunlar ulushi (ega: proporsional)', () => {
    const result = computeSalaryAccrual({
      period,
      hiredAt: '2026-11-25',
      currentSalary: 3_000_000,
    });
    expect(result.worked_days).toBe(15);
    expect(result.amount).toBe(1_500_000);
  });

  it('davr tugagach ishga kirgan — 0', () => {
    expect(
      computeSalaryAccrual({
        period,
        hiredAt: '2026-12-10',
        currentSalary: 3_000_000,
      }).amount,
    ).toBe(0);
  });

  it('davr o`rtasida maosh o`zgardi — har kun o`z stavkasi bilan', () => {
    const result = computeSalaryAccrual({
      period,
      hiredAt: '2026-01-01',
      currentSalary: 6_000_000,
      segments: [
        { effective_from: '2026-01-01', amount: 3_000_000 },
        { effective_from: '2026-11-25', amount: 6_000_000 },
      ],
    });
    // 15 kun × 100 000 + 15 kun × 200 000
    expect(result.amount).toBe(4_500_000);
    expect(result.rate).toBe(6_000_000);
  });

  it('to`lov kuni oldinga surildi — hisoblangan kunlar qayta qo`shilmaydi', () => {
    // Oldingi hisob 12-10 gacha edi, yangi to`lov kuni 20: 12-10 … 12-20.
    const result = computeSalaryAccrual({
      period: { start: '2026-11-20', end: '2026-12-20' },
      accrueFrom: '2026-12-10',
      hiredAt: '2026-01-01',
      currentSalary: 3_000_000,
    });
    expect(result.worked_days).toBe(10);
    expect(result.amount).toBe(1_000_000);
  });

  it('to`lov kuni orqaga surildi — oradagi kunlar ham qo`shiladi', () => {
    // Oldingi hisob 11-20 gacha, yangi to`lov kuni 10: 11-20 … 01-10.
    const result = computeSalaryAccrual({
      period: { start: '2026-12-10', end: '2027-01-10' },
      accrueFrom: '2026-11-20',
      hiredAt: '2026-01-01',
      currentSalary: 3_100_000,
    });
    expect(result.worked_days).toBe(51);
    expect(result.period_days).toBe(31);
    expect(result.amount).toBe(5_100_000);
  });

  it('maosh davr o`rtasida qo`yilgan (oldin 0)', () => {
    expect(
      computeSalaryAccrual({
        period,
        hiredAt: '2026-01-01',
        currentSalary: 3_000_000,
        segments: [
          { effective_from: '1970-01-01', amount: 0 },
          { effective_from: '2026-12-01', amount: 3_000_000 },
        ],
      }).amount,
    ).toBe(900_000);
  });
});

describe('2026-12-07 maoshni kim to`laydi', () => {
  it('filialsiz yoki HQ filial — doim HQ (belgilangan bo`lsa ham)', () => {
    expect(effectiveSalaryPayer({ explicit: null, branch: null })).toBe(
      SalaryPayer.HQ,
    );
    expect(
      effectiveSalaryPayer({
        explicit: SalaryPayer.BRANCH,
        branch: { id: '1', type: 'HQ', ownership: 'owned' },
      }),
    ).toBe(SalaryPayer.HQ);
  });

  it('belgilanmagan: hamkor filial — filial, o`zimizniki — HQ', () => {
    expect(
      effectiveSalaryPayer({
        branch: { id: '5', type: 'REGIONAL', ownership: BranchOwnership.PARTNER },
      }),
    ).toBe(SalaryPayer.BRANCH);
    expect(
      effectiveSalaryPayer({
        branch: { id: '5', type: 'REGIONAL', ownership: BranchOwnership.OWNED },
      }),
    ).toBe(SalaryPayer.HQ);
  });

  it('superadmin belgilagani ustun', () => {
    expect(
      effectiveSalaryPayer({
        explicit: SalaryPayer.BRANCH,
        branch: { id: '5', type: 'PICKUP', ownership: 'owned' },
      }),
    ).toBe(SalaryPayer.BRANCH);
    expect(
      effectiveSalaryPayer({
        explicit: SalaryPayer.HQ,
        branch: { id: '5', type: 'PICKUP', ownership: 'partner' },
      }),
    ).toBe(SalaryPayer.HQ);
  });
});
