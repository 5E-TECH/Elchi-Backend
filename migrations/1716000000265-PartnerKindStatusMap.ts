import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * HAMKOR TURI VA STATUS LUG'ATI (2026-12-03, Integratsiyalar qayta
 * dizayni, 3-bosqich — «Biz yetkazamiz» va «Marketplace'lar» tablari).
 *
 * 1. `partners.kind` — `delivery_service` (Beepost kabi yetkazish xizmati)
 *    yoki `marketplace` (ko'p sotuvchili maydon). NOT NULL, sukut
 *    `delivery_service`; CHECK faqat shu ikki qiymat.
 *
 *    MAVJUD QATORLAR (evristika): hammasi `delivery_service`, faqat nomida
 *    «marketplace» so'zi bor hamkor (`name ILIKE '%marketplace%'`, masalan
 *    «Elchi Marketplace») — `marketplace`. Bu taxmin: admin turini
 *    `PATCH /admin/partners/:id` (`kind`) bilan o'zgartira oladi.
 *    Evristika FAQAT ustun shu migratsiyada qo'shilganda ishlaydi — qayta
 *    yurgizilsa admin qo'lda qo'ygan tur ustidan yozilmaydi.
 *
 * 2. `partners.status_map` — jsonb, NULL = lug'at yo'q (bugungi xatti-harakat,
 *    Beepost uchun hech narsa o'zgarmaydi). `{ "<bizning status>": "<ularning
 *    qiymati>" }`: chiquvchi webhookda `partner_status` maydoni, kiruvchi
 *    qiymat esa bizning statusga qaytariladi. Tekshiruv servisda
 *    (`normalizePartnerStatusMap`).
 *
 * Jadval yo'q muhitda o'tkaziladi. down(): ikkala ustun va CHECK olib
 * tashlanadi.
 */
export const PARTNER_KIND_STATUS_MAP_SQL = `
  DO $$
  DECLARE
    marked integer := 0;
  BEGIN
    IF to_regclass('"integration_schema"."partners"') IS NULL THEN
      RAISE NOTICE 'PartnerKindStatusMap: partners yo''q — o''tkazildi';
      RETURN;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'integration_schema'
         AND table_name = 'partners'
         AND column_name = 'kind'
    ) THEN
      ALTER TABLE "integration_schema"."partners"
        ADD COLUMN "kind" varchar NOT NULL DEFAULT 'delivery_service';

      UPDATE "integration_schema"."partners"
         SET "kind" = 'marketplace'
       WHERE "name" ILIKE '%marketplace%';
      GET DIAGNOSTICS marked = ROW_COUNT;
      RAISE NOTICE 'PartnerKindStatusMap: % ta hamkor «marketplace» deb belgilandi (nom bo''yicha)', marked;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conname = 'CHK_PARTNER_KIND'
         AND conrelid = '"integration_schema"."partners"'::regclass
    ) THEN
      ALTER TABLE "integration_schema"."partners"
        ADD CONSTRAINT "CHK_PARTNER_KIND"
        CHECK ("kind" IN ('delivery_service', 'marketplace'));
    END IF;

    ALTER TABLE "integration_schema"."partners"
      ADD COLUMN IF NOT EXISTS "status_map" jsonb NULL;
  END
  $$
`;

export class PartnerKindStatusMap1716000000265 implements MigrationInterface {
  name = 'PartnerKindStatusMap1716000000265';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(PARTNER_KIND_STATUS_MAP_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"integration_schema"."partners"') IS NOT NULL THEN
          ALTER TABLE "integration_schema"."partners"
            DROP CONSTRAINT IF EXISTS "CHK_PARTNER_KIND";
          ALTER TABLE "integration_schema"."partners"
            DROP COLUMN IF EXISTS "status_map";
          ALTER TABLE "integration_schema"."partners"
            DROP COLUMN IF EXISTS "kind";
        END IF;
      END
      $$
    `);
  }
}
