import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Maosh hisobi (ega 2026-12-07, Bepost modeli) — finance tomoni.
 *
 *  • `salary_entries` — xodim maosh hisobining daftari: oylik hisoblandi (+),
 *    to'landi (−), to'lov qaytarildi (+), superadmin tuzatishi (±). Har
 *    yozuvda `balance_after` (shu yozuvdan keyingi qoldiq). Kassa to'lovi —
 *    `cashbox_history_id`. `dedup_key` — takroriy yozuvdan himoya
 *    (`accrual:<user>:<davr oxiri>`, `payment:<aktor>:<kalit>`).
 *  • `user_salaries` — xodim hisobining joriy qoldig'i (`have_to_pay`,
 *    musbat — kompaniya xodimga qarz, manfiy — avans) va oxirgi hisoblangan
 *    davr (`last_accrued_period`, `last_accrued_end` — hisob shu kungacha;
 *    to'lov kuni o'zgarsa keyingi davr shu kundan davom etadi). `accrual_start` — hisob shu paytdan
 *    boshlanadi: undan oldin tugagan davrlar orqaga qarab hisoblanmaydi
 *    (o'tgan oylar tizimdan tashqarida to'langan).
 *  • Eski `user_salaries` qatorlaridagi nol bo'lmagan `have_to_pay` —
 *    bitta «Boshlang'ich qoldiq» tuzatish yozuvi bilan daftarga o'tadi
 *    (daftar yig'indisi = qoldiq).
 *
 * Qayta yurgizish xavfsiz.
 */
export class SalaryLedgerFinance1716000000280 implements MigrationInterface {
  name = 'SalaryLedgerFinance1716000000280';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "finance_schema"."user_salaries"
        ADD COLUMN IF NOT EXISTS "last_accrued_period" VARCHAR(7) NULL,
        ADD COLUMN IF NOT EXISTS "last_accrued_end" DATE NULL,
        ADD COLUMN IF NOT EXISTS "accrual_start" TIMESTAMPTZ NULL
    `);
    await queryRunner.query(`
      UPDATE "finance_schema"."user_salaries"
        SET "accrual_start" = now()
        WHERE "accrual_start" IS NULL
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "finance_schema"."salary_entries" (
        "id" BIGSERIAL NOT NULL,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "is_deleted" BOOLEAN NOT NULL DEFAULT false,
        "user_id" BIGINT NOT NULL,
        "kind" VARCHAR(20) NOT NULL,
        "amount" NUMERIC(14,2) NOT NULL,
        "balance_after" NUMERIC(14,2) NOT NULL,
        "period" VARCHAR(7) NULL,
        "period_start" DATE NULL,
        "period_end" DATE NULL,
        "worked_days" INT NULL,
        "period_days" INT NULL,
        "rate" NUMERIC(14,2) NULL,
        "payment_method" VARCHAR(20) NULL,
        "cashbox_type" VARCHAR(20) NULL,
        "branch_id" BIGINT NULL,
        "cashbox_history_id" BIGINT NULL,
        "reverses_entry_id" BIGINT NULL,
        "comment" VARCHAR(500) NULL,
        "created_by" BIGINT NULL,
        "dedup_key" VARCHAR(255) NOT NULL,
        CONSTRAINT "PK_salary_entries" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_salary_entries_dedup" UNIQUE ("dedup_key"),
        CONSTRAINT "CHK_salary_entries_kind"
          CHECK ("kind" IN ('accrual', 'payment', 'reversal', 'adjustment'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_salary_entries_user"
        ON "finance_schema"."salary_entries" ("user_id", "id")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_salary_entries_history"
        ON "finance_schema"."salary_entries" ("cashbox_history_id")
        WHERE "cashbox_history_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_salary_entries_reverses"
        ON "finance_schema"."salary_entries" ("reverses_entry_id")
        WHERE "reverses_entry_id" IS NOT NULL
    `);
    await queryRunner.query(`
      INSERT INTO "finance_schema"."salary_entries"
        ("user_id", "kind", "amount", "balance_after", "comment", "dedup_key")
      SELECT s."user_id", 'adjustment', s."have_to_pay", s."have_to_pay",
             'Boshlang''ich qoldiq (eski yozuv)',
             'legacy-balance:' || s."user_id"
        FROM "finance_schema"."user_salaries" s
       WHERE s."is_deleted" = false AND s."have_to_pay" <> 0
      ON CONFLICT ("dedup_key") DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "finance_schema"."salary_entries"`,
    );
    await queryRunner.query(`
      ALTER TABLE "finance_schema"."user_salaries"
        DROP COLUMN IF EXISTS "accrual_start",
        DROP COLUMN IF EXISTS "last_accrued_end",
        DROP COLUMN IF EXISTS "last_accrued_period"
    `);
  }
}
