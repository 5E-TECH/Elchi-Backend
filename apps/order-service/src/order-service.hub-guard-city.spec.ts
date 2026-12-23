import { RpcException } from '@nestjs/microservices';
import {
  CITY_ORDER_HUB_FLOW_FORBIDDEN_MESSAGE,
  Order_status,
  TEZKOR_CITY_ORDER_ERROR_CODES,
} from '@app/common';
import { Order_source } from './entities/order.entity';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import {
  isHubOnlyStatusTransition,
  isValidStatusTransition,
} from './domain/order-status.machine';

/**
 * Elchi Tezkor (BE-02 PR-B) — hub himoyasi, order-service mutatsiyalari.
 * Shahar (`delivery_mode = 'city'`) buyurtmasi hub qabulidan (`new →
 * received`: ro'yxatdan qabul, tashqi posilka skani) O'TMAYDI — hech narsa
 * yozilmasdan 409 `CITY_ORDER_HUB_FLOW_FORBIDDEN` (`order_id` bilan).
 */

type OrderRow = {
  id: string;
  status: Order_status;
  source: Order_source;
  qr_code_token?: string | null;
  branch_id?: string | null;
  delivery_mode?: 'hub' | 'city';
};

/** TypeORM `In([...])` operatori qiymatlari (mock filtri uchun). */
type FindOperatorLike = { _value?: unknown; value?: unknown };
const inValues = (op?: FindOperatorLike): unknown[] | null => {
  const values = op?._value ?? op?.value;
  return Array.isArray(values) ? (values as unknown[]) : null;
};
type FindWhere = {
  status?: Order_status;
  source?: Order_source;
  qr_code_token?: FindOperatorLike | string;
  id?: FindOperatorLike;
};

function makeSvc(rows: OrderRow[]) {
  const svc = Object.create(
    OrderLifecycleService.prototype,
  ) as OrderLifecycleService;

  const orderRepo = {
    find: jest.fn((opts: { where?: FindWhere }) => {
      const w = opts?.where ?? {};
      const tokens =
        typeof w.qr_code_token === 'object' ? inValues(w.qr_code_token) : null;
      const ids = inValues(w.id);
      return Promise.resolve(
        rows.filter(
          (r) =>
            (!w.status || r.status === w.status) &&
            (!w.source || r.source === w.source) &&
            (!tokens || tokens.includes(r.qr_code_token)) &&
            (!ids || ids.includes(r.id)),
        ),
      );
    }),
    findOne: jest.fn((opts: { where?: { qr_code_token?: unknown } }) =>
      Promise.resolve(
        rows.find((r) => r.qr_code_token === opts?.where?.qr_code_token) ??
          null,
      ),
    ),
    update: jest.fn(),
    save: jest.fn(),
    createQueryBuilder: jest.fn(() => {
      throw new Error('hub guard: hech narsa yozilmasligi kerak');
    }),
  };

  Object.assign(svc, {
    orderRepo,
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    resolveReceiveBranchScope: jest.fn().mockResolvedValue(null),
    dataSource: {
      createQueryRunner: jest.fn(() => {
        throw new Error('hub guard: tranzaksiya ochilmasligi kerak');
      }),
      transaction: jest.fn(() => {
        throw new Error('hub guard: tranzaksiya ochilmasligi kerak');
      }),
    },
    badRequest: (m: string) => {
      throw Object.assign(new Error(m), { statusCode: 400 });
    },
    notFound: (m: string) => {
      throw Object.assign(new Error(m), { statusCode: 404 });
    },
  });
  return { svc, orderRepo };
}

const row = (over: Partial<OrderRow> = {}): OrderRow => ({
  id: '1',
  status: Order_status.NEW,
  source: Order_source.INTERNAL,
  qr_code_token: 'tok-1',
  branch_id: null,
  delivery_mode: 'hub',
  ...over,
});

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

describe('Elchi Tezkor — hub qabuli shahar buyurtmasini rad etadi', () => {
  it('⭐ receiveNewOrders: shahar NEW buyurtmasi — 409 CITY_ORDER_HUB_FLOW_FORBIDDEN', async () => {
    const { svc, orderRepo } = makeSvc([
      row({ id: '31', delivery_mode: 'city' }),
    ]);
    const error = await rejectionOf(svc.receiveNewOrders(['31']));
    expect(error).toMatchObject(cityForbidden('31'));
    expect(orderRepo.update).not.toHaveBeenCalled();
    expect(orderRepo.save).not.toHaveBeenCalled();
  });

  it("⭐ receiveNewOrders: ARALASH (hub + shahar) — BUTUN so'rov rad etiladi", async () => {
    const { svc, orderRepo } = makeSvc([
      row({ id: '1' }),
      row({ id: '2', delivery_mode: 'city', qr_code_token: 'tok-2' }),
    ]);
    const error = await rejectionOf(svc.receiveNewOrders(['1', '2']));
    expect(error).toMatchObject(cityForbidden('2'));
    expect(orderRepo.update).not.toHaveBeenCalled();
    expect(orderRepo.save).not.toHaveBeenCalled();
  });

  it('receiveNewOrders: hub buyurtmasi bu qoidaga tushmaydi', async () => {
    const { svc } = makeSvc([row({ id: '1' })]);
    // Keyingi qadamlar mock qilinmagan — boshqa xato chiqadi; bizga faqat
    // shahar rad javobi BO'LMAGANI muhim.
    const outcome: unknown = await svc.receiveNewOrders(['1']).then(
      () => null,
      (error: unknown) => error,
    );
    const payload =
      outcome instanceof RpcException
        ? (outcome.getError() as { code?: unknown })
        : null;
    expect(payload?.code).not.toBe(
      TEZKOR_CITY_ORDER_ERROR_CODES.HUB_FLOW_FORBIDDEN,
    );
  });

  it('⭐ receiveExternalByScan: shahar posilkasi skani — 409, hech narsa yozilmaydi', async () => {
    const { svc, orderRepo } = makeSvc([
      row({
        id: '44',
        source: Order_source.EXTERNAL,
        qr_code_token: 'city-tok',
        delivery_mode: 'city',
      }),
    ]);
    const error = await rejectionOf(
      svc.receiveExternalByScan({ tokens: ['city-tok'] }),
    );
    expect(error).toMatchObject(cityForbidden('44'));
    expect(orderRepo.update).not.toHaveBeenCalled();
    expect(orderRepo.save).not.toHaveBeenCalled();
  });
});

describe('Elchi Tezkor — holat mashinasi: `new → received` faqat hub', () => {
  it('⭐ hub qabuli qirrasi — faqat hub buyurtmasiga', () => {
    expect(
      isHubOnlyStatusTransition(Order_status.NEW, Order_status.RECEIVED),
    ).toBe(true);
    // Umumiy jadval o'zgarmagan (hub uchun qirra ochiq).
    expect(
      isValidStatusTransition(Order_status.NEW, Order_status.RECEIVED),
    ).toBe(true);
  });

  it.each([
    [Order_status.NEW, Order_status.CANCELLED],
    [Order_status.NEW, Order_status.NEW],
    [Order_status.RECEIVED, Order_status.ON_THE_ROAD],
    [Order_status.WAITING, Order_status.SOLD],
  ])('%s → %s — hub-only emas', (from, to) => {
    expect(isHubOnlyStatusTransition(from, to)).toBe(false);
  });

  it("T-11 (shahar `new → waiting`) umumiy jadvalga QO'SHILMAGAN", () => {
    expect(
      isValidStatusTransition(Order_status.NEW, Order_status.WAITING),
    ).toBe(false);
  });
});
