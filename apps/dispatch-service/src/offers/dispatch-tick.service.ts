import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  buildDispatchEarningSnapshot,
  planDispatchRadius,
  type DispatchSettings,
} from '@app/common';
import { DispatchSettingsService } from '../common/dispatch-settings.service';
import { DispatchRuntimeService } from '../jobs/dispatch-runtime.service';
import { DispatchAssignService } from './dispatch-assign.service';
import { DispatchCandidateService } from './dispatch-candidate.service';
import { DispatchEventsService } from './dispatch-events.service';
import { DispatchJobService } from './dispatch-job.service';
import {
  JOB_COLUMNS,
  OFFER_COLUMNS,
  candidateJobOf,
  capNextAction,
  dispatchTables,
  type DispatchTables,
  type JobRow,
  type OfferRow,
} from './dispatch-rows';

/** J-01 sikli (dizayn: 1 s). */
export const DISPATCH_TICK_MS = 1_000;
/** Bir tick'da ko'pi bilan shuncha ish (qolgani keyingi tick'da). */
export const DISPATCH_TICK_MAX_JOBS = 10;
/** Sverka oralig'i. */
export const DISPATCH_RECONCILE_EVERY_MS = 15_000;
/** PR-C: J-01 yurak urishi (`dispatch_runtime.heartbeat:j01`, J-35 o'qiydi). */
export const DISPATCH_TICK_HEARTBEAT_MS = 5_000;
/** Ish kuni tugagan — keyingi tekshiruv (kun oxiri — J-08). */
const AFTER_CUTOFF_RETRY_MS = 60_000;
/** Ishni qayta ishlashda kutilmagan xato — keyingi urinish. */
const ERROR_RETRY_MS = 10_000;
/** Hamma nomzod shu orada band bo'lib qoldi — keyingi urinish. */
const BUSY_RETRY_MS = 1_000;

export type DispatchJobOutcome =
  | 'waiting_offer'
  | 'offered'
  | 'assigned'
  | 'no_candidates'
  | 'all_busy'
  | 'after_cutoff'
  | 'error';

/**
 * Elchi Tezkor (BE-03 PR-B) — J-01: har 1 s muddati kelgan ishlar.
 *
 * Ko'p replika xavfsiz: har ish alohida tranzaksiyada `FOR UPDATE SKIP
 * LOCKED` bilan olinadi — ikki ishchi bitta ishni olmaydi; kuryer holati
 * shart bilan yangilanadi — bitta kuryerga ikki taklif yo'q. Hamma taymer
 * DB'da (`next_action_at`, `expires_at`, `escalate_at`) — qayta ishga
 * tushishda yo'qolmaydi.
 *
 * Bitta ish:
 *  1. ochiq taklif muddati o'tgan bo'lsa — `expired`, push, keyingi nomzod;
 *     tirik bo'lsa — faqat eskalatsiya tekshiriladi;
 *  2. T-03: `escalate_at` o'tgan — `escalated_at`, radius eng kattasiga,
 *     order-service'ga `order.city.escalate`, dispetcherlarga push; qidiruv
 *     davom etadi;
 *  3. ish kuni tugagan (`calendar.work_end`) — yangi taklif yo'q;
 *  4. radius: bosqichda `attempts_per_radius` taklif — keyingi bosqich;
 *     nomzod yo'q — darhol keyingi bosqich (eng kattasida — `idle_retry`);
 *  5. nomzodlar ballanadi; birinchisi: shtat — taklifsiz biriktirish,
 *     o'zini o'zi band — taklif (`offer_ttl_seconds`).
 */
@Injectable()
export class DispatchTickService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DispatchTickService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastReconcileAt = 0;
  private lastHeartbeatAt = 0;
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly settings: DispatchSettingsService,
    private readonly candidates: DispatchCandidateService,
    private readonly assign: DispatchAssignService,
    private readonly jobs: DispatchJobService,
    private readonly events: DispatchEventsService,
    @Optional() private readonly config?: ConfigService,
    // PR-C: yurak urishi va qo'lda rejim ijarasi tugashi (yo'q — o'tkaziladi).
    @Optional() private readonly runtime?: DispatchRuntimeService,
  ) {}

  onModuleInit(): void {
    const flag = String(this.config?.get<string>('DISPATCH_TICK') ?? '')
      .trim()
      .toLowerCase();
    if (flag === 'off' || process.env.NODE_ENV === 'test') {
      this.logger.warn('J-01 (DISPATCH_TICK) bu replikada o‘chiq');
      return;
    }
    this.timer = setInterval(() => this.trigger(), DISPATCH_TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private trigger(): void {
    if (this.running) return;
    this.running = true;
    this.tick()
      .catch((error) =>
        this.logger.error(`J-01 tick xatosi: ${(error as Error)?.message}`),
      )
      .finally(() => {
        this.running = false;
      });
  }

  /** Bitta tick: ≤ 10 ish + (15 s da bir) sverka. Qayta ishlangan ishlar soni. */
  async tick(): Promise<number> {
    const startedAt = this.now();
    const settings = await this.settings.current();
    let processed = 0;
    for (let i = 0; i < DISPATCH_TICK_MAX_JOBS; i += 1) {
      const outcome = await this.processNext(settings);
      if (!outcome) break;
      processed += 1;
    }
    const nowMs = this.now().getTime();
    if (nowMs - this.lastReconcileAt >= DISPATCH_RECONCILE_EVERY_MS) {
      this.lastReconcileAt = nowMs;
      try {
        // DP-09: gateway ijarani yangilamay qo'ydi — qo'lda ishlar avtomatikka.
        await this.runtime?.resumeIfLeaseExpired();
        await this.jobs.reconcile();
      } catch (error) {
        this.logger.warn(
          `Sverka bajarilmadi (${(error as Error)?.message ?? 'xato'}) — keyingi turda`,
        );
      }
    }
    if (
      this.runtime &&
      nowMs - this.lastHeartbeatAt >= DISPATCH_TICK_HEARTBEAT_MS
    ) {
      this.lastHeartbeatAt = nowMs;
      await this.runtime
        .heartbeat('j01', { startedAt, processed })
        .catch((error) =>
          this.logger.warn(
            `J-01 yurak urishi yozilmadi: ${(error as Error)?.message ?? 'xato'}`,
          ),
        );
    }
    return processed;
  }

  /** Muddati kelgan bitta ishni oladi (`SKIP LOCKED`) va qayta ishlaydi. */
  async processNext(
    settings: DispatchSettings,
  ): Promise<{ order_id: string; outcome: DispatchJobOutcome } | null> {
    return this.dataSource.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const now = this.now();
      const [job] = await manager.query<JobRow[]>(
        `SELECT ${JOB_COLUMNS} FROM ${tables.job} j
          WHERE j."status" IN ('searching', 'offered')
            AND j."mode" = 'auto'
            AND (
              j."next_action_at" <= $1
              OR (j."escalated_at" IS NULL AND j."escalate_at" <= $1)
              OR (j."status" = 'offered' AND NOT EXISTS (
                    SELECT 1 FROM ${tables.offer} o
                     WHERE o."order_id" = j."order_id" AND o."status" = 'pending'))
            )
          ORDER BY j."priority" DESC, j."next_action_at" ASC NULLS FIRST, j."order_id"
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
        [now],
      );
      if (!job) return null;
      await manager.query('SAVEPOINT dispatch_job_step');
      try {
        const outcome = await this.processJob(
          manager,
          tables,
          job,
          settings,
          now,
        );
        await manager.query('RELEASE SAVEPOINT dispatch_job_step');
        return { order_id: job.order_id, outcome };
      } catch (error) {
        await manager.query('ROLLBACK TO SAVEPOINT dispatch_job_step');
        this.logger.error(
          `Ish ${job.order_id} qayta ishlanmadi: ${(error as Error)?.message ?? 'xato'}`,
        );
        await manager.query(
          `UPDATE ${tables.job} SET "next_action_at" = $2 WHERE "order_id" = $1`,
          [job.order_id, new Date(now.getTime() + ERROR_RETRY_MS)],
        );
        return { order_id: job.order_id, outcome: 'error' as const };
      }
    });
  }

  /** Qulflangan bitta ish (yuqoridagi 1–5 qadamlar). */
  async processJob(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    settings: DispatchSettings,
    now: Date,
  ): Promise<DispatchJobOutcome> {
    const steps = settings.radius_steps_m;
    // 1. ochiq taklif
    if (job.status === 'offered') {
      const [pending] = await manager.query<OfferRow[]>(
        `SELECT ${OFFER_COLUMNS} FROM ${tables.offer}
          WHERE "order_id" = $1 AND "status" = 'pending' LIMIT 1`,
        [job.order_id],
      );
      if (pending && new Date(pending.expires_at).getTime() > now.getTime()) {
        await this.maybeEscalate(manager, tables, job, steps, now);
        await manager.query(
          `UPDATE ${tables.job} SET "next_action_at" = $2 WHERE "order_id" = $1`,
          [job.order_id, capNextAction(job, new Date(pending.expires_at))],
        );
        return 'waiting_offer';
      }
      if (pending) {
        await this.assign.withdrawPending(
          manager,
          tables,
          job.order_id,
          'expired',
          now,
        );
      }
    }

    // 2. eskalatsiya (qidiruv davom etadi)
    await this.maybeEscalate(manager, tables, job, steps, now);

    // 3. ish kuni oxiri
    const ctx = await this.candidates.context(now);
    if (!ctx.offerWindowOpen) {
      await this.saveSearching(
        manager,
        tables,
        job,
        capNextAction(job, new Date(now.getTime() + AFTER_CUTOFF_RETRY_MS)),
        now,
      );
      return 'after_cutoff';
    }

    // 4. radius
    const plan = planDispatchRadius({
      radiusM: job.radius_m,
      radiusAttempts: job.radius_attempts,
      steps,
      attemptsPerRadius: settings.attempts_per_radius,
    });
    job.radius_m = plan.radius_m;
    job.radius_attempts = plan.radius_attempts;
    let eligible = await this.candidates.find(
      manager,
      tables,
      job,
      job.radius_m,
      settings,
      ctx,
    );
    while (!eligible.length) {
      const next = planDispatchRadius({
        radiusM: job.radius_m,
        radiusAttempts: job.radius_attempts,
        steps,
        attemptsPerRadius: settings.attempts_per_radius,
        noCandidates: true,
      });
      if (!next.expanded) break;
      job.radius_m = next.radius_m;
      job.radius_attempts = 0;
      eligible = await this.candidates.find(
        manager,
        tables,
        job,
        job.radius_m,
        settings,
        ctx,
      );
    }
    if (!eligible.length) {
      await this.saveSearching(
        manager,
        tables,
        job,
        capNextAction(
          job,
          new Date(now.getTime() + settings.idle_retry_seconds * 1000),
        ),
        now,
      );
      return 'no_candidates';
    }

    // 5. ball va taklif / biriktirish
    const ranked = await this.candidates.rank(
      manager,
      tables,
      job,
      eligible,
      settings,
      now,
    );
    for (const candidate of ranked) {
      const earning = buildDispatchEarningSnapshot({
        job: candidateJobOf(job),
        pickupDistanceM: candidate.evaluation.pickup_distance_m,
      });
      if (candidate.profile.employment_type === 'staff') {
        const assigned = await this.assign.forceAssign(manager, tables, job, {
          courierId: candidate.state.courier_id,
          assignedBy: 'auto',
          actor: { id: null, role: 'system' },
          ackSeconds: settings.staff_ack_seconds,
          maxActive: settings.max_active_city_orders,
          now,
          earning,
        });
        if (assigned) return 'assigned';
        continue;
      }
      const offer = await this.assign.createOffer(manager, tables, job, {
        courierId: candidate.state.courier_id,
        kind: 'auto',
        ttlSeconds: settings.offer_ttl_seconds,
        now,
        score: {
          score: candidate.scored.score,
          eta_seconds: candidate.scored.eta_seconds,
          eta_source: candidate.scored.eta_source,
          pickup_distance_m: candidate.evaluation.pickup_distance_m,
          today_orders: candidate.scored.today_orders,
          acceptance_rate: candidate.scored.acceptance_rate,
          radius_m: job.radius_m,
        },
        earning,
        createdBy: null,
      });
      if (offer) return 'offered';
    }
    await this.saveSearching(
      manager,
      tables,
      job,
      capNextAction(job, new Date(now.getTime() + BUSY_RETRY_MS)),
      now,
    );
    return 'all_busy';
  }

  /** T-03: chegaradan o'tgan — bir marta (`escalated_at`), radius eng kattasi. */
  private async maybeEscalate(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    steps: readonly number[],
    now: Date,
  ): Promise<boolean> {
    if (job.escalated_at || !job.escalate_at) return false;
    if (new Date(job.escalate_at).getTime() > now.getTime()) return false;
    const maxRadius = steps[steps.length - 1];
    await manager.query(
      `UPDATE ${tables.job} SET
          "escalated_at" = $2,
          "radius_m" = GREATEST("radius_m", $3::int),
          "radius_attempts" = 0,
          "version" = "version" + 1,
          "updated_at" = $2
        WHERE "order_id" = $1`,
      [job.order_id, now, maxRadius],
    );
    job.escalated_at = now;
    job.radius_m = Math.max(job.radius_m, maxRadius);
    job.radius_attempts = 0;
    job.version += 1;
    await this.events.orderCommand(manager, TEZKOR_CITY_ORDER_CMD.escalate, {
      order_id: job.order_id,
      escalated_at: now.toISOString(),
      reason_code: 'courier_not_found',
      request_id: `dispatch:escalate:${job.order_id}`,
    });
    await this.events.notifyDispatchers(manager, RT.jobEscalated, {
      order_id: job.order_id,
      service_level: job.service_level,
      escalated_at: now.toISOString(),
    });
    return true;
  }

  private async saveSearching(
    manager: EntityManager,
    tables: DispatchTables,
    job: JobRow,
    nextActionAt: Date,
    now: Date,
  ): Promise<void> {
    await manager.query(
      `UPDATE ${tables.job} SET
          "status" = 'searching',
          "radius_m" = $2,
          "radius_attempts" = $3,
          "next_action_at" = $4,
          "updated_at" = $5
        WHERE "order_id" = $1`,
      [job.order_id, job.radius_m, job.radius_attempts, nextActionAt, now],
    );
  }
}
