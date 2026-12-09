import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `partners.intake_cutoff_exempt` — hamkor «Kun tartibi» chegarasiga
 * bo'ysunmaydi (ega 2026-12-09, P0-3 «(a) Rizo'ga chegara yo'q»).
 *
 * Belgi yoqilgan hamkorga bog'langan marketlar uchun:
 *  • `POST /partner/shipments` — `ORDER_INTAKE_CLOSED` yo'q;
 *  • qop skani (`/orders/external/receive-by-scan`) — `ORDER_RECEIVE_CLOSED`
 *    yo'q (skandagi HAMMA posilka shunday marketlarniki bo'lsa).
 *
 * ⚠️ SUKUT `false` — deploy'dan keyin hech bir hamkor jimgina ozod bo'lib
 * qolmasligi kerak; belgini admin Integratsiyalar → hamkor sozlamasida
 * qo'lda yoqadi. `ADD COLUMN ... DEFAULT false NOT NULL` — PG 11+ da faqat
 * metadata (jadval qayta yozilmaydi).
 */
export class PartnerIntakeCutoffExempt1716000000289 implements MigrationInterface {
  name = 'PartnerIntakeCutoffExempt1716000000289';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."partners"
        ADD COLUMN IF NOT EXISTS "intake_cutoff_exempt" boolean NOT NULL DEFAULT false
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."partners"
        DROP COLUMN IF EXISTS "intake_cutoff_exempt"
    `);
  }
}
