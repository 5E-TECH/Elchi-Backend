import { Injectable } from '@nestjs/common';
import { DataSource, IsNull, type EntityManager } from 'typeorm';
import {
  TEZKOR_CITY_ORDER_ERROR_CODES as CODES,
  parsePickupPointWorkHours,
} from '@app/common';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { successRes } from '../../../../libs/common/helpers/response';
import { quoteTablePath } from '../cancel-return/cancel-return-waiting';
import { CityOrder } from '../entities/city-order.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import {
  CITY_ADDRESS_MAX,
  cityBadInput,
  cityCoord,
  cityFail,
  cityId,
  cityPhone,
  cityText,
} from './city-order-input';
import type { CityOrderIdPayload, CityScopePayload } from './city-order.types';

export const PICKUP_POINTS_PER_MARKET_MAX = 50;

export interface PickupPointInput {
  name?: unknown;
  address?: unknown;
  lat?: unknown;
  lng?: unknown;
  landmark?: unknown;
  work_hours?: unknown;
  contact_name?: unknown;
  contact_phone?: unknown;
  is_active?: unknown;
}

export interface PickupPointPayload extends CityOrderIdPayload {
  point?: PickupPointInput | null;
}

const toView = (point: PickupPoint) => ({
  id: String(point.id),
  market_id: String(point.market_id),
  name: point.name,
  address: point.address,
  lat: point.lat,
  lng: point.lng,
  landmark: point.landmark,
  work_hours: point.work_hours,
  contact_name: point.contact_name,
  contact_phone: point.contact_phone,
  tg_linked: Boolean(point.tg_linked_at),
  is_active: point.is_active,
  created_at: point.created_at,
  updated_at: point.updated_at,
});

/**
 * Elchi Tezkor (BE-02 PR-B, M-02) — do'kon olish nuqtalari.
 *
 * O'chirish — yumshoq (`deleted_at`). Faol (yopilmagan) buyurtmasi bor
 * nuqtani o'chirish yoki o'chirib qo'yish (`is_active = false`) — 409
 * `ACTIVE_ORDERS_EXIST`. Nuqta qatori `FOR UPDATE` bilan qulflanadi;
 * yaratish oqimi esa `FOR SHARE` oladi — parallel yaratish o'chirilgan
 * nuqtaga buyurtma qo'ymaydi.
 *
 * Xodimga Telegram havolasi (`POST …/staff-link`) — bildirishnoma epikida.
 */
@Injectable()
export class CityPickupPointService {
  constructor(private readonly dataSource: DataSource) {}

  async list(payload: CityScopePayload & { include_inactive?: unknown }) {
    const marketIds = this.readMarkets(payload);
    const qb = this.dataSource
      .getRepository(PickupPoint)
      .createQueryBuilder('p')
      .where('p.market_id IN (:...marketIds)', { marketIds })
      .andWhere('p.deleted_at IS NULL');
    if (
      payload?.include_inactive !== true &&
      payload?.include_inactive !== 'true'
    ) {
      qb.andWhere('p.is_active = true');
    }
    const rows = await qb.orderBy('p.id', 'ASC').getMany();
    return successRes({ items: rows.map(toView) }, 200, 'Olish nuqtalari');
  }

  async get(payload: CityOrderIdPayload) {
    const marketIds = this.readMarkets(payload);
    const point = await this.find(
      this.dataSource.manager,
      cityId(payload?.id, 'id'),
      marketIds,
    );
    return successRes(toView(point), 200, 'Olish nuqtasi');
  }

  async create(payload: PickupPointPayload) {
    const marketId = cityId(payload?.market_id, 'market_id');
    const input = this.normalize(payload?.point ?? {}, true);
    const repo = this.dataSource.getRepository(PickupPoint);
    const count = await repo.count({
      where: { market_id: marketId, deleted_at: IsNull() },
    });
    if (count >= PICKUP_POINTS_PER_MARKET_MAX) {
      cityFail(409, `Olish nuqtalari ≤ ${PICKUP_POINTS_PER_MARKET_MAX}`);
    }
    const saved = await repo.save(
      repo.create({
        market_id: marketId,
        name: input.name!,
        address: input.address!,
        lat: input.lat!,
        lng: input.lng!,
        landmark: input.landmark ?? null,
        work_hours: input.work_hours ?? {},
        contact_name: input.contact_name ?? null,
        contact_phone: input.contact_phone ?? null,
        is_active: input.is_active ?? true,
      }),
    );
    return successRes(toView(saved), 201, 'Olish nuqtasi qo‘shildi');
  }

  async update(payload: PickupPointPayload) {
    const marketId = cityId(payload?.market_id, 'market_id');
    const pointId = cityId(payload?.id, 'id');
    const patch = this.normalize(payload?.point ?? {}, false);
    if (!Object.keys(patch).length) {
      cityBadInput('point', "O'zgartirish uchun maydon berilmagan");
    }
    const saved = await this.dataSource.transaction(async (manager) => {
      const point = await this.lock(manager, pointId, marketId);
      if (patch.is_active === false && point.is_active) {
        await this.assertNoActiveOrders(manager, pointId);
      }
      await manager.getRepository(PickupPoint).update({ id: pointId }, {
        ...patch,
        updated_at: new Date(),
      } as QueryDeepPartialEntity<PickupPoint>);
      return this.find(manager, pointId, [marketId]);
    });
    return successRes(toView(saved), 200, 'Olish nuqtasi yangilandi');
  }

  async remove(payload: CityOrderIdPayload) {
    const marketId = cityId(payload?.market_id, 'market_id');
    const pointId = cityId(payload?.id, 'id');
    await this.dataSource.transaction(async (manager) => {
      await this.lock(manager, pointId, marketId);
      await this.assertNoActiveOrders(manager, pointId);
      await manager
        .getRepository(PickupPoint)
        .update(
          { id: pointId },
          { deleted_at: new Date(), is_active: false, updated_at: new Date() },
        );
    });
    return successRes(
      { id: pointId, deleted: true },
      200,
      'Olish nuqtasi o‘chirildi',
    );
  }

  /* ─── ichki ─── */

  private readMarkets(payload: CityScopePayload | null | undefined): string[] {
    const raw = payload?.market_ids;
    if (Array.isArray(raw) && raw.length) {
      return [...new Set(raw.map((id) => cityId(id, 'market_ids')))];
    }
    return [cityId(payload?.market_id, 'market_id')];
  }

  private async find(
    manager: EntityManager,
    pointId: string,
    marketIds: string[],
  ): Promise<PickupPoint> {
    const point = await manager
      .getRepository(PickupPoint)
      .createQueryBuilder('p')
      .where('p.id = :pointId', { pointId })
      .andWhere('p.market_id IN (:...marketIds)', { marketIds })
      .andWhere('p.deleted_at IS NULL')
      .getOne();
    if (!point) {
      cityFail(404, 'Olish nuqtasi topilmadi', {
        code: CODES.PICKUP_POINT_NOT_FOUND,
      });
    }
    return point;
  }

  private async lock(
    manager: EntityManager,
    pointId: string,
    marketId: string,
  ): Promise<PickupPoint> {
    const point = await manager
      .getRepository(PickupPoint)
      .createQueryBuilder('p')
      .setLock('pessimistic_write')
      .where('p.id = :pointId AND p.market_id = :marketId', {
        pointId,
        marketId,
      })
      .andWhere('p.deleted_at IS NULL')
      .getOne();
    if (!point) {
      cityFail(404, 'Olish nuqtasi topilmadi', {
        code: CODES.PICKUP_POINT_NOT_FOUND,
      });
    }
    return point;
  }

  private async assertNoActiveOrders(
    manager: EntityManager,
    pointId: string,
  ): Promise<void> {
    const table = quoteTablePath(
      manager.connection.getMetadata(CityOrder).tablePath,
    );
    const rows: Array<{ count: string }> = await manager.query(
      `SELECT count(*)::text AS count FROM ${table}
        WHERE pickup_point_id = $1 AND closed_at IS NULL`,
      [pointId],
    );
    const count = Number(rows[0]?.count ?? 0);
    if (count > 0) {
      cityFail(409, 'Olish nuqtasida faol buyurtmalar bor', {
        code: CODES.ACTIVE_ORDERS_EXIST,
        count,
      });
    }
  }

  private normalize(
    raw: PickupPointInput,
    required: boolean,
  ): Partial<
    Pick<
      PickupPoint,
      | 'name'
      | 'address'
      | 'lat'
      | 'lng'
      | 'landmark'
      | 'work_hours'
      | 'contact_name'
      | 'contact_phone'
      | 'is_active'
    >
  > {
    const patch: ReturnType<CityPickupPointService['normalize']> = {};
    if (required || raw.name !== undefined) {
      patch.name = cityText(raw.name, 'name', 128, true);
    }
    if (required || raw.address !== undefined) {
      patch.address = cityText(raw.address, 'address', CITY_ADDRESS_MAX, true);
    }
    if (required || raw.lat !== undefined || raw.lng !== undefined) {
      patch.lat = cityCoord(raw.lat, 'lat', 90);
      patch.lng = cityCoord(raw.lng, 'lng', 180);
    }
    if (raw.landmark !== undefined) {
      patch.landmark = cityText(raw.landmark, 'landmark', CITY_ADDRESS_MAX);
    }
    if (raw.work_hours !== undefined) {
      const hours = parsePickupPointWorkHours(raw.work_hours ?? {});
      if (!hours.ok) cityBadInput(hours.field, hours.message);
      patch.work_hours = hours.value;
    }
    if (raw.contact_name !== undefined) {
      patch.contact_name = cityText(raw.contact_name, 'contact_name', 128);
    }
    if (raw.contact_phone !== undefined) {
      patch.contact_phone =
        raw.contact_phone === null || raw.contact_phone === ''
          ? null
          : cityPhone(raw.contact_phone, 'contact_phone');
    }
    if (raw.is_active !== undefined) {
      if (typeof raw.is_active !== 'boolean') cityBadInput('is_active');
      patch.is_active = raw.is_active;
    }
    return patch;
  }
}
