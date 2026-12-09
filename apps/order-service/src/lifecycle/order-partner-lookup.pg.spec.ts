import { DataSource } from 'typeorm';
import { OrderLifecycleService } from './order-lifecycle.service';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { Branch } from '../entities/branch.entity';

/**
 * E1 (Rizo qop auditi, 2026-12-09) — `findActivePartnerOrderId` HAQIQIY
 * Postgres'da. Unit-testda u mock edi; so'rov esa uchta narsaga tayanadi,
 * ularni mock ushlamaydi:
 *   - `is_deleted = false` filtri (eski yumshoq o'chirish);
 *   - `@DeleteDateColumn` (`deleted_at`) — TypeORM `findOne` uni o'zi
 *     chiqarib tashlaydi;
 *   - `market_id` — `bigint`, solishtirish satr bilan.
 * Yetim-qidiruv XATO bo'lsa: o'chirilgan buyurtma qaytsa — hamkor posilkasi
 * o'lik buyurtmaga bog'lanadi; boshqa marketniki qaytsa — begona posilka.
 *
 * Faqat lokal `/elchi_e_test` (CI: warehouse-postgres-specs):
 *   ORDER_WAREHOUSE_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/elchi_e_test
 */
const uri = process.env.ORDER_WAREHOUSE_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_e_test'
  );
})();

const SCHEMA = `e1_partner_lookup_${process.pid}`;
const MARKET = '500';
const OTHER_MARKET = '501';
const EXT = 'RIZO-1001';

type Row = {
  market?: string;
  external?: string | null;
  source?: 'external' | 'internal';
  isDeleted?: boolean;
  deletedAt?: boolean;
};

(localTestDatabase ? describe : describe.skip)(
  'E1 — findActivePartnerOrderId, haqiqiy Postgres (pg)',
  () => {
    let db: DataSource;
    let service: OrderLifecycleService;

    const insert = async (row: Row = {}): Promise<string> => {
      const res: Array<{ id: string }> = await db.query(
        `INSERT INTO "${SCHEMA}".orders
           (market_id, customer_id, status, source, external_id, is_deleted,
            deleted_at)
         VALUES ($1, 801, 'new', $2, $3, $4,
                 CASE WHEN $5::boolean THEN now() ELSE NULL END)
         RETURNING id`,
        [
          row.market ?? MARKET,
          row.source ?? 'external',
          row.external === undefined ? EXT : row.external,
          row.isDeleted ?? false,
          row.deletedAt ?? false,
        ],
      );
      return String(res[0].id);
    };

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: SCHEMA,
        entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
      });
      await db.initialize();
      await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await db.query(`CREATE SCHEMA "${SCHEMA}"`);
      await db.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');
      await db.synchronize();

      // Metod faqat `orderRepo` ni ishlatadi — to'liq DI shart emas.
      service = Object.create(
        OrderLifecycleService.prototype,
      ) as OrderLifecycleService;
      Object.assign(service as object, { orderRepo: db.getRepository(Order) });
    }, 30_000);

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
        await db.destroy();
      }
    });

    beforeEach(async () => {
      await db.query(`TRUNCATE "${SCHEMA}".orders CASCADE`);
    });

    it('⭐ a) faol buyurtma (shu market + external_id + external) — id qaytadi', async () => {
      const id = await insert();
      await expect(service.findActivePartnerOrderId(MARKET, EXT)).resolves.toBe(
        id,
      );
      // market_id raqam bo'lib kelsa ham (DTO'da shunday bo'lishi mumkin).
      await expect(
        service.findActivePartnerOrderId(Number(MARKET), EXT),
      ).resolves.toBe(id);
    });

    it('⭐ b) o`chirilgan buyurtma (deleted_at + is_deleted) — null', async () => {
      await insert({ isDeleted: true, deletedAt: true });
      await expect(
        service.findActivePartnerOrderId(MARKET, EXT),
      ).resolves.toBeNull();
    });

    it('b) faqat is_deleted (eski yumshoq o`chirish, deleted_at yo`q) — null', async () => {
      await insert({ isDeleted: true });
      await expect(
        service.findActivePartnerOrderId(MARKET, EXT),
      ).resolves.toBeNull();
    });

    it('b) faqat deleted_at (is_deleted=false) — null', async () => {
      await insert({ deletedAt: true });
      await expect(
        service.findActivePartnerOrderId(MARKET, EXT),
      ).resolves.toBeNull();
    });

    it('b) o`chirilgan + yangi faol — faqat faoli qaytadi', async () => {
      await insert({ isDeleted: true, deletedAt: true });
      const live = await insert();
      await expect(service.findActivePartnerOrderId(MARKET, EXT)).resolves.toBe(
        live,
      );
    });

    it('⭐ c) boshqa marketdagi bir xil external_id — null', async () => {
      await insert({ market: OTHER_MARKET });
      await expect(
        service.findActivePartnerOrderId(MARKET, EXT),
      ).resolves.toBeNull();
    });

    it('ichki (source=internal) buyurtma — null', async () => {
      await insert({ source: 'internal' });
      await expect(
        service.findActivePartnerOrderId(MARKET, EXT),
      ).resolves.toBeNull();
    });

    it('boshqa external_id — null; bo`sh / noto`g`ri kirish — so`rovsiz null', async () => {
      await insert({ external: 'RIZO-2002' });
      await expect(
        service.findActivePartnerOrderId(MARKET, EXT),
      ).resolves.toBeNull();
      await expect(
        service.findActivePartnerOrderId(MARKET, '  '),
      ).resolves.toBeNull();
      await expect(
        service.findActivePartnerOrderId('5x0', EXT),
      ).resolves.toBeNull();
      await expect(
        service.findActivePartnerOrderId(null, EXT),
      ).resolves.toBeNull();
    });

    it('ikkita faol (eski dublikat) — eng kichik id (barqaror)', async () => {
      const first = await insert();
      await insert();
      await expect(service.findActivePartnerOrderId(MARKET, EXT)).resolves.toBe(
        first,
      );
    });
  },
);
