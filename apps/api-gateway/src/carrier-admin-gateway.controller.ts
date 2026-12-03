import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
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
import {
  CarrierActivityResponseDto,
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
  ) {}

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
  findOne(@Param('id') id: string) {
    return firstValueFrom(
      this.integrationClient
        .send({ cmd: 'integration.carrier.find_one' }, { id })
        .pipe(timeout(8000)),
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
