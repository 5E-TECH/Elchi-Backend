import type { CityServiceLevel } from './city-order.contract';

/**
 * ELCHI TEZKOR — ISH VAQTI VA CUT-OFF (BE-02 PR-B, T-01 guard, M-19, AD-04).
 *
 * Sof funksiyalar: Toshkent vaqti (UTC+5, yozgi vaqt yo'q), `tezkor_settings`
 * `calendar` / `cutoff` guruhlari va olish nuqtasining `work_hours` i
 * bo'yicha buyurtma yaratishga ruxsat. Ish vaqtidan tashqarida buyurtma
 * yaratilmaydi — do'kon qoralama saqlaydi (M-19, `draft_allowed: true`).
 *
 * Sozlama kalitlari (guruh payload'i — to'liq qiymat, 2 bosqichli tasdiq):
 *   calendar: { work_start: "09:00", work_end: "21:00",
 *               working_weekdays: [1..7] (1 = dushanba), holidays: ["YYYY-MM-DD"] }
 *   cutoff:   { standard_until: "HH:MM" | null, express_until: "HH:MM" | null,
 *               standard_min_point_open_minutes: 120,
 *               express_min_point_open_minutes: number | null }
 * Kalit yo'q / noto'g'ri — sukut (dizayn: 09:00–21:00, standart: nuqta
 * ≥ 2 soat ochiq). Tezkor uchun [N] daqiqa dizaynda yo'q — sozlanmagan
 * bo'lsa standart qoida (qattiqroq) qo'llanadi.
 */

export const TASHKENT_UTC_OFFSET_MINUTES = 5 * 60;

export const CITY_CALENDAR_DEFAULTS = Object.freeze({
  work_start: '09:00',
  work_end: '21:00',
  working_weekdays: Object.freeze<number[]>([1, 2, 3, 4, 5, 6, 7]),
  holidays: Object.freeze([]),
});

/** Standart: olish nuqtasi kamida 2 soat ochiq bo'lishi (dizayn T-01). */
export const CITY_STANDARD_MIN_POINT_OPEN_MINUTES_DEFAULT = 120;

export interface CityCalendarSettings {
  work_start: number;
  work_end: number;
  working_weekdays: readonly number[];
  holidays: readonly string[];
}

export interface CityCutoffSettings {
  standard_until: number | null;
  express_until: number | null;
  standard_min_point_open_minutes: number;
  express_min_point_open_minutes: number;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "HH:MM" → daqiqa (0…1439); noto'g'ri — null. */
export function parseHhMm(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = HHMM_RE.exec(value.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function formatHhMm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** `calendar` guruhi (yumshoq: noto'g'ri kalit — sukut). */
export function parseCityCalendarSettings(
  payload: unknown,
): CityCalendarSettings {
  const source = asObject(payload);
  const start =
    parseHhMm(source.work_start) ??
    parseHhMm(CITY_CALENDAR_DEFAULTS.work_start)!;
  const end =
    parseHhMm(source.work_end) ?? parseHhMm(CITY_CALENDAR_DEFAULTS.work_end)!;
  const weekdays = Array.isArray(source.working_weekdays)
    ? source.working_weekdays.filter(
        (day): day is number =>
          Number.isInteger(day) && (day as number) >= 1 && (day as number) <= 7,
      )
    : null;
  const holidays = Array.isArray(source.holidays)
    ? source.holidays.filter(
        (day): day is string => typeof day === 'string' && DATE_RE.test(day),
      )
    : [];
  const valid = start < end;
  return {
    work_start: valid ? start : parseHhMm(CITY_CALENDAR_DEFAULTS.work_start)!,
    work_end: valid ? end : parseHhMm(CITY_CALENDAR_DEFAULTS.work_end)!,
    working_weekdays:
      weekdays && weekdays.length
        ? weekdays
        : CITY_CALENDAR_DEFAULTS.working_weekdays,
    holidays,
  };
}

const minutesOrNull = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 24 * 60
    ? value
    : null;

/** `cutoff` guruhi (yumshoq). */
export function parseCityCutoffSettings(payload: unknown): CityCutoffSettings {
  const source = asObject(payload);
  const standardMin =
    minutesOrNull(source.standard_min_point_open_minutes) ??
    CITY_STANDARD_MIN_POINT_OPEN_MINUTES_DEFAULT;
  return {
    standard_until: parseHhMm(source.standard_until),
    express_until: parseHhMm(source.express_until),
    standard_min_point_open_minutes: standardMin,
    express_min_point_open_minutes:
      minutesOrNull(source.express_min_point_open_minutes) ?? standardMin,
  };
}

/* ─── Toshkent vaqti ─────────────────────────────────────────────────── */

export interface TashkentClock {
  /** `YYYY-MM-DD` (Toshkent). */
  date: string;
  /** 1 = dushanba … 7 = yakshanba. */
  weekday: number;
  /** Kun boshidan daqiqa (0…1439). */
  minutes: number;
}

export function tashkentClock(now: Date): TashkentClock {
  const shifted = new Date(
    now.getTime() + TASHKENT_UTC_OFFSET_MINUTES * 60_000,
  );
  const day = shifted.getUTCDay();
  return {
    date: shifted.toISOString().slice(0, 10),
    weekday: day === 0 ? 7 : day,
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/* ─── olish nuqtasi ish vaqti (`pickup_point.work_hours`) ─────────────── */

export const PICKUP_POINT_WEEKDAYS = [
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
] as const;
export type PickupPointWeekday = (typeof PICKUP_POINT_WEEKDAYS)[number];

/**
 * `{ mon: { open: "09:00", close: "18:00" } | null, … }` — kalit yo'q yoki
 * `null` — o'sha kuni yopiq. Bo'sh obyekt — soat ko'rsatilmagan (faqat
 * xizmat ish vaqti qo'llanadi).
 */
export type PickupPointWorkHours = Partial<
  Record<PickupPointWeekday, { open: string; close: string } | null>
>;

export type PickupPointWorkHoursCheck =
  | { ok: true; value: PickupPointWorkHours }
  | { ok: false; field: string; message: string };

export function parsePickupPointWorkHours(
  value: unknown,
): PickupPointWorkHoursCheck {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      field: 'work_hours',
      message: 'work_hours obyekt emas',
    };
  }
  const source = value as Record<string, unknown>;
  const result: PickupPointWorkHours = {};
  for (const key of Object.keys(source)) {
    if (!(PICKUP_POINT_WEEKDAYS as readonly string[]).includes(key)) {
      return {
        ok: false,
        field: `work_hours.${key}`,
        message: `Noma'lum hafta kuni: ${key} (mon…sun)`,
      };
    }
    const day = source[key];
    if (day === null) {
      result[key as PickupPointWeekday] = null;
      continue;
    }
    const slot = asObject(day);
    const open = parseHhMm(slot.open);
    const close = parseHhMm(slot.close);
    if (open === null || close === null || open >= close) {
      return {
        ok: false,
        field: `work_hours.${key}`,
        message: `${key}: open/close "HH:MM" bo'lishi va open < close`,
      };
    }
    result[key as PickupPointWeekday] = {
      open: formatHhMm(open),
      close: formatHhMm(close),
    };
  }
  return { ok: true, value: result };
}

/* ─── yaratish oynasi ────────────────────────────────────────────────── */

export type CityWindowRefusal =
  | {
      ok: false;
      code: 'TEZKOR_CUTOFF_PASSED';
      reason:
        'holiday' | 'non_working_day' | 'outside_working_hours' | 'cutoff';
      /** M-19: ish vaqtidan tashqarida — qoralama saqlash mumkin. */
      draft_allowed: true;
    }
  | {
      ok: false;
      code: 'PICKUP_POINT_CLOSED';
      reason: 'point_closed_today' | 'point_closes_soon';
      draft_allowed: true;
    };

export type CityWindowCheck = { ok: true } | CityWindowRefusal;

/**
 * T-01: Toshkent vaqti bo'yicha buyurtma yaratish oynasi.
 *  1. bayram / ishlamaydigan kun → `TEZKOR_CUTOFF_PASSED`;
 *  2. xizmat ish vaqtidan tashqarida → `TEZKOR_CUTOFF_PASSED`;
 *  3. `*_until` (cut-off) o'tgan → `TEZKOR_CUTOFF_PASSED`;
 *  4. olish nuqtasi (yoki soati yo'q bo'lsa — xizmat) shu kuni hozirdan
 *     (yoki ochilishidan) kamida `*_min_point_open_minutes` ochiq emas →
 *     nuqta soati bor bo'lsa `PICKUP_POINT_CLOSED`, aks holda
 *     `TEZKOR_CUTOFF_PASSED` (`cutoff`).
 */
export function checkCityOrderWindow(input: {
  now: Date;
  calendar: CityCalendarSettings;
  cutoff: CityCutoffSettings;
  serviceLevel: CityServiceLevel;
  pointHours: PickupPointWorkHours | null;
}): CityWindowCheck {
  const clock = tashkentClock(input.now);
  const { calendar, cutoff } = input;
  const refuse = (
    reason: 'holiday' | 'non_working_day' | 'outside_working_hours' | 'cutoff',
  ): CityWindowRefusal => ({
    ok: false,
    code: 'TEZKOR_CUTOFF_PASSED',
    reason,
    draft_allowed: true,
  });
  if (calendar.holidays.includes(clock.date)) return refuse('holiday');
  if (!calendar.working_weekdays.includes(clock.weekday)) {
    return refuse('non_working_day');
  }
  if (
    clock.minutes < calendar.work_start ||
    clock.minutes >= calendar.work_end
  ) {
    return refuse('outside_working_hours');
  }
  const express = input.serviceLevel === 'express';
  const until = express ? cutoff.express_until : cutoff.standard_until;
  if (until !== null && clock.minutes >= until) return refuse('cutoff');

  const minOpen = express
    ? cutoff.express_min_point_open_minutes
    : cutoff.standard_min_point_open_minutes;
  const hours = input.pointHours ?? {};
  const hasHours = Object.keys(hours).length > 0;
  let start = clock.minutes;
  let end = calendar.work_end;
  if (hasHours) {
    const day = hours[PICKUP_POINT_WEEKDAYS[clock.weekday - 1]];
    if (!day) {
      return {
        ok: false,
        code: 'PICKUP_POINT_CLOSED',
        reason: 'point_closed_today',
        draft_allowed: true,
      };
    }
    start = Math.max(start, parseHhMm(day.open) ?? start);
    end = Math.min(end, parseHhMm(day.close) ?? end);
  }
  if (end - start < minOpen) {
    return hasHours
      ? {
          ok: false,
          code: 'PICKUP_POINT_CLOSED',
          reason: 'point_closes_soon',
          draft_allowed: true,
        }
      : refuse('cutoff');
  }
  return { ok: true };
}
