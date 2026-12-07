import { Logger } from '@nestjs/common';
import {
  callbackUpdate,
  makeRouter,
  shownTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import { AI_DUPLICATE_TEXT } from './ai-order.service';
import { parsePriceInput } from './ai-order-edit';
import { isCreatable, type AiPreviewOrder } from './ai-preview';

/**
 * Bot AI buyurtma — kabinetsiz tuzatish (ega 2026-12-06, Beepost qulayligi):
 * narx, yetkazish turi, viloyat → tuman, mahsulot qatori menyusi (±,
 * almashtirish, o'chirish), mahsulot qo'shish, katalog / qidiruv sahifalari,
 * takroriy matn AI'ga qayta ketmaydi.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const ORDER_TEXT =
  'Test Mijoz 90 000 00 01 Test tuman, Namuna atir 2 ta, 150000';
const DRAFT_ID = '11111111-2222-4333-8444-5555555555d1';

const preview = (extra: Partial<AiPreviewOrder> = {}): AiPreviewOrder => ({
  index: 0,
  ready: true,
  issues: [],
  customer_name: 'Test Mijoz',
  phone_number: '+998900000001',
  extra_number: null,
  region_id: '3',
  region_name: 'Test viloyat',
  district_id: '12',
  district_name: 'Test tuman',
  address: 'Test ko‘chasi 1',
  items: [
    {
      name: 'Namuna atir',
      quantity: 2,
      product_id: '15',
      resolved_name: 'Namuna atir',
    },
  ],
  total_price: 150000,
  where_deliver: 'address',
  comment: null,
  is_replacement: false,
  operator: null,
  checks: [],
  ...extra,
});

const catalog = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: String(100 + from + i),
    name: `Katalog mahsulot ${from + i}`,
    price: 50000,
  }));

type Call = { tg: string; method: string; path: string; body: unknown };

function setup(orders: AiPreviewOrder[]) {
  const calls: Call[] = [];
  const gateway = jest.fn(
    (tg: string, method: string, path: string, body: unknown) => {
      calls.push({ tg, method, path, body });
      if (path === '/orders/ai-parse') {
        return Promise.resolve({
          status: 200,
          body: { data: { ok: true, draft_id: DRAFT_ID, orders } },
        });
      }
      if (path === '/orders/ai-confirm') {
        return Promise.resolve({
          status: 200,
          body: { data: { results: [{ index: 0, ok: true, order_id: '81' }] } },
        });
      }
      if (path === '/region') {
        return Promise.resolve({
          status: 200,
          body: {
            data: [
              { id: '5', name: 'Yangi viloyat' },
              { id: '3', name: 'Test viloyat' },
            ],
          },
        });
      }
      if (path.startsWith('/district?region_id=5')) {
        return Promise.resolve({
          status: 200,
          body: { data: [{ id: '51', name: 'Yangi tuman', region_id: '5' }] },
        });
      }
      if (path.startsWith('/product/my-products?')) {
        const page = Number(
          new URLSearchParams(path.split('?')[1]).get('page'),
        );
        return Promise.resolve({
          status: 200,
          body: {
            data: {
              data: catalog((page - 1) * 8, page === 3 ? 4 : 8),
              total: 20,
            },
          },
        });
      }
      return Promise.resolve({ status: 404, body: null });
    },
  );
  const ctx = makeRouter({
    actor: {
      user_id: '40',
      role: 'market',
      status: 'active',
      market_id: '40',
      region_id: null,
    },
    gateway,
    aiOrder: true,
  });
  return { ctx, calls };
}

type Ctx = ReturnType<typeof makeRouter>;
type Markup = {
  inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
};

const buttons = (ctx: Ctx): Record<string, string> => {
  const sends = ctx.outbox.send.mock.calls.map((call, i) => ({
    order: ctx.outbox.send.mock.invocationCallOrder[i],
    markup: (call[0] as { reply_markup?: Markup }).reply_markup,
  }));
  const edits = ctx.transport.editMessage.mock.calls.map((call, i) => ({
    order: ctx.transport.editMessage.mock.invocationCallOrder[i],
    markup: (call[2] as { reply_markup?: Markup } | undefined)?.reply_markup,
  }));
  const last = [...sends, ...edits]
    .sort((a, b) => a.order - b.order)
    .filter((e) => (e.markup?.inline_keyboard ?? []).flat().length)
    .at(-1);
  return Object.fromEntries(
    (last?.markup?.inline_keyboard ?? [])
      .flat()
      .filter((b) => b.callback_data)
      .map((b) => [b.text, b.callback_data!]),
  );
};
const settle = async <T>(ctx: Ctx, p: Promise<T>) => {
  const result = await p;
  await ctx.aiService?.idle();
  return result;
};
let updateSeq = 500;
const send = (ctx: Ctx, text: string) =>
  settle(
    ctx,
    ctx.router.dispatch(
      'elchi',
      textUpdate(text, { chatId: 40, updateId: (updateSeq += 1) }),
    ),
  );
const press = (ctx: Ctx, label: string) => {
  const data = buttons(ctx)[label];
  if (!data)
    throw new Error(
      `tugma yo'q: ${label} — bor: ${Object.keys(buttons(ctx)).join(' | ')}`,
    );
  return settle(
    ctx,
    ctx.router.dispatch(
      'elchi',
      callbackUpdate(data, { chatId: 40, fromId: 40 }),
    ),
  );
};
const order0 = (ctx: Ctx) =>
  [...ctx.aiDrafts.rows.values()][0].orders[0] as AiPreviewOrder;
const lastShown = (ctx: Ctx) => shownTexts(ctx).at(-1) ?? '';
const confirmOrder = (calls: Call[]) =>
  (
    calls.find((c) => c.path === '/orders/ai-confirm')!.body as {
      orders: Array<Record<string, any>>;
    }
  ).orders[0];

describe('parsePriceInput — narx yozilishlari', () => {
  it.each([
    ['150000', 150000],
    ['150 000', 150000],
    ['150.000', 150000],
    ['1 250 000 so‘m', 1250000],
    ['150 ming', 150000],
    ['150k', 150000],
    ['1,5 mln', 1500000],
    ['2 million', 2000000],
    ['0', 0],
  ])('%s → %d', (input, value) => {
    expect(parsePriceInput(input)).toBe(value);
  });

  it.each(['abc', '-5', '150,5', '12 34', '2000000000'])(
    '%s — rad',
    (input) => {
      expect(parsePriceInput(input)).toBeNull();
    },
  );
});

describe('bot — kabinetsiz tuzatish', () => {
  it('💰 Narx: «200 ming» → karta va ai-confirm; narx tekshiruvi (price_check) endi tasdiq so‘ramaydi', async () => {
    const { ctx, calls } = setup([
      preview({
        checks: [
          { code: 'price_check', kind: 'mismatch', mentions: [150000, 200000] },
        ],
      }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '💰 Narx');
    expect(lastShown(ctx)).toContain('umumiy narxini yozing');
    await send(ctx, 'abc');
    expect(lastShown(ctx)).toContain('Narxni tushunmadim');
    await send(ctx, '200 ming');
    expect(lastShown(ctx)).toContain("200 000 so'm");
    expect(order0(ctx)).toMatchObject({
      total_price: 200000,
      ai_total_price: 150000,
    });
    await press(ctx, '✅ Yaratish');
    // Narx operator tomonidan tuzatildi — «Baribir yaratamanmi?» oynasi chiqmaydi.
    expect(confirmOrder(calls)).toMatchObject({ total_price: 200000 });
    expect(confirmOrder(calls)).not.toHaveProperty('ack_checks');
  });

  it('🚚 yetkazish turi: uyga → markazga, ai-confirm `center`', async () => {
    const { ctx, calls } = setup([preview()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '🏠 Uyga → 🏢');
    expect(Object.keys(buttons(ctx))).toContain('🏢 Markazga → 🏠');
    expect(order0(ctx).where_deliver).toBe('center');
    await press(ctx, '↩️ Orqaga');
    await press(ctx, '✅ Yaratish');
    expect(confirmOrder(calls)).toMatchObject({ where_deliver: 'center' });
  });

  it('🗺 Viloyat → tuman tozalanadi → yangi viloyat tumanlari → tanlash → ai-confirm', async () => {
    const { ctx, calls } = setup([preview()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '🗺 Viloyat');
    expect(calls.some((c) => c.path === '/region')).toBe(true);
    expect(Object.keys(buttons(ctx))).toEqual([
      '• Test viloyat',
      'Yangi viloyat',
      '↩️ Orqaga',
    ]);
    await press(ctx, 'Yangi viloyat');
    expect(order0(ctx)).toMatchObject({ region_id: '5', district_id: null });
    expect(isCreatable(order0(ctx))).toBe(false);
    expect(calls.some((c) => c.path === '/district?region_id=5')).toBe(true);
    await press(ctx, 'Yangi tuman');
    expect(order0(ctx)).toMatchObject({ region_id: '5', district_id: '51' });
    await press(ctx, '✅ Yaratish');
    expect(confirmOrder(calls)).toMatchObject({ district_id: '51' });
  });

  it('📦 qator menyusi: ➕ / ➖ son, 🔄 almashtirish — katalog (narx bilan), ▶️ sahifa, tanlash', async () => {
    const { ctx, calls } = setup([preview()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '📦 Namuna atir ×2');
    await press(ctx, '➕');
    expect(order0(ctx).items![0].quantity).toBe(3);
    await press(ctx, '➖');
    await press(ctx, '➖');
    await press(ctx, '➖');
    expect(order0(ctx).items![0].quantity).toBe(1);
    await press(ctx, '🔄 Almashtirish');
    expect(
      calls
        .filter((c) => c.path.startsWith('/product/my-products?'))
        .map((c) => c.path),
    ).toEqual(['/product/my-products?page=1&limit=8']);
    expect(lastShown(ctx)).toContain('Hozir: Namuna atir');
    expect(lastShown(ctx)).toContain('📚 Katalog (1–8 / 20)');
    const labels = Object.keys(buttons(ctx));
    expect(labels[0]).toBe("✅ Katalog mahsulot 0 · 50 000 so'm");
    expect(labels).toContain('▶️');
    expect(labels).not.toContain('📝 Nomi bilan qoldirish');
    await press(ctx, '▶️');
    expect(calls.at(-1)!.path).toBe('/product/my-products?page=2&limit=8');
    expect(Object.keys(buttons(ctx))).toEqual(
      expect.arrayContaining(['◀️', '▶️']),
    );
    await press(ctx, "✅ Katalog mahsulot 9 · 50 000 so'm");
    expect(order0(ctx).items![0]).toMatchObject({
      product_id: '109',
      resolved_name: 'Katalog mahsulot 9',
      quantity: 1,
    });
    await press(ctx, '✅ Yaratish');
    expect(confirmOrder(calls).items).toEqual([
      { product_id: '109', quantity: 1 },
    ]);
  });

  it("➕ Mahsulot qo'shish: tanlanmaguncha yaratilmaydi; tanlangach — ikki qator; 🗑 o'chirish", async () => {
    const { ctx, calls } = setup([preview()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, "➕ Mahsulot qo'shish");
    expect(order0(ctx).items).toHaveLength(2);
    expect(isCreatable(order0(ctx))).toBe(false);
    expect(lastShown(ctx)).toContain('yangi mahsulot');
    await press(ctx, "✅ Katalog mahsulot 3 · 50 000 so'm");
    expect(order0(ctx).items![1]).toMatchObject({
      product_id: '103',
      name: 'Katalog mahsulot 3',
    });
    expect(order0(ctx).items![1]).not.toHaveProperty('pending_add');
    expect(isCreatable(order0(ctx))).toBe(true);

    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '📦 Namuna atir ×2');
    await press(ctx, "🗑 O'chirish");
    expect(order0(ctx).items!.map((i) => i.product_id)).toEqual(['103']);
    // Oxirgi qator o'chirilmaydi — tugma yo'q.
    await press(ctx, '📦 Katalog mahsulot 3 ×1');
    expect(Object.keys(buttons(ctx))).not.toContain("🗑 O'chirish");
    await press(ctx, '↩️ Orqaga');
    await press(ctx, '↩️ Orqaga');
    await press(ctx, '✅ Yaratish');
    expect(confirmOrder(calls).items).toEqual([
      { product_id: '103', quantity: 1 },
    ]);
  });

  it('takroriy matn: 10 daqiqa ichida ayni matn — AI qayta chaqirilmaydi, natija pastda', async () => {
    const { ctx, calls } = setup([preview()]);
    await send(ctx, ORDER_TEXT);
    await send(ctx, ORDER_TEXT);
    expect(calls.filter((c) => c.path === '/orders/ai-parse')).toHaveLength(1);
    expect(shownTexts(ctx)).toContain(AI_DUPLICATE_TEXT);
    expect(lastShown(ctx)).toContain('AI 1 ta buyurtma topdi');
    // Boshqa matn — odatdagidek AI.
    await send(ctx, `${ORDER_TEXT} yana`);
    expect(calls.filter((c) => c.path === '/orders/ai-parse')).toHaveLength(2);
  });
});
