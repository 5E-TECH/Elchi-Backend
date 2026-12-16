import { DataSource } from 'typeorm';
import { Order_status } from '@app/common';
import { OrderServiceService } from './order-service.service';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { Branch } from './entities/branch.entity';

/**
 * «Marketga topshirildi» tabi (ega 2026-11-10, «Yopildi» o'rniga) — HAQIQIY
 * Postgres'da: `statusCounts.returned_to_market` (gateway `cancel_stage=market`
 * so'rovi) ro'yxat (GET /orders?cancel_stage=market) `total`i bilan bir xil.
 * Sanaladi: returned_to_market (ombor buyurtmasi omborga qaytgani — yo'q),
 * F4 dan oldingi market qo'lidagi closed / bekor. Xom
 * `by_status.returned_to_market` dan farqi shu.
 *
 * Ishga tushirish: ORDER_STATUS_COUNTS_MARKET_PG_TEST_URI=postgres://...@127.0.0.1:PORT/<nom>_test
 * (faqat lokal *_test baza).
 */
const uri = process.env.ORDER_STATUS_COUNTS_MARKET_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname.endsWith('_test')
  );
})();

const SCHEMAS = ['order_schema', 'branch_schema', 'logistics_schema'];

(localTestDatabase ? describe : describe.skip)(
  '«Marketga topshirildi» tabi soni (haqiqiy Postgres)',
  () => {
    let db: DataSource;
    let service: OrderServiceService;
    let schemasCreated = false;

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: 'order_schema',
        entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
        synchronize: false,
      });
      await db.initialize();
      for (const schema of SCHEMAS) {
        await db.query(`CREATE SCHEMA "${schema}"`);
      }
      schemasCreated = true;
      await db.synchronize();

      const seed: Array<
        [
          Order_status,
          string,
          'HQ' | 'WAREHOUSE',
          boolean,
          string,
          number,
          boolean,
        ]
      > = [
        // [status, holder_type, fulfillment_source, market_handover_at bor, market_id, soni, returned_to_warehouse_at bor]
        [Order_status.RETURNED_TO_MARKET, 'MARKET', 'HQ', true, '1', 3, false], // ✔
        [
          Order_status.RETURNED_TO_MARKET,
          'MARKET',
          'WAREHOUSE',
          false,
          '1',
          2,
          true,
        ], // ✘ omborga qaytgan (mig 294 belgisi)
        [
          Order_status.RETURNED_TO_MARKET,
          'MARKET',
          'WAREHOUSE',
          true,
          '1',
          1,
          false,
        ], // ✔ ombor, lekin marketga topshirilgan
        [
          Order_status.RETURNED_TO_MARKET,
          'MARKET',
          'WAREHOUSE',
          false,
          '1',
          1,
          false,
        ], // ✔ D10: eski (BG2 ustunisiz) marketga topshirish — ombor belgisi yo'q
        [Order_status.CLOSED, 'MARKET', 'HQ', false, '1', 2, false], // ✔ F4 dan oldingi topshirish
        [Order_status.CLOSED, 'HQ', 'HQ', false, '1', 1, false], // ✘ provayder «qaytarildi»
        [Order_status.CANCELLED, 'MARKET', 'HQ', false, '1', 1, false], // ✔ market qo'lida
        [Order_status.CANCELLED, 'HQ', 'HQ', false, '1', 2, false], // ✘ HQ'da
        [Order_status.SOLD, 'COURIER', 'HQ', false, '1', 4, false], // ✘
        [Order_status.RETURNED_TO_MARKET, 'MARKET', 'HQ', true, '2', 5, false], // boshqa market
      ];
      for (const [
        status,
        holder,
        source,
        handedOver,
        marketId,
        count,
        warehouseReturned,
      ] of seed) {
        await db.query(
          `INSERT INTO order_schema.orders (
             market_id, customer_id, status, holder_type, fulfillment_source,
             market_handover_at, returned_to_warehouse_at
           )
           SELECT $1::bigint, 2, $2, $3::order_schema.orders_holder_type_enum, $4,
             CASE WHEN $5::boolean THEN now() ELSE NULL END,
             CASE WHEN $7::boolean THEN now() ELSE NULL END
           FROM generate_series(1, $6::int)`,
          [
            marketId,
            status,
            holder,
            source,
            handedOver,
            count,
            warehouseReturned,
          ],
        );
      }

      service = new OrderServiceService(
        db,
        db.getRepository(Order),
        db.getRepository(OrderItem),
        db.getRepository(OrderTracking),
        db.getRepository(OrderCustodyEvent),
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
    }, 30_000);

    afterAll(async () => {
      if (db?.isInitialized) {
        if (schemasCreated) {
          for (const schema of SCHEMAS) {
            await db.query(`DROP SCHEMA "${schema}" CASCADE`);
          }
        }
        await db.destroy();
      }
    });

    it('⭐ son = GET /orders?cancel_stage=market total (market filtri bilan); xom holat sonidan farqli', async () => {
      const counts = await service.statusCounts({
        query: { market_id: '1' },
        returned_to_market_query: { market_id: '1', cancel_stages: ['market'] },
      });
      const list = await service.findAll({
        market_id: '1',
        cancel_stages: ['market'],
        page: 1,
        limit: 10,
      });
      // 3 + 1 + 1 (D10 eski) + 2 + 1 = 8.
      expect(counts.returned_to_market).toBe(8);
      expect(list.total).toBe(8);
      // «Omborga qaytdi» tabi — aynan belgili 2 ta; ikki tab bir-birini to'ldiradi.
      // (gateway uni `by_status` dan yuqori darajaga chiqaradi).
      expect(counts.by_status.returned_to_warehouse).toBe(2);
      // Xom `returned_to_market` endi faqat «Omborga qaytdi» bo'lmaganlar: 3 + 1 + 1.
      expect(counts.by_status[Order_status.RETURNED_TO_MARKET]).toBe(5);
      expect(counts.total).toBe(17);
    });

    it('filtrsiz: hamma marketlar (8 + 5); so`rov berilmasa — null', async () => {
      const all = await service.statusCounts({
        query: {},
        returned_to_market_query: { cancel_stages: ['market'] },
      });
      expect(all.returned_to_market).toBe(13);
      const none = await service.statusCounts({ query: {} });
      expect(none.returned_to_market).toBeNull();
    });
  },
);
