import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * (2026-12-19, ega) Oddiy «Filialdan bosh ofisga o'tkazma» ni (`branch_to_main`,
 * naqd va `click`) QAYTARISH / SUMMASINI TAHRIRLASH — T6 ning davomi (186).
 *
 *  1. `payment_corrections.payment_kind` += `branch_payment`
 *     (`CHK_PAYMENT_CORRECTIONS_KIND`).
 *  2. BACKFILL (oxirgi 365 kun): shu paytgacha bu to'lovning ikki oyog'i
 *     (filial EXPENSE + MAIN INCOME) bog'lanmagan edi. Oyoqlar AYNAN
 *     aniqlansa bitta `transfer_id` oladi: bir xil `amount`, `created_by`,
 *     `payment_method`, filial, vaqt farqi ≤ 5 s — juftlik IKKI TOMONDAN
 *     yagona. Noaniq (ikki nomzod) — NULL qoladi (API `LEGACY_UNLINKED`):
 *     taxmin bilan bog'lansa begona to'lovning oyog'i qaytarilardi.
 *
 * Pulga TEGMAYDI — faqat bog'lovchi ustun. `click_to_market` («Filialdan
 * marketga o'tkazma», to'rt oyoq) qamrovda emas: yangilari `transfer_id` ni
 * o'zi yozadi, qisman guruh esa qaytarilsa pul yarim qaytgan bo'lardi.
 *
 * Qayta yurgizish xavfsiz: backfill faqat `transfer_id IS NULL` qatorlarga.
 * ⚠️ Migratsiya bilan finance-service qayta ishga tushishi orasida eski kod
 * yozgan o'tkazma bog'lanmay qoladi (`LEGACY_UNLINKED`).
 *
 * down(): cheklov avvalgi holatiga qaytadi (`NOT VALID` — yozilgan
 * `branch_payment` jurnal qatorlari o'chirilmaydi va xalaqit bermaydi).
 * Bog'langan `transfer_id` lar qoladi: eski kod bunday juftni tuzatishga
 * ruxsat bermaydi, zararsiz.
 */
export class BranchToMainCorrections1716000000297 implements MigrationInterface {
  name = 'BranchToMainCorrections1716000000297';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, 'payment_corrections'))) {
      return;
    }
    await queryRunner.query(`
      ALTER TABLE "finance_schema"."payment_corrections"
        DROP CONSTRAINT IF EXISTS "CHK_PAYMENT_CORRECTIONS_KIND"
    `);
    await queryRunner.query(`
      ALTER TABLE "finance_schema"."payment_corrections"
        ADD CONSTRAINT "CHK_PAYMENT_CORRECTIONS_KIND"
          CHECK ("payment_kind" IN ('courier_payment', 'market_payment', 'branch_payment'))
    `);
    if (await this.hasTable(queryRunner, 'cashbox_history')) {
      await this.backfill(queryRunner);
    }
  }

  private async backfill(queryRunner: QueryRunner): Promise<void> {
    // `ON COMMIT DROP` emas — tranzaksiyasiz yurgizilsa ham ishlaydi (186).
    await this.dropTempTables(queryRunner);
    await queryRunner.query(`
      CREATE TEMP TABLE "bm_legs" AS
      SELECT h."id", h."createdAt" AS created_at, h."amount",
             h."created_by", h."payment_method"::text AS payment_method,
             h."source_user_id" AS branch_id,
             cb."cashbox_type"::text AS cashbox_type
        FROM "finance_schema"."cashbox_history" h
        JOIN "finance_schema"."cashboxes" cb ON cb."id" = h."cashbox_id"
       WHERE h."transfer_id" IS NULL
         AND h."is_deleted" = false
         AND h."createdAt" >= now() - interval '365 days'
         AND h."source_type"::text = 'branch_to_main'
         AND h."payment_method"::text <> 'click_to_market'
         AND (
           (cb."cashbox_type"::text = 'branch' AND h."operation_type"::text = 'expense'
             AND cb."user_id" = h."source_user_id")
           OR (cb."cashbox_type"::text = 'main' AND h."operation_type"::text = 'income')
         )
    `);

    // Filial oyog'i ↔ MAIN oyog'i; yagonalik ikki tomondan.
    await queryRunner.query(`
      CREATE TEMP TABLE "bm_pairs" AS
      WITH p AS (
        SELECT b."id" AS branch_leg, m."id" AS main_leg
          FROM "bm_legs" b
          JOIN "bm_legs" m
            ON m.branch_id = b.branch_id
           AND m."amount" = b."amount"
           AND m."created_by" IS NOT DISTINCT FROM b."created_by"
           AND m.payment_method = b.payment_method
           AND abs(extract(epoch FROM (m.created_at - b.created_at))) <= 5
         WHERE b.cashbox_type = 'branch' AND m.cashbox_type = 'main'
      )
      SELECT branch_leg, main_leg,
             md5(random()::text || clock_timestamp()::text || branch_leg::text)::uuid AS tid
        FROM (
          SELECT p.*,
                 count(*) OVER (PARTITION BY p.branch_leg) AS n_branch,
                 count(*) OVER (PARTITION BY p.main_leg) AS n_main
            FROM p
        ) x
       WHERE n_branch = 1 AND n_main = 1
    `);

    await queryRunner.query(`
      UPDATE "finance_schema"."cashbox_history" h
         SET "transfer_id" = v.tid
        FROM "bm_pairs" p,
             LATERAL (VALUES (p.branch_leg, p.tid), (p.main_leg, p.tid)) v(leg, tid)
       WHERE h."id" = v.leg
         AND h."transfer_id" IS NULL
    `);

    const [counts] = (await queryRunner.query(`
      SELECT (SELECT count(*) FROM "bm_pairs")::int AS linked,
             (SELECT count(*) FROM "bm_legs" WHERE cashbox_type = 'branch')::int
               - (SELECT count(*) FROM "bm_pairs")::int AS branch_left,
             (SELECT count(*) FROM "bm_legs" WHERE cashbox_type = 'main')::int
               - (SELECT count(*) FROM "bm_pairs")::int AS main_left
    `)) as Array<{ linked: number; branch_left: number; main_left: number }>;
    console.log(
      `[migration 297] filial → bosh ofis: bog'landi ${counts.linked} ta to'lov, ` +
        `noaniq qoldi ${counts.branch_left} ta filial va ${counts.main_left} ta asosiy kassa qatori`,
    );
    await this.dropTempTables(queryRunner);
  }

  private async dropTempTables(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS pg_temp."bm_pairs", pg_temp."bm_legs"`,
    );
  }

  private async hasTable(
    queryRunner: QueryRunner,
    table: string,
  ): Promise<boolean> {
    const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
      `finance_schema.${table}`,
    ])) as Array<{ t: string | null }>;
    return Boolean(t);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, 'payment_corrections'))) {
      return;
    }
    await queryRunner.query(`
      ALTER TABLE "finance_schema"."payment_corrections"
        DROP CONSTRAINT IF EXISTS "CHK_PAYMENT_CORRECTIONS_KIND"
    `);
    await queryRunner.query(`
      ALTER TABLE "finance_schema"."payment_corrections"
        ADD CONSTRAINT "CHK_PAYMENT_CORRECTIONS_KIND"
          CHECK ("payment_kind" IN ('courier_payment', 'market_payment')) NOT VALID
    `);
  }
}
