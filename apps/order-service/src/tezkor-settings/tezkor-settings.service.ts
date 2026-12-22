import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { TimeoutError } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  ActivityAction,
  ActivityDescribeUz,
  ActivityLogService,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_SETTINGS_DEFAULTS,
  TEZKOR_SETTINGS_ENTITY_TYPE,
  TEZKOR_SETTINGS_ERROR_CODES as CODES,
  TEZKOR_SETTINGS_GROUPS,
  TEZKOR_SETTINGS_VERSIONS_LIMIT_DEFAULT,
  TEZKOR_SETTINGS_VERSIONS_LIMIT_MAX,
  checkTezkorSettingsPayload,
  isTezkorSettingsGroup,
  rmqSend,
  type TezkorRequester,
  type TezkorSettingsApplyInput,
  type TezkorSettingsGroup,
  type TezkorSettingsView,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { TezkorSettings } from '../entities/tezkor-settings.entity';

const ID_RE = /^\d{1,19}$/;
/** activity_logs.entity_type — sozlama versiyasi qatorlari. */
export const TEZKOR_SETTINGS_AUDIT_ENTITY = 'TezkorSettings';
/**
 * finance `approval.create` — yaratish idempotent emas: qayta yuborilmaydi.
 * Gateway kutishidan (`RMQ_GATEWAY_TIMEOUT`, 8 s) qisqa — aniq 503 chiqsin.
 */
const FINANCE_CREATE_TIMEOUT_MS = 6_000;

export interface TezkorSettingsProposeInput {
  group?: unknown;
  payload?: unknown;
  reason?: unknown;
  requester?: TezkorRequester;
}

function fail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

const iso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const idText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

export function toTezkorSettingsView(row: TezkorSettings): TezkorSettingsView {
  return {
    group: row.group,
    version: Number(row.version),
    payload: row.payload && typeof row.payload === 'object' ? row.payload : {},
    effective_from: iso(row.effective_from),
    approval_id: row.approval_id === null ? null : String(row.approval_id),
    created_by: row.created_by === null ? null : String(row.created_by),
    created_at: iso(row.created_at),
    is_active: row.is_active === true,
    is_default: false,
  };
}

/** Qatori yo'q guruh — kod sukuti (`TEZKOR_SETTINGS_DEFAULTS`). */
export function defaultTezkorSettingsView(
  group: TezkorSettingsGroup,
): TezkorSettingsView {
  return {
    group,
    version: 0,
    payload: { ...TEZKOR_SETTINGS_DEFAULTS[group] },
    effective_from: null,
    approval_id: null,
    created_by: null,
    created_at: null,
    is_active: true,
    is_default: true,
  };
}

/**
 * Elchi Tezkor (BE-01) — deploy'siz sozlamalar (`order_schema.tezkor_settings`).
 *
 *   - `list` / `get` — faol qiymat (yo'q bo'lsa sukut, `is_default: true`)
 *     va versiyalar tarixi;
 *   - `propose` — guruh va qiymatni tekshiradi, finance'da
 *     `approval_request(kind = settings_change, single_pending)` yaratadi.
 *     Sozlama HALI O'ZGARMAYDI;
 *   - `apply` — FAQAT finance outbox (tasdiqdan keyin): guruh qulfi ostida
 *     eski faol qator `is_active = false`, yangi versiya (`max + 1`) faol,
 *     `effective_from` = tasdiq vaqti. `approval_id` bo'yicha IDEMPOTENT
 *     (outbox qayta yuborsa — o'sha qator qaytadi, yangi versiya yo'q).
 *
 * Bu — `settings_change` bajaruvchisining qabul tomoni va keyingi turlar
 * (tarif, darajalar …) uchun namuna: tasdiq → outbox → idempotent qo'llash.
 */
@Injectable()
export class TezkorSettingsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activityLog: ActivityLogService,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
  ) {}

  async list() {
    const rows = await this.dataSource
      .getRepository(TezkorSettings)
      .find({ where: { is_active: true } });
    const byGroup = new Map(rows.map((row) => [row.group, row]));
    const items = TEZKOR_SETTINGS_GROUPS.map((group) => {
      const row = byGroup.get(group);
      return row ? toTezkorSettingsView(row) : defaultTezkorSettingsView(group);
    });
    return successRes({ items }, 200, 'Tezkor sozlamalari');
  }

  async get(input: { group?: unknown; limit?: unknown }) {
    const group = this.requireGroup(input?.group);
    const rawLimit = Math.floor(Number(input?.limit));
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, TEZKOR_SETTINGS_VERSIONS_LIMIT_MAX)
        : TEZKOR_SETTINGS_VERSIONS_LIMIT_DEFAULT;
    const repo = this.dataSource.getRepository(TezkorSettings);
    const versions = await repo.find({
      where: { group },
      order: { version: 'DESC' },
      take: limit,
    });
    const active =
      versions.find((row) => row.is_active) ??
      (await repo.findOne({ where: { group, is_active: true } }));
    return successRes(
      {
        group,
        active: active
          ? toTezkorSettingsView(active)
          : defaultTezkorSettingsView(group),
        versions: versions.map(toTezkorSettingsView),
      },
      200,
      'Tezkor sozlamasi',
    );
  }

  async propose(input: TezkorSettingsProposeInput) {
    const group = this.requireGroup(input?.group);
    const check = checkTezkorSettingsPayload(group, input?.payload);
    if (!check.ok) {
      fail(400, check.message, {
        code: CODES.PAYLOAD_INVALID,
        field: check.field,
      });
    }
    const active = await this.dataSource
      .getRepository(TezkorSettings)
      .findOne({ where: { group, is_active: true } });
    try {
      return await rmqSend(
        this.financeClient,
        { cmd: TEZKOR_APPROVAL_CMD.create },
        {
          kind: 'settings_change',
          entity_type: TEZKOR_SETTINGS_ENTITY_TYPE,
          entity_id: group,
          payload: {
            group,
            payload: check.value,
            base_version: active ? Number(active.version) : 0,
          },
          reason: input?.reason,
          requester: input?.requester,
          single_pending: true,
        },
        { timeoutMs: FINANCE_CREATE_TIMEOUT_MS, retries: 0 },
      );
    } catch (error) {
      this.rethrowFinanceError(error);
    }
  }

  async apply(input: TezkorSettingsApplyInput) {
    const approvalId = idText(input?.approval_id);
    if (!ID_RE.test(approvalId)) fail(400, "approval_id noto'g'ri");
    const group = this.requireGroup(input?.group);
    const check = checkTezkorSettingsPayload(group, input?.payload);
    if (!check.ok) {
      fail(400, check.message, {
        code: CODES.PAYLOAD_INVALID,
        field: check.field,
      });
    }
    const requestedBy = idText(input?.requested_by);
    const approvedBy = idText(input?.approved_by);
    const approvedAtRaw =
      typeof input?.approved_at === 'string'
        ? new Date(input.approved_at)
        : null;
    const effectiveFrom =
      approvedAtRaw && !Number.isNaN(approvedAtRaw.getTime())
        ? approvedAtRaw
        : new Date();

    return this.dataSource.transaction(async (manager) => {
      // Bir guruhga parallel qo'llash (ikki outbox hodisasi) — navbat bilan.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `tezkor_settings:${group}`,
      ]);
      const repo = manager.getRepository(TezkorSettings);
      const already = await repo.findOne({
        where: { approval_id: approvalId },
      });
      if (already) {
        return successRes(
          { ...toTezkorSettingsView(already), idempotent: true },
          200,
          "Sozlama o'zgarishi allaqachon qo'llangan",
        );
      }
      const current = await repo.findOne({
        where: { group, is_active: true },
      });
      const last = await repo.findOne({
        where: { group },
        order: { version: 'DESC' },
      });
      const version = Number(last?.version ?? 0) + 1;
      if (current) {
        await repo.update({ id: current.id }, { is_active: false });
      }
      const saved = await repo.save(
        repo.create({
          group,
          version,
          payload: check.value,
          effective_from: effectiveFrom,
          approval_id: approvalId,
          created_by: ID_RE.test(requestedBy) ? requestedBy : null,
          is_active: true,
        }),
      );
      await this.activityLog.logWithin(manager, {
        entity_type: TEZKOR_SETTINGS_AUDIT_ENTITY,
        entity_id: String(saved.id),
        action: ActivityAction.UPDATED,
        old_value: current
          ? { version: Number(current.version), payload: current.payload }
          : null,
        new_value: { version, payload: check.value },
        user_id: ID_RE.test(approvedBy) ? approvedBy : null,
        metadata: {
          group,
          approval_id: approvalId,
          requested_by: ID_RE.test(requestedBy) ? requestedBy : null,
          approved_by: ID_RE.test(approvedBy) ? approvedBy : null,
        },
        description: ActivityDescribeUz.tezkorSettingsActivated(
          group,
          version,
          approvalId,
        ),
      });
      return successRes(
        toTezkorSettingsView(saved),
        200,
        'Sozlamaning yangi versiyasi kuchga kirdi',
      );
    });
  }

  private requireGroup(value: unknown): TezkorSettingsGroup {
    const group = typeof value === 'string' ? value.trim() : '';
    if (!isTezkorSettingsGroup(group)) {
      fail(400, `Noma'lum sozlama guruhi: ${group || '-'}`, {
        code: CODES.GROUP_INVALID,
      });
    }
    return group;
  }

  /**
   * finance xatosi (`{ statusCode, message, code … }`) o'zgarishsiz uzatiladi
   * — gateway kodni (`APPROVAL_PENDING_EXISTS` …) FE'ga yetkazadi. Javob
   * kelmasa — 503 (so'rov yaratilgan-yaratilmagani noma'lum: qayta
   * yuborilsa `single_pending` ikkinchisini 409 bilan to'xtatadi).
   */
  private rethrowFinanceError(error: unknown): never {
    if (
      !(error instanceof TimeoutError) &&
      error &&
      typeof error === 'object' &&
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
    ) {
      throw new RpcException(error);
    }
    fail(
      503,
      "Moliya xizmati javob bermadi — sozlama taklifi yuborilmagan bo'lishi mumkin. Birozdan so'ng ro'yxatni tekshirib, qayta urinib ko'ring.",
    );
  }
}
