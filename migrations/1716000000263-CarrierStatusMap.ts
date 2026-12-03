import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Carrier API — har akkaunt uchun «status lug'ati» va «skan bor, natija yo'q»
 * ogohlantirishining kunlik belgisi (2026-12-03, Toshkent Pochta).
 *
 *  - `status_map` JSONB NULL: Courier API `POST /orderstatus/update` da
 *    kompaniya yuboradigan qiymat (kichik harfda) → Elchi amali
 *    (`sold | cancelled | rollback | ack`). NULL — standart lug'at
 *    (`CARRIER_COURIER_STATUS_DEFAULTS`). Admin `PATCH /admin/carriers/:id`
 *    bilan o'zgartiradi (≤ 50 qator).
 *  - `no_result_alert_on` DATE NULL: «skan bor, natija yo'q» Telegram
 *    ogohlantirishi shu (Toshkent) kunda yuborilgan — kuniga BITTA xabar.
 *    Shartli UPDATE bilan «band qilinadi» (ikki replika ikki marta yubormaydi).
 *
 * Ikkalasi NULL, DEFAULT'siz — Postgres'da faqat katalog o'zgarishi,
 * backfill yo'q. `IF NOT EXISTS` — qayta yurgizish xatosiz.
 */
export class CarrierStatusMap1716000000263 implements MigrationInterface {
  name = 'CarrierStatusMap1716000000263';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."carrier_accounts"
        ADD COLUMN IF NOT EXISTS "status_map" JSONB NULL,
        ADD COLUMN IF NOT EXISTS "no_result_alert_on" DATE NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."carrier_accounts"
        DROP COLUMN IF EXISTS "no_result_alert_on",
        DROP COLUMN IF EXISTS "status_map"
    `);
  }
}
