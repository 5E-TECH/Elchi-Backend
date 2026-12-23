import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  GatewayTimeoutException,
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
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import {
  Roles as RoleEnum,
  TEZKOR_DISPATCH_CMD as CMD,
  TEZKOR_SWITCH_READ_ROLES,
  TEZKOR_SWITCH_WRITE_ROLES,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import { TezkorGpsThrottlerGuard } from './tezkor-gps-throttler.guard';
import {
  tezkorRequestId,
  tezkorSend,
  type TezkorJwtUser,
} from './tezkor-market-scope';
import {
  TezkorCourierLocationsDto,
  TezkorCourierPreflightDto,
  TezkorCourierShiftStartDto,
  TezkorSwitchCreateDto,
  TezkorSwitchEndDto,
  TezkorSwitchListQueryDto,
} from './tezkor-dispatch.dto';

const ID_RE = /^[1-9]\d{0,18}$/;
/** GPS — dizayn: RPC 5 s (gateway umumiy 8 s emas). */
export const TEZKOR_GPS_RPC_TIMEOUT_MS = 5_000;

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description:
    'Majburiy (1-255 belgi). Takror — keshdagi javob (`idempotent_replay: true`); ishlayotgan takror — 409; ayni kalit boshqa tana bilan — 422.',
} as const;

const OPTIONAL_IDEMPOTENCY_HEADER = {
  ...IDEMPOTENCY_HEADER,
  required: false,
  description: 'Ixtiyoriy — berilsa takror so‘rov keshdagi javobni oladi.',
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

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer ilovasi: smena (K-02), preflight
 * (K-14), tanaffus, holat, GPS (K-10). Faqat COURIER; `courier_id` —
 * tokendan. Tasdiqlangan Tezkor profili yo'q yoki pilotda HQ kuryeri
 * emas — 403 `TEZKOR_COURIER_NOT_APPROVED` (`reason`).
 * `TEZKOR_ENABLED=false` — 404.
 */
@ApiTags('Tezkor — kuryer')
@ApiBearerAuth()
@Controller('tezkor/courier')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(RoleEnum.COURIER)
export class TezkorCourierGatewayController {
  constructor(@Inject('DISPATCH') private readonly dispatch: ClientProxy) {}

  @Get('state')
  @ApiOperation({
    summary:
      'Ish holati, smena, tanaffus, COD bloki, taklif kelmaslik sabablari',
    description:
      '`eligibility` — Tezkor’da ishlash huquqi (`reason`: no_profile / application_not_approved / pilot_hq_only / user_inactive). `no_offer_reasons` — not_on_shift, on_break, on_order, emergency, blocked, gps_stale, outside_hours (`mock_suspected` — faqat ma’lumot, taklifni to‘xtatmaydi)',
  })
  @ApiOkResponse({ description: 'Kuryer holati' })
  state(@Req() req: AuthedRequest) {
    return tezkorSend(
      this.dispatch,
      CMD.courierState,
      { courier_id: courierOf(req.user) },
      'Dispatch',
    );
  }

  @Post('shift/preflight')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Smena oldi tekshiruvi (K-14)',
    description:
      'Qurilma (ruxsatlar, GPS, batareya, mock, versiya) + server (qurilma tasdig‘i, akkaunt, ish vaqti, naqd limiti, COD bloki, sanitariya) tekshiruvlari ro‘yxati: `checks[]` (`code`, `ok`, `severity` blocker/warning), `failed[]`, `warnings[]`, `valid_until`. 200 — `ok=false` ham; smena ochish uchun oxirgi preflight o‘tgan bo‘lishi kerak.',
  })
  @ApiHeader(OPTIONAL_IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorCourierPreflightDto })
  @ApiOkResponse({ description: 'Tekshiruvlar natijasi' })
  @ApiForbiddenResponse({ description: '`TEZKOR_COURIER_NOT_APPROVED`' })
  preflight(
    @Req() req: AuthedRequest,
    @Body() body: TezkorCourierPreflightDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.shiftPreflight,
      {
        courier_id: courierOf(req.user),
        device: body,
        ...(idempotencyKey
          ? { request_id: tezkorRequestId(req.user, idempotencyKey) }
          : {}),
      },
      'Dispatch',
    );
  }

  @Post('shift/start')
  @ApiOperation({
    summary: 'Smenani ochish (K-02)',
    description:
      'Oxirgi preflight shu qurilmadan, o‘tgan va `preflight_valid_minutes` (sukut 10) ichida bo‘lishi kerak — aks holda 409 `SHIFT_PREFLIGHT_REQUIRED` (`reason`: missing/expired/device_mismatch) yoki `SHIFT_PREFLIGHT_FAILED` (`failed[]`). Server tekshiruvlari qayta: qurilma — 403 `DEVICE_NOT_APPROVED`. Smena ochiq bo‘lsa — 200 `already_open: true`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorCourierShiftStartDto })
  @ApiCreatedResponse({ description: 'Smena ochildi — kuryer holati' })
  @ApiConflictResponse({
    description:
      '`SHIFT_PREFLIGHT_REQUIRED`, `SHIFT_PREFLIGHT_FAILED`, `COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED`',
  })
  @ApiForbiddenResponse({
    description: '`TEZKOR_COURIER_NOT_APPROVED`, `DEVICE_NOT_APPROVED`',
  })
  start(
    @Req() req: AuthedRequest,
    @Body() body: TezkorCourierShiftStartDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.shiftStart,
      {
        ...body,
        courier_id: courierOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('shift/end')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Smenani yopish (K-02)',
    description:
      'Faol Tezkor buyurtma yoki qaytarish bor — 409 `ACTIVE_ORDERS_EXIST` (`count`); smena yo‘q — 409 `SHIFT_NOT_OPEN`. Ochiq tanaffus yopiladi; javobda onlayn/tanaffus soniyalari va `cash_reminder` (qo‘lda naqd bo‘lsa).',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiOkResponse({ description: 'Smena yakuni' })
  @ApiConflictResponse({
    description: '`ACTIVE_ORDERS_EXIST`, `SHIFT_NOT_OPEN`',
  })
  end(
    @Req() req: AuthedRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.shiftEnd,
      {
        courier_id: courierOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('shift/break/start')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Tanaffus boshlash',
    description:
      'Kuniga `break_max_per_day` (sukut 3) marta, har biri ≤ `break_max_minutes` (sukut 30). Limit — 409 `BREAK_LIMIT_REACHED` (`used`, `max_per_day`). Kutilayotgan taklif bekor bo‘ladi.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiOkResponse({ description: 'Kuryer holati (`work_state = break`)' })
  @ApiConflictResponse({
    description:
      '`BREAK_LIMIT_REACHED`, `SHIFT_NOT_OPEN`, `COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED`',
  })
  breakStart(
    @Req() req: AuthedRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.breakStart,
      {
        courier_id: courierOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('shift/break/end')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Tanaffusni tugatish',
    description:
      'Faol buyurtma bo‘lsa `on_order`, aks holda `online`. Tanaffusda emas — 409 `BREAK_NOT_ACTIVE`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiOkResponse({ description: 'Kuryer holati' })
  @ApiConflictResponse({ description: '`BREAK_NOT_ACTIVE`' })
  breakEnd(
    @Req() req: AuthedRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.breakEnd,
      {
        courier_id: courierOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post('locations')
  @HttpCode(200)
  @UseGuards(TezkorGpsThrottlerGuard)
  @ApiOperation({
    summary: 'GPS paket (K-10): ≤ 20 nuqta, har 15 s',
    description:
      'Har doim 200 (paket shakli noto‘g‘ri bo‘lsa — 400): `accepted`, `duplicates` (takror — jim), `rejected` (`{ sabab: soni }` — invalid, future, too_old, before_shift, low_accuracy, mock, impossible_jump, no_shift). Rad etilgan nuqtalarni qayta yubormang. Soxta joylashuv / imkonsiz sakrash trekka yozilmaydi — dispetcherga signal. Kuryer bo‘yicha limit (sukut 40/min) — 429.',
  })
  @ApiBody({ type: TezkorCourierLocationsDto })
  @ApiOkResponse({
    description:
      '`{ accepted, duplicates, rejected, shift_open, server_time }`',
  })
  @ApiTooManyRequestsResponse({ description: 'Kuryer bo‘yicha limit' })
  async locations(
    @Req() req: AuthedRequest,
    @Body() body: TezkorCourierLocationsDto,
  ) {
    return tezkorSendWithTimeout(
      this.dispatch,
      CMD.locationIngest,
      { courier_id: courierOf(req.user), points: body.points },
      TEZKOR_GPS_RPC_TIMEOUT_MS,
    );
  }
}

/**
 * Elchi Tezkor (BE-03 PR-A) — pauza kalitlari (DP-07). Ko'rish:
 * dispetcher, katta dispetcher, admin; yoqish / o'chirish — faqat katta
 * dispetcher va admin. `reason_internal` faqat shu yerda (xodimlar);
 * do'konga — `public_text_key` umumiy matni (`SERVICE_PAUSED`).
 */
@ApiTags('Tezkor — dispetcher')
@ApiBearerAuth()
@Controller('tezkor/dispatch/switches')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_SWITCH_READ_ROLES)
export class TezkorDispatchSwitchesGatewayController {
  constructor(@Inject('DISPATCH') private readonly dispatch: ClientProxy) {}

  @Get()
  @ApiOperation({
    summary: 'Pauza kalitlari ro‘yxati',
    description:
      '`status=active` (sukut) — hozir amaldagilar; `all` — oxirgilari. Ichki sabab (`reason_internal`) bilan; `public_text_keys` — ruxsat etilgan umumiy matn kalitlari.',
  })
  @ApiOkResponse({ description: '`{ items, status, public_text_keys }`' })
  list(@Query() query: TezkorSwitchListQueryDto) {
    return tezkorSend(this.dispatch, CMD.switchList, { ...query }, 'Dispatch');
  }

  @Post()
  @Roles(...TEZKOR_SWITCH_WRITE_ROLES)
  @ApiOperation({
    summary: 'Pauza yoqish (DP-07)',
    description:
      '`scope`: all | express | district (`district_id`). Ichki sabab majburiy. `duration_minutes` berilsa — o‘zi tugaydi. Shu doirada faol pauza bor — 409 `SERVICE_SWITCH_ALREADY_ACTIVE` (`switch_id`). Scope ichida yangi buyurtma — 409 `SERVICE_PAUSED` (do‘konga umumiy matn).',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorSwitchCreateDto })
  @ApiCreatedResponse({ description: 'Yaratilgan pauza' })
  @ApiConflictResponse({ description: '`SERVICE_SWITCH_ALREADY_ACTIVE`' })
  set(
    @Req() req: AuthedRequest,
    @Body() body: TezkorSwitchCreateDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return tezkorSend(
      this.dispatch,
      CMD.switchSet,
      {
        ...body,
        requester: requesterOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }

  @Post(':id/end')
  @HttpCode(200)
  @Roles(...TEZKOR_SWITCH_WRITE_ROLES)
  @ApiOperation({
    summary: 'Pauzani o‘chirish',
    description:
      'Allaqachon tugagan bo‘lsa — 200 `already_ended: true`. Topilmasa — 404 `SERVICE_SWITCH_NOT_FOUND`.',
  })
  @ApiParam({ name: 'id', example: '5' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: TezkorSwitchEndDto, required: false })
  @ApiOkResponse({ description: 'Tugatilgan pauza' })
  @ApiNotFoundResponse({ description: '`SERVICE_SWITCH_NOT_FOUND`' })
  end(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: TezkorSwitchEndDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.clear(req, id, body?.note, idempotencyKey);
  }

  @Delete(':id')
  @Roles(...TEZKOR_SWITCH_WRITE_ROLES)
  @ApiOperation({
    summary:
      'Pauzani o‘chirish (dizayndagi `DELETE` — `POST :id/end` bilan bir xil)',
  })
  @ApiParam({ name: 'id', example: '5' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiOkResponse({ description: 'Tugatilgan pauza' })
  @ApiNotFoundResponse({ description: '`SERVICE_SWITCH_NOT_FOUND`' })
  remove(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.clear(req, id, undefined, idempotencyKey);
  }

  private clear(
    req: AuthedRequest,
    id: string,
    note: string | undefined,
    idempotencyKey: string | undefined,
  ) {
    if (!ID_RE.test(String(id ?? ''))) {
      throw new BadRequestException("id musbat butun son bo'lishi kerak");
    }
    return tezkorSend(
      this.dispatch,
      CMD.switchClear,
      {
        id,
        ...(note ? { note } : {}),
        requester: requesterOf(req.user),
        request_id: tezkorRequestId(req.user, idempotencyKey),
      },
      'Dispatch',
    );
  }
}

/** `tezkorSend` — o'z taym-auti bilan (GPS: 5 s). */
async function tezkorSendWithTimeout(
  client: Pick<ClientProxy, 'send'>,
  cmd: string,
  payload: object,
  timeoutMs: number,
): Promise<unknown> {
  try {
    return await firstValueFrom(
      client.send({ cmd }, payload).pipe(timeout(timeoutMs)),
    );
  } catch (error: unknown) {
    if (error instanceof TimeoutError) {
      throw new GatewayTimeoutException(
        'Dispatch xizmati vaqtida javob bermadi (timeout)',
      );
    }
    throw error;
  }
}
