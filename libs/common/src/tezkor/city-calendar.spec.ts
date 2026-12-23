import {
  CITY_STANDARD_MIN_POINT_OPEN_MINUTES_DEFAULT,
  checkCityOrderWindow,
  parseCityCalendarSettings,
  parseCityCutoffSettings,
  parseHhMm,
  parsePickupPointWorkHours,
  tashkentClock,
} from './city-calendar';

/** Elchi Tezkor (BE-02 PR-B) — ish vaqti, cut-off va olish nuqtasi soati (Toshkent). */
const at = (tashkent: string) => new Date(`${tashkent}+05:00`);

const window = (
  now: Date,
  patch: {
    calendar?: unknown;
    cutoff?: unknown;
    level?: 'standard' | 'express';
    hours?: Record<string, unknown> | null;
  } = {},
) =>
  checkCityOrderWindow({
    now,
    calendar: parseCityCalendarSettings(patch.calendar ?? {}),
    cutoff: parseCityCutoffSettings(patch.cutoff ?? {}),
    serviceLevel: patch.level ?? 'standard',
    pointHours: patch.hours ?? null,
  });

describe('Toshkent vaqti', () => {
  it('UTC+5: 2026-12-23 (chorshanba) 23:30 UTC → 24-dekabr 04:30, payshanba', () => {
    expect(tashkentClock(new Date('2026-12-23T23:30:00Z'))).toEqual({
      date: '2026-12-24',
      weekday: 4,
      minutes: 4 * 60 + 30,
    });
  });

  it('parseHhMm', () => {
    expect(parseHhMm('09:05')).toBe(545);
    expect(parseHhMm('24:00')).toBeNull();
    expect(parseHhMm(900)).toBeNull();
  });
});

describe('sozlamalar (yumshoq: noto‘g‘ri kalit — sukut)', () => {
  it('calendar sukuti 09:00–21:00, har kun; start ≥ end — sukut', () => {
    expect(parseCityCalendarSettings({})).toMatchObject({
      work_start: 540,
      work_end: 1260,
      working_weekdays: [1, 2, 3, 4, 5, 6, 7],
      holidays: [],
    });
    expect(
      parseCityCalendarSettings({ work_start: '20:00', work_end: '10:00' }),
    ).toMatchObject({ work_start: 540, work_end: 1260 });
    expect(
      parseCityCalendarSettings({
        working_weekdays: [1, 2, 9, 'x'],
        holidays: ['2026-12-31', 'bad'],
      }),
    ).toMatchObject({ working_weekdays: [1, 2], holidays: ['2026-12-31'] });
  });

  it('cutoff: standart nuqta ≥ 120 daqiqa; tezkor sozlanmasa — standart', () => {
    expect(parseCityCutoffSettings({})).toEqual({
      standard_until: null,
      express_until: null,
      standard_min_point_open_minutes:
        CITY_STANDARD_MIN_POINT_OPEN_MINUTES_DEFAULT,
      express_min_point_open_minutes:
        CITY_STANDARD_MIN_POINT_OPEN_MINUTES_DEFAULT,
    });
    expect(
      parseCityCutoffSettings({
        express_until: '19:30',
        express_min_point_open_minutes: 45,
      }),
    ).toMatchObject({
      express_until: 1170,
      express_min_point_open_minutes: 45,
    });
  });
});

describe('checkCityOrderWindow (T-01)', () => {
  it('ish vaqtida, nuqta soati yo‘q — ruxsat', () => {
    expect(window(at('2026-12-23T12:00:00'))).toEqual({ ok: true });
  });

  it.each([
    ['08:59', 'outside_working_hours'],
    ['21:00', 'outside_working_hours'],
    ['19:30', 'cutoff'],
  ])('%s — TEZKOR_CUTOFF_PASSED (%s), qoralama mumkin', (time, reason) => {
    expect(window(at(`2026-12-23T${time}:00`))).toEqual({
      ok: false,
      code: 'TEZKOR_CUTOFF_PASSED',
      reason,
      draft_allowed: true,
    });
  });

  it('bayram va ishlamaydigan kun', () => {
    expect(
      window(at('2026-12-31T12:00:00'), {
        calendar: { holidays: ['2026-12-31'] },
      }),
    ).toMatchObject({ code: 'TEZKOR_CUTOFF_PASSED', reason: 'holiday' });
    // 2026-12-27 — yakshanba.
    expect(
      window(at('2026-12-27T12:00:00'), {
        calendar: { working_weekdays: [1, 2, 3, 4, 5, 6] },
      }),
    ).toMatchObject({ reason: 'non_working_day' });
  });

  it('cut-off: standard_until / express_until', () => {
    expect(
      window(at('2026-12-23T17:00:00'), {
        cutoff: { standard_until: '17:00' },
      }),
    ).toMatchObject({ reason: 'cutoff' });
    expect(
      window(at('2026-12-23T17:00:00'), {
        cutoff: { standard_until: '17:00' },
        level: 'express',
      }),
    ).toEqual({ ok: true });
  });

  it('olish nuqtasi: bugun yopiq / ≥ 2 soat ochiq emas — PICKUP_POINT_CLOSED', () => {
    const hours = { wed: { open: '10:00', close: '15:00' } };
    expect(
      window(at('2026-12-23T12:00:00'), { hours: { thu: hours.wed } }),
    ).toMatchObject({
      code: 'PICKUP_POINT_CLOSED',
      reason: 'point_closed_today',
    });
    expect(window(at('2026-12-23T13:30:00'), { hours })).toMatchObject({
      code: 'PICKUP_POINT_CLOSED',
      reason: 'point_closes_soon',
    });
    expect(window(at('2026-12-23T12:00:00'), { hours })).toEqual({ ok: true });
    // Ochilishidan oldin: oyna ochilish vaqtidan hisoblanadi.
    expect(window(at('2026-12-23T09:10:00'), { hours })).toEqual({ ok: true });
  });

  it('tezkor uchun alohida minimal daqiqa', () => {
    const hours = { wed: { open: '10:00', close: '15:00' } };
    expect(
      window(at('2026-12-23T14:00:00'), {
        hours,
        level: 'express',
        cutoff: { express_min_point_open_minutes: 45 },
      }),
    ).toEqual({ ok: true });
  });
});

describe('parsePickupPointWorkHours', () => {
  it('to‘g‘ri jadval normallashadi; null — yopiq kun', () => {
    expect(
      parsePickupPointWorkHours({
        mon: { open: '9:00'.padStart(5, '0'), close: '18:00' },
        sun: null,
      }),
    ).toEqual({
      ok: true,
      value: { mon: { open: '09:00', close: '18:00' }, sun: null },
    });
    expect(parsePickupPointWorkHours({})).toEqual({ ok: true, value: {} });
  });

  it.each([
    [{ monday: null }, 'work_hours.monday'],
    [{ mon: { open: '18:00', close: '09:00' } }, 'work_hours.mon'],
    [{ tue: { open: '9am', close: '18:00' } }, 'work_hours.tue'],
    [[], 'work_hours'],
  ])('noto‘g‘ri — field %#', (value, field) => {
    const parsed = parsePickupPointWorkHours(value);
    expect(parsed.ok ? null : parsed.field).toBe(field);
  });
});
