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
import {
  AllExceptionsFilter,
  TEZKOR_CITY_ADMIN_CMD as ADMIN,
  TEZKOR_CITY_ORDER_CMD as CMD,
  TEZKOR_SETTINGS_CMD,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TezkorAdminGatewayController } from './tezkor-admin-gateway.controller';
import { TezkorCityLabelsGatewayController } from './tezkor-city-labels-gateway.controller';
import { TezkorCityOrdersGatewayController } from './tezkor-city-gateway.controller';
import { TezkorProductsGatewayController } from './tezkor-products-gateway.controller';

/**
 * Elchi Tezkor (BE-02 PR-C) — gateway: admin (tarif, hudud, zaxira masofa,
 * kalendar/cut-off), yorliq PDF, oluvchi qidiruvi, «Mening tovarlarim».
 *  - `TEZKOR_ENABLED=false` — hammasi 404, servisga hech narsa;
 *  - rollar: tarif/hudud — admin, superadmin (moliya — faqat o'qish);
 *    yorliq/qidiruv/tovar — market, market_operator;
 *  - `market_id` faqat tokendan; `GET /tezkor/orders/labels` ni
 *    `GET /tezkor/orders/:id` ushlab qolmaydi.
 */
const PARAMS = {
  base_price: 15000,
  base_km: 3,
  per_km: 2000,
  min_price: 15000,
  max_distance_km: 40,
  size_m_surcharge: 5000,
  size_l_surcharge: 10000,
  express_coefficient: 1.5,
  cod_commission_pct: 0,
  late_cancel_fee: 5000,
  cancel_grace_minutes: 3,
  call_fee: 8000,
};
const LABEL = {
  order_id: '1024',
  order_number: 'ET-1024',
  qr_payload: 'ETL1:abcdefghijklmnopqrstuv',
  market_id: '11',
  market_order_ref: 'A-77',
  recipient_name: 'Азиза Каримова',
  dropoff_address: 'Chilonzor 9, 12-uy',
  dropoff_district_id: '5',
  pickup_name: 'Do‘kon',
  pickup_address: 'Chilonzor 1',
  size_class: 'M',
  service_level: 'express',
  cod_amount: 300000,
  created_at: '2026-12-23T07:00:00.000Z',
};

describe('Tezkor BE-02 PR-C — gateway admin, yorliq, qidiruv, tovarlar', () => {
  let app: INestApplication;
  let enabled = false;
  const orderSend = jest.fn((pattern: { cmd: string }, payload: any) => {
    if (pattern.cmd === CMD.labelData) {
      return of({
        statusCode: 200,
        data: (payload.ids as string[]).map((id) => ({
          ...LABEL,
          order_id: id,
          order_number: `ET-${id}`,
        })),
      });
    }
    if (pattern.cmd === TEZKOR_SETTINGS_CMD.get) {
      return of({
        statusCode: 200,
        data: { group: payload.group, active: { group: payload.group } },
      });
    }
    return of({ statusCode: 200, message: 'ok', data: { ok: true } });
  });
  const logisticsSend = jest.fn((pattern: { cmd: string }) => {
    if (pattern.cmd === 'logistics.district.find_by_id') {
      return throwError(() => new Error('logistics down'));
    }
    return of({ statusCode: 200, message: 'ok', data: { ok: true } });
  });
  const financeSend = jest.fn(() =>
    of({ statusCode: 200, data: { items: [] } }),
  );
  const catalogSend = jest.fn(() => of({ data: [], total: 0 }));
  const identitySend = jest.fn((_pattern: { cmd: string }, payload: any) =>
    of({
      statusCode: 200,
      data: {
        id: payload?.id,
        role: 'market_operator',
        operator_markets: [
          { market_id: '11', status: 'active', is_primary: true },
        ],
      },
    }),
  );
  const http = () => app.getHttpServer() as Parameters<typeof request>[0];
  const sentTo = (mock: jest.Mock, cmd: string) =>
    (mock.mock.calls as Array<[{ cmd: string }, any]>).filter(
      ([pattern]) => pattern.cmd === cmd,
    );

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        TezkorAdminGatewayController,
        // Modul tartibi: yorliqlar `orders/:id` dan oldin.
        TezkorCityLabelsGatewayController,
        TezkorProductsGatewayController,
        TezkorCityOrdersGatewayController,
      ],
      providers: [
        { provide: 'ORDER', useValue: { send: orderSend } },
        { provide: 'LOGISTICS', useValue: { send: logisticsSend } },
        { provide: 'FINANCE', useValue: { send: financeSend } },
        { provide: 'CATALOG', useValue: { send: catalogSend } },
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
    for (const mock of [
      orderSend,
      logisticsSend,
      financeSend,
      catalogSend,
      identitySend,
    ]) {
      mock.mockClear();
    }
  });

  describe('TEZKOR_ENABLED=false (sukut)', () => {
    beforeAll(() => {
      enabled = false;
    });

    it.each([
      ['get', '/tezkor/admin/tariffs', 'admin'],
      ['get', '/tezkor/admin/tariffs/3', 'admin'],
      ['post', '/tezkor/admin/tariffs', 'admin'],
      ['post', '/tezkor/admin/tariffs/calculate', 'admin'],
      ['get', '/tezkor/admin/service-area', 'admin'],
      ['put', '/tezkor/admin/service-area', 'admin'],
      ['get', '/tezkor/admin/fallback-distances', 'admin'],
      ['put', '/tezkor/admin/fallback-distances', 'admin'],
      ['get', '/tezkor/admin/calendar', 'admin'],
      ['put', '/tezkor/admin/calendar', 'admin'],
      ['put', '/tezkor/admin/cutoff', 'admin'],
      ['get', '/tezkor/orders/labels?ids=1', 'market'],
      ['get', '/tezkor/orders/5/label', 'market'],
      ['get', '/tezkor/recipients/lookup?phone=901234567', 'market'],
      ['get', '/tezkor/products', 'market'],
      ['patch', '/tezkor/products/5', 'market'],
    ] as const)(
      '⭐ %s %s — 404, servisga hech narsa ketmaydi',
      async (method, path, role) => {
        const res = await request(http())
          [method](path)
          .set('x-test-role', role)
          .send({});
        expect(res.status).toBe(404);
        expect(res.body.message).toBe(
          `Cannot ${method.toUpperCase()} ${path.split('?')[0]}`,
        );
        for (const mock of [
          orderSend,
          logisticsSend,
          financeSend,
          catalogSend,
          identitySend,
        ]) {
          expect(mock).not.toHaveBeenCalled();
        }
      },
    );
  });

  describe('TEZKOR_ENABLED=true', () => {
    beforeAll(() => {
      enabled = true;
    });

    describe('tarif', () => {
      it('⭐ admin taklif qiladi → logistics `tariff.propose`, so‘rovchi tokendan', async () => {
        const res = await request(http())
          .post('/tezkor/admin/tariffs')
          .set('x-test-role', 'admin')
          .set('x-test-user', '7')
          .send({
            params: PARAMS,
            effective_from: '2027-01-01T00:00:00+05:00',
            reason: 'Yanvardan yangi tarif',
          });
        expect(res.status).toBe(201);
        const [[, payload]] = sentTo(logisticsSend, ADMIN.tariffPropose);
        expect(payload).toEqual({
          params: PARAMS,
          effective_from: '2027-01-01T00:00:00+05:00',
          reason: 'Yanvardan yangi tarif',
          requester: { id: '7', roles: ['admin'] },
        });
      });

      it.each(['finance', 'market', 'courier'])(
        '⭐ %s taklif qila olmaydi — 403',
        async (role) => {
          const res = await request(http())
            .post('/tezkor/admin/tariffs')
            .set('x-test-role', role)
            .send({ params: PARAMS, reason: 'Yangi tarif kerak' });
          expect(res.status).toBe(403);
          expect(logisticsSend).not.toHaveBeenCalled();
        },
      );

      it('moliya ro‘yxatni ko‘radi; market — 403', async () => {
        const ok = await request(http())
          .get('/tezkor/admin/tariffs?status=pending&limit=5')
          .set('x-test-role', 'finance');
        expect(ok.status).toBe(200);
        expect(sentTo(logisticsSend, ADMIN.tariffList)[0][1]).toEqual({
          status: 'pending',
          limit: 5,
        });
        const denied = await request(http())
          .get('/tezkor/admin/tariffs')
          .set('x-test-role', 'market');
        expect(denied.status).toBe(403);
      });

      it.each([
        ['sabab yo‘q', { params: PARAMS }],
        ['params obyekt emas', { params: [1], reason: 'Yangi tarif' }],
        [
          'effective_from sana emas',
          { params: PARAMS, reason: 'Yangi tarif', effective_from: 'ertaga' },
        ],
        [
          'noma’lum maydon',
          { params: PARAMS, reason: 'Yangi tarif', status: 'approved' },
        ],
      ])('taklif: %s — 400', async (_name, body) => {
        const res = await request(http())
          .post('/tezkor/admin/tariffs')
          .set('x-test-role', 'admin')
          .send(body);
        expect(res.status).toBe(400);
        expect(logisticsSend).not.toHaveBeenCalled();
      });

      it('servis xatosi kodi bilan o‘tadi (409 CITY_TARIFF_PENDING_EXISTS)', async () => {
        logisticsSend.mockImplementationOnce(() =>
          throwError(() => ({
            statusCode: 409,
            message: 'Tasdiq kutayotgan tarif qoralamasi bor',
            code: 'CITY_TARIFF_PENDING_EXISTS',
            tariff_version_id: '4',
            approval_id: '12',
          })),
        );
        const res = await request(http())
          .post('/tezkor/admin/tariffs')
          .set('x-test-role', 'superadmin')
          .send({ params: PARAMS, reason: 'Yangi tarif' });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({
          code: 'CITY_TARIFF_PENDING_EXISTS',
          tariff_version_id: '4',
          approval_id: '12',
        });
      });

      it('kalkulyator — 200, `tariffs/calculate` `tariffs/:id` ga tushmaydi', async () => {
        const res = await request(http())
          .post('/tezkor/admin/tariffs/calculate')
          .set('x-test-role', 'finance')
          .send({ params: PARAMS, distance_km: 7.5, size_class: 'L' });
        expect(res.status).toBe(200);
        expect(
          sentTo(logisticsSend, ADMIN.tariffCalculate)[0][1],
        ).toMatchObject({
          distance_km: 7.5,
          size_class: 'L',
        });
        const bad = await request(http())
          .get('/tezkor/admin/tariffs/abc')
          .set('x-test-role', 'admin');
        expect(bad.status).toBe(400);
      });
    });

    describe('hudud va zaxira masofa', () => {
      it('⭐ hudud PUT — logistics’ga poligon va so‘rovchi', async () => {
        const polygon = {
          type: 'Polygon',
          coordinates: [
            [
              [69.1, 41.2],
              [69.4, 41.2],
              [69.4, 41.4],
              [69.1, 41.2],
            ],
          ],
        };
        const res = await request(http())
          .put('/tezkor/admin/service-area')
          .set('x-test-role', 'admin')
          .set('x-test-user', '7')
          .send({ polygon, max_distance_km: 35 });
        expect(res.status).toBe(200);
        expect(sentTo(logisticsSend, ADMIN.serviceAreaPut)[0][1]).toEqual({
          polygon,
          max_distance_km: 35,
          requester: { id: '7', roles: ['admin'] },
        });
        const finance = await request(http())
          .put('/tezkor/admin/service-area')
          .set('x-test-role', 'finance')
          .send({ polygon });
        expect(finance.status).toBe(403);
      });

      it('⭐ zaxira masofa PUT: shakl tekshiruvi (0 m, id, bo‘sh) — 400; to‘g‘risi o‘tadi', async () => {
        for (const items of [
          [],
          [{ from_district_id: '1', to_district_id: '2', distance_m: 0 }],
          [{ from_district_id: 'x', to_district_id: '2', distance_m: 10 }],
        ]) {
          const res = await request(http())
            .put('/tezkor/admin/fallback-distances')
            .set('x-test-role', 'admin')
            .send({ items });
          expect(res.status).toBe(400);
        }
        expect(logisticsSend).not.toHaveBeenCalled();
        const ok = await request(http())
          .put('/tezkor/admin/fallback-distances')
          .set('x-test-role', 'admin')
          .send({
            items: [
              { from_district_id: '1', to_district_id: '2', distance_m: 5000 },
            ],
            symmetric: true,
          });
        expect(ok.status).toBe(200);
        expect(sentTo(logisticsSend, ADMIN.fallbackPut)[0][1]).toMatchObject({
          items: [
            { from_district_id: '1', to_district_id: '2', distance_m: 5000 },
          ],
          symmetric: true,
        });
      });
    });

    describe('kalendar va cut-off', () => {
      const CALENDAR = {
        work_start: '09:00',
        work_end: '21:00',
        working_weekdays: [1, 2, 3, 4, 5, 6],
        holidays: ['2027-01-01'],
      };

      it('⭐ PUT calendar → settings propose (guruh `calendar`), 201', async () => {
        const res = await request(http())
          .put('/tezkor/admin/calendar')
          .set('x-test-role', 'admin')
          .set('x-test-user', '7')
          .send({ calendar: CALENDAR, reason: 'Yangi yil bayrami' });
        expect(res.status).toBe(201);
        expect(sentTo(orderSend, TEZKOR_SETTINGS_CMD.propose)[0][1]).toEqual({
          group: 'calendar',
          payload: CALENDAR,
          reason: 'Yangi yil bayrami',
          requester: { id: '7', roles: ['admin'] },
        });
      });

      it.each([
        ['H:MM', { ...CALENDAR, work_start: '9:00' }],
        ['kun 8', { ...CALENDAR, working_weekdays: [8] }],
        ['sana format', { ...CALENDAR, holidays: ['01.01.2027'] }],
        ['noma’lum maydon', { ...CALENDAR, weekend: [7] }],
      ])('calendar: %s — 400 (servisga ketmaydi)', async (_name, calendar) => {
        const res = await request(http())
          .put('/tezkor/admin/calendar')
          .set('x-test-role', 'admin')
          .send({ calendar, reason: 'Yangi yil bayrami' });
        expect(res.status).toBe(400);
        expect(orderSend).not.toHaveBeenCalled();
      });

      it('PUT cutoff → guruh `cutoff`; GET calendar — ikkala guruh', async () => {
        const res = await request(http())
          .put('/tezkor/admin/cutoff')
          .set('x-test-role', 'superadmin')
          .send({
            cutoff: {
              standard_until: '18:00',
              standard_min_point_open_minutes: 60,
            },
            reason: 'Qishki jadval',
          });
        expect(res.status).toBe(201);
        expect(
          sentTo(orderSend, TEZKOR_SETTINGS_CMD.propose)[0][1],
        ).toMatchObject({
          group: 'cutoff',
          payload: {
            standard_until: '18:00',
            standard_min_point_open_minutes: 60,
          },
        });
        const view = await request(http())
          .get('/tezkor/admin/calendar')
          .set('x-test-role', 'finance');
        expect(view.status).toBe(200);
        expect(view.body.data).toEqual({
          calendar: { active: { group: 'calendar' }, pending: null },
          cutoff: { active: { group: 'cutoff' }, pending: null },
        });
      });
    });

    describe('yorliq', () => {
      it('⭐ bitta yorliq — PDF, market doirasi tokendan, tuman nomi fail-open', async () => {
        const res = await request(http())
          .get('/tezkor/orders/1024/label?format=58')
          .set('x-test-role', 'market')
          .set('x-test-user', '11')
          .buffer(true)
          .parse((response, callback) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => callback(null, Buffer.concat(chunks)));
          });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/pdf');
        expect(res.headers['content-disposition']).toContain('ET-1024.pdf');
        const body = res.body as Buffer;
        expect(body.subarray(0, 5).toString()).toBe('%PDF-');
        expect(sentTo(orderSend, CMD.labelData)[0][1]).toEqual({
          ids: ['1024'],
          market_id: '11',
        });
      });

      it('⭐ ommaviy: `orders/labels` — `orders/:id` ga tushmaydi; takror id bitta', async () => {
        const res = await request(http())
          .get('/tezkor/orders/labels?ids=7,8,7&format=a6')
          .set('x-test-role', 'market')
          .set('x-test-user', '11');
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/pdf');
        expect(sentTo(orderSend, CMD.labelData)[0][1]).toEqual({
          ids: ['7', '8'],
          market_id: '11',
        });
        expect(sentTo(orderSend, CMD.get)).toHaveLength(0);
      });

      it.each([
        ['/tezkor/orders/labels', 'ids yo‘q'],
        ['/tezkor/orders/labels?ids=0', 'id 0'],
        [
          `/tezkor/orders/labels?ids=${Array.from({ length: 51 }, (_, i) => i + 1).join(',')}`,
          '51 ta',
        ],
        ['/tezkor/orders/5/label?format=a4', 'format'],
        ['/tezkor/orders/5/label?market_id=abc', 'market_id'],
      ])('%s (%s) — 400', async (path) => {
        const res = await request(http())
          .get(path)
          .set('x-test-role', 'market');
        expect(res.status).toBe(400);
        expect(orderSend).not.toHaveBeenCalled();
      });

      it('begona buyurtma — servis 404 `CITY_ORDER_NOT_FOUND` (order_ids) o‘tadi', async () => {
        orderSend.mockImplementationOnce(() =>
          throwError(() => ({
            statusCode: 404,
            message: 'Tezkor buyurtma topilmadi',
            code: 'CITY_ORDER_NOT_FOUND',
            order_ids: ['9'],
          })),
        );
        const res = await request(http())
          .get('/tezkor/orders/labels?ids=8,9')
          .set('x-test-role', 'market');
        expect(res.status).toBe(404);
        expect(res.body).toMatchObject({
          code: 'CITY_ORDER_NOT_FOUND',
          order_ids: ['9'],
        });
      });

      it('admin yorliq ololmaydi (do‘kon yo‘li) — 403', async () => {
        const res = await request(http())
          .get('/tezkor/orders/5/label')
          .set('x-test-role', 'admin');
        expect(res.status).toBe(403);
      });
    });

    describe('oluvchi qidiruvi', () => {
      it('⭐ market: doira tokendan, telefon uzatiladi', async () => {
        const res = await request(http())
          .get('/tezkor/recipients/lookup?phone=%2B998901234567')
          .set('x-test-role', 'market')
          .set('x-test-user', '11');
        expect(res.status).toBe(200);
        expect(sentTo(orderSend, CMD.recipientsLookup)[0][1]).toEqual({
          phone: '+998901234567',
          market_id: '11',
        });
      });

      it('⭐ market boshqa `market_id` so‘rasa ham — o‘zinikiga qoladi', async () => {
        await request(http())
          .get('/tezkor/recipients/lookup?phone=901234567&market_id=12')
          .set('x-test-role', 'market')
          .set('x-test-user', '11');
        expect(sentTo(orderSend, CMD.recipientsLookup)[0][1]).toMatchObject({
          market_id: '11',
        });
      });

      it('operator — a’zolikdagi market; telefonsiz — 400', async () => {
        await request(http())
          .get('/tezkor/recipients/lookup?phone=901234567')
          .set('x-test-role', 'market_operator')
          .set('x-test-user', '40');
        expect(sentTo(orderSend, CMD.recipientsLookup)[0][1]).toMatchObject({
          market_id: '11',
        });
        const bad = await request(http())
          .get('/tezkor/recipients/lookup')
          .set('x-test-role', 'market');
        expect(bad.status).toBe(400);
      });
    });

    describe('«Mening tovarlarim»', () => {
      it('⭐ ro‘yxat — catalog find_all o‘z market id bilan', async () => {
        const res = await request(http())
          .get('/tezkor/products?search=Pepsi&limit=10')
          .set('x-test-role', 'market')
          .set('x-test-user', '11');
        expect(res.status).toBe(200);
        expect(catalogSend).toHaveBeenCalledWith(
          { cmd: 'catalog.product.find_all' },
          {
            query: {
              user_id: '11',
              search: 'Pepsi',
              page: undefined,
              limit: 10,
            },
          },
        );
      });

      it('⭐ PATCH — faqat fiskal maydonlar `update_own` ga; nom — 400', async () => {
        const ok = await request(http())
          .patch('/tezkor/products/501')
          .set('x-test-role', 'market')
          .set('x-test-user', '11')
          .send({
            mxik_code: '06402001001000000',
            vat_rate: 12,
            has_marking: true,
          });
        expect(ok.status).toBe(200);
        expect(catalogSend).toHaveBeenCalledWith(
          { cmd: 'catalog.product.update_own' },
          {
            id: '501',
            user_id: '11',
            dto: {
              mxik_code: '06402001001000000',
              vat_rate: 12,
              has_marking: true,
            },
            actor: { id: '11', role: 'market' },
          },
        );
        catalogSend.mockClear();
        for (const body of [
          { name: 'Yangi nom' },
          { mxik_code: '123' },
          { vat_rate: 101 },
          {},
        ]) {
          const res = await request(http())
            .patch('/tezkor/products/501')
            .set('x-test-role', 'market')
            .send(body);
          expect(res.status).toBe(400);
        }
        expect(catalogSend).not.toHaveBeenCalled();
      });
    });
  });
});
