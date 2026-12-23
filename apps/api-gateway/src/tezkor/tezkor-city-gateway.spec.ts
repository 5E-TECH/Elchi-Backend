/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import 'reflect-metadata';
import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import request from 'supertest';
import { AllExceptionsFilter, TEZKOR_CITY_ORDER_CMD as CMD } from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  TezkorCityOrdersGatewayController,
  TezkorDraftsGatewayController,
  TezkorPickupPointsGatewayController,
} from './tezkor-city-gateway.controller';

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon kabineti gateway'i:
 *  - `TEZKOR_ENABLED=false` — barcha yangi yo'llar 404, servisga hech narsa;
 *  - `market_id` faqat TOKENDAN (MARKET) yoki a'zolikdan (operator);
 *    tanadagi `market_id` — 400, begona market tanlovi — 403;
 *  - boshqa do'kon buyurtmasi — servis 404 (`CITY_ORDER_NOT_FOUND`) o'tadi;
 *  - pul/status amallari `Idempotency-Key` siz — 400.
 */
const ORDER_BODY = {
  pickup_point_id: '3',
  size_class: 'S',
  recipient: { name: 'Aziza', phone: '+998901234567' },
  dropoff: { lat: 41.31, lng: 69.24, address: 'Chilonzor 9, 12-uy' },
  payment_method: 'cash',
  fee_payer: 'market',
  prohibited_confirmed: true,
  items: [
    {
      name: 'Krossovka',
      quantity: 1,
      unit_price: 350000,
      mxik_code: '06402001001000000',
    },
  ],
};

describe('Tezkor BE-02 PR-B — gateway do‘kon kabineti', () => {
  let app: INestApplication;
  let enabled = false;
  const orderSend = jest.fn((pattern: { cmd: string }, payload: any) => {
    if (pattern.cmd === CMD.get && payload?.id === '999') {
      return throwError(() => ({
        statusCode: 404,
        message: 'Tezkor buyurtma topilmadi',
        code: 'CITY_ORDER_NOT_FOUND',
      }));
    }
    return of({ statusCode: 200, message: 'ok', data: { ok: true } });
  });
  const identitySend = jest.fn((_pattern: { cmd: string }, payload: any) =>
    of({
      statusCode: 200,
      data: {
        id: payload?.id,
        role: 'market_operator',
        operator_markets:
          payload?.id === '40'
            ? [
                { market_id: '11', status: 'active', is_primary: true },
                { market_id: '12', status: 'active', is_primary: false },
              ]
            : [{ market_id: '11', status: 'active', is_primary: true }],
      },
    }),
  );
  const http = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        TezkorCityOrdersGatewayController,
        TezkorPickupPointsGatewayController,
        TezkorDraftsGatewayController,
      ],
      providers: [
        { provide: 'ORDER', useValue: { send: orderSend } },
        { provide: 'IDENTITY', useValue: { send: identitySend } },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'TEZKOR_ENABLED' ? enabled : undefined,
          },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: unknown;
          }>();
          const role = req.headers['x-test-role'];
          if (!role) throw new UnauthorizedException();
          req.user = {
            sub: req.headers['x-test-user'] ?? '11',
            username: 'u',
            roles: [role],
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    orderSend.mockClear();
    identitySend.mockClear();
  });

  describe('TEZKOR_ENABLED=false (sukut)', () => {
    beforeAll(() => {
      enabled = false;
    });

    it.each([
      ['post', '/tezkor/quote'],
      ['post', '/tezkor/orders'],
      ['get', '/tezkor/orders'],
      ['get', '/tezkor/orders/5'],
      ['patch', '/tezkor/orders/5'],
      ['get', '/tezkor/orders/5/cancel/preview'],
      ['post', '/tezkor/orders/5/cancel'],
      ['post', '/tezkor/orders/5/changes/7/confirm'],
      ['get', '/tezkor/pickup-points'],
      ['post', '/tezkor/pickup-points'],
      ['delete', '/tezkor/pickup-points/3'],
      ['get', '/tezkor/drafts'],
      ['post', '/tezkor/drafts/5/submit'],
    ] as const)(
      '⭐ %s %s — 404, servisga hech narsa ketmaydi',
      async (method, path) => {
        const res = await request(http())
          [method](path)
          .set('x-test-role', 'market')
          .set('Idempotency-Key', 'k-1')
          .send(ORDER_BODY);
        expect(res.status).toBe(404);
        expect(res.body.message).toBe(`Cannot ${method.toUpperCase()} ${path}`);
        expect(orderSend).not.toHaveBeenCalled();
        expect(identitySend).not.toHaveBeenCalled();
      },
    );
  });

  describe('TEZKOR_ENABLED=true', () => {
    beforeAll(() => {
      enabled = true;
    });

    it('⭐ yaratish: market_id tokendan, Idempotency-Key → idem:<user>:<sha256>', async () => {
      const res = await request(http())
        .post('/tezkor/orders')
        .set('x-test-role', 'market')
        .set('x-test-user', '11')
        .set('Idempotency-Key', 'form-1')
        .send(ORDER_BODY);
      expect(res.status).toBe(201);
      expect(orderSend).toHaveBeenCalledTimes(1);
      const [pattern, payload] = orderSend.mock.calls[0];
      expect(pattern).toEqual({ cmd: CMD.create });
      expect(payload.market_id).toBe('11');
      expect(payload.request_id).toMatch(/^idem:11:[0-9a-f]{64}$/);
      expect(payload.order.recipient.phone).toBe('+998901234567');
      expect(payload.order).not.toHaveProperty('market_id');
    });

    it('⭐ tanadagi market_id — 400 (ishonilmaydi), servisga ketmaydi', async () => {
      const res = await request(http())
        .post('/tezkor/orders')
        .set('x-test-role', 'market')
        .set('Idempotency-Key', 'form-2')
        .send({ ...ORDER_BODY, market_id: '99' });
      expect(res.status).toBe(400);
      expect(orderSend).not.toHaveBeenCalled();
    });

    it('Idempotency-Key siz yaratish / bekor / tahrir — 400', async () => {
      const create = await request(http())
        .post('/tezkor/orders')
        .set('x-test-role', 'market')
        .send(ORDER_BODY);
      const cancel = await request(http())
        .post('/tezkor/orders/5/cancel')
        .set('x-test-role', 'market')
        .send({ reason_code: 'changed_mind' });
      const patch = await request(http())
        .patch('/tezkor/orders/5')
        .set('x-test-role', 'market')
        .send({ courier_note: 'qo‘ng‘iroq qiling' });
      expect([create.status, cancel.status, patch.status]).toEqual([
        400, 400, 400,
      ]);
      expect(orderSend).not.toHaveBeenCalled();
    });

    it('⭐ MARKET: ?market_id=99 bilan ham faqat o‘z marketi (11) so‘raladi', async () => {
      const res = await request(http())
        .get('/tezkor/orders/5?market_id=99')
        .set('x-test-role', 'market')
        .set('x-test-user', '11');
      expect(res.status).toBe(200);
      expect(orderSend).toHaveBeenCalledWith(
        { cmd: CMD.get },
        { id: '5', market_id: '11' },
      );
    });

    it('⭐ boshqa do‘kon buyurtmasi — servis 404 (CITY_ORDER_NOT_FOUND) o‘tadi', async () => {
      const res = await request(http())
        .get('/tezkor/orders/999')
        .set('x-test-role', 'market')
        .set('x-test-user', '11');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('CITY_ORDER_NOT_FOUND');
    });

    it('⭐ operator: begona market tanlovi — 403, servisga ketmaydi', async () => {
      const res = await request(http())
        .get('/tezkor/orders/5?market_id=12')
        .set('x-test-role', 'market_operator')
        .set('x-test-user', '30');
      expect(res.status).toBe(403);
      expect(orderSend).not.toHaveBeenCalled();
    });

    it('operator (2 market): ro‘yxat — ikkala market; yozish tanlovsiz — 400', async () => {
      const list = await request(http())
        .get('/tezkor/orders?status=searching')
        .set('x-test-role', 'market_operator')
        .set('x-test-user', '40');
      expect(list.status).toBe(200);
      expect(orderSend).toHaveBeenCalledWith(
        { cmd: CMD.list },
        { status: 'searching', market_ids: ['11', '12'] },
      );
      orderSend.mockClear();
      const create = await request(http())
        .post('/tezkor/orders')
        .set('x-test-role', 'market_operator')
        .set('x-test-user', '40')
        .set('Idempotency-Key', 'form-3')
        .send(ORDER_BODY);
      expect(create.status).toBe(400);
      expect(orderSend).not.toHaveBeenCalled();
      const picked = await request(http())
        .post('/tezkor/orders?market_id=12')
        .set('x-test-role', 'market_operator')
        .set('x-test-user', '40')
        .set('Idempotency-Key', 'form-3')
        .send(ORDER_BODY);
      expect(picked.status).toBe(201);
      expect(orderSend.mock.calls[0][1].market_id).toBe('12');
    });

    it('hub roli (admin, courier) — 403', async () => {
      for (const role of ['admin', 'courier']) {
        const res = await request(http())
          .get('/tezkor/orders')
          .set('x-test-role', role);
        expect(res.status).toBe(403);
      }
      expect(orderSend).not.toHaveBeenCalled();
    });

    it('bekor qilish: sabab majburiy (400), to‘g‘ri so‘rov — market tokendan', async () => {
      const bad = await request(http())
        .post('/tezkor/orders/5/cancel')
        .set('x-test-role', 'market')
        .set('Idempotency-Key', 'c-1')
        .send({});
      expect(bad.status).toBe(400);
      const ok = await request(http())
        .post('/tezkor/orders/5/cancel')
        .set('x-test-role', 'market')
        .set('x-test-user', '11')
        .set('Idempotency-Key', 'c-1')
        .send({ reason_code: 'changed_mind', expected_version: 2 });
      expect(ok.status).toBe(200);
      const [pattern, payload] = orderSend.mock.calls[0];
      expect(pattern).toEqual({ cmd: CMD.cancel });
      expect(payload).toMatchObject({
        id: '5',
        market_id: '11',
        reason_code: 'changed_mind',
        expected_version: 2,
      });
    });

    it('olish nuqtasi va qoralama: market tokendan, tana uzatiladi', async () => {
      const point = await request(http())
        .post('/tezkor/pickup-points')
        .set('x-test-role', 'market')
        .set('x-test-user', '11')
        .send({
          name: 'Do‘kon',
          address: 'Chilonzor 1',
          lat: 41.28,
          lng: 69.2,
        });
      expect(point.status).toBe(201);
      expect(orderSend.mock.calls[0][0]).toEqual({
        cmd: CMD.pickupPointCreate,
      });
      expect(orderSend.mock.calls[0][1]).toMatchObject({
        market_id: '11',
        point: { name: 'Do‘kon' },
      });
      orderSend.mockClear();
      const submit = await request(http())
        .post('/tezkor/drafts/5/submit')
        .set('x-test-role', 'market')
        .set('x-test-user', '11')
        .set('Idempotency-Key', 'd-1')
        .send({});
      expect(submit.status).toBe(201);
      expect(orderSend.mock.calls[0][1]).toMatchObject({
        id: '5',
        market_id: '11',
        request_id: expect.stringMatching(/^idem:11:/),
      });
    });
  });
});
