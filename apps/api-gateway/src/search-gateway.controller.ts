import {
  Controller,
  Get,
  Inject,
  Logger,
  Optional,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { firstValueFrom, timeout } from 'rxjs';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Roles as RoleEnum } from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import {
  operatorReadMarkets,
  operatorReadMarketsPayload,
  resolveOperatorMarketScope,
} from './auth/market-operator-market';
import { Public } from './auth/public.decorator';
import {
  LogistRegionScopeService,
  isLogistRequester,
  projectLogistPayload,
} from './auth/logist-scope';

interface JwtUser {
  sub: string;
  username: string;
  roles: string[];
  branch_id?: string | null;
}

/** users.id — bigint. */
const MARKET_ID_RE = /^[0-9]{1,19}$/;

@ApiTags('Search')
@Controller('search')
export class SearchGatewayController {
  constructor(
    @Inject('SEARCH') private readonly searchClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    // hGcR8kio — logist viloyatlari (yo'q bo'lsa logist faqat viloyat/tuman
    // nomlarini topadi — fail-closed).
    @Optional() private readonly logistScope?: LogistRegionScopeService,
  ) {}

  private readonly logger = new Logger(SearchGatewayController.name);

  /**
   * hGcR8kio — LOGIST qidiruvi o'z viloyatlari doirasida: viloyatlar
   * logistics'dan (gateway yordamchisi). Logist emas — `null` (maydon
   * uzatilmaydi). Xato yoki xizmat yo'q — `[]` (FAIL-CLOSED: buyurtma/mijoz
   * chiqmaydi, qidiruv yiqilmaydi).
   */
  private async resolveLogistRegionIds(
    user: JwtUser | undefined,
  ): Promise<string[] | null> {
    if (!isLogistRequester(user?.roles)) {
      return null;
    }
    if (!this.logistScope) {
      return [];
    }
    try {
      return await this.logistScope.regionIds(user?.sub);
    } catch (error) {
      this.logger.warn(
        `search (logist ${user?.sub}): viloyatlar olinmadi — buyurtma/mijoz natijasi yo'q: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /**
   * ISeuwhfr — MARKET_OPERATOR qidiruvi faol marketlari doirasida: operator
   * a'zoliklaridan (`auth/market-operator-market.ts`; so'rovdagi qiymatga
   * ishonilmaydi). 1 faol market — `market_id`; 2+ — hammasi `market_ids`
   * (3b, ega D5). Admin/superadmin va boshqa rollar uchun so'ralmaydi
   * (`null`). Biriktirilmagan / identity javob bermadi → `market_id: ''` —
   * buyurtmalar chiqmaydi (fail-closed), qolgan qidiruv ishlayveradi.
   */
  private async resolveOperatorSearchScope(
    user: JwtUser | undefined,
  ): Promise<{ market_id: string } | { market_ids: string[] } | null> {
    const roles = (user?.roles ?? []).map((role) =>
      String(role ?? '').toLowerCase(),
    );
    if (
      !roles.includes(RoleEnum.MARKET_OPERATOR) ||
      roles.includes(RoleEnum.SUPERADMIN) ||
      roles.includes(RoleEnum.ADMIN)
    ) {
      return null;
    }
    const read = operatorReadMarkets(
      await resolveOperatorMarketScope(this.identityClient, user?.sub),
    );
    if (!read.ok) {
      return { market_id: '' };
    }
    const payload = operatorReadMarketsPayload(read);
    return 'market_id' in payload && !MARKET_ID_RE.test(payload.market_id)
      ? { market_id: '' }
      : payload;
  }

  @Public()
  @Get('health')
  @ApiOperation({ summary: 'Search service health check' })
  health() {
    return this.searchClient
      .send({ cmd: 'search.health' }, {})
      .pipe(timeout(8000));
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Global search',
    description:
      "Imtiyozsiz rollar (2026-12-08, oq ro'yxat): viloyat/tuman nomlari; buyurtma — faqat o'ziniki (market/kuryer/mijoz); mahsulot — market o'zinikini; pochta — kuryer o'ziga biriktirilganini; boshqa hamma narsa yopiq. ISeuwhfr: market operatori — biriktirilgan marketining buyurtmalari va mahsulotlari (market biriktirilmagan bo'lsa chiqmaydi). " +
      '`exclude_source` — shu manba natijaga kirmaydi (header qidiruvi buyurtmalarni `GET /orders?search=` dan oladi: `exclude_source=order`). ' +
      "hGcR8kio — LOGIST: o'ziga biriktirilgan viloyatlardagi buyurtmalar, shu viloyatlarda buyurtmasi bor mijozlar (ism/telefon bo'yicha, telefon formati normallashtiriladi), o'z viloyatlari pochtalari va viloyat/tuman nomlari; xodimlar (kuryer, menejer, market) va boshqa manbalar yo'q. Natija — faqat {id, source, type, sourceId, title} (summa, telefon, metadata yo'q).",
  })
  @ApiQuery({ name: 'q', required: false, type: String })
  @ApiQuery({ name: 'type', required: false, type: String })
  @ApiQuery({ name: 'source', required: false, type: String })
  @ApiQuery({ name: 'exclude_source', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  async query(
    @Query('q') q?: string,
    @Query('type') type?: string,
    @Query('source') source?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
    @Query('exclude_source') excludeSource?: string,
  ) {
    const operatorScope = await this.resolveOperatorSearchScope(req?.user);
    const logistRegionIds = await this.resolveLogistRegionIds(req?.user);
    // gShYHHGj — ikkinchi qavat: search-service logist natijasini allaqachon
    // {id, source, type, sourceId, title} gacha qisqartiradi; gateway ham
    // LOGIST javobidan pul kalitlarini olib tashlaydi (servis o'zgarsa ham
    // moliya sizmaydi). Boshqa rollar uchun javob o'zgarmaydi.
    const result = await firstValueFrom(
      this.searchClient
        .send<unknown>(
          { cmd: 'search.query' },
          {
            q,
            type,
            source,
            excludeSource:
              typeof excludeSource === 'string' ? excludeSource : undefined,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            // Scope results to the caller so the index cannot be harvested for PII.
            requester: {
              id: req?.user?.sub,
              roles: req?.user?.roles ?? [],
              // ISeuwhfr: faqat market operatori uchun (identity'dan).
              ...(operatorScope ?? {}),
              // hGcR8kio: faqat logist uchun (logistics'dan).
              ...(logistRegionIds !== null
                ? { region_ids: logistRegionIds }
                : {}),
            },
          },
        )
        .pipe(timeout(8000)),
    );
    return projectLogistPayload(req?.user?.roles, result);
  }
}
