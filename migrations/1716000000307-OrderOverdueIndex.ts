import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * «LIMITDAN OSHGANLAR» (ega 2026-12-23) — `GET /orders?overdue=24|48|72`.
 *
 * order_schema.orders: qism ifoda indeksi `IDX_orders_overdue` —
 * `COALESCE(last_handover_at, "createdAt")` WHERE joy bizda (HQ / BRANCH /
 * COURIER), holat ochiq (qabul qilingan, yo'lda, kutilmoqda, mijoz
 * kutilmoqda, bekor, bekor — jo'natilgan) va o'chirilmagan. Shart va ifoda
 * `apps/order-service/src/order-overdue/order-overdue.ts` bilan AYNAN bir xil
 * (aks holda planner indeksni olmaydi). Ochiq buyurtmalar jadvalning kichik
 * qismi — indeks kichik.
 *
 * Ustun qo'shilmaydi, backfill yo'q. down(): indeks o'chiriladi.
 *
 * Sxema nomi konstruktorda (sukut `order_schema`) — pg spec alohida sxemada
 * yurgizadi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class OrderOverdueIndex1716000000307 implements MigrationInterface {
  name = 'OrderOverdueIndex1716000000307';

  private readonly order: string;

  constructor(orderSchema = 'order_schema') {
    if (!SCHEMA_NAME.test(orderSchema)) {
      throw new Error('OrderOverdueIndex1716000000307: noto‘g‘ri sxema nomi');
    }
    this.order = orderSchema;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const o = this.order;
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"${o}"."orders"') IS NULL THEN
          RETURN;
        END IF;
        CREATE INDEX IF NOT EXISTS "IDX_orders_overdue"
          ON "${o}"."orders" ((COALESCE("last_handover_at", "createdAt")))
          WHERE "holder_type" IN ('COURIER', 'BRANCH', 'HQ')
            AND "status" IN ('received', 'on the road', 'waiting', 'waiting_customer', 'cancelled', 'cancelled (sent)')
            AND "is_deleted" = false;
      END
      $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const o = this.order;
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"${o}"."orders"') IS NULL THEN
          RETURN;
        END IF;
        DROP INDEX IF EXISTS "${o}"."IDX_orders_overdue";
      END
      $$
    `);
  }
}
