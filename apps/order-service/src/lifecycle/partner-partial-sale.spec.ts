/**
 * E6 / holat-13 (2026-12-11) — qisman sotuvdan qolgan qism hamkorga.
 *
 * Staging'da №558 qisman sotildi, qolgan mol №561 bola buyurtmaga o'tdi.
 * Bolada `external_id` yo'q, shuning uchun uning bekor → bosh ofis →
 * marketga qaytish holatlari hamkorga (Rizo) umuman ketmasdi. Endi
 * `queueExternalStatusSync` bola uchun OTA hamkor posilkasiga bog'langan
 * hodisa yuboradi (`remainder_of_order_id`).
 */
jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return { ...actual, rmqSend: jest.fn() };
});

import { Order_status, rmqSend as rmqSendFn } from '@app/common';
import { OrderLifecycleService } from './order-lifecycle.service';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import {
  remainderItemsWithNames,
  splitPartlySellItems,
  type MergedPartialChild,
} from './partner-partial-sale';

const rmqSend = rmqSendFn as unknown as jest.Mock;
type Row = Record<string, any>;

const calls = (cmd: string) =>
  rmqSend.mock.calls.filter(
    ([, pattern]) => (pattern as { cmd: string }).cmd === cmd,
  );
const partnerCalls = () => calls('integration.partner.webhook.enqueue');

function makeSvc(opts: {
  orders: Record<string, Row>;
  items?: Row[];
  orderRepoFails?: boolean;
}) {
  rmqSend.mockReset();
  rmqSend.mockResolvedValue({ statusCode: 201 });
  const s = Object.create(OrderLifecycleService.prototype) as Record<
    string,
    any
  >;
  Object.assign(s, {
    integrationClient: {},
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    orderRepo: {
      findOne: jest.fn(({ where }: { where: { id: string } }) =>
        opts.orderRepoFails
          ? Promise.reject(new Error('db down'))
          : Promise.resolve(opts.orders[String(where.id)] ?? null),
      ),
    },
    orderItemRepo: {
      find: jest.fn(
        ({ where }: { where: { order_id: { value: string[] } } }) => {
          const ids = where.order_id.value.map(String);
          return Promise.resolve(
            (opts.items ?? []).filter((i) => ids.includes(String(i.order_id))),
          );
        },
      ),
    },
  });
  return s;
}

const PARENT: Row = {
  id: '558',
  external_id: 'a1b2c3d4-0000-4000-8000-000000000558',
  parent_order_id: null,
};
const CHILD: Row = {
  id: '561',
  status: Order_status.CANCELLED_SENT,
  parent_order_id: '558',
  external_id: null,
  operator: 'external_rizo',
  total_price: 150000,
  extra_cost: 0,
  paid_amount: 0,
  qr_code_token: 'CANCEL-1765400000000-abc123',
};
const ITEMS: Row[] = [
  // Ota qatori — katalog mahsuloti, nomi bor.
  { order_id: '558', product_id: '42', product_name: 'Quloqchin', quantity: 2 },
  // Bola qatori — katalog mahsulotida nomsiz (`matchPartlySellItems`).
  { order_id: '561', product_id: '42', product_name: null, quantity: 1 },
  { order_id: '561', product_id: null, product_name: 'Quti', quantity: 1 },
];

describe('E6 — splitPartlySellItems / remainderItemsWithNames', () => {
  it('sotilgan va qolgan miqdor ASL miqdordan (tranzaksiyadan oldin)', () => {
    expect(
      splitPartlySellItems([
        {
          item: { product_id: '42', product_name: 'Quloqchin', quantity: 3 },
          quantity: 2,
        },
        {
          item: { product_id: null, product_name: 'Quti', quantity: 1 },
          quantity: 0,
        },
        {
          item: { product_id: '43', product_name: null, quantity: 1 },
          quantity: 1,
        },
      ]),
    ).toEqual({
      sold_items: [
        { product_id: '42', product_name: 'Quloqchin', quantity: 2 },
        { product_id: '43', product_name: null, quantity: 1 },
      ],
      remaining_items: [
        { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
        { product_id: null, product_name: 'Quti', quantity: 1 },
      ],
    });
  });

  it('bola qatori nomsiz bo`lsa — ota qatoridagi nom', () => {
    expect(
      remainderItemsWithNames(
        ITEMS.filter((i) => i.order_id === '561'),
        ITEMS.filter((i) => i.order_id === '558'),
      ),
    ).toEqual([
      { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
      { product_id: null, product_name: 'Quti', quantity: 1 },
    ]);
  });
});

describe('E6 — queueExternalStatusSync: qolgan qism (bola) hodisasi', () => {
  it('⭐ bola holati → OTA hamkor posilkasiga bog`langan hodisa', async () => {
    const s = makeSvc({ orders: { '558': PARENT }, items: ITEMS });

    await s.queueExternalStatusSync(
      { ...CHILD },
      'canceled',
      Order_status.CANCELLED,
      Order_status.CANCELLED_SENT,
    );

    expect(partnerCalls()).toHaveLength(1);
    expect(partnerCalls()[0][2]).toEqual({
      order_id: '561',
      remainder_of_order_id: '558',
      remainder_parent_order_id: '558',
      action: 'canceled',
      old_status: Order_status.CANCELLED,
      new_status: Order_status.CANCELLED_SENT,
      cod_collected: 0,
      market_paid_amount: 0,
      collected_from_customer: null,
      elchi_fee: null,
      market_amount: null,
      total_price: 150000,
      extra_cost: 0,
      remainder_items: [
        { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
        { product_id: null, product_name: 'Quti', quantity: 1 },
      ],
      remainder_qr_code_token: 'CANCEL-1765400000000-abc123',
    });
    // Bola `external_id` siz — eski adapter yo'li chaqirilmaydi.
    expect(calls('integration.sync.enqueue')).toHaveLength(0);
  });

  it('qatorlar berilgan bo`lsa (qisman sotuv / merge) — bazadan o`qilmaydi', async () => {
    const s = makeSvc({ orders: { '558': PARENT }, items: ITEMS });
    const remainderItems = [
      { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
    ];

    await s.queueExternalStatusSync(
      { ...CHILD, status: Order_status.CANCELLED },
      'canceled',
      Order_status.WAITING,
      Order_status.CANCELLED,
      { remainderItems },
    );

    expect(s.orderItemRepo.find).not.toHaveBeenCalled();
    expect(partnerCalls()[0][2].remainder_items).toEqual(remainderItems);
  });

  it('nabira (qolgan qism o`zi qisman sotilgan) — zanjir bo`ylab ildiz', async () => {
    const s = makeSvc({
      orders: {
        '558': PARENT,
        '561': { id: '561', external_id: null, parent_order_id: '558' },
      },
    });

    await s.queueExternalStatusSync(
      { ...CHILD, id: '570', parent_order_id: '561' },
      'canceled',
      Order_status.WAITING,
      Order_status.CANCELLED,
    );

    // Rizo (2026-12-12): ildiz `remainder_of_order_id` da, to'g'ridan-
    // to'g'ri ota (bola) — `remainder_parent_order_id` da. Usiz hamkor
    // nabirani ildizning bolasi deb ochib, sotilgan mahsulotni kamaytirardi.
    expect(partnerCalls()[0][2]).toMatchObject({
      order_id: '570',
      remainder_of_order_id: '558',
      remainder_parent_order_id: '561',
    });
  });

  it('ota posilka tashqi/hamkor emas — hech narsa yuborilmaydi', async () => {
    const s = makeSvc({
      orders: {
        '558': { id: '558', external_id: null, parent_order_id: null },
      },
    });

    await s.queueExternalStatusSync(
      { ...CHILD },
      'canceled',
      Order_status.CANCELLED,
      Order_status.CANCELLED_SENT,
    );

    expect(rmqSend).not.toHaveBeenCalled();
  });

  it('bazani o`qib bo`lmasa — xato TASHLAMAYDI (chaqiruvchilar `void` qiladi)', async () => {
    const s = makeSvc({ orders: {}, orderRepoFails: true });

    await expect(
      s.queueExternalStatusSync(
        { ...CHILD },
        'canceled',
        Order_status.CANCELLED,
        Order_status.CANCELLED_SENT,
      ),
    ).resolves.toBeUndefined();
    expect(rmqSend).not.toHaveBeenCalled();
    expect(s.logger.warn).toHaveBeenCalled();
  });

  it('`merged` — merged_into_order_id, pul maydonlari null', async () => {
    const s = makeSvc({ orders: { '558': PARENT } });

    await s.queuePartnerRemainderSync(
      { ...CHILD, status: Order_status.CANCELLED },
      'merged',
      Order_status.CANCELLED,
      'merged',
      { remainderItems: [], mergedIntoOrderId: '558' },
    );

    expect(partnerCalls()[0][2]).toMatchObject({
      order_id: '561',
      remainder_of_order_id: '558',
      new_status: 'merged',
      merged_into_order_id: '558',
      collected_from_customer: null,
      elchi_fee: null,
      market_amount: null,
    });
  });
});

describe('E6 — queueExternalStatusSync: ota posilka sotuvi', () => {
  const SOLD: Row = {
    ...PARENT,
    status: Order_status.SOLD,
    total_price: 300000,
    paid_amount: 0,
    extra_cost: 0,
    sale_collectible_amount: 300000,
    market_tariff: 25000,
    sold_at: '1765400000000',
  };

  it('partial_sale faqat berilganda qo`shiladi (oddiy sotuv tanasi o`zgarmaydi)', async () => {
    const s = makeSvc({ orders: {} });
    await s.queueExternalStatusSync(
      { ...SOLD },
      'sold',
      Order_status.WAITING,
      Order_status.SOLD,
    );
    expect(partnerCalls()[0][2]).not.toHaveProperty('partial_sale');
    expect(partnerCalls()[0][2]).not.toHaveProperty('remainder_of_order_id');

    const partialSale = {
      original_total_price: 450000,
      remaining_total_price: 150000,
      remaining_order_id: '561',
      sold_items: [
        { product_id: '42', product_name: 'Quloqchin', quantity: 2 },
      ],
      remaining_items: [
        { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
      ],
    };
    const s2 = makeSvc({ orders: {} });
    await s2.queueExternalStatusSync(
      { ...SOLD },
      'sold',
      Order_status.WAITING,
      Order_status.SOLD,
      { partialSale },
    );
    expect(partnerCalls()[0][2]).toMatchObject({
      order_id: '558',
      external_order_id: PARENT.external_id,
      new_status: Order_status.SOLD,
      total_price: 300000,
      collected_from_customer: 300000,
      elchi_fee: 25000,
      market_amount: 275000,
      partial_sale: partialSale,
    });
  });
});

describe('E6 — mergePartialChildrenBack: qo`shilgan bolalar hamkor uchun yig`iladi', () => {
  it('⭐ mergedOut — id, holat, summa, nomli qatorlar; son avvalgidek qaytadi', async () => {
    const parent = {
      id: '558',
      total_price: 300000,
      product_quantity: 2,
    } as unknown as Order;
    const child = {
      id: '561',
      status: Order_status.CANCELLED,
      total_price: 150000,
      product_quantity: 1,
      extra_cost: 0,
      paid_amount: 0,
      qr_code_token: 'CANCEL-1-abc',
      parent_order_id: '558',
    };
    const items: Row[] = ITEMS.map((i, idx) => ({ ...i, id: String(idx + 1) }));
    const orderRepo = {
      findOne: jest.fn(() => Promise.resolve(parent)),
      find: jest.fn(() => Promise.resolve([child])),
      save: jest.fn((v: unknown) => Promise.resolve(v)),
    };
    const itemRepo = {
      find: jest.fn(({ where }: { where: { order_id: string } }) =>
        Promise.resolve(items.filter((i) => i.order_id === where.order_id)),
      ),
      create: jest.fn((v: Row) => ({ ...v })),
      save: jest.fn((v: Row) => Promise.resolve(v)),
    };
    // Qaytish pochtasi bilan jo'natilgan qoldiq yo'q (tarixda `cancelled (sent)`).
    const trackingRepo = { find: jest.fn(() => Promise.resolve([])) };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === Order
          ? orderRepo
          : entity === OrderItem
            ? itemRepo
            : entity === OrderTracking
              ? trackingRepo
              : null,
    };
    const svc = Object.create(OrderLifecycleService.prototype) as Record<
      string,
      any
    >;
    Object.assign(svc, {
      removeOrderFromSearch: jest.fn(() => Promise.resolve()),
      syncOrderToSearch: jest.fn(() => Promise.resolve()),
      voidOpenExtraCostApprovals: jest.fn(() => Promise.resolve()),
    });

    const out: MergedPartialChild[] = [];
    const count = await svc.mergePartialChildrenBack(
      manager,
      parent,
      { id: '1' },
      out,
    );

    expect(count).toBe(1);
    expect(out).toEqual([
      {
        id: '561',
        status: Order_status.CANCELLED,
        total_price: 150000,
        extra_cost: 0,
        paid_amount: 0,
        qr_code_token: 'CANCEL-1-abc',
        parent_order_id: '558',
        items: [
          { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
          { product_id: null, product_name: 'Quti', quantity: 1 },
        ],
      },
    ]);
  });
});
