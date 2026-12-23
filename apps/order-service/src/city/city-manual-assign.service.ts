import { Inject, Injectable, Logger } from '@nestjs/common';
import { type ClientProxy, RpcException } from '@nestjs/microservices';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  CityStatus,
  DISPATCH_SETTINGS_DEFAULTS,
  OutboxService,
  TEZKOR_CASH_OVERRIDE_ROLES,
  TEZKOR_CITY_ORDER_EVENTS,
  TEZKOR_COURIER_PROFILE_CMD,
  TEZKOR_DISPATCH_ERROR_CODES,
  TEZKOR_DISPATCH_JOB_ROLES,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
  buildDispatchEarningSnapshot,
  classifyManualAssign,
  dispatchJobFromSnapshot,
  evaluateDispatchCandidate,
  rmqSend,
  type CityActorRole,
  type CityDispatchSnapshot,
  type DispatchCandidateRejectReason,
  type TezkorCourierProfileView,
} from '@app/common';
import { CityOrder } from '../entities/city-order.entity';
import { TezkorSettings } from '../entities/tezkor-settings.entity';
import { CityDispatchSyncService } from './city-dispatch-sync.service';
import { CityOrderTransitionService } from './city-order-transition.service';

const ID_RE = /^[1-9]\d{0,18}$/;
const REQUEST_ID_MAX = 64;
const COMMENT_MAX = 500;
const MAX_LIMIT = 100;
const PROFILE_TIMEOUT_MS = 3_000;
const HQ_TIMEOUT_MS = 3_000;

/**
 * Kuryer hali «qo'lida» bo'lgan Tezkor holatlari (faol buyurtma hisobi;
 * dispatch `active_city_orders` + `has_returning` ga mos).
 */
export const CITY_COURIER_ACTIVE_STATUSES = [
  CityStatus.ASSIGNED,
  CityStatus.AT_PICKUP,
  CityStatus.PICKUP_FAILED,
  CityStatus.PICKED_UP,
  CityStatus.AT_DROPOFF,
  CityStatus.RETURNING,
] as const;

/**
 * Faqat dispatch-service biladigan shartlar (smena, holat, GPS, ochiq
 * taklif, radius) — qo'lda rejimda tekshirilmaydi (javobda `unchecked`).
 */
const DISPATCH_ONLY_REASONS: readonly DispatchCandidateRejectReason[] = [
  'not_on_shift',
  'not_available',
  'gps_stale',
  'pending_offer',
  'outside_radius',
  'after_cutoff',
  'excluded',
];

/** Javobdagi `unchecked[]` — dispatch / finance ishlamaganda bilinmaydigan shartlar. */
export const CITY_MANUAL_ASSIGN_UNCHECKED = [
  'shift',
  'gps',
  'cash_on_hand',
  'finance_cod_block',
] as const;

export interface CityManualAssignPayload {
  order_id?: unknown;
  courier_id?: unknown;
  cash_override_reason?: unknown;
  requester?: { id?: unknown; roles?: unknown };
  request_id?: string;
}

function fail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

const idOf = (value: unknown, field: string): string => {
  const id =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return ID_RE.test(id)
    ? id
    : fail(400, `${field} noto'g'ri`, {
        code: TEZKOR_DISPATCH_ERROR_CODES.INPUT_INVALID,
        field,
      });
};

const quote = (path: string) =>
  path
    .split('.')
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join('.');

/** Rollar ichidan eng kattasi (dispatch `dispatchRequesterRole` bilan bir xil). */
function requesterRole(roles: unknown): string | null {
  const list = Array.isArray(roles) ? roles.map(String) : [];
  const override = TEZKOR_CASH_OVERRIDE_ROLES.find((role) =>
    list.includes(role),
  );
  if (override) return override;
  return TEZKOR_DISPATCH_JOB_ROLES.find((role) => list.includes(role)) ?? null;
}

/**
 * Elchi Tezkor (BE-03 PR-C) — qo'lda rejim (DP-09): dispatch-service
 * ishlamaganda (gateway J-35 `auto_dispatch = off`) dispetcher biriktirishi
 * order-service'da bajariladi:
 *  - tekshiruvlar mavjud ma'lumot bilan: identity `courier_profile`
 *    (tasdiq, blok, qurilma bormi, transport ↔ o'lcham, piyoda masofasi,
 *    issiqlik sumkasi, pilot HQ, shtat COD sharti, naqd limiti ↔ buyurtma
 *    xavfi) + order bazasidagi faol buyurtmalar (`max_active_city_orders`
 *    — kod sukuti); qoidalar `classifyManualAssign` (dispatch bilan bir xil).
 *    Smena / GPS / qo'ldagi naqd / finance COD bloki — bilinmaydi
 *    (`unchecked`): finance'da kuryer naqdi RPC'si yo'q, dispatch keshi
 *    ishlamayapti. Dispetcher kuryer bilan telefonda kelishadi.
 *  - o'zini o'zi band kuryer ham taklifsiz biriktiriladi (taklifni
 *    dispatch yuboradi — u ishlamayapti).
 *  - T-04 (`dispatcher` / `senior_dispatcher` aktori, `meta.manual_mode`)
 *    va dispatch'ga `dispatch.city_order.assigned` (outbox) — tiklanganda
 *    ish `assigned`, `mode = manual` bo'ladi, kuryer band qilinadi.
 *  - `manualQueue` — qidiruvdagi buyurtmalar (dispatch ro'yxati o'rniga).
 */
@Injectable()
export class CityManualAssignService {
  private readonly logger = new Logger(CityManualAssignService.name);
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly transitions: CityOrderTransitionService,
    private readonly outbox: OutboxService,
    private readonly sync: CityDispatchSyncService,
    @Inject('IDENTITY') private readonly identity: ClientProxy,
    @Inject('BRANCH') private readonly branch: ClientProxy,
  ) {}

  private table(manager: EntityManager): string {
    return quote(manager.connection.getMetadata(CityOrder).tablePath);
  }

  async assignManual(payload: CityManualAssignPayload) {
    const orderId = idOf(payload?.order_id, 'order_id');
    const courierId = idOf(payload?.courier_id, 'courier_id');
    const requesterId = idOf(payload?.requester?.id, 'requester.id');
    const role = requesterRole(payload?.requester?.roles);
    if (!role) fail(403, 'Bu amal faqat dispetcher uchun');
    const overrideReason =
      typeof payload?.cash_override_reason === 'string'
        ? payload.cash_override_reason.trim().slice(0, COMMENT_MAX)
        : '';
    const actor: { id: string; role: CityActorRole } = {
      id: requesterId,
      role: role === 'dispatcher' ? 'dispatcher' : 'senior_dispatcher',
    };
    const now = this.now();
    const [snapshot] = (await this.sync.snapshots({ order_ids: [orderId] }))
      .data.items;
    if (!snapshot) {
      fail(404, 'Buyurtma topilmadi', { code: CODES.JOB_NOT_FOUND });
    }
    this.assertSearching(snapshot, courierId);
    if (
      (snapshot.city_status as CityStatus) === CityStatus.ASSIGNED &&
      String(snapshot.assigned_courier_id ?? '') === courierId
    ) {
      // Takror (kalitsiz qayta yuborish) — qayta tekshirmaymiz.
      return this.response(orderId, courierId, {
        version: null,
        alreadyAssigned: true,
        assignedAt: now,
        overridden: [],
        cashOverride: null,
      });
    }
    const profile = await this.profile(courierId);
    const pilot = await this.pilotHqOnly();
    const hqBranchId = pilot ? await this.hqBranchId() : null;
    const activeOrders = await this.activeOrders(courierId, orderId);
    const seed = dispatchJobFromSnapshot(snapshot);
    const job = {
      service_level: seed.service_level,
      size_class: seed.size_class,
      pickup_lat: seed.pickup_lat,
      pickup_lng: seed.pickup_lng,
      dropoff_lat: seed.dropoff_lat,
      dropoff_lng: seed.dropoff_lng,
      distance_m: seed.distance_m,
      cod_amount: seed.cod_amount,
      max_cash_exposure: seed.max_cash_exposure,
      requires_thermo: seed.requires_thermo,
      excluded_courier_ids: [] as string[],
    };
    const settings = DISPATCH_SETTINGS_DEFAULTS;
    const evaluation = evaluateDispatchCandidate({
      now,
      job,
      // Dispatch holati bilinmaydi — neytral (faqat profil va faol buyurtmalar).
      state: {
        courier_id: courierId,
        work_state: 'online',
        shift_id: 'unknown',
        lat: seed.pickup_lat,
        lng: seed.pickup_lng,
        last_seen_at: now,
        device_id: profile?.approved_device_id ?? null,
        cash_on_hand: 0,
        cod_block_reasons: [],
        active_city_orders: activeOrders,
        active_hub_orders: 0,
        has_returning: false,
        pending_offer_id: null,
      },
      profile,
      radiusM: Number.MAX_SAFE_INTEGER,
      settings,
      pilotHqOnly: pilot,
      hqBranchId,
      offerWindowOpen: true,
    });
    const reasons = evaluation.reasons.filter(
      (reason) => !DISPATCH_ONLY_REASONS.includes(reason),
    );
    const decision = classifyManualAssign({
      evaluation: { ...evaluation, reasons, eligible: reasons.length === 0 },
      role: role,
      overrideReason,
      cashOnHand: 0,
      maxCashExposure: seed.max_cash_exposure,
      cashLimit: Number(profile?.cash_limit ?? 0),
      maxOverridePct: settings.cash_override_max_pct,
    });
    if (!decision.ok) {
      fail(
        decision.statusCode,
        decision.code === CODES.TRANSPORT_SIZE_MISMATCH
          ? 'Transport buyurtma o‘lchamiga mos emas'
          : decision.code === CODES.COD_BLOCKED
            ? 'Kuryerda COD bloki — naqd buyurtma berilmaydi'
            : decision.code === CODES.CASH_OVERRIDE_FORBIDDEN
              ? 'Naqd limitidan oshirish faqat katta dispetcher uchun'
              : decision.code === CODES.CASH_LIMIT_EXCEEDED
                ? 'Kuryerning naqd limiti yetmaydi'
                : 'Kuryer bu buyurtmaga mos emas',
        {
          code: decision.code,
          reasons: decision.reasons,
          ...(decision.code === CODES.CASH_LIMIT_EXCEEDED
            ? {
                cash_on_hand: 0,
                max_cash_exposure: seed.max_cash_exposure,
                cash_limit: Number(profile?.cash_limit ?? 0),
                max_override_pct: decision.max_override_pct ?? null,
              }
            : {}),
          ...(decision.code === CODES.TRANSPORT_SIZE_MISMATCH
            ? {
                transport: profile?.transport ?? null,
                size_class: seed.size_class,
              }
            : {}),
        },
      );
    }
    const cashOverride =
      decision.ok && decision.cash_override
        ? {
            by: requesterId,
            role,
            reason: overrideReason,
            cash_on_hand: null,
            max_cash_exposure: seed.max_cash_exposure,
            cash_limit: Number(profile?.cash_limit ?? 0),
            at: now.toISOString(),
          }
        : null;
    const earning = buildDispatchEarningSnapshot({
      job,
      pickupDistanceM: null,
    });

    const result = await this.dataSource.transaction(async (manager) => {
      const [row] = await manager.query<
        Array<{
          city_status: CityStatus;
          version: number;
          assigned_courier_id: string | null;
        }>
      >(
        `SELECT city_status, version, assigned_courier_id::text AS assigned_courier_id
           FROM ${this.table(manager)} WHERE order_id = $1 FOR UPDATE`,
        [orderId],
      );
      if (!row) fail(404, 'Buyurtma topilmadi', { code: CODES.JOB_NOT_FOUND });
      if (
        row.city_status === CityStatus.ASSIGNED &&
        row.assigned_courier_id === courierId
      ) {
        return { applied: false, version: Number(row.version) };
      }
      this.assertSearching(
        {
          city_status: row.city_status,
          assigned_courier_id: row.assigned_courier_id,
        },
        courierId,
      );
      const applied = await this.transitions.apply(
        {
          orderId,
          to: CityStatus.ASSIGNED,
          transitionId: 'T-04',
          expectedVersion: Number(row.version),
          actor,
          requestId:
            typeof payload?.request_id === 'string'
              ? payload.request_id.slice(0, REQUEST_ID_MAX)
              : null,
          meta: {
            courier_id: courierId,
            assigned_by: 'dispatcher',
            manual_mode: true,
            unchecked: CITY_MANUAL_ASSIGN_UNCHECKED,
            overridden: decision.ok ? decision.overridden : [],
            cash_override: cashOverride,
          },
        },
        manager,
      );
      await manager.query(
        `UPDATE ${this.table(manager)}
            SET assigned_courier_id = $2, assigned_at = $3,
                assignment_ack_at = NULL, courier_earning_snapshot = $4,
                updated_at = now()
          WHERE order_id = $1`,
        [orderId, courierId, now, JSON.stringify(earning)],
      );
      await this.outbox.enqueue(
        'DISPATCH',
        TEZKOR_CITY_ORDER_EVENTS.assigned,
        {
          order_id: orderId,
          courier_id: courierId,
          assigned_at: now.toISOString(),
          actor,
          snapshot: { ...snapshot, city_status: CityStatus.ASSIGNED },
        },
        { manager },
      );
      return { applied: true, version: applied.version };
    });
    if (result.applied) {
      this.logger.warn(
        `Qo'lda rejim (DP-09): buyurtma ${orderId} → kuryer ${courierId} (${actor.role} ${requesterId})`,
      );
    }
    return this.response(orderId, courierId, {
      version: result.version,
      alreadyAssigned: !result.applied,
      assignedAt: now,
      overridden: decision.ok ? decision.overridden : [],
      cashOverride,
    });
  }

  private response(
    orderId: string,
    courierId: string,
    info: {
      version: number | null;
      alreadyAssigned: boolean;
      assignedAt: Date;
      overridden: readonly string[];
      cashOverride: Record<string, unknown> | null;
    },
  ) {
    return {
      success: true,
      data: {
        order_id: orderId,
        status: 'assigned' as const,
        city_status: CityStatus.ASSIGNED,
        mode: 'manual' as const,
        outcome: 'assigned' as const,
        assigned_courier_id: courierId,
        assigned_by: 'dispatcher' as const,
        assigned_at: info.assignedAt.toISOString(),
        version: info.version,
        already_assigned: info.alreadyAssigned,
        unchecked: CITY_MANUAL_ASSIGN_UNCHECKED,
        overridden: info.overridden,
        cash_override: info.cashOverride,
      },
    };
  }

  /** Qo'lda rejim navbati: `searching` + `escalated`, eng eskisi oldin. */
  async manualQueue(payload: { page?: unknown; limit?: unknown }) {
    const page = Math.max(1, Math.floor(Number(payload?.page) || 1));
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, Math.floor(Number(payload?.limit) || 20)),
    );
    const table = this.table(this.dataSource.manager);
    const [{ total }] = await this.dataSource.query<Array<{ total: number }>>(
      `SELECT count(*)::int AS total FROM ${table}
        WHERE city_status IN ('searching', 'escalated')`,
    );
    const ids = await this.dataSource.query<Array<{ order_id: string }>>(
      `SELECT order_id::text AS order_id FROM ${table}
        WHERE city_status IN ('searching', 'escalated')
        ORDER BY created_at ASC, order_id ASC
        LIMIT $1 OFFSET $2`,
      [limit, (page - 1) * limit],
    );
    const snapshots = ids.length
      ? (
          await this.sync.snapshots({
            order_ids: ids.map((row) => row.order_id),
          })
        ).data.items
      : [];
    const byId = new Map(snapshots.map((item) => [item.order_id, item]));
    const items = ids
      .map((row) => byId.get(row.order_id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .map((snapshot) => {
        const seed = dispatchJobFromSnapshot(snapshot);
        return {
          order_id: seed.order_id,
          market_id: seed.market_id,
          status: 'searching' as const,
          city_status: snapshot.city_status,
          escalated:
            (snapshot.city_status as CityStatus) === CityStatus.ESCALATED,
          mode: 'manual' as const,
          priority: seed.priority,
          service_level: seed.service_level,
          size_class: seed.size_class,
          pickup: {
            point_id: seed.pickup_point_id,
            lat: seed.pickup_lat,
            lng: seed.pickup_lng,
            district_id: seed.pickup_district_id,
          },
          dropoff: {
            lat: seed.dropoff_lat,
            lng: seed.dropoff_lng,
            district_id: seed.dropoff_district_id,
          },
          payment_method: seed.payment_method,
          cod_amount: seed.cod_amount,
          max_cash_exposure: seed.max_cash_exposure,
          requires_thermo: seed.requires_thermo,
          distance_m: seed.distance_m,
          created_at: seed.created_at.toISOString(),
        };
      });
    return {
      success: true,
      data: { items, meta: { page, limit, total }, source: 'order' as const },
    };
  }

  /* ─── yordamchilar ─────────────────────────────────────────────────── */

  private assertSearching(
    snapshot: Pick<CityDispatchSnapshot, 'city_status'> & {
      assigned_courier_id?: string | null;
    },
    courierId: string,
  ): void {
    const status = snapshot.city_status as CityStatus;
    if (status === CityStatus.SEARCHING || status === CityStatus.ESCALATED) {
      return;
    }
    if (
      status === CityStatus.ASSIGNED &&
      String(snapshot.assigned_courier_id ?? '') === courierId
    ) {
      return;
    }
    fail(409, 'Buyurtma qidiruvda emas', {
      code: CODES.JOB_NOT_SEARCHING,
      status,
    });
  }

  private async profile(
    courierId: string,
  ): Promise<TezkorCourierProfileView | null> {
    try {
      return await rmqSend<TezkorCourierProfileView>(
        this.identity,
        { cmd: TEZKOR_COURIER_PROFILE_CMD.get },
        { courier_id: courierId },
        { timeoutMs: PROFILE_TIMEOUT_MS, retries: 1, attachRequestId: false },
      );
    } catch (error) {
      this.logger.warn(
        `Qo'lda rejim: kuryer ${courierId} profili olinmadi (${(error as Error)?.message ?? 'xato'})`,
      );
      return fail(
        503,
        "Kuryer profili olinmadi — birozdan keyin qayta urinib ko'ring",
      );
    }
  }

  private async pilotHqOnly(): Promise<boolean> {
    const row = await this.dataSource.getRepository(TezkorSettings).findOne({
      where: { group: 'pilot', is_active: true },
    });
    const payload = (row?.payload ?? {}) as { hq_couriers_only?: unknown };
    return payload.hq_couriers_only !== false;
  }

  private async hqBranchId(): Promise<string | null> {
    try {
      const res = await rmqSend<{ data?: { id?: unknown } | null }>(
        this.branch,
        { cmd: 'branch.find_hq' },
        {},
        { timeoutMs: HQ_TIMEOUT_MS, retries: 1, attachRequestId: false },
      );
      const id = res?.data?.id;
      return typeof id === 'string' || typeof id === 'number'
        ? String(id)
        : null;
    } catch {
      return null;
    }
  }

  private async activeOrders(
    courierId: string,
    exceptOrderId: string,
  ): Promise<number> {
    const [{ count }] = await this.dataSource.query<Array<{ count: number }>>(
      `SELECT count(*)::int AS count FROM ${this.table(this.dataSource.manager)}
        WHERE assigned_courier_id = $1 AND city_status = ANY($2::text[])
          AND order_id <> $3`,
      [courierId, [...CITY_COURIER_ACTIVE_STATUSES], exceptOrderId],
    );
    return Number(count ?? 0);
  }
}
