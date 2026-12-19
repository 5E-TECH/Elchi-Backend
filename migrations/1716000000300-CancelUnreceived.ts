import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bekor pochtada qabul qilinmagan buyurtmalar (ega 2026-12-20: «qolgani xuddi
 * BeePost'ga o'xshab kuryer bekor buyurtmalarida qaytadan paydo bo'lsin …
 * kuryerlar qachon qaysi bekor buyurtma qabul qilinmaganini ko'rib tursin»).
 *
 *  - `orders.cancel_unreceived` — buyurtma hozir jo'natuvchining ro'yxatiga
 *    qaytgan: qachon, qaysi pochtada, kim qabul qilmagan. Qayta jo'natilsa
 *    yoki holati o'zgarsa — NULL.
 *  - `posts.unreceived_orders` — pochta yopilgach ham qaysi buyurtmalar qabul
 *    qilinmagani: `[{ order_id, at }]`.
 *
 * BACKFILL yo'q. Faqat qo'shiladigan, sukutsiz NULL ustunlar — jadval qayta
 * yozilmaydi. `lock_timeout` 5 s (294 kabi): ochiq uzoq tranzaksiya bo'lsa DDL
 * navbatda turib, buyurtma yozuvlarini to'xtatib qo'ymaydi.
 */
const COLUMNS = [
  { table: '"order_schema"."orders"', column: '"cancel_unreceived"' },
  { table: '"logistics_schema"."posts"', column: '"unreceived_orders"' },
];

export class CancelUnreceived1716000000300 implements MigrationInterface {
  name = 'CancelUnreceived1716000000300';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.alter(
      queryRunner,
      (column) => `ADD COLUMN IF NOT EXISTS ${column} jsonb NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.alter(
      queryRunner,
      (column) => `DROP COLUMN IF EXISTS ${column}`,
    );
  }

  private async alter(
    queryRunner: QueryRunner,
    change: (column: string) => string,
  ): Promise<void> {
    const [{ previous }] = (await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS previous`,
    )) as Array<{ previous: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    for (const { table, column } of COLUMNS) {
      const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
        table,
      ])) as Array<{ t: string | null }>;
      if (t) {
        await queryRunner.query(`ALTER TABLE ${table} ${change(column)}`);
      }
    }
    await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
      previous,
    ]);
  }
}
