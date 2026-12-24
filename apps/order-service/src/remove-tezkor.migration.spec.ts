import type { QueryRunner } from 'typeorm';
import { RemoveTezkor1716000000313 } from '../../../migrations/1716000000313-RemoveTezkor';

/**
 * 1716000000313 — Elchi Tezkor Elchi'dan olib tashlangach staging'da qolgan
 * obyektlarni tozalash. Soxta QueryRunner: barcha SQL yoziladi, mavjudlik
 * so'rovlari `present` to'plami bo'yicha javob beradi.
 */
const ORDER_ITEMS_RECEIPT_COLUMNS = [
  'unit_price',
  'line_total',
  'mxik_code',
  'unit_code',
  'vat_rate',
  'marking_code',
  'is_discount_line',
];

const fakeRunner = (opts: { tables?: string[]; deliveryMode?: boolean }) => {
  const tables = new Set(opts.tables ?? []);
  const sql: string[] = [];
  const query = jest.fn((text: string, params?: unknown[]) => {
    const flat = text.replace(/\s+/g, ' ').trim();
    sql.push(flat);
    if (flat.startsWith(`SELECT current_setting('lock_timeout')`)) {
      return Promise.resolve([{ previous: '0' }]);
    }
    if (flat.startsWith('SELECT to_regclass($1) AS t')) {
      const name = String(params?.[0]);
      return Promise.resolve([{ t: tables.has(name) ? name : null }]);
    }
    if (flat.includes('FROM information_schema.columns')) {
      return Promise.resolve([{ present: Boolean(opts.deliveryMode) }]);
    }
    if (flat.includes('FROM pg_constraint')) {
      return Promise.resolve([{ present: false }]);
    }
    return Promise.resolve([]);
  });
  return { runner: { query } as unknown as QueryRunner, sql, query };
};

const STAGING_TABLES = [
  '"order_schema"."orders"',
  '"order_schema"."order_items"',
  '"logistics_schema"."districts"',
  '"catalog_schema"."products"',
  '"identity_schema"."admins"',
];

describe('RemoveTezkor1716000000313', () => {
  it('staging: Tezkor obyektlari o`chadi, BE-135 chek ustunlari qoladi', async () => {
    const { runner, sql } = fakeRunner({
      tables: STAGING_TABLES,
      deliveryMode: true,
    });
    await new RemoveTezkor1716000000313().up(runner);
    const all = sql.join('\n');

    // order_items chek ustunlari hech qachon DROP qilinmaydi.
    for (const column of ORDER_ITEMS_RECEIPT_COLUMNS) {
      expect(all).toContain(`ADD COLUMN IF NOT EXISTS "${column}"`);
    }
    const itemsDrops = sql.filter(
      (s) => s.includes('"order_items"') && /DROP/.test(s),
    );
    expect(itemsDrops).toEqual([]);
    expect(all).toContain('ADD CONSTRAINT "CHK_order_items_vat_rate"');
    expect(all).toContain('ADD CONSTRAINT "CHK_order_items_mxik_code"');

    // Tezkor jadvallari, sxema va ustunlari.
    for (const table of [
      '"order_schema"."city_order"',
      '"order_schema"."tezkor_settings"',
      '"logistics_schema"."service_area"',
      '"identity_schema"."courier_profile"',
      '"finance_schema"."approval_request"',
    ]) {
      expect(all).toContain(`DROP TABLE IF EXISTS ${table}`);
    }
    expect(all).toContain('DROP SCHEMA IF EXISTS "dispatch_schema" CASCADE');
    expect(all).toContain('DROP COLUMN IF EXISTS "delivery_mode"');
    expect(all).toContain('DROP COLUMN IF EXISTS "polygon"');
    expect(all).toContain('DROP COLUMN IF EXISTS "has_marking"');
    expect(all).toContain('DROP COLUMN IF EXISTS "legal_form"');

    // city_order (FK → orders) ustun o'chishidan oldin; sinov buyurtmalari
    // hub ro'yxatlariga tushmasin — avval yashiriladi.
    const at = (needle: string) => sql.findIndex((s) => s.includes(needle));
    const hide = at(`SET "is_deleted" = true WHERE "delivery_mode" = 'city'`);
    expect(hide).toBeGreaterThan(-1);
    expect(at('DROP TABLE IF EXISTS "order_schema"."city_order"')).toBeLessThan(
      at('DROP COLUMN IF EXISTS "delivery_mode"'),
    );
    expect(hide).toBeLessThan(at('DROP COLUMN IF EXISTS "delivery_mode"'));
    // Chek ustunlari birinchi navbatda ta'minlanadi.
    expect(at('ADD COLUMN IF NOT EXISTS "unit_price"')).toBeLessThan(
      at('DROP TABLE IF EXISTS'),
    );
  });

  it('prod / toza baza: delivery_mode yo`q — UPDATE yo`q, xato yo`q', async () => {
    const { runner, sql } = fakeRunner({
      tables: STAGING_TABLES,
      deliveryMode: false,
    });
    await new RemoveTezkor1716000000313().up(runner);
    expect(sql.some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(
      sql.every(
        (s) => !/DROP (TABLE|SCHEMA|INDEX|FUNCTION) (?!IF EXISTS)/.test(s),
      ),
    ).toBe(true);
  });

  it('jadval yo`q bo`lsa ALTER yuborilmaydi', async () => {
    const { runner, sql } = fakeRunner({ tables: [] });
    await new RemoveTezkor1716000000313().up(runner);
    expect(sql.some((s) => s.startsWith('ALTER TABLE'))).toBe(false);
  });

  it('lock_timeout tiklanadi', async () => {
    const { runner, sql } = fakeRunner({ tables: STAGING_TABLES });
    await new RemoveTezkor1716000000313().up(runner);
    expect(sql[0]).toContain(`current_setting('lock_timeout')`);
    expect(sql[sql.length - 1]).toContain(
      `set_config('lock_timeout', $1, true)`,
    );
  });

  it('down() hech narsa qilmaydi', async () => {
    const { sql, query } = fakeRunner({ tables: STAGING_TABLES });
    await new RemoveTezkor1716000000313().down();
    expect(sql).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('noto`g`ri sxema nomi rad etiladi', () => {
    expect(
      () => new RemoveTezkor1716000000313({ dispatch: 'x"; DROP' }),
    ).toThrow(/noto'g'ri sxema/);
  });
});
