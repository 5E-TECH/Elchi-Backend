import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DataSource, type EntityManager } from 'typeorm';
import {
  CityStatus,
  CityStatusTransitionError,
  TEZKOR_CITY_ORDER_ERROR_CODES as CODES,
  assertCityTransition,
  isCityActorRole,
  isCityStatus,
  isCityTerminalStatus,
  isCityTransitionId,
  requiredCityTransitionInputs,
  type CityActorRole,
  type CityOrderStatusEffect,
  type CityTransitionDef,
  type CityTransitionId,
} from '@app/common';
import { quoteTablePath } from '../cancel-return/cancel-return-waiting';
import { CityOrder } from '../entities/city-order.entity';
import { CityOrderStatusLog } from '../entities/city-order-status-log.entity';

const ID_RE = /^\d{1,19}$/;
const TEXT_MAX = 2_000;
const REASON_CODE_MAX = 64;
const REQUEST_ID_MAX = 64;

export interface CityTransitionActor {
  /** NULL — tizim (fon ishi). */
  id: string | null;
  role: CityActorRole;
}

export interface CityTransitionGps {
  lat: number;
  lng: number;
  accuracyM?: number | null;
}

export interface CityTransitionCommand {
  orderId: string;
  to: CityStatus;
  /** Mijoz ko'rgan `city_order.version` — optimistik qulf. */
  expectedVersion: number;
  actor: CityTransitionActor;
  /** Bir (from, to) ga ikki o'tish bo'lsa (T-24 / T-25) — aniq tanlash. */
  transitionId?: CityTransitionId;
  reasonCode?: string | null;
  comment?: string | null;
  gps?: CityTransitionGps | null;
  /** Oflayn navbatdan kelgan amalning qurilma vaqti. */
  deviceTime?: Date | null;
  requestId?: string | null;
  meta?: Record<string, unknown> | null;
}

export interface CityTransitionResult {
  order_id: string;
  transition_id: CityTransitionId;
  from_status: CityStatus | null;
  to_status: CityStatus;
  version: number;
  closed_at: Date | null;
  /**
   * Chaqiruvchi SHU tranzaksiyada bajarishi kerak bo'lgan `orders.status`
   * effekti (PR-B: `sellOrder`, `cancelOrder`, …). Bu servis `orders` ga
   * TEGMAYDI.
   */
  order_status_effect: CityOrderStatusEffect | null;
}

export interface CityCreatedLogCommand {
  orderId: string;
  actor: CityTransitionActor;
  requestId?: string | null;
  meta?: Record<string, unknown> | null;
}

interface CityOrderStateRow {
  city_status: string;
  version: number | string;
}

function fail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

const inputRequired = (field: string, message: string): never =>
  fail(400, message, { code: CODES.INPUT_REQUIRED, field });

const optionalText = (
  value: unknown,
  max: number,
  field: string,
): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    return fail(400, `${field} matn bo'lishi kerak`);
  }
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) {
    return fail(400, `${field} juda uzun (≤ ${max})`);
  }
  return text;
};

const isFiniteIn = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max;

/** TypeORM (postgres) UPDATE uchun `[rows, rowCount]` qaytaradi. */
const rowsOf = <T>(raw: unknown): T[] => {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0] as T[];
  return Array.isArray(raw) ? (raw as T[]) : [];
};

/**
 * Elchi Tezkor (BE-02 PR-A) — `city_order.city_status` o'tishini ATOMIK
 * qo'llash. Yagona yozish yo'li: boshqa kod `city_status` / `version` ni
 * to'g'ridan-to'g'ri yangilamaydi.
 *
 * Bitta tranzaksiya (chaqiruvchining `EntityManager` i yoki yangi):
 *  1) qator o'qiladi (yo'q → 404 `CITY_ORDER_NOT_FOUND`);
 *  2) `version` mos emas → 409 `CITY_ORDER_VERSION_CONFLICT`
 *     (`current_version`, `city_status`);
 *  3) (from, to, aktor) jadvaldan — yo'q → 409
 *     `CITY_STATUS_TRANSITION_NOT_ALLOWED`;
 *  4) majburiy kirish (sabab; kuryerga GPS) yo'q → 400
 *     `CITY_TRANSITION_INPUT_REQUIRED` (`field`);
 *  5) `UPDATE … SET city_status, version = version + 1, closed_at WHERE
 *     order_id AND version = kutilgan` — 0 qator (parallel yozuv) → 409;
 *  6) `city_order_status_log` ga qator (shu tranzaksiyada; `version` —
 *     yangi qiymat, UNIQUE (order_id, version)).
 *
 * `orders.status`, custody, pul, bildirishnoma — BU YERDA EMAS: natijadagi
 * `order_status_effect` ni chaqiruvchi (PR-B) shu tranzaksiyada bajaradi.
 * Rasm/kod/hodisa/tasdiq kirishlari ham PR-B endpointlarida tekshiriladi.
 * RMQ/gateway'ga chiqarilmagan (PR-B: `TEZKOR_CITY_ORDER_CMD.transition`).
 */
@Injectable()
export class CityOrderTransitionService {
  constructor(private readonly dataSource: DataSource) {}

  async apply(
    command: CityTransitionCommand,
    manager?: EntityManager,
  ): Promise<CityTransitionResult> {
    const input = this.normalize(command);
    if (manager) return this.applyIn(manager, input);
    return this.dataSource.transaction((tx) => this.applyIn(tx, input));
  }

  /**
   * T-01 jurnal qatori: `city_order` ayni tranzaksiyada `created`, `version`
   * 1 bilan yozilgandan keyin chaqiriladi (PR-B yaratish oqimi).
   */
  async logCreated(
    command: CityCreatedLogCommand,
    manager: EntityManager,
  ): Promise<CityTransitionResult> {
    const orderId = this.orderId(command.orderId);
    const actor = this.actor(command.actor);
    const transition = this.assertAllowed(
      null,
      CityStatus.CREATED,
      actor.role,
      'T-01',
    );
    const state = await this.readState(manager, orderId);
    if (state.city_status !== CityStatus.CREATED || state.version !== 1) {
      fail(409, 'Buyurtma allaqachon yaratilgan holatdan o‘tgan', {
        code: CODES.VERSION_CONFLICT,
        current_version: state.version,
        city_status: state.city_status,
      });
    }
    await this.insertLog(manager, {
      orderId,
      transition,
      from: null,
      to: CityStatus.CREATED,
      version: 1,
      actor,
      reasonCode: null,
      comment: null,
      gps: null,
      deviceTime: null,
      requestId: optionalText(command.requestId, REQUEST_ID_MAX, 'request_id'),
      meta: this.meta(command.meta),
    });
    return {
      order_id: orderId,
      transition_id: transition.id,
      from_status: null,
      to_status: CityStatus.CREATED,
      version: 1,
      closed_at: null,
      order_status_effect: transition.orderStatusEffect,
    };
  }

  private async applyIn(
    manager: EntityManager,
    input: NormalizedCommand,
  ): Promise<CityTransitionResult> {
    const state = await this.readState(manager, input.orderId);
    if (state.version !== input.expectedVersion) {
      this.versionConflict(state);
    }
    const from = state.city_status;
    const transition = this.assertAllowed(
      from,
      input.to,
      input.actor.role,
      input.transitionId,
    );
    for (const field of requiredCityTransitionInputs(
      transition,
      input.actor.role,
    )) {
      if (field === 'reason' && !input.reasonCode) {
        inputRequired('reason_code', 'Sabab tanlanishi shart');
      }
      if (field === 'gps' && !input.gps) {
        inputRequired('gps', 'Joylashuv (GPS) shart');
      }
    }

    const closing = isCityTerminalStatus(input.to);
    const table = this.table(manager, CityOrder);
    const updated = rowsOf<{
      version: number | string;
      closed_at: Date | null;
    }>(
      await manager.query(
        `UPDATE ${table}
            SET city_status = $1,
                version = version + 1,
                updated_at = now(),
                closed_at = CASE WHEN $2::boolean THEN now() ELSE NULL END
          WHERE order_id = $3 AND version = $4
          RETURNING version, closed_at`,
        [input.to, closing, input.orderId, input.expectedVersion],
      ),
    );
    if (updated.length === 0) {
      // Parallel yozuv o'qish va UPDATE orasida versiyani oldi.
      this.versionConflict(await this.readState(manager, input.orderId));
    }
    const version = Number(updated[0].version);

    await this.insertLog(manager, {
      orderId: input.orderId,
      transition,
      from,
      to: input.to,
      version,
      actor: input.actor,
      reasonCode: input.reasonCode,
      comment: input.comment,
      gps: input.gps,
      deviceTime: input.deviceTime,
      requestId: input.requestId,
      meta: input.meta,
    });

    return {
      order_id: input.orderId,
      transition_id: transition.id,
      from_status: from,
      to_status: input.to,
      version,
      closed_at: updated[0].closed_at ?? null,
      order_status_effect: transition.orderStatusEffect,
    };
  }

  private assertAllowed(
    from: CityStatus | null,
    to: CityStatus,
    role: CityActorRole,
    transitionId?: CityTransitionId,
  ): CityTransitionDef {
    try {
      return assertCityTransition(from, to, role, transitionId);
    } catch (error) {
      if (error instanceof CityStatusTransitionError) {
        throw new RpcException(error.toRpcError());
      }
      throw error;
    }
  }

  private async readState(
    manager: EntityManager,
    orderId: string,
  ): Promise<{ city_status: CityStatus; version: number }> {
    const rows = await manager.query<CityOrderStateRow[]>(
      `SELECT city_status, version
         FROM ${this.table(manager, CityOrder)}
        WHERE order_id = $1`,
      [orderId],
    );
    const row = rows[0];
    if (!row) {
      fail(404, 'Tezkor buyurtma topilmadi', { code: CODES.NOT_FOUND });
    }
    if (!isCityStatus(row.city_status)) {
      // DB CHECK bor — bu yerga kelmasligi kerak.
      throw new Error(
        `city_order ${orderId}: noma'lum status ${row.city_status}`,
      );
    }
    return { city_status: row.city_status, version: Number(row.version) };
  }

  private versionConflict(state: {
    city_status: CityStatus;
    version: number;
  }): never {
    return fail(409, 'Buyurtma boshqa amal bilan o‘zgardi — yangilang', {
      code: CODES.VERSION_CONFLICT,
      current_version: state.version,
      city_status: state.city_status,
    });
  }

  private async insertLog(
    manager: EntityManager,
    row: {
      orderId: string;
      transition: CityTransitionDef;
      from: CityStatus | null;
      to: CityStatus;
      version: number;
      actor: CityTransitionActor;
      reasonCode: string | null;
      comment: string | null;
      gps: CityTransitionGps | null;
      deviceTime: Date | null;
      requestId: string | null;
      meta: Record<string, unknown>;
    },
  ): Promise<void> {
    await manager.query(
      `INSERT INTO ${this.table(manager, CityOrderStatusLog)}
         (order_id, transition_id, from_status, to_status, version,
          actor_id, actor_role, reason_code, comment, lat, lng, accuracy_m,
          device_time, request_id, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`,
      [
        row.orderId,
        row.transition.id,
        row.from,
        row.to,
        row.version,
        row.actor.id,
        row.actor.role,
        row.reasonCode,
        row.comment,
        row.gps?.lat ?? null,
        row.gps?.lng ?? null,
        row.gps?.accuracyM ?? null,
        row.deviceTime,
        row.requestId,
        JSON.stringify(row.meta),
      ],
    );
  }

  private table(
    manager: EntityManager,
    entity: typeof CityOrder | typeof CityOrderStatusLog,
  ): string {
    return quoteTablePath(manager.connection.getMetadata(entity).tablePath);
  }

  /* ─── kirishni tekshirish ─────────────────────────────────────────── */

  private normalize(command: CityTransitionCommand): NormalizedCommand {
    const orderId = this.orderId(command.orderId);
    if (!isCityStatus(command.to)) {
      fail(400, 'Noma’lum maqsad status');
    }
    if (
      !Number.isInteger(command.expectedVersion) ||
      command.expectedVersion < 1
    ) {
      fail(400, 'expected_version musbat butun son bo‘lishi kerak');
    }
    if (
      command.transitionId !== undefined &&
      !isCityTransitionId(command.transitionId)
    ) {
      fail(400, 'Noma’lum transition_id');
    }
    let gps: CityTransitionGps | null = null;
    if (command.gps) {
      const { lat, lng, accuracyM } = command.gps;
      if (!isFiniteIn(lat, -90, 90) || !isFiniteIn(lng, -180, 180)) {
        fail(400, 'GPS koordinatalari noto‘g‘ri', { field: 'gps' });
      }
      if (
        accuracyM !== undefined &&
        accuracyM !== null &&
        !isFiniteIn(accuracyM, 0, 1_000_000)
      ) {
        fail(400, 'GPS aniqligi noto‘g‘ri', { field: 'gps' });
      }
      gps = {
        lat,
        lng,
        accuracyM:
          accuracyM === undefined || accuracyM === null
            ? null
            : Math.round(accuracyM),
      };
    }
    let deviceTime: Date | null = null;
    if (command.deviceTime !== undefined && command.deviceTime !== null) {
      if (
        !(command.deviceTime instanceof Date) ||
        Number.isNaN(command.deviceTime.getTime())
      ) {
        fail(400, 'device_time noto‘g‘ri');
      }
      deviceTime = command.deviceTime;
    }
    return {
      orderId,
      to: command.to,
      expectedVersion: command.expectedVersion,
      actor: this.actor(command.actor),
      transitionId: command.transitionId,
      reasonCode: optionalText(
        command.reasonCode,
        REASON_CODE_MAX,
        'reason_code',
      ),
      comment: optionalText(command.comment, TEXT_MAX, 'comment'),
      gps,
      deviceTime,
      requestId: optionalText(command.requestId, REQUEST_ID_MAX, 'request_id'),
      meta: this.meta(command.meta),
    };
  }

  private orderId(value: unknown): string {
    const text =
      typeof value === 'string' || typeof value === 'number'
        ? String(value).trim()
        : '';
    if (!ID_RE.test(text)) fail(400, 'order_id noto‘g‘ri');
    return text;
  }

  private actor(value: CityTransitionActor | undefined): CityTransitionActor {
    if (!value || !isCityActorRole(value.role)) {
      return fail(400, 'Aktor roli noto‘g‘ri');
    }
    if (value.id === null || value.id === undefined) {
      if (value.role !== 'system') fail(400, 'Aktor id shart');
      return { id: null, role: value.role };
    }
    const id = String(value.id).trim();
    if (!ID_RE.test(id)) fail(400, 'Aktor id noto‘g‘ri');
    return { id, role: value.role };
  }

  private meta(value: unknown): Record<string, unknown> {
    if (value === null || value === undefined) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
      return fail(400, 'meta obyekt bo‘lishi kerak');
    }
    return value as Record<string, unknown>;
  }
}

interface NormalizedCommand {
  orderId: string;
  to: CityStatus;
  expectedVersion: number;
  actor: CityTransitionActor;
  transitionId?: CityTransitionId;
  reasonCode: string | null;
  comment: string | null;
  gps: CityTransitionGps | null;
  deviceTime: Date | null;
  requestId: string | null;
  meta: Record<string, unknown>;
}
