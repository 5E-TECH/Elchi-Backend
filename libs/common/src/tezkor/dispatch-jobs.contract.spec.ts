import { PUBLIC_ERROR_CODES } from '../filters/public-error-fields';
import {
  AUTO_DISPATCH_HYSTERESIS,
  DISPATCH_BACKGROUND_JOB_CRON,
  DISPATCH_BACKGROUND_JOB_ENV,
  GPS_ALERT_STAGES,
  dispatchDayEnd,
  dispatchFlagOff,
  dispatchHealthVerdict,
  gpsSilenceAction,
  nextAutoDispatchState,
  type AutoDispatchTracker,
  type GpsSilenceInput,
} from './dispatch-jobs.contract';
import {
  DISPATCH_SETTINGS_DEFAULTS,
  parseDispatchSettings,
} from './dispatch.contract';
import {
  DISPATCH_OFFER_WITHDRAW_REASONS,
  DISPATCH_UNASSIGN_REASONS,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES,
  TEZKOR_DISPATCH_REALTIME_EVENTS,
} from './dispatch-offer.contract';

/** 2026-12-23 12:00 Toshkent. */
const NOON = new Date('2026-12-23T07:00:00Z');
const minutes = (at: Date, n: number) => new Date(at.getTime() + n * 60_000);

describe('BE-03 PR-C — J-02 «aloqa yo‘q» qarori (gpsSilenceAction)', () => {
  const base = (patch: Partial<GpsSilenceInput> = {}): GpsSilenceInput => ({
    now: NOON,
    workState: 'online',
    shiftOpen: true,
    lastSeenAt: NOON,
    activeOrders: 0,
    cashOnHand: 0,
    stage: 0,
    alertAt: null,
    settings: DISPATCH_SETTINGS_DEFAULTS,
    ...patch,
  });

  it('⭐ bo‘sh online kuryer: 5 daqiqa jim → offline (vaqt bo‘yicha)', () => {
    expect(gpsSilenceAction(base({ now: minutes(NOON, 4) })).kind).toBe('none');
    expect(gpsSilenceAction(base({ now: minutes(NOON, 5) })).kind).toBe(
      'offline',
    );
    // Tanaffusdagi bo'sh kuryer — offline qilinmaydi (J-07 tanaffusni tugatadi).
    expect(
      gpsSilenceAction(base({ now: minutes(NOON, 30), workState: 'break' }))
        .kind,
    ).toBe('none');
    // Signal umuman yo'q — darhol jim hisoblanadi.
    expect(gpsSilenceAction(base({ lastSeenAt: null })).kind).toBe('offline');
  });

  it('⭐ buyurtma / naqd bor: 5 daqiqa → E-05 (offline emas), +10 daqiqa → bosqich 2', () => {
    const busy = { activeOrders: 1, workState: 'on_order' };
    expect(
      gpsSilenceAction(base({ ...busy, now: minutes(NOON, 4) })).kind,
    ).toBe('none');
    expect(
      gpsSilenceAction(base({ ...busy, now: minutes(NOON, 5) })).kind,
    ).toBe('alert');
    const alertAt = minutes(NOON, 5);
    const stage1 = { ...busy, stage: GPS_ALERT_STAGES.alert, alertAt };
    expect(
      gpsSilenceAction(base({ ...stage1, now: minutes(NOON, 14) })).kind,
    ).toBe('none');
    expect(
      gpsSilenceAction(base({ ...stage1, now: minutes(NOON, 15) })).kind,
    ).toBe('escalate');
    // Bosqich 2 — boshqa harakat yo'q (T-25 — keyingi epik).
    expect(
      gpsSilenceAction(
        base({
          ...busy,
          stage: GPS_ALERT_STAGES.escalated,
          alertAt,
          now: minutes(NOON, 120),
        }),
      ).kind,
    ).toBe('none');
    // Faqat naqd (buyurtmasiz) — ham E-05.
    expect(
      gpsSilenceAction(base({ cashOnHand: 50_000, now: minutes(NOON, 6) }))
        .kind,
    ).toBe('alert');
  });

  it('⭐ GPS qaytdi yoki smena yopildi — restore', () => {
    const alertAt = minutes(NOON, 5);
    expect(
      gpsSilenceAction(
        base({
          activeOrders: 1,
          stage: 1,
          alertAt,
          lastSeenAt: minutes(NOON, 6),
          now: minutes(NOON, 6),
        }),
      ).kind,
    ).toBe('restore');
    expect(
      gpsSilenceAction(
        base({ stage: 2, alertAt, shiftOpen: false, now: minutes(NOON, 30) }),
      ).kind,
    ).toBe('restore');
    expect(gpsSilenceAction(base({ shiftOpen: false })).kind).toBe('none');
  });

  it('chegaralar sozlamadan (`dispatch_settings`)', () => {
    const settings = parseDispatchSettings({
      gps_silent_offline_minutes: 2,
      gps_silent_alert_minutes: 3,
      gps_silent_release_minutes: 1,
    });
    expect(
      gpsSilenceAction(base({ settings, now: minutes(NOON, 2) })).kind,
    ).toBe('offline');
    expect(
      gpsSilenceAction(
        base({ settings, activeOrders: 1, now: minutes(NOON, 3) }),
      ).kind,
    ).toBe('alert');
    // Chegaradan tashqari qiymat — sukut.
    expect(
      parseDispatchSettings({ gps_silent_offline_minutes: 0 })
        .gps_silent_offline_minutes,
    ).toBe(5);
  });
});

describe('BE-03 PR-C — J-08 kun oxiri (dispatchDayEnd)', () => {
  const lead = { shift_open_lead_minutes: 30 };
  const at = (hhmm: string, date = '2026-12-23') =>
    new Date(`${date}T${hhmm}:00+05:00`);

  it('⭐ 21:00 dan keyin — bugungi; tun yarmidan keyin — kechagi; kunduzi — yo‘q', () => {
    expect(dispatchDayEnd(at('20:59'), {}, lead)).toEqual({
      due: false,
      date: '2026-12-23',
    });
    expect(dispatchDayEnd(at('21:00'), {}, lead)).toEqual({
      due: true,
      date: '2026-12-23',
    });
    expect(dispatchDayEnd(at('23:59'), {}, lead).date).toBe('2026-12-23');
    expect(dispatchDayEnd(at('02:00', '2026-12-24'), {}, lead)).toEqual({
      due: true,
      date: '2026-12-23',
    });
    // 08:30 — smena oynasi ochildi (09:00 − 30 daqiqa).
    expect(dispatchDayEnd(at('08:30', '2026-12-24'), {}, lead).due).toBe(false);
  });

  it('taqvim `work_end` sozlamadan', () => {
    const calendar = { work_end: '19:00' };
    expect(dispatchDayEnd(at('19:00'), calendar, lead).due).toBe(true);
    expect(dispatchDayEnd(at('18:59'), calendar, lead).due).toBe(false);
  });
});

describe('BE-03 PR-C — J-35 sog‘liq va gisterezis', () => {
  const settings = {
    health_tick_stale_seconds: 30,
    health_max_lag_seconds: 60,
  };

  it('⭐ yurak urishi eski / yo‘q, navbat kechikishi, tick o‘chiq', () => {
    expect(
      dispatchHealthVerdict({
        now: NOON,
        tickEnabled: true,
        tickHeartbeatAt: new Date(NOON.getTime() - 5_000),
        oldestDueAt: new Date(NOON.getTime() - 10_000),
        settings,
      }),
    ).toEqual({
      healthy: true,
      reasons: [],
      tick_age_seconds: 5,
      lag_seconds: 10,
    });
    expect(
      dispatchHealthVerdict({
        now: NOON,
        tickEnabled: true,
        tickHeartbeatAt: new Date(NOON.getTime() - 31_000),
        oldestDueAt: new Date(NOON.getTime() - 61_000),
        settings,
      }).reasons,
    ).toEqual(['tick_stale', 'queue_lag']);
    expect(
      dispatchHealthVerdict({
        now: NOON,
        tickEnabled: true,
        tickHeartbeatAt: null,
        oldestDueAt: null,
        settings,
      }),
    ).toMatchObject({
      healthy: false,
      reasons: ['tick_stale'],
      lag_seconds: 0,
    });
    expect(
      dispatchHealthVerdict({
        now: NOON,
        tickEnabled: false,
        tickHeartbeatAt: NOON,
        oldestDueAt: null,
        settings,
      }).reasons,
    ).toEqual(['tick_disabled']);
  });

  it('⭐ 2 ketma-ket xato → off, 2 ketma-ket sog‘ → on; bitta tebranish holatni o‘zgartirmaydi', () => {
    let tracker: AutoDispatchTracker = {
      state: 'on',
      failures: 0,
      successes: 0,
    };
    const step = (ok: boolean) => {
      const next = nextAutoDispatchState(tracker, ok);
      tracker = next;
      return next;
    };
    expect(AUTO_DISPATCH_HYSTERESIS).toBe(2);
    expect(step(false)).toMatchObject({ state: 'on', changed: false });
    expect(step(true)).toMatchObject({ state: 'on', changed: false });
    expect(step(false)).toMatchObject({ state: 'on', changed: false });
    expect(step(false)).toMatchObject({ state: 'off', changed: true });
    expect(step(false)).toMatchObject({ state: 'off', changed: false });
    expect(step(true)).toMatchObject({ state: 'off', changed: false });
    expect(step(true)).toMatchObject({ state: 'on', changed: true });
  });
});

describe('BE-03 PR-C — kontrakt', () => {
  it('env bayroqlari: off (katta-kichik harf), NODE_ENV=test', () => {
    expect(dispatchFlagOff('off')).toBe(true);
    expect(dispatchFlagOff(' OFF ')).toBe(true);
    expect(dispatchFlagOff('on')).toBe(false);
    expect(dispatchFlagOff(undefined)).toBe(false);
    expect(dispatchFlagOff(undefined, 'test')).toBe(true);
    expect(Object.keys(DISPATCH_BACKGROUND_JOB_ENV).sort()).toEqual(
      Object.keys(DISPATCH_BACKGROUND_JOB_CRON).sort(),
    );
    // Sekund maydoni bilan (6 maydon) — J-06 har 10 s.
    expect(DISPATCH_BACKGROUND_JOB_CRON.j06.split(' ')).toHaveLength(6);
  });

  it('yangi xato kodlari ommaviy ro‘yxatda; withdraw / T-05 sabablari; realtime hodisalar', () => {
    expect(
      PUBLIC_ERROR_CODES[
        TEZKOR_DISPATCH_OFFER_ERROR_CODES.UNASSIGN_NOT_ALLOWED
      ],
    ).toEqual(['city_status']);
    expect(
      PUBLIC_ERROR_CODES[TEZKOR_DISPATCH_OFFER_ERROR_CODES.GPS_ALERT_NOT_FOUND],
    ).toEqual([]);
    expect(DISPATCH_OFFER_WITHDRAW_REASONS).toContain('courier_unavailable');
    expect(DISPATCH_UNASSIGN_REASONS).toEqual([
      'no_ack',
      'gps_lost',
      'courier_request',
      'other',
    ]);
    expect(TEZKOR_DISPATCH_REALTIME_EVENTS).toMatchObject({
      orderUnassigned: 'tezkor.order.unassigned',
      courierState: 'tezkor.courier.state',
      jobAckOverdue: 'tezkor.dispatch.ack_overdue',
      gpsAlert: 'tezkor.dispatch.gps_alert',
      dayEnd: 'tezkor.dispatch.day_end',
    });
  });

  it('PR-C sozlamalari sukutlari', () => {
    expect(DISPATCH_SETTINGS_DEFAULTS).toMatchObject({
      unanswered_break_threshold: 3,
      auto_break_minutes: 15,
      gps_silent_offline_minutes: 5,
      gps_silent_alert_minutes: 5,
      gps_silent_release_minutes: 10,
      health_tick_stale_seconds: 30,
      health_max_lag_seconds: 60,
    });
  });
});
