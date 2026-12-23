/**
 * Elchi Tezkor — dispatch fon ishlari va qo'lda rejim (BE-03 PR-C; texnik
 * dizayn v0.2 «Fon ishlari» J-02 / J-06 / J-07 / J-08 / J-35, DP-09).
 * Toza funksiyalar va kontrakt (DB / RPC yo'q) — servislar va spec'lar
 * uchun bitta manba.
 */
import { parseCityCalendarSettings, tashkentClock } from './city-calendar';
import type { DispatchSettings } from './dispatch.contract';

/** dispatch-service RPC (`dispatch.system.*`, `dispatch.gps_alert.*`, `dispatch.day_end.*`). */
export const TEZKOR_DISPATCH_SYSTEM_CMD = {
  /**
   * J-35: gateway har 10 s da so'raydi — J-01 yurak urishi, navbat
   * kechikishi, qo'lda rejim ijarasi. DB o'qiydi (`dispatch.health` dan
   * farqli — u faqat jarayon tirikligi).
   */
  health: 'dispatch.system.health',
  /**
   * J-35 → dispatch: qo'lda rejim (DP-09). `{ on: true, lease_seconds }` —
   * ijara (gateway har tekshiruvda yangilaydi; to'xtasa — o'zi tugaydi),
   * `{ on: false }` — avtomatik tanlash tiklanadi (qo'lda ishlar qidiruvga).
   */
  manualMode: 'dispatch.system.manual_mode',
  /** `GET /tezkor/dispatch/gps-alerts` — ochiq «aloqa yo'q» (E-05) ogohlantirishlari. */
  gpsAlertList: 'dispatch.gps_alert.list',
  /** `POST /tezkor/dispatch/couriers/:courierId/gps-alert/ack` — dispetcher «ko'rdim». */
  gpsAlertAck: 'dispatch.gps_alert.ack',
  /** `GET /tezkor/dispatch/day-end` — J-08 kun oxiri ro'yxati (E-18). */
  dayEndGet: 'dispatch.day_end.get',
} as const;

/** Fon ishlari (yurak urishi kalitlari `heartbeat:<key>`). */
export const DISPATCH_BACKGROUND_JOBS = [
  'j01',
  'j02',
  'j06',
  'j07',
  'j08',
] as const;
export type DispatchBackgroundJob = (typeof DISPATCH_BACKGROUND_JOBS)[number];

/**
 * Har ishni alohida o'chirish (`off`): `DISPATCH_TICK` (J-01, PR-B),
 * `DISPATCH_J02` … `DISPATCH_J08`; `DISPATCH_JOBS=off` — PR-C ishlarining
 * hammasi. `NODE_ENV=test` — hammasi o'chiq.
 */
export const DISPATCH_BACKGROUND_JOB_ENV: Readonly<
  Record<Exclude<DispatchBackgroundJob, 'j01'>, string>
> = Object.freeze({
  j02: 'DISPATCH_J02',
  j06: 'DISPATCH_J06',
  j07: 'DISPATCH_J07',
  j08: 'DISPATCH_J08',
});

/**
 * Jadval (Toshkent, sekund maydoni bilan; dizayn jadvali): J-06 har 10 s,
 * J-02 va J-07 har 30 s, J-08 har daqiqa (21:00 dan keyin ishlaydi).
 */
export const DISPATCH_BACKGROUND_JOB_CRON: Readonly<
  Record<Exclude<DispatchBackgroundJob, 'j01'>, string>
> = Object.freeze({
  j02: '*/30 * * * * *',
  j06: '*/10 * * * * *',
  j07: '15,45 * * * * *',
  j08: '5 * * * * *',
});

/** `ENV=off` (katta-kichik harf farqsiz) yoki `NODE_ENV=test`. */
export function dispatchFlagOff(
  value: unknown,
  nodeEnv: unknown = undefined,
): boolean {
  const text = (raw: unknown) => (typeof raw === 'string' ? raw.trim() : '');
  if (text(nodeEnv) === 'test') return true;
  return text(value).toLowerCase() === 'off';
}

/* ─── J-02: «aloqa yo'q» (E-05) ─────────────────────────────────────── */

/** 0 — yo'q, 1 — E-05 (dispetcherga), 2 — katta dispetcherga / tovar olinmagan buyurtma qaytarildi. */
export const GPS_ALERT_STAGES = { none: 0, alert: 1, escalated: 2 } as const;

export type GpsSilenceAction =
  | { kind: 'none' }
  /** Faol buyurtmasi va naqdi yo'q — smena yopiladi (`gps_lost`). */
  | { kind: 'offline' }
  /** E-05: dispetcherga, taklif olib qo'yiladi (offline qilinmaydi). */
  | { kind: 'alert' }
  /** E-05 dan keyin: tovar olinmagan → T-05, olingan → katta dispetcherga. */
  | { kind: 'escalate' }
  /** GPS qaytdi — ogohlantirish yopiladi. */
  | { kind: 'restore' };

export interface GpsSilenceInput {
  now: Date;
  workState: string;
  shiftOpen: boolean;
  /** Oxirgi GPS / ilova signali (yo'q — smena holati o'zgargan payt). */
  lastSeenAt: Date | string | null;
  activeOrders: number;
  cashOnHand: number;
  stage: number;
  alertAt: Date | string | null;
  settings: Pick<
    DispatchSettings,
    | 'gps_silent_offline_minutes'
    | 'gps_silent_alert_minutes'
    | 'gps_silent_release_minutes'
  >;
}

const timeOf = (value: Date | string | null): number =>
  value ? new Date(value).getTime() : NaN;

/**
 * J-02 qarori (dizayn J-jadvali): faol buyurtmasi va naqdi yo'q `online`
 * kuryer `gps_silent_offline_minutes` jim → offline; buyurtma / naqd bor
 * kuryer `gps_silent_alert_minutes` → E-05, yana
 * `gps_silent_release_minutes` → bosqich 2. Signal ogohlantirishdan keyin
 * kelgan bo'lsa (yoki smena yopilgan) — `restore`.
 */
export function gpsSilenceAction(input: GpsSilenceInput): GpsSilenceAction {
  const now = input.now.getTime();
  const seen = timeOf(input.lastSeenAt);
  const alertAt = timeOf(input.alertAt);
  if (input.stage > 0) {
    if (!input.shiftOpen) return { kind: 'restore' };
    if (Number.isFinite(seen) && Number.isFinite(alertAt) && seen > alertAt) {
      return { kind: 'restore' };
    }
  }
  if (!input.shiftOpen) return { kind: 'none' };
  const silentMs = Number.isFinite(seen) ? now - seen : Infinity;
  const minutes = (value: number) => value * 60_000;
  const busy = input.activeOrders > 0 || input.cashOnHand > 0;
  if (!busy) {
    if (
      input.workState === 'online' &&
      silentMs >= minutes(input.settings.gps_silent_offline_minutes)
    ) {
      return { kind: 'offline' };
    }
    return { kind: 'none' };
  }
  if (
    input.stage === GPS_ALERT_STAGES.none &&
    silentMs >= minutes(input.settings.gps_silent_alert_minutes)
  ) {
    return { kind: 'alert' };
  }
  if (
    input.stage === GPS_ALERT_STAGES.alert &&
    Number.isFinite(alertAt) &&
    now - alertAt >= minutes(input.settings.gps_silent_release_minutes)
  ) {
    return { kind: 'escalate' };
  }
  return { kind: 'none' };
}

/* ─── J-08: ish kuni oxiri ──────────────────────────────────────────── */

export interface DispatchDayEnd {
  /** Smena oynasidan tashqarida (vaqt bo'yicha) — J-08 ishlaydi. */
  due: boolean;
  /** Hisobot qaysi Toshkent kuniga tegishli (`YYYY-MM-DD`). */
  date: string;
}

/**
 * J-08 vaqti: Toshkent `work_end` (sukut 21:00) dan keyin yoki ertasi
 * kuni smena oynasi ochilguncha (`work_start − shift_open_lead_minutes`).
 * Tun yarmidan keyin — hisobot oldingi kunga.
 */
export function dispatchDayEnd(
  now: Date,
  calendarPayload: unknown,
  settings: Pick<DispatchSettings, 'shift_open_lead_minutes'>,
): DispatchDayEnd {
  const calendar = parseCityCalendarSettings(calendarPayload);
  const clock = tashkentClock(now);
  const openFrom = Math.max(
    0,
    calendar.work_start - settings.shift_open_lead_minutes,
  );
  if (clock.minutes >= calendar.work_end) {
    return { due: true, date: clock.date };
  }
  if (clock.minutes < openFrom) {
    return {
      due: true,
      date: tashkentClock(new Date(now.getTime() - 24 * 3_600_000)).date,
    };
  }
  return { due: false, date: clock.date };
}

/* ─── J-35: sog'liq va qo'lda rejim (DP-09) ─────────────────────────── */

export const DISPATCH_HEALTH_REASONS = [
  /** J-01 tick env bilan o'chirilgan (`DISPATCH_TICK=off`). */
  'tick_disabled',
  /** J-01 yurak urishi `health_tick_stale_seconds` dan eski (yoki yo'q). */
  'tick_stale',
  /** Muddati kelgan eng eski avtomatik ish `health_max_lag_seconds` dan ko'p kutmoqda. */
  'queue_lag',
] as const;
export type DispatchHealthReason = (typeof DISPATCH_HEALTH_REASONS)[number];

export interface DispatchHealthInput {
  now: Date;
  tickEnabled: boolean;
  tickHeartbeatAt: Date | string | null;
  /** Muddati kelgan eng eski avtomatik ishning `next_action_at` (yo'q — null). */
  oldestDueAt: Date | string | null;
  settings: Pick<
    DispatchSettings,
    'health_tick_stale_seconds' | 'health_max_lag_seconds'
  >;
}

export interface DispatchHealthVerdict {
  healthy: boolean;
  reasons: DispatchHealthReason[];
  tick_age_seconds: number | null;
  lag_seconds: number;
}

export function dispatchHealthVerdict(
  input: DispatchHealthInput,
): DispatchHealthVerdict {
  const now = input.now.getTime();
  const reasons: DispatchHealthReason[] = [];
  const beat = timeOf(input.tickHeartbeatAt);
  const tickAge = Number.isFinite(beat)
    ? Math.max(0, Math.floor((now - beat) / 1000))
    : null;
  if (!input.tickEnabled) reasons.push('tick_disabled');
  else if (
    tickAge === null ||
    tickAge > input.settings.health_tick_stale_seconds
  ) {
    reasons.push('tick_stale');
  }
  const due = timeOf(input.oldestDueAt);
  const lag = Number.isFinite(due)
    ? Math.max(0, Math.floor((now - due) / 1000))
    : 0;
  if (lag > input.settings.health_max_lag_seconds) reasons.push('queue_lag');
  return {
    healthy: reasons.length === 0,
    reasons,
    tick_age_seconds: tickAge,
    lag_seconds: lag,
  };
}

/** gateway J-35: ketma-ket shuncha natija holatni almashtiradi (tebranish yo'q). */
export const AUTO_DISPATCH_HYSTERESIS = 2;
/** gateway J-35 tekshiruv oralig'i va dispatch javobi kutilishi. */
export const AUTO_DISPATCH_CHECK_MS = 10_000;
export const AUTO_DISPATCH_RPC_TIMEOUT_MS = 3_000;
/** Qo'lda rejim ijarasi (gateway har tekshiruvda yangilaydi). */
export const MANUAL_MODE_LEASE_SECONDS = 60;

export type AutoDispatchState = 'on' | 'off';

export interface AutoDispatchTracker {
  state: AutoDispatchState;
  /** Ketma-ket muvaffaqiyatsiz / muvaffaqiyatli tekshiruvlar. */
  failures: number;
  successes: number;
}

/** Bitta tekshiruv natijasidan keyingi holat (gisterezis). */
export function nextAutoDispatchState(
  tracker: AutoDispatchTracker,
  ok: boolean,
  threshold = AUTO_DISPATCH_HYSTERESIS,
): AutoDispatchTracker & { changed: boolean } {
  const failures = ok ? 0 : tracker.failures + 1;
  const successes = ok ? tracker.successes + 1 : 0;
  let state = tracker.state;
  if (state === 'on' && failures >= threshold) state = 'off';
  else if (state === 'off' && successes >= threshold) state = 'on';
  return { state, failures, successes, changed: state !== tracker.state };
}

/** `GET /tezkor/system/status` va `tezkor.system.status` push'i. */
export interface TezkorSystemStatusView {
  auto_dispatch: AutoDispatchState;
  /** Oxirgi holat almashgan payt (ISO; ishga tushgandan beri yo'q — null). */
  changed_at: string | null;
  checked_at: string | null;
  dispatch: {
    reachable: boolean;
    healthy: boolean;
    reasons: string[];
    tick_age_seconds: number | null;
    lag_seconds: number | null;
    manual_mode: {
      active: boolean;
      since: string | null;
      until: string | null;
    };
  };
  /** J-35 kuzatuvi o'chiq (`TEZKOR_HEALTH_MONITOR=off`) — holat har doim `on`. */
  monitor_enabled: boolean;
}
