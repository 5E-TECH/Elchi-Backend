import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import { IntegrationServiceService } from './integration-service.service';

/**
 * BE-135 (1-qism) — hamkor posilkasidagi fiskal chek maydonlari
 * (integration-service): order-service'ga uzatish, to'liqlik / jami tekshiruvi,
 * takroriy POST, PATCH va GET. Bazaga yozilishi —
 * `order-service/src/lifecycle/partner-receipt.BE-135.pg.spec.ts`.
 */
type Row = Record<string, any>;

const FISCAL = {
  name: 'Quloqchin',
  mxik_code: '06402001001000000',
  package_code: '1505012',
  commitent_tin: '301234567',
  commission: true,
};
const ITEM = {
  name: 'Quloqchin #12',
  quantity: 2,
  external_product_id: '12',
  price: 100_000,
  fiscal: FISCAL,
};
const COLUMNS = {
  unit_price: 100_000,
  mxik_code: FISCAL.mxik_code,
  fiscal_name: FISCAL.name,
  package_code: FISCAL.package_code,
  commitent_tin: FISCAL.commitent_tin,
  is_commission: true,
};
const POST = {
  partner_id: '7',
  external_order_id: 'ord-9',
  elchi_market_id: '500',
  customer: { name: 'Ali', phone: '+998901234567' },
  district_id: '10',
  region_id: '1',
  items: [ITEM],
  delivery_price: 25_000,
  cod_amount: 225_000,
};
/** `order.partner_receipt` javobi. */
const STORED = {
  order_id: '900',
  delivery_price: 25_000,
  items: [
    {
      product_id: '41',
      name: 'Quloqchin #12',
      quantity: 2,
      price: 100_000,
      fiscal: FISCAL,
    },
  ],
};
const ORDER = {
  id: '900',
  status: 'new',
  total_price: 225_000,
  paid_online_amount: 0,
  to_be_paid: 225_000,
  market_id: '500',
  qr_code_token: 'qr-abc',
  items: [{ product_id: '41', quantity: 2, mxik_code: FISCAL.mxik_code }],
};

function makeService(
  opts: { existing?: boolean; order?: Row; stored?: unknown } = {},
) {
  const order = opts.order ?? ORDER;
  const sent: Array<{ cmd: string; payload: Row }> = [];
  const orderClient = {
    send: jest.fn(({ cmd }: { cmd: string }, payload: Row) => {
      sent.push({ cmd, payload });
      if (cmd === 'order.find_by_id') return of(order);
      if (cmd === 'order.partner_receipt') {
        return of('stored' in opts ? opts.stored : STORED);
      }
      if (cmd === 'order.partner_remainders') return of({ remainders: [] });
      if (cmd === 'order.create') return of({ id: '900', status: 'new' });
      if (cmd === 'order.update_full') return of(order);
      return of(null);
    }),
  };
  const svc: Row = Object.create(IntegrationServiceService.prototype);
  svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  svc.partnerShipmentRefRepo = {
    findOne: jest.fn().mockResolvedValue(
      opts.existing
        ? {
            partner_id: '7',
            order_id: '900',
            external_order_id: 'ord-9',
          }
        : null,
    ),
    create: (x: unknown) => x,
    save: (x: unknown) => Promise.resolve(x),
  };
  svc.partnerMarketRefRepo = {
    findOne: jest.fn().mockResolvedValue({ id: '1' }),
  };
  svc.partnerProductRefRepo = {
    findOne: jest.fn().mockResolvedValue({ elchi_product_id: '41' }),
    find: jest
      .fn()
      .mockResolvedValue([
        { elchi_product_id: '41', external_product_id: '12' },
      ]),
  };
  svc.identityClient = { send: jest.fn(() => of({ id: '77' })) };
  svc.orderClient = orderClient;
  const payloadOf = (cmd: string) =>
    sent.find((call) => call.cmd === cmd)?.payload;
  return {
    svc: svc as unknown as IntegrationServiceService,
    logger: svc.logger as { warn: jest.Mock },
    identity: svc.identityClient as { send: jest.Mock },
    sent,
    payloadOf,
  };
}

async function rpcError(promise: Promise<unknown>): Promise<Row> {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RpcException);
  return (error as RpcException).getError() as Row;
}

describe('BE-135 — POST /partner/shipments: chek maydonlari', () => {
  it('⭐ TC1: chek ustunlari va yetkazish order.create ga uzatiladi, pul maydonlari o`sha', async () => {
    const { svc, payloadOf } = makeService();

    const res = (await svc.createPartnerShipment(POST)) as Row;

    expect(res.statusCode).toBe(201);
    const { dto } = payloadOf('order.create') as Row;
    expect(dto).toMatchObject({
      total_price: 225_000,
      to_be_paid: 225_000,
      paid_online_amount: 0,
      customer_delivery_price: 25_000,
      items: [
        {
          product_id: '41',
          product_name: 'Quloqchin #12',
          quantity: 2,
          ...COLUMNS,
        },
      ],
    });
    // Izoh (kuryerga ko'rinadi) — STIRsiz.
    expect(dto.comment).toBe('Marketplace: 2x Quloqchin #12');
  });

  it('⭐ TC3: chek maydonlarisiz yuklama AYNAN avvalgidek (yangi kalit yo`q)', async () => {
    const { svc, payloadOf, logger } = makeService();

    await svc.createPartnerShipment({
      ...POST,
      items: [{ name: 'Kitob', quantity: 1 }],
      delivery_price: undefined,
    });

    const { dto } = payloadOf('order.create') as Row;
    expect(dto.items).toStrictEqual([
      { product_id: null, product_name: 'Kitob', quantity: 1 },
    ]);
    expect(Object.keys(dto)).not.toContain('customer_delivery_price');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each<[string, Row, RegExp]>([
    [
      'delivery_price siz',
      { delivery_price: undefined },
      /delivery_price yo'q/,
    ],
    [
      'bitta qator cheksiz',
      { items: [ITEM, { name: 'B', quantity: 1 }] },
      /items\[1\]\.price yo'q/,
    ],
    ['faqat delivery_price', { items: [{ name: 'B' }] }, /items\[0\]\.price/],
    ['jami ≠ COD', { cod_amount: 220_000 }, /225000.*220000.*teng emas/],
    [
      'oldindan to`langan (COD 0)',
      { cod_amount: 0, subtotal: 225_000 },
      /teng emas/,
    ],
  ])(
    '⭐ %s — 400, HECH NARSA yaratilmaydi, sababi logda',
    async (_name, over, pattern) => {
      const { svc, sent, identity, logger } = makeService();

      const error = await rpcError(
        svc.createPartnerShipment({ ...POST, ...over }),
      );

      expect(error.statusCode).toBe(400);
      expect(error.message).toMatch(pattern);
      expect(sent).toEqual([]);
      expect(identity.send).not.toHaveBeenCalled();
      const text = String(logger.warn.mock.calls[0][0]);
      expect(text).toMatch(pattern);
      expect(text).toContain('external_order_id=ord-9');
      expect(text).not.toContain(FISCAL.commitent_tin);
    },
  );
});

describe('BE-135 — takroriy POST', () => {
  it('chek bir xil — mismatched_fields bo`sh', async () => {
    const { svc, payloadOf } = makeService({ existing: true });
    const res = (await svc.createPartnerShipment(POST)) as Row;
    expect(res.data).toMatchObject({ idempotent: true, mismatched_fields: [] });
    expect(payloadOf('order.create')).toBeUndefined();
  });

  it('⭐ chek farq qilsa — QO`LLANMAYDI, `receipt` farqi va logda', async () => {
    const { svc, logger } = makeService({ existing: true });
    const res = (await svc.createPartnerShipment({
      ...POST,
      items: [{ ...ITEM, fiscal: { ...FISCAL, package_code: '999' } }],
    })) as Row;
    expect(res.statusCode).toBe(200);
    expect(res.data.mismatched_fields).toEqual(['receipt']);
    expect(String(logger.warn.mock.calls[0][0])).toContain("QO'LLANMADI");
  });

  it('saqlangan posilkada chek yo`q, takrorida bor — farq aytiladi', async () => {
    const { svc, sent } = makeService({
      existing: true,
      order: { ...ORDER, items: [{ product_id: '41', quantity: 2 }] },
    });
    const res = (await svc.createPartnerShipment(POST)) as Row;
    expect(res.data.mismatched_fields).toEqual(['receipt']);
    expect(sent.map((c) => c.cmd)).not.toContain('order.partner_receipt');
  });

  it('takrori cheksiz (marketplace zaxira yo`li) — farq emas, so`rov ham yo`q', async () => {
    const { svc, sent } = makeService({ existing: true });
    const res = (await svc.createPartnerShipment({
      ...POST,
      items: [{ name: 'Quloqchin #12', quantity: 2 }],
      delivery_price: undefined,
    })) as Row;
    expect(res.data.mismatched_fields).toEqual([]);
    expect(sent.map((c) => c.cmd)).toEqual(['order.find_by_id']);
  });

  it('chala chekli takror posilkani YO`QOTMAYDI: 400 emas, 200 + farq', async () => {
    const { svc } = makeService({ existing: true });
    const res = (await svc.createPartnerShipment({
      ...POST,
      delivery_price: undefined,
    })) as Row;
    expect(res.data).toMatchObject({
      shipment_id: '900',
      mismatched_fields: ['receipt'],
    });
  });

  it('order-service chekni bermasa — soxta farq chiqarilmaydi', async () => {
    const { svc } = makeService({ existing: true, stored: null });
    const res = (await svc.createPartnerShipment(POST)) as Row;
    expect(res.data.mismatched_fields).toEqual([]);
  });
});

describe('BE-135 — PATCH /partner/shipments/:id', () => {
  const patch = (svc: IntegrationServiceService, over: Row) =>
    svc.updatePartnerShipment({
      partner_id: '7',
      shipment_id: '900',
      ...over,
    }) as Promise<Row>;

  it('⭐ chek bilan `items` — yangi ustunlar va yetkazish, YANGI COD bilan tekshiriladi', async () => {
    const { svc, payloadOf } = makeService({ existing: true });
    const res = await patch(svc, {
      items: [{ ...ITEM, quantity: 1 }],
      delivery_price: 30_000,
      cod_amount: 130_000,
    });
    expect(res.data.updated_fields).toEqual([
      'cod_amount',
      'subtotal',
      'delivery_price',
      'items',
    ]);
    expect((payloadOf('order.update_full') as Row).dto).toStrictEqual({
      total_price: 130_000,
      to_be_paid: 130_000,
      paid_online_amount: 0,
      customer_delivery_price: 30_000,
      items: [
        {
          product_id: '41',
          product_name: 'Quloqchin #12',
          quantity: 1,
          ...COLUMNS,
        },
      ],
    });
  });

  it('COD yuborilmasa — buyurtmadagi joriy COD bilan tekshiriladi', async () => {
    const { svc, payloadOf } = makeService({ existing: true });
    await patch(svc, { items: [ITEM], delivery_price: 25_000 });
    expect((payloadOf('order.update_full') as Row).dto).not.toHaveProperty(
      'total_price',
    );
    const other = makeService({ existing: true });
    const error = await rpcError(
      patch(other.svc, { items: [ITEM], delivery_price: 1 }),
    );
    expect(error).toMatchObject({ statusCode: 400 });
    expect(other.payloadOf('order.update_full')).toBeUndefined();
  });

  it('chek maydonlarisiz `items` — yuklama avvalgidek (ko`chirish order-service`da)', async () => {
    const { svc, payloadOf } = makeService({ existing: true });
    const res = await patch(svc, { items: [{ name: 'Kitob', quantity: 1 }] });
    expect((payloadOf('order.update_full') as Row).dto).toStrictEqual({
      items: [{ product_id: null, product_name: 'Kitob', quantity: 1 }],
    });
    expect(res.data.updated_fields).toEqual(['items']);
  });

  it('yolg`iz delivery_price — 400 (chek to`plam bo`lib keladi)', async () => {
    const { svc } = makeService({ existing: true });
    const error = await rpcError(patch(svc, { delivery_price: 5_000 }));
    expect(error).toMatchObject({ statusCode: 400 });
    expect(error.message).toMatch(/items bo'sh/);
  });

  it('qabul qilingan posilka cheki — 409 (narx va mahsulot kabi)', async () => {
    const { svc } = makeService({
      existing: true,
      order: { ...ORDER, status: 'received' },
    });
    const error = await rpcError(
      patch(svc, { items: [ITEM], delivery_price: 25_000 }),
    );
    expect(error.statusCode).toBe(409);
  });
});

describe('BE-135 — GET /partner/shipments/:id `receipt`', () => {
  const get = async (opts: Parameters<typeof makeService>[0]) => {
    const h = makeService({ existing: true, ...opts });
    const res = (await h.svc.getPartnerShipment({
      partner_id: '7',
      shipment_id: '900',
    })) as Row;
    return { ...h, data: res.data as Row };
  };

  it('⭐ saqlangan chek so`rov shaklida, to`liqligi bilan', async () => {
    const { data } = await get({});
    expect(data.receipt).toEqual({
      complete: true,
      problem: null,
      total: 225_000,
      delivery_price: 25_000,
      items: [
        {
          name: 'Quloqchin #12',
          quantity: 2,
          external_product_id: '12',
          price: 100_000,
          fiscal: FISCAL,
        },
      ],
    });
  });

  it('⭐ TC3: cheksiz posilkada `receipt` maydoni YO`Q va qo`shimcha RPC yo`q', async () => {
    const { data, sent } = await get({
      order: { ...ORDER, items: [{ product_id: '41', quantity: 2 }] },
    });
    expect(data).not.toHaveProperty('receipt');
    expect(sent.map((c) => c.cmd)).not.toContain('order.partner_receipt');
  });

  it('⭐ COD keyin o`zgargan — ma`lumot joyida, `complete: false` va sababi', async () => {
    const { data } = await get({ order: { ...ORDER, total_price: 200_000 } });
    expect(data.receipt).toMatchObject({
      complete: false,
      problem: 'chek jami (225000) cod_amount (200000) ga teng emas',
      total: 225_000,
    });
  });

  it('order-service javob bermasa — `receipt: null`, posilka holati baribir qaytadi', async () => {
    const { data } = await get({ stored: null });
    expect(data).toMatchObject({ status: 'new', receipt: null });
  });
});
