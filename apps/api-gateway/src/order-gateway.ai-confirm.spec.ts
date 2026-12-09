import 'reflect-metadata';
import { BadRequestException, Logger } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import type { ConfigService } from '@nestjs/config';
import type { ClientProxy } from '@nestjs/microservices';
import {
  defer,
  finalize,
  map,
  NEVER,
  type Observable,
  of,
  throwError,
  timer,
} from 'rxjs';
import { Where_deliver } from '@app/common';
import { OrderGatewayController } from './order-gateway.controller';
import { ROLES_KEY } from './auth/roles.decorator';
import type { AiStatusPoller } from './ai/ai-status.poller';
import type {
  AiConfirmCustomerDto,
  AiConfirmOrderDto,
} from './dto/ai-order.swagger.dto';

/** Nest route metadata'si metod funksiyasining o'zida saqlanadi. */
const handlerOf = (name: keyof OrderGatewayController): object =>
  Object.getOwnPropertyDescriptor(OrderGatewayController.prototype, name)
    ?.value as object;

/**
 * POST /orders/ai-confirm (wgqxS0Cp #6-8, #10-13; 32fNx0Ci #9-11).
 *
 * Tuman/mahsulot "bazasi" soxta logistics/catalog mijozlarida: find_by_ids
 * so'ralgan id'lardan borlarini qaytaradi (DB `In(ids)` kabi).
 */

type Pattern = { cmd: string };

/**
 * RPC payloadidagi `dto` — `order.create` da buyurtma, `identity.customer.create`
 * da mijoz. Faqat testlar o'qiydigan maydonlar.
 */
type SentDto = {
  market_id?: string;
  customer_id?: string;
  phone_number?: string;
  district_id?: string;
  region_id?: string;
  operator?: string | null;
  operator_id?: string | null;
  branch_id?: string | null;
  source?: string;
  status?: string;
};

/** Soxta RMQ mijozlariga kelgan payload (testlar o'qiydigan maydonlar). */
type SendPayload = {
  ids?: string[];
  id?: string;
  dto?: SentDto;
  requester?: { id: string; roles: string[] };
  request_id?: string;
  draft_id?: string;
  order_ids?: string[];
  market_id?: string;
  draft_ids?: string[];
};

type Fake = { send: jest.Mock<Observable<unknown>, [Pattern, SendPayload]> };

const fakeClient = (): Fake => ({
  send: jest.fn<Observable<unknown>, [Pattern, SendPayload]>(),
});
const asClient = (fake: Fake) => fake as unknown as ClientProxy;

/** `ai.draft.confirm_context` javobi: so'ralgan draftlar (snapshot'siz). */
const knownDrafts = (payload: SendPayload) =>
  (payload.draft_ids ?? []).map((draft_id) => ({ draft_id }));

const MARKET_ID = '77';

const DISTRICTS = [
  { id: '12', name: 'Chilonzor', region_id: '1', isDeleted: false },
  { id: '13', name: 'Yunusobod', region_id: '1', isDeleted: false },
  { id: '20', name: 'Chirchiq', region_id: '7', isDeleted: false },
  { id: '30', name: "O'chirilgan", region_id: '1', isDeleted: true },
];

const PRODUCTS = [
  { id: '15', name: 'Atir 50 ml', user_id: MARKET_ID },
  { id: '16', name: 'Krem', user_id: MARKET_ID },
  { id: '99', name: 'Boshqa market mahsuloti', user_id: '555' },
];

const DEFAULT_DRAFT_ID = 'dddddddd-0000-4000-8000-000000000000';

const phoneFor = (n: number) => `+998901${String(n).padStart(6, '0')}`;

type ConfirmOverrides = Omit<Partial<AiConfirmOrderDto>, 'customer'> & {
  customer?: Partial<AiConfirmCustomerDto>;
};

/** Frontend `buildAiConfirmPayload` shaklidagi bitta buyurtma. */
const confirmOrder = (
  n: number,
  overrides: ConfirmOverrides = {},
): AiConfirmOrderDto => {
  const { customer: customerPatch, ...rest } = overrides;
  const districtId = rest.district_id ?? '12';
  return {
    customer: {
      name: `Mijoz ${n}`,
      phone_number: phoneFor(n),
      district_id: districtId,
      ...customerPatch,
    },
    district_id: districtId,
    items: [{ product_id: '15', quantity: 1 }],
    total_price: 100000 + n,
    where_deliver: Where_deliver.CENTER,
    // AI ack: ai-confirm draft'ga bog'langan buyurtmani talab qiladi.
    draft_id: DEFAULT_DRAFT_ID,
    ai_item_index: n,
    ...rest,
  };
};

const makeController = () => {
  const order = fakeClient();
  const identity = fakeClient();
  const logistics = fakeClient();
  const branch = fakeClient();
  const file = fakeClient();
  const ai = fakeClient();
  const catalog = fakeClient();
  // AI ack S2: darvoza majburiy rejimda (sukut — log-only).
  const config = {
    get: jest.fn((key: string) =>
      key === 'AI_ACK_CHECKS_ENFORCE' ? 'on' : undefined,
    ),
  };
  const poller = { getState: jest.fn(() => 'enabled') };

  logistics.send.mockImplementation((_pattern, payload) =>
    of({
      statusCode: 200,
      message: 'success',
      data: DISTRICTS.filter((d) => (payload.ids ?? []).includes(d.id)),
    }),
  );
  catalog.send.mockImplementation((_pattern, payload) =>
    of({
      data: PRODUCTS.filter((p) => (payload.ids ?? []).includes(p.id)),
    }),
  );
  identity.send.mockImplementation((pattern, payload) => {
    if (pattern.cmd === 'identity.customer.create') {
      return of({ data: { id: `c${payload.dto?.phone_number ?? ''}` } });
    }
    if (pattern.cmd === 'identity.user.find_by_id') {
      return of({ data: { id: payload.id, market_id: MARKET_ID } });
    }
    // UER0MpMX: partiya boshida market tekshiruvi.
    if (pattern.cmd === 'identity.market.find_by_id') {
      return of({
        data: { id: payload.id, status: 'active', add_order: true },
      });
    }
    return of({ data: null });
  });
  let nextOrderId = 1000;
  order.send.mockImplementation((pattern) =>
    // Takror so'rovi (`loadAiReplays`): avval yaratilgan band yo'q.
    pattern.cmd === 'order.ai_confirm.completed'
      ? of({ data: { items: [] } })
      : of({ id: String(nextOrderId++) }),
  );
  // AI ack: ai-confirm draft'ni ai-service'dan oladi — so'ralgan har draft
  // "eski" (snapshot'siz) sifatida qaytadi (tasdiq so'ralmaydi).
  ai.send.mockImplementation((pattern, payload) =>
    pattern.cmd === 'ai.draft.confirm_context'
      ? of({ drafts: knownDrafts(payload) })
      : of({ updated: 1 }),
  );

  const controller = new OrderGatewayController(
    asClient(order),
    asClient(identity),
    asClient(logistics),
    asClient(branch),
    asClient(file),
    asClient(ai),
    asClient(catalog),
    config as unknown as ConfigService,
    poller as unknown as AiStatusPoller,
  );
  return { controller, order, identity, logistics, branch, ai, catalog };
};

const marketReq = {
  user: { sub: MARKET_ID, username: 'market', roles: ['market'] },
};
const operatorReq = {
  user: { sub: '501', username: 'op', roles: ['market_operator'] },
};
const adminReq = { user: { sub: '1', username: 'admin', roles: ['admin'] } };

const sendsOf = (fake: Fake, cmd: string) =>
  fake.send.mock.calls.filter(([pattern]) => pattern.cmd === cmd);
const orderCreateCalls = (order: Fake) => sendsOf(order, 'order.create');

/** n-chi `order.create` chaqiruvining payloadi. */
const orderCreatePayload = (order: Fake, n = 0): SendPayload => {
  const call = orderCreateCalls(order)[n];
  if (!call) throw new Error(`order.create #${n} chaqirilmagan`);
  return call[1];
};
/** n-chi `order.create` ga ketgan buyurtma `dto` si. */
const createdDto = (order: Fake, n = 0): SentDto => {
  const { dto } = orderCreatePayload(order, n);
  if (!dto) throw new Error(`order.create #${n} payloadida dto yo'q`);
  return dto;
};

describe('OrderGatewayController — POST /orders/ai-confirm', () => {
  beforeEach(() => {
    // Kutilgan WARN'lar (validation_unavailable, link_orders) test chiqishini to'ldirmasin.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('dekoratorlar: HTTP 200 va 6 ta rol', () => {
    const handler = handlerOf('aiConfirm');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(
      expect.arrayContaining([
        'superadmin',
        'admin',
        'registrator',
        'manager',
        'market',
        'market_operator',
      ]),
    );
  });

  it('txmkXVBa: update_customer_card: true — buyurtmadan keyin identity.customer.update (sukut — karta yozilmaydi)', async () => {
    const fx = makeController();
    // Mijoz shu marketniki (market roli kartani yangilay oladi).
    const base = fx.order.send.getMockImplementation()!;
    fx.order.send.mockImplementation((pattern, payload) =>
      pattern.cmd === 'order.customer.market_summary'
        ? of({
            data: {
              items: (payload.customer_ids ?? []).map((id: string) => ({
                customer_id: id,
              })),
            },
          })
        : base(pattern, payload),
    );
    // Haqiqiy identity — raqamli id va mavjud mijoz (200).
    const baseIdentity = fx.identity.send.getMockImplementation()!;
    fx.identity.send.mockImplementation((pattern, payload) =>
      pattern.cmd === 'identity.customer.create'
        ? of({
            statusCode: 200,
            data: { id: String(payload.dto?.phone_number ?? '').slice(-3) },
          })
        : baseIdentity(pattern, payload),
    );
    await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1, { update_customer_card: true } as any),
          confirmOrder(2),
        ],
      },
      marketReq,
    );

    const updates = sendsOf(fx.identity, 'identity.customer.update');
    expect(updates).toHaveLength(1);
    expect(updates[0][1]).toMatchObject({
      id: phoneFor(1).slice(-3),
      dto: expect.objectContaining({ name: 'Mijoz 1' }),
    });
    for (const [, payload] of sendsOf(
      fx.identity,
      'identity.customer.create',
    )) {
      expect(payload).toMatchObject({ update_existing: false });
    }
  });

  it('muvaffaqiyat: {results:[{index, ok, order_id}]} va to‘g‘ri mapping', async () => {
    const fx = makeController();
    const res = await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1, {
            address: 'Chilonzor 5-uy',
            comment: 'Kechqurun',
            operator: 'sevinch',
            customer: { extra_number: '97-111-22-33', address: 'Chilonzor' },
            items: [
              { product_id: '15', quantity: 2 },
              {
                product_name: 'Katalogda yo‘q',
                quantity: 1,
                allow_unlisted_product: true,
              },
            ],
          }),
        ],
      },
      marketReq,
    );

    expect(res).toEqual({
      statusCode: 200,
      message: 'success',
      data: {
        results: [
          { index: 0, ok: true, order_id: '1000', idempotent_replay: false },
        ],
      },
    });

    const [customerCall] = sendsOf(fx.identity, 'identity.customer.create');
    expect(customerCall?.[1]).toEqual({
      dto: {
        name: 'Mijoz 1',
        phone_number: phoneFor(1),
        district_id: '12',
        extra_number: '97-111-22-33',
        address: 'Chilonzor',
      },
      // txmkXVBa: ai-confirm — mavjud karta jimgina yozilmaydi.
      update_existing: false,
    });

    const payload = orderCreatePayload(fx.order);
    expect(payload.dto).toEqual(
      expect.objectContaining({
        market_id: MARKET_ID,
        customer_id: `c${phoneFor(1)}`,
        district_id: '12',
        region_id: '1',
        address: 'Chilonzor 5-uy',
        where_deliver: 'center',
        total_price: 100001,
        comment: 'Kechqurun',
        // 2026-11-04: operator — odam ismi, har so'z bosh harfi katta.
        operator: 'Sevinch',
        items: [
          { product_id: '15', quantity: 2 },
          { product_name: 'Katalogda yo‘q', quantity: 1 },
        ],
      }),
    );
    // Faqat ruxsat etilgan maydonlar — AI/DTO qoldiqlari o'tmaydi.
    expect(JSON.stringify(payload.dto)).not.toContain('allow_unlisted_product');
    expect(payload.dto).not.toHaveProperty('customer');
    expect(payload.dto).not.toHaveProperty('draft_id');
    expect(payload.requester).toEqual({ id: MARKET_ID, roles: ['market'] });
  });

  it('#10 status YUBORILMAYDI (sukut NEW); source/branch_id DTO’dan olinmaydi', async () => {
    const fx = makeController();
    await fx.controller.aiConfirm({ orders: [confirmOrder(1)] }, marketReq);
    const dto = createdDto(fx.order);
    expect(dto.status).toBeUndefined();
    expect('status' in dto).toBe(false);
    expect(dto.source).toBeUndefined();
    expect(dto.branch_id).toBeNull();
  });

  it('#6 mavjud bo‘lmagan (yoki o‘chirilgan) tuman — o‘sha buyurtma ok:false, qolganlari yaratiladi', async () => {
    const fx = makeController();
    const res = await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1),
          confirmOrder(2, { district_id: '999999' }),
          confirmOrder(3, { district_id: '13' }),
          confirmOrder(4, { district_id: '30' }),
        ],
      },
      marketReq,
    );
    const { results } = res.data;
    expect(results.map((r) => r.ok)).toEqual([true, false, true, false]);
    expect(results[1]).toEqual(
      expect.objectContaining({ index: 1, code: 'district_not_found' }),
    );
    expect(typeof results[1].reason).toBe('string');
    expect(results[3].code).toBe('district_not_found');
    expect(orderCreateCalls(fx.order)).toHaveLength(2);
  });

  it('#7 mijoz yuborgan region_id E’TIBORSIZ — region_id tuman yozuvidan', async () => {
    const fx = makeController();
    await fx.controller.aiConfirm(
      {
        orders: [confirmOrder(1, { district_id: '20', region_id: '999' })],
      },
      marketReq,
    );
    const dto = createdDto(fx.order);
    expect(dto.district_id).toBe('20');
    expect(dto.region_id).toBe('7');
  });

  it('customer.district_id ≠ district_id → district_mismatch, yaratilmaydi', async () => {
    const fx = makeController();
    const res = await fx.controller.aiConfirm(
      {
        orders: [confirmOrder(1, { customer: { district_id: '13' } })],
      },
      marketReq,
    );
    expect(res.data.results[0]).toEqual(
      expect.objectContaining({ ok: false, code: 'district_mismatch' }),
    );
    expect(orderCreateCalls(fx.order)).toHaveLength(0);
  });

  it('#8 boshqa marketning product_id si — o‘sha buyurtma RAD etiladi', async () => {
    const fx = makeController();
    const res = await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1),
          confirmOrder(2, { items: [{ product_id: '99', quantity: 1 }] }),
          confirmOrder(3, { items: [{ product_id: '424242', quantity: 1 }] }),
        ],
      },
      marketReq,
    );
    const { results } = res.data;
    expect(results[0].ok).toBe(true);
    expect(results[1]).toEqual(
      expect.objectContaining({ ok: false, code: 'product_foreign' }),
    );
    expect(results[2]).toEqual(
      expect.objectContaining({ ok: false, code: 'product_not_found' }),
    );
    expect(orderCreateCalls(fx.order)).toHaveLength(1);
  });

  it('#11 10 buyurtmali partiyada logistics va catalog find_by_ids BIR MARTADAN', async () => {
    const fx = makeController();
    const orders = Array.from({ length: 10 }, (_, i) =>
      confirmOrder(i + 1, {
        district_id: ['12', '13', '20'][i % 3],
        items: [{ product_id: i % 2 ? '15' : '16', quantity: 1 }],
      }),
    );
    const res = await fx.controller.aiConfirm({ orders }, marketReq);

    expect(res.data.results.every((r) => r.ok)).toBe(true);
    expect(fx.logistics.send).toHaveBeenCalledTimes(1);
    expect(fx.logistics.send.mock.calls[0][0]).toEqual({
      cmd: 'logistics.district.find_by_ids',
    });
    expect([...(fx.logistics.send.mock.calls[0][1].ids ?? [])].sort()).toEqual([
      '12',
      '13',
      '20',
    ]);
    expect(fx.catalog.send).toHaveBeenCalledTimes(1);
    expect(fx.catalog.send.mock.calls[0][0]).toEqual({
      cmd: 'catalog.product.find_by_ids',
    });
    expect([...(fx.catalog.send.mock.calls[0][1].ids ?? [])].sort()).toEqual([
      '15',
      '16',
    ]);
  });

  it('faqat erkin matnli mahsulotlar — catalog umuman chaqirilmaydi', async () => {
    const fx = makeController();
    await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1, {
            items: [
              {
                product_name: 'Yangi mahsulot',
                quantity: 1,
                allow_unlisted_product: true,
              },
            ],
          }),
        ],
      },
      marketReq,
    );
    expect(fx.catalog.send).not.toHaveBeenCalled();
    expect(orderCreateCalls(fx.order)).toHaveLength(1);
  });

  it('#12 3-buyurtma yiqilsa qolgan 9 tasi yaratiladi; har biriga alohida natija', async () => {
    const fx = makeController();
    let nextId = 1;
    fx.order.send.mockImplementation((_pattern, payload) =>
      payload.dto?.customer_id === `c${phoneFor(3)}`
        ? throwError(() => new Error('DB xatosi'))
        : of({ id: String(nextId++) }),
    );
    const orders = Array.from({ length: 10 }, (_, i) => confirmOrder(i + 1));
    const res = await fx.controller.aiConfirm({ orders }, marketReq);
    const { results } = res.data;

    expect(results).toHaveLength(10);
    expect(results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(results.filter((r) => r.ok)).toHaveLength(9);
    expect(results[2].ok).toBe(false);
    expect(typeof results[2].code).toBe('string');
    expect(typeof results[2].reason).toBe('string');
    // Xom xato/payload javobga chiqmaydi.
    expect(JSON.stringify(results[2])).not.toContain(phoneFor(3));
  });

  it('parallellik ≤ 3 va bir telefonli buyurtmalar HECH QACHON ustma-ust ketmaydi', async () => {
    const fx = makeController();
    let active = 0;
    let maxActive = 0;
    const activePhones = new Set<string>();
    let sameLaneOverlap = false;

    fx.identity.send.mockImplementation((pattern, payload) =>
      pattern.cmd === 'identity.market.find_by_id'
        ? of({ data: { id: payload.id, status: 'active', add_order: true } })
        : defer(() => {
            const phone = payload.dto?.phone_number ?? '';
            if (activePhones.has(phone)) sameLaneOverlap = true;
            activePhones.add(phone);
            active += 1;
            maxActive = Math.max(maxActive, active);
            return timer(5).pipe(map(() => ({ data: { id: `c${phone}` } })));
          }),
    );
    let nextId = 1;
    fx.order.send.mockImplementation((_pattern, payload) =>
      timer(5).pipe(
        map(() => ({ id: String(nextId++) })),
        finalize(() => {
          active -= 1;
          activePhones.delete((payload.dto?.customer_id ?? '').slice(1));
        }),
      ),
    );

    // 4 ta telefon × 3 ta buyurtma (narx har xil — partiya dublikati emas).
    const orders = Array.from({ length: 12 }, (_, i) =>
      confirmOrder(i + 1, {
        customer: { phone_number: phoneFor((i % 4) + 1) },
      }),
    );
    const res = await fx.controller.aiConfirm({ orders }, marketReq);

    expect(res.data.results.every((r) => r.ok)).toBe(true);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(sameLaneOverlap).toBe(false);
  });

  it('#13 order.create keshdan qaytsa (idempotent_replay) → duplicate_recent, mavjud id bilan', async () => {
    const fx = makeController();
    fx.order.send.mockImplementation(() =>
      of({ id: '555', status: 'new', idempotent_replay: true }),
    );
    const res = await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1, { draft_id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
        ],
      },
      marketReq,
    );
    // AI ack: draft_id + ai_item_index endi majburiy — BARQAROR kalit
    // (`ai:<market>:<draft>:<idx>`) qaytarishi muvaffaqiyat (idempotent).
    expect(res.data.results[0]).toEqual({
      index: 0,
      ok: true,
      order_id: '555',
      idempotent_replay: true,
    });
    // Takror ham bog'lanadi (1-urinish timeout_unknown bo'lgan bo'lishi
    // mumkin); ai-service tomonda ON CONFLICT / DISTINCT — narx qayta
    // qayd qilinmaydi.
    const links = sendsOf(fx.ai, 'ai.usage.link_orders');
    expect(links).toHaveLength(1);
    expect(links[0][1]).toMatchObject({ order_ids: ['555'] });
  });

  it('dedupe kaliti: request_id = "ai:<market>:<draft>:<idx>", takror yuborishda AYNAN bir xil', async () => {
    const fx = makeController();
    await fx.controller.aiConfirm({ orders: [confirmOrder(1)] }, marketReq);
    await fx.controller.aiConfirm({ orders: [confirmOrder(1)] }, marketReq);
    const [first, second] = orderCreateCalls(fx.order).map(
      ([, payload]) => payload.request_id,
    );
    expect(first).toBe(`ai:${MARKET_ID}:${DEFAULT_DRAFT_ID}:1`);
    expect(second).toBe(first);
  });

  it('AI ack: draft_id yoki ai_item_index yo‘q buyurtma → 400 AI_DRAFT_REQUIRED, hech narsa yaratilmaydi', async () => {
    const fx = makeController();
    const err = await fx.controller
      .aiConfirm(
        {
          orders: [
            confirmOrder(1),
            confirmOrder(2, { draft_id: undefined }),
            confirmOrder(3, { ai_item_index: undefined }),
          ],
        },
        marketReq,
      )
      .then(
        () => null,
        (e: { getStatus(): number; getResponse(): unknown }) => e,
      );
    expect(err?.getStatus()).toBe(400);
    expect(err?.getResponse()).toMatchObject({
      code: 'AI_DRAFT_REQUIRED',
      indexes: [1, 2],
    });
    expect(orderCreateCalls(fx.order)).toHaveLength(0);
  });

  // gpCIsGjH: POST /orders endi DOIM `request_id` yuboradi (kalitsiz —
  // tasodifiy UUID, RMQ qayta yetkazishiga himoya); AI belgilari esa YO'Q.
  it('POST /orders (create) — request_id UUID, AI imzosi/auditi qo‘shilmaydi', async () => {
    const fx = makeController();
    await fx.controller.create(
      {
        customer_id: '55',
        market_id: '77',
        total_price: 1000,
        // IR2OHIiN: mahsulot majburiy (tuman — mavjud mijozdan).
        items: [{ product_name: 'TEST mahsulot', quantity: 1 }],
      },
      adminReq,
    );
    const payload = orderCreatePayload(fx.order);
    expect(Object.keys(payload).sort()).toEqual([
      'dto',
      'request_id',
      'requester',
    ]);
    expect(String(payload.request_id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(String(payload.request_id)).not.toMatch(/^ai/);
  });

  it('partiya ichidagi dublikat → duplicate_in_batch, faqat bittasi yaratiladi', async () => {
    const fx = makeController();
    const res = await fx.controller.aiConfirm(
      { orders: [confirmOrder(1), confirmOrder(1), confirmOrder(2)] },
      marketReq,
    );
    expect(res.data.results.map((r) => r.code ?? 'ok')).toEqual([
      'ok',
      'duplicate_in_batch',
      'ok',
    ]);
    expect(orderCreateCalls(fx.order)).toHaveLength(2);
  });

  it('tekshiruv RPC’si ishlamasa — HAMMASI validation_unavailable, hech narsa yaratilmaydi', async () => {
    const fx = makeController();
    fx.logistics.send.mockImplementation(() =>
      throwError(() => new Error('logistics down')),
    );
    const res = await fx.controller.aiConfirm(
      { orders: [confirmOrder(1), confirmOrder(2)] },
      marketReq,
    );
    expect(res.statusCode).toBe(200);
    expect(res.data.results).toEqual([
      expect.objectContaining({
        index: 0,
        ok: false,
        code: 'validation_unavailable',
      }),
      expect.objectContaining({
        index: 1,
        ok: false,
        code: 'validation_unavailable',
      }),
    ]);
    expect(orderCreateCalls(fx.order)).toHaveLength(0);
    expect(sendsOf(fx.identity, 'identity.customer.create')).toHaveLength(0);
  });

  it('catalog javob bermasa (8s) ham validation_unavailable', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const fx = makeController();
    fx.catalog.send.mockImplementation(() => NEVER);
    const pending = fx.controller.aiConfirm(
      { orders: [confirmOrder(1)] },
      marketReq,
    );
    await jest.advanceTimersByTimeAsync(8_000);
    const res = await pending;
    expect(res.data.results[0].code).toBe('validation_unavailable');
    expect(orderCreateCalls(fx.order)).toHaveLength(0);
  });

  describe('operator matni operator_id ga BOG‘LANMAYDI (32fNx0Ci #11)', () => {
    it('MARKET → operator_id null, "sevinch" faqat operator matni', async () => {
      const fx = makeController();
      await fx.controller.aiConfirm(
        { orders: [confirmOrder(1, { operator: 'sevinch' })] },
        marketReq,
      );
      const dto = createdDto(fx.order);
      expect(dto.operator_id).toBeNull();
      expect(dto.operator).toBe('Sevinch');
    });

    it('MARKET_OPERATOR → operator_id = token sub (matndan emas)', async () => {
      const fx = makeController();
      await fx.controller.aiConfirm(
        { orders: [confirmOrder(1, { operator: 'sevinch' })] },
        operatorReq,
      );
      const dto = createdDto(fx.order);
      expect(dto.operator_id).toBe('501');
      expect(dto.operator).toBe('Sevinch');
      expect(dto.market_id).toBe(MARKET_ID);
    });
  });

  describe('2026-11-04: operator matni — odam ismi (Telegram bot ham shu yo‘l)', () => {
    it('har so‘z bosh harfi katta, qolgani kiritilganidek, bo‘shliqlar tekislanadi', async () => {
      const fx = makeController();
      await fx.controller.aiConfirm(
        {
          orders: [
            confirmOrder(1, { operator: '  sevinch   karimova ' }),
            confirmOrder(2, { operator: "o'tkir" }),
            confirmOrder(3, { operator: 'ALI' }),
          ],
        },
        marketReq,
      );
      expect(createdDto(fx.order, 0).operator).toBe('Sevinch Karimova');
      expect(createdDto(fx.order, 1).operator).toBe("O'tkir");
      expect(createdDto(fx.order, 2).operator).toBe('ALI');
    });

    it('tashqi integratsiya belgisi (external_*) tegilmaydi', async () => {
      const fx = makeController();
      await fx.controller.aiConfirm(
        { orders: [confirmOrder(1, { operator: 'external_beepost' })] },
        marketReq,
      );
      expect(createdDto(fx.order).operator).toBe('external_beepost');
    });
  });

  it('link_orders har draft_id uchun BIR MARTA, faqat yaratilganlar bilan', async () => {
    const fx = makeController();
    const draftA = 'aaaaaaaa-0000-4000-8000-000000000001';
    const draftB = 'bbbbbbbb-0000-4000-8000-000000000002';
    let nextId = 1;
    fx.order.send.mockImplementation((_pattern, payload) =>
      payload.dto?.customer_id === `c${phoneFor(4)}`
        ? throwError(() => new Error('yiqildi'))
        : of({ id: String(nextId++) }),
    );
    const res = await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1, { draft_id: draftA }),
          confirmOrder(2, { draft_id: draftA }),
          confirmOrder(3, { draft_id: draftB }),
          confirmOrder(4, { draft_id: draftB }),
        ],
      },
      marketReq,
    );
    const ids = res.data.results.map((r) => r.order_id);

    const links = sendsOf(fx.ai, 'ai.usage.link_orders');
    expect(links).toHaveLength(2);
    // vncdmXOy: shu xabarda draft ↔ buyurtma (items) va tasdiqlagan.
    // Saqlangan preview yo'q (soxta ai-service) → edited_fields null.
    expect(links.map(([, payload]) => payload)).toEqual(
      expect.arrayContaining([
        {
          draft_id: draftA,
          order_ids: [ids[0], ids[1]],
          market_id: MARKET_ID,
          items: [
            {
              item_index: 1,
              order_id: ids[0],
              edited_fields: null,
              field_corrections: null,
            },
            {
              item_index: 2,
              order_id: ids[1],
              edited_fields: null,
              field_corrections: null,
            },
          ],
          confirmed_by: MARKET_ID,
          // NFiXfmq6: market narxi yo'q — ai-service global narxni muzlatadi.
          ai_price_per_order: null,
        },
        {
          draft_id: draftB,
          order_ids: [ids[2]],
          market_id: MARKET_ID,
          items: [
            {
              item_index: 3,
              order_id: ids[2],
              edited_fields: null,
              field_corrections: null,
            },
          ],
          confirmed_by: MARKET_ID,
          ai_price_per_order: null,
        },
      ]),
    );
  });

  it('link_orders xatosi natijaga ta’sir qilmaydi', async () => {
    const fx = makeController();
    fx.ai.send.mockImplementation((pattern, payload) =>
      pattern.cmd === 'ai.usage.link_orders'
        ? throwError(() => new Error('ai down'))
        : of({ drafts: knownDrafts(payload) }),
    );
    const res = await fx.controller.aiConfirm(
      {
        orders: [
          confirmOrder(1, { draft_id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
        ],
      },
      marketReq,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(res.data.results[0].ok).toBe(true);
  });

  describe('partiya darajasi — xato bo‘lsa HECH NARSA yaratilmaydi', () => {
    it('MARKET: tanadagi market_id e’tiborsiz, token sub', async () => {
      const fx = makeController();
      await fx.controller.aiConfirm(
        { market_id: '999', orders: [confirmOrder(1)] },
        marketReq,
      );
      expect(createdDto(fx.order).market_id).toBe(MARKET_ID);
    });

    it('admin market_id’siz → 400', async () => {
      const fx = makeController();
      await expect(
        fx.controller.aiConfirm({ orders: [confirmOrder(1)] }, adminReq),
      ).rejects.toThrow('market_id majburiy');
      expect(fx.logistics.send).not.toHaveBeenCalled();
      expect(fx.order.send).not.toHaveBeenCalled();
    });

    it('admin market_id bilan — market_id o‘sha qiymat, operator_id null', async () => {
      const fx = makeController();
      await fx.controller.aiConfirm(
        { market_id: MARKET_ID, orders: [confirmOrder(1)] },
        adminReq,
      );
      const dto = createdDto(fx.order);
      expect(dto.market_id).toBe(MARKET_ID);
      expect(dto.operator_id).toBeNull();
    });

    it('MARKET_OPERATOR marketsiz → 400', async () => {
      const fx = makeController();
      fx.identity.send.mockImplementation(() =>
        of({ data: { market_id: null } }),
      );
      await expect(
        fx.controller.aiConfirm({ orders: [confirmOrder(1)] }, operatorReq),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(fx.order.send).not.toHaveBeenCalled();
    });

    it('filial xodimi (MANAGER) filialsiz → 400, hech narsa yaratilmaydi', async () => {
      const fx = makeController();
      fx.branch.send.mockReturnValue(
        of({ data: { branch_id: null, role: 'MANAGER' } }),
      );
      await expect(
        fx.controller.aiConfirm(
          { market_id: MARKET_ID, orders: [confirmOrder(1)] },
          { user: { sub: '9', username: 'mgr', roles: ['manager'] } },
        ),
      ).rejects.toThrow('Filial xodimi hech qaysi filialga biriktirilmagan');
      expect(fx.logistics.send).not.toHaveBeenCalled();
      expect(sendsOf(fx.identity, 'identity.customer.create')).toHaveLength(0);
      expect(fx.order.send).not.toHaveBeenCalled();
    });

    it('MANAGER: filial partiyaga BIR MARTA aniqlanadi va har buyurtmaga qo‘yiladi', async () => {
      const fx = makeController();
      fx.branch.send.mockReturnValue(
        of({ data: { branch_id: '12', role: 'MANAGER' } }),
      );
      await fx.controller.aiConfirm(
        {
          market_id: MARKET_ID,
          orders: [confirmOrder(1), confirmOrder(2), confirmOrder(3)],
        },
        { user: { sub: '9', username: 'mgr', roles: ['manager'] } },
      );
      expect(fx.branch.send).toHaveBeenCalledTimes(1);
      const dtos = orderCreateCalls(fx.order).map(
        ([, payload]) => payload.dto ?? {},
      );
      expect(dtos).toHaveLength(3);
      for (const dto of dtos) {
        expect(dto.branch_id).toBe('12');
        expect(dto.source).toBe('branch');
      }
    });
  });

  it('order.create javob bermasa → timeout_unknown; 75s muddatdan keyin qolganlari not_started', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const fx = makeController();
    fx.order.send.mockImplementation(() => NEVER);
    // Bitta telefon — bitta yo'lak: buyurtmalar ketma-ket, har biri 8s da uziladi.
    const orders = Array.from({ length: 12 }, (_, i) =>
      confirmOrder(i + 1, { customer: { phone_number: phoneFor(1) } }),
    );
    const pending = fx.controller.aiConfirm({ orders }, marketReq);
    await jest.advanceTimersByTimeAsync(120_000);
    const { results } = (await pending).data;

    expect(results).toHaveLength(12);
    expect(results.every((r) => r.ok === false)).toBe(true);
    expect(results[0].code).toBe('timeout_unknown');
    expect(results[11].code).toBe('not_started');
    expect(typeof results[11].reason).toBe('string');
    // Muddatdan keyin yangi yaratish BOSHLANMAYDI.
    expect(orderCreateCalls(fx.order).length).toBeLessThan(12);
  });
});

describe('ega 2026-12-09 — ai-confirm `await_group_confirm` (bot, market guruhida tasdiq)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  /** order-service: bayroq bo'lsa `created` qaytaradi (haqiqiy oq ro'yxat kabi). */
  const heldController = () => {
    const fx = makeController();
    let nextId = 2000;
    fx.order.send.mockImplementation((pattern, payload) => {
      if (pattern.cmd === 'order.ai_confirm.completed') {
        return of({ data: { items: [] } });
      }
      const held =
        (payload as { await_market_confirm?: boolean }).await_market_confirm ===
        true;
      return of({
        data: { id: String(nextId++), status: held ? 'created' : 'new' },
      });
    });
    return fx;
  };
  const flagOf = (fx: ReturnType<typeof makeController>) =>
    (orderCreatePayload(fx.order) as { await_market_confirm?: boolean })
      .await_market_confirm;

  it('⭐ market + bayroq → order.create `await_market_confirm`, natijada `awaiting_market_confirm`', async () => {
    const fx = heldController();
    const res = (await fx.controller.aiConfirm(
      { orders: [confirmOrder(1)], await_group_confirm: true },
      marketReq,
    )) as { data: { results: Array<Record<string, unknown>> } };

    expect(flagOf(fx)).toBe(true);
    expect(res.data.results[0]).toEqual(
      expect.objectContaining({ ok: true, awaiting_market_confirm: true }),
    );
  });

  it('⭐ market operatori + bayroq → `await_market_confirm`', async () => {
    const fx = heldController();
    await fx.controller.aiConfirm(
      { orders: [confirmOrder(1)], await_group_confirm: true },
      operatorReq,
    );
    expect(flagOf(fx)).toBe(true);
  });

  it('admin bayroq yuborsa ham — e’tiborsiz (darhol Elchiga)', async () => {
    const fx = heldController();
    const res = (await fx.controller.aiConfirm(
      {
        orders: [confirmOrder(1)],
        market_id: MARKET_ID,
        await_group_confirm: true,
      },
      adminReq,
    )) as { data: { results: Array<Record<string, unknown>> } };
    expect(flagOf(fx)).toBeUndefined();
    expect(res.data.results[0].awaiting_market_confirm).toBeUndefined();
  });

  it('bayroqsiz — avvalgidek', async () => {
    const fx = heldController();
    await fx.controller.aiConfirm({ orders: [confirmOrder(1)] }, marketReq);
    expect(flagOf(fx)).toBeUndefined();
  });
});
