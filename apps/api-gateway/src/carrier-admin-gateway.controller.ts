import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import { Roles as RoleEnum } from '@app/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { successRes } from '../../../libs/common/helpers/response';
import {
  parseCarrierParcelStatuses,
  toCarrierParcelView,
} from './carrier-parcels-view';
import {
  CarrierActivityResponseDto,
  CarrierParcelsQueryDto,
  CarrierParcelsResponseDto,
  CarrierRequestLogPageResponseDto,
  CarrierRequestsQueryDto,
  CreateCarrierAccountRequestDto,
  SetCarrierActiveRequestDto,
  UpdateCarrierAccountRequestDto,
} from './dto/carrier.swagger.dto';

type AdminRequest = { user?: { sub?: string; roles?: string[] } };

/**
 * create / rotate-key / status(true): integration identity tekshiruvi
 * ≤ 6.5 s (`IDENTITY_ADMIN_OPTS.deadlineMs`) + DB; create'da yana HQ
 * tekshiruvi (filial ≤ 6.5 s + kerak bo'lsa `branch.find_hq` 3 s — jami eng
 * yomon holat ≈ 16 s). Bir martalik kalit javobi
 * yo'qolmasligi uchun (rotate'da eski kalit allaqachon o'chgan bo'ladi)
 * gateway ancha uzoqroq kutadi.
 */
const CARRIER_IDENTITY_TIMEOUT_MS = 20000;

/** «Posilkalar» ro'yxati (order-service, boyitilgan) — sahifa ≤ 100. */
const CARRIER_PARCELS_TIMEOUT_MS = 10_000;
/** Tafsilotdagi «Ulardagi N posilka» soni — tez, aks holda `parcels: null`. */
const CARRIER_PARCELS_SUMMARY_TIMEOUT_MS = 3_000;

type ParcelsSummary = {
  active: number;
  cancelled_held: number;
  total: number;
  active_amount: number;
};

/**
 * Carrier API akkauntlarini boshqarish (admin) — tashqi yetkazuvchi
 * kompaniyaga kurier akkaunti va `X-Api-Key` berish.
 *
 * Bu `/carrier/*` EMAS: bu yerga Elchi adminlari JWT bilan kiradi. Logika
 * integration-service'da (`CarrierAccountService`): kalit hash, kurier
 * tekshiruvi (role = courier, faol), har amal activity-log.
 * Kontrakt va onboarding: docs/public/CARRIER_API.md. Yashirin rollback
 * toggle'i (`rollback_enabled`, faqat shu yerda): docs/ops/carrier-rollback.md.
 */
@ApiTags('Carriers (admin)')
@ApiBearerAuth()
@Controller('admin/carriers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CarrierAdminGatewayController {
  constructor(
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
    /**
     * «Posilkalar» tabi (dizayn `carrier1-detail`): kuryer qo'lidagi
     * buyurtmalar. Ixtiyoriy — yo'q bo'lsa ro'yxat 503, tafsilotda
     * `parcels: null`.
     */
    @Optional() @Inject('ORDER') private readonly orderClient?: ClientProxy,
  ) {}

  /** Akkaunt (kalitsiz) — `courier_user_id` uchun. Topilmasa integration 404 beradi. */
  private async findAccount(id: string): Promise<Record<string, unknown>> {
    const res = await firstValueFrom(
      this.integrationClient
        .send<{
          data?: Record<string, unknown>;
        }>({ cmd: 'integration.carrier.find_one' }, { id })
        .pipe(timeout(8000)),
    );
    return res?.data ?? {};
  }

  /** Kuryer qo'lidagi posilkalar soni va summasi — fail-soft (`null`). */
  private async parcelsSummary(
    courierId: unknown,
  ): Promise<ParcelsSummary | null> {
    const id =
      typeof courierId === 'string' || typeof courierId === 'number'
        ? String(courierId)
        : '';
    if (!this.orderClient || !/^\d+$/.test(id)) return null;
    try {
      const res = await firstValueFrom(
        this.orderClient
          .send<{
            data?: ParcelsSummary;
          }>({ cmd: 'order.courier.held_summary' }, { courier_id: id })
          .pipe(timeout(CARRIER_PARCELS_SUMMARY_TIMEOUT_MS)),
      );
      return res?.data ?? null;
    } catch {
      return null;
    }
  }

  private auditActor(req: AdminRequest) {
    return { id: req.user?.sub ?? null, roles: req.user?.roles ?? [] };
  }

  @Post()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Carrier akkaunt yaratish — kurierga bog‘lanadi, API kalit BIR MARTA qaytadi',
    description:
      'Kuryer — `courier_id` (MAVJUD HQ kuryeri) YOKI `courier` (YANGI kuryer shu amalda HQ’da yaratiladi) — aniq bittasi, aks holda 400. ' +
      'Mavjud kurier — faqat HQ kuryeri (HQ `branch_users`, rol COURIER; ega qarori 2026-11-15); aks holda 400 `data.reason = courier_not_hq` (`details: { courier_id, branch_id | null }`). ' +
      'Filial xizmati javob bermasa — 503 (kuryer HQ’da ekanini tekshirib bo‘lmadi, qayta urinish). Mavjud akkauntlar (rotate-key / status) bu tekshiruvdan o‘tmaydi. ' +
      'Yangi kuryer: telefon band — 400 `data.reason = courier_phone_taken`; boshqa kuryer xatosi — 400 `courier_invalid`; ' +
      'akkaunt yaratilmasa kuryer o‘chiriladi. Javobda `courier_created: true`. Identity javob bermasa — 503 (kuryer yaratilgan bo‘lishi mumkin: kuryerlar ro‘yxatini tekshiring).',
  })
  @ApiBody({ type: CreateCarrierAccountRequestDto })
  create(
    @Body() dto: CreateCarrierAccountRequestDto,
    @Req() req: AdminRequest,
  ) {
    return firstValueFrom(
      this.integrationClient
        .send(
          { cmd: 'integration.carrier.create' },
          { ...dto, requester: this.auditActor(req) },
        )
        .pipe(timeout(CARRIER_IDENTITY_TIMEOUT_MS)),
    );
  }

  @Get()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Carrier akkauntlar ro‘yxati (kalitsiz)' })
  list() {
    return firstValueFrom(
      this.integrationClient
        .send({ cmd: 'integration.carrier.list' }, {})
        .pipe(timeout(8000)),
    );
  }

  @Get(':id')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Bitta carrier akkaunt (kalitsiz) + standart status lug‘ati',
    description:
      'Ro‘yxatdagi ko‘rinish (`status_map` — saqlangan lug‘at yoki `null`) va `status_map_defaults` — ' +
      '`status_map: null` bo‘lsa «Status lug‘ati» jadvali shu qiymatlar bilan ochiladi.',
  })
  @ApiParam({ name: 'id' })
  async findOne(@Param('id') id: string) {
    const response = await firstValueFrom(
      this.integrationClient
        .send<{
          data?: Record<string, unknown>;
        }>({ cmd: 'integration.carrier.find_one' }, { id })
        .pipe(timeout(8000)),
    );
    if (!this.orderClient || !response?.data) return response;
    /**
     * «Ulardagi posilkalar: N ta · summa» (dizayn `carrier1-detail`) —
     * kuryer qo'lidagi posilkalar (`parcels`, fail-soft `null`). Ro'yxat —
     * `GET /admin/carriers/:id/parcels`.
     */
    response.data.parcels = await this.parcelsSummary(
      response.data.courier_user_id,
    );
    return response;
  }

  /**
   * «POSILKALAR» TABI (dizayn `carrier1-detail`) — akkaunt kuryerida HOZIR
   * turgan posilkalar (`holder_type = COURIER`, `holder_courier_id` = akkaunt
   * kuryeri; GET /orders kuryer doirasi bilan bir xil). Eng yangisi birinchi.
   */
  @Get(':id/parcels')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Kompaniya kuryerida hozir turgan posilkalar (sahifa, holat filtri)',
    description:
      'Holatlar: `on the road`, `waiting`, `waiting_customer` (faol) va `cancelled` (kuryer qo‘lidagi bekor, hali qaytarilmagan). ' +
      '`status` — vergul bilan, berilmasa to‘rttasi; noma’lum qiymat — 400. `summary` — filtrsiz sanoq va faollar summasi ' +
      '(`GET /admin/carriers/:id` dagi `parcels` bilan bir xil; olinmasa `null`). order-service javob bermasa — 503.',
  })
  @ApiParam({ name: 'id' })
  @ApiOkResponse({ type: CarrierParcelsResponseDto })
  async parcels(
    @Param('id') id: string,
    @Query() query: CarrierParcelsQueryDto,
  ) {
    const statuses = parseCarrierParcelStatuses(query.status);
    if (!statuses) {
      throw new BadRequestException(
        "Noma'lum holat — ruxsat: on the road, waiting, waiting_customer, cancelled",
      );
    }
    if (!this.orderClient) {
      throw new ServiceUnavailableException(
        "Buyurtmalar xizmati ulanmagan — qayta urinib ko'ring",
      );
    }
    const account = await this.findAccount(id);
    const courierId =
      typeof account.courier_user_id === 'string' ||
      typeof account.courier_user_id === 'number'
        ? String(account.courier_user_id)
        : '';
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    if (!/^\d+$/.test(courierId)) {
      return successRes(
        { items: [], total: 0, page, limit, summary: null },
        200,
        'carrier parcels',
      );
    }
    const [list, summary] = await Promise.all([
      firstValueFrom(
        this.orderClient
          .send<{
            data?: unknown[];
            total?: number;
          }>(
            { cmd: 'order.find_all_enriched' },
            {
              query: {
                holder_courier_ids: [courierId],
                holder_type: 'COURIER',
                status: statuses,
                page,
                limit,
              },
            },
          )
          .pipe(timeout(CARRIER_PARCELS_TIMEOUT_MS)),
      ).catch(() => {
        throw new ServiceUnavailableException(
          "Buyurtmalar xizmati javob bermadi — qayta urinib ko'ring",
        );
      }),
      this.parcelsSummary(courierId),
    ]);
    const rows = (Array.isArray(list?.data) ? list.data : []).filter(
      (row): row is Record<string, unknown> =>
        !!row && typeof row === 'object',
    );
    return successRes(
      {
        items: rows.map((row) => toCarrierParcelView(row)),
        total: Number(list?.total ?? 0),
        page,
        limit,
        summary,
      },
      200,
      'carrier parcels',
    );
  }

  @Get(':id/requests')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'So‘rovlar jurnali (oxirgi 7 kun, eng yangisi birinchi)',
    description:
      'Kompaniya bizga yuborgan har bir Carrier API so‘rovi: vaqt, amal turi (`kind`), yo‘l naqshi, ' +
      'mantiqiy javob kodi, xato kodi va sabab. Shaxsiy ma’lumot (tana, telefon, ism, QR, kalit) yozilmaydi. ' +
      '`only_errors=true` — faqat javob kodi ≥ 400; `kind` — amal turi bo‘yicha.',
  })
  @ApiParam({ name: 'id' })
  @ApiOkResponse({ type: CarrierRequestLogPageResponseDto })
  requests(@Param('id') id: string, @Query() query: CarrierRequestsQueryDto) {
    return firstValueFrom(
      this.integrationClient
        .send({ cmd: 'integration.carrier.requests' }, { id, ...query })
        .pipe(timeout(8000)),
    );
  }

  @Get(':id/activity')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Faollik: har amal bo‘yicha 24 soat / 7 kun soni, xatolar, oxirgi so‘rov',
    description:
      '`kinds.<token|qr|status|returns|orders|cashbox|scan|payment|debt|ping|other>` — ' +
      '`count_24h`, `count_7d`, `errors_24h`, `errors_7d` (javob ≥ 400), `last_request_at`; `total` — jami. ' +
      '`no_result_alert` — 24 soatda QR/skan bor, natija (`status`) yo‘q (Telegram ogohlantirishi bilan bir xil qoida).',
  })
  @ApiParam({ name: 'id' })
  @ApiOkResponse({ type: CarrierActivityResponseDto })
  activity(@Param('id') id: string) {
    return firstValueFrom(
      this.integrationClient
        .send({ cmd: 'integration.carrier.activity' }, { id })
        .pipe(timeout(8000)),
    );
  }

  @Patch(':id')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Nom, IP ro‘yxati, rollback ruxsati va status lug‘atini yangilash. Kurier va kalit bu yerda o‘zgarmaydi.',
    description:
      '`rollback_enabled` (ixtiyoriy, alohida yoki name/ip_allowlist bilan birga) — kompaniya ' +
      '`status: rollback` yubora oladimi; sukut false, keyingi so‘rovdan kuchga kiradi, ' +
      'activity-log’ga eski → yangi qiymat yoziladi. Kompaniyaga berilgan hujjatda rollback ' +
      'YASHIRIN — yoqishdan oldin docs/ops/carrier-rollback.md. ' +
      '`status_map` — Courier API status lug‘ati (to‘liq jadval yoki `null` = standart); yaroqsiz — 400.',
  })
  @ApiParam({ name: 'id' })
  @ApiBody({ type: UpdateCarrierAccountRequestDto })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateCarrierAccountRequestDto,
    @Req() req: AdminRequest,
  ) {
    return firstValueFrom(
      this.integrationClient
        .send(
          { cmd: 'integration.carrier.update' },
          { id, ...dto, requester: this.auditActor(req) },
        )
        .pipe(timeout(8000)),
    );
  }

  @Post(':id/rotate-key')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'API kalitni yangilash (eski darhol ishlamaydi)' })
  @ApiParam({ name: 'id' })
  rotateKey(@Param('id') id: string, @Req() req: AdminRequest) {
    return firstValueFrom(
      this.integrationClient
        .send(
          { cmd: 'integration.carrier.rotate_key' },
          { id, requester: this.auditActor(req) },
        )
        .pipe(timeout(CARRIER_IDENTITY_TIMEOUT_MS)),
    );
  }

  @Post(':id/status')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Carrier akkauntni faollashtirish/o‘chirish' })
  @ApiParam({ name: 'id' })
  @ApiBody({ type: SetCarrierActiveRequestDto })
  setActive(
    @Param('id') id: string,
    @Body() dto: SetCarrierActiveRequestDto,
    @Req() req: AdminRequest,
  ) {
    return firstValueFrom(
      this.integrationClient
        .send(
          { cmd: 'integration.carrier.set_active' },
          { id, is_active: dto.is_active, requester: this.auditActor(req) },
        )
        .pipe(timeout(CARRIER_IDENTITY_TIMEOUT_MS)),
    );
  }
}
