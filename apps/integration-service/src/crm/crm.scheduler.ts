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
import { CrmService } from './crm.service';

/**
 * CRM bitimlari — HAR DAQIQA (sukut):
 *  1. osilib qolgan `pending` va vaqtinchalik sabab bilan o'tkazilgan
 *     bitimlarni qayta ishlash (`CrmService.retryDue`);
 *  2. 30 kundan eski `crm_deal_events` qatorlarini tozalash (soatiga bir).
 *
 * `CarrierActivityScheduler` naqshi: `CRM_CRON_ENABLED=false` bilan
 * o'chadi, xato cron'ni o'ldirmaydi. Ikki replikada bitim ikki marta
 * ishlanishi mumkin — `inbound_deal_refs` UNIQUE to'sig'i ikkinchi
 * buyurtmani yaratmaydi.
 */
@Injectable()
export class CrmScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CrmScheduler.name);
  private static readonly JOB_NAME = 'integration.crm.deals';
  private running = false;
  private lastPurgeAt = 0;
  private job?: CronJob;

  constructor(
    @Inject(CrmService) private readonly crm: CrmService,
    @Inject(SchedulerRegistry) private readonly scheduler: SchedulerRegistry,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (!this.config.get<boolean>('CRM_CRON_ENABLED', true)) {
      this.logger.warn(
        'CRM_CRON_ENABLED=false — CRM qayta urinish va tozalash o`chiq.',
      );
      return;
    }
    const expression = this.config.get<string>('CRM_CRON_EXPR', '0 * * * * *');
    this.job = new CronJob(expression, () => {
      void this.tick();
    });
    this.scheduler.addCronJob(CrmScheduler.JOB_NAME, this.job);
    this.job.start();
    this.logger.log(`crm deals cron started: cron='${expression}'`);
  }

  onModuleDestroy(): void {
    try {
      void this.job?.stop();
    } catch {
      // allaqachon to'xtagan
    }
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      try {
        const due = await this.crm.retryDue(now);
        if (due > 0) this.logger.log(`crm deals retry: scheduled=${due}`);
      } catch (err) {
        this.fail('retryDue', err);
      }
      if (now.getTime() - this.lastPurgeAt >= 60 * 60 * 1000) {
        this.lastPurgeAt = now.getTime();
        try {
          const deleted = await this.crm.purgeExpired(now);
          if (deleted > 0)
            this.logger.log(`crm deal events purge: deleted=${deleted}`);
        } catch (err) {
          this.fail('purgeExpired', err);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private fail(step: string, err: unknown): void {
    const error = err as Error;
    this.logger.error(
      `crm scheduler ${step} crashed: ${error?.message ?? String(err)}`,
      error?.stack,
    );
    captureException(error, { source: `CrmScheduler.${step}` });
  }
}
