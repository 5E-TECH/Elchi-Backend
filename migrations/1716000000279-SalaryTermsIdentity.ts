import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Maosh shartlari (ega 2026-12-07, Bepost oqimi) — identity tomoni.
 *
 *  • `admins.hired_at` DATE NULL — ishga kirgan sana (kalendar). Mavjud
 *    foydalanuvchilarda tizimga qo'shilgan kun (Toshkent) bilan to'ldiriladi;
 *    superadmin keyin tuzatadi. To'lov kuni sukut bo'yicha shu sanadan
 *    olinadi, birinchi oy ishlagan kunlar ulushi bilan hisoblanadi.
 *  • `admins.salary_payer` ('hq' | 'branch') NULL — maoshni kim to'laydi;
 *    NULL — avtomatik (hamkor filial → filial, qolganlari → HQ).
 *  • `salary_changes` — maosh / to'lov kuni / to'lovchi o'zgarishi tarixi
 *    (kim, qachon, eskisi → yangisi, qaysi kundan). Umumiy audit jurnalidan
 *    farqli — o'chirilmaydi va oylik hisobi (davr o'rtasidagi o'zgarish)
 *    shundan o'qiladi. Mavjud maoshli xodimlar uchun bitta `initial` qatori
 *    (ishga kirgan kundan joriy maosh).
 *
 * Qayta yurgizish xavfsiz (`IF NOT EXISTS`, `NOT EXISTS`).
 */
export class SalaryTermsIdentity1716000000279 implements MigrationInterface {
  name = 'SalaryTermsIdentity1716000000279';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "identity_schema"."admins_salary_payer_enum" AS ENUM ('hq', 'branch');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$
    `);
    await queryRunner.query(`
      ALTER TABLE "identity_schema"."admins"
        ADD COLUMN IF NOT EXISTS "hired_at" DATE NULL,
        ADD COLUMN IF NOT EXISTS "salary_payer" "identity_schema"."admins_salary_payer_enum" NULL
    `);
    await queryRunner.query(`
      UPDATE "identity_schema"."admins"
        SET "hired_at" = ("createdAt" AT TIME ZONE 'Asia/Tashkent')::date
        WHERE "hired_at" IS NULL
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "identity_schema"."salary_changes" (
        "id" BIGSERIAL NOT NULL,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "is_deleted" BOOLEAN NOT NULL DEFAULT false,
        "user_id" BIGINT NOT NULL,
        "kind" VARCHAR(20) NOT NULL,
        "old_salary" NUMERIC(14,2) NULL,
        "new_salary" NUMERIC(14,2) NULL,
        "old_payment_day" INT NULL,
        "new_payment_day" INT NULL,
        "old_payer" "identity_schema"."admins_salary_payer_enum" NULL,
        "new_payer" "identity_schema"."admins_salary_payer_enum" NULL,
        "old_hired_at" DATE NULL,
        "new_hired_at" DATE NULL,
        "effective_from" DATE NOT NULL,
        "changed_by" BIGINT NULL,
        "reason" VARCHAR(500) NULL,
        CONSTRAINT "PK_salary_changes" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_salary_changes_kind"
          CHECK ("kind" IN ('initial', 'change'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_salary_changes_user"
        ON "identity_schema"."salary_changes" ("user_id", "effective_from", "id")
    `);
    await queryRunner.query(`
      INSERT INTO "identity_schema"."salary_changes"
        ("user_id", "kind", "old_salary", "new_salary", "new_payment_day",
         "new_payer", "new_hired_at", "effective_from", "reason")
      SELECT a."id", 'initial', NULL, a."salary", a."payment_day",
             a."salary_payer", a."hired_at", a."hired_at",
             'Tizimdagi maosh (2026-12-07)'
        FROM "identity_schema"."admins" a
       WHERE a."is_deleted" = false
         AND a."salary" > 0
         AND a."hired_at" IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM "identity_schema"."salary_changes" s
            WHERE s."user_id" = a."id"
         )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "identity_schema"."salary_changes"`,
    );
    await queryRunner.query(`
      ALTER TABLE "identity_schema"."admins"
        DROP COLUMN IF EXISTS "salary_payer",
        DROP COLUMN IF EXISTS "hired_at"
    `);
    await queryRunner.query(
      `DROP TYPE IF EXISTS "identity_schema"."admins_salary_payer_enum"`,
    );
  }
}
