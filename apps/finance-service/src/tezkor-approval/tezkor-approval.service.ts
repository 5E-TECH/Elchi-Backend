import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DataSource, EntityManager, FindOptionsWhere } from 'typeorm';
import {
  ActivityAction,
  ActivityDescribeUz,
  ActivityLogService,
  TEZKOR_APPROVAL_APPROVER_ROLES,
  TEZKOR_APPROVAL_ERROR_CODES as CODES,
  TEZKOR_APPROVAL_PAGE_LIMIT_DEFAULT,
  TEZKOR_APPROVAL_PAGE_LIMIT_MAX,
  TEZKOR_APPROVAL_PAYLOAD_MAX_BYTES,
  TEZKOR_APPROVAL_REASON_MAX,
  TEZKOR_APPROVAL_REASON_MIN,
  isTezkorApprovalKind,
  isTezkorApprovalStatus,
  type TezkorApprovalCreateInput,
  type TezkorApprovalStatus,
  type TezkorApprovalView,
  type TezkorRequester,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { ApprovalRequest } from '../entities/approval-request.entity';
import { TezkorApprovalExecutors } from './tezkor-approval.executors';

const ID_RE = /^\d{1,19}$/;
const ENTITY_TYPE_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ENTITY_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** activity_logs.entity_type — tasdiq so'rovi qatorlari. */
export const TEZKOR_APPROVAL_AUDIT_ENTITY = 'TezkorApproval';

interface DecisionInput {
  id?: unknown;
  reason?: unknown;
  requester?: TezkorRequester;
}

export interface TezkorApprovalListInput {
  status?: unknown;
  kind?: unknown;
  entity_type?: unknown;
  entity_id?: unknown;
  requested_by?: unknown;
  page?: unknown;
  limit?: unknown;
}

function fail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const iso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

export function toTezkorApprovalView(row: ApprovalRequest): TezkorApprovalView {
  return {
    id: String(row.id),
    kind: row.kind,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    payload: isPlainObject(row.payload) ? row.payload : {},
    reason: row.reason,
    status: row.status,
    requested_by: String(row.requested_by),
    requested_at: iso(row.requested_at) ?? '',
    approved_by: row.approved_by === null ? null : String(row.approved_by),
    approved_at: iso(row.approved_at),
    reject_reason: row.reject_reason ?? null,
    decided_by: row.decided_by === null ? null : String(row.decided_by),
    decided_at: iso(row.decided_at),
  };
}

/**
 * Elchi Tezkor (BE-01) — UMUMIY 2 BOSQICHLI TASDIQ (TZ v0.2 3.1).
 *
 * Qoidalar (hammasi `pending` qator QULFI ostida, bitta tranzaksiyada):
 *   - yaratish: sabab majburiy (3–1000 belgi); tur uchun bajaruvchi ulangan
 *     bo'lishi shart (`APPROVAL_KIND_NOT_SUPPORTED`); `single_pending` —
 *     shu obyektga ochiq so'rov bo'lsa 409 `APPROVAL_PENDING_EXISTS`
 *     (advisory lock — parallel yaratish ham ikkinchisini to'xtatadi);
 *   - tasdiqlash / rad etish: so'rovchi o'zi — 403 `APPROVAL_SAME_USER`
 *     (DB CHECK ham bor); tur bo'yicha ruxsat etilgan rol
 *     (`TEZKOR_APPROVAL_APPROVER_ROLES`) — aks holda 403
 *     `APPROVAL_ROLE_FORBIDDEN`; faqat `pending` — aks holda 409
 *     `APPROVAL_NOT_PENDING` (`status`);
 *   - bekor qilish: faqat so'rovchi (403 `APPROVAL_NOT_REQUESTER`), faqat
 *     `pending`;
 *   - IDEMPOTENT: o'sha xodim takror tasdiqlasa / rad etsa / bekor qilsa —
 *     o'sha natija (`idempotent: true`), hech narsa qayta yozilmaydi va
 *     bajaruvchi ikkinchi marta ishlamaydi;
 *   - tasdiqda tur bajaruvchisi (`TezkorApprovalExecutors`) SHU
 *     tranzaksiyada ishga tushadi;
 *   - har o'tish `activity_logs` ga shu tranzaksiyada yoziladi
 *     (`logWithin`): audit yozilmasa o'tish ham bo'lmaydi.
 */
@Injectable()
export class TezkorApprovalService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activityLog: ActivityLogService,
    private readonly executors: TezkorApprovalExecutors,
  ) {}

  async create(input: TezkorApprovalCreateInput) {
    const actor = this.requireRequester(input?.requester);
    const kind = input?.kind;
    if (!isTezkorApprovalKind(kind)) {
      fail(400, "Tasdiq turi (kind) noto'g'ri");
    }
    if (!this.executors.supports(kind)) {
      fail(
        400,
        `«${kind}» turidagi tasdiq hali ulanmagan — so'rov yaratilmadi`,
        { code: CODES.KIND_NOT_SUPPORTED },
      );
    }
    const entityType = text(input?.entity_type);
    if (!ENTITY_TYPE_RE.test(entityType)) {
      fail(400, "entity_type noto'g'ri");
    }
    const entityId = text(input?.entity_id);
    if (!ENTITY_ID_RE.test(entityId)) {
      fail(400, "entity_id noto'g'ri");
    }
    const payload = input?.payload === undefined ? {} : input.payload;
    if (!isPlainObject(payload)) {
      fail(400, "payload obyekt bo'lishi kerak");
    }
    if (
      Buffer.byteLength(JSON.stringify(payload), 'utf8') >
      TEZKOR_APPROVAL_PAYLOAD_MAX_BYTES
    ) {
      fail(400, 'payload juda katta');
    }
    const reason = this.requireReason(input?.reason, 'Sabab');
    const singlePending = input?.single_pending === true;

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ApprovalRequest);
      if (singlePending) {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `tezkor_approval:${kind}:${entityType}:${entityId}`,
        ]);
        const open = await repo.findOne({
          where: {
            kind,
            entity_type: entityType,
            entity_id: entityId,
            status: 'pending',
          },
          order: { id: 'DESC' },
        });
        if (open) {
          fail(
            409,
            `Bu obyekt uchun tasdiq kutayotgan so'rov bor (#${String(open.id)}) — avval uni tasdiqlang, rad eting yoki bekor qiling`,
            { code: CODES.PENDING_EXISTS, approval_id: String(open.id) },
          );
        }
      }
      const saved = await repo.save(
        repo.create({
          kind,
          entity_type: entityType,
          entity_id: entityId,
          payload,
          reason,
          status: 'pending',
          requested_by: actor.id,
          approved_by: null,
          approved_at: null,
          reject_reason: null,
          decided_by: null,
          decided_at: null,
        }),
      );
      await this.audit(manager, saved, actor, ActivityAction.CREATED, null);
      return successRes(
        toTezkorApprovalView(saved),
        201,
        "Tasdiq so'rovi yaratildi",
      );
    });
  }

  async list(input: TezkorApprovalListInput = {}) {
    const where: FindOptionsWhere<ApprovalRequest> = {};
    if (input.status !== undefined && input.status !== '') {
      if (!isTezkorApprovalStatus(input.status)) {
        fail(400, "status noto'g'ri");
      }
      where.status = input.status;
    }
    if (input.kind !== undefined && input.kind !== '') {
      if (!isTezkorApprovalKind(input.kind)) {
        fail(400, "kind noto'g'ri");
      }
      where.kind = input.kind;
    }
    const entityType = text(input.entity_type);
    if (entityType) {
      if (!ENTITY_TYPE_RE.test(entityType)) fail(400, "entity_type noto'g'ri");
      where.entity_type = entityType;
    }
    const entityId = text(input.entity_id);
    if (entityId) {
      if (!ENTITY_ID_RE.test(entityId)) fail(400, "entity_id noto'g'ri");
      where.entity_id = entityId;
    }
    const requestedBy = text(input.requested_by);
    if (requestedBy) {
      if (!ID_RE.test(requestedBy)) fail(400, "requested_by noto'g'ri");
      where.requested_by = requestedBy;
    }
    const page = Math.max(1, Math.floor(Number(input.page)) || 1);
    const rawLimit = Math.floor(Number(input.limit));
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, TEZKOR_APPROVAL_PAGE_LIMIT_MAX)
        : TEZKOR_APPROVAL_PAGE_LIMIT_DEFAULT;

    const [rows, total] = await this.dataSource
      .getRepository(ApprovalRequest)
      .findAndCount({
        where,
        order: { id: 'DESC' },
        skip: (page - 1) * limit,
        take: limit,
      });
    return successRes(
      {
        items: rows.map(toTezkorApprovalView),
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      200,
      "Tasdiq so'rovlari",
    );
  }

  async get(input: { id?: unknown }) {
    const id = this.requireId(input?.id);
    const row = await this.dataSource
      .getRepository(ApprovalRequest)
      .findOne({ where: { id } });
    if (!row) this.notFound();
    return successRes(toTezkorApprovalView(row), 200, "Tasdiq so'rovi");
  }

  async approve(input: DecisionInput) {
    const actor = this.requireRequester(input?.requester);
    const id = this.requireId(input?.id);
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ApprovalRequest);
      const row = await this.lockRow(manager, id);
      if (row.status === 'approved' && String(row.approved_by) === actor.id) {
        return successRes(
          { ...toTezkorApprovalView(row), idempotent: true },
          200,
          "So'rov allaqachon tasdiqlangan",
        );
      }
      this.assertPending(row);
      this.assertNotRequester(
        row,
        actor,
        "O'z so'rovingizni tasdiqlay olmaysiz — uni boshqa xodim tasdiqlashi kerak",
      );
      this.assertApproverRole(row, actor);

      const now = new Date();
      row.status = 'approved';
      row.approved_by = actor.id;
      row.approved_at = now;
      row.decided_by = actor.id;
      row.decided_at = now;
      const saved = await repo.save(row);
      await this.executors.execute(saved, manager);
      await this.audit(
        manager,
        saved,
        actor,
        ActivityAction.STATUS_CHANGE,
        'pending',
      );
      return successRes(toTezkorApprovalView(saved), 200, "So'rov tasdiqlandi");
    });
  }

  async reject(input: DecisionInput) {
    const actor = this.requireRequester(input?.requester);
    const id = this.requireId(input?.id);
    const reason = this.requireReason(input?.reason, 'Rad etish sababi');
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ApprovalRequest);
      const row = await this.lockRow(manager, id);
      if (row.status === 'rejected' && String(row.decided_by) === actor.id) {
        return successRes(
          { ...toTezkorApprovalView(row), idempotent: true },
          200,
          "So'rov allaqachon rad etilgan",
        );
      }
      this.assertPending(row);
      this.assertNotRequester(
        row,
        actor,
        "O'z so'rovingizni rad eta olmaysiz — kerak bo'lmasa bekor qiling",
      );
      this.assertApproverRole(row, actor);

      row.status = 'rejected';
      row.reject_reason = reason;
      row.decided_by = actor.id;
      row.decided_at = new Date();
      const saved = await repo.save(row);
      await this.executors.release(saved, manager);
      await this.audit(
        manager,
        saved,
        actor,
        ActivityAction.STATUS_CHANGE,
        'pending',
      );
      return successRes(toTezkorApprovalView(saved), 200, "So'rov rad etildi");
    });
  }

  async cancel(input: DecisionInput) {
    const actor = this.requireRequester(input?.requester);
    const id = this.requireId(input?.id);
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ApprovalRequest);
      const row = await this.lockRow(manager, id);
      if (String(row.requested_by) !== actor.id) {
        fail(403, "So'rovni faqat uni yaratgan xodim bekor qila oladi", {
          code: CODES.NOT_REQUESTER,
        });
      }
      if (row.status === 'cancelled') {
        return successRes(
          { ...toTezkorApprovalView(row), idempotent: true },
          200,
          "So'rov allaqachon bekor qilingan",
        );
      }
      this.assertPending(row);

      row.status = 'cancelled';
      row.decided_by = actor.id;
      row.decided_at = new Date();
      const saved = await repo.save(row);
      await this.executors.release(saved, manager);
      await this.audit(
        manager,
        saved,
        actor,
        ActivityAction.STATUS_CHANGE,
        'pending',
      );
      return successRes(
        toTezkorApprovalView(saved),
        200,
        "So'rov bekor qilindi",
      );
    });
  }

  // ─── Yordamchilar ───

  private async lockRow(
    manager: EntityManager,
    id: string,
  ): Promise<ApprovalRequest> {
    const row = await manager.getRepository(ApprovalRequest).findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!row) this.notFound();
    return row;
  }

  private assertPending(row: ApprovalRequest): void {
    if (row.status !== 'pending') {
      fail(
        409,
        `So'rov allaqachon yakunlangan (${STATUS_UZ[row.status] ?? row.status}) — o'zgartirib bo'lmaydi`,
        { code: CODES.NOT_PENDING, status: row.status },
      );
    }
  }

  private assertNotRequester(
    row: ApprovalRequest,
    actor: TezkorRequester,
    message: string,
  ): void {
    if (String(row.requested_by) === actor.id) {
      fail(403, message, { code: CODES.SAME_USER });
    }
  }

  private assertApproverRole(
    row: ApprovalRequest,
    actor: TezkorRequester,
  ): void {
    const allowed: readonly string[] =
      TEZKOR_APPROVAL_APPROVER_ROLES[row.kind] ?? [];
    if (!actor.roles.some((role) => allowed.includes(role))) {
      fail(
        403,
        "Bu turdagi so'rov bo'yicha qaror qabul qilish huquqingiz yo'q",
        {
          code: CODES.ROLE_FORBIDDEN,
        },
      );
    }
  }

  private requireRequester(requester: unknown): TezkorRequester {
    const raw = (requester ?? {}) as { id?: unknown; roles?: unknown };
    const id = text(raw.id);
    if (!ID_RE.test(id)) {
      fail(403, "So'rovchi aniqlanmadi");
    }
    const roles = Array.isArray(raw.roles)
      ? raw.roles
          .map((role) => text(role).toLowerCase())
          .filter((role) => role.length > 0)
      : [];
    return { id, roles };
  }

  private requireId(value: unknown): string {
    const id = text(value);
    if (!ID_RE.test(id)) this.notFound();
    return id;
  }

  private requireReason(value: unknown, label: string): string {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < TEZKOR_APPROVAL_REASON_MIN) {
      fail(
        400,
        `${label} majburiy (kamida ${TEZKOR_APPROVAL_REASON_MIN} ta belgi)`,
      );
    }
    if (reason.length > TEZKOR_APPROVAL_REASON_MAX) {
      fail(400, `${label} ${TEZKOR_APPROVAL_REASON_MAX} ta belgidan oshmasin`);
    }
    return reason;
  }

  private notFound(): never {
    fail(404, "Tasdiq so'rovi topilmadi", { code: CODES.NOT_FOUND });
  }

  private async audit(
    manager: EntityManager,
    row: ApprovalRequest,
    actor: TezkorRequester,
    action: string,
    previousStatus: TezkorApprovalStatus | null,
  ): Promise<void> {
    await this.activityLog.logWithin(manager, {
      entity_type: TEZKOR_APPROVAL_AUDIT_ENTITY,
      entity_id: String(row.id),
      action,
      old_value: previousStatus ? { status: previousStatus } : null,
      new_value: {
        status: row.status,
        kind: row.kind,
        entity_type: row.entity_type,
        entity_id: row.entity_id,
        reason: row.reason,
        requested_by: String(row.requested_by),
        ...(row.approved_by ? { approved_by: String(row.approved_by) } : {}),
        ...(row.reject_reason ? { reject_reason: row.reject_reason } : {}),
      },
      user_id: actor.id,
      metadata: {
        kind: row.kind,
        entity_type: row.entity_type,
        entity_id: row.entity_id,
      },
      description: ActivityDescribeUz.tezkorApprovalChanged(
        row.id,
        row.kind,
        row.status,
      ),
    });
  }
}

const STATUS_UZ: Readonly<Record<string, string>> = {
  pending: 'kutilmoqda',
  approved: 'tasdiqlangan',
  rejected: 'rad etilgan',
  cancelled: 'bekor qilingan',
};
