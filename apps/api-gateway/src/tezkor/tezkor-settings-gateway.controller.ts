import {
  BadRequestException,
  Body,
  Controller,
  GatewayTimeoutException,
  Get,
  Inject,
  Logger,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  RMQ_GATEWAY_TIMEOUT,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_SETTINGS_CMD,
  TEZKOR_SETTINGS_ENTITY_TYPE,
  TEZKOR_SETTINGS_ERROR_CODES,
  TEZKOR_SETTINGS_GROUPS,
  TEZKOR_SETTINGS_READ_ROLES,
  TEZKOR_SETTINGS_WRITE_ROLES,
  isTezkorSettingsGroup,
  type TezkorSettingsGroup,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { TezkorEnabledGuard } from './tezkor-enabled.guard';
import {
  TezkorApprovalResponseDto,
  TezkorSettingsGroupResponseDto,
  TezkorSettingsListResponseDto,
  TezkorSettingsProposeRequestDto,
} from './tezkor.dto';

interface JwtUser {
  sub: string;
  roles?: string[];
}

type Envelope = { data?: unknown } | null | undefined;

/** Ochiq so'rovni olish — ixtiyoriy, qisqa (sahifa baribir qaytadi). */
const PENDING_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * Elchi Tezkor (BE-01) — deploy'siz sozlamalar (TZ AD-02…AD-05) →
 * order-service `order.tezkor.settings.*`.
 *
 * O'qish: superadmin, admin, moliya. O'zgarish — faqat TAKLIF
 * (superadmin, admin): `approval_request(settings_change)` yaratiladi va
 * sozlama BOSHQA admin `POST /tezkor/approvals/:id/approve` qilgandan keyin
 * yangi versiya sifatida kuchga kiradi. `TEZKOR_ENABLED=false` — 404.
 */
@ApiTags('Tezkor')
@ApiBearerAuth()
@Controller('tezkor/admin/settings')
@UseGuards(TezkorEnabledGuard, JwtAuthGuard, RolesGuard)
export class TezkorSettingsGatewayController {
  private readonly logger = new Logger(TezkorSettingsGatewayController.name);

  constructor(
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
  ) {}

  @Get()
  @Roles(...TEZKOR_SETTINGS_READ_ROLES)
  @ApiOperation({
    summary: 'Tezkor sozlamalari: har guruhning faol qiymati',
    description: `Guruhlar: ${TEZKOR_SETTINGS_GROUPS.join(', ')}. Bazada qator bo'lmasa — kod sukuti (\`is_default: true\`, \`version: 0\`).`,
  })
  @ApiOkResponse({ type: TezkorSettingsListResponseDto })
  list() {
    return this.send(
      this.orderClient,
      TEZKOR_SETTINGS_CMD.list,
      {},
      'Buyurtma',
    );
  }

  @Get(':group')
  @Roles(...TEZKOR_SETTINGS_READ_ROLES)
  @ApiOperation({
    summary:
      "Bitta guruh: faol qiymat, versiyalar tarixi va tasdiq kutayotgan o'zgarish",
  })
  @ApiParam({ name: 'group', enum: TEZKOR_SETTINGS_GROUPS })
  @ApiOkResponse({ type: TezkorSettingsGroupResponseDto })
  async getOne(@Param('group') groupParam: string) {
    const group = this.group(groupParam);
    const [res, pending] = await Promise.all([
      this.send(
        this.orderClient,
        TEZKOR_SETTINGS_CMD.get,
        { group },
        'Buyurtma',
      ),
      this.pendingFor(group),
    ]);
    const data = (res as Envelope)?.data;
    if (data && typeof data === 'object') {
      (data as Record<string, unknown>).pending = pending;
    }
    return res;
  }

  @Post(':group')
  @Roles(...TEZKOR_SETTINGS_WRITE_ROLES)
  @ApiOperation({
    summary: "Sozlama o'zgarishini taklif qilish (2 bosqichli tasdiqqa)",
    description:
      "Sozlama DARHOL o'zgarmaydi: `approval_request(kind = settings_change)` yaratiladi va qaytadi (201). Boshqa admin `POST /tezkor/approvals/:id/approve` qilgach yangi versiya faol bo'ladi. Xatolar: 400 `TEZKOR_SETTINGS_GROUP_INVALID`, 400 `TEZKOR_SETTINGS_PAYLOAD_INVALID` (`field`), 409 `APPROVAL_PENDING_EXISTS` (`approval_id` — shu guruhga ochiq so'rov bor).",
  })
  @ApiParam({ name: 'group', enum: TEZKOR_SETTINGS_GROUPS })
  @ApiBody({ type: TezkorSettingsProposeRequestDto })
  @ApiCreatedResponse({ type: TezkorApprovalResponseDto })
  propose(
    @Param('group') groupParam: string,
    @Body() dto: TezkorSettingsProposeRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const group = this.group(groupParam);
    return this.send(
      this.orderClient,
      TEZKOR_SETTINGS_CMD.propose,
      {
        group,
        payload: dto.payload,
        reason: dto.reason,
        requester: { id: String(req.user.sub), roles: req.user.roles ?? [] },
      },
      'Buyurtma',
    );
  }

  // ─── Yordamchilar ───

  private group(raw: string): TezkorSettingsGroup {
    const group = String(raw ?? '').trim();
    if (!isTezkorSettingsGroup(group)) {
      throw new BadRequestException({
        statusCode: 400,
        message: `Noma'lum sozlama guruhi: ${group || '-'}`,
        code: TEZKOR_SETTINGS_ERROR_CODES.GROUP_INVALID,
      });
    }
    return group;
  }

  /** Guruhga ochiq `settings_change` so'rovi (yo'q / xato — null). */
  private async pendingFor(group: TezkorSettingsGroup): Promise<unknown> {
    try {
      const res = await firstValueFrom(
        this.financeClient
          .send<unknown>(
            { cmd: TEZKOR_APPROVAL_CMD.list },
            {
              status: 'pending',
              kind: 'settings_change',
              entity_type: TEZKOR_SETTINGS_ENTITY_TYPE,
              entity_id: group,
              limit: 1,
            },
          )
          .pipe(timeout(PENDING_LOOKUP_TIMEOUT_MS)),
      );
      const items = ((res as Envelope)?.data as { items?: unknown[] })?.items;
      return Array.isArray(items) && items.length ? items[0] : null;
    } catch (error: unknown) {
      this.logger.warn(
        `tezkor settings ${group}: ochiq so'rov olinmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async send(
    client: ClientProxy,
    cmd: string,
    payload: object,
    serviceLabel: string,
  ): Promise<unknown> {
    try {
      return await firstValueFrom(
        client.send({ cmd }, payload).pipe(timeout(RMQ_GATEWAY_TIMEOUT)),
      );
    } catch (error: unknown) {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          `${serviceLabel} xizmati vaqtida javob bermadi (timeout)`,
        );
      }
      throw error;
    }
  }
}
