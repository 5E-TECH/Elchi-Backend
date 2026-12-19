import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bekor pochta kimdan va nima uchun (2026-12-19, ega: «Pochtada shunga
 * o'xshagan kamchiliklar juda ko'p»).
 *
 *  - `source_branch_id` — pochtani JO'NATGAN filial. `posts.branch_id` bekor
 *    pochtada — MANZIL (filial yoki Bosh ofis), jo'natuvchi filial esa faqat
 *    jo'natgan odamning HOZIRGI biriktiruvidan aniqlanardi: menejer boshqa
 *    filialga o'tsa, «Filialga qaytarish» noto'g'ri filialga ketardi, filial
 *    xodimi esa Bosh ofisga jo'natilgan pochtani ro'yxatda ko'ra olmasdi.
 *  - `returned_from_post_id` — qabul qiluvchi olmagan buyurtmalar uchun
 *    ochilgan qaytarish pochtasi: qaysi pochtadan. Kuryer uni o'zi jo'natgan
 *    pochtadan ajrata oladi.
 *
 * BACKFILL yo'q: eski qatorlar NULL — kod avvalgi usulga (joriy biriktiruv)
 * qaytadi. Faqat qo'shiladigan, NULL ruxsatli ustunlar — jadval qayta
 * yozilmaydi; indeks qisman (faqat bekor pochtalarda to'ladi).
 */
const TABLE = '"logistics_schema"."posts"';

export class PostSourceBranch1716000000298 implements MigrationInterface {
  name = 'PostSourceBranch1716000000298';

  private async exists(queryRunner: QueryRunner): Promise<boolean> {
    const rows = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
      TABLE,
    ])) as Array<{ t: string | null }>;
    return Boolean(rows?.[0]?.t);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.exists(queryRunner))) return;
    await queryRunner.query(`
      ALTER TABLE ${TABLE}
        ADD COLUMN IF NOT EXISTS "source_branch_id" bigint NULL,
        ADD COLUMN IF NOT EXISTS "returned_from_post_id" bigint NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_POST_SOURCE_BRANCH"
        ON ${TABLE} ("source_branch_id")
        WHERE "source_branch_id" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.exists(queryRunner))) return;
    await queryRunner.query(`
      ALTER TABLE ${TABLE}
        DROP COLUMN IF EXISTS "returned_from_post_id",
        DROP COLUMN IF EXISTS "source_branch_id"
    `);
  }
}
