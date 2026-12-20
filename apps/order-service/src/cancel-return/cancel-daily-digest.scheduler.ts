import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CancelDailyDigestService,
  type CancelDailyDigestResult,
} from './cancel-daily-digest.service';
import {
  cancelDailyDigestSlot,
  readCancelDailyDigestConfig,
  type CancelDailyDigestConfig,
} from './cancel-daily-digest';

/** Tik oralig'i — 10 daqiqa (kunlik yugurish shu tiklardan birida). */
export const CANCEL_DAILY_DIGEST_TICK_MS = 10 * 60_000;

/**
 * Kuniga BIR marta (Toshkent `CANCEL_DAILY_DIGEST_TIME`, sukut 20:00; yuborish
 * oynasi 2 soat) — marketlarga kunlik bekorlar jamlanmasi.
 *
 * order-service'da ScheduleModule yo'q — oddiy interval (unref). «Bajarildi»
 * belgisi faqat xotirada (tejash uchun); takrordan haqiqiy himoya — advisory
 * qulf va barqaror `client_request_id` (`CancelDailyDigestService`).
 */
@Injectable()
export class CancelDailyDigestScheduler
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(CancelDailyDigestScheduler.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private doneDay: string | null = null;

  constructor(
    private readonly digest: CancelDailyDigestService,
    private readonly config: ConfigService,
  ) {}

  settings(): CancelDailyDigestConfig {
    return readCancelDailyDigestConfig((key) => this.config.get<unknown>(key));
  }

  onModuleInit(): void {
    const { enabled, runMinute } = this.settings();
    if (!enabled) {
      this.logger.log(
        "Kunlik bekorlar jamlanmasi O'CHIQ (CANCEL_DAILY_DIGEST_ENABLED=false)",
      );
      return;
    }
    const time = [Math.floor(runMinute / 60), runMinute % 60]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');
    this.logger.log(
      `Kunlik bekorlar jamlanmasi yoqilgan: har kuni ${time} (Toshkent)`,
    );
    this.timer = setInterval(
      () => void this.tick(),
      CANCEL_DAILY_DIGEST_TICK_MS,
    );
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now: Date = new Date()): Promise<CancelDailyDigestResult | null> {
    const settings = this.settings();
    if (!settings.enabled || this.running) return null;
    const slot = cancelDailyDigestSlot(now, settings);
    if (!slot || this.doneDay === slot.day) return null;
    this.running = true;
    try {
      const result = await this.digest.run(slot, now);
      // Qulf boshqa replikada bo'lsa — keyingi tikda yana tekshiriladi.
      if (result.locked) this.doneDay = slot.day;
      return result;
    } catch (error) {
      this.logger.warn(
        `Kunlik bekorlar jamlanmasi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    } finally {
      this.running = false;
    }
  }
}
