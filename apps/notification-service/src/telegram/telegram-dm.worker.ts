import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { TelegramDmService } from './telegram-dm.service';

/** Identity / baza shuncha urinishda (~35 daqiqa) javob bermasa — `failed`. */
export const DM_MAX_ATTEMPTS = 12;
/** Xabar jarayonni qayta-qayta yiqitsa (masalan fayl) — tezroq to'xtaydi. */
export const DM_MAX_CRASHES = 3;
const MAX_RETRY_MS = 5 * 60_000;
/** To'xtashda ketayotgan xabarlar kutiladi (docker stop — 10 s). */
const STOP_WAIT_MS = 8_000;

interface DmJob {
  notification_id: string;
  attempts: number;
  /** Da'vo qiymati: ish faqat o'z da'vosi bilan yopiladi. */
  version: string;
  stale: boolean;
}

interface Lane {
  media: boolean;
  batch: number;
  /** Jarayon o'lib qolgan bo'lsa ish shuncha vaqtdan keyin qayta olinadi. */
  staleMs: number;
  runners: number;
  running: number;
}

const rowsOf = <T>(result: unknown): T[] => {
  if (!Array.isArray(result)) return [];
  // pg UPDATE … RETURNING: TypeORM `query` → rows yoki [rows, count].
  if (Array.isArray(result[0])) return result[0] as T[];
  return result as T[];
};

/**
 * Shaxsiy Telegram xabarlari ishchisi (`telegram_dm_jobs`, migratsiya
 * 1716000000302). Umumiy RMQ navbatidan alohida: katta video yoki Telegram
 * chegarasi boshqa bildirishnomalarni to'xtatmaydi.
 *
 *  - matn va faylli xabarlar — alohida yo'lakda;
 *  - bitta partiyada bir odamga bitta xabar: birovning 50 ta xabari
 *    boshqalarni kuttirmaydi (shaxsiy chatga ~1 xabar/s);
 *  - identity javob bermasa — keyinroq qayta; jarayon o'lsa — ish qaytadi.
 */
@Injectable()
export class TelegramDmWorker implements OnModuleDestroy {
  private readonly logger = new Logger(TelegramDmWorker.name);
  private readonly lanes: Lane[] = [
    { media: false, batch: 25, staleMs: 2 * 60_000, runners: 2, running: 0 },
    { media: true, batch: 1, staleMs: 5 * 60_000, runners: 3, running: 0 },
  ];
  /** Shu jarayonda yuborilayotganlar — uzoq ketsa ham «qotgan» emas. */
  private readonly inFlight = new Set<string>();
  private readonly active = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly dm: TelegramDmService,
  ) {}

  async onModuleDestroy() {
    this.stopped = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(this.active),
      new Promise((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  @Interval('telegram-dm', 2_000)
  async processDue(): Promise<number> {
    const runs = this.lanes.map((lane) => this.drain(lane));
    for (const run of runs) {
      this.active.add(run);
      void run.finally(() => this.active.delete(run));
    }
    return (await Promise.all(runs)).reduce((sum, count) => sum + count, 0);
  }

  /** Yo'lakdagi ishlar tugaguncha; xato tashlamaydi. */
  private async drain(lane: Lane): Promise<number> {
    if (lane.running >= lane.runners) return 0;
    lane.running += 1;
    let total = 0;
    try {
      while (!this.stopped) {
        const jobs = await this.claim(lane);
        if (!jobs.length) break;
        await this.work(jobs);
        total += jobs.length;
      }
    } catch (error) {
      this.logger.error(
        `telegram DM ishchisi: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      lane.running -= 1;
    }
    return total;
  }

  private async claim(lane: Lane): Promise<DmJob[]> {
    return rowsOf<DmJob>(
      await this.dataSource.query(
        `WITH due AS (
           SELECT DISTINCT ON ("recipient_id")
                  "notification_id", "claimed_at", "created_at"
             FROM "notification_schema"."telegram_dm_jobs"
            WHERE "has_media" = $1
              AND (("claimed_at" IS NULL AND "next_attempt_at" <= now())
                   OR ("claimed_at" < now() - ($2::int * interval '1 millisecond')
                       AND "notification_id" <> ALL($3::bigint[])))
            ORDER BY "recipient_id", "created_at", "notification_id"
         ), picked AS (
           SELECT * FROM due ORDER BY "created_at", "notification_id" LIMIT $4
         )
         UPDATE "notification_schema"."telegram_dm_jobs" j
            SET "claimed_at" = now(), "attempts" = j."attempts" + 1
           FROM picked p
          WHERE j."notification_id" = p."notification_id"
            AND j."claimed_at" IS NOT DISTINCT FROM p."claimed_at"
         RETURNING j."notification_id", j."attempts",
                   j."claimed_at"::text AS "version",
                   p."claimed_at" IS NOT NULL AS "stale"`,
        [lane.media, lane.staleMs, [...this.inFlight], lane.batch],
      ),
    );
  }

  private async work(jobs: DmJob[]): Promise<void> {
    const ids = jobs.map((job) => String(job.notification_id));
    const pick = (test: (job: DmJob) => boolean) =>
      ids.filter((_, index) => test(jobs[index]));
    const spent = (job: DmJob) =>
      Number(job.attempts) > (job.stale ? DM_MAX_CRASHES : DM_MAX_ATTEMPTS);
    const [{ version }] = jobs;
    for (const id of ids) this.inFlight.add(id);
    try {
      try {
        await this.dm.giveUp(pick(spent), 'delivery_unavailable');
        await this.dm.deliver({
          notification_ids: pick((job) => !spent(job)),
          reclaimed_ids: pick((job) => job.stale),
        });
      } catch (error) {
        await this.retryLater(ids, version, error);
        return;
      }
      // Xabarlar ketdi: bu DELETE yiqilsa ish da'voda qoladi va keyin holati
      // tekshirilib yopiladi (`retryLater` uni qayta yuborardi). Shu orada
      // qator yangi xabar bilan qayta navbatga tushgan bo'lsa (`claimed_at`
      // NULL bo'lgan) — ish qoladi.
      await this.dataSource.query(
        `DELETE FROM "notification_schema"."telegram_dm_jobs"
          WHERE "notification_id" = ANY($1::bigint[])
            AND "claimed_at" = $2::timestamptz`,
        [ids, version],
      );
    } finally {
      for (const id of ids) this.inFlight.delete(id);
    }
  }

  /** `deliver` faqat yuborishdan OLDIN xato tashlaydi — takror xabar bo'lmaydi. */
  private async retryLater(ids: string[], version: string, error: unknown) {
    this.logger.warn(
      `telegram DM kechikdi (${ids.length} ta): ${error instanceof Error ? error.message : String(error)}`,
    );
    await this.dataSource.query(
      `UPDATE "notification_schema"."telegram_dm_jobs"
          SET "claimed_at" = NULL,
              "next_attempt_at" = now() + least(
                5000 * power(2, "attempts" - 1), $3::int) * interval '1 millisecond'
        WHERE "notification_id" = ANY($1::bigint[])
          AND "claimed_at" = $2::timestamptz`,
      [ids, version, MAX_RETRY_MS],
    );
  }
}
