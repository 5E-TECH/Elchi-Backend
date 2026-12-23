import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { TimeoutError } from 'rxjs';
import { DataSource, type EntityManager } from 'typeorm';
import {
  ActivityAction,
  ActivityDescribeUz,
  ActivityLogService,
  CITY_SERVICE_AREA_NAME_MAX,
  CITY_SERVICE_LEVELS,
  CITY_SIZE_CLASSES,
  CITY_TARIFF_EFFECTIVE_FROM_MAX_DAYS,
  CITY_TARIFF_KM_MAX,
  CITY_TARIFF_STATUSES,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_CITY_ADMIN_ERROR_CODES as CODES,
  TEZKOR_CITY_TARIFF_ENTITY_ID,
  TEZKOR_CITY_TARIFF_ENTITY_TYPE,
  checkCityFallbackDistances,
  checkCityServiceAreaGeoJson,
  checkCityTariffParamsStrict,
  computeCityFee,
  parseCityTariffParams,
  rmqSend,
  type CitySizeClass,
  type CityServiceLevel,
  type CityTariffPricing,
  type CityTariffStatus,
  type TezkorCityTariffCalculateInput,
  type TezkorCityTariffDecisionInput,
  type TezkorCityTariffProposeInput,
  type TezkorFallbackDistancesPutInput,
  type TezkorServiceAreaPutInput,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { CityFallbackDistance } from '../entities/city-fallback-distance.entity';
import { CityTariffVersion } from '../entities/city-tariff-version.entity';
import { District } from '../entities/district.entity';
import { ServiceArea } from '../entities/service-area.entity';

function fail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

const ID_RE = /^[1-9]\d{0,18}$/;
const idText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const REASON_MAX = 500;
const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 100;
const SERVICE_AREA_HISTORY = 10;
/** Taklif yarim yo'lda qolgan (finance javobsiz) qoralama shuncha vaqtdan keyin eskirgan. */
const ORPHAN_DRAFT_MS = 2 * 60 * 1000;
/** Moliya `approval.create` — sinxron, qisqa (gateway 8 s ichida). */
const FINANCE_CREATE_TIMEOUT_MS = 6_000;
const DEFAULT_AREA_NAME = 'Toshkent';

export interface CityTariffView {
  id: string;
  version: number;
  status: CityTariffStatus;
  effective_from: string;
  params: Record<string, unknown>;
  approval_id: string | null;
  created_by: string | null;
  created_at: string;
  /** Hozir narx shu versiya bilan hisoblanadi. */
  is_active: boolean;
  /** Tasdiqlangan, lekin `effective_from` hali kelmagan. */
  is_scheduled: boolean;
}

export const toCityTariffView = (
  row: CityTariffVersion,
  activeId: string | null,
  now = new Date(),
): CityTariffView => ({
  id: String(row.id),
  version: Number(row.version),
  status: row.status,
  effective_from: new Date(row.effective_from).toISOString(),
  params: row.params,
  approval_id: row.approval_id === null ? null : String(row.approval_id),
  created_by: row.created_by === null ? null : String(row.created_by),
  created_at: new Date(row.created_at).toISOString(),
  is_active: activeId !== null && String(row.id) === activeId,
  is_scheduled: row.status === 'approved' && new Date(row.effective_from) > now,
});

/**
 * Elchi Tezkor (BE-02 PR-C) — admin: shahar tarifi (2 bosqichli), xizmat
 * hududi va zaxira masofa jadvali (darhol, audit bilan). Gateway rollarni
 * tekshiradi (`TEZKOR_CITY_ADMIN_*_ROLES`); bu yerda — ma'lumot qoidalari.
 */
@Injectable()
export class CityAdminService {
  private readonly logger = new Logger(CityAdminService.name);
  /** Testlarda soatni almashtirish uchun. */
  now: () => Date = () => new Date();

  constructor(
    private readonly dataSource: DataSource,
    private readonly activityLog: ActivityLogService,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
  ) {}

  /* ─── tarif: o'qish ───────────────────────────────────────────────── */

  private async activeTariffId(
    manager: EntityManager,
    now: Date,
  ): Promise<string | null> {
    const row = await manager
      .getRepository(CityTariffVersion)
      .createQueryBuilder('tariff')
      .select('tariff.id', 'id')
      .where('tariff.status = :status', { status: 'approved' })
      .andWhere('tariff.effective_from <= :now', { now })
      .orderBy('tariff.effective_from', 'DESC')
      .addOrderBy('tariff.id', 'DESC')
      .getRawOne<{ id: string }>();
    return row ? String(row.id) : null;
  }

  async listTariffs(input: { status?: unknown; limit?: unknown } = {}) {
    const status = input?.status;
    if (
      status !== undefined &&
      status !== null &&
      status !== '' &&
      !(CITY_TARIFF_STATUSES as readonly unknown[]).includes(status)
    ) {
      fail(400, "status noto'g'ri", { field: 'status' });
    }
    const rawLimit = Math.floor(Number(input?.limit));
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, LIST_LIMIT_MAX)
        : LIST_LIMIT_DEFAULT;
    const now = this.now();
    const manager = this.dataSource.manager;
    const rows = await manager.getRepository(CityTariffVersion).find({
      where: status ? { status: status as CityTariffStatus } : {},
      order: { version: 'DESC' },
      take: limit,
    });
    const activeId = await this.activeTariffId(manager, now);
    return successRes(
      {
        active_tariff_version_id: activeId,
        items: rows.map((row) => toCityTariffView(row, activeId, now)),
      },
      200,
      'Tezkor tarif versiyalari',
    );
  }

  async getTariff(input: { id?: unknown }) {
    const id = idText(input?.id);
    if (!ID_RE.test(id)) fail(400, "id noto'g'ri", { field: 'id' });
    const manager = this.dataSource.manager;
    const row = await manager
      .getRepository(CityTariffVersion)
      .findOne({ where: { id } });
    if (!row) {
      fail(404, 'Tarif versiyasi topilmadi', { code: CODES.TARIFF_NOT_FOUND });
    }
    const now = this.now();
    return successRes(
      toCityTariffView(row, await this.activeTariffId(manager, now), now),
      200,
      'Tezkor tarif versiyasi',
    );
  }

  /* ─── tarif: taklif → tasdiq → qo'llash ───────────────────────────── */

  /**
   * Qoralama versiya (`pending`) + finance `tariff_change` so'rovi.
   * Bir vaqtda bitta qoralama: boshqasi kutayotgan bo'lsa 409.
   */
  async propose(input: TezkorCityTariffProposeInput) {
    const requesterId = idText(input?.requester?.id);
    if (!ID_RE.test(requesterId)) fail(401, "So'rovchi aniqlanmadi");
    const check = checkCityTariffParamsStrict(input?.params);
    if (!check.ok) {
      fail(400, check.message, {
        code: CODES.TARIFF_PARAMS_INVALID,
        field: check.field,
      });
    }
    const now = this.now();
    const effectiveFrom = this.requestedEffectiveFrom(
      input?.effective_from,
      now,
    );
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > REASON_MAX) {
      fail(400, `Sabab majburiy (1…${REASON_MAX} belgi)`, { field: 'reason' });
    }

    const draft = await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'city_tariff_version:propose',
      ]);
      const repo = manager.getRepository(CityTariffVersion);
      const pending = await repo.find({
        where: { status: 'pending' },
        order: { id: 'DESC' },
      });
      for (const row of pending) {
        const orphan =
          row.approval_id === null &&
          now.getTime() - new Date(row.created_at).getTime() > ORPHAN_DRAFT_MS;
        if (!orphan) {
          fail(
            409,
            `Tasdiq kutayotgan tarif qoralamasi bor (${row.version}-versiya) — avval uni tasdiqlang, rad eting yoki bekor qiling`,
            {
              code: CODES.TARIFF_PENDING_EXISTS,
              tariff_version_id: String(row.id),
              approval_id:
                row.approval_id === null ? null : String(row.approval_id),
            },
          );
        }
        // Moliya javob bermay qolgan eski taklif — yopiladi.
        await repo.update(
          { id: row.id, status: 'pending' },
          {
            status: 'cancelled',
          },
        );
      }
      const [{ next }] = await manager.query<Array<{ next: number }>>(
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS next
           FROM ${this.table(manager, CityTariffVersion)}`,
      );
      return repo.save(
        repo.create({
          version: Number(next),
          // Joy egallovchi: qo'llashda max(so'ralgan, tasdiq vaqti).
          effective_from: effectiveFrom ?? now,
          params: check.value,
          status: 'pending',
          approval_id: null,
          created_by: requesterId,
        }),
      );
    });

    const activeId = await this.activeTariffId(this.dataSource.manager, now);
    let approval: { data?: { id?: unknown } } & Record<string, unknown>;
    try {
      approval = await rmqSend(
        this.financeClient,
        { cmd: TEZKOR_APPROVAL_CMD.create },
        {
          kind: 'tariff_change',
          entity_type: TEZKOR_CITY_TARIFF_ENTITY_TYPE,
          entity_id: TEZKOR_CITY_TARIFF_ENTITY_ID,
          payload: {
            tariff_version_id: String(draft.id),
            version: draft.version,
            params: check.value,
            effective_from: effectiveFrom ? effectiveFrom.toISOString() : null,
            base_tariff_version_id: activeId,
          },
          reason,
          requester: input?.requester,
          single_pending: true,
        },
        { timeoutMs: FINANCE_CREATE_TIMEOUT_MS, retries: 0 },
      );
    } catch (error) {
      if (this.isFinanceRejection(error)) {
        // Moliya aniq rad etdi (409 / 400) — qoralama yopiladi.
        await this.dataSource
          .getRepository(CityTariffVersion)
          .update({ id: draft.id, status: 'pending' }, { status: 'cancelled' });
        throw new RpcException(error as object);
      }
      // Timeout: natija noma'lum — qoralama qoladi (tasdiq kelsa qo'llanadi,
      // kelmasa keyingi taklif uni eskirgan deb yopadi).
      fail(
        503,
        "Moliya xizmati javob bermadi — tarif taklifi yuborilmagan bo'lishi mumkin. Birozdan so'ng tasdiqlar ro'yxatini tekshiring.",
        { tariff_version_id: String(draft.id) },
      );
    }
    const approvalId = idText(approval?.data?.id);
    if (ID_RE.test(approvalId)) {
      await this.dataSource
        .getRepository(CityTariffVersion)
        .update(
          { id: draft.id, status: 'pending' },
          { approval_id: approvalId },
        );
      draft.approval_id = approvalId;
    }
    return successRes(
      {
        tariff_version: toCityTariffView(draft, activeId, now),
        approval: approval?.data ?? null,
      },
      201,
      'Tarif qoralamasi yaratildi — boshqa admin tasdiqlashi kerak',
    );
  }

  /**
   * FAQAT finance outbox (`tariff_change` tasdiqlandi). `approval_id`
   * bo'yicha idempotent: qayta kelsa — o'sha versiya. `effective_from`
   * = max(so'ralgan, tasdiq vaqti).
   */
  async apply(input: TezkorCityTariffDecisionInput) {
    const approvalId = idText(input?.approval_id);
    const versionId = idText(input?.tariff_version_id);
    if (!ID_RE.test(approvalId)) fail(400, "approval_id noto'g'ri");
    if (!ID_RE.test(versionId)) fail(400, "tariff_version_id noto'g'ri");
    const approvedAtRaw =
      typeof input?.approved_at === 'string'
        ? new Date(input.approved_at)
        : null;
    const approvedAt =
      approvedAtRaw && !Number.isNaN(approvedAtRaw.getTime())
        ? approvedAtRaw
        : this.now();

    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'city_tariff_version:propose',
      ]);
      const repo = manager.getRepository(CityTariffVersion);
      const row = await repo
        .createQueryBuilder('tariff')
        .setLock('pessimistic_write')
        .where('tariff.id = :versionId', { versionId })
        .getOne();
      if (!row) {
        fail(404, 'Tarif versiyasi topilmadi', {
          code: CODES.TARIFF_NOT_FOUND,
        });
      }
      if (row.status === 'approved') {
        if (String(row.approval_id) === approvalId) {
          return successRes(
            { ...toCityTariffView(row, null), idempotent: true },
            200,
            'Tarif allaqachon qo‘llangan',
          );
        }
        fail(409, 'Tarif versiyasi boshqa tasdiq bilan qo‘llangan');
      }
      if (row.approval_id !== null && String(row.approval_id) !== approvalId) {
        fail(409, 'Tarif versiyasi boshqa tasdiq so‘roviga bog‘langan');
      }
      if (row.status !== 'pending') {
        // Qoralama yopilgan (eskirgan deb), lekin moliya tasdiqladi:
        // narx o'zgarmaydi — ogohlantirish, outbox qayta urinmasin (200).
        this.logger.warn(
          `tariff_change #${approvalId}: versiya #${versionId} holati ${row.status} — qo'llanmadi`,
        );
        return successRes(
          { ...toCityTariffView(row, null), applied: false },
          200,
          `Tarif versiyasi ${row.status} — qo'llanmadi`,
        );
      }
      // Parametrlar yana tekshiriladi (qoralama yozilgandan keyin sxema
      // o'zgargan bo'lsa ham noto'g'ri tarif faol bo'lmasin).
      const check = checkCityTariffParamsStrict(row.params);
      if (!check.ok) {
        fail(400, check.message, {
          code: CODES.TARIFF_PARAMS_INVALID,
          field: check.field,
        });
      }
      // Tasdiqlangan so'rovdagi `effective_from` (kelajak bo'lsa) — o'sha;
      // aks holda tasdiq vaqti. Kelajak sanasi uchun job kerak emas:
      // amaldagi tarif so'rovi `effective_from <= now()`.
      const requested =
        typeof input?.effective_from === 'string'
          ? new Date(input.effective_from)
          : null;
      const effectiveFrom =
        requested &&
        !Number.isNaN(requested.getTime()) &&
        requested.getTime() > approvedAt.getTime()
          ? requested
          : approvedAt;
      row.status = 'approved';
      row.approval_id = approvalId;
      row.effective_from = effectiveFrom;
      const saved = await repo.save(row);
      const approvedBy = idText(input?.approved_by);
      const requestedBy = idText(input?.requested_by);
      await this.activityLog.logWithin(manager, {
        entity_type: 'city_tariff_version',
        entity_id: String(saved.id),
        action: ActivityAction.STATUS_CHANGE,
        old_value: { status: 'pending' },
        new_value: {
          status: 'approved',
          version: saved.version,
          effective_from: effectiveFrom.toISOString(),
        },
        user_id: ID_RE.test(approvedBy) ? approvedBy : null,
        metadata: {
          approval_id: approvalId,
          requested_by: ID_RE.test(requestedBy) ? requestedBy : null,
          approved_by: ID_RE.test(approvedBy) ? approvedBy : null,
        },
        description: ActivityDescribeUz.tezkorTariffDecided(
          saved.version,
          'approved',
          approvalId,
        ),
      });
      return successRes(
        toCityTariffView(saved, null),
        200,
        'Tarif versiyasi tasdiqlandi',
      );
    });
  }

  /** FAQAT finance outbox (rad / bekor): qoralama yopiladi. Idempotent. */
  async release(input: TezkorCityTariffDecisionInput) {
    const approvalId = idText(input?.approval_id);
    const versionId = idText(input?.tariff_version_id);
    if (!ID_RE.test(approvalId)) fail(400, "approval_id noto'g'ri");
    if (!ID_RE.test(versionId)) fail(400, "tariff_version_id noto'g'ri");
    const status: CityTariffStatus =
      input?.status === 'rejected' ? 'rejected' : 'cancelled';
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(CityTariffVersion);
      const row = await repo
        .createQueryBuilder('tariff')
        .setLock('pessimistic_write')
        .where('tariff.id = :versionId', { versionId })
        .getOne();
      if (!row) {
        fail(404, 'Tarif versiyasi topilmadi', {
          code: CODES.TARIFF_NOT_FOUND,
        });
      }
      if (
        row.status !== 'pending' ||
        (row.approval_id !== null && String(row.approval_id) !== approvalId)
      ) {
        return successRes(
          { ...toCityTariffView(row, null), idempotent: true },
          200,
          'Tarif qoralamasi allaqachon yopilgan',
        );
      }
      row.status = status;
      row.approval_id = approvalId;
      const saved = await repo.save(row);
      await this.activityLog.logWithin(manager, {
        entity_type: 'city_tariff_version',
        entity_id: String(saved.id),
        action: ActivityAction.STATUS_CHANGE,
        old_value: { status: 'pending' },
        new_value: { status, version: saved.version },
        user_id: null,
        metadata: { approval_id: approvalId },
        description: ActivityDescribeUz.tezkorTariffDecided(
          saved.version,
          status,
          approvalId,
        ),
      });
      return successRes(
        toCityTariffView(saved, null),
        200,
        'Tarif qoralamasi yopildi',
      );
    });
  }

  /**
   * Kalkulyator (AD-02): qoralama `params` (to'liq sxema) yoki
   * `tariff_version_id` (har qanday holatdagi versiya) yoki amaldagi tarif
   * bilan — narx hisobi `computeCityFee` (do'kon narxi bilan BIR XIL).
   */
  async calculate(input: TezkorCityTariffCalculateInput) {
    const distanceKm = Number(input?.distance_km);
    if (
      !Number.isFinite(distanceKm) ||
      distanceKm < 0 ||
      distanceKm > CITY_TARIFF_KM_MAX
    ) {
      fail(400, `distance_km — 0…${CITY_TARIFF_KM_MAX}`, {
        field: 'distance_km',
      });
    }
    const sizeClass = (input?.size_class ?? 'S') as CitySizeClass;
    if (!(CITY_SIZE_CLASSES as readonly string[]).includes(sizeClass)) {
      fail(400, 'size_class — S, M yoki L', { field: 'size_class' });
    }
    const serviceLevel = (input?.service_level ??
      'standard') as CityServiceLevel;
    if (!(CITY_SERVICE_LEVELS as readonly string[]).includes(serviceLevel)) {
      fail(400, "service_level noto'g'ri", { field: 'service_level' });
    }
    const cod = Number(input?.cod_amount ?? 0);
    if (!Number.isFinite(cod) || cod < 0 || cod > 1_000_000_000) {
      fail(400, "cod_amount noto'g'ri", { field: 'cod_amount' });
    }

    let pricing: CityTariffPricing;
    let tariffVersionId = 'draft';
    let tariffVersion = 0;
    if (input?.params !== undefined && input?.params !== null) {
      const check = checkCityTariffParamsStrict(input.params);
      if (!check.ok) {
        fail(400, check.message, {
          code: CODES.TARIFF_PARAMS_INVALID,
          field: check.field,
        });
      }
      pricing = check.pricing;
    } else {
      const repo = this.dataSource.getRepository(CityTariffVersion);
      const requestedId = idText(input?.tariff_version_id);
      let row: CityTariffVersion | null;
      if (requestedId) {
        if (!ID_RE.test(requestedId)) {
          fail(400, "tariff_version_id noto'g'ri", {
            field: 'tariff_version_id',
          });
        }
        row = await repo.findOne({ where: { id: requestedId } });
      } else {
        const activeId = await this.activeTariffId(
          this.dataSource.manager,
          this.now(),
        );
        row = activeId ? await repo.findOne({ where: { id: activeId } }) : null;
      }
      if (!row) {
        fail(404, 'Tarif versiyasi topilmadi', {
          code: CODES.TARIFF_NOT_FOUND,
        });
      }
      const parsed = parseCityTariffParams(row.params);
      if (!parsed.ok) {
        fail(400, parsed.message, {
          code: CODES.TARIFF_PARAMS_INVALID,
          field: parsed.field,
        });
      }
      pricing = parsed.value;
      tariffVersionId = String(row.id);
      tariffVersion = Number(row.version);
    }
    const breakdown = computeCityFee(pricing, {
      tariffVersionId,
      tariffVersion,
      distanceM: Math.round(distanceKm * 1000),
      priceSource: 'fallback_table',
      sizeClass,
      serviceLevel,
      codCommissionBase: cod,
    });
    return successRes(
      {
        fee: breakdown.total,
        exceeds_max_distance: distanceKm > pricing.max_distance_km,
        breakdown,
      },
      200,
      'Tarif hisobi',
    );
  }

  /* ─── xizmat hududi ───────────────────────────────────────────────── */

  async getServiceArea() {
    const repo = this.dataSource.getRepository(ServiceArea);
    const active = await repo.find({
      where: { is_active: true },
      order: { id: 'ASC' },
    });
    const history = await repo.find({
      order: { id: 'DESC' },
      take: SERVICE_AREA_HISTORY,
    });
    return successRes(
      {
        active: active.map(toServiceAreaView),
        history: history.map((row) => ({
          ...toServiceAreaView(row),
          polygon: undefined,
        })),
      },
      200,
      'Tezkor xizmat hududi',
    );
  }

  /**
   * Hududni almashtirish (dizayn: 2 bosqichli EMAS): shu nomdagi faol
   * versiya o'chiriladi, yangisi (`version + 1`) faol. Audit — eski va
   * yangi poligon bilan.
   */
  async putServiceArea(input: TezkorServiceAreaPutInput) {
    const requesterId = idText(input?.requester?.id);
    if (!ID_RE.test(requesterId)) fail(401, "So'rovchi aniqlanmadi");
    const name =
      input?.name === undefined || input?.name === null
        ? DEFAULT_AREA_NAME
        : typeof input.name === 'string'
          ? input.name.trim()
          : '';
    if (!name || name.length > CITY_SERVICE_AREA_NAME_MAX) {
      fail(400, `name — 1…${CITY_SERVICE_AREA_NAME_MAX} belgi`, {
        code: CODES.SERVICE_AREA_INVALID,
        field: 'name',
      });
    }
    const check = checkCityServiceAreaGeoJson(input?.polygon);
    if (!check.ok) {
      fail(400, `Hudud poligoni noto'g'ri: ${check.message}`, {
        code: CODES.SERVICE_AREA_INVALID,
        field: check.field,
      });
    }
    const rawMax = input?.max_distance_km;
    let maxKm: number | null = null;
    if (rawMax !== undefined && rawMax !== null) {
      const value = Number(rawMax);
      if (
        typeof rawMax !== 'number' ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > CITY_TARIFF_KM_MAX
      ) {
        fail(400, `max_distance_km — 0 dan katta, ≤ ${CITY_TARIFF_KM_MAX}`, {
          code: CODES.SERVICE_AREA_INVALID,
          field: 'max_distance_km',
        });
      }
      maxKm = Math.round(value * 100) / 100;
    }
    const reason = this.optionalReason(input?.reason);

    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'service_area:put',
      ]);
      const repo = manager.getRepository(ServiceArea);
      const current = await repo.findOne({
        where: { name, is_active: true },
        order: { version: 'DESC' },
      });
      const [{ next }] = await manager.query<Array<{ next: number }>>(
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS next
           FROM ${this.table(manager, ServiceArea)} WHERE name = $1`,
        [name],
      );
      await repo.update(
        { name, is_active: true },
        { is_active: false, updated_at: () => 'now()' },
      );
      const saved = await repo.save(
        repo.create({
          name,
          polygon: check.value as unknown as Record<string, unknown>,
          max_distance_km: maxKm,
          is_active: true,
          version: Number(next),
          created_by: requesterId,
        }),
      );
      await this.activityLog.logWithin(manager, {
        entity_type: 'service_area',
        entity_id: String(saved.id),
        action: current ? ActivityAction.UPDATED : ActivityAction.CREATED,
        old_value: current
          ? {
              id: String(current.id),
              version: current.version,
              max_distance_km: current.max_distance_km,
              polygon: current.polygon,
            }
          : null,
        new_value: {
          version: saved.version,
          max_distance_km: saved.max_distance_km,
          polygon: saved.polygon,
        },
        user_id: requesterId,
        metadata: { name, reason },
        description: ActivityDescribeUz.tezkorServiceAreaChanged(
          name,
          saved.version,
        ),
      });
      return successRes(
        toServiceAreaView(saved),
        200,
        'Xizmat hududi yangilandi',
      );
    });
  }

  /* ─── zaxira masofa jadvali ───────────────────────────────────────── */

  async listFallbackDistances(input: { district_id?: unknown } = {}) {
    const districtId = idText(input?.district_id);
    if (districtId && !ID_RE.test(districtId)) {
      fail(400, "district_id noto'g'ri", { field: 'district_id' });
    }
    const manager = this.dataSource.manager;
    const fallback = this.table(manager, CityFallbackDistance);
    const districts = this.table(manager, District);
    const rows = await manager.query<
      Array<{
        from_district_id: string;
        to_district_id: string;
        distance_m: number;
        updated_at: Date;
        from_name: string | null;
        to_name: string | null;
      }>
    >(
      `SELECT f.from_district_id::text AS from_district_id,
              f.to_district_id::text AS to_district_id,
              f.distance_m, f.updated_at,
              df.name AS from_name, dt.name AS to_name
         FROM ${fallback} f
         LEFT JOIN ${districts} df ON df.id = f.from_district_id
         LEFT JOIN ${districts} dt ON dt.id = f.to_district_id
        WHERE ($1::bigint IS NULL OR f.from_district_id = $1 OR f.to_district_id = $1)
        ORDER BY f.from_district_id, f.to_district_id`,
      [districtId || null],
    );
    return successRes(
      {
        items: rows.map((row) => ({
          from_district_id: row.from_district_id,
          from_district_name: row.from_name,
          to_district_id: row.to_district_id,
          to_district_name: row.to_name,
          distance_m: Number(row.distance_m),
          updated_at: new Date(row.updated_at).toISOString(),
        })),
      },
      200,
      'Tezkor zaxira masofa jadvali',
    );
  }

  /** Ommaviy upsert (dizayn: darhol, audit bilan). Tumanlar mavjud bo'lishi shart. */
  async putFallbackDistances(input: TezkorFallbackDistancesPutInput) {
    const requesterId = idText(input?.requester?.id);
    if (!ID_RE.test(requesterId)) fail(401, "So'rovchi aniqlanmadi");
    const check = checkCityFallbackDistances(
      input?.items,
      input?.symmetric === true,
    );
    if (!check.ok) {
      fail(400, check.message, {
        code: CODES.FALLBACK_DISTANCE_INVALID,
        field: check.field,
        index: check.index,
      });
    }
    const reason = this.optionalReason(input?.reason);
    const items = check.value;
    const districtIds = [
      ...new Set(
        items.flatMap((item) => [item.from_district_id, item.to_district_id]),
      ),
    ];

    return this.dataSource.transaction(async (manager) => {
      const existing = await manager.query<Array<{ id: string }>>(
        `SELECT id::text AS id FROM ${this.table(manager, District)}
          WHERE id = ANY($1::bigint[])`,
        [districtIds],
      );
      const found = new Set(existing.map((row) => row.id));
      const missing = districtIds.filter((id) => !found.has(id));
      if (missing.length) {
        fail(400, 'Tuman topilmadi', {
          code: CODES.DISTRICT_NOT_FOUND,
          district_ids: missing.slice(0, 20),
        });
      }
      const table = this.table(manager, CityFallbackDistance);
      const from = items.map((item) => item.from_district_id);
      const to = items.map((item) => item.to_district_id);
      const distance = items.map((item) => item.distance_m);
      const before = await manager.query<
        Array<{
          from_district_id: string;
          to_district_id: string;
          distance_m: number;
        }>
      >(
        `SELECT f.from_district_id::text AS from_district_id,
                f.to_district_id::text AS to_district_id, f.distance_m
           FROM ${table} f
           JOIN unnest($1::bigint[], $2::bigint[]) AS u(from_id, to_id)
             ON u.from_id = f.from_district_id AND u.to_id = f.to_district_id`,
        [from, to],
      );
      await manager.query(
        `INSERT INTO ${table} (from_district_id, to_district_id, distance_m, updated_at)
         SELECT u.from_id, u.to_id, u.distance_m, now()
           FROM unnest($1::bigint[], $2::bigint[], $3::int[])
                AS u(from_id, to_id, distance_m)
         ON CONFLICT (from_district_id, to_district_id)
         DO UPDATE SET distance_m = EXCLUDED.distance_m, updated_at = now()`,
        [from, to, distance],
      );
      const beforeByPair = new Map(
        before.map((row) => [
          `${row.from_district_id}:${row.to_district_id}`,
          Number(row.distance_m),
        ]),
      );
      const changed = items.filter(
        (item) =>
          beforeByPair.get(
            `${item.from_district_id}:${item.to_district_id}`,
          ) !== item.distance_m,
      );
      if (changed.length) {
        await this.activityLog.logWithin(manager, {
          entity_type: 'city_fallback_distance',
          entity_id: '0',
          action: ActivityAction.UPDATED,
          old_value: changed.map((item) => ({
            from_district_id: item.from_district_id,
            to_district_id: item.to_district_id,
            distance_m:
              beforeByPair.get(
                `${item.from_district_id}:${item.to_district_id}`,
              ) ?? null,
          })),
          new_value: changed,
          user_id: requesterId,
          metadata: { count: changed.length, reason },
          description: ActivityDescribeUz.tezkorFallbackDistancesChanged(
            changed.length,
          ),
        });
      }
      return successRes(
        { upserted: items.length, changed: changed.length },
        200,
        'Zaxira masofa jadvali yangilandi',
      );
    });
  }

  /* ─── yordamchilar ────────────────────────────────────────────────── */

  private table(manager: EntityManager, entity: object): string {
    return manager.connection
      .getMetadata(entity as never)
      .tablePath.split('.')
      .map((part) => `"${part.replace(/"/g, '')}"`)
      .join('.');
  }

  private optionalReason(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.trim().length > REASON_MAX) {
      fail(400, `reason — ko'pi bilan ${REASON_MAX} belgi`, {
        field: 'reason',
      });
    }
    return value.trim() || null;
  }

  /** So'ralgan `effective_from`: bo'sh — null (tasdiq vaqti); o'tgan — 400. */
  private requestedEffectiveFrom(value: unknown, now: Date): Date | null {
    if (value === undefined || value === null || value === '') return null;
    const date = typeof value === 'string' ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) {
      fail(
        400,
        'effective_from — ISO sana-vaqt (masalan 2027-01-01T00:00:00+05:00)',
        {
          code: CODES.TARIFF_PARAMS_INVALID,
          field: 'effective_from',
        },
      );
    }
    if (date.getTime() < now.getTime() - 60_000) {
      fail(
        400,
        "effective_from o'tgan vaqt bo'lmasin (bo'sh — tasdiqlangan zahoti)",
        {
          code: CODES.TARIFF_PARAMS_INVALID,
          field: 'effective_from',
        },
      );
    }
    const max =
      now.getTime() + CITY_TARIFF_EFFECTIVE_FROM_MAX_DAYS * 86_400_000;
    if (date.getTime() > max) {
      fail(
        400,
        `effective_from ko'pi bilan ${CITY_TARIFF_EFFECTIVE_FROM_MAX_DAYS} kun keyin`,
        { code: CODES.TARIFF_PARAMS_INVALID, field: 'effective_from' },
      );
    }
    return date.getTime() <= now.getTime() ? null : date;
  }

  /** Moliya aniq javob qaytardimi (status kodli xato) — timeout emas. */
  private isFinanceRejection(error: unknown): boolean {
    return (
      !(error instanceof TimeoutError) &&
      Boolean(error) &&
      typeof error === 'object' &&
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
    );
  }
}

export const toServiceAreaView = (row: ServiceArea) => ({
  id: String(row.id),
  name: row.name,
  version: Number(row.version),
  is_active: row.is_active,
  max_distance_km:
    row.max_distance_km === null ? null : Number(row.max_distance_km),
  polygon: row.polygon,
  created_by: row.created_by === null ? null : String(row.created_by),
  created_at: new Date(row.created_at).toISOString(),
  updated_at: new Date(row.updated_at).toISOString(),
});
