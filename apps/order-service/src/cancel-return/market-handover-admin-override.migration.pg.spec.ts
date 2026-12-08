import { DataSource } from 'typeorm';
import { MarketHandoverAdminOverride1716000000287 } from '../../../../migrations/1716000000287-MarketHandoverAdminOverride';

/**
 * Migratsiya 287 haqiqiy Postgres'da (o'z per-pid sxemasida):
 *  • 155/156 dagi ESKI cheklovlar bilan `authorized_via = 'no_qr'` INSERT'i
 *    yiqiladi — QR talab qilinmaydigan marketga topshirishdagi xato (skan
 *    auditi #43 `no_qr` sessiyasi CHECK'ga sig'masdi);
 *  • up() dan keyin `no_qr` va `admin` sessiya, `admin` usulli buyurtma
 *    yoziladi; ro'yxatdan tashqari qiymat baribir rad etiladi;
 *  • qayta yurgizish — xatosiz; down() — `admin` qator bo'lsa to'xtaydi,
 *    bo'lmasa eski cheklovlar qaytadi.
 *
 * Faqat lokal `/elchi_e_test`:
 *   ORDER_WAREHOUSE_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/elchi_e_test
 */
const uri = process.env.ORDER_WAREHOUSE_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_e_test'
  );
})();
const describePg = localTestDatabase ? describe : describe.skip;

const SCHEMA = `m287_order_${process.pid}`;

describePg('migratsiya 287 — market topshirish: no_qr / admin', () => {
  let db: DataSource;
  const migration = new MarketHandoverAdminOverride1716000000287(SCHEMA);

  const run = async (direction: 'up' | 'down') => {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await migration[direction](runner);
      await runner.commitTransaction();
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  };

  const insertSession = (via: string) =>
    db.query(
      `INSERT INTO "${SCHEMA}"."market_cancelled_handover_sessions" ("authorized_via") VALUES ($1)`,
      [via],
    );
  const insertOrder = (method: string) =>
    db.query(
      `INSERT INTO "${SCHEMA}"."orders" ("market_handover_method") VALUES ($1)`,
      [method],
    );

  beforeAll(async () => {
    db = new DataSource({ type: 'postgres', url: uri });
    await db.initialize();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    // 155 va 156 migratsiyalaridagi AYNAN shu cheklovlar (faqat kerakli ustunlar).
    await db.query(`
      CREATE TABLE "${SCHEMA}"."market_cancelled_handover_sessions" (
        "id" bigserial PRIMARY KEY,
        "authorized_via" character varying(8) NULL,
        CONSTRAINT "CHK_market_cancelled_handover_authorized_via"
          CHECK ("authorized_via" IS NULL OR "authorized_via" IN ('qr', 'pin'))
      )`);
    await db.query(`
      CREATE TABLE "${SCHEMA}"."orders" (
        "id" bigserial PRIMARY KEY,
        "market_handover_method" character varying(16) NULL,
        CONSTRAINT "CHK_orders_market_handover_method"
          CHECK ("market_handover_method" IS NULL
            OR "market_handover_method" IN ('qr', 'manual', 'no_qr', 'pin'))
      )`);
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await db.destroy();
    }
  });

  it('eski cheklov: QR’siz marketning `no_qr` sessiyasi yozilmaydi (xato tuzatilgunga qadar)', async () => {
    await expect(insertSession('no_qr')).rejects.toThrow(
      /CHK_market_cancelled_handover_authorized_via/,
    );
    await expect(insertOrder('admin')).rejects.toThrow(
      /CHK_orders_market_handover_method/,
    );
  });

  it('up(): no_qr va admin sessiya, admin usulli buyurtma yoziladi; begona qiymat rad etiladi; qayta yurgizish xatosiz', async () => {
    await run('up');
    await run('up');

    await expect(insertSession('no_qr')).resolves.toBeDefined();
    await expect(insertSession('admin')).resolves.toBeDefined();
    await expect(insertSession('qr')).resolves.toBeDefined();
    await expect(insertOrder('admin')).resolves.toBeDefined();
    await expect(insertOrder('pin')).resolves.toBeDefined();

    await expect(insertSession('hacker')).rejects.toThrow(
      /CHK_market_cancelled_handover_authorized_via/,
    );
    await expect(insertOrder('bulk')).rejects.toThrow(
      /CHK_orders_market_handover_method/,
    );
  });

  it('down(): admin qator bo‘lsa to‘xtaydi; tozalangach eski cheklovlar qaytadi', async () => {
    await expect(run('down')).rejects.toThrow(/market_handover_method=admin/);

    await db.query(
      `DELETE FROM "${SCHEMA}"."orders" WHERE "market_handover_method" = 'admin'`,
    );
    await expect(run('down')).rejects.toThrow(/authorized_via no_qr\/admin/);

    await db.query(
      `DELETE FROM "${SCHEMA}"."market_cancelled_handover_sessions" WHERE "authorized_via" IN ('no_qr', 'admin')`,
    );
    await run('down');
    await expect(insertSession('no_qr')).rejects.toThrow(
      /CHK_market_cancelled_handover_authorized_via/,
    );
    await expect(insertOrder('admin')).rejects.toThrow(
      /CHK_orders_market_handover_method/,
    );
  });
});
