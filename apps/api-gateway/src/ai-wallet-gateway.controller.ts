import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Headers,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { firstValueFrom, TimeoutError, timeout } from 'rxjs';
import {
  AI_WALLET_CMD,
  RMQ_GATEWAY_TIMEOUT,
  Roles as RoleEnum,
  type AiBillingSettings,
  type AiWalletListItem,
  type AiWalletState,
  type AiWalletTxView,
} from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import {
  OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
  OPERATOR_MARKET_FOREIGN_MESSAGE,
  operatorMarketScopeFromProfile,
  pickOperatorMarket,
} from './auth/market-operator-market';
import {
  AiBillingSettingsDto,
  AiWalletAdjustDto,
  AiWalletLimitsDto,
  AiWalletSetModeDto,
  AiWalletTopupDto,
} from './dto/ai-wallet.dto';
import { successRes } from '../../../libs/common/helpers/response';

type JwtUser = { sub?: string; roles?: string[] };

const ID_RE = /^\d{1,19}$/;
const IDENTITY_TIMEOUT_MS = 5_000;

interface MarketRecord {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  ai_price_per_order?: unknown;
}

/**
 * AI HAMYON — superadmin boshqaruvi va market ko'rinishi (ega 2026-12-06,
 * Beepost `ai-balance` modeli):
 *
 *  - SUPERADMIN: rejim (`off` / `prepaid` / `cashbox`), to'ldirish, ±
 *    tuzatish va bonus, market chegaralari, legacy sana. YOZISH FAQAT
 *    SUPERADMIN (ega: «faqat superadmin»); ADMIN faqat o'qiydi.
 *  - MARKET / MARKET_OPERATOR: `GET /ai-wallets/me` va `…/me/history` —
 *    market id SERVER tomonda (token / faol a'zolik), boshqa marketni ko'rib
 *    bo'lmaydi.
 *
 * Narx: market `ai_price_per_order` (NULL — global `AI_PRICE_PER_ORDER`,
 * 0 — bepul) — mavjud market tahriri orqali o'zgaradi.
 */
@ApiTags('AI')
@ApiBearerAuth()
@Controller('ai-wallets')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AiWalletGatewayController {
  private readonly logger = new Logger(AiWalletGatewayController.name);

  constructor(
    @Inject('AI') private readonly aiClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
  ) {}

  // ─── Market o'zi ───

  @Get('me')
  @Roles(RoleEnum.MARKET, RoleEnum.MARKET_OPERATOR)
  @ApiOperation({
    summary:
      'Market AI hisobi: rejim, balans, narx, ≈ necha buyurtmaga yetadi, bugungi tahlillar',
  })
  async me(
    @Req() req: { user: JwtUser },
    @Query('market_id') marketIdQuery?: string,
  ) {
    const marketId = await this.ownMarketId(req.user, marketIdQuery);
    const market = await this.loadMarket(marketId);
    const state = await this.ai<AiWalletState>(AI_WALLET_CMD.state, {
      market_id: marketId,
      price_override: this.priceOf(market),
    });
    return successRes(state);
  }

  @Get('me/history')
  @Roles(RoleEnum.MARKET, RoleEnum.MARKET_OPERATOR)
  @ApiOperation({ summary: 'Market AI hisobi jurnali (yangisi birinchi)' })
  async meHistory(
    @Req() req: { user: JwtUser },
    @Query('market_id') marketIdQuery?: string,
    @Query('limit') limit?: string,
    @Query('before_id') beforeId?: string,
  ) {
    const marketId = await this.ownMarketId(req.user, marketIdQuery);
    return successRes(
      await this.ai<{ items: AiWalletTxView[]; next_before_id: string | null }>(
        AI_WALLET_CMD.history,
        { market_id: marketId, limit, before_id: beforeId },
      ),
    );
  }

  // ─── Sozlamalar (`:marketId` dan OLDIN) ───

  @Get('settings')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      'AI hamyon sozlamalari: legacy bepul davr sanasi va sukutlar (narx, qarz chegarasi, kunlik limit)',
  })
  async settings() {
    return successRes(
      await this.ai<AiBillingSettings>(AI_WALLET_CMD.settingsGet, {}),
    );
  }

  @Patch('settings')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary:
      "Legacy sana: shu sanadan keyin rejimi tanlanmagan (legacy) marketlarda AI o'chadi",
  })
  async updateSettings(
    @Body() dto: AiBillingSettingsDto,
    @Req() req: { user: JwtUser },
  ) {
    return successRes(
      await this.ai<AiBillingSettings>(AI_WALLET_CMD.settingsUpdate, {
        ...(dto && 'legacy_cutoff_at' in dto
          ? { legacy_cutoff_at: dto.legacy_cutoff_at ?? null }
          : {}),
        actor_id: req.user?.sub,
      }),
    );
  }

  // ─── Superadmin: ro'yxat va bitta market ───

  @Get()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({
    summary:
      "AI hamyonlar ro'yxati (qatori bor marketlar): rejim, balans, 30 kunlik AI buyurtma va yechim, oxirgi to'ldirish",
  })
  async list() {
    const items = await this.ai<AiWalletListItem[]>(AI_WALLET_CMD.list, {});
    const rows = Array.isArray(items) ? items : [];
    const markets = await this.loadMarkets(rows.map((r) => r.market_id));
    return successRes(
      rows.map((row) => {
        const market = markets.get(row.market_id);
        return {
          ...row,
          market_name: market ? this.str(market.name) || null : null,
          market_status: market ? this.str(market.status) || null : null,
          ai_price_per_order: market ? this.priceOf(market) : null,
        };
      }),
    );
  }

  @Get(':marketId')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Market AI hisobi (superadmin ko‘rinishi)' })
  async getOne(@Param('marketId') marketIdParam: string) {
    const marketId = this.marketIdParam(marketIdParam);
    const market = await this.loadMarket(marketId);
    const state = await this.ai<AiWalletState>(AI_WALLET_CMD.state, {
      market_id: marketId,
      price_override: this.priceOf(market),
    });
    return successRes({
      ...state,
      market_name: this.str(market.name) || null,
      ai_price_per_order: this.priceOf(market),
    });
  }

  @Get(':marketId/history')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiOperation({ summary: 'Market AI hisobi jurnali (superadmin)' })
  async history(
    @Param('marketId') marketIdParam: string,
    @Query('limit') limit?: string,
    @Query('before_id') beforeId?: string,
  ) {
    const marketId = this.marketIdParam(marketIdParam);
    return successRes(
      await this.ai(AI_WALLET_CMD.history, {
        market_id: marketId,
        limit,
        before_id: beforeId,
      }),
    );
  }

  @Patch(':marketId/mode')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary:
      "AI rejimi: off | prepaid | cashbox. Oldindan to'lov → kassa: qolgan balans market kassasiga o'tadi",
  })
  async setMode(
    @Param('marketId') marketIdParam: string,
    @Body() dto: AiWalletSetModeDto,
    @Req() req: { user: JwtUser },
  ) {
    const marketId = this.marketIdParam(marketIdParam);
    const market = await this.loadMarket(marketId);
    return successRes(
      await this.ai(AI_WALLET_CMD.setMode, {
        market_id: marketId,
        mode: dto?.mode,
        note: dto?.note,
        actor_id: req.user?.sub,
        price_override: this.priceOf(market),
      }),
    );
  }

  @Post(':marketId/topup')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary:
      "Oldindan to'lovni kiritish (market to'lagan summa). `Idempotency-Key` sarlavhasi — takroriy bosish ikki marta qo'shmaydi",
  })
  async topup(
    @Param('marketId') marketIdParam: string,
    @Body() dto: AiWalletTopupDto,
    @Req() req: { user: JwtUser },
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const marketId = this.marketIdParam(marketIdParam);
    const market = await this.loadMarket(marketId);
    return successRes(
      await this.ai(AI_WALLET_CMD.topup, {
        market_id: marketId,
        amount_uzs: dto?.amount_uzs,
        note: dto?.note,
        actor_id: req.user?.sub,
        price_override: this.priceOf(market),
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      }),
    );
  }

  @Post(':marketId/adjust')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: "Balansni qo'lda tuzatish (±) yoki bonus — izoh majburiy",
  })
  async adjust(
    @Param('marketId') marketIdParam: string,
    @Body() dto: AiWalletAdjustDto,
    @Req() req: { user: JwtUser },
  ) {
    const marketId = this.marketIdParam(marketIdParam);
    await this.loadMarket(marketId);
    return successRes(
      await this.ai(AI_WALLET_CMD.adjust, {
        market_id: marketId,
        delta_uzs: dto?.delta_uzs,
        kind: dto?.kind,
        note: dto?.note,
        actor_id: req.user?.sub,
      }),
    );
  }

  @Patch(':marketId/limits')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary:
      'Market chegaralari: kassa qarzi chegarasi va kunlik tahlil limiti (null — sukut)',
  })
  async limits(
    @Param('marketId') marketIdParam: string,
    @Body() dto: AiWalletLimitsDto,
  ) {
    const marketId = this.marketIdParam(marketIdParam);
    await this.loadMarket(marketId);
    return successRes(
      await this.ai(AI_WALLET_CMD.setLimits, {
        market_id: marketId,
        ...(dto && 'debt_limit_uzs' in dto
          ? { debt_limit_uzs: dto.debt_limit_uzs ?? null }
          : {}),
        ...(dto && 'parse_daily_limit' in dto
          ? { parse_daily_limit: dto.parse_daily_limit ?? null }
          : {}),
      }),
    );
  }

  // ─── Yordamchilar ───

  private marketIdParam(raw: string): string {
    const id = this.str(raw).trim();
    if (!ID_RE.test(id)) throw new BadRequestException("marketId noto'g'ri");
    return id;
  }

  private str(value: unknown): string {
    return typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : '';
  }

  /** `ai_price_per_order` — nomanfiy son yoki null (global). */
  private priceOf(market: MarketRecord | null | undefined): number | null {
    const raw = market?.ai_price_per_order;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  /** So'rovchining o'z marketi (MARKET — token; operator — faol a'zolik). */
  private async ownMarketId(
    user: JwtUser,
    requested?: string,
  ): Promise<string> {
    const roles = Array.isArray(user?.roles) ? user.roles : [];
    if (roles.includes(RoleEnum.MARKET)) {
      const id = this.str(user?.sub).trim();
      if (!ID_RE.test(id)) throw new ForbiddenException('Market aniqlanmadi');
      return id;
    }
    const profile: unknown = await firstValueFrom(
      this.identityClient
        .send({ cmd: 'identity.user.find_by_id' }, { id: user?.sub })
        .pipe(timeout(IDENTITY_TIMEOUT_MS)),
    ).catch(() => null);
    const pick = pickOperatorMarket(
      operatorMarketScopeFromProfile(profile),
      requested,
      { ignoreRequestedWhenSingle: true },
    );
    if (pick.ok) return pick.marketId;
    if (pick.reason === 'unassigned') {
      throw new ForbiddenException(
        'Operator hech qaysi marketga biriktirilmagan',
      );
    }
    if (pick.reason === 'foreign') {
      throw new ForbiddenException(OPERATOR_MARKET_FOREIGN_MESSAGE);
    }
    throw new BadRequestException(OPERATOR_MARKET_AMBIGUOUS_MESSAGE);
  }

  /** Market yozuvi (404 — topilmadi / market emas). */
  private async loadMarket(marketId: string): Promise<MarketRecord> {
    let response: unknown;
    try {
      response = await firstValueFrom(
        this.identityClient
          .send({ cmd: 'identity.market.find_by_id' }, { id: marketId })
          .pipe(timeout(IDENTITY_TIMEOUT_MS)),
      );
    } catch (error: unknown) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException('Identity xizmati javob bermadi');
      }
      throw error;
    }
    const market = (response as { data?: MarketRecord } | null)?.data ?? null;
    if (!market) throw new NotFoundException('Market topilmadi');
    return market;
  }

  /** Ro'yxat uchun nomlar — xato bo'lsa bo'sh (ro'yxat baribir qaytadi). */
  private async loadMarkets(ids: string[]): Promise<Map<string, MarketRecord>> {
    const map = new Map<string, MarketRecord>();
    const unique = [...new Set(ids.filter((id) => ID_RE.test(id)))];
    if (!unique.length) return map;
    try {
      const response: unknown = await firstValueFrom(
        this.identityClient
          .send({ cmd: 'identity.market.find_by_ids' }, { ids: unique })
          .pipe(timeout(IDENTITY_TIMEOUT_MS)),
      );
      const rows = (response as { data?: unknown } | null)?.data;
      for (const row of Array.isArray(rows) ? (rows as MarketRecord[]) : []) {
        const id = this.str(row?.id);
        if (id) map.set(id, row);
      }
    } catch (error: unknown) {
      this.logger.warn(
        `ai-wallets list: market nomlari olinmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return map;
  }

  /** ai-service hamyon buyrug'i (`ai_queue`), timeout — 504. */
  private async ai<T = unknown>(cmd: string, payload: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.aiClient
          .send<T>({ cmd }, payload)
          .pipe(timeout(RMQ_GATEWAY_TIMEOUT)),
      );
    } catch (error: unknown) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException('AI service javob bermadi');
      }
      throw error;
    }
  }
}
