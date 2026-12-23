import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { uzPhoneDigitsLikeSql } from '@app/common';
import { OrderServiceService } from './order-service.service';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { Branch } from './entities/branch.entity';
import {
  PHONE_SEARCH_TRGM_INDEXES,
  PhoneSearchTrigramIndexes1716000000296,
} from '../../../migrations/1716000000296-PhoneSearchTrigramIndexes';

/**
 * Ega 2026-12-19 — GET /orders qidiruvi HAQIQIY Postgres'da:
 *   - buyurtmaning o'z qo'shimcha raqami (`orders.extra_number`, eski
 *     «95-828-52-20» shakli ham) raqamlari bo'yicha OR;
 *   - raqami aynan mos buyurtma telefon mosliklaridan oldin (tartib), skip/
 *     take bo'laklarida ham (DISTINCT ichki so'rovi);
 *   - `statusCounts` jami = `findAll` `total`;
 *   - migratsiya 296 indekslari so'rovdagi ifoda bilan AYNAN mos — planner
 *     ularni ishlatadi (EXPLAIN, `enable_seqscan = off`).
 *
 * Faqat lokal `/elchi_e_test`:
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

const ORDER_SCHEMA = `srch_order_${process.pid}`;
const IDENTITY_SCHEMA = `srch_identity_${process.pid}`;

(localTestDatabase ? describe : describe.skip)(
  'GET /orders qidiruvi — qo`shimcha raqam, ID birinchi, trigram indekslar (pg)',
  () => {
    let db: DataSource;
    let service: OrderServiceService;
    const ids: Record<string, string> = {};

    const insert = async (
      key: string,
      row: {
        customer_id: string;
        extra_number?: string | null;
        ageDays: number;
      },
    ) => {
      const [created] = await db.query<Array<{ id: string }>>(
        `INSERT INTO "${ORDER_SCHEMA}".orders
           (market_id, customer_id, status, extra_number, "createdAt")
         VALUES (121, $1, 'new', $2, now() - ($3 || ' days')::interval)
         RETURNING id::text AS id`,
        [row.customer_id, row.extra_number ?? null, String(row.ageDays)],
      );
      ids[key] = created.id;
    };

    const list = async (query: Record<string, unknown>) => {
      const result = await service.findAll({ ...query, limit: 100 });
      return result;
    };
    const keysOf = (rows: Array<{ id: unknown }>) => {
      const byId = Object.fromEntries(
        Object.entries(ids).map(([key, id]) => [id, key]),
      );
      return rows.map((row) => byId[String(row.id)] ?? String(row.id));
    };

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: ORDER_SCHEMA,
        entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
      });
      await db.initialize();
      await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      for (const schema of [ORDER_SCHEMA, IDENTITY_SCHEMA]) {
        await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await db.query(`CREATE SCHEMA "${schema}"`);
      }
      await db.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');
      await db.synchronize();
      // Prod'da 1712800000000-RepairOrderRelationsAndIndexes yaratadi (entity'da yo'q) —
      // OR'ning mijoz tarmog'i indekssiz bo'lsa BitmapOr bo'lmaydi.
      await db.query(
        `CREATE INDEX "IDX_ORDERS_CUSTOMER_ID" ON "${ORDER_SCHEMA}".orders ("customer_id")`,
      );
      // identity `admins` dan migratsiya va qidiruvga kerakli ustunlar.
      await db.query(`
        CREATE TABLE "${IDENTITY_SCHEMA}".admins (
          id BIGSERIAL PRIMARY KEY,
          name VARCHAR NOT NULL,
          phone_number VARCHAR NOT NULL,
          extra_number VARCHAR,
          role VARCHAR NOT NULL DEFAULT 'customer',
          is_deleted BOOLEAN NOT NULL DEFAULT false
        )
      `);
      const runner = db.createQueryRunner();
      try {
        await new PhoneSearchTrigramIndexes1716000000296(
          IDENTITY_SCHEMA,
          ORDER_SCHEMA,
        ).up(runner);
      } finally {
        await runner.release();
      }

      service = Object.create(
        OrderServiceService.prototype,
      ) as OrderServiceService;
      Object.assign(service as object, {
        orderRepo: db.getRepository(Order),
        logger: new Logger('spec'),
        lookup: { getHqBranchId: jest.fn(() => Promise.resolve(null)) },
      });

      // Telefoni mos mijozning YANGI buyurtmalari (701) va eski buyurtma — raqami qidirilgan.
      await insert('exactOld', { customer_id: '900', ageDays: 30 });
      await insert('phone1', { customer_id: '701', ageDays: 1 });
      await insert('phone2', { customer_id: '701', ageDays: 2 });
      // Buyurtmaning o'z qo'shimcha raqami (mijoz yozuvida boshqa / yo'q): kanonik va eski shakl.
      await insert('extraCanon', {
        customer_id: '902',
        extra_number: '+998907771104',
        ageDays: 3,
      });
      await insert('extraLegacy', {
        customer_id: '903',
        extra_number: '95-828-52-20',
        ageDays: 4,
      });
      await insert('other', {
        customer_id: '904',
        extra_number: '+998330000000',
        ageDays: 5,
      });
    }, 60_000);

    afterAll(async () => {
      if (db?.isInitialized) {
        for (const schema of [ORDER_SCHEMA, IDENTITY_SCHEMA]) {
          await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
        await db.destroy();
      }
    });

    it('⭐ buyurtmaning o`z qo`shimcha raqami — qisman raqam, eski «95-828-52-20» shakli ham', async () => {
      expect(
        keysOf((await list({ search_extra_digits: '71104' })).data),
      ).toEqual(['extraCanon']);
      expect(
        keysOf((await list({ search_extra_digits: '958285220' })).data),
      ).toEqual(['extraLegacy']);
      expect(
        keysOf((await list({ search_extra_digits: '5220' })).data),
      ).toEqual(['extraLegacy']);
      expect((await list({ search_extra_digits: '123456' })).data).toEqual([]);
    });

    it('⭐ ID YOKI mijoz YOKI qo`shimcha raqam — raqami aynan mos buyurtma birinchi, keyin yangilari', async () => {
      const result = await list({
        search_order_ids: [ids.exactOld],
        customer_ids: ['701'],
        search_extra_digits: '71104',
      });
      expect(keysOf(result.data)).toEqual([
        'exactOld',
        'phone1',
        'phone2',
        'extraCanon',
      ]);
      expect(result.total).toBe(4);
    });

    it('sahifalashda ham (skip/take + join) — 1-sahifa birinchi aniq mos, 2-sahifa davomi', async () => {
      const query = {
        search_order_ids: [ids.exactOld],
        customer_ids: ['701'],
        search_extra_digits: '71104',
        limit: 2,
      };
      const page1 = await service.findAll({ ...query, page: 1 });
      const page2 = await service.findAll({ ...query, page: 2 });
      expect(keysOf(page1.data)).toEqual(['exactOld', 'phone1']);
      expect(keysOf(page2.data)).toEqual(['phone2', 'extraCanon']);
    });

    it('foydalanuvchi saralasa (sort_by) — aniq mos birinchi qilinmaydi', async () => {
      const result = await list({
        search_order_ids: [ids.exactOld],
        customer_ids: ['701'],
        sort_by: 'created_at',
        sort_dir: 'desc',
      });
      expect(keysOf(result.data)).toEqual(['phone1', 'phone2', 'exactOld']);
    });

    it('statusCounts — jami findAll `total`i bilan bir xil (qo`shimcha raqam sharti ham)', async () => {
      const resolve = jest
        .spyOn(
          service as unknown as { resolveListSearch: () => Promise<unknown> },
          'resolveListSearch',
        )
        .mockResolvedValue({
          empty: false,
          customer_ids: ['701'],
          search_order_ids: [ids.exactOld],
          search_extra_digits: '71104',
          search_truncated: false,
        });
      const counts = await service.statusCounts({
        query: { search: '71104' },
      });
      expect(counts.total).toBe(4);
      resolve.mockRestore();
    });

    // Elchi Tezkor (BE-02 PR-B, hub himoyasi): shahar buyurtmasi hub
    // ro'yxatiga (find_all sukuti) va «Marketlar» qabul soniga kirmaydi;
    // `all` — ikkalasi (pul / pochta a'zolari), `city` — faqat shahar.
    it("⭐ Elchi Tezkor — find_all sukuti faqat hub, 'all' ikkalasi, 'city' faqat shahar", async () => {
      await db.query(
        `INSERT INTO "${ORDER_SCHEMA}".orders
           (market_id, customer_id, status, delivery_mode, total_price)
         VALUES (4242, 990, 'new', 'hub', 1000), (4242, 990, 'new', 'city', 2000)`,
      );
      try {
        const modesOf = async (delivery_mode?: string) =>
          (
            await list({
              market_id: '4242',
              ...(delivery_mode ? { delivery_mode } : {}),
            })
          ).data
            .map((row: { delivery_mode?: string }) => row.delivery_mode)
            .sort();
        expect(await modesOf()).toEqual(['hub']);
        expect(await modesOf('hub')).toEqual(['hub']);
        expect(await modesOf('bogus')).toEqual(['hub']);
        expect(await modesOf('all')).toEqual(['city', 'hub']);
        expect(await modesOf('city')).toEqual(['city']);
        const markets = await service.findNewMarkets();
        expect(markets.find((row) => String(row.market_id) === '4242')).toEqual(
          { market_id: '4242', orders_count: 1, total_price_sum: 1000 },
        );
      } finally {
        await db.query(
          `DELETE FROM "${ORDER_SCHEMA}".orders WHERE market_id = 4242`,
        );
      }
    });

    describe('migratsiya 296 indekslari ishlatiladi (EXPLAIN)', () => {
      const explain = async (sql: string, params: unknown[]) => {
        const runner = db.createQueryRunner();
        try {
          await runner.query('SET enable_seqscan = off');
          const rows = (await runner.query(`EXPLAIN ${sql}`, params)) as Array<{
            'QUERY PLAN': string;
          }>;
          return rows.map((r) => r['QUERY PLAN']).join('\n');
        } finally {
          await runner.query('RESET enable_seqscan');
          await runner.release();
        }
      };
      const like = (column: string) =>
        uzPhoneDigitsLikeSql(column, 'x').replace(':x', '$1');

      it('⭐ orders: `findAll` dagi qo`shimcha raqam sharti — IDX_ORDERS_EXTRA_NUMBER_DIGITS_TRGM', async () => {
        const plan = await explain(
          `SELECT count(*) FROM "${ORDER_SCHEMA}".orders "order"
            WHERE "order".id = $2 OR "order".customer_id IN ($3)
               OR ${like('"order"."extra_number"')}`,
          ['%71104%', ids.exactOld, '701'],
        );
        expect(plan).toContain(PHONE_SEARCH_TRGM_INDEXES.ordersExtraDigits);
        expect(plan).toContain('BitmapOr');
      });

      it('⭐ admins: mijoz qidiruvining to`rt tarmog`i ham indeksda (BitmapOr, seq scan yo`q)', async () => {
        const plan = await explain(
          `SELECT u.id FROM "${IDENTITY_SCHEMA}".admins u
            WHERE u.is_deleted = false AND u.role = 'customer'
              AND (u.name ILIKE $1 OR u.phone_number ILIKE $1
                   OR ${like('u.phone_number').replace('$1', '$2')}
                   OR ${like('u.extra_number').replace('$1', '$2')})`,
          ['%71104%', '%71104%'],
        );
        for (const name of [
          PHONE_SEARCH_TRGM_INDEXES.adminsName,
          PHONE_SEARCH_TRGM_INDEXES.adminsPhone,
          PHONE_SEARCH_TRGM_INDEXES.adminsPhoneDigits,
          PHONE_SEARCH_TRGM_INDEXES.adminsExtraDigits,
        ]) {
          expect(plan).toContain(name);
        }
        expect(plan).not.toMatch(/Seq Scan/);
      });
    });
  },
);
