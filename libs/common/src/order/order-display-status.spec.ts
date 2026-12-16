import { Order_status } from '../../enums';
import {
  buildOrderStatusFilterSql,
  isOrderListStatusFilterValue,
  resolveOrderDisplayStatus,
} from './order-display-status';

describe('«Omborga qaytdi» — display_status (ega 2026-12-16)', () => {
  it('display_status: faqat returned_to_market + vaqt → returned_to_warehouse', () => {
    const at = new Date();
    expect(resolveOrderDisplayStatus(Order_status.RETURNED_TO_MARKET, at)).toBe(
      'returned_to_warehouse',
    );
    expect(
      resolveOrderDisplayStatus(Order_status.RETURNED_TO_MARKET, null),
    ).toBe(Order_status.RETURNED_TO_MARKET);
    expect(resolveOrderDisplayStatus(Order_status.SOLD, at)).toBe(
      Order_status.SOLD,
    );
    expect(resolveOrderDisplayStatus(undefined, at)).toBe('');
  });

  it('filtr qiymatlari: haqiqiy holatlar + virtual', () => {
    expect(isOrderListStatusFilterValue('returned_to_warehouse')).toBe(true);
    expect(isOrderListStatusFilterValue(Order_status.CANCELLED_SENT)).toBe(
      true,
    );
    expect(isOrderListStatusFilterValue('omborda')).toBe(false);
  });

  it.each([
    [
      ['returned_to_warehouse'],
      '(order.status = :display_rtm_status AND order.returned_to_warehouse_at IS NOT NULL)',
      { display_rtm_status: 'returned_to_market' },
    ],
    [
      ['returned_to_market'],
      '(order.status = :display_rtm_status AND order.returned_to_warehouse_at IS NULL)',
      { display_rtm_status: 'returned_to_market' },
    ],
    [
      ['returned_to_market', 'returned_to_warehouse'],
      'order.status IN (:...statuses)',
      { statuses: ['returned_to_market'] },
    ],
    [
      ['sold', 'returned_to_warehouse'],
      '(order.status IN (:...statuses) OR (order.status = :display_rtm_status AND order.returned_to_warehouse_at IS NOT NULL))',
      { statuses: ['sold'], display_rtm_status: 'returned_to_market' },
    ],
    [
      ['sold', 'paid'],
      'order.status IN (:...statuses)',
      { statuses: ['sold', 'paid'] },
    ],
  ])('%j → SQL', (values, sql, params) => {
    expect(buildOrderStatusFilterSql('order', values)).toEqual({
      sql,
      params,
    });
  });

  it("bo'sh — null", () => {
    expect(buildOrderStatusFilterSql('order', [])).toBeNull();
  });
});
