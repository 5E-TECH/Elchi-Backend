/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import 'reflect-metadata';
import {
  ExecutionContext,
  INestApplication,
  Logger,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { type Observable, of, throwError } from 'rxjs';
import request from 'supertest';
import {
  AllExceptionsFilter,
  MANUAL_MODE_LEASE_SECONDS,
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_DISPATCH_OFFER_CMD as CMD,
  TEZKOR_DISPATCH_SYSTEM_CMD as SYS,
  TEZKOR_SYSTEM_STATUS_EVENT,
} from '@app/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  TezkorDispatchJobsGatewayController,
  TezkorDispatchMonitorGatewayController,
  TezkorSystemGatewayController,
} from './tezkor-dispatch-offers.controller';
import { TezkorSystemStatusService } from './tezkor-system-status.service';

/**
 * Elchi Tezkor (BE-03 PR-C) — J-35 / DP-09 gateway tomoni:
 *  - sog'liq kuzatuvi: 2 ketma-ket xato → `auto_dispatch = off` (push,
 *    qo'lda rejim ijarasi har tekshiruvda), 2 ketma-ket sog' → `on`
 *    (`manual_mode off`, yetmasa — qayta);
 *  - off paytida biriktirish / ro'yxat order-service'ga;
 *  - yangi yo'llar: T-05, «aloqa yo'q», kun oxiri, tizim holati.
 */
describe('BE-03 PR-C — J-35 kuzatuvi (TezkorSystemStatusService)', () => {
  let healthy = true;
  let reachable = true;
  let manualFails = false;
  const send = jest.fn<Observable<unknown>, [{ cmd: string }, unknown]>(
    (pattern) => {
      if (pattern.cmd === SYS.health) {
        return reachable
          ? of({
              data: {
                healthy,
                reasons: healthy ? [] : ['tick_stale'],
                tick_age_seconds: healthy ? 2 : 95,
                lag_seconds: 0,
                manual_mode: { active: false, since: null, until: null },
              },
            })
          : throwError(() => new Error('timeout'));
      }
      if (pattern.cmd === SYS.manualMode && manualFails) {
        return throwError(() => new Error('down'));
      }
      return of({ data: { ok: true } });
    },
  );
  const realtime = { pushToRooms: jest.fn() };
  const env: Record<string, unknown> = {};
  const make = () =>
    new TezkorSystemStatusService(
      { send } as never,
      { get: (key: string) => env[key] } as unknown as ConfigService,
      realtime as unknown as RealtimeGateway,
    );
  const manualCalls = () =>
    send.mock.calls
      .filter(([pattern]) => pattern.cmd === SYS.manualMode)
      .map(([, payload]) => payload);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    healthy = true;
    reachable = true;
    manualFails = false;
    Object.assign(env, {
      TEZKOR_ENABLED: 'true',
      NODE_ENV: 'production',
      TEZKOR_HEALTH_MONITOR: undefined,
    });
  });

  const started = async () => {
    const service = make();
    service.onModuleInit();
    service.onModuleDestroy();
    // Birinchi (darhol) tekshiruv tugasin.
    await new Promise((resolve) => setImmediate(resolve));
    send.mockClear();
    return service;
  };

  it('⭐ o‘chiq: TEZKOR_ENABLED yo‘q, TEZKOR_HEALTH_MONITOR=off, NODE_ENV=test — doim `on`', () => {
    for (const patch of [
      { TEZKOR_ENABLED: 'false' },
      { TEZKOR_HEALTH_MONITOR: 'off' },
      { NODE_ENV: 'test' },
    ]) {
      Object.assign(env, patch);
      const service = make();
      service.onModuleInit();
      service.onModuleDestroy();
      expect(service.snapshot()).toMatchObject({
        auto_dispatch: 'on',
        monitor_enabled: false,
      });
      expect(service.autoDispatchOff()).toBe(false);
      Object.assign(env, {
        TEZKOR_ENABLED: 'true',
        NODE_ENV: 'production',
        TEZKOR_HEALTH_MONITOR: undefined,
      });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('⭐ gisterezis: 1 xato — on; 2 xato — off (push + ijara); ijara har tekshiruvda; 2 sog‘ — on (manual_mode off + push)', async () => {
    const service = await started();
    expect(service.snapshot()).toMatchObject({
      auto_dispatch: 'on',
      monitor_enabled: true,
    });

    healthy = false;
    expect((await service.check()).auto_dispatch).toBe('on');
    expect(realtime.pushToRooms).not.toHaveBeenCalled();
    const off = await service.check();
    expect(off).toMatchObject({
      auto_dispatch: 'off',
      dispatch: { reachable: true, healthy: false, reasons: ['tick_stale'] },
    });
    expect(service.autoDispatchOff()).toBe(true);
    expect(realtime.pushToRooms).toHaveBeenCalledTimes(1);
    const [rooms, event, data] = realtime.pushToRooms.mock.calls[0];
    expect(event).toBe(TEZKOR_SYSTEM_STATUS_EVENT);
    expect(rooms).toEqual([
      'role:dispatcher',
      'role:senior_dispatcher',
      'role:admin',
      'role:superadmin',
    ]);
    expect(data).toMatchObject({ auto_dispatch: 'off' });
    expect(manualCalls()).toEqual([
      expect.objectContaining({
        on: true,
        lease_seconds: MANUAL_MODE_LEASE_SECONDS,
      }),
    ]);

    // Dispatch umuman javob bermaydi — ijara yuborilmaydi, holat o'zgarmaydi.
    reachable = false;
    expect((await service.check()).dispatch).toMatchObject({
      reachable: false,
      reasons: ['unreachable'],
    });
    expect(manualCalls()).toHaveLength(1);

    reachable = true;
    healthy = true;
    expect((await service.check()).auto_dispatch).toBe('off');
    expect(manualCalls()).toHaveLength(2);
    manualFails = true;
    expect((await service.check()).auto_dispatch).toBe('on');
    expect(realtime.pushToRooms).toHaveBeenCalledTimes(2);
    expect(manualCalls().at(-1)).toEqual({ on: false });
    // `manual_mode off` yetmadi — keyingi tekshiruvda qayta.
    manualFails = false;
    await service.check();
    expect(manualCalls().at(-1)).toEqual({ on: false });
    const count = manualCalls().length;
    await service.check();
    expect(manualCalls()).toHaveLength(count);
    expect(realtime.pushToRooms).toHaveBeenCalledTimes(2);
  });
});

describe('BE-03 PR-C — gateway: qo‘lda rejim yo‘llari va dispetcher amallari', () => {
  let app: INestApplication;
  let autoOff = false;
  const dispatchSend = jest.fn(() =>
    of({ statusCode: 200, message: 'ok', data: { ok: true } }),
  );
  const orderSend = jest.fn(() =>
    of({ statusCode: 200, message: 'ok', data: { source: 'order' } }),
  );
  const status = {
    autoDispatchOff: () => autoOff,
    snapshot: () => ({ auto_dispatch: autoOff ? 'off' : 'on' }),
  };
  const http = () => app.getHttpServer() as Parameters<typeof request>[0];
  const as = (
    req: request.Test,
    role: string,
    user = '90',
    key?: string,
  ): request.Test => {
    let r = req.set('x-test-role', role).set('x-test-user', user);
    if (key) r = r.set('Idempotency-Key', key);
    return r;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        TezkorDispatchJobsGatewayController,
        TezkorDispatchMonitorGatewayController,
        TezkorSystemGatewayController,
      ],
      providers: [
        { provide: 'DISPATCH', useValue: { send: dispatchSend } },
        { provide: 'ORDER', useValue: { send: orderSend } },
        { provide: TezkorSystemStatusService, useValue: status },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => (key === 'TEZKOR_ENABLED' ? true : undefined),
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
            sub: req.headers['x-test-user'] ?? '90',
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
    autoOff = false;
    dispatchSend.mockClear();
    orderSend.mockClear();
  });

  it('⭐ tizim holati: dispetcher+ ko‘radi, kuryer — 403', async () => {
    await as(request(http()).get('/tezkor/system/status'), 'courier').expect(
      403,
    );
    autoOff = true;
    const res = await as(
      request(http()).get('/tezkor/system/status'),
      'dispatcher',
    ).expect(200);
    expect(res.body.data).toMatchObject({ auto_dispatch: 'off' });
  });

  it('⭐ qo‘lda rejim (off): biriktirish va qidiruv ro‘yxati — order-service; boshqa holatlar — dispatch', async () => {
    autoOff = true;
    await as(
      request(http()).post('/tezkor/dispatch/jobs/1201/assign'),
      'senior_dispatcher',
      '91',
      'asg-off-1',
    )
      .send({ courier_id: '305' })
      .expect(200);
    expect(dispatchSend).not.toHaveBeenCalled();
    const [pattern, payload] = orderSend.mock.calls.at(-1) as unknown as [
      { cmd: string },
      Record<string, any>,
    ];
    expect(pattern).toEqual({ cmd: TEZKOR_CITY_ORDER_CMD.assignManual });
    expect(payload).toMatchObject({
      order_id: '1201',
      courier_id: '305',
      requester: { id: '91', roles: ['senior_dispatcher'] },
    });
    expect(String(payload.request_id)).toMatch(/^idem:91:/);

    await as(
      request(http()).get('/tezkor/dispatch/jobs?page=2&limit=10'),
      'dispatcher',
    ).expect(200);
    expect(orderSend).toHaveBeenLastCalledWith(
      { cmd: TEZKOR_CITY_ORDER_CMD.manualQueue },
      { page: 2, limit: 10 },
    );
    await as(
      request(http()).get('/tezkor/dispatch/jobs?status=assigned'),
      'dispatcher',
    ).expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: CMD.jobList },
      { status: 'assigned' },
    );

    autoOff = false;
    await as(
      request(http()).post('/tezkor/dispatch/jobs/1201/assign'),
      'dispatcher',
      '90',
      'asg-on-1',
    )
      .send({ courier_id: '305' })
      .expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: CMD.jobAssignManual },
      expect.objectContaining({ id: '1201', courier_id: '305' }),
    );
    await as(
      request(http()).get('/tezkor/dispatch/jobs?ack_overdue=true'),
      'dispatcher',
    ).expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: CMD.jobList },
      { ack_overdue: true },
    );
  });

  it('⭐ T-05: kalit va sabab majburiy, `other` izohi; requester tokendan', async () => {
    await as(
      request(http()).post('/tezkor/dispatch/jobs/1201/unassign'),
      'dispatcher',
    )
      .send({ reason: 'no_ack' })
      .expect(400);
    await as(
      request(http()).post('/tezkor/dispatch/jobs/1201/unassign'),
      'dispatcher',
      '90',
      'un-1',
    )
      .send({ reason: 'lazy' })
      .expect(400);
    await as(
      request(http()).post('/tezkor/dispatch/jobs/1201/unassign'),
      'courier',
      '305',
      'un-2',
    )
      .send({ reason: 'no_ack' })
      .expect(403);
    expect(dispatchSend).not.toHaveBeenCalled();
    await as(
      request(http()).post('/tezkor/dispatch/jobs/1201/unassign'),
      'dispatcher',
      '90',
      'un-3',
    )
      .send({ reason: 'other', comment: 'Mashina buzildi' })
      .expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: CMD.jobUnassign },
      expect.objectContaining({
        id: '1201',
        reason: 'other',
        comment: 'Mashina buzildi',
        requester: { id: '90', roles: ['dispatcher'] },
      }),
    );
  });

  it('«aloqa yo‘q» ro‘yxati / ko‘rdim va kun oxiri', async () => {
    await as(
      request(http()).get('/tezkor/dispatch/gps-alerts?limit=500'),
      'dispatcher',
    ).expect(400);
    await as(
      request(http()).get('/tezkor/dispatch/gps-alerts?page=1&limit=50'),
      'admin',
    ).expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: SYS.gpsAlertList },
      { page: 1, limit: 50 },
    );
    await as(
      request(http()).post('/tezkor/dispatch/couriers/305/gps-alert/ack'),
      'dispatcher',
    ).expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: SYS.gpsAlertAck },
      { courier_id: '305', requester: { id: '90', roles: ['dispatcher'] } },
    );
    await as(
      request(http()).get('/tezkor/dispatch/day-end?date=24-12-2026'),
      'dispatcher',
    ).expect(400);
    await as(
      request(http()).get('/tezkor/dispatch/day-end?date=2026-12-23'),
      'superadmin',
    ).expect(200);
    expect(dispatchSend).toHaveBeenLastCalledWith(
      { cmd: SYS.dayEndGet },
      { date: '2026-12-23' },
    );
  });
});
