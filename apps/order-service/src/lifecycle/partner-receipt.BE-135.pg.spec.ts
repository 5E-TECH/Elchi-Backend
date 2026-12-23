import { Logger, type Type } from '@nestjs/common';
import { from, of } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  Cashbox_type,
  IdempotencyKey,
  OutboxEvent,
  OutboxService,
} from '@app/common';
import { PartnerReceiptFields1716000000312 } from '../../../../migrations/1716000000312-PartnerReceiptFields';
import {
  CreatePartnerShipmentRequestDto,
  UpdatePartnerShipmentRequestDto,
} from '../../../api-gateway/src/dto/partner-shipment.swagger.dto';
import { UzValidationPipe } from '../../../api-gateway/src/validation/uz-validation.pipe';
import { IntegrationServiceService } from '../../../integration-service/src/integration-service.service';
import { Branch } from '../entities/branch.entity';
import { Order } from '../entities/order.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { OrderExtraCostApproval } from '../entities/order-extra-cost-approval.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderLifecycleService } from './order-lifecycle.service';

/**
 * BE-135 (1-qism) — hamkor posilkasining fiskal chek maydonlari BUTUN YO'L
 * bo'ylab: gateway pipe'i → integration-service → order-service → HAQIQIY
 * Postgres (faqat RMQ va boshqa servislar mock).
 *
 *  • TC1 to'liq chek → 2xx VA qiymatlar bazada; TC3 cheksiz so'rov o'zgarmaydi;
 *  • pul ustunlari chekli va cheksiz posilkada bir xil;
 *  • takroriy POST, PATCH (chek bilan / cheksiz), qisman sotuv va rollback;
 *  • optovik STIRi oddiy o'qishlarda (kuryer / market javoblari) yo'q;
 *  • migratsiya 312: up, qayta up, cheklovlar, down, yana up.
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
const describePg = localTestDatabase ? describe : describe.skip;

type Row = Record<string, any>;

const TIN = '301234567';
const TIN_2 = '309876543';
const fiscal = (over: Row = {}) => ({
  name: 'Quloqchin',
  mxik_code: '06402001001000000',
  package_code: '1505012',
  commitent_tin: TIN,
  commission: true,
  ...over,
});
const CASE_FISCAL = fiscal({
  name: 'G‘ilof',
  mxik_code: '03926909007000000',
  package_code: '77',
  commitent_tin: TIN_2,
});
/** 2 × 100 000 + 1 × 50 000 + 25 000 = 275 000. */
const RECEIPT_BODY = {
  external_order_id: 'ORD-1',
  elchi_market_id: '501',
  customer: { name: 'Ali', phone: '+998901234567' },
  region_id: '3',
  district_id: '31',
  items: [
    {
      name: 'Quloqchin #12',
      quantity: 2,
      external_product_id: '12',
      price: 100_000,
      fiscal: fiscal(),
    },
    {
      name: 'G‘ilof #13',
      quantity: 1,
      external_product_id: '13',
      price: 50_000,
      fiscal: CASE_FISCAL,
    },
  ],
  delivery_price: 25_000,
  cod_amount: 275_000,
};
const PLAIN_BODY = {
  ...RECEIPT_BODY,
  external_order_id: 'ORD-2',
  items: RECEIPT_BODY.items.map(({ name, quantity, external_product_id }) => ({
    name,
    quantity,
    external_product_id,
  })),
  delivery_price: undefined,
};
/** Hamkor mahsuloti → Elchi katalog mahsuloti. */
const CATALOG: Record<string, string> = { '12': '41', '13': '42' };
const STORED_12 = {
  product_id: '41',
  product_name: 'Quloqchin #12',
  quantity: 2,
  unit_price: '100000.00',
  mxik_code: '06402001001000000',
  fiscal_name: 'Quloqchin',
  package_code: '1505012',
  commitent_tin: TIN,
  is_commission: true,
};
const STORED_13 = {
  product_id: '42',
  product_name: 'G‘ilof #13',
  quantity: 1,
  unit_price: '50000.00',
  mxik_code: '03926909007000000',
  fiscal_name: 'G‘ilof',
  package_code: '77',
  commitent_tin: TIN_2,
  is_commission: true,
};
const NO_RECEIPT = {
  unit_price: null,
  mxik_code: null,
  fiscal_name: null,
  package_code: null,
  commitent_tin: null,
  is_commission: null,
};
const COURIER_ID = '301';
const COURIER = { id: COURIER_ID, roles: ['courier'], branch_id: null };

describePg('BE-135 — chek maydonlari bazagacha (pg)', () => {
  const SCHEMA = `be135_${process.pid}`;
  let db: DataSource;
  let lifecycle: OrderLifecycleService;
  let integration: IntegrationServiceService;
  let lifecycleMocks: {
    logger: { warn: jest.Mock };
    activityLog: { log: jest.Mock };
    syncOrderToSearch: jest.Mock;
    queueExternalStatusSync: jest.Mock;
  };
  let refs: Row[] = [];
  /** Hamkor yangilashida katalog bog'lanishi o'qilmadi. */
  let catalogDown = false;

  const pipe = new UzValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  /** HTTP tana → pipe → RMQ (JSON). */
  const throughGateway = async (body: Row, metatype: Type): Promise<Row> =>
    JSON.parse(
      JSON.stringify(await pipe.transform(body, { type: 'body', metatype })),
    ) as Row;
  const post = async (body: Row): Promise<Row> =>
    integration.createPartnerShipment({
      ...(await throughGateway(body, CreatePartnerShipmentRequestDto)),
      partner_id: '7',
    });
  const patch = async (id: string, body: Row): Promise<Row> =>
    integration.updatePartnerShipment({
      ...(await throughGateway(body, UpdatePartnerShipmentRequestDto)),
      partner_id: '7',
      shipment_id: id,
    });
  const get = async (id: string): Promise<Row> =>
    (
      (await integration.getPartnerShipment({
        partner_id: '7',
        shipment_id: id,
      })) as Row
    ).data as Row;

  const itemRows = (orderId: string): Promise<Row[]> =>
    db.query(
      `SELECT product_id::text, product_name, quantity, unit_price, mxik_code, fiscal_name,
              package_code, commitent_tin, is_commission
         FROM "${SCHEMA}".order_items WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
  const orderRow = async (id: string): Promise<Row> =>
    (
      await db.query<Row[]>(`SELECT * FROM "${SCHEMA}".orders WHERE id = $1`, [
        id,
      ])
    )[0];
  /** Buyurtmani kuryer qo'liga (sotuvga tayyor) o'tkazadi. */
  const toCourier = (id: string) =>
    db.query(
      `UPDATE "${SCHEMA}".orders
          SET status = 'waiting', post_id = 9001, courier_id = $2,
              holder_type = 'COURIER', holder_courier_id = $2,
              holder_branch_id = 1
        WHERE id = $1`,
      [id, COURIER_ID],
    );

  /** Qisman sotuv rollbacki: bola qatorlari ota buyurtmaga qaytadi. */
  const mergeBack = async (id: string) => {
    const parent = await db.getRepository(Order).findOneByOrFail({ id });
    await db.transaction((manager) =>
      (lifecycle as unknown as Row).mergePartialChildrenBack(manager, parent, {
        id: '1',
      }),
    );
  };
  /** Quloqchin 2 → 1, g'ilof 1 → 0 sotildi. */
  const sellPart = async (id: string) => {
    await toCourier(id);
    const ids: Row[] = await db.query(
      `SELECT id::text FROM "${SCHEMA}".order_items WHERE order_id = $1 ORDER BY id`,
      [id],
    );
    await lifecycle.partlySellOrder(COURIER, id, {
      order_item_info: [
        { order_item_id: ids[0].id as string, quantity: 1 },
        { order_item_id: ids[1].id as string, quantity: 0 },
      ],
      totalPrice: 125_000,
    });
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    db = new DataSource({
      type: 'postgres',
      url: uri,
      schema: SCHEMA,
      entities: [
        Order,
        OrderItem,
        OrderTracking,
        OrderCustodyEvent,
        Branch,
        OrderSettlement,
        OrderSettlementCarry,
        OrderExtraCostApproval,
        OutboxEvent,
        IdempotencyKey,
      ],
    });
    await db.initialize();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    await db.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');
    await db.synchronize();
    // Ustunlar entity'dan; migratsiya ustiga faqat CHECK'larni qo'shadi.
    const runner = db.createQueryRunner();
    await runner.startTransaction();
    await new PartnerReceiptFields1716000000312(SCHEMA).up(runner);
    await runner.commitTransaction();
    await runner.release();

    const instance = Object.create(OrderLifecycleService.prototype) as Row;
    Object.assign(instance, {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      dataSource: db,
      orderRepo: db.getRepository(Order),
      orderItemRepo: db.getRepository(OrderItem),
      orderSettlementRepo: db.getRepository(OrderSettlement),
      transferBatchItemRepo: { find: jest.fn().mockResolvedValue([]) },
      outbox: new OutboxService(db.getRepository(OutboxEvent)),
      lookup: {
        getHqBranchId: jest.fn().mockResolvedValue('1'),
        getMarketsByIds: jest.fn().mockResolvedValue([
          {
            id: '501',
            tariff_center: 45_000,
            tariff_home: 70_000,
            expense_proof_conditions: [],
          },
        ]),
        getCouriersByIds: jest.fn((ids: string[]) =>
          Promise.resolve(
            ids.map((id) => ({
              id,
              tariff_center: 30_000,
              tariff_home: 50_000,
              can_sell_cancel: true,
            })),
          ),
        ),
        getUserById: jest.fn().mockResolvedValue(null),
        getCashboxByUser: jest.fn(
          (user_id: string, cashbox_type: Cashbox_type) =>
            Promise.resolve({
              id: `${cashbox_type}-${user_id}`,
              user_id,
              cashbox_type,
              balance: 0,
            }),
        ),
        ensureBranchCashbox: jest.fn().mockResolvedValue(undefined),
        resolveSettlementBranchId: jest.fn().mockResolvedValue(null),
        resolveBranchShare: jest.fn().mockResolvedValue(0),
      },
      logisticsClient: {
        send: jest.fn(() =>
          of({ data: { id: '9001', courier_id: COURIER_ID } }),
        ),
      },
      custody: {
        createTrackingEvent: jest.fn(),
        createCustodyEvent: jest.fn(),
        toTrackingRole: jest.fn(() => 'courier'),
        auditActor: jest.fn(() => ({})),
      },
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
      removeOrderFromSearch: jest.fn().mockResolvedValue(undefined),
      enqueueFinanceOnStatusChange: jest.fn().mockResolvedValue(undefined),
      queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
      enforceOperationProof: jest.fn().mockResolvedValue([]),
      requestExtraCostApprovalIfNeeded: jest.fn().mockResolvedValue(null),
      captureOpenDeliveryQuote: jest.fn().mockResolvedValue(undefined),
      resolveBranchIdForOrder: jest.fn().mockResolvedValue('1'),
    });
    lifecycle = instance as OrderLifecycleService;
    lifecycleMocks = instance as unknown as typeof lifecycleMocks;

    // integration-service → order-service: RMQ o'rnida to'g'ridan-to'g'ri
    // chaqiruv (JSON orqali, haqiqiy navbatdagi kabi).
    const handlers: Record<string, (p: Row) => Promise<unknown>> = {
      'order.create': (p) => lifecycle.create(p.dto, p.requester),
      'order.find_by_id': (p) => lifecycle.findById(String(p.id)),
      'order.update_full': (p) =>
        lifecycle.updateFull(String(p.id), p.dto, p.requester),
      'order.partner_receipt': (p) => lifecycle.getPartnerReceipt(p.order_id),
      'order.partner_remainders': (p) =>
        lifecycle.listPartnerRemainders(p.order_id),
    };
    const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
    const svc = Object.create(IntegrationServiceService.prototype) as Row;
    Object.assign(svc, {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      orderClient: {
        send: ({ cmd }: { cmd: string }, payload: Row) => {
          const handler = handlers[cmd];
          if (!handler) throw new Error(`kutilmagan RPC: ${cmd}`);
          return from(handler(json(payload) as Row).then(json));
        },
      },
      identityClient: { send: () => of({ id: '77' }) },
      partnerMarketRefRepo: {
        findOne: jest.fn().mockResolvedValue({ id: '1' }),
      },
      partnerProductRefRepo: {
        findOne: ({ where }: { where: Row }) => {
          if (catalogDown) return Promise.reject(new Error('catalog down'));
          const id = CATALOG[String(where.external_product_id)];
          return Promise.resolve(id ? { elchi_product_id: id } : null);
        },
        find: () =>
          Promise.resolve(
            Object.entries(CATALOG).map(([external, elchi]) => ({
              external_product_id: external,
              elchi_product_id: elchi,
            })),
          ),
      },
      partnerShipmentRefRepo: {
        findOne: ({ where }: { where: Row }) =>
          Promise.resolve(
            refs.find((ref) =>
              where.order_id
                ? ref.order_id === where.order_id
                : ref.external_order_id === where.external_order_id,
            ) ?? null,
          ),
        create: (x: Row) => x,
        save: (x: Row) => {
          refs.push(x);
          return Promise.resolve(x);
        },
      },
      partnerShipmentCreateRequestId: (partner: string, ext: string) =>
        Promise.resolve(`partner:${partner}:${ext}`),
    });
    integration = svc as unknown as IntegrationServiceService;
  }, 60_000);

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await db.destroy();
    }
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    refs = [];
    catalogDown = false;
    jest.clearAllMocks();
    await db.query(
      `TRUNCATE "${SCHEMA}".orders, "${SCHEMA}".outbox_events RESTART IDENTITY CASCADE`,
    );
  });

  it('⭐ TC1: to`liq chek — 201 VA hamma qiymat bazada', async () => {
    const res = await post(RECEIPT_BODY);

    expect(res.statusCode).toBe(201);
    const id = String(res.data.shipment_id);
    expect(await itemRows(id)).toEqual([STORED_12, STORED_13]);
    expect((await orderRow(id)).customer_delivery_price).toBe('25000.00');
    // Saqlanganini hamkorning o'zi ham tekshira oladi.
    expect((await get(id)).receipt).toMatchObject({
      complete: true,
      problem: null,
      total: 275_000,
      delivery_price: 25_000,
      items: [
        {
          name: 'Quloqchin #12',
          quantity: 2,
          external_product_id: '12',
          price: 100_000,
          fiscal: fiscal(),
        },
        { name: 'G‘ilof #13', quantity: 1, price: 50_000, fiscal: CASE_FISCAL },
      ],
    });
  });

  it('⭐ TC3: cheksiz so`rov — chek ustunlari NULL, pul va boshqa ustunlar chekli posilkadagi bilan bir xil', async () => {
    const withReceipt = String((await post(RECEIPT_BODY)).data.shipment_id);
    const plain = String((await post(PLAIN_BODY)).data.shipment_id);

    expect(await itemRows(plain)).toEqual([
      { ...STORED_12, ...NO_RECEIPT },
      { ...STORED_13, ...NO_RECEIPT },
    ]);
    const comparable = async (id: string) => {
      const row = await orderRow(id);
      for (const key of [
        'id',
        'external_id',
        'qr_code_token',
        'createdAt',
        'updatedAt',
        'last_handover_at',
        'customer_delivery_price',
      ]) {
        expect(row).toHaveProperty(key);
        delete row[key];
      }
      return row;
    };
    expect(await comparable(plain)).toEqual(await comparable(withReceipt));
    expect((await orderRow(plain)).customer_delivery_price).toBeNull();
    expect(await get(plain)).not.toHaveProperty('receipt');
  });

  it('noto`g`ri MXIK / STIR va jami ≠ COD — 400, buyurtma YARATILMAYDI; so`ng cheksiz qayta yuborish o`tadi', async () => {
    const [first, second] = RECEIPT_BODY.items;
    for (const broken of [{ mxik_code: '123' }, { commitent_tin: '1' }]) {
      await expect(
        post({
          ...RECEIPT_BODY,
          items: [{ ...first, fiscal: fiscal(broken) }, second],
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      post({ ...RECEIPT_BODY, cod_amount: 270_000 }),
    ).rejects.toMatchObject({ error: { statusCode: 400 } });
    expect(await db.query(`SELECT 1 FROM "${SCHEMA}".orders`)).toHaveLength(0);

    const retry = await post({ ...PLAIN_BODY, external_order_id: 'ORD-1' });
    expect(retry.statusCode).toBe(201);
  });

  it('takroriy POST — ikkinchi buyurtma yo`q, chek o`zgarmaydi, farqi aytiladi', async () => {
    const id = String((await post(RECEIPT_BODY)).data.shipment_id);
    expect((await post(RECEIPT_BODY)).data).toMatchObject({
      shipment_id: id,
      idempotent: true,
      mismatched_fields: [],
    });
    const [first, second] = RECEIPT_BODY.items;
    const changed = await post({
      ...RECEIPT_BODY,
      items: [{ ...first, fiscal: fiscal({ package_code: '1' }) }, second],
    });
    expect(changed.data.mismatched_fields).toEqual(['receipt']);
    expect(await itemRows(id)).toEqual([STORED_12, STORED_13]);
    expect(await db.query(`SELECT 1 FROM "${SCHEMA}".orders`)).toHaveLength(1);
  });

  describe('PATCH', () => {
    it('chek bilan `items` — qatorlar va yetkazish yangilanadi', async () => {
      const id = String((await post(RECEIPT_BODY)).data.shipment_id);
      const res = await patch(id, {
        items: [{ ...RECEIPT_BODY.items[0], quantity: 1, price: 90_000 }],
        delivery_price: 10_000,
        cod_amount: 100_000,
      });
      expect(await itemRows(id)).toEqual([
        { ...STORED_12, quantity: 1, unit_price: '90000.00' },
      ]);
      expect((await orderRow(id)).customer_delivery_price).toBe('10000.00');
      expect(res.data.receipt).toMatchObject({
        complete: true,
        total: 100_000,
      });
    });

    it('⭐ chek maydonisiz `items` — ayni mahsulot cheki YO`QOLMAYDI, yangisi cheksiz, `complete: false`', async () => {
      const id = String((await post(RECEIPT_BODY)).data.shipment_id);
      const res = await patch(id, {
        items: [
          { name: 'Quloqchin #12', quantity: 1, external_product_id: '12' },
          { name: 'Yangi tovar', quantity: 1 },
        ],
      });
      expect(await itemRows(id)).toEqual([
        { ...STORED_12, quantity: 1 },
        {
          product_id: null,
          product_name: 'Yangi tovar',
          quantity: 1,
          ...NO_RECEIPT,
        },
      ]);
      expect((await orderRow(id)).customer_delivery_price).toBe('25000.00');
      expect(res.data.receipt).toMatchObject({
        complete: false,
        problem: "items[1].price yo'q",
      });
    });

    it('katalog javob bermadi (product_id yo`q) — chek nom bo`yicha ko`chadi', async () => {
      const id = String((await post(RECEIPT_BODY)).data.shipment_id);
      catalogDown = true;
      await patch(id, { items: PLAIN_BODY.items });
      expect(await itemRows(id)).toEqual([
        { ...STORED_12, product_id: null },
        { ...STORED_13, product_id: null },
      ]);
    });

    it('bir mahsulot ikki narxda, teskari tartibda qayta yuborildi — har narx o`z miqdorida', async () => {
      const [first] = RECEIPT_BODY.items;
      const id = String(
        (
          await post({
            ...RECEIPT_BODY,
            items: [first, { ...first, quantity: 5, price: 1_000 }],
            cod_amount: 230_000,
          })
        ).data.shipment_id,
      );
      const line = { name: first.name, external_product_id: '12' };
      const res = await patch(id, {
        items: [
          { ...line, quantity: 5 },
          { ...line, quantity: 2 },
        ],
      });
      expect(
        (await itemRows(id)).map((row) => [row.unit_price, row.quantity]),
      ).toEqual([
        ['1000.00', 5],
        ['100000.00', 2],
      ]);
      expect(res.data.receipt).toMatchObject({ complete: true });
    });

    it('⭐ hamma chekli mahsulot cheksiz almashdi — yetkazish summasi ham eskirib QOLMAYDI', async () => {
      const id = String(
        (
          await post({
            ...RECEIPT_BODY,
            items: [RECEIPT_BODY.items[0]],
            cod_amount: 225_000,
          })
        ).data.shipment_id,
      );
      const res = await patch(id, {
        items: [{ name: 'Boshqa tovar', quantity: 1 }],
      });
      expect((await orderRow(id)).customer_delivery_price).toBeNull();
      expect(res.data).not.toHaveProperty('receipt');
      expect(lifecycleMocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("chek ma'lumoti olib tashlandi"),
      );
    });

    it('faqat manzil — chekka tegilmaydi', async () => {
      const id = String((await post(RECEIPT_BODY)).data.shipment_id);
      const res = await patch(id, { address: 'Yangi manzil 5' });
      expect(await itemRows(id)).toEqual([STORED_12, STORED_13]);
      expect((await orderRow(id)).customer_delivery_price).toBe('25000.00');
      expect(res.data.receipt).toMatchObject({ complete: true });
    });

    it('faqat COD — ma`lumot joyida, eskirgani ko`rinadi', async () => {
      const id = String((await post(RECEIPT_BODY)).data.shipment_id);
      const res = await patch(id, { cod_amount: 200_000 });
      expect(await itemRows(id)).toEqual([STORED_12, STORED_13]);
      expect(res.data.receipt).toMatchObject({
        complete: false,
        problem: 'chek jami (275000) cod_amount (200000) ga teng emas',
      });
    });
  });

  it('⭐ qisman sotuv: bola qatorida chek saqlanadi; rollback asl qatorlarga qaytaradi', async () => {
    const id = String((await post(RECEIPT_BODY)).data.shipment_id);
    await sellPart(id);

    expect(await itemRows(id)).toEqual([
      { ...STORED_12, quantity: 1 },
      { ...STORED_13, quantity: 0 },
    ]);
    const [child]: Row[] = await db.query(
      `SELECT id::text, customer_delivery_price FROM "${SCHEMA}".orders
        WHERE parent_order_id = $1`,
      [id],
    );
    // Katalog mahsulotida bola qatori nomsiz (avvalgi qoida) — chek esa bor.
    expect(await itemRows(String(child.id))).toEqual([
      { ...STORED_12, quantity: 1, product_name: null },
      { ...STORED_13, product_name: null },
    ]);
    expect(await lifecycle.getPartnerReceipt(String(child.id))).toMatchObject({
      delivery_price: null,
      items: [
        { product_id: '41', quantity: 1, price: 100_000, fiscal: fiscal() },
        { product_id: '42', quantity: 1, price: 50_000, fiscal: CASE_FISCAL },
      ],
    });
    // Yetkazish asl posilkada qoladi — bolaga ko'chirilmaydi (ochiq savol).
    expect(child.customer_delivery_price).toBeNull();
    expect((await orderRow(id)).customer_delivery_price).toBe('25000.00');

    await mergeBack(id);
    expect(await itemRows(id)).toEqual([STORED_12, STORED_13]);
  });

  it('rollback: ota qatori yo`q bo`lsa chek bilan qayta yaratiladi', async () => {
    const id = String((await post(RECEIPT_BODY)).data.shipment_id);
    await sellPart(id);
    await db.query(
      `DELETE FROM "${SCHEMA}".order_items WHERE order_id = $1 AND product_id = 42`,
      [id],
    );
    await mergeBack(id);
    expect(await itemRows(id)).toEqual([
      STORED_12,
      { ...STORED_13, product_name: null },
    ]);
  });

  it('⭐ qisman sotuv puli (kassa oyoqlari, daftar, buyurtma) chekli va cheksiz posilkada bir xil', async () => {
    const money = async (body: Row) => {
      const id = String((await post(body)).data.shipment_id);
      await sellPart(id);
      const outbox: Row[] = await db.query(
        `SELECT * FROM "${SCHEMA}".outbox_events ORDER BY id`,
      );
      const settlement: Row[] = await db.query(
        `SELECT courier_amount, branch_amount, market_amount
           FROM "${SCHEMA}".order_settlement WHERE order_id = $1`,
        [id],
      );
      const order = await orderRow(id);
      await db.query(
        `TRUNCATE "${SCHEMA}".orders, "${SCHEMA}".outbox_events, "${SCHEMA}".order_settlement CASCADE`,
      );
      return {
        legs: outbox
          .map((event) => event.payload as Row)
          .filter((payload) => payload?.amount !== undefined)
          .map(({ cashbox_type, amount, operation_type, source_type }) => ({
            cashbox_type,
            amount,
            operation_type,
            source_type,
          })),
        settlement,
        order: [
          'total_price',
          'to_be_paid',
          'paid_amount',
          'market_tariff',
          'courier_tariff',
          'courier_share',
          'sale_collectible_amount',
          'status',
          'comment',
        ].map((key) => order[key]),
      };
    };
    const withReceipt = await money(RECEIPT_BODY);
    const plain = await money(PLAIN_BODY);
    expect(withReceipt.legs.length).toBeGreaterThan(0);
    expect(withReceipt.settlement).toHaveLength(1);
    expect(withReceipt).toEqual(plain);
  });

  it('⭐ STIR jurnal, qidiruv indeksi, hamkor webhooki va outbox`ga ham tushmaydi', async () => {
    const id = String((await post(RECEIPT_BODY)).data.shipment_id);
    await patch(id, {
      items: RECEIPT_BODY.items,
      delivery_price: 25_000,
      comment: 'izoh',
    });
    await sellPart(id);
    const { activityLog, syncOrderToSearch, queueExternalStatusSync } =
      lifecycleMocks;
    const side = [
      activityLog.log.mock.calls,
      // 2-argument — EntityManager (siklik), faqat buyurtma tekshiriladi.
      syncOrderToSearch.mock.calls.map(([order]: unknown[]) => order),
      queueExternalStatusSync.mock.calls,
      await db.query(`SELECT * FROM "${SCHEMA}".outbox_events`),
    ];
    for (const calls of side) {
      expect(calls).not.toHaveLength(0);
      expect(JSON.stringify(calls)).not.toMatch(
        new RegExp(`${TIN}|${TIN_2}|commitent_tin`),
      );
    }
    // Jurnalda soxta «null → 25000» yo'q (eski qiymat `select: false`).
    expect(JSON.stringify(activityLog.log.mock.calls)).not.toContain(
      'customer_delivery_price',
    );
  });

  it('bir mahsulot ikki xil narxda: rollback har birini O`Z qatoriga qaytaradi', async () => {
    const [first] = RECEIPT_BODY.items;
    const id = String(
      (
        await post({
          ...RECEIPT_BODY,
          items: [first, { ...first, price: 1_000 }],
          cod_amount: 227_000,
        })
      ).data.shipment_id,
    );
    await toCourier(id);
    const ids: Row[] = await db.query(
      `SELECT id::text FROM "${SCHEMA}".order_items WHERE order_id = $1 ORDER BY id`,
      [id],
    );
    await lifecycle.partlySellOrder(COURIER, id, {
      order_item_info: [
        { order_item_id: ids[0].id as string, quantity: 1 },
        { order_item_id: ids[1].id as string, quantity: 1 },
      ],
      totalPrice: 126_000,
    });
    await mergeBack(id);
    expect(
      (await itemRows(id)).map((row) => [row.unit_price, row.quantity]),
    ).toEqual([
      ['100000.00', 2],
      ['1000.00', 2],
    ]);
  });

  it('⭐ optovik STIRi va yangi ustunlar oddiy o`qishlarda YO`Q (kuryer / market / xodim javoblari)', async () => {
    const id = String((await post(RECEIPT_BODY)).data.shipment_id);
    const repo = db.getRepository(Order);
    const reads: unknown[] = [
      await lifecycle.findById(id),
      await repo.find({ relations: { items: true } }),
      await repo
        .createQueryBuilder('order')
        .leftJoinAndSelect('order.items', 'items')
        .getMany(),
      await db.getRepository(OrderItem).find(),
      await lifecycle.updateFull(
        id,
        { comment: 'x' },
        { id: '1', roles: ['superadmin'] },
      ),
    ];
    for (const read of reads) {
      const text = JSON.stringify(read);
      expect(text).toContain('Quloqchin #12');
      expect(text).not.toMatch(
        new RegExp(
          `${TIN}|${TIN_2}|commitent_tin|package_code|fiscal_name|is_commission|customer_delivery_price`,
        ),
      );
    }
    // Oddiy tahrir ko'rinmas ustunlarni o'chirib yubormaydi.
    expect(await itemRows(id)).toEqual([STORED_12, STORED_13]);
    expect((await orderRow(id)).customer_delivery_price).toBe('25000.00');
  });
});

describePg('BE-135 — migratsiya 1716000000312 (pg)', () => {
  const SCHEMA = `be135_mig_${process.pid}`;
  const migration = new PartnerReceiptFields1716000000312(SCHEMA);
  let db: DataSource;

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
  const columns = async (table: string) =>
    (
      await db.query<Row[]>(
        `SELECT column_name, is_nullable, column_default, data_type,
                character_maximum_length AS len
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2
          ORDER BY ordinal_position`,
        [SCHEMA, table],
      )
    ).map(
      (c) =>
        `${c.column_name}:${c.data_type}:${c.len ?? ''}:${c.is_nullable}:${c.column_default ?? ''}`,
    );
  const insertItem = (values: string) =>
    db.query(
      `INSERT INTO "${SCHEMA}".order_items (order_id, package_code, commitent_tin) VALUES (1, ${values})`,
    );

  beforeAll(async () => {
    db = new DataSource({ type: 'postgres', url: uri });
    await db.initialize();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    // 312 dan oldingi holat (306 ustunlari bilan), mavjud qatorlar bor.
    await db.query(
      `CREATE TABLE "${SCHEMA}".orders (id bigint PRIMARY KEY, total_price numeric(14,2))`,
    );
    await db.query(
      `CREATE TABLE "${SCHEMA}".order_items (id bigserial PRIMARY KEY, order_id bigint, unit_price numeric(20,2), mxik_code varchar(17))`,
    );
    await db.query(`INSERT INTO "${SCHEMA}".orders VALUES (1, 100)`);
    await db.query(
      `INSERT INTO "${SCHEMA}".order_items (order_id, unit_price) VALUES (1, 100)`,
    );
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await db.destroy();
    }
  });

  it('up → qayta up → down → qayta down → up; mavjud qatorlar joyida', async () => {
    const before = [await columns('orders'), await columns('order_items')];

    await run('up');
    const after = [await columns('orders'), await columns('order_items')];
    expect(after[0]).toEqual([
      ...before[0],
      'customer_delivery_price:numeric::YES:',
    ]);
    expect(after[1]).toEqual([
      ...before[1],
      'fiscal_name:character varying:255:YES:',
      'package_code:character varying:20:YES:',
      'commitent_tin:character varying:9:YES:',
      'is_commission:boolean::YES:',
    ]);
    await run('up');
    expect([await columns('orders'), await columns('order_items')]).toEqual(
      after,
    );

    await run('down');
    expect([await columns('orders'), await columns('order_items')]).toEqual(
      before,
    );
    await run('down');
    await run('up');
    expect([await columns('orders'), await columns('order_items')]).toEqual(
      after,
    );
    expect(
      await db.query(
        `SELECT order_id::text, unit_price, commitent_tin FROM "${SCHEMA}".order_items`,
      ),
    ).toEqual([{ order_id: '1', unit_price: '100.00', commitent_tin: null }]);
  });

  it('CHECK: noto`g`ri STIR / qadoq kodi yozilmaydi, NULL va to`g`risi yoziladi', async () => {
    await expect(insertItem(`'12', '12345'`)).rejects.toThrow(
      /CHK_order_items_commitent_tin/,
    );
    await expect(insertItem(`'A1', '301234567'`)).rejects.toThrow(
      /CHK_order_items_package_code/,
    );
    await insertItem(`'12', '301234567'`);
    await insertItem('NULL, NULL');
  });

  it('lock_timeout migratsiyadan keyin avvalgi qiymatida', async () => {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query(`SET LOCAL lock_timeout = '42s'`);
    await migration.up(runner);
    const [{ lock_timeout }] = (await runner.query(
      'SHOW lock_timeout',
    )) as Array<{ lock_timeout: string }>;
    await runner.rollbackTransaction();
    await runner.release();
    expect(lock_timeout).toBe('42s');
  });

  it('noto`g`ri sxema nomi rad etiladi', () => {
    expect(() => new PartnerReceiptFields1716000000312('x"; DROP')).toThrow(
      /sxema/,
    );
  });
});
