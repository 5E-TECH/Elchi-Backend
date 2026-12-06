import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { Server } from 'http';
import { of, throwError } from 'rxjs';
import { AllExceptionsFilter, RpcExceptionFilter } from '@app/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { CarrierAdminGatewayController } from './carrier-admin-gateway.controller';
import { UzValidationPipe } from './validation/uz-validation.pipe';
import { parseCarrierParcelStatuses } from './carrier-parcels-view';

/**
 * 1-xil yetkazuvchi «Posilkalar» tabi (dizayn `carrier1-detail`):
 * `GET /admin/carriers/:id/parcels` va tafsilotdagi `parcels` soni. Faqat
 * SUPERADMIN/ADMIN; ichki buyurtma qatori tashqariga chiqmaydi.
 */
describe('/admin/carriers/:id/parcels — kuryer qo‘lidagi posilkalar (HTTP)', () => {
  let app: INestApplication;
  let roles = ['superadmin'];
  let orderDown = false;
  const integrationClient = {
    send: jest.fn(
      (pattern: { cmd: string }, payload: Record<string, unknown>) =>
        of({
          statusCode: 200,
          message: 'ok',
          data:
            pattern.cmd === 'integration.carrier.find_one'
              ? {
                  id: payload.id,
                  name: 'Toshkent Pochta',
                  courier_user_id: '55',
                }
              : payload,
        }),
    ),
  };
  const orderClient = {
    send: jest.fn((pattern: { cmd: string }) => {
      if (orderDown) return throwError(() => new Error('down'));
      if (pattern.cmd === 'order.courier.held_summary') {
        return of({
          statusCode: 200,
          data: {
            active: 163,
            cancelled_held: 4,
            total: 167,
            active_amount: 41_200_000,
          },
        });
      }
      return of({
        data: [
          {
            id: '58420',
            status: 'waiting',
            total_price: 250000,
            paid_online_amount: 50000,
            where_deliver: 'address',
            customer: {
              name: 'Karimov J.',
              phone_number: '+998901234567',
              passport: 'SECRET',
            },
            region: { id: '1', name: 'Toshkent sh.', sato_code: '1726' },
            district: { id: '12', name: 'Chilonzor' },
            market: { id: '9', name: 'Moda', market_tg_token: 'x' },
            last_handover_at: '2026-12-05T09:12:00.000Z',
            createdAt: '2026-12-04T10:00:00.000Z',
            settlement_snapshot: { courier_amount: 1 },
          },
        ],
        total: 167,
      });
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CarrierAdminGatewayController],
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
    roles = ['superadmin'];
    orderDown = false;
    integrationClient.send.mockClear();
    orderClient.send.mockClear();
  });

  const server = () => app.getHttpServer() as Server;
  const listCall = () =>
    orderClient.send.mock.calls.find(
      ([p]) => p.cmd === 'order.find_all_enriched',
    ) as unknown as [{ cmd: string }, { query: Record<string, unknown> }];

  it('⭐ akkaunt kuryeri qo‘lidagi to‘rt holat, admin ko‘rinishi + sanoq', async () => {
    const res = await request(server())
      .get('/admin/carriers/7/parcels')
      .query({ page: '2', limit: '20' })
      .expect(200);
    expect(listCall()[1].query).toEqual({
      holder_courier_ids: ['55'],
      holder_type: 'COURIER',
      status: ['on the road', 'waiting', 'waiting_customer', 'cancelled'],
      page: 2,
      limit: 20,
    });
    expect(res.body.data).toEqual({
      items: [
        {
          id: '58420',
          order_number: 'EL-158420',
          status: 'waiting',
          total_price: 250000,
          cod_amount: 200000,
          where_deliver: 'address',
          customer: { name: 'Karimov J.', phone_number: '+998901234567' },
          region: { id: '1', name: 'Toshkent sh.' },
          district: { id: '12', name: 'Chilonzor' },
          market: { id: '9', name: 'Moda' },
          last_handover_at: '2026-12-05T09:12:00.000Z',
          created_at: '2026-12-04T10:00:00.000Z',
        },
      ],
      total: 167,
      page: 2,
      limit: 20,
      summary: {
        active: 163,
        cancelled_held: 4,
        total: 167,
        active_amount: 41_200_000,
      },
    });
  });

  it('holat filtri (slug ham); noma’lum holat — 400, RMQ yo‘q', async () => {
    await request(server())
      .get('/admin/carriers/7/parcels')
      .query({ status: 'waiting,on_the_road' })
      .expect(200);
    expect(listCall()[1].query.status).toEqual(['waiting', 'on the road']);

    orderClient.send.mockClear();
    const bad = await request(server())
      .get('/admin/carriers/7/parcels')
      .query({ status: 'sold' });
    expect(bad.status).toBe(400);
    expect(orderClient.send).not.toHaveBeenCalled();
  });

  it('order-service javob bermasa — ro‘yxat 503', async () => {
    orderDown = true;
    const res = await request(server()).get('/admin/carriers/7/parcels');
    expect(res.status).toBe(503);
  });

  it('⭐ GET :id — `parcels` soni; order-service yo‘q — `null`, akkaunt baribir', async () => {
    const ok = await request(server()).get('/admin/carriers/7').expect(200);
    expect(ok.body.data.parcels).toEqual({
      active: 163,
      cancelled_held: 4,
      total: 167,
      active_amount: 41_200_000,
    });
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.courier.held_summary' },
      { courier_id: '55' },
    );

    orderDown = true;
    const down = await request(server()).get('/admin/carriers/7').expect(200);
    expect(down.body.data.parcels).toBeNull();
    expect(down.body.data.name).toBe('Toshkent Pochta');
  });

  it('faqat SUPERADMIN/ADMIN — menejer 403', async () => {
    roles = ['manager'];
    const res = await request(server()).get('/admin/carriers/7/parcels');
    expect(res.status).toBe(403);
    expect(integrationClient.send).not.toHaveBeenCalled();
    expect(orderClient.send).not.toHaveBeenCalled();
  });
});

describe('parseCarrierParcelStatuses', () => {
  it.each([
    [undefined, ['on the road', 'waiting', 'waiting_customer', 'cancelled']],
    ['', ['on the road', 'waiting', 'waiting_customer', 'cancelled']],
    ['on the road', ['on the road']],
    ['ON_THE_ROAD,waiting_customer', ['on the road', 'waiting_customer']],
    ['waiting,waiting', ['waiting']],
    ['sold', null],
    ['waiting,paid', null],
  ])('%p → %p', (raw, expected) => {
    expect(parseCarrierParcelStatuses(raw)).toEqual(expected);
  });
});
