import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Param,
  ParseEnumPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { firstValueFrom, TimeoutError, timeout } from 'rxjs';
import { BotCashierWhenTelegram } from './auth/bot-cashier.guard';
import { Roles } from './auth/roles.decorator';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Public } from './auth/public.decorator';
import { RolesGuard } from './auth/roles.guard';
import { projectOrderPayloadForRoles } from './auth/order-role-projection';
import {
  Cashbox_type,
  ExpenseCategory,
  SALARY_VIA_PAYOUT_MESSAGE,
  FinancialSource_type,
  Operation_type,
  PAYMENT_CORRECTION_ERROR_CODES,
  PaymentMethod,
  CASHBOX_RECEIPT_ERROR_CODES,
  CASHBOX_RECEIPT_FILE_FOLDER,
  CASHBOX_RECEIPT_MAX_BYTES,
  CASHBOX_RECEIPT_MESSAGES,
  Roles as RoleEnum,
  Source_type,
  PNL_DEFAULT_MONTHS,
  businessDayKey,
  fillPnlSeries,
  matchesDeclaredType,
  pnlMonthsBackStart,
  stripImageMetadata,
  toPublicUserSummary,
  type AiBalanceScreenshotMediaType,
  type AiBalanceScreenshotResponse,
  type AiReceiptExtractResponse,
  type AiReceiptMediaType,
  type PnlGranularity,
  type PnlPoint,
} from '@app/common';
import {
  CashboxAllInfoQueryDto,
  CloseShiftRequestDto,
  ShiftAccountPhotoRequestDto,
  ShiftAccountPhotoSwaggerDto,
  ShiftLatePhotoRequestDto,
  ShiftLatePhotoSwaggerDto,
  ShiftSettingsQueryDto,
  UpdateShiftSettingsRequestDto,
  CreateCashboxRequestDto,
  CurrentShiftQueryDto,
  RecordFinancialBalanceRequestDto,
  FindCashboxByUserQueryDto,
  FindHistoryQueryDto,
  FinancialBalanceDailyQueryDto,
  FinancePnlQueryDto,
  HistoryDailyQueryDto,
  PaymentsMetaQueryDto,
  FindShiftQueryDto,
  HqCourierReceivablesResponseDto,
  MainCashboxFilterQueryDto,
  MainCashboxManualRequestDto,
  MainCashboxSpendRequestDto,
  CreateCashboxExpenseCategoryRequestDto,
  UpdateCashboxExpenseCategoryRequestDto,
  OpenShiftRequestDto,
  ConvertCashboxCardRequestDto,
  CreateCashboxCardRequestDto,
  DeleteCashboxCardRequestDto,
  UpdateCashboxCardRequestDto,
  SetCashboxCardStatusRequestDto,
  TransferCashboxCardRequestDto,
  PaymentBranchToMainRequestDto,
  PaymentFromCourierRequestDto,
  CourierPaymentAckRequestDto,
  PaymentToMarketRequestDto,
  UpdateCashboxBalanceRequestDto,
  UpdatePaymentCorrectionSettingsRequestDto,
  ReversePaymentRequestDto,
  CorrectPaymentAmountRequestDto,
  UpdateReceiptSettingsRequestDto,
  UploadReceiptRequestDto,
  ReceiptSummaryQueryDto,
  UploadReceiptSwaggerDto,
  SPEND_CATEGORY_REQUIRED_MESSAGE,
} from './dto/finance.swagger.dto';
import { BodyStatusCodeInterceptor } from './body-status-code.interceptor';
import {
  ReceiptProjectionInterceptor,
  canSeeBranchLegMethod,
  canSeeReceipts,
  projectFullReceipt,
} from './finance-receipt-projection';
import {
  cashboxSpendCommentRequired,
  financialEntryCategoryRequired,
  resolveFinancialActors,
} from './financial-balance/financial-balance.util';
import {
  EXPENSE_CATEGORY_NONE,
  isExpenseCategory,
  resolveLedgerExpenseCategory,
} from '@app/common/finance/expense-category';
import {
  AiImageDecodeError,
  aiProcessedImageMaxBytes,
  downscaleAiImage,
} from './ai-order/ai-image-resize';
import {
  PDF_MIME,
  PDF_RECEIPT_UNREADABLE_MESSAGE,
  RECEIPT_FILE_TYPE_MESSAGE,
  isPdfUpload,
  pdfFirstPageToPng,
} from './cash-assistant/pdf-receipt';
import {
  buildFileLinkUrl,
  FILE_LINK_TTL_SECONDS,
  type OriginRequest,
} from './file-link';
import { fileOwnerOf } from './file-ownership';
import { buildCardLedgerReport } from './excel/finance-reports/card-ledger.report';
import {
  attachCardLedgerNames,
  fetchCardLedgerNames,
} from './excel/finance-reports/card-ledger-names';
import { fetchCardNames } from './excel/finance-reports/report-names';

/** (kiZgTybn) Smena yopish: karta qoldig'i rasmi chegaralari. */
const SHIFT_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const SHIFT_PHOTO_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);
/**
 * Imzolangan havola muddati (s) — qisqa: rasm shaxsiy (PII). Havola gateway
 * orqali ochiladi (`files/signed/:token`, `file-link.ts`) — MinIO ichki manzili
 * brauzerga chiqmaydi.
 */
const SHIFT_PHOTO_URL_TTL_SECONDS = FILE_LINK_TTL_SECONDS;
/** Yopish AI natijasini 30 s gacha kutadi (+ zaxira). */
const SHIFT_CLOSE_TIMEOUT_MS = 45000;
/** `identity.user.find_by_ids` bir chaqiruvda (identity `cleanBigintIds` chegarasi). */
const USERS_BY_IDS_CHUNK = 500;
const SHIFT_AI_TIMEOUT_MS = 60000;

interface JwtUser {
  sub: string;
  role?: string;
  roles?: string[];
  branch_id?: string | null;
}

/** `order.settlement.courier_scope` javobi (B4, order-service). */
interface CourierSettlementScope {
  hq_pending_count: number;
  hq_pending_amount: number;
  branch_pending_count: number;
  branch_pending_amount: number;
  branch_ids: string[];
  carry_amount: number;
}

/** (T6) `finance.payment_correction.context` javobi. */
interface PaymentCorrectionContext {
  payment_kind?: 'courier_payment' | 'market_payment' | 'branch_payment' | null;
  receiver_cashbox_type?: Cashbox_type | null;
  receiver_branch_id?: string | null;
  courier_id?: string | null;
  /** O'sha `Idempotency-Key` bilan tuzatish allaqachon bor. */
  replay?: boolean;
}

/** Kuryer kassasi sahifasi uchun foydalanuvchi qisqa ma'lumoti (C3). */
interface UserSummary {
  id: string;
  name: string;
  phone_number: string | null;
  role: string | null;
  status: string | null;
}

/**
 * `identity.user.find_by_id` natijasi. `not_found` — identity 404 (odatda
 * soft-delete qilingan foydalanuvchi); `unavailable` — timeout, 5xx yoki
 * bo'sh javob (holat noma'lum).
 */
type UserLookup =
  | { kind: 'found'; user: UserSummary; isCourier: boolean }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

/** Foydalanuvchining joriy (oxirgi faol) `branch_users` qatori (C3/C4). */
interface BranchAssignment {
  branch_id: string;
  /** `branch_users.role` katta harfda (COURIER / MANAGER / REGISTRATOR) yoki ''. */
  role: string;
  /** Qatorga qo'shilgan foydalanuvchi ma'lumoti (`row.user`) — bo'lsa. */
  name: string;
  phone_number: string | null;
}

/** C3 — superadmin/admin kuryer kassasi sahifasiga qo'shiladigan maydonlar. */
interface CourierReceiveInfo {
  user: UserSummary | null;
  /** null — filial yoki ledger tekshiruvi javob bermadi. */
  is_hq_courier: boolean | null;
  /** null — filial yoki ledger tekshiruvi javob bermadi. */
  can_receive: boolean | null;
  olinishi_kerak: number;
  receive_check_failed: boolean;
  counterparty: 'HQ';
}

/** RPC yukidagi primitiv qiymat → matn (obyekt, null, undefined → ''). */
function toText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : '';
}

/**
 * RPC xatosining HTTP holat kodi. Mikroservisdagi `RpcException(errorRes(...))`
 * gateway'ga oddiy `{ statusCode, message }` obyekti bo'lib keladi; gateway'ning
 * o'z `HttpException`i ham hisobga olinadi. Aniqlanmasa — null.
 */
function rpcErrorStatus(error: unknown): number | null {
  if (error instanceof HttpException) {
    return error.getStatus();
  }
  if (!error || typeof error !== 'object') {
    return null;
  }
  const obj = error as {
    statusCode?: unknown;
    status?: unknown;
    response?: unknown;
  };
  const nested =
    obj.response && typeof obj.response === 'object'
      ? (obj.response as { statusCode?: unknown })
      : null;
  for (const candidate of [obj.statusCode, obj.status, nested?.statusCode]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * RPC 404 xatosi → gateway `NotFoundException` (xabari saqlanadi). HTTP
 * javobi xom RPC obyekti uzatilgandagi bilan bir xil: 404 + o'sha matn.
 */
function toNotFoundException(
  error: unknown,
  fallbackMessage: string,
): NotFoundException {
  const message =
    error && typeof error === 'object'
      ? toText((error as { message?: unknown }).message)
      : '';
  return new NotFoundException(message || fallbackMessage);
}

/**
 * 32Sw3DfC — superadmin/admin filial kassasi sahifasida, filial smenasi
 * ochilmagan bo'lsa (ular filial smenasini ochmaydi — faqat menejer).
 */
export const BRANCH_SHIFT_MANAGER_ONLY_MESSAGE =
  'Filial menejeri smenani ochishi kerak';

/** (T6) `/history/:id` dagi `correctable` — faqat ko'rsatish uchun so'rovlar muddati. */
const CORRECTABLE_DISPLAY_TIMEOUT_MS = 1500;

/** Smena kassasi: markaziy asosiy (MAIN) kassa `user_id` si. */
const MAIN_SHIFT_CASHBOX_USER_ID = '0';

/** IjqTYQks — filial puli HQ'ga faqat HQ (superadmin/admin) qabul qilganda o'tadi (ega qarori #7). */
/** Zv3MLn0a — menejer boshqa filial kassasi kartalarini so'radi. */
export const CARD_OTHER_BRANCH_MESSAGE =
  "Siz faqat o'z filialingiz kassasi kartalarini ko'ra olasiz";
/** Zv3MLn0a — smena sozlamalari faqat superadmin. */
export const CARD_SHIFT_SETTINGS_SUPERADMIN_MESSAGE =
  "Smena sozlamalarini (rasm / AI tekshiruvi) faqat superadmin o'zgartiradi";

export const BRANCH_TO_MAIN_HQ_ONLY_MESSAGE =
  "Filial pulini bosh ofis (superadmin yoki admin) o'zi qabul qiladi — menejer bosh ofisga pul o'tkazmaydi";

/**
 * T3 — chek rasmi AI'ga KICHRAYTIRIB yuboriladi (ai-parse bilan bir xil:
 * 1568 px, EXIF yo'q, JPEG/WebP q80 → odatda ≤ 1,5 MB). Telefon JPEG'i
 * (4–5 MB) Anthropic rasm chegarasidan oshib doim `error` bo'lmasin va
 * qayta tahlil urinishlarini yemasin. Natija baribir katta (sharp yo'q) —
 * `too_large`, buzilgan fayl — `image_decode_failed` (ikkalasi `unreadable`,
 * AI chaqirilmaydi).
 */
export async function prepareReceiptAiImage(
  imageBase64: string,
  mime: string,
): Promise<
  | { image_base64: string; media_type: AiReceiptMediaType }
  | { reason: 'too_large' | 'image_decode_failed' }
> {
  const mediaType = (
    mime === 'image/jpg' ? 'image/jpeg' : mime
  ) as AiReceiptMediaType;
  try {
    const out = await downscaleAiImage(
      Buffer.from(imageBase64, 'base64'),
      mediaType,
    );
    if (out.buffer.length > aiProcessedImageMaxBytes()) {
      return { reason: 'too_large' };
    }
    return {
      image_base64: out.buffer.toString('base64'),
      media_type: out.mediaType,
    };
  } catch (error) {
    if (error instanceof AiImageDecodeError) {
      return { reason: 'image_decode_failed' };
    }
    throw error;
  }
}

/** 63HO6cBU (PR-C) — menejer o'z filiali bo'lmagan marketga. */
const BRANCH_SHARE_UNAVAILABLE_MESSAGE =
  "Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring";
/** `finance.cashbox.market_balances` bir chaqiruvdagi id chegarasi (finance: ≤ 500). */
const MARKET_BALANCES_CHUNK = 500;
const MANAGER_MARKET_FORBIDDEN_MESSAGE =
  "Bu market sizning filialingizga buyurtma topshirmaydi — to'lov bosh ofis orqali";

/** 63HO6cBU (PR-B) — filialda qo'lda kirim / chiqim yo'q. */
const BRANCH_MANUAL_CASHBOX_FORBIDDEN_MESSAGE =
  "Kassadan xarajat va kassani to'ldirish faqat bosh ofis (superadmin/admin) uchun";

@ApiTags('Finance')
@Controller('finance')
export class FinanceGatewayController {
  constructor(
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    // (kiZgTybn) Smena yopishda karta qoldig'i rasmi (file-service) va AI
    // tekshiruvi (ai-service). Ixtiyoriy: eski spec'lar usiz quradi.
    @Optional() @Inject('FILE') private readonly fileClient?: ClientProxy,
    @Optional() @Inject('AI') private readonly aiClient?: ClientProxy,
    // (gWI4gYkw) Smena hisoboti yetkazish holati — FAQAT o'qish
    // (`notification.delivery.by_dispatch`). Ixtiyoriy: eski spec'lar usiz.
    @Optional()
    @Inject('NOTIFICATION')
    private readonly notificationClient?: ClientProxy,
  ) {}

  private readonly shiftCheckLogger = new Logger('FinanceShiftCheck');

  /**
   * Xom RPC yuklaridagi rol qiymati `unknown` bo'ladi va odatda matn. Obyekt
   * kelib qolsa `String(...)` "[object Object]" beradi — shu bois faqat
   * primitivlarni matnga aylantiramiz (xulq o'zgarmaydi).
   */
  private roleToString(value: unknown): string {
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

  private async send<T = any>(
    pattern: object,
    payload: object,
    timeoutMs = 8000,
  ): Promise<T> {
    return firstValueFrom(
      this.financeClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Moliya xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private async sendIdentity<T = any>(
    pattern: object,
    payload: object,
    timeoutMs = 8000,
  ): Promise<T> {
    return firstValueFrom(
      this.identityClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Foydalanuvchilar xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private async sendOrder<T = any>(
    pattern: object,
    payload: object,
    timeoutMs = 8000,
  ): Promise<T> {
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
   * HQ «Marketga to'lov» kartasi summalari — order-service
   * `order.analytics.market_amounts` (market dashboard'i bilan bitta hisob).
   * Xatoda `null`: karta «—» ko'rsatadi, kassa va to'lov formasi ishlayveradi.
   * (2026-12-11) `confirm_hours_min/max` — sotgan filial muddatlari (Xorazm 72,
   * Andijon 48, …); `confirm_enabled: false` — market toggle'i o'chiq, karta
   * «Tasdiqlangan»siz (katta son — «Sotilgan»).
   * (2026-12-15) `sold_net` — market kassasi qoldig'i (ishorali), `confirmed` —
   * kassa − hali tasdiqlanmagan sotuvlar; kassa yo'q — eski buyurtma hisobi.
   */
  private async loadMarketSaleAmounts(marketId: string): Promise<{
    sold_net: number;
    sold_count: number;
    confirmed: number;
    confirm_hours: number;
    confirm_hours_min: number;
    confirm_hours_max: number;
    confirm_enabled: boolean;
  } | null> {
    try {
      const amounts = await this.sendOrder<Record<string, unknown>>(
        { cmd: 'order.analytics.market_amounts' },
        { market_id: String(marketId) },
      );
      const num = (value: unknown) => {
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
      };
      const soldNet = num(amounts?.sold_net);
      const confirmed = num(amounts?.confirmed);
      if (soldNet === null || confirmed === null) return null;
      const confirmHours = num(amounts?.confirm_hours) ?? 48;
      return {
        sold_net: soldNet,
        sold_count: num(amounts?.sold_count) ?? 0,
        confirmed,
        confirm_hours: confirmHours,
        confirm_hours_min: num(amounts?.confirm_hours_min) ?? confirmHours,
        confirm_hours_max: num(amounts?.confirm_hours_max) ?? confirmHours,
        confirm_enabled: amounts?.confirm_enabled !== false,
      };
    } catch {
      return null;
    }
  }

  private async sendBranch<T = any>(
    pattern: object,
    payload: object,
    timeoutMs = 8000,
  ): Promise<T> {
    return firstValueFrom(
      this.branchClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Filial xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private async attachCreatedByUsersToHistory(response: any) {
    const histories = Array.isArray(response?.data?.cashboxHistory)
      ? response.data.cashboxHistory
      : response?.data?.history;
    if (!Array.isArray(histories) || !histories.length) {
      return response;
    }

    const enrichedHistories = await this.attachCreatedByUsers(histories);
    response.data.cashboxHistory = enrichedHistories;
    if (Array.isArray(response?.data?.history)) {
      response.data.history = enrichedHistories;
    }

    return response;
  }

  private async attachCreatedByUsers(histories: any[]) {
    if (!Array.isArray(histories) || !histories.length) {
      return histories;
    }

    const createdByIds = Array.from(
      new Set(
        histories
          .map((item: any) => String(item?.created_by ?? ''))
          .filter(Boolean),
      ),
    );
    if (!createdByIds.length) {
      return histories;
    }

    // vf4513Zn — to'liq identity yozuvi EMAS: `{id, name, role,
    // phone_number}`. Ilgari market o'z kassasida kuryerning tarifi/maoshini,
    // kuryer menejer/market moliyasini ko'rardi. `getMainCashbox` filtri
    // `createdByUser.role` ni o'qiydi — u saqlanadi.
    // (2026-12-24) Bitta `identity.user.find_by_ids` (500 talik bo'lak) —
    // ilgari har `created_by` ga alohida `find_by_id` (asosiy kassa
    // tarixi `limit=10000` da yuzlab RPC). Topilmagani / xato — `null`.
    const usersMap = new Map<string, ReturnType<typeof toPublicUserSummary>>(
      createdByIds.map((id) => [id, null]),
    );
    const chunks: string[][] = [];
    for (let i = 0; i < createdByIds.length; i += USERS_BY_IDS_CHUNK) {
      chunks.push(createdByIds.slice(i, i + USERS_BY_IDS_CHUNK));
    }
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const response = await this.sendIdentity<{ data?: unknown }>(
            { cmd: 'identity.user.find_by_ids' },
            { ids: chunk },
          );
          const list = Array.isArray(response?.data) ? response.data : [];
          for (const user of list) {
            const summary = toPublicUserSummary(user);
            if (summary && usersMap.has(summary.id)) {
              usersMap.set(summary.id, summary);
            }
          }
        } catch {
          // fail-open: shu bo'lak foydalanuvchilari `null`.
        }
      }),
    );
    return histories.map((item: any) => ({
      ...item,
      createdByUser: usersMap.get(String(item?.created_by ?? '')) ?? null,
      created_by_user: usersMap.get(String(item?.created_by ?? '')) ?? null,
    }));
  }

  /**
   * Moliyaviy daftar (financial balance) qatorlariga KIM kiritganini qo'shadi
   * (4WeT0Tv5). ⚠️ To'liq identity yozuvi EMAS — faqat `{ id, name, role }`:
   * javob jadval va Excelga chiqadi, foydalanuvchining boshqa maydonlari
   * (telefon, token, tarif) bu yerga kerak emas. Avtomatik yozuvlarda
   * (`created_by` yo'q) — `null`.
   */
  private async attachFinancialActors(response: any) {
    const data = response?.data;
    const rows: unknown = data?.items ?? data?.rows ?? data?.history;
    if (!Array.isArray(rows) || !rows.length) {
      return response;
    }

    const actors = await resolveFinancialActors(
      rows.map((row: { created_by?: unknown }) => row?.created_by),
      (id) =>
        this.sendIdentity<{ data?: unknown }>(
          { cmd: 'identity.user.find_by_id' },
          { id },
        ),
    );
    const enriched = rows.map((row: Record<string, unknown>) => ({
      ...row,
      created_by_user:
        actors.get(String((row?.created_by as string | number) ?? '')) ?? null,
    }));
    for (const key of ['items', 'rows', 'history'] as const) {
      if (Array.isArray(data[key])) data[key] = enriched;
    }
    return response;
  }

  private async attachCreatedByUsersToHistoryResponse(response: any) {
    const data = response?.data;
    if (!data || typeof data !== 'object') {
      return response;
    }

    if (Array.isArray(data.items)) {
      data.items = await this.attachCreatedByUsers(data.items);
    }
    if (Array.isArray(data.history)) {
      data.history = await this.attachCreatedByUsers(data.history);
    }
    if (Array.isArray(data.cashboxHistory)) {
      data.cashboxHistory = await this.attachCreatedByUsers(
        data.cashboxHistory,
      );
    }
    if (Array.isArray(data.allCashboxHistories)) {
      data.allCashboxHistories = await this.attachCreatedByUsers(
        data.allCashboxHistories,
      );
    }

    return response;
  }

  private getUserRoles(user: JwtUser | undefined) {
    return Array.from(
      new Set(
        [...(Array.isArray(user?.roles) ? user.roles : []), user?.role]
          .map((item) =>
            String(item ?? '')
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean),
      ),
    );
  }

  private hasRole(user: JwtUser | undefined, role: RoleEnum) {
    return this.getUserRoles(user).some(
      (item) => String(item ?? '').toLowerCase() === String(role).toLowerCase(),
    );
  }

  private isPrivileged(user: JwtUser | undefined) {
    return (
      this.hasRole(user, RoleEnum.SUPERADMIN) ||
      this.hasRole(user, RoleEnum.ADMIN)
    );
  }

  private isManager(user: JwtUser | undefined) {
    return this.hasRole(user, RoleEnum.MANAGER) && !this.isPrivileged(user);
  }

  private extractBranchId(user: Record<string, any> | JwtUser | undefined) {
    return String(
      (user as any)?.branch_id ??
        (user as any)?.branchId ??
        (user as any)?.branch?.id ??
        (user as any)?.branch?.branch_id ??
        '',
    );
  }

  private toRequester(user: JwtUser | undefined) {
    return {
      id: String(user?.sub ?? ''),
      roles: this.getUserRoles(user),
      branch_id: user?.branch_id ?? null,
    };
  }

  /**
   * Foydalanuvchining joriy (oxirgi faol) `branch_users` qatori — filial VA
   * rol bilan. `branch.user.find_by_user` faqat `branch_users` ni o'qiydi
   * (identity'ga qaramaydi), shuning uchun identity'da soft-delete qilingan
   * kuryerning qatori ham qaytadi (o'chirish `branch_users` ga tegmaydi).
   * Xatoni YUTMAYDI: pul tekshiruvida "filial xizmati javob bermadi" bilan
   * "filialga biriktirilmagan" farqlanishi shart. Biriktiruv yo'q → null.
   */
  private async findBranchAssignmentOrThrow(
    userId: string,
    requester?: JwtUser,
    timeoutMs?: number,
  ): Promise<BranchAssignment | null> {
    const response = await this.sendBranch<{
      data?: Record<string, any> | null;
    }>(
      { cmd: 'branch.user.find_by_user' },
      { user_id: userId, requester: this.toRequester(requester) },
      timeoutMs,
    );
    const row = response?.data;
    const branchId = row ? this.extractBranchId(row) : '';
    if (!row || !branchId) {
      return null;
    }
    const rowUser =
      row.user && typeof row.user === 'object'
        ? (row.user as Record<string, unknown>)
        : null;
    return {
      branch_id: branchId,
      role: toText(row.role).trim().toUpperCase(),
      name: toText(rowUser?.name),
      phone_number: toText(rowUser?.phone_number) || null,
    };
  }

  /**
   * Foydalanuvchining joriy (oxirgi faol `branch_users` qatori) filiali.
   * Xatoni YUTMAYDI. Biriktiruv yo'q → ''.
   */
  private async findBranchIdByUserIdOrThrow(
    userId: string,
    requester?: JwtUser,
  ): Promise<string> {
    const assignment = await this.findBranchAssignmentOrThrow(
      userId,
      requester,
    );
    return assignment?.branch_id ?? '';
  }

  private async resolveBranchIdByUserId(
    userId: string,
    requester?: JwtUser,
  ): Promise<string> {
    try {
      return await this.findBranchIdByUserIdOrThrow(userId, requester);
    } catch {
      return '';
    }
  }

  /** So'rovchining o'z filiali: JWT'dagi `branch_id`, bo'lmasa branch_users. */
  private async resolveOwnBranchId(user: JwtUser): Promise<string> {
    return (
      this.extractBranchId(user) ||
      (await this.resolveBranchIdByUserId(String(user.sub), user))
    );
  }

  /**
   * Superadmin/admin kuryerdan naqd olishidagi rad javoblari (C4). Matnlar
   * frontend va E2E bilan kelishilgan — o'zgartirilmasin.
   */
  private static readonly NOT_A_COURIER_MESSAGE =
    'Bu foydalanuvchi courier emas';
  private static readonly BRANCH_COURIER_NOT_RECEIVABLE_MESSAGE =
    'Bu kuryer filialga tegishli — pulni filial menejeri qabul qiladi (kuryer → filial → bosh ofis)';
  private static readonly RECEIVE_CHECK_UNAVAILABLE_MESSAGE =
    "Tekshiruv xizmati javob bermadi, keyinroq urinib ko'ring";
  /** C3 — menejer boshqa filial (HQ, ota filial) kuryeridan naqd olmoqchi. */
  private static readonly COURIER_NOT_IN_MANAGER_BRANCH_MESSAGE =
    'Bu kuryer sizning filialingizga tegishli emas';

  /** `branch_users.role` dagi kuryer qiymati (BranchUserRole.COURIER). */
  private static readonly COURIER_BRANCH_ROLE = 'COURIER';

  /** `branch_users.role` dagi menejer qiymati (BranchUserRole.MANAGER). */
  private static readonly MANAGER_BRANCH_ROLE = 'MANAGER';
  /** C3: identity'da soft-delete qilingan (404) foydalanuvchi holati. */
  private static readonly DELETED_USER_STATUS = 'deleted';

  /** HQ id si o'zgarmaydi (tizimda bitta HQ) — qisqa kesh yetarli. */
  private static readonly HQ_BRANCH_CACHE_TTL_MS = 60_000;
  private hqBranchIdCache: { id: string; at: number } | null = null;

  /**
   * HQ filial id si (`branch.find_hq`), 60 s keshlanadi. Xato YUTILMAYDI —
   * chaqiruvchi hal qiladi (to'lov tekshiruvi 503 qaytaradi).
   */
  private async resolveHqBranchId(timeoutMs?: number): Promise<string> {
    const cached = this.hqBranchIdCache;
    if (
      cached &&
      Date.now() - cached.at < FinanceGatewayController.HQ_BRANCH_CACHE_TTL_MS
    ) {
      return cached.id;
    }
    const response = await this.sendBranch<{
      data?: { id?: string | number } | null;
    }>({ cmd: 'branch.find_hq' }, {}, timeoutMs);
    const hqBranchId = String(response?.data?.id ?? '').trim();
    if (!hqBranchId) {
      throw new NotFoundException('Bosh ofis topilmadi');
    }
    this.hqBranchIdCache = { id: hqBranchId, at: Date.now() };
    return hqBranchId;
  }

  /** Identity foydalanuvchisi kuryermi (`roles[]` yoki `role`). */
  private isCourierIdentity(user: Record<string, any>): boolean {
    const roleList = Array.isArray(user.roles)
      ? user.roles
      : user.role
        ? [user.role]
        : [];
    return roleList.some(
      (role: unknown) =>
        this.roleToString(role).toLowerCase() === RoleEnum.COURIER,
    );
  }

  /**
   * `courier_id` haqiqatan kuryer foydalanuvchimi (identity). Menejer va
   * superadmin/admin to'lov yo'llari uchun BITTA tekshiruv (C4). Identity
   * xatolari (404, timeout) o'zgarishsiz uzatiladi — soft-delete (404) ni
   * faqat superadmin/admin yo'li (`assertHqCourierReceivable`) hal qiladi.
   */
  private async assertCourierUser(courierId: string): Promise<void> {
    const courierResponse = await this.sendIdentity<{
      data?: Record<string, any>;
    }>({ cmd: 'identity.user.find_by_id' }, { id: courierId });
    const courier = courierResponse?.data;
    if (!courier) {
      throw new ForbiddenException('Courier topilmadi');
    }
    if (!this.isCourierIdentity(courier)) {
      throw new ForbiddenException(
        FinanceGatewayController.NOT_A_COURIER_MESSAGE,
      );
    }
  }

  /**
   * HQ filial id si va kuryerning joriy (oxirgi faol) filial qatori —
   * parallel. Xatolar YUTILMAYDI (C4 → 503, C3 → receive_check_failed).
   */
  private async loadCourierPlacement(
    courierId: string,
    requester?: JwtUser,
  ): Promise<{ hqBranchId: string; assignment: BranchAssignment | null }> {
    const [hqBranchId, assignment] = await Promise.all([
      this.resolveHqBranchId(),
      this.findBranchAssignmentOrThrow(courierId, requester),
    ]);
    return { hqBranchId, assignment };
  }

  /**
   * C3 (defense in depth) — menejer naqd qabul qilishidan OLDINGI qat'iy
   * tekshiruv: kuryerning FAOL `branch_users` qatori AYNAN menejerning
   * filialida bo'lishi shart. Ajdod filiallar (HQ, ota filial) hisobga
   * OLINMAYDI — branch-service resolver'iga (`resolve_for_manager`)
   * bog'liq emas.
   *
   * ⚠️ NEGA. Ilgari yagona tekshiruv `canManagerAccessUser` edi: u
   * resolver'ning ajdodlar bo'ylab yurishiga tayanardi va zanjir doim HQ'ga
   * yetgani uchun istalgan menejer HQ kuryerining naqdini o'z filial
   * kassasiga "qabul qila olardi"; FIFO esa HQ qatorlarini BRANCH_SETTLED
   * ("naqd HQ'da") qilardi — pul HQ daftaridan yo'qolardi (audit M7/RBAC-07).
   *
   * `branch.user.find_by_user` menejerga boshqa foydalanuvchining qatorini
   * bermaydi (403), shuning uchun menejerning O'Z filiali qatorlari
   * o'qiladi. Filial xizmati javob bermasa pul KO'CHIRILMAYDI (503); 4xx →
   * 403 (kuryer bu filialda emas).
   */
  private async assertCourierInManagerBranch(
    courierId: string,
    managerBranchId: string,
    manager: JwtUser,
  ): Promise<void> {
    let rows: unknown[];
    try {
      const response = await this.sendBranch<{ data?: unknown }>(
        { cmd: 'branch.user.find_by_branch' },
        { branch_id: managerBranchId, requester: this.toRequester(manager) },
      );
      rows = Array.isArray(response?.data) ? response.data : [];
    } catch (error) {
      const status = rpcErrorStatus(error);
      if (status !== null && status >= 400 && status < 500) {
        throw new ForbiddenException(
          FinanceGatewayController.COURIER_NOT_IN_MANAGER_BRANCH_MESSAGE,
        );
      }
      throw new ServiceUnavailableException(
        FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
      );
    }
    const assigned = rows.some((row) => {
      if (!row || typeof row !== 'object') {
        return false;
      }
      const record = row as Record<string, unknown>;
      const rowBranchId = toText(record.branch_id);
      return (
        toText(record.user_id) === String(courierId) &&
        record.isDeleted !== true &&
        (!rowBranchId || rowBranchId === String(managerBranchId))
      );
    });
    if (!assigned) {
      throw new ForbiddenException(
        FinanceGatewayController.COURIER_NOT_IN_MANAGER_BRANCH_MESSAGE,
      );
    }
  }

  /**
   * O'chirilgan kuryer uchun isbot: FOR_COURIER kassasi bormi. 404 → false;
   * boshqa xato (timeout, 5xx) → 503 — tekshirib bo'lmadi, pul KO'CHIRILMAYDI.
   */
  private async courierCashboxExists(courierId: string): Promise<boolean> {
    try {
      const response = await this.send<{ data?: { id?: unknown } | null }>(
        { cmd: 'finance.cashbox.find_by_user' },
        { user_id: courierId, cashbox_type: Cashbox_type.FOR_COURIER },
      );
      return Boolean(toText(response?.data?.id));
    } catch (error) {
      if (rpcErrorStatus(error) === 404) {
        return false;
      }
      throw new ServiceUnavailableException(
        FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
      );
    }
  }

  /**
   * B4 — kuryerning PENDING savdosi HQ / filial kesimida (order-service).
   * `.catch` YO'Q: xato va timeout chaqiruvchiga chiqadi. Javob shakli buzuq
   * bo'lsa ham xato — "filial qatori yo'q" deb taxmin QILINMAYDI.
   */
  private async loadCourierSettlementScope(
    courierId: string,
  ): Promise<CourierSettlementScope> {
    const response = await this.sendOrder<{
      data?: Partial<CourierSettlementScope> | null;
    }>({ cmd: 'order.settlement.courier_scope' }, { courier_id: courierId });
    const data = response?.data;
    const branchPendingCount = Number(data?.branch_pending_count);
    if (!data || !Number.isFinite(branchPendingCount)) {
      throw new Error("order.settlement.courier_scope: javob shakli noto'g'ri");
    }
    return {
      hq_pending_count: Number(data.hq_pending_count ?? 0) || 0,
      hq_pending_amount: Number(data.hq_pending_amount ?? 0) || 0,
      branch_pending_count: branchPendingCount,
      branch_pending_amount: Number(data.branch_pending_amount ?? 0) || 0,
      branch_ids: Array.isArray(data.branch_ids)
        ? data.branch_ids.map((id) => String(id))
        : [],
      carry_amount: Number(data.carry_amount ?? 0) || 0,
    };
  }

  /**
   * C4 — superadmin/admin kuryerdan naqdni FAQAT HQ kuryeridan va faqat
   * kuryerda filialga tegishli topshirilmagan savdo bo'lmasa oladi (naqd
   * to'g'ridan-to'g'ri MAIN'ga tushadi).
   *
   * ⚠️ NEGA. Filial kuryerining naqdi zanjir bo'ylab keladi: kuryer →
   * filial menejeri → HQ. Superadmin undan to'g'ridan-to'g'ri olsa FIFO
   * filial qatorlarini COURIER_SETTLED qiladi, naqd esa MAIN'da bo'ladi —
   * filialda hech qachon yopilmaydigan soxta qarz paydo bo'ladi (jonli
   * tasdiqlangan). Summa chegarasi — kuryer kassasi (finance-service).
   * Tekshiruv xizmatlaridan biri javob bermasa pul KO'CHIRILMAYDI (503).
   *
   * O'CHIRILGAN (soft-delete) KURYER. Identity uni 404 bilan rad etadi, lekin
   * `branch_users` qatori ham, FOR_COURIER kassasidagi naqd ham joyida qoladi.
   * 404 da to'xtasak bu naqd hech qachon olinmaydi. Shuning uchun kuryerlikni
   * identity o'rniga joriy filial qatori (roli COURIER, filiali HQ) va kuryer
   * kassasining mavjudligi isbotlaydi; filialga tegishli PENDING tekshiruvi
   * odatdagidek. Isbot bo'lmasa — avvalgi javob: faol qator yoki kassa yo'q →
   * identity'ning 404 i, qator boshqa rolda → 403, filialda → 403. Tirik,
   * lekin kuryer bo'lmagan foydalanuvchi — avvalgidek 403.
   */
  private async assertHqCourierReceivable(
    courierId: string,
    requester: JwtUser,
  ): Promise<void> {
    // 1) Identity. Tirik foydalanuvchi kuryer bo'lmasa 403 (filialga
    //    bormaymiz). 404 — soft-delete: qaror filial qatoriga o'tadi. Boshqa
    //    xatolar (timeout, 5xx) avvalgidek o'zgarishsiz uzatiladi.
    let deletedUserError: NotFoundException | null = null;
    try {
      await this.assertCourierUser(courierId);
    } catch (error) {
      if (rpcErrorStatus(error) !== 404) {
        throw error;
      }
      deletedUserError = toNotFoundException(error, 'User topilmadi');
    }

    // 2) Filial: kuryerning joriy qatori HQ'da bo'lishi shart.
    let placement: { hqBranchId: string; assignment: BranchAssignment | null };
    try {
      placement = await this.loadCourierPlacement(courierId, requester);
    } catch {
      throw new ServiceUnavailableException(
        FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
      );
    }
    const { hqBranchId, assignment } = placement;
    if (deletedUserError) {
      if (!assignment) {
        throw deletedUserError;
      }
      if (assignment.role !== FinanceGatewayController.COURIER_BRANCH_ROLE) {
        throw new ForbiddenException(
          FinanceGatewayController.NOT_A_COURIER_MESSAGE,
        );
      }
    }
    if (!assignment || assignment.branch_id !== hqBranchId) {
      throw new ForbiddenException(
        FinanceGatewayController.BRANCH_COURIER_NOT_RECEIVABLE_MESSAGE,
      );
    }
    if (deletedUserError && !(await this.courierCashboxExists(courierId))) {
      throw deletedUserError;
    }

    // 3) Ledger: filialga tegishli topshirilmagan savdo bo'lmasligi shart.
    let scope: CourierSettlementScope;
    try {
      scope = await this.loadCourierSettlementScope(courierId);
    } catch {
      throw new ServiceUnavailableException(
        FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
      );
    }
    if (scope.branch_pending_count > 0) {
      throw new BadRequestException(
        `Kuryerda filialga tegishli ${scope.branch_pending_count} ta topshirilmagan savdo bor — ularni filial menejeri qabul qiladi`,
      );
    }
  }

  /**
   * Foydalanuvchi qisqa ma'lumoti (identity) va holati: topildi / 404
   * (soft-delete qilingan) / javob yo'q (timeout, 5xx, bo'sh javob).
   */
  private async lookupUserSummary(userId: string): Promise<UserLookup> {
    let user: Record<string, any> | null | undefined;
    try {
      const response = await this.sendIdentity<{
        data?: Record<string, any> | null;
      }>({ cmd: 'identity.user.find_by_id' }, { id: userId });
      user = response?.data;
    } catch (error) {
      return rpcErrorStatus(error) === 404
        ? { kind: 'not_found' }
        : { kind: 'unavailable' };
    }
    if (!user) {
      return { kind: 'unavailable' };
    }
    return {
      kind: 'found',
      user: {
        id: toText(user.id) || userId,
        name: toText(user.name),
        phone_number: toText(user.phone_number) || null,
        role: this.roleToString(user.role) || null,
        status: toText(user.status) || null,
      },
      isCourier: this.isCourierIdentity(user),
    };
  }

  /** Foydalanuvchi qisqa ma'lumoti (identity). Xato yoki topilmasa — null. */
  private async loadUserSummary(userId: string): Promise<UserSummary | null> {
    const lookup = await this.lookupUserSummary(userId);
    return lookup.kind === 'found' ? lookup.user : null;
  }

  /**
   * C3 — identity'da soft-delete qilingan (404) kuryer uchun `user`. Identity
   * endi hech narsa bermaydi: ism va telefon — filial qatorida bo'lsa o'sha
   * yerdan, aks holda '' / null.
   */
  private deletedCourierSummary(
    courierId: string,
    assignment: BranchAssignment | null,
  ): UserSummary {
    return {
      id: courierId,
      name: assignment?.name ?? '',
      phone_number: assignment?.phone_number ?? null,
      role: RoleEnum.COURIER,
      status: FinanceGatewayController.DELETED_USER_STATUS,
    };
  }

  /**
   * C3 — superadmin/admin uchun kuryer kassasi sahifasi (`cashbox_type=couriers`):
   * ism-familiya va "Qabul qilinishi kerak" summasi router state'siz (F5,
   * ulashilgan havola) ham to'g'ri chiqishi uchun. Qoidalar C4 bilan BIR XIL:
   *   • is_hq_courier — kuryer (tirik bo'lsa identity roli; soft-delete —
   *     identity 404 — bo'lsa filial qatori roli COURIER) va joriy filial
   *     qatori HQ'da;
   *   • can_receive — HQ kuryeri VA filialga tegishli PENDING savdo yo'q;
   *   • olinishi_kerak — can_receive bo'lsa kassadagi musbat balans, aks holda 0;
   *   • receive_check_failed — filial yoki ledger (order) tekshiruvi javob
   *     bermadi: is_hq_courier va can_receive = null (noma'lum),
   *     olinishi_kerak = musbat balans. Frontend formani ogohlantirish bilan
   *     ko'rsatadi, to'lovning o'zi C4 da 503 matni bilan to'xtaydi — sahifa
   *     jimgina "0 / olib bo'lmaydi" demaydi.
   * Identity javob bermasa `user` null va rol `couriers` kassasining o'zidan
   * (kuryer) olinadi; 404 bo'lsa `user.status = 'deleted'`.
   */
  private async buildCourierReceiveInfo(
    courierId: string,
    cashbox: { balance?: unknown } | null | undefined,
    requester?: JwtUser,
  ): Promise<CourierReceiveInfo> {
    const [identity, placement] = await Promise.all([
      this.lookupUserSummary(courierId),
      this.loadCourierPlacement(courierId, requester).catch(() => null),
    ]);
    const isDeletedUser = identity.kind === 'not_found';
    const user =
      identity.kind === 'found'
        ? identity.user
        : isDeletedUser
          ? this.deletedCourierSummary(courierId, placement?.assignment ?? null)
          : null;
    const balance = Number(cashbox?.balance ?? 0);
    const positiveBalance = Number.isFinite(balance) ? Math.max(0, balance) : 0;
    const checked = (
      isHqCourier: boolean,
      canReceive: boolean,
    ): CourierReceiveInfo => ({
      user,
      is_hq_courier: isHqCourier,
      can_receive: canReceive,
      olinishi_kerak: canReceive ? positiveBalance : 0,
      receive_check_failed: false,
      counterparty: 'HQ',
    });
    const checkFailed = (): CourierReceiveInfo => ({
      user,
      is_hq_courier: null,
      can_receive: null,
      olinishi_kerak: positiveBalance,
      receive_check_failed: true,
      counterparty: 'HQ',
    });

    // Tirik, lekin kuryer emas — HQ kuryeri emas (C4: 403); filial natijasi
    // bu yerda ahamiyatsiz.
    if (identity.kind === 'found' && !identity.isCourier) {
      return checked(false, false);
    }
    if (!placement) {
      return checkFailed();
    }
    const { hqBranchId, assignment } = placement;
    const isHqCourier =
      assignment !== null &&
      assignment.branch_id === hqBranchId &&
      (!isDeletedUser ||
        assignment.role === FinanceGatewayController.COURIER_BRANCH_ROLE);
    if (!isHqCourier) {
      return checked(false, false);
    }
    try {
      const scope = await this.loadCourierSettlementScope(courierId);
      return checked(true, scope.branch_pending_count === 0);
    } catch {
      return checkFailed();
    }
  }

  /**
   * Kuryerlarning identity ma'lumoti BITTA so'rovda
   * (`identity.courier.find_by_ids`). Xato bo'lsa bo'sh Map — chaqiruvchi
   * filial qatori ma'lumotiga tushadi. Soft-delete qilingan kuryer bu
   * javobda bo'lmaydi (identity faqat `isDeleted=false` ni qaytaradi).
   */
  private async loadCourierIdentities(
    ids: string[],
  ): Promise<Map<string, Record<string, unknown>>> {
    const byId = new Map<string, Record<string, unknown>>();
    if (!ids.length) {
      return byId;
    }
    try {
      const response = await this.sendIdentity<{ data?: unknown }>(
        { cmd: 'identity.courier.find_by_ids' },
        { ids },
      );
      const users: unknown[] = Array.isArray(response?.data)
        ? response.data
        : [];
      for (const user of users) {
        if (!user || typeof user !== 'object') {
          continue;
        }
        const record = user as Record<string, unknown>;
        const id = toText(record.id).trim();
        if (id) {
          byId.set(id, record);
        }
      }
    } catch {
      // Identity javob bermadi — ism/telefon filial qatoridan olinadi.
    }
    return byId;
  }

  /**
   * C1 — HQ kuryerlari va ularning kassasidagi naqd (superadmin/admin
   * "Qabul qilinishi kerak" oynasi uchun).
   *
   * ⚠️ GET /couriers ustiga QURILMAYDI: u identity'da 100 talik sahifani
   * filial filtridan OLDIN oladi, ya'ni HQ kuryerlari ro'yxatdan jimgina
   * tushib qolardi. Bu yerda manba — HQ'ning faol `branch_users` qatorlari.
   * Ism/telefon/status: identity (bitta batch so'rov, bo'lsa) → branch_users
   * qatori ma'lumoti (`row.user`) → ''. Soft-delete qilingan kuryerni
   * identity bermaydi, lekin uning qatori va puli qoladi — u ro'yxatda
   * (odatda ismsiz) ko'rinadi va C4 orqali qabul qilinadi. Bloklangan/nofaol
   * kuryer ham qoladi: puli bor ekan, u ko'rinishi shart. Kassa xato bersa
   * balans 0.
   */
  private async buildHqCourierReceivables(requester?: JwtUser) {
    type BranchUserRow = {
      user_id?: string | number | null;
      role?: string | null;
      user?: {
        name?: unknown;
        phone_number?: unknown;
        status?: unknown;
      } | null;
    };
    type CourierCashbox = {
      id?: string | number | null;
      balance?: unknown;
      balance_cash?: unknown;
      balance_card?: unknown;
    };

    const hqBranchId = await this.resolveHqBranchId();
    const branchUsersResponse = await this.sendBranch<{
      data?: BranchUserRow[];
    }>(
      { cmd: 'branch.user.find_by_branch' },
      { branch_id: hqBranchId, requester: this.toRequester(requester) },
    );
    const branchUsers = Array.isArray(branchUsersResponse?.data)
      ? branchUsersResponse.data
      : [];

    const seen = new Set<string>();
    const courierIds: Array<{ userId: string; row: BranchUserRow }> = [];
    for (const row of branchUsers) {
      const userId = String(row?.user_id ?? '').trim();
      if (
        userId &&
        !seen.has(userId) &&
        String(row?.role ?? '').toUpperCase() ===
          FinanceGatewayController.COURIER_BRANCH_ROLE
      ) {
        seen.add(userId);
        courierIds.push({ userId, row });
      }
    }

    const toAmount = (value: unknown) => {
      const amount = Number(value ?? 0);
      return Number.isFinite(amount) ? amount : 0;
    };
    const [identityUsers, cashboxes] = await Promise.all([
      this.loadCourierIdentities(courierIds.map(({ userId }) => userId)),
      Promise.all(
        courierIds.map(({ userId }) =>
          this.send<{ data?: CourierCashbox | null }>(
            { cmd: 'finance.cashbox.find_by_user' },
            { user_id: userId, cashbox_type: Cashbox_type.FOR_COURIER },
          )
            .then((response) => response?.data ?? null)
            .catch(() => null),
        ),
      ),
    ]);
    const items = courierIds.map(({ userId, row }, index) => {
      const cashbox = cashboxes[index];
      // Manba tartibi: identity → branch_users qatori ma'lumoti → ''.
      const identityUser = identityUsers.get(userId) ?? null;
      const rowUser = row?.user ?? null;
      const balance = cashbox?.id ? toAmount(cashbox.balance) : 0;
      return {
        id: userId,
        name: toText(identityUser?.name) || toText(rowUser?.name),
        phone_number:
          toText(identityUser?.phone_number) ||
          toText(rowUser?.phone_number) ||
          null,
        status: toText(identityUser?.status) || toText(rowUser?.status),
        balance,
        cashbox: {
          id: String(cashbox?.id ?? ''),
          balance,
          balance_cash: toAmount(cashbox?.balance_cash),
          balance_card: toAmount(cashbox?.balance_card),
        },
      };
    });

    const receivable = items
      .filter((item) => item.balance > 0)
      .sort((a, b) => b.balance - a.balance || Number(a.id) - Number(b.id));

    return {
      items: receivable,
      total: receivable.length,
      hq_branch_id: hqBranchId,
    };
  }

  private async resolveManagerBranchCashboxId(
    manager: JwtUser | undefined,
    requestedId: string,
  ): Promise<string> {
    if (!manager?.sub) {
      return '';
    }

    const response = await this.sendBranch<{
      data?: { branch_id?: string } | null;
    }>(
      { cmd: 'branch.cashbox.resolve_for_manager' },
      {
        requested_id: requestedId,
        requester: this.toRequester(manager),
      },
    );
    const resolvedBranchId = String(response?.data?.branch_id ?? '');

    const managerBranchId =
      this.extractBranchId(manager) ||
      (await this.resolveBranchIdByUserId(String(manager.sub), manager));
    if (!managerBranchId) {
      return '';
    }

    /**
     * C3 (defense in depth): resolver javobi faqat menejerning O'Z filiali
     * bo'lsa qabul qilinadi. Eski resolver ajdod filiallarni (zanjir doim
     * HQ'ga yetadi) ham qaytarardi — HQ kuryeri id si bilan menejer HQ filial
     * kassasini ko'rardi va naqdini "qabul qila olardi" (audit M7/RBAC-07).
     */
    if (resolvedBranchId) {
      return resolvedBranchId === String(managerBranchId)
        ? resolvedBranchId
        : '';
    }

    /**
     * C3 (audit M7/RBAC-07): FAQAT menejerning o'zi yoki o'z filiali. Ilgari
     * bu yerda ota filial (id si yoki uning menejeri id si) ham ochilardi —
     * ya'ni menejer ota filial (oxir-oqibat HQ) kassasini ko'ra olardi va
     * kuryer id si ota filial id si bilan raqamda mos kelsa, unga kirish
     * berilardi. Ajdodlar endi hisobga olinmaydi.
     */
    if (
      String(requestedId) === String(manager.sub) ||
      String(requestedId) === String(managerBranchId)
    ) {
      return managerBranchId;
    }

    return '';
  }

  private async isUserAssignedToBranch(
    branchId: string,
    userId: string,
    requester?: JwtUser,
  ): Promise<boolean> {
    if (!branchId || !userId) {
      return false;
    }
    try {
      const branchUsersResponse = await this.sendBranch<{ data?: any[] }>(
        { cmd: 'branch.user.find_by_branch' },
        { branch_id: branchId, requester: this.toRequester(requester) },
      );
      const branchUsers = Array.isArray(branchUsersResponse?.data)
        ? branchUsersResponse.data
        : [];
      return branchUsers.some(
        (row: any) => String(row?.user_id ?? '') === String(userId),
      );
    } catch {
      return false;
    }
  }

  private async canManagerAccessUser(
    manager: JwtUser | undefined,
    userId: string,
  ) {
    if (!manager?.sub) {
      return false;
    }
    if (String(userId) === String(manager.sub)) {
      return true;
    }

    const accessibleBranchId = await this.resolveManagerBranchCashboxId(
      manager,
      userId,
    );
    if (accessibleBranchId) {
      return true;
    }

    try {
      let managerBranchId = this.extractBranchId(manager);
      if (!managerBranchId) {
        managerBranchId = await this.resolveBranchIdByUserId(
          String(manager.sub),
          manager,
        );
      }
      if (!managerBranchId) {
        try {
          const managerResponse = await this.sendIdentity<{
            data?: Record<string, any>;
          }>({ cmd: 'identity.user.find_by_id' }, { id: manager.sub });
          managerBranchId = this.extractBranchId(managerResponse?.data);
        } catch {
          managerBranchId = '';
        }
      }
      if (managerBranchId && String(userId) === String(managerBranchId)) {
        return true;
      }

      const userResponse = await this.sendIdentity<{
        data?: Record<string, any>;
      }>({ cmd: 'identity.user.find_by_id' }, { id: userId });
      const targetUser = userResponse?.data;
      if (!targetUser) {
        return false;
      }

      let targetBranchId = this.extractBranchId(targetUser);
      if (!targetBranchId) {
        targetBranchId = await this.resolveBranchIdByUserId(
          String(userId),
          manager,
        );
      }

      if (
        managerBranchId &&
        targetBranchId &&
        managerBranchId === targetBranchId
      ) {
        return true;
      }

      if (managerBranchId) {
        const assigned = await this.isUserAssignedToBranch(
          managerBranchId,
          String(userId),
          manager,
        );
        if (assigned) {
          return true;
        }
      }

      return false;
    } catch {
      return false;
    }
  }

  private async loadCashboxHistory(
    cashboxId: string,
    query: {
      page?: number;
      limit?: number;
      sourceTypes?: string;
      source_types?: string;
      fromDate?: string;
      toDate?: string;
      payment_method?: string;
      card_id?: string;
    },
    /** T3 — `receipt` bloki (faqat SA/admin/menejer; finance sukut — yo'q). */
    includeReceipts = false,
  ): Promise<any[]> {
    if (!cashboxId) {
      return [];
    }
    const historyResponse = await this.send(
      { cmd: 'finance.history.find_all' },
      {
        cashbox_id: cashboxId,
        page: query.page,
        limit: query.limit,
        sourceTypes: query.sourceTypes,
        source_types: query.source_types,
        // FE-PAY-04 / C2: sana filtri (Toshkent kuni — finance'da).
        from_date: query.fromDate,
        to_date: query.toDate,
        // KRN902pg — «To'lov usuli» / «Karta».
        payment_method: query.payment_method,
        card_id: query.card_id,
        include_receipts: includeReceipts,
      },
    );
    const histories = historyResponse?.data?.items ?? [];
    return this.attachCreatedByUsers(histories);
  }

  private async buildManagerSettlement(
    user: JwtUser,
    query?: { fromDate?: string; toDate?: string },
  ) {
    let managerBranchId = this.extractBranchId(user);
    if (!managerBranchId) {
      managerBranchId = await this.resolveBranchIdByUserId(
        String(user.sub),
        user,
      );
    }

    const ownCashboxResponse = await this.send(
      { cmd: 'finance.cashbox.my' },
      {
        user_id: user.sub,
        branch_id: managerBranchId || null,
        roles: user.roles ?? [],
        ...query,
      },
    );
    const ownCashbox =
      ownCashboxResponse?.data?.cashbox ?? ownCashboxResponse?.data ?? null;
    const kassa = Number(ownCashbox?.balance ?? 0);

    const managerProfileRes = await this.sendIdentity<{
      data?: Record<string, any>;
    }>({ cmd: 'identity.user.find_by_id' }, { id: user.sub });
    const managerProfile = managerProfileRes?.data ?? {};
    if (!managerBranchId) {
      managerBranchId = this.extractBranchId(managerProfile);
    }

    /**
     * ⚠️ AUDIT C1/C2 — BU BLOK QAYTA YOZILDI.
     *
     * Ilgari bu yerda: har bir kuryer uchun alohida identity chaqiruvi, har
     * biri uchun yana alohida kassa chaqiruvi (20 kuryerli filialda ~45 RMQ
     * borib-kelishi), so'ng `order.find_all` ni IKKI marta 5 000 qator bilan
     * chaqirib (~6 MB ma'lumot) JS'da qo'shib chiqish bor edi. Ikki oqibati:
     *   • sekin — va u order-service bilan bitta event loop'ni bo'lishgani
     *     uchun sotuv kechikishini ham oshirardi;
     *   • NOTO'G'RI — filialning jamlanma buyurtmalari 5 000 dan oshgan kuni
     *     summa jimgina qirqilib, KAM ko'rsata boshlardi.
     *
     * Endi: bitta `identity.courier.find_by_ids` (ro'yxat uchun) va bitta
     * `order.settlement.branch_summary` (yig'indilar bazada SQL SUM bilan).
     */
    let courierIds: string[] = [];
    if (managerBranchId) {
      try {
        const branchUsersResponse = await this.sendBranch<{ data?: any[] }>(
          { cmd: 'branch.user.find_by_branch' },
          { branch_id: managerBranchId, requester: this.toRequester(user) },
        );
        const branchUsers = Array.isArray(branchUsersResponse?.data)
          ? branchUsersResponse.data
          : [];
        courierIds = branchUsers
          .filter(
            (item: any) =>
              String(item?.role ?? '').toUpperCase() === 'COURIER' &&
              item?.user_id,
          )
          .map((item: any) => String(item.user_id));
      } catch {
        // fallthrough: ro'yxatsiz ham yig'indilar filial bo'yicha chiqadi
      }
    }

    const couriers: any[] = courierIds.length
      ? ((
          await this.sendIdentity<{ data?: any[] }>(
            { cmd: 'identity.courier.find_by_ids' },
            { ids: courierIds },
          ).catch(() => null)
        )?.data ?? [])
      : [];

    const settlementSummary = await this.sendOrder<{
      data?: { branch_payable?: number; courier_receivable?: number };
    }>(
      { cmd: 'order.settlement.branch_summary' },
      { branch_id: managerBranchId || null, courier_ids: courierIds },
    ).catch(() => null);

    // Kuryerlar filialga qancha qarz (hali topshirmagan naqd).
    const olinishiKerak = Math.max(
      Number(settlementSummary?.data?.courier_receivable ?? 0),
      0,
    );
    /**
     * Filial HQ'ga qancha qarz. Ledger faqat HQ'ga YETIB KELMAGAN
     * buyurtmalarni sanaydi (topshirilganlari BRANCH_SETTLED bo'lib chiqib
     * ketadi), shuning uchun ilgarigidek "to'langanini ayirish" kerak emas —
     * o'sha ayirish sana oynasiga bog'liq edi va noto'g'ri natija berardi.
     */
    const branchPayable = Number(settlementSummary?.data?.branch_payable ?? 0);
    const berilishiKerak = Math.max(branchPayable, 0);
    /**
     * (2026-11-11) HQ'ning filialga qarzi: «Kassa qarzga ishlaydi» yoqilgan
     * filialdan HQ qarzidan ortiq qabul qilgan — ortig'i `branch_to_hq`
     * qoldig'i, `branch_payable` manfiy. Menejer uchun «HQ'dan olinishi
     * kerak»; keyingi sotuvlar uni o'zi yopadi.
     */
    const hqQarzi = Math.max(-branchPayable, 0);

    const branchToMainHistoryResponse = ownCashbox?.id
      ? await this.send<{
          data?: {
            items?: Array<{
              amount?: number | string;
              correction?: { role?: string } | null;
            }>;
          };
        }>(
          { cmd: 'finance.history.find_all' },
          {
            cashbox_id: String(ownCashbox.id),
            operation_type: Operation_type.EXPENSE,
            source_type: Source_type.BRANCH_TO_MAIN,
            from_date: query?.fromDate,
            to_date: query?.toDate,
            page: 0,
            limit: 0,
          },
        ).catch(() => null)
      : null;
    const paidToHq = (branchToMainHistoryResponse?.data?.items ?? []).reduce(
      (sum, history) => {
        // (2026-12-19) Qaytarilgan / tahrirlangan asl o'tkazma sanalmaydi:
        // pul filialga qaytgan, tahrirdagi yangi summa — o'z qatorida.
        if (history?.correction?.role === 'original') return sum;
        const amount = Number(history?.amount ?? 0);
        return sum + (Number.isFinite(amount) && amount > 0 ? amount : 0);
      },
      0,
    );
    return {
      kassa,
      olinishi_kerak: olinishiKerak,
      berilishi_kerak: berilishiKerak,
      hq_qarzi: hqQarzi,
      // Tanlangan davrda HQ'ga topshirilgan summa — ma'lumot uchun.
      hq_ga_tollangan: paidToHq,
      counterparty: 'HQ',
      cashbox: ownCashbox,
      couriers,
    };
  }

  /**
   * j8qCkJhV — filial kassasi ekranidagi hisob-kitob maydonlari BITTA joydan.
   *
   * Ilgari bu blok uch joyda qo'lda takrorlangan va ikkitasida
   * `olinishi_kerak` ga `berilishi_kerak` qiymati yozilgan edi (copy-paste):
   * "kuryerlardan olinishi kerak" ekranda "HQ'ga berilishi kerak" summasini
   * ko'rsatardi. Ikkalasi `buildManagerSettlement` da ALOHIDA hisoblanadi
   * (courier_receivable va branch_payable).
   */
  private toBranchSettlementFields(
    kassadagiSumma: unknown,
    settlement: {
      berilishi_kerak?: unknown;
      hq_qarzi?: unknown;
      olinishi_kerak?: unknown;
      hq_ga_tollangan?: unknown;
      counterparty?: string;
    } | null,
  ) {
    return {
      kassadagi_summa: Number(kassadagiSumma ?? 0),
      berilishi_kerak: Number(settlement?.berilishi_kerak ?? 0),
      hq_qarzi: Number(settlement?.hq_qarzi ?? 0),
      olinishi_kerak: Number(settlement?.olinishi_kerak ?? 0),
      hq_ga_tollangan: Number(settlement?.hq_ga_tollangan ?? 0),
      counterparty: settlement?.counterparty ?? 'HQ',
    };
  }

  @Public()
  @Get('health')
  @ApiOperation({ summary: 'Finance service health check' })
  health() {
    return this.send({ cmd: 'finance.health' }, {});
  }

  @Post('cashbox')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create cashbox' })
  @ApiBody({ type: CreateCashboxRequestDto })
  createCashbox(@Body() dto: CreateCashboxRequestDto) {
    return this.send({ cmd: 'finance.cashbox.create' }, dto);
  }

  /**
   * C1 — HQ kuryerlari (superadmin/admin ularning naqdini to'g'ridan-to'g'ri
   * Asosiy kassaga qabul qiladi). Statik segment: boshqa `cashbox/...` GET
   * marshrutlaridan OLDIN e'lon qilingan — kelajakda `cashbox/:id` qo'shilsa
   * ham uni tutib qolmasligi uchun.
   */
  @Get('cashbox/hq-couriers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'HQ kuryerlari va kassasidagi naqd (superadmin/admin qabul qiladi)',
  })
  @ApiOkResponse({ type: HqCourierReceivablesResponseDto })
  async hqCourierReceivables(@Req() req: { user: JwtUser }) {
    const data = await this.buildHqCourierReceivables(req?.user);
    return {
      statusCode: 200,
      message: 'Bosh ofis kuryerlari (qabul qilinishi kerak)',
      data,
    };
  }

  /**
   * uzWcMR1C — /payments KPI meta sanoqlari (maket «5 ta filial · 2 ta HQ
   * kuryeri», «6 ta marketga» + top-market segbar). 10 000 lik ro'yxat
   * so'ralmaydi: filiallar — `all-info` bilan AYNI manba (`branch.find_all`,
   * faol, HQ bo'lmagan, `olinishi_kerak > 0`), HQ kuryerlari — `hq-couriers`
   * oynasi bilan AYNI to'plam (HQ filialidagi COURIER, kassasi musbat),
   * marketlar — `berilishi_kerak` bilan AYNI son (barcha market kassalarining
   * imzoli yig'indisi, 2026-12-15), SQL COUNT/SUM + top N. Faqat o'qish.
   */
  @Get('cashbox/payments-meta')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "To'lovlar KPI meta: filiallar / HQ kuryerlari soni, market kassalari (nol bo'lmagan) soni, top-market taqsimoti",
    description:
      'uzWcMR1C. `receivable.branches` — `all-info.branch_managers_receivable` bilan bir manba (Σ amount teng); ' +
      "`receivable.hq_couriers` — `GET /finance/cashbox/hq-couriers` ro'yxati bilan bir to'plam (count == total); " +
      "`payable` — `amount` == `all-info.berilishi_kerak` (barcha market kassalarining imzoli yig'indisi: " +
      "avans / qarzdor marketlar ham ayriladi); `markets_count` — summaga kirgan (nol bo'lmagan) market kassalari soni; " +
      '`top_markets[]` — eng katta musbat kassalar (kamayish tartibida); ' +
      "`others` («Yana N ta») — qolgan barcha nol bo'lmagan kassalar, manfiylari bilan " +
      '(top + others == amount, top soni + others.count == markets_count). ' +
      '`share` — segbar ulushi (%): top + max(others, 0) ga nisbatan; manfiy `others` ulushi 0. ' +
      'Manba javob bermasa tegishli blok `null` (sahifa ishlayveradi).',
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: "To'lovlar KPI meta",
        data: {
          receivable: {
            amount: 9870000,
            branches: { count: 5, amount: 8770000 },
            hq_couriers: { count: 2, amount: 1100000 },
          },
          // top + others == amount; 1 + others.count == markets_count.
          payable: {
            markets_count: 6,
            amount: 13458000,
            top_markets: [
              {
                market_id: '101',
                cashbox_id: '55',
                name: 'Baraka Shop',
                amount: 4800000,
                share: 35.7,
              },
            ],
            others: { count: 5, amount: 8658000, share: 64.3 },
          },
        },
      },
    },
  })
  async paymentsMeta(
    @Query() query: PaymentsMetaQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    const requester = this.toRequester(req?.user);
    const [branchesResponse, hqCourierIds] = await Promise.all([
      this.sendBranch<{
        data?: {
          items?: Array<{ type?: string; olinishi_kerak?: number | string }>;
        };
      }>(
        { cmd: 'branch.find_all' },
        { requester, query: { status: 'active', page: 1, limit: 1000 } },
      ).catch(() => null),
      this.resolveHqBranchId()
        .then((hqBranchId) =>
          this.sendBranch<{
            data?: Array<{
              user_id?: string | number | null;
              role?: string | null;
            }>;
          }>(
            { cmd: 'branch.user.find_by_branch' },
            { branch_id: hqBranchId, requester },
          ),
        )
        .then((response) =>
          Array.from(
            new Set(
              (Array.isArray(response?.data) ? response.data : [])
                .filter(
                  (row) =>
                    String(row?.role ?? '').toUpperCase() ===
                    FinanceGatewayController.COURIER_BRANCH_ROLE,
                )
                .map((row) => String(row?.user_id ?? '').trim())
                .filter(Boolean),
            ),
          ),
        )
        .catch(() => null),
    ]);

    const financeResponse = await this.send<{
      data?: {
        payable?: unknown;
        hq_couriers?: { count?: number; amount?: number };
      };
    }>(
      { cmd: 'finance.cashbox.payments_meta' },
      { hq_courier_ids: hqCourierIds ?? [], top: query?.top ?? 3 },
    );

    let branches: { count: number; amount: number } | null = null;
    if (branchesResponse) {
      branches = { count: 0, amount: 0 };
      for (const branch of branchesResponse?.data?.items ?? []) {
        if (String(branch?.type ?? '').toUpperCase() === 'HQ') continue;
        const amount = Number(branch?.olinishi_kerak ?? 0);
        if (Number.isFinite(amount) && amount > 0) {
          branches.count += 1;
          branches.amount += amount;
        }
      }
      branches.amount = Math.round(branches.amount * 100) / 100;
    }
    const hqCouriers =
      hqCourierIds === null
        ? null
        : {
            count: Number(financeResponse?.data?.hq_couriers?.count ?? 0),
            amount: Number(financeResponse?.data?.hq_couriers?.amount ?? 0),
          };

    return {
      statusCode: 200,
      message: "To'lovlar KPI meta",
      data: {
        receivable: {
          amount:
            Math.round(
              ((branches?.amount ?? 0) + (hqCouriers?.amount ?? 0)) * 100,
            ) / 100,
          branches,
          hq_couriers: hqCouriers,
        },
        payable: financeResponse?.data?.payable ?? null,
      },
    };
  }

  @Get('cashbox/user/:user_id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.MARKET,
    RoleEnum.COURIER,
    RoleEnum.MANAGER,
  )
  // T3 — tarixdagi `receipt`: rol bo'yicha (kuryer/market/registrator — yo'q).
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Find cashbox(es) by user' })
  @ApiParam({ name: 'user_id', description: 'User id (bigint string)' })
  @ApiQuery({ name: 'cashbox_type', required: false })
  @ApiQuery({ name: 'with_history', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'fromDate', required: false, example: '2026-10-01' })
  @ApiQuery({ name: 'toDate', required: false, example: '2026-10-01' })
  async findCashboxByUser(
    @Param('user_id') user_id: string,
    @Query() query: FindCashboxByUserQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    this.assertMethodCardFilterAllowed(req?.user, query);
    const managerBranchCashboxId =
      this.isManager(req?.user) && !this.isPrivileged(req?.user)
        ? await this.resolveManagerBranchCashboxId(req.user, user_id)
        : '';

    if (!this.isPrivileged(req?.user)) {
      if (this.isManager(req?.user)) {
        const managerCanAccess =
          Boolean(managerBranchCashboxId) ||
          (await this.canManagerAccessUser(req?.user, user_id));
        if (!managerCanAccess) {
          /**
           * 63HO6cBU (P0, PR-C) — menejer O'Z FILIALI marketini (buyurtmasida
           * `home_branch_id` = filial) ochadi: market kassasi o'rniga FILIAL
           * ULUSHI (pul filialda, HQ'ga berilmagan Σ market_amount) qaytadi —
           * marketning umumiy qarzi va boshqa filial / HQ to'lovlari
           * ko'rsatilmaydi. Boshqa market — avvalgidek 403.
           */
          if (
            !query.cashbox_type ||
            query.cashbox_type === Cashbox_type.FOR_MARKET
          ) {
            // B5 — 503 (order-service / finance javob bermadi) qayta otiladi.
            const marketView = await this.buildManagerMarketView(
              req.user,
              user_id,
            ).catch((error: unknown) => {
              if (error instanceof ServiceUnavailableException) throw error;
              return null;
            });
            if (marketView) return marketView;
          }
          throw new ForbiddenException(
            "Siz bu foydalanuvchi kassasini ko'ra olmaysiz",
          );
        }
      } else if (String(user_id) !== String(req?.user?.sub ?? '')) {
        throw new ForbiddenException(
          "Siz faqat o'zingizning kassangizni ko'ra olasiz",
        );
      }
    }
    let isPrivilegedBranchView = false;
    let privilegedBranchSettlement: Awaited<
      ReturnType<FinanceGatewayController['buildManagerSettlement']>
    > | null = null;
    let isPrivilegedMarketView = false;
    let requestQuery: FindCashboxByUserQueryDto = query;
    let requestUserId = user_id;
    if (this.isManager(req?.user) && !this.isPrivileged(req?.user)) {
      /**
       * BE-PAY-14: menejer KURYER kassasini so'rasa (`cashbox_type=couriers`,
       * id — menejerning o'zi ham, filiali ham emas) filial kassasiga
       * ALMASHTIRILMAYDI. Ilgari resolver filialdagi kuryer uchun ham filial
       * id sini qaytargani sababli kuryer sahifasida FILIAL kassasi (barcha
       * kuryer to'lovlari, filial chiqimlari) shu kuryerniki bo'lib
       * ko'rinardi. Kirish huquqi yuqorida allaqachon tekshirilgan.
       */
      const requestsCourierCashbox =
        query.cashbox_type === Cashbox_type.FOR_COURIER &&
        String(user_id) !== String(req.user.sub) &&
        String(user_id) !== String(managerBranchCashboxId);
      if (managerBranchCashboxId && !requestsCourierCashbox) {
        requestUserId = managerBranchCashboxId;
        requestQuery = {
          ...query,
          cashbox_type: Cashbox_type.BRANCH,
        };
      } else if (!query.cashbox_type) {
        requestQuery = {
          ...query,
          cashbox_type: Cashbox_type.FOR_COURIER,
        };
      }
    }
    // j8qCkJhV: prod frontend filial kassasini `cashbox_type=branch` bilan
    // so'raydi — filial hisob-kitob maydonlari shu holda ham qo'shilsin.
    const explicitBranchView = query.cashbox_type === Cashbox_type.BRANCH;
    if (
      this.isPrivileged(req?.user) &&
      (!query.cashbox_type || explicitBranchView)
    ) {
      try {
        await this.sendBranch(
          { cmd: 'branch.find_by_id' },
          { id: user_id, requester: this.toRequester(req.user) },
        );
        isPrivilegedBranchView = true;
        requestQuery = {
          ...query,
          cashbox_type: Cashbox_type.BRANCH,
        };

        const branchUsersResponse = await this.sendBranch<{ data?: any[] }>(
          { cmd: 'branch.user.find_by_branch' },
          {
            branch_id: user_id,
            requester: this.toRequester(req.user),
          },
        );
        const managerAssignment = (
          Array.isArray(branchUsersResponse?.data)
            ? branchUsersResponse.data
            : []
        ).find(
          (item: any) =>
            String(item?.role ?? '').toUpperCase() === 'MANAGER' &&
            item?.user_id,
        );
        if (managerAssignment?.user_id) {
          privilegedBranchSettlement = await this.buildManagerSettlement({
            sub: String(managerAssignment.user_id),
            roles: [RoleEnum.MANAGER],
            branch_id: user_id,
          });
        }
      } catch {
        isPrivilegedBranchView = false;
        privilegedBranchSettlement = null;
        if (explicitBranchView) {
          // Aniq `branch` so'ralgan — market ko'rinishiga o'tkazilmaydi.
          requestQuery = query;
        } else {
          try {
            const userResponse = await this.sendIdentity<{
              data?: Record<string, any>;
            }>({ cmd: 'identity.user.find_by_id' }, { id: user_id });
            const targetRoles = Array.isArray(userResponse?.data?.roles)
              ? userResponse.data.roles
              : userResponse?.data?.role
                ? [userResponse.data.role]
                : [];
            isPrivilegedMarketView = targetRoles.some(
              (role: unknown) =>
                this.roleToString(role).toLowerCase() === RoleEnum.MARKET,
            );
            if (isPrivilegedMarketView) {
              requestQuery = {
                ...query,
                cashbox_type: Cashbox_type.FOR_MARKET,
              };
            }
          } catch {
            isPrivilegedMarketView = false;
          }
        }
      }
    }

    // HQ «Marketga to'lov» kartasi (2026-12-10): SA/admin market kassasini
    // ochganda — market dashboard'idagi summalar bilan AYNI «Sotilgan» va
    // «Tasdiqlangan» (marketga berilgan pul ayrilgan). Finance bilan parallel;
    // order-service javob bermasa `sale_amounts: null` (kassa sahifasi ochiladi).
    const saleAmountsPromise =
      this.isPrivileged(req?.user) &&
      requestQuery.cashbox_type === Cashbox_type.FOR_MARKET
        ? this.loadMarketSaleAmounts(requestUserId)
        : null;
    // Market nomi va telefoni — sahifa to'g'ridan havola / F5 bilan ochilganda
    // ham ko'rinsin (kuryer kassasidagi C3 `user` bilan bir xil). Finance bilan
    // parallel; identity javob bermasa — null (hech qachon reject bo'lmaydi).
    const marketUserPromise = saleAmountsPromise
      ? this.loadUserSummary(requestUserId)
      : null;

    const response = await this.send(
      { cmd: 'finance.cashbox.find_by_user' },
      {
        user_id: requestUserId,
        ...requestQuery,
        history_source_types:
          requestQuery.sourceTypes ?? requestQuery.source_types,
        // T3 — chek faqat SA/admin/menejerga (finance sukut — yo'q).
        include_receipts: this.canSeeReceiptsOf(req?.user),
      },
    );
    if (
      saleAmountsPromise &&
      response?.data &&
      typeof response.data === 'object' &&
      !Array.isArray(response.data)
    ) {
      response.data.sale_amounts = await saleAmountsPromise;
      response.data.user = await marketUserPromise;
    }

    const withHistory = query.with_history ?? true;
    if (!withHistory) {
      if (isPrivilegedBranchView && response?.data) {
        response.data = {
          cashbox: response.data,
          ...this.toBranchSettlementFields(
            response.data?.balance,
            privilegedBranchSettlement,
          ),
        };
      }
      return response;
    }

    if (Array.isArray(response?.data)) {
      response.data = await Promise.all(
        response.data.map(async (cashbox: any) => ({
          ...cashbox,
          cashboxHistory: await this.loadCashboxHistory(
            String(cashbox?.id ?? ''),
            query,
            this.canSeeReceiptsOf(req?.user),
          ),
        })),
      );
      // 2026-11-04: menejerning o'z kassasi javobidagi `meta.couriers`
      // OLIB TASHLANDI — ko'lamsiz edi (identity'dan kompaniyaning so'nggi
      // kuryerlari, `created_by` bo'yicha filtr: boshqa filialga o'tkazilgan
      // kuryerning to'liq qatori — telefon, maosh, komissiya — chiqardi, o'z
      // filialining boshqalar yaratgan kuryerlari esa yo'q). Frontend uni
      // o'qimaydi; menejer kuryerlari — GET /couriers (filial `branch_users`).
      return response;
    }

    if (response?.data?.cashbox && Array.isArray(response?.data?.history)) {
      if (isPrivilegedBranchView) {
        Object.assign(
          response.data,
          this.toBranchSettlementFields(
            response.data.cashbox?.balance,
            privilegedBranchSettlement,
          ),
        );
      }
      // C3: kuryer kassasi sahifasi router state'siz ham ism va summani
      // ko'rsatishi uchun.
      if (requestQuery.cashbox_type === Cashbox_type.FOR_COURIER) {
        if (this.isPrivileged(req?.user)) {
          Object.assign(
            response.data,
            await this.buildCourierReceiveInfo(
              requestUserId,
              response.data.cashbox,
              req.user,
            ),
          );
        } else if (this.isManager(req?.user)) {
          // Menejerga FAQAT `user`: `olinishi_kerak` qo'shilsa cashDetail
          // sahifasidagi menejer balansi hisobi buziladi.
          response.data.user = await this.loadUserSummary(requestUserId);
        }
      }
      const enrichedHistory = await this.attachCreatedByUsers(
        response.data.history,
      );
      response.data.history = enrichedHistory;
      response.data.cashboxHistory = enrichedHistory;
      return response;
    }

    if (
      Array.isArray(response?.data?.cashboxes) &&
      Array.isArray(response?.data?.history)
    ) {
      const enrichedHistory = await this.attachCreatedByUsers(
        response.data.history,
      );
      response.data.history = enrichedHistory;
      response.data.cashboxHistory = enrichedHistory;
      return response;
    }

    if (Array.isArray(response?.data?.history)) {
      response.data.cashboxHistory = await this.attachCreatedByUsers(
        response.data.history,
      );
      return response;
    }

    if (response?.data?.id) {
      response.data.cashboxHistory = await this.loadCashboxHistory(
        String(response.data.id),
        query,
        this.canSeeReceiptsOf(req?.user),
      );
      // 2026-11-04: menejerning o'z kassasi javobidagi `meta.couriers`
      // OLIB TASHLANDI — ko'lamsiz edi (identity'dan kompaniyaning so'nggi
      // kuryerlari, `created_by` bo'yicha filtr: boshqa filialga o'tkazilgan
      // kuryerning to'liq qatori — telefon, maosh, komissiya — chiqardi, o'z
      // filialining boshqalar yaratgan kuryerlari esa yo'q). Frontend uni
      // o'qimaydi; menejer kuryerlari — GET /couriers (filial `branch_users`).
      return response;
    }

    return response;
  }

  @Patch('cashbox/balance')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update cashbox balance and create history' })
  @ApiBody({ type: UpdateCashboxBalanceRequestDto })
  updateCashboxBalance(@Body() dto: UpdateCashboxBalanceRequestDto) {
    // (i75GDixP) Qo'lda tuzatish — filial kassasi manfiyga tushmaydi, hatto
    // `source_type: correction/sell` yuborilsa ham. Manfiy ruxsatni faqat
    // order-service outbox'i (`allow_negative: true`) beradi; bu maydon
    // gateway DTO'sida yo'q (forbidNonWhitelisted), shu yerda doim `false`.
    return this.send(
      { cmd: 'finance.cashbox.update_balance' },
      { ...dto, allow_negative: false },
    );
  }

  @Get('cashbox/main')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  // T3 — tarixdagi `receipt`: rol bo'yicha (kuryer/market/registrator — yo'q).
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get main cashbox summary' })
  async getMainCashbox(
    @Query() query: MainCashboxFilterQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    if (this.isManager(req?.user)) {
      const branchId =
        this.extractBranchId(req.user) ||
        (await this.resolveBranchIdByUserId(String(req.user.sub), req.user));
      if (!branchId) {
        throw new ForbiddenException("Managerning branch'i topilmadi");
      }
      return this.send(
        { cmd: 'finance.cashbox.user_by_id' },
        {
          id: branchId,
          cashbox_type: Cashbox_type.BRANCH,
          ...query,
          include_receipts: true,
        },
      );
    }

    const response = await this.send(
      { cmd: 'finance.cashbox.main' },
      { ...query, include_receipts: true },
    );
    const histories = await this.attachCreatedByUsers(
      response?.data?.cashboxHistory ?? [],
    );
    const visibleHistories = histories.filter((history: any) => {
      if (
        String(history?.source_type ?? '') !==
        String(Source_type.COURIER_PAYMENT)
      ) {
        return true;
      }

      const creatorRoles = Array.isArray(history?.createdByUser?.roles)
        ? history.createdByUser.roles
        : history?.createdByUser?.role
          ? [history.createdByUser.role]
          : [];
      return !creatorRoles.some(
        (role: unknown) =>
          this.roleToString(role).toLowerCase() === RoleEnum.MANAGER,
      );
    });

    if (response?.data) {
      response.data.cashboxHistory = visibleHistories;
      response.data.income = visibleHistories.reduce(
        (sum: number, history: any) =>
          String(history?.operation_type ?? '') ===
          String(Operation_type.INCOME)
            ? sum + Number(history?.amount ?? 0)
            : sum,
        0,
      );
      response.data.outcome = visibleHistories.reduce(
        (sum: number, history: any) =>
          String(history?.operation_type ?? '') ===
          String(Operation_type.EXPENSE)
            ? sum + Number(history?.amount ?? 0)
            : sum,
        0,
      );
    }

    return response;
  }

  @Get('cashbox/user/:id/main')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  // T3 — chek bloki finance'dan so'ralmaydi; himoya qatlami sifatida.
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get cashbox by user ID with date filters' })
  @ApiParam({ name: 'id', description: 'User ID (bigint string)' })
  async cashboxByUserId(
    @Param('id') id: string,
    @Query() query: MainCashboxFilterQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    const managerBranchCashboxId =
      this.isManager(req?.user) && !this.isPrivileged(req?.user)
        ? await this.resolveManagerBranchCashboxId(req.user, id)
        : '';

    if (!this.isPrivileged(req?.user)) {
      if (this.isManager(req?.user)) {
        const managerCanAccess =
          Boolean(managerBranchCashboxId) ||
          (await this.canManagerAccessUser(req?.user, id));
        if (!managerCanAccess) {
          throw new ForbiddenException(
            "Siz bu foydalanuvchi kassasini ko'ra olmaysiz",
          );
        }
      } else if (String(id) !== String(req?.user?.sub ?? '')) {
        throw new ForbiddenException(
          "Siz faqat o'zingizning kassangizni ko'ra olasiz",
        );
      }
    }
    if (this.isManager(req?.user) && !this.isPrivileged(req?.user)) {
      if (managerBranchCashboxId) {
        return this.send(
          { cmd: 'finance.cashbox.user_by_id' },
          {
            id: managerBranchCashboxId,
            cashbox_type: Cashbox_type.BRANCH,
            ...query,
          },
        );
      }
      return this.send(
        { cmd: 'finance.cashbox.user_by_id' },
        { id, cashbox_type: Cashbox_type.FOR_COURIER, ...query },
      );
    }
    return this.send({ cmd: 'finance.cashbox.user_by_id' }, { id, ...query });
  }

  @Get('cashbox/my-cashbox')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MARKET, RoleEnum.MANAGER)
  // T3 — chek bloki finance'dan so'ralmaydi; himoya qatlami sifatida.
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get my cashbox (courier/market)',
    description:
      "63HO6cBU: qatorlarda ixtiyoriy `branch_leg: true` — filial kassasi qatori, kuryer → filial to'lovining kuryer qatori va bog'lanmagan eski kuryer to'lovi (`transfer_id` yo'q, manba — kuryerning o'zi); KURYER ko'rinishida shu qatorlarda `payment_method`, `card_id`, `card`, `transfer_source_user_id`, `transfer_source_user` — `null`; menejer va registrator usulni ko'radi (ega qarori Q2). FILIAL kassasida `balance_card` doim 0.",
  })
  async myCashbox(
    @Req() req: { user: JwtUser },
    @Query() query: MainCashboxFilterQueryDto,
  ) {
    const isMarket = this.hasRole(req?.user, RoleEnum.MARKET);
    const isManager = this.isManager(req?.user);
    const cashboxType = isMarket
      ? Cashbox_type.FOR_MARKET
      : isManager
        ? Cashbox_type.BRANCH
        : Cashbox_type.FOR_COURIER;
    const branchId = this.isManager(req?.user)
      ? this.extractBranchId(req.user) ||
        (await this.resolveBranchIdByUserId(String(req.user.sub), req.user))
      : null;
    const response = await this.send(
      { cmd: 'finance.cashbox.my' },
      {
        user_id: req.user.sub,
        branch_id: branchId,
        roles: this.getUserRoles(req.user),
        cashbox_type: cashboxType,
        ...query,
      },
    );

    return this.attachCreatedByUsersToHistory(response);
  }

  /**
   * (TMgL1zvq / FJVqcUTv) Mijozning `Idempotency-Key` sarlavhasi — trim
   * qilingan; bo'sh bo'lsa ''. 255 belgidan uzun kalit — 400 (u kassa
   * tarixining dedup ustuniga yoziladi).
   */
  private readIdempotencyKey(idempotencyKey?: string): string {
    const key = String(idempotencyKey ?? '').trim();
    if (key.length > 255) {
      throw new BadRequestException(
        'Idempotency-Key 255 belgidan oshmasligi kerak',
      );
    }
    return key;
  }

  /**
   * (TMgL1zvq) Qo'lda pul o'tkazmasining dedup tokeni.
   *
   * • Kalit bor — aynan shu kalit: ikki marta bosish / retry pulni bir marta
   *   o'tkazadi, takroriy javobda `data.idempotent: true`.
   * • Kalit yo'q — HAR HTTP so'rov uchun YANGI tasodifiy token. Ilgari bu
   *   yerda `floor(Date.now()/30 s)` li barmoq izi edi: ikki HAQIQIY bir xil
   *   to'lov bitta 30 s oynasiga tushsa ikkinchisi jimgina yutilardi (pul
   *   kirmasdi, javob 200). Endi kalitsiz ikki so'rov — ikki alohida to'lov,
   *   soatga bog'liq emas.
   *   Bo'sh token ('') EMAS: u (a) gateway→finance RMQ xabarining qayta
   *   yetkazilishini dedup qilmay qo'yardi (P0-3 himoyasi yo'qolardi),
   *   (b) kassa tarixida `source_id` ni NULL qilardi (unique indeks
   *   himoyasidan chiqib), (c) hamkor daftariga `market:<payment_date>`
   *   kaliti ketib, bir kunlik ikki to'lovdan biri yutilardi.
   */
  private resolveTransferToken(idempotencyKey?: string): string {
    const key = this.readIdempotencyKey(idempotencyKey);
    return key.length > 0 ? key : `gw:${randomUUID()}`;
  }

  // NOTE: the per-order FIFO settlement advance is no longer triggered from the
  // gateway. finance-service now enqueues `order.settlement.advance` via the
  // transactional outbox INSIDE the cashbox-move transaction (Faza 2a), so the
  // advance has at-least-once, retried, DLQ-backed delivery instead of the old
  // best-effort fire-and-forget that silently lost it on any failure.

  @Post('cashbox/payment/courier')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept payment from courier' })
  @ApiBody({ type: PaymentFromCourierRequestDto })
  async paymentFromCourier(
    @Req() req: { user: JwtUser },
    @Body() dto: PaymentFromCourierRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const isManager = this.isManager(req?.user);
    let receiverBranchId = '';
    // T3 (ega qarori): chek faqat superadmin/admin'ning HQ'ga qabulida —
    // menejerning kuryerdan qabulida chek qo'llanmaydi.
    if (isManager && dto.receipt_id) {
      throw new BadRequestException({
        statusCode: 400,
        code: CASHBOX_RECEIPT_ERROR_CODES.NOT_APPLICABLE,
        message: CASHBOX_RECEIPT_MESSAGES.RECEIPT_NOT_APPLICABLE,
      });
    }
    /**
     * 63HO6cBU (P0, ega qarori 2026-11-17) — menejer kuryerdan pulni faqat
     * SUMMA bilan qabul qiladi: usul olinmaydi, server o'zi `cash` yozadi
     * (filial kassasi naqd/kartaga ajralmaydi). Eski FE yuborgan
     * `payment_method: 'cash' | 'click'`, `card_id`, `branch_card_id` —
     * e'tiborsiz; «Marketga o'tkazma» (`click_to_market`) menejerga yopiq —
     * 400. SA/A (HQ kuryeridan MAIN'ga) — usul MAJBURIY (pastda).
     */
    if (isManager && dto.payment_method === PaymentMethod.CLICK_TO_MARKET) {
      throw new BadRequestException(
        "Menejer kuryerdan pulni faqat summa bilan qabul qiladi — «Marketga o'tkazma» filialda yo'q",
      );
    }
    if (!isManager && !dto.payment_method) {
      throw new BadRequestException("payment_method bo'lishi shart");
    }
    if (isManager) {
      receiverBranchId =
        this.extractBranchId(req.user) ||
        (await this.resolveBranchIdByUserId(String(req.user.sub), req.user));
      if (!receiverBranchId) {
        throw new ForbiddenException("Managerning branch'i topilmadi");
      }
      await this.assertCourierUser(dto.courier_id);

      const managerCanAccess = await this.canManagerAccessUser(
        req?.user,
        dto.courier_id,
      );
      if (!managerCanAccess) {
        throw new ForbiddenException(
          "Siz faqat o'z branch'ingiz courieridan to'lov qabul qilasiz",
        );
      }
      // C3: qat'iy — kuryerning faol qatori AYNAN shu filialda.
      await this.assertCourierInManagerBranch(
        dto.courier_id,
        receiverBranchId,
        req.user,
      );
    } else {
      // C4: superadmin/admin — faqat HQ kuryeridan, naqd MAIN'ga (pastda
      // receiver_user_id YUBORILMAYDI). Filial kuryeri → 403. Kuryerlik
      // tekshiruvi (identity; soft-delete bo'lsa filial qatori) shu ichida.
      await this.assertHqCourierReceivable(dto.courier_id, req.user);
    }

    const token = this.resolveTransferToken(idempotencyKey);
    // 63HO6cBU — `branch_card_id` (eski FE) hech qachon uzatilmaydi.
    const payload: Partial<PaymentFromCourierRequestDto> = { ...dto };
    delete payload.branch_card_id;
    const result = await this.send(
      { cmd: 'finance.cashbox.payment_courier' },
      {
        ...payload,
        created_by: req.user.sub,
        dedup_epoch: token,
        ...(isManager
          ? {
              payment_method: PaymentMethod.CASH,
              card_id: undefined,
              market_id: undefined,
              receiver_user_id: receiverBranchId,
              receiver_cashbox_type: Cashbox_type.BRANCH,
            }
          : // T3 — HQ'ga qabul: chek siyosati (majburiylik finance'da).
            { receipt_policy: { kind: 'courier_to_hq' } }),
      },
    );
    // courier → branch settlement advance is enqueued by finance-service via the
    // transactional outbox in the same tx as the cashbox move (Faza 2a).
    return this.withReceiptResponse(result, req.user);
  }

  /**
   * (2crjWf7v #4) Kuryer kvitansiyaga javob beradi ("👍 Tasdiqlayman" /
   * "❗️ Noto'g'ri", bot tugmalari). FAQAT audit yozuvi
   * (`finance_schema.courier_payment_acks`) — kassa qoldig'i O'ZGARMAYDI,
   * pul yozuvi yaratilmaydi. Kuryer faqat O'Z kvitansiyasiga (boshqasi 404).
   * Bir kvitansiyaga bitta javob: takror → 200 `already: true`.
   * "disputed" — qabul qilgan xodim + kuryer filiali boshlig'iga bildirishnoma.
   */
  @Post('cashbox/payment/courier/:id/ack')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Kuryer to'lov kvitansiyasiga javob (faqat audit, kassaga ta'sir yo'q)",
  })
  @ApiParam({
    name: 'id',
    description: "Kuryer kassasidagi to'lov (cashbox_history) id si",
  })
  @ApiBody({ type: CourierPaymentAckRequestDto })
  async courierPaymentAck(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: CourierPaymentAckRequestDto,
  ) {
    if (!/^\d{1,20}$/.test(String(id ?? ''))) {
      throw new BadRequestException("To'lov id si noto'g'ri");
    }
    const courierId = String(req.user.sub);
    const notify =
      dto.ack === 'disputed'
        ? await this.courierBranchManagerIds(req.user)
        : [];
    return this.send(
      { cmd: 'finance.cashbox.courier_payment_ack' },
      {
        payment_id: String(id),
        courier_id: courierId,
        ack: dto.ack,
        ...(dto.comment ? { comment: dto.comment } : {}),
        notify_user_ids: notify,
      },
    );
  }

  /**
   * (2crjWf7v) Kuryer filialining boshlig'i (`branches.manager_id`) — kuryerning
   * o'z doirasida (o'z filiali o'qiladi); xato / filialsiz — [].
   */
  private async courierBranchManagerIds(courier: JwtUser): Promise<string[]> {
    try {
      const branchId = await this.resolveOwnBranchId(courier);
      if (!branchId) return [];
      const res = await this.sendBranch<{ data?: { manager_id?: unknown } }>(
        { cmd: 'branch.find_by_id' },
        { id: branchId, requester: this.toRequester(courier) },
        3000,
      );
      const managerId = res?.data?.manager_id;
      return typeof managerId === 'string' || typeof managerId === 'number'
        ? /^\d+$/.test(String(managerId))
          ? [String(managerId)]
          : []
        : [];
    } catch {
      return [];
    }
  }

  @Post('cashbox/payment/market')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Payment to market',
    description:
      "63HO6cBU (P0, PR-C): MENEJER faqat O'Z FILIALI marketiga (`GET /finance/cashbox/manager/markets`; boshqasi yoki identity'da yo'q market → 403) va faqat `payable` = min(filial ulushi, marketga qarz) doirasida (ortig'i → 400 — finance (filial, market) qulfi ostida, daftarga hali tushmagan oldingi to'lovlar ayirilgan holda tekshiradi; market «kassa qarzga ishlaydi» chegarani oshirmaydi); ulushni tekshirib bo'lmasa — 503. Usul/karta yuborilmaydi (server `cash`; `click_to_market` → 400). `market_id` — boshida nolsiz musbat ID. Takroriy Idempotency-Key — avvalgi natija. Daftarda faqat shu filial × shu market qatorlari belgilanadi (qisman to'lov qatorning o'zida). Menejer — O'Z FILIAL KASSASIDAN (filial JWT/branch-service'dan; topilmasa 403); filial kassasida (bitta jami) yetarli bo'lishi shart (yo'q → 400); filial smenasi — `FINANCE_REQUIRE_OPEN_SHIFT=all` da shart (`BRANCH_SHIFT_REQUIRED`). Superadmin/admin — HQ asosiy kassasidan, `payment_method` majburiy (yo'q → 400 «payment_method bo'lishi shart»).",
  })
  @ApiBody({ type: PaymentToMarketRequestDto })
  async paymentToMarket(
    @Req() req: { user: JwtUser },
    @Body() dto: PaymentToMarketRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    /**
     * Audit M4 (2026-11-11) — menejer marketga O'Z filial kassasidan to'laydi.
     * Filial id faqat JWT / branch-service'dan (mijoz bera olmaydi); pul
     * qaysi kassadan chiqishini finance `payer_*` bilan biladi.
     */
    let payerBranchId = '';
    let branchShare: number | null = null;
    if (this.isManager(req?.user)) {
      /**
       * 63HO6cBU (P0, PR-C) — menejer faqat O'Z FILIALI marketiga
       * (`orders.home_branch_id` = filial) va faqat FILIAL ULUSHI doirasida
       * to'laydi. Usul / karta yo'q (filial kassasi bitta jami): server
       * `cash` yozadi; «Marketga o'tkazma» — 400.
       */
      if (dto.payment_method === PaymentMethod.CLICK_TO_MARKET) {
        throw new BadRequestException(
          "Filialdan marketga to'lov faqat summa bilan — «Marketga o'tkazma» yo'q",
        );
      }
      payerBranchId = await this.resolveOwnBranchId(req.user);
      if (!payerBranchId) {
        throw new ForbiddenException("Managerning branch'i topilmadi");
      }
      const share = await this.loadBranchMarketShare(
        payerBranchId,
        dto.market_id,
      );
      if (
        !share.in_branch ||
        !(await this.isKnownMarket(String(dto.market_id)))
      ) {
        throw new ForbiddenException(MANAGER_MARKET_FORBIDDEN_MESSAGE);
      }
      /**
       * B3 — summa chegarasi (ulush va market qarzi) FAQAT finance'da: u
       * avval idempotentlikni tekshiradi (takroriy muvaffaqiyatli so'rov —
       * 200), so'ng (X, M) qulfi ostida ulushni qayta o'qiydi.
       */
      branchShare = share.share;
    } else if (!dto.payment_method) {
      throw new BadRequestException("payment_method bo'lishi shart");
    }
    const token = this.resolveTransferToken(idempotencyKey);
    // (3PE0B03q) "O'tkazma manbasi" finance'ga `transfer_source_user_id`
    // bo'lib boradi — `source_user_id` (kontragent = market) bilan aralashmasin.
    // `payer_*` — faqat gateway qo'yadi: DTO'da yo'q, mijoz yuborsa
    // ValidationPipe (`forbidNonWhitelisted`) 400 qaytaradi.
    const { source_user_id: transferSourceUserId, ...payment } = dto;
    const result = await this.send(
      { cmd: 'finance.cashbox.payment_market' },
      {
        ...payment,
        created_by: req.user.sub,
        dedup_epoch: token,
        ...(transferSourceUserId && !payerBranchId
          ? { transfer_source_user_id: transferSourceUserId }
          : {}),
        ...(payerBranchId
          ? {
              payment_method: PaymentMethod.CASH,
              card_id: undefined,
              payer_cashbox_type: Cashbox_type.BRANCH,
              payer_user_id: payerBranchId,
              branch_share: branchShare,
            }
          : {}),
      },
    );
    // HQ → market settlement advance is enqueued by finance-service via the
    // transactional outbox in the same tx as the cashbox move (Faza 2a).
    return result;
  }

  /**
   * 63HO6cBU (PR-C) — menejerning o'z filiali marketi sahifasi
   * (`GET cashbox/user/:marketId`): `cashbox_type: 'markets'`, summa — filial
   * ulushi. Market filialniki emas (yoki filial topilmadi) — `null` (chaqiruvchi
   * avvalgi tekshiruvga o'tadi — u 403 beradi).
   */
  private async buildManagerMarketView(user: JwtUser, marketId: string) {
    if (!/^\d{1,18}$/.test(String(marketId ?? ''))) return null;
    const branchId = await this.resolveOwnBranchId(user);
    if (!branchId) return null;
    const share = await this.loadBranchMarketShare(branchId, marketId);
    if (!share.in_branch) return null;
    const identities = await this.loadMarketIdentities([String(marketId)]);
    // B6 — ro'yxat / to'lov / ko'rish bitta qoida: identity javob bersa,
    // unda yo'q market — filialniki emas (403).
    if (identities && !identities.has(String(marketId))) return null;
    const found = identities?.get(String(marketId));
    const market = {
      id: String(marketId),
      name: found?.name ?? null,
      status: found?.status ?? null,
    };
    const payable = this.payableOf(
      share.share,
      (await this.loadMarketBalances([String(marketId)])).get(
        String(marketId),
      ) ?? 0,
    );
    return {
      statusCode: 200,
      message: 'Branch market share',
      data: {
        cashbox: {
          id: null,
          user_id: String(marketId),
          cashbox_type: Cashbox_type.FOR_MARKET,
          balance: share.share,
          balance_cash: share.share,
          balance_card: 0,
        },
        branch_id: branchId,
        branch_share: share.share,
        // «To'lash mumkin» = min(filial ulushi, marketga qarz) — finance chegarasi.
        payable,
        user: market,
        history: [],
        cashboxHistory: [],
      },
    };
  }

  /**
   * 63HO6cBU (PR-C) — GET /finance/cashbox/manager/markets: menejerning
   * filiali marketlari va har biriga filial ulushi (qidiruv — market nomi,
   * sahifalash gateway'da). Ulush kamayish tartibida.
   */
  private async listManagerMarkets(
    user: JwtUser,
    query: { search?: string; page?: number | string; limit?: number | string },
  ) {
    const branchId = await this.resolveOwnBranchId(user);
    if (!branchId) {
      throw new ForbiddenException("Managerning branch'i topilmadi");
    }
    // Y-7 — order-service xatosi (timeout / 5xx) yoki javob shakli buzuq —
    // 503 (bo'sh ro'yxat «market yo'q» deb ko'rinmasin).
    let res:
      | { data?: { items?: Array<{ market_id: string; share: number }> } }
      | undefined;
    try {
      res = await this.sendOrder<{
        data?: { items?: Array<{ market_id: string; share: number }> };
      }>({ cmd: 'order.settlement.branch_markets' }, { branch_id: branchId });
    } catch {
      throw new ServiceUnavailableException(BRANCH_SHARE_UNAVAILABLE_MESSAGE);
    }
    if (!Array.isArray(res?.data?.items)) {
      throw new ServiceUnavailableException(BRANCH_SHARE_UNAVAILABLE_MESSAGE);
    }
    const rows = res.data.items;
    const ids = rows.map((row) => String(row.market_id));
    const names = ids.length ? await this.loadMarketIdentities(ids) : null;
    const balances = ids.length
      ? await this.loadMarketBalances(ids)
      : new Map<string, number>();
    const search = String(query?.search ?? '')
      .trim()
      .toLowerCase();
    const all = rows
      .map((row) => ({
        market_id: String(row.market_id),
        name: names?.get(String(row.market_id))?.name ?? null,
        status: names?.get(String(row.market_id))?.status ?? null,
        branch_share: Number(row.share) || 0,
        payable: this.payableOf(
          Number(row.share) || 0,
          balances.get(String(row.market_id)) ?? 0,
        ),
      }))
      // B6 — o'chirilgan market (identity javob berdi, unda yo'q) — ro'yxatda
      // ham, to'lovda ham, ko'rishda ham yo'q. Identity javob bermasa — hammasi.
      .filter((row) => !names || names.has(row.market_id))
      .filter(
        (row) =>
          !search ||
          String(row.name ?? '')
            .toLowerCase()
            .includes(search) ||
          row.market_id === search,
      );
    const limit = Math.min(
      Math.max(Math.floor(Number(query?.limit) || 20), 1),
      100,
    );
    const page = Math.max(Math.floor(Number(query?.page) || 1), 1);
    const total = all.length;
    return {
      statusCode: 200,
      message: 'Branch markets',
      data: {
        branch_id: branchId,
        items: all.slice((page - 1) * limit, page * limit),
        total_share:
          Math.round(
            all.reduce((sum, row) => sum + row.branch_share, 0) * 100,
          ) / 100,
        total_payable:
          Math.round(all.reduce((sum, row) => sum + row.payable, 0) * 100) /
          100,
        pagination: {
          total,
          page,
          limit,
          totalPages: total ? Math.ceil(total / limit) : 0,
        },
      },
    };
  }

  /**
   * 63HO6cBU (PR-C) — order-service: market shu filialnikimi
   * (`orders.home_branch_id`) va filial ulushi (pul filialda, HQ'ga berilmagan
   * Σ market_amount). Xato — uzatiladi (fail-closed).
   */
  private async loadBranchMarketShare(
    branchId: string,
    marketId: string,
  ): Promise<{ in_branch: boolean; share: number }> {
    let res: { data?: { in_branch?: unknown; share?: unknown } } | undefined;
    try {
      res = await this.sendOrder<{
        data?: { in_branch?: unknown; share?: unknown };
      }>(
        { cmd: 'order.settlement.branch_market_share' },
        { branch_id: branchId, market_id: String(marketId ?? '') },
      );
    } catch (error) {
      // B5 — aniq 400 (noto'g'ri id) — o'zicha; qolgani (timeout, 5xx) — 503.
      if (error instanceof HttpException && error.getStatus() === 400) {
        throw error;
      }
      throw new ServiceUnavailableException(BRANCH_SHARE_UNAVAILABLE_MESSAGE);
    }
    const rawShare = res?.data?.share;
    const share = typeof rawShare === 'number' ? rawShare : Number.NaN;
    if (typeof res?.data?.in_branch !== 'boolean' || !Number.isFinite(share)) {
      throw new ServiceUnavailableException(BRANCH_SHARE_UNAVAILABLE_MESSAGE);
    }
    return { in_branch: res.data.in_branch, share };
  }

  /**
   * B6 — identity'dagi marketlar (`id → { name, status }`). Identity javob
   * bermasa — `null` (fail-open: ruxsat va summa order-service / finance'da).
   */
  private async loadMarketIdentities(
    ids: string[],
  ): Promise<Map<
    string,
    { name: string | null; status: string | null }
  > | null> {
    try {
      const found = await this.sendIdentity<{
        data?: Array<Record<string, unknown>>;
      }>({ cmd: 'identity.market.find_by_ids' }, { ids });
      if (!Array.isArray(found?.data)) return null;
      return new Map(
        found.data.map((row) => [
          String(row.id),
          {
            name: typeof row.name === 'string' ? row.name : null,
            status: typeof row.status === 'string' ? row.status : null,
          },
        ]),
      );
    } catch {
      return null;
    }
  }

  private async isKnownMarket(marketId: string): Promise<boolean> {
    const identities = await this.loadMarketIdentities([marketId]);
    return !identities || identities.has(marketId);
  }

  /**
   * A1/B1 — FOR_MARKET qoldiqlari (HQ'ning marketga qarzi); xato — 503.
   * Y-2 — finance bir chaqiruvda ≤ 500 id qabul qiladi: bo'laklab,
   * parallel so'raladi va birlashtiriladi.
   */
  private async loadMarketBalances(
    ids: string[],
  ): Promise<Map<string, number>> {
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += MARKET_BALANCES_CHUNK) {
      chunks.push(ids.slice(i, i + MARKET_BALANCES_CHUNK));
    }
    try {
      const replies = await Promise.all(
        chunks.map((chunk) =>
          this.send<{
            data?: {
              items?: Array<{ market_id?: unknown; balance?: unknown }>;
            };
          }>({ cmd: 'finance.cashbox.market_balances' }, { market_ids: chunk }),
        ),
      );
      const result = new Map<string, number>();
      for (const res of replies) {
        if (!Array.isArray(res?.data?.items)) {
          throw new Error('market_balances: items massiv emas');
        }
        for (const row of res.data.items) {
          result.set(String(row.market_id), Number(row.balance) || 0);
        }
      }
      return result;
    } catch {
      throw new ServiceUnavailableException(BRANCH_SHARE_UNAVAILABLE_MESSAGE);
    }
  }

  /** «To'lash mumkin» = min(filial ulushi, max(marketga qarz, 0)). */
  private payableOf(share: number, marketBalance: number): number {
    return (
      Math.round(
        Math.max(Math.min(share, Math.max(marketBalance, 0)), 0) * 100,
      ) / 100
    );
  }

  @Post('cashbox/payment/branch-to-main')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  // IjqTYQks — ega qarori #7 (2026-10-25 da qayta tasdiqlandi): menejer filial pulini HQ'ga O'TKAZMAYDI, HQ
  // (superadmin/admin) uni «Pul qabul qilish» orqali o'zi oladi. Ilgari MANAGER ham ro'yxatda edi va qaror faqat
  // frontendda bajarilardi (BACKEND_MAP «enforced only by the FE»).
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'HQ receives branch cashbox money into the main cashbox (superadmin/admin only — owner decision #7: managers do not remit to HQ)',
    description:
      "(2026-11-07) Filial smenasi YOPIQ bo'lsa ham ishlaydi — filial menejeri smenasini yopgan bo'lsa ham HQ filial pulini qabul qiladi (`BRANCH_SHIFT_REQUIRED` bu yo'lda qaytmaydi). HQ asosiy kassasida ochiq smena avvalgidek shart (FINANCE_REQUIRE_OPEN_SHIFT yoqilgan bo'lsa; yo'q — 400 `SHIFT_REQUIRED`).",
  })
  @ApiBody({ type: PaymentBranchToMainRequestDto })
  async paymentBranchToMain(
    @Req() req: { user: JwtUser },
    @Body() dto: PaymentBranchToMainRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // Guard'ni chetlab o'tadigan chaqiruvlar (unit, ichki) uchun ham — faqat HQ.
    if (!this.isPrivileged(req?.user)) {
      throw new ForbiddenException(BRANCH_TO_MAIN_HQ_ONLY_MESSAGE);
    }
    const branchId = String(dto.branch_id ?? '').trim();

    if (!branchId) {
      throw new ForbiddenException('branch_id yuborilishi shart');
    }

    // (2026-11-11, Dilshod) «Marketga o'tkazma» — filial pulni HQ'ga bermay,
    // to'g'ridan-to'g'ri marketga o'tkazgan: market majburiy, karta yo'q
    // (kuryer click_to_market dagidek). Pul — finance, bitta tranzaksiya.
    // Chek (2026-11-12) — «O'tkazma» bilan bir xil `hq_transfer` sozlamasi
    // (majburiylik finance'da).
    const isMarketTransfer =
      dto.payment_method === PaymentMethod.CLICK_TO_MARKET;
    const marketId = String(dto.market_id ?? '').trim();
    if (isMarketTransfer) {
      if (!marketId) {
        throw new BadRequestException(
          "«Marketga o'tkazma» da market_id bo'lishi shart",
        );
      }
      // 63HO6cBU — `branch_card_id` (filial kartasi) endi e'tiborsiz.
      if (dto.card_id) {
        throw new BadRequestException(
          "«Marketga o'tkazma» da karta tanlanmaydi (card_id faqat click to'lovida)",
        );
      }
    } else if (marketId) {
      throw new BadRequestException(
        "market_id faqat «Marketga o'tkazma» (click_to_market) usulida beriladi",
      );
    }

    await this.sendBranch(
      { cmd: 'branch.find_by_id' },
      { id: branchId, requester: this.toRequester(req.user) },
    );

    const token = this.resolveTransferToken(idempotencyKey);
    const result = await this.send(
      { cmd: 'finance.cashbox.payment_branch_main' },
      {
        branch_id: branchId,
        amount: dto.amount,
        payment_method: dto.payment_method,
        payment_date: dto.payment_date,
        comment: dto.comment,
        created_by: req.user.sub,
        dedup_epoch: token,
        ...(isMarketTransfer ? { market_id: marketId } : {}),
        // (3PE0B03q) "O'tkazma manbasi" — faqat audit.
        ...(dto.source_user_id
          ? { transfer_source_user_id: dto.source_user_id }
          : {}),
        // T3 — chek siyosati (click va click_to_market; majburiylik
        // finance'da).
        receipt_policy: { kind: 'branch_to_hq' },
        ...(dto.receipt_id ? { receipt_id: dto.receipt_id } : {}),
        // 3PE0B03q — CLICK pul asosiy kassaning qaysi nomli kartasiga.
        ...(dto.card_id ? { card_id: dto.card_id } : {}),
        // 63HO6cBU (P0) — filial kassasi naqd/kartaga ajralmaydi: eski FE
        // yuborgan `branch_card_id` finance'ga uzatilmaydi (e'tiborsiz).
      },
    );
    // branch → HQ settlement advance is enqueued by finance-service via the
    // transactional outbox in the same tx as the cashbox move (Faza 2a).
    return this.withReceiptResponse(result, req.user);
  }

  @Get('cashbox/all-info')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  // 63HO6cBU — menejer `allCashboxHistories` (filial tarixi): chek va filial
  // oyog'i usuli / kartasi rol bo'yicha proyeksiya qilinadi.
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all cashboxes total info' })
  async allCashboxesInfo(
    @Query() query: CashboxAllInfoQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    if (this.isManager(req?.user)) {
      const settlement = await this.buildManagerSettlement(req.user, {
        fromDate: (query as any)?.fromDate,
        toDate: (query as any)?.toDate,
      });
      const ownHistoryResponse = await this.send(
        { cmd: 'finance.history.find_all' },
        {
          user_id: settlement.cashbox?.user_id ?? '',
          cashbox_type: Cashbox_type.BRANCH,
          operation_type: query.operationType,
          source_type: query.sourceType,
          created_by: query.createdBy,
          from_date: query.fromDate,
          to_date: query.toDate,
          page: query.page,
          limit: query.limit,
        },
      );
      const page = Number(query?.page ?? 1);
      const limit = Number(query?.limit ?? 20);

      return {
        statusCode: 200,
        message: "Manager cashbox info (faqat o'ziga tegishli)",
        data: {
          ...this.toBranchSettlementFields(settlement.kassa, settlement),
          mainCashboxTotal: 0,
          courierCashboxTotal: settlement.kassa,
          marketCashboxTotal: 0,
          allCashboxHistories: ownHistoryResponse?.data?.items ?? [],
          couriers: settlement.couriers,
          pagination: ownHistoryResponse?.data?.pagination ?? {
            total: Number(ownHistoryResponse?.data?.total ?? 0),
            page,
            limit,
            totalPages: Number(ownHistoryResponse?.data?.totalPages ?? 0),
          },
        },
      };
    }

    const [financeResponse, branchesResponse] = await Promise.all([
      this.send(
        { cmd: 'finance.cashbox.all_info' },
        {
          ...query,
          cashboxType: Cashbox_type.MAIN,
        },
      ),
      this.sendBranch<{
        data?: {
          items?: Array<{
            type?: string;
            olinishi_kerak?: number | string;
          }>;
        };
      }>(
        { cmd: 'branch.find_all' },
        {
          requester: this.toRequester(req.user),
          query: {
            status: 'active',
            page: 1,
            limit: 1000,
          },
        },
      ).catch(() => null),
    ]);

    /**
     * C2 — "Qabul qilinishi kerak" kartasi = filial menejerlari + HQ
     * kuryerlari. HQ qatorining `olinishi_kerak` i branch-service'da
     * HQ kuryerlari kassalarining MUSBAT balanslari yig'indisi sifatida
     * allaqachon hisoblangan (hq-couriers oynasi bilan bir xil formula) —
     * shuning uchun yangi chaqiruv yo'q, /payments sekinlashmaydi.
     */
    const branches = branchesResponse?.data?.items ?? [];
    let branchManagersReceivable = 0;
    let hqCouriersReceivable = 0;
    for (const branch of branches) {
      const amount = Number(branch?.olinishi_kerak ?? 0);
      const positive = Number.isFinite(amount) && amount > 0 ? amount : 0;
      if (String(branch?.type ?? '').toUpperCase() === 'HQ') {
        hqCouriersReceivable += positive;
      } else {
        branchManagersReceivable += positive;
      }
    }
    const totalReceivable = branchManagersReceivable + hqCouriersReceivable;

    if (financeResponse?.data) {
      financeResponse.data.kassadagi_summa = Number(
        financeResponse.data.mainCashboxTotal ?? 0,
      );
      // "Berilishi kerak" — barcha market kassalarining IMZOLI yig'indisi
      // (2026-12-15, Dilshod: «minus bo'lsa ham ayrilishi kerak»): marketga
      // to'lov kassasi 0 / minusga tushsa ham kartadan to'liq ayriladi,
      // avans va marketlar qarzi ham ayriladi. Moliyaviy balans market
      // qarzi va payments-meta `payable.amount` bilan AYNI son. Avval
      // (audit M16) faqat musbat kassalar edi — u `marketPayableTotal` da
      // o'zgarishsiz qaytadi (to'lanadigan marketlar ro'yxati yig'indisi).
      financeResponse.data.berilishi_kerak = Number(
        financeResponse.data.marketCashboxTotal ?? 0,
      );
      financeResponse.data.branch_managers_receivable =
        branchManagersReceivable;
      financeResponse.data.hq_couriers_receivable = hqCouriersReceivable;
      financeResponse.data.olinishi_kerak = totalReceivable;
      financeResponse.data.courierCashboxTotal = totalReceivable;
    }

    return financeResponse;
  }

  @Get('cashbox/manager/markets')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Menejer: o'z filiali marketlari va filial ulushi (63HO6cBU)",
    description:
      "Filial marketi — o'chirilmagan buyurtmasida `orders.home_branch_id` = menejer filiali. `branch_share` — filial ULUSHI: Σ(`market_amount` − `market_paid_by_branch_amount`) COURIER_SETTLED qatorlarda (buyurtma `home_branch_id` = filial va daftar `branch_id` = filial, filial to'liq to'lamagan) − (filial, market) qoldig'i. `payable` — «To'lash mumkin» = min(`branch_share`, max(marketga qarz, 0)) — to'lov chegarasi shu. Ulush 0 bo'lgan market ham ro'yxatda (to'lov — 400). Kamayish tartibida. `search` — market nomi (yoki id), `page` / `limit` (≤ 100). Javob: `{ branch_id, items: [{ market_id, name, status, branch_share, payable }], total_share, total_payable, pagination }`. Order-service / finance javob bermasa — 503.",
  })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async managerMarkets(
    @Req() req: { user: JwtUser },
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.listManagerMarkets(req.user, { search, page, limit });
  }

  @Get('cashbox/manager/settlement')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Manager cashbox settlement (HQ bilan hisob-kitob)',
  })
  async managerSettlement(
    @Req() req: { user: JwtUser },
    @Query() query: MainCashboxFilterQueryDto,
  ) {
    const settlement = await this.buildManagerSettlement(req.user, query);
    const cash = Number(settlement?.cashbox?.balance_cash ?? 0);
    const card = Number(settlement?.cashbox?.balance_card ?? 0);

    return {
      statusCode: 200,
      message: 'Manager settlement (HQ bilan) hisoblandi',
      data: {
        counterparty: settlement.counterparty,
        kassa: { cash, card, total: settlement.kassa },
        berilishi_kerak: settlement.berilishi_kerak,
        // (2026-11-11) HQ'dan olinishi kerak (HQ ortiqcha qabul qilgan).
        hq_qarzi: settlement.hq_qarzi,
        olinishi_kerak: settlement.olinishi_kerak,
        // j8qCkJhV — hisoblangan, lekin ilgari javobdan tashlab yuborilardi.
        hq_ga_tollangan: settlement.hq_ga_tollangan,
        cashbox: settlement.cashbox,
      },
    };
  }

  @Get('cashbox/manager/payable-to-hq')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Managerdan HQga berilishi kerak summa' })
  async managerPayableToHq(
    @Req() req: { user: JwtUser },
    @Query() query: MainCashboxFilterQueryDto,
  ) {
    const settlement = await this.buildManagerSettlement(req.user, query);

    return {
      statusCode: 200,
      message: 'Manager -> HQ berilishi kerak summa',
      data: {
        counterparty: settlement.counterparty,
        berilishi_kerak: settlement.berilishi_kerak,
        // (2026-11-11) HQ'dan olinishi kerak (HQ ortiqcha qabul qilgan).
        hq_qarzi: settlement.hq_qarzi,
      },
    };
  }

  /**
   * Ega 2026-12-07 — filialning kuryerlari (`branch_users`, COURIER).
   * Xato — 503: kassa tarkibi to'liq bo'lmasa ko'rsatilmaydi.
   */
  private async branchCourierIds(
    branchId: string,
    user: JwtUser,
  ): Promise<string[]> {
    const response = await this.sendBranch<{ data?: any[] }>(
      { cmd: 'branch.user.find_by_branch' },
      { branch_id: branchId, requester: this.toRequester(user) },
    ).catch(() => {
      throw new ServiceUnavailableException(
        "Filial kuryerlarini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      );
    });
    const rows = Array.isArray(response?.data) ? response.data : [];
    return [
      ...new Set(
        rows
          .filter(
            (item: any) =>
              String(item?.role ?? '').toUpperCase() === 'COURIER' &&
              toText(item?.user_id),
          )
          .map((item: any) => toText(item.user_id)),
      ),
    ];
  }

  /** Kassa balansi (yo'q — `null`; boshqa xato — 503). */
  private async cashboxBalanceOf(
    userId: string,
    cashboxType: Cashbox_type,
  ): Promise<number | null> {
    try {
      const response = await this.send<{
        data?: { balance?: unknown } | null;
      }>(
        { cmd: 'finance.cashbox.find_by_user' },
        { user_id: userId, cashbox_type: cashboxType },
      );
      if (!response?.data) return null;
      const balance = Number(response.data.balance ?? 0);
      return Number.isFinite(balance) ? balance : null;
    } catch (error) {
      if (rpcErrorStatus(error) === 404) return null;
      throw new ServiceUnavailableException(
        "Kassa balansini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      );
    }
  }

  /**
   * Ega 2026-12-07 — «Kassa tarkibi» (KURYER): kassadagi summa qaysi
   * buyurtmalardan iborat. Qatorlar — topshirilmagan (PENDING) daftar
   * qatorlari FIFO tartibida, har birida qoldiq qoplashi (`stage`: open /
   * partial / covered / credit / nothing_due). `total` = Σ summa − qoldiq —
   * kuryer kassasi invarianti; `difference` = kassa − `total` (0 bo'lishi
   * kerak; 0 emas — eski / qo'lda tuzatilgan yozuv, buyurtmaga bog'lanmagan).
   * Kuryer — faqat o'zi; menejer — o'z filiali kuryeri; superadmin/admin —
   * istalgan kuryer (`courier_id`). Faqat o'qish.
   */
  @Get('cashbox/courier/breakdown')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.COURIER,
    RoleEnum.MANAGER,
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Kuryer kassasi tarkibi (topshirilmagan buyurtmalar, FIFO)',
  })
  @ApiQuery({ name: 'courier_id', required: false })
  async courierCashboxBreakdown(
    @Req() req: { user: JwtUser },
    @Query('courier_id') courierIdParam?: string,
  ) {
    const user = req.user;
    const ownId = toText(user?.sub);
    const requested = toText(courierIdParam);
    const courierId = requested || ownId;
    if (!/^\d{1,18}$/.test(courierId)) {
      throw new BadRequestException(
        "courier_id raqam ko'rinishida bo'lishi kerak",
      );
    }
    if (courierId !== ownId && !this.isPrivileged(user)) {
      if (!this.isManager(user)) {
        throw new ForbiddenException(
          "Boshqa kuryer kassasini ko'rib bo'lmaydi",
        );
      }
      let branchId = this.extractBranchId(user);
      if (!branchId) {
        branchId = await this.resolveBranchIdByUserId(String(user.sub), user);
      }
      if (
        !branchId ||
        !(await this.branchCourierIds(branchId, user)).includes(courierId)
      ) {
        throw new ForbiddenException('Kuryer sizning filialingizda emas');
      }
    }
    const [breakdown, balance] = await Promise.all([
      this.sendOrder<{ data?: Record<string, any> }>(
        { cmd: 'order.handover.courier_breakdown' },
        { courier_id: courierId },
      ),
      this.cashboxBalanceOf(courierId, Cashbox_type.FOR_COURIER),
    ]);
    const data = breakdown?.data ?? {};
    const total = Number(data.total ?? 0);
    return {
      statusCode: 200,
      message: 'Kuryer kassasi tarkibi',
      data: {
        ...data,
        cashbox_balance: balance,
        difference:
          balance === null ? null : Math.round((balance - total) * 100) / 100,
      },
    };
  }

  /**
   * Ega 2026-12-07 — «Kassa tarkibi» (MENEJER): panel raqamlarining
   * tarkibi, `order.settlement.branch_summary` bilan AYNI formulalar:
   * `from_couriers.total` → «kuryerlardan olinishi kerak», `to_hq.total` →
   * «HQ'ga berilishi kerak» (manfiy — HQ qarzi). Menejer — o'z filiali;
   * superadmin/admin — `branch_id`. Faqat o'qish.
   */
  @Get('cashbox/manager/breakdown')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MANAGER, RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Filial kassasi tarkibi: kuryerlardan olinishi va HQ'ga berilishi kerak (buyurtmalar bo'yicha)",
  })
  @ApiQuery({ name: 'branch_id', required: false })
  async managerCashboxBreakdown(
    @Req() req: { user: JwtUser },
    @Query('branch_id') branchIdParam?: string,
  ) {
    const user = req.user;
    let branchId: string;
    if (this.isPrivileged(user)) {
      branchId = toText(branchIdParam);
    } else {
      branchId = this.extractBranchId(user);
      if (!branchId) {
        branchId = await this.resolveBranchIdByUserId(String(user.sub), user);
      }
    }
    if (!/^\d{1,18}$/.test(String(branchId ?? ''))) {
      throw new BadRequestException('branch_id aniqlanmadi');
    }
    const courierIds = await this.branchCourierIds(branchId, user);
    const [breakdown, kassa, couriers] = await Promise.all([
      this.sendOrder<{ data?: Record<string, any> }>(
        { cmd: 'order.handover.branch_breakdown' },
        { branch_id: branchId, courier_ids: courierIds },
      ),
      this.cashboxBalanceOf(branchId, Cashbox_type.BRANCH),
      courierIds.length
        ? this.sendIdentity<{ data?: any[] }>(
            { cmd: 'identity.courier.find_by_ids' },
            { ids: courierIds },
          )
            .then((res) => (Array.isArray(res?.data) ? res.data : []))
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const data = breakdown?.data ?? {};
    const names = new Map<string, string>(
      (couriers as any[]).map((item) => [toText(item?.id), toText(item?.name)]),
    );
    const fromCouriers = data.from_couriers ?? { couriers: [], total: 0 };
    const toHqTotal = Number(data.to_hq?.total ?? 0);
    const fromTotal = Number(fromCouriers.total ?? 0);
    return {
      statusCode: 200,
      message: 'Filial kassasi tarkibi',
      data: {
        ...data,
        from_couriers: {
          ...fromCouriers,
          couriers: (fromCouriers.couriers ?? []).map((item: any) => ({
            ...item,
            courier_name: names.get(toText(item?.courier_id)) || null,
          })),
        },
        kassa,
        // `cashbox/manager/settlement` bilan AYNI qoidalar.
        olinishi_kerak: Math.max(fromTotal, 0),
        berilishi_kerak: Math.max(toHqTotal, 0),
        hq_qarzi: Math.max(-toHqTotal, 0),
      },
    };
  }

  /**
   * ⚠️ KOMPANIYA HOLATI FAQAT finance-service'da hisoblanadi (AUDIT M1/M5).
   *
   * Ilgari (2026-06-12) bu yerda gateway'ning o'z formulasi bor edi:
   * `main + faol HQ bo'lmagan filiallar olinishi_kerak − market qarzi`.
   * Unda HQ kuryerlaridagi naqd (masalan #109 — 44 980 000 kuryer 119 da)
   * va kargo qarzi umuman sanalmasdi, marketga qarz esa sotuv paytidayoq
   * yozilardi — balans yo'q qarz bilan manfiyga og'ardi. "Kuryerlar"
   * kartasiga ham filial qarzi yozilardi.
   *
   * finance-service `main + chain_receivable + provider_receivable −
   * market_cashbox_payable` ni har buyurtmani BIR MARTA sanab hisoblaydi va
   * `couriers.couriersTotalBalanse` ga kuryer kassalarining haqiqiy
   * yig'indisini beradi. Ikki raqobatdosh nusxa bo'lmasligi uchun gateway
   * faqat uzatadi.
   */
  @Get('cashbox/financial-balanse')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get financial balance' })
  financialBalance() {
    // G1 / financial-balance-lists — sahifa "Marketlar" va "Kuryerlar"
    // ro'yxatlarini chizadi (`markets.allMarketCashboxes`,
    // `couriers.allCourierCashboxes`); ular faqat shu flag bilan to'ldiriladi.
    return this.send(
      { cmd: 'finance.cashbox.financial_balance' },
      { include_party_lists: true },
    );
  }

  // --- Financial balance ledger (company-wide P&L history) ---

  @Post('financial-balance/entries')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Record a manual financial ledger entry (income/expense/bills/salary/correction)',
  })
  @ApiBody({ type: RecordFinancialBalanceRequestDto })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiCreatedResponse({ description: 'Ledger entry recorded' })
  @ApiOkResponse({ description: 'Zero amount skipped; no ledger entry' })
  recordFinancialBalance(
    @Body() dto: RecordFinancialBalanceRequestDto,
    @Req() req: { user?: JwtUser },
    @Headers('idempotency-key') idempotencyKey?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const clientKey = String(idempotencyKey ?? '').trim();
    if (!clientKey || clientKey.length > 255) {
      throw new BadRequestException(
        "Idempotency-Key 1-255 belgi bo'lishi kerak",
      );
    }
    // (2026-12-07) Maosh — faqat «Maosh to'lash» (`POST /finance/salaries/pay`,
    // bank usuli): xodim tanlanadi va uning maosh hisobidan ayriladi.
    if (
      dto.source_type === FinancialSource_type.SALARY ||
      dto.expense_category === ExpenseCategory.SALARY
    ) {
      throw new BadRequestException(SALARY_VIA_PAYOUT_MESSAGE);
    }
    // ljVOuNz4 — manba qoidasi; majburiylik FAQAT shu marshrutda (ichki
    // chaqiruvchilar: investor to'lovi, sotuv oqimlari kategoriyasiz).
    const category = resolveLedgerExpenseCategory(
      dto.source_type,
      dto.expense_category,
    );
    if (category.message) {
      throw new BadRequestException(category.message);
    }
    if (category.missing && financialEntryCategoryRequired()) {
      throw new BadRequestException(SPEND_CATEGORY_REQUIRED_MESSAGE);
    }
    const actorId = String(req.user?.sub ?? '');
    return this.send<{ statusCode?: number; data?: unknown }>(
      { cmd: 'finance.financial_balance.record' },
      {
        ...dto,
        created_by: req.user?.sub ?? null,
        // (cSNJN7GP) Mijoz kaliti tizim kalitlari (`investor-profit:<id>`,
        // `operator-payment:<id>` — ular ham buyurtmasiz, ayni
        // (source_type, dedup_key) unikal indeksida) bilan to'qnashmasin:
        // aks holda admin yuborgan kalit investor to'lovining P&L yozuvini
        // "takroriy" deb yutib yuborishi mumkin edi. Aktor bo'yicha nom
        // fazosi — boshqa adminning kaliti ham to'qnashmaydi.
        dedup_key: `manual-entry:${actorId}:${clientKey}`,
      },
    ).then((result) => {
      // (cSNJN7GP) Nol summa (yozuv yo'q) va takroriy kalit (mavjud yozuv
      // qaytadi) — finance 200; HTTP ham 200 (yangi yozuv — 201).
      if (result?.statusCode === 200) {
        res?.status(200);
      }
      return result;
    });
  }

  @Get('financial-balance/history')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List financial balance ledger entries + current balance',
  })
  @ApiQuery({
    name: 'source_type',
    required: false,
    enum: FinancialSource_type,
  })
  @ApiQuery({
    name: 'expense_category',
    required: false,
    description:
      "(ljVOuNz4) `ExpenseCategory` qiymati yoki `none` — kategoriyasiz qo'lda chiqim / `bills`. Boshqa qiymat → 400.",
  })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  async financialBalanceHistory(
    @Query(
      'source_type',
      new ParseEnumPipe(FinancialSource_type, { optional: true }),
    )
    source_type?: FinancialSource_type,
    @Query('from_date') from_date?: string,
    @Query('to_date') to_date?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('expense_category') expense_category?: string,
  ) {
    if (
      expense_category &&
      expense_category !== EXPENSE_CATEGORY_NONE &&
      !isExpenseCategory(expense_category)
    ) {
      throw new BadRequestException("expense_category noto'g'ri");
    }
    const normalizedLimit = limit ? Number(limit) : undefined;
    const normalizedPage = page ? Math.max(Number(page), 1) : undefined;
    const normalizedOffset = offset
      ? Number(offset)
      : normalizedPage && normalizedLimit
        ? (normalizedPage - 1) * normalizedLimit
        : undefined;

    const response = await this.send(
      { cmd: 'finance.financial_balance.history' },
      {
        source_type,
        expense_category,
        from_date: from_date ?? fromDate,
        to_date: to_date ?? toDate,
        limit: normalizedLimit,
        offset: normalizedOffset,
      },
    );
    return this.attachFinancialActors(response);
  }

  @Get('financial-balance/analytics')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get financial balance analytics and impact analysis',
  })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  financialBalanceAnalytics(
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('from_date') from_date?: string,
    @Query('to_date') to_date?: string,
  ) {
    return this.send(
      { cmd: 'finance.financial_balance.analytics' },
      {
        from_date: from_date ?? fromDate,
        to_date: to_date ?? toDate,
      },
    );
  }

  /**
   * ljVOuNz4 — xarajat kategoriyalari bo'yicha jamlama (Balans → Tahlil):
   * kassa + daftar, qo'shaloq yozuv bir marta, ko'chirishlar kirmaydi,
   * «Kategoriyasiz» ayrim.
   */
  @Get('financial-balance/expense-report')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Xarajatlar kategoriya bo`yicha',
    description:
      "ljVOuNz4. `categories[]` — `{ category, total_amount, transaction_count, percentage }` (kattasi tepada), `uncategorized` — kategoriyasi noma'lum chiqimlar, «Boshqa» ga qo'shilmaydi. `total_amount` = hammasi yig'indisi. Kassalar orasidagi ko'chirishlar (`courier_payment`, `market_payment`, `branch_to_main`), kirim, foyda va tuzatishlar kirmaydi; kassa + daftar juftligi (operator to'lovi, qo'lda chiqim) bir marta sanaladi.",
  })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Expense report',
        data: {
          total_amount: 2150000,
          transaction_count: 4,
          categories: [
            {
              category: 'utilities',
              total_amount: 2000000,
              transaction_count: 1,
              percentage: 93.02,
            },
          ],
          uncategorized: {
            total_amount: 150000,
            transaction_count: 3,
            percentage: 6.98,
          },
        },
      },
    },
  })
  financialBalanceExpenseReport(
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('from_date') from_date?: string,
    @Query('to_date') to_date?: string,
  ) {
    return this.send(
      { cmd: 'finance.financial_balance.expense_report' },
      {
        from_date: from_date ?? fromDate,
        to_date: to_date ?? toDate,
      },
    );
  }

  @Get('financial-balance/top-impacts')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Paginated top-impact financial balance transactions',
    description:
      'guzrGySp — `data.items[]` qatorlarida `created_by_user` (`{ id, name, role }` yoki avtomatik yozuvda `null`) — `financial-balance/history` bilan bir xil.',
  })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async financialBalanceTopImpacts(
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('from_date') from_date?: string,
    @Query('to_date') to_date?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const response = await this.send<unknown>(
      { cmd: 'finance.financial_balance.top_impacts' },
      {
        from_date: from_date ?? fromDate,
        to_date: to_date ?? toDate,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
    );
    // (guzrGySp) «Kiritgan» ustuni — history bilan bir xil minimal aktor.
    return (await this.attachFinancialActors(response)) as unknown;
  }

  /**
   * qzjTMWPb — Balans sahifasi: KPI kartalari (Kassa, Yo'ldagi pul, Marketlar
   * qarzi, Umumiy balans) uchun kunlik snapshot qatori («kechaga nisbatan»,
   * 14 kunlik chiziq) + P&L daftarining kunlik kirim/chiqim va kun oxiri
   * qoldig'i («Daftar qoldig'i», «Davr boshida», «Eng yuqori», waterfall
   * «Davr boshi» o'tgan davr uchun ham). Rollar — boshqa
   * `financial-balance/*` bilan AYNI (superadmin, admin). Faqat o'qish.
   */
  @Get('financial-balance/daily')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Balans: kunlik snapshot va daftar qoldig'i",
    description:
      'qzjTMWPb. `days[].snapshot` — kun OXIRIDAGI kompaniya holati (bugun uchun `null`: jonli qiymat ' +
      "`GET /finance/cashbox/financial-balanse` dan). Kartalar: Kassa = `main_balance`, Yo'ldagi pul = `in_transit` " +
      '(`chain_receivable + provider_receivable`), Marketlar qarzi = `markets_debt` (= −`market_cashbox_total`), ' +
      'Umumiy balans = `current_situation`. `source: backfill` kunlarida (tarixdan qayta qurilgan) `chain_receivable`, ' +
      "`provider_receivable`, `in_transit`, `current_situation` = `null` — ularni tarixdan tiklab bo'lmaydi; kassa " +
      "yig'indilari aniq. «Kechaga nisbatan» = jonli − `days[kecha].snapshot`. `previous_day` — `from_date` dan oldingi " +
      "kun snapshot'i. `days[].ledger` — P&L daftari: `opening_balance`/`closing_balance` (kun boshi/oxiri), " +
      "`income`/`expense`/`net`/`count`; `ledger.opening_balance` — davr boshi, `ledger.peak` — eng yuqori kun oxiri qoldig'i.",
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Kunlik moliyaviy balans',
        data: {
          timezone: 'Asia/Tashkent',
          from: '2026-10-01',
          to: '2026-10-08',
          last_snapshot_date: '2026-10-07',
          previous_day: { date: '2026-09-30', snapshot: null },
          ledger: {
            opening_balance: 7507000,
            closing_balance: 8437500,
            income: 9836500,
            expense: 8906000,
            net: 930500,
            count: 186,
            peak: { date: '2026-10-06', balance: 15805000 },
          },
          days: [
            {
              date: '2026-10-07',
              snapshot: {
                source: 'live',
                captured_at: '2026-10-07T19:05:00.000Z',
                main_balance: 23700000,
                main_balance_cash: 17500000,
                main_balance_card: 6200000,
                chain_receivable: 11000000,
                provider_receivable: 1150000,
                in_transit: 12150000,
                market_cashbox_total: 12300000,
                market_payable_total: 12400000,
                markets_debt: -12300000,
                courier_cashbox_total: 3100000,
                branch_cashbox_total: 2400000,
                current_situation: 23550000,
                ledger_balance: 8410500,
              },
              ledger: {
                opening_balance: 11878500,
                closing_balance: 8410500,
                income: 32000,
                expense: 3500000,
                net: -3468000,
                count: 2,
              },
            },
          ],
        },
      },
    },
  })
  financialBalanceDaily(@Query() query: FinancialBalanceDailyQueryDto) {
    return this.send(
      { cmd: 'finance.financial_balance.daily' },
      {
        from_date: query?.from_date ?? query?.fromDate,
        to_date: query?.to_date ?? query?.toDate,
      },
    );
  }

  /**
   * Tizim bo'yicha oylik daromad / xarajat / sof foyda grafigi (ega
   * 2026-11-28). Qoidalar FAQAT `finance.pnl.series` da (`@app/common`
   * `pnlSql` — investor ulushi bilan bir manba); gateway hech narsani qayta
   * hisoblamaydi, faqat qatori yo'q oy/kunni 0 bilan to'ldiradi.
   */
  @Get('pnl')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Tizim P&L: oylik daromad, xarajat, sof foyda',
    description:
      "P&L daftari (`financial_balance_history`) bo'yicha har oy (yoki kun). `gross` — daromad: sotuv foydasi " +
      '(`sell_profit`), uning qaytarilishi (`correction`, `rollback-extra:*` va `extra-cost-neutralize:*` dan tashqari), ' +
      "pickup haqi (`pickup_fee`). `opex` — xarajat (musbat son): ish haqi, hisoblar va TOIFALI qo'lda chiqim («Boshqa» emas). " +
      "`other_expense` — «Boshqa» toifali yoki toifasiz qo'lda chiqim (o'tkazmalar, qurilish, kamomad …), alohida, sof " +
      "foydadan AYRILMAYDI (ega 2026-12-07). Buyurtma qo'shimcha " +
      "xarajati (va uning tuzatishlari) KIRMAYDI — marketdan ayriladi, kompaniyaga ta'siri nol; 2026-12-06 dan daftarga " +
      'umuman yozilmaydi, eskilari bitta tuzatish bilan neytrallangan. `net` = `gross` − `opex`. ' +
      "`other_income` — qo'lda kirim (`manual_income`), alohida, sof foydaga KIRMAYDI. Investorga foyda to'lovi " +
      '(`investor-profit:*`) umuman kirmaydi. Kalit — Toshkent ish kuni. `items` — `from_day`..`to_day` dagi HAR oy ' +
      "(kun), qatori yo'g'i 0 bilan; chetdagi oylar chala bo'lishi mumkin (masalan joriy oy). Sukut: joriy oy bilan " +
      "12 oy. Noto'g'ri sana, `from_day` > `to_day`, oraliq > 3700 kun — 400.",
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'P&L series',
        data: {
          from_day: '2026-09-01',
          to_day: '2026-11-28',
          granularity: 'month',
          items: [
            {
              period: '2026-09',
              gross: 41250000,
              opex: 18400000,
              net: 22850000,
              other_income: 5000000,
              other_expense: 12000000,
            },
            {
              period: '2026-10',
              gross: 0,
              opex: 0,
              net: 0,
              other_income: 0,
              other_expense: 0,
            },
            {
              period: '2026-11',
              gross: 38900000,
              opex: 21300000,
              net: 17600000,
              other_income: 0,
              other_expense: 0,
            },
          ],
          totals: {
            gross: 80150000,
            opex: 39700000,
            net: 40450000,
            other_income: 5000000,
            other_expense: 12000000,
          },
        },
      },
    },
  })
  async pnlSeries(@Query() query: FinancePnlQueryDto) {
    const granularity: PnlGranularity =
      query?.granularity === 'day' ? 'day' : 'month';
    const toDay = query?.to_day ?? businessDayKey(new Date());
    const fromDay =
      query?.from_day ?? pnlMonthsBackStart(toDay, PNL_DEFAULT_MONTHS);
    const response = await this.send<{
      data?: {
        from_day: string;
        to_day: string;
        granularity: PnlGranularity;
        items: PnlPoint[];
      };
    }>(
      { cmd: 'finance.pnl.series' },
      { from_day: fromDay, to_day: toDay, granularity },
    );
    const data = response?.data;
    if (!data || !Array.isArray(data.items)) return response;
    return {
      ...response,
      data: {
        ...data,
        items: fillPnlSeries(
          data.items,
          data.from_day,
          data.to_day,
          data.granularity,
        ),
      },
    };
  }

  @Patch('cashbox/spend')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  // 63HO6cBU (P0, PR-B) — filialda «Kassadan xarajat» / «Kassani to'ldirish»
  // yo'q: menejer — 403 (RolesGuard). Faqat HQ asosiy kassasi.
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Spend money from main cashbox',
    description:
      "Elchi Pochta №1 — `expense_category_id` MAJBURIY (`GET /finance/cashbox/expense-categories`, raqamli satr): yo'q/bo'sh/raqam emas → 400 «Xarajat kategoriyasini tanlang»; mavjud va o'chirilmagan bo'lishi shart (aks holda 400). `comment` ixtiyoriy (ljVOuNz4: `CASHBOX_SPEND_COMMENT_REQUIRED=on` bo'lsa bo'sh izoh → 400 «Izoh majburiy»). `data.history` va kassa tarixi qatorlarida `expense_category_id` + `expense_category_name` (snapshot); `data.financial_balance_entry.expense_category` — yopiq ro'yxatdagi mosi. " +
      "(T3, BE-C — ega 2026-11-10) Chek FAQAT karta chiqimida (`type: \"click\"`): karta — `GET /finance/receipt-settings` → `manual_expense.photo_required` yoqiq bo'lsa `receipt_id` MAJBURIY (yo'q → 400 `RECEIPT_REQUIRED`), chek bog'lanadi va AI tahlili (avvalgidek). Naqd (`type` yo'q yoki `cash`) va `click_to_market` — chek so'ralmaydi (sozlama yoqiq bo'lsa ham), `receipt_id` → 400 `RECEIPT_NOT_APPLICABLE` «Bu operatsiyada chek qo'llanmaydi» (pul, tarix, P&L yozilmaydi). Javobda `data.receipt: { id, ai_status } | null` (naqd — doim `null`).",
  })
  @ApiBody({ type: MainCashboxSpendRequestDto })
  async spendMoney(
    @Req() req: { user: JwtUser },
    @Body() dto: MainCashboxSpendRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // ljVOuNz4 — kalit bilan (sukut: izoh ixtiyoriy, ega 2026-10-22).
    if (cashboxSpendCommentRequired() && !String(dto.comment ?? '').trim()) {
      throw new BadRequestException('Izoh majburiy');
    }
    // 63HO6cBU (PR-B) — guard'ni chetlab o'tadigan chaqiruvlar uchun ham:
    // faqat HQ (superadmin/admin), faqat asosiy (MAIN) kassa.
    if (!this.isPrivileged(req?.user)) {
      throw new ForbiddenException(BRANCH_MANUAL_CASHBOX_FORBIDDEN_MESSAGE);
    }
    const targetUserId = req.user.sub;
    const token = this.resolveTransferToken(idempotencyKey);
    const result = await this.send(
      { cmd: 'finance.cashbox.spend' },
      {
        ...dto,
        user_id: targetUserId,
        created_by: req.user.sub,
        dedup_epoch: token,
        cashbox_type: Cashbox_type.MAIN,
        // IgR4FVsR — qo'lda operatsiya P&L daftariga AYNI tranzaksiyada
        // yoziladi (alohida POST /financial-balance/entries KERAK EMAS).
        financial_ledger: true,
        // T3 — qo'lda chiqim cheki (majburiylik finance'da, sozlama bo'yicha;
        // BE-C — faqat karta `click` chiqimida, naqd + chek → 400).
        receipt_policy: { kind: 'manual_expense' },
      },
    );
    return this.withReceiptResponse(result, req.user);
  }

  /**
   * T3 — javobdagi `data.receipt` dan ichki `ai_request_id` olib tashlanadi
   * (FE'ga `{ id, ai_status }`); `pending` bo'lsa AI tahlili fonda boshlanadi
   * (T3-3, javob kutilmaydi).
   */
  private withReceiptResponse<T>(result: T, user: JwtUser): T {
    const data = (result as { data?: { receipt?: unknown } } | null)?.data;
    if (!data || !('receipt' in data)) return result;
    const receipt = data.receipt as {
      id?: unknown;
      ai_status?: unknown;
      ai_request_id?: unknown;
      file_key?: unknown;
      mime?: unknown;
    } | null;
    if (receipt && typeof receipt === 'object') {
      if (
        receipt.ai_status === 'pending' &&
        typeof receipt.ai_request_id === 'string' &&
        receipt.ai_request_id &&
        typeof receipt.file_key === 'string'
      ) {
        // Fon vazifasi: javob kutilmaydi (natija realtime orqali keladi).
        void this.runReceiptAiCheck({
          receipt_id: String(receipt.id),
          ai_request_id: receipt.ai_request_id,
          file_key: receipt.file_key,
          mime: typeof receipt.mime === 'string' ? receipt.mime : 'image/jpeg',
          user,
        });
      }
      data.receipt = {
        id: receipt.id ?? null,
        ai_status: receipt.ai_status ?? null,
      };
    }
    return result;
  }

  /**
   * (T3-3) Chek AI tahlili — fon vazifasi, HECH QACHON throw qilmaydi
   * (`runBalanceAiCheck` naqshi): `file.read` → `ai.finance.receipt_extract`
   * (60 s) → `finance.receipt.ai_result`. Finance eski `ai_request_id` li
   * natijani e'tiborsiz qoldiradi. Logga faqat ID (rasm / karta / ism YO'Q).
   */
  async runReceiptAiCheck(input: {
    receipt_id: string;
    ai_request_id: string;
    file_key: string;
    mime: string;
    user: JwtUser;
  }): Promise<void> {
    let result: AiReceiptExtractResponse = { ok: false, reason: 'disabled' };
    try {
      const file = await this.sendFile<{ data?: { body_base64?: unknown } }>(
        { cmd: 'file.read' },
        { key: input.file_key },
      );
      const image =
        typeof file?.data?.body_base64 === 'string'
          ? file.data.body_base64
          : '';
      const prepared = image
        ? await prepareReceiptAiImage(image, input.mime)
        : null;
      if (!prepared) {
        result = { ok: false, reason: 'network' };
      } else if ('reason' in prepared) {
        // Qayta urinish foyda bermaydi — AI chaqirilmaydi (`unreadable`).
        result = { ok: false, reason: prepared.reason };
      } else if (this.aiClient) {
        result = await firstValueFrom(
          this.aiClient
            .send<AiReceiptExtractResponse>(
              { cmd: 'ai.finance.receipt_extract' },
              {
                image_base64: prepared.image_base64,
                media_type: prepared.media_type,
                receipt_id: input.receipt_id,
                requester: {
                  id: String(input.user?.sub ?? ''),
                  roles: this.getUserRoles(input.user),
                },
                deadline_at: Date.now() + SHIFT_AI_TIMEOUT_MS - 5000,
              },
            )
            .pipe(timeout(SHIFT_AI_TIMEOUT_MS)),
        );
      }
    } catch (error) {
      this.shiftCheckLogger.warn(
        `Chek AI tahlili xatosi receipt=${input.receipt_id}: ${
          error instanceof TimeoutError ? 'timeout' : 'rpc_error'
        }`,
      );
      result = { ok: false, reason: 'network' };
    }
    try {
      await this.send(
        { cmd: 'finance.receipt.ai_result' },
        {
          receipt_id: input.receipt_id,
          ai_request_id: input.ai_request_id,
          result,
        },
      );
    } catch {
      this.shiftCheckLogger.warn(
        `Chek AI natijasi yozilmadi receipt=${input.receipt_id}`,
      );
    }
  }

  @Patch('cashbox/fill')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // 63HO6cBU (P0, PR-B) — filialda «Kassadan xarajat» / «Kassani to'ldirish»
  // yo'q: menejer — 403 (RolesGuard). Faqat HQ asosiy kassasi.
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Fill main cashbox' })
  @ApiBody({ type: MainCashboxManualRequestDto })
  async fillCashbox(
    @Req() req: { user: JwtUser },
    @Body() dto: MainCashboxManualRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // 63HO6cBU (PR-B) — guard'ni chetlab o'tadigan chaqiruvlar uchun ham:
    // faqat HQ (superadmin/admin), faqat asosiy (MAIN) kassa.
    if (!this.isPrivileged(req?.user)) {
      throw new ForbiddenException(BRANCH_MANUAL_CASHBOX_FORBIDDEN_MESSAGE);
    }
    const targetUserId = req.user.sub;
    const token = this.resolveTransferToken(idempotencyKey);
    return this.send(
      { cmd: 'finance.cashbox.fill' },
      {
        ...dto,
        user_id: targetUserId,
        created_by: req.user.sub,
        dedup_epoch: token,
        cashbox_type: Cashbox_type.MAIN,
        // IgR4FVsR — qo'lda operatsiya P&L daftariga AYNI tranzaksiyada
        // yoziladi (alohida POST /financial-balance/entries KERAK EMAS).
        financial_ledger: true,
      },
    );
  }

  /**
   * KRN902pg — «To'lov usuli» / «Karta» filtri faqat usulni to'liq ko'radigan
   * rollarga (SA/admin, menejer, registrator). Kuryer filial oyog'i qatorida
   * usulni ko'rmaydi (63HO6cBU) — filtr natijasi uni oshkor qilardi; market
   * kassasida bunday sahifa yo'q.
   */
  private assertMethodCardFilterAllowed(
    user: JwtUser | undefined,
    query: { payment_method?: string; card_id?: string } | undefined,
  ) {
    if (
      (query?.payment_method || query?.card_id) &&
      !canSeeBranchLegMethod(this.getUserRoles(user))
    ) {
      throw new ForbiddenException(
        "To'lov usuli va karta filtri faqat SA/admin/menejer/registratorga",
      );
    }
  }

  @Get('history')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.COURIER,
    RoleEnum.MARKET,
  )
  // T3 — tarixdagi `receipt`: rol bo'yicha (kuryer/market/registrator — yo'q).
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Find cashbox history list',
    description:
      'GaBIPi3Z (2-band): `data.counts` — `{ all, income, expense }` tab sonlari («Barchasi / Kirim / Chiqim»): ' +
      'AYNI filtrlar va rol doirasi (kassa, kassa turi, manba, sana, foydalanuvchi), faqat `operation_type` SIZ — ' +
      "tanlangan tabdan qat'i nazar. `all = income + expense + o'tkazma izi juftlari`. `pagination.total` — joriy (tabli) ro'yxat jami. " +
      "(2026-11-26) O'tkazma izi (bitta to'lovda o'sha kassada +X / −X): «Kirim» / «Chiqim» tablarida yo'q; «Barchasi» da juftdan faqat kirim oyog'i, chiqim oyog'i `pass_through_partner` da. " +
      "63HO6cBU: qatorlarda ixtiyoriy `branch_leg: true` — filial kassasi qatori, kuryer → filial to'lovining kuryer qatori va bog'lanmagan eski kuryer to'lovi (`transfer_id` yo'q, manba — kuryerning o'zi); KURYER ko'rinishida shu qatorlarda `payment_method`, `card_id`, `card`, `transfer_source_user_id`, `transfer_source_user` — `null`; menejer va registrator usulni ko'radi (ega qarori Q2). FILIAL kassasida `balance_card` doim 0.",
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Cashbox histories',
        data: {
          items: [],
          counts: { all: 11, income: 9, expense: 2 },
          pagination: { total: 2, page: 1, limit: 20, totalPages: 1 },
        },
      },
    },
  })
  @ApiQuery({ name: 'cashbox_id', required: false })
  @ApiQuery({ name: 'user_id', required: false })
  @ApiQuery({
    name: 'cashbox_type',
    required: false,
    enum: Cashbox_type,
  })
  @ApiQuery({
    name: 'cashboxType',
    required: false,
    enum: Cashbox_type,
  })
  @ApiQuery({ name: 'operation_type', required: false })
  @ApiQuery({ name: 'source_type', required: false })
  @ApiQuery({ name: 'source_id', required: false })
  @ApiQuery({ name: 'source_user_id', required: false })
  @ApiQuery({ name: 'source_branch_id', required: false })
  @ApiQuery({ name: 'created_by', required: false })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async findHistory(
    @Query() query: FindHistoryQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    // (2026-11-26, ega) Ekran ro'yxati: o'tkazma izi jufti «Barchasi» da
    // BITTA qator (`collapse_pass_through` — kirim oyog'i + `pass_through_partner`).
    // Excel va boshqa o'quvchilar bu bayroqsiz — ikkala qator.
    // T3 — «Chek holati» filtri faqat chekni ko'ra oladigan rollarga.
    if (query.receipt_status && !canSeeReceipts(this.getUserRoles(req?.user))) {
      throw new ForbiddenException(
        'Chek holati filtri faqat SA/admin/menejerga',
      );
    }
    this.assertMethodCardFilterAllowed(req?.user, query);
    if (
      this.hasRole(req?.user, RoleEnum.MARKET) &&
      !this.isPrivileged(req?.user)
    ) {
      return this.attachCreatedByUsersToHistoryResponse(
        await this.send(
          { cmd: 'finance.history.find_all' },
          {
            ...query,
            user_id: String(req.user.sub),
            cashbox_type: Cashbox_type.FOR_MARKET,
            include_receipts: false,
            collapse_pass_through: true,
          },
        ),
      );
    }

    if (
      this.hasRole(req?.user, RoleEnum.COURIER) &&
      !this.isPrivileged(req?.user)
    ) {
      return this.attachCreatedByUsersToHistoryResponse(
        await this.send(
          { cmd: 'finance.history.find_all' },
          {
            ...query,
            user_id: String(req.user.sub),
            cashbox_type: Cashbox_type.FOR_COURIER,
            include_receipts: false,
            collapse_pass_through: true,
          },
        ),
      );
    }

    if (
      this.hasRole(req?.user, RoleEnum.MANAGER) &&
      !this.isPrivileged(req?.user)
    ) {
      const branchId =
        this.extractBranchId(req.user) ||
        (await this.resolveBranchIdByUserId(String(req.user.sub), req.user));
      if (!branchId) {
        throw new ForbiddenException("Managerning branch'i topilmadi");
      }
      const isBranchToMainHistory =
        String(query?.source_type ?? '') === String(Source_type.BRANCH_TO_MAIN);

      const historyResponse = await this.send(
        { cmd: 'finance.history.find_all' },
        isBranchToMainHistory
          ? {
              ...query,
              user_id: branchId,
              cashbox_type: Cashbox_type.BRANCH,
              source_type: Source_type.BRANCH_TO_MAIN,
              operation_type: Operation_type.EXPENSE,
              include_receipts: true,
              collapse_pass_through: true,
            }
          : {
              ...query,
              user_id: branchId,
              cashbox_type: Cashbox_type.BRANCH,
              include_receipts: true,
              collapse_pass_through: true,
            },
      );

      const items = historyResponse?.data?.items;
      if (isBranchToMainHistory && Array.isArray(items) && items.length === 0) {
        const settlement = await this.buildManagerSettlement(req.user, {
          fromDate: query?.from_date,
          toDate: query?.to_date,
        });
        const pendingAmount = Number(settlement?.berilishi_kerak ?? 0);
        if (pendingAmount > 0) {
          historyResponse.data.items = [
            {
              id: `pending-branch-to-hq-${branchId}`,
              is_virtual: true,
              status: 'pending',
              operation_type: Operation_type.EXPENSE,
              cashbox_id: settlement?.cashbox?.id ?? null,
              source_type: Source_type.BRANCH_TO_MAIN,
              source_id: null,
              source_user_id: branchId,
              amount: pendingAmount,
              balance_after: settlement?.cashbox?.balance ?? 0,
              balance_cash_after: settlement?.cashbox?.balance_cash ?? null,
              balance_card_after: settlement?.cashbox?.balance_card ?? null,
              payment_method: null,
              comment: 'Bosh ofisga berilishi kerak',
              created_by: req.user.sub,
              payment_date: null,
              cashbox: settlement?.cashbox ?? null,
            },
          ];
          historyResponse.data.pagination = {
            ...(historyResponse.data.pagination ?? {}),
            total: 1,
            page: Number(query?.page ?? 1),
            limit: Number(query?.limit ?? 20),
            totalPages: 1,
          };
        }
      }

      return this.attachCreatedByUsersToHistoryResponse(historyResponse);
    }

    /**
     * CODE-08 (C11): registrator FAQAT o'z filiali kassasining tarixini
     * ko'radi. Ilgari u quyidagi umumiy yo'lga tushardi va istalgan kassa
     * (MAIN, kuryer, market, boshqa filiallar) tarixini o'qiy olardi.
     */
    if (
      this.hasRole(req?.user, RoleEnum.REGISTRATOR) &&
      !this.isPrivileged(req?.user)
    ) {
      const branchId = await this.resolveOwnBranchId(req.user);
      if (!branchId) {
        throw new ForbiddenException('Registratorning filiali topilmadi');
      }
      return this.attachCreatedByUsersToHistoryResponse(
        await this.send(
          { cmd: 'finance.history.find_all' },
          {
            ...query,
            user_id: branchId,
            cashbox_type: Cashbox_type.BRANCH,
            include_receipts: false,
            collapse_pass_through: true,
          },
        ),
      );
    }

    const hasCashboxSelector = Boolean(
      query.cashbox_id ||
      query.user_id ||
      query.cashbox_type ||
      query.cashboxType,
    );

    return this.attachCreatedByUsersToHistoryResponse(
      await this.send(
        { cmd: 'finance.history.find_all' },
        {
          ...(hasCashboxSelector
            ? query
            : { ...query, cashbox_type: Cashbox_type.MAIN }),
          include_receipts: this.canSeeReceiptsOf(req?.user),
          collapse_pass_through: true,
        },
      ),
    );
  }

  /**
   * qzjTMWPb — kunlik kirim/chiqim agregati + kun boshi / oxiri qoldig'i
   * (maket «Pul oqimi», «Kassa oqimi», «Balans dinamikasi», «kechaga
   * nisbatan», sparkline; M5 — kassa tafsilotidagi «Davr boshida» server
   * tomonidan, 100 qatorga bog'liq emas).
   *
   * ROL DOIRASI — `GET /finance/history` bilan AYNI: market / kuryer — faqat
   * o'z kassasi; menejer / registrator — o'z filiali kassasi; superadmin /
   * admin — istalgan tanlov (`cashbox_id` / `user_id` / `cashbox_type`),
   * hech biri bo'lmasa Asosiy kassa. Menejer `cashbox_type=couriers&user_id=`
   * bilan o'z filiali kuryerining kassasini ham so'ray oladi —
   * `GET /finance/cashbox/user/:user_id` bilan AYNI ruxsat tekshiruvi.
   * LOGIST va boshqa rollar — 403 (RolesGuard). Faqat o'qish.
   *
   * ⚠️ `history/:id` dan OLDIN e'lon qilingan (aks holda 'daily' id deb
   * tutilardi).
   */
  @Get('history/daily')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.COURIER,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Kassa: kunlik kirim/chiqim va kun boshi/oxiri qoldig'i",
    description:
      "qzjTMWPb. Toshkent kunlari bo'yicha `days[]`: `income`, `expense`, `net`, `income_count`, `expense_count` " +
      "(cashbox_history'dan jonli, filtrlar bilan — /finance/history bilan bir xil filtr ma'nosi) va " +
      "`opening_balance` / `closing_balance` (kassa doirasining kun boshi/oxiri qoldig'i — manba/tur/yaratgan filtriga " +
      "BOG'LIQ EMAS). `opening_balance` (davr boshi) = `from_date` dan oldingi kun oxiri; `closing_balance` = oxirgi " +
      "o'tgan kun yoki bugun (jonli). Kelajak kunlari qoldig'i `null`. `balance_status`: `ok`; `pending` — kunlik " +
      'snapshot hali qurilmagan (deploydan keyingi birinchi daqiqalar) — qoldiqlar `null`, oqimlar bor; `partial` — ' +
      'snapshot orqada (catch-up davom etyapti). «Kechaga nisbatan» = bugungi `closing_balance` − kechagi `closing_balance`. ' +
      "Sukut oraliq — oxirgi 14 kun; ko'pi bilan 366 kun.",
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Kunlik kirim/chiqim',
        data: {
          timezone: 'Asia/Tashkent',
          from: '2026-10-01',
          to: '2026-10-08',
          scope: { cashbox_type: 'main', cashbox_ids: null },
          filtered: false,
          balance_status: 'ok',
          last_snapshot_date: '2026-10-07',
          opening_balance: 7507000,
          closing_balance: 24615000,
          totals: {
            income: 41260000,
            expense: 23940000,
            net: 17320000,
            income_count: 71,
            expense_count: 57,
          },
          days: [
            {
              date: '2026-10-08',
              income: 6970000,
              expense: 2400000,
              net: 4570000,
              income_count: 9,
              expense_count: 3,
              opening_balance: 20045000,
              closing_balance: 24615000,
            },
          ],
        },
      },
    },
  })
  async historyDaily(
    @Query() query: HistoryDailyQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendHistoryAggregate('finance.history.daily', query, req?.user);
  }

  /**
   * «Asosiy kassa» sahifasi kartalari — davr jamlari va oy manbalari SQL
   * bilan. Ilgari frontend buning uchun butun tarixni (`limit=10000`) tortardi.
   * Rol doirasi va filtrlar — `history/daily` bilan AYNI.
   *
   * ⚠️ `history/:id` dan OLDIN e'lon qilingan (aks holda 'summary' id deb
   * tutilardi).
   */
  @Get('history/summary')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
    RoleEnum.COURIER,
    RoleEnum.MARKET,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Kassa: bugun / hafta / oy kirim-chiqimi va oy manbalari',
    description:
      "`periods.today|week|month`: `{ from, to, income, expense }` — Toshkent kalendar kuni, hafta dushanbadan, oy 1-kunidan, bugungacha. Sana — `payment_date`, bo'lmasa `createdAt`; tahrirdan keyingi yangi to'lov — `createdAt`. " +
      "`month_sources.income|expense`: `[{ source_type, amount }]` — shu oy, kamayish tartibida. O'tkazma izi (`pass_through`) hech biriga kirmaydi. " +
      "Rol doirasi va filtrlar — `GET /finance/history/daily` bilan AYNI; `from_date` / `to_date` berilmasa — butun tarix (sukut oraliq yo'q).",
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Kassa davr jamlari',
        data: {
          timezone: 'Asia/Tashkent',
          periods: {
            today: {
              from: '2026-12-24',
              to: '2026-12-24',
              income: 6970000,
              expense: 2400000,
            },
            week: {
              from: '2026-12-21',
              to: '2026-12-24',
              income: 21400000,
              expense: 9800000,
            },
            month: {
              from: '2026-12-01',
              to: '2026-12-24',
              income: 41260000,
              expense: 23940000,
            },
          },
          month_sources: {
            income: [{ source_type: 'courier_payment', amount: 41260000 }],
            expense: [{ source_type: 'market_payment', amount: 23940000 }],
          },
        },
      },
    },
  })
  async historySummary(
    @Query() query: HistoryDailyQueryDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendHistoryAggregate(
      'finance.history.summary',
      query,
      req?.user,
    );
  }

  /** `history/daily` va `history/summary` — AYNI filtrlar va rol doirasi. */
  private async sendHistoryAggregate(
    cmd: 'finance.history.daily' | 'finance.history.summary',
    query: HistoryDailyQueryDto,
    user: JwtUser,
  ) {
    this.assertMethodCardFilterAllowed(user, query);
    const filters = {
      from_date: query?.from_date ?? query?.fromDate,
      to_date: query?.to_date ?? query?.toDate,
      operation_type: query?.operation_type,
      source_type: query?.source_type,
      source_types: query?.source_types ?? query?.sourceTypes,
      source_user_id: query?.source_user_id,
      created_by: query?.created_by,
      // KRN902pg — `GET /finance/history` bilan AYNI filtr.
      payment_method: query?.payment_method,
      card_id: query?.card_id,
    };
    const send = (scope: Record<string, unknown>) =>
      this.send({ cmd }, { ...filters, ...scope });

    if (!this.isPrivileged(user)) {
      if (this.hasRole(user, RoleEnum.MARKET)) {
        return send({
          user_id: String(user.sub),
          cashbox_type: Cashbox_type.FOR_MARKET,
        });
      }
      if (this.hasRole(user, RoleEnum.COURIER)) {
        return send({
          user_id: String(user.sub),
          cashbox_type: Cashbox_type.FOR_COURIER,
        });
      }
      if (this.hasRole(user, RoleEnum.MANAGER)) {
        const requestedType = query?.cashbox_type ?? query?.cashboxType;
        if (
          requestedType === Cashbox_type.FOR_COURIER &&
          query?.user_id &&
          String(query.user_id) !== String(user.sub)
        ) {
          if (!(await this.canManagerAccessUser(user, query.user_id))) {
            throw new ForbiddenException(
              "Siz bu foydalanuvchi kassasini ko'ra olmaysiz",
            );
          }
          return send({
            user_id: String(query.user_id),
            cashbox_type: Cashbox_type.FOR_COURIER,
          });
        }
        const branchId =
          this.extractBranchId(user) ||
          (await this.resolveBranchIdByUserId(String(user.sub), user));
        if (!branchId) {
          throw new ForbiddenException("Managerning branch'i topilmadi");
        }
        return send({ user_id: branchId, cashbox_type: Cashbox_type.BRANCH });
      }
      if (this.hasRole(user, RoleEnum.REGISTRATOR)) {
        const branchId = await this.resolveOwnBranchId(user);
        if (!branchId) {
          throw new ForbiddenException('Registratorning filiali topilmadi');
        }
        return send({ user_id: branchId, cashbox_type: Cashbox_type.BRANCH });
      }
      throw new ForbiddenException("Bu ma'lumot sizga ruxsat etilmagan");
    }

    const cashboxType = query?.cashbox_type ?? query?.cashboxType;
    const hasSelector = Boolean(
      query?.cashbox_id || query?.user_id || cashboxType,
    );
    return send(
      hasSelector
        ? {
            cashbox_id: query?.cashbox_id,
            user_id: query?.user_id,
            cashbox_type: cashboxType,
          }
        : { cashbox_type: Cashbox_type.MAIN },
    );
  }

  @Get('history/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    RoleEnum.MARKET,
    RoleEnum.MANAGER,
  )
  // T3 — tarixdagi `receipt`: rol bo'yicha (kuryer/market/registrator — yo'q).
  @UseInterceptors(ReceiptProjectionInterceptor)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Find cashbox history detail by id',
    description:
      "T6 (iPlY5yop): `correction` — `null` yoki `{ id, action, payment_kind, role, reason, created_by_name, created_at, original_amount, new_amount, related_history_id, related }`; `related` — o'sha kassadagi juft oyoq `{ id, source_type, role, operation_type, amount, created_at }` (asl → yangi/teskari; teskari/yangi → asl). " +
      "Superadminga `correctable: { allowed, code?, reason?, deadline, window_days, edit_allowed, root_history_id, transfer }`, qamrovdan tashqari turda `correctable: null`; boshqa rollarda kalit yo'q. " +
      "(2026-11-26) `edit_allowed: false` — filial ishtirokidagi to'lov (`transfer.variant`: `courier_click_branch`, `market_branch`, `branch_click_market`) faqat QAYTARILADI; tahrir so'ralsa 409 `NOT_CORRECTABLE` / `reason: 'reverse_only'`. (2026-12-19) Oddiy filial → bosh ofis (`branch_to_main`, naqd / click; `variant: 'branch'`) qaytariladi ham, tahrirlanadi ham; bog'lanmagan eski yozuvda `allowed: false`, `code: 'LEGACY_UNLINKED'`. " +
      "mUhkJHmi (N2 «Qayerdan → Qayerga»): `transfer` — `null` (to'lov shakli aniqlanmadi: LEGACY_UNLINKED, unsupported_type, reversal_row) yoki `{ kind: 'courier_payment'|'market_payment'|'branch_payment', variant: 'courier'|'courier_click'|'courier_click_branch'|'market'|'market_branch'|'branch_click_market'|'branch', payment_method: 'cash'|'click'|'click_to_market', amount, receiver: { cashbox_type: 'main'|'branch', branch_id, name }, courier: { id, name } | null, market: { id, name } | null }`; " +
      "`receiver` — pul qaytadigan kassa: kuryer to'lovida pulni olgan kassa, marketga to'lovda to'lagan kassa (MAIN yoki filial), `branch_click_market` va `branch` da filial (MAIN da `branch_id` va `name` — `null`); `courier` — faqat kuryer to'lovida; `market` — marketga to'lov va click_to_market. Shakl bo'lsa har hukmda bor (ALREADY_CORRECTED, WINDOW_EXPIRED, COURIER_MOVED ham). Nomlar fail-open — topilmasa `null`. " +
      "(2026-11-14) Barcha rollarga: `source_branch` — `branch_to_main` qatorida (2026-12-19: uning teskari qatorida ham) pulni topshirgan filial `{ id, name }`, boshqa turda `null`; `transfer_source_user` — o'tkazma manbasi `{ id, name, role, phone_number }` yoki `null`; `card` — `click` to'lovida MAIN / BRANCH kassaning qaysi kartasiga tushgan / qaysi kartasidan chiqqan `{ id, name, is_default, kind, bank_name, card_network, last4, holder_name }` (`card_id` siz — Asosiy karta; yozuvi yo'q bo'lsa `id: null`), naqd, «Marketga o'tkazma» va kuryer/market kassasida `null`. Fail-open — `null`. " +
      "(2026-12-21) Faqat superadmin / admin: kuryer / market kassasi qatorida (`click`, `transfer_id` bor) `card` — o'sha o'tkazmaning asosiy kassa qatoridagi HQ kartasi (KRN902pg «Karta» filtri bilan bir qoida; qaytarish qatori ham), va `card_leg` — kartani bergan MAIN qator `{ id, operation_type: 'income'|'expense' }` (`expense` — «Qaysi kartadan», `income` — «Qaysi kartaga»); boshqa qatorda `card_leg: null`. Boshqa rollarda kuryer / market qatorida `card: null`, `card_leg` kaliti yo'q. " +
      "63HO6cBU: FILIAL kassasi qatorida `card` doim `null` (filialda karta yo'q). `branch_leg: true` qatorda (filial oyog'i, kuryer → filial to'lovi) KURYER uchun `payment_method`, `card_id`, `card`, `transfer_source_user_id`, `transfer_source_user` — `null`; SA/admin, menejer, registrator — saqlanadi (ega qarori Q2). " +
      "(2026-12-17) `market_transfer` — faqat superadmin, admin, menejer, registrator (kuryer va marketda kalit yo'q): «Marketga o'tkazma» (`click_to_market`) yozuvining qarshi tomoni yoki `null` (boshqa usul, eski `transfer_id` siz yozuv, shakl topilmadi). " +
      "`{ variant: 'courier_click'|'courier_click_branch'|'branch_click_market', leg: 'payer'|'market'|'trace', amount, market: { id, name, phone_number }, from: { kind: 'branch'|'courier', id, name, phone_number, manager: { id, name, phone_number } | null, via_branch: { id, name } | null } }`. " +
      "`leg` — ochilgan yozuv: `payer` — pulni o'tkazgan filial / kuryer kassasi (oynada «Qaysi marketga» = `market`), `market` — market kassasi («Kimdan tushdi» = `from`), `trace` — oraliq iz (MAIN yoki A da filialning +X/−X). `from.manager` — filialning hozirgi faol menejeri (`branch.contact`), faqat `kind: 'branch'`; `from.via_branch` — A (`courier_click_branch`) da pul o'tgan filial. `amount` — o'tkazmaning hamma oyog'idagi bir xil summa. Nom va telefonlar fail-open (`null`).",
  })
  @ApiParam({ name: 'id', description: 'History id (bigint string)' })
  async findHistoryById(
    @Param('id') id: string,
    @Req() req: { user: JwtUser },
  ) {
    const response = await this.send(
      { cmd: 'finance.history.find_by_id' },
      {
        id,
        // T6 — `correctable` bloki faqat superadminga (amal faqat unda).
        include_correctable: this.hasRole(req?.user, RoleEnum.SUPERADMIN),
        // T3 — chek faqat SA/admin/menejerga (finance sukut — yo'q).
        include_receipts: this.canSeeReceiptsOf(req?.user),
        // (2026-12-17) «Marketga o'tkazma» qarshi tomoni — faqat xodimlarga
        // (kuryer / market o'z kassasida ko'rmaydi — ega so'ramagan).
        include_market_transfer: this.canSeeMarketTransferOf(req?.user),
        // (2026-12-21, Dilshod) Kuryer / market qatorida o'tkazmaning HQ
        // kartasi — faqat superadmin / admin («Superadmin bn admin ga
        // ko'rinsin»); menejer, registrator, kuryer, market — `card: null`.
        include_transfer_card: this.isPrivileged(req?.user),
      },
    );

    if (this.isPrivileged(req?.user)) {
      // T6: kuryer ko'chgan bo'lsa — `correctable.allowed = false` (COURIER_MOVED).
      const correctable = response?.data?.correctable;
      if (correctable?.allowed === true) {
        try {
          // Faqat ko'rsatish — har so'rov ≤ 1500 ms; xato bo'lsa `allowed` qoladi.
          const context = await this.paymentCorrectionContext(
            id,
            undefined,
            CORRECTABLE_DISPLAY_TIMEOUT_MS,
          );
          if (
            (await this.courierMovedVerdict(
              context,
              req.user,
              CORRECTABLE_DISPLAY_TIMEOUT_MS,
            )) === 'moved'
          ) {
            response.data.correctable = {
              ...correctable,
              allowed: false,
              code: PAYMENT_CORRECTION_ERROR_CODES.COURIER_MOVED,
            };
          }
        } catch {
          // Ko'rsatish uchun — amalning o'zi qayta tekshiradi.
        }
      }
      return response;
    }

    const cashbox = response?.data?.cashbox;
    if (this.isManager(req?.user)) {
      if (cashbox?.cashbox_type === Cashbox_type.FOR_COURIER) {
        // (2crjWf7v) menejer o'z filiali kuryerining kassa yozuvini ochadi — ro'yxat
        // (`GET cashbox/user/:id?cashbox_type=couriers`) bilan bir xil qoida
        // (`canManagerAccessUser`). Ilgari ro'yxat ochilib, yozuv tafsiloti 403 edi.
        const courierId = String(cashbox?.user_id ?? '');
        if (
          !courierId ||
          !(await this.canManagerAccessUser(req.user, courierId))
        ) {
          throw new ForbiddenException(
            "Siz faqat o'z filialingiz kuryerlari tarixini ko'ra olasiz",
          );
        }
      } else {
        const branchId =
          this.extractBranchId(req.user) ||
          (await this.resolveBranchIdByUserId(String(req.user.sub), req.user));
        if (
          !branchId ||
          String(cashbox?.user_id ?? '') !== String(branchId) ||
          cashbox?.cashbox_type !== Cashbox_type.BRANCH
        ) {
          throw new ForbiddenException(
            "Siz faqat o'z branch'ingiz tarixini ko'ra olasiz",
          );
        }
      }
    } else if (
      this.hasRole(req?.user, RoleEnum.COURIER) ||
      this.hasRole(req?.user, RoleEnum.MARKET)
    ) {
      const expectedCashboxType = this.hasRole(req?.user, RoleEnum.MARKET)
        ? Cashbox_type.FOR_MARKET
        : Cashbox_type.FOR_COURIER;

      if (
        String(cashbox?.user_id ?? '') !== String(req.user.sub) ||
        cashbox?.cashbox_type !== expectedCashboxType
      ) {
        throw new ForbiddenException(
          "Siz faqat o'zingizning kassa tarixingizni ko'ra olasiz",
        );
      }
    } else if (this.hasRole(req?.user, RoleEnum.REGISTRATOR)) {
      // CODE-08 (C11): registrator — faqat o'z filiali kassasi yozuvi.
      const branchId = await this.resolveOwnBranchId(req.user);
      if (
        !branchId ||
        String(cashbox?.user_id ?? '') !== String(branchId) ||
        cashbox?.cashbox_type !== Cashbox_type.BRANCH
      ) {
        throw new ForbiddenException(
          "Siz faqat o'z filialingiz kassa tarixini ko'ra olasiz",
        );
      }
    } else {
      // Boshqa (kutilmagan) rol — yopiq: begona kassa yozuvi qaytmaydi.
      throw new ForbiddenException("Siz bu kassa tarixini ko'ra olmaysiz");
    }

    // kH2zZsz3 (tekshiruv #1): SELL/CANCEL/EXTRA_COST/CORRECTION yozuvi
    // `data.order` ga `order.find_by_id_enriched` qatorini TO'LIQ qo'shadi —
    // ilgari kuryer o'z kassasi yozuvi orqali market tarifi/filial ulushini,
    // market esa kuryer tarifi/ulushini olardi. GET /orders/:id bilan AYNI
    // rol proyeksiyasi (filial xodimlari — o'zgarishsiz).
    return projectOrderPayloadForRoles(req?.user?.roles, response);
  }

  // ─────────── T6 — to'lovni qaytarish / summasini tuzatish ───────────

  @Get('payment-corrections/settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "(T6) To'lovni qaytarish / tuzatish muddati — FAQAT superadmin",
    description:
      "`window_days` (1…365, qator yo'q — 30), `updated_by`, `updated_at`. Muddat zanjirning birinchi to'lovidan hisoblanadi; o'zgarsa darhol hammaga.",
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'success',
        data: {
          window_days: 30,
          updated_by: null,
          updated_at: null,
        },
      },
    },
  })
  getPaymentCorrectionSettings() {
    return this.send({ cmd: 'finance.payment_correction.settings.get' }, {});
  }

  @Patch('payment-corrections/settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiBody({ type: UpdatePaymentCorrectionSettingsRequestDto })
  @ApiOperation({
    summary:
      "(T6) To'lovni qaytarish / tuzatish muddatini o'zgartirish — FAQAT superadmin",
    description:
      '`window_days` — butun son 1…365, aks holda 400. Activity-log: `finance.payment_correction_settings_updated`.',
  })
  updatePaymentCorrectionSettings(
    @Req() req: { user: JwtUser },
    @Body() dto: UpdatePaymentCorrectionSettingsRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.payment_correction.settings.update' },
      {
        window_days: dto.window_days,
        requester_id: String(req.user.sub),
        requester_roles: this.getUserRoles(req.user),
      },
    );
  }

  @Post('history/:id/reverse')
  // T6: yangi tuzatish — 201, o'sha Idempotency-Key bilan takror — 200.
  @UseInterceptors(BodyStatusCodeInterceptor)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiParam({
    name: 'id',
    description:
      "To'lovning ISTALGAN oyog'i (kuryer / filial / qabul qiluvchi / market kassasidagi cashbox_history id)",
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: ReversePaymentRequestDto })
  @ApiOperation({
    summary:
      "(T6) Kuryerdan qabul / marketga to'lov / filialdan bosh ofisga o'tkazmani TO'LIQ qaytarish — FAQAT superadmin",
    description:
      "Har asl oyoqqa teskari qator (`payment_reversal`, `reverses_history_id`, `comment` = sabab); asl qatorlar o'zgarmaydi. Kuryer to'lovi: kuryer +X, qabul qiluvchi (MAIN/BRANCH) −X; click_to_market: + MAIN (yoki menejer yozganda filial) sof 0, market +X. Marketga to'lov: to'lagan kassa (MAIN yoki filial) +X, market +X. Filialdan marketga o'tkazma: filial +X, MAIN sof 0, market +X. Filialdan bosh ofisga (2026-12-19): filial +X, MAIN −X (`click` da pul tushgan karta ham). Bitta tranzaksiya, xatoda pul o'zgarmaydi; buyurtmalar daftari orqaga (outbox). " +
      "201 `{ correction, cashboxes, idempotent: false }`; o'sha kalit → 200 `idempotent: true`; o'sha kalit boshqa so'rovda → 409 `IDEMPOTENCY_KEY_REUSED`. " +
      'Xatolar (`code`): 404 `NOT_FOUND`; 409 `NOT_CORRECTABLE` / `LEGACY_UNLINKED` / `ALREADY_CORRECTED` / `WINDOW_EXPIRED` (+ `deadline`) / `INSUFFICIENT_BALANCE` / `CARD_ARCHIVED`; 400 `IDEMPOTENCY_KEY_REQUIRED`. ' +
      "(2026-11-28, ega) Smena SHART EMAS: filial yoki asosiy kassa smenasi yopiq bo'lsa ham o'tadi (`SHIFT_REQUIRED` / `BRANCH_SHIFT_REQUIRED` bu yo'lda qaytmaydi). Smena ochiq bo'lsa teskari qatorlar shu smena jamisiga kiradi; yopiq bo'lsa — keyingi smenaning ochilish qoldig'ida va hisobotida «Smenalar orasida (smenasiz)».",
  })
  @ApiCreatedResponse({
    schema: {
      example: {
        statusCode: 201,
        message: "To'lov qaytarildi",
        data: {
          correction: {
            id: '12',
            action: 'reverse',
            payment_kind: 'courier_payment',
            original_amount: 500000,
            new_amount: null,
            reason: 'Kuryer pulni bermagan — xato bosilgan',
            created_by: '1',
            created_at: '2026-10-30T09:00:00.000Z',
          },
          cashboxes: [
            {
              id: '7',
              user_id: '301',
              cashbox_type: 'couriers',
              balance: 500000,
              balance_cash: 500000,
              balance_card: 0,
            },
            {
              id: '1',
              user_id: '0',
              cashbox_type: 'main',
              balance: 0,
              balance_cash: 0,
              balance_card: 0,
            },
          ],
          idempotent: false,
        },
      },
    },
  })
  async reversePayment(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: ReversePaymentRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.sendPaymentCorrection(
      'finance.payment_correction.reverse',
      req.user,
      id,
      { reason: dto.reason },
      idempotencyKey,
    );
  }

  @Post('history/:id/correct-amount')
  // T6: yangi tuzatish — 201, o'sha Idempotency-Key bilan takror — 200.
  @UseInterceptors(BodyStatusCodeInterceptor)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiParam({
    name: 'id',
    description: "To'lovning ISTALGAN oyog'i (cashbox_history id)",
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: CorrectPaymentAmountRequestDto })
  @ApiOperation({
    summary:
      "(T6) To'lov summasini tuzatish (qaytarish + yangi summa) — FAQAT superadmin",
    description:
      "Qaytarish + yangi summali to'lov (o'sha usul / karta / qabul qiluvchi), BITTA tranzaksiyada; kvitansiya (`finance.payment_received`) yo'q, tomonlarga `finance.payment_corrected`. Javob `/reverse` bilan bir xil shakl (`correction.action = edit`). " +
      "Qo'shimcha xatolar: 409 `SAME_AMOUNT`; 409 `AMOUNT_EXCEEDS` + `max` (kuryer qoldig'i + X; market qarzi + X — kichigi; filialdan bosh ofisga — filial kassasi + X, «Kassa qarzga ishlaydi» filialida chegara yo'q). Tahrirdan keyingi to'lovni yana tuzatish mumkin, muddat zanjirning birinchi to'lovidan. Smena shart emas (`/reverse` kabi).",
  })
  async correctPaymentAmount(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: CorrectPaymentAmountRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.sendPaymentCorrection(
      'finance.payment_correction.correct_amount',
      req.user,
      id,
      { reason: dto.reason, new_amount: dto.new_amount },
      idempotencyKey,
    );
  }

  /**
   * (T6) Umumiy: `Idempotency-Key` majburiy; BRANCH qabul qilgan to'lovda
   * filial menejerlari bildirishnomaga qo'shiladi (best-effort — topilmasa
   * faqat kuryer/market). Superadmin tekshiruvi
   * servisda ham (`requester_roles`).
   */
  private async sendPaymentCorrection(
    cmd: string,
    user: JwtUser,
    id: string,
    body: Record<string, unknown>,
    idempotencyKey?: string,
  ) {
    if (!/^\d{1,19}$/.test(String(id ?? ''))) {
      throw new BadRequestException("Kassa yozuvi id si noto'g'ri");
    }
    const key = this.readIdempotencyKey(idempotencyKey);
    if (!key) {
      throw new BadRequestException({
        statusCode: 400,
        message: 'Idempotency-Key sarlavhasi majburiy',
        code: PAYMENT_CORRECTION_ERROR_CODES.IDEMPOTENCY_KEY_REQUIRED,
      });
    }
    const context = await this.paymentCorrectionContext(id, key);
    // O'sha kalit bilan tuzatish allaqachon commit bo'lgan — finance 200
    // idempotent qaytaradi; kuryer orada ko'chgan bo'lsa ham tekshirmaymiz.
    if (!context.replay) {
      await this.assertCourierNotMoved(context, user);
      if (cmd === 'finance.payment_correction.correct_amount') {
        await this.assertCorrectionReceivable(context, user);
      }
    }
    const notify = await this.paymentCorrectionManagerIds(context, user);
    return this.send(
      { cmd },
      {
        history_id: String(id),
        ...body,
        idempotency_key: key,
        requester_id: String(user.sub),
        requester_roles: this.getUserRoles(user),
        notify_user_ids: notify,
      },
    );
  }

  /** (T6) To'lov konteksti (qabul qiluvchi, kuryer). Xato — bo'sh kontekst. */
  private async paymentCorrectionContext(
    historyId: string,
    idempotencyKey?: string,
    timeoutMs = 3000,
  ): Promise<PaymentCorrectionContext> {
    try {
      const res = await this.send<{ data?: PaymentCorrectionContext }>(
        { cmd: 'finance.payment_correction.context' },
        {
          history_id: historyId,
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        },
        timeoutMs,
      );
      return res?.data ?? {};
    } catch (error) {
      // 404 / 400 — finance amalning o'zida aniq kod bilan qaytaradi.
      const status = rpcErrorStatus(error);
      if (status !== null && status >= 400 && status < 500) return {};
      throw new ServiceUnavailableException(
        FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
      );
    }
  }

  /**
   * (T6, C3/C4) Summani tuzatish = YANGI kuryer to'lovi: asl qabul qiluvchi
   * bo'yicha oddiy qabul bilan AYNI joylashuv qoidasi — HQ (MAIN) uchun
   * kuryer HQ'niki va filialga tegishli topshirilmagan savdosi yo'q (C4),
   * filial uchun kuryer AYNAN o'sha filialda (C3). Aks holda FIFO boshqa
   * filial qatorlarini yopardi → 409 NOT_CORRECTABLE (to'liq qaytarish
   * mumkin). Tekshiruv xizmati javob bermasa — 503.
   */
  private async assertCorrectionReceivable(
    context: PaymentCorrectionContext,
    user: JwtUser,
  ): Promise<void> {
    const courierId = context.courier_id ? String(context.courier_id) : '';
    if (context.payment_kind !== 'courier_payment' || !courierId) return;
    try {
      if (context.receiver_cashbox_type === Cashbox_type.BRANCH) {
        if (!context.receiver_branch_id) return;
        await this.assertCourierInManagerBranch(
          courierId,
          String(context.receiver_branch_id),
          user,
        );
      } else {
        await this.assertHqCourierReceivable(courierId, user);
      }
    } catch (error) {
      // Faqat 4xx joylashuv hukmlari (400 filial savdosi, 403, 404) — 409.
      // Kodsiz xato (RMQ, identity bo'sh javob) — tekshirib bo'lmadi: 503.
      const status = rpcErrorStatus(error);
      if (status === null || status >= 500) {
        throw new ServiceUnavailableException(
          FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
        );
      }
      throw new ConflictException({
        statusCode: 409,
        code: PAYMENT_CORRECTION_ERROR_CODES.NOT_CORRECTABLE,
        message:
          "Summani tuzatib bo'lmaydi: kuryerda filialga tegishli topshirilmagan savdo bor yoki u qabul qilinmaydi — to'lovni to'liq qaytaring",
      });
    }
  }

  /**
   * (T6, ega sukut qarori) Kuryer to'lovini qaytarish / tuzatish faqat
   * kuryerning HOZIRGI joylashuvi asl qabul qiluvchiga mos bo'lsa: MAIN ↔
   * kuryer HQ filialida, BRANCH X ↔ kuryer X filialida. Aks holda daftar va
   * kassa turli filiallarda ajralib ketardi → 409 `COURIER_MOVED`.
   * Tekshirib bo'lmasa — 503.
   */
  private async assertCourierNotMoved(
    context: PaymentCorrectionContext,
    user: JwtUser,
  ): Promise<void> {
    const verdict = await this.courierMovedVerdict(context, user);
    if (verdict === 'moved') {
      throw new ConflictException({
        statusCode: 409,
        code: PAYMENT_CORRECTION_ERROR_CODES.COURIER_MOVED,
        message:
          "Kuryer boshqa filialga o'tgan — bu to'lovni qaytarib yoki tuzatib bo'lmaydi",
      });
    }
    if (verdict === 'unavailable') {
      throw new ServiceUnavailableException(
        FinanceGatewayController.RECEIVE_CHECK_UNAVAILABLE_MESSAGE,
      );
    }
  }

  /** `ok` | `moved` | `unavailable` (kuryer to'lovi emas — `ok`). */
  private async courierMovedVerdict(
    context: PaymentCorrectionContext,
    user: JwtUser,
    /** Faqat ko'rsatish uchun (tafsilot) — qisqa muddat. */
    timeoutMs?: number,
  ): Promise<'ok' | 'moved' | 'unavailable'> {
    const courierId = context.courier_id ? String(context.courier_id) : '';
    if (context.payment_kind !== 'courier_payment' || !courierId) return 'ok';
    let expected: string;
    let assignment: BranchAssignment | null;
    try {
      [expected, assignment] = await Promise.all([
        context.receiver_cashbox_type === Cashbox_type.BRANCH
          ? Promise.resolve(String(context.receiver_branch_id ?? ''))
          : this.resolveHqBranchId(timeoutMs),
        this.findBranchAssignmentOrThrow(courierId, user, timeoutMs),
      ]);
    } catch {
      return 'unavailable';
    }
    return assignment && expected && assignment.branch_id === expected
      ? 'ok'
      : 'moved';
  }

  /**
   * (CsEZD8EX) Qabul qiluvchi filial menejerlari: `branch_users` (MANAGER) —
   * `POST /managers` faqat shu yerga yozadi — va eski `branches.manager_id`.
   * Best-effort: o'qish xatosi tuzatishni to'xtatmaydi; takror id yuborilmaydi.
   */
  private async paymentCorrectionManagerIds(
    context: PaymentCorrectionContext,
    user: JwtUser,
  ): Promise<string[]> {
    const branchId = context.receiver_branch_id;
    if (!branchId) return [];
    const requester = this.toRequester(user);
    const [users, branch] = await Promise.allSettled([
      this.sendBranch<{ data?: unknown }>(
        { cmd: 'branch.user.find_by_branch' },
        { branch_id: String(branchId), requester },
        3000,
      ),
      this.sendBranch<{ data?: { manager_id?: unknown } }>(
        { cmd: 'branch.find_by_id' },
        { id: String(branchId), requester },
        3000,
      ),
    ]);
    const rows =
      users.status === 'fulfilled' && Array.isArray(users.value?.data)
        ? (users.value.data as Array<Record<string, unknown> | null>)
        : [];
    const ids = rows
      .filter(
        (row) =>
          row?.isDeleted !== true &&
          toText(row?.role).toUpperCase() ===
            FinanceGatewayController.MANAGER_BRANCH_ROLE,
      )
      .map((row) => toText(row?.user_id));
    if (branch.status === 'fulfilled') {
      ids.push(toText(branch.value?.data?.manager_id));
    }
    return [...new Set(ids.filter((id) => /^\d+$/.test(id)))];
  }

  /**
   * R6 (QTCUUgjA — "shu kassaga biriktirilgan ochiq smena") — menejer
   * smenani faqat O'Z filiali kassasida ochadi/yopadi/ko'radi: kassa doirasi
   * (`cashbox_user_id` = filial ID) JWT'dan majburlanadi. Superadmin/admin/
   * registrator — avvalgidek markaziy MAIN kassa (doira yuborilmaydi).
   */
  private async resolveShiftCashboxScope(
    user: JwtUser,
  ): Promise<{ cashbox_user_id?: string }> {
    if (!this.isManager(user) || this.isPrivileged(user)) {
      return {};
    }
    const branchId =
      this.extractBranchId(user) ||
      (await this.resolveBranchIdByUserId(String(user.sub), user));
    if (!branchId) {
      throw new ForbiddenException("Managerning branch'i topilmadi");
    }
    return { cashbox_user_id: String(branchId) };
  }

  @Post('shift/open')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Open shift',
    description:
      "Superadmin/admin/registrator — MAIN kassa smenasi; menejer — o'z filiali kassasi smenasi (R6).",
  })
  @ApiBody({ type: OpenShiftRequestDto })
  async openShift(
    @Req() req: { user: JwtUser },
    @Body() dto: OpenShiftRequestDto,
  ) {
    // (kfdfYDik) Smenani ochgan odam — JWT'dan (body'dagi `opened_by`
    // e'tiborga olinmaydi: boshqa odam nomidan smena ochib bo'lmaydi).
    // Bo'sh body bilan ham ochiladi (BeePost naqshi: `@CurrentUser()`).
    const scope = await this.resolveShiftCashboxScope(req.user);
    return this.send(
      { cmd: 'finance.shift.open' },
      { ...dto, opened_by: String(req.user.sub), ...scope },
    );
  }

  @Post('shift/close')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Close shift',
    description:
      "Menejer faqat o'z filiali kassasining smenasini yopadi (boshqa kassa smenasi — 404) (R6). (8OYPuz7J, ega S5) `closing_balance_cash` (sanalgan naqd) MAJBURIY — yuborilmasa 400; `closing_balance_card` ixtiyoriy. (BE-A, 2026-11-10) ASOSIY kassa smenasida sukut bo'yicha `accounts[]` har faol karta uchun majburiy (400 «Har karta qoldig'ini tasdiqlang: <karta nomlari>»), rasm talab qilingan kartada avval `POST /finance/shift/account-photo` (400 ««<karta>»: qoldiq rasmi (skrinshot) majburiy — avval rasm yuklang»). Filial smenasi — sukut bo'yicha avvalgidek (`accounts[]` ixtiyoriy). Amaldagi qoida — `GET /finance/shift/settings` (`account_check_enabled`, `cards[].photo_required`). 63HO6cBU: FILIAL smenasi bitta jami — `closing_balance_card` yuborilsa `closing_balance_cash` ga QO'SHILADI (bitta «Sanalgan summa»), `accounts[]` e'tiborsiz; javobda `expected_balance_card: 0`, `discrepancy_card: null`.",
  })
  @ApiBody({ type: CloseShiftRequestDto })
  async closeShift(
    @Req() req: { user: JwtUser },
    @Body() dto: CloseShiftRequestDto,
  ) {
    // (kfdfYDik) `closed_by` — JWT'dan (ilgari body'da MAJBURIY edi va
    // frontend yuboradigan `{ comment }` har doim 400 olardi). shift_id /
    // opened_by berilmasa finance o'zining, bo'lmasa MAIN kassaning ochiq
    // smenasini yopadi. R6: menejer uchun doira — o'z filiali kassasi.
    const scope = await this.resolveShiftCashboxScope(req.user);
    // (kiZgTybn) Yopish AI natijasini kutishi mumkin (sukut 15 s, ega chegarasi 30 s).
    return this.send(
      { cmd: 'finance.shift.close' },
      { ...dto, closed_by: String(req.user.sub), ...scope },
      SHIFT_CLOSE_TIMEOUT_MS,
    );
  }

  /**
   * (kiZgTybn) Kassa doirasi smena tekshiruvi uchun: menejer — o'z filiali,
   * registrator — MAIN ('0'), superadmin/admin — cheklovsiz.
   */
  private async resolveShiftCheckScope(
    user: JwtUser,
  ): Promise<{ cashbox_user_id?: string }> {
    if (this.isPrivileged(user)) return {};
    if (this.isManager(user)) return this.resolveShiftCashboxScope(user);
    return { cashbox_user_id: MAIN_SHIFT_CASHBOX_USER_ID };
  }

  private async sendFile<T = any>(
    pattern: object,
    payload: object,
    timeoutMs = 15000,
  ): Promise<T> {
    if (!this.fileClient) {
      throw new ServiceUnavailableException('Fayl xizmati sozlanmagan');
    }
    return firstValueFrom(
      this.fileClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Fayl xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  /**
   * Shaxsiy kalit → brauzer ochadigan qisqa muddatli havola (300 s) yoki null.
   *
   * (kiZgTybn, prod 2026-10-26) Ilgari `file.get_url` — file-service S3
   * havolasini ICHKI `MINIO_ENDPOINT` bilan imzolardi (`http://minio:9000/…`),
   * brauzer uni ocha olmasdi. Endi gateway o'zi imzolaydi va baytlarni
   * `GET files/signed/:token` orqali beradi (dalil fayllari kabi `file.read`).
   * Havola faqat shu yerda — kassa doirasi tekshirilgan javoblarda — yaratiladi.
   */
  private shiftFileUrl(req: OriginRequest, key: unknown): string | null {
    return buildFileLinkUrl(req, key);
  }

  /**
   * Hisobot / javobdagi karta qatori: kalit o'rniga imzolangan havola.
   * BE-B: finance `can_upload_late` — FAQAT qoida (avto-yopilgan MAIN smena +
   * 24 soat oynasi); bu yerda rol bilan birlashtiriladi (chek
   * `can_reanalyze` naqshi): faqat superadmin / admin uchun `true`.
   */
  private withPhotoUrl(
    req: OriginRequest,
    row: Record<string, unknown>,
    includeAiRaw: boolean,
    canUploadLateRole = false,
  ): Record<string, unknown> {
    const { photo_file_key: key, ai_raw: aiRaw, ...rest } = row;
    const photoUrl = this.shiftFileUrl(req, key);
    return {
      ...rest,
      has_photo: Boolean(key),
      photo_url: photoUrl,
      photo_url_expires_in: photoUrl ? SHIFT_PHOTO_URL_TTL_SECONDS : null,
      ...(includeAiRaw ? { ai_raw: aiRaw ?? null } : {}),
      ...('can_upload_late' in rest
        ? {
            can_upload_late: canUploadLateRole && rest.can_upload_late === true,
          }
        : {}),
    };
  }

  /**
   * (kiZgTybn) Smena karta rasmi: tur / hajm / magic-bytes tekshiruvi va
   * EXIF/XMP tozalash (`account-photo` va BE-B `late-photo` — bir xil).
   */
  private cleanShiftPhoto(
    photo: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ): { mime: string; clean: Buffer } {
    const mime = String(photo?.mimetype ?? '').toLowerCase();
    const buffer = photo?.buffer;
    if (!buffer || !buffer.length) {
      throw new BadRequestException('photo fayli majburiy');
    }
    if (!SHIFT_PHOTO_MIME_TYPES.has(mime)) {
      throw new BadRequestException(
        'Faqat jpeg, png yoki webp rasm qabul qilinadi',
      );
    }
    if (buffer.length > SHIFT_PHOTO_MAX_BYTES) {
      throw new BadRequestException('Rasm hajmi 5 MB dan oshmasligi kerak');
    }
    if (!matchesDeclaredType(buffer, mime)) {
      throw new BadRequestException(
        "Fayl mazmuni e'lon qilingan turga mos emas",
      );
    }
    const clean = stripImageMetadata(buffer, mime);
    if (!clean) {
      throw new BadRequestException("Rasm buzilgan yoki o'qib bo'lmaydi");
    }
    return { mime, clean };
  }

  /** (kiZgTybn) Tozalangan rasm → file-service (`shift-check`, private) → kalit. */
  private async storeShiftPhoto(
    req: { user: JwtUser },
    clean: Buffer,
    mime: string,
  ): Promise<string> {
    const ext =
      mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const uploaded = await this.sendFile<{ data?: { key?: unknown } }>(
      { cmd: 'file.upload' },
      {
        file_name: `balance.${ext}`,
        mime_type: mime,
        file_base64: clean.toString('base64'),
        folder: 'shift-check',
        owner: fileOwnerOf(req.user),
      },
      30000,
    );
    const key =
      typeof uploaded?.data?.key === 'string' ? uploaded.data.key.trim() : '';
    if (!key) {
      throw new BadRequestException(
        'Rasm saqlanmadi (file-service kalit qaytarmadi)',
      );
    }
    return key;
  }

  /**
   * (kiZgTybn) finance qatorni qabul qilgach: almashtirilgan eski rasm
   * o'chiriladi, AI yoqilgan bo'lsa fon vazifasi (javob kutilmaydi — natija
   * realtime orqali keladi).
   */
  private afterShiftPhotoAttached(
    data: {
      shift_id?: string;
      ai_enabled?: boolean;
      ai_request_id?: string | null;
      previous_photo_file_key?: string | null;
    },
    cardId: string,
    clean: Buffer,
    mime: string,
    user: JwtUser,
  ): void {
    const previousKey = data.previous_photo_file_key;
    if (previousKey) {
      void this.sendFile({ cmd: 'file.delete' }, { key: previousKey }).catch(
        () => undefined,
      );
    }
    if (data.ai_enabled && data.ai_request_id && data.shift_id) {
      void this.runBalanceAiCheck({
        shift_id: String(data.shift_id),
        card_id: cardId,
        ai_request_id: String(data.ai_request_id),
        image: clean,
        media_type: (mime === 'image/jpg'
          ? 'image/jpeg'
          : mime) as AiBalanceScreenshotMediaType,
        user,
      });
    }
  }

  @Post('shift/account-photo')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: ShiftAccountPhotoSwaggerDto })
  @ApiOperation({
    summary: "(kiZgTybn) Smena yopish: karta qoldig'i skrinshotini yuklash",
    description:
      "`photo` — jpeg / png / webp, ≤ 5 MB, haqiqiy turi magic-bytes bilan tekshiriladi, EXIF/XMP tozalanadi, shaxsiy (private) saqlanadi. Faqat OCHIQ smena; menejer — o'z filiali kassasi kartasi, registrator — asosiy kassa. Javob: `data.check` (qoralama qatori, `ai_status`), `data.photo_url` — brauzer to'g'ridan-to'g'ri ochadigan qisqa muddatli havola, 300 s: `https://<api>/files/signed/<token>` (gateway orqali; MinIO ichki manzili emas, JWT shart emas). AI yoqilgan kartada (`shift.ai_check.enabled` + karta `ai_check_enabled`) `ai_status = pending`; natija realtime `finance.shift.account_checked` bilan keladi.",
  })
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: SHIFT_PHOTO_MAX_BYTES, files: 1 },
    }),
  )
  async uploadShiftAccountPhoto(
    @Req() req: { user: JwtUser } & OriginRequest,
    @Body() dto: ShiftAccountPhotoRequestDto,
    @UploadedFile()
    photo: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    const { mime, clean } = this.cleanShiftPhoto(photo);
    const scope = await this.resolveShiftCheckScope(req.user);
    const key = await this.storeShiftPhoto(req, clean, mime);

    let attached: {
      data?: {
        check?: Record<string, unknown>;
        shift_id?: string;
        ai_enabled?: boolean;
        ai_request_id?: string | null;
        previous_photo_file_key?: string | null;
      };
    };
    try {
      attached = await this.send(
        { cmd: 'finance.shift.account_check.attach_photo' },
        {
          shift_id: dto.shift_id,
          card_id: dto.card_id,
          entered_balance: dto.entered_balance,
          comment: dto.comment,
          photo_file_key: key,
          requester_id: String(req.user.sub),
          ...scope,
        },
      );
    } catch (error) {
      // Rad etildi (smena yopiq, begona karta …) — yetim fayl qolmasin.
      void this.sendFile({ cmd: 'file.delete' }, { key }).catch(
        () => undefined,
      );
      throw error;
    }
    const data = attached?.data ?? {};
    this.afterShiftPhotoAttached(
      data,
      String(dto.card_id),
      clean,
      mime,
      req.user,
    );
    return {
      statusCode: 201,
      message: 'Shift account photo uploaded',
      data: {
        shift_id: data.shift_id ?? null,
        ai_enabled: Boolean(data.ai_enabled),
        check: data.check
          ? this.withPhotoUrl(
              req,
              data.check,
              false,
              this.isPrivileged(req.user),
            )
          : null,
        photo_url: this.shiftFileUrl(req, key),
        photo_url_expires_in: SHIFT_PHOTO_URL_TTL_SECONDS,
      },
    };
  }

  @Post('shift/:shift_id/accounts/:card_id/late-photo')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiParam({ name: 'shift_id', description: 'Smena ID si (avto-yopilgan)' })
  @ApiParam({
    name: 'card_id',
    description: 'Kassa kartasi ID si (smena hisobotidagi qator)',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: ShiftLatePhotoSwaggerDto })
  @ApiOperation({
    summary:
      "(BE-B) Avto-yopilgan ASOSIY kassa smenasiga karta qoldig'i rasmini keyin yuklash (24 soat ichida)",
    description:
      "Faqat superadmin / admin (boshqa rol — 403). Smena jadval bo'yicha AVTOMATIK yopilsa kassir skrinshot yuklay olmagan — `closed_at` dan keyin 24 soat ichida yuklanadi (ega 2026-11-10). Multipart: `photo` — jpeg / png / webp, ≤ 5 MB, magic-bytes, EXIF tozalanadi, shaxsiy (`POST /finance/shift/account-photo` bilan bir xil); `entered_balance` — MAJBURIY, ≥ 0; `comment` — ixtiyoriy, ≤ 1000, kiritilgan qoldiq snapshot'dan farq qilsa majburiy (400 ««<karta>»: farq bor yoki AI natijasi mos emas — izoh majburiy»). Xatolar (`code`): smena yo'q — 404 «Smena topilmadi»; ASOSIY kassa smenasi emas — 400 `SHIFT_LATE_PHOTO_MAIN_ONLY`; smena ochiq yoki qo'lda yopilgan — 409 `SHIFT_LATE_PHOTO_NOT_AUTO_CLOSED`; 24 soat o'tgan — 409 `SHIFT_LATE_PHOTO_EXPIRED` (`deadline` — ISO); smenada bu karta qatori yo'q — 404 `SHIFT_LATE_PHOTO_CARD_NOT_IN_SHIFT`. Rad etilsa yuklangan fayl o'chiriladi. Oyna ichida qayta yuklash mumkin — oxirgisi yutadi (oldingi KEYIN yuklangan rasm o'chiriladi, uning kechikkan AI natijasi e'tiborsiz; kassirning smena yopilishidan OLDINGI qoralama rasmi o'chirilmaydi — dalil sifatida saqlanadi, eski kaliti va AI qiymatlari activity-log'da). Natija: farq = `entered_balance` − avto-yopish paytidagi SNAPSHOT `expected_balance` (joriy balansdan qayta hisoblanmaydi), qator tasdiqlanadi (`confirmed_at`, `confirmed_by` = yuklovchi), AI yoqilgan kartada (`shift.ai_check.enabled` + karta `ai_check_enabled`) `ai_status = pending`, aks holda `disabled`; realtime `finance.shift.account_checked` (`late: true`) — yuklashda va AI natijasida. Pul harakati YO'Q. Javob `data` — yangilangan karta qatori `GET /finance/shift/:id/report` → `accounts[]` shaklida (`photo_url`, `has_photo`, `photo_status`, `late_upload_deadline`, `late_uploaded`, `can_upload_late`, `ai_status`, `difference`, …). Activity-log: `finance.shift_late_photo_uploaded`.",
  })
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: SHIFT_PHOTO_MAX_BYTES, files: 1 },
    }),
  )
  async uploadShiftLatePhoto(
    @Req() req: { user: JwtUser } & OriginRequest,
    @Param('shift_id') shiftId: string,
    @Param('card_id') cardId: string,
    @Body() dto: ShiftLatePhotoRequestDto,
    @UploadedFile()
    photo: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    if (!/^\d+$/.test(String(shiftId ?? ''))) {
      throw new BadRequestException("Smena ID si noto'g'ri");
    }
    if (!/^\d+$/.test(String(cardId ?? ''))) {
      throw new BadRequestException("Karta ID si noto'g'ri");
    }
    const { mime, clean } = this.cleanShiftPhoto(photo);
    const key = await this.storeShiftPhoto(req, clean, mime);

    let attached: {
      data?: {
        check?: Record<string, unknown>;
        shift_id?: string;
        ai_enabled?: boolean;
        ai_request_id?: string | null;
        previous_photo_file_key?: string | null;
      };
    };
    try {
      attached = await this.send(
        { cmd: 'finance.shift.account_check.late_photo' },
        {
          shift_id: String(shiftId),
          card_id: String(cardId),
          entered_balance: dto.entered_balance,
          comment: dto.comment,
          photo_file_key: key,
          requester_id: String(req.user.sub),
          requester_roles: this.getUserRoles(req.user),
        },
      );
    } catch (error) {
      // Rad etildi (muddat o'tgan, avto-yopilmagan, begona karta …) — yetim fayl qolmasin.
      void this.sendFile({ cmd: 'file.delete' }, { key }).catch(
        () => undefined,
      );
      throw error;
    }
    const data = attached?.data ?? {};
    this.afterShiftPhotoAttached(data, String(cardId), clean, mime, req.user);
    return {
      statusCode: 201,
      message: 'Shift account late photo uploaded',
      data: data.check
        ? this.withPhotoUrl(
            req,
            data.check,
            this.hasRole(req.user, RoleEnum.SUPERADMIN),
            this.isPrivileged(req.user),
          )
        : null,
    };
  }

  /**
   * (kiZgTybn) AI tekshiruvi — fon vazifasi, HECH QACHON throw qilmaydi.
   * Natija (yoki xato → `error`) finance'ga yoziladi; finance realtime
   * `finance.shift.account_checked` ni chiqaradi. Logga faqat ID'lar
   * (rasm / karta raqami YO'Q).
   */
  async runBalanceAiCheck(input: {
    shift_id: string;
    card_id: string;
    ai_request_id: string;
    image: Buffer;
    media_type: AiBalanceScreenshotMediaType;
    user: JwtUser;
  }): Promise<void> {
    let result: AiBalanceScreenshotResponse = { ok: false, reason: 'disabled' };
    if (this.aiClient) {
      try {
        result = await firstValueFrom(
          this.aiClient
            .send<AiBalanceScreenshotResponse>(
              { cmd: 'ai.finance.balance_screenshot' },
              {
                image_base64: input.image.toString('base64'),
                media_type: input.media_type,
                shift_id: input.shift_id,
                card_id: input.card_id,
                requester: {
                  id: String(input.user?.sub ?? ''),
                  roles: this.getUserRoles(input.user),
                },
                deadline_at: Date.now() + SHIFT_AI_TIMEOUT_MS - 5000,
              },
            )
            .pipe(timeout(SHIFT_AI_TIMEOUT_MS)),
        );
      } catch (error) {
        this.shiftCheckLogger.warn(
          `AI balans tekshiruvi xatosi shift=${input.shift_id} card=${input.card_id}: ${
            error instanceof TimeoutError ? 'timeout' : 'rpc_error'
          }`,
        );
        result = { ok: false, reason: 'network' };
      }
    }
    try {
      await this.send(
        { cmd: 'finance.shift.account_check.ai_result' },
        {
          shift_id: input.shift_id,
          card_id: input.card_id,
          ai_request_id: input.ai_request_id,
          result,
        },
      );
    } catch {
      this.shiftCheckLogger.warn(
        `AI natijasi yozilmadi shift=${input.shift_id} card=${input.card_id}`,
      );
    }
  }

  @Get('shift/settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: "(kiZgTybn) Smena yopish sozlamalari (global + karta bo'yicha)",
    description:
      "So'ralgan kassa (`cashbox_user_id`, sukut '0' — asosiy) uchun AMALDAGI sozlama: `account_check_enabled` (BE-A: ASOSIY kassada sukut true — har faol karta qoldig'i majburiy; FILIALDA sukut false — `accounts[]` ixtiyoriy), `photo_required` / `ai_check_enabled` (global master kalitlar, sukut true), ikkala tasdiqlash kaliti alohida: `main_account_check_enabled` (`shift.account_check.enabled`), `branch_account_check_enabled` (`shift.account_check.branch_enabled`), `cashbox_type` (main|branch), `auto_close`, «Kun tartibi» `auto_open` (`{ enabled, times, scope }`) va `late_alert` (`{ enabled, grace_min, channels }`), `report` va kassa kartalari: `require_photo_on_shift_close`, `ai_check_enabled` (MAIN kartalarida sukut true, filialda false), hisoblangan `photo_required` / `ai_enabled` (smena yopish oynasi uchun). O'qish — yopuvchi rollar (menejer — o'z filiali, registrator — '0'); o'zgartirish — faqat superadmin (PATCH). 63HO6cBU: filial kassasi (`cashbox_type: branch`) uchun `account_check_enabled` DOIM false va `cards: []` (filialda karta yo'q); `branch_account_check_enabled` eskirgan — doim false.",
  })
  async getShiftSettings(
    @Req() req: { user: JwtUser },
    @Query() query: ShiftSettingsQueryDto,
  ) {
    const scope = await this.resolveShiftCheckScope(req.user);
    const requested = query?.cashbox_user_id
      ? String(query.cashbox_user_id)
      : null;
    if (
      scope.cashbox_user_id &&
      requested &&
      requested !== scope.cashbox_user_id
    ) {
      throw new ForbiddenException(
        "Siz faqat o'z kassangiz sozlamalarini ko'ra olasiz",
      );
    }
    return this.send(
      { cmd: 'finance.shift.settings.get' },
      {
        cashbox_user_id:
          scope.cashbox_user_id ?? requested ?? MAIN_SHIFT_CASHBOX_USER_ID,
      },
    );
  }

  @Patch('shift/settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiBody({ type: UpdateShiftSettingsRequestDto })
  @ApiOperation({
    summary:
      "(kiZgTybn) Smena yopish sozlamalarini o'zgartirish — FAQAT superadmin",
    description:
      "Global kalitlar: `account_check_enabled` (ASOSIY kassa), `branch_account_check_enabled` (BE-A, filial kassalari), `photo_required`, `ai_check_enabled`, `auto_close`, «Kun tartibi» `auto_open` va `late_alert` (ochish va yopish vaqti bir xil — 400 `SHIFT_SCHEDULE_CONFLICT` + `times`; ochish yoqiq-u vaqtsiz yoki xabar yoqiq-u kanalsiz — 400), `report` va `cards[]` (karta bo'yicha `require_photo_on_shift_close`, `ai_check_enabled` — superadmin MAIN kartasini shu bilan kartama-karta o'chiradi; AI faqat rasm talab qilinganda — aks holda 400). Boolean bo'lmagan qiymat — 400. Javob: `account_check_enabled` (ASOSIY kassa), `main_account_check_enabled`, `branch_account_check_enabled`, `photo_required`, `ai_check_enabled`, `auto_close`, `report`, `cashbox_type: 'main'` va o'zgargan kartalar `cards[]` (`{ card_id, old, new }`). Activity-log: `finance.shift_settings_updated`. 63HO6cBU: `branch_account_check_enabled` ESKIRGAN — qiymat tekshiriladi (boolean bo'lmasa 400), lekin saqlanmaydi; faqat shu kalit yuborilsa ham 200.",
  })
  async updateShiftSettings(
    @Req() req: { user: JwtUser },
    @Body() dto: UpdateShiftSettingsRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.shift.settings.update' },
      {
        ...dto,
        requester_id: String(req.user.sub),
        requester_roles: this.getUserRoles(req.user),
      },
    );
  }

  // ───────────────────────── T3: kassa cheki ─────────────────────────

  @Get('receipt-settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // 63HO6cBU (PR-B) — menejerda chek (manual_expense) yo'q → sozlamalar ham.
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '(T3) Kassa cheki sozlamalari',
    description:
      "`{ manual_expense: { photo_required, ai_enabled }, hq_transfer: { photo_required, ai_enabled }, updated_at, updated_by }`. Sozlama qatori yo'q — `true` (sukut — ikkalasi yoqiq). `hq_transfer` — kuryer → HQ va filial → HQ. O'zgartirish — faqat superadmin (PATCH). O'qish — superadmin/admin (menejer 403, 63HO6cBU).",
  })
  async getReceiptSettings() {
    return this.send({ cmd: 'finance.receipt.settings.get' }, {});
  }

  @Patch('receipt-settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiBody({ type: UpdateReceiptSettingsRequestDto })
  @ApiOperation({
    summary: "(T3) Kassa cheki sozlamalarini o'zgartirish — FAQAT superadmin",
    description:
      "Faqat `photo_required:false` kelsa — AI ham o'chadi; rasm qayta yoqilsa AI o'chiq qoladi; natijada AI yoqiq + rasm o'chiq → 400 `RECEIPT_AI_REQUIRES_PHOTO`. Activity-log: `finance.receipt_settings_updated`.",
  })
  async updateReceiptSettings(
    @Req() req: { user: JwtUser },
    @Body() dto: UpdateReceiptSettingsRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.receipt.settings.update' },
      {
        ...dto,
        requester_id: String(req.user.sub),
        requester_roles: this.getUserRoles(req.user),
      },
    );
  }

  @Post('receipts')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  // 63HO6cBU (PR-B) — menejerda qo'lda chiqim yo'q → `manual_expense` cheki
  // ham yo'q (403).
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: UploadReceiptSwaggerDto })
  @ApiOperation({
    summary: '(T3) Kassa cheki rasmini yuklash (qoralama)',
    description:
      "`photo` — jpeg / png / webp, ≤ 5 MB, turi magic-bytes bilan tekshiriladi, EXIF/XMP tozalanadi, shaxsiy saqlanadi. PDF (≤ 5 MB, 2026-12-18) — 1-sahifasi PNG ga aylantirilib saqlanadi; o'qilmasa (buzilgan / parolli) — 400. `kind`: faqat superadmin/admin — har tur; menejer va boshqalar 403 (63HO6cBU: filialda «Kassadan xarajat» yo'q). Rasm o'chiq turga → 400 `RECEIPT_DISABLED` (fayl yuklanmaydi). 201 → `{ receipt_id, kind, state: 'draft', photo_url, photo_url_expires_in: 300 }`. Qoralama 24 soat ichida operatsiyaga biriktirilmasa o'chiriladi; biriktirilgan chek va rasmi saqlanib qoladi. BE-C (2026-11-10): chek faqat karta (`click`) operatsiyasiga biriktiriladi — `manual_expense` ham faqat karta chiqimi uchun (naqd chiqimda yuklamang: `receipt_id` → 400 `RECEIPT_NOT_APPLICABLE`). 2026-11-12: `courier_to_hq` / `branch_to_hq` — «O'tkazma» (`click`) VA «Marketga o'tkazma» (`click_to_market`), ikkalasi `hq_transfer` sozlamasiga bo'ysunadi.",
  })
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      // Multer chegarasi kengroq: 5 MB dan katta rasm handler'da aniq 400
      // oladi (multer limiti 413 berardi); juda katta tana baribir kesiladi.
      limits: { fileSize: 2 * CASHBOX_RECEIPT_MAX_BYTES, files: 1 },
    }),
  )
  async uploadReceipt(
    @Req() req: { user: JwtUser } & OriginRequest,
    @Body() dto: UploadReceiptRequestDto,
    @UploadedFile()
    photo: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    const scope = await this.resolveReceiptUploadScope(req.user);
    const roles = this.getUserRoles(req.user);
    // Avval rol va sozlama: rasm o'chiq bo'lsa fayl umuman yuklanmaydi.
    await this.send(
      { cmd: 'finance.receipt.upload_check' },
      { kind: dto.kind, requester_roles: roles, ...scope },
    );
    let mime = String(photo?.mimetype ?? '').toLowerCase();
    let buffer = photo?.buffer;
    if (!buffer || !buffer.length) {
      throw new BadRequestException('photo fayli majburiy');
    }
    // (ega 2026-12-18) PDF chek — 1-sahifasi PNG bo'lib saqlanadi (veb va AI
    // tekshiruvi rasm o'qiydi).
    if (isPdfUpload(mime, buffer)) {
      if (buffer.length > CASHBOX_RECEIPT_MAX_BYTES) {
        throw new BadRequestException('Fayl hajmi 5 MB dan oshmasligi kerak');
      }
      const png = await pdfFirstPageToPng(buffer);
      if (!png) throw new BadRequestException(PDF_RECEIPT_UNREADABLE_MESSAGE);
      buffer = png;
      mime = 'image/png';
    } else if (mime === PDF_MIME) {
      // PDF deb e'lon qilingan, mazmuni PDF emas (buzilgan / boshqa fayl).
      throw new BadRequestException(PDF_RECEIPT_UNREADABLE_MESSAGE);
    }
    if (!SHIFT_PHOTO_MIME_TYPES.has(mime)) {
      throw new BadRequestException(RECEIPT_FILE_TYPE_MESSAGE);
    }
    if (buffer.length > CASHBOX_RECEIPT_MAX_BYTES) {
      throw new BadRequestException('Rasm hajmi 5 MB dan oshmasligi kerak');
    }
    if (!matchesDeclaredType(buffer, mime)) {
      throw new BadRequestException(
        "Fayl mazmuni e'lon qilingan turga mos emas",
      );
    }
    const clean = stripImageMetadata(buffer, mime);
    if (!clean) {
      throw new BadRequestException("Rasm buzilgan yoki o'qib bo'lmaydi");
    }
    const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
    const ext =
      normalizedMime === 'image/png'
        ? 'png'
        : normalizedMime === 'image/webp'
          ? 'webp'
          : 'jpg';
    const uploaded = await this.sendFile<{ data?: { key?: unknown } }>(
      { cmd: 'file.upload' },
      {
        file_name: `receipt.${ext}`,
        mime_type: normalizedMime,
        file_base64: clean.toString('base64'),
        folder: CASHBOX_RECEIPT_FILE_FOLDER,
        owner: fileOwnerOf(req.user),
      },
      30000,
    );
    const key =
      typeof uploaded?.data?.key === 'string' ? uploaded.data.key.trim() : '';
    if (!key) {
      throw new BadRequestException(
        'Rasm saqlanmadi (file-service kalit qaytarmadi)',
      );
    }
    let created: {
      data?: { receipt_id?: string; kind?: string; state?: string };
    };
    try {
      created = await this.send(
        { cmd: 'finance.receipt.create_draft' },
        {
          kind: dto.kind,
          file_key: key,
          file_sha256: createHash('sha256').update(clean).digest('hex'),
          mime: normalizedMime,
          size_bytes: clean.length,
          requester_id: String(req.user.sub),
          requester_roles: roles,
          ...scope,
        },
      );
    } catch (error) {
      // Qoralama yozilmadi — yetim fayl qolmasin.
      void this.sendFile({ cmd: 'file.delete' }, { key }).catch(
        () => undefined,
      );
      throw error;
    }
    const data = created?.data ?? {};
    return {
      statusCode: 201,
      message: 'Receipt uploaded',
      data: {
        receipt_id: data.receipt_id ?? null,
        kind: data.kind ?? dto.kind,
        state: data.state ?? 'draft',
        photo_url: buildFileLinkUrl(req, key),
        photo_url_expires_in: FILE_LINK_TTL_SECONDS,
      },
    };
  }

  // `receipts/:id` dan OLDIN — aks holda `summary` id sifatida ushlanadi.
  @Get('receipts/summary')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '(T3-4) Kassa cheklari tekshiruvi xulosasi',
    description:
      "Davr (Toshkent kuni, ≤ 366 kun, sukut — joriy oy) bo'yicha: `{ period, counts: { match, mismatch, unreadable, pending, error, disabled, none }, total, mismatch_total (Σ|farq|; so'mda bo'lmagan cheklar — farqi null — kirmaydi), by_branch: [{ branch_id, counts }], by_category: [{ expense_category_id, name, counts }], top: [≤ 15, |farq| bo'yicha, farqi null cheklarsiz — { receipt_id, history_id, kind, entered_amount, difference, date }] }`. Operatsiya sanasi bo'yicha; `none` — `GET /finance/history?receipt_status=none` bilan AYNI shart (BE-C, 2026-11-10: qo'lda chiqimdan faqat karta — `click`; naqd chiqim `none` ga kirmaydi). Ism, rasm havolasi, karta raqami yo'q. Faqat superadmin/admin (menejer, kuryer — 403).",
  })
  async receiptChecksSummary(
    @Req() req: { user: JwtUser },
    @Query() query: ReceiptSummaryQueryDto,
  ) {
    return this.send(
      { cmd: 'finance.receipt_checks.summary' },
      {
        from: query.from,
        to: query.to,
        kind: query.kind,
        ai_status: query.ai_status,
        requester_roles: this.getUserRoles(req.user),
      },
    );
  }

  @Post('receipts/:id/reanalyze')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @HttpCode(202)
  @ApiBearerAuth()
  @ApiParam({ name: 'id', description: 'Chek ID si' })
  @ApiOperation({
    summary: '(T3) Kassa chekini AI bilan qayta tahlil qilish',
    description:
      "202 → `{ receipt_id, ai_status: 'pending' }`; natija realtime `finance.receipt.checked` bilan. Ruxsat: `mismatch`, `unreadable`, `error`, 3 daqiqadan oshgan `pending`. Rad: `match` → 409 `RECEIPT_ALREADY_MATCHED`; `disabled` yoki joriy sozlamada AI o'chiq → 400 `RECEIPT_AI_DISABLED`; tahlil davom etmoqda → 409 `RECEIPT_AI_PENDING`; urinishlar ≥ 5 → 429 `RECEIPT_AI_ATTEMPTS_EXHAUSTED`. Audit `finance.receipt_reanalyze_requested`.",
  })
  async reanalyzeReceipt(
    @Param('id') id: string,
    @Req() req: { user: JwtUser },
  ) {
    if (!/^\d{1,18}$/.test(String(id ?? ''))) {
      throw new BadRequestException("Chek id si noto'g'ri");
    }
    const response = await this.send<{
      data?: {
        receipt_id?: string;
        ai_request_id?: string;
        file_key?: string;
        mime?: string;
      };
    }>(
      { cmd: 'finance.receipt.reanalyze' },
      {
        receipt_id: id,
        requester_id: String(req.user.sub),
        requester_roles: this.getUserRoles(req.user),
      },
    );
    const data = response?.data ?? {};
    if (data.ai_request_id && data.file_key) {
      void this.runReceiptAiCheck({
        receipt_id: String(data.receipt_id ?? id),
        ai_request_id: data.ai_request_id,
        file_key: data.file_key,
        mime: data.mime ?? 'image/jpeg',
        user: req.user,
      });
    }
    return {
      statusCode: 202,
      message: 'Receipt reanalyze requested',
      data: { receipt_id: String(data.receipt_id ?? id), ai_status: 'pending' },
    };
  }

  @Get('receipts/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiParam({ name: 'id', description: 'Chek ID si' })
  @ApiOperation({
    summary: '(T3) Kassa cheki tafsiloti (rasm havolasi + AI natijasi)',
    description:
      "Superadmin/admin — har chek; menejer — faqat o'z filiali (`branch_id`), boshqasi 403. `{ id, kind, history_id, counter_history_id, entered_amount, payment_method, photo_url, photo_url_expires_in: 300, uploaded_by: { id, name }, uploaded_at, ai_status, ai_stale (pending > 3 daqiqa), can_reanalyze (faqat SA/admin), ai: { amount, difference (chek valyutasi UZS bo'lmasa null, error_reason 'currency_not_uzs'), currency, date, recipient, recipient_last4, payer, payer_last4, bank, reference, confidence, flags[], checked_at, attempts, max_attempts: 5, error_reason } | null }`. Biriktirilgan chek va rasmi saqlanadi — havola har so'rovda yangidan beriladi.",
  })
  async getReceipt(
    @Param('id') id: string,
    @Req() req: { user: JwtUser } & OriginRequest,
  ) {
    if (!/^\d{1,18}$/.test(String(id ?? ''))) {
      throw new BadRequestException("Chek id si noto'g'ri");
    }
    const response = await this.send<{ data?: Record<string, unknown> }>(
      { cmd: 'finance.receipt.get' },
      { id },
    );
    const receipt = response?.data;
    if (!receipt || typeof receipt !== 'object') {
      throw new NotFoundException('Chek topilmadi');
    }
    const roles = this.getUserRoles(req.user);
    const branchId = this.isPrivileged(req.user)
      ? null
      : await this.resolveOwnBranchId(req.user);
    const projected = projectFullReceipt(receipt, {
      roles,
      branchId: branchId ? String(branchId) : null,
      req,
    });
    if (!projected) {
      throw new ForbiddenException(
        'Bu chek sizning filialingizga tegishli emas',
      );
    }
    return { statusCode: 200, message: 'Receipt', data: projected };
  }

  /** T3 — finance'dan `receipt` blokini so'rash (SA/admin/menejer). */
  private canSeeReceiptsOf(user: JwtUser | undefined): boolean {
    return !!user && canSeeReceipts(this.getUserRoles(user));
  }

  /**
   * (2026-12-17) `history/:id` → `market_transfer`: superadmin, admin, menejer,
   * registrator. Kuryer va market o'z kassasi yozuvida olmaydi.
   */
  private canSeeMarketTransferOf(user: JwtUser | undefined): boolean {
    return (
      !!user &&
      [
        RoleEnum.SUPERADMIN,
        RoleEnum.ADMIN,
        RoleEnum.MANAGER,
        RoleEnum.REGISTRATOR,
      ].some((role) => this.hasRole(user, role))
    );
  }

  /** Menejer — o'z filiali (JWT / branch_users); superadmin/admin — doirasiz. */
  private async resolveReceiptUploadScope(
    user: JwtUser,
  ): Promise<{ branch_id?: string }> {
    if (this.isPrivileged(user)) return {};
    const branchId = await this.resolveOwnBranchId(user);
    if (!branchId) {
      throw new ForbiddenException("Managerning branch'i topilmadi");
    }
    return { branch_id: String(branchId) };
  }

  @Get('shift/:id/report')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiParam({ name: 'id', description: 'Smena ID si' })
  @ApiOperation({
    summary: "(kiZgTybn) Smena hisoboti: naqd + kartalar bo'yicha natijalar",
    description:
      "(y8Tqm9Ap / gWI4gYkw) `data.close_reason` (manual | auto | null — ochiq), `data.closed_by_system`, `data.auto_close` (`{ closed_at, label: 'Avtomatik yopildi — HH:MM, kassir yopmagan' }` yoki null — sariq banner), `data.report` (`status`: pending | processing | sent | skipped | failed, `round`, `file_format`, `has_file`, `file_url` — faqat superadmin, 300 s), `data.deliveries[]` — «Hisobot kimlarga yuborildi» (faqat superadmin; boshqalarga bo'sh). `data.cash` / `data.card` — ochilish, kirim, chiqim, kutilgan, sanalgan, farq; `data.accounts[]` — har karta: kutilgan (snapshot), kiritilgan, farq, `ai_status` (not_required | pending | match | mismatch | unreadable | disabled | error), `ai_entered_ok`, `ai_read_balance`, `ai_last4_detected`, `comment`, `comment_required`, `photo_url` (gateway havolasi `…/files/signed/<token>`, 300 s); `ai_raw` — faqat superadmin. (BE-B) Har karta qatorida: `photo_status` (not_required | uploaded | pending | missing — `pending`: rasm talab qilingan, yo'q, hali yuklash mumkin: smena ochiq yoki avto-yopilgan ASOSIY kassa smenasining 24 soatlik oynasi ichida; `missing`: oyna yopiq), `late_upload_deadline` (ISO, avto-yopilgan ASOSIY smenada `closed_at + 24 soat`, aks holda null), `late_uploaded` (rasm smena yopilgandan keyin yuklangan), `can_upload_late` (avto-yopilgan ASOSIY smena + oyna ichida VA so'rovchi superadmin / admin — `POST /finance/shift/:shift_id/accounts/:card_id/late-photo` tugmasi). `data.accounts_summary` — holatlar soni; `data.operations[]` — smena oynasidagi kassa operatsiyalari (tur × to'lov usuli: soni, summa). Menejer — faqat o'z filiali, registrator — asosiy kassa (boshqasi 404). 63HO6cBU: FILIAL smenasida `data.card: null`, `data.accounts: []`, `data.operations[]` — tur × usul (menejer ham ko'radi, ega qarori Q2), jami bitta.",
  })
  async shiftReport(
    @Req() req: { user: JwtUser } & OriginRequest,
    @Param('id') id: string,
  ) {
    if (!/^\d+$/.test(String(id ?? ''))) {
      throw new BadRequestException("Smena ID si noto'g'ri");
    }
    const scope = await this.resolveShiftCheckScope(req.user);
    const response = await this.send<{
      statusCode?: number;
      message?: string;
      data?: { accounts?: Array<Record<string, unknown>> } & Record<
        string,
        unknown
      >;
    }>({ cmd: 'finance.shift.report' }, { shift_id: String(id), ...scope });
    const data = response?.data;
    if (!data || !Array.isArray(data.accounts)) return response;
    const isSuperadmin = this.hasRole(req.user, RoleEnum.SUPERADMIN);
    // BE-B: `can_upload_late` — qoida && superadmin / admin.
    const canUploadLate = this.isPrivileged(req.user);
    const accounts = data.accounts.map((row) =>
      this.withPhotoUrl(req, row, isSuperadmin, canUploadLate),
    );
    // (gWI4gYkw) «Hisobot kimlarga yuborildi» va hisobot fayli — faqat
    // superadmin (kuryer / market ro'yxati boshqa rollarga chiqmaydi).
    const { deliveries, report, ...rest } = data as Record<string, unknown> & {
      deliveries?: unknown;
      report?: { file_key?: unknown } & Record<string, unknown>;
    };
    const { file_key: fileKey, ...reportRest } = report ?? {};
    const fileUrl = isSuperadmin ? this.shiftFileUrl(req, fileKey) : null;
    return {
      ...response,
      data: {
        ...rest,
        accounts,
        report: report
          ? {
              ...reportRest,
              has_file: Boolean(fileKey),
              file_url: fileUrl,
              file_url_expires_in: fileUrl ? SHIFT_PHOTO_URL_TTL_SECONDS : null,
            }
          : null,
        deliveries:
          isSuperadmin && Array.isArray(deliveries)
            ? (
                await this.syncShiftReportDeliveries(
                  String(id),
                  deliveries as Array<Record<string, unknown>>,
                )
              ).map((row) => {
                const copy = { ...row };
                delete copy.dispatch_id;
                return copy;
              })
            : [],
      },
    };
  }

  /**
   * (gWI4gYkw) `queued` yetkazishlar — notification-service'dagi haqiqiy holat
   * (`delivery.telegram` sent / failed / «Telegram ulanmagan») o'qiladi va
   * finance'ga saqlash uchun beriladi. Fail-open: xato / javob yo'q — finance
   * ro'yxati o'zgarmasdan qaytadi (3 s chegara).
   */
  private async syncShiftReportDeliveries(
    shiftId: string,
    deliveries: Array<Record<string, unknown>>,
  ): Promise<Array<Record<string, unknown>>> {
    const dispatchIds = [
      ...new Set(
        deliveries
          .filter((row) => row.status === 'queued' && row.dispatch_id)
          .map((row) => String(row.dispatch_id)),
      ),
    ].slice(0, 500);
    if (!dispatchIds.length || !this.notificationClient) return deliveries;
    try {
      const lookup = await firstValueFrom(
        this.notificationClient
          .send(
            { cmd: 'notification.delivery.by_dispatch' },
            { dispatch_ids: dispatchIds },
          )
          .pipe(timeout(3000)),
      );
      const found = (lookup as { data?: unknown } | null)?.data;
      if (!Array.isArray(found) || !found.length) return deliveries;
      const synced = await this.send<{
        data?: { deliveries?: Array<Record<string, unknown>> };
      }>(
        { cmd: 'finance.shift.report.deliveries.sync' },
        { shift_id: shiftId, found },
        5000,
      );
      return Array.isArray(synced?.data?.deliveries)
        ? synced.data.deliveries
        : deliveries;
    } catch (error) {
      this.shiftCheckLogger.warn(
        `smena #${shiftId} hisobot holati sinxronlanmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return deliveries;
    }
  }

  @Post('shift/:id/report/resend')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiParam({ name: 'id', description: 'Smena ID si (yopilgan)' })
  @ApiOperation({
    summary: '(gWI4gYkw) Smena hisobotini qayta yuborish — FAQAT superadmin',
    description:
      "Yangi raund: superadmin(lar)ga to'liq hisobot (+ PDF/XLSX), kuryerlarga faqat o'z topshiruvlari, marketlarga faqat o'z to'lovlari (sozlamadagi kanallar bo'yicha). Javob: `data.round`, `data.status` (sent | skipped), `data.deliveries[]` (recipient_kind, channel, status: queued | sent | failed | skipped, failed_reason — masalan «Telegram ulanmagan»). Ochiq smena — 400; hozir yuborilayotgan — 400.",
  })
  async resendShiftReport(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
  ) {
    if (!/^\d+$/.test(String(id ?? ''))) {
      throw new BadRequestException("Smena ID si noto'g'ri");
    }
    return this.send(
      { cmd: 'finance.shift.report.resend' },
      {
        shift_id: String(id),
        requester_id: String(req.user.sub),
        requester_roles: this.getUserRoles(req.user),
      },
    );
  }

  @Get('shift/current')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Kassaning joriy ochiq smenasi (MAIN; menejer — o'z filiali)",
    description:
      "(kfdfYDik) `data.shift` — ochiq smena yoki null; `data.required` — shu kassada smenasiz pul operatsiyalari bloklanadimi (FINANCE_REQUIRE_OPEN_SHIFT: MAIN — main/all, filial — all). R6: menejer — o'z filiali kassasi. (8OYPuz7J) `data.last_closed` — shu kassaning eng oxirgi yopilgan smenasi (closed_at DESC, to'liq qator) yoki null; smena qatorlarida `opened_by_name` / `closed_by_name`. (32Sw3DfC) `?cashbox_user_id=` — superadmin/admin filial kassasi sahifasida shu filial smenasi va `required` (FAQAT o'qish; mavjud bo'lmagan filial — 404). `data.can_open` — so'rovchi shu kassada smena ocha oladimi (superadmin/admin filialda — yo'q: filial smenasini menejer ochadi); smena yo'q va ocha olmasa `data.lock_message` = «Filial menejeri smenani ochishi kerak», aks holda null. Menejer `?cashbox_user_id=0` — HQ asosiy kassa smenasi HOLATI (`status_only: true`; pul maydonlarisiz, `last_closed` yo'q).",
  })
  async currentShift(
    @Req() req: { user: JwtUser },
    @Query() query?: CurrentShiftQueryDto,
  ) {
    const user = req?.user;
    const requested =
      query?.cashbox_user_id != null && String(query.cashbox_user_id) !== ''
        ? String(query.cashbox_user_id)
        : null;

    // (32Sw3DfC) Superadmin/admin — istalgan filial smenasini O'QIYDI
    // (filial kassasi sahifasi `/payments/cash-detail/:id`). Ochish/yopish
    // doirasi o'zgarmagan: ular faqat MAIN smenasini ochadi.
    if (this.isPrivileged(user)) {
      if (requested && requested !== MAIN_SHIFT_CASHBOX_USER_ID) {
        // Faqat mavjud filial: yo'q bo'lsa branch-service 404 qaytaradi.
        await this.sendBranch(
          { cmd: 'branch.find_by_id' },
          { id: requested, requester: this.toRequester(user) },
        );
        return this.withShiftAccess(
          await this.send(
            { cmd: 'finance.shift.current' },
            { cashbox_user_id: requested },
          ),
          false,
        );
      }
      return this.withShiftAccess(
        await this.send({ cmd: 'finance.shift.current' }, {}),
        true,
      );
    }

    const scope = await this.resolveShiftCashboxScope(user);
    if (scope.cashbox_user_id) {
      // Menejer. N20 — HQ asosiy kassa smenasi HOLATI (faqat status).
      if (requested === MAIN_SHIFT_CASHBOX_USER_ID) {
        return this.mainShiftStatusOnly(
          await this.send({ cmd: 'finance.shift.current' }, {}),
        );
      }
      if (requested && requested !== scope.cashbox_user_id) {
        throw new ForbiddenException(
          "Siz faqat o'z filialingiz kassasi smenasini ko'ra olasiz",
        );
      }
      return this.withShiftAccess(
        await this.send({ cmd: 'finance.shift.current' }, scope),
        true,
      );
    }

    // Registrator — avvalgidek faqat MAIN.
    if (requested && requested !== MAIN_SHIFT_CASHBOX_USER_ID) {
      throw new ForbiddenException(
        "Siz faqat asosiy kassa smenasini ko'ra olasiz",
      );
    }
    return this.withShiftAccess(
      await this.send({ cmd: 'finance.shift.current' }, {}),
      true,
    );
  }

  /**
   * (32Sw3DfC) `can_open` — so'rovchi shu kassada smenani ocha oladimi;
   * ocha olmasa va ochiq smena yo'q bo'lsa — qulf matni (ega: menejer yo'q
   * paytda ham superadmin filial smenasini OCHMAYDI).
   */
  private withShiftAccess<T>(response: T, canOpen: boolean): T {
    const data = (response as { data?: unknown } | null)?.data;
    if (!data || typeof data !== 'object') {
      return response;
    }
    const record = data as Record<string, unknown>;
    record.can_open = canOpen;
    record.lock_message =
      !canOpen && !record.shift ? BRANCH_SHIFT_MANAGER_ONLY_MESSAGE : null;
    return response;
  }

  /**
   * (32Sw3DfC, N20) Menejerga HQ asosiy kassa smenasining faqat HOLATI:
   * ochiqmi, qachon va kim ochgan. Pul maydonlari (ochilish qoldig'i, yopilgan
   * smena natijasi) chiqmaydi — bu HQ kassasi ma'lumoti.
   */
  private mainShiftStatusOnly<T>(response: T): T {
    const holder = response as { data?: unknown } | null;
    const data =
      holder?.data && typeof holder.data === 'object'
        ? (holder.data as Record<string, unknown>)
        : null;
    if (!holder || !data) {
      return response;
    }
    const shift =
      data.shift && typeof data.shift === 'object'
        ? (data.shift as Record<string, unknown>)
        : null;
    holder.data = {
      shift: shift
        ? {
            id: shift.id ?? null,
            status: shift.status ?? null,
            cashbox_user_id: MAIN_SHIFT_CASHBOX_USER_ID,
            opened_at: shift.opened_at ?? null,
            opened_by_name: shift.opened_by_name ?? null,
          }
        : null,
      required: data.required === true,
      cashbox_user_id: MAIN_SHIFT_CASHBOX_USER_ID,
      status_only: true,
      can_open: false,
      lock_message: null,
    };
    return response;
  }

  // ───────── 3PE0B03q — asosiy kassa NOMLI kartalari (BeePost cashbox_card) ─────────

  private assertCardId(value: string, field = 'id'): string {
    const id = String(value ?? '').trim();
    if (!/^\d+$/.test(id)) {
      throw new BadRequestException(`${field} raqamli ID bo'lishi kerak`);
    }
    return id;
  }

  /**
   * Zv3MLn0a — kartalar amalining kassa doirasi (`branch_id`):
   *   • MENEJER — DOIM o'z filiali (JWT / branch_users); boshqa `branch_id`
   *     so'ralsa 403; filiali topilmasa 403;
   *   • superadmin/admin — `branch_id` ixtiyoriy (yo'q — asosiy kassa; id
   *     bo'yicha amallarda kassa kartaning o'zidan olinadi).
   * Natija finance'ga `branch_id` bo'lib boradi (menejerda — majburiy doira).
   */
  private async resolveCardScope(
    user: JwtUser | undefined,
    requested?: string,
  ): Promise<{ branch_id?: string }> {
    const raw = String(requested ?? '').trim();
    if (raw && !/^\d+$/.test(raw)) {
      throw new BadRequestException("branch_id raqamli ID bo'lishi kerak");
    }
    if (!this.isManager(user)) {
      return raw ? { branch_id: raw } : {};
    }
    const own = user ? await this.resolveOwnBranchId(user) : '';
    if (!own) {
      throw new ForbiddenException("Managerning branch'i topilmadi");
    }
    if (raw && raw !== own) {
      throw new ForbiddenException(CARD_OTHER_BRANCH_MESSAGE);
    }
    return { branch_id: own };
  }

  /**
   * Zv3MLn0a — smena sozlamalari (`require_photo_on_shift_close`,
   * `ai_check_enabled`) faqat SUPERADMIN: ADMIN yuborsa 403. Ruxsat
   * finance'ga `allow_shift_settings` bo'lib boradi (servis ham tekshiradi).
   */
  private cardShiftSettingsFlag(
    user: JwtUser | undefined,
    dto: { require_photo_on_shift_close?: unknown; ai_check_enabled?: unknown },
  ): { allow_shift_settings?: true } {
    const touches =
      dto.require_photo_on_shift_close !== undefined ||
      dto.ai_check_enabled !== undefined;
    const isSuperadmin = this.hasRole(user, RoleEnum.SUPERADMIN);
    if (touches && !isSuperadmin) {
      throw new ForbiddenException(CARD_SHIFT_SETTINGS_SUPERADMIN_MESSAGE);
    }
    return touches ? { allow_shift_settings: true } : {};
  }

  @Get('cashbox/cards')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Kassa kartalari va hisob raqamlari (balanslar, moslik nazorati) — asosiy yoki filial kassasi',
    description:
      "3PE0B03q / Zv3MLn0a — `data.cards` (Asosiy karta birinchi, balansi = balance_card − Σ nomli kartalar; har kartada `kind`, `bank_name`, `card_network`, `last4`, `holder_name`, `note`, `require_photo_on_shift_close`, `ai_check_enabled`), `balance_card`, `total_card` (== balance_card), `in_sync`, `cashbox_id`, `cashbox_type` (main|branch), `branch_id`. `branch_id` — filial kassasi (superadmin/admin); MENEJER doim o'z filiali kassasini oladi, boshqa `branch_id` → 403. 63HO6cBU: `branch_id` bilan (filial kassasi) — `cards: []`, `cards_disabled: true` (filial kassasi naqd/kartaga ajralmaydi).",
  })
  @ApiQuery({ name: 'include_inactive', required: false, type: Boolean })
  @ApiQuery({
    name: 'branch_id',
    required: false,
    description: "Filial ID (yo'q — asosiy kassa; menejer — o'z filiali)",
  })
  async listCashboxCards(
    @Req() req: { user: JwtUser },
    @Query('include_inactive') includeInactive?: string,
    @Query('branch_id') branchId?: string,
  ) {
    const scope = await this.resolveCardScope(req?.user, branchId);
    return this.send(
      { cmd: 'finance.cashbox.cards.list' },
      {
        include_inactive: includeInactive === 'true' || includeInactive === '1',
        ...scope,
      },
    );
  }

  @Post('cashbox/cards')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Yangi karta yoki hisob raqam (balans 0)',
    description:
      "Zv3MLn0a — `branch_id` bilan filial kassasiga. `last4` — faqat 4 raqam (uzunroq → 400). Smena sozlamalari (`require_photo_on_shift_close`, `ai_check_enabled`) — FAQAT superadmin (admin → 403); berilmasa (BE-A) ASOSIY kassa kartasi true/true, filial kartasi false/false bilan yaratiladi. `make_default: true` — darhol Asosiy karta. 63HO6cBU: filial kassasiga (`branch_id`) karta yaratish — 400 «Filial kassasi naqd va kartaga ajratilmaydi — filialda karta amallari yo'q».",
  })
  @ApiBody({ type: CreateCashboxCardRequestDto })
  createCashboxCard(
    @Req() req: { user: JwtUser },
    @Body() dto: CreateCashboxCardRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.cashbox.cards.create' },
      {
        ...dto,
        ...this.cardShiftSettingsFlag(req?.user, dto),
        created_by: String(req.user.sub),
      },
    );
  }

  @Get('cashbox/cards/movements')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Kartalararo o'tkazma / konvertatsiya jurnali",
    description:
      "Zv3MLn0a — kassa doirasida: `branch_id` (yo'q — asosiy kassa; menejer — o'z filiali). `card_id` — o'sha karta (boshqa filial kartasi → 403).",
  })
  @ApiQuery({ name: 'card_id', required: false })
  @ApiQuery({ name: 'branch_id', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async listCashboxCardMovements(
    @Req() req: { user: JwtUser },
    @Query('card_id') cardId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('branch_id') branchId?: string,
  ) {
    const parsedCardId = cardId
      ? this.assertCardId(cardId, 'card_id')
      : undefined;
    const scope = await this.resolveCardScope(req?.user, branchId);
    return this.send(
      { cmd: 'finance.cashbox.cards.movements' },
      {
        ...(parsedCardId ? { card_id: parsedCardId } : {}),
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        ...scope,
      },
    );
  }

  @Get('cashbox/cards/:id/ledger')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Karta ko'chirmasi (kirim/chiqim + ichki harakatlar, har qatordan keyingi balans)",
    description:
      "Zv3MLn0a — asosiy yoki filial kassasi kartasi; menejer faqat o'z filiali kartasi (boshqasi → 403).",
  })
  @ApiParam({ name: 'id', description: 'Karta ID' })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getCashboxCardLedger(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Query('from_date') fromDate?: string,
    @Query('to_date') toDate?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const cardId = this.assertCardId(id);
    const scope = await this.resolveCardScope(req?.user);
    const result = await this.send<{ data?: Record<string, unknown> }>(
      { cmd: 'finance.cashbox.cards.ledger' },
      {
        id: cardId,
        from_date: fromDate,
        to_date: toDate,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        ...scope,
      },
    );
    // 2026-12-19 (maket v3) — qatorga kim kiritgan / kimga / qaysi filial
    // nomlari. Faqat qaytayotgan sahifa; fail-open (nomsiz, lekin 200).
    const data = result?.data;
    if (!data || !Array.isArray(data.items) || !data.items.length) {
      return result;
    }
    const items = data.items as Array<Record<string, unknown>>;
    const names = await fetchCardLedgerNames(
      { identity: this.identityClient, branch: this.branchClient },
      this.toRequester(req?.user),
      items,
    );
    return {
      ...result,
      data: { ...data, items: attachCardLedgerNames(items, names) },
    };
  }

  @Get('cashbox/cards/:id/ledger/export')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Karta ko'chirmasi — Excel (.xlsx)",
    description:
      "Zv3MLn0a — `GET /cashbox/cards/:id/ledger` bilan bir xil qatorlar (oraliqdagi HAMMASI, sahifasiz; 2000 dan ortiq bo'lsa 400 — `from_date` bilan qisqartiring). Menejer — faqat o'z filiali kartasi.",
  })
  @ApiParam({ name: 'id', description: 'Karta ID' })
  @ApiQuery({ name: 'from_date', required: false })
  @ApiQuery({ name: 'to_date', required: false })
  async exportCashboxCardLedger(
    @Req() req: { user: JwtUser },
    @Res() res: Response,
    @Param('id') id: string,
    @Query('from_date') fromDate?: string,
    @Query('to_date') toDate?: string,
  ): Promise<void> {
    const cardId = this.assertCardId(id);
    const scope = await this.resolveCardScope(req?.user);
    const result = await this.send<{ data?: Record<string, unknown> }>(
      { cmd: 'finance.cashbox.cards.ledger' },
      {
        id: cardId,
        from_date: fromDate,
        to_date: toDate,
        all: true,
        ...scope,
      },
    );
    const data = result?.data ?? {};
    const items = Array.isArray(data.items)
      ? (data.items as Array<Record<string, unknown>>)
      : [];
    const branchId =
      data.cashbox_type === 'branch' ? toText(data.branch_id) || null : null;
    // Nomlar — bulk va fail-open (xato bo'lsa `#id` bilan fayl baribir chiqadi).
    // 2026-12-19: «Manba» ustuniga kontragent (market/kuryer/filial) ham.
    const [ledgerNames, cardNames] = await Promise.all([
      fetchCardLedgerNames(
        { identity: this.identityClient, branch: this.branchClient },
        this.toRequester(req?.user),
        // Sarlavhadagi filial nomi uchun ham filial ro'yxati kerak.
        branchId
          ? [...items, { source_party: 'branch', source_user_id: branchId }]
          : items,
      ),
      items.some((row) => toText(row.counterparty_card_id))
        ? fetchCardNames(this.financeClient, branchId)
        : new Map<string, string>(),
    ]);
    const buffer = await buildCardLedgerReport({
      data: { ...data, items: attachCardLedgerNames(items, ledgerNames) },
      from_date: fromDate,
      to_date: toDate,
      cardNames,
      userNames: ledgerNames.userNames,
      branchNames: ledgerNames.branchNames,
    });
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="karta-${cardId}-kochirma.xlsx"`,
    });
    res.send(buffer);
  }

  @Patch('cashbox/cards/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Karta nomi va tafsilotlarini o`zgartirish',
    description:
      "Zv3MLn0a — `name`, `kind`, `bank_name`, `card_network`, `last4` (faqat 4 raqam), `holder_name`, `note`, `sort_order` (hammasi ixtiyoriy). Asosiy kartada ham ishlaydi — faqat Asosiy kartaning NOMI o'zgarmaydi (400). Smena sozlamalari — faqat superadmin (admin → 403).",
  })
  @ApiParam({ name: 'id', description: 'Karta ID' })
  @ApiBody({ type: UpdateCashboxCardRequestDto })
  renameCashboxCard(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: UpdateCashboxCardRequestDto,
  ) {
    const cardId = this.assertCardId(id);
    const shiftFlag = this.cardShiftSettingsFlag(req?.user, dto);
    const keys = Object.keys(dto).filter(
      (key) => (dto as Record<string, unknown>)[key] !== undefined,
    );
    if (!keys.length) {
      throw new BadRequestException("O'zgartirish uchun maydon yuborilmadi");
    }
    // Faqat nom — eski `rename` buyrug'i (kontrakt o'zgarmagan).
    if (keys.length === 1 && keys[0] === 'name') {
      return this.send(
        { cmd: 'finance.cashbox.cards.rename' },
        { id: cardId, name: dto.name, updated_by: String(req.user.sub) },
      );
    }
    return this.send(
      { cmd: 'finance.cashbox.cards.update' },
      {
        ...dto,
        ...shiftFlag,
        id: cardId,
        updated_by: String(req.user.sub),
      },
    );
  }

  @Post('cashbox/cards/:id/make-default')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Kartani kassaning Asosiy kartasi qilish',
    description:
      "Zv3MLn0a — kassa qulfi ostida, pul harakatlanmaydi: eski Asosiy karta nomli bo'lib joriy qoldig'ini saqlaydi, tanlangan karta Asosiy bo'ladi (karta tanlanmagan to'lovlar endi shu kartaga). Σ kartalar == balance_card o'zgarmaydi. Arxivlangan karta yoki Asosiy karta balansi manfiy (moslik buzilgan) → 400. 63HO6cBU: filial kassasi kartasi — 400 (filialda karta amallari yo'q).",
  })
  @ApiParam({ name: 'id', description: 'Karta ID' })
  makeCashboxCardDefault(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
  ) {
    return this.send(
      { cmd: 'finance.cashbox.cards.make_default' },
      { id: this.assertCardId(id), updated_by: String(req.user.sub) },
    );
  }

  @Patch('cashbox/cards/:id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Kartani faollashtirish / arxivlash (balans 0 bo`lishi shart)',
  })
  @ApiParam({ name: 'id', description: 'Karta ID' })
  @ApiBody({ type: SetCashboxCardStatusRequestDto })
  setCashboxCardStatus(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: SetCashboxCardStatusRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.cashbox.cards.set_active' },
      {
        id: this.assertCardId(id),
        is_active: dto.is_active,
        updated_by: String(req.user.sub),
      },
    );
  }

  @Post('cashbox/cards/transfer')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Kartadan kartaga o'tkazma (balance_card o'zgarmaydi)",
    description:
      "Idempotency-Key sarlavhasi bilan takroriy so'rov ikkinchi o'tkazma yozmaydi. 63HO6cBU: filial kassasi kartalari — 400 (filialda karta amallari yo'q).",
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiBody({ type: TransferCashboxCardRequestDto })
  transferCashboxCards(
    @Req() req: { user: JwtUser },
    @Body() dto: TransferCashboxCardRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = this.readIdempotencyKey(idempotencyKey);
    return this.send(
      { cmd: 'finance.cashbox.cards.transfer' },
      {
        ...dto,
        created_by: String(req.user.sub),
        ...(key ? { dedup_epoch: key } : {}),
      },
    );
  }

  @Post('cashbox/cards/convert')
  // Bot kassir yordamchisi: Telegram tokeni — faqat `bot_cashier` claim bilan.
  @BotCashierWhenTelegram()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Karta↔naqd konvertatsiya (kassaning umumiy balansi o`zgarmaydi)',
    description:
      "Idempotency-Key sarlavhasi bilan takroriy so'rov ikkinchi konvertatsiya yozmaydi. 63HO6cBU: filial kassasi kartasi — 400 (filialda karta amallari yo'q).",
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiBody({ type: ConvertCashboxCardRequestDto })
  convertCashboxCard(
    @Req() req: { user: JwtUser },
    @Body() dto: ConvertCashboxCardRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = this.readIdempotencyKey(idempotencyKey);
    return this.send(
      { cmd: 'finance.cashbox.cards.convert' },
      {
        ...dto,
        created_by: String(req.user.sub),
        ...(key ? { dedup_epoch: key } : {}),
      },
    );
  }

  // cards1111 — DELETE + tana emas: gateway'da DELETE so'rov tanasi pretsedenti
  // yo'q (proksi / mijozlar tanani tashlab yuborishi mumkin).
  @Post('cashbox/cards/:id/delete')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Kartani o'chirish (qoldiq bo'lsa avval boshqa kartaga yoki naqdga o'tkaziladi)",
    description:
      "cards1111 — SOFT o'chirish: karta ro'yxatlardan (`include_inactive=true` da ham) yo'qoladi, nomi qayta ishlatilishi mumkin; tarix, harakatlar va smena hisobotlari nomni saqlaydi. Asosiy karta → 400 «Asosiy kartani o'chirib bo'lmaydi — avval boshqa kartani asosiy qiling». Qoldiq 0 — shunchaki o'chiriladi (`move_to` e'tiborsiz, smena shart emas). Qoldiq > 0: `move_to` majburiy (yo'q → 400 «Kartada N so'm bor — o'chirishdan oldin qoldiqni boshqa kartaga yoki naqd kassaga o'tkazing»); `card` — `to_card_id` ga (shu kassa, faol, o'zi emas; Asosiy karta ham bo'ladi) CARD_TO_CARD harakat; `cash` — CARD_TO_CASH (balance_card −, balance_cash +; umumiy balans o'zgarmaydi). Pul ko'chishi smena darvozasi ostida (transfer / convert kabi). Ochiq smenadagi shu kartaning tasdiqlanmagan qoldiq qoralamalari ham o'chiriladi. Javob 200: `data.card` (`is_deleted: true`), `data.movement` (yoki null), `data.moved_amount`, `data.idempotent`. `Idempotency-Key` bilan takror — 200, `idempotent: true` (faqat pul ko'chgan o'chirishda; qoldiqsiz o'chirish takrori — 404 «Karta topilmadi»); kalit boshqa amalda ishlatilgan — 409.",
  })
  @ApiParam({ name: 'id', description: 'Karta ID' })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiBody({ type: DeleteCashboxCardRequestDto, required: false })
  deleteCashboxCard(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: DeleteCashboxCardRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const cardId = this.assertCardId(id);
    const key = this.readIdempotencyKey(idempotencyKey);
    return this.send(
      { cmd: 'finance.cashbox.cards.delete' },
      {
        ...dto,
        id: cardId,
        deleted_by: String(req.user.sub),
        ...(key ? { dedup_epoch: key } : {}),
      },
    );
  }

  // ───────── Elchi Pochta №1 — kassa xarajatlari kategoriyalari ─────────

  @Get('cashbox/expense-categories')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // 63HO6cBU (PR-B) — menejerda «Kassadan xarajat» yo'q → kategoriyalar ham.
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Kassa xarajatlari kategoriyalari (chiqim oynasidagi tanlov)',
    description:
      "`data.items` — `{ id, name, description, sort_order, is_deleted, is_default, created_by, updated_by, created_at, updated_at }`, `sort_order` bo'yicha. `is_default: true` — standart kategoriya (seed'dagi 17 ta; ega 2026-11-11): tahrirlab ham, o'chirib ham bo'lmaydi (PATCH / DELETE → 403). Kassadan chiqim qila oladiganlar (superadmin, admin) ko'radi; menejer — 403 (63HO6cBU). `include_deleted=true` — o'chirilganlar ham (oxirida); faqat superadmin uchun, boshqalarda e'tiborsiz.",
  })
  @ApiQuery({ name: 'include_deleted', required: false, type: Boolean })
  listCashboxExpenseCategories(
    @Req() req: { user: JwtUser },
    @Query('include_deleted') includeDeleted?: string,
  ) {
    const wantsDeleted = includeDeleted === 'true' || includeDeleted === '1';
    return this.send(
      { cmd: 'finance.cashbox.expense_categories.list' },
      {
        include_deleted:
          wantsDeleted && this.hasRole(req?.user, RoleEnum.SUPERADMIN),
      },
    );
  }

  @Post('cashbox/expense-categories')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Yangi xarajat kategoriyasi (faqat superadmin; nom takrori — 409)',
  })
  @ApiBody({ type: CreateCashboxExpenseCategoryRequestDto })
  createCashboxExpenseCategory(
    @Req() req: { user: JwtUser },
    @Body() dto: CreateCashboxExpenseCategoryRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.cashbox.expense_categories.create' },
      { ...dto, created_by: String(req.user.sub) },
    );
  }

  @Patch('cashbox/expense-categories/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Xarajat kategoriyasini tahrirlash (faqat superadmin; topilmasa — 404, standart — 403, nom takrori — 409)',
    description:
      "Kamida bitta maydon: `name`, `description` (`null` — tozalash), `sort_order`. Standart kategoriya (`is_default: true`) — 403 «Standart xarajat kategoriyasini tahrirlab bo'lmaydi», hech narsa o'zgarmaydi. Eski tarix qatorlari yozilgan paytdagi nomni (snapshot) ko'rsatishda davom etadi.",
  })
  @ApiParam({ name: 'id', description: 'Kategoriya ID' })
  @ApiBody({ type: UpdateCashboxExpenseCategoryRequestDto })
  updateCashboxExpenseCategory(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Body() dto: UpdateCashboxExpenseCategoryRequestDto,
  ) {
    return this.send(
      { cmd: 'finance.cashbox.expense_categories.update' },
      {
        ...dto,
        id: this.assertCardId(id),
        updated_by: String(req.user.sub),
      },
    );
  }

  @Delete('cashbox/expense-categories/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Xarajat kategoriyasini o'chirish (soft; faqat superadmin)",
    description:
      "Tanlov ro'yxatidan yo'qoladi va yangi chiqimda berilsa 400; mavjud tarix qatorlari nomini (snapshot) saqlaydi. Topilmasa yoki allaqachon o'chirilgan — 404. Standart kategoriya (`is_default: true`) — 403 «Standart xarajat kategoriyasini o'chirib bo'lmaydi».",
  })
  @ApiParam({ name: 'id', description: 'Kategoriya ID' })
  deleteCashboxExpenseCategory(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
  ) {
    return this.send(
      { cmd: 'finance.cashbox.expense_categories.delete' },
      { id: this.assertCardId(id), deleted_by: String(req.user.sub) },
    );
  }

  @Get('shift')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Find shifts with filters',
    description:
      "(8OYPuz7J) `cashbox_user_id` ('0' — MAIN, aks holda filial ID si), `sort_by=opened_at|closed_at` + `sort_dir=asc|desc` (sukut opened_at desc). Qatorlarda `opened_by_name` / `closed_by_name`. Menejer — faqat o'z filiali kassasi smenalari (boshqa `cashbox_user_id` — 403). " +
      "(F7PWp6cK) Sana filtri smena OCHILGAN vaqti (`opened_at`) bo'yicha: `from_date`/`to_date` = 'YYYY-MM-DD' — Toshkent kalendar kuni, IKKI chet ham kiradi " +
      "(from 00:00:00.000 … to 23:59:59.999, +05:00; `from_date=to_date` — o'sha kun). To'liq ISO vaqt (masalan `2026-03-01T00:00:00Z`) — aniq lahza sifatida, o'zgarishsiz. " +
      'Yaroqsiz qiymat — 400.',
  })
  @ApiQuery({ name: 'opened_by', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({
    name: 'from_date',
    required: false,
    example: '2026-10-01',
    description:
      "Davr boshi (opened_at). 'YYYY-MM-DD' — Toshkent kunining 00:00:00.000 (+05:00) dan, kun kiradi; to'liq ISO — aniq lahza",
  })
  @ApiQuery({
    name: 'to_date',
    required: false,
    example: '2026-10-07',
    description:
      "Davr oxiri (opened_at). 'YYYY-MM-DD' — Toshkent kunining 23:59:59.999 (+05:00) gacha, kun kiradi; to'liq ISO — aniq lahza",
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async findShifts(
    @Req() req: { user: JwtUser },
    @Query() query: FindShiftQueryDto,
  ) {
    // (8OYPuz7J) Menejer: doira JWT'dan (o'z filiali kassasi) majburlanadi —
    // aks holda boshqa filiallarning kassa natijalari (kamomad) ko'rinardi.
    const scope = await this.resolveShiftCashboxScope(req?.user);
    if (scope.cashbox_user_id) {
      if (
        query?.cashbox_user_id != null &&
        String(query.cashbox_user_id) !== scope.cashbox_user_id
      ) {
        throw new ForbiddenException(
          "Siz faqat o'z filialingiz kassasi smenalarini ko'ra olasiz",
        );
      }
      return this.send(
        { cmd: 'finance.shift.find_all' },
        { ...query, cashbox_user_id: scope.cashbox_user_id },
      );
    }
    return this.send({ cmd: 'finance.shift.find_all' }, query);
  }

  @Get('salary/:user_id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Find salary by user id' })
  @ApiParam({ name: 'user_id', description: 'User id (bigint string)' })
  findSalaryByUser(@Param('user_id') user_id: string) {
    return this.send({ cmd: 'finance.salary.find_by_user' }, { user_id });
  }

  // --- Operator earnings & payments ---
  // F2qp6FtE: `POST operator-payments` (superadmin, Asosiy kassadan naqd) olib
  // tashlandi — market o'z operatoriga o'zi to'laydi va buni kassasiz yozadi:
  // `OperatorPaymentGatewayController` (`/finance/operator-payments`, MARKET).
  // Quyidagi o'qish yo'llari (SA/ADMIN/MANAGER va operatorning `me`) qoladi.

  // ───────── E6iEOAVs — market operatori O'Z daromadi (MO-S2 «Daromadim») ─────────
  // ⚠️ `operators/:operator_id/*` dan OLDIN e'lon qilinadi: aks holda 'me'
  // operator_id sifatida o'sha marshrutga tushardi. operator_id FAQAT
  // JWT'dan (`sub`) — path/query'dagi id qabul qilinmaydi.

  /**
   * Operatorning o'z yozuvlari ichidagi market filtri (`operator_id` — JWT,
   * shuning uchun a'zolik tekshiruvi shart emas: boshqa market id faqat bo'sh
   * natija beradi). Noto'g'ri shakl — 400.
   */
  private static myMarketFilter(marketId?: string): { market_id?: string } {
    const raw = typeof marketId === 'string' ? marketId.trim() : '';
    if (!raw) return {};
    if (!/^[1-9]\d{0,18}$/.test(raw)) {
      throw new BadRequestException("market_id noto'g'ri");
    }
    return { market_id: raw };
  }

  /** limit/offset query → son yoki undefined (raqam bo'lmasa — sukut). */
  private static toPageNumber(value?: string): number | undefined {
    if (value == null || String(value).trim() === '') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  @Get('operators/me/balance')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET_OPERATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Market operatori: o'z daromadi/to'lovi/balansi (E6iEOAVs)",
    description:
      '`GET operators/:operator_id/balance` bilan AYNI shakl `{ operator_id, earned, paid, balance, by_market }`, operator_id — JWT. ' +
      "Bir nechta marketda ishlaydigan operator: `by_market: [{ market_id, earned, paid, balance }]` — har market o'z ulushini alohida to'laydi; " +
      'ixtiyoriy `market_id` — faqat shu market. Komissiya belgilanmagan operator — 0/0/0 (403 emas).',
  })
  @ApiQuery({ name: 'market_id', required: false })
  findMyOperatorBalance(
    @Req() req: { user: JwtUser },
    @Query('market_id') marketId?: string,
  ) {
    return this.send(
      { cmd: 'finance.operator.balance.find' },
      {
        operator_id: String(req.user.sub),
        ...FinanceGatewayController.myMarketFilter(marketId),
      },
    );
  }

  @Get('operators/me/earnings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET_OPERATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Market operatori: o'z daromad yozuvlari (E6iEOAVs)",
    description:
      "`GET operators/:operator_id/earnings` bilan AYNI shakl `{ rows, total, limit, offset }` (limit 1–200, sukut 50), faqat o'z yozuvlari. Komissiyasiz operator — bo'sh ro'yxat.",
  })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  @ApiQuery({
    name: 'market_id',
    required: false,
    description:
      "Ixtiyoriy: faqat shu market buyurtmalaridan daromad (o'z yozuvlari ichida)",
  })
  listMyOperatorEarnings(
    @Req() req: { user: JwtUser },
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('market_id') marketId?: string,
  ) {
    return this.send(
      { cmd: 'finance.operator.earning.list' },
      {
        operator_id: String(req.user.sub),
        ...FinanceGatewayController.myMarketFilter(marketId),
        limit: FinanceGatewayController.toPageNumber(limit),
        offset: FinanceGatewayController.toPageNumber(offset),
      },
    );
  }

  @Get('operators/me/payments')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MARKET_OPERATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Market operatori: unga qilingan to'lovlar (E6iEOAVs)",
    description:
      "`GET operators/:operator_id/payments` bilan AYNI shakl `{ rows, total, limit, offset }`, faqat o'z to'lovlari.",
  })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  @ApiQuery({
    name: 'market_id',
    required: false,
    description:
      "Ixtiyoriy: faqat shu market to'lovlari (o'z to'lovlari ichida)",
  })
  listMyOperatorPayments(
    @Req() req: { user: JwtUser },
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('market_id') marketId?: string,
  ) {
    return this.send(
      { cmd: 'finance.operator.payment.list' },
      {
        operator_id: String(req.user.sub),
        ...FinanceGatewayController.myMarketFilter(marketId),
        limit: FinanceGatewayController.toPageNumber(limit),
        offset: FinanceGatewayController.toPageNumber(offset),
      },
    );
  }

  // B1te60bD — operator hisobi (balans, daromad, to'lovlar) FAQAT superadmin va
  // admin uchun, faqat o'qish. Menejer olib tashlandi: filial bo'yicha cheklov
  // yo'q edi — istalgan market operatorining hisobini o'qiy olardi (FE bu
  // yo'llarni faqat superadmin/admin uchun chaqiradi). Market — o'z
  // operatorlari `operator-payments/*`, operator o'zi — `operators/me/*`.
  @Get('operators/:operator_id/balance')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Operator earned/paid/balance summary' })
  @ApiParam({
    name: 'operator_id',
    description: 'Operator user id (bigint string)',
  })
  findOperatorBalance(@Param('operator_id') operator_id: string) {
    return this.send({ cmd: 'finance.operator.balance.find' }, { operator_id });
  }

  @Get('operators/:operator_id/earnings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN) // B1te60bD — menejer yo'q
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List an operator earnings' })
  @ApiParam({
    name: 'operator_id',
    description: 'Operator user id (bigint string)',
  })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  listOperatorEarnings(
    @Param('operator_id') operator_id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.send(
      { cmd: 'finance.operator.earning.list' },
      {
        operator_id,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      },
    );
  }

  @Get('operators/:operator_id/payments')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN) // B1te60bD — menejer yo'q
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List an operator payouts' })
  @ApiParam({
    name: 'operator_id',
    description: 'Operator user id (bigint string)',
  })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  listOperatorPayments(
    @Param('operator_id') operator_id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.send(
      { cmd: 'finance.operator.payment.list' },
      {
        operator_id,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      },
    );
  }
}
