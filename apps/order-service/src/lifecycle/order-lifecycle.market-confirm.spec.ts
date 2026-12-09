/**
 * Ega 2026-12-09 (BeePost kabi): Telegram botda yaratilgan buyurtma, market
 * bot guruhi ulangan bo'lsa, `created` holatida turadi — Elchi xodimlari
 * ko'rmaydi va qabul qila olmaydi. Market (yoki operatori) guruhda yoki
 * kabinetda tasdiqlaydi (`created → new`) yoki bekor qiladi (o'chirish).
 * Bu spec qotiradi:
 *  1) yaratish: `awaitMarketConfirm` faqat market / market operatori
 *     so'rovida `created` beradi, «yaratildi» bildirishnomasi kechiktiriladi;
 *  2) `marketConfirmOrders`: market doirasi, holat sharti (shartli UPDATE),
 *     tasdiqda iz + bildirishnoma + qidiruv, bekorda o'chirish + qidiruvdan
 *     olib tashlash, audit;
 *  3) qabul: tasdiqlanmagan buyurtma — aniq sabab bilan rad.
 * Barcha ma'lumot soxta.
 */
import { of } from 'rxjs';
import { Order_status } from '@app/common';
import { OrderLifecycleService } from './order-lifecycle.service';
import { Order } from '../entities/order.entity';

type Row = Record<string, unknown>;
type Svc = OrderLifecycleService & Record<string, any>;

const HQ_ID = '1';
const MARKET = { id: '501', roles: ['market'] };
const MARKET_OPERATOR = { id: '77', roles: ['market_operator'] };
const REGISTRATOR = { id: '301', roles: ['registrator'] };

const DTO = {
  market_id: '501',
  customer_id: '801',
  total_price: 150000,
  district_id: '12',
  region_id: '3',
  items: [{ product_id: '41', quantity: 1 }],
};

// ───────────────────────── yaratish ─────────────────────────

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
  const createTrackingEvent = jest.fn().mockResolvedValue(undefined);
  const s = Object.create(OrderLifecycleService.prototype) as Svc;
  Object.assign(s, {
    dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
    branchClient: { send: jest.fn(() => of({ data: null })) },
    lookup: { getHqBranchId: jest.fn().mockResolvedValue(HQ_ID) },
    custody: {
      createTrackingEvent,
      createCustodyEvent: jest.fn().mockResolvedValue(undefined),
      toTrackingRole: jest.fn(() => 'market'),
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
  const tracking = (): Row => {
    expect(createTrackingEvent).toHaveBeenCalledTimes(1);
    return createTrackingEvent.mock.calls[0][0] as Row;
  };
  return { s, createdRow, tracking };
}

describe('lifecycle.create — market tasdig‘ini kutish (`created`)', () => {
  it('⭐ market + awaitMarketConfirm → `created`, «yaratildi» bildirishnomasi kechiktiriladi', async () => {
    const h = makeCreateHarness();
    await h.s.create(DTO, MARKET, { awaitMarketConfirm: true });
    expect(h.createdRow().status).toBe(Order_status.CREATED);
    expect(h.tracking()).toMatchObject({
      to_status: Order_status.CREATED,
      skip_notification: true,
    });
  });

  it('⭐ market operatori + awaitMarketConfirm → `created`', async () => {
    const h = makeCreateHarness();
    await h.s.create(DTO, MARKET_OPERATOR, { awaitMarketConfirm: true });
    expect(h.createdRow().status).toBe(Order_status.CREATED);
  });

  it('bayroqsiz — avvalgidek `new`, bildirishnoma o‘chirilmaydi', async () => {
    const h = makeCreateHarness();
    await h.s.create(DTO, MARKET);
    expect(h.createdRow().status).toBe(Order_status.NEW);
    expect(h.tracking().skip_notification).toBeUndefined();
  });

  it('Elchi xodimi (registrator) bayroq yuborsa ham — `new` (e’tiborsiz)', async () => {
    const h = makeCreateHarness();
    await h.s.create(DTO, REGISTRATOR, { awaitMarketConfirm: true });
    expect(h.createdRow().status).toBe(Order_status.NEW);
    expect(h.tracking().skip_notification).toBeUndefined();
  });
});

// ───────────────────────── tasdiqlash / bekor qilish ─────────────────────────

function makeConfirmHarness(orders: Record<string, Partial<Order>>) {
  const rows = new Map(
    Object.entries(orders).map(([id, row]) => [
      id,
      { id, isDeleted: false, ...row },
    ]),
  );
  const sql: string[] = [];
  const tx = {
    query: jest.fn((text: string, params: unknown[]) => {
      sql.push(text);
      const row = rows.get(String(params[0]));
      // Shartli UPDATE: faqat hali `created` va o'chirilmagan bo'lsa.
      if (!row || row.status !== Order_status.CREATED || row.isDeleted) {
        return Promise.resolve([[], 0]);
      }
      if (/SET "status" = 'new'/.test(text)) row.status = Order_status.NEW;
      if (/SET "is_deleted" = true/.test(text)) row.isDeleted = true;
      return Promise.resolve([[{ id: row.id }], 1]);
    }),
    getRepository: jest.fn(() => ({})),
  };
  const createTrackingEvent = jest.fn().mockResolvedValue(undefined);
  const onStatusChange = jest.fn().mockResolvedValue(undefined);
  const syncOrderToSearch = jest.fn().mockResolvedValue(undefined);
  const removeOrderFromSearch = jest.fn().mockResolvedValue(undefined);
  const onOrderRemoved = jest.fn().mockResolvedValue(undefined);
  const log = jest.fn().mockResolvedValue(undefined);
  const findOne = jest.fn(({ where }: { where: { id: string } }) => {
    const row = rows.get(where.id);
    return Promise.resolve(row ? { ...row } : null);
  });
  const s = Object.create(OrderLifecycleService.prototype) as Svc;
  Object.assign(s, {
    orderRepo: { findOne },
    dataSource: {
      transaction: jest.fn((work: (m: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    },
    custody: {
      createTrackingEvent,
      toTrackingRole: jest.fn(() => 'market'),
      auditActor: jest.fn(() => ({ user_id: '501' })),
    },
    orderNotifications: { onStatusChange },
    orderWarehouse: { onOrderRemoved },
    syncOrderToSearch,
    removeOrderFromSearch,
    activityLog: { log },
  });
  return {
    s,
    rows,
    sql,
    findOne,
    createTrackingEvent,
    onStatusChange,
    syncOrderToSearch,
    removeOrderFromSearch,
    onOrderRemoved,
    log,
  };
}

const confirm = (
  s: Svc,
  order_ids: string[],
  decision: 'confirm' | 'cancel' = 'confirm',
  market_ids = ['501'],
) =>
  s.marketConfirmOrders({
    order_ids,
    decision,
    market_ids,
    requester: MARKET,
  }) as Promise<{
    data: { results: Array<Record<string, unknown>> };
    message: string;
  }>;

describe('marketConfirmOrders', () => {
  it('⭐ tasdiq: `created → new`, iz (market_confirmed), «yaratildi» bildirishnomasi, qidiruv, audit', async () => {
    const h = makeConfirmHarness({
      '81': { status: Order_status.CREATED, market_id: '501' },
    });
    const res = await confirm(h.s, ['81']);

    expect(res.data.results).toEqual([
      { order_id: '81', ok: true, status: Order_status.NEW },
    ]);
    expect(res.message).toBe('1 ta buyurtma tasdiqlandi');
    expect(h.rows.get('81')!.status).toBe(Order_status.NEW);
    expect(h.createTrackingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: '81',
        from_status: Order_status.CREATED,
        to_status: Order_status.NEW,
        action: 'market_confirmed',
      }),
      expect.anything(),
    );
    expect(h.onStatusChange).toHaveBeenCalledWith(
      { order_id: '81', from_status: null, to_status: Order_status.NEW },
      expect.anything(),
    );
    expect(h.syncOrderToSearch).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { market_confirm: 'confirm' } }),
    );
  });

  it('⭐ bekor: o‘chiriladi, qidiruvdan olinadi; tasdiq izi va bildirishnoma YO‘Q', async () => {
    const h = makeConfirmHarness({
      '81': { status: Order_status.CREATED, market_id: '501' },
    });
    const res = await confirm(h.s, ['81'], 'cancel');

    expect(res.data.results[0]).toMatchObject({ order_id: '81', ok: true });
    expect(res.message).toBe('1 ta buyurtma bekor qilindi');
    expect(h.rows.get('81')!.isDeleted).toBe(true);
    expect(h.removeOrderFromSearch).toHaveBeenCalledWith(
      '81',
      expect.anything(),
    );
    expect(h.onOrderRemoved).toHaveBeenCalledTimes(1);
    expect(h.createTrackingEvent).not.toHaveBeenCalled();
    expect(h.onStatusChange).not.toHaveBeenCalled();
  });

  it('⭐ boshqa marketning buyurtmasi — `not_found`, hech narsa yozilmaydi', async () => {
    const h = makeConfirmHarness({
      '81': { status: Order_status.CREATED, market_id: '999' },
    });
    const res = await confirm(h.s, ['81']);

    expect(res.data.results).toEqual([
      { order_id: '81', ok: false, code: 'not_found' },
    ]);
    expect(h.sql).toHaveLength(0);
    expect(h.rows.get('81')!.status).toBe(Order_status.CREATED);
  });

  it('⭐ allaqachon tasdiqlangan — `not_pending` (holat bilan), ikkinchi marta yozilmaydi', async () => {
    const h = makeConfirmHarness({
      '81': { status: Order_status.NEW, market_id: '501' },
    });
    const res = await confirm(h.s, ['81'], 'cancel');

    expect(res.data.results).toEqual([
      {
        order_id: '81',
        ok: false,
        code: 'not_pending',
        status: Order_status.NEW,
      },
    ]);
    expect(h.sql).toHaveLength(0);
    expect(h.rows.get('81')!.isDeleted).toBe(false);
  });

  it('poyga: o‘qishdan keyin boshqa joyda tasdiqlandi — shartli UPDATE 0 qator → `not_pending`', async () => {
    const h = makeConfirmHarness({
      '81': { status: Order_status.CREATED, market_id: '501' },
    });
    // Guruh va kabinet bir vaqtda: o'qilgandan keyin holat o'zgardi.
    h.findOne.mockImplementationOnce(({ where }: { where: { id: string } }) => {
      const row = { ...h.rows.get(where.id)! };
      h.rows.get(where.id)!.status = Order_status.NEW;
      return Promise.resolve(row);
    });
    const res = await confirm(h.s, ['81']);

    expect(res.data.results).toEqual([
      {
        order_id: '81',
        ok: false,
        code: 'not_pending',
        status: Order_status.NEW,
      },
    ]);
    expect(h.createTrackingEvent).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  it('bir nechta: har biriga alohida natija; takror id bir marta', async () => {
    const h = makeConfirmHarness({
      '81': { status: Order_status.CREATED, market_id: '501' },
      '82': { status: Order_status.CREATED, market_id: '777' },
      '83': { status: Order_status.CREATED, market_id: '777' },
    });
    const res = await confirm(h.s, ['81', '82', '81', '404'], 'confirm', [
      '501',
      '777',
    ]);

    expect(res.data.results.map((r) => [r.order_id, r.ok, r.code])).toEqual([
      ['81', true, undefined],
      ['82', true, undefined],
      ['404', false, 'not_found'],
    ]);
    expect(res.message).toBe('2 ta buyurtma tasdiqlandi');
    expect(h.rows.get('83')!.status).toBe(Order_status.CREATED);
  });

  it('market doirasi bo‘sh — 403; id yo‘q yoki 100 dan ko‘p — 400', async () => {
    const h = makeConfirmHarness({});
    await expect(confirm(h.s, ['81'], 'confirm', [])).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 403 }) as unknown,
    });
    await expect(confirm(h.s, ['abc'])).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 400 }) as unknown,
    });
    const many = Array.from({ length: 101 }, (_v, i) => String(i + 1));
    await expect(confirm(h.s, many)).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 400 }) as unknown,
    });
  });
});
