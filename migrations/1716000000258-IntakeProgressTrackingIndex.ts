import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * wTu14ux7 — «QABUL VA YARATISH» KUNLIK HISOBI (`GET /orders/intake-progress`):
 * bugun nechta buyurtma bor va nechtasi qabul qilingan.
 *
 * `received` soni — joriy ish kunida `new` → `received` bo'lgan buyurtmalar
 * (`order_tracking`). Jadvalda faqat `(order_id, created_at)` indeksi bor —
 * kun oralig'i bo'yicha so'rov butun tracking jadvalini o'qirdi (u buyurtmalar
 * sonidan bir necha barobar katta). Qism indeks faqat qabul yozuvlarini
 * (`from_status = 'new' AND to_status = 'received'`) `created_at` bo'yicha
 * saqlaydi — kunlik hisob bir necha yuz qatorni o'qiydi.
 *
 * Faqat indeks: ustun, ma'lumot yoki backfill yo'q.
 *
 * down(): indeks o'chiriladi.
 *
 * Sxema nomi konstruktorda (sukut `order_schema`) — pg spec alohida sxemada
 * yurgizadi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class IntakeProgressTrackingIndex1716000000258 implements MigrationInterface {
  name = 'IntakeProgressTrackingIndex1716000000258';

  private readonly order: string;

  constructor(orderSchema = 'order_schema') {
    if (!SCHEMA_NAME.test(orderSchema)) {
      throw new Error(
        'IntakeProgressTrackingIndex1716000000258: noto‘g‘ri sxema nomi',
      );
    }
    this.order = orderSchema;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const o = this.order;
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"${o}"."order_tracking"') IS NULL THEN
          RETURN;
        END IF;
        CREATE INDEX IF NOT EXISTS "IDX_order_tracking_new_received_at"
          ON "${o}"."order_tracking" ("created_at")
          WHERE "from_status" = 'new' AND "to_status" = 'received';
      END
      $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const o = this.order;
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"${o}"."order_tracking"') IS NULL THEN
          RETURN;
        END IF;
        DROP INDEX IF EXISTS "${o}"."IDX_order_tracking_new_received_at";
      END
      $$
    `);
  }
}
