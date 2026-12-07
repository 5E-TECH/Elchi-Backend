import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * INVESTOR TURLARI (ega 2026-12-07): sof foydadan ulush (`net`), daromaddan
 * ulush (`gross`) va yangi — BELGILANGAN OYLIK TO'LOV (`fixed`): investor
 * pul bergan, unga har to'liq oy o'tgach belgilangan summa yoki kiritilgan
 * kapitalning foizi to'lanadi (foydaga bog'liq emas).
 *
 * investor_schema.investor_share_terms:
 *   - `profit_basis` ga 'fixed' qo'shiladi;
 *   - `share_percent` NULL bo'lishi mumkin (faqat `fixed` da);
 *   - `monthly_amount` NUMERIC(14,2) / `monthly_percent` NUMERIC(5,2) —
 *     `fixed` da aynan bittasi, boshqa turlarda ikkalasi ham NULL
 *     (`CHK_investor_share_terms_kind`).
 * investor_schema.investors:
 *   - `profit_basis` ga 'fixed'; joriy shart nusxasi `monthly_amount`,
 *     `monthly_percent`;
 *   - `share_ends_at` date NULL — kelishuv tugash kuni (inklyuziv,
 *     ixtiyoriy; NULL — muddatsiz).
 *
 * Mavjud qatorlar o'zgarmaydi (hammasi `net`/`gross`, foiz bor). Qayta
 * yurgizish xatosiz. down(): `fixed` qatorlar bo'lsa — to'xtaydi (ma'lumot
 * yo'qolmasin), aks holda ustun va cheklovlar qaytariladi.
 */
export class InvestorFixedMonthlyTerms1716000000286 implements MigrationInterface {
  name = 'InvestorFixedMonthlyTerms1716000000286';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investors"
        ADD COLUMN IF NOT EXISTS "monthly_amount" NUMERIC(14,2) NULL,
        ADD COLUMN IF NOT EXISTS "monthly_percent" NUMERIC(5,2) NULL,
        ADD COLUMN IF NOT EXISTS "share_ends_at" date NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investors"
        DROP CONSTRAINT IF EXISTS "CHK_investors_profit_basis"
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investors"
        ADD CONSTRAINT "CHK_investors_profit_basis"
        CHECK ("profit_basis" IN ('net', 'gross', 'fixed'))
    `);

    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investor_share_terms"
        ADD COLUMN IF NOT EXISTS "monthly_amount" NUMERIC(14,2) NULL,
        ADD COLUMN IF NOT EXISTS "monthly_percent" NUMERIC(5,2) NULL,
        ALTER COLUMN "share_percent" DROP NOT NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investor_share_terms"
        DROP CONSTRAINT IF EXISTS "CHK_investor_share_terms_basis",
        DROP CONSTRAINT IF EXISTS "CHK_investor_share_terms_kind",
        DROP CONSTRAINT IF EXISTS "CHK_investor_share_terms_monthly"
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investor_share_terms"
        ADD CONSTRAINT "CHK_investor_share_terms_basis"
          CHECK ("profit_basis" IN ('net', 'gross', 'fixed')),
        ADD CONSTRAINT "CHK_investor_share_terms_monthly"
          CHECK (
            ("monthly_amount" IS NULL OR "monthly_amount" > 0)
            AND ("monthly_percent" IS NULL OR ("monthly_percent" > 0 AND "monthly_percent" <= 100))
          ),
        ADD CONSTRAINT "CHK_investor_share_terms_kind"
          CHECK (
            (
              "profit_basis" IN ('net', 'gross')
              AND "share_percent" IS NOT NULL
              AND "monthly_amount" IS NULL
              AND "monthly_percent" IS NULL
            )
            OR (
              "profit_basis" = 'fixed'
              AND "share_percent" IS NULL
              AND (("monthly_amount" IS NULL) <> ("monthly_percent" IS NULL))
            )
          )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const [row] = (await queryRunner.query(`
      SELECT
        (SELECT COUNT(*) FROM "investor_schema"."investor_share_terms"
          WHERE "profit_basis" = 'fixed')::int
        + (SELECT COUNT(*) FROM "investor_schema"."investors"
          WHERE "profit_basis" = 'fixed')::int AS n
    `)) as Array<{ n: number }>;
    if (Number(row?.n ?? 0) > 0) {
      throw new Error(
        "InvestorFixedMonthlyTerms1716000000286.down: 'fixed' investorlar bor — avval ularni boshqa turga o'tkazing",
      );
    }
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investor_share_terms"
        DROP CONSTRAINT IF EXISTS "CHK_investor_share_terms_kind",
        DROP CONSTRAINT IF EXISTS "CHK_investor_share_terms_monthly",
        DROP CONSTRAINT IF EXISTS "CHK_investor_share_terms_basis"
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investor_share_terms"
        ADD CONSTRAINT "CHK_investor_share_terms_basis"
          CHECK ("profit_basis" IN ('net', 'gross')),
        ALTER COLUMN "share_percent" SET NOT NULL,
        DROP COLUMN IF EXISTS "monthly_amount",
        DROP COLUMN IF EXISTS "monthly_percent"
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investors"
        DROP CONSTRAINT IF EXISTS "CHK_investors_profit_basis"
    `);
    await queryRunner.query(`
      ALTER TABLE "investor_schema"."investors"
        ADD CONSTRAINT "CHK_investors_profit_basis"
          CHECK ("profit_basis" IN ('net', 'gross')),
        DROP COLUMN IF EXISTS "monthly_amount",
        DROP COLUMN IF EXISTS "monthly_percent",
        DROP COLUMN IF EXISTS "share_ends_at"
    `);
  }
}
