import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { lastValueFrom, timeout } from 'rxjs';
import {
  ActivityLogService,
  BranchType,
  BranchUserRole,
  HQ_LEFTOVER_REASONS,
  Order_status,
  Post_status,
  formatOrderNumber,
} from '@app/common';
import { errorRes, successRes } from '../../../../libs/common/helpers/response';
import { Branch } from '../entities/branch.entity';
import { BranchUser } from '../entities/branch-user.entity';
import { BranchServiceService } from '../branch-service.service';

/**
 * BOSH OFIS QOLDIG'I FILIAL QABULIDA (Trello ZQ5cb1KC, TC8).
 *
 * Bosh ofis pochtani jo'natganda ba'zi posilka skanerlanmay HQ'da qoldirildi
 * (`post_left_behind`), lekin u aslida qopda filialga yetib keldi. Filial
 * xodimi uni skanerlaganda oddiy skan 403 `order_not_in_your_branch` beradi —
 * bu servis faqat SHUNDAY buyurtma uchun cheklangan javob beradi:
 *
 *  - `lookup`: «Bosh ofisda skanerlanmay qolgan (Pochta №…)», buyurtma
 *    viloyati va shu filial qabul qila oladimi (`can_receive`);
 *  - `receive` (faqat filial MENEJERI, viloyat mos): HQ pochtasidan shu
 *    filialga jo'natiladi (umumiy `dispatchPostToBranch`, barcha tekshiruvlari
 *    bilan) va darhol shu filialda qabul qilinadi; tarixga «Bosh ofis
 *    skanerlamagan».
 *
 * Qoldiq bo'lmagan buyurtma (boshqa filialniki, o'chirilgan, HQ'da oddiy
 * turgan) — 404 `hq_leftover_not_found`, hech qanday ma'lumotsiz.
 */

const RPC_TIMEOUT_MS = 15_000;

/** QR token: bo'sh joysiz, `/` siz, 256 belgigacha (aniq moslik bilan qidiriladi). */
const TOKEN_PATTERN = /^[^\s/]{1,256}$/;

type Requester = {
  id?: string;
  roles?: string[];
  branch_id?: string | null;
};

type LeftBehindInfo = {
  order_id?: string;
  reason?: string | null;
  reason_label?: string | null;
  note?: string | null;
  first_left_at?: string | null;
  post_id?: string | null;
};

type Resolved = {
  orderId: string;
  hqBranchId: string;
  postId: string;
  leftBehind: LeftBehindInfo;
  branch: Branch;
  isManager: boolean;
  region: { id: string | null; name: string | null };
  regionMatch: boolean;
};

const canonicalId = (value: unknown): string => {
  const text =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return /^\d+$/.test(text) ? BigInt(text).toString() : '';
};

const positiveId = (value: unknown): string | null => {
  const id = canonicalId(value);
  return id && id !== '0' ? id : null;
};

const notFound = (): never => {
  throw new RpcException(
    errorRes(
      "Bu buyurtma Bosh ofisda qoldirilganlar orasida yo'q — oddiy qabul tartibida tekshiring",
      404,
      { reason: HQ_LEFTOVER_REASONS.NOT_FOUND },
    ),
  );
};

@Injectable()
export class HqLeftoverService {
  private readonly logger = new Logger(HqLeftoverService.name);

  constructor(
    @InjectRepository(Branch) private readonly branchRepo: Repository<Branch>,
    @InjectRepository(BranchUser)
    private readonly branchUserRepo: Repository<BranchUser>,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    private readonly branchService: BranchServiceService,
    private readonly activityLog: ActivityLogService,
  ) {}

  /**
   * TC7: bosh sahifadagi «Bosh ofisda qolib ketganlar» soni — superadmin,
   * admin va Bosh ofis REGISTRATORI. Boshqalarga 403 (filial xodimi HQ
   * sonini ko'rmaydi).
   */
  async summary(requester?: Requester) {
    const hq = await this.branchRepo.findOne({
      where: { type: BranchType.HQ, isDeleted: false },
      select: ['id'],
    });
    const hqBranchId = positiveId(hq?.id);
    if (!hqBranchId) {
      throw new RpcException(errorRes('Bosh ofis topilmadi', 503));
    }
    const roles = (requester?.roles ?? []).map((role) =>
      String(role).toLowerCase(),
    );
    const privileged = roles.includes('superadmin') || roles.includes('admin');
    if (!privileged) {
      const userId = positiveId(requester?.id);
      const isHqRegistrator =
        Boolean(userId) &&
        roles.includes('registrator') &&
        Boolean(
          await this.branchUserRepo.findOne({
            where: {
              user_id: userId as string,
              branch_id: hqBranchId,
              role: BranchUserRole.REGISTRATOR,
              isDeleted: false,
            },
            select: ['id'],
          }),
        );
      if (!isHqRegistrator) {
        throw new RpcException(
          errorRes(
            "Bosh ofis qoldiqlarini faqat superadmin va Bosh ofis registratori ko'radi",
            403,
          ),
        );
      }
    }
    const res = await this.send<{ data?: Record<string, unknown> }>(
      this.orderClient,
      'order.post_left_behind.summary',
      { hq_branch_id: hqBranchId },
    );
    const data = res?.data ?? {};
    const count = Number(data.count);
    const postsCount = Number(data.posts_count);
    return successRes(
      {
        count: Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0,
        posts_count:
          Number.isFinite(postsCount) && postsCount > 0
            ? Math.trunc(postsCount)
            : 0,
        oldest_left_at:
          typeof data.oldest_left_at === 'string' ? data.oldest_left_at : null,
      },
      200,
      'Bosh ofisda qolib ketganlar',
    );
  }

  async lookup(tokenInput: unknown, requester?: Requester) {
    const resolved = await this.resolve(tokenInput, requester);
    return successRes(this.view(resolved), 200, 'Bosh ofisda skanerlanmay qolgan');
  }

  async receive(tokenInput: unknown, requester?: Requester) {
    const resolved = await this.resolve(tokenInput, requester);
    if (!resolved.regionMatch) {
      throw new RpcException(
        errorRes(
          `Bu buyurtma ${resolved.region.name ?? 'boshqa viloyat'}ga tegishli — bu filial qabul qila olmaydi`,
          409,
          {
            reason: HQ_LEFTOVER_REASONS.OTHER_REGION,
            details: this.view(resolved),
          },
        ),
      );
    }
    if (!resolved.isManager) {
      throw new RpcException(
        errorRes(
          'Bosh ofis qoldig\'ini faqat filial menejeri qabul qila oladi',
          403,
          {
            reason: HQ_LEFTOVER_REASONS.MANAGER_ONLY,
            details: this.view(resolved),
          },
        ),
      );
    }

    const branchId = String(resolved.branch.id);
    const actor = {
      id: String(requester?.id ?? ''),
      roles: requester?.roles ?? [],
      branch_id: branchId,
    };
    // 1) HQ pochtasidan shu filialga — umumiy jo'natish (viloyat, xizmat
    //    viloyati, holat, kuryer va takror tekshiruvlari shu yerda).
    const dispatch = (await this.branchService.dispatchPostToBranch(
      resolved.hqBranchId,
      resolved.postId,
      branchId,
      [resolved.orderId],
      actor,
      undefined,
      { trustedSource: true },
    )) as {
      data?: {
        moved_order_ids?: string[];
        destination_post_ids?: string[];
      };
    };
    const moved = (dispatch?.data?.moved_order_ids ?? []).map(canonicalId);
    const destinationPostId =
      positiveId(dispatch?.data?.destination_post_ids?.[0]) ?? null;

    // 2) Tarix: «Bosh ofis skanerlamagan» (holat o'zgarmaydi).
    if (moved.includes(resolved.orderId)) {
      await this.annotate(resolved, actor);
    }

    // 3) Shu filialda darhol qabul (menejer — manzil filial menejeri).
    let received = false;
    let receiveMessage: string | null = null;
    if (destinationPostId) {
      try {
        await this.send(this.logisticsClient, 'logistics.post.receive', {
          id: destinationPostId,
          dto: { order_ids: [resolved.orderId], scan: true },
          requester: actor,
        });
        received = true;
      } catch (error) {
        receiveMessage = this.errorMessage(error);
        this.logger.warn(
          `HQ qoldig'i #${resolved.orderId}: jo'natildi, qabul yozilmadi (pochta #${destinationPostId}): ${receiveMessage}`,
        );
      }
    }

    await this.activityLog
      .log({
        entity_type: 'Order',
        entity_id: resolved.orderId,
        action: 'branch.hq_leftover_receive',
        metadata: {
          hq_post_id: resolved.postId,
          branch_id: branchId,
          destination_post_id: destinationPostId,
          received,
        },
        user_id: actor.id || null,
        user_role: actor.roles.length ? actor.roles.join(',') : null,
      })
      .catch(() => undefined);

    return successRes(
      {
        ...this.view(resolved),
        destination_post_id: destinationPostId,
        received,
        receive_error: receiveMessage,
      },
      200,
      received
        ? 'Buyurtma filialga qabul qilindi'
        : "Buyurtma filialga jo'natildi — kiruvchi pochtadan qabul qiling",
    );
  }

  /** Mijozga ko'rsatiladigan cheklangan ma'lumot (PII yo'q). */
  private view(resolved: Resolved) {
    return {
      order_id: resolved.orderId,
      order_number: formatOrderNumber(resolved.orderId),
      hq_post_id: resolved.postId,
      left_behind: {
        reason: resolved.leftBehind.reason ?? null,
        reason_label: resolved.leftBehind.reason_label ?? null,
        first_left_at: resolved.leftBehind.first_left_at ?? null,
      },
      region: resolved.region,
      branch: { id: String(resolved.branch.id), name: resolved.branch.name },
      region_match: resolved.regionMatch,
      can_receive: resolved.regionMatch && resolved.isManager,
    };
  }

  private async resolve(
    tokenInput: unknown,
    requester?: Requester,
  ): Promise<Resolved> {
    const token = typeof tokenInput === 'string' ? tokenInput.trim() : '';
    if (!TOKEN_PATTERN.test(token)) {
      throw new RpcException(errorRes("QR kod noto'g'ri", 400));
    }
    const { branch, isManager } = await this.requesterBranch(requester);

    const hq = await this.branchRepo.findOne({
      where: { type: BranchType.HQ, isDeleted: false },
      select: ['id'],
    });
    const hqBranchId = positiveId(hq?.id);
    if (!hqBranchId) {
      throw new RpcException(errorRes('Bosh ofis topilmadi', 503));
    }

    let order: Record<string, unknown> | null = null;
    try {
      const res = await this.send<{ data?: Record<string, unknown> }>(
        this.orderClient,
        'order.find_by_qr',
        { token },
      );
      order = res?.data ?? null;
    } catch (error) {
      if (this.errorStatus(error) === 404) notFound();
      throw error;
    }
    const orderId = positiveId(order?.id);
    if (
      !order ||
      !orderId ||
      order.isDeleted === true ||
      order.is_deleted === true ||
      canonicalId(order.branch_id) !== hqBranchId ||
      String((order.status ?? '') as string).toLowerCase() !==
        Order_status.RECEIVED
    ) {
      notFound();
    }
    const postId = positiveId(order?.post_id);
    if (!postId) notFound();

    // Qoldiq qoidasi order-service'da (oxirgi haqiqiy holatdan keyingi
    // `post_left_behind`) — HQ'da oddiy turgan buyurtma bu yo'ldan olinmaydi.
    const leftRes = await this.send<{ data?: LeftBehindInfo[] }>(
      this.orderClient,
      'order.post_left_behind.find',
      { order_ids: [orderId] },
    );
    const leftBehind = (leftRes?.data ?? []).find(
      (row) => canonicalId(row?.order_id) === orderId,
    );
    if (!leftBehind) notFound();

    const postRes = await this.send<{ data?: Array<Record<string, unknown>> }>(
      this.logisticsClient,
      'logistics.post.find_by_ids',
      { ids: [postId] },
    );
    const post = (postRes?.data ?? []).find(
      (row) => canonicalId(row?.id) === postId,
    );
    if (
      !post ||
      String((post.status ?? '') as string).toLowerCase() !== Post_status.NEW
    ) {
      notFound();
    }
    const regionId = positiveId(post?.region_id);
    const region = {
      id: regionId,
      name: regionId ? await this.regionName(regionId) : null,
    };
    const branchRegionId = positiveId(branch.region_id);

    return {
      orderId: orderId as string,
      hqBranchId,
      postId: postId as string,
      leftBehind: leftBehind as LeftBehindInfo,
      branch,
      isManager,
      region,
      regionMatch: Boolean(regionId && branchRegionId === regionId),
    };
  }

  /**
   * So'rovchining filiali: Bosh ofis bo'lmagan faol filialga MENEJER yoki
   * REGISTRATOR bo'lib biriktirilgan. JWT `branch_id` bo'lsa — aynan shu
   * filial (biriktiruvi bo'lishi shart).
   */
  private async requesterBranch(
    requester?: Requester,
  ): Promise<{ branch: Branch; isManager: boolean }> {
    const userId = positiveId(requester?.id);
    if (!userId) {
      throw new RpcException(errorRes('Requester aniqlanmadi', 403));
    }
    const assignments = await this.branchUserRepo.find({
      where: { user_id: userId, isDeleted: false },
      select: ['branch_id', 'role'],
    });
    const staff = assignments.filter((row) =>
      [BranchUserRole.MANAGER, BranchUserRole.REGISTRATOR].includes(
        String(row.role ?? '').toUpperCase() as BranchUserRole,
      ),
    );
    const wanted = positiveId(requester?.branch_id);
    const candidates = wanted
      ? staff.filter((row) => canonicalId(row.branch_id) === wanted)
      : staff;
    const branchIds = Array.from(
      new Set(candidates.map((row) => canonicalId(row.branch_id))),
    ).filter(Boolean);
    const branches = branchIds.length
      ? await this.branchRepo.find({
          where: branchIds.map((id) => ({ id, isDeleted: false })),
        })
      : [];
    const branch = branches.find((row) => row.type !== BranchType.HQ);
    if (!branch) {
      throw new RpcException(
        errorRes('Bu amal faqat filial xodimi uchun', 403),
      );
    }
    const isManager = candidates.some(
      (row) =>
        canonicalId(row.branch_id) === canonicalId(branch.id) &&
        String(row.role ?? '').toUpperCase() === BranchUserRole.MANAGER,
    );
    return { branch, isManager };
  }

  private async regionName(regionId: string): Promise<string | null> {
    try {
      const res = await this.send<{ data?: Array<Record<string, unknown>> }>(
        this.logisticsClient,
        'logistics.region.find_by_ids',
        { ids: [regionId] },
      );
      const row = (res?.data ?? []).find(
        (item) => canonicalId(item?.id) === regionId,
      );
      const name = typeof row?.name === 'string' ? row.name.trim() : '';
      return name || null;
    } catch {
      return null;
    }
  }

  private async annotate(resolved: Resolved, actor: Requester): Promise<void> {
    try {
      await this.send(this.orderClient, 'order.post_dispatch.annotate', {
        post_id: resolved.postId,
        destination: { kind: 'branch', id: String(resolved.branch.id) },
        requester: { id: actor.id, roles: actor.roles },
        hq_unscanned_received: {
          order_ids: [resolved.orderId],
          branch_name: resolved.branch.name,
        },
      });
    } catch (error) {
      this.logger.warn(
        `HQ qoldig'i #${resolved.orderId}: tarix yozilmadi: ${this.errorMessage(error)}`,
      );
    }
  }

  private send<T>(
    client: ClientProxy,
    cmd: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    return lastValueFrom(
      client.send<T>({ cmd }, payload).pipe(timeout(RPC_TIMEOUT_MS)),
    );
  }

  private errorSource(error: unknown): Record<string, unknown> | null {
    const source: unknown =
      error instanceof RpcException ? error.getError() : error;
    return source && typeof source === 'object'
      ? (source as Record<string, unknown>)
      : null;
  }

  private errorStatus(error: unknown): number | null {
    const source = this.errorSource(error);
    const status = Number(source?.statusCode ?? source?.status);
    return Number.isInteger(status) ? status : null;
  }

  private errorMessage(error: unknown): string {
    const message = this.errorSource(error)?.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
    if (Array.isArray(message)) return message.map(String).join('. ');
    return error instanceof Error ? error.message : 'Xizmat javob bermadi';
  }
}
