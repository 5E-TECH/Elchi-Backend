import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * E6 — `order_schema.orders ("parent_order_id")` qism indeksi.
 *
 * Hamkor `GET /partner/shipments/:id` va `POST /partner/shipments/status`
 * (100 tagacha id) endi har posilka uchun qisman sotuvdan qolgan qismlarni
 * (`parent_order_id = :id`) o'qiydi (`order.partner_remainders`). Ustunda
 * indeks yo'q edi — har so'rov butun `orders` jadvalini o'qirdi (rollback va
 * bola ro'yxatlari ham shunday).
 *
 * QISM indeks (`WHERE parent_order_id IS NOT NULL`): ustun faqat qisman
 * sotuv bolalarida to'ladi — indeks kichik, oddiy buyurtma yozuviga
 * deyarli ta'sir qilmaydi.
 *
 * Faqat indeks: ustun, ma'lumot yoki backfill yo'q. `IF NOT EXISTS` —
 * qayta yurgizish xatosiz. `CONCURRENTLY` yo'q: production kutilgan
 * migratsiyalarni BITTA tranzaksiyada yurgizadi (scripts/db-prepare.ts).
 * ⚠️ Qurilish davomida `orders` ga yozish kutadi (SHARE qulf) — jadval bir
 * marta o'qiladi, indeksga faqat bolalar tushadi (soniyalar). `lock_timeout`
 * 5 s (243 kabi): ochiq uzoq tranzaksiya bo'lsa DDL kutib turmaydi —
 * migratsiya yiqiladi, qayta yurgiziladi.
 *
 * down(): indeks o'chiriladi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class OrderParentOrderIdIndex1716000000293 implements MigrationInterface {
  name = 'OrderParentOrderIdIndex1716000000293';

  private readonly order: string;

  constructor(orderSchema = 'order_schema') {
    if (!SCHEMA_NAME.test(orderSchema)) {
      throw new Error(
        `OrderParentOrderIdIndex: noto'g'ri sxema: ${orderSchema}`,
      );
    }
    this.order = orderSchema;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_ORDERS_PARENT_ORDER_ID"
        ON "${this.order}"."orders" ("parent_order_id")
        WHERE "parent_order_id" IS NOT NULL
    `);
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.order}"."IDX_ORDERS_PARENT_ORDER_ID"`,
    );
    await restore();
  }

  /** `lock_timeout` 5 s (tranzaksiya ichida, `is_local`); qaytaruvchi funksiya. */
  private async lockTimeout(
    queryRunner: QueryRunner,
  ): Promise<() => Promise<void>> {
    const [{ previous }] = (await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS previous`,
    )) as Array<{ previous: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    return async () => {
      await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
        previous,
      ]);
    };
  }
}
