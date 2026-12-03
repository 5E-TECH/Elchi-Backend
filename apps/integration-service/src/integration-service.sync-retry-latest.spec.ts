/**
 * «YIQILGANLARNI QAYTA URINISH» — HAR BUYURTMANING FAQAT OXIRGI HOLATI
 * (2026-12-03, Integratsiyalar → Marketplace).
 *
 * Prod holati: Alion 127 yiqilgan hodisa / 55 buyurtma, Inhayat 55 / 23;
 * 39 va 19 buyurtmada bir nechta hodisa (6 tagacha). Eski tugma butun tarixni
 * eng eskisidan boshlab, 20 tadan, har biriga BITTA urinish bilan yuborardi
 * (endi bir bosishda 50 ta buyurtma).
 * Bu spec qulflaydi:
 *   - buyurtmadan faqat eng yangi hodisa yuboriladi, qolganlari `superseded`;
 *   - yangiroq holat yetgan / navbatda bo'lsa — eskisi umuman yuborilmaydi;
 *   - urinish hisobi noldan (yiqilsa avtomatik qayta urinadi, darhol
 *     `permanently_failed` EMAS);
 *   - eng uzoq tegilmaganlari birinchi — doimiy yiqiladiganlar to'smaydi;
 *   - jonli oqimda: yangiroq hodisa YETGAN bo'lsa eski qayta urinish ketmaydi.
 */
import { FindOperator } from 'typeorm';
import { IntegrationServiceService } from './integration-service.service';

type Row = Record<string, any>;

const INTEGRATION: Row = {
  id: '2',
  slug: 'inhayat',
  name: 'Inhayat',
  isDeleted: false,
  is_active: true,
  api_url: 'https://api.inhayat.com/api/v1/delivery-point',
  status_mapping: {
    sold: 'completed',
    waiting: 'pending',
    cancelled: 'cancelled',
  },
  status_sync_config: {
    external_update: { endpoint: '/orders/{id}/status', method: 'POST' },
  },
};

const T0 = new Date('2026-12-01T08:00:00Z').getTime();
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

let seq = 0;
function event(over: Row = {}): Row {
  seq += 1;
  const minute = over.minute ?? seq;
  const row: Row = {
    id: String(seq),
    integration_id: '2',
    order_id: '101',
    external_order_id: 'EXT-101',
    action: 'sold',
    old_status: 'waiting',
    new_status: 'sold',
    external_status: '12',
    status: 'permanently_failed',
    attempts: 4,
    retry_count: 3,
    max_attempts: 4,
    payload: {},
    next_retry_at: null,
    last_error: 'HTTP 400: bad status',
    isDeleted: false,
    createdAt: at(minute),
    updatedAt: at(minute + 21),
    ...over,
  };
  delete row.minute;
  return row;
}

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected instanceof FindOperator) {
    const op = expected as FindOperator<unknown>;
    switch (op.type) {
      case 'isNull':
        return actual === null || actual === undefined;
      case 'in':
        return (op.value as unknown[]).map(String).includes(String(actual));
      case 'moreThan':
        return (
          actual instanceof Date &&
          actual.getTime() > (op.value as Date).getTime()
        );
      case 'lessThanOrEqual':
        return (
          actual instanceof Date &&
          actual.getTime() <= (op.value as Date).getTime()
        );
      case 'not':
        return op.child
          ? !matchValue(actual, op.child)
          : !matchValue(actual, op.value);
      default:
        throw new Error(`baholovchida yo'q operator: ${op.type}`);
    }
  }
  return String(actual) === String(expected);
}

const matchWhere = (row: Row, where?: Row | Row[]) =>
  !where ||
  (Array.isArray(where) ? where : [where]).some((branch) =>
    Object.entries(branch).every(([k, v]) => matchValue(row[k], v)),
  );

function makeService(rows: Row[], integration: Row = INTEGRATION) {
  const store = rows;
  let clock = T0 + 10 * 24 * 3600_000;
  const svc = Object.create(IntegrationServiceService.prototype) as Row;
  const queryRunner = {
    connect: jest.fn(),
    release: jest.fn(),
    query: jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('pg_try_advisory_lock') ? [{ acquired: true }] : [],
      ),
    ),
  };
  const manager = {
    connection: { createQueryRunner: jest.fn(() => queryRunner) },
  };
  const sorted = (list: Row[]) =>
    [...list].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  svc.activityLog = { log: jest.fn().mockResolvedValue(undefined) };
  svc.integrationRepo = {
    findOne: jest.fn((opts: { where?: Row }) =>
      Promise.resolve(
        matchWhere(integration, opts?.where) ? integration : null,
      ),
    ),
    find: jest.fn((opts: { where?: Row }) =>
      Promise.resolve(
        matchWhere(integration, opts?.where) ? [integration] : [],
      ),
    ),
    save: jest.fn((row: Row) => Promise.resolve(row)),
  };
  svc.syncQueueRepo = {
    manager,
    find: jest.fn((opts: { where?: Row; take?: number }) =>
      Promise.resolve(
        sorted(store.filter((r) => matchWhere(r, opts?.where))).slice(
          0,
          opts?.take ?? Infinity,
        ),
      ),
    ),
    findOne: jest.fn((opts: { where?: Row | Row[] }) =>
      Promise.resolve(
        sorted(store).find((r) => matchWhere(r, opts?.where)) ?? null,
      ),
    ),
    save: jest.fn((row: Row) => {
      clock += 1000;
      row.updatedAt = new Date(clock);
      return Promise.resolve(row);
    }),
    update: jest.fn((where: Row, patch: Row) => {
      for (const row of store.filter((r) => matchWhere(r, where))) {
        Object.assign(row, patch);
      }
      return Promise.resolve({ affected: 1 });
    }),
  };
  svc.writeSyncHistoryAttempt = jest.fn().mockResolvedValue(undefined);
  svc.notifyAdminsAboutPermanentFailure = jest
    .fn()
    .mockResolvedValue(undefined);
  svc.executeExternalRequest = jest
    .fn()
    .mockResolvedValue({ data: { raw: { ok: true } } });
  return { svc, store };
}

const sentIds = (svc: Row) =>
  svc.executeExternalRequest.mock.calls.map((c: Row[]) => c[0].endpoint);
const byId = (store: Row[], id: string) => store.find((r) => r.id === id)!;

beforeEach(() => {
  seq = 0;
});

describe('qayta urinish — buyurtmaning faqat oxirgi holati', () => {
  it('⭐ bir buyurtmaning 3 ta yiqilgan hodisasidan faqat eng yangisi yuboriladi', async () => {
    const rows = [
      event({ action: 'waiting', new_status: 'waiting' }),
      event({ action: 'sold', new_status: 'sold' }),
      event({ action: 'rollback', new_status: 'waiting' }),
    ];
    const { svc, store } = makeService(rows);

    const res = await svc.retrySyncQueue(undefined, '2');

    expect(svc.executeExternalRequest).toHaveBeenCalledTimes(1);
    expect(svc.executeExternalRequest.mock.calls[0][0].body).toMatchObject({
      status: 'pending',
    });
    expect(byId(store, '3').status).toBe('completed');
    expect(byId(store, '1').status).toBe('superseded');
    expect(byId(store, '2').status).toBe('superseded');
    expect(res.data).toMatchObject({
      retried: 1,
      superseded: 2,
      remaining: 0,
      completed: 1,
    });
  });

  it('⭐ yangiroq holat YETGAN bo`lsa — eski yiqilgani umuman yuborilmaydi', async () => {
    const rows = [
      event({ action: 'sold', new_status: 'sold' }),
      event({
        action: 'rollback',
        new_status: 'waiting',
        status: 'completed',
        last_error: null,
      }),
    ];
    const { svc, store } = makeService(rows);

    await svc.retrySyncQueue(undefined, '2');

    expect(svc.executeExternalRequest).not.toHaveBeenCalled();
    expect(byId(store, '1').status).toBe('superseded');
    expect(byId(store, '2').status).toBe('completed');
  });

  it('yangiroq hodisa NAVBATDA bo`lsa — eskisi superseded, yangisi yuboriladi', async () => {
    const rows = [
      event({ action: 'sold', new_status: 'sold' }),
      event({
        action: 'canceled',
        new_status: 'cancelled',
        status: 'pending',
        attempts: 1,
        next_retry_at: null,
      }),
    ];
    const { svc, store } = makeService(rows);

    await svc.retrySyncQueue(undefined, '2');

    expect(byId(store, '1').status).toBe('superseded');
    expect(svc.executeExternalRequest).toHaveBeenCalledTimes(1);
    expect(svc.executeExternalRequest.mock.calls[0][0].body.status).toBe(
      'cancelled',
    );
  });

  it('har buyurtma alohida: ikki buyurtma — ikki so`rov, har biri o`z ID si bilan', async () => {
    const rows = [
      event({ order_id: '101', external_order_id: 'A' }),
      event({ order_id: '102', external_order_id: 'B' }),
      event({
        order_id: '101',
        external_order_id: 'A',
        action: 'canceled',
        new_status: 'cancelled',
      }),
    ];
    const { svc, store } = makeService(rows);

    await svc.retrySyncQueue(undefined, '2');

    expect(sentIds(svc).sort()).toEqual([
      '/orders/A/status',
      '/orders/B/status',
    ]);
    expect(byId(store, '1').status).toBe('superseded');
  });

  it('⭐ urinish hisobi NOLDAN: yiqilsa avtomatik qayta urinadi, adminga xabar yo`q', async () => {
    const { svc, store } = makeService([event()]);
    svc.executeExternalRequest.mockRejectedValue(new Error('socket hang up'));

    await svc.retrySyncQueue(undefined, '2');

    const row = byId(store, '1');
    expect(row.attempts).toBe(1);
    expect(row.status).toBe('pending');
    expect(row.next_retry_at).toBeInstanceOf(Date);
    expect(svc.notifyAdminsAboutPermanentFailure).not.toHaveBeenCalled();
  });

  it('⭐ bir bosishda 50 ta; eng uzoq tegilmaganlari birinchi — qolgani keyingi bosishda', async () => {
    // 55 buyurtma; updatedAt teskari tartibda — eng yangi yaratilgani eng
    // uzoq tegilmagan.
    const rows = Array.from({ length: 55 }, (_, i) =>
      event({
        order_id: String(200 + i),
        external_order_id: `E${i}`,
        updatedAt: at(1000 - i),
      }),
    );
    const { svc, store } = makeService(rows);

    const first = await svc.retrySyncQueue(undefined, '2');

    expect(first.data).toMatchObject({ retried: 50, remaining: 5 });
    // Eng uzoq tegilmagan (E54..E5) yuborildi, eng yaqinda tegilgan 5 tasi kutadi.
    expect(sentIds(svc)).toContain('/orders/E54/status');
    expect(sentIds(svc)).not.toContain('/orders/E0/status');

    const second = await svc.retrySyncQueue(undefined, '2');

    expect(second.data).toMatchObject({ retried: 5, remaining: 0 });
    expect(store.every((r) => r.status === 'completed')).toBe(true);
  });

  it('qayta yiqilgan qator oxiriga o`tadi — doimiy yiqiladiganlar navbatni to`smaydi', async () => {
    const rows = Array.from({ length: 51 }, (_, i) =>
      event({ order_id: String(300 + i), external_order_id: `F${i}` }),
    );
    const { svc } = makeService(rows);
    // Hammasi yiqiladi va to'rtinchi urinishdan keyin permanently_failed.
    svc.executeExternalRequest.mockRejectedValue(new Error('down'));
    for (const row of rows) row.max_attempts = 1;

    await svc.retrySyncQueue(undefined, '2');
    const firstBatch = new Set(sentIds(svc));
    svc.executeExternalRequest.mockClear();
    await svc.retrySyncQueue(undefined, '2');

    // Ikkinchi bosish avval OLINMAGAN qatorni albatta oladi (partiya ichida
    // yuborish tartibi — yaratilish bo'yicha).
    const missed = rows
      .map((r) => `/orders/${r.external_order_id}/status`)
      .filter((e) => !firstBatch.has(e));
    expect(missed).toHaveLength(1);
    expect(sentIds(svc)).toHaveLength(50);
    expect(sentIds(svc)).toContain(missed[0]);
  });

  it('buyurtmaga bog`lanmagan (create/update/delete) qatorlar alohida qayta yuboriladi', async () => {
    const rows = [
      event({
        order_id: null,
        action: 'update',
        entity_type: 'product',
        entity_id: 'p1',
      }),
      event({
        order_id: null,
        action: 'update',
        entity_type: 'product',
        entity_id: 'p2',
      }),
    ];
    const { svc, store } = makeService(rows);

    await svc.retrySyncQueue(undefined, '2');

    expect(svc.executeExternalRequest).toHaveBeenCalledTimes(2);
    expect(store.every((r) => r.status === 'completed')).toBe(true);
  });

  it('boshqa ulanishning qatorlariga tegilmaydi', async () => {
    const rows = [event(), event({ integration_id: '1' })];
    const { svc, store } = makeService(rows);

    await svc.retrySyncQueue(undefined, '2');

    expect(byId(store, '2').status).toBe('permanently_failed');
  });

  it('bitta qator (queue_id) — urinish hisobi ham noldan', async () => {
    const { svc, store } = makeService([event()]);

    await svc.retrySyncQueue('1', '2');

    expect(byId(store, '1')).toMatchObject({
      status: 'completed',
      attempts: 1,
    });
  });
});

describe('jonli oqim — qo`riqchi', () => {
  it('⭐ eski hodisa qayta urinish kutayotganda yangisi yetgan bo`lsa — yuborilmaydi', async () => {
    const rows = [
      event({
        status: 'pending',
        attempts: 1,
        next_retry_at: at(-1),
      }),
      event({
        action: 'rollback',
        new_status: 'waiting',
        status: 'completed',
      }),
    ];
    const { svc, store } = makeService(rows);

    await svc.processPendingSyncQueue(5, '2');

    expect(svc.executeExternalRequest).not.toHaveBeenCalled();
    expect(svc.writeSyncHistoryAttempt).not.toHaveBeenCalled();
    expect(byId(store, '1')).toMatchObject({
      status: 'superseded',
      attempts: 1, // urinish sarflanmadi
      next_retry_at: null,
    });
  });

  it('yangiroq hodisa hali YETMAGAN bo`lsa — tartib o`zgarmaydi, ikkalasi ham ketadi', async () => {
    const rows = [
      event({ status: 'pending', attempts: 0 }),
      event({
        action: 'canceled',
        new_status: 'cancelled',
        status: 'pending',
        attempts: 0,
      }),
    ];
    const { svc } = makeService(rows);

    const res = await svc.processPendingSyncQueue(5, '2');

    expect(
      svc.executeExternalRequest.mock.calls.map((c: Row[]) => c[0].body.status),
    ).toEqual(['completed', 'cancelled']);
    expect(res.data).toMatchObject({ completed: 2, superseded: 0 });
  });
});
