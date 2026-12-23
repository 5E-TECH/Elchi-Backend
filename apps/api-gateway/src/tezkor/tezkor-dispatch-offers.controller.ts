import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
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
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import {
  Roles as RoleEnum,
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_DISPATCH_JOB_ROLES,
  TEZKOR_DISPATCH_OFFER_CMD as CMD,
  TEZKOR_DISPATCH_SYSTEM_CMD,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import {
  tezkorRequestId,
  tezkorSend,
  type TezkorJwtUser,
} from './tezkor-market-scope';
import {
  TezkorDayEndQueryDto,
  TezkorDispatchAssignDto,
  TezkorDispatchJobListQueryDto,
  TezkorDispatchUnassignDto,
  TezkorGpsAlertListQueryDto,
  TezkorOfferRejectDto,
  TezkorOrderDeclineDto,
} from './tezkor-dispatch-offers.dto';
import { TezkorSystemStatusService } from './tezkor-system-status.service';

const ID_RE = /^[1-9]\d{0,18}$/;

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description:
    'Majburiy (1-255 belgi). Takror — keshdagi javob (`idempotent_replay: true`); ishlayotgan takror — 409; ayni kalit boshqa tana bilan — 422.',
} as const;

const OPTIONAL_IDEMPOTENCY_HEADER = {
  ...IDEMPOTENCY_HEADER,
  required: false,
  description:
    'Ixtiyoriy — ilova qayta yuborsa (tarmoq uzilishi) o‘sha javob keladi.',
} as const;

type AuthedRequest = { user: TezkorJwtUser };

const courierOf = (user: TezkorJwtUser): string => {
  const id = String(user?.sub ?? '').trim();
  if (!ID_RE.test(id)) throw new BadRequestException('Kuryer aniqlanmadi');
  return id;
};

const requesterOf = (user: TezkorJwtUser) => ({
  id: String(user?.sub ?? ''),
  roles: Array.isArray(user?.roles) ? user.roles : [],
});

const optionalRequestId = (user: TezkorJwtUser, key?: string) =>
  key ? { request_id: tezkorRequestId(user, key) } : {};

/**
 * Elchi Tezkor (BE-03 PR-B) — kuryer ilovasi: takliflar (K-03) va
 * biriktirilgan buyurtma («Ko'rdim, boshladim», «Bajara olmayman»).
 * Faqat COURIER; `courier_id` — tokendan. Yangi taklif / olib qo'yilgan
 * taklif — socket (`tezkor.offer.new`, `tezkor.offer.withdrawn`,
 * `tezkor.order.assigned`, `tezkor.order.cancelled`), ilova keyin
 * `offers/current` ni o'qiydi.
 */
@ApiTags('Tezkor — kuryer')
@ApiBearerAuth()
@Controller('tezkor/courier')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(RoleEnum.COURIER)
export class TezkorCourierOffersGatewayController {
  constructor(@Inject('DISPATCH') private readonly dispatch: ClientProxy) {}

  @Get('offers/current')
  @ApiOperation({
    summary: 'Joriy taklif va biriktirilgan buyurtmalar',
    description:
      '`offer` — ochiq taklif (yo‘q — null): `expires_at`, `seconds_left`, o‘lcham, tezkor/standart, olish nuqtasi (koordinata), topshirish — faqat tuman va yo‘l masofasi (aniq manzil qabul qilingandan keyin), `cash_to_collect` (qo‘lga oladigan naqd), `earning` (taklifdagi daromad surati; tarif komponentlari hali yo‘q — `amount: null`, `status: tariff_pending`). `assignments[]` — biriktirilgan buyurtmalar (`ack_due_at` — shtat kuryeri «Ko‘rdim, boshladim» muddati).',
  })
  @ApiOkResponse({ description: '`{ offer, assignments }`' })
  current(@Req() req: AuthedRequest) {
    return tezkorSend(
      this.dispatch,
      CMD.offerCurrent,
      { courier_id: courierOf(req.user) },
      'Dispatch',
    );
  }

  @Post('offers/:id/accept')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Taklifni qabul qilish (T-04)',
    description:
      'Bir vaqtda bir nechta kuryer — faqat bittasi oladi. 409: `TEZKOR_OFFER_EXPIRED` (muddat o‘tgan / olib qo‘yilgan), `TEZKOR_OFFER_ALREADY_TAKEN`, `TEZKOR_JOB_NOT_SEARCHING` (buyurtma bekor), `TEZKOR_COURIER_NOT_ELIGIBLE` (`reasons`), `TEZKOR_COD_BLOCKED`. Takror qabul — o‘sha javob.',
  })
  @ApiParam({ name: 'id', example: '81', description: 'Taklif ID' })
  @ApiHeader(OPTIONAL_IDEMPOTENCY_HEADER)
  @ApiOkResponse({
    description: '`{ offer_id, order_id, status, assigned_at, earning }`',
  })
  @ApiNotFoundResponse({ description: '`TEZKOR_OFFER_NOT_FOUND`' })
  @ApiConflictResponse({ description: 'Yuqoridagi kodlar' })
  accept(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.offerAccept,
      {
        id,
        courier_id: courierOf(req.user),
        ...optionalRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('offers/:id/reject')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Taklifni rad etish',
    description:
      '`reason` ixtiyoriy: far / too_big / too_much_cash / other. Rad etilgan kuryerga shu buyurtma qayta taklif qilinmaydi.',
  })
  @ApiParam({ name: 'id', example: '81', description: 'Taklif ID' })
  @ApiHeader(OPTIONAL_IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorOfferRejectDto, required: false })
  @ApiOkResponse({ description: '`{ offer_id, status, reject_reason }`' })
  @ApiNotFoundResponse({ description: '`TEZKOR_OFFER_NOT_FOUND`' })
  @ApiConflictResponse({ description: '`TEZKOR_OFFER_EXPIRED`' })
  reject(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorOfferRejectDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.offerReject,
      {
        id,
        courier_id: courierOf(req.user),
        reason: body?.reason,
        ...optionalRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('orders/:id/ack')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Shtat kuryeri: «Ko‘rdim, boshladim»',
    description:
      'Taklifsiz biriktirilgan buyurtmani tasdiqlash (`ack_due_at` gacha). Takror — o‘sha `acked_at`. Biriktirilmagan — 409 `TEZKOR_ORDER_NOT_ASSIGNED`.',
  })
  @ApiParam({ name: 'id', example: '1201', description: 'Buyurtma ID' })
  @ApiHeader(OPTIONAL_IDEMPOTENCY_HEADER)
  @ApiOkResponse({ description: '`{ order_id, acked_at }`' })
  @ApiConflictResponse({ description: '`TEZKOR_ORDER_NOT_ASSIGNED`' })
  ack(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.orderAck,
      {
        id,
        courier_id: courierOf(req.user),
        ...optionalRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('orders/:id/decline')
  @HttpCode(200)
  @ApiOperation({
    summary: '«Bajara olmayman» (T-05)',
    description:
      'Buyurtma qidiruvga qaytadi, shu kuryerga qayta taklif qilinmaydi. `reason` majburiy. Biriktirilmagan — 409 `TEZKOR_ORDER_NOT_ASSIGNED`.',
  })
  @ApiParam({ name: 'id', example: '1201', description: 'Buyurtma ID' })
  @ApiHeader(OPTIONAL_IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorOrderDeclineDto })
  @ApiOkResponse({ description: '`{ order_id, status: searching }`' })
  @ApiConflictResponse({ description: '`TEZKOR_ORDER_NOT_ASSIGNED`' })
  decline(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorOrderDeclineDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.orderDecline,
      {
        id,
        courier_id: courierOf(req.user),
        reason: body.reason,
        comment: body.comment,
        ...optionalRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }
}

/**
 * Elchi Tezkor (BE-03 PR-B) — dispetcher: qidiruv ishlari, takliflar
 * tarixi va qo'lda biriktirish. Rollar: dispetcher, katta dispetcher,
 * admin, superadmin. Naqd limitidan oshirish — faqat katta dispetcher /
 * admin (sabab bilan).
 */
@ApiTags('Tezkor — dispetcher')
@ApiBearerAuth()
@Controller('tezkor/dispatch/jobs')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_DISPATCH_JOB_ROLES)
export class TezkorDispatchJobsGatewayController {
  constructor(
    @Inject('DISPATCH') private readonly dispatch: ClientProxy,
    @Inject('ORDER') private readonly order: ClientProxy,
    private readonly status: TezkorSystemStatusService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Qidiruv ishlari',
    description:
      '`status` (yo‘q — faollari), `escalated=true` — T-03 bo‘lganlar, `ack_overdue=true` — J-06 «Ko‘rdim» bosilmaganlar. Tartib: eskalatsiya / «Ko‘rdim» kechikkan, tezkor, eskisi oldin. `meta: { page, limit, total }`. Qo‘lda rejimda (`GET /tezkor/system/status` → `auto_dispatch: off`) `status` yo‘q yoki `searching` bo‘lsa — order-service navbati (`source: order`, qidiruv + eskalatsiya, eskisi oldin).',
  })
  @ApiOkResponse({ description: '`{ items, meta, source? }`' })
  list(@Query() query: TezkorDispatchJobListQueryDto) {
    if (
      this.status.autoDispatchOff() &&
      (!query.status || query.status === 'searching')
    ) {
      return tezkorSend(
        this.order,
        TEZKOR_CITY_ORDER_CMD.manualQueue,
        { page: query.page, limit: query.limit },
        'Buyurtma',
      );
    }
    return tezkorSend(this.dispatch, CMD.jobList, { ...query }, 'Dispatch');
  }

  @Get(':orderId')
  @ApiOperation({
    summary: 'Ish va takliflar tarixi',
    description:
      'Radius, urinishlar, eskalatsiya, biriktirish, `cash_override` (limitdan oshirish auditi), `offers[]` (kuryer, holat, ball tafsiloti, rad etish sababi).',
  })
  @ApiParam({ name: 'orderId', example: '1201' })
  @ApiOkResponse({ description: 'Ish' })
  @ApiNotFoundResponse({ description: '`TEZKOR_JOB_NOT_FOUND`' })
  get(@Param('orderId') orderId: string) {
    return tezkorSend(this.dispatch, CMD.jobGet, { id: orderId }, 'Dispatch');
  }

  @Post(':orderId/assign')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Qo‘lda biriktirish (T-04)',
    description:
      'Shtat kuryeri — darhol (`outcome: assigned`, «Ko‘rdim» taymeri); o‘zini o‘zi band — dispetcher taklifi (`outcome: offered`). Hech kim chetlab o‘tmaydi: 409 `TEZKOR_COD_BLOCKED`, 409 `TEZKOR_TRANSPORT_SIZE_MISMATCH`, 409 `TEZKOR_COURIER_NOT_ELIGIBLE` (`reasons`: smena, holat, profil, qurilma, band). Chetlab o‘tiladi: radius, eski GPS, oldin rad etgan, ish kuni oxiri. Naqd limiti: sababsiz — 409 `TEZKOR_CASH_LIMIT_EXCEEDED`; dispetcher sabab bersa — 403 `TEZKOR_CASH_OVERRIDE_FORBIDDEN`; katta dispetcher — ≤ `cash_override_max_pct` %.',
  })
  @ApiParam({ name: 'orderId', example: '1201' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorDispatchAssignDto })
  @ApiOkResponse({ description: 'Ish (`outcome`)' })
  @ApiForbiddenResponse({ description: '`TEZKOR_CASH_OVERRIDE_FORBIDDEN`' })
  @ApiConflictResponse({ description: 'Yuqoridagi kodlar' })
  assign(
    @Req() req: AuthedRequest,
    @Param('orderId') orderId: string,
    @Body() body: TezkorDispatchAssignDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const requestId = tezkorRequestId(req.user, idempotencyKey);
    if (this.status.autoDispatchOff()) {
      // DP-09: dispatch ishlamayapti — order-service o'zi tekshiradi va T-04.
      return tezkorSend(
        this.order,
        TEZKOR_CITY_ORDER_CMD.assignManual,
        {
          order_id: orderId,
          courier_id: body.courier_id,
          cash_override_reason: body.cash_override_reason,
          requester: requesterOf(req.user),
          request_id: requestId,
        },
        'Buyurtma',
      );
    }
    return tezkorSend(
      this.dispatch,
      CMD.jobAssignManual,
      {
        id: orderId,
        courier_id: body.courier_id,
        cash_override_reason: body.cash_override_reason,
        requester: requesterOf(req.user),
        request_id: requestId,
      },
      'Dispatch',
    );
  }

  @Post(':orderId/unassign')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Biriktirishni olish (dispetcher T-05)',
    description:
      'Faqat tovar olinguncha (`city_status = assigned`): buyurtma qidiruvga qaytadi, kuryer shu buyurtmadan chiqariladi va `tezkor.order.unassigned` oladi. Qachon: J-06 «Ko‘rdim» bosilmadi (`no_ack`), aloqa yo‘q (`gps_lost`), kuryer so‘radi (`courier_request`), `other` (izoh majburiy). 409: `TEZKOR_ORDER_NOT_ASSIGNED`, `TEZKOR_UNASSIGN_NOT_ALLOWED` (`city_status` — tovar olingan / yopilgan).',
  })
  @ApiParam({ name: 'orderId', example: '1201' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorDispatchUnassignDto })
  @ApiOkResponse({ description: 'Ish (`unassigned_courier_id`)' })
  @ApiConflictResponse({
    description: '`TEZKOR_ORDER_NOT_ASSIGNED`, `TEZKOR_UNASSIGN_NOT_ALLOWED`',
  })
  unassign(
    @Req() req: AuthedRequest,
    @Param('orderId') orderId: string,
    @Body() body: TezkorDispatchUnassignDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.jobUnassign,
      {
        id: orderId,
        reason: body.reason,
        comment: body.comment,
        requester: requesterOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }
}

/**
 * Elchi Tezkor (BE-03 PR-C) — dispetcher paneli: «aloqa yo'q» (E-05, J-02)
 * ogohlantirishlari va J-08 kun oxiri ro'yxati (E-18). Rollar —
 * dispetcher, katta dispetcher, admin, superadmin.
 */
@ApiTags('Tezkor — dispetcher')
@ApiBearerAuth()
@Controller('tezkor/dispatch')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_DISPATCH_JOB_ROLES)
export class TezkorDispatchMonitorGatewayController {
  constructor(@Inject('DISPATCH') private readonly dispatch: ClientProxy) {}

  @Get('gps-alerts')
  @ApiOperation({
    summary: '«Aloqa yo‘q» ogohlantirishlari (E-05)',
    description:
      'J-02: buyurtma yoki naqd bor kuryer `gps_silent_alert_minutes` (sukut 5) jim — `stage: alert`; yana `gps_silent_release_minutes` (10) — `stage: escalated` (tovar olinmagan buyurtmalar qidiruvga qaytarilgan, qolganlari — katta dispetcherga). Element: `{courier_id, stage, work_state, last_seen_at, silent_seconds, lat, lng, alert_at, escalated_at, acked_at, acked_by, active_orders, cash_on_hand, order_ids[]}`. Socket: `tezkor.dispatch.gps_alert`.',
  })
  @ApiOkResponse({ description: '`{ items, meta }`' })
  gpsAlerts(@Query() query: TezkorGpsAlertListQueryDto) {
    return tezkorSend(
      this.dispatch,
      TEZKOR_DISPATCH_SYSTEM_CMD.gpsAlertList,
      { ...query },
      'Dispatch',
    );
  }

  @Post('couriers/:courierId/gps-alert/ack')
  @HttpCode(200)
  @ApiOperation({
    summary: '«Aloqa yo‘q» — ko‘rdim',
    description:
      'Panel belgisi (kim, qachon); J-02 bosqichlarini to‘xtatmaydi. Ochiq ogohlantirish yo‘q — 404 `TEZKOR_GPS_ALERT_NOT_FOUND`.',
  })
  @ApiParam({ name: 'courierId', example: '305' })
  @ApiHeader(OPTIONAL_IDEMPOTENCY_HEADER)
  @ApiOkResponse({ description: '`{ courier_id, stage, acked_at }`' })
  @ApiNotFoundResponse({ description: '`TEZKOR_GPS_ALERT_NOT_FOUND`' })
  gpsAlertAck(
    @Req() req: AuthedRequest,
    @Param('courierId') courierId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      TEZKOR_DISPATCH_SYSTEM_CMD.gpsAlertAck,
      {
        courier_id: courierId,
        requester: requesterOf(req.user),
        ...optionalRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Get('day-end')
  @ApiOperation({
    summary: 'Kun oxiri ro‘yxati (J-08, E-18)',
    description:
      '21:00 dan keyin (taqvim `work_end`) J-08 bir marta tuzadi: `report: { date, created_at, searching[], assigned[], couriers_with_orders[] }`. Hali tuzilmagan — `ready: false`. Socket: `tezkor.dispatch.day_end`.',
  })
  @ApiOkResponse({ description: '`{ date, ready, report }`' })
  dayEnd(@Query() query: TezkorDayEndQueryDto) {
    return tezkorSend(
      this.dispatch,
      TEZKOR_DISPATCH_SYSTEM_CMD.dayEndGet,
      { date: query.date },
      'Dispatch',
    );
  }
}

/**
 * Elchi Tezkor (BE-03 PR-C) — tizim holati (J-35, DP-09): panel banneri
 * «Avtomatik tanlash o'chiq». Socket: `tezkor.system.status` (holat
 * almashganda, `role:*` xonalari).
 */
@ApiTags('Tezkor — dispetcher')
@ApiBearerAuth()
@Controller('tezkor/system')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_DISPATCH_JOB_ROLES)
export class TezkorSystemGatewayController {
  constructor(private readonly status: TezkorSystemStatusService) {}

  @Get('status')
  @ApiOperation({
    summary: 'Tizim holati (avtomatik tanlash)',
    description:
      '`auto_dispatch: on | off` — off: dispatch javob bermayapti yoki J-01 to‘xtagan / navbat kechikmoqda (ketma-ket 2 tekshiruv, har 10 s). Off paytida qo‘lda biriktirish order-service orqali ishlaydi (smena, GPS, qo‘ldagi naqd, finance COD bloki tekshirilmaydi — javobda `unchecked`), ro‘yxat — order navbati. `dispatch: { reachable, healthy, reasons[] (unreachable | tick_disabled | tick_stale | queue_lag), tick_age_seconds, lag_seconds, manual_mode{active, since, until} }`, `changed_at`, `checked_at`, `monitor_enabled`.',
  })
  @ApiOkResponse({ description: 'Holat' })
  get() {
    return { success: true, data: this.status.snapshot() };
  }
}
