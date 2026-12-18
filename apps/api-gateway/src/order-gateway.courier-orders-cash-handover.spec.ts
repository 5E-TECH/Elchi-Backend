import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { of } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';

/**
 * Ega 2026-12-18: kuryer ro'yxati (`GET /orders/courier/orders`) ham «Pul
 * holati» filtrini oladi — `GET /orders` (#973) bilan AYNI qoida: kuryer —
 * o'z bo'g'ini, menejer / filial — filial bo'g'ini, registrator — 403,
 * noto'g'ri qiymat — 400, «Bekor qilingan» tabida e'tiborsiz.
 */
describe('GET /orders/courier/orders — cash_handover', () => {
  type Query = Record<string, unknown>;

  const make = () => {
    const queries: Query[] = [];
    const orderClient = {
      send: jest.fn((pattern: { cmd: string }, payload: { query?: Query }) => {
        if (
          pattern.cmd === 'order.find_all_enriched' ||
          pattern.cmd === 'order.find_all'
        ) {
          queries.push(payload.query ?? {});
          return of({ data: [], total: 0, page: 1, limit: 10 });
        }
        return of({ data: [], total: 0 });
      }),
    };
    const logisticsClient = {
      send: jest.fn(() => of({ data: { data: [{ id: '9' }], totalPages: 1 } })),
    };
    const branchClient = {
      send: jest.fn(() =>
        of({ statusCode: 200, data: { branch_id: '77', role: 'MANAGER' } }),
      ),
    };
    const controller = new OrderGatewayController(
      orderClient as never,
      { send: jest.fn(() => of({})) } as never,
      logisticsClient as never,
      branchClient as never,
    );
    return { controller, queries };
  };

  const user = (sub: string, role: string) => ({
    user: { sub, username: 'u', roles: [role], branch_id: null },
  });

  const list = (
    controller: OrderGatewayController,
    req: ReturnType<typeof user>,
    cash?: string,
    status?: string,
  ) =>
    controller.findCourierOrdersLegacy(
      status,
      undefined,
      undefined,
      undefined,
      '1',
      '10',
      req,
      undefined,
      undefined,
      cash,
    );

  it('⭐ kuryer — o`z bo`g`ini (viewer courier + id)', async () => {
    const { controller, queries } = make();
    await list(controller, user('289', 'courier'), ' Open ');
    expect(queries).toHaveLength(1);
    expect(queries[0].cash_handover).toEqual({
      stage: 'open',
      viewer: { role: 'courier', id: '289' },
    });
  });

  it('⭐ menejer — filial bo`g`ini (viewer manager + filial)', async () => {
    const { controller, queries } = make();
    await list(controller, user('40', 'manager'), 'handed');
    expect(queries[0]).toMatchObject({
      branch_id: '77',
      cash_handover: {
        stage: 'handed',
        viewer: { role: 'manager', branch_id: '77' },
      },
    });
  });

  it('filtrsiz — `cash_handover` kaliti yo`q (avvalgidek)', async () => {
    const { controller, queries } = make();
    await list(controller, user('289', 'courier'));
    expect(queries[0]).not.toHaveProperty('cash_handover');
  });

  it('noto`g`ri qiymat — 400; registrator — 403; hech narsa so`ralmaydi', async () => {
    const { controller, queries } = make();
    await expect(
      list(controller, user('289', 'courier'), 'paid'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      list(controller, user('50', 'registrator'), 'open'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(queries).toHaveLength(0);
  });
});
