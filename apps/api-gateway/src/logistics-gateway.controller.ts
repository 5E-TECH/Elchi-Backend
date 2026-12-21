import { Throttle } from '@nestjs/throttler';
import { SCAN_THROTTLE } from './auth/scan-throttle';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  GoneException,
  HttpCode,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import type { Response } from 'express';
import { formatOrderNumber, Roles as RoleEnum } from '@app/common';
import { firstValueFrom, map, switchMap, TimeoutError, timeout } from 'rxjs';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Public } from './auth/public.decorator';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { ParseBigintIdPipe } from './pipes/parse-bigint-id.pipe';
import { projectOrderPayloadForRoles } from './auth/order-role-projection';
import { projectDistrictReviewFields } from './auth/district-review-projection';
import {
  ProblemContactsService,
  attachProblemContacts,
} from './contacts/problem-contacts.service';
import { BranchContactLoader } from './contacts/branch-contact';
import { withPostRecipientBranch } from './contacts/post-recipient-branch';
import { isLogistRequester, projectLogistPayload } from './auth/logist-scope';
import { writePostOrdersXlsx } from './order-export/post-orders-xlsx.export';
import {
  POST_RECEIPT_FORMATS,
  renderPostReceiptHtml,
  type PostReceiptFormat,
  type PostReceiptPost,
} from './printer/printer.util';
import {
  AssignRegionLogistRequestDto,
  BulkAssignRegionLogistRequestDto,
  CreateRegionRequestDto,
  CreateDistrictRequestDto,
  DeletePostOrdersRequestDto,
  DistrictInUseErrorResponseDto,
  DistrictMergeErrorResponseDto,
  DistrictMergeResponseDto,
  PostListPageResponseDto,
  PostReceiptResponseDto,
  DistrictUsageResponseDto,
  MergeDistrictRequestDto,
  ReassignPostRequestDto,
  PostIdRequestDto,
  ReceiveCanceledPostRequestDto,
  SendCanceledOrdersRequestDto,
  ReceivePostResponseDto,
  ReceivePostScanRequestDto,
  ReturnCanceledOrdersRequestDto,
  HqScanReceiveCanceledOrderRequestDto,
  ReturnRequestsActionRequestDto,
  SendPostRequestDto,
  UpdateRegionRequestDto,
  UpdateDistrictNameRequestDto,
  UpdateDistrictRequestDto,
  UpdateDistrictSatoCodeRequestDto,
} from './dto/logistics.swagger.dto';

interface JwtUser {
  sub: string;
  roles?: string[];
  branch_id?: string | null;
}

interface OrderRowForEnrichment {
  market_id?: string;
  customer_id?: string;
  district_id?: string | null;
  region_id?: string | null;
  [key: string]: unknown;
}

// (VfgcnxDa) Tashqi servis obyektidan faqat javob kontraktidagi maydonlarni olamiz.
function pickFields(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    keys
      .filter((key) => Object.prototype.hasOwnProperty.call(source, key))
      .map((key) => [key, source[key]]),
  );
}

/**
 * (VfgcnxDa) Pochta buyurtmalari (GET /post/orders/:id, /post/orders/rejected/:id,
 * qaytarish so'rovlari) ichidagi boyitilgan obyektlarning OQ RO'YXATI.
 *
 * identity `market`/`customer` — `admins` jadvalining to'liq qatori
 * (market_tg_token, username, salary, tarif, komissiya...), shuning uchun
 * faqat shu kalitlar chiqadi. Yangi kalit faqat shu ro'yxat orqali qo'shiladi
 * (logistics-gateway.enrichment.spec kalitlar to'plamini qotiradi).
 *
 * Mijoz `extra_number`/`region_id` va tuman `sato_code`/`region_id`/
 * `assigned_region`/`assignedToRegion` — maxfiy emas, pochta detali ularni
 * ishlatadi: chop etish yorlig'idagi qo'shimcha raqam va fix3 LC-09
 * (`resolveDispatchRegionId` — tuman qayta biriktirilgan viloyat).
 */
export const POST_ORDER_MARKET_FIELDS = ['id', 'name', 'phone_number'] as const;
export const POST_ORDER_CUSTOMER_FIELDS = [
  'id',
  'name',
  'phone_number',
  'extra_number',
  'address',
  'district_id',
  'region_id',
] as const;
export const POST_ORDER_DISTRICT_FIELDS = [
  'id',
  'name',
  'sato_code',
  'region_id',
  'assigned_region',
  'region',
  'assignedToRegion',
] as const;
export const POST_ORDER_REGION_FIELDS = ['id', 'name', 'sato_code'] as const;
/**
 * T9 (HJ5sLHiz, BE-1) — `items[].product`: chek uchun faqat nom (narx, market,
 * rasm, o'lchov — yo'q). Sahifadagi barcha mahsulot BITTA
 * `catalog.product.find_by_ids` bilan olinadi.
 */
export const POST_ORDER_PRODUCT_FIELDS = ['id', 'name'] as const;
/**
 * Qaytarish so'rovlari (`GET /post/return-requests/list`) guruhidagi `courier`
 * — identity `admins` qatori (username, salary, tarif, komissiya, settings,
 * created_by…). Menejer brauzeriga faqat ekran ishlatadigan maydonlar chiqadi
 * (`pages/mails/components/returnMails.tsx`: id, name, phone_number).
 */
export const RETURN_REQUEST_COURIER_FIELDS = [
  'id',
  'name',
  'phone_number',
] as const;

/** Buyurtma qatorining `items` massivi (obyekt elementlari); yo'q — []. */
function itemsOf(row: OrderRowForEnrichment): Array<Record<string, unknown>> {
  return Array.isArray(row.items)
    ? row.items.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      )
    : [];
}

function pickPostOrderDistrict(value: unknown) {
  const district = pickFields(value, POST_ORDER_DISTRICT_FIELDS);
  if (!district) {
    return null;
  }
  for (const key of ['region', 'assignedToRegion'] as const) {
    if (key in district) {
      district[key] = pickFields(district[key], POST_ORDER_REGION_FIELDS);
    }
  }
  return district;
}

/** CODE-12 — o'chirilgan eski pochta route'lari (PATCH post/:id, post/reassign/:id). */
export const LEGACY_POST_ROUTE_DISABLED_MESSAGE =
  "Bu eski pochta amali o'chirilgan (buyurtma custody'sini tekshiruvsiz o'zgartirardi). Pochtani filialga POST /branches/posts/:postId/dispatch, HQ kuryeriga POST /branches/posts/:postId/dispatch-to-courier, kuryerga esa POST /orders/assign-to-courier yoki skan orqali bering";

/**
 * Eski pochtalar — `GET /post/orders/:id?view=`: `all` — pochtaga HAR QACHON
 * kirgan buyurtmalar, `current` — faqat hozirgilari. Berilmasa logistics
 * pochta holatidan tanlaydi (qabul qilingan — `all`).
 */
export const POST_ORDERS_VIEWS = ['current', 'all'] as const;
export type PostOrdersView = (typeof POST_ORDERS_VIEWS)[number];

/** Bo'sh — `undefined` (logistics sukuti); noma'lum qiymat — 400. */
export function parsePostOrdersView(raw: unknown): PostOrdersView | undefined {
  if (raw === undefined || raw === null) return undefined;
  // Takroriy `?view=a&view=b` (massiv) — 400.
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  if (value === '') return undefined;
  if (value && (POST_ORDERS_VIEWS as readonly string[]).includes(value)) {
    return value as PostOrdersView;
  }
  throw new BadRequestException(
    "view faqat 'current' yoki 'all' bo'lishi mumkin",
  );
}

/** `GET /post/:id/receipt?format=` — bo'sh: 80mm; noma'lum qiymat — 400. */
export function parsePostReceiptFormat(raw: unknown): PostReceiptFormat {
  if (raw === undefined || raw === null) return '80mm';
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  if (value === '') return '80mm';
  if (value && (POST_RECEIPT_FORMATS as readonly string[]).includes(value)) {
    return value as PostReceiptFormat;
  }
  throw new BadRequestException(
    "format faqat '80mm' yoki 'a4' bo'lishi mumkin",
  );
}

/**
 * Eski pochta Excel / cheki: logistics `all` ko'rinishi (tarix + sobiq
 * a'zolarni `order.find_all` bilan olish) GET /post/orders/:id dan og'irroq.
 * GET /post/orders/:id ham `view` `current` bo'lmasa (qabul qilingan pochta
 * sukuti `all`) shu chegarani oladi: logistics order-service'ga ketma-ket
 * ikki marta boradi va 8 s da `history_incomplete` zaxirasiga yetmaydi.
 */
export const POST_EXPORT_TIMEOUT_MS = 15000;

/**
 * Bekor buyurtmalarni ommaviy yozadigan amallar (jo'natish, qabul, filialga
 * qaytarish). 8 s yetmasdi: prod'da (2026-12-19) 50 ta buyurtma jo'natilganda
 * xodim 504 ko'rgan, ish esa orqada tugagan. Cloudflare chegarasi — 100 s.
 */
const POST_BULK_WRITE_TIMEOUT_MS = 60_000;
const CANCELED_SEND_TIMEOUT_MESSAGE =
  "Javob kechikdi. Jo'natish davom etayotgan bo'lishi mumkin — bir daqiqadan keyin ro'yxatni yangilang, qolganini qayta jo'nating";

/**
 * Sof kuryer — COURIER va xodim rollaridan (logistics COURIER_STAFF_ROLES)
 * birortasi yo'q. Ega qarori 3: Excel / chek — faqat o'z pochtasi.
 */
const POST_EXPORT_COURIER_STAFF_ROLES: readonly string[] = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.BRANCH,
  RoleEnum.MANAGER,
  RoleEnum.REGISTRATOR,
];

export function isPureCourierRequester(roles?: readonly unknown[]): boolean {
  const normalized = (roles ?? []).map((role) =>
    typeof role === 'string' ? role.trim().toLowerCase() : '',
  );
  return (
    normalized.includes(RoleEnum.COURIER) &&
    !normalized.some((role) => POST_EXPORT_COURIER_STAFF_ROLES.includes(role))
  );
}

/** logistics.post.orders_by_post (`view: 'all'`) javobi — Excel / chek uchun. */
interface PostOrdersExportResponse {
  data?: {
    allOrdersByPostId?: OrderRowForEnrichment[];
    post?: Record<string, unknown> | null;
    history_incomplete?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** logistics.post.return_requests javobi: kuryer bo'yicha guruhlangan qatorlar. */
interface ReturnRequestsResponse {
  data?: {
    groups?: Array<{
      orders?: OrderRowForEnrichment[];
      [key: string]: unknown;
    }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

@ApiTags('Logistics')
@Controller()
export class LogisticsGatewayController {
  constructor(
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    /**
     * yokjwjXG — `POST /post/delete` order-service'ga boradi (buyurtma va
     * pochta bitta Postgres tranzaksiyasida order-service'da yangilanadi).
     * Marshrut `post/*` oilasida qolishi uchun shu kontrollerda: OrderGateway
     * `@Controller('orders')` — u yerda yo'l `/orders/post/delete` bo'lardi.
     * `@Optional` — mavjud spec'lar 2 argument bilan quradi.
     */
    @Optional()
    @Inject('ORDER')
    private readonly orderClient?: ClientProxy,
    // T7 (QPq2C1co, B2): pochta buyurtmalariga `problem_contacts`. Yo'q
    // (eski spec'lar) — maydon qo'shilmaydi.
    @Optional() private readonly problemContacts?: ProblemContactsService,
    // T9 (BE-1): `items[].product` nomi. Yo'q (eski spec'lar) yoki javob
    // bermasa — `product: null`, javob yiqilmaydi.
    @Optional()
    @Inject('CATALOG')
    private readonly catalogClient?: ClientProxy,
    // sZxxo98G: pochta chekidagi qabul qiluvchi filial (`branch.contact`).
    // Yo'q (eski spec'lar) — `post.recipient_branch` qo'shilmaydi.
    @Optional()
    @Inject('BRANCH')
    private readonly branchClient?: ClientProxy,
  ) {}

  private recipientBranchLoader?: BranchContactLoader;

  /**
   * sZxxo98G — filial o'tkazmasi pochtasida `data.post.recipient_branch`
   * (manzil filial nomi, raqami, faol menejeri; 0Rn5U6AD doirasi). Rol
   * proyeksiyasidan KEYIN qo'shiladi — doirani shu yerning o'zi belgilaydi.
   */
  private async attachPostRecipientBranch<T>(
    user: JwtUser | undefined,
    payload: T,
  ): Promise<T> {
    if (!this.branchClient) {
      return payload;
    }
    this.recipientBranchLoader ??= new BranchContactLoader(this.branchClient);
    return withPostRecipientBranch(payload, user, this.recipientBranchLoader);
  }

  /**
   * T9 (BE-1) — sahifadagi mahsulotlar: BITTA `catalog.product.find_by_ids`
   * (N+1 yo'q). Katalog yo'q / xato / timeout — bo'sh xarita (`product: null`).
   */
  private async findProductsByIds(
    ids: string[],
  ): Promise<Map<string, Record<string, unknown>>> {
    if (!ids.length || !this.catalogClient) {
      return new Map();
    }
    try {
      const res: unknown = await firstValueFrom(
        this.catalogClient
          .send({ cmd: 'catalog.product.find_by_ids' }, { ids })
          .pipe(timeout(8000)),
      );
      const data = (res as { data?: unknown } | null)?.data;
      const rows = Array.isArray(data) ? data : [];
      const map = new Map<string, Record<string, unknown>>();
      for (const row of rows) {
        const product = pickFields(row, POST_ORDER_PRODUCT_FIELDS);
        const id = product?.id;
        if (
          product &&
          (typeof id === 'string' || typeof id === 'number') &&
          String(id)
        ) {
          map.set(String(id), product);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private sendLogisticsWithTimeout(
    pattern: { cmd: string },
    payload: object,
    timeoutMs = 8000,
    timeoutMessage = 'Logistika xizmati vaqtida javob bermadi (timeout)',
  ) {
    return firstValueFrom(
      this.logisticsClient.send(pattern, payload).pipe(timeout(timeoutMs)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(timeoutMessage);
      }
      throw error;
    });
  }

  private async enrichOrderRows(rows: OrderRowForEnrichment[]) {
    const marketIds = Array.from(
      new Set(rows.map((row) => row.market_id).filter(Boolean) as string[]),
    );
    const customerIds = Array.from(
      new Set(rows.map((row) => row.customer_id).filter(Boolean) as string[]),
    );
    const districtIds = Array.from(
      new Set(rows.map((row) => row.district_id).filter(Boolean) as string[]),
    );
    const productIds = Array.from(
      new Set(
        rows.flatMap((row) =>
          itemsOf(row)
            .map((item) => item.product_id)
            .filter(
              (id): id is string | number =>
                (typeof id === 'string' || typeof id === 'number') &&
                String(id).trim() !== '',
            )
            .map((id) => String(id)),
        ),
      ),
    );

    const [markets, customers, districts, products] = await Promise.all([
      Promise.all(
        marketIds.map(async (itemId) => {
          try {
            const res = await firstValueFrom(
              this.identityClient
                .send({ cmd: 'identity.market.find_by_id' }, { id: itemId })
                .pipe(timeout(8000)),
            );
            return [itemId, res?.data ?? res ?? null] as const;
          } catch {
            return [itemId, null] as const;
          }
        }),
      ),
      Promise.all(
        customerIds.map(async (itemId) => {
          try {
            const res = await firstValueFrom(
              this.identityClient
                .send({ cmd: 'identity.customer.find_by_id' }, { id: itemId })
                .pipe(timeout(8000)),
            );
            return [itemId, res?.data ?? res ?? null] as const;
          } catch {
            return [itemId, null] as const;
          }
        }),
      ),
      Promise.all(
        districtIds.map(async (itemId) => {
          try {
            const res = await firstValueFrom(
              this.logisticsClient
                .send({ cmd: 'logistics.district.find_by_id' }, { id: itemId })
                .pipe(timeout(8000)),
            );
            return [itemId, res?.data ?? res ?? null] as const;
          } catch {
            return [itemId, null] as const;
          }
        }),
      ),
      this.findProductsByIds(productIds),
    ]);

    const marketMap = new Map(markets);
    const customerMap = new Map(customers);
    const districtMap = new Map(districts);

    return rows.map((row) => ({
      ...row,
      // T9 (BE-1): ro'yxat va skan bilan bir xil «EL-…» raqam.
      order_number: formatOrderNumber(row.id),
      ...(Array.isArray(row.items)
        ? {
            items: itemsOf(row).map((item) => ({
              ...item,
              product:
                (typeof item.product_id === 'string' ||
                  typeof item.product_id === 'number') &&
                products.has(String(item.product_id))
                  ? products.get(String(item.product_id))
                  : null,
            })),
          }
        : {}),
      market: row.market_id
        ? pickFields(marketMap.get(row.market_id), POST_ORDER_MARKET_FIELDS)
        : null,
      customer: row.customer_id
        ? pickFields(
            customerMap.get(row.customer_id),
            POST_ORDER_CUSTOMER_FIELDS,
          )
        : null,
      district: row.district_id
        ? pickPostOrderDistrict(districtMap.get(row.district_id))
        : null,
    }));
  }

  private async enrichOrdersByPostResponse(response: {
    data?: {
      allOrdersByPostId?: OrderRowForEnrichment[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  }) {
    const rows = response?.data?.allOrdersByPostId ?? [];
    const enrichedRows = await this.enrichOrderRows(rows);

    return {
      ...response,
      data: {
        ...(response?.data ?? {}),
        allOrdersByPostId: enrichedRows,
      },
    };
  }

  private async enrichRejectedOrdersByPostResponse(response: {
    data?: OrderRowForEnrichment[];
    [key: string]: unknown;
  }) {
    const rows = Array.isArray(response?.data) ? response.data : [];
    const enrichedRows = await this.enrichOrderRows(rows);

    return {
      ...response,
      data: enrichedRows,
    };
  }

  /**
   * Qaytarish so'rovlari kuryer bo'yicha guruhlangan keladi. order.find_all
   * faqat items/branch ni qo'shadi — mijoz, tuman va marketsiz kartada
   * "Mijoz #id" / "Telefon yo'q" chiqardi va menejer posilkani topa olmasdi.
   * Barcha guruh qatorlari BIR marta boyitiladi, so'ng tartib bo'yicha
   * guruhlarga qaytariladi.
   */
  private async enrichReturnRequestsResponse(response: ReturnRequestsResponse) {
    const rawGroups = Array.isArray(response?.data?.groups)
      ? response.data.groups
      : [];
    // Kuryer obyekti oq ro'yxat bilan — guruhda buyurtma bo'lmasa ham.
    const groups = rawGroups.map((group) =>
      group && typeof group === 'object' && 'courier' in group
        ? {
            ...group,
            courier: pickFields(group.courier, RETURN_REQUEST_COURIER_FIELDS),
          }
        : group,
    );
    const ordersOf = (group: (typeof groups)[number]) =>
      Array.isArray(group?.orders) ? group.orders : [];
    const rows = groups.flatMap((group) => ordersOf(group));

    const enrichedRows = rows.length ? await this.enrichOrderRows(rows) : [];
    let offset = 0;
    const enrichedGroups = groups.map((group) => {
      const count = ordersOf(group).length;
      if (!count) return group;
      const orders = enrichedRows.slice(offset, offset + count);
      offset += count;
      return { ...group, orders };
    });
    if (!rawGroups.length) {
      return response;
    }

    return {
      ...response,
      data: {
        ...(response?.data ?? {}),
        groups: enrichedGroups,
      },
    };
  }

  /**
   * (7s1bqOT6) `logistics/health` — ilgari `@Get('logistics/health')` edi: kontroller
   * prefikssiz (`@Controller()`), shuning uchun yo'l `GET /health` bo'lib
   * chiqardi va HealthController (`/health` liveness) bilan to'qnashardi —
   * modulda bu kontroller OLDIN ro'yxatga olingani uchun `/health` ga
   * logistics-service javob berardi. Boshqa servislar kabi o'z prefiksida
   * (`product/health`, `finance/health`, …). Regressiya:
   * `gateway-routes.unique.7s1bqOT6.spec.ts` va `test/health.e2e-spec.ts`.
   */
  @Public()
  @Get('logistics/health')
  @ApiOperation({ summary: 'Logistics service health check' })
  health() {
    return this.logisticsClient
      .send({ cmd: 'logistics.health' }, {})
      .pipe(timeout(8000));
  }

  // ---------- Post ----------
  // Z3pUOxou (ega LG-S1/LG-S3): LOGIST — faqat ko'rish, o'z viloyatlari
  // pochtalari (doira logistics'da), pulsiz.
  @Get('post')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List all posts (with pagination)',
    description:
      'tveJKICY: javobda `orders_total`, `amount_total` — joriy filtr bo‘yicha (sahifadan qat’i nazar) yig‘indilar. ' +
      "Z3pUOxou — LOGIST: faqat o'ziga biriktirilgan viloyatlar pochtalari (`region_id` — faqat o'z viloyati, boshqasi 400; biriktirilmagan — bo'sh), `post_total_price` va `amount_total` yo'q. " +
      "anKpzwxk — sof kuryer: hali qabul qilinmagan HQ → filial o'tkazma pochtalari (`courier_id: '0'`, `sent`) ro'yxatda YO'Q (status filtri bilan ham). " +
      "Ega 2026-12-11 (pochta cheki): HQ filialiga biriktirilgan REGISTRATOR va MANAGER o'z filiali pochtalaridan tashqari HQ jo'natgan filial o'tkazmalarini ham ko'radi (`courier_id: '0'`, `sent`/`received`, `branch_id` — manzil filial); kuryer filtri berilsa yoki holat filtri o'tkazma holati bo'lmasa — qo'shilmaydi. Boshqa filiallarning o'z pochtalari ko'rinmaydi.",
  })
  @ApiOkResponse({ type: PostListPageResponseDto })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['new', 'sent', 'received', 'canceled', 'canceled_received'],
  })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description:
      "Sahifadagi qator soni (standart 8, maksimum 100). 100 dan katta so'ralsa javobda limit_capped: true (kA70Rban)",
  })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'courier_id', required: false, type: String })
  @ApiQuery({
    name: 'startDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD — Toshkent kuni 00:00 dan (createdAt)',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD — Toshkent kuni 23:59:59.999 gacha (createdAt)',
  })
  @ApiQuery({
    name: 'has_orders',
    required: false,
    type: Boolean,
    description: 'true — faqat order_quantity > 0 pochtalar',
  })
  getAllPosts(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('branch_id') branchId?: string,
    @Req() req?: { user?: JwtUser },
    // YfrqN70i — avval jimgina tashlanardi; endi logistics where'iga yetadi.
    @Query('region_id') regionId?: string,
    @Query('courier_id') courierId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('has_orders') hasOrders?: string,
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.find_all' },
        {
          query: {
            page: page ? Number(page) : 1,
            limit: limit ? Number(limit) : 8,
            status: status ? String(status).trim().toLowerCase() : undefined,
            branch_id: branchId ? String(branchId).trim() : undefined,
            region_id: regionId ? String(regionId).trim() : undefined,
            courier_id: courierId ? String(courierId).trim() : undefined,
            startDate: startDate ? String(startDate).trim() : undefined,
            endDate: endDate ? String(endDate).trim() : undefined,
            has_orders: hasOrders ? String(hasOrders).trim() : undefined,
          },
          requester: { id: req?.user?.sub, roles: req?.user?.roles ?? [] },
        },
      )
      .pipe(
        timeout(8000),
        // Z3pUOxou: logistga pul kaliti chiqmaydi (boshqa rollar o'zgarmagan).
        map((response: unknown) =>
          projectLogistPayload(req?.user?.roles, response),
        ),
      );
  }

  @Get('post/new')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List new posts',
    description:
      'anKpzwxk: «Yangi pochtalar» FAQAT HQ uchun — SUPERADMIN, ADMIN, HQ filialiga biriktirilgan REGISTRATOR/MANAGER. Boshqasi 403 `data.reason = new_posts_hq_only`; filial xizmati javob bermasa — 503 (qayta urinish).',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Region name search',
  })
  getNewPosts(
    @Query('search') search?: string,
    @Req() req?: { user?: JwtUser },
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.new' },
        {
          requester: { id: req?.user?.sub, roles: req?.user?.roles ?? [] },
          query: {
            search,
          },
        },
      )
      .pipe(timeout(8000));
  }

  @Get('post/rejected')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List rejected posts',
    description:
      "`direction=incoming` (sukut) — menga kelgan ochiq bekor pochtalar; `outgoing` — filialim Bosh ofisga jo'natganlari: ochiqlari va oxirgi 14 kunda qabul qilinganlari (`canceled` | `canceled_received`); `branches` — filiallar hali qabul qilmaganlari, eskisi tepada (faqat admin/superadmin, boshqaga 403). Qatorda `sender`, `destination_branch`, `returned_from_post_id`.",
  })
  @ApiQuery({
    name: 'direction',
    required: false,
    enum: ['incoming', 'outgoing', 'branches'],
  })
  getRejectedPosts(
    @Query('direction') direction?: string,
    @Req() req?: { user?: JwtUser },
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.rejected' },
        {
          direction:
            direction === 'outgoing' || direction === 'branches'
              ? direction
              : 'incoming',
          requester: {
            id: req?.user?.sub,
            roles: req?.user?.roles ?? [],
            branch_id: req?.user?.branch_id ?? null,
          },
        },
      )
      .pipe(timeout(8000));
  }

  @Get('post/cancel/unsent-count')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Jo'natilmagan bekor buyurtmalar soni (kuryer / filial menejeri)",
    description:
      "`data: { count, total_price }` — `POST /post/cancel { all: true }` hozir jo'natadigan buyurtmalar (xuddi shu qoida bilan sanaladi). «Hammasini jo'natish — N ta» tugmasi uchun.",
  })
  getUnsentCanceledCount(@Req() req: { user: JwtUser }) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.cancel.unsent_count' },
      {
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
    );
  }

  @Get('post/on-the-road')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Courier on-the-road posts' })
  getOnTheRoadPosts(@Req() req: { user: JwtUser }) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.on_the_road' },
        { requester: { id: req.user.sub, roles: req.user.roles ?? [] } },
      )
      .pipe(timeout(8000));
  }

  @Get('post/courier/old-posts')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Courier old posts',
    description:
      'tveJKICY: javobda `orders_total`, `amount_total` — joriy filtr bo‘yicha yig‘indilar.',
  })
  @ApiOkResponse({ type: PostListPageResponseDto })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['received', 'canceled', 'canceled_received'],
  })
  @ApiQuery({ name: 'startDate', required: false, type: String })
  @ApiQuery({ name: 'endDate', required: false, type: String })
  @ApiQuery({ name: 'has_orders', required: false, type: Boolean })
  getOldPostsForCourier(
    @Query('page') page = '1',
    @Query('limit') limit = '8',
    @Req() req: { user: JwtUser },
    // YfrqN70i — kuryer ekrani ham filtr yuboradi (avval tashlanardi).
    @Query('region_id') regionId?: string,
    @Query('status') status?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('has_orders') hasOrders?: string,
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.old_for_courier' },
        {
          page: Number(page),
          limit: Number(limit),
          region_id: regionId ? String(regionId).trim() : undefined,
          status: status ? String(status).trim().toLowerCase() : undefined,
          startDate: startDate ? String(startDate).trim() : undefined,
          endDate: endDate ? String(endDate).trim() : undefined,
          has_orders: hasOrders ? String(hasOrders).trim() : undefined,
          requester: { id: req.user.sub, roles: req.user.roles ?? [] },
        },
      )
      .pipe(timeout(8000));
  }

  @Get('post/courier/rejected')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Courier rejected posts',
    description:
      "Kuryer jo'natgan ochiq bekor pochtalar. `with_received=true` — filial oxirgi 14 kunda qabul qilganlari ham (`canceled_received`).",
  })
  @ApiQuery({ name: 'with_received', required: false, type: Boolean })
  getRejectedPostsForCourier(
    @Req() req: { user: JwtUser },
    @Query('with_received') withReceived?: string,
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.rejected_for_courier' },
        {
          with_received: String(withReceived) === 'true',
          requester: { id: req.user.sub, roles: req.user.roles ?? [] },
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * yokjwjXG — superadmin pochta detali (/mails/:id) savati: buyurtmalarni
   * SHU pochtadan O'CHIRADI (tizimdan soft-delete). Bekor qilish
   * (`POST /post/cancel`, kuryer/menejer qaytarish oqimi) EMAS.
   *
   * Statik `post/delete` — `post/:id` parametrli marshrutlardan OLDIN.
   */
  @Post('post/delete')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Pochtadan buyurtmalarni o'chirish (faqat superadmin)",
    description:
      "Faqat `status = new` (jo'natilmagan) pochta. Hammasi-yoki-hech biri: " +
      "bitta buyurtma o'chirib bo'lmasa (kuryer qo'lida, sotilgan, naqd " +
      "yig'ilgan, qaytarish so'ralgan, partiyada yo'lda...) 409 va hech " +
      "narsa o'zgarmaydi. Allaqachon o'chirilganlar `skipped` da. Oxirgi " +
      "buyurtma o'chsa bo'sh pochta ham o'chadi (`post_deleted: true`). " +
      'Hamkor (BeePost) buyurtmasiga `cancelled` webhooki yuboriladi.',
  })
  @ApiBody({ type: DeletePostOrdersRequestDto })
  @ApiOkResponse({
    description:
      '{ post_id, deleted: string[], skipped: string[], post_deleted, order_quantity, post_total_price }',
  })
  async deletePostOrders(
    @Body() dto: DeletePostOrdersRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    if (!this.orderClient) {
      throw new ServiceUnavailableException('Order service ulanmagan');
    }
    // 15 s: 100 ta buyurtma + qulf kutish (order-service lock_timeout 5 s).
    return firstValueFrom(
      this.orderClient
        .send(
          { cmd: 'order.post.delete_orders' },
          {
            post_id: dto.post_id,
            order_ids: dto.order_ids,
            reason: dto.reason,
            requester: { id: req.user.sub, roles: req.user.roles ?? [] },
          },
        )
        .pipe(timeout(15000)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          "Order service javob bermadi — sahifani yangilab tekshiring (takroriy so'rov xavfsiz)",
        );
      }
      throw error;
    });
  }

  @Get('post/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    // Z3pUOxou: logist — o'z viloyati pochtasi (boshqasi 403), pulsiz.
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get post by id',
    description:
      "Z3pUOxou — LOGIST: pochta o'ziga biriktirilgan viloyatda bo'lsa (aks holda 403), `post_total_price` siz. " +
      '1mOjtOVC: javobda `courier { id, name, phone_number } | null` — pochta chekidagi haydovchi (kuryersiz pochta — null). ' +
      "anKpzwxk: sof kuryer hali qabul qilinmagan HQ → filial o'tkazma pochtasini (`courier_id: '0'`, `sent`) ocholmaydi — 403 `data.reason = post_not_visible_to_courier` (`GET /post/orders/:id`, `GET /post/scan/:id` ham).",
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiOkResponse({ type: PostReceiptResponseDto })
  getPostById(@Param('id') id: string, @Req() req?: { user?: JwtUser }) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.find_by_id' },
        {
          id,
          requester: { id: req?.user?.sub, roles: req?.user?.roles ?? [] },
        },
      )
      .pipe(
        timeout(8000),
        map((response: unknown) =>
          projectLogistPayload(req?.user?.roles, response),
        ),
      );
  }

  @Delete('post/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete post by id (superadmin only)' })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  deletePost(@Param('id') id: string) {
    return this.logisticsClient
      .send({ cmd: 'logistics.post.delete' }, { id })
      .pipe(timeout(8000));
  }

  // ⚠️ REGISTRATOR ataylab YO'Q (xavfsizlik): logistics sendPost na post
  // holatini, na filialni tekshiradi — istalgan filial registratori istalgan
  // pochtani istalgan kuryerga berib, HQ qatorini filial kuryeriga tushirib
  // pul zanjirini buzishi mumkin edi. Frontend bu endpointni chaqirmaydi;
  // registratorlar POST /orders/assign-to-courier (filial tekshiruvi bor) va
  // POST /branches/posts/:postId/dispatch dan foydalanadi.
  //
  // CODE-12 — ishga tushirishda superadmin/admin uchun ham O'CHIQ (410):
  // pochtani filial tekshiruvisiz istalgan kuryerga berardi va tanlanmagan
  // buyurtmalarga RECEIVED yozardi. Logistics'ga umuman yuborilmaydi.
  @Patch('post/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Send post (assign orders to post) — disabled for launch (410)',
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiBody({ type: SendPostRequestDto })
  sendPost(): never {
    throw new GoneException(LEGACY_POST_ROUTE_DISABLED_MESSAGE);
  }

  // CODE-12 — O'CHIQ (410): faqat post.courier_id almashardi, buyurtmalar
  // custody'si (courier_id/holder) eski kuryerda qolardi va sotuvni ikkala
  // kuryer ham tasdiqlay olardi.
  @Patch('post/reassign/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Reassign sent post to another courier — disabled for launch (410)',
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiBody({ type: ReassignPostRequestDto })
  reassignPost(): never {
    throw new GoneException(LEGACY_POST_ROUTE_DISABLED_MESSAGE);
  }

  @Get('post/scan/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get post by scanner',
    description:
      "X4RzXk1H: doira `GET /post/orders/:id` bilan bir xil — filial xodimi o'z filiali pochtasini (yoki buyurtmalari to'liq o'z filialida turganini), kuryer o'z pochtasini ko'radi; boshqasi 403. Skan pochtani o'zgartirmaydi. " +
      "dwJX3NjT: javob — pochta qatori (avvalgi maydonlar o'zgarmagan) + `region` `{id, name}`, `courier` `{id, name, phone_number}` (kuryersiz — null) va `orders[]` `{id, order_number, status, total_price, where_deliver, region, district, region_id, district_id, customer {name, phone_number}, problem_contacts}` — `GET /post/orders/:id` dagi ro'yxat (kuryerga SENT pochtada faqat yo'ldagilar). `GET /scan/:token` (`POST-…`) ham aynan shu javobni `type: post` bilan qaytaradi.",
  })
  @ApiParam({ name: 'id', description: 'Post QR token (`POST-…`)' })
  getPostByScan(@Param('id') id: string, @Req() req?: { user?: JwtUser }) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.find_by_scan' },
        {
          id,
          requester: {
            id: req?.user?.sub,
            roles: req?.user?.roles ?? [],
            branch_id: req?.user?.branch_id ?? null,
          },
        },
      )
      .pipe(
        timeout(8000),
        // CqBD8V4p: `GET /scan/POST-…` bilan bir xil javob.
        switchMap((response: unknown) =>
          attachProblemContacts(this.problemContacts, response),
        ),
        map((response: unknown) =>
          projectOrderPayloadForRoles(req?.user?.roles, response),
        ),
      );
  }

  @Post('post/courier/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get couriers by post id' })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  getCouriersByPost(@Param('id') id: string) {
    return this.logisticsClient
      .send({ cmd: 'logistics.post.couriers_by_post' }, { id })
      .pipe(timeout(8000));
  }

  @Get('post/orders/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    // Z3pUOxou: logist — o'z viloyati pochtasi buyurtmalari, pulsiz.
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get all orders by post id',
    description:
      "Z3pUOxou — LOGIST: pochta o'ziga biriktirilgan viloyatda bo'lsa (aks holda 403); buyurtma qatorlari pulsiz (`total_price`, tariflar yo'q), `homeOrders`/`centerOrders` da faqat sonlar. " +
      "T7 (QPq2C1co): har buyurtma qatorida `problem_contacts: [{name, phone, source: 'logist'|'support'}]` («Muammo bo'lsa», ≤ 2); `operator_phone`, `secondary_operator_phone`, `market.phone_number` menejer/filial/kuryerga YO'Q.",
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiOkResponse({
    description:
      "`data.allOrdersByPostId[]` — buyurtma qatorlari (`market`, `customer`, `district` oq ro'yxat bilan). T9 (HJ5sLHiz): har buyurtma qatorida `order_number` («EL-…», ro'yxat va skan bilan bir xil) va `items[].product: {id, name} | null` (katalogda yo'q / javob bermasa — null; narx, market, rasm yo'q). " +
      "`data.post` — pochta meta'si: `id`, `status`, `courier_id`, `courier`, `qr_code_token`, `order_quantity`, `branch_id`, `region_id`, `region`, `createdAt` va T9 `branch: {id, name} | null` — «Qayerdan» (pochtani JO'NATGAN filial; `branch_id` emas — u ko'pincha manzil). " +
      "Kuryerli pochta (bekorlarni HQ'ga yuborgan menejer pochtasi ham) — shu foydalanuvchining filiali; kuryersiz yig'ilayotgan (new) — `branch_id` filiali, bo'lmasa HQ; kuryersiz o'tkazma (sent/received) — HQ; boshqa hollar yoki filial xizmati javob bermasa — null (chekda qator chiqmaydi). " +
      "sZxxo98G: `data.post.recipient_branch: {id, name, phone_number, manager: {id, name, phone_number} | null} | null` — chekdagi QABUL QILUVCHI filial: faqat filial o'tkazmasida (kuryersiz, `sent`/`received`, `branch_id` — manzil filial), boshqa pochtada null. Chekdagi raqam — `phone_number`, bo'sh bo'lsa `manager.phone_number`. Doira 0Rn5U6AD bilan bir xil: SUPERADMIN/ADMIN/REGISTRATOR — har filial, MANAGER/BRANCH — faqat o'z filiali (istisno, ega 2026-12-11: HQ menejeri — HQ jo'natgan har o'tkazmada), boshqalarga (kuryer, logist) null. Filial xizmati javob bermasa — null, javob 200. " +
      "Ega 2026-12-11: HQ filialining REGISTRATOR/MANAGER'i HQ jo'natgan o'tkazma pochtasini (`courier_id: '0'`, `sent`/`received`) ham ochadi — chekni qayta chiqarish uchun; qabul qilish ruxsati o'zgarmagan (faqat manzil filial). " +
      "2026-12-20: `data.post.awaiting_branch_receipt: true` — ochiq bekor pochtani filial qabul qiladi (Bosh ofis emas); boshqa hollarda kalit yo'q.",
  })
  @ApiQuery({
    name: 'view',
    required: false,
    enum: POST_ORDERS_VIEWS,
    description:
      'Eski pochtalar: `all` — pochtaga HAR QACHON kirgan buyurtmalar (har qatorda `in_post_now`, `membership {joined_at, left_at, next_post_id} | null`, `current_post_id`), `current` — faqat hozir pochtadagilar. Berilmasa: qabul qilingan (received / canceled_received) pochta — `all`, qolganlari — `current`. Boshqa qiymat — 400.',
  })
  getOrdersByPost(
    @Param('id') id: string,
    @Req() req: { user: JwtUser },
    @Query('view') view?: string,
  ) {
    const postView = parsePostOrdersView(view);
    // `all` (yoki sukut — qabul qilingan pochta) tarix bilan og'irroq.
    const rpcTimeoutMs = postView === 'current' ? 8000 : POST_EXPORT_TIMEOUT_MS;
    return firstValueFrom(
      this.logisticsClient
        .send(
          { cmd: 'logistics.post.orders_by_post' },
          {
            id,
            requester: {
              id: req.user.sub,
              roles: req.user.roles ?? [],
              branch_id: req.user.branch_id ?? null,
            },
            // T9 (BE-2): detal — `data.post.branch` («Qayerdan»).
            with_sender_branch: true,
            // Eski pochtalar: berilmasa logistics pochta holatidan tanlaydi.
            ...(postView ? { view: postView } : {}),
          },
        )
        .pipe(timeout(rpcTimeoutMs)),
    ).then(async (response) =>
      // kH2zZsz3: kuryer pochta buyurtmalari — market tarifi/filial ulushisiz
      // (GET /orders/:id bilan AYNI rol proyeksiyasi). T7: `problem_contacts`
      // proyeksiyadan OLDIN. sZxxo98G: qabul qiluvchi filial — KEYIN.
      this.attachPostRecipientBranch(
        req.user,
        projectOrderPayloadForRoles(
          req.user.roles,
          await attachProblemContacts(
            this.problemContacts,
            await this.enrichOrdersByPostResponse(response),
          ),
        ),
      ),
    );
  }

  /**
   * Eski pochta Excel / cheki uchun ro'yxat: logistics `view: 'all'` —
   * pochtaga HAR QACHON kirgan buyurtmalar. Doira GET /post/orders/:id bilan
   * AYNI (so'rovchi uzatiladi: filial — o'z filiali / o'zi yuborgan pochta,
   * kuryer — faqat o'z pochtasi, logist — o'z viloyati), boyitish va rol
   * proyeksiyasi ham o'sha. LOGIST — `hideMoney` (pul ustunlari yo'q).
   */
  private async loadPostOrdersForExport(id: string, user: JwtUser) {
    const response = await firstValueFrom(
      this.logisticsClient
        .send<PostOrdersExportResponse | null>(
          { cmd: 'logistics.post.orders_by_post' },
          {
            id,
            requester: {
              id: user.sub,
              roles: user.roles ?? [],
              branch_id: user.branch_id ?? null,
            },
            // «Qayerdan» — chekdagi jo'natuvchi filial.
            with_sender_branch: true,
            view: 'all',
          },
        )
        .pipe(timeout(POST_EXPORT_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Logistika xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
    // Ega qarori 3: sof kuryer — faqat o'z pochtasi. Logistics kuryersiz
    // pochtani (filial o'tkazmasi, kuryersiz qaytarish) kuryerga filial
    // doirasi bo'yicha ochib qo'yadi — Excel / chek u yerda to'xtaydi.
    if (isPureCourierRequester(user.roles)) {
      const rawCourierId = response?.data?.post?.courier_id;
      const postCourierId =
        typeof rawCourierId === 'string' || typeof rawCourierId === 'number'
          ? String(rawCourierId).trim()
          : '';
      if (!postCourierId || postCourierId !== String(user.sub ?? '').trim()) {
        throw new ForbiddenException(
          "Kuryer faqat o'z pochtasining ro'yxati va chekini yuklab oladi",
        );
      }
    }
    // sZxxo98G: chekdagi «Qabul qiluvchi» filial — rol proyeksiyasidan KEYIN.
    const projected = await this.attachPostRecipientBranch(
      user,
      projectOrderPayloadForRoles(
        user.roles,
        await this.enrichOrdersByPostResponse(response ?? {}),
      ),
    );
    const data: NonNullable<PostOrdersExportResponse['data']> = projected.data;
    const rawPost =
      data.post && typeof data.post === 'object' && !Array.isArray(data.post)
        ? data.post
        : {};
    const post = {
      ...rawPost,
      id:
        typeof rawPost.id === 'string' || typeof rawPost.id === 'number'
          ? String(rawPost.id)
          : id,
    } as PostReceiptPost;
    const rows: Array<Record<string, unknown>> = Array.isArray(
      data.allOrdersByPostId,
    )
      ? data.allOrdersByPostId
      : [];
    return {
      post,
      rows,
      historyIncomplete: data.history_incomplete === true,
      hideMoney: isLogistRequester(user.roles),
    };
  }

  @Get('post/:id/orders.xlsx')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    // Ega qarori 3: logist — o'z viloyati pochtasi, pul ustunlarisiz.
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Pochta buyurtmalari Excel (.xlsx) — pochtaga har qachon kirganlar',
    description:
      "Eski pochtalar: ro'yxat `GET /post/orders/:id?view=all` bilan bir xil (doira ham: filial xodimi — o'z filiali pochtasi yoki o'zi yuborgan pochta, kuryer — faqat o'z pochtasi, logist — o'z viloyati; boshqasi 403). " +
      "Ustunlar `GET /orders/export/excel` bilan bir xil + «Pochtaga kirgan», «Pochtadan chiqqan», «Hozir pochtada» (ha/yo'q), «Hozirgi holat». Oxirida «JAMI» qatori (filtrga moslashadi), 2-varaq — «Xulosa» (holat, joy, tuman, firma bo'yicha). " +
      "LOGIST — narx ustuni va hech qanday summa yo'q («Xulosa» da ham). Fayl: `pochta-<id>-<YYYY-MM-DD>.xlsx`. Tarix olinmasa DIQQAT — tepada va «Xulosa» da.",
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiOkResponse({
    description:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  async exportPostOrdersXlsx(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
    @Res() res: Response,
  ): Promise<void> {
    const loaded = await this.loadPostOrdersForExport(id, req.user);
    await writePostOrdersXlsx(res, {
      postId: loaded.post.id,
      rows: loaded.rows,
      hideMoney: loaded.hideMoney,
      historyIncomplete: loaded.historyIncomplete,
      courierName:
        typeof loaded.post.courier?.name === 'string'
          ? loaded.post.courier.name
          : undefined,
    });
  }

  @Get('post/:id/receipt')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    // Ega qarori 3: logist — o'z viloyati pochtasi, summasiz.
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Pochta cheki (HTML, chop etish uchun)',
    description:
      "Ega qarori 2: «Yorliq» — POCHTA CHEKI (bitta buyurtma yorlig'i emas): pochta QR'i (`qr_code_token`), kuryer (ism, telefon), viloyat, «Qayerdan» filial, sana, soni, jami summa va buyurtmalar ro'yxati (EL raqam, mijoz, telefon, manzil/tuman, summa, holat, hozir pochtada). " +
      "Ro'yxat va doira `GET /post/orders/:id?view=all` bilan bir xil. LOGIST — summa ustuni va jami summa yo'q. `format`: `80mm` (sukut, termal lenta) yoki `a4`; boshqa qiymat — 400. " +
      "sZxxo98G: filial o'tkazmasida «Qabul qiluvchi: Filial · telefon» qatori (`post.recipient_branch`: filial raqami, bo'sh bo'lsa faol menejeri raqami; doira `GET /post/orders/:id` dagidek).",
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiQuery({ name: 'format', required: false, enum: POST_RECEIPT_FORMATS })
  @ApiOkResponse({ description: 'text/html; charset=utf-8' })
  async getPostReceipt(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
    @Res() res: Response,
    @Query('format') format?: string,
  ): Promise<void> {
    const receiptFormat = parsePostReceiptFormat(format);
    const loaded = await this.loadPostOrdersForExport(id, req.user);
    const html = await renderPostReceiptHtml(
      loaded.post,
      loaded.rows,
      receiptFormat,
      {
        hideMoney: loaded.hideMoney,
        historyIncomplete: loaded.historyIncomplete,
      },
    );
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(html);
  }

  @Get('post/orders/rejected/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get rejected orders by post id',
    description:
      "T7 (QPq2C1co): har buyurtma qatorida `problem_contacts: [{name, phone, source: 'logist'|'support'}]` («Muammo bo'lsa», ≤ 2); `operator_phone`, `secondary_operator_phone`, `market.phone_number` menejer/filial/kuryerga YO'Q.",
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiOkResponse({
    description:
      "`data[]` — rad etilgan buyurtma qatorlari. T9 (HJ5sLHiz): har buyurtma qatorida `order_number` («EL-…», ro'yxat va skan bilan bir xil) va `items[].product: {id, name} | null` (katalogda yo'q / javob bermasa — null; narx, market, rasm yo'q).",
  })
  getRejectedOrdersByPost(
    @Param('id') id: string,
    @Req() req?: { user?: JwtUser },
  ) {
    return firstValueFrom(
      this.logisticsClient
        .send(
          { cmd: 'logistics.post.rejected_orders_by_post' },
          {
            id,
            requester: {
              id: req?.user?.sub,
              roles: req?.user?.roles ?? [],
              branch_id: req?.user?.branch_id ?? null,
            },
          },
        )
        .pipe(timeout(8000)),
    ).then(async (response) =>
      // kH2zZsz3: GET /orders/:id bilan AYNI rol proyeksiyasi.
      // T7: `problem_contacts` proyeksiyadan OLDIN.
      projectOrderPayloadForRoles(
        req?.user?.roles,
        await attachProblemContacts(
          this.problemContacts,
          await this.enrichRejectedOrdersByPostResponse(response),
        ),
      ),
    );
  }

  @Post('post/check/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check post order exists by qr token' })
  @ApiParam({ name: 'id', description: 'Order QR token' })
  @ApiBody({ type: PostIdRequestDto })
  checkPost(@Param('id') id: string, @Body() dto: PostIdRequestDto) {
    return this.logisticsClient
      .send({ cmd: 'logistics.post.check' }, { id, dto })
      .pipe(timeout(8000));
  }

  @Post('post/check/cancel/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check canceled post order exists by qr token' })
  @ApiParam({ name: 'id', description: 'Order QR token' })
  @ApiBody({ type: PostIdRequestDto })
  checkCancelPost(@Param('id') id: string, @Body() dto: PostIdRequestDto) {
    return this.logisticsClient
      .send({ cmd: 'logistics.post.check_cancel' }, { id, dto })
      .pipe(timeout(8000));
  }

  @Patch('post/receive/:id')
  // Skan auditi 2026-11-23: har skan shu route'ga — global 60/daq emas, skaner limiti.
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Receive post (branch/courier)',
    description:
      "anKpzwxk: HQ → filial o'tkazma pochtasini (`courier_id: '0'`) FAQAT manzil filial MENEJERI qabul qiladi; manzil filialning registratori, BRANCH akkaunti yoki kuryeri — 403 `data.reason = post_receive_manager_only` (`details.post_id`). Boshqa filial (HQ menejeri ham) — kodsiz va ma'lumotsiz umumiy 403 «Siz bu branch pochtasini qabul qila olmaysiz» (manzil filial oshkor qilinmaydi). SUPERADMIN/ADMIN qabul qila oladi (activity log `logistics.post_receive_override`). Kuryer pochtalari (haqiqiy `courier_id`) o'zgarmagan.\n\n" +
      "Skaner bilan qabul (2026-11-07) — `scan: true`: faqat `order_ids` (odatda bitta skanlangan buyurtma) qabul qilinadi, pochtadagi qolgan yo'ldagilarga TEGILMAYDI (qaytarish so'rovi qo'yilmaydi). Ruxsat qoidalari yuqoridagidek. Bir pochtaning skanlari serverda ketma-ket bajariladi. Pochtada yo'q buyurtma — 400 «Bu buyurtma shu pochtada emas» (`data.reason = order_not_in_post`, `details: { order_id, post_id }`); yo'lda emas (sotilgan, bekor, yopilgan ...) — 400 «Buyurtma yo'lda emas — qabul qilib bo'lmaydi» (`order_not_receivable`, `details: { order_id, status }`); allaqachon «kutilmoqda» — 200, `already_received_order_ids` da (xato emas, pochta holatidan qat'i nazar). Javobda qo'shimcha: `received_order_ids`, `already_received_order_ids`, `not_received_order_ids`, `remaining_count` (pochtada hamon yo'ldagilar; `null` — qayta tekshiruv yiqildi), `post_status` (`sent` | `received`). Yo'ldagi qolmasa pochta `received` bo'ladi.\n\n" +
      "`scan` siz (eski qoida): tanlanganlar qabul qilinadi, tanlanmagan yo'ldagilar qaytarish so'roviga o'tadi. Sotilgan / to'langan / bekor / yopilgan buyurtma tanlansa — «kutilmoqda» ga qaytarilmaydi (`failures` da).\n\n" +
      '`not_arrived_order_ids` (2026-12-19) berilsa — faqat shular «kelmagan», belgilanmagan qolganlariga tegilmaydi va pochta ochiq qoladi. Javobda `not_received_order_ids`, `already_received` (qayta bosilgan — 200), `post_status`, `remaining_count`. Boshqa xodim shu payt qabul qilyapti — 409 `post_receive_busy`.',
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiBody({ type: ReceivePostScanRequestDto })
  @ApiOkResponse({ type: ReceivePostResponseDto })
  receivePost(
    @Param('id') id: string,
    @Body() dto: ReceivePostScanRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.receive' },
        {
          id,
          dto,
          requester: {
            id: req.user.sub,
            roles: req.user.roles ?? [],
            branch_id: req.user.branch_id ?? null,
          },
        },
      )
      .pipe(
        timeout(POST_BULK_WRITE_TIMEOUT_MS),
        // kH2zZsz3 (tekshiruv #4): javob `data` si — qabul qilingan buyurtma
        // qatorlari (logistics `order.find_by_id` dan XOM). Kuryerga
        // GET /orders/:id bilan AYNI rol proyeksiyasi.
        map((response: unknown) =>
          projectOrderPayloadForRoles(req?.user?.roles, response),
        ),
      );
  }

  @Patch('post/receive/scan/:id')
  // Skan auditi 2026-11-23: har skan shu route'ga — global 60/daq emas, skaner limiti.
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Receive post with scanner (courier)' })
  @ApiParam({ name: 'id', description: 'Post QR token' })
  receivePostWithScan(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.receive_scan' },
        { id, requester: { id: req.user.sub, roles: req.user.roles ?? [] } },
      )
      .pipe(timeout(8000));
  }

  @Patch('post/receive/order/:id')
  // Skan auditi 2026-11-23: har skan shu route'ga — global 60/daq emas, skaner limiti.
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Receive order (courier)' })
  @ApiParam({ name: 'id', description: 'Order ID (id)' })
  receiveOrder(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.post.receive_order' },
        { id, requester: { id: req.user.sub, roles: req.user.roles ?? [] } },
      )
      .pipe(timeout(8000));
  }

  @Post('post/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create canceled post (courier → branch, manager → HQ)',
    description:
      "Tanlangan (`order_ids`) yoki qo'ldagi barcha (`all: true`) bekor buyurtmalar bugungi qaytarish pochtasiga qo'shiladi. Javob 200/201: `data.sent_count`, `data.already_sent_count` (takroriy bosish — xato emas), `data.skipped` [{order_id, reason, message}] — jo'natib bo'lmaydiganlari (`not_found`, `not_cancelled`, `not_with_courier`, `not_in_branch`, `sent_by_other`), `data.failed` — yozilmaganlari (qayta bosish mumkin). Hech biri jo'natilmasa — 400 / 403, `data.reason` va `data.skipped` bilan. Shu xodimning oldingi jo'natishi tugamagan bo'lsa — 409 `canceled_send_busy`.",
  })
  @ApiBody({ type: SendCanceledOrdersRequestDto })
  createCanceledPost(
    @Body() dto: SendCanceledOrdersRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.cancel.create' },
      {
        dto,
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
      POST_BULK_WRITE_TIMEOUT_MS,
      CANCELED_SEND_TIMEOUT_MESSAGE,
    );
  }

  @Post('post/cancel/receive/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Receive canceled post (branch manager or HQ)',
    description:
      "`order_ids` qabul qilinadi, `return_order_ids` (kelmaganlari) — jo'natuvchining oddiy bekor ro'yxatiga qaytadi, qolgani pochtada kutadi. Javob: `order_ids`, `already_received_order_ids`, `failed` [{order_id, reason, message}], `returned_order_ids`, `returned_to` (`COURIER` | `BRANCH` | null), `remaining_order_ids`, `post_status`, `post_closed`. Qayta bosish — 200; boshqa xodim shu payt qabul qilyapti — 409 `canceled_post_busy`.",
  })
  @ApiParam({ name: 'id', description: 'Post ID (id)' })
  @ApiBody({ type: ReceiveCanceledPostRequestDto })
  receiveCanceledPost(
    @Param('id') id: string,
    @Body() dto: ReceiveCanceledPostRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.cancel.receive' },
      {
        id,
        dto,
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
      POST_BULK_WRITE_TIMEOUT_MS,
    );
  }

  // Kuryer «Bu buyurtma kelmagan — qaytarish so'rovi»: yangi pochtadagi hali
  // qabul qilinmagan buyurtma «Qaytarish» ro'yxatiga tushadi (tasdiqlansa —
  // kelgan omboriga qaytadi). Ega talabi 2026-12-04: buyurtma kuryerda
  // «Kutilmoqda» qoladi, rad etilsa kuryer uni sotadi. Doira logistics
  // tomonida (o'z SENT pochtasi).
  // Filial menejeri ham (2026-11-04) — faqat o'z filialiga jo'natilgan SENT
  // o'tkazma pochtasida (courier_id '0'); so'rov HQ «Qaytarish»iga tushadi.
  @Post('post/:postId/orders/:orderId/return-request')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "This order did not arrive — return request. Courier (own SENT post, 2026-12-04): the order stays with the courier as `waiting` + `return_requested` (sellable/cancellable until reviewed; approve takes it back to the warehouse, reject just clears the flag); when no on-the-road order is left the post becomes `received` (`data.post_status`). Repeating the request is idempotent (`data.already_requested`). Branch manager: SENT HQ→branch transfer post addressed to the manager's branch — the order stays on the road with return_requested",
  })
  @ApiParam({
    name: 'postId',
    description:
      "Courier's SENT post ID, or the SENT branch transfer post ID (manager)",
  })
  @ApiParam({ name: 'orderId', description: 'Order ID in that post' })
  requestCourierOrderReturn(
    @Param('postId') postId: string,
    @Param('orderId') orderId: string,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.return_request.create' },
      {
        post_id: postId,
        order_id: orderId,
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
    );
  }

  // CY4FfGex — «Pochta → Rad etilgan → Tezkor qabul»: bekor qilingan,
  // filialda (ega 2026-12-21: yoki kuryerda) turgan buyurtma skanerlansa HQ
  // darhol qabul qiladi (viloyat va qaytish pochtasidan qat'i nazar). Doira
  // logistics tomonida (faqat HQ).
  @Post('post/cancel/hq-receive')
  @HttpCode(200)
  // Ketma-ket skan — skaner limiti (global 60/daq emas).
  @Throttle(SCAN_THROTTLE)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'HQ quick receive of a cancelled order by scan (any region, in a return post or not)',
    description:
      "CY4FfGex (ega so'rovi 2026-12-03) — «Rad etilgan → Tezkor qabul». `qr_token` (yoki qo'lda `order_id`) bo'yicha buyurtma: " +
      "«Bekor · filialda» (status `cancelled`, holder — HQ bo'lmagan filial, pochtasiz) — HQ darhol qabul qiladi (holat `cancelled` qoladi, holder → HQ, tarixda «HQ … filialidan skaner bilan qabul qildi»); " +
      "«Bekor · kuryerda» (status `cancelled`, holder — kuryer; ega 2026-12-21: «kuryer qo'lida bo'lsa ham qabul qilaversin») — xuddi shunday, kuryer bo'shaydi (natija kuryer HQ'ga pochta qilib jo'natib, HQ qabul qilgandek, bir qadamda; tarixda «… kuryerdan skaner bilan qabul qildi (kuryer)»); " +
      "HQ ga atalgan ochiq bekor pochtadagi («Bekor · yo'lda») — o'sha pochtadan HQ qabuli (`POST post/cancel/receive/:id` bilan AYNAN bir xil: pochta soni kamayadi, oxirgisida «Eski pochtalar»). Viloyat/filial tekshirilmaydi. " +
      "Javob 200: `data.result` = `received` | `already_received` (ikkinchi skan — xato emas), `source` (`branch` | `courier` | `post` | null), `from_branch` ({id, name} | null; `courier` da — kuryerning filiali, Bosh ofis kuryeri — null), `from_courier` ({id, name}, faqat `source: courier`; nom topilmasa `name: null`), `post_id`, `post_closed`, `remaining_count`, `order` (skaner uchun yengil ko'rinish, olinmasa — yo'q). " +
      "Rad (hech narsa o'zgarmaydi), `data.reason` + `data.details { order_id, status }`: 400 `order_not_cancelled`, `cancelled_before_pickup` (pochtasiz, marketdan chiqmagan), `cancelled_in_transit_to_branch` (filialga ketayotgan qaytish pochtasida), `order_handed_to_market`, `order_closed`; 409 `cancelled_post_missing` / `hq_cancelled_receive_conflict` / `canceled_post_conflict` (shu orada o'zgardi — qayta skanerlang); 404 — buyurtma topilmadi. " +
      "Kim: superadmin, admin, HQ filialidagi menejer va registrator; boshqa filial xodimi — 403 `hq_scan_receive_hq_only`. Pulga tegilmaydi (bekor buyurtmaning HQ qabulida moliya yozuvi yo'q).",
  })
  @ApiBody({ type: HqScanReceiveCanceledOrderRequestDto })
  async hqScanReceiveCanceledOrder(
    @Body() dto: HqScanReceiveCanceledOrderRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const response: unknown = await this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.cancel.hq_scan_receive' },
      {
        dto: {
          qr_token: dto.qr_token?.trim() || undefined,
          order_id: dto.order_id || undefined,
        },
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
    );
    return this.withHqScanOrderSummary(response);
  }

  /**
   * CY4FfGex — «Tezkor qabul» javobiga skaner ekrani uchun yengil buyurtma
   * (`order.find_by_qr_light`: raqam, market, mijoz, tuman/viloyat, summa).
   * FAQAT qo'shimcha: qidiruv yiqilsa / kechiksa javob o'zgarishsiz — qabul
   * allaqachon bo'lgan.
   */
  private async withHqScanOrderSummary(response: unknown): Promise<unknown> {
    const envelope = response as { data?: Record<string, unknown> } | null;
    const data = envelope?.data;
    const token =
      data && typeof data.qr_code_token === 'string'
        ? data.qr_code_token.trim()
        : '';
    if (!token || !this.orderClient) {
      return response;
    }
    try {
      const light = (await firstValueFrom(
        this.orderClient
          .send({ cmd: 'order.find_by_qr_light' }, { token })
          .pipe(timeout(3000)),
      )) as { data?: unknown } | null;
      if (light?.data && typeof light.data === 'object') {
        return { ...envelope, data: { ...data, order: light.data } };
      }
    } catch {
      // Yengil ko'rinish — ixtiyoriy; qabul natijasi baribir qaytadi.
    }
    return response;
  }

  // HQ «Filialga qaytarish»: filialdan kelgan bekor pochtaning tanlangan
  // buyurtmalari jo'natgan filialga qaytadi, qolganlari pochtada qoladi.
  // Doira logistics tomonida (faqat HQ ga kelgan pochta, HQ xodimi).
  @Post('post/cancel/return/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Return selected canceled orders to the sender branch (HQ only); the rest stays in the post',
  })
  @ApiParam({ name: 'id', description: 'Canceled post ID (id)' })
  @ApiBody({ type: ReturnCanceledOrdersRequestDto })
  returnCanceledOrdersToSender(
    @Param('id') id: string,
    @Body() dto: ReturnCanceledOrdersRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.cancel.return' },
      {
        id,
        dto,
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
      POST_BULK_WRITE_TIMEOUT_MS,
    );
  }

  // Pochta → Qaytarish. MANAGER ham kiradi — doira logistics tomonida:
  // menejer/registrator faqat o'z filiali kuryerlarini, superadmin/admin va HQ
  // registratori HQ kuryerlarini ko'radi va ko'rib chiqadi. `branch_id` JWT
  // dan uzatiladi (resolveScopedBranchId birinchi uni oladi).
  @Get('post/return-requests/list')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'List courier return requests grouped by courier (SA/admin/HQ registrator: HQ couriers; manager/registrator: own-branch couriers)',
  })
  @ApiOkResponse({
    description:
      "`data.groups[].orders[]` — qaytariladigan buyurtma qatorlari. T9 (HJ5sLHiz): har qatorda `order_number` («EL-…») va `items[].product: {id, name} | null`. HQ doirasida filial o'tkazmasi so'rovlari (menejer «kelmagan» degan / qisman qabulda qolgan) alohida guruhda: `{ courier: null, courier_id: null, source: 'branch_transfer', branch_id }`. 2026-12-04: kuryer so'rovlari `status: waiting` (kuryerda «Kutilmoqda», sotilishi mumkin); eski qatorlar — `on the road`. Kuryer sotgan / bekor qilgan buyurtma ro'yxatdan chiqadi.",
  })
  async getReturnRequests(@Req() req: { user: JwtUser }) {
    const response = (await this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.return_requests' },
      {
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
    )) as ReturnRequestsResponse;
    // T7 (B3): menejerga market va operator telefonlarisiz; D5NxxpJW: market
    // tarifisiz.
    return projectOrderPayloadForRoles(
      req.user.roles,
      await this.enrichReturnRequestsResponse(response),
    );
  }

  @Post('post/return-requests/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Approve return requests: courier rows go back to the custody stock — branch scope (manager/registrator): `waiting` in the branch stock, no courier, no post (re-assign via /dispatch); HQ scope (SA/admin/HQ registrator, 2026-12-12): `received` in the service region's new post (Yangi pochtalar), ready to send to a courier again (a row whose region can't be resolved stays `waiting`, no post). HQ→branch transfer rows (HQ scope) go back to HQ as received in the region's new post, ready to dispatch again. Rows changed meanwhile are skipped (skipped_order_ids); 200 with already_processed: true if all were (2026-12-19). 2026-12-04: courier rows are `waiting` with the courier — a row the courier sold / cancelled meanwhile is skipped (never taken back, money untouched)",
  })
  @ApiBody({ type: ReturnRequestsActionRequestDto })
  approveReturnRequests(
    @Body() dto: ReturnRequestsActionRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.return_requests.approve' },
      {
        dto,
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
      POST_BULK_WRITE_TIMEOUT_MS,
    );
  }

  @Post('post/return-requests/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Reject return requests: courier rows stay with the courier (2026-12-04: as `waiting` — the courier can sell/cancel them), transfer rows stay in the transfer post (same scope as approve). Rows changed meanwhile are skipped (skipped_order_ids); 200 with already_processed: true if all were (2026-12-19)',
  })
  @ApiBody({ type: ReturnRequestsActionRequestDto })
  rejectReturnRequests(
    @Body() dto: ReturnRequestsActionRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.post.return_requests.reject' },
      {
        dto,
        requester: {
          id: req.user.sub,
          roles: req.user.roles ?? [],
          branch_id: req.user.branch_id ?? null,
        },
      },
      POST_BULK_WRITE_TIMEOUT_MS,
    );
  }

  // ---------- Region ----------
  // (OfRSoRUX / N11) MARKET_OPERATOR — qo'lda buyurtma formasi uchun.
  @Get('region')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.COURIER,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get all regions',
    description:
      'Tumanlardagi `assignment_*` (D1) maydonlari faqat SUPERADMIN/ADMIN ga qaytadi — boshqa rollarga kesiladi.',
  })
  @ApiOkResponse({ description: 'Region list' })
  async getAllRegions(@Req() req: { user: JwtUser }) {
    return projectDistrictReviewFields(
      await this.sendLogisticsWithTimeout(
        { cmd: 'logistics.region.find_all' },
        {},
      ),
      req.user?.roles,
    );
  }

  // RBAC-14 — MARKET YO'Q: tashqi marketga kompaniya daromadi (hudud
  // bo'yicha) ko'rinmasin. (uherIk8r) COURIER — 403: kuryer butun kompaniya
  // tushumini ko'rmaydi, o'z viloyati uchun GET /region/my/district-stats.
  // Kuryer @Roles'da faqat O'TISH DAVRI uchun qoldirilgan: 403 handler'da
  // (`assertCourierRegionStatsCompat`), env REGION_STATS_COURIER_COMPAT=true
  // bo'lsa frontend yangi endpointga o'tguncha kuryer FAQAT o'z viloyatini
  // oladi (doira logistics'da). Frontend o'tgach flag va COURIER olib
  // tashlansin. Qolgan rollar uchun doira SERVERDA (`resolveRegionStatsScope`):
  // admin/superadmin — hammasi, filial xodimi (HQ ham) — faqat o'z viloyati.
  // (iOnGbEqi, ega LG-S3/LG-S1) LOGIST — FAQAT o'ziga biriktirilgan viloyatlar
  // (regions.logist_id = me), `revenue`/`totalRevenue` (pul) YO'Q; viloyat
  // biriktirilmagan logist — bo'sh `regions: []`.
  @Get('region/stats/all')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.LOGIST,
    RoleEnum.COURIER,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get all region stats',
    description:
      "iOnGbEqi — LOGIST: faqat o'ziga biriktirilgan viloyatlar (regions.logist_id = me) qatorlari, `revenue` va `summary.totalRevenue` kalitlarisiz; biriktirilmagan — `regions: []`. activeCouriers/totalOrders/deliveredOrders/cancelledOrders qoladi.",
  })
  @ApiQuery({
    name: 'startDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD or ISO date-time',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD or ISO date-time',
  })
  getAllRegionStats(
    @Req() req: { user: JwtUser },
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    this.assertCourierRegionStatsCompat(req.user);
    return this.logisticsClient
      .send(
        { cmd: 'logistics.region.stats_all' },
        { startDate, endDate, requester: this.regionStatsRequester(req) },
      )
      .pipe(
        timeout(8000),
        // iOnGbEqi: himoya qatlami — logistga pul kaliti chiqmaydi.
        map((response: unknown) =>
          projectLogistPayload(req.user?.roles, response),
        ),
      );
  }

  /**
   * uherIk8r — kuryer (boshqa xodim roli bo'lmasa) GET /region/stats/all da
   * 403 oladi. O'tish davri: REGION_STATS_COURIER_COMPAT=true — eski frontend
   * kuryer /regions sahifasi ishlashi uchun so'rov o'tadi, logistics esa
   * kuryerga FAQAT o'z viloyatini qaytaradi (butun kompaniya tushumi sizmaydi).
   */
  private assertCourierRegionStatsCompat(user: JwtUser) {
    const roles = (user?.roles ?? []).map((role) =>
      String(role ?? '').toLowerCase(),
    );
    const staffRoles: string[] = [
      RoleEnum.ADMIN,
      RoleEnum.SUPERADMIN,
      RoleEnum.MANAGER,
      RoleEnum.REGISTRATOR,
      RoleEnum.LOGIST,
    ];
    const courierOnly =
      roles.includes(RoleEnum.COURIER) &&
      !roles.some((role) => staffRoles.includes(role));
    if (
      courierOnly &&
      String(process.env.REGION_STATS_COURIER_COMPAT ?? '')
        .trim()
        .toLowerCase() !== 'true'
    ) {
      throw new ForbiddenException(
        'Kuryer uchun hudud statistikasi: GET /region/my/district-stats',
      );
    }
  }

  // uherIk8r — so'rovchi logistics'ga uzatiladi (viloyat doirasi serverda).
  private regionStatsRequester(req: { user: JwtUser }) {
    return {
      id: req.user.sub,
      roles: req.user.roles ?? [],
      branch_id: req.user.branch_id ?? null,
    };
  }

  // uherIk8r — kuryer/menejer o'z viloyati statistikasi (tumanlar kesimida;
  // BeePost `region/my/district-stats` analogi). Viloyat tokendagi
  // foydalanuvchidan serverda aniqlanadi; query'dagi region_id/courier_id
  // QABUL QILINMAYDI. Boshqa viloyat nomi javobda bo'lmaydi.
  @Get('region/my/district-stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.COURIER, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "O'z viloyatim statistikasi (kuryer / menejer, tumanlar kesimida)",
    description:
      'aLx7Di99: region — from the token (courier: users.region_id, manager: branch region). Numbers are computed over ' +
      "EXACTLY the requester's /orders «Barchasi» list (same order-service query, same date filter): courier — " +
      'GET /orders/courier/orders without status (orders in my posts, i.e. posts.courier_id = me; statuses created / new / ' +
      'received / on the road are not listed); manager — GET /orders without status (branch_id / holder_branch_id / ' +
      'home_branch_id = own branch). `summary.*` — the WHOLE list (`summary.totalOrders` = list `total`); `districts[]` — ' +
      'the part of it in the districts of the region; `summary.outsideDistrictsOrders` — list orders not in any district of ' +
      'the region (no region/district, or another region): Σ districts[].totalOrders + outsideDistrictsOrders = ' +
      'summary.totalOrders. Response `data.scope`: ' +
      '`{ type: "courier", courier_id }` | `{ type: "branch", branch_id, branch_name }` (heading: branch / «sizga tegishli»). ' +
      'No region / no branch — 200 with `{ region: null, summary: null, districts: [] }`.',
  })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'Viloyat tumanlari statistikasi',
        data: {
          region: { id: '5', name: 'Andijon viloyati', satoCode: '1703' },
          scope: {
            type: 'branch',
            branch_id: '7',
            branch_name: 'Andijon filiali',
          },
          summary: {
            totalOrders: 3,
            deliveredOrders: 1,
            cancelledOrders: 1,
            pendingOrders: 1,
            totalRevenue: 30000,
            successRate: 33,
            districtsCount: 2,
            outsideDistrictsOrders: 0,
          },
          districts: [
            {
              id: '501',
              name: 'Asaka',
              satoCode: '1703202',
              totalOrders: 1,
              deliveredOrders: 1,
              cancelledOrders: 0,
              pendingOrders: 0,
              totalRevenue: 30000,
              successRate: 100,
              couriersCount: 1,
            },
          ],
        },
      },
    },
  })
  @ApiQuery({
    name: 'startDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD or ISO date-time',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD or ISO date-time',
  })
  getMyRegionDistrictStats(
    @Req() req: { user: JwtUser },
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.region.my_district_stats' },
        { startDate, endDate, requester: this.regionStatsRequester(req) },
      )
      .pipe(timeout(8000));
  }

  // RBAC-14 — MARKET va COURIER YO'Q: bu javobda HAR BIR kuryerning ismi,
  // telefoni va daromadi bor. Frontend kuryer uchun bu endpointni chaqirmaydi
  // (dashboard hudud kartasi va /regions sahifasining batafsil so'rovi kuryer
  // uchun o'chiq), market paneli esa umuman chaqirmaydi. (dzyVftBx) LOGIST —
  // ichki xodim, viloyat bo'yicha kuryerlar ishini nazorat qiladi (BeePost:
  // stats/:id ADMIN, SUPERADMIN, LOGIST). (uherIk8r) HQ'dan tashqari filial
  // menejeri/registratori boshqa viloyat id'si bilan → 403 (servisda).
  // (iOnGbEqi) LOGIST — faqat o'z viloyati (boshqasi 403), totalRevenue yo'q.
  @Get('region/stats/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get region detailed stats by id',
    description:
      "iOnGbEqi — LOGIST: faqat o'ziga biriktirilgan viloyat (boshqasi — 403); `summary.totalRevenue`, `couriers[].totalRevenue`, `districts[].totalRevenue` kalitlari yo'q.",
  })
  @ApiParam({ name: 'id', description: 'Region ID (id)' })
  @ApiQuery({
    name: 'startDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD or ISO date-time',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    type: String,
    description: 'YYYY-MM-DD or ISO date-time',
  })
  getRegionStatsById(
    @Req() req: { user: JwtUser },
    @Param('id') id: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.region.stats_by_id' },
        {
          id,
          startDate,
          endDate,
          requester: this.regionStatsRequester(req),
        },
      )
      .pipe(
        timeout(8000),
        // iOnGbEqi: himoya qatlami — logistga pul kaliti chiqmaydi.
        map((response: unknown) =>
          projectLogistPayload(req.user?.roles, response),
        ),
      );
  }

  @Post('region')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create region' })
  @ApiBody({ type: CreateRegionRequestDto })
  @ApiCreatedResponse({ description: 'Region created' })
  createRegion(@Body() dto: CreateRegionRequestDto) {
    return this.logisticsClient
      .send({ cmd: 'logistics.region.create' }, { dto })
      .pipe(timeout(8000));
  }

  // (dzyVftBx) Statik yo'l — `region/:id` dan OLDIN. BeePost
  // `bulkAssignLogist`: `region_ids` dagi viloyatlar logistga o'tadi, uning
  // boshqa viloyatlaridan u olib tashlanadi. Logist identity'da faol LOGIST
  // ekanini logistics tekshiradi (404/400/503).
  @Post('region/logist/bulk')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Bulk-assign a logist to regions (others of this logist are unassigned)',
  })
  @ApiBody({ type: BulkAssignRegionLogistRequestDto })
  @ApiOkResponse({ description: 'Logist regions replaced' })
  bulkAssignRegionLogist(
    @Body() dto: BulkAssignRegionLogistRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.region.bulk_assign_logist' },
      {
        logist_id: dto.logist_id,
        region_ids: dto.region_ids,
        requester: { id: req.user.sub, roles: req.user.roles ?? [] },
      },
    );
  }

  // D1 — statik yo'llar `region/:id` dan OLDIN.
  @Get('region/district-coverage')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Tuman qamrovi ogohlantirishi (D1)',
    description:
      "«Hududlar» sahifasi ogohlantirishi. Javob `data`: `{ missing_official: [{ sato_code, name, region: { id, name, sato_code } }], review_required: [{ district_id, name, region: { id, name, sato_code }, service_region: { id, name, sato_code }, sato_code, kind: 'city'|'tuman'|null, serving_branch: { id, name } | null, region_branches: [{ id, name }], reason: 'auto_assigned_D1'|'no_branch_found', flagged_at }], checked_at }`. " +
      '`missing_official` — rasmiy SOATO ro‘yxatida bor, bazada (o‘chirilmagan) qatori yo‘q birliklar. `review_required` — seed qo‘shib viloyatga AVTOMATIK biriktirgan va ops hali tasdiqlamagan tumanlar. ' +
      '`region` — geografik viloyat (`region_id`), `service_region` — buyurtmani yo‘naltiradigan XIZMAT viloyati (`assigned_region ?? region_id`). ' +
      '`serving_branch` VILOYAT qoidasidan (district-coverage.ts, `isOrderServedByBranch`) CHAQIRUV paytida hisoblanadi: `region_branches` — xizmat viloyatidagi faol REGIONAL/HYBRID filiallar (id o‘sish tartibida; ularning HAR BIRI tuman buyurtmalarini ko‘radi), `serving_branch` — ulardan biri (eski `serving_branch_id` ro‘yxatda bo‘lsa o‘sha, aks holda eng kichik id). `reason: no_branch_found` va `serving_branch: null` — FAQAT xizmat viloyatida faol filial yo‘q bo‘lsa (buyurtmani faqat HQ ko‘radi). ' +
      'Filial xizmati javob bermasa — 503 (qamrov tekshiruvlari bilan bir xil; «filial yo‘q» deb ko‘rsatilmaydi). Belgini `POST /region/district/:id/confirm-assignment`, `PATCH /district/:id` (viloyat o‘zgarsa) yoki `PUT /branches/:id/districts` tushiradi; filial o‘chirilishi/nofaol qilinishi (`clear_serving_branch`) belgini TUSHIRMAYDI. Faqat SUPERADMIN/ADMIN.',
  })
  @ApiOkResponse({ description: 'Coverage review' })
  getDistrictCoverageReview(@Req() req: { user: JwtUser }) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.district.coverage_review' },
      { requester: { id: req.user.sub, roles: req.user.roles ?? [] } },
    );
  }

  @Post('region/district/:id/confirm-assignment')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Avtomatik filial biriktirishini tasdiqlash (D1)',
    description:
      'Tumanning `assignment_review_required` belgisini tushiradi (audit yoziladi). IDEMPOTENT: belgi yo‘q bo‘lsa ham 200; parallel tasdiq yoki qayta biriktirish bilan poygada faqat yutgan so‘rov audit yozadi, qolgani saqlangan `confirmed_by`/`confirmed_at` ni qaytaradi. Javob `data`: `{ district_id, assignment_review_required: false, confirmed_by, confirmed_at }` (hech qachon tasdiqlanmagan va belgisiz tuman — `confirmed_by`/`confirmed_at` `null`). Tuman yo‘q — 404. Faqat SUPERADMIN/ADMIN.',
  })
  @ApiParam({ name: 'id', description: 'District ID (bigint string)' })
  @ApiOkResponse({ description: 'Assignment confirmed' })
  confirmDistrictAssignment(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.district.confirm_assignment' },
      {
        district_id: id,
        requester: { id: req.user.sub, roles: req.user.roles ?? [] },
      },
    );
  }

  @Get('region/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // (OfRSoRUX / N11, MO-7) MARKET_OPERATOR — buyurtmani qo'lda yaratishda viloyat tumanlari (faqat o'qish; MARKET
  // rolida allaqachon ochiq). PATCH/DELETE region/:id ga tegilmagan.
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.COURIER,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get region by id',
    description:
      'Tumanlardagi `assignment_*` (D1) maydonlari faqat SUPERADMIN/ADMIN ga qaytadi — boshqa rollarga kesiladi.',
  })
  @ApiParam({ name: 'id', description: 'Region ID (id)' })
  async getRegionById(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    return projectDistrictReviewFields(
      await this.sendLogisticsWithTimeout(
        { cmd: 'logistics.region.find_by_id' },
        { id },
      ),
      req.user?.roles,
    );
  }

  @Patch('region/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update region' })
  @ApiParam({ name: 'id', description: 'Region ID (id)' })
  @ApiBody({ type: UpdateRegionRequestDto })
  updateRegion(@Param('id') id: string, @Body() dto: UpdateRegionRequestDto) {
    return this.logisticsClient
      .send({ cmd: 'logistics.region.update' }, { id, dto })
      .pipe(timeout(8000));
  }

  // (dzyVftBx) Bitta viloyatga logist biriktirish; `logist_id: null` —
  // olib tashlash (BeePost `assignLogist`).
  @Patch('region/:id/logist')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Assign (or remove with null) a region logist' })
  @ApiParam({ name: 'id', description: 'Region ID (id)' })
  @ApiBody({ type: AssignRegionLogistRequestDto })
  @ApiOkResponse({ description: 'Region logist updated' })
  assignRegionLogist(
    @Param('id') id: string,
    @Body() dto: AssignRegionLogistRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.sendLogisticsWithTimeout(
      { cmd: 'logistics.region.assign_logist' },
      {
        id,
        logist_id: dto.logist_id,
        requester: { id: req.user.sub, roles: req.user.roles ?? [] },
      },
    );
  }

  @Delete('region/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete region' })
  @ApiParam({ name: 'id', description: 'Region ID (id)' })
  deleteRegion(@Param('id') id: string) {
    return this.logisticsClient
      .send({ cmd: 'logistics.region.delete' }, { id })
      .pipe(timeout(15000));
  }

  // ---------- District ----------
  // (OfRSoRUX / N11) MARKET_OPERATOR — qo'lda buyurtma formasi uchun.
  @Get('district')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET,
    RoleEnum.COURIER,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get all districts',
    description:
      '`assignment_review_required`, `assignment_review_reason`, `assignment_flagged_at`, `assignment_confirmed_by`, `assignment_confirmed_at` (D1) — faqat SUPERADMIN/ADMIN ga; boshqa rollarga bu maydonlar qaytmaydi.',
  })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiOkResponse({ description: 'District list' })
  async getAll(
    @Req() req: { user: JwtUser },
    @Query('region_id') region_id?: string,
  ) {
    return projectDistrictReviewFields(
      await this.sendLogisticsWithTimeout(
        { cmd: 'logistics.district.find_all' },
        { region_id },
      ),
      req.user?.roles,
    );
  }

  @Post('district')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create district',
    description:
      '`sato_code` MAJBURIY: aniq 7 raqam (bo‘sh joylar kesiladi; bo‘sh/yo‘q yoki 7 raqam emas — 400). ' +
      "Viloyatning SOATO kodi bo'lsa, tuman kodi shu bilan boshlanishi shart (aks holda 400, `data.reason = region_prefix_mismatch`, `data.details.expected_prefix`). " +
      "Kod tizimda takrorlanmaydi: boshqa tumanda yoki viloyatda bo'lsa — 409. Rasmiy SOATO ro'yxatida bo'lishi shart emas (yangi tumanlar).",
  })
  @ApiBody({ type: CreateDistrictRequestDto })
  create(@Body() dto: CreateDistrictRequestDto) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.create' }, { dto })
      .pipe(timeout(8000));
  }

  @Get('district/sato-official/:regionId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Region's official SATO district list",
    description:
      'District create form: official SOATO districts of the region with their 7-digit codes. `taken_by` is set when the code is already used by a district or region (it cannot be added again). Empty `items` when the region is not in the official list.',
  })
  @ApiParam({ name: 'regionId', description: 'Region id' })
  listOfficialDistrictSatoCodes(@Param('regionId') regionId: string) {
    return this.logisticsClient
      .send(
        { cmd: 'logistics.district.sato_official' },
        { region_id: regionId },
      )
      .pipe(timeout(8000));
  }

  @Get('district/sato/:satoCode')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.COURIER,
    RoleEnum.MARKET,
    RoleEnum.REGISTRATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get district by sato_code',
    description:
      '`assignment_*` (D1) maydonlari faqat SUPERADMIN/ADMIN ga qaytadi.',
  })
  @ApiParam({ name: 'satoCode', description: 'District SATO code' })
  getDistrictBySato(
    @Param('satoCode') satoCode: string,
    @Req() req: { user: JwtUser },
  ) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.find_by_sato' }, { sato_code: satoCode })
      .pipe(
        timeout(8000),
        map((res: unknown) =>
          projectDistrictReviewFields(res, req.user?.roles),
        ),
      );
  }

  @Get('district/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // (OfRSoRUX / N11, MO-7) MARKET_OPERATOR — mijoz taklifidagi tuman nomi va viloyatni to'ldirish (faqat o'qish).
  @Roles(
    RoleEnum.ADMIN,
    RoleEnum.SUPERADMIN,
    RoleEnum.MANAGER,
    RoleEnum.COURIER,
    RoleEnum.MARKET,
    RoleEnum.REGISTRATOR,
    RoleEnum.MARKET_OPERATOR,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get district by id',
    description:
      '`assignment_*` (D1) maydonlari faqat SUPERADMIN/ADMIN ga qaytadi.',
  })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  getById(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.find_by_id' }, { id })
      .pipe(
        timeout(8000),
        map((res: unknown) =>
          projectDistrictReviewFields(res, req.user?.roles),
        ),
      );
  }

  // LC-08 / RBAC-06 — tumanni boshqa hududga biriktirish HQ intake'da
  // buyurtmalar tushadigan hudud pochtasini butun kompaniya bo'yicha
  // o'zgartiradi. Avval COURIER va MARKET ham ruxsat etilgan edi (nusxa
  // xatosi); endi faqat admin/superadmin — district/name va district/sato
  // bilan bir xil. So'rovchi logistics'ga uzatiladi: u ham rolni tekshiradi
  // va activity log'ga kim o'zgartirganini yozadi.
  @Patch('district/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Assign district to another region',
    description:
      "Ega qarori: ko'chirish paytida ESKI filialda, uning kuryerida yoki eski filialga yo'lda (HQ pochtasi / SENT partiya) turgan ochiq buyurtmalar eski filialda tugaydi — eski filial ularni o'z kuryeriga bera oladi (kuryer qaytargandan keyin ham, bekor/sotilgan buyurtma WAITING ga qaytarilsa ham). Ko'chirishdan keyin kelganlari faqat yangi filialga. " +
      "Viloyat o'zgarsa javob `data.coverage_exemptions: { created, by_branch: [{ branch_id, count }] }` — nechta buyurtma qaysi eski filialda tugashi. Tuman buyurtmalarini tekshirib bo'lmasa — 503, tuman o'zgarmaydi. " +
      "D1: tuman «tekshirilmagan» (`assignment_review_required: true`) bo'lsa, viloyat o'zgarishi bilan belgi SHU saqlashda tushadi (`assignment_confirmed_by/at` — so'rovchi; audit `cleared_by_region_move`). " +
      "Prod 2026-12-06: xizmat viloyati o'zgarsa HQ'ning eski viloyat YANGI pochtasidagi shu tuman buyurtmalari (qabul qilingan, kuryer/partiyada emas) SUKUT BO'YICHA yangi viloyat YANGI pochtasiga ko'chadi — natija `data.rehome`, xato bo'lsa `data.rehome_error` (tuman baribir saqlangan). `rehome_open_orders: false` — ko'chirmaslik. " +
      "Ko'chmay qolganlarini «Yangi pochtalar» (`GET /post/new`) ochilganda fonda o'zi ko'chiradi.",
  })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  @ApiBody({ type: UpdateDistrictRequestDto })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDistrictRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    // Viloyat o'zgarsa logistics avval tumanning ochiq buyurtmalarini
    // order-service'dan sahifalab o'qiydi (eski filialda tugaydiganlarga
    // imtiyoz), `rehome_open_orders: true` da esa har buyurtma uchun alohida
    // order.update — ikkalasi uchun ham 30 s.
    return this.logisticsClient
      .send(
        { cmd: 'logistics.district.update' },
        {
          id,
          dto,
          requester: { id: req.user.sub, roles: req.user.roles ?? [] },
        },
      )
      .pipe(timeout(30000));
  }

  // Tuman boshqa viloyatga o'tkazilgach HQ'ning eski viloyat YANGI
  // pochtasida qolgan buyurtmalar hech qaysi filialga jo'natilmaydi (qamrov
  // tekshiruvi + LC-09). Bu amal ularni tumanning xizmat viloyati pochtasiga
  // ko'chiradi (PATCH district/:id dagi `rehome_open_orders: true` bilan bir
  // xil mantiq). Rolni logistics ham tekshiradi (403). Uch bo'lakli yo'l —
  // district/:id va district/sato-match/apply bilan to'qnashmaydi.
  @Post('district/:id/rehome-open-orders')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Tumanning ochiq HQ buyurtmalarini xizmat viloyati pochtasiga ko'chirish",
    description:
      "HQ'dagi hali jo'natilmagan, boshqa viloyat YANGI pochtasida qolgan shu tuman buyurtmalarini tumanning xizmat viloyati " +
      "(`assigned_region ?? region_id`) YANGI pochtasiga ko'chiradi. Buyurtma viloyati (`region_id`) O'ZGARMAYDI — faqat pochta a'zoligi ko'chadi. " +
      "Kerak bo'ladigan holat: tuman boshqa viloyatga o'tkazilgan (`PATCH /district/:id`), uning buyurtmalari esa eski viloyat pochtasida qolib, " +
      "jo'natishda 409 `district_not_served_by_branch` beryapti. `PATCH /district/:id` da `rehome_open_orders: true` — xuddi shu amal (natija `data.rehome`). " +
      "Tana yo'q. Faqat SUPERADMIN/ADMIN (boshqasi — 403); `id` raqam emas — 400. " +
      "Javob `data`: `district_id`; `target_region_id` — tumanning xizmat viloyati; `moved` — ko'chirilganlar soni; `order_ids[]` — ko'chirilgan buyurtmalar; " +
      "`from_post_ids[]` — buyurtmalar olingan pochtalar; `to_post_id` — qabul qilgan YANGI pochta (ko'chadigani bo'lmasa — null); " +
      "`skipped[]` `{ order_id, reason }` — ko'chirilmagan buyurtmalar va sababi.",
  })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  @ApiOkResponse({
    schema: {
      example: {
        statusCode: 200,
        message: 'success',
        data: {
          district_id: '1401',
          target_region_id: '9',
          moved: 2,
          order_ids: ['1001', '1002'],
          from_post_ids: ['900'],
          to_post_id: '905',
          skipped: [],
        },
      },
    },
  })
  rehomeDistrictOpenOrders(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
  ) {
    // Bir nechta ketma-ket RPC (buyurtmalarni topish, pochta tanlash,
    // ko'chirish) — oddiy 8 s yetmasligi mumkin.
    return this.logisticsClient
      .send(
        { cmd: 'logistics.district.rehome_open_orders' },
        {
          id,
          requester: { id: req.user.sub, roles: req.user.roles ?? [] },
        },
      )
      .pipe(timeout(30000));
  }

  @Patch('district/name/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update district name' })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  @ApiBody({ type: UpdateDistrictNameRequestDto })
  updateName(
    @Param('id') id: string,
    @Body() dto: UpdateDistrictNameRequestDto,
  ) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.update_name' }, { id, dto })
      .pipe(timeout(8000));
  }

  @Patch('district/sato/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Update district sato_code',
    description:
      '`sato_code` — aniq 7 raqam (bo‘sh joylar kesiladi; aks holda 400). ' +
      "Tumanning GEOGRAFIK viloyati (`region_id`, `assigned_region` emas) SOATO kodi bo'lsa, kod shu bilan boshlanishi shart (aks holda 400, `data.reason = region_prefix_mismatch`). " +
      "Kod boshqa tumanda yoki viloyatda bo'lsa — 409 (tumanning o'z kodi hisobga olinmaydi).",
  })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  @ApiBody({ type: UpdateDistrictSatoCodeRequestDto })
  updateDistrictSato(
    @Param('id') id: string,
    @Body() dto: UpdateDistrictSatoCodeRequestDto,
  ) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.update_sato' }, { id, dto })
      .pipe(timeout(8000));
  }

  @Get('district/sato-match/preview')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Preview district sato_code matching' })
  previewDistrictSatoMatch() {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.sato_match_preview' }, {})
      .pipe(timeout(8000));
  }

  @Post('district/sato-match/apply')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Apply matched district sato_codes',
    description:
      "SlMjauWC (N5): kod faqat tumanning O'Z viloyatidan (viloyat SATO prefiksi bilan) va hali hech bir o'chirilmagan tumanda bo'lmagan bo'lsa yoziladi; boshqa viloyatlar bo'yicha fallback yo'q. " +
      'Javob: `applied[]`, `appliedCount`, `skipped[]` ({id, name, sato_code, reason: code_taken | region_prefix_mismatch | not_found}), ' +
      '`unmatched[]` (tumanlarda `reason`: region_not_found | not_found_in_region | code_taken | ambiguous), `duplicates`, `stats`. ' +
      "`districts.sato_code` — qisman UNIQUE (o'chirilmagan, bo'sh emas); POST/PATCH dagi takroriy kod — 409.",
  })
  applyDistrictSatoMatch() {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.sato_match_apply' }, {})
      .pipe(timeout(8000));
  }

  /**
   * Is1zvHN7 — o'chirish/birlashtirish oynasi uchun: tumanga bog'langan
   * tirik buyurtma/foydalanuvchi/filial soni (DELETE himoyasi bilan bir xil).
   */
  @Get('district/:id/usage')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Tumanga bog'langan buyurtma/foydalanuvchi/filial soni (Is1zvHN7)",
    description:
      "`data`: `{ orders, users, branches }` — faqat O'CHIRILMAGAN yozuvlar, `DELETE /district/:id` 400 javobidagi `data.usage` bilan bir xil sanoq. " +
      "Hammasi 0 bo'lsa tumanni o'chirsa bo'ladi. 400 — id raqam emas; 404 — tuman yo'q; 503 — order/identity/branch servislaridan biri javob bermadi (sonlar taxmin qilinmaydi).",
  })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  @ApiOkResponse({ type: DistrictUsageResponseDto })
  getDistrictUsage(@Param('id', ParseBigintIdPipe) id: string) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.usage' }, { id })
      .pipe(timeout(15000));
  }

  @Delete('district/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Delete district — buyurtma/foydalanuvchi/filial bog'langan bo'lsa 400 (oNAE3LW9)",
  })
  @ApiParam({ name: 'id', description: 'District ID (id)' })
  @ApiBadRequestResponse({
    type: DistrictInUseErrorResponseDto,
    description:
      "AF0fvJbw: `data.reason = 'district_in_use'`, `data.usage` — bog'langan tirik yozuvlar soni",
  })
  deleteDistrict(@Param('id') id: string) {
    return this.logisticsClient
      .send({ cmd: 'logistics.district.delete' }, { id })
      .pipe(timeout(15000));
  }

  @Post('district/:id/merge')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.ADMIN, RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Tumanni boshqasiga birlashtirish: buyurtma, foydalanuvchi va filiallar ko'chadi, tuman o'chadi (oNAE3LW9)",
    description:
      "Ko'chirishdan OLDIN B dagi sonlar olinadi; keyin A da 0 qolgani va B = eski B + ko'chirilgan ekani tasdiqlanadi. " +
      "Biror bosqich yiqilsa yoki sonlar mos kelmasa — ko'chirilganlar AYNAN o'sha ID'lar bo'yicha A ga qaytariladi, A o'chirilmaydi: " +
      '409 (tekshiruv mos kelmadi / servis rad etdi) yoki 503 (servis javob bermadi). ' +
      "Kompensatsiyaning o'zi yiqilsa — xato matnida qaysi ID'lar qaysi tumanda qolgani yoziladi (to'liq ro'yxat — activity log, " +
      'District #id, action `district.merge_compensation_failed`). ' +
      "200 javobi: `moved` {orders, users, branches} (jami), `moved_live` (faqat tiriklar — «Ko'chirildi», vsmpTweI), `target_before`, `target_after`.",
  })
  @ApiOkResponse({ type: DistrictMergeResponseDto })
  @ApiParam({ name: 'id', description: "O'chiriladigan tuman ID" })
  @ApiBody({ type: MergeDistrictRequestDto })
  @ApiConflictResponse({
    type: DistrictMergeErrorResponseDto,
    description:
      'tf324cXN: 409 (va 503 — xuddi shu shakl) — `data.reason` / `data.details.reason`: ' +
      '`count_mismatch` (`details.mismatches`), `remote_refused`, `timeout` (`details.timeout_ms`), ' +
      '`invalid_response`, `delete_failed`; `details.kind` — qadam (orders/users/branches). ' +
      'Z1c1sNPT: `details.rolled_back_orders` / `rolled_back_users` / `rolled_back_branches` — A ga qaytarilgan sonlar; ' +
      '`manual_fix: true` da `details.stranded_order_ids` — qaytmagan buyurtmalarning birinchi ≤10 ta ID si.',
  })
  mergeDistrict(@Param('id') id: string, @Body() dto: MergeDistrictRequestDto) {
    // Uch servis bo'ylab ko'chirish + qayta sanash, yiqilsa kompensatsiya
    // (har bosqich 15 s gacha) — eng yomon holat ~110 s.
    return this.logisticsClient
      .send(
        { cmd: 'logistics.district.merge' },
        { id, target_district_id: dto.target_district_id },
      )
      .pipe(timeout(120000));
  }
}
