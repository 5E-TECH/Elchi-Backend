import {
  checkCityCalendarPayload,
  checkCityCutoffPayload,
  parseCityCalendarSettings,
  parseCityCutoffSettings,
} from './city-calendar';
import {
  checkTezkorSettingsPayload,
  hasTezkorSettingsSchema,
} from './settings.contract';

/**
 * Elchi Tezkor (BE-02 PR-C) — `calendar` va `cutoff` guruhlarining qat'iy
 * sxemasi: taklif va qo'llashda (`checkTezkorSettingsPayload`) umumiy
 * snake_case tekshiruvi o'rniga.
 */
describe('calendar / cutoff — qat’iy sxema', () => {
  const CALENDAR = {
    work_start: '09:00',
    work_end: '21:00',
    working_weekdays: [6, 1, 2, 3, 4, 5],
    holidays: ['2027-03-21', '2027-01-01'],
  };
  const CUTOFF = {
    standard_until: '18:00',
    express_until: null,
    standard_min_point_open_minutes: 60,
    express_min_point_open_minutes: 30,
  };

  it('⭐ calendar: to‘g‘ri qiymat normallashadi (kunlar va bayramlar saralanadi)', () => {
    expect(checkCityCalendarPayload(CALENDAR)).toEqual({
      ok: true,
      value: {
        work_start: '09:00',
        work_end: '21:00',
        working_weekdays: [1, 2, 3, 4, 5, 6],
        holidays: ['2027-01-01', '2027-03-21'],
      },
    });
  });

  it('calendar: normallashgan qiymat yumshoq o‘quvchida ham o‘sha', () => {
    const check = checkCityCalendarPayload(CALENDAR);
    if (!check.ok) throw new Error('ok kutilgan edi');
    const parsed = parseCityCalendarSettings(check.value);
    expect(parsed.working_weekdays).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parsed.holidays).toEqual(['2027-01-01', '2027-03-21']);
  });

  it.each([
    ['noma’lum kalit', { ...CALENDAR, weekend: [7] }, 'weekend'],
    ['work_start yo‘q', { ...CALENDAR, work_start: undefined }, 'work_start'],
    ['H:MM', { ...CALENDAR, work_start: '9:00' }, 'work_start'],
    ['24:00', { ...CALENDAR, work_end: '24:00' }, 'work_end'],
    [
      'start ≥ end',
      { ...CALENDAR, work_start: '21:00', work_end: '09:00' },
      'work_end',
    ],
    ['kunlar bo‘sh', { ...CALENDAR, working_weekdays: [] }, 'working_weekdays'],
    ['kun 0', { ...CALENDAR, working_weekdays: [0, 1] }, 'working_weekdays'],
    ['kun 8', { ...CALENDAR, working_weekdays: [8] }, 'working_weekdays'],
    [
      'kun takror',
      { ...CALENDAR, working_weekdays: [1, 1] },
      'working_weekdays',
    ],
    ['kun satr', { ...CALENDAR, working_weekdays: ['1'] }, 'working_weekdays'],
    ['bayram yo‘q', { ...CALENDAR, holidays: undefined }, 'holidays'],
    ['bayram format', { ...CALENDAR, holidays: ['01.01.2027'] }, 'holidays[0]'],
    [
      'bayram yo‘q sana',
      { ...CALENDAR, holidays: ['2027-02-30'] },
      'holidays[0]',
    ],
    [
      'bayram takror',
      { ...CALENDAR, holidays: ['2027-01-01', '2027-01-01'] },
      'holidays',
    ],
  ])('⭐ calendar: %s — rad (field %s)', (_name, payload, field) => {
    expect(checkCityCalendarPayload(payload as never)).toMatchObject({
      ok: false,
      field,
    });
  });

  it('⭐ cutoff: to‘g‘ri; ko‘rsatilmagan ixtiyoriy kalit — null', () => {
    expect(checkCityCutoffPayload(CUTOFF)).toEqual({ ok: true, value: CUTOFF });
    expect(
      checkCityCutoffPayload({ standard_min_point_open_minutes: 0 }),
    ).toEqual({
      ok: true,
      value: {
        standard_until: null,
        express_until: null,
        standard_min_point_open_minutes: 0,
        express_min_point_open_minutes: null,
      },
    });
    const parsed = parseCityCutoffSettings(CUTOFF);
    expect(parsed.standard_min_point_open_minutes).toBe(60);
  });

  it.each([
    ['noma’lum kalit', { ...CUTOFF, cutoff: '18:00' }, 'cutoff'],
    [
      'standard_until format',
      { ...CUTOFF, standard_until: '6pm' },
      'standard_until',
    ],
    ['express_until son', { ...CUTOFF, express_until: 1800 }, 'express_until'],
    [
      'min majburiy',
      { ...CUTOFF, standard_min_point_open_minutes: undefined },
      'standard_min_point_open_minutes',
    ],
    [
      'min manfiy',
      { ...CUTOFF, standard_min_point_open_minutes: -1 },
      'standard_min_point_open_minutes',
    ],
    [
      'min > 1440',
      { ...CUTOFF, express_min_point_open_minutes: 1441 },
      'express_min_point_open_minutes',
    ],
    [
      'min kasr',
      { ...CUTOFF, standard_min_point_open_minutes: 1.5 },
      'standard_min_point_open_minutes',
    ],
  ])('⭐ cutoff: %s — rad (field %s)', (_name, payload, field) => {
    expect(checkCityCutoffPayload(payload as never)).toMatchObject({
      ok: false,
      field,
    });
  });

  describe('checkTezkorSettingsPayload — guruh bo‘yicha', () => {
    it('calendar va cutoff — qat’iy validator (normallashgan qiymat qaytadi)', () => {
      expect(hasTezkorSettingsSchema('calendar')).toBe(true);
      expect(hasTezkorSettingsSchema('cutoff')).toBe(true);
      expect(hasTezkorSettingsSchema('sms')).toBe(false);
      const check = checkTezkorSettingsPayload('calendar', CALENDAR);
      expect(check).toMatchObject({
        ok: true,
        value: { working_weekdays: [1, 2, 3, 4, 5, 6] },
      });
    });

    it('⭐ calendar: avval o‘tib ketadigan snake_case qiymat endi rad etiladi', () => {
      expect(
        checkTezkorSettingsPayload('calendar', { work_start: 'ertalab' }),
      ).toMatchObject({ ok: false, field: 'work_start' });
      expect(
        checkTezkorSettingsPayload('cutoff', { foo_bar: 1 }),
      ).toMatchObject({ ok: false, field: 'foo_bar' });
    });

    it('umumiy tekshiruvlar (massiv, camelCase, hajm) avvalgidek', () => {
      expect(checkTezkorSettingsPayload('cutoff', [1])).toMatchObject({
        ok: false,
        field: 'payload',
      });
      expect(
        checkTezkorSettingsPayload('cutoff', { cutOff: '18:00' }),
      ).toMatchObject({ ok: false, field: 'cutOff' });
      // Sxemasi yo'q guruh — erkin snake_case.
      expect(checkTezkorSettingsPayload('sms', { any_key: 'x' })).toMatchObject(
        { ok: true },
      );
    });
  });
});
