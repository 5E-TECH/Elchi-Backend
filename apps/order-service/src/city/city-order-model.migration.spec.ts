import type { QueryRunner } from 'typeorm';
import { getMetadataArgsStorage } from 'typeorm';
import {
  CITY_ACTOR_ROLES,
  CITY_CALL_SOURCES,
  CITY_CHANGE_KINDS,
  CITY_CHANGE_STATUSES,
  CITY_CULPRITS,
  CITY_DELIVERED_VIA,
  CITY_FAIL_REASONS,
  CITY_FAIL_SUB_REASONS,
  CITY_FEE_PAYERS,
  CITY_GEO_SOURCES,
  CITY_ON_FAIL_POLICIES,
  CITY_PAYMENT_METHODS,
  CITY_PHOTO_KINDS,
  CITY_PICKUP_KINDS,
  CITY_PRICE_SOURCES,
  CITY_RECEIVED_BY,
  CITY_RECIPIENT_LANGS,
  CITY_REQUEST_CHANNELS,
  CITY_REQUEST_KINDS,
  CITY_SERVICE_LEVELS,
  CITY_SIZE_CLASSES,
  CITY_STATUSES,
  CITY_TARIFF_STATUSES,
  CITY_TERMINAL_STATUSES,
  CITY_TRANSITION_IDS,
  ORDER_DELIVERY_MODES,
} from '@app/common';
import {
  CITY_ACTOR_ROLES_306,
  CITY_LOGISTICS_TABLES_306,
  CITY_ORDER_ENUMS_306,
  CITY_ORDER_TABLES_306,
  CITY_STATUSES_306,
  CITY_TERMINAL_STATUSES_306,
  CITY_TRANSITION_IDS_306,
  TezkorCityOrderModel1716000000306,
} from '../../../../migrations/1716000000306-TezkorCityOrderModel';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { Product } from '../../../catalog-service/src/entities/product.entity';
import { District } from '../../../logistics-service/src/entities/district.entity';

/**
 * Migratsiya 1716000000306 — DB'siz tekshiruv (har CI'da): CHECK ro'yxatlari
 * kontrakt bilan bir xil; mavjud katta jadvallarga faqat arzon DDL
 * (`lock_timeout` ostida, `NOT VALID`, `CONCURRENTLY` yo'q, qator qayta
 * yozilmaydi); down() yaratilgan hamma narsani olib tashlaydi. Haqiqiy
 * Postgres — `city-order-model.migration.pg.spec.ts`.
 */

/** up()/down() SQL'ini yozib oladigan soxta QueryRunner. */
function recorder(options: { cityRows?: number } = {}) {
  const sql: string[] = [];
  const answer = (text: string): unknown[] => {
    const statement = text.replace(/\s+/g, ' ').trim();
    sql.push(statement);
    if (statement.includes("current_setting('lock_timeout')")) {
      return [{ previous: '0' }];
    }
    if (statement.startsWith('SELECT to_regclass')) return [{ reg: 'x' }];
    if (statement.includes('FROM pg_constraint')) return [{ present: false }];
    if (statement.includes('information_schema.columns')) {
      return [{ city: true }];
    }
    if (statement.includes('count(*)::int AS n')) {
      return [{ n: options.cityRows ?? 0 }];
    }
    return [];
  };
  const runner = {
    query: jest.fn((text: string) => Promise.resolve(answer(text))),
  } as unknown as QueryRunner;
  return { sql, runner };
}

const BIG_TABLES = [
  '"order_schema"."orders"',
  '"order_schema"."order_items"',
  '"catalog_schema"."products"',
  '"logistics_schema"."districts"',
];

describe('migratsiya 306 — kontrakt bilan tenglik', () => {
  it('statuslar, terminal, o‘tish id lari, aktorlar', () => {
    expect([...CITY_STATUSES_306]).toEqual([...CITY_STATUSES]);
    expect([...CITY_TERMINAL_STATUSES_306].sort()).toEqual(
      [...CITY_TERMINAL_STATUSES].sort(),
    );
    expect(CITY_TRANSITION_IDS_306).toEqual([...CITY_TRANSITION_IDS]);
    expect([...CITY_ACTOR_ROLES_306]).toEqual([...CITY_ACTOR_ROLES]);
  });

  it.each([
    ['delivery_mode', ORDER_DELIVERY_MODES],
    ['service_level', CITY_SERVICE_LEVELS],
    ['size_class', CITY_SIZE_CLASSES],
    ['pickup_kind', CITY_PICKUP_KINDS],
    ['recipient_lang', CITY_RECIPIENT_LANGS],
    ['geo_source', CITY_GEO_SOURCES],
    ['payment_method', CITY_PAYMENT_METHODS],
    ['fee_payer', CITY_FEE_PAYERS],
    ['price_source', CITY_PRICE_SOURCES],
    ['on_fail', CITY_ON_FAIL_POLICIES],
    ['received_by', CITY_RECEIVED_BY],
    ['delivered_via', CITY_DELIVERED_VIA],
    ['fail_reason', CITY_FAIL_REASONS],
    ['fail_sub_reason', CITY_FAIL_SUB_REASONS],
    ['culprit', CITY_CULPRITS],
    ['photo_kind', CITY_PHOTO_KINDS],
    ['call_source', CITY_CALL_SOURCES],
    ['change_kind', CITY_CHANGE_KINDS],
    ['change_status', CITY_CHANGE_STATUSES],
    ['request_kind', CITY_REQUEST_KINDS],
    ['request_channel', CITY_REQUEST_CHANNELS],
    ['tariff_status', CITY_TARIFF_STATUSES],
  ] as const)('%s', (key, contract) => {
    expect([...CITY_ORDER_ENUMS_306[key]]).toEqual([...contract]);
  });

  it('varchar uzunliklari eng uzun qiymatga sig‘adi', () => {
    // city_order: status 16, kind/source 16-32; log transition_id 8.
    expect(Math.max(...CITY_STATUSES.map((s) => s.length))).toBeLessThanOrEqual(
      16,
    );
    expect(
      Math.max(...CITY_FAIL_REASONS.map((s) => s.length)),
    ).toBeLessThanOrEqual(32);
    expect(
      Math.max(...CITY_FAIL_SUB_REASONS.map((s) => s.length)),
    ).toBeLessThanOrEqual(32);
    expect(
      Math.max(...CITY_PHOTO_KINDS.map((s) => s.length)),
    ).toBeLessThanOrEqual(32);
    expect(
      Math.max(...CITY_REQUEST_KINDS.map((s) => s.length)),
    ).toBeLessThanOrEqual(32);
    expect(
      Math.max(...CITY_CHANGE_KINDS.map((s) => s.length)),
    ).toBeLessThanOrEqual(16);
    expect(
      Math.max(...CITY_DELIVERED_VIA.map((s) => s.length)),
    ).toBeLessThanOrEqual(32);
    const short: ReadonlyArray<readonly string[]> = [
      CITY_SERVICE_LEVELS,
      CITY_PICKUP_KINDS,
      CITY_GEO_SOURCES,
      CITY_PAYMENT_METHODS,
      CITY_FEE_PAYERS,
      CITY_PRICE_SOURCES,
      CITY_ON_FAIL_POLICIES,
      CITY_RECEIVED_BY,
      CITY_CULPRITS,
      CITY_CALL_SOURCES,
      CITY_CHANGE_STATUSES,
      CITY_REQUEST_CHANNELS,
      CITY_TARIFF_STATUSES,
    ];
    for (const list of short) {
      expect(Math.max(...list.map((s) => s.length))).toBeLessThanOrEqual(16);
    }
    expect(
      Math.max(...ORDER_DELIVERY_MODES.map((s) => s.length)),
    ).toBeLessThanOrEqual(8);
    expect(
      Math.max(...CITY_TRANSITION_IDS.map((s) => s.length)),
    ).toBeLessThanOrEqual(8);
    expect(
      Math.max(...CITY_ACTOR_ROLES.map((s) => s.length)),
    ).toBeLessThanOrEqual(32);
  });
});

describe('migratsiya 306 — up() xavfsizligi', () => {
  it('nomi fayl vaqt belgisiga mos; noto‘g‘ri sxema nomi rad etiladi', () => {
    expect(new TezkorCityOrderModel1716000000306().name).toBe(
      'TezkorCityOrderModel1716000000306',
    );
    expect(() => new TezkorCityOrderModel1716000000306('bad"schema')).toThrow(
      /sxema/,
    );
  });

  it('lock_timeout 5s eng avval; oxirida tiklanadi', async () => {
    const { sql, runner } = recorder();
    await new TezkorCityOrderModel1716000000306().up(runner);
    const set = sql.findIndex((s) =>
      s.includes("set_config('lock_timeout', '5s', true)"),
    );
    const firstDdl = sql.findIndex((s) => /^(ALTER|CREATE)/.test(s));
    expect(set).toBeGreaterThanOrEqual(0);
    expect(set).toBeLessThan(firstDdl);
    expect(sql[sql.length - 1]).toContain(
      "set_config('lock_timeout', $1, true)",
    );
  });

  it('CONCURRENTLY yo‘q, qatorlar qayta yozilmaydi (UPDATE/DELETE yo‘q)', async () => {
    const { sql, runner } = recorder();
    await new TezkorCityOrderModel1716000000306().up(runner);
    for (const statement of sql) {
      expect(statement).not.toMatch(/CONCURRENTLY/i);
      expect(statement).not.toMatch(/^(UPDATE|DELETE|INSERT)\b/i);
    }
  });

  it('katta jadvallar: faqat ADD COLUMN (sukut doimiy) va CHECK … NOT VALID', async () => {
    const { sql, runner } = recorder();
    await new TezkorCityOrderModel1716000000306().up(runner);
    const alters = sql.filter((s) => s.startsWith('ALTER TABLE'));
    expect(alters.length).toBeGreaterThanOrEqual(8);
    for (const statement of alters) {
      expect(BIG_TABLES.some((table) => statement.includes(table))).toBe(true);
      if (statement.includes('ADD CONSTRAINT')) {
        expect(statement).toMatch(/CHECK \(.+\) NOT VALID$/);
        continue;
      }
      const clauses = statement.split(/,\s*ADD COLUMN/);
      for (const clause of clauses) {
        expect(clause).toMatch(/ADD COLUMN IF NOT EXISTS|^\s*IF NOT EXISTS/);
        // NOT NULL faqat doimiy sukut bilan (katalog yozuvi, skan yo'q).
        if (/NOT NULL/.test(clause)) {
          expect(clause).toMatch(/NOT NULL DEFAULT ('hub'|false)\s*$/);
        }
        expect(clause).not.toMatch(/now\(\)|random\(\)|nextval/);
      }
    }
    // Katta jadvalda yagona indeks — qisman (Tezkor qatorlari).
    const bigIndexes = sql.filter(
      (s) =>
        s.startsWith('CREATE') &&
        s.includes('INDEX') &&
        BIG_TABLES.some((table) => s.includes(` ON ${table}`)),
    );
    expect(bigIndexes).toEqual([
      expect.stringMatching(
        /IDX_orders_delivery_mode_city" ON "order_schema"\."orders" \("market_id", "createdAt"\) WHERE "delivery_mode" = 'city'$/,
      ),
    ]);
  });

  it('yangi jadvallar: hamma yaratiladi, pul numeric(20,2), vaqt timestamptz', async () => {
    const { sql, runner } = recorder();
    await new TezkorCityOrderModel1716000000306().up(runner);
    const creates = sql.filter((s) =>
      s.startsWith('CREATE TABLE IF NOT EXISTS'),
    );
    const names = creates.map((s) => /"([a-z_]+)" \(/.exec(s)?.[1]);
    expect(names.sort()).toEqual(
      [...CITY_ORDER_TABLES_306, ...CITY_LOGISTICS_TABLES_306].sort(),
    );
    for (const statement of creates) {
      expect(statement).not.toMatch(/timestamp without|\stimestamp\s/);
      expect(statement).not.toMatch(/numeric\(1[0-9],|decimal/i);
    }
    // Finance/dispatch/identity Tezkor jadvallari — bu PR da emas.
    for (const statement of sql) {
      expect(statement).not.toMatch(
        /finance_schema|identity_schema|branch_schema/,
      );
    }
  });

  it('down(): yaratilgan jadvallar, funksiya, indeks, ustunlar olib tashlanadi', async () => {
    const { sql, runner } = recorder();
    await new TezkorCityOrderModel1716000000306().down(runner);
    const text = sql.join('\n');
    for (const table of CITY_ORDER_TABLES_306) {
      expect(text).toContain(`DROP TABLE IF EXISTS "order_schema"."${table}"`);
    }
    for (const table of CITY_LOGISTICS_TABLES_306) {
      expect(text).toContain(
        `DROP TABLE IF EXISTS "logistics_schema"."${table}"`,
      );
    }
    expect(text).toContain(
      'DROP FUNCTION IF EXISTS "order_schema"."city_order_status_log_append_only"()',
    );
    expect(text).toContain(
      'DROP INDEX IF EXISTS "order_schema"."IDX_orders_delivery_mode_city"',
    );
    for (const column of [
      'delivery_mode',
      'unit_price',
      'line_total',
      'mxik_code',
      'unit_code',
      'vat_rate',
      'marking_code',
      'is_discount_line',
      'has_marking',
      'polygon',
    ]) {
      expect(text).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
    // city_order_draft → city_order → pickup_point (FK tartibi).
    const at = (table: string) => text.indexOf(`"order_schema"."${table}"`);
    expect(at('city_order_draft')).toBeLessThan(at('city_order'));
    expect(at('city_order_status_log')).toBeLessThan(at('city_order'));
    expect(at('city_order')).toBeLessThan(at('pickup_point'));
  });

  it('down(): Tezkor buyurtmasi bo‘lsa — to‘xtaydi, hech narsa o‘chirilmaydi', async () => {
    const { sql, runner } = recorder({ cityRows: 3 });
    await expect(
      new TezkorCityOrderModel1716000000306().down(runner),
    ).rejects.toThrow(/3 ta Tezkor/);
    expect(sql.some((s) => s.startsWith('DROP'))).toBe(false);
  });
});

describe('migratsiya 306 — mavjud entity ustunlari', () => {
  const columns = (target: unknown) =>
    new Map(
      getMetadataArgsStorage()
        .columns.filter((column) => column.target === target)
        .map((column) => [column.propertyName, column.options]),
    );

  it('orders.delivery_mode — varchar(8), sukut hub', () => {
    expect(columns(Order).get('delivery_mode')).toEqual(
      expect.objectContaining({ type: 'varchar', length: 8, default: 'hub' }),
    );
  });

  it('order_items — yangi ustunlar NULL', () => {
    const map = columns(OrderItem);
    for (const name of [
      'unit_price',
      'line_total',
      'mxik_code',
      'unit_code',
      'vat_rate',
      'marking_code',
      'is_discount_line',
    ]) {
      expect(map.get(name)).toEqual(
        expect.objectContaining({ nullable: true }),
      );
    }
    expect(map.get('unit_price')).toEqual(
      expect.objectContaining({ precision: 20, scale: 2 }),
    );
  });

  it('products — mxik/unit/vat NULL, has_marking sukut false', () => {
    const map = columns(Product);
    expect(map.get('mxik_code')).toEqual(
      expect.objectContaining({ length: 17, nullable: true }),
    );
    expect(map.get('vat_rate')).toEqual(
      expect.objectContaining({ precision: 5, scale: 2, nullable: true }),
    );
    expect(map.get('has_marking')).toEqual(
      expect.objectContaining({ type: 'boolean', default: false }),
    );
  });

  it('districts.polygon — jsonb NULL', () => {
    expect(columns(District).get('polygon')).toEqual(
      expect.objectContaining({ type: 'jsonb', nullable: true, select: false }),
    );
  });
});
