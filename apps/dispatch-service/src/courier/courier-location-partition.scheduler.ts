import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { captureException } from '@app/common';
import {
  CourierLocationService,
  type PartitionMaintenanceResult,
} from './courier-location.service';

const JOB_NAME = 'dispatch.courier_location.partitions';
/** J-29: har kuni 04:00 (Toshkent) — kam yuklama payti. */
export const COURIER_LOCATION_PARTITION_CRON = '0 4 * * *';

/**
 * Elchi Tezkor (BE-03 PR-A) — J-29 (GPS qismi): `courier_location`
 * bo'limlari. Ishga tushganda va har kuni 04:00 da: bugun + 3 kun
 * bo'limlari yaratiladi, saqlash muddatidan eski bo'limlar o'chiriladi.
 * Bir nechta replika — SQL funksiyasi o'zi `pg_advisory_xact_lock` oladi
 * (natija bir xil, ikkinchi chaqiruv bo'sh). `DISPATCH_PARTITION_SCHEDULER=off`
 * — cron o'chiq (qabul qilish yo'q bo'limni baribir o'zi yaratadi).
 */
@Injectable()
export class CourierLocationPartitionScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(CourierLocationPartitionScheduler.name);
  private running = false;
  private shuttingDown = false;
  private job?: CronJob;

  constructor(
    private readonly locations: CourierLocationService,
    private readonly scheduler: SchedulerRegistry,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    const flag = String(
      this.config.get<string>('DISPATCH_PARTITION_SCHEDULER') ?? '',
    )
      .trim()
      .toLowerCase();
    if (flag === 'off') {
      this.logger.warn(
        "DISPATCH_PARTITION_SCHEDULER=off — GPS bo'limlari cron'i o'chiq",
      );
      return;
    }
    this.job = CronJob.from({
      cronTime: COURIER_LOCATION_PARTITION_CRON,
      onTick: () => void this.tick(),
      start: false,
      timeZone: 'Asia/Tashkent',
    });
    this.scheduler.addCronJob(JOB_NAME, this.job);
    this.job.start();
    // Ishga tushishda ham (deploy kechasi o'tkazib yuborilgan bo'lsa).
    void this.tick();
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    try {
      if (this.job) void this.job.stop();
    } catch {
      // to'xtatishdagi xato muhim emas
    }
  }

  async tick(): Promise<PartitionMaintenanceResult | null> {
    if (this.running || this.shuttingDown) return null;
    this.running = true;
    try {
      const result = await this.locations.maintainPartitions();
      if (result.created.length || result.dropped.length) {
        this.logger.log(
          `courier_location bo'limlari: yaratildi [${result.created.join(', ')}], ` +
            `o'chirildi [${result.dropped.join(', ')}], saqlash ${
              result.retention_days ?? "noma'lum (o'chirish o'tkazildi)"
            } kun`,
        );
      }
      if (result.retention_days === null) {
        this.logger.warn(
          "tezkor_settings.storage o'qilmadi — eski GPS bo'limlari bu safar o'chirilmadi",
        );
      }
      return result;
    } catch (error) {
      const e = error as Error;
      this.logger.error(
        `courier_location bo'limlari yiqildi: ${e.message}`,
        e.stack,
      );
      captureException(e, { source: 'CourierLocationPartitionScheduler.tick' });
      return null;
    } finally {
      this.running = false;
    }
  }
}
