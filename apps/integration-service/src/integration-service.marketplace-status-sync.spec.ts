/**
 * MARKETPLACE'GA STATUS YUBORISH (Integratsiyalar → Marketplace, 2026-12-03).
 *
 * Prod'da 7 kunda: Lidershop 724/724 yetgan, Inhayat 54/54 va Alion 125/125
 * yiqilgan. Topilgan uchta bizdagi kamchilik shu yerda qulflanadi:
 *
 *   1. `{id}` ENDPOINTDA ALMASHTIRILMASDI. Eski tizim hamkorlarga
 *      `/orders/{id}/status` yo'lini bergan (Inhayat shu bilan ulangan) va
 *      `{id}` o'rniga hamkor buyurtma ID'sini qo'ygan. Yangi tizimda so'rov
 *      tom ma'noda `/orders/{id}/status` ga ketardi.
 *   2. HAMKOR JAVOBI YO'QOLARDI. `RpcException` tafsiloti `getError()` da,
 *      kod esa `error.response` ni o'qirdi — 700+ urinishning birortasida
 *      ham hamkor nima deganini ko'rib bo'lmasdi (Alion: faqat "status 400").
 *   3. TASHQI STATUS NAVBATGA QO'YILGANDA MUZLARDI. Xarita tuzatilgach
 *      "Qayta yuborish" ham eski (noto'g'ri) qiymatni yuborardi.
 *
 * Harness `integration-service.work-mode-switches.spec.ts` bilan bir uslub:
 * prototipdan servis, repo'lar xotirada.
 */
import { RpcException } from '@nestjs/microservices';
import { errorRes } from '../../../libs/common/helpers/response';
import { IntegrationServiceService } from './integration-service.service';

type Row = Record<string, any>;

/** Lidershop / Alion uslubidagi raqamli xarita (prod'dagi bilan bir xil). */
const NUMERIC_MAP = {
  sold: '12',
  paid: '12',
  waiting: '1',
  cancelled: '7',
  'cancelled (sent)': '7',
};

const BASE: Row = {
  id: '2',
  slug: 'inhayat',
  name: 'Inhayat',
  isDeleted: false,
  is_active: true,
  api_url: 'https://api.inhayat.com/api/v1/delivery-point',
  auth_type: 'login',
  status_mapping: NUMERIC_MAP,
  status_sync_config: {
    external_update: { endpoint: '/orders/{id}/status', method: 'POST' },
  },
  total_synced_orders: 0,
};

function queueRow(over: Row = {}): Row {
  return {
    id: 'q1',
    order_id: '101',
    integration_id: '2',
    action: 'sold',
    old_status: 'waiting',
    new_status: 'sold',
    status: 'pending',
    attempts: 0,
    retry_count: 0,
    max_attempts: 4,
    payload: {
      order_id: '101',
      external_order_id: '6b091039ae09f11e70cc7c97',
      external_status: '12',
    },
    external_order_id: '6b091039ae09f11e70cc7c97',
    external_status: '12',
    next_retry_at: null,
    last_error: null,
    last_response: null,
    ...over,
  };
}

function makeService(over: Row = {}) {
  const integration: Row = { ...BASE, ...over };
  const svc = Object.create(IntegrationServiceService.prototype) as Row;

  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  svc.tokenCache = new Map();
  svc.integrationRepo = {
    findOne: jest.fn(() => Promise.resolve(integration)),
    save: jest.fn((row: Row) => Promise.resolve(row)),
  };
  svc.syncQueueRepo = { save: jest.fn((row: Row) => Promise.resolve(row)) };
  svc.writeSyncHistoryAttempt = jest.fn().mockResolvedValue(undefined);
  svc.notifyAdminsAboutPermanentFailure = jest
    .fn()
    .mockResolvedValue(undefined);
  svc.executeExternalRequest = jest
    .fn()
    .mockResolvedValue({ data: { raw: { success: true } } });
  return { svc, integration };
}

const sent = (svc: Row) => svc.executeExternalRequest.mock.calls[0][0];

describe('status endpointidagi buyurtma ID shabloni', () => {
  it('⭐ `{id}` hamkor buyurtma ID bilan almashtiriladi (eski tizimdagidek)', async () => {
    const { svc } = makeService();

    const row = await svc.processQueueItem(queueRow());

    expect(sent(svc).endpoint).toBe('/orders/6b091039ae09f11e70cc7c97/status');
    expect(row.status).toBe('completed');
  });

  it('`{{id}}` / `{{external_order_id}}` ham ishlaydi (yangi shablon sintaksisi)', async () => {
    for (const endpoint of [
      '/orders/{{id}}/status',
      '/orders/{{ external_order_id }}/status',
    ]) {
      const { svc } = makeService({
        status_sync_config: { external_update: { endpoint, method: 'PUT' } },
      });
      await svc.processQueueItem(queueRow());
      expect(sent(svc).endpoint).toBe(
        '/orders/6b091039ae09f11e70cc7c97/status',
      );
    }
  });

  it('ID URL-kodlanadi — `/`, `?`, `#` yo`lni buzmaydi', async () => {
    const { svc } = makeService();

    await svc.processQueueItem(
      queueRow({ external_order_id: 'A/B?c#d', payload: {} }),
    );

    expect(sent(svc).endpoint).toBe('/orders/A%2FB%3Fc%23d/status');
  });

  it('⭐ shablonsiz endpoint o`zgarmaydi; body — standart `{ order_id, status }` SON bilan', async () => {
    // Courier API (Lidershop, Alion) Swagger'i: order_id va status — integer.
    // Ilgari `{ id: "57553", status: "12" }` ketardi va Lidershop HAR biriga
    // `{"success":false,"msg":"order_id kiritilmagan"}` qaytargan.
    const { svc } = makeService({
      slug: 'lidershop',
      api_url: 'https://api.lidershop.uz',
      status_sync_config: {
        external_update: { endpoint: '/orderstatus/update', method: 'POST' },
      },
    });

    await svc.processQueueItem(
      queueRow({
        external_order_id: '57553',
        payload: { order_id: '101', external_order_id: '57553' },
      }),
    );

    expect(sent(svc)).toMatchObject({
      endpoint: '/orderstatus/update',
      method: 'POST',
      body: { order_id: 57553, status: 12 },
    });
  });
});

describe('tashqi status yuborish paytida xaritadan olinadi', () => {
  it('⭐ xarita tuzatilgach qayta yuborish YANGI qiymatni yuboradi', async () => {
    // Navbat qatori eski xarita bilan yozilgan ("12"); keyin operator
    // Inhayat xaritasini tuzatgan (sold → completed).
    const { svc } = makeService({
      status_mapping: { sold: 'completed', waiting: 'pending' },
    });

    const row = await svc.processQueueItem(
      queueRow({ status: 'pending', attempts: 4, external_status: '12' }),
    );

    expect(sent(svc).body.status).toBe('completed');
    // Jurnal / navbat ham haqiqatda yuborilgan qiymatni ko'rsatadi.
    expect(row.external_status).toBe('completed');
  });

  it('body shablonidagi `{{external_status}}` ham yangi qiymatni oladi', async () => {
    const { svc } = makeService({
      status_mapping: { sold: 'completed' },
      status_sync_config: {
        external_update: {
          endpoint: '/orders/{id}/status',
          method: 'POST',
          body_template: { state: '{{external_status}}' },
        },
      },
    });

    await svc.processQueueItem(queueRow());

    expect(sent(svc).body).toMatchObject({
      state: 'completed',
      status: 'completed',
    });
  });

  it('xaritada yo`q status — Beepost standart qiymati ketadi (ichki nom emas)', async () => {
    const { svc } = makeService({ status_mapping: {} });

    await svc.processQueueItem(queueRow());

    // Beepost `DEFAULT_STATUS_MAPPING`: sold → completed. Ilgari ichki
    // `sold` ketardi — Courier API uni rad etadi.
    expect(sent(svc).body.status).toBe('completed');
  });
});

describe('standart: `order_id` va son qiymatlar (2026-12-03)', () => {
  const courier = {
    slug: 'alion',
    api_url: 'https://api.test1.uz',
    status_sync_config: {
      external_update: { endpoint: '/orderstatus/update', method: 'POST' },
    },
  };
  const courierRow = () =>
    queueRow({
      external_order_id: '43296',
      new_status: 'waiting',
      action: 'waiting',
      payload: { order_id: '101', external_order_id: '43296' },
    });

  it('⭐ Courier API Swagger shakli: `{ order_id: 43296, status: 1 }`', async () => {
    const { svc } = makeService(courier);

    await svc.processQueueItem(courierRow());

    expect(sent(svc).body).toEqual({ order_id: 43296, status: 1 });
  });

  it('hex ID va status nomi satr bo`lib qoladi (Inhayat)', async () => {
    const { svc } = makeService({
      status_mapping: { sold: 'completed' },
    });

    await svc.processQueueItem(queueRow());

    expect(sent(svc).body).toEqual({
      order_id: '6b091039ae09f11e70cc7c97',
      status: 'completed',
    });
  });

  it('boshida 0 bor ID son qilinmaydi (nol yo`qolmasin)', async () => {
    const { svc } = makeService(courier);

    await svc.processQueueItem(
      queueRow({ external_order_id: '00123', payload: {} }),
    );

    expect(sent(svc).body.order_id).toBe('00123');
  });

  it('`order_id_field` / `status_field` almashtiriladi; bo`sh satr — standart', async () => {
    const custom = makeService({
      ...courier,
      status_sync_config: {
        external_update: {
          endpoint: '/orderstatus/update',
          order_id_field: 'id',
          status_field: 'state',
        },
      },
    });
    await custom.svc.processQueueItem(courierRow());
    expect(sent(custom.svc).body).toEqual({ id: 43296, state: 1 });

    const blank = makeService({
      ...courier,
      status_sync_config: {
        external_update: {
          endpoint: '/orderstatus/update',
          order_id_field: '  ',
          status_field: '',
        },
      },
    });
    await blank.svc.processQueueItem(courierRow());
    expect(sent(blank.svc).body).toEqual({ order_id: 43296, status: 1 });
  });
});

describe('HTTP 200, lekin tanada `success: false` — XATO (Lidershop)', () => {
  const reply = (raw: unknown) => ({
    statusCode: 200,
    data: { raw, data: raw },
  });

  it('⭐ "yetkazildi" EMAS: qayta urinadi, sabab jurnalda', async () => {
    const { svc } = makeService();
    const raw = { msg: 'order_id kiritilmagan', status: 400, success: false };
    svc.executeExternalRequest.mockResolvedValue(reply(raw));

    const row = await svc.processQueueItem(queueRow());

    const expected =
      'hamkor rad etdi (javobda success=false): order_id kiritilmagan';
    expect(row.status).toBe('pending');
    expect(row.last_error).toBe(expected);
    expect(row.last_response).toMatchObject({ statusCode: 400, data: raw });
    expect(svc.integrationRepo.save).not.toHaveBeenCalled(); // hisoblagich o'smaydi
    expect(svc.writeSyncHistoryAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        result: expect.objectContaining({ error: expected }),
      }),
    );
  });

  it('`success: "false"` (satr) va sababsiz tana — parcha bilan', async () => {
    const { svc } = makeService();
    svc.executeExternalRequest.mockResolvedValue(
      reply({ success: 'false', code: 17 }),
    );

    const row = await svc.processQueueItem(queueRow());

    expect(row.last_error).toBe(
      'hamkor rad etdi (javobda success=false): {"success":"false","code":17}',
    );
  });

  it('`success: true` yoki `success` yo`q — yetkazildi (avvalgidek)', async () => {
    for (const raw of [{ success: true, msg: 'ok' }, null, 'OK', { id: 1 }]) {
      const { svc } = makeService();
      svc.executeExternalRequest.mockResolvedValue(reply(raw));
      const row = await svc.processQueueItem(queueRow());
      expect(row.status).toBe('completed');
    }
  });
});

describe('yiqilgan urinishda hamkor javobi saqlanadi', () => {
  const httpError = (status: number, message: string, data: unknown) =>
    new RpcException({
      ...errorRes(message, status, data),
      http_status: status,
    });

  it('⭐ HTTP kodi va hamkor matni jurnal xabarida; tana navbat yozuvida', async () => {
    const { svc } = makeService();
    const partnerBody = {
      statusCode: 400,
      message: [
        'status must be one of the following values: completed, cancelled, paid, returned, pending',
      ],
    };
    svc.executeExternalRequest.mockRejectedValue(
      httpError(
        400,
        'status must be one of the following values: completed, cancelled, paid, returned, pending',
        partnerBody,
      ),
    );

    const row = await svc.processQueueItem(queueRow());

    const expected =
      'HTTP 400: status must be one of the following values: completed, cancelled, paid, returned, pending';
    expect(row.last_error).toBe(expected);
    expect(row.last_response).toMatchObject({
      statusCode: 400,
      http_status: 400,
      data: partnerBody,
    });
    expect(row.status).toBe('pending'); // hali qayta urinadi
    expect(svc.writeSyncHistoryAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        result: {
          error: expected,
          response: expect.objectContaining({ data: partnerBody }),
        },
      }),
    );
  });

  it('matnda kod allaqachon bo`lsa — takrorlanmaydi', async () => {
    const { svc } = makeService();
    svc.executeExternalRequest.mockRejectedValue(
      httpError(400, 'External request failed with status 400: <html>', null),
    );

    const row = await svc.processQueueItem(queueRow());

    expect(row.last_error).toBe(
      'External request failed with status 400: <html>',
    );
  });

  it('tarmoq xatosi (HTTP javobi yo`q) — `HTTP` prefiksi qo`shilmaydi', async () => {
    const { svc } = makeService();
    svc.executeExternalRequest.mockRejectedValue(
      new RpcException(
        errorRes('Blocked outbound URL: Could not resolve host: x', 502),
      ),
    );

    const row = await svc.processQueueItem(queueRow());

    expect(row.last_error).toBe(
      'Blocked outbound URL: Could not resolve host: x',
    );
  });

  it('katta javob (HTML sahifa) qisqartirib saqlanadi', async () => {
    const { svc } = makeService();
    const html = `<html>${'x'.repeat(10_000)}</html>`;
    svc.executeExternalRequest.mockRejectedValue(httpError(502, 'bad', html));

    const row = await svc.processQueueItem(queueRow());

    expect(row.last_response.data).toEqual({
      truncated: true,
      preview: html.slice(0, 2000),
    });
  });

  it('oxirgi urinish — permanently_failed va adminga xabar (avvalgidek)', async () => {
    const { svc, integration } = makeService();
    svc.executeExternalRequest.mockRejectedValue(httpError(400, 'nope', null));

    const row = await svc.processQueueItem(queueRow({ attempts: 3 }));

    expect(row.status).toBe('permanently_failed');
    expect(svc.notifyAdminsAboutPermanentFailure).toHaveBeenCalledWith(
      row,
      integration,
      'HTTP 400: nope',
    );
  });
});

describe('executeExternalRequest — hamkor xato javobi', () => {
  function svcWithReply(status: number, body: string) {
    const { svc } = makeService();
    delete svc.executeExternalRequest; // haqiqiy metod
    svc.getValidToken = jest.fn().mockResolvedValue('tok');
    svc.assertOutboundUrlSafe = jest.fn().mockResolvedValue(undefined);
    svc.outboundFetch = jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(body),
    });
    return svc;
  }

  async function failure(svc: Row) {
    try {
      await svc.executeExternalRequest({
        slug: 'alion',
        endpoint: '/orderstatus/update',
        method: 'POST',
        body: { id: '43296', status: '1' },
      });
    } catch (error) {
      if (error instanceof RpcException) return error.getError() as Row;
      throw error;
    }
    throw new Error('RpcException kutilgan edi');
  }

  it('⭐ `message` siz javob — tana parchasi xabarga qo`shiladi (Alion)', async () => {
    const err = await failure(
      svcWithReply(400, '{"success":false,"errors":{"order_id":["required"]}}'),
    );

    expect(err).toMatchObject({
      statusCode: 400,
      http_status: 400,
      message:
        'External request failed with status 400: {"success":false,"errors":{"order_id":["required"]}}',
      data: { success: false, errors: { order_id: ['required'] } },
    });
  });

  it('⭐ Courier API `msg` maydoni — sabab sifatida o`qiladi (Alion 400)', async () => {
    const err = await failure(
      svcWithReply(
        400,
        JSON.stringify({
          success: false,
          status: 400,
          msg: 'order_id kiritilmagan',
        }),
      ),
    );

    expect(err.message).toBe('order_id kiritilmagan');
    expect(err.http_status).toBe(400);
  });

  it('class-validator massiv `message` — qo`shib o`qiladi', async () => {
    const err = await failure(
      svcWithReply(
        400,
        JSON.stringify({
          message: ['status must be one of: a, b', 'id must be a string'],
        }),
      ),
    );

    expect(err.message).toBe(
      'status must be one of: a, b; id must be a string',
    );
  });

  it('bo`sh tana — avvalgi matn o`zgarmaydi', async () => {
    const err = await failure(svcWithReply(400, ''));

    expect(err.message).toBe('External request failed with status 400');
    expect(err.http_status).toBe(400);
  });

  it('uzun matnli tana 300 belgigacha qisqartiriladi', async () => {
    const err = await failure(svcWithReply(500, 'E'.repeat(1000)));

    expect(err.message).toBe(
      `External request failed with status 500: ${'E'.repeat(300)}…`,
    );
  });
});

/**
 * «ALLAQACHON SHU HOLATDA» (2026-12-07, prod Lidershop). Birinchi
 * «Kutilmoqda» (1) ga Lidershop `success:false` qaytaradi, chunki buyurtma
 * unda allaqachon «Yetkazilmoqda». Bu rad emas — 4 urinishli xato bo'lmasin.
 */
describe('«allaqachon shu holatda» javobi', () => {
  const ALREADY = {
    data: {
      raw: {
        msg: 'Buyurtma holati allaqachon "Yetkazilmoqda" holatida',
        status: 400,
        success: false,
      },
    },
  };

  it('⭐ «Kutilmoqda» — yetkazilgan hisoblanadi', async () => {
    const { svc } = makeService({ slug: 'lidershop', name: 'Lidershop' });
    svc.executeExternalRequest.mockResolvedValue(ALREADY);

    const row = await svc.processQueueItem(
      queueRow({ action: 'waiting', new_status: 'waiting' }),
    );

    expect(row.status).toBe('completed');
    expect(row.last_error).toBeNull();
  });

  it('yakuniy statusda «allaqachon» — ziddiyat, yashirilmaydi', async () => {
    const { svc } = makeService({ slug: 'lidershop', name: 'Lidershop' });
    svc.executeExternalRequest.mockResolvedValue({
      data: {
        raw: {
          msg: 'Buyurtma allaqachon bekor qilingan',
          status: 400,
          success: false,
        },
      },
    });

    const row = await svc.processQueueItem(queueRow());

    expect(row.status).not.toBe('completed');
    expect(row.last_error).toContain('allaqachon bekor');
  });
});
