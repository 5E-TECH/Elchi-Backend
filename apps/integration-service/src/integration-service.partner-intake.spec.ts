import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { IDEMPOTENCY_ERROR_CODES, ORDER_INTAKE_CLOSED } from '@app/common';
import {
  IntegrationServiceService,
  readPartnerOrderRejection,
} from './integration-service.service';

/**
 * BUGUNGI QABUL VAQTI (ega 2026-11-09) — hamkor API (`POST /partner/shipments`):
 *  • order-service 409 `ORDER_INTAKE_CLOSED` — hamkorga INGLIZCHA 409
 *    (`reopens_at`, `cutoff_time`); avval `rmqRequest` uni yutib 502 berardi;
 *  • bog'lanish (ref) yozilmaydi — `reopens_at` dan keyin ayni
 *    `external_order_id` yangi buyurtma yaratadi;
 *  • takroriy so'rov (shipment allaqachon bor) — order-service'ga bormaydi;
 *  • biznes rad javobi (400/404/409/410/422) — ASL status va sabab matni
 *    bilan (2026-12-09, Rizo: ilgari 502 edi, hamkor behuda qayta urinardi);
 *  • boshqa xato (timeout, 5xx, 401/403/429, IDEMPOTENCY_IN_PROGRESS) —
 *    avvalgidek 502.
 */

const CLOSED_ERROR = {
  statusCode: 409,
  message: 'Bugungi buyurtma qabuli yopilgan (10:00 gacha edi)',
  code: ORDER_INTAKE_CLOSED,
  reopens_at: '2026-11-09T19:00:00.000Z',
  cutoff_time: '10:00',
};

function makeService(
  orderCreate: 'closed' | 'ok' | 'broken' | { error: unknown },
  existing = false,
) {
  const ref = {
    findOne: jest.fn(() =>
      Promise.resolve(existing ? { order_id: '900' } : null),
    ),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: Record<string, unknown>) =>
      Promise.resolve({ id: '1', ...x }),
    ),
  };
  const orderSend = jest.fn(() => {
    if (orderCreate === 'closed') return throwError(() => CLOSED_ERROR);
    if (orderCreate === 'broken') return throwError(() => new Error('down'));
    if (typeof orderCreate === 'object') {
      return throwError(() => orderCreate.error);
    }
    return of({ id: '900', status: 'new', qr_code_token: 'qr-abc' });
  });
  const svc = Object.create(
    IntegrationServiceService.prototype,
  ) as IntegrationServiceService & Record<string, unknown>;
  svc.partnerShipmentRefRepo = ref;
  svc.partnerMarketRefRepo = {
    findOne: jest.fn().mockResolvedValue({ id: '1' }),
  };
  svc.identityClient = { send: jest.fn(() => of({ id: '77' })) };
  svc.orderClient = { send: orderSend };
  return { svc, ref, orderSend };
}

const dto = {
  partner_id: '7',
  external_order_id: 'ord-9',
  elchi_market_id: '500',
  customer: { name: 'Ali', phone: '+998901234567' },
  district_id: '10',
  region_id: '1',
  cod_amount: 0,
  subtotal: 30000,
};

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('xato kutilgan edi');
};

describe('createPartnerShipment — bugungi qabul vaqti', () => {
  it('yopiq — inglizcha 409 ORDER_INTAKE_CLOSED, bog`lanish yozilmaydi', async () => {
    const { svc, ref } = makeService('closed');
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({
      statusCode: 409,
      code: ORDER_INTAKE_CLOSED,
      reopens_at: CLOSED_ERROR.reopens_at,
      cutoff_time: '10:00',
    });
    expect(String(body.message)).toContain('Order intake is closed for today');
    expect(String(body.message)).toContain(CLOSED_ERROR.reopens_at);
    expect(ref.save).not.toHaveBeenCalled();
  });

  it('takroriy so`rov — mavjud shipment qaytadi, order.create chaqirilmaydi', async () => {
    const { svc, orderSend } = makeService('closed', true);
    const res = (await svc.createPartnerShipment(dto)) as {
      data: { shipment_id: string };
    };
    expect(res.data.shipment_id).toBe('900');
    // Faqat mavjud buyurtmani o'qish (`order.find_by_id`), yaratish yo'q.
    expect(
      orderSend.mock.calls.map((c: unknown[]) => (c[0] as { cmd: string }).cmd),
    ).not.toContain('order.create');
  });

  it('ochiq — avvalgidek 201', async () => {
    const { svc, orderSend } = makeService('ok');
    const res = (await svc.createPartnerShipment(dto)) as {
      statusCode: number;
    };
    expect(res.statusCode).toBe(201);
    expect(orderSend).toHaveBeenCalledTimes(1);
  });

  it('boshqa xato — avvalgidek 502', async () => {
    const { svc } = makeService('broken');
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body.statusCode).toBe(502);
    expect(body).not.toHaveProperty('code');
  });
});

describe('createPartnerShipment — order.create rad javobi hamkorga sabab bilan', () => {
  it('400 validatsiya — 400 + asl sabab, bog`lanish yozilmaydi', async () => {
    const { svc, ref } = makeService({
      error: { statusCode: 400, message: 'Tuman topilmadi' },
    });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({ statusCode: 400, message: 'Tuman topilmadi' });
    expect(body).not.toHaveProperty('code');
    expect(ref.save).not.toHaveBeenCalled();
  });

  it('404 — 404 + sabab', async () => {
    const { svc } = makeService({
      error: { statusCode: 404, message: 'Market topilmadi' },
    });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({
      statusCode: 404,
      message: 'Market topilmadi',
    });
  });

  it('422 class-validator massivi — bitta matnga qo`shiladi', async () => {
    const { svc } = makeService({
      error: {
        statusCode: 422,
        message: ['phone noto`g`ri', 'total_price manfiy'],
      },
    });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({
      statusCode: 422,
      message: 'phone noto`g`ri; total_price manfiy',
    });
  });

  it('409 ziddiyat (yopiq qabul EMAS) — 409 + o`z kodi bilan', async () => {
    const { svc } = makeService({
      error: { statusCode: 409, message: 'Ziddiyat', code: 'SOME_CONFLICT' },
    });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({
      statusCode: 409,
      message: 'Ziddiyat',
      code: 'SOME_CONFLICT',
    });
    expect(body).not.toHaveProperty('reopens_at');
  });

  it('RpcException ichidagi `{ error }` shakli ham o`qiladi', async () => {
    const { svc } = makeService({
      error: new RpcException({
        error: { statusCode: 400, message: 'Narx noto`g`ri' },
      }),
    });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({ statusCode: 400, message: 'Narx noto`g`ri' });
  });

  it.each([
    [
      '401 — bizning ichki so`rovimiz rad etilgan',
      { statusCode: 401, message: 'x' },
    ],
    ['403', { statusCode: 403, message: 'x' }],
    ['429 — vaqtinchalik', { statusCode: 429, message: 'x' }],
    ['503 — vaqtinchalik', { statusCode: 503, message: 'x' }],
    [
      '409 IDEMPOTENCY_IN_PROGRESS — vaqtinchalik',
      {
        statusCode: 409,
        message: 'in progress',
        code: IDEMPOTENCY_ERROR_CODES.IN_PROGRESS,
      },
    ],
    [
      'Nest sukut xatosi',
      { status: 'error', message: 'Internal server error' },
    ],
  ])('%s — avvalgidek 502', async (_name, error) => {
    const { svc } = makeService({ error });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body.statusCode).toBe(502);
    expect(body).not.toHaveProperty('code');
  });

  it('yopiq qabul shartnomasi o`zgarmagan — inglizcha 409 + reopens_at', async () => {
    const { svc } = makeService({ error: CLOSED_ERROR });
    const body = await errorOf(svc.createPartnerShipment(dto));
    expect(body).toMatchObject({
      statusCode: 409,
      code: ORDER_INTAKE_CLOSED,
      reopens_at: CLOSED_ERROR.reopens_at,
    });
    expect(String(body.message)).toContain('Order intake is closed for today');
  });
});

describe('readPartnerOrderRejection', () => {
  it('bo`sh sabab — umumiy inglizcha matn', () => {
    expect(
      readPartnerOrderRejection({ statusCode: 400, message: '  ' }),
    ).toEqual({
      statusCode: 400,
      message: 'Order rejected by Elchi',
      code: null,
    });
  });

  it('uzun sabab 500 belgigacha qisqartiriladi', () => {
    const res = readPartnerOrderRejection({
      statusCode: 400,
      message: 'a'.repeat(2000),
    });
    expect(res?.message).toHaveLength(500);
  });

  it.each([
    null,
    undefined,
    'xato',
    42,
    new Error('down'),
    { statusCode: '400x' },
  ])('rad javobi emas — null (%p)', (error) => {
    expect(readPartnerOrderRejection(error)).toBeNull();
  });

  it('ORDER_INTAKE_CLOSED — bu yerda null (alohida ishlanadi)', () => {
    expect(readPartnerOrderRejection(CLOSED_ERROR)).toBeNull();
  });

  it('`response` ichidagi shakl', () => {
    expect(
      readPartnerOrderRejection({
        response: { statusCode: 410, message: 'Eskirgan' },
      }),
    ).toEqual({ statusCode: 410, message: 'Eskirgan', code: null });
  });
});
