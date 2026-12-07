/**
 * SAYTLARGA STATUS YUBORISH QOIDALARI (Integratsiyalar qayta dizayni,
 * 2026-12-03). Ega qarorlari:
 *
 *  - status faqat Elchi → sayt; yuboriladi: sotildi, bekor (bir marta),
 *    qaytarildi, kutilmoqda. «To'landi» saytga yuborilmaydi;
 *  - har sayt o'z qiymatini (so'z yoki raqam) qo'lda moslaydi, Beepost'dagidek;
 *  - hammasi Beepost hujjatiga mos (`DEFAULT_STATUS_MAPPING`,
 *    `include_order_id_in_body`, `/qrorder/find`).
 *
 * Harness `integration-service.marketplace-status-sync.spec.ts` bilan bir
 * uslub: prototipdan servis, repo'lar xotirada.
 */
import { IntegrationServiceService } from './integration-service.service';

type Row = Record<string, any>;

const SITE: Row = {
  id: '7',
  slug: 'adosh',
  name: 'Adosh',
  isDeleted: false,
  is_active: true,
  api_url: 'https://adosh.uz/api',
  status_mapping: {
    sold: 'completed',
    canceled: 'cancelled',
    rollback: 'returned',
    waiting: 'pending',
  },
  status_sync_config: {
    external_update: { endpoint: '/orders/{id}/status', method: 'PUT' },
  },
};

function makeService(over: Row = {}, lastQueueRow: Row | null = null) {
  const integration: Row = { ...SITE, ...over };
  const svc = Object.create(IntegrationServiceService.prototype) as Row;
  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  svc.tokenCache = new Map();
  svc.integrationRepo = {
    findOne: jest.fn(() => Promise.resolve(integration)),
    save: jest.fn((row: Row) => Promise.resolve(row)),
  };
  svc.syncQueueRepo = {
    findOne: jest.fn(() => Promise.resolve(lastQueueRow)),
    find: jest.fn(() => Promise.resolve([])),
    findAndCount: jest.fn(() => Promise.resolve([[], 0])),
    count: jest.fn(() => Promise.resolve(0)),
    create: jest.fn((row: Row) => row),
    save: jest.fn((row: Row) => Promise.resolve({ id: 'q-new', ...row })),
  };
  svc.activityLog = { log: jest.fn().mockResolvedValue(undefined) };
  svc.processPendingSyncQueue = jest.fn().mockResolvedValue(undefined);
  svc.executeExternalRequest = jest
    .fn()
    .mockResolvedValue({ data: { raw: { success: true } } });
  return { svc, integration };
}

const resolve = (svc: Row, integration: Row, action: string, status?: string) =>
  svc.resolveExternalStatus(integration, action, status);

describe('saytdagi status qiymati (Beepost tartibi)', () => {
  it("⭐ qaytarish «returned» bo'lib ketadi — `waiting` kaliti uni bosib ketmaydi", () => {
    const { svc, integration } = makeService();
    // Qaytarishda buyurtma `waiting` ga o'tadi; ilgari `waiting` kaliti
    // birinchi topilib sayt «pending» olardi.
    expect(resolve(svc, integration, 'rollback', 'waiting')).toBe('returned');
    expect(resolve(svc, integration, 'waiting', 'waiting')).toBe('pending');
  });

  it('eski (holat kodli) xarita avvalgidek ishlaydi: bekor → `cancelled` kaliti', () => {
    const { svc, integration } = makeService({
      status_mapping: { sold: '12', cancelled: '7', waiting: '1' },
    });
    expect(resolve(svc, integration, 'canceled', 'cancelled')).toBe('7');
    expect(resolve(svc, integration, 'sold', 'sold')).toBe('12');
    expect(resolve(svc, integration, 'rollback', 'waiting')).toBe('1');
  });

  it('xaritasiz sayt — Beepost standart qiymatlari', () => {
    const { svc, integration } = makeService({ status_mapping: null });
    expect(resolve(svc, integration, 'sold', 'sold')).toBe('completed');
    expect(resolve(svc, integration, 'canceled', 'returned_to_market')).toBe(
      'cancelled',
    );
    expect(resolve(svc, integration, 'rollback', 'waiting')).toBe('returned');
    expect(resolve(svc, integration, 'waiting', 'waiting_customer')).toBe(
      'pending',
    );
  });

  it('raqamli qiymat ham saqlanadi (Alion: 12 / 7 / 1)', () => {
    const { svc, integration } = makeService({
      status_mapping: { sold: 12, canceled: 7, waiting: 1, rollback: 1 },
    });
    expect(resolve(svc, integration, 'sold')).toBe('12');
    expect(resolve(svc, integration, 'canceled')).toBe('7');
  });
});

describe("navbatga qo'ymaslik sabablari", () => {
  const reason = (svc: Row, integration: Row, action: string) =>
    svc.syncSkipReason(integration, action, '501');

  it("status yuborish o'chiq — navbatga hech narsa yozilmaydi", async () => {
    const { svc, integration } = makeService({
      status_sync_config: {
        enabled: false,
        external_update: { endpoint: '/orders/{id}/status' },
      },
    });
    await expect(reason(svc, integration, 'sold')).resolves.toBe('disabled');
  });

  it("status yo'li yo'q — xato qator yig'ilmaydi", async () => {
    const { svc, integration } = makeService({ status_sync_config: {} });
    await expect(reason(svc, integration, 'sold')).resolves.toBe('no_endpoint');
  });

  it("⭐ «To'landi» saytga yuborilmaydi (ega qarori)", async () => {
    const { svc, integration } = makeService();
    await expect(reason(svc, integration, 'paid')).resolves.toBe('not_sent');
  });

  it("operator o'chirgan status yuborilmaydi", async () => {
    const { svc, integration } = makeService({
      status_sync_config: {
        skip_actions: ['waiting'],
        external_update: { endpoint: '/orders/{id}/status' },
      },
    });
    await expect(reason(svc, integration, 'waiting')).resolves.toBe(
      'action_off',
    );
    await expect(reason(svc, integration, 'sold')).resolves.toBeNull();
  });

  it('⭐ bekor bir marta: pochtaga va marketga qaytishi qayta yuborilmaydi', async () => {
    const { svc, integration } = makeService({}, { action: 'canceled' });
    await expect(reason(svc, integration, 'canceled')).resolves.toBe(
      'duplicate',
    );
  });

  it('qaytarishdan keyingi yangi bekor YUBORILADI', async () => {
    const { svc, integration } = makeService({}, { action: 'rollback' });
    await expect(reason(svc, integration, 'canceled')).resolves.toBeNull();
  });

  it("enqueueSync o'tkazib yuborganda qator yaratilmaydi", async () => {
    const { svc } = makeService();
    const res = await svc.enqueueSync({
      order_id: '501',
      external_order_id: '104233',
      operator: 'external_adosh',
      action: 'paid',
      old_status: 'sold',
      new_status: 'paid',
    });
    expect(res.data).toEqual({ skipped: true, reason: 'not_sent' });
    expect(svc.syncQueueRepo.save).not.toHaveBeenCalled();
  });
});

/**
 * «MARKETGA TOPSHIRILDI» (2026-12-07). Prod: Alion buyurtmasi 8655 (Alion'da
 * 43396) bekor → 7 yuborildi, 12:08 da marketga topshirildi — 8 ketmadi:
 * order-service `canceled` yuboradi va u takror deb tashlandi. Xaritalar
 * prod'dagidek.
 */
describe('«Marketga topshirildi» — alohida status (Alion 8)', () => {
  const LEGACY = {
    sold: '12',
    paid: '12',
    cancelled: '7',
    'cancelled (sent)': '7',
    waiting: '1',
    closed: '8',
  };
  const ALION = {
    slug: 'alion',
    status_mapping: { ...LEGACY, returned_to_market: '8' },
    status_sync_config: {
      external_update: { endpoint: '/orderstatus/update', method: 'POST' },
    },
  };
  const LIDERSHOP = {
    ...ALION,
    slug: 'lidershop',
    status_mapping: { ...LEGACY, closed: '7', returned_to_market: '7' },
  };
  const CANCEL_SENT = {
    action: 'canceled',
    external_status: '7',
    status: 'completed',
  };
  const handover = (svc: Row) =>
    svc.enqueueSync({
      order_id: '8655',
      external_order_id: '43396',
      operator: 'external_alion',
      action: 'canceled',
      old_status: 'cancelled',
      new_status: 'returned_to_market',
    });

  it('⭐ bekordan keyin marketga topshirish — saytga 8 ketadi', async () => {
    const { svc } = makeService(ALION, CANCEL_SENT);
    const res = await handover(svc);
    expect(res.data).not.toMatchObject({ skipped: true });
    expect(svc.syncQueueRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'returned_to_market',
        external_status: '8',
        new_status: 'returned_to_market',
        external_order_id: '43396',
      }),
    );
    expect(svc.processPendingSyncQueue).toHaveBeenCalled();
  });

  it('qiymati bekor bilan bir xil sayt (Lidershop, Inhayat: 7) — ikkinchi 7 ketmaydi', async () => {
    const { svc } = makeService(LIDERSHOP, CANCEL_SENT);
    const res = await handover(svc);
    expect(res.data).toEqual({ skipped: true, reason: 'duplicate' });
    expect(svc.syncQueueRepo.save).not.toHaveBeenCalled();
  });

  it("xaritada `returned_to_market` yo'q (Beepost shakli) — avvalgidek bitta bekor", async () => {
    const { svc } = makeService(
      {},
      { action: 'canceled', external_status: 'cancelled' },
    );
    const res = await handover(svc);
    expect(res.data).toEqual({ skipped: true, reason: 'duplicate' });
    expect(svc.syncQueueRepo.save).not.toHaveBeenCalled();
  });

  it('ikkinchi topshirish — takror, qayta yuborilmaydi', async () => {
    const { svc } = makeService(ALION, {
      action: 'returned_to_market',
      external_status: '8',
    });
    const res = await handover(svc);
    expect(res.data).toEqual({ skipped: true, reason: 'duplicate' });
  });

  it("bekor hali yuborilmagan bo'lsa ham topshirish 8 bilan ketadi", async () => {
    const { svc } = makeService(ALION, null);
    await handover(svc);
    expect(svc.syncQueueRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'returned_to_market',
        external_status: '8',
      }),
    );
  });

  it("oddiy bekor o'zgarmaydi — Alion 7 oladi", async () => {
    const { svc } = makeService(ALION, null);
    await svc.enqueueSync({
      order_id: '8655',
      external_order_id: '43396',
      operator: 'external_alion',
      action: 'canceled',
      old_status: 'waiting',
      new_status: 'cancelled',
    });
    expect(svc.syncQueueRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'canceled', external_status: '7' }),
    );
  });

  it("operator «Marketga topshirildi»ni o'chirsa — yuborilmaydi", async () => {
    const { svc } = makeService(
      {
        ...ALION,
        status_sync_config: {
          ...ALION.status_sync_config,
          skip_actions: ['returned_to_market'],
        },
      },
      CANCEL_SENT,
    );
    const res = await handover(svc);
    expect(res.data).toEqual({ skipped: true, reason: 'action_off' });
  });
});

describe("so'rov tanasi (Beepost `include_order_id_in_body`)", () => {
  const build = (svc: Row, integration: Row) =>
    svc.buildStatusUpdateRequest(integration, {
      endpoint: '/orders/{id}/status',
      action: 'sold',
      external_order_id: '104233',
      external_status: 'completed',
      payload: {},
    });

  it('sukut — ID tanada ham (Courier API `{ order_id, status }`)', () => {
    const { svc, integration } = makeService();
    const req = build(svc, integration);
    expect(req.endpoint).toBe('/orders/104233/status');
    expect(req.method).toBe('PUT');
    expect(req.body).toEqual({ order_id: 104233, status: 'completed' });
  });

  it("o'chirilsa — faqat `{ status }`, ID yo'lda (Beepost asosiy varianti)", () => {
    const { svc, integration } = makeService({
      status_sync_config: {
        external_update: {
          endpoint: '/orders/{id}/status',
          method: 'PUT',
          include_order_id_in_body: false,
        },
      },
    });
    expect(build(svc, integration).body).toEqual({ status: 'completed' });
  });
});

describe("sozlamani saqlash boshqa qismni o'chirmaydi", () => {
  it("⭐ faqat status yo'li saqlansa QR qidiruv va token sozlamasi qoladi", () => {
    const { svc } = makeService();
    const merged = svc.mergeSyncConfig(
      {
        auth: { token_path: 'access_token' },
        external_search: { endpoint: '/v2/qr', response_path: 'data' },
        external_update: { endpoint: '/old', order_id_field: 'id' },
      },
      {
        external_update: { endpoint: '/orders/{id}/status', method: 'PUT' },
        enabled: true,
      },
    );
    expect(merged).toEqual({
      auth: { token_path: 'access_token' },
      external_search: { endpoint: '/v2/qr', response_path: 'data' },
      external_update: {
        endpoint: '/orders/{id}/status',
        method: 'PUT',
        order_id_field: 'id',
      },
      enabled: true,
    });
  });

  it("`null` qismni o'chiradi", () => {
    const { svc } = makeService();
    expect(
      svc.mergeSyncConfig(
        { external_search: { endpoint: '/x' } },
        { external_search: null },
      ),
    ).toEqual({});
  });
});

describe('mijoz bergan endpoint faqat ulanish hostiga', () => {
  it("nisbiy yo'l va o'z hosti — ruxsat", () => {
    const { svc, integration } = makeService();
    expect(() =>
      svc.assertIntegrationHostEndpoint(integration, '/qrorder/find'),
    ).not.toThrow();
    expect(() =>
      svc.assertIntegrationHostEndpoint(
        integration,
        'https://adosh.uz/api/qrorder/find',
      ),
    ).not.toThrow();
  });

  it('⭐ begona host — rad etiladi (sayt kaliti boshqa serverga ketmaydi)', () => {
    const { svc, integration } = makeService();
    expect(() =>
      svc.assertIntegrationHostEndpoint(
        integration,
        'https://evil.example/collect',
      ),
    ).toThrow();
  });

  it("QR qidiruv standart yo'li — /qrorder/find", () => {
    const { svc, integration } = makeService();
    expect(svc.defaultQrSearchEndpoint(integration)).toBe('/qrorder/find');
    expect(
      svc.defaultQrSearchEndpoint({
        ...integration,
        api_url: 'https://a.uz/qrorder/find',
      }),
    ).toBe('https://a.uz/qrorder/find');
  });
});

describe('sayt javobini ochish (scan-intake)', () => {
  const unwrap = (value: unknown) =>
    (
      Object.create(IntegrationServiceService.prototype) as Row
    ).unwrapSiteOrderResponse(value);

  it("⭐ successRes qobig'i + Courier API `{ success, msg, data }`", () => {
    const order = { id: 43296, phone: '998901234567' };
    expect(
      unwrap({
        statusCode: 200,
        data: {
          integration: {},
          request: {},
          raw: {},
          data: { success: true, msg: 'ok', data: order },
        },
      }),
    ).toEqual(order);
  });

  it('`success:false` — topilmadi', () => {
    expect(
      unwrap({
        data: {
          integration: {},
          request: {},
          raw: {},
          data: { success: false, msg: "yo'q" },
        },
      }),
    ).toBeNull();
  });

  it("massiv javob o'zgarmaydi", () => {
    const list = [{ id: 1 }, { id: 2 }];
    expect(
      unwrap({ data: { integration: {}, request: {}, raw: {}, data: list } }),
    ).toEqual(list);
  });
});

describe('status sinovi va «Status yuborish» tabi', () => {
  it('sinov «Kutilmoqda»ni yuboradi va nima ketganini qaytaradi', async () => {
    const { svc } = makeService();
    const res = await svc.testStatusUpdate({
      integration_id: '7',
      external_order_id: '104233',
    });
    expect(res.data.ok).toBe(true);
    expect(res.data.request).toEqual({
      method: 'PUT',
      endpoint: '/orders/104233/status',
      body: { order_id: 104233, status: 'pending' },
    });
  });

  it("sayt `success:false` qaytarsa — sinov yiqiladi, sabab ko'rinadi", async () => {
    const { svc } = makeService();
    svc.executeExternalRequest.mockResolvedValue({
      data: { raw: { success: false, status: 400, msg: "noto'g'ri status" } },
    });
    const res = await svc.testStatusUpdate({
      integration_id: '7',
      external_order_id: '104233',
    });
    expect(res.data.ok).toBe(false);
    expect(res.data.error).toContain("noto'g'ri status");
  });

  it("hodisalar ro'yxati: filtr va sanoqlar", async () => {
    const { svc } = makeService();
    svc.syncQueueRepo.findAndCount.mockResolvedValue([
      [
        {
          id: 3,
          order_id: '501',
          action: 'sold',
          status: 'permanently_failed',
          attempts: 4,
        },
      ],
      1,
    ]);
    svc.syncQueueRepo.count
      .mockResolvedValueOnce(118)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(3);
    const res = await svc.listSyncEvents({
      integration_id: '7',
      status: 'failed',
    });
    expect(res.data.counts).toEqual({
      all: 124,
      delivered: 118,
      failed: 3,
      queued: 3,
      // «Yuborilmagan eski» sanog'i — bu harness'da order-service yo'q.
      never_sent: null,
    });
    expect(res.data.items[0]).toMatchObject({
      id: '3',
      action: 'sold',
      attempts: 4,
    });
    const where = svc.syncQueueRepo.findAndCount.mock.calls[0][0].where;
    expect(where.status.value).toEqual(['failed', 'permanently_failed']);
  });

  it('tanlanganlarni qayta yuborish — faqat shu saytning yiqilganlari', async () => {
    const { svc } = makeService();
    svc.restartSyncAttempts = jest.fn();
    svc.syncQueueRepo.find.mockResolvedValue([{ id: '3' }, { id: '4' }]);
    const res = await svc.retrySyncQueueMany({
      integration_id: '7',
      queue_ids: ['3', '4', '4', '99'],
    });
    expect(res.data).toEqual({ requeued: 2, skipped: 1 });
    expect(svc.restartSyncAttempts).toHaveBeenCalledTimes(2);
    expect(svc.processPendingSyncQueue).toHaveBeenCalledWith(2, '7');
  });
});
