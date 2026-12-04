import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Carrier API so'rovlar jurnali (2026-12-03, ega: «kompaniya nima
 * yuborayotganini server logiga kirmasdan ko'raylik»).
 *
 * Gateway akkaunti aniqlangan har Carrier API so'rovidan keyin RMQ `emit`
 * (`integration.carrier.request_log`) yuboradi; integration-service shu
 * jadvalga yozadi. Faqat qisqa ma'lumot: amal turi, metod, yo'l NAQSHI
 * (query'siz), javob kodi, xato kodi, sabab (≤ 300 belgi), davomiylik.
 * So'rov tanasi, telefon, ism, QR, kalit — YO'Q.
 *
 * Saqlanish — 7 kun (soatlik, bo'lib-bo'lib o'chiriladi). Shu sabab
 * `is_deleted` / `updatedAt` yo'q (jurnal qatori o'zgarmaydi).
 *
 * Indekslar: (akkaunt, vaqt) — admin jurnali va faollik hisoblagichlari;
 * (vaqt) — tozalash. FK `ON DELETE CASCADE` — akkaunt qatori jismonan
 * o'chirilsa jurnali ham ketadi (odatda soft-delete).
 */
export class CarrierRequestLogs1716000000264 implements MigrationInterface {
  name = 'CarrierRequestLogs1716000000264';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "integration_schema"."carrier_request_logs" (
        "id" BIGSERIAL PRIMARY KEY,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "carrier_account_id" BIGINT NOT NULL
          REFERENCES "integration_schema"."carrier_accounts" ("id") ON DELETE CASCADE,
        "kind" VARCHAR(16) NOT NULL,
        "method" VARCHAR(10) NOT NULL,
        "path" VARCHAR(200) NOT NULL,
        "status_code" SMALLINT NOT NULL,
        "error_code" VARCHAR(64) NULL,
        "message" VARCHAR(300) NULL,
        "duration_ms" INTEGER NOT NULL DEFAULT 0
      );
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_CARRIER_REQUEST_LOGS_ACCOUNT_CREATED"
      ON "integration_schema"."carrier_request_logs" ("carrier_account_id", "createdAt");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_CARRIER_REQUEST_LOGS_CREATED"
      ON "integration_schema"."carrier_request_logs" ("createdAt");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "integration_schema"."carrier_request_logs";`,
    );
  }
}
