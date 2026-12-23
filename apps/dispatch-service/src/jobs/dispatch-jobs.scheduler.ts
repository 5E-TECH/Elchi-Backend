import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import {
  DISPATCH_BACKGROUND_JOB_CRON,
  DISPATCH_BACKGROUND_JOB_ENV,
  captureException,
  dispatchFlagOff,
  type DispatchBackgroundJob,
} from '@app/common';
import { DispatchBackgroundService } from './dispatch-background.service';
import { DispatchRuntimeService } from './dispatch-runtime.service';

type ScheduledJob = Exclude<DispatchBackgroundJob, 'j01'>;

const JOB_LABELS: Readonly<Record<ScheduledJob, string>> = {
  j02: "J-02 «aloqa yo'q»",
  j06: "J-06 «Ko'rdim» muddati",
  j07: 'J-07 avto-tanaffus',
  j08: 'J-08 kun oxiri',
};

/** Natijadan «nechta qator o'zgardi» (yurak urishi uchun). */
function processedOf(result: unknown): number {
  if (!result || typeof result !== 'object') return 0;
  return Object.values(result as Record<string, unknown>).reduce<number>(
    (sum, value) => sum + (typeof value === 'number' ? value : 0),
    0,
  );
}

/**
 * Elchi Tezkor (BE-03 PR-C) — dispatch fon ishlari jadvali (Toshkent):
 * J-06 har 10 s, J-02 va J-07 har 30 s, J-08 har daqiqa (21:00 dan keyin
 * ishlaydi). Har yurish:
 *  - shu replikada oldingisi tugamagan bo'lsa — o'tkazib yuboriladi;
 *  - `pg_try_advisory_lock` (alohida ulanish) — boshqa replika yurgizayotgan
 *    bo'lsa — o'tkazib yuboriladi (bitta ishchi);
 *  - `dispatch_runtime.heartbeat:<ish>` yoziladi (J-35 ko'radi), xato —
 *    log + Sentry, keyingi yurishda qayta.
 * `DISPATCH_J02|J06|J07|J08=off` — shu ish, `DISPATCH_JOBS=off` — hammasi
 * o'chiq; `NODE_ENV=test` — hammasi o'chiq.
 */
@Injectable()
export class DispatchJobsScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(DispatchJobsScheduler.name);
  private readonly running = new Set<ScheduledJob>();
  private readonly crons = new Map<ScheduledJob, CronJob>();
  private shuttingDown = false;

  constructor(
    private readonly background: DispatchBackgroundService,
    private readonly runtime: DispatchRuntimeService,
    private readonly scheduler: SchedulerRegistry,
    private readonly config: ConfigService,
  ) {}

  /** Yoqilgan ishlar (env bo'yicha). */
  enabledJobs(): ScheduledJob[] {
    const nodeEnv = this.config.get<string>('NODE_ENV');
    if (dispatchFlagOff(this.config.get<string>('DISPATCH_JOBS'), nodeEnv)) {
      return [];
    }
    return (Object.keys(DISPATCH_BACKGROUND_JOB_ENV) as ScheduledJob[]).filter(
      (job) =>
        !dispatchFlagOff(
          this.config.get<string>(DISPATCH_BACKGROUND_JOB_ENV[job]),
          nodeEnv,
        ),
    );
  }

  onApplicationBootstrap(): void {
    const enabled = this.enabledJobs();
    const all = Object.keys(DISPATCH_BACKGROUND_JOB_ENV) as ScheduledJob[];
    const disabled = all.filter((job) => !enabled.includes(job));
    if (disabled.length) {
      this.logger.warn(
        `Dispatch fon ishlari o'chiq: ${disabled.map((job) => JOB_LABELS[job]).join(', ')}`,
      );
    }
    for (const job of enabled) {
      const cron = CronJob.from({
        cronTime: DISPATCH_BACKGROUND_JOB_CRON[job],
        onTick: () => void this.run(job),
        start: false,
        timeZone: 'Asia/Tashkent',
      });
      this.scheduler.addCronJob(`dispatch.${job}`, cron);
      this.crons.set(job, cron);
      cron.start();
    }
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    for (const cron of this.crons.values()) {
      try {
        void cron.stop();
      } catch {
        // to'xtatishdagi xato muhim emas
      }
    }
  }

  private execute(job: ScheduledJob): Promise<unknown> {
    switch (job) {
      case 'j02':
        return this.background.gpsSilence();
      case 'j06':
        return this.background.ackOverdue();
      case 'j07':
        return this.background.autoBreak();
      case 'j08':
        return this.background.dayEnd();
    }
  }

  /**
   * Bir yurish. Qaytaradi: natija (`null` — o'tkazib yuborildi: shu
   * replikada band, boshqa replikada qulf yoki xato).
   */
  async run(job: ScheduledJob): Promise<unknown> {
    if (this.shuttingDown || this.running.has(job)) return null;
    this.running.add(job);
    const startedAt = new Date();
    try {
      const outcome = await this.runtime.runExclusive(job, () =>
        this.execute(job),
      );
      if (!outcome.ran) return null;
      await this.runtime
        .heartbeat(job, { startedAt, processed: processedOf(outcome.result) })
        .catch(() => undefined);
      return outcome.result;
    } catch (error) {
      const e = error as Error;
      this.logger.error(`${JOB_LABELS[job]} yiqildi: ${e.message}`, e.stack);
      captureException(e, { source: `DispatchJobsScheduler.${job}` });
      await this.runtime
        .heartbeat(job, { startedAt, error: e.message })
        .catch(() => undefined);
      return null;
    } finally {
      this.running.delete(job);
    }
  }
}
