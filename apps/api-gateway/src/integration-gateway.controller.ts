import { Throttle } from '@nestjs/throttler';
import { SCAN_THROTTLE } from './auth/scan-throttle';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Patch,
  PipeTransform,
  Post,
  Query,
  Headers,
  Req,
  UseGuards,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, map, timeout } from 'rxjs';
import { Roles as RoleEnum, STATUS_CATALOG } from '@app/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import {
  canSeeIntegrationConfig,
  toSiteDetailResponse,
  toSiteListResponse,
} from './integration-site-view';
import {
  CancelRemittanceRequestDto,
  CreateSyncQueueRequestDto,
  CreateIntegrationRequestDto,
  CreateRemittanceRequestDto,
  DispatchCarrierLinksResponseDto,
  DispatchFlowQueryDto,
  DispatchFlowResponseDto,
  DispatchShipmentRequestDto,
  DispatchTestResponseDto,
  EnqueueNeverSentRequestDto,
  ExternalRequestDto,
  FilterSyncHistoryQueryDto,
  IntegrationHealthcheckRequestDto,
  IntegrationPageQueryDto,
  NeverSentEnqueueResponseDto,
  NeverSentListResponseDto,
  QrSearchRequestDto,
  RetryFailedShipmentsRequestDto,
  RetrySyncManyRequestDto,
  RetrySyncRequestDto,
  SiteOrdersQueryDto,
  StartSyncRequestDto,
  StatusTestRequestDto,
  SyncEventsQueryDto,
  UpdateIntegrationRequestDto,
} from './dto/integration.swagger.dto';

// RPC ceiling: this downstream can legitimately run long (base64/provider
// fetch up to ~60s); an 8s ceiling would premature-fail a working call. See
// integration-service AbortSignal.timeout / file base64 transfer.
const PROVIDER_RPC_TIMEOUT_MS = 65_000;
/** Posilkalar jadvalidagi buyurtma xulosalari — tez javob, aks holda jadval xulosasiz. */
const ORDER_SUMMARY_TIMEOUT_MS = 8_000;
/**
 * Sayt «Yuborilmagan eski» / «Olingan buyurtmalar»: integration → order-service
 * (≤ 15 s) + navbat so'rovi; tashqi tarmoq yo'q.
 */
const SITE_SYNC_TIMEOUT_MS = 30_000;
/** Sinov posilkasi: kompaniya so'rovi ≤ 30 s (`dispatch_config.timeout_ms`) + zaxira. */
const DISPATCH_TEST_TIMEOUT_MS = 40_000;

const DISPATCH_TEST_DESCRIPTION =
  'Sinov rejimida kompaniyaga BITTA sintetik posilka yuboradi (qabul qiluvchi — jo‘natuvchining o‘zi, COD 0) va javobni qaytaradi. ' +
  'Elchi buyurtmasi YARATILMAYDI, navbatga yozilmaydi. Faqat LDG / «Elchi standarti» shabloni, `dispatch_config.sandbox = true` va ' +
  '`sandbox_api_url` (asosiy API bilan bir xil xost emas) bo‘lsa — aks holda 400 (asosiy API’ga sinov posilkasi ketmaydi). ' +
  'Jo‘natuvchi telefoni va SOATO kodlari kerak. Kompaniya xatosi ham 200: `ok: false`, `http_status`, `error`. ' +
  'API kalit javobda va jurnalda ko‘rinmaydi (`response_excerpt` sirsiz, ≤ 2000 belgi).';

interface ShipmentListResponse {
  data?: { items?: Array<Record<string, unknown>> } & Record<string, unknown>;
}

/**
 * Integratsiya id'si — `bigint` (BaseEntity: `@PrimaryGeneratedColumn('bigint')`),
 * ya'ni O'NLIK RAQAMLAR qatori. UUID EMAS: bu yerga `ParseUUIDPipe` qo'yilsa
 * har bitta haqiqiy id rad etilardi.
 *
 * ⚠️ `Number()`/`ParseIntPipe` ishlatilmaydi: bigint 2^53 dan oshsa aniqlik
 * yo'qoladi va id JIMGINA boshqasiga aylanadi. Shakl regex bilan tekshirilib,
 * qiymat SATR holida uzatiladi — quyi servis uni o'zi bigint sifatida o'qiydi.
 *
 * Tekshiruvsiz `GET /integrations/<harf>` quyi servisda Postgres'ning
 * `invalid input syntax for type bigint` xatosiga aylanib, mijozga 500
 * qaytarardi — aslida bu mijoz so'rovining xatosi, ya'ni 400.
 */
const INTEGRATION_ID_RE = /^[0-9]{1,19}$/;

@Injectable()
export class ParseIntegrationIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!INTEGRATION_ID_RE.test(String(value ?? ''))) {
      throw new BadRequestException(
        `Integration id must be a positive integer, got: ${String(value)}`,
      );
    }
    return String(value);
  }
}

@ApiTags('Integrations')
@ApiBearerAuth()
@Controller('integrations')
@UseGuards(JwtAuthGuard, RolesGuard)
export class IntegrationGatewayController {
  constructor(
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
    // tokhPLMP: posilkalar jadvaliga mijoz/manzil/summa (buyurtma xulosasi).
    @Optional() @Inject('ORDER') private readonly orderClient?: ClientProxy,
  ) {}

  /**
   * Posilkalar sahifasidagi buyurtmalarning xulosasi (raqam, mijoz, telefon,
   * hudud, summa) — BITTA `order.summary_by_ids` so'rovi (N+1 emas).
   * ⚠️ Fail-soft: order-service javob bermasa jadval baribir ko'rinadi,
   * qatorlarda `order: null`.
   */
  private async attachOrderSummaries(response: ShipmentListResponse) {
    const items = response?.data?.items;
    if (!this.orderClient || !Array.isArray(items) || !items.length) {
      return response;
    }
    const orderIdOf = (row: Record<string, unknown>) =>
      typeof row.order_id === 'string' || typeof row.order_id === 'number'
        ? String(row.order_id)
        : '';
    const ids = Array.from(new Set(items.map(orderIdOf).filter(Boolean)));
    let summaries = new Map<string, unknown>();
    try {
      const res = await firstValueFrom(
        this.orderClient
          .send<{
            data?: Array<{ id?: unknown }>;
          }>({ cmd: 'order.summary_by_ids' }, { ids })
          .pipe(timeout(ORDER_SUMMARY_TIMEOUT_MS)),
      );
      summaries = new Map(
        (Array.isArray(res?.data) ? res.data : []).map((row) => [
          typeof row?.id === 'string' || typeof row?.id === 'number'
            ? String(row.id)
            : '',
          row,
        ]),
      );
    } catch {
      // jadval xulosasiz ko'rsatiladi
    }
    response.data!.items = items.map((row) => ({
      ...row,
      order: summaries.get(orderIdOf(row)) ?? null,
    }));
    return response;
  }

  /** The authenticated user as an audit actor for write operations. */
  private auditActor(req: { user?: { sub?: string; roles?: string[] } }) {
    return { id: req.user?.sub ?? null, roles: req.user?.roles ?? [] };
  }

  /**
   * Ulanishlar ro'yxati. REGISTRATOR — faqat «Tashqi saytlar» tabi uchun: javob OQ RO'YXAT
   * (`integration-site-view.ts`: faqat faol sayt ulanishlar, sozlamasiz; filtrlar e'tiborga olinmaydi, bitta
   * sahifa). Superadmin/admin javobi o'zgarmagan.
   */
  @Get()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({
    summary: 'List integrations',
    description:
      "REGISTRATOR: faqat «Tashqi saytlar» — faol, marketi bor, to'lov emas ulanishlar; maydonlar: id, name, slug, " +
      'type, role, category, status, is_active, market_id, market {id,name}, base_url/api_url (login/parol va ' +
      "query'siz), field_mapping, status_sync_config.external_search.endpoint, imported_orders, last_sync_at. " +
      "Filtrlar e'tiborga olinmaydi, bitta sahifa.",
  })
  @ApiQuery({ name: 'is_active', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: ['active', 'inactive'] })
  @ApiQuery({
    name: 'role',
    required: false,
    enum: ['carrier', 'source', 'payment', 'mirror'],
    description:
      'Rol bo‘yicha filtr — UI ulanishlarni rol guruhlariga ajratadi',
  })
  @ApiQuery({
    name: 'category',
    required: false,
    enum: [
      'site',
      'marketplace',
      'crm',
      'cargo',
      'payment',
      'spreadsheet',
      'other',
    ],
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiQuery({
    name: 'from_date',
    required: false,
    type: String,
    example: '2026-03-01',
  })
  @ApiQuery({
    name: 'to_date',
    required: false,
    type: String,
    example: '2026-03-31',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description:
      'Integratsiya nomi yoki slug bo‘yicha qidiruv (ILIKE), sahifalashdan oldin',
  })
  findAll(
    @Query('is_active') is_active?: string,
    @Query('status') status?: string,
    @Query('role') role?: string,
    @Query('category') category?: string,
    @Query('market_id') market_id?: string,
    @Query('from_date') from_date?: string,
    @Query('to_date') to_date?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user?: { sub?: string; roles?: string[] } },
    @Query('search') search?: string,
  ) {
    if (!canSeeIntegrationConfig(req?.user?.roles)) {
      return this.integrationClient
        .send<Record<string, unknown>>(
          { cmd: 'integration.find_all' },
          { query: { is_active: true, page: 1, limit: 200 } },
        )
        .pipe(timeout(8000), map(toSiteListResponse));
    }

    const normalizedStatus =
      typeof status === 'string' ? status.toLowerCase() : undefined;
    const statusToIsActive =
      normalizedStatus === 'active'
        ? true
        : normalizedStatus === 'inactive'
          ? false
          : undefined;

    return this.integrationClient
      .send(
        { cmd: 'integration.find_all' },
        {
          query: {
            is_active:
              typeof is_active === 'string'
                ? ['true', '1', 'yes'].includes(is_active.toLowerCase())
                : statusToIsActive,
            status: normalizedStatus,
            role,
            category,
            market_id,
            from_date,
            to_date,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            ...(typeof search === 'string' && search.trim()
              ? { search: search.trim() }
              : {}),
          },
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * INTEGRATSIYA METRIKASI — panel uchun jonli raqamlar.
   *
   * ⚠️ `:id` marshrutlaridan OLDIN e'lon qilingan bo'lishi kerak, aks holda
   * "metrics" integratsiya id'si deb o'qilardi (bu tuzoqqa `partners/webhooks`
   * bilan bir marta tushilgan).
   */
  @Get('metrics')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Integratsiya paneli metrikasi — hodisa, yetmagan, navbat, javob vaqti, posilka, webhook, COD',
  })
  @ApiQuery({
    name: 'hours',
    required: false,
    type: Number,
    description: 'Oyna (soat). Standart 24, maksimum 168',
  })
  @ApiOkResponse({
    description:
      '{ statusCode, message, data: { window_hours, totals: { events, failed, queued }, connections[] } }. ' +
      'Har ulanish (6qfzLBcR): { uid, kind, id, events, delivered, failed, queued, success_rate, avg_ms, last_event_at, shipments, webhooks, cod }. ' +
      "shipments { total, delivered, failed, mismatch } — oynada yaratilgan yoki holati o'zgargan posilkalar; mismatch: null — status xaritasi yo'q; hamkorda faqat total (qolgani null); to'lov / ko'zgu integratsiyasida blok null. " +
      'webhooks { success, failed, invalid_signature } — oyna ichida: integratsiyada kiruvchi webhook jurnali (processed / rejected + failed / signature_valid = false), hamkorda outbox yetkazishlari va invalid_signature: null. ' +
      "cod { dispatched, collected, remitted, debt } — butun vaqt, faqat provider_receivables / provider_remittances: collected — kutilayotgan + yopilgan qarz, remitted — faol to'lovlar, debt — kutilayotgan qarz (receivable-balance outstanding_amount bilan bir xil), dispatched — har doim null (daftarda yozilmaydi); faqat tashuvchi integratsiyada, aks holda null. " +
      "O'lchanmagan qiymat null, hech qachon 0 emas.",
  })
  integrationMetrics(@Query('hours') hours?: string) {
    return this.integrationClient
      .send(
        { cmd: 'integration.metrics' },
        { hours: hours ? Number(hours) : undefined },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * KIRUVCHI WEBHOOK JURNALI (adversarial topilma, HIGH).
   *
   * ⚠️ `:id` marshrutlaridan OLDIN — aks holda "webhook-logs" integratsiya
   * id'si deb o'qilardi (bu tuzoqqa `partners/webhooks` bilan bir marta
   * tushilgan).
   *
   * ⚠️ TANA QAYTARILMAYDI: `raw_body` ichida mijozning telefoni va manzili
   * turadi, ro'yxatda esa savol "nima bo'ldi", "mijoz kim" emas.
   */
  /**
   * ONLAYN TO'LOVLAR (7-bosqich).
   *
   * ⚠️ `:id` marshrutlaridan OLDIN — aks holda "payments" integratsiya
   * id'si deb o'qilardi.
   *
   * `unapplied_only=true` — buyurtmaga qo'llanmagan to'lovlar. Operatorning
   * birinchi savoli aynan shu: qaysi pul kelib, hech qayerga yozilmadi?
   */
  @Get('payments')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      "Onlayn to'lov tranzaksiyalari — summa, holat, buyurtmaga qo'llanish natijasi",
  })
  @ApiQuery({ name: 'integration_id', required: false, type: String })
  @ApiQuery({
    name: 'unapplied_only',
    required: false,
    type: Boolean,
    description: "Faqat buyurtmaga qo'llanmagan to'lovlar",
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  paymentTransactions(
    @Query('integration_id') integrationId?: string,
    @Query('unapplied_only') unappliedOnly?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.payment.list' },
        {
          integration_id: integrationId,
          unapplied_only: unappliedOnly === 'true' || unappliedOnly === '1',
          page: page ? Number(page) : undefined,
          limit: limit ? Number(limit) : undefined,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * KANONIK STATUS KATALOGI (JnHK6bgV) — status xaritasi muharriri shu
   * ro'yxatdan qator yasaydi. Statik (`Order_status` enumidan hosil
   * qilingan), shu bois RPC'siz va keshlanadi.
   * ⚠️ `:id` marshrutlaridan OLDIN — aks holda "status-catalog" id bo'lib o'qiladi.
   */
  @Get('status-catalog')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @Header('Cache-Control', 'private, max-age=3600')
  @ApiOperation({
    summary:
      'Kanonik posilka va to‘lov statuslari + o‘zbekcha izoh (status xaritasi uchun)',
  })
  statusCatalog() {
    return { statusCode: 200, message: 'Status catalog', data: STATUS_CATALOG };
  }

  /**
   * `/dispatch` «KURYERNI TANLANG» (dizayn `carrier2-assign`): 2-xil
   * kompaniyaga bog'langan kuryerlar alohida guruhda, «Avtomatik
   * jo'natiladi» belgisi bilan. `GET /integrations` faqat SA/ADMIN — bu
   * yengil, SIRSIZ ro'yxat sahifaning barcha rollariga.
   * ⚠️ `:id` marshrutlaridan OLDIN — aks holda "dispatch-carriers" id bo'lib o'qiladi.
   */
  @Get('dispatch-carriers')
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
  )
  @ApiOperation({
    summary: '2-xil yetkazuvchiga bog‘langan kuryerlar (kuryer tanlovi uchun)',
    description:
      '`items[]`: `courier_user_id`, `integration_id`, `name`, `template` (`ldg | elchi_standard | custom`), `auto_dispatch`. ' +
      'Faqat faol, `role = carrier`, kuryeri bog‘langan ulanishlar. Kalit, manzil va sozlama qaytmaydi. ' +
      'Ro‘yxatda yo‘q kuryer — oddiy kuryer (`external_carrier: null` ma’nosida).',
  })
  @ApiOkResponse({ type: DispatchCarrierLinksResponseDto })
  dispatchCarriers() {
    return this.integrationClient
      .send({ cmd: 'integration.dispatch.carrier_links' }, {})
      .pipe(timeout(8000));
  }

  @Get('webhook-logs')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Kiruvchi webhook jurnali — imzo, natija, xato sababi (tana qaytarilmaydi)',
  })
  @ApiQuery({ name: 'integration_id', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    description: 'rejected | verified | processed',
  })
  @ApiQuery({
    name: 'invalid_signature',
    required: false,
    type: Boolean,
    description: 'true — faqat imzosi xato yozuvlar',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  webhookLogs(
    @Query('integration_id') integrationId?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('invalid_signature') invalidSignature?: string,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.webhook.logs' },
        {
          integration_id: integrationId,
          status,
          invalid_signature:
            invalidSignature === 'true' || invalidSignature === '1',
          page: page ? Number(page) : undefined,
          limit: limit ? Number(limit) : undefined,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * BITTA WEBHOOK YOZUVI — MASKALANGAN PAYLOAD (Xd88lHGq).
   *
   * Xom tana HECH QACHON qaytmaydi. `unmasked=true` faqat SUPERADMIN uchun
   * (admin — 403) va bu ko'rishning o'zi jurnalga yoziladi.
   * ⚠️ `@Get(':id')` dan OLDIN — aks holda 'webhook-logs' id deb o'qilardi.
   */
  @Get('webhook-logs/:logId')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Bitta webhook yozuvi: maskalangan payload, qayta ishlash mumkinligi va sababi',
  })
  @ApiQuery({
    name: 'unmasked',
    required: false,
    type: Boolean,
    description: 'true — maskasiz (faqat superadmin; jurnalga yoziladi)',
  })
  webhookLogDetail(
    @Param('logId', ParseIntegrationIdPipe) logId: string,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
    @Query('unmasked') unmasked?: string,
  ) {
    const wantsUnmasked = unmasked === 'true' || unmasked === '1';
    if (
      wantsUnmasked &&
      !(req.user?.roles ?? [])
        .map((role) => String(role).toLowerCase())
        .includes(RoleEnum.SUPERADMIN)
    ) {
      throw new ForbiddenException(
        "Maskasiz payload'ni faqat superadmin ko'ra oladi",
      );
    }
    return this.integrationClient
      .send(
        { cmd: 'integration.webhook.log_detail' },
        {
          id: logId,
          unmasked: wantsUnmasked,
          requester: this.auditActor(req),
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * HODISANI QAYTA ISHLASH (Xd88lHGq) — imzosi to'g'ri va hali qo'llanmagan
   * yozuv uchun. Natija shu yozuvga yoziladi (yangi qator ochilmaydi).
   */
  @Post('webhook-logs/:logId/reprocess')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      "Webhook hodisasini qayta ishlash (imzo noto'g'ri yoki allaqachon ishlangan -> 409)",
  })
  reprocessWebhookLog(
    @Param('logId', ParseIntegrationIdPipe) logId: string,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.webhook.reprocess' },
        { id: logId, requester: this.auditActor(req) },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Get('sync/history')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Sync history list (pagination/filter/success rate)',
  })
  syncHistory(@Query() query: FilterSyncHistoryQueryDto) {
    return this.integrationClient
      .send({ cmd: 'integration.sync.history' }, { query })
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Create integration' })
  @ApiBody({ type: CreateIntegrationRequestDto })
  create(
    @Body() dto: CreateIntegrationRequestDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    // 20 s: yangi kuryer (identity, ≤ 10 s) + HQ tekshiruvi bilan.
    return this.integrationClient
      .send(
        { cmd: 'integration.create' },
        { dto: { ...dto, requester: this.auditActor(req) } },
      )
      .pipe(timeout(20_000));
  }

  /**
   * «SINOV POSILKASI BILAN TEKSHIRISH» — yaratish formasidan (hali
   * saqlanmagan). Tana — yaratish bilan bir xil; HECH NARSA saqlanmaydi.
   * ⚠️ `:id/test` dan OLDIN — aks holda "dispatch" id bo'lib o'qiladi.
   */
  @Post('dispatch/test')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: '2-xil: sinov posilkasi (yaratish formasidan, saqlanmaydi)',
    description: DISPATCH_TEST_DESCRIPTION,
  })
  @ApiBody({ type: CreateIntegrationRequestDto })
  @ApiOkResponse({ type: DispatchTestResponseDto })
  testDispatchDraft(
    @Body() dto: CreateIntegrationRequestDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.dispatch.test' },
        { dto, requester: this.auditActor(req) },
      )
      .pipe(timeout(DISPATCH_TEST_TIMEOUT_MS));
  }

  /**
   * ⚠️ TARTIB MUHIM: STATIK segmentlar `:id` dan OLDIN turishi SHART.
   *
   * NestJS marshrutni E'LON TARTIBIDA moslaydi. `@Get(':id')` yuqorida
   * tursa, `GET /integrations/receivables` so'rovi unga `id='receivables'`
   * bilan tushadi va provayder COD debitorligi endpointi HECH QACHON
   * ishga tushmaydi — jonli E2E (BeePost↔Elchi) da pul ma'lumoti aynan shu
   * sababdan yetib bormagan.
   *
   * Xuddi shu xato bu repoda allaqachon bir marta uchragan:
   * partner-admin-gateway.controller.ts — `/admin/partners/webhooks`
   * "webhooks" nomli hamkor id'si deb o'qilardi.
   */
  // ===== Provider COD reconciliation =====

  @Get('receivables')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'List provider COD receivables' })
  @ApiQuery({ name: 'integration_id', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['pending', 'settled', 'cancelled'],
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  listReceivables(
    @Query('integration_id') integration_id?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.receivable.list' },
        {
          integration_id,
          status,
          page: page ? Number(page) : undefined,
          limit: limit ? Number(limit) : undefined,
        },
      )
      .pipe(timeout(8000));
  }

  @Get('shipments/:order_id')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({ summary: 'Get the provider shipment for an order' })
  getShipment(@Param('order_id') orderId: string) {
    return this.integrationClient
      .send({ cmd: 'integration.shipment.get' }, { order_id: orderId })
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * Bitta ulanish. REGISTRATOR — faqat sayt ulanish (sayt skani sahifasi), OQ RO'YXAT bilan; sayt bo'lmagan
   * ulanish — 404 (borligi ham ochilmaydi).
   */
  @Get(':id')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({
    summary: 'Get integration by id',
    description:
      "REGISTRATOR: faqat sayt ulanish (ro'yxatdagi kabi maydonlar), boshqasi — 404.",
  })
  async findById(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Req() req?: { user?: { sub?: string; roles?: string[] } },
  ) {
    const response$ = this.integrationClient
      .send<Record<string, unknown>>({ cmd: 'integration.find_by_id' }, { id })
      .pipe(timeout(8000));
    if (canSeeIntegrationConfig(req?.user?.roles)) {
      return response$;
    }
    const site = toSiteDetailResponse(await firstValueFrom(response$));
    if (!site) {
      throw new NotFoundException('integration not found');
    }
    return site;
  }

  @Patch(':id')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Update integration' })
  @ApiBody({ type: UpdateIntegrationRequestDto })
  update(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: UpdateIntegrationRequestDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.update' },
        { id, dto: { ...dto, requester: this.auditActor(req) } },
      )
      .pipe(timeout(20_000));
  }

  @Delete(':id')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Delete integration' })
  remove(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.delete' },
        { id, requester: this.auditActor(req) },
      )
      .pipe(timeout(8000));
  }

  @Post(':id/healthcheck')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Integration connection test (ping/healthcheck)' })
  @ApiBody({ type: IntegrationHealthcheckRequestDto, required: false })
  healthcheck(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: IntegrationHealthcheckRequestDto = {},
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.healthcheck' },
        {
          id,
          ...dto,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':id/test')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Integration connection test alias endpoint' })
  @ApiBody({ type: IntegrationHealthcheckRequestDto, required: false })
  testConnection(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: IntegrationHealthcheckRequestDto = {},
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.healthcheck' },
        {
          id,
          ...dto,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * "HOZIROQ TENGLASHTIRISH" (DOZ6dtJn) — ochiq posilkalar holatini
   * tashuvchidan hozir so'rash. Master o'chiq — 409; boshqa solishtiruv
   * ishlayotgan bo'lsa — 409.
   */
  @Post(':id/reconcile-now')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'Hoziroq tenglashtirish: { checked, applied, unchanged, unmapped, failed, last_reconcile_at }',
  })
  reconcileNow(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.connection.reconcile_now' },
        { id, requester: this.auditActor(req) },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Get(':id/sync-history')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Sync history by integration id' })
  syncHistoryByIntegration(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: FilterSyncHistoryQueryDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.sync.history' },
        { query: { ...query, integration_id: id } },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':id/sync')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Start sync processing for integration' })
  @ApiBody({ type: StartSyncRequestDto, required: false })
  startSync(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: StartSyncRequestDto = {},
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.sync.process' },
        { integration_id: id, limit: dto.limit ?? 20 },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':id/sync/queue')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Create sync queue item' })
  @ApiBody({ type: CreateSyncQueueRequestDto })
  createSyncQueue(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: CreateSyncQueueRequestDto,
  ) {
    return this.integrationClient
      .send({ cmd: 'integration.sync.queue' }, { ...dto, integration_id: id })
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':id/retry')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Retry failed sync jobs for integration' })
  @ApiBody({ type: RetrySyncRequestDto, required: false })
  retrySync(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: RetrySyncRequestDto = {},
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.sync.retry' },
        { integration_id: id, queue_id: dto.queue_id },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * SAYT «STATUS YUBORISH» TABI — hodisalar (filtr: delivered | failed |
   * queued), har qatorga buyurtma xulosasi (mijoz, telefon) qo'shiladi.
   */
  @Get(':id/sync-events')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Status sync events (queue) by integration id' })
  async syncEvents(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: SyncEventsQueryDto,
  ) {
    const response = await firstValueFrom(
      this.integrationClient
        .send<ShipmentListResponse>(
          { cmd: 'integration.sync.events' },
          { integration_id: id, ...query },
        )
        .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS)),
    );
    return this.attachOrderSummaries(response);
  }

  @Post(':id/retry-many')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Retry selected failed status sync events' })
  @ApiBody({ type: RetrySyncManyRequestDto })
  retrySyncMany(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: RetrySyncManyRequestDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.sync.retry_many' },
        { integration_id: id, queue_ids: dto.queue_ids },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * SAYT «YUBORILMAGAN ESKI BUYURTMALAR» (dizayn `site-sync`): shu saytdan
   * olingan, sotilgan yoki bekor qilingan, lekin navbatda bu ulanish uchun
   * hech qanday yozuvi yo'q buyurtmalar. Har qatorga buyurtma xulosasi
   * (mijoz, telefon, summa) qo'shiladi.
   */
  @Get(':id/sync/never-sent')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Sayt: navbatga hech qachon tushmagan yakuniy buyurtmalar',
    description:
      'Yakuniy holat: sotilgan / to‘langan / qisman to‘langan (saytga `sold`) va bekor / bekor (jo‘natilgan) / marketga qaytarilgan / yopilgan (`canceled`). ' +
      '«To‘landi» hodisasining o‘zi saytga ketmaydi. `would_send=false` bo‘lsa sababi `skip_reason` da; butun ulanish to‘silgan bo‘lsa `blocked_reason`. ' +
      'order-service javob bermasa — 503.',
  })
  @ApiOkResponse({ type: NeverSentListResponseDto })
  async neverSentSync(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: IntegrationPageQueryDto,
  ) {
    const response = await firstValueFrom(
      this.integrationClient
        .send<ShipmentListResponse>(
          { cmd: 'integration.sync.never_sent' },
          { integration_id: id, page: query.page, limit: query.limit },
        )
        .pipe(timeout(SITE_SYNC_TIMEOUT_MS)),
    );
    return this.attachOrderSummaries(response);
  }

  /**
   * «N TASINI NAVBATGA QO'SHISH» — yuborilmagan eski buyurtmalar oddiy
   * status hodisasi bo'lib navbatga tushadi (yuborishni navbat ishchisi
   * qiladi). Idempotent; bitta chaqiruvda ≤ 1000.
   */
  @Post(':id/sync/never-sent/enqueue')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Sayt: yuborilmagan eski buyurtmalarni navbatga qo‘yish',
    description:
      '409 (`data.reason`): `inactive` — ulanish o‘chiq, `disabled` — status yuborish o‘chiq, `no_endpoint` — status yo‘li sozlanmagan, ' +
      '`busy` — shu sayt uchun boshqa navbatga qo‘yish ishlayapti. Operator o‘chirgan hodisa (`skip_actions`) qo‘yilmaydi. ' +
      'Navbatda yozuvi bor buyurtma hech qachon qayta qo‘yilmaydi (ikki marta bosish — ikkinchisida `queued: 0`).',
  })
  @ApiBody({ type: EnqueueNeverSentRequestDto, required: false })
  @ApiOkResponse({ type: NeverSentEnqueueResponseDto })
  enqueueNeverSentSync(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: EnqueueNeverSentRequestDto = {},
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.sync.never_sent.enqueue' },
        {
          integration_id: id,
          limit: dto?.limit,
          requester: this.auditActor(req),
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * SAYT «OLINGAN BUYURTMALAR» (dizayn `site-detail`: «Oxirgi olingan
   * buyurtmalar», «Hammasi»). Har qatorda oxirgi status hodisasi (`sync`)
   * va buyurtma xulosasi (`order`). Sanoqlar — `GET /integrations/:id`
   * `imported_orders` (`today`, `total`).
   */
  @Get(':id/orders')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Sayt: shu saytdan olingan buyurtmalar (eng yangisi birinchi)',
    description:
      '`today=true` — bugungi ish kuni (Toshkent). Qator: `order_id`, `order_number`, `external_order_id`, `status`, `total_price`, `created_at`, ' +
      '`sync` (shu buyurtmaning oxirgi navbat hodisasi: `action`, `external_status`, `status`, `attempts`, `last_error`, `synced_at` yoki `null`), ' +
      '`order` (mijoz, telefon, hudud — javob bo‘lmasa `null`).',
  })
  async siteOrders(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: SiteOrdersQueryDto,
  ) {
    const response = await firstValueFrom(
      this.integrationClient
        .send<ShipmentListResponse>(
          { cmd: 'integration.site.orders' },
          {
            integration_id: id,
            page: query.page,
            limit: query.limit,
            today: query.today === 'true',
          },
        )
        .pipe(timeout(SITE_SYNC_TIMEOUT_MS)),
    );
    return this.attachOrderSummaries(response);
  }

  /**
   * «STATUS SINOVI» — saytga bitta haqiqiy status so'rovi (sukut
   * «Kutilmoqda»), navbatsiz. Javobda nima yuborilgani va sayt nima
   * qaytargani.
   */
  @Post(':id/status-test')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Send one test status update to the site' })
  @ApiBody({ type: StatusTestRequestDto })
  statusTest(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: StatusTestRequestDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.sync.status_test' },
        {
          integration_id: id,
          external_order_id: dto.external_order_id,
          action: dto.action,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * SKANERLAB QABUL QILISH — kichik saytlar uchun oddiy yo'l (audit EI-01).
   *
   * Operator posilkadagi QR'ni skanerlaydi, Elchi saytning API'sidan
   * buyurtmani so'rab oladi va tizimga yozadi. `search-by-qr` dan farqi:
   * u FAQAT ma'lumot qaytaradi, bu esa buyurtma YARATADI.
   *
   * ⚠️ MANAGER ham kiradi: posilkalarni HQ menejeri qabul qiladi.
   */
  @Post(':slug/scan-intake')
  // Skan auditi 2026-11-23: har skan shu route'ga — global 60/daq emas, skaner limiti.
  @Throttle(SCAN_THROTTLE)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.REGISTRATOR,
    RoleEnum.MANAGER,
  )
  @ApiOperation({
    summary: 'Scan a parcel QR and import the order from the site',
  })
  @ApiParam({ name: 'slug' })
  @ApiBody({ type: QrSearchRequestDto })
  scanIntake(
    @Param('slug') slug: string,
    @Body() dto: QrSearchRequestDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.scan_intake' },
        {
          slug,
          qr_code: dto.qr_code,
          requester: { id: req.user?.sub, roles: req.user?.roles ?? [] },
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':slug/search-by-qr')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({ summary: 'Universal QR search via integration config' })
  @ApiBody({ type: QrSearchRequestDto })
  searchByQr(@Param('slug') slug: string, @Body() dto: QrSearchRequestDto) {
    return this.integrationClient
      .send(
        { cmd: 'integration.external.search_by_qr' },
        {
          slug,
          ...dto,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':slug/request')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({ summary: 'Universal external request (any endpoint/method)' })
  @ApiBody({ type: ExternalRequestDto })
  externalRequest(
    @Param('slug') slug: string,
    @Body() dto: ExternalRequestDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.external.request' },
        {
          slug,
          ...dto,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  @Post(':slug/dispatch')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({
    summary: 'Dispatch an order to this provider (create a shipment)',
  })
  @ApiBody({ type: DispatchShipmentRequestDto })
  dispatchShipment(
    @Param('slug') slug: string,
    @Body() dto: DispatchShipmentRequestDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.shipment.dispatch' },
        { slug, order_id: dto.order_id, context: dto.context },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * Bitta ulanishning jo'natmalari.
   *
   * ⚠️ `@Get('shipments/:order_id')` bilan TO'QNASHMAYDI: u yerda ikkinchi
   * segment ixtiyoriy qiymat, bu yerda esa literal `shipments`. Ya'ni
   * `/integrations/5/shipments` faqat shu marshrutga, `/integrations/shipments/5`
   * faqat unisiga tushadi.
   */
  @Get(':id/shipments')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'List provider shipments for an integration' })
  @ApiParam({ name: 'id', description: 'Integration id' })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'failed_only', required: false, type: Boolean })
  @ApiQuery({
    name: 'filter',
    required: false,
    type: String,
    description: 'all | not_sent | failed | delivered | mismatch',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async listProviderShipments(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query('status') status?: string,
    @Query('failed_only') failedOnly?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('filter') filter?: string,
  ) {
    const response = await firstValueFrom(
      this.integrationClient
        .send<ShipmentListResponse>(
          { cmd: 'integration.shipment.list' },
          {
            integration_id: id,
            status,
            // Query satr bo'lib keladi — `'false'` ham rost bo'lib qolmasin.
            failed_only: failedOnly === 'true' || failedOnly === '1',
            filter,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
          },
        )
        .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS)),
    );
    return this.attachOrderSummaries(response);
  }

  /**
   * 2-xil yetkazuvchi: yiqilgan avtomatik jo'natishlar (`failed`) va bekor
   * so'rovlari (`cancel_failed`) qayta navbatga — urinishlar 0 dan.
   */
  @Post(':id/shipments/retry')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: "Yiqilgan jo'natish va bekor so'rovlarini qayta yuborish",
    description:
      "Javob: `{ dispatch, cancel }` — qayta navbatga qo'yilganlar soni. Ulanish o'chiq — 409.",
  })
  @ApiParam({ name: 'id', description: 'Integration id' })
  @ApiBody({ type: RetryFailedShipmentsRequestDto })
  retryFailedShipments(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: RetryFailedShipmentsRequestDto,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.shipment.retry_failed' },
        {
          integration_id: id,
          order_ids: dto?.order_ids,
          requester: this.auditActor(req),
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * Kiruvchi webhook sekretini yangilash. Yangi sekret FAQAT shu javobda;
   * eskisi rotatsiya oynasida (sukut 24 soat) ishlashda davom etadi.
   */
  /** «SINOV POSILKASI BILAN TEKSHIRISH» — saqlangan ulanish uchun (faqat sinov rejimi). */
  @Post(':id/dispatch/test')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: '2-xil: sinov posilkasi (saqlangan ulanish)',
    description: DISPATCH_TEST_DESCRIPTION,
  })
  @ApiOkResponse({ type: DispatchTestResponseDto })
  testDispatch(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.dispatch.test' },
        { integration_id: id, requester: this.auditActor(req) },
      )
      .pipe(timeout(DISPATCH_TEST_TIMEOUT_MS));
  }

  /**
   * «OQIM» (dizayn `carrier2-detail`): biriktirildi → yuborildi → kompaniya
   * qabul qildi → yetkazildi · bekor, oxirgi `days` kun (sukut 30). Sukut
   * davr `GET /integrations/:id` → `dispatch_summary.flow` da ham bor.
   */
  @Get(':id/dispatch-flow')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: '2-xil: posilkalar oqimi davr bo‘yicha',
    description:
      'Davr — posilka raundi boshlangan payt (kuryerga biriktirilgan). `assigned` — hammasi; `sent` — kompaniyaga yetgan ' +
      '(raqami bor yoki yuborilgan/bekor so‘ralgan); `accepted` — kompaniya «yaratildi»dan keyingi status yuborgan; ' +
      '`delivered` — sotildi/to‘landi/yopildi; `cancelled` — bekor/qaytarildi yoki biz kompaniyada bekor qildik. ' +
      'Yuborilmaganlar = `assigned − sent`.',
  })
  @ApiOkResponse({ type: DispatchFlowResponseDto })
  dispatchFlow(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: DispatchFlowQueryDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.dispatch.flow' },
        { integration_id: id, days: query.days },
      )
      .pipe(timeout(8000));
  }

  @Post(':id/webhook-secret/rotate')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Webhook sekretini yangilash (faqat shu javobda ko‘rinadi)',
    description:
      'Javob: `{ id, webhook_secret, inbound_webhook_path, inbound_webhook_url, previous_secret_valid_hours }`.',
  })
  @ApiParam({ name: 'id', description: 'Integration id' })
  rotateWebhookSecret(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Req() req: { user?: { sub?: string; roles?: string[] } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.webhook_secret.rotate' },
        { id, requester: this.auditActor(req) },
      )
      .pipe(timeout(8000));
  }

  @Get(':id/receivable-balance')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: "Provider's outstanding COD balance" })
  @ApiParam({ name: 'id', description: 'Integration id' })
  getReceivableBalance(@Param('id', ParseIntegrationIdPipe) id: string) {
    return this.integrationClient
      .send({ cmd: 'integration.receivable.balance' }, { integration_id: id })
      .pipe(timeout(8000));
  }

  @Post(':id/remittances')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Record a provider remittance and settle receivables',
  })
  @ApiParam({ name: 'id', description: 'Integration id' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      "N3yNa6rO: ayni kalit bilan takror so'rov birinchi to'lovni qaytaradi (idempotent_replay: true), kassaga ikkinchi marta yozilmaydi.",
  })
  @ApiBody({ type: CreateRemittanceRequestDto })
  createRemittance(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: CreateRemittanceRequestDto,
    @Req() req: { user?: { sub?: string } },
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = String(idempotencyKey ?? '').trim();
    if (key.length > 255) {
      throw new BadRequestException(
        'Idempotency-Key 255 belgidan oshmasligi kerak',
      );
    }
    return this.integrationClient
      .send(
        { cmd: 'integration.remittance.create' },
        {
          integration_id: id,
          amount: dto.amount,
          reference: dto.reference ?? null,
          note: dto.note ?? null,
          order_ids: dto.order_ids ?? undefined,
          created_by: req.user?.sub ?? null,
          idempotency_key: key || null,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }

  /**
   * DxdZFdIk — kargo to'lovlari ro'yxati. Ilgari yozuv WRITE-ONLY edi:
   * `reference` (o'tkazma raqami / chek) va `note` faqat bazada yotardi —
   * nizoda dalilni ekranga chiqarib bo'lmasdi.
   */
  @Get(':id/remittances')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: "Kargo to'lovlari (remittance) ro'yxati — sana filtri, sahifalash",
  })
  @ApiParam({ name: 'id', description: 'Integration id' })
  @ApiQuery({ name: 'status', required: false, enum: ['active', 'cancelled'] })
  @ApiQuery({ name: 'from_date', required: false, example: '2026-10-01' })
  @ApiQuery({ name: 'to_date', required: false, example: '2026-10-14' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  listRemittances(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query('status') status?: string,
    @Query('from_date') from_date?: string,
    @Query('to_date') to_date?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.remittance.find_all' },
        {
          integration_id: id,
          status,
          from_date: from_date ?? fromDate,
          to_date: to_date ?? toDate,
          page: page ? Number(page) : undefined,
          limit: limit ? Number(limit) : undefined,
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * DxdZFdIk — kargo to'lovini bekor qilish (DELETE emas): status=cancelled,
   * shu to'lov yopgan qarz qatorlari PENDING ga qaytadi ("kargo bizga qarz"
   * shuncha ORTADI) va MAIN kassadan teskari chiqim BIR MARTA yoziladi.
   */
  @Post(':id/remittances/:remittance_id/cancel')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      "Kargo to'lovini bekor qilish: qarz qatorlari PENDING, MAIN kassadan teskari chiqim",
  })
  @ApiParam({ name: 'id', description: 'Integration id' })
  @ApiParam({ name: 'remittance_id', description: 'Remittance id' })
  @ApiBody({ type: CancelRemittanceRequestDto })
  cancelRemittance(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Param('remittance_id', ParseIntegrationIdPipe) remittanceId: string,
    @Body() dto: CancelRemittanceRequestDto,
    @Req() req: { user?: { sub?: string } },
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.remittance.cancel' },
        {
          integration_id: id,
          remittance_id: remittanceId,
          reason: dto?.reason ?? null,
          reverse_cashbox:
            typeof dto?.reverse_cashbox === 'boolean'
              ? dto.reverse_cashbox
              : null,
          cancelled_by: req.user?.sub ?? null,
        },
      )
      .pipe(timeout(PROVIDER_RPC_TIMEOUT_MS));
  }
}
