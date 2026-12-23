import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import {
  CITY_ORDER_HUB_FLOW_FORBIDDEN_MESSAGE,
  Order_status,
  Roles,
  TEZKOR_CITY_ORDER_ERROR_CODES,
} from '@app/common';
import {
  findOrdersDeliveryMode,
  LogisticsServiceService,
} from './logistics-service.service';

/**
 * Elchi Tezkor (BE-02 PR-B) — hub himoyasi, logistics. Shahar
 * (`delivery_mode = 'city'`) buyurtmasi hub kuryeriga biriktirilmaydi, hub
 * kuryeri skanida olinmaydi va hub kuryer pochtasiga tushmaydi: HECH BIR
 * yozuvdan oldin 409 `CITY_ORDER_HUB_FLOW_FORBIDDEN` (`order_id` bilan).
 */

/** Spec chaqiradigan / almashtiradigan (xususiy) a'zolar. */
type Svc = {
  scanAssignOrder: (
    requester: unknown,
    dto: { qr_token: string },
  ) => Promise<unknown>;
  assignOrdersToCourier: (
    requester: unknown,
    dto: { order_ids: string[]; courier_id: string },
  ) => Promise<unknown>;
  moveOrdersToCourierDailyPost: (
    input: Record<string, unknown>,
  ) => Promise<unknown>;
  findOrders: (query: Record<string, unknown>) => Promise<unknown>;
  findCourierAssignment: jest.Mock;
  findBranchUsersByBranchId: jest.Mock;
  updateOrder: jest.Mock;
  withBulkLock: jest.Mock;
  postRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock };
};

const bareService = (): Svc =>
  Object.create(LogisticsServiceService.prototype) as Svc;

function makeSvc(orders: Array<Record<string, unknown>>) {
  const svc = bareService();
  const byId = new Map(orders.map((order) => [String(order.id), order]));
  Object.assign(svc, {
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    findOrderById: jest.fn((id: string) => Promise.resolve(byId.get(id))),
    findOrderByQrToken: jest.fn((token: string) =>
      Promise.resolve(orders.find((order) => order.qr_code_token === token)),
    ),
    findCourierAssignment: jest.fn(() => {
      throw new Error('hub guard: kuryer biriktiruvi so‘ralmasligi kerak');
    }),
    findBranchUsersByBranchId: jest.fn(() => {
      throw new Error('hub guard: filial a’zolari so‘ralmasligi kerak');
    }),
    updateOrder: jest.fn(),
    withBulkLock: jest.fn(),
    postRepo: { findOne: jest.fn(), save: jest.fn(), create: jest.fn() },
  });
  return svc;
}

async function rejectionOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error("rad etilishi kutilgan edi — so'rov o'tib ketdi");
}

const cityForbidden = (orderId: string) => ({
  statusCode: 409,
  code: TEZKOR_CITY_ORDER_ERROR_CODES.HUB_FLOW_FORBIDDEN,
  message: CITY_ORDER_HUB_FLOW_FORBIDDEN_MESSAGE,
  order_id: orderId,
});

const cityOrder = {
  id: '501',
  status: Order_status.RECEIVED,
  branch_id: '10',
  holder_type: 'BRANCH',
  holder_branch_id: '10',
  qr_code_token: 'city-qr',
  delivery_mode: 'city',
};
const hubOrder = {
  id: '502',
  status: Order_status.RECEIVED,
  branch_id: '10',
  holder_type: 'BRANCH',
  holder_branch_id: '10',
  qr_code_token: 'hub-qr',
  delivery_mode: 'hub',
};
const superadmin = { id: '1', roles: [Roles.SUPERADMIN] };

describe('Elchi Tezkor — logistics hub oqimi shahar buyurtmasini rad etadi', () => {
  it('⭐ scanAssignOrder: kuryer shahar buyurtmasini skanlasa — 409, hech narsa yozilmaydi', async () => {
    const svc = makeSvc([cityOrder]);
    const error = await rejectionOf(
      svc.scanAssignOrder(
        { id: '77', roles: [Roles.COURIER] },
        {
          qr_token: 'city-qr',
        },
      ),
    );
    expect(error).toMatchObject(cityForbidden('501'));
    expect(svc.findCourierAssignment).not.toHaveBeenCalled();
    expect(svc.updateOrder).not.toHaveBeenCalled();
  });

  it('⭐ assignOrdersToCourier: shahar buyurtmasi bor — butun so‘rov 409', async () => {
    const svc = makeSvc([hubOrder, cityOrder]);
    const error = await rejectionOf(
      svc.assignOrdersToCourier(superadmin, {
        order_ids: ['502', '501'],
        courier_id: '77',
      }),
    );
    expect(error).toMatchObject(cityForbidden('501'));
    expect(svc.findBranchUsersByBranchId).not.toHaveBeenCalled();
    expect(svc.updateOrder).not.toHaveBeenCalled();
  });

  it('moveOrdersToCourierDailyPost (pochtani kuryerga berish ham): qulf va yozuvdan oldin 409', async () => {
    const svc = makeSvc([]);
    const error = await rejectionOf(
      svc.moveOrdersToCourierDailyPost({
        orders: [hubOrder, cityOrder],
        courierId: '77',
        requester: superadmin,
        requesterId: '1',
        newPostRegionId: null,
        notes: { received: 'r', assigned: 'a' },
      }),
    );
    expect(error).toMatchObject(cityForbidden('501'));
    expect(svc.withBulkLock).not.toHaveBeenCalled();
    expect(svc.postRepo.save).not.toHaveBeenCalled();
  });

  it('eski order-service qatori (`delivery_mode` yo‘q) — hub deb olinadi', async () => {
    const svc = makeSvc([]);
    const legacy = { ...hubOrder, delivery_mode: undefined };
    svc.withBulkLock.mockResolvedValue('ok');
    await expect(
      svc.moveOrdersToCourierDailyPost({
        orders: [legacy],
        courierId: '77',
        requester: superadmin,
        requesterId: '1',
        newPostRegionId: null,
        notes: { received: 'r', assigned: 'a' },
      }),
    ).resolves.toBe('ok');
  });
});

describe('Elchi Tezkor — findOrders delivery_mode', () => {
  type ModeQuery = Parameters<typeof findOrdersDeliveryMode>[0];
  it.each<[ModeQuery & Record<string, unknown>, string | undefined]>([
    [{ post_id: '9' }, 'all'],
    [{ post_ids: ['9'] }, 'all'],
    [{ canceled_post_id: '9' }, 'all'],
    [{ search_order_ids: ['1'] }, 'all'],
    [{ status: Order_status.RECEIVED }, undefined],
    [{ fetch_all: true, start_day: '2026-12-01' }, undefined],
    [{ post_ids: [] }, undefined],
    [{ post_ids: ['9'], delivery_mode: 'hub' }, 'hub'],
  ])(
    '%p → %p (pochta a’zolari — all; ro‘yxat/statistika — order-service sukuti hub)',
    (query, expected) => {
      expect(findOrdersDeliveryMode(query)).toBe(expected);
    },
  );

  it('⭐ order.find_all ga `delivery_mode` aniq yuboriladi', async () => {
    const svc = bareService();
    const send = jest.fn(() => of({ data: [] }));
    Object.assign(svc, {
      orderClient: { send },
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    });
    await svc.findOrders({ post_id: '9', page: 1, limit: 10 });
    await svc.findOrders({ status: Order_status.RECEIVED });
    const calls = send.mock.calls as unknown as Array<
      [unknown, { query: Record<string, unknown> }]
    >;
    expect(calls[0][1].query.delivery_mode).toBe('all');
    expect(calls[1][1].query).not.toHaveProperty('delivery_mode');
  });
});
