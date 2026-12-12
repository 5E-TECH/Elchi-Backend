/**
 * E6 (2026-12-12) — `order.partner_remainders`: hamkor `GET
 * /partner/shipments/:id` uchun posilkaning tirik qolgan qismlari.
 *
 * Bolalar va nabiralar (webhook ham ularni ayni asl posilkaga bog'laydi),
 * rollbackda qo'shilganlari (`isDeleted`) va o'z `external_id` si borlari
 * kirmaydi; pul maydonlari qolgan qism webhooki bilan ayni formula.
 */
import { FindOperator } from 'typeorm';
import { Order_status } from '@app/common';
import { OrderLifecycleService } from './order-lifecycle.service';

type Row = Record<string, any>;

function makeSvc(orders: Row[], items: Row[] = []) {
  const s = Object.create(OrderLifecycleService.prototype) as Record<
    string,
    any
  >;
  Object.assign(s, {
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    orderRepo: {
      find: jest.fn(
        ({
          where,
          take,
        }: {
          where: {
            parent_order_id: FindOperator<string[]>;
            isDeleted: boolean;
          };
          take: number;
        }) => {
          const parents = where.parent_order_id.value.map(String);
          return Promise.resolve(
            orders
              .filter(
                (o) =>
                  parents.includes(String(o.parent_order_id)) &&
                  o.isDeleted === where.isDeleted,
              )
              .slice(0, take),
          );
        },
      ),
    },
    orderItemRepo: {
      find: jest.fn(
        ({ where }: { where: { order_id: FindOperator<string[]> } }) => {
          const ids = where.order_id.value.map(String);
          return Promise.resolve(
            items.filter((i) => ids.includes(String(i.order_id))),
          );
        },
      ),
    },
  });
  return s;
}

const child = (over: Row = {}): Row => ({
  id: '561',
  parent_order_id: '558',
  external_id: null,
  isDeleted: false,
  status: Order_status.CANCELLED,
  total_price: 150000,
  extra_cost: 0,
  paid_amount: 0,
  sold_at: null,
  sale_collectible_amount: null,
  paid_online_amount: 0,
  market_tariff: 25000,
  qr_code_token: 'CANCEL-1765445401235-k3j9x2',
  ...over,
});

const ITEMS: Row[] = [
  // Asl posilka qatori — nom shu yerda.
  { order_id: '558', product_id: '41', product_name: 'Quloqchin', quantity: 2 },
  // Bola qatori — katalog mahsuloti nomsiz saqlanadi.
  { order_id: '561', product_id: '41', product_name: null, quantity: 1 },
];

describe('E6 — listPartnerRemainders (order.partner_remainders)', () => {
  it('⭐ bola: holat, summa, QR va asl posilkadan nom olingan mahsulot', async () => {
    const svc = makeSvc([child()], ITEMS);
    await expect(svc.listPartnerRemainders('558')).resolves.toEqual({
      order_id: '558',
      remainders: [
        {
          id: '561',
          parent_order_id: '558',
          status: 'cancelled',
          total_price: 150000,
          extra_cost: 0,
          paid_amount: 0,
          collected_from_customer: null,
          elchi_fee: null,
          market_amount: null,
          qr_code_token: 'CANCEL-1765445401235-k3j9x2',
          items: [{ product_id: '41', product_name: 'Quloqchin', quantity: 1 }],
        },
      ],
    });
  });

  it("qolgan qism yo'q — bo'sh ro'yxat, mahsulotlar o'qilmaydi", async () => {
    const svc = makeSvc([], ITEMS);
    await expect(svc.listPartnerRemainders('558')).resolves.toEqual({
      order_id: '558',
      remainders: [],
    });
    expect(svc.orderItemRepo.find).not.toHaveBeenCalled();
  });

  it('⭐ nabira (qolgan qism o`zi qisman sotildi) ham kiradi; sotilgan bola pul maydonlari son', async () => {
    const svc = makeSvc(
      [
        child({
          status: Order_status.SOLD,
          total_price: 50000,
          sold_at: '1765445401235',
          sale_collectible_amount: 50000,
        }),
        child({ id: '570', parent_order_id: '561', total_price: 100000 }),
      ],
      [
        ...ITEMS,
        { order_id: '570', product_id: '41', product_name: null, quantity: 1 },
      ],
    );
    const res = await svc.listPartnerRemainders('558');
    expect(
      res.remainders.map((r: Row) => [
        r.id,
        r.parent_order_id,
        r.collected_from_customer,
        r.market_amount,
        r.items[0]?.product_name,
      ]),
    ).toEqual([
      ['561', '558', 50000, 25000, 'Quloqchin'],
      ['570', '561', null, null, 'Quloqchin'],
    ]);
  });

  it("rollbackda qo'shilgan (isDeleted) va o'z external_id si bor buyurtma kirmaydi", async () => {
    const svc = makeSvc([
      child({ isDeleted: true }),
      child({ id: '600', external_id: 'boshqa-posilka' }),
      child({ id: '601', parent_order_id: '600' }),
    ]);
    const res = await svc.listPartnerRemainders('558');
    expect(res.remainders).toEqual([]);
    // O'chirilganlar so'rovda filtrlanadi (bazada), external_id li — kodda.
    expect(svc.orderRepo.find.mock.calls[0][0].where.isDeleted).toBe(false);
  });

  it('noto`g`ri id — 400', async () => {
    const svc = makeSvc([]);
    await expect(svc.listPartnerRemainders('abc')).rejects.toMatchObject({
      error: { statusCode: 400 },
    });
    await expect(svc.listPartnerRemainders(undefined)).rejects.toBeDefined();
    expect(svc.orderRepo.find).not.toHaveBeenCalled();
  });

  it('halqa (o`ziga ishora) — cheksiz aylanmaydi', async () => {
    const svc = makeSvc([
      child({ id: '561', parent_order_id: '558' }),
      child({ id: '558', parent_order_id: '561' }),
    ]);
    const res = await svc.listPartnerRemainders('558');
    expect(res.remainders.map((r: Row) => r.id)).toEqual(['561']);
    expect(svc.orderRepo.find.mock.calls.length).toBeLessThanOrEqual(5);
  });
});
