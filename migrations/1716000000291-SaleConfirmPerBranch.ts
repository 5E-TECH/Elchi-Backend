import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Market «Tasdiqlangan summa» — filial bo'yicha muddat va market toggle'i
 * (ega, 2026-12-11: «Xorazm 72, Andijon 48, Toshkent 24 soat»).
 *
 * 1. `branch_schema.branches.sale_confirm_hours` (INT, NULL) — shu filial
 *    SOTGAN buyurtma (`orders.branch_id`) puli market uchun necha soatdan
 *    keyin «tasdiqlangan» bo'ladi. NULL — sukut 48 soat (avvalgi xulq). HQ
 *    (Toshkent) ham filial qatori — o'sha maydon. Menejer panelidagi filialning
 *    o'z 24 soati bunga bog'liq emas.
 * 2. `identity_schema.admins.sale_confirm_enabled` (BOOLEAN, sukut TRUE) —
 *    market tafsilotidagi toggle. FALSE — market bosh sahifasida va HQ market
 *    kartasida «Tasdiqlangan» yashiriladi.
 *
 * Hamma mavjud qator — avvalgidek: soat NULL (=48), toggle yoqiq. Postgres
 * 11+ da `DEFAULT` faqat katalog o'zgarishi, backfill UPDATE yo'q.
 * `IF NOT EXISTS` — qayta yurgizish xatosiz.
 */
export class SaleConfirmPerBranch1716000000291 implements MigrationInterface {
  name = 'SaleConfirmPerBranch1716000000291';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "branch_schema"."branches"
        ADD COLUMN IF NOT EXISTS "sale_confirm_hours" INTEGER NULL
    `);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'CHK_branches_sale_confirm_hours'
        ) THEN
          ALTER TABLE "branch_schema"."branches"
            ADD CONSTRAINT "CHK_branches_sale_confirm_hours"
            CHECK ("sale_confirm_hours" IS NULL OR "sale_confirm_hours" BETWEEN 0 AND 720);
        END IF;
      END $$;
    `);
    await queryRunner.query(`
      ALTER TABLE "identity_schema"."admins"
        ADD COLUMN IF NOT EXISTS "sale_confirm_enabled" BOOLEAN NOT NULL DEFAULT true
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "identity_schema"."admins"
        DROP COLUMN IF EXISTS "sale_confirm_enabled"
    `);
    await queryRunner.query(`
      ALTER TABLE "branch_schema"."branches"
        DROP CONSTRAINT IF EXISTS "CHK_branches_sale_confirm_hours"
    `);
    await queryRunner.query(`
      ALTER TABLE "branch_schema"."branches"
        DROP COLUMN IF EXISTS "sale_confirm_hours"
    `);
  }
}
