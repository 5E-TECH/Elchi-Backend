import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { SalaryService } from './salary.service';

const JOB_NAME = 'finance-salary-accrual';
/** Har kuni 00:05 (Toshkent): kuni kelgan oyliklar xodim hisobiga. */
export const SALARY_ACCRUAL_CRON = '0 5 0 * * *';
/** Ishga tushgandan keyin bir marta (o'tkazib yuborilgan kunlar uchun). */
const STARTUP_DELAY_MS = 60_000;

/**
 * (2026-12-07) Oylik hisoblash: davr tugagan kuni xodim hisobiga oylik
 * qo'shiladi. Takror yurish xavfsiz (`accrual:<user>:<davr oxiri>` kaliti),
 * replikalar orasida — advisory qulf. `FINANCE_SALARY_ACCRUAL=off` — o'chiq.
 */
@Injectable()
export class SalaryAccrualScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SalaryAccrualScheduler.name);
  private job?: CronJob;
  private startupTimer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly salary: SalaryService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly registry?: SchedulerRegistry,
  ) {}

  onModuleInit(): void {
    const flag = String(this.config?.get<string>('FINANCE_SALARY_ACCRUAL') ?? '')
      .trim()
      .toLowerCase();
    if (flag === 'off' || flag === 'false' || flag === '0') {
      this.logger.warn("FINANCE_SALARY_ACCRUAL=off — oylik hisoblash o'chiq");
      return;
    }
    this.job = CronJob.from({
      cronTime: SALARY_ACCRUAL_CRON,
      onTick: () => void this.tick(),
      start: false,
      timeZone: 'Asia/Tashkent',
    });
    try {
      this.registry?.addCronJob(JOB_NAME, this.job as never);
    } catch {
      // allaqachon ro'yxatda (hot reload)
    }
    this.job.start();
    this.startupTimer = setTimeout(() => void this.tick(), STARTUP_DELAY_MS);
    this.startupTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    try {
      if (this.job) void this.job.stop();
    } catch {
      // allaqachon to'xtagan
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.salary.accrueAll();
      if (result.locked && (result.entries || result.failed)) {
        this.logger.log(
          `Oylik hisoblandi: ${result.entries} yozuv, ${result.users} xodim, ${result.failed} xato`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Oylik hisoblash yiqildi: ${(error as Error)?.message ?? error}`,
      );
    } finally {
      this.running = false;
    }
  }
}
