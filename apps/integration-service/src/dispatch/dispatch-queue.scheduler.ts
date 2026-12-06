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
 * 2-XIL YETKAZUVCHI — JO'NATISH NAVBATI ISHCHISI (2026-12-03).
 *
 * Posilka 2-xil ulanish kuryeriga biriktirilganda (order-service hodisasi)
 * qator `provider_shipments.dispatch_state = 'queued'` bo'ladi; Elchi bekor
 * qilsa — `cancel_pending`. Bu ishchi vaqti kelgan qatorlarni kompaniya
 * API'siga ketma-ket yuboradi (`IntegrationServiceService.processDispatchQueue`).
 * Hodisadan keyin servis o'zi ham tezlatadi (1,5 s), cron — xavfsizlik to'ri
 * va qayta urinishlar (2, 4, 6 … daqiqa) uchun.
 *
 * `ReconcileScheduler` naqshi: in-process bayroq (tick ustma-ust tushmaydi),
 * ko'p replika — qator darajasidagi shartli UPDATE «band qilish»,
 * graceful shutdown.
 *
 * Env: `DISPATCH_QUEUE_CRON_ENABLED` (sukut true), `DISPATCH_QUEUE_CRON_EXPR`
 * (sukut har 20 s), `DISPATCH_QUEUE_BATCH_SIZE` (sukut 30),
 * `DISPATCH_MAX_ATTEMPTS` (8), `DISPATCH_RETRY_DELAY_MS` (120000).
 */
@Injectable()
export class DispatchQueueScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DispatchQueueScheduler.name);
  private static readonly JOB_NAME = 'integration.dispatch_queue.tick';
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
      'DISPATCH_QUEUE_CRON_ENABLED',
      true,
    );
    if (enabled === false || String(enabled).toLowerCase() === 'false') {
      this.logger.warn(
        "DISPATCH_QUEUE_CRON_ENABLED=false — 2-xil jo'natish navbati faqat hodisadan keyin aylanadi (qayta urinishlar to'xtaydi)",
      );
      return;
    }
    const expression = this.config.get<string>(
      'DISPATCH_QUEUE_CRON_EXPR',
      '*/20 * * * * *',
    );
    this.job = new CronJob(expression, () => {
      void this.tick();
    });
    this.scheduler.addCronJob(
      DispatchQueueScheduler.JOB_NAME,
      this.job as never,
    );
    this.job.start();
    this.logger.log(
      `dispatch queue scheduler started: cron='${expression}', batch=${this.batchSize()}`,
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
    const deadline = Date.now() + DispatchQueueScheduler.SHUTDOWN_TIMEOUT_MS;
    while (this.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Bitta tick. Xatolar yutiladi (log + Sentry) — cron o'lmasin. */
  async tick(): Promise<void> {
    if (this.running || this.shuttingDown) return;
    this.running = true;
    try {
      const result = (await this.integrationService.processDispatchQueue(
        this.batchSize(),
      )) as Record<string, unknown>;
      const claimed = Number(result?.claimed ?? 0);
      if (claimed > 0) {
        this.logger.log(`dispatch queue tick: ${JSON.stringify(result)}`);
      }
    } catch (err) {
      const error = err as Error;
      this.logger.error(
        `dispatch queue tick crashed: ${error.message}`,
        error.stack,
      );
      captureException(error, { source: 'DispatchQueueScheduler.tick' });
    } finally {
      this.running = false;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  private batchSize(): number {
    const raw = this.config.get<number>('DISPATCH_QUEUE_BATCH_SIZE', 30);
    return Math.max(1, Math.min(200, Number(raw) || 30));
  }
}
