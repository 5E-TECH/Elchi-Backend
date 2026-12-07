import { Roles, SalaryPayer } from '@app/common';
import {
  initialSalaryChange,
  resolveCreateSalaryTerms,
  resolveSalaryTermsPatch,
  salaryChangeFromPatch,
  salarySegmentsFromChanges,
  SalaryTermsError,
} from './salary-terms';

const NOW = new Date('2026-12-07T10:00:00Z');
const SA = { roles: [Roles.SUPERADMIN] };
const ADMIN = { roles: [Roles.ADMIN] };
const MANAGER = { roles: [Roles.MANAGER] };

const statusOf = (fn: () => unknown): number | null => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof SalaryTermsError ? error.status : -1;
  }
};

describe('2026-12-07 maosh shartlari — yaratish', () => {
  it('sanasiz — bugun (Toshkent), to`lov kuni shu kundan', () => {
    expect(
      resolveCreateSalaryTerms({}, MANAGER, Roles.COURIER, NOW),
    ).toEqual({
      salary: 0,
      payment_day: 7,
      salary_payer: null,
      hired_at: '2026-12-07',
    });
  });

  it('Toshkent yarim tunidan keyin — ertangi kun (UTC 19:30 → +5)', () => {
    expect(
      resolveCreateSalaryTerms(
        {},
        SA,
        Roles.ADMIN,
        new Date('2026-12-07T19:30:00Z'),
      ).hired_at,
    ).toBe('2026-12-08');
  });

  it('superadmin maosh, to`lov kuni, to`lovchi beradi', () => {
    expect(
      resolveCreateSalaryTerms(
        {
          salary: 3_000_000,
          payment_day: 12,
          salary_payer: 'branch',
          hired_at: '2026-11-20',
        },
        SA,
        Roles.MANAGER,
        NOW,
      ),
    ).toEqual({
      salary: 3_000_000,
      payment_day: 12,
      salary_payer: SalaryPayer.BRANCH,
      hired_at: '2026-11-20',
    });
  });

  it('admin/menejer maosh yoki to`lovchi bersa — 403; 0 maosh — bo`ladi', () => {
    expect(
      statusOf(() =>
        resolveCreateSalaryTerms({ salary: 1 }, ADMIN, Roles.COURIER, NOW),
      ),
    ).toBe(403);
    expect(
      statusOf(() =>
        resolveCreateSalaryTerms(
          { salary_payer: 'hq' },
          MANAGER,
          Roles.COURIER,
          NOW,
        ),
      ),
    ).toBe(403);
    expect(
      statusOf(() =>
        resolveCreateSalaryTerms({ salary: 0 }, MANAGER, Roles.COURIER, NOW),
      ),
    ).toBeNull();
  });

  it('admin yuborgan to`lov kuni e`tiborsiz — ishga kirgan kundan', () => {
    expect(
      resolveCreateSalaryTerms(
        { payment_day: 3, hired_at: '2026-12-31' },
        ADMIN,
        Roles.REGISTRATOR,
        NOW,
      ).payment_day,
    ).toBe(30);
  });

  it('noto`g`ri qiymatlar — 400', () => {
    for (const dto of [
      { hired_at: '2026-02-30' },
      { hired_at: '07.12.2026' },
      { hired_at: '1999-12-31' },
      { hired_at: '2027-03-01' },
      { salary: -5 },
      { salary: 'abc' },
      { salary: null },
      { payment_day: 31 },
      { salary_payer: 'market' },
    ]) {
      expect(
        statusOf(() =>
          resolveCreateSalaryTerms(
            dto as never,
            SA,
            Roles.ADMIN,
            NOW,
          ),
        ),
      ).toBe(dto.salary === null ? null : 400);
    }
  });

  it('maosh olmaydigan rolga (market) maosh — 400', () => {
    expect(
      statusOf(() =>
        resolveCreateSalaryTerms({ salary: 100 }, SA, Roles.MARKET, NOW),
      ),
    ).toBe(400);
  });

  it('initial tarix qatori — faqat maosh bo`lsa, ishga kirgan kundan', () => {
    const terms = resolveCreateSalaryTerms(
      { salary: 2_000_000, hired_at: '2026-11-15' },
      SA,
      Roles.LOGIST,
      NOW,
    );
    expect(initialSalaryChange(terms, '1')).toMatchObject({
      kind: 'initial',
      new_salary: 2_000_000,
      new_payment_day: 15,
      effective_from: '2026-11-15',
      changed_by: '1',
    });
    expect(
      initialSalaryChange({ ...terms, salary: 0 }, '1'),
    ).toBeNull();
  });
});

describe('2026-12-07 maosh shartlari — tahrirlash', () => {
  const current = {
    role: Roles.COURIER,
    salary: '1000000.00',
    payment_day: 10,
    salary_payer: null,
    hired_at: '2026-01-10',
  };

  it('o`zgarmagan qiymatlar (forma qayta yuborgan) — hech kim uchun 403 emas', () => {
    expect(
      resolveSalaryTermsPatch(
        {
          salary: 1_000_000,
          payment_day: 10,
          salary_payer: null,
          hired_at: '2026-01-10',
        },
        current,
        MANAGER,
        NOW,
      ),
    ).toEqual({});
  });

  it('admin/menejer o`zgartirsa — 403; superadmin — bo`ladi', () => {
    for (const dto of [
      { salary: 1_500_000 },
      { payment_day: 11 },
      { salary_payer: 'hq' },
      { hired_at: '2026-01-11' },
    ]) {
      expect(
        statusOf(() => resolveSalaryTermsPatch(dto, current, ADMIN, NOW)),
      ).toBe(403);
      expect(
        statusOf(() => resolveSalaryTermsPatch(dto, current, MANAGER, NOW)),
      ).toBe(403);
      expect(
        statusOf(() => resolveSalaryTermsPatch(dto, current, SA, NOW)),
      ).toBeNull();
    }
  });

  it('tarix qatori: eski → yangi, bugundan', () => {
    const patch = resolveSalaryTermsPatch(
      { salary: 1_500_000, salary_payer: 'branch' },
      current,
      SA,
      NOW,
    );
    expect(
      salaryChangeFromPatch(current, patch, '1', 'Oshirildi', NOW),
    ).toEqual({
      kind: 'change',
      old_salary: 1_000_000,
      new_salary: 1_500_000,
      old_payment_day: 10,
      new_payment_day: 10,
      old_payer: null,
      new_payer: SalaryPayer.BRANCH,
      old_hired_at: '2026-01-10',
      new_hired_at: '2026-01-10',
      effective_from: '2026-12-07',
      changed_by: '1',
      reason: 'Oshirildi',
    });
    expect(salaryChangeFromPatch(current, {}, '1', null, NOW)).toBeNull();
  });
});

describe('2026-12-07 stavka bo`laklari', () => {
  it('initial + change → ikki bo`lak', () => {
    expect(
      salarySegmentsFromChanges([
        {
          kind: 'initial',
          old_salary: null,
          new_salary: 1_000_000,
          effective_from: '2026-01-10',
        },
        {
          kind: 'change',
          old_salary: 1_000_000,
          new_salary: 1_500_000,
          effective_from: '2026-12-07',
        },
      ]),
    ).toEqual([
      { effective_from: '2026-01-10', amount: 1_000_000 },
      { effective_from: '2026-12-07', amount: 1_500_000 },
    ]);
  });

  it('maoshsiz yaratilib keyin maosh qo`yilgan — oldingi kunlar 0', () => {
    expect(
      salarySegmentsFromChanges([
        {
          kind: 'change',
          old_salary: 0,
          new_salary: 2_000_000,
          effective_from: '2026-12-07',
        },
      ]),
    ).toEqual([
      { effective_from: '1970-01-01', amount: 0 },
      { effective_from: '2026-12-07', amount: 2_000_000 },
    ]);
  });
});
