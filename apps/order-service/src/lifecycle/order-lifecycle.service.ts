import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import {
  DataSource,
  In,
  IsNull,
  MoreThan,
  Not,
  QueryFailedError,
  Repository,
} from 'typeorm';
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { Order, OrderReplacementState } from '../entities/order.entity';
import { orderSearchDocument } from './order-search-document';
import {
  classifyDuplicate,
  DUPLICATE_CHECK_MAX_ITEMS,
  EXTERNAL_IMPORT_BUSY_MESSAGE,
  EXTERNAL_IMPORT_LOCK_POLL_MS,
  EXTERNAL_IMPORT_LOCK_WAIT_MS,
  normalizeDuplicateCheckItems,
  PHONE_MATCH_LIMIT,
  PHONE_MATCH_STATUSES,
  PHONE_MATCH_WINDOW_DAYS,
  toDuplicateMatch,
  toPhoneMatch,
  type ExternalDuplicateCheckItem,
  type ExternalDuplicateCheckResult,
  type PhoneMatch,
} from './external-duplicate-check';
import { OrderItem } from '../entities/order-item.entity';
import {
  OrderCreatedVia,
  OrderHolderType,
  Order_source,
} from '../entities/order.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import {
  OrderBatchUnsupportedError,
  OrderBatchWriteScope,
  orderBatchWrite,
} from './order-batch-write';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { BranchTransferBatch } from '../entities/branch-transfer-batch.entity';
import { BranchTransferBatchItem } from '../entities/branch-transfer-batch-item.entity';
import { BranchTransferBatchHistory } from '../entities/branch-transfer-batch-history.entity';
import {
  MarketCancelledHandoverSession,
  type MarketHandoverAuthorizedVia,
} from '../entities/market-cancelled-handover-session.entity';
import {
  EXTRA_COST_PENDING_UNIQUE_INDEX,
  ExtraCostApprovalAction,
  type ExtraCostApprovalItem,
  type ExtraCostDeferredSnapshot,
  OrderExtraCostApproval,
} from '../entities/order-extra-cost-approval.entity';
import {
  ActivityAction,
  ActivityDescribeUz,
  ActivityLogService,
  type ActivityLogInput,
  BranchType,
  BranchTransferBatchAction,
  BranchTransferBatchStatus,
  BranchTransferDirection,
  CancelReason,
  Cashbox_type,
  EXTRA_COST_REJECT_REASON_LABELS,
  EXTRA_COST_ROLLBACK_COMMENT,
  POST_EXTRA_COST_LEDGER_PREFIX,
  ExpenseProofCondition,
  ExtraCostRejectReason,
  NotificationCategory,
  notificationChannelsOf,
  notificationPriorityOf,
  Operation_type,
  Order_status,
  OutboxService,
  PaymentMethod,
  POST_RECEIVED_TRACKING_ACTION,
  COURIER_SCAN_RECEIVED_TRACKING_ACTION,
  BRANCH_POST_RECEIVED_BY_COURIER_SCAN_TRACKING_ACTION,
  Roles,
  SettlementStatus,
  Source_type,
  Where_deliver,
  isSpecialCategoriesEditable,
  normalizeSpecialCategories,
  normalizeUzPhone,
  pickReceiptColumns,
  type ReceiptItemColumns,
  postReceiveKindOfNote,
  courierScanKindOfNote,
  SPECIAL_CATEGORIES_ERROR_CODES,
  SPECIAL_CATEGORIES_LOCKED_MESSAGE,
  SPECIAL_CATEGORIES_TRACKING_ACTION,
  ORDER_OPERATOR_ALREADY_ASSIGNED_MESSAGE,
  ORDER_OPERATOR_ASSIGN_TRACKING_ACTION,
  ORDER_OPERATOR_EARNING_STATUSES,
  ORDER_OPERATOR_ERROR_CODES,
  ORDER_OPERATOR_EXTERNAL_MESSAGE,
  ORDER_OPERATOR_MARKET_CHANGED_MESSAGE,
  isExternalOperatorText,
  requestContext,
  isRetryableRmqError,
  rmqSend,
  RMQ_SERVICE_TIMEOUT,
  resolvePartnerMoneyFields,
  resolveExtraCostAutoApproveMinutes,
  WAREHOUSE_ERROR_CODES,
  ORDER_ROLLBACK_ERROR_CODES,
  CARRIER_DISPATCH_COURIER_CHANGED_EVENT,
  resolveOrderRollbackReason,
  type ResolvedOrderRollbackReason,
  resolveOrderRollbackParcelPlace,
  ORDER_ROLLBACK_PARCEL_PLACE_MESSAGES,
  ORDER_ROLLBACK_PARCEL_HQ_NOTE,
  formatOrderRef,
  captureException,
} from '@app/common';

import type { EntityManager } from 'typeorm';
import { successRes } from '../../../../libs/common/helpers/response';
import {
  isValidCourierHqReturnStatusTransition,
  isValidPaymentReversalStatusTransition,
  isValidRollbackStatusTransition,
  isValidStatusTransition as isValidOrderStatusTransition,
  isValidTransferReturnStatusTransition,
  mapInitialStatusForTracking as mapInitialOrderStatusForTracking,
} from '../domain/order-status.machine';
import {
  rollbackHistoryComment,
  signedRollbackMoney,
  withDeferredExtraCostDebitNote,
  withRollbackCreditNote,
} from './rollback-credit-note';
import {
  extraCostWithheldNote,
  postExtraCostNote,
  stripExtraCostWithheldNote,
} from './extra-cost-withheld-note';
import {
  deferredChainDebitBlocker,
  deferredChainRowDebits,
  sumDeferredChainLedger,
  type DeferredChainCourierDebit,
  type DeferredChainLedger,
} from './deferred-chain-rollback';
import {
  computeRollbackCourierCashboxDelta,
  computeSaleMarketPaymentLimit,
  computeSalePaymentState,
  computeSellExtraCostLimit,
  computeSellProfit,
  computeTariffShortfall,
  type MarketTariffResolution,
  resolveOrderTariff,
  resolveOrderTariffDetailed,
  resolveRollbackReversalActor,
  resolveSaleActorShare as resolveSaleActorShareAmount,
} from '../domain/order-money';
import {
  buildSaleQuotePayload,
  fetchSaleDeliveryQuote,
  isSalePricingEngineActive,
  readSalePricingConfig,
  type SaleDeliveryQuote,
  toSaleEngineQuote,
} from '../pricing/sale-pricing';
import {
  CORRECTION_REQUIRED_NEUTRAL_MESSAGE,
  effectiveRollbackRole,
  evaluateRollbackEligibility,
  isRemittedSale,
  type RollbackEligibility,
  type RollbackEligibilityContext,
} from './rollback-eligibility';
import {
  countExternalBatches,
  ScannedExternalBatch,
  toScannedBatch,
} from '../lookup/external-batch-counts';
import {
  OrderLookupService,
  rpcErrorMessageOf,
  rpcErrorStatusOf,
  siteRegionConflicts,
} from '../lookup/order-lookup.service';
import {
  isIntegrationOrderCreate,
  resolveOrderCreateContent,
} from './order-create-content';
import {
  fitCustomerAddress,
  fitCustomerName,
  fitExtraNumber,
} from './external-customer-limits';
import {
  fitProductName,
  fitQuantity,
  fitTotalQuantity,
} from './external-item-limits';
import { readExternalItemsText } from './external-items-text';
import { INTAKE_RECEIVED_CREATED_AT_SQL } from '../intake/intake-hidden';
import { fitsOrderPrice, ungroupThousands } from './external-price';
import { OrderCustodyService } from '../custody/order-custody.service';
import {
  NOTIFICATION_DISPATCH_PATTERN,
  orderDetailLink,
  OrderNotificationService,
  orderNumberOf,
} from '../notification/order-notification.service';
import {
  buildProviderReturnBlockedNotice,
  buildProviderReturnSellerDebtNotice,
  buildProviderSellRefusedNotice,
  evaluateProviderSaleReversal,
  PROVIDER_RETURN_NOTIFICATION_TYPE,
  PROVIDER_SELL_REFUSED_STATUSES,
  type ProviderSaleReversalBlock,
} from './provider-sale-reversal';
import {
  buildExtraCostChargedNotice,
  enqueueExtraCostDecisionNotification,
  enqueueExtraCostNotification,
  EXTRA_COST_APPROVED_LINK,
  EXTRA_COST_PENDING_LINK,
  extraCostRequesterReason,
  type ExtraCostDecisionApproval,
  type ExtraCostDecisionKind,
  formatSom,
} from '../notification/extra-cost-notifications';
import {
  buildExtraCostCounts,
  computeExtraCostAutoApproveAt,
  EXTRA_COST_TAB_STATUSES,
  type ExtraCostPageRequester,
  type ExtraCostScope,
  extraCostScopeWhere,
  operatorScopeMarketIds,
  parseExtraCostTab,
  resolveExtraCostScope,
} from './extra-cost-page';
import {
  isPartlySoldCheaper,
  matchPartlySellItems,
  type PartlySellRequestItem,
} from './partly-sell-items';
import {
  attachReceiptColumns,
  carryReceiptColumns,
  loadReceiptItems,
  type PartnerReceiptView,
  readPartnerReceiptItems,
} from './order-item-receipt';
import {
  remainderItemsFromRows,
  remainderItemsWithNames,
  splitPartlySellItems,
  type MergedPartialChild,
  type PartnerPartialSale,
  type PartnerRemainderView,
  type PartnerSaleItem,
} from './partner-partial-sale';
import {
  computeDeferredExtraCostOrderState,
  extraCostItemsFromOrderItems,
  extraCostItemsFromPartlySell,
  formatExtraCostItems,
  isDeferredExtraCostFamilyStatus,
  isPartnerSyncedOrder,
  legacyExtraCostItems,
  withExtraCostItemNames,
} from './extra-cost-deferred';
import { OrderSettlementService } from '../settlement/order-settlement.service';
import {
  classifyBatchBlockers,
  classifyPostOrders,
  describePostOrderDeleteBlocked,
  parsePostOrderDeleteInput,
  returnedRows,
  type LockedBatchItemRow,
  type LockedBatchRow,
  type LockedPostOrderRow,
  type LockedPostRow,
  type PostOrderDeleteOutcome,
} from './post-order-bulk-delete';
import {
  isStaffWarehouseCreator,
  isWarehouseReserveFallback,
  OrderWarehouseService,
  type WarehouseCreatePlan,
} from '../warehouse/order-warehouse.service';
import {
  assertReplacementSaleAllowed,
  findReplaceableOrders,
  findReplacementReturns,
  lockAndAssertReplaceableOrder,
  markOrderForReplacementReturn,
  markReplacementOldItemCollected,
  normalizeReplacedOrderId,
  type ReplaceableOrdersQuery,
  type ReplacementReturnsQuery,
} from './order-replacement';
import {
  findUnlinkedOperatorGroups,
  UNLINKED_GROUP_ID_LIMIT,
} from './order-operator-unlinked';
import {
  ADMIN_HANDOVER_REASON_LABELS,
  adminHandoverOverrideError,
  CANCEL_HANDOVER_TRACKING_ACTION,
  marketHandoverMethodOf,
  canceledPostReceiveCustodyFrom,
  isCourierSender,
  marketHandoverAuthTtlSeconds,
  normalizeCanceledPostSender,
  type CancelHandoverMethod,
} from '../cancel-return/cancel-return';
import {
  buildCancelUnreceivedMark,
  CANCELLED_POST_UNRECEIVED_TRACKING_ACTION,
  describeCancelUnreceived,
  type CanceledPostUnreceived,
} from '../cancel-return/cancel-unreceived';
import { snapshotEditedFields } from '../domain/tracking-audit';

/**
 * Ko'p buyurtmani bitta so'rovda yangilash (`updateFullMany`) — staging
 * 2026-12-22: filial bekor pochtasidagi 150 tani 9,75 s da qabul qildi.
 * Logistics har buyurtmaga alohida `order.update` yuborardi, har biri esa
 * tranzaksiya ichida filial nomini 2 marta va kuryer ismini 1 marta boshqa
 * servisdan so'rardi (har buyurtmaga 4 ta RMQ aylanishi).
 */
const UPDATE_MANY_MAX_ORDERS = 500;
const UPDATE_MANY_CONCURRENCY = 8;

/**
 * Bitta to'plam ichida filial nomi / kuryer ismi bir marta so'raladi
 * (`updateFullMany`). To'plamdan tashqarida (yakka `updateFull`) — avvalgidek
 * har safar so'raladi: yangi nom darhol ko'rinadi.
 */
const trackingLookupMemo = new AsyncLocalStorage<
  Map<string, Promise<string | null>>
>();

export type UpdateManyResult =
  | { id: string; ok: true }
  | {
      id: string;
      ok: false;
      error: { statusCode: number; message: string; reason?: string };
    };

/** Market bekorlar QR'i (va uning yonidagi kod) amal qilish vaqti — 2 daqiqa. */
const MARKET_CANCELLED_QR_TTL_SECONDS = 120;
// QR skani yoki kod bilan ochiladigan topshirish ruxsati (MHA) muddati —
// buyurtma soniga qarab, kamida 10 daqiqa (`marketHandoverAuthTtlSeconds`,
// ega qarori 2026-12-08; ilgari qat'iy 5 daqiqa edi).
/** zkRab9M2 (BG6): noto'g'ri kod shu marta kiritilsa sessiya bloklanadi. */
const MARKET_CANCELLED_PIN_MAX_ATTEMPTS = 5;
const MARKET_CANCELLED_PIN_RE = /^\d{6}$/;

/**
 * zkRab9M2 (BG6) — kod xatolarining mashina sababi (`data.reason`, gateway
 * `publicErrorData` orqali FE'ga chiqadi; `details` — qolgan urinishlar).
 */
export const MARKET_CANCELLED_PIN_ERROR = {
  invalid: 'market_cancelled_pin_invalid',
  blocked: 'market_cancelled_pin_blocked',
  expired: 'market_cancelled_pin_expired',
  notFound: 'market_cancelled_pin_not_found',
} as const;

const CANCELLED_HANDOVER_MANUAL_REASONS = new Set([
  'QR yirtilgan',
  "QR o'qilmayapti",
  "Label yo'qolgan",
  'QR namlangan yoki xiralashgan',
]);
const CANCELLED_HANDOVER_MANUAL_REASON_MAX_LENGTH = 80;

/**
 * BUYURTMA YARATISHDA FAQAT SUPERADMIN/ADMIN BERA OLADIGAN MAYDONLAR
 * (fix3 C6; RBAC-05, LC-07, LC-14). Gateway'dagi `CREATE_LIFECYCLE_FIELDS`
 * bilan AYNI ro'yxat — bu himoya chuqurligi.
 *
 * Holat va saqlash (custody) zanjiri faqat hayot sikli amallari (HQ qabuli,
 * jo'natish, skan, sotish) orqali o'zgaradi. Market yoki filial xodimi
 * `status:'received'` / `courier_id` / `post_id` yuborib HQ qabulini chetlab
 * o'tardi, `status:'sold'` + rollback esa kassaga soxta chiqim yozdirardi.
 * Boshqa yaratuvchilar uchun bu maydonlar JIMGINA olib tashlanadi: buyurtma
 * sukutdagi NEW, kuryersiz va pochtasiz yaratiladi.
 */
const CREATE_LIFECYCLE_FIELDS = [
  'status',
  'post_id',
  'courier_id',
  'current_batch_id',
  'assigned_at',
  'return_reason',
  'sold_at',
  'canceled_post_id',
  'holder_type',
  'holder_branch_id',
  'holder_courier_id',
  'home_branch_id',
  'parent_order_id',
  'to_be_paid',
  'paid_amount',
  /**
   * fix3b: mijoz OLDINDAN to'lagan qism (hamkor prepaid posilkasi). Kuryer
   * shuncha kam naqd yig'adi (`resolveCollectibleAmount`), ya'ni bu pul
   * maydoni — faqat SUPERADMIN/ADMIN, hamkor (tizim, superadmin roli) va
   * so'rovchisiz ichki chaqiruvlardan. Market va filial xodimida olib
   * tashlanadi: aks holda market "oldindan to'langan" deb kuryerni naqddan
   * ozod qilib, marketga qarzni yo'qotardi.
   */
  'paid_online_amount',
  'qr_code_token',
  'operator_id',
] as const;

/**
 * Joylashuv maydonlari: market (va uning operatori/boti) o'z buyurtmasini
 * istalgan filialga yoki `source:'branch'` bilan SA/admin "Yangi buyurtmalar"
 * ro'yxatidan yashira olmasin. Filial xodimida esa gateway ularni o'zi
 * majburan qo'yadi (o'z filiali, `source='branch'`).
 */
const CREATE_PLACEMENT_FIELDS = ['branch_id', 'source'] as const;

/** `sendCanceledOrders` o'qigan holat — qulf ostida shu holda bo'lishi shart. */
interface CanceledSendGuard {
  status?: string | null;
  canceled_post_id?: string | null;
  holder_type?: string | null;
  holder_courier_id?: string | null;
  holder_branch_id?: string | null;
}

/** KmWO9gTA — sotuvdagi market tarifi va uning manbasi (jurnal uchun). */
interface SaleMarketPricing {
  resolution: MarketTariffResolution;
  /** Dvigatel natijasi; dvigatel ishlatilmagan / javob bermagan bo'lsa null. */
  quote: SaleDeliveryQuote | null;
  /** Shu buyurtma uchun dvigatel yoqilganmi (config + market bayrog'i). */
  engineActive: boolean;
  /** Dvigatel yoqilgan, lekin javob bermagan — sabab (standart narx olindi). */
  engineError: string | null;
  /**
   * (hwTkXsGi) Dvigatel INFRATUZILMA sababli javob bermadi (timeout, 5xx) —
   * standart narx bilan chiqqan 400 (chegara, tarif ulushlarni qoplamaydi)
   * aslida aniqlab bo'lmagan narx: 503 bo'ladi. Dvigatelning aniq 4xx javobi
   * (tarif / sozlama yo'q) — `false`, avvalgi 400 qoladi.
   */
  engineUnavailable: boolean;
}

/** KmWO9gTA — DARVOZA 2 ning dvigatel rejimidagi manbasi. */
interface SaleExtraCostEngineLimit {
  limitAmount: number | null;
  centerBase: number;
  addressBase: number;
}

/**
 * PATCH /orders/:id orqali HECH KIM (superadmin ham) o'zgartira olmaydigan
 * maydonlar (fix3 C6; M11, CODE-03). Birinchi to'rttasi gateway'dagi
 * `PATCH_FORBIDDEN_FIELDS` bilan AYNI; qolganlari gateway DTO'sida umuman yo'q
 * (whitelist ularni 400 bilan rad etadi) — bu yerda himoya chuqurligi uchun.
 *
 * Holat faqat sotish / bekor qilish / qaytarish amallari orqali o'zgaradi:
 * PATCH bilan WAITING→SOLD bo'lsa kassa oyoqlari va hisob-kitob qatori
 * yozilmasdi, SOLD→WAITING esa faqat foydani teskari qilardi. Sotilgan
 * buyurtmada market almashsa pul eski marketda qolib, rollback yangisini
 * teskari yozardi.
 */
const API_UPDATE_FORBIDDEN_FIELDS = [
  'status',
  'market_id',
  'to_be_paid',
  'paid_amount',
  'courier_id',
  'branch_id',
  'current_batch_id',
  'assigned_at',
  'canceled_post_id',
  'sold_at',
  'return_requested',
  'return_reason',
  'market_tariff',
  'courier_tariff',
  'courier_share',
  'branch_share',
  'branch_cashbox_amount',
  'sale_collectible_amount',
  // T0UGh8bL: sotuvda marketga berilgan naqd — faqat sotuv/rollback yozadi.
  'sale_market_paid_amount',
  // Narx tushirib qisman sotuvdan oldingi summa — faqat partly-sell/rollback.
  'partly_sell_original_total_price',
  'extra_cost',
  'proof_files',
  'external_id',
  // Mijoz oldindan to'lagan qism — kuryer shuncha kam naqd yig'adi. Faqat
  // hamkor (Partner API) yangilashi yozadi (`order.update_full`), HTTP PATCH
  // hech qachon (Fnu6PRya).
  'paid_online_amount',
  // BE-135: chekdagi yetkazish summasi — ham faqat hamkor yangilashi.
  'customer_delivery_price',
] as const;

/**
 * PATCH'da faqat SUPERADMIN o'zgartira oladigan maydonlar (CODE-03) —
 * gateway'dagi `PATCH_SUPERADMIN_ONLY_FIELDS` bilan AYNI: pochta, mijoz, QR
 * yorlig'i va manba saqlash zanjiri va ro'yxatlarga ta'sir qiladi.
 */
const API_UPDATE_SUPERADMIN_ONLY_FIELDS = [
  'post_id',
  'customer_id',
  'qr_code_token',
  'source',
] as const;

/** `value` dan `fields` olib tashlangan nusxa (asl obyekt o'zgarmaydi). */
/**
 * `updateFullMany` natijasidagi xato — yakka `order.update` qaytaradigan
 * shakl (`statusCode`, `message`, `reason`): logistics ikkalasini bir xil
 * talqin qiladi (409 `canceled_post_conflict` — «o'zgardi», 4xx — aniq rad).
 */
function toUpdateError(error: unknown): {
  statusCode: number;
  message: string;
  reason?: string;
} {
  // Faqat aniq rad javobi (RpcException) matni uzatiladi; kutilmagan xato
  // (DB va h.k.) matni foydalanuvchiga chiqmaydi — yakka yo'ldagi kabi umumiy.
  if (!(error instanceof RpcException)) {
    return { statusCode: 500, message: 'Buyurtma yangilanmadi' };
  }
  const payload = error.getError() as unknown;
  const body =
    payload && typeof payload === 'object'
      ? (payload as {
          statusCode?: unknown;
          message?: unknown;
          reason?: unknown;
        })
      : null;
  const statusCode = Number(body?.statusCode);
  const message =
    typeof body?.message === 'string' && body.message.trim()
      ? body.message
      : typeof payload === 'string' && payload.trim()
        ? payload
        : 'Buyurtma yangilanmadi';
  return {
    statusCode:
      Number.isFinite(statusCode) && statusCode >= 400 ? statusCode : 500,
    message,
    ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
  };
}

function omitFields<T extends object>(value: T, fields: readonly string[]): T {
  const copy = { ...value } as Record<string, unknown>;
  for (const key of fields) {
    delete copy[key];
  }
  return copy as T;
}

/** `dto` da haqiqatan yuborilgan (undefined emas) maydonlar. */
function presentFields(dto: object, fields: readonly string[]): string[] {
  const record = dto as Record<string, unknown>;
  return fields.filter((key) => record[key] !== undefined);
}

/** Pul summasi tiyinda (numeric(14,2) — suzuvchi nuqta qoldig'isiz solishtirish). */
const toTiyin = (value: unknown): number =>
  Math.round((Number(value) || 0) * 100);

/**
 * VkKDSNNn: Markaziy ombor buyurtmasini HQ pochtasiga biriktirish muddati.
 * Gateway `order.create` ni 8 s kutadi; yaratish yo'lidagi oldingi RPC'lar
 * (hudud ≤2 s, `resolve_source` ≤3 s, `reserve` ≤3 s) bilan birga shu
 * chegaradan oshmasligi kerak — aks holda buyurtma yaratilgan bo'lsa ham
 * mijoz 504 ko'radi va qayta yuborib IKKINCHI buyurtma (va band) yaratadi.
 * Biriktirish ixtiyoriy (`GET /post/new` self-heal oladi), shuning uchun:
 *   - bitta urinish ≤ `HQ_POST_ATTACH_TIMEOUT_MS`;
 *   - `create()` boshidan `HQ_POST_ATTACH_DEADLINE_MS` gacha tugashi shart
 *     (qolgan ~1 s — `findById` va javob uchun);
 *   - `HQ_POST_ATTACH_MIN_MS` dan kam vaqt qolsa — umuman chaqirilmaydi.
 */
export const HQ_POST_ATTACH_TIMEOUT_MS = 2000;
export const HQ_POST_ATTACH_DEADLINE_MS = 7000;
export const HQ_POST_ATTACH_MIN_MS = 500;

/**
 * Rizo qopi (ega 2026-12-09): `receive-by-scan` javobidagi
 * `received_orders` chegarasi (bitta qop skani 200 tadan ko'p posilkaga
 * ochilishi mumkin — javob cheksiz o'smasin).
 */
export const RECEIVED_ORDERS_RESPONSE_LIMIT = 200;

/** `receive-by-scan` javobidagi `received_orders[]` elementi (frontend shu nomlarni o'qiydi). */
export interface ScanReceivedOrder {
  id: string;
  /** `qr_code_token` — posilka yorlig'i. */
  token: string | null;
  /** «EL-…» (`formatOrderNumber`). */
  order_number: string | null;
  customer_name: string | null;
  district_name: string | null;
  total_price: number;
}

/** VkKDSNNn: pochtaga biriktirish uchun qolgan muddat (ms); `0` — chaqirilmaydi. */
export function hqPostAttachTimeoutMs(
  startedAt: number,
  now: number = Date.now(),
): number {
  const elapsed = Math.max(0, now - startedAt);
  const timeoutMs = Math.min(
    HQ_POST_ATTACH_TIMEOUT_MS,
    HQ_POST_ATTACH_DEADLINE_MS - elapsed,
  );
  return timeoutMs >= HQ_POST_ATTACH_MIN_MS ? timeoutMs : 0;
}

/**
 * fix3b (M6) — superadmin kuryer topshirib bo'lgan (COURIER_SETTLED) sotuvni
 * qaytarganda kuryerning `courier_to_branch` qoldig'iga yoziladigan kredit.
 * Tranzaksiyadan OLDIN tekshirilib yig'iladi, ichida esa qulf ostida qayta
 * tasdiqlanadi (`creditRemittedCourierCarry`).
 */
interface RemittedCourierCredit {
  courierId: string;
  /**
   * Kredit sarflanadigan filial. `''` — HQ sotuvi (2026-11-27, faqat D2
   * settled yo'li): kuryer qoldig'i `branch_id` NULL bilan (HQ kuryeri FIFO'si
   * kabi), `branch_to_hq` qoldig'i qulflanmaydi.
   */
  branchId: string;
  /** Qatorning `courier_amount` i — musbat, so'm. */
  amount: number;
  /** Tekshirilgan qator holati (qulf ostida o'zgarmagan bo'lishi shart). */
  status: SettlementStatus;
  /**
   * (SPEC v2 §5) Sotuv qatori bilan birga topshirilgan kechiktirilgan E
   * zanjir qatorlari (kuryer −E): qoldiqqa `amount + deferredChainAmount`
   * kredit bo'ladi — bugungi «tasdiqsiz E» ning bitta qatori summasi.
   */
  deferredChainAmount?: number;
}

/**
 * D2 (2026-11-19) — superadmin HQ'ga o'tgan / market to'langan / filial
 * to'lagan sotuvni qaytarganda daftar teskarisi (`planSettledRollbackLedger`).
 * Summalar so'mda; `snapshot` — tiyinda, qulf ostida qayta tekshiriladi.
 */
interface SettledRollbackLedger {
  status: SettlementStatus;
  branchId: string;
  marketId: string;
  /** `branch_to_hq` qoldig'iga kredit (filial amalda bergan pul). */
  branchCredit: number;
  /** `hq_to_market` qoldig'iga += (market amalda olgan pul — oldindan olgan). */
  marketDebit: number;
  snapshot: {
    courier_amount: number;
    branch_amount: number;
    market_amount: number;
    market_paid_by_branch_amount: number;
  };
}

/** Kuryer qoldig'iga yoziladigan kredit: sotuv qatori + ishlatilgan zanjir (−E). */
function remittedCarryCredit(credit: RemittedCourierCredit): number {
  return (
    (toTiyin(credit.amount) + toTiyin(credit.deferredChainAmount ?? 0)) / 100
  );
}

/** Zanjir qarzlari yig'indisi, so'm (manfiy — qarz). */
function chainDebitTotal(debits: Array<{ amount: number }>): number {
  return debits.reduce((sum, debit) => sum + toTiyin(debit.amount), 0) / 100;
}

/** Qoldiq tomonlari id tartibi (raqamli id lar uchun barqaror). */
function byPartyId(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * (SPEC v2 §5) Rollback'da tasdiqlangan kechiktirilgan E qatorlari bilan nima
 * qilinadi (`planDeferredExtraCostRows`). Ro'yxatda yo'q qatorlar
 * boshlang'ich holatida — oddiy o'chiriladi.
 */
interface DeferredExtraCostRowPlan extends DeferredChainLedger {
  /** Boshqa buyurtma HQ→market FIFO'si ishlatgan market qatorlari (joyida qoladi, +E kompensatsiya). */
  consumedMarketRows: OrderSettlement[];
  /**
   * (ega 2026-12-23) Boshlang'ich holatidan o'tgan (ishlatilgan) zanjir
   * qatorlari — o'chiriladi, ishlatilgan qismi `courierDebits` /
   * `branchDebits` bilan qoldiqqa teskari yoziladi (`deferred-chain-rollback.ts`).
   */
  consumedChainRows: OrderSettlement[];
}

/**
 * Hamkor / tashqi tizimga yuboriladigan holat harakati. `received` va
 * `on_the_road` (T1 K3) — faqat hamkor webhooki (`integration.partner.
 * webhook.enqueue`), eski adapter yo'li (`integration.sync.enqueue`) olmaydi.
 */
type ExternalSyncAction =
  | 'sold'
  | 'canceled'
  | 'paid'
  | 'rollback'
  | 'waiting'
  | 'received'
  | 'on_the_road';

const PARTNER_ONLY_SYNC_ACTIONS: ReadonlySet<ExternalSyncAction> =
  new Set<ExternalSyncAction>(['received', 'on_the_road']);

/**
 * E6 (2026-12-11) — hamkor webhookiga qisman sotuv / qolgan qism tafsiloti.
 * `partner-partial-sale.ts` va MARKETPLACE_API.md §6.5.4 ga qarang.
 */
type PartnerSyncExtras = {
  /** Ota posilka sotuv hodisasida — sotilgan / qolgan qism. */
  partialSale?: PartnerPartialSale | null;
  /** Qolgan qism qatorlari ma'lum bo'lsa (aks holda bazadan o'qiladi). */
  remainderItems?: PartnerSaleItem[] | null;
  /** `merged` hodisasida — qolgan qism qo'shilgan buyurtma. */
  mergedIntoOrderId?: string | null;
};

/** Ota zanjiri bo'ylab hamkor posilkasini izlash chuqurligi (bola → nabira). */
const PARTNER_REMAINDER_MAX_DEPTH = 5;
/** `GET /partner/shipments/:id` dagi qolgan qismlar chegarasi (javob o'smasin). */
const PARTNER_REMAINDER_MAX_ROWS = 50;

/** Tracking: jo'natilgan pochta boshqa filialga o'tkazildi (holat o'zgarmaydi). */
export const POST_BRANCH_REASSIGNED_TRACKING_ACTION = 'post_branch_reassigned';
/**
 * Tracking: HQ bekor qilingan buyurtmani jo'natgan filialga qaytardi («Filialga
 * qaytarish»; holat o'zgarmaydi — `cancelled (sent)`).
 */
export const CANCELLED_POST_RETURNED_TRACKING_ACTION =
  'cancelled_post_returned';
/**
 * CY4FfGex — Tracking: HQ «Rad etilgan → Tezkor qabul»da filialdagi
 * (pochtasiz) bekor buyurtmani skaner bilan qabul qildi (holat o'zgarmaydi —
 * `cancelled`, holder → HQ).
 */
export const HQ_CANCELLED_SCAN_RECEIVED_TRACKING_ACTION =
  'cancelled_hq_scan_received';
/**
 * Ega 2026-12-26 (EL-110850): superadmin sotilgan / to'langan buyurtmani
 * «Bekor qilindi»ga qaytardi va posilka Bosh ofisda deb belgiladi (rollback
 * `parcel_place: hq`) — tarixda «Qaytarishda posilka Bosh ofisda deb
 * belgilandi (oldin: …)» qatori.
 */
export const ROLLBACK_PARCEL_HQ_TRACKING_ACTION = 'rollback_parcel_marked_hq';
/**
 * CY4FfGex — `hq_cancelled_receive` qulf ostida mos kelmadi: buyurtma shu
 * orada qabul qilingan, pochtaga solingan yoki holati o'zgargan.
 */
export const HQ_CANCELLED_RECEIVE_CONFLICT_REASON =
  'hq_cancelled_receive_conflict';
/**
 * CY4FfGex `hq_cancelled_receive` belgisi: qaysi filialdan
 * (`from_branch_id`) yoki — ega 2026-12-21 — qaysi kuryerdan
 * (`from_courier_id`) olindi. Ikkalasidan biri.
 */
export type HqCancelledReceiveMarker = {
  from_branch_id?: string | null;
  from_courier_id?: string | null;
};
/**
 * Tracking: kuryer yangi pochtadagi buyurtma kelmaganini bildirdi — qaytarish
 * so'rovi («Bu buyurtma kelmagan»). Ega talabi 2026-12-04: buyurtma kuryerda
 * «Kutilmoqda» qoladi — qator `on the road → waiting` bilan yoziladi
 * (`courier_return_hold`); eski qatorlar — `on the road → on the road`.
 */
export const COURIER_RETURN_REQUESTED_TRACKING_ACTION =
  'courier_return_requested';
/**
 * Tracking (2026-12-04): kuryer «topilmagan» deb so'rov yuborgan buyurtmani
 * topdi (o'z pochtasida QR'ini skanerladi) — so'rov qaytarib olindi, buyurtma
 * kuryerda «Kutilmoqda» qoladi.
 */
export const COURIER_RETURN_WITHDRAWN_TRACKING_ACTION =
  'courier_return_withdrawn';
/**
 * Tracking (2026-12-04): kuryer qaytarish so'rovi «Qaytarish»da ko'rib
 * chiqildi, holat o'zgarmadi (`waiting`). Tasdiq — kuryerdan omborga
 * (custody o'zgaradi), rad — kuryerda qoladi.
 */
export const RETURN_REQUEST_APPROVED_TRACKING_ACTION =
  'return_request_approved';
export const RETURN_REQUEST_REJECTED_TRACKING_ACTION =
  'return_request_rejected';
/**
 * Tracking: filial menejeri HQ → filial o'tkazma pochtasidagi buyurtma
 * filialga kelmaganini bildirdi — qaytarish so'rovi (holat o'zgarmaydi —
 * `on the road`). Kuryer qatoridan farqi — kim bildirgani tarixda ko'rinadi.
 */
export const BRANCH_RETURN_REQUESTED_TRACKING_ACTION =
  'branch_return_requested';
/**
 * `return_request_review` (logistics «Qaytarish» tasdig'i / radi) qulf
 * ostida mos kelmadi — buyurtma shu orada qabul qilingan yoki ko'rib
 * chiqilgan. Logistics bu sababni «eskirgan tanlov» deb o'tkazib yuboradi.
 */
export const RETURN_REQUEST_REVIEW_CONFLICT_REASON =
  'return_request_review_conflict';
/**
 * `post_receive_guard` (logistics `receivePost`) qulf ostida mos kelmadi —
 * buyurtma shu orada pochtadan chiqqan (masalan HQ «Qaytarish» tasdig'i).
 */
export const POST_RECEIVE_CONFLICT_REASON = 'post_receive_conflict';
/**
 * COURIER-SCAN — `courier_scan_guard` (logistics `scan-assign`) qulf ostida
 * mos kelmadi: shu orada buyurtmani boshqa kuryer olgan yoki holati / pochtasi
 * o'zgargan (ikki kuryer bir vaqtda skanlasa — faqat bittasi oladi).
 */
export const COURIER_SCAN_CONFLICT_REASON = 'courier_scan_conflict';
/**
 * `canceled_send_guard` (logistics `sendCanceledOrders`) qulf ostida mos
 * kelmadi — bekor buyurtma shu orada boshqa pochtaga solingan, HQ skan bilan
 * qabul qilgan yoki qayta ochilgan.
 */
export const CANCELED_SEND_CONFLICT_REASON = 'canceled_send_conflict';

/**
 * (hwTkXsGi) Qo'shimcha xarajat so'rovi yopilish (`void` / `reversed`)
 * sabablari — `closed_reason` ga yoziladi va 409 javobida ko'rinadi.
 */
export const EXTRA_COST_CLOSE_REASON = {
  executed: "Buyurtma boshqa so'rov bilan yakunlandi — eski so'rov yopildi",
  rolledBack: 'Buyurtma orqaga qaytarildi',
  reversed: 'Buyurtma orqaga qaytarildi — tasdiqlangan xarajat teskari yozildi',
  orderMissing: "buyurtma topilmadi yoki o'chirilgan",
  notWaiting: (status: string) =>
    `buyurtma endi «kutilmoqda» holatida emas (${status})`,
  statusChanged: (status: string) =>
    `so'rov ochilgandan keyin buyurtma holati o'zgargan (${status})`,
  /** (SPEC v2) Kechiktirilgan so'rov: buyurtma amal oilasidan chiqib ketgan. */
  outsideFamily: (status: string) =>
    `buyurtma holati endi amalga mos emas (${status})`,
  superseded: (action: string, amount: number, oldAction: string) =>
    `Yangi so'rov bilan almashtirildi (${action}, ${amount} so'm) — ` +
    `eski ${oldAction} so'rovi yopildi`,
  failed: (message: string) => `amalni bajarib bo'lmadi: ${message}`,
} as const;

/** `lockWaitingOrder` va sotuv/bekor/qisman sotuvning WAITING tekshiruvi. */
const ORDER_NOT_WAITING_MESSAGE =
  'Buyurtma topilmadi yoki kutilmoqda (waiting) holatida emas';

/**
 * (hwTkXsGi) Qayta ijroda 404 bo'lib ko'rinadigan, lekin xizmat javob
 * bermagani ham bo'lishi mumkin: lookup'lar (`getMarketsByIds`,
 * `getCouriersByIds`, `getUserById`, `getCashboxByUser`) RPC xatosini yutib
 * bo'sh qaytaradi. Bunday xatoda so'rov faqat market / so'rov yozgan xodim
 * identity'da haqiqatan o'chirilgani aniq bo'lsa yopiladi
 * (`extraCostPartyDeleted`), aks holda `pending` qoladi.
 */
const EXTRA_COST_INFRA_MESSAGES: readonly RegExp[] = [
  /^(Market|Kuryer|Menejer) topilmadi$/,
  /kassasi topilmadi/,
];

/**
 * (hwTkXsGi) Tasdiqlangan so'rovni qayta ijro: «tasdiqlandi» sotuv bilan
 * BITTA tranzaksiyada yoziladi (`applyExtraCostApprovalsOnExecution`).
 */
export type ExtraCostApprovalClaim = {
  id: string;
  patch: Pick<
    OrderExtraCostApproval,
    'decided_by_user_id' | 'decided_at' | 'decision_comment' | 'auto_approved'
  >;
};

/** Marketning qo'shimcha xarajat sozlamalari (identity `find_by_ids`). */
type ExtraCostMarketPolicy = {
  extra_cost_requires_approval?: boolean | null;
  extra_cost_paid_by_post?: boolean | null;
};

type ExtraCostTariffs = {
  tariff_home?: number | string | null;
  tariff_center?: number | string | null;
};

/** Sotish / bekor qilish / qisman sotishning ichki (RMQ'dan kelmaydigan) parametrlari. */
export type ExtraCostExecutionOptions = {
  extraCostApproval?: ExtraCostApprovalClaim;
};

/** `sellOrder` ichki opsiyalari (ega 2026-12-18 — kuryerga xabar). */
export type SellExecutionOptions = ExtraCostExecutionOptions & {
  courierNotice?: 'batch';
};

/**
 * (GykuOz8f) Tasdiqsiz DARHOL yozilayotgan xarajat (tasdiq o'chiq market
 * yoki qayta ijro bo'lmagan har qanday yo'l) — sotish / bekor qilish /
 * qisman sotish tranzaksiyasi `approved` + `immediate` qatorini yozadi.
 */
type ExtraCostImmediateWrite = {
  action: ExtraCostApprovalAction;
  amount: number;
  marketId: string | null | undefined;
  proofFiles: string[];
  payload: Record<string, unknown>;
  /** (SPEC v2) Qaysi tovarlar uchun — snapshot. */
  items?: ExtraCostApprovalItem[];
};

/**
 * (GykuOz8f) So'rov yozgan xodimga xabar uchun UPDATE … RETURNING ustunlari
 * (tranzaksiya ichida RPC yo'q — matn shu qatordan yasaladi).
 */
const EXTRA_COST_NOTICE_COLUMNS = [
  'id',
  'order_id',
  'market_id',
  'requested_by_user_id',
  'action',
  'amount',
  'status',
  'closed_reason',
  // (SPEC v2) kechiktirilgan so'rov matni boshqacha.
  'mode',
];

/**
 * (hwTkXsGi) So'rov yopilgan: `closeReason` bor — tasdiqlab bo'lmaydi va
 * so'rov shu sabab bilan `void` qilinadi; `null` — qarorni boshqa joy
 * allaqachon yozgan (so'rovga tegilmaydi). Ikkalasi ham 409 «Bu so'rov
 * allaqachon yakunlangan» — Telegram ✅ va veb shu matnni tanib tugmalarni
 * olib tashlaydi.
 */
export class ExtraCostRequestClosedError extends RpcException {
  constructor(readonly closeReason: string | null = null) {
    super({
      statusCode: 409,
      message: closeReason
        ? `Bu so'rov allaqachon yakunlangan — ${closeReason}`
        : "Bu so'rov allaqachon yakunlangan",
    });
  }
}

/**
 * Order lifecycle: the write/mutation core (create/receive/sell/partly-sell/
 * cancel/could-not-deliver/rollback/return/provider-mark/market-cancelled
 * handover/update/delete) plus the settlement WRITE helpers that run inside its
 * transactions (recordSaleSettlement/resetSettlementOnRollback). Final god-object
 * decomposition step; OrderServiceService is now the read/query surface. Shared
 * resolvers come from the injected OrderLookupService; a few pure leaf helpers
 * (badRequest/notFound/findById/handleDbError/tracking renderers/
 * resolveBranchTrackingLabel) are duplicated (used by both halves).
 */
/**
 * Skan auditi 2026-11-28 — muddatli qabul (`order.receive`, gateway 8 s kutadi):
 *   - takroriy so'rov birinchisini muddatdan shuncha oldin kutishni to'xtatadi (409);
 *   - har RPC'ga kamida shuncha vaqt beriladi va muddatdan shuncha zaxira qoldiriladi.
 */
const RECEIVE_IN_PROGRESS_MARGIN_MS = 1_000;
const RECEIVE_MIN_RPC_TIMEOUT_MS = 500;
const RECEIVE_RPC_MARGIN_MS = 300;

@Injectable()
/**
 * Q-B ko'rib chiqish (2): `markByProvider` tranzaksiyasi ichida buyurtma
 * qulf ostida qayta o'qilganda holat o'zgarib chiqdi (parallel kargo
 * hodisasi) — tranzaksiya bekor qilinadi va amal yangi holat bilan qayta
 * baholanadi.
 */
class ProviderMarkStatusMoved extends Error {}

export class OrderLifecycleService {
  private readonly logger = new Logger(OrderLifecycleService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepo: Repository<OrderItem>,
    @InjectRepository(OrderTracking)
    private readonly orderTrackingRepo: Repository<OrderTracking>,
    @InjectRepository(OrderCustodyEvent)
    private readonly orderCustodyEventRepo: Repository<OrderCustodyEvent>,
    @InjectRepository(OrderSettlement)
    private readonly orderSettlementRepo: Repository<OrderSettlement>,
    @InjectRepository(OrderExtraCostApproval)
    private readonly extraCostApprovalRepo: Repository<OrderExtraCostApproval>,
    @InjectRepository(BranchTransferBatchItem)
    private readonly transferBatchItemRepo: Repository<BranchTransferBatchItem>,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Inject('FILE') private readonly fileClient: ClientProxy,
    private readonly outbox: OutboxService,
    private readonly activityLog: ActivityLogService,
    private readonly lookup: OrderLookupService,
    private readonly custody: OrderCustodyService,
    // (ePpLHPX2) Kuryerga biriktirish → `order.assigned_to_courier` (outbox).
    // Ixtiyoriy: eski spec'lar lifecycle'ni usiz quradi — u holda bildirishnoma yo'q.
    @Optional()
    private readonly orderNotifications?: OrderNotificationService,
    // 6kHnNH9j: ombor ↔ buyurtma (band/chiqim/qaytish). Ixtiyoriy — usiz
    // (eski spec'lar) hamma buyurtma HQ va ombor RPC'si chaqirilmaydi.
    @Optional()
    private readonly orderWarehouse?: OrderWarehouseService,
    // (SPEC v2) Qo'shimcha xarajat tovar nomlari (katalog). Ixtiyoriy — usiz
    // nom `product_name` / «Tovar #id».
    @Optional()
    @Inject('CATALOG')
    private readonly catalogClient?: ClientProxy,
    // (SPEC v2) Kechiktirilgan E tasdig'idan keyin hisob-kitob «turtki»si.
    // Ixtiyoriy — usiz turtki yo'q (qoldiq keyingi to'lovda qo'llanadi).
    @Optional()
    private readonly settlementService?: OrderSettlementService,
  ) {}

  // ===== leaf helpers duplicated from OrderServiceService =====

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
      // (lQjt6sKP) DB to'sig'i: bitta eski buyurtmaga ikkinchi faol
      // almashtirish (kod darajasidagi FOR UPDATE tekshiruvining ortida).
      if (
        pgError?.code === '23505' &&
        (rawMessage.includes('UQ_ORDER_REPLACEMENT_OF') ||
          (pgError as { constraint?: string }).constraint ===
            'UQ_ORDER_REPLACEMENT_OF')
      ) {
        throw new RpcException({
          statusCode: 400,
          message:
            'Bu buyurtma allaqachon almashtirishga belgilangan — ' +
            'bitta buyurtma faqat bir marta almashtiriladi',
        });
      }
    }
    throw error;
  }

  /** To'plam ichida (`updateFullMany`) bir xil so'rov natijasi qayta ishlatiladi. */
  private memoTrackingLookup(
    key: string,
    load: () => Promise<string | null>,
  ): Promise<string | null> {
    const memo = trackingLookupMemo.getStore();
    if (!memo) return load();
    const cached = memo.get(key);
    if (cached) return cached;
    const pending = load();
    memo.set(key, pending);
    return pending;
  }

  private async resolveBranchTrackingLabel(
    branchId?: string | null,
    requester?: { id?: string; roles?: string[] } | null,
  ): Promise<string | null> {
    const id = String(branchId ?? '').trim();
    if (!id) {
      return null;
    }
    const viewer = requester?.id
      ? `${String(requester.id)}:${(requester.roles ?? []).join(',')}`
      : 'system';
    return this.memoTrackingLookup(`branch:${id}:${viewer}`, () =>
      this.fetchBranchTrackingLabel(id, requester),
    );
  }

  private async fetchBranchTrackingLabel(
    id: string,
    requester?: { id?: string; roles?: string[] } | null,
  ): Promise<string | null> {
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
   * o10nrbkB (BG5) — foydalanuvchi (kuryer) ismi tracking jumlasi uchun.
   * identity javob bermasa — `null` (tracking baribir yoziladi).
   */
  private async resolveUserTrackingName(
    userId?: string | null,
  ): Promise<string | null> {
    const id = String(userId ?? '').trim();
    if (!id) return null;
    return this.memoTrackingLookup(`user:${id}`, () =>
      this.fetchUserTrackingName(id),
    );
  }

  private async fetchUserTrackingName(id: string): Promise<string | null> {
    try {
      const response = await rmqSend<{
        data?: Array<{ id?: unknown; name?: unknown }>;
      }>(
        this.identityClient,
        { cmd: 'identity.user.find_by_ids' },
        { ids: [id] },
        { timeoutMs: 3000, retries: 0 },
      );
      const user = (Array.isArray(response?.data) ? response.data : []).find(
        (row) =>
          (typeof row?.id === 'string' || typeof row?.id === 'number') &&
          String(row.id) === id,
      );
      const name = typeof user?.name === 'string' ? user.name.trim() : '';
      return name || null;
    } catch {
      return null;
    }
  }

  /**
   * vbu7Wr3o — holat o'zgarishi tracking'ining YOZUV paytidagi qo'shimchalari
   * (bekor pochta qabulidan tashqari):
   *   #1 pochta qabuli (`on the road → waiting`, logistics qabul izohi bilan,
   *      so'rovchi bor) — `post_received` amali, «<Filial> pochtani qabul
   *      qildi» / «Kuryer <ism> pochtani qabul qildi», metadata: `post_id` +
   *      `branch_name` (filial) yoki `courier_name` (kuryer);
   *   #2 HQ → filial jo'natish (`received → on the road`, `branch_id`
   *      uzatilgan) — metadata: `post_id` + manzil filial `branch_name`.
   *      Frontend jumlasi («… HQ'dan X filialiga jo'natdi») nomni shu
   *      metadata'dan oladi; ilgari u buyurtmaning JORIY filialidan olinardi —
   *      HQ'ga qaytgan buyurtmada «HQ Toshkent filialiga» chiqardi.
   * Metadata'da `*_branch_id` kalitlari ATAYIN yo'q: frontend id kalitini
   * buyurtmaning joriy filiali nomi bilan "tiklaydi" (yana o'sha xato).
   * Nom olinmasa (branch-service/identity javob bermasa) ham yozuv yoziladi.
   */
  private async resolveStatusTrackingExtras(
    oldStatus: Order_status,
    order: Order,
    branchChanged: boolean,
    requester?: {
      id?: string;
      roles?: string[];
      note?: string | null;
      courier_return_hold?: {
        post_id?: string | null;
        source?: 'post_receive' | 'not_arrived' | null;
      } | null;
      canceled_post_unreceived?: CanceledPostUnreceived | null;
    },
  ): Promise<{
    action?: string;
    description?: string;
    metadata: Record<string, unknown>;
  } | null> {
    if (oldStatus === order.status) return null;
    const postId = order.post_id ? String(order.post_id) : null;
    const requesterId = String(requester?.id ?? '').trim();

    // Ega 2026-12-20: bekor pochtada qabul qilinmadi — jo'natuvchiga qaytdi.
    const unreceived = requester?.canceled_post_unreceived;
    if (
      unreceived &&
      oldStatus === Order_status.CANCELLED_SENT &&
      order.status === Order_status.CANCELLED
    ) {
      const courierId =
        order.holder_type === OrderHolderType.COURIER
          ? String(order.holder_courier_id ?? '').trim() || null
          : null;
      const courierName = courierId
        ? await this.resolveUserTrackingName(courierId)
        : null;
      return {
        action: CANCELLED_POST_UNRECEIVED_TRACKING_ACTION,
        description: describeCancelUnreceived({
          byHq: Boolean(unreceived.by_hq),
          byBranchName: unreceived.by_branch_name ?? null,
          holderType: order.holder_type,
          courierName,
          branchName: unreceived.to_branch_name ?? null,
        }),
        metadata: {
          canceled_post_id: unreceived.post_id ?? null,
          by_hq: Boolean(unreceived.by_hq),
          by_branch_id: unreceived.by_branch_id ?? null,
          by_branch_name: unreceived.by_branch_name ?? null,
          returned_to: courierId ? 'COURIER' : 'BRANCH',
          courier_id: courierId,
          courier_name: courierName,
          to_branch_id: order.holder_branch_id ?? null,
          to_branch_name: unreceived.to_branch_name ?? null,
        },
      };
    }

    // Ega talabi 2026-12-04: pochtada topilmagan buyurtma kuryerda
    // «Kutilmoqda» qoladi — tarixda BITTA qator: «qaytarish so'rovi
    // yuborildi» (`on the road → waiting`), «Kuryer pochtani qabul qildi»
    // EMAS (`post_received` qatori shu buyurtma uchun yozilmaydi).
    const courierReturnHold = requester?.courier_return_hold;
    if (
      courierReturnHold &&
      oldStatus === Order_status.ON_THE_ROAD &&
      order.status === Order_status.WAITING &&
      order.return_requested === true
    ) {
      const courierName = requesterId
        ? await this.resolveUserTrackingName(requesterId)
        : null;
      const isPostReceive = courierReturnHold.source === 'post_receive';
      return {
        action: COURIER_RETURN_REQUESTED_TRACKING_ACTION,
        description: isPostReceive
          ? "Pochta qabul qilindi, bu buyurtma pochtada topilmadi — qaytarish so'rovi yuborildi, buyurtma kuryerda «Kutilmoqda» qoldi"
          : "Kuryer buyurtma kelmaganini bildirdi — qaytarish so'rovi yuborildi, buyurtma kuryerda «Kutilmoqda» qoldi",
        metadata: {
          post_id: courierReturnHold.post_id ?? postId,
          courier_name: courierName,
          source: isPostReceive ? 'post_receive' : 'not_arrived',
        },
      };
    }

    // COURIER-SCAN (ega, 2026-11-17): kuryer skani = qabul — «Kuryer <ism>
    // skan bilan oldi» / «… skani bilan filialga qabul qilindi», «Kuryer
    // pochtani qabul qildi» (`post_received`) EMAS.
    const courierScanKind =
      requesterId && order.status === Order_status.WAITING
        ? courierScanKindOfNote(requester?.note)
        : null;
    if (courierScanKind) {
      return this.resolveCourierScanTrackingExtras(
        courierScanKind,
        order,
        requesterId,
      );
    }

    const receiveKind =
      oldStatus === Order_status.ON_THE_ROAD &&
      order.status === Order_status.WAITING &&
      requesterId
        ? postReceiveKindOfNote(requester?.note)
        : null;
    if (receiveKind === 'COURIER') {
      const courierName = await this.resolveUserTrackingName(requesterId);
      return {
        action: POST_RECEIVED_TRACKING_ACTION,
        description: courierName
          ? `Kuryer ${courierName} pochtani qabul qildi`
          : 'Kuryer pochtani qabul qildi',
        metadata: { post_id: postId, courier_name: courierName },
      };
    }
    if (receiveKind === 'BRANCH') {
      const branchName = await this.resolveBranchName(order.branch_id);
      return {
        action: POST_RECEIVED_TRACKING_ACTION,
        description: branchName
          ? `${branchName} pochtani qabul qildi`
          : 'Filial pochtani qabul qildi',
        metadata: { post_id: postId, branch_name: branchName },
      };
    }

    if (
      oldStatus === Order_status.RECEIVED &&
      order.status === Order_status.ON_THE_ROAD &&
      branchChanged &&
      order.branch_id
    ) {
      const branchName = await this.resolveBranchName(order.branch_id);
      return branchName
        ? { metadata: { post_id: postId, branch_name: branchName } }
        : null;
    }
    return null;
  }

  /**
   * COURIER-SCAN — kuryer skani tarix qatori (`courier_scan_received` yoki
   * `branch_post_received_by_courier_scan`). Nomlar YOZUV paytida olinadi
   * (metadata'da `*_branch_id` yo'q — vbu7Wr3o bilan bir xil sabab); nom
   * olinmasa ham yozuv yoziladi.
   */
  private async resolveCourierScanTrackingExtras(
    kind: 'TAKE' | 'BRANCH_RECEIVE',
    order: Order,
    courierId: string,
  ): Promise<{
    action: string;
    description: string;
    metadata: Record<string, unknown>;
  }> {
    const postId = order.post_id ? String(order.post_id) : null;
    const courierName = await this.resolveUserTrackingName(courierId);
    if (kind === 'BRANCH_RECEIVE') {
      const branchName = await this.resolveBranchName(order.branch_id);
      return {
        action: BRANCH_POST_RECEIVED_BY_COURIER_SCAN_TRACKING_ACTION,
        description: courierName
          ? `Kuryer ${courierName} skani bilan filialga qabul qilindi`
          : 'Kuryer skani bilan filialga qabul qilindi',
        metadata: {
          post_id: postId,
          branch_name: branchName,
          courier_name: courierName,
        },
      };
    }
    return {
      action: COURIER_SCAN_RECEIVED_TRACKING_ACTION,
      description: courierName
        ? `Kuryer ${courierName} skan bilan oldi`
        : 'Kuryer skan bilan oldi',
      metadata: { post_id: postId, courier_name: courierName },
    };
  }

  /**
   * fL79tFbs (BG2) — filial (HQ ham filial) ning ko'rinadigan NOMI — marketga
   * topshirish tracking'idagi `metadata.branch_name` uchun (frontend tarix
   * jumlasida joy shundan). Tranzaksiyadan OLDIN chaqiriladi; branch-service
   * javob bermasa — `null`, topshirish to'xtamaydi.
   */
  private async resolveBranchName(
    branchId?: string | null,
  ): Promise<string | null> {
    const id = String(branchId ?? '').trim();
    if (!id) return null;
    try {
      const response = await rmqSend<{ data?: { name?: string | null } }>(
        this.branchClient,
        { cmd: 'branch.find_by_id' },
        { id, requester: { id: 'system', roles: [Roles.SUPERADMIN] } },
        // Faqat tracking matni uchun nom — topshirishni gateway (8 s) timeout'iga yetkazmasin.
        { attachRequestId: false, retries: 0, timeoutMs: 1500 },
      );
      const name = String(response?.data?.name ?? '').trim();
      return name || null;
    } catch {
      return null;
    }
  }

  async findById(id: string) {
    let order: Order | null;
    try {
      order = await this.orderRepo.findOne({
        where: { id, isDeleted: false },
        relations: { items: true, branch: true },
      });
    } catch (error) {
      this.handleDbError(error);
    }
    if (!order) {
      this.notFound(`Buyurtma ${formatOrderRef(id)} topilmadi`);
    }
    return order;
  }

  /**
   * E1 (2026-12-09): shu market + hamkor `external_id` bilan FAOL tashqi
   * buyurtma bormi (id, eng eskisi). Hamkor yaratish kaliti qayta
   * egallanganda (`reclaimFailed`) dublikatga qarshi tekshiruv: avvalgi
   * urinish commit bo'lib keyin yiqilgan bo'lsa, buyurtma shu yerda topiladi.
   * O'chirilgan buyurtma (yokjwjXG — pochtadan o'chirilgan) hisobga olinmaydi.
   * Bo'sh qiymat — null (TypeORM bo'sh shartni tashlab IXTIYORIY qatorni
   * qaytarmasin).
   */
  async findActivePartnerOrderId(
    marketId: string | number | null | undefined,
    externalId: string | null | undefined,
  ): Promise<string | null> {
    const market = String(marketId ?? '').trim();
    const external = String(externalId ?? '').trim();
    if (!/^\d{1,19}$/.test(market) || !external) {
      return null;
    }
    const row = await this.orderRepo.findOne({
      where: {
        market_id: market,
        external_id: external,
        source: Order_source.EXTERNAL,
        isDeleted: false,
      },
      select: { id: true },
      order: { id: 'ASC' },
    });
    return row ? String(row.id) : null;
  }

  /**
   * `last_handover_by` uchun aktyor id'si — FAQAT raqamli bo'lsa.
   *
   * ⚠️ NEGA KERAK. Ustun `bigint`, lekin aktyor har doim ham haqiqiy
   * foydalanuvchi emas: hamkor (Partner API) oqimi sun'iy id yuboradi
   * (`partner:1`), chunki uning ortida foydalanuvchi turmaydi. Bunday satr
   * bigint ustunga yozilganda Postgres `22P02` beradi va BUTUN buyurtma
   * yaratish tranzaksiyasi qaytadi.
   *
   * Aynan shu sabab hamkordan kelgan birinchi posilka yaratilmadi: xato
   * "ID qiymatlari raqam ko'rinishida bo'lishi kerak" bo'lib chiqardi va
   * qaysi maydon aybdor ekani ko'rinmasdi.
   *
   * Audit izi YO'QOLMAYDI: `order_tracking.changed_by` va
   * `order_custody_events.changed_by` — `varchar`, ular sun'iy id'ni o'z
   * holicha saqlaydi. Bu yerda esa "foydalanuvchi yo'q" degani `null`.
   */
  private numericActorId(actorId?: string | number | null): string | null {
    const raw = String(actorId ?? '').trim();
    return /^\d+$/.test(raw) ? raw : null;
  }

  private async resolveBranchIdForOrder(
    explicitBranchId: string | null | undefined,
    requester?: { id: string; roles?: string[]; branch_id?: string | null },
  ): Promise<string> {
    if (explicitBranchId) {
      return String(explicitBranchId);
    }

    // JWT now carries branch_id; prefer it to avoid a per-request RMQ hop to branch-service.
    if (requester?.branch_id) {
      return String(requester.branch_id);
    }

    if (requester?.id) {
      try {
        const response = await rmqSend<{
          data?: { branch_id?: string | null };
        }>(
          this.branchClient,
          { cmd: 'branch.user.find_by_user' },
          { user_id: String(requester.id), requester },
          { attachRequestId: false, retries: 1 },
        );
        const branchId = response?.data?.branch_id;
        if (branchId) {
          return String(branchId);
        }
      } catch {
        // fall through to HQ fallback
      }
    }

    const hqId = await this.lookup.getHqBranchId();
    if (hqId) {
      return hqId;
    }

    throw new RpcException({
      statusCode: 500,
      message:
        'Cannot resolve branch_id for order: no explicit/JWT/assigned branch and HQ fallback unavailable',
    });
  }

  /**
   * Queue a search-index upsert via the Outbox. Pass `manager` to enqueue the
   * event inside the same transaction as the order mutation — that way commit
   * is atomic (search event is logged iff the order change persists). If
   * `manager` is omitted, the enqueue runs on the default connection (legacy
   * post-commit pattern, retained only for non-transactional callers).
   */
  private async syncOrderToSearch(
    order: Order,
    manager?: EntityManager,
  ): Promise<void> {
    /**
     * Rizo qopi (ega 2026-12-09): skanergacha yashirin hamkor posilkasi
     * global qidiruvga TUSHMAYDI (yaratish, hamkor tahriri/bekor qilishi —
     * hammasi shu yerdan o'tadi). Qabulda (`receiveNewOrders`) bayroq
     * tushiriladi va posilka o'sha tranzaksiyada indekslanadi.
     */
    if (order?.intake_hidden === true) return;
    try {
      await this.outbox.enqueue(
        'SEARCH',
        'search.index.upsert',
        orderSearchDocument(order),
        { manager },
      );
    } catch (err) {
      // When called inside a TX, re-throw so the surrounding rollback fires;
      // post-commit callers (legacy) ignore enqueue failures as before.
      if (manager) {
        throw err;
      }
    }
  }

  private async removeOrderFromSearch(
    orderId: string,
    manager?: EntityManager,
  ): Promise<void> {
    try {
      await this.outbox.enqueue(
        'SEARCH',
        'search.index.remove',
        {
          source: 'order',
          type: 'order',
          sourceId: orderId,
        },
        { manager },
      );
    } catch (err) {
      if (manager) {
        throw err;
      }
    }
  }

  private forbidden(message: string): never {
    throw new RpcException({ statusCode: 403, message });
  }

  private hashHandoverToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * MCR — market ekranidagi QR. Apparat (klaviatura-wedge) skaner uni KLAVIATURA kabi yozadi, harf registri esa
   * Shift / Caps Lock'ga bog'liq: skaner Caps Lock holatini noto'g'ri bilsa (ko'pincha birinchi skanda) katta-kichik
   * harf almashadi. base64url'da ikkala registr ham, `-` / `_` (Shift+Minus) ham bor edi — xesh mos kelmasdi,
   * birinchi skan «QR topilmadi», ikkinchisi o'tardi (2026-11-15). Endi MCR — faqat kichik hex (registrsiz
   * belgilar; BeePost 91a55e8c bilan bir xil sabab), tekshiruv esa registrni e'tiborsiz qoldiradi
   * (`canonicalMarketQrToken`). MHA skanerlanmaydi (JSON'da keladi) — o'zgarmaydi.
   */
  private generateHandoverToken(prefix: 'MCR' | 'MHA'): string {
    return prefix === 'MCR'
      ? `${prefix}-${randomBytes(32).toString('hex')}`
      : `${prefix}-${randomBytes(32).toString('base64url')}`;
  }

  /** Skanerlangan market QR → kanonik ko'rinish (`MCR-` + kichik harf); MCR bo'lmasa — `null`. */
  private canonicalMarketQrToken(raw: string): string | null {
    const token = String(raw ?? '').trim();
    if (token.length <= 4 || token.slice(0, 4).toUpperCase() !== 'MCR-') {
      return null;
    }
    return `MCR-${token.slice(4).toLowerCase()}`;
  }

  /** zkRab9M2 (BG6) — 6 xonali kod (identity OTP bilan bir xil generator). */
  private generateHandoverPin(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  /**
   * Kod xeshi: sessiyaning QR xeshi bilan tuzlangan (bir xil kod boshqa
   * sessiyada boshqa xesh). Ochiq kod bazaga yozilmaydi.
   */
  private hashHandoverPin(qrTokenHash: string, pin: string): string {
    return createHash('sha256')
      .update(`MCP:${qrTokenHash}:${pin}`)
      .digest('hex');
  }

  private handoverPinMatches(
    session: Pick<MarketCancelledHandoverSession, 'qr_token_hash' | 'pin_hash'>,
    pin: string,
  ): boolean {
    if (!session.pin_hash) return false;
    const expected = Buffer.from(session.pin_hash, 'hex');
    const actual = Buffer.from(
      this.hashHandoverPin(session.qr_token_hash, pin),
      'hex',
    );
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  private pinError(
    message: string,
    reason: (typeof MARKET_CANCELLED_PIN_ERROR)[keyof typeof MARKET_CANCELLED_PIN_ERROR],
    remainingAttempts?: number,
  ): RpcException {
    return new RpcException({
      statusCode: 400,
      message,
      data: {
        reason,
        ...(remainingAttempts === undefined
          ? {}
          : {
              details: {
                remaining_attempts: remainingAttempts,
                max_attempts: MARKET_CANCELLED_PIN_MAX_ATTEMPTS,
              },
            }),
      },
    });
  }

  /**
   * QR skani va kod uchun YAGONA ruxsat ochish (zkRab9M2 — ikki yo'l bir xil
   * MHA ruxsatini beradi, faqat `authorized_via` farq qiladi). Sessiya
   * qulflangan tranzaksiya ichida chaqiriladi; javob shakli ikkalasida bir xil.
   */
  private async authorizeMarketHandoverSession(
    sessionRepo: Repository<MarketCancelledHandoverSession>,
    session: MarketCancelledHandoverSession,
    requesterId: string,
    via: MarketHandoverAuthorizedVia,
    now: Date,
    orderCount: number,
  ) {
    const authorizationToken = this.generateHandoverToken('MHA');
    const ttlSeconds = marketHandoverAuthTtlSeconds(orderCount);
    const authorizationExpiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    session.scanned_at = now;
    session.scanned_by_user_id = requesterId;
    session.authorization_token_hash =
      this.hashHandoverToken(authorizationToken);
    session.authorization_expires_at = authorizationExpiresAt;
    session.authorized_via = via;
    await sessionRepo.save(session);

    return {
      market_id: String(session.market_id),
      authorized: true,
      authorization_token: authorizationToken,
      authorized_at: now.toISOString(),
      expires_at: authorizationExpiresAt.toISOString(),
      remaining_seconds: ttlSeconds,
      // Muddat shu son bo'yicha hisoblangan (FE «N ta buyurtma — M daqiqa»).
      ttl_seconds: ttlSeconds,
      order_count: orderCount,
      method: via,
    };
  }

  /**
   * Ruxsat muddatini hisoblash uchun: xodim JOYIDA (HQ yoki o'z filiali)
   * turgan, shu marketga hali topshirilmagan bekor buyurtmalar soni —
   * `completeMarketCancelledHandover` dagi holder filtri bilan AYNAN bir xil.
   */
  private async countMarketHandoverCandidates(
    manager: EntityManager,
    marketId: string,
    ctx: { isHq: boolean; branchId: string | null },
  ): Promise<number> {
    if (!ctx.isHq && !ctx.branchId) return 0;
    return manager.getRepository(Order).count({
      where: {
        market_id: marketId,
        status: Order_status.CANCELLED,
        ...(ctx.isHq
          ? { holder_type: OrderHolderType.HQ }
          : {
              holder_type: OrderHolderType.BRANCH,
              holder_branch_id: ctx.branchId ?? '',
            }),
        canceled_post_id: IsNull(),
        isDeleted: false,
      },
    });
  }

  /**
   * Skan auditi #40 — o'sha xodimga amaldagi ruxsatni QAYTA berish (javob
   * yo'qolgan/kechikkan QR yoki kod). Yangi token (eskisi bekor), muddat
   * o'zgarmaydi. Sessiya qulflangan tranzaksiya ichida chaqiriladi.
   */
  private async reissueMarketHandoverAuthorization(
    sessionRepo: Repository<MarketCancelledHandoverSession>,
    session: MarketCancelledHandoverSession,
    expiresAt: Date,
    now: Date,
  ) {
    const authorizationToken = this.generateHandoverToken('MHA');
    session.authorization_token_hash =
      this.hashHandoverToken(authorizationToken);
    await sessionRepo.save(session);
    return {
      market_id: String(session.market_id),
      authorized: true,
      authorization_token: authorizationToken,
      authorized_at: (session.scanned_at ?? now).toISOString(),
      expires_at: expiresAt.toISOString(),
      remaining_seconds: Math.max(
        0,
        Math.ceil((expiresAt.getTime() - now.getTime()) / 1000),
      ),
      method: marketHandoverMethodOf(session),
      reissued: true,
    };
  }

  /**
   * Market QR topshiruvchini aniqlaydi (F3 — filial darajasi).
   *
   * SA/ADMIN — HQ darajasi, cheklovsiz. MANAGER/REGISTRATOR — O'Z filiali
   * doirasida (chaqiruvchilar `branchId` bo'yicha skoplaydi: xodim faqat o'z
   * filialidagi bekor buyurtmani topshira oladi). Market QR'ning O'ZI asosiy
   * ruxsat — bu faqat kim jismonan topshirayotganini aniqlaydi.
   *
   * @returns `{ isHq, branchId }`. `isHq=true` -> har filialdagi/HQ orderni;
   *   aks holda faqat `branchId` dagi orderlarni.
   */
  private async resolveMarketHandoverRequester(requester: {
    id: string;
    roles?: string[];
  }): Promise<{ isHq: boolean; branchId: string | null }> {
    const roles = new Set(
      (requester.roles ?? []).map((role) =>
        String(role ?? '')
          .trim()
          .toLowerCase(),
      ),
    );

    if (roles.has(Roles.SUPERADMIN) || roles.has(Roles.ADMIN)) {
      return { isHq: true, branchId: null };
    }

    if (!roles.has(Roles.MANAGER) && !roles.has(Roles.REGISTRATOR)) {
      this.forbidden(
        'QR scan va marketga topshirish faqat filial/bosh ofis xodimlari uchun',
      );
    }

    const response = await rmqSend<{
      data?: {
        branch_id?: string | null;
        branch?: { type?: string | null } | null;
      } | null;
    }>(
      this.branchClient,
      { cmd: 'branch.user.find_by_user' },
      {
        user_id: String(requester.id),
        requester: {
          id: String(requester.id),
          roles: requester.roles ?? [],
        },
      },
      { attachRequestId: false, retries: 1 },
    );

    const branchId = String(response?.data?.branch_id ?? '').trim() || null;
    if (!branchId) {
      this.forbidden('Xodimning filiali aniqlanmadi');
    }
    const isHq =
      String(response?.data?.branch?.type ?? '').toUpperCase() ===
      BranchType.HQ;
    return { isHq, branchId };
  }

  /**
   * QABUL QILISH uchun FILIAL DOIRASI.
   *
   * Qoida (foydalanuvchi qarori 2026-09-10): menejer va registrator faqat
   * O'Z filialidagi buyurtmalar ustida amal bajaradi. superadmin/admin —
   * cheklovsiz.
   *
   * Qaytaradi: cheklov uchun `branch_id`, yoki cheklovsiz bo'lsa `null`.
   *
   * ⚠️ FAIL-CLOSED. Filiali aniqlanmagan menejer/registrator hech nima qabul
   * qila olmaydi. Aks holda "filiali yo'q" foydalanuvchi CHEKLOVSIZ bo'lib
   * qolardi — ya'ni tekshiruvni chetlab o'tishning eng oson yo'li filialni
   * o'chirib qo'yish bo'lardi.
   */
  private async resolveReceiveBranchScope(
    requester?: {
      id?: string;
      roles?: string[];
    } | null,
    /** Skan auditi 2026-11-28: muddatli qabulda — qolgan vaqt, qayta yuborishsiz. */
    rpcOptions?: { timeoutMs?: number; retries?: number },
  ): Promise<string | null> {
    const roles = new Set(
      (requester?.roles ?? []).map((role) =>
        String(role ?? '')
          .trim()
          .toLowerCase(),
      ),
    );

    if (roles.has(Roles.SUPERADMIN) || roles.has(Roles.ADMIN)) {
      return null;
    }

    if (!roles.has(Roles.MANAGER) && !roles.has(Roles.REGISTRATOR)) {
      this.forbidden('Buyurtmani qabul qilishga ruxsat yo‘q');
    }

    const requesterId = String(requester?.id ?? '').trim();
    if (!requesterId) {
      this.forbidden('Foydalanuvchi aniqlanmadi');
    }

    const response = await rmqSend<{
      data?: { branch_id?: string | null } | null;
    }>(
      this.branchClient,
      { cmd: 'branch.user.find_by_user' },
      {
        user_id: requesterId,
        requester: { id: requesterId, roles: requester?.roles ?? [] },
      },
      { attachRequestId: false, retries: 1, ...rpcOptions },
    );

    const branchId = String(response?.data?.branch_id ?? '').trim();
    if (!branchId) {
      this.forbidden(
        'Sizga filial biriktirilmagan — buyurtma qabul qilib bo‘lmaydi',
      );
    }

    return branchId;
  }

  // Status-transition rules live in ./domain/order-status.machine (pure &
  // unit-tested). These thin wrappers keep the existing call sites unchanged.
  private mapInitialStatusForTracking(status: Order_status): Order_status {
    return mapInitialOrderStatusForTracking(status);
  }

  private isValidStatusTransition(
    fromStatus: Order_status,
    toStatus: Order_status,
  ): boolean {
    return isValidOrderStatusTransition(fromStatus, toStatus);
  }

  private haveOrderItemsChanged(
    existingItems: Array<{
      product_id?: string | null;
      product_name?: string | null;
      quantity?: number;
    }>,
    requestedItems: Array<{
      product_id?: string | null;
      product_name?: string | null;
      quantity?: number;
    }>,
  ): boolean {
    const aggregate = (
      items: Array<{
        product_id?: string | null;
        product_name?: string | null;
        quantity?: number;
      }>,
    ): Map<string, number> => {
      const result = new Map<string, number>();
      for (const item of items) {
        const itemKey = item.product_id
          ? `product:${String(item.product_id)}`
          : `external:${String(item.product_name ?? '').trim()}`;
        const quantity = Number(item.quantity ?? 1);
        result.set(itemKey, (result.get(itemKey) ?? 0) + quantity);
      }
      return result;
    };

    const existing = aggregate(existingItems);
    const requested = aggregate(requestedItems);
    if (existing.size !== requested.size) return true;

    for (const [itemKey, quantity] of existing) {
      if (requested.get(itemKey) !== quantity) return true;
    }

    return false;
  }

  private assertCommercialFieldsEditable(
    order: Order,
    dto: {
      total_price?: number;
      paid_online_amount?: number;
      /** KmWO9gTA — market tarifi (sotuvda qotiriladigan narx). */
      market_tariff?: number | null;
      items?: Array<{
        product_id?: string | null;
        product_name?: string | null;
        quantity?: number;
      }>;
    },
  ): void {
    const isNew = [Order_status.CREATED, Order_status.NEW].includes(
      order.status,
    );
    /**
     * 2026-11-13: HQ xodimi ombordan yaratgan buyurtma endi `new` — lekin
     * ombor bandi yaratishdagi mahsulot/sonlarga qilingan. Summa va
     * mahsulotlar avvalgidek (yaratilishidanoq) qulf: aks holda band bilan
     * buyurtma tarkibi ajralib ketardi (qoldiq noto'g'ri chiqim/qaytim).
     */
    const warehouseNewLocked =
      isNew && order.fulfillment_source === 'WAREHOUSE';
    if (isNew && !warehouseNewLocked) {
      return;
    }

    const totalPriceChanged =
      (typeof dto.total_price !== 'undefined' &&
        Number(dto.total_price) !== Number(order.total_price)) ||
      // Oldindan to'langan qism kuryer yig'adigan naqdni belgilaydi — narx
      // bilan bir xil qoida (Fnu6PRya).
      (typeof dto.paid_online_amount !== 'undefined' &&
        Number(dto.paid_online_amount) !==
          Number(order.paid_online_amount ?? 0));
    const itemsChanged =
      typeof dto.items !== 'undefined' &&
      this.haveOrderItemsChanged(order.items ?? [], dto.items);

    if (totalPriceChanged || itemsChanged) {
      this.badRequest(
        warehouseNewLocked
          ? "Mahsulotlar omborda band qilingan — summa va mahsulot sonini o'zgartirib bo'lmaydi"
          : "Bosh ofis qabul qilgan buyurtmaning summasi va mahsulot sonini o'zgartirib bo'lmaydi",
      );
    }
    // Market tarifi — oddiy `new` buyurtmadagidek (sotuvgacha qotirilmaydi).
    if (warehouseNewLocked) {
      return;
    }

    /**
     * KmWO9gTA — MARKET TARIFI HAM QO'RIQLANADI. U endi sotuvda dvigateldan
     * hisoblanib qotiriladi va settlement oyoqlari, `sell_profit`, hamkor
     * `elchi_fee` va rollback shunga tayanadi. HQ qabul qilgandan keyin uni
     * qo'lda (ichki `update`/`updateFull` RPC) ustiga yozish kassa bilan
     * daftarni ajratib yuborardi. Sotuv/rollback yo'llari tranzaksiya ichida
     * (`externalManager`) chaqiradi — bu qo'riqchidan o'tmaydi.
     */
    if (typeof dto.market_tariff !== 'undefined') {
      const current =
        order.market_tariff == null ? null : Number(order.market_tariff);
      const next = dto.market_tariff == null ? null : Number(dto.market_tariff);
      if (current !== next) {
        this.badRequest(
          "Bosh ofis qabul qilgan buyurtmaning market tarifini qo'lda o'zgartirib bo'lmaydi — u sotuvda hisoblanib qotiriladi",
        );
      }
    }
  }

  private async wasSentFromHqToBranch(orderId: string): Promise<boolean> {
    const hqBranchId = await this.lookup.getHqBranchId();
    if (!hqBranchId) return false;

    const batchItems = await this.transferBatchItemRepo.find({
      where: { order_id: String(orderId), isDeleted: false },
      relations: { batch: true },
    });

    return batchItems.some(
      (item) =>
        Boolean(item.sent_at) &&
        !item.batch?.isDeleted &&
        item.batch?.direction === BranchTransferDirection.FORWARD &&
        String(item.batch?.source_branch_id ?? '') === hqBranchId &&
        String(item.batch?.destination_branch_id ?? '') !== hqBranchId,
    );
  }

  private async assertDeliveryDetailsEditable(
    order: Order,
    dto: {
      customer_id?: string;
      where_deliver?: Where_deliver;
      district_id?: string | null;
      region_id?: string | null;
      address?: string | null;
    },
  ): Promise<void> {
    const changed =
      (typeof dto.customer_id !== 'undefined' &&
        String(dto.customer_id) !== String(order.customer_id)) ||
      (typeof dto.where_deliver !== 'undefined' &&
        dto.where_deliver !== order.where_deliver) ||
      (typeof dto.district_id !== 'undefined' &&
        String(dto.district_id ?? '') !== String(order.district_id ?? '')) ||
      (typeof dto.region_id !== 'undefined' &&
        String(dto.region_id ?? '') !== String(order.region_id ?? '')) ||
      (typeof dto.address !== 'undefined' &&
        String(dto.address ?? '') !== String(order.address ?? ''));

    if (changed && (await this.wasSentFromHqToBranch(order.id))) {
      this.badRequest(
        "Branchga jo'natilgan buyurtmaning manzili va mijozini o'zgartirib bo'lmaydi",
      );
    }
    await this.assertWarehouseRegionUnchanged(order, dto);
  }

  /**
   * Ombor auditi 2026-12-12 №9 (e2e D12): VILOYAT OMBORI buyurtmasining
   * viloyati o'zgarmaydi. Manba ombor va band yaratishda shu viloyat uchun
   * tanlangan; boshqa viloyatga o'tkazilsa band eski omborda qoladi, kuryerga
   * biriktirish esa 403 «Boshqa viloyat buyurtmasi» beradi — buyurtma
   * «Chiqadigan» kartasida qotadi. Shu viloyat ichidagi tuman/manzil tahriri
   * ochiq. Markaziy ombor (HQ) buyurtmasi tekshirilmaydi — HQ hamma
   * viloyatga jo'natadi. Yangi viloyat: `region_id` berilsa — u, aks holda
   * yangi tumandan (`resolveRegionIdForDistrict`, yaratishdagi qoida).
   */
  private async assertWarehouseRegionUnchanged(
    order: Order,
    dto: { district_id?: string | null; region_id?: string | null },
  ): Promise<void> {
    if (order.fulfillment_source !== 'WAREHOUSE') return;
    const currentRegion = String(order.region_id ?? '').trim();
    if (!currentRegion) return;
    const nextDistrict = String(dto.district_id ?? '').trim();
    const districtChanged =
      nextDistrict !== '' &&
      nextDistrict !== String(order.district_id ?? '').trim();
    // Yaratishdagi qoida (`order-create-content.ts`): viloyat berilgan bo'lsa
    // — u, aks holda tumandan.
    const givenRegion = String(dto.region_id ?? '').trim();
    if (givenRegion === currentRegion) return;
    if (!givenRegion && !districtChanged) return;

    const hqId = await this.lookup.getHqBranchId();
    if (hqId && String(order.home_branch_id ?? '') === String(hqId)) return;

    let nextRegion = givenRegion;
    if (!nextRegion) {
      const districtRegion =
        await this.lookup.resolveRegionIdForDistrict(nextDistrict);
      if (!districtRegion) {
        throw new RpcException({
          statusCode: 503,
          message:
            "Tumanning viloyatini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        });
      }
      nextRegion = districtRegion;
    }
    if (nextRegion === currentRegion) return;
    this.badRequest(
      "Mahsulotlar viloyat omborida band qilingan — buyurtmani boshqa viloyatga o'tkazib bo'lmaydi. " +
        "Kerak bo'lsa buyurtmani bekor qilib, yangi viloyat uchun qaytadan yarating",
    );
  }

  private async resolveHolderFromState(
    branchId: string | null | undefined,
    courierId: string | null | undefined,
  ): Promise<{
    holder_type: OrderHolderType;
    holder_branch_id: string | null;
    holder_courier_id: string | null;
  }> {
    const normalizedBranchId = branchId ? String(branchId) : null;
    const normalizedCourierId = courierId ? String(courierId) : null;

    if (normalizedCourierId) {
      return {
        holder_type: OrderHolderType.COURIER,
        holder_branch_id: normalizedBranchId,
        holder_courier_id: normalizedCourierId,
      };
    }

    const hqBranchId = await this.lookup.getHqBranchId();
    if (normalizedBranchId && normalizedBranchId !== hqBranchId) {
      return {
        holder_type: OrderHolderType.BRANCH,
        holder_branch_id: normalizedBranchId,
        holder_courier_id: null,
      };
    }

    return {
      holder_type: OrderHolderType.HQ,
      holder_branch_id: null,
      holder_courier_id: null,
    };
  }

  private normalizeDateTimeInput(value?: string | Date | null): Date | null {
    if (value === undefined || value === null || value === '') {
      return null;
    }

    const dateValue = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(dateValue.getTime())) {
      this.badRequest("assigned_at noto'g'ri datetime formatida");
    }
    return dateValue;
  }

  private generateSaleComment(
    orderComment?: string | null,
    dtoComment?: string | null,
    extraCost?: number,
    notes: string[] = [],
    paidByPost = false,
  ) {
    const parts: string[] = [];

    if (orderComment?.trim()) parts.push(orderComment.trim());
    if (dtoComment?.trim()) parts.push(dtoComment.trim());
    if ((extraCost ?? 0) > 0) {
      parts.push(
        paidByPost
          ? postExtraCostNote(Number(extraCost))
          : extraCostWithheldNote(Number(extraCost)),
      );
    }

    for (const note of notes) {
      if (note?.trim()) parts.push(`!!! ${note.trim()}`);
    }

    return parts.join('\n');
  }

  /**
   * BEKOR QILISH SABABI — majburiy va yopiq ro'yxatdan (PUvKXWVw).
   *
   * Ilgari sabab ixtiyoriy erkin matn edi: sababsiz bekor qilish qabul
   * qilinardi va qaysi tuman/market/kuryer nima sababdan qaytarayotganini
   * bilib bo'lmasdi ("yetkazib berolmadim" oqimida esa sabab majburiy edi).
   *
   * `reason` berilmasa-yu izoh bo'lsa — `OTHER` (sabab tanlash maydoni hali
   * yo'q eski klientlar izoh bilan ishlashda davom etadi). Ikkalasi ham bo'sh
   * bo'lsa yoki `OTHER` erkin matnsiz kelsa — 400.
   */
  private resolveCancelReason(
    reason?: string | null,
    comment?: string | null,
  ): CancelReason {
    const hasComment = Boolean(comment?.trim());
    const code = reason?.trim();
    if (!code) {
      if (!hasComment) {
        this.badRequest(
          'Bekor qilish sababi majburiy — reason tanlang yoki izoh yozing',
        );
      }
      return CancelReason.OTHER;
    }
    if (!(Object.values(CancelReason) as string[]).includes(code)) {
      this.badRequest(
        `Bekor qilish sababi noto'g'ri: ${code}. Ruxsat etilgan: ${Object.values(CancelReason).join(', ')}`,
      );
    }
    if (code === CancelReason.OTHER && !hasComment) {
      this.badRequest("Sabab 'boshqa' (OTHER) bo'lsa izoh (comment) majburiy");
    }
    return code as CancelReason;
  }

  /**
   * MENEJER SOTUVIDA NAQD FILIAL QO'LIDA — filial kassasiga kirim summasi.
   *
   * Audit M3 dan beri filial kassasi = filial jismonan ushlab turgan naqd, va
   * u faqat kuryerdan pul qabul qilinganda ko'payadi. Menejer buyurtmani
   * O'ZI sotganda esa kuryer yo'q: naqd to'g'ridan-to'g'ri menejer qo'lida,
   * ya'ni hech qachon "kuryerdan qabul qilinmaydi". Shu kirim yozilmasa
   * filial kassasida bu pul umuman yo'q bo'lib qolardi: `branch-to-main`
   * "Insufficient cash balance" bilan rad etardi, daftar esa filialdan uni
   * abadiy talab qilardi (E2E 30-09: 150 000 lik menejer sotuvi, 140 000
   * HQ'ga topshirib bo'lmadi).
   *
   * Summa kuryer sotuvidagi kuryer kassasi oyog'i bilan AYNI va IMZOLI:
   * `yig'ilgan − menejer ulushi`. Qo'shimcha xarajat keyin alohida chiqim
   * bo'lib filial kassasidan yechiladi. HQ menejeri (filial yo'q) — 0.
   *
   * ⚠️ FpzBN1uK (2026-12-03). Yig'ilgan pul menejer ulushidan KAM bo'lsa
   * (oldindan to'langan / 0 so'mlik / tarifdan arzon sotuv) ilgari 0
   * qaytardi: filial kassasiga hech narsa yozilmasdi, daftar esa
   * `branch_amount` = yig'ilgan − ulush (manfiy) ni yozardi. Natijada filial
   * kassasi «Qabul qilinishi kerak» dan aynan `ulush − yig'ilgan` ga KO'P
   * ko'rinardi (prod: 11-07 filial 9 +30 000, 12-03 «Qashqadaryo Ramzi»
   * +120 000). Kuryer sotuvidagi `courierExpense` bilan bir xil: endi manfiy
   * qiymat qaytadi va sotuv uni filial kassasidan CHIQIM qilib yozadi
   * (menejer ulushining yetmagan qismi kassadan olinadi). Rollback snapshot
   * (`branch_cashbox_amount`) orqali uni aynan teskari (kirim) qiladi.
   */
  private resolveManagerSaleBranchCash(params: {
    isManagerRequester: boolean;
    settlementBranchId: string | null;
    hasBranchCashbox: boolean;
    collectible: number;
    managerShare: number;
  }): number {
    if (
      !params.isManagerRequester ||
      !params.settlementBranchId ||
      !params.hasBranchCashbox
    ) {
      return 0;
    }
    return (
      (Number(params.collectible) || 0) - (Number(params.managerShare) || 0)
    );
  }

  private resolveSaleActorShare(
    isManagerSale: boolean,
    financialActor: { compensation_mode?: string | null } | null | undefined,
    tariff: number,
  ): number {
    return resolveSaleActorShareAmount(isManagerSale, financialActor, tariff);
  }

  /**
   * KmWO9gTA — SOTUVDAGI MARKET TARIFI (sellOrder / partlySellOrder /
   * markByProvider). Yagona yo'l: `resolveOrderTariffDetailed`.
   *
   *   1. snapshot (`order.market_tariff`) bor — o'sha (dvigatel CHAQIRILMAYDI;
   *      eski/sotilgan buyurtma narxi orqaga o'zgarmaydi);
   *   2. dvigatel o'chiq (`SALE_PRICING_ENGINE`), market canary ro'yxatida
   *      emas yoki marketning `weight_volume_pricing` = FALSE — avvalgidek
   *      profil tarifi, pul oyoqlari baytma-bayt AYNI;
   *   3. aks holda standart narx + vazn/hajm qo'shimchasi (logistics
   *      `logistics.delivery.sale_quote`), floor — kuryer + filial ulushi va
   *      `min_delivery_price` (DARVOZA 1).
   *
   * Dvigatel javob bermasa (logistics/catalog o'chiq, faol tarif yo'q) —
   * SOTUV TO'XTAMAYDI: standart narx (2-qadam) bilan davom etadi va bu
   * jurnalga `engine_error` bilan yoziladi (keyin "nega standart narx?"
   * savoliga javob bo'ladi). Market topilmasa ham dvigatel ishlatilmaydi —
   * uning bayrog'ini bilmay narx qo'shib bo'lmaydi.
   */
  private async resolveSaleMarketPricing(params: {
    order: Pick<
      Order,
      | 'id'
      | 'market_id'
      | 'market_tariff'
      | 'where_deliver'
      | 'region_id'
      | 'district_id'
    > & {
      items?: Array<{
        product_id?: string | null;
        quantity?: number | null;
      }> | null;
    };
    market:
      | {
          tariff_center?: number | null;
          tariff_home?: number | null;
          weight_volume_pricing?: boolean | null;
          region_id?: string | null;
          district_id?: string | null;
        }
      | null
      | undefined;
    /** Kuryer + filial ulushi (DARVOZA 1 floor). */
    sharesFloor: number;
  }): Promise<SaleMarketPricing> {
    const { order, market } = params;
    const tariffInput = {
      snapshot: order.market_tariff,
      isCenter: order.where_deliver === Where_deliver.CENTER,
      centerTariff: market?.tariff_center,
      homeTariff: market?.tariff_home,
    };
    const standardOnly = (
      engineActive: boolean,
      engineError: string | null,
      engineUnavailable = false,
    ): SaleMarketPricing => ({
      resolution: resolveOrderTariffDetailed(tariffInput),
      quote: null,
      engineActive,
      engineError,
      engineUnavailable,
    });
    if (order.market_tariff != null || !market) {
      return standardOnly(false, null);
    }
    if (
      !isSalePricingEngineActive(
        readSalePricingConfig(),
        order.market_id,
        market,
      )
    ) {
      return standardOnly(false, null);
    }

    let quote: SaleDeliveryQuote;
    try {
      quote = await fetchSaleDeliveryQuote(
        this.logisticsClient,
        buildSaleQuotePayload(order, market),
      );
    } catch (error) {
      // Masofaviy RpcException mijozga oddiy obyekt ({statusCode, message})
      // bo'lib keladi — xabar shundan olinadi.
      const payload: unknown =
        error instanceof RpcException ? error.getError() : error;
      const message =
        payload instanceof Error
          ? payload.message
          : payload &&
              typeof payload === 'object' &&
              'message' in payload &&
              (payload as { message?: unknown }).message != null
            ? String((payload as { message?: unknown }).message)
            : String(payload);
      this.logger.warn(
        `KmWO9gTA: order ${order.id} — yetkazish narxi dvigateli javob bermadi, standart narx olindi: ${message}`,
      );
      const status = rpcErrorStatusOf(error);
      return standardOnly(
        true,
        message,
        !(status !== null && status >= 400 && status < 500),
      );
    }
    return {
      resolution: resolveOrderTariffDetailed({
        ...tariffInput,
        engine: toSaleEngineQuote(quote),
        sharesFloor: params.sharesFloor,
      }),
      quote,
      engineActive: true,
      engineError: null,
      engineUnavailable: false,
    };
  }

  /**
   * KmWO9gTA — DARVOZA 2 manbasi: narx dvigateldan hisoblangan bo'lsa chegara
   * tarif jadvali / sozlamadan, aks holda `null` (avvalgi qoida — kuryer
   * `tariff_home − tariff_center`).
   */
  private saleExtraCostEngineLimit(
    pricing: SaleMarketPricing,
  ): SaleExtraCostEngineLimit | null {
    if (pricing.resolution.source !== 'engine' || !pricing.quote) return null;
    return {
      limitAmount: pricing.quote.extra_cost_limit_amount,
      centerBase: pricing.quote.center_base,
      addressBase: pricing.quote.address_base,
    };
  }

  /**
   * KmWO9gTA — narx JURNALI (sotuv activity-log'ining `metadata.sale_pricing`
   * qismi). Dvigatel o'chiq marketda `null` — eski jurnal shakli o'zgarmaydi.
   */
  private salePricingAudit(
    pricing: SaleMarketPricing,
  ): Record<string, unknown> | null {
    if (!pricing.engineActive) return null;
    const r = pricing.resolution;
    const q = pricing.quote;
    return {
      source: r.source,
      market_tariff: r.tariff,
      standard_price: r.standard,
      base: r.base,
      surcharge: r.surcharge,
      computed: r.computed,
      floor: r.floor,
      floor_applied: r.floorApplied,
      engine_error: pricing.engineError,
      ...(q
        ? {
            tariff_id: q.tariff_id,
            tariff_row_id: q.tariff_row_id,
            settings_id: q.settings_id,
            extra_per_kg: q.extra_per_kg,
            billable_kg: q.billableKg,
            actual_kg: q.actualKg,
            volumetric_kg: q.volumetricKg,
            extra_kg: q.extraKg,
            basis: q.basis,
            estimated: q.estimated,
            unmeasured_items: q.unmeasuredItems,
            missing_dimension_items: q.missingDimensionItems,
          }
        : {}),
    };
  }

  /**
   * KmWO9gTA E'TIBOR — buyurtma OCHILGANDA ko'rsatilgan narx
   * (`quoted_market_tariff`) bilan sotuvdagi narx farq qilsa — alohida jurnal
   * yozuvi. Narx o'lchov mahsulotdan JONLI o'qiladi (qulflangan qaror),
   * ya'ni sotuvgacha o'lchov/mahsulot o'zgarsa narx ham o'zgaradi — bu yozuv
   * "nega narx o'zgardi?" savoliga javob.
   */
  private async logSalePriceDrift(params: {
    order: { id: string; quoted_market_tariff?: number | string | null };
    pricing: SaleMarketPricing;
    requester: { id: string; roles?: string[] };
    path: 'sell' | 'partly_sell' | 'provider_sell';
  }): Promise<void> {
    const quoted =
      params.order.quoted_market_tariff == null
        ? null
        : Number(params.order.quoted_market_tariff);
    const sale = params.pricing.resolution.tariff;
    if (quoted == null || !Number.isFinite(quoted)) return;
    if (Math.round(quoted * 100) === Math.round(sale * 100)) return;
    await this.activityLog
      .log({
        entity_type: 'Order',
        entity_id: String(params.order.id),
        action: 'order.delivery_price_changed',
        old_value: { market_tariff: quoted },
        new_value: { market_tariff: sale },
        ...this.custody.auditActor(params.requester),
        metadata: {
          path: params.path,
          difference: Math.round((sale - quoted) * 100) / 100,
          sale_pricing: this.salePricingAudit(params.pricing),
        },
        description:
          `Buyurtma #${orderNumberOf(params.order.id)}: yetkazish narxi ` +
          `ochilgandagi ${formatSom(quoted)} o'rniga sotuvda ` +
          `${formatSom(sale)} bo'ldi`,
      })
      .catch(() => undefined);
  }

  /**
   * KmWO9gTA — buyurtma OCHILGANDA yetkazish narxi (taxmin) `orders.
   * quoted_market_tariff` ga yoziladi: sotuvdagi narx bilan farq jurnal
   * uchun. Faqat dvigatel shu market uchun yoqilgan bo'lsa; pulga TEGMAYDI
   * (hech qaysi oyoq bu ustunni o'qimaydi). Yaratishdan KEYIN, javobni
   * kutdirmasdan (best-effort) — xato yaratishni buzmaydi.
   */
  private async captureOpenDeliveryQuote(orderId: string): Promise<void> {
    const config = readSalePricingConfig();
    if (!config.enabled) return;
    const order = await this.orderRepo.findOne({
      where: { id: String(orderId), isDeleted: false },
      relations: { items: true },
    });
    if (!order || order.market_tariff != null) return;
    const market = await this.lookup
      .getMarketsByIds([String(order.market_id)])
      .then((rows) => rows[0]);
    const pricing = await this.resolveSaleMarketPricing({
      order,
      market,
      sharesFloor: 0,
    });
    if (pricing.resolution.source !== 'engine') return;
    await this.orderRepo.update(
      { id: String(order.id), quoted_market_tariff: IsNull() },
      { quoted_market_tariff: pricing.resolution.tariff },
    );
  }

  /**
   * TARIF QO'RIQCHISI: market tarifi kuryer (+ hamkor filial) ulushini qoplashi
   * SHART, aks holda sotuv rad etiladi.
   *
   * NEGA BLOKLANADI. COD zanjiri marketga `total − marketTariff` to'laydi,
   * lekin yuqoriga faqat `total − courierShare − branchShare` ko'tariladi.
   * Market tarifi ikki ulushni qoplamasa, HQ marketga OLGANIDAN KO'P to'lashga
   * majbur bo'ladi — 500 000 so'mlik buyurtmada kuryer 25 000 ni o'ziga oladi,
   * 475 000 topshiradi, market tarifi 20 000 bo'lsa marketga 480 000 to'lanadi,
   * ya'ni har buyurtmada 5 000 so'm HQ kissasidan ketadi. Bu xato hech qanday
   * xatolik chiqarmasdi: faqat `sell_profit` manfiy bo'lib yozilardi va
   * raqamlar jimgina buzilardi (aynan shu turdagi xato eng qimmat).
   *
   * Odatiy sabab — marketning `tariff_home`/`tariff_center`idan biri 0 yoki
   * kuryer tarifidan kichik, buyurtma esa aynan shu `where_deliver` bilan
   * kelgan. Yechim tarifni to'g'rilash, shuning uchun xato xabari raqamlarni
   * ko'rsatadi.
   */
  private assertTariffCoversShares(params: {
    marketTariff: number;
    courierShare: number;
    branchShare: number;
    /**
     * (hwTkXsGi) Dvigatel infratuzilma sababli javob bermagan — tarif
     * standart narxdan (ulushlar tagisiz) olingan: kamomad aniq emas, 503.
     */
    engineUnavailable?: boolean;
    /** Pochta vaqtincha qoplaydigan summa (`resolveCoveredLoss`). */
    coveredLoss?: number;
  }): void {
    const shortfall = computeTariffShortfall(
      params.marketTariff,
      params.courierShare,
      params.branchShare,
    );
    if (shortfall <= Math.max(Number(params.coveredLoss) || 0, 0)) {
      return;
    }
    if (params.engineUnavailable) {
      throw new RpcException({
        statusCode: 503,
        message:
          'Yetkazish narxi dvigateli javob bermadi — market tarifini aniqlab ' +
          "bo'lmadi, birozdan so'ng qayta urinib ko'ring",
      });
    }
    const branchPart =
      params.branchShare > 0
        ? ` va filial ulushi (${params.branchShare} so'm)`
        : '';
    this.badRequest(
      `Market tarifi (${params.marketTariff} so'm) kuryer ulushi ` +
        `(${params.courierShare} so'm)${branchPart}ni qoplamaydi: ` +
        `bu buyurtmada kompaniya ${shortfall} so'm zarar ko'radi va marketga ` +
        `olgan puldan ko'p to'lashga majbur bo'ladi. Sotuv to'xtatildi — ` +
        `market yoki kuryer tarifini to'g'rilab, so'ng qaytadan urinib ko'ring.`,
    );
  }

  /**
   * MAVJUD MARKETLARNI VAQTINCHA QOPLASH (ega, 2026-12-24). Qoida kiritilgunga
   * qadar ochilgan marketda tarif ulushdan past bo'lsa, farqni Pochta ko'taradi
   * va sotuv o'tadi (`sell_profit` manfiy — ataylab). Yangi zararli tarif
   * identity'da saqlanmaydi. Kamomad bo'lmasa RPC yuborilmaydi.
   */
  private async resolveCoveredLoss(params: {
    order: Pick<Order, 'id' | 'market_id' | 'where_deliver'>;
    marketTariff: number;
    courierShare: number;
    branchShare: number;
  }): Promise<number> {
    const shortfall = computeTariffShortfall(
      params.marketTariff,
      params.courierShare,
      params.branchShare,
    );
    if (shortfall <= 0) return 0;
    const covered = await this.lookup
      .getMarketCoveredLoss(String(params.order.market_id))
      .catch((error: unknown) => {
        this.logger.warn(
          `order ${params.order.id} — market qoplash summasi o'qilmadi: ${rpcErrorMessageOf(error)}`,
        );
        throw new RpcException({
          statusCode: 503,
          message:
            "Market tarifini tekshirib bo'lmadi, birozdan so'ng qayta urinib ko'ring",
        });
      });
    return params.order.where_deliver === Where_deliver.CENTER
      ? covered.center
      : covered.home;
  }

  /**
   * Qo'shimcha xarajat settlement daftariga QANCHA kamaytirish yozishini
   * hisoblaydi.
   *
   * ⚠️ NEGA KERAK BO'LDI (jonli E2E, Andijon). Qo'shimcha xarajat KASSANI
   * kamaytiradi (kuryer yoki filial kassasidan EXPENSE), lekin `order_settlement`
   * ga tegmasdi. Natijada ikki daftar ajralib ketardi: kuryer kassasida
   * 205 000 so'm, ledger esa 210 000 talab qilardi — FIFO birinchi ikkita
   * buyurtmani yopib, uchinchisiga AYNAN 5 000 so'm yetmay, buyurtma abadiy
   * PENDING bo'lib qotib qolardi.
   *
   * Qoida: xarajat QAYSI kassadan yechilgan bo'lsa, o'sha bo'g'in va undan
   * YUQORIDAGI bo'g'inlar daftarda shuncha kam qarzdor bo'ladi — chunki naqd
   * zanjir bo'ylab aynan shuncha kam ko'tariladi. `market_amount` bu ayirmani
   * allaqachon hisobga olgan (audit M8), bu yerda qolgan ikki oyoq tenglashadi.
   */
  private resolveExtraCostSettlementLegs(params: {
    extraCost: number;
    /** Xarajat AYNAN yozilgan kassa turi; yozilmagan bo'lsa `null`. */
    chargedCashboxType: Cashbox_type | null;
  }): { courier: number; branch: number } {
    const amount = Math.max(Number(params.extraCost) || 0, 0);
    if (amount <= 0 || !params.chargedCashboxType) {
      return { courier: 0, branch: 0 };
    }
    // Kuryer to'lagan bo'lsa: kuryer filialga, filial HQ'ga shuncha kam
    // ko'taradi. Filial (manager sotuvi) to'lagan bo'lsa kuryer oyog'i
    // umuman yo'q, faqat filial oyog'i kamayadi.
    return params.chargedCashboxType === Cashbox_type.FOR_COURIER
      ? { courier: amount, branch: amount }
      : { courier: 0, branch: amount };
  }

  /**
   * T0UGh8bL — `sell {paidAmount}` SHAKLI: berilmagan / bo'sh — 0; aks holda
   * butun, manfiy bo'lmagan son (so'm). `paid_amount` ustuni `int` — kasr
   * qiymat INSERT xatosi bilan butun sotuvni yiqitardi. Gateway DTO ham shuni
   * tekshiradi; bu yerda — ichki chaqiruvchilar (extra-cost tasdig'i, RMQ)
   * uchun himoya chuqurligi.
   */
  private resolveSaleMarketPaidInput(value: unknown): number {
    if (value === undefined || value === null || value === '') {
      return 0;
    }
    const amount = Number(value);
    if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount < 0) {
      this.badRequest(
        "paidAmount butun, manfiy bo'lmagan son (so'm) bo'lishi kerak",
      );
    }
    return amount;
  }

  /**
   * T0UGh8bL — sotuvda marketga to'g'ridan-to'g'ri beriladigan X ning
   * CHEGARALARI (tranzaksiyadan oldin, hech qanday oyoq yozilmasdan):
   *   • naqd ushlovchi sotuvchi kassasi bo'lishi SHART (kuryer yoki menejer
   *     sotuvida filial). HQ menejeri sotuvida naqd HQ'da — X ni yechadigan
   *     kassa yo'q, MAIN'ga esa outbox orqali yozib bo'lmaydi (smena / I3
   *     rad etsa sotuvni qaytarib bo'lmaydi);
   *   • X ≤ `computeSaleMarketPaymentLimit` (buyurtma bo'yicha sof qarz va
   *     market kassasidagi qarzning kichigi).
   */
  private assertSaleMarketPaidAmount(params: {
    marketPaidAtSale: number;
    hasActorCashbox: boolean;
    collectible: number;
    marketTariff: number;
    extraCost: number;
    orderPaidAmount: number;
    marketBalanceBefore: number;
  }): void {
    if (!params.hasActorCashbox) {
      this.badRequest(
        "paidAmount: bu sotuvda naqd ushlovchi kuryer/filial kassasi yo'q (bosh ofis sotuvi) — marketga to'lov /finance/cashbox/payment/market orqali",
      );
    }
    const netToBePaid = Math.max(params.collectible - params.marketTariff, 0);
    const limit = computeSaleMarketPaymentLimit({
      collectible: params.collectible,
      marketTariff: params.marketTariff,
      extraCost: params.extraCost,
      currentPaid: Math.min(
        Math.max(Number(params.orderPaidAmount) || 0, 0),
        netToBePaid,
      ),
      marketBalanceBefore: params.marketBalanceBefore,
    });
    if (toTiyin(params.marketPaidAtSale) > toTiyin(limit)) {
      this.badRequest(
        // D5NxxpJW: chegara summasi aytilmaydi — undan market tarifi chiqadi.
        `paidAmount (${params.marketPaidAtSale}) marketga shu buyurtma bo'yicha to'lanadigan summadan oshmasligi kerak`,
      );
    }
  }

  /**
   * Create/refresh the per-order settlement row at sale time (inside the sale
   * transaction). Status starts at PENDING, but legs with no participant are
   * auto-advanced: a branch-direct sale (no courier) starts COURIER_SETTLED
   * (cash already at the branch); an HQ-direct sale (no courier, no branch)
   * starts BRANCH_SETTLED (cash already at HQ). BRANCH_SETTLED uniformly means
   * "money has reached HQ" — the point past which rollback is forbidden.
   *
   * Bekor qilingan buyurtma uchun ham chaqiriladi: unda faqat qo'shimcha
   * xarajat KREDITI yoziladi (manfiy oyoqlar) — `cancelOrder` ga qarang.
   */
  private async recordSaleSettlement(
    manager: EntityManager,
    data: {
      order_id: string;
      courier_id: string | null;
      branch_id: string | null;
      market_id: string | null;
      courier_amount: number;
      branch_amount: number;
      market_amount: number;
      hasCourier: boolean;
      /**
       * Naqd UCHINCHI TOMONDA (kargoda) — audit M5. Kuryer ham, filial ham
       * yo'q, lekin pul HQ'ga yetib kelmagan: u kargo hisob-kitob qilgandan
       * keyin keladi. Bunday qator PENDING bo'lib turadi va remittance
       * kelganda BRANCH_SETTLED ga o'tkaziladi.
       */
      cashHeldByProvider?: boolean;
    },
  ): Promise<void> {
    const repo = manager.getRepository(OrderSettlement);
    const isBranchSale = Boolean(data.branch_id);
    const now = new Date();

    let status = SettlementStatus.PENDING;
    let courier_to_branch_at: Date | null = null;
    let branch_to_hq_at: Date | null = null;
    if (!data.hasCourier && !data.cashHeldByProvider) {
      courier_to_branch_at = now;
      if (isBranchSale) {
        status = SettlementStatus.COURIER_SETTLED;
      } else {
        status = SettlementStatus.BRANCH_SETTLED;
        branch_to_hq_at = now;
      }
    }

    const fields = {
      order_id: String(data.order_id),
      courier_id: data.courier_id ? String(data.courier_id) : null,
      branch_id: data.branch_id ? String(data.branch_id) : null,
      market_id: data.market_id ? String(data.market_id) : null,
      /**
       * ISHORALI (signed) saqlanadi — audit M10. Ilgari uchala summa ham
       * `Math.max(x, 0)` bilan qirqilardi, ya'ni arzon mahsulot holatida
       * (masalan 5 000 so'mlik buyurtma, kuryer tarifi 25 000) ledger 0 yozar,
       * kassa esa teskari yo'nalishda real oyoq yozardi: HQ'ning kuryerga
       * ustama to'lovi va marketning HQ oldidagi qarzi ledgerdan butunlay
       * tushib qolardi. FIFO hisob-kitobi manfiy oyoqni "qarz yo'q" deb
       * bepul o'tkazadi, shuning uchun qirqishning keragi yo'q.
       */
      courier_amount: data.courier_amount,
      branch_amount: data.branch_amount,
      market_amount: data.market_amount,
      status,
      courier_to_branch_at,
      courier_to_branch_by: null,
      branch_to_hq_at,
      branch_to_hq_by: null,
      hq_to_market_at: null,
      hq_to_market_by: null,
      isDeleted: false,
    };

    // (SPEC v2) Faqat sotuv qatori (`kind = 'sale'`) — kechiktirilgan E
    // qatorlari (−E) ustidan yozilib ketmasin; o'chirilgani ham qayta
    // ishlatiladi (qisman unikal indeks `kind = 'sale'`).
    const existing = await repo.findOne({
      where: { order_id: String(data.order_id), kind: 'sale' },
    });
    if (existing) {
      await repo.update({ id: existing.id }, fields);
    } else {
      await repo.save(repo.create({ ...fields, kind: 'sale' }));
    }
  }

  /**
   * (SPEC v2 §3.4) Kechiktirilgan E ning sotuv-zanjiri boshlang'ich holati —
   * AYNAN `recordSaleSettlement` hisoblagandek (kuryer bor — PENDING; kuryer
   * yo'q, filial bor — COURIER_SETTLED; ikkalasi ham yo'q — BRANCH_SETTLED).
   */
  private resolveSettlementStartStatus(params: {
    hasCourier: boolean;
    branchId: string | null;
  }): SettlementStatus {
    if (params.hasCourier) return SettlementStatus.PENDING;
    return params.branchId
      ? SettlementStatus.COURIER_SETTLED
      : SettlementStatus.BRANCH_SETTLED;
  }

  /**
   * (SPEC v2 §3.4) Tasdiqlangan kechiktirilgan E ning ikki hisob-kitob
   * qatori (ikkalasi ham `extra_cost_approval_id` bilan):
   *   • `extra_cost_chain` — kuryer −E_k, filial −E_f, market 0; holat —
   *     snapshot'dagi boshlang'ich holat (sotuv qatori qayerdan boshlangan
   *     bo'lsa). Ikki oyoq ham 0 bo'lsa (HQ menejeri sotuvi) yozilmaydi;
   *   • `extra_cost_market` — 0 / 0 / −E, BRANCH_SETTLED (HQ→market FIFO uni
   *     darhol ishlata oladi, kuryer/filial harakatini kutmaydi).
   * Ikkalasining yig'indisi bugungi «E ichidagi» bitta qator bilan teng.
   */
  private async recordExtraCostSettlementRows(
    manager: EntityManager,
    data: {
      order_id: string;
      approval_id: string;
      snapshot: ExtraCostDeferredSnapshot;
    },
  ): Promise<void> {
    const repo = manager.getRepository(OrderSettlement);
    const now = new Date();
    const snap = data.snapshot;
    const base = {
      order_id: String(data.order_id),
      extra_cost_approval_id: String(data.approval_id),
      courier_id: snap.courier_id ? String(snap.courier_id) : null,
      branch_id: snap.branch_id ? String(snap.branch_id) : null,
      market_id: snap.market_id ? String(snap.market_id) : null,
      courier_to_branch_by: null,
      branch_to_hq_by: null,
      hq_to_market_at: null,
      hq_to_market_by: null,
      isDeleted: false,
    };
    const courierLeg = Math.max(Number(snap.legs?.courier) || 0, 0);
    const branchLeg = Math.max(Number(snap.legs?.branch) || 0, 0);
    const marketLeg = Math.max(Number(snap.legs?.market) || 0, 0);
    if (courierLeg > 0 || branchLeg > 0) {
      const status =
        (snap.chain_start_status as SettlementStatus) ||
        SettlementStatus.PENDING;
      await repo.save(
        repo.create({
          ...base,
          kind: 'extra_cost_chain',
          courier_amount: -courierLeg,
          branch_amount: -branchLeg,
          market_amount: 0,
          status,
          courier_to_branch_at:
            status === SettlementStatus.PENDING ? null : now,
          branch_to_hq_at:
            status === SettlementStatus.BRANCH_SETTLED ? now : null,
        }),
      );
    }
    if (marketLeg > 0) {
      await repo.save(
        repo.create({
          ...base,
          kind: 'extra_cost_market',
          courier_amount: 0,
          branch_amount: 0,
          market_amount: -marketLeg,
          status: SettlementStatus.BRANCH_SETTLED,
          courier_to_branch_at: now,
          branch_to_hq_at: now,
        }),
      );
    }
  }

  /**
   * Whether an order's COD has reached HQ (the point past which a rollback is
   * forbidden). True once the row is BRANCH_SETTLED or MARKET_SETTLED.
   */
  private isSettledToHq(status?: SettlementStatus | null): boolean {
    return (
      status === SettlementStatus.BRANCH_SETTLED ||
      status === SettlementStatus.MARKET_SETTLED
    );
  }

  /**
   * Stable per-request dedup token for a money operation's cashbox legs.
   *
   * Derived from the caller's `request_id` (minted once per HTTP request at the
   * gateway) so an RMQ redelivery / idempotency-retry of the SAME operation
   * reuses the SAME `dedup_epoch`; finance's unique idempotency index then
   * collapses the duplicate and the cash is never posted twice — INDEPENDENTLY
   * of the controller-level idempotency cache (defense in depth).
   *
   * A genuinely new operation on the same order (e.g. a re-sell after a
   * rollback) arrives with a fresh `request_id` → a fresh epoch → it correctly
   * re-applies. The dedup tuple for a sell leg is
   * (cashbox, source_type, order_id, operation_type, dedup_epoch); for a re-sell
   * every field but the epoch is identical, so the epoch MUST differ between
   * attempts and MUST be stable across retries — exactly what request_id gives.
   *
   * Falls back to a wall-clock value ONLY when no request_id is supplied
   * (idempotency disabled), preserving the previous behaviour with no regression.
   * NOTE: this is the dedup discriminator only — it is NOT a timestamp. Use a
   * separate `Date.now()` value for `sold_at` (read as a number by analytics).
   */
  private resolveDedupEpoch(requestId?: string): string {
    const id = String(requestId ?? '').trim();
    return id.length > 0 ? `req:${id}` : String(Date.now());
  }

  /**
   * Reset an order's settlement row on rollback (it returns to an unsold state).
   * Only callable while the order has NOT reached HQ (guarded by the caller).
   *
   * (SPEC v2 §5) Faqat JORIY sikl qatorlari: sotuv qatori (`kind = 'sale'` —
   * eski qatorlarning hammasi shu, xulq o'zgarmagan) va qaytarilayotgan
   * tasdiqlangan kechiktirilgan E qatorlari (`extraCostApprovalIds`).
   * `keepIds` (boshqa buyurtma FIFO'si ishlatgan market qatori) va avvalgi
   * sikldan qolgan E qatorlari (ishlatilgan market qatori + uning +E
   * kompensatsiyasi) TEGILMAYDI — ular market daftarining bir qismi.
   */
  private async resetSettlementOnRollback(
    manager: EntityManager,
    orderId: string,
    scope: {
      extraCostApprovalIds?: string[];
      keepIds?: string[];
      /** D2 — superadmin: filial to'lagan qator daftarda teskari yozilgan. */
      allowBranchPaid?: boolean;
    } = {},
  ): Promise<void> {
    const repo = manager.getRepository(OrderSettlement);
    const approvalIds = (scope.extraCostApprovalIds ?? []).map(String);
    const keepIds = (scope.keepIds ?? []).map(String);
    const extraCostRows = approvalIds.length
      ? ` OR (extra_cost_approval_id IN (:...approvalIds)${keepIds.length ? ' AND id NOT IN (:...keepIds)' : ''})`
      : '';
    // 63HO6cBU (PR-C) — himoya qatlami (tranzaksiya ichida, qulf bilan):
    // market ulushini filial to'lagan qator o'chirilmaydi.
    const orderRows = await repo.find({
      where: { order_id: String(orderId), isDeleted: false },
      // FIFO (`runFifoSettlement`) bilan bir xil tartib — deadlock yo'q.
      order: { createdAt: 'ASC', id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    if (
      !scope.allowBranchPaid &&
      orderRows.some(
        (row) =>
          row?.market_paid_by_branch_at != null ||
          (Number(row?.market_paid_by_branch_amount ?? 0) || 0) !== 0,
      )
    ) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (buyurtmaning market ulushi shu orada filial kassasidan to'langan) — qayta urinib ko'ring",
      );
    }
    await repo
      .createQueryBuilder()
      .update(OrderSettlement)
      .set({
        status: SettlementStatus.PENDING,
        courier_to_branch_at: null,
        courier_to_branch_by: null,
        branch_to_hq_at: null,
        branch_to_hq_by: null,
        hq_to_market_at: null,
        hq_to_market_by: null,
        courier_amount: 0,
        branch_amount: 0,
        market_amount: 0,
        market_paid_by_branch_amount: 0,
        market_paid_by_branch_at: null,
        market_paid_by_branch_by: null,
        isDeleted: true,
      })
      .where(`order_id = :orderId AND (kind = :saleKind${extraCostRows})`, {
        orderId: String(orderId),
        saleKind: 'sale',
        ...(approvalIds.length ? { approvalIds } : {}),
        ...(keepIds.length ? { keepIds } : {}),
      })
      .execute();
  }

  /**
   * When a partly-sold parent order is rolled back, re-attach the child rows
   * created for the unsold items. This also covers the operator flow where the
   * cancelled child was rolled back to WAITING first, then the sold parent was
   * rolled back afterwards. Money-bearing child statuses are intentionally not
   * merged here.
   */
  /**
   * Qaytish pochtasi bilan jo'natilgan (tarixda `cancelled (sent)`) qoldiqlar
   * chiqariladi — `mergePartialChildrenBack` izohiga qarang.
   */
  private async withoutSentInCanceledPost(
    manager: EntityManager,
    children: Order[],
  ): Promise<Order[]> {
    if (!children.length) return children;
    const sent = await manager.getRepository(OrderTracking).find({
      where: {
        order_id: In(children.map((child) => String(child.id))),
        to_status: Order_status.CANCELLED_SENT,
      },
      select: { order_id: true },
    });
    if (!sent.length) return children;
    const sentIds = new Set(sent.map((row) => String(row.order_id)));
    return children.filter((child) => !sentIds.has(String(child.id)));
  }

  private async mergePartialChildrenBack(
    manager: EntityManager,
    order: Order,
    requester: { id: string },
    /**
     * E6 — qo'shilgan bolalar shu massivga yoziladi (commitdan keyin hamkorga
     * `merged` hodisasi). Qaytish qiymati avvalgidek — son.
     */
    mergedOut?: MergedPartialChild[],
  ): Promise<number> {
    const orderRepo = manager.getRepository(Order);
    const itemRepo = manager.getRepository(OrderItem);
    const parentOrder =
      (await orderRepo.findOne({ where: { id: String(order.id) } })) ?? order;
    // (hwTkXsGi) Qoldiqlar QULF bilan o'qiladi — boshqa yo'llar kabi avval
    // buyurtma, keyin so'rov (aks holda qoldiqni sotish / tasdiqlash bilan
    // teskari tartib — deadlock). Qulf ostida parallel ochilgan so'rov ham
    // pastdagi `void` ga tushadi.
    const lockedChildren = await orderRepo.find({
      where: {
        parent_order_id: String(order.id),
        status: In([Order_status.CANCELLED, Order_status.WAITING]),
        /**
         * Qaytarish pochtasiga tushgan qoldiq (`canceled_post_id` bor) —
         * kuryer qo'lidan CHIQQAN: filial qabul qilgach u yana `cancelled`
         * bo'ladi (egasi filial), lekin jismonan filialda. Uni sotilgan
         * ota buyurtmaga qo'shish kuryer qo'lida yo'q tovarni unga
         * qaytarardi (Carrier API review). `cancelled (sent)` holatidagilar
         * kabi bu ham alohida qoladi.
         */
        canceled_post_id: IsNull(),
        isDeleted: false,
      },
      order: { createdAt: 'ASC', id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    /**
     * ⚠️ Qaytish pochtasi QABUL qilingan qoldiq ham alohida qoladi
     * (2026-12-12). `receiveCanceledPost` uni yana `cancelled` qiladi va
     * `canceled_post_id` ni TOZALAYDI — yuqoridagi shart uni ushlamasdi va
     * filial / bosh ofisdagi tovar kuryerdagi ota buyurtmaga qo'shilardi
     * (hamkor esa uni alohida, qaytgan deb biladi). Belgi — tarixda
     * `cancelled (sent)`: qoldiq qaytish pochtasi bilan jo'natilgan, ya'ni
     * kuryer qo'lidan chiqqan.
     */
    const children = await this.withoutSentInCanceledPost(
      manager,
      lockedChildren,
    );

    /**
     * Narx tushirib qisman sotuv (2026-11-07) bola ochmaydi — asl summa
     * `partly_sell_original_total_price` da. U AYNAN tiklanadi va ustun
     * tozalanadi: keyingi sotuv yangidan yozadi.
     *
     * ⚠️ Ustundagi summa — ota buyurtmaning narx tushirilishidan OLDINGI o'z
     * summasi. Avvalgi (mahsuloti kamaygan) qisman sotuvdan qolgan bola
     * (masalan o'shanda bekor pochtada bo'lib birlashmagan, keyin yana
     * CANCELLED/WAITING ga qaytgan) summasi unga KIRMAYDI — u o'sha sotuvda
     * otadan ayirilgan. Shuning uchun pastda bolalar summasi tiklangan summa
     * USTIGA qo'shiladi (aks holda 3 dona buyurtma 2 dona narxida qolardi).
     */
    const originalTotalPrice = parentOrder.partly_sell_original_total_price;
    if (
      originalTotalPrice !== null &&
      typeof originalTotalPrice !== 'undefined'
    ) {
      parentOrder.total_price = Number(originalTotalPrice);
      parentOrder.partly_sell_original_total_price = null;
      await orderRepo.save(parentOrder);
      await this.syncOrderToSearch(parentOrder, manager);
    }

    if (!children.length) {
      return 0;
    }

    // (hwTkXsGi) Qoldiq buyurtma o'chiriladi — undagi ochiq qo'shimcha
    // xarajat so'rovi ham yopiladi (aks holda o'chgan buyurtmada osilib qolardi).
    await this.voidOpenExtraCostApprovals(manager, {
      orderIds: children.map((child) => String(child.id)),
      reason: EXTRA_COST_CLOSE_REASON.rolledBack,
      actorId: requester.id,
    });

    const parentItems = await itemRepo.find({
      where: { order_id: String(parentOrder.id) },
    });
    /**
     * Qator kaliti: katalog mahsuloti — `product_id`; katalogsiz (hamkor/
     * nomli) qator — `product_name` (ultracode review). Ilgari kalit
     * `String(item.product_id)` edi: katalogsiz qatorlarning HAMMASI `"null"`
     * kalitiga tushib bitta ota qatorga yig'ilardi (miqdorlar aralashardi),
     * yangi qator yaratilganda esa `product_id` ga `"null"` satri ketardi.
     * Bola qator nomi `partlySellOrder` da ota qatordan nusxalanadi.
     */
    const itemKey = (item: {
      product_id?: string | number | null;
      product_name?: string | null;
    }): string =>
      item.product_id !== null &&
      item.product_id !== undefined &&
      String(item.product_id) !== ''
        ? `p:${String(item.product_id)}`
        : `n:${String(item.product_name ?? '').trim()}`;
    // BE-135: hamkor bir mahsulotni ikki qatorda HAR XIL narxda yuborishi
    // mumkin — avval ayni narxli qator, topilmasa avvalgidek mahsulot.
    const priceKey = (item: OrderItem): string =>
      `${itemKey(item)}\u0000${item.unit_price ?? ''}`;
    const parentItemByProduct = new Map<string, OrderItem>();
    for (const item of parentItems) {
      parentItemByProduct.set(itemKey(item), item);
      parentItemByProduct.set(priceKey(item), item);
    }

    let restoredPrice = 0;
    let restoredQty = 0;
    for (const child of children) {
      restoredPrice += Number(child.total_price ?? 0);
      restoredQty += Number(child.product_quantity ?? 0);

      const childItems = await itemRepo.find({
        where: { order_id: String(child.id) },
      });
      if (mergedOut) {
        mergedOut.push({
          id: String(child.id),
          status: String(child.status ?? ''),
          total_price: Number(child.total_price ?? 0),
          extra_cost: Number(child.extra_cost ?? 0),
          paid_amount: Number(child.paid_amount ?? 0),
          qr_code_token: child.qr_code_token ?? null,
          parent_order_id: child.parent_order_id ?? String(parentOrder.id),
          // Katalog mahsuloti nomi ota qatordan (bola qatori nomsiz).
          items: remainderItemsWithNames(childItems, parentItems),
        });
      }
      for (const childItem of childItems) {
        const key = itemKey(childItem);
        const parentItem =
          parentItemByProduct.get(priceKey(childItem)) ??
          parentItemByProduct.get(key);
        if (parentItem) {
          parentItem.quantity =
            Number(parentItem.quantity ?? 0) + Number(childItem.quantity ?? 0);
          await itemRepo.save(parentItem);
          continue;
        }

        await attachReceiptColumns(itemRepo, [childItem]);
        const recreated = await itemRepo.save(
          itemRepo.create({
            order_id: String(parentOrder.id),
            product_id:
              childItem.product_id === null ||
              childItem.product_id === undefined
                ? null
                : String(childItem.product_id),
            product_name: childItem.product_name ?? null,
            quantity: Number(childItem.quantity ?? 0),
            ...pickReceiptColumns(childItem),
          }),
        );
        parentItemByProduct.set(key, recreated);
        parentItemByProduct.set(priceKey(childItem), recreated);
      }

      child.isDeleted = true;
      child.deleted_at = new Date();
      await orderRepo.save(child);
      await this.removeOrderFromSearch(String(child.id), manager);
    }

    // Narx tushirilgan bo'lsa `total_price` yuqorida asl summaga tiklangan —
    // bolalar summasi baribir qo'shiladi (ular ustunga kirmaydi).
    parentOrder.total_price =
      Number(parentOrder.total_price ?? 0) + restoredPrice;
    parentOrder.product_quantity =
      Number(parentOrder.product_quantity ?? 0) + restoredQty;
    await orderRepo.save(parentOrder);
    await this.syncOrderToSearch(parentOrder, manager);

    return children.length;
  }

  /**
   * Lock an order row FOR UPDATE inside a transaction and assert it is still in
   * WAITING before any money is posted. Serializes concurrent sell/cancel/
   * partly-sell on the same order and makes a redelivered RMQ message a no-op
   * (the WAITING→terminal status flip is the idempotency key). (Audit P0-2.)
   */
  private async lockWaitingOrder(
    tx: EntityManager,
    orderId: string,
  ): Promise<Order> {
    const locked = await tx.getRepository(Order).findOne({
      where: { id: String(orderId) },
      lock: { mode: 'pessimistic_write' },
    });
    // (hwTkXsGi) O'chirilgan buyurtma ham (rollback qo'shib yuborgan qisman
    // sotuv qoldig'i — holati WAITING bo'lib qoladi): unga sotuv yoki yangi
    // so'rov yozilmaydi.
    if (!locked || locked.isDeleted || locked.status !== Order_status.WAITING) {
      this.badRequest(ORDER_NOT_WAITING_MESSAGE);
    }
    // T8: qulf ostidagi qator — chaqiruvchi oradagi o'zgarishlarni (masalan
    // maxsus belgilar PUT'i) shundan oladi.
    return locked;
  }

  private async updateCashboxBalance(
    data: {
      user_id: string;
      cashbox_type: Cashbox_type;
      amount: number;
      operation_type: Operation_type;
      source_type: Source_type;
      source_id?: string;
      source_user_id?: string;
      comment?: string;
      created_by?: string;
      proof_files?: string[];
      // Per-attempt idempotency token (see CashboxHistory.dedup_epoch). Set by
      // sell/partly-sell/cancel/rollback so a sell → rollback → sell cycle
      // re-applies money instead of being deduped against the prior attempt.
      dedup_epoch?: string;
    },
    manager?: EntityManager,
  ) {
    if (data.amount <= 0) {
      return;
    }

    await this.outbox.enqueue(
      'FINANCE',
      'finance.cashbox.update_balance',
      {
        ...data,
        payment_method: PaymentMethod.CASH,
        // (i75GDixP) Tizim oyog'i: filial ulushli sotuv/bekor qilish BRANCH
        // kassasini qonuniy manfiyga olib borishi mumkin — finance-service
        // bu oyoqni rad etmasin (aks holda outbox poison-drop). Bu ANIQ
        // bayroqni faqat shu yo'l yuboradi; gateway va qo'lda kirim/chiqim
        // doimo `false`.
        allow_negative: true,
      },
      { manager },
    );
  }

  /**
   * Compute which proof conditions a given sell/cancel operation satisfies.
   * The market's enabled set is checked against this; any overlap → proof
   * required. Extend here (plus the ExpenseProofCondition enum) to add new
   * situations.
   */
  private matchExpenseProofConditions(ctx: {
    action: 'sell' | 'cancel';
    extraCost: number;
    totalPrice: number;
    /** Qisman sotish (`partlySellOrder`) — `PARTLY_SELL` ham mos keladi. */
    partly?: boolean;
  }): Set<ExpenseProofCondition> {
    const matched = new Set<ExpenseProofCondition>();
    const hasExtra = ctx.extraCost > 0;
    const isZeroTotal = !(ctx.totalPrice > 0);

    if (ctx.action === 'cancel') {
      matched.add(ExpenseProofCondition.CANCEL_ANY);
      if (hasExtra) matched.add(ExpenseProofCondition.CANCEL_EXTRA_COST);
      if (isZeroTotal) matched.add(ExpenseProofCondition.CANCEL_ZERO_TOTAL);
    } else {
      // partly-sell is a sell variant → uses SELL_* conditions
      matched.add(ExpenseProofCondition.SELL_ANY);
      if (hasExtra) matched.add(ExpenseProofCondition.SELL_EXTRA_COST);
      if (isZeroTotal) matched.add(ExpenseProofCondition.SELL_ZERO_TOTAL);
      if (ctx.partly) matched.add(ExpenseProofCondition.PARTLY_SELL);
    }
    return matched;
  }

  /**
   * Enforce a market's configurable proof policy for a sell/cancel operation.
   * If the operation matches ANY proof condition the market enabled, the courier
   * MUST attach valid file proof (image/video) — each submitted key must point
   * to a really-uploaded object (so a fabricated key can't satisfy it). Returns
   * the validated, de-duplicated proof keys to persist on the order (and on the
   * expense row, when one exists).
   *
   * Throws (rejecting the whole operation) when proof is required but missing or
   * invalid, per product decision: no proof → no operation.
   */
  private async enforceOperationProof(params: {
    market?: { expense_proof_conditions?: ExpenseProofCondition[] | null };
    action: 'sell' | 'cancel';
    extraCost: number;
    totalPrice: number;
    proofFileKeys?: string[];
    forceRequired?: boolean;
    proofFileKeysVerified?: boolean;
    partly?: boolean;
  }): Promise<string[]> {
    const {
      market,
      action,
      extraCost,
      totalPrice,
      partly = false,
      proofFileKeys,
      forceRequired = false,
      proofFileKeysVerified = false,
    } = params;

    const keys = Array.from(
      new Set(
        (proofFileKeys ?? [])
          .map((k) => String(k ?? '').trim())
          .filter((k) => k.length > 0),
      ),
    );

    const enabled = Array.isArray(market?.expense_proof_conditions)
      ? market.expense_proof_conditions
      : [];
    if (enabled.length === 0 && !forceRequired) {
      // Market never requires proof; still persist any keys the courier sent.
      return keys;
    }

    const matched = this.matchExpenseProofConditions({
      action,
      extraCost,
      totalPrice,
      partly,
    });
    const required = forceRequired || enabled.some((c) => matched.has(c));
    if (!required) {
      return keys;
    }

    if (keys.length === 0) {
      this.badRequest(
        'Bu amal uchun rasm yoki video isbot majburiy. Iltimos, isbot fayl(lar)ini biriktiring.',
      );
    }

    if (!proofFileKeysVerified) {
      // Verify every key actually points to an uploaded object.
      const checks = await Promise.all(
        keys.map((key) =>
          rmqSend<{ data?: { exists?: boolean } }>(
            this.fileClient,
            { cmd: 'file.exists' },
            { key },
          )
            .then((res) => Boolean(res?.data?.exists))
            .catch(() => false),
        ),
      );
      if (checks.some((ok) => !ok)) {
        this.badRequest(
          'Isbot fayl topilmadi yoki yuklanmagan. Iltimos, isbotni qaytadan yuklang.',
        );
      }
    }

    return keys;
  }

  /**
   * Xarajat chegarasi tariflari — sotuvchining o'zi. Menejerda tarif
   * kiritilmagan bo'lsa (ikkalasi 0) market tarifi olinadi: aks holda
   * chegara 0 bo'lib, u umuman xarajat yoza olmasdi.
   */
  private extraCostLimitTariffs(
    actor: ExtraCostTariffs | null | undefined,
    market: ExtraCostTariffs | null | undefined,
  ): { tariffCenter: number; tariffHome: number } {
    const read = (row: ExtraCostTariffs | null | undefined) => ({
      tariffCenter: Number(row?.tariff_center ?? 0) || 0,
      tariffHome: Number(row?.tariff_home ?? 0) || 0,
    });
    const own = read(actor);
    return own.tariffCenter > 0 || own.tariffHome > 0 ? own : read(market);
  }

  /**
   * (ega 2026-12-24) Qo'shimcha xarajatni Pochta qoplaydimi
   * (`extra_cost_paid_by_post`). Market tasdiqlagan so'rovning qayta ijrosi —
   * market hisobidan: u aynan o'z puliga rozilik bergan.
   */
  private isExtraCostPaidByPost(
    market: { extra_cost_paid_by_post?: boolean | null } | null | undefined,
    options?: ExtraCostExecutionOptions,
  ): boolean {
    return (
      market?.extra_cost_paid_by_post === true && !options?.extraCostApproval
    );
  }

  /**
   * Buyurtmadagi qo'shimcha xarajat, kim qoplaganidan qat'i nazar:
   * `extra_cost` (market) + `post_extra_cost` (Pochta).
   */
  private orderExtraCosts(order: {
    extra_cost?: number | string | null;
    post_extra_cost?: number | string | null;
  }): { market: number; post: number; total: number } {
    const market = Math.max(Number(order.extra_cost ?? 0) || 0, 0);
    const post = Math.max(Number(order.post_extra_cost ?? 0) || 0, 0);
    return { market, post, total: market + post };
  }

  /**
   * Pochta qoplagan xarajatning P&L yozuvi (`amount` ishorali: sotuvda −E,
   * rollbackda +E) — kassa oyoqlari bilan BITTA tranzaksiyada.
   */
  private async enqueuePostExtraCostLedger(
    tx: EntityManager,
    order: { id: string; market_id?: string | null },
    amount: number,
    dedupKey: string,
  ): Promise<void> {
    if (amount === 0) return;
    await this.outbox.enqueue(
      'FINANCE',
      'finance.financial_balance.record',
      {
        amount,
        source_type: 'correction',
        order_id: String(order.id),
        related_user_id: order.market_id ? String(order.market_id) : null,
        comment:
          amount < 0
            ? "Pochta qoplagan qo'shimcha xarajat"
            : "Pochta qoplagan qo'shimcha xarajat orqaga qaytarildi",
        dedup_key: `${POST_EXTRA_COST_LEDGER_PREFIX}${dedupKey}`,
      },
      { manager: tx },
    );
  }

  /**
   * w2bDrE3i: tasdiq talabi market sozlamasidan. `extra_cost_requires_approval
   * === false` — tasdiqsiz darhol yoziladi; boshqa har qanday qiymat
   * (`true`, eski identity javobida maydon yo'q) — avvalgidek tasdiq.
   */
  private isExtraCostApprovalRequired(params: {
    extraCost: number;
    market?: ExtraCostMarketPolicy | null;
  }) {
    return (
      params.extraCost > 0 &&
      // Pochta qoplasa market puli ketmaydi — uning tasdig'i ham kerak emas.
      params.market?.extra_cost_paid_by_post !== true &&
      params.market?.extra_cost_requires_approval !== false
    );
  }

  /**
   * (iMNLvs06) So'rovdagi qo'shimcha xarajat — butun, manfiy bo'lmagan so'm.
   * Gateway ham kesadi; bu RMQ orqali to'g'ridan-to'g'ri kelgan chaqiruvlar
   * uchun ikkinchi himoya: `orders.extra_cost` int, kasr tasdiqdagi sotuvni
   * yiqitib so'rovni abadiy «kutilmoqda» qoldirardi.
   */
  private wholeExtraCost(value: unknown): number {
    return Math.max(Math.trunc(Number(value ?? 0)) || 0, 0);
  }

  /**
   * (hwTkXsGi) Ochiq (`pending`) so'rovlarni `void` qiladi. Shartli UPDATE —
   * shu payt boshqa qaror yozilgan qatorga tegmaydi. Yopilgan id'lar qaytadi.
   * `manager` — chaqiruvchining tranzaksiyasi.
   *
   * (GykuOz8f) Har bir yopilgan so'rov — uni yozgan kuryer / menejerga
   * «⚪ so'rov yopildi» xabari, SHU tranzaksiyada (outbox): yopilish qaytsa,
   * xabar ham qaytadi. So'rov yozuvchining o'z amali bilan yopilsa ham
   * (yangi so'rov, o'zi sotgan) — xabar boradi (kartadagi qoida).
   */
  private async voidOpenExtraCostApprovals(
    manager: EntityManager,
    params: {
      reason: string;
      orderIds?: string[];
      /** Faqat shu so'rov (tasdiq darvozasi / qayta ijro xatosi). */
      approvalId?: string;
      /** Shu so'rovdan tashqari (qayta ijroda o'zi tasdiqlanadi). */
      exceptId?: string;
      actorId?: string | number | null;
    },
  ): Promise<string[]> {
    const orderIds = (params.orderIds ?? []).map(String).filter(Boolean);
    if (!orderIds.length && !params.approvalId) return [];
    const qb = manager
      .getRepository(OrderExtraCostApproval)
      .createQueryBuilder()
      .update(OrderExtraCostApproval)
      .set({
        status: 'void',
        closed_reason: params.reason,
        closed_at: () => 'now()',
        // Hamkor amali (`partner:N`) yoki tizim — NULL (bigint ustun).
        closed_by_user_id: this.numericActorId(params.actorId),
      } as never)
      .where('status = :pending AND is_deleted = false', {
        pending: 'pending',
      });
    if (params.approvalId) {
      qb.andWhere('id = :approvalId', { approvalId: params.approvalId });
    } else {
      qb.andWhere('order_id IN (:...orderIds)', { orderIds });
    }
    if (params.exceptId) {
      qb.andWhere('id <> :exceptId', { exceptId: params.exceptId });
    }
    const result = await qb.returning(EXTRA_COST_NOTICE_COLUMNS).execute();
    const closed = (
      Array.isArray(result.raw) ? result.raw : []
    ) as ExtraCostDecisionApproval[];
    await this.notifyExtraCostRequesters(manager, closed, 'voided');
    return closed.map((row) => String(row.id));
  }

  /**
   * (GykuOz8f) So'rov yozgan kuryer / menejerga xabar (in-app + realtime +
   * Telegram DM) — tasdiqlandi (qo'lda yoki avtomatik), rad etildi, yopildi.
   * `manager` — qaror tranzaksiyasi: xabar qaror bilan birga commit bo'ladi;
   * navbatga qo'yib bo'lmasa — xato, tranzaksiya qaytadi (holat
   * bildirishnomasi bilan bir qoida). Tasdiqsiz yozilgan (`immediate`) va
   * teskari qaytarilgan (`reversed`) xarajat uchun chaqirilmaydi.
   */
  private async notifyExtraCostRequesters(
    manager: EntityManager,
    approvals: ExtraCostDecisionApproval[],
    kind: ExtraCostDecisionKind,
    extra: {
      autoApproved?: boolean;
      rejectLabel?: string | null;
      comment?: string | null;
      /** (SPEC v2) Kechiktirilgan so'rov tovarlari matni. */
      products?: string | null;
    } = {},
  ): Promise<void> {
    if (!approvals.length) return;
    const autoApproveMinutes = resolveExtraCostAutoApproveMinutes(
      process.env.EXTRA_COST_AUTO_APPROVE_MINUTES,
    );
    for (const approval of approvals) {
      const requestedBy = approval.requested_by_user_id;
      const recipientId = this.numericActorId(
        typeof requestedBy === 'number' || typeof requestedBy === 'string'
          ? requestedBy
          : null,
      );
      if (!recipientId) continue;
      await enqueueExtraCostDecisionNotification(
        this.outbox,
        {
          kind,
          approval,
          autoApproved: extra.autoApproved,
          autoApproveMinutes,
          rejectLabel: extra.rejectLabel,
          comment: extra.comment,
          products: extra.products,
        },
        { manager },
      );
    }
  }

  /**
   * (hwTkXsGi) So'rov ochilgandan keyin buyurtma holati o'zgarganmi —
   * `order_tracking` dagi haqiqiy o'tish (from ≠ to; maxsus belgi, pochta
   * filiali o'zgarishi kabi from = to yozuvlari hisobga olinmaydi). Vaqtlar
   * DB'ning o'zida, so'rovning `createdAt` i bilan solishtiriladi. Yangi
   * holat (yo'q bo'lsa `null`).
   */
  private async extraCostStatusChangedSince(
    manager: EntityManager,
    approvalId: string,
  ): Promise<string | null> {
    const row = await manager
      .getRepository(OrderTracking)
      .createQueryBuilder('t')
      .innerJoin(
        OrderExtraCostApproval,
        'a',
        'a.id = :approvalId AND a.order_id = t.order_id',
        { approvalId },
      )
      .select('t.to_status', 'to_status')
      .where('t.created_at > a.createdAt')
      .andWhere('t.from_status IS DISTINCT FROM t.to_status')
      .orderBy('t.created_at', 'ASC')
      .limit(1)
      .getRawOne<{ to_status: string }>();
    return row ? String(row.to_status) : null;
  }

  /**
   * (hwTkXsGi) Sotish / bekor qilish / qisman sotish HAQIQATDA bajarilganda —
   * `lockWaitingOrder` dan keyin, pul yozuvlaridan OLDIN, shu tranzaksiyada:
   *  • oddiy amal (ommaviy sotuv, bot, tasdiq o'chiq market, xarajatsiz
   *    qayta sotish) — buyurtmaning ochiq so'rovlari `void`;
   *  • market tasdig'ini qayta ijro — darvoza (holat so'rovdan keyin
   *    o'zgarmagan), so'ng shartli «tasdiqlandi» (claim). Claim va sotuv
   *    birga commit bo'ladi: biri yozilmasa, ikkinchisi ham yozilmaydi.
   */
  private async applyExtraCostApprovalsOnExecution(
    tx: EntityManager,
    orderId: string,
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    options?: ExtraCostExecutionOptions,
    /** (GykuOz8f) Tasdiqsiz yozilayotgan xarajat (qayta ijroda e'tiborsiz). */
    immediate?: ExtraCostImmediateWrite,
  ): Promise<void> {
    const repo = tx.getRepository(OrderExtraCostApproval);
    const claim = options?.extraCostApproval;
    if (claim) {
      const changedTo = await this.extraCostStatusChangedSince(tx, claim.id);
      if (changedTo) {
        throw new ExtraCostRequestClosedError(
          EXTRA_COST_CLOSE_REASON.statusChanged(changedTo),
        );
      }
      const claimed = await this.claimExtraCostDecision(
        claim.id,
        { status: 'approved', ...claim.patch, reject_reason: null },
        repo,
      );
      if (!claimed) {
        throw new ExtraCostRequestClosedError();
      }
      // (GykuOz8f) So'rov yozgan xodimga «tasdiqlandi» (avtomatik ham) —
      // sotuv bilan birga commit bo'ladi.
      await this.notifyExtraCostRequesters(tx, [claimed], 'approved', {
        autoApproved: Boolean(claim.patch.auto_approved),
      });
    }
    await this.voidOpenExtraCostApprovals(tx, {
      orderIds: [String(orderId)],
      reason: EXTRA_COST_CLOSE_REASON.executed,
      actorId: requester.id,
      exceptId: claim?.id,
    });
    // (GykuOz8f) Qayta ijroda tasdiqlangan so'rovning o'zi bor — qo'shimcha
    // qator yozilmaydi.
    if (!claim && immediate) {
      await this.recordImmediateExtraCost(tx, orderId, requester, immediate);
    }
  }

  /**
   * (GykuOz8f) Tasdiqsiz yozilgan xarajat — `approved` + `immediate` qatori,
   * pul yozuvlari bilan BITTA tranzaksiyada (sotuv qaytsa, qator ham
   * qaytadi). Qaror maydonlari: `decided_by_user_id` NULL, `auto_approved`
   * false, `decided_at` hozir. Orqaga qaytarishda boshqa tasdiqlanganlar kabi
   * `reversed` bo'ladi. Hamkor / tizim amali (id raqam emas) yoki marketsiz
   * buyurtma — yozilmaydi (ustunlar bigint NOT NULL).
   *
   * (ega 2026-12-17) «Tasdiqsiz» market rad eta olmaydi, lekin bilib turadi:
   * market egasiga `order.extra_cost_charged` (ilova + realtime + Telegram) —
   * qaysi buyurtma, qancha, kim, sabab. Xabar outbox'ga SHU tranzaksiyada:
   * xarajat yozilsa — xabar ham, sotuv qaytsa — ikkalasi ham qaytadi.
   */
  private async recordImmediateExtraCost(
    tx: EntityManager,
    orderId: string,
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    write: ExtraCostImmediateWrite,
  ): Promise<void> {
    const amount = this.wholeExtraCost(write.amount);
    if (!(amount > 0)) return;
    const requesterId = this.numericActorId(requester.id);
    const marketId = this.numericActorId(write.marketId);
    if (!requesterId || !marketId) {
      this.logger.warn(
        `buyurtma #${orderId}: tasdiqsiz qo'shimcha xarajat ro'yxatga yozilmadi (yozuvchi ${String(requester.id)}, market ${String(write.marketId)})`,
      );
      return;
    }
    const repo = tx.getRepository(OrderExtraCostApproval);
    const saved = await repo.save(
      repo.create({
        order_id: String(orderId),
        market_id: marketId,
        requested_by_user_id: requesterId,
        requested_by_role: this.requesterPrimaryRole(requester),
        requester_branch_id: this.numericActorId(requester.branch_id),
        action: write.action,
        amount,
        proof_file_keys: write.proofFiles ?? [],
        operation_payload: write.payload ?? {},
        status: 'approved',
        immediate: true,
        auto_approved: false,
        decided_by_user_id: null,
        decided_at: new Date(),
        items: write.items ?? null,
      }),
    );
    await this.notifyExtraCostCharged(tx, saved);
  }

  /**
   * (ega 2026-12-17) Tasdiqsiz yozilgan xarajat haqida market egasiga xabar.
   * Tranzaksiya ichida RPC yo'q: tovar nomlari snapshot'dan (nomsiz qatorlar
   * tashlab ketiladi), yozuvchi ismi so'rov kontekstidan.
   */
  private async notifyExtraCostCharged(
    tx: EntityManager,
    approval: OrderExtraCostApproval,
  ): Promise<void> {
    const named = (approval.items ?? []).filter((item) =>
      Boolean(item?.product_name),
    );
    const products = formatExtraCostItems(named);
    const reason = extraCostRequesterReason(approval.operation_payload);
    const notice = buildExtraCostChargedNotice({
      orderId: approval.order_id,
      action: approval.action,
      amount: approval.amount,
      actorRole: approval.requested_by_role,
      actorName: requestContext.get()?.userName ?? null,
      reason,
      products: products || null,
    });
    await enqueueExtraCostNotification(
      this.outbox,
      {
        type: 'order.extra_cost_charged',
        approvalId: String(approval.id),
        orderId: String(approval.order_id),
        marketId: String(approval.market_id),
        link: notice.link,
        title: notice.title,
        body: notice.body,
        data: {
          order_number: orderNumberOf(approval.order_id) || null,
          action: approval.action,
          amount: Number(approval.amount ?? 0),
          mode: 'immediate',
          reason,
          products: products || null,
          telegram_media: (approval.proof_file_keys ?? []).slice(0, 10),
          telegram_cabinet_link: true,
        },
      },
      { manager: tx },
    );
  }

  // ===== (SPEC v2) Kechiktirilgan qo'shimcha xarajat =====

  /**
   * (SPEC v2 §1) Kechiktirilgan rejim qachon qo'llanadi: sotish / qisman
   * sotish / bekor qilish, yozuvchi kuryer yoki menejer (HQ menejeri ham),
   * E > 0, market tasdig'i talab qilinadi, yozuvchi va market id raqam.
   * Eski xulq qoladi:
   *   • tasdiq o'chiq — darhol yoziladi (o'zgarmagan);
   *   • hamkor buyurtmasi (`external_id`) — kech yozilgan E hamkorga hech
   *     qachon yetmasdi, shuning uchun eski (replay) yo'l;
   *   • replay ijrosining o'zi (`options.extraCostApproval`) — hech qachon
   *     kechiktirilmaydi (aks holda eski so'rov tasdiqlanib, yangisi ochilardi).
   */
  private shouldDeferExtraCost(params: {
    extraCost: number;
    market?: ExtraCostMarketPolicy | null;
    order: { external_id?: string | null; market_id?: string | null };
    requester: { id: string; roles?: string[] };
    options?: ExtraCostExecutionOptions;
  }): boolean {
    if (!(params.extraCost > 0)) return false;
    if (params.options?.extraCostApproval) return false;
    if (
      !this.isExtraCostApprovalRequired({
        extraCost: params.extraCost,
        market: params.market,
      })
    ) {
      return false;
    }
    if (isPartnerSyncedOrder(params.order)) return false;
    if (
      !this.hasRole(params.requester, Roles.COURIER) &&
      !this.hasRole(params.requester, Roles.MANAGER)
    ) {
      return false;
    }
    return Boolean(
      this.numericActorId(params.requester.id) &&
      this.numericActorId(params.order.market_id),
    );
  }

  /**
   * (SPEC v2 §2) Kechiktirilgan so'rov qatori — amal bilan BITTA
   * tranzaksiyada, `applyExtraCostApprovalsOnExecution` (eski ochiq so'rovlarni
   * yopadi) dan KEYIN. `auto_approve_from` NULL — skaner birinchi tikda
   * `createdAt` qilib belgilaydi (bugungi qoida).
   */
  private async recordDeferredExtraCost(
    tx: EntityManager,
    params: {
      order: Order;
      requester: { id: string; roles?: string[]; branch_id?: string | null };
      action: ExtraCostApprovalAction;
      amount: number;
      proofFiles: string[];
      dto: Record<string, unknown>;
      items: ExtraCostApprovalItem[];
      snapshot: ExtraCostDeferredSnapshot;
    },
  ): Promise<OrderExtraCostApproval> {
    const repo = tx.getRepository(OrderExtraCostApproval);
    return repo.save(
      repo.create({
        order_id: String(params.order.id),
        market_id: String(params.order.market_id),
        requested_by_user_id: String(params.requester.id),
        requested_by_role: this.requesterPrimaryRole(params.requester),
        requester_branch_id: this.numericActorId(params.requester.branch_id),
        action: params.action,
        amount: params.amount,
        proof_file_keys: params.proofFiles,
        operation_payload: {
          ...(params.dto ?? {}),
          extraCost: params.amount,
          proofFileKeys: params.proofFiles,
          proofFileKeysVerified: true,
        },
        status: 'pending',
        mode: 'deferred',
        items: params.items,
        deferred_snapshot: params.snapshot,
      }),
    );
  }

  /**
   * Tovar nomlari — BITTA `catalog.product.find_by_ids` (OSS enrichOrders
   * kabi). Katalog ulanmagan yoki javob bermasa — bo'sh xarita (nom
   * `product_name` dan, so'ng «Tovar #id»).
   */
  private async loadExtraCostProductNames(
    lists: Array<ExtraCostApprovalItem[] | null | undefined>,
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const ids = [
      ...new Set(
        lists
          .flatMap((list) => list ?? [])
          .map((item) => String(item?.product_id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    ];
    if (!ids.length || !this.catalogClient) return names;
    try {
      const response = await rmqSend<{
        data?: Array<{ id?: unknown; name?: unknown }>;
      }>(
        this.catalogClient,
        { cmd: 'catalog.product.find_by_ids' },
        { ids },
        { timeoutMs: 3_000, retries: 0 },
      );
      for (const row of response?.data ?? []) {
        const id =
          typeof row?.id === 'string' || typeof row?.id === 'number'
            ? String(row.id).trim()
            : '';
        const name = typeof row?.name === 'string' ? row.name.trim() : '';
        if (id && name) names.set(id, name);
      }
    } catch {
      // Nom faqat yorliq — katalog javob bermasa ham davom etamiz.
    }
    return names;
  }

  /**
   * (SPEC v2 §6) So'rovning tovarlari (nomlari bilan). Kechiktirilgan va
   * yangi darhol qatorlarda — `items` snapshot; eski qatorlarda — qisman
   * sotuvda `operation_payload.order_item_info`, aks holda buyurtmaning
   * hozirgi qatorlari (`orderItems`).
   */
  private extraCostApprovalItems(
    approval: Pick<
      OrderExtraCostApproval,
      'items' | 'action' | 'operation_payload'
    >,
    orderItems?: Array<{
      id?: unknown;
      product_id?: unknown;
      product_name?: string | null;
      quantity?: unknown;
    }> | null,
  ): ExtraCostApprovalItem[] {
    if (Array.isArray(approval.items)) return approval.items;
    return legacyExtraCostItems({
      action: approval.action,
      payload: approval.operation_payload,
      orderItems: orderItems ?? [],
    });
  }

  /** Bir nechta so'rov uchun tovarlar (nomlari bilan) — buyurtma qatorlari BITTA so'rovda. */
  private async resolveExtraCostItemsFor(
    approvals: OrderExtraCostApproval[],
  ): Promise<Map<string, ExtraCostApprovalItem[]>> {
    const result = new Map<string, ExtraCostApprovalItem[]>();
    if (!approvals.length) return result;
    const legacyOrderIds = [
      ...new Set(
        approvals
          .filter((approval) => !Array.isArray(approval.items))
          .map((approval) => String(approval.order_id)),
      ),
    ];
    const orderItems = new Map<string, OrderItem[]>();
    if (legacyOrderIds.length) {
      const rows = await this.orderItemRepo
        .find({ where: { order_id: In(legacyOrderIds) } })
        .catch(() => [] as OrderItem[]);
      for (const row of rows ?? []) {
        const key = String(row.order_id);
        orderItems.set(key, [...(orderItems.get(key) ?? []), row]);
      }
    }
    const raw = approvals.map((approval) => ({
      id: String(approval.id),
      items: this.extraCostApprovalItems(
        approval,
        orderItems.get(String(approval.order_id)),
      ),
    }));
    const names = await this.loadExtraCostProductNames(
      raw.map((row) => row.items),
    );
    for (const row of raw) {
      result.set(row.id, withExtraCostItemNames(row.items, names));
    }
    return result;
  }

  /**
   * (SPEC v2 §2/§6) Buyurtma javobidagi `extra_cost_request` ko'rinishi —
   * so'rovning qisqa holati (amal javobida ham, ro'yxatlarda ham bir xil).
   */
  private extraCostRequestView(
    approval: OrderExtraCostApproval,
    items: ExtraCostApprovalItem[],
  ) {
    const rejectReason = approval.reject_reason ?? null;
    return {
      id: String(approval.id),
      status: approval.status,
      mode: approval.mode ?? 'replay',
      action: approval.action,
      amount: Number(approval.amount ?? 0),
      requester_comment: extraCostRequesterReason(approval.operation_payload),
      items,
      auto_approve_at: this.extraCostAutoApproveAt(approval),
      created_at: approval.createdAt ?? null,
      decided_at: approval.decided_at ?? null,
      reject_reason: rejectReason,
      reject_reason_label: rejectReason
        ? (EXTRA_COST_REJECT_REASON_LABELS[
            rejectReason as ExtraCostRejectReason
          ] ?? null)
        : null,
      immediate: Boolean(approval.immediate),
      auto_approved: Boolean(approval.auto_approved),
    };
  }

  /** Amal javobi uchun: yangi kechiktirilgan so'rov (nomlar katalogdan). */
  private async deferredExtraCostResponse(approval: OrderExtraCostApproval) {
    const items = await this.resolveExtraCostItemsFor([approval]);
    return this.extraCostRequestView(
      approval,
      items.get(String(approval.id)) ?? [],
    );
  }

  /**
   * (SPEC v2 §2) Market egasiga xabar (Telegram ✅/❌ + kabinet) — bugungi
   * mexanizm, matn kechiktirilgan: buyurtma allaqachon sotilgan / qisman
   * sotilgan / bekor qilingan, kim qancha yozdi, tovarlar, tasdiq / rad
   * oqibati. BEST-EFFORT — amal javobi o'zgarmaydi.
   */
  private async notifyDeferredExtraCostRequested(
    approval: OrderExtraCostApproval,
    order: Order,
    items: ExtraCostApprovalItem[],
  ): Promise<void> {
    try {
      const orderNumber =
        orderNumberOf(approval.order_id) || `#${approval.order_id}`;
      const done =
        approval.action === 'cancel'
          ? 'bekor qilindi'
          : approval.action === 'partly_sell'
            ? 'qisman sotildi'
            : 'sotildi';
      const isManager =
        String(approval.requested_by_role ?? '').toLowerCase() ===
        String(Roles.MANAGER);
      const actorName = requestContext.get()?.userName;
      const actorLabel = isManager ? 'Menejer' : 'Kuryer';
      const products = formatExtraCostItems(items);
      // (ega 2026-12-17) Market «nega yozildi» ni ko'rsin — rad etishlarning
      // ko'pi «sabab ko'rsatilmagan» edi.
      const reason = extraCostRequesterReason(approval.operation_payload);
      await enqueueExtraCostNotification(this.outbox, {
        type: 'order.extra_cost_requested',
        approvalId: String(approval.id),
        orderId: String(approval.order_id),
        marketId: String(approval.market_id),
        link: EXTRA_COST_PENDING_LINK,
        title: `Qo'shimcha xarajat: buyurtma ${orderNumber}`,
        body: [
          `Buyurtma ${orderNumber} allaqachon ${done}.`,
          `${actorLabel}${actorName ? ` ${actorName}` : ''} ${formatSom(approval.amount)} qo'shimcha xarajat yozdi.`,
          reason ? `Sabab: ${reason}` : null,
          products ? `Tovarlar: ${products}` : null,
          `Buyurtma summasi: ${formatSom(order.total_price)}`,
          `Tasdiqlansa — ${formatSom(approval.amount)} xarajat yoziladi; rad etilsa — yozilmaydi (buyurtma holati o'zgarmaydi).`,
        ]
          .filter(Boolean)
          .join('\n'),
        data: {
          action: approval.action,
          amount: Number(approval.amount ?? 0),
          mode: 'deferred',
          reason,
          products: products || null,
          telegram_media: (approval.proof_file_keys ?? []).slice(0, 10),
          telegram_buttons: [
            [
              {
                text: '✅ Tasdiqlash',
                action: 'ec.ok',
                payload: { approval_id: String(approval.id) },
                order_id: String(approval.order_id),
                one_shot: false,
              },
              {
                text: '❌ Rad etish',
                action: 'ec.no',
                payload: { approval_id: String(approval.id) },
                order_id: String(approval.order_id),
                one_shot: false,
              },
            ],
          ],
        },
      });
    } catch (error) {
      this.logger.warn(
        `order.extra_cost_requested (deferred) bildirishnomasi navbatga qo'yilmadi (approval ${approval.id}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Eslatma / avtomatik tasdiq matni uchun tovarlar (kechiktirilganda). */
  private async extraCostProductsText(
    approval: OrderExtraCostApproval,
  ): Promise<string> {
    try {
      const items = await this.resolveExtraCostItemsFor([approval]);
      return formatExtraCostItems(items.get(String(approval.id)) ?? []);
    } catch {
      return '';
    }
  }

  /**
   * (SPEC v2 §3) Kechiktirilgan so'rovni TASDIQLASH — amal qayta ijro
   * QILINMAYDI, faqat E alohida tranzaksiya bo'lib yoziladi. BITTA
   * tranzaksiya:
   *   1. buyurtma qatori FOR UPDATE (rollback bilan poyga yo'q), darvoza —
   *      buyurtma bor, o'chirilmagan, holati amal oilasida (sotuv: SOLD /
   *      PAID / PARTLY_PAID / CLOSED; bekor: CANCELLED va keyingi bosqichlar).
   *      Darvoza o'tmasa — so'rov `void`, 409;
   *   2. shartli claim `pending → approved` (o'xshamasa — 409 «allaqachon
   *      yakunlangan», bot shu matnni taniydi);
   *   3. pul: FOR_MARKET −E, snapshot'dagi kassa −E (bo'lsa), daftar −E —
   *      dedup kaliti `extra-cost:<id>`. Ortiqcha bo'lsa FOR_MARKET −E
   *      ortiqcha hodisasi ichida — finance uni ortiqchani qo'llagandan
   *      KEYIN yozadi (`applyDeferredExtraCostOverage` izohi);
   *   4. hisob-kitob: `extra_cost_chain` + `extra_cost_market` qatorlari;
   *   5. buyurtma: `extra_cost = E` va market to'lov hisobi
   *      (`computeDeferredExtraCostOrderState`), ortiqcha — finance'ga;
   *   6. so'rov yozuvchiga xabar.
   * Commit'dan keyin — faoliyat jurnali va hisob-kitob «turtki»si.
   *
   * Biznes xatolari (kassa topilmadi, …) so'rovni YOPMAYDI — `void` kuryer E
   * ni jimgina yo'qotishi bo'lardi: qo'lda tasdiqda xato qaytadi, avtomatikda
   * esa infratuzilma xatosi kabi keyinroq qayta urinadi.
   */
  private async approveDeferredExtraCost(
    approval: OrderExtraCostApproval,
    requester: { id: string; roles?: string[] } | null,
    dto: { comment?: string } | undefined,
    options: { auto?: boolean },
  ) {
    const actorId = options.auto ? null : String(requester!.id);
    const snapshot = approval.deferred_snapshot;
    if (!snapshot) {
      // Kechiktirilgan qator snapshot'siz bo'lmaydi — yopilmaydi, ko'rinadi.
      throw new RpcException({
        statusCode: 500,
        message: "Qo'shimcha xarajat so'rovida hisob ma'lumoti yo'q",
      });
    }
    const amount = this.wholeExtraCost(approval.amount);
    const approvalId = String(approval.id);
    const orderId = String(approval.order_id);
    const itemsById = await this.resolveExtraCostItemsFor([approval]);
    const items = itemsById.get(approvalId) ?? [];
    const products = formatExtraCostItems(items);
    const orderNumber =
      snapshot.order_number || orderNumberOf(orderId) || `#${orderId}`;
    const legComment = `Qo'shimcha xarajat — №${orderNumber}${products ? ` · ${products}` : ''}`;
    const proofFiles = approval.proof_file_keys ?? [];
    const createdBy =
      this.numericActorId(approval.requested_by_user_id) ?? undefined;

    // Kassalar tranzaksiyadan OLDIN (masofaviy o'qish) — topilmasa so'rov
    // `pending` qoladi.
    const marketCashbox = await this.lookup.getCashboxByUser(
      String(approval.market_id),
      Cashbox_type.FOR_MARKET,
    );
    if (!marketCashbox) {
      this.notFound('Market kassasi topilmadi');
    }
    const chargedType = snapshot.charged_cashbox_type
      ? (snapshot.charged_cashbox_type as Cashbox_type)
      : null;
    const chargedUserId = this.numericActorId(snapshot.charged_user_id);
    if (chargedType && chargedUserId) {
      if (chargedType === Cashbox_type.BRANCH) {
        await this.lookup.ensureBranchCashbox(chargedUserId);
      }
      const charged = await this.lookup
        .getCashboxByUser(chargedUserId, chargedType)
        .catch(() => null);
      if (!charged) {
        this.notFound(
          chargedType === Cashbox_type.BRANCH
            ? 'Filial kassasi topilmadi'
            : 'Kuryer kassasi topilmadi',
        );
      }
    }

    const decidedAt = new Date();
    const comment = options.auto
      ? (dto?.comment ??
        'Muddat ichida javob berilmadi — avtomatik tasdiqlandi')
      : (dto?.comment ?? null);
    let gateReason: string | null = null;
    let overage = 0;
    let finalStatus: string | null = null;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      const order = await tx.getRepository(Order).findOne({
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order || order.isDeleted) {
        gateReason = EXTRA_COST_CLOSE_REASON.orderMissing;
      } else if (
        !isDeferredExtraCostFamilyStatus(approval.action, order.status)
      ) {
        gateReason = EXTRA_COST_CLOSE_REASON.outsideFamily(
          String(order.status),
        );
      }
      if (gateReason) {
        await this.voidOpenExtraCostApprovals(tx, {
          approvalId,
          reason: gateReason,
          actorId,
        });
        await queryRunner.commitTransaction();
        throw new ExtraCostRequestClosedError(gateReason);
      }
      const claimed = await this.claimExtraCostDecision(
        approvalId,
        {
          status: 'approved',
          decided_by_user_id: actorId,
          decided_at: decidedAt,
          decision_comment: comment,
          auto_approved: Boolean(options.auto),
          reject_reason: null,
        },
        tx.getRepository(OrderExtraCostApproval),
      );
      if (!claimed) {
        throw new ExtraCostRequestClosedError();
      }

      const dedupEpoch = `extra-cost:${approvalId}`;
      // Market buyurtmasi hisobi (5-qadam) OLDINDAN — ortiqcha bormi, shunga
      // qarab market oyog'i qayerdan yozilishi tanlanadi.
      const state =
        approval.action === 'cancel'
          ? {
              status: String(order!.status),
              paidAmount: Number(order!.paid_amount ?? 0),
              overage: 0,
            }
          : computeDeferredExtraCostOrderState({
              status: String(order!.status),
              toBePaid: Number(order!.to_be_paid ?? 0),
              paidAmount: Number(order!.paid_amount ?? 0),
              extraCost: amount,
            });
      overage = state.overage;
      finalStatus = state.status;
      const marketLeg = {
        user_id: String(approval.market_id),
        cashbox_type: Cashbox_type.FOR_MARKET,
        amount,
        operation_type: Operation_type.EXPENSE,
        source_type: Source_type.EXTRA_COST,
        source_id: orderId,
        created_by: createdBy,
        comment: legComment,
        proof_files: proofFiles.length ? proofFiles : undefined,
        dedup_epoch: dedupEpoch,
      };
      if (overage > 0) {
        /**
         * Ortiqcha bor — FOR_MARKET −E alohida oyoq bo'lib YUBORILMAYDI:
         * finance uni `finance.market.extra_cost_overage` ichida, ortiqchani
         * market buyurtmalariga qo'llagandan KEYIN (o'sha market navbatida)
         * yozadi. Aks holda −E tushgan zahoti kelgan sotuv manfiy balansdan
         * E ni avtomatik to'lardi, ortiqcha esa o'sha buyurtmaga ikkinchi
         * marta tushardi (E ikki marta). Oyoq shakli `updateCashboxBalance`
         * bilan AYNAN bir xil (dedup — `extra-cost:<id>`).
         */
        await this.outbox.enqueue(
          'FINANCE',
          'finance.market.extra_cost_overage',
          {
            market_id: String(approval.market_id),
            amount: overage,
            approval_id: approvalId,
            order_id: orderId,
            dedup_key: `extra-cost-overage:${approvalId}`,
            market_leg: {
              ...marketLeg,
              payment_method: PaymentMethod.CASH,
              allow_negative: true,
            },
          },
          { manager: tx },
        );
      } else {
        await this.updateCashboxBalance(marketLeg, tx);
      }
      if (chargedType && chargedUserId) {
        await this.updateCashboxBalance(
          {
            user_id: chargedUserId,
            cashbox_type: chargedType,
            amount,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: orderId,
            created_by: createdBy,
            comment: legComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
            dedup_epoch: dedupEpoch,
          },
          tx,
        );
      }
      // Daftar (`financial_balance_history`) ga yozilmaydi (ega 2026-12-06):
      // qo'shimcha xarajat kompaniya pulini o'zgartirmaydi — `extra-cost-ledger.ts`.

      await this.recordExtraCostSettlementRows(tx, {
        order_id: orderId,
        approval_id: approvalId,
        snapshot,
      });

      const statusChanged = state.status !== String(order!.status);
      const paidChanged = state.paidAmount !== Number(order!.paid_amount ?? 0);
      await this.updateFull(
        orderId,
        {
          extra_cost: amount,
          ...(statusChanged || paidChanged
            ? {
                status: state.status as Order_status,
                paid_amount: state.paidAmount,
              }
            : {}),
        },
        {
          id: actorId ?? undefined,
          roles: requester?.roles,
          note: "Qo'shimcha xarajat tasdiqlandi",
          audit: false,
        },
        tx,
        { suppressExternalSync: true },
      );
      await this.notifyExtraCostRequesters(tx, [claimed], 'approved', {
        autoApproved: Boolean(options.auto),
        products,
      });
      await queryRunner.commitTransaction();
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    await this.activityLog
      .log({
        entity_type: 'Order',
        entity_id: orderId,
        action: options.auto
          ? 'order.extra_cost_auto_approved'
          : 'order.extra_cost_approved',
        new_value: { extra_cost: amount, status: finalStatus },
        metadata: {
          approval_id: approvalId,
          mode: 'deferred',
          amount,
          market_id: String(approval.market_id),
          products: products || null,
          ...(overage > 0 ? { overage } : {}),
        },
      })
      .catch(() => undefined);
    // Turtki — to'xtab qolgan qatorlar mavjud qoldiq bilan darhol yopiladi.
    if (this.settlementService) {
      await this.settlementService
        .nudgeExtraCostSettlement({
          courier_id: snapshot.courier_id,
          branch_id: snapshot.branch_id,
          market_id: snapshot.market_id ?? String(approval.market_id),
          requester_id: actorId ?? 'system',
        })
        .catch(() => undefined);
    }

    Object.assign(approval, {
      status: 'approved',
      decided_by_user_id: actorId,
      decided_at: decidedAt,
      decision_comment: comment,
      auto_approved: Boolean(options.auto),
    });
    const [serializedApproval] = await this.withExtraCostRequesterNames([
      approval,
    ]);
    return successRes(
      {
        approval: serializedApproval,
        operation: {
          mode: 'deferred',
          order_id: orderId,
          extra_cost: amount,
          status: finalStatus,
          overage,
        },
      },
      200,
      options.auto
        ? "Qo'shimcha xarajat avtomatik tasdiqlandi"
        : "Qo'shimcha xarajat tasdiqlandi",
    );
  }

  /**
   * (SPEC v2 §3.5) Kechiktirilgan E tasdig'idagi ORTIQCHA (buyurtma to'langan
   * qismi yangi sof qarzdan oshgan) — marketning keyingi ochiq
   * buyurtmalariga, pul ko'chirmasdan. `order.extra_cost.apply_overage`:
   * faqat finance `finance.market.extra_cost_overage` hodisasidan, o'sha
   * marketning to'lov sinxroni navbatida (`marketOrderSyncChains`) — HQ
   * to'lovi sinxroni bilan aralashmaydi (u ham o'qib-yozadi).
   *
   * AYNAN BIR MARTA, BITTA tranzaksiyada: so'rov qatori FOR UPDATE;
   * `overage_applied_at` bor bo'lsa — takror (qayta yetkazish, timeout'dan
   * keyingi qayta yuborish, finance qayta ishga tushishi), hech narsa
   * qilinmaydi; aks holda ochiq (SOLD / PARTLY_PAID) buyurtmalar FOR UPDATE
   * va finance `applyPaymentToOrders` bilan AYNAN bir xil FIFO (eng eskisi
   * birinchi; manfiy qoldiq hovuzni oshiradi), belgi — shu tranzaksiyada.
   * Yarim qo'llanish yo'q (xato — hammasi qaytadi, outbox qayta yuboradi).
   *
   * FOR_MARKET −E ni finance shu hodisada, bu qo'llashdan KEYIN yozadi:
   * −E tushmaguncha sotuv manfiy balans ko'rmaydi (avtomatik to'lov yo'q) va
   * ochiq bo'lsa shu yerda ortiqchani oladi; −E tushgandan keyingi sotuv esa
   * faqat qo'llanmay qolgan qismni (ochiq buyurtma bo'lmasa) manfiy
   * balansdan oladi — E ikki marta hisoblanmaydi.
   *
   * So'rov endi `approved` emas (buyurtma orqaga qaytarilgan) — buyurtmalarga
   * tegilmaydi (market ortiqchasi rollback'dan keyingi manfiy balansda),
   * belgi baribir qo'yiladi.
   */
  async applyDeferredExtraCostOverage(data: {
    approval_id?: string | number | null;
    market_id?: string | number | null;
    amount?: number | string | null;
  }) {
    const approvalId = String(data?.approval_id ?? '').trim();
    const marketId = String(data?.market_id ?? '').trim();
    const amount = Number(data?.amount ?? 0);
    if (!/^\d+$/.test(approvalId) || !/^\d+$/.test(marketId) || !(amount > 0)) {
      this.badRequest(
        "Ortiqcha: approval_id, market_id (raqam) va amount (> 0) bo'lishi kerak",
      );
    }
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      const approvalRepo = tx.getRepository(OrderExtraCostApproval);
      const approval = await approvalRepo.findOne({
        where: { id: approvalId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!approval || String(approval.market_id) !== marketId) {
        this.notFound("Qo'shimcha xarajat so'rovi topilmadi");
      }
      if (approval.overage_applied_at) {
        await queryRunner.commitTransaction();
        return successRes(
          { applied: false, duplicate: true, orders: [], leftover: 0 },
          200,
          "Ortiqcha allaqachon qo'llangan",
        );
      }
      const applied =
        approval.status === 'approved'
          ? await this.applyOverageToMarketOrders(tx, marketId, amount)
          : null;
      await approvalRepo.update(
        { id: approvalId },
        { overage_applied_at: new Date() },
      );
      await queryRunner.commitTransaction();
      return successRes(
        {
          applied: Boolean(applied),
          duplicate: false,
          orders: applied?.orders ?? [],
          leftover: applied?.leftover ?? 0,
        },
        200,
        applied
          ? "Ortiqcha market buyurtmalariga qo'llandi"
          : "So'rov endi tasdiqlangan emas — ortiqcha buyurtmalarga qo'llanmadi",
      );
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Finance `applyPaymentToOrders` ning order-service'dagi aynan nusxasi
   * (tranzaksiya va qator qulfi bilan): marketning SOLD / PARTLY_PAID
   * buyurtmalari, ENG ESKISI BIRINCHI (`createdAt`, `id`), sahifama-sahifa
   * (finance kabi 100 tadan, ko'pi bilan 50 sahifa) to'lov qoplanguncha
   * o'qiladi — o'qish yozishdan OLDIN tugaydi. Qoldiq
   * `to_be_paid − extra_cost − paid_amount`: manfiy — hovuz oshadi va
   * buyurtma PAID; 0 — PAID; hovuz yetsa — PAID (`paid_amount = to_be_paid`),
   * yetmasa — PARTLY_PAID (`paid_amount += hovuz`). Hamkorga xabar yo'q.
   */
  private async applyOverageToMarketOrders(
    tx: EntityManager,
    marketId: string,
    amount: number,
  ): Promise<{
    orders: Array<{ id: string; status: Order_status; paid_amount: number }>;
    leftover: number;
  }> {
    const pageSize = 100;
    const maxPages = 50;
    const orderRepo = tx.getRepository(Order);
    const remainingOf = (order: Order) =>
      Math.max(Number(order.to_be_paid ?? 0) || 0, 0) -
      Math.max(Number(order.extra_cost ?? 0) || 0, 0) -
      Math.max(Number(order.paid_amount ?? 0) || 0, 0);
    const orders: Order[] = [];
    let covered = 0;
    for (let page = 0; page < maxPages; page += 1) {
      const rows = await orderRepo.find({
        where: {
          market_id: marketId,
          isDeleted: false,
          status: In([Order_status.SOLD, Order_status.PARTLY_PAID]),
        },
        order: { createdAt: 'ASC', id: 'ASC' },
        skip: page * pageSize,
        take: pageSize,
        lock: { mode: 'pessimistic_write' },
      });
      for (const row of rows ?? []) {
        orders.push(row);
        covered += remainingOf(row);
      }
      if ((rows ?? []).length < pageSize || covered >= amount) break;
    }

    let pool = amount;
    const written: Array<{
      id: string;
      status: Order_status;
      paid_amount: number;
    }> = [];
    const write = async (
      order: Order,
      status: Order_status,
      paidAmount: number,
    ) => {
      await this.updateFull(
        String(order.id),
        { status, paid_amount: paidAmount },
        undefined,
        tx,
        { suppressExternalSync: true },
      );
      written.push({ id: String(order.id), status, paid_amount: paidAmount });
    };
    for (const order of orders) {
      const remaining = remainingOf(order);
      const fullPaid = Math.max(Number(order.to_be_paid ?? 0) || 0, 0);
      if (remaining < 0) {
        // Market bizga qarzdor — hovuz oshadi, buyurtma yopiladi.
        pool -= remaining;
        await write(order, Order_status.PAID, fullPaid);
      } else if (remaining === 0) {
        await write(order, Order_status.PAID, fullPaid);
      } else if (pool <= 0) {
        continue;
      } else if (pool >= remaining) {
        pool -= remaining;
        await write(order, Order_status.PAID, fullPaid);
      } else {
        const paidBefore = Math.max(Number(order.paid_amount ?? 0) || 0, 0);
        await write(order, Order_status.PARTLY_PAID, paidBefore + pool);
        pool = 0;
      }
    }
    return { orders: written, leftover: Math.max(pool, 0) };
  }

  /**
   * (hwTkXsGi) Orqaga qaytarishda — qulf ostidagi qayta tekshiruvdan keyin,
   * kassa yozuvlaridan OLDIN, shu tranzaksiyada: ochiq so'rovlar `void`,
   * tasdiqlanganlari `reversed` (pulni qaytarish rollback'ning o'zida,
   * o'zgarmagan). Asosiy buyurtmaga qo'shiladigan qisman sotuv qoldiqlaridagi
   * ochiq so'rovlar `mergePartialChildrenBack` da yopiladi.
   */
  private async closeExtraCostApprovalsOnRollback(
    tx: EntityManager,
    orderId: string,
    requester: { id: string },
  ): Promise<void> {
    const repo = tx.getRepository(OrderExtraCostApproval);
    await this.voidOpenExtraCostApprovals(tx, {
      orderIds: [String(orderId)],
      reason: EXTRA_COST_CLOSE_REASON.rolledBack,
      actorId: requester.id,
    });
    // (GykuOz8f) Tasdiqsiz yozilgan (`immediate`) xarajat ham shu yerda
    // `reversed`; teskari qaytarishga xabar yuborilmaydi.
    await repo
      .createQueryBuilder()
      .update(OrderExtraCostApproval)
      .set({
        status: 'reversed',
        closed_reason: EXTRA_COST_CLOSE_REASON.reversed,
        closed_at: () => 'now()',
        closed_by_user_id: this.numericActorId(requester.id),
      } as never)
      .where(
        'order_id = :orderId AND status = :approved AND is_deleted = false',
        { orderId: String(orderId), approved: 'approved' },
      )
      .execute();
  }

  /**
   * (hwTkXsGi) Tasdiq qayta ijrosi xato berdi — so'rov taqdiri (karta, 5-band):
   *  • darvoza (buyurtma «kutilmoqda» emas, holati o'zgargan) yoki biznes
   *    xatosi (400/403/404/409) — so'rov sababi bilan `void`, javob 409
   *    «Bu so'rov allaqachon yakunlangan — …»;
   *  • qarorni boshqa joy yozgan — 409, so'rovga tegilmaydi;
   *  • infratuzilma (timeout, 5xx, DB/tarmoq, javob bermagan lookup) — xato
   *    o'zgarmaydi, so'rov `pending` qoladi (claim sotuv bilan birga qaytgan).
   */
  private async settleFailedExtraCostReplay(
    approval: OrderExtraCostApproval,
    error: unknown,
    actorId: string | null,
  ): Promise<never> {
    let reason: string;
    if (error instanceof ExtraCostRequestClosedError) {
      if (!error.closeReason) throw error;
      reason = error.closeReason;
    } else {
      const raw = error instanceof RpcException ? error.getError() : null;
      const body =
        raw && typeof raw === 'object'
          ? (raw as { statusCode?: unknown; message?: unknown })
          : null;
      const statusCode = Number(body?.statusCode);
      const bodyMessage = body?.message;
      const message =
        typeof raw === 'string'
          ? raw
          : Array.isArray(bodyMessage)
            ? bodyMessage.map(String).join('; ')
            : typeof bodyMessage === 'string'
              ? bodyMessage
              : '';
      if (![400, 403, 404, 409].includes(statusCode)) {
        throw error;
      }
      if (
        EXTRA_COST_INFRA_MESSAGES.some((pattern) => pattern.test(message)) &&
        !(await this.extraCostPartyDeleted(approval, message))
      ) {
        throw error;
      }
      if (message === ORDER_NOT_WAITING_MESSAGE) {
        const order = await this.orderRepo.findOne({
          where: { id: String(approval.order_id) },
        });
        reason =
          order && !order.isDeleted
            ? EXTRA_COST_CLOSE_REASON.notWaiting(String(order.status))
            : EXTRA_COST_CLOSE_REASON.orderMissing;
      } else {
        reason = EXTRA_COST_CLOSE_REASON.failed(message);
      }
    }
    // (GykuOz8f) Yopilish va kuryerga xabar — bitta tranzaksiyada.
    const closed = await this.dataSource.transaction((manager) =>
      this.voidOpenExtraCostApprovals(manager, {
        approvalId: String(approval.id),
        reason,
        actorId,
      }),
    );
    if (!closed.length) {
      throw new ExtraCostRequestClosedError();
    }
    this.logger.warn(
      `extra cost #${approval.id} (buyurtma #${approval.order_id}) yopildi (void): ${reason}`,
    );
    throw new ExtraCostRequestClosedError(reason);
  }

  /**
   * (hwTkXsGi) «Market / Kuryer / Menejer topilmadi» — lookup xatoni yutgani
   * (infra) yoki yozuv haqiqatan o'chirilgani. Identity'dan to'g'ridan-to'g'ri
   * so'raladi: 404 — o'chirilgan, so'rovni bajarib bo'lmaydi (biznes, `void`);
   * topildi yoki javob yo'q — infra (`pending` qoladi). Kassa topilmasa —
   * doim infra.
   */
  private async extraCostPartyDeleted(
    approval: OrderExtraCostApproval,
    message: string,
  ): Promise<boolean> {
    const userId =
      message === 'Market topilmadi'
        ? approval.market_id
        : message === 'Kuryer topilmadi' || message === 'Menejer topilmadi'
          ? approval.requested_by_user_id
          : null;
    if (!userId) {
      return false;
    }
    const user = await this.lookup
      .getUserByIdStrict(String(userId))
      .catch(() => undefined);
    return user === null;
  }

  private isUniqueViolation(error: unknown, constraint: string): boolean {
    if (!(error instanceof QueryFailedError)) return false;
    const pgError = error.driverError as {
      code?: string;
      constraint?: string;
      message?: string;
    };
    return (
      pgError?.code === '23505' &&
      (pgError.constraint === constraint ||
        String(pgError.message ?? '').includes(constraint))
    );
  }

  /**
   * w2bDrE3i: market bo'yicha qo'shimcha xarajat DARVOZASI — kuryer/menejer
   * `can_add_extra_cost` ruxsatidan OLDIN (AND: ikkalasi ham ochiq bo'lishi
   * shart). Faqat aniq `false` yopadi: maydon yo'q (eski identity) —
   * avvalgi xulq (ochiq). Mavjud marketlar migratsiya 114 da ochiq qoldi.
   */
  private assertMarketExtraCostEnabled(
    market: { extra_cost_enabled?: boolean | null } | null | undefined,
  ): void {
    if (market?.extra_cost_enabled === false) {
      this.forbidden(
        "Bu market uchun qo'shimcha xarajat yopiq — admin market sozlamasida ochishi kerak",
      );
    }
  }

  /**
   * (0Ngp09FG) `order_number` — mijozga ko'rinadigan raqam ("EL-…", ichki id
   * emas); `requested_by.name` — so'rovchi (kuryer/menejer) ismi. Ism faqat
   * market ko'radigan javoblarda (ro'yxat, tasdiq/rad) identity'dan
   * to'ldiriladi (`withExtraCostRequesterNames`); kuryerning o'z 202
   * javobida va ism olinmasa — `null`.
   */
  private serializeExtraCostApproval(
    approval: OrderExtraCostApproval,
    requesterName: string | null = null,
    /** (SPEC v2) Tovarlar nomlari bilan; berilmasa — snapshot (nomsiz). */
    items?: ExtraCostApprovalItem[] | null,
  ) {
    return {
      id: String(approval.id),
      order_id: String(approval.order_id),
      order_number: orderNumberOf(approval.order_id) || null,
      market_id: String(approval.market_id),
      requested_by_user_id: String(approval.requested_by_user_id),
      requested_by_role: approval.requested_by_role,
      requested_by: {
        id: String(approval.requested_by_user_id),
        name: requesterName,
      },
      requester_branch_id: approval.requester_branch_id
        ? String(approval.requester_branch_id)
        : null,
      action: approval.action,
      amount: Number(approval.amount ?? 0),
      // (ega 2026-12-17) Yozuvchi sababi (sotish / bekor izohi) — market
      // «nega yozildi» ni ko'radi.
      requester_comment: extraCostRequesterReason(approval.operation_payload),
      proof_file_keys: approval.proof_file_keys ?? [],
      status: approval.status,
      decided_by_user_id: approval.decided_by_user_id
        ? String(approval.decided_by_user_id)
        : null,
      decided_at: approval.decided_at,
      decision_comment: approval.decision_comment,
      // (1tnpaIqd) avtomatik tasdiq qo'lda tasdiqdan ajratiladi.
      auto_approved: Boolean(approval.auto_approved),
      // (GykuOz8f) market tasdig'isiz darhol yozilgan (`approved` bo'lib).
      immediate: Boolean(approval.immediate),
      // (1tnpaIqd → AFZaUUi5) muddat: kutilayotgan so'rov shu vaqtgacha
      // javobsiz qolsa avtomatik tasdiqlanadi (sukut 24 soat). So'rov
      // yopilgan — null.
      auto_approve_at: this.extraCostAutoApproveAt(approval),
      reject_reason: approval.reject_reason ?? null,
      // (hwTkXsGi) `void` / `reversed` sababi va vaqti (boshqa holatlarda null).
      closed_reason: approval.closed_reason ?? null,
      closed_at: approval.closed_at ?? null,
      // (SPEC v2) 'replay' (eski) | 'deferred' (amal bajarilgan, E alohida)
      // va qaysi tovarlar uchunligi.
      mode: approval.mode ?? 'replay',
      items: items ?? approval.items ?? [],
      createdAt: approval.createdAt,
      updatedAt: approval.updatedAt,
    };
  }

  /**
   * (0Ngp09FG) So'rovchilar ismi — BITTA `identity.user.find_by_ids`
   * (ro'yxat ≤100 qator, N+1 emas). Ism faqat ko'rinadigan yorliq: identity
   * javob bermasa/xato bersa ro'yxat to'xtamaydi — ism `null` (fail-open,
   * 3 s, qayta urinishsiz).
   */
  private async withExtraCostRequesterNames(
    approvals: OrderExtraCostApproval[],
  ) {
    const [names, items] = await Promise.all([
      this.loadExtraCostUserNames(
        approvals.map((approval) => approval.requested_by_user_id),
      ),
      // (SPEC v2) Tovarlar (nomlari bilan) — xato ro'yxatni to'xtatmaydi.
      this.resolveExtraCostItemsFor(approvals).catch(
        () => new Map<string, ExtraCostApprovalItem[]>(),
      ),
    ]);
    return approvals.map((approval) =>
      this.serializeExtraCostApproval(
        approval,
        names.get(String(approval.requested_by_user_id)) ?? null,
        items.get(String(approval.id)) ?? null,
      ),
    );
  }

  /**
   * Foydalanuvchi ismlari (so'rovchi kuryer / menejer, GykuOz8f: market nomi
   * ham) — BITTA `identity.user.find_by_ids`, 3 s, qayta urinishsiz;
   * javob bo'lmasa — bo'sh xarita (ism `null`).
   */
  private async loadExtraCostUserNames(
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
    for (const user of Array.isArray(response?.data) ? response.data : []) {
      const id =
        typeof user?.id === 'string' || typeof user?.id === 'number'
          ? String(user.id)
          : '';
      const name = typeof user?.name === 'string' ? user.name.trim() : '';
      if (id) names.set(id, name || null);
    }
    return names;
  }

  /**
   * (GykuOz8f) Buyurtma mijozlari — BITTA `identity.customer.find_by_ids`,
   * 3 s, qayta urinishsiz; javob bo'lmasa — bo'sh xarita.
   */
  private async loadExtraCostCustomers(
    rawIds: string[],
  ): Promise<Map<string, { name: string | null; phone: string | null }>> {
    const ids = [...new Set(rawIds.filter((id) => /^\d+$/.test(id)))];
    const customers = new Map<
      string,
      { name: string | null; phone: string | null }
    >();
    if (!ids.length) return customers;
    const response = await rmqSend<{
      data?: Array<{ id?: unknown; name?: unknown; phone_number?: unknown }>;
    }>(
      this.identityClient,
      { cmd: 'identity.customer.find_by_ids' },
      { ids },
      { timeoutMs: 3000, retries: 0 },
    ).catch(() => ({ data: [] }));
    const textOf = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    for (const customer of Array.isArray(response?.data) ? response.data : []) {
      const id =
        typeof customer?.id === 'string' || typeof customer?.id === 'number'
          ? String(customer.id)
          : '';
      if (id) {
        customers.set(id, {
          name: textOf(customer.name),
          phone: textOf(customer.phone_number),
        });
      }
    }
    return customers;
  }

  /**
   * (AFZaUUi5) Avtomatik tasdiq vaqti — qoida `computeExtraCostAutoApproveAt`
   * da (GykuOz8f: buyurtma javobidagi `pending_extra_cost_approval` ham
   * shundan).
   */
  private extraCostAutoApproveAt(
    approval: Pick<
      OrderExtraCostApproval,
      | 'status'
      | 'createdAt'
      | 'auto_approve_from'
      | 'auto_retry_at'
      | 'reminder_sent_at'
    >,
  ): string | null {
    return computeExtraCostAutoApproveAt(approval);
  }

  private requesterPrimaryRole(requester: { roles?: string[] }) {
    const roles = requester.roles ?? [];
    if (roles.some((role) => String(role).toLowerCase() === Roles.MANAGER)) {
      return Roles.MANAGER;
    }
    if (roles.some((role) => String(role).toLowerCase() === Roles.COURIER)) {
      return Roles.COURIER;
    }
    return roles[0] ? String(roles[0]).toLowerCase() : null;
  }

  /**
   * Tasdiq so'rovining PULGA ta'sir qiladigan "barmoq izi" (audit M3): amal,
   * xarajat summasi va amalning summalari — qisman sotuvda yangi narx va
   * qatorlar, sotuvda `paidAmount`. Izoh va dalil fayllari kirmaydi: ular
   * bajariladigan pul amalini o'zgartirmaydi.
   */
  private extraCostRequestFingerprint(
    action: ExtraCostApprovalAction,
    amount: unknown,
    payload: Record<string, unknown> | null | undefined,
  ): string {
    const source = payload ?? {};
    const toNumberOrNull = (value: unknown): number | null =>
      value === undefined || value === null || value === ''
        ? null
        : Number(value);
    const toKeyPart = (value: unknown): string =>
      typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : '';
    const items = Array.isArray(source.order_item_info)
      ? (source.order_item_info as Array<Record<string, unknown> | null>)
          .map((item) =>
            [
              toKeyPart(item?.order_item_id),
              toKeyPart(item?.product_id),
              Number(item?.quantity ?? 0),
            ].join(':'),
          )
          .sort()
      : [];
    return JSON.stringify({
      action,
      amount: Number(amount ?? 0),
      totalPrice:
        action === 'partly_sell' ? toNumberOrNull(source.totalPrice) : null,
      paidAmount: action === 'sell' ? toNumberOrNull(source.paidAmount) : null,
      items: action === 'partly_sell' ? items : [],
    });
  }

  private async requestExtraCostApprovalIfNeeded(params: {
    order: Order;
    requester: { id: string; roles?: string[]; branch_id?: string | null };
    action: ExtraCostApprovalAction;
    extraCost: number;
    proofFiles: string[];
    dto: Record<string, unknown>;
    /** w2bDrE3i: `extra_cost_requires_approval` sozlamasi. */
    market?: ExtraCostMarketPolicy | null;
    /**
     * (hwTkXsGi) Market tasdig'ini qayta ijro — so'rov ochilmaydi. Ilgari
     * bu belgi `dto.extraCostApproved` edi; endi faqat ichki parametr (RMQ
     * yuklamasidagi belgi tasdiqni chetlab o'tmaydi).
     */
    options?: ExtraCostExecutionOptions;
  }) {
    const { order, requester, action, extraCost, proofFiles, dto } = params;
    if (
      params.options?.extraCostApproval ||
      !this.isExtraCostApprovalRequired({ extraCost, market: params.market })
    ) {
      return null;
    }

    /**
     * (hwTkXsGi) So'rov BUYURTMA QULFI ostida yoziladi — sotuv, rollback va
     * tasdiq bilan bir tartibda (avval buyurtma, keyin so'rov). Shu payt
     * sotilayotgan buyurtmaga yangi so'rov ochilmaydi, eski so'rovni
     * almashtirish esa parallel tasdiqni ustidan yozmaydi (shartli UPDATE).
     */
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let saved: OrderExtraCostApproval;
    try {
      const tx = queryRunner.manager;
      await this.lockWaitingOrder(tx, String(order.id));
      const repo = tx.getRepository(OrderExtraCostApproval);
      const existing = await repo.findOne({
        where: {
          order_id: String(order.id),
          status: 'pending',
          isDeleted: false,
        },
        order: { createdAt: 'DESC' },
      });
      if (existing) {
        /**
         * ⚠️ ESKI SO'ROV FAQAT AYNAN SHU SO'ROV BO'LSA QAYTARILADI (audit M3).
         *
         * Ilgari kutilayotgan so'rov faqat `order_id` bo'yicha topilib, yangi
         * so'rov (boshqa amal yoki summa) jimgina tashlab yuborilardi. Kuryer
         * SOTISH (xarajat 5 000) so'rovidan keyin mijoz rad etib BEKOR
         * (xarajat 3 000) yuborsa, unga eski #1 qaytardi; market #1 ni
         * tasdiqlaganda `sellOrder` bajarilardi — qaytayotgan tovar uchun
         * soxta sotuv (kuryerga yig'ilmagan naqd qarzi, marketga kirim).
         * Teskarisi ham: bekor kutilayotganda sotuv so'rovi BEKORni
         * bajartirardi.
         *
         * Endi: amal, summa va amalning pul maydonlari bir xil bo'lsa —
         * takroriy yuborish, eski so'rov qaytadi. Farq qilsa — kuryerning
         * OXIRGI niyati ustun: eski so'rov yopiladi (hwTkXsGi: `void` — market
         * rad etmagan) va yangisi ochiladi. Market faqat oxirgi so'rovni
         * ko'radi va tasdiqlaydi.
         *
         * (hwTkXsGi) Eski so'rov faqat hali tasdiqlab bo'ladigan bo'lsa
         * qaytariladi: ochilgandan keyin buyurtma holati o'zgargan (masalan
         * filialga qaytib, qayta jo'natilgan) so'rovni tasdiq darvozasi
         * baribir yopadi — kuryer 202 olib, amali jimgina yo'qolardi. Boshqa
         * foydalanuvchining so'rovi ham qaytarilmaydi: qayta ijro so'rov
         * egasi nomidan bajariladi (pul uning kassasiga yoziladi).
         */
        const changedTo = await this.extraCostStatusChangedSince(
          tx,
          String(existing.id),
        );
        const isSameRequest =
          !changedTo &&
          String(existing.requested_by_user_id) === String(requester.id) &&
          this.extraCostRequestFingerprint(
            existing.action,
            existing.amount,
            existing.operation_payload,
          ) === this.extraCostRequestFingerprint(action, extraCost, dto);
        if (isSameRequest) {
          await queryRunner.commitTransaction();
          return successRes(
            {
              approval_required: true,
              approval: this.serializeExtraCostApproval(existing),
            },
            202,
            "Market tasdig'i kutilmoqda",
          );
        }
        await this.voidOpenExtraCostApprovals(tx, {
          orderIds: [String(order.id)],
          reason: changedTo
            ? EXTRA_COST_CLOSE_REASON.statusChanged(changedTo)
            : EXTRA_COST_CLOSE_REASON.superseded(
                action,
                extraCost,
                existing.action,
              ),
          actorId: requester.id,
        });
      }

      saved = await repo.save(
        repo.create({
          order_id: String(order.id),
          market_id: String(order.market_id),
          requested_by_user_id: String(requester.id),
          requested_by_role: this.requesterPrimaryRole(requester),
          requester_branch_id: requester.branch_id
            ? String(requester.branch_id)
            : null,
          action,
          amount: extraCost,
          proof_file_keys: proofFiles,
          operation_payload: {
            ...dto,
            extraCost,
            proofFileKeys: proofFiles,
            proofFileKeysVerified: true,
          },
          status: 'pending',
        }),
      );
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      // Partial unique indeks (bitta buyurtmada bitta ochiq so'rov) — qulf
      // ortidagi oxirgi to'siq.
      if (this.isUniqueViolation(error, EXTRA_COST_PENDING_UNIQUE_INDEX)) {
        throw new RpcException({
          statusCode: 409,
          message:
            "Bu buyurtmaga shu payt boshqa qo'shimcha xarajat so'rovi ochildi — qaytadan urinib ko'ring",
        });
      }
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }
    // (DuST9k8j #2) market EGASIGA xabar (in-app + Telegram DM, tugmalar
    // bilan). BEST-EFFORT: yuborib bo'lmasa ham kuryerning 202 javobi o'zgarmaydi.
    await this.notifyExtraCostRequested(saved, order);
    return successRes(
      {
        approval_required: true,
        approval: this.serializeExtraCostApproval(saved),
      },
      202,
      "Market tasdig'i kutilmoqda",
    );
  }

  /**
   * (DuST9k8j) `order.extra_cost_requested` → bildirishnoma yadrosi (outbox).
   * Qabul qiluvchi — market EGASI (`market_id`; market_operator tasdiqlay
   * olmaydi). Telegram: isbot fayllari (1 — rasm+izoh+tugma bitta postda,
   * ko'p — albom + alohida xabarda tugmalar) va ✅/❌ tugmalari.
   */
  private async notifyExtraCostRequested(
    approval: OrderExtraCostApproval,
    order: Order,
  ): Promise<void> {
    try {
      const actionLabel =
        approval.action === 'cancel'
          ? 'Bekor qilish'
          : approval.action === 'partly_sell'
            ? 'Qisman sotuv'
            : 'Sotuv';
      const courierName = requestContext.get()?.userName;
      const reason = extraCostRequesterReason(approval.operation_payload);
      await enqueueExtraCostNotification(this.outbox, {
        type: 'order.extra_cost_requested',
        approvalId: String(approval.id),
        orderId: String(approval.order_id),
        marketId: String(approval.market_id),
        link: EXTRA_COST_PENDING_LINK,
        title: `Qo'shimcha xarajat: buyurtma #${approval.order_id}`,
        body: [
          `Amal: ${actionLabel}`,
          `Summa: ${formatSom(approval.amount)}`,
          courierName ? `Kuryer: ${courierName}` : null,
          reason ? `Sabab: ${reason}` : null,
          `Buyurtma summasi: ${formatSom(order.total_price)}`,
        ]
          .filter(Boolean)
          .join('\n'),
        data: {
          action: approval.action,
          amount: Number(approval.amount ?? 0),
          reason,
          telegram_media: (approval.proof_file_keys ?? []).slice(0, 10),
          telegram_buttons: [
            [
              {
                // Bir martalik EMAS: takroriy bosish — serverda atomik
                // "allaqachon yakunlangan" (1tnpaIqd).
                text: '✅ Tasdiqlash',
                action: 'ec.ok',
                payload: { approval_id: String(approval.id) },
                order_id: String(approval.order_id),
                one_shot: false,
              },
              {
                text: '❌ Rad etish',
                action: 'ec.no',
                payload: { approval_id: String(approval.id) },
                order_id: String(approval.order_id),
                one_shot: false,
              },
            ],
          ],
        },
      });
    } catch (error) {
      this.logger.warn(
        `order.extra_cost_requested bildirishnomasi navbatga qo'yilmadi (approval ${approval.id}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private assertCanDecideExtraCostApproval(
    requester: { id: string; roles?: string[] },
    approval: OrderExtraCostApproval,
  ) {
    if (
      this.hasRole(requester, Roles.SUPERADMIN) ||
      this.hasRole(requester, Roles.ADMIN)
    ) {
      return;
    }
    if (
      this.hasRole(requester, Roles.MARKET) &&
      String(requester.id) === String(approval.market_id)
    ) {
      return;
    }
    this.forbidden("Bu qo'shimcha xarajat so'rovini tasdiqlash mumkin emas");
  }

  async listExtraCostApprovals(
    requester: {
      id: string;
      roles?: string[];
      market_id?: string | null;
      /** 3b: 2+ faol marketli operator — hammasi birga (D5). */
      market_ids?: string[] | null;
    },
    filters?: { status?: string; auto_approved?: boolean },
  ) {
    const status = String(filters?.status ?? 'pending').toLowerCase();
    const where: Record<string, unknown> = {
      status,
      isDeleted: false,
    };
    // (1tnpaIqd #4) avtomatik tasdiqlanganlar — alohida filtr.
    if (typeof filters?.auto_approved === 'boolean') {
      where.auto_approved = filters.auto_approved;
    }
    if (
      !this.hasRole(requester, Roles.SUPERADMIN) &&
      !this.hasRole(requester, Roles.ADMIN)
    ) {
      if (this.hasRole(requester, Roles.MARKET)) {
        where.market_id = String(requester.id);
      } else if (this.hasRole(requester, Roles.MARKET_OPERATOR)) {
        // (6QLF7nst) operator — faqat o'qish, faqat o'zi FAOL ishlaydigan
        // marketlar (gateway a'zoliklardan qo'yadi; 3b: 2+ — `market_ids`).
        // Market yo'q — hech narsa ko'rinmaydi.
        const operatorMarketIds = operatorScopeMarketIds(requester);
        if (!operatorMarketIds.length) {
          this.forbidden('Operator hech qaysi marketga biriktirilmagan');
        }
        where.market_id =
          operatorMarketIds.length === 1
            ? operatorMarketIds[0]
            : In(operatorMarketIds);
      } else {
        this.forbidden("Qo'shimcha xarajat tasdiqlarini ko'rish mumkin emas");
      }
    }
    const approvals = await this.extraCostApprovalRepo.find({
      where,
      order: { createdAt: 'DESC' },
      take: 100,
    });
    return successRes(
      await this.withExtraCostRequesterNames(approvals),
      200,
      'Extra cost approvals',
    );
  }

  /**
   * (GykuOz8f) «Qo'shimcha xarajatli buyurtmalar» sahifasi —
   * `GET /orders/extra-costs`. Kuryer, filial menejeri, market va market
   * operatori (faqat o'qish); admin / superadmin — 403. Doira faqat token
   * ma'lumotidan (`resolveExtraCostScope`), tablar `EXTRA_COST_TABS`.
   *
   * Haqiqiy sahifalash: `"createdAt" DESC, id DESC`, `total` — tanlangan tab
   * soni; `counts` — doiradagi har tab soni (BITTA `GROUP BY status`).
   * O'chirilgan so'rov va o'chirilgan buyurtmaniki ko'rinmaydi. Qatorga
   * buyurtma holati, mijoz, market nomi (telefonsiz), isbotlar soni va rad
   * sababi yorlig'i qo'shiladi: ismlar BITTA identity chaqiruvida, mijozlar
   * BITTA chaqiruvda (javob bo'lmasa — `null`).
   */
  async pageExtraCosts(
    requester: ExtraCostPageRequester,
    query: {
      tab?: string | null;
      page?: number | string | null;
      limit?: number | string | null;
    } = {},
  ) {
    const scope = resolveExtraCostScope(requester);
    const tab = parseExtraCostTab(query?.tab);
    if (!tab) {
      this.badRequest("Noto'g'ri tab");
    }
    const page = Math.max(Math.floor(Number(query?.page) || 1), 1);
    const limit = Math.min(
      Math.max(Math.floor(Number(query?.limit) || 10), 1),
      100,
    );
    const grouped = await this.visibleExtraCostQuery(scope)
      .select('a.status', 'status')
      .addSelect('COUNT(*)::int', 'count')
      .groupBy('a.status')
      .getRawMany<{ status: string; count: number }>();
    const counts = buildExtraCostCounts(grouped);
    const total = counts[tab];
    const offset = (page - 1) * limit;
    let items: Array<Record<string, unknown>> = [];
    if (offset < total) {
      const statuses = EXTRA_COST_TAB_STATUSES[tab];
      const qb = this.visibleExtraCostQuery(scope)
        .addSelect('o.status', 'order_status')
        .addSelect('o.customer_id', 'order_customer_id')
        .addSelect('o.extra_number', 'order_extra_number');
      if (statuses) {
        qb.andWhere('a.status IN (:...tabStatuses)', {
          tabStatuses: [...statuses],
        });
      }
      const { entities, raw } = await qb
        .orderBy('a.createdAt', 'DESC')
        .addOrderBy('a.id', 'DESC')
        .offset(offset)
        .limit(limit)
        .getRawAndEntities();
      items = await this.extraCostPageItems(
        entities,
        raw as Array<Record<string, unknown>>,
      );
    }
    return successRes(
      { items, total, page, limit, counts },
      200,
      'Extra costs',
    );
  }

  /**
   * (GykuOz8f) So'rov isboti (rasm / video) — `GET
   * /orders/extra-costs/:id/proofs/:index`. Ro'yxat bilan AYNI ko'rish
   * qoidasi: ko'rinmaydigan so'rov — 404 «So'rov topilmadi», raqam
   * oralig'idan tashqari — 404. Kutilayotgan / rad etilgan / yopilgan
   * so'rov isboti ham (u `orders.proof_files` da yo'q) va market operatori
   * uchun ham ishlaydi. Faqat fayl kaliti qaytadi — baytlarni gateway beradi.
   */
  async extraCostProofKey(
    requester: ExtraCostPageRequester,
    approvalId: unknown,
    index: unknown,
  ) {
    const scope = resolveExtraCostScope(requester);
    const id =
      typeof approvalId === 'string' || typeof approvalId === 'number'
        ? String(approvalId).trim()
        : '';
    if (!/^\d+$/.test(id)) {
      this.notFound("So'rov topilmadi");
    }
    const approval = await this.visibleExtraCostQuery(scope)
      .andWhere('a.id = :approvalId', { approvalId: id })
      .getOne();
    if (!approval) {
      this.notFound("So'rov topilmadi");
    }
    const keys = (
      Array.isArray(approval.proof_file_keys) ? approval.proof_file_keys : []
    ).filter(
      (key): key is string => typeof key === 'string' && key.trim() !== '',
    );
    const position =
      typeof index === 'number' ||
      (typeof index === 'string' && /^\d+$/.test(index.trim()))
        ? Number(index)
        : NaN;
    if (
      !Number.isInteger(position) ||
      position < 0 ||
      position >= keys.length
    ) {
      this.notFound('Isbot fayli topilmadi');
    }
    return successRes(
      { key: keys[position], index: position, count: keys.length },
      200,
      'Extra cost proof',
    );
  }

  /** (GykuOz8f) Doiradagi ko'rinadigan so'rovlar (buyurtmasi o'chirilmagan). */
  private visibleExtraCostQuery(scope: ExtraCostScope) {
    const where = extraCostScopeWhere(scope, 'a');
    return this.extraCostApprovalRepo
      .createQueryBuilder('a')
      .innerJoin(Order, 'o', 'o.id = a.order_id AND o.is_deleted = false')
      .where('a.is_deleted = false')
      .andWhere(where.sql, where.params);
  }

  /** (GykuOz8f) Sahifa qatorlari — so'rov maydonlari + buyurtma ma'lumoti. */
  private async extraCostPageItems(
    approvals: OrderExtraCostApproval[],
    raw: Array<Record<string, unknown>>,
  ) {
    const textOf = (value: unknown) =>
      (typeof value === 'string' || typeof value === 'number') &&
      String(value).trim()
        ? String(value).trim()
        : null;
    const orderOf = new Map<
      string,
      {
        status: string | null;
        customerId: string | null;
        extraNumber: string | null;
      }
    >();
    for (const row of raw) {
      orderOf.set(String(row.a_id), {
        status: textOf(row.order_status),
        customerId: textOf(row.order_customer_id),
        extraNumber: textOf(row.order_extra_number),
      });
    }
    const [names, customers, itemsById] = await Promise.all([
      this.loadExtraCostUserNames(
        approvals.flatMap((approval) => [
          approval.requested_by_user_id,
          approval.market_id,
        ]),
      ),
      this.loadExtraCostCustomers(
        [...orderOf.values()]
          .map((order) => order.customerId)
          .filter((id): id is string => Boolean(id)),
      ),
      // (SPEC v2) «Buyurtma» katagi: qaysi tovarlar uchun.
      this.resolveExtraCostItemsFor(approvals).catch(
        () => new Map<string, ExtraCostApprovalItem[]>(),
      ),
    ]);
    return approvals.map((approval) => {
      const order = orderOf.get(String(approval.id));
      const customer = order?.customerId
        ? customers.get(order.customerId)
        : undefined;
      const marketId = textOf(approval.market_id);
      const reason = approval.reject_reason as ExtraCostRejectReason | null;
      return {
        ...this.serializeExtraCostApproval(
          approval,
          names.get(String(approval.requested_by_user_id)) ?? null,
          itemsById.get(String(approval.id)) ?? null,
        ),
        order_status: order?.status ?? null,
        // Mijoz kartasi; shu buyurtma uchun kiritilgan qo'shimcha raqam —
        // kartada telefon bo'lmasa.
        customer:
          order?.customerId || order?.extraNumber
            ? {
                name: customer?.name ?? null,
                phone: customer?.phone ?? order?.extraNumber ?? null,
              }
            : null,
        // Faqat nom — market telefoni kuryer / menejerga chiqmaydi.
        market: marketId
          ? { id: marketId, name: names.get(marketId) ?? null }
          : null,
        proof_count: Array.isArray(approval.proof_file_keys)
          ? approval.proof_file_keys.length
          : 0,
        reject_reason_label:
          (reason && EXTRA_COST_REJECT_REASON_LABELS[reason]) || null,
      };
    });
  }

  /**
   * (1tnpaIqd → hwTkXsGi) Qaror ATOMIK va BIR MARTADA: «tasdiqlandi» (shartli
   * UPDATE, `status = 'pending'` bo'lsa) va biznes amali (sell/cancel/
   * partly_sell) BITTA tranzaksiyada — qayta ijro tranzaksiyasi ichida,
   * buyurtma qulfidan keyin (`applyExtraCostApprovalsOnExecution`). Biri
   * yozilmasa, ikkinchisi ham yozilmaydi: ilgari claim alohida commit
   * bo'lib, jarayon oraliqda to'xtasa so'rov «tasdiqlandi», sotuv esa yo'q
   * qolardi. Ikki parallel bosishdan (yoki approve + reject) faqat BITTASI
   * o'tadi, ikkinchisi 409 «allaqachon yakunlangan».
   *
   * Darvoza: buyurtma «kutilmoqda» emas yoki so'rov ochilgandan keyin holati
   * o'zgargan — so'rov `void`, 409. Qayta ijro xatosi —
   * `settleFailedExtraCostReplay`.
   *
   * `auto` — muddat o'tib avtomatik tasdiq (ega qarori): `decided_by_user_id`
   * NULL, `auto_approved = true`, sabab matni bilan.
   */
  async approveExtraCostApproval(
    requester: { id: string; roles?: string[] } | null,
    approvalId: string,
    dto?: { comment?: string },
    options: { auto?: boolean } = {},
  ) {
    const approval = await this.extraCostApprovalRepo.findOne({
      where: { id: String(approvalId), isDeleted: false },
    });
    if (!approval) {
      this.notFound("Qo'shimcha xarajat so'rovi topilmadi");
    }
    if (!options.auto) {
      this.assertCanDecideExtraCostApproval(requester!, approval);
    }
    // Tezkor rad (o'qilgan holat); haqiqiy himoya — tranzaksiyadagi shartli UPDATE.
    if (approval.status !== 'pending') {
      throw new ExtraCostRequestClosedError();
    }
    // (SPEC v2 §3) Kechiktirilgan so'rov — amal allaqachon bajarilgan, faqat
    // E alohida yoziladi (replay darvozasi va qayta ijro yo'q).
    if (approval.mode === 'deferred') {
      return this.approveDeferredExtraCost(approval, requester, dto, options);
    }
    const actorId = options.auto ? null : String(requester!.id);
    // Darvozaning qulfsiz tezkor yo'li — qayta ijroning RPC'laridan OLDIN.
    // Qulf ostida sotuv tranzaksiyasida yana tekshiriladi.
    const gateReason = await this.extraCostApprovalGateReason(approval);
    if (gateReason) {
      await this.settleFailedExtraCostReplay(
        approval,
        new ExtraCostRequestClosedError(gateReason),
        actorId,
      );
    }
    const decidedAt = new Date();
    const comment = options.auto
      ? (dto?.comment ??
        'Muddat ichida javob berilmadi — avtomatik tasdiqlandi')
      : (dto?.comment ?? null);
    const execution: ExtraCostExecutionOptions = {
      extraCostApproval: {
        id: String(approval.id),
        patch: {
          decided_by_user_id: actorId,
          decided_at: decidedAt,
          decision_comment: comment,
          auto_approved: Boolean(options.auto),
        },
      },
    };

    const actor = {
      id: String(approval.requested_by_user_id),
      roles: approval.requested_by_role ? [approval.requested_by_role] : [],
      branch_id: approval.requester_branch_id,
    };
    const payload = {
      ...(approval.operation_payload ?? {}),
      extraCostApproved: true,
    } as any;
    const requestId = `extra-cost-approval:${approval.id}`;

    let result: unknown;
    try {
      if (approval.action === 'cancel') {
        result = await this.cancelOrder(
          actor,
          String(approval.order_id),
          payload,
          requestId,
          execution,
        );
      } else if (approval.action === 'partly_sell') {
        result = await this.partlySellOrder(
          actor,
          String(approval.order_id),
          payload,
          requestId,
          execution,
        );
      } else {
        result = await this.sellOrder(
          actor,
          String(approval.order_id),
          payload,
          requestId,
          execution,
        );
      }
    } catch (error) {
      await this.settleFailedExtraCostReplay(approval, error, actorId);
    }

    Object.assign(approval, {
      status: 'approved',
      decided_by_user_id: actorId,
      decided_at: decidedAt,
      decision_comment: comment,
      auto_approved: Boolean(options.auto),
    });
    if (options.auto) {
      // (1tnpaIqd #5) avtomatik tasdiq HAR DOIM audit iziga.
      await this.activityLog
        .log({
          entity_type: 'Order',
          entity_id: String(approval.order_id),
          action: 'order.extra_cost_auto_approved',
          metadata: {
            approval_id: String(approval.id),
            amount: Number(approval.amount ?? 0),
            market_id: String(approval.market_id),
          },
        })
        .catch(() => undefined);
    }
    const [serializedApproval] = await this.withExtraCostRequesterNames([
      approval,
    ]);
    return successRes(
      {
        approval: serializedApproval,
        operation: result,
      },
      200,
      options.auto
        ? "Qo'shimcha xarajat avtomatik tasdiqlandi"
        : "Qo'shimcha xarajat tasdiqlandi",
    );
  }

  /**
   * (hwTkXsGi) Tasdiq darvozasining qulfsiz tezkor yo'li: buyurtma bor,
   * «kutilmoqda» va so'rov ochilgandan keyin holati o'zgarmagan. Yopish
   * sababi yoki `null`.
   */
  private async extraCostApprovalGateReason(
    approval: OrderExtraCostApproval,
  ): Promise<string | null> {
    const order = await this.orderRepo.findOne({
      where: { id: String(approval.order_id) },
    });
    if (!order || order.isDeleted) {
      return EXTRA_COST_CLOSE_REASON.orderMissing;
    }
    if (order.status !== Order_status.WAITING) {
      return EXTRA_COST_CLOSE_REASON.notWaiting(String(order.status));
    }
    const changedTo = await this.extraCostStatusChangedSince(
      this.dataSource.manager,
      String(approval.id),
    );
    return changedTo ? EXTRA_COST_CLOSE_REASON.statusChanged(changedTo) : null;
  }

  async rejectExtraCostApproval(
    requester: { id: string; roles?: string[] },
    approvalId: string,
    dto?: { comment?: string; reason?: string },
  ) {
    const approval = await this.extraCostApprovalRepo.findOne({
      where: { id: String(approvalId), isDeleted: false },
    });
    if (!approval) {
      this.notFound("Qo'shimcha xarajat so'rovi topilmadi");
    }
    this.assertCanDecideExtraCostApproval(requester, approval);
    if (approval.status !== 'pending') {
      throw new ExtraCostRequestClosedError();
    }
    const reason = dto?.reason ? String(dto.reason) : null;
    if (
      reason &&
      !(Object.values(ExtraCostRejectReason) as string[]).includes(reason)
    ) {
      this.badRequest("Rad etish sababi noto'g'ri (yopiq ro'yxatdan tanlang)");
    }
    const label = reason
      ? EXTRA_COST_REJECT_REASON_LABELS[reason as ExtraCostRejectReason]
      : null;
    const comment =
      [label, dto?.comment?.trim()].filter(Boolean).join(' — ') || null;
    const decidedAt = new Date();
    // (SPEC v2 §4) Kechiktirilgan so'rov rad etilsa PUL YO'Q, buyurtmaga
    // tegilmaydi — faqat xabar matni tovarlar bilan.
    const products =
      approval.mode === 'deferred'
        ? await this.extraCostProductsText(approval)
        : null;
    // (GykuOz8f) Qaror va so'rov yozgan xodimga «rad etildi» xabari — bitta
    // tranzaksiyada.
    const claimed = await this.dataSource.transaction(async (manager) => {
      const row = await this.claimExtraCostDecision(
        approval.id,
        {
          status: 'rejected',
          decided_by_user_id: String(requester.id),
          decided_at: decidedAt,
          decision_comment: comment,
          auto_approved: false,
          reject_reason: reason,
        },
        manager.getRepository(OrderExtraCostApproval),
      );
      if (row) {
        await this.notifyExtraCostRequesters(manager, [row], 'rejected', {
          rejectLabel: label,
          comment: dto?.comment?.trim() || null,
          products,
        });
      }
      return row;
    });
    if (!claimed) {
      throw new ExtraCostRequestClosedError();
    }
    Object.assign(approval, {
      status: 'rejected',
      decided_by_user_id: String(requester.id),
      decided_at: decidedAt,
      decision_comment: comment,
      reject_reason: reason,
    });
    const [serializedApproval] = await this.withExtraCostRequesterNames([
      approval,
    ]);
    return successRes(
      { approval: serializedApproval },
      200,
      "Qo'shimcha xarajat rad etildi",
    );
  }

  /**
   * `UPDATE … WHERE id AND status = 'pending' AND is_deleted = false
   * RETURNING …` — affected=0 → boshqa qaror allaqachon yozilgan (`null`).
   * `repo` — qaror tranzaksiyasining repozitoriysi (hwTkXsGi). (GykuOz8f)
   * Qaytgan qator — so'rov yozgan xodimga xabar uchun.
   */
  private async claimExtraCostDecision(
    approvalId: string,
    patch: Partial<OrderExtraCostApproval>,
    repo: Repository<OrderExtraCostApproval> = this.extraCostApprovalRepo,
  ): Promise<ExtraCostDecisionApproval | null> {
    const result = await repo
      .createQueryBuilder()
      .update(OrderExtraCostApproval)
      .set(patch as never)
      .where('id = :id AND status = :pending AND is_deleted = false', {
        id: String(approvalId),
        pending: 'pending',
      })
      .returning(EXTRA_COST_NOTICE_COLUMNS)
      .execute();
    if (!((result.affected ?? 0) > 0)) return null;
    const [row] = (
      Array.isArray(result.raw) ? result.raw : []
    ) as ExtraCostDecisionApproval[];
    return row ?? ({ id: String(approvalId) } as ExtraCostDecisionApproval);
  }

  /**
   * (1tnpaIqd → AFZaUUi5) Avtomatik tasdiq skaneri — `ExtraCostAutoApproveScheduler`
   * har daqiqada chaqiradi. `minutes` — EXTRA_COST_AUTO_APPROVE_MINUTES (sukut
   * 1440), `auto_approve_from` dan sanaladi (avval `anchorExtraCostAutoApproval`
   * belgilaydi); `reminderMinutes` qolganda marketga oxirgi eslatma (bir marta,
   * `reminder_sent_at` shartli UPDATE bilan). Eslatma yoqilgan bo'lsa tasdiq
   * faqat eslatmadan kamida `reminderMinutes` keyin: eslatmasiz qolgan muddati
   * o'tgan so'rov (masalan, eski kodga qaytib, keyin qayta yoqilganda) avval
   * eslatma oladi — marketga va'da qilingan vaqt doim beriladi.
   *
   * Tasdiq qo'lda tasdiq bilan bitta yo'l (`approveExtraCostApproval`):
   * darvoza, sotuv bilan bir tranzaksiya, biznes xatosida `void`. So'rov
   * `pending` qolgan (infratuzilma) xatoda keyingi urinish kechiktiriladi —
   * `auto_retry_at` (15 → 30 → … ≤ 360 daqiqa), har daqiqa qayta urinilmaydi
   * va kechiktirilganlar navbat boshini egallamaydi.
   */
  async runExtraCostAutoApproval(params: {
    minutes: number;
    reminderMinutes: number;
    now?: Date;
    limit?: number;
  }): Promise<{
    reminded: number;
    approved: number;
    failed: number;
    deferred: number;
  }> {
    const now = params.now ?? new Date();
    const stats = { reminded: 0, approved: 0, failed: 0, deferred: 0 };
    if (!(params.minutes > 0)) return stats;
    const deadline = new Date(now.getTime() - params.minutes * 60_000);
    await this.anchorExtraCostAutoApproval(now, deadline);
    const reminderAt = new Date(
      now.getTime() -
        Math.max(0, params.minutes - params.reminderMinutes) * 60_000,
    );
    const remind =
      params.reminderMinutes > 0 && params.reminderMinutes < params.minutes;
    if (remind) {
      const due = await this.extraCostApprovalRepo
        .createQueryBuilder('a')
        .where('a.status = :pending AND a.is_deleted = false', {
          pending: 'pending',
        })
        .andWhere('a.reminder_sent_at IS NULL')
        .andWhere('a.auto_approve_from <= :reminderAt', { reminderAt })
        .orderBy('a.auto_approve_from', 'ASC')
        .take(params.limit ?? 100)
        .getMany();
      for (const approval of due) {
        const marked = await this.extraCostApprovalRepo
          .createQueryBuilder()
          .update(OrderExtraCostApproval)
          .set({ reminder_sent_at: now })
          .where(
            'id = :id AND reminder_sent_at IS NULL AND status = :pending',
            {
              id: approval.id,
              pending: 'pending',
            },
          )
          .execute();
        if (!marked.affected) continue;
        stats.reminded += 1;
        // (SPEC v2) Kechiktirilgan so'rov — tovarlar va «buyurtma allaqachon
        // …» bilan; eski (replay) matn o'zgarmagan.
        const reminderProducts =
          approval.mode === 'deferred'
            ? await this.extraCostProductsText(approval)
            : '';
        await enqueueExtraCostNotification(this.outbox, {
          type: 'order.extra_cost_reminder',
          approvalId: String(approval.id),
          orderId: String(approval.order_id),
          marketId: String(approval.market_id),
          link: EXTRA_COST_PENDING_LINK,
          title: `⏰ Qo'shimcha xarajat: buyurtma #${approval.order_id}`,
          body:
            approval.mode === 'deferred'
              ? `${params.reminderMinutes} daqiqada javob bermasangiz ${formatSom(approval.amount)} qo'shimcha xarajat${reminderProducts ? ` (${reminderProducts})` : ''} AVTOMATIK tasdiqlanadi. Buyurtma allaqachon ${approval.action === 'cancel' ? 'bekor qilingan' : 'sotilgan'} — tasdiqlansa faqat xarajat yoziladi.`
              : `${params.reminderMinutes} daqiqada javob bermasangiz ${formatSom(approval.amount)} AVTOMATIK tasdiqlanadi.`,
          ...(approval.mode === 'deferred'
            ? {
                data: {
                  mode: 'deferred',
                  products: reminderProducts || null,
                },
              }
            : {}),
        }).catch((error: unknown) =>
          this.logger.warn(
            `order.extra_cost_reminder navbatga qo'yilmadi: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    }
    const expiredQuery = this.extraCostApprovalRepo
      .createQueryBuilder('a')
      .where('a.status = :pending AND a.is_deleted = false', {
        pending: 'pending',
      })
      .andWhere('a.auto_approve_from <= :deadline', { deadline })
      .andWhere('(a.auto_retry_at IS NULL OR a.auto_retry_at <= :now)', {
        now,
      });
    if (remind) {
      expiredQuery.andWhere('a.reminder_sent_at <= :remindedBefore', {
        remindedBefore: new Date(
          now.getTime() - params.reminderMinutes * 60_000,
        ),
      });
    }
    const expired = await expiredQuery
      .orderBy('a.auto_approve_from', 'ASC')
      .take(params.limit ?? 100)
      .getMany();
    for (const approval of expired) {
      try {
        await this.approveExtraCostApproval(null, approval.id, undefined, {
          auto: true,
        });
        stats.approved += 1;
        const autoProducts =
          approval.mode === 'deferred'
            ? await this.extraCostProductsText(approval)
            : '';
        await enqueueExtraCostNotification(this.outbox, {
          type: 'order.extra_cost_auto_approved',
          approvalId: String(approval.id),
          orderId: String(approval.order_id),
          marketId: String(approval.market_id),
          link: EXTRA_COST_APPROVED_LINK,
          title: `Qo'shimcha xarajat avtomatik tasdiqlandi: #${approval.order_id}`,
          body:
            approval.mode === 'deferred'
              ? `${formatSom(approval.amount)} qo'shimcha xarajat${autoProducts ? ` (${autoProducts})` : ''} — muddat ichida javob berilmadi, xarajat yozildi. E'tiroz bo'lsa admin bilan bog'laning.`
              : `${formatSom(approval.amount)} — muddat ichida javob berilmadi. E'tiroz bo'lsa admin bilan bog'laning.`,
          ...(approval.mode === 'deferred'
            ? { data: { mode: 'deferred', products: autoProducts || null } }
            : {}),
        }).catch(() => undefined);
      } catch (error) {
        // Kechiktirish xato bo'lgan paytdan (uzun tikda `now` eskirgan bo'ladi).
        const retryAt = await this.deferExtraCostAutoApproval(
          approval,
          params.now ? now : new Date(),
        );
        if (retryAt) stats.deferred += 1;
        else stats.failed += 1;
        this.logger.warn(
          `extra cost #${approval.id} avtomatik tasdiqlanmadi: ${error instanceof Error ? error.message : String(error)}` +
            (retryAt
              ? ` — so'rov kutilmoqda, keyingi urinish ${retryAt.toISOString()}`
              : ''),
        );
      }
    }
    return stats;
  }

  /**
   * (AFZaUUi5) Muddat boshini belgilash — skaner so'rovni BIRINCHI ko'rgan
   * paytda (`auto_approve_from IS NULL`), bir marta:
   *  - muddatdan eski (avtomatik tasdiq yoqilgan paytda ochiq turgan, yoki
   *    skaner ishlamagan paytda yaratilgan) — hozir, ya'ni yoqilgan payt;
   *    eslatma qaytadan yuboriladi. Aks holda ular birinchi daqiqada
   *    ogohlantirishsiz birdan tasdiqlanib ketardi;
   *  - qolgani (yangi so'rov) — `createdAt`: muddat so'rov vaqtidan.
   * Migratsiyada emas, skanerda: deploy orqaga qaytarilib, keyin qayta
   * chiqarilsa ham «yoqilgan payt» — yangi kod haqiqatan ishlagan payt.
   */
  private async anchorExtraCostAutoApproval(now: Date, deadline: Date) {
    const stale = await this.extraCostApprovalRepo
      .createQueryBuilder()
      .update(OrderExtraCostApproval)
      .set({ auto_approve_from: now, reminder_sent_at: null })
      .where('status = :pending AND is_deleted = false', { pending: 'pending' })
      .andWhere('auto_approve_from IS NULL')
      .andWhere('"createdAt" <= :deadline', { deadline })
      .execute();
    await this.extraCostApprovalRepo
      .createQueryBuilder()
      .update(OrderExtraCostApproval)
      .set({ auto_approve_from: () => '"createdAt"' })
      .where('status = :pending AND is_deleted = false', { pending: 'pending' })
      .andWhere('auto_approve_from IS NULL')
      .execute();
    if (stale.affected) {
      this.logger.log(
        `qo'shimcha xarajat: ${stale.affected} ta eski ochiq so'rov uchun avtomatik tasdiq muddati hozirdan (${now.toISOString()}) sanaladi`,
      );
    }
  }

  /**
   * (AFZaUUi5) Avtomatik tasdiq urinishi so'rovni yopmagan bo'lsa (hali
   * `pending` — infratuzilma xatosi), keyingi urinish kechiktiriladi:
   * 15, 30, 60, 120, 240, keyin har 360 daqiqada. So'rov yopilgan (`void`,
   * boshqa qaror) — hech narsa yozilmaydi, `null`.
   */
  private async deferExtraCostAutoApproval(
    approval: OrderExtraCostApproval,
    now: Date,
  ): Promise<Date | null> {
    const attempts = Number(approval.auto_attempts ?? 0) + 1;
    const delayMinutes = Math.min(15 * 2 ** (attempts - 1), 360);
    const retryAt = new Date(now.getTime() + delayMinutes * 60_000);
    try {
      const result = await this.extraCostApprovalRepo
        .createQueryBuilder()
        .update(OrderExtraCostApproval)
        .set({ auto_attempts: attempts, auto_retry_at: retryAt })
        .where('id = :id AND status = :pending AND is_deleted = false', {
          id: approval.id,
          pending: 'pending',
        })
        .execute();
      return result.affected ? retryAt : null;
    } catch (error) {
      this.logger.warn(
        `extra cost #${approval.id} keyingi avtomatik urinish yozilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * QO'SHIMCHA XARAJAT SUMMASI CHEGARASI.
   *
   * Ilgari Elchi'da faqat "KIM yozishi mumkin" tekshirilardi
   * (`assertCanAddExtraCost`), "QANCHA" esa UMUMAN tekshirilmasdi — kuryer
   * istagan summani yozib market kassasidan shuncha pul yechib olardi.
   * Yetkazish turi ham hisobga olinmasdi.
   *
   * QOIDA BeePost bilan bir xil (`server/src/api/order/utils/
   * extra-cost-limit.util.ts`) — ikki tizim ajralsa, kuryer eng bo'sh yo'lni
   * topib ishlatadi va chegara amalda eng bo'sh joyi bo'yicha ishlaydi.
   *
   * SOTUV (va qisman sotuv):
   *   1. UYGA yetkazishda xarajat YOZILMAYDI — uy tarifi allaqachon yuqori,
   *      ustiga xarajat yozish ikki marta to'lash bo'lardi.
   *   2. MARKAZGA: xarajat + markaz tarifi UY tarifidan oshmasin, ya'ni
   *      maksimum `tariff_home − tariff_center`. Kuryer markazga olib borib
   *      ustiga xarajat yozsa ham, uyga yetkazishdan qimmatga tushmasin.
   *   3. Tariflar TENG bo'lsa 2-qoida 0 beradi va bunday kuryer umuman
   *      xarajat yoza olmasdi. Bunda maksimum — o'z tarifining 50%i (to'liq
   *      tarif ruxsat etilsa xizmat haqi ikki baravar bo'lib ketardi).
   *
   * BEKOR QILISH — ataylab boshqa qoida: kuryer borib qaytdi, vaqt-yoqilg'i
   * sarfladi, lekin yetkazmadi. Maksimum = o'sha buyurtma kuryer tarifi,
   * uyga/markazga ajratilmaydi.
   */
  private assertExtraCostWithinLimit(params: {
    extraCost: number;
    mode: 'sell' | 'cancel';
    whereDeliver: Where_deliver | null | undefined;
    tariffCenter: number;
    tariffHome: number;
    /**
     * KmWO9gTA — narx dvigateldan hisoblangan sotuvda SOTUV chegarasi
     * manbasi (`computeSellExtraCostLimit` 'engine'). `null`/berilmasa —
     * avvalgi qoida. Bekor qilish qoidasi bunga bog'liq emas.
     */
    engineLimit?: SaleExtraCostEngineLimit | null;
    /**
     * (hwTkXsGi) Dvigatel infratuzilma sababli javob bermadi
     * (`SaleMarketPricing.engineUnavailable`) — chegara standart narxdan
     * olinadi va u qattiqroq. Undan oshsa 503: chegarani aniqlab bo'lmadi
     * (400 bo'lsa market tasdig'ini qayta ijroda so'rov biznes xatosi deb
     * `void` bo'lardi).
     */
    engineUnavailable?: boolean;
    /**
     * (ega 2026-12-24) Menejer uchun istisno yo'q: uyga — yozilmaydi,
     * markazga — chegara bilan (avval «Tasdiq bilan» marketda tekshirilmasdi).
     * `true` — market allaqachon tasdiqlagan eski so'rovning qayta ijrosi:
     * so'rov oldingi qoida bilan yozilgan, qaror o'zgarmaydi.
     */
    managerRequestApproved?: boolean;
  }): void {
    const { extraCost, mode, whereDeliver } = params;
    if (!(extraCost > 0)) return;
    if (params.managerRequestApproved) return;

    const center = Math.max(0, Number(params.tariffCenter) || 0);
    const home = Math.max(0, Number(params.tariffHome) || 0);

    if (mode === 'cancel') {
      const tariff = whereDeliver === Where_deliver.CENTER ? center : home;
      const max = Math.floor(tariff);
      if (extraCost > max) {
        this.badRequest(
          `Qo'shimcha xarajat o'z xizmat haqqingizdan (${max} so'm) ` +
            `oshmasligi kerak`,
        );
      }
      return;
    }

    if (whereDeliver !== Where_deliver.CENTER) {
      this.badRequest(
        "Uyga yetkaziladigan buyurtmalarda qo'shimcha xarajat yozish mumkin " +
          'emas — uy tarifi allaqachon yuqori',
      );
    }

    // `Math.floor` — chegara butun so'm bo'lsin, kasrli chegara xato
    // xabarida tushunarsiz ko'rinadi (`computeSellExtraCostLimit`).
    if (params.engineLimit) {
      const limit = computeSellExtraCostLimit({
        mode: 'engine',
        limitAmount: params.engineLimit.limitAmount,
        centerBase: params.engineLimit.centerBase,
        addressBase: params.engineLimit.addressBase,
      });
      if (extraCost > limit.max) {
        this.badRequest(
          `Qo'shimcha xarajat maksimal ${limit.max} so'm bo'lishi mumkin ` +
            (params.engineLimit.limitAmount != null
              ? '(yetkazish narxi sozlamasidagi chegara)'
              : `(tarif jadvali: markaz ${limit.center}, uy ${limit.home})`),
        );
      }
      return;
    }
    const { max } = computeSellExtraCostLimit({
      mode: 'legacy',
      tariffCenter: center,
      tariffHome: home,
    });
    if (extraCost > max) {
      if (params.engineUnavailable) {
        throw new RpcException({
          statusCode: 503,
          message:
            "Yetkazish narxi dvigateli javob bermadi — qo'shimcha xarajat " +
            "chegarasini aniqlab bo'lmadi, birozdan so'ng qayta urinib ko'ring",
        });
      }
      this.badRequest(
        `Qo'shimcha xarajat maksimal ${max} so'm bo'lishi mumkin ` +
          `(markaz tarifi: ${center}, uy tarifi: ${home})`,
      );
    }
  }

  private async assertCanAddExtraCost(params: {
    actor: { can_add_extra_cost?: boolean | null } | undefined;
    requester: { id: string; roles?: string[]; branch_id?: string | null };
    order: {
      branch_id?: string | null;
      home_branch_id?: string | null;
      holder_branch_id?: string | null;
    };
  }): Promise<void> {
    const { actor, requester, order } = params;
    if (actor?.can_add_extra_cost) {
      return;
    }

    const isCourierRequester = this.hasRole(requester, Roles.COURIER);
    if (!isCourierRequester) {
      this.forbidden(
        "Bu foydalanuvchiga qo'shimcha xarajat yozish ruxsati berilmagan",
      );
    }

    // (hwTkXsGi) Filial ma'lumoti o'qilmasa — 503, «ruxsat yo'q» 403 emas:
    // market tasdig'ini qayta ijroda 403 biznes xatosi (so'rov `void`),
    // 503 esa infratuzilma (so'rov `pending` qoladi, qayta urinish mumkin).
    const branchUnavailable = (): never => {
      throw new RpcException({
        statusCode: 503,
        message:
          "Filial ma'lumotini o'qib bo'lmadi — qo'shimcha xarajat ruxsatini " +
          "tekshirib bo'lmadi, birozdan so'ng qayta urinib ko'ring",
      });
    };
    const assignment = await this.lookup
      .getBranchAssignmentByUserStrict(String(requester.id))
      .catch(branchUnavailable);
    const courierBranchId = String(assignment?.branch_id ?? '').trim();
    if (!courierBranchId) {
      this.forbidden(
        "Bu courier filialga biriktirilmagan, qo'shimcha xarajat yozish mumkin emas",
      );
    }

    const orderBranchIds = new Set(
      [order.branch_id, order.home_branch_id, order.holder_branch_id]
        .map((id) => String(id ?? '').trim())
        .filter(Boolean),
    );
    if (!orderBranchIds.has(courierBranchId)) {
      this.forbidden(
        "Courier bu buyurtmaning filialiga tegishli emas, qo'shimcha xarajat yozish mumkin emas",
      );
    }

    const branchUsers = await this.lookup
      .getBranchUsersStrict(courierBranchId)
      .catch(branchUnavailable);
    const managers = branchUsers.filter(
      (item) =>
        String(item?.role ?? item?.user?.role ?? '')
          .trim()
          .toUpperCase() === 'MANAGER',
    );
    const branchManagerAllows = managers.some((item) =>
      Boolean(item?.user?.can_add_extra_cost),
    );
    if (!branchManagerAllows) {
      // branch-service menejer foydalanuvchisini identity'dan o'qiy olmasa
      // `user: null` qaytaradi — identity javob bermagan bo'lishi ham,
      // menejer o'chirilgan (eski filial yozuvi qolgan) bo'lishi ham mumkin.
      // Ajratish uchun identity'dan to'g'ridan-to'g'ri so'raladi: o'chirilgan
      // — e'tiborsiz; javob yo'q — 503; ruxsati bor — o'tadi.
      for (const item of managers) {
        const userId = String(item?.user_id ?? '').trim();
        if (item?.user || !userId) continue;
        const manager = await this.lookup
          .getUserByIdStrict(userId)
          .catch(branchUnavailable);
        if (manager?.can_add_extra_cost) {
          return;
        }
      }
      this.forbidden(
        "Bu filial manageriga qo'shimcha xarajat ruxsati berilmagan",
      );
    }
  }

  /**
   * Enqueue finance events triggered by an order's status change. Called from
   * the central status-change path (writeOrderChanges) inside its transaction,
   * so every event is durable iff the order change commits.
   *
   * On entering a sold state (SOLD/PAID/PARTLY_PAID):
   *   - operator commission earning (only if the order has an operator)
   *   - SELL_PROFIT ledger entry (market_tariff - courier_tariff), always
   * On rollback to WAITING (or, y2RarzlT, rollback to CANCELLED):
   *   - operator earning removal
   *
   * finance-service dedupes on (source_type, order_id, dedup_key), so
   * re-delivery or a status bounce is safe.
   *
   * ⚠️ ROLLBACKDA FOYDA ENDI QAYTARILADI (audit M4). Ilgari `sell_profit`
   * ataylab qaytarilmasdi ("daftar append-only"), lekin yozuv
   * `(source_type, order_id)` bo'yicha yagona edi — ya'ni ikki xato birga
   * yurardi: (a) buyurtma qaytarilib boshqa sotilmasa, olinmagan foyda
   * daftarda abadiy qolardi; (b) boshqa narxda qayta sotilsa, ESKI foyda
   * qolib, yangisi jimgina o'tkazib yuborilardi. Endi rollback teskari
   * CORRECTION yozuvini qo'yadi, har sotuv urinishi esa o'z `dedup_key`si
   * bilan keladi (`sold_at` — urinish boshiga yangi), shuning uchun qayta
   * sotuvning foydasi to'g'ri yoziladi.
   */
  private async enqueueFinanceOnStatusChange(
    order: Order,
    oldStatus: Order_status,
    manager: EntityManager,
    /** Rollbackdan OLDINGI `sold_at` — qaytariladigan sotuvning tokeni. */
    previousSoldAt?: string | null,
    /**
     * Chaqiruvchi yozgan holat (ombor hook'i uni keyin `returned_to_market`
     * ga o'zgartirgan bo'lishi mumkin). Berilmasa — `order.status`.
     */
    writtenStatus?: Order_status,
  ): Promise<void> {
    const newStatus = writtenStatus ?? order.status;
    const soldStates = [
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
    ];
    const enteredSold =
      soldStates.includes(newStatus) && !soldStates.includes(oldStatus);
    // y2RarzlT: rollback «Bekor qilish» (sold-holat → CANCELLED) ham sotuvdan
    // chiqish — foyda va operator ulushi WAITING dagidek qaytariladi. Bu
    // o'tish faqat rollback yo'lida mavjud (`isValidRollbackStatusTransition`).
    const leftSold =
      (newStatus === Order_status.WAITING ||
        newStatus === Order_status.CANCELLED) &&
      soldStates.includes(oldStatus);

    if (enteredSold) {
      if (order.operator_id) {
        await this.outbox.enqueue(
          'FINANCE',
          'finance.operator.earning.record',
          {
            order_id: String(order.id),
            operator_id: String(order.operator_id),
            market_id: order.market_id ? String(order.market_id) : null,
            total_price: Number(order.total_price ?? 0),
          },
          { manager },
        );
      }

      // Company (HQ) profit on this order = market tariff minus what the courier
      // keeps minus what a PARTNER branch keeps. Shares are snapshotted at sale;
      // fall back to the tariff for the courier when no share was recorded.
      const courierShareSnap = Number(
        order.courier_share ?? order.courier_tariff ?? 0,
      );
      const branchShareSnap = Number(order.branch_share ?? 0);
      const sellProfit = computeSellProfit(
        Number(order.market_tariff ?? 0),
        courierShareSnap,
        branchShareSnap,
      );
      if (sellProfit !== 0) {
        await this.outbox.enqueue(
          'FINANCE',
          'finance.financial_balance.record',
          {
            amount: sellProfit,
            source_type: 'sell_profit',
            order_id: String(order.id),
            related_user_id: order.market_id ? String(order.market_id) : null,
            comment: `Order #${order.id} sell profit`,
            // Urinish tokeni: `sold_at` har sotuvda yangidan yoziladi, ya'ni
            // qayta sotuv yangi yozuv ochadi, takroriy yetkazish esa ayni
            // token bilan kelib bir marta yoziladi.
            dedup_key: this.saleLedgerKey(order.sold_at),
          },
          { manager },
        );
      }
    } else if (leftSold) {
      await this.enqueueSaleExitFinance(order, manager, previousSoldAt);
    }
  }

  /**
   * Sotuvdan chiqish (rollback yoki Q-B kargo «qaytdi»): operator ulushi
   * olib tashlanadi va sotuv foydasi teskari yoziladi. Buyurtmaning yakuniy
   * holatidan qat'i nazar (CANCELLED / WAITING / CLOSED) — chaqiruvchi
   * sotuvdan chiqilganini o'zi biladi.
   */
  private async enqueueSaleExitFinance(
    order: Order,
    manager: EntityManager,
    previousSoldAt?: string | null,
  ): Promise<void> {
    if (order.operator_id) {
      await this.outbox.enqueue(
        'FINANCE',
        'finance.operator.earning.remove',
        { order_id: String(order.id) },
        { manager },
      );
    }

    // Sotuv foydasini teskari qilish. Summalar buyurtmadagi snapshotlardan
    // olinadi (rollback ularni o'chirmaydi), ya'ni tarif keyin o'zgargan
    // bo'lsa ham aynan yozilgani qaytariladi.
    const rolledBackProfit = computeSellProfit(
      Number(order.market_tariff ?? 0),
      Number(order.courier_share ?? order.courier_tariff ?? 0),
      Number(order.branch_share ?? 0),
    );
    if (rolledBackProfit !== 0) {
      await this.outbox.enqueue(
        'FINANCE',
        'finance.financial_balance.record',
        {
          amount: -rolledBackProfit,
          source_type: 'correction',
          order_id: String(order.id),
          related_user_id: order.market_id ? String(order.market_id) : null,
          comment: `Order #${order.id} sell profit rollback`,
          dedup_key: `rollback:${this.saleLedgerKey(previousSoldAt)}`,
        },
        { manager },
      );
    }
  }

  /**
   * Sotuv urinishining daftar tokeni. `sold_at` har sotuvda yangidan yoziladi
   * (wall-clock), shuning uchun u urinishlarni ajratish uchun yetarli. Qiymat
   * bo'lmasa (juda eski buyurtmalar) bo'sh token qaytadi — u holda eski,
   * "buyurtma boshiga bitta yozuv" qoidasi ishlaydi.
   */
  private saleLedgerKey(soldAt?: string | null): string {
    const value = String(soldAt ?? '').trim();
    return value ? `sale:${value}` : '';
  }

  private hasRole(requester: { roles?: string[] } | undefined, role: Roles) {
    return (requester?.roles ?? []).some(
      (item) => String(item).toLowerCase() === String(role).toLowerCase(),
    );
  }

  /**
   * Normalize a courier id, treating the '0' sentinel (and blanks) as "no
   * courier". Unassigned posts are created with courier_id='0' (see
   * logistics-service), and '0' is truthy in JS — without this, an unassigned
   * order would resolve its actor courier to the non-existent user '0', so the
   * courier-side cashbox movement was silently skipped and the SELL_PROFIT
   * ledger over/under-counted. Normalizing lets the manager fallback take over.
   */
  private normalizeCourierId(value?: string | null): string {
    const normalized = String(value ?? '').trim();
    return normalized === '0' ? '' : normalized;
  }

  /** SUPERADMIN yoki ADMIN (tizim darajasidagi xodim). */
  private isSystemPrivilegedRequester(
    requester: { roles?: string[] } | null | undefined,
  ): boolean {
    return (
      this.hasRole(requester ?? undefined, Roles.SUPERADMIN) ||
      this.hasRole(requester ?? undefined, Roles.ADMIN)
    );
  }

  /**
   * Posilka KURYER QO'LIDAMI (custody). `'0'` — tayinlanmagan pochta
   * sentineli, kuryer emas.
   */
  /**
   * Ega 2026-12-16 (e2e H06) — POCHTA TALABI KURYER AMALI UCHUN.
   *
   * «Kelmagan» tasdig'i (logistics `approveReturnRequests`, filial doirasi)
   * buyurtmani kuryer pochtasidan ajratadi: WAITING, holder BRANCH,
   * `post_id` yo'q — eski kuryer nomidan kutilayotgan sotuv/bekor tasdig'i
   * keyin ishlab ketmasin deb. Posilka filialda turibdi; menejer esa
   * filialda turgan buyurtmani o'z pul modeli bilan sotadi/bekor qiladi va
   * unga pochta kerak emas (pochta faqat kuryerni aniqlash uchun o'qiladi).
   * Ilgari bu yerda 400 «hech qaysi pochtada emas» chiqib, buyurtma faqat
   * qayta /dispatch bilan chiqardi. Kuryer, superadmin va kuryer qo'lidagi
   * buyurtma uchun talab o'zgarmaydi.
   */
  private assertOrderPostForSaleOrCancel(
    order: {
      post_id?: string | null;
      holder_type?: OrderHolderType | string | null;
      holder_courier_id?: string | null;
      courier_id?: string | null;
    },
    requester: { roles?: string[] },
  ): void {
    if (String(order.post_id ?? '').trim()) return;
    const isManagerRequester =
      this.hasRole(requester, Roles.MANAGER) &&
      !this.hasRole(requester, Roles.COURIER);
    const branchHeld =
      String(order.holder_type ?? '').toUpperCase() ===
        String(OrderHolderType.BRANCH) && !this.isHeldByCourier(order);
    if (isManagerRequester && branchHeld) return;
    this.badRequest('Buyurtma hech qaysi pochtada emas');
  }

  private isHeldByCourier(order: {
    holder_type?: OrderHolderType | string | null;
    holder_courier_id?: string | null;
    courier_id?: string | null;
  }): boolean {
    return (
      String(order.holder_type ?? '').toUpperCase() ===
        String(OrderHolderType.COURIER) ||
      Boolean(this.normalizeCourierId(order.holder_courier_id)) ||
      Boolean(this.normalizeCourierId(order.courier_id))
    );
  }

  /**
   * ⚠️ KURYERDAGI BUYURTMANI MENEJER SOTMAYDI (audit LC-04).
   *
   * Menejer sotuvining pul modeli "kuryer yo'q, naqd filialning o'zida":
   * moliyaviy aktyor menejer, kuryer oyog'i yozilmaydi, butun naqd FILIAL
   * kassasiga kirim bo'ladi va settlement qatori darhol COURIER_SETTLED.
   * Posilka (va mijoz naqdi) kuryer qo'lida bo'lsa bu noto'g'ri: daftar
   * kuryerda yo'q qarzni, filial kassasida esa menejerda yo'q naqdni
   * ko'rsatardi, kuryer o'z ulushini yo'qotardi, filial → HQ topshirishi
   * esa menejerda yo'q pulni kutardi. Bunday buyurtmani kuryerning o'zi
   * sotadi (kuryer yo'li — kuryer kassasi va qarzi bilan).
   */
  private assertManagerSaleNotCourierHeld(
    isManagerRequester: boolean,
    order: {
      holder_type?: OrderHolderType | string | null;
      holder_courier_id?: string | null;
      courier_id?: string | null;
    },
  ): void {
    if (isManagerRequester && this.isHeldByCourier(order)) {
      this.badRequest(
        "Bu buyurtma kuryer qo'lida — uni kuryerning o'zi sotadi. " +
          'Menejer faqat filialda turgan buyurtmani sota oladi',
      );
    }
  }

  /**
   * MENEJER SOTISH/BEKOR RUXSATI (fix #4): menejer faqat o'z user qatorida
   * `can_sell_cancel === true` bo'lsagina sota/bekor qila/qisman sota oladi.
   * Aks holda — xizmat qatlamida 403 (frontend tugmalarni alohida yashiradi).
   * Faqat MENEJER so'rovchi uchun ishlaydi; kuryerlar bu darvozadan ta'sirlanmaydi.
   */
  private assertManagerCanSellCancel(
    isManagerRequester: boolean,
    financialActor: { can_sell_cancel?: boolean | null } | null | undefined,
  ): void {
    if (isManagerRequester && !financialActor?.can_sell_cancel) {
      this.forbidden(
        'Sizda sotish/bekor ruxsati yo‘q — superadminga murojaat qiling',
      );
    }
  }

  /**
   * FILIAL XODIMI DOIRASI (fix3 C6/C13; CODE-03, CODE-09): buyurtma so'rovchi
   * filialiga tegishlimi. Doira gateway bilan AYNI — `branch_id`,
   * `holder_branch_id` yoki `home_branch_id` xodim filialiga teng (HQ
   * registratori uchun bu HQ'da yaratilgan barcha market buyurtmalari).
   *
   * ⚠️ FAIL-CLOSED: filial aniqlanmasa (biriktirilmagan yoki branch-service
   * javob bermadi) — 403. Aks holda "filiali yo'q" xodim cheklovsiz bo'lib
   * qolardi.
   */
  private async assertOrderInRequesterBranchScope(
    requester: { id?: string | null } | null | undefined,
    order: {
      branch_id?: string | null;
      holder_branch_id?: string | null;
      home_branch_id?: string | null;
    },
    deniedMessage: string,
  ): Promise<void> {
    const requesterId = String(requester?.id ?? '').trim();
    const assignment = requesterId
      ? await this.lookup.getBranchAssignmentByUser(requesterId)
      : null;
    const branchId = String(assignment?.branch_id ?? '').trim();
    if (!branchId) {
      this.forbidden(
        "Filialingiz aniqlanmadi — amal bajarilmadi. Filialga biriktirilganingizni tekshiring yoki qayta urinib ko'ring",
      );
    }
    const orderBranchIds = [
      order.branch_id,
      order.holder_branch_id,
      order.home_branch_id,
    ]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean);
    if (!orderBranchIds.includes(branchId)) {
      this.forbidden(deniedMessage);
    }
  }

  /**
   * YARATISH SO'ROVINI SO'ROVCHIGA QARAB TOZALASH (fix3 C6; RBAC-05, LC-07,
   * LC-14) — gateway qoidasining xizmat qatlamidagi nusxasi.
   *
   *  - so'rovchi yo'q → ichki ishonchli chaqiruv (tashqi import,
   *    `createExternalOrder` — u o'zi tozalaydi): o'zgarishsiz;
   *  - SUPERADMIN/ADMIN → o'zgarishsiz;
   *  - qolganlar → hayot sikli/saqlash maydonlari olib tashlanadi (buyurtma
   *    DOIM NEW: market, bot va filial xodimi buyurtmasi HQ/filial qabulidan
   *    o'tadi);
   *  - market va market operatori (bot) → `branch_id` va `source` ham;
   *  - boshqa (filial xodimi) → `source` faqat `'branch'` bo'lishi mumkin.
   */
  private sanitizeCreateDtoForRequester<T extends object>(
    dto: T,
    requester?: { id?: string; roles?: string[] } | null,
  ): T {
    if (!requester || this.isSystemPrivilegedRequester(requester)) {
      return dto;
    }
    const isMarketScoped =
      this.hasRole(requester, Roles.MARKET) ||
      this.hasRole(requester, Roles.MARKET_OPERATOR);
    const sanitized = omitFields(dto, [
      ...CREATE_LIFECYCLE_FIELDS,
      ...(isMarketScoped ? CREATE_PLACEMENT_FIELDS : []),
    ]) as T & { source?: unknown };
    if (
      sanitized.source !== undefined &&
      sanitized.source !== null &&
      String(sanitized.source).toLowerCase() !== String(Order_source.BRANCH)
    ) {
      delete sanitized.source;
    }
    return sanitized;
  }

  /**
   * Kuryer tekshiruvi uchun buyurtma pochtasi (hwTkXsGi). Xato yutiladi —
   * pochtasiz ham buyurtmadagi biriktiruv bo'yicha tekshirish mumkin; lekin
   * timeout / 5xx `postLookupFailed` bo'ladi (kuryer faqat pochta orqali
   * bog'langan bo'lsa — 503). Aniq 4xx (masalan «Pochta topilmadi») —
   * biznes javobi, infra emas.
   */
  private async readOrderPost(postId: string | null | undefined): Promise<{
    post: { id: string; courier_id?: string | null } | undefined;
    postLookupFailed: boolean;
  }> {
    // Pochtasiz buyurtma (menejer sotuvi, e2e H06) — so'rov yuborilmaydi.
    if (!String(postId ?? '').trim()) {
      return { post: undefined, postLookupFailed: false };
    }
    try {
      const response = await rmqSend<{
        data?: { id: string; courier_id?: string | null };
      }>(
        this.logisticsClient,
        { cmd: 'logistics.post.find_by_id' },
        { id: String(postId) },
      );
      return { post: response?.data, postLookupFailed: false };
    } catch (error) {
      const status = rpcErrorStatusOf(error);
      return {
        post: undefined,
        postLookupFailed: status === null || status >= 500,
      };
    }
  }

  private resolveActorCourierId(
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    order: {
      branch_id?: string | null;
      holder_branch_id?: string | null;
      courier_id?: string | null;
      holder_courier_id?: string | null;
    },
    post: { courier_id?: string | null } | null | undefined,
    /**
     * (hwTkXsGi) `logistics.post.find_by_id` javob bermadi — kuryer faqat
     * pochta orqali biriktirilgan bo'lsa «biriktirilmagan» 400 noto'g'ri:
     * market tasdig'ini qayta ijroda bu so'rovni `void` qilardi. 503 —
     * infratuzilma, so'rov `pending` qoladi.
     */
    postLookupFailed = false,
  ): string {
    const isSuperAdmin = this.hasRole(requester, Roles.SUPERADMIN);
    const isCourier = this.hasRole(requester, Roles.COURIER);
    const isManager = this.hasRole(requester, Roles.MANAGER);
    const postCourierId = this.normalizeCourierId(post?.courier_id);
    const holderCourierId = this.normalizeCourierId(order?.holder_courier_id);
    const orderCourierId = this.normalizeCourierId(order?.courier_id);
    const resolvedCourierId =
      postCourierId || holderCourierId || orderCourierId;

    if (isCourier) {
      const requesterId = String(requester.id ?? '').trim();
      const isAssignedToRequester =
        requesterId &&
        (postCourierId === requesterId ||
          holderCourierId === requesterId ||
          orderCourierId === requesterId);

      if (!isAssignedToRequester) {
        if (postLookupFailed) {
          throw new RpcException({
            statusCode: 503,
            message:
              "Pochta ma'lumotini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
          });
        }
        this.badRequest('Buyurtma bu kuryerga biriktirilmagan');
      }
      return requesterId;
    }

    if (isManager) {
      const requesterBranchId = String(requester?.branch_id ?? '').trim();
      const orderHolderBranchId = String(order?.holder_branch_id ?? '').trim();
      const orderBranchId = String(order?.branch_id ?? '').trim();
      if (
        !requesterBranchId ||
        (requesterBranchId !== orderHolderBranchId &&
          requesterBranchId !== orderBranchId)
      ) {
        this.badRequest('Buyurtma bu menejer filialiga biriktirilmagan');
      }
      return resolvedCourierId || String(requester.id);
    }

    if (isSuperAdmin) {
      if (!resolvedCourierId) {
        this.badRequest('Buyurtmaga kuryer biriktirilmagan');
      }
      return resolvedCourierId;
    }

    this.badRequest("Bu amal uchun ruxsat yo'q");
  }

  /**
   * LC-04 (2026-11-21): menejer sotuvida buyurtma kuryer qo'lida bo'lsa —
   * qaysi kuryer nomidan sotiladi. Custody egasi birinchi (`holder_courier_id`),
   * keyin biriktirilgan kuryer, keyin pochta kuryeri. Buyurtma kuryerda
   * bo'lmasa yoki kuryer aniqlanmasa — '' (menejer pul modeli / LC-04 xatosi).
   */
  private resolveManagerOnBehalfCourierId(
    order: {
      holder_type?: OrderHolderType | string | null;
      holder_courier_id?: string | null;
      courier_id?: string | null;
    },
    post: { courier_id?: string | null } | null | undefined,
  ): string {
    if (!this.isHeldByCourier(order)) return '';
    return (
      this.normalizeCourierId(order.holder_courier_id) ||
      this.normalizeCourierId(order.courier_id) ||
      this.normalizeCourierId(post?.courier_id)
    );
  }

  /**
   * RPC xatosidan foydalanuvchiga ko'rsatiladigan qisqa sabab. Mikroservis
   * xatosi `RpcException`, xom `{ statusCode, message }` obyekt yoki oddiy
   * `Error` bo'lib kelishi mumkin.
   */
  private describeRpcError(error: unknown): string {
    const payload: unknown =
      error instanceof RpcException ? error.getError() : error;
    if (typeof payload === 'string' && payload.trim()) {
      return payload.trim();
    }
    if (payload && typeof payload === 'object') {
      const message = (payload as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) {
        return message.trim();
      }
      if (Array.isArray(message) && message.length) {
        return message
          .filter((item): item is string => typeof item === 'string')
          .join(', ');
      }
    }
    return 'logistika xizmati javob bermadi';
  }

  async rollbackOrderToWaiting(
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    id: string,
    dto?: {
      target_status?: 'waiting' | 'cancelled' | 'cancelled_sent';
      reason?: string;
      reason_comment?: string;
      /**
       * Ega 2026-12-26 (EL-110850): «Bekor qilindi»ga qaytarishda posilka
       * hozir qayerda — `current` (sukut) | `hq` (faqat superadmin).
       */
      parcel_place?: string | null;
    },
    requestId?: string,
  ) {
    const rollbackTarget = String(dto?.target_status ?? 'waiting')
      .trim()
      .toLowerCase() as 'waiting' | 'cancelled' | 'cancelled_sent';
    // (ega 2026-12-18) Qaytarish sababi: sayt/bot yo'lida gateway majburiy
    // qiladi; bu yerda — berilgan bo'lsa tekshiriladi (kargo yo'lida yo'q).
    let rollbackReason: ResolvedOrderRollbackReason | null = null;
    if (dto?.reason !== undefined && dto?.reason !== null) {
      const resolved = resolveOrderRollbackReason(dto);
      if (!resolved.ok) {
        throw new RpcException({ statusCode: 400, message: resolved.message });
      }
      rollbackReason = resolved.reason;
    }

    /**
     * A-F9 — bir nechta rolli JWT: rol ustuvorligi eligibility bilan AYNAN
     * (superadmin > kuryer > menejer). Quyidagi hamma tekshiruv shu bitta
     * rol bilan (`effectiveRequester`).
     */
    const effectiveRole = effectiveRollbackRole({
      roles: (requester.roles ?? []).map(String),
    });
    const effectiveRequester = {
      ...requester,
      roles: effectiveRole ? [effectiveRole] : [],
    };
    const isManagerRequester = effectiveRole === 'manager';
    const order = await this.findById(id);
    const originalStatus = order.status;
    // Jurnal uchun (to'liq iz): qaytarish paytidagi narx va market ulushi.
    const saleTotalBeforeRollback = Number(order.total_price ?? 0) || 0;
    const saleToBePaidBeforeRollback = Number(order.to_be_paid ?? 0) || 0;
    const isSuperAdmin = effectiveRole === 'superadmin';
    const isCourier = effectiveRole === 'courier';

    /**
     * (2026-11-19, D1–D4) RUXSAT — BITTA MANBA: `evaluateRollbackEligibility`.
     * Ro'yxat / tafsilotdagi `rollback.allowed` ham aynan shu funksiyadan
     * (`evaluateRollbackForOrders`), shuning uchun tugma va endpoint hech
     * qachon ajralmaydi. Kontekst `strict` — tashqi xizmat javob bermasa 503.
     *
     * Avvalgi tarqoq tekshiruvlar (rol / holat ro'yxatlari — RBAC-20,
     * kuryer bekor posilkasi — LC-05, sotuv qaydi — RBAC-05, PARTLY_PAID —
     * Audit P1, menejer filiali, HQ'ga yetgan qator, PR-C filial to'lagan
     * qator, kuryer topshirgan pul — M6) shu funksiyaga ko'chirilgan.
     */
    // RX-1 — qaror o'qigan sotuv qatori (surat) shu yerga olinadi; keyin
    // qayta O'QILMAYDI: tranzaksiyadagi qulf aynan shu surat bilan
    // solishtiriladi (oradagi har qanday to'lov — STATE_CHANGED).
    const decidedSales = new Map<string, OrderSettlement | null>();
    const decidedDeferred = new Map<
      string,
      { approvals: OrderExtraCostApproval[]; extraRows: OrderSettlement[] }
    >();
    const rollbackContexts = await this.loadRollbackContexts(
      [order],
      requester,
      { saleRows: decidedSales, deferredRows: decidedDeferred },
    );
    const rollbackDecision: RollbackEligibility = evaluateRollbackEligibility(
      rollbackContexts.get(String(order.id)) as RollbackEligibilityContext,
    );
    if (!rollbackDecision.allowed) {
      throw new RpcException({
        statusCode: rollbackDecision.httpStatus ?? 400,
        message: rollbackDecision.message,
        code: rollbackDecision.code,
      });
    }
    // A-F7 — maqsad tekshiruvi ruxsatdan KEYIN (ro'yxat maydoni maqsadsiz).
    if (!['waiting', 'cancelled', 'cancelled_sent'].includes(rollbackTarget)) {
      throw new RpcException({
        statusCode: 400,
        code: ORDER_ROLLBACK_ERROR_CODES.INVALID_TARGET,
        message: `Noto'g'ri rollback maqsadi: ${String(dto?.target_status ?? '')}`,
      });
    }
    if (rollbackTarget === 'cancelled_sent' && !isCourier) {
      throw new RpcException({
        statusCode: 400,
        code: ORDER_ROLLBACK_ERROR_CODES.INVALID_TARGET,
        message: 'cancelled_sent rollback faqat courier uchun ruxsat etilgan',
      });
    }
    /**
     * Ega 2026-12-26 (EL-110850): «Bekor qilindi»ga qaytarishda posilka joyi.
     * Ilgari rollback egalikni (holder) o'zgartirmasdi — posilka aslida Bosh
     * ofisda bo'lsa ham buyurtma sotgan filialda qolar, HQ «Marketga
     * topshirish» ro'yxatiga tushmasdi (registrator «Tezkor qabul»
     * qilguncha). `hq` — holat yozilgan tranzaksiyada egalik HQ'ga o'tadi.
     * Pulga tegmaydi: kassa / daftar oyoqlari `current` bilan AYNI.
     */
    const parcelPlaceResult = resolveOrderRollbackParcelPlace(
      dto?.parcel_place,
    );
    if (!parcelPlaceResult.ok) {
      throw new RpcException({
        statusCode: 400,
        code: ORDER_ROLLBACK_ERROR_CODES.INVALID_TARGET,
        message: parcelPlaceResult.message,
      });
    }
    const parcelToHq = parcelPlaceResult.place === 'hq';
    if (parcelToHq && rollbackTarget !== 'cancelled') {
      throw new RpcException({
        statusCode: 400,
        code: ORDER_ROLLBACK_ERROR_CODES.INVALID_TARGET,
        message: ORDER_ROLLBACK_PARCEL_PLACE_MESSAGES.cancelledOnly,
      });
    }
    if (parcelToHq && !isSuperAdmin) {
      throw new RpcException({
        statusCode: 400,
        code: ORDER_ROLLBACK_ERROR_CODES.SUPERADMIN_ONLY,
        message: ORDER_ROLLBACK_PARCEL_PLACE_MESSAGES.superadminOnly,
      });
    }
    // HQ id — tranzaksiyadan OLDIN, qat'iy: noma'lum bo'lsa hech narsa
    // yozilmaydi (aks holda egalik «HQ» emas, bo'sh filialga ketardi).
    const parcelHqBranchId = parcelToHq
      ? await Promise.resolve(this.lookup.getHqBranchId()).catch(() => null)
      : null;
    if (parcelToHq && !parcelHqBranchId) {
      throw new RpcException({
        statusCode: 503,
        message:
          "Bosh ofis filiali aniqlanmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }

    // Merge note (dev↔shodiyor): post is optional (a manager can roll back an
    // order that isn't on a courier post yet), but a courier may only roll back
    // a post assigned to them. Both actor checks are kept.
    const rollbackPostRes = order.post_id
      ? await rmqSend<{ data?: { id: string; courier_id?: string | null } }>(
          this.logisticsClient,
          { cmd: 'logistics.post.find_by_id' },
          { id: String(order.post_id) },
        ).catch(() => ({ data: undefined }))
      : { data: undefined };
    const post = rollbackPostRes?.data;

    // (SPEC v2) Faqat SOTUV qatori (`kind = 'sale'`) — RX-1: qaror surati
    // (ikkinchi o'qish yo'q; post lookup oynasidagi to'lov suratni
    // o'zgartirmaydi, tranzaksiyadagi qulf farqni ko'radi).
    if (!decidedSales.has(String(order.id))) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (hisob-kitob qatori o'qilmadi) — qayta urinib ko'ring",
      );
    }
    const existingSettlement = decidedSales.get(String(order.id)) ?? null;
    /**
     * Daftar yo'li (`rollbackDecision.path`):
     *  • `courier_remitted` — M6 / D1 (superadmin yoki menejer): kuryer
     *    topshirgan summa uning `courier_to_branch` qoldig'iga kredit
     *    (`creditRemittedCourierCarry`);
     *  • `settled` — D2 (faqat superadmin): HQ'ga o'tgan / market to'langan /
     *    filial marketga to'lagan qator — kuryerga kredit, filialga kredit
     *    (`branch_to_hq`), marketga debet (`hq_to_market`, manfiy qoldiq)
     *    (`creditSettledRollbackLedger`). Naqd ko'chmaydi.
     * Qolgan shartlar (manfiy / filialsiz / HQ qatori, kuryer boshqa
     * filialda, snapshot mos emas) eligibility'da tekshirilgan; kredit
     * tayyorlash pastda yana bir bor (qulfdan oldin) tekshiradi.
     */
    // WX-7 — `existingSettlement` aynan qaror surati (RX-1): avvalgi
    // «status qarordagidan farq qiladimi» tekshiruvi tavtologiya edi, olib
    // tashlandi. Oradagi o'zgarish tranzaksiyadagi qulfda ushlanadi.
    const rollbackPath = rollbackDecision.path;
    const remittedSale =
      rollbackPath === 'courier_remitted' ? existingSettlement : null;
    const settledSale = rollbackPath === 'settled' ? existingSettlement : null;
    const deferredRollback = await this.loadDeferredExtraCostRollbackState(
      order,
      decidedDeferred.get(String(order.id)) ?? null,
    );
    let remittedCourierCredit: RemittedCourierCredit | null = null;
    const creditSale =
      remittedSale ??
      (settledSale &&
      this.normalizeCourierId(settledSale.courier_id) &&
      (Number(settledSale.courier_amount ?? 0) || 0) !== 0
        ? settledSale
        : null);
    if (creditSale) {
      remittedCourierCredit = await this.prepareRemittedCourierCredit(
        creditSale,
        isSuperAdmin,
        // HQ sotuvi (`branch_id` NULL) — faqat D2 settled yo'lida (2026-11-27).
        { allowHq: creditSale === settledSale },
      );
    }
    /**
     * (ega 2026-12-23) Ishlatilgan E zanjiri — qoldiqqa teskari yozuv
     * (`planDeferredExtraCostRows`). Kuryer qarzi sotuv krediti bilan bir
     * kuryer / filialda bo'lsa, kreditga qo'shiladi (sotuv + zanjir —
     * `remittedCarryCredit`, avvalgi «birga topshirilgan» yo'l bilan AYNI);
     * qolganlari alohida yoziladi (`applyDeferredChainDebits`).
     */
    const chainDebits: DeferredChainLedger = {
      courierDebits: [],
      branchDebits: deferredRollback.plan.branchDebits,
    };
    for (const debit of deferredRollback.plan.courierDebits) {
      if (
        remittedCourierCredit &&
        debit.courierId === remittedCourierCredit.courierId &&
        debit.branchId === remittedCourierCredit.branchId
      ) {
        remittedCourierCredit.deferredChainAmount =
          (toTiyin(remittedCourierCredit.deferredChainAmount ?? 0) +
            toTiyin(debit.amount)) /
          100;
      } else {
        chainDebits.courierDebits.push(debit);
      }
    }
    if (deferredRollback.plan.courierDebits.length) {
      await this.prepareDeferredChainDebits(
        deferredRollback.plan.courierDebits,
        isSuperAdmin,
      );
    }
    const settledLedger = settledSale
      ? this.planSettledRollbackLedger(settledSale)
      : null;

    // Superadmin + sotuv qatori bor: teskari oyoqlar qatordan olinadi
    // (`resolveRollbackReversalActor`) — kuryersiz (menejer / filial sotgan)
    // buyurtma ham ochiq (D2). Qatorsiz eski buyurtmada avvalgidek kuryer.
    // A-F6 — pul oyog'i yo'q bekor buyurtma (sotuv emas, xarajat yo'q) ham.
    const noMoneyLeg =
      ![
        Order_status.SOLD,
        Order_status.PAID,
        Order_status.PARTLY_PAID,
      ].includes(originalStatus) && !(this.orderExtraCosts(order).total > 0);
    const saCourierless =
      isSuperAdmin &&
      (Boolean(existingSettlement) || noMoneyLeg) &&
      !this.normalizeCourierId(post?.courier_id) &&
      !this.normalizeCourierId(order.holder_courier_id) &&
      !this.normalizeCourierId(order.courier_id);
    const courierId = saCourierless
      ? String(requester.id)
      : this.resolveActorCourierId(effectiveRequester, order, post);
    if (!courierId) {
      this.notFound('Kuryer topilmadi');
    }

    /**
     * ⚠️ TESKARI OYOQLAR SOTUV YOZGANIDAN OLINADI, SO'ROVCHIDAN EMAS
     * (audit M1/LC-01 — prod'da 289-kuryerda 140 000 soxta qarz qoldirgan).
     *
     * Ilgari menejer bosgan rollback moliyaviy aktyor sifatida MENEJERNI
     * olardi: kuryer kassasi umuman qaralmasdi, qo'shimcha xarajat esa filial
     * id si bilan qidirilardi. Kuryer sotgan buyurtmani menejer qaytarsa market
     * oyog'i va settlement qatori qaytarilardi, kuryer kassasidagi kirim esa
     * qolib ketardi. Endi kuryer oyog'i va xarajat egasi `order_settlement`
     * qatoridan olinadi — kuryerning o'z rollbacki (to'g'ri ishlaydigan yo'l)
     * bilan AYNAN bir xil oyoqlar, kim bosganidan qat'i nazar.
     */
    const reversalActor = resolveRollbackReversalActor({
      settlement: existingSettlement,
      legacy: {
        // A-F6 — kuryersiz, pul oyog'i yo'q bekor buyurtma (superadmin):
        // kuryer oyog'i ham, xarajat egasi ham yo'q.
        isManagerRequester: isManagerRequester || saCourierless,
        courierId,
        requesterBranchId: saCourierless ? null : (requester.branch_id ?? null),
      },
    });
    const saleCourierId = reversalActor.saleCourierId;

    // RX-3 — qat'iy: identity javob bermasa 503 (ro'yxat maydoni «ruxsat»
    // degan, endpoint esa kodsiz 404 «Market topilmadi» bergan bo'lardi).
    const [market, financialActor] = await Promise.all([
      this.lookup
        .getMarketsByIds([String(order.market_id)], { strict: true })
        .then((rows) => rows[0]),
      // hEjjuJaT: super-kuryer — buyurtma viloyati tarifi (snapshot bo'lmasa).
      saleCourierId
        ? this.lookup
            .getCouriersByIds([saleCourierId], {
              region_id: order.region_id,
              strict: true,
            })
            .then((rows) => rows[0])
        : isManagerRequester || saCourierless
          ? this.lookup.getUserByIdStrict(String(requester.id))
          : this.lookup
              .getCouriersByIds([courierId], {
                region_id: order.region_id,
                strict: true,
              })
              .then((rows) => rows[0]),
    ]).catch(() => {
      throw new RpcException({
        statusCode: 503,
        message:
          "Market yoki kuryer ma'lumotini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    });
    if (!market) {
      this.notFound('Market topilmadi');
    }
    if (!financialActor) {
      this.notFound(
        !saleCourierId && isManagerRequester
          ? 'Menejer topilmadi'
          : 'Kuryer topilmadi',
      );
    }

    const [marketCashbox, courierCashbox] = await Promise.all([
      this.rollbackCashbox(String(order.market_id), Cashbox_type.FOR_MARKET),
      saleCourierId
        ? this.rollbackCashbox(saleCourierId, Cashbox_type.FOR_COURIER)
        : Promise.resolve(null),
    ]);
    if (!marketCashbox) {
      this.notFound('Market kassasi topilmadi');
    }
    if (saleCourierId && !courierCashbox) {
      this.notFound('Kuryer kassasi topilmadi');
    }

    // Prefer the tariffs snapshotted on the order at sale time so the reversal
    // mirrors the original sale exactly, even if the market/courier tariff has
    // since changed. Fall back to live tariffs for orders sold before snapshots
    // were recorded.
    // KmWO9gTA: rollback DVIGATELNI ATAYLAB CHAQIRMAYDI. Dvigatel narxi bilan
    // sotilgan har buyurtmada snapshot BOR (sotuv uni o'sha tranzaksiyada
    // yozadi) — teskari oyoq aynan shu summadan. Snapshotsiz buyurtma esa
    // snapshotdan OLDIN profil tarifi bilan sotilgan — teskarisi ham profil
    // tarifidan. Rollback narxni qayta hisoblasa kassada qoldiq qolardi
    // (BeePost B5: 49 001 so'm).
    const marketTariff = resolveOrderTariff({
      snapshot: order.market_tariff,
      isCenter: order.where_deliver === Where_deliver.CENTER,
      centerTariff: market.tariff_center,
      homeTariff: market.tariff_home,
    });
    const courierTariff = resolveOrderTariff({
      snapshot: order.courier_tariff,
      isCenter: order.where_deliver === Where_deliver.CENTER,
      centerTariff: financialActor?.tariff_center,
      homeTariff: financialActor?.tariff_home,
    });
    // (ega 2026-12-18) Kassa tarixidagi qaytarish qatori — buyurtma raqami va
    // sabab bilan. `[ROLLBACK]` boshi o'zgarmaydi (finance bog'lash va FE
    // belgisi shundan).
    const rollbackComment = rollbackHistoryComment({
      orderId: order.id,
      reasonText: rollbackReason?.text ?? null,
      orderComment: order.comment ?? null,
    });
    const totalPrice = Number(order.total_price ?? 0);

    /**
     * ⚠️ QO'SHIMCHA XARAJAT DETERMINISTIK QAYTARILADI (audit M5).
     *
     * Ilgari qaytarish faqat finance tarixidagi EXTRA_COST yozuvi `sold_at`
     * (bekorda `updatedAt`) dan 5 soniya ichida yaratilgan bo'lsagina
     * bajarilardi. U yozuv esa outbox relay orqali kechikib yoziladi:
     * tezkor rollbackda u hali yo'q, navbat to'lganda 5 soniyadan kech,
     * bekor qilingan buyurtmada `updatedAt` esa har yangilanishda siljiydi.
     * Settlement qatori esa baribir o'chirilardi — kuryer/filial va market
     * kassasida −E daftarsiz qolib, FIFO ni AYNAN E so'mga qotirardi.
     *
     * Endi summa — buyurtmaning o'zidagi snapshot (`extra_cost`, sotuv /
     * qisman sotuv / bekor qilishda yoziladi, rollbackda nolga tushadi),
     * egasi — settlement qatori (`resolveRollbackReversalActor`). Teskari
     * yozuv o'sha outbox navbatiga asl yozuvdan KEYIN qo'yiladi; asl yozuv
     * hali qayta urinishda bo'lsa ham natija o'zgarmaydi — ikkalasi ham tizim
     * oyog'i (EXTRA_COST / CORRECTION), finance ularni balans manfiyligidan
     * qat'i nazar qo'llaydi, ya'ni yig'indi aynan 0.
     */
    const extraCostRefundStatuses = [
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
      Order_status.CANCELLED,
      Order_status.CLOSED,
    ];
    // Sotuvchi kassasiga jami qaytadi; market kassasiga — faqat uning qismi,
    // Pochta qoplagani P&L ga qaytadi.
    const refundedExtraCosts = extraCostRefundStatuses.includes(originalStatus)
      ? this.orderExtraCosts(order)
      : { market: 0, post: 0, total: 0 };
    const extraCostAmount = refundedExtraCosts.total;
    // (SPEC v2) Kechiktirilgan E — egasi snapshot'dan (HQ menejeri sotuvida
    // kassa yo'q — faqat market qaytadi, bugungidek).
    const extraCostParty =
      extraCostAmount > 0
        ? deferredRollback.approvals.length
          ? deferredRollback.party
          : reversalActor.extraCostParty
        : null;
    if (extraCostParty?.cashbox_type === Cashbox_type.BRANCH) {
      await this.lookup.ensureBranchCashbox(extraCostParty.user_id);
    }
    const extraCostPartyCashbox = !extraCostParty
      ? null
      : extraCostParty.cashbox_type === Cashbox_type.FOR_COURIER &&
          extraCostParty.user_id === saleCourierId
        ? courierCashbox
        : await this.rollbackCashbox(
            extraCostParty.user_id,
            extraCostParty.cashbox_type,
          );
    if (extraCostParty && !extraCostPartyCashbox) {
      // Jimgina o'tkazib yuborilmaydi: aks holda settlement qatori o'chib,
      // xarajat egasi kassasida −E daftarsiz qolardi.
      this.notFound(
        extraCostParty.cashbox_type === Cashbox_type.BRANCH
          ? 'Filial kassasi topilmadi'
          : 'Kuryer kassasi topilmadi',
      );
    }
    const isCancelledOriginal = [
      Order_status.CANCELLED,
      Order_status.CLOSED,
    ].includes(originalStatus);

    /**
     * T0UGh8bL — SOTUVDA MARKETGA TO'G'RIDAN-TO'G'RI BERILGAN X
     * (`sale_market_paid_amount`). Sotuv oyoqlari teskari yozilganda X
     * oyoqlari ham AYNAN qaytariladi (market +X, sotuvchi +X — CORRECTION),
     * aks holda market kassasida −X, sotuvchida −X daftarsiz qolardi.
     * Egasi — qo'shimcha xarajat bilan AYNI qoida (settlement qatori: kuryer
     * yoki filial). X > 0 buyurtma PAID / PARTLY_PAID bo'ladi, ya'ni bu yo'lga
     * amalda faqat superadmin yetadi.
     */
    const reverseSaleLegs =
      [Order_status.SOLD, Order_status.PAID].includes(originalStatus) ||
      (originalStatus === Order_status.PARTLY_PAID && isSuperAdmin);
    const saleMarketPaidAmount = reverseSaleLegs
      ? Math.max(Number(order.sale_market_paid_amount ?? 0) || 0, 0)
      : 0;
    const saleMarketPaidParty =
      saleMarketPaidAmount > 0 ? reversalActor.extraCostParty : null;
    if (saleMarketPaidAmount > 0 && !saleMarketPaidParty) {
      this.badRequest(
        "Sotuvda marketga berilgan to'lovni qaytaradigan kuryer/filial kassasi aniqlanmadi — rollback bajarilmadi. Buxgalteriya tuzatishi kerak",
      );
    }
    if (saleMarketPaidParty?.cashbox_type === Cashbox_type.BRANCH) {
      await this.lookup.ensureBranchCashbox(saleMarketPaidParty.user_id);
    }
    const saleMarketPaidPartyCashbox = !saleMarketPaidParty
      ? null
      : saleMarketPaidParty.cashbox_type === Cashbox_type.FOR_COURIER &&
          saleMarketPaidParty.user_id === saleCourierId
        ? courierCashbox
        : extraCostParty &&
            extraCostPartyCashbox &&
            extraCostParty.user_id === saleMarketPaidParty.user_id &&
            extraCostParty.cashbox_type === saleMarketPaidParty.cashbox_type
          ? extraCostPartyCashbox
          : await this.rollbackCashbox(
              saleMarketPaidParty.user_id,
              saleMarketPaidParty.cashbox_type,
            );
    if (saleMarketPaidParty && !saleMarketPaidPartyCashbox) {
      this.notFound(
        saleMarketPaidParty.cashbox_type === Cashbox_type.BRANCH
          ? 'Filial kassasi topilmadi'
          : 'Kuryer kassasi topilmadi',
      );
    }

    /**
     * fix3b (M6) — kredit yo'li uchun daftar ↔ kassa mosligi. Kuryer kassasi
     * pastdagi oyoqlar bilan AYNAN `courier_amount` ga kamayishi kerak, chunki
     * qoldiqqa aynan shu summa kredit yoziladi. Formulalar tranzaksiyadagi
     * kuryer oyoqlari bilan bir xil (`computeRollbackCourierCashboxDelta`).
     */
    if (remittedCourierCredit) {
      const courierCashboxDelta = computeRollbackCourierCashboxDelta({
        reverseSale:
          [Order_status.SOLD, Order_status.PAID].includes(originalStatus) ||
          (originalStatus === Order_status.PARTLY_PAID && isSuperAdmin),
        saleCollectible:
          order.sale_collectible_amount != null
            ? Number(order.sale_collectible_amount)
            : totalPrice,
        courierShare:
          order.courier_share != null
            ? Number(order.courier_share)
            : courierTariff,
        extraCostRefund:
          extraCostParty?.cashbox_type === Cashbox_type.FOR_COURIER &&
          extraCostParty.user_id === remittedCourierCredit.courierId
            ? extraCostAmount
            : 0,
        // T0UGh8bL: sotuv X ni kuryer kassasidan ham, `courier_amount` dan
        // ham yechgan — qaytim ikkalasida bir xil bo'lishi uchun.
        marketPaidRefund:
          saleMarketPaidParty?.cashbox_type === Cashbox_type.FOR_COURIER &&
          saleMarketPaidParty.user_id === remittedCourierCredit.courierId
            ? saleMarketPaidAmount
            : 0,
      });
      // (SPEC v2 §5) Kechiktirilgan E zanjir qatori (kuryer −E) ham
      // o'chiriladi: kutilgan kassa qaytimi −(sotuv.courier_amount +
      // zanjir.courier_amount). Qoldiqqa: zanjir ishlatilmagan (PENDING) —
      // faqat sotuv qatori summasi; sotuv bilan birga topshirilgan
      // (COURIER_SETTLED) — sotuv + zanjir (`deferredChainAmount`).
      const deferredChainCourier = deferredRollback.extraRows
        .filter(
          (row) =>
            row.kind === 'extra_cost_chain' &&
            String(row.courier_id ?? '') === remittedCourierCredit.courierId,
        )
        .reduce((sum, row) => sum + (Number(row.courier_amount) || 0), 0);
      if (
        saleCourierId !== remittedCourierCredit.courierId ||
        toTiyin(courierCashboxDelta) !==
          -toTiyin(remittedCourierCredit.amount + deferredChainCourier)
      ) {
        this.badRequest(
          'Kuryer hisob-kitob qatori sotuv summalariga mos kelmaydi ' +
            `(qator: ${remittedCourierCredit.amount}, kassa qaytimi: ${-courierCashboxDelta}) — ` +
            'rollback kuryer daftarini buzadi, bajarilmadi. Buxgalteriya tuzatishi kerak',
        );
      }
    }

    // Atomic rollback (Audit P0-1/P0-2). Previously the cashbox reversals,
    // settlement reset, and status flip ran WITHOUT a transaction, so a
    // mid-rollback crash could leave cashboxes reversed while the order stayed
    // SOLD (split state), and a redelivered/concurrent call could double-reverse.
    // Now everything commits together, under a row lock, with an in-transaction
    // status re-check that makes the reversal idempotent.
    // Stable per-request dedup token: a redelivery / retry of THIS rollback
    // reuses the same epoch so finance dedupes the correction legs; the
    // per-leg `:seq` suffix keeps the multiple reversal legs distinct.
    const rollbackEpoch = this.resolveDedupEpoch(requestId);
    let rollbackSeq = 0;
    /**
     * Ega 2026-12-07 (to'liq iz): teskari yozilgan kassa oyoqlari — jurnal
     * qatorida «qaysi kassadan qancha qaytdi». Bitta tranzaksiya (qayta
     * urinish yo'q), commit bo'lmasa jurnal ham yozilmaydi.
     */
    const reversedLegs: Array<{
      cashbox_type: string;
      user_id: string;
      operation_type: string;
      amount: number;
      source_type: string;
    }> = [];
    let finalStatus: Order_status = Order_status.WAITING;
    let mergedPartialChildren = 0;
    // E6 — rollbackda ota buyurtmaga qo'shilgan qolgan qismlar (hamkorga `merged`).
    const mergedChildren: MergedPartialChild[] = [];
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;

      // Lock the order row and re-assert it is still in the state we validated
      // against. A concurrent sell/cancel/rollback (or a redelivered RMQ
      // message) blocks here, then fails this guard — so the reversal is applied
      // at most once (the status transition is the idempotency key).
      const locked = await tx.getRepository(Order).findOne({
        where: { id: String(order.id) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked || locked.status !== originalStatus) {
        this.rollbackStateChanged(
          `Rollback holati o'zgargan (status shu orada: ${locked?.status ?? "yo'q"}) — qayta urinib ko'ring`,
        );
      }
      /**
       * Qoldiq (carry) qulflari — hisob-kitob qatorlarining HAR QANDAY
       * qulfidan OLDIN, `runFifoSettlement` tartibida (avval qoldiq, keyin
       * qatorlar): kredit yo'llari (M6 / D2) va ishlatilgan E zanjiri qarzi
       * (ega 2026-12-23). Teskari tartib parallel topshirish bilan deadlock
       * (40P01) berardi. Keyingi funksiyalar shu qulfni qayta oladi (no-op).
       */
      await this.lockRollbackCarries(tx, {
        couriers: [
          ...(remittedCourierCredit
            ? [
                {
                  courierId: remittedCourierCredit.courierId,
                  branchId: remittedCourierCredit.branchId,
                },
              ]
            : []),
          ...chainDebits.courierDebits,
        ],
        branchIds: [
          remittedCourierCredit?.branchId ?? '',
          settledLedger?.branchId ?? '',
          ...chainDebits.branchDebits.map((debit) => debit.branchId),
        ],
        marketIds:
          settledLedger && settledLedger.marketDebit !== 0
            ? [settledLedger.marketId]
            : [],
      });
      /**
       * B-2 — oddiy yo'l (pul kuryerda / sotuv qatori yo'q): qaror
       * tranzaksiyadan OLDIN qilingan; shu orada kuryer to'lovi qatorni
       * COURIER_SETTLED, filial → HQ to'lovi BRANCH_SETTLED qilgan bo'lsa,
       * qator kreditsiz o'chib, pul daftardan yo'qolardi. Sotuv qatori shu
       * yerda FOR UPDATE (FIFO bilan bir xil: qatorni olib, qoldiqqa
       * tegmaymiz — sikl yo'q) va qaror suratiga solishtiriladi. Kredit
       * yo'llari (M6 / D2) o'z funksiyalarida qoldiq qulfidan keyin
       * tekshiradi.
       */
      if (rollbackPath === 'plain') {
        const lockedSale = await tx.getRepository(OrderSettlement).findOne({
          where: { order_id: String(order.id), isDeleted: false, kind: 'sale' },
          lock: { mode: 'pessimistic_write' },
        });
        if (!this.sameSaleSnapshot(existingSettlement, lockedSale)) {
          this.rollbackStateChanged(
            "Rollback holati o'zgargan (shu orada to'lov hisob-kitob qatorini o'zgartirdi) — qayta urinib ko'ring",
          );
        }
      }
      /**
       * (SPEC v2 §5) Kechiktirilgan E tasdig'i buyurtma QULFI ostida
       * yoziladi (holat o'zgarmaydi, faqat `extra_cost`) — shu orada
       * tasdiqlangan bo'lsa teskari summa eskirgan: qayta urinish kerak.
       * E qatorlari ham qulf ostida qayta tekshiriladi (FIFO ularni shu orada
       * ishlatgan bo'lishi mumkin).
       */
      if (
        this.orderExtraCosts(locked).total !== this.orderExtraCosts(order).total
      ) {
        this.rollbackStateChanged(
          "Rollback holati o'zgargan (qo'shimcha xarajat shu orada tasdiqlandi) — qayta urinib ko'ring",
        );
      }
      if (deferredRollback.approvals.length) {
        // Qoldiqlar yuqorida qulflangan; endi buyurtmaning hisob-kitob
        // qatorlari `createdAt, id` tartibida (FIFO bilan BIR XIL).
        await this.assertDeferredExtraCostRowsUnchanged(
          tx,
          String(order.id),
          deferredRollback,
        );
      }

      // (hwTkXsGi) Qo'shimcha xarajat so'rovlari — kassa yozuvlaridan OLDIN:
      // ochiq so'rov `void` (aks holda keyin tasdiqlansa eski amal eski
      // xarajat bilan qayta bajarilardi), tasdiqlangani `reversed`.
      await this.closeExtraCostApprovalsOnRollback(
        tx,
        String(order.id),
        requester,
      );

      // fix3b (M6): superadmin kredit yo'li — qoldiq QULFI ostida, oyoqlardan
      // OLDIN (qator qayta tekshiriladi; o'zgargan bo'lsa hech narsa yozilmaydi).
      if (settledLedger) {
        // D2 (superadmin): HQ'ga o'tgan / market to'langan / filial marketga
        // to'lagan qator — kuryer + filial kredit, market debet (qulf ostida).
        await this.creditSettledRollbackLedger(
          tx,
          String(order.id),
          settledLedger,
          remittedCourierCredit,
        );
      } else if (remittedCourierCredit) {
        await this.creditRemittedCourierCarry(
          tx,
          String(order.id),
          remittedCourierCredit,
        );
      }
      // (ega 2026-12-23) Ishlatilgan E zanjiri: kuryer / filial qarzi
      // (sotuv krediti bilan birlashmaganlari) — qoldiq qulfi ostida.
      if (chainDebits.courierDebits.length || chainDebits.branchDebits.length) {
        await this.applyDeferredChainDebits(tx, chainDebits);
      }

      // Per-rollback idempotency epoch on every CORRECTION posting: a second
      // rollback of the same order (after a re-sell) is not deduped against the
      // first; a per-posting sequence suffix avoids in-run index collisions.
      const pay = (
        // Sinf nomi orqali: `typeof this.…` bu metodda TS 5.9 da hal bo'lmaydi
        // (`partlySellOrder` dagi izohga qarang) — ma'nosi bir xil.
        data: Parameters<OrderLifecycleService['updateCashboxBalance']>[0],
      ): Promise<void> => {
        reversedLegs.push({
          cashbox_type: String(data.cashbox_type),
          user_id: String(data.user_id),
          operation_type: String(data.operation_type),
          amount: Number(data.amount) || 0,
          source_type: String(data.source_type),
        });
        return this.updateCashboxBalance(
          { ...data, dedup_epoch: `${rollbackEpoch}:${rollbackSeq++}` },
          tx,
        );
      };

      /**
       * Qo'shimcha xarajatni qaytarish (audit M5) — sotuv oyoqlarini teskari
       * yozishdan OLDIN (avvalgi tartib: kuryer kassasi kirimni chiqimdan oldin
       * ko'radi). Sotilgan va bekor qilingan buyurtma uchun bitta yo'l.
       */
      if (extraCostAmount > 0) {
        // Matn xarajat hisobotida market kassasidagi qaytarishni taniydi
        // (`EXTRA_COST_ROLLBACK_COMMENTS`) — o'zgartirmang.
        const extraCostComment = isCancelledOriginal
          ? EXTRA_COST_ROLLBACK_COMMENT.cancelled
          : EXTRA_COST_ROLLBACK_COMMENT.sold;
        if (refundedExtraCosts.market > 0) {
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: refundedExtraCosts.market,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.CORRECTION,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: extraCostComment,
          });
        }
        await this.enqueuePostExtraCostLedger(
          tx,
          order,
          refundedExtraCosts.post,
          `rollback:${rollbackEpoch}`,
        );
        if (extraCostParty && extraCostPartyCashbox) {
          await pay({
            user_id: extraCostParty.user_id,
            cashbox_type: extraCostParty.cashbox_type,
            amount: extraCostAmount,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.CORRECTION,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: extraCostComment,
          });
        }

        // Market qismiga daftarda teskari yozuv YO'Q (ega 2026-12-06): uning
        // o'zi ham daftarga yozilmaydi; eski −E yozuvlari migratsiya 274
        // bilan neytrallangan — bu yerda +E yozilsa daftar ikki marta tuzalardi.
      }

      // Reverse the sale's cashbox legs EXACTLY (decoupled, snapshot-based) — the
      // mirror image of the 3-leg sale model:
      //   market : reverse (total − marketTariff)
      //   courier: reverse (total − courierShare)
      //   branch : reverse the exact amount credited to its cashbox at sale time
      // Applies to SOLD/PAID always, and PARTLY_PAID for superadmin.
      const doSaleReversal = reverseSaleLegs;
      if (doSaleReversal) {
        /**
         * T0UGh8bL — sotuvda marketga berilgan X qaytariladi (sotuv
         * oyoqlarini teskari yozishdan OLDIN — kuryer kassasi kirimni
         * chiqimdan oldin ko'radi, qo'shimcha xarajatdagi kabi).
         */
        if (
          saleMarketPaidAmount > 0 &&
          saleMarketPaidParty &&
          saleMarketPaidPartyCashbox
        ) {
          const paidRollbackComment = `${rollbackComment} — sotuvda marketga berilgan ${saleMarketPaidAmount} so'm qaytarildi`;
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: saleMarketPaidAmount,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.CORRECTION,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: paidRollbackComment,
          });
          await pay({
            user_id: saleMarketPaidParty.user_id,
            cashbox_type: saleMarketPaidParty.cashbox_type,
            amount: saleMarketPaidAmount,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.CORRECTION,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: paidRollbackComment,
          });
        }

        const courierShareRb =
          order.courier_share != null
            ? Number(order.courier_share)
            : courierTariff;
        const branchShareRb =
          order.branch_share != null ? Number(order.branch_share) : 0;

        /**
         * ⚠️ SOTUVDA ISHLATILGAN NAQD — SNAPSHOTDAN, QAYTA HISOBLANMAYDI.
         *
         * Sotuv oyoqlari `total_price − paid_online_amount` bo'yicha yozilgan.
         * `paid_online_amount` esa sotuvdan KEYIN ham o'zgaradi: qaytarish
         * webhooki uni kamaytiradi. Shu bois bu yerda qayta hisoblansa
         * rollback BOSHQA summani teskari yozardi va kassada farq qolardi —
         * aynan `courier_share` va `branch_cashbox_amount` snapshot qilingan
         * sabab.
         *
         * `null` — bu ustundan OLDIN sotilgan buyurtma. Unda naqd oyoqlari
         * `total_price` bilan yozilgan, ya'ni zaxira ham aynan o'sha bo'lishi
         * kerak. Aks holda eski buyurtmani qaytarish kassani buzardi.
         */
        const saleCollectible =
          order.sale_collectible_amount != null
            ? Number(order.sale_collectible_amount)
            : totalPrice;

        const saleMarketIncome = Math.max(saleCollectible - marketTariff, 0);
        const saleMarketExpense = Math.max(marketTariff - saleCollectible, 0);
        const saleCourierIncome = Math.max(saleCollectible - courierShareRb, 0);
        const saleCourierExpense = Math.max(
          courierShareRb - saleCollectible,
          0,
        );
        const saleBranchNet = saleCollectible - courierShareRb - branchShareRb;
        const saleBranchCashboxAmount =
          order.branch_cashbox_amount != null
            ? Number(order.branch_cashbox_amount)
            : saleBranchNet;

        const rbBranchId = await this.lookup.resolveSettlementBranchId(order);
        if (rbBranchId) {
          await this.lookup.ensureBranchCashbox(rbBranchId);
        }
        const rbBranchCashbox = rbBranchId
          ? await this.rollbackCashbox(rbBranchId, Cashbox_type.BRANCH)
          : null;

        /**
         * Ega 2026-12-18: daftarga yozilgan kredit/debet (naqd ko'chmaydi) —
         * o'sha tomonning «Tuzatish» qatori izohida aniq summa bilan
         * (`rollback-credit-note.ts`). Kredit yo'q — izoh avvalgidek.
         */
        const marketRollbackComment =
          settledLedger &&
          settledLedger.marketDebit !== 0 &&
          settledLedger.marketId === String(order.market_id ?? '')
            ? withRollbackCreditNote(
                rollbackComment,
                'market',
                settledLedger.marketDebit,
              )
            : rollbackComment;
        // (ega 2026-12-23) Ishlatilgan E zanjiri qarzi — kredit bilan
        // birlashgani `remittedCarryCredit` da (sotuv + zanjir), alohidasi
        // o'z matni bilan («Qarz …: qo'shimcha xarajat krediti …»).
        const saleCourierChainDebit = chainDebitTotal(
          chainDebits.courierDebits.filter(
            (debit) => debit.courierId === saleCourierId,
          ),
        );
        const courierRollbackComment =
          remittedCourierCredit &&
          remittedCourierCredit.courierId === saleCourierId
            ? withRollbackCreditNote(
                rollbackComment,
                'courier',
                remittedCarryCredit(remittedCourierCredit),
              )
            : saleCourierChainDebit !== 0
              ? withDeferredExtraCostDebitNote(
                  rollbackComment,
                  'courier',
                  saleCourierChainDebit,
                )
              : rollbackComment;
        const rbBranchChainDebit = chainDebitTotal(
          chainDebits.branchDebits.filter(
            (debit) => debit.branchId === String(rbBranchId ?? ''),
          ),
        );
        const branchRollbackComment =
          settledLedger &&
          settledLedger.branchCredit !== 0 &&
          settledLedger.branchId === String(rbBranchId ?? '')
            ? withRollbackCreditNote(
                rollbackComment,
                'branch',
                (toTiyin(settledLedger.branchCredit) +
                  toTiyin(rbBranchChainDebit)) /
                  100,
              )
            : rbBranchChainDebit !== 0
              ? withDeferredExtraCostDebitNote(
                  rollbackComment,
                  'branch',
                  rbBranchChainDebit,
                )
              : rollbackComment;

        // market leg (reverse)
        if (saleMarketIncome > 0) {
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: saleMarketIncome,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.CORRECTION,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: marketRollbackComment,
          });
        } else if (saleMarketExpense > 0) {
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: saleMarketExpense,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.CORRECTION,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: marketRollbackComment,
          });
        }

        // courier leg (reverse) — FAQAT sotuv kuryer kassasiga yozgan bo'lsa
        // va AYNAN o'sha kuryerda (audit M1/LC-01): so'rovchi menejer bo'lsa
        // ham kuryer oyog'i qaytariladi, menejer sotuvida esa yozilmagan oyoq
        // teskari yozilmaydi.
        if (saleCourierId && courierCashbox) {
          if (saleCourierIncome > 0) {
            await pay({
              user_id: saleCourierId,
              cashbox_type: Cashbox_type.FOR_COURIER,
              amount: saleCourierIncome,
              operation_type: Operation_type.EXPENSE,
              source_type: Source_type.CORRECTION,
              source_id: String(order.id),
              created_by: String(requester.id),
              comment: courierRollbackComment,
            });
          } else if (saleCourierExpense > 0) {
            await pay({
              user_id: saleCourierId,
              cashbox_type: Cashbox_type.FOR_COURIER,
              amount: saleCourierExpense,
              operation_type: Operation_type.INCOME,
              source_type: Source_type.CORRECTION,
              source_id: String(order.id),
              created_by: String(requester.id),
              comment: courierRollbackComment,
            });
          }
        }

        // branch leg (reverse) — non-HQ branch only
        if (rbBranchCashbox && rbBranchId) {
          if (saleBranchCashboxAmount > 0) {
            await pay({
              user_id: rbBranchId,
              cashbox_type: Cashbox_type.BRANCH,
              amount: saleBranchCashboxAmount,
              operation_type: Operation_type.EXPENSE,
              source_type: Source_type.CORRECTION,
              source_id: String(order.id),
              created_by: String(requester.id),
              comment: branchRollbackComment,
            });
          } else if (saleBranchCashboxAmount < 0) {
            await pay({
              user_id: rbBranchId,
              cashbox_type: Cashbox_type.BRANCH,
              amount: -saleBranchCashboxAmount,
              operation_type: Operation_type.INCOME,
              source_type: Source_type.CORRECTION,
              source_id: String(order.id),
              created_by: String(requester.id),
              comment: branchRollbackComment,
            });
          }
        }
      }

      // The order is being reverted out of its sold state — clear its settlement
      // row (guaranteed not yet settled-to-HQ by the guard above), in the same tx.
      await this.resetSettlementOnRollback(tx, id, {
        // D2 — filial to'lagan qator daftarda yuqorida teskari yozildi.
        allowBranchPaid: Boolean(settledLedger),
        extraCostApprovalIds: deferredRollback.approvals.map((row) =>
          String(row.id),
        ),
        keepIds: deferredRollback.plan.consumedMarketRows.map((row) =>
          String(row.id),
        ),
      });
      // (SPEC v2 §5) Boshqa buyurtma FIFO'si ishlatgan market qatori o'rniga
      // +E (market kassasiga yuqorida +E qaytdi — daftarda ham ochiq +E).
      await this.recordExtraCostMarketReversalRows(
        tx,
        deferredRollback.plan.consumedMarketRows,
      );

      // Qo'shimcha xarajat yuqorida qaytarildi — buyurtmadagi snapshot ham
      // nolga tushadi. Qolsa, keyingi rollback (qayta sotuv/bekordan keyin)
      // o'sha eski summani yana qaytarardi (audit M5).
      const extraCostReset =
        extraCostAmount > 0 ? { extra_cost: 0, post_extra_cost: 0 } : {};
      // T0UGh8bL: X ham yuqorida qaytarildi — snapshot tozalanadi (aks holda
      // keyingi rollback uni ikkinchi marta qaytarardi).
      const saleMarketPaidReset =
        saleMarketPaidAmount > 0 ? { sale_market_paid_amount: null } : {};
      // Sotuv qaytarildi: tarif snapshoti ham tozalanadi. Qolsa, keyingi sotuv
      // eski sotuvchining tarifini olardi (menejer sotib qaytarsa, kuryerga
      // menejer tarifi qo'llanardi).
      const saleTariffReset = { courier_tariff: null };
      // Staging 2026-12-23 (EL-101460): sotuv/bekorda avtomatik yozilgan
      // «!!! … ushlab qolingan» qatori izohda qolsa, qayta sotuvda yangi
      // sotuv qatori izohida ham chiqardi. E yuqorida qaytarildi — faqat shu
      // qator olinadi, foydalanuvchi izohi qoladi (qulf ostidagi qiymatdan).
      // Izohda boshqa narsa qolmasa — `''`: `updateFull` izohni
      // `dto.comment ?? order.comment` bilan yozadi, `null` eskisini qoldirardi.
      const withheldComment = stripExtraCostWithheldNote(locked.comment);
      const withheldNoteReset =
        withheldComment !== locked.comment
          ? { comment: withheldComment ?? '' }
          : {};

      // Single final status write inside the transaction, then commit.
      if (
        rollbackTarget === 'cancelled' ||
        rollbackTarget === 'cancelled_sent'
      ) {
        finalStatus = Order_status.CANCELLED;
        await this.updateFull(
          id,
          {
            status: Order_status.CANCELLED,
            canceled_post_id: null,
            return_requested: false,
            sold_at: null,
            // `cancelOrder` bilan bir xil: bekor qilingan buyurtmada marketga
            // qarz yo'q (pLmAsEsj).
            to_be_paid: 0,
            // y2RarzlT: sotuv oyoqlari yuqorida teskari yozildi — WAITING ga
            // qaytarishdagidek sotuv snapshoti (yig'ilgan naqd) va HQ marketga
            // to'lagan summa tozalanadi; aks holda bekor buyurtmada eski
            // sotuv summasi qolib, keyingi sotuv/rollback uni qayta ishlatardi.
            ...(reverseSaleLegs ? { sale_collectible_amount: null } : {}),
            ...([Order_status.PAID, Order_status.PARTLY_PAID].includes(
              originalStatus,
            )
              ? { paid_amount: 0 }
              : {}),
            ...extraCostReset,
            ...saleMarketPaidReset,
            ...withheldNoteReset,
            // Ega 2026-12-26: posilka Bosh ofisda — «Tezkor qabul» bilan AYNI
            // yozuv (logistics `applyHqScanReceive`): filial HQ, kuryer
            // bo'shaydi; egalik `resolveHolderFromState` bilan HQ ga o'tadi,
            // custody hodisasi va `last_handover_*` `updateFull` da.
            ...(parcelToHq
              ? {
                  branch_id: parcelHqBranchId,
                  courier_id: null,
                  assigned_at: null,
                }
              : {}),
          },
          {
            id: requester.id,
            roles: requester.roles,
            note: `Rollback to ${rollbackTarget}`,
            audit: false,
            ...(parcelToHq ? { rollback_parcel_hq: true } : {}),
          },
          tx,
          // y2RarzlT: sold/paid/partly_paid/closed → CANCELLED faqat rollbackda
          // ruxsat (umumiy mashinada yo'q) — aks holda 400 «sold -> cancelled».
          { rollback: true },
        );
      } else if (
        isSuperAdmin &&
        [Order_status.PAID, Order_status.PARTLY_PAID].includes(originalStatus)
      ) {
        finalStatus = Order_status.WAITING;
        await this.updateFull(
          id,
          {
            status: Order_status.WAITING,
            paid_amount: 0,
            // Sotuv oyoqlari yuqorida teskari yozildi (`reverseSaleLegs`):
            // oddiy WAITING yo'lidagidek marketga qarz va sotuv snapshoti ham
            // tozalanadi — aks holda «Kutilmoqda» buyurtmada eski `to_be_paid`
            // ko'rinardi va keyingi rollback eski naqd bilan hisoblanardi.
            to_be_paid: 0,
            sale_collectible_amount: null,
            sold_at: null,
            ...extraCostReset,
            ...saleMarketPaidReset,
            ...saleTariffReset,
            ...withheldNoteReset,
          },
          {
            id: requester.id,
            roles: requester.roles,
            note: 'Rollback to waiting',
            audit: false,
          },
          tx,
        );
      } else {
        finalStatus = Order_status.WAITING;
        await this.updateFull(
          id,
          {
            status: Order_status.WAITING,
            to_be_paid: 0,
            sold_at: null,
            // Sotuv bekor qilindi — snapshot ham tozalanadi. Qolsa, keyingi
            // sotuvda ESKI naqd bilan rollback qilinardi.
            sale_collectible_amount: null,
            ...extraCostReset,
            ...saleMarketPaidReset,
            ...saleTariffReset,
            ...withheldNoteReset,
          },
          {
            id: requester.id,
            roles: requester.roles,
            note: 'Rollback to waiting',
            audit: false,
          },
          tx,
        );
      }

      mergedPartialChildren = await this.mergePartialChildrenBack(
        tx,
        order,
        requester,
        mergedChildren,
      );

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    // Post-commit side-effects (non-DB). The reversal + status flip are already
    // durable; these are best-effort follow-ups and must not roll back money.
    /**
     * ⚠️ BEKOR POCHTASI XATOSI ROLLBACKNI 500 GA AYLANTIRMAYDI (CODE-14).
     * Ilgari bu chaqiruv try/catch siz edi: rollback allaqachon commit
     * bo'lgan, mijoz esa 500 olib qayta urinardi (endi "status o'zgargan"
     * xatosini olardi). Endi muvaffaqiyat qaytadi, ogohlantirish bilan —
     * buyurtma CANCELLED holatida, pochtaga qo'lda qo'shiladi.
     */
    let cancelPostWarning: string | null = null;
    if (rollbackTarget === 'cancelled_sent') {
      try {
        await rmqSend(
          this.logisticsClient,
          { cmd: 'logistics.post.cancel.create' },
          {
            dto: { order_ids: [String(id)] },
            requester: {
              id: String(requester.id),
              roles: requester.roles ?? [],
            },
          },
        );
      } catch (error) {
        // Javob kechikdi (kuryerning ommaviy jo'natmasi navbatida) — pochtaga
        // keyinroq o'zi tushishi mumkin.
        const late = isRetryableRmqError(error);
        const reason = late
          ? 'logistika xizmati vaqtida javob bermadi'
          : this.describeRpcError(error);
        this.logger.warn(
          `rollback ${String(id)}: bekor qilinganlar pochtasi yaratilmadi — ${reason}`,
        );
        cancelPostWarning = late
          ? `Buyurtma bekor qilindi, pochtaga qo'shilishi kechikyapti. ` +
            `Bir daqiqadan keyin tekshiring — qo'shilmagan bo'lsa, qo'lda qo'shing.`
          : `Buyurtma bekor qilindi, lekin bekor qilinganlar pochtasiga ` +
            `qo'shilmadi (${reason}). Uni pochtaga qo'lda qo'shing.`;
      }
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: 'order.rollback',
      description: ActivityDescribeUz.orderRolledBack(
        order.id,
        originalStatus,
        finalStatus,
        saleTotalBeforeRollback,
      ),
      // Qaytarish PAYTIDAGI summalar — keyin qayta sotilsa buyurtmada
      // boshqa narx turadi (#7175: 820 000 sotuv qaytarildi, 420 000 ga qayta).
      old_value: {
        status: originalStatus,
        total_price: saleTotalBeforeRollback,
        to_be_paid: saleToBePaidBeforeRollback,
      },
      new_value: { status: finalStatus },
      ...this.custody.auditActor(requester),
      metadata: {
        rollback_target: rollbackTarget,
        // Ega 2026-12-26: «Bekor qilindi»da posilka joyi (`current` | `hq`).
        ...(rollbackTarget === 'cancelled'
          ? { parcel_place: parcelPlaceResult.place }
          : {}),
        // (ega 2026-12-18) Buyurtma tarixida «izoh» (tracking audit `note`).
        ...(rollbackReason
          ? {
              reason: rollbackReason.text,
              reason_code: rollbackReason.code,
              reason_comment: rollbackReason.comment,
            }
          : {}),
        reversed_legs: reversedLegs,
        merged_partial_children: mergedPartialChildren,
        // Qaysi kassalar teskari yozildi — sotuv yozgan oyoqlar (M1/LC-01).
        reversal_courier_id: saleCourierId,
        reversal_source: reversalActor.source,
        extra_cost_refunded: extraCostAmount,
        extra_cost_party: extraCostParty,
        ...(cancelPostWarning
          ? { cancel_post_warning: cancelPostWarning }
          : {}),
        // fix3b (M6): superadmin tuzatishi — kuryer qoldig'iga yozilgan kredit.
        ...(remittedCourierCredit
          ? {
              courier_credit_carried: remittedCarryCredit(
                remittedCourierCredit,
              ),
              courier_credit_courier_id: remittedCourierCredit.courierId,
              // `null` — HQ sotuvi (kredit kuryerning HQ qoldig'ida).
              courier_credit_branch_id: remittedCourierCredit.branchId || null,
            }
          : {}),
        // (ega 2026-12-23) Ishlatilgan E zanjiri — alohida yozilgan qarzlar
        // (sotuv krediti bilan birlashgani `courier_credit_carried` ichida).
        ...(chainDebits.courierDebits.length || chainDebits.branchDebits.length
          ? {
              extra_cost_chain_debits: {
                couriers: chainDebits.courierDebits.map((debit) => ({
                  courier_id: debit.courierId,
                  branch_id: debit.branchId || null,
                  amount: debit.amount,
                })),
                branches: chainDebits.branchDebits.map((debit) => ({
                  branch_id: debit.branchId,
                  amount: debit.amount,
                })),
              },
            }
          : {}),
        // D2 — superadmin: filialga kredit va marketga debet (daftar).
        ...(settledLedger
          ? {
              settled_rollback: {
                settlement_status: settledLedger.status,
                branch_id: settledLedger.branchId || null,
                branch_credit: settledLedger.branchCredit,
                market_id: settledLedger.marketId,
                market_debit: settledLedger.marketDebit,
              },
            }
          : {}),
      },
    });

    // G3 — TASHQI SINXRON. Avval rollback HECH QANDAY signal yubormasdi: Elchi
    // sotilgan buyurtmani orqaga qaytarsa, hamkor tomonda u SOTILGAN bo'lib
    // qolardi va pul desinxron bo'lardi. Endi har rollback yo'nalishi uchun
    // signal chiqadi (waiting / cancelled / cancelled_sent).
    //
    // `order` — rollbackdan OLDINGI snapshot; bu yerda faqat `external_id` kerak
    // (u o'zgarmaydi). `cod_collected` esa terminal bo'lmagan statusда baribir
    // 0'ga majburlanadi, shuning uchun eski `paid_amount` zarar qilmaydi.
    //
    // E3 / holat-12 (2026-12-09): hamkorga rollbackdan KEYINGI qator boradi.
    // Eski snapshot bilan `extra_cost` (rollback uni 0 qiladi) va `total_price`
    // (qisman sotuv birlashsa qaytadi) ESKI qiymatda ketardi; pul maydonlari
    // (`collected_from_customer`, `elchi_fee`, `market_amount`) esa yangi
    // holat bo'yicha `null` (`resolvePartnerMoneyFields`). O'qish muvaffaqiyatsiz
    // bo'lsa — avvalgidek snapshot (holat darvozasi baribir yangi holatdan).
    try {
      const syncAction = this.resolveSyncAction(originalStatus, finalStatus);
      if (syncAction || mergedChildren.length) {
        void (async () => {
          if (syncAction) {
            let after: Order | null = null;
            try {
              after = await this.orderRepo.findOne({
                where: { id: String(order.id) },
              });
            } catch {
              after = null;
            }
            await this.queueExternalStatusSync(
              after ?? order,
              syncAction,
              originalStatus,
              finalStatus,
            );
          }
          /**
           * E6 — qisman sotuv qaytarildi: qolgan qism(lar) ota buyurtmaga
           * qo'shildi. Hamkor ochgan qaytish yozuvini yopsin — ota posilka
           * hodisasidan KEYIN (unda `total_price` allaqachon tiklangan).
           */
          for (const child of mergedChildren) {
            await this.queuePartnerRemainderSync(
              {
                id: child.id,
                parent_order_id: child.parent_order_id,
                status: child.status as Order_status,
                total_price: child.total_price,
                extra_cost: child.extra_cost,
                paid_amount: child.paid_amount,
                qr_code_token: child.qr_code_token,
              },
              'merged',
              child.status,
              'merged',
              {
                remainderItems: child.items,
                mergedIntoOrderId: String(order.id),
              },
            );
          }
        })().catch(() => undefined);
      }
    } catch {
      // Tashqi sinxron best-effort — rollbackning o'zi allaqachon durable.
    }

    // (ega 2026-12-23) Ishlatilgan E zanjiri: alohida kuryer qarzi va filial
    // qoldig'ining sof o'zgarishi (D2 krediti + zanjir qarzi).
    const chainCourierDebitTotal = chainDebitTotal(chainDebits.courierDebits);
    const branchNetCredit =
      (toTiyin(settledLedger?.branchCredit ?? 0) +
        toTiyin(chainDebitTotal(chainDebits.branchDebits))) /
      100;
    // fix3b (M6): superadmin tuzatishida kuryer krediti haqida aniq xabar.
    // Sof summa (sotuv + shu kuryerning zanjir qarzi) manfiy bo'lishi mumkin
    // (`courier_amount` < E): unda bu kredit emas, qarz — kassa izohidagi
    // (`withRollbackCreditNote`) kabi ishora bilan.
    const remittedNet = remittedCourierCredit
      ? remittedCarryCredit(remittedCourierCredit)
      : 0;
    const courierCreditNote =
      (Math.round(remittedNet) > 0 && remittedCourierCredit
        ? `. Kuryer ${remittedCourierCredit.branchId ? 'filialga' : 'bosh ofisga'} ` +
          `topshirgan ${signedRollbackMoney(remittedNet)} ` +
          "uning keyingi topshirig'iga hisoblanadi"
        : Math.round(remittedNet) < 0
          ? `. Kuryerga ${signedRollbackMoney(-remittedNet)} qarz yozildi — ` +
            "keyingi topshirig'iga qo'shiladi"
          : '') +
      (chainCourierDebitTotal !== 0
        ? ". Qo'shimcha xarajat krediti oldingi topshirishda ishlatilgan: " +
          `kuryerga ${signedRollbackMoney(-chainCourierDebitTotal)} qarz yozildi — ` +
          "keyingi topshirig'iga qo'shiladi"
        : '') +
      (branchNetCredit > 0
        ? `. Filialga ${signedRollbackMoney(branchNetCredit)} keyingi bosh ofis topshirig'iga hisoblanadi`
        : branchNetCredit < 0
          ? `. Filialga ${signedRollbackMoney(-branchNetCredit)} qarz yozildi — ` +
            "keyingi bosh ofis topshirig'iga qo'shiladi"
          : '') +
      (settledLedger && settledLedger.marketDebit > 0
        ? `. Market ${signedRollbackMoney(settledLedger.marketDebit)} oldindan olgan — keyingi to'lovidan ayiriladi`
        : settledLedger && settledLedger.marketDebit < 0
          ? `. Marketga ${signedRollbackMoney(-settledLedger.marketDebit)} keyingi to'lovga qo'shiladi`
          : '');
    if (rollbackTarget === 'cancelled') {
      return successRes(
        { parcel_place: parcelPlaceResult.place },
        200,
        `Order CANCELLED holatiga qaytarildi${courierCreditNote}` +
          (parcelToHq
            ? ". Posilka Bosh ofisda deb belgilandi — marketga topshirish ro'yxatida"
            : ''),
      );
    }
    if (rollbackTarget === 'cancelled_sent') {
      if (cancelPostWarning) {
        return successRes(
          { cancel_post_created: false, warning: cancelPostWarning },
          200,
          cancelPostWarning,
        );
      }
      return successRes({}, 200, "Order bekor qilinib pochtaga qo'shildi");
    }
    return successRes(
      {},
      200,
      `Order WAITING holatiga qaytarildi${courierCreditNote}`,
    );
  }

  /**
   * (SPEC v2 §5) Rollback uchun kechiktirilgan E holati (qulfsiz o'qish;
   * qulf ostida `assertDeferredExtraCostRowsUnchanged` qayta tekshiradi):
   *   • tasdiqlangan `deferred` so'rovlar (odatda bittadan ko'p emas);
   *   • ularning hisob-kitob qatorlari va ular bilan nima qilinishi
   *     (`planDeferredExtraCostRows`);
   *   • teskari yozish egasi — snapshot'dagi kassa.
   * Tasdiqlangan E bo'lsa `extra_cost` > 0 — aks holda hech narsa o'qilmaydi
   * (oddiy rollback avvalgidek, ortiqcha so'rovsiz).
   * Qatorni xavfsiz qaytarib bo'lmasa — 400 (aniq sabab bilan).
   */
  /**
   * Rollback ruxsati — kontekstni PARTIYA bilan yig'ish (ro'yxat ham,
   * endpoint ham shu yo'ldan): har turdagi ma'lumot uchun BITTA so'rov
   * (hisob-kitob qatorlari, E tasdiqlari, pochtalar, kuryerlar filiali, HQ
   * id si, menejer huquqi) — N+1 yo'q.
   *
   * `strict` (endpoint) — tashqi xizmat javob bermasa 503 (ruxsatni
   * taxmin qilmaymiz); ro'yxatda esa yutiladi (natija «ruxsat yo'q» tomonga).
   */
  async loadRollbackContexts(
    orders: Array<
      Pick<
        Order,
        | 'id'
        | 'status'
        | 'sold_at'
        | 'holder_type'
        | 'holder_branch_id'
        | 'holder_courier_id'
        | 'branch_id'
        | 'courier_id'
        | 'post_id'
        | 'extra_cost'
        | 'sale_collectible_amount'
        | 'total_price'
        | 'courier_share'
        | 'courier_tariff'
        | 'where_deliver'
        | 'region_id'
        | 'sale_market_paid_amount'
        | 'canceled_post_id'
        | 'market_id'
      >
    >,
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    opts: {
      /** RX-1 — 2-bosqich o'qigan sotuv qatorlari (qaror surati). */
      saleRows?: Map<string, OrderSettlement | null>;
      /** WX-1 — qaror o'qigan kechiktirilgan E tasdiqlari va qatorlari. */
      deferredRows?: Map<
        string,
        { approvals: OrderExtraCostApproval[]; extraRows: OrderSettlement[] }
      >;
    } = {},
  ): Promise<Map<string, RollbackEligibilityContext>> {
    /**
     * A-F3 — har doim qat'iy: tashqi xizmat javob bermasa 503 (ruxsatni
     * taxmin qilmaymiz). Ro'yxatda gateway xatoni `rollback: null`
     * (noma'lum) ga aylantiradi — soxta «ruxsat yo'q» chiqmaydi.
     */
    const result = new Map<string, RollbackEligibilityContext>();
    if (!orders.length) return result;
    // A-F9 — rol ustuvorligi evaluator va endpoint bilan AYNI.
    const role = effectiveRollbackRole({
      roles: (requester.roles ?? []).map(String),
    });
    const isSuperAdmin = role === 'superadmin';
    const isCourier = role === 'courier';
    const isManager = role === 'manager';
    const unavailable = (message: string): never => {
      throw new RpcException({ statusCode: 503, message });
    };

    const single = orders.length === 1;
    const branchOf = async (
      courierIds: Set<string>,
    ): Promise<Map<string, string | null>> => {
      const out = new Map<string, string | null>();
      if (!courierIds.size) return out;
      try {
        if (single) {
          // Bitta buyurtma — ko'pi bilan 2 kuryer; M6 dagi AYNI so'rov.
          for (const courierId of courierIds) {
            const assignment =
              await this.lookup.getBranchAssignmentByUserStrict(courierId);
            const branchId = String(assignment?.branch_id ?? '').trim();
            out.set(courierId, branchId || null);
          }
          return out;
        }
        return await this.lookup.getBranchIdsByUserIds([...courierIds], {
          strict: true,
        });
      } catch {
        throw new RpcException({
          statusCode: 503,
          message:
            "Kuryer filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        });
      }
    };

    // ── 1-bosqich: aktor va buyurtma (hisob-kitob o'qilmaydi) ──────────────
    // Menejer huquqi (D3) — sotish / bekor qilish bilan bir xil manba
    // (`getUserById`); A-F4 — 404 → huquq yo'q, transport xatosi → 503.
    let canSellCancel: boolean | null = null;
    if (isManager) {
      let user: { can_sell_cancel?: boolean | null } | null = null;
      try {
        user = await this.lookup.getUserByIdStrict(String(requester.id));
      } catch {
        unavailable(
          "Foydalanuvchi huquqini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        );
      }
      canSellCancel = user?.can_sell_cancel === true;
    }

    // Pochta kuryeri (kuryer — biriktirilganlik; superadmin — kuryer bormi).
    const postCourier = new Map<string, string | null>();
    const postIds =
      isCourier || isSuperAdmin
        ? [
            ...new Set(
              orders
                .map((order) => String(order.post_id ?? '').trim())
                .filter(Boolean),
            ),
          ]
        : [];
    if (postIds.length) {
      let posts: Array<{ id?: string; courier_id?: string | null }> = [];
      try {
        /**
         * Bitta pochta ham `find_by_ids` bilan (prod 2026-12-07). Ilgari
         * bittasi `logistics.post.find_by_id` bilan o'qilardi: u so'rovchisiz
         * ichki chaqiruvni filial doirasida 403 «Foydalanuvchi aniqlanmadi»
         * bilan rad etadi, pastdagi `catch` esa uni 503 «Pochta ma'lumotini
         * o'qib bo'lmadi» qilardi — superadmin va kuryer BITTA buyurtmani
         * umuman qaytara olmasdi (#7855). `find_by_ids` — doirasiz ichki o'qish.
         */
        const many = await rmqSend<{
          data?: Array<{ id?: string; courier_id?: string | null }>;
        }>(
          this.logisticsClient,
          { cmd: 'logistics.post.find_by_ids' },
          { ids: postIds },
        );
        posts = Array.isArray(many?.data) ? many.data : [];
      } catch {
        unavailable(
          "Pochta ma'lumotini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        );
      }
      for (const post of posts) {
        postCourier.set(
          String(post?.id ?? ''),
          this.normalizeCourierId(post?.courier_id) || null,
        );
      }
    }

    // D4 (menejer, bekor) — posilka egasi kuryerning filiali.
    const holderCouriers = new Set<string>();
    if (isManager) {
      for (const order of orders) {
        if (order.status !== Order_status.CANCELLED) continue;
        const holder = this.normalizeCourierId(order.holder_courier_id);
        if (holder) holderCouriers.add(holder);
      }
    }
    const holderBranch = await branchOf(holderCouriers);

    const buildContext = (
      order: (typeof orders)[number],
      extra: Partial<RollbackEligibilityContext> = {},
    ): RollbackEligibilityContext => ({
      actor: {
        id: String(requester.id ?? ''),
        roles: (requester.roles ?? []).map(String),
        branch_id: requester.branch_id ? String(requester.branch_id) : null,
        can_sell_cancel: canSellCancel,
      },
      order: {
        status: String(order.status),
        sold_at: order.sold_at ?? null,
        holder_type: order.holder_type ?? null,
        holder_branch_id: order.holder_branch_id ?? null,
        holder_courier_id: order.holder_courier_id ?? null,
        branch_id: order.branch_id ?? null,
        courier_id: order.courier_id ?? null,
        canceled_post_id: order.canceled_post_id ?? null,
        extra_cost: this.orderExtraCosts(order).total,
      },
      postCourierId: order.post_id
        ? (postCourier.get(String(order.post_id)) ?? null)
        : null,
      sale: null,
      holderCourierBranchId:
        holderBranch.get(this.normalizeCourierId(order.holder_courier_id)) ??
        null,
      saleCourierBranchId: null,
      hqBranchId: null,
      carryTablePresent: true,
      ledgerMismatch: null,
      settlementLoaded: false,
      ...extra,
    });

    // Hisob-kitobsiz qarorda rad etilganlar — qolgan o'qishlar kerak emas
    // (bosqich 5 faqat ruxsatni toraytiradi).
    const pending = orders.filter((order) => {
      const ctx = buildContext(order);
      if (!evaluateRollbackEligibility(ctx).allowed) {
        result.set(String(order.id), ctx);
        return false;
      }
      return true;
    });
    if (!pending.length) return result;
    const pendingIds = pending.map((order) => String(order.id));

    // WX-6 — identity (market / kuryer) javob bermasa endpoint 503 beradi;
    // ro'yxat maydoni ham «ruxsat» demasin: sahifaga bitta qat'iy probe.
    const marketIds = [
      ...new Set(
        pending
          .map((order) => String(order.market_id ?? '').trim())
          .filter(Boolean),
      ),
    ];
    if (marketIds.length) {
      try {
        await this.lookup.getMarketsByIds(marketIds, { strict: true });
      } catch {
        unavailable(
          "Market ma'lumotini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        );
      }
    }

    // ── 2-bosqich: hisob-kitob va daftar (faqat o'tganlar uchun) ───────────
    const onlyOne = pending.length === 1;
    const rows: OrderSettlement[] = onlyOne
      ? await this.orderSettlementRepo
          .findOne({
            where: { order_id: pendingIds[0], isDeleted: false, kind: 'sale' },
          })
          .then((row) => (row ? [row] : []))
      : await this.orderSettlementRepo.find({
          where: { order_id: In(pendingIds), isDeleted: false },
        });
    const saleByOrder = new Map<string, OrderSettlement>();
    for (const row of rows ?? []) {
      if (row.kind === 'sale' || (onlyOne && !row.kind)) {
        saleByOrder.set(String(row.order_id ?? pendingIds[0]), row);
      }
    }
    for (const orderId of pendingIds) {
      opts.saleRows?.set(orderId, saleByOrder.get(orderId) ?? null);
    }

    const extraOrderIds = pending
      .filter((order) => Number(order.extra_cost ?? 0) > 0)
      .map((order) => String(order.id));
    const approvals = extraOrderIds.length
      ? await this.extraCostApprovalRepo.find({
          where: {
            order_id: In(extraOrderIds),
            status: 'approved',
            mode: 'deferred',
            isDeleted: false,
          },
          order: { id: 'ASC' },
        })
      : [];
    const approvalsByOrder = new Map<string, OrderExtraCostApproval[]>();
    for (const approval of approvals ?? []) {
      const key = String(approval.order_id ?? pendingIds[0]);
      approvalsByOrder.set(key, [
        ...(approvalsByOrder.get(key) ?? []),
        approval,
      ]);
    }
    // Bitta buyurtma: E qatorlari (sotuv qatoridan tashqari) alohida.
    const extraSettlementRows: OrderSettlement[] =
      onlyOne && approvals?.length
        ? await this.orderSettlementRepo.find({
            where: {
              order_id: pendingIds[0],
              isDeleted: false,
              extra_cost_approval_id: In(
                approvals.map((row) => String(row.id)),
              ),
            },
          })
        : [];

    /** Buyurtmaning tasdiqlangan kechiktirilgan E so'rovlari va qatorlari. */
    const deferredRowsOf = (orderId: string) => {
      const orderApprovals = approvalsByOrder.get(orderId) ?? [];
      const extraRows = orderApprovals.length
        ? (onlyOne ? extraSettlementRows : (rows ?? [])).filter(
            (row) =>
              (onlyOne || String(row.order_id) === orderId) &&
              orderApprovals.some(
                (approval) =>
                  String(approval.id) ===
                  String(row.extra_cost_approval_id ?? ''),
              ),
          )
        : [];
      return { orderApprovals, extraRows };
    };
    // (ega 2026-12-23) Ishlatilgan E zanjiri — kuryer qarzi yoziladigan
    // kuryerlar: ularning ham filiali va qoldig'i o'qiladi (shart
    // `deferredChainDebitBlocker`, endpoint bilan AYNI).
    const chainDebitCouriers = new Set<string>();
    for (const orderId of pendingIds) {
      const { orderApprovals, extraRows } = deferredRowsOf(orderId);
      if (!orderApprovals.length) continue;
      try {
        const plan = this.planDeferredExtraCostRows(orderApprovals, extraRows);
        for (const debit of plan.courierDebits) {
          chainDebitCouriers.add(debit.courierId);
        }
      } catch {
        // Rad sababi pastda (`rollbackLedgerMismatch`) qaytadi.
      }
    }

    // D1 / D2 — kuryer krediti: sotuv kuryerining hozirgi filiali, HQ, jadval.
    const creditsCourierOf = (sale: OrderSettlement | null): boolean =>
      !isCourier &&
      Boolean(sale) &&
      Boolean(this.normalizeCourierId(sale?.courier_id)) &&
      (isRemittedSale(sale) ||
        sale?.status === SettlementStatus.BRANCH_SETTLED ||
        sale?.status === SettlementStatus.MARKET_SETTLED ||
        Boolean(sale?.market_paid_by_branch_at) ||
        (Number(sale?.market_paid_by_branch_amount ?? 0) || 0) !== 0);
    const saleCouriers = new Set<string>();
    for (const orderId of pendingIds) {
      const sale = saleByOrder.get(orderId) ?? null;
      if (creditsCourierOf(sale)) {
        saleCouriers.add(this.normalizeCourierId(sale?.courier_id));
      }
    }
    const carryCouriers = new Set([...saleCouriers, ...chainDebitCouriers]);
    const saleBranch = await branchOf(carryCouriers);
    let hqBranchId: string | null = null;
    let carryTablePresent = true;
    if (carryCouriers.size) {
      hqBranchId =
        String((await this.lookup.getHqBranchId()) ?? '').trim() || null;
      if (!hqBranchId) {
        unavailable(
          "Bosh ofis filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        );
      }
      carryTablePresent = await this.isSettlementCarryTablePresent();
    }

    // A-F8 — kuryerning hozirgi `courier_to_branch` qoldig'i (boshqa filialga
    // tegishli musbat qoldiq bo'lsa kredit yozilmaydi — endpoint bilan AYNI).
    const courierCarry = new Map<
      string,
      { branchId: string | null; amount: number }
    >();
    if (carryCouriers.size && carryTablePresent) {
      const carries = await this.dataSource
        .getRepository(OrderSettlementCarry)
        .find({
          where: {
            level: 'courier_to_branch',
            party_id: In([...carryCouriers]),
          },
        });
      for (const carry of carries ?? []) {
        courierCarry.set(String(carry.party_id), {
          branchId: carry.branch_id ? String(carry.branch_id) : null,
          amount: Number(carry.amount ?? 0) || 0,
        });
      }
    }

    // B-3 — migratsiya 246 konvertatsiyasi izidagi qatorlar.
    const convertedSaleIds = await this.convertedSettlementIds246(
      [...saleByOrder.values()].map((row) => String(row.id)),
    );

    // A-F5 — snapshot'siz (courier_share NULL) tariflar: viloyat bo'yicha
    // bitta so'rov. Allaqachon rad etilganlar uchun hisoblanmaydi.
    const preContext = (order: (typeof pending)[number]) => {
      const orderId = String(order.id);
      const sale = saleByOrder.get(orderId) ?? null;
      const saleCourier = this.normalizeCourierId(sale?.courier_id);
      const carry = saleCourier ? courierCarry.get(saleCourier) : undefined;
      return buildContext(order, {
        sale: sale
          ? {
              status: String(sale.status),
              courier_id: sale.courier_id ?? null,
              branch_id: sale.branch_id ?? null,
              courier_amount: sale.courier_amount,
              market_paid_by_branch_at: sale.market_paid_by_branch_at ?? null,
              market_paid_by_branch_amount: sale.market_paid_by_branch_amount,
            }
          : null,
        saleCourierBranchId: saleCourier
          ? (saleBranch.get(saleCourier) ?? null)
          : null,
        saleCourierCarryBranchId: carry?.branchId ?? null,
        saleCourierCarryAmount: carry?.amount ?? 0,
        conversionTraced: sale ? convertedSaleIds.has(String(sale.id)) : false,
        hqBranchId,
        carryTablePresent,
        ledgerMismatch: null,
        settlementLoaded: true,
      });
    };
    const contextsBeforeLedger = new Map(
      pending.map((order) => [String(order.id), preContext(order)]),
    );
    const needsLedger = pending.filter(
      (order) =>
        evaluateRollbackEligibility(contextsBeforeLedger.get(String(order.id))!)
          .allowed,
    );
    const tariffs = await this.rollbackCourierTariffs(
      needsLedger.filter((order) => {
        const sale = saleByOrder.get(String(order.id)) ?? null;
        return order.courier_share == null && creditsCourierOf(sale);
      }),
      saleByOrder,
    );

    for (const order of pending) {
      const orderId = String(order.id);
      const ctxBefore = contextsBeforeLedger.get(orderId)!;
      if (!needsLedger.includes(order)) {
        result.set(orderId, ctxBefore);
        continue;
      }
      const sale = saleByOrder.get(orderId) ?? null;
      const { orderApprovals, extraRows } = deferredRowsOf(orderId);
      opts.deferredRows?.set(orderId, { approvals: orderApprovals, extraRows });
      const creditsCourier = creditsCourierOf(sale);
      const ledgerMismatch = this.rollbackLedgerMismatch({
        order,
        sale,
        approvals: orderApprovals,
        extraRows,
        isSuperAdmin,
        creditsCourier,
        courierTariff: tariffs.get(orderId),
      });
      const deferredChainBlocker = this.rollbackDeferredChainBlocker(
        orderApprovals,
        extraRows,
        {
          courierBranch: saleBranch,
          courierCarry,
          hqBranchId,
          carryTablePresent,
        },
      );
      result.set(orderId, {
        ...ctxBefore,
        ledgerMismatch,
        deferredChainBlocker,
      });
    }
    return result;
  }

  /**
   * B-3 — migratsiya 246 konvertatsiyasi izida (`settlement_row`) turgan
   * sotuv qatorlari. Jadval yo'q — bo'sh to'plam.
   */
  private async convertedSettlementIds246(
    settlementIds: string[],
  ): Promise<Set<string>> {
    const out = new Set<string>();
    const ids = settlementIds.filter((id) => /^\d{1,18}$/.test(id));
    if (!ids.length) return out;
    const schema = this.dataSource.getMetadata(OrderSettlement).schema;
    const table = schema
      ? `"${schema}"."order_settlement_246_conversion"`
      : `"order_settlement_246_conversion"`;
    const [row] = await this.dataSource.query<
      Array<{ table_name: string | null }>
    >(`SELECT to_regclass($1)::text AS table_name`, [table]);
    if (!row?.table_name) return out;
    const traced = await this.dataSource.query<
      Array<{ settlement_id: string | number }>
    >(
      `SELECT DISTINCT "settlement_id" FROM ${table}
        WHERE "kind" = 'settlement_row' AND "settlement_id" = ANY($1::bigint[])`,
      [ids],
    );
    for (const item of traced ?? []) out.add(String(item.settlement_id));
    return out;
  }

  /**
   * A-F5 — snapshot'siz buyurtmalar uchun kuryer tarifi: viloyat bo'yicha
   * guruhlab, har guruhga bitta `identity.courier.find_by_ids` (qat'iy).
   */
  private async rollbackCourierTariffs(
    orders: Array<{ id: string; region_id?: string | null }>,
    saleByOrder: Map<string, OrderSettlement>,
  ): Promise<
    Map<string, { tariff_center?: number; tariff_home?: number } | undefined>
  > {
    const out = new Map<
      string,
      { tariff_center?: number; tariff_home?: number } | undefined
    >();
    const byRegion = new Map<
      string,
      Array<{ orderId: string; courierId: string }>
    >();
    for (const order of orders) {
      const courierId = this.normalizeCourierId(
        saleByOrder.get(String(order.id))?.courier_id,
      );
      if (!courierId) continue;
      const region = String(order.region_id ?? '').trim();
      byRegion.set(region, [
        ...(byRegion.get(region) ?? []),
        { orderId: String(order.id), courierId },
      ]);
    }
    // Z-1 — viloyatlar parallel (sahifa 1.5 s chegarasiga sig'sin).
    await Promise.all(
      [...byRegion].map(async ([region, items]) => {
        let couriers: Array<{
          id: string;
          tariff_center?: number;
          tariff_home?: number;
        }>;
        try {
          couriers = await this.lookup.getCouriersByIds(
            [...new Set(items.map((item) => item.courierId))],
            { region_id: region || null, strict: true },
          );
        } catch {
          throw new RpcException({
            statusCode: 503,
            message:
              "Kuryer tarifini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
          });
        }
        const byId = new Map(couriers.map((c) => [String(c.id), c]));
        for (const item of items) {
          out.set(item.orderId, byId.get(item.courierId));
        }
      }),
    );
    return out;
  }

  /**
   * RPC `order.rollback_eligibility` — id lar bo'yicha (≤ 200). Buyurtmalar
   * bitta so'rov bilan o'qiladi; topilmagani javobda yo'q.
   */
  async rollbackEligibilityForIds(
    orderIds: unknown,
    requester: {
      id: string;
      roles?: string[];
      branch_id?: string | null;
    } | null,
  ) {
    const ids = [
      ...new Set(
        (Array.isArray(orderIds) ? orderIds : [])
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d{1,18}$/.test(id)),
      ),
    ];
    if (ids.length > 200) {
      this.badRequest("order_ids ro'yxati juda uzun (≤ 200)");
    }
    if (!requester?.id || !ids.length) {
      return successRes({ items: [] }, 200, 'Rollback eligibility');
    }
    const orders = await this.orderRepo.find({
      where: { id: In(ids), isDeleted: false },
    });
    // Xato yutilmaydi — gateway `rollback: null` (noma'lum) qo'yadi.
    const contexts = await this.loadRollbackContexts(orders, requester);
    return successRes(
      {
        items: orders.map((order) => {
          const ctx = contexts.get(String(order.id));
          const decision = ctx ? evaluateRollbackEligibility(ctx) : null;
          return {
            order_id: String(order.id),
            allowed: decision?.allowed ?? false,
            code: decision?.code ?? null,
            message: decision?.message ?? null,
          };
        }),
      },
      200,
      'Rollback eligibility',
    );
  }

  /**
   * (ega 2026-12-23) Ishlatilgan E zanjiri uchun kuryer qarzini yozib
   * bo'lmasa — sabab (`deferredChainDebitBlocker`, endpointdagi
   * `prepareDeferredChainDebits` bilan AYNI shartlar); `null` — to'siq yo'q
   * yoki reja o'zi xato (u `rollbackLedgerMismatch` da). Alohida maydon:
   * bu holatda superadmin ham qaytara olmaydi — hamma rolga
   * CORRECTION_REQUIRED (`evaluateRollbackEligibility`).
   */
  private rollbackDeferredChainBlocker(
    approvals: OrderExtraCostApproval[],
    extraRows: OrderSettlement[],
    check: {
      courierBranch: Map<string, string | null>;
      courierCarry: Map<string, { branchId: string | null; amount: number }>;
      hqBranchId: string | null;
      carryTablePresent: boolean;
    },
  ): string | null {
    if (!approvals.length) return null;
    let plan: DeferredExtraCostRowPlan;
    try {
      plan = this.planDeferredExtraCostRows(approvals, extraRows);
    } catch {
      return null;
    }
    if (!plan.courierDebits.length) return null;
    return deferredChainDebitBlocker({
      debits: plan.courierDebits,
      courierBranchOf: (id) => check.courierBranch.get(id) ?? null,
      courierCarryOf: (id) => check.courierCarry.get(id) ?? null,
      hqBranchId: check.hqBranchId,
      carryTablePresent: check.carryTablePresent,
    });
  }

  /**
   * Daftar ↔ kassa moslik xatosi (endpoint bilan AYNI hisob):
   *  • kechiktirilgan E rejasi (`planDeferredExtraCostRows`) 400 bersa;
   *  • kuryerga kredit yoziladigan yo'lda (M6 / D1 / D2) kuryer kassasi
   *    qaytimi qator `courier_amount` (+ zanjir) ga teng bo'lmasa.
   * `null` — mos.
   */
  private rollbackLedgerMismatch(params: {
    order: Parameters<OrderLifecycleService['loadRollbackContexts']>[0][number];
    sale: OrderSettlement | null;
    approvals: OrderExtraCostApproval[];
    extraRows: OrderSettlement[];
    isSuperAdmin: boolean;
    creditsCourier: boolean;
    /** A-F5 — oldindan (batch) o'qilgan tarif; `undefined` — o'qilmagan. */
    courierTariff?: { tariff_center?: number; tariff_home?: number };
  }): string | null {
    const { order, sale, approvals, extraRows, isSuperAdmin, creditsCourier } =
      params;
    if (approvals.length) {
      try {
        this.planDeferredExtraCostRows(approvals, extraRows);
      } catch (error) {
        return this.rpcMessageOf(error);
      }
    }
    if (!creditsCourier || !sale) return null;
    const saleCourierId = this.normalizeCourierId(sale.courier_id);
    const originalStatus = order.status;
    const reverseSale =
      [Order_status.SOLD, Order_status.PAID].includes(originalStatus) ||
      (originalStatus === Order_status.PARTLY_PAID && isSuperAdmin);
    const extraCostAmount = [
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
      Order_status.CANCELLED,
      Order_status.CLOSED,
    ].includes(originalStatus)
      ? this.orderExtraCosts(order).total
      : 0;
    const snapshot = approvals.length
      ? approvals[approvals.length - 1].deferred_snapshot
      : null;
    const extraCostParty =
      extraCostAmount > 0
        ? approvals.length
          ? snapshot?.charged_cashbox_type &&
            this.numericActorId(snapshot?.charged_user_id)
            ? {
                user_id: this.numericActorId(
                  snapshot.charged_user_id,
                ) as string,
                cashbox_type: snapshot.charged_cashbox_type as Cashbox_type,
              }
            : null
          : { user_id: saleCourierId, cashbox_type: Cashbox_type.FOR_COURIER }
        : null;
    const saleMarketPaidAmount = reverseSale
      ? Math.max(Number(order.sale_market_paid_amount ?? 0) || 0, 0)
      : 0;
    let courierShare: number;
    if (order.courier_share != null) {
      courierShare = Number(order.courier_share);
    } else {
      const courier = params.courierTariff;
      courierShare = resolveOrderTariff({
        snapshot: order.courier_tariff,
        isCenter: order.where_deliver === Where_deliver.CENTER,
        centerTariff: courier?.tariff_center,
        homeTariff: courier?.tariff_home,
      });
    }
    const delta = computeRollbackCourierCashboxDelta({
      reverseSale,
      saleCollectible:
        order.sale_collectible_amount != null
          ? Number(order.sale_collectible_amount)
          : Number(order.total_price ?? 0),
      courierShare,
      extraCostRefund:
        extraCostParty?.cashbox_type === Cashbox_type.FOR_COURIER &&
        extraCostParty.user_id === saleCourierId
          ? extraCostAmount
          : 0,
      marketPaidRefund: saleMarketPaidAmount,
    });
    const chainCourier = extraRows
      .filter(
        (row) =>
          row.kind === 'extra_cost_chain' &&
          String(row.courier_id ?? '') === saleCourierId,
      )
      .reduce((sum, row) => sum + (Number(row.courier_amount) || 0), 0);
    const credit = Number(sale.courier_amount ?? 0) || 0;
    if (toTiyin(delta) !== -toTiyin(credit + chainCourier)) {
      return (
        'Kuryer hisob-kitob qatori sotuv summalariga mos kelmaydi ' +
        `(qator: ${Math.round(credit * 100) / 100}, kassa qaytimi: ${-delta}) — ` +
        'rollback kuryer daftarini buzadi, bajarilmadi. Buxgalteriya tuzatishi kerak'
      );
    }
    return null;
  }

  /**
   * WX-5 — rollback kassasi: yo'q — `null` (chaqiruvchi 404 beradi), finance
   * javob bermasa — 503 (ro'yxat maydoni «ruxsat» degan holatda kodsiz 404
   * «kassa topilmadi» chiqmasin).
   */
  private async rollbackCashbox(userId: string, cashboxType: Cashbox_type) {
    try {
      return (
        (await this.lookup.getCashboxByUserStrict(userId, cashboxType)) ?? null
      );
    } catch {
      throw new RpcException({
        statusCode: 503,
        message:
          "Kassa ma'lumotini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
  }

  /** A-F7 / B-2 — «holat o'zgargan» 400 — mashina o'qiydigan kod bilan. */
  private rollbackStateChanged(message: string): never {
    throw new RpcException({
      statusCode: 400,
      code: ORDER_ROLLBACK_ERROR_CODES.STATE_CHANGED,
      message,
    });
  }

  /** B-2 — sotuv qatori qaror suratidan beri o'zgarmaganmi (null ≡ null). */
  private sameSaleSnapshot(
    before: OrderSettlement | null | undefined,
    after: OrderSettlement | null | undefined,
  ): boolean {
    if (!before || !after) return !before && !after;
    const same = (
      a: string | number | null | undefined,
      b: string | number | null | undefined,
    ) => String(a ?? '').trim() === String(b ?? '').trim();
    return (
      String(before.id) === String(after.id) &&
      same(before.status, after.status) &&
      same(before.courier_id, after.courier_id) &&
      same(before.branch_id, after.branch_id) &&
      toTiyin(before.courier_amount) === toTiyin(after.courier_amount) &&
      toTiyin(before.branch_amount) === toTiyin(after.branch_amount) &&
      toTiyin(before.market_amount) === toTiyin(after.market_amount) &&
      toTiyin(before.market_paid_by_branch_amount) ===
        toTiyin(after.market_paid_by_branch_amount) &&
      Boolean(before.market_paid_by_branch_at) ===
        Boolean(after.market_paid_by_branch_at)
    );
  }

  private rpcMessageOf(error: unknown): string {
    if (error instanceof RpcException) {
      const payload = error.getError() as { message?: unknown } | string;
      if (typeof payload === 'string') return payload;
      if (payload && typeof payload.message === 'string')
        return payload.message;
    }
    return (error as Error)?.message ?? String(error);
  }

  private async loadDeferredExtraCostRollbackState(
    order: Pick<Order, 'id' | 'extra_cost'>,
    /**
     * WX-1 — qaror o'qigan E tasdiqlari / qatorlari: qayta o'qilgani bilan
     * (id:status) farq qilsa — STATE_CHANGED (rejalashtirish kodsiz 400
     * bermasin).
     */
    decided: {
      approvals: OrderExtraCostApproval[];
      extraRows: OrderSettlement[];
    } | null = null,
  ): Promise<{
    approvals: OrderExtraCostApproval[];
    extraRows: OrderSettlement[];
    party: { user_id: string; cashbox_type: Cashbox_type } | null;
    plan: DeferredExtraCostRowPlan;
  }> {
    const empty = {
      approvals: [] as OrderExtraCostApproval[],
      extraRows: [] as OrderSettlement[],
      party: null,
      plan: {
        consumedMarketRows: [],
        consumedChainRows: [],
        courierDebits: [],
        branchDebits: [],
      } as DeferredExtraCostRowPlan,
    };
    const signature = (
      approvals: OrderExtraCostApproval[],
      extraRows: OrderSettlement[],
    ) =>
      [
        ...approvals.map((row) => `a${String(row.id)}:${String(row.status)}`),
        ...extraRows.map((row) => `s${String(row.id)}:${String(row.status)}`),
      ]
        .sort()
        .join(',');
    const assertUnchanged = (
      approvals: OrderExtraCostApproval[],
      extraRows: OrderSettlement[],
    ) => {
      if (
        decided &&
        signature(approvals, extraRows) !==
          signature(decided.approvals, decided.extraRows)
      ) {
        this.rollbackStateChanged(
          "Rollback holati o'zgargan (qo'shimcha xarajat hisob-kitobi shu orada yangilangan) — qayta urinib ko'ring",
        );
      }
    };
    if (!(Number(order.extra_cost ?? 0) > 0)) return empty;
    const approvals = await this.extraCostApprovalRepo.find({
      where: {
        order_id: String(order.id),
        status: 'approved',
        mode: 'deferred',
        isDeleted: false,
      },
      order: { id: 'ASC' },
    });
    if (!approvals?.length) {
      assertUnchanged([], []);
      return empty;
    }
    const extraRows = await this.orderSettlementRepo.find({
      where: {
        order_id: String(order.id),
        isDeleted: false,
        extra_cost_approval_id: In(approvals.map((row) => String(row.id))),
      },
    });
    assertUnchanged(approvals, extraRows ?? []);
    const plan = this.planDeferredExtraCostRows(approvals, extraRows ?? []);
    const snapshot = approvals[approvals.length - 1].deferred_snapshot;
    const chargedUserId = this.numericActorId(snapshot?.charged_user_id);
    const party =
      snapshot?.charged_cashbox_type && chargedUserId
        ? {
            user_id: chargedUserId,
            cashbox_type: snapshot.charged_cashbox_type as Cashbox_type,
          }
        : null;
    return { approvals, extraRows: extraRows ?? [], party, plan };
  }

  /**
   * (SPEC v2 §5) Tasdiqlangan E qatorlarini rollback qanday qaytaradi:
   *   • boshlang'ich holatidagi qator (zanjir — snapshot; market —
   *     BRANCH_SETTLED) — o'chiriladi (`resetSettlementOnRollback`);
   *   • market qatori boshqa buyurtmaning HQ→market FIFO'sida ishlatilgan
   *     (MARKET_SETTLED) — JOYIDA qoladi (o'chirilsa market daftari E ga
   *     buzilardi, `retreatSettlement` esa kredit qatorni hech qachon qayta
   *     ochmaydi), o'rniga +E kompensatsiya qatori yoziladi
   *     (`consumedMarketRows` → `recordExtraCostMarketReversalRows`): rollback
   *     market kassasiga +E qaytaradi, daftarda esa aynan shu +E ochiq;
   *   • (ega 2026-12-23) zanjir qatori boshlang'ich holatidan o'tgan — E
   *     krediti topshirishda (shu yoki boshqa buyurtmaniki bilan) ishlatilgan.
   *     Qator o'chiriladi, ishlatilgan qismi qoldiqqa teskari yoziladi:
   *     kuryer bo'g'ini — kuryerga −E qarz, filial bo'g'ini — filialga −E
   *     qarz (`deferredChainRowDebits`). Kim bosganidan qat'i nazar (ruxsat
   *     sotuv qatori bo'yicha `evaluateRollbackEligibility` da). Superadmin
   *     kredit yo'lida kuryer qarzi sotuv krediti bilan qo'shiladi
   *     (`remittedCarryCredit`: sotuv + zanjir);
   *   • faqat kutilmagan holat (qator boshlang'ichdan orqada, noma'lum holat
   *     yoki tur, musbat oyoq) — 400, buxgalteriya tuzatishi kerak.
   */
  private planDeferredExtraCostRows(
    approvals: OrderExtraCostApproval[],
    rows: OrderSettlement[],
  ): DeferredExtraCostRowPlan {
    const startById = new Map(
      approvals.map((approval) => [
        String(approval.id),
        String(
          approval.deferred_snapshot?.chain_start_status ??
            SettlementStatus.PENDING,
        ),
      ]),
    );
    const consumedMarketRows: OrderSettlement[] = [];
    const consumedChainRows: OrderSettlement[] = [];
    const debitParts: Array<
      NonNullable<ReturnType<typeof deferredChainRowDebits>>
    > = [];
    const unexpected = () =>
      this.badRequest(
        "Qo'shimcha xarajat hisob-kitob qatori kutilmagan holatda — rollback " +
          'avtomatik bajarilmadi. Buxgalteriya tuzatishi kerak',
      );
    for (const row of rows) {
      const start = startById.get(String(row.extra_cost_approval_id ?? ''));
      const status = String(row.status);
      if (start && row.kind === 'extra_cost_market') {
        if (status === SettlementStatus.BRANCH_SETTLED) continue;
        if (status === SettlementStatus.MARKET_SETTLED) {
          consumedMarketRows.push(row);
          continue;
        }
      } else if (start && row.kind === 'extra_cost_chain') {
        if (status === start) continue;
        const debits = deferredChainRowDebits(row, start);
        if (debits) {
          consumedChainRows.push(row);
          debitParts.push(debits);
          continue;
        }
      }
      unexpected();
    }
    return {
      consumedMarketRows,
      consumedChainRows,
      ...sumDeferredChainLedger(debitParts),
    };
  }

  /**
   * (SPEC v2 §5) Qulf ostida qayta tekshiruv. Buyurtmaning HAMMA
   * (o'chirilmagan) hisob-kitob qatorlari BITTA `SELECT … FOR UPDATE`
   * bilan, `runFifoSettlement` dagi tartibda (`createdAt`, `id`) qulflanadi
   * — sotuv qatori ham, E qatorlari ham (keyingi `resetSettlementOnRollback`
   * yangi qulf so'ramaydi, ya'ni FIFO bilan teskari tartib — deadlock — yo'q).
   * E qatorlari tranzaksiyadan oldingi o'qishdan beri o'zgargan bo'lsa (FIFO
   * shu orada ishlatgan) — 400, hech narsa yozilmaydi.
   */
  private async assertDeferredExtraCostRowsUnchanged(
    tx: EntityManager,
    orderId: string,
    state: {
      approvals: OrderExtraCostApproval[];
      extraRows: OrderSettlement[];
    },
  ): Promise<void> {
    const locked = await tx.getRepository(OrderSettlement).find({
      where: { order_id: String(orderId), isDeleted: false },
      order: { createdAt: 'ASC', id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    const approvalIds = new Set(state.approvals.map((row) => String(row.id)));
    const rows = (locked ?? []).filter((row) =>
      approvalIds.has(String(row.extra_cost_approval_id ?? '')),
    );
    // Qulf ostida yana o'sha qoidalar (o'tmasa — aniq sabab bilan 400).
    this.planDeferredExtraCostRows(state.approvals, rows);
    const signature = (list: OrderSettlement[]) =>
      list
        .map((row) => `${String(row.id)}:${String(row.status)}`)
        .sort()
        .join('|');
    if (signature(rows) !== signature(state.extraRows)) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (qo'shimcha xarajat hisob-kitobi yangilangan) — qayta urinib ko'ring",
      );
    }
  }

  /**
   * (SPEC v2 §5) Boshqa buyurtma FIFO'si ishlatgan market qatori o'rniga
   * +E kompensatsiya qatori: 0 / 0 / +E, BRANCH_SETTLED (HQ→market FIFO uni
   * keyingi to'lovda yopadi), shu so'rov bilan (`UQ_order_settlement_extra_
   * cost_kind` bitta qatorga ruxsat beradi). `resetSettlementOnRollback` dan
   * KEYIN yoziladi (u buni o'chirmasin).
   */
  private async recordExtraCostMarketReversalRows(
    tx: EntityManager,
    rows: OrderSettlement[],
  ): Promise<void> {
    if (!rows.length) return;
    const repo = tx.getRepository(OrderSettlement);
    const now = new Date();
    for (const row of rows) {
      await repo.save(
        repo.create({
          order_id: String(row.order_id),
          kind: 'extra_cost_reversal',
          extra_cost_approval_id: row.extra_cost_approval_id
            ? String(row.extra_cost_approval_id)
            : null,
          courier_id: row.courier_id ? String(row.courier_id) : null,
          branch_id: row.branch_id ? String(row.branch_id) : null,
          market_id: row.market_id ? String(row.market_id) : null,
          courier_amount: 0,
          branch_amount: 0,
          market_amount: -(Number(row.market_amount) || 0),
          status: SettlementStatus.BRANCH_SETTLED,
          courier_to_branch_at: now,
          courier_to_branch_by: null,
          branch_to_hq_at: now,
          branch_to_hq_by: null,
          hq_to_market_at: null,
          hq_to_market_by: null,
          isDeleted: false,
        }),
      );
    }
  }

  /**
   * fix3b (M6) — superadmin kredit yo'lining TRANZAKSIYADAN OLDINGI
   * tekshiruvi. Faqat xavfsiz holat o'tadi, aks holda aniq sabab bilan 400
   * (yoki ma'lumot o'qib bo'lmasa 503); yarim ishlaydigan yo'l yo'q.
   */
  private async prepareRemittedCourierCredit(
    settlement: OrderSettlement | null,
    isSuperAdmin = false,
    opts: {
      /**
       * 2026-11-27 — faqat D2 settled yo'li (superadmin): HQ sotuvi qatori
       * (`branch_id` NULL) — kredit kuryerning HQ qoldig'iga (`branchId: ''`).
       * `hqCourierCreditBlocker` bilan AYNI shartlar.
       */
      allowHq?: boolean;
    } = {},
  ): Promise<RemittedCourierCredit> {
    /**
     * WX-3 — qaror shu shartlarni tekshirgan; bu yerdagi rad = qarordan keyin
     * holat o'zgargan (masalan kuryer boshqa filialga o'tkazilgan). Kod
     * eligibility bilan AYNI: superadmin — CORRECTION_REQUIRED, boshqalar —
     * SUPERADMIN_ONLY (qayta urinish ham shu javobni beradi).
     */
    const deny: (message: string) => never = (message) => {
      throw new RpcException({
        statusCode: 400,
        code: isSuperAdmin
          ? ORDER_ROLLBACK_ERROR_CODES.CORRECTION_REQUIRED
          : ORDER_ROLLBACK_ERROR_CODES.SUPERADMIN_ONLY,
        message,
      });
    };
    const courierId = this.normalizeCourierId(settlement?.courier_id);
    const branchId = String(settlement?.branch_id ?? '').trim();
    const amount = Number(settlement?.courier_amount ?? 0) || 0;
    if (!settlement || !courierId) {
      deny('Kuryer hisob-kitob qatori topilmadi — rollback bajarilmadi');
    }
    // Ega 2026-12-23: manfiy (kredit) qator — kuryer qo'shimcha xarajat
    // kreditini topshiriqda ishlatgan — teskari yozuv qoldiqqa QARZ bo'lib
    // tushadi (`remittedCarryCredit` ishorasi bilan; FIFO manfiy qoldiqni
    // keyingi topshirishda avval yopadi — T6 qarzi kabi). Ilgari bu 400 edi
    // va buyurtmani hech kim qaytara olmasdi.
    if (!branchId && !opts.allowHq) {
      deny(
        "Kuryer to'lovi filialsiz qatorda — rollback mumkin emas (naqd bosh ofisda)",
      );
    }

    const hqBranchId = String((await this.lookup.getHqBranchId()) ?? '').trim();
    if (!hqBranchId) {
      throw new RpcException({
        statusCode: 503,
        message:
          "Bosh ofis filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    if (!branchId) {
      // 2026-11-27 — HQ sotuvi: kuryer hali HQ kuryeri bo'lishi shart (kredit
      // uning keyingi HQ topshirig'ida ishlatiladi).
      if (!(await this.isSettlementCarryTablePresent())) {
        deny(
          "Hisob-kitob qoldig'i jadvali topilmadi — kuryer kreditini yozib bo'lmaydi, " +
            'rollback bajarilmadi',
        );
      }
      let hqAssignment: { branch_id?: string | null } | null;
      try {
        hqAssignment =
          await this.lookup.getBranchAssignmentByUserStrict(courierId);
      } catch {
        throw new RpcException({
          statusCode: 503,
          message:
            "Kuryer filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        });
      }
      if (String(hqAssignment?.branch_id ?? '').trim() !== hqBranchId) {
        deny(
          'Kuryer endi bosh ofis kuryeri emas — bosh ofisga topshirilgan summani ' +
            "uning hisobiga o'tkazib bo'lmaydi, rollback bajarilmadi",
        );
      }
      return {
        courierId,
        branchId: '',
        amount: toTiyin(amount) / 100,
        status: settlement.status,
      };
    }
    if (branchId === hqBranchId) {
      // HQ qatorida kuryer naqdi MAIN'da; qoldiq esa filial kuryeri deb
      // yozilib, moliyaviy balansni og'dirardi.
      deny(
        "Bu qator bosh ofisga yozilgan — kuryer kreditini avtomatik yozib bo'lmaydi, " +
          'rollback bajarilmadi',
      );
    }

    if (!(await this.isSettlementCarryTablePresent())) {
      deny(
        "Hisob-kitob qoldig'i jadvali topilmadi — kuryer kreditini yozib bo'lmaydi, " +
          'rollback bajarilmadi',
      );
    }

    // Kredit AYNAN o'sha filialda sarflanishi kerak: kuryer keyingi pulni o'z
    // filialiga topshiradi, topshirilgan naqd esa shu qator filialida turibdi.
    let assignment: { branch_id?: string | null } | null;
    try {
      assignment = await this.lookup.getBranchAssignmentByUserStrict(courierId);
    } catch {
      throw new RpcException({
        statusCode: 503,
        message:
          "Kuryer filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    if (String(assignment?.branch_id ?? '').trim() !== branchId) {
      deny(
        'Kuryer endi boshqa filialda (yoki filialga biriktirilmagan) — topshirilgan ' +
          "summani uning hisobiga o'tkazib bo'lmaydi, rollback bajarilmadi",
      );
    }

    return {
      courierId,
      branchId,
      amount: toTiyin(amount) / 100,
      status: settlement.status,
    };
  }

  /** `order_settlement_carry` jadvali bormi (migratsiya ishlaganmi). */
  private async isSettlementCarryTablePresent(): Promise<boolean> {
    try {
      const schema =
        (this.dataSource.options as { schema?: string } | undefined)?.schema ||
        'public';
      const rows: Array<{ t: string | null }> = await this.dataSource.query(
        'SELECT to_regclass($1) AS t',
        [`${schema}.order_settlement_carry`],
      );
      return Boolean(rows?.[0]?.t);
    } catch {
      return false;
    }
  }

  /**
   * fix3b (M6) — kuryer kreditini rollback tranzaksiyasi ICHIDA yozish.
   *
   * Qulf tartibi `runFifoSettlement` bilan mos: avval qoldiq qatori
   * (`INSERT … ON CONFLICT DO NOTHING` + `pessimistic_write`), keyin
   * settlement qatori. Ikkala qoldiq qulflanadi:
   *   • kuryer (`courier_to_branch`) — kuryerning parallel to'lovi shu
   *     qoldiqni o'qib-yozadi, ikkalasi navbatga turadi;
   *   • filial (`branch_to_hq`) — filial → HQ FIFO aynan shu COURIER_SETTLED
   *     qatorni BRANCH_SETTLED qilishi mumkin; u ham shu qulfni oladi, ya'ni
   *     yo u avval tugaydi (qator HQ'ga yetgan → pastda rad), yo bu rollback
   *     commit bo'lgach o'chirilgan qatorni ko'rmaydi.
   * Qulf ostida qator qayta o'qiladi: holati yoki summasi o'zgargan bo'lsa
   * 400, hech narsa yozilmaydi (tranzaksiya qaytadi).
   */
  private async creditRemittedCourierCarry(
    tx: EntityManager,
    orderId: string,
    credit: RemittedCourierCredit,
  ): Promise<void> {
    const carryRepo = tx.getRepository(OrderSettlementCarry);
    // Kechiktirilgan E yo'lida qoldiqlar allaqachon qulflangan (shu
    // tranzaksiyada qayta qulf — no-op).
    const courierCarry = await this.lockRemittedCourierCarries(tx, credit);

    // (SPEC v2) Faqat sotuv qatori — E qatorlari kredit beradigan qator emas.
    const row = await tx.getRepository(OrderSettlement).findOne({
      where: { order_id: String(orderId), isDeleted: false, kind: 'sale' },
      lock: { mode: 'pessimistic_write' },
    });
    if (row && this.isSettledToHq(row.status)) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (buyurtma summasi shu orada bosh ofisga to'langan) — qayta urinib ko'ring",
      );
    }
    // 63HO6cBU (PR-C) — market ulushini filial o'z kassasidan to'lagan qator:
    // pul marketga ketgan, buyurtmani qaytarish daftarni buzadi.
    if (
      row?.market_paid_by_branch_at ||
      (Number(row?.market_paid_by_branch_amount ?? 0) || 0) !== 0
    ) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (buyurtmaning market ulushi shu orada filial kassasidan to'langan) — qayta urinib ko'ring",
      );
    }
    if (
      !row ||
      row.status !== credit.status ||
      this.normalizeCourierId(row.courier_id) !== credit.courierId ||
      String(row.branch_id ?? '').trim() !== credit.branchId ||
      toTiyin(row.courier_amount) !== toTiyin(credit.amount)
    ) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (hisob-kitob qatori yangilangan) — qayta urinib ko'ring",
      );
    }
    if (!courierCarry) {
      this.badRequest(
        "Kuryer qoldig'i qatorini qulflab bo'lmadi — rollback bajarilmadi",
      );
    }

    const existingAmount = Number(courierCarry.amount ?? 0) || 0;
    const existingBranchId = String(courierCarry.branch_id ?? '').trim();
    // Boshqa filialga yozilgan NOLDAN FARQLI qoldiq — musbat (topshirilgan
    // ortiqcha) ham, MANFIY (T6 qarzi) ham — bu kredit bilan aralashmaydi:
    // `branch_id` almashsa qarz boshqa filialga «ko'chib» yo'qolardi.
    if (toTiyin(existingAmount) !== 0 && existingBranchId !== credit.branchId) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (kuryerda shu orada boshqa filialga tegishli qoldiq paydo bo'lgan) — qayta urinib ko'ring",
      );
    }
    // ⚠️ Audit 2026-11-22 (critical): ilgari `Math.max(qoldiq, 0) + kredit` —
    // manfiy qoldiq (T6-BE-3: to'lov qaytarilgandagi kuryer QARZI, FIFO uni
    // ataylab saqlaydi — `runFifoSettlement`) nolga tushib, qarz daftardan
    // izsiz yo'qolardi. Qoldiq + kredit — ishorasi bilan.
    await carryRepo.update(
      { id: courierCarry.id },
      {
        amount:
          (toTiyin(existingAmount) + toTiyin(remittedCarryCredit(credit))) /
          100,
        branch_id: credit.branchId,
      },
    );
  }

  /**
   * D2 (2026-11-19) — superadmin HQ'ga o'tgan / market to'langan / filial
   * marketga to'lagan sotuv qatorini qaytarganda daftar teskarisi (naqd
   * ko'chmaydi, faqat qoldiqlar):
   *  • filial krediti (`branch_to_hq` +=) — filial shu qator bo'yicha AMALDA
   *    bergan pul: BRANCH/MARKET_SETTLED — `branch_amount` (HQ'ga to'lagani +
   *    marketga to'lagan P); COURIER_SETTLED + filial to'lagan — faqat P;
   *  • market debeti (`hq_to_market` +=, «market oldindan olgan») — market AMALDA olgan pul:
   *    MARKET_SETTLED — `market_amount` (HQ'dan + filialdan P); aks holda P;
   *  • kuryer krediti — M6 bilan bir xil (`courier_to_branch` +=).
   * HQ neti: −filial krediti (HQ olgan `branch_amount − P`) + market debeti
   * (HQ to'lagan `market_amount − P`) = 0 ga qaytadi.
   */
  private planSettledRollbackLedger(
    sale: OrderSettlement,
  ): SettledRollbackLedger {
    const status = sale.status;
    const paidByBranch = toTiyin(sale.market_paid_by_branch_amount ?? 0);
    const reachedHq =
      status === SettlementStatus.BRANCH_SETTLED ||
      status === SettlementStatus.MARKET_SETTLED;
    const branchId = String(sale.branch_id ?? '').trim();
    const marketId = String(sale.market_id ?? '').trim();
    /**
     * 2026-11-27 — HQ sotuvi (`branch_id` NULL): filial bo'g'ini yo'q, naqd
     * kuryerdan (yoki HQ menejeri sotuvida — to'g'ridan-to'g'ri) HQ'ga
     * tushgan. Filialga kredit YO'Q; HQ olgan summa kuryer kreditida
     * (`courier_to_branch`, `branch_id` NULL) qaytadi. HQ neti:
     * −kuryer krediti (HQ olgan `courier_amount`) + market debeti (HQ
     * to'lagan `market_amount`) = sotuvdagi foydaning teskarisi.
     */
    if (!branchId && paidByBranch !== 0) {
      this.badRequest(
        "Bosh ofis sotuvi qatorida filial to'lovi yozilgan — daftarni avtomatik teskari yozib bo'lmaydi",
      );
    }
    const branchCreditTiyin = !branchId
      ? 0
      : reachedHq
        ? toTiyin(sale.branch_amount ?? 0)
        : paidByBranch;
    const marketDebitTiyin =
      status === SettlementStatus.MARKET_SETTLED
        ? toTiyin(sale.market_amount ?? 0)
        : paidByBranch;
    if (marketDebitTiyin !== 0 && !marketId) {
      this.badRequest(
        "Hisob-kitob qatorida market yo'q — market debetini yozib bo'lmaydi",
      );
    }
    return {
      status,
      branchId,
      marketId,
      branchCredit: branchCreditTiyin / 100,
      marketDebit: marketDebitTiyin / 100,
      snapshot: {
        courier_amount: toTiyin(sale.courier_amount ?? 0),
        branch_amount: toTiyin(sale.branch_amount ?? 0),
        market_amount: toTiyin(sale.market_amount ?? 0),
        market_paid_by_branch_amount: paidByBranch,
      },
    };
  }

  /**
   * D2 — daftar teskarisini tranzaksiya ICHIDA yozish. Qulf tartibi FIFO
   * (`runFifoSettlement`) va M6 bilan mos: avval qoldiq qatorlari
   * (`courier_to_branch` → `branch_to_hq` → `hq_to_market`), keyin sotuv
   * qatori. Hech bir FIFO ikki qoldiqni qulflamaydi — sikl yo'q. Qulf
   * ostida qator qayta o'qiladi: holati yoki summalari o'zgargan bo'lsa 400,
   * hech narsa yozilmaydi.
   */
  private async creditSettledRollbackLedger(
    tx: EntityManager,
    orderId: string,
    plan: SettledRollbackLedger,
    courierCredit: RemittedCourierCredit | null,
  ): Promise<void> {
    const carryRepo = tx.getRepository(OrderSettlementCarry);
    let courierCarry: OrderSettlementCarry | null = null;
    if (courierCredit) {
      if (courierCredit.branchId !== plan.branchId) {
        this.rollbackStateChanged(
          "Rollback holati o'zgargan (kuryer filiali shu orada o'zgargan) — qayta urinib ko'ring",
        );
      }
      courierCarry = await this.lockRemittedCourierCarries(tx, courierCredit);
      if (!courierCarry) {
        this.badRequest(
          "Kuryer qoldig'i qatorini qulflab bo'lmadi — rollback bajarilmadi",
        );
      }
    }
    const lockCarry = async (
      level: 'branch_to_hq' | 'hq_to_market',
      partyId: string,
    ): Promise<OrderSettlementCarry | null> => {
      await carryRepo
        .createQueryBuilder()
        .insert()
        .values({ level, party_id: partyId, branch_id: null, amount: 0 })
        .orIgnore()
        .execute();
      return carryRepo.findOne({
        where: { level, party_id: partyId },
        lock: { mode: 'pessimistic_write' },
      });
    };
    // 2026-11-27 — HQ sotuvi (`branchId` ''): filial qoldig'i yo'q, qulflanmaydi.
    const branchCarry = plan.branchId
      ? await lockCarry('branch_to_hq', plan.branchId)
      : null;
    const marketCarry =
      plan.marketDebit !== 0
        ? await lockCarry('hq_to_market', plan.marketId)
        : null;
    if (
      (plan.branchId && !branchCarry) ||
      (plan.marketDebit !== 0 && !marketCarry)
    ) {
      this.badRequest(
        "Hisob-kitob qoldig'i qatorini qulflab bo'lmadi — rollback bajarilmadi",
      );
    }

    const row = await tx.getRepository(OrderSettlement).findOne({
      where: { order_id: String(orderId), isDeleted: false, kind: 'sale' },
      lock: { mode: 'pessimistic_write' },
    });
    if (
      !row ||
      row.status !== plan.status ||
      String(row.branch_id ?? '').trim() !== plan.branchId ||
      toTiyin(row.courier_amount ?? 0) !== plan.snapshot.courier_amount ||
      toTiyin(row.branch_amount ?? 0) !== plan.snapshot.branch_amount ||
      toTiyin(row.market_amount ?? 0) !== plan.snapshot.market_amount ||
      toTiyin(row.market_paid_by_branch_amount ?? 0) !==
        plan.snapshot.market_paid_by_branch_amount ||
      (courierCredit &&
        (this.normalizeCourierId(row.courier_id) !== courierCredit.courierId ||
          toTiyin(row.courier_amount) !== toTiyin(courierCredit.amount)))
    ) {
      this.rollbackStateChanged(
        "Rollback holati o'zgargan (hisob-kitob qatori yangilangan) — qayta urinib ko'ring",
      );
    }

    if (courierCredit && courierCarry) {
      const existingAmount = Number(courierCarry.amount ?? 0) || 0;
      const existingBranchId = String(courierCarry.branch_id ?? '').trim();
      // Noldan farqli (musbat yoki manfiy — qarz) boshqa filial qoldig'i —
      // `creditRemittedCourierCarry` bilan AYNI qoida.
      if (
        toTiyin(existingAmount) !== 0 &&
        existingBranchId !== courierCredit.branchId
      ) {
        this.rollbackStateChanged(
          "Rollback holati o'zgargan (kuryerda shu orada boshqa filialga tegishli qoldiq paydo bo'lgan) — qayta urinib ko'ring",
        );
      }
      await carryRepo.update(
        { id: courierCarry.id },
        {
          // Qarz (manfiy qoldiq) saqlanadi: qoldiq + kredit, ishorasi bilan.
          amount:
            (toTiyin(existingAmount) +
              toTiyin(remittedCarryCredit(courierCredit))) /
            100,
          // HQ sotuvi — `null` (HQ kuryeri qoldig'i FIFO'da shunday).
          branch_id: courierCredit.branchId || null,
        },
      );
    }
    if (plan.branchCredit !== 0 && branchCarry) {
      await carryRepo.update(
        { id: branchCarry.id },
        {
          amount:
            (toTiyin(branchCarry.amount ?? 0) + toTiyin(plan.branchCredit)) /
            100,
        },
      );
    }
    if (plan.marketDebit !== 0 && marketCarry) {
      await carryRepo.update(
        { id: marketCarry.id },
        {
          // B-1 — hq_to_market qoldig'i += : musbat qoldiq = HQ marketga
          // OLDINDAN bergan (market oldindan olgan) — keyingi HQ → market
          // FIFO uni avval ishlatadi (`remaining = lump + carry`).
          amount:
            (toTiyin(marketCarry.amount ?? 0) + toTiyin(plan.marketDebit)) /
            100,
        },
      );
    }
  }

  /**
   * fix3b — superadmin kredit yo'lining qoldiq (carry) qulflari:
   * `courier_to_branch` (kuryer) va `branch_to_hq` (filial), `runFifoSettlement`
   * kabi `INSERT … ON CONFLICT DO NOTHING` + `pessimistic_write`. Kuryer
   * qoldig'i qatorini qaytaradi. Shu tranzaksiyada qayta chaqirish xavfsiz.
   */
  private async lockRemittedCourierCarries(
    tx: EntityManager,
    credit: RemittedCourierCredit,
  ): Promise<OrderSettlementCarry | null> {
    const carryRepo = tx.getRepository(OrderSettlementCarry);
    await carryRepo
      .createQueryBuilder()
      .insert()
      .values({
        level: 'courier_to_branch',
        party_id: credit.courierId,
        branch_id: credit.branchId || null,
        amount: 0,
      })
      .orIgnore()
      .execute();
    const courierCarry = await carryRepo.findOne({
      where: { level: 'courier_to_branch', party_id: credit.courierId },
      lock: { mode: 'pessimistic_write' },
    });
    // 2026-11-27 — HQ sotuvi (`branchId` ''): filial qoldig'i yo'q.
    if (!credit.branchId) {
      return courierCarry ?? null;
    }
    await carryRepo
      .createQueryBuilder()
      .insert()
      .values({
        level: 'branch_to_hq',
        party_id: credit.branchId,
        branch_id: null,
        amount: 0,
      })
      .orIgnore()
      .execute();
    await carryRepo.findOne({
      where: { level: 'branch_to_hq', party_id: credit.branchId },
      lock: { mode: 'pessimistic_write' },
    });

    return courierCarry ?? null;
  }

  /**
   * Rollback qoldiq (carry) qulflari — BIR JOYDA, `runFifoSettlement` bilan
   * mos tartibda: hamma qoldiq buyurtmaning hisob-kitob qatorlaridan OLDIN
   * (FIFO ham avval qoldiqni, keyin qatorlarni oladi), darajalar
   * `courier_to_branch` → `branch_to_hq` → `hq_to_market`, har darajada id
   * bo'yicha. FIFO bitta qoldiq qulflaydi, shuning uchun sikl yo'q. Qator
   * yo'q bo'lsa — `INSERT … ON CONFLICT DO NOTHING` (FIFO kabi). Keyingi
   * funksiyalar (`creditRemittedCourierCarry`, `creditSettledRollbackLedger`,
   * `applyDeferredChainDebits`) shu qulfni qayta oladi — no-op.
   */
  private async lockRollbackCarries(
    tx: EntityManager,
    scope: {
      couriers: Array<{ courierId: string; branchId: string }>;
      branchIds: string[];
      marketIds: string[];
    },
  ): Promise<void> {
    const couriers = new Map<string, string>();
    for (const courier of scope.couriers) {
      const id = String(courier.courierId ?? '').trim();
      if (id && !couriers.has(id)) couriers.set(id, courier.branchId);
    }
    const ids = (values: string[]) =>
      [
        ...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean)),
      ].sort(byPartyId);
    const branchIds = ids(scope.branchIds);
    const marketIds = ids(scope.marketIds);
    if (!couriers.size && !branchIds.length && !marketIds.length) return;
    const carryRepo = tx.getRepository(OrderSettlementCarry);
    const lock = async (
      level: 'courier_to_branch' | 'branch_to_hq' | 'hq_to_market',
      partyId: string,
      branchId: string | null,
    ) => {
      await carryRepo
        .createQueryBuilder()
        .insert()
        .values({ level, party_id: partyId, branch_id: branchId, amount: 0 })
        .orIgnore()
        .execute();
      await carryRepo.findOne({
        where: { level, party_id: partyId },
        lock: { mode: 'pessimistic_write' },
      });
    };
    for (const courierId of [...couriers.keys()].sort(byPartyId)) {
      await lock(
        'courier_to_branch',
        courierId,
        couriers.get(courierId) || null,
      );
    }
    for (const branchId of branchIds) {
      await lock('branch_to_hq', branchId, null);
    }
    for (const marketId of marketIds) {
      await lock('hq_to_market', marketId, null);
    }
  }

  /**
   * (ega 2026-12-23) Ishlatilgan E zanjiri — kuryer qarzi yozilishining
   * TRANZAKSIYADAN OLDINGI tekshiruvi (qat'iy o'qish, javob bo'lmasa 503).
   * Shartlar eligibility bilan AYNI (`deferredChainDebitBlocker`); rad kodi
   * ham: hamma rolga CORRECTION_REQUIRED (superadmin ham qaytara olmaydi),
   * kuryer va menejerga neytral matn.
   */
  private async prepareDeferredChainDebits(
    debits: DeferredChainCourierDebit[],
    isSuperAdmin: boolean,
  ): Promise<void> {
    const courierIds = [...new Set(debits.map((debit) => debit.courierId))];
    if (!courierIds.length) return;
    const hqBranchId = String((await this.lookup.getHqBranchId()) ?? '').trim();
    if (!hqBranchId) {
      throw new RpcException({
        statusCode: 503,
        message:
          "Bosh ofis filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    const carryTablePresent = await this.isSettlementCarryTablePresent();
    const branches = new Map<string, string | null>();
    for (const courierId of courierIds) {
      try {
        const assignment =
          await this.lookup.getBranchAssignmentByUserStrict(courierId);
        branches.set(
          courierId,
          String(assignment?.branch_id ?? '').trim() || null,
        );
      } catch {
        throw new RpcException({
          statusCode: 503,
          message:
            "Kuryer filialini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
        });
      }
    }
    const carries = new Map<
      string,
      { branchId: string | null; amount: number }
    >();
    if (carryTablePresent) {
      const rows = await this.dataSource
        .getRepository(OrderSettlementCarry)
        .find({
          where: { level: 'courier_to_branch', party_id: In(courierIds) },
        });
      for (const row of rows ?? []) {
        carries.set(String(row.party_id), {
          branchId: row.branch_id ? String(row.branch_id) : null,
          amount: Number(row.amount ?? 0) || 0,
        });
      }
    }
    const blocker = deferredChainDebitBlocker({
      debits,
      courierBranchOf: (id) => branches.get(id) ?? null,
      courierCarryOf: (id) => carries.get(id) ?? null,
      hqBranchId,
      carryTablePresent,
    });
    if (blocker) {
      throw new RpcException({
        statusCode: 400,
        code: ORDER_ROLLBACK_ERROR_CODES.CORRECTION_REQUIRED,
        message: isSuperAdmin ? blocker : CORRECTION_REQUIRED_NEUTRAL_MESSAGE,
      });
    }
  }

  /**
   * (ega 2026-12-23) Ishlatilgan E zanjirining qarzlarini qoldiqqa yozish —
   * tranzaksiya ICHIDA, qoldiqlar `lockRollbackCarries` bilan qulflangan.
   * Kuryer: `courier_to_branch` += −E_k (qarz — keyingi topshirishda FIFO
   * avval uni yopadi). Boshqa filialga bog'langan noldan farqli qoldiq bilan
   * aralashmaydi (`creditRemittedCourierCarry` qoidasi) — STATE_CHANGED.
   * Filial: `branch_to_hq` += −E_f (filial bosh ofisga qarzdor).
   */
  private async applyDeferredChainDebits(
    tx: EntityManager,
    ledger: DeferredChainLedger,
  ): Promise<void> {
    const carryRepo = tx.getRepository(OrderSettlementCarry);
    for (const debit of ledger.courierDebits) {
      const carry = await carryRepo.findOne({
        where: { level: 'courier_to_branch', party_id: debit.courierId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!carry) {
        this.badRequest(
          "Kuryer qoldig'i qatorini qulflab bo'lmadi — rollback bajarilmadi",
        );
      }
      const existing = Number(carry.amount ?? 0) || 0;
      if (
        toTiyin(existing) !== 0 &&
        String(carry.branch_id ?? '').trim() !== debit.branchId
      ) {
        this.rollbackStateChanged(
          "Rollback holati o'zgargan (kuryerda shu orada boshqa filialga tegishli qoldiq paydo bo'lgan) — qayta urinib ko'ring",
        );
      }
      await carryRepo.update(
        { id: carry.id },
        {
          amount: (toTiyin(existing) + toTiyin(debit.amount)) / 100,
          branch_id: debit.branchId || null,
        },
      );
    }
    for (const debit of ledger.branchDebits) {
      const carry = await carryRepo.findOne({
        where: { level: 'branch_to_hq', party_id: debit.branchId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!carry) {
        this.badRequest(
          "Filial qoldig'i qatorini qulflab bo'lmadi — rollback bajarilmadi",
        );
      }
      await carryRepo.update(
        { id: carry.id },
        {
          amount: (toTiyin(carry.amount ?? 0) + toTiyin(debit.amount)) / 100,
        },
      );
    }
  }

  /**
   * T8 (0OUcHZ7R) — `order.special_categories.set`: maxsus belgilarning
   * yangi TO'LIQ to'plami (`[]` — hammasini olib tashlash).
   *
   * Doira (kimning buyurtmasi) gateway'da tekshiriladi; bu yerda himoya
   * chuqurligi: market tomonida `requester.market_id` buyurtma marketiga
   * teng bo'lishi shart (403). Holat qulfi FOR UPDATE ostida — parallel
   * sotuv/bekor bilan poyga yo'q: market/operator `created`/`new` da, xodim
   * yo'ldagi va bekor qilingan posilkada ham; yakunlangan — 409
   * `SPECIAL_CATEGORIES_LOCKED`. To'plam o'zgarmasa — `changed:false`, hech
   * qanday tracking/jurnal yozuvi yo'q. Pulga ham, holatga ham tegmaydi.
   */
  async setSpecialCategories(
    id: string,
    input: unknown,
    requester: {
      id?: string;
      roles?: string[];
      market_id?: string | null;
      market_ids?: string[] | null;
    },
  ) {
    // Yo'q qiymat `[]` emas — bo'sh so'rov belgilarni jimgina o'chirmasin.
    if (input === undefined || input === null) {
      this.badRequest('special_categories majburiy (bo`sh massiv — `[]`)');
    }
    const normalized = normalizeSpecialCategories(input);
    if (!normalized.ok) {
      this.badRequest(normalized.message);
    }
    const next = normalized.value;
    const orderId = String(id ?? '').trim();
    if (!/^\d{1,18}$/.test(orderId)) {
      this.notFound('Buyurtma topilmadi');
    }
    const roles = new Set(
      (requester?.roles ?? []).map((role) => String(role).toLowerCase()),
    );
    const isStaff = [
      Roles.SUPERADMIN,
      Roles.ADMIN,
      Roles.REGISTRATOR,
      Roles.MANAGER,
      Roles.BRANCH,
    ].some((role) => roles.has(role));
    // Market doirasi: market — o'zi; market operatori — faol marketlari
    // (3b: 2+ bo'lsa gateway `market_ids` beradi). Bo'sh — doira yo'q.
    const marketScope = operatorScopeMarketIds(requester);
    // Fail-closed: xodim ham, market doirasi ham bo'lmasa — ruxsat yo'q.
    if (!requester?.id || (!isStaff && !marketScope.length)) {
      this.forbidden("Maxsus belgini o'zgartirishga ruxsat yo'q");
    }
    const tier = marketScope.length ? 'market' : 'staff';

    let previous: string[] = [];
    let status: Order_status = Order_status.NEW;
    const changed = await this.dataSource.transaction(async (manager) => {
      const order = await manager.getRepository(Order).findOne({
        where: { id: orderId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        this.notFound('Buyurtma topilmadi');
      }
      if (
        marketScope.length &&
        !marketScope.includes(String(order.market_id))
      ) {
        this.forbidden(
          "Bu buyurtma sizning marketingizga tegishli emas — uni o'zgartira olmaysiz",
        );
      }
      previous = [...(order.special_categories ?? [])];
      status = order.status;
      if (
        previous.length === next.length &&
        previous.every((code, index) => code === next[index])
      ) {
        return false;
      }
      if (!isSpecialCategoriesEditable(tier, order.status)) {
        throw new RpcException({
          statusCode: 409,
          code: SPECIAL_CATEGORIES_ERROR_CODES.LOCKED,
          message: SPECIAL_CATEGORIES_LOCKED_MESSAGE,
        });
      }
      await manager
        .getRepository(Order)
        .update({ id: orderId }, { special_categories: next });
      await this.custody.createTrackingEvent(
        {
          order_id: orderId,
          from_status: order.status,
          to_status: order.status,
          action: SPECIAL_CATEGORIES_TRACKING_ACTION,
          old_value: { special_categories: previous },
          new_value: { special_categories: next },
          changed_by: String(requester.id),
          changed_by_role: this.custody.toTrackingRole(requester.roles),
          note: `Maxsus belgilar: ${next.length ? next.join(', ') : "yo'q"}`,
        },
        manager.getRepository(OrderTracking),
      );
      return true;
    });

    if (changed) {
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: orderId,
        // Literal — action-registry AST tekshiruvi (y8CxCtcK).
        action: 'order.special_categories_changed',
        old_value: { special_categories: previous },
        new_value: { special_categories: next },
        ...this.custody.auditActor(requester),
        metadata: { status },
      });
    }

    return successRes(
      { id: orderId, special_categories: next, changed },
      200,
      'success',
    );
  }

  /**
   * 2026-11-16 (Dilshod) — `order.operator.assign`: operatori YO'Q buyurtmaga
   * keyin operator biriktirish (`PUT /orders/:id/operator`).
   *
   * Gateway doirani (kimning buyurtmasi) va operatorni (buyurtma marketining
   * FAOL operatori — yaratishdagi tanlov bilan AYNI `identity.market_operator
   * .selectable`) tekshirib, `market_id` ni (tekshirilgan market) va operator
   * ismini beradi. Bu yerda FOR UPDATE ostida himoya chuqurligi:
   *  - market tomonida `requester.market_id` buyurtma marketiga teng (403);
   *  - buyurtma marketi tekshirilgani bilan AYNI (aks holda 409
   *    `ORDER_OPERATOR_MARKET_CHANGED` — operator boshqa marketniki bo'lib
   *    qolmasin);
   *  - `operator_id` bor — 409 `ORDER_OPERATOR_ALREADY_ASSIGNED` (parallel
   *    ikkinchi biriktirish ham shu yerda to'xtaydi);
   *  - tashqi integratsiya buyurtmasi — 409 `ORDER_OPERATOR_EXTERNAL`.
   * Yoziladi: `operator_id`, `operator` (ism), tracking yozuvi; buyurtma
   * allaqachon sotilgan bo'lsa — sotuvdagidek operator ulushi (outbox, shu
   * tranzaksiyada; finance `order_id` bo'yicha idempotent). Holat o'zgarmaydi.
   */
  async assignOperator(
    id: string,
    input: {
      operator_id?: unknown;
      operator_name?: unknown;
      market_id?: unknown;
    },
    requester: { id?: string; roles?: string[]; market_id?: string | null },
  ) {
    const orderId = String(id ?? '').trim();
    if (!/^\d{1,18}$/.test(orderId)) {
      this.notFound('Buyurtma topilmadi');
    }
    const idText = (value: unknown): string =>
      typeof value === 'string' || typeof value === 'number'
        ? String(value).trim()
        : '';
    const operatorId = idText(input?.operator_id);
    const expectedMarketId = idText(input?.market_id);
    if (
      !/^\d{1,19}$/.test(operatorId) ||
      !/^\d{1,19}$/.test(expectedMarketId)
    ) {
      this.badRequest('operator_id va market_id majburiy');
    }
    const operatorName =
      typeof input?.operator_name === 'string' && input.operator_name.trim()
        ? input.operator_name.trim()
        : null;
    const roles = new Set(
      (requester?.roles ?? []).map((role) => String(role).toLowerCase()),
    );
    const isStaff = [
      Roles.SUPERADMIN,
      Roles.ADMIN,
      Roles.REGISTRATOR,
      Roles.MANAGER,
      Roles.BRANCH,
    ].some((role) => roles.has(role));
    const marketScope = String(requester?.market_id ?? '').trim();
    // Fail-closed: xodim ham, market doirasi ham bo'lmasa — ruxsat yo'q.
    if (!requester?.id || (!isStaff && !marketScope)) {
      this.forbidden("Operator biriktirishga ruxsat yo'q");
    }

    let status: Order_status = Order_status.NEW;
    let previousName: string | null = null;
    let earningQueued = false;
    await this.dataSource.transaction(async (manager) => {
      const order = await manager.getRepository(Order).findOne({
        where: { id: orderId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        this.notFound('Buyurtma topilmadi');
      }
      if (marketScope && String(order.market_id) !== marketScope) {
        this.forbidden(
          'Bu buyurtma sizning marketingizga tegishli emas — unga operator biriktira olmaysiz',
        );
      }
      if (isExternalOperatorText(order.operator)) {
        throw new RpcException({
          statusCode: 409,
          code: ORDER_OPERATOR_ERROR_CODES.EXTERNAL,
          message: ORDER_OPERATOR_EXTERNAL_MESSAGE,
        });
      }
      if (order.operator_id) {
        throw new RpcException({
          statusCode: 409,
          code: ORDER_OPERATOR_ERROR_CODES.ALREADY_ASSIGNED,
          message: ORDER_OPERATOR_ALREADY_ASSIGNED_MESSAGE,
        });
      }
      if (String(order.market_id ?? '') !== expectedMarketId) {
        throw new RpcException({
          statusCode: 409,
          code: ORDER_OPERATOR_ERROR_CODES.MARKET_CHANGED,
          message: ORDER_OPERATOR_MARKET_CHANGED_MESSAGE,
        });
      }
      status = order.status;
      previousName = order.operator ?? null;
      await manager.getRepository(Order).update(
        { id: orderId },
        {
          operator_id: operatorId,
          // Ism kelmasa (identity bo'sh qaytardi) yozilgan matn qoladi.
          ...(operatorName ? { operator: operatorName } : {}),
        },
      );
      await this.custody.createTrackingEvent(
        {
          order_id: orderId,
          from_status: order.status,
          to_status: order.status,
          action: ORDER_OPERATOR_ASSIGN_TRACKING_ACTION,
          old_value: { operator_id: null, operator: previousName },
          new_value: {
            operator_id: operatorId,
            operator: operatorName ?? previousName,
          },
          changed_by: String(requester.id),
          changed_by_role: this.custody.toTrackingRole(requester.roles),
          note: `Operator biriktirildi: ${operatorName ?? operatorId}`,
        },
        manager.getRepository(OrderTracking),
      );
      // Sotilgan buyurtma — operator ulushi sotuvdagidek (o'sha komanda va
      // payload; finance `order_id` bo'yicha idempotent, komissiya qoidasi
      // operator profilidan).
      if (ORDER_OPERATOR_EARNING_STATUSES.includes(order.status)) {
        await this.outbox.enqueue(
          'FINANCE',
          'finance.operator.earning.record',
          {
            order_id: orderId,
            operator_id: operatorId,
            market_id: order.market_id ? String(order.market_id) : null,
            total_price: Number(order.total_price ?? 0),
          },
          { manager },
        );
        earningQueued = true;
      }
    });

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: orderId,
      // Literal — action-registry AST tekshiruvi (y8CxCtcK).
      action: 'order.operator_assigned',
      old_value: { operator_id: null, operator: previousName },
      new_value: {
        operator_id: operatorId,
        operator: operatorName ?? previousName,
      },
      ...this.custody.auditActor(requester),
      metadata: { status, earning_recorded: earningQueued },
    });

    return successRes(
      {
        id: orderId,
        operator_id: operatorId,
        operator: operatorName ?? previousName,
        earning_recorded: earningQueued,
      },
      200,
      'success',
    );
  }

  /**
   * 2026-11-20 — `order.operator.unlinked`: shu marketda operator ismi
   * yozilgan, lekin `operator_id` siz buyurtmalar, ism bo'yicha guruhlab
   * (`order-operator-unlinked.ts`). Market — gateway JWT'dan.
   */
  async listUnlinkedOperatorOrders(marketId: unknown) {
    const market =
      typeof marketId === 'string' || typeof marketId === 'number'
        ? String(marketId).trim()
        : '';
    if (!/^[1-9]\d{0,18}$/.test(market)) {
      this.badRequest("market_id noto'g'ri");
    }
    const result = await findUnlinkedOperatorGroups(
      this.dataSource.getRepository(Order),
      market,
    );
    return successRes(result, 200, 'success');
  }

  /**
   * 2026-11-20 — `order.operator.assign_bulk`: bir operatorni ko'p
   * buyurtmaga (eski, operator ismi faqat matn bo'lib qolgan buyurtmalar).
   * Har buyurtma ALOHIDA `assignOperator` bilan — o'sha qulf, doira,
   * takror / integratsiya / market tekshiruvi va sotilgan bo'lsa ulush
   * (outbox, shu buyurtma tranzaksiyasida). Bittasi yiqilsa qolganlari
   * davom etadi; natija har id uchun. Ko'pi bilan `UNLINKED_GROUP_ID_LIMIT`.
   */
  async assignOperatorBulk(
    orderIds: unknown,
    input: {
      operator_id?: unknown;
      operator_name?: unknown;
      market_id?: unknown;
    },
    requester: { id?: string; roles?: string[]; market_id?: string | null },
  ) {
    const ids = [
      ...new Set(
        (Array.isArray(orderIds) ? (orderIds as unknown[]) : [])
          .map((value) =>
            typeof value === 'string' || typeof value === 'number'
              ? String(value).trim()
              : '',
          )
          .filter((value) => /^\d{1,18}$/.test(value)),
      ),
    ];
    if (ids.length === 0) {
      this.badRequest('order_ids majburiy');
    }
    if (ids.length > UNLINKED_GROUP_ID_LIMIT) {
      this.badRequest(`order_ids ko'pi bilan ${UNLINKED_GROUP_ID_LIMIT} ta`);
    }
    const results: Array<{
      id: string;
      ok: boolean;
      earning_recorded?: boolean;
      status_code?: number;
      code?: string;
      message?: string;
    }> = [];
    for (const id of ids) {
      try {
        const res = (await this.assignOperator(id, input, requester)) as {
          data?: { earning_recorded?: boolean };
        };
        results.push({
          id,
          ok: true,
          earning_recorded: res?.data?.earning_recorded === true,
        });
      } catch (error) {
        const payload =
          error instanceof RpcException
            ? (error.getError() as {
                statusCode?: number;
                code?: string;
                message?: string;
              })
            : null;
        results.push({
          id,
          ok: false,
          status_code:
            typeof payload?.statusCode === 'number' ? payload.statusCode : 500,
          ...(typeof payload?.code === 'string' ? { code: payload.code } : {}),
          message:
            typeof payload?.message === 'string'
              ? payload.message
              : 'Biriktirib bo`lmadi',
        });
      }
    }
    return successRes(
      {
        assigned: results.filter((item) => item.ok).length,
        failed: results.filter((item) => !item.ok).length,
        earnings_recorded: results.filter((item) => item.earning_recorded)
          .length,
        results,
      },
      200,
      'success',
    );
  }

  async initiateReturn(
    requester: { id: string; roles?: string[] },
    id: string,
    dto: { reason?: string },
  ) {
    const reason = String(dto?.reason ?? '').trim();
    if (!reason) {
      this.badRequest('reason majburiy');
    }

    const order = await this.findById(id);
    /**
     * fix3 C13 (CODE-09): qaytarishni SA/admin istalgan buyurtmada, registrator
     * esa FAQAT o'z filiali doirasidagisida boshlaydi. Ilgari doira yo'q edi:
     * istalgan filial registratori boshqa filial buyurtmasiga "qaytarish
     * so'rovi" belgisini qo'ya olardi — u menejerning "Qaytarish" ro'yxatida
     * chiqib, tasdiqlansa custody kuryerdan filialga o'tib ketardi.
     */
    if (!this.isSystemPrivilegedRequester(requester)) {
      if (!this.hasRole(requester, Roles.REGISTRATOR)) {
        this.forbidden("Qaytarishni boshlashga ruxsat yo'q");
      }
      await this.assertOrderInRequesterBranchScope(
        requester,
        order,
        'Bu buyurtma sizning filialingizga tegishli emas — uni qaytarishni boshlay olmaysiz',
      );
    }
    if (
      order.status === Order_status.SOLD ||
      order.status === Order_status.PAID ||
      order.status === Order_status.PARTLY_PAID ||
      order.status === Order_status.RETURNED_TO_MARKET ||
      order.status === Order_status.CLOSED ||
      order.status === Order_status.CANCELLED
    ) {
      this.badRequest("Bu holatdagi orderni qaytarishni boshlab bo'lmaydi");
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);

      order.return_reason = reason;
      order.return_requested = true;
      await orderRepo.save(order);

      await this.custody.createTrackingEvent(
        {
          order_id: order.id,
          from_status: order.status,
          to_status: order.status,
          changed_by: String(requester?.id ?? 'system'),
          changed_by_role: requester?.id
            ? this.custody.toTrackingRole(requester.roles)
            : 'system',
          note: `Return initiated: ${reason}`,
        },
        trackingRepo,
      );

      await this.syncOrderToSearch(order, queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: 'order.initiate_return',
      old_value: { return_requested: false },
      new_value: { return_requested: true, return_reason: reason },
      ...this.custody.auditActor(requester),
      metadata: { status: order.status },
    });

    const updated = await this.findById(id);
    return successRes(updated, 200, 'Order return initiated');
  }

  /**
   * VkKDSNNn: Markaziy ombor buyurtmasi (`WAREHOUSE` + `home_branch_id = HQ
   * id`) marketga TOPSHIRILMAYDI — bekor/qaytishda u Markaziy omborga qaytadi
   * (qoldiq tiklanadi) → 409 `WAREHOUSE_ORDER_RETURNS_TO_STOCK`. Ro'yxatda
   * ombor buyurtmasi bo'lib, HQ id aniqlanmasa — 503 (turini bilib bo'lmaydi,
   * fail-closed). Viloyat ombori buyurtmalari — bugungidek. `hqBranchId`
   * berilmasa (`undefined`) — faqat ombor buyurtmasi bo'lganda so'raladi.
   */
  private async assertNoHqWarehouseMarketHandover(
    orders: Array<Pick<Order, 'id' | 'fulfillment_source' | 'home_branch_id'>>,
    hqBranchId?: string | null,
  ): Promise<void> {
    const warehouseOrders = orders.filter(
      (order) => order.fulfillment_source === 'WAREHOUSE',
    );
    if (!warehouseOrders.length) return;
    const hqId = String(
      (hqBranchId === undefined
        ? await this.lookup.getHqBranchId()
        : hqBranchId) ?? '',
    ).trim();
    if (!hqId) {
      throw new RpcException({
        statusCode: 503,
        message: "Markaziy filial aniqlanmadi — qayta urinib ko'ring",
      });
    }
    const hqWarehouseOrders = warehouseOrders.filter(
      (order) => String(order.home_branch_id ?? '').trim() === hqId,
    );
    if (hqWarehouseOrders.length) {
      // Qaysi buyurtma(lar) to'sgani — matnda va `data.details.order_ids`
      // da (FE tanlovdan olib tashlay olsin; ommaviy topshirish hammasi-yoki-
      // hech biri).
      const orderIds = hqWarehouseOrders.map((order) => String(order.id));
      throw new RpcException({
        statusCode: 409,
        message: `Markaziy ombor buyurtmasi markaziy omborga qaytadi — marketga topshirilmaydi: ${orderIds
          .map((id) => formatOrderRef(id))
          .join(', ')}`,
        code: WAREHOUSE_ERROR_CODES.ORDER_RETURNS_TO_STOCK,
        data: { details: { order_ids: orderIds } },
      });
    }
  }

  async markReturnedToMarket(
    requester: { id: string; roles?: string[] },
    id: string,
    authorizationToken?: string,
  ) {
    const order = await this.findById(id);
    if (order.status === Order_status.RETURNED_TO_MARKET) {
      this.badRequest('Order allaqachon RETURNED_TO_MARKET holatida');
    }

    // ⚠️ MARKET QR MAJBURIY (return-market-qr-majburiy). Bu yo'l ilgari QR'siz
    // marketga qaytarardi — marketning roziligisiz. Endi topshiruvchi HQ xodimi
    // bo'lishi + marketning QR'ini skan qilib olingan amaldagi ruxsat
    // (authorization_token) bo'lishi SHART. Market QR ko'rsatmasa — qaytarib
    // bo'lmaydi. (Shikastlangan posilka yorlig'i bu yerda muammo emas: buyurtma
    // id bo'yicha tanlanadi, parcel-QR skan qilinmaydi.)
    const handoverCtx = await this.resolveMarketHandoverRequester(requester);
    // Skan auditi #43: QR sukut bo'yicha majburiy; superadmin/admin market
    // uchun o'chirib qo'ygan bo'lsa — tokensiz (usul `no_qr`).
    const [orderMarket] = await this.lookup.getMarketsByIds([
      String(order.market_id ?? ''),
    ]);
    const isQrRequired = orderMarket?.cancelled_handover_qr_required !== false;
    const handoverToken = String(authorizationToken ?? '').trim();
    if (isQrRequired && !handoverToken) {
      this.badRequest('authorization_token majburiy (market QR skan qilinsin)');
    }
    if (isQrRequired && !handoverToken.startsWith('MHA-')) {
      this.badRequest('authorization_token noto‘g‘ri');
    }
    // F3 — filial xodimi FAQAT o'z filialidagi bekor buyurtmani topshira oladi.
    // SA/ADMIN (isHq) har filialdagi/HQ orderni topshira oladi.
    if (
      !handoverCtx.isHq &&
      String(order.holder_branch_id ?? '') !==
        String(handoverCtx.branchId ?? '')
    ) {
      this.forbidden('Bu buyurtma sizning filialingizda emas');
    }
    // A money-bearing order (COD collected) must be rolled back FIRST — which
    // reverses the sale's cashbox legs + settlement — before it can be returned
    // to the market. Otherwise the collected cash would be left owed up the
    // chain while the parcel is marked returned. (Audit I11.)
    if (
      [Order_status.SOLD, Order_status.PAID, Order_status.PARTLY_PAID].includes(
        order.status,
      )
    ) {
      this.badRequest(
        "Sotilgan/to'langan buyurtmani to'g'ridan-to'g'ri marketga qaytarib bo'lmaydi — avval rollback qiling (pul qaytariladi), keyin qaytaring",
      );
    }

    // A returned order may be handed to the market at HQ or at its home
    // (owning) branch. Two physical paths reach a valid handover point:
    //   1) cross-branch: the order was shipped back in a RECEIVED return batch
    //      (its destination branch is now where custody sits), or
    //   2) direct: the home branch's own courier returned it straight to the
    //      home branch, so custody already sits with the home branch.
    // Both converge on "custody is held by HQ or the home branch", which the
    // holder model now tracks. We keep the explicit return-batch check too, for
    // legacy orders whose holder fields predate custody tracking.
    const hqBranchId = await this.lookup.getHqBranchId();
    // VkKDSNNn (C2): Markaziy ombor buyurtmasi — 409 (HQ id noma'lum — 503);
    // partiya, uy filiali kuryeri va to'g'ridan yo'llardan OLDIN.
    await this.assertNoHqWarehouseMarketHandover([order], hqBranchId ?? null);
    const homeBranchId = String(order.home_branch_id ?? '').trim();
    const holderBranchId = String(order.holder_branch_id ?? '').trim();

    const validHandoverBranches = new Set(
      [hqBranchId, homeBranchId].filter(Boolean).map(String),
    );
    const heldByHqOrHome =
      order.holder_type === OrderHolderType.BRANCH &&
      validHandoverBranches.has(holderBranchId);

    // Direct path: the home branch's OWN courier may return straight to the home
    // branch, collapsing courier→branch→market into one handover — but only when
    // the order is held by a courier of its home branch (per the product rule).
    const heldByHomeBranchCourier =
      order.holder_type === OrderHolderType.COURIER &&
      homeBranchId.length > 0 &&
      holderBranchId === homeBranchId;

    const receivedReturnBatchItem = await this.transferBatchItemRepo
      .createQueryBuilder('item')
      .innerJoin(
        BranchTransferBatch,
        'batch',
        'batch.id = item.batch_id AND batch.is_deleted = false',
      )
      .where('item.order_id = :orderId', { orderId: String(order.id) })
      .andWhere('item.is_deleted = false')
      .andWhere('batch.direction = :direction', {
        direction: BranchTransferDirection.RETURN,
      })
      .andWhere('batch.status = :status', {
        status: BranchTransferBatchStatus.RECEIVED,
      })
      .andWhere('batch.destination_branch_id = :branchId', {
        branchId: String(order.branch_id ?? ''),
      })
      .select(['item.id'])
      .getRawOne();

    // The direct path requires an explicit return intent (return_requested),
    // so an order merely sitting at its branch awaiting delivery can't be
    // wrongly marked as handed back to the market.
    //
    // 2026-12-04: kuryer qo'lidagi buyurtma — faqat marketga qaytarish niyati
    // (initiate-return, `return_reason` majburiy) bo'lsa. Kuryerning «pochtada
    // topilmadi» so'rovi ham `return_requested` qo'yadi va buyurtma kuryerda
    // «Kutilmoqda» qoladi, lekin posilka kuryerda YO'Q — uni marketga
    // topshirilgan deb belgilab bo'lmaydi (avval «Qaytarish»da ko'riladi).
    const hasMarketReturnIntent = Boolean(
      String(order.return_reason ?? '').trim(),
    );
    const directHandoverAllowed =
      Boolean(order.return_requested) &&
      (heldByHqOrHome || (heldByHomeBranchCourier && hasMarketReturnIntent));

    if (!receivedReturnBatchItem && !directHandoverAllowed) {
      this.badRequest(
        "Order bosh ofis yoki o'z filialiga qaytarib qabul qilingan bo'lishi kerak (return paket yoki to'g'ridan-to'g'ri topshirish orqali)",
      );
    }

    // fL79tFbs (BG2) — topshirish JOYI: posilka qayerdan berilyapti (HQ qo'li —
    // HQ, filial/kuryer qo'li — o'sha filial), bo'lmasa xodimning filiali.
    const handoverBranchId =
      (order.holder_type === OrderHolderType.HQ
        ? (hqBranchId ?? handoverCtx.branchId)
        : holderBranchId || handoverCtx.branchId) ||
      String(order.branch_id ?? '').trim() ||
      null;
    const handoverBranchName = await this.resolveBranchName(handoverBranchId);

    const oldStatus = order.status;
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);
      const sessionRepo = queryRunner.manager.getRepository(
        MarketCancelledHandoverSession,
      );

      // Market QR ruxsatini tekshir: shu buyurtma marketiga tegishli, skan
      // qilgan xodim o'zi, muddati o'tmagan. ⚠️ `consumed_at` TEKSHIRILMAYDI va
      // YOZILMAYDI — bitta market QR ruxsat muddati ichida bir nechta buyurtmaga (har
      // biri alohida markReturnedToMarket) ishlatilishi mumkin; bulk `complete`
      // ham ko'p martalik (skan = topshirish), `consumed_at` u yerda partiya vaqti.
      const marketId = String(order.market_id ?? '').trim();
      const session = isQrRequired
        ? await sessionRepo.findOne({
            where: {
              authorization_token_hash: this.hashHandoverToken(handoverToken),
              isDeleted: false,
            },
            lock: { mode: 'pessimistic_write' },
          })
        : null;
      if (isQrRequired) {
        if (!session || !session.authorization_expires_at) {
          this.forbidden('Topshirish ruxsati topilmadi');
        }
        if (String(session.market_id) !== marketId) {
          this.forbidden('Ruxsat bu buyurtma marketiga tegishli emas');
        }
        if (String(session.scanned_by_user_id ?? '') !== String(requester.id)) {
          this.forbidden('Ruxsat boshqa xodimga tegishli');
        }
        if (session.authorization_expires_at.getTime() <= Date.now()) {
          this.forbidden(
            'Topshirish ruxsati muddati tugagan — market yangi QR chiqarsin',
          );
        }
      }

      // Capture the prior custody holder before closing the chain.
      const priorHolderType = order.holder_type ?? null;
      const priorHolderBranchId = order.holder_branch_id ?? null;
      const priorHolderCourierId = order.holder_courier_id ?? null;

      order.status = Order_status.RETURNED_TO_MARKET;
      order.return_requested = false;
      // Close the custody chain: the goods are back with the market. (Audit I10.)
      order.holder_type = OrderHolderType.MARKET;
      order.holder_branch_id = null;
      order.holder_courier_id = null;
      // fL79tFbs (BG2) — topshirish vaqti/xodimi/usuli/joyi. Ilgari bu yo'l
      // `last_handover_at` ni ham yangilamasdi (custody MARKET ga o'tsa ham
      // eski vaqt qolardi) — bulk `complete` yo'li bilan bir xil qilindi.
      const handoverAt = new Date();
      const handoverBy = this.numericActorId(requester?.id);
      order.last_handover_at = handoverAt;
      order.last_handover_by = handoverBy;
      // zkRab9M2 (BG6): ruxsat market kodi bilan ochilgan bo'lsa — `pin`.
      const handoverMethod: CancelHandoverMethod = session
        ? marketHandoverMethodOf(session)
        : 'no_qr';
      order.market_handover_at = handoverAt;
      order.market_handover_by = handoverBy;
      order.market_handover_method = handoverMethod;
      order.market_handover_branch_id = handoverBranchId;
      await orderRepo.save(order);

      await this.custody.createTrackingEvent(
        {
          order_id: order.id,
          from_status: oldStatus,
          to_status: Order_status.RETURNED_TO_MARKET,
          changed_by: String(requester?.id ?? 'system'),
          changed_by_role: requester?.id
            ? this.custody.toTrackingRole(requester.roles)
            : 'system',
          note:
            handoverMethod === 'pin'
              ? `Xodim ${String(requester?.id ?? 'unknown')} market egasiga kod tasdiqi bilan topshirdi`
              : `Xodim ${String(requester?.id ?? 'unknown')} market egasiga topshirdi`,
          action: CANCEL_HANDOVER_TRACKING_ACTION[handoverMethod],
          metadata: {
            method: handoverMethod,
            market_id: marketId,
            branch_id: handoverBranchId,
            branch_name: handoverBranchName,
            from_holder_type: priorHolderType,
            handover_session_id: session?.id ? String(session.id) : null,
          },
        },
        trackingRepo,
      );

      // Closing custody event: parcel handed back to the market.
      await this.custody.createCustodyEvent(
        {
          order_id: String(order.id),
          from_holder_type: priorHolderType,
          to_holder_type: OrderHolderType.MARKET,
          from_branch_id: priorHolderBranchId,
          to_branch_id: null,
          from_courier_id: priorHolderCourierId,
          to_courier_id: null,
          changed_by: String(requester?.id ?? 'system'),
          changed_by_role: requester?.id
            ? this.custody.toTrackingRole(requester.roles)
            : 'system',
          note: 'Market egasiga qaytarib topshirildi',
        },
        custodyRepo,
      );

      await this.syncOrderToSearch(order, queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: ActivityAction.STATUS_CHANGE,
      old_value: { status: oldStatus },
      new_value: { status: Order_status.RETURNED_TO_MARKET },
      ...this.custody.auditActor(requester),
      metadata: { market_id: order.market_id },
      description: ActivityDescribeUz.orderStatusChanged(
        order.id,
        oldStatus,
        Order_status.RETURNED_TO_MARKET,
      ),
    });

    const updated = await this.findById(id);

    // G4 — TASHQI SINXRON. Bu funksiya `updateFull`dan o'tmaydi (statusni
    // to'g'ridan-to'g'ri tranzaksiya ichida yozadi), shuning uchun signal
    // ALOHIDA chiqariladi — aks holda hamkor posilkaning qaytganini bilmaydi.
    try {
      const syncAction = this.resolveSyncAction(
        oldStatus,
        Order_status.RETURNED_TO_MARKET,
      );
      if (syncAction) {
        void this.queueExternalStatusSync(
          updated,
          syncAction,
          oldStatus,
          Order_status.RETURNED_TO_MARKET,
        );
      }
    } catch {
      // Best-effort: qaytarishning o'zi allaqachon durable.
    }

    return successRes(updated, 200, 'Order marked as returned to market');
  }

  async createMarketCancelledHandoverQr(input: {
    market_id: string;
    requester: { id: string; roles?: string[] };
  }) {
    const marketId = String(input?.market_id ?? '').trim();
    const requesterId = String(input?.requester?.id ?? '').trim();
    const roles = new Set(
      (input?.requester?.roles ?? []).map((role) =>
        String(role ?? '')
          .trim()
          .toLowerCase(),
      ),
    );

    if (!marketId || !requesterId) {
      this.badRequest('market_id va requester majburiy');
    }
    if (!roles.has(Roles.MARKET) || requesterId !== marketId) {
      this.forbidden('Market faqat o‘zi uchun QR yarata oladi');
    }

    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + MARKET_CANCELLED_QR_TTL_SECONDS * 1000,
    );
    const qrToken = this.generateHandoverToken('MCR');
    const qrTokenHash = this.hashHandoverToken(qrToken);
    // zkRab9M2 (BG6): QR yonidagi 6 xonali kod — xodim skanerlay olmasa, uni
    // yozadi. Muddat QR bilan bir xil; bazada faqat xeshi.
    const pin = this.generateHandoverPin();
    const sessionRepo = this.dataSource.getRepository(
      MarketCancelledHandoverSession,
    );

    // Bitta market — bitta faol (skanerlanmagan) sessiya: eski QR va uning
    // kodi yangisi chiqqanda yaroqsiz (kod bo'yicha qidiruv shunga tayanadi).
    await sessionRepo
      .createQueryBuilder()
      .update(MarketCancelledHandoverSession)
      .set({ isDeleted: true })
      .where('market_id = :marketId', { marketId })
      .andWhere('scanned_at IS NULL')
      .andWhere('is_deleted = false')
      .execute();

    const session = sessionRepo.create({
      market_id: marketId,
      qr_token_hash: qrTokenHash,
      qr_expires_at: expiresAt,
      scanned_at: null,
      scanned_by_user_id: null,
      authorization_token_hash: null,
      authorization_expires_at: null,
      consumed_at: null,
      pin_hash: this.hashHandoverPin(qrTokenHash, pin),
      pin_failed_attempts: 0,
      pin_blocked_at: null,
      authorized_via: null,
    });
    await sessionRepo.save(session);

    return successRes(
      {
        market_id: marketId,
        qr_token: qrToken,
        qr_expires_at: expiresAt.toISOString(),
        qr_ttl_seconds: MARKET_CANCELLED_QR_TTL_SECONDS,
        pin,
        pin_expires_at: expiresAt.toISOString(),
        pin_max_attempts: MARKET_CANCELLED_PIN_MAX_ATTEMPTS,
      },
      201,
      'Market canceled handover QR yaratildi',
    );
  }

  async scanMarketCancelledHandoverQr(input: {
    qr_token: string;
    requester: { id: string; roles?: string[] };
  }) {
    const rawQrToken = String(input?.qr_token ?? '').trim();
    const qrToken = this.canonicalMarketQrToken(rawQrToken);
    const requesterId = String(input?.requester?.id ?? '').trim();
    if (!qrToken || !requesterId) {
      this.badRequest('QR token yoki requester noto‘g‘ri');
    }
    // Kanonik (registrsiz) xesh; aynan yozilgani — deploy paytida tirik qolgan eski base64url QR uchun (2 daqiqa).
    const qrTokenHashes = [
      ...new Set([
        this.hashHandoverToken(qrToken),
        this.hashHandoverToken(rawQrToken),
      ]),
    ];

    // Skan — HQ yoki filial xodimi (F3). Joyi ruxsat muddatini hisoblashda
    // kerak (shu joydagi topshiriladigan buyurtmalar soni).
    const handoverCtx = await this.resolveMarketHandoverRequester(
      input.requester,
    );

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const sessionRepo = queryRunner.manager.getRepository(
        MarketCancelledHandoverSession,
      );
      const session = await sessionRepo.findOne({
        where: qrTokenHashes.map((qr_token_hash) => ({
          qr_token_hash,
          isDeleted: false,
        })),
        lock: { mode: 'pessimistic_write' },
      });

      if (!session) {
        this.badRequest('QR topilmadi yoki yangilangan');
      }

      const now = new Date();
      /**
       * ⚠️ O'SHA XODIMNING QAYTA SKANI — RUXSAT QAYTA BERILADI (skan auditi
       * 2026-11-23, #40). Javob yo'qolsa yoki kechiksa (gateway 8 s) sessiya
       * serverda ochilgan, lekin token frontendga yetmagan bo'lardi; qayta
       * skan «QR allaqachon ishlatilgan» olardi va market yangi QR chiqarishi
       * kerak edi. Endi ruxsat hali amal qilsa va skanerlagan AYNAN shu xodim
       * bo'lsa — yangi token (eskisi bekor), muddat O'ZGARMAYDI.
       */
      const authExpiresAt = session.authorization_expires_at;
      if (
        session.authorization_token_hash &&
        authExpiresAt &&
        authExpiresAt.getTime() > now.getTime() &&
        String(session.scanned_by_user_id ?? '') === requesterId
      ) {
        const reissued = await this.reissueMarketHandoverAuthorization(
          sessionRepo,
          session,
          authExpiresAt,
          now,
        );
        await queryRunner.commitTransaction();
        return successRes(reissued, 200, 'Topshirish ruxsati qayta berildi');
      }
      if (session.qr_expires_at.getTime() <= now.getTime()) {
        this.badRequest('QR muddati tugagan');
      }
      if (session.scanned_at || session.authorization_token_hash) {
        this.badRequest('QR allaqachon ishlatilgan');
      }
      // zkRab9M2 (BG6): 5 marta xato kod — sessiya QR bilan ham ochilmaydi.
      if (session.pin_blocked_at) {
        throw this.pinError(
          '5 marta xato kod kiritildi — market yangi QR chiqarsin',
          MARKET_CANCELLED_PIN_ERROR.blocked,
          0,
        );
      }

      const orderCount = await this.countMarketHandoverCandidates(
        queryRunner.manager,
        String(session.market_id),
        handoverCtx,
      );
      const authorization = await this.authorizeMarketHandoverSession(
        sessionRepo,
        session,
        requesterId,
        'qr',
        now,
        orderCount,
      );
      await queryRunner.commitTransaction();

      return successRes(
        authorization,
        200,
        `Marketga topshirish uchun ${Math.round(authorization.ttl_seconds / 60)} daqiqalik ruxsat ochildi`,
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * zkRab9M2 (BG6) — QR o'rniga market ekranidagi 6 xonali KOD bilan topshirish
   * ruxsatini ochish (`POST /scan/market-cancelled { market_id, pin }`).
   *
   * Kod marketning OXIRGI skanerlanmagan sessiyasiga tegishli (bitta faol
   * sessiya qoidasi — `createMarketCancelledHandoverQr`). Sessiya qatori
   * `FOR UPDATE` bilan qulflanadi — parallel urinishlar ketma-ket sanaladi.
   *   - sessiya yo'q / kodsiz (eski)        → 400 `market_cancelled_pin_not_found`;
   *   - muddat tugagan (QR bilan bir xil)   → 400 `market_cancelled_pin_expired`;
   *   - bloklangan (5 xato)                 → 400 `market_cancelled_pin_blocked`;
   *   - noto'g'ri kod                       → hisoblagich +1 (COMMIT qilinadi),
   *     400 `market_cancelled_pin_invalid` + `details.remaining_attempts`;
   *     5-xatoda `pin_blocked_at` yoziladi va javob — `…_blocked`;
   *   - to'g'ri kod → QR skani bilan AYNAN bir xil MHA ruxsati (muddati
   *     buyurtma soniga qarab, kamida 10 daqiqa — `marketHandoverAuthTtlSeconds`),
   *     `authorized_via = 'pin'`, javobda `method: 'pin'`.
   * Rol doirasi — QR skani bilan bir xil (`resolveMarketHandoverRequester`).
   */
  async verifyMarketCancelledHandoverPin(input: {
    market_id: string;
    pin: string;
    requester: { id: string; roles?: string[] };
  }) {
    const marketId = String(input?.market_id ?? '').trim();
    const pin = String(input?.pin ?? '').trim();
    const requesterId = String(input?.requester?.id ?? '').trim();
    if (!/^\d{1,18}$/.test(marketId) || !requesterId) {
      this.badRequest('market_id yoki requester noto‘g‘ri');
    }
    if (!MARKET_CANCELLED_PIN_RE.test(pin)) {
      this.badRequest('Kod 6 ta raqamdan iborat bo‘lishi kerak');
    }

    const handoverCtx = await this.resolveMarketHandoverRequester(
      input.requester,
    );

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    // Noto'g'ri kod hisoblagichi COMMIT qilingach tashlanadigan xato (aks holda
    // `catch` dagi rollback urinishni o'chirib yuborardi — 5 ta chegara ishlamasdi).
    let failure: RpcException | null = null;
    try {
      const sessionRepo = queryRunner.manager.getRepository(
        MarketCancelledHandoverSession,
      );
      const session = await sessionRepo.findOne({
        where: {
          market_id: marketId,
          scanned_at: IsNull(),
          isDeleted: false,
        },
        order: { createdAt: 'DESC', id: 'DESC' },
        lock: { mode: 'pessimistic_write' },
      });

      if (!session) {
        /**
         * Skan auditi #40: kod bilan ochilgan ruxsat javobi yo'qolsa, sessiya
         * endi «skanerlangan» — qayta urinish uni topmasdi. O'sha xodim va
         * o'sha kod, ruxsat hali amal qilsa — qayta beriladi.
         */
        const retryNow = new Date();
        const authorized = await sessionRepo.findOne({
          where: {
            market_id: marketId,
            scanned_by_user_id: requesterId,
            isDeleted: false,
          },
          order: { scanned_at: 'DESC', id: 'DESC' },
          lock: { mode: 'pessimistic_write' },
        });
        const authExpiresAt = authorized?.authorization_expires_at;
        if (
          authorized?.pin_hash &&
          authorized.authorization_token_hash &&
          authExpiresAt &&
          authExpiresAt.getTime() > retryNow.getTime() &&
          this.handoverPinMatches(authorized, pin)
        ) {
          const reissued = await this.reissueMarketHandoverAuthorization(
            sessionRepo,
            authorized,
            authExpiresAt,
            retryNow,
          );
          await queryRunner.commitTransaction();
          return successRes(reissued, 200, 'Topshirish ruxsati qayta berildi');
        }
      }
      if (!session || !session.pin_hash) {
        throw this.pinError(
          'Faol QR topilmadi — market yangi QR chiqarsin',
          MARKET_CANCELLED_PIN_ERROR.notFound,
        );
      }
      const now = new Date();
      if (session.authorization_token_hash) {
        this.badRequest('QR allaqachon ishlatilgan');
      }
      if (
        session.pin_blocked_at ||
        session.pin_failed_attempts >= MARKET_CANCELLED_PIN_MAX_ATTEMPTS
      ) {
        throw this.pinError(
          '5 marta xato kod kiritildi — market yangi QR chiqarsin',
          MARKET_CANCELLED_PIN_ERROR.blocked,
          0,
        );
      }
      if (session.qr_expires_at.getTime() <= now.getTime()) {
        throw this.pinError(
          'Kod muddati tugagan — market yangi QR chiqarsin',
          MARKET_CANCELLED_PIN_ERROR.expired,
        );
      }

      if (!this.handoverPinMatches(session, pin)) {
        const attempts = (session.pin_failed_attempts ?? 0) + 1;
        const remaining = Math.max(
          0,
          MARKET_CANCELLED_PIN_MAX_ATTEMPTS - attempts,
        );
        session.pin_failed_attempts = attempts;
        if (remaining === 0) {
          session.pin_blocked_at = now;
        }
        await sessionRepo.save(session);
        await queryRunner.commitTransaction();
        failure =
          remaining === 0
            ? this.pinError(
                '5 marta xato kod kiritildi — market yangi QR chiqarsin',
                MARKET_CANCELLED_PIN_ERROR.blocked,
                0,
              )
            : this.pinError(
                `Kod noto‘g‘ri — yana ${remaining} ta urinish qoldi`,
                MARKET_CANCELLED_PIN_ERROR.invalid,
                remaining,
              );
      } else {
        const orderCount = await this.countMarketHandoverCandidates(
          queryRunner.manager,
          marketId,
          handoverCtx,
        );
        const authorization = await this.authorizeMarketHandoverSession(
          sessionRepo,
          session,
          requesterId,
          'pin',
          now,
          orderCount,
        );
        await queryRunner.commitTransaction();

        return successRes(
          authorization,
          200,
          `Marketga topshirish uchun ${Math.round(authorization.ttl_seconds / 60)} daqiqalik ruxsat kod bilan ochildi`,
        );
      }
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    // Bu yerga faqat noto'g'ri kod (hisoblagich saqlangan) bilan keladi.
    throw (
      failure ??
      this.pinError('Kod tekshirilmadi', MARKET_CANCELLED_PIN_ERROR.invalid)
    );
  }

  /**
   * QR talab qilinmaydigan market (skan auditi #43): topshirishlar baribir
   * «sessiya»ga yig'iladi — «Topshirilgan» partiyalari (`handover-batches.ts`)
   * sessiyaning `consumed_at` vaqti bo'yicha tuziladi; sessiyasiz har skan
   * alohida «partiya» bo'lib, ro'yxatda umuman ko'rinmasdi.
   *
   * Bitta xodim + market uchun ichki sessiya (QR ruxsati bilan bir xil muddat —
   * buyurtma soniga qarab, kamida 10 daqiqa): QR/kod/ruxsat tokeni YO'Q (`authorization_token_hash` NULL —
   * QR talab qilinadigan yo'lda token bilan topilmaydi, `scanned_at` bor — kod
   * yo'li ham topmaydi). Parallel skanlar advisory qulf bilan bitta sessiyaga.
   */
  private async openNoQrHandoverSession(
    manager: EntityManager,
    marketId: string,
    requesterId: string,
    handoverCtx: { isHq: boolean; branchId: string | null },
    now: Date,
    // `admin` — superadmin QR'siz topshirishi (2026-12-08): xuddi shu ichki
    // sessiya, lekin `no_qr` partiyasi bilan aralashmaydi.
    via: Extract<MarketHandoverAuthorizedVia, 'no_qr' | 'admin'> = 'no_qr',
  ): Promise<MarketCancelledHandoverSession> {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${via}_handover:${marketId}:${requesterId}`,
    ]);
    const sessionRepo = manager.getRepository(MarketCancelledHandoverSession);
    const live = await sessionRepo.findOne({
      where: {
        market_id: marketId,
        scanned_by_user_id: requesterId,
        authorized_via: via,
        authorization_expires_at: MoreThan(now),
        isDeleted: false,
      },
      order: { createdAt: 'DESC' },
      lock: { mode: 'pessimistic_write' },
    });
    if (live) return live;
    const ttlSeconds = marketHandoverAuthTtlSeconds(
      await this.countMarketHandoverCandidates(manager, marketId, handoverCtx),
    );
    return sessionRepo.save(
      sessionRepo.create({
        market_id: marketId,
        // Noyob (indeks talab qiladi), lekin hech qachon skanerlanmaydi.
        qr_token_hash: this.hashHandoverToken(
          this.generateHandoverToken('MCR'),
        ),
        qr_expires_at: now,
        scanned_at: now,
        scanned_by_user_id: requesterId,
        authorization_token_hash: null,
        authorization_expires_at: new Date(now.getTime() + ttlSeconds * 1000),
        authorized_via: via,
        consumed_at: null,
        pin_hash: null,
        pin_failed_attempts: 0,
        pin_blocked_at: null,
      }),
    );
  }

  async completeMarketCancelledHandover(input: {
    market_id: string;
    order_ids: string[];
    authorization_token?: string;
    manual_overrides?: Array<{ order_id: string; reason: string }>;
    /**
     * Ro'yxatdan BELGILAB topshirildi (skan emas) — ega qarori 2026-12-08:
     * «barchasini yoki bir nechtasini belgilab topshirish». Faqat iz uchun
     * (tracking `metadata.selected`); ruxsat qoidalari o'zgarmaydi.
     */
    selected?: boolean;
    /**
     * Superadmin market QR/PIN'isiz topshiradi (ega qarori 2026-12-08, BeePost
     * `ADMIN_OVERRIDE`): yopiq ro'yxatdagi sabab (`ADMIN_HANDOVER_REASONS`),
     * `other` uchun izoh majburiy. Faqat SUPERADMIN; token va
     * `manual_overrides` bilan birga yuborilmaydi. Usul — `admin`.
     */
    admin_override?: { reason?: string; comment?: string } | null;
    requester: { id: string; roles?: string[] };
  }) {
    const marketId = String(input?.market_id ?? '').trim();
    const requesterId = String(input?.requester?.id ?? '').trim();
    const authorizationToken = String(input?.authorization_token ?? '').trim();
    const selected = input?.selected === true;
    const adminOverride = input?.admin_override
      ? {
          reason: String(input.admin_override.reason ?? '').trim(),
          comment: String(input.admin_override.comment ?? '').trim(),
        }
      : null;
    const orderIds = Array.from(
      new Set(
        (input?.order_ids ?? []).map((id) => String(id).trim()).filter(Boolean),
      ),
    );
    const manualOverrides = (input?.manual_overrides ?? [])
      .map((item) => ({
        order_id: String(item?.order_id ?? '').trim(),
        reason: String(item?.reason ?? '').trim(),
      }))
      .filter((item) => item.order_id && item.reason);
    const manualOverrideByOrderId = new Map(
      manualOverrides.map((item) => [item.order_id, item.reason]),
    );

    if (!marketId || !requesterId) {
      this.badRequest('market_id va requester majburiy');
    }
    if (!orderIds.length) {
      this.badRequest('order_ids majburiy');
    }
    if (manualOverrideByOrderId.size !== manualOverrides.length) {
      this.badRequest('manual_overrides ichida takror order bor');
    }
    const invalidManualOverrideReasons = manualOverrides.filter(
      (item) =>
        item.reason.length > CANCELLED_HANDOVER_MANUAL_REASON_MAX_LENGTH ||
        !CANCELLED_HANDOVER_MANUAL_REASONS.has(item.reason),
    );
    if (invalidManualOverrideReasons.length) {
      this.badRequest('manual_overrides.reason noto‘g‘ri yoki juda uzun');
    }
    const invalidManualOverrideIds = [...manualOverrideByOrderId.keys()].filter(
      (orderId) => !orderIds.includes(orderId),
    );
    if (invalidManualOverrideIds.length) {
      this.badRequest(
        `manual_overrides faqat tanlangan orderlar uchun bo'lishi kerak: ${invalidManualOverrideIds.join(', ')}`,
      );
    }
    if (adminOverride) {
      const isSuperadmin = (input.requester?.roles ?? []).some(
        (role) =>
          String(role ?? '')
            .trim()
            .toLowerCase() === Roles.SUPERADMIN,
      );
      if (!isSuperadmin) {
        this.forbidden(
          'Market QR’isiz topshirish faqat superadmin uchun ruxsat etilgan',
        );
      }
      const overrideError = adminHandoverOverrideError(adminOverride);
      if (overrideError) this.badRequest(overrideError);
      if (authorizationToken || manualOverrides.length) {
        this.badRequest(
          'admin_override authorization_token yoki manual_overrides bilan birga yuborilmaydi',
        );
      }
    }

    const handoverCtx = await this.resolveMarketHandoverRequester(
      input.requester,
    );

    const [market] = await this.lookup.getMarketsByIds([marketId]);
    if (!market) {
      this.badRequest('Market topilmadi');
    }
    /**
     * ⚠️ MARKET QR — SUKUT BO'YICHA MAJBURIY, ADMIN O'CHIRA OLADI (ega qarori
     * 2026-11-23, skan auditi #43).
     *
     * Har market uchun `cancelled_handover_qr_required` sukut bo'yicha `true`:
     * bekor buyurtma marketga faqat uning QR'i (yoki kodi) bilan ochilgan
     * ruxsat ichida topshiriladi. Superadmin/admin aniq bir market uchun
     * o'chirib qo'ygan bo'lsa (`false`) — QR so'ralmaydi, oqim o'sha: skan
     * yoki «QR buzilgan» bilan qo'lda topshirish (usul `no_qr` / `manual`).
     * Bayroqni faqat superadmin/admin o'zgartiradi (gateway).
     *
     * Tarix: 2026-10-02 (9f735161) bayroqqa qaramay QR har doim talab
     * qilinardi, frontend esa bayroq `false` bo'lsa tokensiz yuborardi — bunday
     * marketga topshirish butunlay to'xtab qolardi.
     */
    const isQrRequired = market.cancelled_handover_qr_required !== false;
    if (isQrRequired && !authorizationToken && !adminOverride) {
      this.badRequest('authorization_token majburiy (market QR skan qilinsin)');
    }
    if (
      isQrRequired &&
      !adminOverride &&
      !authorizationToken.startsWith('MHA-')
    ) {
      this.badRequest('authorization_token noto‘g‘ri');
    }

    // fL79tFbs (BG2) — topshirish JOYI: HQ xodimi (SA/admin ham) — HQ, filial
    // xodimi — o'z filiali. Topshiriladigan buyurtmalar aynan shu joyda turgani
    // pastdagi holder filtri bilan kafolatlanadi.
    const handoverBranchId = handoverCtx.isHq
      ? ((await this.lookup.getHqBranchId()) ?? handoverCtx.branchId)
      : handoverCtx.branchId;
    const handoverBranchName = await this.resolveBranchName(handoverBranchId);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let handedOverOrders: Order[] = [];
    /** Shu marketga avvalroq topshirilganlar (qayta skan — idempotent javob). */
    let alreadyHandedIds: string[] = [];
    // zkRab9M2 (BG6): ruxsat usuli (`qr` | `pin`) — jurnal uchun tranzaksiyadan keyin ham.
    let authorizedVia: Extract<CancelHandoverMethod, 'qr' | 'pin'> | null =
      null;
    try {
      const sessionRepo = queryRunner.manager.getRepository(
        MarketCancelledHandoverSession,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);

      const now = new Date();
      let session: MarketCancelledHandoverSession | null = null;
      if (adminOverride) {
        // Superadmin QR'siz: token yo'q, topshirishlar ichki `admin` sessiyasiga
        // («Topshirilgan» partiyasi) yig'iladi.
        session = await this.openNoQrHandoverSession(
          queryRunner.manager,
          marketId,
          requesterId,
          handoverCtx,
          now,
          'admin',
        );
      } else if (isQrRequired) {
        session = await sessionRepo.findOne({
          where: {
            authorization_token_hash:
              this.hashHandoverToken(authorizationToken),
            isDeleted: false,
          },
          lock: { mode: 'pessimistic_write' },
        });

        if (!session || !session.authorization_expires_at) {
          this.forbidden('Topshirish ruxsati topilmadi');
        }
        if (String(session.market_id) !== marketId) {
          this.forbidden('Ruxsat boshqa market uchun berilgan');
        }
        if (String(session.scanned_by_user_id ?? '') !== requesterId) {
          this.forbidden('Ruxsat boshqa xodimga tegishli');
        }
        // SKAN = TOPSHIRISH (ega qarori 2026-11-15, BeePost 7182e81d): ruxsat muddati ichida KO'P MARTA
        // ishlatiladi — xodim har posilkani skanerlaganda alohida `complete([id])` keladi (ilgari bir martalik
        // edi: `consumed_at` bo'lsa 403, ya'ni skanerlanganlar oxirida bitta so'rov bilan yuborilardi). Parallel
        // so'rovlar sessiya qatoridagi `pessimistic_write` qulfi bilan navbatga tushadi. `consumed_at` endi —
        // sessiyaning BIRINCHI topshirish vaqti (partiya vaqti, pastda).
        if (session.authorization_expires_at.getTime() <= now.getTime()) {
          this.forbidden(
            'Topshirish ruxsati muddati tugagan — market yangi QR chiqarsin',
          );
        }
      } else {
        session = await this.openNoQrHandoverSession(
          queryRunner.manager,
          marketId,
          requesterId,
          handoverCtx,
          now,
        );
      }

      // QR'siz marketning ichki sessiyasi (`no_qr`) va superadmin QR'siz
      // topshirishi (`admin`) — «qr/pin» ruxsati emas.
      authorizedVia =
        isQrRequired && !adminOverride && session
          ? marketHandoverMethodOf(session)
          : null;
      // «Topshirilgan» partiyasi = market + `market_handover_at` + xodim (`handover-batches.ts`), sessiya esa
      // `consumed_at` bilan tanib olinadi. Shuning uchun bitta sessiyadagi HAR skan sessiyaning birinchi
      // topshirish vaqti bilan yoziladi — partiya bitta bo'lib qoladi. Haqiqiy vaqt — `last_handover_at` va tracking.
      const batchAt = session?.consumed_at ?? now;

      // F3 — HQ xodimi HQda turgan orderlarni, filial xodimi esa FAQAT o'z
      // filialida turgan bekor orderlarni topshira oladi.
      const holderFilter = handoverCtx.isHq
        ? { holder_type: OrderHolderType.HQ }
        : {
            holder_type: OrderHolderType.BRANCH,
            holder_branch_id: handoverCtx.branchId ?? '',
          };
      handedOverOrders = await orderRepo.find({
        where: {
          id: In(orderIds),
          market_id: marketId,
          status: Order_status.CANCELLED,
          ...holderFilter,
          canceled_post_id: IsNull(),
          isDeleted: false,
        },
        lock: { mode: 'pessimistic_write' },
      });

      if (handedOverOrders.length !== orderIds.length) {
        /**
         * ⚠️ QAYTA SKAN — «ALLAQACHON TOPSHIRILGAN», 400 EMAS (skan auditi
         * 2026-11-23, #38/#87). Gateway 8 s da voz kechsa ham tranzaksiya
         * commit bo'ladi; operator qayta skanerlasa buyurtma endi
         * `returned_to_market` va ilgari umumiy 400 olardi — ekran topshirilgan
         * posilkani «xato» deb ko'rsatardi. Shu marketga topshirilganlar
         * `already_handed_order_ids` da qaytadi, qolganlari avvalgidek 400.
         */
        const pickedIds = new Set(handedOverOrders.map((o) => String(o.id)));
        const missingIds = orderIds.filter((id) => !pickedIds.has(id));
        const alreadyHanded = await orderRepo.find({
          where: {
            id: In(missingIds),
            market_id: marketId,
            status: Order_status.RETURNED_TO_MARKET,
            isDeleted: false,
          },
          select: ['id'],
        });
        alreadyHandedIds = alreadyHanded.map((order) => String(order.id));
        if (alreadyHandedIds.length !== missingIds.length) {
          this.badRequest(
            'Tanlangan orderlarning ayrimlari marketga tegishli emas, CANCELLED emas, yoki sizning filialingizda/HQda turmagan',
          );
        }
      }
      // VkKDSNNn: Markaziy ombor buyurtmasi marketga topshirilmaydi — 409
      // (hammasi-yoki-hech biri; HQ id noma'lum — 503). HQ id filial xodimi
      // uchun ham shu yerda so'raladi (faqat ombor buyurtmasi bo'lsa).
      await this.assertNoHqWarehouseMarketHandover(handedOverOrders);

      for (const order of handedOverOrders) {
        const manualOverrideReason = manualOverrideByOrderId.get(
          String(order.id),
        );
        const previousStatus = order.status;
        const previousHolderType = order.holder_type ?? null;
        const previousHolderBranchId = order.holder_branch_id ?? null;
        const previousHolderCourierId = order.holder_courier_id ?? null;

        // F4 — bekor buyurtma marketga topshirilganda RETURNED_TO_MARKET
        // (ilgari CLOSED — QR-siz markReturnedToMarket yo'li bilan nomuvofiq edi).
        order.status = Order_status.RETURNED_TO_MARKET;
        order.holder_type = OrderHolderType.MARKET;
        order.holder_branch_id = null;
        order.holder_courier_id = null;
        order.return_requested = false;
        order.last_handover_at = now;
        order.last_handover_by = requesterId;
        // fL79tFbs (BG2) — usul va joy buyurtmada ham saqlanadi (ro'yxat uchun).
        // zkRab9M2 (BG6) — market ruxsati kod bilan ochilgan bo'lsa `pin`.
        const handoverMethod: CancelHandoverMethod = manualOverrideReason
          ? 'manual'
          : adminOverride
            ? 'admin'
            : isQrRequired
              ? (authorizedVia ?? 'qr')
              : 'no_qr';
        order.market_handover_at = batchAt;
        order.market_handover_by = this.numericActorId(requesterId);
        order.market_handover_method = handoverMethod;
        order.market_handover_branch_id = handoverBranchId;
        await orderRepo.save(order);

        await this.custody.createTrackingEvent(
          {
            order_id: String(order.id),
            from_status: previousStatus,
            to_status: Order_status.RETURNED_TO_MARKET,
            changed_by: requesterId,
            changed_by_role: this.custody.toTrackingRole(input.requester.roles),
            note:
              (manualOverrideReason
                ? `Bekor qilingan order market ${marketId}ga QR buzilgani sabab qo'lda tasdiqlanib topshirildi: ${manualOverrideReason}`
                : adminOverride
                  ? `Bekor qilingan order market ${marketId}ga superadmin tomonidan market QR'isiz topshirildi: ${ADMIN_HANDOVER_REASON_LABELS[adminOverride.reason as keyof typeof ADMIN_HANDOVER_REASON_LABELS] ?? adminOverride.reason}${adminOverride.comment ? ` (${adminOverride.comment})` : ''}`
                  : handoverMethod === 'pin'
                    ? `Bekor qilingan order market ${marketId}ga kod tasdiqi bilan topshirildi`
                    : isQrRequired
                      ? `Bekor qilingan order market ${marketId}ga QR tasdiqi bilan topshirildi`
                      : `Bekor qilingan order market ${marketId}ga QR talab qilinmasdan topshirildi`) +
              (selected && !manualOverrideReason
                ? ' (ro‘yxatdan belgilab)'
                : ''),
            // fL79tFbs (BG2): QR yo'li ham aniq `action` + `metadata` bilan
            // (ilgari ikkalasi ham bo'sh — usul faqat izoh matnidan taxmin qilinardi).
            action:
              handoverMethod === 'manual'
                ? CANCEL_HANDOVER_TRACKING_ACTION.manual
                : handoverMethod === 'admin'
                  ? CANCEL_HANDOVER_TRACKING_ACTION.admin
                  : handoverMethod === 'pin'
                    ? CANCEL_HANDOVER_TRACKING_ACTION.pin
                    : CANCEL_HANDOVER_TRACKING_ACTION.qr,
            metadata: {
              method: handoverMethod,
              market_id: marketId,
              branch_id: handoverBranchId,
              branch_name: handoverBranchName,
              from_holder_type: previousHolderType,
              handover_session_id: session ? String(session.id) : null,
              ...(manualOverrideReason
                ? { manual_override: true, manual_reason: manualOverrideReason }
                : {}),
              ...(adminOverride
                ? {
                    admin_override: true,
                    admin_reason: adminOverride.reason,
                    ...(adminOverride.comment
                      ? { admin_comment: adminOverride.comment }
                      : {}),
                  }
                : {}),
              ...(selected && !manualOverrideReason ? { selected: true } : {}),
            },
          },
          trackingRepo,
        );

        await this.custody.createCustodyEvent(
          {
            order_id: String(order.id),
            from_holder_type: previousHolderType,
            to_holder_type: OrderHolderType.MARKET,
            from_branch_id: previousHolderBranchId,
            to_branch_id: null,
            from_courier_id: previousHolderCourierId,
            to_courier_id: null,
            changed_by: requesterId,
            changed_by_role: this.custody.toTrackingRole(input.requester.roles),
            note: manualOverrideReason
              ? `Bekor qilingan order market ${marketId}ga qo'lda tasdiqlanib topshirildi: ${manualOverrideReason}`
              : adminOverride
                ? `Bekor qilingan order market ${marketId}ga superadmin tomonidan market QR'isiz topshirildi`
                : `Bekor qilingan order market ${marketId}ga topshirildi`,
          },
          custodyRepo,
        );

        await this.syncOrderToSearch(order, queryRunner.manager);
      }

      // Partiya vaqti faqat BIRINCHI topshirishda yoziladi (keyingi skanlar uni o'zgartirmaydi — `batchAt`).
      if (session && !session.consumed_at && handedOverOrders.length) {
        session.consumed_at = now;
        await sessionRepo.save(session);
      }
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    await this.activityLog.log({
      entity_type: 'Market',
      entity_id: marketId,
      action: ActivityAction.STATUS_CHANGE,
      old_value: { status: Order_status.CANCELLED },
      new_value: { status: Order_status.RETURNED_TO_MARKET },
      ...this.custody.auditActor(input.requester),
      metadata: {
        handover_type: adminOverride
          ? 'market_cancelled_admin_override'
          : isQrRequired
            ? 'market_cancelled_qr'
            : 'market_cancelled_without_qr',
        qr_required: isQrRequired,
        selected,
        ...(adminOverride
          ? {
              admin_reason: adminOverride.reason,
              ...(adminOverride.comment
                ? { admin_comment: adminOverride.comment }
                : {}),
            }
          : {}),
        // zkRab9M2 (BG6): market ruxsati qanday ochilgan — `qr` | `pin`.
        authorized_via: authorizedVia,
        order_count: handedOverOrders.length,
        manual_override_count: manualOverrideByOrderId.size,
        manual_overrides: [...manualOverrideByOrderId.entries()].map(
          ([order_id, reason]) => ({ order_id, reason }),
        ),
        order_ids: handedOverOrders
          .slice(0, 20)
          .map((order) => String(order.id)),
      },
    });

    // G4 — TASHQI SINXRON. Bekor qilingan mol jismonan marketga qaytdi;
    // hamkor (BeePost) buni bilishi uchun ALOHIDA signal chiqariladi. Elchining
    // o'z statusi CLOSED qoladi (rollback/return shartlari CLOSED'ga bog'liq),
    // lekin hamkorga `returned_to_market` yuboriladi — BeePost uni
    // CANCELLED_SENT + 'return' amaliga xaritalaydi. Dedup (partner_id,
    // order_id, new_status) to'smaydi: oldin 'cancelled' ketgan, bu boshqa status.
    for (const order of handedOverOrders) {
      try {
        void this.queueExternalStatusSync(
          order,
          'canceled',
          Order_status.CANCELLED,
          Order_status.RETURNED_TO_MARKET,
        );
      } catch {
        // Best-effort: topshirishning o'zi allaqachon durable (commit bo'lgan).
      }
    }

    return successRes(
      {
        market_id: marketId,
        closed_count: handedOverOrders.length,
        order_ids: handedOverOrders.map((order) => String(order.id)),
        already_handed_order_ids: alreadyHandedIds,
      },
      200,
      handedOverOrders.length
        ? 'Bekor qilingan buyurtmalar marketga topshirildi va yopildi'
        : 'Buyurtmalar allaqachon marketga topshirilgan',
    );
  }

  /**
   * (52NJNGaH) `updateFull` dagi `items` — ESKI SATRLAR O'CHIRILISHIDAN OLDIN
   * tekshiriladi va normallashtiriladi.
   *
   * Ilgari `replaceOrderItems` avval hamma satrni o'chirib, keyin faqat
   * `{product_id, quantity}` yozardi: tashqi (katalogsiz, `product_id = null`)
   * buyurtmada `product_name` butunlay yo'qolardi, bo'sh yoki `product_id`
   * siz ro'yxat esa buyurtmani MAHSULOTSIZ qoldirardi (qaytarib bo'lmaydi).
   *
   * Qoidalar (yaratishdagi IDG1z5y9 bilan bir xil):
   *  - ro'yxat bo'sh bo'lmasin — buyurtmada kamida bitta mahsulot bo'ladi;
   *  - har satrda `product_id` (raqam) YOKI bo'sh bo'lmagan `product_name`;
   *  - `quantity` — butun son, kamida 1 (berilmasa 1).
   * Xato — 400, bazaga hech narsa tegmaydi.
   */
  private normalizeReplacementItems(
    items: Array<
      {
        product_id?: string | null;
        product_name?: string | null;
        quantity?: number;
      } & Partial<ReceiptItemColumns>
    >,
  ): Array<
    {
      product_id: string | null;
      product_name: string | null;
      quantity: number;
    } & Partial<ReceiptItemColumns>
  > {
    if (!Array.isArray(items) || !items.length) {
      this.badRequest(
        "items bo'sh bo'lmasligi kerak — buyurtmada kamida bitta mahsulot bo'ladi",
      );
    }

    return items.map((item, index) => {
      const rawProductId = item?.product_id;
      const productId =
        rawProductId === null || typeof rawProductId === 'undefined'
          ? ''
          : String(rawProductId).trim();
      const productName =
        typeof item?.product_name === 'string' ? item.product_name.trim() : '';

      if (!productId && !productName) {
        this.badRequest(
          `items[${index}]: product_id yoki product_name bo'lishi kerak`,
        );
      }
      if (productId && !/^\d+$/.test(productId)) {
        this.badRequest(`items[${index}].product_id raqam bo'lishi kerak`);
      }
      if (productName.length > 255) {
        this.badRequest(
          `items[${index}].product_name 255 belgidan oshmasligi kerak`,
        );
      }

      const quantity =
        item?.quantity === null || typeof item?.quantity === 'undefined'
          ? 1
          : Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) {
        this.badRequest(
          `items[${index}].quantity kamida 1 bo'lgan butun son bo'lishi kerak`,
        );
      }

      return {
        product_id: productId || null,
        product_name: productName || null,
        quantity,
        ...pickReceiptColumns(item),
      };
    });
  }

  /**
   * (52NJNGaH) Buyurtma satrlarini almashtiradi — `product_name` ham yoziladi.
   * O'chirish va yozish chaqiruvchining TRANZAKSIYASIDA (`manager`): yozish
   * yiqilsa eski satrlar ham qaytadi (ilgari tranzaksiyasiz edi).
   * `items` oldindan `normalizeReplacementItems` dan o'tgan bo'lishi shart.
   *
   * BE-135: `hadReceipt` — eski satrlarda chek ma'lumoti bor. Chek maydonisiz
   * kelgan satrga ayni mahsulotning eski chek ustunlari ko'chadi
   * (`carryReceiptColumns`) — tahrir ularni jimgina yo'qotmasin.
   * `receiptLost` — chekli satr umuman qolmadi (hamma mahsulot almashdi).
   */
  private async replaceOrderItems(
    orderId: string,
    items: Array<
      {
        product_id: string | null;
        product_name: string | null;
        quantity: number;
      } & Partial<ReceiptItemColumns>
    >,
    manager: EntityManager,
    hadReceipt = false,
  ): Promise<{ receiptLost: boolean }> {
    const itemRepo = manager.getRepository(OrderItem);
    const receiptItems = hadReceipt
      ? await loadReceiptItems(itemRepo, orderId)
      : [];
    await itemRepo.delete({ order_id: orderId });

    const rows = carryReceiptColumns(items, receiptItems).map((item) => ({
      product_id: item.product_id,
      product_name: item.product_name,
      quantity: item.quantity,
      order_id: orderId,
      ...pickReceiptColumns(item),
    }));

    // Use explicit insert so order_id is always written and never treated as DEFAULT/null.
    await itemRepo.createQueryBuilder().insert().values(rows).execute();

    return {
      receiptLost:
        receiptItems.length > 0 && !rows.some((row) => row.commitent_tin),
    };
  }

  /**
   * Yaratishdagi `paid_online_amount` (fix3b): berilmasa 0; berilsa son,
   * 0 ≤ qiymat ≤ total_price (tiyin aniqligida). Aks holda 400 — yozilsa
   * sotuv kuryerdan yig'ilmaydigan naqdni noto'g'ri hisoblardi.
   */
  private resolveCreatePaidOnlineAmount(
    raw: number | string | null | undefined,
    totalPrice: number | undefined,
  ): number {
    if (raw === undefined || raw === null || raw === '') {
      return 0;
    }
    const amount = typeof raw === 'number' ? raw : Number(String(raw).trim());
    const total = Number(totalPrice ?? 0);
    if (
      !Number.isFinite(amount) ||
      !Number.isFinite(total) ||
      toTiyin(amount) < 0 ||
      toTiyin(amount) > toTiyin(total)
    ) {
      this.badRequest(
        `paid_online_amount (${String(raw)}) 0 dan kichik yoki buyurtma ` +
          `summasidan (${String(totalPrice ?? 0)}) katta bo'lmasligi kerak`,
      );
    }
    return toTiyin(amount) / 100;
  }

  /**
   * IDG1z5y9 — ikkilamchi himoya (gateway DTO dan tashqari). `create` ga
   * HTTP'dan tashqari yo'llar ham keladi (AI tasdig'i, hamkor posilkasi,
   * telegram bot, ichki RPC) — ular ValidationPipe'dan o'tmaydi. Manfiy summa
   * yoki 1 dan kichik / kasr miqdor bilan buyurtma bazaga YOZILMAYDI.
   */
  private assertCreateAmounts(dto: {
    total_price?: number;
    items?: Array<{ quantity?: number }>;
  }): void {
    if (dto.total_price !== undefined && dto.total_price !== null) {
      const total = Number(dto.total_price);
      if (!Number.isFinite(total) || total < 0) {
        this.badRequest("total_price 0 dan kichik bo'lmasligi kerak");
      }
    }
    for (const item of dto.items ?? []) {
      if (item?.quantity === undefined || item?.quantity === null) continue;
      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) {
        this.badRequest(
          'Mahsulot miqdori (quantity) kamida 1 va butun son bo‘lishi kerak',
        );
      }
    }
  }

  /**
   * 6kHnNH9j: manba (`fulfillment`, `warehouse/order-warehouse.service.ts`).
   * Ombor tanlansa — buyurtma ombor filialida «qabul qilingan» bo'lib, band
   * bilan BITTA tranzaksiyada yaratiladi; band bo'lmasa (yetmadi, to'xtatildi,
   * catalog javob bermadi) — tranzaksiya qaytariladi va butun buyurtma HQ
   * bilan yaratiladi (qaror 4: bo'linmaydi).
   * 2026-11-13: HQ xodimi (SA/ADMIN/REGISTRATOR) yaratgani — `new`, HQ'da;
   * «qabul qilingan» holatga `receiveNewOrders` da o'tadi.
   */
  async create(
    rawDto: Parameters<OrderLifecycleService['createOnce']>[0],
    requester?: { id: string; roles?: string[] },
    opts?: Parameters<OrderLifecycleService['createOnce']>[2],
  ) {
    // VkKDSNNn: pochtaga biriktirish muddati shu nuqtadan hisoblanadi.
    const startedAt = Date.now();
    // IR2OHIiN: mahsulotsiz / tumansiz buyurtma YARATILMAYDI — ombor rejasi
    // va tranzaksiyadan OLDIN (hamkor/integratsiya yo'li bundan mustasno).
    const dto = isIntegrationOrderCreate(rawDto, requester)
      ? rawDto
      : {
          ...rawDto,
          ...(await resolveOrderCreateContent(rawDto, this.lookup)),
        };
    const warehousePlan =
      (await this.orderWarehouse?.planCreate(dto, requester)) ?? null;
    if (warehousePlan) {
      try {
        return await this.createOnce(
          dto,
          requester,
          opts,
          warehousePlan,
          startedAt,
        );
      } catch (error) {
        if (!isWarehouseReserveFallback(error)) throw error;
      }
    }
    return this.createOnce(dto, requester, opts, null);
  }

  private async createOnce(
    rawDto: {
      market_id: string;
      customer_id: string;
      /** 6kHnNH9j: `auto` | `hq` (gateway); berilmasa — HQ (ichki yo'llar). */
      fulfillment?: string | null;
      where_deliver?: Where_deliver;
      total_price?: number;
      to_be_paid?: number;
      paid_amount?: number;
      /**
       * Mijoz oldindan (onlayn / hamkor orqali) to'lagan qism — fix3b.
       * `createPartnerShipment` `subtotal − cod_amount` ni yuboradi.
       * 0 ≤ qiymat ≤ total_price; faqat imtiyozli/ichki chaqiruvdan.
       */
      paid_online_amount?: number | string | null;
      status?: Order_status;
      comment?: string | null;
      operator?: string | null;
      operator_id?: string | null;
      /** VRyloH62: gateway hal qilgan operator raqamlari (1- va 2-). */
      operator_phone?: string | null;
      secondary_operator_phone?: string | null;
      post_id?: string | null;
      canceled_post_id?: string | null;
      sold_at?: string | null;
      branch_id?: string | null;
      home_branch_id?: string | null;
      current_batch_id?: string | null;
      courier_id?: string | null;
      assigned_at?: string | Date | null;
      return_reason?: string | null;
      district_id?: string | null;
      region_id?: string | null;
      address?: string | null;
      /** txmkXVBa: qo'shimcha raqam nusxasi (gateway qo'lda yaratish yo'li). */
      extra_number?: string | null;
      qr_code_token?: string | null;
      parent_order_id?: string | null;
      /**
       * (lQjt6sKP) ALMASHTIRISH: shu yangi buyurtma qaysi YETKAZILGAN eski
       * buyurtma o'rniga ketadi (`order-replacement.ts`). Eski buyurtma puli
       * o'zgarmaydi; yangisini sotish kuryer tasdig'isiz to'siladi.
       */
      replaced_order_id?: string | null;
      external_id?: string | null;
      /** Kiruvchi qop (batch) — hamkor yuborgan guruh ma'lumoti. */
      external_batch_ref?: string | null;
      external_batch_token?: string | null;
      external_batch_size?: number | null;
      source?: Order_source;
      /** T8: maxsus belgilar — `normalizeSpecialCategories` (bot/hamkor DTO'siz keladi). */
      special_categories?: unknown;
      /** BE-135: chekdagi yetkazish (hamkor `delivery_price`), pulga kirmaydi. */
      customer_delivery_price?: number | null;
      items?: Array<
        {
          product_id?: string | null;
          product_name?: string | null;
          quantity?: number;
        } & Partial<ReceiptItemColumns>
      >;
    },
    requester?: { id: string; roles?: string[] },
    // vncdmXOy: ai-confirm'dan kelgan AI belgisi (order-service controller
    // oq ro'yxatdan o'tkazgan) — CREATED yozuvining metadata'siga qo'shiladi.
    // Celz3rKJ: `createdVia` — yaratish kanali (controller oq ro'yxati,
    // hozir faqat 'bot'); DTO'dagi `created_via` HECH QACHON o'qilmaydi.
    // `verifiedOperatorId` — formada tanlangan, gateway tekshirgan operator
    // (payload yuqori darajasidan); DTO'dagi `operator_id` dan USTUN.
    opts?: {
      auditMetadata?: Record<string, unknown> | null;
      createdVia?: OrderCreatedVia | null;
      verifiedOperatorId?: string | null;
      /**
       * Ega 2026-12-09 (BeePost kabi): Telegram botda yaratilgan, market bot
       * guruhida tasdiqlanadigan buyurtma — `created` (Elchi xodimlari
       * ko'rmaydi), tasdiqlangach `new` (`marketConfirmOrders`). Faqat
       * controller oq ro'yxatidan (ai-confirm kaliti bilan) va faqat market
       * tomoni (market / market operatori) yaratganda; ombor buyurtmasi —
       * avvalgidek.
       */
      awaitMarketConfirm?: boolean;
      /**
       * Rizo qopi (ega 2026-12-09): Partner API posilkasi skanergacha
       * yashirin (`orders.intake_hidden`). FAQAT controller hamkor yaratish
       * yo'li (`partner:<pid>:…` kaliti + o'sha hamkor so'rovchisi) beradi.
       */
      intakeHidden?: boolean;
    },
    warehousePlan: WarehouseCreatePlan | null = null,
    /** VkKDSNNn: `create()` boshlangan vaqt (pochtaga biriktirish muddati). */
    startedAt: number = Date.now(),
  ) {
    // fix3 C6 (RBAC-05, LC-07, LC-14): SUPERADMIN/ADMIN dan boshqa
    // yaratuvchining hayot sikli/saqlash maydonlari olib tashlanadi —
    // buyurtma DOIM NEW, kuryersiz va pochtasiz.
    const dto = this.sanitizeCreateDtoForRequester(rawDto, requester);
    this.assertCreateAmounts(dto);
    // T8: DTO'ni chetlab o'tadigan yo'llar (bot, hamkor, ichki) ham shu
    // qoidadan o'tadi; berilmasa — `[]`, natija kanonik tartibda.
    const specialCategories = normalizeSpecialCategories(
      dto.special_categories,
    );
    if (!specialCategories.ok) {
      this.badRequest(specialCategories.message);
    }
    // (lQjt6sKP) shakl tranzaksiyadan OLDIN; egalik/holat/takror — ichida, qulf bilan.
    const replacedOrderId = normalizeReplacedOrderId(dto.replaced_order_id);
    // fix3b: hamkor prepaid summasi endi SAQLANADI (tozalashdan keyin —
    // market/filial xodimidan kelgani allaqachon olib tashlangan).
    const paidOnlineAmount = this.resolveCreatePaidOnlineAmount(
      dto.paid_online_amount,
      dto.total_price,
    );
    const roles = new Set(
      (requester?.roles ?? []).map((role) => String(role).toLowerCase()),
    );
    // Ega 2026-11-11: faqat market operatori o'zi bo'ladi; registrator
    // operator EMAS — tanlamasa buyurtma operatorsiz (null).
    const isOperatorRequester = roles.has(Roles.MARKET_OPERATOR);
    // Formadagi tanlov faqat ishonchli yo'ldan (gateway tekshiruvi): admin
    // bo'lmagan so'rovchining `dto.operator_id` si yuqorida olib tashlangan.
    const operatorId =
      opts?.verifiedOperatorId ??
      dto.operator_id ??
      (isOperatorRequester ? (requester?.id ?? null) : null);

    // 6kHnNH9j: ombor buyurtmasi — darhol viloyat filialida (HQ qabuli va
    // pochtasiz), kuryerga biriktirishga tayyor.
    // VkKDSNNn: Markaziy ombor (`kind: 'HQ'`) — HQ'da qabul qilingan
    // (`branch_id` = HQ id), egalik HQ; pochta commit'dan keyin biriktiriladi.
    // Ega 2026-11-13 / 2026-11-14: xodim (SA/ADMIN/REGISTRATOR/MANAGER,
    // market emas) yaratsa — QAYERDA yaratilsa ham oddiy buyurtma kabi
    // `new`, yaratilgan joyda (`resolveBranchIdForOrder`: HQ xodimi — HQ,
    // menejer / filial registratori — o'z filiali); band yaratishda. Keyin
    // oddiy oqim: HQ qabuli (`receiveNewOrders`) yoki filial paketi.
    const hqWarehousePlan = warehousePlan?.kind === 'HQ' ? warehousePlan : null;
    const warehouseAwaitsReceive =
      Boolean(warehousePlan) && isStaffWarehouseCreator(requester);
    const resolvedBranchId =
      warehousePlan && !warehouseAwaitsReceive
        ? warehousePlan.branch_id
        : await this.resolveBranchIdForOrder(dto.branch_id, requester);
    const resolvedHolder = await this.resolveHolderFromState(
      resolvedBranchId,
      dto.courier_id ?? null,
    );
    const awaitsMarketConfirm =
      opts?.awaitMarketConfirm === true &&
      !warehousePlan &&
      (this.hasRole(requester, Roles.MARKET) ||
        this.hasRole(requester, Roles.MARKET_OPERATOR)) &&
      !this.isSystemPrivilegedRequester(requester);
    const initialStatus = warehousePlan
      ? warehouseAwaitsReceive
        ? Order_status.NEW
        : Order_status.RECEIVED
      : awaitsMarketConfirm
        ? Order_status.CREATED
        : (dto.status ?? Order_status.NEW);
    /**
     * Rizo qopi (ega 2026-12-09): yashirin faqat qabulni KUTAYOTGAN (`new`)
     * posilka — ochiladigan yagona yo'l `receiveNewOrders` (NEW → RECEIVED).
     * Boshqa holatda yaratilsa yashirish uni abadiy ko'rinmas qilardi.
     */
    const intakeHidden =
      opts?.intakeHidden === true && initialStatus === Order_status.NEW;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let savedId = '';
    try {
      const orderRepo = queryRunner.manager.getRepository(Order);
      const orderItemRepo = queryRunner.manager.getRepository(OrderItem);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);

      // (lQjt6sKP) Eski buyurtma FOR UPDATE: shu market, yetkazilgan, hali
      // almashtirilmagan. Parallel ikkinchi yaratish shu qulfda kutadi va
      // birinchisi commit bo'lgach 400 oladi.
      if (replacedOrderId) {
        await lockAndAssertReplaceableOrder(queryRunner.manager, {
          replacedOrderId,
          marketId: dto.market_id,
        });
      }

      const order = orderRepo.create({
        market_id: dto.market_id,
        customer_id: dto.customer_id,
        where_deliver: dto.where_deliver ?? Where_deliver.CENTER,
        total_price: dto.total_price ?? 0,
        to_be_paid: dto.to_be_paid ?? 0,
        paid_amount: dto.paid_amount ?? 0,
        /**
         * ⚠️ fix3b — HAMKOR PREPAID PUL XATOSI (HIGH, fix3 dan oldingi).
         * `createPartnerShipment` `subtotal − cod_amount` ni yuborardi, bu
         * yer esa uni yozmasdi (ustun sukuti 0): sotuv `total_price` ni to'liq
         * naqd deb hisoblab, kuryerni olMAGAN pul uchun qarzdor, marketni esa
         * marketpleys allaqachon olgan pul uchun haqdor qilardi.
         */
        paid_online_amount: paidOnlineAmount,
        status: initialStatus,
        fulfillment_source: warehousePlan ? 'WAREHOUSE' : 'HQ',
        warehouse_id: warehousePlan?.warehouse_id ?? null,
        comment: dto.comment ?? null,
        operator: dto.operator ?? null,
        operator_id: operatorId,
        operator_phone: this.normalizeOperatorPhoneColumn(dto.operator_phone),
        secondary_operator_phone: this.normalizeOperatorPhoneColumn(
          dto.secondary_operator_phone,
        ),
        post_id: dto.post_id ?? null,
        canceled_post_id: dto.canceled_post_id ?? null,
        sold_at: dto.sold_at ?? null,
        branch_id: resolvedBranchId,
        // Home (owning) branch — set once, never overwritten. Defaults to the
        // creating branch when not explicitly provided (e.g. partly-sell child
        // orders pass the parent's home branch).
        // VkKDSNNn: Markaziy ombor buyurtmasida DOIM HQ id (dto e'tiborsiz) —
        // `home_branch_id = HQ id` uni Markaziy ombornikiga aylantiradi.
        // 2026-11-13: qabulni kutayotgan ombor buyurtmasi yaratilgan joyda
        // (HQ yoki menejer filiali) turadi, uyi esa DOIM ombor filiali (dto
        // e'tiborsiz) — ombor hisobi (`out` / `return`) shunga tayanadi.
        home_branch_id: hqWarehousePlan
          ? hqWarehousePlan.branch_id
          : warehousePlan && warehouseAwaitsReceive
            ? warehousePlan.branch_id
            : (dto.home_branch_id ?? resolvedBranchId),
        current_batch_id: dto.current_batch_id ?? null,
        courier_id: dto.courier_id ?? null,
        assigned_at: this.normalizeDateTimeInput(dto.assigned_at),
        holder_type: resolvedHolder.holder_type,
        holder_branch_id: resolvedHolder.holder_branch_id,
        holder_courier_id: resolvedHolder.holder_courier_id,
        last_handover_at: new Date(),
        last_handover_by: this.numericActorId(requester?.id),
        return_reason: dto.return_reason ?? null,
        district_id: dto.district_id ?? null,
        // VkKDSNNn: Markaziy ombor — hudud bo'lmasa catalog aniqlagani
        // (pochta shu hududga biriktiriladi).
        region_id: hqWarehousePlan
          ? (dto.region_id ?? hqWarehousePlan.region_id ?? null)
          : (dto.region_id ?? null),
        address: dto.address ?? null,
        extra_number:
          typeof dto.extra_number === 'string' && dto.extra_number.trim()
            ? dto.extra_number.trim().slice(0, 32)
            : null,
        qr_code_token: dto.qr_code_token ?? this.generateCustomToken(),
        parent_order_id: dto.parent_order_id ?? null,
        special_categories: specialCategories.value,
        // (lQjt6sKP) almashtirish: eskiga havola + kuryer "eskisini oldim" darvozasi.
        replacement_of_order_id: replacedOrderId,
        replacement_state: replacedOrderId
          ? OrderReplacementState.AWAITING_OLD_PICKUP
          : null,
        external_id: dto.external_id ?? null,
        /**
         * KIRUVCHI QOP — hamkor bir qopda yuborgan posilkalar guruhi.
         * Kiruvchi ekranda guruhlash va qop yorlig'ini skanerlash uchun.
         */
        external_batch_ref: dto.external_batch_ref ?? null,
        external_batch_token: dto.external_batch_token ?? null,
        external_batch_size: dto.external_batch_size ?? null,
        ...(typeof dto.customer_delivery_price === 'number'
          ? { customer_delivery_price: dto.customer_delivery_price }
          : {}),
        source: dto.source ?? Order_source.INTERNAL,
        created_via: opts?.createdVia ?? null,
        intake_hidden: intakeHidden,
        isDeleted: false,
      });

      const saved = await orderRepo.save(order);
      savedId = saved.id;

      // (lQjt6sKP) Eski buyurtma — faqat qaytarish bayrog'i va holati. Statusi
      // (SOTILGAN) va pul yozuvlari O'ZGARMAYDI (kafolat-swap, reversal yo'q).
      if (replacedOrderId) {
        await markOrderForReplacementReturn(
          queryRunner.manager,
          replacedOrderId,
        );
      }

      const normalizedItems = (dto.items ?? []).map((item) => {
        const productId = item.product_id
          ? String(item.product_id).trim()
          : null;
        const productName = item.product_name?.trim() || null;
        if (!productId && !productName) {
          this.badRequest('Item uchun product_id yoki product_name majburiy');
        }
        return {
          product_id: productId,
          product_name: productName,
          quantity: item.quantity ?? 1,
          order_id: saved.id,
          ...pickReceiptColumns(item),
        };
      });
      if (normalizedItems.length) {
        await orderItemRepo
          .createQueryBuilder()
          .insert()
          .values(normalizedItems)
          .execute();
      }

      const productQuantity = normalizedItems.reduce(
        (sum, item) => sum + (item.quantity ?? 1),
        0,
      );
      if (saved.product_quantity !== productQuantity) {
        await orderRepo.update(
          { id: saved.id },
          { product_quantity: productQuantity },
        );
      }

      // 6kHnNH9j: band — shu tranzaksiyada (bo'lmasa HQ bilan qayta yaratiladi).
      if (warehousePlan) {
        await this.orderWarehouse!.reserveForNewOrder(
          { order_id: saved.id, plan: warehousePlan, requester },
          queryRunner.manager,
        );
      }

      await this.custody.createTrackingEvent(
        {
          order_id: saved.id,
          from_status: null,
          to_status: this.mapInitialStatusForTracking(saved.status),
          changed_by: String(requester?.id ?? 'system'),
          changed_by_role: requester?.id
            ? this.custody.toTrackingRole(requester.roles)
            : 'system',
          note:
            warehousePlan && warehouseAwaitsReceive
              ? `Order created — ${hqWarehousePlan ? 'markaziy ombordan' : 'ombordan'} (#${warehousePlan.warehouse_id}), qabulni kutmoqda`
              : hqWarehousePlan
                ? `Order created — markaziy ombordan (#${hqWarehousePlan.warehouse_id}), bosh ofisda qabul qilingan`
                : warehousePlan
                  ? `Order created — ombordan (#${warehousePlan.warehouse_id}), viloyat filialida qabul qilingan`
                  : awaitsMarketConfirm
                    ? "Order created — market tasdig'ini kutmoqda"
                    : 'Order created',
          // Tasdiq kutayotgan buyurtma — «yaratildi» bildirishnomasi
          // tasdiqlanganda (`marketConfirmOrders`).
          ...(awaitsMarketConfirm ? { skip_notification: true } : {}),
        },
        trackingRepo,
      );

      await this.custody.createCustodyEvent(
        {
          order_id: saved.id,
          from_holder_type: null,
          to_holder_type: resolvedHolder.holder_type,
          from_branch_id: null,
          to_branch_id: resolvedHolder.holder_branch_id,
          from_courier_id: null,
          to_courier_id: resolvedHolder.holder_courier_id,
          changed_by: String(requester?.id ?? 'system'),
          changed_by_role: requester?.id
            ? this.custody.toTrackingRole(requester.roles)
            : 'system',
          note: 'Initial custody assigned',
        },
        custodyRepo,
      );

      // (ePpLHPX2) Kuryer bilan yaratilgan buyurtma (faqat SA/ADMIN yoki
      // ichki chaqiruv `courier_id` bera oladi) — kuryerga bildirishnoma,
      // shu tranzaksiyada outbox orqali. Kuryersiz bo'lsa hech narsa yo'q.
      await this.orderNotifications?.onCourierAssigned(
        { order: saved, previous_courier_id: null },
        queryRunner.manager,
      );
      // 2-xil yetkazuvchi: kuryer bilan yaratilgan buyurtma (shu tranzaksiyada).
      await this.signalCarrierCourierChange(saved, null, queryRunner.manager);

      await this.syncOrderToSearch(saved, queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    if (savedId) {
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: savedId,
        action: ActivityAction.CREATED,
        new_value: {
          status: initialStatus,
          market_id: dto.market_id,
          customer_id: dto.customer_id,
          total_price: dto.total_price ?? 0,
          branch_id: resolvedBranchId,
          source: dto.source ?? Order_source.INTERNAL,
          fulfillment_source: warehousePlan ? 'WAREHOUSE' : 'HQ',
          ...(warehousePlan
            ? { warehouse_id: warehousePlan.warehouse_id }
            : {}),
          // VkKDSNNn: ombor turi — faqat Markaziy omborda (viloyat shakli o'zgarmaydi).
          ...(hqWarehousePlan ? { warehouse_kind: hqWarehousePlan.kind } : {}),
          // (lQjt6sKP) almashtirish izi — faqat almashtirishda (shakl o'zgarmaydi).
          ...(replacedOrderId
            ? { replacement_of_order_id: replacedOrderId }
            : {}),
        },
        ...this.custody.auditActor(requester),
        // operator_id OXIRIDA — AI metadata uni hech qachon almashtirmaydi.
        metadata: { ...(opts?.auditMetadata ?? {}), operator_id: operatorId },
        // 2WRzdWpZ: faqat raqam + summa — mijoz ismi/telefoni/manzili YO'Q.
        description: ActivityDescribeUz.orderCreated(savedId, dto.total_price),
      });
    }

    // VkKDSNNn: Markaziy ombor buyurtmasi — hudud pochtasiga (best-effort).
    // 2026-11-13: `new` bo'lib yaratilgani — pochtaga HQ qabulida tushadi.
    if (savedId && hqWarehousePlan && !warehouseAwaitsReceive) {
      await this.attachHqWarehouseOrderToPost(
        savedId,
        hqWarehousePlan,
        Number(dto.total_price ?? 0),
        hqPostAttachTimeoutMs(startedAt),
      );
    }

    // KmWO9gTA: ochilgandagi yetkazish narxi (jurnal uchun) — best-effort,
    // javobni kutdirmaydi; dvigatel o'chiq bo'lsa darhol qaytadi.
    if (savedId) {
      void this.captureOpenDeliveryQuote(savedId).catch((error: unknown) =>
        this.logger.warn(
          `KmWO9gTA: order ${savedId} ochilgandagi narx yozilmadi: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );
    }

    const fullOrder = await this.findById(savedId);
    return fullOrder;
  }

  /**
   * VkKDSNNn: Markaziy ombor buyurtmasini HQ pochtasiga biriktirish —
   * commit'dan KEYIN, best-effort (`receiveNewOrders` dagi
   * `logistics.post.receive_orders` bilan bir xil yuklama; hudud — catalog
   * aniqlagani, filial — HQ). Logistika javob bermasa yoki xato bo'lsa —
   * faqat ogohlantirish: buyurtma yaratilgan, pochtasiz RECEIVED buyurtmani
   * logistikaning `GET /post/new` o'z-o'zini tiklashi oladi. `post_id` faqat
   * hali bo'sh, buyurtma HQ'da (`received`, kuryerda emas) va o'chirilmagan
   * bo'lsa yoziladi (parallel kuryer skani bilan poyga — yozilmaydi).
   */
  private async attachHqWarehouseOrderToPost(
    orderId: string,
    plan: WarehouseCreatePlan,
    totalPrice: number,
    /** `hqPostAttachTimeoutMs` — `0`: muddat tugagan, chaqirilmaydi. */
    timeoutMs: number,
  ): Promise<void> {
    if (!this.logisticsClient || !plan.region_id) return;
    if (timeoutMs <= 0) {
      this.logger.warn(
        `Markaziy ombor buyurtmasi #${orderId}: yaratish muddati tugayapti — pochtaga biriktirilmadi, self-heal kutiladi`,
      );
      return;
    }
    try {
      const response = await rmqSend<{
        data?: Array<{
          order_id?: string | number | null;
          post_id?: string | number | null;
        }>;
      }>(
        this.logisticsClient,
        { cmd: 'logistics.post.receive_orders' },
        {
          orders: [
            {
              order_id: orderId,
              assigned_region: plan.region_id,
              assigned_branch: plan.branch_id,
              total_price: Number.isFinite(totalPrice) ? totalPrice : 0,
            },
          ],
        },
        // Qayta urinish YO'Q: logistika `receiveOrdersIntoPosts` idempotent
        // emas (kechikkan birinchi so'rov ham bajariladi — pochta sanog'i
        // ikki marta oshadi), gateway esa yaratishni 8 s kutadi — muddat
        // qisqa va `create()` boshidan hisoblangan (`hqPostAttachTimeoutMs`).
        { timeoutMs, retries: 0 },
      );
      const assignment = (
        Array.isArray(response?.data) ? response.data : []
      ).find((row) => String(row?.order_id ?? '') === String(orderId));
      const postId = String(assignment?.post_id ?? '').trim();
      if (!/^\d+$/.test(postId)) {
        this.logger.warn(
          `Markaziy ombor buyurtmasi #${orderId}: logistika pochta qaytarmadi — self-heal kutiladi`,
        );
        return;
      }
      const result = await this.orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({ post_id: postId })
        .where('"id" = :id', { id: orderId })
        .andWhere('"post_id" IS NULL')
        .andWhere('"status" = :status', { status: Order_status.RECEIVED })
        .andWhere('"holder_type" <> :courier', {
          courier: OrderHolderType.COURIER,
        })
        .andWhere('"is_deleted" = false')
        .andWhere('"deleted_at" IS NULL')
        .execute();
      if (!result?.affected) {
        this.logger.warn(
          `Markaziy ombor buyurtmasi #${orderId}: pochta #${postId} yozilmadi (holat o'zgargan)`,
        );
        return;
      }
      const order = await this.orderRepo.findOne({
        where: { id: orderId, isDeleted: false },
      });
      if (order) {
        // Manager'siz — enqueue xatosi yutiladi (best-effort).
        await this.syncOrderToSearch(order);
      }
    } catch (error) {
      this.logger.warn(
        `Markaziy ombor buyurtmasi #${orderId} pochtaga biriktirilmadi — self-heal kutiladi: ${(error as Error)?.message ?? String(error)}`,
      );
    }
  }

  /**
   * POST /orders/external.
   *
   * fix3 C6 (RBAC-05, LC-07): hayot sikli/saqlash va joylashuv maydonlari
   * (status, post_id, courier_id, branch_id, ...) faqat SUPERADMIN/ADMIN dan
   * qabul qilinadi; qolganlar uchun buyurtma DOIM NEW. ⚠️ FAIL-CLOSED:
   * so'rovchi uzatilmasa (eski chaqiruvchi) ham imtiyozsiz deb hisoblanadi —
   * bu yo'lning yagona chaqiruvchisi gateway, frontend esa uni ishlatmaydi.
   * `create()` ga so'rovchi ATAYLAB uzatilmaydi (u `source` ni
   * `EXTERNAL` dan tozalab yuborardi): audit avvalgidek 'system'.
   *
   * fix3b: filial xodimi (registrator/menejer/filial) — buyurtma o'z
   * biriktirilgan filialida yaratiladi, `createOrderInternal` (POST /orders)
   * bilan AYNI qoida; `source` EXTERNAL bo'lib qoladi. Market va boshqalar —
   * avvalgidek HQ.
   */
  /** (lQjt6sKP) `order.replaceable` — almashtirishga tanlanadigan buyurtmalar. */
  listReplaceableOrders(query: ReplaceableOrdersQuery) {
    return findReplaceableOrders(this.dataSource.manager, query ?? {}).then(
      (data) => successRes(data, 200, 'Replaceable orders'),
    );
  }

  /** (lQjt6sKP) `order.replacement.returns` — qaytariladigan eski buyurtmalar. */
  listReplacementReturns(query: ReplacementReturnsQuery) {
    return findReplacementReturns(this.dataSource.manager, query ?? {}).then(
      (data) => successRes(data, 200, 'Replacement returns'),
    );
  }

  async createExternalOrder(
    dto: {
      market_id: string;
      customer_id: string;
      where_deliver?: Where_deliver;
      total_price?: number;
      to_be_paid?: number;
      paid_amount?: number;
      status?: Order_status;
      comment?: string | null;
      operator?: string | null;
      post_id?: string | null;
      district_id?: string | null;
      region_id?: string | null;
      address?: string | null;
      qr_code_token?: string | null;
      external_id?: string | null;
      items?: Array<{
        product_id?: string | null;
        product_name?: string | null;
        quantity?: number;
      }>;
    },
    requester?: {
      id?: string;
      roles?: string[];
      branch_id?: string | null;
    } | null,
  ) {
    // (lQjt6sKP) Almashtirish faqat oddiy yaratishda (`POST /orders`) —
    // tashqi/hamkor buyurtmasida kuryer "eskisini oldim" oqimi yo'q.
    const rawReplaced = (dto as { replaced_order_id?: unknown })
      .replaced_order_id;
    const hasReplaced =
      rawReplaced !== undefined &&
      rawReplaced !== null &&
      !(typeof rawReplaced === 'string' && rawReplaced.trim() === '');
    if (hasReplaced) {
      throw new RpcException({
        statusCode: 400,
        message:
          "replaced_order_id tashqi buyurtmada qo'llanmaydi — almashtirish " +
          'faqat oddiy buyurtma yaratishda (POST /orders)',
      });
    }
    const isPrivileged = this.isSystemPrivilegedRequester(requester);
    const safeDto = isPrivileged
      ? dto
      : omitFields(dto, [
          ...CREATE_LIFECYCLE_FIELDS,
          ...CREATE_PLACEMENT_FIELDS,
        ]);
    // IR2OHIiN: bu qo'lda (xodim/market) yaratish — hamkor emas. `create()`
    // so'rovchisiz `source: external` ni integratsiya deb o'tkazib yuborardi,
    // shu bois qoida shu yerda, filial va mijoz tekshiruvidan OLDIN.
    const content = await resolveOrderCreateContent(safeDto, this.lookup);
    const staffBranchId = isPrivileged
      ? null
      : await this.resolveExternalCreateStaffBranchId(requester);
    return this.create({
      ...safeDto,
      ...content,
      ...(staffBranchId ? { branch_id: staffBranchId } : {}),
      source: Order_source.EXTERNAL,
      operator: safeDto.operator ?? 'external_manual',
      status: isPrivileged
        ? (dto.status ?? Order_status.NEW)
        : Order_status.NEW,
    });
  }

  /**
   * POST /orders/external — filial xodimining filiali (fix3b).
   * `createOrderInternal` (gateway) bilan AYNI qoida:
   *   - rolda registrator/menejer/filial yo'q → `null` (avvalgidek HQ);
   *   - JWT `branch_id` bo'lsa → o'sha (RMQ'siz);
   *   - aks holda branch_users biriktiruvi: roli MANAGER/REGISTRATOR/BRANCH
   *     bo'lsa uning filiali (filialsiz bo'lsa 400), biriktiruv yo'q → `null`.
   * ⚠️ branch-service javob bermasa — 503 (fail-closed): filial xodimi
   * buyurtmasi jimgina HQ ga tushib qolmasin (gateway ham shu holatda
   * so'rovni yiqitadi).
   */
  private async resolveExternalCreateStaffBranchId(
    requester:
      | { id?: string; roles?: string[]; branch_id?: string | null }
      | null
      | undefined,
  ): Promise<string | null> {
    const isStaffRole =
      this.hasRole(requester ?? undefined, Roles.REGISTRATOR) ||
      this.hasRole(requester ?? undefined, Roles.MANAGER) ||
      this.hasRole(requester ?? undefined, Roles.BRANCH);
    const requesterId = String(requester?.id ?? '').trim();
    if (!isStaffRole || !requesterId) {
      return null;
    }
    const jwtBranchId = String(requester?.branch_id ?? '').trim();
    if (jwtBranchId) {
      return jwtBranchId;
    }

    let assignment: { branch_id?: string | null; role?: string | null } | null;
    try {
      assignment =
        await this.lookup.getBranchAssignmentByUserStrict(requesterId);
    } catch (error) {
      const rawMessage = (error as { message?: unknown } | null)?.message;
      const reason =
        error instanceof Error
          ? error.message
          : typeof rawMessage === 'string'
            ? rawMessage
            : '';
      this.logger.warn(
        `createExternalOrder: filial biriktiruvi o'qilmadi (user=${requesterId}): ${reason}`,
      );
      throw new RpcException({
        statusCode: 503,
        message:
          "Filialingizni aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    const assignmentRole = String(assignment?.role ?? '').toUpperCase();
    if (!['MANAGER', 'REGISTRATOR', 'BRANCH'].includes(assignmentRole)) {
      return null;
    }
    const assignedBranchId = String(assignment?.branch_id ?? '').trim();
    if (!assignedBranchId) {
      this.badRequest('Filial xodimi hech qaysi filialga biriktirilmagan');
    }
    return assignedBranchId;
  }

  /**
   * VRyloH62: `orders.operator_phone` varchar(20) — bo'sh satr NULL, uzun
   * qiymat (ichki chaqiruvchi xatosi) yozuvni yiqitmasin deb NULL.
   */
  private normalizeOperatorPhoneColumn(value: unknown): string | null {
    const phone = typeof value === 'string' ? value.trim() : '';
    return phone && phone.length <= 20 ? phone : null;
  }

  private generateCustomToken(length = 24): string {
    const chars = 'abcdef0123456789';
    let token = '';
    for (let i = 0; i < length; i += 1) {
      token += chars[Math.floor(Math.random() * chars.length)];
    }
    return token;
  }

  /**
   * Tashqi tizimdan kelgan pul qiymatini XAVFSIZ o'qish.
   *
   * `null` qaytsa — qiymat SON EMAS va qator tashlanishi kerak.
   * Berilmagan (`null`/`undefined`/bo'sh satr) esa 0 — bu qonuniy holat
   * (bepul yoki oldindan to'langan posilka).
   *
   * ⚠️ `Number('250 000')` → `NaN`, `Number('')` → `0`, `Number([])` → `0`.
   * Oxirgi ikkisi tuzoq: bo'sh massiv "narx yo'q" degani, 0 emas — shu
   * bois faqat son va satr qabul qilinadi.
   */
  private safeExternalAmount(value: unknown): number | null {
    if (value == null || value === '') return 0;
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value !== 'string') return null;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }

  private getFieldValue(obj: any, fieldPath?: string | null): any {
    if (!obj || !fieldPath) return undefined;
    return fieldPath.split('.').reduce((acc, key) => acc?.[key], obj);
  }

  /**
   * `updateFull` dan keyin hamkor (tashqi) holat sinxroni. T6:
   * `suppressExternalSync` — superadmin to'lov tuzatishi, hamkorga xabar yo'q.
   */
  private syncExternalAfterUpdate(
    updated: Order,
    oldStatus: Order_status,
    options?: { suppressExternalSync?: boolean },
  ): void {
    const newStatus = updated.status;
    if (oldStatus === newStatus || options?.suppressExternalSync) return;
    const action = this.resolveSyncAction(oldStatus, newStatus);
    if (action) {
      void this.queueExternalStatusSync(updated, action, oldStatus, newStatus);
    }
  }

  /**
   * T1 K3 — holati xom SQL bilan o'zgargan buyurtmalar (filiallararo FORWARD
   * paket jo'natilishi) uchun hamkor webhooki. `external_id` li buyurtmalar
   * bitta so'rov bilan o'qiladi; xato faqat log — chaqiruvchi javobiga
   * ta'sir qilmaydi.
   */
  async notifyPartnerStatusChanged(
    orderIds: string[],
    action: 'received' | 'on_the_road',
    oldStatusById: ReadonlyMap<string, string>,
    newStatus: Order_status,
  ): Promise<void> {
    const ids = [...new Set(orderIds.map(String).filter(Boolean))];
    if (!ids.length) return;
    try {
      const orders = await this.orderRepo.find({
        where: { id: In(ids), isDeleted: false, external_id: Not(IsNull()) },
      });
      for (const order of orders) {
        void this.queueExternalStatusSync(
          order,
          action,
          oldStatusById.get(String(order.id)) ?? '',
          newStatus,
        ).catch((error: unknown) =>
          this.logger.warn(
            `${action} webhook navbatga qo'yilmadi (order=${order.id}): ` +
              (error instanceof Error ? error.message : String(error)),
          ),
        );
      }
    } catch (error) {
      this.logger.warn(
        `${action} webhook: buyurtmalarni o'qib bo'lmadi: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  private async queueExternalStatusSync(
    order: Order,
    action: ExternalSyncAction,
    old_status: string,
    new_status: string,
    /** E6 — qisman sotuv / qolgan qism tafsiloti (faqat hamkor webhooki). */
    extras?: PartnerSyncExtras,
  ) {
    // C2.3 — Elchi Partner API chiquvchi webhook. Bu YO'L `operator='external_'`
    // shartiga bog'liq EMAS (partner order'larda operator boshqacha) — barcha
    // external_id'li order uchun signal yuboriladi; integration-service
    // partner_shipment_ref bo'yicha filtrlaydi (partner emas → no-op).
    // ⚠️ `paid_amount` — "kuryer yig'gan pul" EMAS (avval shunday yozilgan edi).
    // U `to_be_paid` (= total_price − market_tariff) QARZINING allaqachon
    // to'langan qismi; oddiy sotuvda 0 bo'lib qoladi. Hamkorga `cod_collected`
    // nomi bilan boradi — nom tarixiy, semantikasi shu.
    /**
     * HAMKORGA YUBORILADIGAN HAQIQIY PUL QIYMATLARI (audit M2).
     *
     * Uchalasi SNAPSHOTDAN olinadi, qayta hisoblanmaydi: sotuvdan keyin
     * `paid_online_amount` (qaytarish webhooki) yoki tarif o'zgarishi
     * mumkin, qayta hisob esa hamkorga BOSHQA raqam yuborardi va ikki
     * daftar jimgina ajralib qolardi.
     *
     * `null` — buyurtma hali sotilmagan (yoki rollback qilingan). Bu
     * ATAYLAB: 0 yuborish "yig'ildi, lekin hech narsa emas" degan ma'noli
     * da'vo bo'lardi va hamkor uni qarz hisobiga qo'shardi.
     *
     * Lx5oONlP: formula bu yerda YOZILMAYDI — `GET /partner/shipments/:id`
     * ham ishlatadigan `resolvePartnerMoneyFields` (libs/common) chaqiriladi,
     * ikki raqam ajralmasin. Snapshot bo'lmagan ESKI sotuvda (ustundan oldin
     * yoki `updateFull` xatosi davrida sotilgan) qiymat endi `null` emas —
     * sotuv formulasi (`resolveCollectibleAmount`) bilan tiklanadi.
     */
    const {
      collected_from_customer: collectedFromCustomer,
      elchi_fee: elchiFee,
      market_amount: marketAmount,
    } = resolvePartnerMoneyFields({
      ...order,
      // E3 / holat-12: darvoza YUBORILAYOTGAN holat bo'yicha — chaqiruvchi
      // obyektni hali eski holat bilan uzatgan bo'lishi mumkin.
      status: new_status || order.status,
    });

    if (order.external_id) {
      await rmqSend(
        this.integrationClient,
        { cmd: 'integration.partner.webhook.enqueue' },
        {
          order_id: order.id,
          external_order_id: order.external_id,
          action,
          old_status,
          new_status,
          /**
           * ⚠️ NOMI TARIXIY VA CHALG'ITADI (audit F1).
           *
           * `paid_amount` — MIJOZDAN yig'ilgan pul EMAS. U market qarzining
           * (`total_price − market_tariff`) darhol to'langan qismi. Oddiy
           * sotuvda u 0 bo'lib qoladi.
           *
           * Nom hamkor kontraktida allaqachon e'lon qilingan, shuning uchun
           * uni olib tashlamaymiz — lekin yoniga ANIQ NOMLI maydonlar
           * qo'shildi (`market_paid_amount`, `cod_amount`).
           */
          cod_collected: Number(order.paid_amount ?? 0),
          /** Yuqoridagi qiymatning to'g'ri nomi. */
          market_paid_amount: Number(order.paid_amount ?? 0),
          /*
            ⚠️ `cod_amount` ATAYLAB YUBORILMAYDI.

            Uni `order.to_be_paid` dan olish MANTIQIY ko'rinadi, lekin bu
            ustun IKKI XIL ma'noda ishlatiladi:
              • hamkor posilkasi yaratilganda — mijozdan yig'ilishi kerak
                bo'lgan COD (`createPartnerShipment` shunday yozadi);
              • ichki buyurtmada sukut bo'yicha 0, va SOTUVDAN KEYIN
                `netToBePaid` (= total_price − market_tariff) bilan ustiga
                yoziladi (`:4081`, `:4153`, `:5200`).

            Ya'ni sotuvdan keyin qiymat butunlay boshqa narsani bildiradi va
            hamkorga yuborilsa YOLG'ON bo'lardi. Hamkor o'zi yuborgan
            `cod_amount`ni biladi; bizda esa uni ishonchli saqlaydigan joy
            yo'q. Bu audit F2 ning bir qismi va alohida qaror talab qiladi.
          */
          /**
           * HAQIQIY PUL MAYDONLARI (audit M2).
           *
           * ⚠️ NEGA KERAK BO'LDI. Yuqoridagi `cod_collected` nomi yolg'on va
           * hamkor tomonida JIM buzilish keltirgan: BeePost uni "Elchi
           * yig'gan pul" deb o'qib, hisob-kitob panelida uch xato
           * ko'rsatkich chiqargan — "Elchi bizga qarz" MANFIY, "Elchi
           * ushlagan" esa tarif o'rniga BUTUN COD.
           *
           * Endi uchta ANIQ maydon yuboriladi. Ularning manbasi taxmin emas:
           *   `sale_collectible_amount` — sotuvda kuryer yig'gan naqd
           *     (snapshot, `total_price − paid_online_amount`);
           *   `market_tariff` — sotuvda ishlatilgan tarif snapshoti.
           *
           * ⚠️ SOTILMAGAN BUYURTMADA `null`, 0 EMAS. 0 — "hech narsa
           * yig'ilmadi" degan MA'NOLI da'vo va hamkor uni qarz hisobiga
           * qo'shib yuborardi. `null` esa "hali hisoblanmagan" deydi.
           */
          collected_from_customer: collectedFromCustomer,
          elchi_fee: elchiFee,
          market_amount: marketAmount,
          // Hamkor o'z tomonida ham narx/xarajatni qo'llashi uchun.
          total_price: Number(order.total_price ?? 0),
          extra_cost: Number(order.extra_cost ?? 0),
          // E6 — qisman sotuvda sotilgan / qolgan qism (faqat shu hodisada).
          ...(extras?.partialSale ? { partial_sale: extras.partialSale } : {}),
        },
      ).catch(() => undefined);
    } else if (order.parent_order_id) {
      /**
       * E6 — qisman sotuvdan QOLGAN QISM (bola buyurtma). Uning `external_id`
       * si yo'q, shuning uchun ilgari hech qanday hodisa ketmasdi va hamkor
       * qaytayotgan molni bilmasdi. Endi ota posilka hamkorniki bo'lsa —
       * ota ref'iga bog'langan alohida hodisa (`queuePartnerRemainderSync`).
       */
      await this.queuePartnerRemainderSync(
        order,
        action,
        old_status,
        new_status,
        extras,
      );
    }

    // Eski ExternalIntegration sync yo'li (o'zgarmagan).
    if (!order.external_id || !order.operator?.startsWith('external_')) {
      return;
    }
    /**
     * T1 K3 — `received` / `on_the_road` FAQAT hamkor webhookiga. Eski
     * adapterlar (`resolveExternalStatus`) bu harakatlarni bilmaydi; ularga
     * yuborilsa noma'lum holat sifatida xato / takroriy urinish bo'lardi.
     */
    if (PARTNER_ONLY_SYNC_ACTIONS.has(action)) {
      return;
    }

    await rmqSend(
      this.integrationClient,
      { cmd: 'integration.sync.enqueue' },
      {
        order_id: order.id,
        external_order_id: order.external_id,
        operator: order.operator,
        action,
        old_status,
        new_status,
      },
    ).catch(() => undefined);
  }

  /**
   * E6 — qolgan qism (qisman sotuvdagi bola buyurtma) holati hamkorga.
   *
   * Hamkor faqat OTA posilkani biladi: hodisa ota zanjiridagi `external_id`
   * li buyurtma id'si (`remainder_of_order_id`) bilan ketadi, integration-
   * service uning hamkor ref'ini topadi (hamkor posilkasi bo'lmasa no-op) va
   * `shipment.remainder_status_changed` yuboradi.
   *
   * ⚠️ HECH QACHON OTMAYDI: chaqiruvchilarning bir qismi natijani `void`
   * bilan tashlaydi — rad etilgan promise ishlov berilmagan bo'lib qolardi.
   */
  private async queuePartnerRemainderSync(
    order: Pick<
      Order,
      | 'id'
      | 'parent_order_id'
      | 'status'
      | 'total_price'
      | 'extra_cost'
      | 'paid_amount'
      | 'qr_code_token'
    > &
      Partial<Order>,
    action: string,
    old_status: string,
    new_status: string,
    extras?: PartnerSyncExtras,
  ): Promise<void> {
    try {
      const root = await this.findPartnerRootOrder(order);
      if (!root) return;
      const items =
        extras?.remainderItems ?? (await this.loadPartnerRemainderItems(order));
      const money = resolvePartnerMoneyFields({
        ...order,
        status: new_status || order.status,
      });
      await rmqSend(
        this.integrationClient,
        { cmd: 'integration.partner.webhook.enqueue' },
        {
          order_id: String(order.id),
          remainder_of_order_id: String(root.id),
          // To'g'ridan-to'g'ri ota: bolada — asl posilka, nabirada — bola.
          remainder_parent_order_id: order.parent_order_id
            ? String(order.parent_order_id)
            : null,
          action,
          old_status,
          new_status,
          // Ma'nosi `queueExternalStatusSync` dagi bilan AYNI (audit F1/M2).
          cod_collected: Number(order.paid_amount ?? 0),
          market_paid_amount: Number(order.paid_amount ?? 0),
          collected_from_customer: money.collected_from_customer,
          elchi_fee: money.elchi_fee,
          market_amount: money.market_amount,
          total_price: Number(order.total_price ?? 0),
          extra_cost: Number(order.extra_cost ?? 0),
          remainder_items: items,
          remainder_qr_code_token: order.qr_code_token ?? null,
          ...(extras?.mergedIntoOrderId
            ? { merged_into_order_id: String(extras.mergedIntoOrderId) }
            : {}),
        },
      ).catch(() => undefined);
    } catch (error) {
      this.logger?.warn?.(
        `qolgan qism webhooki navbatga qo'yilmadi (order=${String(order.id)}): ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /**
   * Ota zanjiri bo'ylab `external_id` li (hamkor / tashqi) buyurtma. Odatda
   * bitta qadam (bola → ota); qolgan qism o'zi qisman sotilsa — nabira.
   */
  private async findPartnerRootOrder(order: {
    id: string;
    parent_order_id?: string | null;
  }): Promise<Pick<Order, 'id' | 'external_id'> | null> {
    const seen = new Set<string>([String(order.id)]);
    let parentId = String(order.parent_order_id ?? '').trim();
    for (
      let depth = 0;
      depth < PARTNER_REMAINDER_MAX_DEPTH && parentId && !seen.has(parentId);
      depth += 1
    ) {
      seen.add(parentId);
      const parent = await this.orderRepo.findOne({
        where: { id: parentId },
        select: { id: true, external_id: true, parent_order_id: true },
      });
      if (!parent) return null;
      if (parent.external_id) return parent;
      parentId = String(parent.parent_order_id ?? '').trim();
    }
    return null;
  }

  /** Qolgan qism qatorlari; katalog mahsuloti nomi ota qatordan. */
  private async loadPartnerRemainderItems(order: {
    id: string;
    parent_order_id?: string | null;
  }): Promise<PartnerSaleItem[]> {
    const childId = String(order.id);
    const parentId = String(order.parent_order_id ?? '').trim();
    try {
      const rows = await this.orderItemRepo.find({
        where: { order_id: In(parentId ? [childId, parentId] : [childId]) },
        order: { createdAt: 'ASC' },
      });
      return remainderItemsWithNames(
        rows.filter((row) => String(row.order_id) === childId),
        rows.filter((row) => String(row.order_id) === parentId),
      );
    } catch (error) {
      this.logger?.warn?.(
        `qolgan qism qatorlari o'qilmadi (order=${childId}): ` +
          (error instanceof Error ? error.message : String(error)),
      );
      return [];
    }
  }

  /**
   * E6 — hamkor `GET /partner/shipments/:id` uchun posilkaning TIRIK qolgan
   * qismlari (`order.partner_remainders`).
   *
   * MUAMMO. Qolgan qism faqat webhook bilan borardi: hodisa yetkazilmasa
   * hamkor solishtiruvchisi (`GET` / `POST /partner/shipments/status`)
   * qaytayotgan molni umuman ko'rmasdi, sotilgan posilkada esa narx
   * «pasaygan» bo'lib qolardi.
   *
   * Bolalar va nabiralar (qolgan qism o'zi qisman sotilsa) — webhook ham
   * ularni ayni asl posilkaga bog'laydi (`findPartnerRootOrder`). Rollbackda
   * asl posilkaga qo'shilganlari (`isDeleted`) KIRMAYDI: mollari endi asl
   * posilkada. O'z `external_id` si bor buyurtma — boshqa posilka, kirmaydi.
   */
  async listPartnerRemainders(orderIdRaw: unknown): Promise<{
    order_id: string;
    remainders: PartnerRemainderView[];
  }> {
    const orderId = String(orderIdRaw ?? '').trim();
    if (!/^\d+$/.test(orderId)) this.badRequest('order_id majburiy');

    const rows: Order[] = [];
    const seen = new Set<string>([orderId]);
    let frontier = [orderId];
    for (
      let depth = 0;
      depth < PARTNER_REMAINDER_MAX_DEPTH &&
      frontier.length &&
      rows.length < PARTNER_REMAINDER_MAX_ROWS;
      depth += 1
    ) {
      const children = await this.orderRepo.find({
        where: { parent_order_id: In(frontier), isDeleted: false },
        select: {
          id: true,
          parent_order_id: true,
          external_id: true,
          status: true,
          total_price: true,
          extra_cost: true,
          paid_amount: true,
          sold_at: true,
          sale_collectible_amount: true,
          paid_online_amount: true,
          market_tariff: true,
          qr_code_token: true,
          createdAt: true,
        },
        order: { createdAt: 'ASC', id: 'ASC' },
        take: PARTNER_REMAINDER_MAX_ROWS - rows.length,
      });
      frontier = [];
      for (const child of children) {
        const id = String(child.id);
        if (seen.has(id) || child.external_id) continue;
        seen.add(id);
        rows.push(child);
        frontier.push(id);
      }
    }
    if (!rows.length) return { order_id: orderId, remainders: [] };

    const itemRows = await this.orderItemRepo.find({
      where: { order_id: In([orderId, ...rows.map((row) => String(row.id))]) },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    return {
      order_id: orderId,
      remainders: rows.map((row) => {
        // Qolgan qism webhooki bilan AYNI formula (`queuePartnerRemainderSync`).
        const money = resolvePartnerMoneyFields(row);
        return {
          id: String(row.id),
          parent_order_id: row.parent_order_id
            ? String(row.parent_order_id)
            : null,
          status: String(row.status ?? ''),
          total_price: Number(row.total_price ?? 0),
          extra_cost: Number(row.extra_cost ?? 0),
          paid_amount: Number(row.paid_amount ?? 0),
          collected_from_customer: money.collected_from_customer,
          elchi_fee: money.elchi_fee,
          market_amount: money.market_amount,
          qr_code_token: row.qr_code_token ?? null,
          items: remainderItemsFromRows(String(row.id), itemRows),
        };
      }),
    };
  }

  /**
   * BE-135 — posilkada saqlangan fiskal chek ma'lumoti. ICHKI: faqat
   * integration-service (Partner API) so'raydi — optovik STIRi boshqa rol
   * javoblariga chiqmaydi. Faqat o'qish, chek hisoblanmaydi.
   */
  async getPartnerReceipt(
    orderIdRaw: string | number | null | undefined,
  ): Promise<PartnerReceiptView> {
    const orderId = String(orderIdRaw ?? '').trim();
    if (!/^\d+$/.test(orderId)) this.badRequest('order_id majburiy');
    const [order, items] = await Promise.all([
      this.orderRepo.findOne({
        where: { id: orderId, isDeleted: false },
        select: { id: true, customer_delivery_price: true },
      }),
      readPartnerReceiptItems(this.orderItemRepo, orderId),
    ]);
    if (!order) this.notFound(`Buyurtma ${formatOrderRef(orderId)} topilmadi`);
    return {
      order_id: orderId,
      delivery_price: order.customer_delivery_price ?? null,
      items,
    };
  }

  private resolveSyncAction(
    oldStatus: string,
    newStatus: string,
  ): ExternalSyncAction | null {
    // CANCELLED_SENT ("bekor qilinib pochtaga qo'shildi") tashqi tizim uchun ham
    // BEKOR QILISH: posilka mijozga bormaydi. Avval bu holat null qaytarardi va
    // hech qanday signal chiqmasdi — hamkor buyurtmani kutilmoqdada deb o'ylardi.
    if (
      newStatus === Order_status.CANCELLED ||
      newStatus === Order_status.CANCELLED_SENT
    ) {
      return 'canceled';
    }

    if (
      newStatus === Order_status.PAID ||
      newStatus === Order_status.PARTLY_PAID
    ) {
      return 'paid';
    }

    if (newStatus === Order_status.SOLD) {
      return 'sold';
    }

    // G4 — posilka MARKETGA qaytarildi. Tashqi tizim uchun bu bekor qilish:
    // mijozga yetkazilmadi va posilka egasiga qaytdi. Avval bu holat null
    // qaytarardi va hamkor buyurtmani hamon yo'lda deb hisoblardi.
    if (newStatus === Order_status.RETURNED_TO_MARKET) {
      return 'canceled';
    }

    /**
     * Rizo (2026-12-09) — tashqi yetkazib beruvchi posilkani «qaytdi» dedi
     * (`markByProvider` `return`). Avval null edi va `closed` hamkorga faqat
     * `GET /partner/shipments/:id` orqali yetardi. Hamkor webhookida `status`
     * o'zgarmasdan `closed` bo'lib ketadi (`new_status`); bu harakat nomi
     * faqat eski sayt sinxroniga kerak — u uchun yopilgan posilka bekor
     * (`SITE_CANCELED_STATUSES` bilan bir xil).
     */
    if (newStatus === Order_status.CLOSED) {
      return 'canceled';
    }

    // G4 — kuryer yetkaza olmadi (mijoz javob bermadi/keyinga qoldirdi).
    // Bu TERMINAL EMAS: buyurtma hamon kutmoqda, shu bois 'waiting'. Avval
    // signal chiqmasdi va hamkor tomonda buyurtma "yo'lda" holatida QOTIB
    // qolardi — hech qachon yangilanmaydigan holat.
    if (newStatus === Order_status.WAITING_CUSTOMER) {
      return 'waiting';
    }

    // T1 K3 — posilka pochta bilan yo'lga chiqdi (kuryerga EMAS — pochta
    // kuryeri / filiallararo paket). Faqat hamkor webhookiga boradi.
    if (newStatus === Order_status.ON_THE_ROAD) {
      return 'on_the_road';
    }

    if (newStatus === Order_status.WAITING) {
      if (
        [
          Order_status.CANCELLED,
          Order_status.CLOSED,
          Order_status.SOLD,
          Order_status.PAID,
          Order_status.PARTLY_PAID,
        ].includes(oldStatus as Order_status)
      ) {
        return 'rollback';
      }
      return 'waiting';
    }

    return null;
  }

  /**
   * Hozir qabul qilinayotgan buyurtmalar: `order_id → shu qabulning tugash
   * va'dasi`. Lazy, chunki testlar xizmatni `Object.create` bilan
   * konstruktorsiz quradi.
   */
  private receiveInFlightMap?: Map<string, Promise<void>>;

  private get receiveInFlight(): Map<string, Promise<void>> {
    return (this.receiveInFlightMap ??= new Map());
  }

  async receiveNewOrders(
    orderIds: string[],
    search?: string,
    requester?: { id?: string; roles?: string[] } | null,
    /**
     * ⚠️ FAQAT ICHKI CHAQIRUV UCHUN. `order.receive` message pattern'i bu
     * argumentni UZATMAYDI (`order-service.controller.ts`), ya'ni tashqaridan
     * berib bo'lmaydi. Uni faqat `receiveExternalByScan` beradi — u tokenni
     * allaqachon tekshirgan bo'ladi.
     */
    internal?: { scanVerified?: boolean },
    /**
     * Skan auditi 2026-11-28: gateway qabulni kutadigan muddat (epoch ms).
     * Muddat o'tgach javobni hech kim kutmaydi — order-service yozmasdan
     * to'xtaydi (aks holda operator 504 ko'rib, server keyin baribir yozardi).
     */
    deadline?: { deadlineAt?: number | null },
  ) {
    const uniqueOrderIds = Array.from(
      new Set((orderIds ?? []).filter(Boolean).map(String)),
    );
    if (!uniqueOrderIds.length) {
      this.badRequest('order_ids majburiy');
    }
    const deadlineAt =
      typeof deadline?.deadlineAt === 'number' &&
      Number.isFinite(deadline.deadlineAt)
        ? deadline.deadlineAt
        : null;

    /**
     * ⚠️ BITTA BUYURTMA BIR VAQTDA IKKI MARTA QABUL QILINMAYDI (skan auditi
     * 2026-11-23).
     *
     * MUAMMO. Gateway 8 s da timeout beradi, order-service esa ishni davom
     * ettirib keyinroq commit qiladi. Operator xatoni ko'rib qayta
     * skanerlaydi — ikkinchi so'rov birinchisi hali commit qilmagan paytda
     * kelib, buyurtmani yana `new` holatida ko'rardi. Natija: pochta
     * hisoblagichi (`order_quantity`, `post_total_price`) IKKI MARTA
     * oshardi, javobgarlik yozuvlari ikkilanardi.
     *
     * Endi ikkinchi so'rov birinchisi tugashini kutadi, keyin buyurtmani
     * qayta o'qiydi — u allaqachon `received`, ya'ni «allaqachon qabul
     * qilingan» deb muvaffaqiyat qaytadi. order-service bitta nusxada
     * ishlaydi (docker-compose.prod.yml); bir nechta nusxa bo'lsa ham
     * pastdagi `status = 'new'` shartli UPDATE ikkinchi yozuvni to'sadi.
     */
    const inFlight = this.receiveInFlight;
    for (let round = 0; round < 3; round += 1) {
      const pending = Array.from(
        new Set(
          uniqueOrderIds
            .map((id) => inFlight.get(id))
            .filter((task): task is Promise<void> => Boolean(task)),
        ),
      );
      if (!pending.length) break;
      if (deadlineAt === null) {
        await Promise.allSettled(pending);
        continue;
      }
      /**
       * Skan auditi 2026-11-28: kutish muddat bilan cheklanadi. Ilgari
       * takroriy skan birinchisini cheksiz kutardi va o'zi ham gateway'ning
       * 8 s chegarasidan o'tib 504 olardi (faqat 3-skan ishlardi). Endi
       * muddat yetmasa darhol «qabul qilinmoqda» (409) — frontend holatni
       * tekshirib natijani ko'rsatadi.
       */
      const budgetMs = deadlineAt - Date.now() - RECEIVE_IN_PROGRESS_MARGIN_MS;
      const settled =
        budgetMs > 0 &&
        (await Promise.race([
          Promise.allSettled(pending).then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), budgetMs),
          ),
        ]));
      if (!settled) {
        throw new RpcException({
          statusCode: 409,
          code: 'RECEIVE_IN_PROGRESS',
          message: 'Buyurtma qabul qilinmoqda — bir oz kutib qayta skanerlang',
        });
      }
    }
    // `run` birinchi `await` gacha sinxron ishlaydi, ro'yxatga olish esa
    // undan keyin darhol, oraliqda `await` yo'q — boshqa so'rov kirib
    // qololmaydi.
    const run = this.receiveNewOrdersExclusive(
      uniqueOrderIds,
      search,
      requester,
      internal,
      deadlineAt,
    );
    const marker = run.then(
      () => undefined,
      () => undefined,
    );
    for (const id of uniqueOrderIds) inFlight.set(id, marker);
    try {
      return await run;
    } finally {
      for (const id of uniqueOrderIds) {
        if (inFlight.get(id) === marker) inFlight.delete(id);
      }
    }
  }

  private async receiveNewOrdersExclusive(
    uniqueOrderIds: string[],
    search: string | undefined,
    requester: { id?: string; roles?: string[] } | null | undefined,
    internal: { scanVerified?: boolean } | undefined,
    deadlineAt: number | null = null,
  ) {
    /**
     * Skan auditi 2026-11-28 — muddatli qabul. Har RPC qolgan vaqt bilan
     * cheklanadi va QAYTA YUBORILMAYDI (timeout'dagi qayta yuborish yangi
     * nusxani navbatga qo'yib, sekin servisga yuklamani uch baravar
     * oshirardi); muddat logistics yozuvidan OLDIN o'tsa — yozuvsiz 504.
     * Logistics pochtaga qo'shgandan keyin esa tranzaksiya baribir yakunlanadi
     * (aks holda pochta hisoblagichi oshib, buyurtma «yangi» qolardi).
     */
    const remainingMs = () =>
      deadlineAt === null ? Number.POSITIVE_INFINITY : deadlineAt - Date.now();
    const assertWithinDeadline = (marginMs = 0) => {
      if (remainingMs() <= marginMs) {
        throw new RpcException({
          statusCode: 504,
          code: 'RECEIVE_DEADLINE',
          message:
            'Qabul vaqti tugadi — buyurtma qabul qilinmadi, qayta skanerlang',
        });
      }
    };
    const rpcBudget = (baseMs: number) =>
      deadlineAt === null
        ? undefined
        : {
            timeoutMs: Math.max(
              RECEIVE_MIN_RPC_TIMEOUT_MS,
              Math.min(baseMs, remainingMs() - RECEIVE_RPC_MARGIN_MS),
            ),
            retries: 0,
          };

    // 0. Filial doirasi — menejer/registrator faqat o'z filialida ishlaydi.
    assertWithinDeadline();
    const scopeBranchId = await this.resolveReceiveBranchScope(
      requester,
      rpcBudget(RMQ_SERVICE_TIMEOUT),
    );

    // 1. Fetch orders from own schema only (no cross-schema queries)
    let orders = await this.orderRepo.find({
      where: {
        id: In(uniqueOrderIds),
        isDeleted: false,
        status: Order_status.NEW,
      },
    });

    /**
     * ⚠️ QAYTA QABUL — 404 EMAS, «ALLAQACHON QABUL QILINGAN» (skan auditi
     * 2026-11-23).
     *
     * MUAMMO. Skaner ekrani javobni kutmasdan qayta skanerlaganda yoki
     * timeout'dan keyin operator qayta urinsa, buyurtma allaqachon
     * `received` bo'lardi va server 404 «Buyurtmalar topilmadi» qaytarardi.
     * Operator real bor posilka uchun «topilmadi» ko'rardi, keyingi skan esa
     * «allaqachon» derdi — ishonch yo'qolardi.
     *
     * Endi `received` holatidagi buyurtma QABUL MAQSADIGA ERISHGAN deb
     * hisoblanadi: u qayta yozilmaydi (pochta, javobgarlik, webhook yo'q),
     * javobda `already_received_ids` da qaytadi. Boshqa holatlar
     * (`on_the_road`, `sold`...) avvalgidek topilmadi/xato — ular qabul
     * bosqichidan o'tib ketgan, «qabul qilindi» deyish noto'g'ri bo'lardi.
     */
    const newIds = new Set(orders.map((order) => String(order.id)));
    const missingIds = uniqueOrderIds.filter((id) => !newIds.has(id));
    let alreadyReceived: Order[] = [];
    if (missingIds.length) {
      const missingSet = new Set(missingIds);
      alreadyReceived = (
        await this.orderRepo.find({
          where: {
            id: In(missingIds),
            isDeleted: false,
            status: Order_status.RECEIVED,
          },
        })
      ).filter(
        (order) =>
          missingSet.has(String(order.id)) &&
          order.status === Order_status.RECEIVED,
      );
    }

    if (!orders.length && !alreadyReceived.length) {
      // Ega 2026-12-09: market hali tasdiqlamagan bot buyurtmasi — aniq sabab.
      const awaiting = await this.orderRepo.count({
        where: {
          id: In(missingIds),
          isDeleted: false,
          status: Order_status.CREATED,
        },
      });
      if (awaiting > 0) {
        this.badRequest(
          'Buyurtmani market hali tasdiqlamagan — tasdiqlangach qabul qilinadi',
        );
      }
      this.notFound('Buyurtmalar topilmadi');
    }
    const alreadyReceivedIds = alreadyReceived.map((order) => String(order.id));
    const alreadyReceivedResult = () =>
      successRes(
        { received_ids: [], already_received_ids: alreadyReceivedIds },
        200,
        'Buyurtmalar allaqachon qabul qilingan',
      );

    /**
     * ⚠️ TASHQI POSILKA FAQAT SKANERLAB QABUL QILINADI (audit K2).
     *
     * MUAMMO. Bu metod faqat `status = NEW` va filial doirasini tekshirardi —
     * `source` haqida shart YO'Q edi. Natijada hamkor/sayt posilkalari oddiy
     * "Marketlar" ro'yxatida market buyurtmalari bilan ARALASH turardi va
     * operator ularni bitta tugma bilan OMMAVIY qabul qilardi.
     *
     * Oqibati javobgarlik (custody) buzilishi: posilka hali hamkor omborida
     * bo'lishi mumkin, Elchi esa uni "qabul qildim" deb yozib qo'yadi.
     * Yo'qolsa kim aybdor — aniqlanmaydi.
     *
     * Skan darvozasi ILGARI FAQAT FRONTENDDA edi, ya'ni boshqa ekrandan
     * yoki to'g'ridan-to'g'ri API'dan chetlab o'tish mumkin edi. Endi
     * chegara SERVERDA.
     *
     * Butun so'rov rad etiladi, qolganini jimgina qabul qilmaymiz — aks
     * holda operator hammasini qabul qildim deb o'ylardi.
     */
    if (!internal?.scanVerified) {
      const externalOrders = orders.filter(
        (order) => order.source === Order_source.EXTERNAL,
      );
      if (externalOrders.length) {
        this.badRequest(
          `${externalOrders.length} ta posilka tashqi manbadan keldi — ` +
            'ular faqat skanerlab qabul qilinadi (Kiruvchi posilkalar ekrani)',
        );
      }
    }

    /**
     * Ega 2026-11-14: HQ xodimi ombordan yaratgan `new` buyurtma (Markaziy
     * yoki VILOYAT ombori) — oddiy buyurtma kabi: qabulda hudud pochtasiga
     * tushadi («1 ta pochta bor edi Toshkentga 2 ta buyurtmasi bor 5 ta
     * yaratdim … 7 ta bo'lmadiku»). 2026-11-13 dagi «viloyat ombori —
     * pochtasiz, ombor filialiga» yo'li olib tashlandi. `home_branch_id`
     * (ombor filiali) o'zgarmaydi — ombor hisobi (kuryerga berilganda
     * `out`, bekor bo'lib ombor filialiga qaytsa `return`) shunga tayanadi.
     */

    /**
     * ⚠️ fix3b (LC-03 alomati) — HQ QABULI FILIALDA TURGAN BUYURTMANI OLMAYDI.
     *
     * SA/ADMIN (doira yo'q) va HQ registratori qabuli — HQ qabuli: buyurtma
     * HQ hudud pochtasiga tushadi. Saqlanishi (custody) HQ'dan boshqa
     * filialda bo'lgan NEW buyurtma (filial xodimi yaratgan) shu yo'l bilan
     * qabul qilinsa, u HQ hudud pochtasiga yopishib qolardi — filial doirasi
     * esa uni HQ registratoriga 403 bilan ko'rsatmasdi (jonli: #65). Bunday
     * buyurtmani o'sha filial o'zi qabul qiladi. Butun so'rov rad etiladi.
     *
     * HQ id faqat filialda turgan buyurtma bo'lsagina so'raladi; HQ
     * aniqlanmasa ham `BRANCH` ushlovchi baribir HQ emas (`resolveHolderFromState`
     * uni faqat HQ'dan boshqa filial uchun qo'yadi).
     */
    const branchHeldOrders = orders.filter(
      (order) =>
        String(order.holder_type ?? '').toUpperCase() ===
          String(OrderHolderType.BRANCH) &&
        Boolean(String(order.holder_branch_id ?? '').trim()),
    );
    if (branchHeldOrders.length) {
      const hqBranchId = String(
        (await this.lookup.getHqBranchId()) ?? '',
      ).trim();
      const isHqIntake =
        !scopeBranchId || (Boolean(hqBranchId) && scopeBranchId === hqBranchId);
      const atNonHqBranch = isHqIntake
        ? branchHeldOrders.filter(
            (order) => String(order.holder_branch_id).trim() !== hqBranchId,
          )
        : [];
      if (atNonHqBranch.length) {
        this.badRequest(
          "Bu buyurtma filialda turibdi — uni o'sha filial qabul qiladi " +
            `(${atNonHqBranch.map((order) => formatOrderRef(order.id)).join(', ')})`,
        );
      }
    }

    /**
     * Begona filial buyurtmasi bo'lsa BUTUN so'rov rad etiladi — jimgina
     * filtrlab qolganini qabul qilmaymiz. Sabab: operator tanlaganini qabul
     * qildim deb o'ylaydi, aslida bir qismi tushib qolgan bo'lardi va
     * farqni hech kim sezmasdi.
     */
    if (scopeBranchId) {
      // Allaqachon qabul qilinganlar ham tekshiriladi — begona filial
      // buyurtmasi haqida «qabul qilingan» deb javob berilmaydi.
      const foreign = [...orders, ...alreadyReceived].filter(
        (order) => String(order.branch_id ?? '') !== scopeBranchId,
      );
      if (foreign.length) {
        this.forbidden(
          `${foreign.length} ta buyurtma boshqa filialga tegishli — ` +
            'faqat o‘z filialingiz buyurtmalarini qabul qila olasiz',
        );
      }
    }

    // Hammasi allaqachon qabul qilingan — yozadigan narsa yo'q.
    if (!orders.length) {
      return alreadyReceivedResult();
    }

    // 2. Validate customers via RMQ (batch)
    /**
     * Skan auditi 2026-11-23 (#104): mijozlar (identity) va tumanlar
     * (logistics) bir-biriga bog'liq emas — PARALLEL so'raladi. Ilgari ketma-
     * ket edi va har skan-qabulga bitta RPC aylanishi qo'shilardi. Tumanlar
     * qidiruv filtridan OLDINGI ro'yxat bo'yicha (ustki to'plam — ortiqcha
     * tuman zarar qilmaydi).
     */
    const customerIds = [
      ...new Set(orders.map((o) => o.customer_id).filter(Boolean)),
    ];
    const districtIds = [
      ...new Set(orders.map((o) => o.district_id).filter(Boolean) as string[]),
    ];
    assertWithinDeadline();
    const districtsPromise = rmqSend<{
      data: Array<{
        id: string;
        /** Skan javobidagi `received_orders[].district_name` uchun. */
        name?: string | null;
        assigned_region?: string | number | null;
        assignedToRegion?: { id?: string | number | null } | null;
        region_id?: string | number | null;
        region?: { id?: string | number | null } | null;
      }>;
    }>(
      this.logisticsClient,
      { cmd: 'logistics.district.find_by_ids' },
      { ids: districtIds },
      rpcBudget(RMQ_SERVICE_TIMEOUT),
    );
    // Mijoz so'rovi yiqilsa tuman va'dasi «ushlanmagan rad» bo'lib qolmasin.
    districtsPromise.catch(() => undefined);
    const customersRes = await rmqSend<{
      data: Array<{ id: string; name?: string; phone_number?: string }>;
    }>(
      this.identityClient,
      { cmd: 'identity.customer.find_by_ids' },
      { ids: customerIds },
      rpcBudget(RMQ_SERVICE_TIMEOUT),
    );
    const customerMap = new Map(
      (customersRes?.data ?? []).map((c) => [String(c.id), c]),
    );

    // 3. Optional search filter on customer name/phone (via identity-service DB, not in-memory)
    if (search?.trim()) {
      const searchRes = await rmqSend<{ data: Array<{ id: string }> }>(
        this.identityClient,
        { cmd: 'identity.customer.search' },
        { search: search.trim(), limit: 1000 },
      );
      const matchingIds = new Set(
        (searchRes?.data ?? []).map((c) => String(c.id)),
      );
      orders = orders.filter((o) => matchingIds.has(o.customer_id));
      if (!orders.length) {
        if (alreadyReceived.length) {
          return alreadyReceivedResult();
        }
        this.notFound("Qidiruv bo'yicha buyurtma topilmadi");
      }
    }

    if (
      orders.length + alreadyReceived.length !== uniqueOrderIds.length &&
      !search?.trim()
    ) {
      this.badRequest(
        'Buyurtmalarning bir qismi topilmadi yoki yangi (NEW) holatda emas',
      );
    }

    // 4. Validate customers exist
    for (const order of orders) {
      if (!customerMap.has(order.customer_id)) {
        this.notFound(`Buyurtma ${formatOrderRef(order.id)} mijozi topilmadi`);
      }
    }

    // 5. Fetch district data via RMQ (batch) — xizmat hududi
    // `assigned_region ?? region_id` (LC-13): biriktirilmagan (NULL) eski
    // tuman o'z viloyatiga xizmat qiladi, 404 emas.
    const districtsRes = await districtsPromise;
    const districtMap = new Map(
      (districtsRes?.data ?? []).map((d) => [String(d.id), d]),
    );

    // 6. Build payload for logistics post assignment
    const logisticsPayload: Array<{
      order_id: string;
      assigned_region: string;
      assigned_branch?: string;
      total_price: number;
    }> = [];
    // YfWZXu9g: buyurtma → aniqlangan hudud (pastda bo'sh region_id ga yoziladi).
    const regionByOrderId = new Map<string, string>();
    for (const order of orders) {
      const district = districtMap.get(order.district_id!);
      // LC-13 `resolveRegionIdForDistrict` bilan bir xil tartib: birinchi
      // raqamli qiymat — `assigned_region ?? region_id`.
      const assignedRegion =
        [
          district?.assigned_region,
          district?.assignedToRegion?.id,
          district?.region_id,
          district?.region?.id,
        ]
          .map((candidate) => String(candidate ?? '').trim())
          .find((candidate) => /^\d+$/.test(candidate)) ?? null;
      if (!assignedRegion) {
        this.notFound(
          `Buyurtma ${formatOrderRef(order.id)} uchun tuman yoki viloyat topilmadi`,
        );
      }
      regionByOrderId.set(String(order.id), assignedRegion);
      logisticsPayload.push({
        order_id: order.id,
        assigned_region: assignedRegion,
        assigned_branch: order.branch_id ? String(order.branch_id) : undefined,
        total_price: Number(order.total_price ?? 0),
      });
    }

    // 7. Delegate post creation/update to logistics-service via RMQ
    /**
     * ⚠️ `retries: 0` — pochta hisoblagichini oshiradi, IDEMPOTENT EMAS (skan
     * auditi 2026-11-28). Sukut (2 qayta yuborish) har timeout'da buyurtmani
     * pochtaga yana qo'shardi — `order_quantity`/`post_total_price` oshib
     * ketardi (yonidagi ombor yo'li allaqachon `retries: 0`).
     */
    assertWithinDeadline(RECEIVE_RPC_MARGIN_MS);
    const postAssignments = await rmqSend<{
      data: Array<{ order_id: string; post_id: string }>;
    }>(
      this.logisticsClient,
      { cmd: 'logistics.post.receive_orders' },
      { orders: logisticsPayload },
      rpcBudget(RMQ_SERVICE_TIMEOUT) ?? {
        timeoutMs: RMQ_SERVICE_TIMEOUT,
        retries: 0,
      },
    );

    const assignmentMap = new Map(
      (postAssignments?.data ?? []).map((a) => [a.order_id, a.post_id]),
    );

    /**
     * ⚠️ MAS'ULIYAT ZANJIRI QABULDA MUHRLANADI (Andijon E2E, rTzcjrdo).
     *
     * Ilgari qabul faqat holat va `post_id` ni yozardi: `last_handover_at`
     * yaratilish vaqtida, `last_handover_by` null qolardi — "posilkani HQ'da
     * kim qabul qildi" savoliga tizim javob bermasdi. Endi qabul qilgan
     * xodim, vaqt va ushlovchi (HQ yoki o'sha filial) yoziladi, ushlovchi
     * o'zgargan bo'lsa custody hodisasi ham ochiladi.
     */
    const receivedAt = new Date();
    const receivedBy = this.numericActorId(requester?.id);
    // Doirasiz (SA/admin) qabul — HQ; HQ id'ni so'rash shart emas.
    const receiverHolder = scopeBranchId
      ? await this.resolveHolderFromState(scopeBranchId, null)
      : {
          holder_type: OrderHolderType.HQ,
          holder_branch_id: null,
          holder_courier_id: null,
        };
    const actorId = requester?.id ? String(requester.id) : 'system';
    const actorRole = requester?.id
      ? this.custody.toTrackingRole(requester.roles)
      : 'system';

    // 8. Update order statuses + enqueue search sync (single TX)
    /** Parallel so'rov oldinroq yozib ulgurgan buyurtmalar (pastga qarang). */
    const racedIds = new Set<string>();
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);
      for (const order of orders) {
        const postId = assignmentMap.get(order.id);
        const previousStatus = order.status;
        const nextStatus = Order_status.RECEIVED;
        const previousHolder = {
          type: order.holder_type ?? null,
          branchId: order.holder_branch_id ?? null,
          courierId: order.holder_courier_id ?? null,
        };
        /**
         * ⚠️ YfWZXu9g — `region_id` QABULDA TO'LDIRILADI. Hudud yuqorida
         * tumandan (`assigned_region ?? region_id`) aniqlanib FAQAT pochtaga
         * uzatilardi, buyurtmaning o'ziga yozilmasdi: HQ'da yaratilgan
         * (region_id yuborilmagan) buyurtma NULL hudud bilan qolardi (jonli
         * E2E #31) — filialga dispatch va hudud filtrlari unga tayanadi.
         * Faqat BO'SH bo'lsa yoziladi (yaratishda berilgan hudud ustidan
         * yozilmaydi); qiymat — pochta tanlangan hudud (LC-13
         * `resolveRegionIdForDistrict` bilan bir xil tartib: avval
         * `assigned_region`, bo'lmasa tumanning o'z `region_id` si).
         */
        const regionFill = String(order.region_id ?? '').trim()
          ? null
          : (regionByOrderId.get(String(order.id)) ?? null);
        /**
         * ⚠️ `status = 'new'` SHARTI — qabulni faqat bitta so'rov yozadi.
         * UPDATE qatorni qulflaydi; parallel so'rov kutadi, keyin shartni
         * qayta tekshiradi va 0 qator oladi. Bunday buyurtma bu so'rovda
         * QAYTA yozilmaydi (javobgarlik/webhook ikkilanmaydi) va javobda
         * «allaqachon qabul qilingan» bo'lib qaytadi.
         *
         * Rizo qopi (ega 2026-12-09): qabul skanergacha yashirin hamkor
         * posilkasini OCHADI (`intake_hidden = false`) va sanasini skan
         * vaqtiga suradi (ega: ro'yxat va hisobotdagi sana — skan kuni).
         * Ikkalasi SHU shartli UPDATE ichida — qabuldan ajralib qololmaydi.
         * `createdAt` faqat shu paytda yashirin bo'lgan qatorda o'zgaradi
         * (`INTAKE_RECEIVED_CREATED_AT_SQL`), oddiy buyurtma o'z sanasini
         * saqlaydi. Qabul qilinmagan posilkani hamkor bekor qilsa
         * (`cancelPreDeliveryOrder`) — bayroq tegilmaydi.
         */
        const wasIntakeHidden = order.intake_hidden === true;
        const updateResult = await queryRunner.manager
          .createQueryBuilder()
          .update(Order)
          .set({
            status: nextStatus,
            post_id: postId ?? null,
            ...(regionFill ? { region_id: regionFill } : {}),
            holder_type: receiverHolder.holder_type,
            holder_branch_id: receiverHolder.holder_branch_id,
            holder_courier_id: receiverHolder.holder_courier_id,
            last_handover_at: receivedAt,
            last_handover_by: receivedBy,
            createdAt: () => INTAKE_RECEIVED_CREATED_AT_SQL,
            intake_hidden: false,
          })
          .where('id = :id AND "status" = :expectedStatus', {
            id: order.id,
            expectedStatus: Order_status.NEW,
          })
          .execute();
        if (updateResult?.affected === 0) {
          racedIds.add(String(order.id));
          // Pochta hisoblagichiga bu buyurtma ikkinchi marta qo'shildi
          // (logistics chaqiruvi tranzaksiyadan tashqarida) — kuzatish uchun.
          this.logger.warn(
            `receive: #${order.id} parallel so'rovda allaqachon qabul ` +
              `qilingan; pochta #${postId ?? '-'} hisoblagichini tekshiring`,
          );
          continue;
        }

        if (previousStatus !== nextStatus) {
          await this.custody.createTrackingEvent(
            {
              order_id: order.id,
              from_status: previousStatus,
              to_status: nextStatus,
              changed_by: actorId,
              changed_by_role: actorRole,
              note: internal?.scanVerified
                ? 'Posilka skanerlab qabul qilindi va pochtaga ajratildi'
                : 'Order assigned to post',
            },
            trackingRepo,
          );
        }
        const holderChanged =
          previousHolder.type !== receiverHolder.holder_type ||
          String(previousHolder.branchId ?? '') !==
            String(receiverHolder.holder_branch_id ?? '') ||
          String(previousHolder.courierId ?? '') !==
            String(receiverHolder.holder_courier_id ?? '');
        if (holderChanged) {
          await this.custody.createCustodyEvent(
            {
              order_id: String(order.id),
              from_holder_type: previousHolder.type,
              to_holder_type: receiverHolder.holder_type,
              from_branch_id: previousHolder.branchId,
              to_branch_id: receiverHolder.holder_branch_id,
              from_courier_id: previousHolder.courierId,
              to_courier_id: receiverHolder.holder_courier_id,
              changed_by: actorId,
              changed_by_role: actorRole,
              note: 'Qabul qilindi',
            },
            custodyRepo,
          );
        }
        order.status = nextStatus;
        order.post_id = postId ?? null;
        if (regionFill) {
          order.region_id = regionFill;
        }
        order.holder_type = receiverHolder.holder_type;
        order.holder_branch_id = receiverHolder.holder_branch_id;
        order.holder_courier_id = receiverHolder.holder_courier_id;
        order.last_handover_at = receivedAt;
        order.last_handover_by = receivedBy;
        // Rizo qopi: endi ko'rinadi — qidiruvga AYNI tranzaksiyada tushadi.
        order.intake_hidden = false;
        if (wasIntakeHidden) {
          order.createdAt = receivedAt;
        }
        await this.syncOrderToSearch(order, queryRunner.manager);
      }
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      try {
        this.handleDbError(error);
      } catch (mappedError) {
        if (mappedError instanceof RpcException) {
          throw mappedError;
        }
      }
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    // Faqat SHU so'rov yozgan buyurtmalar — parallel so'rovniki o'zida.
    const receivedOrders = orders.filter(
      (order) => !racedIds.has(String(order.id)),
    );

    // Skan auditi 2026-11-28: jurnal yozuvlari javobni KUTDIRMAYDI (qabul
    // commit bo'lgan; `log` xatoni o'zi yutadi) — har yozuv pool ulanishini
    // kutib, o'z vaqtida commit bo'lgan qabulni ham 504 ga aylantirishi mumkin edi.
    for (const order of receivedOrders) {
      void this.activityLog.log({
        entity_type: 'Order',
        entity_id: String(order.id),
        action: ActivityAction.STATUS_CHANGE,
        old_value: { status: Order_status.NEW },
        new_value: {
          status: Order_status.RECEIVED,
          post_id: order.post_id,
        },
        description: ActivityDescribeUz.orderStatusChanged(
          order.id,
          Order_status.NEW,
          Order_status.RECEIVED,
        ),
      });
    }

    /**
     * T1 K3 — hamkorga `received` («Elchi qabul qildi») webhooki. Tranzaksiya
     * yopilgandan KEYIN va kutilmaydi: integration-service ishlamasa ham
     * qabul javobi 200 (signal yo'qolsa — faqat log).
     */
    for (const order of receivedOrders) {
      if (!order.external_id) continue;
      void this.queueExternalStatusSync(
        order,
        'received',
        Order_status.NEW,
        Order_status.RECEIVED,
      ).catch((error: unknown) =>
        this.logger.warn(
          `received webhook navbatga qo'yilmadi (order=${order.id}): ` +
            (error instanceof Error ? error.message : String(error)),
        ),
      );
    }

    return successRes(
      {
        received_ids: receivedOrders.map((order) => String(order.id)),
        already_received_ids: [...alreadyReceivedIds, ...racedIds],
        /**
         * Rizo qopi (ega 2026-12-09): skan qabulida ochilgan posilkalar
         * qisqa ko'rinishi — skaner ekrani ularni ro'yxatda faqat endi
         * ko'radi (oldin yashirin edi). Mijoz va tuman yuqorida allaqachon
         * o'qilgan — qo'shimcha RPC yo'q. Faqat skan yo'lida (`order.receive`
         * javobi o'zgarmaydi); `receiveExternalByScan` yuqoriga ko'taradi.
         */
        ...(internal?.scanVerified
          ? {
              received_orders: receivedOrders
                .slice(0, RECEIVED_ORDERS_RESPONSE_LIMIT)
                .map((order): ScanReceivedOrder => ({
                  id: String(order.id),
                  token: order.qr_code_token ?? null,
                  order_number: orderNumberOf(order.id) || null,
                  customer_name:
                    customerMap.get(String(order.customer_id))?.name ?? null,
                  district_name:
                    districtMap.get(String(order.district_id ?? ''))?.name ??
                    null,
                  total_price: Number(order.total_price ?? 0),
                })),
            }
          : {}),
      },
      200,
      'Orders received',
    );
  }

  /**
   * TASHQI POSILKANI SKANERLAB QABUL QILISH.
   *
   * Operator posilkani qo'lida ushlab yorliqdagi QR'ni skanerlaydi. Server
   * tokenni BUYURTMAGA moslaydi — ya'ni "qabul qildim" degan yozuv faqat
   * jismonan qo'lda bo'lgan posilka uchun paydo bo'ladi.
   *
   * NEGA TOKEN, ID EMAS. Ilgari frontend skanerlagan tokenni o'zi
   * buyurtmaga moslab, serverga `order_ids` yuborardi. Ya'ni server
   * skanerlash bo'lgan-bo'lmaganini BILMASDI va darvozani chetlab o'tish
   * mumkin edi (audit K2). Token serverga kelganda dalil serverda bo'ladi.
   *
   * ⚠️ TOPILMAGAN TOKENLAR JIMGINA TASHLANMAYDI — javobda qaytadi.
   * Operator nechta posilka qabul qilinmaganini va nima uchun bilishi kerak,
   * aks holda qolib ketgan posilkani hech kim sezmaydi.
   */
  async receiveExternalByScan(input: {
    tokens: string[];
    requester?: { id?: string; roles?: string[] } | null;
  }) {
    const tokens = Array.from(
      new Set(
        (input.tokens ?? []).map((t) => String(t ?? '').trim()).filter(Boolean),
      ),
    );
    if (!tokens.length) {
      this.badRequest('tokens majburiy');
    }
    /**
     * Bir so'rovda qabul qilinadigan posilka soni chegaralangan: skaner
     * sessiyasi odatda o'nlab posilka, mingtalik so'rov esa tranzaksiyani
     * uzoq ushlab turardi.
     */
    if (tokens.length > 200) {
      this.badRequest('bir so‘rovda 200 tadan ko‘p token yuborib bo‘lmaydi');
    }

    /**
     * QOP YORLIG'I — BITTA SKAN, BUTUN QOP.
     *
     * ⚠️ NEGA KERAK. Hamkor 12 posilkani bitta qopda yuboradi va qop ustida
     * UMUMIY yorliq bo'ladi. Ilgari operator 12 posilkani BITTALAB
     * skanerlashi kerak edi — sekin, va bittasi o'tkazib yuborilsa
     * jimgina qabul qilinmay qolardi.
     *
     * Endi skanerlangan token QOP yorlig'i bo'lsa, u o'sha qopdagi BARCHA
     * posilka tokenlariga ochiladi va qolgan mantiq (javobgarlik, filial,
     * pochtaga ajratish) O'ZGARISHSIZ ishlaydi.
     *
     * ⚠️ FAQAT `NEW` va `EXTERNAL` olinadi. Qopning bir qismi avval
     * bittalab skanerlangan bo'lishi mumkin — ularni qayta olish
     * `receiveNewOrders` ni ikki marta chaqirib javobgarlik yozuvini
     * IKKILANTIRARDI.
     */
    const batchMembers = await this.orderRepo.find({
      where: {
        external_batch_token: In(tokens),
        isDeleted: false,
        status: Order_status.NEW,
        source: Order_source.EXTERNAL,
      },
      select: ['qr_code_token', 'external_batch_token'],
    });
    /** Qaysi skanerlangan token QOP bo'lib chiqdi — javobda aytiladi. */
    const batchTokens = new Set(
      batchMembers
        .map((o) => String(o.external_batch_token ?? ''))
        .filter(Boolean),
    );
    const expandedTokens = Array.from(
      new Set([
        ...tokens,
        ...batchMembers
          .map((o) => String(o.qr_code_token ?? ''))
          .filter(Boolean),
      ]),
    );

    const orders = await this.orderRepo.find({
      where: {
        qr_code_token: In(expandedTokens),
        isDeleted: false,
        status: Order_status.NEW,
        source: Order_source.EXTERNAL,
      },
    });

    /**
     * Topilmagan tokenlar SABABI bilan ajratiladi. Bitta umumiy "topilmadi"
     * xabari operatorni ko'r qoldirardi: token boshqa manbadan bo'lishi,
     * allaqachon qabul qilingan bo'lishi yoki umuman tizimda bo'lmasligi
     * mumkin — bular uch xil harakat talab qiladi.
     */
    const matched = new Map(orders.map((o) => [String(o.qr_code_token), o]));
    /**
     * `code` (2026-12-19) — o'sha sababning o'zgarmas kodi: frontend
     * `not_found` kodini bir daqiqa eslab qoladi va qayta skanda so'rov
     * yubormaydi (matnga tayanib bo'lmaydi).
     */
    const unmatched: Array<{
      token: string;
      reason: string;
      code: 'not_found' | 'not_external' | 'wrong_status' | 'not_receivable';
    }> = [];
    /**
     * Skan auditi 2026-11-23 (#22/#89): allaqachon `received` posilka —
     * «qabul qilinmadi» emas. Gateway timeout'idan keyin (order-service ishni
     * tugatgan) qayta bosilsa ilgari HAR token «allaqachon 'received'
     * holatida» bo'lib `unmatched` ga tushar va ekran «0 qabul qilindi»
     * derdi. Endi ular alohida ro'yxatda — operator ularni qabul qilingan deb
     * ko'radi.
     */
    const alreadyReceived: Array<{ token: string; order_id: string }> = [];
    for (const token of tokens) {
      if (matched.has(token)) continue;
      /**
       * ⚠️ QOP TOKENI "topilmadi" EMAS. U posilka tokeni bo'lmagani uchun
       * `matched` da yo'q, lekin o'z qopidagi posilkalarni ochib berdi —
       * ya'ni skan MUVAFFAQIYATLI. Bu tekshiruvsiz operator har qop
       * skanidan keyin "topilmadi" xatosini ko'rardi.
       */
      if (batchTokens.has(token)) continue;
      const anyOrder = await this.orderRepo.findOne({
        where: { qr_code_token: token, isDeleted: false },
      });
      if (!anyOrder) {
        unmatched.push({
          token,
          reason: 'tizimda topilmadi',
          code: 'not_found',
        });
      } else if (anyOrder.source !== Order_source.EXTERNAL) {
        unmatched.push({
          token,
          reason: 'tashqi posilka emas',
          code: 'not_external',
        });
      } else if (anyOrder.status === Order_status.RECEIVED) {
        alreadyReceived.push({ token, order_id: String(anyOrder.id) });
      } else if (anyOrder.status !== Order_status.NEW) {
        unmatched.push({
          token,
          reason: `allaqachon '${anyOrder.status}' holatida`,
          code: 'wrong_status',
        });
      } else {
        unmatched.push({
          token,
          reason: 'qabul qilib bo‘lmadi',
          code: 'not_receivable',
        });
      }
    }

    /**
     * `ok` — monitoring shunga qaraydi (n9o0KYd5). HTTP kodi har doim 200
     * (resurs yaratilmaydi), shuning uchun "hech narsa qabul qilinmadi"
     * holatini HTTP koddan emas, aynan shu bayroqdan bilish kerak.
     * `partial` — bir qismi qabul qilindi, qolgani `unmatched` da.
     */
    if (!orders.length) {
      // Monitoring signali (n9o0KYd5): gateway `receive_by_scan_total{outcome="none"}`
      // hisoblagichini oshiradi, bu yerda esa SABABLAR yoziladi — alert
      // kelganda "nega hech narsa qabul qilinmadi" logdan topiladi.
      const reasons = unmatched.reduce<Record<string, number>>((acc, u) => {
        acc[u.reason] = (acc[u.reason] ?? 0) + 1;
        return acc;
      }, {});
      this.logger.warn(
        `receive-by-scan: hech narsa qabul qilinmadi (received=0) — ` +
          `tokens=${tokens.length}, requester=${input.requester?.id ?? '-'}, ` +
          `reasons=${JSON.stringify(reasons)}`,
      );
      if (alreadyReceived.length) {
        return successRes(
          {
            ok: true,
            partial: unmatched.length > 0,
            received: 0,
            already_received: alreadyReceived,
            unmatched,
          },
          200,
          'Scanned parcels already received',
        );
      }
      return successRes(
        {
          ok: false,
          partial: false,
          received: 0,
          already_received: alreadyReceived,
          unmatched,
        },
        200,
        'No scannable parcels matched',
      );
    }

    /**
     * Qabul qilishning O'ZI mavjud yo'ldan o'tadi — filial doirasi, mijoz
     * tekshiruvi, tuman→viloyat xaritasi va POCHTAGA AJRATISH allaqachon
     * o'sha yerda. Nusxa ko'chirsak ikki yo'l asta bir-biridan farq qila
     * boshlardi.
     *
     * `scanVerified` — skanerlash DALILI serverda tekshirilgani belgisi.
     */
    const result = await this.receiveNewOrders(
      orders.map((o) => o.id),
      undefined,
      input.requester,
      { scanVerified: true },
    );

    const batches = await this.scannedBatchCounts(
      Array.from(batchTokens),
      orders,
      input.requester,
    );

    // Qabul ichida parallel so'rov ulgurgan buyurtmalar — «allaqachon» (idempotent).
    const receivedDetail = (result as { data?: unknown } | null)?.data as
      | {
          received_ids?: unknown;
          already_received_ids?: unknown;
          received_orders?: unknown;
        }
      | undefined;
    /**
     * Rizo qopi (ega 2026-12-09): shu skanda ochilgan posilkalar (oldin
     * yashirin edi) — `receiveNewOrders` allaqachon o'qigan mijoz/tuman
     * bilan, ≤ 200 ta. `detail` da takrorlanmaydi.
     */
    const { received_orders: receivedOrdersRaw, ...detailRest } =
      receivedDetail ?? {};
    const receivedOrders: ScanReceivedOrder[] = Array.isArray(receivedOrdersRaw)
      ? (receivedOrdersRaw as ScanReceivedOrder[]).slice(
          0,
          RECEIVED_ORDERS_RESPONSE_LIMIT,
        )
      : [];
    const racedIds = new Set(
      Array.isArray(receivedDetail?.already_received_ids)
        ? receivedDetail.already_received_ids.map(String)
        : [],
    );
    for (const order of orders) {
      if (racedIds.has(String(order.id))) {
        alreadyReceived.push({
          token: String(order.qr_code_token),
          order_id: String(order.id),
        });
      }
    }

    return successRes(
      {
        ok: true,
        partial: unmatched.length > 0,
        received: orders.length - racedIds.size,
        /**
         * Rizo qopi: `{ id, token, order_number, customer_name,
         * district_name, total_price }` — shu so'rovda HAQIQATAN qabul
         * qilinganlar (parallel so'rov ulgurganlari `already_received` da).
         */
        received_orders: receivedOrders,
        already_received: alreadyReceived,
        unmatched,
        /**
         * Qaysi skan QOP bo'lib chiqdi — operator "bitta skanerlaganimda
         * 12 ta qabul qilindi" degan natijani TUSHUNISHI kerak.
         */
        batch_tokens: Array.from(batchTokens),
        /**
         * Sm3LZ6EN — chala qop ogohlantirishi: `batch` bitta qop skanida,
         * `batches` har doim (bir so'rovda bir nechta qop bo'lishi mumkin).
         */
        batch: batches.length === 1 ? batches[0] : null,
        batches,
        detail: receivedDetail ? detailRest : null,
      },
      200,
      'Scanned parcels received',
    );
  }

  /**
   * Sm3LZ6EN — skanerlangan qoplar sonlari, qabul qilingandan KEYINGI holatda.
   *
   * ⚠️ XATO YUTILADI va bu ataylab: posilkalar allaqachon qabul qilingan
   * (tranzaksiya yopilgan). Son olinmagani uchun xato qaytarsak operator
   * qayta skanerlaydi va "allaqachon qabul qilingan" oladi — asosiy natija
   * yo'qolardi.
   */
  private async scannedBatchCounts(
    batchTokens: string[],
    orders: Order[],
    requester?: { id?: string; roles?: string[] } | null,
  ): Promise<ScannedExternalBatch[]> {
    if (!batchTokens.length) return [];
    try {
      const branchId = await this.resolveReceiveBranchScope(requester);
      const counts = await countExternalBatches(this.orderRepo, batchTokens, {
        branch_id: branchId ?? undefined,
      });
      return counts.map((count) =>
        toScannedBatch(
          count,
          orders.filter(
            (order) =>
              order.external_batch_token === count.external_batch_token,
          ).length,
        ),
      );
    } catch (error) {
      this.logger.warn(
        `receive-by-scan: qop sonlarini olib bo'lmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /**
   * TASHQI BUYURTMANI QABUL QILISH.
   *
   * `options.strict` — CHAQIRUVCHI TAXMIN QILISHNI TAQIQLAYDI.
   *
   * ⚠️ NEGA KERAK BO'LDI (adversarial tekshiruv). Tortib olish yo'lida
   * importni operator qo'lda ishga tushiradi va natijani ko'radi. CRM
   * webhooki esa to'xtovsiz keladi va hech kim qaramaydi — shu bois
   * "aniqlanmasa taxmin qil" xatti-harakati o'sha yerda xavfli:
   *
   *   • tuman mos kelmasa zaxira = JADVALDAGI BIRINCHI tuman, ya'ni posilka
   *     jimgina boshqa viloyatga ketardi (tuman tarifni ham belgilaydi);
   *   • narx kaliti mos kelmasa 0, ya'ni COD 0 bo'lib pul yo'qolardi.
   *
   * `strict: true` bo'lsa bunday qator YARATILMAYDI — `skipped` ga aniq
   * sabab bilan tushadi va webhook jurnalida ko'rinadi.
   */
  /**
   * MIJOZDAN YIG'ILADIGAN NAQD.
   *
   * Kassa matematikasining BIRINCHI raqami. Shu paytgacha uning o'rnida
   * `total_price` turardi, ya'ni "mijoz qancha to'lasa kuryer shuncha naqd
   * yig'di" deb hisoblanardi. Ikki holatda bu yolg'on:
   *
   *   • mijoz onlayn to'lagan (`paid_online_amount > 0`) — pul MARKETGA
   *     tushadi, pochta unga aralashmaydi (foydalanuvchi qarori 2026-09-14);
   *   • hamkor `cod_amount: 0` bilan prepaid posilka yuborgan — bu
   *     `createPartnerShipment` da hujjatlashtirilgan holat.
   *
   * Ikkalasida ham kuryer NAQD YIG'MAYDI, lekin majburiyatlar qoladi:
   * marketdan yetkazish haqi olinishi, kuryerga ulushi to'lanishi kerak.
   * `total_price − paid_online_amount` aynan shuni beradi va qolgan
   * formulalar (`marketExpense`, `courierExpense`) o'zgarishsiz to'g'ri
   * ishlaydi — ular allaqachon 0 so'mlik buyurtma uchun yozilgan.
   */
  private resolveCollectibleAmount(order: Order): number {
    const total = Number(order.total_price ?? 0);
    const online = Number(order.paid_online_amount ?? 0);
    return Math.max(total - online, 0);
  }

  /**
   * ONLAYN TO'LOVNI BUYURTMAGA QAYD ETISH (7-bosqich).
   *
   * ⚠️ PULNI KASSAGA KO'CHIRMAYDI. Foydalanuvchi qarori (2026-09-13):
   * onlayn pul hozircha kassaga yozilmaydi, faqat daftarga. Bu metod
   * buyurtmadagi IKKI maydonni yangilaydi va shu bilan tugaydi —
   * `markByProvider` dagi ayni naqsh ("status-only, moliya emitsiz").
   *
   * ⚠️ NEGA BITTA METOD. Buyurtmani topish, summani tekshirish va yozish —
   * uchalasi ayni yerda, order-service ichida. Ular integration-service'ga
   * bo'linsa, "topdim → boshqa jarayon o'zgartirdi → yozdim" poygasi
   * paydo bo'lardi. Dublikatning qat'iy to'sig'i esa chaqiruvchida
   * (`payment_transactions` UNIQUE).
   */
  async recordOnlinePayment(input: {
    integration_slug?: string;
    provider_transaction_id?: string;
    /**
     * Ulanish bog'langan market (bo'lsa). Berilgan bo'lsa buyurtma AYNI
     * marketga tegishli bo'lishi shart — aks holda bir marketning to'lov
     * tizimi boshqa marketning buyurtmasini "to'langan" deb belgilay olardi.
     */
    integration_market_id?: string | null;
    order_ref?: string;
    /** Havola qaysi maydonga tegishli. Sukut: buyurtma raqami. */
    /**
     * Havola qaysi maydonga tegishli.
     *
     * ⚠️ ELCHI'DA `order_number` USTUNI YO'Q — buyurtma raqami `id`ning
     * O'ZI (`order-service.service.ts` — `order_number: String(order.id)`).
     * PCS/BeePost'da alohida `order_number` ketma-ketligi bor, bu yerda
     * esa yo'q; ikkisini aralashtirmaslik kerak.
     */
    order_ref_field?: 'id' | 'external_id' | 'qr_code_token';
    amount?: unknown;
    currency?: string;
    /** BIZNING holat: provayderning xom holati chaqiruvchida xaritalanadi. */
    status?: string;
  }) {
    const ref = String(input?.order_ref ?? '').trim();
    if (!ref) {
      return successRes(
        { outcome: 'order_ref_missing' },
        200,
        'to‘lov havolasi yo‘q',
      );
    }

    /**
     * FAQAT `succeeded` va `refunded` buyurtmaga tegadi.
     *
     * `pending` — pul hali kelmagan (to'lov tizimi tranzaksiyani band
     * qilgan). Uni "to'langan" deb belgilash eng xavfli xato bo'lardi:
     * kuryer naqd yig'masdi, pul esa kelmasdi.
     * `failed` — yozuv sifatida saqlanadi, lekin qo'llanmaydi.
     */
    const status = String(input?.status ?? '').toLowerCase();
    if (status !== 'succeeded' && status !== 'refunded') {
      return successRes(
        { outcome: 'ignored_status', status },
        200,
        'to‘lov holati qo‘llanmadi',
      );
    }

    const amount = this.safeExternalAmount(input?.amount);
    if (amount === null || amount <= 0) {
      this.logger.warn(
        `online payment REFUSED: summa yaroqsiz (${String(input?.amount)})`,
      );
      return successRes(
        { outcome: 'amount_invalid' },
        200,
        'to‘lov summasi yaroqsiz',
      );
    }

    const field = input?.order_ref_field ?? 'id';
    /**
     * ⚠️ Maydon nomi FOYDALANUVCHI SOZLAMASIDAN keladi — uni
     * to'g'ridan-to'g'ri `where` ga qo'yish mumkin emas. Faqat oq ro'yxat.
     */
    const where: Record<string, unknown> = { isDeleted: false };
    if (field === 'external_id') {
      where.external_id = ref;
    } else if (field === 'qr_code_token') {
      where.qr_code_token = ref;
    } else {
      /**
       * `id` — bigint. Son bo'lmagan havolani `where` ga qo'ysak Postgres
       * `22P02` tip xatosi beradi va webhook 500 bilan yiqilardi; provayder
       * esa qayta-qayta yuborishni boshlardi.
       */
      if (!/^\d+$/.test(ref)) {
        return successRes(
          { outcome: 'order_not_found', reason: 'id son emas' },
          200,
          'buyurtma topilmadi',
        );
      }
      where.id = ref;
    }

    /**
     * ⚠️ IKKITA QATOR TOPILSA RAD ETILADI (adversarial topilma).
     *
     * `external_id` va `qr_code_token` ustunlari UNIQUE EMAS
     * (`order.entity.ts` — indeks ataylab unique qilinmagan, chunki eski
     * ma'lumotda dublikat bor). `findOne` esa tartibsiz BITTASINI oladi —
     * ya'ni to'lov BOSHQA mijozning buyurtmasiga yozilishi mumkin edi va
     * u posilka "to'langan" bo'lib ketardi.
     *
     * Ikkitani so'raymiz: bittadan ko'p bo'lsa qaysi biri ekani NOMA'LUM
     * va taxmin qilish pul bilan qilinadigan eng yomon ish.
     */
    const matches = await this.orderRepo.find({ where, take: 2 });
    if (matches.length > 1) {
      this.logger.warn(
        `online payment REFUSED: ${field}=${ref} bo‘yicha ${matches.length} ` +
          'buyurtma topildi — qaysi biri ekani noma‘lum',
      );
      return successRes(
        { outcome: 'order_ref_ambiguous', matches: matches.length },
        200,
        'havola bir nechta buyurtmaga mos keldi',
      );
    }
    const order = matches[0];
    if (!order) {
      this.logger.warn(
        `online payment: buyurtma topilmadi (${field}=${ref}) — ` +
          'pul keldi, lekin bog‘lanmadi',
      );
      return successRes(
        { outcome: 'order_not_found' },
        200,
        'buyurtma topilmadi',
      );
    }

    /**
     * ⚠️ YOPILGAN BUYURTMAGA QO'LLANMAYDI.
     *
     * Buyurtma allaqachon sotilgan bo'lsa, kuryer naqd pulni YIG'IB
     * BO'LGAN. Ustiga onlayn to'lovni qo'shsak, mijoz IKKI MARTA to'lagan
     * bo'lib chiqadi va tizim buni "hammasi joyida" deb ko'rsatardi.
     * Bu holat qaytarish (refund) talab qiladi — bu ODAM qarori, avtomatik
     * hal qilinmaydi. Shu bois natija KO'RINADIGAN qilinadi.
     */
    /**
     * ⚠️ TENANT DARVOZASI (adversarial topilma).
     *
     * Ulanish ma'lum bir marketga bog'langan bo'lsa (`market_id`), to'lov
     * FAQAT o'sha marketning buyurtmasiga yozilishi mumkin. Busiz bir
     * marketning to'lov tizimi (yoki uning kaliti qo'lga tushgan odam)
     * tizimdagi ISTALGAN buyurtmani "to'langan" deb belgilab, kuryerni
     * naqd yig'ishdan to'sib qo'yardi.
     *
     * Ulanishda market bog'lanmagan bo'lsa (kompaniya umumiy merchant
     * akkaunti) tekshiruv o'tkazib yuboriladi — bu qonuniy holat.
     */
    const tenantMarket = String(input?.integration_market_id ?? '').trim();
    if (tenantMarket && String(order.market_id) !== tenantMarket) {
      this.logger.warn(
        `online payment REFUSED for order ${order.id}: ulanish marketi ` +
          `${tenantMarket}, buyurtma marketi ${order.market_id}`,
      );
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: String(order.id),
        action: ActivityAction.PAYMENT,
        new_value: {
          outcome: 'market_mismatch',
          integration_market_id: tenantMarket,
          order_market_id: String(order.market_id),
          provider: input?.integration_slug ?? null,
        },
      });
      return successRes(
        {
          outcome: 'market_mismatch',
          order_id: String(order.id),
        },
        200,
        'to‘lov boshqa marketning buyurtmasiga tegishli',
      );
    }

    /**
     * ⚠️ QAYTARISH YOPILGAN BUYURTMADA HAM QAYD ETILADI (adversarial topilma).
     *
     * Ilgari "yopilgan" darvozasi qaytarishdan OLDIN turardi, ya'ni bekor
     * qilingan yoki qaytarilgan buyurtmaning qaytarilgan puli
     * STRUKTURAVIY ravishda yozib bo'lmasdi — aynan eng kerakli holat.
     *
     * Qaytarish majburiyat YARATMAYDI, u `paid_online_amount` ni
     * KAMAYTIRADI; shu bois yopilgan buyurtmada ham xavfsiz.
     */
    const isRefund = status === 'refunded';

    const CLOSED_STATES: string[] = [
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
      Order_status.CANCELLED,
      Order_status.CANCELLED_SENT,
      Order_status.RETURNED_TO_MARKET,
      Order_status.CLOSED,
    ];
    if (!isRefund && CLOSED_STATES.includes(order.status)) {
      this.logger.warn(
        `online payment REFUSED for order ${order.id}: ` +
          `status=${order.status} — kuryer naqd yig‘gan bo‘lishi mumkin, ` +
          'qo‘lda ko‘rib chiqish kerak',
      );
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: String(order.id),
        action: ActivityAction.PAYMENT,
        new_value: {
          outcome: 'order_already_closed',
          order_status: order.status,
          amount,
          provider: input?.integration_slug ?? null,
          provider_transaction_id: input?.provider_transaction_id ?? null,
        },
      });
      return successRes(
        {
          outcome: 'order_already_closed',
          order_id: String(order.id),
          order_number: order.id,
          order_status: order.status,
        },
        200,
        'buyurtma yopilgan — to‘lov qo‘llanmadi',
      );
    }

    const before = Number(order.paid_online_amount ?? 0);
    const total = Number(order.total_price ?? 0);

    if (isRefund) {
      /**
       * Qaytarish — `paid_online_amount` kamayadi, 0 dan pastga tushmaydi.
       * Manfiy qoldiq "biz mijozga qarzdormiz" degan MA'NOSI boshqa narsa
       * va u bu maydonda ifodalanmasligi kerak.
       */
      const after = Math.max(before - amount, 0);
      await this.applyOnlinePaymentToOrder(order, after, total, {
        status,
        amount,
        input,
        before,
      });
      return successRes(
        {
          outcome: 'recorded',
          order_id: String(order.id),
          order_number: order.id,
          paid_online_amount: after,
          payment_status: this.derivePaymentState(after, total),
        },
        200,
        'qaytarish qayd etildi',
      );
    }

    const after = before + amount;
    /**
     * ⚠️ ORTIQCHA TO'LOV QO'LLANMAYDI.
     *
     * Summa buyurtma narxidan oshsa, eng ehtimolli sabab — to'lov
     * NOTO'G'RI buyurtmaga moslashtirilgan (havola takrorlangan yoki
     * provayder boshqa raqam yubordi). Uni qabul qilsak, mijoz to'lamagan
     * buyurtma "to'langan" bo'lib qolardi va kuryer puldan qaytardi.
     *
     * 1 so'm bag'rikenglik — tiyin yumaloqlanishi uchun.
     */
    if (after > total + 1) {
      this.logger.warn(
        `online payment REFUSED for order ${order.id}: ` +
          `${after} > total ${total} — noto‘g‘ri moslashtirish ehtimoli`,
      );
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: String(order.id),
        action: ActivityAction.PAYMENT,
        new_value: {
          outcome: 'amount_exceeds_total',
          amount,
          already_paid_online: before,
          total_price: total,
          provider: input?.integration_slug ?? null,
          provider_transaction_id: input?.provider_transaction_id ?? null,
        },
      });
      return successRes(
        {
          outcome: 'amount_exceeds_total',
          order_id: String(order.id),
          order_number: order.id,
          total_price: total,
          already_paid_online: before,
        },
        200,
        'to‘lov summasi buyurtma narxidan oshdi',
      );
    }

    const applied = await this.applyOnlinePaymentToOrder(order, after, total, {
      status,
      amount,
      input,
      before,
    });
    /**
     * Poygada chegara buzilgan — boshqa to'lov bir vaqtda o'tib ketgan.
     * Natija ortiqcha to'lov bilan AYNI: summa sig'maydi.
     */
    if (!applied) {
      return successRes(
        {
          outcome: 'amount_exceeds_total',
          order_id: String(order.id),
          order_number: order.id,
          total_price: total,
          already_paid_online: before,
          race: true,
        },
        200,
        'to‘lov summasi buyurtma narxidan oshdi (poyga)',
      );
    }

    return successRes(
      {
        outcome: 'recorded',
        order_id: String(order.id),
        order_number: order.id,
        paid_online_amount: after,
        payment_status: this.derivePaymentState(after, total),
      },
      200,
      'to‘lov qayd etildi',
    );
  }

  /**
   * Onlayn to'lov holatini summadan kelib chiqib aniqlash.
   *
   * ⚠️ `Order_status.PAID`/`PARTLY_PAID` BILAN ARALASHTIRMANG — ular market
   * bilan hisob-kitob haqida, bu esa MIJOZNING to'lovi haqida.
   */
  private derivePaymentState(paidOnline: number, total: number): string | null {
    if (paidOnline <= 0) return null;
    // 1 so'm bag'rikenglik — tiyin yumaloqlanishi uchun.
    return paidOnline + 1 >= total ? 'paid' : 'partly';
  }

  /**
   * To'lovni buyurtmaga ATOMIK yozish.
   *
   * ⚠️ NEGA `update({ paid_online_amount: after })` YETMAYDI (adversarial
   * topilma). U "o'qi → hisobla → yoz" ketma-ketligi: bir buyurtmaga ikki
   * to'lov bir vaqtda kelsa (qismiy to'lovlar, turli tranzaksiyalar)
   * ikkisi ham ayni `before` ni o'qib, biri ikkinchisini USTIGA yozardi —
   * ya'ni bitta to'lov JIMGINA yo'qolardi.
   *
   * Endi qiymat SQL ichida oshiriladi (`paid_online_amount + :amt`) va
   * chegara `WHERE` ichida tekshiriladi — ya'ni tekshiruv va yozish bitta
   * atomik amalda. `affected === 0` bo'lsa chegara buzilgan (poyga ichida
   * boshqa to'lov o'tib ketgan).
   *
   * `payment_status` ham SQL ichida hisoblanadi: uni JS'da hisoblab
   * yuborsak, yana eskirgan qiymatga tayangan bo'lardik.
   */
  private async applyOnlinePaymentToOrder(
    order: Order,
    after: number,
    total: number,
    ctx: {
      status: string;
      amount: number;
      before: number;
      input: { integration_slug?: string; provider_transaction_id?: string };
    },
  ): Promise<boolean> {
    const isRefund = ctx.status === 'refunded';
    const nextState = this.derivePaymentState(after, total);

    /**
     * Yangi qiymat ifodasi. Qaytarishda 0 dan pastga tushmaydi
     * (`GREATEST`), to'lovda esa oddiy qo'shish.
     */
    const nextAmountSql = isRefund
      ? 'GREATEST("paid_online_amount" - :amt, 0)'
      : '"paid_online_amount" + :amt';

    /**
     * Holat AYNI ifodadan hisoblanadi. 1 so'm bag'rikenglik tiyin
     * yumaloqlanishi uchun — `derivePaymentState` bilan bir xil qoida.
     */
    const nextStateSql =
      `CASE WHEN ${nextAmountSql} <= 0 THEN NULL ` +
      `WHEN ${nextAmountSql} + 1 >= "total_price" THEN 'paid' ` +
      `ELSE 'partly' END`;

    const qb = this.orderRepo
      .createQueryBuilder()
      .update(Order)
      .set({
        paid_online_amount: () => nextAmountSql,
        payment_status: () => nextStateSql,
      })
      .where('id = :id', { id: order.id })
      .setParameter('amt', ctx.amount);

    /**
     * ⚠️ CHEGARA FAQAT TO'LOVDA. Qaytarish summani kamaytiradi — u yerda
     * "narxdan oshmasin" sharti ma'nosiz va qaytarishni bloklardi.
     */
    if (!isRefund) {
      qb.andWhere('"paid_online_amount" + :amt <= "total_price" + 1');
    }

    const result = await qb.execute();
    if (!result.affected) {
      this.logger.warn(
        `online payment LOST RACE for order ${order.id}: chegara buzilgan ` +
          '(bir vaqtda boshqa to‘lov o‘tib ketgan)',
      );
      return false;
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: ActivityAction.PAYMENT,
      old_value: {
        paid_online_amount: ctx.before,
        payment_status: order.payment_status ?? null,
      },
      new_value: {
        paid_online_amount: after,
        payment_status: nextState,
        event: ctx.status,
        amount: ctx.amount,
        provider: ctx.input.integration_slug ?? null,
        provider_transaction_id: ctx.input.provider_transaction_id ?? null,
      },
      metadata: { order_number: order.id },
    });
    return true;
  }

  async receiveExternalOrders(dto: {
    integration_id: string;
    orders: any[];
    options?: { strict?: boolean; normalized?: boolean };
  }) {
    return this.withExternalImportLock(String(dto?.integration_id ?? ''), () =>
      this.receiveExternalOrdersUnlocked(dto),
    );
  }

  /**
   * BIR SAYT IMPORTI KETMA-KET (2026-12-17). Ikki operator bitta posilkani
   * bir vaqtda skanerlab «Qabul qilish»ni bossa, ikkalasi ham `external_id`
   * tekshiruvidan o'tib, IKKITA buyurtma yaratardi: `IDX_ORDER_EXTERNAL_LOOKUP`
   * noyob emas (entity izohi). BeePost bu yerda `pg_advisory_xact_lock`
   * ishlatardi; bizda yaratish `create()` ning o'z tranzaksiyalarida, shuning
   * uchun SESSIYA qulfi alohida ulanishda — tekshiruv + yaratish butun sikl
   * davomida bitta sayt uchun bittadan. Kutish chegarali: navbat uzoq bo'lsa
   * 409, operator qayta bosadi (bu safar `already_exists`).
   */
  private async withExternalImportLock<T>(
    integrationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `order:external_import:${integrationId}`;
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      const deadline = Date.now() + EXTERNAL_IMPORT_LOCK_WAIT_MS;
      for (;;) {
        const rows: Array<{ ok?: boolean }> = await runner.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok',
          [key],
        );
        if (rows?.[0]?.ok) break;
        if (Date.now() >= deadline) {
          throw new RpcException({
            statusCode: 409,
            message: EXTERNAL_IMPORT_BUSY_MESSAGE,
          });
        }
        await new Promise((resolve) =>
          setTimeout(resolve, EXTERNAL_IMPORT_LOCK_POLL_MS),
        );
      }
      try {
        return await work();
      } finally {
        await runner
          .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
          .catch((error: unknown) =>
            this.logger.warn(
              `receiveExternalOrders: qulf bo'shatilmadi (${key}): ${String(
                (error as Error)?.message ?? error,
              )}`,
            ),
          );
      }
    } finally {
      await runner.release();
    }
  }

  /**
   * Sayt skanida dublikat tekshiruvi (faqat o'qiydi) — qoidalar va ega
   * qarorlari `external-duplicate-check.ts` da.
   */
  async checkExternalDuplicates(dto: {
    integration_id?: string;
    items?: unknown;
  }) {
    const integration = await this.lookup.getIntegrationById(
      String(dto?.integration_id ?? ''),
    );
    const marketId = integration?.market_id
      ? String(integration.market_id)
      : '';
    if (!integration || !marketId) {
      this.badRequest('integration.market_id is required');
    }
    const items = normalizeDuplicateCheckItems(dto?.items);
    if (!items.length) {
      this.badRequest('items majburiy');
    }
    if (items.length > DUPLICATE_CHECK_MAX_ITEMS) {
      this.badRequest(
        `bir so'rovda ${DUPLICATE_CHECK_MAX_ITEMS} tadan ko'p tekshirib bo'lmaydi`,
      );
    }
    const ctx = { operator: `external_${integration.slug}`, marketId };

    const unique = (values: Array<string | null | undefined>) =>
      Array.from(new Set(values.filter((v): v is string => Boolean(v))));
    const qrs = unique(items.map((item) => item.qr_code));
    const externalIds = unique(items.map((item) => item.external_id));
    const select = {
      id: true,
      status: true,
      market_id: true,
      operator: true,
      external_id: true,
      qr_code_token: true,
      createdAt: true,
    } as const;
    const [byQr, byExternalId] = await Promise.all([
      qrs.length
        ? this.orderRepo.find({
            where: { qr_code_token: In(qrs), isDeleted: false },
            select,
          })
        : Promise.resolve([] as Order[]),
      externalIds.length
        ? this.orderRepo.find({
            where: {
              external_id: In(externalIds),
              operator: ctx.operator,
              isDeleted: false,
            },
            select,
          })
        : Promise.resolve([] as Order[]),
    ]);

    const classified = items.map((item) => {
      const rows = new Map<string, Order>();
      for (const row of byQr) {
        if (item.qr_code && row.qr_code_token === item.qr_code) {
          rows.set(String(row.id), row);
        }
      }
      for (const row of byExternalId) {
        if (item.external_id && row.external_id === item.external_id) {
          rows.set(String(row.id), row);
        }
      }
      return { item, ...classifyDuplicate([...rows.values()], ctx) };
    });

    const received = await this.findFirstReceipts(
      classified
        .filter((entry) => entry.verdict === 'received' && entry.row)
        .map((entry) => String(entry.row!.id)),
    );

    const results: ExternalDuplicateCheckResult[] = [];
    for (const { item, verdict, row } of classified) {
      results.push({
        key: item.key,
        verdict,
        match: row
          ? toDuplicateMatch(row, ctx, received.get(String(row.id)) ?? null)
          : null,
        phone_matches:
          verdict === 'ok'
            ? await this.findExternalPhoneMatches(item, marketId)
            : [],
      });
    }
    return successRes({ items: results }, 200, 'External duplicate check');
  }

  /** Buyurtmalarning birinchi «qabul qilindi» yozuvi va kim qabul qilgani. */
  private async findFirstReceipts(
    orderIds: string[],
  ): Promise<Map<string, { at: Date | null; by: string | null }>> {
    const out = new Map<string, { at: Date | null; by: string | null }>();
    if (!orderIds.length) return out;
    const rows = await this.orderTrackingRepo.find({
      where: { order_id: In(orderIds), to_status: Order_status.RECEIVED },
      select: { order_id: true, created_at: true, changed_by: true },
      order: { created_at: 'ASC' },
    });
    for (const row of rows) {
      const id = String(row.order_id);
      if (!out.has(id)) {
        out.set(id, { at: row.created_at ?? null, by: row.changed_by ?? null });
      }
    }
    const userIds = Array.from(
      new Set(
        [...out.values()]
          .map((entry) => String(entry.by ?? '').trim())
          .filter(Boolean),
      ),
    );
    const names = new Map<string, string>();
    if (userIds.length) {
      try {
        const response = await rmqSend<{
          data?: Array<{ id?: unknown; name?: unknown }>;
        }>(
          this.identityClient,
          { cmd: 'identity.user.find_by_ids' },
          { ids: userIds },
          { timeoutMs: 3000, retries: 0 },
        );
        for (const user of Array.isArray(response?.data) ? response.data : []) {
          const name = typeof user?.name === 'string' ? user.name.trim() : '';
          if (
            name &&
            (typeof user.id === 'string' || typeof user.id === 'number')
          ) {
            names.set(String(user.id), name);
          }
        }
      } catch {
        // Ism bo'lmasa ham tekshiruv javob beradi.
      }
    }
    for (const [id, entry] of out) {
      out.set(id, {
        at: entry.at,
        by: entry.by ? (names.get(String(entry.by)) ?? null) : null,
      });
    }
    return out;
  }

  /**
   * Q2 — shu marketda shu telefonli faol buyurtmalar (oxirgi 7 kun, eng
   * yangi 5 tasi). identity javob bermasa — bo'sh (skan to'xtamaydi).
   */
  private async findExternalPhoneMatches(
    item: ExternalDuplicateCheckItem,
    marketId: string,
  ): Promise<PhoneMatch[]> {
    const phone = normalizeUzPhone(item.phone);
    if (!phone) return [];
    let customerIds: string[] = [];
    try {
      const response = await rmqSend<{ data?: Array<{ id?: unknown }> }>(
        this.identityClient,
        { cmd: 'identity.customer.search' },
        { search: phone, limit: 50 },
        { timeoutMs: 5000, retries: 0 },
      );
      customerIds = Array.from(
        new Set(
          (Array.isArray(response?.data) ? response.data : [])
            .map((customer) => customer?.id)
            .filter(
              (id): id is string | number =>
                typeof id === 'string' || typeof id === 'number',
            )
            .map(String),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `checkExternalDuplicates: mijoz qidiruvi ishlamadi: ${String(
          (error as Error)?.message ?? error,
        )}`,
      );
      return [];
    }
    if (!customerIds.length) return [];
    const since = new Date(
      Date.now() - PHONE_MATCH_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );
    const rows = await this.orderRepo.find({
      where: {
        customer_id: In(customerIds),
        market_id: marketId,
        status: In([...PHONE_MATCH_STATUSES]),
        isDeleted: false,
        createdAt: MoreThan(since),
      },
      relations: { items: true },
      order: { createdAt: 'DESC' },
      take: PHONE_MATCH_LIMIT,
    });
    return rows.map((row) => toPhoneMatch(row, item.product_names));
  }

  private async receiveExternalOrdersUnlocked(dto: {
    integration_id: string;
    orders: any[];
    options?: { strict?: boolean; normalized?: boolean };
  }) {
    const strict = Boolean(dto?.options?.strict);
    const integration = await this.lookup.getIntegrationById(
      String(dto.integration_id),
    );
    if (integration?.is_active === false) {
      this.badRequest('Integration is inactive');
    }

    /**
     * `normalized` — CRM ulagichi (amoCRM / Bitrix24, 2026-12-06) bitimni
     * O'ZI xaritalab, sukut kalitlarida (`full_name`, `phone`, `district`
     * — Elchi tuman id'si, `total_price`, `items[{name, quantity}]`)
     * yuboradi. Ulanishning `field_mapping` i (eski umumiy CRM / sayt
     * yo'li uchun) bu yerda qo'llanmaydi — aks holda kalitlar ikki marta
     * almashtirilib, maydonlar bo'sh o'qilardi.
     */
    const fieldMapping = (
      dto?.options?.normalized ? {} : (integration?.field_mapping ?? {})
    ) as Record<string, string>;
    const marketId = integration?.market_id
      ? String(integration.market_id)
      : '';
    if (!marketId) {
      this.badRequest('integration.market_id is required');
    }

    const items = Array.isArray(dto.orders) ? dto.orders : [];
    if (!items.length) {
      this.badRequest('orders is required');
    }

    const created: Array<{
      id: string;
      external_id: string | null;
      status: Order_status;
    }> = [];
    const skipped: Array<{ external_id: string | null; reason: string }> = [];

    for (const ext of items) {
      const externalIdRaw = this.getFieldValue(
        ext,
        fieldMapping.id_field ?? 'id',
      );
      const externalId = externalIdRaw == null ? null : String(externalIdRaw);
      const operator = `external_${integration.slug}`;

      if (externalId) {
        const existing = await this.orderRepo.findOne({
          where: {
            external_id: externalId,
            operator,
            isDeleted: false,
          },
        });
        if (existing) {
          skipped.push({ external_id: externalId, reason: 'already_exists' });
          continue;
        }
      }

      const customerName = String(
        this.getFieldValue(
          ext,
          fieldMapping.customer_name_field ?? 'full_name',
        ) ?? 'External customer',
      );
      const phoneRaw = String(
        this.getFieldValue(ext, fieldMapping.phone_field ?? 'phone') ?? '',
      );
      if (!phoneRaw.trim()) {
        skipped.push({ external_id: externalId, reason: 'phone_missing' });
        continue;
      }
      /**
       * zfPNDCCr: umumiy `normalizeUzPhone` (ilgari bu yerda faqat "998..." va
       * 9 xona keltirilib, "0901234567" kabi qolgani XOM ketardi — bitta odam
       * alohida mijozga bo'linardi). Keltirib bo'lmasa qator TASHLANADI:
       * `identity.customer.create` endi uni 400 bilan rad etadi va xato
       * butun partiyani yarim yo'lda uzib qo'yardi. Mijoz yaratilishidan
       * OLDIN — yetim mijoz qolmaydi.
       */
      const phone = normalizeUzPhone(phoneRaw);
      if (!phone) {
        skipped.push({ external_id: externalId, reason: 'phone_invalid' });
        continue;
      }

      /**
       * Tashqi yozuvdan mahsulot qatorlarini o'qish.
       *
       * `items_field` — massiv qaysi maydonda; `item_name_field` /
       * `item_qty_field` — massiv ichidagi element maydonlari. Uchalasi ham
       * sozlanadi, chunki har sayt boshqacha nomlaydi.
       *
       * Nomi bo'sh element TASHLANADI — yarim to'ldirilgan qator buyurtmani
       * buzardi. Nom va son ustunga SIG'DIRILADI (`external-item-limits.ts`):
       * 1.5 yoki 255 belgidan uzun nom `create()` ni yiqitib, partiyani yarim
       * yo'lda uzardi va mijoz buyurtmasiz qolardi.
       *
       * Ba'zi saytlar (Lidershop, Alion) massiv o'rniga MATN yuboradi —
       * "Diskali soat x 1 = 99 000 so'm" (`readExternalItemsText`; ajralmasa
       * butun matn bitta qator, soni `total_count_field` dan). Massiv ham matn
       * ham bo'lmasa — bo'sh ro'yxat.
       */
      const rawItems = this.getFieldValue(
        ext,
        fieldMapping.items_field ?? 'items',
      );
      const textItems =
        typeof rawItems === 'string'
          ? readExternalItemsText(
              rawItems,
              this.getFieldValue(
                ext,
                fieldMapping.total_count_field ?? 'total_count',
              ),
            ).map((item) => ({ product_id: null, ...item }))
          : [];
      const mappedItems = (Array.isArray(rawItems) ? rawItems : [])
        .map((row: unknown) => {
          const name = String(
            this.getFieldValue(row, fieldMapping.item_name_field ?? 'name') ??
              '',
          ).trim();
          const qtyRaw = Number(
            this.getFieldValue(
              row,
              fieldMapping.item_qty_field ?? 'quantity',
            ) ?? 1,
          );
          return {
            product_id: null,
            product_name: fitProductName(name),
            quantity: fitQuantity(qtyRaw),
          };
        })
        .filter((item) => item.product_name.length > 0);

      const districtExternal = this.getFieldValue(
        ext,
        fieldMapping.district_code_field ?? 'district',
      );
      /**
       * ⚠️ TUMAN ANIQLANMASA BUYURTMA YARATILMAYDI — har qanday rejimda
       * (ega 2026-11-25). Ilgari oddiy rejimda zaxira tuman qo'yilardi va
       * posilka jimgina begona viloyatga ketardi; endi qator `skipped` da,
       * operator tumanni o'zi tanlaydi («Tashqi saytlar» → «Tuzatish»).
       */
      const district =
        await this.lookup.resolveExternalDistrict(districtExternal);
      if (!district) {
        skipped.push({
          external_id: externalId,
          reason: 'district_unresolved',
        });
        continue;
      }
      /**
       * ⚠️ SAYTNING VILOYATI TUMANGA ZID — YARATILMAYDI. 2026-11-24 da sayt
       * 12 xil viloyat (1703, 1706, …) yuborgan, hammasi Bektemir (1726283)
       * deb yozilgan edi: bu solishtirish birinchi buyurtmadayoq to'xtatardi.
       */
      if (
        siteRegionConflicts(
          this.getFieldValue(ext, fieldMapping.region_code_field ?? 'region'),
          district,
        )
      ) {
        skipped.push({ external_id: externalId, reason: 'region_mismatch' });
        continue;
      }
      const districtId = district.id;
      /**
       * ⚠️ VILOYAT FAQAT TUMANDAN (prod 2026-11-24). Saytning `region` i
       * Elchi viloyat id'si EMAS: saytlar SOATO viloyat kodini (masalan 1703
       * — Andijon) yuboradi. Ilgari son bo'lsa xom yozilardi — buyurtma yo'q
       * viloyatga bog'lanib, hudud filtrlari va filial dispatch'idan tushib
       * qolardi; `newPosts` o'zini tiklashi esa pochta FK'sida yiqilardi.
       * BeePost ham sayt viloyatini o'qimaydi.
       *
       * fix3b (LC-13) — `region_id` BO'SH QOLMAYDI: tumanning xizmat
       * viloyati (`assigned_region`, bo'lmasa o'z viloyati). Aniqlanmasa —
       * qator yaratilMAYDI va `skipped` da aniq sabab bilan qaytadi (partiya
       * yarim yo'lda uzilmasin: 400 butun importni to'xtatardi). Mijoz
       * yaratilishidan OLDIN — yetim mijoz qolmasin.
       */
      const regionId = await this.lookup.resolveRegionIdForDistrict(districtId);
      if (!regionId) {
        skipped.push({
          external_id: externalId,
          reason: 'region_unresolved',
        });
        continue;
      }

      /**
       * ⚠️ NARX — `Number()` NI XOM ISHLATISH MUMKIN EMAS (adversarial
       * tekshiruv, kritik).
       *
       * `Number('250 000')` → `NaN`, `Math.max(NaN, 0)` → `NaN`. Postgres
       * `numeric` ustuni `NaN` ni QABUL QILADI, ya'ni xato chiqmaydi:
       * buyurtma yaratiladi va undan keyin market hisobi, kassa yig'indisi,
       * dashboard — hammasi `NaN` bo'lib qoladi. Bu eng yomon turdagi
       * xato: jimgina va butun moliyani zaharlaydi.
       *
       * Endi son bo'lmagan qiymat qatorni TASHLAYDI (har qanday
       * chaqiruvchida — `NaN` narx hech kim uchun to'g'ri emas).
       */
      const priceRaw = this.getFieldValue(
        ext,
        fieldMapping.total_price_field ?? 'total_price',
      );
      const deliveryRaw = this.getFieldValue(
        ext,
        fieldMapping.delivery_price_field ?? 'delivery_price',
      );
      // Minglik bo'shlig'i («150 000») — faqat import narxida (`external-price.ts`).
      const totalPrice = this.safeExternalAmount(ungroupThousands(priceRaw));
      const deliveryPrice = this.safeExternalAmount(
        ungroupThousands(deliveryRaw),
      );
      const finalPrice =
        totalPrice === null || deliveryPrice === null
          ? null
          : Math.max(totalPrice, 0) + Math.max(deliveryPrice, 0);
      if (finalPrice === null || !fitsOrderPrice(finalPrice)) {
        skipped.push({ external_id: externalId, reason: 'price_invalid' });
        continue;
      }
      /**
       * Qat'iy rejimda NARX BERILGAN bo'lishi shart. Kalit mos kelmasa
       * `undefined` → 0 bo'lib ketardi, ya'ni COD 0: kuryer puldan
       * qaytardi va hech kim sababini bilmasdi.
       */
      if (strict && (priceRaw == null || priceRaw === '')) {
        skipped.push({ external_id: externalId, reason: 'price_missing' });
        continue;
      }

      /**
       * SKAN TOKENI — TO'QNASHUV TEKSHIRUVI (adversarial tekshiruv).
       *
       * `qr_code_field` ATAYLAB qoladi: tashqi sayt o'z shtrix-kodini
       * posilkaga bosib chiqaradi va pochta AYNI o'sha kodni skaner qiladi
       * (foydalanuvchi so'ragan oqim). Lekin token skanerlab qabul qilish
       * darvozasining KALITI — dublikat bo'lsa skanerlash BOSHQA
       * buyurtmaga tushib ketardi.
       */
      /**
       * Xaritasiz sayt: `qr_code`, bo'lmasa Beepost hujjatidagi `qrCode`
       * (Adosh formati) — Beepost'ga ulangan sayt o'zgarishsiz ishlasin.
       */
      const qrRaw = fieldMapping.qr_code_field
        ? this.getFieldValue(ext, fieldMapping.qr_code_field)
        : (this.getFieldValue(ext, 'qr_code') ??
          this.getFieldValue(ext, 'qrCode'));
      const providedQr = qrRaw == null ? '' : String(qrRaw).trim();
      if (providedQr) {
        const clash = await this.orderRepo.findOne({
          where: { qr_code_token: providedQr, isDeleted: false },
          select: { id: true },
        });
        if (clash) {
          skipped.push({ external_id: externalId, reason: 'qr_code_conflict' });
          continue;
        }
      }
      const qrCode = providedQr || this.generateCustomToken();

      /**
       * Mijoz — HAMMA TEKSHIRUVDAN KEYIN: narx yoki QR sababli rad etilgan
       * buyurtma mijoz yaratmaydi va mavjudining ism / manzilini almashtirmaydi.
       */
      let customerResponse: { data?: { id?: string } };
      try {
        customerResponse = await rmqSend<{ data?: { id?: string } }>(
          this.identityClient,
          { cmd: 'identity.customer.create' },
          {
            dto: {
              market_id: marketId,
              name: fitCustomerName(customerName),
              phone_number: phone,
              district_id: districtId,
              extra_number: fitExtraNumber(
                this.getFieldValue(
                  ext,
                  fieldMapping.extra_phone_field ?? 'additional_phone',
                ),
              ),
              address: fitCustomerAddress(
                this.getFieldValue(
                  ext,
                  fieldMapping.address_field ?? 'address',
                ),
              ),
            },
          },
        );
      } catch (error) {
        /**
         * Identity SHU QATORNI rad etdi (409 — telefon xodim / marketniki,
         * 400): faqat qator tashlanadi. Identity nosozligi (timeout, 5xx)
         * yuqoriga: hammasini «yaratilmadi» deb 201 qaytarib bo'lmaydi.
         */
        const status = rpcErrorStatusOf(error);
        if (status !== 400 && status !== 409) throw error;
        this.logger.warn(
          `receiveExternalOrders: mijoz yaratilmadi (${operator}, ` +
            `external_id=${externalId ?? '-'}): identity ${status}`,
        );
        skipped.push({
          external_id: externalId,
          reason: 'customer_create_failed',
        });
        continue;
      }

      const customerId = customerResponse?.data?.id
        ? String(customerResponse.data.id)
        : '';
      if (!customerId) {
        skipped.push({
          external_id: externalId,
          reason: 'customer_create_failed',
        });
        continue;
      }

      const createdOrder = await this.create({
        market_id: marketId,
        customer_id: customerId,
        where_deliver: Where_deliver.CENTER,
        total_price: finalPrice,
        to_be_paid: 0,
        paid_amount: 0,
        /**
         * ⚠️ ILGARI `RECEIVED` EDI va bu buyurtmani ORALIQDA qoldirardi
         * (audit EI-05): "Kiruvchi posilkalar" ekrani `NEW` so'raydi, ya'ni
         * import qilingan buyurtma skanerlash ro'yxatida KO'RINMASDI; pochta
         * ham tayinlanmasdi (bu metod post yozmaydi). Natijada buyurtma
         * bazada bor, operator uchun esa mavjud emas.
         *
         * Endi `NEW`: posilka jismonan kelganda skanerlanadi va aynan
         * o'shanda pochtaga ajratiladi (`receiveNewOrders` → post assign).
         */
        status: Order_status.NEW,
        comment:
          this.getFieldValue(ext, fieldMapping.comment_field ?? 'comment') ??
          null,
        operator,
        district_id: districtId,
        // Tumandan aniqlangan viloyat (yuqoridagi izoh); sayt qiymati xom
        // yozilmaydi — matn 22P02 berardi (EI-06), SOATO kodi esa yo'q
        // viloyatga bog'lardi.
        region_id: regionId,
        address:
          this.getFieldValue(ext, fieldMapping.address_field ?? 'address') ??
          null,
        qr_code_token: qrCode == null ? null : String(qrCode),
        external_id: externalId,
        source: Order_source.EXTERNAL,
        /**
         * MAHSULOT QATORLARI (audit EI-12).
         *
         * Ilgari import qilingan buyurtmada item UMUMAN yo'q edi: operator
         * narxi bor, lekin ichida NIMA borligi ko'rinmaydigan posilkani
         * ko'rardi. Qisman sotishda esa qatorsiz buyurtma bilan ishlab
         * bo'lmaydi.
         *
         * ⚠️ KATALOGGA BOG'LANMAYDI (`product_id: null`). Kichik saytlar
         * uchun ataylab shunday: ularning mahsulot id'lari bizning
         * katalogimizga mos kelmaydi va har nomni katalogda yaratish
         * katalogni axlatga to'ldirardi. Nom va soni yetarli.
         */
        items: fitTotalQuantity([...mappedItems, ...textItems]),
      });

      created.push({
        id: createdOrder.id,
        external_id: createdOrder.external_id ?? null,
        status: createdOrder.status,
      });
    }

    return {
      statusCode: 201,
      message: `${created.length} ta external order qabul qilindi`,
      data: {
        integration: {
          id: integration.id,
          slug: integration.slug,
          name: integration.name,
        },
        created,
        skipped,
      },
    };
  }

  async sellOrder(
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    id: string,
    dto: {
      comment?: string;
      extraCost?: number;
      paidAmount?: number;
      proofFileKeys?: string[];
      proofFileKeysVerified?: boolean;
      extraCostApproved?: boolean;
      /** (lQjt6sKP) Almashtirish: kuryer eski mahsulotni mijozdan oldi. */
      oldItemCollected?: boolean | string;
    },
    requestId?: string,
    /**
     * (hwTkXsGi) Ichki: market tasdig'ini qayta ijro (claim).
     * `courierNotice: 'batch'` — «Tezkor amal» (`POST /orders/bulk/sell`):
     * menejer kuryer nomidan sotganda kuryerga xabar shu yerda YOZILMAYDI,
     * gateway yakunda kuryer bo'yicha bitta jamlangan xabar so'raydi
     * (`order.sold_for_courier.notify`).
     */
    options?: SellExecutionOptions,
  ) {
    /**
     * T0UGh8bL — `paidAmount` = SOTUVCHI MARKETGA TO'G'RIDAN-TO'G'RI BERGAN
     * NAQD (ZsPLevZZ (a) yo'li).
     *
     * Ilgari (ZsPLevZZ (b)) >0 qiymat 400 edi, chunki u faqat `paid_amount`
     * ustuni va holatni yozardi: market kassasiga TO'LIQ daromad tushardi,
     * `order_settlement` esa X siz qolardi — HQ keyin to'lasa kitobda ikki
     * marta to'langan bo'lib chiqardi.
     *
     * Endi X shu tranzaksiyada TO'LIQ yoziladi. Sotuv paytida naqd faqat
     * sotuvchida (kuryer yoki menejer sotuvida filial) — HQ ishtirok etmaydi,
     * shuning uchun bu "HQ to'lovi" EMAS, sotuvchining marketga bergani
     * (finance CLICK_TO_MARKET naqshi):
     *   • market kassasi   −X (MARKET_PAYMENT) — HQ marketga X kam qarz;
     *   • sotuvchi kassasi −X — u zanjir bo'ylab X kam naqd topshiradi;
     *   • settlement: market_amount, courier_amount, branch_amount −X —
     *     HQ to'lovi (FIFO) X ni ikkinchi marta to'lamaydi.
     * Kompaniya foydasi (market tarifi − ulushlar) o'zgarmaydi.
     */
    const marketPaidAtSale = this.resolveSaleMarketPaidInput(dto?.paidAmount);
    const order = await this.findById(id);
    if (order.status !== Order_status.WAITING) {
      this.badRequest(
        'Buyurtma topilmadi yoki kutilmoqda (waiting) holatida emas',
      );
    }
    this.assertOrderPostForSaleOrCancel(order, requester);
    if (marketPaidAtSale > 0 && String(order.external_id ?? '').trim()) {
      // Hamkor (BeePost) o'z daftarini faqat `settlement.payment` webhooki
      // bilan yuritadi — u faqat /finance/cashbox/payment/market da chiqadi.
      // Sotuvdagi to'lov hamkorga yetib bormas va ikki daftar ajralardi.
      this.badRequest(
        "paidAmount: hamkor (tashqi) buyurtmasida sotuvda marketga to'lov qabul qilinmaydi — /finance/cashbox/payment/market orqali to'lang",
      );
    }
    // (lQjt6sKP) Almashtirish buyurtmasi: kuryer eski mahsulotni olganini
    // tasdiqlamaguncha sotuv to'siladi — tasdiq so'rovi va pul yozuvlaridan
    // OLDIN (hech bir kassa oyog'i yozilmaydi).
    const isReplacementSale = assertReplacementSaleAllowed(
      order,
      dto?.oldItemCollected,
    );

    /**
     * ONLAYN TO'LANGAN BUYURTMA — NAQD YIG'ILMAYDI, LEKIN SOTUV O'TADI.
     *
     * Ilgari bu yerda darvoza turardi va bunday buyurtmani sotib
     * BO'LMASDI: kuryer yetkazib berardi, "Sotildi" bosganda xato olardi,
     * buyurtma `WAITING` da qotardi. Darvoza ataylab qo'yilgan edi — pul
     * modeli kelishilmaguncha noto'g'ri hisoblashdan ko'ra to'xtash
     * xavfsizroq edi.
     *
     * Model kelishildi (foydalanuvchi qarori 2026-09-14): ONLAYN PULNI
     * MARKET OLADI, pochta unga aralashmaydi. Demak bizning kitobimizda
     * bunday buyurtma 0 so'mlik buyurtma bilan AYNI:
     *
     *   market bizga yetkazish haqini qarzdor  (`marketExpense`)
     *   kuryerga ulushini HQ to'laydi          (`courierExpense`)
     *   kompaniya tarif − ulush foyda ko'radi
     *
     * Shuning uchun darvoza OLIB TASHLANDI va uning o'rniga naqd oyoqlari
     * `collectible` ga o'tkazildi (pastda).
     */

    // (hwTkXsGi) Pochta o'qilmasa — kuryer tekshiruvi 503 beradi, 400 emas.
    const { post, postLookupFailed } = await this.readOrderPost(order.post_id);
    const requesterActorCourierId = this.resolveActorCourierId(
      requester,
      order,
      post,
      postLookupFailed,
    );
    const isManagerRequester =
      this.hasRole(requester, Roles.MANAGER) &&
      !this.hasRole(requester, Roles.COURIER);
    /**
     * LC-04 (2026-11-21, «Tezkor amal» BeePost modeli): KURYER QO'LIDAGI
     * buyurtmani menejer KURYER NOMIDAN sotadi — pul yo'li kuryer sotuvi bilan
     * AYNI (kuryer kassasi, ulushi va qarzi; settlement PENDING), menejer
     * faqat amalni qayd etgan (`created_by`, audit). Shunda daftar kuryerda
     * turgan naqdni to'g'ri ko'rsatadi — LC-04 aynan menejer pul modelini
     * (naqd filial kassasiga) kuryer qo'lidagi buyurtmaga qo'llashni to'sgan.
     * Kuryer aniqlanmasa — LC-04 xatosi avvalgidek.
     */
    const onBehalfCourierId = isManagerRequester
      ? this.resolveManagerOnBehalfCourierId(order, post)
      : '';
    /** Menejer pul modeli (naqd filial kassasiga) — faqat filialda turgan buyurtma. */
    const isManagerSale = isManagerRequester && !onBehalfCourierId;
    const actorCourierId = onBehalfCourierId || requesterActorCourierId;
    this.assertManagerSaleNotCourierHeld(isManagerSale, order);
    if (
      onBehalfCourierId &&
      (this.wholeExtraCost(dto?.extraCost) > 0 || marketPaidAtSale > 0)
    ) {
      this.badRequest(
        "Kuryer qo'lidagi buyurtmani menejer faqat qo'shimcha xarajat va " +
          "marketga to'lovsiz sota oladi — bunday sotuvni kuryerning o'zi qiladi",
      );
    }

    const [market, financialActor, onBehalfManager] = await Promise.all([
      this.lookup
        .getMarketsByIds([String(order.market_id)])
        .then((rows) => rows[0]),
      isManagerSale
        ? this.lookup.getUserById(String(requester.id))
        : // hEjjuJaT: super-kuryer — buyurtma viloyati tarifi (courier_regions
          // ?? yassi); natija `courier_tariff` ga snapshot bo'ladi.
          this.lookup
            .getCouriersByIds([actorCourierId], { region_id: order.region_id })
            .then((rows) => rows[0]),
      onBehalfCourierId
        ? this.lookup.getUserById(String(requester.id))
        : Promise.resolve(null),
    ]);
    if (!market) {
      this.notFound('Market topilmadi');
    }
    if (!financialActor) {
      this.notFound(isManagerSale ? 'Menejer topilmadi' : 'Kuryer topilmadi');
    }
    if (onBehalfCourierId && !onBehalfManager) {
      this.notFound('Menejer topilmadi');
    }
    // Ruxsat — doim MENEJERNING o'zi (kuryer nomidan sotsa ham).
    this.assertManagerCanSellCancel(
      isManagerRequester,
      onBehalfCourierId ? onBehalfManager : financialActor,
    );

    const [marketCashbox, courierCashbox] = await Promise.all([
      this.lookup.getCashboxByUser(
        String(order.market_id),
        Cashbox_type.FOR_MARKET,
      ),
      isManagerSale
        ? Promise.resolve(null)
        : this.lookup
            .getCashboxByUser(actorCourierId, Cashbox_type.FOR_COURIER)
            .catch(() => null),
    ]);
    if (!marketCashbox) {
      this.notFound('Market kassasi topilmadi');
    }
    if (!courierCashbox && !isManagerSale) {
      this.notFound('Kuryer kassasi topilmadi');
    }

    // Branch settlement: a non-HQ branch is a separate cash owner. Mirror the
    // courier-side COD entry onto the branch's cashbox (courier → branch → HQ)
    // so HQ can see what the branch owes and settle it later
    // (paymentFromBranchToMain). Ensure the cashbox exists before posting.
    const settlementBranchId =
      await this.lookup.resolveSettlementBranchId(order);
    if (settlementBranchId) {
      await this.lookup.ensureBranchCashbox(settlementBranchId);
    }
    const branchCashbox = settlementBranchId
      ? await this.lookup
          .getCashboxByUser(settlementBranchId, Cashbox_type.BRANCH)
          .catch(() => null)
      : null;
    /**
     * ⚠️ MENEJER SOTUVIDA FILIAL KASSASI SHART (audit M15).
     *
     * Menejer sotuvida naqd filial kassasiga kirim bo'lib yoziladi
     * (`resolveManagerSaleBranchCash`), qo'shimcha xarajat ham shu kassadan
     * yechiladi. Kassa topilmasa (finance RPC vaqt tugashi — `getCashboxByUser`
     * xatoni yutadi) ilgari sotuv BARIBIR o'tardi: filial kassasiga hech narsa
     * yozilmas, daftar esa filialdan to'liq `branch_amount` ni talab qilardi —
     * qo'lda "to'ldirish" bilangina tuzaladigan soxta qarz. Kuryer va market
     * kassasi bilan bir xil: kassa yo'q — sotuv yo'q.
     */
    if (isManagerSale && settlementBranchId && !branchCashbox) {
      this.notFound(
        "Filial kassasi topilmadi — sotuv to'xtatildi, qaytadan urinib ko'ring",
      );
    }
    // branchShare = what a PARTNER branch keeps per order (0 for OWNED / HQ).
    const branchShare = settlementBranchId
      ? await this.lookup.resolveBranchShare(settlementBranchId)
      : 0;

    const marketBalanceBefore = Number(marketCashbox.balance ?? 0);

    // Tariflar `resolveOrderTariff` orqali — buyurtmadagi override birinchi
    // o'rinda. Ilgari AYNAN bu yo'l override'ni inkor qilib faqat live profildan
    // olardi (partlySell va rollback esa snapshotni ustun qo'yardi), ya'ni kassa
    // oyog'i bir tarif bilan, `sell_profit` va rollback boshqa tarif bilan
    // hisoblanardi.
    // KmWO9gTA: kuryer tarifi AVVALGIDEK kuryer profilidan (dvigatelga
    // tegmaydi); u market tarifidan OLDIN — DARVOZA 1 floor'i ulushga tayanadi.
    const courierTariff = resolveOrderTariff({
      snapshot: order.courier_tariff,
      isCenter: order.where_deliver === Where_deliver.CENTER,
      centerTariff: financialActor?.tariff_center,
      homeTariff: financialActor?.tariff_home,
    });
    // courierShare = what the courier keeps (0 for salary-only couriers).
    const courierShare = this.resolveSaleActorShare(
      isManagerSale,
      financialActor,
      courierTariff,
    );
    // KmWO9gTA: market tarifi — snapshot, aks holda (dvigatel yoqilgan
    // bo'lsa) standart narx + vazn/hajm qo'shimchasi va floor.
    const marketPricing = await this.resolveSaleMarketPricing({
      order,
      market,
      sharesFloor: courierShare + branchShare,
    });
    const marketTariff = marketPricing.resolution.tariff;
    // Tarif qoplamasa sotuv shu yerda to'xtaydi — tranzaksiyadan OLDIN, ya'ni
    // hech bir kassa oyog'i yozilmaydi. Dvigatel narxi floor bilan
    // ko'tarilgan — bu yerdan doim o'tadi (KmWO9gTA DARVOZA 1).
    this.assertTariffCoversShares({
      marketTariff,
      courierShare,
      branchShare,
      engineUnavailable: marketPricing.engineUnavailable,
      coveredLoss: await this.resolveCoveredLoss({
        order,
        marketTariff,
        courierShare,
        branchShare,
      }),
    });
    const actorExpenseUserId = isManagerSale
      ? String(requester.branch_id ?? '')
      : actorCourierId;
    const actorExpenseCashboxType = isManagerSale
      ? Cashbox_type.BRANCH
      : Cashbox_type.FOR_COURIER;
    const actorExpenseCashbox = isManagerSale ? branchCashbox : courierCashbox;

    const totalPrice = Number(order.total_price ?? 0);
    const extraCost = this.wholeExtraCost(dto?.extraCost);
    if (extraCost > 0) {
      // w2bDrE3i: market darvozasi — shaxsiy ruxsatdan OLDIN.
      this.assertMarketExtraCostEnabled(market);
      await this.assertCanAddExtraCost({
        actor: financialActor,
        requester,
        order,
      });
      // Ruxsatdan KEYIN summa chegarasi: "kim yozadi" va "qancha yozadi" —
      // ikki xil savol, ikkinchisi ilgari umuman tekshirilmasdi.
      this.assertExtraCostWithinLimit({
        extraCost,
        mode: 'sell',
        whereDeliver: order.where_deliver,
        ...this.extraCostLimitTariffs(financialActor, market),
        // KmWO9gTA DARVOZA 2: narx dvigateldan bo'lsa chegara tarif
        // jadvali / sozlamadan (kuryer tariflari farqiga tayanmaydi).
        engineLimit: this.saleExtraCostEngineLimit(marketPricing),
        engineUnavailable: marketPricing.engineUnavailable,
        managerRequestApproved:
          Boolean(options?.extraCostApproval) &&
          this.hasRole(requester, Roles.MANAGER) &&
          !this.hasRole(requester, Roles.COURIER),
      });
    }
    // T0UGh8bL: X chegarasi — tasdiq so'rovi (extra-cost approval) va
    // tranzaksiyadan OLDIN, aks holda noto'g'ri X bilan tasdiq ochilardi.
    if (marketPaidAtSale > 0) {
      this.assertSaleMarketPaidAmount({
        marketPaidAtSale,
        hasActorCashbox: Boolean(actorExpenseCashbox),
        collectible: this.resolveCollectibleAmount(order),
        marketTariff,
        extraCost,
        orderPaidAmount: Number(order.paid_amount ?? 0),
        marketBalanceBefore,
      });
    }
    // Reject up front (before the transaction) if this market's proof policy is
    // triggered by this sell and the courier didn't attach valid file proof.
    const proofFiles = await this.enforceOperationProof({
      market,
      action: 'sell',
      extraCost,
      totalPrice,
      proofFileKeys: dto?.proofFileKeys,
      proofFileKeysVerified: dto?.proofFileKeysVerified,
    });
    /**
     * (SPEC v2) Kechiktirilgan rejim: sotuv HOZIR E = 0 bilan bajariladi
     * (kassa oyoqlari, settlement, daftar, `extra_cost`, izoh, to'lov
     * holati), E esa alohida `pending` so'rov — tasdiqlansa alohida
     * tranzaksiya bo'lib yoziladi. ISTISNO: X chegarasi (yuqorida) so'ralgan
     * E bilan tekshirilgan — X ≤ C − T − E (aks holda tasdiqdan keyin
     * marketga ortiqcha to'langan bo'lardi).
     */
    const deferExtraCost = this.shouldDeferExtraCost({
      extraCost,
      market,
      order,
      requester,
      options,
    });
    const appliedExtraCost = deferExtraCost ? 0 : extraCost;
    // Kim qoplaydi: Pochta bo'lsa market oyoqlari va hisobida xarajat 0.
    const paidByPost = this.isExtraCostPaidByPost(market, options);
    const marketExtraCost = paidByPost ? 0 : appliedExtraCost;
    const postExtraCost = paidByPost ? appliedExtraCost : 0;
    const pendingApproval = deferExtraCost
      ? null
      : await this.requestExtraCostApprovalIfNeeded({
          order,
          requester,
          action: 'sell',
          extraCost,
          proofFiles,
          dto: dto ?? {},
          market,
          options,
        });
    if (pendingApproval) {
      return pendingApproval;
    }
    const finalComment = this.generateSaleComment(
      order.comment,
      dto?.comment,
      appliedExtraCost,
      [],
      paidByPost,
    );

    // Qo'shimcha xarajat AYNAN qaysi kassadan yechiladi — daftar oyoqlari ham
    // shuncha kamayadi (pastda `recordSaleSettlement` ga uzatiladi).
    const extraCostLegs = this.resolveExtraCostSettlementLegs({
      extraCost: appliedExtraCost,
      chargedCashboxType: actorExpenseCashbox ? actorExpenseCashboxType : null,
    });

    // Decoupled COD legs — each independent of the others' thresholds:
    //   market : HQ owes market (total − marketTariff); reversed if total < marketTariff
    //   courier: courier owes branch (total − courierShare); HQ tops up if total < courierShare
    //   branch payable: branch owes HQ (total − courierShare − branchShare)
    //   branch cashbox: branch receives its tariff-adjusted payable share
    /**
     * ⚠️ NAQD OYOQLARI `totalPrice` DAN EMAS, YIG'ILGAN NAQDDAN hisoblanadi.
     *
     * Mijoz onlayn to'lagan bo'lsa pul MARKETGA tushadi va kuryer qo'liga
     * hech narsa olmaydi. `totalPrice` bilan hisoblansa kuryer yig'MAGAN
     * pulni topshirgandek, biz esa olMAGAN pulni marketga qarzdek yozardik.
     *
     * Qolgan formulalar o'zgarmadi: ular `collectible < tarif` holatini
     * allaqachon to'g'ri ishlaydi (0 so'mlik buyurtma yo'li) — market
     * bizga qarzdor bo'ladi, kuryer ulushini esa HQ to'laydi.
     */
    const collectible = this.resolveCollectibleAmount(order);
    const marketIncome = Math.max(collectible - marketTariff, 0);
    const marketExpense = Math.max(marketTariff - collectible, 0);
    const courierIncome = Math.max(collectible - courierShare, 0);
    const managerBranchCash = this.resolveManagerSaleBranchCash({
      isManagerRequester: isManagerSale,
      settlementBranchId,
      hasBranchCashbox: Boolean(branchCashbox),
      collectible,
      managerShare: courierShare,
    });
    const courierExpense = Math.max(courierShare - collectible, 0);
    const branchNet = collectible - courierShare - branchShare;
    const saleComment =
      collectible === 0
        ? totalPrice > 0
          ? `${totalPrice} so'mlik buyurtma — mijoz oldindan to'lagan, naqd yig'ilmadi`
          : "0 so'mlik mahsulot sotuvi"
        : collectible < marketTariff
          ? `${collectible} so'mlik mahsulot sotuvi`
          : finalComment;

    const toBePaid = marketIncome;
    const netToBePaid = Math.max(Number(toBePaid) || 0, 0);
    // Buyurtmadagi qiymat (qisman sotuv bilan bir xil) + T0UGh8bL: sotuvchi
    // marketga bergan X (chegarasi yuqorida tekshirilgan).
    const currentPaid = Math.min(
      Math.max(Number(order.paid_amount ?? 0), 0),
      netToBePaid,
    );
    const debtBeforeSale =
      marketBalanceBefore < 0 ? Math.abs(marketBalanceBefore) : 0;
    // X = 0 bo'lsa formula ilgarigidek baytma-bayt (ZsPLevZZ TC 2).
    const { paidAfter, status: nextStatus } = computeSalePaymentState({
      netToBePaid,
      currentPaid,
      marketPaidAtSale,
      debtBeforeSale,
      // (SPEC v2) Kechiktirilganda E = 0 — rad etilsa PAID holatda qolib
      // ketmasin (crit-money k).
      extraCost: marketExtraCost,
    });
    // X qaysi kassadan chiqqan bo'lsa, settlement'da o'sha bo'g'in va
    // yuqoridagilar shuncha kam ko'taradi — qo'shimcha xarajat bilan AYNI
    // qoida (`resolveExtraCostSettlementLegs`).
    const marketPaidLegs = this.resolveExtraCostSettlementLegs({
      extraCost: marketPaidAtSale,
      chargedCashboxType: actorExpenseCashbox ? actorExpenseCashboxType : null,
    });

    // Stable per-request dedup token: an RMQ redelivery / retry of THIS sell
    // reuses the same epoch so finance dedupes it; a re-sell after rollback
    // arrives with a new request_id → new epoch → re-applies. See
    // resolveDedupEpoch + CashboxHistory.dedup_epoch.
    const dedupEpoch = this.resolveDedupEpoch(requestId);
    // sold_at is a real wall-clock timestamp (read as a number by analytics) —
    // kept separate from the dedup token above.
    const soldAt = String(Date.now());
    let deferredApproval: OrderExtraCostApproval | null = null;
    const saleItems = extraCostItemsFromOrderItems(order.items);

    // Atomic block: outbox enqueues for cashbox updates + order status save must
    // commit together. Otherwise a crash between them produces missing finance
    // events or an order in WAITING when the cashboxes were already credited.
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      await this.lockWaitingOrder(tx, id);
      // (hwTkXsGi) Ochiq so'rovlar yopiladi yoki tasdiq shu tranzaksiyada
      // yoziladi — pul yozuvlaridan OLDIN. (GykuOz8f) Tasdiqsiz xarajat —
      // `immediate` qatori ham shu yerda.
      await this.applyExtraCostApprovalsOnExecution(
        tx,
        id,
        requester,
        options,
        marketExtraCost > 0
          ? {
              action: 'sell',
              amount: marketExtraCost,
              marketId: order.market_id,
              proofFiles,
              payload: { ...(dto ?? {}), extraCost, proofFileKeys: proofFiles },
              items: saleItems,
            }
          : undefined,
      );
      if (deferExtraCost) {
        // (SPEC v2 §2) E — alohida `pending` so'rov; tasdiqda qayta
        // hisoblanmasin: bugun E qayerga yozilgan bo'lsa, aynan o'sha.
        const chargedCashboxType = actorExpenseCashbox
          ? actorExpenseCashboxType
          : null;
        const deferredLegs = this.resolveExtraCostSettlementLegs({
          extraCost,
          chargedCashboxType,
        });
        deferredApproval = await this.recordDeferredExtraCost(tx, {
          order,
          requester,
          action: 'sell',
          amount: extraCost,
          proofFiles,
          dto: dto ?? {},
          items: saleItems,
          snapshot: {
            charged_cashbox_type: chargedCashboxType,
            charged_user_id: chargedCashboxType ? actorExpenseUserId : null,
            courier_id: courierCashbox ? actorCourierId : null,
            branch_id: settlementBranchId ?? null,
            market_id: order.market_id ? String(order.market_id) : null,
            legs: {
              courier: deferredLegs.courier,
              branch: deferredLegs.branch,
              market: extraCost,
            },
            chain_start_status: this.resolveSettlementStartStatus({
              hasCourier: Boolean(courierCashbox),
              branchId: settlementBranchId ?? null,
            }),
            ledger_kind: 'sell_extra_cost',
            operation_at: new Date(Number(soldAt)).toISOString(),
            order_number: orderNumberOf(order.id) || null,
          },
        });
      }
      const pay = (
        data: Parameters<typeof this.updateCashboxBalance>[0],
      ): Promise<void> =>
        this.updateCashboxBalance({ ...data, dedup_epoch: dedupEpoch }, tx);

      // ---- Market leg (HQ ↔ market) ----
      if (marketIncome > 0) {
        await pay({
          user_id: String(order.market_id),
          cashbox_type: Cashbox_type.FOR_MARKET,
          amount: marketIncome,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      } else if (marketExpense > 0) {
        await pay({
          user_id: String(order.market_id),
          cashbox_type: Cashbox_type.FOR_MARKET,
          amount: marketExpense,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      }

      // ---- Courier leg (courier ↔ branch) ----
      if (courierCashbox) {
        if (courierIncome > 0) {
          await pay({
            user_id: actorCourierId,
            cashbox_type: Cashbox_type.FOR_COURIER,
            amount: courierIncome,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.SELL,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: saleComment,
          });
        } else if (courierExpense > 0) {
          await pay({
            user_id: actorCourierId,
            cashbox_type: Cashbox_type.FOR_COURIER,
            amount: courierExpense,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.SELL,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: saleComment,
          });
        }
      }

      /**
       * ---- Filial oyog'i SOTUVDA YOZILMAYDI (audit M3) ----
       *
       * Ilgari bu yerda filial kassasiga `total − courierShare − branchShare`
       * INCOME qilib yozilardi. Ayni summa kuryer kassasiga ham yozilardi, va
       * keyin manager kuryerdan naqdni qabul qilganda filialga YANA yozilardi
       * (`finance.cashbox.payment_courier`, qabul qiluvchi = BRANCH) — hech
       * qanday kompensatsiya oyog'isiz. Natijada bitta pul filial kassasida
       * ikki marta turardi: yo filial qarzi cheksiz shishardi, yo
       * "filial → MAIN" o'tkazmasi MAIN'ga mavjud bo'lmagan pulni yozardi.
       *
       * Endi ma'no bitta: BRANCH kassa qoldig'i = FILIAL JISMONAN USHLAB
       * TURGAN NAQD. U faqat kuryerdan pul qabul qilinganda ko'payadi va
       * HQ'ga topshirilganda kamayadi — ya'ni managerning sanab topshiradigan
       * pulini bildiradi. "Filial HQ'ga qancha qarz" degan savolga esa
       * `order_settlement.branch_amount` javob beradi (buyurtma boshiga bir
       * marta, qaysi bo'g'inda turganidan qat'i nazar).
       *
       * ISTISNO — menejer sotuvi: kuryer yo'q, naqd filialning o'zida
       * (`resolveManagerSaleBranchCash`). Qo'shimcha xarajatdan OLDIN
       * yoziladi. FpzBN1uK: yig'ilgan pul menejer ulushidan kam bo'lsa —
       * yetmagan qism filial kassasidan CHIQIM (kuryerdagi `courierExpense`
       * kabi), aks holda kassa «Qabul qilinishi kerak» dan ko'p ko'rinadi.
       * Qator kuryer qatoridek: manba «Sotuv», izoh boshqa oyoqlar bilan bir
       * xil (`saleComment`: «0 so'mlik mahsulot sotuvi» …), yaratuvchi —
       * sotgan menejer (2026-12-04, BeePost bilan bir xil).
       */
      if (managerBranchCash > 0 && settlementBranchId) {
        await pay({
          user_id: settlementBranchId,
          cashbox_type: Cashbox_type.BRANCH,
          amount: managerBranchCash,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      } else if (managerBranchCash < 0 && settlementBranchId) {
        await pay({
          user_id: settlementBranchId,
          cashbox_type: Cashbox_type.BRANCH,
          amount: -managerBranchCash,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      }

      if (appliedExtraCost > 0) {
        if (marketExtraCost > 0) {
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: marketExtraCost,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: finalComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
          });
        }
        await this.enqueuePostExtraCostLedger(
          tx,
          order,
          -postExtraCost,
          dedupEpoch,
        );
        if (actorExpenseCashbox) {
          await pay({
            user_id: actorExpenseUserId,
            cashbox_type: actorExpenseCashboxType,
            amount: appliedExtraCost,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: finalComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
          });
        }

        // Market qoplaganda daftarga yozilmaydi (ega 2026-12-06): kompaniya
        // pulini o'zgartirmaydi — `extra-cost-ledger.ts`.
      }

      /**
       * T0UGh8bL — sotuvchi marketga bergan X. Odatiy oyoqlardan KEYIN
       * (kirim avval — sotuvchi kassasi oraliqda manfiyga tushmaydi).
       * Market kassasi MARKET_PAYMENT (market tarixida "to'lov" bo'lib
       * ko'rinadi), kuryer kassasi COURIER_PAYMENT, filial kassasi
       * MARKET_PAYMENT — finance CLICK_TO_MARKET oyoqlari bilan bir xil turlar.
       * `source_id` = buyurtma, `dedup_epoch` = sotuv tokeni: qayta
       * yetkazishda finance takrorlamaydi.
       */
      if (marketPaidAtSale > 0 && actorExpenseCashbox) {
        const paymentComment = `Buyurtma #${order.id}: sotuvda marketga to'g'ridan-to'g'ri berildi (${marketPaidAtSale} so'm)`;
        await pay({
          user_id: String(order.market_id),
          cashbox_type: Cashbox_type.FOR_MARKET,
          amount: marketPaidAtSale,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.MARKET_PAYMENT,
          source_id: String(order.id),
          source_user_id: String(order.market_id),
          created_by: String(requester.id),
          comment: paymentComment,
        });
        await pay({
          // Menejer sotuvida — naqd kirim qilingan (va rollback qaytaradigan)
          // AYNAN o'sha settlement filiali kassasi (`branchCashbox`).
          user_id:
            actorExpenseCashboxType === Cashbox_type.FOR_COURIER
              ? actorCourierId
              : String(settlementBranchId),
          cashbox_type: actorExpenseCashboxType,
          amount: marketPaidAtSale,
          operation_type: Operation_type.EXPENSE,
          source_type:
            actorExpenseCashboxType === Cashbox_type.FOR_COURIER
              ? Source_type.COURIER_PAYMENT
              : Source_type.MARKET_PAYMENT,
          source_id: String(order.id),
          source_user_id: String(order.market_id),
          created_by: String(requester.id),
          comment: paymentComment,
        });
      }

      await this.updateFull(
        id,
        {
          status: nextStatus,
          to_be_paid: netToBePaid,
          paid_amount: paidAfter,
          // Buyurtmada SAQLANADI: ilgari faqat kassa tarixida qolardi va
          // hamkorga (BeePost) umuman yetib bormasdi.
          // (SPEC v2) Kechiktirilganda 0 — tasdiq yozadi.
          extra_cost: marketExtraCost,
          post_extra_cost: postExtraCost,
          sold_at: soldAt,
          // fix3 C13 (CODE-09): sotilgan buyurtmada eski "qaytarish so'rovi"
          // belgisi qolmaydi (qisman sotuv ham tozalaydi). Qolsa, u
          // menejerning "Qaytarish" ro'yxatida so'rov bo'lib chiqardi.
          return_requested: false,
          // Snapshot tariffs + the actually-kept shares so SELL_PROFIT
          // (marketTariff − courierShare − branchShare) and rollback are exact.
          // AYNAN kassa oyoqlarida ishlatilgan qiymat yoziladi (override bo'lsa
          // `marketTariff` allaqachon undan olingan) — snapshot va yozilgan oyoq
          // har doim bitta tarifga tayanadi.
          market_tariff: marketTariff,
          courier_tariff: courierTariff,
          courier_share: courierShare,
          branch_share: branchShare,
          // Kuryer sotuvida filial kassasiga oyoq yozilmaydi (audit M3) —
          // 0. Menejer sotuvida esa naqd filialda, yozilgan kirim AYNAN shu
          // yerga snapshot qilinadi va rollback uni teskari qiladi. Eski
          // buyurtmalarda bu ustun real qiymat bilan to'lgan — rollback
          // o'shani ham aynan teskari qiladi.
          branch_cashbox_amount: managerBranchCash,
          // Naqd oyoqlari AYNAN shu summa bilan yozildi. Rollback uni qayta
          // hisoblamasligi kerak: `paid_online_amount` sotuvdan keyin ham
          // o'zgaradi (qaytarish webhooki), ya'ni qayta hisob boshqa raqam
          // berardi va kassada farq qolardi.
          sale_collectible_amount: collectible,
          // T0UGh8bL: rollback X oyoqlarini AYNAN shu summa bilan qaytaradi
          // (X siz sotuvda `null` — eski sotuvlar bilan bir xil).
          sale_market_paid_amount:
            marketPaidAtSale > 0 ? marketPaidAtSale : null,
          comment: finalComment || null,
          ...(proofFiles.length ? { proof_files: proofFiles } : {}),
        },
        { id: requester.id, roles: requester.roles, note: 'Order sold' },
        tx,
      );
      // (lQjt6sKP) `updateFull` dan KEYIN (u butun entity'ni saqlaydi):
      // yangi va eski buyurtmada awaiting_old_pickup → old_collected.
      // Faqat holat ustunlari — pulga tegilmaydi.
      if (isReplacementSale) {
        await markReplacementOldItemCollected(tx, order);
      }

      // Open the per-order settlement row (PENDING) inside the same tx.
      await this.recordSaleSettlement(tx, {
        order_id: String(order.id),
        courier_id: courierCashbox ? actorCourierId : null,
        branch_id: settlementBranchId,
        market_id: order.market_id ? String(order.market_id) : null,
        // Ishorali summalar (audit M10) + marketning qo'shimcha xarajati
        // (audit M8): u sotuvda market kassasidan yechiladi, demak marketga
        // qoladigan haqiqiy summa aynan shuncha kam. Ilgari ledger buni
        // ko'rmasdi va solishtirish skripti farqni "extra-cost shovqini" deb
        // kechirardi — ya'ni haqiqiy nomuvofiqlik ham o'sha bag'rikenglik
        // ichida yashirinardi.
        // ⚠️ `collectible`, `totalPrice` EMAS — daftar kassa bilan AYNI
        // summalarni ko'rsatishi kerak. Aks holda onlayn to'langan har bir
        // buyurtma solishtiruv skriptida "nomuvofiqlik" bo'lib chiqardi.
        // ⚠️ Qo'shimcha xarajat kuryer/filial kassasidan ham yechiladi, demak
        // o'sha bo'g'inlar zanjir bo'ylab shuncha kam naqd ko'taradi — aks
        // holda FIFO daftardan ko'p pul talab qilib qotib qolardi.
        // ⚠️ T0UGh8bL: sotuvchi marketga bergan X ham xuddi shunday —
        // market HQ'dan X kam oladi (HQ to'lovi FIFO'da X ni qayta
        // to'lamaydi), sotuvchi va yuqori bo'g'inlar X kam topshiradi.
        courier_amount:
          collectible -
          courierShare -
          extraCostLegs.courier -
          marketPaidLegs.courier,
        branch_amount: branchNet - extraCostLegs.branch - marketPaidLegs.branch,
        market_amount:
          collectible - marketTariff - marketExtraCost - marketPaidAtSale,
        hasCourier: Boolean(courierCashbox),
      });

      // Ega 2026-12-18: menejer kuryer nomidan sotdi — kuryerga xabar
      // (ilova + shaxsiy Telegram), sotuv bilan BITTA tranzaksiyada (rollback
      // bo'lsa xabar ham yo'q). «Tezkor amal» — gateway yakunda jamlaydi.
      if (onBehalfCourierId && options?.courierNotice !== 'batch') {
        await this.orderNotifications?.onSoldForCourier(
          {
            courier_id: onBehalfCourierId,
            manager_id: String(requester.id),
            manager_name: onBehalfManager?.name ?? null,
            orders: [{ id: String(order.id), amount: collectible }],
            dedupe_key: `sell:${String(order.id)}:${dedupEpoch}`,
          },
          tx,
        );
      }

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    // Post-commit external integration sync (non-DB side effect; outbox handles
    // search). Failure here is non-fatal — DB and search are already consistent.
    try {
      const updated = await this.findById(id);
      const action = this.resolveSyncAction(Order_status.WAITING, nextStatus);
      if (action) {
        void this.queueExternalStatusSync(
          updated,
          action,
          Order_status.WAITING,
          nextStatus,
        );
      }
    } catch {
      // External sync is best-effort.
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: 'order.sell',
      old_value: { status: Order_status.WAITING },
      new_value: {
        status: nextStatus,
        to_be_paid: netToBePaid,
        paid_amount: paidAfter,
        extra_cost: marketExtraCost,
        ...(postExtraCost > 0 ? { post_extra_cost: postExtraCost } : {}),
        ...(deferredApproval
          ? {
              extra_cost_request: {
                id: String(deferredApproval.id),
                amount: extraCost,
                status: 'pending',
                mode: 'deferred',
              },
            }
          : {}),
        // T0UGh8bL — "kim marketga qancha berdi" nizosi uchun iz.
        ...(marketPaidAtSale > 0
          ? { sale_market_paid_amount: marketPaidAtSale }
          : {}),
      },
      ...this.custody.auditActor(requester),
      metadata: {
        market_id: order.market_id,
        courier_id: courierCashbox ? actorCourierId : null,
        branch_id: settlementBranchId,
        total_price: totalPrice,
        // KmWO9gTA: narx qayerdan va qanday chiqdi (faqat dvigatel yoqilgan
        // marketda — aks holda jurnal shakli avvalgidek).
        ...(marketPricing.engineActive
          ? { sale_pricing: this.salePricingAudit(marketPricing) }
          : {}),
      },
      description: ActivityDescribeUz.orderSold(order.id, totalPrice),
    });
    await this.logSalePriceDrift({
      order,
      pricing: marketPricing,
      requester,
      path: 'sell',
    });

    /**
     * T0UGh8bL — javobda yakuniy holat: UI (SellModal) "To'langan summa"
     * kiritilganda PAID / PARTLY_PAID ni darhol ko'rsatadi, qayta so'ramaydi.
     * Ilgari `data: {}` edi — qo'shimcha maydonlar eski klientni buzmaydi.
     */
    // (SPEC v2 §2) Kechiktirilgan so'rov: market egasiga xabar (commit'dan
    // keyin, best-effort) va javobda `extra_cost_request` (HECH QACHON 202).
    let extraCostRequest: Awaited<
      ReturnType<OrderLifecycleService['deferredExtraCostResponse']>
    > | null = null;
    if (deferredApproval) {
      extraCostRequest = await this.deferredExtraCostResponse(deferredApproval);
      await this.notifyDeferredExtraCostRequested(
        deferredApproval,
        order,
        extraCostRequest.items,
      );
    }

    return successRes(
      {
        id: String(order.id),
        status: nextStatus,
        to_be_paid: netToBePaid,
        paid_amount: paidAfter,
        sale_market_paid_amount: marketPaidAtSale,
        ...(extraCostRequest ? { extra_cost_request: extraCostRequest } : {}),
        // Ega 2026-12-18: menejer kuryer nomidan sotdi — kim nomidan va naqd
        // summa («Tezkor amal» kuryerga jamlangan xabar uchun shundan oladi).
        ...(onBehalfCourierId
          ? {
              sold_for_courier: {
                courier_id: onBehalfCourierId,
                amount: collectible,
              },
            }
          : {}),
      },
      200,
      'Order sold',
    );
  }

  /**
   * Ega 2026-12-18: «Tezkor amal» (`POST /orders/bulk/sell`) yakuni — menejer
   * kuryer nomidan sotgan buyurtmalar kuryer bo'yicha guruhlanadi va har
   * kuryerga BITTA xabar outbox'ga yoziladi. Sotuvlar allaqachon commit
   * bo'lgan — xabar fail-open (xato faqat WARN, javob `sent` soni).
   */
  async notifySoldForCourierBatch(input: {
    manager_id?: unknown;
    dedupe_key?: unknown;
    notices?: unknown;
  }) {
    const managerId = String(input?.manager_id ?? '').trim();
    const dedupeKey = String(input?.dedupe_key ?? '').trim();
    const byCourier = new Map<string, Array<{ id: string; amount: number }>>();
    for (const raw of Array.isArray(input?.notices) ? input.notices : []) {
      const notice = (raw ?? {}) as {
        order_id?: unknown;
        courier_id?: unknown;
        amount?: unknown;
      };
      const courierId = String(notice.courier_id ?? '').trim();
      const orderId = String(notice.order_id ?? '').trim();
      if (!/^\d+$/.test(courierId) || !/^\d+$/.test(orderId)) continue;
      const amount = Number(notice.amount ?? 0);
      const list = byCourier.get(courierId) ?? [];
      list.push({ id: orderId, amount: Number.isFinite(amount) ? amount : 0 });
      byCourier.set(courierId, list);
    }
    if (!byCourier.size || !this.orderNotifications) {
      return successRes({ sent: 0 }, 200, 'OK');
    }
    const manager = /^\d+$/.test(managerId)
      ? await this.lookup.getUserById(managerId).catch(() => undefined)
      : undefined;
    let sent = 0;
    for (const [courierId, orders] of byCourier) {
      const ok = await this.orderNotifications.onSoldForCourier({
        courier_id: courierId,
        manager_id: managerId,
        manager_name: manager?.name ?? null,
        orders,
        dedupe_key: `bulk:${dedupeKey || randomUUID()}`,
      });
      if (ok) sent += 1;
    }
    return successRes({ sent }, 200, 'OK');
  }

  async cancelOrder(
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    id: string,
    dto: {
      comment?: string;
      reason?: string;
      paidAmount?: number;
      extraCost?: number;
      proofFileKeys?: string[];
      proofFileKeysVerified?: boolean;
      extraCostApproved?: boolean;
    },
    requestId?: string,
    /** (hwTkXsGi) Ichki: market tasdig'ini qayta ijro (claim). */
    options?: ExtraCostExecutionOptions,
  ) {
    const isManagerRequester =
      this.hasRole(requester, Roles.MANAGER) &&
      !this.hasRole(requester, Roles.COURIER);
    /**
     * ⚠️ BEKOR QILISHDA "TO'LANGAN SUMMA" YO'Q (Andijon E2E, T0UGh8bL).
     *
     * CancelModal kuryerdan `paidAmount` so'rardi, bu yerda esa u umuman
     * o'qilmasdi — kiritilgan raqam jimgina yo'qolardi. Bekor qilishda
     * mijozdan pul olinmaydi, demak maydonning ma'nosi yo'q. 0 (UI hozir shuni
     * yuboradi) zararsiz, boshqa qiymat — ochiq xato.
     */
    if (Number(dto?.paidAmount ?? 0) !== 0) {
      this.badRequest(
        "paidAmount bekor qilishda qabul qilinmaydi — bekor qilingan buyurtmada to'lov bo'lmaydi",
      );
    }
    // Market tasdig'idan keyingi qayta ijroda sabab so'rov paytida allaqachon
    // tekshirilgan; bu qoida kiritilishidan oldin ochilgan tasdiqlar esa
    // sababsiz bo'lishi mumkin — ular `OTHER` bilan yakunlanadi.
    const cancelReason =
      options?.extraCostApproval && !dto?.reason && !dto?.comment?.trim()
        ? CancelReason.OTHER
        : this.resolveCancelReason(dto?.reason, dto?.comment);
    const order = await this.findById(id);
    if (order.status !== Order_status.WAITING) {
      this.badRequest(
        'Buyurtma topilmadi yoki kutilmoqda (waiting) holatida emas',
      );
    }
    this.assertOrderPostForSaleOrCancel(order, requester);

    // (hwTkXsGi) Pochta o'qilmasa — kuryer tekshiruvi 503 beradi, 400 emas.
    const { post, postLookupFailed } = await this.readOrderPost(order.post_id);
    const actorCourierId = this.resolveActorCourierId(
      requester,
      order,
      post,
      postLookupFailed,
    );

    const extraCost = this.wholeExtraCost(dto?.extraCost);
    const totalPrice = Number(order.total_price ?? 0);

    // The market is needed for the proof policy regardless of extra cost, since
    // some conditions (e.g. cancelling a zero-total order) apply with no expense.
    const [market, financialActor] = await Promise.all([
      this.lookup
        .getMarketsByIds([String(order.market_id)])
        .then((rows) => rows[0]),
      isManagerRequester
        ? this.lookup.getUserById(String(requester.id))
        : // hEjjuJaT: super-kuryer — buyurtma viloyati tarifi (courier_regions
          // ?? yassi); natija `courier_tariff` ga snapshot bo'ladi.
          this.lookup
            .getCouriersByIds([actorCourierId], { region_id: order.region_id })
            .then((rows) => rows[0]),
    ]);
    if (!market) {
      this.notFound('Market topilmadi');
    }
    // fix #4: menejer bekor qilish ruxsati — extraCost'dan QAT'I NAZAR
    // (financialActor menejer uchun yuqorida olindi). Manager bo'lmasa no-op.
    if (isManagerRequester && !financialActor) {
      this.notFound('Menejer topilmadi');
    }
    this.assertManagerCanSellCancel(isManagerRequester, financialActor);
    if (extraCost > 0) {
      // w2bDrE3i: market darvozasi — shaxsiy ruxsatdan OLDIN.
      this.assertMarketExtraCostEnabled(market);
      if (!financialActor) {
        this.notFound(
          isManagerRequester ? 'Menejer topilmadi' : 'Kuryer topilmadi',
        );
      }
      await this.assertCanAddExtraCost({
        actor: financialActor,
        requester,
        order,
      });
      // Ruxsatdan KEYIN summa chegarasi: "kim yozadi" va "qancha yozadi" —
      // ikki xil savol, ikkinchisi ilgari umuman tekshirilmasdi.
      this.assertExtraCostWithinLimit({
        extraCost,
        mode: 'cancel',
        whereDeliver: order.where_deliver,
        ...this.extraCostLimitTariffs(financialActor, market),
        managerRequestApproved:
          Boolean(options?.extraCostApproval) &&
          this.hasRole(requester, Roles.MANAGER) &&
          !this.hasRole(requester, Roles.COURIER),
      });
    }

    // Reject the cancel up front if this market's proof policy is triggered and
    // the courier didn't attach valid file proof.
    const proofFiles = await this.enforceOperationProof({
      market,
      action: 'cancel',
      extraCost,
      totalPrice,
      proofFileKeys: dto?.proofFileKeys,
      proofFileKeysVerified: dto?.proofFileKeysVerified,
    });
    /**
     * (SPEC v2) Kechiktirilgan rejim: bekor qilish HOZIR E = 0 bilan
     * (kassa, daftar, kredit qatori, `extra_cost`, izoh), E — alohida
     * `pending` so'rov. Kassa tekshiruvlari (pastda) o'zgarmaydi: snapshot
     * bugungi qoida bilan qaysi kassa yechilishini yozib qo'yadi.
     */
    const deferExtraCost = this.shouldDeferExtraCost({
      extraCost,
      market,
      order,
      requester,
      options,
    });
    const appliedExtraCost = deferExtraCost ? 0 : extraCost;
    // Kim qoplaydi: Pochta bo'lsa market oyoqlari va hisobida xarajat 0.
    const paidByPost = this.isExtraCostPaidByPost(market, options);
    const marketExtraCost = paidByPost ? 0 : appliedExtraCost;
    const postExtraCost = paidByPost ? appliedExtraCost : 0;
    const finalComment = this.generateSaleComment(
      order.comment,
      dto?.comment,
      appliedExtraCost,
      [],
      paidByPost,
    );
    const pendingApproval = deferExtraCost
      ? null
      : await this.requestExtraCostApprovalIfNeeded({
          order,
          requester,
          action: 'cancel',
          extraCost,
          proofFiles,
          dto: dto ?? {},
          market,
          options,
        });
    if (pendingApproval) {
      return pendingApproval;
    }

    // Look up cashboxes (remote reads) before opening the transaction.
    let actorExpenseCashbox:
      { id: string; balance?: number } | null | undefined;
    const actorExpenseUserId = isManagerRequester
      ? String(requester.branch_id ?? '')
      : actorCourierId;
    const actorExpenseCashboxType = isManagerRequester
      ? Cashbox_type.BRANCH
      : Cashbox_type.FOR_COURIER;
    if (isManagerRequester && !actorExpenseUserId) {
      this.badRequest('Menejer filiali topilmadi');
    }
    if (extraCost > 0) {
      if (isManagerRequester) {
        await this.lookup.ensureBranchCashbox(actorExpenseUserId);
      }
      const [marketCashbox, fetchedActorExpenseCashbox] = await Promise.all([
        this.lookup.getCashboxByUser(
          String(order.market_id),
          Cashbox_type.FOR_MARKET,
        ),
        this.lookup
          .getCashboxByUser(actorExpenseUserId, actorExpenseCashboxType)
          .catch(() => null),
      ]);
      if (!marketCashbox) {
        this.notFound('Market kassasi topilmadi');
      }
      if (!fetchedActorExpenseCashbox) {
        this.notFound(
          isManagerRequester
            ? 'Filial kassasi topilmadi'
            : 'Kuryer kassasi topilmadi',
        );
      }
      actorExpenseCashbox = fetchedActorExpenseCashbox;
    }

    // Qo'shimcha xarajat daftar oyoqlari + bekor qilingan buyurtma zanjirdagi
    // qaysi filialga tegishli ekani (kredit qatorini ochish uchun).
    // (SPEC v2) Kechiktirilganda ham shu qoida — lekin snapshot'ga yoziladi.
    const extraCostLegs = this.resolveExtraCostSettlementLegs({
      extraCost,
      chargedCashboxType: actorExpenseCashbox ? actorExpenseCashboxType : null,
    });
    const settlementBranchId =
      extraCost > 0 ? await this.lookup.resolveSettlementBranchId(order) : null;
    let deferredApproval: OrderExtraCostApproval | null = null;

    // Atomic block: the extra-cost cashbox movements (outbox enqueues) and the
    // status flip to CANCELLED must commit together — otherwise a crash could
    // charge the extra cost while leaving the order in WAITING.
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    // Stable per-request dedup token so a redelivery / retry of THIS cancel
    // reuses the same epoch (finance dedupes the extra-cost expense), while a
    // cancel after rollback gets a fresh request_id → fresh epoch → re-applies.
    const dedupEpoch = this.resolveDedupEpoch(requestId);

    try {
      const tx = queryRunner.manager;
      await this.lockWaitingOrder(tx, id);
      // (hwTkXsGi) Ochiq so'rovlar yopiladi yoki tasdiq shu tranzaksiyada
      // yoziladi — pul yozuvlaridan OLDIN. (GykuOz8f) Tasdiqsiz xarajat —
      // `immediate` qatori ham shu yerda.
      await this.applyExtraCostApprovalsOnExecution(
        tx,
        id,
        requester,
        options,
        marketExtraCost > 0
          ? {
              action: 'cancel',
              amount: marketExtraCost,
              marketId: order.market_id,
              proofFiles,
              payload: { ...(dto ?? {}), extraCost, proofFileKeys: proofFiles },
              items: extraCostItemsFromOrderItems(order.items),
            }
          : undefined,
      );
      if (deferExtraCost) {
        // (SPEC v2 §2) Bugungi bekor qilishdagi E yozuvining AYNAN nusxasi
        // (HQ menejeri bekorida HQ filial kassasi ham) — tasdiqda yoziladi.
        const chargedCashboxType = actorExpenseCashbox
          ? actorExpenseCashboxType
          : null;
        deferredApproval = await this.recordDeferredExtraCost(tx, {
          order,
          requester,
          action: 'cancel',
          amount: extraCost,
          proofFiles,
          dto: dto ?? {},
          items: extraCostItemsFromOrderItems(order.items),
          snapshot: {
            charged_cashbox_type: chargedCashboxType,
            charged_user_id: chargedCashboxType ? actorExpenseUserId : null,
            courier_id: extraCostLegs.courier > 0 ? actorCourierId : null,
            branch_id: settlementBranchId ?? null,
            market_id: order.market_id ? String(order.market_id) : null,
            legs: {
              courier: extraCostLegs.courier,
              branch: extraCostLegs.branch,
              market: extraCost,
            },
            chain_start_status: this.resolveSettlementStartStatus({
              hasCourier: extraCostLegs.courier > 0,
              branchId: settlementBranchId ?? null,
            }),
            ledger_kind: 'cancel_extra_cost',
            operation_at: new Date().toISOString(),
            order_number: orderNumberOf(order.id) || null,
          },
        });
      }
      const pay = (
        data: Parameters<typeof this.updateCashboxBalance>[0],
      ): Promise<void> =>
        this.updateCashboxBalance({ ...data, dedup_epoch: dedupEpoch }, tx);

      if (appliedExtraCost > 0) {
        if (marketExtraCost > 0) {
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: marketExtraCost,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: finalComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
          });
        }
        await this.enqueuePostExtraCostLedger(
          tx,
          order,
          -postExtraCost,
          dedupEpoch,
        );
        if (actorExpenseCashbox) {
          await pay({
            user_id: actorExpenseUserId,
            cashbox_type: actorExpenseCashboxType,
            amount: appliedExtraCost,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: finalComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
          });
        }

        // Market qoplaganda daftarga yozilmaydi (ega 2026-12-06): kompaniya
        // pulini o'zgartirmaydi — `extra-cost-ledger.ts`.

        /**
         * ⚠️ KREDIT QATORI — SETTLEMENT DAFTARI KASSA BILAN TENGLASHADI.
         *
         * Bekor qilingan buyurtmada sotuv yo'q, demak daftarda qator ham
         * yo'q edi. Lekin qo'shimcha xarajat kuryer (yoki filial) kassasidan
         * YECHILADI — ya'ni u topshiradigan naqd aynan shuncha kam bo'ladi,
         * daftar esa to'liq summani talab qilaverardi. Jonli E2E'da aynan
         * shu 5 000 so'm yetmay, uchinchi buyurtma abadiy PENDING bo'lib
         * qotib qolgan edi.
         *
         * Endi bekor qilingan buyurtma uchun ham qator ochiladi, faqat
         * MANFIY (kredit) oyoqlar bilan: FIFO uni kerak bo'lganda lump-sum
         * ustiga qo'shadi va ikki daftar bir-biriga mos keladi.
         */
        await this.recordSaleSettlement(tx, {
          order_id: String(order.id),
          courier_id: extraCostLegs.courier > 0 ? actorCourierId : null,
          branch_id: settlementBranchId,
          market_id: order.market_id ? String(order.market_id) : null,
          courier_amount: extraCostLegs.courier ? -extraCostLegs.courier : 0,
          branch_amount: extraCostLegs.branch ? -extraCostLegs.branch : 0,
          market_amount: -marketExtraCost || 0,
          hasCourier: extraCostLegs.courier > 0,
        });
      }

      await this.updateFull(
        id,
        {
          status: Order_status.CANCELLED,
          comment: finalComment || null,
          sold_at: null,
          /**
           * ⚠️ `extra_cost` BEKOR YO'LIDA ENTITY'GA YOZILISHI SHART.
           *
           * Ilgari bu yo'q edi: `cancelOrder` qo'shimcha xarajatni kassadan
           * yechardi va `order_settlement`ga MANFIY oyoq yozardi (yuqoriga
           * qarang), LEKIN buyurtma entity'siga `extra_cost`ni umuman
           * yozmasdi — natijada bekor qilingan buyurtmada `extra_cost=0`
           * qolardi. `sellOrder` esa uni yozardi (assimetriya).
           *
           * Oqibati integration yo'lida ko'rinardi: `GET /partner/shipments/:id`
           * `extra_cost`ni order entity'sidan o'qiydi — 0 bo'lgani uchun BeePost
           * bekor qilingan buyurtmaning qo'shimcha xarajatini HECH QACHON
           * ko'rmasdi. Jonli E2E (1251174 extra=5000, 1251175 extra=4000) da
           * kassadan pul yechilgan, settlement daftariga tushgan, lekin
           * GET /orders/:id.extra_cost=0 edi.
           *
           * `updateFull` whitelist'i (2093e41) `extra_cost`ni `typeof` bilan
           * o'tkazadi, shuning uchun uni bu yerda uzatish yetarli. `extraCost`
           * bu yerda 0 bo'lsa ham xavfsiz: 0 yozadi (default bilan bir xil).
           * (SPEC v2) Kechiktirilganda 0 — tasdiq yozadi.
           */
          extra_cost: marketExtraCost,
          post_extra_cost: postExtraCost,
          /**
           * ⚠️ BEKOR QILINGAN BUYURTMADA MARKETGA QARZ YO'Q (pLmAsEsj).
           *
           * Ilgari `to_be_paid` yaratilishdagi qiymatda (= total_price)
           * qolardi va bekor qilingan buyurtma "marketga 350 000 to'lanishi
           * kerak" deb turardi, rollback yo'lidan o'tgani esa 0 ko'rsatardi.
           * Qo'shimcha xarajat marketning qarzi emas — u kassadan va
           * daftarning kredit qatoridan yechiladi (yuqorida).
           */
          to_be_paid: 0,
          return_reason: cancelReason,
          // 2026-12-04 (sotuvdagi fix3 C13 kabi): kuryer «pochtada topilmagan»
          // (sababsiz) so'rovli buyurtmani o'zi bekor qilsa — so'rov yopiladi;
          // qolsa, rollback (bekor → kutilmoqda) uni «Qaytarish»ga qaytarardi.
          // Marketga qaytarish niyati (initiate-return, sababli belgi) —
          // avvalgidek saqlanadi (menejer «Marketga topshirildi» yo'li).
          ...(order.return_requested === true &&
          !String(order.return_reason ?? '').trim()
            ? { return_requested: false }
            : {}),
          ...(proofFiles.length ? { proof_files: proofFiles } : {}),
        },
        { id: requester.id, roles: requester.roles, note: 'Order canceled' },
        tx,
      );

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    // Post-commit: external status sync (updateFull skips it when handed an
    // external manager) — best-effort.
    try {
      const updated = await this.findById(id);
      const action = this.resolveSyncAction(
        Order_status.WAITING,
        Order_status.CANCELLED,
      );
      if (action) {
        void this.queueExternalStatusSync(
          updated,
          action,
          Order_status.WAITING,
          Order_status.CANCELLED,
        );
      }
    } catch {
      // External sync is best-effort.
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: 'order.cancel',
      old_value: { status: Order_status.WAITING },
      new_value: {
        status: Order_status.CANCELLED,
        extra_cost: marketExtraCost,
        ...(postExtraCost > 0 ? { post_extra_cost: postExtraCost } : {}),
        ...(deferredApproval
          ? {
              extra_cost_request: {
                id: String(deferredApproval.id),
                amount: extraCost,
                status: 'pending',
                mode: 'deferred',
              },
            }
          : {}),
      },
      ...this.custody.auditActor(requester),
      metadata: { market_id: order.market_id, courier_id: actorCourierId },
      // 2WRzdWpZ: izoh (comment) ATAYLAB yo'q — unda mijoz ma'lumoti bo'lishi mumkin.
      description: ActivityDescribeUz.orderCancelled(order.id),
    });

    // (SPEC v2 §2) Kechiktirilgan so'rov: market egasiga xabar va javobda
    // `extra_cost_request` (HECH QACHON 202).
    if (deferredApproval) {
      const extraCostRequest =
        await this.deferredExtraCostResponse(deferredApproval);
      await this.notifyDeferredExtraCostRequested(
        deferredApproval,
        order,
        extraCostRequest.items,
      );
      return successRes(
        { id, extra_cost_request: extraCostRequest },
        200,
        'Order canceled',
      );
    }

    return successRes({ id }, 200, 'Order canceled');
  }

  async couldNotDeliverOrder(
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    id: string,
    dto: { reason?: string },
  ) {
    const reason = String(dto?.reason ?? '').trim();
    if (reason.length < 10) {
      this.badRequest("reason kamida 10 belgi bo'lishi kerak");
    }

    const order = await this.findById(id);
    if (order.status !== Order_status.ON_THE_ROAD) {
      this.badRequest(
        "Buyurtma topilmadi yoki yo'lda (on the road) holatida emas",
      );
    }
    // Qaytarish so'rovi kutilayotgan buyurtma (kuryer «kelmagan» degan yoki
    // qisman qabulda qolgan) — «yetkaza olmadi» qilinsa so'rov «Qaytarish»
    // ro'yxatidan jimgina tushib qolardi (bot bu tugmani yo'ldagi har
    // buyurtmada ko'rsatadi). Avval so'rov ko'rib chiqiladi.
    if (order.return_requested === true) {
      throw new RpcException({
        statusCode: 409,
        message:
          "Bu buyurtma uchun qaytarish so'rovi yuborilgan — u «Qaytarish»da ko'rib chiqilmaguncha «yetkaza olmadi» qilib bo'lmaydi",
        reason: 'courier_return_request_pending',
      });
    }
    if (!order.post_id) {
      this.badRequest('Buyurtma hech qaysi pochtada emas');
    }

    const postRes = await rmqSend<{
      data?: { id: string; courier_id?: string | null };
    }>(
      this.logisticsClient,
      { cmd: 'logistics.post.find_by_id' },
      { id: String(order.post_id) },
    ).catch(() => ({ data: undefined }));
    const post = postRes?.data;
    this.resolveActorCourierId(requester, order, post);

    const trackingNote = `Courier ${String(requester.id)} yetkaza olmadi. Sabab: ${reason}`;
    await this.updateFull(
      id,
      {
        status: Order_status.WAITING_CUSTOMER,
      },
      {
        id: requester.id,
        roles: requester.roles,
        note: trackingNote,
        audit: false,
      },
    );

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: ActivityAction.STATUS_CHANGE,
      old_value: { status: Order_status.ON_THE_ROAD },
      new_value: { status: Order_status.WAITING_CUSTOMER },
      ...this.custody.auditActor(requester),
      metadata: { reason },
      description: ActivityDescribeUz.orderStatusChanged(
        order.id,
        Order_status.ON_THE_ROAD,
        Order_status.WAITING_CUSTOMER,
      ),
    });

    return successRes(
      { id },
      200,
      "Order WAITING_CUSTOMER holatiga o'tkazildi",
    );
  }

  /**
   * YETKAZISHDAN OLDIN bekor qilish — hamkor (Partner API) uchun tor yo'l.
   *
   * MUAMMO (audit F4). `cancelOrder` `WAITING` holat va `post_id` ni TALAB
   * qiladi (`:4167`, `:4170`), chunki u pochta/kuryer/kassa qaytarishini
   * bajaradi. Hamkor posilkasi esa yaratilgandan keyin `NEW` da turadi
   * (skanerlanmaguncha) va mijoz aynan shu oynada buyurtmani bekor qiladi.
   * O'sha holda `cancelOrder` xato berardi, `rmqRequest` esa uni yutib
   * hamkorga **502** qaytarardi — ya'ni bekor qilishning eng ko'p
   * uchraydigan holati umuman ishlamasdi.
   *
   * NEGA ALOHIDA METOD. `cancelOrder`ni yumshatish butun ilovaga ta'sir
   * qiladi: u pochta soni, kuryer qarzi va kassa harakati bilan bog'langan.
   * Bu metod esa FAQAT pul va pochta hali tegmagan holatlarda ishlaydi,
   * shuning uchun qaytariladigan hech narsa yo'q.
   *
   * ⚠️ RUXSAT ETILGAN HOLATLAR ATAYLAB `CREATED` va `NEW` bilan
   * CHEKLANGAN. `RECEIVED` bo'lsa buyurtma allaqachon POCHTAGA qo'shilgan
   * (`receiveNewOrders` `post_id` yozadi) va uni bekor qilish pochta sonini
   * ham tuzatishni talab qiladi — bu boshqa ish. Shu bois `RECEIVED` va
   * undan keyingi holatlarda bu metod ATAYLAB rad etadi va chaqiruvchi
   * hamkorga aniq sabab qaytaradi.
   *
   * Idempotent: allaqachon bekor qilingan bo'lsa xato bermaydi.
   */
  async cancelPreDeliveryOrder(input: {
    order_id: string;
    reason?: string | null;
    /** Jurnalda kim bekor qilganini ko'rsatish uchun. */
    actor?: string | null;
  }) {
    const order = await this.findById(String(input.order_id));
    const oldStatus = order.status;

    // Idempotentlik — qayta chaqirilsa muvaffaqiyat qaytadi.
    if (
      oldStatus === Order_status.CANCELLED ||
      oldStatus === Order_status.CANCELLED_SENT
    ) {
      return successRes(
        { id: order.id, status: order.status, idempotent: true },
        200,
        'Order already cancelled',
      );
    }

    const allowed = [Order_status.CREATED, Order_status.NEW];
    if (!allowed.includes(oldStatus)) {
      /**
       * 409 — "holat mos emas", 400 emas: so'rov to'g'ri, lekin buyurtma
       * boshqa bosqichda. Hamkor shu farqni ko'rishi kerak, aks holda
       * so'rovni takrorlab yurardi.
       */
      throw new RpcException({
        statusCode: 409,
        message:
          `Buyurtma '${oldStatus}' holatida — yetkazishdan oldin bekor ` +
          'qilish faqat qabul qilinmagan posilkada mumkin',
      });
    }

    const note =
      `Yetkazishdan oldin bekor qilindi` +
      (input.reason ? `: ${input.reason}` : '') +
      (input.actor ? ` (${input.actor})` : '');

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);

      order.status = Order_status.CANCELLED;
      // Yaratilishdagi `to_be_paid` (= narx) bekor qilingan buyurtmada soxta
      // debitorlik bo'lib qolmasin — `cancelOrder` bilan bir xil (pLmAsEsj).
      order.to_be_paid = 0;
      /**
       * ⚠️ PUL VA POCHTA TEGILMAYDI va bu ataylab: `CREATED`/`NEW` holatda
       * na kassa harakati, na `post_id` mavjud. Moliya emit yo'li ham
       * chaqirilmaydi — qaytariladigan harakat yo'q.
       */
      await orderRepo.save(order);

      await this.custody.createTrackingEvent(
        {
          order_id: order.id,
          from_status: oldStatus,
          to_status: Order_status.CANCELLED,
          changed_by: 'system',
          changed_by_role: 'system',
          note,
        },
        trackingRepo,
      );

      await this.syncOrderToSearch(order, queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: ActivityAction.STATUS_CHANGE,
      old_value: { status: oldStatus },
      new_value: { status: Order_status.CANCELLED },
      metadata: { reason: input.reason ?? null, actor: input.actor ?? null },
      description: ActivityDescribeUz.orderCancelled(order.id),
    });

    /**
     * Tashqi tizimga signal — hamkor o'z tomonida ham bekor qilganini
     * ko'rishi kerak. `queueExternalStatusSync` `external_id` bo'lmasa
     * o'zi hech narsa qilmaydi.
     */
    await this.queueExternalStatusSync(
      order,
      'canceled',
      oldStatus,
      Order_status.CANCELLED,
    ).catch(() => undefined);

    return successRes(
      { id: order.id, status: Order_status.CANCELLED },
      200,
      'Order cancelled',
    );
  }

  /**
   * «TASHQI YETKAZUVCHI, 2-XIL» — kuryer o'zgarishi signali (2026-12-03).
   *
   * QAYERDAN. Buyurtmaga kuryer (`courier_id`) yozadigan YAGONA ikki nuqta:
   * `updateFull` (barcha `order.update` RPC'lari — logistics: pochtani
   * kuryerga jo'natish, pochta kuryerini almashtirish, `assignOrdersToCourier`,
   * `dispatch-to-courier`, kuryer skan-biriktirishi, qaytarish oqimlari) va
   * `create` (kuryer bilan yaratish). Ikkalasida ham shu tranzaksiyada.
   *
   * NIMA. Faqat kuryer HAQIQATAN o'zgarganda (`'0'` — kuryersiz pochta —
   * «yo'q» hisoblanadi) outbox'ga `integration.dispatch.courier_changed`.
   * Qaysi kuryer kompaniyaga bog'langanini order-service BILMAYDI (tranzaksiya
   * ichida RPC taqiq) — integration-service o'zi tekshiradi (30 s kesh).
   *
   * Fire-and-forget (`emit`): integration-service yiqilsa ham hodisa brokerda
   * kutadi va ketma-ket outbox pul hodisalarini kechiktirmaydi.
   */
  private async signalCarrierCourierChange(
    order: Pick<Order, 'id' | 'courier_id' | 'status'>,
    previousCourierId: string | null | undefined,
    manager: EntityManager,
  ): Promise<void> {
    const real = (value: unknown): string | null => {
      const id =
        typeof value === 'string' || typeof value === 'number'
          ? String(value).trim()
          : '';
      return /^\d+$/.test(id) && id !== '0' ? id : null;
    };
    const next = real(order.courier_id);
    const prev = real(previousCourierId);
    // Outbox'siz quriladigan eski speclar (pozitsion konstruktor) — jim.
    if (next === prev || !this.outbox) return;
    await this.outbox.enqueue(
      'INTEGRATION',
      CARRIER_DISPATCH_COURIER_CHANGED_EVENT,
      {
        order_id: String(order.id),
        courier_id: next,
        previous_courier_id: prev,
        status: order.status ?? null,
      },
      { manager },
    );
  }

  /**
   * Apply a terminal status reported by an external delivery provider.
   *
   * STATUS-ONLY by design: this moves the order to the mapped status and
   * records a tracking event, but performs NO cashbox / profit / commission
   * movement. Provider-delivered orders settle financially via a separate
   * provider-reconciliation flow (the provider collects COD and remits to us),
   * which is intentionally not modelled here. We therefore bypass the finance
   * emit path (enqueueFinanceOnStatusChange) entirely.
   *
   * action → status: sell → SOLD, cancel → CANCELLED, return → CLOSED.
   * Idempotent: an order already in (or past) the target terminal state is a
   * no-op, so a duplicate or out-of-order webhook can't double-apply.
   *
   * Partner (hamkor) webhook: after commit, a real transition is queued via
   * `queueExternalStatusSync` (status `sold` / `cancelled` / `closed`); a
   * no-op or refused cancel sends nothing.
   *
   * Q-B (ega 2026-12-09): a `cancel` / `return` on an order the provider
   * already SOLD reverses the provider sale automatically
   * (`reverseProviderSale`) when it is safe; otherwise the order stays sold,
   * the reply carries `refused: true` and superadmins are notified.
   */
  async markByProvider(
    input: {
      order_id: string;
      action: 'sell' | 'cancel' | 'return';
      provider_slug?: string | null;
      external_ref?: string | null;
      /**
       * Q-B: integration-service — bu buyurtma bo'yicha kargo qarzi
       * (`provider_receivables`) allaqachon SETTLED (kargo pulni topshirgan).
       */
      receivable_settled?: boolean;
    },
    attempt = 0,
  ) {
    const order = await this.findById(input.order_id);
    const oldStatus = order.status;

    const targetStatus =
      input.action === 'sell'
        ? Order_status.SOLD
        : input.action === 'cancel'
          ? Order_status.CANCELLED
          : Order_status.CLOSED;

    // Idempotency: skip if the order is already in a terminal state that the
    // action would (re)apply. Selling an already-sold order, cancelling an
    // already-cancelled one, etc., is a no-op.
    const soldStates = [
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
    ];
    // `returned_to_market` — qaytarish zanjirining oxiri: kechikkan /
    // takroriy «bekor» uni `cancelled` ga orqaga qaytarmaydi (Q-B ko'rib
    // chiqish: javob yo'qolib qayta urinilganda posilka shu yerga yetgan
    // bo'lishi mumkin).
    const cancelStates = [
      Order_status.CANCELLED,
      Order_status.CANCELLED_SENT,
      Order_status.CLOSED,
      Order_status.RETURNED_TO_MARKET,
    ];
    const alreadyApplied =
      (input.action === 'sell' && soldStates.includes(oldStatus)) ||
      (input.action === 'cancel' && cancelStates.includes(oldStatus)) ||
      (input.action === 'return' && oldStatus === Order_status.CLOSED);

    if (alreadyApplied) {
      return successRes(
        { id: order.id, status: oldStatus, skipped: true },
        200,
        'order already in target state (idempotent)',
      );
    }

    /**
     * ⚠️ SOTILGAN BUYURTMA — FAQAT TO'LIQ TESKARI YOZUV BILAN (audit C5 → Q-B).
     *
     * Bu metod sotilmagan buyurtmada status-only. Sotilgan buyurtmani esa
     * oddiy status almashtirish bilan bekor/yopiq qilish pul va holatni
     * JIMGINA ajratardi (kassada sotuv, buyurtma bekor) — shuning uchun
     * ilgari `cancel` rad etilardi, `return` esa pulsiz CLOSED qilardi.
     *
     * Q-B (ega 2026-12-09, «hamma kargoga»): kargo sotgan va pulini hali
     * topshirmagan posilkada sotuv avtomatik teskari yoziladi
     * (`reverseProviderSale`); qolgan holatlar to'xtatiladi va superadminga
     * ko'rsatiladi.
     */
    if (
      (input.action === 'cancel' || input.action === 'return') &&
      soldStates.includes(oldStatus)
    ) {
      return this.reverseProviderSale(order, input, targetStatus);
    }

    /**
     * Q-B ko'rib chiqish (3): bekor / qaytarish zanjiridagi buyurtmani
     * kargo «yetkazildi» bilan QAYTA SOTMAYDI. Kechikkan webhook (masalan
     * «qaytdi» dan keyin) ilgari buyurtmani yana `sold` qilib, marketga pul
     * va hamkorga `sold` webhookini yozardi, integration esa bekor qilingan
     * kargo qarzini qayta ochardi. Qayta jo'natilgan buyurtma bu holatlarda
     * bo'lmaydi; haqiqiy yetkazish bo'lsa superadmin qo'lda tuzatadi.
     */
    if (
      input.action === 'sell' &&
      PROVIDER_SELL_REFUSED_STATUSES.includes(oldStatus)
    ) {
      return this.refuseProviderSellOnCancelled(order, input);
    }

    const note =
      `Provider ${input.provider_slug ?? 'external'} → ${input.action}` +
      (input.external_ref ? ` (ref: ${input.external_ref})` : '');

    // Kargo sotuvi uchun pul summalari (audit M5). Tranzaksiyadan OLDIN
    // hisoblanadi: market ma'lumoti tashqi (RMQ) chaqiruv talab qiladi.
    let providerMarketTariff = 0;
    let providerMarketAmount = 0;
    let providerMarketPricing: SaleMarketPricing | null = null;
    /**
     * fix3c (MONEY-01) — OYOQLAR KARGO YIG'ADIGAN NAQDDAN, `total_price`
     * DAN EMAS.
     *
     * Hamkorning prepaid posilkasida `paid_online_amount` (= subtotal −
     * cod_amount) endi saqlanadi va dispatch kargoga AYNAN `total −
     * paid_online_amount` ni yig'ishni aytadi. Ilgari oyoqlar `total_price`
     * dan yozilardi: to'liq prepaid (COD 0) posilkada HQ marketga hech kim
     * yig'MAGAN `total − tarif` ni qarzdor bo'lib qolardi (SA uni MAIN dan
     * to'lab yuborardi), kargoning `total` lik qarzi esa abadiy ochiq
     * turardi. Qoida `sellOrder` dagi bilan AYNI (`resolveCollectibleAmount`):
     * onlayn to'langan qism marketga to'g'ridan-to'g'ri tushgan, pochta unga
     * aralashmaydi. Kuryer/filial oyoqlari o'rnida kargo qarzi turadi — u ham
     * shu summa (javobdagi `cod_collected`).
     */
    const providerCollectible = this.resolveCollectibleAmount(order);
    if (input.action === 'sell' && order.market_id) {
      const market = await this.lookup
        .getMarketsByIds([String(order.market_id)])
        .then((rows) => rows[0])
        .catch(() => undefined);
      // KmWO9gTA: `sellOrder` bilan AYNI yo'l. Kargo sotuvida kuryer va
      // filial ulushi 0 — floor faqat `min_delivery_price`.
      providerMarketPricing = await this.resolveSaleMarketPricing({
        order,
        market,
        sharesFloor: 0,
      });
      providerMarketTariff = providerMarketPricing.resolution.tariff;
      providerMarketAmount = providerCollectible - providerMarketTariff;
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let statusMoved = false;
    try {
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);

      /**
       * Q-B ko'rib chiqish (2): holat QULF OSTIDA qayta tekshiriladi.
       * Sotuv kirimining dedup kaliti endi sotuv urinishiga bog'liq
       * (`sold_at`), shuning uchun parallel ikki «yetkazildi» marketga ikki
       * marta yozmasligini kalit emas, shu qulf ta'minlaydi; parallel
       * «yetkazildi» + «qaytdi» ham sotuvni status-only bekor bilan ustidan
       * yozmaydi. Qulf tartibi rollback bilan bir xil (avval buyurtma).
       */
      const locked = await orderRepo.findOne({
        where: { id: order.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked || locked.status !== oldStatus) {
        throw new ProviderMarkStatusMoved();
      }

      order.status = targetStatus;
      if (input.action === 'sell') {
        order.sold_at = order.sold_at ?? String(Date.now());
        // Tariflar sotuv paytida qotiriladi — keyin tarif o'zgarsa ham
        // hisob-kitob va rollback aynan shu qiymatlar bilan ishlaydi.
        order.market_tariff = order.market_tariff ?? providerMarketTariff;
        order.courier_share = 0;
        order.branch_share = 0;
        // fix3c: `sellOrder` dagi `netToBePaid` kabi manfiy bo'lmaydi —
        // prepaid posilkada tarif market QARZI (FOR_MARKET chiqimi), marketga
        // to'lanadigan qism esa 0.
        order.to_be_paid = Math.max(providerMarketAmount, 0);
        /**
         * fix3b (L1 ochiq masalasi) — ROLLBACK UCHUN SNAPSHOT. Kargo sotuvi
         * filial kassasiga hech narsa yozmaydi (pastda faqat market oyog'i),
         * naqd esa kargoda — yig'iladigan qism (fix3c: `total_price −
         * paid_online_amount`, prepaid posilkada 0). Bu ikki ustun yozilmasa
         * rollback `null` zaxirasiga tushib, filialda turgan buyurtma uchun
         * HECH QACHON yozilmagan filial oyog'ini (`saleBranchNet`) teskari
         * yozardi.
         */
        order.branch_cashbox_amount = 0;
        order.sale_collectible_amount = providerCollectible;
      }
      await orderRepo.save(order);

      /**
       * ⚠️ KARGO SOTUVI ENDI KASSAGA HAM YOZILADI (audit M5).
       *
       * Ilgari bu yo'l ATAYLAB "status-only" edi: marketga qarz yozilmasdi,
       * `order_settlement` qatori yaratilmasdi, `sell_profit` va operator
       * komissiyasi ham yo'q edi. Kargoning qarzi esa butunlay boshqa
       * jadvalda (`provider_receivables`) turardi va kassaga umuman
       * bog'lanmasdi. Natijada marketga to'lov qo'lda, hech qanday
       * bog'lanishsiz qilinardi — ikki marta to'lash yoki umuman to'lamaslik
       * daftarda ko'rinmasdi.
       *
       * Model: kargo mijozdan naqdni yig'adi (shuning uchun settlement qatori
       * PENDING bo'lib turadi), Elchi esa marketga `yig'iladigan naqd −
       * market_tariff` qarzdor bo'lib qoladi (fix3c; manfiy bo'lsa — prepaid
       * posilka — tarifni market qarz). Kargo hisob-kitob qilganda
       * (`integration.provider.remittance`) MAIN kassaga kirim yoziladi va
       * qator BRANCH_SETTLED ga o'tadi.
       *
       * ⚠️ KARGONING O'Z HAQI HALI MODELLASHTIRILMAGAN: kodda kargo uchun
       * tarif maydoni yo'q. U kelguncha kargoga to'lov qo'lda chiqim sifatida
       * yoziladi va bu yerdagi foyda faqat market tarifi bo'lib qoladi.
       */
      if (input.action === 'sell') {
        // Tizim oyog'i: `created_by` berilmaydi (ustun bigint, FE «Avtomatik»).
        const pay = (
          data: Parameters<typeof this.updateCashboxBalance>[0],
        ): Promise<void> =>
          this.updateCashboxBalance(
            {
              ...data,
              // Q-B: sotuv urinishining tokeni (`sold_at`) bilan — kargo
              // qaytargach qayta sotilsa yangi kirim eski bilan dedup
              // bo'lib yutilib ketmasin.
              dedup_epoch: `provider-sell:${String(order.id)}:${String(order.sold_at ?? '')}`,
            },
            queryRunner.manager,
          );

        if (order.market_id) {
          if (providerMarketAmount > 0) {
            await pay({
              user_id: String(order.market_id),
              cashbox_type: Cashbox_type.FOR_MARKET,
              amount: providerMarketAmount,
              operation_type: Operation_type.INCOME,
              source_type: Source_type.SELL,
              source_id: String(order.id),
              comment: note,
            });
          } else if (providerMarketAmount < 0) {
            await pay({
              user_id: String(order.market_id),
              cashbox_type: Cashbox_type.FOR_MARKET,
              amount: -providerMarketAmount,
              operation_type: Operation_type.EXPENSE,
              source_type: Source_type.SELL,
              source_id: String(order.id),
              comment: note,
            });
          }
        }

        await this.recordSaleSettlement(queryRunner.manager, {
          order_id: String(order.id),
          courier_id: null,
          branch_id: null,
          market_id: order.market_id ? String(order.market_id) : null,
          courier_amount: 0,
          // fix3c: HQ'ga kargodan keladigan naqd = kargo qarzi (yig'ilgan
          // qism, `sellOrder` dagi `branchNet` ning ulushsiz ko'rinishi).
          // Prepaid posilkada 0 — qarz yozilmaydi.
          branch_amount: providerCollectible,
          market_amount: providerMarketAmount,
          hasCourier: false,
          // Naqd kargoda — HQ'ga hali yetib kelmagan.
          cashHeldByProvider: true,
        });

        // Foyda + operator komissiyasi. `orderRepo.save` `updateFull` dan
        // o'tmagani uchun bu ilgak qo'lda chaqiriladi.
        await this.enqueueFinanceOnStatusChange(
          order,
          oldStatus,
          queryRunner.manager,
        );
      }

      await this.custody.createTrackingEvent(
        {
          order_id: order.id,
          from_status: oldStatus,
          to_status: targetStatus,
          changed_by: 'system',
          changed_by_role: 'system',
          note,
        },
        trackingRepo,
      );

      // Keep search in sync; deliberately NO finance emit (status-only).
      await this.syncOrderToSearch(order, queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (!(error instanceof ProviderMarkStatusMoved)) {
        this.handleDbError(error);
      }
      statusMoved = true;
    } finally {
      await queryRunner.release();
    }

    if (statusMoved) {
      // Yangi holat bilan qayta baholanadi (idempotent / teskari / rad).
      // Cheksiz poyga bo'lmasin — ikkinchi marta ham siljisa, hech narsa
      // yozilmaydi (kargo keyingi webhookda qayta yuboradi).
      if (attempt < 1) return this.markByProvider(input, attempt + 1);
      const current = await this.findById(order.id);
      return successRes(
        { id: current.id, status: current.status, skipped: true },
        200,
        'order status changed concurrently (skipped)',
      );
    }

    const updated = await this.findById(order.id);

    /**
     * HAMKORGA WEBHOOK (Rizo, ega qarori 2026-12-09 «Ruxsat berish»).
     *
     * Hamkor posilkasi tashqi yetkazib beruvchiga berilishi mumkin. Bu yo'l
     * `updateFull` dan o'tmaydi, shuning uchun ilgari `sold` / `cancelled` /
     * `closed` hamkorga umuman webhook bo'lib ketmasdi — faqat `GET
     * /partner/shipments/:id` da ko'rinardi. Endi commit'dan KEYIN (holat
     * haqiqatan o'zgargan; idempotent takror va rad etilgan bekor yuqorida
     * qaytgan) boshqa holat o'zgarishlari bilan bir xil yo'ldan navbatga
     * qo'yiladi. Pul maydonlari sotuv snapshotidan (`sold_at`,
     * `sale_collectible_amount`, `market_tariff`) — `GET` bilan bir xil.
     *
     * Fire-and-forget: bu metodni integration-service RMQ orqali kutib
     * turibdi; javobni hamkor navbatiga bog'lash ularni bir-birini kutishga
     * olib kelardi. Navbat xatosi faqat log — holat allaqachon saqlangan.
     */
    const syncAction = this.resolveSyncAction(oldStatus, targetStatus);
    if (syncAction) {
      void this.queueExternalStatusSync(
        updated,
        syncAction,
        oldStatus,
        targetStatus,
      ).catch((error: unknown) =>
        this.logger.warn(
          `provider ${input.action} webhook navbatga qo'yilmadi ` +
            `(order=${String(updated.id)}): ` +
            (error instanceof Error ? error.message : String(error)),
        ),
      );
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(updated.id),
      action: ActivityAction.WEBHOOK_RECEIVED,
      old_value: { status: oldStatus },
      new_value: { status: updated.status },
      metadata: {
        provider_slug: input.provider_slug ?? null,
        external_ref: input.external_ref ?? null,
        provider_action: input.action,
        // KmWO9gTA: narx jurnali (faqat dvigatel yoqilgan marketda).
        ...(providerMarketPricing?.engineActive
          ? { sale_pricing: this.salePricingAudit(providerMarketPricing) }
          : {}),
      },
    });
    if (providerMarketPricing) {
      await this.logSalePriceDrift({
        order,
        pricing: providerMarketPricing,
        // Kargo webhooki — foydalanuvchi yo'q (user_id NULL).
        requester: { id: '', roles: [] },
        path: 'provider_sell',
      });
    }
    return successRes(
      {
        id: updated.id,
        status: updated.status,
        // Moslik uchun qoladi: eski integration-service kargo qarzini shu
        // summadan yozardi.
        total_price: Number(updated.total_price ?? 0),
        // 2-xil yetkazuvchi: kompaniya haqi `where_deliver` bo'yicha (kuryer tarifi).
        where_deliver: updated.where_deliver ?? null,
        /**
         * fix3c (MONEY-01) — KARGO HAQIQATAN YIG'GAN NAQD (COD): sotuv
         * snapshoti `sale_collectible_amount` bilan bir xil, dispatchda
         * kargoga aytilgan summa. integration-service kargo qarzini
         * (`provider_receivables`) SHUNDAN yozadi; prepaid posilkada 0 — qarz
         * yozilmaydi. ⚠️ Hamkor kontraktidagi eski `cod_collected`
         * (= `paid_amount`) bilan aralashtirilmasin — bu boshqa RPC javobi.
         */
        ...(input.action === 'sell'
          ? { cod_collected: providerCollectible }
          : {}),
      },
      200,
      `order marked ${input.action} by provider`,
    );
  }

  /**
   * Q-B (ega 2026-12-09: «Elchi zarar ko'rmaydigan yechim», «hamma kargoga»)
   * — kargo SOTGAN buyurtmani keyin «qaytdi» / «bekor» desa.
   *
   * ESKI XULQ: `cancel` rad etilardi (buyurtma sotilgan qolardi), `return`
   * esa pulsiz CLOSED qilardi; ikkala holda ham integration-service kargo
   * qarzini yopib yuborardi — sotuvchiga to'lov navbatda, kargodan pul
   * kutilmaydi, ya'ni Elchi zarar ko'rardi.
   *
   * YANGI XULQ — bitta tranzaksiyada, buyurtma va sotuv qatori QULFI ostida:
   *  1. Qaror (`evaluateProviderSaleReversal`): sotuv kargo yo'li bilan
   *     yozilgan (kuryersiz, filialsiz, PENDING), summalar snapshotga mos,
   *     kargo pulni topshirmagan, qisman sotuv / qo'shimcha pul yo'q.
   *  2. Ruxsat bo'lsa — kargo sotuvi yozgan HAMMA narsa aynan teskari:
   *     market kassasidagi sotuv oyog'i (CORRECTION), sotuv qatori
   *     o'chiriladi, foyda va operator ulushi qaytadi; buyurtma
   *     `cancelled` (cancel) yoki `closed` (return). Sotuvchiga oldin
   *     to'langan bo'lsa, market kassasi manfiy bo'ladi — sotuvchi qarzi,
   *     keyingi to'lovidan ayiriladi (superadminga xabar).
   *  3. Ruxsat bo'lmasa — hech narsa o'zgarmaydi, javobda `refused: true`
   *     (integration-service kargo qarzini YOPMAYDI), audit va superadminga
   *     bildirishnoma.
   */
  private async reverseProviderSale(
    order: Order,
    input: {
      order_id: string;
      action: 'sell' | 'cancel' | 'return';
      provider_slug?: string | null;
      external_ref?: string | null;
      receivable_settled?: boolean;
    },
    targetStatus: Order_status,
  ) {
    const soldStates = [
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
    ];
    const orderId = String(order.id);
    const note =
      `Provider ${input.provider_slug ?? 'external'} → ${input.action} ` +
      `(sotuv avtomatik bekor)` +
      (input.external_ref ? ` (ref: ${input.external_ref})` : '');

    let oldStatus: Order_status = order.status;
    let previousSoldAt: string | null = null;
    let paidBefore = 0;
    let marketAmount = 0;
    let blocked: {
      reason: ProviderSaleReversalBlock;
      message: string;
    } | null = null;
    let changedMeanwhile: { status: Order_status | null } | null = null;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      // Qulf tartibi rollback bilan bir xil: avval buyurtma, keyin qatorlar.
      const locked = await tx.getRepository(Order).findOne({
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked || !soldStates.includes(locked.status)) {
        // Shu orada boshqa yo'l (parallel webhook, rollback) holatni
        // o'zgartirgan — bu chaqiruv hech narsa yozmaydi.
        changedMeanwhile = { status: locked?.status ?? null };
        await queryRunner.rollbackTransaction();
      } else {
        oldStatus = locked.status;
        const settlementRows = await tx.getRepository(OrderSettlement).find({
          where: { order_id: orderId, isDeleted: false },
          order: { createdAt: 'ASC', id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        const sale =
          settlementRows.find((row) => (row.kind ?? 'sale') === 'sale') ?? null;
        const [partialChildren, activeExtraCostApprovals] = await Promise.all([
          tx.getRepository(Order).count({
            where: { parent_order_id: orderId, isDeleted: false },
          }),
          tx.getRepository(OrderExtraCostApproval).count({
            where: {
              order_id: orderId,
              status: In(['pending', 'approved']),
              isDeleted: false,
            },
          }),
        ]);
        const decision = evaluateProviderSaleReversal({
          order: locked,
          sale,
          otherSettlementRows: settlementRows.filter((row) => row !== sale)
            .length,
          activeExtraCostApprovals,
          partialChildren,
          receivableSettled: input.receivable_settled === true,
        });
        if (!decision.allowed) {
          blocked = { reason: decision.reason, message: decision.message };
          await queryRunner.rollbackTransaction();
        } else {
          marketAmount = decision.marketAmount;
          previousSoldAt = locked.sold_at ?? null;
          paidBefore = [Order_status.PAID, Order_status.PARTLY_PAID].includes(
            locked.status,
          )
            ? Math.max(Number(locked.paid_amount ?? 0) || 0, 0)
            : 0;
          const epoch = `provider-return:${orderId}:${String(previousSoldAt ?? '')}`;

          // 1) Market kassasidagi sotuv oyog'i — aynan teskari (tizim
          //    oyog'i: `created_by` yo'q, sotuvdagidek).
          if (locked.market_id && marketAmount !== 0) {
            await this.updateCashboxBalance(
              {
                user_id: String(locked.market_id),
                cashbox_type: Cashbox_type.FOR_MARKET,
                amount: Math.abs(marketAmount),
                operation_type:
                  marketAmount > 0
                    ? Operation_type.EXPENSE
                    : Operation_type.INCOME,
                source_type: Source_type.CORRECTION,
                source_id: orderId,
                comment: `[ROLLBACK] ${note}`,
                dedup_epoch: epoch,
              },
              tx,
            );
          }

          // 2) Sotuv qatori (kargo naqdi) — o'chiriladi.
          await this.resetSettlementOnRollback(tx, orderId);

          // 3) Buyurtma — sotuv snapshoti tozalanadi (rollback → bekor
          //    bilan bir xil maydonlar; tarif snapshoti foyda teskarisi
          //    uchun qoladi).
          const after = tx.getRepository(Order).merge(locked, {
            status: targetStatus,
            sold_at: null,
            to_be_paid: 0,
            sale_collectible_amount: null,
            ...(paidBefore > 0 ||
            [Order_status.PAID, Order_status.PARTLY_PAID].includes(oldStatus)
              ? { paid_amount: 0 }
              : {}),
          });
          await tx.getRepository(Order).save(after);

          // 4) Foyda va operator ulushi (outbox, shu tranzaksiyada).
          await this.enqueueSaleExitFinance(after, tx, previousSoldAt);

          await this.custody.createTrackingEvent(
            {
              order_id: orderId,
              from_status: oldStatus,
              to_status: targetStatus,
              changed_by: 'system',
              changed_by_role: 'system',
              note,
            },
            tx.getRepository(OrderTracking),
          );
          await this.syncOrderToSearch(after, tx);

          // 5) Sotuvchiga oldin to'langan — superadminga xabar (qarz).
          if (paidBefore > 0) {
            const notice = buildProviderReturnSellerDebtNotice({
              orderId,
              providerSlug: input.provider_slug,
              paidAmount: paidBefore,
            });
            await this.enqueueProviderReturnNotice(
              {
                orderId,
                marketId: locked.market_id ? String(locked.market_id) : null,
                outcome: 'reversed_seller_debt',
                title: notice.title,
                body: notice.body,
                extra: { seller_debt: paidBefore },
              },
              tx,
            );
          }
          await queryRunner.commitTransaction();
        }
      }
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      this.handleDbError(error);
      throw error;
    } finally {
      await queryRunner.release();
    }

    if (changedMeanwhile) {
      return successRes(
        { id: order.id, status: changedMeanwhile.status, skipped: true },
        200,
        'order status changed meanwhile (idempotent)',
      );
    }

    if (blocked) {
      this.logger.warn(
        `provider ${input.action} on sold order ${orderId} BLOCKED ` +
          `(${blocked.reason}): status '${oldStatus}' o'zgartirilmadi.`,
      );
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: orderId,
        action: ActivityAction.EXTERNAL_SYNC,
        old_value: { status: oldStatus },
        new_value: { status: oldStatus, provider_action: 'cancel_refused' },
        metadata: {
          provider_slug: input.provider_slug ?? null,
          external_ref: input.external_ref ?? null,
          provider_requested: input.action,
          block_reason: blocked.reason,
          reason: blocked.message,
        },
      });
      const notice = buildProviderReturnBlockedNotice({
        orderId,
        status: oldStatus,
        providerSlug: input.provider_slug,
        reason: blocked.reason,
      });
      await this.enqueueProviderReturnNotice({
        orderId,
        marketId: order.market_id ? String(order.market_id) : null,
        outcome: 'blocked',
        title: notice.title,
        body: notice.body,
        extra: { block_reason: blocked.reason },
      }).catch((error: unknown) =>
        this.logger.warn(
          `provider return notice navbatga qo'yilmadi (order=${orderId}): ` +
            (error instanceof Error ? error.message : String(error)),
        ),
      );
      return successRes(
        {
          id: order.id,
          status: oldStatus,
          skipped: true,
          refused: true,
          reason: blocked.reason,
        },
        200,
        `provider ${input.action} refused: ${blocked.message}`,
      );
    }

    const updated = await this.findById(orderId);
    const syncAction = this.resolveSyncAction(oldStatus, targetStatus);
    if (syncAction) {
      void this.queueExternalStatusSync(
        updated,
        syncAction,
        oldStatus,
        targetStatus,
      ).catch((error: unknown) =>
        this.logger.warn(
          `provider ${input.action} webhook navbatga qo'yilmadi ` +
            `(order=${orderId}): ` +
            (error instanceof Error ? error.message : String(error)),
        ),
      );
    }
    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: orderId,
      action: 'order.rollback',
      description: ActivityDescribeUz.orderRolledBack(
        order.id,
        oldStatus,
        targetStatus,
        Number(order.total_price ?? 0) || 0,
      ),
      old_value: {
        status: oldStatus,
        total_price: Number(order.total_price ?? 0) || 0,
        to_be_paid: Number(order.to_be_paid ?? 0) || 0,
      },
      new_value: { status: targetStatus },
      metadata: {
        rollback_target: targetStatus,
        reversal_source: 'provider_return',
        provider_slug: input.provider_slug ?? null,
        external_ref: input.external_ref ?? null,
        provider_action: input.action,
        reversed_market_amount: marketAmount,
        seller_debt: paidBefore,
      },
    });
    return successRes(
      {
        id: updated.id,
        status: updated.status,
        sale_reversed: true,
        seller_debt: paidBefore,
        total_price: Number(updated.total_price ?? 0),
        where_deliver: updated.where_deliver ?? null,
      },
      200,
      `provider ${input.action}: sale reversed`,
    );
  }

  /** Q-B — superadminlarga (outbox → bildirishnoma yadrosi). */
  /**
   * Q-B ko'rib chiqish (3): bekor qilingan buyurtmaga kargo «yetkazildi» —
   * hech narsa yozilmaydi; audit + superadmin bildirishnomasi. Javobda
   * `refused` — integration-service kargo qarzini qayta OCHMAYDI.
   */
  private async refuseProviderSellOnCancelled(
    order: Order,
    input: {
      order_id: string;
      provider_slug?: string | null;
      external_ref?: string | null;
    },
  ) {
    const orderId = String(order.id);
    this.logger.warn(
      `provider sell refused for order ${orderId}: holat ${String(order.status)} ` +
        `(provider=${input.provider_slug ?? 'external'}) — sotuv yozilmadi`,
    );
    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: orderId,
      action: ActivityAction.EXTERNAL_SYNC,
      old_value: { status: order.status },
      new_value: { status: order.status, provider_action: 'sell_refused' },
      metadata: {
        provider_slug: input.provider_slug ?? null,
        external_ref: input.external_ref ?? null,
        provider_requested: 'sell',
        block_reason: 'order_cancelled',
      },
    });
    const notice = buildProviderSellRefusedNotice({
      orderId,
      status: String(order.status),
      providerSlug: input.provider_slug,
    });
    await this.enqueueProviderReturnNotice({
      orderId,
      marketId: order.market_id ? String(order.market_id) : null,
      outcome: 'sell_refused',
      title: notice.title,
      body: notice.body,
      extra: { block_reason: 'order_cancelled', status: order.status },
    }).catch((error: unknown) =>
      this.logger.warn(
        `provider sell refused notice failed (order=${orderId}): ` +
          (error instanceof Error ? error.message : String(error)),
      ),
    );
    return successRes(
      {
        id: order.id,
        status: order.status,
        skipped: true,
        refused: true,
        reason: 'order_cancelled',
      },
      200,
      'provider sell refused: order is cancelled / returning',
    );
  }

  private async enqueueProviderReturnNotice(
    input: {
      orderId: string;
      marketId: string | null;
      outcome: 'blocked' | 'reversed_seller_debt' | 'sell_refused';
      title: string;
      body: string;
      extra?: Record<string, unknown>;
    },
    manager?: EntityManager,
  ): Promise<void> {
    await this.outbox.enqueue(
      'NOTIFICATION',
      NOTIFICATION_DISPATCH_PATTERN,
      {
        type: PROVIDER_RETURN_NOTIFICATION_TYPE,
        category: NotificationCategory.ORDER,
        priority: notificationPriorityOf(PROVIDER_RETURN_NOTIFICATION_TYPE),
        title: input.title,
        body: input.body,
        link: orderDetailLink(input.orderId),
        roles: ['superadmin'],
        channels: notificationChannelsOf(PROVIDER_RETURN_NOTIFICATION_TYPE),
        group_key: `order:${input.orderId}:provider_return`,
        data: {
          order_id: input.orderId,
          market_id: input.marketId,
          outcome: input.outcome,
          ...input.extra,
        },
      },
      manager ? { manager } : undefined,
    );
  }

  async partlySellOrder(
    requester: { id: string; roles?: string[]; branch_id?: string | null },
    id: string,
    dto: {
      order_item_info: PartlySellRequestItem[];
      totalPrice: number;
      extraCost?: number;
      comment?: string;
      proofFileKeys?: string[];
      proofFileKeysVerified?: boolean;
      extraCostApproved?: boolean;
      /** (lQjt6sKP) Almashtirish: kuryer eski mahsulotni mijozdan oldi. */
      oldItemCollected?: boolean | string;
    },
    requestId?: string,
    /** (hwTkXsGi) Ichki: market tasdig'ini qayta ijro (claim). */
    options?: ExtraCostExecutionOptions,
  ) {
    const isManagerRequester =
      this.hasRole(requester, Roles.MANAGER) &&
      !this.hasRole(requester, Roles.COURIER);
    const order = await this.findById(id);
    /**
     * ⚠️ QISMAN SOTUV HAM TO'SILADI (adversarial topilma, kritik).
     *
     * Ilgari darvoza faqat `sellOrder` da bor edi, `partlySellOrder` esa
     * AYNI kassa matematikasini bajaradi (kuryer, market, filial oyoqlari)
     * — ya'ni darvozani chetlab o'tishning tayyor yo'li qolgan edi.
     */
    const oldTotalPrice = Number(order.total_price ?? 0);
    if (order.status !== Order_status.WAITING) {
      this.badRequest(
        'Buyurtma topilmadi yoki kutilmoqda (waiting) holatida emas',
      );
    }
    this.assertOrderPostForSaleOrCancel(order, requester);
    // (lQjt6sKP) Qisman sotuv ham AYNI darvozadan o'tadi — aks holda
    // "eskisini oldim" tasdig'ini chetlab o'tishning tayyor yo'li qolardi.
    const isReplacementSale = assertReplacementSaleAllowed(
      order,
      dto?.oldItemCollected,
    );

    // (hwTkXsGi) Pochta o'qilmasa — kuryer tekshiruvi 503 beradi, 400 emas.
    const { post, postLookupFailed } = await this.readOrderPost(order.post_id);
    const actorCourierId = this.resolveActorCourierId(
      requester,
      order,
      post,
      postLookupFailed,
    );
    this.assertManagerSaleNotCourierHeld(isManagerRequester, order);

    if (!dto?.order_item_info?.length) {
      this.badRequest('order_item_info majburiy');
    }

    const price = Number(dto.totalPrice ?? 0);
    if (!Number.isFinite(price) || price < 0) {
      this.badRequest("totalPrice manfiy bo'lmasligi kerak");
    }
    /**
     * ⚠️ QISMAN SOTUV SUMMASI BUYURTMA SUMMASIDAN OSHMAYDI (audit M10).
     *
     * Ilgari faqat manfiy emasligi tekshirilardi: 150 000 lik buyurtmaga
     * 1 500 000 yozilsa market va kuryer kassasi, daftar va `total_price`
     * shunga shishardi, bekor qilingan qism esa `max(eski − narx, 0)` = 0
     * bo'lib qolardi — rollback asl summani tiklay olmasdi (eski = narx +
     * bekor qism). Chegara bilan bekor qism doim `eski − narx` va rollback
     * aynan eski summani qaytaradi.
     */
    if (price > oldTotalPrice) {
      this.badRequest(
        `Qisman sotuv summasi (${price} so'm) buyurtma summasidan ` +
          `(${oldTotalPrice} so'm) oshmasligi kerak`,
      );
    }

    const [market, financialActor] = await Promise.all([
      this.lookup
        .getMarketsByIds([String(order.market_id)])
        .then((rows) => rows[0]),
      isManagerRequester
        ? this.lookup.getUserById(String(requester.id))
        : // hEjjuJaT: super-kuryer — buyurtma viloyati tarifi (courier_regions
          // ?? yassi); natija `courier_tariff` ga snapshot bo'ladi.
          this.lookup
            .getCouriersByIds([actorCourierId], { region_id: order.region_id })
            .then((rows) => rows[0]),
    ]);
    if (!market) {
      this.notFound('Market topilmadi');
    }
    if (!financialActor) {
      this.notFound(
        isManagerRequester ? 'Menejer topilmadi' : 'Kuryer topilmadi',
      );
    }
    this.assertManagerCanSellCancel(isManagerRequester, financialActor);

    const [marketCashbox, courierCashbox] = await Promise.all([
      this.lookup.getCashboxByUser(
        String(order.market_id),
        Cashbox_type.FOR_MARKET,
      ),
      isManagerRequester
        ? Promise.resolve(null)
        : this.lookup
            .getCashboxByUser(actorCourierId, Cashbox_type.FOR_COURIER)
            .catch(() => null),
    ]);
    if (!marketCashbox) {
      this.notFound('Market kassasi topilmadi');
    }
    if (!courierCashbox && !isManagerRequester) {
      this.notFound('Kuryer kassasi topilmadi');
    }

    // Branch settlement mirror (courier → branch → HQ) for non-HQ branch sales.
    const settlementBranchId =
      await this.lookup.resolveSettlementBranchId(order);
    if (settlementBranchId) {
      await this.lookup.ensureBranchCashbox(settlementBranchId);
    }
    const branchCashbox = settlementBranchId
      ? await this.lookup
          .getCashboxByUser(settlementBranchId, Cashbox_type.BRANCH)
          .catch(() => null)
      : null;
    // Menejer sotuvida filial kassasi SHART — `sellOrder` dagi izohga qarang
    // (audit M15).
    if (isManagerRequester && settlementBranchId && !branchCashbox) {
      this.notFound(
        "Filial kassasi topilmadi — sotuv to'xtatildi, qaytadan urinib ko'ring",
      );
    }
    const branchShare = settlementBranchId
      ? await this.lookup.resolveBranchShare(settlementBranchId)
      : 0;

    const marketBalanceBefore = Number(marketCashbox.balance ?? 0);
    // KmWO9gTA: kuryer tarifi kuryer profilidan (o'zgarmaydi), market
    // tarifi — `sellOrder` bilan AYNI yo'l. Dvigatelga BUTUN posilka
    // (bo'linishdan oldingi barcha elementlar) beriladi: kuryer hammasini
    // olib borgan, qisman sotuvda ham market to'liq tarif bilan hisoblanadi.
    const courierTariff = resolveOrderTariff({
      snapshot: order.courier_tariff,
      isCenter: order.where_deliver === Where_deliver.CENTER,
      centerTariff: financialActor?.tariff_center,
      homeTariff: financialActor?.tariff_home,
    });
    const courierShare = this.resolveSaleActorShare(
      isManagerRequester,
      financialActor,
      courierTariff,
    );
    const marketPricing = await this.resolveSaleMarketPricing({
      order,
      market,
      sharesFloor: courierShare + branchShare,
    });
    const marketTariff = marketPricing.resolution.tariff;
    // Qisman sotuvda ham kuryer to'liq tarifini oladi va market to'liq tarif
    // bilan hisoblanadi, ya'ni tarif qoplamaslik zarari bu yo'lda ham xuddi
    // shunday yuzaga keladi — sellOrder bilan bir xil qo'riqchi.
    this.assertTariffCoversShares({
      marketTariff,
      courierShare,
      branchShare,
      engineUnavailable: marketPricing.engineUnavailable,
      coveredLoss: await this.resolveCoveredLoss({
        order,
        marketTariff,
        courierShare,
        branchShare,
      }),
    });
    const actorExpenseUserId = isManagerRequester
      ? String(requester.branch_id ?? '')
      : actorCourierId;
    const actorExpenseCashboxType = isManagerRequester
      ? Cashbox_type.BRANCH
      : Cashbox_type.FOR_COURIER;
    const actorExpenseCashbox = isManagerRequester
      ? branchCashbox
      : courierCashbox;

    const extraCost = this.wholeExtraCost(dto?.extraCost);
    if (extraCost > 0) {
      // w2bDrE3i: market darvozasi — shaxsiy ruxsatdan OLDIN.
      this.assertMarketExtraCostEnabled(market);
      await this.assertCanAddExtraCost({
        actor: financialActor,
        requester,
        order,
      });
      // Ruxsatdan KEYIN summa chegarasi: "kim yozadi" va "qancha yozadi" —
      // ikki xil savol, ikkinchisi ilgari umuman tekshirilmasdi.
      this.assertExtraCostWithinLimit({
        extraCost,
        mode: 'sell',
        whereDeliver: order.where_deliver,
        ...this.extraCostLimitTariffs(financialActor, market),
        // KmWO9gTA DARVOZA 2: narx dvigateldan bo'lsa chegara tarif
        // jadvali / sozlamadan (kuryer tariflari farqiga tayanmaydi).
        engineLimit: this.saleExtraCostEngineLimit(marketPricing),
        engineUnavailable: marketPricing.engineUnavailable,
        managerRequestApproved:
          Boolean(options?.extraCostApproval) &&
          this.hasRole(requester, Roles.MANAGER) &&
          !this.hasRole(requester, Roles.COURIER),
      });
    }
    // Partly-sell is a sell variant → evaluated against SELL_* conditions, with
    // the new (partial) price as the operation total — plus its own
    // PARTLY_SELL condition (2026-11-16).
    const proofFiles = await this.enforceOperationProof({
      market,
      action: 'sell',
      partly: true,
      extraCost,
      totalPrice: price,
      proofFileKeys: dto?.proofFileKeys,
      proofFileKeysVerified: dto?.proofFileKeysVerified,
    });
    // (SPEC v2) Kechiktirilgan rejim — `sellOrder` dagi kabi: qisman sotuv
    // HOZIR E = 0 bilan, E alohida `pending` so'rov (sotilgan tovarlar bilan).
    const deferExtraCost = this.shouldDeferExtraCost({
      extraCost,
      market,
      order,
      requester,
      options,
    });
    const appliedExtraCost = deferExtraCost ? 0 : extraCost;
    // Kim qoplaydi: Pochta bo'lsa market oyoqlari va hisobida xarajat 0.
    const paidByPost = this.isExtraCostPaidByPost(market, options);
    const marketExtraCost = paidByPost ? 0 : appliedExtraCost;
    const postExtraCost = paidByPost ? appliedExtraCost : 0;
    const pendingApproval = deferExtraCost
      ? null
      : await this.requestExtraCostApprovalIfNeeded({
          order,
          requester,
          action: 'partly_sell',
          extraCost,
          proofFiles,
          dto: dto ?? {},
          market,
          options,
        });
    if (pendingApproval) {
      return pendingApproval;
    }
    // Qo'shimcha xarajat AYNAN qaysi kassadan yechiladi — daftar oyoqlari ham
    // shuncha kamayadi (`sellOrder` bilan bir xil).
    const extraCostLegs = this.resolveExtraCostSettlementLegs({
      extraCost: appliedExtraCost,
      chargedCashboxType: actorExpenseCashbox ? actorExpenseCashboxType : null,
    });
    let deferredApproval: OrderExtraCostApproval | null = null;

    const existingItems = await this.orderItemRepo.find({
      where: { order_id: String(order.id) },
      order: { createdAt: 'ASC' },
    });
    // BE-135: chek ustunlari qolgan qism (bola) qatorlariga ham ko'chadi.
    await attachReceiptColumns(this.orderItemRepo, existingItems);

    const oldQty = existingItems.reduce(
      (sum, item) => sum + Number(item.quantity ?? 0),
      0,
    );
    const newQty = dto.order_item_info.reduce((sum, item) => {
      const qty = Number(item.quantity ?? 0);
      if (!Number.isFinite(qty) || qty < 0) {
        this.badRequest("Mahsulot soni manfiy bo'lmasligi kerak");
      }
      return sum + qty;
    }, 0);

    if (newQty > oldQty) {
      this.badRequest('Qisman sotish soni asl sondan oshmasligi kerak');
    }

    const { matches: itemMatches, cancelledItems } = matchPartlySellItems(
      existingItems,
      dto.order_item_info,
    );

    /**
     * NARX TUSHIRIB QISMAN SOTUV (ega 2026-11-07, BeePost'dagidek).
     *
     * Mahsulot soni kamaymagan bo'lsa ham qisman sotuv qabul qilinadi — faqat
     * summa buyurtma summasidan KAM bo'lsa: mijoz arzonroq olishga rozi, market
     * telefonda kelishgan (1 dona 500 000 → 350 000; 2 dona ham shunday). Market
     * tasdig'i, isbot va chegara qo'shilmaydi; izoh ixtiyoriy (ega qarori).
     * Mahsulot qaytmaydi — bekor qilingan bola buyurtma ochilmaydi, asl summa
     * `partly_sell_original_total_price` ga yoziladi (rollback shundan tiklaydi).
     *
     * Soni ham, narx ham o'zgarmasa — bu oddiy sotuv, qisman emas.
     */
    const isPriceCutOnly = cancelledItems.length === 0;
    if (isPriceCutOnly && !(price < oldTotalPrice)) {
      this.badRequest(
        "Mahsulot soni ham, summa ham o'zgarmagan — oddiy «Sotish» dan foydalaning",
      );
    }
    /**
     * ⚠️ KAMIDA BITTA MAHSULOT SOTILISHI SHART (Andijon E2E, UlhtEpsI).
     *
     * Ilgari faqat "kamida bittasi kamaytirilsin" tekshirilardi — hamma
     * qatorni 0 qilib yuborish mumkin edi: ota-buyurtma `sold` bo'lib
     * `product_quantity=0` qolardi, kassaga esa real pul yozilardi. Bu chegara
     * faqat frontendda (`canDecreaseItem`) edi. Hech narsa sotilmagan bo'lsa —
     * bu bekor qilish, qisman sotuv emas. Son so'rovdan emas, MOSLANGAN
     * qatorlardan olinadi: so'rovdagi takroriy qator yig'indini shishirmaydi.
     */
    const soldQty = itemMatches.reduce(
      (sum, match) => sum + Number(match.quantity ?? 0),
      0,
    );
    if (soldQty < 1) {
      this.badRequest(
        'Qisman sotishda kamida bitta mahsulot sotilishi kerak, aks holda bekor qilishdan foydalaning',
      );
    }
    /**
     * E6 — hamkorga sotilgan / qolgan qism. Tranzaksiyadan OLDIN: u
     * `item.quantity` ni sotilgan miqdorga o'zgartiradi (asl miqdor shu yerda).
     */
    const partnerItemSplit = splitPartlySellItems(itemMatches);
    const cancelledTotalPrice = Math.max(oldTotalPrice - price, 0);
    /**
     * Ega (e2e 2026-12-16): «!!! Buyurtma arzonroqqa sotildi!» FAQAT haqiqatan
     * arzonroq sotilganda — birlik narxida sotilgan qisman sotuvda (2 dona ×
     * 50 000 dan 1 donasi 50 000 ga) izohga yozilmaydi
     * (`isPartlySoldCheaper`).
     */
    const finalComment = this.generateSaleComment(
      order.comment,
      dto?.comment,
      appliedExtraCost,
      isPartlySoldCheaper({
        priceCutOnly: isPriceCutOnly,
        price,
        oldTotalPrice,
        existingItems,
        matches: itemMatches,
      })
        ? ['Buyurtma arzonroqqa sotildi!']
        : [],
      paidByPost,
    );
    // Bola buyurtmaning filiali va egasi faqat bola ochilganda kerak — narx
    // tushirib sotuvda filiali aniqlanmagan buyurtma keraksiz 400 olmasin.
    const cancelledBranchId = isPriceCutOnly
      ? ''
      : String(
          order.holder_branch_id ??
            order.branch_id ??
            order.home_branch_id ??
            requester.branch_id ??
            '',
        ).trim();
    if (!isPriceCutOnly && !cancelledBranchId) {
      this.badRequest('Qisman bekor qilingan order uchun branch aniqlanmadi');
    }
    const cancelledCourierId = isManagerRequester ? null : actorCourierId;
    const cancelledHolder = isPriceCutOnly
      ? null
      : await this.resolveHolderFromState(
          cancelledBranchId,
          cancelledCourierId,
        );

    // Decoupled COD legs (partial price as the operation total). See sellOrder
    // for the model: market / courier / branch each settle independently.
    /**
     * ⚠️ QISMAN SOTUVDA HAM NAQD — `price` DAN EMAS, YIG'ILGANIDAN.
     *
     * Mijoz to'liq summani oldindan to'lagan, kuryer esa faqat bir qismini
     * sotgan bo'lishi mumkin. Bunda kuryer HECH NARSA yig'maydi, ortiqcha
     * to'lovni esa MARKET mijozga qaytaradi — pul ularda (foydalanuvchi
     * qarori 2026-09-14). Bizning kitobimizda faqat ikki narsa qoladi:
     * market yetkazish haqini qarzdor, kuryer ulushini HQ to'laydi.
     *
     * Bu yo'l `sellOrder` dan ALOHIDA e'tibor talab qiladi: ilgari darvoza
     * faqat `sellOrder` da bo'lgani uchun uni chetlab o'tish yo'li qolgan
     * edi (adversarial topilma). Endi ikkala yo'l ayni formulani ishlatadi.
     */
    const collectible = Math.max(
      price - Number(order.paid_online_amount ?? 0),
      0,
    );
    const marketIncome = Math.max(collectible - marketTariff, 0);
    const marketExpense = Math.max(marketTariff - collectible, 0);
    const courierIncome = Math.max(collectible - courierShare, 0);
    const managerBranchCash = this.resolveManagerSaleBranchCash({
      isManagerRequester,
      settlementBranchId,
      hasBranchCashbox: Boolean(branchCashbox),
      collectible,
      managerShare: courierShare,
    });
    const courierExpense = Math.max(courierShare - collectible, 0);
    const branchNet = collectible - courierShare - branchShare;
    const saleComment =
      collectible === 0
        ? price > 0
          ? `${price} so'mlik qisman sotuv — mijoz oldindan to'lagan, naqd yig'ilmadi`
          : "0 so'mlik mahsulot qisman sotuvi"
        : collectible < marketTariff
          ? `${collectible} so'mlik mahsulot qisman sotuvi`
          : finalComment;

    const toBePaid = marketIncome;
    const netToBePaid = Math.max(Number(toBePaid) || 0, 0);
    const currentPaid = Math.min(
      Math.max(Number(order.paid_amount ?? 0), 0),
      netToBePaid,
    );
    const remainingBeforeDebt = netToBePaid - currentPaid;
    const debtBeforeSale =
      marketBalanceBefore < 0 ? Math.abs(marketBalanceBefore) : 0;
    const autoPay = Math.min(remainingBeforeDebt, debtBeforeSale);
    const paidAfter = Math.min(netToBePaid, currentPaid + autoPay);
    const remainingAfter = netToBePaid - paidAfter;
    const nextStatus =
      remainingAfter === 0 && paidAfter > 0
        ? Order_status.PAID
        : paidAfter > 0
          ? Order_status.PARTLY_PAID
          : Order_status.SOLD;

    // Stable per-request dedup token so a redelivery / retry of THIS partly-sell
    // reuses the same epoch (finance dedupes it), while a re-sell after rollback
    // gets a fresh request_id → fresh epoch → re-applies. See resolveDedupEpoch.
    const dedupEpoch = this.resolveDedupEpoch(requestId);
    // sold_at is a real wall-clock timestamp (analytics reads it as a number).
    const soldAt = String(Date.now());
    // Buyurtmaga yoziladigan `sold_at` — P&L tokeni ham AYNAN shundan olinadi.
    const partlySoldAt = order.sold_at ?? soldAt;
    // E6 — commitdan keyin hamkorga qolgan qism hodisasi uchun.
    let remainderOrder: Order | null = null;

    // Atomic block: item-quantity reduction, cashbox movements (outbox enqueues)
    // and the order status flip must commit together. Previously these ran
    // outside any transaction, so a crash mid-way could move money while leaving
    // the order in WAITING — and the idempotency layer caches the failure, so it
    // never auto-recovered. A single connection can't run queries in parallel,
    // so all enqueues run sequentially here (no Promise.all).
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      const lockedOrder = await this.lockWaitingOrder(tx, id);
      // (hwTkXsGi) Ochiq so'rovlar yopiladi yoki tasdiq shu tranzaksiyada
      // yoziladi — pul yozuvlaridan OLDIN. (GykuOz8f) Tasdiqsiz xarajat —
      // `immediate` qatori ham shu yerda.
      await this.applyExtraCostApprovalsOnExecution(
        tx,
        id,
        requester,
        options,
        marketExtraCost > 0
          ? {
              action: 'partly_sell',
              amount: marketExtraCost,
              marketId: order.market_id,
              proofFiles,
              payload: { ...(dto ?? {}), extraCost, proofFileKeys: proofFiles },
              items: extraCostItemsFromPartlySell(itemMatches),
            }
          : undefined,
      );
      if (deferExtraCost) {
        // (SPEC v2 §2) E — alohida `pending` so'rov (sotilgan / qaytgan
        // miqdorlar bilan); bugungi qisman sotuvdagi E yozuvining nusxasi.
        const chargedCashboxType = actorExpenseCashbox
          ? actorExpenseCashboxType
          : null;
        const deferredLegs = this.resolveExtraCostSettlementLegs({
          extraCost,
          chargedCashboxType,
        });
        deferredApproval = await this.recordDeferredExtraCost(tx, {
          order,
          requester,
          action: 'partly_sell',
          amount: extraCost,
          proofFiles,
          dto: dto ?? {},
          items: extraCostItemsFromPartlySell(itemMatches),
          snapshot: {
            charged_cashbox_type: chargedCashboxType,
            charged_user_id: chargedCashboxType ? actorExpenseUserId : null,
            courier_id: courierCashbox ? actorCourierId : null,
            branch_id: settlementBranchId ?? null,
            market_id: order.market_id ? String(order.market_id) : null,
            legs: {
              courier: deferredLegs.courier,
              branch: deferredLegs.branch,
              market: extraCost,
            },
            chain_start_status: this.resolveSettlementStartStatus({
              hasCourier: Boolean(courierCashbox),
              branchId: settlementBranchId ?? null,
            }),
            ledger_kind: 'sell_extra_cost',
            operation_at: new Date(
              Number(partlySoldAt) || Date.now(),
            ).toISOString(),
            order_number: orderNumberOf(order.id) || null,
          },
        });
      }
      const txOrderItemRepo = tx.getRepository(OrderItem);
      const pay = (
        // `typeof this.…` bu yerda TS 5.9 da hal bo'lmaydi (metodda boshqa
        // `this` tip so'rovi qolmagach) — sinf nomi orqali, ma'nosi bir xil.
        data: Parameters<OrderLifecycleService['updateCashboxBalance']>[0],
      ): Promise<void> =>
        this.updateCashboxBalance({ ...data, dedup_epoch: dedupEpoch }, tx);

      // Persist the reduced quantities for partially-returned line items.
      for (const { item: existingItem, quantity: nextQty } of itemMatches) {
        if (nextQty < Number(existingItem.quantity)) {
          existingItem.quantity = nextQty;
          await txOrderItemRepo.save(existingItem);
        }
      }

      // ---- Market leg ----
      if (marketIncome > 0) {
        await pay({
          user_id: String(order.market_id),
          cashbox_type: Cashbox_type.FOR_MARKET,
          amount: marketIncome,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      } else if (marketExpense > 0) {
        await pay({
          user_id: String(order.market_id),
          cashbox_type: Cashbox_type.FOR_MARKET,
          amount: marketExpense,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      }

      // ---- Courier leg ----
      if (courierCashbox) {
        if (courierIncome > 0) {
          await pay({
            user_id: actorCourierId,
            cashbox_type: Cashbox_type.FOR_COURIER,
            amount: courierIncome,
            operation_type: Operation_type.INCOME,
            source_type: Source_type.SELL,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: saleComment,
          });
        } else if (courierExpense > 0) {
          await pay({
            user_id: actorCourierId,
            cashbox_type: Cashbox_type.FOR_COURIER,
            amount: courierExpense,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.SELL,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: saleComment,
          });
        }
      }

      /**
       * ---- Filial oyog'i SOTUVDA YOZILMAYDI (audit M3) ----
       *
       * Ilgari bu yerda filial kassasiga `total − courierShare − branchShare`
       * INCOME qilib yozilardi. Ayni summa kuryer kassasiga ham yozilardi, va
       * keyin manager kuryerdan naqdni qabul qilganda filialga YANA yozilardi
       * (`finance.cashbox.payment_courier`, qabul qiluvchi = BRANCH) — hech
       * qanday kompensatsiya oyog'isiz. Natijada bitta pul filial kassasida
       * ikki marta turardi: yo filial qarzi cheksiz shishardi, yo
       * "filial → MAIN" o'tkazmasi MAIN'ga mavjud bo'lmagan pulni yozardi.
       *
       * Endi ma'no bitta: BRANCH kassa qoldig'i = FILIAL JISMONAN USHLAB
       * TURGAN NAQD. U faqat kuryerdan pul qabul qilinganda ko'payadi va
       * HQ'ga topshirilganda kamayadi — ya'ni managerning sanab topshiradigan
       * pulini bildiradi. "Filial HQ'ga qancha qarz" degan savolga esa
       * `order_settlement.branch_amount` javob beradi (buyurtma boshiga bir
       * marta, qaysi bo'g'inda turganidan qat'i nazar).
       *
       * ISTISNO — menejer sotuvi: kuryer yo'q, naqd filialning o'zida
       * (`resolveManagerSaleBranchCash`). Qo'shimcha xarajatdan OLDIN
       * yoziladi. FpzBN1uK: yig'ilgan pul menejer ulushidan kam bo'lsa —
       * yetmagan qism filial kassasidan CHIQIM (kuryerdagi `courierExpense`
       * kabi), aks holda kassa «Qabul qilinishi kerak» dan ko'p ko'rinadi.
       * Qator kuryer qatoridek: manba «Sotuv», izoh boshqa oyoqlar bilan bir
       * xil (`saleComment`: «0 so'mlik mahsulot sotuvi» …), yaratuvchi —
       * sotgan menejer (2026-12-04, BeePost bilan bir xil).
       */
      if (managerBranchCash > 0 && settlementBranchId) {
        await pay({
          user_id: settlementBranchId,
          cashbox_type: Cashbox_type.BRANCH,
          amount: managerBranchCash,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      } else if (managerBranchCash < 0 && settlementBranchId) {
        await pay({
          user_id: settlementBranchId,
          cashbox_type: Cashbox_type.BRANCH,
          amount: -managerBranchCash,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.SELL,
          source_id: String(order.id),
          created_by: String(requester.id),
          comment: saleComment,
        });
      }

      if (appliedExtraCost > 0) {
        if (marketExtraCost > 0) {
          await pay({
            user_id: String(order.market_id),
            cashbox_type: Cashbox_type.FOR_MARKET,
            amount: marketExtraCost,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: finalComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
          });
        }
        await this.enqueuePostExtraCostLedger(
          tx,
          order,
          -postExtraCost,
          dedupEpoch,
        );
        if (actorExpenseCashbox) {
          await pay({
            user_id: actorExpenseUserId,
            cashbox_type: actorExpenseCashboxType,
            amount: appliedExtraCost,
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.EXTRA_COST,
            source_id: String(order.id),
            created_by: String(requester.id),
            comment: finalComment,
            proof_files: proofFiles.length ? proofFiles : undefined,
          });
        }

        // Market qoplaganda daftarga yozilmaydi (ega 2026-12-06): kompaniya
        // pulini o'zgartirmaydi — `extra-cost-ledger.ts`.
      }

      await this.updateFull(
        id,
        {
          status: nextStatus,
          to_be_paid: netToBePaid,
          paid_amount: paidAfter,
          sold_at: partlySoldAt,
          total_price: price,
          /**
           * ⚠️ Qisman sotuvda ham xarajat buyurtmaga yoziladi (audit M5).
           * Rollback xarajatni aynan shu snapshotdan qaytaradi; ilgari bu
           * yo'l uni yozmasdi — rollback eski (yoki 0) qiymatni ko'rardi.
           * (SPEC v2) Kechiktirilganda 0 — tasdiq yozadi.
           */
          extra_cost: marketExtraCost,
          post_extra_cost: postExtraCost,
          market_tariff: marketTariff,
          courier_tariff: courierTariff,
          courier_share: courierShare,
          branch_share: branchShare,
          // Kuryer sotuvida filial kassasiga oyoq yozilmaydi (audit M3) —
          // 0. Menejer sotuvida esa naqd filialda, yozilgan kirim AYNAN shu
          // yerga snapshot qilinadi va rollback uni teskari qiladi. Eski
          // buyurtmalarda bu ustun real qiymat bilan to'lgan — rollback
          // o'shani ham aynan teskari qiladi.
          branch_cashbox_amount: managerBranchCash,
          // Qisman sotuvda ham naqd oyoqlari AYNAN shu summa bilan yozildi —
          // rollback qayta hisoblamasligi uchun snapshot qilinadi
          // (`sellOrder` dagi bilan bir xil sabab).
          sale_collectible_amount: collectible,
          // Narx tushirib sotuvda asl summa — rollback shundan tiklaydi (bola
          // yo'q). Mahsuloti kamaygan sotuvda yozilmaydi: u yerda bola bor.
          ...(isPriceCutOnly
            ? { partly_sell_original_total_price: oldTotalPrice }
            : {}),
          return_requested: false,
          comment: finalComment || null,
          ...(proofFiles.length ? { proof_files: proofFiles } : {}),
        },
        { id: requester.id, roles: requester.roles, note: 'Order partly sold' },
        tx,
      );
      // (lQjt6sKP) awaiting_old_pickup → old_collected (pulga tegilmaydi).
      if (isReplacementSale) {
        await markReplacementOldItemCollected(tx, order);
      }

      // product_quantity reflects only the sold portion. updateFull's save wrote
      // the stale (pre-sale) value, so overwrite it within the same tx.
      // MOSLANGAN qatorlar yig'indisi (`soldQty`) — aynan shu sonlar
      // mahsulot qatorlariga yozildi. So'rov yig'indisi (`newQty`) emas: bitta
      // `product_id` li so'rov qatori ikki bir xil buyurtma qatoriga moslansa
      // (to'g'ridan-to'g'ri API) `product_quantity` qatorlardan ajrab qolardi.
      await tx
        .getRepository(Order)
        .update({ id: String(order.id) }, { product_quantity: soldQty });

      // Open the per-order settlement row (PENDING) inside the same tx.
      await this.recordSaleSettlement(tx, {
        order_id: String(order.id),
        courier_id: courierCashbox ? actorCourierId : null,
        branch_id: settlementBranchId,
        market_id: order.market_id ? String(order.market_id) : null,
        // Ishorali summalar + extra_cost ayirmasi — sellOrder bilan bir xil
        // (audit M8/M10).
        // ⚠️ `collectible` — kassa oyoqlari bilan AYNI summa (sellOrder'dagi
        // kabi). `price` bilan yozilsa onlayn to'langan qisman sotuv daftarda
        // kassadan farq qilardi.
        courier_amount: collectible - courierShare - extraCostLegs.courier,
        branch_amount: branchNet - extraCostLegs.branch,
        market_amount: collectible - marketTariff - marketExtraCost,
        hasCourier: Boolean(courierCashbox),
      });

      // Bekor qilingan bola buyurtma — faqat mahsulot soni kamayganda. Narx
      // tushirib sotuvda (`cancelledHolder` yo'q) hech narsa qaytmaydi.
      if (cancelledHolder) {
        const cancelledOrderRepo = tx.getRepository(Order);
        const cancelledOrderItemRepo = tx.getRepository(OrderItem);
        const cancelledTrackingRepo = tx.getRepository(OrderTracking);
        const cancelledCustodyRepo = tx.getRepository(OrderCustodyEvent);
        const cancelledOrder = await cancelledOrderRepo.save(
          cancelledOrderRepo.create({
            market_id: String(order.market_id),
            customer_id: String(order.customer_id),
            where_deliver: order.where_deliver,
            total_price: cancelledTotalPrice,
            to_be_paid: 0,
            paid_amount: 0,
            status: Order_status.CANCELLED,
            comment: 'Qisman bekor qilingan mahsulotlar',
            operator: order.operator ?? null,
            operator_id: order.operator_id ?? null,
            post_id: order.post_id ?? null,
            canceled_post_id: null,
            branch_id: cancelledBranchId,
            home_branch_id: order.home_branch_id ?? order.branch_id ?? null,
            courier_id: cancelledCourierId,
            assigned_at: cancelledCourierId
              ? (order.assigned_at ?? new Date())
              : null,
            holder_type: cancelledHolder.holder_type,
            holder_branch_id: cancelledHolder.holder_branch_id,
            holder_courier_id: cancelledHolder.holder_courier_id,
            last_handover_at: new Date(),
            last_handover_by: this.numericActorId(requester.id),
            district_id: order.district_id ?? null,
            region_id: order.region_id ?? null,
            address: order.address ?? null,
            // txmkXVBa: qo'shimcha raqam nusxasi bola buyurtmaga ham.
            extra_number: order.extra_number ?? null,
            qr_code_token: `CANCEL-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
            parent_order_id: String(order.id),
            // T8: qolgan mahsulotlar o'sha posilka — belgilar meros.
            // Qulf ostidagi qatordan — oradagi PUT eski nusxa bilan bosilmasin.
            special_categories: [
              ...(lockedOrder?.special_categories ??
                order.special_categories ??
                []),
            ],
            source: order.source,
            // 6kHnNH9j: bola ota buyurtma bandida — omborga qaytishi uchun.
            ...(this.orderWarehouse?.inheritedFields(order) ?? {}),
            product_quantity: cancelledItems.reduce(
              (sum, item) => sum + item.quantity,
              0,
            ),
            isDeleted: false,
          }),
        );
        await cancelledOrderItemRepo
          .createQueryBuilder()
          .insert()
          .values(
            cancelledItems.map((item) => ({
              order_id: cancelledOrder.id,
              product_id: item.product_id,
              product_name: item.product_name,
              quantity: item.quantity,
              ...pickReceiptColumns(item),
            })),
          )
          .execute();
        await this.custody.createTrackingEvent(
          {
            order_id: cancelledOrder.id,
            from_status: null,
            to_status: Order_status.CANCELLED,
            changed_by: String(requester.id),
            changed_by_role: this.custody.toTrackingRole(requester.roles),
            note: 'Partly-sell unsold items canceled',
          },
          cancelledTrackingRepo,
        );
        await this.custody.createCustodyEvent(
          {
            order_id: cancelledOrder.id,
            from_holder_type: null,
            to_holder_type: cancelledHolder.holder_type,
            from_branch_id: null,
            to_branch_id: cancelledHolder.holder_branch_id,
            from_courier_id: null,
            to_courier_id: cancelledHolder.holder_courier_id,
            changed_by: String(requester.id),
            changed_by_role: this.custody.toTrackingRole(requester.roles),
            note: 'Partly-sell canceled items custody assigned',
          },
          cancelledCustodyRepo,
        );
        // Ombor auditi 2026-12-12 №5: bola hook'siz yaratiladi — ombor
        // buyurtmasining qolgan qismi ombor joyida (menejer sotuvi) bo'lsa
        // darhol omborga qaytadi va bola yopiladi (qidiruv indeksidan OLDIN —
        // u yangi holatni ko'rsin).
        await this.orderWarehouse?.onPartialSaleRemainderCreated(
          cancelledOrder,
          requester,
          tx,
        );
        await this.syncOrderToSearch(cancelledOrder, tx);
        remainderOrder = cancelledOrder;
      }

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    // Post-commit: external status sync (updateFull skips it when handed an
    // external manager) — best-effort, DB/search are already consistent.
    try {
      const updated = await this.findById(id);
      const action = this.resolveSyncAction(Order_status.WAITING, nextStatus);
      if (action) {
        /**
         * E6 — hamkor sotuv hodisasida sotilgan / qolgan qismni ko'rsin
         * (aks holda kamaygan `total_price` uning uchun «nomuvofiqlik»).
         * Narx tushirib sotuvda bola yo'q: qolgan qism bo'sh, summasi 0.
         */
        const remainder = remainderOrder;
        const partialSale: PartnerPartialSale = {
          original_total_price: oldTotalPrice,
          remaining_total_price: remainder ? cancelledTotalPrice : 0,
          remaining_order_id: remainder ? String(remainder.id) : null,
          sold_items: partnerItemSplit.sold_items,
          remaining_items: remainder ? partnerItemSplit.remaining_items : [],
        };
        // Tartib: avval sotuv, keyin qolgan qismning `cancelled` hodisasi —
        // hamkor qolgan qismni sotuvdan oldin ko'rmasin.
        void this.queueExternalStatusSync(
          updated,
          action,
          Order_status.WAITING,
          nextStatus,
          { partialSale },
        )
          .then(() =>
            remainder
              ? this.queueExternalStatusSync(
                  remainder,
                  'canceled',
                  Order_status.WAITING,
                  Order_status.CANCELLED,
                  { remainderItems: partnerItemSplit.remaining_items },
                )
              : undefined,
          )
          .catch(() => undefined);
      }
    } catch {
      // External sync is best-effort.
    }

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(order.id),
      action: 'order.partly_sell',
      description: ActivityDescribeUz.orderPartlySold(
        order.id,
        price,
        oldTotalPrice,
      ),
      old_value: { status: Order_status.WAITING, total_price: oldTotalPrice },
      new_value: { status: nextStatus, total_price: price },
      ...this.custody.auditActor(requester),
      metadata: {
        market_id: order.market_id,
        courier_id: courierCashbox ? actorCourierId : null,
        cancelled_items: cancelledItems.length,
        // Narx tushirib sotuv (mahsulot soni o'zgarmagan) — jurnalda alohida.
        ...(isPriceCutOnly
          ? { price_cut_only: true, original_total_price: oldTotalPrice }
          : {}),
        // KmWO9gTA: narx jurnali (faqat dvigatel yoqilgan marketda).
        ...(marketPricing.engineActive
          ? { sale_pricing: this.salePricingAudit(marketPricing) }
          : {}),
      },
    });
    await this.logSalePriceDrift({
      order,
      pricing: marketPricing,
      requester,
      path: 'partly_sell',
    });

    // (SPEC v2 §2) Kechiktirilgan so'rov: market egasiga xabar va javobda
    // `extra_cost_request` (HECH QACHON 202).
    if (deferredApproval) {
      const extraCostRequest =
        await this.deferredExtraCostResponse(deferredApproval);
      await this.notifyDeferredExtraCostRequested(
        deferredApproval,
        order,
        extraCostRequest.items,
      );
      return successRes(
        { extra_cost_request: extraCostRequest },
        200,
        'Order qisman sotildi',
      );
    }

    return successRes({}, 200, 'Order qisman sotildi');
  }

  async update(
    id: string,
    dto: {
      market_id?: string;
      customer_id?: string;
      where_deliver?: Where_deliver;
      total_price?: number;
      market_tariff?: number | null;
      courier_tariff?: number | null;
      courier_share?: number | null;
      branch_share?: number | null;
      branch_cashbox_amount?: number | null;
      /** Sotuvda mijozdan yig'ilgan naqd (snapshot) — rollback shunga tayanadi. */
      sale_collectible_amount?: number | null;
      /** T0UGh8bL: sotuvda marketga to'g'ridan-to'g'ri berilgan naqd (snapshot). */
      sale_market_paid_amount?: number | null;
      to_be_paid?: number;
      paid_amount?: number;
      status?: Order_status;
      return_requested?: boolean;
      comment?: string | null;
      operator?: string | null;
      post_id?: string | null;
      canceled_post_id?: string | null;
      sold_at?: string | null;
      branch_id?: string | null;
      current_batch_id?: string | null;
      courier_id?: string | null;
      assigned_at?: string | Date | null;
      return_reason?: string | null;
      district_id?: string | null;
      region_id?: string | null;
      address?: string | null;
      qr_code_token?: string | null;
      external_id?: string | null;
      source?: Order_source;
      items?: Array<{
        product_id?: string | null;
        product_name?: string | null;
        quantity?: number;
      }>;
    },
    requester?: { id?: string; roles?: string[]; note?: string | null },
  ) {
    return this.updateFull(id, dto, requester);
  }

  /**
   * PATCH /orders/:id va /:id/full — FAQAT `order.update_from_api` RPC ning
   * (gateway HTTP tahrir yo'li) xizmat qatlamidagi qoidasi (fix3 C6; M11,
   * CODE-03). Gateway bilan AYNI, himoya chuqurligi uchun:
   *
   *  1. PATCH faqat SA/ADMIN/REGISTRATOR uchun — boshqa rollar 403;
   *  2. `status`, `market_id`, `to_be_paid`, `paid_amount` va hayot sikli /
   *     snapshot maydonlari — HECH KIMGA (superadmin ham), 400: holat faqat
   *     sotish, bekor qilish va qaytarish amallari orqali o'zgaradi;
   *  3. `post_id`, `customer_id`, `qr_code_token`, `source` — faqat
   *     SUPERADMIN, aks holda 403;
   *  4. REGISTRATOR — faqat o'z filiali doirasidagi buyurtma (403).
   *
   * ⚠️ Ichki oqimlar bu metodga KELMAYDI (fix3b): filial dispatch, logistika
   * va finance `writeOrderPayment` `order.update` / `order.update_full` /
   * `order.update_normalized` orqali to'g'ridan-to'g'ri `updateFull` ga
   * boradi. Shuning uchun so'rovchisiz chaqiruv bu yerda TIZIM chaqiruvi
   * EMAS, balki noto'g'ri chaqiruv — FAIL-CLOSED 403 (qoidalarni chetlab
   * o'tadigan yo'l qolmasin).
   */
  async updateFromApi(
    id: string,
    dto: Record<string, unknown>,
    requester?: { id?: string; roles?: string[]; note?: string | null },
  ) {
    type UpdateFullDto = Parameters<OrderLifecycleService['updateFull']>[1];
    const requesterId = String(requester?.id ?? '').trim();
    if (!requesterId) {
      this.forbidden(
        "So'rovchi aniqlanmadi — buyurtmani tahrirlashga ruxsat yo'q",
      );
    }

    const isSuperAdmin = this.hasRole(requester, Roles.SUPERADMIN);
    const isAdmin = this.hasRole(requester, Roles.ADMIN);
    const isRegistrator = this.hasRole(requester, Roles.REGISTRATOR);
    // fix #2: menejer ham tahrirlay oladi (registrator kabi). Filial doirasi
    // (`assertOrderInRequesterBranchScope`, pastda) va tijorat/yetkazish
    // maydonlarining o'zgarmasligi (`updateFull`) menejerga ham qo'llanadi.
    const isManager = this.hasRole(requester, Roles.MANAGER);
    if (!isSuperAdmin && !isAdmin && !isRegistrator && !isManager) {
      this.forbidden("Buyurtmani tahrirlashga ruxsat yo'q");
    }

    const forbidden = presentFields(dto, API_UPDATE_FORBIDDEN_FIELDS);
    if (forbidden.length) {
      this.badRequest(
        `Bu maydonlarni PATCH orqali o'zgartirib bo'lmaydi: ${forbidden.join(', ')}. ` +
          "Holat sotish, bekor qilish va qaytarish amallari orqali o'zgaradi",
      );
    }

    if (!isSuperAdmin) {
      const superadminOnly = presentFields(
        dto,
        API_UPDATE_SUPERADMIN_ONLY_FIELDS,
      );
      if (superadminOnly.length) {
        this.forbidden(
          `Bu maydonlarni faqat superadmin o'zgartira oladi: ${superadminOnly.join(', ')}`,
        );
      }
    }
    if (!isSuperAdmin && !isAdmin) {
      const order = await this.findById(id);
      await this.assertOrderInRequesterBranchScope(
        requester,
        order,
        "Bu buyurtma sizning filialingizga tegishli emas — uni o'zgartira olmaysiz",
      );
    }

    return this.updateFull(id, dto, requester);
  }

  /**
   * T6-BE-3 — `order.payment_reversal.apply`: superadmin marketga to'lovni
   * qaytargan / summasini tuzatgan, finance fon sinxroni (`revertPayment
   * FromOrders`, eng YANGI to'langan buyurtmadan) buyurtmaning
   * `paid_amount` ini kamaytiradi: PAID → PARTLY_PAID / SOLD, PARTLY_PAID →
   * SOLD (`ORDER_PAYMENT_REVERSAL_EXTRA_TRANSITIONS` — faqat shu yo'l).
   *
   * Pulga TEGMAYDI (sold-holat ichida qoladi — `enqueueFinanceOnStatusChange`
   * hech narsa yozmaydi). CLOSED / boshqa holatdagi buyurtma — o'zgarishsiz
   * (`skipped`). Qiymatlar mutlaq (`paid_amount`, `status`), shu bois qayta
   * yetkazish xavfsiz.
   */
  async applyPaymentReversal(data: {
    order_id?: string | number;
    paid_amount?: number | string;
    status?: Order_status | string;
  }) {
    const orderId = String(data?.order_id ?? '').trim();
    if (!/^\d+$/.test(orderId)) {
      this.badRequest("order_id noto'g'ri");
    }
    const status = String(data?.status ?? '') as Order_status;
    if (status !== Order_status.PARTLY_PAID && status !== Order_status.SOLD) {
      this.badRequest("status: partly_paid yoki sold bo'lishi kerak");
    }
    const paidAmount = Math.round(Number(data?.paid_amount ?? NaN) * 100) / 100;
    if (!Number.isFinite(paidAmount) || paidAmount < 0) {
      this.badRequest("paid_amount noto'g'ri");
    }
    const order = await this.findById(orderId);
    if (
      order.status !== Order_status.PAID &&
      order.status !== Order_status.PARTLY_PAID &&
      order.status !== status
    ) {
      return successRes(
        { order_id: orderId, skipped: true, status: order.status },
        200,
        "Buyurtma to'langan holatda emas — o'zgartirilmadi",
      );
    }
    await this.updateFull(
      orderId,
      { paid_amount: paidAmount, status },
      undefined,
      undefined,
      { paymentReversal: true, suppressExternalSync: true },
    );
    return successRes(
      { order_id: orderId, skipped: false, status, paid_amount: paidAmount },
      200,
      "Buyurtma to'lovi qaytarildi",
    );
  }

  /**
   * Pochtani boshqa filialga o'tkazish (branch-service `reassignPostToBranch`)
   * har bir buyurtmani alohida yozadi — shu orada filial pochtani qabul qilishi
   * mumkin. Buyurtma hali yo'lda, kuryersiz, «kelmadi» belgisisiz va eski yoki
   * yangi filialda bo'lsagina o'zgaradi; aks holda 409 — qabul qilingan
   * buyurtma boshqa filialga (va keyin sotuv puli o'sha kassaga) yozilmaydi,
   * chaqiruvchi o'tkazishni qaytaradi.
   */
  private assertPostBranchReassignable(
    order: Order,
    reassign?: {
      from_branch_id?: string | null;
      to_branch_id?: string | null;
    } | null,
  ): void {
    if (!reassign) return;
    const hasCourier = (value: unknown) => {
      const text =
        typeof value === 'string' || typeof value === 'number'
          ? String(value).trim()
          : '';
      return text !== '' && !/^0+$/.test(text);
    };
    const holder = String(order.holder_branch_id ?? order.branch_id ?? '');
    const allowed = [reassign.from_branch_id, reassign.to_branch_id].map(
      (branchId) => String(branchId ?? ''),
    );
    if (
      order.status !== Order_status.ON_THE_ROAD ||
      hasCourier(order.courier_id) ||
      hasCourier(order.holder_courier_id) ||
      order.return_requested === true ||
      !holder ||
      !allowed.includes(holder)
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} holati o'zgardi (filial qabul qilgan bo'lishi mumkin) — pochta boshqa filialga o'tkazilmadi`,
        reason: 'post_branch_reassign_conflict',
      });
    }
  }

  /**
   * HQ bekor pochta amali (logistics: qabul yoki «Filialga qaytarish») har
   * buyurtmani alohida yozadi — shu orada boshqa xodim uni qabul qilgan yoki
   * qaytargan bo'lishi mumkin. Buyurtma hali o'sha pochtada kutayotgan
   * (CANCELLED_SENT) bo'lsagina o'zgaradi; aks holda 409 — qabul qilingan
   * buyurtma filialga, qaytarilgani HQ ga qayta yozilmaydi.
   */
  private assertCanceledPostUnchanged(
    order: Order,
    guard?: { post_id?: string | null } | null,
  ): void {
    const expectedPostId = String(guard?.post_id ?? '').trim();
    if (!expectedPostId) return;
    if (
      order.status !== Order_status.CANCELLED_SENT ||
      String(order.canceled_post_id ?? '').trim() !== expectedPostId
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} holati o'zgardi (boshqa xodim qabul qilgan yoki qaytargan bo'lishi mumkin) — sahifani yangilang`,
        reason: 'canceled_post_conflict',
      });
    }
  }

  /**
   * Bekor buyurtmani qaytarish pochtasiga solish (logistics
   * `sendCanceledOrders`): ro'yxat qulfsiz o'qilgan. Yoziladi faqat buyurtma
   * hali o'qilgan holatda, o'sha qaytish pochtasida (yoki pochtasiz) va o'sha
   * ushlovchida bo'lsa — aks holda 409: HQ shu orada qabul qilgani yoki
   * hamkasbi boshqa pochtaga solgani qayta «yo'lda» bo'lib qolmaydi.
   */
  private assertCanceledSendUnchanged(
    order: Order,
    guard?: CanceledSendGuard | null,
  ): void {
    if (!guard) return;
    const same = (actual?: string | null, expected?: string | null) =>
      String(actual ?? '').trim() === String(expected ?? '').trim();
    if (
      !same(order.status, guard.status) ||
      !same(order.canceled_post_id, guard.canceled_post_id) ||
      !same(order.holder_type, guard.holder_type) ||
      !same(order.holder_courier_id, guard.holder_courier_id) ||
      !same(order.holder_branch_id, guard.holder_branch_id)
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} shu orada o'zgardi (boshqa xodim jo'natgan yoki qabul qilgan) — ro'yxatni yangilang`,
        reason: CANCELED_SEND_CONFLICT_REASON,
      });
    }
  }

  /**
   * CY4FfGex «Tezkor qabul»: logistics buyurtmani qulfsiz o'qib «Bekor ·
   * filialda» (yoki ega 2026-12-21: «Bekor · kuryerda») deb topgan. Yoziladi
   * faqat hali o'sha holatda bo'lsa: bekor, qaytish pochtasida emas, holder —
   * aynan o'sha filial (`from_branch_id`) yoki aynan o'sha kuryer
   * (`from_courier_id`). Aks holda 409 — shu orada filial / kuryer pochtaga
   * solgan, boshqa xodim qabul qilgan yoki marketga topshirilgan buyurtma HQ
   * ga qayta yozilmaydi.
   */
  private assertHqCancelledReceivable(
    order: Order,
    marker?: HqCancelledReceiveMarker | null,
  ): void {
    if (!marker) return;
    const expectedCourierId = String(marker.from_courier_id ?? '').trim();
    const expectedBranchId = String(marker.from_branch_id ?? '').trim();
    const holderMatches = expectedCourierId
      ? order.holder_type === OrderHolderType.COURIER
        ? String(order.holder_courier_id ?? '').trim() === expectedCourierId
        : // Eski qator (holder yozilmagan) — kuryer `courier_id` da.
          !order.holder_type &&
          String(order.courier_id ?? '').trim() === expectedCourierId
      : !!expectedBranchId &&
        order.holder_type === OrderHolderType.BRANCH &&
        String(order.holder_branch_id ?? '').trim() === expectedBranchId;
    if (
      !holderMatches ||
      order.status !== Order_status.CANCELLED ||
      String(order.canceled_post_id ?? '').trim() !== ''
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} holati o'zgardi (qabul qilingan yoki pochtaga solingan bo'lishi mumkin) — qayta skanerlang`,
        reason: HQ_CANCELLED_RECEIVE_CONFLICT_REASON,
      });
    }
  }

  /**
   * Kuryer «Bu buyurtma kelmagan» (logistics `requestCourierOrderReturn`):
   * buyurtma hali shu pochtada yo'lda va so'rovsiz bo'lsagina belgilanadi —
   * shu orada qabul qilingan (WAITING) posilka qaytarish ro'yxatiga tushmasin
   * (aks holda tasdiq kuryer qo'lidagi posilkani olib qo'yardi). Aks holda 409.
   * Filial menejeri (`branch_return_request`, o'tkazma pochtasi) — xuddi shu
   * tekshiruv: shu orada filial qabul qilgan posilka HQ ga qaytarilmasin.
   */
  private assertCourierReturnRequestable(
    order: Order,
    marker?: { post_id?: string | null } | null,
  ): void {
    const expectedPostId = String(marker?.post_id ?? '').trim();
    if (!expectedPostId) return;
    if (
      order.status !== Order_status.ON_THE_ROAD ||
      String(order.post_id ?? '').trim() !== expectedPostId ||
      order.return_requested === true
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} holati o'zgardi (qabul qilingan yoki so'rov allaqachon yuborilgan) — sahifani yangilang`,
        reason: 'courier_return_request_conflict',
      });
    }
  }

  /**
   * «Qaytarish» tasdig'i / radi (logistics `approveReturnRequests` /
   * `rejectReturnRequests`): logistics buyurtmani qulfsiz o'qigan — u hali
   * o'sha so'rov holatida bo'lsagina yoziladi: belgi turibdi, pochta va
   * holat o'qilgandek, egasi — kuryer (`courier`) yoki kuryersiz filial
   * o'tkazmasi (`branch_transfer`). Aks holda 409
   * `return_request_review_conflict`: shu orada filial qabul qilgan posilka
   * HQ ga, HQ qaytargani filialga yozilmaydi.
   */
  private assertReturnRequestUnderReview(
    order: Order,
    review?: {
      post_id?: string | null;
      status?: string | null;
      source?: string | null;
    } | null,
  ): void {
    if (!review) return;
    const hasCourierRef = (value: string | null | undefined) => {
      const id = String(value ?? '').trim();
      return !!id && id !== '0';
    };
    const holderMatches =
      review.source === 'branch_transfer'
        ? order.holder_type === OrderHolderType.BRANCH &&
          !hasCourierRef(order.courier_id) &&
          !hasCourierRef(order.holder_courier_id)
        : order.holder_type === OrderHolderType.COURIER;
    const expectedStatus = String(review.status ?? '').trim();
    if (
      order.return_requested !== true ||
      String(order.post_id ?? '').trim() !==
        String(review.post_id ?? '').trim() ||
      (expectedStatus && String(order.status) !== expectedStatus) ||
      !holderMatches
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} qaytarish so'rovi shu orada o'zgardi (qabul qilingan yoki ko'rib chiqilgan) — sahifani yangilang`,
        reason: RETURN_REQUEST_REVIEW_CONFLICT_REASON,
      });
    }
  }

  /**
   * Pochta qabuli (logistics `receivePost`): buyurtma ro'yxati qulfsiz
   * o'qilgan — buyurtma hali shu pochtada va o'qilgan holatida bo'lsagina
   * yoziladi. Aks holda 409 `post_receive_conflict`: shu orada HQ «Qaytarish»
   * tasdig'i HQ omboriga olgan buyurtma filialga qayta yozilmaydi.
   */
  private assertPostReceiveUnchanged(
    order: Order,
    guard?: { post_id?: string | null; status?: string | null } | null,
  ): void {
    const expectedPostId = String(guard?.post_id ?? '').trim();
    if (!expectedPostId) return;
    const expectedStatus = String(guard?.status ?? '').trim();
    if (
      String(order.post_id ?? '').trim() !== expectedPostId ||
      (expectedStatus && String(order.status) !== expectedStatus)
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} shu orada pochtadan chiqdi yoki holati o'zgardi — sahifani yangilang`,
        reason: POST_RECEIVE_CONFLICT_REASON,
      });
    }
  }

  /**
   * COURIER-SCAN — kuryer skani (logistics `scan-assign`): buyurtma hali
   * o'qilgan holatda, o'sha pochtada va o'sha kuryerda (yoki kuryersiz)
   * bo'lsin. Aks holda 409 `courier_scan_conflict` — ikki kuryer bir vaqtda
   * skanlasa yoki skan bilan filial qabuli to'qnashsa, faqat birinchisi
   * yozadi (qulfsiz va qulf ostida tekshiriladi).
   */
  private assertCourierScanUnchanged(
    order: Order,
    guard?: {
      status?: string | null;
      post_id?: string | null;
      courier_id?: string | null;
      /** Berilmasa — `courier_id` bilan bir xil kutiladi. */
      holder_courier_id?: string | null;
    } | null,
  ): void {
    if (!guard) return;
    const expectedStatus = String(guard.status ?? '').trim();
    const expectedPostId = String(guard.post_id ?? '').trim();
    const expectedCourierId = String(guard.courier_id ?? '').trim();
    const expectedHolderId = String(
      guard.holder_courier_id ?? expectedCourierId,
    ).trim();
    const holderCourierId = String(order.holder_courier_id ?? '').trim();
    if (
      (expectedStatus && String(order.status) !== expectedStatus) ||
      String(order.post_id ?? '').trim() !== expectedPostId ||
      String(order.courier_id ?? '').trim() !== expectedCourierId ||
      (holderCourierId && holderCourierId !== expectedHolderId)
    ) {
      throw new RpcException({
        statusCode: 409,
        message: `Buyurtma ${formatOrderRef(order.id)} shu orada boshqa kuryerga o'tdi yoki holati o'zgardi — qayta skanerlang`,
        reason: COURIER_SCAN_CONFLICT_REASON,
      });
    }
  }

  /**
   * Bir xil o'zgarishni ko'p buyurtmaga qo'llash — bitta RMQ so'rovi
   * (logistics bekor pochta qabuli / «kelmadi» qaytarishi). Har buyurtma
   * AYNAN `updateFull` orqali, o'z tranzaksiyasi va qulf/tekshiruvi bilan
   * yoziladi; biri xato bersa qolganlari to'xtamaydi — natija har buyurtmaga
   * alohida (`ok` yoki `error` — `statusCode` / `reason`, yakka
   * `order.update` xatosi bilan bir xil shakl). Filial nomi / kuryer ismi
   * to'plamda bir marta so'raladi.
   */
  /**
   * To'plam yozuvi faqat bekor pochta oqimlarida (qabul, qabul qilinmadi,
   * jo'natish): ular uchun eski yo'l bilan tenglik testi bor
   * (`order-batch-write.pg.spec.ts`).
   */
  private canBatchUpdate(
    dto: Parameters<OrderLifecycleService['updateFull']>[1],
    requester: Parameters<OrderLifecycleService['updateFull']>[2],
  ): boolean {
    if (dto.items) return false;
    return Boolean(
      String(requester?.canceled_post_guard?.post_id ?? '').trim() ||
      requester?.canceled_send_guard,
    );
  }

  /**
   * Hamma buyurtma bitta tranzaksiyada: bitta qulf, bitta yuklash, `updateFull`
   * xotirada, keyin bitta UPDATE va ko'p qatorli INSERT'lar. Buyurtmaning aniq
   * radi (409 / 400 / 404) — faqat o'sha buyurtma; kutilmagan holat — to'plam
   * bekor, chaqiruvchi hammasini eski yo'l bilan yozadi. Ombordan
   * yuboriladigan (`WAREHOUSE`) buyurtmalar eski yo'lda — ombor hook'i DB
   * bilan o'zi ishlaydi.
   */
  private async updateFullBatch(
    ids: string[],
    dto: Parameters<OrderLifecycleService['updateFull']>[1],
    requesterFor: (
      id: string,
    ) => Parameters<OrderLifecycleService['updateFull']>[2],
    results: UpdateManyResult[],
    fail: (index: number, id: string, error: unknown) => void,
  ): Promise<{ legacy: Array<{ id: string; index: number }>; note: string }> {
    const legacy: Array<{ id: string; index: number }> = [];
    const startedAt = Date.now();
    let loadedAt = startedAt;
    let computedAt = startedAt;
    let rejected = 0;
    let scope: OrderBatchWriteScope | null = null;
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const manager = queryRunner.manager;
      const repo = manager.getRepository(Order);
      // Bitta qulf (id tartibida), keyin `findById` shaklida bitta yuklash.
      await repo.find({
        select: { id: true },
        where: { id: In(ids), isDeleted: false },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const rows = await repo.find({
        where: { id: In(ids), isDeleted: false },
        relations: { items: true, branch: true },
      });
      const warehouse = new Set(
        rows
          .filter((row) => row.fulfillment_source === 'WAREHOUSE')
          .map((row) => String(row.id)),
      );
      scope = new OrderBatchWriteScope(
        manager,
        rows.filter((row) => !warehouse.has(String(row.id))),
      );
      loadedAt = Date.now();
      for (let index = 0; index < ids.length; index += 1) {
        const id = ids[index];
        if (warehouse.has(id)) {
          legacy.push({ id, index });
          continue;
        }
        if (!scope.has(id)) {
          try {
            this.notFound(`Buyurtma ${formatOrderRef(id)} topilmadi`);
          } catch (error) {
            fail(index, id, error);
            rejected += 1;
          }
          continue;
        }
        scope.begin(id);
        try {
          const batchScope = scope;
          await orderBatchWrite.run({ scope: batchScope, id }, () =>
            this.updateFull(id, { ...dto }, requesterFor(id)),
          );
          scope.commit(id);
          results[index] = { id, ok: true };
        } catch (error) {
          scope.discard(id);
          // Kutilmagan xato (to'plam mexanizmi) — hammasi eski yo'lga.
          if (!(error instanceof RpcException)) throw error;
          fail(index, id, error);
          rejected += 1;
        }
      }
      computedAt = Date.now();
      await scope.flush((activityManager, inputs) =>
        this.activityLog.logManyWithin(activityManager, inputs),
      );
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
    scope.runAfterCommit();
    const writtenAt = Date.now();
    return {
      legacy,
      note:
        `${scope.writtenCount} ta yozildi, ${rejected} ta rad ` +
        `(yuklash ${loadedAt - startedAt}, hisoblash ${computedAt - loadedAt}, ` +
        `yozish ${writtenAt - computedAt} ms)`,
    };
  }

  async updateFullMany(
    ids: unknown,
    dto: Parameters<OrderLifecycleService['updateFull']>[1],
    requester?: Parameters<OrderLifecycleService['updateFull']>[2],
    /**
     * Buyurtmaga xos tekshiruv — bekor jo'natishda har buyurtma o'qilgan
     * holati bilan (`canceled_send_guard`), qolgani umumiy `requester`.
     */
    perOrder?: Record<
      string,
      { canceled_send_guard?: CanceledSendGuard | null } | null | undefined
    > | null,
  ): Promise<{ results: UpdateManyResult[] }> {
    const requesterFor = (id: string) => {
      const own = perOrder?.[id]?.canceled_send_guard;
      return own ? { ...requester, canceled_send_guard: own } : requester;
    };
    const unique = [
      ...new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    ];
    if (!unique.length) {
      this.badRequest("Yangilanadigan buyurtmalar ro'yxati bo'sh");
    }
    if (unique.length > UPDATE_MANY_MAX_ORDERS) {
      this.badRequest(
        `Bir so'rovda ko'pi bilan ${UPDATE_MANY_MAX_ORDERS} ta buyurtma yangilanadi`,
      );
    }
    const results = new Array<UpdateManyResult>(unique.length);
    const fail = (index: number, id: string, error: unknown) => {
      if (!(error instanceof RpcException)) {
        // Yakka yo'lda executeAndAck Sentry'ga yuborardi.
        captureException(error, {
          rmq_pattern: 'order.update_many',
          order_id: id,
        });
      }
      results[index] = { id, ok: false, error: toUpdateError(error) };
    };
    // Staging o'lchovi (2026-12-22, 150 ta — 11,9 s, 10,6 s shu yerda):
    // to'plam vaqti logda bo'lsin — qaysi qismi sekinligi ko'rinadi.
    const startedAt = Date.now();
    let pending = unique.map((id, index) => ({ id, index }));
    let batchNote: string | null = null;
    let slowestMs = -1;
    let slowestId = '';
    await trackingLookupMemo.run(new Map(), async () => {
      if (this.canBatchUpdate(dto, requesterFor(unique[0]))) {
        try {
          const batch = await this.updateFullBatch(
            unique,
            dto,
            requesterFor,
            results,
            fail,
          );
          pending = batch.legacy;
          batchNote = batch.note;
        } catch (error) {
          results.fill(undefined as unknown as UpdateManyResult);
          this.logger.warn(
            `order.update_many: to'plam yozilmadi (${unique.length} ta) — har biri alohida: ${
              error instanceof Error ? error.message : 'unknown'
            }`,
          );
          if (
            !(error instanceof OrderBatchUnsupportedError) &&
            !(error instanceof RpcException)
          ) {
            captureException(error, { rmq_pattern: 'order.update_many' });
          }
        }
      }
      let next = 0;
      await Promise.all(
        Array.from(
          { length: Math.min(UPDATE_MANY_CONCURRENCY, pending.length) },
          async () => {
            while (next < pending.length) {
              const { id, index } = pending[next++];
              const orderStartedAt = Date.now();
              try {
                // Har buyurtma o'z nusxasi bilan: `updateFull` dto'ni o'zgartirmaydi,
                // lekin to'plamdagi buyurtmalar bir-biriga ta'sir qilmasin.
                await this.updateFull(id, { ...dto }, requesterFor(id));
                results[index] = { id, ok: true };
              } catch (error) {
                fail(index, id, error);
              }
              const orderMs = Date.now() - orderStartedAt;
              if (orderMs > slowestMs) {
                slowestMs = orderMs;
                slowestId = id;
              }
            }
          },
        ),
      );
    });
    const failed = results.filter((row) => !row.ok).length;
    const totalMs = Date.now() - startedAt;
    const lanes = Math.min(UPDATE_MANY_CONCURRENCY, pending.length);
    this.logger.log(
      `order.update_many: ${unique.length} ta, jami ${totalMs} ms` +
        (batchNote ? `; to'plam: ${batchNote}` : '') +
        (pending.length
          ? `; alohida ${pending.length} ta (${lanes} yo'lak, o'rtacha ${Math.round((totalMs * lanes) / pending.length)} ms/ta), ` +
            `eng sekini ${formatOrderRef(slowestId)} — ${Math.max(slowestMs, 0)} ms`
          : ''),
    );
    if (failed) {
      this.logger.warn(
        `order.update_many: ${unique.length} tadan ${failed} tasi yozilmadi`,
      );
    }
    return { results };
  }

  /** `updateFull` jurnal yozuvi — yakka yo'l va to'plam yozuvi uchun bitta. */
  private updateFullActivity(
    orderId: string,
    dto: Parameters<OrderLifecycleService['updateFull']>[1],
    previousValues: Record<string, unknown>,
    oldStatus: Order_status,
    newStatus: Order_status,
    requester: Parameters<OrderLifecycleService['updateFull']>[2],
  ): ActivityLogInput {
    const { items, proof_files, ...scalarChanges } = dto;
    const changeSet: Record<string, unknown> = { ...scalarChanges };
    // BE-135: chekdagi yetkazish — `select: false`, ESKI qiymati noma'lum;
    // jurnalda «null → summa» degan yolg'on qator chiqmasin (izi — `note` da).
    delete changeSet.customer_delivery_price;
    if (items) changeSet.items_count = items.length;
    if (typeof proof_files !== 'undefined')
      changeSet.proof_files_count = proof_files?.length ?? 0;
    const before: Record<string, unknown> = {
      ...previousValues,
      ...(oldStatus !== newStatus ? { status: oldStatus } : {}),
    };
    return {
      entity_type: 'Order',
      entity_id: String(orderId),
      action:
        oldStatus !== newStatus
          ? ActivityAction.STATUS_CHANGE
          : ActivityAction.UPDATED,
      old_value: Object.keys(before).length ? before : null,
      new_value: changeSet,
      ...this.custody.auditActor(requester),
      metadata: requester?.note ? { note: requester.note } : null,
      description:
        oldStatus !== newStatus
          ? ActivityDescribeUz.orderStatusChanged(orderId, oldStatus, newStatus)
          : ActivityDescribeUz.orderUpdated(orderId),
    };
  }

  async updateFull(
    id: string,
    dto: {
      market_id?: string;
      customer_id?: string;
      where_deliver?: Where_deliver;
      total_price?: number;
      market_tariff?: number | null;
      courier_tariff?: number | null;
      courier_share?: number | null;
      branch_share?: number | null;
      branch_cashbox_amount?: number | null;
      /** Sotuvda mijozdan yig'ilgan naqd (snapshot) — rollback shunga tayanadi. */
      sale_collectible_amount?: number | null;
      /** T0UGh8bL: sotuvda marketga to'g'ridan-to'g'ri berilgan naqd (snapshot). */
      sale_market_paid_amount?: number | null;
      /** Narx tushirib qisman sotuvdan oldingi summa — rollback shundan tiklaydi. */
      partly_sell_original_total_price?: number | null;
      to_be_paid?: number;
      paid_amount?: number;
      /** Kuryer yozgan qo'shimcha xarajat — buyurtmada saqlanadi. */
      extra_cost?: number;
      post_extra_cost?: number;
      /**
       * Mijoz oldindan to'lagan qism. Faqat ichki chaqiruvlar (hamkor
       * posilkasini yangilash) — HTTP PATCH'da taqiqlangan.
       */
      paid_online_amount?: number;
      status?: Order_status;
      return_requested?: boolean;
      comment?: string | null;
      operator?: string | null;
      post_id?: string | null;
      canceled_post_id?: string | null;
      sold_at?: string | null;
      branch_id?: string | null;
      current_batch_id?: string | null;
      courier_id?: string | null;
      assigned_at?: string | Date | null;
      return_reason?: string | null;
      district_id?: string | null;
      region_id?: string | null;
      address?: string | null;
      qr_code_token?: string | null;
      external_id?: string | null;
      source?: Order_source;
      proof_files?: string[] | null;
      /** BE-135: chekdagi yetkazish — faqat hamkor yangilashi, pulga kirmaydi. */
      customer_delivery_price?: number | null;
      items?: Array<
        {
          product_id?: string | null;
          product_name?: string | null;
          quantity?: number;
        } & Partial<ReceiptItemColumns>
      >;
    },
    requester?: {
      id?: string;
      roles?: string[];
      note?: string | null;
      // Internal callers that already emit their own domain audit event
      // (sell/cancel/rollback) set this to false to avoid a duplicate
      // generic UPDATED row. Public edits leave it unset → audited.
      audit?: boolean;
      /**
       * o10nrbkB (BG5) — bekor pochta qabulida (logistics
       * `receiveCanceledPost`) pochtaning HAQIQIY jo'natuvchisi:
       * `post.courier_id`, uning filialdagi roli va filiali. Faqat tracking
       * manbasi va qabul custody hodisasi uchun — holder/pul hisobi
       * o'zgarmaydi.
       */
      canceled_post_sender?: {
        user_id?: string | null;
        role?: string | null;
        branch_id?: string | null;
      } | null;
      /**
       * Jo'natilgan pochta boshqa filialga o'tkazildi (branch-service
       * `reassignPostToBranch`). Holat o'zgarmaydi (yo'lda), shuning uchun
       * status tracking'i yozilmaydi — tarixda «o'tkazildi» qatori shundan.
       */
      post_branch_reassign?: {
        post_id?: string | null;
        from_branch_id?: string | null;
        from_branch_name?: string | null;
        to_branch_id?: string | null;
        to_branch_name?: string | null;
      } | null;
      /**
       * HQ bekor pochta amali (logistics `receiveCanceledPost` HQ qabuli va
       * `returnCanceledOrdersToSender`): buyurtma hali shu pochtada bo'lsin.
       */
      canceled_post_guard?: { post_id?: string | null } | null;
      /** Bekor buyurtmani jo'natish (logistics `sendCanceledOrders`). */
      canceled_send_guard?: CanceledSendGuard | null;
      /**
       * CY4FfGex «Rad etilgan → Tezkor qabul» (logistics
       * `hqScanReceiveCanceledOrder`): pochtasiz «Bekor · filialda» buyurtmani
       * HQ qabul qiladi. Holat o'zgarmaydi (`cancelled`) — buyurtma qulf
       * ostida hali shu filialda bekor turgan bo'lsin (aks holda 409
       * `hq_cancelled_receive_conflict`); tarixdagi «HQ … filialidan skaner
       * bilan qabul qildi» qatori va Markaziy ombor qaytishi shundan.
       */
      hq_cancelled_receive?: HqCancelledReceiveMarker | null;
      /**
       * Ega 2026-12-26 — faqat `rollbackOrderToWaiting` (`parcel_place: hq`):
       * holat «Bekor»ga yozilayotgan o'sha yozuvda egalik HQ'ga o'tdi. Tarix
       * qatori (`rollback_parcel_marked_hq`) va custody izohi shundan.
       */
      rollback_parcel_hq?: boolean | null;
      /**
       * HQ «Filialga qaytarish»: holat o'zgarmaydi (`cancelled (sent)`),
       * shuning uchun tarixdagi «HQ filialga qaytardi» qatori shundan.
       */
      canceled_post_return?: {
        post_id?: string | null;
        return_post_id?: string | null;
        to_branch_id?: string | null;
        to_branch_name?: string | null;
      } | null;
      /**
       * Ega 2026-12-20: bekor pochtada qabul qilinmadi — buyurtma jo'natuvchi
       * (kuryer yoki filial) ro'yxatiga qaytadi (`cancelled (sent) →
       * cancelled`). Bu QABUL emas: tarix qatori va `cancel_unreceived` shundan.
       */
      canceled_post_unreceived?: CanceledPostUnreceived | null;
      /**
       * Kuryer «Bu buyurtma kelmagan» — qaytarish so'rovi: holat o'zgarmaydi
       * (`on the road`), tarixdagi qator va qulf ostidagi tekshiruv shundan.
       */
      courier_return_request?: { post_id?: string | null } | null;
      /**
       * Filial menejeri «Bu buyurtma kelmagan» (HQ → filial o'tkazma
       * pochtasi) — kuryerniki bilan bir xil, tarixda alohida qator.
       */
      branch_return_request?: { post_id?: string | null } | null;
      /**
       * «Qaytarish» tasdig'i / radi (logistics): buyurtma hali o'qilgan so'rov
       * holatida bo'lsin (qulf ostida, aks holda 409). `branch_transfer`
       * tasdig'i — `on the road → received` ruxsati (HQ omboriga, qayta
       * jo'natish uchun). Hodisa 2026-12-12: `courier` tasdig'i yangi
       * ushlovchi HQ bo'lsa — `waiting / on the road → received` (HQ
       * viloyatining yangi pochtasiga).
       */
      return_request_review?: {
        post_id?: string | null;
        status?: string | null;
        source?: 'courier' | 'branch_transfer' | null;
      } | null;
      /**
       * Ega talabi 2026-12-04 — kuryer pochtasida topilmagan buyurtma
       * kuryerda «Kutilmoqda» qoladi (`on the road → waiting` +
       * `return_requested`): tarix qatori `courier_return_requested`.
       * `post_receive` — pochta qabulida belgilanmay qoldi;
       * `not_arrived` — kuryer alohida «Bu buyurtma kelmagan» dedi.
       */
      courier_return_hold?: {
        post_id?: string | null;
        source?: 'post_receive' | 'not_arrived' | null;
      } | null;
      /**
       * 2026-12-04 — kuryer «topilmagan» buyurtmani topdi (skan): so'rov
       * qaytarib olindi, tarix qatori `courier_return_withdrawn`.
       */
      courier_return_withdraw?: { post_id?: string | null } | null;
      /** Pochta qabuli (logistics `receivePost`): buyurtma hali shu pochtada. */
      post_receive_guard?: {
        post_id?: string | null;
        status?: string | null;
      } | null;
      /**
       * COURIER-SCAN — kuryer skani (logistics `scan-assign`): buyurtma hali
       * o'qilgan holat / pochta / kuryerda bo'lsin (qulf ostida, aks holda
       * 409 `courier_scan_conflict`).
       */
      courier_scan_guard?: {
        holder_courier_id?: string | null;
        status?: string | null;
        post_id?: string | null;
        courier_id?: string | null;
      } | null;
    },
    externalManager?: EntityManager,
    /**
     * y2RarzlT — ichki chaqiruv parametrlari (RMQ payloaddan kelmaydi).
     * `rollback: true` — status o'tishi rollback qoidasi bilan tekshiriladi
     * (`isValidRollbackStatusTransition`: sotilgan → bekor). Faqat
     * `rollbackOrderToWaiting` beradi.
     * T6 `paymentReversal: true` — to'lov qaytarilishi qirralari
     * (`isValidPaymentReversalStatusTransition`: PAID → PARTLY_PAID / SOLD).
     * Faqat `applyPaymentReversal` beradi.
     * T6 `suppressExternalSync: true` — hamkor (tashqi) holat sinxroni
     * yuborilmaydi: superadmin to'lovni tuzatganda hamkorga xabar yo'q
     * (ega qarori, jurnalda `partner_notified: false`).
     */
    options?: {
      rollback?: boolean;
      paymentReversal?: boolean;
      suppressExternalSync?: boolean;
    },
  ) {
    // To'plam yozuvi (`updateFullMany`): buyurtma to'plam boshida bitta
    // so'rov bilan qulflangan va yuklangan, yozuvlar yig'iladi.
    const batchSlot = externalManager ? undefined : orderBatchWrite.getStore();
    const batch =
      batchSlot && batchSlot.id === String(id) ? batchSlot.scope : null;
    const order = batch ? batch.takeOrder(String(id)) : await this.findById(id);
    this.assertPostBranchReassignable(order, requester?.post_branch_reassign);
    this.assertCanceledPostUnchanged(order, requester?.canceled_post_guard);
    this.assertCanceledSendUnchanged(order, requester?.canceled_send_guard);
    this.assertHqCancelledReceivable(order, requester?.hq_cancelled_receive);
    // «Bu buyurtma kelmagan» — kuryer yoki filial menejeri; tekshiruv bir xil.
    const notArrivedRequest =
      requester?.courier_return_request ??
      requester?.branch_return_request ??
      null;
    this.assertCourierReturnRequestable(order, notArrivedRequest);
    this.assertReturnRequestUnderReview(
      order,
      requester?.return_request_review,
    );
    this.assertPostReceiveUnchanged(order, requester?.post_receive_guard);
    this.assertCourierScanUnchanged(order, requester?.courier_scan_guard);
    if (!externalManager) {
      this.assertCommercialFieldsEditable(order, dto);
      await this.assertDeliveryDetailsEditable(order, dto);
    }
    const oldStatus = order.status;
    // Rollback `sold_at` ni null qiladi, foydani teskari yozish esa
    // qaytarilayotgan sotuvning tokenini talab qiladi — shuning uchun
    // o'zgarishlar qo'llanishidan OLDIN saqlab qo'yamiz (audit M4).
    const previousSoldAt = order.sold_at;
    const previousCanceledPostId = order.canceled_post_id;
    const previousReturnRequested = order.return_requested === true;
    const previousHolderType = order.holder_type;
    const previousHolderBranchId = order.holder_branch_id;
    const previousHolderCourierId = order.holder_courier_id;
    // (ePpLHPX2) Kuryer o'zgardimi — `order.assigned_to_courier` uchun.
    const previousCourierId = order.courier_id;
    // Ega 2026-12-07 (to'liq iz): tahrirlangan maydonlarning ESKI qiymati —
    // jurnalda «oldin → keyin» (ilgari faqat yangi qiymat yozilardi).
    const previousValues = snapshotEditedFields(order, dto);

    Object.assign(order, {
      market_id: dto.market_id ?? order.market_id,
      customer_id: dto.customer_id ?? order.customer_id,
      where_deliver: dto.where_deliver ?? order.where_deliver,
      total_price: dto.total_price ?? order.total_price,
      market_tariff:
        typeof dto.market_tariff !== 'undefined'
          ? dto.market_tariff
          : order.market_tariff,
      courier_tariff:
        typeof dto.courier_tariff !== 'undefined'
          ? dto.courier_tariff
          : order.courier_tariff,
      courier_share:
        typeof dto.courier_share !== 'undefined'
          ? dto.courier_share
          : order.courier_share,
      branch_share:
        typeof dto.branch_share !== 'undefined'
          ? dto.branch_share
          : order.branch_share,
      branch_cashbox_amount:
        typeof dto.branch_cashbox_amount !== 'undefined'
          ? dto.branch_cashbox_amount
          : order.branch_cashbox_amount,
      /**
       * ⚠️ BU IKKI MAYDON DTO'DA BOR EDI, LEKIN BU YERGA KO'CHIRILMASDI —
       * ya'ni `sellOrder`/`partlySellOrder` ularni uzatardi, `updateFull` esa
       * jimgina tashlab yuborardi va entity'ga hech qachon yozilmasdi.
       *
       * Oqibati jonli E2E'da (BeePost↔Elchi, Andijon) ko'rindi: hamkor API
       * `collected_from_customer` ni aynan `sale_collectible_amount` ustunidan
       * oladi (integration-service.service.ts), u esa DOIM `null` bo'lardi —
       * natijada BeePost hisob-kitob paneli "Elchi bizga qarz: 0" deb turardi,
       * aslida pul yig'ilgan bo'lsa ham. `extra_cost` ham xuddi shunday: kassada
       * ko'rinardi, buyurtmada `0` bo'lib qolardi.
       *
       * `??` EMAS, `typeof` ishlatiladi: `0` va `null` HAQIQIY qiymat —
       * `??` ularning birini (0 ni emas, null ni) jimgina eskisiga almashtirardi.
       */
      sale_collectible_amount:
        typeof dto.sale_collectible_amount !== 'undefined'
          ? dto.sale_collectible_amount
          : order.sale_collectible_amount,
      // T0UGh8bL — `sale_collectible_amount` bilan bir xil sabab: `typeof`.
      sale_market_paid_amount:
        typeof dto.sale_market_paid_amount !== 'undefined'
          ? dto.sale_market_paid_amount
          : order.sale_market_paid_amount,
      // Xuddi shu sabab: `typeof`. Sotuv bilan BIR save'da yoziladi — shu
      // tranzaksiyadagi holat hook'i (bildirishnoma) uni allaqachon ko'radi.
      partly_sell_original_total_price:
        typeof dto.partly_sell_original_total_price !== 'undefined'
          ? dto.partly_sell_original_total_price
          : order.partly_sell_original_total_price,
      extra_cost:
        typeof dto.extra_cost !== 'undefined'
          ? dto.extra_cost
          : order.extra_cost,
      post_extra_cost:
        typeof dto.post_extra_cost !== 'undefined'
          ? dto.post_extra_cost
          : order.post_extra_cost,
      to_be_paid: dto.to_be_paid ?? order.to_be_paid,
      paid_online_amount:
        typeof dto.paid_online_amount !== 'undefined'
          ? dto.paid_online_amount
          : order.paid_online_amount,
      paid_amount: dto.paid_amount ?? order.paid_amount,
      status: dto.status ?? order.status,
      return_requested:
        typeof dto.return_requested !== 'undefined'
          ? dto.return_requested
          : order.return_requested,
      comment: dto.comment ?? order.comment,
      operator: dto.operator ?? order.operator,
      post_id: typeof dto.post_id !== 'undefined' ? dto.post_id : order.post_id,
      canceled_post_id:
        typeof dto.canceled_post_id !== 'undefined'
          ? dto.canceled_post_id
          : order.canceled_post_id,
      sold_at: typeof dto.sold_at !== 'undefined' ? dto.sold_at : order.sold_at,
      branch_id:
        typeof dto.branch_id !== 'undefined' ? dto.branch_id : order.branch_id,
      current_batch_id:
        typeof dto.current_batch_id !== 'undefined'
          ? dto.current_batch_id
          : order.current_batch_id,
      courier_id:
        typeof dto.courier_id !== 'undefined'
          ? dto.courier_id
          : order.courier_id,
      assigned_at:
        typeof dto.assigned_at !== 'undefined'
          ? this.normalizeDateTimeInput(dto.assigned_at)
          : order.assigned_at,
      return_reason:
        typeof dto.return_reason !== 'undefined'
          ? dto.return_reason
          : order.return_reason,
      district_id: dto.district_id ?? order.district_id,
      region_id: dto.region_id ?? order.region_id,
      address: dto.address ?? order.address,
      qr_code_token: dto.qr_code_token ?? order.qr_code_token,
      external_id:
        typeof dto.external_id !== 'undefined'
          ? dto.external_id
          : order.external_id,
      source: dto.source ?? order.source ?? Order_source.INTERNAL,
      proof_files:
        typeof dto.proof_files !== 'undefined'
          ? dto.proof_files
          : order.proof_files,
    });

    const shouldRecalculateHolder =
      typeof dto.branch_id !== 'undefined' ||
      typeof dto.courier_id !== 'undefined';
    if (shouldRecalculateHolder) {
      // Faqat courier_id o'zgarganda mavjud custody filialini (holder_branch_id)
      // saqlaymiz — aks holda stale order.branch_id (masalan HQ) holderni HQ ga
      // tortib, filial oyog'ini va uning naqdini yo'qotadi. branch_id aniq
      // uzatilganda (dispatch/receivePost) esa yangi filial ustun bo'ladi.
      const custodyBranchId =
        typeof dto.branch_id !== 'undefined'
          ? order.branch_id
          : (order.holder_branch_id ?? order.branch_id);
      const resolvedHolder = await this.resolveHolderFromState(
        custodyBranchId,
        order.courier_id,
      );
      order.holder_type = resolvedHolder.holder_type;
      order.holder_branch_id = resolvedHolder.holder_branch_id;
      order.holder_courier_id = resolvedHolder.holder_courier_id;
    }

    const custodyChanged =
      previousHolderType !== order.holder_type ||
      String(previousHolderBranchId ?? '') !==
        String(order.holder_branch_id ?? '') ||
      String(previousHolderCourierId ?? '') !==
        String(order.holder_courier_id ?? '');

    if (custodyChanged) {
      order.last_handover_at = new Date();
      order.last_handover_by = this.numericActorId(requester?.id);
    }

    const canceledPostUnreceived =
      requester?.canceled_post_unreceived &&
      oldStatus === Order_status.CANCELLED_SENT &&
      order.status === Order_status.CANCELLED
        ? requester.canceled_post_unreceived
        : null;
    if (canceledPostUnreceived) {
      order.cancel_unreceived = buildCancelUnreceivedMark({
        at: new Date(),
        post_id: String(
          canceledPostUnreceived.post_id ?? previousCanceledPostId ?? '',
        ),
        holder_type: order.holder_type,
        by_hq: Boolean(canceledPostUnreceived.by_hq),
        by_branch_id: canceledPostUnreceived.by_branch_id,
        by_branch_name: canceledPostUnreceived.by_branch_name,
      });
    } else if (
      order.cancel_unreceived &&
      (custodyChanged || oldStatus !== order.status)
    ) {
      order.cancel_unreceived = null;
    }

    const transitionAllowed = options?.rollback
      ? isValidRollbackStatusTransition(oldStatus, order.status)
      : options?.paymentReversal
        ? isValidPaymentReversalStatusTransition(oldStatus, order.status)
        : requester?.return_request_review?.source === 'branch_transfer'
          ? // HQ «Qaytarish» tasdig'i: filialga kelmagan buyurtma HQ
            // omboriga `received` (yuqorida va qulf ostida tekshirilgan).
            isValidTransferReturnStatusTransition(oldStatus, order.status)
          : requester?.return_request_review?.source === 'courier' &&
              order.holder_type === OrderHolderType.HQ
            ? // Hodisa 2026-12-12: HQ kuryerining «kelmagan» buyurtmasi HQ
              // omboriga `received` (viloyatning yangi pochtasida). Filial
              // omboriga qaytgani (holder BRANCH) — avvalgidek `waiting`.
              isValidCourierHqReturnStatusTransition(oldStatus, order.status)
            : this.isValidStatusTransition(oldStatus, order.status);
    if (oldStatus !== order.status && !transitionAllowed) {
      // y2RarzlT: xabar foydalanuvchiga (toast) chiqadi — xom inglizcha emas.
      this.badRequest(
        `Buyurtma holatini o'zgartirib bo'lmaydi: ${oldStatus} -> ${order.status}`,
      );
    }

    // (52NJNGaH) items avval tekshiriladi (xato — 400, hech narsa
    // o'chirilmaydi), almashtirish esa pastda buyurtma bilan BITTA
    // tranzaksiyada. Ilgari satrlar tranzaksiyadan tashqarida, tekshiruvsiz
    // o'chirilardi va `product_name` yozilmasdi.
    const replacementItems = dto.items
      ? this.normalizeReplacementItems(dto.items)
      : null;
    if (replacementItems) {
      order.product_quantity = replacementItems.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );
    }
    // Ustun `select: false` — faqat berilganda yoziladi, aks holda tegilmaydi.
    if (typeof dto.customer_delivery_price !== 'undefined') {
      order.customer_delivery_price = dto.customer_delivery_price;
    }

    // BE-135: chekli qatorda `mxik_code` doim bor (`replaceOrderItems`).
    const hadReceipt = (order.items ?? []).some((item) => item.mxik_code);
    // Prevent TypeORM cascade on stale one-to-many relation from nulling order_id.
    delete (order as Partial<Order> & { items?: OrderItem[] }).items;
    // T8: maxsus belgilarni faqat `setSpecialCategories` (FOR UPDATE) yozadi.
    // Qulfsiz o'qilgan eski massiv `save()` da parallel PUT'ni bosib
    // ketmasin — ustun bu yerda umuman yozilmaydi.
    delete (order as Partial<Order>).special_categories;

    /**
     * ⚠️ hn9zr9A1 — `branch_id` O'ZGARSA, ESKI `branch` RELATSIYASI OLIB
     * TASHLANADI.
     *
     * `findById` buyurtmani `branch` relatsiyasi bilan yuklaydi, `branch_id`
     * ustuni esa shu relatsiyaning JoinColumn'i. TypeORM `save()` da FK
     * qiymatini relatsiya OBYEKTIDAN oladi (`ColumnMetadata.getEntityValue`),
     * ya'ni `order.branch_id = '15'` yozilsa ham eski `order.branch` (HQ)
     * qiymati saqlanardi. Jonli E2E (buyurtma #31): dispatch / receivePost
     * `branch_id=15` yuborardi, `holder_branch_id` 15 ga o'tardi (u
     * relatsiyasiz ustun), `branch_id` esa HQ'da qolardi — filialning
     * `branch_id` bo'yicha ro'yxat/analitikasida buyurtma ko'rinmasdi.
     * Relatsiya olib tashlansa, TypeORM ustun qiymatini yozadi. Pul oqimi
     * (`holder_*`) bu yerda o'zgarmaydi — u yuqorida avvalgidek hisoblanadi.
     */
    if (typeof dto.branch_id !== 'undefined') {
      delete (order as Partial<Order>).branch;
    }

    // vbu7Wr3o — pochta qabuli (#1) va HQ → filial jo'natish (#2) tracking'i:
    // nomlar YOZUV paytida (tranzaksiyadan oldin) olinib metadata'ga yoziladi
    // — tarix keyin buyurtmaning JORIY filialidan qayta "tiklanmaydi".
    const statusTrackingExtras = await this.resolveStatusTrackingExtras(
      oldStatus,
      order,
      typeof dto.branch_id !== 'undefined',
      requester,
    );
    // COURIER-SCAN: filial qabul qilgan (WAITING) buyurtmani kuryer skan
    // bilan oldi — holat o'zgarmaydi (WAITING → WAITING), lekin tarixda
    // «Kuryer <ism> skan bilan oldi» qatori bo'lishi shart (custody hodisasi
    // tarixda ko'rinmaydi). Faqat kuryer haqiqatan almashganda — bir marta.
    const courierScanTakeTracking =
      oldStatus === order.status &&
      order.status === Order_status.WAITING &&
      String(order.courier_id ?? '').trim() &&
      String(previousCourierId ?? '').trim() !==
        String(order.courier_id ?? '').trim() &&
      String(requester?.id ?? '').trim() &&
      courierScanKindOfNote(requester?.note) === 'TAKE'
        ? await this.resolveCourierScanTrackingExtras(
            'TAKE',
            order,
            String(requester?.id ?? '').trim(),
          )
        : null;

    // CY4FfGex «Tezkor qabul»: manba filial (yoki kuryer) nomi YOZUVDAN OLDIN
    // (tizim nomidan — HQ registratori boshqa filialni o'qiy olmaydi).
    const hqCancelledReceive = requester?.hq_cancelled_receive ?? null;
    const hqCancelledReceiveCourierId =
      String(hqCancelledReceive?.from_courier_id ?? '').trim() || null;
    const hqCancelledReceiveSourceLabel =
      hqCancelledReceive && !hqCancelledReceiveCourierId
        ? await this.resolveBranchTrackingLabel(
            hqCancelledReceive.from_branch_id,
            null,
          )
        : null;
    const hqCancelledReceiveCourierName = hqCancelledReceiveCourierId
      ? await this.resolveUserTrackingName(hqCancelledReceiveCourierId)
      : null;

    // Ega 2026-12-26: rollback «Bekor qilindi» + posilka Bosh ofisda. Oldingi
    // joy nomi YOZUVDAN OLDIN (tizim nomidan) — tarix qatori uchun.
    const rollbackParcelHq =
      requester?.rollback_parcel_hq === true &&
      order.holder_type === OrderHolderType.HQ &&
      previousHolderType !== OrderHolderType.HQ;
    const rollbackParcelFromCourierId =
      rollbackParcelHq && previousHolderType === OrderHolderType.COURIER
        ? String(previousHolderCourierId ?? '').trim() || null
        : null;
    const rollbackParcelFromBranchId =
      rollbackParcelHq && !rollbackParcelFromCourierId
        ? String(previousHolderBranchId ?? '').trim() || null
        : null;
    const rollbackParcelFromLabel = rollbackParcelFromCourierId
      ? await this.resolveUserTrackingName(rollbackParcelFromCourierId)
      : rollbackParcelFromBranchId
        ? await this.resolveBranchTrackingLabel(
            rollbackParcelFromBranchId,
            null,
          )
        : null;

    const writeOrderChanges = async (manager: EntityManager): Promise<void> => {
      const orderRepo = manager.getRepository(Order);
      const trackingRepo = manager.getRepository(OrderTracking);
      const custodyRepo = manager.getRepository(OrderCustodyEvent);
      if (
        requester?.canceled_send_guard ||
        String(requester?.canceled_post_guard?.post_id ?? '').trim()
      ) {
        // HQ bekor pochta amali: yuqoridagi tekshiruv qulfsiz — bir vaqtda
        // ikki xodim (qabul va qaytarish) bosganda ikkinchisi birinchining
        // commit'ini kutadi va 409 oladi (`lockWaitingOrder` kabi).
        const locked = await orderRepo.findOne({
          where: { id: String(order.id) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) {
          this.notFound(`Buyurtma ${formatOrderRef(order.id)} topilmadi`);
        }
        this.assertCanceledPostUnchanged(
          locked,
          requester?.canceled_post_guard,
        );
        this.assertCanceledSendUnchanged(
          locked,
          requester?.canceled_send_guard,
        );
      }
      if (hqCancelledReceive) {
        // «Tezkor qabul»: ikki skan (yoki skan va filialning pochta
        // jo'natishi) bir vaqtda — ikkinchisi birinchining commit'ini kutadi
        // va 409 oladi.
        const locked = await orderRepo.findOne({
          where: { id: String(order.id) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) {
          this.notFound(`Buyurtma ${formatOrderRef(order.id)} topilmadi`);
        }
        this.assertHqCancelledReceivable(locked, hqCancelledReceive);
      }
      if (String(notArrivedRequest?.post_id ?? '').trim()) {
        // Kuryer / filial «kelmagan»: shu orada qabul (skan yoki filial
        // qabuli) bilan poyga — qulf ostida.
        const locked = await orderRepo.findOne({
          where: { id: String(order.id) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) {
          this.notFound(`Buyurtma ${formatOrderRef(order.id)} topilmadi`);
        }
        this.assertCourierReturnRequestable(locked, notArrivedRequest);
      }
      if (requester?.courier_scan_guard) {
        // COURIER-SCAN: ikki kuryer (yoki kuryer skani va filial qabuli) bir
        // vaqtda — ikkinchisi birinchining commit'ini kutadi va 409 oladi.
        const locked = await orderRepo.findOne({
          where: { id: String(order.id) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) {
          this.notFound(`Buyurtma ${formatOrderRef(order.id)} topilmadi`);
        }
        this.assertCourierScanUnchanged(locked, requester.courier_scan_guard);
      }
      if (
        requester?.return_request_review ||
        String(requester?.post_receive_guard?.post_id ?? '').trim()
      ) {
        // «Qaytarish» tasdig'i/radi va filial qabuli bir-biri bilan poyga
        // qiladi (HQ tasdiqlaydi ↔ filial qabul qiladi) — ikkalasi ham qulf
        // ostida qayta tekshiriladi, ikkinchisi 409 oladi.
        const locked = await orderRepo.findOne({
          where: { id: String(order.id) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) {
          this.notFound(`Buyurtma ${formatOrderRef(order.id)} topilmadi`);
        }
        this.assertReturnRequestUnderReview(
          locked,
          requester?.return_request_review,
        );
        this.assertPostReceiveUnchanged(locked, requester?.post_receive_guard);
      }
      if (replacementItems) {
        const { receiptLost } = await this.replaceOrderItems(
          order.id,
          replacementItems,
          manager,
          hadReceipt,
        );
        if (receiptLost) {
          // BE-135: chekli mahsulot qolmadi — yetkazish summasi eski chekniki,
          // yolg'iz o'zi «chek bor» degan yolg'on belgi bo'lib qolmasin.
          order.customer_delivery_price = null;
          this.logger.warn(
            `BE-135: buyurtma ${order.id} — hamma chekli mahsulot chek ` +
              "maydonisiz almashtirildi, saqlangan chek ma'lumoti olib tashlandi",
          );
        }
      }
      await orderRepo.save(order);

      const canceledPostAccepted =
        !canceledPostUnreceived &&
        oldStatus === Order_status.CANCELLED_SENT &&
        order.status === Order_status.CANCELLED &&
        previousCanceledPostId &&
        typeof dto.canceled_post_id !== 'undefined' &&
        dto.canceled_post_id === null;
      // o10nrbkB (BG5): manba — pochtaning HAQIQIY jo'natuvchisi (logistics
      // uzatadi). `previousHolderBranchId` EMAS: jo'natishda holder allaqachon
      // maqsadga o'tgan («HQ … HQdan qabul qildi» xatosi).
      const canceledPostSender = canceledPostAccepted
        ? normalizeCanceledPostSender(requester?.canceled_post_sender)
        : null;
      const canceledPostSenderIsCourier = isCourierSender(canceledPostSender);
      // Tizim nomidan: HQ registratori jo'natuvchi filialni o'qiy olmaydi
      // (403) — tarixda «Qayerdan: branch ID: 6» degan xom matn qolardi.
      const canceledPostSourceBranchLabel = canceledPostSender?.branch_id
        ? await this.resolveBranchTrackingLabel(
            canceledPostSender.branch_id,
            null,
          )
        : null;
      const canceledPostSourceCourierName =
        canceledPostSenderIsCourier && canceledPostSender?.user_id
          ? await this.resolveUserTrackingName(canceledPostSender.user_id)
          : null;
      const canceledPostDestinationBranchLabel = canceledPostAccepted
        ? await this.resolveBranchTrackingLabel(
            order.holder_branch_id,
            requester,
          )
        : null;
      const canceledPostAcceptedByHq =
        canceledPostAccepted &&
        (requester?.note ?? '').toLowerCase().includes('hq');
      const canceledPostSource = canceledPostSenderIsCourier
        ? `kuryer ${canceledPostSourceCourierName ?? `ID: ${canceledPostSender?.user_id}`}`
        : canceledPostSourceBranchLabel;
      const canceledPostDestination = canceledPostAcceptedByHq
        ? 'Bosh ofis'
        : (canceledPostDestinationBranchLabel ?? 'branch');
      const canceledPostDescription = canceledPostAccepted
        ? canceledPostSource
          ? `${canceledPostDestination} bekor qilingan pochtani ${canceledPostSource}dan qabul qildi`
          : `${canceledPostDestination} bekor qilingan pochtani qabul qildi`
        : undefined;

      if (oldStatus !== order.status || canceledPostAccepted) {
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: canceledPostAccepted
              ? 'cancelled_post_received'
              : statusTrackingExtras?.action,
            description:
              canceledPostDescription ?? statusTrackingExtras?.description,
            old_value: canceledPostAccepted
              ? {
                  status: oldStatus,
                  canceled_post_id: previousCanceledPostId,
                  holder_type: previousHolderType,
                  holder_branch_id: previousHolderBranchId,
                  holder_courier_id: previousHolderCourierId,
                }
              : undefined,
            new_value: canceledPostAccepted
              ? {
                  status: order.status,
                  canceled_post_id: order.canceled_post_id,
                  holder_type: order.holder_type,
                  holder_branch_id: order.holder_branch_id,
                  holder_courier_id: order.holder_courier_id,
                }
              : undefined,
            metadata: canceledPostAccepted
              ? {
                  canceled_post_id: previousCanceledPostId,
                  // o10nrbkB (BG5): jo'natuvchi (kuryer yoki filial menejeri)
                  // va uning filiali; noma'lum — null (taxmin qilinmaydi).
                  source_type: canceledPostSender
                    ? canceledPostSenderIsCourier
                      ? 'COURIER'
                      : 'BRANCH'
                    : null,
                  source_user_id: canceledPostSender?.user_id ?? null,
                  source_user_role: canceledPostSender?.role ?? null,
                  source_courier_id: canceledPostSenderIsCourier
                    ? (canceledPostSender?.user_id ?? null)
                    : null,
                  source_courier_name: canceledPostSourceCourierName,
                  source_branch_id: canceledPostSender?.branch_id ?? null,
                  source_branch: canceledPostSourceBranchLabel,
                  destination_branch_id: order.holder_branch_id,
                  destination_branch: canceledPostDestinationBranchLabel,
                  received_by_hq: canceledPostAcceptedByHq,
                  received_by: requester?.id ? String(requester.id) : null,
                }
              : statusTrackingExtras?.metadata,
            note: requester?.note ?? null,
          },
          trackingRepo,
        );
      }

      // CY4FfGex «Tezkor qabul»: holat bir xil (`cancelled`), shuning uchun
      // yuqoridagi status tracking'i yozilmaydi — tarixda «HQ … filialidan
      // (yoki kuryerdan) skaner bilan qabul qildi» qatori shu yerda (holder HQ
      // ga o'tganda).
      if (
        hqCancelledReceive &&
        oldStatus === Order_status.CANCELLED &&
        order.status === Order_status.CANCELLED &&
        order.holder_type === OrderHolderType.HQ &&
        previousHolderType !== OrderHolderType.HQ
      ) {
        const sourceBranchId =
          String(hqCancelledReceive.from_branch_id ?? '').trim() || null;
        const sourceLabel =
          hqCancelledReceiveSourceLabel ??
          (sourceBranchId ? `branch ID: ${sourceBranchId}` : null);
        const fromCourier = hqCancelledReceiveCourierId !== null;
        const description = fromCourier
          ? hqCancelledReceiveCourierName
            ? `Bosh ofis bekor qilingan buyurtmani kuryerdan skaner bilan qabul qildi (${hqCancelledReceiveCourierName})`
            : 'Bosh ofis bekor qilingan buyurtmani kuryerdan skaner bilan qabul qildi'
          : sourceLabel
            ? `Bosh ofis bekor qilingan buyurtmani ${sourceLabel} filialidan skaner bilan qabul qildi`
            : 'Bosh ofis bekor qilingan buyurtmani filialdan skaner bilan qabul qildi';
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: HQ_CANCELLED_SCAN_RECEIVED_TRACKING_ACTION,
            description,
            old_value: {
              holder_type: previousHolderType ?? null,
              holder_branch_id: previousHolderBranchId ?? null,
              ...(fromCourier
                ? { holder_courier_id: previousHolderCourierId ?? null }
                : {}),
            },
            new_value: {
              holder_type: order.holder_type,
              holder_branch_id: order.holder_branch_id ?? null,
            },
            metadata: {
              source_type: fromCourier ? 'COURIER' : 'BRANCH',
              source_branch_id: sourceBranchId,
              source_branch: hqCancelledReceiveSourceLabel,
              ...(fromCourier
                ? {
                    source_courier_id: hqCancelledReceiveCourierId,
                    source_courier: hqCancelledReceiveCourierName,
                  }
                : {}),
              received_by_hq: true,
              received_by: requester?.id ? String(requester.id) : null,
              via: 'hq_scan',
            },
            // Izoh yo'q: frontend tarixda izohni tavsifdan oldin ko'rsatadi —
            // logistics'ning inglizcha texnik izohi o'zbekcha jumlani yopardi.
            note: null,
          },
          trackingRepo,
        );
      }

      // Ega 2026-12-26: rollback «Bekor qilindi» + posilka Bosh ofisda. Holat
      // qatori (sotilgan → bekor) yuqorida; posilka qayerdan HQ'ga
      // «olingani» — alohida qator (custody hodisasi tarixda ko'rinmaydi).
      if (rollbackParcelHq) {
        const fromCourier = rollbackParcelFromCourierId !== null;
        const where = fromCourier
          ? rollbackParcelFromLabel
            ? `kuryer ${rollbackParcelFromLabel}da edi`
            : 'kuryerda edi'
          : rollbackParcelFromLabel
            ? `${rollbackParcelFromLabel} filialida edi`
            : previousHolderType === OrderHolderType.BRANCH
              ? 'filialda edi'
              : null;
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: order.status,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: ROLLBACK_PARCEL_HQ_TRACKING_ACTION,
            description: where
              ? `${ORDER_ROLLBACK_PARCEL_HQ_NOTE} (oldin ${where})`
              : ORDER_ROLLBACK_PARCEL_HQ_NOTE,
            old_value: {
              holder_type: previousHolderType ?? null,
              holder_branch_id: previousHolderBranchId ?? null,
              holder_courier_id: previousHolderCourierId ?? null,
            },
            new_value: {
              holder_type: order.holder_type,
              holder_branch_id: order.holder_branch_id ?? null,
              holder_courier_id: order.holder_courier_id ?? null,
            },
            metadata: {
              source_type: fromCourier
                ? 'COURIER'
                : (previousHolderType ?? null),
              source_branch_id: rollbackParcelFromBranchId,
              source_branch: fromCourier ? null : rollbackParcelFromLabel,
              ...(fromCourier
                ? {
                    source_courier_id: rollbackParcelFromCourierId,
                    source_courier: rollbackParcelFromLabel,
                  }
                : {}),
              placed_by: requester?.id ? String(requester.id) : null,
              via: 'rollback',
            },
            // Izoh yo'q: frontend izohni tavsifdan oldin ko'rsatadi.
            note: null,
          },
          trackingRepo,
        );
      }

      // Jo'natilgan pochta boshqa filialga o'tkazildi: holat bir xil (yo'lda),
      // shuning uchun yuqoridagi status tracking'i yozilmaydi — tarixda
      // «1-filialga jo'natildi» yolg'iz qolmasin. Holder o'zgarganda — bir marta.
      const postBranchReassign = requester?.post_branch_reassign;
      if (
        postBranchReassign &&
        oldStatus === order.status &&
        String(previousHolderBranchId ?? '') !==
          String(order.holder_branch_id ?? '')
      ) {
        const fromName =
          postBranchReassign.from_branch_name ??
          `#${postBranchReassign.from_branch_id ?? previousHolderBranchId ?? '?'}`;
        const toName =
          postBranchReassign.to_branch_name ??
          `#${postBranchReassign.to_branch_id ?? order.holder_branch_id ?? '?'}`;
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: POST_BRANCH_REASSIGNED_TRACKING_ACTION,
            description: `Pochta ${fromName} filialidan ${toName} filialiga o'tkazildi`,
            old_value: { branch_id: previousHolderBranchId ?? null },
            new_value: { branch_id: order.holder_branch_id ?? null },
            metadata: {
              post_id: postBranchReassign.post_id ?? order.post_id ?? null,
              from_branch_id:
                postBranchReassign.from_branch_id ??
                previousHolderBranchId ??
                null,
              from_branch_name: postBranchReassign.from_branch_name ?? null,
              to_branch_id:
                postBranchReassign.to_branch_id ??
                order.holder_branch_id ??
                null,
              to_branch_name: postBranchReassign.to_branch_name ?? null,
            },
            note: requester?.note ?? null,
          },
          trackingRepo,
        );
      }

      if (courierScanTakeTracking) {
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: courierScanTakeTracking.action,
            description: courierScanTakeTracking.description,
            old_value: { courier_id: previousCourierId ?? null },
            new_value: { courier_id: order.courier_id ?? null },
            metadata: courierScanTakeTracking.metadata,
            note: requester?.note ?? null,
          },
          trackingRepo,
        );
      }

      // Kuryer / filial menejeri «Bu buyurtma kelmagan»: holat bir xil (`on
      // the road`), shuning uchun yuqoridagi status tracking'i yozilmaydi —
      // tarixda so'rov qatori shu yerda (belgi endi qo'yilganda — bir marta).
      // Kim bildirgani — alohida action (kuryer / filial).
      const isBranchNotArrived =
        !requester?.courier_return_request &&
        Boolean(requester?.branch_return_request);
      if (
        notArrivedRequest &&
        oldStatus === Order_status.ON_THE_ROAD &&
        order.status === Order_status.ON_THE_ROAD &&
        !previousReturnRequested &&
        order.return_requested === true
      ) {
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: isBranchNotArrived
              ? BRANCH_RETURN_REQUESTED_TRACKING_ACTION
              : COURIER_RETURN_REQUESTED_TRACKING_ACTION,
            description: isBranchNotArrived
              ? "Filial menejeri buyurtma filialga kelmaganini bildirdi — qaytarish so'rovi yuborildi"
              : "Kuryer buyurtma kelmaganini bildirdi — qaytarish so'rovi yuborildi",
            old_value: { return_requested: false },
            new_value: { return_requested: true },
            metadata: {
              post_id: notArrivedRequest.post_id ?? order.post_id ?? null,
              ...(isBranchNotArrived
                ? {
                    branch_id:
                      order.holder_branch_id ?? order.branch_id ?? null,
                  }
                : {}),
            },
            note: requester?.note ?? null,
          },
          trackingRepo,
        );
      }

      // 2026-12-04 — kuryer qaytarish so'rovi yopildi, holat o'zgarmasdan
      // (`waiting`): «Qaytarish»da tasdiqlandi / rad etildi yoki kuryer
      // buyurtmani topib so'rovni qaytarib oldi. Yuqoridagi status qatori
      // yozilmaydi — natija tarixda shu yerda (belgi olinganda, bir marta).
      // Filial o'tkazmasi so'rovi (`branch_transfer`) bu qatorga kirmaydi.
      const courierReturnWithdraw = requester?.courier_return_withdraw ?? null;
      const courierReturnReview =
        requester?.return_request_review &&
        requester.return_request_review.source !== 'branch_transfer'
          ? requester.return_request_review
          : null;
      if (
        (courierReturnWithdraw || courierReturnReview) &&
        oldStatus === order.status &&
        previousReturnRequested &&
        order.return_requested !== true
      ) {
        const approvedFromCourier =
          !courierReturnWithdraw &&
          previousHolderType === OrderHolderType.COURIER &&
          order.holder_type !== OrderHolderType.COURIER;
        const action = courierReturnWithdraw
          ? COURIER_RETURN_WITHDRAWN_TRACKING_ACTION
          : approvedFromCourier
            ? RETURN_REQUEST_APPROVED_TRACKING_ACTION
            : RETURN_REQUEST_REJECTED_TRACKING_ACTION;
        const description = courierReturnWithdraw
          ? "Kuryer buyurtmani topdi — qaytarish so'rovi bekor qilindi, buyurtma kuryerda «Kutilmoqda»"
          : approvedFromCourier
            ? (requester?.note ??
              "Qaytarish so'rovi tasdiqlandi — buyurtma kuryerdan omborga qaytarildi")
            : (requester?.note ??
              "Qaytarish so'rovi rad etildi — buyurtma kuryerda qoldi");
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action,
            description,
            old_value: { return_requested: true },
            new_value: { return_requested: false },
            metadata: {
              post_id:
                courierReturnWithdraw?.post_id ??
                courierReturnReview?.post_id ??
                order.post_id ??
                null,
            },
            note: requester?.note ?? null,
          },
          trackingRepo,
        );
      }

      // HQ «Filialga qaytarish»: holat bir xil (`cancelled (sent)`), shuning
      // uchun yuqoridagi status tracking'i yozilmaydi — tarixda «HQ filialga
      // qaytardi» qatori shu yerda (pochta almashganda — bir marta).
      const canceledPostReturn = requester?.canceled_post_return;
      if (
        canceledPostReturn &&
        oldStatus === Order_status.CANCELLED_SENT &&
        order.status === Order_status.CANCELLED_SENT &&
        String(previousCanceledPostId ?? '') !==
          String(order.canceled_post_id ?? '')
      ) {
        const toBranchId =
          canceledPostReturn.to_branch_id ?? order.holder_branch_id ?? null;
        // Tizim nomidan: HQ registratori boshqa filialni o'qiy olmaydi (403).
        // Qidiruv yiqilsa (`branch ID: N`) — logistics bergan nom.
        const resolvedLabel = await this.resolveBranchTrackingLabel(
          toBranchId,
          null,
        );
        const providedName = String(
          canceledPostReturn.to_branch_name ?? '',
        ).trim();
        const toLabel =
          providedName &&
          (!resolvedLabel || resolvedLabel.startsWith('branch ID:'))
            ? toBranchId
              ? `${providedName} (ID: ${toBranchId})`
              : providedName
            : (resolvedLabel ?? 'filial');
        await this.custody.createTrackingEvent(
          {
            order_id: order.id,
            from_status: oldStatus,
            to_status: order.status,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            action: CANCELLED_POST_RETURNED_TRACKING_ACTION,
            description: `Bosh ofis bekor qilingan buyurtmani ${toLabel} filialiga qaytardi`,
            old_value: {
              canceled_post_id: previousCanceledPostId ?? null,
              holder_type: previousHolderType ?? null,
              holder_branch_id: previousHolderBranchId ?? null,
            },
            new_value: {
              canceled_post_id: order.canceled_post_id ?? null,
              holder_type: order.holder_type ?? null,
              holder_branch_id: order.holder_branch_id ?? null,
            },
            metadata: {
              post_id:
                canceledPostReturn.post_id ?? previousCanceledPostId ?? null,
              return_post_id:
                canceledPostReturn.return_post_id ??
                order.canceled_post_id ??
                null,
              from_branch: 'HQ',
              to_branch_id: toBranchId,
              to_branch_name: canceledPostReturn.to_branch_name ?? null,
            },
            note: requester?.note ?? null,
          },
          trackingRepo,
        );
      }

      if (canceledPostAccepted) {
        // o10nrbkB (BG5): bekor pochta QABULI — custody hodisasi DOIM (qabul
        // vaqti va qabul qilgan xodim). Jo'natishda holder allaqachon maqsadga
        // o'tgani uchun qabulda odatda holder o'zgarmaydi va ilgari hech narsa
        // yozilmasdi. «Kimdan» — haqiqiy jo'natuvchi (kuryer / filial);
        // noma'lum bo'lsa — oldingi holder. Holder va `last_handover_*`
        // (pul/eslatma hisobi) bu yerda O'ZGARTIRILMAYDI.
        const from = canceledPostReceiveCustodyFrom(canceledPostSender, {
          holder_type: previousHolderType ?? null,
          branch_id: previousHolderBranchId ?? null,
          courier_id: previousHolderCourierId ?? null,
        });
        await this.custody.createCustodyEvent(
          {
            order_id: order.id,
            from_holder_type: from.holder_type as OrderHolderType | null,
            to_holder_type: order.holder_type,
            from_branch_id: from.branch_id,
            to_branch_id: order.holder_branch_id ?? null,
            from_courier_id: from.courier_id,
            to_courier_id: order.holder_courier_id ?? null,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            note: requester?.note ?? 'Canceled post received',
          },
          custodyRepo,
        );
      } else if (custodyChanged) {
        await this.custody.createCustodyEvent(
          {
            order_id: order.id,
            from_holder_type: previousHolderType ?? null,
            to_holder_type: order.holder_type,
            from_branch_id: previousHolderBranchId ?? null,
            to_branch_id: order.holder_branch_id ?? null,
            from_courier_id: previousHolderCourierId ?? null,
            to_courier_id: order.holder_courier_id ?? null,
            changed_by: String(requester?.id ?? 'system'),
            changed_by_role: requester?.id
              ? this.custody.toTrackingRole(requester.roles)
              : 'system',
            note: rollbackParcelHq
              ? ORDER_ROLLBACK_PARCEL_HQ_NOTE
              : (requester?.note ?? 'Order custody changed'),
          },
          custodyRepo,
        );
      }

      // 6kHnNH9j: ombor buyurtmasi — kuryerga berish → chiqim, bekor posilka
      // filialga qaytdi → omborga qaytish (outbox, shu tranzaksiyada).
      // VkKDSNNn: oldingi egalik filiali — Markaziy ombordan chiqish/qaytish.
      // Bekor pochtada qabul qilinmagan buyurtma hech qayerga KELMADI va
      // kuryerga yangidan BERILMADI — ombor harakati, «kuryerga biriktirildi»
      // xabari va 2-xil yetkazuvchiga jo'natish yo'q.
      // Ombor hook'i Markaziy ombor buyurtmasini omborga qaytarib holatni
      // (`returned_to_market`) shu yerda o'zgartirishi mumkin. Moliya hodisasi
      // CHAQIRUVCHI yozgan holat bo'yicha: rollback «sotilgan → bekor» + HQ
      // (ega 2026-12-26) da foyda qaytishi (`leftSold`) yo'qolmasin.
      const writtenStatus = order.status;
      if (!canceledPostUnreceived) {
        await this.orderWarehouse?.onOrderWritten(
          {
            order,
            oldStatus,
            previousHolderType,
            previousHolderBranchId,
            requester,
            // CY4FfGex: «Tezkor qabul» — bekor posilka HQ ga keldi (holat
            // o'zgarmasdan); Markaziy ombor buyurtmasi omborga qaytadi.
            hqCancelledReceive: Boolean(hqCancelledReceive),
          },
          manager,
        );
      }

      // (ePpLHPX2) Kuryerga biriktirildi (logistics scan-assign /
      // assign-to-courier `order.update` → shu yer) — bildirishnoma shu
      // tranzaksiyada outbox orqali; kuryer o'zgarmagan bo'lsa hech narsa.
      if (!canceledPostUnreceived) {
        await this.orderNotifications?.onCourierAssigned(
          { order, previous_courier_id: previousCourierId },
          manager,
        );
        // 2-xil yetkazuvchi (2026-12-03): kuryer o'zgardi — integration-service
        // bog'langan kompaniyaga jo'natadi / bekor qiladi (outbox, shu tranzaksiyada).
        await this.signalCarrierCourierChange(
          order,
          previousCourierId,
          manager,
        );
      }

      // Atomic search index update: enqueue the outbox event in the same
      // transaction so the search publisher only sees committed state.
      await this.syncOrderToSearch(order, manager);

      // Finance events on status change: operator commission earning + the
      // SELL_PROFIT ledger entry on entering a sold state, earning removal on
      // rollback. Enqueued in this transaction so events are durable iff the
      // order change commits; finance-service dedupes on order_id.
      if (oldStatus !== writtenStatus) {
        await this.enqueueFinanceOnStatusChange(
          order,
          oldStatus,
          manager,
          previousSoldAt,
          writtenStatus,
        );
      }
    };

    if (externalManager) {
      // Caller owns the transaction; just apply writes within it and return.
      // Post-commit side-effects (search sync, external status sync) must be
      // triggered by the caller after their own commit completes.
      try {
        await writeOrderChanges(externalManager);
      } catch (error) {
        this.handleDbError(error);
      }
      return order;
    }

    if (batch) {
      // Yozuvlar yig'iladi; `updateFullMany` ularni bitta tranzaksiyada yozadi.
      await writeOrderChanges(batch.manager);
      const batchId = String(order.id);
      batch.recordAfterCommit(batchId, () =>
        this.syncExternalAfterUpdate(order, oldStatus, options),
      );
      if (requester?.audit !== false) {
        batch.recordActivity(
          batchId,
          this.updateFullActivity(
            order.id,
            dto,
            previousValues,
            oldStatus,
            order.status,
            requester,
          ),
        );
      }
      return order;
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await writeOrderChanges(queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.handleDbError(error);
    } finally {
      await queryRunner.release();
    }

    const updated = await this.findById(order.id);
    const newStatus = updated.status;
    this.syncExternalAfterUpdate(updated, oldStatus, options);

    // Generic edit audit. Skipped when an internal caller already recorded a
    // richer domain event (audit: false). `items` is summarised to a count so
    // a large line-item array doesn't bloat the audit row.
    if (requester?.audit !== false) {
      await this.activityLog.log(
        this.updateFullActivity(
          order.id,
          dto,
          previousValues,
          oldStatus,
          newStatus,
          requester,
        ),
      );
    }
    return updated;
  }

  /**
   * Ega 2026-12-09 (BeePost kabi): Telegram botda yaratilib market bot
   * guruhiga yuborilgan buyurtma `created` holatida turadi — Elchi xodimlari
   * uni ko'rmaydi (qabul, kuryer va xodim ro'yxatlari `new` va undan keyingi
   * holatlarni oladi). Market yoki uning operatori guruhdagi kartadan yoki
   * kabinetdan:
   *  - `confirm` — `created → new`: endi xodimlar ko'radi, «yaratildi»
   *    bildirishnomasi shu yerda (yaratilganda yuborilmagan);
   *  - `cancel` — soft-delete (BeePost kabi): buyurtma jismonan Elchiga
   *    kelmagan, «bekor» oqimiga (bekorlarni topshirish) tushmaydi.
   * Har buyurtma alohida: holat sharti UPDATE ichida — guruh va kabinet
   * bir vaqtda bossa ham faqat bittasi o'tadi, qolgani `not_pending`.
   * `market_ids` — gateway hal qilgan doira (market — o'zi, operator — faol
   * marketlari); begona buyurtma `not_found` (mavjudligi oshkor qilinmaydi).
   */
  async marketConfirmOrders(input: {
    order_ids: string[];
    decision: 'confirm' | 'cancel';
    market_ids: string[];
    requester: { id: string; roles?: string[] };
  }) {
    const decision = input.decision === 'cancel' ? 'cancel' : 'confirm';
    const marketIds = new Set(
      (input.market_ids ?? [])
        .map((id) => String(id ?? '').trim())
        .filter((id) => /^\d{1,19}$/.test(id)),
    );
    const ids = [
      ...new Set(
        (input.order_ids ?? [])
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d{1,19}$/.test(id)),
      ),
    ];
    if (!ids.length) this.badRequest('Buyurtma tanlanmagan');
    if (ids.length > 100) {
      this.badRequest("Bir martada ko'pi bilan 100 ta buyurtma");
    }
    if (!marketIds.size) this.forbidden('Market aniqlanmadi');
    const results: Array<{
      order_id: string;
      ok: boolean;
      code?: 'not_found' | 'not_pending';
      status?: Order_status;
    }> = [];
    for (const id of ids) {
      results.push(
        await this.marketConfirmOne(id, decision, marketIds, input.requester),
      );
    }
    const done = results.filter((row) => row.ok).length;
    return successRes(
      { results },
      200,
      decision === 'confirm'
        ? `${done} ta buyurtma tasdiqlandi`
        : `${done} ta buyurtma bekor qilindi`,
    );
  }

  private async marketConfirmOne(
    id: string,
    decision: 'confirm' | 'cancel',
    marketIds: Set<string>,
    requester: { id: string; roles?: string[] },
  ): Promise<{
    order_id: string;
    ok: boolean;
    code?: 'not_found' | 'not_pending';
    status?: Order_status;
  }> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (
      !order ||
      order.isDeleted ||
      !marketIds.has(String(order.market_id ?? ''))
    ) {
      return { order_id: id, ok: false, code: 'not_found' };
    }
    if (order.status !== Order_status.CREATED) {
      return {
        order_id: id,
        ok: false,
        code: 'not_pending',
        status: order.status,
      };
    }
    const changedBy = String(requester?.id ?? 'system');
    const changedByRole = requester?.id
      ? this.custody.toTrackingRole(requester.roles)
      : 'system';
    const applied = await this.dataSource.transaction(async (tx) => {
      if (decision === 'confirm') {
        const rows = returnedRows<{ id: string }>(
          await tx.query(
            `UPDATE "order_schema"."orders"
                SET "status" = 'new', "updatedAt" = NOW()
              WHERE "id" = $1 AND "status" = 'created'
                AND "is_deleted" = false
            RETURNING "id"`,
            [id],
          ),
        );
        if (!rows.length) return false;
        await this.custody.createTrackingEvent(
          {
            order_id: id,
            from_status: Order_status.CREATED,
            to_status: Order_status.NEW,
            action: 'market_confirmed',
            description: 'Market buyurtmani tasdiqladi',
            changed_by: changedBy,
            changed_by_role: changedByRole,
            note: 'Market tasdiqladi — Elchi qabuliga tushdi',
          },
          tx.getRepository(OrderTracking),
        );
        // «Yaratildi» bildirishnomasi — buyurtma xodimlarga ko'ringanda.
        await this.orderNotifications?.onStatusChange(
          { order_id: id, from_status: null, to_status: Order_status.NEW },
          tx,
        );
        order.status = Order_status.NEW;
        await this.syncOrderToSearch(order, tx);
        return true;
      }
      const rows = returnedRows<{ id: string }>(
        await tx.query(
          `UPDATE "order_schema"."orders"
              SET "is_deleted" = true, "deleted_at" = NOW(), "updatedAt" = NOW()
            WHERE "id" = $1 AND "status" = 'created'
              AND "is_deleted" = false
          RETURNING "id"`,
          [id],
        ),
      );
      if (!rows.length) return false;
      order.isDeleted = true;
      await this.orderWarehouse?.onOrderRemoved(order, requester, tx);
      await this.removeOrderFromSearch(id, tx);
      return true;
    });
    if (!applied) {
      const fresh = await this.orderRepo.findOne({ where: { id } });
      return fresh && !fresh.isDeleted
        ? { order_id: id, ok: false, code: 'not_pending', status: fresh.status }
        : { order_id: id, ok: false, code: 'not_found' };
    }
    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: id,
      action:
        decision === 'confirm'
          ? ActivityAction.STATUS_CHANGE
          : ActivityAction.DELETED,
      old_value: { status: Order_status.CREATED, market_id: order.market_id },
      new_value:
        decision === 'confirm'
          ? { status: Order_status.NEW }
          : { is_deleted: true },
      ...this.custody.auditActor(requester),
      metadata: { market_confirm: decision },
      description:
        decision === 'confirm'
          ? `Buyurtma #${id} market tomonidan tasdiqlandi`
          : `Buyurtma #${id} market tomonidan bekor qilindi (tasdiqlanmagan)`,
    });
    return {
      order_id: id,
      ok: true,
      status: decision === 'confirm' ? Order_status.NEW : Order_status.CREATED,
    };
  }

  async remove(id: string, requester?: { id?: string; roles?: string[] }) {
    const order = await this.findById(id);

    const requesterId = String(requester?.id ?? '');
    const isSuperAdmin = this.hasRole(requester, Roles.SUPERADMIN);
    const isAdmin = this.hasRole(requester, Roles.ADMIN);
    const isRegistrator = this.hasRole(requester, Roles.REGISTRATOR);
    const isManager = this.hasRole(requester, Roles.MANAGER);
    const isMarket = this.hasRole(requester, Roles.MARKET);

    if (order.status === Order_status.CREATED) {
      const isOwnerMarket =
        isMarket && requesterId === String(order.market_id ?? '');
      if (!isOwnerMarket) {
        this.forbidden(
          "Faqat order egasi bo'lgan market 'created' holatdagi buyurtmani o‘chira oladi",
        );
      }
    } else if (order.status === Order_status.NEW) {
      const isPrivileged = isSuperAdmin || isAdmin;
      // fix #2: menejer ham NEW buyurtmani o'chiradi (registrator kabi) —
      // faqat o'z filiali doirasida (pastdagi branch-scope darvozasi).
      const canDeleteNew =
        isPrivileged || isRegistrator || isManager || isMarket;
      if (!canDeleteNew) {
        this.forbidden(
          "Faqat superadmin/admin/registrator/menejer/market 'new' holatdagi buyurtmani o‘chira oladi",
        );
      }
      /**
       * fix3 C6 (RBAC-04, CODE-01): market faqat O'Z buyurtmasini o'chiradi.
       * Ilgari egalik faqat CREATED uchun tekshirilardi — istalgan market
       * ketma-ket id'lar bo'yicha boshqa marketlarning HQ qabulini kutayotgan
       * NEW buyurtmalarini o'chirib yubora olardi (tiklash faqat SQL bilan).
       * Registrator va menejer bu egalik tekshiruvidan ozod — ularga filial
       * doirasi (pastda) qo'llanadi.
       */
      if (
        !isPrivileged &&
        !isRegistrator &&
        !isManager &&
        (!requesterId || requesterId !== String(order.market_id ?? ''))
      ) {
        this.forbidden("Market faqat o'z buyurtmasini o'chira oladi");
      }
      // fix3 C6 (CODE-03): registrator/menejer — faqat o'z filiali doirasidagisini.
      if (!isPrivileged && (isRegistrator || isManager)) {
        await this.assertOrderInRequesterBranchScope(
          requester,
          order,
          "Bu buyurtma sizning filialingizga tegishli emas — uni o'chira olmaysiz",
        );
      }
    } else if (order.status === Order_status.RECEIVED) {
      if (!isSuperAdmin) {
        this.forbidden(
          "Faqat superadmin 'received' holatdagi buyurtmani o‘chira oladi",
        );
      }
    } else {
      this.badRequest(
        "Faqat 'created', 'new' yoki 'received' holatdagi buyurtmani o‘chirish mumkin",
      );
    }

    const linkedPostId = order.post_id ? String(order.post_id) : null;
    if (
      linkedPostId &&
      (order.status !== Order_status.RECEIVED ||
        order.canceled_post_id ||
        order.current_batch_id ||
        order.return_requested ||
        order.sold_at ||
        Number(order.paid_amount ?? 0) !== 0 ||
        Number(order.paid_online_amount ?? 0) !== 0 ||
        order.holder_type === OrderHolderType.COURIER)
    ) {
      throw new RpcException({
        statusCode: 409,
        message:
          "Pochtadagi buyurtmani faqat jo'natilmagan va to'lovsiz holatda o'chirish mumkin",
      });
    }

    await this.dataSource.transaction(async (tx) => {
      if (linkedPostId) {
        // (yokjwjXG) Order va pochta turli sxemada, lekin bitta Postgres DB'da:
        // sanog'ini va summasini order soft-delete bilan atomik yangilaymiz.
        const posts: Array<{ id: string; status: string }> = await tx.query(
          `SELECT "id", "status" FROM "logistics_schema"."posts"
           WHERE "id" = $1 AND "is_deleted" = false FOR UPDATE`,
          [linkedPostId],
        );
        if (posts[0]?.status !== 'new') {
          throw new RpcException({
            statusCode: 409,
            message:
              "Faqat jo'natilmagan pochtadan buyurtmani o'chirish mumkin",
          });
        }
        // ⚠️ TypeORM UPDATE uchun `[rows, rowCount]` qaytaradi — `.length`
        // to'g'ridan-to'g'ri olinsa doim 2 bo'lib, 0 qatorli holat (parallel
        // o'zgarish) sezilmasdi. `returnedRows` ikkala shaklni ham ochadi.
        const deleted = returnedRows<{ id: string }>(
          await tx.query(
            `UPDATE "order_schema"."orders"
           SET "is_deleted" = true, "deleted_at" = NOW(), "updatedAt" = NOW()
           WHERE "id" = $1 AND "post_id" = $2
             AND "status" = 'received' AND "is_deleted" = false
             AND "deleted_at" IS NULL AND "canceled_post_id" IS NULL
             AND "current_batch_id" IS NULL AND "return_requested" = false
             AND "sold_at" IS NULL AND "paid_amount" = 0
             AND COALESCE("paid_online_amount", 0) = 0
             AND "holder_type" <> 'COURIER'
           RETURNING "id"`,
            [id, linkedPostId],
          ),
        );
        if (!deleted.length) {
          throw new RpcException({
            statusCode: 409,
            message: "Buyurtma holati o'zgargan — qayta yuklab tekshiring",
          });
        }
        await tx.query(
          `UPDATE "logistics_schema"."posts" AS post
           SET "order_quantity" = totals.quantity,
               "post_total_price" = totals.total,
               "updatedAt" = NOW()
           FROM (
             SELECT COUNT(*)::int AS quantity,
                    COALESCE(SUM("total_price"), 0) AS total
             FROM "order_schema"."orders"
             WHERE "post_id" = $1 AND "is_deleted" = false
               AND "deleted_at" IS NULL
           ) AS totals
           WHERE post."id" = $1`,
          [linkedPostId],
        );
      } else {
        order.isDeleted = true;
        await tx.getRepository(Order).save(order);
      }
      // 6kHnNH9j: kuryerga berilmagan ombor buyurtmasi — band bo'shaydi.
      await this.orderWarehouse?.onOrderRemoved(order, requester, tx);
      await this.removeOrderFromSearch(id, tx);
    });

    await this.activityLog.log({
      entity_type: 'Order',
      entity_id: String(id),
      action: ActivityAction.DELETED,
      old_value: {
        status: order.status,
        market_id: order.market_id,
        post_id: linkedPostId,
      },
      ...this.custody.auditActor(requester),
    });

    return successRes({}, 200, `Order #${id} o'chirildi`);
  }

  /**
   * yokjwjXG — superadmin pochta detalidagi savat: buyurtmalarni SHU
   * POCHTADAN o'chirish (`POST /post/delete` → `order.post.delete_orders`).
   *
   * ⚠️ BEKOR QILISH EMAS (`POST /post/cancel` ga tegilmaydi): buyurtma
   * tizimdan soft-delete qilinadi (`is_deleted` + `deleted_at`). Faqat
   * pochtadan chiqarish ishlamaydi — logistics `newPosts()` pochtasiz
   * RECEIVED HQ buyurtmani keyingi yuklashda qayta pochtaga qo'shadi.
   *
   * HAMMASI-YOKI-HECH BIRI, bitta tranzaksiya (order va pochta turli sxemada,
   * lekin bitta Postgres bazasida — `remove()` dagi naqsh):
   *   1. pochta FOR UPDATE — faqat `new` (jo'natilmagan) bo'lsa;
   *   2. buyurtmalar FOR UPDATE ORDER BY id (deadlock'siz tartib);
   *   3. jismoniy/pul cheklovlari (`classifyPostOrders`) — bittasi buzilsa
   *      409, hech narsa o'zgarmaydi;
   *   4. partiya (current_batch_id): PENDING dan chiqariladi va sanog'i
   *      qayta hisoblanadi; SENT — 409 (posilka yo'lda);
   *   5. soft-delete, pochta sanog'i/summasi jonli qatorlardan qayta
   *      hisoblanadi; oxirgi buyurtma o'chsa bo'sh pochta ham o'chadi;
   *   6. tracking "o'chirildi" qatori, qidiruv va hamkor signali — outbox
   *      orqali, AYNI tranzaksiyada (commit bo'lmasa hech biri ketmaydi).
   *
   * Idempotent: allaqachon o'chirilgan id'lar `skipped` da qaytadi.
   */
  async deleteOrdersFromPost(input: {
    post_id?: unknown;
    order_ids?: unknown;
    reason?: unknown;
    requester?: { id?: string; roles?: string[] };
  }) {
    const requester = input?.requester;
    if (!this.hasRole(requester, Roles.SUPERADMIN)) {
      this.forbidden("Pochtadan buyurtmani faqat superadmin o'chira oladi");
    }
    const parsed = parsePostOrderDeleteInput(input ?? {});
    if ('error' in parsed) {
      this.badRequest(parsed.error);
    }
    const { postId, orderIds, reason } = parsed;
    const requesterId = String(requester?.id ?? '').trim() || 'system';
    const trackingRole = this.custody.toTrackingRole(requester?.roles);

    let outcome: PostOrderDeleteOutcome;
    try {
      outcome = await this.dataSource.transaction((tx) =>
        this.deleteOrdersFromPostTx(tx, {
          postId,
          orderIds,
          reason,
          requesterId,
          trackingRole,
          requester,
        }),
      );
    } catch (error) {
      if (error instanceof RpcException) throw error;
      const code = (error as { driverError?: { code?: string } })?.driverError
        ?.code;
      if (code === '55P03') {
        // lock_timeout — pochta yoki buyurtma boshqa amal bilan band.
        throw new RpcException({
          statusCode: 409,
          message:
            "Pochta yoki buyurtma hozir boshqa amal bilan band — birozdan keyin qayta urinib ko'ring",
        });
      }
      this.handleDbError(error);
    }

    // Jurnal — commit'dan KEYIN (activity_log yozuvi xato bersa ham asosiy
    // amal buzilmaydi; `remove()` bilan bir xil).
    const actor = this.custody.auditActor(requester);
    for (const row of outcome.deletedRows) {
      const paidOnline = Number(row.paid_online_amount ?? 0);
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: String(row.id),
        action: ActivityAction.DELETED,
        old_value: {
          status: row.status,
          market_id: row.market_id,
          post_id: postId,
          current_batch_id: row.current_batch_id,
          total_price: Number(row.total_price ?? 0),
        },
        ...actor,
        metadata: {
          reason,
          source: 'post.delete_orders',
          post_id: postId,
          requester_id: requester?.id ?? null,
          requester_roles: requester?.roles ?? [],
          old_status: row.status,
          partner_order: Boolean(row.external_id),
          external_id: row.external_id,
          // (c) Onlayn oldindan to'lov: buyurtma o'chirildi, lekin pul
          // YO'QOLMAYDI — summa va holat shu yerda qayd etiladi, qaytarish
          // (refund) moliya tomonidan alohida, shu yozuv asosida bajariladi.
          ...(paidOnline > 0
            ? {
                paid_online_amount: paidOnline,
                payment_status: row.payment_status,
                paid_online_note:
                  "Onlayn oldindan to'lov bor edi — pul yo'qolmaydi, qaytarish moliya tomonidan alohida bajariladi",
              }
            : {}),
        },
        description: `Buyurtma #${row.id} pochta #${postId} dan o'chirildi. Sabab: ${reason}`,
      });
    }
    if (outcome.deletedRows.length) {
      await this.activityLog.log({
        entity_type: 'Post',
        entity_id: String(postId),
        action: outcome.postDeleted
          ? ActivityAction.DELETED
          : ActivityAction.UPDATED,
        old_value: outcome.postBefore,
        new_value: outcome.postDeleted
          ? null
          : {
              order_quantity: outcome.orderQuantity,
              post_total_price: outcome.postTotalPrice,
            },
        ...actor,
        metadata: {
          reason,
          source: 'post.delete_orders',
          deleted_order_ids: outcome.deletedRows.map((row) => String(row.id)),
          post_deleted: outcome.postDeleted,
          batch_ids: outcome.touchedBatchIds,
        },
        description: outcome.postDeleted
          ? `Pochta #${postId} dagi oxirgi buyurtma o'chirildi — bo'sh pochta o'chirildi`
          : `Pochta #${postId} dan ${outcome.deletedRows.length} ta buyurtma o'chirildi`,
      });
    }

    const deleted = outcome.deletedRows.map((row) => String(row.id));
    return successRes(
      {
        post_id: postId,
        deleted,
        skipped: outcome.skipped,
        post_deleted: outcome.postDeleted,
        order_quantity: outcome.orderQuantity,
        post_total_price: outcome.postTotalPrice,
      },
      200,
      deleted.length
        ? `${deleted.length} ta buyurtma pochtadan o'chirildi`
        : "O'chiriladigan buyurtma qolmadi (hammasi allaqachon o'chirilgan)",
    );
  }

  private async deleteOrdersFromPostTx(
    tx: EntityManager,
    args: {
      postId: string;
      orderIds: string[];
      reason: string;
      requesterId: string;
      trackingRole: string;
      /** VkKDSNNn: ombor bandini bo'shatish (`release`) aktyori. */
      requester?: { id?: string; roles?: string[] };
    },
  ): Promise<PostOrderDeleteOutcome> {
    const { postId, orderIds, reason } = args;
    // Gateway 8 s kutadi — qulf uzoq kutilmasin (55P03 → 409).
    await tx.query(`SET LOCAL lock_timeout = '5s'`);

    const posts = returnedRows<LockedPostRow>(
      await tx.query(
        `SELECT "id", "status", "qr_code_token", "region_id", "courier_id",
                "branch_id", "order_quantity", "post_total_price"
         FROM "logistics_schema"."posts"
         WHERE "id" = $1 AND "is_deleted" = false
         FOR UPDATE`,
        [postId],
      ),
    );
    const post = posts[0];
    if (!post) {
      return this.replayDeletedPost(tx, postId, orderIds);
    }
    if (post.status !== 'new') {
      throw new RpcException({
        statusCode: 409,
        message: `Pochta #${postId} jo'natilgan (holati: ${post.status}) — undan buyurtma o'chirib bo'lmaydi`,
      });
    }

    const rows = returnedRows<LockedPostOrderRow>(
      await tx.query(
        `SELECT "id", "post_id", "status", "is_deleted", "deleted_at",
                "holder_type", "sold_at", "canceled_post_id",
                "return_requested", "paid_amount", "paid_online_amount",
                "payment_status", "current_batch_id", "total_price",
                "extra_cost", "market_id", "source", "external_id", "operator",
                "fulfillment_source"
         FROM "order_schema"."orders"
         WHERE "id" = ANY($1::bigint[])
         ORDER BY "id"
         FOR UPDATE`,
        [orderIds],
      ),
    );
    const plan = classifyPostOrders(postId, orderIds, rows);

    // (b) Partiya: qulf orderlardan KEYIN, id tartibida.
    const batchIds = [
      ...new Set(
        plan.toDelete
          .map((row) => String(row.current_batch_id ?? '').trim())
          .filter(Boolean),
      ),
    ].sort();
    let pendingBatchIds: string[] = [];
    if (batchIds.length) {
      const batches = returnedRows<LockedBatchRow>(
        await tx.query(
          `SELECT "id", "status"
           FROM "order_schema"."branch_transfer_batches"
           WHERE "id" = ANY($1::bigint[]) AND "is_deleted" = false
           ORDER BY "id"
           FOR UPDATE`,
          [batchIds],
        ),
      );
      const items = returnedRows<LockedBatchItemRow>(
        await tx.query(
          `SELECT "batch_id", "order_id", "sent_at"
           FROM "order_schema"."branch_transfer_batch_items"
           WHERE "batch_id" = ANY($1::bigint[])
             AND "order_id" = ANY($2::bigint[])
             AND "is_deleted" = false`,
          [batchIds, plan.toDelete.map((row) => String(row.id))],
        ),
      );
      const batchCheck = classifyBatchBlockers(plan.toDelete, batches, items);
      plan.blocked.push(...batchCheck.blocked);
      pendingBatchIds = batchCheck.pendingBatchIds;
    }

    if (plan.blocked.length) {
      throw new RpcException({
        statusCode: 409,
        message: describePostOrderDeleteBlocked(plan.blocked),
        data: { post_id: postId, blocked: plan.blocked },
      });
    }

    const postBefore = {
      status: post.status,
      order_quantity: Number(post.order_quantity ?? 0),
      post_total_price: Number(post.post_total_price ?? 0),
    };
    if (!plan.toDelete.length) {
      return {
        deletedRows: [],
        skipped: plan.skipped,
        postDeleted: false,
        orderQuantity: postBefore.order_quantity,
        postTotalPrice: postBefore.post_total_price,
        postBefore,
        touchedBatchIds: [],
      };
    }

    const deleteIds = plan.toDelete.map((row) => String(row.id));
    const deleted = returnedRows<{ id: string }>(
      await tx.query(
        `UPDATE "order_schema"."orders"
         SET "is_deleted" = true, "deleted_at" = NOW(),
             "current_batch_id" = NULL, "updatedAt" = NOW()
         WHERE "id" = ANY($1::bigint[]) AND "post_id" = $2
           AND "is_deleted" = false AND "deleted_at" IS NULL
         RETURNING "id"`,
        [deleteIds, postId],
      ),
    );
    if (deleted.length !== deleteIds.length) {
      // Qulf ostida bo'lishi mumkin emas — lekin bo'lsa, butun tranzaksiya
      // qaytadi (hammasi-yoki-hech biri).
      throw new RpcException({
        statusCode: 409,
        message:
          "Buyurtmalar holati o'zgargan — sahifani yangilab qayta urinib ko'ring",
      });
    }

    // VkKDSNNn: ombor buyurtmasi (viloyat yoki Markaziy) — band bo'shaydi
    // (`release` lenient, outbox, AYNI tranzaksiyada; `remove()` bilan bir
    // xil). Kuryerga berilgan buyurtma bu yerga yetmaydi (`classifyPostOrders`).
    for (const row of plan.toDelete) {
      if (row.fulfillment_source !== 'WAREHOUSE') continue;
      await this.orderWarehouse?.onOrderRemoved(
        { id: String(row.id), fulfillment_source: 'WAREHOUSE' },
        args.requester,
        tx,
      );
    }

    // (b) PENDING partiyadan chiqarish + sanog'ini itemlardan qayta hisoblash.
    for (const batchId of pendingBatchIds) {
      await tx.query(
        `UPDATE "order_schema"."branch_transfer_batch_items"
         SET "is_deleted" = true, "updatedAt" = NOW()
         WHERE "batch_id" = $1 AND "order_id" = ANY($2::bigint[])
           AND "is_deleted" = false`,
        [batchId, deleteIds],
      );
      const recount = returnedRows<{ order_count: number | string }>(
        await tx.query(
          `UPDATE "order_schema"."branch_transfer_batches" AS batch
           SET "order_count" = totals.quantity,
               "total_price" = totals.total,
               "updatedAt" = NOW()
           FROM (
             SELECT COUNT(*)::int AS quantity,
                    COALESCE(SUM("snapshot_price"), 0) AS total
             FROM "order_schema"."branch_transfer_batch_items"
             WHERE "batch_id" = $1 AND "is_deleted" = false
           ) AS totals
           WHERE batch."id" = $1
           RETURNING batch."order_count"`,
          [batchId],
        ),
      );
      const remaining = Number(recount[0]?.order_count ?? 0);
      if (remaining === 0) {
        // Bo'sh qolgan PENDING partiya — bekor (ro'yxatda 0 ta posilkali
        // "kutilmoqda" partiya osilib qolmasin). Tarix qatori — mavjud
        // CANCELLED amali bilan (yangi enum qiymati = migratsiya, kerak emas;
        // qisman chiqarish esa buyurtma jurnalida `current_batch_id` bilan).
        await tx.query(
          `UPDATE "order_schema"."branch_transfer_batches"
           SET "status" = $2, "cancelled_at" = NOW(), "updatedAt" = NOW()
           WHERE "id" = $1 AND "status" = $3`,
          [
            batchId,
            BranchTransferBatchStatus.CANCELLED,
            BranchTransferBatchStatus.PENDING,
          ],
        );
        const historyRepo = tx.getRepository(BranchTransferBatchHistory);
        await historyRepo.save(
          historyRepo.create({
            batch_id: batchId,
            user_id: /^\d+$/.test(args.requesterId) ? args.requesterId : '0',
            action: BranchTransferBatchAction.CANCELLED,
            notes:
              `Pochta #${postId} dan o'chirilgan buyurtma(lar) partiyadan ` +
              `chiqarildi (${deleteIds.join(', ')}) — partiya bo'sh qoldi. ` +
              `Sabab: ${reason}`,
          }),
        );
      }
    }

    // Pochta sanog'i/summasi — jonli qatorlardan (remove() bilan bir xil SQL).
    const totals = returnedRows<{
      order_quantity: number | string;
      post_total_price: number | string;
    }>(
      await tx.query(
        `UPDATE "logistics_schema"."posts" AS post
         SET "order_quantity" = totals.quantity,
             "post_total_price" = totals.total,
             "updatedAt" = NOW()
         FROM (
           SELECT COUNT(*)::int AS quantity,
                  COALESCE(SUM("total_price"), 0) AS total
           FROM "order_schema"."orders"
           WHERE "post_id" = $1 AND "is_deleted" = false
             AND "deleted_at" IS NULL
         ) AS totals
         WHERE post."id" = $1
         RETURNING post."order_quantity", post."post_total_price"`,
        [postId],
      ),
    );
    const orderQuantity = Number(totals[0]?.order_quantity ?? 0);
    const postTotalPrice = Number(totals[0]?.post_total_price ?? 0);

    // Oxirgi buyurtma o'chdi — bo'sh pochta ham o'chadi. HARD delete,
    // logistics `deletePost` (postRepo.remove) bilan bir xil: logistics
    // pochtalarni `is_deleted` bo'yicha FILTRLAMAYDI (soft o'chirilgan pochta
    // ro'yxatlarda qolardi), `newPosts` esa yo'q pochtaga ishora qilgan
    // RECEIVED buyurtmani yetim deb qayta tiklaydi (LOG-01) — poyga xavfsiz.
    let postDeleted = false;
    if (orderQuantity === 0) {
      const removed = returnedRows<{ id: string }>(
        await tx.query(
          `DELETE FROM "logistics_schema"."posts"
           WHERE "id" = $1 AND "status" = 'new'
           RETURNING "id"`,
          [postId],
        ),
      );
      postDeleted = removed.length > 0;
    }

    // Tracking "o'chirildi" — holat o'zgarmaydi (from = to), shuning uchun
    // bildirishnoma ketmaydi (`resolveOrderNotificationType` from===to → null).
    const trackingRepo = tx.getRepository(OrderTracking);
    for (const row of plan.toDelete) {
      const status = row.status as Order_status;
      await this.custody.createTrackingEvent(
        {
          order_id: String(row.id),
          from_status: status,
          to_status: status,
          action: 'deleted_from_post',
          old_value: {
            status,
            post_id: postId,
            current_batch_id: row.current_batch_id,
          },
          new_value: { is_deleted: true, post_id: postId },
          changed_by: args.requesterId,
          changed_by_role: args.trackingRole,
          description: `Buyurtma pochta #${postId} dan o'chirildi (superadmin)`,
          metadata: {
            reason,
            post_id: postId,
            post_deleted: postDeleted,
            ...(Number(row.paid_online_amount ?? 0) > 0
              ? { paid_online_amount: Number(row.paid_online_amount) }
              : {}),
          },
          note: reason,
        },
        trackingRepo,
      );
    }

    // Qidiruv — har buyurtma indeksdan chiqadi, pochta yozuvi yangilanadi
    // (yoki o'chadi). Outbox, AYNI tranzaksiyada.
    for (const id of deleteIds) {
      await this.removeOrderFromSearch(id, tx);
    }
    if (postDeleted) {
      await this.outbox.enqueue(
        'SEARCH',
        'search.index.remove',
        { source: 'logistics', type: 'post', sourceId: postId },
        { manager: tx },
      );
    } else {
      await this.outbox.enqueue(
        'SEARCH',
        'search.index.upsert',
        {
          source: 'logistics',
          type: 'post',
          sourceId: postId,
          title: `Post #${postId}`,
          content: [post.qr_code_token, post.region_id, post.courier_id, 'new']
            .filter(Boolean)
            .join(' '),
          tags: ['logistics', 'post', 'new'],
          metadata: {
            region_id: post.region_id,
            courier_id: post.courier_id,
            order_quantity: orderQuantity,
            post_total_price: postTotalPrice,
            status: 'new',
          },
        },
        { manager: tx },
      );
    }

    // (a) Hamkor/tashqi buyurtma — "bekor qilindi" signali va bog'lanishni
    // yopish. Outbox orqali: tranzaksiya qaytsa signal ham ketmaydi.
    for (const row of plan.toDelete) {
      await this.queueDeletedExternalOrderSync(row, postId, reason, tx);
    }

    return {
      deletedRows: plan.toDelete,
      skipped: plan.skipped,
      postDeleted,
      orderQuantity: postDeleted ? 0 : orderQuantity,
      postTotalPrice: postDeleted ? 0 : postTotalPrice,
      postBefore,
      touchedBatchIds: pendingBatchIds,
    };
  }

  /**
   * Pochta topilmadi. Agar so'ralgan HAMMA buyurtma allaqachon o'chirilgan va
   * aynan shu pochtaga tegishli bo'lsa — bu takroriy so'rov (pochta oldingi
   * chaqiruvda oxirgi buyurtma bilan birga o'chgan): 200, hammasi `skipped`.
   * Aks holda 404.
   */
  private async replayDeletedPost(
    tx: EntityManager,
    postId: string,
    orderIds: string[],
  ): Promise<PostOrderDeleteOutcome> {
    const rows = returnedRows<{
      id: string;
      post_id: string | null;
      is_deleted: boolean;
      deleted_at: Date | string | null;
    }>(
      await tx.query(
        `SELECT "id", "post_id", "is_deleted", "deleted_at"
         FROM "order_schema"."orders"
         WHERE "id" = ANY($1::bigint[])`,
        [orderIds],
      ),
    );
    const allDeletedHere =
      rows.length === orderIds.length &&
      rows.every(
        (row) =>
          (row.is_deleted === true || row.deleted_at != null) &&
          String(row.post_id ?? '') === postId,
      );
    if (!allDeletedHere) {
      this.notFound(`Pochta #${postId} topilmadi`);
    }
    return {
      deletedRows: [],
      skipped: [...orderIds],
      postDeleted: true,
      orderQuantity: 0,
      postTotalPrice: 0,
      postBefore: null,
      touchedBatchIds: [],
    };
  }

  /**
   * (a) O'chirilgan hamkor/tashqi buyurtma uchun "bekor qilindi" signali.
   *
   * - Partner API (BeePost va b.): `integration.partner.shipment.detach` —
   *   integration-service avval mavjud `enqueuePartnerWebhook` bilan
   *   `status: 'cancelled'` webhookini navbatga qo'yadi (hamkor lug'atida
   *   terminal "Bekor qilindi"; BeePost uni CANCELLED/terminal_action
   *   'cancel' ga moslaydi), keyin `partner_shipment_refs` bog'lanishini
   *   yopadi — hamkor ayni `external_order_id` bilan qayta yaratsa YANGI
   *   buyurtma ochiladi, eski o'chirilgan id qaytmaydi.
   * - Eski ExternalIntegration (`operator = external_*`): mavjud
   *   `integration.sync.enqueue` (`queueExternalStatusSync` bilan bir xil).
   *
   * Pul maydonlari ATAYLAB `null`/0: buyurtma sotilmagan, hamkor uni qarz
   * hisobiga qo'shmasin (`queueExternalStatusSync` izohiga qarang).
   */
  private async queueDeletedExternalOrderSync(
    row: LockedPostOrderRow,
    postId: string,
    reason: string,
    tx: EntityManager,
  ): Promise<void> {
    const externalId = String(row.external_id ?? '').trim();
    if (!externalId) return;
    await this.outbox.enqueue(
      'INTEGRATION',
      'integration.partner.shipment.detach',
      {
        order_id: String(row.id),
        external_order_id: externalId,
        action: 'canceled',
        old_status: row.status,
        new_status: Order_status.CANCELLED,
        reason,
        post_id: postId,
        cod_collected: 0,
        market_paid_amount: 0,
        collected_from_customer: null,
        elchi_fee: null,
        market_amount: null,
        total_price: Number(row.total_price ?? 0),
        extra_cost: Number(row.extra_cost ?? 0),
      },
      { manager: tx },
    );
    if (String(row.operator ?? '').startsWith('external_')) {
      await this.outbox.enqueue(
        'INTEGRATION',
        'integration.sync.enqueue',
        {
          order_id: String(row.id),
          external_order_id: externalId,
          operator: row.operator,
          action: 'canceled',
          old_status: row.status,
          new_status: Order_status.CANCELLED,
        },
        { manager: tx },
      );
    }
  }

  // ==================== Enrichment Helpers ====================
}
