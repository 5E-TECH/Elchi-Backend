import { BranchOwnership, Roles, SalaryPayer } from '../enums';

/**
 * Maosh hisobi (ega 2026-12-07, Bepost modeli) — identity, finance va gateway
 * bitta joydan o'qiydigan sof qoidalar. Sanalar — `YYYY-MM-DD` satri
 * (Toshkent kuni), vaqt zonasi bu yerda aralashmaydi.
 *
 *   • Maosh davri to'lov kuni bilan chegaralanadi: `payment_day = 12` —
 *     davr 12-yanvar … 12-fevral (12-fevral kirmaydi). Oylik davr TUGAGAN
 *     kuni (12-fevral) xodim hisobiga qo'shiladi.
 *   • Qisqa oyda (fevral) to'lov kuni oy oxiriga suriladi: 30 → 28/29.
 *   • Ishga davr o'rtasida kirgan xodimga — ishlagan kunlari ulushi
 *     (ega: «proporsional»). Davr o'rtasida maosh o'zgarsa — har kun o'sha
 *     kungi stavka bilan.
 */

/** Maosh oladigan rollar (market xodimi, investor, mijoz — yo'q). */
export const SALARIED_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.REGISTRATOR,
  Roles.LOGIST,
  Roles.MANAGER,
  Roles.COURIER,
]);

export const isSalariedRole = (role: unknown): boolean =>
  (SALARIED_ROLES as readonly unknown[]).includes(role);

/** FE ro'yxati bilan bir xil (ega 2026-10-16: 1–30). */
export const SALARY_PAYMENT_DAY_MIN = 1;
export const SALARY_PAYMENT_DAY_MAX = 30;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
/** Toshkent — doimiy UTC+5 (yozgi vaqt yo'q). */
const TASHKENT_OFFSET_MS = 5 * 3_600_000;

const pad = (value: number) => String(value).padStart(2, '0');

/** Haqiqiy kalendar sanasimi (`2026-02-30` — yo'q). */
export function isSalaryDateKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_KEY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Toshkentdagi bugungi sana — `YYYY-MM-DD`. */
export function tashkentDateKey(now: Date = new Date()): string {
  const local = new Date(now.getTime() + TASHKENT_OFFSET_MS);
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(
    local.getUTCDate(),
  )}`;
}

const toUtcMs = (key: string): number => {
  const [y, m, d] = key.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};

const fromUtcMs = (ms: number): string => {
  const date = new Date(ms);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(
    date.getUTCDate(),
  )}`;
};

/** `b − a` kunlarda. */
export function salaryDayDiff(a: string, b: string): number {
  return Math.round((toUtcMs(b) - toUtcMs(a)) / DAY_MS);
}

export function addSalaryDays(key: string, days: number): string {
  return fromUtcMs(toUtcMs(key) + days * DAY_MS);
}

/** Ishga kirgan sanadan to'lov kuni: 31 → 30 (ro'yxat 1–30). */
export function paymentDayFromHireDate(hiredAt: string): number {
  const day = Number(hiredAt.slice(8, 10));
  return Math.min(Math.max(day, SALARY_PAYMENT_DAY_MIN), SALARY_PAYMENT_DAY_MAX);
}

/** Yaroqli to'lov kuni (1–30) yoki null. */
export function normalizePaymentDay(value: unknown): number | null {
  const day = Number(value);
  return Number.isInteger(day) &&
    day >= SALARY_PAYMENT_DAY_MIN &&
    day <= SALARY_PAYMENT_DAY_MAX
    ? day
    : null;
}

/** Shu oydagi to'lov sanasi (qisqa oyda — oy oxiri). */
export function salaryPaymentDate(
  year: number,
  month: number,
  paymentDay: number,
): string {
  const day = Math.min(paymentDay, daysInMonth(year, month));
  return `${year}-${pad(month)}-${pad(day)}`;
}

export interface SalaryPeriod {
  /** `YYYY-MM` — davr TUGAYDIGAN (oylik qo'shiladigan) oy. */
  key: string;
  /** Davr boshi (kiradi). */
  start: string;
  /** Davr oxiri = to'lov sanasi (kirmaydi). */
  end: string;
}

/** `year-month` oyida tugaydigan maosh davri. */
export function salaryPeriodEndingIn(
  year: number,
  month: number,
  paymentDay: number,
): SalaryPeriod {
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  return {
    key: `${year}-${pad(month)}`,
    start: salaryPaymentDate(prevYear, prevMonth, paymentDay),
    end: salaryPaymentDate(year, month, paymentDay),
  };
}

/**
 * Bugun (`today`) yetib kelgan oxirgi davr: shu oyning to'lov sanasi o'tgan
 * yoki bugun bo'lsa — shu oy, aks holda o'tgan oy.
 */
export function latestDueSalaryPeriod(
  today: string,
  paymentDay: number,
): SalaryPeriod {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const current = salaryPeriodEndingIn(year, month, paymentDay);
  if (current.end <= today) return current;
  return salaryPeriodEndingIn(
    month === 1 ? year - 1 : year,
    month === 1 ? 12 : month - 1,
    paymentDay,
  );
}

/** Maosh stavkasi qaysi kundan (identity `salary_changes`). */
export interface SalaryRateSegment {
  effective_from: string;
  amount: number;
}

export interface SalaryAccrual {
  amount: number;
  worked_days: number;
  period_days: number;
  /** Davr oxiridagi stavka (ko'rsatish uchun). */
  rate: number;
}

/**
 * Davr uchun hisoblanadigan oylik: har ishlangan kun — o'sha kungi stavka /
 * davr kunlari. Natija butun so'mga yaxlitlanadi. Ishga kirmagan (yoki davr
 * tugagach kirgan) — 0.
 *
 * `accrueFrom` — oldingi hisob tugagan kun (kirmaydi emas, kiradi). To'lov
 * kuni o'zgarganda: oldinga surilsa (12 → 5) davrning hisoblangan qismi
 * qayta qo'shilmaydi; orqaga surilsa (5 → 12) oradagi kunlar ham shu davr
 * kunlik stavkasi bilan qo'shiladi (hech bir kun tushib qolmaydi va ikki
 * marta sanalmaydi).
 */
export function computeSalaryAccrual(input: {
  period: Pick<SalaryPeriod, 'start' | 'end'>;
  hiredAt: string | null;
  currentSalary: number;
  segments?: readonly SalaryRateSegment[];
  accrueFrom?: string | null;
}): SalaryAccrual {
  const { period } = input;
  const periodDays = Math.max(salaryDayDiff(period.start, period.end), 1);
  const segments = [...(input.segments ?? [])]
    .filter(
      (segment) =>
        isSalaryDateKey(segment.effective_from) &&
        Number.isFinite(Number(segment.amount)),
    )
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  const rateOn = (day: string): number => {
    if (!segments.length) return Math.max(Number(input.currentSalary) || 0, 0);
    let rate = Number(segments[0].amount);
    for (const segment of segments) {
      if (segment.effective_from <= day) rate = Number(segment.amount);
      else break;
    }
    return Math.max(rate, 0);
  };

  const base =
    input.accrueFrom && isSalaryDateKey(input.accrueFrom)
      ? input.accrueFrom
      : period.start;
  const from =
    input.hiredAt && isSalaryDateKey(input.hiredAt) && input.hiredAt > base
      ? input.hiredAt
      : base;
  let total = 0;
  let worked = 0;
  for (
    let day = from;
    day < period.end;
    day = addSalaryDays(day, 1)
  ) {
    total += rateOn(day) / periodDays;
    worked += 1;
  }
  return {
    amount: Math.round(total),
    worked_days: worked,
    period_days: periodDays,
    rate: rateOn(addSalaryDays(period.end, -1)),
  };
}

/**
 * Maoshni kim to'laydi (`SalaryPayer`): filialsiz yoki HQ filial xodimi —
 * doim HQ; qolganlarida superadmin belgilagani, belgilanmagan bo'lsa hamkor
 * filial — filial, o'zimizniki — HQ.
 */
export function effectiveSalaryPayer(input: {
  explicit?: SalaryPayer | string | null;
  branch?: {
    id?: string | null;
    type?: string | null;
    ownership?: string | null;
  } | null;
}): SalaryPayer {
  const branch = input.branch;
  if (!branch?.id || String(branch.type ?? '').toUpperCase() === 'HQ') {
    return SalaryPayer.HQ;
  }
  if (input.explicit === SalaryPayer.HQ || input.explicit === SalaryPayer.BRANCH) {
    return input.explicit;
  }
  return String(branch.ownership ?? '').toLowerCase() === BranchOwnership.PARTNER
    ? SalaryPayer.BRANCH
    : SalaryPayer.HQ;
}

export const isSalaryPayer = (value: unknown): value is SalaryPayer =>
  value === SalaryPayer.HQ || value === SalaryPayer.BRANCH;

/** Maosh yozuvi turlari (`finance_schema.salary_entries.kind`). */
export enum SalaryEntryKind {
  /** Davr oylik hisoblandi (+). */
  ACCRUAL = 'accrual',
  /** Xodimga to'landi (−). */
  PAYMENT = 'payment',
  /** To'lov qaytarildi (+). */
  REVERSAL = 'reversal',
  /** Superadmin qo'lda tuzatdi (±). */
  ADJUSTMENT = 'adjustment',
}

/** Maosh to'lovi usuli: naqd, karta yoki bank (kassasiz, faqat superadmin). */
export const SALARY_PAYMENT_METHODS = ['cash', 'click', 'bank'] as const;
export type SalaryPaymentMethod = (typeof SALARY_PAYMENT_METHODS)[number];

/** Maosh RMQ naqshlari (identity ↔ finance ↔ gateway). */
export const SALARY_PATTERNS = {
  /** identity: maosh oluvchilar va shartlari (`include_ids` — qoldig'i borlar ham). */
  RECIPIENTS: 'identity.salary.recipients',
  /** identity: bitta xodimning maosh shartlari o'zgarishi tarixi. */
  CHANGES: 'identity.salary.changes',
  /** finance: maosh ro'yxati (kassa bo'yicha, qoldiq bilan). */
  LIST: 'finance.salary.list',
  /** finance: bitta xodimning maosh hisobi (qoldiq, yozuvlar). */
  ACCOUNT: 'finance.salary.account',
  /** finance: maosh to'lash. */
  PAY: 'finance.salary.pay',
  /** finance: to'lovni qaytarish (superadmin). */
  REVERSE: 'finance.salary.reverse',
  /** finance: qo'lda tuzatish (superadmin). */
  ADJUST: 'finance.salary.adjust',
  /** finance: oylik hisoblashni hozir yurgizish (superadmin, tekshiruv). */
  ACCRUE_NOW: 'finance.salary.accrue_now',
} as const;

/**
 * (2026-12-07) «Xodimlar oyligi» (daftar `salary`) kategoriyasi bilan oddiy
 * chiqim / Balans yozuvi — rad etiladi: maosh faqat «Maosh to'lash» orqali
 * (xodim tanlanadi, uning hisobidan ayriladi — Bepost oqimi).
 */
export const SALARY_VIA_PAYOUT_MESSAGE =
  "Maosh «Maosh to'lash» orqali to'lanadi — xodimni tanlang, summa uning maosh hisobidan ayriladi";
