import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { firstValueFrom, TimeoutError, timeout } from 'rxjs';
import {
  Roles as RoleEnum,
  TEMP_PASSWORD_SMS_TEMPLATE_CODE,
} from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Public } from './auth/public.decorator';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import {
  CAMPAIGN_EXPORT_ACCEPT,
  CAMPAIGN_EXPORT_TIMEOUT_MS,
  sendCampaignExport,
} from './campaign-report-export.util';
import { CampaignUndeliveredQueryDto } from './dto/notification-campaign.swagger.dto';
import {
  ApproveSmsTemplateDto,
  GrantSmsConsentDto,
  PreviewSmsTemplateDto,
  RevokeSmsConsentDto,
  SmsCampaignDto,
  SmsReportQueryDto,
  SmsUndeliveredQueryDto,
  UpsertSmsAccountDto,
  UpsertSmsTemplateDto,
} from './dto/sms.swagger.dto';

interface AuthedRequest {
  user?: { sub?: string; roles?: string[] };
}

/** (BE-21) Tizim SMS shablonlari — faqat SUPERADMIN o'zgartiradi. */
const SYSTEM_SMS_TEMPLATE_CODES = [
  'otp.login',
  TEMP_PASSWORD_SMS_TEMPLATE_CODE,
];

const OPT_OUT_INVALID = `<h2>Havola noto'g'ri</h2><p>Havola eskirgan yoki buzilgan.</p>`;

const optOutHtml = (body: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Elchi</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;text-align:center">` +
  body +
  `</body>`;

const sendVia = async <T = unknown>(
  client: ClientProxy,
  pattern: object,
  payload: object,
  timeoutMs = 15_000,
): Promise<T> =>
  firstValueFrom(
    client.send<T>(pattern, payload).pipe(timeout(timeoutMs)),
  ).catch((error: unknown) => {
    if (error instanceof TimeoutError) {
      throw new GatewayTimeoutException(
        'Bildirishnoma xizmati vaqtida javob bermadi (timeout)',
      );
    }
    throw error;
  });

/**
 * SMS boshqaruvi (admin): holat, tariflar, xarajat hisoboti, provayder
 * akkauntlari, shablonlar, kampaniya va rozilik.
 */
@ApiTags('SMS')
@ApiBearerAuth()
@Controller('notifications/sms')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
export class SmsGatewayController {
  constructor(@Inject('NOTIFICATION') private readonly client: ClientProxy) {}

  private send<T = unknown>(
    cmd: string,
    payload: object = {},
    timeoutMs?: number,
  ) {
    return sendVia<T>(this.client, { cmd }, payload, timeoutMs);
  }

  @Get('status')
  @ApiOperation({
    summary:
      'SMS holati: yoqilganmi, akkauntlar, bugungi sarf, kvota, tariflar',
  })
  status() {
    return this.send('notification.sms.status');
  }

  @Get('tariffs')
  @ApiOperation({ summary: "Bir bo'lak narxi (so'm). Sozlanmagan bo'lsa null" })
  tariffs() {
    return this.send('notification.sms.tariffs');
  }

  @Get('report')
  @ApiOperation({
    summary: "Xarajat hisoboti: Toshkent kuni × sinf (soni, yetkazilgan, so'm)",
  })
  report(@Query() query: SmsReportQueryDto) {
    return this.send('notification.sms.report', { ...query });
  }

  /**
   * (2026-12-19 BE-10) Yetkazilmagan SMS'lar: sabab kodi (`reason`), qayta
   * yuborsa bo'ladimi (`retryable`). OTP/parol matni hech qachon qaytmaydi.
   */
  @Get('undelivered')
  @ApiOperation({
    summary:
      "Yetkazilmagan SMS'lar (sukut 7 kun): sabab, raqam bo'yicha qidiruv, qayta yuborish mumkinmi",
  })
  undelivered(@Query() query: SmsUndeliveredQueryDto) {
    return this.send('notification.sms.undelivered.list', { ...query });
  }

  @Post('undelivered/:id/retry')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Yiqilgan SMS'ni qayta yuborish — bir marta; OTP/parol, bekor qilingan, roziliksiz va 3 kundan eski — 409",
  })
  retryUndelivered(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.send('notification.sms.undelivered.retry', {
      id,
      actor_id: req.user?.sub ?? null,
    });
  }

  @Get('accounts')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: 'Provayder akkauntlari (login maskalangan, parol qaytmaydi)',
  })
  accounts() {
    return this.send('notification.sms.accounts.list');
  }

  @Put('accounts')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: 'Provayder akkaunti — kredensial DB da shifrlanadi',
  })
  @ApiBody({ type: UpsertSmsAccountDto })
  upsertAccount(@Body() dto: UpsertSmsAccountDto, @Req() req: AuthedRequest) {
    return this.send('notification.sms.accounts.upsert', {
      ...dto,
      requester_id: req.user?.sub ?? null,
    });
  }

  @Get('templates')
  @ApiOperation({
    summary: "Shablonlar (kodlash, bo'laklar, tasdiq holati bilan)",
  })
  templates() {
    return this.send('notification.sms.templates.list');
  }

  @Post('templates')
  @ApiOperation({
    summary:
      "Shablon yaratish/yangilash (matn o'zgarsa provayder tasdig'i bekor). Tizim shablonlari (otp.login, user.temp_password) va `security` sinfi — faqat SUPERADMIN",
  })
  @ApiBody({ type: UpsertSmsTemplateDto })
  upsertTemplate(@Body() dto: UpsertSmsTemplateDto, @Req() req: AuthedRequest) {
    // (2026-12-19 BE-21) Kirish kodi va vaqtinchalik parol matni — xavfsizlik
    // yo'li (tungi taqiqsiz, alohida kvota): admin uni o'zgartira olsa, kodni
    // yashirish/firibgarlik matni qo'shish mumkin edi.
    const system =
      SYSTEM_SMS_TEMPLATE_CODES.includes(String(dto.code ?? '').trim()) ||
      dto.message_class === 'security';
    if (system && !req.user?.roles?.includes(RoleEnum.SUPERADMIN)) {
      throw new ForbiddenException(
        "Tizim shablonlarini (kirish kodi, vaqtinchalik parol) faqat superadmin o'zgartiradi",
      );
    }
    return this.send('notification.sms.templates.upsert', { ...dto });
  }

  @Post('templates/preview')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Muharrir hisoblagichi: kodlash (GSM-7/UCS-2), bo'laklar, UCS-2 ga o'tkazgan belgilar, taxminiy narx, PII (hech narsa yozilmaydi)",
  })
  @ApiBody({ type: PreviewSmsTemplateDto })
  previewTemplate(@Body() dto: PreviewSmsTemplateDto) {
    return this.send('notification.sms.templates.preview', { ...dto });
  }

  @Patch('templates/:id/approve')
  @ApiOperation({ summary: 'Provayder tasdiqlagan shablon id sini yozish' })
  @ApiBody({ type: ApproveSmsTemplateDto })
  approveTemplate(@Param('id') id: string, @Body() dto: ApproveSmsTemplateDto) {
    return this.send('notification.sms.templates.approve', { id, ...dto });
  }

  @Delete('templates/:id')
  @ApiOperation({ summary: "Shablonni o'chirish" })
  deleteTemplate(@Param('id') id: string) {
    return this.send('notification.sms.templates.delete', { id });
  }

  @Post('campaigns/preview')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Tasdiq oynasi: aniq qabul qiluvchilar, roziligi yo'qlar, prognoz narx (hech narsa yuborilmaydi)",
  })
  @ApiBody({ type: SmsCampaignDto })
  previewCampaign(@Body() dto: SmsCampaignDto) {
    return this.send('notification.sms.campaign.preview', { ...dto }, 30_000);
  }

  @Post('campaigns')
  @ApiOperation({
    summary:
      'Kampaniyani yuborish yoki rejalashtirish (scheduled_at; Idempotency-Key majburiy — takror 409)',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: SmsCampaignDto })
  sendCampaign(
    @Body() dto: SmsCampaignDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthedRequest,
  ) {
    return this.send(
      'notification.sms.campaign.send',
      {
        ...dto,
        idempotency_key: idempotencyKey ?? null,
        requester_id: req.user?.sub ?? null,
      },
      30_000,
    );
  }

  /** (2aS7PFX0) Faqat `scheduled` (hali navbatga qo'yilmagan) — aks holda 409. */
  @Post('campaigns/:id/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Rejalashtirilgan SMS kampaniyani bekor qilish (faqat status=scheduled; yuborilgani — 409)',
  })
  cancelCampaign(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.send('notification.sms.campaign.cancel', {
      id,
      requester_id: req.user?.sub ?? null,
    });
  }

  @Get('campaigns')
  @ApiOperation({
    summary:
      'Kampaniyalar tarixi: sent/failed/blocked; rejalashtirilgan — status=scheduled, scheduled_for, can_cancel',
  })
  campaigns(@Query('limit') limit?: string) {
    return this.send('notification.sms.campaign.history', {
      limit: Number(limit) || 50,
    });
  }

  /**
   * (H7kpCman) SMS kampaniya natijasi — bildirishnoma kampaniyasi bilan BIR
   * xil kontrakt (`kind: sms`): Yuborildi (provayder qabul qildi), Yetkazildi
   * (DLR; hali kelmagan — null), Xato, O'tkazib yuborildi (rozilik yo'q +
   * noto'g'ri raqam), SMS bloki (bo'laklar, GSM-7/UCS-2), taxminiy narx.
   */
  @Get('campaigns/:id/report')
  @ApiOperation({
    summary:
      "SMS kampaniya hisoboti: stats, DLR (kelmagan — null), bo'laklar/kodlash, taxminiy narx",
  })
  campaignReport(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.send('notification.campaign.report', {
      kind: 'sms',
      id,
      requester: { id: req.user?.sub ?? null, roles: req.user?.roles ?? [] },
    });
  }

  @Get('campaigns/:id/undelivered')
  @ApiOperation({
    summary: 'Yetkazilmagan SMS: ism / rol, maskalangan raqam, sabab',
  })
  campaignUndelivered(
    @Param('id') id: string,
    @Query() query: CampaignUndeliveredQueryDto,
  ) {
    return this.send('notification.campaign.undelivered', {
      ...query,
      kind: 'sms',
      id,
    });
  }

  /** Excel — FAQAT superadmin, `export` jurnali; >10 000 — 202 fon vazifasi. */
  @Get('campaigns/:id/undelivered/export')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: 'Yetkazilmagan SMS Excel (superadmin, telefon maskalangan)',
  })
  async exportCampaignUndelivered(
    @Param('id') id: string,
    @Req() req: AuthedRequest,
    @Res() res: Response,
  ) {
    const result = await this.send(
      'notification.campaign.export',
      {
        kind: 'sms',
        id,
        requester: { id: req.user?.sub ?? null, roles: req.user?.roles ?? [] },
        accept: CAMPAIGN_EXPORT_ACCEPT,
      },
      CAMPAIGN_EXPORT_TIMEOUT_MS,
    );
    sendCampaignExport(res, result);
  }

  @Post('consents')
  @ApiOperation({ summary: 'Reklama roziligini qayd etish (operator)' })
  @ApiBody({ type: GrantSmsConsentDto })
  grantConsent(@Body() dto: GrantSmsConsentDto, @Req() req: AuthedRequest) {
    return this.send('notification.sms.consent.grant', {
      ...dto,
      evidence: { ...(dto.evidence ?? {}), operator_id: req.user?.sub ?? null },
    });
  }

  @Post('consents/revoke')
  @HttpCode(200)
  @ApiOperation({ summary: "Raqam bo'yicha reklama roziligini bekor qilish" })
  @ApiBody({ type: RevokeSmsConsentDto })
  revokeConsent(@Body() dto: RevokeSmsConsentDto) {
    return this.send('notification.sms.consent.revoke', { ...dto });
  }
}

/**
 * Public SMS yo'llari: provayder DLR webhook'i va reklama SMS'dagi bekor qilish
 * havolasi. JWT yo'q — tekshiruv notification-service'da (sir o'sha yerda).
 */
@ApiTags('SMS')
@Controller()
export class SmsPublicGatewayController {
  constructor(@Inject('NOTIFICATION') private readonly client: ClientProxy) {}

  @Public()
  @Post('webhooks/sms/:provider')
  @HttpCode(200)
  @ApiOperation({
    summary: 'SMS yetkazilganlik hisoboti (DLR) — har xabar HMAC token bilan',
  })
  deliveryReport(
    @Param('provider') provider: string,
    @Query() query: Record<string, unknown>,
    @Body() body: Record<string, unknown>,
  ) {
    return sendVia(
      this.client,
      { cmd: 'notification.sms.dlr' },
      {
        provider: String(provider ?? '').toLowerCase(),
        query: query ?? {},
        body: body ?? {},
      },
    );
  }

  /**
   * (2026-12-19 BE-11) Havolani OCHISH obunadan chiqarmaydi: messenjer
   * oldindan ko'rishi, antivirus va pochta skanerlari havolani o'zi ochadi.
   * GET — tokenni tekshirib tugmali sahifa; chiqish — tugma (POST).
   */
  @Public()
  @Get('sms/stop/:token')
  @ApiOperation({
    summary:
      'Reklama SMS dan chiqish havolasi — tasdiqlash sahifasi (obunadan chiqarmaydi)',
  })
  async optOutPage(@Param('token') token: string, @Res() res: Response) {
    const ok = await this.optOutCall(token, true);
    const action = `/sms/stop/${encodeURIComponent(token)}`;
    res
      .status(ok ? 200 : 404)
      .type('html')
      .send(
        optOutHtml(
          ok
            ? `<h2>Reklama SMS'laridan chiqish</h2><p>Elchi reklama va aksiya SMS'lari endi kelmaydi. Buyurtma holati haqidagi xabarlar kelaveradi.</p>` +
                `<form method="post" action="${action}"><button type="submit" style="font:inherit;font-weight:600;padding:12px 24px;min-height:44px;border:0;border-radius:8px;background:#1d4ed8;color:#fff;cursor:pointer">Obunani bekor qilish</button></form>`
            : OPT_OUT_INVALID,
        ),
      );
  }

  @Public()
  @Post('sms/stop/:token')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reklama SMS dan chiqish (sahifadagi tugma)' })
  async optOut(@Param('token') token: string, @Res() res: Response) {
    const ok = await this.optOutCall(token, false);
    res
      .status(ok ? 200 : 404)
      .type('html')
      .send(
        optOutHtml(
          ok
            ? `<h2>Obuna bekor qilindi</h2><p>Siz Elchi reklama SMS'laridan chiqdingiz. Buyurtma holati haqidagi xabarlar kelaveradi.</p>`
            : OPT_OUT_INVALID,
        ),
      );
  }

  private async optOutCall(token: string, dryRun: boolean): Promise<boolean> {
    try {
      await sendVia(
        this.client,
        { cmd: 'notification.sms.opt_out' },
        { token, dry_run: dryRun },
      );
      return true;
    } catch {
      return false;
    }
  }
}
