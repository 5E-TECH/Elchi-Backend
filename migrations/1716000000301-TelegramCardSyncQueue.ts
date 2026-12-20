import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Buyurtma kartalarini fonda yangilash (2026-12-20).
 *
 * Bitta market guruhida 83 ta karta birdan o'zgarganda, har tahrir Telegram
 * chegarasini (guruhga 20 ta/daqiqa) RMQ handler'i ICHIDA kutardi: umumiy
 * `notification_queue` ning 20 ta joyi band bo'lib, xizmat ~7 daqiqa 504
 * berdi, navbatda 60 s kutgan bildirishnomalar esa yo'qoldi. Endi hodisa
 * kartani faqat BELGILAYDI, tahrirni fon ishchisi qiladi:
 *
 *  - `sync_requested_at` — karta eskirgan (NULL — yangi). Qiymat belgining
 *    versiyasi ham: ishlash paytida yangi hodisa kelsa, belgi o'chmaydi;
 *  - `sync_attempts` — ketma-ket muvaffaqiyatsiz urinishlar.
 *
 * `resync_pending` (191) o'rnini `sync_requested_at` egallaydi: kutayotgan
 * belgilar ko'chiriladi. Ustun hozircha qoladi — deploy paytida eski servis
 * unga hali yozadi.
 *
 * QULF: `lock_timeout` 5 s (191 dagi kabi). Ustunlar NULL / doimiy DEFAULT —
 * jadval qayta yozilmaydi; indekslar qisman (faqat belgilangan kartalar va
 * karta xabarlari).
 * Pulga tegmaydi, qayta yurgizish xatosiz.
 */
const TABLE = '"notification_schema"."telegram_order_cards"';

export class TelegramCardSyncQueue1716000000301 implements MigrationInterface {
  name = 'TelegramCardSyncQueue1716000000301';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const previous = await this.limitLockWait(queryRunner);
    await queryRunner.query(`
      ALTER TABLE ${TABLE}
        ADD COLUMN IF NOT EXISTS "sync_requested_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "sync_attempts" smallint NOT NULL DEFAULT 0
    `);
    await queryRunner.query(`
      UPDATE ${TABLE}
         SET "sync_requested_at" = now(), "resync_pending" = false
       WHERE "resync_pending" = true
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_TG_ORDER_CARDS_SYNC"
        ON ${TABLE} ("chat_id", "sync_attempts", "sync_requested_at")
        WHERE "sync_requested_at" IS NOT NULL
    `);
    // Ishchi yuborilmagan karta outbox'da kutayotganini har aylanishda so'raydi.
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_TG_OUTBOX_CARD"
        ON "notification_schema"."telegram_outbox" ("card_order_id", "chat_id")
        WHERE "card_order_id" IS NOT NULL
    `);
    await this.restoreLockWait(queryRunner, previous);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const previous = await this.limitLockWait(queryRunner);
    await queryRunner.query(`
      UPDATE ${TABLE}
         SET "resync_pending" = true
       WHERE "sync_requested_at" IS NOT NULL AND "message_id" IS NULL
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "notification_schema"."IDX_TG_OUTBOX_CARD"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "notification_schema"."IDX_TG_ORDER_CARDS_SYNC"`,
    );
    await queryRunner.query(`
      ALTER TABLE ${TABLE}
        DROP COLUMN IF EXISTS "sync_attempts",
        DROP COLUMN IF EXISTS "sync_requested_at"
    `);
    await this.restoreLockWait(queryRunner, previous);
  }

  private async limitLockWait(queryRunner: QueryRunner): Promise<string> {
    const rows: Array<{ value: string }> = await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS value`,
    );
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    return rows[0]?.value ?? '0';
  }

  private async restoreLockWait(
    queryRunner: QueryRunner,
    previous: string,
  ): Promise<void> {
    await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
      previous,
    ]);
  }
}
