import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * CRM ULAGICHI SOZLAMASI (2026-12-06, Integratsiyalar qayta dizayni
 * 4-bosqich — amoCRM / Kommo, Bitrix24).
 *
 * `external_integrations.crm_config` jsonb NULL: provayder, CRM manzili,
 * shifrlangan kalit / kiruvchi webhook havolasi, voronka va yaratish
 * bosqichi, maydonlar xaritasi, tuman qiymatlari xaritasi, natija
 * bosqichlari, izoh yozish, maxfiy havola kaliti. NULL — oddiy ulanish
 * (mavjud qatorlarga ta'sir yo'q). Eski umumiy CRM yo'li
 * (`inbound_order_config`) o'zgarmaydi.
 *
 * Qayta yurgizish xavfsiz; jadval yo'q muhitda o'tkaziladi.
 */
export class IntegrationCrmConfig1716000000269 implements MigrationInterface {
  name = 'IntegrationCrmConfig1716000000269';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"integration_schema"."external_integrations"') IS NULL THEN
          RAISE NOTICE 'IntegrationCrmConfig: external_integrations yo''q — o''tkazildi';
          RETURN;
        END IF;
        ALTER TABLE "integration_schema"."external_integrations"
          ADD COLUMN IF NOT EXISTS "crm_config" JSONB NULL;
      END
      $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "integration_schema"."external_integrations"
        DROP COLUMN IF EXISTS "crm_config";
    `);
  }
}
