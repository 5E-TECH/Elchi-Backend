/**
 * SAYT «YUBORILMAGAN ESKI BUYURTMALAR» (dizayn `site-sync`, Beepost «Eski
 * buyurtmalar»): navbatda umuman yozuvi yo'q yakuniy buyurtmalar ro'yxati va
 * ularni navbatga qo'yish; «Olingan buyurtmalar» ro'yxati.
 *
 * Harness `integration-service.site-status-rules.spec.ts` uslubida:
 * prototipdan servis, repo'lar va order-service xotirada.
 */
import { of } from 'rxjs';
import { RpcException } from '@nestjs/microservices';
import { IntegrationServiceService } from './integration-service.service';

type Row = Record<string, any>;

const SITE: Row = {
  id: '7',
  slug: 'lidershop',
  name: 'Lidershop',
  isDeleted: false,
  is_active: true,
  status_mapping: { sold: 'completed', canceled: 'cancelled' },
  status_sync_config: {
    external_update: { endpoint: '/orders/{id}/status', method: 'PUT' },
  },
};

const ORDERS = [
  {
    order_id: '101',
    order_number: 'EL-100101',
    external_id: 'LS-1',
    status: 'paid',
    action: 'sold',
    updated_at: '2026-12-01T10:00:00.000Z',
  },
  {
    order_id: '102',
    order_number: 'EL-100102',
    external_id: 'LS-2',
    status: 'cancelled (sent)',
    action: 'canceled',
    updated_at: '2026-12-01T11:00:00.000Z',
  },
];

function makeService(
  opts: {
    over?: Row;
    synced?: string[];
    orders?: Row[];
    total?: number;
    fresh?: Row[];
    locked?: boolean;
    orderDown?: boolean;
    queueRows?: Row[];
  } = {},
) {
  const integration: Row = { ...SITE, ...(opts.over ?? {}) };
  const svc = Object.create(IntegrationServiceService.prototype) as Row;
  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const syncedQb: Row = {};
  for (const name of ['select', 'where', 'andWhere']) {
    syncedQb[name] = jest.fn(() => syncedQb);
  }
  syncedQb.getRawMany = jest
    .fn()
    .mockResolvedValue((opts.synced ?? []).map((id) => ({ order_id: id })));
  const queryRunner = {
    connect: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    query: jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('pg_try_advisory_lock')
          ? [{ acquired: opts.locked !== false }]
          : [],
      ),
    ),
  };
  const saved: Row[] = [];
  svc.integrationRepo = {
    findOne: jest.fn(() => Promise.resolve(integration)),
  };
  svc.syncQueueRepo = {
    createQueryBuilder: jest.fn(() => syncedQb),
    find: jest.fn((args: Row) =>
      Promise.resolve(
        args?.select ? (opts.fresh ?? []) : (opts.queueRows ?? []),
      ),
    ),
    findAndCount: jest.fn(() => Promise.resolve([[], 0])),
    count: jest.fn(() => Promise.resolve(0)),
    create: jest.fn((row: Row) => row),
    save: jest.fn((rows: Row[]) => {
      saved.push(...rows);
      return Promise.resolve(rows);
    }),
    manager: { connection: { createQueryRunner: () => queryRunner } },
  };
  svc.activityLog = { log: jest.fn().mockResolvedValue(undefined) };
  const send = jest.fn((_pattern: Row, payload: Row) => {
    if (opts.orderDown) return of(null);
    if (_pattern.cmd === 'order.external.orders') {
      return of({
        data: { total: opts.total ?? 1, items: opts.orders ?? [] },
      });
    }
    const items = (opts.orders ?? ORDERS).filter(
      (row) => !(payload.exclude_ids ?? []).includes(row.order_id),
    );
    return of({
      data: { total: opts.total ?? items.length, items },
    });
  });
  svc.orderClient = { send };
  return { svc, integration, send, saved, queryRunner };
}

const rpcError = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Row;
  }
  throw new Error('xato kutilgan edi');
};

describe('listNeverSentSync — «Yuborilmagan eski» ro`yxati', () => {
  it('⭐ navbatdagi buyurtmalar chiqariladi, saytga nima ketishi yoziladi', async () => {
    const { svc, send } = makeService({ synced: ['55', '56'] });
    const res = await svc.listNeverSentSync({ integration_id: '7', limit: 10 });
    expect(send).toHaveBeenCalledWith(
      { cmd: 'order.external.unsynced_terminal' },
      expect.objectContaining({
        slug: 'lidershop',
        exclude_ids: ['55', '56'],
        page: 1,
        limit: 10,
      }),
    );
    expect(res.data.total).toBe(2);
    expect(res.data.blocked_reason).toBeNull();
    expect(res.data.items).toEqual([
      {
        order_id: '101',
        order_number: 'EL-100101',
        external_order_id: 'LS-1',
        status: 'paid',
        // «To'landi» saytga ketmaydi — to'langan buyurtma «sotildi» bo'lib ketadi.
        action: 'sold',
        external_status: 'completed',
        updated_at: '2026-12-01T10:00:00.000Z',
        would_send: true,
        skip_reason: null,
      },
      expect.objectContaining({
        order_id: '102',
        action: 'canceled',
        external_status: 'cancelled',
        would_send: true,
      }),
    ]);
  });

  it('operator o`chirgan hodisa — would_send=false, action_off', async () => {
    const { svc } = makeService({
      over: {
        status_sync_config: {
          ...SITE.status_sync_config,
          skip_actions: ['canceled'],
        },
      },
    });
    const res = await svc.listNeverSentSync({ integration_id: '7' });
    expect(
      res.data.items.map((r: Row) => [r.order_id, r.would_send, r.skip_reason]),
    ).toEqual([
      ['101', true, null],
      ['102', false, 'action_off'],
    ]);
  });

  it('status yuborish o`chiq — blocked_reason, hamma qator yuborilmaydi', async () => {
    const { svc } = makeService({
      over: {
        status_sync_config: { ...SITE.status_sync_config, enabled: false },
      },
    });
    const res = await svc.listNeverSentSync({ integration_id: '7' });
    expect(res.data.blocked_reason).toBe('disabled');
    expect(res.data.items.every((r: Row) => r.would_send === false)).toBe(true);
  });

  it('order-service javob bermasa — 503 (bo`sh ro`yxat EMAS)', async () => {
    const { svc } = makeService({ orderDown: true });
    const err = await rpcError(svc.listNeverSentSync({ integration_id: '7' }));
    expect(err.statusCode).toBe(503);
  });
});

describe('enqueueNeverSentSync — «N tasini navbatga qo`shish»', () => {
  it('⭐ jonli oqim bilan bir xil qator, bitta chaqiruvda ≤ 1000', async () => {
    const { svc, saved, send, queryRunner } = makeService();
    const res = await svc.enqueueNeverSentSync({
      integration_id: '7',
      limit: 5000,
      requester: { id: '1', roles: ['superadmin'] },
    });
    expect(send).toHaveBeenCalledWith(
      { cmd: 'order.external.unsynced_terminal' },
      expect.objectContaining({ all: true, max: 1000 }),
    );
    expect(res.data).toEqual({
      queued: 2,
      skipped: { action_off: 0, no_stage: 0, already_queued: 0 },
      remaining: 0,
      limit: 1000,
    });
    expect(saved).toEqual([
      expect.objectContaining({
        order_id: '101',
        integration_id: '7',
        action: 'sold',
        new_status: 'paid',
        external_status: 'completed',
        external_order_id: 'LS-1',
        status: 'pending',
        attempts: 0,
        max_attempts: 4,
        payload: expect.objectContaining({
          external_order_id: 'LS-1',
          external_status: 'completed',
        }),
      }),
      expect.objectContaining({
        order_id: '102',
        action: 'canceled',
        external_status: 'cancelled',
      }),
    ]);
    // Qulf bo'shatildi, ulanish ham qaytdi.
    expect(queryRunner.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_unlock_all()',
    );
    expect(queryRunner.release).toHaveBeenCalled();
    expect(svc.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        new_value: { never_sent_queued: 2 },
        user_id: '1',
      }),
    );
  });

  it('⭐ idempotent: navbatda yozuvi bor buyurtma qayta qo`yilmaydi', async () => {
    // Birinchi bosishdan keyin ikkalasining yozuvi bor.
    const { svc, saved } = makeService({ synced: ['101', '102'] });
    const res = await svc.enqueueNeverSentSync({ integration_id: '7' });
    expect(res.data.queued).toBe(0);
    expect(saved).toEqual([]);
  });

  it('ro`yxatdan keyin jonli hodisa yozilgan buyurtma — already_queued', async () => {
    const { svc, saved } = makeService({
      fresh: [{ id: '900', order_id: '101' }],
    });
    const res = await svc.enqueueNeverSentSync({ integration_id: '7' });
    expect(res.data.queued).toBe(1);
    expect(res.data.skipped.already_queued).toBe(1);
    expect(saved.map((r) => r.order_id)).toEqual(['102']);
  });

  it('skip_actions — o`chirilgan hodisa qo`yilmaydi', async () => {
    const { svc, saved } = makeService({
      over: {
        status_sync_config: {
          ...SITE.status_sync_config,
          skip_actions: ['sold'],
        },
      },
    });
    const res = await svc.enqueueNeverSentSync({ integration_id: '7' });
    expect(res.data.skipped.action_off).toBe(1);
    expect(saved.map((r) => r.order_id)).toEqual(['102']);
  });

  it('chegara: qolganlari `remaining`', async () => {
    const { svc } = makeService({ total: 1500 });
    const res = await svc.enqueueNeverSentSync({ integration_id: '7' });
    expect(res.data.remaining).toBe(1498);
  });

  it.each([
    [
      { status_sync_config: { ...SITE.status_sync_config, enabled: false } },
      'disabled',
    ],
    [{ status_sync_config: { external_update: {} } }, 'no_endpoint'],
    [{ is_active: false }, 'inactive'],
  ])(
    'to`silgan ulanish (%j) — 409 %s, hech narsa yozilmaydi',
    async (over, reason) => {
      const { svc, saved, send } = makeService({ over });
      const err = await rpcError(
        svc.enqueueNeverSentSync({ integration_id: '7' }),
      );
      expect(err.statusCode).toBe(409);
      expect(err.data).toEqual({ reason });
      expect(String(err.message)).toMatch(/\S/);
      expect(saved).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('parallel bosish — qulf band, 409 busy', async () => {
    const { svc, saved, queryRunner } = makeService({ locked: false });
    const err = await rpcError(
      svc.enqueueNeverSentSync({ integration_id: '7' }),
    );
    expect(err.statusCode).toBe(409);
    expect(err.data).toEqual({ reason: 'busy' });
    expect(saved).toEqual([]);
    expect(queryRunner.release).toHaveBeenCalled();
  });
});

describe('listSyncEvents — `never_sent` filtri', () => {
  it('⭐ qatorlar hodisa shaklida, sanoqda never_sent', async () => {
    const { svc } = makeService();
    const res = await svc.listSyncEvents({
      integration_id: '7',
      status: 'never_sent',
    });
    expect(res.data.counts.never_sent).toBe(2);
    expect(res.data.items[0]).toEqual(
      expect.objectContaining({
        id: null,
        order_id: '101',
        status: 'never_sent',
        external_status: 'completed',
        would_send: true,
      }),
    );
  });

  it('boshqa filtrda ham never_sent sanog`i (order-service yo`q — null)', async () => {
    const { svc } = makeService({ orderDown: true });
    const res = await svc.listSyncEvents({ integration_id: '7' });
    expect(res.data.counts).toEqual({
      all: 0,
      delivered: 0,
      failed: 0,
      queued: 0,
      never_sent: null,
    });
  });
});

describe('listSiteOrders — «Olingan buyurtmalar»', () => {
  it('⭐ har qatorga oxirgi navbat hodisasi', async () => {
    const { svc, send } = makeService({
      total: 31,
      orders: [
        {
          order_id: '201',
          order_number: 'EL-100201',
          external_id: 'LS-9',
          status: 'sold',
          total_price: 250000,
          created_at: '2026-12-06T09:00:00.000Z',
        },
        {
          order_id: '202',
          external_id: 'LS-10',
          status: 'waiting',
          total_price: 1,
          created_at: '2026-12-06T08:00:00.000Z',
        },
      ],
      queueRows: [
        {
          id: '9',
          order_id: '201',
          action: 'sold',
          external_status: 'completed',
          status: 'completed',
          attempts: 1,
          max_attempts: 4,
          synced_at: '2026-12-06T09:40:00.000Z',
          createdAt: '2026-12-06T09:39:00.000Z',
        },
        {
          id: '8',
          order_id: '201',
          action: 'waiting',
          status: 'completed',
        },
      ],
    });
    const res = await svc.listSiteOrders({
      integration_id: '7',
      today: 'true',
      limit: 20,
    });
    expect(send).toHaveBeenCalledWith(
      { cmd: 'order.external.orders' },
      { slug: 'lidershop', page: 1, limit: 20, today: true },
    );
    expect(res.data.meta).toEqual({
      page: 1,
      limit: 20,
      total: 31,
      totalPages: 2,
    });
    expect(res.data.items[0].sync).toEqual(
      expect.objectContaining({
        id: '9',
        action: 'sold',
        external_status: 'completed',
        status: 'completed',
      }),
    );
    expect(res.data.items[1].sync).toBeNull();
  });
});
