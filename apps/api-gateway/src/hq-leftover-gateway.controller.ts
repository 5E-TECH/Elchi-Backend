import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Roles as RoleEnum } from '@app/common';
import { timeout } from 'rxjs';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { SCAN_THROTTLE } from './auth/scan-throttle';

/** O'qish (jamlanma, skan) — oddiy RPC chegarasi. */
const READ_TIMEOUT_MS = 20_000;
/** Qabul: jo'natish + qabul + tarix (bitta buyurtma) — biroz ko'proq. */
const RECEIVE_TIMEOUT_MS = 60_000;

type HqLeftoverRequest = {
  user?: { sub?: string; roles?: string[]; branch_id?: string | null };
};

const requesterOf = (req: HqLeftoverRequest) => ({
  id: String(req?.user?.sub ?? ''),
  roles: req?.user?.roles ?? [],
  branch_id: req?.user?.branch_id ?? null,
});

const tokenOf = (token: string): string => {
  const value = String(token ?? '').trim();
  if (!value || value.length > 256) {
    throw new BadRequestException("QR kod noto'g'ri");
  }
  return value;
};

/**
 * Trello ZQ5cb1KC — Bosh ofisda qoldirilgan (skanerlanmagan) buyurtmalar.
 * TC7: bosh sahifadagi son; TC8: filial skanerida «Bosh ofisda skanerlanmay
 * qolgan» va «Qabul qilish». Mantiq branch-service'da (`branch.hq_leftover.*`).
 */
@ApiTags('Branch')
@ApiBearerAuth()
@Controller('hq-leftovers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class HqLeftoverGatewayController {
  constructor(@Inject('BRANCH') private readonly branchClient: ClientProxy) {}

  @Get('summary')
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.REGISTRATOR)
  @ApiOperation({
    summary: 'Bosh ofisda qolib ketgan buyurtmalar soni (bosh sahifa)',
    description:
      "ZQ5cb1KC TC7: pochta jo'natilganda Bosh ofisda sabab bilan qoldirilgan va hali jo'natilmagan buyurtmalar — `data: { count, posts_count, oldest_left_at }`. " +
      "Superadmin, admin va Bosh ofis registratori; boshqa filial registratori — 403. Ish kuni almashganda xuddi shu son bilan bitta eslatma ketadi (`logistics.hq_leftover_daily`, 0 bo'lsa — yo'q).",
  })
  summary(@Req() req: HqLeftoverRequest) {
    return this.branchClient
      .send(
        { cmd: 'branch.hq_leftover.summary' },
        { requester: requesterOf(req) },
      )
      .pipe(timeout(READ_TIMEOUT_MS));
  }

  @Get('scan/:token')
  @Throttle(SCAN_THROTTLE)
  @Roles(RoleEnum.MANAGER, RoleEnum.REGISTRATOR)
  @ApiOperation({
    summary: 'Filial skaneri: Bosh ofisda skanerlanmay qolgan buyurtma',
    description:
      "ZQ5cb1KC TC8: oddiy skan (`GET /orders/qr-code/:token`) filial xodimiga 403 `order_not_in_your_branch` bergan buyurtma Bosh ofisda QOLDIRILGANLAR orasida bo'lsa — cheklangan javob: " +
      '`data: { order_id, order_number, hq_post_id, left_behind: { reason, reason_label, first_left_at }, region: { id, name }, branch: { id, name }, region_match, can_receive }`. ' +
      "`region_match` — buyurtma pochtasi viloyati shu filial viloyati; `can_receive` — viloyat mos VA so'rovchi filial menejeri. " +
      "Qoldiq bo'lmasa (boshqa filialniki, HQ'da oddiy turgan, o'chirilgan) — 404 `data.reason = hq_leftover_not_found`, ma'lumotsiz. Bosh ofis xodimi — 403.",
  })
  @ApiParam({ name: 'token', description: 'Buyurtma QR tokeni' })
  lookup(@Param('token') token: string, @Req() req: HqLeftoverRequest) {
    return this.branchClient
      .send(
        { cmd: 'branch.hq_leftover.lookup' },
        { token: tokenOf(token), requester: requesterOf(req) },
      )
      .pipe(timeout(READ_TIMEOUT_MS));
  }

  @Post('scan/:token/receive')
  @Throttle(SCAN_THROTTLE)
  @Roles(RoleEnum.MANAGER)
  @ApiOperation({
    summary: 'Filial skaneri: Bosh ofis qoldig\'ini shu filialga qabul qilish',
    description:
      "ZQ5cb1KC TC8 «Qabul qilish»: buyurtma HQ pochtasidan shu filialga jo'natiladi (Bosh ofis jo'natishining barcha tekshiruvlari bilan) va darhol shu filialda qabul qilinadi; tarixga «Bosh ofis skanerlamagan» (`post_hq_unscanned_received`). " +
      "Faqat filial MENEJERI: boshqa rol — 403 `hq_leftover_manager_only`; boshqa viloyat — 409 `hq_leftover_other_region` (`details.region`); qoldiq emas — 404 `hq_leftover_not_found`. " +
      "Javob: lookup maydonlari + `destination_post_id`, `received` (false — jo'natildi, lekin qabul yozilmadi: kiruvchi pochtadan qabul qilinadi) va `receive_error`.",
  })
  @ApiParam({ name: 'token', description: 'Buyurtma QR tokeni' })
  receive(@Param('token') token: string, @Req() req: HqLeftoverRequest) {
    return this.branchClient
      .send(
        { cmd: 'branch.hq_leftover.receive' },
        { token: tokenOf(token), requester: requesterOf(req) },
      )
      .pipe(timeout(RECEIVE_TIMEOUT_MS));
  }
}
