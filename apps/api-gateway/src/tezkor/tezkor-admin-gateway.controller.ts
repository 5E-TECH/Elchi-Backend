import {
  BadRequestException,
  Body,
  Controller,
  GatewayTimeoutException,
  Get,
  HttpCode,
  Inject,
  Logger,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  RMQ_GATEWAY_TIMEOUT,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_CITY_ADMIN_CMD,
  TEZKOR_CITY_ADMIN_READ_ROLES,
  TEZKOR_CITY_ADMIN_WRITE_ROLES,
  TEZKOR_SETTINGS_CMD,
  TEZKOR_SETTINGS_ENTITY_TYPE,
  TEZKOR_SETTINGS_READ_ROLES,
  TEZKOR_SETTINGS_WRITE_ROLES,
  type TezkorSettingsGroup,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import { TezkorApprovalResponseDto } from './tezkor.dto';
import {
  TezkorCalendarPutRequestDto,
  TezkorCutoffPutRequestDto,
  TezkorFallbackDistancesPutRequestDto,
  TezkorFallbackListQueryDto,
  TezkorServiceAreaPutRequestDto,
  TezkorTariffCalculateRequestDto,
  TezkorTariffCalculateResponseDto,
  TezkorTariffListQueryDto,
  TezkorTariffListResponseDto,
  TezkorTariffProposeRequestDto,
  TezkorTariffProposeResponseDto,
  TezkorTariffResponseDto,
} from './tezkor-admin.dto';

interface JwtUser {
  sub: string;
  roles?: string[];
}

type Envelope = { data?: unknown } | null | undefined;

const ID_RE = /^[1-9]\d{0,18}$/;
/** Ochiq so'rovni olish — ixtiyoriy, qisqa (sahifa baribir qaytadi). */
const PENDING_LOOKUP_TIMEOUT_MS = 3_000;

const requesterOf = (user: JwtUser) => ({
  id: String(user.sub),
  roles: user.roles ?? [],
});

/**
 * Elchi Tezkor (BE-02 PR-C) — admin: tarif (2 bosqichli), xizmat hududi,
 * zaxira masofa jadvali (darhol, audit), ish kalendari va cut-off
 * (`tezkor_settings` guruhlari ustida tipli qobiq, 2 bosqichli).
 * `TEZKOR_ENABLED=false` — 404.
 */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor/admin')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
export class TezkorAdminGatewayController {
  private readonly logger = new Logger(TezkorAdminGatewayController.name);

  constructor(
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
  ) {}

  /* ─── tarif ─── */

  @Get('tariffs')
  @Roles(...TEZKOR_CITY_ADMIN_READ_ROLES)
  @ApiOperation({
    summary: 'Tezkor tarif versiyalari (eng yangisi birinchi)',
    description:
      '`is_active` — hozir narx shu versiya bilan; `is_scheduled` — tasdiqlangan, `effective_from` hali kelmagan. `status`: pending (qoralama, tasdiq kutmoqda), approved, rejected, cancelled.',
  })
  @ApiOkResponse({ type: TezkorTariffListResponseDto })
  listTariffs(@Query() query: TezkorTariffListQueryDto) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.tariffList,
      { status: query.status, limit: query.limit },
      'Logistika',
    );
  }

  @Post('tariffs/calculate')
  @HttpCode(200)
  @Roles(...TEZKOR_CITY_ADMIN_READ_ROLES)
  @ApiOperation({
    summary: 'Tarif kalkulyatori (AD-02)',
    description:
      "Qoralama `params` yoki `tariff_version_id` (bo'sh — amaldagi tarif) bilan narx: do'kon narxi bilan BIR XIL formula (`computeCityFee`). Hech narsa saqlanmaydi.",
  })
  @ApiBody({ type: TezkorTariffCalculateRequestDto })
  @ApiOkResponse({ type: TezkorTariffCalculateResponseDto })
  calculate(@Body() dto: TezkorTariffCalculateRequestDto) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.tariffCalculate,
      { ...dto },
      'Logistika',
    );
  }

  @Get('tariffs/:id')
  @Roles(...TEZKOR_CITY_ADMIN_READ_ROLES)
  @ApiOperation({ summary: 'Bitta tarif versiyasi' })
  @ApiParam({ name: 'id', example: '3' })
  @ApiOkResponse({ type: TezkorTariffResponseDto })
  getTariff(@Param('id') id: string) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.tariffGet,
      { id: this.id(id) },
      'Logistika',
    );
  }

  @Post('tariffs')
  @Roles(...TEZKOR_CITY_ADMIN_WRITE_ROLES)
  @ApiOperation({
    summary: 'Yangi tarif versiyasini taklif qilish (2 bosqichli)',
    description:
      "Tarif DARHOL o'zgarmaydi: `city_tariff_version(status = pending)` qoralama va `approval_request(kind = tariff_change)` yaratiladi (201). BOSHQA admin/superadmin `POST /tezkor/approvals/:id/approve` qilgach versiya `approved` bo'ladi va `effective_from` (yoki tasdiq vaqti) dan narx shu bilan hisoblanadi; rad / bekor — qoralama `rejected` / `cancelled`. Xatolar: 400 `CITY_TARIFF_PARAMS_INVALID` (`field`), 409 `CITY_TARIFF_PENDING_EXISTS` (`tariff_version_id`, `approval_id`), 409 `APPROVAL_PENDING_EXISTS`, 503 — moliya javob bermadi.",
  })
  @ApiBody({ type: TezkorTariffProposeRequestDto })
  @ApiCreatedResponse({ type: TezkorTariffProposeResponseDto })
  proposeTariff(
    @Body() dto: TezkorTariffProposeRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.tariffPropose,
      {
        params: dto.params,
        effective_from: dto.effective_from,
        reason: dto.reason,
        requester: requesterOf(req.user),
      },
      'Logistika',
    );
  }

  /* ─── xizmat hududi ─── */

  @Get('service-area')
  @Roles(...TEZKOR_CITY_ADMIN_READ_ROLES)
  @ApiOperation({
    summary: 'Xizmat hududi: faol poligon(lar) va oxirgi versiyalar',
  })
  getServiceArea() {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.serviceAreaGet,
      {},
      'Logistika',
    );
  }

  @Put('service-area')
  @Roles(...TEZKOR_CITY_ADMIN_WRITE_ROLES)
  @ApiOperation({
    summary: 'Xizmat hududini almashtirish (darhol, audit bilan)',
    description:
      "Dizayn bo'yicha 2 bosqichli EMAS: shu nomdagi faol versiya o'chadi, yangisi (`version + 1`) darhol faol. `activity_logs` — eski va yangi poligon. Xato — 400 `CITY_SERVICE_AREA_INVALID` (`field`).",
  })
  @ApiBody({ type: TezkorServiceAreaPutRequestDto })
  putServiceArea(
    @Body() dto: TezkorServiceAreaPutRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.serviceAreaPut,
      { ...dto, requester: requesterOf(req.user) },
      'Logistika',
    );
  }

  /* ─── zaxira masofa jadvali ─── */

  @Get('fallback-distances')
  @Roles(...TEZKOR_CITY_ADMIN_READ_ROLES)
  @ApiOperation({
    summary: 'Zaxira masofa jadvali (tuman → tuman, metr)',
    description:
      'Yandex javob bermaganda narx shu jadvaldan (`price_source = fallback_table`, `price_needs_review = true`).',
  })
  listFallback(@Query() query: TezkorFallbackListQueryDto) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.fallbackList,
      { district_id: query.district_id },
      'Logistika',
    );
  }

  @Put('fallback-distances')
  @Roles(...TEZKOR_CITY_ADMIN_WRITE_ROLES)
  @ApiOperation({
    summary:
      'Zaxira masofa jadvalini ommaviy yangilash (upsert, darhol, audit)',
    description:
      'Xatolar: 400 `CITY_FALLBACK_DISTANCE_INVALID` (`field`, `index`), 400 `CITY_DISTRICT_NOT_FOUND` (`district_ids`).',
  })
  @ApiBody({ type: TezkorFallbackDistancesPutRequestDto })
  putFallback(
    @Body() dto: TezkorFallbackDistancesPutRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.send(
      this.logisticsClient,
      TEZKOR_CITY_ADMIN_CMD.fallbackPut,
      {
        items: dto.items.map((item) => ({ ...item })),
        symmetric: dto.symmetric === true,
        reason: dto.reason,
        requester: requesterOf(req.user),
      },
      'Logistika',
    );
  }

  /* ─── ish kalendari va cut-off (tezkor_settings) ─── */

  @Get('calendar')
  @Roles(...TEZKOR_SETTINGS_READ_ROLES)
  @ApiOperation({
    summary:
      'Ish kalendari va cut-off: faol qiymat va tasdiq kutayotgan o‘zgarish',
    description:
      "`tezkor_settings` guruhlari `calendar` va `cutoff` ustida qobiq (`GET /tezkor/admin/settings/:group` bilan bir xil ma'lumot).",
  })
  async getCalendar() {
    const groups: TezkorSettingsGroup[] = ['calendar', 'cutoff'];
    const [calendar, cutoff] = await Promise.all(
      groups.map(async (group) => {
        const [res, pending] = await Promise.all([
          this.send(
            this.orderClient,
            TEZKOR_SETTINGS_CMD.get,
            { group, limit: 5 },
            'Buyurtma',
          ),
          this.pendingFor(group),
        ]);
        const data = (res as Envelope)?.data as
          Record<string, unknown> | undefined;
        return { active: data?.active ?? null, pending };
      }),
    );
    return {
      statusCode: 200,
      message: 'Tezkor ish kalendari',
      data: { calendar, cutoff },
    };
  }

  @Put('calendar')
  @Roles(...TEZKOR_SETTINGS_WRITE_ROLES)
  @ApiOperation({
    summary: "Ish kalendari o'zgarishini taklif qilish (2 bosqichli)",
    description:
      '`settings_change` (guruh `calendar`) yaratiladi (201); BOSHQA admin tasdiqlagach kuchga kiradi. Xatolar: 400 `TEZKOR_SETTINGS_PAYLOAD_INVALID` (`field`), 409 `APPROVAL_PENDING_EXISTS`.',
  })
  @ApiBody({ type: TezkorCalendarPutRequestDto })
  @ApiCreatedResponse({ type: TezkorApprovalResponseDto })
  @HttpCode(201)
  putCalendar(
    @Body() dto: TezkorCalendarPutRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.propose('calendar', { ...dto.calendar }, dto.reason, req.user);
  }

  @Put('cutoff')
  @Roles(...TEZKOR_SETTINGS_WRITE_ROLES)
  @ApiOperation({
    summary: "Cut-off o'zgarishini taklif qilish (2 bosqichli)",
    description:
      "`settings_change` (guruh `cutoff`) yaratiladi (201). Ko'rsatilmagan ixtiyoriy maydon — `null`. Xatolar: 400 `TEZKOR_SETTINGS_PAYLOAD_INVALID` (`field`), 409 `APPROVAL_PENDING_EXISTS`.",
  })
  @ApiBody({ type: TezkorCutoffPutRequestDto })
  @ApiCreatedResponse({ type: TezkorApprovalResponseDto })
  @HttpCode(201)
  putCutoff(
    @Body() dto: TezkorCutoffPutRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.propose('cutoff', { ...dto.cutoff }, dto.reason, req.user);
  }

  // ─── Yordamchilar ───

  private propose(
    group: TezkorSettingsGroup,
    payload: Record<string, unknown>,
    reason: string,
    user: JwtUser,
  ) {
    return this.send(
      this.orderClient,
      TEZKOR_SETTINGS_CMD.propose,
      { group, payload, reason, requester: requesterOf(user) },
      'Buyurtma',
    );
  }

  private id(raw: string): string {
    const id = String(raw ?? '').trim();
    if (!ID_RE.test(id)) {
      throw new BadRequestException("id musbat butun son bo'lishi kerak");
    }
    return id;
  }

  /** Guruhga ochiq `settings_change` so'rovi (yo'q / xato — null). */
  private async pendingFor(group: TezkorSettingsGroup): Promise<unknown> {
    try {
      const res = await firstValueFrom(
        this.financeClient
          .send<unknown>(
            { cmd: TEZKOR_APPROVAL_CMD.list },
            {
              status: 'pending',
              kind: 'settings_change',
              entity_type: TEZKOR_SETTINGS_ENTITY_TYPE,
              entity_id: group,
              limit: 1,
            },
          )
          .pipe(timeout(PENDING_LOOKUP_TIMEOUT_MS)),
      );
      const items = ((res as Envelope)?.data as { items?: unknown[] })?.items;
      return Array.isArray(items) && items.length ? items[0] : null;
    } catch (error: unknown) {
      this.logger.warn(
        `tezkor calendar ${group}: ochiq so'rov olinmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async send(
    client: ClientProxy,
    cmd: string,
    payload: object,
    serviceLabel: string,
  ): Promise<unknown> {
    try {
      return await firstValueFrom(
        client.send({ cmd }, payload).pipe(timeout(RMQ_GATEWAY_TIMEOUT)),
      );
    } catch (error: unknown) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          `${serviceLabel} xizmati vaqtida javob bermadi (timeout)`,
        );
      }
      throw error;
    }
  }
}
