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
  TEZKOR_DISPATCH_OFFER_CMD as CMD,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  TezkorCourierOffersGatewayController,
  TezkorDispatchJobsGatewayController,
} from './tezkor-dispatch-offers.controller';
import { TezkorSystemStatusService } from './tezkor-system-status.service';

/**
 * Elchi Tezkor (BE-03 PR-B) — gateway: kuryer takliflari va dispetcher ishlari.
 *  - `TEZKOR_ENABLED=false` — 404, dispatch'ga hech narsa;
 *  - kuryer yo'llari faqat COURIER, `courier_id` faqat tokendan; kalit
 *    ixtiyoriy (bo'lsa — `request_id`);
 *  - «Bajara olmayman» — sababsiz 400; qo'lda biriktirish — kalitsiz 400;
 *  - dispetcher yo'llari — dispetcher / katta dispetcher / admin; kuryer 403;
 *  - servis xatolari (`TEZKOR_OFFER_EXPIRED`, `TEZKOR_COURIER_NOT_ELIGIBLE`
 *    `reasons` bilan) o'tadi, ichki maydon yo'q.
 */
describe('Tezkor BE-03 PR-B — gateway takliflar va dispetcher ishlari', () => {
  let app: INestApplication;
  let enabled = false;
  const dispatchSend = jest.fn((pattern: { cmd: string }, payload: any) => {
    if (pattern.cmd === CMD.offerAccept && payload?.id === '13') {
      return throwError(() => ({
        statusCode: 409,
        message: 'Taklif muddati o‘tgan',
        code: CODES.OFFER_EXPIRED,
        internal: 'yashirin',
      }));
    }
    if (pattern.cmd === CMD.jobAssignManual && payload?.courier_id === '66') {
      return throwError(() => ({
        statusCode: 409,
        message: 'Kuryer mos emas',
        code: CODES.COURIER_NOT_ELIGIBLE,
        reasons: ['not_on_shift', 'busy'],
        internal: 'yashirin',
      }));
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
      controllers: [
        TezkorCourierOffersGatewayController,
        TezkorDispatchJobsGatewayController,
      ],
      providers: [
        { provide: 'DISPATCH', useValue: { send: dispatchSend } },
        { provide: 'ORDER', useValue: { send: jest.fn() } },
        // PR-C: J-35 — avtomatik tanlash yoqilgan (qo'lda rejim emas).
        {
          provide: TezkorSystemStatusService,
          useValue: { autoDispatchOff: () => false },
        },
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
      ['get', '/tezkor/courier/offers/current', 'courier'],
      ['post', '/tezkor/courier/offers/5/accept', 'courier'],
      ['post', '/tezkor/courier/offers/5/reject', 'courier'],
      ['post', '/tezkor/courier/orders/5/ack', 'courier'],
      ['post', '/tezkor/courier/orders/5/decline', 'courier'],
      ['get', '/tezkor/dispatch/jobs', 'dispatcher'],
      ['get', '/tezkor/dispatch/jobs/5', 'dispatcher'],
      ['post', '/tezkor/dispatch/jobs/5/assign', 'dispatcher'],
    ] as const)('%s %s — 404', async (method, path, role) => {
      await as(request(http())[method](path), role, '77', 'k1').expect(404);
      expect(dispatchSend).not.toHaveBeenCalled();
    });
  });

  describe('TEZKOR_ENABLED=true', () => {
    beforeAll(() => {
      enabled = true;
    });

    it('⭐ kuryer yo‘llari faqat COURIER; joriy taklif — courier_id tokendan', async () => {
      for (const role of ['market', 'dispatcher', 'admin']) {
        await as(
          request(http()).get('/tezkor/courier/offers/current'),
          role,
        ).expect(403);
      }
      expect(dispatchSend).not.toHaveBeenCalled();
      await as(
        request(http()).get('/tezkor/courier/offers/current'),
        'courier',
        '77',
      ).expect(200);
      expect(dispatchSend).toHaveBeenCalledWith(
        { cmd: CMD.offerCurrent },
        { courier_id: '77' },
      );
    });

    it('⭐ qabul: kalit ixtiyoriy; bo‘lsa — request_id (foydalanuvchiga bog‘langan)', async () => {
      await as(
        request(http()).post('/tezkor/courier/offers/81/accept'),
        'courier',
        '77',
      ).expect(200);
      expect(dispatchSend).toHaveBeenLastCalledWith(
        { cmd: CMD.offerAccept },
        { id: '81', courier_id: '77' },
      );
      await as(
        request(http()).post('/tezkor/courier/offers/81/accept'),
        'courier',
        '77',
        'acc-1',
      ).expect(200);
      const [, payload] = dispatchSend.mock.calls.at(-1)!;
      expect(payload).toMatchObject({ id: '81', courier_id: '77' });
      expect(String(payload.request_id)).toMatch(/^idem:77:/);
    });

    it('⭐ servis 409 OFFER_EXPIRED — kod o‘tadi, ichki maydon yo‘q', async () => {
      const res = await as(
        request(http()).post('/tezkor/courier/offers/13/accept'),
        'courier',
      ).expect(409);
      expect(res.body.code).toBe(CODES.OFFER_EXPIRED);
      expect(res.body.internal).toBeUndefined();
    });

    it('rad etish: sabab ixtiyoriy, faqat ruxsat etilganlari', async () => {
      await as(
        request(http()).post('/tezkor/courier/offers/81/reject'),
        'courier',
      ).expect(200);
      expect(dispatchSend).toHaveBeenLastCalledWith(
        { cmd: CMD.offerReject },
        { id: '81', courier_id: '77', reason: undefined },
      );
      await as(
        request(http()).post('/tezkor/courier/offers/81/reject'),
        'courier',
      )
        .send({ reason: 'too_much_cash' })
        .expect(200);
      expect(dispatchSend.mock.calls.at(-1)![1]).toMatchObject({
        reason: 'too_much_cash',
      });
      dispatchSend.mockClear();
      await as(
        request(http()).post('/tezkor/courier/offers/81/reject'),
        'courier',
      )
        .send({ reason: 'lazy' })
        .expect(400);
      expect(dispatchSend).not.toHaveBeenCalled();
    });

    it('⭐ «Ko‘rdim» va «Bajara olmayman» (sabab majburiy, izoh ≤ 500)', async () => {
      await as(
        request(http()).post('/tezkor/courier/orders/1201/ack'),
        'courier',
      ).expect(200);
      expect(dispatchSend).toHaveBeenLastCalledWith(
        { cmd: CMD.orderAck },
        { id: '1201', courier_id: '77' },
      );
      dispatchSend.mockClear();
      await as(
        request(http()).post('/tezkor/courier/orders/1201/decline'),
        'courier',
      )
        .send({})
        .expect(400);
      await as(
        request(http()).post('/tezkor/courier/orders/1201/decline'),
        'courier',
      )
        .send({ reason: 'personal', comment: 'x'.repeat(501) })
        .expect(400);
      expect(dispatchSend).not.toHaveBeenCalled();
      await as(
        request(http()).post('/tezkor/courier/orders/1201/decline'),
        'courier',
        '77',
        'dec-1',
      )
        .send({ reason: 'transport_broken', comment: 'Shina' })
        .expect(200);
      expect(dispatchSend.mock.calls.at(-1)![1]).toMatchObject({
        id: '1201',
        courier_id: '77',
        reason: 'transport_broken',
        comment: 'Shina',
      });
    });

    it('⭐ dispetcher yo‘llari: kuryer / do‘kon — 403; ro‘yxat filtrlari', async () => {
      for (const role of ['courier', 'market']) {
        await as(request(http()).get('/tezkor/dispatch/jobs'), role).expect(
          403,
        );
      }
      expect(dispatchSend).not.toHaveBeenCalled();
      await as(
        request(http()).get(
          '/tezkor/dispatch/jobs?status=searching&escalated=true&page=2&limit=10',
        ),
        'dispatcher',
      ).expect(200);
      expect(dispatchSend).toHaveBeenLastCalledWith(
        { cmd: CMD.jobList },
        { status: 'searching', escalated: true, page: 2, limit: 10 },
      );
      await as(
        request(http()).get('/tezkor/dispatch/jobs?limit=500'),
        'dispatcher',
      ).expect(400);
      await as(
        request(http()).get('/tezkor/dispatch/jobs/1201'),
        'senior_dispatcher',
      ).expect(200);
      expect(dispatchSend).toHaveBeenLastCalledWith(
        { cmd: CMD.jobGet },
        { id: '1201' },
      );
    });

    it('⭐ qo‘lda biriktirish: kalit majburiy, requester tokendan; COURIER_NOT_ELIGIBLE `reasons` bilan', async () => {
      await as(
        request(http()).post('/tezkor/dispatch/jobs/1201/assign'),
        'dispatcher',
      )
        .send({ courier_id: '305' })
        .expect(400);
      await as(
        request(http()).post('/tezkor/dispatch/jobs/1201/assign'),
        'dispatcher',
        '90',
        'asg-1',
      )
        .send({ courier_id: 'abc' })
        .expect(400);
      expect(dispatchSend).not.toHaveBeenCalled();

      await as(
        request(http()).post('/tezkor/dispatch/jobs/1201/assign'),
        'senior_dispatcher',
        '91',
        'asg-2',
      )
        .send({ courier_id: '305', cash_override_reason: 'Kassaga yo‘lda' })
        .expect(200);
      const [pattern, payload] = dispatchSend.mock.calls.at(-1)!;
      expect(pattern).toEqual({ cmd: CMD.jobAssignManual });
      expect(payload).toMatchObject({
        id: '1201',
        courier_id: '305',
        cash_override_reason: 'Kassaga yo‘lda',
        requester: { id: '91', roles: ['senior_dispatcher'] },
      });
      expect(String(payload.request_id)).toMatch(/^idem:91:/);

      const res = await as(
        request(http()).post('/tezkor/dispatch/jobs/1201/assign'),
        'dispatcher',
        '90',
        'asg-3',
      )
        .send({ courier_id: '66' })
        .expect(409);
      expect(res.body).toMatchObject({
        code: CODES.COURIER_NOT_ELIGIBLE,
        reasons: ['not_on_shift', 'busy'],
      });
      expect(res.body.internal).toBeUndefined();
    });
  });
});
