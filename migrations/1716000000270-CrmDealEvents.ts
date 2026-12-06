import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * CRM BITIMLARI JURNALI (2026-12-06, amoCRM / Bitrix24 ulagichlari).
 *
 * Bitta bitim — bitta qator (oxirgi natija): `pending` | `created` |
 * `skipped` | `ignored`, sabab (`phone_missing`, `district_unresolved`…),
 * qisqa izoh, tuzatish konteksti (`meta`), yaratilgan buyurtma. CRM
 * sahifasidagi 24 soatlik hisoblagichlar va «Buyurtma bo'lmagan bitimlar»
 * shu yerdan o'qiladi.
 *
 * Saqlanish — 30 kun (`updatedAt`, `CrmScheduler` bo'lib-bo'lib o'chiradi),
 * shu sabab soft-delete ustuni yo'q. Shaxsiy ma'lumot (telefon, manzil)
 * YOZILMAYDI — faqat bitim id'si, nomi va sabab.
 *
 * Indekslar: UNIQUE (integration_id, deal_id) — upsert kaliti;
 * (integration_id, status, updatedAt) — ro'yxat va hisoblagichlar;
 * (updatedAt) — tozalash.
 */
export class CrmDealEvents1716000000270 implements MigrationInterface {
  name = 'CrmDealEvents1716000000270';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "integration_schema"."crm_deal_events" (
        "id" BIGSERIAL PRIMARY KEY,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "integration_id" BIGINT NOT NULL,
        "deal_id" VARCHAR(64) NOT NULL,
        "deal_name" VARCHAR(255) NULL,
        "status" VARCHAR(16) NOT NULL,
        "reason" VARCHAR(48) NULL,
        "detail" VARCHAR(300) NULL,
        "meta" JSONB NULL,
        "order_id" BIGINT NULL,
        "stage_id" VARCHAR(64) NULL,
        "event" VARCHAR(16) NULL,
        "attempts" INTEGER NOT NULL DEFAULT 1,
        CONSTRAINT "CHK_CRM_DEAL_EVENTS_STATUS"
          CHECK ("status" IN ('pending', 'created', 'skipped', 'ignored'))
      );
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_CRM_DEAL_EVENTS_INTEGRATION_DEAL"
      ON "integration_schema"."crm_deal_events" ("integration_id", "deal_id");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_CRM_DEAL_EVENTS_INTEGRATION_STATUS"
      ON "integration_schema"."crm_deal_events" ("integration_id", "status", "updatedAt");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_CRM_DEAL_EVENTS_UPDATED"
      ON "integration_schema"."crm_deal_events" ("updatedAt");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "integration_schema"."crm_deal_events";`,
    );
  }
}
