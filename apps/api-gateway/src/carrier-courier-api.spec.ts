/**
 * COURIER API — `POST /orderstatus/update`, `/payment/update`, `/debt/update`
 * (2026-12-03, Toshkent Pochta).
 *
 * Kompaniya Elchi'ni sayt sifatida ko'radi va natijani saytlarga yuboradigan
 * Courier API orqali yuboradi: `{ order_id, status }`, 12 = yetkazdi,
 * 7 = qaytardi, 1 = yetkazilmoqda. Ilgari bu yo'l bizda yo'q edi — 163 skan,
 * 0 natija. Ega qarori: biz saytlarga qanday yuborsak, kompaniya bizga ham
 * shunday yuboradi.
 */
import { BadRequestException } from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { CancelReason } from '@app/common';
import { CarrierGatewayController } from './carrier-gateway.controller';
import {
  COURIER_STATUS_DEFAULTS,
  courierStatusAction,
  courierStatusResponse,
  parseCourierStatusBody,
} from './carrier-courier-api';
import { CarrierOrderStatus } from './dto/carrier.swagger.dto';

const CARRIER = {
  id: '1',
  name: 'Toshkent Pochta',
  courier_user_id: '6159',
  rollback_enabled: false,
};

type Handler = (payload: any) => unknown;

function makeClient(handlers: Record<string, Handler>) {
  return {
    send: jest.fn((pattern: { cmd: string }, payload: unknown) => {
      const handler = handlers[pattern.cmd];
      if (!handler) {
        return throwError(() => new Error(`unexpected cmd ${pattern.cmd}`));
      }
      const result = handler(payload);
      return result instanceof Observable ? result : of(result);
    }),
  };
}

const raw = (overrides: Record<string, unknown> = {}) => ({
  statusCode: 200,
  data: {
    id: '900',
    status: 'waiting',
    courier_id: '6159',
    holder_courier_id: '6159',
    ...overrides,
  },
});

function setup(
  before: Record<string, unknown> = {},
  after: Record<string, unknown> = {},
) {
  let reads = 0;
  const orderClient = makeClient({
    'order.find_by_id': () => {
      reads += 1;
      return reads === 1 ? raw(before) : raw({ ...before, ...after });
    },
    'order.sell': () => ({ statusCode: 200, data: {} }),
    'order.cancel': () => ({ statusCode: 200, data: {} }),
    'order.rollback_waiting': () => ({ statusCode: 200, data: {} }),
  });
  const controller = new CarrierGatewayController(
    orderClient as never,
    makeClient({}) as never,
    makeClient({}) as never,
    undefined,
  );
  return { controller, orderClient };
}

const req = (carrier: Record<string, unknown> = CARRIER) => ({
  carrier: { ...carrier },
  headers: {},
});

const sentTo = (client: { send: jest.Mock }, cmd: string) =>
  client.send.mock.calls.find(([p]) => p.cmd === cmd)?.[1];

describe("Courier API lug'ati", () => {
  it("⭐ 12 → sotildi, 7 → bekor, 1 → faqat qabul (holat o'zgarmaydi)", () => {
    expect(courierStatusAction('12')).toBe(CarrierOrderStatus.SOLD);
    expect(courierStatusAction('7')).toBe(CarrierOrderStatus.CANCELLED);
    expect(courierStatusAction('1')).toBe('ack');
  });

  it("saytlarga biz yuboradigan so'zlar ham qabul qilinadi", () => {
    expect(courierStatusAction('completed')).toBe(CarrierOrderStatus.SOLD);
    expect(courierStatusAction('cancelled')).toBe(CarrierOrderStatus.CANCELLED);
    expect(courierStatusAction('returned')).toBe(CarrierOrderStatus.ROLLBACK);
    expect(courierStatusAction('pending')).toBe('ack');
    expect(Object.keys(COURIER_STATUS_DEFAULTS)).toContain('12');
  });

  it("noma'lum qiymat — 400 (jim tashlanmaydi)", () => {
    expect(() => courierStatusAction('4')).toThrow(BadRequestException);
  });

  it('order_id va status majburiy; raqam turi saqlanadi', () => {
    expect(() => parseCourierStatusBody({ status: 12 })).toThrow(
      BadRequestException,
    );
    expect(parseCourierStatusBody({ order_id: 900, status: 12 })).toEqual({
      orderId: '900',
      key: '12',
      raw: 12,
    });
    expect(
      parseCourierStatusBody({ order_id: '900', status: 'Completed' }),
    ).toEqual({
      orderId: '900',
      key: 'completed',
      raw: 'Completed',
    });
  });

  it('javob Courier API shaklida: raqam yuborilsa holat kodlari ham raqam', () => {
    expect(
      courierStatusResponse({
        orderId: '900',
        raw: 12,
        before: 'waiting',
        after: 'sold',
        msg: 'ok',
      }),
    ).toEqual({
      success: true,
      msg: 'ok',
      data: {
        order_id: 900,
        old_status: 1,
        new_status: 12,
        old_status_name: 'Yetkazilmoqda',
        new_status_name: 'Kuryer yetkazdi',
      },
    });
  });
});

describe('POST /orderstatus/update', () => {
  it('⭐ 12 → order.sell kurier nomidan, javob success:true', async () => {
    const { controller, orderClient } = setup({}, { status: 'sold' });
    const res = await controller.courierStatusUpdate(
      { order_id: 900, status: 12 },
      req() as never,
    );
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      order_id: 900,
      old_status: 1,
      new_status: 12,
    });
    const sent = sentTo(orderClient, 'order.sell');
    expect(sent).toMatchObject({
      id: '900',
      requester: { id: '6159', roles: ['courier'] },
    });
    expect(sent.dto.comment).toBe('Courier API: 12');
  });

  it("⭐ 7 → order.cancel, sabab OTHER (Courier API'da sabab yo'q)", async () => {
    const { controller, orderClient } = setup({}, { status: 'cancelled' });
    const res = await controller.courierStatusUpdate(
      { order_id: '900', status: 7 },
      req() as never,
    );
    expect(res.data.new_status).toBe(7);
    expect(sentTo(orderClient, 'order.cancel').dto.reason).toBe(
      CancelReason.OTHER,
    );
  });

  it("1 (yetkazilmoqda) — holat o'zgarmaydi, amal yo'q", async () => {
    const { controller, orderClient } = setup();
    const res = await controller.courierStatusUpdate(
      { order_id: 900, status: 1 },
      req() as never,
    );
    expect(res.success).toBe(true);
    expect(res.data.new_status).toBe(1);
    expect(sentTo(orderClient, 'order.sell')).toBeUndefined();
    expect(sentTo(orderClient, 'order.cancel')).toBeUndefined();
  });

  it('⭐ takror: buyurtma allaqachon sotilgan — amal qayta bajarilmaydi', async () => {
    const { controller, orderClient } = setup({ status: 'sold' });
    const res = await controller.courierStatusUpdate(
      { order_id: 900, status: 12 },
      req() as never,
    );
    expect(res.success).toBe(true);
    expect(res.msg).toContain('allaqachon');
    expect(sentTo(orderClient, 'order.sell')).toBeUndefined();
  });

  it("«returned» — rollback ruxsati o'chiq akkauntda rad etiladi", async () => {
    const { controller, orderClient } = setup({ status: 'sold' });
    await expect(
      controller.courierStatusUpdate(
        { order_id: 900, status: 'returned' },
        req() as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(sentTo(orderClient, 'order.rollback_waiting')).toBeUndefined();
  });

  it("«returned» — ruxsat yoqiq bo'lsa order.rollback_waiting", async () => {
    const { controller, orderClient } = setup(
      { status: 'sold' },
      { status: 'waiting' },
    );
    await controller.courierStatusUpdate(
      { order_id: 900, status: 'returned' },
      req({ ...CARRIER, rollback_enabled: true }) as never,
    );
    expect(sentTo(orderClient, 'order.rollback_waiting')).toBeDefined();
  });

  it("boshqa kuryerning buyurtmasi — rad etiladi, amal yo'q", async () => {
    const { controller, orderClient } = setup({
      courier_id: '77',
      holder_courier_id: '77',
    });
    await expect(
      controller.courierStatusUpdate(
        { order_id: 900, status: 12 },
        req() as never,
      ),
    ).rejects.toBeTruthy();
    expect(sentTo(orderClient, 'order.sell')).toBeUndefined();
  });

  it("noma'lum status — 400, buyurtma o'qilmaydi ham", async () => {
    const { controller, orderClient } = setup();
    await expect(
      controller.courierStatusUpdate(
        { order_id: 900, status: 99 },
        req() as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(orderClient.send).not.toHaveBeenCalled();
  });
});

describe('POST /payment/update va /debt/update — pulga tegmaydi', () => {
  it("payment/update qabul qilinadi, moliya xizmatiga so'rov ketmaydi", async () => {
    const { controller, orderClient } = setup();
    const res = await controller.courierPaymentUpdate(
      { order_id: 900, amount: 250000, paid_at: '2026-12-03 14:30:00' },
      req() as never,
    );
    expect(res).toMatchObject({
      success: true,
      data: { order_id: 900, amount: 250000 },
    });
    // Faqat egalik tekshiruvi uchun o'qish.
    expect(orderClient.send.mock.calls.map(([p]) => p.cmd)).toEqual([
      'order.find_by_id',
    ]);
  });

  it('debt/update qabul qilinadi', () => {
    const { controller } = setup();
    expect(
      controller.courierDebtUpdate(
        { amount: 1500000, date: '2026-12-03' },
        req() as never,
      ),
    ).toMatchObject({ success: true, data: { amount: 1500000 } });
  });

  it("amount yo'q — 400", () => {
    const { controller } = setup();
    expect(() => controller.courierDebtUpdate({}, req() as never)).toThrow(
      BadRequestException,
    );
  });
});
