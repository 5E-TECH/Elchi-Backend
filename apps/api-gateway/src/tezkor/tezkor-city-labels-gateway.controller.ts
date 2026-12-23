import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Logger,
  Param,
  Query,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { firstValueFrom, timeout } from 'rxjs';
import {
  CITY_LABEL_FORMAT_DEFAULT,
  TEZKOR_CITY_ORDER_CMD as CMD,
  type CityLabelData,
  type CityLabelFormat,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import {
  TEZKOR_MARKET_ROLES,
  tezkorReadMarkets,
  tezkorSend,
  type TezkorJwtUser,
} from './tezkor-market-scope';
import {
  TezkorLabelQueryDto,
  TezkorLabelsQueryDto,
  TezkorRecipientLookupQueryDto,
  TezkorRecipientLookupResponseDto,
} from './tezkor-admin.dto';
import { renderTezkorLabelsPdf, type TezkorLabelRow } from './tezkor-label.pdf';

const ID_RE = /^[1-9]\d{0,18}$/;
/** Tuman nomi — ixtiyoriy bezak: qisqa kutish, xato bo'lsa nomsiz. */
const DISTRICT_LOOKUP_TIMEOUT_MS = 2_000;
/**
 * Oluvchi qidiruvi (M-03): har kiritishda chaqirilmaydi (FE telefon
 * to'liq bo'lganda), lekin manzil oshkor qiladi — umumiy 60/min dan qattiqroq.
 */
const RECIPIENT_LOOKUP_THROTTLE = { default: { limit: 30, ttl: 60_000 } };

type AuthedRequest = { user: TezkorJwtUser };

/**
 * Elchi Tezkor (BE-02 PR-C) — do'kon: yorliq PDF (M-15) va oldingi
 * oluvchini topish (M-03). MARKET va MARKET_OPERATOR; faqat o'z do'koni
 * buyurtmalari (begona — 404). `TEZKOR_ENABLED=false` — 404.
 *
 * DIQQAT: modulda `TezkorCityOrdersGatewayController` DAN OLDIN
 * ro'yxatdan o'tadi — aks holda `GET /tezkor/orders/labels` ni
 * `GET /tezkor/orders/:id` ushlab oladi.
 */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_MARKET_ROLES)
export class TezkorCityLabelsGatewayController {
  private readonly logger = new Logger(TezkorCityLabelsGatewayController.name);

  constructor(
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
  ) {}

  @Get('orders/labels')
  @ApiOperation({
    summary:
      'Bir nechta buyurtma yorlig‘i (M-15) — bitta PDF, har biri alohida sahifa',
    description:
      "`ids` — vergul bilan 1…50 id. Bittasi ham topilmasa / boshqa do'konniki — 404 `CITY_ORDER_NOT_FOUND` (`order_ids`). Yorliqda: `ET-<id>`, QR, do'kon raqami, oluvchi ismi, olish → topshirish manzili, o'lcham, COD, sana (telefon va kodlar YO'Q).",
  })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'application/pdf' })
  async labels(
    @Req() req: AuthedRequest,
    @Query() query: TezkorLabelsQueryDto,
  ) {
    const ids = [...new Set(query.ids.split(','))];
    return this.render(req, ids, query.market_id, query.format);
  }

  @Get('orders/:id/label')
  @ApiOperation({ summary: 'Buyurtma yorlig‘i (M-15) — PDF' })
  @ApiParam({ name: 'id', example: '1024' })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'application/pdf' })
  @ApiNotFoundResponse({
    description: "Yo'q yoki boshqa do'konniki — `CITY_ORDER_NOT_FOUND`",
  })
  async label(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: TezkorLabelQueryDto,
  ) {
    if (!ID_RE.test(String(id ?? ''))) {
      throw new BadRequestException("id musbat butun son bo'lishi kerak");
    }
    return this.render(req, [id], query.market_id, query.format);
  }

  @Get('recipients/lookup')
  @Throttle(RECIPIENT_LOOKUP_THROTTLE)
  @ApiOperation({
    summary: 'Oldingi oluvchi (M-03): shu do‘konning buyurtmalaridan',
    description:
      "Telefon bo'yicha FAQAT shu do'kon(lar)ning Tezkor buyurtmalaridan oxirgi 5 ta har xil (ism + manzil), 365 kun ichida. Boshqa do'kon ma'lumoti hech qachon qaytmaydi. 30 so'rov/daqiqa.",
  })
  @ApiOkResponse({ type: TezkorRecipientLookupResponseDto })
  async recipientsLookup(
    @Req() req: AuthedRequest,
    @Query() query: TezkorRecipientLookupQueryDto,
  ) {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      query.market_id,
    );
    return tezkorSend(this.orderClient, CMD.recipientsLookup, {
      phone: query.phone,
      ...scope,
    });
  }

  private async render(
    req: AuthedRequest,
    ids: string[],
    requestedMarket: string | undefined,
    format: CityLabelFormat = CITY_LABEL_FORMAT_DEFAULT,
  ): Promise<StreamableFile> {
    const scope = await tezkorReadMarkets(
      this.identityClient,
      req.user,
      requestedMarket,
    );
    const res = (await tezkorSend(this.orderClient, CMD.labelData, {
      ids,
      ...scope,
    })) as { data?: CityLabelData[] } | null;
    const rows = Array.isArray(res?.data) ? res.data : [];
    if (!rows.length) {
      throw new BadRequestException('Yorliq uchun buyurtma topilmadi');
    }
    const names = await this.districtNames(rows);
    const pdf = await renderTezkorLabelsPdf(
      rows.map((row): TezkorLabelRow => ({
        ...row,
        dropoff_district_name: row.dropoff_district_id
          ? (names.get(row.dropoff_district_id) ?? null)
          : null,
      })),
      format,
    );
    const filename =
      rows.length === 1
        ? `${rows[0].order_number}.pdf`
        : 'tezkor-yorliqlar.pdf';
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${filename}"`,
      length: pdf.length,
    });
  }

  /** Tuman nomlari (logistics, fail-open — nomsiz ham yorliq chiqadi). */
  private async districtNames(
    rows: readonly CityLabelData[],
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        rows
          .map((row) => row.dropoff_district_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const names = new Map<string, string>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const res = await firstValueFrom(
            this.logisticsClient
              .send<{ data?: { name?: unknown } }>(
                { cmd: 'logistics.district.find_by_id' },
                { id },
              )
              .pipe(timeout(DISTRICT_LOOKUP_TIMEOUT_MS)),
          );
          const name = res?.data?.name;
          if (typeof name === 'string' && name.trim()) {
            names.set(id, name.trim());
          }
        } catch (error: unknown) {
          this.logger.warn(
            `tezkor label: tuman #${id} nomi olinmadi: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
    return names;
  }
}
