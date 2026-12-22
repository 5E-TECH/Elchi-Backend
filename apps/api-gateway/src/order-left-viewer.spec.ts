import { ForbiddenException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';

/**
 * «Bu buyurtma endi sizda emas» (ega 2026-12-22, staging EL-101452): kuryer
 * Bosh ofisga o'tgan buyurtmani (bildirishnomadagi «Buyurtmani ochish» ham)
 * ochsa — 403, lekin sabab bilan: `data.reason: order_left_viewer`,
 * `data.details` — qayerga, qachon, kimga / kim. Ushlamagan — oddiy 403.
 */
type Handlers = Record<string, unknown>;

function makeClient(handlers: Handlers = {}) {
  return {
    send: jest.fn((pattern: { cmd: string }, payload: unknown) => {
      const handler = handlers[pattern.cmd];
      if (handler instanceof Error) return throwError(() => handler);
      const value =
        typeof handler === 'function'
          ? (handler as (p: unknown) => unknown)(payload)
          : handler;
      return of(value ?? { statusCode: 200, data: null });
    }),
  };
}

const ORDER_AT_HQ = {
  id: '1452',
  market_id: '444',
  branch_id: '1',
  courier_id: null,
  holder_type: 'HQ',
  holder_branch_id: null,
  holder_courier_id: null,
};

const DEPARTURE = {
  reason: 'order_left_viewer',
  order_id: '1452',
  to_type: 'HQ',
  to_branch_id: null,
  to_branch_name: null,
  to_courier_id: null,
  to_courier_name: null,
  at: '2026-12-22T09:00:00.000Z',
  by_id: '9',
  by_name: 'HQ Registrator',
  current_holder_type: 'HQ',
  message:
    'Bu buyurtma endi sizda emas: 22.12.2026 14:00 da Bosh ofisga topshirilgan.',
};

function setup(departure: unknown, branch: Handlers = {}) {
  const order = makeClient({
    'order.find_by_id_enriched': { statusCode: 200, data: ORDER_AT_HQ },
    'order.viewer_departure': departure,
  });
  const branchClient = makeClient({
    'branch.find_hq': { statusCode: 200, data: { id: '1' } },
    ...branch,
  });
  const controller = new OrderGatewayController(
    order as any,
    makeClient() as any,
    makeClient() as any,
    branchClient as any,
  );
  return { controller, order };
}

const user = (sub: string, roles: string[], branchId?: string) =>
  ({
    user: {
      sub,
      username: 'u',
      roles,
      ...(branchId ? { branch_id: branchId } : {}),
    },
  }) as any;

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as ForbiddenException;
  }
  throw new Error('403 kutilgan edi');
}

describe('GET /orders/:id — «Bu buyurtma endi sizda emas»', () => {
  it('⭐ kuryer: Bosh ofisga o‘tgan buyurtma — 403 sabab va tafsilot bilan', async () => {
    const { controller, order } = setup(DEPARTURE);

    const error = await rejection(
      controller.findById('1452', user('721', ['courier'])),
    );

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse()).toEqual({
      message: DEPARTURE.message,
      data: {
        reason: 'order_left_viewer',
        details: {
          to_type: 'HQ',
          to_branch_name: null,
          to_courier_name: null,
          at: '2026-12-22T09:00:00.000Z',
          by_name: 'HQ Registrator',
          current_holder_type: 'HQ',
        },
      },
    });
    const asked = order.send.mock.calls.find(
      ([pattern]) => pattern.cmd === 'order.viewer_departure',
    );
    expect(asked?.[1]).toEqual({ id: '1452', viewer: { courier_id: '721' } });
  });

  it('filial menejeri: filialdan ketgan — o‘z filiali bilan so‘raladi', async () => {
    const { controller, order } = setup(DEPARTURE, {
      'branch.user.find_by_user': {
        statusCode: 200,
        data: { branch_id: '6', role: 'MANAGER' },
      },
    });

    const error = await rejection(
      controller.findById('1452', user('578', ['manager'], '6')),
    );

    expect(error.getResponse()).toMatchObject({
      data: { reason: 'order_left_viewer' },
    });
    const asked = order.send.mock.calls.find(
      ([pattern]) => pattern.cmd === 'order.viewer_departure',
    );
    expect(asked?.[1]).toEqual({
      id: '1452',
      viewer: { branch_id: '6', is_hq: false },
    });
  });

  it('ushlamagan (order-service null) — oddiy 403, tafsilotsiz', async () => {
    const { controller } = setup(null);

    const error = await rejection(
      controller.findById('1452', user('500', ['courier'])),
    );

    expect(error.getResponse()).toMatchObject({
      message: "Bu buyurtmani ko'rishga ruxsat yo'q",
    });
    expect(JSON.stringify(error.getResponse())).not.toContain(
      'order_left_viewer',
    );
  });

  it('order-service javob bermasa yoki eski bo‘lsa — oddiy 403', async () => {
    const { controller } = setup(new Error('no matching message handler'));

    const error = await rejection(
      controller.findById('1452', user('721', ['courier'])),
    );

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse()).toMatchObject({
      message: "Bu buyurtmani ko'rishga ruxsat yo'q",
    });
  });

  it('o‘z buyurtmasi — so‘ralmaydi, ochiladi', async () => {
    const { controller, order } = setup(DEPARTURE);
    order.send.mockImplementation((pattern: { cmd: string }) =>
      pattern.cmd === 'order.find_by_id_enriched'
        ? of({
            statusCode: 200,
            data: {
              ...ORDER_AT_HQ,
              holder_type: 'COURIER',
              holder_courier_id: '721',
              courier_id: '721',
            },
          })
        : of({ statusCode: 200, data: null }),
    );

    await expect(
      controller.findById('1452', user('721', ['courier'])),
    ).resolves.toMatchObject({ data: { id: '1452' } });
    expect(
      order.send.mock.calls.some(
        ([pattern]) => pattern.cmd === 'order.viewer_departure',
      ),
    ).toBe(false);
  });
});
