import { Order_status } from '@app/common';
import { Order } from './order.entity';
import { orderSearchDocument } from '../lifecycle/order-search-document';

/**
 * Ega 2026-12-16 — «Omborga qaytdi» (`display_status`). Maydon o'qilgandan
 * keyin ham jonli: kod `status` ni o'zgartirib entity'ni qaytarsa (sotish,
 * bekor, omborga qaytish …), javobda eski ko'rsatish holati qolmaydi.
 */
const loaded = (fields: Partial<Order>): Order => {
  const order = Object.assign(new Order(), fields);
  (order as unknown as { computeDisplayStatus(): void }).computeDisplayStatus();
  return order;
};
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Record<string, unknown>;

describe('Order.display_status (AfterLoad, jonli)', () => {
  it('⭐ o`qilgandan keyin status o`zgarsa — JSON, spread va o`qish yangi holatni beradi', () => {
    const order = loaded({
      id: '1',
      status: Order_status.WAITING,
      returned_to_warehouse_at: null,
    });
    expect(order.display_status).toBe(Order_status.WAITING);

    order.status = Order_status.SOLD;
    expect(order.display_status).toBe(Order_status.SOLD);
    expect(json(order).display_status).toBe(Order_status.SOLD);
    expect({ ...order }.display_status).toBe(Order_status.SOLD);
  });

  it('⭐ omborga qaytdi: returned_to_market + returned_to_warehouse_at → returned_to_warehouse; qo`lda yozish e`tiborsiz', () => {
    const order = loaded({
      id: '2',
      status: Order_status.CANCELLED,
      returned_to_warehouse_at: null,
    });
    order.status = Order_status.RETURNED_TO_MARKET;
    order.returned_to_warehouse_at = new Date();
    expect(order.display_status).toBe('returned_to_warehouse');
    order.display_status = 'something';
    expect(order.display_status).toBe('returned_to_warehouse');
    expect(json(order).display_status).toBe('returned_to_warehouse');
  });

  it('qisman select (status yo`q) — maydon qo`shilmaydi', () => {
    const order = loaded({ id: '3' });
    expect('display_status' in json(order)).toBe(false);
  });

  it('qidiruv hujjati: metadata.display_status va returned_to_warehouse_at', () => {
    const at = new Date('2026-12-16T10:00:00Z');
    const doc = orderSearchDocument(
      Object.assign(new Order(), {
        id: '4',
        status: Order_status.RETURNED_TO_MARKET,
        returned_to_warehouse_at: at,
      }),
    );
    expect(doc.metadata).toMatchObject({
      status: Order_status.RETURNED_TO_MARKET,
      display_status: 'returned_to_warehouse',
      returned_to_warehouse_at: at,
    });
    const market = orderSearchDocument(
      Object.assign(new Order(), {
        id: '5',
        status: Order_status.RETURNED_TO_MARKET,
        returned_to_warehouse_at: null,
      }),
    );
    expect(market.metadata.display_status).toBe(
      Order_status.RETURNED_TO_MARKET,
    );
  });
});
