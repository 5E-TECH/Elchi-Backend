import { RpcException } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import { CityStatus } from '@app/common';
import { TezkorCityOrderModel1716000000306 } from '../../../../migrations/1716000000306-TezkorCityOrderModel';
import { CityOrder } from '../entities/city-order.entity';
import { CityOrderStatusLog } from '../entities/city-order-status-log.entity';
import { CityOrderPhoto } from '../entities/city-order-photo.entity';
import { CityOrderCallLog } from '../entities/city-order-call-log.entity';
import { CityOrderChange } from '../entities/city-order-change.entity';
import { CityOrderRequest } from '../entities/city-order-request.entity';
import { CityOrderDraft } from '../entities/city-order-draft.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { CityTariffVersion } from '../../../logistics-service/src/entities/city-tariff-version.entity';
import { CityFallbackDistance } from '../../../logistics-service/src/entities/city-fallback-distance.entity';
import { ServiceArea } from '../../../logistics-service/src/entities/service-area.entity';
import { CityOrderTransitionService } from './city-order-transition.service';

/**
 * Migratsiya 1716000000306 (Elchi Tezkor BE-02 PR-A) haqiqiy Postgres'da,
 * o'z per-pid sxemalarida (order / catalog / logistics):
 *  • up() — eski `orders` qatorlari `hub`; CHECK'lar katta jadvallarda
 *    `NOT VALID`; qisman indeks; qayta yurgizish xatosiz;
 *  • entity ustunlari ↔ jadval ustunlari (nom, NULL) bir xil;
 *  • cheklovlar: terminal ⇔ closed_at, olish manbai, jurnal faqat
 *    qo'shiladi, ochiq so'rov bittadan;
 *  • `CityOrderTransitionService` haqiqiy SQL bilan: o'tish + jurnal,
 *    versiya to'qnashuvi;
 *  • down() — Tezkor qatori bo'lsa to'xtaydi; aks holda hammasi o'chadi;
 *    up → down → up.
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
const describePg = localTestDatabase ? describe : describe.skip;

const ORDER = `m306_order_${process.pid}`;
const CATALOG = `m306_catalog_${process.pid}`;
const LOGISTICS = `m306_logistics_${process.pid}`;

const ORDER_ENTITIES = [
  CityOrder,
  CityOrderStatusLog,
  CityOrderPhoto,
  CityOrderCallLog,
  CityOrderChange,
  CityOrderRequest,
  CityOrderDraft,
  PickupPoint,
];
const LOGISTICS_ENTITIES = [
  CityTariffVersion,
  CityFallbackDistance,
  ServiceArea,
];

describePg('migratsiya 306 — Tezkor city_order modeli', () => {
  let db: DataSource;
  let orderDb: DataSource;
  let logisticsDb: DataSource;
  const migration = new TezkorCityOrderModel1716000000306(
    ORDER,
    CATALOG,
    LOGISTICS,
  );

  const run = async (direction: 'up' | 'down') => {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await migration[direction](runner);
      await runner.commitTransaction();
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  };

  const columnsOf = async (schema: string, table: string) =>
    (
      await db.query<Array<{ column_name: string; is_nullable: 'YES' | 'NO' }>>(
        `SELECT column_name, is_nullable FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2`,
        [schema, table],
      )
    ).reduce<Record<string, boolean>>((acc, row) => {
      acc[row.column_name] = row.is_nullable === 'YES';
      return acc;
    }, {});

  const constraint = async (schema: string, table: string, name: string) =>
    (
      await db.query<Array<{ convalidated: boolean }>>(
        `SELECT convalidated FROM pg_constraint
          WHERE conname = $1 AND conrelid = to_regclass($2)`,
        [name, `"${schema}"."${table}"`],
      )
    )[0];

  let pointId = '';
  const insertOrder = async (mode?: string): Promise<string> => {
    const rows = await db.query<Array<{ id: string }>>(
      mode
        ? `INSERT INTO "${ORDER}"."orders" ("market_id", "delivery_mode") VALUES (5, $1) RETURNING id::text AS id`
        : `INSERT INTO "${ORDER}"."orders" ("market_id") VALUES (5) RETURNING id::text AS id`,
      mode ? [mode] : [],
    );
    return rows[0].id;
  };
  const insertCityOrder = async (
    orderId: string,
    over: Record<string, unknown> = {},
  ) => {
    const row: Record<string, unknown> = {
      order_id: orderId,
      market_id: 5,
      size_class: 'S',
      pickup_point_id: pointId,
      recipient_name: 'Test Oluvchi',
      recipient_phone: '+998900000000',
      dropoff_lat: 41.311081,
      dropoff_lng: 69.240562,
      dropoff_address: 'Chilonzor 1',
      geo_source: 'pin',
      payment_method: 'cash',
      fee_payer: 'market',
      cod_amount: 150000,
      prohibited_confirmed_at: new Date(),
      quoted_fee: 25000,
      price_source: 'yandex',
      tracking_token_hash: `hash-${orderId}-${Math.random()}`,
      ...over,
    };
    const keys = Object.keys(row);
    await db.query(
      `INSERT INTO "${ORDER}"."city_order" (${keys.map((k) => `"${k}"`).join(', ')})
       VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
      keys.map((k) => row[k]),
    );
  };

  beforeAll(async () => {
    db = new DataSource({ type: 'postgres', url: uri });
    await db.initialize();
    for (const schema of [ORDER, CATALOG, LOGISTICS]) {
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.query(`CREATE SCHEMA "${schema}"`);
    }
    // Mavjud jadvallarning faqat kerakli ustunlari.
    await db.query(`
      CREATE TABLE "${ORDER}"."orders" (
        "id" bigserial PRIMARY KEY,
        "market_id" bigint NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )`);
    await db.query(`
      CREATE TABLE "${ORDER}"."order_items" (
        "id" bigserial PRIMARY KEY,
        "order_id" bigint NOT NULL
      )`);
    await db.query(
      `CREATE TABLE "${CATALOG}"."products" ("id" bigserial PRIMARY KEY, "name" varchar(64))`,
    );
    await db.query(
      `CREATE TABLE "${LOGISTICS}"."districts" ("id" bigserial PRIMARY KEY, "name" varchar(64))`,
    );
    await db.query(
      `INSERT INTO "${ORDER}"."orders" ("market_id") VALUES (1), (2)`,
    );
    await db.query(
      `INSERT INTO "${ORDER}"."order_items" ("order_id") VALUES (1)`,
    );
    await db.query(`INSERT INTO "${CATALOG}"."products" ("name") VALUES ('a')`);
    await db.query(
      `INSERT INTO "${LOGISTICS}"."districts" ("name") VALUES ('Chilonzor'), ('Yunusobod')`,
    );

    orderDb = new DataSource({
      type: 'postgres',
      url: uri,
      schema: ORDER,
      entities: ORDER_ENTITIES,
    });
    logisticsDb = new DataSource({
      type: 'postgres',
      url: uri,
      schema: LOGISTICS,
      entities: LOGISTICS_ENTITIES,
    });
    await orderDb.initialize();
    await logisticsDb.initialize();
  });

  afterAll(async () => {
    for (const source of [orderDb, logisticsDb]) {
      if (source?.isInitialized) await source.destroy();
    }
    if (db?.isInitialized) {
      for (const schema of [ORDER, CATALOG, LOGISTICS]) {
        await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
      await db.destroy();
    }
  });

  it('up(): eski qatorlar hub, CHECK NOT VALID, qisman indeks; qayta yurgizish xatosiz', async () => {
    await run('up');
    await run('up');

    const modes = await db.query<Array<{ delivery_mode: string }>>(
      `SELECT DISTINCT delivery_mode FROM "${ORDER}"."orders"`,
    );
    expect(modes).toEqual([{ delivery_mode: 'hub' }]);
    await expect(insertOrder('air')).rejects.toThrow(
      /CHK_orders_delivery_mode/,
    );

    for (const [schema, table, name] of [
      [ORDER, 'orders', 'CHK_orders_delivery_mode'],
      [ORDER, 'order_items', 'CHK_order_items_vat_rate'],
      [ORDER, 'order_items', 'CHK_order_items_mxik_code'],
      [CATALOG, 'products', 'CHK_products_vat_rate'],
      [CATALOG, 'products', 'CHK_products_mxik_code'],
      [LOGISTICS, 'districts', 'CHK_districts_polygon'],
    ]) {
      expect(await constraint(schema, table, name)).toEqual({
        convalidated: false,
      });
    }
    await expect(
      db.query(
        `UPDATE "${ORDER}"."order_items" SET mxik_code = '123' WHERE id = 1`,
      ),
    ).rejects.toThrow(/CHK_order_items_mxik_code/);
    await db.query(
      `UPDATE "${ORDER}"."order_items" SET mxik_code = '12345678901234567', vat_rate = 12 WHERE id = 1`,
    );

    const index = await db.query<Array<{ indexdef: string }>>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'IDX_orders_delivery_mode_city'`,
      [ORDER],
    );
    expect(index[0].indexdef).toMatch(
      /WHERE \(\(delivery_mode\)::text = 'city'::text\)/,
    );

    const product = await columnsOf(CATALOG, 'products');
    expect(product).toEqual(
      expect.objectContaining({
        mxik_code: true,
        unit_code: true,
        vat_rate: true,
        has_marking: false,
      }),
    );
    const marking = await db.query<Array<{ has_marking: boolean }>>(
      `SELECT has_marking FROM "${CATALOG}"."products"`,
    );
    expect(marking).toEqual([{ has_marking: false }]);
    expect((await columnsOf(LOGISTICS, 'districts')).polygon).toBe(true);
  });

  it('entity ustunlari jadval ustunlari bilan bir xil (nom va NULL)', async () => {
    for (const [source, schema] of [
      [orderDb, ORDER],
      [logisticsDb, LOGISTICS],
    ] as const) {
      for (const metadata of source.entityMetadatas) {
        const table = await columnsOf(schema, metadata.tableName);
        const entity = Object.fromEntries(
          metadata.columns.map((column) => [
            column.databaseName,
            column.isNullable,
          ]),
        );
        expect({ table: metadata.tableName, columns: entity }).toEqual({
          table: metadata.tableName,
          columns: table,
        });
      }
    }
  });

  it('cheklovlar: terminal ⇔ closed_at, olish manbai, jurnal faqat qo‘shiladi', async () => {
    const points = await db.query<Array<{ id: string }>>(
      `INSERT INTO "${ORDER}"."pickup_point" (market_id, name, address, lat, lng)
       VALUES (5, 'Ombor', 'Chilonzor', 41.3, 69.2) RETURNING id::text AS id`,
    );
    pointId = points[0].id;

    const a = await insertOrder('city');
    await expect(
      insertCityOrder(a, { city_status: 'delivered' }),
    ).rejects.toThrow(/CHK_city_order_closed/);
    await expect(insertCityOrder(a, { closed_at: new Date() })).rejects.toThrow(
      /CHK_city_order_closed/,
    );
    await expect(insertCityOrder(a, { pickup_kind: 'branch' })).rejects.toThrow(
      /CHK_city_order_pickup_source/,
    );
    await expect(
      insertCityOrder(a, { fail_sub_reason: 'changed_mind' }),
    ).rejects.toThrow(/CHK_city_order_fail_sub_reason/);
    await expect(insertCityOrder(a, { replaced_order_id: a })).rejects.toThrow(
      /CHK_city_order_not_self_replaced|FK_city_order_replaced/,
    );
    await insertCityOrder(a);

    await db.query(
      `INSERT INTO "${ORDER}"."city_order_status_log"
         (order_id, transition_id, from_status, to_status, version, actor_role)
       VALUES ($1, 'T-01', NULL, 'created', 1, 'market')`,
      [a],
    );
    await expect(
      db.query(
        `INSERT INTO "${ORDER}"."city_order_status_log"
           (order_id, transition_id, from_status, to_status, version, actor_role)
         VALUES ($1, 'T-02', 'created', 'searching', 1, 'system')`,
        [a],
      ),
    ).rejects.toThrow(/UQ_city_order_status_log_version/);
    await expect(
      db.query(
        `UPDATE "${ORDER}"."city_order_status_log" SET comment = 'x' WHERE order_id = $1`,
        [a],
      ),
    ).rejects.toThrow(/faqat qo'shiladi/);
    await expect(
      db.query(
        `DELETE FROM "${ORDER}"."city_order_status_log" WHERE order_id = $1`,
        [a],
      ),
    ).rejects.toThrow(/faqat qo'shiladi/);

    await db.query(
      `INSERT INTO "${ORDER}"."city_order_request" (order_id, kind) VALUES ($1, 'pin_far')`,
      [a],
    );
    await expect(
      db.query(
        `INSERT INTO "${ORDER}"."city_order_request" (order_id, kind) VALUES ($1, 'pin_far')`,
        [a],
      ),
    ).rejects.toThrow(/UQ_city_order_request_open/);
    await expect(
      db.query(
        `INSERT INTO "${ORDER}"."city_order_photo" (order_id, kind, file_key) VALUES ($1, 'selfie', 'k')`,
        [a],
      ),
    ).rejects.toThrow(/CHK_city_order_photo_kind/);

    await logisticsDb.query(
      `INSERT INTO "${LOGISTICS}"."city_fallback_distance" (from_district_id, to_district_id, distance_m)
       VALUES (1, 2, 5400)`,
    );
    await expect(
      logisticsDb.query(
        `INSERT INTO "${LOGISTICS}"."city_fallback_distance" (from_district_id, to_district_id, distance_m)
         VALUES (1, 999, 100)`,
      ),
    ).rejects.toThrow(/FK_city_fallback_distance_to/);
  });

  it('CityOrderTransitionService — haqiqiy SQL: o‘tish, jurnal, versiya to‘qnashuvi', async () => {
    const service = new CityOrderTransitionService(orderDb);
    const id = await insertOrder('city');
    await insertCityOrder(id);
    await orderDb.transaction((tx) =>
      service.logCreated(
        { orderId: id, actor: { id: '5', role: 'market' } },
        tx,
      ),
    );

    const searching = await service.apply({
      orderId: id,
      to: CityStatus.SEARCHING,
      expectedVersion: 1,
      actor: { id: null, role: 'system' },
    });
    expect(searching).toEqual(
      expect.objectContaining({ transition_id: 'T-02', version: 2 }),
    );

    let stale: unknown;
    try {
      await service.apply({
        orderId: id,
        to: CityStatus.ESCALATED,
        expectedVersion: 1,
        actor: { id: null, role: 'system' },
      });
    } catch (error) {
      stale = error;
    }
    expect(stale).toBeInstanceOf(RpcException);
    expect((stale as RpcException).getError()).toEqual(
      expect.objectContaining({
        code: 'CITY_ORDER_VERSION_CONFLICT',
        current_version: 2,
        city_status: 'searching',
      }),
    );

    const cancelled = await service.apply({
      orderId: id,
      to: CityStatus.CANCELLED,
      expectedVersion: 2,
      actor: { id: '5', role: 'market' },
      reasonCode: 'changed_mind',
    });
    expect(cancelled.closed_at).toBeInstanceOf(Date);
    expect(cancelled.order_status_effect).toBe('cancel_pre_delivery');

    const log = await db.query<Array<Record<string, unknown>>>(
      `SELECT transition_id, from_status, to_status, version, actor_id::text AS actor_id, actor_role, reason_code
         FROM "${ORDER}"."city_order_status_log" WHERE order_id = $1 ORDER BY version`,
      [id],
    );
    expect(log).toEqual([
      expect.objectContaining({
        transition_id: 'T-01',
        from_status: null,
        to_status: 'created',
        version: 1,
        actor_id: '5',
      }),
      expect.objectContaining({
        transition_id: 'T-02',
        from_status: 'created',
        to_status: 'searching',
        version: 2,
        actor_id: null,
        actor_role: 'system',
      }),
      expect.objectContaining({
        transition_id: 'T-10',
        from_status: 'searching',
        to_status: 'cancelled',
        version: 3,
        reason_code: 'changed_mind',
      }),
    ]);
    const row = await db.query<Array<Record<string, unknown>>>(
      `SELECT city_status, version, closed_at IS NOT NULL AS closed FROM "${ORDER}"."city_order" WHERE order_id = $1`,
      [id],
    );
    expect(row).toEqual([
      { city_status: 'cancelled', version: 3, closed: true },
    ]);

    // Terminal: chiqish yo'q.
    await expect(
      service.apply({
        orderId: id,
        to: CityStatus.SEARCHING,
        expectedVersion: 3,
        actor: { id: '5', role: 'market' },
      }),
    ).rejects.toBeInstanceOf(RpcException);
  });

  it('down(): Tezkor qatori bo‘lsa to‘xtaydi; aks holda hammasi o‘chadi; up → down → up', async () => {
    await expect(run('down')).rejects.toThrow(
      /Tezkor \(delivery_mode = 'city'\)/,
    );

    // Sinov: qatorlarni hub ga qaytarib, down() ning tozaligini tekshiramiz.
    await db.query(`UPDATE "${ORDER}"."orders" SET delivery_mode = 'hub'`);
    await run('down');

    const tables = await db.query<
      Array<{ table_schema: string; table_name: string }>
    >(
      `SELECT table_schema, table_name FROM information_schema.tables
        WHERE table_schema IN ($1, $2, $3) ORDER BY 1, 2`,
      [ORDER, CATALOG, LOGISTICS],
    );
    expect(
      tables.map(
        (t) =>
          `${t.table_schema === ORDER ? 'o' : t.table_schema === CATALOG ? 'c' : 'l'}.${t.table_name}`,
      ),
    ).toEqual(['c.products', 'l.districts', 'o.order_items', 'o.orders']);
    expect(Object.keys(await columnsOf(ORDER, 'orders')).sort()).toEqual([
      'createdAt',
      'id',
      'market_id',
    ]);
    expect(Object.keys(await columnsOf(ORDER, 'order_items')).sort()).toEqual([
      'id',
      'order_id',
    ]);
    expect(Object.keys(await columnsOf(CATALOG, 'products')).sort()).toEqual([
      'id',
      'name',
    ]);
    expect(Object.keys(await columnsOf(LOGISTICS, 'districts')).sort()).toEqual(
      ['id', 'name'],
    );
    const fn = await db.query<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = 'city_order_status_log_append_only'`,
      [ORDER],
    );
    expect(fn[0].n).toBe(0);

    await run('up');
    expect((await columnsOf(ORDER, 'orders')).delivery_mode).toBe(false);
    expect(
      await constraint(ORDER, 'orders', 'CHK_orders_delivery_mode'),
    ).toEqual({
      convalidated: false,
    });
  });
});
