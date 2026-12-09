import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `orders.intake_hidden` — hamkor posilkasi SKANERGACHA YASHIRIN (ega
 * 2026-12-09, Rizo qopi).
 *
 * Partner API orqali oldindan yuklangan posilka (`order.create` +
 * `partner:<pid>:…` kaliti) `true` bilan yoziladi: Elchi xodimi uni hech
 * qayerda (ro'yxat, son, qidiruv, eksport, dashboard, hisobot) ko'rmaydi.
 * Xodim qop yoki posilka QR'ini SKANERLAGANDA (`receive-by-scan` →
 * `receiveNewOrders`) NEW → RECEIVED bilan BITTA shartli UPDATE'da `false`
 * bo'ladi va `createdAt` skan vaqtiga o'tadi (ega: ro'yxat va hisobotdagi
 * sana — skan kuni).
 *
 * ⚠️ SUKUT `false`, BACKFILL YO'Q — mavjud buyurtmalar ko'rinishda qoladi.
 * `ADD COLUMN ... DEFAULT false NOT NULL` — PG 11+ da faqat metadata
 * (jadval qayta yozilmaydi).
 */
export class OrderIntakeHidden1716000000290 implements MigrationInterface {
  name = 'OrderIntakeHidden1716000000290';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "order_schema"."orders"
        ADD COLUMN IF NOT EXISTS "intake_hidden" boolean NOT NULL DEFAULT false
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "order_schema"."orders"
        DROP COLUMN IF EXISTS "intake_hidden"
    `);
  }
}
