import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import {
  buildTrackingAuditView,
  normalizeTrackingAudience,
  pairTrackingWithAudit,
  type TrackingAuditLog,
} from './domain/tracking-audit';
import {
  Brackets,
  DataSource,
  In,
  QueryFailedError,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { lastValueFrom, timeout } from 'rxjs';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderHolderType, Order_source } from './entities/order.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { OrderSettlement } from './entities/order-settlement.entity';
import { BranchTransferBatch } from './entities/branch-transfer-batch.entity';
import { BranchTransferBatchItem } from './entities/branch-transfer-batch-item.entity';
import { BranchTransferBatchHistory } from './entities/branch-transfer-batch-history.entity';
import type { OrderExtraCostApproval } from './entities/order-extra-cost-approval.entity';
import {
  computeExtraCostAutoApproveAt,
  pendingExtraCostApprovalView,
  type PendingExtraCostApprovalView,
} from './lifecycle/extra-cost-page';
import {
  legacyExtraCostItems,
  withExtraCostItemNames,
} from './lifecycle/extra-cost-deferred';
import { extraCostRequesterReason } from './notification/extra-cost-notifications';
import {
  ActivityLogService,
  ActivityLogQuery,
  BranchTransferBatchStatus,
  EXTRA_COST_REJECT_REASON_LABELS,
  type ExtraCostRejectReason,
  courierPostOrdersQuery,
  dispatchNoteBranchId,
  FULFILLMENT_SOURCES,
  formatOrderNumber,
  formatOrderRef,
  ORDER_NUMBER_OFFSET,
  WAREHOUSE_KINDS,
  Order_status,
  buildOrderStatusFilterSql,
  isOrderListStatusFilterValue,
  resolveOrderDisplayStatus,
  ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE,
  OutboxService,
  Roles,
  Where_deliver,
  rmqSend,
  RMQ_SERVICE_TIMEOUT,
  businessDayKeySql,
  businessDayRange,
  printRegionName,
  type PrintDistrictRow,
  startOfBusinessDay,
  parseUzPhoneSearchPartial,
  uzPhoneDigitsLikeSql,
  USER_SUMMARY_BY_IDS_PATTERN,
} from '@app/common';
import {
  findViewerDeparture,
  viewerDepartureMessage,
  type DepartureViewer,
  type ViewerDeparture,
} from './custody/viewer-departure';
import { errorRes, successRes } from '../../../libs/common/helpers/response';
import {
  INTAKE_PROGRESS_EXCLUDED_ACTIONS,
  INTAKE_RECEIVED_BRANCH_SQL,
  INTAKE_RECEIVED_DEFAULT_LIMIT,
  INTAKE_RECEIVED_MAX_LIMIT,
  mergeIntakeProgress,
  resolveIntakeDayRange,
  toIntakeAmount,
  type IntakeDayRange,
  type IntakeProgressRawRow,
  type IntakeProgressResult,
  type IntakeReceivedOrder,
  type IntakeReceivedRawRow,
  type IntakeReceivedResult,
} from './intake/intake-progress';
import {
  computeSaleMarketPaidMax,
  resolveCourierShare as resolveCourierShareShare,
  type SaleEngineQuote,
} from './domain/order-money';
import {
  countExternalBatches,
  ExternalBatchCount,
  ExternalBatchScope,
  toScannedBatch,
  uniqueBatchTokens,
} from './lookup/external-batch-counts';
import { OrderLookupService } from './lookup/order-lookup.service';
import { intakeVisibleSql } from './intake/intake-hidden';
import {
  applyCourierHoldFilter,
  isCourierHeldFilter,
  type CourierHoldFilter,
} from './courier-hold/courier-hold';
import {
  applyOrderOverdueFilter,
  ORDER_OVERDUE_SINCE_ALIAS,
  orderOverdueSinceSql,
} from './order-overdue/order-overdue';
import type { OrderOverdueHolder, OrderOverdueHours } from '@app/common';
import {
  cashHandoverHandedSql,
  normalizeCashHandoverFilter,
  type CashHandoverFilter,
} from './settlement/cash-handover-filter';
import { HandoverStatusService } from './settlement/handover-status.service';
import {
  buildSaleQuotePayload,
  fetchSaleDeliveryQuote,
  isSalePricingEngineActive,
  readSalePricingConfig,
  toSaleEngineQuote,
} from './pricing/sale-pricing';

/**
 * KmWO9gTA — ro'yxat javobida sotuvdan oldingi chegara uchun dvigatelga
 * ko'pi bilan shuncha RPC (sahifadagi WAITING, snapshotsiz qatorlar).
 */
const SALE_PAID_MAX_ENGINE_ROWS = 10;
import {
  ORDER_SCAN_LIGHT_SELECT,
  toOrderScanLightView,
} from './lookup/order-scan-light.view';
import { OrderCustodyService } from './custody/order-custody.service';
import {
  OrderWarehouseService,
  warehouseRefOf,
  type WarehouseRef,
} from './warehouse/order-warehouse.service';
import {
  buildCancelReturnView,
  cancelReturnBranchId,
  cancelReturnCourierId,
  cancelReturnHandoverAtSql,
  cancelReturnStageSql,
  CANCEL_RETURN_STAGES,
  parseCancelReturnStages,
  resolveCancelReturnStage,
  type CancelReturnContext,
  type CancelReturnStage,
} from './cancel-return/cancel-return';
import {
  HANDOVER_BATCH_DEFAULT_LIMIT,
  HANDOVER_BATCH_SESSION_TOLERANCE_SQL,
  parseHandoverBatchId,
  toHandoverBatchView,
  type HandoverBatchRawRow,
  type HandoverBatchView,
} from './cancel-return/handover-batches';
import { MarketCancelledHandoverSession } from './entities/market-cancelled-handover-session.entity';

/** Qidiruvda identity-service'dan olinadigan mijozlar chegarasi. */
/** Skaner yengil qidiruvidagi har nom so'rovi muddati (qayta yuborishsiz) — skan auditi 2026-11-28. */
const SCAN_LIGHT_RPC_TIMEOUT_MS = 1_500;

const CUSTOMER_SEARCH_LIMIT = 1000;
/** Faoliyat jurnali qidiruvi: bitta so'rovda eng ko'p buyurtma (eng yangilari). */
export const ACTIVITY_REF_ORDER_LIMIT = 200;

/**
 * Buyurtma tarixidagi «faqat jurnal» hodisalari (tracking'da yo'q) uchun
 * matn — jurnal qatorida `description` bo'lmasa.
 */
const AUDIT_ONLY_ACTION_TEXT: Record<string, string> = {
  updated: 'Buyurtma tahrirlandi',
  'order.rollback': 'Buyurtma qaytarildi',
  'order.operator_assigned': 'Operator biriktirildi',
  'order.extra_cost_approved': "Qo'shimcha xarajat tasdiqlandi",
  'order.extra_cost_auto_approved': "Qo'shimcha xarajat avtomatik tasdiqlandi",
  'order.initiate_return': "Qaytarish so'raldi",
  unassign: 'Biriktirish bekor qilindi',
};
const MAX_FETCH_ALL = 5000;

/** Sayt importi buyurtmasining `operator` i: `external_<slug>` (`receiveExternalOrders`). */
const EXTERNAL_OPERATOR_PREFIX = 'external_';

/**
 * Qidiruv matni buyurtma raqamimi (Elchida buyurtma raqami = `id`)? Faqat
 * raqamlar; bigint chegarasidan uzuni — yo'q (so'rov bazada yiqilmasin).
 */
export const parseOrderNumberSearch = (search: string): string | null =>
  /^\d{1,18}$/.test(search) ? search : null;

/** Mijozga ko'rinadigan raqam: «EL-» + (id + 100000) — `libs/common` dagi yagona manba. */
export { ORDER_NUMBER_OFFSET };
const EL_ORDER_NUMBER_SEARCH = /^[#№]?\s*EL[-\s]?(\d{1,18})$/iu;

/**
 * «EL-…» qidiruvi (ega qarori 2026-10-25, FoCaUF10): «EL-100081», «#EL-100081», «№EL-100081», «el 100081» —
 * FAQAT buyurtma id = N − 100000, mijoz ismi/telefoni bo'yicha qidirilmaydi.
 *  - `undefined` — matn «EL-» raqami emas (odatdagi qidiruv);
 *  - `null` — «EL-» raqami, lekin id chiqmaydi (EL-100000, EL-12) — hech narsa topilmaydi.
 */
export const parseElOrderNumberSearch = (
  search: string,
): string | null | undefined => {
  const match = EL_ORDER_NUMBER_SEARCH.exec(search.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  const id = value - ORDER_NUMBER_OFFSET;
  return Number.isSafeInteger(value) && id > 0 ? String(id) : null;
};

/** Ko'rinadigan raqam shakli (6–8 xona, 0 bilan boshlanmaydi) — telefon (9+ xona) bilan adashmasin. */
const VISIBLE_ORDER_NUMBER_DIGITS = /^[1-9]\d{5,7}$/;

/**
 * «EL-» siz sof raqam — buyurtma id'si sifatida o'qilishi: ichki id (N) va, raqam ko'rinadigan raqam shaklida bo'lsa,
 * N − 100000 (foydalanuvchi «EL-» ni yozmasdan raqamni o'zini terdi). Ikkalasi OR — qaysi biri bo'lsa ham topiladi.
 */
export const orderIdCandidatesFromSearch = (search: string): string[] => {
  const raw = parseOrderNumberSearch(search.trim());
  if (!raw) return [];
  const visible = Number(raw) - ORDER_NUMBER_OFFSET;
  return VISIBLE_ORDER_NUMBER_DIGITS.test(raw) && visible > 0
    ? [raw, String(visible)]
    : [raw];
};

/**
 * GET /orders SARALASHI. Ilgari ro'yxat doim `createdAt DESC` edi va frontend
 * faqat ochilgan sahifa ichida saralardi — 2-sahifadagi eng qimmat buyurtma
 * 1-sahifaga chiqmasdi.
 *
 * SQL'ga foydalanuvchi matni TUSHMAYDI: kalit faqat shu oq ro'yxatdan olinadi.
 */
export const ORDER_LIST_SORT_FIELDS = [
  'created_at',
  'total_price',
  'status',
] as const;
export type OrderListSortField = (typeof ORDER_LIST_SORT_FIELDS)[number];
export type OrderListSort = {
  field: OrderListSortField;
  dir: 'ASC' | 'DESC';
};

/**
 * Holat bo'yicha saralash — alifbo emas, hayot tsikli tartibi (frontenddagi
 * `ORDER_STATUS_RANK` bilan bir xil). Ro'yxatda yo'q holatlar oxirida.
 */
const ORDER_STATUS_SORT_ORDER: Order_status[] = [
  Order_status.CREATED,
  Order_status.NEW,
  Order_status.RECEIVED,
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
  Order_status.CLOSED,
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
];
const ORDER_STATUS_SORT_SQL = `CASE order.status ${ORDER_STATUS_SORT_ORDER.map(
  (status, rank) => `WHEN '${status}' THEN ${rank}`,
).join(' ')} ELSE ${ORDER_STATUS_SORT_ORDER.length} END`;
const ORDER_STATUS_SORT_ALIAS = 'order_status_rank';
/** Qidiruvda raqami aynan mos buyurtma birinchi (ega 2026-12-19) — `applyOrderListSort`. */
const ORDER_SEARCH_RANK_ALIAS = 'order_search_rank';

/**
 * `sort_by`/`sort_dir` ni tekshiradi. Parametr berilmasa — `null` (avvalgidek
 * createdAt DESC). Oq ro'yxatda yo'q qiymat — 400.
 */
export const parseOrderListSort = (
  sort_by?: string,
  sort_dir?: string,
): OrderListSort | null => {
  if (!sort_by && !sort_dir) return null;
  if (!ORDER_LIST_SORT_FIELDS.includes(sort_by as OrderListSortField)) {
    throw new RpcException({
      statusCode: 400,
      message: `sort_by faqat ${ORDER_LIST_SORT_FIELDS.join(', ')} bo'lishi mumkin`,
    });
  }
  if (sort_dir && sort_dir !== 'asc' && sort_dir !== 'desc') {
    throw new RpcException({
      statusCode: 400,
      message: "sort_dir faqat asc yoki desc bo'lishi mumkin",
    });
  }
  return {
    field: sort_by as OrderListSortField,
    dir: sort_dir === 'asc' ? 'ASC' : 'DESC',
  };
};

/** `findSummariesByIds` — bitta jadval sahifasidan ortiq emas. */
const ORDER_SUMMARY_MAX_IDS = 100;
/**
 * `findByIdsEnriched` — bitta RPC'da (transfer-batch tafsiloti); chaqiruvchi
 * kattaroq ro'yxatni shu o'lchamdagi bo'laklarga bo'ladi.
 */
export const ORDER_ENRICHED_MAX_IDS = 200;
/** Tashqi posilkalar ro'yxati sahifa chegarasi (PEc4BjVX). */
const EXTERNAL_LIST_MAX_LIMIT = 200;

/**
 * oNAE3LW9 — `order.geo.reassign_district` kirishi (order/identity/branch dagi
 * `*.reassign_district` bilan bir xil shakl).
 */
export interface GeoReassignInput {
  from_district_id?: string;
  to_district_id?: string;
  /** Ko'chgan qatorlarning `region_id` si shunga o'rnatiladi; bo'sh — tegilmaydi. */
  to_region_id?: string | null;
  /**
   * ID rejimi: faqat shu qatorlar (va faqat hali `from_district_id` da
   * turganlari) ko'chadi — birlashtirish KOMPENSATSIYASI (B → A) uchun.
   */
  ids?: Array<string | number> | null;
  /** Kompensatsiya: `region_id` ni qator bo'yicha AYNAN tiklash. */
  restore_regions?: Array<{
    region_id: string | number | null;
    ids: Array<string | number>;
  }> | null;
  /**
   * Muddat (epoch ms): logistics shu paytgacha javob kutadi. Undan keyin
   * ko'chirish BAJARILMAYDI (boshida va COMMIT'dan oldin tekshiriladi) —
   * logistics timeout bilan voz kechib kompensatsiya qilgandan keyin "kech"
   * ko'chish bo'lmasin.
   */
  deadline_at?: number | null;
}

/** oNAE3LW9 — bigint ID (musbat butun son, ko'pi bilan 19 xona). */
const GEO_ID_PATTERN = /^\d{1,19}$/;

/**
 * oNAE3LW9 (prod 2-tur) — O'CHIRILMAGAN buyurtma: o'chirishning ikkala yo'li
 * ham hisobga olinadi — `deleteOrder` faqat `is_deleted` ni qo'yadi, qisman
 * sotuvni qaytarish esa `deleted_at` ni ham (`order-lifecycle`).
 */
const GEO_LIVE_ORDER = 'o.is_deleted = false AND o.deleted_at IS NULL';

/** oNAE3LW9 — `COUNT(*) FILTER` natijasi (pg bigint — matn bo'lib keladi). */
type GeoCountRow = {
  live: string | number | null;
  deleted: string | number | null;
};

const geoBadRequest = (message: string) =>
  new RpcException(errorRes(message, 400));

/** oNAE3LW9 — `deadline_at` o'tgan bo'lsa ko'chirish bajarilmaydi (409). */
function assertGeoDeadline(deadlineAt: number | null): void {
  if (deadlineAt !== null && Date.now() > deadlineAt) {
    throw new RpcException(
      errorRes(
        "Ko'chirish muddati o'tdi (logistics javobni kutmay qo'ydi) — bajarilmadi",
        409,
      ),
    );
  }
}

/** oNAE3LW9 — `reassignDistrict` kirishini tekshiradi va normallashtiradi. */
function parseGeoReassignInput(input: GeoReassignInput) {
  const from = String(input?.from_district_id ?? '').trim();
  const to = String(input?.to_district_id ?? '').trim();
  if (!GEO_ID_PATTERN.test(from) || !GEO_ID_PATTERN.test(to) || from === to) {
    throw geoBadRequest(
      "from_district_id va to_district_id majburiy va har xil bo'lishi kerak",
    );
  }
  const toRegionId = String(input?.to_region_id ?? '').trim() || null;
  const isId = (value: unknown) =>
    (typeof value === 'string' || typeof value === 'number') &&
    GEO_ID_PATTERN.test(String(value).trim());
  let ids: string[] | null = null;
  if (input?.ids !== undefined && input?.ids !== null) {
    if (!Array.isArray(input.ids) || !input.ids.every(isId)) {
      throw geoBadRequest("ids — musbat butun sonlar ro'yxati bo'lishi kerak");
    }
    ids = [...new Set(input.ids.map((value) => String(value).trim()))];
  }
  const restoreRegions: Array<{ region_id: string | null; ids: string[] }> = [];
  if (input?.restore_regions !== undefined && input?.restore_regions !== null) {
    if (!Array.isArray(input.restore_regions)) {
      throw geoBadRequest("restore_regions ro'yxat bo'lishi kerak");
    }
    for (const group of input.restore_regions) {
      const regionId = String(group?.region_id ?? '').trim() || null;
      if (
        (regionId !== null && !isId(regionId)) ||
        !Array.isArray(group?.ids) ||
        !group.ids.every(isId)
      ) {
        throw geoBadRequest("restore_regions elementi noto'g'ri");
      }
      restoreRegions.push({
        region_id: regionId,
        ids: group.ids.map((value) => String(value).trim()),
      });
    }
  }
  const deadline = Number(input?.deadline_at);
  const deadlineAt =
    Number.isFinite(deadline) && deadline > 0 ? deadline : null;
  return { from, to, toRegionId, ids, restoreRegions, deadlineAt };
}

/**
 * oNAE3LW9 — ko'chirish javobi: ko'chgan ID'lar, ularning ESKI `region_id`
 * guruhlari (kompensatsiya aynan tiklashi uchun) va ID rejimida topilmagan
 * (A da yo'q) ID'lar.
 */
/**
 * (vsmpTweI) Raw `live` ustuni (`boolean`; drayverga qarab `'t'`/`'true'`) —
 * qator o'chirilmaganmi.
 */
function geoRowLive(value: unknown): boolean {
  return value === true || value === 't' || value === 'true';
}

function geoReassignResult(
  req: { from: string; to: string; ids: string[] | null },
  rows: Array<{ id: string; region_id: string | null; live?: unknown }>,
) {
  const ids = rows.map((row) => String(row.id));
  const groups = new Map<string, { region_id: string | null; ids: string[] }>();
  for (const row of rows) {
    const regionId = row.region_id == null ? null : String(row.region_id);
    const key = regionId ?? '';
    const group = groups.get(key) ?? { region_id: regionId, ids: [] };
    group.ids.push(String(row.id));
    groups.set(key, group);
  }
  const movedSet = new Set(ids);
  return {
    from_district_id: req.from,
    to_district_id: req.to,
    moved: ids.length,
    // (vsmpTweI) ko'chganlardan TIRIK (o'chirilmagan) lari — logistics
    // birlashtirish natijasidagi «Ko'chirildi» (`moved_live`) shundan.
    moved_live: rows.filter((row) => geoRowLive(row.live)).length,
    ids,
    previous_regions: [...groups.values()],
    missing_ids: (req.ids ?? []).filter((id) => !movedSet.has(id)),
  };
}

/** GET /orders (`findAll`) so'rovi — filtrlar + sahifalash/saralash. */
export type OrderListQuery = {
  market_id?: string;
  /**
   * Bitta operator — bir nechta market (3b, ega D5): market operatorining
   * BARCHA faol marketlari — gateway faqat `market_id` filtri berilmaganda
   * va operatorda 2+ faol market bo'lganda yuboradi. `market_id` ustun;
   * bo'sh ro'yxat — hech narsa (fail-closed).
   */
  market_ids?: string[];
  customer_id?: string;
  customer_ids?: string[];
  /** Qidiruvdagi buyurtma raqami — mijoz qidiruvi bilan OR qilinadi. */
  search_order_id?: string;
  /** Bir nechta id nomzodi (FoCaUF10: ichki id va ko'rinadigan raqamdan hosil qilingan id) — OR. */
  search_order_ids?: string[];
  /**
   * Telefonga o'xshash qidiruv raqamlari (4+ raqam, `parseUzPhoneSearchPartial`) — buyurtmaning O'Z
   * qo'shimcha raqami (`orders.extra_number`, chekda shu chiqadi) bo'yicha ham OR (ega 2026-12-19).
   */
  search_extra_digits?: string;
  post_id?: string;
  post_ids?: string[];
  exclude_statuses?: Order_status[];
  /** 6qypMFeT: `status`/`exclude_statuses` ga qo'shimcha (OR) — skan bilan olingan. */
  scan_taken_courier_id?: string;
  canceled_post_id?: string;
  canceled_post_unassigned?: boolean;
  holder_type?: OrderHolderType;
  qr_code_token?: string;
  status?: Order_status | Order_status[] | string | string[];
  /**
   * M0EPcJVf (BG3) — bekor bosqichlari (OR). `market` bosqichiga
   * `handover_start_day`/`handover_end_day` (Toshkent kuni, topshirish vaqti
   * bo'yicha) qo'llanadi; boshqa bosqichlar — hozirgi holat, sanasiz.
   */
  cancel_stages?: CancelReturnStage[];
  handover_start_day?: string;
  handover_end_day?: string;
  where_deliver?: Where_deliver;
  return_requested?: boolean;
  start_day?: string;
  end_day?: string;
  courier?: string;
  courier_ids?: string[];
  holder_courier_ids?: string[];
  courier_scope?: 'any';
  courier_post_history?: boolean;
  courier_cancelled_tab?: boolean;
  include_courier_history?: boolean | string;
  region_id?: string;
  /**
   * 4BftLLnc — LOGIST doirasi: faqat shu viloyatlar (gateway logistning
   * `regions.logist_id = me` to'plamini beradi). Bo'sh massiv — HECH NARSA
   * (fail-closed), `undefined` — filtr yo'q.
   */
  region_ids?: string[];
  district_id?: string;
  branch_id?: string;
  source?: Order_source | 'internal' | 'external' | 'branch';
  exclude_sources?: Array<Order_source | 'internal' | 'external' | 'branch'>;
  /**
   * ICHKI: HQ «Qabul va yaratish» — filialda yaratilgan (source = branch) YANGI
   * buyurtmalar chiqariladi, HQ filialining o'zinikidan tashqari (HQ
   * ro'yxatchisi/menejeri yaratgani — HQ buyurtmasi). `findAll` HQ id'ni
   * `branch_source_hq_branch_id` ga qo'yadi.
   */
  exclude_branch_source_except_hq?: boolean;
  /** ICHKI: yuqoridagi uchun HQ filial id'si (faqat `findAll` qo'yadi). */
  branch_source_hq_branch_id?: string | null;
  /** 6kHnNH9j: `HQ` | `WAREHOUSE` (gateway tekshiradi). */
  fulfillment_source?: string;
  /**
   * VkKDSNNn: aniq ombor — `order.warehouse_id` (catalog `warehouses.id`,
   * bigint). Noto'g'ri qiymat — 400 (bazaga yetmaydi).
   */
  warehouse_id?: string;
  /**
   * VkKDSNNn: ombor turi — `HQ` (Markaziy ombordan: WAREHOUSE + `home_branch_id`
   * = HQ) | `REGIONAL` (viloyat omboridan: WAREHOUSE + `home_branch_id` ≠ HQ
   * yoki NULL). Yangi ustun yo'q (I2). Noto'g'ri qiymat — 400.
   */
  warehouse_kind?: string;
  /**
   * VkKDSNNn — ICHKI: HQ filial id'si. Faqat `findAll`/`statusCounts`
   * qo'yadi (`warehouse_kind` berilganda lookup'dan; chaqiruvchi qiymati
   * ustidan yoziladi). `warehouse_kind` bor-u, bu `null` — 503 (fail-closed).
   */
  warehouse_hq_branch_id?: string | null;
  /**
   * VkKDSNNn — ICHKI: Markaziy ombor buyurtmalarini (WAREHOUSE + `home_branch_id`
   * = HQ) chiqarib tashlash — marketga topshirishga tayyor bekorlar ro'yxati
   * (`findCancelledOrdersByMarket`): ular marketga topshirilmaydi (409),
   * Markaziy omborga qaytadi. HQ id noma'lum — BARCHA ombor buyurtmalari
   * chiqariladi (topshirish ham 503 beradi).
   */
  exclude_hq_warehouse?: boolean;
  unbatched_only?: boolean;
  /**
   * «Tezkor amal» (2026-11-21): `branch_id` doirasi faqat JISMONIY joylashuv —
   * `branch_id` (hozir qayerda) yoki `holder_branch_id`. `home_branch_id`
   * (yaratilgan filial) qo'shilmaydi: boshqa filialda turgan buyurtmani
   * menejer sota/bekor qila olmaydi (`resolveActorCourierId` — 400), ro'yxatda
   * esa chiqib qolardi.
   */
  branch_physical_only?: boolean | string;
  /**
   * onXzDc5n — kuryerdagi buyurtmalar: `any` (hammasi), `near_48` (36–48
   * soat), `over_48` (48–72), `over_72` (≥ 72). Soat — `last_handover_at`
   * (kuryer qo'liga o'tgan payt). Berilsa va `sort_by` yo'q bo'lsa — eng
   * eskisi birinchi. E01: `none` — ochiq, lekin kuryer qo'lida emas
   * («Qaytgan» chipi; saralash oddiy). Gateway qiymat va rolni tekshiradi.
   */
  courier_hold?: CourierHoldFilter;
  /**
   * «Limitdan oshganlar» (ega 2026-12-23): bizning qo'limizdagi (kuryer,
   * filial, HQ) ochiq buyurtma hozirgi joyida shu soatdan ko'p turgan
   * (`order-overdue/order-overdue.ts`). Berilsa va `sort_by` yo'q bo'lsa —
   * eng uzoq turgani birinchi. Gateway qiymat va rolni tekshiradi.
   */
  overdue_hours?: OrderOverdueHours;
  /** `overdue_hours` bilan: qayerda turgani (bo'sh — hammasi). */
  overdue_holders?: OrderOverdueHolder[];
  /**
   * «Pul holati» filtri (ega 2026-12-07 «Topshirish»): `open` | `partial` |
   * `handed` + kim ko'radi (gateway roldan quradi). `handed` — SQL; `open` /
   * `partial` — FIFO bilan `cash_handover_order_ids` ga (`findAll` /
   * `statusCounts` o'zi to'ldiradi).
   */
  cash_handover?: CashHandoverFilter;
  /** Ichki: `cash_handover` (open/partial) natijasi — buyurtma id'lari. */
  cash_handover_order_ids?: string[];
  fetch_all?: boolean | string;
  fetchAll?: boolean | string;
  disable_pagination?: boolean;
  /** GET /orders saralashi — `parseOrderListSort` oq ro'yxati. */
  sort_by?: string;
  sort_dir?: string;
  page?: number;
  limit?: number;
  /** Ichki: sahifa yuqori chegarasi (sukut 100) — PEc4BjVX. */
  max_limit?: number;
  /**
   * Ichki (logistics skan-qabuli): YENGIL qatorlar — faqat `LIGHT_ORDER_LIST_COLUMNS`, `items` / `branch`
   * join'larisiz. Filtrlar, tartib va sahifalash o'zgarmaydi.
   */
  light?: boolean | string;
};

/**
 * `light: 'post'` — pochta amallari (qabul, jo'natish, «Yangi pochtalar») o'qiydigan ustunlar: yengil ro'yxat + summa,
 * hudud va egalik. Prod 2026-12-19: «Yangi pochtalar» har ochilishda 1000 tagacha to'liq qatorni ikki marta o'qib,
 * 6,5–7,9 s yoki 504 berardi.
 */
export const POST_ORDER_LIST_COLUMNS_EXTRA = [
  'order.canceled_post_id',
  'order.total_price',
  'order.region_id',
  'order.district_id',
  'order.courier_id',
  'order.holder_courier_id',
  'order.home_branch_id',
  'order.current_batch_id',
  'order.source',
] as const;

/**
 * `light` ro'yxati ustunlari — pochta skan-qabuli (logistics `processScanReceive`) faqat shularni o'qiydi: ruxsat
 * doirasi (`holder_branch_id` / `branch_id`), tasnif (`status`, `return_requested`, `post_id`), LC-11. Prod
 * (2026-12-03): har skanda pochtaning 1000 tagacha to'liq qatori (`items` + `branch` bilan) ikki marta o'qilardi —
 * median 435 ms, p95 1,15 s, haftasiga ~12 ta 8 s lik 504.
 */
export const LIGHT_ORDER_LIST_COLUMNS = [
  'order.id',
  'order.status',
  'order.post_id',
  'order.return_requested',
  // 2026-12-04: skan — kuryer «topilmagan» so'rovini qaytarib olishi
  // (initiate-return `return_reason` li belgi qaytarib olinmaydi).
  'order.return_reason',
  'order.branch_id',
  'order.holder_type',
  'order.holder_branch_id',
] as const;

/** `postOrderTotals`: bitta so'rovdagi pochtalar. */
const POST_TOTALS_MAX_POSTS = 2000;

const isTrueFlag = (value: unknown) =>
  value === true ||
  (typeof value === 'string' && value.trim().toLowerCase() === 'true');

/** VkKDSNNn: `warehouse_kind` — katta harfga keltirilgan (bo'sh — ''). */
const normalizeWarehouseKind = (value: string | undefined): string =>
  String(value ?? '')
    .trim()
    .toUpperCase();

const WAREHOUSE_ID_MAX = BigInt('9223372036854775807');
/**
 * VkKDSNNn: `warehouse_id` — musbat bigint (`^[1-9]\d{0,18}$` + diapazon:
 * chegaradan katta 19 xonali qiymat PG'da «out of range» 500 berardi).
 */
const isWarehouseIdParam = (value: string): boolean =>
  /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= WAREHOUSE_ID_MAX;

/** (SPEC v2) `extra_cost_request` so'raladigan buyurtma holatlari. */
const EXTRA_COST_REQUEST_ORDER_STATUSES: readonly Order_status[] = [
  Order_status.WAITING,
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
  Order_status.RETURNED_TO_MARKET,
];

/** (SPEC v2) `loadLatestExtraCostRequests` qatori (xom SQL). */
type LatestExtraCostRow = Pick<
  OrderExtraCostApproval,
  | 'action'
  | 'amount'
  | 'status'
  | 'mode'
  | 'items'
  | 'operation_payload'
  | 'createdAt'
  | 'decided_at'
  | 'reject_reason'
  | 'immediate'
  | 'auto_approved'
  | 'auto_approve_from'
  | 'auto_retry_at'
  | 'reminder_sent_at'
> & { id: unknown; order_id: unknown };

@Injectable()
export class OrderServiceService {
  private readonly logger = new Logger(OrderServiceService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepo: Repository<OrderItem>,
    @InjectRepository(OrderTracking)
    private readonly orderTrackingRepo: Repository<OrderTracking>,
    @InjectRepository(OrderCustodyEvent)
    private readonly orderCustodyEventRepo: Repository<OrderCustodyEvent>,
    @InjectRepository(OrderSettlement)
    private readonly orderSettlementRepo: Repository<OrderSettlement>,
    @InjectRepository(BranchTransferBatch)
    private readonly transferBatchRepo: Repository<BranchTransferBatch>,
    @InjectRepository(BranchTransferBatchItem)
    private readonly transferBatchItemRepo: Repository<BranchTransferBatchItem>,
    @InjectRepository(BranchTransferBatchHistory)
    private readonly transferBatchHistoryRepo: Repository<BranchTransferBatchHistory>,
    @Inject('SEARCH') private readonly searchClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('CATALOG') private readonly catalogClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Inject('FILE') private readonly fileClient: ClientProxy,
    private readonly outbox: OutboxService,
    private readonly activityLog: ActivityLogService,
    private readonly lookup: OrderLookupService,
    private readonly custody: OrderCustodyService,
    // 6kHnNH9j: `warehouse: { id, name, branch_id }` boyitishi (ixtiyoriy).
    @Optional() private readonly orderWarehouse?: OrderWarehouseService,
    // «Pul holati» filtri (open/partial — FIFO qoplashi).
    @Optional() private readonly handoverStatus?: HandoverStatusService,
  ) {}

  /**
   * «Pul holati» filtri: noto'g'ri / doirasiz filtr — hech narsa (fail-closed);
   * `open` / `partial` — FIFO bo'yicha id'lar. `handed` — `buildOrderListQuery`
   * da SQL.
   */
  private async resolveCashHandover<T extends OrderListQuery>(
    query: T,
  ): Promise<T> {
    if (query?.cash_handover === undefined || query.cash_handover === null) {
      return query;
    }
    const filter = normalizeCashHandoverFilter(query.cash_handover);
    if (!filter) {
      return {
        ...query,
        cash_handover: undefined,
        cash_handover_order_ids: [],
      };
    }
    if (filter.stage === 'handed') {
      return { ...query, cash_handover: filter };
    }
    if (!this.handoverStatus) {
      throw new RpcException({
        statusCode: 503,
        message: 'Pul holati filtri hozir mavjud emas',
      });
    }
    return {
      ...query,
      cash_handover: filter,
      cash_handover_order_ids:
        await this.handoverStatus.orderIdsForCashFilter(filter),
    };
  }

  async auditLogQuery(q: ActivityLogQuery) {
    return this.activityLog.query(q ?? {});
  }

  /**
   * Faoliyat jurnali «Buyurtma ID yoki telefon» (ega 2026-12-07) → bog'liq
   * buyurtma id'lari (gateway ularni har servisning `order_ids` filtriga beradi).
   *  - «EL-100123» yoki 8 xonagacha sof raqam — buyurtma id'si (ko'rinadigan
   *    raqam ham, `orderIdCandidatesFromSearch` qoidasi);
   *  - 9+ xona yoki «+» bilan — telefon: mijozning asosiy VA qo'shimcha raqami
   *    (identity, `match_extra_number`) hamda buyurtmaning `extra_number` i;
   *  - boshqa matn — hech narsa (oddiy `search` ishlatiladi).
   * Topilgan buyurtmalarga ota/bola buyurtmalar (qisman sotuv) qo'shiladi.
   */
  async resolveActivityOrderRefs(input: { query?: string }): Promise<{
    kind: 'order' | 'phone' | 'none';
    order_ids: string[];
    customer_ids: string[];
    truncated: boolean;
  }> {
    const LIMIT = ACTIVITY_REF_ORDER_LIMIT;
    const raw = String(input?.query ?? '').trim();
    const none = {
      kind: 'none' as const,
      order_ids: [],
      customer_ids: [],
      truncated: false,
    };
    if (!raw || raw.length > 40) return none;

    const el = parseElOrderNumberSearch(raw);
    const digits = raw.replace(/[\s()+\-#№]/gu, '');
    const isPhone =
      el === undefined &&
      /^\d+$/.test(digits) &&
      (raw.startsWith('+') || digits.length >= 9);

    if (!isPhone) {
      const seeds =
        el === null
          ? []
          : el !== undefined
            ? [el]
            : /^\d{1,8}$/.test(digits)
              ? orderIdCandidatesFromSearch(digits)
              : [];
      if (!seeds.length) return none;
      const rows: Array<{ id: string }> = await this.orderRepo.manager.query(
        `SELECT o.id::text AS id
           FROM order_schema.orders o
          WHERE o.id = ANY($1::bigint[])
             OR o.parent_order_id = ANY($1::bigint[])
             OR o.id IN (SELECT p.parent_order_id FROM order_schema.orders p
                          WHERE p.id = ANY($1::bigint[]) AND p.parent_order_id IS NOT NULL)
          ORDER BY o.id DESC
          LIMIT ${LIMIT + 1}`,
        [seeds],
      );
      return {
        kind: 'order',
        order_ids: rows.slice(0, LIMIT).map((r) => String(r.id)),
        customer_ids: [],
        truncated: rows.length > LIMIT,
      };
    }

    // Telefon: oxirgi 9 xona (998 kodi bilan ham, kodsiz ham topilsin).
    const tail = digits.slice(-9);
    const found = await rmqSend<{ data: Array<{ id: string }> }>(
      this.identityClient,
      { cmd: 'identity.customer.search' },
      { search: tail, limit: LIMIT + 1, match_extra_number: true },
    ).catch(() => ({ data: [] as Array<{ id: string }> }));
    const customer_ids = (found?.data ?? [])
      .map((c) => String(c?.id ?? ''))
      .filter((id) => /^\d{1,19}$/.test(id))
      .slice(0, LIMIT);
    const rows: Array<{ id: string }> = await this.orderRepo.manager.query(
      `SELECT o.id::text AS id
         FROM order_schema.orders o
        WHERE o.customer_id = ANY($1::bigint[])
           -- Ifoda migratsiya 1716000000296 indeksi bilan AYNAN bir xil (trigram).
           OR regexp_replace(o.extra_number, '[^0-9]', '', 'g') LIKE $2
        ORDER BY o.id DESC
        LIMIT ${LIMIT + 1}`,
      [customer_ids, `%${tail}`],
    );
    return {
      kind: 'phone',
      order_ids: rows.slice(0, LIMIT).map((r) => String(r.id)),
      customer_ids,
      truncated: rows.length > LIMIT || (found?.data?.length ?? 0) > LIMIT,
    };
  }

  async auditLogByEntity(
    entity_type: string,
    entity_id: string,
    limit?: number,
  ) {
    return this.activityLog.findByEntity(entity_type, entity_id, limit ?? 50);
  }

  private notFound(message: string): never {
    throw new RpcException({ statusCode: 404, message });
  }

  private badRequest(message: string): never {
    throw new RpcException({ statusCode: 400, message });
  }

  private handleDbError(error: unknown): never {
    if (error instanceof QueryFailedError) {
      const pgError = error.driverError as {
        code?: string;
        message?: string;
        column?: string;
        table?: string;
      };
      const rawMessage = pgError?.message ?? '';

      if (rawMessage.includes('orders_status_enum')) {
        throw new RpcException({
          statusCode: 400,
          message: "status noto'g'ri qiymat",
        });
      }
      if (rawMessage.includes('orders_where_deliver_enum')) {
        throw new RpcException({
          statusCode: 400,
          message: "where_deliver noto'g'ri qiymat",
        });
      }
      if (pgError?.code === '22P02') {
        if (rawMessage.includes('bigint')) {
          throw new RpcException({
            statusCode: 400,
            message: "ID qiymatlari raqam ko'rinishida bo'lishi kerak",
          });
        }
        throw new RpcException({
          statusCode: 400,
          message: "Noto'g'ri formatdagi qiymat yuborildi",
        });
      }
      if (pgError?.code === '23502') {
        const column = pgError?.column ?? 'unknown';
        const table = pgError?.table ?? 'unknown';
        throw new RpcException({
          statusCode: 400,
          message: `Majburiy maydon bo'sh yuborildi: ${table}.${column}`,
        });
      }
      if (pgError?.code === '23503') {
        throw new RpcException({
          statusCode: 400,
          message: "Bog'langan ma'lumot topilmadi",
        });
      }
    }
    throw error;
  }

  private extractUserPayload(
    response: unknown,
  ): Record<string, unknown> | null {
    if (!response || typeof response !== 'object') {
      return null;
    }

    const payload = response as Record<string, unknown>;
    const data = payload.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }

    return payload;
  }

  private normalizeTrackingActor(user: Record<string, unknown> | null) {
    if (!user) {
      return null;
    }

    return {
      id:
        typeof user.id === 'string' || typeof user.id === 'number'
          ? String(user.id)
          : null,
      name:
        typeof user.name === 'string'
          ? user.name
          : typeof user.full_name === 'string'
            ? user.full_name
            : null,
      username: typeof user.username === 'string' ? user.username : null,
      phone_number:
        typeof user.phone_number === 'string' ? user.phone_number : null,
      role: typeof user.role === 'string' ? user.role : null,
      status: typeof user.status === 'string' ? user.status : null,
    };
  }

  private async resolveBranchTrackingLabel(
    branchId?: string | null,
    requester?: { id?: string; roles?: string[] } | null,
  ): Promise<string | null> {
    const id = String(branchId ?? '').trim();
    if (!id) {
      return null;
    }

    try {
      const response = await rmqSend<{
        data?: {
          id?: string;
          name?: string | null;
          code?: string | null;
          type?: string | null;
        };
      }>(
        this.branchClient,
        { cmd: 'branch.find_by_id' },
        {
          id,
          requester: requester?.id
            ? { id: String(requester.id), roles: requester.roles ?? [] }
            : { id: 'system', roles: [Roles.SUPERADMIN] },
        },
        { attachRequestId: false, retries: 1 },
      );

      const branch = response?.data;
      if (branch?.name) {
        return branch.code
          ? `${branch.name} (${branch.code}, ID: ${id})`
          : `${branch.name} (ID: ${id})`;
      }
    } catch {
      // Tracking should still be written even if branch-service is unavailable
      // or the requester cannot read the branch.
    }

    return `branch ID: ${id}`;
  }

  /**
   * vbu7Wr3o #2 — ESKI HQ → filial jo'natish yozuvlari (metadata'da filial
   * nomi yo'q, reliz 2026-10-26 gacha). Filial — yozuv paytidagi izohdagi id
   * («… HQ'dan branch #12 ga dispatch qilindi»), buyurtmaning JORIY filiali
   * EMAS: HQ'ga qaytgan buyurtmada frontend joriy filialni olib «HQ Toshkent
   * filialiga jo'natdi» deb ko'rsatardi. Yangi yozuvlarda nom yozuv paytida
   * metadata'ga yoziladi (order-lifecycle `resolveStatusTrackingExtras`).
   */
  private legacyDispatchBranchId(row: OrderTracking): string | null {
    if (
      row.from_status !== Order_status.RECEIVED ||
      row.to_status !== Order_status.ON_THE_ROAD
    ) {
      return null;
    }
    const storedName = row.metadata?.branch_name;
    if (typeof storedName === 'string' && storedName.trim()) return null;
    return dispatchNoteBranchId(row.note);
  }

  /** Filialning ko'rinadigan nomi (tracking o'qish uchun); xato — `null`. */
  private async resolveBranchPlainName(
    branchId: string,
  ): Promise<string | null> {
    try {
      const response = await rmqSend<{ data?: { name?: string | null } }>(
        this.branchClient,
        { cmd: 'branch.find_by_id' },
        {
          id: branchId,
          requester: { id: 'system', roles: [Roles.SUPERADMIN] },
        },
        { attachRequestId: false, retries: 0, timeoutMs: 1500 },
      );
      const name = String(response?.data?.name ?? '').trim();
      return name || null;
    } catch {
      return null;
    }
  }

  private async resolveTrackingActors(actorIds: string[]) {
    const uniqueIds = Array.from(
      new Set(actorIds.filter((id) => id && id !== 'system')),
    );
    const actors = new Map<
      string,
      ReturnType<OrderServiceService['normalizeTrackingActor']>
    >();

    await Promise.all(
      uniqueIds.map(async (id) => {
        try {
          const response = await lastValueFrom(
            this.identityClient
              .send({ cmd: 'identity.user.find_by_id' }, { id })
              .pipe(timeout(RMQ_SERVICE_TIMEOUT)),
          );
          actors.set(
            id,
            this.normalizeTrackingActor(this.extractUserPayload(response)),
          );
        } catch {
          actors.set(id, null);
        }
      }),
    );

    return actors;
  }

  private trackingActorLabel(
    actor: ReturnType<OrderServiceService['normalizeTrackingActor']>,
    fallbackId?: string | null,
  ): string {
    if (!actor) {
      return fallbackId ? `user ID: ${fallbackId}` : 'Nomaʼlum foydalanuvchi';
    }

    // T7 (QPq2C1co): market / market operatori — tavsifga login yoki telefon
    // chiqmaydi (tarix kuryer va menejerga ham ko'rinadi), faqat ism.
    const isMarketSide =
      actor.role === Roles.MARKET || actor.role === Roles.MARKET_OPERATOR;
    const name = isMarketSide
      ? actor.name
      : (actor.name ?? actor.username ?? actor.phone_number);
    const role = actor.role ? `, role: ${actor.role}` : '';
    return name
      ? `${name}${role}, ID: ${actor.id ?? fallbackId ?? '-'}`
      : `user ID: ${actor.id ?? fallbackId ?? '-'}`;
  }

  private custodyHolderLabel(
    holderType: OrderHolderType | null,
    branchId: string | null,
    courierId: string | null,
    branchLabels: Map<string, string>,
    actorMap: Map<
      string,
      ReturnType<OrderServiceService['normalizeTrackingActor']>
    >,
  ): string {
    if (!holderType) {
      return 'tizimdan';
    }

    if (holderType === OrderHolderType.HQ) {
      return 'HQ';
    }

    if (holderType === OrderHolderType.BRANCH) {
      return branchId
        ? (branchLabels.get(String(branchId)) ?? `branch ID: ${branchId}`)
        : 'branch';
    }

    if (holderType === OrderHolderType.COURIER) {
      const courierLabel = courierId
        ? this.trackingActorLabel(
            actorMap.get(String(courierId)) ?? null,
            courierId,
          )
        : 'courier';
      const branchLabel = branchId
        ? (branchLabels.get(String(branchId)) ?? `branch ID: ${branchId}`)
        : null;
      return branchLabel ? `${courierLabel} (${branchLabel})` : courierLabel;
    }

    if (holderType === OrderHolderType.MARKET) {
      return 'market';
    }

    return String(holderType);
  }

  private toUzIsoString(date: Date): string {
    const uzOffsetMs = 5 * 60 * 60 * 1000;
    return new Date(date.getTime() + uzOffsetMs)
      .toISOString()
      .replace('Z', '+05:00');
  }

  /**
   * Qidiruvda raqami aynan mos buyurtmalar (birinchi chiqadi) — faqat qidiruv
   * boshqa yo'l bilan ham (mijoz / qo'shimcha raqam) natija bera olsa; faqat
   * id bo'yicha qidiruvda tartib o'zgarishi shart emas.
   */
  private searchRankOrderIds(query: OrderListQuery): string[] {
    const ids = [
      ...new Set([
        ...(query.search_order_id ? [query.search_order_id] : []),
        ...(query.search_order_ids ?? []),
      ]),
    ].filter((id) => /^\d{1,18}$/.test(String(id)));
    const hasOtherArms =
      !!query.customer_ids?.length || !!query.search_extra_digits;
    return ids.length && hasOtherArms ? ids : [];
  }

  /**
   * Ro'yxat tartibi. Saralashda ikkinchi kalit `order.id` — barqaror tartib.
   *
   * ⚠️ Holat CASE ifodasi `addSelect` + alias orqali saralanadi: skip/take
   * join bilan birga kelganda TypeORM DISTINCT ichki so'rov quradi va
   * orderBy'dagi xom ifodani u yerga ko'chira olmaydi, alias'ni esa ko'chiradi.
   */
  private applyOrderListSort(
    qb: SelectQueryBuilder<Order>,
    sort: OrderListSort | null,
    courierHold?: CourierHoldFilter,
    searchRankIds: string[] = [],
    overdueHours?: OrderOverdueHours,
  ) {
    if (!sort && overdueHours) {
      // «Limitdan oshganlar»: eng uzoq turgani birinchi (indeks ifodasi bilan
      // bir xil). Alias orqali — skip/take DISTINCT ichki so'rovi xom ifodani
      // ko'chira olmaydi.
      qb.addSelect(orderOverdueSinceSql('order'), ORDER_OVERDUE_SINCE_ALIAS);
      qb.orderBy(ORDER_OVERDUE_SINCE_ALIAS, 'ASC');
      qb.addOrderBy('order.id', 'ASC');
      return;
    }
    if (!sort && isCourierHeldFilter(courierHold)) {
      // onXzDc5n: kuryerdagi buyurtmalar — eng uzoq turgani birinchi.
      // E01 `none` — kuryerda emas, `last_handover_at` ma'nosiz: oddiy tartib.
      qb.orderBy('order.last_handover_at', 'ASC');
      qb.addOrderBy('order.id', 'ASC');
      return;
    }
    if (!sort) {
      if (searchRankIds.length) {
        // Ega 2026-12-19: «100653» — ham telefon, ham buyurtma raqami. Raqami
        // AYNAN mos buyurtma telefon mosliklaridan oldin (aks holda eski
        // buyurtma o'nlab yangi telefon mosliklari ostida qolib ketardi).
        // Alias orqali (status saralashidagi kabi — skip/take DISTINCT ichki
        // so'rovi xom ifodani ko'chira olmaydi).
        qb.addSelect(
          `CASE WHEN order.id IN (:...search_rank_ids) THEN 0 ELSE 1 END`,
          ORDER_SEARCH_RANK_ALIAS,
        ).setParameter('search_rank_ids', searchRankIds);
        qb.orderBy(ORDER_SEARCH_RANK_ALIAS, 'ASC');
        qb.addOrderBy('order.createdAt', 'DESC');
        qb.addOrderBy('order.id', 'DESC');
        return;
      }
      qb.orderBy('order.createdAt', 'DESC');
      qb.addOrderBy('order.id', 'DESC');
      return;
    }
    if (sort.field === 'status') {
      qb.addSelect(ORDER_STATUS_SORT_SQL, ORDER_STATUS_SORT_ALIAS).orderBy(
        ORDER_STATUS_SORT_ALIAS,
        sort.dir,
      );
    } else {
      qb.orderBy(
        sort.field === 'total_price' ? 'order.total_price' : 'order.createdAt',
        sort.dir,
      );
    }
    qb.addOrderBy('order.id', sort.dir);
  }

  /**
   * M0EPcJVf (BG3) — bekor bosqichlari bo'yicha filtr (`cancelReturnStageSql`,
   * OR). Sana oralig'i faqat `market` bosqichiga (topshirish vaqti).
   */
  private applyCancelStageFilter(
    qb: SelectQueryBuilder<Order>,
    stages: CancelReturnStage[],
    handoverDays: { start_day?: string; end_day?: string },
  ) {
    const range = businessDayRange(
      handoverDays.start_day,
      handoverDays.end_day,
    );
    for (const [key, value] of [
      ['handover_start_day', range.start],
      ['handover_end_day', range.end],
    ] as const) {
      if (value && Number.isNaN(value.getTime())) {
        this.badRequest(`${key} noto'g'ri sana formatida`);
      }
    }
    const handoverAt = cancelReturnHandoverAtSql('order');
    qb.andWhere(
      new Brackets((nested) => {
        for (const stage of stages) {
          if (!CANCEL_RETURN_STAGES.includes(stage)) {
            this.badRequest(`stage noto'g'ri: ${String(stage)}`);
          }
          let condition = cancelReturnStageSql(stage, 'order');
          const params: Record<string, Date> = {};
          if (stage === 'market' && range.start) {
            condition += ` AND ${handoverAt} >= :cancelHandoverStart`;
            params.cancelHandoverStart = range.start;
          }
          if (stage === 'market' && range.end) {
            condition += ` AND ${handoverAt} <= :cancelHandoverEnd`;
            params.cancelHandoverEnd = range.end;
          }
          nested.orWhere(`(${condition})`, params);
        }
      }),
    );
  }

  private normalizePagination(
    page?: number,
    limit?: number,
    fetchAll?: boolean,
    maxLimit?: number,
  ) {
    const DEFAULT_LIMIT = 10;
    // Sukut 100; ichki chaqiruvchi (masalan tashqi posilkalar skan ekrani —
    // PEc4BjVX) 500 gacha ko'tara oladi.
    const MAX_LIMIT =
      Number.isFinite(Number(maxLimit)) && Number(maxLimit) > 100
        ? Math.min(Number(maxLimit), 500)
        : 100;
    const parsedPage = Number(page ?? 1);
    const parsedLimit = Number(limit ?? DEFAULT_LIMIT);

    const normalizedLimit =
      fetchAll || parsedLimit === 0
        ? MAX_FETCH_ALL
        : !Number.isFinite(parsedLimit) || parsedLimit < 0
          ? DEFAULT_LIMIT
          : Math.min(parsedLimit, MAX_LIMIT);

    const normalizedPage =
      Number.isFinite(parsedPage) && parsedPage >= 1
        ? Math.floor(parsedPage)
        : 1;

    return {
      page: normalizedPage,
      limit: normalizedLimit,
      total_pages(total: number) {
        return normalizedLimit > 0 ? Math.ceil(total / normalizedLimit) : 0;
      },
    };
  }

  private normalizeStatusFilter(
    status?: Order_status | Order_status[] | string | string[],
  ): string[] | undefined {
    if (status == null) {
      return undefined;
    }

    const rawValues = Array.isArray(status) ? status : [status];
    const flattened = rawValues
      .flatMap((value) => String(value).split(','))
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);

    if (!flattened.length) {
      return undefined;
    }

    // Ega 2026-12-16: `returned_to_warehouse` — virtual («Omborga qaytdi»).
    const invalidValues = flattened.filter(
      (value) => !isOrderListStatusFilterValue(value),
    );
    if (invalidValues.length) {
      this.badRequest(`Noto'g'ri holat qiymati: ${invalidValues.join(', ')}`);
    }

    return Array.from(new Set(flattened));
  }

  private normalizeSourceFilter(
    source?: Order_source | string,
  ): Order_source | undefined {
    if (source == null) {
      return undefined;
    }

    const normalized = String(source).trim().toLowerCase();
    if (!normalized) {
      return undefined;
    }

    if (!Object.values(Order_source).includes(normalized as Order_source)) {
      this.badRequest(`Noto'g'ri manba (source) qiymati: ${source}`);
    }

    return normalized as Order_source;
  }

  // COD share/profit math lives in ./domain/order-money (pure & unit-tested).
  // These thin wrappers keep the existing call sites unchanged.
  private resolveCourierShare(
    courier: { compensation_mode?: string | null } | null | undefined,
    courierTariff: number,
  ): number {
    return resolveCourierShareShare(courier, courierTariff);
  }

  async findAll(rawQuery: OrderListQuery) {
    const query = await this.resolveCashHandover(rawQuery);
    const {
      fetch_all,
      fetchAll,
      disable_pagination,
      sort_by,
      sort_dir,
      page,
      limit,
      max_limit,
    } = query;
    // So'rov qurilishidan OLDIN — noto'g'ri qiymat bazaga yetib bormaydi.
    const sort = parseOrderListSort(sort_by, sort_dir);

    const useFetchAll =
      fetch_all === true ||
      fetchAll === true ||
      String(fetch_all).toLowerCase() === 'true' ||
      String(fetchAll).toLowerCase() === 'true';

    const pagination = this.normalizePagination(
      page,
      limit,
      useFetchAll,
      max_limit,
    );
    // VkKDSNNn: HQ id — FAQAT `warehouse_kind` (HQ | REGIONAL) yoki ichki
    // `exclude_hq_warehouse` berilganda; aks holda so'rov bugungidek (lookup
    // chaqirilmaydi).
    const needsHqBranchId =
      this.wantsWarehouseKindFilter(query) ||
      query.exclude_hq_warehouse ||
      query.exclude_branch_source_except_hq;
    const hqBranchId = needsHqBranchId ? await this.loadListHqBranchId() : null;
    const qb = this.buildOrderListQuery(
      needsHqBranchId
        ? {
            ...query,
            ...(this.wantsWarehouseKindFilter(query) ||
            query.exclude_hq_warehouse
              ? { warehouse_hq_branch_id: hqBranchId }
              : {}),
            ...(query.exclude_branch_source_except_hq
              ? { branch_source_hq_branch_id: hqBranchId }
              : {}),
          }
        : query,
    );

    // Hisob join'lardan OLDIN nusxalanadi — shunda u oddiy `COUNT(*)`
    // bo'lib qoladi (yuqoridagi izohga qarang).
    const countQb = qb.clone();

    if (query.light === 'post') {
      qb.select([
        ...LIGHT_ORDER_LIST_COLUMNS,
        ...POST_ORDER_LIST_COLUMNS_EXTRA,
      ]);
    } else if (isTrueFlag(query.light)) {
      // Yengil qatorlar: faqat kerakli ustunlar, join'larsiz (mahsulotlar / filial kerak emas).
      qb.select([...LIGHT_ORDER_LIST_COLUMNS]);
    } else {
      qb.leftJoinAndSelect('order.items', 'items').leftJoinAndSelect(
        'order.branch',
        'branch',
      );
    }
    this.applyOrderListSort(
      qb,
      sort,
      query.courier_hold,
      this.searchRankOrderIds(query),
      query.overdue_hours,
    );
    if (disable_pagination) {
      qb.take(MAX_FETCH_ALL);
    } else {
      qb.skip((pagination.page - 1) * pagination.limit).take(pagination.limit);
    }

    let data: Order[];
    let total: number;
    try {
      [data, total] = await Promise.all([qb.getMany(), countQb.getCount()]);
    } catch (error) {
      this.handleDbError(error);
    }

    if (disable_pagination) {
      return { data, total, truncated: total > MAX_FETCH_ALL };
    }

    return {
      data,
      total,
      page: pagination.page,
      limit: pagination.limit,
      total_pages: pagination.total_pages(total),
      totalPages: pagination.total_pages(total),
    };
  }

  /**
   * VkKDSNNn: `warehouse_kind` to'g'ri (HQ | REGIONAL) berilganmi — HQ id
   * shundagina so'raladi. Noto'g'ri qiymat — `false` (builder 400 beradi,
   * lookup'ga bormaydi).
   */
  private wantsWarehouseKindFilter(
    query: Pick<OrderListQuery, 'warehouse_kind'> | null | undefined,
  ): boolean {
    return (WAREHOUSE_KINDS as readonly string[]).includes(
      normalizeWarehouseKind(query?.warehouse_kind),
    );
  }

  /**
   * VkKDSNNn: ro'yxat filtri uchun HQ filial id'si (`loadCancelReturnContext`
   * naqshi) — lookup yo'q/xato/bo'sh → `null` (builder 503, fail-closed).
   */
  private async loadListHqBranchId(): Promise<string | null> {
    return Promise.resolve(this.lookup?.getHqBranchId())
      .then((id) => String(id ?? '').trim() || null)
      .catch(() => null);
  }

  /**
   * HQ «Qabul va yaratish» (superadmin/admin): filialda yaratilgan
   * (source = branch) YANGI buyurtma Marketlar ro'yxatiga kirmaydi — u filial
   * paketi bilan keladi. HQ filialining o'zida (HQ ro'yxatchisi yoki menejeri)
   * yaratilgani esa HQ buyurtmasi — kiradi (egasi qarori 2026-11-03: HQ
   * ro'yxatchisi yaratgani HQ ning hamma xodimiga ko'rinsin). YANGI buyurtmada
   * `branch_id` hali yaratilgan joy. HQ id noma'lum — avvalgidek hammasi
   * chiqariladi (fail-closed).
   */
  private excludeBranchSourceExceptHq(
    qb: SelectQueryBuilder<Order>,
    hqBranchId: string | null | undefined,
  ): void {
    const hqId = String(hqBranchId ?? '').trim();
    if (hqId) {
      qb.andWhere(
        '(order.source != :branch_source_excluded OR order.branch_id = :branch_source_hq_id)',
        {
          branch_source_excluded: Order_source.BRANCH,
          branch_source_hq_id: hqId,
        },
      );
      return;
    }
    qb.andWhere('order.source != :branch_source_excluded', {
      branch_source_excluded: Order_source.BRANCH,
    });
  }

  /**
   * VkKDSNNn: marketga topshirishga tayyor bekorlar (ro'yxat va market
   * guruhlari) — Markaziy ombor buyurtmasi (WAREHOUSE + `home_branch_id` = HQ)
   * chiqariladi: u marketga topshirilmaydi (409), Markaziy omborga qaytadi.
   * HQ id noma'lum — BARCHA ombor buyurtmalari (turini bilib bo'lmaydi;
   * topshirish ham 503). Parametr nomlari alohida — `warehouse_kind` filtri
   * bilan to'qnashmaydi.
   */
  private excludeHqWarehouseOrders(
    qb: SelectQueryBuilder<Order>,
    hqBranchId: string | null | undefined,
  ): void {
    const hqId = String(hqBranchId ?? '').trim();
    if (hqId) {
      qb.andWhere(
        '(order.fulfillment_source <> :exclude_hq_wh_source OR order.home_branch_id IS NULL OR order.home_branch_id <> :exclude_hq_wh_branch_id)',
        { exclude_hq_wh_source: 'WAREHOUSE', exclude_hq_wh_branch_id: hqId },
      );
      return;
    }
    qb.andWhere('order.fulfillment_source <> :exclude_hq_wh_source', {
      exclude_hq_wh_source: 'WAREHOUSE',
    });
  }

  /**
   * «Pul holati» filtri: `handed` — `EXISTS` sotuv qatori (SQL); `open` /
   * `partial` — `resolveCashHandover` hisoblagan id'lar. Id'lar
   * hisoblanmagan `open` / `partial` (yoki noto'g'ri filtr) — hech narsa.
   */
  private applyCashHandoverFilter(
    qb: SelectQueryBuilder<Order>,
    filter: CashHandoverFilter | undefined,
    orderIds: string[] | undefined,
  ): void {
    if (filter?.stage === 'handed') {
      const table = this.orderSettlementRepo.metadata.tablePath
        .split('.')
        .map((part) => `"${part}"`)
        .join('.');
      const { sql, params } = cashHandoverHandedSql(filter, table, 'order');
      qb.andWhere(sql, params);
      return;
    }
    if (filter || Array.isArray(orderIds)) {
      const ids = (orderIds ?? []).filter((id) => /^\d{1,18}$/.test(id));
      if (!ids.length) {
        qb.andWhere('1 = 0');
        return;
      }
      qb.andWhere('order.id = ANY(:cashHandoverIds::bigint[])', {
        cashHandoverIds: ids,
      });
    }
  }

  /**
   * GaBIPi3Z — GET /orders filtrlari (sahifalash/saralashsiz) BITTA joyda:
   * `findAll` (ro'yxat + `total`) va `statusCounts` (tab sonlari) aynan shu
   * qurilmadan foydalanadi — tab soni va ro'yxat `total`i bir-biridan farq
   * qilmaydi. Join YO'Q (pastdagi izoh): chaqiruvchi o'zi qo'shadi.
   */
  private buildOrderListQuery(
    query: OrderListQuery,
  ): SelectQueryBuilder<Order> {
    const {
      market_id,
      market_ids,
      customer_id,
      customer_ids,
      search_order_id,
      search_order_ids,
      search_extra_digits,
      post_id,
      post_ids,
      exclude_statuses,
      scan_taken_courier_id,
      canceled_post_id,
      canceled_post_unassigned,
      holder_type,
      qr_code_token,
      status,
      cancel_stages,
      handover_start_day,
      handover_end_day,
      where_deliver,
      return_requested,
      start_day,
      end_day,
      courier,
      courier_ids,
      holder_courier_ids,
      courier_scope,
      courier_post_history,
      courier_cancelled_tab,
      include_courier_history,
      region_id,
      region_ids,
      district_id,
      branch_id,
      source,
      exclude_sources,
      exclude_branch_source_except_hq,
      branch_source_hq_branch_id,
      fulfillment_source,
      warehouse_id,
      warehouse_kind,
      warehouse_hq_branch_id,
      exclude_hq_warehouse,
      unbatched_only,
      branch_physical_only,
      courier_hold,
      overdue_hours,
      overdue_holders,
      cash_handover,
      cash_handover_order_ids,
    } = query;
    const useCourierHistory =
      include_courier_history === true ||
      String(include_courier_history).toLowerCase() === 'true';
    const statusFilter = this.normalizeStatusFilter(status);
    const sourceFilter = this.normalizeSourceFilter(source);
    const excludeSourceFilters = (exclude_sources ?? [])
      .map((value) => this.normalizeSourceFilter(value))
      .filter((value): value is Order_source => Boolean(value));

    /**
     * ⚠️ JOIN'LAR ATAYLAB OXIRIDA QO'SHILADI (Scale 1 — o'lchov asosida).
     *
     * `getManyAndCount()` bitta qurilmadan ikkita so'rov yasaydi va join
     * bo'lsa hisobni `COUNT(DISTINCT order.id)` ko'rinishida quradi — ya'ni
     * `orders ⋈ order_items` ni to'liq skanerlab, takrorlarni yo'q qilishi
     * kerak bo'ladi. Produksiyada 501 000 buyurtmali bazada o'lchandi:
     *
     *     COUNT(DISTINCT ...) join bilan : 1 222 ms
     *     COUNT(*)            join'siz   :    43 ms
     *
     * Sahifaning O'ZI esa 74 ms. Ya'ni ro'yxat ekranining vaqtining 90% dan
     * ko'pi faqat "jami nechta" degan raqamga ketardi. Filtrlarning
     * BIRORTASI ham `items`/`branch` aliasiga tayanmaydi (tekshirilgan),
     * shuning uchun hisobni join'siz bajarish natijani o'zgartirmaydi.
     */
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      // Rizo qopi (ega 2026-12-09): skanergacha yashirin hamkor posilkasi
      // HECH BIR ro'yxat/son/eksportga kirmaydi (find_all, status-counts,
      // market sahifalari, GET /orders/external — hammasi shu qurilmadan).
      .andWhere(intakeVisibleSql('order'));

    if (market_id) {
      qb.andWhere('order.market_id = :market_id', { market_id });
    } else if (Array.isArray(market_ids)) {
      const scopedMarketIds = [
        ...new Set(
          market_ids
            .map((id) => String(id ?? '').trim())
            .filter((id) => /^\d{1,19}$/.test(id)),
        ),
      ];
      if (scopedMarketIds.length) {
        qb.andWhere('order.market_id IN (:...scopedMarketIds)', {
          scopedMarketIds,
        });
      } else {
        // Doira berilgan, lekin bo'sh/yaroqsiz — hech narsa (fail-closed).
        qb.andWhere('1 = 0');
      }
    }
    const searchOrderIds = [
      ...new Set([
        ...(search_order_id ? [search_order_id] : []),
        ...(search_order_ids ?? []),
      ]),
    ];
    const searchExtraDigits =
      typeof search_extra_digits === 'string' &&
      /^\d{4,15}$/.test(search_extra_digits)
        ? search_extra_digits
        : null;
    if (searchOrderIds.length || searchExtraDigits) {
      // Qidiruv: buyurtma raqami YOKI mos mijozlarning buyurtmalari YOKI
      // buyurtmaning o'z qo'shimcha raqami (2026-12-19). Boshqa filtrlar
      // (market, filial, status...) baribir AND bilan qo'llanadi.
      // `orders.extra_number` sharti — migratsiya 1716000000296 dagi
      // `IDX_ORDERS_EXTRA_NUMBER_DIGITS_TRGM` ifodasi bilan AYNAN bir xil
      // (aks holda indeks ishlatilmaydi, BitmapOr o'rniga to'liq skan).
      qb.andWhere(
        new Brackets((w) => {
          const conds: Array<[string, Record<string, unknown>]> = [];
          if (searchOrderIds.length === 1) {
            conds.push([
              'order.id = :search_order_id',
              { search_order_id: searchOrderIds[0] },
            ]);
          } else if (searchOrderIds.length) {
            conds.push([
              'order.id IN (:...search_order_ids)',
              { search_order_ids: searchOrderIds },
            ]);
          }
          if (customer_ids?.length) {
            conds.push([
              'order.customer_id IN (:...customer_ids)',
              { customer_ids },
            ]);
          }
          if (searchExtraDigits) {
            conds.push([
              uzPhoneDigitsLikeSql('order.extra_number', 'search_extra_digits'),
              { search_extra_digits: `%${searchExtraDigits}%` },
            ]);
          }
          conds.forEach(([sql, params], index) =>
            index === 0 ? w.where(sql, params) : w.orWhere(sql, params),
          );
        }),
      );
    } else if (customer_ids?.length) {
      qb.andWhere('order.customer_id IN (:...customer_ids)', { customer_ids });
    }
    // XAVFSIZLIK (FoCaUF10): `customer_id` — doirani cheklovchi filtr (gateway mijoz roliga o'z id'sini qo'yadi),
    // qidiruvdan qat'i nazar DOIM AND. Ilgari `else if` zanjirida edi va `search` berilsa tushib qolardi — mijoz
    // qidiruv orqali boshqalarning buyurtmalarini ko'rardi.
    if (customer_id) {
      qb.andWhere('order.customer_id = :customer_id', { customer_id });
    }
    if (post_id) {
      qb.andWhere('order.post_id = :post_id', { post_id });
    }
    if (post_ids?.length && courier_scope !== 'any') {
      qb.andWhere('order.post_id IN (:...post_ids)', { post_ids });
    }
    if (canceled_post_id) {
      qb.andWhere('order.canceled_post_id = :canceled_post_id', {
        canceled_post_id,
      });
    } else if (canceled_post_unassigned) {
      qb.andWhere('order.canceled_post_id IS NULL');
    }
    if (holder_type) {
      qb.andWhere('order.holder_type = :holder_type', { holder_type });
    }
    if (qr_code_token) {
      qb.andWhere('order.qr_code_token = :qr_code_token', { qr_code_token });
    }
    // 6qypMFeT: kuryer doirasi — skan bilan olingan ON_THE_ROAD qator holat
    // filtridan qat'i nazar kiradi (`isCourierScanTakenOrder` ning SQL nusxasi).
    // Buzuq id bazaga yetmaydi (bigint ustun).
    const scanTakenCourierId = /^[0-9]{1,19}$/.test(
      String(scan_taken_courier_id ?? '').trim(),
    )
      ? String(scan_taken_courier_id).trim()
      : null;
    const withScanTaken = (statusSql: string) =>
      scanTakenCourierId
        ? `(${statusSql} OR (order.status = :scan_taken_status
            AND order.holder_type = 'COURIER'
            AND order.holder_courier_id = :scan_taken_courier_id
            AND order.last_handover_by = :scan_taken_courier_id
            AND order.return_requested = false))`
        : statusSql;
    const scanTakenParams = scanTakenCourierId
      ? {
          scan_taken_status: Order_status.ON_THE_ROAD,
          scan_taken_courier_id: scanTakenCourierId,
        }
      : {};
    // Ega 2026-12-16: `returned_to_market` — omborga qaytganlarsiz;
    // `returned_to_warehouse` — faqat ular (holat bir xil, ustun bilan farq).
    const statusWhere = statusFilter?.length
      ? buildOrderStatusFilterSql('order', statusFilter)
      : null;
    if (statusWhere) {
      qb.andWhere(withScanTaken(statusWhere.sql), {
        ...statusWhere.params,
        ...scanTakenParams,
      });
    } else if (exclude_statuses?.length) {
      qb.andWhere(withScanTaken('order.status NOT IN (:...exclude_statuses)'), {
        exclude_statuses,
        ...scanTakenParams,
      });
    }
    if (cancel_stages?.length) {
      this.applyCancelStageFilter(qb, cancel_stages, {
        start_day: handover_start_day,
        end_day: handover_end_day,
      });
    }
    if (where_deliver) {
      qb.andWhere('order.where_deliver = :where_deliver', { where_deliver });
    }
    if (courier_hold) {
      // onXzDc5n: kuryer qo'lidagi faol buyurtmalar + soat oralig'i;
      // E01: `none` — ochiq, lekin kuryer qo'lida emas.
      applyCourierHoldFilter(qb, courier_hold, new Date(), 'order');
    }
    if (overdue_hours) {
      // «Limitdan oshganlar»: kuryer, filial, HQ — hozirgi joyida N soatdan ko'p.
      applyOrderOverdueFilter(
        qb,
        overdue_hours,
        overdue_holders,
        new Date(),
        'order',
      );
    }
    this.applyCashHandoverFilter(qb, cash_handover, cash_handover_order_ids);
    if (typeof return_requested === 'boolean') {
      qb.andWhere('order.return_requested = :return_requested', {
        return_requested,
      });
    }
    if (region_id) {
      qb.andWhere('order.region_id = :region_id', { region_id });
    }
    if (Array.isArray(region_ids)) {
      // 4BftLLnc: logist doirasi. Faqat bigint id'lar (buzuq qiymat bazaga
      // yetmaydi); to'plam bo'sh bo'lsa — hech qanday qator (fail-closed).
      const scopedRegionIds = Array.from(
        new Set(
          region_ids
            .map((id) => String(id ?? '').trim())
            .filter((id) => /^[0-9]{1,19}$/.test(id)),
        ),
      );
      if (scopedRegionIds.length) {
        qb.andWhere('order.region_id IN (:...scoped_region_ids)', {
          scoped_region_ids: scopedRegionIds,
        });
      } else {
        qb.andWhere('1 = 0');
      }
    }
    if (district_id) {
      qb.andWhere('order.district_id = :district_id', { district_id });
    }
    if (branch_id) {
      const physicalOnly =
        branch_physical_only === true ||
        String(branch_physical_only).toLowerCase() === 'true';
      qb.andWhere(
        new Brackets((nested) => {
          nested
            .where('order.branch_id = :branch_id', { branch_id })
            .orWhere('order.holder_branch_id = :branch_id', { branch_id });
          if (!physicalOnly) {
            nested.orWhere('order.home_branch_id = :branch_id', { branch_id });
          }
        }),
      );
    }
    if (unbatched_only) {
      qb.andWhere('order.current_batch_id IS NULL');
    }
    if (sourceFilter === Order_source.EXTERNAL) {
      qb.andWhere('(order.source = :source OR order.external_id IS NOT NULL)', {
        source: Order_source.EXTERNAL,
      });
    } else if (sourceFilter === Order_source.INTERNAL) {
      qb.andWhere('(order.source = :source OR order.external_id IS NULL)', {
        source: Order_source.INTERNAL,
      });
    } else if (sourceFilter === Order_source.BRANCH) {
      qb.andWhere('order.source = :source', {
        source: Order_source.BRANCH,
      });
    }
    if (excludeSourceFilters.length) {
      qb.andWhere('order.source NOT IN (:...excludeSourceFilters)', {
        excludeSourceFilters,
      });
    }
    if (exclude_branch_source_except_hq) {
      this.excludeBranchSourceExceptHq(qb, branch_source_hq_branch_id);
    }
    // 6kHnNH9j: «Ombordan» filtri. Noto'g'ri qiymat — 400 (bazaga yetmaydi).
    const fulfillmentFilter = String(fulfillment_source ?? '')
      .trim()
      .toUpperCase();
    if (fulfillmentFilter) {
      if (
        !(FULFILLMENT_SOURCES as readonly string[]).includes(fulfillmentFilter)
      ) {
        this.badRequest('fulfillment_source — HQ yoki WAREHOUSE');
      }
      qb.andWhere('order.fulfillment_source = :fulfillment_source', {
        fulfillment_source: fulfillmentFilter,
      });
    }
    // VkKDSNNn: aniq ombor filtri. Noto'g'ri qiymat — 400 (bazaga yetmaydi).
    const warehouseIdFilter = String(warehouse_id ?? '').trim();
    if (warehouseIdFilter) {
      if (!isWarehouseIdParam(warehouseIdFilter)) {
        this.badRequest("warehouse_id noto'g'ri — musbat butun son");
      }
      qb.andWhere('order.warehouse_id = :warehouse_id', {
        warehouse_id: warehouseIdFilter,
      });
    }
    // VkKDSNNn: ombor TURI filtri. I2 — Markaziy ombor buyurtmasi =
    // WAREHOUSE + `home_branch_id` = HQ (yangi ustun yo'q). HQ id aniqlanmasa
    // — 503 (I3: HQ/viloyat chegarasi taxmin qilinmaydi). Parametr nomlari
    // alohida — `fulfillment_source` filtri bilan birga kelsa ustidan yozilmaydi.
    const warehouseKindFilter = normalizeWarehouseKind(warehouse_kind);
    if (warehouseKindFilter) {
      if (
        !(WAREHOUSE_KINDS as readonly string[]).includes(warehouseKindFilter)
      ) {
        this.badRequest('warehouse_kind — HQ yoki REGIONAL');
      }
      const hqBranchId = String(warehouse_hq_branch_id ?? '').trim();
      if (!hqBranchId) {
        throw new RpcException({
          statusCode: 503,
          message: "Markaziy filial aniqlanmadi — qayta urinib ko'ring",
        });
      }
      qb.andWhere('order.fulfillment_source = :warehouse_kind_source', {
        warehouse_kind_source: 'WAREHOUSE',
      });
      if (warehouseKindFilter === 'HQ') {
        qb.andWhere('order.home_branch_id = :warehouse_hq_branch_id', {
          warehouse_hq_branch_id: hqBranchId,
        });
      } else {
        qb.andWhere(
          '(order.home_branch_id IS NULL OR order.home_branch_id <> :warehouse_hq_branch_id)',
          { warehouse_hq_branch_id: hqBranchId },
        );
      }
    }
    // VkKDSNNn: marketga topshirishga tayyor ro'yxat — Markaziy ombor
    // buyurtmasi chiqariladi (topshirish uni 409 bilan rad etadi).
    if (exclude_hq_warehouse === true) {
      this.excludeHqWarehouseOrders(qb, warehouse_hq_branch_id);
    }
    if (courier) {
      qb.andWhere(
        new Brackets((nested) => {
          nested
            .where('order.operator ILIKE :courierLike', {
              courierLike: `%${courier}%`,
            })
            .orWhere('order.post_id = :courierId', { courierId: courier });
        }),
      );
    }
    const normalizedCourierIds = (courier_ids ?? [])
      .map((id) => String(id).trim())
      .filter(Boolean);
    const normalizedHolderCourierIds = (holder_courier_ids ?? [])
      .map((id) => String(id).trim())
      .filter(Boolean);
    // (9Rdi2gJF) Bekor tabida kuryer, ushlab turgan kuryer va eski pochta
    // doiralari bitta SQL OR bo'ladi; COUNT va sahifalash ham shu doirada.
    if (courier_scope === 'any') {
      if (!normalizedCourierIds.length && !normalizedHolderCourierIds.length) {
        this.badRequest('courier_scope requires a courier id');
      }
      if (
        courier_cancelled_tab &&
        (!normalizedCourierIds.length || !normalizedHolderCourierIds.length)
      ) {
        this.badRequest('courier_cancelled_tab requires both courier scopes');
      }
      qb.andWhere(
        new Brackets((nested) => {
          if (normalizedCourierIds.length) {
            nested.where('order.courier_id IN (:...courier_ids)', {
              courier_ids: normalizedCourierIds,
            });
          }
          if (normalizedHolderCourierIds.length) {
            nested.orWhere(
              'order.holder_courier_id IN (:...holder_courier_ids)',
              {
                holder_courier_ids: normalizedHolderCourierIds,
              },
            );
          }
          if (post_ids?.length) {
            nested.orWhere('order.post_id IN (:...post_ids)', { post_ids });
          }
          if (courier_post_history && normalizedCourierIds.length) {
            nested.orWhere(
              `EXISTS (
                SELECT 1 FROM "logistics_schema"."posts" courier_posts
                WHERE courier_posts.id = "order"."post_id"
                  AND courier_posts.courier_id IN (:...courier_ids)
              )`,
              { courier_ids: normalizedCourierIds },
            );
          }
        }),
      );
      if (courier_cancelled_tab) {
        qb.andWhere(
          new Brackets((nested) => {
            nested
              .where(
                `order.holder_type IS NULL AND (
                  (order.courier_id IS NULL AND order.holder_courier_id IS NULL)
                  OR order.courier_id IN (:...courier_ids)
                  OR order.holder_courier_id IN (:...holder_courier_ids)
                )`,
                {
                  courier_ids: normalizedCourierIds,
                  holder_courier_ids: normalizedHolderCourierIds,
                },
              )
              .orWhere(
                `order.holder_type NOT IN ('COURIER', 'BRANCH', 'HQ') AND (
                  order.courier_id IN (:...courier_ids)
                  OR order.holder_courier_id IN (:...holder_courier_ids)
                )`,
                {
                  courier_ids: normalizedCourierIds,
                  holder_courier_ids: normalizedHolderCourierIds,
                },
              )
              .orWhere(
                `order.holder_type = 'COURIER' AND (
                  order.courier_id IN (:...courier_ids)
                  OR order.holder_courier_id IN (:...holder_courier_ids)
                )`,
                {
                  courier_ids: normalizedCourierIds,
                  holder_courier_ids: normalizedHolderCourierIds,
                },
              );
          }),
        );
      }
    } else if (courier_ids?.length) {
      if (normalizedCourierIds.length) {
        qb.andWhere(
          new Brackets((nested) => {
            nested
              .where('order.courier_id IN (:...courier_ids)', {
                courier_ids: normalizedCourierIds,
              })
              .orWhere('order.holder_courier_id IN (:...courier_ids)', {
                courier_ids: normalizedCourierIds,
              });
            if (useCourierHistory) {
              nested.orWhere(
                `EXISTS (
                  SELECT 1
                  FROM "order_schema"."order_custody_events" courier_history
                  WHERE courier_history.order_id = "order"."id"
                    AND (
                      courier_history.from_courier_id IN (:...courier_ids)
                      OR courier_history.to_courier_id IN (:...courier_ids)
                    )
                )`,
                { courier_ids: normalizedCourierIds },
              );
            }
          }),
        );
      }
    }
    if (courier_scope !== 'any' && holder_courier_ids?.length) {
      if (normalizedHolderCourierIds.length) {
        qb.andWhere('order.holder_courier_id IN (:...holder_courier_ids)', {
          holder_courier_ids: normalizedHolderCourierIds,
        });
      }
    }
    // Sana filtri — ISH KUNI (xhiXv3w3), dashboard bilan AYNI qoida (SqVMuhKo).
    // Ilgari 'YYYY-MM-DD' UTC yarim tuni + server TZ'idagi setHours edi: prod
    // konteyner UTC'da, ya'ni "1-oktabr" Toshkentda 05:00 dan ertasi 04:59
    // gacha bo'lardi. To'liq ISO qiymat (analytics shunday yuboradi)
    // o'zgarishsiz ishlatiladi.
    const dayRange = businessDayRange(start_day, end_day);
    if (dayRange.start) {
      const startDate = dayRange.start;
      if (Number.isNaN(startDate.getTime())) {
        throw new RpcException({
          statusCode: 400,
          message: "start_day noto'g'ri sana formatida",
        });
      }
      qb.andWhere('order.createdAt >= :startDate', { startDate });
    }
    if (dayRange.end) {
      const endDate = dayRange.end;
      if (Number.isNaN(endDate.getTime())) {
        throw new RpcException({
          statusCode: 400,
          message: "end_day noto'g'ri sana formatida",
        });
      }
      qb.andWhere('order.createdAt <= :endDate', { endDate });
    }

    return qb;
  }

  /**
   * CU4zfcds — market ro'yxatlari (yangi/bekor) uchun yaratilgan sana oralig'i:
   * GET /orders bilan AYNI ish kuni qoidasi (`businessDayRange`, xhiXv3w3).
   */
  private applyCreatedDayRange(
    qb: { andWhere: (sql: string, params: Record<string, unknown>) => unknown },
    start_day?: string,
    end_day?: string,
  ) {
    const dayRange = businessDayRange(start_day, end_day);
    if (dayRange.start) {
      if (Number.isNaN(dayRange.start.getTime())) {
        throw new RpcException({
          statusCode: 400,
          message: "start_day noto'g'ri sana formatida",
        });
      }
      qb.andWhere('order.createdAt >= :startDate', {
        startDate: dayRange.start,
      });
    }
    if (dayRange.end) {
      if (Number.isNaN(dayRange.end.getTime())) {
        throw new RpcException({
          statusCode: 400,
          message: "end_day noto'g'ri sana formatida",
        });
      }
      qb.andWhere('order.createdAt <= :endDate', { endDate: dayRange.end });
    }
  }

  /**
   * CU4zfcds — market qatorlarini market nomi / telefoni bo'yicha qidirish
   * (guruhlangan ro'yxat, qatorlar kam — xotirada). Market profili topilmagan
   * qator qidiruvda chiqmaydi.
   */
  private filterMarketRowsBySearch<
    T extends { market: Record<string, any> | null },
  >(rows: T[], search?: string): T[] {
    const needle = search?.trim().toLowerCase() ?? '';
    if (!needle) return rows;
    const digits = needle.replace(/\D/g, '');
    return rows.filter((row) => {
      const m = row.market;
      if (!m) return false;
      const name = String(m.name ?? '').toLowerCase();
      if (name.includes(needle)) return true;
      if (digits.length >= 3) {
        const phone = String(m.phone_number ?? '').replace(/\D/g, '');
        if (phone.includes(digits)) return true;
      }
      return false;
    });
  }

  async findNewMarkets(
    branch_id?: string,
    exclude_branch_source = false,
    days: { start_day?: string; end_day?: string } = {},
  ) {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .select('order.market_id', 'market_id')
      .addSelect('COUNT(order.id)', 'orders_count')
      .addSelect('COALESCE(SUM(order.total_price), 0)', 'total_price_sum')
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('order.status = :status', { status: Order_status.NEW })
      .andWhere('order.current_batch_id IS NULL')
      // Rizo qopi: skanergacha yashirin hamkor posilkasi sanalmaydi.
      .andWhere(intakeVisibleSql('order'))
      .groupBy('order.market_id')
      .orderBy('orders_count', 'DESC');

    if (branch_id) {
      qb.andWhere('order.branch_id = :branch_id', { branch_id });
    }
    if (exclude_branch_source) {
      this.excludeBranchSourceExceptHq(qb, await this.loadListHqBranchId());
    }
    this.applyCreatedDayRange(qb, days.start_day, days.end_day);

    let rows: Array<{
      market_id: string;
      orders_count: string;
      total_price_sum: string;
    }>;
    try {
      rows = await qb.getRawMany();
    } catch (error) {
      this.handleDbError(error);
    }

    return rows.map((row) => ({
      market_id: row.market_id,
      orders_count: Number(row.orders_count),
      total_price_sum: Number(row.total_price_sum),
    }));
  }

  /**
   * wTu14ux7 — «Qabul va yaratish» kunlik hisobi (`GET /orders/intake-progress`):
   * market bo'yicha `waiting` (hozirgi ro'yxat — `findNewMarkets` bilan AYNI
   * shart, sanasiz) va `received` (joriy ish kunida, yoki rW9GHdyU:
   * `start_day` / `end_day` oralig'ida `new` → `received`).
   * Ta'riflar — `intake/intake-progress.ts`.
   *
   * Doira gateway'dan, `findNewMarkets` bilan AYNI: `branch_id` (filial
   * xodimi), `exclude_branch_source` (SA/admin/market — boshqa filialda
   * yaratilganlarsiz), `market_id` (market roli yoki bitta market sahifasi).
   */
  async getIntakeProgress(
    options: {
      branch_id?: string;
      exclude_branch_source?: boolean;
      market_id?: string;
      start_day?: string;
      end_day?: string;
      now?: Date;
    } = {},
  ): Promise<IntakeProgressResult> {
    const range = this.requireIntakeDayRange(options, options.now);
    const branchId = String(options.branch_id ?? '').trim() || undefined;
    const marketId = String(options.market_id ?? '').trim() || undefined;
    const excludeBranchSource = Boolean(options.exclude_branch_source);
    const hqBranchId = await this.loadListHqBranchId();

    const waitingQb = this.orderRepo
      .createQueryBuilder('order')
      .select('order.market_id', 'market_id')
      .addSelect('COUNT(order.id)', 'count')
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('order.status = :status', { status: Order_status.NEW })
      .andWhere('order.current_batch_id IS NULL')
      // Rizo qopi: `findNewMarkets` bilan AYNI — yashirin posilka kutmaydi.
      .andWhere(intakeVisibleSql('order'))
      .groupBy('order.market_id');
    if (branchId) {
      waitingQb.andWhere('order.branch_id = :branch_id', {
        branch_id: branchId,
      });
    }
    if (excludeBranchSource) {
      this.excludeBranchSourceExceptHq(waitingQb, hqBranchId);
    }
    if (marketId) {
      waitingQb.andWhere('order.market_id = :market_id', {
        market_id: marketId,
      });
    }

    const receivedQb = this.intakeReceivedQuery(range, {
      branchId,
      excludeBranchSource,
      marketId,
      hqBranchId,
    })
      .select('order.market_id', 'market_id')
      .addSelect('COUNT(order.id)', 'count')
      .addSelect('COALESCE(SUM(order.total_price), 0)', 'amount')
      .groupBy('order.market_id');

    let waitingRows: IntakeProgressRawRow[];
    let receivedRows: IntakeProgressRawRow[];
    try {
      [waitingRows, receivedRows] = await Promise.all([
        waitingQb.getRawMany<IntakeProgressRawRow>(),
        receivedQb.getRawMany<IntakeProgressRawRow>(),
      ]);
    } catch (error) {
      this.handleDbError(error);
    }

    return {
      business_day: range.business_day,
      start_day: range.start_day,
      end_day: range.end_day,
      day_start: range.start.toISOString(),
      day_end: range.end.toISOString(),
      ...mergeIntakeProgress(waitingRows, receivedRows),
    };
  }

  /** Kunlar oralig'i; noto'g'ri `start_day` / `end_day` — 400. */
  private requireIntakeDayRange(
    days: { start_day?: string; end_day?: string },
    now?: Date,
  ): IntakeDayRange {
    const at =
      now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const range = resolveIntakeDayRange(days, at);
    if ('error' in range) {
      this.badRequest(range.error);
    }
    return range;
  }

  /**
   * «Qabul qilingan» — `intake-progress` soni VA `markets/:id/received`
   * ro'yxati uchun BITTA so'rov (ikki ekran boshqa son ko'rsatmasin):
   * `order` — buyurtma, `receipt` — oraliqdagi OXIRGI qabul yozuvi
   * (`received_at`, `received_by`, `received_by_role`).
   *
   * `receipt` `order_tracking` dan boshlanadi: qism indeks
   * `IDX_order_tracking_new_received_at` (mig 258) faqat shu kunlarning qabul
   * yozuvlarini o'qiydi; har buyurtmaga bitta qator (`DISTINCT ON`), shuning
   * uchun son ham, summa ham takrorlanmaydi.
   *
   * Doira qabul qilingan JOY bo'yicha (`INTAKE_RECEIVED_BRANCH_SQL`):
   * `branch_id` buyurtma yo'lga chiqqanda o'zgaradi.
   */
  private intakeReceivedQuery(
    range: IntakeDayRange,
    scope: {
      branchId?: string;
      excludeBranchSource: boolean;
      marketId?: string;
      hqBranchId: string | null;
    },
  ): SelectQueryBuilder<Order> {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .innerJoin(
        (sub) =>
          sub
            .select('t.order_id', 'order_id')
            .addSelect('t.created_at', 'received_at')
            .addSelect('t.changed_by', 'received_by')
            .addSelect('t.changed_by_role', 'received_by_role')
            .distinctOn(['t.order_id'])
            .from(OrderTracking, 't')
            .where('t.from_status = :intakeFrom')
            .andWhere('t.to_status = :intakeTo')
            .andWhere('t.created_at >= :intakeStart')
            .andWhere('t.created_at <= :intakeEnd')
            .andWhere(
              '(t.action IS NULL OR t.action NOT IN (:...intakeExcludedActions))',
            )
            .orderBy('t.order_id', 'ASC')
            .addOrderBy('t.created_at', 'DESC')
            .addOrderBy('t.id', 'DESC'),
        'receipt',
        'receipt.order_id = order.id',
      )
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      // Qabuli qaytarilib yana «Yangi» bo'lgani — faqat `waiting` da.
      .andWhere('order.status != :pendingStatus', {
        pendingStatus: Order_status.NEW,
      })
      .setParameters({
        intakeFrom: Order_status.NEW,
        intakeTo: Order_status.RECEIVED,
        intakeStart: range.start,
        intakeEnd: range.end,
        intakeExcludedActions: [...INTAKE_PROGRESS_EXCLUDED_ACTIONS],
      });

    if (scope.branchId) {
      qb.andWhere(`${INTAKE_RECEIVED_BRANCH_SQL} = :branch_id`, {
        branch_id: scope.branchId,
        intake_hq_branch_id: scope.hqBranchId,
      });
    }
    if (scope.excludeBranchSource) {
      // `excludeBranchSourceExceptHq` bilan AYNI qoida, qabul joyi bo'yicha.
      // HQ id noma'lum — filialda yaratilganlarning hammasi chiqariladi.
      qb.andWhere(
        `(order.source != :branch_source_excluded OR ${INTAKE_RECEIVED_BRANCH_SQL} = CAST(:intake_hq_branch_id AS bigint))`,
        {
          branch_source_excluded: Order_source.BRANCH,
          intake_hq_branch_id: scope.hqBranchId,
        },
      );
    }
    if (scope.marketId) {
      qb.andWhere('order.market_id = :market_id', {
        market_id: scope.marketId,
      });
    }
    return qb;
  }

  /**
   * rW9GHdyU — «Qabul qilingan» tabi (`GET /orders/markets/:id/received`):
   * marketdan tanlangan ish kunlarida qabul qilingan buyurtmalar, eng oxirgi
   * qabul tepada. Doira va shart — `getIntakeProgress` ning `received` i bilan
   * bitta so'rov. Mijoz, tuman va xodim ismi — bitta sahifa uchun parallel
   * RPC; biri kelmasa ro'yxat nomsiz qaytadi (yiqilmaydi).
   */
  async findIntakeReceivedByMarket(options: {
    market_id: string;
    branch_id?: string;
    exclude_branch_source?: boolean;
    start_day?: string;
    end_day?: string;
    page?: number;
    limit?: number;
    now?: Date;
  }): Promise<IntakeReceivedResult> {
    const marketId = String(options.market_id ?? '').trim();
    if (!/^\d{1,19}$/.test(marketId)) {
      this.badRequest("market_id noto'g'ri");
    }
    const range = this.requireIntakeDayRange(options, options.now);
    const page = Math.max(1, Math.floor(Number(options.page) || 1));
    const limit = Math.min(
      INTAKE_RECEIVED_MAX_LIMIT,
      Math.max(
        1,
        Math.floor(Number(options.limit) || INTAKE_RECEIVED_DEFAULT_LIMIT),
      ),
    );
    const base = this.intakeReceivedQuery(range, {
      branchId: String(options.branch_id ?? '').trim() || undefined,
      excludeBranchSource: Boolean(options.exclude_branch_source),
      marketId,
      hqBranchId: await this.loadListHqBranchId(),
    });

    let totalsRow: { orders?: unknown; amount?: unknown } | undefined;
    let rows: IntakeReceivedRawRow[];
    try {
      [totalsRow, rows] = await Promise.all([
        base
          .clone()
          .select('COUNT(order.id)', 'orders')
          .addSelect('COALESCE(SUM(order.total_price), 0)', 'amount')
          .getRawOne<{ orders?: unknown; amount?: unknown }>(),
        base
          .clone()
          .select('order.id', 'id')
          .addSelect('order.market_id', 'market_id')
          .addSelect('order.status', 'status')
          .addSelect(
            'order.returned_to_warehouse_at',
            'returned_to_warehouse_at',
          )
          .addSelect('order.total_price', 'total_price')
          .addSelect('order.product_quantity', 'product_quantity')
          .addSelect('order.where_deliver', 'where_deliver')
          .addSelect('order.customer_id', 'customer_id')
          .addSelect('order.district_id', 'district_id')
          .addSelect('order.region_id', 'region_id')
          .addSelect('receipt.received_at', 'received_at')
          .addSelect('receipt.received_by', 'received_by')
          .addSelect('receipt.received_by_role', 'received_by_role')
          .orderBy('received_at', 'DESC')
          .addOrderBy('order.id', 'DESC')
          .offset((page - 1) * limit)
          .limit(limit)
          .getRawMany<IntakeReceivedRawRow>(),
      ]);
    } catch (error) {
      this.handleDbError(error);
    }

    const total = Math.trunc(toIntakeAmount(totalsRow?.orders));
    return {
      market_id: marketId,
      business_day: range.business_day,
      start_day: range.start_day,
      end_day: range.end_day,
      data: await this.enrichIntakeReceived(rows),
      total,
      page,
      limit,
      totals: { orders: total, amount: toIntakeAmount(totalsRow?.amount) },
    };
  }

  private async enrichIntakeReceived(
    rows: IntakeReceivedRawRow[],
  ): Promise<IntakeReceivedOrder[]> {
    if (!rows.length) return [];
    type NamedRow = { id?: unknown; [key: string]: unknown };
    const idOf = (value: unknown): string | null => {
      const id =
        typeof value === 'string' || typeof value === 'number'
          ? String(value).trim()
          : '';
      return /^\d+$/.test(id) && id !== '0' ? id : null;
    };
    const text = (value: unknown): string | null =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    const byIds = async (
      client: ClientProxy,
      cmd: string,
      ids: Array<string | null>,
    ): Promise<Map<string, NamedRow>> => {
      const unique = [...new Set(ids.filter((id): id is string => !!id))];
      if (!unique.length) return new Map();
      const response = await rmqSend<{ data?: NamedRow[] }>(
        client,
        { cmd },
        { ids: unique },
        { timeoutMs: 3000, retries: 0 },
      ).catch(() => ({ data: [] as NamedRow[] }));
      return new Map(
        (Array.isArray(response?.data) ? response.data : []).map((row) => [
          String(row.id),
          row,
        ]),
      );
    };
    const [customers, districts, regions, users] = await Promise.all([
      byIds(
        this.identityClient,
        'identity.customer.find_by_ids',
        rows.map((row) => idOf(row.customer_id)),
      ),
      byIds(
        this.logisticsClient,
        'logistics.district.find_by_ids',
        rows.map((row) => idOf(row.district_id)),
      ),
      byIds(
        this.logisticsClient,
        'logistics.region.find_by_ids',
        rows.map((row) => idOf(row.region_id)),
      ),
      // Faqat `{ id, name, role }` — xodim telefoni yo'q (market ham ko'radi);
      // ishdan ketgan xodim ham ismli qaytadi.
      byIds(
        this.identityClient,
        USER_SUMMARY_BY_IDS_PATTERN,
        rows.map((row) => idOf(row.received_by)),
      ),
    ]);
    const named = (map: Map<string, NamedRow>, value: unknown) => {
      const id = idOf(value);
      return id ? { id, name: text(map.get(id)?.name) } : null;
    };

    return rows.map((row) => {
      const customer = named(customers, row.customer_id);
      const receiver = named(users, row.received_by);
      return {
        id: String(row.id),
        order_number: this.formatOrderNumber(row.id),
        market_id: idOf(row.market_id),
        status: row.status,
        display_status: resolveOrderDisplayStatus(
          row.status,
          row.returned_to_warehouse_at,
        ),
        returned_to_warehouse_at: row.returned_to_warehouse_at ?? null,
        total_price: toIntakeAmount(row.total_price),
        product_quantity: toIntakeAmount(row.product_quantity),
        where_deliver: row.where_deliver ?? null,
        customer: customer
          ? {
              ...customer,
              phone_number: text(customers.get(customer.id)?.phone_number),
            }
          : null,
        district: named(districts, row.district_id),
        region: named(regions, row.region_id),
        received_at: new Date(row.received_at).toISOString(),
        received_by: receiver
          ? {
              ...receiver,
              role:
                text(users.get(receiver.id)?.role) ??
                text(row.received_by_role),
            }
          : null,
      };
    });
  }

  async findNewOrdersByMarket(
    market_id: string,
    branch_id?: string,
    exclude_branch_source = false,
    days: { start_day?: string; end_day?: string } = {},
  ) {
    return this.findAll({
      market_id,
      branch_id,
      status: Order_status.NEW,
      unbatched_only: true,
      ...(exclude_branch_source
        ? { exclude_branch_source_except_hq: true }
        : {}),
      ...(days.start_day ? { start_day: days.start_day } : {}),
      ...(days.end_day ? { end_day: days.end_day } : {}),
      disable_pagination: true,
    });
  }

  async findCancelledMarkets(options: {
    market_id?: string;
    branch_id?: string;
    holder_type?: OrderHolderType;
    exclude_branch_source?: boolean;
    start_day?: string;
    end_day?: string;
  }) {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .select('order.market_id', 'market_id')
      .addSelect('COUNT(order.id)', 'orders_count')
      .addSelect('COALESCE(SUM(order.total_price), 0)', 'total_price_sum')
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('order.status IN (:...statuses)', {
        statuses: [Order_status.CANCELLED],
      })
      .andWhere('order.canceled_post_id IS NULL')
      // Rizo qopi: qabul qilinmagan hamkor posilkasini hamkor bekor qilsa ham
      // u yashirin qoladi — topshirishga tayyor bekorlarda sanalmaydi.
      .andWhere(intakeVisibleSql('order'))
      .groupBy('order.market_id')
      .orderBy('orders_count', 'DESC');

    if (options.market_id) {
      qb.andWhere('order.market_id = :market_id', {
        market_id: options.market_id,
      });
    }
    if (options.holder_type) {
      qb.andWhere('order.holder_type = :holder_type', {
        holder_type: options.holder_type,
      });
    }
    if (options.branch_id) {
      qb.andWhere('order.holder_branch_id = :branch_id', {
        branch_id: options.branch_id,
      });
    }
    if (options.exclude_branch_source) {
      qb.andWhere('order.source != :branch_source', {
        branch_source: Order_source.BRANCH,
      });
    }
    // VkKDSNNn: topshirishga tayyor ro'yxat (`findCancelledOrdersByMarket`)
    // bilan AYNI — Markaziy ombor buyurtmasi sanalmaydi.
    this.excludeHqWarehouseOrders(qb, await this.loadListHqBranchId());
    this.applyCreatedDayRange(qb, options.start_day, options.end_day);

    let rows: Array<{
      market_id: string;
      orders_count: string;
      total_price_sum: string;
    }>;
    try {
      rows = await qb.getRawMany();
    } catch (error) {
      this.handleDbError(error);
    }

    return rows.map((row) => ({
      market_id: row.market_id,
      orders_count: Number(row.orders_count),
      total_price_sum: Number(row.total_price_sum),
    }));
  }

  async findCancelledOrdersByMarket(
    market_id: string,
    options: {
      branch_id?: string;
      holder_type?: OrderHolderType;
      exclude_branch_source?: boolean;
      /** M0EPcJVf (BG3) — market o'z bekorlarini bosqich bo'yicha (gateway faqat market roliga beradi). */
      stages?: CancelReturnStage[];
      start_day?: string;
      end_day?: string;
    },
  ) {
    // RMQ payload — tip kafolat emas: noma'lum bosqich 400 (SQL'ga yetmaydi).
    const parsedStages = parseCancelReturnStages(options.stages);
    if (parsedStages.invalid.length) {
      this.badRequest(
        `stage noto'g'ri: ${parsedStages.invalid.join(', ')} (ruxsat: ${CANCEL_RETURN_STAGES.join(', ')})`,
      );
    }
    if (parsedStages.stages) {
      // Bosqich so'ralsa — HQ/filial va «pochtaga biriktirilmagan» cheklovlarisiz,
      // faqat shu marketning shu bosqichdagi buyurtmalari (yo'lda/topshirilgan ham).
      return this.findAll({
        market_id,
        cancel_stages: parsedStages.stages,
        handover_start_day: options.start_day,
        handover_end_day: options.end_day,
        disable_pagination: true,
      });
    }
    return this.findAll({
      market_id,
      branch_id: options.branch_id,
      status: Order_status.CANCELLED,
      holder_type: options.holder_type,
      canceled_post_unassigned: true,
      ...(options.exclude_branch_source
        ? { exclude_sources: [Order_source.BRANCH] }
        : {}),
      // VkKDSNNn: Markaziy ombor buyurtmasi marketga topshirilmaydi (409) —
      // topshirishga tayyor ro'yxatda ham ko'rsatilmaydi.
      exclude_hq_warehouse: true,
      disable_pagination: true,
    });
  }

  async findAllExternal(query: {
    market_id?: string;
    branch_id?: string;
    status?: Order_status | Order_status[] | string | string[];
    start_day?: string;
    end_day?: string;
    fetch_all?: boolean | string;
    page?: number;
    limit?: number;
  }) {
    /**
     * ⚠️ ENRICH YO'LI (DL6FCdrh). Ilgari `findAll` chaqirilardi — u mijoz va
     * tuman relationlarini JOIN qilmaydi, natijada skanerlash ekranida mijoz
     * ismi va tumani '—' bo'lib qolardi (faqat xom customer_id/district_id
     * qaytardi). `findAllEnriched` mijoz (identity) + tuman ma'lumotini
     * qo'shadi — oddiy /orders sahifasi ishlatadigan AYNI yo'l.
     */
    const result = await this.findAllEnriched({
      ...query,
      source: Order_source.EXTERNAL,
      // PEc4BjVX: skan ekrani butun qopni oladi (gateway limit=200 ga ruxsat beradi).
      max_limit: EXTERNAL_LIST_MAX_LIMIT,
    });

    /**
     * Sm3LZ6EN — sahifada uchragan har qop uchun keldi soni. Doira FAQAT
     * market + filial: status, sana va sahifa sonni kesmasligi shart.
     */
    let batches: ExternalBatchCount[] = [];
    try {
      batches = await countExternalBatches(
        this.orderRepo,
        uniqueBatchTokens(result.data),
        { market_id: query.market_id, branch_id: query.branch_id },
        // Rizo qopi: son ro'yxat bilan AYNI doirada — yashirin a'zo sanalmaydi.
        { visibleOnly: true },
      );
    } catch (error) {
      this.handleDbError(error);
    }
    return { ...result, meta: { batches } };
  }

  /**
   * 0d11ewk7 — kuryer tablari badge'i: «Kutilayotgan» / «Hammasi» /
   * «Bekor qilingan» sonlari BITTA so'rovda.
   *
   * ⚠️ Sonlar ro'yxat bilan AYNAN bir xil bo'lishi shart — shuning uchun
   * alohida COUNT SQL yozilmadi: har tab gateway'dagi GET
   * /orders/courier/orders yuboradigan AYNI `findAll` so'rovi bilan
   * (limit 1) sanaladi, `total` — o'sha `countQb.getCount()`:
   * - waiting   — post_ids + status WAITING;
   * - all       — post_ids, CREATED/NEW/RECEIVED/ON_THE_ROAD dan tashqari;
   *   (6qypMFeT: ikkalasida ham kuryer skan bilan olgan posilka bor);
   * - cancelled — findCourierCancelledRows doirasi (9Rdi2gJF: kuryer /
   *   ushlab turgan kuryer / eski pochta, courier_cancelled_tab).
   * Pochtasi yo'q kuryer: waiting/all = 0 (ro'yxat ham bo'sh), cancelled —
   * baribir sanaladi (bekor tabi post_ids ga bog'liq emas).
   */
  async courierOrderCounts(payload: {
    courier_id?: string;
    post_ids?: string[];
  }): Promise<{ waiting: number; all: number; cancelled: number }> {
    const courierId = String(payload?.courier_id ?? '').trim();
    if (!/^\d+$/.test(courierId) || courierId === '0') {
      this.badRequest("courier_id noto'g'ri");
    }
    const postIds = [
      ...new Set(
        (Array.isArray(payload?.post_ids) ? payload.post_ids : [])
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    ];
    const countOf = async (query: Parameters<typeof this.findAll>[0]) =>
      Number((await this.findAll({ ...query, page: 1, limit: 1 })).total ?? 0);

    // aLx7Di99: waiting / all — ro'yxat bilan AYNI ta'rif (`courierPostOrdersQuery`).
    const [waiting, all, cancelled] = await Promise.all([
      postIds.length
        ? countOf(
            courierPostOrdersQuery(postIds, [Order_status.WAITING], courierId),
          )
        : 0,
      postIds.length
        ? countOf(courierPostOrdersQuery(postIds, undefined, courierId))
        : 0,
      countOf({
        status: [Order_status.CANCELLED],
        courier_ids: [courierId],
        holder_courier_ids: [courierId],
        courier_scope: 'any',
        courier_post_history: true,
        courier_cancelled_tab: true,
      }),
    ]);
    return { waiting, all, cancelled };
  }

  /**
   * Pochtalardagi buyurtmalar soni va summasi — hamma pochta uchun BITTA
   * `GROUP BY` (2026-12-19). Ilgari «Rad etilgan» ro'yxati har pochta uchun
   * buyurtmalarini to'liq o'qirdi: bittasi kechiksa butun ro'yxat ochilmasdi.
   * `kind: 'canceled'` — bekor pochta (`canceled_post_id`, hali qabul
   * qilinmaganlari), `'post'` — oddiy pochta (`post_id`), `'on_the_road'` —
   * oddiy pochtada hali yo'lda turganlari (qabul qilinmagan qoldiq). Doira
   * `findAll` bilan bir xil (o'chirilgan va yashirin hamkor posilkasi
   * sanalmaydi).
   */
  async postOrderTotals(payload: {
    kind?: 'post' | 'canceled' | 'on_the_road';
    post_ids?: unknown;
  }): Promise<Array<{ post_id: string; count: number; total: number }>> {
    const postIds = [
      ...new Set(
        (Array.isArray(payload?.post_ids)
          ? (payload.post_ids as unknown[])
          : []
        )
          .map((id) =>
            typeof id === 'string' || typeof id === 'number'
              ? String(id).trim()
              : '',
          )
          .filter((id) => /^\d{1,19}$/.test(id)),
      ),
    ].slice(0, POST_TOTALS_MAX_POSTS);
    if (!postIds.length) return [];
    const canceled = payload?.kind === 'canceled';
    const column = canceled ? 'order.canceled_post_id' : 'order.post_id';
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .select(column, 'post_id')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(order.total_price), 0)', 'total')
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere(intakeVisibleSql('order'))
      .andWhere(`${column} IN (:...postIds)`, { postIds });
    if (canceled || payload?.kind === 'on_the_road') {
      qb.andWhere('order.status = :status', {
        status: canceled
          ? Order_status.CANCELLED_SENT
          : Order_status.ON_THE_ROAD,
      });
    }
    try {
      const rows = await qb
        .groupBy(column)
        .getRawMany<{ post_id: string; count: string; total: string }>();
      return rows.map((row) => ({
        post_id: String(row.post_id),
        count: Number(row.count) || 0,
        total: Number(row.total) || 0,
      }));
    } catch (error) {
      this.handleDbError(error);
    }
  }

  /**
   * GaBIPi3Z — GET /orders/status-counts: holat tablari sonlari BITTA
   * `GROUP BY status` so'rovida. Filtr qurilmasi `findAll` bilan AYNI
   * (`buildOrderListQuery` + `resolveListSearch`) — tab soni ro'yxat
   * `total`idan farq qilmaydi. Join yo'q (oddiy COUNT, Scale 1 izohi).
   *  - `query` — gateway `resolveOrderListRequest` natijasi (holat filtrisiz);
   *  - `cancelled_query` — «Bekor qilingan» tabi alohida doirada bo'lsa
   *    (filial/HQ inventari, kuryer bekor tabi) shu tabning o'z so'rovi;
   *  - `new_incoming` — «Qabul va yaratish» badge'i: `findNewMarkets` bilan
   *    AYNI shart (NEW + partiyasiz, filial xodimi — `branch_id`, boshqalar —
   *    `source != branch`, market — o'z id'si).
   */
  async statusCounts(payload: {
    query?: OrderListQuery & { search?: string };
    cancelled_query?: (OrderListQuery & { search?: string }) | null;
    /**
     * «Marketga topshirildi» tabi (ega 2026-11-10): GET /orders `cancel_stage=market`
     * bilan AYNI so'rov (gateway quradi) — alohida COUNT. Yo'q bo'lsa `null`.
     */
    returned_to_market_query?: (OrderListQuery & { search?: string }) | null;
    new_incoming?: {
      branch_id?: string;
      exclude_branch_source?: boolean;
      market_id?: string;
    } | null;
  }): Promise<{
    by_status: Record<string, number>;
    total: number;
    cancelled: number | null;
    returned_to_market: number | null;
    new_incoming: number | null;
    search_truncated: boolean;
  }> {
    const listQuery = async (input: OrderListQuery & { search?: string }) => {
      const raw = await this.resolveCashHandover(input ?? {});
      const { search, ...rest } = raw ?? {};
      const resolved = await this.resolveListSearch(search);
      if (resolved.empty) {
        return { qb: null, search_truncated: resolved.search_truncated };
      }
      // VkKDSNNn: `findAll` bilan AYNI — HQ id faqat `warehouse_kind` bilan.
      const warehouseScope = this.wantsWarehouseKindFilter(rest)
        ? { warehouse_hq_branch_id: await this.loadListHqBranchId() }
        : {};
      return {
        qb: this.buildOrderListQuery({
          ...rest,
          customer_ids: resolved.customer_ids,
          search_order_ids: resolved.search_order_ids,
          search_extra_digits: resolved.search_extra_digits,
          ...warehouseScope,
        }),
        search_truncated: resolved.search_truncated,
      };
    };

    const byStatusTask = (async () => {
      const { qb, search_truncated } = await listQuery(payload?.query ?? {});
      if (!qb) return { rows: [], search_truncated };
      // Ega 2026-12-16: omborga qaytganlar alohida kalitda
      // (`returned_to_warehouse`); `returned_to_market` — ularsiz. Qiymatlar
      // enum doimiylari (foydalanuvchi kiritmasi emas).
      // Xom ifodada alias o'zi qo'shtirnoqlanmaydi (`order` — kalit so'z).
      const displayStatus = `CASE WHEN "order"."status" = '${Order_status.RETURNED_TO_MARKET}' AND "order"."returned_to_warehouse_at" IS NOT NULL THEN '${ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE}' ELSE "order"."status"::text END`;
      const rows: Array<{ status: string; count: string }> = await qb
        .select(displayStatus, 'status')
        .addSelect('COUNT(*)', 'count')
        .groupBy(displayStatus)
        .getRawMany();
      return { rows, search_truncated };
    })();
    const cancelledTask = payload?.cancelled_query
      ? (async () => {
          const { qb } = await listQuery(payload.cancelled_query!);
          return qb ? qb.getCount() : 0;
        })()
      : Promise.resolve(null);
    const returnedToMarketTask = payload?.returned_to_market_query
      ? (async () => {
          const { qb } = await listQuery(payload.returned_to_market_query!);
          return qb ? qb.getCount() : 0;
        })()
      : Promise.resolve(null);
    const newIncomingTask = payload?.new_incoming
      ? (async () => {
          const scope = payload.new_incoming!;
          const qb = this.orderRepo
            .createQueryBuilder('order')
            .where('order.isDeleted = :isDeleted', { isDeleted: false })
            .andWhere('order.status = :status', { status: Order_status.NEW })
            .andWhere('order.current_batch_id IS NULL')
            // Rizo qopi: `findNewMarkets` bilan AYNI.
            .andWhere(intakeVisibleSql('order'));
          if (scope.branch_id) {
            qb.andWhere('order.branch_id = :branch_id', {
              branch_id: scope.branch_id,
            });
          }
          if (scope.exclude_branch_source) {
            this.excludeBranchSourceExceptHq(
              qb,
              await this.loadListHqBranchId(),
            );
          }
          if (scope.market_id) {
            qb.andWhere('order.market_id = :market_id', {
              market_id: scope.market_id,
            });
          }
          return qb.getCount();
        })()
      : Promise.resolve(null);

    let byStatus: Awaited<typeof byStatusTask>;
    let cancelled: number | null;
    let returnedToMarket: number | null;
    let newIncoming: number | null;
    try {
      [byStatus, cancelled, returnedToMarket, newIncoming] = await Promise.all([
        byStatusTask,
        cancelledTask,
        returnedToMarketTask,
        newIncomingTask,
      ]);
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.handleDbError(error);
    }

    const by_status: Record<string, number> = {};
    let total = 0;
    for (const row of byStatus.rows) {
      const count = Number(row.count) || 0;
      if (!row.status || count <= 0) continue;
      by_status[row.status] = (by_status[row.status] ?? 0) + count;
      total += count;
    }
    return {
      by_status,
      total,
      cancelled: cancelled === null ? null : Number(cancelled) || 0,
      returned_to_market:
        returnedToMarket === null ? null : Number(returnedToMarket) || 0,
      new_incoming: newIncoming === null ? null : Number(newIncoming) || 0,
      search_truncated: byStatus.search_truncated,
    };
  }

  async findById(id: string, requester?: OrderLookupRequester | null) {
    let order: Order | null;
    try {
      order = await this.orderRepo.findOne({
        where: { id, isDeleted: false },
        relations: { items: true, branch: true },
      });
    } catch (error) {
      this.handleDbError(error);
    }
    // (3ZfiXuaW #3 / 5i3UZjiF #4) `requester` berilsa doira SERVER tomonda:
    // doiradan tashqari buyurtma "topilmadi" (mavjudligi ham oshkor emas).
    // Rizo qopi (ega 2026-12-09): so'rovchili (bot / foydalanuvchi) o'qishda
    // skanergacha yashirin hamkor posilkasi «topilmadi». So'rovchisiz ichki
    // chaqiruvlar (Partner API o'qishi, hamkor bekor qilishi, skan) uni
    // BARIBIR oladi.
    if (
      !order ||
      (requester &&
        (order.intake_hidden === true || !orderVisibleTo(order, requester)))
    ) {
      this.notFound(`Buyurtma ${formatOrderRef(id)} topilmadi`);
    }
    return order;
  }

  /**
   * Dalil faylining EGASINI topadi (audit S5).
   *
   * ⚠️ NEGA KERAK. Fayl kaliti — o'zi bir "bearer" imkoniyat: kalitni bilgan
   * har kim signed URL so'ray olardi. Himoya faqat prefiks + rol evristikasi
   * edi, ya'ni bitta market boshqa marketning moliyaviy dalilini, bitta
   * kuryer boshqa kuryerning isbotini bemalol ochishi mumkin edi — rol
   * "market"/"courier" bo'lishining o'zi yetarli edi.
   *
   * Haqiqiy egalik munosabati allaqachon bazada bor: dalil fayllari
   * buyurtmaning `proof_files` ro'yxatida saqlanadi. Shu bois yangi jadval
   * kerak emas — kalit bo'yicha buyurtmani topib, so'rovchi o'sha buyurtmani
   * ko'rish huquqiga egami degan savolga javob beriladi.
   */
  async findOwnerByProofFile(key: string) {
    const objectKey = String(key ?? '').trim();
    if (!objectKey) {
      return successRes(null, 200, 'Proof file owner');
    }

    const order = await this.orderRepo
      .createQueryBuilder('order')
      .select([
        'order.id',
        'order.market_id',
        'order.courier_id',
        'order.holder_courier_id',
        'order.branch_id',
        'order.holder_branch_id',
        'order.home_branch_id',
      ])
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('order.proof_files @> :key::jsonb', {
        key: JSON.stringify([objectKey]),
      })
      .getOne();

    return successRes(
      order
        ? {
            order_id: String(order.id),
            market_id: order.market_id ? String(order.market_id) : null,
            courier_id: order.courier_id ? String(order.courier_id) : null,
            holder_courier_id: order.holder_courier_id
              ? String(order.holder_courier_id)
              : null,
            branch_id: order.branch_id ? String(order.branch_id) : null,
            holder_branch_id: order.holder_branch_id
              ? String(order.holder_branch_id)
              : null,
            home_branch_id: order.home_branch_id
              ? String(order.home_branch_id)
              : null,
          }
        : null,
      200,
      'Proof file owner',
    );
  }

  /**
   * oNAE3LW9 — hududni o'chirishdan OLDIN: shu tuman/viloyatga ishora qilgan
   * buyurtmalar soni. Buyurtmalar boshqa sxemada (FK yo'q) — ilgari tuman
   * o'chsa `order.district_id` mavjud bo'lmagan ID ga ishora qilib qolardi va
   * hudud kesimidagi hisobotlar buzilardi.
   *
   * oNAE3LW9 (2026-10-09 prod, 2-tur): `orders` — faqat O'CHIRILMAGAN
   * buyurtmalar (`is_deleted = false` VA `deleted_at IS NULL`), himoya faqat
   * shularga qaraydi. Ilgari o'chirilganlar ham sanalardi: TEST buyurtma
   * o'chirilgandan keyin ham tuman "1 ta buyurtma bor" deb 400 qaytarardi,
   * vaholanki o'chirilgan buyurtmani foydalanuvchi ko'rmaydi (404), ko'chira
   * olmaydi, hisobotlar ham uni sanamaydi (`order-analytics` —
   * `isDeleted = false`) — tumanni o'chirishning iloji qolmasdi.
   * O'chirilganlar alohida `deleted_orders` da qaytadi: logistics ularni
   * birlashtirishda ham ko'chiradi (`reassignDistrict`) va tasdiqlashda
   * (A bo'sh, B = eski B + ko'chgan) hisobga oladi. Ikkala son BITTA
   * so'rovda — bir xil holat ustida — olinadi.
   */
  async countGeoUsage(input: { district_id?: string; region_id?: string }) {
    const districtId = String(input?.district_id ?? '').trim();
    const regionId = String(input?.region_id ?? '').trim();
    if (!districtId && !regionId) {
      this.badRequest('district_id yoki region_id majburiy');
    }
    // `withDeleted` — `deleted_at` qo'yilgan qatorlar TypeORM tomonidan
    // avtomatik chiqarib tashlanmasin: ular `deleted_orders` da sanaladi.
    const qb = this.orderRepo
      .createQueryBuilder('o')
      .withDeleted()
      .select(`COUNT(*) FILTER (WHERE ${GEO_LIVE_ORDER})`, 'live')
      .addSelect(`COUNT(*) FILTER (WHERE NOT (${GEO_LIVE_ORDER}))`, 'deleted');
    if (districtId) {
      qb.where('o.district_id = :districtId', { districtId });
    } else {
      qb.where('o.region_id = :regionId', { regionId });
    }
    const orderCounts = await qb.getRawOne<GeoCountRow>();
    // oNAE3LW9: filiallararo jo'natmalar ham viloyatga bog'langan
    // (`branch_transfer_batches.target_region_id`, shu sxemada, FK yo'q) —
    // viloyat o'chsa ular ham mavjud bo'lmagan ID ga ishora qilib qolardi.
    // Tumanga bog'lanmagan (district ustuni yo'q) — tuman so'rovida 0.
    // O'chirilgan (is_deleted) jo'natmalar himoyada sanalmaydi — alohida.
    const batchCounts: GeoCountRow | undefined =
      !districtId && regionId
        ? await this.transferBatchRepo
            .createQueryBuilder('b')
            .select('COUNT(*) FILTER (WHERE b.is_deleted = false)', 'live')
            .addSelect('COUNT(*) FILTER (WHERE b.is_deleted = true)', 'deleted')
            .where('b.target_region_id = :regionId', { regionId })
            .getRawOne<GeoCountRow>()
        : undefined;
    return successRes(
      {
        district_id: districtId || null,
        region_id: regionId || null,
        orders: Number(orderCounts?.live ?? 0),
        deleted_orders: Number(orderCounts?.deleted ?? 0),
        transfer_batches: Number(batchCounts?.live ?? 0),
        deleted_transfer_batches: Number(batchCounts?.deleted ?? 0),
      },
      200,
      'Geo usage',
    );
  }

  /**
   * oNAE3LW9 — tumanlarni birlashtirish (logistics `mergeDistricts`):
   * buyurtmalar A → B tumaniga (va B ning viloyatiga). O'chirilganlari ham
   * (`is_deleted` / `deleted_at`) — `countGeoUsage` ning `orders` +
   * `deleted_orders` jamiga mos (oNAE3LW9 prod 2-tur).
   *
   * ID rejimi (`ids`): faqat shu qatorlar va faqat hali A da turganlari —
   * logistics KOMPENSATSIYASI (B → A); `restore_regions` bilan `region_id`
   * ham qator bo'yicha AYNAN eski qiymatiga qaytadi.
   *
   * BITTA tranzaksiyada: qatorlar `FOR UPDATE` bilan qulflanib ID va ESKI
   * `region_id` olinadi, so'ng aynan shu ID'lar yangilanadi. Javobdagi `ids`
   * + `previous_regions` bo'yicha logistics keyingi bosqich yiqilsa AYNAN
   * shu qatorlarni A ga qaytaradi (servislararo umumiy tranzaksiya yo'q).
   * `deadline_at` dan keyin ko'chirish bajarilmaydi (kech ko'chish yo'q).
   */
  async reassignDistrict(input: GeoReassignInput) {
    const req = parseGeoReassignInput(input);
    assertGeoDeadline(req.deadlineAt);
    let rows: Array<{ id: string; region_id: string | null; live?: unknown }>;
    try {
      rows = await this.orderRepo.manager.transaction(async (manager) => {
        if (req.ids && !req.ids.length) return [];
        // oNAE3LW9 (prod 2-tur): O'CHIRILGAN buyurtmalar ham ko'chadi — A
        // o'chgandan keyin ular mavjud bo'lmagan `district_id` ga ishora
        // qilib qolmasin. `is_deleted` lilar avvaldan ko'chardi, lekin
        // `deleted_at` lilarni TypeORM SELECT dan avtomatik chiqarardi —
        // `withDeleted` bo'lmasa ular A da yetim qolardi (logistics sanog'i
        // ham ularni ko'rmagani uchun tekshiruv buni ushlamasdi).
        const select = manager
          .getRepository(Order)
          .createQueryBuilder('t')
          .withDeleted()
          .select('t.id', 'id')
          .addSelect('t.region_id', 'region_id')
          // (vsmpTweI) tirikmi — `moved_live` uchun.
          .addSelect('(t.is_deleted = false AND t.deleted_at IS NULL)', 'live')
          .where('t.district_id = :from', { from: req.from });
        if (req.ids) {
          select.andWhere('t.id = ANY(:ids)', { ids: req.ids });
        }
        const locked = await select.setLock('pessimistic_write').getRawMany<{
          id: string;
          region_id: string | null;
          live: unknown;
        }>();
        const ids = locked.map((row) => String(row.id));
        if (!ids.length) return locked;
        await manager
          .createQueryBuilder()
          .update(Order)
          .set(
            req.toRegionId
              ? { district_id: req.to, region_id: req.toRegionId }
              : { district_id: req.to },
          )
          .where('id = ANY(:ids)', { ids })
          .execute();
        const movedSet = new Set(ids);
        for (const group of req.restoreRegions) {
          const groupIds = group.ids.filter((id) => movedSet.has(id));
          if (!groupIds.length) continue;
          await manager
            .createQueryBuilder()
            .update(Order)
            .set({ region_id: group.region_id })
            .where('id = ANY(:ids)', { ids: groupIds })
            .execute();
        }
        // Muddat COMMIT'dan OLDIN yana: logistics voz kechgan bo'lsa — rollback.
        assertGeoDeadline(req.deadlineAt);
        return locked;
      });
    } catch (error) {
      if (error instanceof RpcException) throw error;
      // Kutilmagan (DB) xato RpcException'ga o'raladi: aks holda RMQ xabarni
      // QAYTA navbatga qo'yadi va logistics kompensatsiya qilgandan keyin
      // ko'chirish takror bajarilib qolishi mumkin edi.
      throw new RpcException(
        errorRes(
          `Tuman bo'yicha ko'chirib bo'lmadi: ${
            error instanceof Error ? error.message : String(error)
          }`,
          503,
        ),
      );
    }
    return successRes(geoReassignResult(req, rows), 200, 'Orders reassigned');
  }

  /**
   * Check whether a branch is safe to soft-delete from order-service's perspective:
   * counts active (non-closed) orders and active transfer batches that reference it.
   * branch-service consults this before allowing deleteBranch to proceed.
   */
  async branchCanDelete(branchId: string) {
    const id = String(branchId ?? '').trim();
    if (!id) {
      this.badRequest('branch_id majburiy');
    }

    const closedOrderStatuses = [
      Order_status.SOLD,
      Order_status.CANCELLED,
      Order_status.RETURNED_TO_MARKET,
      Order_status.PAID,
      Order_status.CLOSED,
    ];

    const activeOrders = await this.orderRepo
      .createQueryBuilder('o')
      .where('o.branch_id = :id', { id })
      .andWhere('o.is_deleted = false')
      .andWhere('o.status NOT IN (:...closed)', { closed: closedOrderStatuses })
      .getCount();

    const activeBatchStatuses = [
      BranchTransferBatchStatus.PENDING,
      BranchTransferBatchStatus.SENT,
    ];

    const activeBatches = await this.transferBatchRepo
      .createQueryBuilder('b')
      .where('b.is_deleted = false')
      .andWhere('b.status IN (:...active)', { active: activeBatchStatuses })
      .andWhere('(b.source_branch_id = :id OR b.destination_branch_id = :id)', {
        id,
      })
      .getCount();

    return successRes(
      {
        branch_id: id,
        active_orders: activeOrders,
        active_batches: activeBatches,
        can_delete: activeOrders === 0 && activeBatches === 0,
      },
      200,
      'Branch delete check',
    );
  }

  async findByQrCode(token: string) {
    let order: Order | null;
    try {
      order = await this.orderRepo.findOne({
        where: { qr_code_token: token, isDeleted: false },
        relations: { items: true, branch: true },
      });
    } catch (error) {
      this.handleDbError(error);
    }
    if (!order) {
      this.notFound('Buyurtma topilmadi');
    }
    return successRes(order, 200, 'Order by QR code');
  }

  async findByQrCodeEnriched(token: string) {
    const result = await this.findByQrCode(token);
    const order = (result as { data?: Order })?.data;

    if (!order) {
      return result;
    }

    const enriched = await this.enrichOrders([order]);
    return successRes(enriched[0] ?? order, 200, 'Order by QR code');
  }

  /**
   * D148eHMA — skaner uchun YENGIL javob (`order.find_by_qr_light`, gateway
   * `?view=light`). Maydonlar ro'yxati va sababi: `lookup/order-scan-light.view`.
   *
   * ⚠️ OPT-IN: `findByQrCode` / `findByQrCodeEnriched` O'ZGARMADI — mavjud
   * iste'molchilar (to'liq javobni kutadiganlar) sinmaydi. Qidiruv sharti
   * ham AYNI (`qr_code_token` + `isDeleted=false`), ya'ni yengil va to'liq
   * javob bir xil buyurtmani topadi.
   */
  async findByQrCodeLight(token: string) {
    const qrToken = typeof token === 'string' ? token : '';
    // Bo'sh token DB'ga bormaydi: TypeORM `undefined` shartni tashlab
    // yuboradi va IXTIYORIY buyurtmani qaytarishi mumkin edi.
    if (!qrToken.trim()) {
      this.notFound('Buyurtma topilmadi');
    }
    let order: Order | null = null;
    try {
      order = await this.orderRepo.findOne({
        where: { qr_code_token: qrToken, isDeleted: false },
        select: ORDER_SCAN_LIGHT_SELECT,
        relations: { items: true },
      });
    } catch (error) {
      this.handleDbError(error);
    }
    if (!order) {
      this.notFound('Buyurtma topilmadi');
    }
    // Nomlar (mijoz, market, tuman/viloyat, mahsulot) — yengil boyitish
    // (skan auditi 2026-11-28), keyin faqat oq ro'yxatdagi maydonlar.
    const enriched = await this.enrichOrderForScanLight(order);
    return successRes(
      toOrderScanLightView(enriched),
      200,
      'Order by QR code (light)',
    );
  }

  /**
   * ⚠️ SKANER UCHUN YENGIL BOYITISH (skan auditi 2026-11-28).
   *
   * Ilgari `?view=light` ham to'liq `enrichOrders` dan o'tardi: pochta kuryeri,
   * kuryerlar, ombor, bekor-qaytarish konteksti, qo'shimcha xarajatlar… — 10+
   * manba, har RPC 5 s × 3 urinish. Natija oq ro'yxat bilan baribir kesilardi,
   * lekin javob gateway'ning 8 s chegarasidan oshib, skaner «Tekshirib
   * bo'lmadi» derdi, ikkinchi skan esa ishlardi.
   *
   * Endi faqat yengil ko'rinishdagi nomlar: market, mijoz, tuman, viloyat,
   * mahsulot — parallel, har biri qisqa muddat va qayta yuborishsiz. Biri
   * kelmasa — nomsiz qaytadi (skaner uchun id va holat muhim).
   */
  private async enrichOrderForScanLight(order: Order): Promise<Order> {
    const options = { timeoutMs: SCAN_LIGHT_RPC_TIMEOUT_MS, retries: 0 };
    type NamedRow = { id: string; [key: string]: any };
    const byIds = (
      client: ClientProxy,
      cmd: string,
      ids: Array<string | null | undefined>,
    ): Promise<NamedRow[]> => {
      const unique = [...new Set(ids.filter(Boolean).map(String))];
      if (!unique.length) return Promise.resolve([]);
      return rmqSend<{ data?: NamedRow[] }>(
        client,
        { cmd },
        { ids: unique },
        options,
      )
        .then((res) => res?.data ?? [])
        .catch(() => []);
    };
    const items = order.items ?? [];
    const [markets, customers, districts, regions, products] =
      await Promise.all([
        byIds(this.identityClient, 'identity.market.find_by_ids', [
          order.market_id,
        ]),
        byIds(this.identityClient, 'identity.customer.find_by_ids', [
          order.customer_id,
        ]),
        byIds(this.logisticsClient, 'logistics.district.find_by_ids', [
          order.district_id,
        ]),
        byIds(this.logisticsClient, 'logistics.region.find_by_ids', [
          order.region_id,
        ]),
        byIds(
          this.catalogClient,
          'catalog.product.find_by_ids',
          items.map((item) => item.product_id),
        ),
      ]);
    const find = (rows: NamedRow[], id: unknown) =>
      rows.find((row) => String(row.id) === String(id ?? '')) ?? null;
    return {
      ...order,
      // To'liq javob bilan AYNI raqam («EL-100081»).
      order_number: this.formatOrderNumber(order.id),
      market: find(markets, order.market_id),
      customer: find(customers, order.customer_id),
      district: find(districts, order.district_id),
      region: find(regions, order.region_id),
      items: items.map((item) => ({
        ...item,
        product: find(products, item.product_id),
      })),
    } as unknown as Order;
  }

  /**
   * qop-3 (Rizo, 2026-12-09) — hamkor posilkani YANGI QOP bilan qayta
   * yuborganda (`POST /partner/shipments` idempotent) qop maydonlarini
   * yangilash.
   *
   * ⚠️ NEGA KERAK. Rizo pochtani bekor qilib yoki qayta yig'ib, ayni
   * buyurtmani boshqa qopga soladi va qayta POST qiladi. Idempotent javob
   * eski posilkani qaytarardi, yangi `batch_ref`/qop QR'i/soni esa
   * QO'LLANMASDI: posilka jismonan yangi qopda, Elchi'da eski qopda —
   * yangi qop skanida chiqmasdi va qop «11/12» kamomad ko'rinardi.
   *
   * ⚠️ FAQAT `new` (Elchi hali qabul qilmagan) VA `external` posilka. Shart
   * BITTA `UPDATE ... WHERE status = 'new'` ichida — qop skani bilan poyga
   * bo'lsa ham qabul qilingan posilkaning qopi o'zgarmaydi. Qabul qilingan
   * bo'lsa `applied: false` va JORIY qop qaytadi (hamkor nomuvofiqlik
   * chiqaradi).
   */
  async updatePartnerBatch(data: {
    id: string;
    external_batch_ref: string | null;
    external_batch_token: string | null;
    external_batch_size: number | null;
  }) {
    const id = String(data?.id ?? '').trim();
    if (!id) this.badRequest('id majburiy');
    const next = {
      external_batch_ref: data.external_batch_ref ?? null,
      external_batch_token: data.external_batch_token ?? null,
      external_batch_size: data.external_batch_size ?? null,
    };
    let affected = 0;
    let current: Order | null = null;
    try {
      const res = await this.orderRepo.update(
        {
          id,
          isDeleted: false,
          status: Order_status.NEW,
          source: Order_source.EXTERNAL,
        },
        next,
      );
      affected = Number(res?.affected ?? 0);
      if (!affected) {
        current = await this.orderRepo.findOne({
          where: { id, isDeleted: false },
          select: [
            'id',
            'status',
            'external_batch_ref',
            'external_batch_token',
            'external_batch_size',
          ],
        });
      }
    } catch (error) {
      this.handleDbError(error);
    }
    if (affected) {
      return successRes(
        { id, applied: true, status: Order_status.NEW, ...next },
        200,
        'Partner batch updated',
      );
    }
    if (!current) this.notFound('Buyurtma topilmadi');
    return successRes(
      {
        id,
        applied: false,
        status: current.status,
        external_batch_ref: current.external_batch_ref ?? null,
        external_batch_token: current.external_batch_token ?? null,
        external_batch_size: current.external_batch_size ?? null,
      },
      200,
      'Partner batch not applied',
    );
  }

  /**
   * QOP (`external_batch_token`) bo'yicha a'zo posilkalarni qaytaradi (CyCV4XHR).
   *
   * NEGA KERAK. BeePost qopni BITTA yorliq bilan chiqaradi, lekin qop yorlig'i
   * ORD-/BTB- prefiksiz `external_batch_token` bo'lib keladi. Elchi skaneri uni
   * `order.find_by_qr` bilan izlardi va posilka emasligi uchun 404 olardi — qop
   * umuman TANILMASDI. Bu yo'l qop tokenini a'zo posilkalariga ochadi; qabul
   * qilishning O'ZI mavjud receive-scan kengaytmasi orqali davom etadi.
   *
   * Faqat qisqa, xavfsiz maydonlar qaytadi (mijoz PII EMAS) — ro'yxat qopni
   * tasdiqlash + qabul uchun yetarli; har bir posilkaning batafsil ma'lumoti
   * alohida ko'rinish tekshiruvidan (visibility) o'tadi.
   *
   * Sm3LZ6EN: `batch` — chala qop ogohlantirishi uchun sonlar (`meta.batches`
   * bilan AYNI hisob). `scope.market_id` a'zolarni ham cheklaydi: market faqat
   * o'z buyurtmasini ko'radi (`assertQrOrderVisible` qoidasi). Filial esa faqat
   * sonni: xodim qo'lidagi qopni ko'rishi kerak (skaner oqimi), lekin son
   * ro'yxatdagi bilan bir xil chiqadi; doirada a'zo bo'lmasa `batch: null`.
   */
  async findBatchByExternalToken(
    token: string,
    scope: ExternalBatchScope = {},
  ) {
    const t = String(token ?? '').trim();
    if (!t) {
      this.notFound('Paket topilmadi');
    }
    let members: Order[] = [];
    let counts: ExternalBatchCount[] = [];
    try {
      members = await this.orderRepo.find({
        where: {
          external_batch_token: t,
          isDeleted: false,
          ...(scope.market_id ? { market_id: scope.market_id } : {}),
        },
        select: [
          'id',
          'qr_code_token',
          'status',
          'source',
          'external_batch_token',
        ],
        order: { createdAt: 'ASC' },
        take: 500,
      });
      if (members.length) {
        counts = await countExternalBatches(this.orderRepo, [t], scope);
      }
    } catch (error) {
      this.handleDbError(error);
    }
    if (!members.length) {
      this.notFound('Paket topilmadi');
    }
    return successRes(
      {
        external_batch_token: t,
        is_external_batch: true,
        count: members.length,
        members,
        batch: counts[0]
          ? toScannedBatch(counts[0], counts[0].pending_count)
          : null,
      },
      200,
      'Batch by external token',
    );
  }

  async getTrackingByOrderId(
    id: string,
    pageRaw = 1,
    limitRaw = 20,
    audienceRaw?: unknown,
  ) {
    const audience = normalizeTrackingAudience(audienceRaw);
    const orderResult = await this.findById(id);
    const order = (orderResult as { data?: Order })?.data;
    const trackingOrderIds = Array.from(
      new Set(
        [order?.parent_order_id, id]
          .filter((orderId): orderId is string => Boolean(orderId))
          .map((orderId) => String(orderId)),
      ),
    );

    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 20));

    let rows: OrderTracking[] = [];
    let custodyRows: OrderCustodyEvent[] = [];
    try {
      rows = await this.orderTrackingRepo.find({
        where: { order_id: In(trackingOrderIds) },
        order: { created_at: 'DESC' },
      });
      custodyRows = await this.orderCustodyEventRepo.find({
        where: { order_id: In(trackingOrderIds) },
        order: { created_at: 'DESC' },
      });
    } catch (error) {
      this.handleDbError(error);
    }

    // Ega 2026-12-07: to'liq iz — jurnal qatorlari (kim, eski→yangi, IP,
    // qurilma). Market/logist (`external`) — avvalgidek, jurnalsiz. Jurnal
    // o'qilmasa tarix baribir chiqadi.
    let auditLogs: TrackingAuditLog[] = [];
    if (audience !== 'external') {
      try {
        const perOrder = await Promise.all(
          trackingOrderIds.map((orderId) =>
            this.activityLog.findByEntity('Order', orderId, 500),
          ),
        );
        auditLogs = perOrder.flat().map((l) => ({
          id: l.id,
          entity_id: String(l.entity_id),
          action: l.action,
          old_value: l.old_value ?? null,
          new_value: l.new_value ?? null,
          metadata: l.metadata ?? null,
          description: l.description ?? null,
          user_id: l.user_id ?? null,
          user_name: l.user_name ?? null,
          user_role: l.user_role ?? null,
          trace_id: l.trace_id ?? null,
          created_at: new Date(l.created_at),
        }));
      } catch (error) {
        this.logger.warn(
          `Order #${id} tarixi: jurnal o'qilmadi — ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const actorMap = await this.resolveTrackingActors(
      [
        ...rows.map((row) => row.changed_by),
        ...custodyRows.flatMap((row) => [
          row.changed_by,
          row.from_courier_id,
          row.to_courier_id,
        ]),
        ...auditLogs.map((log) => log.user_id),
      ].filter((id): id is string => Boolean(id) && id !== 'system'),
    );
    const branchIds = Array.from(
      new Set(
        custodyRows
          .flatMap((row) => [row.from_branch_id, row.to_branch_id])
          .filter((branchId): branchId is string => Boolean(branchId)),
      ),
    );
    const branchLabels = new Map<string, string>();
    await Promise.all(
      branchIds.map(async (branchId) => {
        const label = await this.resolveBranchTrackingLabel(branchId);
        branchLabels.set(branchId, label ?? `branch ID: ${branchId}`);
      }),
    );

    const legacyDispatchBranchNames = new Map<string, string>();
    await Promise.all(
      Array.from(
        new Set(
          rows
            .map((row) => this.legacyDispatchBranchId(row))
            .filter((branchId): branchId is string => Boolean(branchId)),
        ),
      ).map(async (branchId) => {
        const name = await this.resolveBranchPlainName(branchId);
        if (name) legacyDispatchBranchNames.set(branchId, name);
      }),
    );
    const trackingMetadataOf = (row: OrderTracking) => {
      const legacyBranchId = this.legacyDispatchBranchId(row);
      const legacyBranchName = legacyBranchId
        ? legacyDispatchBranchNames.get(legacyBranchId)
        : undefined;
      return legacyBranchName
        ? { ...(row.metadata ?? {}), branch_name: legacyBranchName }
        : (row.metadata ?? null);
    };

    const trackingEvents = rows.map((row) => {
      const inferredAction = this.custody.inferTrackingAction(
        row.from_status,
        row.to_status,
        row.note,
      );
      const action =
        ['partly_sold', 'rollback'].includes(inferredAction) || !row.action
          ? inferredAction
          : row.action;
      const actor =
        row.changed_by === 'system'
          ? {
              id: 'system',
              name: 'System',
              username: null,
              phone_number: null,
              role: 'system',
              status: null,
            }
          : (actorMap.get(row.changed_by) ?? null);
      const changedByRole =
        actor?.role && row.changed_by !== 'system'
          ? String(actor.role)
          : row.changed_by_role;
      const noteDescription = this.custody.describeTrackingNote(row.note);

      return {
        id: row.id,
        event_type: 'status',
        order_id: row.order_id,
        action,
        from_status: row.from_status,
        to_status: row.to_status,
        old_value:
          row.old_value ??
          (row.from_status ? { status: row.from_status } : null),
        new_value: row.new_value ?? { status: row.to_status },
        description:
          row.description ??
          noteDescription ??
          this.custody.describeTrackingAction(
            action,
            row.from_status,
            row.to_status,
          ),
        changed_by: row.changed_by,
        changed_by_role: changedByRole,
        actor,
        metadata: trackingMetadataOf(row),
        note: row.note,
        created_at: this.toUzIsoString(row.created_at),
        created_at_ms: row.created_at.getTime(),
      };
    });

    const custodyEvents = custodyRows.map((row) => {
      const actor =
        row.changed_by === 'system'
          ? {
              id: 'system',
              name: 'System',
              username: null,
              phone_number: null,
              role: 'system',
              status: null,
            }
          : (actorMap.get(row.changed_by) ?? null);
      const changedByRole =
        actor?.role && row.changed_by !== 'system'
          ? String(actor.role)
          : row.changed_by_role;
      const noteDescription = this.custody.describeTrackingNote(row.note);
      const fromLabel = this.custodyHolderLabel(
        row.from_holder_type,
        row.from_branch_id,
        row.from_courier_id,
        branchLabels,
        actorMap,
      );
      const toLabel = this.custodyHolderLabel(
        row.to_holder_type,
        row.to_branch_id,
        row.to_courier_id,
        branchLabels,
        actorMap,
      );
      const actorLabel = this.trackingActorLabel(actor, row.changed_by);
      const custodyDescription = `${actorLabel} buyurtmani ${fromLabel}dan ${toLabel}ga o'tkazdi${
        noteDescription ? `. Izoh: ${noteDescription}` : ''
      }`;

      return {
        id: row.id,
        event_type: 'custody',
        order_id: row.order_id,
        action: 'custody_changed',
        from_status: null,
        to_status: null,
        old_value: {
          holder_type: row.from_holder_type,
          holder_branch_id: row.from_branch_id,
          holder_branch: row.from_branch_id
            ? (branchLabels.get(String(row.from_branch_id)) ?? null)
            : null,
          holder_courier_id: row.from_courier_id,
          holder_courier: row.from_courier_id
            ? this.trackingActorLabel(
                actorMap.get(String(row.from_courier_id)) ?? null,
                row.from_courier_id,
              )
            : null,
        },
        new_value: {
          holder_type: row.to_holder_type,
          holder_branch_id: row.to_branch_id,
          holder_branch: row.to_branch_id
            ? (branchLabels.get(String(row.to_branch_id)) ?? null)
            : null,
          holder_courier_id: row.to_courier_id,
          holder_courier: row.to_courier_id
            ? this.trackingActorLabel(
                actorMap.get(String(row.to_courier_id)) ?? null,
                row.to_courier_id,
              )
            : null,
        },
        description: custodyDescription,
        changed_by: row.changed_by,
        changed_by_role: changedByRole,
        actor,
        metadata: {
          from_label: fromLabel,
          to_label: toLabel,
        },
        note: row.note,
        created_at: this.toUzIsoString(row.created_at),
        created_at_ms: row.created_at.getTime(),
      };
    });

    const { paired, unpaired } = pairTrackingWithAudit(
      trackingEvents.map((event) => ({
        key: String(event.id),
        order_id: String(event.order_id),
        action: String(event.action ?? ''),
        to_status: event.to_status ? String(event.to_status) : null,
        created_at_ms: event.created_at_ms,
      })),
      auditLogs,
    );
    const trackingWithAudit = trackingEvents.map((event) => {
      const group = paired.get(String(event.id));
      return audience === 'external'
        ? event
        : {
            ...event,
            audit: group ? buildTrackingAuditView(group, audience) : null,
          };
    });
    const auditEvents = unpaired.flatMap((log) => {
      const audit = buildTrackingAuditView([log], audience, {
        includeStatus: true,
      });
      const description =
        log.description ?? AUDIT_ONLY_ACTION_TEXT[log.action] ?? null;
      // Faqat texnik maydonlar (assigned_at, pochta/filial id…) o'zgargan
      // tahrir yoki holat qatori — shovqin; o'z ma'nosi bor amallar
      // (operator, qo'shimcha xarajat tasdig'i…) o'zgarishsiz ham ko'rinadi.
      const needsChanges =
        log.action === 'updated' || log.action === 'status_change';
      if (!audit || (!audit.changes.length && (needsChanges || !description)))
        return [];
      const actor = log.user_id
        ? (actorMap.get(log.user_id) ??
          (log.user_name
            ? {
                id: log.user_id,
                name: log.user_name,
                username: null,
                phone_number: null,
                role: log.user_role,
                status: null,
              }
            : null))
        : null;
      return [
        {
          id: `audit:${String(log.id)}`,
          event_type: 'audit',
          order_id: log.entity_id,
          action: log.action,
          from_status: null,
          to_status: null,
          old_value: log.old_value,
          new_value: log.new_value,
          description,
          changed_by: log.user_id ?? 'system',
          changed_by_role:
            actor?.role && log.user_id ? String(actor.role) : log.user_role,
          actor,
          metadata: null,
          note: null,
          audit,
          created_at: this.toUzIsoString(log.created_at),
          created_at_ms: log.created_at.getTime(),
        },
      ];
    });

    const timeline = [
      ...trackingWithAudit,
      ...custodyEvents,
      ...auditEvents,
    ].sort((a, b) => b.created_at_ms - a.created_at_ms);
    const total = timeline.length;
    const pageData = timeline
      .slice((page - 1) * limit, page * limit)
      .map(({ ...event }) => event);

    return {
      data: pageData,
      total,
      page,
      limit,
    };
  }

  async getCustodyHistoryByOrderId(id: string) {
    await this.findById(id);

    const rows = await this.orderCustodyEventRepo.find({
      where: { order_id: id },
      order: { created_at: 'ASC' },
    });

    return rows.map((row) => ({
      id: row.id,
      order_id: row.order_id,
      from_holder_type: row.from_holder_type,
      to_holder_type: row.to_holder_type,
      from_branch_id: row.from_branch_id,
      to_branch_id: row.to_branch_id,
      from_courier_id: row.from_courier_id,
      to_courier_id: row.to_courier_id,
      changed_by: row.changed_by,
      changed_by_role: row.changed_by_role,
      note: row.note,
      created_at: this.toUzIsoString(row.created_at),
    }));
  }

  /**
   * «Bu buyurtma endi sizda emas» (ega 2026-12-22): ko'ruvchi (kuryer yoki
   * filial xodimi) buyurtmani ilgari ushlagan bo'lsa — oxirgi marta qachon,
   * kimga ketgani. Gateway buni faqat «ko'rishga ruxsat yo'q» bo'lganda
   * so'raydi. Ko'ruvchi buyurtmani hech qachon ushlamagan — `null`.
   */
  async getViewerDeparture(
    orderId: unknown,
    viewer: DepartureViewer | null | undefined,
  ): Promise<ViewerDeparture | null> {
    const id =
      typeof orderId === 'string' || typeof orderId === 'number'
        ? String(orderId).trim()
        : '';
    if (!/^\d{1,19}$/.test(id) || !viewer) return null;
    const order = await this.orderRepo.findOne({
      where: { id },
      select: { id: true, holder_type: true },
    });
    if (!order) return null;
    const rows = await this.orderCustodyEventRepo.find({
      where: { order_id: id },
      order: { created_at: 'ASC' },
    });
    const departure = findViewerDeparture(rows, viewer);
    if (!departure) return null;
    const toBranchId =
      departure.to_holder_type === 'BRANCH' ||
      departure.to_holder_type === 'COURIER'
        ? departure.to_branch_id
        : null;
    const numeric = (value: unknown) =>
      typeof value === 'string' && /^\d{1,19}$/.test(value.trim());
    const [toBranchName, names] = await Promise.all([
      departure.to_holder_type === 'BRANCH' && toBranchId
        ? this.resolveBranchPlainName(String(toBranchId))
        : Promise.resolve(null),
      this.loadUserNamesByIds(
        [departure.to_courier_id, departure.changed_by].filter(numeric),
      ),
    ]);
    const toCourierId =
      departure.to_holder_type === 'COURIER' ? departure.to_courier_id : null;
    const toCourierName = toCourierId
      ? (names.get(String(toCourierId)) ?? null)
      : null;
    const byId = numeric(departure.changed_by)
      ? String(departure.changed_by).trim()
      : null;
    const currentHolderType = (order.holder_type ?? null) as
      ViewerDeparture['current_holder_type'] | null;
    return {
      reason: 'order_left_viewer',
      order_id: id,
      to_type: departure.to_holder_type,
      to_branch_id: toBranchId ? String(toBranchId) : null,
      to_branch_name: toBranchName,
      to_courier_id: toCourierId ? String(toCourierId) : null,
      to_courier_name: toCourierName,
      at: departure.created_at.toISOString(),
      by_id: byId,
      by_name: byId ? (names.get(byId) ?? null) : null,
      current_holder_type: currentHolderType,
      message: viewerDepartureMessage({
        to_type: departure.to_holder_type,
        to_branch_name: toBranchName,
        to_courier_name: toCourierName,
        current_holder_type: currentHolderType,
        at: departure.created_at,
      }),
    };
  }

  private stripRegionDistricts<T>(region: T): T {
    if (!region || typeof region !== 'object') {
      return region;
    }
    const { districts, ...rest } = region as Record<string, unknown>;
    void districts;
    return rest as T;
  }

  /**
   * Mijozga ko'rinadigan buyurtma raqami (chek + QR yorlig'i): "EL-" + (id +
   * 100000) — masalan id=81 → "EL-100081". Printer `#${order_number}` qo'shadi →
   * "#EL-100081". id'dan hosil qilinadi (migration shart emas), deterministik va
   * noyob. Noto'g'ri/bo'sh id → '' (yorliqda raqam ko'rsatilmaydi).
   */
  private formatOrderNumber(id: string | number | null | undefined): string {
    return formatOrderNumber(id) ?? '';
  }

  /**
   * BUYURTMA XULOSALARI id ro'yxati bo'yicha (tokhPLMP — integratsiya
   * posilkalar jadvali). Bitta sahifa (≤100) uchun BITTA so'rov: N+1 emas.
   *
   * ⚠️ Faqat jadvalga kerakli maydonlar — to'liq buyurtma, mahsulotlar va
   * market yozuvi (token/tarif) qaytarilmaydi.
   */
  async findSummariesByIds(ids: unknown) {
    const unique = Array.from(
      new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) =>
            typeof id === 'string' || typeof id === 'number'
              ? String(id).trim()
              : '',
          )
          .filter((id) => /^\d+$/.test(id)),
      ),
    ).slice(0, ORDER_SUMMARY_MAX_IDS);
    if (!unique.length) {
      return successRes([], 200, 'Order summaries');
    }

    const rows = await this.orderRepo.find({
      where: { id: In(unique), isDeleted: false },
    });
    const enriched = await this.enrichOrders(rows);
    const text = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null;

    return successRes(
      enriched.map((order) => {
        const customer = (order.customer ?? {}) as {
          name?: unknown;
          phone_number?: unknown;
        };
        return {
          id: String(order.id),
          order_number: order.order_number,
          status: order.status,
          // Ega 2026-12-16: «Omborga qaytdi» (skan va pochta kartalari).
          display_status: resolveOrderDisplayStatus(
            order.status,
            order.returned_to_warehouse_at,
          ),
          returned_to_warehouse_at: order.returned_to_warehouse_at ?? null,
          total_price: Number(order.total_price ?? 0),
          customer_name: text(customer.name),
          customer_phone: text(customer.phone_number),
          region_name: text(order.region?.name),
          district_name: text(order.district?.name),
          // T8: skan (pochta / paket) — maxsus belgilar.
          special_categories: Array.isArray(order.special_categories)
            ? order.special_categories
            : [],
        };
      }),
      200,
      'Order summaries',
    );
  }

  /** (xWsCAA5N) Haqiqiy kuryer id'si; `'0'` — filial/hudud pochtasi (kuryersiz). */
  private realCourierId(value: unknown): string | null {
    const id =
      typeof value === 'string' || typeof value === 'number'
        ? String(value).trim()
        : '';
    return /^\d+$/.test(id) && id !== '0' ? id : null;
  }

  /**
   * (xWsCAA5N) Pochta → kuryer id (`logistics_schema.posts.courier_id`).
   *
   * Bitta PK so'rovi (RMQ emas): natija identity so'rovidan OLDIN kerak —
   * RMQ ketma-ket ikkinchi aylanma beradi. Sxemalararo o'qish bu servisda
   * allaqachon bor (`findAll` → `courier_post_history`). Xato boyitishni
   * yiqitmaydi — kuryer `courier_id` bo'yicha qoladi.
   */
  private async loadPostCourierIds(
    postIds: string[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(postIds.filter((id) => /^\d+$/.test(id)))];
    if (!ids.length) return new Map();
    try {
      const rows: Array<{ id: unknown; courier_id: unknown }> =
        await this.dataSource.query(
          `SELECT "id"::text AS "id", "courier_id"::text AS "courier_id"
           FROM "logistics_schema"."posts"
           WHERE "id" = ANY($1::bigint[])`,
          [ids],
        );
      const result = new Map<string, string>();
      for (const row of rows ?? []) {
        const courierId = this.realCourierId(row?.courier_id);
        if (courierId) result.set(String(row.id), courierId);
      }
      return result;
    } catch (error) {
      this.logger.warn(
        `enrichOrders: pochta kuryerlarini o'qib bo'lmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return new Map();
    }
  }

  /**
   * (xWsCAA5N) Kuryer xulosasi — `identity.user.find_by_ids` (tor select),
   * 500 talik bo'laklarda (identity shu chegarani qo'yadi). Javobga faqat
   * `{id, name, phone_number}` chiqadi. Xato — bo'sh xarita.
   */
  private async loadCourierSummaries(
    courierIds: string[],
  ): Promise<
    Map<
      string,
      { id: string; name: string | null; phone_number: string | null }
    >
  > {
    const result = new Map<
      string,
      { id: string; name: string | null; phone_number: string | null }
    >();
    if (!courierIds.length) return result;

    const chunks: string[][] = [];
    for (let i = 0; i < courierIds.length; i += 500) {
      chunks.push(courierIds.slice(i, i + 500));
    }
    const responses = await Promise.all(
      chunks.map((ids) =>
        rmqSend<{ data?: Array<Record<string, unknown>> }>(
          this.identityClient,
          { cmd: 'identity.user.find_by_ids' },
          { ids },
        ).catch(() => ({ data: [] })),
      ),
    );
    const text = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    for (const res of responses) {
      for (const user of Array.isArray(res?.data) ? res.data : []) {
        const id = this.realCourierId(user?.id);
        if (!id) continue;
        result.set(id, {
          id,
          name: text(user.name),
          phone_number: text(user.phone_number),
        });
      }
    }
    return result;
  }

  private async enrichOrders(rows: Order[]) {
    if (!rows.length) return [];

    const marketIds = [
      ...new Set(rows.map((r) => r.market_id).filter(Boolean)),
    ];
    const customerIds = [
      ...new Set(rows.map((r) => r.customer_id).filter(Boolean)),
    ];
    const districtIds = [
      ...new Set(rows.map((r) => r.district_id).filter(Boolean) as string[]),
    ];
    const regionIds = [
      ...new Set(rows.map((r) => r.region_id).filter(Boolean) as string[]),
    ];
    const productIds = [
      ...new Set(
        rows
          .flatMap((r) => r.items ?? [])
          .map((i) => i.product_id)
          .filter(Boolean),
      ),
    ];

    // (xWsCAA5N) Kuryer: `order.courier_id`, bo'sh bo'lsa (bekor qilish
    // oqimi uni null qiladi) — buyurtma pochtasining kuryeri.
    const postCourierByPostId = await this.loadPostCourierIds(
      rows
        .filter((r) => !this.realCourierId(r.courier_id))
        .map((r) => String(r.post_id ?? '').trim()),
    );
    const courierIdOf = (row: Order): string | null =>
      this.realCourierId(row.courier_id) ??
      postCourierByPostId.get(String(row.post_id ?? '').trim()) ??
      null;
    // 5Yy6r6UI (BG1): bekor bosqichi «kuryerda» — joy nomi ushlab turgan kuryerdan.
    const stageCourierIds = rows
      .filter((row) => resolveCancelReturnStage(row) === 'courier')
      .map((row) => cancelReturnCourierId(row));
    const courierIds = [
      ...new Set(
        [...rows.map(courierIdOf), ...stageCourierIds].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ];

    const [
      marketsRes,
      customersRes,
      districtsRes,
      regionsRes,
      productsRes,
      couriers,
      warehouseRefs,
      cancelReturnContext,
      pendingExtraCosts,
      latestExtraCostRows,
    ] = await Promise.all([
      marketIds.length
        ? rmqSend<{ data: Array<{ id: string; [key: string]: any }> }>(
            this.identityClient,
            { cmd: 'identity.market.find_by_ids' },
            { ids: marketIds },
          ).catch(() => ({ data: [] }))
        : { data: [] as Array<{ id: string; [key: string]: any }> },
      customerIds.length
        ? rmqSend<{ data: Array<{ id: string; [key: string]: any }> }>(
            this.identityClient,
            { cmd: 'identity.customer.find_by_ids' },
            { ids: customerIds },
          ).catch(() => ({ data: [] }))
        : { data: [] as Array<{ id: string; [key: string]: any }> },
      districtIds.length
        ? rmqSend<{ data: Array<{ id: string; [key: string]: any }> }>(
            this.logisticsClient,
            { cmd: 'logistics.district.find_by_ids' },
            { ids: districtIds },
          ).catch(() => ({ data: [] }))
        : { data: [] as Array<{ id: string; [key: string]: any }> },
      regionIds.length
        ? rmqSend<{ data: Array<{ id: string; [key: string]: any }> }>(
            this.logisticsClient,
            { cmd: 'logistics.region.find_by_ids' },
            { ids: regionIds },
          ).catch(() => ({ data: [] }))
        : { data: [] as Array<{ id: string; [key: string]: any }> },
      productIds.length
        ? rmqSend<{ data: Array<{ id: string; [key: string]: any }> }>(
            this.catalogClient,
            { cmd: 'catalog.product.find_by_ids' },
            { ids: productIds },
          ).catch(() => ({ data: [] }))
        : { data: [] },
      this.loadCourierSummaries(courierIds),
      // 6kHnNH9j: faqat ombor buyurtmalari bo'lsa catalog'ga boriladi.
      this.orderWarehouse
        ? this.orderWarehouse.loadWarehouseRefs(
            rows.map((row) => row.warehouse_id),
          )
        : Promise.resolve(new Map<string, WarehouseRef>()),
      this.loadCancelReturnContext(rows),
      this.loadPendingExtraCostApprovals(rows),
      this.loadLatestExtraCostRequests(rows),
    ]);

    const toMap = (arr: Array<{ id: string; [key: string]: any }>) =>
      new Map(
        arr.map((item): [string, typeof item] => [String(item.id), item]),
      );

    const marketMap = toMap(marketsRes?.data ?? []);
    const customerMap = toMap(customersRes?.data ?? []);
    const districtMap = toMap(districtsRes?.data ?? []);
    const regionMap = toMap(regionsRes?.data ?? []);
    const productMap = toMap(productsRes?.data ?? []);

    /**
     * KmWO9gTA — dvigatel yoqilgan marketda sotuvdan oldingi chegara SOTUVDAGI
     * AYNI narxdan (logistics `sale_quote`), aks holda chegara sotuvdagi
     * narxdan ajralib ketardi. Ro'yxatda RPC soni cheklangan
     * (`SALE_PAID_MAX_ENGINE_ROWS`); cheklovdan tashqari yoki dvigatel javob
     * bermagan qatorda — `null` (yakuniy chegarani sotuvning o'zi 400 bilan
     * beradi). Sotuvchi hali noma'lum — floor faqat `min_delivery_price`.
     */
    const salePricingConfig = readSalePricingConfig();
    const engineRows = salePricingConfig.enabled
      ? rows.filter(
          (row) =>
            row.status === Order_status.WAITING &&
            row.market_tariff == null &&
            !!row.market_id &&
            marketMap.has(row.market_id) &&
            isSalePricingEngineActive(
              salePricingConfig,
              row.market_id,
              marketMap.get(row.market_id) as {
                weight_volume_pricing?: boolean | null;
              },
            ),
        )
      : [];
    const engineQuotes = new Map<string, SaleEngineQuote | null>();
    await Promise.all(
      engineRows.map(async (row, index) => {
        if (index >= SALE_PAID_MAX_ENGINE_ROWS) {
          engineQuotes.set(String(row.id), null);
          return;
        }
        try {
          const quote = await fetchSaleDeliveryQuote(
            this.logisticsClient,
            buildSaleQuotePayload(
              row,
              marketMap.get(row.market_id) as {
                region_id?: string | null;
                district_id?: string | null;
              },
            ),
          );
          engineQuotes.set(String(row.id), toSaleEngineQuote(quote));
        } catch {
          engineQuotes.set(String(row.id), null);
        }
      }),
    );

    // (uguUEhin) Sotish oynasidagi «Marketga to'langan summa» chegarasi —
    // faqat sotiladigan (WAITING) buyurtmada; sotuvgacha `to_be_paid` 0 turadi.
    const saleMarketPaidMaxOf = (row: Order): number | null => {
      if (row.status !== Order_status.WAITING) return null;
      const market = row.market_id ? marketMap.get(row.market_id) : undefined;
      let engine: SaleEngineQuote | null = null;
      if (engineQuotes.has(String(row.id))) {
        engine = engineQuotes.get(String(row.id)) ?? null;
        if (!engine) return null;
      }
      return computeSaleMarketPaidMax({
        totalPrice: row.total_price,
        paidOnlineAmount: row.paid_online_amount,
        paidAmount: row.paid_amount,
        marketTariffSnapshot: row.market_tariff,
        isCenter: row.where_deliver === Where_deliver.CENTER,
        centerTariff: market?.tariff_center as number | null | undefined,
        homeTariff: market?.tariff_home as number | null | undefined,
        engine,
      });
    };

    return rows.map((row) => ({
      ...row,
      // Mijozga ko'rinadigan raqam (chek/ro'yxat/detal) — frontend shuni ko'rsatadi.
      order_number: this.formatOrderNumber(row.id),
      sale_market_paid_max: saleMarketPaidMaxOf(row),
      market: row.market_id ? (marketMap.get(row.market_id) ?? null) : null,
      customer: row.customer_id
        ? {
            ...(customerMap.get(row.customer_id) ?? null),
            // txmkXVBa (review 2026-10-26): karta endi jimgina yozilmaydi —
            // shu buyurtma uchun kiritilgan manzil va qo'shimcha raqam
            // (buyurtmaning o'z ustunlari) kartadagidan ustun: yorliq/kuryer
            // to'g'ri raqamni ko'radi, boshqa market kartasidagi manzil chiqmaydi.
            ...(row.address ? { address: row.address } : {}),
            ...((row as { extra_number?: string | null }).extra_number
              ? {
                  extra_number: (row as { extra_number?: string | null })
                    .extra_number,
                }
              : {}),
            district: row.district_id
              ? (districtMap.get(row.district_id) ?? null)
              : null,
            region: row.region_id
              ? this.stripRegionDistricts(regionMap.get(row.region_id) ?? null)
              : null,
          }
        : null,
      district: row.district_id
        ? (districtMap.get(row.district_id) ?? null)
        : null,
      region: row.region_id
        ? this.stripRegionDistricts(regionMap.get(row.region_id) ?? null)
        : null,
      // (xWsCAA5N) Faqat {id, name, phone_number} — maosh/tarif/login yo'q.
      courier: (() => {
        const courierId = courierIdOf(row);
        return courierId ? (couriers.get(courierId) ?? null) : null;
      })(),
      items: (row.items ?? []).map((item) => ({
        ...item,
        product: item.product_id
          ? (productMap.get(item.product_id) ?? null)
          : null,
      })),
      // 6kHnNH9j: `fulfillment_source` — ustun (HQ | WAREHOUSE); ombor — ref.
      warehouse: warehouseRefOf(row, warehouseRefs),
      ...this.cancelReturnFields(row, cancelReturnContext, couriers),
      // (GykuOz8f) «Tasdiq kutilmoqda» belgisi serverdan (har qurilmada bir
      // xil): faqat «kutilmoqda» buyurtmada ochiq so'rov bo'lsa.
      pending_extra_cost_approval:
        pendingExtraCosts.get(String(row.id)) ?? null,
      // (SPEC v2) Buyurtmaning OXIRGI qo'shimcha xarajat so'rovi (har qanday
      // holat / rejim) — kechiktirilgan E («Xarajat kutilmoqda · 20 000»)
      // shundan ko'rinadi.
      extra_cost_request: this.extraCostRequestOf(
        row,
        latestExtraCostRows.get(String(row.id)),
        productMap,
      ),
    }));
  }

  /**
   * (SPEC v2 §6) `extra_cost_request` — oxirgi so'rovning qisqa ko'rinishi
   * (lifecycle amal javobidagi bilan bir xil shakl). Tovar nomlari
   * `enrichOrders` allaqachon olgan katalog xaritasidan (so'rov tovarlari —
   * shu buyurtmaning tovarlari); eski qatorlarda tovarlar buyurtmadan.
   */
  private extraCostRequestOf(
    order: Order,
    row: LatestExtraCostRow | undefined,
    productMap: Map<string, { id: string; [key: string]: any }>,
  ) {
    if (!row) return null;
    const names = new Map<string, string>();
    for (const [id, product] of productMap) {
      const name = typeof product?.name === 'string' ? product.name.trim() : '';
      if (name) names.set(id, name);
    }
    const items = withExtraCostItemNames(
      Array.isArray(row.items)
        ? row.items
        : legacyExtraCostItems({
            action: row.action,
            payload: row.operation_payload,
            orderItems: order.items ?? [],
          }),
      names,
    );
    const rejectReason = row.reject_reason ?? null;
    return {
      id: String(row.id),
      status: row.status,
      mode: row.mode ?? 'replay',
      action: row.action,
      amount: Number(row.amount ?? 0),
      // (ega 2026-12-17) Yozuvchi sababi — amal javobidagi
      // `extraCostRequestView` bilan bir xil; buyurtma tafsilotida market
      // uni «Xarajat sababi» deb ko'radi (GET /orders/:id shu yerdan).
      requester_comment: extraCostRequesterReason(row.operation_payload),
      items,
      auto_approve_at: computeExtraCostAutoApproveAt(row),
      created_at: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      decided_at: row.decided_at
        ? new Date(row.decided_at).toISOString()
        : null,
      reject_reason: rejectReason,
      reject_reason_label: rejectReason
        ? (EXTRA_COST_REJECT_REASON_LABELS[
            rejectReason as ExtraCostRejectReason
          ] ?? null)
        : null,
      immediate: Boolean(row.immediate),
      auto_approved: Boolean(row.auto_approved),
    };
  }

  /**
   * (SPEC v2 §6) Sahifadagi buyurtmalarning OXIRGI (o'chirilmagan)
   * qo'shimcha xarajat so'rovi — BITTA so'rov (`DISTINCT ON`). Xato
   * boyitishni yiqitmaydi — maydon `null`.
   */
  private async loadLatestExtraCostRequests(
    rows: Order[],
  ): Promise<Map<string, LatestExtraCostRow>> {
    const result = new Map<string, LatestExtraCostRow>();
    // So'rov faqat «kutilmoqda» dan keyingi holatlarda bo'lishi mumkin
    // (sotish / bekor qilish shu yerda yoziladi) — boshqa sahifalarga
    // (yangi, yo'lda) ortiqcha so'rov ketmaydi.
    const ids = [
      ...new Set(
        rows
          .filter((row) =>
            EXTRA_COST_REQUEST_ORDER_STATUSES.includes(row.status),
          )
          .map((row) => String(row.id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    ];
    if (!ids.length) return result;
    try {
      const approvals: LatestExtraCostRow[] = await this.dataSource.query(
        `SELECT DISTINCT ON ("order_id")
                "id"::text AS "id", "order_id"::text AS "order_id", "action",
                "amount", "status", "mode", "items", "operation_payload",
                "createdAt", "decided_at", "reject_reason", "immediate",
                "auto_approved", "auto_approve_from", "auto_retry_at",
                "reminder_sent_at"
           FROM "order_schema"."order_extra_cost_approvals"
          WHERE "order_id" = ANY($1::bigint[])
            AND "is_deleted" = false
          ORDER BY "order_id", "createdAt" DESC, "id" DESC`,
        [ids],
      );
      for (const approval of approvals ?? []) {
        result.set(String(approval.order_id), approval);
      }
    } catch (error) {
      this.logger.warn(
        `enrichOrders: qo'shimcha xarajat so'rovlarini o'qib bo'lmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return result;
  }

  /**
   * (GykuOz8f) `pending_extra_cost_approval` — sahifadagi «kutilmoqda»
   * buyurtmalarning ochiq qo'shimcha xarajat so'rovlari, BITTA so'rov
   * (partial unique indeks: bitta buyurtmada bittadan ortiq ochiq so'rov
   * yo'q). Boshqa holatdagi buyurtma — so'ralmaydi (belgi yo'q). Xato
   * boyitishni yiqitmaydi — belgi `null`.
   */
  private async loadPendingExtraCostApprovals(
    rows: Order[],
  ): Promise<Map<string, PendingExtraCostApprovalView>> {
    const result = new Map<string, PendingExtraCostApprovalView>();
    const ids = [
      ...new Set(
        rows
          .filter((row) => row.status === Order_status.WAITING)
          .map((row) => String(row.id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    ];
    if (!ids.length) return result;
    try {
      const approvals: Array<
        Pick<
          OrderExtraCostApproval,
          | 'id'
          | 'action'
          | 'amount'
          | 'status'
          | 'createdAt'
          | 'auto_approve_from'
          | 'auto_retry_at'
          | 'reminder_sent_at'
        > & { order_id: unknown }
      > = await this.dataSource.query(
        `SELECT "id"::text AS "id", "order_id"::text AS "order_id", "action",
                "amount", "status", "createdAt", "auto_approve_from",
                "auto_retry_at", "reminder_sent_at"
           FROM "order_schema"."order_extra_cost_approvals"
          WHERE "order_id" = ANY($1::bigint[])
            AND "status" = 'pending'
            AND "is_deleted" = false
            AND "mode" = 'replay'
          ORDER BY "createdAt" ASC`,
        [ids],
      );
      for (const approval of approvals ?? []) {
        result.set(
          String(approval.order_id),
          pendingExtraCostApprovalView(approval),
        );
      }
    } catch (error) {
      this.logger.warn(
        `enrichOrders: kutilayotgan qo'shimcha xarajat so'rovlarini o'qib bo'lmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return result;
  }

  /**
   * 5Yy6r6UI (BG1) — `return_stage` + `cancel_return` (bekor bo'lmagan
   * buyurtmada ikkalasi `null`). Kuryer ismi `enrichOrders` yuklagan kuryer
   * xulosalaridan.
   */
  private cancelReturnFields(
    row: Order,
    context: Omit<CancelReturnContext, 'courierNames'>,
    couriers: Map<string, { name: string | null }>,
  ) {
    const view = buildCancelReturnView(row, {
      ...context,
      courierNames: new Map(
        [...couriers].map(([id, courier]) => [id, courier.name]),
      ),
    });
    return { return_stage: view?.stage ?? null, cancel_return: view };
  }

  /**
   * 5Yy6r6UI (BG1) — bekor bosqichi joylari uchun HQ id'si, filial nomlari va
   * oxirgi bekor pochta QABULI vaqti. Bekor qatori bo'lmasa hech narsa
   * so'ralmaydi; har qism alohida xatoga chidamli (boyitish yiqilmaydi — joy
   * nomi/vaqti `null` bo'lib qoladi).
   */
  private async loadCancelReturnContext(
    rows: Order[],
  ): Promise<Omit<CancelReturnContext, 'courierNames'>> {
    const empty = {
      hqBranchId: null,
      branchNames: new Map<string, string>(),
      receivedAt: new Map<string, Date>(),
    };
    const staged = rows
      .map((row) => ({ row, stage: resolveCancelReturnStage(row) }))
      .filter(
        (
          item,
        ): item is {
          row: Order;
          stage: NonNullable<ReturnType<typeof resolveCancelReturnStage>>;
        } => item.stage !== null && item.stage !== 'courier',
      );
    if (!staged.length) return empty;

    const hqBranchId = await Promise.resolve(this.lookup?.getHqBranchId())
      .then((id) => (id ? String(id) : null))
      .catch(() => null);
    const branchIds = [
      ...new Set(
        staged
          .map(({ row, stage }) => cancelReturnBranchId(row, stage, hqBranchId))
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const receivedIds = staged
      .filter(({ stage }) => stage === 'branch' || stage === 'hq')
      .map(({ row }) => String(row.id));

    const [branchNames, receivedAt] = await Promise.all([
      this.loadBranchNames(branchIds),
      this.loadCancelledPostReceivedAt(receivedIds),
    ]);
    return { hqBranchId, branchNames, receivedAt };
  }

  /** Filial (HQ ham) nomlari — `branch_schema.branches` PK so'rovi. */
  private async loadBranchNames(ids: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (!ids.length) return result;
    try {
      const rows: Array<{ id: unknown; name: unknown }> =
        await this.dataSource.query(
          `SELECT "id"::text AS "id", "name"
             FROM "branch_schema"."branches"
            WHERE "id" = ANY($1::bigint[])`,
          [ids],
        );
      for (const row of rows ?? []) {
        const name = typeof row?.name === 'string' ? row.name.trim() : '';
        if (name) result.set(String(row.id), name);
      }
    } catch (error) {
      this.logger.warn(
        `enrichOrders: filial nomlarini o'qib bo'lmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return result;
  }

  /**
   * Oxirgi `cancelled_post_received` tracking hodisasi (bekor pochta joyda
   * qabul qilingan vaqt). `IDX_order_tracking_order_id_created_at` bo'yicha.
   */
  private async loadCancelledPostReceivedAt(
    orderIds: string[],
  ): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (!orderIds.length) return result;
    try {
      const rows: Array<{ order_id: unknown; received_at: unknown }> =
        await this.orderTrackingRepo
          .createQueryBuilder('tracking')
          .select('tracking.order_id', 'order_id')
          .addSelect('MAX(tracking.created_at)', 'received_at')
          .where('tracking.order_id IN (:...orderIds)', { orderIds })
          .andWhere('tracking.action = :action', {
            action: 'cancelled_post_received',
          })
          .groupBy('tracking.order_id')
          .getRawMany();
      for (const row of rows ?? []) {
        const raw = row?.received_at;
        const at =
          raw instanceof Date
            ? raw
            : typeof raw === 'string' || typeof raw === 'number'
              ? new Date(raw)
              : null;
        if (at && Number.isFinite(at.getTime())) {
          result.set(String(row.order_id), at);
        }
      }
    } catch (error) {
      this.logger.warn(
        `enrichOrders: bekor pochta qabul vaqtini o'qib bo'lmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return result;
  }

  // ==================== Enriched Endpoints ====================

  /**
   * GET /orders `search` (ega qarori 2026-10-25, FoCaUF10) — `findAllEnriched`
   * va `statusCounts` (GaBIPi3Z) uchun BITTA qoida:
   *  - «EL-…» (ko'rinadigan raqam) — FAQAT buyurtma id = N − 100000, mijoz qidiruvi yo'q;
   *  - boshqa matn — mijoz ismi, asosiy VA qo'shimcha telefoni (identity-service, `match_extra_number`) va sof
   *    raqam bo'lsa buyurtma id'si (ichki id yoki «EL-» siz yozilgan ko'rinadigan raqam) — OR.
   *  - ega 2026-12-19 («EL-» shart emas, terilgan raqam ham telefon, ham ID bo'yicha): telefonga o'xshash
   *    4+ raqam (`parseUzPhoneSearchPartial`) — asosiy va qo'shimcha telefonning QISMI ham (ilgari qo'shimcha
   *    raqam faqat 7+ raqamda) hamda buyurtmaning o'z `extra_number` i (`search_extra_digits`).
   * `empty: true` — hech narsa mos kelmaydi (so'rov bazaga yetmaydi).
   */
  private async resolveListSearch(search?: string): Promise<{
    empty: boolean;
    customer_ids?: string[];
    search_order_ids?: string[];
    search_extra_digits?: string;
    search_truncated: boolean;
  }> {
    const trimmedSearch = search?.trim() ?? '';
    const elOrderId = parseElOrderNumberSearch(trimmedSearch);
    if (elOrderId === null) {
      return { empty: true, search_truncated: false };
    }
    const search_order_ids =
      elOrderId === undefined
        ? orderIdCandidatesFromSearch(trimmedSearch)
        : [elOrderId];
    let customer_ids: string[] | undefined;
    let search_truncated = false;
    const search_extra_digits =
      elOrderId === undefined
        ? parseUzPhoneSearchPartial(trimmedSearch)?.digits
        : undefined;
    if (trimmedSearch && elOrderId === undefined) {
      // Bittasini ortiqcha so'raymiz: chegaradan oshgani shundan bilinadi.
      // Ilgari 1000 tadan keyingi mijozlar JIMGINA tushib qolardi.
      const searchRes = await rmqSend<{ data: Array<{ id: string }> }>(
        this.identityClient,
        { cmd: 'identity.customer.search' },
        {
          search: trimmedSearch,
          limit: CUSTOMER_SEARCH_LIMIT + 1,
          match_extra_number: true,
          partial_phone_digits: true,
        },
      ).catch(() => ({ data: [] }));

      const ids = (searchRes?.data ?? []).map((c) => String(c.id));
      search_truncated = ids.length > CUSTOMER_SEARCH_LIMIT;
      customer_ids = ids.slice(0, CUSTOMER_SEARCH_LIMIT);
      if (
        !customer_ids.length &&
        !search_order_ids.length &&
        !search_extra_digits
      ) {
        return { empty: true, search_truncated };
      }
    }
    return {
      empty: false,
      customer_ids,
      search_order_ids: search_order_ids.length ? search_order_ids : undefined,
      ...(search_extra_digits ? { search_extra_digits } : {}),
      search_truncated,
    };
  }

  async findAllEnriched(query: {
    market_id?: string;
    customer_id?: string;
    post_ids?: string[];
    branch_id?: string;
    canceled_post_unassigned?: boolean;
    holder_type?: OrderHolderType;
    exclude_statuses?: Order_status[];
    scan_taken_courier_id?: string;
    status?: Order_status | Order_status[] | string | string[];
    where_deliver?: Where_deliver;
    search?: string;
    start_day?: string;
    end_day?: string;
    courier?: string;
    courier_ids?: string[];
    holder_courier_ids?: string[];
    courier_scope?: 'any';
    courier_post_history?: boolean;
    courier_cancelled_tab?: boolean;
    include_courier_history?: boolean | string;
    region_id?: string;
    /** 4BftLLnc — logist doirasi (`findAll` ga o'tadi). */
    region_ids?: string[];
    district_id?: string;
    sort_by?: string;
    sort_dir?: string;
    /** CU4zfcds: market NEW ro'yxati (`findNewByMarketEnriched`) — `findAll` ga o'tadi. */
    unbatched_only?: boolean;
    exclude_sources?: Order_source[];
    /** HQ «Qabul va yaratish» — `findAll` ga o'tadi (HQ filialiniki ko'rinadi). */
    exclude_branch_source_except_hq?: boolean;
    // `source`/`fetch_all` — tashqi (EXTERNAL) posilkalar ro'yxati uchun
    // (findAllExternal shu yo'lni ishlatadi, DL6FCdrh). findAll ularni
    // qo'llab-quvvatlaydi; bu yerda faqat tip ochiladi.
    source?: Order_source | 'internal' | 'external' | 'branch';
    /** 6kHnNH9j: HQ | WAREHOUSE — `findAll` ga o'tadi. */
    fulfillment_source?: string;
    /** VkKDSNNn: aniq ombor / ombor turi (HQ | REGIONAL) — `findAll` ga o'tadi. */
    warehouse_id?: string;
    warehouse_kind?: string;
    /** LFNLeSpu (BG4): GET /orders `cancel_stage` — `findAll` ga o'tadi (OR). */
    cancel_stages?: CancelReturnStage[];
    fetch_all?: boolean | string;
    disable_pagination?: boolean;
    page?: number;
    limit?: number;
    max_limit?: number;
  }) {
    const { search, ...orderQuery } = query;
    const resolved = await this.resolveListSearch(search);
    const { search_truncated } = resolved;
    if (resolved.empty) {
      const pagination = this.normalizePagination(query.page, query.limit);
      return {
        data: [],
        total: 0,
        page: pagination.page,
        limit: pagination.limit,
        total_pages: 0,
        totalPages: 0,
        search_truncated,
      };
    }

    const result = await this.findAll({
      ...orderQuery,
      customer_ids: resolved.customer_ids,
      search_order_ids: resolved.search_order_ids,
      search_extra_digits: resolved.search_extra_digits,
    });
    const enriched = await this.enrichOrders(result.data);

    return {
      data: enriched,
      total: result.total,
      page: result.page,
      limit: result.limit,
      total_pages: result.total_pages ?? 0,
      totalPages: result.totalPages ?? result.total_pages ?? 0,
      search_truncated,
      ...(result.truncated === undefined
        ? {}
        : { truncated: result.truncated }),
    };
  }

  async findByIdEnriched(id: string) {
    const order = await this.findById(id);
    const enriched = await this.enrichOrders([order]);
    return enriched[0] ?? order;
  }

  /**
   * (2026-12-24) Bir nechta buyurtma — `findByIdEnriched` bilan AYNI shakl,
   * bitta SQL va bitta `enrichOrders` (5 ta to'plamli RPC). Transfer-batch
   * tafsiloti ilgari har buyurtmaga alohida `order.find_by_id_enriched`
   * (ichida yana 5 RPC) yuborardi — 100 buyurtmali partiya ≈ 600 RPC,
   * staging'da `/transfer-batches/1` 4,8 s.
   *
   * Javob — so'ralgan tartibda; topilmagan / o'chirilgan id → `null`
   * (`findByIdEnriched` 404 i o'rnida — chaqiruvchi uni `order: null` qilardi).
   */
  async findByIdsEnriched(ids: unknown) {
    const unique = Array.from(
      new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) =>
            typeof id === 'string' || typeof id === 'number'
              ? String(id).trim()
              : '',
          )
          .filter((id) => /^\d+$/.test(id)),
      ),
    );
    if (unique.length > ORDER_ENRICHED_MAX_IDS) {
      throw new RpcException(
        errorRes(
          `Bir so'rovda ${ORDER_ENRICHED_MAX_IDS} tadan ko'p buyurtma so'ralmaydi`,
          400,
        ),
      );
    }
    if (!unique.length) {
      return successRes([], 200, 'Orders enriched');
    }

    let rows: Order[];
    try {
      rows = await this.orderRepo.find({
        where: { id: In(unique), isDeleted: false },
        relations: { items: true, branch: true },
      });
    } catch (error) {
      this.handleDbError(error);
    }
    const enriched = await this.enrichOrders(rows);
    const byId = new Map(enriched.map((order) => [String(order.id), order]));
    return successRes(
      unique.map((id) => byId.get(id) ?? null),
      200,
      'Orders enriched',
    );
  }

  async findNewMarketsEnriched(
    branch_id?: string,
    exclude_branch_source = false,
    filters: { search?: string; start_day?: string; end_day?: string } = {},
  ) {
    const rows = await this.findNewMarkets(branch_id, exclude_branch_source, {
      start_day: filters.start_day,
      end_day: filters.end_day,
    });
    const marketIds = rows.map((r) => r.market_id).filter(Boolean);

    if (!marketIds.length) return rows;

    const marketsRes = await rmqSend<{
      data: Array<{ id: string; [key: string]: any }>;
    }>(
      this.identityClient,
      { cmd: 'identity.market.find_by_ids' },
      { ids: marketIds },
    ).catch(() => ({ data: [] as Array<{ id: string; [key: string]: any }> }));

    const marketMap = new Map(
      (marketsRes?.data ?? []).map((m): [string, typeof m] => [
        String(m.id),
        m,
      ]),
    );

    return this.filterMarketRowsBySearch(
      rows.map((row) => ({
        ...row,
        market: marketMap.get(row.market_id) ?? null,
      })),
      filters.search,
    );
  }

  /**
   * KIRUVCHI POSILKALARNING MANBALARI — qabul qilishni kutayotgan tashqi
   * buyurtmalar manba bo'yicha guruhlangan.
   *
   * NEGA KERAK BO'LDI. "Kiruvchi posilkalar" ekrani BARCHA tashqi buyurtmani
   * bitta ro'yxatda ko'rsatardi. Amalda faqat bitta hamkor (BeePost) yuborgani
   * uchun ekran o'sha hamkorga moslangandek ko'rinardi, lekin ikkinchi manba
   * qo'shilishi bilan ikki xil joydan kelgan posilkalar aralashib ketardi:
   * operator qo'lida BeePost qopi turib, ro'yxatda Uzum posilkasini ham
   * ko'rardi va qaysi biri qo'lida borligini faqat skanerlab bilardi.
   *
   * Endi avval MANBA tanlanadi, keyin o'sha manbaning posilkalari skanerlanadi.
   *
   * ⚠️ GURUHLASH KALITI — `market_id`, va bu tasodif emas: hamkor posilka
   * yaratganda `elchi_market_id` MAJBURIY (`createPartnerShipment`), ya'ni
   * Elchi modelida kiruvchi buyurtma aynan shu marketning buyurtmasi bo'ladi
   * va puli ham shu marketga hisoblanadi. Buyurtma yozuvida "qaysi tashqi
   * tizimdan keldi" degan alohida maydon YO'Q (`source` faqat
   * internal/external/branch, hamkor buyurtmalarida `operator` esa null).
   *
   * ⚠️ CHEKLOV — AGAR ikki hamkor AYNI Elchi marketiga bog'langan bo'lsa,
   * ular bu ro'yxatda BITTA guruh bo'lib ko'rinadi. Hozircha bunday sozlama
   * yo'q; aniq hamkor bog'lanishi `partner_shipment_ref` da va uni bu yerda
   * ishlatish integration-service'ga cross-schema so'rov talab qiladi (order
   * service faqat o'z sxemasidan o'qiydi). Qabul skaneri ishida bu aniq
   * bog'lanish qo'shiladi — reja: docs/integrations/08-qabul-skaneri.md.
   *
   * `oldest_at` — eng eski kutayotgan posilka sanasi. Uni qo'shdim, chunki
   * unutilib qolgan manba aks holda hech qayerda ko'rinmaydi: soni kichik
   * bo'lsa ro'yxat oxirida turib e'tibordan chetda qolardi.
   */
  async findExternalSources(branch_id?: string) {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .select('order.market_id', 'market_id')
      .addSelect('COUNT(order.id)', 'orders_count')
      .addSelect('COALESCE(SUM(order.total_price), 0)', 'total_price_sum')
      .addSelect('MIN(order.createdAt)', 'oldest_at')
      .where('order.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('order.status = :status', { status: Order_status.NEW })
      .andWhere('order.source = :source', { source: Order_source.EXTERNAL })
      // Pochtaga qo'shilgan posilka qabul qilishni kutmaydi — `findNewMarkets`
      // bilan ayni shart, aks holda ikki ekran boshqa son ko'rsatardi.
      .andWhere('order.current_batch_id IS NULL')
      // Rizo qopi (ega 2026-12-09): skanergacha yashirin hamkor posilkasi
      // manba sonida ham ko'rinmaydi (`findNewMarkets` bilan AYNI).
      .andWhere(intakeVisibleSql('order'))
      .groupBy('order.market_id')
      .orderBy('orders_count', 'DESC');

    if (branch_id) {
      qb.andWhere('order.branch_id = :branch_id', { branch_id });
    }

    let rows: Array<{
      market_id: string;
      orders_count: string;
      total_price_sum: string;
      oldest_at: Date | null;
    }>;
    try {
      rows = await qb.getRawMany();
    } catch (error) {
      this.handleDbError(error);
    }

    return rows.map((row) => ({
      market_id: row.market_id,
      orders_count: Number(row.orders_count),
      total_price_sum: Number(row.total_price_sum),
      oldest_at: row.oldest_at ? new Date(row.oldest_at).toISOString() : null,
    }));
  }

  /**
   * Saytlardan olingan buyurtmalar (2026-11-25): «Integratsiyalar» va «Tashqi
   * saytlar» da «nechta buyurtma olindi, oxirgisi qachon».
   *
   * ⚠️ Buyurtmalarning O'ZIDAN sanaladi (`operator = external_<slug>`).
   * `external_integrations.total_synced_orders` buni bildirmaydi: u chiquvchi
   * HOLAT sinxronini sanaydi va importda o'zgarmaydi — 49 ta buyurtma olingan
   * sayt «0 ta · Sinxronlanmagan» bo'lib turardi.
   */
  async findExternalImportStats(slugs: unknown): Promise<
    Array<{
      slug: string;
      total: number;
      today: number;
      last_at: string | null;
    }>
  > {
    const operators = (Array.isArray(slugs) ? slugs : [])
      .filter((slug): slug is string => typeof slug === 'string')
      .map((slug) => slug.trim())
      .filter(Boolean)
      .slice(0, 200)
      .map((slug) => `${EXTERNAL_OPERATOR_PREFIX}${slug}`);
    if (!operators.length) return [];

    let rows: Array<{
      operator: string;
      total: string;
      today: string;
      last_at: Date | null;
    }> = [];
    try {
      rows = await this.orderRepo
        .createQueryBuilder('order')
        .select('order.operator', 'operator')
        .addSelect('COUNT(order.id)', 'total')
        .addSelect(
          'COUNT(order.id) FILTER (WHERE order.createdAt >= :dayStart)',
          'today',
        )
        .addSelect('MAX(order.createdAt)', 'last_at')
        .where('order.isDeleted = :isDeleted', { isDeleted: false })
        .andWhere('order.source = :source', { source: Order_source.EXTERNAL })
        .andWhere('order.operator IN (:...operators)', { operators })
        .setParameter('dayStart', startOfBusinessDay(new Date()))
        .groupBy('order.operator')
        .getRawMany();
    } catch (error) {
      this.handleDbError(error);
    }
    return rows.map((row) => ({
      slug: row.operator.slice(EXTERNAL_OPERATOR_PREFIX.length),
      total: Number(row.total),
      today: Number(row.today),
      last_at: row.last_at ? new Date(row.last_at).toISOString() : null,
    }));
  }

  /** Yuqoridagi ro'yxat + market nomlari (ekranda nom ko'rsatiladi). */
  async findExternalSourcesEnriched(branch_id?: string) {
    const rows = await this.findExternalSources(branch_id);
    const marketIds = rows.map((r) => r.market_id).filter(Boolean);

    if (!marketIds.length) return rows;

    const marketsRes = await rmqSend<{
      data: Array<{ id: string; [key: string]: any }>;
    }>(
      this.identityClient,
      { cmd: 'identity.market.find_by_ids' },
      { ids: marketIds },
    ).catch(() => ({ data: [] as Array<{ id: string; [key: string]: any }> }));

    const marketMap = new Map(
      (marketsRes?.data ?? []).map((m): [string, typeof m] => [
        String(m.id),
        m,
      ]),
    );

    /**
     * Nom topilmasa ham qator TUSHIB QOLMAYDI (`market: null`). Posilkalar
     * haqiqatan kutib turadi — nomi yechilmagani uchun ularni yashirish
     * qabul qilishni imkonsiz qilardi va sababi ko'rinmasdi.
     */
    return rows.map((row) => ({
      ...row,
      market: marketMap.get(row.market_id) ?? null,
    }));
  }

  async findNewByMarketEnriched(
    market_id: string,
    branch_id?: string,
    exclude_branch_source = false,
    filters: { search?: string; start_day?: string; end_day?: string } = {},
  ) {
    // CU4zfcds: qidiruv (mijoz ismi/telefoni, «EL-…» raqam) — GET /orders bilan
    // AYNI yechim (`findAllEnriched`), sana — Toshkent kuni.
    if (filters.search?.trim()) {
      const found = await this.findAllEnriched({
        market_id,
        branch_id,
        status: Order_status.NEW,
        unbatched_only: true,
        ...(exclude_branch_source
          ? { exclude_branch_source_except_hq: true }
          : {}),
        search: filters.search,
        start_day: filters.start_day,
        end_day: filters.end_day,
        disable_pagination: true,
      });
      return {
        data: found.data,
        total: found.total,
        truncated: (found as { truncated?: boolean }).truncated,
        search_truncated: found.search_truncated,
      };
    }
    const result = await this.findNewOrdersByMarket(
      market_id,
      branch_id,
      exclude_branch_source,
      { start_day: filters.start_day, end_day: filters.end_day },
    );
    const enriched = await this.enrichOrders(result.data);
    return {
      data: enriched,
      total: result.total,
      truncated: result.truncated,
    };
  }

  async findCancelledMarketsEnriched(options: {
    market_id?: string;
    branch_id?: string;
    holder_type?: OrderHolderType;
    exclude_branch_source?: boolean;
    search?: string;
    start_day?: string;
    end_day?: string;
  }) {
    const rows = await this.findCancelledMarkets(options);
    const marketIds = rows.map((row) => row.market_id).filter(Boolean);

    if (!marketIds.length) return rows;

    const marketsRes = await rmqSend<{
      data: Array<{ id: string; [key: string]: any }>;
    }>(
      this.identityClient,
      { cmd: 'identity.market.find_by_ids' },
      { ids: marketIds },
    ).catch(() => ({ data: [] as Array<{ id: string; [key: string]: any }> }));

    const marketMap = new Map(
      (marketsRes?.data ?? []).map((market): [string, typeof market] => [
        String(market.id),
        market,
      ]),
    );

    return this.filterMarketRowsBySearch(
      rows.map((row) => ({
        ...row,
        market: marketMap.get(row.market_id) ?? null,
      })),
      options.search,
    );
  }

  async findCancelledByMarketEnriched(
    market_id: string,
    options: {
      branch_id?: string;
      holder_type?: OrderHolderType;
      exclude_branch_source?: boolean;
      stages?: CancelReturnStage[];
      start_day?: string;
      end_day?: string;
    },
  ) {
    const result = await this.findCancelledOrdersByMarket(market_id, options);
    const enriched = await this.enrichOrders(result.data);
    return {
      data: enriched,
      total: result.total,
      ...(options.stages?.length && result.truncated
        ? { truncated: true }
        : {}),
    };
  }

  /**
   * «BEKOR QILINGANLAR → TOPSHIRILGAN» (HQ) — «Marketga jo'natish» partiyalari (bitta bosish = bitta karta), eng
   * yangisi birinchi. Doira (`handoverBatchBaseQuery`): HQ'da ommaviy yo'l bilan marketga berilgan bekorlar.
   * `start_day`/`end_day` — topshirish vaqti bo'yicha Toshkent kunlari; `search` — market nomi yoki telefoni.
   * Javob: `{ data: HandoverBatchView[], total, page, limit, totals: { batches, orders, amount } }` (`totals` —
   * butun filtr bo'yicha, sahifadan qat'i nazar).
   */
  async findCancelledHandoverBatches(options: {
    start_day?: string;
    end_day?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Math.floor(Number(options.page) || 1));
    const limit = Math.max(
      1,
      Math.floor(Number(options.limit) || HANDOVER_BATCH_DEFAULT_LIMIT),
    );
    const empty = {
      data: [] as HandoverBatchView[],
      total: 0,
      page,
      limit,
      totals: { batches: 0, orders: 0, amount: 0 },
    };

    const range = businessDayRange(options.start_day, options.end_day);
    if (
      (range.start && Number.isNaN(range.start.getTime())) ||
      (range.end && Number.isNaN(range.end.getTime()))
    ) {
      this.badRequest("start_day / end_day noto'g'ri (YYYY-MM-DD)");
    }
    const hqBranchId = await this.requireHandoverHqBranchId();
    const base = this.handoverBatchBaseQuery(hqBranchId);
    if (range.start) {
      base.andWhere('o.market_handover_at >= :hbStart', {
        hbStart: range.start,
      });
    }
    if (range.end) {
      base.andWhere('o.market_handover_at <= :hbEnd', { hbEnd: range.end });
    }

    let marketRows: Array<{ market_id: string }>;
    try {
      marketRows = await base
        .clone()
        .select('o.market_id', 'market_id')
        .distinct(true)
        .getRawMany();
    } catch (error) {
      this.handleDbError(error);
    }
    const marketIds = marketRows
      .map((row) => String(row.market_id ?? '').trim())
      .filter(Boolean);
    if (!marketIds.length) return empty;

    const markets = await this.loadMarketsByIds(marketIds);
    const search = options.search?.trim() ?? '';
    if (search) {
      const matched = this.filterMarketRowsBySearch(
        marketIds.map((id) => ({
          market_id: id,
          market: markets.get(id) ?? null,
        })),
        search,
      ).map((row) => row.market_id);
      if (!matched.length) return empty;
      base.andWhere('o.market_id IN (:...hbMarketIds)', {
        hbMarketIds: matched,
      });
    }

    const grouped = base
      .clone()
      .select('o.market_id', 'market_id')
      .addSelect(
        'round(EXTRACT(EPOCH FROM o.market_handover_at) * 1000000)::bigint',
        'handed_at_us',
      )
      .addSelect('o.market_handover_by', 'handed_by')
      .addSelect(businessDayKeySql('o.market_handover_at'), 'day')
      .addSelect('COUNT(o.id)', 'orders_count')
      .addSelect('COALESCE(SUM(o.total_price), 0)', 'total_price_sum')
      .addSelect(
        "COUNT(o.id) FILTER (WHERE o.market_handover_method = 'manual')",
        'manual_count',
      )
      .addSelect(
        "MAX(o.market_handover_method) FILTER (WHERE o.market_handover_method <> 'manual')",
        'method',
      )
      .groupBy('o.market_id')
      .addGroupBy('o.market_handover_at')
      .addGroupBy('o.market_handover_by');

    let totalsRow: { batches?: unknown; orders?: unknown; amount?: unknown };
    let rows: HandoverBatchRawRow[];
    try {
      const [groupedSql, groupedParams] = grouped.getQueryAndParameters();
      const totalsResult: Array<typeof totalsRow> = await this.orderRepo.query(
        `SELECT COUNT(*)::int AS batches, COALESCE(SUM(b.orders_count), 0)::int AS orders, ` +
          `COALESCE(SUM(b.total_price_sum), 0) AS amount FROM (${groupedSql}) b`,
        groupedParams,
      );
      totalsRow = totalsResult?.[0] ?? {};
      rows = await grouped
        .clone()
        .orderBy('o.market_handover_at', 'DESC')
        .addOrderBy('o.market_id', 'DESC')
        .addOrderBy('o.market_handover_by', 'DESC')
        .offset((page - 1) * limit)
        .limit(limit)
        .getRawMany<HandoverBatchRawRow>();
    } catch (error) {
      this.handleDbError(error);
    }

    const names = await this.loadUserNamesByIds(
      rows.map((row) => row.handed_by),
    );
    const total = Number(totalsRow.batches) || 0;
    return {
      data: rows.map((row) =>
        toHandoverBatchView(
          row,
          markets.get(String(row.market_id)) ?? null,
          row.handed_by == null ? null : names.get(String(row.handed_by)),
        ),
      ),
      total,
      page,
      limit,
      totals: {
        batches: total,
        orders: Number(totalsRow.orders) || 0,
        amount: Number(totalsRow.amount) || 0,
      },
    };
  }

  /**
   * Bitta «Marketga jo'natish» partiyasi (`batch_id` — `findCancelledHandoverBatches` qatoridagi `id`):
   * `{ batch: HandoverBatchView, data: Order[] (boyitilgan, GET /orders qatori bilan bir xil), total }`.
   * Doira ro'yxat bilan AYNI — filial partiyasi kaliti HQ ro'yxatidan ochilmaydi (404).
   */
  async findCancelledHandoverBatch(batchId: string) {
    const key = parseHandoverBatchId(batchId);
    if (!key) this.badRequest("batch_id noto'g'ri");
    const hqBranchId = await this.requireHandoverHqBranchId();
    const qb = this.handoverBatchBaseQuery(hqBranchId)
      .andWhere('o.market_id = :hbMarketId', { hbMarketId: key.market_id })
      .andWhere(
        'round(EXTRACT(EPOCH FROM o.market_handover_at) * 1000000)::bigint = :hbAtUs',
        { hbAtUs: key.handed_at_us },
      )
      .andWhere(
        key.handed_by === null
          ? 'o.market_handover_by IS NULL'
          : 'o.market_handover_by = :hbBy',
        key.handed_by === null ? {} : { hbBy: key.handed_by },
      )
      .orderBy('o.id', 'DESC');

    let orders: Order[];
    let headRow: HandoverBatchRawRow | undefined;
    try {
      orders = await qb.getMany();
      if (!orders.length) this.notFound('Topshirish topilmadi');
      headRow = await this.handoverBatchBaseQuery(hqBranchId)
        .select('o.market_id', 'market_id')
        .addSelect(
          'round(EXTRACT(EPOCH FROM o.market_handover_at) * 1000000)::bigint',
          'handed_at_us',
        )
        .addSelect('o.market_handover_by', 'handed_by')
        .addSelect(businessDayKeySql('o.market_handover_at'), 'day')
        .addSelect('COUNT(o.id)', 'orders_count')
        .addSelect('COALESCE(SUM(o.total_price), 0)', 'total_price_sum')
        .addSelect(
          "COUNT(o.id) FILTER (WHERE o.market_handover_method = 'manual')",
          'manual_count',
        )
        .addSelect(
          "MAX(o.market_handover_method) FILTER (WHERE o.market_handover_method <> 'manual')",
          'method',
        )
        .andWhere('o.id IN (:...hbOrderIds)', {
          hbOrderIds: orders.map((order) => String(order.id)),
        })
        .groupBy('o.market_id')
        .addGroupBy('o.market_handover_at')
        .addGroupBy('o.market_handover_by')
        .getRawOne<HandoverBatchRawRow>();
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.handleDbError(error);
    }
    if (!headRow) this.notFound('Topshirish topilmadi');

    const [markets, names, enriched] = await Promise.all([
      this.loadMarketsByIds([key.market_id]),
      this.loadUserNamesByIds([headRow.handed_by]),
      this.enrichOrders(orders),
    ]);
    return {
      batch: toHandoverBatchView(
        headRow,
        markets.get(key.market_id) ?? null,
        headRow.handed_by == null ? null : names.get(String(headRow.handed_by)),
      ),
      data: enriched,
      total: enriched.length,
    };
  }

  /**
   * «Topshirilgan» doirasi: HQ'da (yoki HQ id o'sha payt aniqlanmagan SA/admin — `branch_id` bo'sh) marketga
   * berilgan, hozir ham market qo'lidagi buyurtmalar; faqat ommaviy «Marketga jo'natish» — o'sha market QR
   * sessiyasi shu vaqtda yopilgan (bittalab «Marketga qaytarish» sessiyani yopmaydi). Ombor qaytishlarida
   * `market_handover_at` bo'sh — kirmaydi.
   */
  private handoverBatchBaseQuery(hqBranchId: string) {
    return this.orderRepo
      .createQueryBuilder('o')
      .where('o.isDeleted = :hbDeleted', { hbDeleted: false })
      .andWhere('o.market_handover_at IS NOT NULL')
      .andWhere('o.holder_type = :hbHolder', {
        hbHolder: OrderHolderType.MARKET,
      })
      .andWhere('o.status IN (:...hbStatuses)', {
        hbStatuses: [Order_status.RETURNED_TO_MARKET, Order_status.CLOSED],
      })
      .andWhere(
        '(o.market_handover_branch_id = :hbHq OR o.market_handover_branch_id IS NULL)',
        { hbHq: hqBranchId },
      )
      .andWhere((qb) => {
        const sessions = qb
          .subQuery()
          .select('1')
          .from(MarketCancelledHandoverSession, 's')
          .where('s.market_id = o.market_id')
          .andWhere('s.isDeleted = false')
          .andWhere('s.consumed_at IS NOT NULL')
          .andWhere(
            `s.consumed_at BETWEEN o.market_handover_at - ${HANDOVER_BATCH_SESSION_TOLERANCE_SQL} ` +
              `AND o.market_handover_at + ${HANDOVER_BATCH_SESSION_TOLERANCE_SQL}`,
          )
          .getQuery();
        return `EXISTS ${sessions}`;
      });
  }

  /** HQ filiali id — noma'lum bo'lsa HQ va filial partiyalarini ajratib bo'lmaydi: 503 (fail-closed). */
  private async requireHandoverHqBranchId(): Promise<string> {
    const hqBranchId = await this.loadListHqBranchId();
    if (!hqBranchId) {
      throw new RpcException({
        statusCode: 503,
        message: "Bosh ofis aniqlanmadi — birozdan keyin qayta urinib ko'ring",
      });
    }
    return hqBranchId;
  }

  /** Market profillari (`identity.market.find_by_ids`); javob bo'lmasa — bo'sh xarita (nom `null`). */
  private async loadMarketsByIds(
    ids: string[],
  ): Promise<Map<string, Record<string, any>>> {
    const unique = [
      ...new Set(ids.map((id) => String(id).trim()).filter(Boolean)),
    ];
    if (!unique.length) return new Map();
    const response = await rmqSend<{
      data: Array<{ id: string; [key: string]: any }>;
    }>(
      this.identityClient,
      { cmd: 'identity.market.find_by_ids' },
      { ids: unique },
    ).catch(() => ({ data: [] as Array<{ id: string; [key: string]: any }> }));
    return new Map(
      (response?.data ?? []).map((market): [string, Record<string, any>] => [
        String(market.id),
        market,
      ]),
    );
  }

  /** Xodim ismlari — BITTA `identity.user.find_by_ids` (3 s, qayta urinishsiz); javob bo'lmasa — bo'sh xarita. */
  private async loadUserNamesByIds(
    rawIds: unknown[],
  ): Promise<Map<string, string | null>> {
    const ids = [
      ...new Set(
        rawIds
          .map((id) =>
            typeof id === 'string' || typeof id === 'number'
              ? String(id).trim()
              : '',
          )
          .filter(Boolean),
      ),
    ];
    const names = new Map<string, string | null>();
    if (!ids.length) return names;
    const response = await rmqSend<{
      data?: Array<{ id?: unknown; name?: unknown }>;
    }>(
      this.identityClient,
      { cmd: 'identity.user.find_by_ids' },
      { ids },
      { timeoutMs: 3000, retries: 0 },
    ).catch(() => ({ data: [] }));
    for (const user of response?.data ?? []) {
      const rawId = user?.id;
      const id =
        typeof rawId === 'string' || typeof rawId === 'number'
          ? String(rawId).trim()
          : '';
      if (!id) continue;
      names.set(
        id,
        typeof user?.name === 'string' && user.name.trim()
          ? user.name.trim()
          : null,
      );
    }
    return names;
  }

  normalizeUpdatePayload(dto: Record<string, any>): Record<string, any> {
    const payload = { ...dto };

    if (typeof payload.where_deliver === 'string') {
      const normalized = payload.where_deliver.toLowerCase();
      if (
        normalized === Where_deliver.CENTER ||
        normalized === Where_deliver.ADDRESS
      ) {
        payload.where_deliver = normalized;
      }
    }

    if (typeof payload.status === 'string') {
      const normalized = payload.status.toLowerCase();
      payload.status =
        normalized === Order_status.CREATED ? Order_status.NEW : normalized;
    }

    if (typeof payload.source === 'string') {
      payload.source = payload.source.toLowerCase();
    }

    if (typeof payload.assigned_at === 'string' && payload.assigned_at.trim()) {
      const parsed = new Date(payload.assigned_at);
      if (Number.isNaN(parsed.getTime())) {
        this.badRequest("assigned_at noto'g'ri datetime formatida");
      }
      payload.assigned_at = parsed;
    }

    if (Array.isArray(payload.items)) {
      // (52NJNGaH) Ilgari `String(item.product_id)` tashqi (katalogsiz) satrni
      // "null"/"undefined" matniga aylantirar va `product_name` ni tashlab
      // yuborardi. Endi null saqlanadi, nom uzatiladi; to'liq tekshiruv —
      // `updateFull` (normalizeReplacementItems).
      payload.items = payload.items.map((item: any) => ({
        product_id:
          item?.product_id === null ||
          typeof item?.product_id === 'undefined' ||
          String(item.product_id).trim() === ''
            ? null
            : String(item.product_id).trim(),
        product_name:
          typeof item?.product_name === 'string' ? item.product_name : null,
        quantity: item?.quantity ?? 1,
      }));
    }

    return payload;
  }

  /**
   * Gather render-ready order data for label / receipt printing.
   *
   * The order schema only stores foreign-key ids, so this resolves the
   * customer + market (identity), district + region (logistics) and product
   * names (catalog) in batch, then returns a flat row per order. Relations are
   * resolved best-effort: any cross-service miss falls back to '-' / '' so the
   * print job never fails on partial data. Rows preserve the requested id
   * order and silently skip ids that match no (non-deleted) order.
   */
  async findOrdersForPrint(orderIds: string[]) {
    const ids = [
      ...new Set((orderIds ?? []).map((x) => String(x)).filter(Boolean)),
    ];
    if (!ids.length) {
      return successRes([], 200);
    }

    const orders = await this.orderRepo.find({
      where: { id: In(ids), isDeleted: false },
      relations: { items: true },
    });
    if (!orders.length) {
      return successRes([], 200);
    }

    const uniq = (xs: Array<string | null | undefined>) => [
      ...new Set(xs.filter((x): x is string => Boolean(x)).map(String)),
    ];
    const customerIds = uniq(orders.map((o) => o.customer_id));
    const marketIds = uniq(orders.map((o) => o.market_id));
    const districtIds = uniq(orders.map((o) => o.district_id));
    const regionIds = uniq(orders.map((o) => o.region_id));
    const productIds = uniq(
      orders.flatMap((o) => (o.items ?? []).map((i) => i.product_id)),
    );

    const safeSend = <T>(
      client: ClientProxy,
      cmd: string,
      payloadIds: string[],
    ): Promise<{ data: T[] }> =>
      payloadIds.length
        ? rmqSend<{ data: T[] }>(client, { cmd }, { ids: payloadIds }).catch(
            () => ({ data: [] as T[] }),
          )
        : Promise.resolve({ data: [] as T[] });

    type NamedPhone = {
      id: string;
      name?: string;
      phone_number?: string;
      extra_number?: string | null;
      address?: string | null;
    };
    type Named = { id: string; name?: string };

    const [customersRes, marketsRes, districtsRes, regionsRes, productsRes] =
      await Promise.all([
        safeSend<NamedPhone>(
          this.identityClient,
          'identity.customer.find_by_ids',
          customerIds,
        ),
        safeSend<NamedPhone>(
          this.identityClient,
          'identity.market.find_by_ids',
          marketIds,
        ),
        safeSend<Named & PrintDistrictRow>(
          this.logisticsClient,
          'logistics.district.find_by_ids',
          districtIds,
        ),
        safeSend<Named>(
          this.logisticsClient,
          'logistics.region.find_by_ids',
          regionIds,
        ),
        safeSend<Named>(
          this.catalogClient,
          'catalog.product.find_by_ids',
          productIds,
        ),
      ]);

    const toMap = <T extends { id: string }>(rows: T[] | undefined) =>
      new Map((rows ?? []).map((r) => [String(r.id), r]));
    const customerMap = toMap(customersRes?.data);
    const marketMap = toMap(marketsRes?.data);
    const districtMap = toMap(districtsRes?.data);
    const regionMap = toMap(regionsRes?.data);
    const productMap = toMap(productsRes?.data);
    const orderMap = new Map(orders.map((o) => [String(o.id), o]));

    const rows = ids
      .map((id) => orderMap.get(id))
      .filter((o): o is Order => Boolean(o))
      .map((order) => {
        const customer = customerMap.get(String(order.customer_id));
        const market = marketMap.get(String(order.market_id));
        const district = order.district_id
          ? districtMap.get(String(order.district_id))
          : undefined;
        const region = order.region_id
          ? regionMap.get(String(order.region_id))
          : undefined;
        return {
          id: String(order.id),
          // Chek + QR yorlig'ida mijozga ko'rinadigan raqam: #EL-100081
          // (ilgari xom tartib raqam — #81). Vertikal QR-yonidagi ko'rinish ham
          // shu qiymatni oladi (printer.util order-no-v / aylantirilgan matn).
          order_number: this.formatOrderNumber(order.id),
          qr_code_token: order.qr_code_token ?? '',
          created_at: order.createdAt
            ? new Date(order.createdAt).getTime()
            : Date.now(),
          where_deliver: order.where_deliver,
          total_price: Number(order.total_price ?? 0),
          comment: order.comment ?? '',
          address: order.address ?? '',
          customer_name: customer?.name ?? 'N/A',
          customer_phone: customer?.phone_number ?? '',
          extra_number: customer?.extra_number ?? '',
          // Tuman boshqa viloyatga o'tkazilgan bo'lsa — o'tkazilgan (xizmat)
          // viloyat: xodim posilkani to'g'ri joyga jo'natsin (ega,
          // 2026-12-06). Aks holda avvalgidek buyurtma viloyati.
          region_name: printRegionName(district, region?.name),
          district_name: district?.name ?? 'N/A',
          market_name: market?.name ?? 'N/A',
          market_phone: market?.phone_number ?? '',
          operator: order.operator ?? '',
          operator_phone: order.operator_phone ?? '',
          secondary_operator_phone: order.secondary_operator_phone ?? '',
          // T7 (QPq2C1co): gateway shular bo'yicha «Muammo bo'lsa» raqamini
          // (viloyat logisti / zaxira — `problem_contacts`) qo'shadi.
          region_id: order.region_id ? String(order.region_id) : null,
          district_id: order.district_id ? String(order.district_id) : null,
          // (2026-11-12) gateway «Qo'shimcha raqam» override uchun.
          market_id: order.market_id ? String(order.market_id) : null,
          products: (order.items ?? []).map((i) => ({
            name: productMap.get(String(i.product_id))?.name ?? 'N/A',
            quantity: i.quantity ?? 1,
          })),
        };
      });

    return successRes(rows, 200);
  }
}

/**
 * `order.find_by_id` ning ixtiyoriy so'rovchisi (bot / ichki chaqiruvchi).
 * Gateway HTTP yo'li o'z `assertCanViewOrder` iga ega; bu — RMQ orqali
 * to'g'ridan-to'g'ri o'qiydiganlar uchun bir xil qoida.
 */
export interface OrderLookupRequester {
  id?: string | number | null;
  roles?: string[] | null;
  market_id?: string | number | null;
}

/**
 * Doira (gateway assertCanViewOrder bilan bir xil asosiy qoidalar):
 * superadmin/admin — hammasi; market — o'z `market_id`; market operatori —
 * biriktirilgan market; kuryer — `courier_id` yoki `holder_courier_id`;
 * boshqa rollar — yo'q (fail-closed).
 */
export function orderVisibleTo(
  order: {
    market_id?: unknown;
    courier_id?: unknown;
    holder_courier_id?: unknown;
  },
  requester: OrderLookupRequester,
): boolean {
  const roles = (requester.roles ?? []).map((role) =>
    String(role).toLowerCase(),
  );
  const text = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  const id = text(requester.id);
  if (roles.includes('superadmin') || roles.includes('admin')) return true;
  if (roles.includes('market')) return !!id && text(order.market_id) === id;
  if (roles.includes('market_operator')) {
    const marketId = text(requester.market_id);
    return !!marketId && text(order.market_id) === marketId;
  }
  if (roles.includes('courier')) {
    return (
      !!id &&
      (text(order.courier_id) === id || text(order.holder_courier_id) === id)
    );
  }
  return false;
}
