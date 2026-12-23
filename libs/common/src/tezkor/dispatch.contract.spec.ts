import {
  DISPATCH_SETTINGS_DEFAULTS,
  TEZKOR_GPS_RETENTION_DAYS_DEFAULT,
  compareAppVersions,
  courierShiftWindow,
  evaluateCourierPreflight,
  matchServiceSwitch,
  normalizeCourierLocationBatch,
  parseAppVersion,
  parseDispatchSettings,
  parseGpsRetentionDays,
  serviceSwitchPublicText,
  tashkentDayStart,
  type CourierPreflightDeviceReport,
  type CourierPreflightServerFacts,
  type ServiceSwitchActiveView,
} from './dispatch.contract';

/**
 * Elchi Tezkor (BE-03 PR-A) — dispatch kontrakti: sozlamalar, preflight
 * (har yiqilish sababi), GPS paket, pauza mosligi, Toshkent kuni.
 */
// 2026-12-23 (chorshanba) 12:00 Toshkent.
const NOW = new Date('2026-12-23T07:00:00Z');

const DEVICE: CourierPreflightDeviceReport = {
  device_id: 'dev-0001',
  app_version: '1.4.2',
  location_permission: 'always',
  gps_enabled: true,
  gps_accuracy_m: 12,
  notifications_enabled: true,
  battery_optimization_disabled: true,
  autostart_enabled: true,
  battery_pct: 80,
  is_charging: false,
  mock_location: false,
};

const FACTS: CourierPreflightServerFacts = {
  profile: {
    status: 'active',
    blocked_until: null,
    cash_limit: 500_000,
    employment_type: 'self_employed',
    staff_liability_contract: false,
    thermo_bag_approved: false,
    sanitary_valid_until: null,
    approved_device_id: 'dev-0001',
  },
  workState: 'offline',
  cashOnHand: 0,
  storedCodBlockReasons: [],
  calendar: {},
};

const run = (
  device: Partial<CourierPreflightDeviceReport> = {},
  facts: Partial<CourierPreflightServerFacts> = {},
  profile: Partial<CourierPreflightServerFacts['profile']> = {},
  now = NOW,
) =>
  evaluateCourierPreflight({
    now,
    device: { ...DEVICE, ...device },
    facts: { ...FACTS, ...facts, profile: { ...FACTS.profile, ...profile } },
    settings: { ...DISPATCH_SETTINGS_DEFAULTS, min_app_version: '1.2.0' },
  });

describe('dispatch sozlamalari', () => {
  it('yumshoq o‘qish: noto‘g‘ri / chegaradan tashqari — sukut', () => {
    expect(parseDispatchSettings(null)).toEqual(DISPATCH_SETTINGS_DEFAULTS);
    const parsed = parseDispatchSettings({
      break_max_per_day: 5,
      break_max_minutes: 0,
      preflight_valid_minutes: 15,
      min_app_version: '2.0.1',
      gps_max_speed_kmh: '200',
      unknown: true,
    });
    expect(parsed.break_max_per_day).toBe(5);
    expect(parsed.break_max_minutes).toBe(30);
    expect(parsed.preflight_valid_minutes).toBe(15);
    expect(parsed.min_app_version).toBe('2.0.1');
    expect(parsed.gps_max_speed_kmh).toBe(120);
    expect(
      parseDispatchSettings({ min_app_version: 'v2' }).min_app_version,
    ).toBe('0.0.0');
  });

  it('ilova versiyasi solishtirish', () => {
    expect(parseAppVersion('1.10.0')).toEqual([1, 10, 0]);
    expect(parseAppVersion('1.10')).toBeNull();
    expect(compareAppVersions([1, 10, 0], [1, 9, 9])).toBeGreaterThan(0);
    expect(compareAppVersions([1, 2, 0], [1, 2, 0])).toBe(0);
  });

  it('GPS saqlash muddati: storage.gps_retention_days (7…3650), sukut 90', () => {
    expect(parseGpsRetentionDays(undefined)).toBe(
      TEZKOR_GPS_RETENTION_DAYS_DEFAULT,
    );
    expect(TEZKOR_GPS_RETENTION_DAYS_DEFAULT).toBe(90);
    expect(parseGpsRetentionDays({ gps_retention_days: 180 })).toBe(180);
    expect(parseGpsRetentionDays({ gps_retention_days: 3 })).toBe(90);
    expect(parseGpsRetentionDays({ gps_retention_days: 30.5 })).toBe(90);
  });
});

describe('preflight (K-14)', () => {
  it('⭐ hammasi joyida — ok, valid_until = +10 daqiqa', () => {
    const result = run();
    expect(result.ok).toBe(true);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.valid_until).toBe('2026-12-23T07:10:00.000Z');
    expect(result.checks.map((check) => check.code)).toEqual([
      'device_approved',
      'app_version',
      'location_permission',
      'gps_enabled',
      'gps_accuracy',
      'mock_location',
      'notifications',
      'battery_optimization',
      'autostart',
      'battery_level',
      'account_active',
      'working_hours',
      'cash_within_limit',
      'cod_allowed',
      'sanitary_valid',
    ]);
  });

  it.each([
    ['device_approved', {}, {}, { approved_device_id: null }],
    ['device_approved', { device_id: 'other-device' }, {}, {}],
    ['app_version', { app_version: '1.1.9' }, {}, {}],
    ['app_version', { app_version: 'beta' }, {}, {}],
    ['location_permission', { location_permission: 'foreground' }, {}, {}],
    ['gps_enabled', { gps_enabled: false }, {}, {}],
    ['gps_accuracy', { gps_accuracy_m: 150 }, {}, {}],
    ['gps_accuracy', { gps_accuracy_m: null }, {}, {}],
    ['mock_location', { mock_location: true }, {}, {}],
    ['notifications', { notifications_enabled: false }, {}, {}],
    ['battery_optimization', { battery_optimization_disabled: false }, {}, {}],
    ['battery_level', { battery_pct: 10 }, {}, {}],
    ['account_active', {}, {}, { status: 'blocked' }],
    ['account_active', {}, {}, { blocked_until: '2026-12-24T00:00:00Z' }],
    ['account_active', {}, { workState: 'blocked' }, {}],
    ['cash_within_limit', {}, { cashOnHand: 500_001 }, {}],
  ] as const)('⭐ yiqiladi: %s', (code, device, facts, profile) => {
    const result = run(device, facts, profile);
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual([code]);
    expect(result.valid_until).toBeNull();
    const failed = result.checks.find((check) => check.code === code)!;
    expect(failed).toMatchObject({ ok: false, severity: 'blocker' });
    expect(failed.message.length).toBeGreaterThan(3);
  });

  it('⭐ ish vaqtidan tashqari (09:00 − 60 daqiqa … 21:00) — working_hours', () => {
    // 07:30 Toshkent — 08:00 dan oldin.
    const early = run({}, {}, {}, new Date('2026-12-23T02:30:00Z'));
    expect(early.failed).toEqual(['working_hours']);
    // 08:15 — ochish mumkin (lead 60 daqiqa).
    expect(run({}, {}, {}, new Date('2026-12-23T03:15:00Z')).ok).toBe(true);
    // 21:00 — yopiq.
    expect(run({}, {}, {}, new Date('2026-12-23T16:00:00Z')).failed).toEqual([
      'working_hours',
    ]);
    // Bayram kuni.
    expect(run({}, { calendar: { holidays: ['2026-12-23'] } }).failed).toEqual([
      'working_hours',
    ]);
  });

  it('quvvatlanayotgan telefon — past batareya to‘smaydi', () => {
    expect(run({ battery_pct: 5, is_charging: true }).ok).toBe(true);
  });

  it('ogohlantirishlar smenani to‘smaydi: autostart, COD bloki, sanitariya', () => {
    const result = run(
      { autostart_enabled: false },
      { storedCodBlockReasons: ['overdue_debt'] },
      {
        employment_type: 'staff',
        staff_liability_contract: false,
        thermo_bag_approved: true,
        sanitary_valid_until: '2026-12-22',
      },
    );
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      'autostart',
      'cod_allowed',
      'sanitary_valid',
    ]);
    expect(result.cod_block_reasons).toEqual([
      'overdue_debt',
      'no_liability_contract',
    ]);
  });
});

describe('smena oynasi', () => {
  it('ish kuni emas — weekday', () => {
    expect(
      courierShiftWindow(
        NOW,
        { working_weekdays: [1, 2] },
        {
          shift_open_lead_minutes: 60,
        },
      ),
    ).toMatchObject({
      open: false,
      reason: 'weekday',
      from: '08:00',
      to: '21:00',
    });
  });

  it('Toshkent kuni boshi', () => {
    expect(
      tashkentDayStart(new Date('2026-12-23T20:30:00Z')).toISOString(),
    ).toBe('2026-12-23T19:00:00.000Z');
    expect(tashkentDayStart(NOW).toISOString()).toBe(
      '2026-12-22T19:00:00.000Z',
    );
  });
});

describe('GPS paket (K-10)', () => {
  const SHIFT = new Date('2026-12-23T04:00:00Z');
  const SETTINGS = {
    gps_max_accuracy_m: 100,
    gps_max_speed_kmh: 120,
    gps_jump_min_distance_m: 1000,
  };
  const at = (seconds: number) =>
    new Date(NOW.getTime() + seconds * 1000).toISOString();
  const point = (seconds: number, extra: Record<string, unknown> = {}) => ({
    lat: 41.311081,
    lng: 69.240562,
    accuracy_m: 10,
    device_time: at(seconds),
    ...extra,
  });
  const normalize = (
    points: Array<Record<string, unknown>>,
    last: { lat: number; lng: number; recorded_at: Date } | null = null,
  ) =>
    normalizeCourierLocationBatch({
      points,
      now: NOW,
      shiftStartedAt: SHIFT,
      last,
      settings: SETTINGS,
    });

  it('⭐ tartibsiz nuqtalar saralanadi; paket ichidagi takror tashlanadi', () => {
    const result = normalize([point(-10), point(-30), point(-20), point(-30)]);
    expect(result.accepted.map((p) => p.recorded_at.toISOString())).toEqual([
      at(-30),
      at(-20),
      at(-10),
    ]);
    expect(result.rejected).toEqual({ duplicate_in_batch: 1 });
  });

  it('⭐ noto‘g‘ri, kelajak, eski, smenadan oldin, past aniqlik', () => {
    const result = normalize([
      point(-5, { lat: 95 }),
      point(-6, { lat: 0, lng: 0 }),
      { lat: 'x', lng: 69, device_time: at(-7) },
      point(-8, { device_time: 'yesterday' }),
      point(300),
      point(-13 * 3600),
      {
        ...point(0),
        device_time: new Date(SHIFT.getTime() - 10 * 60_000).toISOString(),
      },
      point(-9, { accuracy_m: 150 }),
      point(-1),
    ]);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toEqual({
      invalid: 4,
      future: 1,
      too_old: 1,
      before_shift: 1,
      low_accuracy: 1,
    });
  });

  it('qiymatlar qisqartiriladi: 6 kasr, batareya 0…100, manfiy tezlik — null', () => {
    const [p] = normalize([
      point(-1, {
        lat: 41.3110819999,
        lng: '69.2405621',
        battery: 140,
        speed: -3,
        accuracy_m: 9.876,
        offline: true,
      }),
    ]).accepted;
    expect(p).toMatchObject({
      lat: 41.311082,
      lng: 69.240562,
      battery: 100,
      speed: null,
      accuracy_m: 9.88,
      source: 'app_offline',
      is_mock: false,
    });
  });

  it('⭐ is_mock — trekka emas, alohida ro‘yxat (fraud_signal)', () => {
    const result = normalize([point(-2, { is_mock: true }), point(-1)]);
    expect(result.accepted).toHaveLength(1);
    expect(result.mock).toHaveLength(1);
    expect(result.rejected).toEqual({ mock: 1 });
  });

  it('⭐ imkonsiz sakrash (>120 km/soat, ≥1 km) — trekka emas; tarix nuqtalari tekshirilmaydi', () => {
    const last = {
      lat: 41.311081,
      lng: 69.240562,
      recorded_at: new Date(NOW.getTime() - 60_000),
    };
    // ~11 km 30 soniyada.
    const jump = normalize([point(-30, { lat: 41.411081 })], last);
    expect(jump.accepted).toHaveLength(0);
    expect(jump.jumps).toHaveLength(1);
    expect(jump.jumps[0].distance_m).toBeGreaterThan(10_000);
    expect(jump.rejected).toEqual({ impossible_jump: 1 });
    // Sekin harakat (500 m 30 s — 60 km/soat) — qabul.
    const slow = normalize([point(-30, { lat: 41.315581 })], last);
    expect(slow.accepted).toHaveLength(1);
    // Oxirgi nuqtadan ESKI nuqta (oflayn tarix) — sakrash tekshirilmaydi.
    const history = normalize([point(-120, { lat: 41.411081 })], last);
    expect(history.accepted).toHaveLength(1);
  });
});

describe('pauza kalitlari (DP-07)', () => {
  const sw = (
    scope: ServiceSwitchActiveView['scope'],
    district_id: string | null = null,
  ): ServiceSwitchActiveView => ({
    id: scope,
    scope,
    district_id,
    public_text_key: 'temporary',
    started_at: NOW.toISOString(),
    ended_at: null,
  });

  it('⭐ all > express (faqat tezkor) > district (olish yoki topshirish tumani)', () => {
    expect(
      matchServiceSwitch([sw('all')], { service_level: 'standard' })?.scope,
    ).toBe('all');
    expect(
      matchServiceSwitch([sw('express')], { service_level: 'standard' }),
    ).toBeNull();
    expect(
      matchServiceSwitch([sw('express')], { service_level: 'express' })?.scope,
    ).toBe('express');
    const district = [sw('district', '9')];
    expect(
      matchServiceSwitch(district, {
        service_level: 'standard',
        district_ids: ['9', null],
      })?.scope,
    ).toBe('district');
    expect(
      matchServiceSwitch(district, {
        service_level: 'standard',
        district_ids: ['7'],
      }),
    ).toBeNull();
    expect(
      matchServiceSwitch(district, { service_level: 'standard' }),
    ).toBeNull();
  });

  it('umumiy matn — noma’lum kalit bo‘lsa «temporary»', () => {
    expect(serviceSwitchPublicText('weather')).toContain('Ob-havo');
    expect(serviceSwitchPublicText('reason_internal')).toBe(
      serviceSwitchPublicText('temporary'),
    );
  });
});
