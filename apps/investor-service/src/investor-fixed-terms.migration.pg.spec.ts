import { randomUUID } from 'node:crypto';
import { DataSource, type MigrationInterface } from 'typeorm';
import { InvestorShareTerms1716000000256 } from '../../../migrations/1716000000256-InvestorShareTerms';
import { InvestorFixedMonthlyTerms1716000000286 } from '../../../migrations/1716000000286-InvestorFixedMonthlyTerms';
import { InvestorShareTerm } from './entities/investor-share-term.entity';

/**
 * Migratsiya 286 (ega 2026-12-07 — «Belgilangan oylik to'lov» turi) haqiqiy
 * Postgres'da, o'z vaqtinchalik bazasida:
 *  • mavjud `net` shart va investor o'zgarmaydi;
 *  • `fixed` shart: foizsiz, summa YOKI kapital foizi (aynan bittasi);
 *    noto'g'ri birikmalarni CHECK rad etadi;
 *  • investors: `fixed` turi, `share_ends_at`, `monthly_*` nusxasi;
 *  • qayta yurgizish — xatosiz; down() — `fixed` bo'lsa to'xtaydi, aks
 *    holda ustunlar va cheklovlar qaytadi.
 */
const pgUri =
  process.env.INVESTOR_PG_TEST_URI ?? process.env.FINANCE_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

describePg('migratsiya 286 — belgilangan oylik to`lov', () => {
  const dbName = `spec_m286_${randomUUID().replace(/-/g, '').slice(0, 10)}_test`;
  let admin: DataSource;
  let db: DataSource;
  const m256 = new InvestorShareTerms1716000000256();
  const m286 = new InvestorFixedMonthlyTerms1716000000286();

  const run = async (
    migration: MigrationInterface,
    direction: 'up' | 'down',
  ) => {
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

  const terms = 'investor_schema.investor_share_terms';
  const insertTerm = (values: string) =>
    db.query(
      `INSERT INTO ${terms} ("investor_id", "share_percent", "profit_basis", "monthly_amount", "monthly_percent", "effective_from") VALUES ${values}`,
    );

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri as string);
    url.pathname = `/${dbName}`;
    db = new DataSource({
      type: 'postgres',
      url: url.toString(),
      schema: 'investor_schema',
      entities: [InvestorShareTerm],
      synchronize: false,
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "investor_schema"`);
    await db.query(`
      CREATE TABLE "investor_schema"."investors" (
        "id" BIGSERIAL PRIMARY KEY,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "is_deleted" boolean NOT NULL DEFAULT false,
        "user_id" bigint NOT NULL,
        "name" varchar NOT NULL,
        "phone_number" varchar NOT NULL,
        "share_percent" NUMERIC(5,2)
      )
    `);
    await db.query(`
      CREATE TABLE "investor_schema"."investments" (
        "id" BIGSERIAL PRIMARY KEY,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "is_deleted" boolean NOT NULL DEFAULT false,
        "investor_id" bigint NOT NULL,
        "amount" NUMERIC(14,2) NOT NULL,
        "invested_at" TIMESTAMPTZ NOT NULL
      )
    `);
    await db.query(`
      INSERT INTO "investor_schema"."investors"
        ("id", "createdAt", "user_id", "name", "phone_number", "share_percent")
      VALUES
        (1, '2026-11-02T00:00:00Z', 25, 'A', '+998900000001', 5),
        (2, '2026-11-02T00:00:00Z', 26, 'B', '+998900000002', NULL)
    `);
    await run(m256, 'up');
    await run(m286, 'up');
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await admin?.destroy();
  });

  it('mavjud `net` shart va investor o`zgarmaydi; qayta yurgizish xatosiz', async () => {
    await run(m286, 'up');
    const rows = await db.query(
      `SELECT "share_percent"::float AS share, "profit_basis", "monthly_amount", "monthly_percent" FROM ${terms}`,
    );
    expect(rows).toEqual([
      {
        share: 5,
        profit_basis: 'net',
        monthly_amount: null,
        monthly_percent: null,
      },
    ]);
    const [investor] = await db.query(
      `SELECT "profit_basis", "share_ends_at", "monthly_amount" FROM investor_schema.investors WHERE id = 1`,
    );
    expect(investor).toEqual({
      profit_basis: 'net',
      share_ends_at: null,
      monthly_amount: null,
    });
  });

  it('⭐ `fixed`: summa yoki foiz bilan yoziladi, entity o`qiydi', async () => {
    await insertTerm(`(2, NULL, 'fixed', 5000000, NULL, '2026-11-01')`);
    const [row] = await db
      .getRepository(InvestorShareTerm)
      .find({ where: { investor_id: '2' } });
    expect(row).toMatchObject({
      share_percent: null,
      profit_basis: 'fixed',
      monthly_amount: 5000000,
      monthly_percent: null,
      effective_from: '2026-11-01',
    });
    await db.query(
      `UPDATE investor_schema.investors SET "profit_basis" = 'fixed', "monthly_amount" = 5000000, "share_ends_at" = '2027-11-01' WHERE id = 2`,
    );
  });

  it.each([
    [
      `(2, NULL, 'fixed', NULL, NULL, '2026-12-01')`,
      /CHK_investor_share_terms_kind/,
    ],
    [
      `(2, NULL, 'fixed', 100, 3, '2026-12-01')`,
      /CHK_investor_share_terms_kind/,
    ],
    [
      `(2, 10, 'fixed', 100, NULL, '2026-12-01')`,
      /CHK_investor_share_terms_kind/,
    ],
    [
      `(1, NULL, 'net', NULL, NULL, '2026-12-01')`,
      /CHK_investor_share_terms_kind/,
    ],
    [
      `(1, 10, 'net', 100, NULL, '2026-12-01')`,
      /CHK_investor_share_terms_kind/,
    ],
    [
      `(2, NULL, 'fixed', NULL, 120, '2026-12-01')`,
      /CHK_investor_share_terms_monthly/,
    ],
    [
      `(2, NULL, 'fixed', -5, NULL, '2026-12-01')`,
      /CHK_investor_share_terms_monthly/,
    ],
    [
      `(2, NULL, 'revenue', 5, NULL, '2026-12-01')`,
      /CHK_investor_share_terms_basis/,
    ],
  ])('%s — CHECK rad etadi', async (values, error) => {
    await expect(insertTerm(values)).rejects.toThrow(error);
  });

  it('down(): `fixed` bor — to`xtaydi; olib tashlansa — qaytadi', async () => {
    await expect(run(m286, 'down')).rejects.toThrow(/'fixed' investorlar bor/);
    await db.query(`DELETE FROM ${terms} WHERE "profit_basis" = 'fixed'`);
    await db.query(
      `UPDATE investor_schema.investors SET "profit_basis" = 'net', "monthly_amount" = NULL, "share_ends_at" = NULL WHERE id = 2`,
    );
    await run(m286, 'down');
    const columns = await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'investor_schema'
         AND column_name IN ('monthly_amount', 'monthly_percent', 'share_ends_at')`,
    );
    expect(columns).toHaveLength(0);
    await expect(
      insertTerm(`(1, NULL, 'net', NULL, NULL, '2027-01-01')`).catch(() =>
        db.query(
          `INSERT INTO ${terms} ("investor_id", "share_percent", "profit_basis", "effective_from") VALUES (1, NULL, 'net', '2027-01-01')`,
        ),
      ),
    ).rejects.toThrow(/null value|not-null/);
  });
});
