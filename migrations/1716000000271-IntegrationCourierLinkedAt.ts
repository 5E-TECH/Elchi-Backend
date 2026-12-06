import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2-xil yetkazuvchi — kuryer BOG'LANGAN vaqt (2026-12-06).
 *
 * `external_integrations.courier_linked_at` TIMESTAMPTZ NULL — kuryer
 * ulanishga bog'langan (yoki boshqasiga almashtirilgan) payt. Davriy navbat
 * tekshiruvi (`sweepCarrierDispatch`) faqat SHU vaqtdan keyin biriktirilgan
 * posilkalarni kompaniyaga yuboradi: mavjud HQ kuryeri keyinroq bog'lansa,
 * uning qo'lida ilgaridan turgan posilkalar kompaniya API'siga ketib
 * qolmasin.
 *
 * Mavjud bog'langan qatorlar uchun `now()` — o'tmishdagi biriktirishlar
 * tekshiruvga tushmaydi (xavfsiz tomon; ular hodisa yo'li bilan
 * allaqachon ko'rilgan). NULL ustun — katalog o'zgarishi, jadval qayta
 * yozilmaydi. `IF NOT EXISTS` — qayta yurgizish xatosiz.
 */
export class IntegrationCourierLinkedAt1716000000271 implements MigrationInterface {
  name = 'IntegrationCourierLinkedAt1716000000271';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."external_integrations"
        ADD COLUMN IF NOT EXISTS "courier_linked_at" TIMESTAMPTZ NULL
    `);
    await queryRunner.query(`
      UPDATE "integration_schema"."external_integrations"
        SET "courier_linked_at" = now()
        WHERE "courier_user_id" IS NOT NULL AND "courier_linked_at" IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."external_integrations"
        DROP COLUMN IF EXISTS "courier_linked_at"
    `);
  }
}
