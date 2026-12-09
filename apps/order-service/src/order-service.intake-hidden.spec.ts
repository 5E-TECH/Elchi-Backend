/**
 * Rizo qopi (ega 2026-12-09) — HAMKOR POSILKASI SKANERGACHA YASHIRIN
 * (`orders.intake_hidden`).
 *
 * Qulflanadigan invariantlar:
 *  1) bayroq FAQAT hamkor yaratish opsiyasi (`intakeHidden`) bilan va faqat
 *     `new` posilkada yoziladi; oddiy yaratish uni yozmaydi;
 *  2) yashirin posilka qidiruv indeksiga tushmaydi, «yangi buyurtma»
 *     bildirishnomasi va Telegram kartasi yuborilmaydi;
 *  3) qabul (NEW → RECEIVED) shartli UPDATE'i bayroqni tushiradi va
 *     `createdAt` ni FAQAT yashirin bo'lgan qatorda skan vaqtiga suradi;
 *  4) xodim ro'yxatlari / sonlari yashirin posilkani chiqarib tashlaydi,
 *     so'rovchili `findById` — «topilmadi»;
 *  5) `receive-by-scan` javobi `received_orders` va har qopda
 *     `external_batch_ref` beradi.
 */
jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return { ...actual, rmqSend: jest.fn() };
});

import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import { Order_status, rmqSend as rmqSendFn } from '@app/common';
import {
  OrderLifecycleService,
  RECEIVED_ORDERS_RESPONSE_LIMIT,
} from './lifecycle/order-lifecycle.service';
import { OrderServiceService } from './order-service.service';
import { Order, OrderHolderType, Order_source } from './entities/order.entity';
import {
  INTAKE_RECEIVED_CREATED_AT_SQL,
  intakeVisibleSql,
} from './intake/intake-hidden';
import {
  countExternalBatches,
  toScannedBatch,
} from './lookup/external-batch-counts';
import { OrderNotificationService } from './notification/order-notification.service';
import { OrderTelegramCardPublisher } from './notification/order-telegram-card.publisher';

const rmqSend = rmqSendFn as unknown as jest.Mock;

type Row = Record<string, any>;
type Svc = OrderLifecycleService & Row;

const PARTNER = { id: 'partner:7', roles: ['superadmin'] };
const SUPERADMIN = { id: '1', roles: ['superadmin'] };

// ───────────────────────── 1) yaratish ─────────────────────────

const PARTNER_DTO = {
  market_id: '500',
  customer_id: '77',
  district_id: '10',
  region_id: '3',
  total_price: 30000,
  source: Order_source.EXTERNAL,
  external_id: 'RZ-1001',
  items: [{ product_name: 'Kitob', quantity: 1 }],
};

function makeCreateHarness() {
  const orderCreate = jest.fn((value: Row) => value);
  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      getRepository: jest.fn((entity: unknown) =>
        entity === Order
          ? {
              create: orderCreate,
              save: jest.fn((value: Row) =>
                Promise.resolve({ id: '900', product_quantity: 0, ...value }),
              ),
              update: jest.fn(),
            }
          : {
              createQueryBuilder: () => ({
                insert: () => ({ values: () => ({ execute: jest.fn() }) }),
              }),
            },
      ),
    },
  };
  const s = Object.create(OrderLifecycleService.prototype) as Svc;
  Object.assign(s, {
    dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
    branchClient: { send: jest.fn(() => of({ data: null })) },
    lookup: { getHqBranchId: jest.fn().mockResolvedValue('1') },
    custody: {
      createTrackingEvent: jest.fn().mockResolvedValue(undefined),
      createCustodyEvent: jest.fn().mockResolvedValue(undefined),
      toTrackingRole: jest.fn(() => 'superadmin'),
      auditActor: jest.fn(() => ({})),
    },
    syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
    activityLog: { log: jest.fn().mockResolvedValue(undefined) },
    findById: jest.fn().mockResolvedValue({ id: '900' }),
  });
  const createdRow = (): Row => {
    expect(orderCreate).toHaveBeenCalledTimes(1);
    return orderCreate.mock.calls[0][0];
  };
  return { s, createdRow };
}

describe('intake_hidden — yaratish', () => {
  it('⭐ hamkor opsiyasi (`intakeHidden`) bilan `new` posilka — yashirin', async () => {
    const h = makeCreateHarness();
    await h.s.create(PARTNER_DTO, PARTNER, { intakeHidden: true });
    expect(h.createdRow()).toMatchObject({
      status: Order_status.NEW,
      intake_hidden: true,
    });
  });

  it('⭐ opsiyasiz (oddiy POST /orders, bot, AI, sayt importi) — ko‘rinadi', async () => {
    const h = makeCreateHarness();
    await h.s.create(PARTNER_DTO, SUPERADMIN);
    expect(h.createdRow().intake_hidden).toBe(false);
  });

  it('`new` bo‘lmagan holatda yaratilsa — opsiya bo‘lsa ham yashirilmaydi (abadiy ko‘rinmas qolmasin)', async () => {
    const h = makeCreateHarness();
    await h.s.create(
      { ...PARTNER_DTO, status: Order_status.RECEIVED },
      SUPERADMIN,
      { intakeHidden: true },
    );
    expect(h.createdRow()).toMatchObject({
      status: Order_status.RECEIVED,
      intake_hidden: false,
    });
  });
});

describe('intake_hidden — qidiruv indeksi', () => {
  const makeSearchSvc = () => {
    const outbox = { enqueue: jest.fn().mockResolvedValue(undefined) };
    const s = Object.create(OrderLifecycleService.prototype) as Row;
    Object.assign(s, { outbox });
    const sync = (order: Row): Promise<void> => s.syncOrderToSearch(order, {});
    return { outbox, sync };
  };

  it('⭐ yashirin posilka indekslanmaydi', async () => {
    const h = makeSearchSvc();
    await h.sync({ id: '900', status: Order_status.NEW, intake_hidden: true });
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('ko‘rinadigan posilka — avvalgidek indekslanadi', async () => {
    const h = makeSearchSvc();
    await h.sync({ id: '900', status: Order_status.NEW, intake_hidden: false });
    expect(h.outbox.enqueue).toHaveBeenCalledWith(
      'SEARCH',
      'search.index.upsert',
      expect.objectContaining({ sourceId: '900' }),
      expect.anything(),
    );
  });
});

describe('intake_hidden — bildirishnoma va Telegram kartasi', () => {
  it('⭐ yashirin posilka yaratilishi — bildirishnoma outbox’ga yozilmaydi', async () => {
    const outbox = { enqueue: jest.fn().mockResolvedValue(undefined) };
    const notifier = new OrderNotificationService(
      outbox as never,
      {
        findOne: jest.fn().mockResolvedValue({
          id: '900',
          market_id: '500',
          status: Order_status.NEW,
          intake_hidden: true,
          items: [],
        }),
      } as never,
    );
    await notifier.onStatusChange({
      order_id: '900',
      from_status: null,
      to_status: Order_status.NEW,
    });
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('⭐ yashirin posilka — guruhga karta hodisasi yo‘q; ko‘rinadigani — bor', async () => {
    const outbox = { enqueue: jest.fn().mockResolvedValue({}) };
    const orderRepo = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce({
          id: '900',
          market_id: '5',
          intake_hidden: true,
        })
        .mockResolvedValueOnce({
          id: '901',
          market_id: '5',
          intake_hidden: false,
        }),
    };
    const manager = {
      queryRunner: { isTransactionActive: true },
      getRepository: jest.fn(() => orderRepo),
    };
    const publisher = new OrderTelegramCardPublisher(
      outbox as never,
      { findOne: jest.fn() } as never,
    );
    await publisher.onStatusChange(
      { order_id: '900', from_status: null, to_status: Order_status.NEW },
      manager as never,
    );
    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(orderRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.arrayContaining(['intake_hidden']),
      }),
    );

    await publisher.onStatusChange(
      { order_id: '901', from_status: null, to_status: Order_status.NEW },
      manager as never,
    );
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(outbox.enqueue.mock.calls[0][2]).toMatchObject({
      order_id: '901',
      market_id: '5',
    });
  });
});

// ───────────────────────── 3) qabul ─────────────────────────

const SCAN_DAY = new Date('2026-12-10T09:00:00.000Z');
const PRELOAD_DAY = new Date('2026-12-05T09:00:00.000Z');

const order = (over: Row = {}): Row => ({
  id: '31',
  status: Order_status.NEW,
  source: Order_source.EXTERNAL,
  customer_id: 'c1',
  district_id: '120',
  region_id: '13',
  total_price: 100000,
  qr_code_token: 'P-31',
  branch_id: '1',
  holder_type: OrderHolderType.HQ,
  holder_branch_id: null,
  isDeleted: false,
  intake_hidden: false,
  createdAt: PRELOAD_DAY,
  ...over,
});

/**
 * `receiveNewOrders` dubli. Shartli UPDATE Postgres kabi bajariladi: `SET`
 * ifodalari ESKI qator qiymatlaridan hisoblanadi — `createdAt` ning CASE
 * ifodasi aynan shu semantikaga tayanadi (haqiqiy SQL — pg spec'da).
 */
function makeReceiveSvc(rows: Row[]) {
  rmqSend.mockReset();
  const respond = (pattern: { cmd: string }, payload: any): unknown => {
    switch (pattern.cmd) {
      case 'identity.customer.find_by_ids':
        return { data: [{ id: 'c1', name: 'Dilnoza' }] };
      case 'logistics.district.find_by_ids':
        return { data: [{ id: '120', name: 'Chilonzor', region_id: '13' }] };
      case 'logistics.post.receive_orders':
        return {
          data: (payload.orders as Row[]).map((o) => ({
            order_id: String(o.order_id),
            post_id: '48',
          })),
        };
      default:
        return null;
    }
  };
  rmqSend.mockImplementation(
    (_client: unknown, pattern: { cmd: string }, payload: any) =>
      Promise.resolve(respond(pattern, payload)),
  );
  const store = new Map(rows.map((row) => [String(row.id), { ...row }]));
  const find = jest.fn(({ where }: { where: Row }) => {
    const ids: string[] = (where.id?._value ?? []).map(String);
    return Promise.resolve(
      [...store.values()]
        .filter((row) => ids.includes(String(row.id)))
        .filter((row) => !where.status || row.status === where.status)
        .map((row) => ({ ...row })),
    );
  });
  const setCalls: Row[] = [];
  let pendingSet: Row = {};
  let whereParams: Row = {};
  const qb: Row = {
    update: jest.fn(() => qb),
    set: jest.fn((values: Row) => {
      pendingSet = values;
      setCalls.push(values);
      return qb;
    }),
    where: jest.fn((_sql: string, params: Row) => {
      whereParams = params;
      return qb;
    }),
    execute: jest.fn(() => {
      const row = store.get(String(whereParams.id));
      if (!row || row.status !== whereParams.expectedStatus) {
        return Promise.resolve({ affected: 0 });
      }
      const old = { ...row };
      for (const [key, value] of Object.entries(pendingSet)) {
        if (typeof value === 'function') {
          const sql = String(value());
          expect(sql).toBe(INTAKE_RECEIVED_CREATED_AT_SQL);
          row[key] = old.intake_hidden ? SCAN_DAY : old.createdAt;
        } else {
          row[key] = value;
        }
      }
      return Promise.resolve({ affected: 1 });
    }),
  };
  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      createQueryBuilder: jest.fn(() => qb),
      getRepository: jest.fn(() => ({})),
    },
  };
  const s = Object.create(OrderLifecycleService.prototype) as Svc;
  const searchSync = jest.fn().mockResolvedValue(undefined);
  Object.assign(s, {
    orderRepo: { find },
    identityClient: {},
    logisticsClient: {},
    dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
    resolveReceiveBranchScope: jest.fn().mockResolvedValue(null),
    resolveHolderFromState: jest.fn(),
    lookup: { getHqBranchId: jest.fn().mockResolvedValue('1') },
    custody: {
      createTrackingEvent: jest.fn().mockResolvedValue(undefined),
      createCustodyEvent: jest.fn().mockResolvedValue(undefined),
      toTrackingRole: jest.fn(() => 'superadmin'),
    },
    syncOrderToSearch: searchSync,
    activityLog: { log: jest.fn().mockResolvedValue(undefined) },
    queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
  });
  return { s, store, setCalls, searchSync };
}

describe('intake_hidden — qabul (receiveNewOrders)', () => {
  it('⭐ shartli UPDATE bayroqni tushiradi va sanani FAQAT yashirin qatorda skan vaqtiga suradi', async () => {
    const h = makeReceiveSvc([
      order({ id: '31', intake_hidden: true }),
      order({ id: '32', qr_code_token: 'P-32', intake_hidden: false }),
    ]);

    const res: Row = await (h.s as OrderLifecycleService).receiveNewOrders(
      ['31', '32'],
      undefined,
      SUPERADMIN,
      { scanVerified: true },
    );

    expect(res.data.received_ids).toEqual(['31', '32']);
    for (const set of h.setCalls) {
      expect(set).toMatchObject({
        status: Order_status.RECEIVED,
        intake_hidden: false,
      });
      expect(typeof set.createdAt).toBe('function');
    }
    // Yashirin edi — endi ko'rinadi va sanasi skan kuni.
    expect(h.store.get('31')).toMatchObject({
      intake_hidden: false,
      createdAt: SCAN_DAY,
    });
    // Oddiy buyurtma — sanasi o'zgarmaydi.
    expect(h.store.get('32')).toMatchObject({
      intake_hidden: false,
      createdAt: PRELOAD_DAY,
    });
    // Ochilgan posilka AYNI tranzaksiyada indekslanadi (bayroq tushgan holda).
    const indexed = h.searchSync.mock.calls.map((call) => call[0] as Row);
    expect(indexed.map((o) => [o.id, o.intake_hidden])).toEqual([
      ['31', false],
      ['32', false],
    ]);
  });

  it('⭐ skan yo‘lida `received_orders` (mijoz/tuman qayta so‘ralmaydi); oddiy `order.receive` javobi o‘zgarmaydi', async () => {
    const scan = makeReceiveSvc([order({ id: '31', intake_hidden: true })]);
    const scanned: Row = await (
      scan.s as OrderLifecycleService
    ).receiveNewOrders(['31'], undefined, SUPERADMIN, {
      scanVerified: true,
    });
    expect(scanned.data.received_orders).toEqual([
      {
        id: '31',
        token: 'P-31',
        order_number: 'EL-100031',
        customer_name: 'Dilnoza',
        district_name: 'Chilonzor',
        total_price: 100000,
      },
    ]);
    const customerCalls = rmqSend.mock.calls.filter(
      (call) =>
        (call[1] as { cmd: string }).cmd === 'identity.customer.find_by_ids',
    );
    expect(customerCalls).toHaveLength(1);

    const plain = makeReceiveSvc([
      order({ id: '31', source: Order_source.INTERNAL }),
    ]);
    const res: Row = await (plain.s as OrderLifecycleService).receiveNewOrders(
      ['31'],
      undefined,
      SUPERADMIN,
    );
    expect(res.data).toEqual({
      received_ids: ['31'],
      already_received_ids: [],
    });
  });
});

describe('intake_hidden — receive-by-scan javobi', () => {
  function makeScanSvc(receivedOrders: Row[]) {
    const parcels = receivedOrders.map((row) =>
      order({
        id: row.id,
        qr_code_token: row.token,
        external_batch_token: 'QOP-1',
        intake_hidden: true,
      }),
    );
    const s = Object.create(OrderLifecycleService.prototype) as Svc;
    s.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    let call = 0;
    const countQb: Row = {};
    for (const method of [
      'select',
      'addSelect',
      'where',
      'andWhere',
      'setParameters',
      'groupBy',
    ]) {
      countQb[method] = jest.fn(() => countQb);
    }
    countQb.getRawMany = jest.fn().mockResolvedValue([
      {
        external_batch_token: 'QOP-1',
        external_batch_ref: 'RIZO-BAG-77',
        external_batch_size: parcels.length,
        received_count: String(parcels.length),
        pending_count: '0',
      },
    ]);
    s.orderRepo = {
      find: jest.fn(() => {
        call += 1;
        return Promise.resolve(
          call === 1
            ? parcels.map((p) => ({
                qr_code_token: p.qr_code_token,
                external_batch_token: 'QOP-1',
              }))
            : parcels,
        );
      }),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => countQb),
    };
    s.resolveReceiveBranchScope = jest.fn().mockResolvedValue(null);
    s.receiveNewOrders = jest.fn((ids: string[]) =>
      Promise.resolve({
        statusCode: 200,
        data: {
          received_ids: ids,
          already_received_ids: [],
          received_orders: receivedOrders,
        },
      }),
    );
    return { s, countQb };
  }

  it('⭐ `received_orders` yuqori darajada, har qopda (va eski `batch` da) `external_batch_ref`', async () => {
    const received = [
      {
        id: '31',
        token: 'P-31',
        order_number: 'EL-100031',
        customer_name: 'Dilnoza',
        district_name: 'Chilonzor',
        total_price: 100000,
      },
    ];
    const { s, countQb } = makeScanSvc(received);

    const res: Row = await s.receiveExternalByScan({
      tokens: ['QOP-1'],
      requester: SUPERADMIN,
    });

    expect(res.data.received_orders).toEqual(received);
    expect(res.data.batches).toEqual([
      expect.objectContaining({
        external_batch_token: 'QOP-1',
        external_batch_ref: 'RIZO-BAG-77',
      }),
    ]);
    expect(res.data.batch).toMatchObject({ external_batch_ref: 'RIZO-BAG-77' });
    // `detail` da takrorlanmaydi; qolgan maydonlar o'zgarmagan.
    expect(res.data.detail).toEqual({
      received_ids: ['31'],
      already_received_ids: [],
    });
    // Skan yo'li qopdagi yashirin a'zolarni ham sanaydi (filtr yo'q).
    expect(countQb.andWhere).not.toHaveBeenCalledWith(
      intakeVisibleSql('order'),
    );
  });

  it(`\`received_orders\` ${RECEIVED_ORDERS_RESPONSE_LIMIT} tadan oshmaydi`, async () => {
    const received = Array.from(
      { length: RECEIVED_ORDERS_RESPONSE_LIMIT + 5 },
      (_, i) => ({
        id: String(1000 + i),
        token: `P-${1000 + i}`,
        order_number: null,
        customer_name: null,
        district_name: null,
        total_price: 0,
      }),
    );
    const { s } = makeScanSvc(received);

    const res: Row = await s.receiveExternalByScan({ tokens: ['QOP-1'] });

    expect(res.data.received_orders).toHaveLength(
      RECEIVED_ORDERS_RESPONSE_LIMIT,
    );
  });
});

// ───────────────────────── 4) xodim ro'yxatlari ─────────────────────────

function makeListSvc() {
  const qb: Row = {};
  for (const method of [
    'select',
    'addSelect',
    'leftJoinAndSelect',
    'where',
    'andWhere',
    'groupBy',
    'orderBy',
    'addOrderBy',
    'skip',
    'take',
    'setParameters',
    'setParameter',
  ]) {
    qb[method] = jest.fn(() => qb);
  }
  qb.clone = jest.fn(() => qb);
  qb.getMany = jest.fn().mockResolvedValue([]);
  qb.getCount = jest.fn().mockResolvedValue(0);
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  const orderRepo = {
    createQueryBuilder: jest.fn(() => qb),
    findOne: jest.fn(),
  };
  const s = Object.create(OrderServiceService.prototype) as Row;
  Object.assign(s, {
    orderRepo,
    lookup: { getHqBranchId: jest.fn().mockResolvedValue('1') },
  });
  const filtered = () =>
    (qb.andWhere as jest.Mock).mock.calls.some(
      (call) => call[0] === intakeVisibleSql('order'),
    );
  return {
    s: s as unknown as OrderServiceService & Row,
    qb,
    orderRepo,
    filtered,
  };
}

describe('intake_hidden — xodim ro‘yxatlari va sonlari', () => {
  it('⭐ GET /orders (`findAll` → `buildOrderListQuery`) yashirinni chiqarib tashlaydi', async () => {
    const h = makeListSvc();
    await h.s.findAll({ status: Order_status.NEW, page: 1, limit: 10 });
    expect(h.filtered()).toBe(true);
  });

  it('«Qabul va yaratish» marketlari va kiruvchi manbalar sonida yo‘q', async () => {
    const markets = makeListSvc();
    await markets.s.findNewMarkets();
    expect(markets.filtered()).toBe(true);

    const sources = makeListSvc();
    await sources.s.findExternalSources();
    expect(sources.filtered()).toBe(true);

    const cancelled = makeListSvc();
    await cancelled.s.findCancelledMarkets({});
    expect(cancelled.filtered()).toBe(true);
  });

  it('status-counts `new_incoming` badge’i yashirinni sanamaydi', async () => {
    const h = makeListSvc();
    h.s.resolveListSearch = jest.fn().mockResolvedValue({ empty: true });
    await h.s.statusCounts({ new_incoming: {} });
    expect(h.filtered()).toBe(true);
  });

  it('⭐ so‘rovchili `findById` (bot) — yashirin «topilmadi»; so‘rovchisiz ichki o‘qish (Partner API, skan) — topadi', async () => {
    const h = makeListSvc();
    const hidden = { id: '900', market_id: '500', intake_hidden: true };
    h.orderRepo.findOne.mockResolvedValue(hidden);
    h.s.notFound = (message: string) => {
      throw new RpcException({ statusCode: 404, message });
    };

    await expect(
      h.s.findById('900', { id: '500', roles: ['market'] }),
    ).rejects.toBeInstanceOf(RpcException);
    await expect(h.s.findById('900')).resolves.toBe(hidden);
  });

  it('qop sonlari: `visibleOnly` (ro‘yxat `meta.batches`) shartni qo‘shadi, skan yo‘li — yo‘q', async () => {
    const h = makeListSvc();
    await countExternalBatches(
      h.orderRepo as never,
      ['QOP-1'],
      {},
      {
        visibleOnly: true,
      },
    );
    expect(h.filtered()).toBe(true);

    const scan = makeListSvc();
    await countExternalBatches(scan.orderRepo as never, ['QOP-1'], {});
    expect(scan.filtered()).toBe(false);

    expect(
      toScannedBatch(
        {
          external_batch_token: 'QOP-1',
          external_batch_ref: 'RIZO-BAG-77',
          external_batch_size: 3,
          received_count: 3,
          pending_count: 0,
        },
        3,
      ),
    ).toEqual({
      external_batch_token: 'QOP-1',
      external_batch_ref: 'RIZO-BAG-77',
      size: 3,
      received_count: 3,
      pending_count: 0,
      scanned_count: 3,
    });
  });
});
