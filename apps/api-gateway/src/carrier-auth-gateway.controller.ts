import {
  BadRequestException,
  Body,
  Controller,
  Logger,
  Optional,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CARRIER_ERROR_CODES } from '@app/common';
import { CarrierApiKeyGuard } from './auth/carrier-api-key.guard';
import { CarrierTokenService } from './auth/carrier-token.service';
import { CarrierAuthTokenRoute } from './carrier-olcha-routes';
import {
  CarrierRequestJournal,
  noteCarrierRequest,
} from './carrier-request-journal';
import { CarrierAuthTokenResponseDto } from './dto/carrier.swagger.dto';

/** Olcha (Yii2) 401 matni — `AuthTokenRequest` xatosi bilan bir xil. */
export const CARRIER_AUTH_INVALID_MESSAGE = 'Invalid username or password.';

export type CarrierAuthRequest = {
  headers: Record<string, unknown>;
  ip?: string;
  ips?: string[];
};

const field = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

/**
 * CARRIER API — OLCHA USLUBIDAGI TOKEN (`POST /carrier/auth/token`; Olcha'dagi
 * kabi prefikssiz `POST /auth/token` ham shu handlerga keladi —
 * `carrier-olcha-root-gateway.controller.ts`).
 *
 * https://api.olchamarket.uz/swagger `POST /auth/token` bilan AYNI: JSON yoki
 * `application/x-www-form-urlencoded` `{username, password}` →
 * `{access_token, token_type: "Bearer", expires_in: 3600}`; noto'g'ri bo'lsa
 * 401 `{name, message: "Invalid username or password.", code: 0, status}`.
 *
 * Login/parol YANGI SIR EMAS: `username` — carrier akkaunt ID'si, `password`
 * — o'sha akkauntning `elc_` API kaliti. Shuning uchun migratsiya yo'q va
 * kalitning butun hayoti (rotatsiya, to'xtatish, IP ro'yxati, kurier holati)
 * token yo'lida ham AYNAN ishlaydi: tekshiruv `CarrierApiKeyGuard.admit`.
 *
 * Kontrakt: docs/public/CARRIER_API.md §10.
 */
@ApiTags('Carrier')
@Controller('carrier')
export class CarrierAuthGatewayController {
  private readonly logger = new Logger(CarrierAuthGatewayController.name);

  constructor(
    private readonly keys: CarrierApiKeyGuard,
    private readonly tokens: CarrierTokenService,
    @Optional() private readonly journal?: CarrierRequestJournal,
  ) {}

  @CarrierAuthTokenRoute('carrier')
  async token(
    @Body() body: Record<string, unknown>,
    @Req() req: CarrierAuthRequest,
  ): Promise<CarrierAuthTokenResponseDto> {
    const username = field(body?.username);
    const password = field(body?.password);
    /**
     * Jurnal (2026-12-03): `username` — akkaunt ID; parol xato bo'lsa ham
     * shu akkaunt jurnalida «401» ko'rinsin (kompaniya «ishlamayapti» desa,
     * sababi ko'rinadi). Raqam bo'lmagan / mavjud bo'lmagan ID — yozilmaydi
     * (integration FK bilan tashlaydi). Parol HECH QACHON yozilmaydi.
     */
    this.journal?.begin(req, username);
    if (!username || !password) {
      throw new BadRequestException('username va password majburiy');
    }

    const found = await this.keys.resolveByKey(password);
    /**
     * Kalit topilmadi YOKI boshqa akkauntniki — bitta javob: login/parolning
     * qaysi biri xatoligi aytilmaydi.
     */
    if (!found || String(found.id) !== username) {
      throw new UnauthorizedException(CARRIER_AUTH_INVALID_MESSAGE);
    }
    // Faol emas / IP / kurier — `X-Api-Key` yo'lidagi AYNI qaror (403).
    this.keys.admit(req, found);
    /**
     * Barmoq izisiz token rotatsiyada bekor bo'lmasdi — bermaymiz. Faqat
     * rolling deploy oralig'ida (eski integration-service) bo'lishi mumkin.
     */
    if (!found.token_fp || !/^[0-9a-f]{32}$/.test(found.token_fp)) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        message: "Token berib bo'lmadi — birozdan keyin qayta urining",
        code: CARRIER_ERROR_CODES.KEY_CHECK_UNAVAILABLE,
      });
    }
    this.logger.log(`carrier ${found.id}: access token issued`);
    noteCarrierRequest(req, 'Token berildi (1 soat)');
    return this.tokens.issue({
      id: String(found.id),
      token_fp: found.token_fp,
    });
  }
}
