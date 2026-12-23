import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  formatOrderNumber,
  hubDeliveryModeSql,
  Order_status,
  startOfBusinessDay,
} from '@app/common';
import { Order, Order_source } from '../entities/order.entity';

/**
 * INTEGRATSIYALAR SAHIFALARI UCHUN YENGIL O'QISHLAR (dizayn 2026-12-03,
 * «Integratsiyalar qayta dizayni»). Faqat o'qish — holat, custody va pulga
 * TEGILMAYDI. Har metod bitta SQL (N+1 yo'q), sahifa va to'plam chegaralangan.
 *
 * Chaqiruvchilar: integration-service (sayt «Yuborilmagan eski buyurtmalar»,
 * «Olingan buyurtmalar», 2-xil yetkazuvchi navbat tekshiruvi, hamkor /
 * marketplace sanoqlari) va gateway (1-xil yetkazuvchi «Posilkalar» soni).
 */

/** Sayt importi buyurtmasining `operator` i: `external_<slug>`. */
export const EXTERNAL_OPERATOR_PREFIX = 'external_';

/**
 * Saytga «yakuniy» deb yuboriladigan holatlar (`resolveSyncAction` bilan bir
 * xil ma'no):
 *  - sotildi / to'landi / qisman to'landi → `sold` («To'landi» hodisasi
 *    saytga ketmaydi — ega qarori 2026-12-03, lekin to'langan buyurtma
 *    avval SOTILGAN: sayt «sotildi»ni oladi);
 *  - bekor / bekor (jo'natilgan) / marketga qaytarildi / yopildi → `canceled`.
 */
export const SITE_SOLD_STATUSES: readonly Order_status[] = [
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
];
export const SITE_CANCELED_STATUSES: readonly Order_status[] = [
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.RETURNED_TO_MARKET,
  Order_status.CLOSED,
];
export const SITE_TERMINAL_STATUSES: readonly Order_status[] = [
  ...SITE_SOLD_STATUSES,
  ...SITE_CANCELED_STATUSES,
];

/** Buyurtma holati → saytga ketadigan hodisa (`sold` | `canceled`) yoki `null`. */
export function siteSyncActionForStatus(
  status: unknown,
): 'sold' | 'canceled' | null {
  const s = (typeof status === 'string' ? status : '') as Order_status;
  if (SITE_SOLD_STATUSES.includes(s)) return 'sold';
  if (SITE_CANCELED_STATUSES.includes(s)) return 'canceled';
  return null;
}

/**
 * Hamkor posilkasi «yo'lda» — Elchi qo'lida, hali yakunlanmagan: filialga
 * qabul qilingan, yo'lda, kuryerda yoki mijozni kutmoqda.
 */
export const PARTNER_IN_TRANSIT_STATUSES: readonly Order_status[] = [
  Order_status.RECEIVED,
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
];
/** Hamkor ro'yxatdan o'tkazgan, Elchi hali qabul qilmagan (topshirish kutilmoqda). */
export const PARTNER_AWAITING_INTAKE_STATUSES: readonly Order_status[] = [
  Order_status.CREATED,
  Order_status.NEW,
];

/** Kuryer qo'lidagi faol holatlar (`courierHoldSql` bilan bir xil to'plam). */
export const COURIER_HELD_ACTIVE_STATUSES: readonly Order_status[] = [
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
];

const ID_RE = /^\d{1,19}$/;
const EXCLUDE_IDS_MAX = 200_000;
const MARKET_IDS_MAX = 2_000;

const idText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const uniqueIds = (value: unknown, max: number): string[] =>
  Array.from(
    new Set(
      (Array.isArray(value) ? value : [])
        .map(idText)
        .filter((id) => ID_RE.test(id)),
    ),
  ).slice(0, max);

const intIn = (value: unknown, def: number, min: number, max: number) => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : def;
};

const isTrue = (value: unknown) =>
  value === true ||
  (typeof value === 'string' && value.trim().toLowerCase() === 'true');

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  const d =
    value instanceof Date
      ? value
      : typeof value === 'string' || typeof value === 'number'
        ? new Date(value)
        : null;
  if (!d) return null;
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};

/** Sayt slug'i: bo'sh emas, ≤ 200 belgi (`slugify` natijasi). */
function slugOf(value: unknown): string | null {
  const slug = typeof value === 'string' ? value.trim() : '';
  return slug && slug.length <= 200 ? slug : null;
}

export type ExternalUnsyncedRow = {
  order_id: string;
  order_number: string | null;
  external_id: string;
  status: string;
  /** Saytga ketadigan hodisa: `sold` | `canceled`. */
  action: 'sold' | 'canceled';
  updated_at: string | null;
};

@Injectable()
export class IntegrationOrderViewsService {
  constructor(
    @InjectRepository(Order) private readonly orders: Repository<Order>,
  ) {}

  /**
   * SAYT — «YUBORILMAGAN ESKI BUYURTMALAR». Shu saytdan olingan
   * (`operator = external_<slug>`, `source = external`, `external_id` bor),
   * yakuniy holatdagi buyurtmalar — `exclude_ids` (integration-service'da
   * navbat yozuvi BOR buyurtmalar) chiqarib tashlanadi.
   *
   *  - `all: true` — sahifasiz, `max` tagacha (≤ 1000, eng eskisi birinchi):
   *    navbatga qo'yish uchun;
   *  - aks holda — sahifa (`limit` ≤ 100, eng yangisi birinchi).
   */
  async externalUnsynced(input: {
    slug?: unknown;
    exclude_ids?: unknown;
    page?: unknown;
    limit?: unknown;
    all?: unknown;
    max?: unknown;
  }): Promise<{ total: number; items: ExternalUnsyncedRow[] }> {
    const slug = slugOf(input?.slug);
    if (!slug) return { total: 0, items: [] };
    const exclude = uniqueIds(input?.exclude_ids, EXCLUDE_IDS_MAX);
    const all = isTrue(input?.all);
    const limit = all
      ? intIn(input?.max, 1000, 1, 1000)
      : intIn(input?.limit, 20, 1, 100);
    const page = all ? 1 : intIn(input?.page, 1, 1, 100_000);

    const qb = this.orders
      .createQueryBuilder('order')
      .select([
        'order.id',
        'order.external_id',
        'order.status',
        'order.updatedAt',
      ])
      .where('order.isDeleted = false')
      .andWhere('order.source = :source', { source: Order_source.EXTERNAL })
      .andWhere('order.operator = :operator', {
        operator: `${EXTERNAL_OPERATOR_PREFIX}${slug}`,
      })
      .andWhere("COALESCE(TRIM(order.external_id), '') <> ''")
      .andWhere('order.status IN (:...statuses)', {
        statuses: [...SITE_TERMINAL_STATUSES],
      });
    if (exclude.length) {
      qb.andWhere('NOT (order.id = ANY(:exclude::bigint[]))', { exclude });
    }
    if (all) {
      qb.orderBy('order.id', 'ASC');
    } else {
      qb.orderBy('order.updatedAt', 'DESC').addOrderBy('order.id', 'DESC');
    }
    qb.skip((page - 1) * limit).take(limit);

    const [rows, total] = await qb.getManyAndCount();
    return {
      total,
      items: rows.map((row) => ({
        order_id: String(row.id),
        order_number: formatOrderNumber(row.id) ?? null,
        external_id: String(row.external_id ?? '').trim(),
        status: row.status,
        action: siteSyncActionForStatus(row.status) ?? 'canceled',
        updated_at: iso(row.updatedAt),
      })),
    };
  }

  /**
   * SAYT — «OLINGAN BUYURTMALAR» (sayt sahifasidagi jadval, «Hammasi»).
   * `today: true` — bugungi ish kuni (Toshkent, `startOfBusinessDay`;
   * `order.external.import_stats` dagi «bugun» bilan bir xil). Mijoz /
   * hudud — chaqiruvchi `order.summary_by_ids` bilan qo'shadi.
   */
  async externalOrders(input: {
    slug?: unknown;
    page?: unknown;
    limit?: unknown;
    today?: unknown;
  }) {
    const slug = slugOf(input?.slug);
    const page = intIn(input?.page, 1, 1, 100_000);
    const limit = intIn(input?.limit, 20, 1, 100);
    if (!slug) return { total: 0, page, limit, items: [] };
    const qb = this.orders
      .createQueryBuilder('order')
      .select([
        'order.id',
        'order.external_id',
        'order.status',
        'order.total_price',
        'order.createdAt',
      ])
      .where('order.isDeleted = false')
      .andWhere('order.source = :source', { source: Order_source.EXTERNAL })
      .andWhere('order.operator = :operator', {
        operator: `${EXTERNAL_OPERATOR_PREFIX}${slug}`,
      });
    if (isTrue(input?.today)) {
      qb.andWhere('order.createdAt >= :dayStart', {
        dayStart: startOfBusinessDay(new Date()),
      });
    }
    qb.orderBy('order.createdAt', 'DESC')
      .addOrderBy('order.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);
    const [rows, total] = await qb.getManyAndCount();
    return {
      total,
      page,
      limit,
      items: rows.map((row) => ({
        order_id: String(row.id),
        order_number: formatOrderNumber(row.id) ?? null,
        external_id: row.external_id ?? null,
        status: row.status,
        total_price: Number(row.total_price ?? 0),
        created_at: iso(row.createdAt),
      })),
    };
  }

  /**
   * 2-XIL YETKAZUVCHI — NAVBAT TEKSHIRUVI. Shu kuryerga biriktirilgan
   * (`courier_id`), hali «yo'lda» (`on the road` — kompaniya qabul qilmagan)
   * buyurtmalar, `assigned_since` dan keyin biriktirilganlari, eng eskisi
   * birinchi, `limit` (≤ 500) tagacha. Faqat id'lar.
   */
  async courierAssignedOpenIds(input: {
    courier_id?: unknown;
    assigned_since?: unknown;
    limit?: unknown;
  }): Promise<{ ids: string[] }> {
    const courierId = idText(input?.courier_id);
    if (!ID_RE.test(courierId) || courierId === '0') return { ids: [] };
    const limit = intIn(input?.limit, 200, 1, 500);
    const qb = this.orders
      .createQueryBuilder('order')
      .select(['order.id'])
      .where('order.isDeleted = false')
      .andWhere('order.courier_id = :courierId', { courierId })
      .andWhere('order.status = :status', {
        status: Order_status.ON_THE_ROAD,
      });
    const since = iso(input?.assigned_since);
    if (since) {
      qb.andWhere('order.assigned_at >= :since', { since: new Date(since) });
    }
    const rows = await qb
      .orderBy('order.assigned_at', 'ASC', 'NULLS FIRST')
      .addOrderBy('order.id', 'ASC')
      .take(limit)
      .getMany();
    return { ids: rows.map((row) => String(row.id)) };
  }

  /**
   * KURYER QO'LIDAGI POSILKALAR soni va summasi (1-xil yetkazuvchi
   * «Posilkalar» tabi, «Ulardagi N posilka»). Doira — GET /orders
   * `holder_courier_ids` + `holder_type = COURIER` bilan bir xil:
   *  - `active` — yo'lda / kuryerda / mijozni kutmoqda;
   *  - `cancelled_held` — bekor qilingan, hali kuryer qo'lida (qaytarilmagan);
   *  - `active_amount` — faol posilkalar `total_price` yig'indisi (so'm).
   */
  async courierHeldSummary(input: { courier_id?: unknown }) {
    const courierId = idText(input?.courier_id);
    const empty = { active: 0, cancelled_held: 0, total: 0, active_amount: 0 };
    if (!ID_RE.test(courierId) || courierId === '0') return empty;
    const raw = await this.orders
      .createQueryBuilder('order')
      .select('COUNT(*) FILTER (WHERE order.status IN (:...active))', 'active')
      .addSelect(
        'COUNT(*) FILTER (WHERE order.status = :cancelled)',
        'cancelled_held',
      )
      .addSelect(
        'COALESCE(SUM(order.total_price) FILTER (WHERE order.status IN (:...active)), 0)',
        'active_amount',
      )
      .where('order.isDeleted = false')
      // Elchi Tezkor (PR-B): hub yetkazuvchi kuryeri — shahar posilkasi yo'q.
      .andWhere(hubDeliveryModeSql('order'))
      .andWhere("order.holder_type = 'COURIER'")
      .andWhere('order.holder_courier_id = :courierId', { courierId })
      .andWhere('order.status IN (:...held)', {
        held: [...COURIER_HELD_ACTIVE_STATUSES, Order_status.CANCELLED],
      })
      .setParameters({
        active: [...COURIER_HELD_ACTIVE_STATUSES],
        cancelled: Order_status.CANCELLED,
      })
      .getRawOne<Record<string, unknown>>();
    const n = (key: string) => {
      const v = Number(raw?.[key] ?? 0);
      return Number.isFinite(v) ? v : 0;
    };
    return {
      active: n('active'),
      cancelled_held: n('cancelled_held'),
      total: n('active') + n('cancelled_held'),
      active_amount: n('active_amount'),
    };
  }

  /**
   * HAMKOR / MARKETPLACE SANOQLARI — har market (hamkor sotuvchisi) bo'yicha,
   * faqat hamkor API'si orqali kelgan posilkalar (`source = external`):
   *  - `today` — bugungi ish kunida kelgan (yaratilgan, Toshkent);
   *  - `in_transit` — «yo'lda» (`PARTNER_IN_TRANSIT_STATUSES`);
   *  - `awaiting_intake` — hamkor yubordi, Elchi hali qabul qilmagan.
   * Posilkasi yo'q market ro'yxatda bo'lmaydi (chaqiruvchi 0 qo'yadi).
   */
  async marketFlowCounts(input: { market_ids?: unknown }) {
    const marketIds = uniqueIds(input?.market_ids, MARKET_IDS_MAX);
    if (!marketIds.length) return { items: [] };
    const rows = await this.orders
      .createQueryBuilder('order')
      .select('order.market_id', 'market_id')
      .addSelect(
        'COUNT(*) FILTER (WHERE order.createdAt >= :dayStart)',
        'today',
      )
      .addSelect(
        'COUNT(*) FILTER (WHERE order.status IN (:...inTransit))',
        'in_transit',
      )
      .addSelect(
        'COUNT(*) FILTER (WHERE order.status IN (:...awaiting))',
        'awaiting_intake',
      )
      .where('order.isDeleted = false')
      // Elchi Tezkor (PR-B): hamkor hub oqimi sanoqlari (qabul / yo'lda).
      .andWhere(hubDeliveryModeSql('order'))
      .andWhere('order.source = :source', { source: Order_source.EXTERNAL })
      .andWhere('order.market_id IN (:...marketIds)', { marketIds })
      .andWhere('(order.createdAt >= :dayStart OR order.status IN (:...open))')
      .setParameters({
        dayStart: startOfBusinessDay(new Date()),
        inTransit: [...PARTNER_IN_TRANSIT_STATUSES],
        awaiting: [...PARTNER_AWAITING_INTAKE_STATUSES],
        open: [
          ...PARTNER_IN_TRANSIT_STATUSES,
          ...PARTNER_AWAITING_INTAKE_STATUSES,
        ],
      })
      .groupBy('order.market_id')
      .getRawMany<Record<string, unknown>>();
    const n = (value: unknown) => {
      const v = Number(value ?? 0);
      return Number.isFinite(v) ? v : 0;
    };
    return {
      items: rows.map((row) => ({
        market_id: idText(row.market_id),
        today: n(row.today),
        in_transit: n(row.in_transit),
        awaiting_intake: n(row.awaiting_intake),
      })),
    };
  }
}
