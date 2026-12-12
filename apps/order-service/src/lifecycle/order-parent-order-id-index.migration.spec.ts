import { getMetadataArgsStorage } from 'typeorm';
import { OrderParentOrderIdIndex1716000000293 } from '../../../../migrations/1716000000293-OrderParentOrderIdIndex';
import { Order } from '../entities/order.entity';

/**
 * Migratsiya 293 — `orders ("parent_order_id")` qism indeksi (E6: hamkor
 * `GET /partner/shipments/:id` har posilka uchun qolgan qismlarni o'qiydi).
 * SQL matni tekshiriladi.
 */
describe('OrderParentOrderIdIndex1716000000293', () => {
  const run = async (direction: 'up' | 'down', schema?: string) => {
    const queryRunner = {
      query: jest.fn((sql: string) =>
        Promise.resolve(
          sql.includes('current_setting') ? [{ previous: '0' }] : undefined,
        ),
      ),
    };
    await new OrderParentOrderIdIndex1716000000293(schema)[direction](
      queryRunner as never,
    );
    return (queryRunner.query.mock.calls as Array<[string, unknown?]>).map(
      ([sql, params]) => ({ sql, params }),
    );
  };

  it('up(): faqat bolalar (parent_order_id IS NOT NULL), qayta yurgizish xatosiz, lock_timeout 5 s va tiklanadi', async () => {
    const calls = await run('up');
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS "IDX_ORDERS_PARENT_ORDER_ID"\s+ON "order_schema"\."orders" \("parent_order_id"\)\s+WHERE "parent_order_id" IS NOT NULL/,
    );
    expect(sql).not.toMatch(/CONCURRENTLY|UPDATE|ALTER TABLE/i);
    expect(calls[1].sql).toContain("set_config('lock_timeout', '5s', true)");
    expect(calls[calls.length - 1]).toMatchObject({ params: ['0'] });
  });

  it('down(): indeks olib tashlanadi (IF EXISTS)', async () => {
    const sql = (await run('down')).map((c) => c.sql).join('\n');
    expect(sql).toMatch(
      /DROP INDEX IF EXISTS "order_schema"\."IDX_ORDERS_PARENT_ORDER_ID"/,
    );
  });

  it('sxema nomi tekshiriladi (pg spec alohida sxemada)', async () => {
    expect((await run('up', 'test_e6')).map((c) => c.sql).join('\n')).toContain(
      '"test_e6"."orders"',
    );
    expect(
      () => new OrderParentOrderIdIndex1716000000293('x"; DROP TABLE y; --'),
    ).toThrow();
  });

  it('entity: ayni nomli qism indeks', () => {
    const index = getMetadataArgsStorage().indices.find(
      (i) => i.target === Order && i.name === 'IDX_ORDERS_PARENT_ORDER_ID',
    );
    expect(index?.where).toBe('"parent_order_id" IS NOT NULL');
  });
});
