import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  GatewayTimeoutException,
  GoneException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { IsArray, IsNotEmpty, IsString } from 'class-validator';
import { ClientProxy } from '@nestjs/microservices';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiServiceUnavailableResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { firstValueFrom, TimeoutError, timeout } from 'rxjs';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import {
  applyRollbackDecisions,
  fetchRollbackDecisions,
} from './order-rollback-field';
import {
  applyHandoverStatuses,
  fetchHandoverStatuses,
  handoverRolesOf,
} from './order-handover-field';
import { UserThrottlerGuard } from './auth/user-throttler.guard';
import { SCAN_THROTTLE } from './auth/scan-throttle';
import { AllowTelegramScanScope } from './auth/telegram-scan-scope.guard';
import { Throttle } from '@nestjs/throttler';
import { BodyStatusCodeInterceptor } from './body-status-code.interceptor';
import { AiStatusPoller } from './ai/ai-status.poller';
import { verifyAiOrders } from './ai-order/verify-ai-orders';
import {
  AI_CONFIRM_CONCURRENCY,
  AI_CONFIRM_DEADLINE_MS,
  AI_CONFIRM_REASON_TEXT,
  AI_DEDUPE_PREFIX,
  AI_PARSE_TOTAL_BUDGET_MS,
  AI_RESOLVE_TIMEOUT_MS,
  aiOrderSignature,
  runInLanes,
  toConfirmFailure,
  toParseFailure,
  type AiParseFailure,
  type AiParseFailureReason,
} from './ai-order/ai-order.helpers';
import {
  AI_DEFINITELY_NOT_CREATED_CODES,
  AI_WALLET_RPC_TIMEOUT_MS,
  isAiBillableRoles,
  walletConfirmFailure,
  walletParseFailure,
  walletParseInfo,
  type AiWalletParseInfo,
} from './ai-order/ai-billing';
import {
  AiImageDecodeError,
  aiProcessedImageMaxBytes,
  downscaleAiImages,
  toBase64Images,
} from './ai-order/ai-image-resize';
import {
  AI_IMAGE_STORE,
  AiImageStore,
  type AiImageRef,
} from '@app/common/ai/ai-image-store';
import { observeAiParseStage } from './ai-order/ai-parse-metrics';
import {
  AI_REPLACEMENT_FETCH_LIMIT,
  AI_REPLACEMENT_LOOKUP_TIMEOUT_MS,
  AI_REPLACEMENT_MIN_BUDGET_MS,
  aiReplacementCustomerIds,
  aiReplacementPhone9,
  applyAiReplacement,
  isAiReplacementPreview,
  pickAiReplacementRows,
  toAiReplacementCandidates,
  type AiReplacementFound,
} from './ai-order/ai-replacement';
import {
  aiStableRequestId,
  buildPreviewSnapshots,
  computeEditedFields,
  computeFieldCorrections,
} from './ai-order/ai-edited-fields';
import { missingAckChecks, requiredAckChecks } from './ai-order/ai-ack-checks';
import { recordAiAck, type AiAckOutcome } from './ai-order/ai-ack-metrics';
import {
  AiConfirmOrderDto,
  AiConfirmRequestDto,
  AiParseRequestDto,
} from './dto/ai-order.swagger.dto';
import {
  AssignOrdersToCourierRequestDto,
  CouldNotDeliverOrderRequestDto,
  CreateOrderByTelegramBotRequestDto,
  CreateExternalOrderRequestDto,
  ExtraCostApprovalDecisionDto,
  InitiateOrderReturnRequestDto,
  CreateOrderRequestDto,
  HandoverCancelledOrdersToMarketRequestDto,
  OrdersArrayDto,
  MarketConfirmOrdersDto,
  OrderListReceiptPageDto,
  OrderReceiptFieldsDto,
  ReceiveByScanDto,
  ExternalDuplicateCheckDto,
  PartlySellOrderRequestDto,
  RollbackOrderRequestDto,
  ScanAssignOrderRequestDto,
  SellOrderRequestDto,
  CancelOrderRequestDto,
  CourierBulkSellRequestDto,
  CourierBulkCancelRequestDto,
  UpdateOrderByIdRequestDto,
} from './dto/order.swagger.dto';
import {
  courierBulkOrderIdempotencyKey,
  normalizeCourierBulkOrderIds,
  runCourierBulkSequential,
  soldForCourierNoticeOf,
  type CourierBulkActionKind,
  type SoldForCourierNotice,
} from './order-bulk/courier-bulk-action';
import { SetOrderSpecialCategoriesRequestDto } from './order-create/order-special-categories';
import { AssignOrderOperatorRequestDto } from './order-create/order-assign-operator.dto';
import {
  ORDER_INTAKE_STATE_DESCRIPTION,
  UpdateOrderIntakeSettingsRequestDto,
} from './order-create/order-intake';
import {
  AI_IMAGE_RAW_MAX_BYTES,
  AI_IMAGES_TOTAL_MAX_BYTES,
  AI_MAX_IMAGES,
  AI_RPC_TIMEOUT_MS,
  AI_TEXT_MAX_CHARS,
  CANCEL_RETURN_STAGES,
  COURIER_HOLD_FILTERS,
  COURIER_HOLD_FORBIDDEN_MESSAGE,
  COURIER_HOLD_ROLES,
  canViewCourierHold,
  parseCourierHoldFilter,
  ORDER_OVERDUE_FORBIDDEN_MESSAGE,
  ORDER_OVERDUE_HOLDERS,
  ORDER_OVERDUE_HOURS,
  canViewOrderOverdue,
  parseOrderOverdueHolders,
  parseOrderOverdueHours,
  courierPostOrdersQuery,
  FULFILLMENT_SOURCES,
  WAREHOUSE_KINDS,
  Order_status,
  isOrderListStatusFilterValue,
  ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE,
  ORDER_LIST_STATUS_FILTER_VALUES,
  parseCancelReturnStages,
  RMQ_FIRE_AND_FORGET_TIMEOUT,
  Roles as RoleEnum,
  Where_deliver,
  matchesDeclaredType,
  normalizePersonName,
  normalizeUzPhone,
  ORDER_INTAKE_RPC,
  parseUzPhoneSearch,
  recordReceiveByScanOutcome,
  requestContext,
  AI_CHECKS_NOT_ACKNOWLEDGED,
  AI_CHECKS_UNAVAILABLE,
  AI_DRAFT_ITEM_NOT_FOUND,
  AI_DRAFT_NOT_FOUND,
  AI_DRAFT_REQUIRED,
  AI_FAST_RMQ_NAME,
  AI_WALLET_CMD,
  type AiWalletFinalizeRequest,
  type AiWalletFinalizeResponse,
  type AiWalletGateRequest,
  type AiWalletGateResponse,
  type AiWalletReserveRequest,
  type AiWalletReserveResponse,
  type AiAuditedField,
  type AiFieldCorrections,
  type AiImageMediaType,
  type AiParseTimings,
  type AiDraftConfirmContext,
  type AiDraftLinkItem,
  type AiDraftTrace,
  type AiHealthState,
  type AiOrderExtractRequest,
  type AiOrderExtractResponse,
  type OrderFulfillmentMode,
  resolveOrderRollbackReason,
} from '@app/common';
import { successRes } from '../../../libs/common/helpers/response';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { sendPrivateFileBytes } from './private-file-bytes';
import {
  PROOF_OPERATION_TIMEOUT_MS,
  type UploadedProofFile,
  uploadProofFile,
  withUploadedProof,
} from './order-proof-upload';
import {
  ORDER_QR_LOOKUP_ROLES,
  assertQrOrderVisible,
} from './auth/order-qr-visibility';
import {
  type QrOrderBranchScope,
  createQrOrderBranchScope,
  qrOrderBranchScopeRpcDeps,
} from './auth/order-qr-branch-scope';
import {
  projectOrderPayloadForRoles,
  projectOrderSettlementForRoles,
} from './auth/order-role-projection';
import {
  BranchContactLoader,
  branchContactScope,
  withBranchContact,
} from './contacts/branch-contact';
import {
  ProblemContactsService,
  attachProblemContacts,
} from './contacts/problem-contacts.service';
import {
  projectOrderTrackingForRoles,
  trackingAudienceForRoles,
} from './auth/order-tracking-projection';
import { attachTrackingAuditRefs } from './audit/tracking-audit-refs';
import {
  expandMaskedStatusFilter,
  maskMarketPaymentStatus,
  maskSettlementView,
  maskTrackingEvents,
  shouldMaskMarketPayment,
} from './auth/order-market-status-mask';
import {
  LogistRegionScopeService,
  isLogistRequester,
  isRowInLogistRegions,
  projectLogistPayload,
  resolveLogistRegionFilter,
} from './auth/logist-scope';
import {
  mapOrderCreateInProgress,
  readOrderCreateIdempotencyKey,
  resolveOrderCreateRequestId,
} from './order-create/order-create-idempotency';
import {
  assertOrderCreateContent,
  orderCreateDistrictId,
} from './order-create/order-create-content';
import {
  resolveOrderOperatorPhones,
  type OrderMarketPhonePolicy,
} from './order-create/order-operator-phone';
import {
  type ChosenOrderOperator,
  MARKET_OPERATOR_SELECTABLE_CMD,
  resolveChosenOrderOperator,
} from './order-create/order-chosen-operator';
import {
  isOperatorMarket,
  OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
  OPERATOR_MARKET_FOREIGN_MESSAGE,
  operatorMarketScopeFromProfile,
  operatorReadMarkets,
  operatorReadMarketsPayload,
  pickOperatorMarket,
  resolveOperatorMarketScope,
  type OperatorMarketScope,
} from './auth/market-operator-market';
import {
  isOrderQrLightView,
  isRpcNotFoundError,
  sendOrderQrLight,
} from './order-qr-light-view';
import { describeScanCodeShape } from './scan-code-shape';
import { scanOrderSummary } from './order-scan-summary';
import {
  ORDER_EXPORT_PAGE_SIZE,
  ORDER_EXPORT_PAGE_TIMEOUT_MS,
  streamOrdersXlsx,
  type OrderExportPage,
} from './order-export/orders-xlsx.export';
import { orderExportSubtitle } from './order-export/order-export-subtitle';
import { assertExtraCostReason } from './extra-cost-reason';

/**
 * (BOT-3d) Kuryer amali so'rovi. `Idempotency-Key` `req.headers` dan o'qiladi
 * (`@Headers()` emas — Swagger uni majburiy parametr qilib chiqarardi; hujjat
 * `@ApiHeader({ required: false })` da).
 */
type CourierOpRequest = {
  user: JwtUser;
  headers?: Record<string, unknown>;
  /**
   * Ega 2026-12-18: «Tezkor amal» ichki bayrog'i — menejer kuryer nomidan
   * sotsa kuryerga xabar har buyurtmada emas, yakunda jamlab yuboriladi.
   */
  courierNotice?: 'batch';
};

interface JwtUser {
  sub: string;
  username: string;
  roles: string[];
  branch_id?: string | null;
}

type BranchAssignment = {
  branch_id?: string | null;
  role?: string | null;
};

/** GET /orders filtrlari (sahifalashsiz) — findAll va eksport uchun umumiy. */
type OrderListFilters = {
  market_id?: string;
  customer_id?: string;
  status?: string | string[];
  search?: string;
  start_day?: string;
  end_day?: string;
  courier?: string;
  region_id?: string;
  district_id?: string;
  branch_id?: string;
  courier_ids?: string | string[];
  fetch_all?: string;
  source?: string;
  courier_id?: string;
  where_deliver?: string;
  sort_by?: string;
  sort_dir?: string;
  cancelled_inventory?: string;
  /** 6kHnNH9j: «Ombordan» filtri — HQ | WAREHOUSE. */
  fulfillment_source?: string;
  /** VkKDSNNn: aniq ombor — `warehouses.id` (musbat butun son). */
  warehouse_id?: string;
  /** VkKDSNNn: ombor turi — HQ (Markaziy ombordan) | REGIONAL (viloyat omboridan). */
  warehouse_kind?: string;
  /**
   * LFNLeSpu (BG4): bekor bosqichi filtri — `courier,in_transit,branch,hq,market`
   * (vergul yoki massiv, OR). Ta'rif BG1 `return_stage` bilan AYNAN bir xil.
   */
  cancel_stage?: string | string[];
  /**
   * onXzDc5n: kuryerdagi buyurtmalar — `any` | `near_48` (36–48 soat) |
   * `over_48` (48–72) | `over_72` (≥ 72). E01: `none` — ochiq, lekin kuryer
   * qo'lida emas («Qaytgan» chipi). Faqat SA/admin, menejer, kuryer,
   * market — boshqa rol 403; noto'g'ri qiymat 400.
   */
  courier_hold?: string | string[];
  /**
   * «Limitdan oshganlar» (ega 2026-12-23): `24` | `48` | `72` — kuryerda,
   * filialda, HQ'da hozirgi joyida shu soatdan ko'p turgan ochiq buyurtmalar.
   * SA/admin, menejer, logist, kuryer, market — boshqa rol 403; noto'g'ri 400.
   */
  overdue?: string | string[];
  /** `overdue` bilan: `COURIER` | `BRANCH` | `HQ` (vergul — bir nechtasi). */
  holder?: string | string[];
  /**
   * «Pul holati» (ega 2026-12-07 «Topshirish»): `open` (topshirilmagan) |
   * `partial` (qisman / oldindan topshirilgan) | `handed` (topshirilgan) —
   * ro'yxatdagi `handover` belgisi bilan AYNI guruh. Faqat kuryer, menejer,
   * filial, superadmin, admin — boshqa rol 403; noto'g'ri qiymat 400.
   */
  cash_handover?: string;
};

type OrderListRequest =
  | {
      kind: 'courier_cancelled';
      roles: string[];
      pagination: { page: number; limit: number };
      filters: Record<string, unknown>;
    }
  | {
      kind: 'query';
      roles: string[];
      pagination: { page: number; limit: number };
      query: Record<string, unknown>;
      /** 4BftLLnc: logist doirasi — javob qatorlari shu to'plam bilan qayta tekshiriladi. */
      logistRegionIds?: string[];
    }
  | {
      // 4BftLLnc: viloyat biriktirilmagan logist — bo'sh ro'yxat (403 emas).
      kind: 'empty';
      roles: string[];
      pagination: { page: number; limit: number };
    };

/**
 * 5Yy6r6UI (BG1) — buyurtma javobidagi bekor bosqichi (Swagger tavsifi).
 * Hisob order-service `cancel-return/cancel-return.ts` da.
 */
const CANCEL_RETURN_RESPONSE_DOC =
  '5Yy6r6UI (BG1): every order row has `return_stage` (`courier` | `in_transit` | `branch` | `hq` | `market` | null) ' +
  'and `cancel_return` (null unless the order is cancelled / returned to market): ' +
  '`{ stage, place_type: "COURIER" | "BRANCH" | "HQ" | null, place_id, place_name, received_at, sent_at, ' +
  'handed_over_at, handover_method: "qr" | "manual" | "no_qr" | "pin" | null }`. ' +
  'Place = where the parcel is now (courier name / branch or HQ name); `in_transit` — destination; `market` — where it ' +
  'was handed over. `received_at` (branch/hq) — since when it is at that place (last cancelled-post receipt, else ' +
  'custody time); `sent_at` (in_transit); `handed_over_at` + `handover_method` (market, fL79tFbs BG2; null method = ' +
  'legacy/unknown). Cancelled before intake (never left the market) — both null. No money fields; same for every role. ' +
  'Rows also carry `handover_notified_at` (first time the market was told about this parcel — daily 20:00 digest) and ' +
  '`handover_escalated_at` (deprecated: the admin escalation was removed, no longer written) — ISO or null; ' +
  'FE warns on `received_at` age ≥ 3 / ≥ 7 days.';

/**
 * LFNLeSpu (BG4) — GET /orders (va eksport) `cancel_stage` filtri (Swagger).
 */
const CANCEL_STAGE_QUERY_DOC =
  'LFNLeSpu (BG4): cancel-return stage filter — comma list (or repeated param) of ' +
  '`courier`, `in_transit`, `branch`, `hq`, `market` (OR, case-insensitive). Same definition as the row `return_stage` ' +
  '(filter == badge): courier = cancelled + held by courier; in_transit = `cancelled (sent)`; branch = cancelled + held ' +
  'by branch (received, not in a return post); hq = cancelled + held by HQ; market = handed over to market ' +
  '(`returned_to_market`, warehouse returns excluded, plus pre-F4 `closed` / cancelled held by the market). Combined with all other filters and the role scope (AND); with ' +
  '`cancel_stage` the implicit cancelled-inventory tab mode is off. Unknown value — 400.';

const CASH_HANDOVER_QUERY_DOC =
  '«Pul holati» filtri (ega 2026-12-07): `open` — topshirilmagan, `partial` — qisman yoki oldindan topshirilgan ' +
  "puldan yopiladi, `handed` — topshirilgan. Guruh ro'yxatdagi `handover` belgisi bilan AYNI: kuryer — o'z bo'g'ini " +
  "(kuryer → filial / HQ); menejer / filial / superadmin — eng ilg'or bo'g'in (filial → HQ; pul hali kuryerda bo'lsa — " +
  "kuryer bo'g'ini). «Topshiriladigan pul yo'q» hech biriga kirmaydi. Faqat courier, manager, branch, superadmin, admin " +
  "— boshqa rol 403; noto'g'ri qiymat 400. Boshqa filtrlar bilan AND.";
const CASH_HANDOVER_FILTERS = ['open', 'partial', 'handed'] as const;

const ORDER_OVERDUE_QUERY_DOC =
  "«Limitdan oshganlar» (ega 2026-12-23): `24` | `48` | `72` soat. Bizning qo'limizdagi (holder COURIER / BRANCH / HQ) " +
  "ochiq buyurtmalar — qabul qilingan, yo'lda, kutilmoqda, mijoz kutilmoqda, bekor (marketga topshirilmagan), bekor — " +
  "jo'natilgan — hozirgi joyida (`last_handover_at`, bo'sh bo'lsa yaratilgan payt) shu soatdan ko'p turgani. Muddat " +
  "(limit) — kuryer muddati 48 soat (filial / HQ uchun alohida muddat yo'q). `sort_by` berilmasa — eng uzoq turgani " +
  'birinchi. Boshqa filtrlar va rol doirasi bilan AND. Faqat superadmin, admin, manager, logist, courier, market — ' +
  "boshqa rol 403; noto'g'ri qiymat 400.";
const ORDER_OVERDUE_HOLDER_QUERY_DOC =
  '`overdue` bilan: qayerda turgani — `COURIER` (kuryerda), `BRANCH` (filialda), `HQ` (Bosh ofisda); vergul bilan bir ' +
  "nechtasi. Bo'sh — hammasi. `overdue` siz yoki noto'g'ri qiymat — 400.";
const CASH_HANDOVER_FORBIDDEN_MESSAGE =
  '«Pul holati» filtri faqat kuryer, menejer va superadmin uchun';

const WAREHOUSE_ID_QUERY_MAX = BigInt('9223372036854775807');
/** VkKDSNNn: `warehouse_id` — musbat bigint (aks holda PG «out of range» 500). */
const isWarehouseIdQuery = (value: string): boolean =>
  /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= WAREHOUSE_ID_QUERY_MAX;

/** VkKDSNNn — GET /orders ombor filtrlari (Swagger tavsifi). */
const FULFILLMENT_SOURCE_QUERY_DOC =
  '6kHnNH9j: «Ombordan» — WAREHOUSE (viloyat ombori yoki Markaziy ombor), HQ — hozirgi oqim. Javob qatorida ' +
  '`fulfillment_source` va `warehouse: { id, name, branch_id, kind } | null` (VkKDSNNn: `kind` — REGIONAL | HQ | null). ' +
  'Aniq ombor — `warehouse_id`; ombor turi — `warehouse_kind=HQ` (Markaziy ombordan) | `REGIONAL` (viloyat omboridan).';
const WAREHOUSE_ID_QUERY_DOC =
  'VkKDSNNn: aniq ombor (`warehouses.id`, musbat butun son) — `order.warehouse_id`. Noto‘g‘ri qiymat — 400.';
const WAREHOUSE_KIND_QUERY_DOC =
  'VkKDSNNn: ombor turi (katta-kichik harf farqsiz). HQ — Markaziy ombordan (fulfillment_source=WAREHOUSE va ' +
  'home_branch_id = HQ filiali); REGIONAL — viloyat omboridan (WAREHOUSE, home_branch_id ≠ HQ). Boshqa filtrlar bilan ' +
  'AND. Noto‘g‘ri qiymat — 400; HQ filiali aniqlanmasa — 503 (qayta urinib ko‘ring).';

/**
 * ai-parse rasmi (multer memoryStorage) — RAM'da; WHMAIqyo #3: kichraytirilgan
 * nusxasi vaqtinchalik saqlovga (MinIO `ai-tmp/`, TTL 1 soat) yoziladi.
 */
type UploadedAiImage = {
  originalname?: string;
  mimetype: string;
  size?: number;
  buffer: Buffer;
};

/** ai-confirm natijasi — har kiruvchi buyurtmaga AYNAN bitta, `index` bo'yicha. */
type AiConfirmResult = {
  index: number;
  ok: boolean;
  order_id?: string;
  /** Odam o'qiydigan o'zbekcha sabab — frontend uni o'zgartirmasdan ko'rsatadi. */
  reason?: string;
  /** Mashina kaliti (district_not_found, duplicate_recent, ...). */
  code?: string;
  /**
   * Aniqroq sabab — #658 UPPER_CASE kodi (faqat `ok:false`, bo'lsa):
   * `OPERATOR_PHONE_REQUIRED`, `CHOSEN_OPERATOR_NOT_SELECTABLE`,
   * `CHOSEN_OPERATOR_SELF_ONLY` (`code` — avvalgidek `create_failed`).
   * Mijozlar `reason` matnini tahlil qilmasin — shu maydonni tekshirsin.
   */
  reason_code?: string;
  /**
   * Cp2v3ZJ7 #3: faqat `ok:true` da — `true` bo'lsa buyurtma AVVAL (shu
   * draft bandi bilan) yaratilgan, bu chaqiruv uni qayta YARATMADI.
   */
  idempotent_replay?: boolean;
  /**
   * Ega 2026-12-09: faqat `ok:true` da — buyurtma `created` (market bot
   * guruhida tasdiqlanguncha Elchi xodimlariga ko'rinmaydi).
   */
  awaiting_market_confirm?: boolean;
};

/**
 * `successRes` konverti (`{statusCode, message, data}`). `successRes` o'zi
 * `data: any` qaytaradi — AI endpointlari javobi shu tip bilan aniq
 * ko'rsatiladi (frontend shartnomasi kompilyator nazoratida bo'lsin).
 */
type AiSuccessEnvelope<T> = { statusCode: number; message: string; data: T };

/**
 * ai-parse javobi — Elchi-Frontend `AiParseResponse`
 * (src/entities/ai-order/types.ts) bilan AYNAN bir xil YASSI shakl:
 * muvaffaqiyatda `{ok:true, orders, draft_id}`, AI holatlarida
 * `{ok:false, reason, message, scope?, reset_at?}` (`toParseFailure`).
 */
type AiParseResponseData = {
  ok: boolean;
  /**
   * order-service'ning `AiOrderPreview[]` i. Gateway faqat almashtirish
   * preview'iga `replacement_lookup` / `replaced_order_id` /
   * `replacement_candidates(_total)` qo'shadi (`attachAiReplacements`);
   * qolgani o'zgartirmasdan.
   */
  orders?: unknown[];
  draft_id?: string;
  reason?: AiParseFailureReason;
  message?: string;
  scope?: 'global';
  reset_at?: string;
  /**
   * AI hamyon (`AI_BILLING_ENABLED=true`, market/market operatori): rejim,
   * balans, narx, bugungi tahlillar — muvaffaqiyatda ham, rad javobida ham.
   */
  wallet?: AiWalletParseInfo;
};

/** ai-confirm takrori so'rovi (`order.ai_confirm.completed`) — qisqa. */
const AI_REPLAY_LOOKUP_TIMEOUT_MS = 3000;

/** ai-confirm: tanlangan operatorni identity'da tekshirib bo'lmadi. */
const AI_OPERATOR_CHECK_UNAVAILABLE_REASON =
  'Tanlangan operatorni tekshirib bo‘lmadi — buyurtma yaratilmadi, birozdan so‘ng qayta yuboring';

/** Tekshiruvdan o'tgan, yaratishga navbatdagi AI buyurtma. */
type EligibleAiOrder = {
  index: number;
  order: AiConfirmOrderDto;
  signature: string;
  /** DB'dagi tuman yozuvidan — mijoz yuborgan qiymat EMAS. */
  districtId: string;
  regionId: string;
  /**
   * Cp2v3ZJ7: `ai:<market>:<draft>:<idx>` — draft_id va ai_item_index bo'lsa;
   * aks holda null (eski `ai-dedupe:<imzo>` yo'li).
   */
  stableRequestId: string | null;
  /** vncdmXOy: activity_log metadata'si (server tomonda yig'ilgan). */
  aiAudit: Record<string, unknown> | null;
  /** Server hisoblagan o'zgargan maydonlar; preview topilmasa null. */
  editedFields: AiAuditedField[] | null;
  /** J3hEDtFN #4: o'zgargan maydonlarning AI / yakuniy qiymati. */
  fieldCorrections?: AiFieldCorrections | null;
  /**
   * AI ack: SAQLANGAN snapshot bo'yicha tasdiq talab qiladigan bloklovchi
   * kodlar (tahrir istisnosidan keyin; `requiredAckChecks`). Snapshot
   * topilmasa — bo'sh.
   */
  requiredAcks?: string[];
  /**
   * Formadagi «Operator» tanlovi (`order.operator_id`) — partiya boshida
   * BIR MARTA tekshirilgan (`resolveAiChosenOperators`); auditda `operator`
   * shu ism bilan yoziladi, `createOrderInternal` uni qayta so'ramaydi.
   */
  chosenOperator?: ChosenOrderOperator;
  /**
   * Barqaror kalit (`stableRequestId`) bilan buyurtma AVVAL yaratilgan
   * (`order.ai_confirm.completed`) — o'sha buyurtma id'si. Bo'lsa operator,
   * raqam va mijoz qayta tekshirilmaydi, `order.create` chaqirilmaydi:
   * natija `{ ok: true, order_id, idempotent_replay: true }`.
   */
  replayOrderId?: string;
};

/**
 * ai-parse rasm turlari — JPEG, PNG va WebP (WHMAIqyo: frontend WebP ham
 * yuboradi). Haqiqiy imzo (magic bytes) alohida tekshiriladi.
 */
const AI_IMAGE_MIME_ALLOWLIST = new Set<AiImageMediaType>([
  'image/jpeg',
  'image/png',
  'image/webp',
]);
/**
 * multer chegarasi = xom yuklash chegarasi (`AI_IMAGE_RAW_MAX_BYTES`, 4 MB):
 * 4 MB dan katta fayl — multer 413 (20 rasm × 8 MB RAM'da ushlanmasin).
 * 1,5 MB chegarasi XOM rasmga EMAS — server kichraytirgandan keyingi rasmga
 * (`assertAiProcessedImages`): frontend 1568 px JPEG q0.92 ni bayt
 * chegarasisiz yuboradi, 1,5..2 MB li rasm reliz-9 gacha o'tardi.
 */
const AI_MULTER_FILE_SIZE_LIMIT = AI_IMAGE_RAW_MAX_BYTES;
/**
 * multer fayl soni chegarasi = AI_MAX_IMAGES + 1: 21-rasm handler'gacha
 * yetib boradi va aniq 400 ("Ko'pi bilan 20 ta rasm…") oladi; multer'ning
 * o'zi 21 dan ko'pida "Too many files" (400) beradi.
 */
const AI_MULTER_MAX_FILES = AI_MAX_IMAGES + 1;
/** Bayt → xabardagi o'zbekcha MB ko'rinishi (1,5 / 4 / 20). */
const aiMbLabel = (bytes: number): string =>
  String(bytes / (1024 * 1024)).replace('.', ',');
const AI_IMAGES_TOTAL_MAX_MB_LABEL = aiMbLabel(AI_IMAGES_TOTAL_MAX_BYTES);
/**
 * multer `memoryStorage` — ai-parse rasmi RAM'dagi Buffer'da (multer diskka
 * yozmaydi; vaqtinchalik saqlov — `storeAiImages`). `multer` paketida TS tiplari yo'q
 * (@types/multer o'rnatilmagan), shu sabab imzo shu yerda aniq berilgan —
 * aks holda chaqiruv tiplanmagan (`any`) qiymat bo'lib qoladi.
 */
const createAiImageMemoryStorage = memoryStorage as () => unknown;
/** Preview uchun shundan kam vaqt qolsa order-service chaqirilmaydi. */
const AI_MIN_PREVIEW_BUDGET_MS = 5_000;
/** ai-confirm'dagi find_by_ids tekshiruvlari (partiyaga BITTADAN). */
const AI_CONFIRM_LOOKUP_TIMEOUT_MS = 8_000;
/**
 * vncdmXOy: `ai.draft.confirm_context` — yaratishni kechiktirmasin. (AI ack
 * B1) TEZ navbat orqali (`AI_FAST`) — Claude chaqiruvlari ortida kutmaydi.
 */
const AI_DRAFT_CONTEXT_TIMEOUT_MS = 3_000;
/** AI ack: 503 `AI_CHECKS_UNAVAILABLE` dan keyin qayta urinish (s). */
const AI_CHECKS_RETRY_AFTER_SECONDS = 5;
/**
 * (AI ack S1) Snapshot (`attach_preview`, fire-and-forget) hali yetib
 * kelmagan YOSH draft — 503 (qayta urinish). Shundan eski draft'da snapshot
 * yo'q bo'lsa — yo'qolgan deb fail-open (`checks_unverified`, WARN).
 */
const AI_SNAPSHOT_PENDING_MAX_AGE_MS = 2 * 60_000;
/** (AI ack S2) Log-only rejimda WARN'dagi kod → HTTP holati. */
const AI_ACK_GATE_STATUS: Record<string, 400 | 409 | 503> = {
  [AI_CHECKS_NOT_ACKNOWLEDGED]: 409,
  [AI_DRAFT_REQUIRED]: 400,
  [AI_DRAFT_NOT_FOUND]: 400,
  [AI_DRAFT_ITEM_NOT_FOUND]: 400,
  [AI_CHECKS_UNAVAILABLE]: 503,
};
/** (AI ack S4) 409 matni. */
const AI_CHECKS_NOT_ACKNOWLEDGED_MESSAGE =
  'AI ogohlantirishlari tasdiqlanmagan: tuman yoki summani tekshirib, «Baribir yaratish»ni bosing';
const AI_CHECKS_UNAVAILABLE_MESSAGE =
  "AI tekshiruvlarini hozir o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring";
/** vncdmXOy: `GET /orders/:id/ai-trace` → `ai.draft.trace_by_order`. */
const AI_DRAFT_TRACE_TIMEOUT_MS = 8_000;

/**
 * BUYURTMA YARATISHDA MIJOZ YUBORA OLMAYDIGAN MAYDONLAR (fix3 C6; RBAC-05,
 * LC-07). Holat va saqlash (custody) zanjiri faqat hayot sikli amallari
 * (HQ qabuli, jo'natish, skan, sotish) orqali o'zgaradi. Market yoki filial
 * xodimi `status:'received'` / `courier_id` / `post_id` yuborib HQ qabulini
 * chetlab o'tardi, `status:'sold'` + rollback esa kassaga soxta chiqim
 * yozdirardi. SUPERADMIN/ADMIN dan boshqa barcha yaratuvchilar uchun bu
 * maydonlar JIMGINA olib tashlanadi (order-service sukuti: NEW, kuryersiz).
 * DTO'da yo'q maydonlar (holder_*, sold_at, ...) ham himoya uchun ro'yxatda:
 * ichki chaqiruvchilar (bot, ai-confirm) ValidationPipe'dan o'tmaydi.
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
  'cancel_unreceived',
  'holder_type',
  'holder_branch_id',
  'holder_courier_id',
  'home_branch_id',
  'parent_order_id',
  'to_be_paid',
  'paid_amount',
  'qr_code_token',
  // Formadagi tanlov (`operator_id`) bu yerdan EMAS — `createOrderInternal`
  // uni alohida tekshiradi (`resolveChosenOrderOperator`), admin uchun ham.
  'operator_id',
] as const;

/**
 * Joylashuv maydonlari: filial xodimida server ularni MAJBURAN qo'yadi
 * (o'z filiali, source='branch'), SUPERADMIN/ADMIN dan boshqa yaratuvchida
 * esa olib tashlanadi — market o'z buyurtmasini istalgan filialga yoki
 * `source:'branch'` bilan HQ ro'yxatidan yashira olmasin.
 */
const CREATE_PLACEMENT_FIELDS = ['branch_id', 'source'] as const;

/**
 * PATCH /orders/:id orqali HECH KIM (superadmin ham) o'zgartira olmaydigan
 * maydonlar (fix3 C6; M11, CODE-03): holat faqat sotish/bekor qilish/
 * qaytarish amallari orqali o'zgaradi — aks holda kassa oyoqlari va
 * hisob-kitob qatori yozilmay qolardi (WAITING→SOLD, SOLD→WAITING), market
 * esa sotilgan buyurtmada almashsa pul eski marketda qolardi.
 */
const PATCH_FORBIDDEN_FIELDS = [
  'status',
  'market_id',
  'to_be_paid',
  'paid_amount',
] as const;

/**
 * PATCH'da faqat SUPERADMIN o'zgartira oladigan maydonlar (CODE-03): pochta,
 * mijoz, QR yorlig'i va manba — saqlash zanjiri va ro'yxatlarga ta'sir
 * qiladi. Frontend ularni hech qachon yubormaydi (UpdateNewOrderPayload).
 */
const PATCH_SUPERADMIN_ONLY_FIELDS = [
  'post_id',
  'customer_id',
  'qr_code_token',
  'source',
] as const;

/** HQ filial id si o'zgarmaydi (tizimda bitta HQ) — qisqa kesh yetarli. */
const HQ_BRANCH_CACHE_TTL_MS = 60_000;

class ReceiveExternalOrdersDto {
  @IsString()
  @IsNotEmpty()
  integration_id!: string;

  @IsArray()
  orders!: any[];
}

/**
 * Lump-sum settlement oyoqlari (kuryer→filial, filial→HQ, HQ→market) Faza 2b
 * da olib tashlangan — pul faqat kassa to'lov endpointlari orqali ko'chadi va
 * settlement'ni o'zi ilgari suradi (MlVMpsfr).
 */
export const SETTLEMENT_LUMP_SUM_GONE_MESSAGE =
  "Bu hisob-kitob yo'li o'chirilgan (Faza 2b). Pulni kassa to'lovlari orqali ko'chiring: " +
  'POST /finance/cashbox/payment/courier (kuryer→filial), ' +
  'POST /finance/cashbox/payment/branch-to-main (filial→HQ), ' +
  'POST /finance/cashbox/payment/market (HQ→market) — settlement avtomatik ilgari suriladi';

/** Umumiy ro'yxatlar uchun ruxsat etilgan `limit` qiymatlari. */
const DEFAULT_ALLOWED_LIMITS = [10, 25, 50, 100] as const;
/** «Topshirilgan» kartalari sahifasi (3 ustunli to'r) — order-service `HANDOVER_BATCH_PAGE_LIMITS` bilan bir xil. */
const HANDOVER_BATCH_PAGE_LIMITS = [12, 24, 48] as const;
const HANDOVER_BATCH_DEFAULT_LIMIT = 24;

/** rW9GHdyU — «Qabul qilingan» tabi sahifasi (order-service chegarasi — 100). */
const INTAKE_RECEIVED_PAGE_LIMITS = [10, 20, 50, 100] as const;
const INTAKE_RECEIVED_DEFAULT_LIMIT = 50;
/**
 * `GET /orders/external` — kiruvchi posilkalar skan ekrani (PEc4BjVX):
 * frontend butun qopni `limit=200` bilan oladi; ilgari bu 400 qaytarib,
 * skan ekrani 100% o'lik edi.
 */
export const EXTERNAL_ALLOWED_LIMITS = [10, 25, 50, 100, 200] as const;

/**
 * (lQjt6sKP) RMQ javobidagi ID → satr. Faqat satr/son qabul qilinadi; boshqa
 * qiymat (obyekt va h.k.) bo'sh satr — `[object Object]` ID bo'lib ketmasin.
 */
function replacementIdText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
}

/**
 * C1 — `rollback` maydoni so'rovining timeout'i (ro'yxat bloklanmasin).
 *
 * Ilgari 1500 ms edi va ro'yxat javobi shu RPC tugaguncha ushlab turilardi:
 * order-service navbati band bo'lsa menejer/kuryer ro'yxati 1.5 s kechikardi.
 * Endi so'rov `problem_contacts` bilan PARALLEL boshlanadi va 300 ms dan
 * keyin `rollback: null` (noma'lum — FE tugmani ko'rsatmaydi yoki bosilganda
 * server qaror qiladi).
 */
export const ROLLBACK_FIELD_TIMEOUT_MS = 300;
/** Ega 2026-12-07 — `handover` maydoni so'rovining chegarasi (rollback bilan parallel). */
export const HANDOVER_FIELD_TIMEOUT_MS = 400;

/**
 * Masofadagi servisda shu pattern uchun handler yo'q (eski versiya / hali
 * deploy qilinmagan). @nestjs/microservices RMQ server buni
 * `NO_MESSAGE_HANDLER` satri bilan qaytaradi — `RpcException` ham, obyekt
 * ham emas.
 */
export function isNoMessageHandlerError(error: unknown): boolean {
  const message =
    error && typeof error === 'object'
      ? (error as { message?: unknown }).message
      : error;
  const text = typeof message === 'string' ? message : '';
  return text.toLowerCase().includes('no matching message handler');
}

/**
 * Skan auditi 2026-11-28 — `POST /orders/receive`: gateway shuncha kutadi, order-service esa
 * `deadline_at` dan keyin yozmasdan to'xtaydi (zaxira — javob qaytib kelishi uchun).
 */
const RECEIVE_GATEWAY_TIMEOUT_MS = 8_000;
const RECEIVE_DEADLINE_MS = 7_000;

/** Skan-biriktirish javobiga qo'shiladigan ixtiyoriy xulosa uchun muddat (#59). */
const SCAN_ORDER_SUMMARY_TIMEOUT_MS = 1_500;
/** Ko'p buyurtmani kuryerga berish — 8 s yetmaydi (frontend 120 s kutadi). */
const ASSIGN_TO_COURIER_TIMEOUT_MS = 60_000;

@ApiTags('Orders')
@Controller('orders')
// Javob tanasidagi statusCode (masalan 202 — market tasdig'i kutilmoqda) HTTP
// holatiga ham chiqsin; aks holda POST doim 201 qaytarardi.
@UseInterceptors(BodyStatusCodeInterceptor)
export class OrderGatewayController {
  constructor(
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Optional() @Inject('FILE') private readonly fileClient?: ClientProxy,
    // ⚠️ AI bog'liqliklari OXIRIGA va @Optional qo'shilgan: mavjud spec'lar
    // kontrollerni pozitsion argumentlar bilan quradi va o'zgarmasdan
    // kompilyatsiya bo'lishi shart.
    @Optional() @Inject('AI') private readonly aiClient?: ClientProxy,
    @Optional() @Inject('CATALOG') private readonly catalogClient?: ClientProxy,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly aiStatus?: AiStatusPoller,
    // 4BftLLnc — logist viloyatlari (umumiy kesh). Yo'q bo'lsa (eski
    // spec'lar) — shu kontrollerning LOGISTICS mijozi bilan lokal nusxa.
    @Optional() private readonly logistScope?: LogistRegionScopeService,
    // WHMAIqyo #3: ai-parse rasmlari uchun vaqtinchalik saqlov (MinIO, TTL
    // 1 soat). null/yo'q — eski yo'l (base64 RMQ payload'ida).
    @Optional()
    @Inject(AI_IMAGE_STORE)
    private readonly aiImageStore?: AiImageStore | null,
    // T7 (QPq2C1co, B2): buyurtma javoblariga `problem_contacts`. Yo'q
    // (eski spec'lar) — maydon qo'shilmaydi.
    @Optional() private readonly problemContacts?: ProblemContactsService,
    // (AI ack B1) ai-service TEZ navbati: confirm_context / attach_preview /
    // link_orders. Yo'q bo'lsa (eski spec'lar) — umumiy `aiClient`.
    @Optional()
    @Inject(AI_FAST_RMQ_NAME)
    private readonly aiFastClient?: ClientProxy,
  ) {}

  private readonly logger = new Logger(OrderGatewayController.name);

  private logistScopeFallback?: LogistRegionScopeService;

  /** 4BftLLnc: logistning viloyat id'lari (xato — 503, fail-closed). */
  private logistRegionIds(user: JwtUser | undefined): Promise<string[]> {
    const scope =
      this.logistScope ??
      (this.logistScopeFallback ??= new LogistRegionScopeService(
        this.logisticsClient,
      ));
    return scope.regionIds(user?.sub);
  }

  private hqBranchIdCache: { id: string; at: number } | null = null;

  private branchContactLoader?: BranchContactLoader;

  /**
   * 0Rn5U6AD: buyurtma filiali kontakti (telefon, menejer) — superadmin, admin,
   * registrator; menejer/filial — faqat o'z filiali. Boshqa rollar — null.
   */
  private async branchContactFor(
    user: JwtUser | undefined,
    row: Record<string, unknown> | null,
  ) {
    const scope = branchContactScope(user?.roles);
    const branchId = this.asStr(row?.branch_id).trim();
    if (scope === 'none' || !branchId) {
      return null;
    }
    if (
      scope === 'own' &&
      (await this.resolveRequesterBranchId(user)) !== branchId
    ) {
      return null;
    }
    this.branchContactLoader ??= new BranchContactLoader(this.branchClient);
    return this.branchContactLoader.find(branchId);
  }

  private normalizeRoles(roles?: string[]) {
    const normalized = new Set<string>();
    for (const rawRole of roles ?? []) {
      const role = String(rawRole ?? '')
        .trim()
        .toLowerCase();
      if (!role) {
        continue;
      }
      normalized.add(role);
    }
    return Array.from(normalized);
  }

  private toSnakeCaseKey(value: string) {
    return value
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/-/g, '_')
      .toLowerCase();
  }

  private toLegacyShape<T>(value: T): T {
    if (Array.isArray(value)) {
      return value.map((item) => this.toLegacyShape(item)) as T;
    }

    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(
          ([key, nestedValue]) => [
            this.toSnakeCaseKey(key),
            this.toLegacyShape(nestedValue),
          ],
        ),
      ) as T;
    }

    return value;
  }

  /**
   * Ro'yxat / tafsilot javobini yakunlash: `problem_contacts` (T7, rol
   * proyeksiyasidan OLDIN), rol proyeksiyasi (kH2zZsz3) va (2026-11-19,
   * D1–D4) `rollback: { allowed, code, message }` — joriy foydalanuvchi
   * uchun, sahifaga bitta `order.rollback_eligibility` so'rovi
   * (`order-rollback-field.ts`).
   *
   * Rollback so'rovi faqat qator id'lariga bog'liq — u `problem_contacts`
   * bilan PARALLEL boshlanadi (ilgari ketma-ket edi) va C1 timeout'i
   * (`ROLLBACK_FIELD_TIMEOUT_MS`) dan oshsa `rollback: null` bo'ladi.
   */
  private async withContactsAndRollback<T>(
    roles: string[] | undefined,
    payload: T,
    user: JwtUser | undefined,
  ): Promise<T> {
    const decisions = fetchRollbackDecisions(payload, user, (pattern, data) =>
      this.sendOrderWithTimeout(pattern, data, ROLLBACK_FIELD_TIMEOUT_MS),
    );
    // Ega 2026-12-07 — «Topshirish» holati (kuryer/menejer o'z puli), rollback
    // bilan PARALLEL; xato yoki timeout — `handover: null`.
    const handover = handoverRolesOf(user).length
      ? this.resolveRequesterBranchId(user)
          .catch(() => null)
          .then((branchId) =>
            fetchHandoverStatuses(payload, user, branchId, (pattern, data) =>
              this.sendOrderWithTimeout(
                pattern,
                data,
                HANDOVER_FIELD_TIMEOUT_MS,
              ),
            ),
          )
      : Promise.resolve(null);
    const projected = projectOrderPayloadForRoles(
      roles,
      await attachProblemContacts(this.problemContacts, payload),
    );
    return applyHandoverStatuses(
      applyRollbackDecisions(projected, await decisions),
      await handover,
    );
  }

  private async sendOrderWithTimeout(
    pattern: { cmd: string },
    payload: object,
    timeoutMs = 8000,
  ) {
    return firstValueFrom(
      this.orderClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  /**
   * `*_enriched` pattern'i, order-service'da u hali yo'q bo'lsa (eski
   * versiya) — oddiy pattern. FAQAT «handler topilmadi» holatida: ilgari
   * HAR QANDAY xatoda (400/403/404, 5xx) so'rov ikkinchi marta yuborilardi —
   * javob kechikib, order-service'ga ikki baravar yuk tushardi va natija
   * baribir o'sha xato edi (`enrichOrders` boyitish xatolarini o'zi yutadi).
   */
  private async sendOrderWithFallback(
    primary: { cmd: string },
    fallback: { cmd: string },
    payload: object,
  ) {
    try {
      return await this.sendOrderWithTimeout(primary, payload);
    } catch (error) {
      if (!isNoMessageHandlerError(error)) {
        throw error;
      }
      return this.sendOrderWithTimeout(fallback, payload);
    }
  }

  private async sendIdentityWithTimeout(
    pattern: { cmd: string },
    payload: object,
  ) {
    return firstValueFrom(
      this.identityClient.send(pattern, payload).pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Foydalanuvchilar xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private async sendLogisticsWithTimeout(
    pattern: { cmd: string },
    payload: object,
    timeoutMs = 8000,
  ) {
    return firstValueFrom(
      this.logisticsClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Logistika xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private async findAllCourierPostIds(reqUser?: JwtUser): Promise<string[]> {
    const requester = {
      id: reqUser?.sub,
      roles: reqUser?.roles ?? [],
    };
    const firstResponse = await this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.my_for_courier' },
      { page: 1, limit: 100, requester },
    );
    const firstBody = firstResponse?.data ?? firstResponse;
    const posts = this.extractRows(firstBody);
    const totalPages = Math.max(
      1,
      Number(firstBody?.totalPages ?? firstBody?.total_pages ?? 1),
    );

    if (totalPages > 1) {
      const remainingResponses = await Promise.all(
        Array.from({ length: totalPages - 1 }, (_, index) => index + 2).map(
          (postPage) =>
            this.sendLogisticsWithTimeout(
              { cmd: 'logistics.post.my_for_courier' },
              { page: postPage, limit: 100, requester },
            ),
        ),
      );
      remainingResponses.forEach((response) => {
        posts.push(...this.extractRows(response?.data ?? response));
      });
    }

    return Array.from(
      new Set(posts.map((post) => this.asStr(post?.id)).filter(Boolean)),
    );
  }

  /**
   * Kuryerning «Bekor qilingan» tabi so'rovi (9Rdi2gJF) — ro'yxat
   * (`findCourierCancelledRows`) va tab soni (GaBIPi3Z `status-counts`) uchun
   * BITTA ta'rif.
   */
  private courierCancelledQuery(
    requesterId: string,
    filters: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      ...filters,
      status: [Order_status.CANCELLED],
      courier_ids: [requesterId],
      holder_courier_ids: [requesterId],
      courier_scope: 'any',
      courier_post_history: true,
      courier_cancelled_tab: true,
    };
  }

  /** yKtzKXeM: kuryer ro'yxati `where_deliver` filtri; noma'lum qiymat — 400. */
  private parseCourierWhereDeliver(value?: string): Where_deliver | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toLowerCase();
    if (!normalized) return undefined;
    if (!Object.values(Where_deliver).includes(normalized as Where_deliver)) {
      throw new BadRequestException(
        `Noto'g'ri where_deliver qiymati: ${value}`,
      );
    }
    return normalized as Where_deliver;
  }

  private async findCourierCancelledRows(
    reqUser: JwtUser | undefined,
    filters: Record<string, unknown>,
    page: number,
    limit: number,
  ): Promise<{ data: Array<Record<string, unknown>>; total: number }> {
    const requesterId = String(reqUser?.sub ?? '').trim();
    if (!requesterId) {
      return { data: [], total: 0 };
    }

    // (9Rdi2gJF) Kuryerning bekor tabi order-service'da SQL sahifalanadi.
    const response: unknown = await this.sendOrderWithTimeout(
      { cmd: 'order.find_all_enriched' },
      {
        query: {
          ...this.courierCancelledQuery(requesterId, filters),
          page,
          limit,
        },
      },
    );
    const outer =
      response && typeof response === 'object'
        ? (response as Record<string, unknown>)
        : {};
    const nested = outer.data;
    const body =
      nested && typeof nested === 'object' && !Array.isArray(nested)
        ? (nested as Record<string, unknown>)
        : outer;
    return {
      data: this.extractRows(body).map((row) =>
        this.normalizeCourierCancelledRowForDisplay(row),
      ),
      total: Number(body?.total ?? 0),
    };
  }

  // Isbot yuklash — `order-proof-upload.ts` (Carrier API ham AYNI yo'ldan).
  private uploadProofFile(
    file: UploadedProofFile | undefined,
    user: JwtUser,
  ): Promise<string[]> {
    return uploadProofFile(this.fileClient, file, user);
  }

  private withUploadedProof<
    T extends { proofFileKeys?: string[]; proofFileKeysVerified?: boolean },
  >(dto: T, file: UploadedProofFile | undefined, user: JwtUser): Promise<T> {
    return withUploadedProof(this.fileClient, dto, file, user);
  }

  /**
   * (Dilshod 2026-11-12) «Yo'lda» buyurtmada «Sotish» / «Qisman sotish» /
   * «Bekor qilish» bosilsa — avval AVTOMATIK QABUL, keyin amal. Tracking'da
   * ikki yozuv: «Yo'lda → Kutilmoqda» (pochtani qabul qildi) va darhol
   * «Kutilmoqda → Sotildi / Bekor qilindi».
   *
   * Qabul — mavjud skan-qabul yo'li (`logistics.post.receive`, `scan: true`,
   * faqat shu buyurtma): ruxsat, pochta holati (LC-11), jurnal va tracking
   * qo'lda «Qabul qilish» bosilgandagi bilan AYNI.
   *
   * Qachon qabul qilinadi (aks holda hech narsa qilinmaydi — order-service
   * avvalgidek javob beradi):
   *  - holat `on the road` yoki `waiting_customer` va `post_id` bor;
   *  - kuryer — pochta o'ziniki (`post.courier_id` = o'zi);
   *  - menejer — filial o'tkazma pochtasi (`courier_id` '0' / bo'sh —
   *    «Pochtadan qabul»). Kuryer pochtasidagi buyurtmani menejer qabul
   *    qilmaydi (kuryer qo'lidagi buyurtma — kuryerniki).
   * Qabul xatosi (403, 409 band, 400) — amal bajarilmaydi, xato qaytadi.
   * Qabul o'tib amal rad etilsa (masalan isbot yo'q) — buyurtma «Kutilmoqda»
   * da qoladi (qo'lda qabul qilingandagidek), qayta bosish amalni bajaradi.
   */
  private async autoReceiveOnRoadOrder(
    id: string,
    req: CourierOpRequest,
  ): Promise<boolean> {
    const order = this.unwrapOrderRow(
      await this.sendOrderWithTimeout(
        { cmd: 'order.find_by_id' },
        { id },
      ).catch(() => null),
    );
    const status = String(order?.status ?? '')
      .trim()
      .toLowerCase();
    if (
      status !== String(Order_status.ON_THE_ROAD) &&
      status !== String(Order_status.WAITING_CUSTOMER)
    ) {
      return false;
    }
    const postId = String(order?.post_id ?? '').trim();
    if (!postId || postId === '0') return false;

    const roles = this.normalizeRoles(req.user.roles);
    const isCourier = roles.includes(RoleEnum.COURIER);
    const isManager = !isCourier && roles.includes(RoleEnum.MANAGER);
    if (!isCourier && !isManager) return false;

    // Ichki o'qish (doirasiz, yon ta'sirsiz): `post.find_by_id` so'rovchisiz
    // 403 beradi, so'rovchi bilan esa menejerga o'tkazma pochtasini qayta
    // yozishi mumkin. Bu yerda faqat `courier_id` kerak — ruxsatni qabulning
    // o'zi (`assertPostReceiveAccess`) tekshiradi.
    const postsResponse = (await this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.find_by_ids' },
      { ids: [postId] },
    ).catch(() => null)) as { data?: unknown } | unknown[] | null;
    const postRows: unknown[] = Array.isArray(postsResponse)
      ? postsResponse
      : Array.isArray(postsResponse?.data)
        ? (postsResponse.data as unknown[])
        : [];
    type PostRow = {
      id?: string | number;
      courier_id?: string | number | null;
    };
    const post = postRows.find(
      (row): row is PostRow =>
        Boolean(row) &&
        typeof row === 'object' &&
        String((row as PostRow).id ?? '') === postId,
    );
    if (!post) return false;
    const postCourierId = String(post.courier_id ?? '').trim();
    const allowed = isCourier
      ? postCourierId === String(req.user.sub)
      : !postCourierId || postCourierId === '0';
    if (!allowed) return false;

    // Javob: `data` — buyurtma qatorlari; id ro'yxatlari YUQORI darajada.
    const received = (await this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.receive' },
      {
        id: postId,
        dto: { order_ids: [String(id)], scan: true },
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
    )) as Record<string, unknown> | null;
    const idList = (value: unknown): string[] =>
      Array.isArray(value) ? (value as unknown[]).map((v) => String(v)) : [];
    const acceptedIds = [
      ...idList(received?.received_order_ids),
      ...idList(received?.already_received_order_ids),
    ];
    if (!acceptedIds.includes(String(id))) {
      throw new BadRequestException({
        statusCode: 400,
        message:
          // COURIER-SCAN: kuryer «Qabul qilish» tugmasi olib tashlandi — QR
          // skani (skan = qabul) yoki qayta urinish.
          "Buyurtmani avtomatik qabul qilib bo'lmadi — buyurtma QR kodini skanerlang yoki qayta urinib ko'ring",
        reason: 'auto_receive_failed',
      });
    }
    return true;
  }

  private async sendBranchWithTimeout(
    pattern: { cmd: string },
    payload: object,
  ) {
    return firstValueFrom(
      this.branchClient.send(pattern, payload).pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Filial xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private isBranchStaffAssignment(
    assignment?: BranchAssignment | null,
  ): boolean {
    const role = String(assignment?.role ?? '').toUpperCase();
    return role === 'MANAGER' || role === 'REGISTRATOR' || role === 'BRANCH';
  }

  /**
   * Rizo qopi (ega 2026-12-09): skanergacha yashirin hamkor posilkasi
   * (`intake_hidden`) GET /orders/:id va /:id/tracking da HECH KIMGA
   * (superadmin ham) ko'rinmaydi — «topilmadi» (mavjudligi ham oshkor emas).
   * Skan yo'llari (`qr-code/:token`, `/scan/:token`, `receive-by-scan`)
   * bunga tegmaydi; qabuldan keyin bayroq tushadi va buyurtma odatdagidek.
   */
  private assertOrderNotIntakeHidden(
    id: string,
    order: Record<string, any> | null | undefined,
  ): void {
    if (order && typeof order === 'object' && order.intake_hidden === true) {
      throw new NotFoundException(`Buyurtma #${id} topilmadi`);
    }
  }

  /**
   * Object-level authorization for reading a SINGLE order (find_by_id, tracking).
   * Order ids are sequential bigints, so without this any authenticated account
   * could enumerate every order's financials + customer PII (IDOR). Mirrors the
   * list-endpoint scoping. Throws ForbiddenException when not allowed.
   */
  private async assertCanViewOrder(
    reqUser: JwtUser | undefined,
    order: Record<string, any> | null | undefined,
  ): Promise<void> {
    if (!order || typeof order !== 'object') {
      return; // nothing fetched (not-found) — let the normal response through
    }
    const roles = this.normalizeRoles(reqUser?.roles);
    // Internal full-access staff (consistent with the unscoped list endpoint).
    // ⚠️ OPERATOR va MARKET_OPERATOR bu yerdan OLIB TASHLANDI (fix3 C11,
    // CODE-04): ular har qanday buyurtmaning mijoz ma'lumotini o'qiy olardi.
    if (roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN)) {
      return;
    }
    const sub = String(reqUser?.sub ?? '').trim();
    const field = (key: string): string =>
      String(order?.[key] ?? order?.[this.toCamelKey(key)] ?? '').trim();
    const denied = (): never => {
      throw new ForbiddenException("Bu buyurtmani ko'rishga ruxsat yo'q");
    };

    if (roles.includes(RoleEnum.MARKET)) {
      return sub && field('market_id') === sub ? undefined : denied();
    }
    if (roles.includes(RoleEnum.MARKET_OPERATOR)) {
      // Operator faqat o'zi FAOL ishlaydigan marketlarning buyurtmasini ko'radi.
      const scope = await this.operatorMarketScope(reqUser as JwtUser);
      return isOperatorMarket(scope, field('market_id')) ? undefined : denied();
    }
    if (roles.includes(RoleEnum.CUSTOMER)) {
      return sub && field('customer_id') === sub ? undefined : denied();
    }
    if (roles.includes(RoleEnum.COURIER)) {
      if (
        sub &&
        (field('courier_id') === sub || field('holder_courier_id') === sub)
      ) {
        return;
      }
      // «Endi sizda emas»: o'zida bo'lgan buyurtma — qachon, kimga ketgani.
      return this.denyOrderViewWithDeparture(
        order,
        sub ? { courier_id: sub } : null,
      );
    }
    if (
      roles.includes(RoleEnum.BRANCH) ||
      roles.includes(RoleEnum.MANAGER) ||
      roles.includes(RoleEnum.REGISTRATOR)
    ) {
      const assignment = await this.resolveBranchAssignment(reqUser as JwtUser);
      const branchId = String(assignment?.branch_id ?? '').trim();
      const orderBranches = [
        field('branch_id'),
        field('holder_branch_id'),
        field('home_branch_id'),
      ];
      if (branchId && orderBranches.includes(branchId)) {
        return;
      }
      // HQ xodimi HQ qo'lidagi buyurtmani ko'radi (holder_type HQ,
      // holder_branch_id NULL — masalan filialdan qaytgan bekor qilinganlar).
      if (await this.isHqHeldOrderForBranch(branchId, field('holder_type'))) {
        return;
      }
      return this.denyOrderViewWithDeparture(
        order,
        branchId
          ? { branch_id: branchId, is_hq: await this.isHqBranchId(branchId) }
          : null,
      );
    }
    // 4BftLLnc (LG-S3): logist — faqat o'z viloyatidagi buyurtma.
    if (isLogistRequester(roles)) {
      const regionIds = await this.logistRegionIds(reqUser);
      return isRowInLogistRegions(order, regionIds) ? undefined : denied();
    }
    // operator / investor / unknown roles: no per-order access.
    return denied();
  }

  /**
   * «Bu buyurtma endi sizda emas» (ega 2026-12-22): kuryer / filial xodimi
   * ilgari o'zida bo'lgan buyurtmani ochsa — 403 ning o'zi, lekin sabab
   * bilan (`data.reason: order_left_viewer`, `data.details`: qayerga
   * (`to_type`), qachon (`at`), kimga / kim). Ko'ruvchi buyurtmani hech
   * qachon ushlamagan yoki order-service javob bermasa — oddiy 403 (begona
   * buyurtma haqida hech narsa aytilmaydi).
   */
  private async denyOrderViewWithDeparture(
    order: Record<string, any>,
    viewer: { courier_id?: string; branch_id?: string; is_hq?: boolean } | null,
  ): Promise<never> {
    const departure = viewer
      ? await this.findViewerDeparture(order, viewer)
      : null;
    if (departure) {
      throw new ForbiddenException({
        message: departure.message,
        data: {
          reason: 'order_left_viewer',
          details: {
            to_type: departure.to_type,
            to_branch_name: departure.to_branch_name,
            to_courier_name: departure.to_courier_name,
            at: departure.at,
            by_name: departure.by_name,
            current_holder_type: departure.current_holder_type,
          },
        },
      });
    }
    throw new ForbiddenException("Bu buyurtmani ko'rishga ruxsat yo'q");
  }

  private async findViewerDeparture(
    order: Record<string, any>,
    viewer: { courier_id?: string; branch_id?: string; is_hq?: boolean },
  ): Promise<{
    message: string;
    to_type: string;
    to_branch_name: string | null;
    to_courier_name: string | null;
    at: string;
    by_name: string | null;
    current_holder_type: string | null;
  } | null> {
    const id = this.asStr(order?.id).trim();
    if (!/^\d{1,19}$/.test(id)) return null;
    const text = (value: unknown): string | null =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    try {
      const response: unknown = await firstValueFrom(
        this.orderClient
          .send({ cmd: 'order.viewer_departure' }, { id, viewer })
          .pipe(timeout(3000)),
      );
      const row = (response ?? null) as Record<string, unknown> | null;
      const toType = text(row?.to_type);
      const at = text(row?.at);
      const message = text(row?.message);
      if (row?.reason !== 'order_left_viewer' || !toType || !at || !message) {
        return null;
      }
      return {
        message,
        to_type: toType,
        to_branch_name: text(row.to_branch_name),
        to_courier_name: text(row.to_courier_name),
        at,
        by_name: text(row.by_name),
        current_holder_type: text(row.current_holder_type),
      };
    } catch {
      // Sabab topilmadi (eski order-service, kechikish) — oddiy 403.
      return null;
    }
  }

  /**
   * HQ filial id si (`branch.find_hq`), 60 s keshlanadi. Xato chaqiruvchiga
   * uzatiladi — har bir chaqiruvchi o'zi fail-closed qaror qiladi.
   */
  private async resolveHqBranchId(): Promise<string> {
    const cached = this.hqBranchIdCache;
    if (cached && Date.now() - cached.at < HQ_BRANCH_CACHE_TTL_MS) {
      return cached.id;
    }
    const response: unknown = await this.sendBranchWithTimeout(
      { cmd: 'branch.find_hq' },
      {},
    );
    const hqBranchId = this.asStr(
      (response as { data?: { id?: unknown } } | null)?.data?.id,
    ).trim();
    if (hqBranchId) {
      this.hqBranchIdCache = { id: hqBranchId, at: Date.now() };
    }
    return hqBranchId;
  }

  /** `branchId` — HQ filiali. HQ aniqlanmasa (xato) — false (fail-closed). */
  private async isHqBranchId(branchId: string): Promise<boolean> {
    if (!branchId) {
      return false;
    }
    const hqBranchId = await this.resolveHqBranchId().catch(() => '');
    return Boolean(hqBranchId) && hqBranchId === branchId;
  }

  /** Buyurtma HQ qo'lida va so'rovchi filial xodimi HQ'ga biriktirilgan. */
  private async isHqHeldOrderForBranch(
    branchId: string,
    holderType: string,
  ): Promise<boolean> {
    return (
      holderType.trim().toUpperCase() === 'HQ' &&
      (await this.isHqBranchId(branchId))
    );
  }

  /**
   * HQ filialiga biriktirilgan REGISTRATOR (fix3 C4). Bekor qilingan mollar
   * HQ qo'lida (holder_type HQ, holder_branch_id NULL) turadi, shuning uchun
   * uning ro'yxatlari SA/admin ro'yxati bilan bir xil bo'lishi kerak —
   * aks holda topshirish ekrani doim bo'sh qolardi.
   */
  private async isHqRegistrator(
    roles: string[],
    assignment: BranchAssignment | null,
  ): Promise<boolean> {
    if (!roles.includes(RoleEnum.REGISTRATOR)) {
      return false;
    }
    return this.isHqBranchId(this.asStr(assignment?.branch_id).trim());
  }

  /**
   * Bitta operator — bir nechta market: MARKET_OPERATOR doirasi — faol
   * a'zolik marketlari (identity `find_by_id.operator_markets`, o'tish
   * davrida `market_id`). Identity javob bermasa — bo'sh (chaqiruvchi rad
   * etadi, fail-closed). Manba `GET /market-operators/selectable` bilan umumiy.
   */
  private async operatorMarketScope(
    user: JwtUser,
  ): Promise<OperatorMarketScope> {
    return resolveOperatorMarketScope(this.identityClient, user?.sub);
  }

  /**
   * `market_id` qabul qilmaydigan operator o'qishi (qo'shimcha xarajatlar,
   * maxsus toifalar): servis doirasi — 1 faol market bo'lsa `market_id`
   * (avvalgidek), 2+ bo'lsa hammasi `market_ids` (3b, ega D5). Faol market
   * yo'q — 403 (`unassignedMessage`, avvalgi matn).
   */
  private async operatorReadScope(
    user: JwtUser,
    unassignedMessage: string,
  ): Promise<{ market_id: string } | { market_ids: string[] }> {
    const read = operatorReadMarkets(await this.operatorMarketScope(user));
    if (!read.ok) {
      throw new ForbiddenException(unassignedMessage);
    }
    return operatorReadMarketsPayload(read);
  }

  /**
   * Filial xodimi (REGISTRATOR) faqat o'z filiali doirasidagi buyurtmani
   * o'zgartiradi/o'chiradi (fix3 C6, CODE-03). Doira — ko'rish qoidasi bilan
   * AYNI: branch_id / holder_branch_id / home_branch_id. Buyurtma topilmasa
   * order-service'ning o'z 404 xatosi qaytadi.
   */
  private async assertOrderInRequesterBranch(
    reqUser: JwtUser,
    orderId: string,
    deniedMessage: string,
  ): Promise<void> {
    const assignment = await this.resolveBranchAssignment(reqUser);
    const branchId = this.asStr(assignment?.branch_id).trim();
    if (!this.isBranchStaffAssignment(assignment) || !branchId) {
      throw new ForbiddenException(
        'Filial xodimi hech qaysi filialga biriktirilmagan',
      );
    }
    const order = await this.findOrderRowForScope(orderId);
    if (!order) {
      return;
    }
    const orderBranches = ['branch_id', 'holder_branch_id', 'home_branch_id']
      .map((key) => this.asStr(order[key] ?? order[this.toCamelKey(key)]))
      .map((value) => value.trim());
    if (!orderBranches.includes(branchId)) {
      throw new ForbiddenException(deniedMessage);
    }
  }

  /**
   * Doira tekshiruvi uchun buyurtma qatori (`order.find_by_id`).
   *
   * fix3b: order-service `findById` buyurtma qatorini O'RAMSIZ qaytaradi
   * (`{ data }` emas). Ilgari faqat `.data` o'qilardi — prod'da u doim
   * `undefined` edi, ya'ni qator "topilmadi" deb hisoblanib, filial va
   * market egasi tekshiruvlari jimgina o'tkazib yuborilardi. Endi ikkala
   * ko'rinish ham qabul qilinadi (eski `{ data }` o'rami ham).
   */
  private async findOrderRowForScope(
    orderId: string,
  ): Promise<Record<string, unknown> | null> {
    const response: unknown = await this.sendOrderWithTimeout(
      { cmd: 'order.find_by_id' },
      { id: orderId },
    );
    const row = this.unwrapOrderRow(response);
    return row && this.asStr(row.id).trim() ? row : null;
  }

  /**
   * `order.find_by_id(_enriched)` javobidagi buyurtma qatori. order-service
   * qatorni O'RAMSIZ qaytaradi; eski `{ data }` o'rami ham qabul qilinadi.
   * Ilgari GET /orders/:id va /:id/tracking faqat `.data` ni tekshiruvga
   * berardi — prod'da u doim `undefined` bo'lib, ko'rish tekshiruvlari
   * umuman ishlamasdi (istalgan rol istalgan buyurtmani o'qirdi).
   */
  private unwrapOrderRow(response: unknown): Record<string, any> | null {
    if (!response || typeof response !== 'object') {
      return null;
    }
    const wrapped = (response as { data?: unknown }).data;
    return (
      wrapped && typeof wrapped === 'object' ? wrapped : response
    ) as Record<string, any>;
  }

  /** `value` dan `fields` ni olib tashlangan nusxa (asl obyekt o'zgarmaydi). */
  private omitFields<T extends object>(value: T, fields: readonly string[]): T {
    const copy = { ...value } as Record<string, unknown>;
    for (const key of fields) {
      delete copy[key];
    }
    return copy as T;
  }

  /** `dto` da haqiqatan yuborilgan (undefined emas) maydonlar. */
  private presentFields(dto: unknown, fields: readonly string[]): string[] {
    const record = (dto ?? {}) as Record<string, unknown>;
    return fields.filter((key) => record[key] !== undefined);
  }

  private async assertCanViewOrderTracking(
    reqUser: JwtUser | undefined,
    order: Record<string, any> | null | undefined,
  ): Promise<void> {
    if (!order || typeof order !== 'object') {
      return;
    }

    const roles = this.normalizeRoles(reqUser?.roles);
    if (roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN)) {
      return;
    }

    const sub = String(reqUser?.sub ?? '').trim();
    const field = (key: string): string =>
      String(order?.[key] ?? order?.[this.toCamelKey(key)] ?? '').trim();
    const holderType = field('holder_type').toUpperCase();
    const denied = (): never => {
      throw new ForbiddenException(
        "Bu buyurtma trackingini ko'rishga ruxsat yo'q",
      );
    };

    if (roles.includes(RoleEnum.COURIER)) {
      return sub &&
        holderType === 'COURIER' &&
        field('holder_courier_id') === sub
        ? undefined
        : denied();
    }

    // Ho5qcDn4 TC9: market faqat O'Z buyurtmasining tarixini ko'radi
    // (GET /orders/:id bilan ayni qoida — `market_id === sub`).
    if (roles.includes(RoleEnum.MARKET)) {
      return sub && field('market_id') === sub ? undefined : denied();
    }

    if (
      roles.includes(RoleEnum.BRANCH) ||
      roles.includes(RoleEnum.MANAGER) ||
      roles.includes(RoleEnum.REGISTRATOR)
    ) {
      // fix3 RBAC-15: ilgari faqat `holder_type BRANCH` + o'z filiali o'tardi —
      // HQ registratori HECH QACHON (HQ qo'lidagi buyurtma holder_branch_id
      // NULL), filial xodimi esa buyurtma kuryerga o'tishi bilan 403 olardi.
      // Endi doira buyurtmani ko'rish qoidasi bilan AYNI.
      const assignment = await this.resolveBranchAssignment(reqUser as JwtUser);
      const branchId = String(assignment?.branch_id ?? '').trim();
      const orderBranches = [
        field('branch_id'),
        field('holder_branch_id'),
        field('home_branch_id'),
      ];
      if (branchId && orderBranches.includes(branchId)) {
        return;
      }
      return (await this.isHqHeldOrderForBranch(branchId, holderType))
        ? undefined
        : denied();
    }

    // 4BftLLnc (LG-S1/LG-S3): logist — o'z viloyatidagi buyurtma tarixi.
    if (isLogistRequester(roles)) {
      const regionIds = await this.logistRegionIds(reqUser);
      return isRowInLogistRegions(order, regionIds) ? undefined : denied();
    }

    return denied();
  }

  private toCamelKey(snake: string): string {
    return snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  }

  private async resolveBranchAssignment(
    reqUser: JwtUser,
  ): Promise<BranchAssignment | null> {
    const normalizedRoles = this.normalizeRoles(reqUser.roles);
    const jwtBranchId = String(reqUser?.branch_id ?? '').trim();
    const canUseJwtBranch =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    if (canUseJwtBranch && jwtBranchId) {
      const inferredRole =
        normalizedRoles.find((role) =>
          [RoleEnum.BRANCH, RoleEnum.MANAGER, RoleEnum.REGISTRATOR].includes(
            role as RoleEnum,
          ),
        ) ?? RoleEnum.BRANCH;
      return {
        branch_id: jwtBranchId,
        role: inferredRole.toUpperCase(),
      };
    }

    const response = await this.sendBranchWithTimeout(
      { cmd: 'branch.user.find_by_user' },
      {
        user_id: reqUser.sub,
        requester: { id: reqUser.sub, roles: reqUser.roles ?? [] },
      },
    );

    return (response?.data ?? null) as BranchAssignment | null;
  }

  private normalizeLegacyOrderRow(row: Record<string, unknown>) {
    const normalized = { ...row };
    if ('is_deleted' in normalized) {
      normalized.deleted = normalized.is_deleted;
      delete normalized.is_deleted;
    }
    return this.normalizeOrderStatusForDisplay(normalized);
  }

  private normalizeOrderStatusForDisplay(row: Record<string, unknown>) {
    const normalized = { ...row };
    if (this.asStr(normalized.status) === Order_status.CANCELLED_SENT) {
      normalized.status = Order_status.CANCELLED;
      normalized.transport_status = Order_status.CANCELLED_SENT;
    }
    return normalized;
  }

  private normalizeCourierCancelledRowForDisplay(row: Record<string, unknown>) {
    const normalized = this.normalizeOrderStatusForDisplay(row);
    const parentOrderId = this.asStr(
      normalized.parent_order_id ?? normalized.parentOrderId,
    ).trim();

    if (!parentOrderId) {
      return normalized;
    }

    return {
      ...normalized,
      partial_parent_order_id: parentOrderId,
      partialParentOrderId: parentOrderId,
      parent_order_id: null,
      parentOrderId: null,
    };
  }

  private extractRows(payload: unknown): Array<Record<string, unknown>> {
    if (Array.isArray(payload)) {
      return payload as Array<Record<string, unknown>>;
    }
    if (payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      if (Array.isArray(obj.data)) {
        return obj.data as Array<Record<string, unknown>>;
      }
    }
    return [];
  }

  /**
   * Xom RPC natijalari `unknown`/`any` bo'ladi; id/status kabi maydonlar odatda
   * matn yoki son. Obyekt kelib qolsa `String(...)` "[object Object]" beradi —
   * shu bois obyektni bo'sh matnga aylantiramiz, primitivlarni esa avvalgidek
   * `String(...)` bilan (xulq o'zgarmaydi).
   */
  private asStr(value: unknown): string {
    if (typeof value === 'string') return value;
    if (
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      typeof value === 'boolean'
    ) {
      return String(value);
    }
    return '';
  }

  private parsePaginationQuery(
    page?: string,
    limit?: string,
    allowedLimits: readonly number[] = DEFAULT_ALLOWED_LIMITS,
  ) {
    const parsedLimit = Number(limit ?? 10);
    if (!Number.isFinite(parsedLimit) || !allowedLimits.includes(parsedLimit)) {
      throw new BadRequestException(
        `limit faqat ${allowedLimits.join(', ')} bo'lishi mumkin`,
      );
    }

    const parsedPage = Number(page ?? 1);
    const normalizedPage =
      Number.isFinite(parsedPage) && parsedPage >= 1
        ? Math.floor(parsedPage)
        : 1;

    return { page: normalizedPage, limit: parsedLimit };
  }

  /**
   * `roles` berilsa (ega 2026-12-07): kuryer / filial xodimi uchun `sold`,
   * `paid`, `partly_paid` — bitta «Sotilgan» holati (`expandMaskedStatusFilter`).
   */
  private parseStatusQuery(status?: string | string[], roles?: unknown) {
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
      throw new BadRequestException(
        `Noto'g'ri status qiymati: ${invalidValues.join(', ')}`,
      );
    }

    const statuses = flattened;

    return expandMaskedStatusFilter(
      roles,
      Array.from(new Set(statuses)),
    ) as Order_status[];
  }

  private withPaginationMeta(
    payload: unknown,
    fallback: { page: number; limit: number },
  ) {
    if (!payload || typeof payload !== 'object') {
      return payload;
    }
    const body = payload as Record<string, unknown>;
    const rows = this.extractRows(body);
    const total = Number(body.total ?? rows.length ?? 0);
    const page = Number(body.page ?? fallback.page);
    const limit = Number(body.limit ?? fallback.limit);
    const paginationMeta = this.buildPaginationMeta(total, page, limit);

    return {
      ...body,
      data: (Array.isArray(body.data) ? body.data : rows).map((row) =>
        row && typeof row === 'object'
          ? this.normalizeOrderStatusForDisplay(row as Record<string, unknown>)
          : row,
      ),
      total,
      page,
      limit,
      ...paginationMeta,
    };
  }

  private buildPaginationMeta(total: number, page: number, limit: number) {
    const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit =
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 10;
    const totalPages = safeLimit > 0 ? Math.ceil(safeTotal / safeLimit) : 0;
    const from = safeTotal === 0 ? 0 : (safePage - 1) * safeLimit + 1;
    const to = Math.min(safeTotal, safePage * safeLimit);

    return {
      total_pages: totalPages,
      totalPages,
      from,
      to,
      has_next: safePage < totalPages,
      hasNext: safePage < totalPages,
      has_prev: safePage > 1 && totalPages > 0,
      hasPrev: safePage > 1 && totalPages > 0,
    };
  }

  private toManagerCancelledTabResponse(payload: unknown) {
    if (!payload || typeof payload !== 'object') {
      return payload;
    }

    const body = payload as Record<string, unknown>;
    const rows = this.extractRows(body);
    const data = rows.map((row) => {
      const realStatus = this.asStr(row.status);
      if (realStatus !== Order_status.CANCELLED_SENT) {
        return row;
      }

      return {
        ...row,
        status: Order_status.CANCELLED,
        transport_status: Order_status.CANCELLED_SENT,
      };
    });

    return { ...body, data };
  }

  private async enrichMarketRows(rows: Array<Record<string, any>>) {
    const marketIds = Array.from(
      new Set(rows.map((row) => String(row?.market_id ?? '')).filter(Boolean)),
    );

    if (!marketIds.length) {
      return rows;
    }

    const marketsResponse = await this.sendIdentityWithTimeout(
      { cmd: 'identity.market.find_by_ids' },
      { ids: marketIds },
    );
    const markets = marketsResponse?.data ?? [];
    const marketMap = new Map(
      markets.map((market: Record<string, any>) => [String(market.id), market]),
    );

    return rows.map((row) => ({
      ...row,
      market: marketMap.get(String(row.market_id)) ?? null,
    }));
  }

  // ─── AI buyurtma yordamchilari (ai-parse / ai-confirm / ai-availability) ───

  /**
   * `AI_ORDER_ENABLED` — operatsion o'chirgich. ConfigService Joi'dan o'tgan
   * boolean qaytaradi; ehtiyot uchun satr ko'rinishi ham tushuniladi.
   * Config yo'q bo'lsa (masalan spec) — o'chiq.
   */
  private isAiOrderEnabled(): boolean {
    const raw: unknown = this.config?.get<unknown>('AI_ORDER_ENABLED');
    if (typeof raw === 'boolean') return raw;
    return ['true', '1', 'yes'].includes(this.asStr(raw).trim().toLowerCase());
  }

  /**
   * (AI ack S2) `AI_ACK_CHECKS_ENFORCE`: `on` — ack darvozasi 409/400/503
   * qaytaradi; `off` (sukut, config yo'q) — faqat WARN `ai_ack would_<status>`
   * va hisoblagich, buyurtmalar avvalgidek yaratiladi (gateway FE/botdan
   * oldin chiqa olsin).
   */
  private isAiAckEnforced(): boolean {
    const raw: unknown = this.config?.get<unknown>('AI_ACK_CHECKS_ENFORCE');
    if (typeof raw === 'boolean') return raw;
    return ['on', 'true', '1', 'yes'].includes(
      this.asStr(raw).trim().toLowerCase(),
    );
  }

  /**
   * (AI ack S2/S7) Darvoza: hisoblagich + WARN (`ai_ack rejected_<status>`
   * yoki log-only'da `ai_ack would_<status>`, buyurtmalar soni bilan).
   * Majburiy rejimda xatoni tashlaydi; log-only'da qaytadi (yaratish davom
   * etadi).
   */
  private aiAckGate(
    outcome: AiAckOutcome,
    count: number,
    error: HttpException,
  ): void {
    const enforced = this.isAiAckEnforced();
    recordAiAck(outcome, enforced, count);
    const body = error.getResponse() as { code?: string };
    const code = this.asStr(body?.code);
    const status = AI_ACK_GATE_STATUS[code] ?? error.getStatus();
    this.logger.warn(
      `ai_ack ${enforced ? 'rejected' : 'would'}_${status} code=${code} outcome=${outcome} orders=${count}` +
        (enforced ? '' : ' — AI_ACK_CHECKS_ENFORCE=off, yaratish davom etadi'),
    );
    if (enforced) throw error;
  }

  /** (AI ack B1) confirm yo'lidagi arzon ai-service RPC'lari uchun mijoz. */
  private aiDraftClient(): ClientProxy | undefined {
    return this.aiFastClient ?? this.aiClient;
  }

  /**
   * AI hamyon (ega 2026-12-06): `AI_BILLING_ENABLED` — `true` bo'lsa
   * market/market operatori uchun ai-parse darvozasi va ai-confirm'da
   * yechim. Sukut `false` — avvalgi xulq (hech narsa tekshirilmaydi).
   */
  private isAiBillingEnabled(): boolean {
    const raw: unknown = this.config?.get<unknown>('AI_BILLING_ENABLED');
    if (typeof raw === 'boolean') return raw;
    return ['true', '1', 'yes'].includes(this.asStr(raw).trim().toLowerCase());
  }

  /** Hamyon RPC'si (tez navbat), qisqa timeout — xato yuqoriga chiqadi. */
  private aiWalletSend<T>(cmd: string, payload: unknown): Promise<T> {
    const client = this.aiDraftClient();
    if (!client) {
      return Promise.reject(new Error('AI mijozi yo‘q'));
    }
    return firstValueFrom(
      client.send<T>({ cmd }, payload).pipe(timeout(AI_WALLET_RPC_TIMEOUT_MS)),
    );
  }

  /** Market narxi (`admins.ai_price_per_order`, null — global). Xato — throw. */
  private async loadAiPriceOverride(marketId: string): Promise<number | null> {
    const response = await this.sendIdentityWithTimeout(
      { cmd: 'identity.market.find_by_id' },
      { id: marketId },
    );
    const market =
      (response as { data?: { ai_price_per_order?: unknown } } | null)?.data ??
      null;
    return this.aiPricePerOrderOf(market);
  }

  /**
   * AI hamyon darvozasi (Claude'dan OLDIN). `{info}` — davom etish (billing
   * o'chiq yoki xodim bo'lsa `info: null`; ruxsatda hamyon holati, javobga
   * qo'shiladi); `{failure}` — ai-parse rad javobi. FAIL-CLOSED: narx yoki
   * hamyonni o'qib bo'lmasa `network` (AI chaqirilmaydi).
   */
  private async aiWalletGate(
    user: JwtUser,
    marketId: string,
  ): Promise<
    | { failure: AiParseFailure; info?: undefined }
    | { failure?: undefined; info: AiWalletParseInfo | null }
  > {
    if (!this.isAiBillingEnabled()) return { info: null };
    if (!isAiBillableRoles(this.normalizeRoles(user?.roles))) {
      return { info: null };
    }
    let res: AiWalletGateResponse;
    try {
      const priceOverride = await this.loadAiPriceOverride(marketId);
      res = await this.aiWalletSend<AiWalletGateResponse>(AI_WALLET_CMD.gate, {
        market_id: marketId,
        price_override: priceOverride,
      } satisfies AiWalletGateRequest);
    } catch (error: unknown) {
      this.logger.warn(
        `ai-parse: AI hamyon darvozasi ishlamadi (${this.errorName(error)}) — AI chaqirilmadi`,
      );
      return { failure: toParseFailure({ reason: 'network' }) };
    }
    if (res?.ok === true && res.state) {
      return { info: walletParseInfo(res.state) };
    }
    if (res?.ok === false && res.state) {
      return { failure: walletParseFailure(res) };
    }
    return { failure: toParseFailure({ reason: 'network' }) };
  }

  /**
   * ai-confirm: bitta buyurtmani hamyon bilan yaratish. `billing` null —
   * avvalgidek (`createAiOrder`). Aks holda:
   *  - takror (avval yaratilgan) — faqat `capture` (yangi yechim YO'Q);
   *  - `reserve` → rad bo'lsa buyurtma YARATILMAYDI (`ai_balance_insufficient`
   *    va h.k.) — «yetganicha yaratiladi» (ega 2026-12-06);
   *  - yaratildi → `capture`; aniq yaratilmadi → `refund`; natija
   *    noma'lum → pul band qoladi (tiklovchi hal qiladi).
   * `finalize` xatosi buyurtma natijasiga TA'SIR QILMAYDI (WARN).
   */
  private async createAiOrderBilled(
    item: EligibleAiOrder,
    req: { user: JwtUser },
    ctx: Parameters<OrderGatewayController['createAiOrder']>[2],
    billing: { marketId: string; priceOverride: number | null } | null,
  ): Promise<AiConfirmResult> {
    if (!billing) return this.createAiOrder(item, req, ctx);
    const { index } = item;
    const key = item.stableRequestId;
    if (!key) {
      return {
        index,
        ok: false,
        code: 'create_failed',
        reason:
          "AI buyurtmasi ai-parse natijasiga bog'lanmagan — matnni qayta yuborib yarating",
      };
    }
    if (item.replayOrderId) {
      await this.aiWalletFinalize(key, 'capture', item.replayOrderId);
      return this.createAiOrder(item, req, ctx);
    }
    let reserve: AiWalletReserveResponse;
    try {
      reserve = await this.aiWalletSend<AiWalletReserveResponse>(
        AI_WALLET_CMD.reserve,
        {
          key,
          market_id: billing.marketId,
          price_override: billing.priceOverride,
          draft_id: this.asStr(item.order.draft_id) || null,
          actor_id: this.asStr(req.user?.sub) || null,
        } satisfies AiWalletReserveRequest,
      );
    } catch (error: unknown) {
      this.logger.warn(
        `ai-confirm: AI hamyon band qilinmadi (${this.errorName(error)}) — yaratilmadi`,
      );
      return {
        index,
        ok: false,
        code: 'validation_unavailable',
        reason:
          'AI hisobini tekshirib bo‘lmadi — buyurtma yaratilmadi, birozdan so‘ng qayta yuboring',
      };
    }
    if (!reserve || reserve.ok !== true) {
      const failure = walletConfirmFailure(
        reserve?.ok === false ? reserve.reason : 'market_disabled',
        reserve?.ok === false ? reserve.balance_uzs : 0,
        reserve?.ok === false ? reserve.price_uzs : 0,
      );
      return { index, ok: false, ...failure };
    }
    let result: AiConfirmResult;
    try {
      result = await this.createAiOrder(item, req, ctx);
    } catch (error: unknown) {
      if (AI_DEFINITELY_NOT_CREATED_CODES.has(toConfirmFailure(error).code)) {
        await this.aiWalletFinalize(key, 'refund');
      }
      throw error;
    }
    if (result.ok && result.order_id) {
      await this.aiWalletFinalize(key, 'capture', result.order_id);
    } else if (
      !result.ok &&
      AI_DEFINITELY_NOT_CREATED_CODES.has(this.asStr(result.code))
    ) {
      await this.aiWalletFinalize(key, 'refund');
    }
    return result;
  }

  /** `ai.wallet.finalize` — xato faqat WARN (tiklovchi keyin hal qiladi). */
  private async aiWalletFinalize(
    key: string,
    outcome: 'capture' | 'refund',
    orderId?: string,
  ): Promise<void> {
    try {
      await this.aiWalletSend<AiWalletFinalizeResponse>(
        AI_WALLET_CMD.finalize,
        {
          key,
          outcome,
          ...(orderId ? { order_id: orderId } : {}),
        } satisfies AiWalletFinalizeRequest,
      );
    } catch (error: unknown) {
      this.logger.warn(
        `ai-confirm: AI hamyon ${outcome} yozilmadi (${this.errorName(error)}) — tiklovchi hal qiladi`,
      );
    }
  }

  /**
   * AI oqimi uchun market SERVER tomonda aniqlanadi (mijozga ishonilmaydi):
   *  - MARKET — token `sub`; tanadagi market_id E'TIBORSIZ;
   *  - MARKET_OPERATOR — faol a'zolik marketlari (identity
   *    `find_by_id.operator_markets`): bitta bo'lsa — o'sha (tanadagi
   *    market_id e'tiborsiz, avvalgidek); 2+ — tanadagi market_id majburiy va
   *    doirada bo'lishi shart (403 / 400); faol market yo'q — `{noMarket}`
   *    (parse → 200 no_market, confirm → 400);
   *  - SUPERADMIN / ADMIN / REGISTRATOR / MANAGER — tanadagi market_id
   *    majburiy, aks holda 400.
   */
  private async resolveAiMarket(
    user: JwtUser,
    bodyMarketId?: string,
  ): Promise<{ marketId: string } | { noMarket: true }> {
    const roles = this.normalizeRoles(user?.roles);
    if (roles.includes(RoleEnum.MARKET)) {
      const marketId = this.asStr(user?.sub).trim();
      return marketId ? { marketId } : { noMarket: true };
    }
    if (roles.includes(RoleEnum.MARKET_OPERATOR)) {
      const operatorProfile: unknown = await this.sendIdentityWithTimeout(
        { cmd: 'identity.user.find_by_id' },
        { id: user.sub },
      ).catch(() => null);
      const pick = pickOperatorMarket(
        operatorMarketScopeFromProfile(operatorProfile),
        bodyMarketId,
        { ignoreRequestedWhenSingle: true },
      );
      if (pick.ok) {
        return { marketId: pick.marketId };
      }
      if (pick.reason === 'unassigned') {
        return { noMarket: true };
      }
      if (pick.reason === 'foreign') {
        throw new ForbiddenException(OPERATOR_MARKET_FOREIGN_MESSAGE);
      }
      throw new BadRequestException(OPERATOR_MARKET_AMBIGUOUS_MESSAGE);
    }
    const marketId = this.asStr(bodyMarketId).trim();
    if (!marketId) {
      throw new BadRequestException('market_id majburiy');
    }
    return { marketId };
  }

  /**
   * ai-parse kiritmasini Claude'ga BORISHDAN OLDIN tekshiradi — xato 400.
   * Tartib: bo'sh kiritish → matn uzunligi → rasm soni (≤20) → har rasm
   * uchun tur (JPEG/PNG/WebP) → XOM hajm (4 MB) → haqiqiy imzo (magic
   * bytes). WHMAIqyo. 1,5 MB / jami 20 MB — kichraytirilgandan keyin
   * (`assertAiProcessedImages`).
   */
  private assertAiParseInput(text: string, images: UploadedAiImage[]): void {
    if (!text && !images.length) {
      throw new BadRequestException('Matn yoki rasm yuboring');
    }
    if (text.length > AI_TEXT_MAX_CHARS) {
      throw new BadRequestException(
        `Matn ${AI_TEXT_MAX_CHARS} belgidan oshmasligi kerak`,
      );
    }
    if (images.length > AI_MAX_IMAGES) {
      throw new BadRequestException(
        `Ko'pi bilan ${AI_MAX_IMAGES} ta rasm yuborish mumkin`,
      );
    }
    for (const image of images) {
      const mime = this.asStr(image?.mimetype).toLowerCase();
      if (!AI_IMAGE_MIME_ALLOWLIST.has(mime as AiImageMediaType)) {
        throw new BadRequestException('Faqat JPEG, PNG yoki WebP rasm');
      }
      const buffer = image.buffer;
      const size = Math.max(Number(image.size) || 0, buffer?.length ?? 0);
      if (size > AI_IMAGE_RAW_MAX_BYTES) {
        throw new BadRequestException(
          `Rasm ${aiMbLabel(AI_IMAGE_RAW_MAX_BYTES)} MB dan katta`,
        );
      }
      // `mimetype` ni MIJOZ yozadi — haqiqiy imzo tekshiriladi (audit S8).
      if (!Buffer.isBuffer(buffer) || !matchesDeclaredType(buffer, mime)) {
        throw new BadRequestException('Rasm fayli buzilgan yoki turi mos emas');
      }
    }
  }

  /**
   * Server KICHRAYTIRGANDAN KEYINGI rasmlar (Claude'ga aynan ketadigan
   * baytlar): har biri ≤ 1,5 MB (sharp yuklanmagan bo'lsa — xom chegara
   * 4 MB, ilgari o'tgan rasm rad etilmasin), jami ≤ 20 MB. Xato — 400.
   */
  private assertAiProcessedImages(
    images: ReadonlyArray<{ buffer: Buffer }>,
  ): void {
    const maxBytes = aiProcessedImageMaxBytes();
    let totalBytes = 0;
    for (const image of images) {
      const size = image.buffer.length;
      if (size > maxBytes) {
        throw new BadRequestException(
          `Rasm ${aiMbLabel(maxBytes)} MB dan katta (kichraytirilgandan keyin ham)`,
        );
      }
      totalBytes += size;
    }
    if (totalBytes > AI_IMAGES_TOTAL_MAX_BYTES) {
      throw new BadRequestException(
        `Rasmlar jami ${AI_IMAGES_TOTAL_MAX_MB_LABEL} MB dan oshmasligi kerak`,
      );
    }
  }

  /**
   * WHMAIqyo #3: rasmlarni vaqtinchalik saqlovga yozadi. Rasm yo'q, saqlov
   * sozlanmagan yoki yozish yiqilsa — null (chaqiruvchi base64 yo'liga
   * qaytadi; faqat WARN, rasm/kalit mazmuni log qilinmaydi).
   */
  private async storeAiImages(
    draftId: string,
    images: ReadonlyArray<{ buffer: Buffer; mediaType: AiImageMediaType }>,
  ): Promise<AiImageRef[] | null> {
    if (!this.aiImageStore || images.length === 0) return null;
    try {
      return await this.aiImageStore.putAll(draftId, images);
    } catch (error: unknown) {
      this.logger.warn(
        `ai-parse rasm saqlovi ishlamadi (${this.errorName(error)}) — base64 yo'li`,
      );
      return null;
    }
  }

  /**
   * AI RPC xatosini sababga o'giradi: timeout → 'network' (frontend
   * "Qayta urinib ko'ring"), boshqa har qanday xato → 'ai_error'.
   * ⚠️ Faqat xato TURI log qilinadi — payload/matn HECH QACHON.
   */
  private aiRpcFailureReason(
    error: unknown,
    cmd: string,
  ): 'network' | 'ai_error' {
    if (error instanceof TimeoutError) {
      this.logger.warn(`${cmd}: javob kelmadi (timeout) — reason=network`);
      return 'network';
    }
    this.logger.warn(
      `${cmd}: RPC xatosi (${this.errorName(error)}) — reason=ai_error`,
    );
    return 'ai_error';
  }

  private errorName(error: unknown): string {
    if (error instanceof Error) return error.name || 'Error';
    return typeof error;
  }

  /** `order.ai_resolve_preview` javobidan preview massivi; shakl buzuq bo'lsa null. */
  private extractAiPreviews(response: unknown): unknown[] | null {
    const body = response as {
      previews?: unknown;
      data?: { previews?: unknown };
    } | null;
    if (Array.isArray(body?.previews)) return body.previews as unknown[];
    if (Array.isArray(body?.data?.previews)) {
      return body.data.previews as unknown[];
    }
    return null;
  }

  /**
   * ALMASHTIRISH (BeePost `resolveReplacement`): AI `is_replacement` degan
   * har preview'ga telefonning oxirgi 9 raqami bo'yicha shu marketning eski
   * buyurtmasini bog'laydi — `replaced_order_id` (eng yangisi, avtomatik),
   * `replacement_candidates` va `replacement_lookup` (`applyAiReplacement`).
   * Telefon 9 raqamdan kam bo'lsa — qidirilmaydi (`not_found`, oddiy
   * buyurtma). FAIL-OPEN: qidiruv xatosi / timeout / byudjet qolmagani
   * ai-parse'ni BUZMAYDI, lekin "topilmadi" deb ham ko'rsatilmaydi
   * (`unavailable` — bot yaratmaydi). Bir telefon — bitta qidiruv; bitta
   * eski buyurtma shu xabarda faqat BIR preview'ga bog'lanadi.
   * ⚠️ Telefon log'ga YOZILMAYDI.
   */
  private async attachAiReplacements(
    previews: unknown[],
    marketId: string,
    budgetMs: number,
  ): Promise<void> {
    const targets = previews.filter(isAiReplacementPreview);
    if (!targets.length) return;
    const found = new Map<string, AiReplacementFound>();
    const phones = [
      ...new Set(
        targets
          .map((preview) => aiReplacementPhone9(preview.phone_number))
          .filter((phone): phone is string => phone !== null),
      ),
    ];
    const ms = Math.min(AI_REPLACEMENT_LOOKUP_TIMEOUT_MS, budgetMs);
    if (phones.length && ms >= AI_REPLACEMENT_MIN_BUDGET_MS) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const lookups = Promise.all(
        phones.map((phone9) =>
          this.findAiReplacementCandidates(marketId, phone9, ms).then(
            (result) => {
              found.set(phone9, result);
            },
            (error: unknown) => {
              this.logger.warn(
                `ai-parse: almashtirish nomzodlari olinmadi (${this.errorName(error)}) — tekshirilmadi`,
              );
            },
          ),
        ),
      );
      await Promise.race([
        lookups,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
    } else if (phones.length) {
      this.logger.warn(
        'ai-parse: almashtirish qidiruviga byudjet qolmadi — tekshirilmadi',
      );
    }
    const used = new Set<string>();
    for (const preview of targets) {
      const phone9 = aiReplacementPhone9(preview.phone_number);
      // Qidiruvsiz (telefon qisqa) — topilmadi; natijasi yo'q — tekshirilmadi.
      applyAiReplacement(
        preview,
        phone9 ? (found.get(phone9) ?? null) : { candidates: [], total: 0 },
        used,
      );
    }
  }

  /**
   * Bitta telefon uchun nomzodlar — `GET /orders/replaceable` ning telefon
   * yo'li bilan AYNI: identity `customer.search` → `customer_ids` →
   * order-service `order.replaceable` (shu market, yetkazilgan, hali
   * almashtirilmagan) → mahsulot nomlari katalogdan. Qidiruv raqamni matn
   * ichidan izlaydi — avto-tanlov uchun faqat telefoni AYNAN shu raqamli
   * mijozlar olinadi (`aiReplacementCustomerIds`). Qatorlar kengroq olinib
   * (`AI_REPLACEMENT_FETCH_LIMIT`) yaratilgan vaqt bo'yicha 10 tasi tanlanadi.
   */
  private async findAiReplacementCandidates(
    marketId: string,
    phone9: string,
    timeoutMs: number,
  ): Promise<AiReplacementFound> {
    const customers: unknown = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.customer.search' },
          { search: phone9, limit: 50 },
        )
        .pipe(timeout(timeoutMs)),
    );
    const customerIds = aiReplacementCustomerIds(
      this.extractRows(customers),
      phone9,
    );
    if (!customerIds.length) return { candidates: [], total: 0 };
    const response = (await firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.replaceable' },
          {
            market_id: marketId,
            customer_ids: customerIds,
            page: 1,
            limit: AI_REPLACEMENT_FETCH_LIMIT,
          },
        )
        .pipe(timeout(timeoutMs)),
    )) as { data?: { items?: unknown; total?: unknown } } | null;
    const rows = pickAiReplacementRows(
      Array.isArray(response?.data?.items)
        ? (response.data.items as Array<Record<string, unknown>>)
        : [],
      marketId,
    );
    if (!rows.length) return { candidates: [], total: 0 };
    await this.attachReplacementProductNames(rows);
    return {
      candidates: toAiReplacementCandidates(rows, marketId),
      total: Number(response?.data?.total) || 0,
    };
  }

  private distinctIds(values: unknown[]): string[] {
    return Array.from(
      new Set(values.map((value) => this.asStr(value).trim()).filter(Boolean)),
    );
  }

  private isDeletedRow(row: Record<string, unknown>): boolean {
    return row?.isDeleted === true || row?.is_deleted === true;
  }

  /**
   * UER0MpMX — `POST /orders` (va ai-confirm) da market va mahsulot egaligi
   * SERVER tomonda. Ilgari: mavjud bo'lmagan `market_id` bilan yetim buyurtma
   * yaratilardi; A marketning `product_id` si B marketning buyurtmasiga
   * yozilardi (IDOR — yorliq/chekda begona mahsulot); nofaol market va
   * `add_order=false` market ham buyurtma yaratardi (faqat frontend to'sardi).
   *  - market yo'q / market emas → 404 (identity o'zi tashlaydi);
   *  - market nofaol → 400;
   *  - market / market_operator roli va `add_order=false` → 400 (admin,
   *    registrator va filial xodimi market nomidan yaratishda davom etadi);
   *  - har `product_id` shu marketniki bo'lishi shart → 404.
   *
   * NFiXfmq6: tekshirilgan market yozuvi qaytariladi — ai-confirm undagi
   * `ai_price_per_order` ni (qo'shimcha RPC'siz) narx qaydi uchun oladi.
   */
  private async assertOrderMarket(
    marketId: string | undefined,
    roles: string[],
  ): Promise<
    (OrderMarketPhonePolicy & { ai_price_per_order?: unknown }) | null
  > {
    const id = String(marketId ?? '').trim();
    if (!id) {
      return null;
    }
    const response = await this.sendIdentityWithTimeout(
      { cmd: 'identity.market.find_by_id' },
      { id },
    );
    const market =
      (
        response as {
          data?: {
            id?: string;
            status?: string;
            add_order?: boolean;
            require_operator_phone?: boolean | null;
            default_operator_phone?: string | null;
            ai_price_per_order?: unknown;
          };
        } | null
      )?.data ?? null;
    if (!market) {
      throw new NotFoundException('Market topilmadi');
    }
    if (String(market.status ?? '').toLowerCase() !== 'active') {
      throw new BadRequestException(
        "Market faol emas — unga buyurtma yaratib bo'lmaydi",
      );
    }
    const isMarketSide =
      roles.includes(RoleEnum.MARKET) ||
      roles.includes(RoleEnum.MARKET_OPERATOR);
    if (isMarketSide && market.add_order === false) {
      throw new BadRequestException(
        "Bu marketga o'zi buyurtma yaratish ruxsat etilmagan (add_order o'chiq)",
      );
    }
    // VRyloH62: operator raqami sozlamasi — `createOrderInternal` qayta
    // so'ramasligi uchun shu javobdan qaytariladi.
    // NFiXfmq6: AI buyurtma narxi ham shu yozuvdan (ai-confirm narx qaydi).
    return {
      require_operator_phone: market.require_operator_phone === true,
      default_operator_phone: market.default_operator_phone ?? null,
      ai_price_per_order: market.ai_price_per_order,
    };
  }

  /**
   * VRyloH62 — market operatori `operator` maydonini bo'sh qoldirsa (forma,
   * bot, AI), buyurtmaga uning ISMI yoziladi (BeePost
   * `order.service.ts:362-365` kabi). Ilgari faqat `operator_id` yozilardi,
   * ko'rinadigan `operator` matni bo'sh qolardi. Ega 2026-11-11: registrator
   * operator EMAS — operator tanlamasa buyurtma operatorsiz qoladi, uning
   * ismi ham yozilmaydi.
   *
   * Qaytaradi: to'ldiriladigan ism yoki `null` (to'ldirish kerak emas —
   * matn yozilgan, rol boshqa yoki ism olinmadi). Ism olinmasa buyurtma
   * TO'XTAMAYDI (fail-open): bu faqat ko'rinadigan yorliq matni.
   */
  private async resolveCreateOperatorName(
    typed: unknown,
    roles: string[],
    user: JwtUser,
    preloaded: string | null | undefined,
  ): Promise<string | null> {
    if (this.asStr(typed).trim()) {
      return null;
    }
    if (!roles.includes(RoleEnum.MARKET_OPERATOR)) {
      return null;
    }
    if (preloaded !== undefined) {
      return preloaded || null;
    }
    return this.loadRequesterName(user?.sub);
  }

  /** So'rovchi ismi (identity) — 3 s, xato/timeout'da `null`. */
  private async loadRequesterName(userId: unknown): Promise<string | null> {
    const id = this.asStr(userId).trim();
    if (!id) return null;
    const profile: unknown = await firstValueFrom(
      this.identityClient
        .send({ cmd: 'identity.user.find_by_id' }, { id })
        .pipe(timeout(3000)),
    ).catch(() => null);
    const name = (profile as { data?: { name?: unknown } } | null)?.data?.name;
    return this.asStr(name).trim() || null;
  }

  /**
   * NFiXfmq6: market yozuvidagi AI buyurtma narxi (so'm) — nomanfiy son yoki
   * null (bo'sh / eski identity → ai-service global `AI_PRICE_PER_ORDER`).
   */
  private aiPricePerOrderOf(
    market: { ai_price_per_order?: unknown } | null,
  ): number | null {
    const raw = market?.ai_price_per_order;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  /**
   * Buyurtmani tahrirlashda (`PATCH orders/:id(/full)`) QO'SHILGAN mahsulot
   * ham aynan shu buyurtma marketiniki bo'lsin — yaratishdagi UER0MpMX bilan
   * bir xil (oynada «Mahsulot qo'shish» bor). Buyurtmada allaqachon turgan
   * mahsulotlar qayta tekshirilmaydi: katalogdan keyin o'chirilgan bo'lsa ham
   * son o'zgartirish ishlayveradi.
   */
  private async assertAddedOrderProductsOwned(
    orderId: string,
    items: Array<{ product_id?: string | null }> | undefined,
  ): Promise<void> {
    if (!Array.isArray(items) || !items.some((item) => item?.product_id)) {
      return;
    }
    const order = await this.findOrderRowForScope(orderId);
    if (!order) {
      throw new NotFoundException('Buyurtma topilmadi');
    }
    const orderItems: unknown[] = Array.isArray(order.items) ? order.items : [];
    const existing = new Set(
      orderItems.map((item) => {
        const row = (item ?? {}) as {
          product_id?: unknown;
          product?: { id?: unknown } | null;
        };
        return this.asStr(row.product_id ?? row.product?.id).trim();
      }),
    );
    const added = items.filter((item) => {
      const productId = this.asStr(item?.product_id).trim();
      return Boolean(productId) && !existing.has(productId);
    });
    await this.assertOrderProductsOwned(this.asStr(order.market_id), added);
  }

  /** UER0MpMX: har `product_id` aynan shu marketniki bo'lishi shart (IDOR). */
  private async assertOrderProductsOwned(
    marketId: string | undefined,
    items: Array<{ product_id?: string | null }>,
  ): Promise<void> {
    const id = String(marketId ?? '').trim();
    const productIds = this.distinctIds(items.map((item) => item?.product_id));
    if (!id || !productIds.length || !this.catalogClient) {
      return;
    }
    let lookup: unknown;
    try {
      lookup = await this.findAiConfirmProducts(productIds);
    } catch {
      // Fail-closed: tekshiruvsiz begona mahsulot yozilmasin.
      throw new ServiceUnavailableException(
        "Mahsulotlarni tekshirib bo'lmadi — keyinroq qayta urinib ko'ring",
      );
    }
    const rows = this.extractRows(lookup);
    const ownerById = new Map(
      rows
        .filter((row) => !this.isDeletedRow(row))
        .map((row) => [
          this.asStr(row?.id).trim(),
          this.asStr(row?.user_id ?? row?.market_id).trim(),
        ]),
    );
    for (const productId of productIds) {
      if (ownerById.get(productId) !== id) {
        throw new NotFoundException(`Mahsulot topilmadi: ${productId}`);
      }
    }
  }

  private async findAiConfirmProducts(ids: string[]): Promise<unknown> {
    if (!this.catalogClient) {
      throw new Error('CATALOG client sozlanmagan');
    }
    return firstValueFrom(
      this.catalogClient
        .send<unknown>({ cmd: 'catalog.product.find_by_ids' }, { ids })
        .pipe(timeout(AI_CONFIRM_LOOKUP_TIMEOUT_MS)),
    );
  }

  /**
   * ai-confirm SERVER TOMONDA QAYTA TEKSHIRUVI uchun ma'lumot: partiyadagi
   * barcha tumanlar BITTA `logistics.district.find_by_ids`, barcha mahsulotlar
   * BITTA `catalog.product.find_by_ids` bilan o'qiladi (wgqxS0Cp #11).
   * Istalgan biri ishlamasa `null` — chaqiruvchi takror BO'LMAGAN hamma
   * buyurtmani `validation_unavailable` qiladi (tekshiruvsiz yaratish YO'Q);
   * takror bandlar (`loadAiReplays`) baribir `idempotent_replay`.
   */
  private async loadAiConfirmLookups(orders: AiConfirmOrderDto[]): Promise<{
    districts: Array<Record<string, unknown>>;
    products: Array<Record<string, unknown>>;
  } | null> {
    const districtIds = this.distinctIds(
      orders.flatMap((order) => [
        order?.district_id,
        order?.customer?.district_id,
      ]),
    );
    const productIds = this.distinctIds(
      orders.flatMap((order) =>
        (Array.isArray(order?.items) ? order.items : []).map(
          (item) => item?.product_id,
        ),
      ),
    );
    try {
      const [districtResponse, productResponse]: [unknown, unknown] =
        await Promise.all([
          districtIds.length
            ? firstValueFrom(
                this.logisticsClient
                  .send<unknown>(
                    { cmd: 'logistics.district.find_by_ids' },
                    { ids: districtIds },
                  )
                  .pipe(timeout(AI_CONFIRM_LOOKUP_TIMEOUT_MS)),
              )
            : Promise.resolve([]),
          productIds.length
            ? this.findAiConfirmProducts(productIds)
            : Promise.resolve([]),
        ]);
      return {
        districts: this.extractRows(districtResponse).filter(
          (row) => !this.isDeletedRow(row),
        ),
        products: this.extractRows(productResponse),
      };
    } catch (error: unknown) {
      this.logger.warn(
        `ai-confirm: tuman/mahsulot tekshiruvi ishlamadi (${this.errorName(error)}) — validation_unavailable`,
      );
      return null;
    }
  }

  /**
   * Bitta tasdiqlangan AI buyurtmani mavjud `POST /orders` yo'li
   * (`createOrderInternal`) bilan yaratadi.
   *
   * ⚠️ `status`, `source`, `branch_id` YUBORILMAYDI: holat sukutdagi NEW
   * ("Yangi buyurtmalar" ekranida ko'rinadi — bot yo'lidagi CREATED tuzog'i
   * takrorlanmaydi), filial esa rol bo'yicha `createOrderInternal` da
   * qo'yiladi. `region_id` — DB'dagi tuman yozuvidan. `operator` — FAQAT
   * matn, undan `operator_id` HECH QACHON aniqlanmaydi. `operator_id` —
   * formadagi tanlov (`order.operator_id`) bo'lsa `createOrderInternal` uni
   * POST /orders kabi tekshiradi (shu marketning faol operatori, aks holda
   * 400 → shu buyurtma `create_failed`) va ismini yozadi; bo'lmasa ROLDAN
   * (MARKET_OPERATOR → sub, qolganlar — registrator ham, 2026-11-11 — null).
   */
  private async createAiOrder(
    item: EligibleAiOrder,
    req: { user: JwtUser },
    ctx: {
      marketId: string;
      /** VRyloH62: partiya boshida olingan market profili. */
      marketProfile?: OrderMarketPhonePolicy | null;
      /** VRyloH62: partiya boshida olingan so'rovchi ismi. */
      operatorName?: string | null;
      includeMarketId: boolean;
      branchAssignment: BranchAssignment | null;
      /** 6kHnNH9j: so'rov darajasidagi manba tanlovi. */
      fulfillment?: OrderFulfillmentMode;
      /** Ega 2026-12-09: bot — market guruhida tasdiqlanguncha `created`. */
      awaitMarketConfirm?: boolean;
    },
  ): Promise<AiConfirmResult> {
    const { order, index } = item;
    // Takror (`loadAiReplays`): buyurtma ayni barqaror kalit bilan avval
    // yaratilgan — tekshiruvsiz, order-service javobidagi takror bilan AYNI shakl.
    if (item.replayOrderId) {
      return {
        index,
        ok: true,
        order_id: item.replayOrderId,
        idempotent_replay: true,
      };
    }
    const mapped: CreateOrderRequestDto = {
      // 6kHnNH9j: buyurtma → so'rov → sukut `auto` (createOrderInternal).
      ...((order.fulfillment ?? ctx.fulfillment)
        ? { fulfillment: order.fulfillment ?? ctx.fulfillment }
        : {}),
      customer: {
        name: order.customer.name,
        phone_number: order.customer.phone_number,
        district_id: item.districtId,
        ...(order.customer.extra_number
          ? { extra_number: order.customer.extra_number }
          : {}),
        ...(order.customer.address ? { address: order.customer.address } : {}),
      },
      ...(ctx.includeMarketId ? { market_id: ctx.marketId } : {}),
      // Mavjud mijoz tanlovi — POST /orders egalik qoidasi
      // (`resolveScopedCustomerId`); tasdiqlanmasa shu buyurtma rad
      // (`strictCustomerId`, pastda). Berilmasa — avvalgidek telefon yo'li.
      ...(order.customer_id ? { customer_id: order.customer_id } : {}),
      // txmkXVBa: «Kartani ham yangilash» (berilmasa — karta o'zgarmaydi).
      ...(order.update_customer_card === true
        ? { update_customer_card: true }
        : {}),
      // T8: maxsus belgilar har buyurtmaga ALOHIDA (partiyadagi boshqasiga o'tmaydi).
      ...(order.special_categories
        ? { special_categories: order.special_categories }
        : {}),
      district_id: item.districtId,
      region_id: item.regionId,
      address: order.address ?? order.customer.address ?? null,
      where_deliver: order.where_deliver,
      // Narxsiz faqat almashtirish o'tadi (DTO) — bepul almashtirish, 0
      // (BeePost). Imzoda ham bo'sh narx 0 hisoblanadi.
      total_price: order.total_price ?? 0,
      comment: order.comment ?? null,
      operator: order.operator ?? null,
      // «Operator» tanlovi — POST /orders bilan AYNI tekshiruv
      // (`createOrderInternal` → `resolveChosenOrderOperator`); berilmasa
      // maydon umuman yuborilmaydi (avvalgi xulq).
      ...(order.operator_id ? { operator_id: order.operator_id } : {}),
      // VRyloH62: formadagi operator raqami — 1-/2-raqam qarori
      // `createOrderInternal` da (`resolveOrderOperatorPhones`, POST /orders
      // bilan AYNI). Ilgari uzatilmasdi: raqam majburiy, doimiy raqamsiz
      // marketda veb AI buyurtmasi DOIM 400 (`create_failed`) bo'lardi.
      ...(order.operator_phone ? { operator_phone: order.operator_phone } : {}),
      // Almashtirish: order-service eski buyurtmani shu market (ctx.marketId —
      // server aniqlagan) bo'yicha tekshiradi; begona buyurtma — 400.
      ...(order.replaced_order_id
        ? { replaced_order_id: order.replaced_order_id }
        : {}),
      items: order.items.map((orderItem) =>
        orderItem.product_id
          ? {
              product_id: String(orderItem.product_id),
              quantity: orderItem.quantity,
            }
          : {
              product_name: this.asStr(orderItem.product_name),
              quantity: orderItem.quantity,
            },
      ),
    };

    // Cp2v3ZJ7: draft_id + ai_item_index bo'lsa BARQAROR kalit
    // (`ai:<market>:<draft>:<idx>`, ⚠️ request_id payloadga shu yerda ANIQ
    // yoziladi — aks holda rmqSend/withRequestId random UUID qo'yib himoyani
    // jimgina o'chirardi), mazmun imzosi esa ichki 2-qatlam (`ai_signature`).
    // Bo'lmasa — eski yo'l: request_id = `ai-dedupe:<imzo>` (10 daqiqa).
    const response: unknown = await this.createOrderInternal(mapped, req, {
      requestId: item.stableRequestId ?? `${AI_DEDUPE_PREFIX}${item.signature}`,
      ...(item.stableRequestId ? { aiSignature: item.signature } : {}),
      aiAudit: item.aiAudit,
      marketId: ctx.marketId,
      marketProfile: ctx.marketProfile ?? null,
      operatorName: ctx.operatorName ?? null,
      branchAssignment: ctx.branchAssignment,
      strictCustomerId: true,
      // Partiya boshida tekshirilgan (`resolveAiChosenOperators`).
      ...(item.chosenOperator ? { chosenOperator: item.chosenOperator } : {}),
      ...(ctx.awaitMarketConfirm ? { awaitMarketConfirm: true } : {}),
    });
    const body = (response ?? {}) as {
      id?: unknown;
      status?: unknown;
      data?: { id?: unknown; status?: unknown } | null;
      idempotent_replay?: unknown;
    };
    const orderId = this.asStr(body.data?.id ?? body.id).trim();
    const awaiting =
      this.asStr(body.data?.status ?? body.status) === Order_status.CREATED
        ? { awaiting_market_confirm: true }
        : {};

    // Cp2v3ZJ7 TC2: AYNI draft bandi avval yaratilgan — o'sha buyurtma
    // qaytdi (yangisi yaratilmadi). Bu MUVAFFAQIYAT: UI kartani qulflaydi.
    if (item.stableRequestId && body.idempotent_replay === true) {
      return {
        index,
        ok: true,
        ...(orderId ? { order_id: orderId } : {}),
        idempotent_replay: true,
        ...awaiting,
      };
    }

    // order.create keshdan qaytdi — xuddi shu buyurtma 10 daqiqa ichida
    // allaqachon yaratilgan; yangisi YARATILMADI (wgqxS0Cp #13).
    if (body.idempotent_replay === true) {
      return {
        index,
        ok: false,
        code: 'duplicate_recent',
        ...(orderId ? { order_id: orderId } : {}),
        reason: `Bu buyurtma 10 daqiqa ichida allaqachon yaratilgan${
          orderId ? ` (#${orderId})` : ''
        } — takror yaratilmadi`,
      };
    }
    return {
      index,
      ok: true,
      ...(orderId ? { order_id: orderId } : {}),
      idempotent_replay: false,
      ...awaiting,
    };
  }

  /**
   * AI xarajatini (ai_usage_log) yaratilgan buyurtmalarga bog'laydi — har
   * `draft_id` uchun BITTA `ai.usage.link_orders` (lYVuADRE #18).
   * vncdmXOy: shu xabarda `items` (order_id, item_index, server hisoblagan
   * edited_fields) va `confirmed_by` — ai-service `ai_order_draft_item` ga
   * yozadi (draft ↔ buyurtma bog'lanishining asosiy manbai).
   * Fire-and-forget: javob kutilmaydi, xato faqat WARN — buyurtma natijasiga
   * TA'SIR QILMAYDI. ⚠️ Qayta urinish YO'Q (ai.* RPC).
   * `idempotent_replay` (avval yaratilgan) natijalar HAM bog'lanadi: 1-urinish
   * `timeout_unknown` (ok:false) bo'lsa u bog'lanmagan — aks holda buyurtma
   * draft'ga va AI xarajatiga HECH QACHON bog'lanmasdi. Takror bog'lash
   * xavfsiz (idempotent): `ai_order_draft_item` — `ON CONFLICT (order_id)
   * DO NOTHING` (narx faqat YANGI qatorga muzlatiladi, `charged_uzs` 0;
   * birinchi bog'lanishdagi edited_fields saqlanadi), `ai_usage_log.order_ids`
   * — `DISTINCT` birlashma.
   * NFiXfmq6: `ai_price_per_order` — market yozuvidagi narx (null — global);
   * ai-service uni har YANGI bog'langan buyurtmaga muzlatadi (`order_id`
   * UNIQUE — ikki marta chaqiruvda narx faqat bir marta qayd qilinadi).
   */
  private linkAiUsageOrders(
    orders: AiConfirmOrderDto[],
    results: Map<number, AiConfirmResult>,
    marketId: string,
    eligible: EligibleAiOrder[] = [],
    confirmedBy?: string,
    aiPricePerOrder: number | null = null,
  ): void {
    // (AI ack B1) TEZ navbat — Claude chaqiruvlari ortida kutmaydi.
    const aiDraftClient = this.aiDraftClient();
    if (!aiDraftClient) return;
    const editedByIndex = new Map(
      eligible.map((item) => [item.index, item.editedFields]),
    );
    const correctionsByIndex = new Map(
      eligible.map((item) => [item.index, item.fieldCorrections ?? null]),
    );
    const byDraft = new Map<
      string,
      { orderIds: string[]; items: AiDraftLinkItem[] }
    >();
    orders.forEach((order, index) => {
      const result = results.get(index);
      const draftId = this.asStr(order?.draft_id).trim();
      if (!result?.ok || !result.order_id || !draftId) return;
      const entry = byDraft.get(draftId) ?? { orderIds: [], items: [] };
      entry.orderIds.push(result.order_id);
      entry.items.push({
        item_index:
          typeof order.ai_item_index === 'number' ? order.ai_item_index : null,
        order_id: result.order_id,
        edited_fields: editedByIndex.get(index) ?? null,
        field_corrections: correctionsByIndex.get(index) ?? null,
      });
      byDraft.set(draftId, entry);
    });
    const confirmer = this.asStr(confirmedBy).trim();
    for (const [draftId, entry] of byDraft) {
      void firstValueFrom(
        aiDraftClient
          .send(
            { cmd: 'ai.usage.link_orders' },
            {
              draft_id: draftId,
              order_ids: entry.orderIds,
              market_id: marketId,
              items: entry.items,
              ...(confirmer ? { confirmed_by: confirmer } : {}),
              ai_price_per_order: aiPricePerOrder,
            },
          )
          .pipe(timeout(RMQ_FIRE_AND_FORGET_TIMEOUT)),
      ).catch((error: unknown) => {
        this.logger.warn(
          `ai.usage.link_orders yuborilmadi (draft ${draftId}): ${this.errorName(error)}`,
        );
      });
    }
  }

  /**
   * vncdmXOy: partiyadagi draft'lar konteksti (`ai.draft.confirm_context`) —
   * BITTA RPC, qisqa timeout. Xato/timeout/AI o'chiq → bo'sh Map (yaratish
   * to'xtamaydi). Faqat shu marketning draft'lari qaytadi (ai-service sharti).
   */
  private async loadAiDraftContexts(
    marketId: string,
    draftIds: string[],
  ): Promise<Map<string, AiDraftConfirmContext> | null> {
    const out = new Map<string, AiDraftConfirmContext>();
    if (draftIds.length === 0) return out;
    // AI ack: ai-service bo'lmasa tekshiruvlarni o'qib bo'lmaydi — `null`
    // (chaqiruvchi FAIL-CLOSED 503 qaytaradi).
    // (AI ack B1) TEZ navbat (`AI_FAST`): umumiy `ai_queue` da 8 ta
    // ekstraksiya ochiq turganda 3 s ichida javob kelmasdi.
    const aiDraftClient = this.aiDraftClient();
    if (!aiDraftClient) return null;
    try {
      const response: unknown = await firstValueFrom(
        aiDraftClient
          .send<unknown>(
            { cmd: 'ai.draft.confirm_context' },
            { market_id: marketId, draft_ids: draftIds },
          )
          .pipe(timeout(AI_DRAFT_CONTEXT_TIMEOUT_MS)),
      );
      const drafts = (response as { drafts?: unknown } | null)?.drafts;
      for (const d of Array.isArray(drafts) ? drafts : []) {
        const ctx = d as AiDraftConfirmContext;
        if (typeof ctx?.draft_id === 'string') out.set(ctx.draft_id, ctx);
      }
    } catch (error: unknown) {
      this.logger.warn(
        `ai.draft.confirm_context ishlamadi (${this.errorName(error)}) — AI tekshiruvlarini o'qib bo'lmadi`,
      );
      return null;
    }
    return out;
  }

  /**
   * ai-confirm takrori — barqaror kalitlar (`ai:<market>:<draft>:<idx>`,
   * market — server aniqlagan) bo'yicha order-service'dan BITTA so'rov
   * (`order.ai_confirm.completed`, faqat o'qish). Qaytaradi: so'rovdagi
   * `orders[]` o'rni → avval yaratilgan buyurtma id'si. Kalitda market bor —
   * boshqa market natijasi qaytmaydi. So'rov ishlamasa (timeout, eski
   * order-service) — bo'sh Map va avvalgi yo'l (tekshiruvlar + `order.create`
   * idempotentligi) ishlaydi.
   */
  private async loadAiReplays(
    orders: AiConfirmOrderDto[],
    marketId: string,
  ): Promise<Map<number, string>> {
    const keyByIndex = new Map<number, string>();
    orders.forEach((order, index) => {
      const key = aiStableRequestId(
        marketId,
        order?.draft_id,
        order?.ai_item_index,
      );
      if (key) keyByIndex.set(index, key);
    });
    const replays = new Map<number, string>();
    if (keyByIndex.size === 0) return replays;
    let response: unknown;
    try {
      response = await firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.ai_confirm.completed' },
            {
              market_id: marketId,
              request_ids: [...new Set(keyByIndex.values())],
            },
          )
          .pipe(timeout(AI_REPLAY_LOOKUP_TIMEOUT_MS)),
      );
    } catch (error: unknown) {
      this.logger.warn(
        `ai-confirm: takror tekshiruvi ishlamadi (${this.errorName(error)}) — odatiy yo'l`,
      );
      return replays;
    }
    const items = (response as { data?: { items?: unknown } } | null)?.data
      ?.items;
    const byKey = new Map<string, string>();
    for (const row of Array.isArray(items) ? items : []) {
      const requestId = this.asStr(
        (row as { request_id?: unknown })?.request_id,
      );
      const orderId = this.asStr((row as { order_id?: unknown })?.order_id);
      if (requestId && /^\d{1,19}$/.test(orderId)) {
        byKey.set(requestId, orderId);
      }
    }
    for (const [index, key] of keyByIndex) {
      const orderId = byKey.get(key);
      if (orderId) replays.set(index, orderId);
    }
    return replays;
  }

  /**
   * ai-confirm «Operator» tanlovi (`orders[].operator_id`) — POST /orders
   * bilan AYNI tekshiruv (`resolveChosenOrderOperator`), lekin yaratishdan
   * OLDIN va partiyaga bir marta:
   *  - bir xil `operator_id` uchun identity bir marta so'raladi (market
   *    partiyada bitta), turli id'lar — PARALLEL;
   *  - 400 (begona/nofaol operator, market operatori boshqasini tanlagan) →
   *    shu buyurtma `create_failed`, sababi — POST /orders matni;
   *  - identity javob bermasa/xato → `validation_unavailable` (buyurtma ANIQ
   *    yaratilmagan — `timeout_unknown` «yaratilgan bo'lishi mumkin» EMAS);
   *    operatorsiz buyurtma saqlanmaydi (fail-closed).
   * Qaytaradi: yaratishga qolgan buyurtmalar (`chosenOperator` bilan).
   */
  private async resolveAiChosenOperators(
    eligible: EligibleAiOrder[],
    req: { user: JwtUser },
    marketId: string,
    roles: string[],
    results: Map<number, AiConfirmResult>,
  ): Promise<EligibleAiOrder[]> {
    // Takror (buyurtma allaqachon yaratilgan, `replayOrderId`) —
    // tekshirilmaydi: operator keyin o'chirilgan bo'lsa ham mavjud buyurtma
    // `create_failed` bo'lib ko'rinmasin.
    const operatorIdOf = (item: EligibleAiOrder) =>
      item.replayOrderId ? '' : this.asStr(item.order.operator_id).trim();
    // Avval HAMMA noyob operator_id so'rovi bir vaqtda boshlanadi (har biri
    // 8 s gacha — ketma-ket kutilsa 75 s partiya muddatini yerdi), keyin
    // natijalar bandlarga taqsimlanadi.
    type Settled =
      | { ok: true; value: ChosenOrderOperator | null }
      | { ok: false; error: unknown };
    const lookups = new Map<string, Promise<Settled>>();
    for (const item of eligible) {
      const operatorId = operatorIdOf(item);
      if (!operatorId || lookups.has(operatorId)) continue;
      lookups.set(
        operatorId,
        resolveChosenOrderOperator({
          operatorId,
          roles,
          requesterId: req.user.sub,
          marketId,
          loadSelectable: (payload) =>
            this.sendIdentityWithTimeout(
              { cmd: MARKET_OPERATOR_SELECTABLE_CMD },
              payload,
            ),
        }).then(
          (value): Settled => ({ ok: true, value }),
          (error: unknown): Settled => ({ ok: false, error }),
        ),
      );
    }
    const settled = new Map<string, Settled>();
    await Promise.all(
      [...lookups].map(async ([operatorId, lookup]) => {
        settled.set(operatorId, await lookup);
      }),
    );

    const kept: EligibleAiOrder[] = [];
    for (const item of eligible) {
      const outcome = settled.get(operatorIdOf(item));
      if (!outcome) {
        kept.push(item);
        continue;
      }
      if (outcome.ok) {
        if (outcome.value) item.chosenOperator = outcome.value;
        kept.push(item);
      } else {
        const { error } = outcome;
        if (error instanceof BadRequestException) {
          results.set(item.index, {
            index: item.index,
            ok: false,
            ...toConfirmFailure(error),
          });
        } else {
          this.logger.warn(
            `ai-confirm: operator tekshiruvi ishlamadi (${this.errorName(error)}) — validation_unavailable`,
          );
          results.set(item.index, {
            index: item.index,
            ok: false,
            code: 'validation_unavailable',
            reason: AI_OPERATOR_CHECK_UNAVAILABLE_REASON,
          });
        }
      }
    }
    return kept;
  }

  /**
   * vncdmXOy #2: har eligible buyurtmaga `aiAudit` (activity_log metadata) va
   * SERVER tomonda hisoblangan `editedFields`. draft_id bo'lmasa — audit yo'q
   * (oddiy qo'lda kiritilgan buyurtma kabi; majburiy rejimda bunga
   * `AI_DRAFT_REQUIRED` yo'l qo'ymaydi).
   *
   * AI ack darvozalari (`aiAckGate`; `AI_ACK_CHECKS_ENFORCE=off` da faqat
   * WARN, yaratish davom etadi):
   *  - ai-service javob bermadi → 503 `AI_CHECKS_UNAVAILABLE`;
   *  - draft shu market uchun yo'q → 400 `AI_DRAFT_NOT_FOUND`;
   *  - snapshot bor, lekin `index === ai_item_index` yozuv yo'q → 400
   *    `AI_DRAFT_ITEM_NOT_FOUND` (B2);
   *  - snapshot yo'q, draft YOSH (< 2 daqiqa) va tozalanmagan → 503
   *    `AI_CHECKS_UNAVAILABLE` (S1: fire-and-forget `attach_preview` bilan
   *    poyga — qayta urinishda snapshot bo'ladi).
   * Fail-open (`checks_unverified`, WARN + hisoblagich) faqat: eski snapshot
   * (`check_codes` yo'q), retention tozalagan, yoki snapshot yo'q va draft
   * eski / eski ai-service holat bermadi.
   */
  private async attachAiAudit(
    eligible: EligibleAiOrder[],
    marketId: string,
  ): Promise<void> {
    const draftIds = this.distinctIds(
      eligible.map((item) => item.order.draft_id),
    );
    if (draftIds.length === 0) return;
    const draftItems = eligible.filter(
      (item) => this.asStr(item.order.draft_id).trim() !== '',
    );
    const loaded = await this.loadAiDraftContexts(marketId, draftIds);
    if (!loaded) {
      // AI ack (FE sessiya / ega, 2026-11-15): FAIL-CLOSED — saqlangan
      // tekshiruvlarni o'qib bo'lmasa hech narsa yaratilmaydi.
      this.aiAckGate(
        'checks_unavailable',
        draftItems.length,
        this.aiChecksUnavailable(),
      );
    }
    const contexts = loaded ?? new Map<string, AiDraftConfirmContext>();
    // AI ack (FE sessiya / ega, 2026-11-15): ai-service javob berdi, lekin
    // draft shu market uchun yo'q (soxta UUID yoki saqlanmagan) — tasdiqni
    // tekshirib bo'lmaydi, 400. (Log-only'da ai-service javob bermagan
    // bo'lsa bu tekshiruv o'tkazib yuboriladi — yuqorida would_503.)
    const unknownDraft = loaded
      ? draftItems
          .filter(
            (item) => !contexts.has(this.asStr(item.order.draft_id).trim()),
          )
          .map((item) => item.index)
      : [];
    if (unknownDraft.length > 0) {
      this.aiAckGate(
        'draft_not_found',
        unknownDraft.length,
        new BadRequestException({
          statusCode: 400,
          code: AI_DRAFT_NOT_FOUND,
          message:
            "AI natijasi topilmadi — matnni AI bilan qayta tahlil qiling yoki buyurtmani qo'lda yarating",
          indexes: unknownDraft,
        }),
      );
    }
    const itemNotFound: number[] = [];
    const snapshotPending: number[] = [];
    const failOpen: Record<
      'fail_open_legacy' | 'fail_open_purged' | 'fail_open_snapshot_missing',
      number[]
    > = {
      fail_open_legacy: [],
      fail_open_purged: [],
      fail_open_snapshot_missing: [],
    };
    const now = Date.now();
    for (const item of draftItems) {
      const draftId = this.asStr(item.order.draft_id).trim();
      const ctx = contexts.get(draftId) ?? null;
      const itemIndex =
        typeof item.order.ai_item_index === 'number'
          ? item.order.ai_item_index
          : null;
      const snapshots = Array.isArray(ctx?.previews) ? ctx.previews : null;
      const preview =
        snapshots && itemIndex !== null
          ? (snapshots.find((p) => p.index === itemIndex) ?? null)
          : null;
      if (ctx) {
        if (snapshots && !preview) {
          // B2: snapshot haqiqiy, lekin bunday buyurtma yo'q (soxta indeks).
          itemNotFound.push(item.index);
        } else if (!snapshots) {
          const state = ctx.snapshot_state;
          const createdMs = Date.parse(this.asStr(ctx.created_at));
          if (state === 'purged') {
            failOpen.fail_open_purged.push(item.index);
          } else if (
            state === 'pending' &&
            (!Number.isFinite(createdMs) ||
              now - createdMs < AI_SNAPSHOT_PENDING_MAX_AGE_MS)
          ) {
            // S1: attach_preview hali yetib kelmagan (poyga) — qayta urinish.
            snapshotPending.push(item.index);
          } else {
            failOpen.fail_open_snapshot_missing.push(item.index);
          }
        } else if (!Array.isArray(preview?.check_codes)) {
          failOpen.fail_open_legacy.push(item.index);
        }
      }
      const confirmedForAudit = {
        customer: item.order.customer,
        district_id: item.districtId,
        region_id: item.regionId,
        address: item.order.address,
        total_price: item.order.total_price,
        where_deliver: item.order.where_deliver,
        comment: item.order.comment,
        // Operator tanlangan bo'lsa buyurtmaga UNING ismi yoziladi (matn
        // e'tiborsiz) — audit ham saqlanadigan qiymatni ko'rsin.
        operator: item.chosenOperator
          ? item.chosenOperator.name || null
          : item.order.operator,
        items: item.order.items,
      };
      item.editedFields = preview
        ? computeEditedFields(preview, confirmedForAudit)
        : null;
      // AI ack: talab — faqat saqlangan snapshot'dagi kodlardan (mijozga
      // ishonilmaydi), operator tuzatgan maydon tekshiruvi tushib qoladi.
      item.requiredAcks = requiredAckChecks(preview, item.editedFields);
      // J3hEDtFN #4: eval manbai — faqat ai_order_draft_item'ga (activity_log
      // metadata'siga EMAS: u yerda ism/manzil qiymati kerak emas).
      item.fieldCorrections =
        preview && item.editedFields && item.editedFields.length > 0
          ? computeFieldCorrections(
              preview,
              confirmedForAudit,
              item.editedFields,
            )
          : null;
      const draftCostUzs = ctx ? Number(ctx.cost_uzs) || 0 : null;
      item.aiAudit = {
        ai: true,
        ai_draft_id: draftId,
        ai_item_index: itemIndex,
        // draft shu marketniki va ai-service'da topildi.
        ai_draft_verified: ctx !== null,
        model: ctx?.model ?? null,
        prompt_version: ctx?.prompt_version ?? null,
        ai_draft_cost_uzs: draftCostUzs,
        // Buyurtma ulushi: draft xarajati / AI taklif qilgan buyurtmalar soni.
        ai_cost_uzs:
          draftCostUzs === null
            ? null
            : Math.round(
                (draftCostUzs / Math.max(1, Number(ctx?.preview_count) || 1)) *
                  100,
              ) / 100,
        edited_fields: item.editedFields,
        // AI ack: tekshiruvlar tasdiqlanmadi — eski (feature'dan oldingi)
        // draft: snapshot yoki undagi `check_codes` yo'q (fail-open), yoki
        // log-only rejimda darvoza o'tkazib yuborgan.
        checks_unverified:
          !preview || !Array.isArray(preview.check_codes) || undefined,
      };
    }
    if (itemNotFound.length > 0) {
      this.aiAckGate(
        'item_not_found',
        itemNotFound.length,
        new BadRequestException({
          statusCode: 400,
          code: AI_DRAFT_ITEM_NOT_FOUND,
          message:
            "AI natijasida bu buyurtma topilmadi — matnni AI bilan qayta tahlil qiling yoki buyurtmani qo'lda yarating",
          indexes: itemNotFound,
        }),
      );
    }
    if (snapshotPending.length > 0) {
      this.aiAckGate(
        'snapshot_pending',
        snapshotPending.length,
        this.aiChecksUnavailable(),
      );
    }
    // S7: fail-open — WARN + hisoblagich (darvoza emas, rejimdan qat'i nazar).
    const enforced = this.isAiAckEnforced();
    for (const [outcome, indexes] of Object.entries(failOpen) as [
      keyof typeof failOpen,
      number[],
    ][]) {
      if (indexes.length === 0) continue;
      recordAiAck(outcome, enforced, indexes.length);
      this.logger.warn(
        `ai_ack ${outcome} orders=${indexes.length} indexes=${indexes.join(',')} — AI tekshiruvlari tasdiqlanmadi (checks_unverified)`,
      );
    }
  }

  /** AI ack: 503 `AI_CHECKS_UNAVAILABLE` (retryable). */
  private aiChecksUnavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      statusCode: 503,
      code: AI_CHECKS_UNAVAILABLE,
      message: AI_CHECKS_UNAVAILABLE_MESSAGE,
      retryable: true,
      retry_after_seconds: AI_CHECKS_RETRY_AFTER_SECONDS,
    });
  }

  /**
   * AI ack: har eligible buyurtmaning `requiredAcks` i (`attachAiAudit`)
   * `ack_checks` da bo'lishi shart. Bo'lmasa — 409
   * `CHECKS_NOT_ACKNOWLEDGED`: `missing` — barcha tasdiqlanmagan kodlar
   * (takrorsiz), `orders` — `[{ index, missing }]` (`index` — so'rovdagi
   * `orders[]` o'rni). Log-only rejimda — faqat WARN `would_409`.
   */
  private assertAiChecksAcknowledged(eligible: EligibleAiOrder[]): void {
    const unacked = eligible
      .map((item) => ({
        index: item.index,
        missing: missingAckChecks(
          item.requiredAcks ?? [],
          item.order.ack_checks,
        ),
      }))
      .filter((entry) => entry.missing.length > 0);
    if (unacked.length === 0) return;
    this.aiAckGate(
      'checks_not_acknowledged',
      unacked.length,
      new ConflictException({
        statusCode: 409,
        code: AI_CHECKS_NOT_ACKNOWLEDGED,
        message: AI_CHECKS_NOT_ACKNOWLEDGED_MESSAGE,
        missing: [...new Set(unacked.flatMap((entry) => entry.missing))],
        orders: unacked,
      }),
    );
  }

  /**
   * vncdmXOy: AI TAKLIFI snapshot'i ai-service'ga (`ai_order_draft.
   * resolved_preview`) — fire-and-forget, javobga ta'sir qilmaydi. Telefon
   * faqat maskalangan + sha256 (`buildPreviewSnapshots`).
   */
  private attachAiDraftPreview(
    draftId: string,
    marketId: string,
    previews: unknown[],
    timings?: AiParseTimings,
  ): void {
    // (AI ack B1) TEZ navbat — snapshot ai-confirm'dan oldin yetib kelsin.
    const aiDraftClient = this.aiDraftClient();
    if (!aiDraftClient || previews.length === 0) return;
    try {
      void firstValueFrom(
        aiDraftClient
          .send(
            { cmd: 'ai.draft.attach_preview' },
            {
              draft_id: draftId,
              market_id: marketId,
              previews: buildPreviewSnapshots(previews),
              ...(timings ? { timings } : {}),
            },
          )
          .pipe(timeout(RMQ_FIRE_AND_FORGET_TIMEOUT)),
      ).catch((error: unknown) => {
        this.logger.warn(
          `ai.draft.attach_preview yuborilmadi (draft ${draftId}): ${this.errorName(error)}`,
        );
      });
    } catch (error: unknown) {
      this.logger.warn(
        `ai.draft.attach_preview yuborilmadi (draft ${draftId}): ${this.errorName(error)}`,
      );
    }
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    // (OfRSoRUX, ega qarori 2026-10-19 MO-S3) market operatori qo'lda ham
    // yaratadi. Mantiq `createOrderInternal` da (AI yo'li bilan AYNI): market —
    // identity `user.market_id` (tanadagi market_id E'TIBORSIZ), `operator_id`
    // — operatorning o'zi, `operator` bo'sh bo'lsa — uning ismi.
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create order',
    description:
      "gpCIsGjH: `Idempotency-Key` sarlavhasi bilan takroriy so'rov (ikki marta bosish, retry) ikkinchi buyurtma yaratmaydi — " +
      "keshlangan javob `idempotent_replay: true` bilan qaytadi; birinchisi hali bajarilayotgan bo'lsa 409. " +
      'Kalitsiz — har so`rov alohida buyurtma (avvalgidek). ' +
      'OfRSoRUX: MARKET_OPERATOR ham yaratadi — market server tomonda (operator biriktirilgan market; ' +
      "tanadagi `market_id` e'tiborsiz, marketga biriktirilmagan operator — 400), `operator` bo'sh bo'lsa " +
      'operator ismi yoziladi, javob market proyeksiyasida (kuryer tarifi/ulushi va filial ulushisiz). ' +
      '«Operator» tanlovi: ixtiyoriy `operator_id` (GET /market-operators/selectable) — buyurtma marketining faol ' +
      "operatori bo'lmasa 400 «Tanlangan operator bu marketga tegishli emas yoki faol emas» (admin ham); to'g'ri " +
      "bo'lsa `operator_id` va `operator` = operator ismi. Market operatori faqat o'zini tanlaydi (boshqasi — 400).",
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "Forma sessiyasi davomida barqaror kalit (≤255 belgi). Foydalanuvchi bo'yicha ajratiladi.",
  })
  @ApiBody({ type: CreateOrderRequestDto })
  async create(
    @Body() dto: CreateOrderRequestDto,
    @Req() req: { user: JwtUser },
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // gpCIsGjH: request_id DOIM — kalit bo'lsa `idem:<user>:<sha256>`,
    // bo'lmasa har so'rovga yangi UUID (RMQ qayta yetkazishiga himoya).
    const requestId = resolveOrderCreateRequestId(
      req?.user?.sub,
      idempotencyKey,
    );
    // kH2zZsz3 (tekshiruv #4): yaratilgan buyurtma qatori (order-service
    // `findById`) — market/market operatori kuryer tarifi/ulushi va filial
    // ulushi kalitlarini ko'rmaydi (GET /orders/:id bilan AYNI proyeksiya).
    const response: unknown = await this.createOrderInternal(dto, req, {
      requestId,
    }).catch((error: unknown) => {
      throw mapOrderCreateInProgress(error);
    });
    return projectOrderPayloadForRoles(req?.user?.roles, response);
  }

  private hasCustomerIdValue(value: unknown): boolean {
    return (
      (typeof value === 'string' || typeof value === 'number') &&
      String(value).trim() !== ''
    );
  }

  /**
   * hiqRNhkI TC3 + WCuZzUCv — admin bo'lmagan rol yuborgan `customer_id`.
   *
   * Qoida `GET /customers/suggest` bilan AYNAN bir xil (ega qarori
   * 2026-10-19 S3 — mijoz kartasi marketlar orasida umumiy):
   *  - mijozning SHU marketda (o'chirilmagan) buyurtmasi bor
   *    (`order.customer.market_summary`) → qabul, `inMarket: true`;
   *  - aks holda (boshqa market mijozi) — identity'da CUSTOMER rolida va
   *    o'chirilmagan karta bo'lsa VA so'rovdagi `customer.phone_number`
   *    kartadagi asosiy telefonga TO'LIQ mos kelsa → qabul,
   *    `inMarket: false`. Telefon talabi — RBAC-01: ketma-ket id yuborib
   *    boshqa marketlar mijozlarini sanab chiqib bo'lmaydi (suggest ham
   *    begona mijozni faqat to'liq telefon bilan ko'rsatadi).
   *
   * Qaytaradi: qabul qilingan id yoki `null`. Xulosa olinmasa (timeout/xato)
   * va `customer` obyekti bor bo'lsa — `null` (avvalgi telefon yo'li); obyekt
   * yo'q bo'lsa xato yuqoriga otiladi (fail-closed). `failClosed`
   * (ai-confirm) — obyekt bo'lsa ham 503: tanlangan mijoz tekshirilmay
   * qolib ketmasin va 403 «begona mijoz» deb noto'g'ri aytilmasin.
   */
  private async resolveScopedCustomerId(
    marketId: string | undefined,
    rawCustomerId: unknown,
    customer: { phone_number?: unknown } | undefined,
    failClosed = false,
  ): Promise<{ id: string; inMarket: boolean } | null> {
    const customerId = this.asStr(rawCustomerId).trim();
    const market = String(marketId ?? '').trim();
    if (!/^\d+$/.test(customerId) || !/^\d+$/.test(market)) {
      return null;
    }
    let summary: unknown;
    try {
      summary = await this.sendOrderWithTimeout(
        { cmd: 'order.customer.market_summary' },
        { market_id: market, customer_ids: [customerId] },
      );
    } catch (error) {
      if (failClosed) {
        throw new ServiceUnavailableException(
          "Mijozni tekshirib bo'lmadi — birozdan so'ng qayta yuboring",
        );
      }
      if (customer) {
        return null;
      }
      throw error;
    }
    const items = (summary as { data?: { items?: unknown } } | null)?.data
      ?.items;
    const inScope =
      Array.isArray(items) &&
      items.some(
        (item) =>
          this.asStr((item as { customer_id?: unknown })?.customer_id) ===
          customerId,
      );
    if (inScope) {
      return { id: customerId, inMarket: true };
    }

    // WCuZzUCv: boshqa market mijozi — faqat to'liq telefon mos kelsa.
    const requestPhone = normalizeUzPhone(customer?.phone_number);
    if (!requestPhone) {
      return null;
    }
    const card: unknown = await this.sendIdentityWithTimeout(
      { cmd: 'identity.customer.find_by_id' },
      { id: customerId },
    ).catch((error: unknown) => {
      // Mijoz yo'q (identity 404) — oddiy rad (403). `failClosed`
      // (ai-confirm) da boshqa xato/timeout — 503: identity uzilishi
      // «begona mijoz» deb noto'g'ri aytilmasin.
      const status = Number(
        (error as { statusCode?: unknown } | null)?.statusCode,
      );
      if (failClosed && status !== 404) {
        throw new ServiceUnavailableException(
          "Mijozni tekshirib bo'lmadi — birozdan so'ng qayta yuboring",
        );
      }
      return null;
    });
    const cardPhone = normalizeUzPhone(
      (card as { data?: { phone_number?: unknown } } | null)?.data
        ?.phone_number,
    );
    if (!cardPhone || cardPhone !== requestPhone) {
      return null;
    }
    this.logger.log(
      `order.create out-of-market customer_id accepted: market=${market} customer_id=${customerId}`,
    );
    return { id: customerId, inMarket: false };
  }

  /**
   * `POST /orders` ning butun mantig'i — `create()` va `ai-confirm` ikkalasi
   * shu yerdan o'tadi (yangi yaratish mantig'i YOZILMAYDI, wgqxS0Cp #4).
   *
   * `opts` berilmasa filial va market odatdagidek aniqlanadi. gpCIsGjH:
   * `order.create` payloadida `request_id` DOIM bor — `opts.requestId`
   * (create(): `Idempotency-Key` dan, ai-confirm: AI kalitlari), bo'lmasa
   * (bot yo'li) har chaqiruvga yangi `randomUUID()` — RMQ xabari qayta
   * yetkazilsa ikkinchi buyurtma yaratilmaydi. Ilgari `request_id`
   * yuborilmasdi va order-service'dagi idempotentlik o'lik kod edi.
   *
   * VRyloH62: `operator` bo'sh bo'lsa registrator/market operatori o'z ismi
   * bilan to'ldiriladi; operator raqamlari (`operator_phone` 1-raqam,
   * `secondary_operator_phone` 2-raqam) market sozlamasi bo'yicha SHU YERDA
   * hal qilinadi (`resolveOrderOperatorPhones`) — mijoz DTO'sidagi qiymat
   * to'g'ridan-to'g'ri yozilmaydi.
   *
   * `opts` faqat ai-confirm uchun:
   *  - `marketId` — partiya uchun BIR MARTA aniqlangan market; rolga qarab
   *    qayta qidirilmaydi;
   *  - `marketProfile` — o'sha market profili (operator raqami sozlamasi);
   *  - `operatorName` — partiya uchun BIR MARTA olingan so'rovchi ismi;
   *  - `branchAssignment` — partiya uchun BIR MARTA aniqlangan filial
   *    (`null` ham qiymat: "filial yo'q"); `undefined` bo'lsa odatiy yo'l;
   *  - `requestId` — `'ai-dedupe:<sha256>'`: order-service uni 10 daqiqalik
   *    idempotentlik kaliti sifatida ishlatadi (takror yuborish — dublikat emas).
   *
   * `opts.createdVia` (Celz3rKJ) — faqat bot yo'li (`botOrderCreate`):
   * `order.create` payloadining YUQORI darajasida `created_via` bo'lib ketadi
   * (mijoz DTO'sida emas — `POST /orders` uni bera olmaydi). Qolgan xulq
   * `opts` siz yo'l bilan bir xil.
   */
  private async createOrderInternal(
    dto: CreateOrderRequestDto,
    req: { user: JwtUser },
    opts?: {
      requestId?: string;
      /** Cp2v3ZJ7: barqaror kalit bilan mazmun imzosi (2-qatlam). */
      aiSignature?: string;
      /** vncdmXOy: activity_log CREATED metadata'siga AI belgisi. */
      aiAudit?: Record<string, unknown> | null;
      marketId?: string;
      /** VRyloH62: ai-confirm — partiya boshida olingan market profili. */
      marketProfile?: OrderMarketPhonePolicy | null;
      /** VRyloH62: ai-confirm — partiya boshida olingan so'rovchi ismi. */
      operatorName?: string | null;
      branchAssignment?: BranchAssignment | null;
      /** Celz3rKJ: yaratish kanali (hozir faqat bot). */
      createdVia?: 'bot';
      /**
       * Ega 2026-12-09: ai-confirm (bot, market tomoni) — buyurtma market
       * guruhida tasdiqlanguncha `created` (order-service oq ro'yxati).
       */
      awaitMarketConfirm?: boolean;
      /**
       * ai-confirm: tasdiqlanmagan `customer_id` `customer` obyekti bo'lsa
       * ham 403 (POST /orders da obyekt bo'lsa jimgina telefon yo'li —
       * AI'da obyekt DOIM bor, operator tanlagan mijoz yo'qolmasin);
       * doira tekshiruvi ishlamasa — 503 (fail-closed).
       */
      strictCustomerId?: boolean;
      /**
       * ai-confirm: `dto.operator_id` partiya boshida AYNI
       * `resolveChosenOrderOperator` bilan (shu market, shu so'rovchi)
       * tekshirilgan — identity qayta so'ralmaydi.
       */
      chosenOperator?: ChosenOrderOperator;
    },
  ): Promise<unknown> {
    // IR2OHIiN: mahsulotsiz / tumansiz buyurtma — hech narsa (mijoz ham)
    // yaratilmasidan OLDIN 400. Bot va AI yo'llari DTO'ni ichkarida yig'adi.
    assertOrderCreateContent(dto);
    const {
      customer,
      update_customer_card: updateCustomerCardFlag,
      ...orderDto
    } = dto;
    const roles = this.normalizeRoles(req.user.roles);
    // txmkXVBa (ega qarori S5): «Mijoz kartasi ham yangilansinmi?» — faqat
    // qo'lda yaratish formasi (POST /orders) va ai-confirm. Bot yo'li (va
    // alohida handlerlardagi hamkor / tashqi import) avvalgidek: identity
    // telefon bo'yicha topilgan kartani yangilaydi (j70YS4zJ).
    const manualForm = opts?.createdVia !== 'bot';
    const updateCustomerCard = manualForm && updateCustomerCardFlag === true;
    const isSystemPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);
    // fix3 RBAC-01: tayyor `customer_id` ni SUPERADMIN/ADMIN dan boshqasi
    // ixtiyoriy qabul qila olmaydi — market ketma-ket id yuborib boshqa
    // marketlar mijozlarining ism/telefon/manzilini o'z buyurtmasi orqali
    // o'qiy olardi. hiqRNhkI TC3 + WCuZzUCv: boshqa rollar ham
    // `GET /customers/suggest` tanlagan mijozni `customer_id` bilan yuboradi:
    // shu marketda buyurtmasi bor mijoz, yoki boshqa market mijozi — faqat
    // `customer.phone_number` kartaga to'liq mos kelsa. Pastda, market
    // aniqlangandan keyin (`resolveScopedCustomerId`).
    let customerId = isSystemPrivileged ? dto.customer_id : undefined;
    // fix3 C6: hayot sikli/saqlash maydonlari faqat SUPERADMIN/ADMIN dan.
    const safeOrderDto = isSystemPrivileged
      ? orderDto
      : this.omitFields(orderDto, [
          ...CREATE_LIFECYCLE_FIELDS,
          ...CREATE_PLACEMENT_FIELDS,
        ]);
    const shouldResolveBranchAssignment =
      roles.includes(RoleEnum.BRANCH) ||
      roles.includes(RoleEnum.MANAGER) ||
      roles.includes(RoleEnum.REGISTRATOR);
    const branchAssignment =
      opts?.branchAssignment !== undefined
        ? opts.branchAssignment
        : shouldResolveBranchAssignment
          ? await this.resolveBranchAssignment(req.user)
          : null;
    const isBranchStaff = this.isBranchStaffAssignment(branchAssignment);
    const assignedBranchId = branchAssignment?.branch_id
      ? String(branchAssignment.branch_id)
      : null;

    if (isBranchStaff && !assignedBranchId) {
      throw new BadRequestException(
        'Filial xodimi hech qaysi filialga biriktirilmagan',
      );
    }

    if (
      isBranchStaff &&
      orderDto.branch_id &&
      String(orderDto.branch_id) !== assignedBranchId
    ) {
      throw new BadRequestException(
        'Filial xodimi boshqa filial uchun order yarata olmaydi',
      );
    }

    if (
      isBranchStaff &&
      typeof orderDto.source !== 'undefined' &&
      String(orderDto.source).toLowerCase() !== 'branch'
    ) {
      throw new BadRequestException(
        "Filial xodimi uchun source faqat 'branch' bo'lishi mumkin",
      );
    }

    // VRyloH62: so'rovchi ismi (registrator/market operatori `operator`
    // maydonini bo'sh qoldirsa). `undefined` — hali olinmagan.
    let requesterName: string | null | undefined = opts?.operatorName;
    let resolvedMarketId = orderDto.market_id;
    if (opts?.marketId) {
      // ai-confirm: market partiya boshida `resolveAiMarket` bilan aniqlangan.
      resolvedMarketId = opts.marketId;
    } else if (roles.includes(RoleEnum.MARKET)) {
      resolvedMarketId = req.user.sub;
    } else if (roles.includes(RoleEnum.MARKET_OPERATOR)) {
      // An operator (incl. the telegram bot) works for its ACTIVE memberships
      // (identity `find_by_id.operator_markets`) — resolve server-side. The
      // bot DTO carries no market_id, so without this the order.create insert
      // hit a NOT-NULL violation and orphaned the just-created customer.
      // Resolving BEFORE the customer is created also avoids the orphan on
      // failure. (Audit I6.) One active market — that one (body market_id
      // ignored, as before); 2+ — body market_id required and must be one of
      // them.
      const operatorProfile = await this.sendIdentityWithTimeout(
        { cmd: 'identity.user.find_by_id' },
        { id: req.user.sub },
      ).catch(() => null);
      const operatorData =
        (operatorProfile as { data?: { name?: string | null } } | null)?.data ??
        null;
      const pick = pickOperatorMarket(
        operatorMarketScopeFromProfile(operatorProfile),
        orderDto.market_id,
        { ignoreRequestedWhenSingle: true },
      );
      if (!pick.ok) {
        if (pick.reason === 'foreign') {
          throw new ForbiddenException(OPERATOR_MARKET_FOREIGN_MESSAGE);
        }
        throw new BadRequestException(
          pick.reason === 'unassigned'
            ? "Operator hech qaysi marketga biriktirilmagan — buyurtma yaratib bo'lmaydi"
            : OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
        );
      }
      resolvedMarketId = pick.marketId;
      requesterName = this.asStr(operatorData?.name).trim() || null;
    } else if (
      (roles.includes(RoleEnum.ADMIN) ||
        roles.includes(RoleEnum.SUPERADMIN) ||
        roles.includes(RoleEnum.REGISTRATOR)) &&
      !resolvedMarketId
    ) {
      throw new BadRequestException('market_id majburiy');
    }
    // Market aniqlangach, mijoz yaratilishidan OLDINgi tekshiruvlar (market,
    // mahsulotlar, tanlangan operator, operator ismi) bir-biriga bog'liq
    // emas — faqat `resolvedMarketId` ga. Ular BIRDANIGA ishga tushiriladi
    // (ilgari ketma-ket: har biri alohida RPC kutishi), natija esa pastda
    // AVVALGI TARTIBDA kutiladi: birinchi (tartib bo'yicha) xato otiladi —
    // keyingi tekshiruv tezroq yiqilgan bo'lsa ham. Shuning uchun oddiy
    // `Promise.all` emas (u vaqt bo'yicha birinchi xatoni beradi).
    // Tekshiruvlar faqat o'qiydi — xato yo'lidagi ortiqcha so'rov zararsiz.
    //
    // UER0MpMX: mijoz yaratilishidan OLDIN — rad etilsa yetim mijoz qolmaydi.
    // ai-confirm (opts.marketId) marketni partiya boshida, mahsulot egaligini
    // esa o'z lookup'ida allaqachon tekshirgan — takrorlanmaydi.
    const marketCheck: Promise<OrderMarketPhonePolicy | null> = opts?.marketId
      ? Promise.resolve(opts?.marketProfile ?? null)
      : this.assertOrderMarket(resolvedMarketId, roles);
    const productsCheck: Promise<void> = opts?.marketId
      ? Promise.resolve()
      : this.assertOrderProductsOwned(resolvedMarketId, dto.items ?? []);
    // Formadagi «Operator» tanlovi (`operator_id`) — yakuniy market
    // aniqlangach, mijoz yaratilishidan OLDIN: shu marketning faol operatori
    // bo'lmasa 400 (SUPERADMIN/ADMIN ham). ai-confirm `orders[].operator_id`
    // ni shu yerga uzatadi (400 → shu buyurtma `create_failed`); bot yo'li
    // (`botOrderCreate`) va Telegram AI (hozircha) uni yubormaydi.
    const chosenOperatorCheck: Promise<ChosenOrderOperator | null> =
      opts?.chosenOperator
        ? Promise.resolve(opts.chosenOperator)
        : resolveChosenOrderOperator({
            operatorId: dto.operator_id,
            roles,
            requesterId: req.user.sub,
            marketId: resolvedMarketId,
            loadSelectable: (payload) =>
              this.sendIdentityWithTimeout(
                { cmd: MARKET_OPERATOR_SELECTABLE_CMD },
                payload,
              ),
          });
    // Ism faqat operator TANLANMAGANDA ishlatiladi (pastda). Hisoblash xato
    // bermaydi (fail-open) va deyarli doim RPC'siz — `requesterName` market
    // operatorida yuqorida, ai-confirm'da partiya boshida olingan.
    const operatorNameCheck: Promise<string | null> =
      this.resolveCreateOperatorName(
        safeOrderDto.operator,
        roles,
        req.user,
        requesterName,
      );
    // Oldingi tekshiruv yiqilsa keyingilari kutilmaydi — ularning xatosi
    // «unhandled rejection» bo'lib jarayonni yiqitmasin. `await` baribir
    // asl promise xatosini oladi.
    for (const check of [
      marketCheck,
      productsCheck,
      chosenOperatorCheck,
      operatorNameCheck,
    ]) {
      check.catch(() => undefined);
    }

    const marketProfile = await marketCheck;
    await productsCheck;
    // VRyloH62: operator raqamlari va ismi — mijoz yaratilishidan OLDIN
    // (raqam majburiy bo'lsa 400 yetim mijoz qoldirmaydi). Bot formasida
    // raqam maydoni yo'q — u yerda 400 berilmaydi (BeePost bot yo'li kabi).
    // ai-confirm (veb AI VA Telegram AI — ikkalasi ham shu yo'l) qat'iy:
    // raqam `orders[].operator_phone` dan.
    const operatorPhones = resolveOrderOperatorPhones({
      market: marketProfile,
      operatorPhone: dto.operator_phone,
      secondaryOperatorPhone: dto.secondary_operator_phone,
      strict: opts?.createdVia !== 'bot',
    });
    const chosenOperator = await chosenOperatorCheck;
    // Operator tanlangan bo'lsa ism — uniki (yozilgan matn ham, so'rovchi
    // ismi ham ishlatilmaydi).
    const filledOperatorName = chosenOperator ? null : await operatorNameCheck;
    // 2026-11-04: yozilgan `operator` — odam ismi («Operator ismi»): har so'z
    // bosh harfi katta (veb forma va AI paneli bilan bir xil). Shu yerdan
    // `POST /orders`, `POST /orders/ai-confirm` (veb AI va Telegram bot) va
    // `POST /orders/telegram/bot/create` o'tadi. Bo'sh matn va tashqi
    // integratsiya belgisi (`external_*`) tegilmaydi.
    const typedOperator =
      typeof safeOrderDto.operator === 'string' &&
      safeOrderDto.operator.trim() &&
      !safeOrderDto.operator.startsWith('external_')
        ? normalizePersonName(safeOrderDto.operator)
        : null;

    // txmkXVBa: mavjud kartaning shu marketda buyurtmasi bormi (customer_id
    // yo'lida doira tekshiruvidan ma'lum; telefon yo'lida — kerak bo'lsa
    // pastda so'raladi) va karta shu so'rovda YANGI yaratildimi.
    let customerInMarket: boolean | null = null;
    let customerCreatedNow = false;
    if (!isSystemPrivileged && this.hasCustomerIdValue(dto.customer_id)) {
      const strictCustomerId = opts?.strictCustomerId === true;
      const scoped = await this.resolveScopedCustomerId(
        resolvedMarketId,
        dto.customer_id,
        customer,
        strictCustomerId,
      );
      if (scoped) {
        customerId = scoped.id;
        customerInMarket = scoped.inMarket;
      } else if (!customer || strictCustomerId) {
        // Tasdiqlanmagan id + mijoz obyekti yo'q — rad (RBAC-01 himoyasi).
        // Obyekt bo'lsa — avvalgidek telefon bo'yicha aniqlanadi
        // (ai-confirm'da — rad, `strictCustomerId`).
        throw new ForbiddenException(
          "customer_id qabul qilinmadi: boshqa market mijozi uchun customer.phone_number mijoz telefoniga to'liq mos kelishi kerak (GET /customers/suggest taklifi). Yangi mijoz uchun customer obyekti (ism, telefon, tuman) yuboring",
        );
      }
    }

    if (!customerId) {
      if (!customer) {
        throw new BadRequestException(
          'customer_id yoki customer obyekt yuborilishi shart',
        );
      }

      const customerResponse = await firstValueFrom(
        this.identityClient
          .send(
            { cmd: 'identity.customer.create' },
            // txmkXVBa: qo'lda forma / ai-confirm — mavjud karta jimgina
            // yozilmaydi (yangilash faqat `update_customer_card: true` bilan,
            // buyurtmadan keyin `identity.customer.update`).
            manualForm
              ? { dto: customer, update_existing: false }
              : { dto: customer },
          )
          .pipe(timeout(8000)),
      ).catch((error: unknown) => {
        if (error instanceof TimeoutError) {
          throw new GatewayTimeoutException(
            'Foydalanuvchilar xizmati vaqtida javob bermadi (timeout)',
          );
        }
        throw error;
      });

      const createdCustomer = customerResponse?.data ?? customerResponse;
      customerId = createdCustomer?.id;
      if (!customerId) {
        throw new BadRequestException('Customer yaratildi, lekin id qaytmadi');
      }
      customerCreatedNow =
        Number((customerResponse as { statusCode?: unknown })?.statusCode) ===
        201;
    }
    const finalCustomerId = customerId;

    // txmkXVBa #3: market / market operatori umumiy kartani faqat o'z
    // marketida buyurtmasi bor mijoz uchun yangilay oladi (admin, HQ va
    // filial xodimlari — cheklovsiz). Buyurtma yaratilishidan OLDIN —
    // yaratilgach mijoz shu marketniki bo'lib qolardi.
    const marketSide =
      !isSystemPrivileged &&
      (roles.includes(RoleEnum.MARKET) ||
        roles.includes(RoleEnum.MARKET_OPERATOR));
    if (updateCustomerCard && !customerCreatedNow && marketSide) {
      const inMarket =
        customerInMarket ??
        (await this.customerHasOrdersInMarket(
          resolvedMarketId,
          String(finalCustomerId),
        ));
      if (!inMarket) {
        throw new ForbiddenException(
          "Mijoz kartasini yangilab bo'lmaydi: bu mijozning sizning marketingizda buyurtmasi yo'q (karta boshqa marketlar bilan umumiy). «Faqat shu buyurtmada» ni tanlang",
        );
      }
    }

    const createResponse: unknown = await firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.create' },
          {
            dto: {
              // VRyloH62: mijoz yuborgan raqamlar to'g'ridan-to'g'ri
              // yozilmaydi — faqat yuqorida hal qilingan qiymatlar.
              ...this.omitFields(safeOrderDto, [
                'operator_phone',
                'secondary_operator_phone',
              ]),
              ...(chosenOperator
                ? { operator: chosenOperator.name || null }
                : filledOperatorName
                  ? { operator: filledOperatorName }
                  : typedOperator
                    ? { operator: typedOperator }
                    : {}),
              ...(operatorPhones.operator_phone
                ? { operator_phone: operatorPhones.operator_phone }
                : {}),
              ...(operatorPhones.secondary_operator_phone
                ? {
                    secondary_operator_phone:
                      operatorPhones.secondary_operator_phone,
                  }
                : {}),
              market_id: resolvedMarketId,
              customer_id: finalCustomerId,
              // txmkXVBa: qo'lda forma — formadagi manzil va qo'shimcha raqam
              // buyurtmaning O'Z ustunlariga (karta yangilansa ham, yo'q ham).
              ...(manualForm
                ? {
                    address: orderDto.address ?? customer?.address ?? null,
                    extra_number: customer?.extra_number ?? null,
                  }
                : {}),
              // IR2OHIiN: tuman buyurtmaga DOIM yoziladi — o'zida bo'lmasa
              // inline mijozniki (bot, filial); mavjud mijozniki va viloyat —
              // order-service'da.
              district_id: orderCreateDistrictId(dto),
              // Tekshirilgan tanlov; bo'lmasa — rol bo'yicha: market
              // operatori — o'zi, qolganlar (market, registrator, admin…) —
              // null. Ega 2026-11-11: registrator operator EMAS — tanlamasa
              // buyurtma operatorsiz qoladi (ilgari registratorning o'zi
              // `operator_id` bo'lib yozilardi).
              operator_id: chosenOperator
                ? chosenOperator.id
                : roles.includes(RoleEnum.MARKET_OPERATOR)
                  ? req.user.sub
                  : null,
              // Filial xodimi — o'z filiali; SUPERADMIN/ADMIN — so'raganicha;
              // qolganlar (market, operator) — null: order-service o'zi
              // aniqlaydi (HQ).
              branch_id: isBranchStaff
                ? assignedBranchId
                : isSystemPrivileged
                  ? (orderDto.branch_id ?? null)
                  : null,
              source: isBranchStaff
                ? 'branch'
                : isSystemPrivileged
                  ? orderDto.source
                  : undefined,
              // 6kHnNH9j: qo'lda va AI tasdiqlash — sukut `auto` (ombor yoki
              // HQ); bot yo'li — doim HQ (kontraktda yo'q).
              fulfillment:
                opts?.createdVia === 'bot'
                  ? 'hq'
                  : (orderDto.fulfillment ?? 'auto'),
            },
            requester: { id: req.user.sub, roles },
            // gpCIsGjH: DOIM — order-service `executeIdempotent` endi
            // chetlab o'tilmaydi (RMQ qayta yetkazishi dublikat yaratmaydi).
            request_id: opts?.requestId || randomUUID(),
            ...(opts?.aiSignature ? { ai_signature: opts.aiSignature } : {}),
            ...(opts?.aiAudit ? { ai_audit: opts.aiAudit } : {}),
            ...(opts?.createdVia ? { created_via: opts.createdVia } : {}),
            ...(opts?.awaitMarketConfirm ? { await_market_confirm: true } : {}),
            // Tanlangan operator — YUQORI darajada: order-service admin
            // bo'lmagan so'rovchida DTO'dagi `operator_id` ni olib tashlaydi,
            // bu kalitni esa faqat gateway (tekshiruvdan keyin) qo'yadi.
            ...(chosenOperator
              ? { verified_operator_id: chosenOperator.id }
              : {}),
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });

    if (!manualForm) {
      return createResponse;
    }
    const cardResult = updateCustomerCard
      ? await this.applyCustomerCardUpdate({
          createResponse,
          customerId: String(finalCustomerId),
          customer,
          marketId: resolvedMarketId,
          customerCreatedNow,
        })
      : { updated: false, changedFields: [] as string[] };
    // txmkXVBa #4: natija toast'i uchun.
    return createResponse && typeof createResponse === 'object'
      ? {
          ...(createResponse as Record<string, unknown>),
          customer_card_updated: cardResult.updated,
          customer_card_changed_fields: cardResult.changedFields,
        }
      : createResponse;
  }

  /**
   * txmkXVBa: mijozning SHU marketda (o'chirilmagan) buyurtmasi bormi
   * (`order.customer.market_summary`). Xato yuqoriga otiladi (fail-closed).
   */
  private async customerHasOrdersInMarket(
    marketId: string | undefined,
    customerId: string,
  ): Promise<boolean> {
    const market = String(marketId ?? '').trim();
    if (!/^\d+$/.test(market) || !/^\d+$/.test(customerId)) {
      return false;
    }
    const summary = await this.sendOrderWithTimeout(
      { cmd: 'order.customer.market_summary' },
      { market_id: market, customer_ids: [customerId] },
    );
    const items = (summary as { data?: { items?: unknown } } | null)?.data
      ?.items;
    return (
      Array.isArray(items) &&
      items.some(
        (item) =>
          this.asStr((item as { customer_id?: unknown })?.customer_id) ===
          customerId,
      )
    );
  }

  /**
   * txmkXVBa «Kartani ham yangilash»: buyurtma yaratilgandan KEYIN (activity
   * log'ga buyurtma id si yoziladi) formadagi maydonlar bilan
   * `identity.customer.update`. Yangi yaratilgan mijoz (karta formadan
   * olingan) va idempotent takror javob — chaqirilmaydi. Xato buyurtmani
   * bekor qilmaydi (u allaqachon yaratilgan) — `updated: false` va jurnal.
   */
  private async applyCustomerCardUpdate(input: {
    createResponse: unknown;
    customerId: string;
    customer: CreateOrderRequestDto['customer'];
    marketId: string | undefined;
    customerCreatedNow: boolean;
  }): Promise<{ updated: boolean; changedFields: string[] }> {
    const none = { updated: false, changedFields: [] as string[] };
    const body = (input.createResponse ?? {}) as {
      id?: unknown;
      data?: { id?: unknown } | null;
      idempotent_replay?: unknown;
    };
    const orderId = this.asStr(body.data?.id ?? body.id).trim();
    if (
      input.customerCreatedNow ||
      !input.customer ||
      !orderId ||
      body.idempotent_replay === true
    ) {
      return none;
    }
    try {
      const res = (await this.sendIdentityWithTimeout(
        { cmd: 'identity.customer.update' },
        {
          id: input.customerId,
          dto: {
            name: input.customer.name ?? null,
            district_id: input.customer.district_id ?? null,
            address: input.customer.address ?? null,
            extra_number: input.customer.extra_number ?? null,
          },
          order_id: orderId,
          market_id: input.marketId ?? null,
        },
      )) as { data?: { changed_fields?: unknown } } | null;
      const changed = Array.isArray(res?.data?.changed_fields)
        ? res.data.changed_fields.map((field) => this.asStr(field))
        : [];
      return { updated: changed.length > 0, changedFields: changed };
    } catch (error) {
      this.logger.warn(
        `identity.customer.update failed (order=${orderId}, customer=${input.customerId}): ${(error as Error)?.message ?? 'unknown'}`,
      );
      return none;
    }
  }

  @Post('telegram/bot/create')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET_OPERATOR)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create order by telegram bot' })
  @ApiBody({ type: CreateOrderByTelegramBotRequestDto })
  async botOrderCreate(
    @Body() dto: CreateOrderByTelegramBotRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    // fix3 LC-14: `status` YUBORILMAYDI — buyurtma sukutdagi NEW bo'ladi.
    // Ilgari CREATED edi va hech narsa uni NEW ga o'tkazmasdi: bot
    // buyurtmasi HQ "Yangi buyurtmalar" ekraniga hech qachon chiqmasdi.
    const mappedDto: CreateOrderRequestDto = {
      customer: {
        name: dto.name,
        phone_number: dto.phone_number,
        district_id: dto.district_id,
        extra_number: dto.extra_number,
        address: dto.address,
      },
      where_deliver: dto.where_deliver ?? Where_deliver.CENTER,
      total_price: dto.total_price,
      comment: dto.comment ?? null,
      operator: dto.operator ?? null,
      items: dto.order_item_info,
    };

    // Celz3rKJ: bot kanali belgisi (`created_via: 'bot'`) — "AI xarajat"
    // panelidagi buyurtma manbasida `bot` ulushi. Javob `POST /orders` bilan
    // AYNI rol proyeksiyasidan o'tadi.
    const response: unknown = await this.createOrderInternal(mappedDto, req, {
      createdVia: 'bot',
    });
    return projectOrderPayloadForRoles(req?.user?.roles, response);
  }

  /**
   * AI BUYURTMA — 1-QADAM: matn va/yoki rasmdan preview (NsxoDSmm).
   * HECH NARSA YARATMAYDI.
   *
   * Oqim: gateway → ai-service `ai.order.extract` (xom JSON) → order-service
   * `order.ai_resolve_preview` (tuman/mahsulot/tarif) → javob.
   *
   * Javob AI holatlarida DOIM HTTP 200 va bitta envelope:
   *  - `successRes({ ok: true, orders: AiPreviewOrder[], draft_id })`
   *  - `successRes({ ok: false, reason, message, scope?, reset_at? })`,
   *    reason ∈ disabled | refused | truncated | network | ai_error |
   *    no_market | cap_exceeded — har biriga frontend BOSHQA harakat
   *    ko'rsatadi (bVeyEuIR). ClaudeService'ning `invalid_json` i `ai_error`.
   * Faqat validatsiya xatolari 400: bo'sh kiritish, >4000 belgi, 21-rasm,
   * noto'g'ri tur/hajm (xom 4 MB; kichraytirilgandan keyin 1,5 MB, jami
   * 20 MB)/imzo, buzilgan rasm,
   * admin/menejerda market_id yo'q.
   *
   * ⚠️ MAXFIYLIK (HD5zOyBp): mijoz matni va rasmi Anthropic'ga faqat
   * ai-service orqali ketadi (telefonlar u yerda [TEL_n] bilan maskalanadi).
   * Bu yerda rasm RAM'da kichraytiriladi (WHMAIqyo: 1568 px, q80, EXIF yo'q)
   * va VAQTINCHALIK saqlovga (MinIO `ai-tmp/<draft_id>/`, TTL 1 soat —
   * ai-service o'qigach darhol o'chiradi) yoziladi; RMQ'ga faqat kalit
   * ketadi. Saqlov yo'q/ishlamasa — eski yo'l (base64 RMQ payload'ida).
   * Doimiy fayl (`file.upload`) va DB'ga YOZILMAYDI. Matn, rasm va
   * buyurtmalar (telefon/manzil) HECH QACHON log qilinmaydi — faqat sabab.
   *
   * ⚠️ TIMEOUT: `ai.order.extract` — `timeout(AI_RPC_TIMEOUT_MS)` (60s), preview
   * — min(25s, 85s − o'tgan vaqt). QAYTA URINISH YO'Q: kechikkan so'rov
   * ai-service'da baribir bajariladi, har qayta urinish Anthropic'ni yana
   * chaqirib pul yechardi. RMQ_RPC_TTL_MS ga TEGILMAYDI.
   */
  @Post('ai-parse')
  @HttpCode(200)
  // Global limit (GlobalThrottlerGuard) O'ZGARMAYDI; ustiga
  // foydalanuvchi (JWT sub) bo'yicha alohida 'ai-user' limiti. ⚠️
  // @Throttle({default}) ham, @SkipThrottle ham ATAYLAB YO'Q.
  @UseGuards(JwtAuthGuard, RolesGuard, UserThrottlerGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.MARKET,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'AI: matn/rasmdan buyurtma preview (hech narsa yaratmaydi)',
    description:
      "Javob `data.orders[]` — preview (`ready`, `issues`, tuman/viloyat, mahsulotlar, …). P1-7 (2026-11-14) qo'shimcha maydonlar: " +
      "`district_match: { method: 'exact'|'alias'|'partial'|'address'|'fuzzy'|'llm', ai_text, score } | null` (tuman qanday aniqlangani; `ai_text` — AI o'qigan tuman matni, har doim; `score` faqat fuzzy/address), " +
      '`region_inferred: boolean` (viloyat matnda aytilmagan, AI uni tumandan chiqargan), ' +
      "`checks: [{ code, … }]` — AI tekshiruvlari, `ready`/`issues` ga ta'sir qilmaydi. BLOKLOVCHI (yaratishdan oldin operator tasdig'i shart): `district_low_confidence`, `price_check { kind: 'mismatch'|'too_high', mentions: number[] }` — ai-confirm'da `orders[].ack_checks` da bo'lmasa 409 `CHECKS_NOT_ACKNOWLEDGED` (`AI_ACK_CHECKS_ENFORCE=on`). " +
      "YUMSHOQ (faqat ogohlantirish, tasdiq so'ralmaydi): `qty_check { item_index }`, `duplicate_items { item_indexes }`, `phone_is_market`, `same_phone_multi { other_index }`. " +
      "⚠️ Ro'yxat kengayadi — noma'lum `code` e'tiborsiz qoldirilsin.",
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          maxLength: AI_TEXT_MAX_CHARS,
          description: 'Buyurtma matni. Matn yoki kamida bitta rasm majburiy.',
        },
        market_id: {
          type: 'string',
          example: '12',
          description:
            'Faqat admin/superadmin/registrator/menejer uchun majburiy.',
        },
        images: {
          type: 'array',
          maxItems: AI_MAX_IMAGES,
          items: { type: 'string', format: 'binary' },
          description:
            'JPEG, PNG yoki WebP; yuklanadigan fayl 4 MB gacha (kattasi — 413), ' +
            "ko'pi bilan 20 ta (21-rasm — 400). Server rasmni 1568 px gacha " +
            "kichraytiradi va EXIF'ni olib tashlaydi; kichraytirilgan rasm " +
            'har biri 1,5 MB gacha, jami 20 MB gacha (aks holda 400).',
        },
      },
    },
  })
  @UseInterceptors(
    FilesInterceptor('images', AI_MULTER_MAX_FILES, {
      storage: createAiImageMemoryStorage(),
      limits: {
        files: AI_MULTER_MAX_FILES,
        fileSize: AI_MULTER_FILE_SIZE_LIMIT,
        fields: 4,
        fieldSize: 64 * 1024,
      },
    }),
  )
  async aiParse(
    @Body() dto: AiParseRequestDto,
    @UploadedFiles() files: UploadedAiImage[] | undefined,
    @Req() req: { user: JwtUser },
  ): Promise<AiSuccessEnvelope<AiParseResponseData>> {
    if (!this.isAiOrderEnabled() || !this.aiClient) {
      return successRes(toParseFailure({ reason: 'disabled' }));
    }

    const text = typeof dto?.text === 'string' ? dto.text.trim() : '';
    const images = Array.isArray(files) ? files : [];
    this.assertAiParseInput(text, images);

    const market = await this.resolveAiMarket(req.user, dto?.market_id);
    if ('noMarket' in market) {
      return successRes(toParseFailure({ reason: 'no_market' }));
    }

    // AI hamyon (ega 2026-12-06): rejim, balans va kunlik limit — Claude'dan
    // OLDIN (`AI_BILLING_ENABLED=true`, faqat market/market operatori).
    const wallet = await this.aiWalletGate(req.user, market.marketId);
    if (wallet.failure) {
      return successRes(wallet.failure);
    }
    const walletInfo = wallet.info ? { wallet: wallet.info } : {};

    const draftId = randomUUID();
    const traceId = requestContext.getTraceId() ?? null;
    const requester = {
      id: this.asStr(req.user.sub),
      roles: this.normalizeRoles(req.user.roles),
    };
    const startedAt = Date.now();
    const source: 'text' | 'image' = images.length > 0 ? 'image' : 'text';

    // WHMAIqyo #2: serverda kichraytirish (1568 px, q80, EXIF olib
    // tashlanadi) — RAM'da.
    let downscaled: { buffer: Buffer; mediaType: AiImageMediaType }[];
    try {
      downscaled = await downscaleAiImages(
        images.map((image) => ({
          buffer: image.buffer,
          mediaType: this.asStr(
            image.mimetype,
          ).toLowerCase() as AiImageMediaType,
        })),
      );
    } catch (error: unknown) {
      if (error instanceof AiImageDecodeError) {
        throw new BadRequestException(
          "Rasm fayli buzilgan yoki o'qib bo'lmadi",
        );
      }
      throw error;
    }
    // 1,5 MB / jami 20 MB — Claude'ga ketadigan (kichraytirilgan) baytlar.
    this.assertAiProcessedImages(downscaled);

    // WHMAIqyo #3: rasm RMQ'da base64 bo'lib yurmaydi — vaqtinchalik saqlovga
    // (MinIO, `ai-tmp/<draft_id>/`, TTL 1 soat) yoziladi, payload'da faqat
    // kalit. Saqlov yo'q yoki yozib bo'lmasa — eski base64 yo'li (parse
    // to'xtamaydi). MAXFIYLIK: ai-service o'qigach darhol o'chiradi.
    const imageRefs = await this.storeAiImages(draftId, downscaled);
    const extractRequest: AiOrderExtractRequest = {
      text,
      ...(imageRefs
        ? { images: [], image_refs: imageRefs }
        : { images: toBase64Images(downscaled) }),
      market_id: market.marketId,
      requester,
      trace_id: traceId,
      draft_id: draftId,
      deadline_at: startedAt + AI_RPC_TIMEOUT_MS - 2_000,
    };

    // WHMAIqyo #5: bosqichlar vaqti (histogram + ai_order_draft).
    const finish = (
      outcome: 'ok' | 'fail',
      extractMs: number | null,
      previewMs: number | null,
    ): number => {
      const totalMs = Date.now() - startedAt;
      if (extractMs !== null) {
        observeAiParseStage('extract', source, outcome, extractMs);
      }
      if (previewMs !== null) {
        observeAiParseStage('preview', source, outcome, previewMs);
      }
      observeAiParseStage('total', source, outcome, totalMs);
      return totalMs;
    };

    let extracted: AiOrderExtractResponse | null;
    const extractStartedAt = Date.now();
    try {
      extracted = await firstValueFrom(
        this.aiClient
          .send<AiOrderExtractResponse>(
            { cmd: 'ai.order.extract' },
            extractRequest,
          )
          .pipe(timeout(AI_RPC_TIMEOUT_MS)),
      );
    } catch (error: unknown) {
      finish('fail', Date.now() - extractStartedAt, null);
      return successRes(
        toParseFailure({
          reason: this.aiRpcFailureReason(error, 'ai.order.extract'),
        }),
      );
    }
    const extractMs = Date.now() - extractStartedAt;

    if (!extracted || typeof extracted !== 'object') {
      finish('fail', extractMs, null);
      return successRes(toParseFailure({ reason: 'ai_error' }));
    }
    if (extracted.ok !== true) {
      finish('fail', extractMs, null);
      return successRes(toParseFailure(extracted));
    }
    if (!Array.isArray(extracted.orders)) {
      finish('fail', extractMs, null);
      return successRes(toParseFailure({ reason: 'ai_error' }));
    }
    if (!extracted.orders.length) {
      finish('ok', extractMs, null);
      return successRes({
        ok: true,
        orders: [],
        draft_id: draftId,
        ...walletInfo,
      });
    }

    const previewTimeoutMs = Math.min(
      AI_RESOLVE_TIMEOUT_MS,
      AI_PARSE_TOTAL_BUDGET_MS - (Date.now() - startedAt),
    );
    if (previewTimeoutMs < AI_MIN_PREVIEW_BUDGET_MS) {
      finish('fail', extractMs, null);
      return successRes(toParseFailure({ reason: 'network' }));
    }

    let previews: unknown[] | null;
    const previewStartedAt = Date.now();
    try {
      const previewResponse: unknown = await firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.ai_resolve_preview' },
            {
              raw_orders: extracted.orders,
              market_id: market.marketId,
              requester,
              request_id: randomUUID(),
              trace_id: traceId,
              draft_id: draftId,
              deadline_at: Date.now() + previewTimeoutMs - 1_000,
            },
          )
          .pipe(timeout(previewTimeoutMs)),
      );
      previews = this.extractAiPreviews(previewResponse);
    } catch (error: unknown) {
      finish('fail', extractMs, Date.now() - previewStartedAt);
      return successRes(
        toParseFailure({
          reason: this.aiRpcFailureReason(error, 'order.ai_resolve_preview'),
        }),
      );
    }
    const previewMs = Date.now() - previewStartedAt;
    if (!previews) {
      finish('fail', extractMs, previewMs);
      return successRes(toParseFailure({ reason: 'ai_error' }));
    }

    // Almashtirish: eski buyurtma (BeePost kabi avto-tanlov) — umumiy 85s
    // byudjet ichida; xato bo'lsa preview baribir qaytadi (`unavailable`).
    await this.attachAiReplacements(
      previews,
      market.marketId,
      AI_PARSE_TOTAL_BUDGET_MS - (Date.now() - startedAt),
    );

    const totalMs = finish('ok', extractMs, previewMs);
    // vncdmXOy: AI taklifi audit izi uchun (fire-and-forget) + WHMAIqyo #5
    // bosqich vaqtlari.
    this.attachAiDraftPreview(draftId, market.marketId, previews, {
      extract_ms: extractMs,
      preview_ms: previewMs,
      total_ms: totalMs,
    });
    return successRes({
      ok: true,
      orders: previews,
      draft_id: draftId,
      ...walletInfo,
    });
  }

  /**
   * AI tabini ko'rsatish kerakmi (HD5zOyBp #9). `enabled` — AI_ORDER_ENABLED
   * o'chirgichi; `state` — AiStatusPoller keshidan (RMQ KUTILMAYDI):
   * enabled | disabled | cap_exceeded | unknown.
   *
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan — aks holda 'ai-availability'
   * buyurtma ID'si deb ushlanadi.
   */
  @Get('ai-availability')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.MARKET,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'AI buyurtma mavjudligi: {enabled, state}' })
  aiAvailability(): AiSuccessEnvelope<{
    enabled: boolean;
    state: AiHealthState;
  }> {
    return successRes({
      enabled: this.isAiOrderEnabled(),
      state: this.aiStatus?.getState() ?? 'unknown',
    });
  }

  /**
   * «KUN TARTIBI» (ega 2026-11-09 / 2026-11-11) — buyurtma yaratish va qabul
   * qilish chegaralari holati. Har qanday kirgan rol (yaratish sahifasi,
   * «Qabul va yaratish», kiruvchi posilkalar).
   *
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan — aks holda 'intake-settings'
   * buyurtma ID'si deb ushlanadi.
   */
  @Get('intake-settings')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Buyurtma yaratish / qabul qilish chegaralari va kun almashish soati (holat)',
    description:
      'Ikkala chegara ham HAR ISH KUNI takrorlanadi. Yaratish chegarasi (`cutoff_time`): `closes_at` dan kun ' +
      'almashguncha (`reopens_at`) hech qanday yangi buyurtma yaratilmaydi — POST /orders, /orders/external, ' +
      '/orders/telegram/bot/create, ai-confirm, tashqi import va hamkor API → 409 `ORDER_INTAKE_CLOSED` ' +
      '(`reopens_at`, `cutoff_time`). Qabul qilish chegarasi (`receive_cutoff_time`): `receive_closes_at` dan ' +
      'kun almashguncha POST /orders/receive va /orders/external/receive-by-scan → 409 `ORDER_RECEIVE_CLOSED` ' +
      '(`reopens_at`, `receive_cutoff_time`). `receive_cutoff_time` kaliti har doim bor (`null` — cheklovsiz). ' +
      'Ish kuni — `day_change_time` (Toshkent, sukut 00:00) dan keyingi shu soatgacha. xhiXv3w3: bu soat BUTUN ' +
      'tizimning ish kuni (dashboard, buyurtmalar sana filtri, moliya kunlik hisoboti, Excel, kunlik pochtalar); ' +
      'o`zgarsa keyingi kun almashishidan amal qiladi (`day_change_schedule`), o`tgan kunlar qayta hisoblanmaydi.',
  })
  @ApiOkResponse({ description: ORDER_INTAKE_STATE_DESCRIPTION })
  getIntakeSettings() {
    return this.sendOrderWithTimeout({ cmd: ORDER_INTAKE_RPC.STATE }, {});
  }

  /**
   * «Kun tartibi» chegaralari va kun almashish soatini o'zgartirish — FAQAT
   * SUPERADMIN (ega 2026-11-09). order-service ham rolni qayta tekshiradi.
   *
   * ⚠️ `@Patch(':id')` dan OLDIN e'lon qilingan.
   */
  @Patch('intake-settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Buyurtma yaratish / qabul qilish chegaralari va kun almashish soatini o'zgartirish (SUPERADMIN)",
    description:
      '`cutoff_time` va `receive_cutoff_time` — DOIMIY (har ish kuni, boshqa vaqtga o`zgartirilmaguncha), ' +
      '`null` — chegarani olib tashlash. `day_change_time` — doimiy kun almashish soati (`null` — 00:00). ' +
      'Bir nechta maydon birga yuborilishi mumkin, kamida bittasi kerak (aks holda 400); bittasi noto`g`ri ' +
      'bo`lsa hech biri yozilmaydi. Javob — GET bilan bir xil. Activity log: `order.intake_cutoff_changed`, ' +
      '`order.receive_cutoff_changed`, `order.day_change_time_changed` (faqat o`zgargan qiymat).',
  })
  @ApiBody({ type: UpdateOrderIntakeSettingsRequestDto })
  @ApiOkResponse({ description: ORDER_INTAKE_STATE_DESCRIPTION })
  updateIntakeSettings(
    @Body() dto: UpdateOrderIntakeSettingsRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendOrderWithTimeout(
      { cmd: ORDER_INTAKE_RPC.UPDATE },
      {
        // `undefined` — maydon yuborilmagan (o'zgarmaydi); `null` — tozalash.
        ...(dto?.cutoff_time !== undefined
          ? { cutoff_time: dto.cutoff_time }
          : {}),
        ...(dto?.receive_cutoff_time !== undefined
          ? { receive_cutoff_time: dto.receive_cutoff_time }
          : {}),
        ...(dto?.day_change_time !== undefined
          ? { day_change_time: dto.day_change_time }
          : {}),
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
    );
  }

  /**
   * vncdmXOy #5: AI buyurtma AUDIT IZI — qaysi matndan (maskalangan,
   * `[TEL_n]`), qaysi model/prompt bilan, AI nimani taklif qildi (telefon
   * faqat maskalangan), operator nimani o'zgartirdi (server hisoblagan
   * `edited_fields`), kim tasdiqladi va xarajat (`ai_usage_log` JOIN).
   *
   * ⚠️ Faqat SUPERADMIN/ADMIN — matnda mijoz PII'si bor. Buyurtma AI'dan
   * yaratilmagan bo'lsa 404. Anthropic CHAQIRILMAYDI.
   */
  @Get(':id/ai-trace')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiParam({ name: 'id', example: '1024' })
  @ApiOperation({
    summary:
      'AI buyurtma audit izi: maskalangan matn, model, AI taklifi, edited_fields, xarajat',
  })
  async aiTrace(
    @Param('id') id: string,
  ): Promise<AiSuccessEnvelope<AiDraftTrace>> {
    const orderId = this.asStr(id).trim();
    if (!/^\d{1,19}$/.test(orderId)) {
      throw new BadRequestException("Buyurtma ID raqam bo'lishi kerak");
    }
    if (!this.aiClient) {
      throw new ServiceUnavailableException('AI servis ulanmagan');
    }
    let trace: AiDraftTrace | null;
    try {
      trace = await firstValueFrom(
        this.aiClient
          .send<AiDraftTrace | null>(
            { cmd: 'ai.draft.trace_by_order' },
            { order_id: orderId },
          )
          .pipe(timeout(AI_DRAFT_TRACE_TIMEOUT_MS)),
      );
    } catch (error: unknown) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException('AI service javob bermadi');
      }
      throw error;
    }
    if (!trace || typeof trace !== 'object') {
      throw new NotFoundException(
        'Bu buyurtma uchun AI audit izi topilmadi (AI orqali yaratilmagan)',
      );
    }
    return successRes(trace);
  }

  /**
   * AI BUYURTMA — 2-QADAM: operator tasdiqlagan buyurtmalarni yaratish
   * (wgqxS0Cp). Bu endpoint AI xatosining bazaga kirishiga OXIRGI to'siq.
   *
   * ⚠️ AI_ORDER_ENABLED ga BOG'LANMAGAN — AI o'chiq bo'lsa ham qo'lda
   * tahrirlangan buyurtmalarni qabul qilish to'xtamasligi kerak.
   *
   * ⚠️ AI ack (`AI_ACK_CHECKS_ENFORCE=on`): ai-confirm ai-service ISHLAB
   * TURISHINI talab qiladi — saqlangan AI tekshiruvlari
   * (`ai.draft.confirm_context`, TEZ navbat `AI_FAST`, 3 s) o'qilmasa 503
   * `AI_CHECKS_UNAVAILABLE` (fail-closed, hech narsa yaratilmaydi). Darvozalar
   * (hammasi yaratishdan OLDIN, idempotent takror ham o'tadi): 400
   * `AI_DRAFT_REQUIRED` / `AI_DRAFT_NOT_FOUND` / `AI_DRAFT_ITEM_NOT_FOUND`
   * (`indexes`), 503 `AI_CHECKS_UNAVAILABLE` (ai-service yoki yosh draft
   * snapshot'i hali yo'q), 409 `CHECKS_NOT_ACKNOWLEDGED`. `off` (sukut) —
   * faqat WARN `ai_ack would_<status>`, yaratish avvalgidek.
   *
   * Tartib:
   *  1) Partiya darajasi (HECH NARSA yaratilishidan OLDIN, xato → 4xx):
   *     market (`resolveAiMarket`) va filial BIR MARTA aniqlanadi.
   *     Market nofaol / `add_order` o'chiq — butun so'rov 400, takror ham
   *     (ruxsat tekshiruvi; ataylab).
   *  1b) Takror (`loadAiReplays`): ayni barqaror kalit bilan avval yaratilgan
   *     band — quyidagi tuman/mahsulot, dublikat, operator, raqam va mijoz
   *     tekshiruvlarisiz `{ok:true, order_id, idempotent_replay:true}`; AI ack
   *     darvozalari va xarajat bog'lanishi esa unga ham ishlaydi. Bugungi
   *     qabul yopiq bo'lsa ham (yangi buyurtma yaratilmaydi) — ok.
   *  2) Server tomonda qayta tekshiruv: tumanlar va mahsulotlar partiyaga
   *     BITTADAN RPC bilan o'qiladi; region_id DB'dagi tumandan, mahsulot
   *     tanlangan marketniki bo'lishi shart. Istalgan RPC ishlamasa —
   *     takror bo'lmagan hamma buyurtma `validation_unavailable` (tekshiruvsiz
   *     yaratish YO'Q). 1b) bilan parallel.
   *  3) Dublikat: partiya ichida imzo bo'yicha (`duplicate_in_batch`; takror
   *     bandlar imzosi oldindan band — `orders[]` tartibidan qat'i nazar),
   *     so'rovlar orasida `request_id='ai-dedupe:<sha256>'` — order-service
   *     10 daqiqa ichidagi takrorni yaratmaydi (`duplicate_recent`).
   *  4) Yaratish: 3 ta yo'lak (bir telefon — bitta yo'lak, ketma-ket),
   *     75s muddat; har buyurtma o'z try/catch'i bilan — biri yiqilsa
   *     qolganlari yaratiladi.
   * Almashtirish: `replaced_order_id` `POST /orders` ga uzatiladi (narx
   * berilmasa 0), eski buyurtma tekshiruvi order-service'da; u dublikat
   * imzosiga ham kiradi.
   * Javob: `successRes({results})` — har kiruvchi buyurtmaga AYNAN bitta
   * natija, `index` bo'yicha tartiblangan.
   */
  @Post('ai-confirm')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.MARKET,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'AI: tasdiqlangan buyurtmalarni yaratish (har buyurtmaga alohida natija)',
  })
  @ApiBody({ type: AiConfirmRequestDto })
  @ApiOkResponse({
    description:
      '{ statusCode: 200, message, data: { results: [{ index, ok, order_id?, code?, reason_code?, reason?, idempotent_replay? }] } } — har buyurtmaga alohida natija. ' +
      '`reason_code` (ixtiyoriy, UPPER_CASE, faqat `ok:false`) — `code` dan aniqroq sabab: `OPERATOR_PHONE_REQUIRED`, `CHOSEN_OPERATOR_NOT_SELECTABLE`, ' +
      '`CHOSEN_OPERATOR_SELF_ONLY` (hammasida `code: "create_failed"`). Mijoz `reason` matnini tahlil qilmasin. ' +
      'Takror (ayni `draft_id` + `ai_item_index` bilan buyurtma avval yaratilgan) — `{ ok: true, order_id, idempotent_replay: true }` — tuman/mahsulot, operator, operator raqami va mijoz qayta tekshirilmaydi; ' +
      'tuman/mahsulot tekshiruvi ishlamasa ham (takror bo‘lmagan bandlar — `validation_unavailable`). Ayni mazmunli yangi band — `duplicate_in_batch`.',
  })
  @ApiConflictResponse({
    description:
      "CHECKS_NOT_ACKNOWLEDGED (`AI_ACK_CHECKS_ENFORCE=on`) — saqlangan AI preview'da BLOKLOVCHI tekshiruv (district_low_confidence, price_check) bor, " +
      'lekin `orders[].ack_checks` da yo‘q. Hech qaysi buyurtma yaratilmaydi (idempotent takror ham). Tana: ' +
      "`{ statusCode: 409, message, code: 'CHECKS_NOT_ACKNOWLEDGED', missing: string[], orders: [{ index, missing: string[] }] }` " +
      '(`index` — so‘rovdagi `orders[]` o‘rni).',
  })
  @ApiBadRequestResponse({
    description:
      "(`AI_ACK_CHECKS_ENFORCE=on`) AI_DRAFT_REQUIRED — buyurtmada `draft_id` yoki `ai_item_index` yo'q (ack talabini chetlab o'tib bo'lmaydi). Tana: `{ statusCode: 400, message, code: 'AI_DRAFT_REQUIRED', indexes: number[] }` (so'rovdagi `orders[]` o'rinlari). " +
      "AI_DRAFT_NOT_FOUND — `draft_id` shu market uchun ai-service'da topilmadi; AI_DRAFT_ITEM_NOT_FOUND — draft bor, lekin saqlangan preview'da bunday `ai_item_index` yo'q. Ikkalasida ham tana xuddi shunday `indexes: number[]`; AI'ni qayta yurgizing yoki qo'lda yarating. Boshqa 400 — DTO validatsiyasi.",
  })
  @ApiServiceUnavailableResponse({
    description:
      "(`AI_ACK_CHECKS_ENFORCE=on`) AI_CHECKS_UNAVAILABLE — saqlangan AI tekshiruvlarini o'qib bo'lmadi (ai-service timeout/xato) yoki yosh draft'ning (< 2 daqiqa) preview snapshot'i hali saqlanmagan. FAIL-CLOSED: hech narsa yaratilmaydi. Tana: `{ statusCode: 503, message, code: 'AI_CHECKS_UNAVAILABLE', retryable: true, retry_after_seconds: 5 }`, sarlavha `Retry-After: 5`.",
  })
  async aiConfirm(
    @Body() dto: AiConfirmRequestDto,
    @Req() req: { user: JwtUser },
  ): Promise<AiSuccessEnvelope<{ results: AiConfirmResult[] }>> {
    const startedAt = Date.now();
    const orders: AiConfirmOrderDto[] = Array.isArray(dto?.orders)
      ? dto.orders
      : [];

    // AI ack (FE sessiya / ega, 2026-11-15): har buyurtma ai-parse
    // draft'iga bog'langan bo'lishi SHART — `draft_id`/`ai_item_index`siz
    // tasdiq talabini chetlab o'tish yo'li bo'lmasin.
    const unlinked = orders
      .map((order, index) =>
        this.asStr(order?.draft_id).trim() &&
        typeof order?.ai_item_index === 'number'
          ? -1
          : index,
      )
      .filter((index) => index >= 0);
    if (unlinked.length > 0) {
      this.aiAckGate(
        'draft_required',
        unlinked.length,
        new BadRequestException({
          statusCode: 400,
          code: AI_DRAFT_REQUIRED,
          message:
            "AI buyurtmasi ai-parse natijasiga bog'lanmagan (draft_id va ai_item_index majburiy)",
          indexes: unlinked,
        }),
      );
    }

    // 1) Partiya darajasi — market va filial BIR MARTA.
    const market = await this.resolveAiMarket(req.user, dto?.market_id);
    if ('noMarket' in market) {
      throw new BadRequestException(
        'Operator hech qaysi marketga biriktirilmagan',
      );
    }
    const { marketId } = market;
    const roles = this.normalizeRoles(req.user.roles);
    // UER0MpMX: partiya uchun BIR MARTA — market mavjud, faol, add_order.
    // VRyloH62: shu javobdagi operator raqami sozlamasi ham partiyaga bir marta.
    // NFiXfmq6: ayni yozuvdan AI buyurtma narxi (qo'shimcha RPC yo'q).
    const marketProfile = await this.assertOrderMarket(marketId, roles);
    const aiPricePerOrder = this.aiPricePerOrderOf(marketProfile);
    const branchAssignment =
      roles.includes(RoleEnum.BRANCH) ||
      roles.includes(RoleEnum.MANAGER) ||
      roles.includes(RoleEnum.REGISTRATOR)
        ? await this.resolveBranchAssignment(req.user)
        : null;
    if (
      this.isBranchStaffAssignment(branchAssignment) &&
      !this.asStr(branchAssignment?.branch_id).trim()
    ) {
      throw new BadRequestException(
        'Filial xodimi hech qaysi filialga biriktirilmagan',
      );
    }

    const results = new Map<number, AiConfirmResult>();

    // Takror: ayni barqaror kalit (`ai:<market>:<draft>:<idx>`) bilan AVVAL
    // yaratilgan bandlar — market/filial ruxsati tekshirilgach, lekin
    // tuman/mahsulot, partiya dublikati, operator va raqam tekshiruvlaridan
    // OLDIN. Natijasi noma'lum 1-urinishdan keyin mahsulot/tuman o'chirilsa,
    // operator o'chirilsa yoki raqam majburiy bo'lib qolsa ham mavjud
    // buyurtma `idempotent_replay` bo'lib qaytadi. Takror bandlar navbatda
    // qoladi: AI ack darvozalari va xarajat bog'lanishi ular uchun ham.
    // 2) Server tomonda qayta tekshiruv (mijozga ishonilmaydi) — takror
    // bo'lmagan bandlar uchun; takror so'rovi bilan PARALLEL (ikkalasi
    // mustaqil, faqat o'qish). Tekshiruvni o'qib bo'lmasa takror bo'lmagan
    // bandlar `validation_unavailable` (tekshiruvsiz yaratish YO'Q), takror
    // bandlar — baribir `idempotent_replay`.
    const [replays, lookups] = await Promise.all([
      this.loadAiReplays(orders, marketId),
      this.loadAiConfirmLookups(orders),
    ]);
    const verdicts = lookups
      ? verifyAiOrders(orders, {
          marketId,
          districts: lookups.districts,
          products: lookups.products,
        })
      : [];

    // 3) Partiya ichidagi dublikat — bir xil imzoli ikkinchi buyurtma.
    // Takror bandlarning imzosi OLDINDAN band qilinadi: ayni mazmunli YANGI
    // band `orders[]` da takrordan oldin kelsa ham `duplicate_in_batch`
    // (aks holda ikkinchi, bir xil buyurtma yaratilardi — order-service
    // `ai-dedupe:<imzo>` qatlami faqat 10 daqiqa ushlaydi).
    const seenSignatures = new Set<string>();
    for (const replayIndex of replays.keys()) {
      seenSignatures.add(aiOrderSignature(marketId, orders[replayIndex]));
    }
    const eligible: EligibleAiOrder[] = [];
    orders.forEach((order, index) => {
      const verdict = verdicts[index];
      const replayOrderId = replays.get(index);
      if (replayOrderId) {
        // Tuman/mahsulot qayta tekshirilmaydi; imzo yuqorida band qilingan.
        const signature = aiOrderSignature(marketId, order);
        eligible.push({
          index,
          order,
          signature,
          // Faqat audit (edited_fields) uchun: tekshiruvdan o'tgan bo'lsa
          // DB'dagi qiymat, aks holda so'rovdagi.
          districtId: this.asStr(
            verdict?.ok ? verdict.district_id : order.district_id,
          ),
          regionId: this.asStr(
            verdict?.ok ? verdict.region_id : order.region_id,
          ),
          stableRequestId: aiStableRequestId(
            marketId,
            order.draft_id,
            order.ai_item_index,
          ),
          aiAudit: null,
          editedFields: null,
          replayOrderId,
        });
        return;
      }
      if (!verdict) {
        results.set(index, {
          index,
          ok: false,
          code: 'validation_unavailable',
          reason: AI_CONFIRM_REASON_TEXT.validation_unavailable,
        });
        return;
      }
      if (!verdict.ok) {
        results.set(index, {
          index,
          ok: false,
          code: verdict.code,
          reason: verdict.reason,
        });
        return;
      }
      const signature = aiOrderSignature(marketId, order);
      if (seenSignatures.has(signature)) {
        results.set(index, {
          index,
          ok: false,
          code: 'duplicate_in_batch',
          reason: AI_CONFIRM_REASON_TEXT.duplicate_in_batch,
        });
        return;
      }
      seenSignatures.add(signature);
      eligible.push({
        index,
        order,
        signature,
        districtId: this.asStr(verdict.district_id),
        regionId: this.asStr(verdict.region_id),
        stableRequestId: aiStableRequestId(
          marketId,
          order.draft_id,
          order.ai_item_index,
        ),
        aiAudit: null,
        editedFields: null,
      });
    });

    // «Operator» tanlovi (`operator_id`) — yaratishdan va auditdan OLDIN,
    // partiyaga (market, operator_id) bo'yicha BIR MARTA. Rad etilgan
    // buyurtma navbatdan chiqadi (hech narsa yaratilmaydi).
    eligible.splice(
      0,
      eligible.length,
      ...(await this.resolveAiChosenOperators(
        eligible,
        req,
        marketId,
        roles,
        results,
      )),
    );

    // vncdmXOy: audit metadata (model, prompt versiyasi, xarajat, server
    // hisoblagan edited_fields) va AI ack darvozalari (400/503 —
    // `AI_ACK_CHECKS_ENFORCE=on`; `off` da faqat WARN, yaratish davom etadi).
    await this.attachAiAudit(eligible, marketId);

    // AI ack (ega qarori 2026-11-14): bloklovchi tekshiruv (tuman noaniq,
    // summa matndagidan farq qiladi) operator tomonidan tasdiqlanmagan
    // bo'lsa — BUTUN so'rov 409, hech narsa yaratilmaydi (FE oynani
    // ko'rsatib `ack_checks` bilan qayta yuboradi).
    this.assertAiChecksAcknowledged(eligible);

    // 4) Yaratish — cheklangan parallellik, telefon bo'yicha yo'laklar.
    // VRyloH62: registrator/market operatori ismi — partiyaga BIR MARTA
    // (AI `operator` bermasa bandlarga yoziladi).
    const operatorName =
      roles.includes(RoleEnum.REGISTRATOR) ||
      roles.includes(RoleEnum.MARKET_OPERATOR)
        ? await this.loadRequesterName(req.user?.sub)
        : null;
    const ctx = {
      marketId,
      marketProfile,
      operatorName,
      includeMarketId: !roles.includes(RoleEnum.MARKET),
      branchAssignment,
      fulfillment: dto?.fulfillment,
      // Ega 2026-12-09: faqat market tomoni (bot) — guruhda tasdiqlanguncha
      // `created`; xodim / admin so'rovida e'tiborsiz.
      awaitMarketConfirm:
        dto?.await_group_confirm === true &&
        (roles.includes(RoleEnum.MARKET) ||
          roles.includes(RoleEnum.MARKET_OPERATOR)) &&
        !roles.includes(RoleEnum.SUPERADMIN) &&
        !roles.includes(RoleEnum.ADMIN),
    };
    // AI hamyon (ega 2026-12-06): market/market operatori — har buyurtma
    // yaratishdan OLDIN pul band qilinadi, natijaga qarab capture/refund.
    const billing =
      this.isAiBillingEnabled() && isAiBillableRoles(roles)
        ? { marketId, priceOverride: aiPricePerOrder }
        : null;
    const outcomes = await runInLanes(
      eligible,
      (item: EligibleAiOrder) => item.order.customer.phone_number,
      AI_CONFIRM_CONCURRENCY,
      startedAt + AI_CONFIRM_DEADLINE_MS,
      (item: EligibleAiOrder) =>
        this.createAiOrderBilled(item, req, ctx, billing),
    );
    outcomes.forEach((outcome, position) => {
      const { index } = eligible[position];
      if (outcome.status === 'done') {
        results.set(index, outcome.value);
      } else if (outcome.status === 'error') {
        results.set(index, {
          index,
          ok: false,
          ...toConfirmFailure(outcome.error),
        });
      } else {
        results.set(index, {
          index,
          ok: false,
          code: 'not_started',
          reason: AI_CONFIRM_REASON_TEXT.not_started,
        });
      }
    });

    this.linkAiUsageOrders(
      orders,
      results,
      marketId,
      eligible,
      req.user?.sub,
      aiPricePerOrder,
    );

    return successRes({
      results: orders.map(
        (_order, index): AiConfirmResult =>
          results.get(index) ?? {
            index,
            ok: false,
            code: 'create_failed',
            reason: AI_CONFIRM_REASON_TEXT.create_failed,
          },
      ),
    });
  }

  /**
   * Ega 2026-12-09 (BeePost kabi): Telegram botda yaratilgan va market bot
   * guruhiga yuborilgan buyurtma `created` holatida — Elchi xodimlari
   * ko'rmaydi. Market yoki uning operatori guruhdagi kartadan (bot shu
   * endpoint'ni bosgan odamning JWT'si bilan chaqiradi) yoki kabinetdan
   * tasdiqlaydi / bekor qiladi. Doira — market: o'zi; operator: faol
   * marketlari. Har buyurtmaga alohida natija (`not_found` — yo'q yoki
   * begona, `not_pending` — allaqachon tasdiqlangan / boshqa holatda).
   */
  @Post('market-confirm')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET, RoleEnum.MARKET_OPERATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Market: bot buyurtmasini tasdiqlash yoki bekor qilish',
  })
  @ApiBody({ type: MarketConfirmOrdersDto })
  @ApiOkResponse({
    description:
      "{ statusCode: 200, message, data: { results: [{ order_id, ok, code?: 'not_found' | 'not_pending', status? }] } }",
  })
  async marketConfirmOrders(
    @Body() dto: MarketConfirmOrdersDto,
    @Req() req: { user: JwtUser },
  ) {
    const roles = this.normalizeRoles(req.user?.roles);
    let marketIds: string[] = [];
    if (roles.includes(RoleEnum.MARKET) && req.user?.sub) {
      marketIds = [String(req.user.sub)];
    } else if (roles.includes(RoleEnum.MARKET_OPERATOR)) {
      marketIds = [...(await this.operatorMarketScope(req.user)).active];
    }
    if (!marketIds.length) {
      throw new ForbiddenException(
        'Operator hech qaysi marketga biriktirilmagan',
      );
    }
    return this.sendOrderWithTimeout(
      { cmd: 'order.market_confirm' },
      {
        order_ids: dto.order_ids,
        decision: dto.decision,
        market_ids: marketIds,
        requester: { id: req.user.sub, roles },
      },
      30_000,
    );
  }

  /**
   * Buyurtmalarni qabul qilish.
   *
   * MANAGER 2026-09-10 da qo'shildi: hamkordan (BeePost) kelgan posilkalar
   * HQ da qabul qilinadi va buni HQ menejeri bajaradi.
   *
   * ⚠️ Rol o'zi yetarli EMAS — menejer va registrator faqat O'Z filialidagi
   * buyurtmani qabul qila oladi. Chegara order-service ichida qo'yiladi
   * (`resolveReceiveBranchScope`), shu bois bu yerda `requester` uzatiladi.
   * Filialsiz foydalanuvchi hech nima qabul qila olmaydi (fail-closed).
   */
  @Post('receive')
  // R6R8BLGA: qabul skaneri — filial bitta IP, yuqoriroq per-IP limit.
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Receive new orders (branch-scoped for staff)' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiBody({ type: OrdersArrayDto })
  receiveNewOrders(
    @Body() dto: OrdersArrayDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
    @Query('search') search?: string,
  ) {
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.receive' },
          {
            order_ids: dto.order_ids,
            search,
            requester: {
              id: req.user?.sub,
              roles: req.user?.roles ?? [],
            },
            /**
             * Skan auditi 2026-11-28: order-service shu paytdan keyin yozmasdan
             * to'xtaydi (javobni gateway endi kutmaydi). Ilgari u ishni davom
             * ettirib keyin commit qilardi — operator 504 ko'rib, ikkinchi skan
             * «allaqachon» olardi.
             */
            deadline_at: Date.now() + RECEIVE_DEADLINE_MS,
          },
        )
        .pipe(timeout(RECEIVE_GATEWAY_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  /**
   * TASHQI POSILKANI SKANERLAB QABUL QILISH (audit K2).
   *
   * Operator yorliqdagi QR'ni skanerlaydi, server tokenni buyurtmaga
   * MOSLAYDI. Ilgari frontend tokenni o'zi moslab serverga `order_ids`
   * yuborardi — ya'ni server skanerlash bo'lgan-bo'lmaganini bilmasdi va
   * darvozani boshqa ekrandan yoki to'g'ridan-to'g'ri API'dan chetlab
   * o'tish mumkin edi.
   *
   * ⚠️ ROLLAR `/orders/receive` BILAN BIR XIL (MANAGER bor, MARKET yo'q) —
   * market posilka qabul qilmaydi.
   */
  @Post('external/receive-by-scan')
  // Skan auditi 2026-11-23: har skan shu route'ga — global 60/daq emas, skaner limiti.
  @Throttle(SCAN_THROTTLE)
  // Yangi resurs yaratilmaydi — 201 emas, 200. Tana ichidagi `statusCode` ham
  // 200, ya'ni HTTP va tana bir xil signal beradi; natija `data.ok` da
  // (n9o0KYd5).
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Receive external parcels by scanned label tokens',
    description:
      "Sm3LZ6EN: qop QR'i skanerlansa javobda `data.batch` `{external_batch_token, external_batch_ref, size, received_count, pending_count, scanned_count}` (qabuldan keyingi holat; `scanned_count` — shu so'rovda qabul qilinganlari, `received_count` ichida; `external_batch_ref` — hamkor tomonidagi qop id'si yoki `null`) va `data.batches` (shu shakl, har qop uchun). Bir so'rovda bir necha qop bo'lsa `batch: null`. Qop skanlanmagan yoki son olinmagan bo'lsa `batch: null`, `batches: []`. Filial doirasi — so'rovchi filiali. Keldi = `received_count + pending_count`. " +
      "Rizo qopi (2026-12-09): Partner API posilkasi skanergacha yashirin (ro'yxat, son, qidiruvda yo'q); `data.received_orders` — shu so'rovda HAQIQATAN qabul qilingan posilkalar `[{id, token, order_number, customer_name, district_name, total_price}]` (≤ 200; `token` — `qr_code_token`, `order_number` — «EL-…»). Qabulda yashirin posilka ochiladi va uning sanasi (`created_at`) skan vaqtiga o'tadi. " +
      '`data.unmatched[]` — `{token, reason, code}`: `code` = `not_found` (tizimda yo`q) | `not_external` | `wrong_status` | `not_receivable`.',
  })
  @ApiBody({ type: ReceiveByScanDto })
  receiveExternalByScan(
    @Body() dto: ReceiveByScanDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.receive_by_scan' },
          {
            tokens: dto.tokens,
            requester: { id: req.user?.sub, roles: req.user?.roles ?? [] },
          },
        )
        .pipe(timeout(15000)),
    )
      .then((response: { data?: { ok?: boolean; partial?: boolean } }) => {
        // HTTP 200 "hech narsa qabul qilinmadi"ni ajratmaydi — alert uchun
        // `receive_by_scan_total{outcome}` (n9o0KYd5).
        recordReceiveByScanOutcome(response?.data);
        return response;
      })
      .catch((error: unknown) => {
        if (error instanceof TimeoutError) {
          throw new GatewayTimeoutException(
            'Buyurtma xizmati vaqtida javob bermadi (timeout)',
          );
        }
        throw error;
      });
  }

  /**
   * SAYT SKANIDA DUBLIKAT TEKSHIRUVI (2026-12-17). «Tashqi saytlar» skan
   * ekrani har skanda chaqiradi: QR yoki sayt ID bazada bormi (holati, EL
   * raqami, kim qachon qabul qilgan) va shu marketda shu telefonli faol
   * buyurtmalar (oxirgi 7 kun). Faqat o'qiydi — `verdict` bo'yicha qaror
   * frontendda (qabul qilingan / band QR — qatorga qo'shilmaydi).
   */
  @Post('external/check-duplicates')
  @Throttle(SCAN_THROTTLE)
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Check scanned site parcels for duplicates',
    description:
      "Javob: `data.items[]` = `{key, verdict, match, phone_matches}`. `verdict`: `ok` (bazada yo'q), `pending` (shu saytdan yaratilgan, hali qabul qilinmagan), `received` (allaqachon qabul qilingan — `match.received_at`, `match.received_by`), `cancelled` (avval bekor qilingan / qaytgan), `qr_taken` (QR boshqa market yoki manba buyurtmasiga band). `phone_matches` faqat `ok` da: shu marketda shu telefonli yangi / qabul qilingan / yo'ldagi buyurtmalar (oxirgi 7 kun, ≤ 5), `same_products` — mahsulot nomi bir xil.",
  })
  @ApiBody({ type: ExternalDuplicateCheckDto })
  checkExternalDuplicates(@Body() dto: ExternalDuplicateCheckDto) {
    return firstValueFrom(
      this.orderClient
        .send({ cmd: 'order.external.check_duplicates' }, dto)
        .pipe(timeout(15000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  @Post('external/receive')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Receive orders from external integration payload' })
  @ApiBody({ type: ReceiveExternalOrdersDto })
  receiveExternalOrders(@Body() dto: ReceiveExternalOrdersDto) {
    return firstValueFrom(
      this.orderClient
        .send({ cmd: 'order.receive_external' }, dto)
        .pipe(timeout(15000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  /**
   * KIRUVCHI POSILKALARNING MANBALARI.
   *
   * "Kiruvchi posilkalar" ekrani ilgari BARCHA tashqi buyurtmani bitta
   * ro'yxatda ko'rsatardi. Ikkinchi manba qo'shilishi bilan operator qo'lida
   * bir manbaning qopi turib, ro'yxatda boshqasining posilkasini ham
   * ko'rardi. Endi avval manba tanlanadi.
   *
   * ⚠️ ROLLAR `/orders/receive` BILAN BIR XIL (MANAGER bor, MARKET yo'q).
   * `/orders/external` da MARKET ham bor, lekin market posilka QABUL
   * QILMAYDI — unga manba tanlagichini ko'rsatish hech qayerga olib
   * bormaydigan ekran bo'lardi.
   *
   * ⚠️ FILIAL DOIRASI `markets/new` BILAN AYNI. Buni tushirib qoldirib
   * bo'lmaydi: `order.receive` ichida `resolveReceiveBranchScope` begona
   * filial buyurtmasi bo'lsa BUTUN so'rovni rad etadi. Ya'ni doirasiz
   * sanalgan son menejerga "12 posilka bor" deb ko'rsatib, qabul qilishda
   * to'liq xato berardi — va sabab ekranda ko'rinmasdi.
   */
  @Get('external/sources')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Incoming parcel sources (grouped external NEW orders)',
  })
  async findExternalSources(@Req() req?: { user: JwtUser }) {
    const roles = req?.user?.roles ?? [];
    const normalizedRoles = this.normalizeRoles(roles);
    const isBranchScopedRequester =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    let resolvedBranchId: string | undefined;
    if (isBranchScopedRequester && req?.user) {
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      resolvedBranchId = String(assignment.branch_id);
    }

    const result = await firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.find_external_sources' },
          { branch_id: resolvedBranchId },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });

    // Order service nomni o'zi qo'shadi; qo'shmagan bo'lsa (eski versiya)
    // gateway to'ldiradi — ekran nomsiz qolmasin.
    // T7 (B3): menejerga `market` obyekti telefon/loginsiz; D5NxxpJW: tarifsiz.
    if (!Array.isArray(result)) {
      return projectOrderPayloadForRoles(roles, result);
    }
    return projectOrderPayloadForRoles(
      roles,
      await this.enrichMarketRows(result),
    );
  }

  /**
   * ⚠️ MANAGER 2026-09-13 da QO'SHILDI (audit K1).
   *
   * `external/sources` MANAGER'ga ruxsat berardi, bu ro'yxat esa BERMASDI:
   * menejer manba kartasini ko'rib, ustiga bosib 403 olardi — ekran esa
   * xatoni ko'rsatmaydigan shox tanlab "posilka yo'q" deb yozardi. Ya'ni
   * HQ menejeri uchun butun oqim ishlamasdi, sababi ham ko'rinmasdi.
   */
  @Get('external')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List external orders with filters',
    description:
      "Sm3LZ6EN: `meta.batches` — sahifada uchragan har qop (`external_batch_token` bor qatorlar) uchun `{external_batch_token, external_batch_ref, external_batch_size, received_count, pending_count}`. Sonlar BUTUN qop bo'yicha: sahifa, `status` va sana bilan kesilmaydi, o'chirilganlar kirmaydi. Doira ro'yxat bilan bir xil: market — o'zi, menejer/registrator — o'z filiali, `market_id` filtri ham qo'llanadi. `received_count` — qabul qilingan a'zolar (qabuldan oldin bekor qilingani kirmaydi), `pending_count` — hali `new`. Keldi = `received_count + pending_count`; `external_batch_size` — hamkor aytgan son, ikkisi farq qilsa qop chala.",
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: Order_status,
    isArray: true,
  })
  @ApiQuery({
    name: 'date',
    required: false,
    type: String,
    description: 'Single day filter (YYYY-MM-DD)',
  })
  @ApiQuery({ name: 'start_day', required: false, type: String })
  @ApiQuery({ name: 'end_day', required: false, type: String })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    example: 1,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [10, 25, 50, 100, 200],
    schema: { default: 10 },
  })
  @ApiQuery({ name: 'fetch_all', required: false, type: Boolean })
  async findAllExternal(
    @Query('market_id') market_id?: string,
    @Query('status') status?: string | string[],
    @Query('date') date?: string,
    @Query('start_day') start_day?: string,
    @Query('end_day') end_day?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('fetch_all') fetch_all?: string,
    @Req() req?: { user: JwtUser },
  ) {
    const roles = req?.user?.roles ?? [];
    const isMarket = roles.includes(RoleEnum.MARKET);
    const requesterId = req?.user?.sub;

    if (
      isMarket &&
      market_id &&
      requesterId &&
      String(market_id) !== String(requesterId)
    ) {
      throw new BadRequestException(
        "Market boshqa market ma'lumotini so'rashi mumkin emas",
      );
    }

    const resolvedMarketId = isMarket && requesterId ? requesterId : market_id;
    const resolvedStartDay = start_day ?? date;
    const resolvedEndDay = end_day ?? date;

    // PEc4BjVX: skan ekrani butun qopni bitta so'rovda oladi (limit=200);
    // umumiy ro'yxatlar 100 bilan chegaralangan qoladi.
    const pagination = this.parsePaginationQuery(
      page,
      limit,
      EXTERNAL_ALLOWED_LIMITS,
    );

    const statuses = this.parseStatusQuery(status, req?.user?.roles);

    /**
     * ⚠️ FILIAL DOIRASI (audit K8).
     *
     * Manba KARTALARI (`external/sources`) filial bo'yicha sanaladi, bu
     * ro'yxat esa cheklanmagan edi: menejer 12 posilka ko'rsatilgan kartani
     * ochib, ichida BEGONA filial posilkalarini ham ko'rardi. Ularni
     * skanerlab qabul qilmoqchi bo'lsa `receiveNewOrders` BUTUN so'rovni rad
     * etadi (`resolveReceiveBranchScope`) — ya'ni bitta begona posilka
     * butun sessiyani buzardi va sabab ekranda ko'rinmasdi.
     *
     * Doira `markets/new` va `external/sources` bilan AYNI qoidada.
     */
    const normalizedRoles = this.normalizeRoles(roles);
    const isBranchScoped =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    let resolvedBranchId: string | undefined;
    if (isBranchScoped && req?.user) {
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      resolvedBranchId = String(assignment.branch_id);
    }

    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.external.find_all' },
          {
            query: {
              market_id: resolvedMarketId,
              branch_id: resolvedBranchId,
              status: statuses,
              start_day: resolvedStartDay,
              end_day: resolvedEndDay,
              fetch_all:
                String(fetch_all ?? '').toLowerCase() === 'true' || undefined,
              page: pagination.page,
              limit: pagination.limit,
            },
          },
        )
        .pipe(timeout(8000)),
    )
      .catch((error: unknown) => {
        if (error instanceof TimeoutError) {
          throw new GatewayTimeoutException(
            'Buyurtma xizmati vaqtida javob bermadi (timeout)',
          );
        }
        throw error;
      })
      .then((response) =>
        // kH2zZsz3: market — kuryer tarifi/ulushi va filial ulushisiz.
        projectOrderPayloadForRoles(
          roles,
          this.withPaginationMeta(response, pagination),
        ),
      );
  }

  @Post('external')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create external order' })
  @ApiBody({ type: CreateExternalOrderRequestDto })
  async createExternal(
    @Body() dto: CreateExternalOrderRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    // IR2OHIiN: `POST /orders` bilan AYNI qoida — mijoz yaratilishidan OLDIN.
    assertOrderCreateContent(dto);
    const { customer, external_id, ...rawOrderDto } = dto;
    const roles = this.normalizeRoles(req.user.roles);
    const isSystemPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);
    // fix3 C6 / RBAC-01 — `createOrderInternal` bilan AYNI qoida: hayot sikli,
    // saqlash va joylashuv maydonlari hamda tayyor `customer_id` faqat
    // SUPERADMIN/ADMIN dan.
    const orderDto = isSystemPrivileged
      ? rawOrderDto
      : this.omitFields(rawOrderDto, [
          ...CREATE_LIFECYCLE_FIELDS,
          ...CREATE_PLACEMENT_FIELDS,
        ]);
    let customerId = isSystemPrivileged ? dto.customer_id : undefined;

    let resolvedMarketId = orderDto.market_id;
    if (roles.includes(RoleEnum.MARKET)) {
      resolvedMarketId = req.user.sub;
    } else if (
      (roles.includes(RoleEnum.ADMIN) ||
        roles.includes(RoleEnum.SUPERADMIN) ||
        roles.includes(RoleEnum.REGISTRATOR)) &&
      !resolvedMarketId
    ) {
      throw new BadRequestException('market_id majburiy');
    }
    // UER0MpMX: mijoz yaratilishidan OLDIN — rad etilsa yetim mijoz qolmaydi.
    await this.assertOrderMarket(resolvedMarketId, roles);
    await this.assertOrderProductsOwned(resolvedMarketId, dto.items ?? []);

    if (!customerId) {
      if (!customer) {
        throw new BadRequestException(
          isSystemPrivileged || !dto.customer_id
            ? 'customer_id yoki customer obyekt yuborilishi shart'
            : "Mijoz ma'lumoti (customer: ism, telefon, tuman) yuborilishi shart — customer_id faqat admin uchun",
        );
      }

      const customerPayload = {
        ...customer,
        market_id: customer.market_id ?? resolvedMarketId,
      };

      const customerResponse = await firstValueFrom(
        this.identityClient
          .send({ cmd: 'identity.customer.create' }, { dto: customerPayload })
          .pipe(timeout(8000)),
      ).catch((error: unknown) => {
        if (error instanceof TimeoutError) {
          throw new GatewayTimeoutException(
            'Foydalanuvchilar xizmati vaqtida javob bermadi (timeout)',
          );
        }
        throw error;
      });

      const createdCustomer = customerResponse?.data ?? customerResponse;
      customerId = createdCustomer?.id;
      if (!customerId) {
        throw new BadRequestException('Customer yaratildi, lekin id qaytmadi');
      }
    }

    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.external.create' },
          {
            dto: {
              ...orderDto,
              external_id: external_id ?? null,
              market_id: resolvedMarketId,
              customer_id: customerId,
              // IR2OHIiN: tuman buyurtmaga yoziladi (inline mijozdan ham).
              district_id: orderCreateDistrictId(dto),
            },
            // fix3 C6: so'rovchi DOIM uzatiladi — order-service ham xuddi
            // shu qoidani o'zi qo'llaydi (himoya chuqurligi).
            requester: { id: req.user.sub, roles },
          },
        )
        .pipe(timeout(8000)),
    )
      .then((response: unknown) =>
        // kH2zZsz3 (tekshiruv #4): market — kuryer tarifi/ulushi va filial
        // ulushi kalitlarisiz (GET /orders/:id bilan AYNI proyeksiya).
        projectOrderPayloadForRoles(req?.user?.roles, response),
      )
      .catch((error: unknown) => {
        if (error instanceof TimeoutError) {
          throw new GatewayTimeoutException(
            'Buyurtma xizmati vaqtida javob bermadi (timeout)',
          );
        }
        throw error;
      });
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List orders with filters',
    description:
      CANCEL_RETURN_RESPONSE_DOC +
      '\n\n' +
      "4BftLLnc — LOGIST: faqat o'ziga biriktirilgan viloyatlar (regions.logist_id = me) buyurtmalari, pul maydonlarisiz " +
      '(total_price, sale_collectible_amount, paid_online_amount, extra_cost, tariflar, ulushlar). `region_id` faqat o‘z ' +
      "viloyatlaridan biri bo'lishi mumkin (boshqasi — 400). Viloyat biriktirilmagan logist — 200 va bo'sh ro'yxat.",
  })
  @ApiOkResponse({
    type: OrderListReceiptPageDto,
    description:
      "1mOjtOVC: qisman sxema — chek maydonlari (operator_phone, secondary_operator_phone, market.phone_number); qatorda boshqa maydonlar ham bor. Telefonlar buyurtmani ko'ra oladigan har rolga qaytadi.",
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'customer_id', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ORDER_LIST_STATUS_FILTER_VALUES,
    description:
      'Ega 2026-12-16: `returned_to_warehouse` — virtual «Omborga qaytdi» (holat `returned_to_market`, `returned_to_warehouse_at` bilan); `returned_to_market` endi ularsiz.',
    isArray: true,
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description:
      'FoCaUF10 (owner rule 2026-10-25). Visible order number "EL-N" (also "#EL-N", "№EL-N", "el N", ' +
      'case-insensitive) → ONLY order id = N − 100000, no customer search. Any other text → customer name, ' +
      'main phone AND extra phone (extra_number), plus order id when the text is a number (internal id; a ' +
      '6–8 digit number also as visible number N − 100000). ' +
      "Phone-like text with 4+ digits (spaces, '+', '-', '()' ignored) also matches PART of the customer's main " +
      "and extra phone and the order's own extra_number (owner 2026-12-19). With no sort_by, orders whose id " +
      'matches exactly come first. ' +
      'Response has search_truncated=true when more than 1000 customers match.',
  })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description: 'Start date (YYYY-MM-DD or ISO)',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description: 'End date (YYYY-MM-DD or ISO)',
  })
  @ApiQuery({
    name: 'courier',
    required: false,
    type: String,
    description: 'Courier (operator text or post_id)',
  })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'district_id', required: false, type: String })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({ name: 'courier_id', required: false, type: String })
  @ApiQuery({
    name: 'where_deliver',
    required: false,
    enum: Where_deliver,
  })
  @ApiQuery({
    name: 'sort_by',
    required: false,
    enum: ['created_at', 'total_price', 'status'],
    description:
      'Server-side sort across all pages (default created_at desc). ' +
      'status sorts by lifecycle order, not alphabetically.',
  })
  @ApiQuery({
    name: 'sort_dir',
    required: false,
    enum: ['asc', 'desc'],
    description: 'Default desc',
  })
  @ApiQuery({
    name: 'source',
    required: false,
    enum: ['internal', 'external', 'branch'],
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    example: 1,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [10, 25, 50, 100],
    schema: { default: 10 },
  })
  @ApiQuery({
    name: 'fulfillment_source',
    required: false,
    enum: FULFILLMENT_SOURCES,
    description: FULFILLMENT_SOURCE_QUERY_DOC,
  })
  @ApiQuery({
    name: 'warehouse_id',
    required: false,
    type: String,
    description: WAREHOUSE_ID_QUERY_DOC,
  })
  @ApiQuery({
    name: 'warehouse_kind',
    required: false,
    enum: WAREHOUSE_KINDS,
    description: WAREHOUSE_KIND_QUERY_DOC,
  })
  @ApiQuery({
    name: 'cancelled_inventory',
    required: false,
    type: Boolean,
    description:
      "Bekor qilingan posilka INVENTARI rejimi (qo'ldagi, qaytarish pochtasiga biriktirilmagan; holder HQ/BRANCH). " +
      'Berilmasa: SA/admin uchun oddiy status filtri, filial xodimi/HQ registratori uchun inventar (onzwA7CQ).',
  })
  @ApiQuery({
    name: 'cancel_stage',
    required: false,
    type: String,
    description: CANCEL_STAGE_QUERY_DOC,
    example: 'branch,hq',
  })
  @ApiQuery({
    name: 'cash_handover',
    required: false,
    enum: CASH_HANDOVER_FILTERS,
    description: CASH_HANDOVER_QUERY_DOC,
  })
  @ApiQuery({
    name: 'overdue',
    required: false,
    enum: ORDER_OVERDUE_HOURS.map(String),
    description: ORDER_OVERDUE_QUERY_DOC,
  })
  @ApiQuery({
    name: 'holder',
    required: false,
    type: String,
    description: ORDER_OVERDUE_HOLDER_QUERY_DOC,
    example: 'COURIER',
  })
  async findAll(
    @Query('market_id') market_id?: string,
    @Query('customer_id') customer_id?: string,
    @Query('status') status?: string | string[],
    @Query('search') search?: string,
    @Query('start_day') start_day?: string,
    @Query('end_day') end_day?: string,
    @Query('courier') courier?: string,
    @Query('region_id') region_id?: string,
    @Query('district_id') district_id?: string,
    @Query('branch_id') branch_id?: string,
    @Query('courier_ids') courier_ids?: string | string[],
    @Query('fetch_all') fetch_all?: string,
    @Query('source') source?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
    @Query('courier_id') courier_id?: string,
    @Query('where_deliver') where_deliver?: string,
    @Query('sort_by') sort_by?: string,
    @Query('sort_dir') sort_dir?: string,
    @Query('cancelled_inventory') cancelled_inventory?: string,
    @Query('fulfillment_source') fulfillment_source?: string,
    @Query('cancel_stage') cancel_stage?: string | string[],
    // VkKDSNNn: oxirida — mavjud pozitsion parametrlar siljimaydi.
    @Query('warehouse_id') warehouse_id?: string,
    @Query('warehouse_kind') warehouse_kind?: string,
    @Query('courier_hold') courier_hold?: string | string[],
    @Query('cash_handover') cash_handover?: string,
    @Query('overdue') overdue?: string | string[],
    @Query('holder') holder?: string | string[],
  ) {
    const request = await this.resolveOrderListRequest(
      {
        market_id,
        customer_id,
        status,
        search,
        start_day,
        end_day,
        courier,
        region_id,
        district_id,
        branch_id,
        courier_ids,
        fetch_all,
        source,
        courier_id,
        where_deliver,
        sort_by,
        sort_dir,
        cancelled_inventory,
        fulfillment_source,
        cancel_stage,
        warehouse_id,
        warehouse_kind,
        courier_hold,
        cash_handover,
        overdue,
        holder,
      },
      req?.user,
      page,
      limit,
    );
    const { roles, pagination } = request;

    if (request.kind === 'empty') {
      // 4BftLLnc: viloyat biriktirilmagan logist — 200, bo'sh ro'yxat.
      return {
        data: [],
        total: 0,
        page: pagination.page,
        limit: pagination.limit,
        ...this.buildPaginationMeta(0, pagination.page, pagination.limit),
      };
    }

    if (request.kind === 'courier_cancelled') {
      const { data, total } = await this.findCourierCancelledRows(
        req?.user,
        request.filters,
        pagination.page,
        pagination.limit,
      );
      const paginationMeta = this.buildPaginationMeta(
        total,
        pagination.page,
        pagination.limit,
      );

      // kH2zZsz3: kuryer ro'yxati — market tarifi/filial ulushisiz.
      // T7: `problem_contacts` proyeksiyadan OLDIN.
      return this.withContactsAndRollback(
        roles,
        {
          data,
          total,
          page: pagination.page,
          limit: pagination.limit,
          ...paginationMeta,
        },
        req?.user,
      );
    }

    const payload = {
      query: {
        ...request.query,
        page: pagination.page,
        limit: pagination.limit,
      },
    };

    return this.sendOrderWithFallback(
      { cmd: 'order.find_all_enriched' },
      { cmd: 'order.find_all' },
      payload,
    ).then(async (response) => {
      // kH2zZsz3: ro'yxat qatorlari ham detal bilan AYNI rol proyeksiyasida.
      // T7: `problem_contacts` proyeksiyadan OLDIN.
      return this.withContactsAndRollback(
        roles,
        this.withPaginationMeta(
          request.logistRegionIds
            ? this.keepLogistRegionRows(response, request.logistRegionIds)
            : response,
          pagination,
        ),
        req?.user,
      );
    });
  }

  /**
   * 4BftLLnc — himoya qatlami: order-service `region_ids` filtrini bilmasa
   * (deploy tartibi) ham logistga o'z viloyatidan tashqari qator chiqmaydi.
   */
  private keepLogistRegionRows(
    response: unknown,
    regionIds: readonly string[],
  ): unknown {
    if (!response || typeof response !== 'object') {
      return response;
    }
    const body = response as Record<string, unknown>;
    const rows = Array.isArray(response)
      ? (response as unknown[])
      : Array.isArray(body.data)
        ? (body.data as unknown[])
        : null;
    if (!rows) {
      return response;
    }
    const kept = rows.filter((row) => isRowInLogistRegions(row, regionIds));
    if (kept.length === rows.length) {
      return response;
    }
    this.logger.warn(
      `GET /orders (logist): ${rows.length - kept.length} ta begona viloyat qatori olib tashlandi — order-service region_ids filtrini qo'llamadi`,
    );
    return Array.isArray(response) ? kept : { ...body, data: kept };
  }

  /**
   * xWsCAA5N: buyurtmalar ro'yxatining HAQIQIY .xlsx eksporti — BITTA HTTP
   * so'rov. Filtrlar va doira GET /orders bilan AYNAN bir xil
   * (`resolveOrderListRequest`); `page`/`limit`/`fetch_all` yo'q — filtrga
   * mos HAMMA qator (ORDER_EXPORT_MAX_ROWS gacha). Chegaradan oshsa
   * `X-Export-Truncated: true` + faylda "DIQQAT" qatori — jimgina kesilmaydi.
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan.
   */
  @Get('export/excel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.BRANCH,
    RoleEnum.MARKET,
    RoleEnum.MARKET_OPERATOR,
    RoleEnum.COURIER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Buyurtmalar ro'yxatini .xlsx ga eksport (GET /orders filtrlari bilan, bitta so'rov)",
    description:
      'Javob: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet. ' +
      "Sarlavhalar: X-Export-Total (filtr bo'yicha jami), X-Export-Limit, " +
      'X-Export-Truncated (true — fayl chegaraga yetib kesilgan, faylda DIQQAT qatori bor). ' +
      "Oxirgi qator: «JAMI» (soni va narx yig'indisi, filtrga moslashadi); 2-varaq — «Xulosa» (holat, viloyat, firma, kuryer bo'yicha).",
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'customer_id', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ORDER_LIST_STATUS_FILTER_VALUES,
    description:
      'Ega 2026-12-16: `returned_to_warehouse` — virtual «Omborga qaytdi» (holat `returned_to_market`, `returned_to_warehouse_at` bilan); `returned_to_market` endi ularsiz.',
    isArray: true,
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'start_day', required: false, type: String })
  @ApiQuery({ name: 'end_day', required: false, type: String })
  @ApiQuery({ name: 'courier', required: false, type: String })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'district_id', required: false, type: String })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({ name: 'courier_id', required: false, type: String })
  @ApiQuery({ name: 'where_deliver', required: false, enum: Where_deliver })
  @ApiQuery({
    name: 'sort_by',
    required: false,
    enum: ['created_at', 'total_price', 'status'],
  })
  @ApiQuery({ name: 'sort_dir', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({
    name: 'source',
    required: false,
    enum: ['internal', 'external', 'branch'],
  })
  @ApiQuery({ name: 'cancelled_inventory', required: false, type: Boolean })
  @ApiQuery({
    name: 'fulfillment_source',
    required: false,
    enum: FULFILLMENT_SOURCES,
    description: FULFILLMENT_SOURCE_QUERY_DOC,
  })
  @ApiQuery({
    name: 'warehouse_id',
    required: false,
    type: String,
    description: WAREHOUSE_ID_QUERY_DOC,
  })
  @ApiQuery({
    name: 'warehouse_kind',
    required: false,
    enum: WAREHOUSE_KINDS,
    description: WAREHOUSE_KIND_QUERY_DOC,
  })
  @ApiQuery({
    name: 'cancel_stage',
    required: false,
    type: String,
    description: CANCEL_STAGE_QUERY_DOC,
    example: 'branch,hq',
  })
  @ApiQuery({
    name: 'cash_handover',
    required: false,
    enum: CASH_HANDOVER_FILTERS,
    description: CASH_HANDOVER_QUERY_DOC,
  })
  @ApiQuery({
    name: 'overdue',
    required: false,
    enum: ORDER_OVERDUE_HOURS.map(String),
    description: ORDER_OVERDUE_QUERY_DOC,
  })
  @ApiQuery({
    name: 'holder',
    required: false,
    type: String,
    description: ORDER_OVERDUE_HOLDER_QUERY_DOC,
    example: 'COURIER',
  })
  async exportOrdersExcel(
    @Res() res: Response,
    @Req() req: { user: JwtUser },
    @Query('market_id') market_id?: string,
    @Query('customer_id') customer_id?: string,
    @Query('status') status?: string | string[],
    @Query('search') search?: string,
    @Query('start_day') start_day?: string,
    @Query('end_day') end_day?: string,
    @Query('courier') courier?: string,
    @Query('region_id') region_id?: string,
    @Query('district_id') district_id?: string,
    @Query('branch_id') branch_id?: string,
    @Query('courier_ids') courier_ids?: string | string[],
    @Query('source') source?: string,
    @Query('courier_id') courier_id?: string,
    @Query('where_deliver') where_deliver?: string,
    @Query('sort_by') sort_by?: string,
    @Query('sort_dir') sort_dir?: string,
    @Query('cancelled_inventory') cancelled_inventory?: string,
    @Query('fulfillment_source') fulfillment_source?: string,
    @Query('cancel_stage') cancel_stage?: string | string[],
    // VkKDSNNn: oxirida — mavjud pozitsion parametrlar siljimaydi.
    @Query('warehouse_id') warehouse_id?: string,
    @Query('warehouse_kind') warehouse_kind?: string,
    @Query('courier_hold') courier_hold?: string | string[],
    @Query('cash_handover') cash_handover?: string,
    @Query('overdue') overdue?: string | string[],
    @Query('holder') holder?: string | string[],
  ): Promise<void> {
    const request = await this.resolveOrderListRequest(
      {
        market_id,
        customer_id,
        status,
        search,
        start_day,
        end_day,
        courier,
        region_id,
        district_id,
        branch_id,
        courier_ids,
        source,
        courier_id,
        where_deliver,
        sort_by,
        sort_dir,
        cancelled_inventory,
        fulfillment_source,
        cancel_stage,
        warehouse_id,
        warehouse_kind,
        courier_hold,
        cash_handover,
        overdue,
        holder,
      },
      req?.user,
    );
    const { roles } = request;

    const fetchPage = async (page: number): Promise<OrderExportPage> => {
      if (request.kind === 'empty') {
        return { rows: [], total: 0 };
      }
      if (request.kind === 'courier_cancelled') {
        const { data, total } = await this.findCourierCancelledRows(
          req?.user,
          request.filters,
          page,
          100,
        );
        const projected = projectOrderPayloadForRoles(roles, { data });
        return { rows: projected.data, total };
      }
      // Ro'yxatdagi fallback (find_all, boyitishsiz) bu yerda ATAYLAB yo'q:
      // u market/mijoz/kuryer ustunlarini jimgina bo'sh qoldirardi.
      const response: unknown = await firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.find_all_enriched' },
            {
              query: {
                ...request.query,
                fetch_all: undefined,
                page,
                limit: ORDER_EXPORT_PAGE_SIZE,
                max_limit: ORDER_EXPORT_PAGE_SIZE,
              },
            },
          )
          .pipe(timeout(ORDER_EXPORT_PAGE_TIMEOUT_MS)),
      ).catch((error: unknown) => {
        if (error instanceof TimeoutError) {
          throw new GatewayTimeoutException(
            'Buyurtma xizmati vaqtida javob bermadi (timeout)',
          );
        }
        throw error;
      });
      const body =
        response && typeof response === 'object'
          ? (response as Record<string, unknown>)
          : {};
      const rows = this.extractRows(body).map((row) =>
        this.normalizeOrderStatusForDisplay(row),
      );
      const projected = projectOrderPayloadForRoles(roles, { data: rows });
      return {
        rows: projected.data,
        total: Number(body.total ?? rows.length) || 0,
        searchTruncated: body.search_truncated === true,
      };
    };

    const result = await streamOrdersXlsx(res, fetchPage, {
      maskMarketPayment: shouldMaskMarketPayment(roles),
      // Banner: davr / holat matni; nomlar — birinchi sahifa qatorlaridan.
      subtitle: (rows) =>
        orderExportSubtitle(
          {
            start_day,
            end_day,
            status,
            cancel_stage,
            market_id,
            region_id,
            district_id,
            courier_id,
            search,
          },
          rows,
        ),
    });
    if (result.status === 'aborted') {
      this.logger.error(
        `Buyurtmalar eksporti uzildi: ${result.written}/${result.total} qator yozilgan`,
        result.error instanceof Error
          ? result.error.stack
          : String(result.error),
      );
    }
  }

  /**
   * GaBIPi3Z — buyurtmalar ro'yxati holat tablari sonlari + «Qabul va
   * yaratish» badge'i BITTA so'rovda (dizayn v2).
   *
   * Doira va filtrlar GET /orders bilan AYNAN bir xil
   * (`resolveOrderListRequest`: market/operator — o'z marketi, filial xodimi —
   * o'z filiali, kuryer — o'zi, logist — faqat o'z viloyatlari, mijoz — o'zi;
   * ruxsatsiz rol — 403, boshqa market_id / begona viloyat — 400). `status`
   * qabul qilinmaydi (har tab — o'z holati). «Bekor qilingan» tabi rol
   * bo'yicha alohida rejimda bo'lsa (filial/HQ inventari, kuryer bekor tabi)
   * soni AYNAN o'sha tab ro'yxatining `total`i bilan hisoblanadi.
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan.
   */
  @Get('status-counts')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Holat tablari sonlari + «Qabul va yaratish» badge'i (GET /orders filtrlari va doirasi bilan)",
    description:
      'GaBIPi3Z. Filters and role scope are EXACTLY those of GET /orders (same query params except ' +
      '`status`/`page`/`limit`/`sort_*`/`fetch_all`, which are ignored). One GROUP BY status query. ' +
      '`all` = GET /orders total without status; `paid` = paid + partly_paid; `returned_to_market` = «Marketga topshirildi» tab = total of ' +
      'GET /orders?cancel_stage=market (no status; returned_to_market except warehouse orders returned to the warehouse, ' +
      'plus pre-F4 closed/cancelled held by the market — same as the row `return_stage`); `cancelled` = cancelled + ' +
      '"cancelled (sent)" — for branch staff / HQ registrator / courier it is the total of their own ' +
      'cancelled tab (GET /orders?status=cancelled,cancelled (sent) — inventory / courier cancelled tab). ' +
      '`new_incoming` — «Qabul va yaratish» badge: NEW orders not yet received into a batch, scoped like ' +
      'GET /orders/markets/new (branch staff — own branch; SA/admin — all except orders created at a non-HQ branch; market — own); ' +
      'it ignores the list filters; `null` for roles without that section (operator, courier, logist, customer). ' +
      '`by_status` — raw count per status. Logist with no regions — all zeros. No money fields. ' +
      'Owner 2026-12-16: `returned_to_warehouse` (top level and `by_status`) — warehouse orders returned to the ' +
      'warehouse («Omborga qaytdi»; status stays returned_to_market); `by_status.returned_to_market` excludes them.',
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'customer_id', required: false, type: String })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Same as GET /orders `search` (FoCaUF10).',
  })
  @ApiQuery({ name: 'start_day', required: false, type: String })
  @ApiQuery({ name: 'end_day', required: false, type: String })
  @ApiQuery({ name: 'courier', required: false, type: String })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'district_id', required: false, type: String })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({ name: 'courier_id', required: false, type: String })
  @ApiQuery({ name: 'where_deliver', required: false, enum: Where_deliver })
  @ApiQuery({
    name: 'source',
    required: false,
    enum: ['internal', 'external', 'branch'],
  })
  @ApiQuery({ name: 'cancelled_inventory', required: false, type: Boolean })
  @ApiQuery({
    name: 'fulfillment_source',
    required: false,
    enum: FULFILLMENT_SOURCES,
    description: FULFILLMENT_SOURCE_QUERY_DOC,
  })
  @ApiQuery({
    name: 'warehouse_id',
    required: false,
    type: String,
    description: WAREHOUSE_ID_QUERY_DOC,
  })
  @ApiQuery({
    name: 'warehouse_kind',
    required: false,
    enum: WAREHOUSE_KINDS,
    description: WAREHOUSE_KIND_QUERY_DOC,
  })
  @ApiQuery({
    name: 'cancel_stage',
    required: false,
    type: String,
    description: CANCEL_STAGE_QUERY_DOC,
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Order status counts',
        data: {
          all: 1248,
          new: 32,
          received: 120,
          on_the_road: 80,
          waiting: 41,
          sold: 600,
          paid: 300,
          returned_to_market: 12,
          cancelled: 75,
          new_incoming: 7,
          by_status: {
            new: 32,
            received: 120,
            'on the road': 80,
            waiting: 41,
            sold: 600,
            paid: 290,
            partly_paid: 10,
            returned_to_market: 12,
            cancelled: 70,
            'cancelled (sent)': 5,
          },
          search_truncated: false,
        },
      },
    },
  })
  @ApiQuery({
    name: 'cash_handover',
    required: false,
    enum: CASH_HANDOVER_FILTERS,
    description: CASH_HANDOVER_QUERY_DOC,
  })
  @ApiQuery({
    name: 'overdue',
    required: false,
    enum: ORDER_OVERDUE_HOURS.map(String),
    description: ORDER_OVERDUE_QUERY_DOC,
  })
  @ApiQuery({
    name: 'holder',
    required: false,
    type: String,
    description: ORDER_OVERDUE_HOLDER_QUERY_DOC,
    example: 'COURIER',
  })
  async statusCounts(
    @Req() req: { user: JwtUser },
    @Query('market_id') market_id?: string,
    @Query('customer_id') customer_id?: string,
    @Query('search') search?: string,
    @Query('start_day') start_day?: string,
    @Query('end_day') end_day?: string,
    @Query('courier') courier?: string,
    @Query('region_id') region_id?: string,
    @Query('district_id') district_id?: string,
    @Query('branch_id') branch_id?: string,
    @Query('courier_ids') courier_ids?: string | string[],
    @Query('source') source?: string,
    @Query('courier_id') courier_id?: string,
    @Query('where_deliver') where_deliver?: string,
    @Query('cancelled_inventory') cancelled_inventory?: string,
    @Query('fulfillment_source') fulfillment_source?: string,
    @Query('cancel_stage') cancel_stage?: string | string[],
    // VkKDSNNn: oxirida — mavjud pozitsion parametrlar siljimaydi.
    @Query('warehouse_id') warehouse_id?: string,
    @Query('warehouse_kind') warehouse_kind?: string,
    @Query('courier_hold') courier_hold?: string | string[],
    @Query('cash_handover') cash_handover?: string,
    @Query('overdue') overdue?: string | string[],
    @Query('holder') holder?: string | string[],
  ) {
    const filters: OrderListFilters = {
      market_id,
      customer_id,
      search,
      start_day,
      end_day,
      courier,
      region_id,
      district_id,
      branch_id,
      courier_ids,
      source,
      courier_id,
      where_deliver,
      cancelled_inventory,
      fulfillment_source,
      cancel_stage,
      warehouse_id,
      warehouse_kind,
      courier_hold,
      cash_handover,
      overdue,
      holder,
    };
    const user = req?.user;
    // Ikkala doira ham GET /orders'ning o'zi: «Barchasi» (holatsiz) va
    // «Bekor qilingan» tabi (FE ORDER_STATUS_TABS: cancelled + cancelled (sent)).
    const base = await this.resolveOrderListRequest(filters, user);
    const cancelledTab = await this.resolveOrderListRequest(
      {
        ...filters,
        status: [Order_status.CANCELLED, Order_status.CANCELLED_SENT],
      },
      user,
    );
    // «Marketga topshirildi» tabi (ega 2026-11-10): FE ro'yxati
    // GET /orders?cancel_stage=market (holatsiz) — son ham AYNAN shu doiradan.
    const marketTab = await this.resolveOrderListRequest(
      { ...filters, cancel_stage: 'market' },
      user,
    );

    const toCount = (value: unknown) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
    };
    const build = (
      byStatus: Record<string, unknown>,
      all: unknown,
      cancelled: unknown,
      returnedToMarket: unknown,
      newIncoming: unknown,
      searchTruncated: boolean,
    ) => {
      // Ega 2026-12-07: kuryer / filial xodimiga «To'langan» yo'q — to'langan
      // va qisman to'langanlar «Sotilgan» ga qo'shiladi (filtr ham shunday).
      const maskPaid = shouldMaskMarketPayment(user?.roles);
      const counts: Record<string, number> = {};
      for (const [status, count] of Object.entries(byStatus)) {
        const key =
          maskPaid &&
          (status === Order_status.PAID || status === Order_status.PARTLY_PAID)
            ? Order_status.SOLD
            : status;
        counts[key] = (counts[key] ?? 0) + toCount(count);
      }
      const by = (status: Order_status) => toCount(counts[status]);
      const by_status: Record<string, number> = {};
      for (const [status, count] of Object.entries(counts)) {
        if (toCount(count) > 0) by_status[status] = toCount(count);
      }
      return successRes(
        {
          all: toCount(all),
          new: by(Order_status.NEW),
          received: by(Order_status.RECEIVED),
          on_the_road: by(Order_status.ON_THE_ROAD),
          waiting: by(Order_status.WAITING),
          sold: by(Order_status.SOLD),
          paid: by(Order_status.PAID) + by(Order_status.PARTLY_PAID),
          // «Marketga topshirildi» tabi (ega 2026-11-10; «Yopildi» tabi o'rniga) —
          // `cancel_stage=market` soni; eski order-service javob bermasa xom holat.
          returned_to_market:
            returnedToMarket === null || returnedToMarket === undefined
              ? by(Order_status.RETURNED_TO_MARKET)
              : toCount(returnedToMarket),
          // Ega 2026-12-16: «Omborga qaytdi» (holat `returned_to_market`,
          // `returned_to_warehouse_at` bilan) — alohida son.
          returned_to_warehouse: toCount(
            counts[ORDER_DISPLAY_STATUS_RETURNED_TO_WAREHOUSE],
          ),
          cancelled:
            cancelled === null || cancelled === undefined
              ? by(Order_status.CANCELLED) + by(Order_status.CANCELLED_SENT)
              : toCount(cancelled),
          new_incoming:
            newIncoming === null || newIncoming === undefined
              ? null
              : toCount(newIncoming),
          by_status,
          search_truncated: searchTruncated,
        },
        200,
        'Order status counts',
      );
    };

    if (base.kind !== 'query') {
      // 4BftLLnc: viloyat biriktirilmagan logist — bo'sh ro'yxat → nol.
      return build({}, 0, 0, 0, null, false);
    }

    const stripListKeys = (query: Record<string, unknown>) => {
      const rest = { ...query };
      for (const key of ['status', 'fetch_all', 'sort_by', 'sort_dir']) {
        delete rest[key];
      }
      return rest;
    };
    const baseQuery = stripListKeys(base.query);
    let cancelledQuery: Record<string, unknown> | null = null;
    if (cancelledTab.kind === 'courier_cancelled') {
      cancelledQuery = this.courierCancelledQuery(
        String(user?.sub ?? '').trim(),
        cancelledTab.filters,
      );
    } else if (cancelledTab.kind === 'query') {
      const tabStatuses = (
        Array.isArray(cancelledTab.query.status)
          ? (cancelledTab.query.status as unknown[])
          : [cancelledTab.query.status]
      ).map(String);
      const plainStatusFilter =
        tabStatuses.length === 2 &&
        tabStatuses.includes(Order_status.CANCELLED) &&
        tabStatuses.includes(Order_status.CANCELLED_SENT);
      const tabQuery = stripListKeys(cancelledTab.query);
      // Ega 2026-12-09: «Barchasi» dagi `exclude_statuses: [created]` (xodim)
      // bekor holatlari bilan kesishmaydi — doira taqqoslashida hisobga
      // olinmaydi.
      const scopeKey = (query: Record<string, unknown>) => {
        const rest = { ...query };
        delete rest.exclude_statuses;
        return JSON.stringify(rest);
      };
      // Tab doirasi «Barchasi» bilan bir xil bo'lsa — GROUP BY dan olinadi;
      // aks holda (inventar: holder_type/pochtasiz, HQ registratori filialsiz)
      // tabning o'z so'rovi alohida sanaladi.
      if (!plainStatusFilter || scopeKey(tabQuery) !== scopeKey(baseQuery)) {
        cancelledQuery = { ...tabQuery, status: cancelledTab.query.status };
      }
    }

    const returnedToMarketQuery =
      marketTab.kind === 'query' ? stripListKeys(marketTab.query) : null;

    const newIncomingScope = this.newIncomingScope(user, baseQuery);
    const counts = (await this.sendOrderWithTimeout(
      { cmd: 'order.status_counts' },
      {
        query: baseQuery,
        cancelled_query: cancelledQuery,
        returned_to_market_query: returnedToMarketQuery,
        new_incoming: newIncomingScope,
      },
    )) as {
      by_status?: Record<string, unknown>;
      total?: unknown;
      cancelled?: unknown;
      returned_to_market?: unknown;
      new_incoming?: unknown;
      search_truncated?: unknown;
    } | null;

    return build(
      counts?.by_status ?? {},
      counts?.total,
      cancelledQuery ? (counts?.cancelled ?? 0) : null,
      returnedToMarketQuery
        ? (counts?.returned_to_market ?? null)
        : marketTab.kind === 'empty'
          ? 0
          : null,
      newIncomingScope ? (counts?.new_incoming ?? 0) : null,
      counts?.search_truncated === true,
    );
  }

  /**
   * GaBIPi3Z — «Qabul va yaratish» badge doirasi: GET /orders/markets/new
   * bilan AYNI qoida (shu marshrutga kira oladigan rollar: SA, admin,
   * registrator, menejer, filial, market). Boshqa rollar — `null` (badge yo'q).
   * Filial xodimining filiali `resolveOrderListRequest` allaqachon tokendan
   * aniqlagan `branch_id` (so'rov parametridan EMAS).
   */
  private newIncomingScope(
    user: JwtUser | undefined,
    baseQuery: Record<string, unknown>,
  ): {
    branch_id?: string;
    exclude_branch_source?: boolean;
    market_id?: string;
  } | null {
    const roles = this.normalizeRoles(user?.roles ?? []);
    const isPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);
    const isMarket = roles.includes(RoleEnum.MARKET);
    const isBranchScoped =
      !roles.includes(RoleEnum.COURIER) &&
      (roles.includes(RoleEnum.BRANCH) ||
        roles.includes(RoleEnum.MANAGER) ||
        roles.includes(RoleEnum.REGISTRATOR));
    if (isBranchScoped && !isPrivileged) {
      const branchId = this.asStr(baseQuery.branch_id).trim();
      return branchId ? { branch_id: branchId } : null;
    }
    if (isPrivileged) {
      return { exclude_branch_source: true };
    }
    if (isMarket) {
      const marketId = String(user?.sub ?? '').trim();
      return marketId
        ? { exclude_branch_source: true, market_id: marketId }
        : null;
    }
    return null;
  }

  /**
   * xWsCAA5N: GET /orders va GET /orders/export/excel uchun BITTA doira
   * (rol, market/operator, filial, kuryer, bekor tab) — eksport ro'yxatda
   * ko'rinmaydigan buyurtmani hech qachon bermasin. Mantiq findAll dan
   * o'zgarishsiz ko'chirilgan (tartib ham: 403 → 400 → pagination).
   */
  private async resolveOrderListRequest(
    filters: OrderListFilters,
    user: JwtUser | undefined,
    page?: string,
    limit?: string,
  ): Promise<OrderListRequest> {
    const {
      market_id,
      customer_id,
      status,
      search,
      start_day,
      end_day,
      courier,
      region_id,
      district_id,
      branch_id,
      courier_ids,
      fetch_all,
      source,
      courier_id,
      where_deliver,
      sort_by,
      sort_dir,
      cancelled_inventory,
      fulfillment_source,
      cancel_stage,
      warehouse_id,
      warehouse_kind,
      courier_hold,
      cash_handover,
      overdue,
      holder,
    } = filters;
    // onXzDc5n: kuryerdagi buyurtmalar filtri — noto'g'ri qiymat 400.
    const parsedCourierHold = parseCourierHoldFilter(courier_hold);
    if (parsedCourierHold.invalid) {
      throw new BadRequestException(
        `courier_hold noto'g'ri: ${String(courier_hold)} (ruxsat: ${COURIER_HOLD_FILTERS.join(', ')})`,
      );
    }
    const courierHold = parsedCourierHold.filter;
    // «Limitdan oshganlar» — noto'g'ri soat yoki joy 400 (rol pastda).
    const parsedOverdue = parseOrderOverdueHours(overdue);
    if (parsedOverdue.invalid) {
      throw new BadRequestException(
        `overdue noto'g'ri: ${String(overdue)} (ruxsat: ${ORDER_OVERDUE_HOURS.join(', ')})`,
      );
    }
    const parsedOverdueHolders = parseOrderOverdueHolders(holder);
    if (parsedOverdueHolders.invalid.length) {
      throw new BadRequestException(
        `holder noto'g'ri: ${parsedOverdueHolders.invalid.join(', ')} (ruxsat: ${ORDER_OVERDUE_HOLDERS.join(', ')})`,
      );
    }
    if (parsedOverdueHolders.holders.length && !parsedOverdue.hours) {
      throw new BadRequestException(
        'holder faqat overdue bilan birga ishlatiladi',
      );
    }
    const overdueHours = parsedOverdue.hours;
    // «Pul holati» — noto'g'ri qiymat 400 (rol tekshiruvi pastda, doira bilan).
    const cashHandoverRaw =
      cash_handover === undefined || cash_handover === null
        ? ''
        : String(cash_handover).trim().toLowerCase();
    if (
      cashHandoverRaw &&
      !(CASH_HANDOVER_FILTERS as readonly string[]).includes(cashHandoverRaw)
    ) {
      throw new BadRequestException(
        `cash_handover noto'g'ri: ${String(cash_handover)} (ruxsat: ${CASH_HANDOVER_FILTERS.join(', ')})`,
      );
    }
    // VkKDSNNn: ombor filtrlari — noto'g'ri qiymat 400 (order-service'ga yetmaydi).
    const normalizedWarehouseId = warehouse_id
      ? String(warehouse_id).trim()
      : undefined;
    if (normalizedWarehouseId && !isWarehouseIdQuery(normalizedWarehouseId)) {
      throw new BadRequestException(
        `Noto'g'ri warehouse_id qiymati: ${warehouse_id} (musbat butun son)`,
      );
    }
    const normalizedWarehouseKind = warehouse_kind
      ? String(warehouse_kind).trim().toUpperCase()
      : undefined;
    if (
      normalizedWarehouseKind &&
      !(WAREHOUSE_KINDS as readonly string[]).includes(normalizedWarehouseKind)
    ) {
      throw new BadRequestException(
        `Noto'g'ri warehouse_kind qiymati: ${warehouse_kind} (HQ yoki REGIONAL)`,
      );
    }
    // 6kHnNH9j: «Ombordan» filtri — noto'g'ri qiymat 400 (order-service'ga yetmaydi).
    const normalizedFulfillmentSource = fulfillment_source
      ? String(fulfillment_source).trim().toUpperCase()
      : undefined;
    if (
      normalizedFulfillmentSource &&
      !(FULFILLMENT_SOURCES as readonly string[]).includes(
        normalizedFulfillmentSource,
      )
    ) {
      throw new BadRequestException(
        `Noto'g'ri fulfillment_source qiymati: ${fulfillment_source} (HQ yoki WAREHOUSE)`,
      );
    }
    // LFNLeSpu (BG4): bekor bosqichi — noto'g'ri qiymat 400 (order-service'ga yetmaydi).
    const parsedCancelStages = parseCancelReturnStages(cancel_stage);
    if (parsedCancelStages.invalid.length) {
      throw new BadRequestException(
        `cancel_stage noto'g'ri: ${parsedCancelStages.invalid.join(', ')} (ruxsat: ${CANCEL_RETURN_STAGES.join(', ')})`,
      );
    }
    const cancelStages = parsedCancelStages.stages;
    const roles = user?.roles ?? [];
    const normalizedRoles = this.normalizeRoles(roles);
    const isMarket = normalizedRoles.includes(RoleEnum.MARKET);
    const isCourier = normalizedRoles.includes(RoleEnum.COURIER);
    const isSystemPrivilegedRequester =
      normalizedRoles.includes(RoleEnum.ADMIN) ||
      normalizedRoles.includes(RoleEnum.SUPERADMIN);
    const isBranchScopedRequester =
      !isCourier &&
      (normalizedRoles.includes(RoleEnum.BRANCH) ||
        normalizedRoles.includes(RoleEnum.MANAGER) ||
        normalizedRoles.includes(RoleEnum.REGISTRATOR));
    const isCustomer =
      !isSystemPrivilegedRequester &&
      normalizedRoles.includes(RoleEnum.CUSTOMER);
    const isMarketOperator =
      !isSystemPrivilegedRequester &&
      !isMarket &&
      normalizedRoles.includes(RoleEnum.MARKET_OPERATOR);
    // 4BftLLnc (LG-S1/LG-S3): logist — faqat o'z viloyatlari (regions.logist_id
    // = me), faqat o'qish. Boshqa doirali rol bilan kelsa o'sha rol ustun.
    const isLogist = isLogistRequester(normalizedRoles);
    const requesterId = user?.sub;

    // fix3 C11 / CODE-04: OPERATOR, INVESTOR va noma'lum rollar uchun doira
    // yo'q edi — ular BARCHA buyurtmani mijoz ma'lumoti bilan o'qirdi.
    if (
      !isSystemPrivilegedRequester &&
      !isMarket &&
      !isCourier &&
      !isBranchScopedRequester &&
      !isCustomer &&
      !isMarketOperator &&
      !isLogist
    ) {
      throw new ForbiddenException(
        "Buyurtmalar ro'yxatini ko'rishga ruxsat yo'q",
      );
    }
    // onXzDc5n: «Kuryerdagi buyurtmalar» — faqat SA/admin, menejer, kuryer,
    // market (o'z doirasida). Registrator, operatorlar, logist — 403.
    if (courierHold && !canViewCourierHold(normalizedRoles)) {
      throw new ForbiddenException(COURIER_HOLD_FORBIDDEN_MESSAGE);
    }
    // «Limitdan oshganlar» — SA/admin, menejer, logist, kuryer, market (o'z
    // doirasida, pastdagi odatdagi doira bilan). Boshqasi — 403.
    if (overdueHours && !canViewOrderOverdue(normalizedRoles)) {
      throw new ForbiddenException(ORDER_OVERDUE_FORBIDDEN_MESSAGE);
    }

    // 4BftLLnc: doira SERVERDA — `region_id` filtri faqat o'z to'plami ichida
    // (boshqa viloyat — 400). Logistics javob bermasa — 503 (fail-closed).
    let logistRegionIds: string[] | undefined;
    let logistRegionFilter: string | null = null;
    if (isLogist) {
      logistRegionIds = await this.logistRegionIds(user);
      logistRegionFilter = resolveLogistRegionFilter(
        region_id,
        logistRegionIds,
      );
    }

    if (
      isMarket &&
      market_id &&
      requesterId &&
      String(market_id) !== String(requesterId)
    ) {
      throw new BadRequestException(
        "Market boshqa market ma'lumotini so'rashi mumkin emas",
      );
    }

    let resolvedMarketId = isMarket && requesterId ? requesterId : market_id;
    // 3b (ega D5): 2+ faol marketli operator filtrsiz — hammasi birga.
    let resolvedMarketIds: string[] | undefined;
    if (isMarketOperator && user) {
      // Operator — faqat o'z faol marketlari (server tomonda). `market_id`
      // filtri — shu doira ichidan tanlov; filtrsiz: 1 market — o'sha,
      // 2+ — hammasi (order-service `market_ids`).
      const read = operatorReadMarkets(
        await this.operatorMarketScope(user),
        market_id,
      );
      if (!read.ok) {
        if (read.reason === 'unassigned') {
          throw new ForbiddenException(
            'Operator hech qaysi marketga biriktirilmagan',
          );
        }
        // WWbdu8ya TC3: boshqa marketni so'rash market roli bilan bir xil
        // ochiq 400 — jimgina o'z marketiga almashtirilmaydi.
        throw new BadRequestException(
          "Market operatori boshqa market ma'lumotini so'rashi mumkin emas",
        );
      }
      if ('marketIds' in read) {
        resolvedMarketId = undefined;
        resolvedMarketIds = read.marketIds;
      } else {
        resolvedMarketId = read.marketId;
      }
    }
    // Mijoz — faqat o'z buyurtmalari.
    const resolvedCustomerId =
      isCustomer && requesterId ? String(requesterId) : customer_id;
    let resolvedBranchId = branch_id;
    let branchAssignment: BranchAssignment | null = null;

    if (isBranchScopedRequester && user) {
      branchAssignment = await this.resolveBranchAssignment(user);
      if (
        !this.isBranchStaffAssignment(branchAssignment) ||
        !branchAssignment?.branch_id
      ) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      resolvedBranchId = String(branchAssignment.branch_id);
    }

    const pagination = this.parsePaginationQuery(page, limit);
    if (logistRegionIds && !logistRegionIds.length) {
      // «Sizga hali viloyat biriktirilmagan» — 200 va bo'sh ro'yxat.
      return { kind: 'empty', roles, pagination };
    }
    const normalizedCourierIds = (
      Array.isArray(courier_ids)
        ? courier_ids
        : courier_ids
          ? [courier_ids]
          : []
    )
      .concat(courier_id ? [courier_id] : [])
      .flatMap((value) => String(value).split(','))
      .map((value) => value.trim())
      .filter(Boolean);
    const useFetchAll = String(fetch_all ?? '').toLowerCase() === 'true';

    const statuses = this.parseStatusQuery(status, user?.roles);
    const normalizedWhereDeliver = where_deliver
      ? String(where_deliver).trim().toLowerCase()
      : undefined;
    if (
      normalizedWhereDeliver &&
      !Object.values(Where_deliver).includes(
        normalizedWhereDeliver as Where_deliver,
      )
    ) {
      throw new BadRequestException(
        `Noto'g'ri where_deliver qiymati: ${where_deliver}`,
      );
    }
    const onlyCancelledStatuses =
      Boolean(statuses?.length) &&
      statuses!.every(
        (value) =>
          value === Order_status.CANCELLED ||
          value === Order_status.CANCELLED_SENT,
      );
    /**
     * onzwA7CQ: "bekor qilingan posilka INVENTARI" (qo'ldagi, qaytarish
     * pochtasiga biriktirilmagan, holder HQ/BRANCH) — alohida rejim. Ilgari u
     * oddiy `status=cancelled` filtriga JIMGINA ulanardi: superadmin
     * "Bekor qilingan" ni tanlasa 24 tadan 4 tasi chiqardi, `cancelled (sent)`
     * esa `cancelled` ga qayta yozilardi. Endi:
     *   - `cancelled_inventory=true|false` — aniq tanlov;
     *   - berilmasa: SA/admin uchun ODDIY filtr (hamma bekor qilinganlar),
     *     filial xodimi / HQ registratori uchun avvalgi inventar (ularning
     *     "Bekor" tabi shunga tayanadi; kuryer tabi alohida yo'l).
     */
    const explicitInventory =
      cancelled_inventory === undefined || cancelled_inventory === ''
        ? undefined
        : String(cancelled_inventory).toLowerCase() === 'true';
    // LFNLeSpu (BG4): `cancel_stage` berilsa bekor qismi AYNAN bosqich bilan
    // tanlanadi — inventar/kuryer-bekor tab rejimi yoqilmaydi (aks holda
    // `holder_type`/`canceled_post_unassigned` qotirmasi bosqich bilan AND
    // bo'lib, masalan `in_transit` doim bo'sh chiqardi). Rol doirasi (market,
    // operator, filial, kuryer, logist, mijoz) o'zgarishsiz qo'llanadi.
    const isCancelledTab =
      !cancelStages &&
      onlyCancelledStatuses &&
      (isCourier || (explicitInventory ?? !isSystemPrivilegedRequester));
    // fix3 C4: HQ registratori bekor qilinganlar tabida SA/admin bilan AYNI
    // ro'yxatni ko'radi (HQ qo'lidagi, filial filtrsiz) — aks holda doim bo'sh.
    const isHqRegistratorCancelledTab =
      isBranchScopedRequester &&
      isCancelledTab &&
      (await this.isHqRegistrator(normalizedRoles, branchAssignment));
    if (isHqRegistratorCancelledTab) {
      resolvedBranchId = undefined;
    }
    const isBranchCancelledTab =
      isBranchScopedRequester && isCancelledTab && !isHqRegistratorCancelledTab;
    const isHqCancelledTab =
      (isSystemPrivilegedRequester || isHqRegistratorCancelledTab) &&
      isCancelledTab;
    // Ega 2026-12-09: `created` — market tasdig'ini kutayotgan bot buyurtmasi.
    // Elchi xodimlari (admin ham) va mijoz ko'rmaydi; market va operator —
    // o'z ro'yxatida («Tasdiqlanmagan»).
    const hideAwaitingConfirm = !isMarket && !isMarketOperator;
    const requestedStatuses =
      (isCourier || isBranchCancelledTab || isHqCancelledTab) && isCancelledTab
        ? [Order_status.CANCELLED]
        : statuses;
    const resolvedStatuses =
      hideAwaitingConfirm && requestedStatuses?.length
        ? requestedStatuses.filter((value) => value !== Order_status.CREATED)
        : requestedStatuses;
    if (requestedStatuses?.length && !resolvedStatuses?.length) {
      // Faqat `created` so'radi — xodimga bo'sh ro'yxat (filtrsiz HAMMASI emas).
      return { kind: 'empty', roles, pagination };
    }
    const resolvedCourierIds =
      isCourier && requesterId
        ? [String(requesterId)]
        : normalizedCourierIds.length
          ? normalizedCourierIds
          : undefined;
    // «Pul holati»: kim ko'radi — order-service `handoverViewerRole` bilan AYNI
    // ustuvorlik (superadmin/admin > menejer/filial > kuryer). Registrator,
    // market va boshqalar belgini ko'rmaydi — 403.
    let cashHandover:
      | {
          stage: string;
          viewer: { role: string; id?: string; branch_id?: string };
        }
      | undefined;
    if (cashHandoverRaw) {
      const isBranchStaffViewer =
        normalizedRoles.includes(RoleEnum.MANAGER) ||
        normalizedRoles.includes(RoleEnum.BRANCH);
      if (isSystemPrivilegedRequester) {
        cashHandover = { stage: cashHandoverRaw, viewer: { role: 'admin' } };
      } else if (isBranchStaffViewer && resolvedBranchId) {
        cashHandover = {
          stage: cashHandoverRaw,
          viewer: { role: 'manager', branch_id: String(resolvedBranchId) },
        };
      } else if (isCourier && requesterId) {
        cashHandover = {
          stage: cashHandoverRaw,
          viewer: { role: 'courier', id: String(requesterId) },
        };
      } else {
        throw new ForbiddenException(CASH_HANDOVER_FORBIDDEN_MESSAGE);
      }
    }

    if (isCourier && isCancelledTab) {
      return {
        kind: 'courier_cancelled',
        roles,
        pagination,
        filters: {
          market_id: resolvedMarketId,
          customer_id,
          search,
          start_day,
          end_day,
          region_id,
          district_id,
          source,
          // VkKDSNNn: ombor filtrlari kuryer «Bekor» tabida ham (ro'yxat va
          // `status-counts` soni) — boshqa tablar bilan AYNI (AND).
          ...(normalizedFulfillmentSource
            ? { fulfillment_source: normalizedFulfillmentSource }
            : {}),
          ...(normalizedWarehouseId
            ? { warehouse_id: normalizedWarehouseId }
            : {}),
          ...(normalizedWarehouseKind
            ? { warehouse_kind: normalizedWarehouseKind }
            : {}),
        },
      };
    }

    return {
      kind: 'query',
      roles,
      pagination,
      query: {
        market_id: resolvedMarketId,
        ...(resolvedMarketIds ? { market_ids: resolvedMarketIds } : {}),
        customer_id: resolvedCustomerId,
        status: resolvedStatuses,
        // `status` berilmasa — xodimga `created` chiqarilib tashlanadi.
        ...(hideAwaitingConfirm && !resolvedStatuses?.length
          ? { exclude_statuses: [Order_status.CREATED] }
          : {}),
        where_deliver: normalizedWhereDeliver,
        search,
        start_day,
        end_day,
        courier,
        courier_ids: resolvedCourierIds,
        fetch_all: useFetchAll || undefined,
        region_id: isLogist ? (logistRegionFilter ?? undefined) : region_id,
        // 4BftLLnc: logist doirasi (order-service: region_id IN (...)).
        ...(logistRegionIds ? { region_ids: logistRegionIds } : {}),
        district_id,
        branch_id: resolvedBranchId,
        holder_type: isHqCancelledTab
          ? 'HQ'
          : isBranchCancelledTab
            ? 'BRANCH'
            : undefined,
        canceled_post_unassigned:
          isHqCancelledTab || isBranchCancelledTab ? true : undefined,
        source,
        sort_by,
        sort_dir,
        ...(normalizedFulfillmentSource
          ? { fulfillment_source: normalizedFulfillmentSource }
          : {}),
        // VkKDSNNn: order-service `buildOrderListQuery` (tur — HQ id bilan).
        ...(normalizedWarehouseId
          ? { warehouse_id: normalizedWarehouseId }
          : {}),
        ...(normalizedWarehouseKind
          ? { warehouse_kind: normalizedWarehouseKind }
          : {}),
        // LFNLeSpu (BG4): order-service `findAll` — `cancelReturnStageSql` (OR).
        ...(cancelStages ? { cancel_stages: cancelStages } : {}),
        // onXzDc5n: order-service `courierHoldSql` + soat oralig'i.
        ...(courierHold ? { courier_hold: courierHold } : {}),
        // «Limitdan oshganlar»: order-service `applyOrderOverdueFilter`.
        ...(overdueHours
          ? {
              overdue_hours: overdueHours,
              ...(parsedOverdueHolders.holders.length
                ? { overdue_holders: parsedOverdueHolders.holders }
                : {}),
            }
          : {}),
        // «Pul holati»: order-service `cash_handover` (FIFO / SQL).
        ...(cashHandover ? { cash_handover: cashHandover } : {}),
      },
      ...(logistRegionIds ? { logistRegionIds } : {}),
    };
  }

  // fix3 RBAC-03: ilgari faqat JwtAuthGuard — kuryer (va operator/mijoz/
  // investor) har marketning BARCHA buyurtmasini mijoz ma'lumoti bilan
  // varaqlay olardi. UI bu marshrutni ishlatmaydi; market — faqat o'zinikini.
  @Get('market/:marketId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MARKET)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List orders by market ID with pagination' })
  @ApiParam({ name: 'marketId', description: 'Market ID (id)' })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({
    name: 'courier_ids',
    required: false,
    type: String,
    isArray: true,
  })
  @ApiQuery({ name: 'fetch_all', required: false, type: Boolean })
  @ApiQuery({
    name: 'source',
    required: false,
    enum: ['internal', 'external', 'branch'],
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    example: 1,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [10, 25, 50, 100],
    schema: { default: 10 },
  })
  findAllByMarket(
    @Param('marketId') marketId: string,
    @Query('branch_id') branch_id?: string,
    @Query('source') source?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
  ) {
    // A market role may only list its OWN orders — block cross-market reads.
    const roles = this.normalizeRoles(req?.user?.roles);
    if (
      roles.includes(RoleEnum.MARKET) &&
      String(req?.user?.sub ?? '') !== String(marketId)
    ) {
      throw new ForbiddenException(
        "Market boshqa market ma'lumotini so'rashi mumkin emas",
      );
    }
    const pagination = this.parsePaginationQuery(page, limit);

    return this.sendOrderWithFallback(
      { cmd: 'order.find_all_enriched' },
      { cmd: 'order.find_all' },
      {
        query: {
          market_id: marketId,
          branch_id,
          source,
          page: pagination.page,
          limit: pagination.limit,
        },
      },
    ).then(async (response) =>
      // kH2zZsz3: market — kuryer tarifi/ulushi va filial ulushisiz.
      projectOrderPayloadForRoles(
        req?.user?.roles,
        await attachProblemContacts(
          this.problemContacts,
          this.withPaginationMeta(response, pagination),
        ),
      ),
    );
  }

  /**
   * 0d11ewk7 — kuryer tablari badge'i: «Kutilayotgan» (waiting), «Hammasi»
   * (all), «Bekor qilingan» (cancelled) sonlari bitta so'rovda (BeePost
   * `courier/orders/counts` bilan bir xil shakl).
   *
   * Pochtalar ro'yxati GET /orders/courier/orders bilan AYNI yo'l
   * (findAllCourierPostIds), sanash esa order-service'da o'sha findAll
   * so'rovlari bilan — badge va ro'yxat `total`i bir-biridan farq qilmaydi.
   * Faqat COURIER: doira — JWT `sub`, query'dan id olinmaydi.
   */
  /**
   * onXzDc5n — «Kuryerda qolgan jo'natmalar»: kuryer bo'yicha jamlama (faol
   * buyurtmalar soat oraliqlari bilan + kuryerda turgan bekorlar). Ro'yxatning
   * o'zi — `GET /orders?courier_hold=…&courier_id=…`.
   *
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan (2 segment — to'qnashmaydi ham).
   */
  @Get('courier-hold/summary')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...COURIER_HOLD_ROLES)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Couriers holding orders — per-courier hour buckets (onXzDc5n)',
    description:
      'Orders held by a courier (holder COURIER, status on the road / waiting / waiting_customer), hours since ' +
      '`last_handover_at` (handed to the courier: post sent, scan take, courier transfer; NOT reset when the courier ' +
      'accepts the post). Buckets: under_36, near_48 (36–48 h), over_48 (48–72 h), over_72 (≥ 72 h); ' +
      '`cancelled_held` — cancelled parcels still with the courier. Scope from the token: superadmin/admin — all ' +
      '(optional market_id, branch_id, region_id, courier_id); manager — own branch (branch_id / holder_branch_id / ' +
      'home_branch_id, same as GET /orders; optional market_id, courier_id); courier — own; market — own ' +
      '(courier phone hidden). Other roles — 403. Order rows: GET /orders?courier_hold=any|near_48|over_48|over_72.',
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'courier_id', required: false, type: String })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Courier hold summary',
        data: {
          couriers: [
            {
              courier_id: '209',
              courier: {
                id: '209',
                name: 'Aziz',
                phone_number: '+998901234567',
              },
              total: 12,
              under_36: 7,
              near_48: 2,
              over_48: 1,
              over_72: 2,
              oldest_since: '2026-11-23T08:00:00.000Z',
              oldest_hours: 98,
              cancelled_held: 1,
            },
          ],
          totals: {
            couriers: 1,
            total: 12,
            under_36: 7,
            near_48: 2,
            over_48: 1,
            over_72: 2,
            oldest_hours: 98,
            cancelled_held: 1,
          },
          now: '2026-11-27T10:00:00.000Z',
          thresholds: { near_from: 36, deadline: 48, over: 72 },
        },
      },
    },
  })
  async courierHoldSummary(
    @Req() req: { user: JwtUser },
    @Query('market_id') market_id?: string,
    @Query('branch_id') branch_id?: string,
    @Query('region_id') region_id?: string,
    @Query('courier_id') courier_id?: string,
  ) {
    const user = req?.user;
    const roles = this.normalizeRoles(user?.roles);
    if (!canViewCourierHold(roles)) {
      throw new ForbiddenException(COURIER_HOLD_FORBIDDEN_MESSAGE);
    }
    const idParam = (name: string, value?: string): string | undefined => {
      const text = String(value ?? '').trim();
      if (!text) return undefined;
      if (!/^\d{1,19}$/.test(text)) {
        throw new BadRequestException(`${name} noto'g'ri: ${text}`);
      }
      return text;
    };
    const marketId = idParam('market_id', market_id);
    const branchId = idParam('branch_id', branch_id);
    const regionId = idParam('region_id', region_id);
    const courierId = idParam('courier_id', courier_id);
    const sub = String(user?.sub ?? '').trim();
    const isAdmin =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);
    const isManager = !isAdmin && roles.includes(RoleEnum.MANAGER);
    const isCourier =
      !isAdmin && !isManager && roles.includes(RoleEnum.COURIER);
    const isMarket =
      !isAdmin && !isManager && !isCourier && roles.includes(RoleEnum.MARKET);

    const query: Record<string, unknown> = {};
    if (isAdmin) {
      Object.assign(query, {
        ...(marketId ? { market_id: marketId } : {}),
        ...(branchId ? { branch_id: branchId } : {}),
        ...(regionId ? { region_id: regionId } : {}),
        ...(courierId ? { courier_ids: [courierId] } : {}),
      });
    } else if (isManager) {
      // GET /orders bilan bir xil: menejer — o'z filiali (JWT / branch_users).
      const assignment = user ? await this.resolveBranchAssignment(user) : null;
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      Object.assign(query, {
        branch_id: String(assignment.branch_id),
        ...(marketId ? { market_id: marketId } : {}),
        ...(courierId ? { courier_ids: [courierId] } : {}),
      });
    } else if (isCourier) {
      query.courier_ids = [sub];
    } else if (isMarket) {
      if (marketId && marketId !== sub) {
        throw new BadRequestException(
          "Market boshqa market ma'lumotini so'rashi mumkin emas",
        );
      }
      query.market_id = sub;
    } else {
      throw new ForbiddenException(COURIER_HOLD_FORBIDDEN_MESSAGE);
    }

    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.courier_hold.summary' },
      { query },
    )) as { data?: Record<string, unknown> } | null;
    const data = response?.data ?? {};
    const rows = Array.isArray(data.couriers)
      ? (data.couriers as Array<Record<string, unknown>>)
      : [];
    const people = await this.loadCourierHoldNames(
      rows.map((row) => replacementIdText(row.courier_id)).filter(Boolean),
    );
    // Market — kuryer telefoni YO'Q (txZJQiCe: market matnlarida kuryer raqami
    // o'rniga «Elchi mas'ulingiz»).
    const hidePhone = isMarket;
    return successRes(
      {
        ...data,
        couriers: rows.map((row) => {
          const id = replacementIdText(row.courier_id);
          const person = people.get(id);
          return {
            ...row,
            courier: {
              id,
              name: person?.name ?? null,
              phone_number: hidePhone ? null : (person?.phone_number ?? null),
            },
          };
        }),
      },
      200,
      'Courier hold summary',
    );
  }

  /**
   * onXzDc5n: kuryer ismi/telefoni (`identity.courier.find_by_ids`). Xato —
   * bo'sh Map (jamlama ismsiz qaytadi, yiqilmaydi). O'chirilgan kuryer — yo'q.
   */
  private async loadCourierHoldNames(
    ids: string[],
  ): Promise<
    Map<string, { name: string | null; phone_number: string | null }>
  > {
    const byId = new Map<
      string,
      { name: string | null; phone_number: string | null }
    >();
    const unique = [...new Set(ids)].filter((id) => /^\d{1,19}$/.test(id));
    if (!unique.length) return byId;
    try {
      const response = (await this.sendIdentityWithTimeout(
        { cmd: 'identity.courier.find_by_ids' },
        { ids: unique },
      )) as { data?: unknown } | null;
      const users = Array.isArray(response?.data) ? response.data : [];
      for (const raw of users as Array<Record<string, unknown>>) {
        const id = replacementIdText(raw?.id);
        if (!id) continue;
        const text = (value: unknown) =>
          typeof value === 'string' && value.trim() ? value.trim() : null;
        byId.set(id, {
          name: text(raw.name),
          phone_number: text(raw.phone_number),
        });
      }
    } catch (error) {
      this.logger.warn(
        `courier-hold summary: kuryer ismlari olinmadi (${
          error instanceof Error ? error.message : 'unknown error'
        })`,
      );
    }
    return byId;
  }

  @Get('courier/orders/counts')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Courier tab counts (waiting / all / cancelled)',
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Courier order counts',
        data: { waiting: 12, all: 340, cancelled: 3 },
      },
    },
  })
  async courierOrderCounts(@Req() req: { user: JwtUser }) {
    const courierId = String(req?.user?.sub ?? '').trim();
    const postIds = await this.findAllCourierPostIds(req?.user);
    const counts = (await this.sendOrderWithTimeout(
      { cmd: 'order.courier_counts' },
      { courier_id: courierId, post_ids: postIds },
    )) as Partial<Record<'waiting' | 'all' | 'cancelled', unknown>> | null;
    const toCount = (value: unknown) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
    };
    return successRes(
      {
        waiting: toCount(counts?.waiting),
        all: toCount(counts?.all),
        cancelled: toCount(counts?.cancelled),
      },
      200,
      'Courier order counts',
    );
  }

  @Get('courier/orders')
  @Get('courier-orders')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Legacy courier orders list endpoint' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: Order_status,
    isArray: true,
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'startDate',
    required: false,
    type: String,
    description: 'Legacy start date (YYYY-MM-DD or ISO)',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    type: String,
    description: 'Legacy end date (YYYY-MM-DD or ISO)',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    example: 1,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [10, 25, 50, 100],
    schema: { default: 10 },
  })
  @ApiQuery({
    name: 'where_deliver',
    required: false,
    enum: Where_deliver,
    description: 'yKtzKXeM: yetkazish turi; berilmasa hammasi',
  })
  @ApiQuery({
    name: 'scope',
    required: false,
    enum: ['actionable'],
    description:
      "«Tezkor amal»: menejer/filial uchun faqat filialda yoki filial kuryerlarida JISMONAN turgan buyurtmalar (yaratilgan filial — home_branch_id — bo'yicha emas). Kuryerga ta'sir qilmaydi.",
  })
  @ApiQuery({
    name: 'cash_handover',
    required: false,
    enum: CASH_HANDOVER_FILTERS,
    description:
      `${CASH_HANDOVER_QUERY_DOC} Bu ro'yxatda: kuryer — o'z bo'g'ini, menejer / filial — filial bo'g'ini; ` +
      "registrator — 403. «Bekor qilingan» tabida e'tiborsiz (bekor buyurtmada topshiriladigan pul yo'q).",
  })
  async findCourierOrdersLegacy(
    @Query('status') status?: string | string[],
    @Query('search') search?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
    @Query('where_deliver') whereDeliver?: string,
    @Query('scope') scope?: string,
    @Query('cash_handover') cashHandoverQuery?: string,
  ) {
    const pagination = this.parsePaginationQuery(page, limit);
    const statuses = this.parseStatusQuery(status, req?.user?.roles);
    // yKtzKXeM: «Yetkazish: barchasi» — bo'sh qiymat filtrsiz.
    const deliverFilter = this.parseCourierWhereDeliver(whereDeliver);
    // Ega 2026-12-18: «Pul holati» — noto'g'ri qiymat 400 (rol pastda, doira bilan).
    const cashHandoverStage = this.parseCashHandoverStage(cashHandoverQuery);
    const normalizedRoles = this.normalizeRoles(req?.user?.roles);
    const isBranchScopedRequester =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);
    const cancelledTabStatuses = [
      Order_status.CANCELLED,
      Order_status.CANCELLED_SENT,
    ];
    const isCancelledTab =
      Boolean(statuses?.length) &&
      statuses!.every((value) => cancelledTabStatuses.includes(value));
    if (isCancelledTab) {
      const { data, total } = await this.findCourierCancelledRows(
        req?.user,
        {
          search,
          start_day: startDate,
          end_day: endDate,
          where_deliver: deliverFilter,
        },
        pagination.page,
        pagination.limit,
      );
      const legacyData = this.toLegacyShape(data).map((row) =>
        this.normalizeLegacyOrderRow(row),
      );
      const paginationMeta = this.buildPaginationMeta(
        total,
        pagination.page,
        pagination.limit,
      );

      // kH2zZsz3: kuryerning bekor qilinganlar tabi — market tarifisiz.
      return this.withContactsAndRollback(
        req?.user?.roles,
        successRes(
          {
            data: legacyData,
            total,
            page: pagination.page,
            limit: pagination.limit,
            ...paginationMeta,
          },
          200,
          'All my orders',
        ),
        req?.user,
      );
    }

    if (isBranchScopedRequester && req?.user) {
      // Registrator «Pul holati» ni ko'rmaydi (GET /orders bilan bir xil).
      if (
        cashHandoverStage &&
        !normalizedRoles.includes(RoleEnum.MANAGER) &&
        !normalizedRoles.includes(RoleEnum.BRANCH)
      ) {
        throw new ForbiddenException(CASH_HANDOVER_FORBIDDEN_MESSAGE);
      }
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }

      const payload = {
        query: {
          branch_id: String(assignment.branch_id),
          ...(cashHandoverStage
            ? {
                cash_handover: {
                  stage: cashHandoverStage,
                  viewer: {
                    role: 'manager',
                    branch_id: String(assignment.branch_id),
                  },
                },
              }
            : {}),
          // «Tezkor amal»: faqat filialda / filial kuryerlarida JISMONAN
          // turganlar — menejer sota/bekor qila oladiganlari (home_branch_id
          // bo'yicha boshqa filialdagi buyurtma chiqmaydi).
          ...(String(scope ?? '')
            .trim()
            .toLowerCase() === 'actionable'
            ? { branch_physical_only: true }
            : {}),
          status: statuses,
          exclude_statuses: statuses?.length
            ? undefined
            : [
                Order_status.CREATED,
                Order_status.NEW,
                Order_status.RECEIVED,
                Order_status.ON_THE_ROAD,
              ],
          search,
          start_day: startDate,
          end_day: endDate,
          where_deliver: deliverFilter,
          page: pagination.page,
          limit: pagination.limit,
        },
      };
      const result = await this.sendOrderWithFallback(
        { cmd: 'order.find_all_enriched' },
        { cmd: 'order.find_all' },
        payload,
      );
      const rows = this.extractRows(result?.data ?? result);
      const total = Number(result?.total ?? rows.length);
      const currentPage = Number(result?.page ?? pagination.page);
      const currentLimit = Number(result?.limit ?? pagination.limit);
      const legacyData = this.toLegacyShape(rows).map((row) =>
        this.normalizeLegacyOrderRow(row),
      );
      const paginationMeta = this.buildPaginationMeta(
        total,
        currentPage,
        currentLimit,
      );

      // T7: filial doirasi (menejer/filial) — market/operator telefonlarisiz,
      // `problem_contacts` proyeksiyadan OLDIN (kuryer yo'llari bilan bir xil).
      return this.withContactsAndRollback(
        req?.user?.roles,
        successRes(
          {
            data: legacyData,
            total,
            page: currentPage,
            limit: currentLimit,
            ...paginationMeta,
          },
          200,
          'All my orders',
        ),
        req?.user,
      );
    }

    // «Pul holati» — bu yo'lda faqat kuryerning o'z bo'g'ini.
    const requesterId = String(req?.user?.sub ?? '').trim();
    if (
      cashHandoverStage &&
      (!normalizedRoles.includes(RoleEnum.COURIER) || !requesterId)
    ) {
      throw new ForbiddenException(CASH_HANDOVER_FORBIDDEN_MESSAGE);
    }
    const courierPostIds = await this.findAllCourierPostIds(req?.user);
    if (!courierPostIds.length) {
      return successRes(
        {
          data: [],
          total: 0,
          page: pagination.page,
          limit: pagination.limit,
          total_pages: 0,
          totalPages: 0,
        },
        200,
        'All my orders',
      );
    }

    let currentPage = pagination.page;
    let currentLimit = pagination.limit;

    // aLx7Di99: kuryer doirasi — `courierPostOrdersQuery` (badge va /regions
    // raqamlari ham shu ta'rif bilan sanaladi).
    const payload = {
      query: {
        ...courierPostOrdersQuery(courierPostIds, statuses, req?.user?.sub),
        ...(cashHandoverStage
          ? {
              cash_handover: {
                stage: cashHandoverStage,
                viewer: { role: 'courier', id: requesterId },
              },
            }
          : {}),
        search,
        start_day: startDate,
        end_day: endDate,
        where_deliver: deliverFilter,
        page: pagination.page,
        limit: pagination.limit,
      },
    };

    const result = await this.sendOrderWithFallback(
      { cmd: 'order.find_all_enriched' },
      { cmd: 'order.find_all' },
      payload,
    );
    const resultRows = this.extractRows(result?.data ?? result);
    const filteredRows = resultRows.filter((row) =>
      courierPostIds.includes(this.asStr(row?.post_id ?? row?.postId)),
    );
    const total = Number(result?.total ?? filteredRows.length);
    currentPage = Number(result?.page ?? pagination.page);
    currentLimit = Number(result?.limit ?? pagination.limit);

    const legacyData = this.toLegacyShape(filteredRows).map((row) =>
      this.normalizeLegacyOrderRow(row),
    );
    const paginationMeta = this.buildPaginationMeta(
      total,
      currentPage,
      currentLimit,
    );

    // kH2zZsz3: kuryer ro'yxati — market tarifi/filial ulushisiz.
    // T7: `problem_contacts` proyeksiyadan OLDIN.
    return this.withContactsAndRollback(
      req?.user?.roles,
      successRes(
        {
          data: legacyData,
          total,
          page: currentPage,
          limit: currentLimit,
          ...paginationMeta,
        },
        200,
        'All my orders',
      ),
      req?.user,
    );
  }

  /** «Pul holati» qiymati: bo'sh — `''`, noto'g'ri — 400. */
  private parseCashHandoverStage(raw: unknown): string {
    const value =
      typeof raw === 'string' || typeof raw === 'number'
        ? String(raw).trim().toLowerCase()
        : '';
    if (
      value &&
      !(CASH_HANDOVER_FILTERS as readonly string[]).includes(value)
    ) {
      throw new BadRequestException(
        `cash_handover noto'g'ri: ${String(raw as string)} (ruxsat: ${CASH_HANDOVER_FILTERS.join(', ')})`,
      );
    }
    return value;
  }

  /**
   * CU4zfcds — market yangi/bekor ro'yxatlari filtrlari: bo'sh qiymat
   * yuborilmaydi (eski payload bilan AYNI qoladi).
   */
  private marketListFilters(
    search?: string,
    startDay?: string,
    endDay?: string,
  ): { search?: string; start_day?: string; end_day?: string } {
    const out: { search?: string; start_day?: string; end_day?: string } = {};
    if (typeof search === 'string' && search.trim()) {
      out.search = search.trim().slice(0, 100);
    }
    if (typeof startDay === 'string' && startDay.trim()) {
      out.start_day = startDay.trim();
    }
    if (typeof endDay === 'string' && endDay.trim()) {
      out.end_day = endDay.trim();
    }
    return out;
  }

  // fix3 RBAC-03 / CODE-04: ilgari faqat JwtAuthGuard — kuryer har marketning
  // NEW buyurtmalarini ko'rardi. Market esa BARCHA marketlar qatorini (market
  // profili bilan) olardi; endi faqat o'z qatorini.
  @Get('markets/new')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Markets with NEW orders' })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'CU4zfcds: market nomi yoki telefoni bo‘yicha (qism)',
  })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description:
      'CU4zfcds: yaratilgan sana boshi (YYYY-MM-DD, Toshkent kuni; GET /orders bilan bir xil)',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description:
      'CU4zfcds: yaratilgan sana oxiri (YYYY-MM-DD, Toshkent kuni, kun oxirigacha)',
  })
  async findNewMarkets(
    @Req() req?: { user: JwtUser },
    @Query('search') search?: string,
    @Query('start_day') startDay?: string,
    @Query('end_day') endDay?: string,
  ) {
    const roles = req?.user?.roles ?? [];
    const {
      ownMarketId,
      branchId: resolvedBranchId,
      excludeBranchSource,
    } = await this.resolveNewMarketsScope(req?.user);

    const rawResult: unknown = await this.sendOrderWithFallback(
      { cmd: 'order.find_new_markets_enriched' },
      { cmd: 'order.find_new_markets' },
      {
        branch_id: resolvedBranchId,
        exclude_branch_source: excludeBranchSource,
        ...this.marketListFilters(search, startDay, endDay),
      },
    );
    const result =
      ownMarketId === null
        ? rawResult
        : this.filterRowsByMarket(rawResult, ownMarketId);

    // T7 (B3): menejer / filial — market telefonlarisiz; D5NxxpJW: `market`
    // profili tarif/komissiyasiz.
    if (!Array.isArray(result)) {
      return projectOrderPayloadForRoles(roles, result);
    }

    return projectOrderPayloadForRoles(
      roles,
      await this.enrichMarketRows(result as Array<Record<string, any>>),
    );
  }

  /**
   * «Qabul va yaratish» market ro'yxati doirasi — `GET /orders/markets/new` va
   * `GET /orders/intake-progress` uchun BITTA qoida (ikki ekran boshqa son
   * ko'rsatmasin):
   *  - menejer / filial / registrator — o'z filiali (`branch_id`), biriktirilmagan → 400;
   *  - SA/admin va market — boshqa filialda yaratilganlarsiz (`exclude_branch_source`);
   *  - market (SA/admin emas) — faqat o'z qatori (`ownMarketId` = JWT `sub`).
   */
  private async resolveNewMarketsScope(user: JwtUser | undefined): Promise<{
    ownMarketId: string | null;
    branchId: string | undefined;
    excludeBranchSource: boolean;
  }> {
    const normalizedRoles = this.normalizeRoles(user?.roles ?? []);
    const ownMarketId =
      normalizedRoles.includes(RoleEnum.MARKET) &&
      !normalizedRoles.includes(RoleEnum.SUPERADMIN) &&
      !normalizedRoles.includes(RoleEnum.ADMIN)
        ? String(user?.sub ?? '').trim()
        : null;
    const isBranchScopedRequester =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    if (isBranchScopedRequester && user) {
      const assignment = await this.resolveBranchAssignment(user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      return {
        ownMarketId,
        branchId: String(assignment.branch_id),
        excludeBranchSource: false,
      };
    }
    return { ownMarketId, branchId: undefined, excludeBranchSource: true };
  }

  /**
   * wTu14ux7 — «Qabul va yaratish» kunlik hisobi: bugun nechta buyurtma bor va
   * nechtasi qabul qilingan (ega 2026-12-01). Doira `markets/new` bilan AYNI
   * (`resolveNewMarketsScope`); market roli — faqat o'zi (`market_id` query
   * e'tiborsiz). Market profili `markets/new` kabi boyitiladi va rol bo'yicha
   * kesiladi (T7: menejerga market telefoni yo'q; D5NxxpJW: tarifsiz).
   * rW9GHdyU: `start_day` / `end_day` — o'tgan kunlar tarixi.
   *
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan — aks holda 'intake-progress'
   * buyurtma ID'si deb ushlanadi.
   */
  @Get('intake-progress')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      '«Qabul va yaratish» — orders total, received, waiting: today or by day (wTu14ux7, rW9GHdyU)',
    description:
      'Current BUSINESS day (`day_change_time`, xhiXv3w3) unless `start_day` / `end_day` are given. ' +
      '`waiting` = the GET /orders/markets/new list right now, whatever the days ' +
      '(status new, not in a batch, not deleted — any creation date). `received` = orders moved new → received ' +
      'during those business days (receive button, scan, external scan; branch-batch receipts excluded), not deleted ' +
      'and not back in status new; later on the road / sold / cancelled still count. `received_amount` = sum of ' +
      'their `total_price`. `total` = waiting + received. `business_day` — today; `start_day` / `end_day` — the ' +
      'days counted. The orders themselves: GET /orders/markets/:marketId/received (same rule, same count). ' +
      'Scope EXACTLY as GET /orders/markets/new: branch staff (manager / branch / registrator) — own branch; ' +
      'superadmin/admin — all except orders created at a non-HQ branch; market — own only (`market_id` ignored). ' +
      'Optional `market_id` — one market (market page header). `markets[]` rows carry the market profile like ' +
      'markets/new (manager — without phone). Received orders are scoped by the branch that RECEIVED them ' +
      '(not by where the order is now).',
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description:
      'Qabul kuni boshi (YYYY-MM-DD, ish kuni). Berilmasa — bugun; faqat bittasi berilsa — o‘sha bir kun',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description:
      'Qabul kuni oxiri (YYYY-MM-DD, kun oxirigacha; oraliq ≤ 366 kun)',
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Intake progress',
        data: {
          business_day: '2026-12-01',
          start_day: '2026-12-01',
          end_day: '2026-12-01',
          day_start: '2026-11-30T19:00:00.000Z',
          day_end: '2026-12-01T18:59:59.999Z',
          totals: {
            total: 12,
            received: 8,
            waiting: 4,
            received_amount: 1600000,
          },
          markets: [
            {
              market_id: '37',
              total: 10,
              received: 6,
              waiting: 4,
              received_amount: 1200000,
              market: { id: '37', name: 'TEST market' },
            },
            {
              market_id: '16',
              total: 2,
              received: 2,
              waiting: 0,
              received_amount: 400000,
              market: { id: '16', name: 'Boshqa do‘kon' },
            },
          ],
        },
      },
    },
  })
  async getIntakeProgress(
    @Req() req: { user: JwtUser },
    @Query('market_id') marketIdQuery?: string,
    @Query('start_day') startDay?: string,
    @Query('end_day') endDay?: string,
  ) {
    const roles = req?.user?.roles ?? [];
    const { ownMarketId, marketId, scope } = await this.resolveIntakeScope(
      req?.user,
      marketIdQuery,
    );

    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.intake_progress' },
      {
        ...scope,
        ...(marketId ? { market_id: marketId } : {}),
        ...this.marketListFilters(undefined, startDay, endDay),
      },
    )) as Record<string, unknown> | null;
    const data = response ?? {};
    const rows = Array.isArray(data.markets)
      ? (data.markets as Array<Record<string, any>>)
      : [];
    // Market roli — o'z qatoridan boshqasi sizmaydi (order-service ham
    // `market_id` bilan filtrlaydi; bu ikkinchi qavat).
    const scopedRows =
      ownMarketId === null
        ? rows
        : rows.filter((row) => String(row?.market_id ?? '') === ownMarketId);
    const enriched = scopedRows.length
      ? await this.enrichMarketRows(scopedRows)
      : scopedRows;

    return successRes(
      projectOrderPayloadForRoles(roles, { ...data, markets: enriched }),
      200,
      'Intake progress',
    );
  }

  /**
   * `intake-progress` va `markets/:marketId/received` uchun BITTA doira
   * (`resolveNewMarketsScope` + `market_id`): market roli — doim o'zi
   * (so'ralgan `market_id` e'tiborsiz; JWT'da id bo'lmasa 403, fail-closed),
   * boshqalar — so'ralgan market (noto'g'ri id — 400).
   */
  private async resolveIntakeScope(
    user: JwtUser | undefined,
    requestedMarketId?: string,
  ): Promise<{
    ownMarketId: string | null;
    marketId: string | undefined;
    scope: { branch_id?: string; exclude_branch_source: boolean };
  }> {
    const { ownMarketId, branchId, excludeBranchSource } =
      await this.resolveNewMarketsScope(user);
    let marketId: string | undefined;
    if (ownMarketId !== null) {
      if (!ownMarketId) {
        throw new ForbiddenException('Market aniqlanmadi');
      }
      marketId = ownMarketId;
    } else {
      const text = String(requestedMarketId ?? '').trim();
      if (text) {
        if (!/^\d{1,19}$/.test(text)) {
          throw new BadRequestException(`market_id noto'g'ri: ${text}`);
        }
        marketId = text;
      }
    }
    return {
      ownMarketId,
      marketId,
      scope: {
        ...(branchId ? { branch_id: branchId } : {}),
        exclude_branch_source: excludeBranchSource,
      },
    };
  }

  /**
   * rW9GHdyU — market sahifasidagi «Qabul qilingan» tabi: tanlangan ish
   * kunlarida shu marketdan qabul qilingan buyurtmalar (kim, qachon, hozirgi
   * holati). Doira va son `intake-progress` bilan AYNI. Rollar ham bir xil:
   * kuryer, logist, market operatori — 403.
   */
  @Get('markets/:marketId/received')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Orders received from a market on the given business days (rW9GHdyU)',
    description:
      'One row per order moved new → received during `start_day` … `end_day` (BUSINESS days; default — today), ' +
      'latest receipt first. Same rule, scope and count as `received` of GET /orders/intake-progress: ' +
      'branch-batch receipts, deleted orders and orders back in status new are excluded; an order that is already ' +
      'on the road / sold / cancelled stays with its CURRENT status. Branch staff — orders received at own branch; ' +
      'market — own only (`:marketId` ignored). `received_by` — `{ id, name, role }` or null (system). ' +
      '`totals` — the whole period, not the page. 400 — bad day, start after end, more than 366 days.',
  })
  @ApiParam({ name: 'marketId', description: 'Market ID (id)' })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description:
      'Qabul kuni boshi (YYYY-MM-DD, ish kuni). Berilmasa — bugun; faqat bittasi berilsa — o‘sha bir kun',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description:
      'Qabul kuni oxiri (YYYY-MM-DD, kun oxirigacha; oraliq ≤ 366 kun)',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [...INTAKE_RECEIVED_PAGE_LIMITS],
    schema: { default: INTAKE_RECEIVED_DEFAULT_LIMIT },
  })
  @ApiOkResponse({
    schema: {
      example: {
        market_id: '37',
        business_day: '2026-12-01',
        start_day: '2026-12-01',
        end_day: '2026-12-01',
        data: [
          {
            id: '1024',
            order_number: 'EL-101024',
            market_id: '37',
            status: 'on the road',
            display_status: 'on the road',
            returned_to_warehouse_at: null,
            total_price: 200000,
            product_quantity: 1,
            where_deliver: 'center',
            customer: {
              id: '501',
              name: 'TEST mijoz',
              phone_number: '+998901112233',
            },
            district: { id: '12', name: 'TEST tuman' },
            region: { id: '3', name: 'TEST viloyat' },
            received_at: '2026-12-01T05:20:00.000Z',
            received_by: {
              id: '9',
              name: 'TEST registrator',
              role: 'registrator',
            },
          },
        ],
        total: 1,
        page: 1,
        limit: 50,
        totals: { orders: 1, amount: 200000 },
        total_pages: 1,
        has_next: false,
      },
    },
  })
  async findReceivedByMarket(
    @Param('marketId') marketIdParam: string,
    @Req() req: { user: JwtUser },
    @Query('start_day') startDay?: string,
    @Query('end_day') endDay?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const pagination = this.parsePaginationQuery(
      page,
      limit ?? String(INTAKE_RECEIVED_DEFAULT_LIMIT),
      INTAKE_RECEIVED_PAGE_LIMITS,
    );
    const { marketId, scope } = await this.resolveIntakeScope(
      req?.user,
      marketIdParam,
    );
    if (!marketId) {
      throw new BadRequestException("market_id noto'g'ri");
    }
    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.intake_received' },
      {
        ...scope,
        market_id: marketId,
        ...this.marketListFilters(undefined, startDay, endDay),
        page: pagination.page,
        limit: pagination.limit,
      },
    )) as { total?: number } & Record<string, unknown>;
    return projectOrderPayloadForRoles(req?.user?.roles ?? [], {
      ...response,
      ...this.buildPaginationMeta(
        Number(response?.total ?? 0),
        pagination.page,
        pagination.limit,
      ),
    });
  }

  /**
   * Faqat `marketId` qatorlari. Massiv yoki `{data: []}` shakli; tanilmagan
   * shakl — bo'sh massiv (fail-closed: boshqa market qatori sizmasin).
   */
  private filterRowsByMarket(payload: unknown, marketId: string): unknown {
    const keep = (row: unknown) =>
      Boolean(marketId) &&
      this.asStr(
        (row as Record<string, unknown> | null)?.market_id ??
          (row as Record<string, unknown> | null)?.marketId,
      ).trim() === marketId;
    if (Array.isArray(payload)) {
      return payload.filter(keep);
    }
    const body = payload as { data?: unknown } | null;
    if (body && typeof body === 'object' && Array.isArray(body.data)) {
      return { ...body, data: body.data.filter(keep) };
    }
    return [];
  }

  /**
   * BEKOR QILISH SABABLARI STATISTIKASI (PUvKXWVw).
   *
   * Market faqat o'z buyurtmalarini, filial xodimi faqat o'z filialini
   * ko'radi — doira so'rov parametridan EMAS, tokendan olinadi.
   */
  @Get('cancel-reasons/stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER, RoleEnum.MARKET)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Bekor qilish sabablari kesimida statistika',
    description:
      "by_reason — yopiq ro'yxatning HAR sababi ({reason, label, count}, 0 bo'lsa ham; sababi qayd etilmagan eski bekorlar — UNKNOWN); " +
      'group_by berilsa rows — sabab × market/hudud/kuryer. Sana oynasi asl bekor qilish vaqtiga, TOSHKENT kuni bo`yicha ' +
      "(YYYY-MM-DD → 00:00–23:59:59 +05:00) qo'llanadi; javobda applied_range. Rollback qilib sotilgan, qaytarish so'rovi bilan " +
      'marketga qaytgan (bekor qilinmagan) buyurtmalar sanalmaydi; marketga topshirilgan bekorlar (RETURNED_TO_MARKET / CLOSED) sanaladi.',
  })
  @ApiQuery({
    name: 'startDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD (Toshkent kuni boshi), ISO vaqt yoki epoch ms',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    type: String,
    description:
      'YYYY-MM-DD (Toshkent kuni oxiri — kun o`zi kiradi), ISO vaqt yoki epoch ms',
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({
    name: 'group_by',
    required: false,
    enum: ['market', 'region', 'courier'],
  })
  async cancelReasonStats(
    @Req() req: { user: JwtUser },
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('market_id') marketIdQuery?: string,
    @Query('branch_id') branchIdQuery?: string,
    @Query('group_by') groupBy?: string,
  ) {
    const roles = this.normalizeRoles(req?.user?.roles ?? []);
    let marketId = marketIdQuery?.trim() || undefined;
    let branchId = branchIdQuery?.trim() || undefined;
    if (roles.includes(RoleEnum.MARKET)) {
      marketId = String(req.user.sub);
    } else if (
      roles.includes(RoleEnum.MANAGER) &&
      !roles.includes(RoleEnum.SUPERADMIN) &&
      !roles.includes(RoleEnum.ADMIN)
    ) {
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      branchId = String(assignment.branch_id);
    }
    return this.sendOrderWithTimeout(
      { cmd: 'order.analytics.cancel_reasons' },
      {
        startDate,
        endDate,
        market_id: marketId,
        branch_id: branchId,
        group_by: groupBy?.trim() || undefined,
      },
    );
  }

  @Get('markets/cancelled')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Markets with CANCELLED orders' })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'CU4zfcds: market nomi yoki telefoni bo‘yicha (qism)',
  })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description:
      'CU4zfcds: yaratilgan sana boshi (YYYY-MM-DD, Toshkent kuni; GET /orders bilan bir xil)',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description:
      'CU4zfcds: yaratilgan sana oxiri (YYYY-MM-DD, Toshkent kuni, kun oxirigacha)',
  })
  async findCancelledMarkets(
    @Req() req?: { user: JwtUser },
    @Query('search') search?: string,
    @Query('start_day') startDay?: string,
    @Query('end_day') endDay?: string,
  ) {
    const roles = req?.user?.roles ?? [];
    const normalizedRoles = this.normalizeRoles(roles);
    const isMarket = normalizedRoles.includes(RoleEnum.MARKET);
    const isBranchScopedRequester =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    let branchId: string | undefined;
    let holderType: 'HQ' | 'BRANCH' | undefined = 'HQ';
    let excludeBranchSource = false;
    let marketId: string | undefined;

    if (isMarket) {
      if (!req?.user?.sub) {
        throw new BadRequestException('Market aniqlanmadi');
      }
      marketId = String(req.user.sub);
      holderType = undefined;
      excludeBranchSource = false;
    } else if (isBranchScopedRequester && req?.user) {
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      // fix3 C4: HQ registratori — SA/admin bilan AYNI (HQ qo'lidagilar).
      if (!(await this.isHqRegistrator(normalizedRoles, assignment))) {
        branchId = String(assignment.branch_id);
        holderType = 'BRANCH';
      }
      excludeBranchSource = false;
    }

    // T7 (B3): menejer / filial — market telefonlarisiz; D5NxxpJW: `market`
    // profili tarif/komissiyasiz.
    return projectOrderPayloadForRoles(
      roles,
      await this.sendOrderWithTimeout(
        { cmd: 'order.find_cancelled_markets_enriched' },
        {
          market_id: marketId,
          branch_id: branchId,
          holder_type: holderType,
          exclude_branch_source: excludeBranchSource,
          ...this.marketListFilters(search, startDay, endDay),
        },
      ),
    );
  }

  /**
   * «QABUL VA YARATISH → BEKOR QILINGANLAR → TOPSHIRILGAN» (HQ) — «Marketga jo'natish» partiyalari.
   * ⚠️ `@Get(':id')` dan OLDIN (bu yerda 3 va 4 segmentli yo'llar — `markets/:marketId/cancelled` bilan to'qnashmaydi).
   */
  @Get('markets/cancelled/handovers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'HQ cancelled → market handover batches («Topshirilgan» cards)',
    description:
      'One card = one market QR/PIN session at HQ (every POST /orders/markets/:marketId/cancelled/handover of ' +
      'that session — scan = handover): orders sharing market_id + market_handover_at + market_handover_by. ' +
      'Branch single-order handovers ' +
      '(POST /orders/:id/mark-returned-to-market) are NOT included. Newest first. SUPERADMIN, ADMIN and the HQ ' +
      'registrator only (other registrators — 403). `start_day`/`end_day` filter the handover time (Tashkent days). ' +
      'Response: `{ data: [{ id, market_id, market: { id, name, phone_number } | null, handed_at, day ' +
      "(Tashkent YYYY-MM-DD), handed_by: { id, name } | null, method: 'qr'|'pin'|'no_qr'|'manual'|null, " +
      'manual_count, orders_count, total_price_sum }], total, page, limit, totals: { batches, orders, amount } }` ' +
      '(+ pagination meta). `method` — the non-manual method of the batch; `manual_count` — orders confirmed ' +
      'manually (broken label). 503 while the HQ branch id is unknown.',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Market nomi yoki telefoni bo‘yicha (qism)',
  })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description: 'Topshirish sanasi boshi (YYYY-MM-DD, Toshkent kuni)',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description:
      'Topshirish sanasi oxiri (YYYY-MM-DD, Toshkent kuni, kun oxirigacha)',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [...HANDOVER_BATCH_PAGE_LIMITS],
    schema: { default: HANDOVER_BATCH_DEFAULT_LIMIT },
  })
  async findCancelledHandoverBatches(
    @Req() req: { user: JwtUser },
    @Query('search') search?: string,
    @Query('start_day') startDay?: string,
    @Query('end_day') endDay?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    await this.assertHqHandoverViewer(req?.user);
    const pagination = this.parsePaginationQuery(
      page,
      limit ?? String(HANDOVER_BATCH_DEFAULT_LIMIT),
      HANDOVER_BATCH_PAGE_LIMITS,
    );
    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.cancelled_handover_batches.find' },
      {
        ...this.marketListFilters(search, startDay, endDay),
        page: pagination.page,
        limit: pagination.limit,
      },
    )) as { total?: number } & Record<string, unknown>;
    return {
      ...response,
      ...this.buildPaginationMeta(
        Number(response?.total ?? 0),
        pagination.page,
        pagination.limit,
      ),
    };
  }

  @Get('markets/cancelled/handovers/:batchId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'One HQ handover batch with its orders',
    description:
      '`batchId` — the `id` from GET /orders/markets/cancelled/handovers. Response: `{ batch, data, total }` ' +
      '(`batch` — the same card object; `data` — orders like GET /orders rows, with `cancel_return`). ' +
      'Malformed id — 400; unknown or not an HQ batch — 404. Same roles as the list.',
  })
  @ApiParam({
    name: 'batchId',
    description: 'market_id_handedAtMicros_handedBy',
  })
  async findCancelledHandoverBatch(
    @Param('batchId') batchId: string,
    @Req() req: { user: JwtUser },
  ) {
    await this.assertHqHandoverViewer(req?.user);
    const response: unknown = await this.sendOrderWithTimeout(
      { cmd: 'order.cancelled_handover_batches.find_one' },
      { batch_id: String(batchId ?? '').trim() },
    );
    return projectOrderPayloadForRoles(req?.user?.roles ?? [], response);
  }

  /**
   * «Topshirilgan» faqat HQ ko'radi: SA/admin — doim; registrator — faqat HQ filialiniki (FE
   * `canHandoverCancelledToMarket` bilan bir xil). Filial registratori — 403.
   */
  private async assertHqHandoverViewer(user: JwtUser | undefined) {
    const roles = this.normalizeRoles(user?.roles ?? []);
    if (roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN)) {
      return;
    }
    const assignment = user ? await this.resolveBranchAssignment(user) : null;
    if (!(await this.isHqRegistrator(roles, assignment))) {
      throw new ForbiddenException(
        'Topshirilganlar faqat bosh ofis xodimlari uchun (superadmin, admin, bosh ofis registratori)',
      );
    }
  }

  @Get('branch/orders')
  @Get('branch/cancelled')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.BRANCH, RoleEnum.MANAGER, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Branch tomonidan qabul qilingan va hali HQga yuborilmagan canceled orderlar',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: [Order_status.CANCELLED],
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [10, 25, 50, 100],
    schema: { default: 10 },
  })
  async findBranchCancelledOrders(
    @Query('status') status?: string | string[],
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
  ) {
    if (!req?.user) {
      throw new BadRequestException('Foydalanuvchi aniqlanmadi');
    }

    const assignment = await this.resolveBranchAssignment(req.user);
    if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
      throw new BadRequestException('Branch user branchga biriktirilmagan');
    }

    const pagination = this.parsePaginationQuery(page, limit);
    const statuses = this.parseStatusQuery(status);
    if (
      statuses?.length &&
      !statuses.every((value) => value === Order_status.CANCELLED)
    ) {
      throw new BadRequestException(
        'Branch canceled orders endpoint faqat cancelled status uchun',
      );
    }
    const payload = {
      query: {
        branch_id: String(assignment.branch_id),
        status: [Order_status.CANCELLED],
        holder_type: 'BRANCH',
        canceled_post_unassigned: true,
        page: pagination.page,
        limit: pagination.limit,
      },
    };

    return this.sendOrderWithFallback(
      { cmd: 'order.find_all_enriched' },
      { cmd: 'order.find_all' },
      payload,
    ).then((response) =>
      // T7 (B3): menejer / filial — market va operator telefonlarisiz;
      // D5NxxpJW: market tarifisiz (GET /orders bilan bir xil).
      projectOrderPayloadForRoles(
        req.user.roles,
        this.toManagerCancelledTabResponse(
          this.withPaginationMeta(response, pagination),
        ),
      ),
    );
  }

  // fix3 RBAC-03 / CODE-04: kuryer, operator, mijoz va investor endi kira
  // olmaydi (ilgari har marketning NEW buyurtmalarini mijoz PII bilan olardi).
  // (nCAFnqIe) MARKET_OPERATOR — faqat o'zi biriktirilgan market (identity
  // `user.market_id`); boshqa market id si yoki biriktirilmagan — 403.
  @Get('markets/:marketId/new')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'NEW orders by market id',
    description:
      "(nCAFnqIe) MARKET_OPERATOR — faqat o'zi biriktirilgan market (`:marketId` = operator marketi); " +
      'boshqa market yoki marketga biriktirilmagan operator — 403. Javob market roli bilan bir xil ' +
      "(kuryer tarifi/ulushi va filial ulushisiz, HQ dan boshqa filialda yaratilgan `source='branch'` buyurtmalarsiz).",
  })
  @ApiParam({ name: 'marketId', description: 'Market ID (id)' })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description:
      'CU4zfcds: mijoz ismi/telefoni yoki «EL-…» buyurtma raqami (GET /orders bilan bir xil)',
  })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description:
      'CU4zfcds: yaratilgan sana boshi (YYYY-MM-DD, Toshkent kuni; GET /orders bilan bir xil)',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description:
      'CU4zfcds: yaratilgan sana oxiri (YYYY-MM-DD, Toshkent kuni, kun oxirigacha)',
  })
  async findNewOrdersByMarket(
    @Param('marketId') marketId: string,
    @Req() req?: { user: JwtUser },
    @Query('search') search?: string,
    @Query('start_day') startDay?: string,
    @Query('end_day') endDay?: string,
  ) {
    const roles = req?.user?.roles ?? [];
    const normalizedRoles = this.normalizeRoles(roles);
    if (
      normalizedRoles.includes(RoleEnum.MARKET) &&
      String(req?.user?.sub ?? '') !== String(marketId)
    ) {
      throw new ForbiddenException(
        "Market boshqa market ma'lumotini so'rashi mumkin emas",
      );
    }
    if (
      normalizedRoles.includes(RoleEnum.MARKET_OPERATOR) &&
      !normalizedRoles.includes(RoleEnum.MARKET) &&
      !normalizedRoles.includes(RoleEnum.SUPERADMIN) &&
      !normalizedRoles.includes(RoleEnum.ADMIN)
    ) {
      // (nCAFnqIe) operator doirasi SERVER tomonda aniqlanadi —
      // `:marketId` uning faol marketlaridan biri bo'lishi shart.
      const scope = await this.operatorMarketScope(req?.user as JwtUser);
      if (!scope.active.length) {
        throw new ForbiddenException(
          'Operator hech qaysi marketga biriktirilmagan',
        );
      }
      if (!isOperatorMarket(scope, marketId)) {
        throw new ForbiddenException(
          "Market operatori boshqa market ma'lumotini so'rashi mumkin emas",
        );
      }
    }
    const isBranchScopedRequester =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    let resolvedBranchId: string | undefined;
    let excludeBranchSource = false;

    if (isBranchScopedRequester && req?.user) {
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      resolvedBranchId = String(assignment.branch_id);
    } else {
      excludeBranchSource = true;
    }

    const payload = {
      market_id: marketId,
      branch_id: resolvedBranchId,
      exclude_branch_source: excludeBranchSource,
      ...this.marketListFilters(search, startDay, endDay),
    };

    const response: unknown = await this.sendOrderWithFallback(
      { cmd: 'order.find_new_by_market_enriched' },
      { cmd: 'order.find_new_by_market' },
      payload,
    );
    // kH2zZsz3: market — kuryer tarifi/ulushi va filial ulushisiz.
    // T7: yorliq chop etish ro'yxati — `problem_contacts` proyeksiyadan OLDIN.
    return projectOrderPayloadForRoles(
      roles,
      await attachProblemContacts(this.problemContacts, response),
    );
  }

  @Get('markets/:marketId/cancelled')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'CANCELLED orders by market id',
    description:
      'Default (no `stage`): cancelled orders ready for handover — HQ-held (SA/admin, HQ registrator, market) or held ' +
      "by the requester's branch (branch staff). " +
      "M0EPcJVf (BG3): MARKET role may pass `stage` to see ALL stages of its own cancellations (tabs «HQ'da», " +
      "«Yo'lda», «Olganlarim»): any of `courier,in_transit,branch,hq,market` (comma list). With `stage`, HQ/branch " +
      'pinning is dropped (still only this market). `start_day`/`end_day` (YYYY-MM-DD, Tashkent day) filter ONLY the ' +
      '`market` stage by handover time (`market_handover_at`, legacy: `last_handover_at`). Unknown stage — 400. ' +
      'For other roles `stage`/`start_day`/`end_day` are ignored (handover list unchanged). Rows carry `return_stage` ' +
      'and `cancel_return` (see GET /orders). Response `{ data, total, truncated? }` (max 5000 rows). ' +
      'VkKDSNNn: the default handover list (and the cancelled-markets summary) EXCLUDES Central-warehouse orders ' +
      '(`fulfillment_source=WAREHOUSE` with home branch = HQ) — they return to central stock, not to the market ' +
      '(handover → 409 `WAREHOUSE_ORDER_RETURNS_TO_STOCK`). While the HQ branch id is unknown, all WAREHOUSE orders ' +
      'are excluded.',
  })
  @ApiParam({ name: 'marketId', description: 'Market ID (id)' })
  @ApiQuery({
    name: 'stage',
    required: false,
    type: String,
    description: `MARKET role only. Comma list of: ${CANCEL_RETURN_STAGES.join(', ')}`,
  })
  @ApiQuery({
    name: 'start_day',
    required: false,
    type: String,
    description: 'MARKET + stage=market: handover date from (YYYY-MM-DD)',
  })
  @ApiQuery({
    name: 'end_day',
    required: false,
    type: String,
    description: 'MARKET + stage=market: handover date to (YYYY-MM-DD)',
  })
  async findCancelledOrdersByMarket(
    @Param('marketId') marketId: string,
    @Req() req?: { user: JwtUser },
    @Query('stage') stage?: string | string[],
    @Query('start_day') start_day?: string,
    @Query('end_day') end_day?: string,
  ) {
    const roles = req?.user?.roles ?? [];
    const normalizedRoles = this.normalizeRoles(roles);
    const isMarket = normalizedRoles.includes(RoleEnum.MARKET);
    const parsedStages = parseCancelReturnStages(stage);
    if (parsedStages.invalid.length) {
      throw new BadRequestException(
        `stage noto'g'ri: ${parsedStages.invalid.join(', ')} (ruxsat: ${CANCEL_RETURN_STAGES.join(', ')})`,
      );
    }
    const isBranchScopedRequester =
      normalizedRoles.includes(RoleEnum.BRANCH) ||
      normalizedRoles.includes(RoleEnum.MANAGER) ||
      normalizedRoles.includes(RoleEnum.REGISTRATOR);

    let branchId: string | undefined;
    let holderType: 'HQ' | 'BRANCH' | undefined = 'HQ';
    let excludeBranchSource = false;

    if (isMarket) {
      if (!req?.user?.sub || String(req.user.sub) !== String(marketId)) {
        throw new ForbiddenException(
          'Market faqat o‘zining canceled orderlarini ko‘ra oladi',
        );
      }
      excludeBranchSource = false;
    } else if (isBranchScopedRequester && req?.user) {
      const assignment = await this.resolveBranchAssignment(req.user);
      if (!this.isBranchStaffAssignment(assignment) || !assignment?.branch_id) {
        throw new BadRequestException('Branch user branchga biriktirilmagan');
      }
      // fix3 C4: HQ registratori — SA/admin bilan AYNI (HQ qo'lidagilar).
      if (!(await this.isHqRegistrator(normalizedRoles, assignment))) {
        branchId = String(assignment.branch_id);
        holderType = 'BRANCH';
      }
      excludeBranchSource = false;
    }

    // M0EPcJVf (BG3): market o'z bekorlarining HAMMA bosqichini ko'radi —
    // `stage` berilsa HQ qotirmasi olinadi (doira baribir faqat o'z marketi,
    // yuqorida tekshirildi). Boshqa rollar uchun topshirish ro'yxati o'zgarmaydi.
    const marketStages = isMarket ? parsedStages.stages : null;
    const response: unknown = await this.sendOrderWithTimeout(
      { cmd: 'order.find_cancelled_by_market_enriched' },
      {
        market_id: marketId,
        branch_id: marketStages ? undefined : branchId,
        holder_type: marketStages ? undefined : holderType,
        exclude_branch_source: excludeBranchSource,
        ...(marketStages
          ? {
              stages: marketStages,
              start_day: start_day?.trim() || undefined,
              end_day: end_day?.trim() || undefined,
            }
          : {}),
      },
    );
    // kH2zZsz3: market — kuryer tarifi/ulushi va filial ulushisiz.
    // T7: yorliq chop etish ro'yxati — `problem_contacts` proyeksiyadan OLDIN.
    return projectOrderPayloadForRoles(
      roles,
      await attachProblemContacts(this.problemContacts, response),
    );
  }

  @Post('markets/:marketId/cancelled/qr')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Market canceled order handover uchun 2 daqiqalik QR olish',
    description:
      "Javob: `{ market_id, qr_token: 'MCR-…', qr_expires_at, qr_ttl_seconds: 120, pin: '042917', pin_expires_at, pin_max_attempts: 5 }`. " +
      'zkRab9M2 (BG6): `pin` — QR yonida ko‘rsatiladigan 6 xonali kod; xodim QR o‘rniga uni `POST /scan/market-cancelled { market_id, pin }` bilan yozadi. ' +
      'Bazada faqat xeshi; muddat QR bilan bir xil. Yangi QR eski QR va kodni yaroqsiz qiladi.',
  })
  @ApiParam({ name: 'marketId', description: 'Market ID (id)' })
  async createCancelledMarketHandoverQr(
    @Param('marketId') marketId: string,
    @Req() req: { user: JwtUser },
  ) {
    if (String(req.user.sub) !== String(marketId)) {
      throw new ForbiddenException('Market faqat o‘zi uchun QR yarata oladi');
    }

    return this.sendOrderWithTimeout(
      { cmd: 'order.market_cancelled_handover.create_qr' },
      {
        market_id: marketId,
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
    );
  }

  @Post('markets/:marketId/cancelled/handover')
  // R6R8BLGA: SKAN = TOPSHIRISH (2026-11-15) — har skanerlangan buyurtma alohida POST, HQ bitta IP: yuqoriroq
  // per-IP skaner limiti (aks holda tez skanerlashda 61-skan 429).
  @Throttle(SCAN_THROTTLE)
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Selected CANCELLED orderlarni QR ruxsati bilan marketga topshirish',
    description:
      'All-or-nothing. Scan = handover (2026-11-15): one market QR/PIN authorization (`MHA-…`, lifetime by order count: 10 min + 20 s per order, min 10 min, max 1 h) may be ' +
      'used MANY times — the staff page sends `order_ids: [id]` for each scanned parcel; parallel calls queue on ' +
      "the session row lock. Every call of one session is written with the session's FIRST handover time " +
      '(`market_handover_at`), so all of them form ONE «Topshirilgan» batch; the real time is in ' +
      '`last_handover_at` and tracking. VkKDSNNn: a Central-warehouse order (`fulfillment_source=WAREHOUSE`, home branch = HQ) is ' +
      'never handed to the market — 409 `{ code: "WAREHOUSE_ORDER_RETURNS_TO_STOCK", data: { details: { order_ids: ' +
      '[...] } } }` lists the offending ids (deselect them and retry). HQ branch id unknown while the selection ' +
      'contains a WAREHOUSE order — 503. ' +
      'Selection (2026-12-08): staff may also tick orders in the list and send them in one call with `selected: true` ' +
      '(same QR/PIN authorization, trace only). SUPERADMIN may hand over WITHOUT a market QR/PIN by sending ' +
      '`admin_override: { reason, comment? }` (closed list; `other` needs a comment ≥5 chars) — method `admin`; ' +
      'other roles get 403.',
  })
  @ApiParam({ name: 'marketId', description: 'Market ID (id)' })
  @ApiBody({ type: HandoverCancelledOrdersToMarketRequestDto })
  handoverCancelledOrdersToMarket(
    @Param('marketId') marketId: string,
    @Body() dto: HandoverCancelledOrdersToMarketRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendOrderWithTimeout(
      { cmd: 'order.market_cancelled_handover.complete' },
      {
        market_id: marketId,
        order_ids: dto.order_ids,
        authorization_token: dto.authorization_token,
        manual_overrides: dto.manual_overrides,
        ...(dto.selected === true ? { selected: true } : {}),
        ...(dto.admin_override
          ? {
              admin_override: {
                reason: dto.admin_override.reason,
                comment: dto.admin_override.comment,
              },
            }
          : {}),
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
    );
  }

  /**
   * (lQjt6sKP) ALMASHTIRISH (kafolat-swap) — buyurtma yaratish formasida
   * eski (YETKAZILGAN) buyurtmani tanlash. Market — faqat o'z buyurtmalari;
   * market operatori — o'z marketi (identity `user.market_id`, query
   * `market_id` e'tiborsiz; BeePost OPERATOR kabi); boshqa yaratuvchi rollar
   * `market_id` beradi (POST /orders bilan AYNI doira). `q`: 1–6 raqam —
   * buyurtma ID; telefon — shu marketdagi mijoz; boshqa matn — izoh yoki
   * mahsulot nomi.
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan.
   */
  @Get('replaceable')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Almashtirishga tanlanadigan (yetkazilgan) buyurtmalar',
    description:
      "Yangi buyurtmani shu ro'yxatdagi eski buyurtma o'rniga yaratish uchun (`POST /orders` → `replaced_order_id`). " +
      'Faqat sold/paid/partly_paid va hali almashtirilmagan buyurtmalar. Har qatorda mijoz, mahsulotlar, narx, izoh.',
  })
  @ApiQuery({ name: 'market_id', required: false, example: '3' })
  @ApiQuery({ name: 'customer_id', required: false, example: '120' })
  @ApiQuery({ name: 'q', required: false, example: '901234567' })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  async listReplaceableOrders(
    @Query('market_id') marketIdRaw: string | undefined,
    @Query('customer_id') customerIdRaw: string | undefined,
    @Query('q') qRaw: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: { user: JwtUser },
  ) {
    const roles = this.normalizeRoles(req.user.roles);
    let marketId: string;
    if (roles.includes(RoleEnum.MARKET)) {
      marketId = String(req.user.sub);
    } else if (roles.includes(RoleEnum.MARKET_OPERATOR)) {
      // Operator marketi — `POST /orders` dagi kabi a'zoliklaridan (yaratish
      // formasi `replaced_order_id` ni shu market buyurtmalaridan oladi):
      // bitta faol market — o'sha (query e'tiborsiz), 2+ — `market_id` shart.
      const operatorProfile = await this.sendIdentityWithTimeout(
        { cmd: 'identity.user.find_by_id' },
        { id: req.user.sub },
      ).catch(() => null);
      const pick = pickOperatorMarket(
        operatorMarketScopeFromProfile(operatorProfile),
        marketIdRaw,
        { ignoreRequestedWhenSingle: true },
      );
      if (!pick.ok) {
        if (pick.reason === 'foreign') {
          throw new ForbiddenException(OPERATOR_MARKET_FOREIGN_MESSAGE);
        }
        throw new BadRequestException(
          pick.reason === 'unassigned'
            ? 'Operator hech qaysi marketga biriktirilmagan'
            : OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
        );
      }
      marketId = pick.marketId;
    } else {
      marketId = String(marketIdRaw ?? '').trim();
    }
    if (!/^\d{1,18}$/.test(marketId)) {
      throw new BadRequestException(
        'market_id majburiy — almashtirish faqat shu market buyurtmalari ichidan',
      );
    }
    const customerId = String(customerIdRaw ?? '').trim();
    if (customerId && !/^\d{1,18}$/.test(customerId)) {
      throw new BadRequestException("customer_id noto'g'ri");
    }
    const q = typeof qRaw === 'string' ? qRaw.trim().slice(0, 100) : '';
    let customerIds: string[] | undefined;
    let textQuery: string | undefined = q || undefined;
    if (q && !/^\d{1,6}$/.test(q) && parseUzPhoneSearch(q)) {
      // Telefon — mijozni identity'dan topib, shu market buyurtmalarida
      // (order-service `market_id` filtri) qidiramiz.
      const found = (await this.sendIdentityWithTimeout(
        { cmd: 'identity.customer.search' },
        { search: q, limit: 50 },
      )) as { data?: Array<{ id?: unknown }> } | null;
      customerIds = (Array.isArray(found?.data) ? found.data : [])
        .map((row) => replacementIdText(row?.id))
        .filter((id) => /^\d{1,18}$/.test(id));
      textQuery = undefined;
    }
    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.replaceable' },
      {
        market_id: marketId,
        ...(customerId ? { customer_id: customerId } : {}),
        ...(customerIds ? { customer_ids: customerIds } : {}),
        ...(textQuery ? { q: textQuery } : {}),
        page: Number(page) || 1,
        limit: Number(limit) || 20,
      },
    )) as {
      data?: { items?: Array<Record<string, unknown>> };
    } | null;
    // Ega 2026-12-07: sotilgan buyurtma holati kuryer / filial xodimiga `sold`.
    return maskMarketPaymentStatus(
      roles,
      await this.attachReplacementCustomers(response),
    );
  }

  /**
   * (lQjt6sKP) Almashtirishga tanlangan ESKI buyurtmalar — mahsuloti
   * mijozdan qaytarib olinadi. `state`: awaiting_old_pickup | old_collected |
   * old_returned. Market — faqat o'zinikilar.
   * ⚠️ `@Get(':id')` dan OLDIN e'lon qilingan.
   */
  @Get('replacement/returns')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MARKET)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Almashtirish qaytarmalari (eski mahsulot qaytariladigan buyurtmalar)',
  })
  @ApiQuery({ name: 'market_id', required: false, example: '3' })
  @ApiQuery({
    name: 'state',
    required: false,
    enum: ['awaiting_old_pickup', 'old_collected', 'old_returned'],
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  async listReplacementReturns(
    @Query('market_id') marketIdRaw: string | undefined,
    @Query('state') state: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: { user: JwtUser },
  ) {
    const roles = this.normalizeRoles(req.user.roles);
    const marketId = roles.includes(RoleEnum.MARKET)
      ? String(req.user.sub)
      : String(marketIdRaw ?? '').trim();
    if (marketId && !/^\d{1,18}$/.test(marketId)) {
      throw new BadRequestException("market_id noto'g'ri");
    }
    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.replacement.returns' },
      {
        ...(marketId ? { market_id: marketId } : {}),
        ...(state ? { state } : {}),
        page: Number(page) || 1,
        limit: Number(limit) || 20,
      },
    )) as {
      data?: { items?: Array<Record<string, unknown>> };
    } | null;
    // Ega 2026-12-07: sotilgan buyurtma holati kuryer / filial xodimiga `sold`.
    return maskMarketPaymentStatus(
      roles,
      await this.attachReplacementCustomers(response),
    );
  }

  /** (lQjt6sKP) Qatorlarga mijoz ismi/telefoni (identity, bitta so'rov). */
  private async attachReplacementCustomers<
    T extends { data?: { items?: Array<Record<string, unknown>> } } | null,
  >(response: T): Promise<T> {
    const items = response?.data?.items;
    if (!Array.isArray(items) || !items.length) return response;
    const ids = [
      ...new Set(
        items
          .map((row) => replacementIdText(row.customer_id))
          .filter((id) => /^\d{1,18}$/.test(id)),
      ),
    ];
    if (!ids.length) return response;
    const customers = (await this.sendIdentityWithTimeout(
      { cmd: 'identity.customer.find_by_ids' },
      { ids },
    ).catch(() => null)) as {
      data?: Array<{
        id?: unknown;
        name?: string | null;
        phone_number?: string | null;
      }>;
    } | null;
    const byId = new Map(
      (Array.isArray(customers?.data) ? customers.data : []).map((c) => [
        replacementIdText(c?.id),
        { name: c?.name ?? null, phone_number: c?.phone_number ?? null },
      ]),
    );
    for (const row of items) {
      const customerId = replacementIdText(row.customer_id);
      const c = byId.get(customerId);
      row.customer = c
        ? { id: customerId, ...c }
        : { id: customerId, name: null, phone_number: null };
    }
    await this.attachReplacementProductNames(items);
    return response;
  }

  /**
   * Almashtirish qatorlari mahsulotlari: `order_items.product_name` katalog
   * mahsulotida bo'sh (faqat `product_id`) — nom katalogdan BITTA
   * `catalog.product.find_by_ids` bilan to'ldiriladi (BeePost kabi qatorda
   * mahsulot nomi ko'rinsin: bir xil mahsulotli buyurtmalarni ajratish uchun).
   * Katalog javob bermasa — nomlar bo'sh qoladi (fail-open, faqat yorliq).
   */
  private async attachReplacementProductNames(
    rows: Array<Record<string, unknown>>,
  ): Promise<void> {
    type ItemRow = { product_id?: unknown; product_name?: unknown };
    const lines = rows.flatMap((row) =>
      Array.isArray(row.items) ? (row.items as ItemRow[]) : [],
    );
    const ids = [
      ...new Set(
        lines
          .filter((item) => !this.asStr(item?.product_name).trim())
          .map((item) => replacementIdText(item?.product_id))
          .filter((id) => /^\d{1,18}$/.test(id)),
      ),
    ];
    if (!ids.length || !this.catalogClient) return;
    const products = await firstValueFrom(
      this.catalogClient
        .send<unknown>({ cmd: 'catalog.product.find_by_ids' }, { ids })
        .pipe(timeout(3000)),
    ).catch(() => null);
    const nameById = new Map(
      this.extractRows(products).map((product) => [
        replacementIdText(product?.id),
        this.asStr(product?.name).trim(),
      ]),
    );
    for (const item of lines) {
      if (this.asStr(item?.product_name).trim()) continue;
      const name = nameById.get(replacementIdText(item?.product_id));
      if (name) item.product_name = name;
    }
  }

  /**
   * ⚠️ `@Get(':id')` dan OLDIN (PINtZcLj): Nest/Express marshrutni e'lon
   * tartibida moslaydi — ilgari `GET /orders/extra-cost-approvals`
   * buyurtma-ID handleriga tushib 400 ("ID qiymatlari raqam ko'rinishida
   * bo'lishi kerak") qaytarardi: market kuryerning qo'shimcha xarajat
   * so'rovini hech qachon ko'rmas, buyurtma 202 holatida muzlab qolardi.
   */
  @Get('extra-cost-approvals')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.MARKET,
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    // (6QLF7nst) faqat O'QISH: o'zi biriktirilgan market so'rovlari.
    // Tasdiqlash/rad etish (`:id/approve|reject`) operatorga YOPIQ.
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List extra cost approval requests',
    description:
      '(0Ngp09FG) Har bir so\'rovda `order_number` ("EL-…", mijozga ko\'rinadigan raqam) va ' +
      "`requested_by: { id, name }` (so'rovchi ismi; identity javob bermasa `name: null`). " +
      'Eski maydonlar (`order_id`, `requested_by_user_id`, `requested_by_role`) o`zgarmagan. ' +
      "(6QLF7nst) MARKET_OPERATOR — faqat o'qish, faqat o'zi biriktirilgan market so'rovlari " +
      "(marketga biriktirilmagan bo'lsa 403); approve/reject operatorga 403. " +
      "(hwTkXsGi) Yangi holatlar: `void` (market qaror qilmagan, so'rov yopildi) va " +
      '`reversed` (tasdiqlangan xarajat orqaga qaytarishda teskari yozildi); sababi va ' +
      'vaqti — `closed_reason`, `closed_at` (boshqa holatlarda null). Approve/reject: ' +
      "yakunlangan so'rovga 409 «Bu so'rov allaqachon yakunlangan[ — sabab]» (ilgari 400).",
  })
  @ApiQuery({
    name: 'status',
    required: false,
    example: 'pending',
    // (hwTkXsGi) void — market qaror qilmagan, so'rov yopildi (closed_reason);
    // reversed — tasdiqlangan xarajat buyurtma orqaga qaytarilganda teskari yozildi.
    enum: ['pending', 'approved', 'rejected', 'void', 'reversed'],
  })
  @ApiQuery({
    name: 'auto_approved',
    required: false,
    example: 'true',
    description:
      "(1tnpaIqd) true — faqat muddat o'tib AVTOMATIK tasdiqlanganlar (e'tiroz/rollback uchun alohida filtr)",
  })
  async listExtraCostApprovals(
    @Query('status') status: string | undefined,
    @Req() req: { user: JwtUser },
    @Query('auto_approved') autoApproved?: string,
  ) {
    const roles = this.normalizeRoles(req.user.roles);
    // (6QLF7nst) operator marketi SERVER tomonda (a'zoliklaridan), so'rovdan
    // olinmaydi. Market/SA/admin uchun o'zgarishsiz.
    let operatorScope: { market_id: string } | { market_ids: string[] } | null =
      null;
    if (
      roles.includes(RoleEnum.MARKET_OPERATOR) &&
      !roles.includes(RoleEnum.MARKET) &&
      !roles.includes(RoleEnum.SUPERADMIN) &&
      !roles.includes(RoleEnum.ADMIN)
    ) {
      operatorScope = await this.operatorReadScope(
        req.user,
        'Operator hech qaysi marketga biriktirilmagan',
      );
    }
    const response: unknown = await this.sendOrderWithTimeout(
      { cmd: 'order.extra_cost_approval.list' },
      {
        status,
        auto_approved:
          autoApproved === 'true'
            ? true
            : autoApproved === 'false'
              ? false
              : undefined,
        requester: {
          id: req.user.sub,
          roles,
          ...(operatorScope ?? {}),
        },
      },
    );
    return response;
  }

  /**
   * (GykuOz8f) Ko'rish doirasi uchun so'rovchi — FAQAT tokendan: `id`, rollar,
   * JWT `branch_id` (menejer filiali); market operatori — biriktirilgan
   * market identity'dan (so'rovdagi id'ga ishonilmaydi), biriktirilmagan —
   * 403.
   */
  private async extraCostPageRequester(user: JwtUser) {
    const roles = this.normalizeRoles(user?.roles);
    let operatorScope: { market_id: string } | { market_ids: string[] } | null =
      null;
    if (
      roles.includes(RoleEnum.MARKET_OPERATOR) &&
      !roles.includes(RoleEnum.MARKET)
    ) {
      operatorScope = await this.operatorReadScope(
        user,
        'Operator hech qaysi marketga biriktirilmagan',
      );
    }
    return {
      id: user.sub,
      roles,
      branch_id: user.branch_id ? String(user.branch_id) : null,
      ...(operatorScope ?? {}),
    };
  }

  /**
   * (GykuOz8f) «Qo'shimcha xarajatli buyurtmalar» sahifasi. ⚠️ `@Get(':id')`
   * dan OLDIN (PINtZcLj). Mavjud `GET /orders/extra-cost-approvals`
   * (market dashboard) o'zgarmagan.
   */
  @Get('extra-costs')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.COURIER,
    RoleEnum.MANAGER,
    RoleEnum.MARKET,
    // Faqat o'qish (tasdiqlash/rad etish — `extra-cost-approvals/:id/*`, operatorga yopiq).
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Extra-cost orders page (courier, branch manager, market)',
    description:
      "(GykuOz8f) Qo'shimcha xarajatli buyurtmalar — haqiqiy sahifalash, eng yangisi tepada. " +
      "Ko'rish doirasi tokendan: kuryer — o'z so'rovlari; menejer — o'z filiali kuryerlarining " +
      "so'rovlari (so'rov paytidagi filial) va o'zi yozganlari; market — o'z marketi; " +
      "market operatori — biriktirilgan marketi, faqat o'qish (biriktirilmagan — 403). " +
      'Admin / superadmin — 403. Tablar: `all` — hammasi (tasdiqsiz yozilgan va teskari ' +
      'qaytarilgan ham), `pending` — market qaror qilmagan, `approved` — tasdiqlangan, ' +
      'avtomatik tasdiqlangan va tasdiqsiz yozilgan (`immediate: true`), `cancelled` — ' +
      'rad etilgan (`rejected`) va yopilgan (`void`). Javob: `data.items` (so`rov maydonlari + ' +
      '`immediate`, `order_status`, `customer {name, phone}`, `market {id, name}`, `proof_count`, ' +
      '`reject_reason_label`), `total` (tanlangan tab), `page`, `limit`, sahifalash meta, ' +
      '`counts {all, pending, approved, cancelled}`. Isbot fayli — ' +
      '`GET /orders/extra-costs/:id/proofs/:index`.',
  })
  @ApiQuery({
    name: 'tab',
    required: false,
    enum: ['all', 'pending', 'approved', 'cancelled'],
    example: 'all',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    example: 1,
    schema: { default: 1, minimum: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    enum: [10, 25, 50, 100],
    schema: { default: 10 },
  })
  async pageExtraCosts(
    @Req() req: { user: JwtUser },
    @Query('tab') tab?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const normalizedTab =
      String(tab ?? '')
        .trim()
        .toLowerCase() || 'all';
    if (!['all', 'pending', 'approved', 'cancelled'].includes(normalizedTab)) {
      throw new BadRequestException("Noto'g'ri tab");
    }
    const pagination = this.parsePaginationQuery(page, limit);
    const requester = await this.extraCostPageRequester(req.user);
    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.extra_cost.page' },
      {
        tab: normalizedTab,
        page: pagination.page,
        limit: pagination.limit,
        requester,
      },
    )) as { data?: Record<string, unknown> } & Record<string, unknown>;
    const data: Record<string, unknown> =
      response?.data && typeof response.data === 'object' ? response.data : {};
    const total = Number(data.total ?? 0);
    // Ega 2026-12-07: `items[].order_status` — kuryer / menejerga `sold`.
    return maskMarketPaymentStatus(req?.user?.roles, {
      ...response,
      data: {
        ...data,
        ...this.buildPaginationMeta(
          total,
          Number(data.page ?? pagination.page),
          Number(data.limit ?? pagination.limit),
        ),
      },
    });
  }

  /**
   * (GykuOz8f) So'rov isboti (rasm / video) baytlari — ro'yxat bilan AYNI
   * ko'rish qoidasi (order-service): ko'rinmaydigan so'rov yoki oraliqdan
   * tashqari raqam — 404. Kutilayotgan / rad etilgan / yopilgan so'rov
   * isboti ham va market operatori uchun ham ochiladi (`files/:key/content`
   * ular uchun 403 berardi). Sarlavhalar `files/:key/content` bilan bir xil.
   */
  @Get('extra-costs/:id/proofs/:index')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.COURIER,
    RoleEnum.MANAGER,
    RoleEnum.MARKET,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Extra-cost request proof file bytes',
    description:
      '(GykuOz8f) `GET /orders/extra-costs` qatoridagi isbot (`proof_count` ta, 0 dan). ' +
      "Ko'rinmaydigan so'rov — 404 «So'rov topilmadi», raqam oraliqdan tashqari — 404. " +
      'Javob — fayl baytlari (`Content-Type` fayl turi, `Cache-Control: private, max-age=300`).',
  })
  @ApiParam({ name: 'id', description: "So'rov id" })
  @ApiParam({ name: 'index', description: 'Isbot raqami (0 dan)' })
  @ApiOkResponse({ description: 'Fayl baytlari' })
  async getExtraCostProof(
    @Param('id') id: string,
    @Param('index') index: string,
    @Req() req: { user: JwtUser },
    @Res() res: Response,
  ) {
    const approvalId = String(id ?? '').trim();
    const position = String(index ?? '').trim();
    if (!/^\d+$/.test(approvalId)) {
      throw new NotFoundException("So'rov topilmadi");
    }
    if (!/^\d+$/.test(position)) {
      throw new NotFoundException('Isbot fayli topilmadi');
    }
    const requester = await this.extraCostPageRequester(req.user);
    const response = (await this.sendOrderWithTimeout(
      { cmd: 'order.extra_cost.proof' },
      { id: approvalId, index: Number(position), requester },
    )) as { data?: { key?: unknown } } | null;
    const key = this.asStr(response?.data?.key).trim();
    if (!key) {
      throw new NotFoundException('Isbot fayli topilmadi');
    }
    if (!this.fileClient) {
      throw new ServiceUnavailableException('Fayl xizmati sozlanmagan');
    }
    return sendPrivateFileBytes(this.fileClient, key, res);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get order by ID',
    description:
      CANCEL_RETURN_RESPONSE_DOC +
      '\n\n' +
      "4BftLLnc — LOGIST: buyurtma o'z viloyatida bo'lsa (aks holda 403), pul maydonlarisiz.",
  })
  @ApiParam({ name: 'id', description: 'Order ID (uuid)' })
  @ApiOkResponse({
    type: OrderReceiptFieldsDto,
    description:
      "1mOjtOVC: qisman sxema — chek maydonlari; javobda boshqa maydonlar ham bor. T7: `problem_contacts` («Muammo bo'lsa»); `operator_phone`, `secondary_operator_phone`, `market.phone_number` menejer/filial/kuryerga YO'Q. 0Rn5U6AD: `courier: {id, name, phone_number} | null`; `branch.phone_number` va `branch.manager: {id, name, phone_number} | null` — SUPERADMIN/ADMIN/REGISTRATOR ga (MANAGER/BRANCH — faqat o'z filiali), boshqalarga kalit yo'q.",
  })
  async findById(@Param('id') id: string, @Req() req?: { user: JwtUser }) {
    const response = await this.sendOrderWithFallback(
      { cmd: 'order.find_by_id_enriched' },
      { cmd: 'order.find_by_id' },
      { id },
    );
    const row = this.unwrapOrderRow(response);
    this.assertOrderNotIntakeHidden(id, row);
    await this.assertCanViewOrder(req?.user, row);
    // kH2zZsz3: kuryer — market tarifi/filial ulushisiz, market — kuryer
    // tarifi/ulushi va filial ulushisiz (auth/order-role-projection).
    // T7: `problem_contacts` proyeksiyadan OLDIN.
    const [projected, branchContact] = await Promise.all([
      this.withContactsAndRollback(req?.user?.roles, response, req?.user),
      this.branchContactFor(req?.user, row),
    ]);
    // 0Rn5U6AD: `branch.phone_number`, `branch.manager` (kuryer — `courier`).
    return withBranchContact(projected, branchContact);
  }

  @Get('qr-code/:token')
  // Skan auditi 2026-11-23: har skan shu route'ga — global 60/daq emas, skaner limiti.
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ORDER_QR_LOOKUP_ROLES)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get order by QR code (Post Control style)',
    description:
      "anKpzwxk: filial xodimi (MANAGER, REGISTRATOR, BRANCH) yoki HQ bo'lmagan filial kuryeri o'z filialida " +
      "bo'lmagan buyurtmani so'rasa — 403 «Bu buyurtma sizning filialingizda emas», `data.reason` " +
      "`order_not_in_your_branch`, buyurtma ma'lumotisiz. «O'z filialida»: `holder_branch_id ?? branch_id` — " +
      "so'rovchi filiali (HQ->filial pochtasi jo'natilgach manzil filiali), yoki SENT paket manzili — so'rovchi " +
      'filiali, yoki (kuryer) buyurtma shu kuryerda. SA/admin, HQ xodimi va HQ kuryeri — cheklanmaydi; market — ' +
      "faqat o'z posilkasi (o'zgarmagan). So'rovchi hech qaysi filialga biriktirilmagan — 403 `branch_not_assigned` " +
      "(ma'lumotsiz; kuryerga o'zidagi buyurtma baribir ko'rinadi). Filialni aniqlab bo'lmasa — 503 `branch_scope_unavailable`.",
  })
  @ApiParam({ name: 'token', description: 'Order QR token' })
  @ApiQuery({
    name: 'view',
    required: false,
    enum: ['light'],
    description:
      "D148eHMA: `light` — skaner uchun yengil javob (faqat skaner ekrani maydonlari). Berilmasa — to'liq buyurtma (o'zgarmagan).",
  })
  async findByQrCode(
    @Param('token') token: string,
    @Req() req?: { user: JwtUser },
    @Query('view') view?: string,
  ) {
    try {
      return await this.lookupOrderByQrCode(token, req, view);
    } catch (error) {
      this.logQrLookupNotFound(error, token, req?.user, view);
      throw error;
    }
  }

  /**
   * QR 404 DIAGNOSTIKASI (prod o'lchovi 2026-12-03: QR qidiruvining 43% i 404,
   * logda token yashirilgan — nima skanerlangani noma'lum edi). Faqat
   * «topilmadi» da: kodning SHAKLI (uzunlik, tur, registr — `scan-code-shape`),
   * kodning o'zi YOZILMAYDI. Filial doirasi (403), timeout va boshqa xatolar —
   * yozilmaydi. `user_id` — qurilma/operator sababini market/yorliq sababidan
   * ajratish uchun.
   */
  private logQrLookupNotFound(
    error: unknown,
    token: string,
    user: JwtUser | undefined,
    view: string | undefined,
  ): void {
    if (!isRpcNotFoundError(error) && !(error instanceof NotFoundException)) {
      return;
    }
    this.logger.warn({
      msg: 'QR lookup not found',
      event: 'qr_lookup_not_found',
      scan_code: describeScanCodeShape(token),
      view: isOrderQrLightView(view) ? 'light' : 'full',
      roles: user?.roles ?? [],
      user_id: user?.sub ?? null,
    });
  }

  /** `GET /orders/qr-code/:token` tanasi (404 diagnostikasi — `findByQrCode`). */
  private async lookupOrderByQrCode(
    token: string,
    req?: { user: JwtUser },
    view?: string,
  ) {
    const light = isOrderQrLightView(view);
    // anKpzwxk (7): begona QR — filial doirasi (auth/order-qr-branch-scope).
    const branchScope = this.qrOrderBranchScope(req?.user);
    // Yengil javobda filial maydonlari YO'Q: cheklangan so'rovchi uchun
    // doira AVVAL to'liq qatordan tekshiriladi — rad etilsa yengil javob
    // umuman olinmaydi. HQ va SA/admin uchun qo'shimcha so'rov yo'q.
    if (light && !(await branchScope.isUnrestricted())) {
      const scopeRow: unknown = await this.sendOrderWithTimeout(
        { cmd: 'order.find_by_qr' },
        { token },
      );
      await branchScope.assertVisible(
        (scopeRow as { data?: unknown } | null)?.data,
      );
    }
    // D148eHMA — `?view=light` OPT-IN: parametrsiz so'rov AYNAN avvalgidek.
    const response: unknown = light
      ? await sendOrderQrLight(
          (pattern) => this.sendOrderWithTimeout(pattern, { token }),
          { cmd: 'order.find_by_qr_enriched' },
        )
      : await this.sendOrderWithFallback(
          { cmd: 'order.find_by_qr_enriched' },
          { cmd: 'order.find_by_qr' },
          { token },
        );
    // fix3 C11 (CODE-04): market faqat o'z posilkasini (auth/order-qr-visibility).
    assertQrOrderVisible(
      req?.user,
      (response as { data?: unknown } | null)?.data,
    );
    if (!light) {
      await branchScope.assertVisible(
        (response as { data?: unknown } | null)?.data,
      );
    }
    // kH2zZsz3: QR orqali ham AYNI rol proyeksiyasi (detal bilan bir xil).
    // T7: `problem_contacts` proyeksiyadan OLDIN.
    return projectOrderPayloadForRoles(
      req?.user?.roles,
      await attachProblemContacts(this.problemContacts, response),
    );
  }

  /**
   * anKpzwxk (7) — begona QR doirasi: manbalar `GET /scan/:token` bilan
   * bitta (`qrOrderBranchScopeRpcDeps`), HQ — shu controller'ning 60 s
   * keshidan (`resolveHqBranchId`).
   */
  private qrOrderBranchScope(user: JwtUser | undefined): QrOrderBranchScope {
    return createQrOrderBranchScope(user, {
      ...qrOrderBranchScopeRpcDeps(user, {
        sendOrder: (pattern, payload) =>
          this.sendOrderWithTimeout(pattern, payload),
        sendBranch: (pattern, payload) =>
          this.sendBranchWithTimeout(pattern, payload),
      }),
      resolveHqBranchId: () => this.resolveHqBranchId(),
    });
  }

  @Post('scan-assign')
  // R6R8BLGA: kuryer skaneri — filial bitta IP, yuqoriroq per-IP limit.
  // BOT-2: Telegram Mini App (`tg_scan`) tokeni bilan ochiq.
  @AllowTelegramScanScope()
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Scan QR and assign order to current courier. MWYaqprw: muvaffaqiyatli javobda `data.order` — { id, order_number, status, total_price, address, district, region, market, customer: { name, phone_number }, special_categories (T8) } (skaner ekrani uchun; olinmasa maydon bo'lmaydi, skan baribir o'tgan).",
    description:
      "COURIER-SCAN (ega, 2026-11-17) — SKAN = QABUL: muvaffaqiyatli skandan keyin buyurtma darhol `waiting` (Kutilmoqda) va kuryerda (`courier_id`, `holder_type COURIER`), `on the road` ga qaytmaydi; «Sotish» / «Bekor qilish» darhol ochiq (javobda `data.status = waiting`). Filial kuryeri o'z filialiga kelgan HQ → filial o'tkazma pochtasidagi yo'ldagi buyurtmani menejer pochtani qabul qilmagan bo'lsa ham oladi (skan shu bitta buyurtmani filialga qabul qiladi; oxirgisi olinsa pochta «Qabul qilingan»); «kelmagan» belgili (`return_requested`) — 409 `order_marked_not_arrived`. Kuryerning o'zidagi yo'ldagi buyurtmasini qayta skanlash — qabul (200, `data.accepted = true`); o'z `waiting` buyurtmasini — idempotent 200 (`data.idempotent = true`). Ikki kuryer bir vaqtda — biri 200, ikkinchisi 400 «Buyurtma allaqachon boshqa kuryerga biriktirilgan». anKpzwxk — viloyat qoidasi. Filial kuryeri: o'z filiali viloyatidagi buyurtma (tuman ↔ filial biriktiruvi hisobga olinmaydi); boshqa viloyat (tranzit) — 403 `data.reason = district_not_served_by_branch` «Boshqa viloyat buyurtmasi …» (`details.order_ids`). HQ kuryeri: faqat HQ viloyati buyurtmasi (va «eski filialda tugasin» imtiyozli buyurtmalar — tuman HQ viloyatidan ko'chganda yoki deploy paytida HQ kuryerlarida bo'lganlar) — aks holda 403 `hq_courier_region_only`; HQ viloyatsiz — 400 `branch_region_missing`; filialga jo'natilgan (yo'ldagi) buyurtmani HQ kuryeri olmaydi. Partiyadagi buyurtma — 409 `order_in_outgoing_batch` (`details.order_ids`).",
  })
  @ApiBody({ type: ScanAssignOrderRequestDto })
  async scanAssignOrder(
    @Body() dto: ScanAssignOrderRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const response: unknown = await this.sendLogisticsWithTimeout(
      { cmd: 'logistics.order.scan_assign' },
      {
        dto,
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
    );
    return this.withScanOrderSummary(response, dto.qr_token);
  }

  /**
   * (MWYaqprw #5) Skan muvaffaqiyatli bo'lsa javobga tuman/mijoz qo'shiladi
   * (`order.find_by_qr_light`). Bu FAQAT qo'shimcha: qidiruv yiqilsa yoki
   * kechiksa skan javobi o'zgarishsiz qaytadi — biriktirish allaqachon bo'lgan.
   */
  private async withScanOrderSummary(
    response: unknown,
    qrToken: unknown,
  ): Promise<unknown> {
    const envelope = response as { data?: unknown } | null;
    const data = envelope?.data;
    const token = typeof qrToken === 'string' ? qrToken.trim() : '';
    if (!token || !data || typeof data !== 'object' || Array.isArray(data)) {
      return response;
    }
    try {
      /**
       * ⚠️ QISQA MUDDAT (skan auditi 2026-11-23, #59/#85). Ilgari xulosa ham
       * 8 s kutardi (light yiqilsa enriched yana 8 s) — biriktirish allaqachon
       * bo'lgan, lekin javob 16+ s kechikib FE chegarasidan oshardi va qayta
       * skan «Allaqachon sizda» berardi. Xulosa ixtiyoriy: kechiksa — usiz.
       */
      const light = await sendOrderQrLight(
        (pattern) =>
          this.sendOrderWithTimeout(
            pattern,
            { token },
            SCAN_ORDER_SUMMARY_TIMEOUT_MS,
          ),
        { cmd: 'order.find_by_qr_enriched' },
      );
      const order = scanOrderSummary(light);
      return order ? { ...envelope, data: { ...data, order } } : response;
    } catch (error) {
      this.logger.warn(
        `scan-assign: buyurtma xulosasi olinmadi — ${error instanceof Error ? error.message : String(error)}`,
      );
      return response;
    }
  }

  @Post('assign-to-courier')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    // (1gxmqLj5, (a) yo'l) SA/admin — istalgan filial posilkalarini o'sha
    // filial kuryeriga (doira logistics-service'da buyurtmalardan olinadi).
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Manager bulk-assign orders to one courier',
    description:
      "(1gxmqLj5) SUPERADMIN/ADMIN ham biriktiradi: barcha orderlar BITTA filialda bo'lishi, kuryer shu filialning " +
      "COURIER a'zosi bo'lishi shart (aks holda 400). `branch_id` (ixtiyoriy) — UI'dagi filial tanlovi: berilsa " +
      "orderlar filialiga mos bo'lishi kerak (400). Menejer/registrator uchun o'zgarishsiz (o'z filiali, `branch_id` e'tiborsiz). " +
      "anKpzwxk — filial o'z viloyati buyurtmasini ISTAGAN kuryeriga beradi. 409 `data.reason = order_in_outgoing_batch` — buyurtma partiyada; 403 `district_not_served_by_branch` — boshqa viloyat (tranzit) buyurtmasi; HQ da: 403 `hq_courier_region_only` — buyurtma HQ viloyatidan emas va imtiyozi yo'q («eski filialda tugasin»), 400 `branch_region_missing` — HQ viloyatsiz (`details.branch_id`). Qolgan kodlarda buyurtma id'lari `details.order_ids` da; hech narsa yozilmaydi. " +
      '`data.reason = orders_not_assignable` (400; faqat topilmaganlar bo`lsa 404, faqat begona filialniki bo`lsa 403/400) — biriktirib bo`lmaydigan buyurtmalar: `details.order_ids` va shu tartibda `details.statuses` (buyurtma holati, `deleted` — topilmadi, `other_branch` — filial xodimi uchun boshqa filialda), ko`pi bilan 50 tadan. ' +
      "Javob `data`: `assigned_order_ids`, `already_assigned_order_ids` (shu kuryerga avval berilgan — qayta bosish xato emas), `failed` [{order_id, reason, message}] — berilmaganlari. Shu kuryerga boshqa xodim ham berayotgan bo'lsa — 409 `courier_assign_busy`.",
  })
  @ApiBody({ type: AssignOrdersToCourierRequestDto })
  assignOrdersToCourier(
    @Body() dto: AssignOrdersToCourierRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.order.assign_to_courier' },
      {
        dto,
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
      ASSIGN_TO_COURIER_TIMEOUT_MS,
    );
  }

  @Post('extra-cost-approvals/:id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET, RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Approve extra cost request' })
  @ApiParam({ name: 'id', description: 'Extra cost approval ID' })
  @ApiBody({ type: ExtraCostApprovalDecisionDto, required: false })
  approveExtraCostApproval(
    @Param('id') id: string,
    @Body() dto: ExtraCostApprovalDecisionDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendOrderWithTimeout(
      { cmd: 'order.extra_cost_approval.approve' },
      {
        id,
        dto,
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
    );
  }

  @Post('extra-cost-approvals/:id/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET, RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Reject extra cost request' })
  @ApiParam({ name: 'id', description: 'Extra cost approval ID' })
  @ApiBody({ type: ExtraCostApprovalDecisionDto, required: false })
  rejectExtraCostApproval(
    @Param('id') id: string,
    @Body() dto: ExtraCostApprovalDecisionDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendOrderWithTimeout(
      { cmd: 'order.extra_cost_approval.reject' },
      {
        id,
        dto,
        requester: {
          id: req.user.sub,
          roles: this.normalizeRoles(req.user.roles),
        },
      },
    );
  }

  @Get(':id/tracking')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    // Ho5qcDn4 TC9: market — faqat o'z buyurtmasi (assertCanViewOrderTracking),
    // xodim `actor` i qisqartirilgan (projectOrderTrackingForRoles).
    RoleEnum.MARKET,
    // 4BftLLnc (LG-S1): logist — faqat o'z viloyatidagi buyurtma, pulsiz.
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get order tracking history by ID',
    description:
      "4BftLLnc — LOGIST: o'z viloyatidagi buyurtma tarixi (boshqasi — 403), hodisalarda pul maydonlari yo'q.",
  })
  @ApiParam({ name: 'id', description: 'Order ID (uuid)' })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  async getTracking(
    @Param('id') id: string,
    @Query('page') pageRaw?: string,
    @Query('limit') limitRaw?: string,
    @Req() req?: { user: JwtUser },
  ) {
    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 20));

    // Authorize against the order itself before exposing its movement history.
    const order = await this.sendOrderWithFallback(
      { cmd: 'order.find_by_id_enriched' },
      { cmd: 'order.find_by_id' },
      { id },
    );
    this.assertOrderNotIntakeHidden(id, this.unwrapOrderRow(order));
    await this.assertCanViewOrderTracking(
      req?.user,
      this.unwrapOrderRow(order),
    );
    // Ega 2026-12-07: to'liq iz — admin/superadmin IP/qurilma bilan, boshqa
    // xodimlar IP'siz, market/logist jurnalsiz (avvalgidek).
    const audience = trackingAudienceForRoles(req?.user?.roles);
    const tracking: unknown = await firstValueFrom(
      this.orderClient
        .send({ cmd: 'order.tracking' }, { id, page, limit, audience })
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
    // Ega 2026-12-08: o'zgarishlardagi id'lar (market, mijoz, pochta,
    // filial...) — ochiladigan karta uchun ma'lumot. Jurnal bloki faqat
    // xodimlarga (`external` da yo'q); rolga ko'ra yashirish — keyingi qadam.
    const withRefs =
      audience === 'external'
        ? tracking
        : await attachTrackingAuditRefs(tracking, {
            identity: this.identityClient,
            logistics: this.logisticsClient,
            branch: this.branchClient,
          });
    // 4BftLLnc: logistga tarix hodisalaridagi pul maydonlari ham chiqmaydi.
    // Ega 2026-12-07: kuryer / filial xodimiga market to'lovi hodisalari yo'q.
    return projectLogistPayload(
      req?.user?.roles,
      maskTrackingEvents(
        req?.user?.roles,
        projectOrderTrackingForRoles(req?.user?.roles, withRefs),
      ),
    );
  }

  @Post('sell/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "BOT-3d: ixtiyoriy barqaror kalit (≤255 belgi, foydalanuvchi bo'yicha ajratiladi) — takroriy so'rov (qayta urinish, ikki marta bosish) amalni ikkinchi marta bajarmaydi. Har amal + buyurtma + tana uchun noyob kalit: ayni kalit boshqa amal, buyurtma yoki tana bilan → 422; ayni kalitli so'rov hali bajarilayotgan bo'lsa → 409; 255 belgidan uzun → 400.",
  })
  @ApiOperation({
    summary: 'Sell order (courier)',
    description:
      "«Yo'lda» (on the road / waiting_customer) order: the gateway first auto-receives it (same as scan receive — courier: own post, manager: branch transfer post), so tracking shows «Yo'lda → Kutilmoqda» and then the result. If the receive fails, the action is not done.",
  })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({ type: SellOrderRequestDto })
  @UseInterceptors(
    FileInterceptor('proof', {
      storage: memoryStorage(),
      limits: { fileSize: 50 * 1024 * 1024 },
    }),
  )
  async sellOrder(
    @Param('id') id: string,
    @Body() dto: SellOrderRequestDto,
    @UploadedFile() proof: UploadedProofFile | undefined,
    @Req() req: CourierOpRequest,
  ) {
    // (ega 2026-12-17) Xarajat sababi majburiy — amaldan OLDIN.
    assertExtraCostReason(dto);
    const dtoWithProof = await this.withUploadedProof(dto, proof, req.user);
    // (2026-11-12) «Yo'lda» — avval avtomatik qabul (tracking: Kutilmoqda).
    await this.autoReceiveOnRoadOrder(id, req);
    // JWT'da filial bo'lmasa (login paytida branch-service javob bermagan) —
    // menejer filiali biriktirishdan: ro'yxat ham shu yo'l bilan o'qiladi.
    const requesterBranchId = await this.resolveRequesterBranchId(req.user);
    return (
      firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.sell' },
            {
              id,
              dto: dtoWithProof,
              requester: {
                id: req.user.sub,
                roles: this.normalizeRoles(req.user.roles),
                branch_id: requesterBranchId,
              },
              // (BOT-3d) Idempotency-Key → barqaror request_id (bot qayta
              // urinishi / ikki bosish — amal bir marta); kalitsiz — UUID.
              request_id: resolveOrderCreateRequestId(
                req.user.sub,
                req.headers?.['idempotency-key'],
              ),
              ...(req.courierNotice === 'batch'
                ? { courier_notice: 'batch' }
                : {}),
            },
          )
          .pipe(timeout(PROOF_OPERATION_TIMEOUT_MS)),
      )
        // D5NxxpJW: menejer / registrator — market tarifisiz (GET /orders/:id bilan bir xil).
        .then((response: unknown) =>
          projectOrderPayloadForRoles(req.user.roles, response),
        )
        .catch((error: unknown) => {
          if (error instanceof TimeoutError) {
            throw new GatewayTimeoutException(
              'Buyurtma xizmati vaqtida javob bermadi (timeout)',
            );
          }
          throw error;
        })
    );
  }

  @Post('cancel/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "BOT-3d: ixtiyoriy barqaror kalit (≤255 belgi, foydalanuvchi bo'yicha ajratiladi) — takroriy so'rov (qayta urinish, ikki marta bosish) amalni ikkinchi marta bajarmaydi. Har amal + buyurtma + tana uchun noyob kalit: ayni kalit boshqa amal, buyurtma yoki tana bilan → 422; ayni kalitli so'rov hali bajarilayotgan bo'lsa → 409; 255 belgidan uzun → 400.",
  })
  @ApiOperation({
    summary: 'Cancel order (courier)',
    description:
      "«Yo'lda» (on the road / waiting_customer) order: the gateway first auto-receives it (same as scan receive — courier: own post, manager: branch transfer post), so tracking shows «Yo'lda → Kutilmoqda» and then the result. If the receive fails, the action is not done.",
  })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({ type: CancelOrderRequestDto })
  @UseInterceptors(
    FileInterceptor('proof', {
      storage: memoryStorage(),
      limits: { fileSize: 50 * 1024 * 1024 },
    }),
  )
  async cancelOrder(
    @Param('id') id: string,
    @Body() dto: CancelOrderRequestDto,
    @UploadedFile() proof: UploadedProofFile | undefined,
    @Req() req: CourierOpRequest,
  ) {
    // (ega 2026-12-17) Xarajat sababi majburiy — amaldan OLDIN.
    assertExtraCostReason(dto);
    const dtoWithProof = await this.withUploadedProof(dto, proof, req.user);
    // (2026-11-12) «Yo'lda» — avval avtomatik qabul (tracking: Kutilmoqda).
    await this.autoReceiveOnRoadOrder(id, req);
    // JWT'da filial bo'lmasa (login paytida branch-service javob bermagan) —
    // menejer filiali biriktirishdan: ro'yxat ham shu yo'l bilan o'qiladi.
    const requesterBranchId = await this.resolveRequesterBranchId(req.user);
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.cancel' },
          {
            id,
            dto: dtoWithProof,
            requester: {
              id: req.user.sub,
              roles: this.normalizeRoles(req.user.roles),
              branch_id: requesterBranchId,
            },
            // (BOT-3d) Idempotency-Key → barqaror request_id (bot qayta
            // urinishi / ikki bosish — amal bir marta); kalitsiz — UUID.
            request_id: resolveOrderCreateRequestId(
              req.user.sub,
              req.headers?.['idempotency-key'],
            ),
          },
        )
        .pipe(timeout(PROOF_OPERATION_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  @Post('bulk/sell')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "Yakunlash kaliti (≤255 belgi). Bitta yakunlashning BARCHA bo'laklariga ayni kalit yuboriladi: har buyurtma uchun barqaror kalit shundan olinadi — bo'lak yoki xato bergan buyurtma qayta yuborilsa amal ikkinchi marta bajarilmaydi.",
  })
  @ApiOperation({
    summary: 'Bulk sell — «Tezkor amal» (courier / branch manager)',
    description:
      "Buyurtmalar server ichida KETMA-KET, har biri yakka `POST /orders/sell/:id` qoidalari bilan sotiladi (qo'shimcha xarajatsiz). " +
      "Bittasining xatosi qolganlarini to'xtatmaydi: javobda `succeeded` (id'lar) va `failed` (`order_id`, `status_code`, `message`). " +
      "Menejer kuryer qo'lidagi buyurtmani kuryer nomidan sotadi (pul kuryer kassasi orqali).",
  })
  @ApiBody({ type: CourierBulkSellRequestDto })
  async bulkSellOrders(
    @Body() dto: CourierBulkSellRequestDto,
    @Req() req: CourierOpRequest,
  ) {
    const comment = dto.comment?.trim() || undefined;
    // Ega 2026-12-18: menejer kuryer nomidan sotgan buyurtmalar — kuryerga
    // har biri uchun alohida emas, yakunda BITTA jamlangan xabar.
    const notices: SoldForCourierNotice[] = [];
    const result = await this.runCourierBulk(
      'sell',
      dto.order_ids,
      req,
      async (id, orderReq) => {
        const response = await this.sellOrder(
          id,
          { comment, extraCost: 0 },
          undefined,
          { ...orderReq, courierNotice: 'batch' },
        );
        const notice = soldForCourierNoticeOf(id, response);
        if (notice) notices.push(notice);
        return response;
      },
    );
    await this.notifySoldForCourier(req, notices);
    return result;
  }

  /**
   * «Tezkor amal» yakuni: kuryerga jamlangan xabar (order-service outbox'ga
   * yozadi). Sotuvlar allaqachon bajarilgan — xato javobni buzmaydi (WARN).
   */
  private async notifySoldForCourier(
    req: CourierOpRequest,
    notices: SoldForCourierNotice[],
  ): Promise<void> {
    if (!notices.length) return;
    const runKey = readOrderCreateIdempotencyKey(
      req.headers?.['idempotency-key'],
    );
    try {
      await firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.sold_for_courier.notify' },
            {
              manager_id: req.user.sub,
              dedupe_key: runKey ? `${req.user.sub}:${runKey}` : '',
              notices,
            },
          )
          .pipe(timeout(10_000)),
      );
    } catch (error) {
      this.logger.warn(
        `bulk/sell: kuryerga xabar yozilmadi (${notices.length} ta): ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
    }
  }

  @Post('bulk/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "Yakunlash kaliti (≤255 belgi) — `POST /orders/bulk/sell` bilan bir xil ma'noda.",
  })
  @ApiOperation({
    summary: 'Bulk cancel — «Tezkor amal» (courier / branch manager)',
    description:
      'Buyurtmalar server ichida KETMA-KET, har biri yakka `POST /orders/cancel/:id` qoidalari bilan bekor qilinadi. ' +
      'Javob: `succeeded` va `failed` (`order_id`, `status_code`, `message`).',
  })
  @ApiBody({ type: CourierBulkCancelRequestDto })
  async bulkCancelOrders(
    @Body() dto: CourierBulkCancelRequestDto,
    @Req() req: CourierOpRequest,
  ) {
    const comment = dto.comment?.trim() || undefined;
    return this.runCourierBulk('cancel', dto.order_ids, req, (id, orderReq) =>
      this.cancelOrder(
        id,
        { comment, reason: dto.reason, extraCost: 0 },
        undefined,
        orderReq,
      ),
    );
  }

  /**
   * «Tezkor amal» umumiy yo'li: filial bir marta aniqlanadi, har buyurtma
   * o'z barqaror `Idempotency-Key` i bilan yakka handler orqali o'tadi.
   */
  private async runCourierBulk(
    action: CourierBulkActionKind,
    rawOrderIds: readonly unknown[],
    req: CourierOpRequest,
    run: (orderId: string, orderReq: CourierOpRequest) => Promise<unknown>,
  ) {
    const orderIds = normalizeCourierBulkOrderIds(rawOrderIds ?? []);
    const runKey = readOrderCreateIdempotencyKey(
      req.headers?.['idempotency-key'],
    );
    const user: JwtUser = {
      ...req.user,
      branch_id: await this.resolveRequesterBranchId(req.user),
    };
    const outcome = await runCourierBulkSequential(orderIds, (orderId) => {
      const key = courierBulkOrderIdempotencyKey(runKey, action, orderId);
      return run(orderId, {
        user,
        headers: key ? { 'idempotency-key': key } : {},
      });
    });
    return successRes(
      { action, total: orderIds.length, ...outcome },
      200,
      outcome.failed.length
        ? `${outcome.succeeded.length} ta bajarildi, ${outcome.failed.length} ta xato`
        : `${outcome.succeeded.length} ta bajarildi`,
    );
  }

  /**
   * So'rovchi filiali: JWT'dagi `branch_id`, u bo'lmasa (login paytida
   * branch-service javob bermagan) — MENEJER uchun filial biriktirishidan
   * (`resolveBranchAssignment`, ro'yxat ham shu yo'l bilan o'qiladi). Ilgari
   * bunday tokenli menejerga ro'yxat chiqardi, har sotuv/bekor esa
   * «filialga biriktirilmagan» 400 qaytarardi. Kuryer — o'zgarishsiz.
   */
  private async resolveRequesterBranchId(
    user: JwtUser | undefined,
  ): Promise<string | null> {
    const jwtBranchId = String(user?.branch_id ?? '').trim();
    if (jwtBranchId) return jwtBranchId;
    const roles = this.normalizeRoles(user?.roles);
    if (
      !user ||
      !roles.includes(RoleEnum.MANAGER) ||
      roles.includes(RoleEnum.COURIER)
    ) {
      return null;
    }
    const assignment = await this.resolveBranchAssignment(user).catch(
      () => null,
    );
    if (!this.isBranchStaffAssignment(assignment)) return null;
    return String(assignment?.branch_id ?? '').trim() || null;
  }

  @Post('settlement/courier-to-branch')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
  )
  @ApiBearerAuth()
  @ApiOperation({
    deprecated: true,
    summary:
      'DEPRECATED (410 Gone): lump-sum settlement olib tashlandi — endi har-buyurtma FIFO ledger ishlaydi. Bu yo’l 410 qaytaradi (uEPILERk).',
  })
  settlementCourierToBranch(): never {
    // MlVMpsfr: ochiq turgan o'lik marshrut yangi chaqiruvchini tuzoqqa
    // tortardi (order-service 400 qaytarardi). Endi aniq 410 Gone.
    throw new GoneException(SETTLEMENT_LUMP_SUM_GONE_MESSAGE);
  }

  @Post('settlement/branch-to-hq')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MANAGER, RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    deprecated: true,
    summary:
      'DEPRECATED (410 Gone): lump-sum remittance olib tashlandi — FIFO ledger ishlaydi. 410 qaytaradi (uEPILERk).',
  })
  settlementBranchToHq(): never {
    // MlVMpsfr: ochiq turgan o'lik marshrut yangi chaqiruvchini tuzoqqa
    // tortardi (order-service 400 qaytarardi). Endi aniq 410 Gone.
    throw new GoneException(SETTLEMENT_LUMP_SUM_GONE_MESSAGE);
  }

  @Post('settlement/hq-to-market')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    deprecated: true,
    summary:
      'DEPRECATED (410 Gone): HQ lump-sum payment olib tashlandi — FIFO ledger ishlaydi. 410 qaytaradi (uEPILERk).',
  })
  settlementHqToMarket(): never {
    // MlVMpsfr: ochiq turgan o'lik marshrut yangi chaqiruvchini tuzoqqa
    // tortardi (order-service 400 qaytarardi). Endi aniq 410 Gone.
    throw new GoneException(SETTLEMENT_LUMP_SUM_GONE_MESSAGE);
  }

  @Get(':id/settlement')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get the per-order settlement state' })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  async getOrderSettlement(
    @Param('id') id: string,
    @Req() req: { user: JwtUser },
  ) {
    // fix3b: MANAGER/REGISTRATOR faqat o'z filiali doirasidagi buyurtmaning
    // hisob-kitob holatini (pul summalari) o'qiydi — PATCH/DELETE bilan AYNI
    // doira (branch_id / holder_branch_id / home_branch_id). SA/ADMIN — cheklovsiz.
    const roles = this.normalizeRoles(req.user.roles);
    if (
      !roles.includes(RoleEnum.SUPERADMIN) &&
      !roles.includes(RoleEnum.ADMIN)
    ) {
      await this.assertOrderInRequesterBranch(
        req.user,
        id,
        "Bu buyurtma sizning filialingizga tegishli emas — hisob-kitobini ko'ra olmaysiz",
      );
    }
    return (
      firstValueFrom(
        this.orderClient
          .send({ cmd: 'order.settlement.find_by_order' }, { id })
          .pipe(timeout(8000)),
      )
        // D5NxxpJW: `market_amount` = yig'ilgan − market tarifi — filial xodimiga yo'q.
        // Ega 2026-12-07: market to'lovi bosqichi ham yo'q (`maskSettlementView`).
        .then((response: unknown) =>
          maskSettlementView(
            roles,
            projectOrderSettlementForRoles(roles, response),
          ),
        )
        .catch((error: unknown) => {
          if (error instanceof TimeoutError) {
            throw new GatewayTimeoutException(
              'Buyurtma xizmati vaqtida javob bermadi (timeout)',
            );
          }
          throw error;
        })
    );
  }

  @Post(':id/could-not-deliver')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "BOT-3d: ixtiyoriy barqaror kalit (≤255 belgi, foydalanuvchi bo'yicha ajratiladi) — takroriy so'rov (qayta urinish, ikki marta bosish) amalni ikkinchi marta bajarmaydi. Har amal + buyurtma + tana uchun noyob kalit: ayni kalit boshqa amal, buyurtma yoki tana bilan → 422; ayni kalitli so'rov hali bajarilayotgan bo'lsa → 409; 255 belgidan uzun → 400.",
  })
  @ApiOperation({ summary: "Mark order as couldn't deliver (courier)" })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiBody({ type: CouldNotDeliverOrderRequestDto })
  couldNotDeliverOrder(
    @Param('id') id: string,
    @Body() dto: CouldNotDeliverOrderRequestDto,
    @Req() req: CourierOpRequest,
  ) {
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.could_not_deliver' },
          {
            id,
            dto,
            requester: {
              id: req.user.sub,
              roles: this.normalizeRoles(req.user.roles),
              branch_id: req.user.branch_id ?? null,
            },
            // (BOT-3d) Idempotency-Key → barqaror request_id (bot qayta
            // urinishi / ikki bosish — amal bir marta); kalitsiz — UUID.
            request_id: resolveOrderCreateRequestId(
              req.user.sub,
              req.headers?.['idempotency-key'],
            ),
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  @Post('partly-sell/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "BOT-3d: ixtiyoriy barqaror kalit (≤255 belgi, foydalanuvchi bo'yicha ajratiladi) — takroriy so'rov (qayta urinish, ikki marta bosish) amalni ikkinchi marta bajarmaydi. Har amal + buyurtma + tana uchun noyob kalit: ayni kalit boshqa amal, buyurtma yoki tana bilan → 422; ayni kalitli so'rov hali bajarilayotgan bo'lsa → 409; 255 belgidan uzun → 400.",
  })
  @ApiOperation({
    summary: 'Partly sell order (courier)',
    description:
      "«Yo'lda» (on the road / waiting_customer) order: the gateway first auto-receives it (same as scan receive — courier: own post, manager: branch transfer post), so tracking shows «Yo'lda → Kutilmoqda» and then the result. If the receive fails, the action is not done.",
  })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({ type: PartlySellOrderRequestDto })
  @UseInterceptors(
    FileInterceptor('proof', {
      storage: memoryStorage(),
      limits: { fileSize: 50 * 1024 * 1024 },
    }),
  )
  async partlySellOrder(
    @Param('id') id: string,
    @Body() dto: PartlySellOrderRequestDto,
    @UploadedFile() proof: UploadedProofFile | undefined,
    @Req() req: CourierOpRequest,
  ) {
    // (ega 2026-12-17) Xarajat sababi majburiy — amaldan OLDIN.
    assertExtraCostReason(dto);
    const dtoWithProof = await this.withUploadedProof(dto, proof, req.user);
    // (2026-11-12) «Yo'lda» — avval avtomatik qabul (tracking: Kutilmoqda).
    await this.autoReceiveOnRoadOrder(id, req);
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.partly_sell' },
          {
            id,
            dto: dtoWithProof,
            requester: {
              id: req.user.sub,
              roles: this.normalizeRoles(req.user.roles),
              branch_id: req.user.branch_id ?? null,
            },
            // (BOT-3d) Idempotency-Key → barqaror request_id (bot qayta
            // urinishi / ikki bosish — amal bir marta); kalitsiz — UUID.
            request_id: resolveOrderCreateRequestId(
              req.user.sub,
              req.headers?.['idempotency-key'],
            ),
          },
        )
        .pipe(timeout(PROOF_OPERATION_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  @Post('rollback/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "BOT-3d: ixtiyoriy barqaror kalit (≤255 belgi, foydalanuvchi bo'yicha ajratiladi) — takroriy so'rov (qayta urinish, ikki marta bosish) amalni ikkinchi marta bajarmaydi. Har amal + buyurtma + tana uchun noyob kalit: ayni kalit boshqa amal, buyurtma yoki tana bilan → 422; ayni kalitli so'rov hali bajarilayotgan bo'lsa → 409; 255 belgidan uzun → 400.",
  })
  @ApiOperation({
    summary:
      'Rollback sold/cancelled order to waiting/cancelled/cancelled_sent',
    description:
      "(2026-11-19, D1–D4) Ruxsat — ro'yxat/tafsilotdagi `rollback` maydoni bilan AYNI qaror " +
      '(`code` + `message` 400/403 tanasida). MENEJER: faqat o‘z filiali, `can_sell_cancel` shart ' +
      '(aks holda 403 NO_PERMISSION); pul kuryerda yoki kuryer filialga topshirgan (kuryerga kredit) — ' +
      "ruxsat; HQ'ga o'tgan / market to'langan / filial marketga to'lagan — 400 SUPERADMIN_ONLY; bekor " +
      "posilka faqat o'z filialida yoki o'z kuryerida (jo'natilgan — 400 PARCEL_NOT_IN_BRANCH). " +
      "SUPERADMIN: barcha bosqich, naqd ko'chmaydi — daftar teskari (kuryer/filial kredit, market oldindan olgan: hq_to_market +=). " +
      'KURYER: avvalgidek (topshirilgan pul — 400 COURIER_REMITTED). Shu orada holat o‘zgarsa — 400 STATE_CHANGED; ' +
      '«Bekor qilindi»da `parcel_place` (ega 2026-12-26): `current` (sukut) yoki `hq` — faqat superadmin, egalik shu ' +
      "tranzaksiyada HQ'ga o'tadi va buyurtma HQ «Marketga topshirish» ro'yxatiga tushadi (pul o'zgarmaydi); javob " +
      '`data.parcel_place`. ' +
      'noto‘g‘ri target_status — 400 INVALID_TARGET (ruxsatdan keyin tekshiriladi). Rollback roli bo‘lmagan foydalanuvchi — ' +
      'RolesGuard umumiy 403 (kodsiz; `NOT_ALLOWED_ROLE` faqat ro‘yxatdagi `rollback` maydonida). Timeout 60 s.',
  })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiBody({ type: RollbackOrderRequestDto })
  rollbackOrder(
    @Param('id') id: string,
    @Body() dto: RollbackOrderRequestDto,
    @Req() req: CourierOpRequest,
  ) {
    // (ega 2026-12-18) Sabab majburiy; «Boshqa» — izoh bilan. Amaldan OLDIN.
    const reason = resolveOrderRollbackReason(dto ?? {});
    if (!reason.ok) throw new BadRequestException(reason.message);
    // D1–D4 (2026-11-19): rollback daftar + kassa teskarisini bitta
    // tranzaksiyada yozadi — sotish / bekor qilish bilan bir xil 60 s.
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.rollback_waiting' },
          {
            id,
            requester: {
              id: req.user.sub,
              roles: this.normalizeRoles(req.user.roles),
              branch_id: req.user.branch_id ?? null,
            },
            dto,
            // (BOT-3d) Idempotency-Key → barqaror request_id (bot qayta
            // urinishi / ikki bosish — amal bir marta); kalitsiz — UUID.
            request_id: resolveOrderCreateRequestId(
              req.user.sub,
              req.headers?.['idempotency-key'],
            ),
          },
        )
        .pipe(timeout(PROOF_OPERATION_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  @Post(':id/initiate-return')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Initiate order return (HQ)' })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiBody({ type: InitiateOrderReturnRequestDto })
  initiateReturn(
    @Param('id') id: string,
    @Body() dto: InitiateOrderReturnRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return (
      firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.initiate_return' },
            {
              id,
              dto,
              requester: {
                id: req.user.sub,
                roles: this.normalizeRoles(req.user.roles),
              },
            },
          )
          .pipe(timeout(8000)),
      )
        // D5NxxpJW: menejer / registrator — market tarifisiz (GET /orders/:id bilan bir xil).
        .then((response: unknown) =>
          projectOrderPayloadForRoles(req.user.roles, response),
        )
        .catch((error: unknown) => {
          if (error instanceof TimeoutError) {
            throw new GatewayTimeoutException(
              'Buyurtma xizmati vaqtida javob bermadi (timeout)',
            );
          }
          throw error;
        })
    );
  }

  @Post(':id/mark-returned-to-market')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Mark order as returned to market — MARKET QR MAJBURIY (authorization_token)',
  })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['authorization_token'],
      properties: {
        authorization_token: {
          type: 'string',
          description: 'Market QR skanidan olingan ruxsat (MHA-...)',
        },
      },
    },
  })
  async markReturnedToMarket(
    @Param('id') id: string,
    @Body() body: { authorization_token?: string },
    @Req() req: { user: JwtUser },
  ) {
    const response: unknown = await firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.mark_returned_to_market' },
          {
            id,
            authorization_token: body?.authorization_token,
            requester: {
              id: req.user.sub,
              roles: this.normalizeRoles(req.user.roles),
            },
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
    // T7 (B3): javobdagi to'liq buyurtma — menejerga operator telefonlarisiz;
    // D5NxxpJW: market tarifisiz.
    return projectOrderPayloadForRoles(req.user.roles, response);
  }

  /**
   * T8 (0OUcHZ7R) — maxsus belgilarni o'zgartirish. Rollar — POST /orders
   * bilan AYNI. Doira shu yerda: market — o'z buyurtmasi, market operatori —
   * biriktirilgan market (yo'q — 403), filial xodimi — o'z filiali; holat
   * qulfi va market egaligi (himoya chuqurligi) order-service'da FOR UPDATE
   * ostida. PATCH /orders/:id bu maydonni qabul qilmaydi (400).
   */
  @Put(':id/special-categories')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Buyurtmaning maxsus belgilarini o'zgartirish (T8)",
    description:
      "Yangi TO'LIQ to'plam yuboriladi (`[]` — hammasini olib tashlash); javobda kanonik tartibda. " +
      'Market / market operatori — faqat `created`, `new`; xodimlar — yana `received`, `on the road`, `waiting`, ' +
      '`waiting_customer`, `cancelled`, `cancelled (sent)`. Yakunlangan buyurtma (sold, paid, partly_paid, closed, ' +
      'returned_to_market) — hech kim: 409 `SPECIAL_CATEGORIES_LOCKED`. To`plam o`zgarmasa — `changed: false` ' +
      "(tarixga yozilmaydi). Begona buyurtma — 403, yo'q/o'chirilgan — 404, noma'lum/takror kod — 400.",
  })
  @ApiParam({ name: 'id', description: 'Order ID (bigint)' })
  @ApiBody({ type: SetOrderSpecialCategoriesRequestDto })
  @ApiOkResponse({
    description:
      "{ statusCode: 200, message: 'success', data: { id, special_categories, changed } }",
  })
  @ApiConflictResponse({
    description:
      "SPECIAL_CATEGORIES_LOCKED — bu holatda maxsus belgini o'zgartirib bo'lmaydi",
  })
  async setSpecialCategories(
    @Param('id') id: string,
    @Body() dto: SetOrderSpecialCategoriesRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const roles = this.normalizeRoles(req.user.roles);
    const isSystemPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);
    // Market doirasi: market — o'zi; market operatori — faol marketlari
    // (1 — `market_id`, 2+ — `market_ids`; order-service buyurtma marketini
    // shu doirada tekshiradi).
    let marketScope: { market_id: string } | { market_ids: string[] } | null =
      null;
    if (!isSystemPrivileged && roles.includes(RoleEnum.MARKET)) {
      const own = String(req.user.sub ?? '').trim();
      marketScope = own ? { market_id: own } : null;
    } else if (
      !isSystemPrivileged &&
      roles.includes(RoleEnum.MARKET_OPERATOR)
    ) {
      marketScope = await this.operatorReadScope(
        req.user,
        'Market operatori hech qaysi marketga biriktirilmagan',
      );
    } else if (!isSystemPrivileged) {
      await this.assertOrderInRequesterBranch(
        req.user,
        id,
        "Bu buyurtma sizning filialingizga tegishli emas — uni o'zgartira olmaysiz",
      );
    }

    return firstValueFrom(
      this.orderClient
        .send<unknown>(
          { cmd: 'order.special_categories.set' },
          {
            id,
            special_categories: dto.special_categories,
            requester: {
              id: req.user.sub,
              roles,
              ...(marketScope ?? {}),
            },
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  /**
   * 2026-11-16 (Dilshod): «operator tanlanmasa shu buyurtmaga operator
   * biriktirib qo'yish imkoni bo'lishi kerak». Operatori YO'Q buyurtmaga keyin
   * operator biriktirish (almashtirish emas — bor bo'lsa 409).
   *
   * Rollar — yaratish formasida «Operator» tanlovini ko'radiganlar (market
   * operatori o'zi avtomatik yoziladi, unga yo'q). Doira: superadmin/admin —
   * istalgan buyurtma; market — o'z buyurtmasi; registrator / menejer /
   * filial — o'z filiali (`PATCH /orders/:id` bilan AYNI). Operator —
   * buyurtma marketining FAOL operatori (`resolveChosenOrderOperator`,
   * yaratishdagi tekshiruv bilan AYNI). Qulf, takror biriktirish, integratsiya
   * buyurtmasi va sotilgan buyurtmadagi operator ulushi — order-service'da
   * (`order.operator.assign`).
   */
  @Put(':id/operator')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.BRANCH,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Operatori yo'q buyurtmaga operator biriktirish",
    description:
      "Faqat `operator_id` bo'sh buyurtmaga. Operator — buyurtma marketining faol operatori " +
      '(`GET /market-operators/selectable?market_id=…`). Buyurtma sotilgan bo`lsa (sold, paid, partly_paid) ' +
      "operator ulushi sotuvdagidek yoziladi. Holat o'zgarmaydi. Xatolar: 400 — operator bu marketniki emas / " +
      'faol emas; 403 — begona buyurtma; 404; 409 `ORDER_OPERATOR_ALREADY_ASSIGNED` (operator bor), ' +
      '`ORDER_OPERATOR_EXTERNAL` (integratsiya buyurtmasi), `ORDER_OPERATOR_MARKET_CHANGED` (qayta urinish).',
  })
  @ApiParam({ name: 'id', description: 'Order ID (bigint)' })
  @ApiBody({ type: AssignOrderOperatorRequestDto })
  @ApiOkResponse({
    description:
      "{ statusCode: 200, message: 'success', data: { id, operator_id, operator, earning_recorded } }",
  })
  @ApiConflictResponse({
    description:
      'ORDER_OPERATOR_ALREADY_ASSIGNED | ORDER_OPERATOR_EXTERNAL | ORDER_OPERATOR_MARKET_CHANGED',
  })
  async assignOperator(
    @Param('id') id: string,
    @Body() dto: AssignOrderOperatorRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const roles = this.normalizeRoles(req.user.roles);
    const isSystemPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);
    const marketScope =
      !isSystemPrivileged && roles.includes(RoleEnum.MARKET)
        ? String(req.user.sub ?? '').trim()
        : null;
    if (!isSystemPrivileged && !marketScope) {
      await this.assertOrderInRequesterBranch(
        req.user,
        id,
        'Bu buyurtma sizning filialingizga tegishli emas — unga operator biriktira olmaysiz',
      );
    }
    const order = await this.findOrderRowForScope(id);
    if (!order) {
      throw new NotFoundException('Buyurtma topilmadi');
    }
    const marketId = this.asStr(order.market_id ?? order.marketId).trim();
    if (marketScope && marketId !== marketScope) {
      throw new ForbiddenException(
        'Bu buyurtma sizning marketingizga tegishli emas — unga operator biriktira olmaysiz',
      );
    }
    const chosen = await resolveChosenOrderOperator({
      operatorId: dto.operator_id,
      roles,
      requesterId: req.user.sub,
      marketId,
      loadSelectable: (payload) =>
        this.sendIdentityWithTimeout(
          { cmd: MARKET_OPERATOR_SELECTABLE_CMD },
          payload,
        ),
    });
    if (!chosen) {
      throw new BadRequestException('operator_id majburiy');
    }

    return firstValueFrom(
      this.orderClient
        .send<unknown>(
          { cmd: 'order.operator.assign' },
          {
            id,
            operator_id: chosen.id,
            operator_name: chosen.name || null,
            market_id: marketId,
            requester: {
              id: req.user.sub,
              roles,
              ...(marketScope ? { market_id: marketScope } : {}),
            },
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  // Full order edit (money/status fields) — SUPERADMIN/ADMIN/REGISTRATOR only
  // (audit 2026-06-07: was JwtAuthGuard-only, letting any role rewrite any order).
  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update order (full fields, including items)' })
  @ApiParam({ name: 'id', description: 'Order ID (uuid)' })
  @ApiBody({ type: UpdateOrderByIdRequestDto })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateOrderByIdRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.updateOrderGuarded(id, dto, req);
  }

  @Patch(':id/full')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update order by id (full fields)' })
  @ApiParam({ name: 'id', description: 'Order ID (uuid)' })
  @ApiBody({ type: UpdateOrderByIdRequestDto })
  updateFull(
    @Param('id') id: string,
    @Body() dto: UpdateOrderByIdRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.updateOrderGuarded(id, dto, req);
  }

  /**
   * PATCH /orders/:id va /:id/full — umumiy yo'l (fix3 C6; M11, CODE-03).
   *
   *  1. `status`, `market_id`, `to_be_paid`, `paid_amount` — HECH KIMGA
   *     (superadmin ham): holat faqat sotish/bekor qilish/qaytarish
   *     amallari orqali o'zgaradi, aks holda kassa oyoqlari va hisob-kitob
   *     qatori yozilmaydi.
   *  2. `post_id`, `customer_id`, `qr_code_token`, `source` — faqat
   *     SUPERADMIN.
   *  3. REGISTRATOR — faqat o'z filiali doirasidagi buyurtma.
   *
   * fix3b (M11/CODE-03): faqat shu HTTP PATCH yo'li ALOHIDA
   * `order.update_from_api` pattern'iga boradi — order-service uni
   * `updateFromApi` ga ulaydi (xuddi shu qoidalar xizmat qatlamida ham).
   * `order.update`, `order.update_full`, `order.update_normalized` ichki
   * chaqiruvchilar (filial jo'natmasi, logistika, finance to'lov yozuvi)
   * uchun avvalgidek oddiy `updateFull` da qoladi — ularga bu taqiqlar
   * qo'llanmasligi SHART.
   */
  private async updateOrderGuarded(
    id: string,
    dto: UpdateOrderByIdRequestDto,
    req: { user: JwtUser },
  ) {
    const roles = this.normalizeRoles(req.user.roles);
    const forbidden = this.presentFields(dto, PATCH_FORBIDDEN_FIELDS);
    if (forbidden.length) {
      throw new BadRequestException(
        `Bu maydonlarni PATCH orqali o'zgartirib bo'lmaydi: ${forbidden.join(', ')}. ` +
          "Holat sotish, bekor qilish va qaytarish amallari orqali o'zgaradi",
      );
    }
    if (!roles.includes(RoleEnum.SUPERADMIN)) {
      const superadminOnly = this.presentFields(
        dto,
        PATCH_SUPERADMIN_ONLY_FIELDS,
      );
      if (superadminOnly.length) {
        throw new ForbiddenException(
          `Bu maydonlarni faqat superadmin o'zgartira oladi: ${superadminOnly.join(', ')}`,
        );
      }
    }
    if (
      !roles.includes(RoleEnum.SUPERADMIN) &&
      !roles.includes(RoleEnum.ADMIN)
    ) {
      await this.assertOrderInRequesterBranch(
        req.user,
        id,
        "Bu buyurtma sizning filialingizga tegishli emas — uni o'zgartira olmaysiz",
      );
    }
    await this.assertAddedOrderProductsOwned(id, dto.items);

    const response = await firstValueFrom(
      this.orderClient
        .send<unknown>(
          { cmd: 'order.update_from_api' },
          {
            id,
            dto,
            requester: {
              id: req.user.sub,
              roles,
            },
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
    // T7 (B3): javobdagi operator/market telefonlari menejer/filialga
    // qaytmaydi; D5NxxpJW: pul maydonlari ham GET /orders/:id bilan bir xil.
    return projectOrderPayloadForRoles(roles, response);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete order (status-based role rules)' })
  @ApiOkResponse({ description: 'Order deleted' })
  @ApiConflictResponse({
    description:
      'A post-linked order can only be deleted before dispatch, without payment or an active return/batch',
  })
  @ApiParam({ name: 'id', description: 'Order ID (bigint)' })
  async remove(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    const roles = this.normalizeRoles(req.user.roles);
    const isSystemPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);

    // fix3 C6 (RBAC-04, CODE-01, CODE-03): market faqat O'Z buyurtmasini,
    // registrator faqat o'z filiali doirasidagisini o'chiradi. Holat
    // qoidalari (NEW/CREATED/RECEIVED) order-service'da qoladi.
    if (!isSystemPrivileged && roles.includes(RoleEnum.MARKET)) {
      const order = await this.findOrderRowForScope(id);
      const ownerMarketId = this.asStr(
        order?.market_id ?? order?.marketId,
      ).trim();
      if (order && ownerMarketId !== String(req.user.sub ?? '').trim()) {
        throw new ForbiddenException(
          "Market faqat o'z buyurtmasini o'chira oladi",
        );
      }
    } else if (!isSystemPrivileged && roles.includes(RoleEnum.REGISTRATOR)) {
      await this.assertOrderInRequesterBranch(
        req.user,
        id,
        "Bu buyurtma sizning filialingizga tegishli emas — uni o'chira olmaysiz",
      );
    }

    return firstValueFrom(
      this.orderClient
        .send<unknown>(
          { cmd: 'order.delete' },
          {
            id,
            requester: {
              id: req.user.sub,
              roles,
            },
          },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Buyurtma xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }
}
