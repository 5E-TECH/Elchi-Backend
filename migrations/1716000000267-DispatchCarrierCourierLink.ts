import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * «Tashqi yetkazuvchi, 2-xil» — Elchi posilkani kompaniya API'siga O'ZI
 * jo'natadi (LDG / FCargo, «Elchi standarti»), kompaniya statusni webhook
 * bilan qaytaradi (2026-12-03, ega tasdiqlagan dizayn `carrier2-*`).
 *
 * external_integrations:
 *  - `courier_user_id` BIGINT NULL — ulanish Elchi'da BITTA HQ kuryeri bo'lib
 *    turadi; posilka shu kuryerga biriktirilsa avtomatik jo'natiladi. O'chirilmagan
 *    qatorlar orasida noyob (qisman UNIQUE): bitta kuryer ikki ulanishga
 *    bog'lanmaydi, aks holda biriktirish qaysi API'ga ketishini bilmasdi.
 *  - `dispatch_alert_at` / `signature_alert_at` TIMESTAMPTZ NULL — admin
 *    Telegram ogohlantirishlarining oxirgi vaqti (shartli UPDATE bilan «band
 *    qilinadi»: ikki replika bitta xabarni ikki marta yubormaydi, toshqin yo'q).
 *
 * provider_shipments (avtomatik jo'natish navbati):
 *  - `dispatch_state` VARCHAR(16) NULL — queued | sent | failed | skipped |
 *    cancel_pending | cancelled | cancel_failed. NULL — eski (qo'lda) qatorlar.
 *  - `next_attempt_at` TIMESTAMPTZ NULL — navbatdagi urinish vaqti (NULL —
 *    rejalashtirilgan ish yo'q). Qisman indeks: ishchi faqat shu qatorlarni o'qiydi.
 *  - `cancel_attempts` INT NOT NULL DEFAULT 0 — bekor so'rovi urinishlari.
 *
 * provider_receivables:
 *  - `fee` NUMERIC(14,2) NOT NULL DEFAULT 0 — kompaniya haqi (bog'langan
 *    kuryer tarifi, `where_deliver` bo'yicha). Eski qatorlar 0: «ular bizga
 *    qarzdor» = `amount − fee` eski qatorlarda o'zgarmaydi.
 *  - `fee_source` VARCHAR(16) NULL — `courier_tariff` | `unavailable` (tarif
 *    o'qilmadi — 0 yozildi, qo'lda tekshirish) | NULL (eski / kuryersiz).
 *
 * Hammasi NULL yoki konstant DEFAULT — Postgres 11+ da katalog o'zgarishi,
 * jadval qayta yozilmaydi. `IF NOT EXISTS` — qayta yurgizish xatosiz.
 */
export class DispatchCarrierCourierLink1716000000267
  implements MigrationInterface
{
  name = 'DispatchCarrierCourierLink1716000000267';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."external_integrations"
        ADD COLUMN IF NOT EXISTS "courier_user_id" BIGINT NULL,
        ADD COLUMN IF NOT EXISTS "dispatch_alert_at" TIMESTAMPTZ NULL,
        ADD COLUMN IF NOT EXISTS "signature_alert_at" TIMESTAMPTZ NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_INTEGRATION_COURIER_USER"
        ON "integration_schema"."external_integrations" ("courier_user_id")
        WHERE "courier_user_id" IS NOT NULL AND "is_deleted" = false
    `);

    await queryRunner.query(`
      ALTER TABLE "integration_schema"."provider_shipments"
        ADD COLUMN IF NOT EXISTS "dispatch_state" VARCHAR(16) NULL,
        ADD COLUMN IF NOT EXISTS "next_attempt_at" TIMESTAMPTZ NULL,
        ADD COLUMN IF NOT EXISTS "cancel_attempts" INT NOT NULL DEFAULT 0
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_SHIPMENT_NEXT_ATTEMPT"
        ON "integration_schema"."provider_shipments" ("next_attempt_at")
        WHERE "next_attempt_at" IS NOT NULL AND "is_deleted" = false
    `);

    await queryRunner.query(`
      ALTER TABLE "integration_schema"."provider_receivables"
        ADD COLUMN IF NOT EXISTS "fee" NUMERIC(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "fee_source" VARCHAR(16) NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."provider_receivables"
        DROP COLUMN IF EXISTS "fee_source",
        DROP COLUMN IF EXISTS "fee"
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "integration_schema"."IDX_SHIPMENT_NEXT_ATTEMPT"`,
    );
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."provider_shipments"
        DROP COLUMN IF EXISTS "cancel_attempts",
        DROP COLUMN IF EXISTS "next_attempt_at",
        DROP COLUMN IF EXISTS "dispatch_state"
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "integration_schema"."UQ_INTEGRATION_COURIER_USER"`,
    );
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."external_integrations"
        DROP COLUMN IF EXISTS "signature_alert_at",
        DROP COLUMN IF EXISTS "dispatch_alert_at",
        DROP COLUMN IF EXISTS "courier_user_id"
    `);
  }
}
