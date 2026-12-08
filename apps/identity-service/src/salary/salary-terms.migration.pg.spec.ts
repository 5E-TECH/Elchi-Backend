import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SalaryPayer } from '@app/common';
import { SalaryTermsIdentity1716000000279 } from '../../../../migrations/1716000000279-SalaryTermsIdentity';
import { SalaryChange } from '../entities/salary-change.entity';

/**
 * Migratsiya 279 (ega 2026-12-07) HAQIQIY Postgres'da: `admins.hired_at`
 * tizimga qo'shilgan kun (Toshkent) bilan to'ldiriladi, maoshli tirik
 * xodimga bitta `initial` tarix qatori, qayta yurgizish xavfsiz, `down()`
 * hammasini olib tashlaydi; `SalaryChange` entity jadvalga mos.
 *
 * O'z vaqtinchalik bazasi (oxirida o'chiriladi); faqat lokal xost:
 *   IDENTITY_SALARY_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/postgres
 */
const pgUri = process.env.IDENTITY_SALARY_PG_TEST_URI;
const localHost = (() => {
  if (!pgUri) return false;
  return ['127.0.0.1', 'localhost'].includes(new URL(pgUri).hostname);
})();
const describePg = localHost ? describe : describe.skip;

type Row = Record<string, unknown>;

describePg('2026-12-07 maosh shartlari — migratsiya 279 (pg)', () => {
  const dbName = `spec_salterms_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  let admin: DataSource;
  let db: DataSource;
  const migration = new SalaryTermsIdentity1716000000279();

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

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    db = new DataSource({
      type: 'postgres',
      url: dbUrl(),
      entities: [SalaryChange],
      synchronize: false,
    });
    await db.initialize();
    // Prod holati (faqat migratsiyaga kerakli ustunlar).
    await db.query(`CREATE SCHEMA "identity_schema"`);
    await db.query(`
      CREATE TABLE "identity_schema"."admins" (
        "id" BIGSERIAL PRIMARY KEY,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "is_deleted" BOOLEAN NOT NULL DEFAULT false,
        "salary" NUMERIC(14,2) NOT NULL DEFAULT 0,
        "payment_day" INT NULL
      )`);
    await db.query(`
      INSERT INTO "identity_schema"."admins"
        ("id", "createdAt", "is_deleted", "salary", "payment_day")
      VALUES
        (1, '2026-03-10T20:00:00Z', false, 3000000, 11),
        (2, '2026-03-10T10:00:00Z', false, 0, 5),
        (3, '2026-03-10T10:00:00Z', true, 2000000, 5)`);
  }, 60_000);

  afterAll(async () => {
    await db?.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  it('up: ishga kirgan sana — Toshkent kuni; initial — faqat maoshli tirik xodimga; qayta yurgizish xavfsiz', async () => {
    await run('up');
    await run('up');
    expect(
      await db.query<Row[]>(
        `SELECT id::text AS id, hired_at::text AS hired_at, salary_payer
           FROM identity_schema.admins ORDER BY id`,
      ),
    ).toEqual([
      // 20:00 UTC = ertasi kun 01:00 Toshkent
      { id: '1', hired_at: '2026-03-11', salary_payer: null },
      { id: '2', hired_at: '2026-03-10', salary_payer: null },
      { id: '3', hired_at: '2026-03-10', salary_payer: null },
    ]);
    const changes = await db.getRepository(SalaryChange).find();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual(
      expect.objectContaining({
        user_id: '1',
        kind: 'initial',
        old_salary: null,
        new_salary: 3_000_000,
        new_payment_day: 11,
        new_hired_at: '2026-03-11',
        effective_from: '2026-03-11',
      }),
    );
  });

  it('entity jadvalga yozadi (to`lovchi enum, sana)', async () => {
    await db.getRepository(SalaryChange).insert({
      user_id: '2',
      kind: 'change',
      old_salary: 0,
      new_salary: 2_500_000,
      old_payment_day: 5,
      new_payment_day: 5,
      old_payer: null,
      new_payer: SalaryPayer.BRANCH,
      old_hired_at: '2026-03-10',
      new_hired_at: '2026-03-10',
      effective_from: '2026-12-07',
      changed_by: '1',
      reason: 'Oshirildi',
    });
    const row = await db
      .getRepository(SalaryChange)
      .findOneByOrFail({ user_id: '2' });
    expect(row).toEqual(
      expect.objectContaining({
        new_salary: 2_500_000,
        new_payer: SalaryPayer.BRANCH,
        effective_from: '2026-12-07',
      }),
    );
    await db.query(
      `UPDATE identity_schema.admins SET salary_payer = 'hq' WHERE id = 2`,
    );
  });

  it('down: jadval, ustunlar va enum olib tashlanadi; keyin qayta up', async () => {
    await run('down');
    const columns = await db.query<Row[]>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'identity_schema' AND table_name = 'admins'
          AND column_name IN ('hired_at', 'salary_payer')`,
    );
    expect(columns).toEqual([]);
    const tables = await db.query<Row[]>(
      `SELECT to_regclass('identity_schema.salary_changes') AS t,
              to_regtype('identity_schema.admins_salary_payer_enum') AS e`,
    );
    expect(tables[0]).toEqual({ t: null, e: null });
    await run('up');
    expect(await db.getRepository(SalaryChange).count()).toBe(1);
  });
});
