import { uzPhoneDigitsLikeSql } from '@app/common';
import {
  PHONE_SEARCH_TRGM_INDEXES,
  PhoneSearchTrigramIndexes1716000000296,
} from '../../../../migrations/1716000000296-PhoneSearchTrigramIndexes';

/**
 * Migratsiya 296 — buyurtma / mijoz qidiruvi trigram indekslari (ega
 * 2026-12-19). SQL matni tekshiriladi; indeks haqiqatan ishlatilishini
 * `order-service.list-search.pg.spec.ts` (EXPLAIN) tekshiradi.
 */
describe('PhoneSearchTrigramIndexes1716000000296', () => {
  const run = async (
    direction: 'up' | 'down',
    opts: { trgm?: string | null; schemas?: [string, string] } = {},
  ) => {
    const trgm = opts.trgm === undefined ? 'public' : opts.trgm;
    const queryRunner = {
      query: jest.fn((sql: string) =>
        Promise.resolve(
          sql.includes('current_setting')
            ? [{ previous: '0' }]
            : sql.includes('pg_extension')
              ? trgm
                ? [{ schema: trgm }]
                : []
              : undefined,
        ),
      ),
    };
    const migration = opts.schemas
      ? new PhoneSearchTrigramIndexes1716000000296(...opts.schemas)
      : new PhoneSearchTrigramIndexes1716000000296();
    await migration[direction](queryRunner as never);
    return (queryRunner.query.mock.calls as Array<[string, unknown?]>).map(
      ([sql, params]) => ({ sql, params }),
    );
  };

  it('⭐ up(): admins — ism, telefon, telefon raqamlari, qo`shimcha raqam raqamlari; orders — qo`shimcha raqam', async () => {
    const sql = (await run('up')).map((c) => c.sql).join('\n');
    const ops = '"public".gin_trgm_ops';
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "IDX_ADMINS_NAME_TRGM" ON "identity_schema"."admins" USING gin ("name" ${ops})`,
    );
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "IDX_ADMINS_PHONE_TRGM" ON "identity_schema"."admins" USING gin ("phone_number" ${ops})`,
    );
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "IDX_ADMINS_PHONE_DIGITS_TRGM" ON "identity_schema"."admins" USING gin ((regexp_replace("phone_number", '[^0-9]', '', 'g')) ${ops})`,
    );
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "IDX_ADMINS_EXTRA_NUMBER_DIGITS_TRGM" ON "identity_schema"."admins" USING gin ((regexp_replace("extra_number", '[^0-9]', '', 'g')) ${ops}) WHERE "extra_number" IS NOT NULL`,
    );
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "IDX_ORDERS_EXTRA_NUMBER_DIGITS_TRGM" ON "order_schema"."orders" USING gin ((regexp_replace("extra_number", '[^0-9]', '', 'g')) ${ops}) WHERE "extra_number" IS NOT NULL`,
    );
    expect(sql).not.toMatch(
      /CONCURRENTLY|UPDATE|ALTER TABLE|CREATE EXTENSION/i,
    );
  });

  it('indeks ifodasi so`rovdagi `uzPhoneDigitsLikeSql` bilan bir xil (aks holda indeks ishlatilmaydi)', () => {
    expect(uzPhoneDigitsLikeSql('x')).toBe(
      "regexp_replace(x, '[^0-9]', '', 'g') LIKE :phoneDigits",
    );
  });

  it('lock_timeout 5 s va oxirida tiklanadi', async () => {
    const calls = await run('up');
    expect(
      calls.some((c) =>
        c.sql.includes("set_config('lock_timeout', '5s', true)"),
      ),
    ).toBe(true);
    expect(calls[calls.length - 1]).toMatchObject({ params: ['0'] });
  });

  it('pg_trgm yo`q bo`lsa — aniq xato, hech narsa yaratilmaydi', async () => {
    await expect(run('up', { trgm: null })).rejects.toThrow(/pg_trgm/);
  });

  it('down(): beshala indeks olib tashlanadi (IF EXISTS), pg_trgm ga tegilmaydi', async () => {
    const sql = (await run('down')).map((c) => c.sql).join('\n');
    for (const name of Object.values(PHONE_SEARCH_TRGM_INDEXES)) {
      expect(sql).toMatch(
        new RegExp(`DROP INDEX IF EXISTS "\\w+"\\."${name}"`),
      );
    }
    expect(sql).toContain(
      '"order_schema"."IDX_ORDERS_EXTRA_NUMBER_DIGITS_TRGM"',
    );
    expect(sql).not.toMatch(/EXTENSION/i);
  });

  it('sxema nomlari tekshiriladi (pg spec alohida sxemada)', async () => {
    const sql = (await run('up', { schemas: ['t_id', 't_ord'] }))
      .map((c) => c.sql)
      .join('\n');
    expect(sql).toContain('"t_id"."admins"');
    expect(sql).toContain('"t_ord"."orders"');
    expect(
      () => new PhoneSearchTrigramIndexes1716000000296('x"; DROP TABLE y; --'),
    ).toThrow();
  });
});
