import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * (Bot kassir yordamchisi, ega 2026-12-07) `identity_schema.admins`:
 * `bot_cashier_enabled` — admin/superadmin Telegram botida AI kassir
 * yordamchisidan foydalana oladimi (botga «kimga qancha berdim» yozadi yoki
 * chek rasmini tashlaydi → AI → tasdiq → mavjud kassa endpointi).
 *
 * FALSE (sukut) — hamma uchun o'chiq; faqat SUPERADMIN yoqadi (identity
 * `updateUser`). Postgres 11+ da `DEFAULT false` faqat katalog o'zgarishi,
 * backfill yo'q. `IF NOT EXISTS` — qayta yurgizish xatosiz.
 */
export class AdminBotCashierEnabled1716000000275 implements MigrationInterface {
  name = 'AdminBotCashierEnabled1716000000275';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "identity_schema"."admins"
        ADD COLUMN IF NOT EXISTS "bot_cashier_enabled" BOOLEAN NOT NULL DEFAULT false
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "identity_schema"."admins"
        DROP COLUMN IF EXISTS "bot_cashier_enabled"
    `);
  }
}
