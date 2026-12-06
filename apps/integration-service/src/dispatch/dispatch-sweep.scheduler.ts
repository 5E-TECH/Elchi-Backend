import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { captureException } from '@app/common';
import { IntegrationServiceService } from '../integration-service.service';

/**
 * 2-XIL YETKAZUVCHI — DAVRIY NAVBAT TEKSHIRUVI (2026-12-06).
 *
 * Avtomatik jo'natish hodisaga tayanadi (`integration.dispatch.courier_changed`,
 * order-service outbox). Hodisa yo'qolsa (integration-service o'sha payt
 * yiqilgan, xabar ack qilingan, xato) posilka kuryerda «yo'lda» qotib
 * qolardi. Bu ishchi har faol, avtomatik jo'natishi yoqiq ulanish uchun
 * kuryerga biriktirilgan, lekin navbatda UMUMAN qatori yo'q posilkalarni
 * navbatga qo'yadi (`IntegrationServiceService.sweepCarrierDispatch`).
 * Navbatga qo'yish idempotent (buyurtma bo'yicha noyob qator) — ko'p
 * replika bir vaqtda yursa ham posilka ikki marta qo'yilmaydi.
 *
 * Env (`DispatchQueueScheduler` naqshi):
 *  - `DISPATCH_SWEEP_ENABLED` (sukut true; `false` — o'chiq);
 *  - `DISPATCH_SWEEP_CRON_EXPR` (sukut har 10 daqiqa);
 *  - `DISPATCH_SWEEP_LOOKBACK_HOURS` (sukut 72, 1..720) — shundan eski
 *    biriktirishlar ko'rilmaydi (ulanish yaratilishidan oldingilari ham);
 *  - `DISPATCH_SWEEP_LIMIT` (sukut 200, 1..500) — ulanish bo'yicha bir
 *    yurishda ko'riladigan buyurtmalar.
 */
@Injectable()
export class DispatchSweepScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DispatchSweepScheduler.name);
  private static readonly JOB_NAME = 'integration.dispatch_sweep.tick';
  private static readonly SHUTDOWN_TIMEOUT_MS = 25_000;

  private running = false;
  private shuttingDown = false;
  private job?: CronJob;

  constructor(
    @Inject(IntegrationServiceService)
    private readonly integrationService: IntegrationServiceService,
    @Inject(SchedulerRegistry)
    private readonly scheduler: SchedulerRegistry,
    @Inject(ConfigService)
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const enabled = this.config.get<boolean | string>(
      'DISPATCH_SWEEP_ENABLED',
      true,
    );
    if (enabled === false || String(enabled).toLowerCase() === 'false') {
      this.logger.warn(
        "DISPATCH_SWEEP_ENABLED=false — 2-xil navbat tekshiruvi o'chiq (faqat hodisa bilan jo'natiladi)",
      );
      return;
    }
    const expression = this.config.get<string>(
      'DISPATCH_SWEEP_CRON_EXPR',
      '0 */10 * * * *',
    );
    this.job = new CronJob(expression, () => {
      void this.tick();
    });
    this.scheduler.addCronJob(DispatchSweepScheduler.JOB_NAME, this.job);
    this.job.start();
    this.logger.log(
      `dispatch sweep scheduler started: cron='${expression}', lookback=${this.lookbackHours()}h, limit=${this.limit()}`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.job) {
      try {
        void this.job.stop();
      } catch {
        // Already stopped — ignore.
      }
    }
    const deadline = Date.now() + DispatchSweepScheduler.SHUTDOWN_TIMEOUT_MS;
    while (this.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Bitta yurish. Xatolar yutiladi (log + Sentry) — cron o'lmasin. */
  async tick(): Promise<void> {
    if (this.running || this.shuttingDown) return;
    this.running = true;
    try {
      const result = await this.integrationService.sweepCarrierDispatch({
        lookbackHours: this.lookbackHours(),
        limit: this.limit(),
      });
      if ((result?.queued ?? 0) > 0 || (result?.failed ?? 0) > 0) {
        this.logger.log(`dispatch sweep: ${JSON.stringify(result)}`);
      }
    } catch (err) {
      const error = err as Error;
      this.logger.error(
        `dispatch sweep crashed: ${error.message}`,
        error.stack,
      );
      captureException(error, { source: 'DispatchSweepScheduler.tick' });
    } finally {
      this.running = false;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  private lookbackHours(): number {
    const raw = Number(this.config.get('DISPATCH_SWEEP_LOOKBACK_HOURS', 72));
    return Math.max(1, Math.min(720, Math.trunc(raw) || 72));
  }

  private limit(): number {
    const raw = Number(this.config.get('DISPATCH_SWEEP_LIMIT', 200));
    return Math.max(1, Math.min(500, Math.trunc(raw) || 200));
  }
}
