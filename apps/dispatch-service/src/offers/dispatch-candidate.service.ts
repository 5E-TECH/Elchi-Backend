import { Injectable, Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  dispatchOfferWindowOpen,
  evaluateDispatchCandidate,
  parseCityCalendarSettings,
  rankDispatchCandidates,
  straightLineEtaSeconds,
  tashkentDayStart,
  type DispatchCandidateResult,
  type DispatchScored,
  type DispatchSettings,
  type TezkorCourierProfileView,
} from '@app/common';
import { DispatchExternalsService } from '../common/dispatch-externals.service';
import {
  STATE_COLUMNS,
  candidateJobOf,
  type DispatchTables,
  type JobRow,
  type StateRow,
} from './dispatch-rows';
import { YandexMatrixClient } from './yandex-matrix.client';

/** Profil keshi (tasdiq bekor qilinishi ≤ 30 s da ko'rinadi). */
export const CANDIDATE_PROFILE_CACHE_MS = 30_000;
/** Bitta tanlashda SQL'dan olinadigan eng yaqin kuryerlar. */
const CANDIDATE_SQL_LIMIT = 50;
const METERS_PER_DEGREE = 111_320;

/** Bitta tick / so'rov uchun umumiy kontekst. */
export interface CandidateContext {
  now: Date;
  pilotHqOnly: boolean;
  hqBranchId: string | null;
  offerWindowOpen: boolean;
}

export interface EligibleCandidate {
  state: StateRow;
  profile: TezkorCourierProfileView;
  evaluation: DispatchCandidateResult;
}

export interface RankedCandidate extends EligibleCandidate {
  scored: DispatchScored;
}

/**
 * Elchi Tezkor (BE-03 PR-B) — nomzodlar: `courier_state` dan radius
 * kvadratidagi eng yaqin smenadagi kuryerlar (SQL — arzon dastlabki
 * saralash), keyin har biri uchun profil va to'liq 1-qadam filtri
 * (`evaluateDispatchCandidate`), so'ng eng yaqin N tasi Yandex matritsasi
 * (yo'q — to'g'ri chiziq) bilan ballanadi.
 */
@Injectable()
export class DispatchCandidateService {
  private readonly logger = new Logger(DispatchCandidateService.name);
  private readonly profiles = new Map<
    string,
    { at: number; value: TezkorCourierProfileView | null }
  >();

  constructor(
    private readonly externals: DispatchExternalsService,
    private readonly matrix: YandexMatrixClient,
  ) {}

  async context(now: Date): Promise<CandidateContext> {
    const tezkor = await this.externals.tezkorSettings();
    const pilot = (tezkor.pilot ?? {}) as { hq_couriers_only?: unknown };
    const pilotHqOnly = pilot.hq_couriers_only !== false;
    let hqBranchId: string | null = null;
    if (pilotHqOnly) {
      try {
        hqBranchId = await this.externals.hqBranchId();
      } catch {
        hqBranchId = null;
      }
    }
    return {
      now,
      pilotHqOnly,
      hqBranchId,
      offerWindowOpen: dispatchOfferWindowOpen(
        now,
        parseCityCalendarSettings(tezkor.calendar),
      ),
    };
  }

  /** Profil (kesh 30 s); identity javob bermasa — null (nomzod chiqadi). */
  async profile(
    courierId: string,
    fresh = false,
  ): Promise<TezkorCourierProfileView | null> {
    const now = Date.now();
    const hit = this.profiles.get(courierId);
    if (!fresh && hit && now - hit.at < CANDIDATE_PROFILE_CACHE_MS) {
      return hit.value;
    }
    try {
      const value = await this.externals.courierProfile(courierId);
      if (this.profiles.size > 5_000) this.profiles.clear();
      this.profiles.set(courierId, { at: now, value });
      return value;
    } catch (error) {
      this.logger.warn(
        `Kuryer ${courierId} profili olinmadi (${(error as Error)?.message ?? 'xato'}) — nomzod emas`,
      );
      return hit?.value ?? null;
    }
  }

  evaluate(
    job: JobRow,
    state: StateRow,
    profile: TezkorCourierProfileView | null,
    radiusM: number,
    settings: DispatchSettings,
    ctx: CandidateContext,
  ): DispatchCandidateResult {
    return evaluateDispatchCandidate({
      now: ctx.now,
      job: candidateJobOf(job),
      state,
      profile,
      radiusM,
      settings,
      pilotHqOnly: ctx.pilotHqOnly,
      hqBranchId: ctx.hqBranchId,
      offerWindowOpen: ctx.offerWindowOpen,
    });
  }

  /** Radiusdagi mos nomzodlar (shu ishda oldin taklif qilinganlar — yo'q). */
  async find(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    radiusM: number,
    settings: DispatchSettings,
    ctx: CandidateContext,
  ): Promise<EligibleCandidate[]> {
    const lat = Number(job.pickup_lat);
    const lng = Number(job.pickup_lng);
    const dLat = radiusM / METERS_PER_DEGREE;
    const cos = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
    const dLng = radiusM / (METERS_PER_DEGREE * cos);
    const freshFrom = new Date(
      ctx.now.getTime() - settings.gps_fresh_seconds * 1000,
    );
    const rows = await manager.query<StateRow[]>(
      `SELECT ${STATE_COLUMNS} FROM ${tables.state} s
        WHERE s."work_state" IN ('online', 'on_order')
          AND s."shift_id" IS NOT NULL
          AND s."pending_offer_id" IS NULL
          AND s."lat" IS NOT NULL
          AND s."lat" BETWEEN $1 AND $2
          AND s."lng" BETWEEN $3 AND $4
          AND s."last_seen_at" >= $5
          AND NOT (s."courier_id" = ANY($6::bigint[]))
          AND NOT EXISTS (
            SELECT 1 FROM ${tables.offer} o
             WHERE o."order_id" = $7 AND o."courier_id" = s."courier_id"
          )
        ORDER BY power(s."lat" - $8, 2) + power((s."lng" - $9) * $10, 2),
                 s."courier_id"
        LIMIT ${CANDIDATE_SQL_LIMIT}`,
      [
        lat - dLat,
        lat + dLat,
        lng - dLng,
        lng + dLng,
        freshFrom,
        job.excluded_courier_ids ?? [],
        job.order_id,
        lat,
        lng,
        cos,
      ],
    );
    const profiles = await Promise.all(
      rows.map((state) => this.profile(state.courier_id)),
    );
    const eligible: EligibleCandidate[] = [];
    rows.forEach((state, index) => {
      const profile = profiles[index];
      if (!profile) return;
      const evaluation = this.evaluate(
        job,
        state,
        profile,
        radiusM,
        settings,
        ctx,
      );
      if (evaluation.eligible) eligible.push({ state, profile, evaluation });
    });
    return eligible;
  }

  /** Eng yaqin N ta → ETA (Yandex / to'g'ri chiziq) → ball bo'yicha tartib. */
  async rank(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    candidates: EligibleCandidate[],
    settings: DispatchSettings,
    now: Date,
  ): Promise<RankedCandidate[]> {
    if (!candidates.length) return [];
    const top = [...candidates]
      .sort(
        (a, b) =>
          (a.evaluation.pickup_distance_m ?? Infinity) -
          (b.evaluation.pickup_distance_m ?? Infinity),
      )
      .slice(0, settings.matrix_top_n);
    const ids = top.map((item) => item.state.courier_id);
    const matrix = await this.matrix.etaSeconds(
      top.map((item) => ({
        lat: Number(item.state.lat),
        lng: Number(item.state.lng),
      })),
      { lat: Number(job.pickup_lat), lng: Number(job.pickup_lng) },
    );
    const acceptance = await this.acceptanceRates(
      manager,
      tables,
      ids,
      settings.acceptance_window_offers,
    );
    const today = await this.todayOrders(manager, tables, ids, now);
    const scored = rankDispatchCandidates(
      top.map((item, index) => {
        const fromMatrix = matrix?.[index] ?? null;
        return {
          courier_id: item.state.courier_id,
          eta_seconds:
            fromMatrix ??
            straightLineEtaSeconds(
              item.evaluation.pickup_distance_m ?? 0,
              item.profile.transport,
            ),
          eta_source: fromMatrix === null ? 'straight_line' : 'yandex',
          rating: null,
          today_orders: today.get(item.state.courier_id) ?? 0,
          acceptance_rate:
            item.profile.employment_type === 'staff'
              ? 1
              : (acceptance.get(item.state.courier_id) ?? 1),
        };
      }),
      settings,
    );
    const byId = new Map(top.map((item) => [item.state.courier_id, item]));
    return scored.map((entry) => ({
      ...byId.get(entry.courier_id)!,
      scored: entry,
    }));
  }

  /** Oxirgi N javob berilgan / muddati o'tgan avtomatik takliflardan qabul ulushi. */
  private async acceptanceRates(
    manager: EntityManager,
    tables: DispatchTables,
    ids: string[],
    window: number,
  ): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const rows = await manager.query<
      Array<{ courier_id: string; accepted: number; total: number }>
    >(
      `SELECT courier_id::text AS courier_id,
              count(*) FILTER (WHERE status = 'accepted')::int AS accepted,
              count(*)::int AS total
         FROM (
           SELECT "courier_id", "status",
                  row_number() OVER (PARTITION BY "courier_id" ORDER BY "sent_at" DESC) AS rn
             FROM ${tables.offer}
            WHERE "courier_id" = ANY($1::bigint[])
              AND "kind" = 'auto'
              AND "status" IN ('accepted', 'rejected', 'expired')
         ) recent
        WHERE rn <= $2
        GROUP BY courier_id`,
      [ids, window],
    );
    return new Map(
      rows.map((row) => [
        row.courier_id,
        row.total > 0 ? row.accepted / row.total : 1,
      ]),
    );
  }

  /** Bugun (Toshkent kuni) biriktirilgan Tezkor buyurtmalar soni. */
  private async todayOrders(
    manager: EntityManager,
    tables: DispatchTables,
    ids: string[],
    now: Date,
  ): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const rows = await manager.query<Array<{ courier_id: string; n: number }>>(
      `SELECT "assigned_courier_id"::text AS courier_id, count(*)::int AS n
         FROM ${tables.job}
        WHERE "assigned_courier_id" = ANY($1::bigint[])
          AND "assigned_at" >= $2
        GROUP BY "assigned_courier_id"`,
      [ids, tashkentDayStart(now)],
    );
    return new Map(rows.map((row) => [row.courier_id, row.n]));
  }
}
