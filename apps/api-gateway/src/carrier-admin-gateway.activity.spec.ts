import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { Server } from 'http';
import { of } from 'rxjs';
import { AllExceptionsFilter, RpcExceptionFilter } from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { CarrierAdminGatewayController } from './carrier-admin-gateway.controller';
import { UzValidationPipe } from './validation/uz-validation.pipe';

/**
 * `/admin/carriers` (2026-12-03) — HTTP qatlami (haqiqiy RolesGuard + global
 * UzValidationPipe whitelist/forbidNonWhitelisted/transform + filtrlar):
 * status lug'ati, yangi kuryer, so'rovlar jurnali va faollik RMQ'ga to'g'ri
 * shaklda yetadi; ruxsat faqat SUPERADMIN/ADMIN.
 */
describe('/admin/carriers — lug‘at, yangi kuryer, jurnal (HTTP)', () => {
  let app: INestApplication;
  let roles = ['superadmin'];
  const integrationClient = {
    send: jest.fn((_pattern: { cmd: string }, payload: unknown) =>
      of({ statusCode: 200, message: 'ok', data: payload }),
    ),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CarrierAdminGatewayController],
      providers: [{ provide: 'INTEGRATION', useValue: integrationClient }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest<{ user?: unknown }>().user = {
            sub: '1',
            roles: [...roles],
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new UzValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter(), new RpcExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    roles = ['superadmin'];
    integrationClient.send.mockClear();
  });

  const server = () => app.getHttpServer() as Server;
  const lastCall = () =>
    integrationClient.send.mock.calls.at(-1) as unknown as [
      { cmd: string },
      Record<string, unknown>,
    ];

  it('⭐ PATCH status_map — obyekt O‘ZGARMAY integration’ga; null ham', async () => {
    const map = { DELIVERED: 'sold', '4': 'cancelled', pending: 'ack' };
    const res = await request(server())
      .patch('/admin/carriers/7')
      .send({ status_map: map });
    expect(res.status).toBe(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.carrier.update' },
      expect.objectContaining({ id: '7', status_map: map }) as unknown,
    ]);

    await request(server())
      .patch('/admin/carriers/7')
      .send({ status_map: null })
      .expect(200);
    expect(lastCall()[1]).toMatchObject({ status_map: null });

    const bad = await request(server())
      .patch('/admin/carriers/7')
      .send({ status_map: ['sold'] });
    expect(bad.status).toBe(400);
  });

  it('⭐ POST yangi kuryer bilan — ichki obyekt tekshiriladi va uzatiladi', async () => {
    const res = await request(server())
      .post('/admin/carriers')
      .send({
        name: 'Samarqand Ekspress',
        courier: {
          name: 'Samarqand Ekspress kuryeri',
          phone: '+998972140866',
          tariff_home: 30000,
          tariff_center: 25000,
        },
      });
    expect(res.status).toBe(201);
    expect(lastCall()).toEqual([
      { cmd: 'integration.carrier.create' },
      expect.objectContaining({
        name: 'Samarqand Ekspress',
        courier: {
          name: 'Samarqand Ekspress kuryeri',
          phone: '+998972140866',
          tariff_home: 30000,
          tariff_center: 25000,
        },
        requester: { id: '1', roles: ['superadmin'] },
      }) as unknown,
    ]);

    integrationClient.send.mockClear();
    const bad = await request(server())
      .post('/admin/carriers')
      .send({
        name: 'X',
        courier: { phone: '12', tariff_home: 1, tariff_center: 1 },
      });
    expect(bad.status).toBe(400);
    expect(integrationClient.send).not.toHaveBeenCalled();
  });

  it('⭐ GET :id/requests — filtrlar turlangan; noma’lum filtr — 400', async () => {
    await request(server())
      .get('/admin/carriers/7/requests')
      .query({ page: '2', limit: '20', only_errors: 'true', kind: 'status' })
      .expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.carrier.requests' },
      { id: '7', page: 2, limit: 20, only_errors: 'true', kind: 'status' },
    ]);
    const bad = await request(server())
      .get('/admin/carriers/7/requests')
      .query({ kind: 'hack' });
    expect(bad.status).toBe(400);
    const extra = await request(server())
      .get('/admin/carriers/7/requests')
      .query({ body: '1' });
    expect(extra.status).toBe(400);
  });

  it('GET :id va :id/activity — id bilan', async () => {
    await request(server()).get('/admin/carriers/7').expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.carrier.find_one' },
      { id: '7' },
    ]);
    await request(server()).get('/admin/carriers/7/activity').expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.carrier.activity' },
      { id: '7' },
    ]);
  });

  it('⭐ faqat SUPERADMIN/ADMIN — menejer 403, RMQ yo‘q', async () => {
    roles = ['manager'];
    for (const path of [
      '/admin/carriers/7',
      '/admin/carriers/7/requests',
      '/admin/carriers/7/activity',
    ]) {
      const res = await request(server()).get(path);
      expect(res.status).toBe(403);
    }
    expect(integrationClient.send).not.toHaveBeenCalled();
  });
});
