import {
  isSalariedRole,
  isSalaryDateKey,
  isSalaryPayer,
  normalizePaymentDay,
  paymentDayFromHireDate,
  Roles,
  SalaryPayer,
  salaryDayDiff,
  tashkentDateKey,
} from '@app/common';
import type { SalaryChange } from '../entities/salary-change.entity';

/**
 * Maosh shartlari (ega 2026-12-07):
 *   • maosh, to'lov kuni, maoshni kim to'lashi va ishga kirgan sanani
 *     O'ZGARTIRISH — faqat superadmin («Admin maoshlarni o'zgartira olmasin,
 *     hech kimning maoshini»). Admin va menejer xodim yaratishi mumkin, lekin
 *     maosh qo'ya olmaydi — maoshni keyin superadmin belgilaydi;
 *   • ishga kirgan sanani yaratuvchi kiritadi (kalendar), bo'lmasa — bugun;
 *   • to'lov kuni sukut bo'yicha ishga kirgan kundan (31 → 30);
 *   • har o'zgarish `salary_changes` jadvaliga yoziladi (kim, qachon, eski →
 *     yangi, qaysi kundan).
 *
 * RMQ'da ValidationPipe yo'q — qiymatlar shu yerda ham tekshiriladi.
 * Xatolar `SalaryTermsError` — servis uni 400/403 RpcException'ga aylantiradi.
 */

export class SalaryTermsError extends Error {
  constructor(
    readonly status: 400 | 403,
    message: string,
  ) {
    super(message);
  }
}

const SALARY_MAX = 10_000_000_000;
/** Ishga kirish sanasi oldinga ko'pi bilan shuncha kun (yangi xodim keyingi oy keladi). */
const HIRED_AT_MAX_FUTURE_DAYS = 62;
const HIRED_AT_MIN = '2000-01-01';

const forbidden = (message: string): never => {
  throw new SalaryTermsError(403, message);
};
const badRequest = (message: string): never => {
  throw new SalaryTermsError(400, message);
};

export const SALARY_ONLY_SUPERADMIN =
  "Maoshni faqat superadmin belgilaydi va o'zgartiradi";

/** `requester` yo'q — ishonchli ichki chaqiruv (seed, migratsiya). */
export function canManageSalaryTerms(
  requester: { roles?: string[] } | undefined,
): boolean {
  if (!requester) return true;
  return (requester.roles ?? []).includes(Roles.SUPERADMIN);
}

export function parseSalaryAmount(value: unknown): number {
  if (value === null || value === '') {
    return badRequest("Maosh bo'sh bo'lishi mumkin emas (maoshsiz — 0)");
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > SALARY_MAX) {
    return badRequest("Maosh 0 yoki musbat son bo'lishi kerak");
  }
  return Math.round(amount * 100) / 100;
}

export function parsePaymentDay(value: unknown): number {
  const day = normalizePaymentDay(value);
  if (day === null) {
    return badRequest("To'lov kuni 1 dan 30 gacha bo'lishi kerak");
  }
  return day;
}

export function parseSalaryPayer(value: unknown): SalaryPayer | null {
  if (value === null || value === '' || value === 'auto') return null;
  if (!isSalaryPayer(value)) {
    return badRequest("Maosh to'lovchisi: hq, branch yoki bo'sh (avtomatik)");
  }
  return value;
}

export function parseHiredAt(value: unknown, today: string): string {
  if (!isSalaryDateKey(value)) {
    return badRequest('Ishga kirgan sana YYYY-MM-DD ko`rinishida bo`lishi kerak');
  }
  if (value < HIRED_AT_MIN) {
    return badRequest('Ishga kirgan sana juda eski');
  }
  if (salaryDayDiff(today, value) > HIRED_AT_MAX_FUTURE_DAYS) {
    return badRequest(
      `Ishga kirgan sana bugundan ${HIRED_AT_MAX_FUTURE_DAYS} kundan oshmasin`,
    );
  }
  return value;
}

export interface SalaryTermsInput {
  salary?: unknown;
  payment_day?: unknown;
  salary_payer?: unknown;
  hired_at?: unknown;
}

export interface CreateSalaryTerms {
  salary: number;
  payment_day: number;
  salary_payer: SalaryPayer | null;
  hired_at: string;
}

/**
 * Yangi xodim maosh shartlari. Superadmin bo'lmagan yaratuvchi maosh
 * (0 dan katta) yoki to'lovchi yuborsa — 403; to'lov kuni esa ishga kirgan
 * kundan olinadi (eski forma yuborgan qiymat e'tiborga olinmaydi).
 */
export function resolveCreateSalaryTerms(
  dto: SalaryTermsInput,
  requester: { roles?: string[] } | undefined,
  role: Roles,
  now: Date = new Date(),
): CreateSalaryTerms {
  const today = tashkentDateKey(now);
  const privileged = canManageSalaryTerms(requester);
  const hired_at =
    dto.hired_at === undefined || dto.hired_at === null || dto.hired_at === ''
      ? today
      : parseHiredAt(dto.hired_at, today);

  const salary =
    dto.salary === undefined || dto.salary === null
      ? 0
      : parseSalaryAmount(dto.salary);
  if (salary > 0 && !privileged) forbidden(SALARY_ONLY_SUPERADMIN);
  if (salary > 0 && !isSalariedRole(role)) {
    badRequest("Bu rol maosh olmaydi");
  }

  const salary_payer =
    dto.salary_payer === undefined ? null : parseSalaryPayer(dto.salary_payer);
  if (salary_payer !== null && !privileged) forbidden(SALARY_ONLY_SUPERADMIN);

  const payment_day =
    privileged && dto.payment_day !== undefined && dto.payment_day !== null
      ? parsePaymentDay(dto.payment_day)
      : paymentDayFromHireDate(hired_at);

  return { salary, payment_day, salary_payer, hired_at };
}

export interface CurrentSalaryTerms {
  role: Roles;
  salary: number | string | null | undefined;
  payment_day: number | null | undefined;
  salary_payer?: SalaryPayer | null;
  hired_at?: string | null;
}

export interface SalaryTermsPatch {
  salary?: number;
  payment_day?: number;
  salary_payer?: SalaryPayer | null;
  hired_at?: string;
}

/**
 * Tahrirlash: faqat QIYMATI o'zgargan maydonlar tekshiriladi (FE forma hamma
 * maydonni qayta yuboradi). O'zgarish superadmin'dan bo'lmasa — 403 (avval
 * o'z-o'zini tahrirlashda jimgina e'tiborsiz qolardi, menejer va admin esa
 * istalgan xodim maoshini o'zgartira olardi).
 */
export function resolveSalaryTermsPatch(
  dto: SalaryTermsInput,
  current: CurrentSalaryTerms,
  requester: { roles?: string[] } | undefined,
  now: Date = new Date(),
): SalaryTermsPatch {
  const patch: SalaryTermsPatch = {};
  const today = tashkentDateKey(now);

  if (dto.salary !== undefined) {
    const salary = parseSalaryAmount(dto.salary);
    if (salary !== Number(current.salary ?? 0)) patch.salary = salary;
  }
  if (dto.payment_day !== undefined) {
    const day = parsePaymentDay(dto.payment_day);
    if (day !== (current.payment_day ?? null)) patch.payment_day = day;
  }
  if (dto.salary_payer !== undefined) {
    const payer = parseSalaryPayer(dto.salary_payer);
    if (payer !== (current.salary_payer ?? null)) patch.salary_payer = payer;
  }
  if (dto.hired_at !== undefined && dto.hired_at !== null && dto.hired_at !== '') {
    const hiredAt = parseHiredAt(dto.hired_at, today);
    if (hiredAt !== (current.hired_at ?? null)) patch.hired_at = hiredAt;
  }

  if (Object.keys(patch).length === 0) return patch;
  if (!canManageSalaryTerms(requester)) forbidden(SALARY_ONLY_SUPERADMIN);
  if (
    patch.salary !== undefined &&
    patch.salary > 0 &&
    !isSalariedRole(current.role)
  ) {
    badRequest('Bu rol maosh olmaydi');
  }
  return patch;
}

/** `salary_changes` qatori (user_id saqlangandan keyin qo'yiladi). */
export type SalaryChangeRow = Omit<
  SalaryChange,
  'id' | 'createdAt' | 'updatedAt' | 'isDeleted' | 'user_id'
>;

export function initialSalaryChange(
  terms: CreateSalaryTerms,
  changedBy: string | null,
): SalaryChangeRow | null {
  if (!(terms.salary > 0)) return null;
  return {
    kind: 'initial',
    old_salary: null,
    new_salary: terms.salary,
    old_payment_day: null,
    new_payment_day: terms.payment_day,
    old_payer: null,
    new_payer: terms.salary_payer,
    old_hired_at: null,
    new_hired_at: terms.hired_at,
    effective_from: terms.hired_at,
    changed_by: changedBy,
    reason: null,
  };
}

export function salaryChangeFromPatch(
  current: CurrentSalaryTerms,
  patch: SalaryTermsPatch,
  changedBy: string | null,
  reason: string | null,
  now: Date = new Date(),
): SalaryChangeRow | null {
  if (Object.keys(patch).length === 0) return null;
  const oldSalary = Number(current.salary ?? 0);
  return {
    kind: 'change',
    old_salary: oldSalary,
    new_salary: patch.salary ?? oldSalary,
    old_payment_day: current.payment_day ?? null,
    new_payment_day: patch.payment_day ?? current.payment_day ?? null,
    old_payer: current.salary_payer ?? null,
    new_payer:
      patch.salary_payer !== undefined
        ? patch.salary_payer
        : (current.salary_payer ?? null),
    old_hired_at: current.hired_at ?? null,
    new_hired_at: patch.hired_at ?? current.hired_at ?? null,
    effective_from: tashkentDateKey(now),
    changed_by: changedBy,
    reason: reason ? reason.slice(0, 500) : null,
  };
}

/**
 * Oylik hisobi uchun stavka bo'laklari: har qator «shu kundan maosh shuncha».
 * Birinchi qator `change` bo'lsa (xodim maoshsiz yaratilgan, keyin maosh
 * qo'yilgan) — undan oldingi kunlar eski maosh bilan (odatda 0).
 */
export function salarySegmentsFromChanges(
  rows: ReadonlyArray<
    Pick<SalaryChange, 'kind' | 'old_salary' | 'new_salary' | 'effective_from'>
  >,
): Array<{ effective_from: string; amount: number }> {
  const segments: Array<{ effective_from: string; amount: number }> = [];
  rows.forEach((row, index) => {
    if (index === 0 && row.kind === 'change') {
      segments.push({
        effective_from: '1970-01-01',
        amount: Number(row.old_salary ?? 0),
      });
    }
    if (row.new_salary === null || row.new_salary === undefined) return;
    segments.push({
      effective_from: String(row.effective_from).slice(0, 10),
      amount: Number(row.new_salary),
    });
  });
  return segments;
}
