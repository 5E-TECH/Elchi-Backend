import { Roles } from '../../enums';
import {
  parseCityCalendarSettings,
  parseHhMm,
  tashkentClock,
  TASHKENT_UTC_OFFSET_MINUTES,
} from './city-calendar';
import type { CityServiceLevel } from './city-order.contract';
import { haversineMeters } from './city-pricing';
import {
  effectiveCourierCodBlockReasons,
  type CourierCodBlockReason,
  type CourierWorkState,
} from './courier-work-state';

/**
 * ELCHI TEZKOR — DISPATCH YADROSI KONTRAKTI (BE-03 PR-A; texnik dizayn v0.2
 * «dispatch-service», «GPS va realtime», «API», K-02, K-10, K-14, DP-07).
 *
 * PR-A: kuryer smenasi, preflight, tanaffus, GPS qabul qilish va pauza
 * kalitlari (`service_switch`). Takliflar / tanlash / biriktirish (PR-B) va
 * ishlar / qo'lda rejim (PR-C) jadvallari migratsiyada yaratilgan, mantiqi
 * keyingi PR'larda.
 */

/** gateway / order → dispatch RPC buyruqlari (`DISPATCH` navbati). */
export const TEZKOR_DISPATCH_CMD = {
  /** `GET /tezkor/courier/state` — ish holati va taklif kelmaslik sabablari. */
  courierState: 'dispatch.courier.state',
  /** `POST /tezkor/courier/shift/preflight` (K-14). */
  shiftPreflight: 'dispatch.shift.preflight',
  /** `POST /tezkor/courier/shift/start` (K-02). */
  shiftStart: 'dispatch.shift.start',
  /** `POST /tezkor/courier/shift/end` (K-02). */
  shiftEnd: 'dispatch.shift.end',
  /** `POST /tezkor/courier/shift/break/start`. */
  breakStart: 'dispatch.shift.break_start',
  /** `POST /tezkor/courier/shift/break/end`. */
  breakEnd: 'dispatch.shift.break_end',
  /** `POST /tezkor/courier/locations` — GPS paket (RPC, 5 s). */
  locationIngest: 'dispatch.location.ingest',
  /** `GET /tezkor/dispatch/switches`. */
  switchList: 'dispatch.switch.list',
  /** `POST /tezkor/dispatch/switches` (DP-07). */
  switchSet: 'dispatch.switch.set',
  /** `POST /tezkor/dispatch/switches/:id/end`. */
  switchClear: 'dispatch.switch.clear',
  /**
   * Faol pauzalar (ichki sababsiz) — order-service buyurtma yaratishda
   * (`SERVICE_PAUSED`) chaqiradi; gateway'da marshruti yo'q.
   */
  switchActive: 'dispatch.switch.active',
} as const;

/** dispatch → identity: kuryer profili va qurilmalari (DP-09 ham o'qiydi). */
export const TEZKOR_COURIER_PROFILE_CMD = {
  get: 'identity.courier_profile.get',
} as const;

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga kiritilgan). */
export const TEZKOR_DISPATCH_ERROR_CODES = {
  /** 403 — tasdiqlangan Tezkor profili yo'q yoki pilot faqat HQ (`reason`). */
  COURIER_NOT_APPROVED: 'TEZKOR_COURIER_NOT_APPROVED',
  /** 403 — smena qurilmasi tasdiqlanmagan. */
  DEVICE_NOT_APPROVED: 'DEVICE_NOT_APPROVED',
  /** 409 — preflight o'tmadi (`failed` — tekshiruv kodlari). */
  SHIFT_PREFLIGHT_FAILED: 'SHIFT_PREFLIGHT_FAILED',
  /** 409 — smenadan oldin yangi preflight kerak (`reason`, `valid_minutes`). */
  SHIFT_PREFLIGHT_REQUIRED: 'SHIFT_PREFLIGHT_REQUIRED',
  /** 409 — smena ochiq emas. */
  SHIFT_NOT_OPEN: 'SHIFT_NOT_OPEN',
  /** 409 — kunlik tanaffus limiti (`used`, `max_per_day`). */
  BREAK_LIMIT_REACHED: 'BREAK_LIMIT_REACHED',
  /** 409 — kuryer tanaffusda emas. */
  BREAK_NOT_ACTIVE: 'BREAK_NOT_ACTIVE',
  /** 404 — pauza kaliti topilmadi. */
  SWITCH_NOT_FOUND: 'SERVICE_SWITCH_NOT_FOUND',
  /** 409 — shu scope'da faol pauza bor (`switch_id`). */
  SWITCH_ALREADY_ACTIVE: 'SERVICE_SWITCH_ALREADY_ACTIVE',
  /** 400 — kirish noto'g'ri (`field`). */
  INPUT_INVALID: 'TEZKOR_DISPATCH_INPUT_INVALID',
} as const;

/** `TEZKOR_COURIER_NOT_APPROVED.reason`. */
export const TEZKOR_COURIER_NOT_APPROVED_REASONS = [
  /** `identity_schema.courier_profile` qatori yo'q (ariza — keyingi epik). */
  'no_profile',
  /** `application_status` ≠ `approved`. */
  'application_not_approved',
  /** Pilot: `tezkor_settings.pilot.hq_couriers_only` — kuryer HQ'niki emas. */
  'pilot_hq_only',
  /** `admins` qatori kuryer emas, o'chirilgan yoki faol emas. */
  'user_inactive',
] as const;
export type TezkorCourierNotApprovedReason =
  (typeof TEZKOR_COURIER_NOT_APPROVED_REASONS)[number];

/* ─── rollar ─────────────────────────────────────────────────────────── */

/** Pauzalar ro'yxatini ko'ra oladiganlar (ichki sabab bilan). */
export const TEZKOR_SWITCH_READ_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.DISPATCHER,
  Roles.SENIOR_DISPATCHER,
]);
/** Pauza yoqish / o'chirish — faqat katta dispetcher va admin (DP-07, ✱). */
export const TEZKOR_SWITCH_WRITE_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.SENIOR_DISPATCHER,
]);

/* ─── dispatch_settings (versiyali; qatori yo'q — sukut) ───────────────── */

/**
 * `dispatch_schema.dispatch_settings.payload` — PR-A (smena, GPS), PR-B
 * (tanlash, taklif, radius, eskalatsiya, og'irliklar) va PR-C (fon ishlari:
 * avtomatik tanaffus, «aloqa yo'q», sog'liq) kalitlari.
 * Noto'g'ri / yo'q kalit — sukut (yumshoq o'qish). Dizayndagi `[N]`
 * qiymatlar — taklif (TZ v1.0 da aniqlanadi), sozlamadan o'zgaradi.
 */
export interface DispatchSettings {
  /** Preflight smena ochish uchun shuncha daqiqa amal qiladi. */
  preflight_valid_minutes: number;
  /** Minimal batareya, % (quvvatlanayotgan bo'lsa tekshirilmaydi). */
  preflight_min_battery_pct: number;
  /** Preflight'dagi joriy GPS aniqligi, m. */
  preflight_max_gps_accuracy_m: number;
  /** Minimal ilova versiyasi (`x.y.z`); `0.0.0` — cheklov yo'q. */
  min_app_version: string;
  /** Smenani ish boshlanishidan (`calendar.work_start`) shuncha oldin ochish mumkin. */
  shift_open_lead_minutes: number;
  /** Kuniga qo'lda tanaffuslar soni. */
  break_max_per_day: number;
  /** Bitta tanaffus, daqiqa. */
  break_max_minutes: number;
  /** Trekka yoziladigan nuqta aniqligi, m (yomonrog'i — tashlanadi). */
  gps_max_accuracy_m: number;
  /** Bundan tez «sakrash» — `impossible_jump` signali, km/soat. */
  gps_max_speed_kmh: number;
  /** Sakrash deb hisoblash uchun minimal masofa, m (GPS shovqini). */
  gps_jump_min_distance_m: number;
  /* ─── PR-B: tanlash va takliflar (J-01) ─── */
  /** Avtomatik taklif muddati, s (dizayn: 30 s). */
  offer_ttl_seconds: number;
  /** Dispetcher taklifi muddati, s (dizayn: `[N]`). */
  dispatcher_offer_ttl_seconds: number;
  /** Qidiruv radiusi bosqichlari, m (o'suvchi; dizayn: 3 → 5 → 8 km). */
  radius_steps_m: readonly number[];
  /** Bir radius bosqichida shuncha taklifdan keyin keyingi bosqich (dizayn: 3). */
  attempts_per_radius: number;
  /** Kuryer topilmasa — standart buyurtma eskalatsiyasi (T-03), daqiqa. */
  escalate_standard_minutes: number;
  /** Tezkor (express) buyurtma eskalatsiyasi, daqiqa (dizayn: `[N]`). */
  escalate_express_minutes: number;
  /** Shtat kuryeri «Ko'rdim, boshladim» muddati, s (dizayn: `[N]`). */
  staff_ack_seconds: number;
  /** Tanlash: oxirgi signal shu soniyadan yangi bo'lsin (dizayn: 60 s). */
  gps_fresh_seconds: number;
  /** Kuryerdagi faol buyurtmalar chegarasi (Tezkor + hub + qaytarish; MVP 1). */
  max_active_city_orders: number;
  /** Piyoda kuryer: yo'l masofasi chegarasi, km (dizayn: `[N]`). */
  foot_max_route_km: number;
  /** Katta dispetcher naqd limitidan oshirishi mumkin, % (dizayn: `[N]`). */
  cash_override_max_pct: number;
  /** Qabul foizi oxirgi shuncha taklifdan (dizayn: `[N]`). */
  acceptance_window_offers: number;
  /** To'g'ri chiziq bo'yicha eng yaqin shuncha nomzod Yandex matritsasiga. */
  matrix_top_n: number;
  /** Ball: `w_eta` × ETA (daqiqa). */
  score_w_eta: number;
  /** Ball: `w_rating` × (5 − reyting); MVP 0. */
  score_w_rating: number;
  /** Ball: `w_today` × bugungi buyurtmalar. */
  score_w_today: number;
  /** Ball: − `w_acceptance` × qabul foizi (0…1). */
  score_w_acceptance: number;
  /** Nomzod topilmaganda keyingi urinish, s (eng katta radiusda). */
  idle_retry_seconds: number;
  /* ─── PR-C: fon ishlari (J-02 / J-07 / J-35) ─── */
  /** J-07: shuncha ketma-ket javobsiz avto-taklif → avtomatik tanaffus (dizayn: `[N]`). */
  unanswered_break_threshold: number;
  /** J-07: avtomatik tanaffus davomiyligi, daqiqa. */
  auto_break_minutes: number;
  /** J-02: faol buyurtmasi va naqdi yo'q kuryer shuncha daqiqa jim → `offline` (dizayn: 5). */
  gps_silent_offline_minutes: number;
  /** J-02: faol buyurtma / naqd bor kuryer shuncha daqiqa jim → E-05 ogohlantirishi. */
  gps_silent_alert_minutes: number;
  /** J-02: E-05 dan keyin yana shuncha daqiqa → tovar olinmagan bo'lsa T-05, aks holda katta dispetcherga. */
  gps_silent_release_minutes: number;
  /** J-35: J-01 yurak urishi shundan eski — avtomatik tanlash nosoz, s. */
  health_tick_stale_seconds: number;
  /** J-35: muddati kelgan eng eski ish shuncha kechiksa — nosoz (navbat orqada), s. */
  health_max_lag_seconds: number;
}

export const DISPATCH_SETTINGS_DEFAULTS: Readonly<DispatchSettings> =
  Object.freeze({
    preflight_valid_minutes: 10,
    preflight_min_battery_pct: 20,
    preflight_max_gps_accuracy_m: 100,
    min_app_version: '0.0.0',
    shift_open_lead_minutes: 60,
    break_max_per_day: 3,
    break_max_minutes: 30,
    gps_max_accuracy_m: 100,
    gps_max_speed_kmh: 120,
    gps_jump_min_distance_m: 1000,
    offer_ttl_seconds: 30,
    dispatcher_offer_ttl_seconds: 60,
    radius_steps_m: Object.freeze([3000, 5000, 8000]),
    attempts_per_radius: 3,
    escalate_standard_minutes: 10,
    escalate_express_minutes: 5,
    staff_ack_seconds: 60,
    gps_fresh_seconds: 60,
    max_active_city_orders: 1,
    foot_max_route_km: 3,
    cash_override_max_pct: 20,
    acceptance_window_offers: 20,
    matrix_top_n: 5,
    score_w_eta: 1,
    score_w_rating: 0,
    score_w_today: 1,
    score_w_acceptance: 5,
    idle_retry_seconds: 5,
    unanswered_break_threshold: 3,
    auto_break_minutes: 15,
    gps_silent_offline_minutes: 5,
    gps_silent_alert_minutes: 5,
    gps_silent_release_minutes: 10,
    health_tick_stale_seconds: 30,
    health_max_lag_seconds: 60,
  });

type DispatchIntSettingKey = Exclude<
  keyof DispatchSettings,
  'min_app_version' | 'radius_steps_m'
>;

const SETTINGS_INT_BOUNDS: Readonly<
  Record<DispatchIntSettingKey, readonly [number, number]>
> = Object.freeze({
  preflight_valid_minutes: [1, 120],
  preflight_min_battery_pct: [0, 100],
  preflight_max_gps_accuracy_m: [5, 1000],
  shift_open_lead_minutes: [0, 240],
  break_max_per_day: [0, 20],
  break_max_minutes: [1, 240],
  gps_max_accuracy_m: [5, 1000],
  gps_max_speed_kmh: [20, 500],
  gps_jump_min_distance_m: [50, 100_000],
  offer_ttl_seconds: [10, 120],
  dispatcher_offer_ttl_seconds: [10, 600],
  attempts_per_radius: [1, 20],
  escalate_standard_minutes: [1, 240],
  escalate_express_minutes: [1, 240],
  staff_ack_seconds: [10, 600],
  gps_fresh_seconds: [10, 600],
  max_active_city_orders: [1, 5],
  foot_max_route_km: [1, 30],
  cash_override_max_pct: [0, 100],
  acceptance_window_offers: [1, 200],
  matrix_top_n: [1, 25],
  score_w_eta: [0, 100],
  score_w_rating: [0, 100],
  score_w_today: [0, 100],
  score_w_acceptance: [0, 100],
  idle_retry_seconds: [1, 300],
  unanswered_break_threshold: [1, 20],
  auto_break_minutes: [1, 240],
  gps_silent_offline_minutes: [1, 120],
  gps_silent_alert_minutes: [1, 120],
  gps_silent_release_minutes: [1, 240],
  health_tick_stale_seconds: [5, 600],
  health_max_lag_seconds: [5, 3600],
});

/** Radius bosqichlari: 1…5 ta o'suvchi butun son, har biri 500…30 000 m. */
function parseRadiusSteps(value: unknown): readonly number[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) {
    return null;
  }
  let previous = 0;
  for (const item of value) {
    if (
      typeof item !== 'number' ||
      !Number.isInteger(item) ||
      item < 500 ||
      item > 30_000 ||
      item <= previous
    ) {
      return null;
    }
    previous = item;
  }
  return Object.freeze([...(value as number[])]);
}

const SEMVER_RE = /^(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/;

/** `x.y.z` → [x, y, z]; noto'g'ri — null. */
export function parseAppVersion(
  value: unknown,
): [number, number, number] | null {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** a < b → manfiy, a = b → 0, a > b → musbat. */
export function compareAppVersions(
  a: [number, number, number],
  b: [number, number, number],
): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** `dispatch_settings.payload` → to'liq sozlama (yumshoq: noto'g'ri — sukut). */
export function parseDispatchSettings(payload: unknown): DispatchSettings {
  const raw = objectOf(payload);
  const out: DispatchSettings = { ...DISPATCH_SETTINGS_DEFAULTS };
  for (const [key, [min, max]] of Object.entries(SETTINGS_INT_BOUNDS) as Array<
    [DispatchIntSettingKey, readonly [number, number]]
  >) {
    const value = raw[key];
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= min &&
      value <= max
    ) {
      out[key] = value;
    }
  }
  if (parseAppVersion(raw.min_app_version)) {
    out.min_app_version = String(raw.min_app_version).trim();
  }
  const steps = parseRadiusSteps(raw.radius_steps_m);
  if (steps) out.radius_steps_m = steps;
  return out;
}

/* ─── tezkor_settings: GPS saqlash muddati (`storage`) ─────────────────── */

/** Yurist xulosasigacha taklif (Q-18): GPS 90 kun. */
export const TEZKOR_GPS_RETENTION_DAYS_DEFAULT = 90;
export const TEZKOR_GPS_RETENTION_DAYS_MIN = 7;
export const TEZKOR_GPS_RETENTION_DAYS_MAX = 3650;

/** `tezkor_settings.storage.gps_retention_days` (noto'g'ri — sukut). */
export function parseGpsRetentionDays(storage: unknown): number {
  const value = objectOf(storage).gps_retention_days;
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TEZKOR_GPS_RETENTION_DAYS_MIN &&
    value <= TEZKOR_GPS_RETENTION_DAYS_MAX
    ? value
    : TEZKOR_GPS_RETENTION_DAYS_DEFAULT;
}

/** Bo'limlar shuncha kun oldindan yaratiladi (bugun + N). */
export const COURIER_LOCATION_PARTITION_DAYS_AHEAD = 3;

/* ─── kuryer profili (identity → dispatch) ─────────────────────────────── */

export const COURIER_EMPLOYMENT_TYPES = ['staff', 'self_employed'] as const;
export const COURIER_TRANSPORTS = ['foot', 'bike', 'moto', 'car'] as const;
export type TezkorCourierTransport = (typeof COURIER_TRANSPORTS)[number];
export const COURIER_APPLICATION_STATUSES = [
  'draft',
  'submitted',
  'info_requested',
  'approved',
  'rejected',
] as const;
export const COURIER_PROFILE_STATUSES = [
  'active',
  'blocked',
  'terminated',
] as const;
export const COURIER_DEVICE_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'revoked',
] as const;

/**
 * `identity.courier_profile.get` javobi — dispatch uchun kerakli,
 * shifrlanmagan maydonlar (JShShIR, karta, favqulodda kontakt — YO'Q).
 */
export interface TezkorCourierProfileView {
  courier_id: string;
  /** `courier_profile` qatori bormi. */
  exists: boolean;
  /** `admins` qatori: kuryer, o'chirilmagan va faol. */
  user_active: boolean;
  employment_type: (typeof COURIER_EMPLOYMENT_TYPES)[number] | null;
  transport: (typeof COURIER_TRANSPORTS)[number] | null;
  level: number | null;
  cash_limit: number;
  home_branch_id: string | null;
  thermo_bag_approved: boolean;
  sanitary_valid_until: string | null;
  staff_liability_contract: boolean;
  application_status: (typeof COURIER_APPLICATION_STATUSES)[number] | null;
  status: (typeof COURIER_PROFILE_STATUSES)[number] | null;
  blocked_until: string | null;
  approved_at: string | null;
  /** Tasdiqlangan qurilma (bitta akkaunt — bitta faol qurilma). */
  approved_device_id: string | null;
}

/* ─── preflight (K-14) ────────────────────────────────────────────────── */

export const COURIER_LOCATION_PERMISSIONS = [
  'always',
  'foreground',
  'denied',
] as const;
export type CourierLocationPermission =
  (typeof COURIER_LOCATION_PERMISSIONS)[number];

/** Ilova yuboradigan qurilma holati. */
export interface CourierPreflightDeviceReport {
  device_id: string;
  app_version: string;
  location_permission: CourierLocationPermission;
  gps_enabled: boolean;
  gps_accuracy_m: number | null;
  notifications_enabled: boolean;
  battery_optimization_disabled: boolean;
  autostart_enabled: boolean | null;
  battery_pct: number;
  is_charging: boolean;
  mock_location: boolean;
}

export const COURIER_PREFLIGHT_CHECKS = [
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
] as const;
export type CourierPreflightCheckCode =
  (typeof COURIER_PREFLIGHT_CHECKS)[number];

/** Smena ochishda serverda QAYTA tekshiriladiganlar (preflight'dan keyin o'zgargan bo'lishi mumkin). */
export const COURIER_PREFLIGHT_SERVER_CHECKS: readonly CourierPreflightCheckCode[] =
  Object.freeze([
    'device_approved',
    'account_active',
    'working_hours',
    'cash_within_limit',
  ]);

export interface CourierPreflightCheck {
  code: CourierPreflightCheckCode;
  ok: boolean;
  /** `blocker` — smena ochilmaydi; `warning` — ochiladi, lekin cheklov bor. */
  severity: 'blocker' | 'warning';
  message: string;
  value?: string | number | boolean | null;
  limit?: string | number | null;
  reasons?: string[];
}

export interface CourierPreflightResult {
  ok: boolean;
  checked_at: string;
  valid_until: string | null;
  device_id: string;
  app_version: string;
  checks: CourierPreflightCheck[];
  failed: CourierPreflightCheckCode[];
  warnings: CourierPreflightCheckCode[];
  cod_block_reasons: CourierCodBlockReason[];
}

/** Server tomoni faktlari. */
export interface CourierPreflightServerFacts {
  profile: Pick<
    TezkorCourierProfileView,
    | 'status'
    | 'blocked_until'
    | 'cash_limit'
    | 'employment_type'
    | 'staff_liability_contract'
    | 'thermo_bag_approved'
    | 'sanitary_valid_until'
    | 'approved_device_id'
  >;
  workState: CourierWorkState;
  cashOnHand: number;
  storedCodBlockReasons: unknown;
  /** `tezkor_settings.calendar` (xom payload). */
  calendar: unknown;
}

/** Smena ochish oynasi (Toshkent): ish kuni, `work_start − lead` … `work_end`. */
export function courierShiftWindow(
  now: Date,
  calendarPayload: unknown,
  settings: Pick<DispatchSettings, 'shift_open_lead_minutes'>,
): {
  open: boolean;
  from: string;
  to: string;
  reason?: 'holiday' | 'weekday' | 'time';
} {
  const calendar = parseCityCalendarSettings(calendarPayload);
  const clock = tashkentClock(now);
  const fromMin = Math.max(
    0,
    calendar.work_start - settings.shift_open_lead_minutes,
  );
  const toMin = calendar.work_end;
  const fmt = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const base = { from: fmt(fromMin), to: fmt(toMin) };
  if (calendar.holidays.includes(clock.date)) {
    return { ...base, open: false, reason: 'holiday' };
  }
  if (!calendar.working_weekdays.includes(clock.weekday)) {
    return { ...base, open: false, reason: 'weekday' };
  }
  if (clock.minutes < fromMin || clock.minutes >= toMin) {
    return { ...base, open: false, reason: 'time' };
  }
  return { ...base, open: true };
}

const check = (
  code: CourierPreflightCheckCode,
  ok: boolean,
  message: string,
  extra: Partial<CourierPreflightCheck> = {},
): CourierPreflightCheck => ({
  code,
  ok,
  severity:
    code === 'autostart' || code === 'cod_allowed' || code === 'sanitary_valid'
      ? 'warning'
      : 'blocker',
  message,
  ...extra,
});

/** Faqat server tekshiruvlari (smena ochishda qayta). */
export function evaluateCourierServerChecks(input: {
  now: Date;
  deviceId: string;
  facts: CourierPreflightServerFacts;
  settings: DispatchSettings;
}): CourierPreflightCheck[] {
  const { now, deviceId, facts, settings } = input;
  const profile = facts.profile;
  const blockedUntil = profile.blocked_until
    ? new Date(profile.blocked_until).getTime()
    : NaN;
  const blocked =
    profile.status !== 'active' ||
    facts.workState === 'blocked' ||
    (Number.isFinite(blockedUntil) && blockedUntil > now.getTime());
  const window = courierShiftWindow(now, facts.calendar, settings);
  const cashLimit = Number(profile.cash_limit ?? 0);
  const cash = Number(facts.cashOnHand ?? 0);
  return [
    check(
      'device_approved',
      Boolean(profile.approved_device_id) &&
        profile.approved_device_id === deviceId,
      profile.approved_device_id
        ? profile.approved_device_id === deviceId
          ? 'Qurilma tasdiqlangan'
          : 'Bu qurilma tasdiqlanmagan — tasdiqlangan qurilmadan kiring'
        : 'Qurilma dispetcher tomonidan tasdiqlanmagan',
    ),
    check(
      'account_active',
      !blocked,
      blocked ? 'Akkaunt bloklangan yoki faol emas' : 'Akkaunt faol',
      { value: profile.status ?? null },
    ),
    check(
      'working_hours',
      window.open,
      window.open
        ? 'Ish vaqti'
        : window.reason === 'time'
          ? `Smenani ${window.from}–${window.to} oralig'ida ochish mumkin`
          : 'Bugun Elchi Tezkor ishlamaydi',
      { value: window.reason ?? null, limit: `${window.from}-${window.to}` },
    ),
    check(
      'cash_within_limit',
      cash <= cashLimit,
      cash <= cashLimit
        ? "Qo'ldagi naqd limit ichida"
        : "Qo'ldagi naqd limitdan oshgan — kassaga topshiring",
      { value: cash, limit: cashLimit },
    ),
  ];
}

/**
 * Preflight (K-14): qurilma hisoboti + server faktlari → tekshiruvlar
 * ro'yxati. `ok` — birorta ham `blocker` yiqilmagan. Toza funksiya.
 */
export function evaluateCourierPreflight(input: {
  now: Date;
  device: CourierPreflightDeviceReport;
  facts: CourierPreflightServerFacts;
  settings: DispatchSettings;
}): CourierPreflightResult {
  const { now, device, facts, settings } = input;
  const appVersion = parseAppVersion(device.app_version);
  const minVersion = parseAppVersion(settings.min_app_version) ?? [0, 0, 0];
  const accuracy =
    typeof device.gps_accuracy_m === 'number' &&
    Number.isFinite(device.gps_accuracy_m)
      ? device.gps_accuracy_m
      : null;
  const codReasons = effectiveCourierCodBlockReasons({
    stored: facts.storedCodBlockReasons,
    employmentType: facts.profile.employment_type,
    staffLiabilityContract: facts.profile.staff_liability_contract,
  });
  const today = tashkentClock(now).date;
  const sanitaryOk =
    !facts.profile.thermo_bag_approved ||
    (Boolean(facts.profile.sanitary_valid_until) &&
      String(facts.profile.sanitary_valid_until).slice(0, 10) >= today);

  const server = evaluateCourierServerChecks({
    now,
    deviceId: device.device_id,
    facts,
    settings,
  });
  const byCode = new Map(server.map((item) => [item.code, item]));

  const checks: CourierPreflightCheck[] = [
    byCode.get('device_approved')!,
    check(
      'app_version',
      Boolean(appVersion) && compareAppVersions(appVersion!, minVersion) >= 0,
      appVersion
        ? compareAppVersions(appVersion, minVersion) >= 0
          ? 'Ilova versiyasi yetarli'
          : 'Ilovani yangilang'
        : "Ilova versiyasi noma'lum",
      { value: device.app_version, limit: settings.min_app_version },
    ),
    check(
      'location_permission',
      device.location_permission === 'always',
      device.location_permission === 'always'
        ? 'Joylashuv ruxsati «doim»'
        : 'Joylashuvga «doim» ruxsatini bering',
      { value: device.location_permission },
    ),
    check(
      'gps_enabled',
      device.gps_enabled === true,
      device.gps_enabled ? 'GPS yoqilgan' : 'GPS ni yoqing',
    ),
    check(
      'gps_accuracy',
      accuracy !== null && accuracy <= settings.preflight_max_gps_accuracy_m,
      accuracy === null
        ? "GPS aniqligi noma'lum — ochiq joyda qayta urinib ko'ring"
        : accuracy <= settings.preflight_max_gps_accuracy_m
          ? 'GPS aniqligi yetarli'
          : "GPS aniqligi past — ochiq joyda qayta urinib ko'ring",
      { value: accuracy, limit: settings.preflight_max_gps_accuracy_m },
    ),
    check(
      'mock_location',
      device.mock_location !== true,
      device.mock_location
        ? "Soxta joylashuv (mock) aniqlandi — o'chiring"
        : "Soxta joylashuv yo'q",
    ),
    check(
      'notifications',
      device.notifications_enabled === true,
      device.notifications_enabled
        ? 'Bildirishnomalar yoqilgan'
        : 'Bildirishnomalarni yoqing',
    ),
    check(
      'battery_optimization',
      device.battery_optimization_disabled === true,
      device.battery_optimization_disabled
        ? "Batareya optimallashtirish o'chirilgan"
        : "Ilova uchun batareya optimallashtirishni o'chiring",
    ),
    check(
      'autostart',
      device.autostart_enabled !== false,
      device.autostart_enabled === false
        ? 'Avtoishga tushirishni yoqing (tavsiya)'
        : device.autostart_enabled === null
          ? "Avtoishga tushirish holati noma'lum"
          : 'Avtoishga tushirish yoqilgan',
      { value: device.autostart_enabled },
    ),
    check(
      'battery_level',
      device.is_charging === true ||
        device.battery_pct >= settings.preflight_min_battery_pct,
      device.is_charging === true ||
        device.battery_pct >= settings.preflight_min_battery_pct
        ? 'Batareya yetarli'
        : 'Batareya past — telefonni quvvatlang',
      { value: device.battery_pct, limit: settings.preflight_min_battery_pct },
    ),
    byCode.get('account_active')!,
    byCode.get('working_hours')!,
    byCode.get('cash_within_limit')!,
    check(
      'cod_allowed',
      codReasons.length === 0,
      codReasons.length === 0
        ? 'Naqd (COD) buyurtmalar ochiq'
        : 'Naqd (COD) buyurtmalar yopiq — faqat pulsiz buyurtmalar keladi',
      { reasons: [...codReasons] },
    ),
    check(
      'sanitary_valid',
      sanitaryOk,
      sanitaryOk
        ? 'Sanitariya hujjati amalda'
        : "Sanitariya hujjati muddati o'tgan — oziq-ovqat buyurtmalari kelmaydi",
      { value: facts.profile.sanitary_valid_until ?? null },
    ),
  ];
  const failed = checks
    .filter((item) => !item.ok && item.severity === 'blocker')
    .map((item) => item.code);
  const warnings = checks
    .filter((item) => !item.ok && item.severity === 'warning')
    .map((item) => item.code);
  const ok = failed.length === 0;
  return {
    ok,
    checked_at: now.toISOString(),
    valid_until: ok
      ? new Date(
          now.getTime() + settings.preflight_valid_minutes * 60_000,
        ).toISOString()
      : null,
    device_id: device.device_id,
    app_version: device.app_version,
    checks,
    failed,
    warnings,
    cod_block_reasons: codReasons,
  };
}

/* ─── GPS paket (K-10) ────────────────────────────────────────────────── */

/** Bitta so'rovdagi nuqtalar (dizayn: 20 tagacha). */
export const TEZKOR_GPS_BATCH_MAX_POINTS = 20;
/** Oflayn navbatdan kelgan nuqta shundan eski bo'lsa — tashlanadi. */
export const TEZKOR_GPS_MAX_POINT_AGE_MS = 12 * 60 * 60 * 1000;
/** Qurilma soati oldinda bo'lishi mumkin bo'lgan chegara. */
export const TEZKOR_GPS_MAX_FUTURE_SKEW_MS = 2 * 60 * 1000;
/** Smena boshlanishidan oldingi nuqta (preflight paytidagi) — shuncha qabul. */
export const TEZKOR_GPS_PRE_SHIFT_GRACE_MS = 5 * 60 * 1000;

export const COURIER_LOCATION_SOURCES = ['app', 'app_offline', 'sos'] as const;
export type CourierLocationSource = (typeof COURIER_LOCATION_SOURCES)[number];

export interface CourierLocationPointInput {
  lat?: unknown;
  lng?: unknown;
  accuracy_m?: unknown;
  speed?: unknown;
  battery?: unknown;
  device_time?: unknown;
  is_mock?: unknown;
  offline?: unknown;
}

export interface CourierLocationPoint {
  recorded_at: Date;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  speed: number | null;
  battery: number | null;
  is_mock: boolean;
  source: CourierLocationSource;
}

export const COURIER_LOCATION_REJECT_REASONS = [
  'invalid',
  'duplicate_in_batch',
  'future',
  'too_old',
  'before_shift',
  'after_shift',
  'low_accuracy',
  'mock',
  'impossible_jump',
  'no_shift',
] as const;
export type CourierLocationRejectReason =
  (typeof COURIER_LOCATION_REJECT_REASONS)[number];

const finiteNumber = (value: unknown): number | null => {
  const n =
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

const round = (value: number, digits: number): number => {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
};

export interface CourierLocationBatchResult {
  /** Trekka yoziladigan nuqtalar (vaqt bo'yicha o'sib boruvchi). */
  accepted: CourierLocationPoint[];
  /** Soxta joylashuv nuqtalari — trekka YOZILMAYDI, `fraud_signal`. */
  mock: CourierLocationPoint[];
  /** Imkonsiz sakrashlar — trekka YOZILMAYDI, `fraud_signal`. */
  jumps: Array<{
    point: CourierLocationPoint;
    distance_m: number;
    speed_kmh: number;
  }>;
  rejected: Partial<Record<CourierLocationRejectReason, number>>;
}

/**
 * GPS paketini tekshiradi (toza): koordinata va qiymatlar chegarasi,
 * vaqt oynasi (smena, kelajak, juda eski), takror (bir xil `device_time`),
 * aniqlik, `is_mock`, imkonsiz sakrash. Tartibsiz kelgan nuqtalar
 * saralanadi; `last` (oxirgi qabul qilingan nuqta)dan eski nuqtalar
 * tarix sifatida yoziladi, sakrash faqat yangi nuqtalar zanjirida
 * tekshiriladi.
 */
export function normalizeCourierLocationBatch(input: {
  points: readonly CourierLocationPointInput[];
  now: Date;
  shiftStartedAt: Date;
  shiftEndedAt?: Date | null;
  last?: { lat: number; lng: number; recorded_at: Date } | null;
  settings: Pick<
    DispatchSettings,
    'gps_max_accuracy_m' | 'gps_max_speed_kmh' | 'gps_jump_min_distance_m'
  >;
}): CourierLocationBatchResult {
  const rejected: Partial<Record<CourierLocationRejectReason, number>> = {};
  const reject = (reason: CourierLocationRejectReason) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };
  const nowMs = input.now.getTime();
  const parsed: CourierLocationPoint[] = [];
  for (const raw of input.points) {
    const lat = finiteNumber(raw?.lat);
    const lng = finiteNumber(raw?.lng);
    const time =
      typeof raw?.device_time === 'string' ||
      typeof raw?.device_time === 'number'
        ? new Date(raw.device_time)
        : null;
    if (
      lat === null ||
      lng === null ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180 ||
      (lat === 0 && lng === 0) ||
      !time ||
      !Number.isFinite(time.getTime())
    ) {
      reject('invalid');
      continue;
    }
    const accuracy = finiteNumber(raw?.accuracy_m);
    const speed = finiteNumber(raw?.speed);
    const battery = finiteNumber(raw?.battery);
    parsed.push({
      recorded_at: new Date(Math.floor(time.getTime())),
      lat: round(lat, 6),
      lng: round(lng, 6),
      accuracy_m:
        accuracy !== null && accuracy >= 0
          ? round(Math.min(accuracy, 99_999), 2)
          : null,
      speed:
        speed !== null && speed >= 0 ? round(Math.min(speed, 9_999), 2) : null,
      battery:
        battery !== null
          ? Math.max(0, Math.min(100, Math.round(battery)))
          : null,
      is_mock: raw?.is_mock === true,
      source: raw?.offline === true ? 'app_offline' : 'app',
    });
  }
  parsed.sort((a, b) => a.recorded_at.getTime() - b.recorded_at.getTime());

  const accepted: CourierLocationPoint[] = [];
  const mock: CourierLocationPoint[] = [];
  const jumps: CourierLocationBatchResult['jumps'] = [];
  const seen = new Set<number>();
  const shiftFrom =
    input.shiftStartedAt.getTime() - TEZKOR_GPS_PRE_SHIFT_GRACE_MS;
  const shiftTo = input.shiftEndedAt ? input.shiftEndedAt.getTime() : Infinity;
  const lastMs = input.last ? input.last.recorded_at.getTime() : -Infinity;
  let reference = input.last
    ? { lat: input.last.lat, lng: input.last.lng, t: lastMs }
    : null;

  for (const point of parsed) {
    const t = point.recorded_at.getTime();
    if (seen.has(t)) {
      reject('duplicate_in_batch');
      continue;
    }
    seen.add(t);
    if (t > nowMs + TEZKOR_GPS_MAX_FUTURE_SKEW_MS) {
      reject('future');
      continue;
    }
    if (t < nowMs - TEZKOR_GPS_MAX_POINT_AGE_MS) {
      reject('too_old');
      continue;
    }
    if (t < shiftFrom) {
      reject('before_shift');
      continue;
    }
    if (t > shiftTo) {
      reject('after_shift');
      continue;
    }
    if (point.is_mock) {
      reject('mock');
      mock.push(point);
      continue;
    }
    if (
      point.accuracy_m !== null &&
      point.accuracy_m > input.settings.gps_max_accuracy_m
    ) {
      reject('low_accuracy');
      continue;
    }
    if (reference && t > reference.t) {
      const distance = haversineMeters(reference, point);
      const hours = (t - reference.t) / 3_600_000;
      const speedKmh = hours > 0 ? distance / 1000 / hours : Infinity;
      if (
        distance >= input.settings.gps_jump_min_distance_m &&
        speedKmh > input.settings.gps_max_speed_kmh
      ) {
        reject('impossible_jump');
        jumps.push({
          point,
          distance_m: Math.round(distance),
          speed_kmh: Number.isFinite(speedKmh) ? Math.round(speedKmh) : 99_999,
        });
        continue;
      }
    }
    accepted.push(point);
    if (!reference || t > reference.t) {
      reference = { lat: point.lat, lng: point.lng, t };
    }
  }
  return { accepted, mock, jumps, rejected };
}

/* ─── pauza kalitlari (`service_switch`, DP-07) ────────────────────────── */

export const SERVICE_SWITCH_SCOPES = ['all', 'express', 'district'] as const;
export type ServiceSwitchScope = (typeof SERVICE_SWITCH_SCOPES)[number];

/**
 * Do'konga ko'rinadigan UMUMIY matnlar (N-35; ega qarori 2026-12-22 —
 * ichki sabab faqat xodimlarga). Kalit — `public_text_key`.
 */
export const SERVICE_SWITCH_PUBLIC_TEXTS = Object.freeze({
  temporary: Object.freeze({
    uz: 'Elchi Tezkor vaqtincha yangi buyurtma qabul qilmayapti. Birozdan keyin qayta urinib ko‘ring.',
    ru: 'Elchi Tezkor временно не принимает новые заказы. Попробуйте немного позже.',
  }),
  high_demand: Object.freeze({
    uz: 'Hozir buyurtmalar juda ko‘p — yangi buyurtmalar vaqtincha qabul qilinmaydi.',
    ru: 'Сейчас очень много заказов — новые заказы временно не принимаются.',
  }),
  weather: Object.freeze({
    uz: 'Ob-havo sharoiti tufayli yetkazish vaqtincha to‘xtatildi.',
    ru: 'Из-за погодных условий доставка временно приостановлена.',
  }),
  technical: Object.freeze({
    uz: 'Texnik ishlar olib borilmoqda — yangi buyurtmalar vaqtincha qabul qilinmaydi.',
    ru: 'Ведутся технические работы — новые заказы временно не принимаются.',
  }),
  district_unavailable: Object.freeze({
    uz: 'Bu hududga yetkazish vaqtincha to‘xtatildi.',
    ru: 'Доставка в этот район временно приостановлена.',
  }),
} as const);
export type ServiceSwitchPublicTextKey =
  keyof typeof SERVICE_SWITCH_PUBLIC_TEXTS;
export const SERVICE_SWITCH_PUBLIC_TEXT_KEYS = Object.freeze(
  Object.keys(SERVICE_SWITCH_PUBLIC_TEXTS),
) as readonly ServiceSwitchPublicTextKey[];

export const isServiceSwitchPublicTextKey = (
  value: unknown,
): value is ServiceSwitchPublicTextKey =>
  typeof value === 'string' &&
  (SERVICE_SWITCH_PUBLIC_TEXT_KEYS as readonly string[]).includes(value);

export const SERVICE_SWITCH_REASON_MIN = 3;
export const SERVICE_SWITCH_REASON_MAX = 1000;
export const SERVICE_SWITCH_DURATION_MIN_MINUTES = 5;
export const SERVICE_SWITCH_DURATION_MAX_MINUTES = 7 * 24 * 60;

/** `dispatch.switch.active` qatori — ichki sababsiz. */
export interface ServiceSwitchActiveView {
  id: string;
  scope: ServiceSwitchScope;
  district_id: string | null;
  public_text_key: string;
  started_at: string;
  ended_at: string | null;
}

/** Yaratilayotgan buyurtma faol pauzaga tushadimi (birinchi mosi). */
export function matchServiceSwitch(
  active: readonly ServiceSwitchActiveView[],
  order: {
    service_level: CityServiceLevel;
    district_ids?: ReadonlyArray<string | null | undefined>;
  },
): ServiceSwitchActiveView | null {
  const districts = new Set(
    (order.district_ids ?? []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    ),
  );
  const byScope = (scope: ServiceSwitchScope) =>
    active.filter((item) => item.scope === scope);
  return (
    byScope('all')[0] ??
    (order.service_level === 'express' ? byScope('express')[0] : undefined) ??
    byScope('district').find(
      (item) => item.district_id !== null && districts.has(item.district_id),
    ) ??
    null
  );
}

/** Pauza matni (o'zbekcha) — noma'lum kalit bo'lsa umumiy matn. */
export const serviceSwitchPublicText = (key: unknown): string =>
  (isServiceSwitchPublicTextKey(key)
    ? SERVICE_SWITCH_PUBLIC_TEXTS[key]
    : SERVICE_SWITCH_PUBLIC_TEXTS.temporary
  ).uz;

/* ─── Toshkent kuni (bo'limlar, tanaffus hisobi) ──────────────────────── */

/** Toshkent sanasining (YYYY-MM-DD) boshlanishi — UTC `Date`. */
export function tashkentDayStart(now: Date): Date {
  const date = tashkentClock(now).date;
  return new Date(
    Date.parse(`${date}T00:00:00Z`) - TASHKENT_UTC_OFFSET_MINUTES * 60_000,
  );
}

/** `HH:MM` → shu Toshkent kunidagi lahza (yordamchi, testlar uchun ham). */
export function tashkentTimeOn(now: Date, hhmm: string): Date | null {
  const minutes = parseHhMm(hhmm);
  if (minutes === null) return null;
  return new Date(tashkentDayStart(now).getTime() + minutes * 60_000);
}
