import { DataSource } from 'typeorm';
import { RpcException } from '@nestjs/microservices';
import { MarketCoveredLoss1716000000314 } from '../../../../migrations/1716000000314-MarketCoveredLoss';
import { TariffLimitsService } from './tariff-limits.service';

/**
 * Tarif chegarasi va migratsiya 314 — HAQIQIY Postgres'da (2026-12-24, Market A
 * 35 000 / Menejer A 40 000 holati). Faqat lokal `/elchi_e_test`:
 *   CATALOG_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/elchi_e_test
 * O'z bazasini yaratadi — boshqa spec'larning sxemalariga tegmaydi.
 */
const uri = process.env.CATALOG_PG_TEST_URI;
const isLocal = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_e_test'
  );
})();

const DB_NAME = `elchi_tariff_limits_${process.pid}`;

const messageOf = async (promise: Promise<unknown>) => {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RpcException);
  return (error as RpcException).getError() as {
    statusCode: number;
    message: string;
    data: { reason: string; details: Record<string, string> };
  };
};

(isLocal ? describe : describe.skip)('Tarif chegarasi (pg)', () => {
  let admin: DataSource;
  let db: DataSource;
  let limits: TariffLimitsService;

  const migrate = async (direction: 'up' | 'down') => {
    const runner = db.createQueryRunner();
    try {
      await new MarketCoveredLoss1716000000314()[direction](runner);
    } finally {
      await runner.release();
    }
  };
  const covered = async () =>
    Object.fromEntries(
      (
        await db.query(
          `SELECT id, covered_loss_home h, covered_loss_center c
             FROM identity_schema.admins WHERE role = 'market' ORDER BY id`,
        )
      ).map((r: { id: string; h: number; c: number }) => [r.id, [r.h, r.c]]),
    ) as Record<string, number[]>;

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: uri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(uri as string);
    url.pathname = `/${DB_NAME}`;
    db = new DataSource({ type: 'postgres', url: url.toString() });
    await db.initialize();
    limits = new TariffLimitsService({
      query: (sql: string) => db.query(sql),
    } as never);
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    await db.query('DROP SCHEMA IF EXISTS identity_schema CASCADE');
    await db.query(`
      CREATE SCHEMA identity_schema;
      CREATE TABLE identity_schema.admins (
        id bigint PRIMARY KEY, name varchar, role varchar NOT NULL,
        status varchar NOT NULL DEFAULT 'active',
        is_deleted boolean NOT NULL DEFAULT false,
        is_super_courier boolean NOT NULL DEFAULT false,
        compensation_mode varchar NOT NULL DEFAULT 'per_order',
        tariff_home int, tariff_center int,
        "createdAt" timestamptz NOT NULL DEFAULT now() - interval '1 year');
      CREATE TABLE identity_schema.user_activity (
        user_id bigint PRIMARY KEY, last_login_at timestamptz, last_seen_at timestamptz);
      CREATE TABLE identity_schema.courier_regions (
        courier_id bigint, region_id bigint, tariff_home int, tariff_center int);
      INSERT INTO identity_schema.admins (id, name, role, tariff_home, tariff_center) VALUES
        (1, 'Menejer A', 'manager', 60000, 40000),
        (2, 'Menejer B', 'manager', 45000, 30000),
        (3, 'Uxlab yotgan', 'manager', 90000, 90000),
        (10, 'Market A', 'market', 55000, 35000),
        (11, 'Oddiy', 'market', 60000, 40000),
        (12, 'Tarifsiz', 'market', NULL, 0);
      INSERT INTO identity_schema.admins (id, name, role, tariff_home, tariff_center, compensation_mode)
        VALUES (4, 'Oylikdagi', 'courier', 99000, 99000, 'salary_only');
      INSERT INTO identity_schema.user_activity VALUES
        (1, now(), now()), (2, now(), now()), (4, now(), now()),
        (3, now() - interval '35 days', now() - interval '35 days');
    `);
  });

  it('⭐ migratsiya: faqat past tarifli mavjud market aniq farqqa qoplanadi', async () => {
    await migrate('up');
    expect(await covered()).toEqual({
      10: [5000, 5000],
      11: [0, 0],
      12: [0, 0],
    });
  });

  it('migratsiya qayta yurgizilsa bekor qilingan qoplash qaytmaydi; down toza', async () => {
    await migrate('up');
    await db.query(
      'UPDATE identity_schema.admins SET covered_loss_home = 0, covered_loss_center = 0',
    );
    await migrate('up');
    expect((await covered())[10]).toEqual([0, 0]);
    await migrate('down');
    await migrate('up');
    expect((await covered())[10]).toEqual([5000, 5000]);
  });

  it('⭐ yangi market: past tarif 400, teng tarif o`tadi, berilmagani — eng kam narx', async () => {
    await migrate('up');
    const error = await messageOf(
      limits.resolveNewMarketTariffs({ home: 60000, center: 35000 }, true),
    );
    expect(error.statusCode).toBe(400);
    expect(error.data.reason).toBe('tariff_below_share');
    expect(Object.keys(error.data.details)).toEqual(['tariff_center']);
    expect(error.message).toContain('40 000');
    expect(error.message).toContain('Menejer A');
    expect(
      (await messageOf(limits.resolveNewMarketTariffs({ center: 1 }, false)))
        .message,
    ).not.toContain('Menejer A');
    expect(
      await limits.resolveNewMarketTariffs(
        { home: 60000, center: 40000 },
        true,
      ),
    ).toEqual({ home: 60000, center: 40000 });
    expect(await limits.resolveNewMarketTariffs({}, true)).toEqual({
      home: 60000,
      center: 40000,
    });
  });

  it('mavjud market: o`zgarmagan past tarif to`silmaydi, o`zgargani tekshiriladi', async () => {
    await migrate('up');
    const now = { home: 55000, center: 35000 };
    expect(await limits.assertMarketChange(now, now, true)).toEqual([]);
    expect(
      await limits.assertMarketChange({ center: 40000 }, now, true),
    ).toEqual(['center']);
    await messageOf(limits.assertMarketChange({ center: 37000 }, now, true));
    await messageOf(limits.assertMarketChange({ center: null }, now, true));
  });

  it('⭐ sotuvchi: qoplash ichida oshirish mumkin, undan yuqorisi 400', async () => {
    await migrate('up');
    const now = { home: 45000, center: 30000 };
    await limits.assertSellerRaise({ center: 40000 }, now, true);
    const error = await messageOf(
      limits.assertSellerRaise({ center: 40001 }, now, true),
    );
    expect(error.data.reason).toBe('tariff_above_market');
    const hidden = await messageOf(
      limits.assertSellerRaise({ center: 45000 }, now, false),
    );
    expect(hidden.message).not.toMatch(/Market A|Oddiy|40 000/);
    // Kamaytirish hech qachon to'silmaydi.
    await limits.assertSellerRaise(
      { center: 50000 },
      { home: 0, center: 90000 },
      true,
    );
  });

  it('super-kuryerning viloyat tarifi ham chegaraga kiradi', async () => {
    await migrate('up');
    await db.query(`
      INSERT INTO identity_schema.admins (id, name, role, tariff_home, tariff_center, is_super_courier, "createdAt")
        VALUES (5, 'Super', 'courier', 10, 10, true, now());
      INSERT INTO identity_schema.courier_regions VALUES (5, 9, 10, 42000)`);
    expect((await limits.marketMin()).center).toEqual({
      amount: 42000,
      name: 'Super',
    });
  });
});
