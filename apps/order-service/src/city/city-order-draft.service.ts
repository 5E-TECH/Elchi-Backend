import { Injectable } from '@nestjs/common';
import { DataSource, IsNull, type EntityManager } from 'typeorm';
import { TEZKOR_CITY_ORDER_ERROR_CODES as CODES } from '@app/common';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { successRes } from '../../../../libs/common/helpers/response';
import { CityOrderDraft } from '../entities/city-order-draft.entity';
import { cityBadInput, cityFail, cityId } from './city-order-input';
import type { CityOrderCreateInput } from './city-order-input';
import { CityOrderService } from './city-order.service';
import type { CityOrderIdPayload, CityScopePayload } from './city-order.types';

/** Qoralama payload'i (JSON) chegarasi. */
export const CITY_DRAFT_PAYLOAD_MAX_BYTES = 32_768;
export const CITY_DRAFTS_PER_MARKET_MAX = 200;
const LIST_LIMIT_MAX = 100;

export interface CityDraftPayload extends CityOrderIdPayload {
  payload?: unknown;
  /** `submit`: yangi narx (qoralamadagi eskirgan bo'lishi mumkin). */
  quote_id?: unknown;
  page?: unknown;
  limit?: unknown;
}

const toView = (draft: CityOrderDraft) => ({
  id: String(draft.id),
  market_id: String(draft.market_id),
  payload: draft.payload,
  created_by: draft.created_by,
  created_at: draft.created_at,
  updated_at: draft.updated_at,
  submitted_order_id: draft.submitted_order_id,
});

/**
 * Elchi Tezkor (BE-02 PR-B, M-19) — buyurtma qoralamalari. Ish vaqtidan
 * tashqarida (`TEZKOR_CUTOFF_PASSED`, `draft_allowed`) do'kon qoralama
 * saqlaydi va keyin yuboradi (`submit` — `CityOrderService.create` bilan
 * AYNI yo'l; qoralama shu tranzaksiyada yopiladi, ikki marta yuborilmaydi).
 *
 * J-18 (09:00 eslatma) — bildirishnoma yo'li BE-11 da.
 */
@Injectable()
export class CityOrderDraftService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly orders: CityOrderService,
  ) {}

  async list(payload: CityDraftPayload) {
    const marketIds = this.orders.readMarkets(payload);
    const page = Math.max(1, Math.floor(Number(payload?.page)) || 1);
    const limit = Math.min(
      LIST_LIMIT_MAX,
      Math.max(1, Math.floor(Number(payload?.limit)) || 20),
    );
    const [rows, total] = await this.dataSource
      .getRepository(CityOrderDraft)
      .createQueryBuilder('d')
      .where('d.market_id IN (:...marketIds)', { marketIds })
      .andWhere('d.submitted_order_id IS NULL')
      .orderBy('d.updated_at', 'DESC')
      .addOrderBy('d.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return successRes(
      { items: rows.map(toView), total, page, limit },
      200,
      'Qoralamalar',
    );
  }

  async get(payload: CityDraftPayload) {
    const marketIds = this.orders.readMarkets(payload);
    const draft = await this.find(
      this.dataSource.manager,
      cityId(payload?.id, 'id'),
      marketIds,
    );
    return successRes(toView(draft), 200, 'Qoralama');
  }

  async create(payload: CityDraftPayload) {
    const marketId = this.orders.writeMarket(payload);
    const body = this.body(payload?.payload);
    const createdBy = this.actorId(payload);
    const repo = this.dataSource.getRepository(CityOrderDraft);
    const open = await repo.count({
      where: { market_id: marketId, submitted_order_id: IsNull() },
    });
    if (open >= CITY_DRAFTS_PER_MARKET_MAX) {
      cityFail(409, `Ochiq qoralamalar ≤ ${CITY_DRAFTS_PER_MARKET_MAX}`);
    }
    const saved = await repo.save(
      repo.create({
        market_id: marketId,
        payload: body,
        created_by: createdBy,
      }),
    );
    return successRes(toView(saved), 201, 'Qoralama saqlandi');
  }

  async update(payload: CityDraftPayload) {
    const marketId = this.orders.writeMarket(payload);
    const draftId = cityId(payload?.id, 'id');
    const body = this.body(payload?.payload);
    const saved = await this.dataSource.transaction(async (manager) => {
      await this.lockOpen(manager, draftId, marketId);
      await manager.getRepository(CityOrderDraft).update({ id: draftId }, {
        payload: body,
        updated_at: new Date(),
      } as QueryDeepPartialEntity<CityOrderDraft>);
      return this.find(manager, draftId, [marketId]);
    });
    return successRes(toView(saved), 200, 'Qoralama yangilandi');
  }

  async remove(payload: CityDraftPayload) {
    const marketId = this.orders.writeMarket(payload);
    const draftId = cityId(payload?.id, 'id');
    await this.dataSource.transaction(async (manager) => {
      await this.lockOpen(manager, draftId, marketId);
      await manager.getRepository(CityOrderDraft).delete({ id: draftId });
    });
    return successRes(
      { id: draftId, deleted: true },
      200,
      'Qoralama o‘chirildi',
    );
  }

  /** Qoralama → buyurtma (T-01 → T-02), qoralama shu tranzaksiyada yopiladi. */
  async submit(payload: CityDraftPayload) {
    const marketId = this.orders.writeMarket(payload);
    const draftId = cityId(payload?.id, 'id');
    const draft = await this.find(this.dataSource.manager, draftId, [marketId]);
    if (draft.submitted_order_id)
      this.alreadySubmitted(draft.submitted_order_id);
    const order = {
      ...(draft.payload as CityOrderCreateInput),
      ...(typeof payload?.quote_id === 'string' && payload.quote_id.trim()
        ? { quote_id: payload.quote_id.trim() }
        : {}),
    };
    return this.orders.create(
      {
        market_id: marketId,
        requester: payload?.requester,
        request_id: payload?.request_id,
        order,
      },
      {
        beforeInsert: async (manager) => {
          await this.lockOpen(manager, draftId, marketId);
        },
        afterInsert: async (manager, orderId) => {
          await manager
            .getRepository(CityOrderDraft)
            .update(
              { id: draftId },
              { submitted_order_id: orderId, updated_at: new Date() },
            );
        },
      },
    );
  }

  /* ─── ichki ─── */

  private actorId(payload: CityScopePayload | null | undefined): string {
    const id = payload?.requester?.id;
    if (
      (typeof id === 'string' || typeof id === 'number') &&
      /^\d{1,19}$/.test(String(id))
    ) {
      return String(id);
    }
    return cityBadInput('requester', 'Foydalanuvchi aniqlanmadi');
  }

  private body(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return cityBadInput('payload', 'payload obyekt bo‘lishi kerak');
    }
    if (
      Buffer.byteLength(JSON.stringify(value), 'utf8') >
      CITY_DRAFT_PAYLOAD_MAX_BYTES
    ) {
      cityBadInput('payload', `payload ≤ ${CITY_DRAFT_PAYLOAD_MAX_BYTES} bayt`);
    }
    return value as Record<string, unknown>;
  }

  private alreadySubmitted(orderId: string): never {
    return cityFail(409, 'Qoralama allaqachon yuborilgan', {
      code: CODES.DRAFT_SUBMITTED,
      order_id: String(orderId),
    });
  }

  private async find(
    manager: EntityManager,
    draftId: string,
    marketIds: string[],
  ): Promise<CityOrderDraft> {
    const draft = await manager
      .getRepository(CityOrderDraft)
      .createQueryBuilder('d')
      .where('d.id = :draftId', { draftId })
      .andWhere('d.market_id IN (:...marketIds)', { marketIds })
      .getOne();
    if (!draft) {
      cityFail(404, 'Qoralama topilmadi', { code: CODES.DRAFT_NOT_FOUND });
    }
    return draft;
  }

  private async lockOpen(
    manager: EntityManager,
    draftId: string,
    marketId: string,
  ): Promise<CityOrderDraft> {
    const draft = await manager
      .getRepository(CityOrderDraft)
      .createQueryBuilder('d')
      .setLock('pessimistic_write')
      .where('d.id = :draftId AND d.market_id = :marketId', {
        draftId,
        marketId,
      })
      .getOne();
    if (!draft) {
      cityFail(404, 'Qoralama topilmadi', { code: CODES.DRAFT_NOT_FOUND });
    }
    if (draft.submitted_order_id)
      this.alreadySubmitted(draft.submitted_order_id);
    return draft;
  }
}
