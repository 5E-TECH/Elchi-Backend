import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { timeout } from 'rxjs';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Roles as RoleEnum } from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { ParseIntegrationIdPipe } from './integration-gateway.controller';
import {
  CRM_CONNECT_TEST_EXAMPLE,
  CRM_DEAL_EVENTS_EXAMPLE,
  CRM_FIELDS_EXAMPLE,
  CRM_PREVIEW_EXAMPLE,
  CrmConnectTestRequestDto,
  CrmDealEventsQueryDto,
  CrmDistrictSuggestionsQueryDto,
  CrmPreviewRequestDto,
} from './dto/crm.swagger.dto';

/** CRM API'ga boradigan so'rovlar (Bitrix24 ~2 so'rov/soniya). */
const CRM_RPC_TIMEOUT_MS = 45_000;
/** Faqat bizning bazadan o'qiladiganlar. */
const LOCAL_RPC_TIMEOUT_MS = 10_000;

/**
 * CRM ULAGICHLARI (amoCRM / Kommo, Bitrix24) — Integratsiyalar → «CRM» tabi,
 * 4 qadamli ulash ustasi va CRM sahifasi. Faqat SUPERADMIN / ADMIN.
 *
 * Usta oqimi: (1) `POST /integrations/crm/connect-test` (yozuvsiz) →
 * `POST /integrations` `{ category:'crm', is_active:false, crm_config:{provider,
 * base_url|webhook_url, token} }` → (2–3) `GET :id/crm/pipelines|fields|
 * district-suggestions`, `POST :id/crm/preview` → (4) `PATCH /integrations/:id`
 * (to'liq `crm_config`, `market_id`, `is_active:true`) →
 * `POST :id/crm/install-webhook`.
 *
 * ⚠️ Yo'llar `IntegrationGatewayController` dagi `:id` / `:slug/...` bilan
 * to'qnashmaydi: hammasi kamida uch bo'lakli yoki `crm/connect-test`.
 */
@ApiTags('Integrations · CRM')
@ApiBearerAuth()
@Controller('integrations')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CrmGatewayController {
  constructor(
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
  ) {}

  @Post('crm/connect-test')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'CRM ulanishini sinash (yozuv yaratilmaydi)',
    description:
      "amoCRM: `base_url` + `token`; Bitrix24: `webhook_url`. CRM rad etsa ham 200: `ok:false` va `error` (o'zbekcha).",
  })
  @ApiBody({ type: CrmConnectTestRequestDto })
  @ApiOkResponse({ schema: { example: CRM_CONNECT_TEST_EXAMPLE } })
  connectTest(@Body() dto: CrmConnectTestRequestDto) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.connect_test' }, { ...dto })
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Get(':id/crm/pipelines')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'CRM voronkalari va bosqichlari' })
  @ApiParam({ name: 'id', type: String })
  pipelines(@Param('id', ParseIntegrationIdPipe) id: string) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.pipelines' }, { id })
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Get(':id/crm/fields')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'CRM bitim va kontakt maydonlari (+ taxminiy xarita)',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiOkResponse({ schema: { example: CRM_FIELDS_EXAMPLE } })
  fields(@Param('id', ParseIntegrationIdPipe) id: string) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.fields' }, { id })
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Get(':id/crm/district-suggestions')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      "Tuman ro'yxati qiymatlari → Elchi tumani (saqlangan yoki tavsiya)",
  })
  @ApiParam({ name: 'id', type: String })
  districtSuggestions(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: CrmDistrictSuggestionsQueryDto,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.crm.district_suggestions' },
        { id, field_ref: query.field_ref },
      )
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Post(':id/crm/preview')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: "Bitimdan qanday buyurtma chiqishini ko'rsatish (yaratmaydi)",
  })
  @ApiParam({ name: 'id', type: String })
  @ApiBody({ type: CrmPreviewRequestDto })
  @ApiOkResponse({ schema: { example: CRM_PREVIEW_EXAMPLE } })
  preview(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Body() dto: CrmPreviewRequestDto,
  ) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.preview' }, { id, deal_id: dto?.deal_id })
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Post(':id/crm/install-webhook')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      "CRM webhookini o'rnatish (amoCRM — avtomatik; Bitrix24 — manzil va yo'riqnoma)",
  })
  @ApiParam({ name: 'id', type: String })
  installWebhook(@Param('id', ParseIntegrationIdPipe) id: string) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.install_webhook' }, { id })
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Delete(':id/crm/install-webhook')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: "CRM webhookini o'chirish" })
  @ApiParam({ name: 'id', type: String })
  uninstallWebhook(@Param('id', ParseIntegrationIdPipe) id: string) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.uninstall_webhook' }, { id })
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }

  @Get(':id/crm/summary')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'CRM sahifasi: 24 soatlik hisoblagichlar' })
  @ApiParam({ name: 'id', type: String })
  summary(@Param('id', ParseIntegrationIdPipe) id: string) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.summary' }, { id })
      .pipe(timeout(LOCAL_RPC_TIMEOUT_MS));
  }

  @Get(':id/crm/deal-events')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: "CRM bitimlari (sukut: buyurtma bo'lmaganlari)" })
  @ApiParam({ name: 'id', type: String })
  @ApiOkResponse({ schema: { example: CRM_DEAL_EVENTS_EXAMPLE } })
  dealEvents(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Query() query: CrmDealEventsQueryDto,
  ) {
    return this.integrationClient
      .send({ cmd: 'integration.crm.deal_events' }, { id, ...query })
      .pipe(timeout(LOCAL_RPC_TIMEOUT_MS));
  }

  @Post(':id/crm/deal-events/:eventId/reprocess')
  @HttpCode(200)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary: 'Bitimni qayta ishlash (xarita tuzatilgandan keyin)',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiParam({ name: 'eventId', type: String })
  reprocess(
    @Param('id', ParseIntegrationIdPipe) id: string,
    @Param('eventId', ParseIntegrationIdPipe) eventId: string,
  ) {
    return this.integrationClient
      .send(
        { cmd: 'integration.crm.deal_event_reprocess' },
        { id, event_id: eventId },
      )
      .pipe(timeout(CRM_RPC_TIMEOUT_MS));
  }
}
