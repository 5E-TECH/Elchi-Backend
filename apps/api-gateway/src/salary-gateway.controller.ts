import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import { Roles as RoleEnum, SALARY_PATTERNS } from '@app/common';
import { BotCashierWhenTelegram } from './auth/bot-cashier.guard';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { BodyStatusCodeInterceptor } from './body-status-code.interceptor';
import {
  AdjustSalaryRequestDto,
  ListSalariesQueryDto,
  PaySalaryRequestDto,
  ReverseSalaryPaymentRequestDto,
} from './dto/finance.swagger.dto';
import { ParseBigintIdPipe } from './pipes/parse-bigint-id.pipe';

interface JwtUser {
  sub: string;
  roles?: string[];
}

const RPC_TIMEOUT_MS = 15000;
const BIGINT_ID_RE = /^[1-9]\d{0,18}$/;

/**
 * Maosh oluvchi rollar — o'z hisobini ko'radi (`/me`, `/:user_id` = o'zi).
 * LOGIST yo'q: ega qarori LG-S1 — logistga moliya yo'llari butunlay yopiq
 * (`rbac-route-map.gShYHHGj.spec.ts`); maoshi bor logistning hisobini
 * superadmin/admin ko'radi va to'laydi.
 */
const SALARIED = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.MANAGER,
  RoleEnum.REGISTRATOR,
  RoleEnum.COURIER,
];

/**
 * (ega 2026-12-07) Maosh to'lash — Bepost oqimi: «Kassadan chiqim → Maosh
 * to'lash» da xodim tanlanadi va summa uning maosh hisobidan ayriladi.
 *
 *  • Ro'yxat: `scope=main` — maoshini HQ to'laydiganlar (superadmin, admin);
 *    `scope=branch` — maoshini filial to'laydigan shu filial xodimlari
 *    (menejer — faqat o'z filiali). Maoshsiz (ulushga ishlaydigan) kuryer
 *    ro'yxatda yo'q.
 *  • To'lash: superadmin/admin — Asosiy kassadan (o'ziga ham), menejer —
 *    o'z filiali kassasidan; `bank` — kassasiz, faqat superadmin. Qoldiqdan
 *    ortig'i — avans (`data.advance: true`).
 *  • Qaytarish va qo'lda tuzatish — faqat superadmin.
 *  • Maosh miqdorini bu yerda o'zgartirib bo'lmaydi (`PATCH /users/:id`,
 *    faqat superadmin; tarix — `GET /finance/salaries/:user_id/changes`).
 *
 * Huquqlar finance-service'da ham tekshiriladi (ikkinchi qavat).
 */
@ApiTags('Finance')
@ApiBearerAuth()
@Controller('finance/salaries')
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(BodyStatusCodeInterceptor)
export class SalaryGatewayController {
  constructor(
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
  ) {}

  private send<T = unknown>(
    client: ClientProxy,
    cmd: string,
    payload: object,
  ): Promise<T> {
    return firstValueFrom(
      client.send<T>({ cmd }, payload).pipe(timeout(RPC_TIMEOUT_MS)),
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new GatewayTimeoutException(
          'Xizmat vaqtida javob bermadi (timeout)',
        );
      }
      throw error;
    });
  }

  private rolesOf(user: JwtUser | undefined): string[] {
    return (user?.roles ?? []).map((role) =>
      String(role ?? '')
        .trim()
        .toLowerCase(),
    );
  }

  private requester(req: { user: JwtUser }) {
    return { id: String(req?.user?.sub ?? ''), roles: this.rolesOf(req?.user) };
  }

  private requireKey(idempotencyKey?: string): string {
    const key = String(idempotencyKey ?? '').trim();
    if (!key || key.length > 200) {
      throw new BadRequestException(
        'Idempotency-Key sarlavhasi majburiy (1-200 belgi)',
      );
    }
    return key;
  }

  @Get()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiOperation({
    summary: "Maosh ro'yxati (qoldiq bilan)",
    description:
      "`scope=main` — maoshini HQ to'laydigan xodimlar (superadmin, admin). `scope=branch` — maoshini filial to'laydigan shu filial xodimlari: menejer — faqat o'z filiali (`branch_id` boshqa — 403), superadmin/admin — `branch_id` majburiy. Qator: `balance` (musbat — xodimga qarz, manfiy — avans), `salary`, `payment_day`, `hired_at`, `payer`, `next_payment_date`, `last_payment`. Ro'yxatdan oldin kuni kelgan oyliklar hisobga qo'shiladi.",
  })
  list(@Req() req: { user: JwtUser }, @Query() query: ListSalariesQueryDto) {
    return this.send(this.financeClient, SALARY_PATTERNS.LIST, {
      scope: query?.scope ?? 'main',
      branch_id: query?.branch_id,
      requester: this.requester(req),
    });
  }

  @Get('me')
  @Roles(...SALARIED)
  @ApiOperation({ summary: 'Mening maosh hisobim (qoldiq va yozuvlar)' })
  mine(@Req() req: { user: JwtUser }) {
    return this.send(this.financeClient, SALARY_PATTERNS.ACCOUNT, {
      user_id: req?.user?.sub,
      requester: this.requester(req),
    });
  }

  @Post('pay')
  // (ega 2026-12-19) Bot kassir ham shu yo'l bilan to'laydi.
  @BotCashierWhenTelegram()
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiOperation({
    summary: "Maosh to'lash",
    description:
      "Summa xodimning maosh hisobidan ayriladi; qoldiqdan ortig'i — avans (`data.advance: true`, ruxsat). `method`: `cash` | `click` (kassadan, ochiq smena kerak; `click` da `card_id` — nomli karta) yoki `bank` (kassasiz, faqat superadmin). Kassa rolga qarab: superadmin/admin — Asosiy kassa (maoshini HQ to'laydigan xodim, o'zi ham), menejer — o'z filiali kassasi (maoshini filial to'laydigan o'z filiali xodimi). O'zimizning filial kassasidan to'langan maosh filialning HQ oldidagi qarzini kamaytiradi. `Idempotency-Key` majburiy: takroriy so'rov — 200 `data.idempotent: true`, pul bir marta.",
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: PaySalaryRequestDto })
  pay(
    @Req() req: { user: JwtUser },
    @Body() dto: PaySalaryRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = this.requireKey(idempotencyKey);
    return this.send(this.financeClient, SALARY_PATTERNS.PAY, {
      ...dto,
      idempotency_key: key,
      requester: this.requester(req),
    });
  }

  @Post('adjust')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: 'Maosh hisobini tuzatish (pulsiz, superadmin)',
    description:
      "`amount` + — xodimga qo'shiladi (bonus, hisob xatosi), − — ushlab qolinadi. Kassa va daftarga tegmaydi. Izoh majburiy.",
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: AdjustSalaryRequestDto })
  adjust(
    @Req() req: { user: JwtUser },
    @Body() dto: AdjustSalaryRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = this.requireKey(idempotencyKey);
    return this.send(this.financeClient, SALARY_PATTERNS.ADJUST, {
      ...dto,
      idempotency_key: key,
      requester: this.requester(req),
    });
  }

  @Post('accrue')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: 'Oylik hisoblashni hozir yurgizish (superadmin)',
    description:
      "Odatda har kuni 00:05 da o'zi yuradi. Takror yurish xavfsiz — bir davr bir marta.",
  })
  accrue(@Req() req: { user: JwtUser }) {
    return this.send(this.financeClient, SALARY_PATTERNS.ACCRUE_NOW, {
      requester: this.requester(req),
    });
  }

  @Post('entries/:id/reverse')
  @Roles(RoleEnum.SUPERADMIN)
  @ApiOperation({
    summary: "Maosh to'lovini qaytarish (superadmin)",
    description:
      "Asosiy kassa — pul kassaga kirim bo'lib qaytadi (ochiq smena kerak), bank — daftarga; hamkor filial — filial kassasiga. O'zimizning filial kassasidan to'langan maosh qaytarilmaydi (400) — tuzatish bilan. Bir to'lov bir marta qaytariladi.",
  })
  @ApiParam({ name: 'id', description: "Maosh to'lovi yozuvi id'si" })
  @ApiBody({ type: ReverseSalaryPaymentRequestDto })
  reverse(
    @Req() req: { user: JwtUser },
    @Param('id', ParseBigintIdPipe) id: string,
    @Body() dto: ReverseSalaryPaymentRequestDto,
  ) {
    return this.send(this.financeClient, SALARY_PATTERNS.REVERSE, {
      entry_id: id,
      comment: dto.comment,
      requester: this.requester(req),
    });
  }

  @Get(':user_id')
  @Roles(...SALARIED)
  @ApiOperation({
    summary: 'Xodim maosh hisobi (qoldiq, oylik va to`lovlar tarixi)',
    description:
      "Superadmin, admin — istalgan xodim; menejer — o'z filiali xodimi; boshqalar — faqat o'zi (aks holda 403).",
  })
  @ApiParam({ name: 'user_id' })
  account(
    @Req() req: { user: JwtUser },
    @Param('user_id', ParseBigintIdPipe) userId: string,
  ) {
    return this.send(this.financeClient, SALARY_PATTERNS.ACCOUNT, {
      user_id: userId,
      requester: this.requester(req),
    });
  }

  @Get(':user_id/changes')
  @Roles(...SALARIED)
  @ApiOperation({
    summary: "Maosh shartlari o'zgarishi tarixi",
    description:
      "Maosh, to'lov kuni, to'lovchi, ishga kirgan sana: kim, qachon, eski → yangi, qaysi kundan. Ko'rish huquqi — maosh hisobi bilan bir xil.",
  })
  @ApiParam({ name: 'user_id' })
  async changes(
    @Req() req: { user: JwtUser },
    @Param('user_id', ParseBigintIdPipe) userId: string,
  ) {
    await this.assertCanView(req.user, userId);
    return this.send(this.identityClient, SALARY_PATTERNS.CHANGES, {
      user_id: userId,
    });
  }

  /** Superadmin, admin — hammasi; o'zi; menejer — o'z filiali xodimi. */
  private async assertCanView(user: JwtUser, userId: string): Promise<void> {
    const roles = this.rolesOf(user);
    if (roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN)) {
      return;
    }
    const self = String(user?.sub ?? '');
    if (self === userId) return;
    if (roles.includes(RoleEnum.MANAGER) && BIGINT_ID_RE.test(self)) {
      const response = await this.send<{
        data?: Array<{ user_id?: unknown; branch?: { id?: unknown } | null }>;
      }>(this.branchClient, 'branch.user.find_by_user_ids', {
        user_ids: [self, userId],
        requester: { id: self, roles },
      }).catch(() => null);
      const rows = Array.isArray(response?.data) ? response.data : [];
      const branchOf = (id: string) =>
        rows.find((row) => String(row?.user_id) === id)?.branch?.id;
      const own = branchOf(self);
      if (own != null && String(own) === String(branchOf(userId) ?? '')) {
        return;
      }
    }
    throw new ForbiddenException("Bu xodim maoshini ko'rishga ruxsat yo'q");
  }
}
