import { of, throwError } from 'rxjs';
import { FindOperator } from 'typeorm';
import { Order_status } from '@app/common';
import { IntegrationServiceService } from './integration-service.service';
import {
  buildShipmentRemainderFields,
  normalizePartnerItems,
  normalizePartnerRemainders,
} from './partner-webhook-remainder';

/**
 * E6 (2026-12-12) — `GET /partner/shipments/:id` va
 * `POST /partner/shipments/status` da qolgan qism.
 *
 * Ilgari qolgan qism faqat webhook bilan borardi: hodisa yetkazilmasa Rizo
 * solishtiruvchisi qaytayotgan molni ko'rmasdi, qisman sotilgan posilka
 * esa «narx pasaydi» bo'lib qolardi. Kontrakt: MARKETPLACE_API.md §6.5.4.
 */

const REF = {
  partner_id: '7',
  external_order_id: 'a1b2c3d4-0000-4000-8000-000000000558',
  order_id: '558',
};

/** Qisman sotilgan asl posilka (3 dan 2 tasi sotildi). */
const soldParent = (over: Record<string, unknown> = {}) => ({
  id: '558',
  external_id: REF.external_order_id,
  status: Order_status.SOLD,
  sold_at: '1765445401235',
  to_be_paid: 275000,
  paid_amount: 0,
  total_price: 300000,
  paid_online_amount: 0,
  extra_cost: 0,
  sale_collectible_amount: 300000,
  market_tariff: 25000,
  qr_code_token: 'qr-558',
  partly_sell_original_total_price: null,
  items: [{ product_id: '41', product_name: 'Simsiz quloqchin', quantity: 2 }],
  ...over,
});

/** order-service `order.partner_remainders` qatori (bola №561). */
const remainderRow = (over: Record<string, unknown> = {}) => ({
  id: '561',
  parent_order_id: '558',
  status: Order_status.CANCELLED_SENT,
  total_price: 150000,
  extra_cost: 0,
  paid_amount: 0,
  collected_from_customer: null,
  elchi_fee: null,
  market_amount: null,
  qr_code_token: 'CANCEL-1765445401235-k3j9x2',
  items: [{ product_id: '41', product_name: 'Simsiz quloqchin', quantity: 1 }],
  ...over,
});

function makeSvc(opts: {
  order: Record<string, unknown>;
  /** `undefined` — order-service javob bermadi (eski versiya / timeout). */
  remainders?: unknown[];
  /** Berilsa — order-service javobi aynan shu (buzilgan / eski shakl). */
  remaindersResponse?: unknown;
  remaindersFail?: boolean;
  productRefs?: Array<{
    elchi_product_id: string;
    external_product_id: string;
  }>;
}) {
  const svc: any = Object.create(IntegrationServiceService.prototype);
  svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  svc.partnerShipmentRefRepo = {
    findOne: jest.fn(() => Promise.resolve(REF)),
  };
  svc.partnerProductRefRepo = {
    find: jest.fn(
      ({ where }: { where: { elchi_product_id: FindOperator<string[]> } }) => {
        const ids = where.elchi_product_id.value.map(String);
        return Promise.resolve(
          (opts.productRefs ?? []).filter((r) =>
            ids.includes(r.elchi_product_id),
          ),
        );
      },
    ),
  };
  svc.orderClient = {
    send: jest.fn(
      (pattern: { cmd: string }, payload: { order_id?: string }) => {
        if (pattern.cmd === 'order.find_by_id') return of(opts.order);
        if (pattern.cmd === 'order.partner_remainders') {
          if (opts.remaindersFail) {
            return throwError(() => new Error('no handler'));
          }
          if ('remaindersResponse' in opts) {
            return of(opts.remaindersResponse);
          }
          return of(
            opts.remainders === undefined
              ? null
              : { order_id: payload.order_id, remainders: opts.remainders },
          );
        }
        return of(null);
      },
    ),
  };
  return svc as IntegrationServiceService & {
    orderClient: { send: jest.Mock };
    partnerProductRefRepo: { find: jest.Mock };
  };
}

const get = async (svc: IntegrationServiceService) =>
  (
    (await svc.getPartnerShipment({ partner_id: '7', shipment_id: '558' })) as {
      data: Record<string, any>;
    }
  ).data;

/** Qisman sotuvdan OLDINGI (#916) javob kalitlari — o'zgarmasligi shart. */
const BASE_KEYS = [
  'shipment_id',
  'external_order_id',
  'status',
  'cod_amount',
  'cod_collected',
  'collected_from_customer',
  'elchi_fee',
  'market_amount',
  'total_price',
  'extra_cost',
  'tracking',
];

describe('E6 — GET /partner/shipments/:id: qolgan qism', () => {
  it("⭐ to'liq sotuv — tana avvalgidek + `remainders: []` (mahsulot ref'lari o'qilmaydi)", async () => {
    const svc = makeSvc({
      order: soldParent({ total_price: 450000 }),
      remainders: [],
    });
    const data = await get(svc);
    expect(Object.keys(data)).toEqual([...BASE_KEYS, 'remainders']);
    expect(data.remainders).toEqual([]);
    expect(svc.partnerProductRefRepo.find).not.toHaveBeenCalled();
    expect(svc.orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.partner_remainders' },
      { order_id: '558' },
    );
  });

  it('⭐ qisman sotuv — webhook bilan ayni maydonlar + remainders[] (joriy holat)', async () => {
    const svc = makeSvc({
      order: soldParent(),
      remainders: [remainderRow()],
      productRefs: [
        { elchi_product_id: '41', external_product_id: 'SKU-8891' },
      ],
    });
    const data = await get(svc);
    // Mavjud maydonlar va ularning tartibi o'zgarmaydi — yangilari oxirida.
    expect(Object.keys(data).slice(0, BASE_KEYS.length)).toEqual(BASE_KEYS);
    expect(data.total_price).toBe(300000);
    const item = {
      external_product_id: 'SKU-8891',
      name: 'Simsiz quloqchin',
    };
    expect(data).toMatchObject({
      partial_sale: true,
      original_total_price: 450000,
      sold_items: [{ ...item, quantity: 2 }],
      remaining_items: [{ ...item, quantity: 1 }],
      remaining_total_price: 150000,
      remaining_shipment_id: '561',
    });
    expect(data.remainders).toEqual([
      {
        remaining_shipment_id: '561',
        parent_shipment_id: '558',
        status: 'cancelled (sent)',
        cod_collected: 0,
        market_paid_amount: 0,
        collected_from_customer: null,
        elchi_fee: null,
        market_amount: null,
        total_price: 150000,
        extra_cost: 0,
        remaining_items: [{ ...item, quantity: 1 }],
        remaining_qr_code_token: 'CANCEL-1765445401235-k3j9x2',
      },
    ]);
  });

  it('POST /partner/shipments/status (bulk) ham ayni maydonlarni beradi', async () => {
    const svc = makeSvc({ order: soldParent(), remainders: [remainderRow()] });
    const res = (await svc.getPartnerShipmentsBulk({
      partner_id: '7',
      shipment_ids: ['558'],
    })) as { data: { items: Array<Record<string, any>> } };
    expect(res.data.items[0]).toMatchObject({
      shipment_id: '558',
      partial_sale: true,
      remaining_shipment_id: '561',
    });
    expect(res.data.items[0].remainders).toHaveLength(1);
  });

  it("narx tushirib sotuv (bola yo'q) — partial_sale, remaining bo'sh, remainders []", async () => {
    const svc = makeSvc({
      order: soldParent({
        total_price: 350000,
        partly_sell_original_total_price: 500000,
      }),
      remainders: [],
    });
    const data = await get(svc);
    expect(data).toMatchObject({
      partial_sale: true,
      original_total_price: 500000,
      remaining_items: [],
      remaining_total_price: 0,
      remaining_shipment_id: null,
    });
    expect(data.remainders).toEqual([]);
  });

  it('⭐ hamma qolgan qism asl posilkaga qayta qo`shilgan (waiting, tirik qolgan qism yo`q) — `remainders: []`, partial_sale yo`q', async () => {
    const svc = makeSvc({
      order: soldParent({
        status: Order_status.WAITING,
        sold_at: null,
        sale_collectible_amount: null,
      }),
      remainders: [],
    });
    const data = await get(svc);
    expect(Object.keys(data)).toEqual([...BASE_KEYS, 'remainders']);
    expect(data.remainders).toEqual([]);
  });

  it.each([
    ['remainders massivi yo`q', { order_id: '558' }],
    ['remainders massiv emas', { order_id: '558', remainders: 'x' }],
  ])(
    '⭐ buzilgan javob (%s) — o`qilmadi deb hisoblanadi: `remainders` maydoni YO`Q',
    async (_label, response) => {
      const svc = makeSvc({
        order: soldParent({ total_price: 450000 }),
        remaindersResponse: response,
      });
      const data = await get(svc);
      expect(Object.keys(data)).toEqual(BASE_KEYS);
      expect(svc.logger.warn).toHaveBeenCalled();
    },
  );

  it("asl posilka rollbackdan keyin waiting, qolgan qism pochtada — faqat remainders[], partial_sale yo'q", async () => {
    const svc = makeSvc({
      order: soldParent({
        status: Order_status.WAITING,
        sold_at: null,
        sale_collectible_amount: null,
      }),
      remainders: [remainderRow()],
    });
    const data = await get(svc);
    expect(data).not.toHaveProperty('partial_sale');
    expect(data).not.toHaveProperty('original_total_price');
    expect(data.remainders.map((r: any) => r.remaining_shipment_id)).toEqual([
      '561',
    ]);
  });

  it('⭐ order-service javob bermasa — tana avvalgidek, GET yiqilmaydi', async () => {
    for (const opts of [{ remainders: undefined }, { remaindersFail: true }]) {
      const svc = makeSvc({ order: soldParent(), ...opts });
      const data = await get(svc);
      expect(Object.keys(data)).toEqual(BASE_KEYS);
      expect((svc as any).logger.warn).toHaveBeenCalled();
    }
  });

  it("mahsulot ref'lari o'qilmasa — external_product_id null, javob baribir", async () => {
    const svc = makeSvc({ order: soldParent(), remainders: [remainderRow()] });
    svc.partnerProductRefRepo.find.mockRejectedValueOnce(new Error('db down'));
    const data = await get(svc);
    expect(data.remaining_items).toEqual([
      { external_product_id: null, name: 'Simsiz quloqchin', quantity: 1 },
    ]);
  });
});

describe('E6 — buildShipmentRemainderFields (sof)', () => {
  const ext = new Map<string, string | null>();
  const build = (
    over: Partial<Parameters<typeof buildShipmentRemainderFields>[0]>,
  ) =>
    buildShipmentRemainderFields({
      shipmentId: '558',
      status: 'sold',
      totalPrice: 300000,
      priceCutOriginalTotal: null,
      soldItems: normalizePartnerItems([
        { product_id: '41', product_name: 'Quloqchin', quantity: 2 },
      ]),
      remainders: [],
      externalIds: ext,
      ...over,
    });

  it("qolgan qism ham narx tushirish ham yo'q — faqat `remainders: []`", () => {
    expect(build({})).toEqual({ remainders: [] });
  });

  it('⭐ qolgan qism o`zi qisman sotildi (nabira) — summa va mahsulotlar zanjir bo`yicha, id — to`g`ridan-to`g`ri bola', () => {
    const remainders = normalizePartnerRemainders({
      remainders: [
        remainderRow({
          status: 'sold',
          total_price: 50000,
          paid_amount: 0,
          collected_from_customer: 50000,
          elchi_fee: 25000,
          market_amount: 25000,
          items: [{ product_id: '41', product_name: 'Quloqchin', quantity: 1 }],
        }),
        remainderRow({
          id: '570',
          parent_order_id: '561',
          status: 'cancelled',
          total_price: 100000,
          items: [{ product_id: '42', product_name: 'Kabel', quantity: 1 }],
        }),
      ],
    });
    const out = build({ remainders });
    expect(out).toMatchObject({
      partial_sale: true,
      original_total_price: 450000,
      remaining_total_price: 150000,
      remaining_shipment_id: '561',
      remaining_items: [
        { external_product_id: null, name: 'Quloqchin', quantity: 1 },
        { external_product_id: null, name: 'Kabel', quantity: 1 },
      ],
    });
    expect(
      (out.remainders as Array<Record<string, unknown>>).map((r) => [
        r.remaining_shipment_id,
        r.parent_shipment_id,
        r.status,
        r.market_amount,
      ]),
    ).toEqual([
      // Nabira (570) bolaga (561) bog'langan — hamkor uni ildizning
      // bolasi deb ochmasin (Rizo, 2026-12-12).
      ['561', '558', 'sold', 25000],
      ['570', '561', 'cancelled', null],
    ]);
  });

  it('bir nechta to`g`ridan-to`g`ri qolgan qism — remaining_shipment_id eng so`nggisi', () => {
    const remainders = normalizePartnerRemainders({
      remainders: [
        remainderRow({ id: '561', total_price: 100000 }),
        remainderRow({ id: '590', total_price: 50000 }),
      ],
    });
    expect(build({ remainders })).toMatchObject({
      remaining_shipment_id: '590',
      remaining_total_price: 150000,
      original_total_price: 450000,
    });
  });

  it('⭐ narx tushirish + oldingi sotuvdan qolgan qism — remaining_shipment_id null (sotuv hodisasidagi kabi), qolgan qism remainders[] da', () => {
    const remainders = normalizePartnerRemainders({
      remainders: [remainderRow({ total_price: 150000 })],
    });
    const out = build({
      totalPrice: 250000,
      priceCutOriginalTotal: 300000,
      remainders,
    });
    expect(out).toMatchObject({
      partial_sale: true,
      original_total_price: 450000,
      remaining_total_price: 150000,
      // Joriy sotuv bola ochmagan: 561 avvalgi sotuvniki.
      remaining_shipment_id: null,
    });
    expect(
      (out.remainders as Array<Record<string, unknown>>).map(
        (r) => r.remaining_shipment_id,
      ),
    ).toEqual(['561']);
  });

  it.each(['paid', 'partly_paid'])(
    '%s ham sotuv holati — qisman sotuv maydonlari bor',
    (status) => {
      const remainders = normalizePartnerRemainders({
        remainders: [remainderRow()],
      });
      expect(build({ status, remainders })).toHaveProperty(
        'partial_sale',
        true,
      );
    },
  );

  it("normalizePartnerRemainders: wrap qilingan javob, id'siz va obyekt bo'lmagan qatorlar tashlanadi", () => {
    const rows = normalizePartnerRemainders({
      data: {
        remainders: [
          null,
          'x',
          { status: 'cancelled' },
          remainderRow({ total_price: '150000.00', paid_amount: '0' }),
        ],
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: '561', total_price: 150000 });
    expect(normalizePartnerRemainders(null)).toEqual([]);
    expect(normalizePartnerRemainders({ remainders: 'x' })).toEqual([]);
  });
});
