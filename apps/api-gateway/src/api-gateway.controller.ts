import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Cashbox_type, Roles as RoleEnum } from '@app/common';
import { clampListLimit } from '@app/common/pagination/list-limit';
import { firstValueFrom, tap, timeout } from 'rxjs';
import { ProblemContactsService } from './contacts/problem-contacts.service';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { successRes } from '../../../libs/common/helpers/response';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Public } from './auth/public.decorator';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import {
  SessionRevocationService,
  applyRevokedSessionIds,
} from './auth/session-revocation.service';
import {
  ChangeUserRoleRequestDto,
  CreateAdminRequestDto,
  CreateCourierRequestDto,
  CreateLogistRequestDto,
  CreateManagerRequestDto,
  CreateMarketRequestDto,
  CreateRegistratorRequestDto,
  MarketTgTokenResponseDto,
  RotateAllMarketTgTokensRequestDto,
  RotateAllMarketTgTokensResponseDto,
  UpdateAdminRequestDto,
  UpdateMarketAddOrderRequestDto,
  UpdateMarketCancelledHandoverQrRequestDto,
  UpdateMarketExpenseProofRequestDto,
  UpdateMarketTelegramGroupPiiRequestDto,
  UpdateMarketExtraCostRequestDto,
  UpdateMarketOperatorPhoneRequestDto,
  UpdateUserStatusRequestDto,
} from './dto/identity.swagger.dto';
import { SetCourierRegionsRequestDto } from './dto/courier-regions.swagger.dto';
import { CreateInvestorUserRequestDto } from './dto/investor.swagger.dto';
import { isRpcNotFoundError } from './order-qr-light-view';
import {
  projectMarketRowContactsForRoles,
  projectUserRowContactsForRoles,
} from './auth/order-contact-projection';
import { ParseBigintIdPipe } from './pipes/parse-bigint-id.pipe';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { attachUserActivity } from './user-activity-view';
import {
  LOGIST_REGIONS_UNAVAILABLE_MESSAGE,
  LogistRegionScopeService,
  isLogistRequester,
  isRowInLogistRegions,
  projectLogistPayload,
  resolveLogistRegionFilter,
} from './auth/logist-scope';

interface JwtUser {
  sub: string;
  username: string;
  roles?: string[];
  branch_id?: string | null;
  /** (Elchi Pochta #3) Sessiya id si — login/refresh tokenlarida. */
  sid?: string | null;
}

/**
 * YEThmZBn — GET /users «Filial» ustuni so'raladigan rollar (identity
 * `shouldAttachBranchRelation` bilan bir xil to'plam).
 */
const USER_BRANCH_ROLES = new Set([
  'courier',
  'manager',
  'registrator',
  'branch',
  'branch_admin',
]);
/** YEThmZBn — filial xizmati sekin bo'lsa ro'yxat shu muddatdan ortiq kutmaydi. */
const USER_BRANCH_LOOKUP_TIMEOUT_MS = 3000;
/**
 * 2026-11-12 (Dilshod: «Qabul va aralash managerlar market yarata olsin»):
 * market yarata oladigan menejer filial turlari — PICKUP («Qabul punkti») va
 * HYBRID («Aralash»).
 */
const UserGatewayMarketCreatorBranchTypes = new Set(['PICKUP', 'HYBRID']);

/** string / number qiymat matni (trim); boshqasi (obyekt, null) — ''. */
function scalarText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
}

interface BranchAssignment {
  branch_id?: string | null;
  role?: string | null;
  branch?: {
    id?: string | null;
    type?: string | null;
  } | null;
}

@ApiTags('Identity')
@Controller()
export class ApiGatewayController {
  private readonly logger = new Logger(ApiGatewayController.name);

  constructor(
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    /**
     * (Elchi Pochta #3) Parol tiklanganda yopilgan sessiyalarni shu gateway
     * keshida darhol belgilash va socketlarini uzish (`kickSessions`).
     * Ixtiyoriy — spec'lar controller'ni usiz quradi.
     */
    @Optional() private readonly revocation?: SessionRevocationService,
    // Z3pUOxou — logist viloyatlari (GET /couriers). Yo'q bo'lsa logist
    // so'rovi 503 (fail-closed); boshqa rollar unga bog'liq emas.
    @Optional() private readonly logistScope?: LogistRegionScopeService,
    // POST /investor-users — login ↔ investor yozuvi. Yo'q bo'lsa 503
    // (fail-closed); boshqa marshrutlar unga bog'liq emas.
    @Optional()
    @Inject('INVESTOR')
    private readonly investorClient?: ClientProxy,
    // (2026-11-12) Market «Qo'shimcha raqam» o'zgarsa — chek keshi tozalanadi.
    @Optional() private readonly problemContacts?: ProblemContactsService,
    // (pe71yf8L) market / operator qatorlari — «Online» (socket holati).
    // Yo'q bo'lsa (spec'lar) hamma «Offline».
    @Optional() private readonly realtime?: RealtimeGateway,
  ) {}

  /**
   * (pe71yf8L) `GET /users` / `GET /users/:id`: market va market operatori
   * qatorlariga `is_online`, `last_login_at`, `last_seen_at`. Xato — faqat
   * log (ro'yxat ochilaveradi).
   */
  private attachActivity(rows: readonly unknown[]): Promise<void> {
    return attachUserActivity(rows, {
      identity: this.identityClient,
      isPresent: (userId) => this.realtime?.isPresent(userId) ?? false,
      onError: (error) =>
        this.logger.warn(
          `user activity olinmadi: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
  }

  private toRequester(req: { user: JwtUser }) {
    return {
      id: req.user.sub,
      roles: req.user.roles ?? [],
    };
  }

  private async resolveBranchAssignment(
    reqUser: JwtUser,
  ): Promise<BranchAssignment | null> {
    const response = await firstValueFrom(
      this.branchClient
        .send(
          { cmd: 'branch.user.find_by_user' },
          {
            user_id: reqUser.sub,
            requester: { id: reqUser.sub, roles: reqUser.roles ?? [] },
          },
        )
        .pipe(timeout(8000)),
    );

    return (response?.data ?? null) as BranchAssignment | null;
  }

  /**
   * Filialning faol COURIER qatorlaridagi user_id'lar (branch_users). Rol
   * katta-kichik harfga qaramay solishtiriladi.
   */
  private async findBranchCourierIds(
    branchId: string,
    req: { user: JwtUser },
  ): Promise<string[]> {
    const branchUsersResponse = await firstValueFrom(
      this.branchClient
        .send(
          { cmd: 'branch.user.find_by_branch' },
          {
            branch_id: branchId,
            requester: this.toRequester(req),
          },
        )
        .pipe(timeout(8000)),
    );

    const branchUsers = Array.isArray(branchUsersResponse?.data)
      ? branchUsersResponse.data
      : [];
    return Array.from(
      new Set<string>(
        branchUsers
          .filter(
            (row: any) => String(row?.role ?? '').toUpperCase() === 'COURIER',
          )
          .map((row: any) => String(row?.user_id ?? '').trim())
          .filter(Boolean),
      ),
    );
  }

  /**
   * KQINMdeQ — menejerning HOZIRGI filiali va uning faol a'zolari
   * (`branch_users`: user_id → rol, katta harfda). Har so'rovda bazadan
   * (`branch.user.find_by_user` + `branch.user.find_by_branch`), JWT'dan
   * emas — boshqa filialga o'tkazilgan xodim (yoki menejerning o'zi) darhol
   * hisobga olinadi. Bola filiallar kirmaydi (faqat aynan o'z filiali).
   * Filialga biriktirilmagan menejer — `branchId: ''`, a'zolar bo'sh.
   * Branch-service xatosi / kutilmagan javob — ForbiddenException
   * (fail-closed: 403, 500 emas).
   */
  private async resolveManagerBranchMembers(user: JwtUser): Promise<{
    branchId: string;
    members: Map<string, string>;
  }> {
    try {
      const assignment = await this.resolveBranchAssignment(user);
      const branchId = String(assignment?.branch_id ?? '').trim();
      const members = new Map<string, string>();
      if (!branchId) {
        return { branchId, members };
      }
      const branchUsersResponse = await firstValueFrom(
        this.branchClient
          .send(
            { cmd: 'branch.user.find_by_branch' },
            { branch_id: branchId, requester: this.toRequester({ user }) },
          )
          .pipe(timeout(8000)),
      );
      const rows: unknown = branchUsersResponse?.data;
      if (!Array.isArray(rows)) {
        throw new Error('branch.user.find_by_branch: data massiv emas');
      }
      for (const row of rows as Array<Record<string, unknown>>) {
        const userId = scalarText(row?.user_id);
        if (userId) {
          members.set(userId, scalarText(row?.role).toUpperCase());
        }
      }
      return { branchId, members };
    } catch (error) {
      this.logger.warn(
        `manager branch scope: branch-service failed (${
          error instanceof Error ? error.message : 'unknown error'
        }) — denied`,
      );
      throw new ForbiddenException(
        "Filialni aniqlab bo'lmadi — amal rad etildi",
      );
    }
  }

  /**
   * KQINMdeQ (ega, 2026-11-17): menejer boshqa foydalanuvchini — PATCH
   * /users/:id, parol SMS'ini qayta yuborish va SMS holati — FAQAT u HOZIR
   * menejerning o'z filialining faol a'zosi (`branch_users`) bo'lsa va
   * menejer bo'lmasa boshqaradi (amalda kuryer va ro'yxatchi; shu filialdagi
   * boshqa menejer — 403, identity'ga so'rov ketmaydi). `created_by` (kim
   * yaratgan) ruxsat ham bermaydi, cheklamaydi ham («fix #3» va 2026-11-04
   * dagi «qo'shimcha shart» bekor). Boshqa filialga o'tkazilgan xodim —
   * darhol 403. identity `assertManagerCanManageTarget` xuddi shu qoidani
   * yana tekshiradi (ikki qavat) va nishon rolini (admin, market …) ham.
   * SUPERADMIN/ADMIN va boshqa rollar — tekshiruvsiz (ularning qoidasi
   * identity'da). O'zini (`:id` = o'zi) — tekshiruvsiz (identity allowSelf).
   * Filialga biriktirilmagan menejer yoki branch-service xatosi — 403.
   */
  private async assertManagerTargetInOwnBranch(
    req: { user?: JwtUser } | undefined,
    targetId: string,
  ): Promise<void> {
    const user = req?.user;
    const roles = (user?.roles ?? []).map((r) => String(r).toLowerCase());
    if (roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN)) {
      return;
    }
    if (!roles.includes(RoleEnum.MANAGER)) {
      return;
    }
    const requesterId = String(user?.sub ?? '').trim();
    const target = String(targetId ?? '').trim();
    if (!user || !requesterId) {
      throw new ForbiddenException('Siz bu foydalanuvchini boshqara olmaysiz');
    }
    if (requesterId === target) {
      return;
    }

    const { branchId, members } = await this.resolveManagerBranchMembers(user);
    if (!branchId) {
      throw new ForbiddenException(
        'Manager hech qaysi branchga biriktirilmagan',
      );
    }
    const memberRole = members.get(target);
    if (memberRole === undefined) {
      throw new ForbiddenException('Siz bu foydalanuvchini boshqara olmaysiz');
    }
    if (memberRole === 'MANAGER') {
      throw new ForbiddenException('Manager boshqa managerni boshqara olmaydi');
    }
  }

  /**
   * KQINMdeQ — `can_manage`: so'rovchi shu foydalanuvchini PATCH
   * /users/:id (tahrir oynasi) orqali boshqara oladimi — backend qoidasi
   * bilan bir xil (identity `assertRequesterCanMutateUser` +
   * `assertManagerCanManageTarget`, gateway `assertManagerTargetInOwnBranch`):
   *  - superadmin — har kim;
   *  - admin — o'zi va admin/superadmin bo'lmagan har kim;
   *  - menejer — o'zi; boshqasi faqat kuryer yoki ro'yxatchi bo'lsa VA HOZIR
   *    menejer filialining faol a'zosi bo'lsa (`members`, branch_users roli
   *    MANAGER emas). O'zi yaratgan market — false (faqat ko'rish).
   * Faqat ko'rsatish uchun: haqiqiy ruxsat har so'rovda qayta tekshiriladi.
   */
  private computeCanManage(
    reqUser: JwtUser | undefined,
    row: Record<string, unknown>,
    managerMembers?: Map<string, string>,
  ): boolean {
    const roles = (reqUser?.roles ?? []).map((r) => String(r).toLowerCase());
    const requesterId = String(reqUser?.sub ?? '').trim();
    const targetId = scalarText(row?.id);
    const targetRole = scalarText(row?.role).toLowerCase();
    if (!targetId) return false;
    if (roles.includes(RoleEnum.SUPERADMIN)) return true;
    const isSelf = Boolean(requesterId) && requesterId === targetId;
    if (roles.includes(RoleEnum.ADMIN)) {
      return (
        isSelf ||
        (targetRole !== RoleEnum.SUPERADMIN && targetRole !== RoleEnum.ADMIN)
      );
    }
    if (!roles.includes(RoleEnum.MANAGER)) return false;
    if (isSelf) return true;
    if (
      targetRole !== RoleEnum.COURIER &&
      targetRole !== RoleEnum.REGISTRATOR
    ) {
      return false;
    }
    const memberRole = managerMembers?.get(targetId);
    return memberRole !== undefined && memberRole !== 'MANAGER';
  }

  /**
   * Ro'yxat qatorlarining kassalari bitta so'rovda (`finance.cashbox.find_by_users`): id → kassa (yo'q — `null`).
   * Tanlash ro'yxatlari endi 100 dan ortiq (`LOOKUP_LIST_MAX_LIMIT`), har qatorga alohida RPC (N+1) og'ir bo'lardi.
   * Batch javobi noto'g'ri yoki xato bo'lsa — eski yo'l: har qator uchun `findUserCashbox` (xatoda `null`).
   */
  private async findUserCashboxes(
    userIds: string[],
    cashboxType: Cashbox_type,
  ): Promise<Map<string, unknown>> {
    const ids = [
      ...new Set(userIds.map((id) => String(id ?? '').trim())),
    ].filter(Boolean);
    const result = new Map<string, unknown>();
    if (!ids.length) return result;
    try {
      const response = await firstValueFrom(
        this.financeClient
          .send(
            { cmd: 'finance.cashbox.find_by_users' },
            { user_ids: ids, cashbox_type: cashboxType },
          )
          .pipe(timeout(8000)),
      );
      const rows = response?.data?.items;
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const owner = String(row?.user_id ?? '').trim();
          if (owner && row?.cashbox_type === cashboxType) {
            result.set(owner, row);
          }
        }
        for (const id of ids) {
          if (!result.has(id)) result.set(id, null);
        }
        return result;
      }
    } catch {
      // eski yo'lga tushamiz
    }
    const single = await Promise.all(
      ids.map((id) => this.findUserCashbox(id, cashboxType)),
    );
    ids.forEach((id, index) => result.set(id, single[index] ?? null));
    return result;
  }

  private async findUserCashbox(userId: string, cashboxType: Cashbox_type) {
    try {
      const response = await firstValueFrom(
        this.financeClient
          .send(
            { cmd: 'finance.cashbox.find_by_user' },
            { user_id: String(userId), cashbox_type: cashboxType },
          )
          .pipe(timeout(8000)),
      );

      if (Array.isArray(response?.data)) {
        return (
          response.data.find(
            (cashbox: any) => cashbox?.cashbox_type === cashboxType,
          ) ?? null
        );
      }

      return response?.data ?? null;
    } catch {
      return null;
    }
  }

  @Public()
  @Get()
  @ApiOperation({ summary: 'Gateway health check via identity service' })
  getHello() {
    return this.identityClient
      .send({ cmd: 'identity.health' }, {})
      .pipe(timeout(8000));
  }

  @Post('admins')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create admin' })
  @ApiBody({ type: CreateAdminRequestDto })
  @ApiCreatedResponse({ description: 'Admin created' })
  @ApiConflictResponse({ description: 'Conflict' })
  createAdmin(
    @Body() dto: CreateAdminRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.create' },
        { dto, requester: this.toRequester(req) },
      )
      .pipe(timeout(8000));
  }

  @Post('registrators')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create registrator' })
  @ApiBody({ type: CreateRegistratorRequestDto })
  @ApiCreatedResponse({ description: 'Registrator created' })
  @ApiConflictResponse({ description: 'Conflict' })
  async createRegistrator(
    @Body() dto: CreateRegistratorRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const requesterRoles = (req?.user?.roles ?? []).map((role) =>
      String(role ?? '')
        .trim()
        .toLowerCase(),
    );
    const isManager = requesterRoles.includes(RoleEnum.MANAGER);

    // Manager'lar uchun branch_id'ni JWT yoki BranchUser orqali to'g'rilash;
    // boshqalar uchun body'dan keladi. HYBRID branch tekshiruvi ham shu yerda.
    // (Bu hozircha gateway'da qoladi — kelajakda branch-service'ga ko'chiriladi.)
    let resolvedBranchId = String(dto?.branch_id ?? '').trim();
    if (isManager) {
      const assignment = await this.resolveBranchAssignment(req.user);
      const branchId = String(assignment?.branch_id ?? '').trim();
      const branchType = String(assignment?.branch?.type ?? '')
        .trim()
        .toUpperCase();

      if (!branchId) {
        throw new ForbiddenException(
          'Manager hech qaysi branchga biriktirilmagan',
        );
      }
      if (branchType !== 'HYBRID') {
        throw new ForbiddenException(
          "Faqat HYBRID branch manager'i registrator yarata oladi",
        );
      }
      resolvedBranchId = branchId;
    }

    if (!resolvedBranchId) {
      throw new BadRequestException('branch_id majburiy');
    }

    // identity-service o'zi user.save + branch.user.assign saga'sini bajaradi
    // va fail bo'lsa user'ni o'chiradi. Gateway endi faqat transit qiladi.
    return firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.registrator.create' },
          {
            dto: { ...dto, branch_id: resolvedBranchId },
            requester: this.toRequester(req),
          },
        )
        .pipe(timeout(8000)),
    );
  }

  @Get('registrators')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List registrators with filtering and pagination' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiOkResponse({ description: 'Registrator list' })
  getRegistrators(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.find_all' },
        {
          query: {
            role: RoleEnum.REGISTRATOR,
            search,
            status,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
          },
        },
      )
      .pipe(timeout(8000));
  }

  @Get('admins')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List admins with filtering and pagination' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiOkResponse({ description: 'Admin list' })
  getAdmins(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.find_all' },
        {
          query: {
            role: RoleEnum.ADMIN,
            search,
            status,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
          },
        },
      )
      .pipe(timeout(8000));
  }

  // (dzyVftBx) Logist — viloyatlar ustidan nazorat qiluvchi xodim. Yaratish
  // admin naqshida (identity.logist.create); o'chirish umumiy
  // DELETE /users/:id orqali (identity uning viloyatlarini bo'shatadi).
  @Post('logists')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create logist' })
  @ApiBody({ type: CreateLogistRequestDto })
  @ApiCreatedResponse({ description: 'Logist created' })
  @ApiConflictResponse({ description: 'Conflict' })
  createLogist(
    @Body() dto: CreateLogistRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.logist.create' },
        { dto, requester: this.toRequester(req) },
      )
      .pipe(timeout(8000));
  }

  @Get('logists')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List logists with filtering and pagination' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiOkResponse({ description: 'Logist list' })
  getLogists(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.find_all' },
        {
          query: {
            role: RoleEnum.LOGIST,
            search,
            status,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
          },
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * vpKijXce — investor LOGINI (identity, rol = investor). BeePost
   * `POST /users/investor` naqshi: faqat kirish uchun (ism, telefon, parol),
   * maosh/filial/kassa yo'q. O'chirish — umumiy `DELETE /users/:id`.
   *
   * «Foydalanuvchi qo'shish» → Investor: login yaratilgach shu telefondagi
   * investor yozuvi loginga bog'lanadi (yo'q bo'lsa — yaratiladi), javob
   * `data.investor` da. Shunda investor «Investorlar» ro'yxatida chiqadi va
   * `/investors/me` ishlaydi — alohida `PATCH /investors/:id {user_id}` shart
   * emas. Tartib:
   *  1) oldindan tekshiruv (`dry_run`): telefon boshqa loginga bog'langan
   *     investorda bo'lsa — 409, login YARATILMAYDI (SMS ham ketmaydi);
   *  2) login (`generate_sms` da identity SMS yuboradi);
   *  3) bog'lash; xato bo'lsa login o'chiriladi — loginsiz investor ham,
   *     investorsiz login ham qolmaydi.
   */
  @Post('investor-users')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create investor login (role = investor)' })
  @ApiBody({ type: CreateInvestorUserRequestDto })
  @ApiCreatedResponse({
    description: 'Investor login created; `data.investor` — linked record',
  })
  @ApiConflictResponse({ description: 'Phone number already exists' })
  async createInvestorUser(
    @Body() dto: CreateInvestorUserRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const investorClient = this.investorClient;
    if (!investorClient) {
      throw new ServiceUnavailableException('Investor xizmati ulanmagan');
    }
    const requester = this.toRequester(req);
    const attach = (payload: Record<string, unknown>) =>
      firstValueFrom(
        investorClient
          .send({ cmd: 'investor.login.attach' }, { dto: payload, requester })
          .pipe(timeout(8000)),
      );

    // «Ulush (%)», foyda asosi va investorlik sanasi — investor yozuviga;
    // identity (login) ularni bilmaydi.
    const {
      share_percent: sharePercent,
      profit_basis: profitBasis,
      monthly_amount: monthlyAmount,
      monthly_percent: monthlyPercent,
      share_started_at: shareStartedAt,
      share_ends_at: shareEndsAt,
      ...loginDto
    } = dto;
    const shareFields = {
      share_percent: sharePercent,
      profit_basis: profitBasis,
      monthly_amount: monthlyAmount,
      monthly_percent: monthlyPercent,
      share_started_at: shareStartedAt,
      share_ends_at: shareEndsAt,
    };
    await attach({
      phone_number: dto.phone_number,
      ...shareFields,
      dry_run: true,
    });

    const created = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.investor_user.create' },
          { dto: loginDto, requester },
        )
        .pipe(timeout(8000)),
    );
    const user = (created as { data?: Record<string, unknown> } | null)?.data;
    const rawUserId = user?.id;
    const userId =
      typeof rawUserId === 'string' || typeof rawUserId === 'number'
        ? String(rawUserId)
        : '';
    if (!userId) {
      throw new ServiceUnavailableException(
        'Investor logini yaratildi, lekin javobda id yo‘q',
      );
    }

    try {
      const linked = await attach({
        user_id: userId,
        name: user?.name,
        phone_number: user?.phone_number,
        ...shareFields,
      });
      return {
        ...(created as Record<string, unknown>),
        data: {
          ...user,
          investor: (linked as { data?: unknown } | null)?.data ?? null,
        },
      };
    } catch (error) {
      await firstValueFrom(
        this.identityClient
          .send({ cmd: 'identity.user.delete' }, { id: userId, requester })
          .pipe(timeout(8000)),
      ).catch((deleteError: unknown) => {
        this.logger.error(
          `Investor logini ${userId} investor yozuviga bog'lanmadi va o'chirilmadi: ${
            (deleteError as Error)?.message ?? String(deleteError)
          }`,
        );
      });
      throw error;
    }
  }

  @Get('investor-users')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List investor logins (investorga bog‘lash uchun tanlov)',
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiOkResponse({ description: 'Investor login list' })
  getInvestorUsers(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.find_all' },
        {
          query: {
            role: RoleEnum.INVESTOR,
            search,
            status,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
          },
        },
      )
      .pipe(timeout(8000));
  }

  @Post('couriers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.MANAGER, RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create courier',
    description:
      "Menejer — faqat o'z filialida (`branch_id` yuborilmaydi yoki o'z filiali; boshqasi — 400). " +
      'perqZ3oM (ega qarori): superadmin/admin `branch_id` bilan istalgan FAOL HQ / REGIONAL / HYBRID filialda yaratadi ' +
      "(viloyat filialdan olinadi); `branch_id` yuborilmasa — HQ (avvalgidek). Noma'lum, nofaol, PICKUP yoki " +
      "viloyatsiz (HQ bo'lmagan) filial — 400, kuryer yaratilmaydi. Kuryer o'sha filialga biriktiriladi (branch_users) — " +
      'pul zanjiri menejer yaratgan kuryer bilan bir xil (kuryer → filial → HQ).',
  })
  @ApiBody({ type: CreateCourierRequestDto })
  @ApiCreatedResponse({ description: 'Courier created' })
  @ApiConflictResponse({ description: 'Conflict' })
  async createCourier(
    @Body() dto: CreateCourierRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const requesterRoles = (req?.user?.roles ?? []).map((role) =>
      String(role ?? '')
        .trim()
        .toLowerCase(),
    );
    const isSystemPrivileged =
      requesterRoles.includes(RoleEnum.SUPERADMIN) ||
      requesterRoles.includes(RoleEnum.ADMIN);
    const requestedBranchId = String(dto.branch_id ?? '').trim();

    // Branch selection: SUPERADMIN/ADMIN — tanlangan filial (perqZ3oM) yoki
    // sukut HQ; menejer — o'z BranchUser assignment'idan. region_id ham
    // branch'dan keladi. (Hozircha gateway'da — kelajakda branch-service'ga
    // ko'chiriladi.)
    let branchId = '';
    if (isSystemPrivileged && requestedBranchId) {
      // perqZ3oM (ega qarori): SA/admin HQ bo'lmagan filialga ham kuryer
      // yaratadi. Faqat raqamli id ('+1', ' 1 ', '0x1' — Postgres bigint'ga
      // jimgina aylantiradi); kanonik ko'rinish ('01' ≡ '1').
      if (!/^\d{1,19}$/.test(requestedBranchId)) {
        throw new BadRequestException("branch_id noto'g'ri");
      }
      branchId = BigInt(requestedBranchId).toString();
    } else if (isSystemPrivileged) {
      const hqBranch = await firstValueFrom(
        this.branchClient
          .send({ cmd: 'branch.find_hq' }, {})
          .pipe(timeout(8000)),
      );
      branchId = String(hqBranch?.data?.id ?? '').trim();
      if (!branchId) {
        throw new BadRequestException('Bosh ofis topilmadi');
      }
    } else {
      const assignment = await this.resolveBranchAssignment(req.user);
      branchId = String(assignment?.branch_id ?? '').trim();
      if (!branchId) {
        throw new ForbiddenException(
          'Foydalanuvchi hech qaysi branchga biriktirilmagan',
        );
      }
    }

    /**
     * ⚠️ Menejer uchun `branch_id` JIMGINA E'TIBORSIZ QOLDIRILMAYDI (Andijon
     * E2E, wUHQrZko): filial so'rovchidan aniqlanadi (o'z filiali); boshqa
     * filial yuborilsa ochiq 400, mos kelsa (menejer UI'si o'z filialini
     * yuboradi) avvalgidek. SA/admin uchun yuborilgan filial — tanlov
     * (perqZ3oM), quyida tekshiriladi.
     */
    if (
      !isSystemPrivileged &&
      requestedBranchId &&
      requestedBranchId !== branchId
    ) {
      throw new BadRequestException(
        `Kuryer faqat o'z filialingizda yaratiladi — branch_id=${requestedBranchId} qabul qilinmaydi`,
      );
    }

    const branchResponse = await firstValueFrom(
      this.branchClient
        .send(
          { cmd: 'branch.find_by_id' },
          { id: branchId, requester: this.toRequester(req) },
        )
        .pipe(timeout(8000)),
    ).catch((error: unknown) => {
      // perqZ3oM: SA/admin tanlagan filial yo'q (yoki o'chirilgan) — 400.
      if (isSystemPrivileged && isRpcNotFoundError(error)) {
        throw new BadRequestException(
          `Filial topilmadi — branch_id=${branchId}`,
        );
      }
      throw error;
    });
    const branchType = String(branchResponse?.data?.type ?? '')
      .trim()
      .toUpperCase();
    const branchRegionId = String(branchResponse?.data?.region_id ?? '').trim();

    if (isSystemPrivileged) {
      if (!branchResponse?.data) {
        throw new BadRequestException(
          `Filial topilmadi — branch_id=${branchId}`,
        );
      }
      if (!requestedBranchId && branchType !== 'HQ') {
        throw new BadRequestException(
          'Admin/Superadmin uchun sukut — bosh ofis, lekin u bosh ofis turida emas',
        );
      }
      const branchStatus = String(branchResponse.data.status ?? '')
        .trim()
        .toLowerCase();
      if (branchStatus && branchStatus !== 'active') {
        throw new BadRequestException(
          "Filial faol emas — unda kuryer yaratib bo'lmaydi",
        );
      }
      // branch-service `branch.user.assign` qoidasi bilan AYNI (u kuryer
      // yozilganidan KEYIN rad etib, saga kompensatsiyasiga tushardi).
      if (!['HQ', 'REGIONAL', 'HYBRID'].includes(branchType)) {
        throw new BadRequestException(
          'Kuryer faqat bosh ofis, viloyat yoki aralash filialda yaratiladi',
        );
      }
      // HQ bo'lmagan filial kuryeri — viloyati filialdan (menejer yo'li
      // bilan bir xil); viloyatsiz filialda yaratilmaydi.
      if (branchType !== 'HQ' && !branchRegionId) {
        throw new BadRequestException('Filialda region_id topilmadi');
      }
    } else if (!branchRegionId) {
      throw new BadRequestException('Manager branchida region_id topilmadi');
    }

    // identity-service create + branch.user.assign saga'sini o'zi bajaradi.
    // Fail bo'lsa user'ni o'chiradi.
    return firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.courier.create' },
          {
            dto: {
              name: dto.name,
              phone_number: dto.phone_number,
              password: dto.password,
              // (aidsxJ2H) parol rejimi — identity hal qiladi.
              password_mode: dto.password_mode,
              must_change_password: dto.must_change_password,
              salary: dto.salary,
              payment_day: dto.payment_day,
              // (2026-12-07) ishga kirgan sana va maosh to'lovchisi.
              hired_at: dto.hired_at,
              salary_payer: dto.salary_payer,
              tariff_home: dto.tariff_home,
              tariff_center: dto.tariff_center,
              region_id: branchRegionId || undefined,
              // DtKKY0V8 — tuman identity'da tekshiriladi (mavjud + viloyat).
              district_id: dto.district_id ?? undefined,
              branch_id: branchId,
            },
            requester: this.toRequester(req),
          },
        )
        .pipe(timeout(8000)),
    );
  }

  @Post('managers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create manager' })
  @ApiBody({ type: CreateManagerRequestDto })
  @ApiCreatedResponse({ description: 'Manager created' })
  @ApiConflictResponse({ description: 'Conflict' })
  async createManager(
    @Body() dto: CreateManagerRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    // identity-service'ning createManager o'zi user.save + branch.user.assign
    // saga'sini bajaradi (branch_id DTO'da majburiy).
    return firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.manager.create' },
          { dto, requester: this.toRequester(req) },
        )
        .pipe(timeout(8000)),
    );
  }

  @Get('couriers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    // Z3pUOxou (ega LG-S1/LG-S3): logist — o'z viloyatlari kuryerlari, pulsiz.
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List couriers with filtering and pagination',
    description:
      "Z3pUOxou — LOGIST: faqat `region_id` si o'ziga biriktirilgan viloyatlardan biri bo'lgan kuryerlar (`region_id` filtri — faqat o'z viloyati, boshqasi 400; biriktirilmagan — bo'sh). Maosh va moliya maydonlari (salary, payment_day, compensation_mode, commission_*, tariff_*, balanslar) yo'q; `branch_id` filtri logist uchun e'tiborsiz. " +
      "MANAGER / REGISTRATOR / BRANCH: faqat o'z filiali (`branch_users`) kuryerlari, `branch_id` filtri e'tiborsiz; filialga biriktirilmagan — bo'sh sahifa (`items: []`, `total: 0`). `branch_id` filtri faqat SUPERADMIN/ADMIN uchun.",
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({
    name: 'regionId',
    required: false,
    type: String,
    description: 'Alias for region_id',
  })
  @ApiQuery({ name: 'branch_id', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiOkResponse({ description: 'Courier list' })
  async getCouriers(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('region_id') region_id?: string,
    @Query('regionId') regionId?: string,
    @Query('branch_id') branch_id?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
  ) {
    const resolvedRegionId = region_id ?? regionId;
    const roles = (req?.user?.roles ?? []).map((role) =>
      String(role).toLowerCase(),
    );
    if (isLogistRequester(roles) && req?.user) {
      return this.getCouriersForLogist(
        { search, status, region_id: resolvedRegionId, page, limit },
        req,
      );
    }
    const isSystemPrivileged =
      roles.includes(RoleEnum.SUPERADMIN) || roles.includes(RoleEnum.ADMIN);

    const emptyCourierPage = () =>
      successRes({
        items: [],
        meta: {
          page: Number(page) > 0 ? Number(page) : 1,
          limit: clampListLimit(limit, 10),
          total: 0,
          totalPages: 1,
        },
      });

    // SA/ADMIN — `branch_id` filtri ixtiyoriy (berilmasa — barcha kuryerlar).
    // Qolgan rollar (menejer, registrator, filial) — FAQAT o'z filiali:
    // klientning `branch_id` qiymati e'tiborsiz. 2026-11-04 (fail-closed):
    // filialga biriktirilmagan so'rovchi ilgari klient `branch_id` si bilan
    // (yoki u ham bo'lmasa ko'lamsiz — BARCHA kuryerlar, menejerga kassa
    // balanslari bilan) ro'yxat olardi; endi bo'sh sahifa.
    let resolvedBranchId: string | undefined;
    if (isSystemPrivileged) {
      resolvedBranchId = String(branch_id ?? '').trim() || undefined;
    } else {
      const assignment = req?.user?.sub
        ? await this.resolveBranchAssignment(req.user)
        : null;
      resolvedBranchId =
        String(assignment?.branch_id ?? '').trim() || undefined;
      if (!resolvedBranchId || !req?.user) {
        return emptyCourierPage();
      }
    }

    // Filialga bog'langan (SA/ADMIN bo'lmagan) so'rovchi: filial kuryerlari
    // AVVAL branch_users'dan olinadi va identity shu `user_ids` bilan
    // sahifalanadi. Ilgari identity avval sahifalardi (limit ≤ 100), filial
    // filtri esa KEYIN qo'llanardi — kuryerlar 100 tadan oshsa, filial (masalan
    // HQ) kuryerlari ro'yxatdan jimgina tushib qolardi va meta.total noto'g'ri
    // edi. 2026-12-24: SA/ADMIN `branch_id` bersa ham shu yo'l — /dispatch
    // kuryer tanlovi endi buyurtmalar filiali bilan so'raydi (faqat shu
    // filialga COURIER sifatida biriktirilganlar; boshqasini logistics
    // `assignOrdersToCourier` rad etadi), `meta.total` ham to'g'ri.
    // `branch_id` siz SA/ADMIN yo'li o'zgarmagan (barcha kuryerlar).
    let branchCourierIds: string[] | null = null;
    if (resolvedBranchId && req?.user) {
      branchCourierIds = await this.findBranchCourierIds(resolvedBranchId, req);
      if (!branchCourierIds.length) {
        return emptyCourierPage();
      }
    }

    const response = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.courier.find_all' },
          {
            query: {
              search,
              status,
              region_id: resolvedRegionId,
              page: page ? Number(page) : undefined,
              limit: limit ? Number(limit) : undefined,
              ...(branchCourierIds ? { user_ids: branchCourierIds } : {}),
            },
          },
        )
        .pipe(timeout(8000)),
    );

    let items = Array.isArray(response?.data?.items) ? response.data.items : [];

    if (resolvedBranchId && req?.user) {
      // Ikkinchi qatlam: identity qaytargan har bir kuryer shu filialnikimi.
      const courierIdsInBranch = new Set(
        branchCourierIds ??
          (await this.findBranchCourierIds(resolvedBranchId, req)),
      );
      items = items.filter((courier: any) =>
        courierIdsInBranch.has(String(courier?.id ?? '').trim()),
      );
    }

    if (!items.length) {
      if (response?.data?.meta) {
        response.data.meta.total = 0;
        response.data.meta.totalPages = 1;
      }
      response.data.items = [];
      return response;
    }

    // Kuryer kassasi (balance / balance_cash / balance_card) faqat pul bilan
    // ishlaydigan rollarga qo'shiladi: SUPERADMIN, ADMIN, MANAGER. REGISTRATOR
    // va BRANCH kuryerlar ro'yxatini (masalan /dispatch kuryer tanlovi) ko'radi,
    // balanslarni emas — finance'ga murojaat ham qilinmaydi. Ruxsat ro'yxati
    // (allow-list): @Roles'ga keyin qo'shiladigan rol ham balanssiz qoladi.
    const canSeeCourierBalances =
      isSystemPrivileged || roles.includes(RoleEnum.MANAGER);
    if (!canSeeCourierBalances) {
      response.data.items = items;
      return response;
    }

    const courierCashboxes = await this.findUserCashboxes(
      items.map((courier: any) => String(courier?.id ?? '')),
      Cashbox_type.FOR_COURIER,
    );
    response.data.items = items.map((courier: any) => ({
      ...courier,
      cashbox: courierCashboxes.get(String(courier?.id ?? '').trim()) ?? null,
    }));

    return response;
  }

  /**
   * Z3pUOxou — GET /couriers (LOGIST): identity'ga `region_ids` (o'z
   * viloyatlari, qat'iy `courier.region_id IN`; super-kuryer kengaytmasi
   * yo'q). Javob qatori yana tekshiriladi (himoya), kassa so'ralmaydi, pul
   * maydonlari olib tashlanadi.
   */
  private async getCouriersForLogist(
    filters: {
      search?: string;
      status?: string;
      region_id?: string;
      page?: string;
      limit?: string;
    },
    req: { user: JwtUser },
  ) {
    if (!this.logistScope) {
      throw new ServiceUnavailableException(LOGIST_REGIONS_UNAVAILABLE_MESSAGE);
    }
    const regionIds = await this.logistScope.regionIds(req.user.sub);
    const regionFilter = resolveLogistRegionFilter(
      filters.region_id,
      regionIds,
    );
    const page = Number(filters.page) > 0 ? Number(filters.page) : 1;
    const limit = clampListLimit(filters.limit, 10);
    if (!regionIds.length) {
      return successRes({
        items: [],
        meta: { page, limit, total: 0, totalPages: 1 },
      });
    }

    const response = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.courier.find_all' },
          {
            query: {
              search: filters.search,
              status: filters.status,
              region_ids: regionFilter ? [regionFilter] : regionIds,
              page: filters.page ? Number(filters.page) : undefined,
              limit: filters.limit ? Number(filters.limit) : undefined,
            },
          },
        )
        .pipe(timeout(8000)),
    );
    const data = (response as { data?: { items?: unknown } } | null)?.data;
    const scoped =
      data && Array.isArray(data.items)
        ? {
            ...(response as object),
            data: {
              ...data,
              items: (data.items as unknown[]).filter((courier) =>
                isRowInLogistRegions(courier, regionIds),
              ),
            },
          }
        : response;
    return projectLogistPayload(req.user.roles, scoped);
  }

  @Get('managers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List managers with filtering and pagination' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiOkResponse({ description: 'Manager list' })
  async getManagers(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
  ) {
    const response = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.user.find_all' },
          {
            query: {
              role: RoleEnum.MANAGER,
              search,
              status,
              page: page ? Number(page) : undefined,
              limit: limit ? Number(limit) : undefined,
            },
          },
        )
        .pipe(timeout(8000)),
    );

    const items = Array.isArray(response?.data?.items)
      ? response.data.items
      : [];
    if (!items.length) {
      return response;
    }

    const requester = req?.user ? this.toRequester(req) : undefined;
    const branchRows = await firstValueFrom(
      this.branchClient
        .send(
          { cmd: 'branch.find_all' },
          {
            requester,
            query: {
              status: 'active',
              page: 1,
              limit: 10000,
            },
          },
        )
        .pipe(timeout(8000)),
    ).catch(() => null);
    const branches = Array.isArray(branchRows?.data?.items)
      ? branchRows.data.items
      : [];

    const branchById = new Map<string, any>();
    const branchByManagerId = new Map<string, any>();
    for (const branch of branches) {
      branchById.set(String(branch?.id ?? '').trim(), branch);
      const managerIds = [
        branch?.manager_id,
        branch?.payment?.user_id,
        branch?.payment?.manager_id,
      ]
        .map((id) => String(id ?? '').trim())
        .filter(Boolean);
      for (const managerId of managerIds) {
        if (!branchByManagerId.has(managerId)) {
          branchByManagerId.set(managerId, branch);
        }
      }
    }

    const resolved = await Promise.all(
      items.map(async (manager: any) => {
        const managerId = String(manager?.id ?? '').trim();
        let branch = branchByManagerId.get(managerId) ?? null;

        if (!branch && managerId) {
          const assignment = await firstValueFrom(
            this.branchClient
              .send(
                { cmd: 'branch.user.find_by_user' },
                { user_id: managerId, requester },
              )
              .pipe(timeout(8000)),
          ).catch(() => null);
          // Filialning qo'shimcha menejeri: `assignment` dagi filialda
          // `berilishi_kerak` yo'q, summa `branch.find_all` yozuvidan olinadi.
          const assigned = assignment?.data?.branch ?? null;
          branch =
            branchById.get(String(assigned?.id ?? '').trim()) ?? assigned;
        }

        return { manager, branch };
      }),
    );
    // Filial kassalari bitta so'rovda (ro'yxat endi 100 dan ortiq bo'lishi mumkin — N+1 yo'q).
    const branchCashboxes = await this.findUserCashboxes(
      resolved.map(({ branch }) => String(branch?.id ?? '').trim()),
      Cashbox_type.BRANCH,
    );

    response.data.items = resolved.map(({ manager, branch }) => {
      const branchId = String(branch?.id ?? '').trim();
      const cashbox = branchId ? (branchCashboxes.get(branchId) ?? null) : null;
      const payableToHq = Math.max(Number(branch?.berilishi_kerak ?? 0), 0);
      // (2026-11-11) HQ'ning shu filialga qarzi («Kassa qarzga ishlaydi»).
      const hqQarzi = Math.max(Number(branch?.hq_qarzi ?? 0), 0);

      return {
        ...manager,
        branch,
        branch_id: branchId || (manager?.branch_id ?? null),
        cashbox,
        payable_to_hq: payableToHq,
        berilishi_kerak: payableToHq,
        olinishi_kerak: payableToHq,
        hq_qarzi: hqQarzi,
      };
    });

    return response;
  }

  // hEjjuJaT — super-kuryer (ko'p viloyat) va viloyat bo'yicha tarif.
  // Faqat SUPERADMIN / ADMIN (kuryer tarifi — pul sozlamasi).
  @Get('couriers/:id/regions')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Super-kuryer viloyatlari va viloyat tariflari (hEjjuJaT)',
  })
  @ApiParam({ name: 'id', description: 'Courier ID' })
  getCourierRegions(@Param('id', ParseBigintIdPipe) id: string) {
    return this.identityClient
      .send({ cmd: 'identity.courier.regions.get' }, { id })
      .pipe(timeout(8000));
  }

  @Put('couriers/:id/regions')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Super-kuryer bayroqlari va viloyatlar ro'yxatini to'liq almashtirish (hEjjuJaT)",
  })
  @ApiParam({ name: 'id', description: 'Courier ID' })
  @ApiBody({ type: SetCourierRegionsRequestDto })
  setCourierRegions(
    @Param('id', ParseBigintIdPipe) id: string,
    @Body() dto: SetCourierRegionsRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.courier.regions.set' },
        { id, dto, requester: this.toRequester(req) },
      )
      .pipe(timeout(8000));
  }

  @Get('couriers/region/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List couriers by region id' })
  @ApiParam({ name: 'id', description: 'Region ID' })
  @ApiOkResponse({ description: 'Courier list by region' })
  getCouriersByRegion(@Param('id') id: string) {
    return this.identityClient
      .send(
        { cmd: 'identity.courier.find_all' },
        {
          query: {
            region_id: id,
          },
        },
      )
      .pipe(timeout(8000));
  }

  @Get('users')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List all users with filtering and pagination',
    description:
      "SUPERADMIN/ADMIN — barcha foydalanuvchilar (superadmin va mijozsiz). MANAGER — o'z filialining faol a'zolari " +
      "(`branch_users`: menejer, registrator, kuryer) VA o'zi yaratgan marketlar (`role = market`, `created_by` = menejer, 2026-11-12); " +
      'admin, logist, investor, boshqa filial xodimlari va boshqalar yaratgan marketlar chiqmaydi. ' +
      '`meta.total`, `totalUsers`, `totalMarket`, `totalEmployees` va `countsByRole` ham shu doirada. ' +
      "Filialga biriktirilmagan menejer — bo'sh sahifa (meta shakli o'zgarmaydi, sonlar 0).",
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'role', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'region_id', required: false, type: String })
  @ApiQuery({
    name: 'regionId',
    required: false,
    type: String,
    description: 'Alias for region_id',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiQuery({
    name: 'telegram_linked',
    required: false,
    enum: ['true', 'false'],
    description:
      'yA31z7Rr — «Ulangan / Ulanmagan» chiplari: true — Telegram boti ' +
      'ulangan (qatordagi `telegram_linked: true`), false — ulanmagan. Boshqa ' +
      'filtrlar bilan AND; `meta.total` / `countsByRole` filtrdan keyin. ' +
      'Boshqa qiymat — 400.',
  })
  @ApiQuery({
    name: 'extra_cost_approval',
    required: false,
    enum: ['required', 'not_required'],
    description:
      "(ega 2026-12-17) «Xarajat tasdig'i»: required — market qo'shimcha " +
      'xarajatni tasdiqlaydi (`extra_cost_requires_approval: true`), ' +
      'not_required — «Tasdiqsiz» (faqat xabar oladi). Berilsa faqat ' +
      'marketlar chiqadi; boshqa filtrlar bilan AND; `meta.total` / ' +
      '`countsByRole` filtrdan keyin. Boshqa qiymat — 400.',
  })
  @ApiOkResponse({
    description:
      'User list. YEThmZBn / kGIjOciz: har qatorda `branch_id: string | null` ' +
      'va `branch: { id, name } | null` — kuryer / menejer / registrator / ' +
      'filial xodimining filiali (boshqa rollar va filial xizmati javob ' +
      'bermasa — null). x6IO746K: `role = market_operator` qatorlarida ' +
      '`market: { id, name } | null` (market o`chirilgan / topilmagan — null; ' +
      'boshqa rollarda kalit yo`q). KQINMdeQ: har qatorda `can_manage: ' +
      'boolean` — so`rovchi shu foydalanuvchini PATCH /users/:id orqali ' +
      'boshqara oladimi (superadmin — hammasi; admin — o`zi va ' +
      'admin/superadmin bo`lmaganlar; menejer — o`zi va HOZIR o`z filialidagi ' +
      'kuryer/ro`yxatchi, `created_by` dan qat`i nazar; filialdagi boshqa ' +
      'menejer va o`zi yaratgan market — false). pe71yf8L: `role = market` ' +
      'va `market_operator` qatorlarida `is_online: boolean` (kamida bitta ' +
      '`/realtime` socket ulangan yoki oxirgisi 45 s dan kam oldin uzilgan), ' +
      '`last_login_at` va `last_seen_at`: ISO | null (hech kirmagan — null; ' +
      'faollik xizmati javob bermasa kalitlar yo`q). Boshqa rollarda kalit yo`q.',
  })
  async getUsers(
    @Query('search') search?: string,
    @Query('role') role?: string,
    @Query('status') status?: string,
    @Query('region_id') region_id?: string,
    @Query('regionId') regionId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: { user: JwtUser },
    @Query('telegram_linked') telegramLinked?: string,
    @Query('extra_cost_approval') extraCostApproval?: string,
  ) {
    const resolvedRegionId = region_id ?? regionId;
    const telegramLinkedFilter = this.parseTelegramLinkedFilter(telegramLinked);
    const extraCostApprovalFilter =
      this.parseExtraCostApprovalFilter(extraCostApproval);
    const requesterRoles = (req?.user?.roles ?? []).map((item) =>
      String(item ?? '').toLowerCase(),
    );
    const isSystemPrivileged =
      requesterRoles.includes(RoleEnum.SUPERADMIN) ||
      requesterRoles.includes(RoleEnum.ADMIN);
    // 2026-11-04 (ega: «filialda faqat shu filialning foydalanuvchilari
    // ko'rinishi kerak»): «fix #3 — menejer ham hammani ko'radi» qoidasi
    // BEKOR. Menejer ro'yxati QAT'IY o'z filiali: faqat `branch_users` dagi
    // faol a'zolar (menejer, registrator, kuryer). Admin, logist, investor,
    // boshqa filial xodimlari va marketlar (market filialga bog'lanmagan,
    // GET /users/:id ham menejerga 403) chiqmaydi. Superadmin/admin —
    // ko'lamsiz (o5jS4rUS: ular hech qaysi filialga biriktirilmagan).
    //
    // SECURITY-TODO (alohida karta): identity find_all → sanitize() parol,
    // refresh_token va market_tg_token'ni olib tashlaydi, LEKIN `salary` (va
    // payment_day/commission_*) ro'yxat payload'ida qoladi — menejer o'z
    // filiali xodimlarining maoshini ko'radi. Bu yerda TUZATILMAYDI.
    const requesterHasBranchScope =
      requesterRoles.includes(RoleEnum.MANAGER) && !isSystemPrivileged;

    let branchBoundUserIds: string[] | undefined;
    // KQINMdeQ — `can_manage` uchun: filial a'zosi → `branch_users` roli.
    const managerMembers = new Map<string, string>();
    if (requesterHasBranchScope) {
      const assignment = req?.user?.sub
        ? await this.resolveBranchAssignment(req.user)
        : null;
      const branchId = String(assignment?.branch_id ?? '').trim();

      // Filialga biriktirilmagan menejer: HQ'ga fallback YO'Q (ilgari HQ
      // filiali so'ralardi va branch-service baribir 403 qaytarardi) va 403
      // ham emas — bo'sh ko'lam: identity bo'sh sahifa qaytaradi (meta va
      // `countsByRole` shakli o'zgarmaydi, hammasi 0). /payments «Kim
      // yaratgan» kabi yordamchi ro'yxatlar xato bermaydi, shunchaki bo'sh.
      branchBoundUserIds = [];
      if (branchId && req) {
        const branchUsersResponse = await firstValueFrom(
          this.branchClient
            .send(
              { cmd: 'branch.user.find_by_branch' },
              { branch_id: branchId, requester: this.toRequester(req) },
            )
            .pipe(timeout(8000)),
        );
        const branchUsers = Array.isArray(branchUsersResponse?.data)
          ? branchUsersResponse.data
          : [];
        branchBoundUserIds = Array.from(
          new Set(
            branchUsers
              .map((row: any) => String(row?.user_id ?? '').trim())
              .filter(Boolean),
          ),
        );
        for (const row of branchUsers as Array<Record<string, unknown>>) {
          const memberId = scalarText(row?.user_id);
          if (memberId && !managerMembers.has(memberId)) {
            managerMembers.set(memberId, scalarText(row?.role).toUpperCase());
          }
        }
      }
    }

    const response = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.user.find_all' },
          {
            query: {
              search,
              role,
              status,
              region_id: resolvedRegionId,
              // yA31z7Rr — server tomonda (sahifalash va total to'g'ri).
              telegram_linked: telegramLinkedFilter,
              // (ega 2026-12-17) «Xarajat tasdig'i» — faqat marketlar.
              extra_cost_approval: extraCostApprovalFilter,
              // 2CBnPAeg — menejer ko'lami identity SO'ROVIDA: faqat menejer
              // filialining a'zolari (2026-11-04 dan har qanday rol uchun;
              // bo'sh massiv — hech kim). Ilgari sahifa olingandan KEYIN
              // gateway'da filtrlanardi — `meta.total` / `totalUsers`
              // sahifadagi qatorlar soniga teng, `countsByRole` esa ko'lamsiz
              // edi. Endi ro'yxat, `total` va `countsByRole` bitta shart bilan.
              // 2026-11-12: menejer o'zi YARATGAN marketlarni ham ko'radi
              // (identity: `role = market AND created_by = market_owner_id`).
              branch_scope: Array.isArray(branchBoundUserIds)
                ? {
                    user_ids: branchBoundUserIds,
                    ...(/^\d+$/.test(String(req?.user?.sub ?? '').trim())
                      ? { market_owner_id: String(req?.user?.sub).trim() }
                      : {}),
                  }
                : undefined,
              page: page ? Number(page) : undefined,
              limit: limit ? Number(limit) : undefined,
            },
          },
        )
        .pipe(timeout(8000)),
    );

    // Sahifadan keyingi filtr yo'q — ko'lam identity so'rovida (yuqorida).
    // KQINMdeQ: menejerning tahrirlash huquqi — faqat HOZIRGI filial
    // (gateway `assertManagerTargetInOwnBranch` + identity
    // `assertManagerCanManageTarget`), `created_by` emas; har qatorda
    // `can_manage` (pastda). Ro'yxat ko'lami o'zgarmagan.

    // YEThmZBn: «Filial» ustuni — har qatorga `branch: { id, name } | null`.
    const pageItems = (response as { data?: { items?: unknown } } | undefined)
      ?.data?.items;
    if (Array.isArray(pageItems)) {
      await this.attachUserBranches(
        pageItems as Array<Record<string, unknown>>,
        req,
      );
      // KQINMdeQ — har qatorga `can_manage` (so'rovchi uchun PATCH o'tadimi).
      for (const item of pageItems as Array<Record<string, unknown>>) {
        if (item && typeof item === 'object') {
          item.can_manage = this.computeCanManage(
            req?.user,
            item,
            managerMembers,
          );
        }
      }
      // T7 (B3): market / operator qatorlari — menejerga telefonlarsiz,
      // Elchi mas'uli faqat SUPERADMIN/ADMIN ga.
      (response as { data: { items: unknown[] } }).data.items = pageItems.map(
        (item) => projectUserRowContactsForRoles(req?.user?.roles, item),
      );
      // pe71yf8L — market / operator: oxirgi kirish va Online / Offline.
      await this.attachActivity(
        (response as { data: { items: unknown[] } }).data.items,
      );
    }

    return response;
  }

  /**
   * (ega 2026-12-17) `?extra_cost_approval=required|not_required` (katta-kichik
   * harf farqsiz). Bo'sh — filtr yo'q; boshqa qiymat — 400.
   */
  private parseExtraCostApprovalFilter(
    value?: string,
  ): 'required' | 'not_required' | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toLowerCase();
    if (!normalized) return undefined;
    if (normalized === 'required' || normalized === 'not_required') {
      return normalized;
    }
    throw new BadRequestException(
      "extra_cost_approval faqat required yoki not_required bo'lishi mumkin",
    );
  }

  /**
   * yA31z7Rr — `?telegram_linked=true|false` (katta-kichik harf farqsiz).
   * Bo'sh / berilmagan — filtr yo'q; boshqa qiymat — 400 (jimgina
   * e'tiborsiz qoldirilsa chip «Ulanmagan» bo'lsa ham hamma chiqardi).
   */
  private parseTelegramLinkedFilter(value?: string): boolean | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toLowerCase();
    if (!normalized) return undefined;
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
    throw new BadRequestException(
      "telegram_linked faqat true yoki false bo'lishi mumkin",
    );
  }

  /**
   * YEThmZBn — GET /users ro'yxatiga filial: sahifadagi filial-rolli
   * foydalanuvchilar (kuryer, menejer, registrator, filial) uchun filial
   * xizmatiga BITTA so'rov (`branch.user.find_by_user_ids`, N+1 yo'q).
   * Boshqa rollar va biriktirilmaganlar — `branch: null`. Filial xizmati
   * javob bermasa / xato bersa — hamma `branch: null`, ro'yxat baribir 200.
   * Faqat shu HTTP javobi boyitiladi — `identity.user.find_all` ning ichki
   * chaqiruvchilari uchun shakl o'zgarmaydi.
   */
  private async attachUserBranches(
    items: Array<Record<string, unknown>>,
    req?: { user: JwtUser },
  ): Promise<void> {
    // string / number qiymat matni; boshqasi (obyekt, null) — ''.
    const textOf = (value: unknown) =>
      typeof value === 'string' || typeof value === 'number'
        ? String(value).trim()
        : '';
    const rowId = (row: Record<string, unknown>) => textOf(row?.id);
    const lookupIds = Array.from(
      new Set(
        items
          .filter((row) =>
            USER_BRANCH_ROLES.has(textOf(row?.role).toLowerCase()),
          )
          .map(rowId)
          .filter(Boolean),
      ),
    );

    const branchByUser = new Map<string, { id: string; name: string | null }>();
    if (lookupIds.length && req?.user) {
      try {
        const res = await firstValueFrom(
          this.branchClient
            .send<{
              data?: Array<{
                user_id?: unknown;
                branch?: { id?: unknown; name?: unknown } | null;
              }>;
            }>(
              { cmd: 'branch.user.find_by_user_ids' },
              { user_ids: lookupIds, requester: this.toRequester(req) },
            )
            .pipe(timeout(USER_BRANCH_LOOKUP_TIMEOUT_MS)),
        );
        for (const row of Array.isArray(res?.data) ? res.data : []) {
          const userId = textOf(row?.user_id);
          const branchId = textOf(row?.branch?.id);
          if (!userId || !branchId) continue;
          const name = row?.branch?.name;
          branchByUser.set(userId, {
            id: branchId,
            name: typeof name === 'string' && name.trim() ? name : null,
          });
        }
      } catch (error) {
        this.logger.warn(
          `GET /users: branch.user.find_by_user_ids failed (${
            error instanceof Error ? error.message : 'unknown error'
          }) — branch: null`,
        );
      }
    }

    for (const row of items) {
      if (row && typeof row === 'object') {
        const branch = branchByUser.get(rowId(row)) ?? null;
        // kGIjOciz — `branch_id` (= branch.id) ham: «Filial» filtri/ustuni
        // uchun obyektni ochmasdan.
        row.branch_id = branch?.id ?? null;
        row.branch = branch;
      }
    }
  }

  @Get('users/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get user by id (admin/superadmin/manager)',
    description:
      "SUPERADMIN/ADMIN — har qanday foydalanuvchi. MANAGER — HOZIR o'z filialining faol a'zosi (`branch_users`, so'rov paytida; " +
      "filial turidan qat'i nazar — KQINMdeQ, ilgari faqat REGIONAL/HYBRID) yoki o'zi yaratgan market (2026-11-12, faqat ko'rish); " +
      'boshqa filial foydalanuvchisi, filialga biriktirilmagan menejer yoki filial xizmati xatosi — 403.',
  })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiOkResponse({
    description:
      'User by id. kGIjOciz: `branch_id: string | null` va `branch: { id, ' +
      'name } | null` (kuryer / menejer / registrator / filial xodimi; ' +
      'boshqa rollar — null). x6IO746K: market operatorida `market: { id, ' +
      'name } | null`. KQINMdeQ: `can_manage: boolean` — so`rovchi shu ' +
      'foydalanuvchini PATCH /users/:id orqali boshqara oladimi (GET /users ' +
      'qatoridagi bilan bir xil qoida). pe71yf8L: market / market operatorida ' +
      '`is_online`, `last_login_at`, `last_seen_at` (GET /users dagidek).',
  })
  @ApiNotFoundResponse({ description: 'Not found' })
  async getUserById(@Param('id') id: string, @Req() req?: { user?: JwtUser }) {
    // `id` is a bigint PK downstream. A non-numeric segment (e.g. /users/me,
    // /users/profile) reached the DB and 500'd on "invalid input syntax for
    // type bigint". Reject it as 404 up front. (Live-E2E fix.)
    if (!/^\d+$/.test(String(id))) {
      throw new NotFoundException('Foydalanuvchi topilmadi');
    }
    const requesterRoles = (req?.user?.roles ?? []).map((r) =>
      String(r).toLowerCase(),
    );
    const requesterIsPrivileged =
      requesterRoles.includes(RoleEnum.SUPERADMIN) ||
      requesterRoles.includes(RoleEnum.ADMIN);
    const requesterIsMarket = requesterRoles.includes(RoleEnum.MARKET);

    if (requesterIsMarket && !requesterIsPrivileged && req?.user?.sub !== id) {
      throw new ForbiddenException('Market faqat o‘z profilini ko‘ra oladi');
    }

    // KQINMdeQ — menejer uchun `can_manage` shu a'zolar bo'yicha (pastda).
    let managerMembers: Map<string, string> | undefined;
    if (
      !requesterIsPrivileged &&
      requesterRoles.includes(RoleEnum.MANAGER) &&
      req?.user?.sub &&
      // 2026-11-12: o'zi yaratgan market — ro'yxatda ko'rinadi, tafsiloti ham
      // ochiladi (filial a'zoligi talab qilinmaydi; tahrir yo'q).
      !(await this.isManagerOwnMarket(req.user, id))
    ) {
      // KQINMdeQ: HOZIRGI filial (branch_users, so'rov paytida; xato — 403).
      // Filialdagi boshqa menejerlar ham KO'RINADI (faqat tahrirlanmaydi —
      // `can_manage: false`). Ilgari bu yerda faqat REGIONAL/HYBRID filial
      // menejeriga ruxsat bor edi (PICKUP menejeri ro'yxatda ko'rgan
      // xodimining tafsilotini ocha olmasdi) — endi qoida filial turidan
      // qat'i nazar bir xil (ro'yxat va PATCH bilan mos).
      const { branchId, members } = await this.resolveManagerBranchMembers(
        req.user,
      );
      if (!branchId) {
        throw new ForbiddenException(
          'Manager hech qaysi branchga biriktirilmagan',
        );
      }
      if (!members.has(String(id).trim())) {
        throw new ForbiddenException('Siz bu user ma’lumotini ko‘ra olmaysiz');
      }
      managerMembers = members;
    }

    // (GvL6ZFAd) market_tg_token bu javobda HECH bir rol uchun (SUPERADMIN
    // ham) yo'q — avvalgi SUPERADMIN/ADMIN istisnosi (`include_tg_token`)
    // bekor qilindi. Token: GET /markets/:id/tg-token (faqat SUPERADMIN).
    // YEThmZBn: `include_branch` — kuryer/menejer/registrator filiali
    // (`branch: { id, name } | null`) javobga qo'shiladi.
    const response = await firstValueFrom(
      this.identityClient
        .send({ cmd: 'identity.user.find_by_id' }, { id, include_branch: true })
        .pipe(timeout(8000)),
    );
    // T7 (B3): market / operator yozuvi — menejer/filial/kuryerga
    // telefonlarsiz; `responsible` (Elchi mas'uli) faqat SUPERADMIN/ADMIN ga.
    const data: unknown = response?.data;
    const projected = projectUserRowContactsForRoles(req?.user?.roles, data);
    // KQINMdeQ — `can_manage`: so'rovchi uchun PATCH /users/:id o'tadimi.
    const row =
      projected && typeof projected === 'object' && !Array.isArray(projected)
        ? {
            ...(projected as Record<string, unknown>),
            can_manage: this.computeCanManage(
              req?.user,
              projected as Record<string, unknown>,
              managerMembers,
            ),
          }
        : projected;
    // pe71yf8L — market / operator: oxirgi kirish va Online / Offline.
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      await this.attachActivity([row]);
    }
    return row === data ? response : { ...response, data: row };
  }

  /**
   * 2026-11-12: nishon — shu menejer YARATGAN market (`role = market`,
   * `created_by = menejer id`). Identity javob bermasa / topilmasa — false
   * (eski filial tekshiruvi ishlaydi, fail-closed).
   */
  private async isManagerOwnMarket(
    user: JwtUser,
    targetId: string,
  ): Promise<boolean> {
    const managerId = String(user?.sub ?? '').trim();
    if (!/^\d+$/.test(managerId)) return false;
    try {
      const response = await firstValueFrom(
        this.identityClient
          .send({ cmd: 'identity.user.find_by_id' }, { id: targetId })
          .pipe(timeout(8000)),
      );
      const row = (response as { data?: Record<string, unknown> } | undefined)
        ?.data;
      return (
        String(row?.role ?? '').toLowerCase() === RoleEnum.MARKET &&
        String(row?.created_by ?? '').trim() === managerId
      );
    } catch {
      return false;
    }
  }

  @Patch('users/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Update user (all roles)',
    description:
      "`password` berilsa (parolni tiklash): shu foydalanuvchining BARCHA sessiyalari darhol yopiladi (`password_changed`; 48 soatlik qulfga bog'liq emas) — uning access tokenlari keyingi so'rovdayoq 401, refresh ham 401. O'zini tahrirlasa (`:id` = o'zi) — joriy sessiya qoladi, qolganlari yopiladi. Javobga `sessions_revoked: <n>` qo'shiladi. " +
      "MANAGER (KQINMdeQ): o'zi yoki HOZIR o'z filialining faol a'zosi (`branch_users`, so'rov paytida) bo'lgan kuryer / ro'yxatchi — kim yaratganidan (`created_by`) qat'i nazar. Boshqa menejer (shu filialdagisi ham), admin, superadmin, market (o'zi yaratgani ham), operator, investor, logist, boshqa filialga o'tkazilgan xodim, filialga biriktirilmagan menejer yoki filial xizmati xatosi — 403. Tekshiruv gateway va identity'da.",
  })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiBody({ type: UpdateAdminRequestDto })
  @ApiOkResponse({ description: 'User updated' })
  @ApiConflictResponse({ description: 'Conflict' })
  @ApiNotFoundResponse({ description: 'Not found' })
  async updateUser(
    @Param('id') id: string,
    @Body() dto: UpdateAdminRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    // KQINMdeQ (2026-11-17): menejer — nishon HOZIR menejer filialining faol
    // a'zosi (`branch_users`) va menejer emas (shu yerda gateway'da), identity
    // esa xuddi shu filial qoidasini va nishon rolini (kuryer/ro'yxatchi)
    // yana tekshiradi. `created_by` ahamiyatsiz (ilgari «fix #3» — faqat
    // o'zi yaratgan; 2026-11-04 dan filial + created_by). Delete/status esa
    // ushbu route'larda admin/superadmin-only (@Roles).
    // (Elchi Pochta #3) `current_session_id` — o'z parolini almashtirsa
    // joriy sessiya qolsin; parol tiklansa yopilgan sessiyalar shu gateway
    // keshida darhol «yopilgan» (`applyRevokedSessionIds`), (2026-10-24)
    // ularning ochiq socketlari `auth:session_revoked` (`password_changed`)
    // olib uziladi.
    await this.assertManagerTargetInOwnBranch(req, id);
    const response = await firstValueFrom(
      this.identityClient
        .send<unknown>(
          { cmd: 'identity.user.update' },
          {
            id,
            dto,
            requester: this.toRequester(req),
            current_session_id:
              typeof req.user.sid === 'string' ? req.user.sid : null,
          },
        )
        .pipe(timeout(8000)),
    );
    return applyRevokedSessionIds(response, this.revocation);
  }

  /**
   * (aidsxJ2H) Vaqtinchalik parolni QAYTA yuborish: identity yangi 12
   * belgili parol yaratadi (eskisi darhol yaroqsiz, foydalanuvchining barcha
   * sessiyalari yopiladi), SMS'ni `sms_outbox` orqali yuboradi. Parol
   * javobda YO'Q. Chegara: 60 s da bir marta, kuniga 5 marta — 429
   * `PASSWORD_SMS_COOLDOWN` / `PASSWORD_SMS_DAILY_LIMIT` (`retry_after_seconds`).
   */
  @Post('users/:id/password/resend-sms')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Resend temporary password via SMS (aidsxJ2H)',
    description:
      "Yangi vaqtinchalik parol yaratib SMS bilan yuboradi (`password_mode: 'generate_sms'` bilan yaratilgan foydalanuvchi uchun «SMS kelmadimi? Qayta yuborish»). Rollar: superadmin; admin (admin/superadmin'dan boshqasi); menejer — HOZIR o'z filialida (`branch_users`) bo'lgan kuryer yoki ro'yxatchi, kim yaratganidan qat'i nazar (KQINMdeQ; ilgari faqat o'zi yaratgan kuryer). Nishon roli: admin, registrator, logist, courier, manager, market (boshqasi 400); o'ziga — 403. Eski parol darhol ishlamaydi, barcha sessiyalar yopiladi (`sessions_revoked`), birinchi kirishda parol almashtirish majburiy. Javob `data`: `user_id`, `must_change_password: true`, `password_sms` { `status`: `pending | sent | delivered | failed`, `failure_reason`, `failure_message`, `requested_at`, `sent_at`, `delivered_at`, `resend_available_at`, `resends_left_today` }. SMS yuborilmasa ham 200 (`status: failed` + sabab). 429 — `PASSWORD_SMS_COOLDOWN` (60 s) / `PASSWORD_SMS_DAILY_LIMIT` (kuniga 5), `retry_after_seconds`.",
  })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiOkResponse({ description: 'New temporary password queued via SMS' })
  @ApiBadRequestResponse({ description: 'Role not supported' })
  @ApiForbiddenResponse({ description: 'Not allowed' })
  @ApiNotFoundResponse({ description: 'Not found' })
  async resendTempPasswordSms(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
  ) {
    // KQINMdeQ: menejer — faqat HOZIR o'z filialidagi a'zo (menejer emas);
    // identity: kuryer yoki ro'yxatchi, filial yana tekshiriladi.
    await this.assertManagerTargetInOwnBranch(req, id);
    const response = await firstValueFrom(
      this.identityClient
        .send<unknown>(
          { cmd: 'identity.user.password.resend_sms' },
          { id, requester: this.toRequester(req) },
        )
        .pipe(timeout(8000)),
    );
    return applyRevokedSessionIds(response, this.revocation);
  }

  /** (aidsxJ2H) Oxirgi parol SMS'ining yetkazish holati (natija oynasi). */
  @Get('users/:id/password/sms-status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Temporary password SMS delivery status (aidsxJ2H)',
    description:
      "Oxirgi vaqtinchalik parol SMS'i holati — jonli (`sms_outbox` + provayder hisoboti): `data`: `user_id`, `must_change_password` (false — foydalanuvchi parolni allaqachon almashtirgan), `password_sms` (`status`: `pending | sent | delivered | failed`, `failure_reason`, `failure_message`, `requested_at`, `sent_at`, `delivered_at`, `resend_available_at`, `resends_left_today`; SMS hech yuborilmagan — `null`). Huquq — resend-sms bilan bir xil.",
  })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiOkResponse({ description: 'Password SMS status' })
  @ApiForbiddenResponse({ description: 'Not allowed' })
  @ApiNotFoundResponse({ description: 'Not found' })
  async tempPasswordSmsStatus(
    @Param('id', ParseBigintIdPipe) id: string,
    @Req() req: { user: JwtUser },
  ) {
    // 2026-11-04: huquq resend-sms bilan bir xil (menejer — o'z filiali).
    await this.assertManagerTargetInOwnBranch(req, id);
    return firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.user.password.sms_status' },
          { id, requester: this.toRequester(req) },
        )
        .pipe(timeout(8000)),
    );
  }

  @Delete('users/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete user (all roles)' })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiOkResponse({ description: 'User deleted' })
  @ApiNotFoundResponse({ description: 'Not found' })
  deleteUser(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    // 15 s: kuryer o'chirilishidan oldin identity filial tekshiruvini
    // (branch.user.courier_transfer_check → finance/order/logistics) 12 s
    // gacha kutadi — gateway limiti undan uzunroq bo'lishi shart.
    return this.identityClient
      .send(
        { cmd: 'identity.user.delete' },
        { id, requester: this.toRequester(req) },
      )
      .pipe(timeout(15000));
  }

  /**
   * K3scaE0W — rolni o'zgartirish. Faqat SUPERADMIN (admin → 403). Ichki
   * qoidalar (qaysi rollar, filial biriktiruvi, logist viloyatlari, rolga
   * bog'liq maydonlar, jurnal old/new role) — identity `changeUserRole`.
   */
  @Patch('users/:id/role')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Change user role (superadmin only; admin ⇄ registrator ⇄ manager ⇄ logist)',
  })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiBody({ type: ChangeUserRoleRequestDto })
  @ApiOkResponse({ description: 'Role changed' })
  @ApiConflictResponse({
    description: 'User is assigned to a branch — unassign first',
  })
  @ApiNotFoundResponse({ description: 'Not found' })
  changeUserRole(
    @Param('id', ParseBigintIdPipe) id: string,
    @Body() dto: ChangeUserRoleRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.change_role' },
        { id, role: dto.role, requester: this.toRequester(req) },
      )
      .pipe(timeout(10000));
  }

  /**
   * K3scaE0W — rol katalogi: Roles enum'ining to'liq ro'yxati (o'zbekcha
   * nom, yaratish marshruti, almashtirish/filtr bayroqlari). Frontend
   * RoleSelector / UserFilters / ruxsatlar ma'lumotnomasi shundan quriladi.
   */
  @Get('roles')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Role catalog (single source for role lists)' })
  @ApiOkResponse({ description: 'Role catalog' })
  getRoleCatalog() {
    return this.identityClient
      .send({ cmd: 'identity.role.catalog' }, {})
      .pipe(timeout(8000));
  }

  @Patch('users/:id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Set user status (active/inactive)' })
  @ApiParam({ name: 'id', description: 'User ID' })
  @ApiBody({ type: UpdateUserStatusRequestDto })
  @ApiOkResponse({ description: 'Status updated' })
  @ApiNotFoundResponse({ description: 'Not found' })
  updateUserStatus(
    @Param('id') id: string,
    @Body() dto: UpdateUserStatusRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.user.status' },
        { id, status: dto.status, requester: this.toRequester(req) },
      )
      .pipe(timeout(8000));
  }

  @Post('markets')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MANAGER)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create market',
    description:
      'SUPERADMIN/ADMIN — cheklovsiz. MANAGER — faqat «Qabul punkti» (PICKUP) yoki «Aralash» (HYBRID) filial menejeri ' +
      '(2026-11-12; ilgari faqat HYBRID), boshqa filial turi yoki biriktirilmagan — 403. `created_by` = yaratgan foydalanuvchi; ' +
      "menejer o'zi yaratgan marketni GET /users ro'yxatida va GET /users/:id da ko'radi.",
  })
  @ApiBody({ type: CreateMarketRequestDto })
  @ApiCreatedResponse({ description: 'Market created' })
  @ApiConflictResponse({ description: 'Conflict' })
  async createMarket(
    @Body() dto: CreateMarketRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    const requesterRoles = (req?.user?.roles ?? []).map((role) =>
      String(role ?? '')
        .trim()
        .toLowerCase(),
    );
    const isManager = requesterRoles.includes(RoleEnum.MANAGER);

    if (isManager) {
      const assignment = await this.resolveBranchAssignment(req.user);
      const branchId = String(assignment?.branch_id ?? '').trim();
      const branchType = String(assignment?.branch?.type ?? '')
        .trim()
        .toUpperCase();

      if (!branchId) {
        throw new ForbiddenException(
          'Manager hech qaysi branchga biriktirilmagan',
        );
      }
      // 2026-11-12 (Dilshod): «Qabul va aralash managerlar market yarata
      // olsin» — PICKUP («Qabul punkti») va HYBRID («Aralash») filial menejeri.
      if (!UserGatewayMarketCreatorBranchTypes.has(branchType)) {
        throw new ForbiddenException(
          'Faqat «Qabul punkti» yoki «Aralash» filial menejeri market yarata oladi',
        );
      }
    }

    return this.identityClient
      .send(
        { cmd: 'identity.market.create' },
        {
          dto: {
            name: dto.name,
            phone_number: dto.phone_number,
            username: dto.username,
            password: dto.password,
            // (aidsxJ2H) parol rejimi — identity hal qiladi.
            password_mode: dto.password_mode,
            must_change_password: dto.must_change_password,
            // KmWO9gTA: tariflar LEGACY va ixtiyoriy (berilmasa NULL).
            tariff_home: dto.tariff_home,
            tariff_center: dto.tariff_center,
            // KmWO9gTA: «Vazn va hajm bo'yicha narx» (faqat admin/superadmin —
            // identity tekshiradi).
            weight_volume_pricing: dto.weight_volume_pricing,
            default_tariff: dto.default_tariff,
            add_order: dto.add_order,
            // Skan auditi #43 (ega 2026-11-23): QR talabini faqat
            // superadmin/admin o'chiradi — menejer yaratgan market sukut
            // bo'yicha QR bilan (identity `?? true`).
            cancelled_handover_qr_required: isManager
              ? undefined
              : dto.cancelled_handover_qr_required,
            expense_proof_conditions: dto.expense_proof_conditions,
            // w2bDrE3i (faqat admin/superadmin — identity tekshiradi).
            extra_cost_enabled: dto.extra_cost_enabled,
            extra_cost_requires_approval: dto.extra_cost_requires_approval,
            extra_cost_paid_by_post: dto.extra_cost_paid_by_post,
            // VRyloH62: chekdagi operator raqami sozlamasi.
            require_operator_phone: dto.require_operator_phone,
            default_operator_phone: dto.default_operator_phone,
          },
          requester: this.toRequester(req),
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * Tarif chegaralari (ega 2026-12-24): market tarifi kamida qancha, menejer /
   * kuryer tarifi ko'pi bilan qancha bo'lishi mumkin. Sotuvchi va market
   * nomlari bor — faqat SUPERADMIN / ADMIN.
   */
  @Get('markets/tariff-limits')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Tariff limits for market and seller forms',
    description:
      '`market_min` — market tarifi kamida (faol sotuvchining eng katta tarifi), `seller_max` — menejer/kuryer tarifi ' +
      "ko'pi bilan; har biri `{ home, center }`: `{ amount, name } | null`. `covered_loss` — `market_id` berilsa " +
      "`{ home, center }`: Pochta har buyurtmada vaqtincha qoplaydigan summa, aks holda null. Chegaradan o'tgan tarif " +
      "saqlashda 400 `data.reason`: `tariff_below_share` | `tariff_above_market`, `data.details` — maydon bo'yicha matn.",
  })
  @ApiQuery({ name: 'market_id', required: false, type: String })
  @ApiOkResponse({ description: 'Tariff limits' })
  getTariffLimits(@Query('market_id') marketId?: string) {
    return this.identityClient
      .send(
        { cmd: 'identity.market.tariff_limits' },
        { market_id: marketId || null },
      )
      .pipe(timeout(8000));
  }

  @Get('markets')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RoleEnum.SUPERADMIN,
    RoleEnum.ADMIN,
    RoleEnum.BRANCH,
    RoleEnum.MANAGER,
    RoleEnum.REGISTRATOR,
    RoleEnum.COURIER,
    // iFAkvaht (N16): logist buyurtmalari «Market» filtri — faqat minimal
    // ko'rinish {id, name, status} (tarif, telefon, kassa YO'Q; ega LG-S1).
    RoleEnum.LOGIST,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List markets with filtering and pagination' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    example: 'active',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiQuery({
    name: 'responsible_id',
    required: false,
    type: String,
    description:
      "T7: faqat SUPERADMIN/ADMIN. `<xodim id>` — shu mas'ulga biriktirilgan marketlar, `none` — sukutdagi (biriktirilmagan) marketlar.",
  })
  @ApiOkResponse({
    description:
      "Market list. SUPERADMIN/ADMIN: to'liq qator + cashbox + T7 `responsible: {id, name, phone_number, role} | null` va `responsible_source: 'assigned' | 'default' | 'none'`. REGISTRATOR: faqat {id, name, phone_number, status, tariff_home, tariff_center, default_tariff, weight_volume_pricing} (yiFTzkzH; tarif maydoni yo'q bo'lsa null). MANAGER/BRANCH: faqat {id, name, status, default_tariff, weight_volume_pricing} — `phone_number` (T7 B3) va narxlar `tariff_home` / `tariff_center` (D5NxxpJW, ega 2026-11-25) YO'Q. COURIER va LOGIST (iFAkvaht — buyurtmalar «Market» filtri): faqat {id, name, status}.",
  })
  async getMarkets(
    @Req() req: { user: JwtUser },
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('responsible_id') responsibleId?: string,
  ) {
    const view = this.marketListView(req?.user);
    // T7: mas'ul filtri — faqat to'liq ko'rinishda (SA/admin), boshqalarga e'tiborsiz.
    const responsibleFilter =
      view === 'full' && typeof responsibleId === 'string'
        ? responsibleId.trim() || undefined
        : undefined;
    const response = await firstValueFrom(
      this.identityClient
        .send(
          { cmd: 'identity.market.find_all' },
          {
            query: {
              search,
              status,
              page: page ? Number(page) : undefined,
              limit: limit ? Number(limit) : undefined,
              ...(responsibleFilter
                ? { responsible_id: responsibleFilter }
                : {}),
            },
          },
        )
        .pipe(timeout(8000)),
    );

    const items = Array.isArray(response?.data?.items)
      ? response.data.items
      : [];
    if (!items.length) {
      return response;
    }

    // CODE-08 / C11: faqat superadmin/admin to'liq market qatorini (login
    // telefoni, username, tariflar, sozlamalar) va kassa balansini oladi.
    // Qolgan rollar ekranlari faqat tanlash ro'yxatini ko'rsatadi — ularga
    // shu ro'yxat uchun kerakli maydonlar qaytadi (kassa so'rovi ham yo'q).
    // T7 (B3): menejer / filial — qatorning o'zidan ham market telefoni yo'q.
    if (view !== 'full') {
      response.data.items = items.map((market: any) =>
        projectMarketRowContactsForRoles(
          req?.user?.roles,
          this.projectMarketListItem(market, view),
        ),
      );
      return response;
    }

    const marketCashboxes = await this.findUserCashboxes(
      items.map((market: any) => String(market?.id ?? '')),
      Cashbox_type.FOR_MARKET,
    );
    response.data.items = items.map((market: any) => ({
      ...market,
      cashbox: marketCashboxes.get(String(market?.id ?? '').trim()) ?? null,
    }));

    return response;
  }

  /**
   * GET /markets ko'rinishi (CODE-08 / C11):
   * - full: SUPERADMIN/ADMIN — to'liq qator + cashbox (o'zgarmagan);
   * - registrator: REGISTRATOR — buyurtma yaratish, filtr va mahsulot
   *   ekranlari market tanlashda id, nom, telefon va statusni ishlatadi
   *   (orders/create Step1Market, orders, products); yiFTzkzH: buyurtma
   *   yaratishda ikkala narxni (uyga/markazga) ko'rsatish uchun `tariff_home`,
   *   `tariff_center`, `default_tariff` ham (login/kassa yo'q);
   * - branch_manager: MANAGER/BRANCH — xuddi shu, lekin NARXLARSIZ (D5NxxpJW,
   *   ega 2026-11-25: menejer market tarifini yaratishda ham ko'rmaydi;
   *   `default_tariff` — yetkazish TURI, summa emas, qoladi). Bir nechta rolda
   *   (menejer + registrator) torroq ko'rinish ustun;
   * - minimal: COURIER, LOGIST (iFAkvaht — logist buyurtmalari «Market»
   *   filtri) va boshqa har qanday rol — faqat filtr: id, nom, status.
   *   Telefon, username, tariflar, kassa — yo'q.
   */
  private marketListView(
    user: JwtUser | undefined,
  ): 'full' | 'registrator' | 'branch_manager' | 'minimal' {
    const roles = new Set(
      (user?.roles ?? []).map((role) => String(role).toLowerCase()),
    );
    if (roles.has(RoleEnum.SUPERADMIN) || roles.has(RoleEnum.ADMIN)) {
      return 'full';
    }
    if (roles.has(RoleEnum.MANAGER) || roles.has(RoleEnum.BRANCH)) {
      return 'branch_manager';
    }
    return roles.has(RoleEnum.REGISTRATOR) ? 'registrator' : 'minimal';
  }

  private projectMarketListItem(
    market: Record<string, unknown> | null | undefined,
    view: 'registrator' | 'branch_manager' | 'minimal',
  ) {
    const base = {
      id: market?.id ?? null,
      name: market?.name ?? null,
      status: market?.status ?? null,
    };
    if (view === 'minimal') {
      return base;
    }
    return {
      ...base,
      phone_number: market?.phone_number ?? null,
      // yiFTzkzH: tarif tanlash (CS-E) — uyga/markazga narx. D5NxxpJW: menejer
      // va filial hisobida narx yo'q.
      ...(view === 'registrator'
        ? {
            tariff_home: market?.tariff_home ?? null,
            tariff_center: market?.tariff_center ?? null,
          }
        : {}),
      default_tariff: market?.default_tariff ?? null,
      // KmWO9gTA: FALSE — faqat standart narx (vazn/hajm qo'shimchasiz).
      weight_volume_pricing: market?.weight_volume_pricing ?? true,
    };
  }

  // ==================== Market Telegram tokeni (GvL6ZFAd) ====================
  // market_tg_token — bearer sir (order-bot / guruh ulash kaliti). U endi
  // HECH bir umumiy javobda yo'q (/users, /users/:id, /markets). Ko'rish va
  // almashtirish FAQAT shu SUPERADMIN-only marshrutlar orqali; ADMIN, MANAGER
  // va boshqalar — 403 (RolesGuard; identity ham requester.roles'ni qayta
  // tekshiradi). Har amal activity log'ga yoziladi, token qiymati — yo'q.
  // Javoblar `Cache-Control: no-store` — sir brauzer/proksi keshida qolmasin.
  //
  // ⚠️ TARTIB: statik `markets/tg-token/rotate-all` `markets/:id/...`
  // marshrutlaridan OLDIN e'lon qilinadi.

  @Post('markets/tg-token/rotate-all')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Rotate the Telegram token of EVERY active market in one transaction (SUPERADMIN only)',
    description:
      "Barcha faol (o'chirilmagan) marketlarning market_tg_token'i bitta tranzaksiyada yangilanadi. Tanada aniq tasdiq `{ \"confirm\": \"ROTATE_ALL\" }` shart (aks holda 400). Javobda faqat son (`rotated_count`), tokenlar YO'Q. ⚠️ Shundan keyin har bir market yangi tokenni admin'dan olishi kerak: order-bot'ga qayta ulanish va yangi guruh ulash faqat yangi token bilan; mavjud ulangan guruhlar ishlashda davom etadi.",
  })
  @ApiBody({ type: RotateAllMarketTgTokensRequestDto })
  @ApiOkResponse({ type: RotateAllMarketTgTokensResponseDto })
  @ApiBadRequestResponse({ description: "confirm yo'q yoki 'ROTATE_ALL' emas" })
  @ApiForbiddenResponse({ description: 'SUPERADMIN emas' })
  rotateAllMarketTgTokens(
    @Body() dto: RotateAllMarketTgTokensRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    // 30 s: identity barcha marketlarni bitta tranzaksiyada yangilaydi.
    return this.identityClient
      .send(
        { cmd: 'identity.market.rotate_all_tg_tokens' },
        { confirm: dto.confirm, requester: this.toRequester(req) },
      )
      .pipe(timeout(30000));
  }

  @Get('markets/:id/tg-token')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get a market's Telegram token (SUPERADMIN only)",
    description:
      "Market sahifasidagi Telegram token kartasi uchun. Faqat SUPERADMIN; har ko'rish activity log'ga yoziladi (token qiymati yozilmaydi). Market: role=market, o'chirilmagan; aks holda 404.",
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiOkResponse({ type: MarketTgTokenResponseDto })
  @ApiForbiddenResponse({ description: 'SUPERADMIN emas' })
  @ApiNotFoundResponse({ description: 'Market topilmadi' })
  getMarketTgToken(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    this.assertMarketIdParam(id);
    return this.identityClient
      .send(
        { cmd: 'identity.market.get_tg_token' },
        { id, requester: this.toRequester(req) },
      )
      .pipe(timeout(8000));
  }

  @Post('markets/:id/tg-token/rotate')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Rotate a market's Telegram token (SUPERADMIN only)",
    description:
      "Yangi token server tomonida yaratiladi (tanasi yo'q) va javobda qaytadi; eski token darhol yaroqsiz. Activity log'ga yoziladi (token qiymati yozilmaydi). Market: role=market, o'chirilmagan; aks holda 404.",
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiOkResponse({ type: MarketTgTokenResponseDto })
  @ApiForbiddenResponse({ description: 'SUPERADMIN emas' })
  @ApiNotFoundResponse({ description: 'Market topilmadi' })
  rotateMarketTgToken(@Param('id') id: string, @Req() req: { user: JwtUser }) {
    this.assertMarketIdParam(id);
    return this.identityClient
      .send(
        { cmd: 'identity.market.rotate_tg_token' },
        { id, requester: this.toRequester(req) },
      )
      .pipe(timeout(8000));
  }

  /** Market id — bigint PK; raqam bo'lmagan segment DB'ga bormaydi (404). */
  private assertMarketIdParam(id: string): void {
    if (!/^\d+$/.test(String(id ?? ''))) {
      throw new NotFoundException('Market topilmadi');
    }
  }

  @Patch('markets/:id/add-order')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update market add_order (true/false)' })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketAddOrderRequestDto })
  @ApiOkResponse({ description: 'Market add_order updated' })
  @ApiNotFoundResponse({ description: 'Market not found' })
  updateMarketAddOrder(
    @Param('id') id: string,
    @Body() dto: UpdateMarketAddOrderRequestDto,
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.market.update' },
        {
          id,
          dto: {
            add_order: dto.add_order,
          },
        },
      )
      .pipe(timeout(8000));
  }

  @Patch('markets/:id/cancelled-handover-qr')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // Skan auditi #43 (ega 2026-11-23): QR talabi endi haqiqatan ishlaydi
  // (o'chirilsa topshirish QR'siz) — uni faqat superadmin/admin o'zgartiradi.
  // Ilgari market o'zinikini ham o'zgartira olardi.
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Update whether market cancelled-order handover requires market QR scan',
    description:
      'Sukut — `true` (bekor buyurtma marketga faqat market QR / kodi bilan). `false` — QR so‘ralmaydi ' +
      '(skan yoki qo‘lda topshirish, usul `no_qr`). Faqat SUPERADMIN/ADMIN.',
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketCancelledHandoverQrRequestDto })
  @ApiOkResponse({
    description: 'Market cancelled handover QR policy updated',
  })
  @ApiNotFoundResponse({ description: 'Market not found' })
  updateMarketCancelledHandoverQr(
    @Param('id') id: string,
    @Body() dto: UpdateMarketCancelledHandoverQrRequestDto,
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.market.update' },
        {
          id,
          dto: {
            cancelled_handover_qr_required: dto.cancelled_handover_qr_required,
          },
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * (ysBqD9Nx, EGA QARORI 2026-09-20) Market Telegram guruhi kartasida mijoz
   * ismi/telefoni ko'rinadimi — kod o'zgartirmasdan market darajasida.
   * Market faqat o'zinikini, admin/superadmin — istalganini.
   */
  @Patch('markets/:id/telegram-group-pii')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MARKET)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Telegram guruh kartasida mijoz ismi/telefoni (tg_group_show_customer_pii; sukut true, false — niqoblangan)',
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketTelegramGroupPiiRequestDto })
  @ApiOkResponse({ description: 'Market Telegram group PII policy updated' })
  @ApiNotFoundResponse({ description: 'Market not found' })
  updateMarketTelegramGroupPii(
    @Param('id') id: string,
    @Body() dto: UpdateMarketTelegramGroupPiiRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    this.assertMarketIdParam(id);
    const requesterRoles = (req.user.roles ?? []).map((role) =>
      String(role).toLowerCase(),
    );
    if (
      requesterRoles.includes(RoleEnum.MARKET) &&
      String(req.user.sub) !== id
    ) {
      throw new ForbiddenException(
        "Market faqat o'z Telegram guruhi sozlamasini o'zgartira oladi",
      );
    }
    return this.identityClient
      .send(
        { cmd: 'identity.market.update' },
        {
          id,
          dto: { tg_group_show_customer_pii: dto.tg_group_show_customer_pii },
          requester: this.toRequester(req),
        },
      )
      .pipe(timeout(8000));
  }

  @Patch('markets/:id/expense-proof')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Set the situations in which this market requires file proof for sell/cancel',
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketExpenseProofRequestDto })
  @ApiOkResponse({ description: 'Market expense-proof policy updated' })
  @ApiNotFoundResponse({ description: 'Market not found' })
  updateMarketExpenseProof(
    @Param('id') id: string,
    @Body() dto: UpdateMarketExpenseProofRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    return this.identityClient
      .send(
        { cmd: 'identity.market.update' },
        {
          id,
          dto: {
            expense_proof_conditions: dto.expense_proof_conditions,
          },
          requester: this.toRequester(req),
        },
      )
      .pipe(timeout(8000));
  }

  /**
   * w2bDrE3i — market bo'yicha qo'shimcha xarajatni ochish/yopish va tasdiq
   * talabini boshqarish. Faqat admin/superadmin (identity ham tekshiradi).
   * Sukut: yangi market — yopiq; mavjud marketlar migratsiya 114 da ochiq
   * qoldirilgan (ortga-moslik).
   * `cashbox_debt_enabled` — market kassasi qarzga ishlaydimi (sukut o'chiq,
   * migratsiya 207); finance marketga ortiqcha to'lovda shuni o'qiydi.
   * `problem_phone_enabled` / `problem_phone` (2026-11-12, migratsiya 220) —
   * «Qo'shimcha raqam»: yoqiq bo'lsa chekda «Muammo bo'lsa» o'rniga shu raqam.
   * `sale_confirm_enabled` (2026-12-11, migratsiya 291) — «Tasdiqlangan
   * summa» ko'rinadimi (sukut yoqiq).
   */
  @Patch('admin/markets/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Market sozlamasi: qo'shimcha xarajat (extra_cost_enabled, extra_cost_requires_approval, extra_cost_paid_by_post), kassa qarzi (cashbox_debt_enabled), «Tasdiqlangan summa» (sale_confirm_enabled) va «Qo'shimcha raqam» (problem_phone_enabled, problem_phone)",
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketExtraCostRequestDto })
  @ApiOkResponse({ description: 'Market extra-cost policy updated' })
  @ApiNotFoundResponse({ description: 'Market not found' })
  updateMarketExtraCost(
    @Param('id') id: string,
    @Body() dto: UpdateMarketExtraCostRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    this.assertMarketIdParam(id);
    if (
      dto.extra_cost_enabled === undefined &&
      dto.extra_cost_requires_approval === undefined &&
      dto.extra_cost_paid_by_post === undefined &&
      dto.cashbox_debt_enabled === undefined &&
      dto.sale_confirm_enabled === undefined &&
      dto.problem_phone_enabled === undefined &&
      dto.problem_phone === undefined
    ) {
      throw new BadRequestException(
        'extra_cost_enabled, extra_cost_requires_approval, extra_cost_paid_by_post, cashbox_debt_enabled, sale_confirm_enabled, problem_phone_enabled yoki problem_phone dan kamida bittasi kerak',
      );
    }
    const touchesProblemPhone =
      dto.problem_phone_enabled !== undefined ||
      dto.problem_phone !== undefined;
    return this.identityClient
      .send(
        { cmd: 'identity.market.update' },
        {
          id,
          dto: {
            ...(dto.extra_cost_enabled !== undefined
              ? { extra_cost_enabled: dto.extra_cost_enabled }
              : {}),
            ...(dto.extra_cost_requires_approval !== undefined
              ? {
                  extra_cost_requires_approval:
                    dto.extra_cost_requires_approval,
                }
              : {}),
            ...(dto.extra_cost_paid_by_post !== undefined
              ? { extra_cost_paid_by_post: dto.extra_cost_paid_by_post }
              : {}),
            ...(dto.cashbox_debt_enabled !== undefined
              ? { cashbox_debt_enabled: dto.cashbox_debt_enabled }
              : {}),
            ...(dto.sale_confirm_enabled !== undefined
              ? { sale_confirm_enabled: dto.sale_confirm_enabled }
              : {}),
            ...(dto.problem_phone_enabled !== undefined
              ? { problem_phone_enabled: dto.problem_phone_enabled }
              : {}),
            ...(dto.problem_phone !== undefined
              ? { problem_phone: dto.problem_phone }
              : {}),
          },
          requester: this.toRequester(req),
        },
      )
      .pipe(
        timeout(8000),
        tap(() => {
          if (touchesProblemPhone) {
            this.problemContacts?.forgetMarket(id);
          }
        }),
      );
  }

  /**
   * VRyloH62 — chekdagi operator raqami sozlamasi: majburiylik va doimiy
   * raqam. Market — faqat o'zi; admin/superadmin — istalgan market.
   */
  @Patch('markets/:id/operator-phone')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN, RoleEnum.MARKET)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Market operator raqami sozlamasi (require_operator_phone, default_operator_phone)',
  })
  @ApiParam({ name: 'id', description: 'Market user ID' })
  @ApiBody({ type: UpdateMarketOperatorPhoneRequestDto })
  @ApiOkResponse({ description: 'Market operator phone policy updated' })
  @ApiNotFoundResponse({ description: 'Market not found' })
  updateMarketOperatorPhone(
    @Param('id') id: string,
    @Body() dto: UpdateMarketOperatorPhoneRequestDto,
    @Req() req: { user: JwtUser },
  ) {
    this.assertMarketIdParam(id);
    const roles = (req.user.roles ?? []).map((role) =>
      String(role).toLowerCase(),
    );
    if (
      roles.includes(RoleEnum.MARKET) &&
      !roles.includes(RoleEnum.SUPERADMIN) &&
      !roles.includes(RoleEnum.ADMIN) &&
      String(req.user.sub) !== id
    ) {
      throw new ForbiddenException(
        "Market faqat o'z operator raqami sozlamasini o'zgartira oladi",
      );
    }
    if (
      dto.require_operator_phone === undefined &&
      dto.default_operator_phone === undefined
    ) {
      throw new BadRequestException(
        'require_operator_phone yoki default_operator_phone dan kamida bittasi kerak',
      );
    }
    return this.identityClient
      .send(
        { cmd: 'identity.market.update' },
        {
          id,
          dto: {
            ...(dto.require_operator_phone !== undefined
              ? { require_operator_phone: dto.require_operator_phone }
              : {}),
            ...(dto.default_operator_phone !== undefined
              ? { default_operator_phone: dto.default_operator_phone }
              : {}),
          },
          requester: this.toRequester(req),
        },
      )
      .pipe(timeout(8000));
  }
}
