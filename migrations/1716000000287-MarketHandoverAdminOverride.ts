import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bekorlarni marketga BELGILAB topshirish (ega qarori 2026-12-08):
 *
 *   1) `market_cancelled_handover_sessions.authorized_via` CHECK — `no_qr` va
 *      `admin` qo'shiladi.
 *      ⚠️ XATO TUZATISHI: skan auditi #43 (e4413352) QR talab qilinmaydigan
 *      market uchun ichki sessiyaga `authorized_via = 'no_qr'` yozadi, lekin
 *      156-migratsiya CHECK'i faqat `('qr', 'pin')` ga ruxsat berardi — bunday
 *      marketga topshirish INSERT'da CHECK xatosi bilan yiqilardi.
 *   2) `orders.market_handover_method` CHECK — `admin` qo'shiladi: superadmin
 *      market QR/PIN'isiz, yopiq ro'yxatdagi sabab bilan topshirdi
 *      (BeePost `ADMIN_OVERRIDE` naqshi).
 *
 * Ikkala ustun ham varchar (8 / 16) — `admin` sig'adi, jadval qayta yozilmaydi
 * (faqat cheklov almashadi; mavjud qatorlar yangi ro'yxatga kiradi).
 *
 * down(): eski ro'yxatlar. `admin` yozilgan qator bo'lsa — to'xtaydi (ma'lumot
 * yo'qolmasin); `no_qr` sessiyalar bo'lsa ham to'xtaydi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class MarketHandoverAdminOverride1716000000287 implements MigrationInterface {
  name = 'MarketHandoverAdminOverride1716000000287';

  private readonly schema: string;

  constructor(schema = 'order_schema') {
    if (!SCHEMA_NAME.test(schema)) {
      throw new Error(
        'MarketHandoverAdminOverride1716000000287: noto‘g‘ri sxema nomi',
      );
    }
    this.schema = schema;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const s = this.schema;
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"${s}"."market_cancelled_handover_sessions"') IS NOT NULL THEN
          ALTER TABLE "${s}"."market_cancelled_handover_sessions"
            DROP CONSTRAINT IF EXISTS "CHK_market_cancelled_handover_authorized_via";
          ALTER TABLE "${s}"."market_cancelled_handover_sessions"
            ADD CONSTRAINT "CHK_market_cancelled_handover_authorized_via"
            CHECK ("authorized_via" IS NULL
              OR "authorized_via" IN ('qr', 'pin', 'no_qr', 'admin'));
        END IF;
        IF to_regclass('"${s}"."orders"') IS NOT NULL THEN
          ALTER TABLE "${s}"."orders"
            DROP CONSTRAINT IF EXISTS "CHK_orders_market_handover_method";
          ALTER TABLE "${s}"."orders"
            ADD CONSTRAINT "CHK_orders_market_handover_method"
            CHECK ("market_handover_method" IS NULL
              OR "market_handover_method" IN ('qr', 'manual', 'no_qr', 'pin', 'admin'));
        END IF;
      END
      $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const s = this.schema;
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"${s}"."orders"') IS NOT NULL THEN
          IF EXISTS (
            SELECT 1 FROM "${s}"."orders"
             WHERE "market_handover_method" = 'admin'
          ) THEN
            RAISE EXCEPTION 'MarketHandoverAdminOverride1716000000287.down: market_handover_method=admin qatorlari bor';
          END IF;
          ALTER TABLE "${s}"."orders"
            DROP CONSTRAINT IF EXISTS "CHK_orders_market_handover_method";
          ALTER TABLE "${s}"."orders"
            ADD CONSTRAINT "CHK_orders_market_handover_method"
            CHECK ("market_handover_method" IS NULL
              OR "market_handover_method" IN ('qr', 'manual', 'no_qr', 'pin'));
        END IF;
        IF to_regclass('"${s}"."market_cancelled_handover_sessions"') IS NOT NULL THEN
          IF EXISTS (
            SELECT 1 FROM "${s}"."market_cancelled_handover_sessions"
             WHERE "authorized_via" IN ('no_qr', 'admin')
          ) THEN
            RAISE EXCEPTION 'MarketHandoverAdminOverride1716000000287.down: authorized_via no_qr/admin sessiyalari bor';
          END IF;
          ALTER TABLE "${s}"."market_cancelled_handover_sessions"
            DROP CONSTRAINT IF EXISTS "CHK_market_cancelled_handover_authorized_via";
          ALTER TABLE "${s}"."market_cancelled_handover_sessions"
            ADD CONSTRAINT "CHK_market_cancelled_handover_authorized_via"
            CHECK ("authorized_via" IS NULL
              OR "authorized_via" IN ('qr', 'pin'));
        END IF;
      END
      $$
    `);
  }
}
