import {
  Body,
  Controller,
  GatewayTimeoutException,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  RMQ_GATEWAY_TIMEOUT,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_APPROVAL_VIEW_ROLES,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuditEnrichmentService } from '../audit/audit-enrichment.service';
import { ParseBigintIdPipe } from '../pipes/parse-bigint-id.pipe';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import {
  TezkorApprovalListQueryDto,
  TezkorApprovalListResponseDto,
  TezkorApprovalRejectRequestDto,
  TezkorApprovalResponseDto,
} from './tezkor.dto';

interface JwtUser {
  sub: string;
  roles?: string[];
}

type Envelope = { data?: unknown } | null | undefined;

const PERSON_FIELDS = ['requested_by', 'approved_by', 'decided_by'] as const;

/**
 * Elchi Tezkor (BE-01) — umumiy 2 bosqichli tasdiq (TZ v0.2 3.1) →
 * finance-service `finance.tezkor.approval.*`.
 *
 * Kirish: superadmin, admin, moliya, katta dispetcher (ro'yxat + qaror).
 * Qaror qoidalari finance'da: so'rovchi o'zi tasdiqlay olmaydi
 * (403 `APPROVAL_SAME_USER`), tur bo'yicha rol (`APPROVAL_ROLE_FORBIDDEN`:
 * sozlama/tarif — admin, pul turlari — moliya), faqat `pending`
 * (409 `APPROVAL_NOT_PENDING`), bekor — faqat so'rovchi
 * (403 `APPROVAL_NOT_REQUESTER`). Takroriy bosish idempotent.
 * `TEZKOR_ENABLED=false` — hammasi 404.
 */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor/approvals')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(...TEZKOR_APPROVAL_VIEW_ROLES)
export class TezkorApprovalsGatewayController {
  constructor(
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    private readonly auditEnrichment: AuditEnrichmentService,
  ) {}

  @Get()
  @ApiOperation({
    summary: "Tasdiq so'rovlari navbati (yangisi birinchi)",
    description:
      'Filtr: `status` (pending | approved | rejected | cancelled), `kind`, `entity_type` + `entity_id`. Sahifa: `page`, `limit` (≤ 100). Qatorlarda `requested_by_name` / `approved_by_name` / `decided_by_name` (identity javob bermasa — null).',
  })
  @ApiOkResponse({ type: TezkorApprovalListResponseDto })
  async list(@Query() query: TezkorApprovalListQueryDto) {
    const res = await this.finance(TEZKOR_APPROVAL_CMD.list, { ...query });
    const data = (res as Envelope)?.data as { items?: unknown[] } | undefined;
    await this.withNames(Array.isArray(data?.items) ? data.items : []);
    return res;
  }

  @Get(':id')
  @ApiOperation({ summary: "Bitta tasdiq so'rovi" })
  @ApiParam({ name: 'id', description: "Tasdiq so'rovi id" })
  @ApiOkResponse({ type: TezkorApprovalResponseDto })
  async getOne(@Param('id', ParseBigintIdPipe) id: string) {
    return this.withRowNames(
      await this.finance(TEZKOR_APPROVAL_CMD.get, { id }),
    );
  }

  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({
    summary: "So'rovni tasdiqlash (ikkinchi xodim)",
    description:
      "So'rovchi o'zi — 403 `APPROVAL_SAME_USER`; tur bo'yicha huquq yo'q — 403 `APPROVAL_ROLE_FORBIDDEN`; `pending` emas — 409 `APPROVAL_NOT_PENDING` (`status`); o'sha xodim takror bossa — 200 `idempotent: true`. Tasdiq bilan bir tranzaksiyada tur bajaruvchisi ishga tushadi (`settings_change` — yangi sozlama versiyasi, bir necha soniyada).",
  })
  @ApiParam({ name: 'id', description: "Tasdiq so'rovi id" })
  @ApiOkResponse({ type: TezkorApprovalResponseDto })
  async approve(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
  ) {
    return this.withRowNames(
      await this.finance(TEZKOR_APPROVAL_CMD.approve, {
        id,
        requester: this.requester(req),
      }),
    );
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({
    summary: "So'rovni rad etish (sabab majburiy)",
    description:
      'Qoidalar tasdiq bilan bir xil (`APPROVAL_SAME_USER`, `APPROVAL_ROLE_FORBIDDEN`, `APPROVAL_NOT_PENDING`). Hech narsa o‘zgarmaydi.',
  })
  @ApiParam({ name: 'id', description: "Tasdiq so'rovi id" })
  @ApiBody({ type: TezkorApprovalRejectRequestDto })
  @ApiOkResponse({ type: TezkorApprovalResponseDto })
  async reject(
    @Param('id', ParseBigintIdPipe) id: string,
    @Body() dto: TezkorApprovalRejectRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.withRowNames(
      await this.finance(TEZKOR_APPROVAL_CMD.reject, {
        id,
        reason: dto.reason,
        requester: this.requester(req),
      }),
    );
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary: "O'z so'rovini bekor qilish",
    description:
      "Faqat so'rovchi (403 `APPROVAL_NOT_REQUESTER`) va faqat `pending` (409 `APPROVAL_NOT_PENDING`).",
  })
  @ApiParam({ name: 'id', description: "Tasdiq so'rovi id" })
  @ApiOkResponse({ type: TezkorApprovalResponseDto })
  async cancel(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
  ) {
    return this.withRowNames(
      await this.finance(TEZKOR_APPROVAL_CMD.cancel, {
        id,
        requester: this.requester(req),
      }),
    );
  }

  // ─── Yordamchilar ───

  private requester(req: { user: JwtUser }) {
    return { id: String(req.user.sub), roles: req.user.roles ?? [] };
  }

  private async finance(cmd: string, payload: object): Promise<unknown> {
    try {
      return await firstValueFrom(
        this.financeClient
          .send({ cmd }, payload)
          .pipe(timeout(RMQ_GATEWAY_TIMEOUT)),
      );
    } catch (error: unknown) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Moliya xizmati vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    }
  }

  private async withRowNames(res: unknown): Promise<unknown> {
    const row = (res as Envelope)?.data;
    if (row && typeof row === 'object') await this.withNames([row]);
    return res;
  }

  /** `*_by` → `*_by_name` (fail-open: ism olinmasa null, javob baribir qaytadi). */
  private async withNames(rows: unknown[]): Promise<void> {
    const list = rows.filter(
      (row): row is Record<string, unknown> => !!row && typeof row === 'object',
    );
    if (!list.length) return;
    const names = await this.auditEnrichment
      .resolveUserNames(
        list.flatMap((row) => PERSON_FIELDS.map((field) => row[field])),
      )
      .catch(() => new Map<string, string | null>());
    for (const row of list) {
      for (const field of PERSON_FIELDS) {
        const id = row[field];
        row[`${field}_name`] =
          typeof id === 'string' || typeof id === 'number'
            ? (names.get(String(id)) ?? null)
            : null;
      }
    }
  }
}
