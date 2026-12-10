import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AdminsPhoneCustomerStaffSplit1716000000291 } from '../../../migrations/1716000000291-AdminsPhoneCustomerStaffSplit';

/**
 * Migratsiya 291 (Rizo e2e, 2026-12-10) HAQIQIY Postgres'da: telefon
 * mijoz va xodim uchun ALOHIDA noyob.
 *  - `up`: eski butun-jadval noyob (indeks YOKI synchronize CONSTRAINT)
 *    olib tashlanadi, ikkita partial unique + oddiy indeks; qayta
 *    yurgizish xavfsiz; guruh ichida takror bo'lsa — hech narsa o'zgarmaydi;
 *  - yangi qoida: kuryer + mijoz bitta raqamda — OK; ikkinchi kuryer yoki
 *    ikkinchi mijoz — 23505; o'chirilgan qator cheklanmaydi;
 *  - `down`: raqam mijoz+xodimda bo'lsa — xato, hech narsa o'zgarmaydi;
 *    ziddiyat yo'q bo'lsa eski indeks qaytadi.
 *
 * O'z vaqtinchalik bazasi (oxirida o'chiriladi); faqat lokal xost:
 *   IDENTITY_PHONE_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/postgres
 */
const pgUri = process.env.IDENTITY_PHONE_PG_TEST_URI;
const localHost = (() => {
  if (!pgUri) return false;
  return ['127.0.0.1', 'localhost'].includes(new URL(pgUri).hostname);
})();
const describePg = localHost ? describe : describe.skip;

const PHONE = '+998900000011';

describePg('1716000000291 — admins telefon: mijoz / xodim alohida (pg)', () => {
  const dbName = `spec_phonesplit_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  let admin: DataSource;
  let db: DataSource;
  const migration = new AdminsPhoneCustomerStaffSplit1716000000291();

  const dbUrl = () => {
    const url = new URL(pgUri!);
    url.pathname = `/${dbName}`;
    return url.toString();
  };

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

  const phoneIndexes = async (): Promise<string[]> =>
    (
      await db.query<Array<{ indexname: string }>>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = 'identity_schema' AND tablename = 'admins'
            AND indexdef ILIKE '%phone_number%'
          ORDER BY indexname`,
      )
    ).map((row) => row.indexname);

  let seq = 0;
  const insert = (role: string, phone = PHONE, deleted = false) =>
    db.query(
      `INSERT INTO identity_schema.admins (name, phone_number, password, role, is_deleted)
       VALUES ($4, $1, 'x', $2, $3) RETURNING id::text AS id`,
      [phone, role, deleted, `${role}-${++seq}`],
    );

  const pgCode = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      const e = error as { code?: string; constraint?: string };
      return `${e.code}:${e.constraint ?? ''}`;
    }
  };

  /** Prod holati: baseline jadval (rol — enum) + eski noyob. */
  const resetTable = async (
    legacy: 'index' | 'constraint' | 'none' = 'index',
  ) => {
    await db.query(`DROP SCHEMA IF EXISTS "identity_schema" CASCADE`);
    await db.query(`CREATE SCHEMA "identity_schema"`);
    await db.query(`
      CREATE TYPE "identity_schema"."admins_role_enum" AS ENUM
        ('superadmin','admin','courier','registrator','market','customer',
         'operator','market_operator','manager','branch','investor','logist')`);
    await db.query(`
      CREATE TABLE "identity_schema"."admins" (
        "id" BIGSERIAL PRIMARY KEY,
        "is_deleted" boolean NOT NULL DEFAULT false,
        "name" varchar(100) NOT NULL,
        "phone_number" varchar(20) NOT NULL,
        "password" varchar(255) NOT NULL,
        "username" varchar(60),
        "role" "identity_schema"."admins_role_enum" NOT NULL DEFAULT 'admin'
      )`);
    await db.query(
      `CREATE UNIQUE INDEX "UQ_admins_username" ON "identity_schema"."admins" ("username") WHERE "username" IS NOT NULL`,
    );
    // Telefon qatnashgan, lekin BOSHQA noyob indeks — tegilmasligi kerak.
    await db.query(
      `CREATE UNIQUE INDEX "UQ_spec_phone_name" ON "identity_schema"."admins" ("phone_number", "name")`,
    );
    if (legacy === 'index') {
      await db.query(
        `CREATE UNIQUE INDEX "UQ_admins_phone_number" ON "identity_schema"."admins" ("phone_number")`,
      );
    } else if (legacy === 'constraint') {
      // Eski TypeORM synchronize: `@Column({ unique: true })` → CONSTRAINT.
      await db.query(
        `ALTER TABLE "identity_schema"."admins" ADD CONSTRAINT "UQ_3a1b2c4d5e6f7a8b9c0d1e2f3a4" UNIQUE ("phone_number")`,
      );
    }
  };

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    db = new DataSource({ type: 'postgres', url: dbUrl() });
    await db.initialize();
  }, 60_000);

  afterAll(async () => {
    await db?.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  it('up: eski noyob indeks olib tashlanadi, yangi indekslar; qayta yurgizish xavfsiz', async () => {
    await resetTable('index');
    await insert('courier');
    await insert('customer', '+998900000022');
    await insert('courier', `${PHONE}-d1`, true);

    await run('up');
    await run('up');

    expect(await phoneIndexes()).toEqual([
      'IDX_admins_phone_number',
      'UQ_admins_phone_customer',
      'UQ_admins_phone_staff',
      'UQ_spec_phone_name',
    ]);
    // Mavjud qatorlar o'zgarmadi.
    expect(
      await db.query(
        `SELECT role::text, phone_number, is_deleted FROM identity_schema.admins ORDER BY id`,
      ),
    ).toEqual([
      { role: 'courier', phone_number: PHONE, is_deleted: false },
      { role: 'customer', phone_number: '+998900000022', is_deleted: false },
      { role: 'courier', phone_number: `${PHONE}-d1`, is_deleted: true },
    ]);
  });

  it('⭐ yangi qoida: kuryer + mijoz bitta raqamda OK; ikkinchi kuryer / ikkinchi mijoz — 23505', async () => {
    // Avvalgi testdan: kuryer PHONE bilan bor.
    expect(await pgCode(insert('customer'))).toBe('ok');
    expect(await pgCode(insert('courier'))).toBe('23505:UQ_admins_phone_staff');
    expect(await pgCode(insert('market'))).toBe('23505:UQ_admins_phone_staff');
    expect(await pgCode(insert('customer'))).toBe(
      '23505:UQ_admins_phone_customer',
    );
    // O'chirilgan qator cheklanmaydi (ikkalasida ham).
    expect(await pgCode(insert('courier', PHONE, true))).toBe('ok');
    expect(await pgCode(insert('customer', PHONE, true))).toBe('ok');
  });

  it('rol bo`yicha qidiruv partial indeksdan foydalanadi (seq scan emas)', async () => {
    await db.query(`
      INSERT INTO identity_schema.admins (name, phone_number, password, role)
      SELECT 'n' || g, '+99891' || lpad(g::text, 7, '0'), 'x',
             CASE WHEN g % 2 = 0 THEN 'customer' ELSE 'courier' END::identity_schema.admins_role_enum
        FROM generate_series(1, 5000) g`);
    await db.query(`ANALYZE identity_schema.admins`);
    const plan = async (sql: string, params: unknown[]) =>
      JSON.stringify(await db.query(`EXPLAIN ${sql}`, params));
    const staffPlan = await plan(
      `SELECT id FROM identity_schema.admins
        WHERE phone_number = $1 AND is_deleted = $2 AND role != $3`,
      [PHONE, false, 'customer'],
    );
    const customerPlan = await plan(
      `SELECT id FROM identity_schema.admins
        WHERE phone_number = $1 AND role = $2 AND is_deleted = $3`,
      [PHONE, 'customer', false],
    );
    const anyPlan = await plan(
      `SELECT id FROM identity_schema.admins WHERE phone_number = $1`,
      [PHONE],
    );
    for (const text of [staffPlan, customerPlan, anyPlan]) {
      expect(text).not.toContain('Seq Scan');
    }
  });

  it('down: raqam mijoz + xodimda bo`lsa — xato, hech narsa o`zgarmaydi (id lar bilan, raqamsiz)', async () => {
    const before = await phoneIndexes();
    let message = '';
    try {
      await run('down');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('AdminsPhoneCustomerStaffSplit down');
    expect(message).toMatch(/\[\d+, \d+/);
    expect(message).not.toContain('998900000011');
    expect(await phoneIndexes()).toEqual(before);
  });

  it('down: ziddiyat yo`q — eski butun-jadval noyob indeks qaytadi', async () => {
    await resetTable('index');
    await insert('courier');
    await run('up');
    await insert('customer', '+998900000033');
    await run('down');
    expect(await phoneIndexes()).toEqual([
      'UQ_admins_phone_number',
      'UQ_spec_phone_name',
    ]);
    expect(await pgCode(insert('customer'))).toBe(
      '23505:UQ_admins_phone_number',
    );
  });

  it('up: eski synchronize CONSTRAINT (UQ_<hash>) ham olib tashlanadi', async () => {
    await resetTable('constraint');
    await insert('courier');
    await run('up');
    expect(
      await db.query(
        `SELECT conname FROM pg_constraint
          WHERE conrelid = 'identity_schema.admins'::regclass AND contype = 'u'`,
      ),
    ).toEqual([]);
    expect(await phoneIndexes()).toEqual([
      'IDX_admins_phone_number',
      'UQ_admins_phone_customer',
      'UQ_admins_phone_staff',
      'UQ_spec_phone_name',
    ]);
    expect(await pgCode(insert('customer'))).toBe('ok');
  });

  it('up: eski cheklov yo`q va guruh ichida takror bor — to`xtaydi, hech narsa o`zgarmaydi', async () => {
    await resetTable('none');
    await db.query(`DROP INDEX identity_schema."UQ_spec_phone_name"`);
    await insert('courier');
    await insert('market');
    let message = '';
    try {
      await run('up');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('AdminsPhoneCustomerStaffSplit');
    expect(message).not.toContain('998900000011');
    expect(await phoneIndexes()).toEqual([]);
  });
});
