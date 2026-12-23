import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  CityStatus,
  OutboxService,
  TEZKOR_CITY_ORDER_ERROR_CODES,
  TEZKOR_CITY_ORDER_EVENTS,
  type CityActorRole,
  type CityDispatchSnapshot,
} from '@app/common';
import { CityOrder } from '../entities/city-order.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { CityOrderTransitionService } from './city-order-transition.service';

const ID_RE = /^[1-9]\d{0,18}$/;
const SNAPSHOT_MAX = 100;
const REQUEST_ID_MAX = 64;

/** dispatch → order T-04 buyrug'i (`order.city.assign`). */
export interface CityAssignCommand {
  order_id?: unknown;
  courier_id?: unknown;
  offer_id?: unknown;
  assigned_by?: unknown;
  actor?: { id?: unknown; role?: unknown } | null;
  assigned_at?: unknown;
  earning_snapshot?: unknown;
  request_id?: unknown;
}

/** dispatch → order T-05 buyrug'i (`order.city.unassign`). */
export interface CityUnassignCommand {
  order_id?: unknown;
  courier_id?: unknown;
  reason_code?: unknown;
  comment?: unknown;
  actor?: { id?: unknown; role?: unknown } | null;
  request_id?: unknown;
}

export interface CitySyncResult {
  order_id: string;
  applied: boolean;
  /** Qo'llanmagan bo'lsa — sababi (holat mos emas / takror). */
  reason?: string;
  city_status?: string;
}

interface LockedRow {
  city_status: CityStatus;
  version: number;
  assigned_courier_id: string | null;
  assignment_ack_at: Date | null;
  market_id: string;
}

const quote = (path: string) =>
  path
    .split('.')
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join('.');

const fail = (message: string, field: string): never => {
  throw new RpcException({
    statusCode: 400,
    message,
    data: null,
    code: TEZKOR_CITY_ORDER_ERROR_CODES.INPUT_REQUIRED,
    field,
  });
};

const idOf = (value: unknown, field: string): string => {
  const id =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return ID_RE.test(id) ? id : fail(`${field} noto'g'ri`, field);
};

/** ISO vaqt (dispatch yuboradi); yo'q / noto'g'ri — hozir. */
const timeOf = (value: unknown): Date => {
  const at =
    typeof value === 'string' || value instanceof Date
      ? new Date(value)
      : new Date(NaN);
  return Number.isFinite(at.getTime()) ? at : new Date();
};

const optionalIdOf = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : null;

const requestIdOf = (value: unknown): string | null =>
  typeof value === 'string' && value.trim()
    ? value.trim().slice(0, REQUEST_ID_MAX)
    : null;

const ACTOR_ROLES: readonly CityActorRole[] = [
  'courier',
  'system',
  'dispatcher',
  'senior_dispatcher',
];

/**
 * Elchi Tezkor (BE-03 PR-B) — dispatch-service bilan sinxron (order
 * tomoni). Buyruqlar dispatch outbox'idan keladi (doimiy, takror bo'lishi
 * mumkin) — har biri HOLAT bo'yicha idempotent: allaqachon qo'llangan yoki
 * endi mos bo'lmagan buyruq xatosiz `applied: false` qaytaradi (outbox
 * poison qilmaydi), versiya — `CityOrderTransitionService` (optimistik
 * qulf, `FOR UPDATE` qator ostida).
 *
 *  - `assign` (T-04): `searching`/`escalated` → `assigned`, kuryer, vaqt,
 *    taklifdagi daromad surati qotiriladi. Buyurtma bekor bo'lib ulgurgan
 *    bo'lsa — dispatch'ga `cancelled` hodisasi qayta yuboriladi (kuryer
 *    bo'shaydi).
 *  - `unassign` (T-05): `assigned` (shu kuryer) → `searching`, sabab bilan.
 *  - `escalate` (T-03): `searching` → `escalated`.
 *  - `assignmentAck`: `assignment_ack_at` (shtat kuryeri «Ko'rdim»).
 *  - `snapshots`: dispatch sverkasi uchun buyurtma suratlari.
 */
@Injectable()
export class CityDispatchSyncService {
  private readonly logger = new Logger(CityDispatchSyncService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly transitions: CityOrderTransitionService,
    private readonly outbox: OutboxService,
  ) {}

  private table(manager: EntityManager): string {
    return quote(manager.connection.getMetadata(CityOrder).tablePath);
  }

  private async lock(
    manager: EntityManager,
    orderId: string,
  ): Promise<LockedRow | null> {
    const rows = await manager.query<LockedRow[]>(
      `SELECT city_status, version, assigned_courier_id::text AS assigned_courier_id,
              assignment_ack_at, market_id::text AS market_id
         FROM ${this.table(manager)} WHERE order_id = $1 FOR UPDATE`,
      [orderId],
    );
    return rows[0] ? { ...rows[0], version: Number(rows[0].version) } : null;
  }

  private actor(
    raw: CityAssignCommand['actor'],
    fallback: CityActorRole,
  ): { id: string | null; role: CityActorRole } {
    const role = ACTOR_ROLES.includes(raw?.role as CityActorRole)
      ? (raw!.role as CityActorRole)
      : fallback;
    const id =
      role === 'system'
        ? null
        : typeof raw?.id === 'string' || typeof raw?.id === 'number'
          ? String(raw.id)
          : null;
    return { id, role };
  }

  async assign(command: CityAssignCommand): Promise<CitySyncResult> {
    const orderId = idOf(command?.order_id, 'order_id');
    const courierId = idOf(command?.courier_id, 'courier_id');
    const actor = this.actor(command?.actor, 'system');
    const assignedAt = timeOf(command?.assigned_at);
    const earning =
      command?.earning_snapshot && typeof command.earning_snapshot === 'object'
        ? (command.earning_snapshot as Record<string, unknown>)
        : null;
    return this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, orderId);
      if (!row)
        return { order_id: orderId, applied: false, reason: 'not_found' };
      if (row.city_status === CityStatus.ASSIGNED) {
        return {
          order_id: orderId,
          applied: false,
          reason:
            row.assigned_courier_id === courierId
              ? 'already_assigned'
              : 'assigned_to_other',
          city_status: row.city_status,
        };
      }
      if (
        row.city_status !== CityStatus.SEARCHING &&
        row.city_status !== CityStatus.ESCALATED
      ) {
        if (row.city_status === CityStatus.CANCELLED) {
          // Dispatch biriktirgan paytda buyurtma bekor bo'lgan — kuryer
          // bo'shasin (dispatch tomoni idempotent).
          await this.outbox.enqueue(
            'DISPATCH',
            TEZKOR_CITY_ORDER_EVENTS.cancelled,
            {
              order_id: orderId,
              market_id: row.market_id,
              from_status: row.city_status,
              cancel_fee: 0,
              resync: true,
            },
            { manager },
          );
        }
        return {
          order_id: orderId,
          applied: false,
          reason: 'status_mismatch',
          city_status: row.city_status,
        };
      }
      await this.transitions.apply(
        {
          orderId,
          to: CityStatus.ASSIGNED,
          transitionId: 'T-04',
          expectedVersion: row.version,
          actor,
          requestId: requestIdOf(command?.request_id),
          meta: {
            courier_id: courierId,
            offer_id: optionalIdOf(command?.offer_id),
            assigned_by:
              command?.assigned_by === 'dispatcher' ? 'dispatcher' : 'auto',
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
        [
          orderId,
          courierId,
          assignedAt,
          earning ? JSON.stringify(earning) : null,
        ],
      );
      return {
        order_id: orderId,
        applied: true,
        city_status: CityStatus.ASSIGNED,
      };
    });
  }

  async unassign(command: CityUnassignCommand): Promise<CitySyncResult> {
    const orderId = idOf(command?.order_id, 'order_id');
    const courierId = idOf(command?.courier_id, 'courier_id');
    const reasonCode =
      typeof command?.reason_code === 'string' && command.reason_code.trim()
        ? command.reason_code.trim().slice(0, 64)
        : fail('Sabab shart', 'reason_code');
    const comment =
      typeof command?.comment === 'string' && command.comment.trim()
        ? command.comment.trim().slice(0, 500)
        : null;
    const actor = this.actor(command?.actor, 'courier');
    return this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, orderId);
      if (!row)
        return { order_id: orderId, applied: false, reason: 'not_found' };
      if (
        row.city_status !== CityStatus.ASSIGNED ||
        row.assigned_courier_id !== courierId
      ) {
        return {
          order_id: orderId,
          applied: false,
          reason: 'status_mismatch',
          city_status: row.city_status,
        };
      }
      await this.transitions.apply(
        {
          orderId,
          to: CityStatus.SEARCHING,
          transitionId: 'T-05',
          expectedVersion: row.version,
          actor,
          reasonCode,
          comment,
          requestId: requestIdOf(command?.request_id),
          meta: { courier_id: courierId },
        },
        manager,
      );
      await manager.query(
        `UPDATE ${this.table(manager)}
            SET assigned_courier_id = NULL, assigned_at = NULL,
                assignment_ack_at = NULL, courier_earning_snapshot = NULL,
                updated_at = now()
          WHERE order_id = $1`,
        [orderId],
      );
      return {
        order_id: orderId,
        applied: true,
        city_status: CityStatus.SEARCHING,
      };
    });
  }

  async escalate(command: {
    order_id?: unknown;
    reason_code?: unknown;
    request_id?: unknown;
  }): Promise<CitySyncResult> {
    const orderId = idOf(command?.order_id, 'order_id');
    return this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, orderId);
      if (!row)
        return { order_id: orderId, applied: false, reason: 'not_found' };
      if (row.city_status !== CityStatus.SEARCHING) {
        return {
          order_id: orderId,
          applied: false,
          reason: 'status_mismatch',
          city_status: row.city_status,
        };
      }
      await this.transitions.apply(
        {
          orderId,
          to: CityStatus.ESCALATED,
          transitionId: 'T-03',
          expectedVersion: row.version,
          actor: { id: null, role: 'system' },
          reasonCode:
            typeof command?.reason_code === 'string'
              ? command.reason_code.slice(0, 64)
              : 'courier_not_found',
          requestId: requestIdOf(command?.request_id),
        },
        manager,
      );
      return {
        order_id: orderId,
        applied: true,
        city_status: CityStatus.ESCALATED,
      };
    });
  }

  async assignmentAck(command: {
    order_id?: unknown;
    courier_id?: unknown;
    acked_at?: unknown;
  }): Promise<CitySyncResult> {
    const orderId = idOf(command?.order_id, 'order_id');
    const courierId = idOf(command?.courier_id, 'courier_id');
    const at = timeOf(command?.acked_at);
    // TypeORM (postgres): UPDATE … RETURNING → `[rows, rowCount]`.
    const [rows] = await this.dataSource.query<
      [Array<{ order_id: string }>, number]
    >(
      `UPDATE ${this.table(this.dataSource.manager)}
          SET assignment_ack_at = COALESCE(assignment_ack_at, $3), updated_at = now()
        WHERE order_id = $1 AND assigned_courier_id = $2
          AND city_status = 'assigned'
        RETURNING order_id::text AS order_id`,
      [orderId, courierId, at],
    );
    return {
      order_id: orderId,
      applied: rows.length > 0,
      ...(rows.length ? {} : { reason: 'status_mismatch' }),
    };
  }

  /**
   * Suratlar: `order_ids` (≤ 100, holatidan qat'i nazar) yoki
   * `searching`/`escalated` ro'yxati (`after_order_id` kursori, ≤ 100).
   */
  async snapshots(payload: {
    order_ids?: unknown;
    after_order_id?: unknown;
    limit?: unknown;
  }) {
    const manager = this.dataSource.manager;
    const orders = this.table(manager);
    const points = quote(manager.connection.getMetadata(PickupPoint).tablePath);
    const select = `
      SELECT c.order_id::text AS order_id, c.market_id::text AS market_id,
             c.city_status, c.service_level, c.size_class,
             c.pickup_point_id::text AS pickup_point_id,
             p.lat::float8 AS pickup_lat, p.lng::float8 AS pickup_lng,
             c.dropoff_lat::float8 AS dropoff_lat, c.dropoff_lng::float8 AS dropoff_lng,
             c.dropoff_district_id::text AS dropoff_district_id,
             c.payment_method, c.fee_payer,
             c.cod_amount::float8 AS cod_amount,
             c.declared_value::float8 AS declared_value, c.is_food,
             c.route_distance_m AS distance_m,
             (c.fee_breakdown ->> 'delivery_fee')::float8 AS delivery_fee,
             c.assigned_courier_id::text AS assigned_courier_id,
             c.created_at
        FROM ${orders} c
        LEFT JOIN ${points} p ON p.id = c.pickup_point_id`;
    let rows: Array<Record<string, unknown>>;
    if (Array.isArray(payload?.order_ids)) {
      const ids = payload.order_ids
        .slice(0, SNAPSHOT_MAX)
        .map((id) => idOf(id, 'order_ids'));
      rows = ids.length
        ? await this.dataSource.query(
            `${select} WHERE c.order_id = ANY($1::bigint[]) ORDER BY c.order_id`,
            [ids],
          )
        : [];
    } else {
      const after =
        payload?.after_order_id === null ||
        payload?.after_order_id === undefined
          ? null
          : idOf(payload.after_order_id, 'after_order_id');
      const limit = Math.min(
        SNAPSHOT_MAX,
        Math.max(1, Math.floor(Number(payload?.limit) || SNAPSHOT_MAX)),
      );
      rows = await this.dataSource.query(
        `${select}
          WHERE c.city_status IN ('searching', 'escalated')
            AND ($1::bigint IS NULL OR c.order_id > $1::bigint)
          ORDER BY c.order_id LIMIT $2`,
        [after, limit],
      );
    }
    const items: Array<
      CityDispatchSnapshot & { assigned_courier_id: string | null }
    > = rows.map((row) => ({
      order_id: String(row.order_id),
      market_id: String(row.market_id),
      city_status: String(row.city_status),
      service_level: row.service_level as CityDispatchSnapshot['service_level'],
      size_class: row.size_class as CityDispatchSnapshot['size_class'],
      pickup_point_id: (row.pickup_point_id as string | null) ?? null,
      pickup_lat: row.pickup_lat === null ? NaN : Number(row.pickup_lat),
      pickup_lng: row.pickup_lng === null ? NaN : Number(row.pickup_lng),
      pickup_district_id: null,
      dropoff_lat: row.dropoff_lat === null ? null : Number(row.dropoff_lat),
      dropoff_lng: row.dropoff_lng === null ? null : Number(row.dropoff_lng),
      dropoff_district_id: (row.dropoff_district_id as string | null) ?? null,
      payment_method:
        row.payment_method as CityDispatchSnapshot['payment_method'],
      fee_payer: row.fee_payer as CityDispatchSnapshot['fee_payer'],
      cod_amount: Number(row.cod_amount ?? 0),
      declared_value: Number(row.declared_value ?? 0),
      is_food: row.is_food === true,
      distance_m:
        row.distance_m === null || row.distance_m === undefined
          ? null
          : Number(row.distance_m),
      delivery_fee:
        row.delivery_fee === null || row.delivery_fee === undefined
          ? null
          : Number(row.delivery_fee),
      assigned_courier_id: (row.assigned_courier_id as string | null) ?? null,
      created_at: new Date(row.created_at as string).toISOString(),
    }));
    // Olish nuqtasi koordinatasi yo'q (o'chirilgan qator) — dispatch ochmaydi.
    const valid = items.filter(
      (item) =>
        Number.isFinite(item.pickup_lat) && Number.isFinite(item.pickup_lng),
    );
    if (valid.length !== items.length) {
      this.logger.warn(
        `dispatch suratlari: ${items.length - valid.length} ta buyurtmada olish nuqtasi koordinatasi yo'q`,
      );
    }
    return { success: true, data: { items: valid } };
  }
}
