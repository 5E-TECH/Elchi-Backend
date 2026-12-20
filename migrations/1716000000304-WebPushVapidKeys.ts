import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Web push kaliti (ega, 2026-12-20: «push notificationlar ishlaydigan qilish
 * kerak… hozir umuman notification kelmayapti»).
 *
 * Kalit env'da bo'lmasa push butunlay o'chiq edi. Endi notification-service
 * birinchi startda kalitni o'zi yaratadi va shu jadvalda SHIFRLAB saqlaydi
 * (`vapid-keys.service.ts`); qo'lda qadam yo'q.
 *
 *  - `app_env` — prod bazasi staging'ga ko'chirilganda prod kaliti ishlatilmaydi;
 *  - faol qator muhit uchun BITTA (partial UNIQUE): ikki nusxa bir vaqtda
 *    ko'tarilsa ham ikkita kalit bo'lmaydi;
 *  - `push_subscriptions.vapid_key_fp` — obuna qaysi kalit bilan saqlangani:
 *    kalit almashgach o'lik obunani tanish uchun.
 *
 * Yangi bo'sh jadval va NULL ustun — jadval qayta yozilmaydi. Pulga tegmaydi,
 * qayta yurgizish xatosiz.
 */
const KEYS = '"notification_schema"."web_push_vapid_keys"';
const SUBSCRIPTIONS = '"notification_schema"."push_subscriptions"';

export class WebPushVapidKeys1716000000304 implements MigrationInterface {
  name = 'WebPushVapidKeys1716000000304';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${KEYS} (
        "id" BIGSERIAL PRIMARY KEY,
        "app_env" varchar(16) NOT NULL,
        "public_key" text NOT NULL,
        "private_key_enc" text NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "retired_at" timestamptz NULL,
        "retired_reason" varchar(64) NULL
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_WEB_PUSH_VAPID_ACTIVE"
        ON ${KEYS} ("app_env") WHERE "retired_at" IS NULL
    `);
    await queryRunner.query(
      `ALTER TABLE ${SUBSCRIPTIONS} ADD COLUMN IF NOT EXISTS "vapid_key_fp" varchar(16) NULL`,
    );
  }

  /** Kalit o'chsa hamma obuna o'ladi — faqat to'liq qaytarishda. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE ${SUBSCRIPTIONS} DROP COLUMN IF EXISTS "vapid_key_fp"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS ${KEYS}`);
  }
}
