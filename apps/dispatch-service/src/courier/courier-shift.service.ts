import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  type EntityManager,
  type EntityTarget,
  type ObjectLiteral,
} from 'typeorm';
import {
  COURIER_PREFLIGHT_SERVER_CHECKS,
  COURIER_WORK_STATE_ERROR_CODES,
  COURIER_WORK_STATE_LABELS_UZ,
  TEZKOR_DISPATCH_ERROR_CODES as CODES,
  courierCodAllowed,
  courierShiftWindow,
  courierWorkEventsFrom,
  effectiveCourierCodBlockReasons,
  evaluateCourierPreflight,
  evaluateCourierServerChecks,
  isCourierWorkState,
  nextCourierWorkState,
  tashkentClock,
  tashkentDayStart,
  type CourierPreflightDeviceReport,
  type CourierPreflightResult,
  type CourierWorkEvent,
  type CourierWorkState,
  type DispatchSettings,
  type TezkorCourierNotApprovedReason,
  type TezkorCourierProfileView,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { CourierShiftBreak } from '../entities/courier-shift-break.entity';
import { CourierShift } from '../entities/courier-shift.entity';
import { CourierState } from '../entities/courier-state.entity';
import { DispatchOffer } from '../entities/dispatch-offer.entity';
import {
  dispatchFail,
  quoteTablePath,
  requireId,
} from '../common/dispatch-fail';
import { DispatchExternalsService } from '../common/dispatch-externals.service';
import { DispatchSettingsService } from '../common/dispatch-settings.service';

export interface CourierPayload {
  courier_id?: unknown;
  request_id?: string;
}

export interface CourierPreflightPayload extends CourierPayload {
  device?: Partial<Record<keyof CourierPreflightDeviceReport, unknown>>;
}

export interface CourierShiftStartPayload extends CourierPayload {
  device_id?: unknown;
  app_version?: unknown;
}

interface StateRow {
  courier_id: string;
  work_state: CourierWorkState;
  shift_id: string | null;
  cash_on_hand: string | number;
  cod_block_reasons: string[] | null;
  active_city_orders: number;
  active_hub_orders: number;
  has_returning: boolean;
  pending_offer_id: string | null;
  breaks_used_today: number;
  break_day: string | null;
  break_ends_at: Date | null;
  last_seen_at: Date | null;
  last_gps_at: Date | null;
  mock_suspected: boolean;
  device_id: string | null;
  last_preflight: CourierPreflightResult | null;
  last_preflight_at: Date | null;
  last_preflight_ok: boolean;
  state_changed_at: Date | null;
}

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;

/** Holat o'tish xatosi → RpcException (409). */
function failTransition(
  from: CourierWorkState,
  event: CourierWorkEvent,
  activeOrders: number,
): never {
  const result = nextCourierWorkState(from, event, { activeOrders });
  if (
    !result.ok &&
    result.code === COURIER_WORK_STATE_ERROR_CODES.ACTIVE_ORDERS_EXIST
  ) {
    dispatchFail(409, 'Faol buyurtmalar bor — avval ularni yakunlang', {
      code: COURIER_WORK_STATE_ERROR_CODES.ACTIVE_ORDERS_EXIST,
      count: result.active_orders ?? activeOrders,
    });
  }
  dispatchFail(409, 'Bu holatda bu amal mumkin emas', {
    code: COURIER_WORK_STATE_ERROR_CODES.TRANSITION_NOT_ALLOWED,
    from_state: from,
    event,
  });
}

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer smenasi (K-02, K-14): preflight,
 * smena ochish/yopish, tanaffus, joriy holat.
 *
 * Kirish sharti (preflight, smena ochish, tanaffus boshlash): tasdiqlangan
 * Tezkor `courier_profile` (`application_status = approved`), faol `admins`
 * qatori va pilotda (`tezkor_settings.pilot.hq_couriers_only`, sukut true)
 * `home_branch_id` = HQ filiali; aks holda 403
 * `TEZKOR_COURIER_NOT_APPROVED` (`reason`). Smenani yopish va tanaffusni
 * tugatish shartsiz (kuryer smenada «qolib ketmasin»).
 *
 * Holat o'zgarishi bitta tranzaksiyada, `courier_state` qatori
 * `FOR UPDATE` bilan qulflanadi; holatlar `nextCourierWorkState` jadvali
 * bo'yicha. Faol buyurtma = `active_city_orders` + `has_returning`
 * (hisoblagichlarni PR-B yuritadi; hub buyurtmalari smenaga ta'sir
 * qilmaydi).
 */
@Injectable()
export class CourierShiftService {
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly externals: DispatchExternalsService,
    private readonly settings: DispatchSettingsService,
  ) {}

  private table(entity: EntityTarget<ObjectLiteral>): string {
    return quoteTablePath(this.dataSource.getMetadata(entity).tablePath);
  }

  /* ─── kirish sharti ─────────────────────────────────────────────────── */

  /** 403 `TEZKOR_COURIER_NOT_APPROVED` yoki profil + Tezkor sozlamalari. */
  async assertEligible(courierId: string): Promise<{
    profile: TezkorCourierProfileView;
    tezkor: Record<string, unknown>;
  }> {
    const profile = await this.externals.courierProfile(courierId);
    const deny = (reason: TezkorCourierNotApprovedReason, message: string) =>
      dispatchFail(403, message, { code: CODES.COURIER_NOT_APPROVED, reason });
    if (!profile.user_active) {
      deny('user_inactive', 'Kuryer akkaunti faol emas');
    }
    if (!profile.exists) {
      deny('no_profile', 'Elchi Tezkor kuryer profili yo‘q — ariza topshiring');
    }
    if (profile.application_status !== 'approved') {
      deny('application_not_approved', 'Elchi Tezkor arizangiz tasdiqlanmagan');
    }
    const tezkor = await this.externals.tezkorSettings();
    const pilot = (tezkor.pilot ?? {}) as { hq_couriers_only?: unknown };
    if (pilot.hq_couriers_only !== false) {
      const hq = await this.externals.hqBranchId();
      if (!hq || profile.home_branch_id !== hq) {
        deny(
          'pilot_hq_only',
          'Pilot davrida Elchi Tezkor faqat bosh filial kuryerlari uchun',
        );
      }
    }
    return { profile, tezkor };
  }

  /* ─── preflight ─────────────────────────────────────────────────────── */

  async preflight(payload: CourierPreflightPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const device = this.parseDevice(payload?.device);
    const { profile, tezkor } = await this.assertEligible(courierId);
    const settings = await this.settings.current();
    const state = await this.loadState(this.dataSource.manager, courierId);
    const result = evaluateCourierPreflight({
      now: this.now(),
      device,
      facts: {
        profile,
        workState: state?.work_state ?? 'offline',
        cashOnHand: Number(state?.cash_on_hand ?? 0),
        storedCodBlockReasons: state?.cod_block_reasons ?? [],
        calendar: tezkor.calendar,
      },
      settings,
    });
    await this.dataSource.query(
      `INSERT INTO ${this.table(CourierState)}
         ("courier_id", "last_preflight", "last_preflight_at", "last_preflight_ok")
       VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT ("courier_id") DO UPDATE SET
         "last_preflight" = EXCLUDED."last_preflight",
         "last_preflight_at" = EXCLUDED."last_preflight_at",
         "last_preflight_ok" = EXCLUDED."last_preflight_ok",
         "updated_at" = now()`,
      [courierId, JSON.stringify(result), result.checked_at, result.ok],
    );
    return successRes(
      result,
      200,
      result.ok ? 'Preflight o‘tdi' : 'Preflight o‘tmadi',
    );
  }

  /* ─── smena ─────────────────────────────────────────────────────────── */

  async start(payload: CourierShiftStartPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const deviceId = this.requireDeviceId(payload?.device_id);
    const appVersion =
      typeof payload?.app_version === 'string'
        ? payload.app_version.trim().slice(0, 32)
        : null;
    const { profile, tezkor } = await this.assertEligible(courierId);
    const settings = await this.settings.current();
    const now = this.now();

    const view = await this.dataSource.transaction(async (manager) => {
      const state = await this.lockState(manager, courierId);
      if (state.shift_id && state.work_state !== 'offline') {
        return { state, already_open: true };
      }
      const transition = nextCourierWorkState(state.work_state, 'shift_start');
      if (!transition.ok) failTransition(state.work_state, 'shift_start', 0);

      const preflight = this.requireFreshPreflight(
        state,
        deviceId,
        settings,
        now,
      );
      const server = evaluateCourierServerChecks({
        now,
        deviceId,
        facts: {
          profile,
          workState: state.work_state,
          cashOnHand: Number(state.cash_on_hand ?? 0),
          storedCodBlockReasons: state.cod_block_reasons ?? [],
          calendar: tezkor.calendar,
        },
        settings,
      });
      const failed = server.filter((check) => !check.ok);
      if (failed.some((check) => check.code === 'device_approved')) {
        dispatchFail(403, 'Qurilma tasdiqlanmagan', {
          code: CODES.DEVICE_NOT_APPROVED,
        });
      }
      if (failed.length > 0) {
        dispatchFail(409, 'Smenani ochib bo‘lmaydi — tekshiruvlar o‘tmadi', {
          code: CODES.SHIFT_PREFLIGHT_FAILED,
          failed: failed.map((check) => check.code),
        });
      }

      const [shift] = await manager.query<Array<{ id: string }>>(
        `INSERT INTO ${this.table(CourierShift)}
           ("courier_id", "started_at", "device_id", "app_version",
            "preflight", "cash_at_start")
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         RETURNING "id"::text AS id`,
        [
          courierId,
          now,
          deviceId,
          appVersion ?? preflight.app_version ?? null,
          JSON.stringify({ ...preflight, server_checks_at_start: server }),
          Number(state.cash_on_hand ?? 0),
        ],
      );
      const today = tashkentClock(now).date;
      await manager.query(
        `UPDATE ${this.table(CourierState)} SET
           "work_state" = 'online', "shift_id" = $2, "device_id" = $3,
           "app_version" = $4, "mock_suspected" = false,
           "consecutive_unanswered" = 0, "break_ends_at" = NULL,
           "breaks_used_today" = CASE WHEN "break_day" = $5::date
                                      THEN "breaks_used_today" ELSE 0 END,
           "break_day" = $5::date,
           "state_changed_at" = $6, "updated_at" = now()
         WHERE "courier_id" = $1`,
        [courierId, shift.id, deviceId, appVersion, today, now],
      );
      return {
        state: await this.lockState(manager, courierId),
        already_open: false,
      };
    });
    return successRes(
      {
        ...(await this.describe(view.state, settings, tezkor)),
        already_open: view.already_open,
      },
      view.already_open ? 200 : 201,
      view.already_open ? 'Smena allaqachon ochiq' : 'Smena ochildi',
    );
  }

  async end(payload: CourierPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const settings = await this.settings.current();
    const now = this.now();
    const result = await this.dataSource.transaction(async (manager) => {
      const state = await this.lockState(manager, courierId);
      if (!state.shift_id) {
        dispatchFail(409, 'Smena ochiq emas', { code: CODES.SHIFT_NOT_OPEN });
      }
      const active = this.activeOrders(state);
      const transition = nextCourierWorkState(state.work_state, 'shift_end', {
        activeOrders: active,
      });
      if (!transition.ok) failTransition(state.work_state, 'shift_end', active);

      await this.closeOpenBreak(manager, state.shift_id, now, 'shift_end');
      const [totals] = await manager.query<
        Array<{ started_at: Date; break_seconds: number }>
      >(
        `SELECT s."started_at",
                COALESCE((
                  SELECT sum(EXTRACT(EPOCH FROM (COALESCE(b."ended_at", $2) - b."started_at")))
                    FROM ${this.table(CourierShiftBreak)} b
                   WHERE b."shift_id" = s."id"
                ), 0)::int AS break_seconds
           FROM ${this.table(CourierShift)} s
          WHERE s."id" = $1`,
        [state.shift_id, now],
      );
      const total = Math.max(
        0,
        Math.floor(
          (now.getTime() - new Date(totals.started_at).getTime()) / 1000,
        ),
      );
      const breakSeconds = Math.min(total, Math.max(0, totals.break_seconds));
      const cash = Number(state.cash_on_hand ?? 0);
      await manager.query(
        `UPDATE ${this.table(CourierShift)} SET
           "ended_at" = $2, "end_reason" = 'courier', "ended_by" = $3,
           "cash_at_end" = $4, "online_seconds" = $5, "break_seconds" = $6,
           "updated_at" = now()
         WHERE "id" = $1 AND "ended_at" IS NULL`,
        [
          state.shift_id,
          now,
          courierId,
          cash,
          total - breakSeconds,
          breakSeconds,
        ],
      );
      await this.cancelPendingOffer(manager, state);
      await manager.query(
        `UPDATE ${this.table(CourierState)} SET
           "work_state" = 'offline', "shift_id" = NULL, "device_id" = NULL,
           "break_ends_at" = NULL, "pending_offer_id" = NULL,
           "consecutive_unanswered" = 0, "last_preflight_ok" = false,
           "state_changed_at" = $2, "updated_at" = now()
         WHERE "courier_id" = $1`,
        [courierId, now],
      );
      return {
        shift_id: state.shift_id,
        started_at: new Date(totals.started_at).toISOString(),
        ended_at: now.toISOString(),
        online_seconds: total - breakSeconds,
        break_seconds: breakSeconds,
        cash_on_hand: cash,
      };
    });
    return successRes(
      {
        ...result,
        work_state: 'offline' as CourierWorkState,
        // Naqd eslatmasi (K-02): kassaga topshirish — J-10 21:30 gacha.
        cash_reminder:
          result.cash_on_hand > 0
            ? `Qo‘lingizda ${result.cash_on_hand} so‘m naqd bor — bugun kassaga topshiring`
            : null,
        break_max_per_day: settings.break_max_per_day,
      },
      200,
      'Smena yopildi',
    );
  }

  /* ─── tanaffus ──────────────────────────────────────────────────────── */

  async breakStart(payload: CourierPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const { tezkor } = await this.assertEligible(courierId);
    const settings = await this.settings.current();
    const now = this.now();
    const state = await this.dataSource.transaction(async (manager) => {
      const locked = await this.lockState(manager, courierId);
      if (!locked.shift_id) {
        dispatchFail(409, 'Smena ochiq emas', { code: CODES.SHIFT_NOT_OPEN });
      }
      const active = this.activeOrders(locked);
      const transition = nextCourierWorkState(
        locked.work_state,
        'break_start',
        {
          activeOrders: active,
        },
      );
      if (!transition.ok)
        failTransition(locked.work_state, 'break_start', active);

      const [{ used }] = await manager.query<Array<{ used: number }>>(
        `SELECT count(*)::int AS used FROM ${this.table(CourierShiftBreak)}
          WHERE "courier_id" = $1 AND "kind" = 'manual' AND "started_at" >= $2`,
        [courierId, tashkentDayStart(now)],
      );
      if (used >= settings.break_max_per_day) {
        dispatchFail(409, 'Bugungi tanaffuslar soni tugadi', {
          code: CODES.BREAK_LIMIT_REACHED,
          used,
          max_per_day: settings.break_max_per_day,
        });
      }
      const endsAt = new Date(
        now.getTime() + settings.break_max_minutes * 60_000,
      );
      await manager.query(
        `INSERT INTO ${this.table(CourierShiftBreak)}
           ("shift_id", "courier_id", "kind", "started_at", "planned_end_at")
         VALUES ($1, $2, 'manual', $3, $4)`,
        [locked.shift_id, courierId, now, endsAt],
      );
      await this.cancelPendingOffer(manager, locked);
      await manager.query(
        `UPDATE ${this.table(CourierState)} SET
           "work_state" = 'break', "break_ends_at" = $2,
           "breaks_used_today" = $3, "break_day" = $4::date,
           "pending_offer_id" = NULL,
           "state_changed_at" = $5, "updated_at" = now()
         WHERE "courier_id" = $1`,
        [courierId, endsAt, used + 1, tashkentClock(now).date, now],
      );
      return this.lockState(manager, courierId);
    });
    return successRes(
      await this.describe(state, settings, tezkor),
      200,
      'Tanaffus boshlandi',
    );
  }

  async breakEnd(payload: CourierPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const settings = await this.settings.current();
    const now = this.now();
    const state = await this.dataSource.transaction(async (manager) => {
      const locked = await this.lockState(manager, courierId);
      if (locked.work_state !== 'break' || !locked.shift_id) {
        dispatchFail(409, 'Siz tanaffusda emassiz', {
          code: CODES.BREAK_NOT_ACTIVE,
        });
      }
      const active = this.activeOrders(locked);
      const transition = nextCourierWorkState('break', 'break_end', {
        activeOrders: active,
      });
      if (!transition.ok) failTransition('break', 'break_end', active);
      await this.closeOpenBreak(manager, locked.shift_id, now, 'courier');
      await manager.query(
        `UPDATE ${this.table(CourierState)} SET
           "work_state" = $2, "break_ends_at" = NULL,
           "state_changed_at" = $3, "updated_at" = now()
         WHERE "courier_id" = $1`,
        [courierId, transition.to, now],
      );
      return this.lockState(manager, courierId);
    });
    return successRes(
      await this.describe(
        state,
        settings,
        await this.externals.tezkorSettings(),
      ),
      200,
      'Tanaffus tugadi',
    );
  }

  /* ─── joriy holat ───────────────────────────────────────────────────── */

  async state(payload: CourierPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    let eligibility: { ok: boolean; reason: string | null } = {
      ok: true,
      reason: null,
    };
    let tezkor: Record<string, unknown> = {};
    try {
      tezkor = (await this.assertEligible(courierId)).tezkor;
    } catch (error) {
      const body =
        error instanceof RpcException
          ? (error.getError() as { code?: unknown; reason?: unknown })
          : null;
      if (body?.code !== CODES.COURIER_NOT_APPROVED) throw error;
      eligibility = {
        ok: false,
        reason: typeof body.reason === 'string' ? body.reason : null,
      };
      tezkor = await this.externals.tezkorSettings();
    }
    const settings = await this.settings.current();
    const state =
      (await this.loadState(this.dataSource.manager, courierId)) ??
      this.emptyState(courierId);
    return successRes(
      { ...(await this.describe(state, settings, tezkor)), eligibility },
      200,
      'Kuryer holati',
    );
  }

  /* ─── yordamchilar ──────────────────────────────────────────────────── */

  private activeOrders(state: StateRow): number {
    return (
      Math.max(0, Number(state.active_city_orders ?? 0)) +
      (state.has_returning ? 1 : 0)
    );
  }

  private requireDeviceId(value: unknown): string {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!DEVICE_ID_RE.test(id)) {
      dispatchFail(400, "device_id noto'g'ri", {
        code: CODES.INPUT_INVALID,
        field: 'device_id',
      });
    }
    return id;
  }

  /** Ilova hisobotini tekshirilgan shaklga keltiradi (gateway DTO'si ham tekshiradi). */
  parseDevice(
    raw: CourierPreflightPayload['device'],
  ): CourierPreflightDeviceReport {
    const device = raw ?? {};
    const bool = (value: unknown) => value === true;
    const num = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    const permission = device.location_permission;
    return {
      device_id: this.requireDeviceId(device.device_id),
      app_version:
        typeof device.app_version === 'string'
          ? device.app_version.trim().slice(0, 32)
          : '',
      location_permission:
        permission === 'always' || permission === 'foreground'
          ? permission
          : 'denied',
      gps_enabled: bool(device.gps_enabled),
      gps_accuracy_m: num(device.gps_accuracy_m),
      notifications_enabled: bool(device.notifications_enabled),
      battery_optimization_disabled: bool(device.battery_optimization_disabled),
      autostart_enabled:
        typeof device.autostart_enabled === 'boolean'
          ? device.autostart_enabled
          : null,
      battery_pct: Math.max(0, Math.min(100, num(device.battery_pct) ?? 0)),
      is_charging: bool(device.is_charging),
      mock_location: bool(device.mock_location),
    };
  }

  /**
   * Smena ochish uchun oxirgi preflight: o'tgan, shu qurilmadan va
   * `preflight_valid_minutes` ichida. Aks holda 409.
   */
  private requireFreshPreflight(
    state: StateRow,
    deviceId: string,
    settings: DispatchSettings,
    now: Date,
  ): CourierPreflightResult {
    const preflight = state.last_preflight;
    const at = state.last_preflight_at
      ? new Date(state.last_preflight_at).getTime()
      : NaN;
    const required = (reason: string) =>
      dispatchFail(409, 'Avval smena oldi tekshiruvidan (preflight) o‘ting', {
        code: CODES.SHIFT_PREFLIGHT_REQUIRED,
        reason,
        valid_minutes: settings.preflight_valid_minutes,
      });
    if (!preflight || !Number.isFinite(at)) required('missing');
    if (now.getTime() - at > settings.preflight_valid_minutes * 60_000) {
      required('expired');
    }
    if (preflight!.device_id !== deviceId) required('device_mismatch');
    if (!state.last_preflight_ok || !preflight!.ok) {
      dispatchFail(409, 'Smenani ochib bo‘lmaydi — tekshiruvlar o‘tmadi', {
        code: CODES.SHIFT_PREFLIGHT_FAILED,
        failed: Array.isArray(preflight!.failed) ? preflight!.failed : [],
      });
    }
    return preflight!;
  }

  private async closeOpenBreak(
    manager: EntityManager,
    shiftId: string | null,
    now: Date,
    reason: 'courier' | 'shift_end',
  ): Promise<void> {
    if (!shiftId) return;
    await manager.query(
      `UPDATE ${this.table(CourierShiftBreak)} SET
         "ended_at" = GREATEST($2::timestamptz, "started_at"), "end_reason" = $3
       WHERE "shift_id" = $1 AND "ended_at" IS NULL`,
      [shiftId, now, reason],
    );
  }

  /** Kutilayotgan taklif (PR-B) bekor — tanaffus / smena yopilganda. */
  private async cancelPendingOffer(
    manager: EntityManager,
    state: StateRow,
  ): Promise<void> {
    if (!state.pending_offer_id) return;
    await manager.query(
      `UPDATE ${this.table(DispatchOffer)} SET "status" = 'cancelled'
        WHERE "id" = $1 AND "status" = 'pending'`,
      [state.pending_offer_id],
    );
  }

  private stateColumns(): string {
    return `"courier_id"::text AS courier_id, "work_state", "shift_id"::text AS shift_id,
            "cash_on_hand", "cod_block_reasons", "active_city_orders",
            "active_hub_orders", "has_returning", "pending_offer_id"::text AS pending_offer_id,
            "breaks_used_today", "break_day"::text AS break_day, "break_ends_at",
            "last_seen_at", "last_gps_at", "mock_suspected", "device_id",
            "last_preflight", "last_preflight_at", "last_preflight_ok",
            "state_changed_at"`;
  }

  private async loadState(
    manager: EntityManager,
    courierId: string,
  ): Promise<StateRow | null> {
    const rows = await manager.query<StateRow[]>(
      `SELECT ${this.stateColumns()} FROM ${this.table(CourierState)}
        WHERE "courier_id" = $1`,
      [courierId],
    );
    return rows[0] ?? null;
  }

  /** Qatorni (bo'lmasa — `offline` bilan) yaratib, `FOR UPDATE` qulflaydi. */
  private async lockState(
    manager: EntityManager,
    courierId: string,
  ): Promise<StateRow> {
    await manager.query(
      `INSERT INTO ${this.table(CourierState)} ("courier_id")
       VALUES ($1) ON CONFLICT ("courier_id") DO NOTHING`,
      [courierId],
    );
    const rows = await manager.query<StateRow[]>(
      `SELECT ${this.stateColumns()} FROM ${this.table(CourierState)}
        WHERE "courier_id" = $1 FOR UPDATE`,
      [courierId],
    );
    return rows[0];
  }

  private emptyState(courierId: string): StateRow {
    return {
      courier_id: courierId,
      work_state: 'offline',
      shift_id: null,
      cash_on_hand: 0,
      cod_block_reasons: [],
      active_city_orders: 0,
      active_hub_orders: 0,
      has_returning: false,
      pending_offer_id: null,
      breaks_used_today: 0,
      break_day: null,
      break_ends_at: null,
      last_seen_at: null,
      last_gps_at: null,
      mock_suspected: false,
      device_id: null,
      last_preflight: null,
      last_preflight_at: null,
      last_preflight_ok: false,
      state_changed_at: null,
    };
  }

  /** Ilova uchun holat: smena, tanaffus, COD, preflight, taklif kelmaslik sabablari. */
  private async describe(
    state: StateRow,
    settings: DispatchSettings,
    tezkor: Record<string, unknown>,
  ) {
    const now = this.now();
    const workState = isCourierWorkState(state.work_state)
      ? state.work_state
      : 'offline';
    let shift: { id: string; started_at: string } | null = null;
    if (state.shift_id) {
      const rows = await this.dataSource.query<Array<{ started_at: Date }>>(
        `SELECT "started_at" FROM ${this.table(CourierShift)} WHERE "id" = $1`,
        [state.shift_id],
      );
      shift = rows[0]
        ? {
            id: state.shift_id,
            started_at: new Date(rows[0].started_at).toISOString(),
          }
        : null;
    }
    const today = tashkentClock(now).date;
    const usedToday =
      state.break_day === today ? Number(state.breaks_used_today ?? 0) : 0;
    const codReasons = effectiveCourierCodBlockReasons({
      stored: state.cod_block_reasons ?? [],
    });
    const window = courierShiftWindow(now, tezkor.calendar, settings);
    const lastSeen = state.last_seen_at
      ? new Date(state.last_seen_at).getTime()
      : NaN;
    const noOffer: string[] = [];
    if (!shift) noOffer.push('not_on_shift');
    if (workState === 'break') noOffer.push('on_break');
    if (workState === 'on_order') noOffer.push('on_order');
    if (workState === 'emergency') noOffer.push('emergency');
    if (workState === 'blocked') noOffer.push('blocked');
    if (
      shift &&
      (!Number.isFinite(lastSeen) ||
        now.getTime() - lastSeen > settings.gps_fresh_seconds * 1000)
    ) {
      noOffer.push('gps_stale');
    }
    // `mock_suspected` taklifni TO'XTATMAYDI (ega qarori 2026-12-22:
    // avtomatik firibgarlik detektorlari pilotdan keyin) — sabab emas.
    if (!window.open) noOffer.push('outside_hours');
    const preflightAt = state.last_preflight_at
      ? new Date(state.last_preflight_at)
      : null;
    return {
      courier_id: state.courier_id,
      work_state: workState,
      work_state_label: COURIER_WORK_STATE_LABELS_UZ[workState],
      allowed_events: courierWorkEventsFrom(workState),
      shift,
      break: state.break_ends_at
        ? { ends_at: new Date(state.break_ends_at).toISOString() }
        : null,
      breaks_used_today: usedToday,
      breaks_left_today: Math.max(0, settings.break_max_per_day - usedToday),
      break_max_minutes: settings.break_max_minutes,
      last_seen_at: state.last_seen_at
        ? new Date(state.last_seen_at).toISOString()
        : null,
      last_gps_at: state.last_gps_at
        ? new Date(state.last_gps_at).toISOString()
        : null,
      mock_suspected: Boolean(state.mock_suspected),
      cash_on_hand: Number(state.cash_on_hand ?? 0),
      cod_allowed: courierCodAllowed(codReasons),
      cod_block_reasons: codReasons,
      shift_window: { open: window.open, from: window.from, to: window.to },
      preflight: preflightAt
        ? {
            ok: Boolean(state.last_preflight_ok),
            checked_at: preflightAt.toISOString(),
            valid_until: state.last_preflight_ok
              ? new Date(
                  preflightAt.getTime() +
                    settings.preflight_valid_minutes * 60_000,
                ).toISOString()
              : null,
          }
        : null,
      server_checks: COURIER_PREFLIGHT_SERVER_CHECKS,
      no_offer_reasons: noOffer,
    };
  }
}
