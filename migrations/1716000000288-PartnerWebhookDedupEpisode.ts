import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * E7 (Rizo qop auditi, 2026-12-09) — hamkor webhook dedupi hodisani YO'QOTMASIN.
 *
 * MUAMMO. `IDX_PWO_DEDUP` qisman unique `(partner_id, order_id, new_status)`
 * WHERE `status IN ('pending','processing')` (G2, 024). Bir xil statusda
 * UCHUVCHI qator bo'lsa, yangi hodisa «dublikat» deb tashlanardi — hatto u
 * haqiqatan YANGI hodisa bo'lsa ham:
 *
 *   waiting (pending, hamkor serveri vaqtincha javob bermayapti)
 *   → sold  (pending)
 *   → rollback → waiting  ← TASHLANARDI
 *
 * Hamkor oxirida `sold` ni olib, buyurtmani sotilgan deb hisoblardi; Elchi'da
 * esa u `waiting` — pul desinxroni.
 *
 * YECHIM. Yangi ustun `dedup_after_id` — shu qator yozilgan paytda AYNI
 * buyurtmaning BOSHQA statusli oxirgi outbox qatori id'si (bo'lmasa 0). Ya'ni
 * u «shu status qaysi hodisadan keyin yuz berdi» degan davr belgisi:
 *  - ayni o'tishning takroriy emiti (RMQ redelivery) — ayni belgi → hamon
 *    to'siladi;
 *  - status boshqa status orqali qayta yuz berdi — yangi belgi → o'tadi.
 *
 * Indeks `(partner_id, order_id, new_status, dedup_after_id)` ga
 * kengaytiriladi, sharti o'zgarmaydi. Mavjud qatorlar `0` oladi — ular
 * uchun cheklov AYNAN avvalgidek; yangi indeks eskisidan bo'shroq, shuning
 * uchun yaratilishi mavjud ma'lumotda yiqila olmaydi. Ustun doimiy sukut
 * bilan qo'shiladi (PG 11+ da jadval qayta yozilmaydi); indeks faqat uchuvchi
 * qatorlar ustida — kichik.
 *
 * down(): eski indeks qaytariladi. Agar shu orada bir xil (partner, order,
 * status) uchun IKKI uchuvchi qator paydo bo'lgan bo'lsa (aynan biz ruxsat
 * bergan holat) — to'xtaydi; qatorlarni jimgina o'chirmaymiz, avval ular
 * yetkazilishi yoki qo'lda hal qilinishi kerak.
 */
export class PartnerWebhookDedupEpisode1716000000288 implements MigrationInterface {
  name = 'PartnerWebhookDedupEpisode1716000000288';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."partner_webhook_outbox"
        ADD COLUMN IF NOT EXISTS "dedup_after_id" bigint NOT NULL DEFAULT 0;
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "integration_schema"."IDX_PWO_DEDUP";`,
    );
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "IDX_PWO_DEDUP"
      ON "integration_schema"."partner_webhook_outbox"
        ("partner_id", "order_id", "new_status", "dedup_after_id")
      WHERE "status" IN ('pending', 'processing');
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "integration_schema"."IDX_PWO_DEDUP";`,
    );
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "IDX_PWO_DEDUP"
      ON "integration_schema"."partner_webhook_outbox"
        ("partner_id", "order_id", "new_status")
      WHERE "status" IN ('pending', 'processing');
    `);
    await queryRunner.query(`
      ALTER TABLE "integration_schema"."partner_webhook_outbox"
        DROP COLUMN IF EXISTS "dedup_after_id";
    `);
  }
}
