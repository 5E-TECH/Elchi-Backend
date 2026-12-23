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
import { ThrottlerModule } from '@nestjs/throttler';
import { NEVER, of, throwError } from 'rxjs';
import request from 'supertest';
import { AllExceptionsFilter, TEZKOR_DISPATCH_CMD as CMD } from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  TezkorCourierGatewayController,
  TezkorDispatchSwitchesGatewayController,
} from './tezkor-dispatch-gateway.controller';

/**
 * Elchi Tezkor (BE-03 PR-A) — gateway: kuryer smenasi / GPS va pauza
 * kalitlari.
 *  - `TEZKOR_ENABLED=false` — hamma yangi yo'l 404, dispatch'ga hech narsa;
 *  - kuryer yo'llari faqat COURIER, `courier_id` faqat tokendan;
 *  - status o'zgartiruvchilar `Idempotency-Key` siz — 400;
 *  - pauza: ko'rish — dispetcher, yoqish/o'chirish — katta dispetcher/admin;
 *  - GPS: ≤ 20 nuqta, kuryer bo'yicha limit (429), 5 s taym-aut (504);
 *  - servis xatosi (`TEZKOR_COURIER_NOT_APPROVED`) kod va `reason` bilan o'tadi.
 */
const PREFLIGHT = {
  device_id: 'dev-0001',
  app_version: '1.4.2',
  location_permission: 'always',
  gps_enabled: true,
  gps_accuracy_m: 9,
  notifications_enabled: true,
  battery_optimization_disabled: true,
  autostart_enabled: null,
  battery_pct: 80,
  mock_location: false,
};
const POINT = {
  lat: 41.311081,
  lng: 69.240562,
  accuracy_m: 8,
  device_time: '2026-12-23T07:00:00.000Z',
};

describe('Tezkor BE-03 PR-A — gateway kuryer va pauza kalitlari', () => {
  let app: INestApplication;
  let enabled = false;
  let gpsLimit = 1000;
  const dispatchSend = jest.fn((pattern: { cmd: string }, payload: any) => {
    if (pattern.cmd === CMD.shiftStart && payload?.courier_id === '66') {
      return throwError(() => ({
        statusCode: 403,
        message: 'Elchi Tezkor arizangiz tasdiqlanmagan',
        code: 'TEZKOR_COURIER_NOT_APPROVED',
        reason: 'application_not_approved',
        internal: 'yashirin',
      }));
    }
    if (pattern.cmd === CMD.locationIngest && payload?.courier_id === '55') {
      return NEVER;
    }
    return of({ statusCode: 200, message: 'ok', data: { ok: true } });
  });
  const http = () => app.getHttpServer() as Parameters<typeof request>[0];
  const as = (
    req: request.Test,
    role: string,
    user = '77',
    key?: string,
  ): request.Test => {
    let r = req.set('x-test-role', role).set('x-test-user', user);
    if (key) r = r.set('Idempotency-Key', key);
    return r;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { name: 'default', ttl: 60_000, limit: 1000 },
        ]),
      ],
      controllers: [
        TezkorCourierGatewayController,
        TezkorDispatchSwitchesGatewayController,
      ],
      providers: [
        { provide: 'DISPATCH', useValue: { send: dispatchSend } },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'TEZKOR_ENABLED'
                ? enabled
                : key === 'TEZKOR_GPS_THROTTLE_LIMIT'
                  ? gpsLimit
                  : undefined,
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
            sub: req.headers['x-test-user'] ?? '77',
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
    dispatchSend.mockClear();
  });

  describe('TEZKOR_ENABLED=false (sukut)', () => {
    beforeAll(() => {
      enabled = false;
    });

    it.each([
      ['get', '/tezkor/courier/state'],
      ['post', '/tezkor/courier/shift/preflight'],
      ['post', '/tezkor/courier/shift/start'],
      ['post', '/tezkor/courier/shift/end'],
      ['post', '/tezkor/courier/shift/break/start'],
      ['post', '/tezkor/courier/shift/break/end'],
      ['post', '/tezkor/courier/locations'],
      ['get', '/tezkor/dispatch/switches'],
      ['post', '/tezkor/dispatch/switches'],
      ['post', '/tezkor/dispatch/switches/5/end'],
      ['delete', '/tezkor/dispatch/switches/5'],
    ] as const)('%s %s — 404', async (method, path) => {
      await as(request(http())[method](path), 'courier', '77', 'k1').expect(
        404,
      );
      expect(dispatchSend).not.toHaveBeenCalled();
    });
  });

  describe('TEZKOR_ENABLED=true', () => {
    beforeAll(() => {
      enabled = true;
    });

    it('⭐ kuryer yo‘llari faqat COURIER (do‘kon, dispetcher — 403)', async () => {
      for (const role of ['market', 'dispatcher', 'admin']) {
        await as(request(http()).get('/tezkor/courier/state'), role).expect(
          403,
        );
      }
      expect(dispatchSend).not.toHaveBeenCalled();
    });

    it('⭐ holat — courier_id tokendan', async () => {
      await as(
        request(http()).get('/tezkor/courier/state'),
        'courier',
        '77',
      ).expect(200);
      expect(dispatchSend).toHaveBeenCalledWith(
        { cmd: CMD.courierState },
        { courier_id: '77' },
      );
    });

    it('preflight: qurilma hisoboti `device` ichida; kalit ixtiyoriy', async () => {
      await as(
        request(http()).post('/tezkor/courier/shift/preflight'),
        'courier',
      )
        .send(PREFLIGHT)
        .expect(200);
      const [, payload] = dispatchSend.mock.calls[0];
      expect(payload).toEqual({ courier_id: '77', device: PREFLIGHT });
      dispatchSend.mockClear();
      await as(
        request(http()).post('/tezkor/courier/shift/preflight'),
        'courier',
        '77',
        'pf-1',
      )
        .send(PREFLIGHT)
        .expect(200);
      expect(dispatchSend.mock.calls[0][1].request_id).toMatch(
        /^idem:77:[0-9a-f]{64}$/,
      );
    });

    it('preflight: noto‘g‘ri tana — 400 (servisga yetmaydi)', async () => {
      for (const body of [
        { ...PREFLIGHT, location_permission: 'sometimes' },
        { ...PREFLIGHT, battery_pct: 101 },
        { ...PREFLIGHT, device_id: 'x' },
        { ...PREFLIGHT, courier_id: '5' },
      ]) {
        await as(
          request(http()).post('/tezkor/courier/shift/preflight'),
          'courier',
        )
          .send(body)
          .expect(400);
      }
      expect(dispatchSend).not.toHaveBeenCalled();
    });

    it.each([
      '/tezkor/courier/shift/start',
      '/tezkor/courier/shift/end',
      '/tezkor/courier/shift/break/start',
      '/tezkor/courier/shift/break/end',
    ])('⭐ %s — Idempotency-Key siz 400', async (path) => {
      await as(request(http()).post(path), 'courier')
        .send(
          path.endsWith('start') && !path.includes('break')
            ? { device_id: 'dev-0001' }
            : {},
        )
        .expect(400);
      expect(dispatchSend).not.toHaveBeenCalled();
    });

    it('smena ochish: tana + tokendagi courier_id + request_id', async () => {
      await as(
        request(http()).post('/tezkor/courier/shift/start'),
        'courier',
        '77',
        'start-1',
      )
        .send({ device_id: 'dev-0001', app_version: '1.4.2' })
        .expect(201);
      expect(dispatchSend).toHaveBeenCalledWith(
        { cmd: CMD.shiftStart },
        {
          device_id: 'dev-0001',
          app_version: '1.4.2',
          courier_id: '77',
          request_id: expect.stringMatching(/^idem:77:[0-9a-f]{64}$/),
        },
      );
    });

    it('⭐ servis 403 — kod va `reason` o‘tadi, ichki maydon yo‘q', async () => {
      const res = await as(
        request(http()).post('/tezkor/courier/shift/start'),
        'courier',
        '66',
        'start-2',
      )
        .send({ device_id: 'dev-0001' })
        .expect(403);
      expect(res.body).toMatchObject({
        code: 'TEZKOR_COURIER_NOT_APPROVED',
        reason: 'application_not_approved',
      });
      expect(JSON.stringify(res.body)).not.toContain('yashirin');
    });

    it('⭐ GPS: ≤ 20 nuqta, nuqta qiymatlari faqat turi bo‘yicha', async () => {
      await as(request(http()).post('/tezkor/courier/locations'), 'courier')
        .send({ points: Array.from({ length: 21 }, () => POINT) })
        .expect(400);
      await as(request(http()).post('/tezkor/courier/locations'), 'courier')
        .send({ points: [{ ...POINT, device_time: 'kecha' }] })
        .expect(400);
      expect(dispatchSend).not.toHaveBeenCalled();
      // Chegaradan tashqari qiymat (lat 95) — servis o'zi rad etadi, 400 emas.
      await as(request(http()).post('/tezkor/courier/locations'), 'courier')
        .send({ points: [POINT, { ...POINT, lat: 95, accuracy_m: 5000 }] })
        .expect(200);
      expect(dispatchSend).toHaveBeenCalledWith(
        { cmd: CMD.locationIngest },
        {
          courier_id: '77',
          points: [POINT, { ...POINT, lat: 95, accuracy_m: 5000 }],
        },
      );
    });

    it('⭐ GPS: kuryer bo‘yicha limit — 429 (boshqa kuryerga ta’sir qilmaydi)', async () => {
      gpsLimit = 2;
      try {
        for (let i = 0; i < 2; i += 1) {
          await as(
            request(http()).post('/tezkor/courier/locations'),
            'courier',
            '88',
          )
            .send({ points: [] })
            .expect(200);
        }
        await as(
          request(http()).post('/tezkor/courier/locations'),
          'courier',
          '88',
        )
          .send({ points: [] })
          .expect(429);
        await as(
          request(http()).post('/tezkor/courier/locations'),
          'courier',
          '89',
        )
          .send({ points: [] })
          .expect(200);
      } finally {
        gpsLimit = 1000;
      }
    });

    it('GPS: dispatch 5 s ichida javob bermasa — 504', async () => {
      const started = Date.now();
      await as(
        request(http()).post('/tezkor/courier/locations'),
        'courier',
        '55',
      )
        .send({ points: [POINT] })
        .expect(504);
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
    }, 15_000);

    it('⭐ pauza: ro‘yxat — dispetcher; yoqish — faqat katta dispetcher/admin', async () => {
      await as(request(http()).get('/tezkor/dispatch/switches'), 'dispatcher')
        .query({ status: 'all', limit: 20 })
        .expect(200);
      expect(dispatchSend).toHaveBeenCalledWith(
        { cmd: CMD.switchList },
        { status: 'all', limit: 20 },
      );
      await as(
        request(http()).get('/tezkor/dispatch/switches'),
        'courier',
      ).expect(403);
      const body = {
        scope: 'express',
        reason_internal: 'Kuryerlar yetishmayapti',
        public_text_key: 'high_demand',
        duration_minutes: 30,
      };
      await as(
        request(http()).post('/tezkor/dispatch/switches'),
        'dispatcher',
        '9',
        'sw-1',
      )
        .send(body)
        .expect(403);
      dispatchSend.mockClear();
      await as(
        request(http()).post('/tezkor/dispatch/switches'),
        'senior_dispatcher',
        '9',
        'sw-1',
      )
        .send(body)
        .expect(201);
      expect(dispatchSend).toHaveBeenCalledWith(
        { cmd: CMD.switchSet },
        {
          ...body,
          requester: { id: '9', roles: ['senior_dispatcher'] },
          request_id: expect.stringMatching(/^idem:9:[0-9a-f]{64}$/),
        },
      );
    });

    it('pauza: ruxsatsiz matn kaliti / sababsiz / kalitsiz — 400', async () => {
      for (const [body, key] of [
        [
          { scope: 'all', reason_internal: 'abc', public_text_key: 'custom' },
          'k',
        ],
        [{ scope: 'all', public_text_key: 'temporary' }, 'k'],
        [
          {
            scope: 'all',
            reason_internal: 'abc',
            public_text_key: 'temporary',
          },
          undefined,
        ],
      ] as const) {
        await as(
          request(http()).post('/tezkor/dispatch/switches'),
          'admin',
          '9',
          key,
        )
          .send(body)
          .expect(400);
      }
      expect(dispatchSend).not.toHaveBeenCalled();
    });

    it('pauzani tugatish: POST :id/end va DELETE :id — bir xil buyruq', async () => {
      await as(
        request(http()).post('/tezkor/dispatch/switches/5/end'),
        'admin',
        '9',
        'end-1',
      )
        .send({ note: 'Yetarli' })
        .expect(200);
      await as(
        request(http()).delete('/tezkor/dispatch/switches/5'),
        'senior_dispatcher',
        '9',
        'end-2',
      ).expect(200);
      expect(dispatchSend.mock.calls.map(([p]) => p.cmd)).toEqual([
        CMD.switchClear,
        CMD.switchClear,
      ]);
      expect(dispatchSend.mock.calls[0][1]).toMatchObject({
        id: '5',
        note: 'Yetarli',
      });
      await as(
        request(http()).post('/tezkor/dispatch/switches/abc/end'),
        'admin',
        '9',
        'end-3',
      ).expect(400);
      await as(
        request(http()).delete('/tezkor/dispatch/switches/5'),
        'dispatcher',
        '9',
        'end-4',
      ).expect(403);
    });
  });
});
