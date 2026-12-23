import { ORDER_OVERDUE_HOLDERS, ORDER_OVERDUE_STATUSES } from '@app/common';
import type { SelectQueryBuilder } from 'typeorm';
import { OrderOverdueIndex1716000000307 } from '../../../../migrations/1716000000307-OrderOverdueIndex';
import {
  applyOrderOverdueFilter,
  orderOverdueBefore,
  orderOverdueHoursOf,
  orderOverdueOpenSql,
  orderOverdueSinceSql,
} from './order-overdue';

/**
 * «Limitdan oshganlar» — SQL sharti (ro'yxat / eksport / sonlar bitta joydan)
 * va migratsiya 307 indeksi bilan mosligi (planner indeksni olishi uchun
 * holatlar, joylar va vaqt ifodasi AYNAN bir xil bo'lishi shart).
 */
const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-23T07:00:00Z');

const fakeQb = () => {
  const calls: Array<{ sql: string; params?: Record<string, unknown> }> = [];
  const qb: { andWhere: jest.Mock } = {
    andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
      calls.push({ sql, params });
      return qb;
    }),
  };
  return { qb: qb as unknown as SelectQueryBuilder<object>, calls };
};

const migrationSql = async () => {
  const queries: string[] = [];
  await new OrderOverdueIndex1716000000307('order_schema').up({
    query: (sql: string) => {
      queries.push(sql);
      return Promise.resolve();
    },
  } as never);
  return queries.join('\n');
};

describe('«Limitdan oshganlar» — SQL', () => {
  it('⭐ ochiq: joy HQ/BRANCH/COURIER, holat — qabul…bekor (jo`natilgan), o`chirilmagan', () => {
    const sql = orderOverdueOpenSql('o');
    expect(sql).toContain("o.holder_type IN ('COURIER', 'BRANCH', 'HQ')");
    expect(sql).toContain(
      "o.status IN ('received', 'on the road', 'waiting', 'waiting_customer', 'cancelled', 'cancelled (sent)')",
    );
    expect(sql).toContain('o.is_deleted = false');
    // Yangi / yaratilgan (market qo'lida), sotilgan, to'langan, yopilgan, marketga topshirilgan — yo'q.
    for (const status of [
      'new',
      'created',
      'sold',
      'paid',
      'partly_paid',
      'closed',
      'returned_to_market',
    ]) {
      expect(sql).not.toContain(`'${status}'`);
    }
    expect(sql).not.toContain("'MARKET'");
  });

  it('⭐ soat: hozirgi joyiga o`tgan payt (bo`sh — yaratilgan payt), N soatdan oldin', () => {
    const { qb, calls } = fakeQb();
    applyOrderOverdueFilter(qb, 48, undefined, NOW, 'order');
    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toBe(orderOverdueOpenSql('order'));
    expect(calls[1].sql).toBe(
      'COALESCE(order.last_handover_at, order.createdAt) <= :order_overdue_before',
    );
    expect(calls[1].params).toEqual({
      order_overdue_before: new Date(NOW.getTime() - 48 * HOUR),
    });
    expect(orderOverdueBefore(72, NOW)).toEqual(
      new Date(NOW.getTime() - 72 * HOUR),
    );
  });

  it('⭐ joy filtri: tanlanganlar IN; hammasi yoki bo`sh — qo`shimcha shart yo`q', () => {
    const one = fakeQb();
    applyOrderOverdueFilter(one.qb, 24, ['COURIER'], NOW);
    expect(one.calls[2]).toEqual({
      sql: 'order.holder_type IN (:...order_overdue_holders)',
      params: { order_overdue_holders: ['COURIER'] },
    });
    const all = fakeQb();
    applyOrderOverdueFilter(all.qb, 24, ['COURIER', 'BRANCH', 'HQ'], NOW);
    expect(all.calls).toHaveLength(2);
    const empty = fakeQb();
    applyOrderOverdueFilter(empty.qb, 24, [], NOW);
    expect(empty.calls).toHaveLength(2);
  });

  it('to`liq soat, kamida 0', () => {
    expect(
      orderOverdueHoursOf(new Date(NOW.getTime() - 49.9 * HOUR), NOW),
    ).toBe(49);
    expect(orderOverdueHoursOf(new Date(NOW.getTime() + HOUR), NOW)).toBe(0);
  });

  it('⭐ migratsiya 307 indeksi filtr bilan AYNAN bir xil (ifoda, joylar, holatlar)', async () => {
    const sql = await migrationSql();
    expect(sql).toContain('"IDX_orders_overdue"');
    expect(sql).toContain('((COALESCE("last_handover_at", "createdAt")))');
    expect(sql).toContain(
      `"holder_type" IN (${ORDER_OVERDUE_HOLDERS.map((h) => `'${h}'`).join(', ')})`,
    );
    expect(sql).toContain(
      `"status" IN (${ORDER_OVERDUE_STATUSES.map((s) => `'${s}'`).join(', ')})`,
    );
    expect(sql).toContain('"is_deleted" = false');
    expect(orderOverdueSinceSql('o')).toBe(
      'COALESCE(o.last_handover_at, o.createdAt)',
    );
  });

  it('migratsiya: noto`g`ri sxema nomi — xato; down — indeks o`chadi', async () => {
    expect(() => new OrderOverdueIndex1716000000307('bad-name;')).toThrow();
    const queries: string[] = [];
    await new OrderOverdueIndex1716000000307().down({
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve();
      },
    } as never);
    expect(queries.join('\n')).toContain(
      'DROP INDEX IF EXISTS "order_schema"."IDX_orders_overdue"',
    );
  });
});
