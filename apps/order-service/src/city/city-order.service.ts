import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { createHash, randomBytes } from 'node:crypto';
import { TimeoutError } from 'rxjs';
import { DataSource, In, type EntityManager } from 'typeorm';
import {
  CITY_CANCELLABLE_STATUSES,
  CITY_PILOT_PAYMENT_METHODS,
  CITY_QUOTE_TTL_MS,
  CITY_SERVICE_LEVELS,
  CITY_SIZE_CLASSES,
  CITY_STATUS_ERROR_CODES,
  CityStatus,
  OutboxService,
  Order_status,
  TEZKOR_CITY_LOGISTICS_CMD,
  TEZKOR_CITY_ORDER_ERROR_CODES as CODES,
  TEZKOR_CITY_ORDER_EVENTS,
  TEZKOR_IDENTITY_CMD,
  Where_deliver,
  checkCityOrderWindow,
  computeCityCancelFee,
  isCityStatus,
  parseCityCalendarSettings,
  parseCityCutoffSettings,
  readCityCancelPolicy,
  rmqSend,
  withCityCodCommission,
  type CityCancelFeeResult,
  type CityDispatchSnapshot,
  type CityFeeBreakdown,
  type CityPriceSource,
  type CityQuoteRequest,
  type CityQuoteResult,
  type CityServiceLevel,
} from '@app/common';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { successRes } from '../../../../libs/common/helpers/response';
import { quoteTablePath } from '../cancel-return/cancel-return-waiting';
import { CityOrder } from '../entities/city-order.entity';
import { CityOrderChange } from '../entities/city-order-change.entity';
import { CityOrderStatusLog } from '../entities/city-order-status-log.entity';
import { Order, OrderHolderType } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { TezkorSettings } from '../entities/tezkor-settings.entity';
import {
  CITY_ADDRESS_MAX,
  CITY_CANCEL_REASON_MAX,
  CITY_COMMENT_MAX,
  CITY_RECIPIENT_NAME_MAX,
  cityBadInput,
  cityCodCommissionBase,
  cityCoord,
  cityFail,
  cityId,
  cityItemsTotal,
  cityMoney,
  cityPhone,
  cityText,
  computeCityOrderMoney,
  normalizeCityItems,
  normalizeCityOrderCreate,
  type CityOrderCreateData,
  type CityOrderItem,
} from './city-order-input';
import {
  CityOrderTransitionService,
  type CityTransitionActor,
} from './city-order-transition.service';
import { CityPauseGuard } from './city-pause.guard';
import {
  deriveCityQuoteKey,
  signCityQuote,
  verifyCityQuote,
  type CityQuoteSnapshot,
} from './city-quote-token';
import type {
  CityCancelPayload,
  CityChangeDecisionPayload,
  CityCreatePayload,
  CityListPayload,
  CityOrderIdPayload,
  CityQuotePayload,
  CityScopePayload,
  CityUpdatePayload,
} from './city-order.types';

/** logistics narx RPC: Yandex 3 s + DB; gateway 8 s ichida. */
const CITY_QUOTE_RPC_TIMEOUT_MS = 6_000;
const CITY_IDENTITY_RPC_TIMEOUT_MS = 4_000;
/** Takroriy yaratishni (request_id) qidirish oynasi. */
const CITY_REPLAY_WINDOW_HOURS = 48;
const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 100;

/** M-14: tovar olinguncha to'liq tahrir. */
const PRE_PICKUP_STATUSES: readonly CityStatus[] = [
  CityStatus.CREATED,
  CityStatus.SEARCHING,
  CityStatus.ESCALATED,
  CityStatus.ASSIGNED,
  CityStatus.AT_PICKUP,
  CityStatus.PICKUP_FAILED,
];
/** M-14: tovar kuryerda — faqat izoh va COD kamayishi. */
const POST_PICKUP_STATUSES: readonly CityStatus[] = [
  CityStatus.PICKED_UP,
  CityStatus.AT_DROPOFF,
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Do'konga ko'rinadigan `city_order` ustunlari (xesh, PIN, kuryer haqi — YO'Q). */
const CITY_ORDER_PUBLIC_FIELDS = [
  'order_id',
  'market_id',
  'city_status',
  'version',
  'closed_at',
  'created_at',
  'updated_at',
  'service_level',
  'size_class',
  'is_food',
  'is_fragile',
  'keep_upright',
  'can_open',
  'courier_note',
  'market_order_ref',
  'pickup_kind',
  'pickup_point_id',
  'recipient_name',
  'recipient_phone',
  'recipient_phone2',
  'recipient_lang',
  'dropoff_lat',
  'dropoff_lng',
  'dropoff_address',
  'dropoff_landmark',
  'entrance',
  'floor',
  'apartment',
  'intercom',
  'dropoff_district_id',
  'geo_source',
  'payment_method',
  'fee_payer',
  'cod_amount',
  'declared_value',
  'prohibited_confirmed_at',
  'route_distance_m',
  'quoted_fee',
  'fee_breakdown',
  'tariff_version_id',
  'price_source',
  'price_needs_review',
  'on_fail',
  'attempt_no',
  'assigned_courier_id',
  'assigned_at',
  'eta_pickup_at',
  'eta_dropoff_at',
  'delivered_at',
  'fail_reason',
  'failed_at',
  'returned_at',
  'cancelled_reason',
  'cancelled_by_role',
  'cancel_fee',
] as const satisfies readonly (keyof CityOrder)[];

type CityOrderView = Pick<CityOrder, (typeof CITY_ORDER_PUBLIC_FIELDS)[number]>;

function toView(row: CityOrder): CityOrderView {
  const view = {} as Record<string, unknown>;
  for (const key of CITY_ORDER_PUBLIC_FIELDS) view[key] = row[key];
  return view as CityOrderView;
}

interface CityPrice {
  breakdown: CityFeeBreakdown;
  distance_m: number;
  price_source: CityPriceSource;
  price_needs_review: boolean;
  tariff_version_id: string;
  /** BE-03 PR-A: tuman pauzasi (DP-07) uchun; eski quote tokenida — null. */
  pickup_district_id: string | null;
  dropoff_district_id: string | null;
  dropoff_region_id: string | null;
}

interface CitySettingsSnapshot {
  calendar: Record<string, unknown>;
  cutoff: Record<string, unknown>;
}

/** Yaratish ichida (shu tranzaksiyada) qo'shimcha qadam — qoralamani yopish. */
export interface CityCreateHooks {
  beforeInsert?: (manager: EntityManager) => Promise<void>;
  afterInsert?: (manager: EntityManager, orderId: string) => Promise<void>;
}

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon kabineti: narx, yaratish (T-01 → T-02),
 * ro'yxat, tafsilot, tahrir (M-14), bekor qilish (T-10).
 *
 * `orders` qatori (`delivery_mode = 'city'`, `new`, holder MARKET),
 * `order_items`, `city_order`, status jurnali va dispatch outbox hodisasi —
 * BITTA tranzaksiyada. Status faqat `CityOrderTransitionService` orqali.
 * Hub oqimi (yaratish, qabul, skan) bu buyurtmalarni rad etadi (PR-B hub
 * himoyasi).
 */
@Injectable()
export class CityOrderService {
  /** Testlarda almashtiriladi. */
  now: () => Date = () => new Date();

  constructor(
    private readonly dataSource: DataSource,
    private readonly transitions: CityOrderTransitionService,
    private readonly outbox: OutboxService,
    private readonly config: ConfigService,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    // BE-03 PR-A: pauza kalitlari (DP-07). DI'da majburiy; birlik testlari
    // uni bermasa — pauza tekshirilmaydi.
    private readonly pauseGuard?: CityPauseGuard,
  ) {}

  /* ─── narx ────────────────────────────────────────────────────────── */

  async quote(payload: CityQuotePayload) {
    const marketId = this.writeMarket(payload);
    const point = await this.activePickupPoint(
      this.dataSource.manager,
      marketId,
      cityId(payload?.pickup_point_id, 'pickup_point_id'),
    );
    const dropoff = {
      lat: cityCoord(payload?.dropoff?.lat, 'dropoff.lat', 90),
      lng: cityCoord(payload?.dropoff?.lng, 'dropoff.lng', 180),
    };
    const sizeClass = this.oneOf(
      payload?.size_class,
      CITY_SIZE_CLASSES,
      'size_class',
    );
    const serviceLevel = this.oneOf(
      payload?.service_level ?? 'standard',
      CITY_SERVICE_LEVELS,
      'service_level',
    );
    const paymentMethod = this.oneOf(
      payload?.payment_method ?? 'cash',
      CITY_PILOT_PAYMENT_METHODS,
      'payment_method',
    );
    const goods =
      payload?.goods_total === undefined || payload?.goods_total === null
        ? 0
        : cityMoney(payload.goods_total, 'goods_total');
    const price = await this.requote({
      pickup: { lat: Number(point.lat), lng: Number(point.lng) },
      dropoff,
      size_class: sizeClass,
      service_level: serviceLevel,
      cod_commission_base: paymentMethod === 'cash' ? goods : 0,
    });
    const expiresAt = this.now().getTime() + CITY_QUOTE_TTL_MS;
    const snapshot: CityQuoteSnapshot = {
      m: marketId,
      p: String(point.id),
      d: [dropoff.lat, dropoff.lng],
      s: sizeClass,
      l: serviceLevel,
      e: expiresAt,
      distance_m: price.distance_m,
      price_source: price.price_source,
      price_needs_review: price.price_needs_review,
      tariff_version_id: price.tariff_version_id,
      pickup_district_id: price.pickup_district_id,
      dropoff_district_id: price.dropoff_district_id,
      dropoff_region_id: price.dropoff_region_id,
      breakdown: price.breakdown,
    };
    return successRes(
      {
        quote_id: signCityQuote(snapshot, this.quoteKey()),
        expires_at: new Date(expiresAt).toISOString(),
        fee: price.breakdown.total,
        delivery_fee: price.breakdown.delivery_fee,
        cod_commission: price.breakdown.cod_commission,
        distance_m: price.distance_m,
        price_source: price.price_source,
        price_needs_review: price.price_needs_review,
        tariff_version_id: price.tariff_version_id,
        breakdown: price.breakdown,
      },
      200,
      'Elchi Tezkor narxi',
    );
  }

  /* ─── yaratish (T-01 → T-02) ──────────────────────────────────────── */

  async create(payload: CityCreatePayload, hooks: CityCreateHooks = {}) {
    const marketId = this.writeMarket(payload);
    const actor = this.marketActor(payload);
    const data = normalizeCityOrderCreate(payload?.order);
    const requestKey = payload?.request_id
      ? sha256Hex(`tezkor:create:${payload.request_id}`)
      : null;

    if (requestKey) {
      const existing = await this.findByRequestKey(
        this.dataSource.manager,
        marketId,
        requestKey,
      );
      if (existing) return this.replayResponse(existing);
    }

    const now = this.now();
    const point = await this.activePickupPoint(
      this.dataSource.manager,
      marketId,
      data.pickup_point_id,
    );
    const settings = await this.loadSettings();
    // Pauza (DP-07): butun xizmat / tezkor — narxdan oldin; tuman — narxdan
    // keyin (tuman logistics javobida). Fail-open — `CityPauseGuard`.
    await this.pauseGuard?.assertNotPaused({
      service_level: data.service_level,
    });
    // HOOK (BE-03 / M-01, M-22, MO-*): oferta aksepti, `tezkor_status`
    // (`MARKET_TEZKOR_SUSPENDED`), chiqish so'rovi, manfiy balans va
    // «virtual kassa ulanmagan → faqat prepaid» — manba jadvallari hali
    // yo'q; ular qo'shilganda shu yerda tekshiriladi.
    await this.assertRequisites(marketId);
    this.assertWindow(now, settings, data.service_level, point.work_hours);

    const codBase = cityCodCommissionBase(data.payment_method, data.items);
    const price = await this.priceForCreate(
      marketId,
      point,
      data,
      codBase,
      now,
    );
    await this.pauseGuard?.assertNotPaused({
      service_level: data.service_level,
      district_ids: [price.pickup_district_id, price.dropoff_district_id],
    });
    const money = computeCityOrderMoney({
      items: data.items,
      paymentMethod: data.payment_method,
      feePayer: data.fee_payer,
      declaredValue: data.declared_value,
      fee: price.breakdown.total,
    });

    const outcome = await this.dataSource.transaction(async (manager) => {
      if (requestKey) {
        await manager.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`tezkor:create:${marketId}:${requestKey}`],
        );
        const existing = await this.findByRequestKey(
          manager,
          marketId,
          requestKey,
        );
        if (existing) return { orderId: existing, replay: true };
      }
      await hooks.beforeInsert?.(manager);
      await this.lockActivePickupPoint(manager, marketId, data.pickup_point_id);

      const orderRepo = manager.getRepository(Order);
      const order = await orderRepo.save(
        orderRepo.create({
          market_id: marketId,
          // Oluvchi identity mijozi EMAS (telefon `city_order` da) — sentinel.
          customer_id: '0',
          where_deliver: Where_deliver.ADDRESS,
          product_quantity: data.items
            .filter((item) => !item.is_discount_line)
            .reduce((sum, item) => sum + item.quantity, 0),
          total_price: money.cod_amount,
          market_tariff: price.breakdown.total,
          to_be_paid: 0,
          status: Order_status.NEW,
          comment: data.comment,
          address: data.dropoff.address,
          district_id: price.dropoff_district_id,
          region_id: price.dropoff_region_id,
          holder_type: OrderHolderType.MARKET,
          delivery_mode: 'city',
        }),
      );
      const orderId = String(order.id);
      await this.insertItems(manager, orderId, data.items);

      const tokenHash = sha256Hex(randomBytes(32).toString('base64url'));
      await manager.getRepository(CityOrder).insert({
        order_id: orderId,
        market_id: marketId,
        city_status: CityStatus.CREATED,
        version: 1,
        service_level: data.service_level,
        size_class: data.size_class,
        is_food: data.is_food,
        is_fragile: data.is_fragile,
        keep_upright: data.keep_upright,
        can_open: data.can_open,
        courier_note: data.courier_note,
        market_order_ref: data.market_order_ref,
        pickup_kind: 'market_point',
        pickup_point_id: data.pickup_point_id,
        recipient_name: data.recipient.name,
        recipient_phone: data.recipient.phone,
        recipient_phone2: data.recipient.phone2,
        recipient_lang: data.recipient.lang,
        dropoff_lat: data.dropoff.lat,
        dropoff_lng: data.dropoff.lng,
        dropoff_address: data.dropoff.address,
        dropoff_landmark: data.dropoff.landmark,
        entrance: data.dropoff.entrance,
        floor: data.dropoff.floor,
        apartment: data.dropoff.apartment,
        intercom: data.dropoff.intercom,
        dropoff_district_id: price.dropoff_district_id,
        geo_source: data.dropoff.geo_source,
        payment_method: data.payment_method,
        fee_payer: data.fee_payer,
        cod_amount: money.cod_amount,
        declared_value: money.declared_value,
        prohibited_confirmed_at: now,
        route_distance_m: price.distance_m,
        quoted_fee: price.breakdown.total,
        fee_breakdown: price.breakdown as unknown as Record<string, unknown>,
        tariff_version_id: price.tariff_version_id,
        price_source: price.price_source,
        price_needs_review: price.price_needs_review,
        on_fail: data.on_fail,
        // Kuzatish tokeni o'zi (SMS havolasi) — PR-C; hozircha tasodifiy xesh
        // (UNIQUE NOT NULL), token hech kimga berilmaydi.
        tracking_token_hash: tokenHash,
      } as QueryDeepPartialEntity<CityOrder>);

      await this.transitions.logCreated(
        {
          orderId,
          actor,
          requestId: requestKey,
          meta: {
            quote_id_used: Boolean(data.quote_id),
            price_source: price.price_source,
          },
        },
        manager,
      );
      await this.transitions.apply(
        {
          orderId,
          to: CityStatus.SEARCHING,
          expectedVersion: 1,
          transitionId: 'T-02',
          actor: { id: null, role: 'system' },
          requestId: requestKey,
        },
        manager,
      );
      await this.outbox.enqueue(
        'DISPATCH',
        TEZKOR_CITY_ORDER_EVENTS.created,
        // BE-03 PR-B: to'liq surat (`CityDispatchSnapshot`) — dispatch ishni
        // qo'shimcha so'rovsiz ochadi.
        {
          order_id: orderId,
          market_id: marketId,
          city_status: CityStatus.SEARCHING,
          pickup_point_id: data.pickup_point_id,
          service_level: data.service_level,
          size_class: data.size_class,
          pickup_lat: Number(point.lat),
          pickup_lng: Number(point.lng),
          pickup_district_id: price.pickup_district_id,
          dropoff_lat: data.dropoff.lat,
          dropoff_lng: data.dropoff.lng,
          dropoff_district_id: price.dropoff_district_id,
          payment_method: data.payment_method,
          fee_payer: data.fee_payer,
          cod_amount: money.cod_amount,
          declared_value: money.declared_value,
          is_food: data.is_food,
          distance_m: price.distance_m,
          delivery_fee: price.breakdown.delivery_fee,
          created_at: now.toISOString(),
        } satisfies CityDispatchSnapshot,
        { manager },
      );
      await hooks.afterInsert?.(manager, orderId);
      return { orderId, replay: false };
    });

    if (outcome.replay) return this.replayResponse(outcome.orderId);
    return successRes(
      await this.detail(this.dataSource.manager, outcome.orderId),
      201,
      'Elchi Tezkor buyurtmasi yaratildi',
    );
  }

  /* ─── ro'yxat va tafsilot ─────────────────────────────────────────── */

  async list(payload: CityListPayload) {
    const marketIds = this.readMarkets(payload);
    const page = Math.max(1, Math.floor(Number(payload?.page)) || 1);
    const limit = Math.min(
      LIST_LIMIT_MAX,
      Math.max(1, Math.floor(Number(payload?.limit)) || LIST_LIMIT_DEFAULT),
    );
    const qb = this.dataSource
      .getRepository(CityOrder)
      .createQueryBuilder('co')
      .where('co.market_id IN (:...marketIds)', { marketIds });

    const statuses = this.statusFilter(payload?.status);
    if (statuses.length) {
      qb.andWhere('co.city_status IN (:...statuses)', { statuses });
    }
    const from = this.dayStart(payload?.from, 'from');
    if (from) qb.andWhere('co.created_at >= :from', { from });
    const to = this.dayStart(payload?.to, 'to');
    if (to) {
      qb.andWhere('co.created_at < :to', {
        to: new Date(to.getTime() + 24 * 60 * 60 * 1000),
      });
    }
    const search =
      typeof payload?.search === 'string' ? payload.search.trim() : '';
    if (search) {
      if (search.length > 64) cityBadInput('search');
      const digits = search.replace(/\D/g, '');
      const like = `%${search.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
      const conditions = [
        'co.market_order_ref ILIKE :like',
        'co.recipient_name ILIKE :like',
      ];
      const params: Record<string, unknown> = { like };
      if (/^\d{1,19}$/.test(search)) {
        conditions.push('co.order_id = :searchId');
        params.searchId = search;
      }
      if (digits.length >= 4) {
        conditions.push(
          "regexp_replace(co.recipient_phone, '\\D', '', 'g') LIKE :phone",
        );
        params.phone = `%${digits}%`;
      }
      qb.andWhere(`(${conditions.join(' OR ')})`, params);
    }
    const [rows, total] = await qb
      .orderBy('co.created_at', 'DESC')
      .addOrderBy('co.order_id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return successRes(
      { items: rows.map(toView), total, page, limit },
      200,
      'Elchi Tezkor buyurtmalari',
    );
  }

  async get(payload: CityOrderIdPayload) {
    const marketIds = this.readMarkets(payload);
    const orderId = cityId(payload?.id, 'id');
    await this.scopedRow(this.dataSource.manager, orderId, marketIds);
    return successRes(
      await this.detail(this.dataSource.manager, orderId),
      200,
      'Elchi Tezkor buyurtmasi',
    );
  }

  /* ─── tahrir (M-14) ───────────────────────────────────────────────── */

  async update(payload: CityUpdatePayload) {
    const marketId = this.writeMarket(payload);
    const orderId = cityId(payload?.id, 'id');
    const actor = this.marketActor(payload);
    const reason = cityText(payload?.reason, 'reason', CITY_COMMENT_MAX);
    const expectedVersion = this.optionalVersion(payload?.expected_version);

    const recipientPatch = this.recipientPatch(payload?.recipient);
    const dropoffPatch = payload?.dropoff
      ? this.dropoffPatch(payload.dropoff)
      : null;
    const hasNote = payload?.courier_note !== undefined;
    const courierNote = hasNote
      ? cityText(payload.courier_note, 'courier_note', 500)
      : null;
    const hasComment = payload?.comment !== undefined;
    const comment = hasComment
      ? cityText(payload.comment, 'comment', CITY_COMMENT_MAX)
      : null;
    const hasItems = payload?.items !== undefined;
    if (
      !recipientPatch &&
      !dropoffPatch &&
      !hasNote &&
      !hasComment &&
      !hasItems
    ) {
      cityBadInput('body', "O'zgartirish uchun maydon berilmagan");
    }

    // Manzil o'zgarsa narx qayta hisoblanadi (tranzaksiyadan oldin — tashqi RPC).
    const before = await this.scopedRow(this.dataSource.manager, orderId, [
      marketId,
    ]);
    const items = hasItems
      ? normalizeCityItems(payload.items, before.payment_method)
      : null;
    let requoted: CityPrice | null = null;
    if (dropoffPatch && this.isPrePickup(before.city_status)) {
      const point = await this.pickupPointRow(
        this.dataSource.manager,
        marketId,
        String(before.pickup_point_id),
      );
      const codBase =
        before.payment_method === 'cash'
          ? items
            ? cityItemsTotal(items)
            : Number(before.fee_breakdown?.cod_commission_base ?? 0)
          : 0;
      requoted = await this.requote({
        pickup: { lat: Number(point.lat), lng: Number(point.lng) },
        dropoff: {
          lat: dropoffPatch.dropoff_lat,
          lng: dropoffPatch.dropoff_lng,
        },
        size_class: before.size_class,
        service_level: before.service_level,
        cod_commission_base: codBase,
      });
    }

    const result = await this.dataSource.transaction(async (manager) => {
      const row = await this.lockRow(manager, orderId, marketId);
      if (expectedVersion !== null && row.version !== expectedVersion) {
        this.versionConflict(row);
      }
      const prePickup = this.isPrePickup(row.city_status);
      const postPickup = POST_PICKUP_STATUSES.includes(row.city_status);
      if (!prePickup && !postPickup) this.notEditable(row);
      if (postPickup && (recipientPatch || dropoffPatch)) {
        this.notEditable(row, recipientPatch ? 'recipient' : 'dropoff');
      }

      const changes: Array<{
        kind: CityOrderChange['kind'];
        old: Record<string, unknown>;
        new: Record<string, unknown>;
        price_delta: number | null;
      }> = [];
      const cityPatch: Partial<CityOrder> = {};
      const orderPatch: Partial<Order> = {};

      if (recipientPatch) {
        const { name, ...phones } = recipientPatch;
        if (name !== undefined && name !== row.recipient_name) {
          changes.push({
            kind: 'name',
            old: { recipient_name: row.recipient_name },
            new: { recipient_name: name },
            price_delta: null,
          });
          cityPatch.recipient_name = name;
        }
        const phoneChanged =
          (phones.recipient_phone !== undefined &&
            phones.recipient_phone !== row.recipient_phone) ||
          (phones.recipient_phone2 !== undefined &&
            phones.recipient_phone2 !== row.recipient_phone2);
        if (phoneChanged) {
          changes.push({
            kind: 'phone',
            old: {
              recipient_phone: row.recipient_phone,
              recipient_phone2: row.recipient_phone2,
            },
            new: {
              recipient_phone: phones.recipient_phone ?? row.recipient_phone,
              recipient_phone2:
                phones.recipient_phone2 === undefined
                  ? row.recipient_phone2
                  : phones.recipient_phone2,
            },
            price_delta: null,
          });
          if (phones.recipient_phone !== undefined) {
            cityPatch.recipient_phone = phones.recipient_phone;
          }
          if (phones.recipient_phone2 !== undefined) {
            cityPatch.recipient_phone2 = phones.recipient_phone2;
          }
        }
        if (
          recipientPatch.recipient_lang !== undefined &&
          recipientPatch.recipient_lang !== row.recipient_lang
        ) {
          cityPatch.recipient_lang = recipientPatch.recipient_lang;
        }
      }

      if (hasNote && courierNote !== row.courier_note) {
        changes.push({
          kind: 'note',
          old: { courier_note: row.courier_note },
          new: { courier_note: courierNote },
          price_delta: null,
        });
        cityPatch.courier_note = courierNote;
      }
      if (hasComment) orderPatch.comment = comment;

      // Tovar qatorlari → COD (va COD komissiyasi).
      let breakdown = row.fee_breakdown as unknown as CityFeeBreakdown;
      let codAmount = Number(row.cod_amount);
      if (items) {
        breakdown = withCityCodCommission(
          breakdown,
          cityCodCommissionBase(row.payment_method, items),
        );
        const money = computeCityOrderMoney({
          items,
          paymentMethod: row.payment_method,
          feePayer: row.fee_payer,
          declaredValue:
            row.payment_method === 'prepaid'
              ? Number(row.declared_value)
              : null,
          fee: breakdown.total,
        });
        if (postPickup && money.cod_amount > codAmount) {
          cityFail(400, 'Tovar olingach COD faqat kamayadi', {
            code: CODES.COD_INCREASE_NOT_ALLOWED,
          });
        }
        const delta = round2(breakdown.total - Number(row.quoted_fee));
        changes.push({
          kind:
            postPickup && money.cod_amount < codAmount
              ? 'cod_decrease'
              : 'items',
          old: { cod_amount: codAmount, quoted_fee: Number(row.quoted_fee) },
          new: {
            cod_amount: money.cod_amount,
            quoted_fee: breakdown.total,
            items_count: items.length,
          },
          price_delta: delta || null,
        });
        if (postPickup && money.cod_amount < codAmount) {
          // E-15: kuryer yangi summani «Ko'rdim» bosmaguncha topshirish yopiq.
          cityPatch.cod_ack_at = null;
        }
        codAmount = money.cod_amount;
        cityPatch.cod_amount = money.cod_amount;
        cityPatch.declared_value = money.declared_value;
        cityPatch.quoted_fee = breakdown.total;
        cityPatch.fee_breakdown = breakdown as unknown as Record<
          string,
          unknown
        >;
        orderPatch.total_price = money.cod_amount;
        orderPatch.market_tariff = breakdown.total;
        orderPatch.product_quantity = items
          .filter((item) => !item.is_discount_line)
          .reduce((sum, item) => sum + item.quantity, 0);
        await manager.getRepository(OrderItem).delete({ order_id: orderId });
        await this.insertItems(manager, orderId, items);
      }

      let pending: CityOrderChange | null = null;
      if (dropoffPatch) {
        if (!requoted || !prePickup) this.notEditable(row, 'dropoff');
        const oldDropoff = this.dropoffOf(row);
        // Narx yangi COD komissiyasi bilan (tovar qatorlari ham o'zgargan bo'lsa).
        const newBreakdown = withCityCodCommission(
          requoted.breakdown,
          Number(breakdown.cod_commission_base ?? 0),
        );
        const delta = round2(newBreakdown.total - breakdown.total);
        if (delta === 0) {
          Object.assign(
            cityPatch,
            dropoffPatch,
            this.pricePatch(requoted, newBreakdown),
          );
          orderPatch.address = dropoffPatch.dropoff_address;
          orderPatch.district_id = requoted.dropoff_district_id;
          orderPatch.region_id = requoted.dropoff_region_id;
          changes.push({
            kind: 'address',
            old: oldDropoff,
            new: { ...dropoffPatch },
            price_delta: null,
          });
        } else {
          // Narx o'zgaradi — do'kon tasdig'i (`pending_market`); eski kutilayotgan
          // manzil tahriri eskiradi.
          await manager
            .createQueryBuilder()
            .update(CityOrderChange)
            .set({ status: 'expired', decided_at: this.now() })
            .where(
              'order_id = :orderId AND kind = :kind AND status = :status',
              {
                orderId,
                kind: 'address',
                status: 'pending_market',
              },
            )
            .execute();
          pending = await manager.getRepository(CityOrderChange).save(
            manager.getRepository(CityOrderChange).create({
              order_id: orderId,
              kind: 'address',
              old: { ...oldDropoff, quoted_fee: breakdown.total },
              new: {
                ...dropoffPatch,
                price: {
                  ...this.pricePatch(requoted, newBreakdown),
                  dropoff_region_id: requoted.dropoff_region_id,
                },
              },
              price_delta: delta,
              reason,
              actor_id: actor.id,
              actor_role: actor.role,
              status: 'pending_market',
            }),
          );
        }
      }

      if (Object.keys(cityPatch).length) {
        await manager.getRepository(CityOrder).update({ order_id: orderId }, {
          ...cityPatch,
          updated_at: this.now(),
        } as QueryDeepPartialEntity<CityOrder>);
      }
      if (Object.keys(orderPatch).length) {
        await manager
          .getRepository(Order)
          .update({ id: orderId }, orderPatch as QueryDeepPartialEntity<Order>);
      }
      if (changes.length) {
        const repo = manager.getRepository(CityOrderChange);
        await repo.save(
          changes.map((change) =>
            repo.create({
              order_id: orderId,
              kind: change.kind,
              old: change.old,
              new: change.new,
              price_delta: change.price_delta,
              reason,
              actor_id: actor.id,
              actor_role: actor.role,
              status: 'applied',
              decided_at: this.now(),
            }),
          ),
        );
      }
      return { pending, codAmount };
    });

    const detail = await this.detail(this.dataSource.manager, orderId);
    return successRes(
      {
        ...detail,
        pending_change: result.pending ? this.changeView(result.pending) : null,
      },
      200,
      result.pending
        ? "Narx o'zgaradi — tasdiqlang"
        : 'Elchi Tezkor buyurtmasi yangilandi',
    );
  }

  /** Narx o'zgargan manzil tahririni do'kon tasdiqlaydi. */
  async confirmChange(payload: CityChangeDecisionPayload) {
    const marketId = this.writeMarket(payload);
    const orderId = cityId(payload?.id, 'id');
    const changeId = cityId(payload?.change_id, 'change_id');
    const outcome = await this.dataSource.transaction(async (manager) => {
      const row = await this.lockRow(manager, orderId, marketId);
      const change = await this.lockPendingChange(manager, orderId, changeId);
      if (
        this.now().getTime() - new Date(change.created_at).getTime() >
        CITY_QUOTE_TTL_MS
      ) {
        await manager
          .getRepository(CityOrderChange)
          .update(
            { id: change.id },
            { status: 'expired', decided_at: this.now() },
          );
        return { expired: true } as const;
      }
      if (!this.isPrePickup(row.city_status)) this.notEditable(row, 'dropoff');
      const next = change.new ?? {};
      const price = (next.price ?? {}) as Record<string, unknown>;
      const dropoff = {
        dropoff_lat: Number(next.dropoff_lat),
        dropoff_lng: Number(next.dropoff_lng),
        dropoff_address: String(next.dropoff_address),
        dropoff_landmark: (next.dropoff_landmark as string | null) ?? null,
        entrance: (next.entrance as string | null) ?? null,
        floor: (next.floor as string | null) ?? null,
        apartment: (next.apartment as string | null) ?? null,
        intercom: (next.intercom as string | null) ?? null,
        geo_source: next.geo_source as CityOrder['geo_source'],
      };
      const breakdown = price.fee_breakdown as CityFeeBreakdown;
      // Tovar summasi tahrirdan keyin o'zgargan bo'lsa — komissiya joriy asosda.
      const current = row.fee_breakdown as unknown as CityFeeBreakdown;
      const finalBreakdown = withCityCodCommission(
        breakdown,
        Number(current.cod_commission_base ?? 0),
      );
      const recipientFee = row.fee_payer === 'recipient';
      const goods = recipientFee
        ? round2(Number(row.cod_amount) - Number(row.quoted_fee))
        : Number(row.cod_amount);
      const codAmount = recipientFee
        ? row.payment_method === 'cash'
          ? round2(goods + finalBreakdown.total)
          : finalBreakdown.total
        : Number(row.cod_amount);
      await manager.getRepository(CityOrder).update({ order_id: orderId }, {
        ...dropoff,
        dropoff_district_id:
          (price.dropoff_district_id as string | null) ?? null,
        route_distance_m: Number(price.route_distance_m),
        price_source: price.price_source as CityPriceSource,
        price_needs_review: Boolean(price.price_needs_review),
        tariff_version_id: (price.tariff_version_id as string | null) ?? null,
        quoted_fee: finalBreakdown.total,
        fee_breakdown: finalBreakdown as unknown as Record<string, unknown>,
        cod_amount: codAmount,
        updated_at: this.now(),
      } as QueryDeepPartialEntity<CityOrder>);
      await manager.getRepository(Order).update(
        { id: orderId },
        {
          address: dropoff.dropoff_address,
          district_id: (price.dropoff_district_id as string | null) ?? null,
          region_id: (price.dropoff_region_id as string | null) ?? null,
          market_tariff: finalBreakdown.total,
          total_price: codAmount,
        },
      );
      await manager
        .getRepository(CityOrderChange)
        .update(
          { id: change.id },
          { status: 'applied', decided_at: this.now() },
        );
      return { expired: false } as const;
    });
    if (outcome.expired) {
      cityFail(409, 'Narx taklifi eskirdi — manzilni qayta kiriting', {
        code: CODES.QUOTE_EXPIRED,
        reason: 'expired',
      });
    }
    return successRes(
      await this.detail(this.dataSource.manager, orderId),
      200,
      'Manzil va narx yangilandi',
    );
  }

  async rejectChange(payload: CityChangeDecisionPayload) {
    const marketId = this.writeMarket(payload);
    const orderId = cityId(payload?.id, 'id');
    const changeId = cityId(payload?.change_id, 'change_id');
    await this.dataSource.transaction(async (manager) => {
      await this.lockRow(manager, orderId, marketId);
      const change = await this.lockPendingChange(manager, orderId, changeId);
      await manager
        .getRepository(CityOrderChange)
        .update(
          { id: change.id },
          { status: 'rejected', decided_at: this.now() },
        );
    });
    return successRes(
      await this.detail(this.dataSource.manager, orderId),
      200,
      'Tahrir bekor qilindi',
    );
  }

  /* ─── bekor qilish (T-10) ─────────────────────────────────────────── */

  async cancelPreview(payload: CityOrderIdPayload) {
    const marketIds = this.readMarkets(payload);
    const orderId = cityId(payload?.id, 'id');
    const row = await this.scopedRow(
      this.dataSource.manager,
      orderId,
      marketIds,
    );
    const fee = this.cancelFee(row);
    return successRes(
      {
        order_id: orderId,
        city_status: row.city_status,
        version: row.version,
        cancellable: fee !== null,
        cancel_fee: fee?.fee ?? null,
        rule: fee?.rule ?? null,
        grace_until: fee?.grace_until ?? null,
      },
      200,
      'Bekor qilish shartlari',
    );
  }

  async cancel(payload: CityCancelPayload) {
    const marketId = this.writeMarket(payload);
    const orderId = cityId(payload?.id, 'id');
    const actor = this.marketActor(payload);
    const reasonCode = cityText(payload?.reason_code, 'reason_code', 64);
    const comment = cityText(
      payload?.comment,
      'comment',
      CITY_CANCEL_REASON_MAX,
    );
    const expectedVersion = this.optionalVersion(payload?.expected_version);
    const requestKey = payload?.request_id
      ? sha256Hex(`tezkor:cancel:${payload.request_id}`)
      : null;

    const result = await this.dataSource.transaction(async (manager) => {
      const row = await this.lockRow(manager, orderId, marketId);
      const fee = this.cancelFee(row);
      const transition = await this.transitions.apply(
        {
          orderId,
          to: CityStatus.CANCELLED,
          transitionId: 'T-10',
          expectedVersion: expectedVersion ?? row.version,
          actor,
          reasonCode,
          comment,
          requestId: requestKey,
          meta: fee ? { cancel_fee: fee.fee, rule: fee.rule } : {},
        },
        manager,
      );
      // `order_status_effect = cancel_pre_delivery`: orders.status NEW → CANCELLED
      // (hub `cancelPreDeliveryOrder` ning pul/status qismi; qidiruv indeksi va
      // hub bildirishnomalari Tezkor uchun yo'q).
      const orderTable = quoteTablePath(
        manager.connection.getMetadata(Order).tablePath,
      );
      const updated: unknown = await manager.query(
        `UPDATE ${orderTable}
            SET status = $1, to_be_paid = 0, "updatedAt" = now()
          WHERE id = $2 AND status = $3 AND delivery_mode = 'city'
          RETURNING id`,
        [Order_status.CANCELLED, orderId, Order_status.NEW],
      );
      const rows =
        Array.isArray(updated) && Array.isArray(updated[0])
          ? (updated[0] as unknown[])
          : (updated as unknown[]);
      if (!Array.isArray(rows) || rows.length === 0) {
        cityFail(409, 'Buyurtma holati bekor qilishga mos emas', {
          code: CITY_STATUS_ERROR_CODES.TRANSITION_NOT_ALLOWED,
        });
      }
      await manager.getRepository(CityOrder).update(
        { order_id: orderId },
        {
          cancel_fee: fee?.fee ?? 0,
          cancelled_reason:
            [reasonCode, comment].filter(Boolean).join(': ') || null,
          cancelled_by_role: actor.role,
        },
      );
      await this.outbox.enqueue(
        'DISPATCH',
        TEZKOR_CITY_ORDER_EVENTS.cancelled,
        {
          order_id: orderId,
          market_id: marketId,
          from_status: transition.from_status,
          cancel_fee: fee?.fee ?? 0,
        },
        { manager },
      );
      return { fee, transition };
    });

    return successRes(
      {
        ...(await this.detail(this.dataSource.manager, orderId)),
        cancel_fee: result.fee?.fee ?? 0,
        rule: result.fee?.rule ?? null,
      },
      200,
      'Elchi Tezkor buyurtmasi bekor qilindi',
    );
  }

  /* ─── ichki: doira, qatorlar ──────────────────────────────────────── */

  writeMarket(payload: CityScopePayload | null | undefined): string {
    return cityId(payload?.market_id, 'market_id');
  }

  readMarkets(payload: CityScopePayload | null | undefined): string[] {
    const raw = payload?.market_ids;
    if (Array.isArray(raw) && raw.length) {
      return [...new Set(raw.map((id) => cityId(id, 'market_ids')))];
    }
    return [this.writeMarket(payload)];
  }

  private marketActor(
    payload: CityScopePayload | null | undefined,
  ): CityTransitionActor {
    const id = payload?.requester?.id;
    return {
      id:
        (typeof id === 'string' || typeof id === 'number') &&
        /^\d{1,19}$/.test(String(id))
          ? String(id)
          : null,
      role: 'market',
    };
  }

  private oneOf<T extends string>(
    value: unknown,
    list: readonly T[],
    field: string,
  ): T {
    if (
      typeof value !== 'string' ||
      !(list as readonly string[]).includes(value)
    ) {
      return cityBadInput(field);
    }
    return value as T;
  }

  private optionalVersion(value: unknown): number | null {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 1) cityBadInput('expected_version');
    return num;
  }

  private isPrePickup(status: CityStatus): boolean {
    return PRE_PICKUP_STATUSES.includes(status);
  }

  private notEditable(row: CityOrder, field?: string): never {
    return cityFail(409, "Bu holatda buyurtmani tahrirlab bo'lmaydi", {
      code: CODES.NOT_EDITABLE,
      city_status: row.city_status,
      ...(field ? { field } : {}),
    });
  }

  private versionConflict(row: CityOrder): never {
    return cityFail(409, 'Buyurtma boshqa amal bilan o‘zgardi — yangilang', {
      code: CODES.VERSION_CONFLICT,
      current_version: row.version,
      city_status: row.city_status,
    });
  }

  private cancelFee(row: CityOrder): CityCancelFeeResult | null {
    if (!CITY_CANCELLABLE_STATUSES.includes(row.city_status)) return null;
    const policy = readCityCancelPolicy(row.fee_breakdown) ?? {
      late_cancel_fee: 0,
      cancel_grace_minutes: 0,
      call_fee: 0,
    };
    return computeCityCancelFee(policy, {
      status: row.city_status,
      assignedAt: row.assigned_at ? new Date(row.assigned_at) : null,
      now: this.now(),
    });
  }

  private statusFilter(value: unknown): CityStatus[] {
    if (value === undefined || value === null || value === '') return [];
    if (typeof value !== 'string' && !Array.isArray(value)) {
      cityBadInput('status');
    }
    const list = (
      Array.isArray(value) ? (value as unknown[]) : value.split(',')
    )
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
    for (const item of list) {
      if (!isCityStatus(item)) cityBadInput('status');
    }
    return list as CityStatus[];
  }

  /** `YYYY-MM-DD` → Toshkent kuni boshi (UTC). */
  private dayStart(value: unknown, field: string): Date | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !DATE_RE.test(value)) {
      return cityBadInput(field, `${field}: YYYY-MM-DD`);
    }
    const utc = Date.parse(`${value}T00:00:00Z`);
    if (Number.isNaN(utc)) return cityBadInput(field);
    return new Date(utc - TASHKENT_OFFSET_MS);
  }

  private recipientPatch(raw: CityUpdatePayload['recipient']): {
    name?: string;
    recipient_phone?: string;
    recipient_phone2?: string | null;
    recipient_lang?: CityOrder['recipient_lang'];
  } | null {
    if (!raw) return null;
    const patch: {
      name?: string;
      recipient_phone?: string;
      recipient_phone2?: string | null;
      recipient_lang?: CityOrder['recipient_lang'];
    } = {};
    if (raw.name !== undefined) {
      patch.name = cityText(
        raw.name,
        'recipient.name',
        CITY_RECIPIENT_NAME_MAX,
        true,
      );
    }
    if (raw.phone !== undefined) {
      patch.recipient_phone = cityPhone(raw.phone, 'recipient.phone');
    }
    if (raw.phone2 !== undefined) {
      patch.recipient_phone2 =
        raw.phone2 === null || raw.phone2 === ''
          ? null
          : cityPhone(raw.phone2, 'recipient.phone2');
    }
    if (raw.lang !== undefined) {
      patch.recipient_lang = this.oneOf(
        raw.lang,
        ['uz', 'ru'] as const,
        'recipient.lang',
      );
    }
    return Object.keys(patch).length ? patch : null;
  }

  private dropoffPatch(raw: NonNullable<CityUpdatePayload['dropoff']>) {
    const data = normalizeCityOrderCreate({
      pickup_point_id: '1',
      size_class: 'S',
      payment_method: 'prepaid',
      fee_payer: 'market',
      prohibited_confirmed: true,
      recipient: { name: 'x', phone: '+998900000000' },
      dropoff: raw,
      items: [{ name: 'x', quantity: 1, unit_price: 0 }],
    }).dropoff;
    if (data.address.length > CITY_ADDRESS_MAX) cityBadInput('dropoff.address');
    return {
      dropoff_lat: data.lat,
      dropoff_lng: data.lng,
      dropoff_address: data.address,
      dropoff_landmark: data.landmark,
      entrance: data.entrance,
      floor: data.floor,
      apartment: data.apartment,
      intercom: data.intercom,
      geo_source: data.geo_source,
    };
  }

  private dropoffOf(row: CityOrder): Record<string, unknown> {
    return {
      dropoff_lat: row.dropoff_lat,
      dropoff_lng: row.dropoff_lng,
      dropoff_address: row.dropoff_address,
      dropoff_landmark: row.dropoff_landmark,
      entrance: row.entrance,
      floor: row.floor,
      apartment: row.apartment,
      intercom: row.intercom,
      geo_source: row.geo_source,
    };
  }

  private pricePatch(price: CityPrice, breakdown: CityFeeBreakdown) {
    return {
      dropoff_district_id: price.dropoff_district_id,
      route_distance_m: price.distance_m,
      price_source: price.price_source,
      price_needs_review: price.price_needs_review,
      tariff_version_id: price.tariff_version_id,
      quoted_fee: breakdown.total,
      fee_breakdown: breakdown as unknown as Record<string, unknown>,
    };
  }

  private changeView(change: CityOrderChange) {
    const next = change.new ?? {};
    const price = (next.price ?? {}) as Record<string, unknown>;
    return {
      id: String(change.id),
      kind: change.kind,
      status: change.status,
      price_delta: change.price_delta,
      new_fee: price.quoted_fee ?? null,
      created_at: change.created_at,
      expires_at: new Date(
        new Date(change.created_at).getTime() + CITY_QUOTE_TTL_MS,
      ).toISOString(),
    };
  }

  private async scopedRow(
    manager: EntityManager,
    orderId: string,
    marketIds: string[],
  ): Promise<CityOrder> {
    const row = await manager
      .getRepository(CityOrder)
      .findOne({ where: { order_id: orderId, market_id: In(marketIds) } });
    if (!row) {
      cityFail(404, 'Tezkor buyurtma topilmadi', { code: CODES.NOT_FOUND });
    }
    return row;
  }

  private async lockRow(
    manager: EntityManager,
    orderId: string,
    marketId: string,
  ): Promise<CityOrder> {
    const row = await manager
      .getRepository(CityOrder)
      .createQueryBuilder('co')
      .setLock('pessimistic_write')
      .where('co.order_id = :orderId AND co.market_id = :marketId', {
        orderId,
        marketId,
      })
      .getOne();
    if (!row) {
      cityFail(404, 'Tezkor buyurtma topilmadi', { code: CODES.NOT_FOUND });
    }
    return row;
  }

  private async lockPendingChange(
    manager: EntityManager,
    orderId: string,
    changeId: string,
  ): Promise<CityOrderChange> {
    const change = await manager
      .getRepository(CityOrderChange)
      .createQueryBuilder('ch')
      .setLock('pessimistic_write')
      .where('ch.id = :changeId AND ch.order_id = :orderId', {
        changeId,
        orderId,
      })
      .getOne();
    if (!change) {
      cityFail(404, "Tahrir so'rovi topilmadi", { code: CODES.NOT_FOUND });
    }
    if (change.status !== 'pending_market') {
      cityFail(409, "Tahrir so'rovi kutilmayapti", {
        code: CODES.CHANGE_NOT_PENDING,
        status: change.status,
      });
    }
    return change;
  }

  private async pickupPointRow(
    manager: EntityManager,
    marketId: string,
    pointId: string,
  ): Promise<PickupPoint> {
    const point = await manager.getRepository(PickupPoint).findOne({
      where: { id: pointId, market_id: marketId },
    });
    if (!point || point.deleted_at) {
      cityFail(404, 'Olish nuqtasi topilmadi', {
        code: CODES.PICKUP_POINT_NOT_FOUND,
      });
    }
    return point;
  }

  async activePickupPoint(
    manager: EntityManager,
    marketId: string,
    pointId: string,
  ): Promise<PickupPoint> {
    const point = await this.pickupPointRow(manager, marketId, pointId);
    if (!point.is_active) {
      cityFail(409, "Olish nuqtasi o'chirib qo'yilgan", {
        code: CODES.PICKUP_POINT_INACTIVE,
      });
    }
    return point;
  }

  /** Tranzaksiyada: nuqta shu vaqtda o'chirilmasin (`FOR SHARE`). */
  private async lockActivePickupPoint(
    manager: EntityManager,
    marketId: string,
    pointId: string,
  ): Promise<void> {
    const table = quoteTablePath(
      manager.connection.getMetadata(PickupPoint).tablePath,
    );
    const rows: Array<{ is_active: boolean }> = await manager.query(
      `SELECT is_active FROM ${table}
        WHERE id = $1 AND market_id = $2 AND deleted_at IS NULL
        FOR SHARE`,
      [pointId, marketId],
    );
    if (!rows.length) {
      cityFail(404, 'Olish nuqtasi topilmadi', {
        code: CODES.PICKUP_POINT_NOT_FOUND,
      });
    }
    if (!rows[0].is_active) {
      cityFail(409, "Olish nuqtasi o'chirib qo'yilgan", {
        code: CODES.PICKUP_POINT_INACTIVE,
      });
    }
  }

  private async insertItems(
    manager: EntityManager,
    orderId: string,
    items: readonly CityOrderItem[],
  ): Promise<void> {
    const repo = manager.getRepository(OrderItem);
    await repo.save(
      items.map((item) =>
        repo.create({
          order_id: orderId,
          product_id: item.product_id,
          product_name: item.product_name,
          quantity: item.quantity,
          unit_price: item.unit_price,
          line_total: item.line_total,
          mxik_code: item.mxik_code,
          unit_code: item.unit_code,
          vat_rate: item.vat_rate,
          marking_code: item.marking_code,
          is_discount_line: item.is_discount_line,
        }),
      ),
    );
  }

  /** T-01 jurnalidagi `request_id` (xesh) bo'yicha — oxirgi 48 soat. */
  private async findByRequestKey(
    manager: EntityManager,
    marketId: string,
    requestKey: string,
  ): Promise<string | null> {
    const cityTable = quoteTablePath(
      manager.connection.getMetadata(CityOrder).tablePath,
    );
    const logTable = quoteTablePath(
      manager.connection.getMetadata(CityOrderStatusLog).tablePath,
    );
    const rows: Array<{ order_id: string }> = await manager.query(
      `SELECT l.order_id::text AS order_id
         FROM ${cityTable} c
         JOIN ${logTable} l ON l.order_id = c.order_id
        WHERE c.market_id = $1
          AND c.created_at > now() - ($3::int * interval '1 hour')
          AND l.transition_id = 'T-01'
          AND l.request_id = $2
        LIMIT 1`,
      [marketId, requestKey, CITY_REPLAY_WINDOW_HOURS],
    );
    return rows[0]?.order_id ?? null;
  }

  private async replayResponse(orderId: string) {
    return successRes(
      {
        ...(await this.detail(this.dataSource.manager, orderId)),
        idempotent_replay: true,
      },
      200,
      'Elchi Tezkor buyurtmasi (takroriy so‘rov)',
    );
  }

  /** Tafsilot: `city_order` (ochiq ustunlar), buyurtma, tovarlar, jurnal, tahrirlar. */
  async detail(manager: EntityManager, orderId: string) {
    const row = await manager
      .getRepository(CityOrder)
      .findOne({ where: { order_id: orderId } });
    if (!row) {
      cityFail(404, 'Tezkor buyurtma topilmadi', { code: CODES.NOT_FOUND });
    }
    const [order, items, log, changes] = await Promise.all([
      manager.getRepository(Order).findOne({
        where: { id: orderId },
        select: {
          id: true,
          status: true,
          total_price: true,
          market_tariff: true,
          to_be_paid: true,
          comment: true,
          createdAt: true,
        },
      }),
      manager.getRepository(OrderItem).find({
        where: { order_id: orderId },
        order: { id: 'ASC' },
      }),
      manager.getRepository(CityOrderStatusLog).find({
        where: { order_id: orderId },
        order: { version: 'ASC' },
      }),
      manager.getRepository(CityOrderChange).find({
        where: { order_id: orderId },
        order: { created_at: 'DESC' },
        take: 50,
      }),
    ]);
    return {
      ...toView(row),
      order: order
        ? {
            id: String(order.id),
            status: order.status,
            total_price: order.total_price,
            market_tariff: order.market_tariff,
            to_be_paid: order.to_be_paid,
            comment: order.comment ?? null,
            created_at: order.createdAt,
          }
        : null,
      items: items.map((item) => ({
        id: String(item.id),
        product_id: item.product_id,
        name: item.product_name,
        quantity: item.quantity,
        unit_price: item.unit_price ?? null,
        line_total: item.line_total ?? null,
        mxik_code: item.mxik_code ?? null,
        unit_code: item.unit_code ?? null,
        vat_rate: item.vat_rate ?? null,
        marking_code: item.marking_code ?? null,
        is_discount_line: item.is_discount_line ?? false,
      })),
      status_log: log.map((entry) => ({
        transition_id: entry.transition_id,
        from_status: entry.from_status,
        to_status: entry.to_status,
        version: entry.version,
        actor_role: entry.actor_role,
        reason_code: entry.reason_code,
        comment: entry.comment,
        created_at: entry.created_at,
      })),
      changes: changes.map((change) => ({
        id: String(change.id),
        kind: change.kind,
        status: change.status,
        price_delta: change.price_delta,
        reason: change.reason,
        actor_role: change.actor_role,
        created_at: change.created_at,
        decided_at: change.decided_at,
      })),
    };
  }

  /* ─── ichki: narx, sozlamalar, rekvizit ───────────────────────────── */

  private quoteKey(): Buffer {
    const secret =
      this.config.get<string>('ACCESS_TOKEN_KEY') ||
      this.config.get<string>('POSTGRES_URI') ||
      '';
    if (!secret) {
      cityFail(503, 'Narx imzosi sozlanmagan');
    }
    return deriveCityQuoteKey(secret);
  }

  private async requote(request: CityQuoteRequest): Promise<CityPrice> {
    let result: CityQuoteResult;
    try {
      result = await rmqSend<CityQuoteResult>(
        this.logisticsClient,
        { cmd: TEZKOR_CITY_LOGISTICS_CMD.quote },
        request,
        {
          timeoutMs: CITY_QUOTE_RPC_TIMEOUT_MS,
          retries: 0,
          attachRequestId: false,
        },
      );
    } catch (error) {
      this.rethrowRemote(
        error,
        "Narx xizmati javob bermadi — qayta urinib ko'ring",
      );
    }
    return {
      breakdown: result.breakdown,
      distance_m: result.distance_m,
      price_source: result.price_source,
      price_needs_review: result.price_needs_review,
      tariff_version_id: result.tariff_version_id,
      pickup_district_id: result.pickup_district_id ?? null,
      dropoff_district_id: result.dropoff_district_id,
      dropoff_region_id: result.dropoff_region_id,
    };
  }

  private async priceForCreate(
    marketId: string,
    point: PickupPoint,
    data: CityOrderCreateData,
    codBase: number,
    now: Date,
  ): Promise<CityPrice> {
    if (data.quote_id) {
      const verified = verifyCityQuote(data.quote_id, this.quoteKey(), {
        marketId,
        pickupPointId: String(point.id),
        dropoff: data.dropoff,
        sizeClass: data.size_class,
        serviceLevel: data.service_level,
        now: now.getTime(),
      });
      if (!verified.ok) {
        cityFail(
          409,
          "Narx eskirgan yoki boshqa ma'lumotga tegishli — narxni qayta so'rang",
          {
            code: CODES.QUOTE_EXPIRED,
            reason: verified.reason,
          },
        );
      }
      const snapshot = verified.snapshot;
      return {
        breakdown: withCityCodCommission(snapshot.breakdown, codBase),
        distance_m: snapshot.distance_m,
        price_source: snapshot.price_source,
        price_needs_review: snapshot.price_needs_review,
        tariff_version_id: snapshot.tariff_version_id,
        pickup_district_id: snapshot.pickup_district_id ?? null,
        dropoff_district_id: snapshot.dropoff_district_id,
        dropoff_region_id: snapshot.dropoff_region_id,
      };
    }
    return this.requote({
      pickup: { lat: Number(point.lat), lng: Number(point.lng) },
      dropoff: { lat: data.dropoff.lat, lng: data.dropoff.lng },
      size_class: data.size_class,
      service_level: data.service_level,
      cod_commission_base: codBase,
    });
  }

  private rethrowRemote(error: unknown, timeoutMessage: string): never {
    if (error instanceof RpcException) throw error;
    if (error instanceof TimeoutError) cityFail(503, timeoutMessage);
    const remote = error as { statusCode?: unknown } | null;
    if (
      remote &&
      typeof remote === 'object' &&
      typeof remote.statusCode === 'number'
    ) {
      throw new RpcException(remote);
    }
    throw error;
  }

  async loadSettings(): Promise<CitySettingsSnapshot> {
    const rows = await this.dataSource.getRepository(TezkorSettings).find({
      where: { is_active: true, group: In(['calendar', 'cutoff']) },
    });
    const byGroup = new Map(rows.map((row) => [row.group, row.payload ?? {}]));
    return {
      calendar: byGroup.get('calendar') ?? {},
      cutoff: byGroup.get('cutoff') ?? {},
    };
  }

  private assertWindow(
    now: Date,
    settings: CitySettingsSnapshot,
    level: CityServiceLevel,
    workHours: Record<string, unknown> | null,
  ): void {
    const check = checkCityOrderWindow({
      now,
      calendar: parseCityCalendarSettings(settings.calendar),
      cutoff: parseCityCutoffSettings(settings.cutoff),
      serviceLevel: level,
      pointHours: workHours ?? {},
    });
    if (!check.ok) {
      cityFail(
        409,
        check.code === 'PICKUP_POINT_CLOSED'
          ? 'Olish nuqtasi bu vaqtda ishlamaydi — qoralama sifatida saqlang'
          : 'Elchi Tezkor ish vaqtidan tashqarida — qoralama sifatida saqlang',
        { code: check.code, reason: check.reason, draft_allowed: true },
      );
    }
  }

  /** T-01: huquqiy shakl (`yatt` | `legal`) va STIR (9 raqam). */
  private async assertRequisites(marketId: string): Promise<void> {
    let requisites: { legal_form?: unknown; inn?: unknown } | null = null;
    try {
      requisites = await rmqSend<{ legal_form?: unknown; inn?: unknown }>(
        this.identityClient,
        { cmd: TEZKOR_IDENTITY_CMD.marketRequisites },
        { market_id: marketId },
        {
          timeoutMs: CITY_IDENTITY_RPC_TIMEOUT_MS,
          retries: 1,
          attachRequestId: false,
        },
      );
    } catch (error) {
      this.rethrowRemote(
        error,
        "Do'kon ma'lumotlari olinmadi — qayta urinib ko'ring",
      );
    }
    const legalForm = requisites?.legal_form;
    if (legalForm !== 'yatt' && legalForm !== 'legal') {
      cityFail(409, "Do'kon rekvizitlari (huquqiy shakl) to'ldirilmagan", {
        code: CODES.MARKET_REQUISITES_PENDING,
        field: 'legal_form',
      });
    }
    if (
      typeof requisites?.inn !== 'string' ||
      !/^\d{9}$/.test(requisites.inn)
    ) {
      cityFail(409, "Do'kon rekvizitlari (STIR) to'ldirilmagan", {
        code: CODES.MARKET_REQUISITES_PENDING,
        field: 'inn',
      });
    }
  }
}
