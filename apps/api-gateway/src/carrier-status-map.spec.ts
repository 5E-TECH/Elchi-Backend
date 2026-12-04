/**
 * AKKAUNT «STATUS LUG'ATI» (2026-12-03, Toshkent Pochta): admin har akkaunt
 * uchun kompaniya qiymatlarini (`DELIVERED`, `4` …) Elchi amaliga moslaydi.
 * `null` — standart lug'at; saqlangan lug'at standartni TO'LIQ almashtiradi;
 * `rollback` qatori baribir akkauntning rollback ruxsatini talab qiladi.
 */
import 'reflect-metadata';
import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Observable, of, throwError } from 'rxjs';
import { CarrierApiKeyGuard } from './auth/carrier-api-key.guard';
import { CarrierGatewayController } from './carrier-gateway.controller';
import { courierStatusAction } from './carrier-courier-api';
import {
  CarrierOrderStatus,
  CarrierRequestsQueryDto,
  CreateCarrierAccountRequestDto,
  UpdateCarrierAccountRequestDto,
} from './dto/carrier.swagger.dto';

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

function setup(after: Record<string, unknown> = {}) {
  let reads = 0;
  const orderClient = makeClient({
    'order.find_by_id': () => {
      reads += 1;
      return reads === 1 ? raw() : raw(after);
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

const carrierReq = (statusMap: unknown, rollback = false) => ({
  carrier: {
    id: '1',
    name: 'Toshkent Pochta',
    courier_user_id: '6159',
    rollback_enabled: rollback,
    status_map: statusMap as never,
  },
  headers: {},
});

const sentCmds = (client: { send: jest.Mock }) =>
  client.send.mock.calls.map(([p]) => (p as { cmd: string }).cmd);

describe("courierStatusAction — akkaunt lug'ati", () => {
  const custom = {
    delivered: 'sold',
    '4': 'cancelled',
    returned: 'rollback',
  } as const;

  it('⭐ lug‘at yo‘q (null) — standart: 12 / completed', () => {
    expect(courierStatusAction('12', null)).toBe(CarrierOrderStatus.SOLD);
    expect(courierStatusAction('completed')).toBe(CarrierOrderStatus.SOLD);
  });

  it('⭐ akkaunt lug‘ati standartni TO‘LIQ almashtiradi', () => {
    expect(courierStatusAction('delivered', custom)).toBe(
      CarrierOrderStatus.SOLD,
    );
    expect(courierStatusAction('4', custom)).toBe(CarrierOrderStatus.CANCELLED);
    expect(() => courierStatusAction('12', custom)).toThrow(
      BadRequestException,
    );
  });

  it('noma’lum qiymat xatosida akkaunt qiymatlari, rollback qatori YO‘Q', () => {
    try {
      courierStatusAction('xyz', custom);
      throw new Error('kutilmagan');
    } catch (error) {
      const message = (error as BadRequestException).message;
      expect(message).toContain('delivered');
      expect(message).toContain('4');
      expect(message).not.toContain('returned');
      expect(message).not.toMatch(/rollback/i);
    }
  });

  it('⭐ prototip kalitlari (constructor) — 400, amal emas', () => {
    expect(() => courierStatusAction('constructor')).toThrow(
      BadRequestException,
    );
    expect(() => courierStatusAction('constructor', custom)).toThrow(
      BadRequestException,
    );
  });
});

describe('CarrierApiKeyGuard — status_map principal’da', () => {
  const ctx = (headers: Record<string, unknown>) => {
    const request: { headers: Record<string, unknown>; carrier?: any } = {
      headers,
    };
    return {
      request,
      context: {
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext,
    };
  };
  const valid = {
    id: '3',
    name: 'BTS',
    is_active: true,
    ip_allowlist: null,
    courier_user_id: '55',
    courier_active: true,
  };

  it('⭐ integration lug‘ati principal’ga (yaroqsiz qator tashlanadi); yo‘q — null', async () => {
    const send = jest.fn(() =>
      of({ ...valid, status_map: { Delivered: 'sold', bad: 'paid' } }),
    );
    const guard = new CarrierApiKeyGuard({ send } as unknown as ClientProxy);
    const a = ctx({ 'x-api-key': 'elc_x' });
    await guard.canActivate(a.context);
    expect(a.request.carrier.status_map).toEqual({ delivered: 'sold' });

    send.mockReturnValueOnce(of(valid));
    const b = ctx({ 'x-api-key': 'elc_x' });
    await guard.canActivate(b.context);
    expect(b.request.carrier.status_map).toBeNull();
  });
});

describe('POST /orderstatus/update — akkaunt lug‘ati bilan', () => {
  it('⭐ «delivered» (akkaunt lug‘ati) → order.sell', async () => {
    const { controller, orderClient } = setup({ status: 'sold' });
    const res = await controller.courierStatusUpdate(
      { order_id: 900, status: 'DELIVERED' },
      carrierReq({ delivered: 'sold' }),
    );
    expect(res.success).toBe(true);
    expect(sentCmds(orderClient)).toContain('order.sell');
  });

  it('⭐ lug‘atda yo‘q «12» — 400, buyurtmaga amal yo‘q', async () => {
    const { controller, orderClient } = setup();
    await expect(
      controller.courierStatusUpdate(
        { order_id: 900, status: 12 },
        carrierReq({ delivered: 'sold' }) as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(sentCmds(orderClient)).not.toContain('order.sell');
  });

  it('⭐ lug‘atdagi rollback qatori — ruxsat o‘chiq bo‘lsa rad, yoqiq bo‘lsa rollback', async () => {
    const before = { status: 'sold' };
    const off = setup();
    // Birinchi o'qish — sotilgan buyurtma.
    off.orderClient.send.mockImplementationOnce(() => of(raw(before)));
    await expect(
      off.controller.courierStatusUpdate(
        { order_id: 900, status: 'back' },
        carrierReq({ back: 'rollback' }, false) as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(sentCmds(off.orderClient)).not.toContain('order.rollback_waiting');

    const on = setup({ status: 'waiting' });
    on.orderClient.send.mockImplementationOnce(() => of(raw(before)));
    await on.controller.courierStatusUpdate(
      { order_id: 900, status: 'back' },
      carrierReq({ back: 'rollback' }, true),
    );
    expect(sentCmds(on.orderClient)).toContain('order.rollback_waiting');
  });
});

describe('Admin DTO — status_map, yangi kuryer, jurnal filtrlari', () => {
  const errorsOf = async (
    cls: new () => object,
    payload: Record<string, unknown>,
  ) => {
    const dto: object = plainToInstance(cls, payload);
    const errs = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const flat = (list: typeof errs, prefix = ''): string[] =>
      list.flatMap((e) => [
        ...(e.constraints ? [`${prefix}${e.property}`] : []),
        ...flat(e.children ?? [], `${prefix}${e.property}.`),
      ]);
    return flat(errs);
  };

  it('PATCH status_map: obyekt yoki null qabul; satr/massiv — 400', async () => {
    expect(
      await errorsOf(UpdateCarrierAccountRequestDto, {
        status_map: { completed: 'sold' },
      }),
    ).toEqual([]);
    expect(
      await errorsOf(UpdateCarrierAccountRequestDto, { status_map: null }),
    ).toEqual([]);
    expect(
      await errorsOf(UpdateCarrierAccountRequestDto, { status_map: 'sold' }),
    ).toEqual(['status_map']);
  });

  it('⭐ POST courier: telefon va tarif tekshiriladi; noma’lum ichki maydon — 400', async () => {
    expect(
      await errorsOf(CreateCarrierAccountRequestDto, {
        name: 'Samarqand Ekspress',
        courier: {
          phone: '+998972140866',
          tariff_home: 30000,
          tariff_center: 25000,
        },
      }),
    ).toEqual([]);
    expect(
      await errorsOf(CreateCarrierAccountRequestDto, {
        name: 'Samarqand Ekspress',
        courier: { phone: '123', tariff_home: -1, tariff_center: 25000, x: 1 },
      }),
    ).toEqual(
      expect.arrayContaining([
        'courier.phone',
        'courier.tariff_home',
        'courier.x',
      ]) as unknown,
    );
    // Eski shakl (mavjud kuryer) o'zgarmagan.
    expect(
      await errorsOf(CreateCarrierAccountRequestDto, {
        name: 'BTS',
        courier_id: '55',
      }),
    ).toEqual([]);
  });

  it('jurnal filtrlari: kind ro‘yxatdan, limit ≤ 100', async () => {
    expect(
      await errorsOf(CarrierRequestsQueryDto, {
        page: '2',
        limit: '50',
        only_errors: 'true',
        kind: 'status',
      }),
    ).toEqual([]);
    expect(
      await errorsOf(CarrierRequestsQueryDto, { kind: 'hack', limit: '500' }),
    ).toEqual(expect.arrayContaining(['kind', 'limit']) as unknown);
  });
});
