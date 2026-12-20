import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Shaxsiy Telegram xabarlari navbati (2026-12-20).
 *
 * Avval har partiya (25 ta) umumiy `notification_queue` orqali yuborilardi:
 * handler Telegram chegarasini va isbot videosini kutib navbat joyini band
 * qilardi, jarayon yuborish paytida o'lsa xabar abadiy `sending` da qolardi.
 * Endi dispatch shu jadvalga inbox qatorlari bilan BITTA tranzaksiyada yozadi,
 * `TelegramDmWorker` yuboradi.
 *
 *  - `claimed_at` — ishchi oldi (2 daqiqadan eski — jarayon o'lgan, qayta olinadi);
 *  - `has_media` — fayl biriktirilgan: matnli xabarlar katta videoni kutmaydi.
 *
 * Yangi bo'sh jadval — qulf yo'q. FK yo'q: bildirishnoma o'chirilgan bo'lsa
 * ishchi qatorni shunchaki olib tashlaydi. Pulga tegmaydi, qayta yurgizish
 * xatosiz.
 */
const TABLE = '"notification_schema"."telegram_dm_jobs"';

export class TelegramDmJobs1716000000302 implements MigrationInterface {
  name = 'TelegramDmJobs1716000000302';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        "notification_id" bigint PRIMARY KEY,
        "recipient_id" bigint NOT NULL,
        "has_media" boolean NOT NULL DEFAULT false,
        "attempts" smallint NOT NULL DEFAULT 0,
        "claimed_at" timestamptz NULL,
        "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_TG_DM_JOBS_DUE"
        ON ${TABLE} ("has_media", "next_attempt_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ${TABLE}`);
  }
}
