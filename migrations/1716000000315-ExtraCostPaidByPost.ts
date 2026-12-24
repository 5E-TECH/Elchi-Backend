import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Qo'shimcha xarajatni kim qoplashi (ega, 2026-12-24): sukut — marketning
 * o'zi, tanlangan marketlarda — Pochta.
 *
 * `identity_schema.admins.extra_cost_paid_by_post` — boolean DEFAULT false
 * (hozirgi marketlar o'zgarmaydi).
 * `order_schema.orders.post_extra_cost` — integer DEFAULT 0: Pochta qoplagan
 * summa. Doimiy DEFAULT bilan ustun qo'shish jadvalni qayta yozmaydi.
 *
 * down(): ustunlar o'chiriladi — qoplangan summalar izi yo'qoladi va ularni
 * orqaga qaytarish (rollback) xarajatsiz bo'ladi.
 */
export class ExtraCostPaidByPost1716000000315 implements MigrationInterface {
  name = 'ExtraCostPaidByPost1716000000315';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "identity_schema"."admins"
        ADD COLUMN IF NOT EXISTS "extra_cost_paid_by_post" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "order_schema"."orders"
        ADD COLUMN IF NOT EXISTS "post_extra_cost" integer NOT NULL DEFAULT 0
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "order_schema"."orders"
        DROP COLUMN IF EXISTS "post_extra_cost"
    `);
    await queryRunner.query(`
      ALTER TABLE IF EXISTS "identity_schema"."admins"
        DROP COLUMN IF EXISTS "extra_cost_paid_by_post"
    `);
  }
}
