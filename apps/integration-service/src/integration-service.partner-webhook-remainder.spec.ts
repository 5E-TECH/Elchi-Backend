import { FindOperator } from 'typeorm';
import { IntegrationServiceService } from './integration-service.service';
import {
  buildExternalProductIdMap,
  normalizePartnerItems,
} from './partner-webhook-remainder';

/**
 * E6 / holat-13 (2026-12-11) — qisman sotuvdan qolgan qism hamkorga.
 *
 * Staging'da №558 qisman sotildi, qolgan mol №561 bola buyurtmaga o'tdi.
 * Rizo faqat kamaygan `sold` ni ko'rib «nomuvofiqlik» qo'ygan, №561 haqida
 * umuman bilmagan. Kontrakt (MARKETPLACE_API.md §6.5.4):
 *  - sotuv hodisasiga QO'SHIMCHA maydonlar (mavjudlari o'zgarmaydi);
 *  - bola holatlari — `shipment.remainder_status_changed`, OTA ref bilan;
 *  - rollbackda qo'shilsa — `status: "merged"`.
 */

const PARENT_REF = {
  partner_id: '7',
  external_order_id: 'a1b2c3d4-0000-4000-8000-000000000558',
  order_id: '558',
};

function makeSvc(
  over: {
    refs?: Record<string, typeof PARENT_REF | null>;
    productRefs?: Array<{
      elchi_product_id: string;
      external_product_id: string;
    }>;
    productRefsFail?: boolean;
  } = {},
) {
  const svc: any = Object.create(IntegrationServiceService.prototype);
  const refs = over.refs ?? { '558': PARENT_REF };
  svc.partnerShipmentRefRepo = {
    findOne: jest.fn(({ where }: { where: { order_id: string } }) =>
      Promise.resolve(refs[String(where.order_id)] ?? null),
    ),
  };
  const saved: any[] = [];
  svc.partnerWebhookOutboxRepo = {
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: any) => {
      saved.push(x);
      return Promise.resolve({ id: String(saved.length), ...x });
    }),
    findOne: jest.fn(() => Promise.resolve(null)),
  };
  svc.partnerProductRefRepo = {
    find: jest.fn(
      ({
        where,
      }: {
        where: { partner_id: string; elchi_product_id: FindOperator<string[]> };
      }) => {
        if (over.productRefsFail) return Promise.reject(new Error('db down'));
        const ids = where.elchi_product_id.value.map(String);
        return Promise.resolve(
          (over.productRefs ?? []).filter((r) =>
            ids.includes(String(r.elchi_product_id)),
          ),
        );
      },
    ),
  };
  svc.partnerRepo = {
    findOne: jest.fn(() => Promise.resolve({ id: '7', status_map: null })),
  };
  svc.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  svc.processPendingPartnerWebhooks = jest.fn(() => Promise.resolve());
  // `any` — specda private metodlar va mock'larga to'g'ridan-to'g'ri murojaat.
  return { svc, saved };
}

/** `shipment.status_changed` ning e'lon qilingan (eski) kalitlari. */
const LEGACY_SOLD_KEYS = [
  'event',
  'event_id',
  'external_order_id',
  'shipment_id',
  'status',
  'cod_collected',
  'market_paid_amount',
  'collected_from_customer',
  'elchi_fee',
  'market_amount',
  'total_price',
  'extra_cost',
  'occurred_at',
];

const soldDto = (over: Record<string, unknown> = {}) => ({
  order_id: '558',
  external_order_id: 'x',
  action: 'sold',
  old_status: 'waiting',
  new_status: 'sold',
  cod_collected: 0,
  market_paid_amount: 0,
  collected_from_customer: 300000,
  elchi_fee: 25000,
  market_amount: 275000,
  total_price: 300000,
  extra_cost: 0,
  ...over,
});

const PARTIAL = {
  original_total_price: 450000,
  remaining_total_price: 150000,
  remaining_order_id: '561',
  sold_items: [
    { product_id: '42', product_name: 'Quloqchin', quantity: 2 },
    { product_id: null, product_name: 'Sovg`a qutisi', quantity: 1 },
  ],
  remaining_items: [
    { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
  ],
};

describe('E6 — qisman sotuv: sotuv hodisasiga qo`shimcha maydonlar', () => {
  it('⭐ to`liq sotuv — tana avvalgidek (yangi maydon YO`Q)', async () => {
    const { svc, saved } = makeSvc();
    await svc.enqueuePartnerWebhook(soldDto());

    expect(saved).toHaveLength(1);
    expect(saved[0].event_type).toBe('shipment.status_changed');
    expect(Object.keys(saved[0].payload)).toEqual(LEGACY_SOLD_KEYS);
    // Oddiy hodisada mahsulot bog'lanishlari so'ralmaydi.
    expect(svc.partnerProductRefRepo.find).not.toHaveBeenCalled();
  });

  it('⭐ qisman sotuv — eski kalitlar o`z o`rnida, yangi maydonlar qo`shiladi', async () => {
    const { svc, saved } = makeSvc({
      productRefs: [{ elchi_product_id: '42', external_product_id: 'SKU-42' }],
    });
    await svc.enqueuePartnerWebhook(soldDto({ partial_sale: PARTIAL }));

    const payload = saved[0].payload;
    expect(saved[0].event_type).toBe('shipment.status_changed');
    expect(saved[0].order_id).toBe('558');
    // Mavjud kalitlar o'chirilmaydi/nomi o'zgarmaydi, tartibi saqlanadi.
    const keys = Object.keys(payload);
    expect(keys.filter((k) => LEGACY_SOLD_KEYS.includes(k))).toEqual(
      LEGACY_SOLD_KEYS,
    );
    expect(payload).toMatchObject({
      event: 'shipment.status_changed',
      external_order_id: PARENT_REF.external_order_id,
      shipment_id: '558',
      status: 'sold',
      total_price: 300000,
      collected_from_customer: 300000,
      partial_sale: true,
      original_total_price: 450000,
      remaining_total_price: 150000,
      remaining_shipment_id: '561',
    });
    expect(payload.sold_items).toEqual([
      { external_product_id: 'SKU-42', name: 'Quloqchin', quantity: 2 },
      // Katalogsiz qator — hamkor id'si yo'q, nom bilan.
      { external_product_id: null, name: 'Sovg`a qutisi', quantity: 1 },
    ]);
    expect(payload.remaining_items).toEqual([
      { external_product_id: 'SKU-42', name: 'Quloqchin', quantity: 1 },
    ]);
    expect(svc.partnerProductRefRepo.find).toHaveBeenCalledTimes(1);
    expect(
      svc.partnerProductRefRepo.find.mock.calls[0][0].where.partner_id,
    ).toBe('7');
  });

  it('narx tushirib sotuv (bola yo`q) — remaining bo`sh, 0, null', async () => {
    const { svc, saved } = makeSvc();
    await svc.enqueuePartnerWebhook(
      soldDto({
        total_price: 350000,
        partial_sale: {
          original_total_price: 500000,
          remaining_total_price: 0,
          remaining_order_id: null,
          sold_items: [
            { product_id: '42', product_name: 'Kurtka', quantity: 1 },
          ],
          remaining_items: [],
        },
      }),
    );
    expect(saved[0].payload).toMatchObject({
      partial_sale: true,
      original_total_price: 500000,
      remaining_items: [],
      remaining_total_price: 0,
      remaining_shipment_id: null,
      total_price: 350000,
    });
  });

  it('mahsulot bog`lanishini o`qib bo`lmasa — hodisa baribir ketadi (id null)', async () => {
    const { svc, saved } = makeSvc({ productRefsFail: true });
    const res: any = await svc.enqueuePartnerWebhook(
      soldDto({ partial_sale: PARTIAL }),
    );
    expect(res.statusCode).toBe(201);
    expect(saved[0].payload.sold_items[0]).toEqual({
      external_product_id: null,
      name: 'Quloqchin',
      quantity: 2,
    });
    expect(svc.logger.warn).toHaveBeenCalled();
  });
});

describe('E6 — qolgan qism (bola buyurtma) hodisalari', () => {
  const remainderDto = (over: Record<string, unknown> = {}) => ({
    order_id: '561',
    remainder_of_order_id: '558',
    remainder_parent_order_id: '558',
    action: 'canceled',
    old_status: 'cancelled',
    new_status: 'cancelled (sent)',
    cod_collected: 0,
    market_paid_amount: 0,
    collected_from_customer: null,
    elchi_fee: null,
    market_amount: null,
    total_price: 150000,
    extra_cost: 0,
    remainder_items: [
      { product_id: '42', product_name: 'Quloqchin', quantity: 1 },
    ],
    remainder_qr_code_token: 'CANCEL-1765400000000-abc123',
    ...over,
  });

  it('⭐ ota posilka ref`iga bog`lanadi, bola — remaining_shipment_id', async () => {
    const { svc, saved } = makeSvc({
      productRefs: [{ elchi_product_id: '42', external_product_id: 'SKU-42' }],
    });
    const res: any = await svc.enqueuePartnerWebhook(remainderDto());

    expect(res.statusCode).toBe(201);
    // Ref OTA buyurtma bo'yicha qidiriladi (bolada ref yo'q).
    expect(svc.partnerShipmentRefRepo.findOne).toHaveBeenCalledWith({
      where: { order_id: '558', isDeleted: false },
    });
    expect(saved[0]).toMatchObject({
      partner_id: '7',
      // Outbox qatori — bola (dedup davri bolaniki).
      order_id: '561',
      external_order_id: PARENT_REF.external_order_id,
      event_type: 'shipment.remainder_status_changed',
      new_status: 'cancelled (sent)',
      status: 'pending',
    });
    const payload = saved[0].payload;
    expect(payload).toMatchObject({
      event: 'shipment.remainder_status_changed',
      external_order_id: PARENT_REF.external_order_id,
      shipment_id: '558',
      remaining_shipment_id: '561',
      parent_shipment_id: '558',
      status: 'cancelled (sent)',
      cod_collected: 0,
      collected_from_customer: null,
      elchi_fee: null,
      market_amount: null,
      total_price: 150000,
      extra_cost: 0,
      remaining_items: [
        { external_product_id: 'SKU-42', name: 'Quloqchin', quantity: 1 },
      ],
      remaining_qr_code_token: 'CANCEL-1765400000000-abc123',
    });
    expect(typeof payload.event_id).toBe('string');
    expect(typeof payload.occurred_at).toBe('string');
    // Qisman sotuv maydonlari va `merged_into_shipment_id` bu hodisada yo'q.
    expect(payload).not.toHaveProperty('partial_sale');
    expect(payload).not.toHaveProperty('sold_items');
    expect(payload).not.toHaveProperty('merged_into_shipment_id');
  });

  it('⭐ nabira (qolgan qism o`zi qisman sotildi) — shipment_id ildiz, parent_shipment_id bola', async () => {
    // Rizo (2026-12-12): usiz nabira ildizning bolasi deb ochilib, ildizning
    // SOTILGAN mahsuloti noto'g'ri kamayardi.
    const { svc, saved } = makeSvc();
    await svc.enqueuePartnerWebhook(
      remainderDto({
        order_id: '570',
        remainder_parent_order_id: '561',
        old_status: 'waiting',
        new_status: 'cancelled',
      }),
    );
    expect(saved[0].order_id).toBe('570');
    expect(saved[0].payload).toMatchObject({
      external_order_id: PARENT_REF.external_order_id,
      shipment_id: '558',
      remaining_shipment_id: '570',
      parent_shipment_id: '561',
      status: 'cancelled',
    });
  });

  it('eski order-service (remainder_parent_order_id yo`q) — parent_shipment_id null, taxmin qilinmaydi', async () => {
    const { svc, saved } = makeSvc();
    const dto: Record<string, unknown> = remainderDto();
    delete dto.remainder_parent_order_id;
    await svc.enqueuePartnerWebhook(dto);
    expect(saved[0].payload.parent_shipment_id).toBeNull();
  });

  it('⭐ rollback: `merged` — merged_into_shipment_id bilan', async () => {
    const { svc, saved } = makeSvc();
    await svc.enqueuePartnerWebhook(
      remainderDto({
        action: 'merged',
        old_status: 'cancelled',
        new_status: 'merged',
        merged_into_order_id: '558',
      }),
    );
    expect(saved[0].event_type).toBe('shipment.remainder_status_changed');
    expect(saved[0].new_status).toBe('merged');
    expect(saved[0].payload).toMatchObject({
      status: 'merged',
      shipment_id: '558',
      remaining_shipment_id: '561',
      merged_into_shipment_id: '558',
      collected_from_customer: null,
    });
  });

  it('ota posilka hamkorniki emas — no-op', async () => {
    const { svc, saved } = makeSvc({ refs: {} });
    const res: any = await svc.enqueuePartnerWebhook(remainderDto());
    expect(res.data).toEqual({ skipped: 'not a partner order' });
    expect(saved).toHaveLength(0);
  });

  it('bola hodisasida `partial_sale` kelsa ham e`tiborsiz (faqat ota sotuvida)', async () => {
    const { svc, saved } = makeSvc();
    await svc.enqueuePartnerWebhook(
      remainderDto({ new_status: 'sold', partial_sale: PARTIAL }),
    );
    expect(saved[0].payload).not.toHaveProperty('partial_sale');
    expect(saved[0].payload.event).toBe('shipment.remainder_status_changed');
  });
});

describe('E6 — yordamchilar', () => {
  it('bitta katalog mahsulotiga ikki hamkor id`si — taxmin emas, null', () => {
    const map = buildExternalProductIdMap([
      { elchi_product_id: '42', external_product_id: 'SKU-A' },
      { elchi_product_id: '42', external_product_id: 'SKU-B' },
      { elchi_product_id: '43', external_product_id: 'SKU-C' },
      { elchi_product_id: '43', external_product_id: 'SKU-C' },
    ]);
    expect(map.get('42')).toBeNull();
    expect(map.get('43')).toBe('SKU-C');
  });

  it('normalizePartnerItems — miqdori musbat bo`lmagan / buzuq qator tashlanadi', () => {
    expect(
      normalizePartnerItems([
        { product_id: 42, product_name: ' Quloqchin ', quantity: '2' },
        { product_id: null, product_name: 'Bo`sh', quantity: 0 },
        null,
        'x',
        { product_id: '', product_name: '', quantity: 1 },
      ]),
    ).toEqual([
      { product_id: '42', product_name: 'Quloqchin', quantity: 2 },
      { product_id: null, product_name: null, quantity: 1 },
    ]);
    expect(normalizePartnerItems(undefined)).toEqual([]);
  });
});
