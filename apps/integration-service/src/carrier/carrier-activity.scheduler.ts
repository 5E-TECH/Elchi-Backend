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
import { CarrierActivityService } from './carrier-activity.service';

/**
 * Carrier API faolligi — SOATLIK (2026-12-03):
 *  1. «Skan bor, natija yo'q» — admin Telegram guruhiga akkaunt uchun kuniga
 *     bitta xabar (`CarrierActivityService.alertNoResults`);
 *  2. 7 kundan eski so'rovlar jurnali tozalanadi (`purgeExpired`).
 *
 * `PartnerWebhookDigestScheduler` naqshi: env bilan o'chiriladi, ifoda
 * sozlanadi, xato cron'ni o'ldirmaydi (log + Sentry). Ikki replika —
 * ogohlantirish shartli UPDATE bilan bitta marta, tozalash takrori zararsiz.
 */
@Injectable()
export class CarrierActivityScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CarrierActivityScheduler.name);
  private static readonly JOB_NAME = 'integration.carrier.activity';

  private running = false;
  private job?: CronJob;

  constructor(
    @Inject(CarrierActivityService)
    private readonly activity: CarrierActivityService,
    @Inject(SchedulerRegistry)
    private readonly scheduler: SchedulerRegistry,
    @Inject(ConfigService)
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const enabled = this.config.get<boolean>(
      'CARRIER_ACTIVITY_CRON_ENABLED',
      true,
    );
    if (!enabled) {
      this.logger.warn(
        'CARRIER_ACTIVITY_CRON_ENABLED=false — carrier ogohlantirishi va jurnal tozalash o`chiq.',
      );
      return;
    }
    const expression = this.config.get<string>(
      'CARRIER_ACTIVITY_CRON_EXPR',
      '0 7 * * * *',
    );
    this.job = new CronJob(expression, () => {
      void this.tick();
    });
    this.scheduler.addCronJob(
      CarrierActivityScheduler.JOB_NAME,
      this.job as never,
    );
    this.job.start();
    this.logger.log(`carrier activity cron started: cron='${expression}'`);
  }

  onModuleDestroy(): void {
    if (this.job) {
      try {
        void this.job.stop();
      } catch {
        // Already stopped — ignore.
      }
    }
  }

  /** Bitta ishga tushish. Har qadam alohida: biri yiqilsa ikkinchisi ishlaydi. */
  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      try {
        const res = await this.activity.alertNoResults(now);
        if (res.alerted.length) {
          this.logger.log(
            `carrier no-result alerts: candidates=${res.candidates} alerted=${res.alerted.join(',')}`,
          );
        }
      } catch (err) {
        this.fail('alertNoResults', err);
      }
      try {
        const deleted = await this.activity.purgeExpired(now);
        if (deleted > 0) {
          this.logger.log(`carrier request log purge: deleted=${deleted}`);
        }
      } catch (err) {
        this.fail('purgeExpired', err);
      }
    } finally {
      this.running = false;
    }
  }

  private fail(step: string, err: unknown): void {
    const error = err as Error;
    this.logger.error(
      `carrier activity ${step} crashed: ${error?.message ?? String(err)}`,
      error?.stack,
    );
    captureException(error, { source: `CarrierActivityScheduler.${step}` });
  }
}
