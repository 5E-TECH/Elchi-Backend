import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { TEZKOR_CITY_ORDER_CMD as CMD } from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import {
  TEZKOR_MARKET_ROLES,
  tezkorReadMarkets,
  tezkorRequestId,
  tezkorSend,
  tezkorWriteMarket,
  type TezkorJwtUser,
} from './tezkor-market-scope';
import {
  TezkorCityOrderCancelDto,
  TezkorCityOrderCreateDto,
  TezkorCityOrderListQueryDto,
  TezkorCityOrderUpdateDto,
  TezkorDraftBodyDto,
  TezkorDraftListQueryDto,
  TezkorDraftSubmitDto,
  TezkorMarketQueryDto,
  TezkorPickupPointCreateDto,
  TezkorPickupPointListQueryDto,
  TezkorPickupPointUpdateDto,
  TezkorQuoteRequestDto,
} from './tezkor-city.dto';

const ID_RE = /^[1-9]\d{0,18}$/;

function parseId(value: string, field = 'id'): string {
  if (!ID_RE.test(String(value ?? ''))) {
    throw new BadRequestException(`${field} musbat butun son bo'lishi kerak`);
  }
  return String(value);
}

const requesterOf = (user: TezkorJwtUser) => ({
  id: String(user?.sub ?? ''),
  roles: Array.isArray(user?.roles) ? user.roles : [],
});

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description:
    'Majburiy (1-255 belgi). Takror — keshdagi javob (`idempotent_replay: true`); ishlayotgan takror — 409; ayni kalit boshqa tana bilan — 422.',
} as const;

type AuthedRequest = { user: TezkorJwtUser };

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon kabineti: narx va buyurtmalar
 * (TZ M-03…M-07, M-14, M-06). MARKET va MARKET_OPERATOR; `market_id` —
 * tokendan / a'zolikdan (boshqa do'kon buyurtmasi — 404).
 * `TEZKOR_ENABLED=false` — 404.
 */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_MARKET_ROLES)
export class TezkorCityOrdersGatewayController {
  constructor(
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
  ) {}

  @Post('quote')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Narx (M-04): komponentlari va 15 daqiqalik `quote_id`',
    description:
      "Masofa: Yandex Router → tuman jadvali → to'g'ri chiziq × 1,4 (`price_needs_review`). Faol tarif yo'q — 409 `CITY_TARIFF_NOT_CONFIGURED`; hududdan tashqari — 409 `OUTSIDE_SERVICE_AREA`; uzoq — 409 `DISTANCE_TOO_LONG`.",
  })
  @ApiBody({ type: TezkorQuoteRequestDto })
  @ApiOkResponse({
    description: '`{ quote_id, expires_at, fee, breakdown, … }`',
  })
  async quote(
    @Req() req: AuthedRequest,
    @Body() body: TezkorQuoteRequestDto,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.quote, {
      ...body,
      market_id: marketId,
      requester: requesterOf(req.user),
    });
  }

  @Post('orders')
  @ApiOperation({
    summary: 'Buyurtma yaratish (T-01 → T-02 `searching`)',
    description:
      'Bitta tranzaksiyada: `orders` (`delivery_mode=city`), tovar qatorlari, `city_order`, status jurnali, dispatch hodisasi. Ish vaqti / cut-off — 409 `TEZKOR_CUTOFF_PASSED` yoki `PICKUP_POINT_CLOSED` (`draft_allowed: true` — qoralama saqlang); pauza — `SERVICE_PAUSED`; rekvizit — `MARKET_REQUISITES_PENDING`; COD > 5 000 000 — `COD_LIMIT_EXCEEDED`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorCityOrderCreateDto })
  @ApiCreatedResponse({
    description: 'Buyurtma tafsiloti (status jurnali bilan)',
  })
  @ApiConflictResponse({ description: 'Biznes qoidasi rad etdi (`code`)' })
  async create(
    @Req() req: AuthedRequest,
    @Body() body: TezkorCityOrderCreateDto,
    @Query() query: TezkorMarketQueryDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const requestId = tezkorRequestId(req.user, idempotencyKey);
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.create, {
      market_id: marketId,
      requester: requesterOf(req.user),
      request_id: requestId,
      order: body,
    });
  }

  @Get('orders')
  @ApiOperation({
    summary:
      "Buyurtmalar ro'yxati (filtr: status, sana, qidiruv; sahifalangan)",
  })
  @ApiOkResponse({ description: '`{ items, total, page, limit }`' })
  async list(
    @Req() req: AuthedRequest,
    @Query() query: TezkorCityOrderListQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    const { market_id: _ignored, ...filters } = query;
    void _ignored;
    return tezkorSend(this.orderClient, CMD.list, { ...filters, ...scope });
  }

  @Get('orders/:id')
  @ApiOperation({
    summary: 'Buyurtma tafsiloti (tovarlar, status jurnali, tahrirlar)',
  })
  @ApiParam({ name: 'id', example: '1024' })
  @ApiNotFoundResponse({
    description: "Yo'q yoki boshqa do'konniki — `CITY_ORDER_NOT_FOUND`",
  })
  async get(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.get, { id: parseId(id), ...scope });
  }

  @Patch('orders/:id')
  @ApiOperation({
    summary: 'Tahrir (M-14)',
    description:
      "Tovar olinguncha: oluvchi, manzil, izoh, tovarlar. Olingach: faqat izoh va COD kamayishi (oshsa 400 `CITY_COD_INCREASE_NOT_ALLOWED`). Manzil narxni o'zgartirsa — `pending_change` (`/changes/:changeId/confirm` | `/reject`, 15 daqiqa).",
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiParam({ name: 'id', example: '1024' })
  @ApiBody({ type: TezkorCityOrderUpdateDto })
  async update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorCityOrderUpdateDto,
    @Query() query: TezkorMarketQueryDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const requestId = tezkorRequestId(req.user, idempotencyKey);
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.update, {
      ...body,
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
      request_id: requestId,
    });
  }

  @Post('orders/:id/changes/:changeId/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: "Narx o'zgargan manzil tahririni tasdiqlash" })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiParam({ name: 'id', example: '1024' })
  @ApiParam({ name: 'changeId', example: '7' })
  async confirmChange(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('changeId') changeId: string,
    @Query() query: TezkorMarketQueryDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.decideChange(
      CMD.changeConfirm,
      req,
      id,
      changeId,
      query,
      idempotencyKey,
    );
  }

  @Post('orders/:id/changes/:changeId/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Narx o‘zgargan manzil tahririni rad etish' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiParam({ name: 'id', example: '1024' })
  @ApiParam({ name: 'changeId', example: '7' })
  async rejectChange(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('changeId') changeId: string,
    @Query() query: TezkorMarketQueryDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.decideChange(
      CMD.changeReject,
      req,
      id,
      changeId,
      query,
      idempotencyKey,
    );
  }

  @Get('orders/:id/cancel/preview')
  @ApiOperation({
    summary: 'Bekor qilishda ushlanadigan summa (T-10)',
    description:
      'Biriktirilguncha — bepul; biriktirilgandan keyin imtiyozli daqiqalar — bepul, keyin kech bekor qilish haqi; olish nuqtasida — chaqiruv haqi.',
  })
  @ApiParam({ name: 'id', example: '1024' })
  async cancelPreview(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.cancelPreview, {
      id: parseId(id),
      ...scope,
    });
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Bekor qilish (T-10; sabab majburiy)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiParam({ name: 'id', example: '1024' })
  @ApiBody({ type: TezkorCityOrderCancelDto })
  async cancel(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorCityOrderCancelDto,
    @Query() query: TezkorMarketQueryDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const requestId = tezkorRequestId(req.user, idempotencyKey);
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.cancel, {
      ...body,
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
      request_id: requestId,
    });
  }

  private async decideChange(
    cmd: string,
    req: AuthedRequest,
    id: string,
    changeId: string,
    query: TezkorMarketQueryDto,
    idempotencyKey?: string,
  ) {
    const requestId = tezkorRequestId(req.user, idempotencyKey);
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, cmd, {
      id: parseId(id),
      change_id: parseId(changeId, 'changeId'),
      market_id: marketId,
      requester: requesterOf(req.user),
      request_id: requestId,
    });
  }
}

/** Elchi Tezkor (BE-02 PR-B, M-02) — olish nuqtalari. */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor/pickup-points')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_MARKET_ROLES)
export class TezkorPickupPointsGatewayController {
  constructor(
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
  ) {}

  @Get()
  @ApiOperation({ summary: "Olish nuqtalari ro'yxati" })
  async list(
    @Req() req: AuthedRequest,
    @Query() query: TezkorPickupPointListQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.pickupPointList, {
      ...scope,
      include_inactive: query.include_inactive === 'true',
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Olish nuqtasi' })
  @ApiParam({ name: 'id', example: '3' })
  async get(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.pickupPointGet, {
      id: parseId(id),
      ...scope,
    });
  }

  @Post()
  @ApiOperation({ summary: "Olish nuqtasi qo'shish" })
  @ApiBody({ type: TezkorPickupPointCreateDto })
  async create(
    @Req() req: AuthedRequest,
    @Body() body: TezkorPickupPointCreateDto,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.pickupPointCreate, {
      market_id: marketId,
      requester: requesterOf(req.user),
      point: body,
    });
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Olish nuqtasini tahrirlash',
    description:
      "`is_active: false` — faol buyurtma bo'lsa 409 `ACTIVE_ORDERS_EXIST`",
  })
  @ApiParam({ name: 'id', example: '3' })
  @ApiBody({ type: TezkorPickupPointUpdateDto })
  async update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorPickupPointUpdateDto,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.pickupPointUpdate, {
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
      point: body,
    });
  }

  @Delete(':id')
  @ApiOperation({
    summary: "Olish nuqtasini o'chirish",
    description: "Faol buyurtma bo'lsa 409 `ACTIVE_ORDERS_EXIST`",
  })
  @ApiParam({ name: 'id', example: '3' })
  async remove(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.pickupPointDelete, {
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
    });
  }
}

/** Elchi Tezkor (BE-02 PR-B, M-19) — qoralamalar. */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor/drafts')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_MARKET_ROLES)
export class TezkorDraftsGatewayController {
  constructor(
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
  ) {}

  @Get()
  @ApiOperation({ summary: "Ochiq qoralamalar ro'yxati" })
  async list(
    @Req() req: AuthedRequest,
    @Query() query: TezkorDraftListQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.draftList, {
      ...scope,
      page: query.page,
      limit: query.limit,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Qoralama' })
  @ApiParam({ name: 'id', example: '5' })
  async get(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.draftGet, {
      id: parseId(id),
      ...scope,
    });
  }

  @Post()
  @ApiOperation({ summary: 'Qoralama saqlash' })
  @ApiBody({ type: TezkorDraftBodyDto })
  async create(
    @Req() req: AuthedRequest,
    @Body() body: TezkorDraftBodyDto,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.draftCreate, {
      market_id: marketId,
      requester: requesterOf(req.user),
      payload: body.payload,
    });
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Qoralamani yangilash (payload to‘liq almashtiriladi)',
  })
  @ApiParam({ name: 'id', example: '5' })
  @ApiBody({ type: TezkorDraftBodyDto })
  async update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorDraftBodyDto,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.draftUpdate, {
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
      payload: body.payload,
    });
  }

  @Delete(':id')
  @ApiOperation({ summary: "Qoralamani o'chirish" })
  @ApiParam({ name: 'id', example: '5' })
  async remove(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorMarketQueryDto,
  ) {
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.draftDelete, {
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
    });
  }

  @Post(':id/submit')
  @ApiOperation({
    summary: 'Qoralamani yuborish (`POST /tezkor/orders` bilan ayni yo‘l)',
    description:
      'Qoralama shu tranzaksiyada yopiladi; ikkinchi marta — 409 `CITY_DRAFT_ALREADY_SUBMITTED`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiParam({ name: 'id', example: '5' })
  @ApiBody({ type: TezkorDraftSubmitDto, required: false })
  async submit(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorDraftSubmitDto,
    @Query() query: TezkorMarketQueryDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const requestId = tezkorRequestId(req.user, idempotencyKey);
    const marketId = await tezkorWriteMarket(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.draftSubmit, {
      id: parseId(id),
      market_id: marketId,
      requester: requesterOf(req.user),
      request_id: requestId,
      quote_id: body?.quote_id,
    });
  }
}
