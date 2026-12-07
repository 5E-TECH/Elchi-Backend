import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — admin xabaridan kassa amali
 * qoralamasi. `telegram_ai_drafts` ga QO'SHILMAYDI: AI-buyurtma ishchisi
 * `parsing`/`creating` qatorlarini turini tekshirmay oladi.
 *
 *  - `status`: parsing | failed | preview | confirming | done | cancelled
 *    (`preview → confirming` shartli UPDATE — ikki marta bosish bitta yozuv);
 *  - `input` — admin matni + Telegram file_id (rasm baytlari SAQLANMAYDI);
 *  - `expires_at` (24 soat) dan keyin soatlik tozalashda O'CHIRILADI.
 * Qayta ishga tushirish xavfsiz.
 */
export class TelegramCashierDrafts1716000000285 implements MigrationInterface {
  name = 'TelegramCashierDrafts1716000000285';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "notification_schema"."telegram_cashier_drafts" (
        "id" uuid PRIMARY KEY,
        "chat_id" varchar(64) NOT NULL,
        "actor_user_id" bigint NOT NULL,
        "status" varchar(16) NOT NULL,
        "input" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "parse" jsonb NULL,
        "proposal" jsonb NULL,
        "result" jsonb NULL,
        "receipt_id" bigint NULL,
        "message_id" bigint NULL,
        "error" varchar(300) NULL,
        "worker_at" timestamptz NULL,
        "worker_token" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "expires_at" timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
        CONSTRAINT "CHK_TELEGRAM_CASHIER_DRAFT_STATUS" CHECK ("status" IN
          ('parsing', 'failed', 'preview', 'confirming', 'done', 'cancelled'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_TELEGRAM_CASHIER_DRAFTS_EXPIRES"
      ON "notification_schema"."telegram_cashier_drafts" ("expires_at")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_TELEGRAM_CASHIER_DRAFTS_STATUS"
      ON "notification_schema"."telegram_cashier_drafts" ("status", "updated_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "notification_schema"."telegram_cashier_drafts"`,
    );
  }
}
