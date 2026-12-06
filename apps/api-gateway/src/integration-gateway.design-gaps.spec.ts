import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { of } from 'rxjs';
import request from 'supertest';
import type { Server } from 'http';
import { AllExceptionsFilter, RpcExceptionFilter } from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { IntegrationGatewayController } from './integration-gateway.controller';
import { UzValidationPipe } from './validation/uz-validation.pipe';

/**
 * Integratsiyalar qayta dizayni — yangi yo'llar (2026-12-06): marshrut
 * tartibi (statik segment `:id` ga tushmaydi), rollar (haqiqiy RolesGuard),
 * DTO tekshiruvi va RMQ'ga ketadigan shakl.
 */
describe('IntegrationGatewayController — dizayn bo‘shliqlari yo‘llari', () => {
  let app: INestApplication;
  let roles = ['admin'];
  const integrationClient = {
    send: jest.fn(
      (pattern: { cmd: string }, payload: Record<string, unknown>) =>
        of({
          statusCode: 200,
          message: 'ok',
          data:
            pattern.cmd === 'integration.sync.never_sent' ||
            pattern.cmd === 'integration.site.orders'
              ? { items: [{ order_id: '58213' }], total: 1 }
              : payload,
        }),
    ),
  };
  const orderClient = {
    send: jest.fn(() =>
      of({ data: [{ id: '58213', customer_name: 'Rasulov A.' }] }),
    ),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [IntegrationGatewayController],
      providers: [
        { provide: 'INTEGRATION', useValue: integrationClient },
        { provide: 'ORDER', useValue: orderClient },
      ],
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
    roles = ['admin'];
    integrationClient.send.mockClear();
    orderClient.send.mockClear();
  });

  const server = () => app.getHttpServer() as Server;
  const lastCall = () =>
    integrationClient.send.mock.calls.at(-1) as unknown as [
      { cmd: string },
      Record<string, unknown>,
    ];

  it('⭐ GET :id/sync/never-sent — sahifa, buyurtma xulosasi qo‘shiladi', async () => {
    const res = await request(server())
      .get('/integrations/7/sync/never-sent')
      .query({ page: '2', limit: '50' })
      .expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.sync.never_sent' },
      { integration_id: '7', page: 2, limit: 50 },
    ]);
    expect(res.body.data.items[0].order).toEqual(
      expect.objectContaining({ customer_name: 'Rasulov A.' }),
    );
    const bad = await request(server())
      .get('/integrations/7/sync/never-sent')
      .query({ limit: '500' });
    expect(bad.status).toBe(400);
  });

  it('⭐ POST :id/sync/never-sent/enqueue — 200, limit ≤ 1000, kim bosgani', async () => {
    await request(server())
      .post('/integrations/7/sync/never-sent/enqueue')
      .send({ limit: 300 })
      .expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.sync.never_sent.enqueue' },
      {
        integration_id: '7',
        limit: 300,
        requester: { id: '1', roles: ['admin'] },
      },
    ]);
    await request(server())
      .post('/integrations/7/sync/never-sent/enqueue')
      .expect(200);
    expect(lastCall()[1].limit).toBeUndefined();
    const bad = await request(server())
      .post('/integrations/7/sync/never-sent/enqueue')
      .send({ limit: 5000 });
    expect(bad.status).toBe(400);
  });

  it('GET :id/sync-events?status=never_sent — filtr qabul qilinadi', async () => {
    await request(server())
      .get('/integrations/7/sync-events')
      .query({ status: 'never_sent' })
      .expect(200);
    expect(lastCall()[1]).toMatchObject({ status: 'never_sent' });
  });

  it('GET :id/orders — today=true mantiqiy qiymat bo‘lib ketadi', async () => {
    await request(server())
      .get('/integrations/7/orders')
      .query({ today: 'true', limit: '10' })
      .expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.site.orders' },
      { integration_id: '7', page: undefined, limit: 10, today: true },
    ]);
  });

  it('⭐ POST /integrations/dispatch/test — `:id/test` ga TUSHMAYDI, hech narsa saqlanmaydi', async () => {
    await request(server())
      .post('/integrations/dispatch/test')
      .send({
        name: 'FCargo',
        type: 'api',
        base_url: 'https://api.fcargo.uz/api/client/v1',
        credentials: { auth_type: 'api_key' },
        status: 'active',
        api_key: 'k',
        dispatch_config: { template: 'ldg', sandbox: true },
      })
      .expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.dispatch.test' },
      {
        dto: expect.objectContaining({ name: 'FCargo', api_key: 'k' }),
        requester: { id: '1', roles: ['admin'] },
      },
    ]);
  });

  it('POST :id/dispatch/test va GET :id/dispatch-flow', async () => {
    await request(server()).post('/integrations/7/dispatch/test').expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.dispatch.test' },
      { integration_id: '7', requester: { id: '1', roles: ['admin'] } },
    ]);
    await request(server())
      .get('/integrations/7/dispatch-flow')
      .query({ days: '7' })
      .expect(200);
    expect(lastCall()).toEqual([
      { cmd: 'integration.dispatch.flow' },
      { integration_id: '7', days: 7 },
    ]);
    const bad = await request(server())
      .get('/integrations/7/dispatch-flow')
      .query({ days: '0' });
    expect(bad.status).toBe(400);
  });

  it.each([['manager'], ['registrator'], ['superadmin']])(
    '⭐ GET /integrations/dispatch-carriers — %s ham ko‘radi, `:id` ga tushmaydi',
    async (role) => {
      roles = [role];
      await request(server())
        .get('/integrations/dispatch-carriers')
        .expect(200);
      expect(lastCall()[0]).toEqual({
        cmd: 'integration.dispatch.carrier_links',
      });
    },
  );

  it('⭐ qolgan yangi yo‘llar — faqat SUPERADMIN/ADMIN (menejer, registrator 403)', async () => {
    for (const role of ['manager', 'registrator', 'courier']) {
      roles = [role];
      for (const [method, path] of [
        ['get', '/integrations/7/sync/never-sent'],
        ['post', '/integrations/7/sync/never-sent/enqueue'],
        ['get', '/integrations/7/orders'],
        ['post', '/integrations/7/dispatch/test'],
        ['post', '/integrations/dispatch/test'],
        ['get', '/integrations/7/dispatch-flow'],
      ] as const) {
        const res = await request(server())[method](path).send({});
        expect({ role, path, status: res.status }).toEqual({
          role,
          path,
          status: 403,
        });
      }
    }
    roles = ['courier'];
    const courier = await request(server()).get(
      '/integrations/dispatch-carriers',
    );
    expect(courier.status).toBe(403);
    expect(integrationClient.send).not.toHaveBeenCalled();
  });
});
