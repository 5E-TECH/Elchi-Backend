import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  Roles as RoleEnum,
  WAREHOUSE_ERROR_CODES,
  WAREHOUSE_RPC,
} from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import {
  OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
  pickOperatorMarket,
  resolveOperatorMarketScope,
  type OperatorMarketScope,
} from './auth/market-operator-market';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { SCAN_THROTTLE } from './auth/scan-throttle';
import {
  CreateWarehouseRequestDto,
  MarketWarehouseStockResponseDto,
  UpdateMarketWarehouseOrderRequestDto,
  UpdateWarehouseRequestDto,
  WarehouseAvailabilityResponseDto,
  WarehouseDetailDto,
  WarehouseInventoryRequestDto,
  WarehouseInventoryResponseDto,
  WarehouseListResponseDto,
  WarehouseLookupResponseDto,
  WarehouseMovementListResponseDto,
  WarehouseRemoveProductRequestDto,
  WarehouseRemoveProductResponseDto,
  WarehouseResolveSourceRequestDto,
  WarehouseResolveSourceResponseDto,
  WarehouseStatusRequestDto,
  WarehouseStockInRequestDto,
  WarehouseStockInResponseDto,
  WarehouseStockListResponseDto,
  WarehouseThresholdRequestDto,
  WarehouseThresholdResponseDto,
} from './dto/warehouse.swagger.dto';
import {
  buildWarehouseStockXlsx,
  type WarehouseStockSource,
} from './excel/warehouse-stock-xlsx';

interface JwtUser {
  sub: string;
  roles?: string[];
  branch_id?: string | null;
}

type Req = { user: JwtUser };

/**
 * Ombor ochish/tahrir, pauza/yoqish, «Kam qoldiq» chegarasi, ombordan
 * o'chirish, market kaliti — qaror 3 (faqat superadmin/admin).
 */
export const WAREHOUSE_ADMIN_ROLES = [RoleEnum.SUPERADMIN, RoleEnum.ADMIN];

/**
 * Kirim, inventarizatsiya va ularning skaneri (`lookup`). Ega qarori
 * 2026-12-16 («Bosh ofis registratoriga ombor kirimi va inventarizatsiyasini
 * ruxsat beraylikmi?» — «Ha, ruxsat ber»): REGISTRATOR qo'shildi, lekin FAQAT
 * o'z filiali ombori (`resolveStockWriteScope`; begonasi — 404).
 * SUPERADMIN/ADMIN — cheklovsiz. Shtrix kodni mahsulotga bog'lash
 * (`PATCH /product/:id { barcode }`) registratorga avvaldan ochiq.
 */
export const WAREHOUSE_STOCK_WRITE_ROLES = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.REGISTRATOR,
];

/**
 * O'qish (XtcEyQjb, ega qarori 2026-10-24): SUPERADMIN/ADMIN/REGISTRATOR —
 * hamma ombor (`WAREHOUSE_GLOBAL_READ_ROLES`); filial xodimlari — filial
 * menejeri (MANAGER), filial akkaunti (BRANCH) va filialga biriktirilgan
 * boshqa xodim rollari (OPERATOR, LOGIST) — FAQAT o'z filiali ombori
 * (begonasi 404, filialsiz — 403). COURIER, MARKET, MARKET_OPERATOR,
 * CUSTOMER, INVESTOR — yo'q (market o'z qoldig'ini `/market/warehouse-stock`
 * da ko'radi).
 */
export const WAREHOUSE_READ_ROLES = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.REGISTRATOR,
  RoleEnum.MANAGER,
  RoleEnum.BRANCH,
  RoleEnum.OPERATOR,
  RoleEnum.LOGIST,
];

/** Filial doirasisiz o'qiydigan rollar — `scope` yuborilmaydi. */
export const WAREHOUSE_GLOBAL_READ_ROLES = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.REGISTRATOR,
];

/**
 * Buyurtma yaratish formasi (manba tanlovi, «Omborda: N») — qaror 5:
 * superadmin, admin, registrator; market (va uning operatori) — faqat o'z
 * mahsulotlari, kalit `can_order_from_warehouse` o'chiq bo'lsa manba HQ.
 */
export const WAREHOUSE_ORDER_ROLES = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.REGISTRATOR,
  RoleEnum.MARKET,
  RoleEnum.MARKET_OPERATOR,
];

/** «Ombordagi qoldiq»: market — faqat o'zi; admin — `market_id` bilan. */
export const MARKET_STOCK_ROLES = [
  RoleEnum.MARKET,
  RoleEnum.MARKET_OPERATOR,
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
];

const CATALOG_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[1-9]\d{0,18}$/;

/**
 * hY7uacJu — vaqtinchalik ombor moduli (HTTP → catalog-service RMQ).
 *
 * Qoldiq faqat dona; har o'zgarish `stock_movements` ga yoziladi. Kirim va
 * inventarizatsiya `Idempotency-Key` bilan — qayta yuborilgan AYNI so'rov
 * ikkinchi marta yozmaydi (`replayed: true`). Buyurtma bilan bog'lanish
 * (reserve/out/release/return) — order-service RMQ orqali, HTTP'da yo'q.
 */
@ApiTags('Warehouses')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller()
export class WarehouseGatewayController {
  constructor(
    @Inject('CATALOG') private readonly catalogClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
  ) {}

  // ------------------------------------------------------------------
  // Yordamchilar
  // ------------------------------------------------------------------

  private send<T = unknown>(cmd: string, payload: object): Promise<T> {
    return firstValueFrom(
      this.catalogClient
        .send<T>({ cmd }, payload)
        .pipe(timeout(CATALOG_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Katalog xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private roles(user?: JwtUser): string[] {
    return (user?.roles ?? []).map((role) =>
      String(role ?? '')
        .trim()
        .toLowerCase(),
    );
  }

  private requester(req: Req) {
    return { id: String(req.user.sub), roles: this.roles(req.user) };
  }

  private isPrivileged(user?: JwtUser): boolean {
    const roles = this.roles(user);
    return (
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN)
    );
  }

  private isGlobalReader(user?: JwtUser): boolean {
    const roles = this.roles(user);
    return WAREHOUSE_GLOBAL_READ_ROLES.some((role) => roles.includes(role));
  }

  private assertId(value: string, label = 'Ombor'): string {
    const id = String(value ?? '').trim();
    if (!ID_PATTERN.test(id)) {
      throw new NotFoundException(`${label} topilmadi`);
    }
    return id;
  }

  /**
   * Filial xodimi (MANAGER/BRANCH/OPERATOR/LOGIST) — o'z filiali:
   * branch-service `branch.user.find_by_user` (manba), bo'lmasa tokendagi
   * `branch_id`. Aniqlanmasa — 403 (fail-closed). SUPERADMIN/ADMIN/
   * REGISTRATOR — `undefined` (cheklovsiz, XtcEyQjb).
   */
  async resolveScope(
    user: JwtUser,
  ): Promise<{ branch_id: string } | undefined> {
    if (this.isGlobalReader(user)) return undefined;
    const { branchId } = await this.staffBranch(user);
    if (!branchId) {
      throw new ForbiddenException(
        "Siz hech qaysi filialga biriktirilmagansiz — ombor ma'lumotini ko'rib bo'lmaydi",
      );
    }
    return { branch_id: branchId };
  }

  /**
   * Kirim / inventarizatsiya / skaner doirasi (ega qarori 2026-12-16).
   * SUPERADMIN/ADMIN — `undefined` (cheklovsiz). REGISTRATOR — o'z filiali:
   * branch-service `branch.user.find_by_user`, bo'lmasa tokendagi
   * `branch_id`. Filialga biriktirilmagan registrator — Bosh ofis xodimi
   * (order-service `resolveBranchIdForOrder` bilan bir xil qoida) → HQ
   * filiali (`branch.find_hq`), lekin FAQAT branch-service «biriktiruv yo'q»
   * deb aniq javob berganda: u xato bersa (filial registratori vaqtincha HQ
   * bo'lib qolmasin) yoki HQ aniqlanmasa — 403 (fail-closed).
   */
  async resolveStockWriteScope(
    user: JwtUser,
  ): Promise<{ branch_id: string } | undefined> {
    if (this.isPrivileged(user)) return undefined;
    const own = await this.staffBranch(user);
    const branchId = own.branchId || (own.unassigned ? await this.hqId() : '');
    if (!branchId) {
      throw new ForbiddenException(
        "Filialingiz aniqlanmadi — ombor kirimi va inventarizatsiyasi faqat o'z filialingiz omborida",
      );
    }
    return { branch_id: branchId };
  }

  /**
   * Kirim / inventarizatsiyadan OLDIN: doira bo'lsa ombor shu filialniki
   * ekanini catalog'da tekshiradi (begonasi — 404, mavjudligi oshkor
   * bo'lmaydi). Ombor filiali o'zgarmaydi, shuning uchun poyga yo'q.
   */
  private async assertWarehouseInScope(
    warehouseId: string,
    scope: { branch_id: string } | undefined,
  ): Promise<void> {
    if (!scope) return;
    await this.send(WAREHOUSE_RPC.FIND_BY_ID, { id: warehouseId, scope });
  }

  /** HQ filial id si; xato yoki yo'q — `''`. */
  private async hqId(): Promise<string> {
    try {
      const response = await firstValueFrom(
        this.branchClient
          .send({ cmd: 'branch.find_hq' }, {})
          .pipe(timeout(8000)),
      );
      const raw = (response as { data?: { id?: unknown } } | null)?.data?.id;
      const id =
        typeof raw === 'string' || typeof raw === 'number'
          ? String(raw).trim()
          : '';
      return /^\d+$/.test(id) ? id : '';
    } catch {
      return '';
    }
  }

  /**
   * Xodimning filiali: branch-service (manba), bo'lmasa tokendagi
   * `branch_id`. Aniqlanmasa — `''`; `unassigned` — branch-service
   * biriktiruv YO'Qligini aniq aytdi (`data: null`) va tokenda ham yo'q.
   */
  private async staffBranch(
    user: JwtUser,
  ): Promise<{ branchId: string; unassigned: boolean }> {
    let branchId = '';
    let answeredNone = false;
    try {
      const response = await firstValueFrom(
        this.branchClient
          .send(
            { cmd: 'branch.user.find_by_user' },
            {
              user_id: String(user.sub),
              requester: { id: String(user.sub), roles: this.roles(user) },
            },
          )
          .pipe(timeout(8000)),
      );
      const data = (
        response as { data?: { branch_id?: unknown } | null } | null
      )?.data;
      answeredNone = data === null;
      const raw = data?.branch_id;
      branchId =
        typeof raw === 'string' || typeof raw === 'number'
          ? String(raw).trim()
          : '';
    } catch {
      branchId = '';
    }
    if (!branchId) {
      branchId = String(user.branch_id ?? '').trim();
    }
    if (/^\d+$/.test(branchId)) {
      return { branchId, unassigned: false };
    }
    return { branchId: '', unassigned: answeredNone && !branchId };
  }

  /**
   * Market operatori doirasi — faol a'zolik marketlari va har biridagi
   * «Ombordagi qoldiq» kaliti (`can_view_warehouse_stock`, XtcEyQjb — har
   * market o'zi yoqadi). Manba: `auth/market-operator-market.ts`.
   */
  private async operatorMarketScope(
    user: JwtUser,
  ): Promise<OperatorMarketScope> {
    return resolveOperatorMarketScope(this.identityClient, user.sub);
  }

  /**
   * Market tomoni: MARKET — token `sub` (boshqa `market_id` — 403),
   * MARKET_OPERATOR — biriktirilgan marketi. Xodim — `requested` (ixtiyoriy).
   * `stockAccess` (`/market/warehouse-stock`): operator uchun market kaliti
   * `can_view_warehouse_stock` yoqilgan bo'lishi shart — aks holda 403
   * `WAREHOUSE_STOCK_FORBIDDEN` (XtcEyQjb).
   */
  async resolveMarketId(
    user: JwtUser,
    requested?: string,
    options: { stockAccess?: boolean } = {},
  ): Promise<{ marketId: string | undefined; marketSide: boolean }> {
    const roles = this.roles(user);
    const wanted = String(requested ?? '').trim() || undefined;
    const staff =
      this.isPrivileged(user) || roles.includes(RoleEnum.REGISTRATOR);
    if (!staff && roles.includes(RoleEnum.MARKET)) {
      const own = String(user.sub);
      if (wanted && wanted !== own) {
        throw new ForbiddenException(
          "Market faqat o'z mahsulotlari bilan ishlay oladi",
        );
      }
      return { marketId: own, marketSide: true };
    }
    if (!staff && roles.includes(RoleEnum.MARKET_OPERATOR)) {
      // Operator — faol marketlaridan biri (`market_id` berilsa — shu,
      // berilmasa — yagonasi); ombor kaliti SHU market a'zoligidan.
      const scope = await this.operatorMarketScope(user);
      const pick = pickOperatorMarket(scope, wanted);
      if (!pick.ok) {
        if (pick.reason === 'foreign') {
          throw new ForbiddenException(
            'Operator faqat biriktirilgan market mahsulotlari bilan ishlay oladi',
          );
        }
        throw new BadRequestException(
          pick.reason === 'unassigned'
            ? 'Operator hech qaysi marketga biriktirilmagan'
            : OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
        );
      }
      const own = pick.marketId;
      if (options.stockAccess && scope.warehouseStock.get(own) !== true) {
        throw new ForbiddenException({
          statusCode: 403,
          message:
            "Ombordagi qoldiqni ko'rish ruxsati yo'q — market sizga bu ruxsatni berishi kerak",
          code: WAREHOUSE_ERROR_CODES.STOCK_FORBIDDEN,
        });
      }
      return { marketId: own, marketSide: true };
    }
    if (wanted && !ID_PATTERN.test(wanted)) {
      throw new BadRequestException("market_id noto'g'ri");
    }
    return { marketId: wanted, marketSide: false };
  }

  // ------------------------------------------------------------------
  // Buyurtma formasi (statik yo'llar — `:id` dan OLDIN)
  // ------------------------------------------------------------------

  @Post('warehouses/resolve-source')
  @HttpCode(200)
  @Roles(...WAREHOUSE_ORDER_ROLES)
  @ApiOperation({
    summary: 'Buyurtma manbasi: ombor yoki HQ (faqat hisoblaydi)',
    description:
      "Qaror 4: buyurtma tumani viloyat filialida (REGIONAL/HYBRID) FAOL ombor bo'lsa va HAMMA mahsulot yetarli bo'lsa — `source: WAREHOUSE` (`warehouse.kind: REGIONAL`), aks holda butun buyurtma `HQ` (bo'linmaydi), `reason` va `shortages` bilan. VkKDSNNn — 2-pog'ona (faqat `WAREHOUSE_HQ_TIER_ENABLED` yoqilganda): viloyat ombori yo'q (NO_WAREHOUSE), to'xtatilgan (WAREHOUSE_PAUSED) yoki qoldig'i yetmasa (INSUFFICIENT_STOCK) — Markaziy ombor (HQ filiali) ko'rib chiqiladi; unda HAMMA mahsulot yetarli bo'lsa `source: WAREHOUSE`, `warehouse.kind: HQ` + `regional_reason` / `regional_warehouse` / `regional_shortages`; aks holda `source: HQ`, `reason` — viloyat sababi, `hq_reason` (NO_HQ_WAREHOUSE / HQ_WAREHOUSE_PAUSED / HQ_INSUFFICIENT_STOCK) + `hq_warehouse` / `hq_shortages`. Kalit o'chiq bo'lsa Markaziy ombor nomzod EMAS va bu maydonlar javobda yo'q. Hech narsa band qilinmaydi — band order-service yaratishda (`catalog.warehouse.reserve`). MARKET/MARKET_OPERATOR — faqat o'z marketi; market kaliti «Ombordan buyurtma yaratish» o'chiq bo'lsa — `HQ` + `MARKET_NOT_ALLOWED` (Markaziy ombor ham ko'rilmaydi).",
  })
  @ApiBody({ type: WarehouseResolveSourceRequestDto })
  @ApiOkResponse({ type: WarehouseResolveSourceResponseDto })
  async resolveSource(
    @Body() dto: WarehouseResolveSourceRequestDto,
    @Req() req: Req,
  ) {
    const { marketId } = await this.resolveMarketId(req.user, dto.market_id);
    return this.send(WAREHOUSE_RPC.RESOLVE_SOURCE, {
      district_id: dto.district_id,
      region_id: dto.region_id,
      market_id: marketId,
      items: dto.items ?? [],
      requester: this.requester(req),
    });
  }

  @Get('warehouses/availability')
  @Roles(...WAREHOUSE_ORDER_ROLES)
  @ApiOperation({
    summary: '«Omborda: N» — hudud omboridagi mavjud dona (yaratish formasi)',
    description:
      "Tuman (yoki hudud) viloyat filialidagi (REGIONAL/HYBRID) birinchi FAOL ombor; `market_id` mahsulotlari yoki `product_ids` (vergul bilan, ≤500). Ombor to'xtatilgan bo'lsa — `warehouse.status = PAUSED`, `items: []`. Markaziy ombor (HQ) `warehouse`/`items` ga hech qachon kirmaydi. VkKDSNNn: `WAREHOUSE_HQ_TIER_ENABLED` yoqilgan, hudud aniqlangan va Markaziy ombor FAOL bo'lsa — qo'shimcha `hq_warehouse` (`kind: HQ`) va `hq_items` (shu shakl va filtr); aks holda bu maydonlar yo'q. MARKET/MARKET_OPERATOR — faqat o'z marketi.",
  })
  @ApiQuery({ name: 'district_id', required: false, type: String })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({
    name: 'product_ids',
    required: false,
    type: String,
    example: '142,143',
  })
  @ApiOkResponse({ type: WarehouseAvailabilityResponseDto })
  async availability(
    @Req() req: Req,
    @Query('district_id') districtId?: string,
    @Query('region_id') regionId?: string,
    @Query('market_id') requestedMarketId?: string,
    @Query('product_ids') productIds?: string,
  ) {
    const { marketId } = await this.resolveMarketId(
      req.user,
      requestedMarketId,
    );
    if (!marketId && !String(productIds ?? '').trim()) {
      throw new BadRequestException('market_id yoki product_ids majburiy');
    }
    return this.send(WAREHOUSE_RPC.AVAILABILITY, {
      district_id: districtId,
      region_id: regionId,
      market_id: marketId,
      product_ids: productIds,
      // Market tomoni: begona mahsulot id'lari bilan so'ralsa ham faqat o'z
      // marketi qatorlari qaytadi (`market_id` filtri).
    });
  }

  @Get('market/warehouse-stock')
  @Roles(...MARKET_STOCK_ROLES)
  @ApiOperation({
    summary:
      '«Ombordagi qoldiq» — market mahsulotlari omborlar kesimida (faqat ko‘rish)',
    description:
      "Market — FAQAT o'z mahsulotlari (token; boshqa `market_id` — 403); market operatori — biriktirilgan marketi va FAQAT market unga «Ombordagi qoldiq» kalitini yoqqan bo'lsa (`can_view_warehouse_stock`; aks holda 403 `{ code: \"WAREHOUSE_STOCK_FORBIDDEN\" }`); SUPERADMIN/ADMIN — `market_id` majburiy. Ustunlar — hamma omborlar (to'xtatilgani belgisi bilan); katakda MAVJUD dona (band ayirilgan); `total_available` — faqat faol omborlar.",
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'low_only',
    required: false,
    type: Boolean,
    description: '«Faqat kam qolganlar»',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 50 })
  @ApiOkResponse({ type: MarketWarehouseStockResponseDto })
  async marketStock(
    @Req() req: Req,
    @Query('market_id') requestedMarketId?: string,
    @Query('search') search?: string,
    @Query('low_only') lowOnly?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const { marketId } = await this.resolveMarketId(
      req.user,
      requestedMarketId,
      { stockAccess: true },
    );
    if (!marketId) {
      throw new BadRequestException('market_id majburiy');
    }
    return this.send(WAREHOUSE_RPC.MARKET_STOCK, {
      market_id: marketId,
      query: { search, low_only: lowOnly, page, limit },
    });
  }

  @Patch('markets/:id/warehouse-order')
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({
    summary:
      'Market «Ombordan buyurtma yaratish» kaliti (can_order_from_warehouse)',
    description:
      "Faqat SUPERADMIN/ADMIN (identity ham tekshiradi). Sukut — o'chiq. Xuddi shu maydon `PATCH /users/:id` (market tahrirlash formasi) orqali ham o'zgaradi.",
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketWarehouseOrderRequestDto })
  @ApiOkResponse({
    description: 'Market yangilandi (`data.can_order_from_warehouse`)',
  })
  updateMarketWarehouseOrder(
    @Param('id') id: string,
    @Body() dto: UpdateMarketWarehouseOrderRequestDto,
    @Req() req: Req,
  ) {
    const marketId = this.assertId(id, 'Market');
    return firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.market.update' },
          {
            id: marketId,
            dto: { can_order_from_warehouse: dto.can_order_from_warehouse },
            requester: this.requester(req),
          },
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
  }

  // ------------------------------------------------------------------
  // Omborlar
  // ------------------------------------------------------------------

  @Get('warehouses')
  @Roles(...WAREHOUSE_READ_ROLES)
  @ApiOperation({
    summary: "Omborlar ro'yxati",
    description:
      "Har qatorda filial, viloyat, mas'ul xodim, jami/band/kam qolgan, oxirgi harakat, holat. `summary` — ko'rinadigan hamma omborlar (filtrsiz), `counts` — viloyat/qidiruvdan keyin holat bo'yicha. SUPERADMIN/ADMIN/REGISTRATOR — hamma omborlar; filial xodimlari (MANAGER, BRANCH, OPERATOR, LOGIST) — faqat o'z filiali ombori (filialsiz — 403).",
  })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'PAUSED'] })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 50 })
  @ApiOkResponse({ type: WarehouseListResponseDto })
  async findAll(
    @Req() req: Req,
    @Query('status') status?: string,
    @Query('region_id') regionId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const scope = await this.resolveScope(req.user);
    return this.send(WAREHOUSE_RPC.FIND_ALL, {
      query: { status, region_id: regionId, search, page, limit },
      ...(scope ? { scope } : {}),
    });
  }

  @Post('warehouses')
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({
    summary: 'Ombor ochish',
    description:
      "Faqat FAOL filialda — REGIONAL/HYBRID (viloyat ombori, `kind: REGIONAL`) yoki HQ («Markaziy ombor», `kind: HQ`); PICKUP va nofaol filial — 400 «Ombor faqat faol filialda (HQ, REGIONAL yoki HYBRID) ochiladi — topshirish punktida ombor yo'q». Bitta filial — bitta ombor (409; HQ bitta — Markaziy ombor ham bitta). Nom berilmasa — «<filial> ombori», HQ'da — «Markaziy ombor». Mas'ul xodim — shu filial menejeri (aks holda 400); berilmasa — filialning birinchi faol menejeri (yo'q bo'lsa `null`). HQ'da mas'ul biriktirilmaydi: `manager_user_id` berilsa — 400 «Markaziy omborga mas'ul menejer biriktirilmaydi», sukut `null`. Yangi ombor — FAOL. HQ filiali — `GET /branches/hq`.",
  })
  @ApiBody({ type: CreateWarehouseRequestDto })
  @ApiCreatedResponse({ type: WarehouseDetailDto })
  create(@Body() dto: CreateWarehouseRequestDto, @Req() req: Req) {
    return this.send(WAREHOUSE_RPC.CREATE, {
      dto,
      requester: this.requester(req),
    });
  }

  @Get('warehouses/:id')
  @Roles(...WAREHOUSE_READ_ROLES)
  @ApiOperation({
    summary: 'Bitta ombor (sarlavha + KPI)',
    description:
      "Pozitsiyalar/marketlar, jami/mavjud, band (+ faol buyurtmalar soni), kam qoldi/tugagan, `movements_count`. Filial xodimi — faqat o'z filiali (begonasi 404).",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiOkResponse({ type: WarehouseDetailDto })
  async findOne(@Param('id') id: string, @Req() req: Req) {
    const scope = await this.resolveScope(req.user);
    return this.send(WAREHOUSE_RPC.FIND_BY_ID, {
      id: this.assertId(id),
      ...(scope ? { scope } : {}),
    });
  }

  @Patch('warehouses/:id')
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({
    summary: "Ombor ma'lumotlarini tahrirlash",
    description:
      "Filial o'zgarmaydi. `null` — maydonni tozalash; `manager_user_id: null` — filialning birinchi faol menejeri (yo'q bo'lsa `null`). Markaziy omborda (HQ) `manager_user_id` — 400, `null` — `null` qoladi.",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiBody({ type: UpdateWarehouseRequestDto })
  @ApiOkResponse({ type: WarehouseDetailDto })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateWarehouseRequestDto,
    @Req() req: Req,
  ) {
    return this.send(WAREHOUSE_RPC.UPDATE, {
      id: this.assertId(id),
      dto,
      requester: this.requester(req),
    });
  }

  @Post('warehouses/:id/pause')
  @HttpCode(200)
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({
    summary: "Omborni to'xtatish",
    description:
      "Qoldiq joyida saqlanadi va ko'rinadi, yangi buyurtma tushmaydi (manba — HQ; VkKDSNNn: `WAREHOUSE_HQ_TIER_ENABLED` yoqilgan bo'lsa viloyat ombori to'xtatilganda avval Markaziy ombor ko'rib chiqiladi, Markaziy ombor to'xtatilsa — u 2-pog'onada tanlanmaydi). Mavjud bandlar ishlayveradi. Takror — `changed: false`.",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiBody({ type: WarehouseStatusRequestDto, required: false })
  @ApiOkResponse({ type: WarehouseDetailDto })
  pause(
    @Param('id') id: string,
    @Body() dto: WarehouseStatusRequestDto,
    @Req() req: Req,
  ) {
    return this.send(WAREHOUSE_RPC.PAUSE, {
      id: this.assertId(id),
      note: dto?.note,
      requester: this.requester(req),
    });
  }

  @Post('warehouses/:id/resume')
  @HttpCode(200)
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({ summary: 'Omborni qayta yoqish' })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiBody({ type: WarehouseStatusRequestDto, required: false })
  @ApiOkResponse({ type: WarehouseDetailDto })
  resume(
    @Param('id') id: string,
    @Body() dto: WarehouseStatusRequestDto,
    @Req() req: Req,
  ) {
    return this.send(WAREHOUSE_RPC.RESUME, {
      id: this.assertId(id),
      note: dto?.note,
      requester: this.requester(req),
    });
  }

  @Get('warehouses/:id/stock')
  @Roles(...WAREHOUSE_READ_ROLES)
  @ApiOperation({
    summary: 'Qoldiq jadvali',
    description:
      "Mahsulot, kod (zavod shtrix kodi yoki ELC-P), market, qoldiq/band/mavjud, chegara, «Hisob vazni», holat (`level`: ok — Yetarli, low — Kam qoldi, out — Tugagan). Saralash: qoldiq o'sishi bo'yicha. `facets` — holat soni va «Market:» filtri.",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({
    name: 'level',
    required: false,
    type: String,
    example: 'low,out',
    description: 'ok, low, out (vergul bilan)',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Nom, ELC-P kodi yoki shtrix kod',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  @ApiOkResponse({ type: WarehouseStockListResponseDto })
  async listStock(
    @Param('id') id: string,
    @Req() req: Req,
    @Query('market_id') marketId?: string,
    @Query('level') level?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const scope = await this.resolveScope(req.user);
    return this.send(WAREHOUSE_RPC.STOCK, {
      id: this.assertId(id),
      query: { market_id: marketId, level, search, page, limit },
      ...(scope ? { scope } : {}),
    });
  }

  @Get('warehouses/:id/movements')
  @Roles(...WAREHOUSE_READ_ROLES)
  @ApiOperation({
    summary: 'Harakatlar jurnali (ombor tarixi)',
    description:
      "Kirim, band, chiqim, qaytish, tuzatish — eng yangisi tepada, sahifalash. `order_id` — «Buyurtma №…». Ega 2026-12-16: har qatorda `reason` (kod + o'zbekcha yorliq: «Buyurtma #N ga chiqdi», «Bekor buyurtma #N dan qaytdi», «Qisman sotuv qoldig'i …») va `parent_order_id`; javobda `summary` — filtrlangan davr bo'yicha kirim, chiqim, qaytish, tuzatish ± va sof o'zgarish (`product_id` bilan — davr boshidagi/oxiridagi qoldiq). `physical=true` — band (RESERVE/RELEASE) yozuvlarisiz.",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiQuery({
    name: 'type',
    required: false,
    type: String,
    example: 'IN,ADJUST',
    description: 'IN, ADJUST, RESERVE, RELEASE, OUT, RETURN (vergul bilan)',
  })
  @ApiQuery({ name: 'product_id', required: false, type: String })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({
    name: 'order_id',
    required: false,
    type: String,
    description:
      'Buyurtma bo‘yicha (qisman sotuv bolalarining qaytishi ham kiradi)',
  })
  @ApiQuery({
    name: 'physical',
    required: false,
    type: Boolean,
    description:
      'true — faqat qoldiqni o‘zgartiruvchi yozuvlar (IN, OUT, RETURN, ADJUST); band yozuvlari yashiriladi',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    type: String,
    description: 'Mahsulot nomi, ELC-P kodi yoki shtrix kod',
  })
  @ApiQuery({
    name: 'ref_type',
    required: false,
    enum: ['stock_in', 'inventory', 'order', 'move'],
  })
  @ApiQuery({
    name: 'ref_id',
    required: false,
    type: String,
    description: 'ref_type=order bilan — buyurtma id',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    type: String,
    description: 'ISO sana (>=)',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    type: String,
    description: 'ISO sana (<)',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  @ApiOkResponse({ type: WarehouseMovementListResponseDto })
  async listMovements(
    @Param('id') id: string,
    @Req() req: Req,
    @Query('type') type?: string,
    @Query('product_id') productId?: string,
    @Query('market_id') marketId?: string,
    @Query('ref_type') refType?: string,
    @Query('ref_id') refId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('order_id') orderId?: string,
    @Query('physical') physical?: string,
    @Query('q') q?: string,
  ) {
    const scope = await this.resolveScope(req.user);
    return this.send(WAREHOUSE_RPC.MOVEMENTS, {
      id: this.assertId(id),
      query: {
        type,
        product_id: productId,
        market_id: marketId,
        ref_type: refType,
        ref_id: refId,
        order_id: orderId,
        physical,
        q,
        from,
        to,
        page,
        limit,
      },
      ...(scope ? { scope } : {}),
    });
  }

  @Get('warehouses/:id/lookup')
  @Roles(...WAREHOUSE_STOCK_WRITE_ROLES)
  // Ombor auditi 2026-12-12 (№3): kirim/inventarizatsiyada HAR skan shu
  // route'ni chaqiradi — global 60/daq limitida tez skanerlovchi omborchi
  // ~60-skandan keyin «tekshirib bo'lmadi» olardi. Boshqa skan yo'llaridagi
  // kabi SCAN_THROTTLE (sukut 300/daq, global limitdan past emas).
  @Throttle(SCAN_THROTTLE)
  @ApiOperation({
    summary: 'Skaner: kod → mahsulot + shu ombordagi qoldiq',
    description:
      "`ELC-P-…` yoki zavod shtrix kodi. Topilmasa `data: []` (404 emas): zavod kodi bo'lsa «Mahsulotga bog'lash» — `PATCH /product/:id { barcode }`, so'ng kirim. `stock: null` — omborda hali yo'q. Registrator — faqat o'z filiali ombori (begonasi 404).",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiQuery({ name: 'code', required: true, type: String })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiOkResponse({ type: WarehouseLookupResponseDto })
  async lookup(
    @Param('id') id: string,
    @Req() req: Req,
    @Query('code') code?: string,
    @Query('market_id') marketId?: string,
  ) {
    const warehouseId = this.assertId(id);
    if (!String(code ?? '').trim()) {
      throw new BadRequestException("code bo'sh bo'lishi mumkin emas");
    }
    const scope = await this.resolveStockWriteScope(req.user);
    return this.send(WAREHOUSE_RPC.LOOKUP, {
      id: warehouseId,
      query: { code, market_id: marketId },
      ...(scope ? { scope } : {}),
    });
  }

  @Post('warehouses/:id/stock-in')
  @Roles(...WAREHOUSE_STOCK_WRITE_ROLES)
  @ApiOperation({
    summary: "Kirim — mahsulotni omborga qo'shish",
    description:
      "Qaror 3: darhol qoldiqqa, filial tasdig'isiz. To'xtatilgan omborga kirim YO'Q — 409 `{ code: \"WAREHOUSE_PAUSED\" }`. Qatorlar `product_id` yoki skaner `code` bilan; biror qator hal qilinmasa — 400, hech narsa yozilmaydi. `Idempotency-Key` MAJBURIY: AYNI kalit + AYNI tarkib — avvalgi natija (`replayed: true`), boshqa tarkib — 409. Ega 2026-12-16: superadmin, admin va registrator — registrator faqat o'z filiali omboriga (begonasi 404, filiali aniqlanmasa 403).",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '8–128 belgi [A-Za-z0-9._:-], har yangi kirimga yangi (UUID)',
  })
  @ApiBody({ type: WarehouseStockInRequestDto })
  @ApiCreatedResponse({ type: WarehouseStockInResponseDto })
  async stockIn(
    @Param('id') id: string,
    @Body() dto: WarehouseStockInRequestDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Req,
  ) {
    const warehouseId = this.assertId(id);
    await this.assertWarehouseInScope(
      warehouseId,
      await this.resolveStockWriteScope(req.user),
    );
    return this.send(WAREHOUSE_RPC.STOCK_IN, {
      warehouse_id: warehouseId,
      lines: dto.lines,
      market_id: dto.market_id,
      note: dto.note,
      idempotency_key: idempotencyKey,
      actor: this.requester(req),
    });
  }

  @Post('warehouses/:id/inventory')
  @Roles(...WAREHOUSE_STOCK_WRITE_ROLES)
  @ApiOperation({
    summary: 'Inventarizatsiya — haqiqiy sonni kiritib farqni tuzatish',
    description:
      "Har qatorda `counted` — sanalgan dona; farq ADJUST bo'lib yoziladi (sabab majburiy). Band qilingandan kam — 409. Farq 0 — yozilmaydi. `Idempotency-Key` majburiy (takror — `replayed: true`, qayta qo'llanmaydi). Ega 2026-12-16: superadmin, admin va registrator — registrator faqat o'z filiali omborida (begonasi 404, filiali aniqlanmasa 403).",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: WarehouseInventoryRequestDto })
  @ApiCreatedResponse({ type: WarehouseInventoryResponseDto })
  async inventory(
    @Param('id') id: string,
    @Body() dto: WarehouseInventoryRequestDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Req,
  ) {
    const warehouseId = this.assertId(id);
    await this.assertWarehouseInScope(
      warehouseId,
      await this.resolveStockWriteScope(req.user),
    );
    return this.send(WAREHOUSE_RPC.INVENTORY, {
      warehouse_id: warehouseId,
      lines: dto.lines,
      reason: dto.reason,
      market_id: dto.market_id,
      idempotency_key: idempotencyKey,
      actor: this.requester(req),
    });
  }

  @Patch('warehouses/:id/stock/:productId')
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({
    summary: '«Kam qoldiq» chegarasi (mahsulot bo‘yicha)',
    description: '`null` — ombor sukuti (`low_stock_default`).',
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiParam({ name: 'productId', description: 'Product ID' })
  @ApiBody({ type: WarehouseThresholdRequestDto })
  @ApiOkResponse({ type: WarehouseThresholdResponseDto })
  setThreshold(
    @Param('id') id: string,
    @Param('productId') productId: string,
    @Body() dto: WarehouseThresholdRequestDto,
    @Req() req: Req,
  ) {
    return this.send(WAREHOUSE_RPC.SET_THRESHOLD, {
      warehouse_id: this.assertId(id),
      product_id: this.assertId(productId, 'Mahsulot'),
      low_stock_threshold: dto.low_stock_threshold,
      actor: this.requester(req),
    });
  }

  @Delete('warehouses/:id/stock/:productId')
  @Roles(...WAREHOUSE_ADMIN_ROLES)
  @ApiOperation({
    summary: "Mahsulotni ombordan o'chirish (qoldiq 0 bo'lishi shart emas)",
    description:
      "2026-11-13: qator ombor ro'yxatidan ketadi; qolgan dona jurnalga ADJUST (−qoldiq, izoh «Ombordan o'chirildi») bo'lib yoziladi. Faol buyurtmada band dona bo'lsa — 409 `{ code: \"WAREHOUSE_STOCK_RESERVED\" }`. Qator yo'q — 404. Keyingi kirim yoki qaytish qatorni 0 dan qayta yaratadi.",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiParam({ name: 'productId', description: 'Product ID' })
  @ApiBody({ type: WarehouseRemoveProductRequestDto, required: false })
  @ApiOkResponse({ type: WarehouseRemoveProductResponseDto })
  removeProduct(
    @Param('id') id: string,
    @Param('productId') productId: string,
    @Body() dto: WarehouseRemoveProductRequestDto | undefined,
    @Req() req: Req,
  ) {
    return this.send(WAREHOUSE_RPC.REMOVE_PRODUCT, {
      warehouse_id: this.assertId(id),
      product_id: this.assertId(productId, 'Mahsulot'),
      reason: dto?.reason,
      actor: this.requester(req),
    });
  }

  @Get('warehouses/:id/export')
  @Roles(...WAREHOUSE_READ_ROLES)
  @ApiOperation({
    summary: 'Qoldiqni Excel (.xlsx) ga yuklash',
    description:
      "«Excelga yuklash»: shu ombor qoldig'i (filtrlar `stock` bilan bir xil, sahifasiz, ≤10 000 qator; ortig'i bo'lsa faylda DIQQAT). 1-varaq «Xulosa» — tugagan / kam qolganlar va marketlar; 2-varaq «Qoldiq» — to'liq ro'yxat (Tugagan → Kam qoldi → Yetarli).",
  })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({ name: 'level', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiProduces(
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  )
  async exportStock(
    @Param('id') id: string,
    @Req() req: Req,
    @Res() res: Response,
    @Query('market_id') marketId?: string,
    @Query('level') level?: string,
    @Query('search') search?: string,
  ): Promise<void> {
    const warehouseId = this.assertId(id);
    const scope = await this.resolveScope(req.user);
    const result = await this.send<{
      warehouse?: { name?: string | null };
      data?: WarehouseStockSource[];
      total?: number;
    }>(WAREHOUSE_RPC.STOCK, {
      id: warehouseId,
      query: { market_id: marketId, level, search, all: true },
      ...(scope ? { scope } : {}),
    });
    const buffer = await buildWarehouseStockXlsx({
      rows: result?.data ?? [],
      warehouseName: result?.warehouse?.name,
      filters: { marketId, level, search },
      total: result?.total,
    });
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="ombor-${warehouseId}-qoldiq.xlsx"`,
      'Content-Length': String(buffer.length),
    });
    res.end(buffer);
  }
}
