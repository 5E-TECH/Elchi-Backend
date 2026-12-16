import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ega 2026-12-16 — «Omborga qaytdi» (B varianti, «faqat ekranda»).
 *
 * `order_schema.orders."returned_to_warehouse_at" timestamptz NULL` — ombor
 * buyurtmasi bekor bo'lib omborga qaytgan payt. Holat `returned_to_market`
 * QOLADI (pul, hisob-kitob va hamkor holat katalogi o'zgarmaydi); ekranda
 * `display_status = 'returned_to_warehouse'` («Omborga qaytdi»).
 *
 * BACKFILL — tracking'dagi `action = 'warehouse_returned'` (oxirgisi):
 * faqat hozir `returned_to_market` holatidagi va marketga keyinroq qo'lda
 * topshirilmagan (`market_handover_at` bo'sh yoki qaytishdan oldin)
 * buyurtmalar. `returned_to_warehouse_at IS NULL` sharti — qayta yurgizish
 * xatosiz va qiymatni almashtirmaydi. Production'da ombordan buyurtma yo'q
 * (2026-12-12 auditi) — 0 qator kutiladi.
 *
 * Indeks yo'q: filtr `status = 'returned_to_market'` bilan birga ishlaydi.
 * `ADD COLUMN ... NULL` (sukutsiz) — jadval qayta yozilmaydi. `lock_timeout`
 * 5 s (293 kabi): ochiq uzoq tranzaksiya bo'lsa DDL kutib turmaydi.
 *
 * down(): ustun o'chiriladi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class OrderReturnedToWarehouseAt1716000000294 implements MigrationInterface {
  name = 'OrderReturnedToWarehouseAt1716000000294';

  private readonly order: string;

  constructor(orderSchema = 'order_schema') {
    if (!SCHEMA_NAME.test(orderSchema)) {
      throw new Error(
        `OrderReturnedToWarehouseAt: noto'g'ri sxema: ${orderSchema}`,
      );
    }
    this.order = orderSchema;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(`
      ALTER TABLE "${this.order}"."orders"
        ADD COLUMN IF NOT EXISTS "returned_to_warehouse_at" timestamptz NULL
    `);
    await restore();
    await queryRunner.query(`
      UPDATE "${this.order}"."orders" o
         SET "returned_to_warehouse_at" = t."at"
        FROM (
          SELECT "order_id", MAX("created_at") AS "at"
            FROM "${this.order}"."order_tracking"
           WHERE "action" = 'warehouse_returned'
           GROUP BY "order_id"
        ) t
       WHERE o."id" = t."order_id"
         AND o."status" = 'returned_to_market'
         AND o."returned_to_warehouse_at" IS NULL
         AND (o."market_handover_at" IS NULL OR o."market_handover_at" < t."at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(`
      ALTER TABLE "${this.order}"."orders"
        DROP COLUMN IF EXISTS "returned_to_warehouse_at"
    `);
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
