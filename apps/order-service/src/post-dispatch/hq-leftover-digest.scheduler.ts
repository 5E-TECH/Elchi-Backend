import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  HqLeftoverDigestService,
  type HqLeftoverDigestResult,
} from './hq-leftover-digest.service';
import {
  hqLeftoverDigestSlot,
  readHqLeftoverDigestConfig,
} from './hq-leftover-digest';

/** Tik oralig'i — 10 daqiqa (ish kuni boshidagi 2 soatlik oynada yuguradi). */
export const HQ_LEFTOVER_DIGEST_TICK_MS = 10 * 60_000;

/**
 * TC7: ish kuni almashganda (Toshkent, `intake.day_change_time`) — Bosh
 * ofisda qolib ketganlar haqida BITTA eslatma. order-service'da
 * ScheduleModule yo'q — oddiy interval (unref). «Bajarildi» belgisi faqat
 * xotirada; takrordan haqiqiy himoya — advisory qulf va barqaror
 * `client_request_id` (`HqLeftoverDigestService`).
 */
@Injectable()
export class HqLeftoverDigestScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HqLeftoverDigestScheduler.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private doneDay: string | null = null;

  constructor(
    private readonly digest: HqLeftoverDigestService,
    private readonly config: ConfigService,
  ) {}

  private enabled(): boolean {
    return readHqLeftoverDigestConfig((key) => this.config.get<unknown>(key))
      .enabled;
  }

  onModuleInit(): void {
    if (!this.enabled()) {
      this.logger.log(
        "Bosh ofis qoldiqlari eslatmasi O'CHIQ (HQ_LEFTOVER_DIGEST_ENABLED=false)",
      );
      return;
    }
    this.logger.log(
      'Bosh ofis qoldiqlari eslatmasi yoqilgan: har ish kuni boshida',
    );
    this.timer = setInterval(
      () => void this.tick(),
      HQ_LEFTOVER_DIGEST_TICK_MS,
    );
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now: Date = new Date()): Promise<HqLeftoverDigestResult | null> {
    if (!this.enabled() || this.running) return null;
    const slot = hqLeftoverDigestSlot(now);
    if (!slot || this.doneDay === slot.day) return null;
    this.running = true;
    try {
      const result = await this.digest.run(slot, now);
      // Qulf boshqa replikada bo'lsa — keyingi tikda yana tekshiriladi.
      if (result.locked) this.doneDay = slot.day;
      return result;
    } catch (error) {
      this.logger.warn(
        `Bosh ofis qoldiqlari eslatmasi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    } finally {
      this.running = false;
    }
  }
}
