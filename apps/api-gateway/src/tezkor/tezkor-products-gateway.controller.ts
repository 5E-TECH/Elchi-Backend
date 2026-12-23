import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { PRODUCT_FISCAL_FIELDS, Roles as RoleEnum } from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import {
  TEZKOR_MARKET_ROLES,
  tezkorSend,
  tezkorWriteMarket,
  type TezkorJwtUser,
} from './tezkor-market-scope';
import {
  TezkorProductFiscalPatchDto,
  TezkorProductListQueryDto,
} from './tezkor-admin.dto';

const ID_RE = /^[1-9]\d{0,18}$/;

type AuthedRequest = { user: TezkorJwtUser };

/**
 * Elchi Tezkor (BE-02 PR-C, TZ M-18 «Mening tovarlarim») — do'kon o'z
 * mahsulotlarini buyurtma formasi uchun tanlaydi va FISKAL maydonlarini
 * (MXIK, birlik, QQS, markirovka) to'ldiradi. Mahsulot yaratish /
 * o'chirish / nom-narx tahriri — avvalgidek faqat xodim (Pc4CAFdB);
 * bu yerda faqat chek maydonlari. `TEZKOR_ENABLED=false` — 404.
 */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor/products')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_MARKET_ROLES)
export class TezkorProductsGatewayController {
  constructor(
    @Inject('CATALOG') private readonly catalogClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
  ) {}

  @Get()
  @ApiOperation({
    summary: "Do'kon mahsulotlari (tanlash uchun) — MXIK maydonlari bilan",
    description:
      "`GET /product/my-products` bilan bir xil ro'yxat (sahifalangan); har qatorda `mxik_code`, `unit_code`, `vat_rate`, `has_marking`.",
  })
  @ApiOkResponse({ description: '`{ data, total, page, limit }`' })
  async list(
    @Req() req: AuthedRequest,
    @Query() query: TezkorProductListQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(
      this.catalogClient,
      'catalog.product.find_all',
      {
        query: {
          user_id: marketId,
          search: query.search?.trim() || undefined,
          page: query.page,
          limit: query.limit ?? 20,
        },
      },
      'Katalog',
    );
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Mahsulotning fiskal maydonlari (MXIK, birlik, QQS, markirovka)',
    description:
      "Faqat o'z mahsuloti (boshqasi — 403). Faqat shu 4 maydon; nom, narx, o'lchov — xodim orqali. `null` — tozalash.",
  })
  @ApiParam({ name: 'id', example: '501' })
  @ApiBody({ type: TezkorProductFiscalPatchDto })
  async patchFiscal(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorProductFiscalPatchDto,
    @Query() query: TezkorProductListQueryDto,
  ) {
    if (!ID_RE.test(String(id ?? ''))) {
      throw new BadRequestException("id musbat butun son bo'lishi kerak");
    }
    const dto: Record<string, unknown> = {};
    for (const key of PRODUCT_FISCAL_FIELDS) {
      if (body[key] !== undefined) dto[key] = body[key];
    }
    if (!Object.keys(dto).length) {
      throw new BadRequestException(
        'Kamida bitta maydon: mxik_code, unit_code, vat_rate, has_marking',
      );
    }
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    const roles = Array.isArray(req.user?.roles) ? req.user.roles : [];
    return tezkorSend(
      this.catalogClient,
      'catalog.product.update_own',
      {
        id,
        user_id: marketId,
        dto,
        actor: {
          id: String(req.user?.sub ?? ''),
          role: roles.includes(RoleEnum.MARKET_OPERATOR)
            ? RoleEnum.MARKET_OPERATOR
            : RoleEnum.MARKET,
        },
      },
      'Katalog',
    );
  }
}
