import { Logger } from '@nestjs/common';
import {
  AI_LEGACY_LIST_ENV,
  callbackUpdate,
  makeRouter,
  shownTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import {
  AI_EDIT_ERRORS,
  AI_EDIT_PROMPTS,
  applyRegionPick,
  fixSteps,
} from './ai-order-edit';
import { applyProductPick } from './ai-product-pick';
import { type AiPreviewOrder, isCreatable } from './ai-preview';

/**
 * «🛠» tuzatish ustasi (ega 2026-12-07: «foydalanuvchi ishlatishiga qulay
 * bo'lsin», Beepost'dagi kabi). 🟠 kartada «✏️ Tuzatish» menyu emas —
 * yetishmagan maydonlarni ketma-ket so'raydi: ism → telefon → tuman
 * (nomzod yo'q bo'lsa avval viloyat) → narx → mahsulot. Buyurtma to'lgach
 * keyingi 🟠 buyurtmaga o'tadi, oxirida karta (🟢, «✅ Yaratish»).
 * Barcha ma'lumot soxta.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const ORDER_TEXT = 'Mijoz 90 000 00 01 Test tuman, Namuna atir 2 ta, 150000';
const DRAFT_ID = '11111111-2222-4333-8444-5555555555f1';

const ready = (extra: Partial<AiPreviewOrder> = {}): AiPreviewOrder => ({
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
  items: [{ name: 'Namuna atir', quantity: 2, product_id: '15' }],
  total_price: 150000,
  where_deliver: 'address',
  comment: null,
  is_replacement: false,
  operator: null,
  checks: [],
  ...extra,
});

/** Ism, telefon, tuman (AI nomzodlari bor) va narx yo'q. */
const gappy = (extra: Partial<AiPreviewOrder> = {}): AiPreviewOrder =>
  ready({
    ready: false,
    issues: [
      'name_missing',
      'phone_invalid',
      'district_missing',
      'price_missing',
    ],
    customer_name: null,
    phone_number: null,
    district_id: null,
    district_name: null,
    district_candidates: [
      {
        id: '21',
        label: 'Test viloyat, Birinchi tuman',
        region_name: 'Test viloyat',
      },
      {
        id: '22',
        label: 'Test viloyat, Ikkinchi tuman',
        region_name: 'Test viloyat',
      },
    ],
    total_price: null,
    ...extra,
  });

/** Faqat telefon yo'q. */
const noPhone = (index: number, name: string): AiPreviewOrder =>
  ready({
    index,
    ready: false,
    customer_name: name,
    issues: ['phone_invalid'],
    phone_number: null,
  });

type GatewayCall = { tg: string; method: string; path: string; body: unknown };

function setup(orders: AiPreviewOrder[]) {
  const calls: GatewayCall[] = [];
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
        const sent = (body as { orders: Array<{ ai_item_index: number }> })
          .orders;
        return Promise.resolve({
          status: 200,
          body: {
            data: {
              results: sent.map((o, k) => ({
                index: o.ai_item_index,
                ok: true,
                order_id: String(81 + k),
              })),
            },
          },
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
      if (path.startsWith('/district?region_id=')) {
        const region = path.slice('/district?region_id='.length);
        return Promise.resolve({
          status: 200,
          body: {
            data: [
              { id: `${region}1`, name: `Tuman ${region}-1` },
              { id: `${region}2`, name: `Tuman ${region}-2` },
            ],
          },
        });
      }
      if (path.startsWith('/product/my-products')) {
        return Promise.resolve({
          status: 200,
          body: {
            data: [
              { id: '901', name: 'Katalog krem' },
              { id: '902', name: 'Katalog sovun' },
            ],
            total: 2,
          },
        });
      }
      return Promise.resolve({ status: 404, body: null });
    },
  );
  const ctx = makeRouter({
    // Ko‘p buyurtmali eski ro‘yxat oqimi (kartalar — ai-order.cards.spec).
    ...(orders.length > 1 ? { env: AI_LEGACY_LIST_ENV } : {}),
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

/** Oxirgi tugmali xabar (yangi yoki tahrir) — matn → callback_data. */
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
let updateSeq = 10;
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
  if (!data) {
    throw new Error(
      `«${label}» tugmasi yo'q: ${Object.keys(buttons(ctx)).join(' | ')}`,
    );
  }
  return settle(
    ctx,
    ctx.router.dispatch(
      'elchi',
      callbackUpdate(data, { chatId: 40, fromId: 40 }),
    ),
  );
};
const orders = (ctx: Ctx) =>
  [...ctx.aiDrafts.rows.values()][0].orders as AiPreviewOrder[];
const lastShown = (ctx: Ctx) => shownTexts(ctx).at(-1) ?? '';
const confirmBody = (calls: GatewayCall[]) =>
  calls.find((c) => c.path === '/orders/ai-confirm')?.body as
    { orders: Array<Record<string, any>> } | undefined;

describe('fixSteps — usta qadamlari', () => {
  it('Beepost tartibi: ism → telefon → tuman → narx → mahsulot', () => {
    expect(fixSteps(gappy({ items: [] }))).toEqual([
      'name',
      'phone',
      'place',
      'price',
      'item',
    ]);
    expect(fixSteps(ready())).toEqual([]);
  });

  it('«✅» da hal bo‘ladiganlar (katalogda yo‘q mahsulot, AI ogohlantirishi) — qadam emas; kichik narx — narx qadami', () => {
    expect(
      fixSteps(
        ready({
          issues: ['item_unresolved'],
          items: [{ name: 'Nomsiz', quantity: 1, product_id: null }],
          checks: [{ code: 'district_low_confidence' }],
        }),
      ),
    ).toEqual([]);
    expect(
      fixSteps(ready({ issues: ['price_confirm'], total_price: 500 })),
    ).toEqual(['price']);
  });

  it('bog‘langan almashtirishda narx so‘ralmaydi; tanlanmagan «➕» qatori — mahsulot qadami', () => {
    expect(
      fixSteps(
        ready({
          is_replacement: true,
          replacement_lookup: 'found',
          replaced_order_id: '77',
          total_price: null,
          issues: ['price_missing'],
        }),
      ),
    ).toEqual([]);
    expect(
      fixSteps(
        ready({
          items: [
            { name: 'Namuna atir', quantity: 1, product_id: '15' },
            { name: 'Yangi', quantity: 1, product_id: null, pending_add: true },
          ],
        }),
      ),
    ).toEqual(['item']);
  });

  it('mahsulotsiz buyurtmaga katalogdan qator qo‘shilsa `items_missing` olinadi (🟢 bo‘la oladi)', () => {
    const order = ready({
      issues: ['items_missing'],
      items: [
        {
          name: 'Yangi mahsulot',
          quantity: 1,
          product_id: null,
          pending_add: true,
          search_results: [{ id: '901', name: 'Katalog krem' }],
        },
      ],
    });
    const next = applyProductPick([order], 0, 0, 's', 0, '901')!;
    expect(next[0].issues).toEqual([]);
    expect(isCreatable(next[0])).toBe(true);
  });

  it('o‘sha viloyat ataylab tanlansa — AI nomzodlari tozalanadi (viloyatning hamma tumanlari)', () => {
    const [order] = applyRegionPick([gappy()], 0, {
      id: '3',
      name: 'Test viloyat',
    })!;
    expect(order.district_candidates).toEqual([]);
  });
});

describe('bot — «🛠» tuzatish ustasi', () => {
  it('⭐ ism → telefon → tuman → narx ketma-ket so‘raladi, oxirida karta 🟢 va «✅ Yaratish»', async () => {
    const { ctx, calls } = setup([gappy()]);
    await send(ctx, ORDER_TEXT);
    expect(lastShown(ctx)).toContain('🟠');
    expect(lastShown(ctx)).toContain('«✏️ Tuzatish» ni bosing');

    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('🛠 <b>1-buyurtma</b>');
    expect(lastShown(ctx)).toContain(
      'Yetishmayapti: ism, telefon, tuman, narx',
    );
    expect(lastShown(ctx)).toContain(AI_EDIT_PROMPTS.name);
    // Bitta buyurtma — «⏭» yo'q.
    expect(Object.keys(buttons(ctx))).toEqual([
      '📋 Boshqa tuzatish',
      '↩️ Orqaga',
    ]);

    await send(ctx, 'Ali Valiyev');
    expect(lastShown(ctx)).toContain('Yetishmayapti: telefon, tuman, narx');
    expect(lastShown(ctx)).toContain(AI_EDIT_PROMPTS.phone);

    // Noto'g'ri qiymat — xato, usta shu qadamda kutadi.
    await send(ctx, '12345');
    expect(lastShown(ctx)).toBe(AI_EDIT_ERRORS.phone);
    await send(ctx, '90 123 45 67');

    // Tuman — AI nomzodlari, «🗺 Boshqa viloyat» bilan.
    expect(lastShown(ctx)).toContain('Yetishmayapti: tuman, narx');
    expect(lastShown(ctx)).toContain('tumanni tanlang');
    expect(Object.keys(buttons(ctx))).toEqual([
      '⭐ Birinchi tuman',
      '⭐ Ikkinchi tuman',
      'Tuman 3-1',
      'Tuman 3-2',
      '🗺 Boshqa viloyat',
      '📋 Boshqa tuzatish',
      '↩️ Orqaga',
    ]);
    await press(ctx, '⭐ Ikkinchi tuman');

    expect(lastShown(ctx)).toContain('Yetishmayapti: narx');
    await send(ctx, '150 ming');

    // Hammasi to'ldi — karta (🟢), «✅ Yaratish».
    expect(lastShown(ctx)).toContain('📦 <b>Buyurtma</b> — Ali Valiyev');
    expect(lastShown(ctx)).toContain('🟢');
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');
    expect(orders(ctx)[0]).toMatchObject({
      customer_name: 'Ali Valiyev',
      phone_number: '+998901234567',
      district_id: '22',
      total_price: 150000,
    });

    await press(ctx, '✅ Yaratish');
    expect(confirmBody(calls)?.orders[0]).toEqual(
      expect.objectContaining({
        district_id: '22',
        total_price: 150000,
        customer: expect.objectContaining({
          name: 'Ali Valiyev',
          phone_number: '+998901234567',
        }),
      }),
    );
  });

  it('⭐ bir nechta 🟠 — biri to‘lgach «✅ N-buyurtma tayyor» va keyingisi; 🟢 lari so‘ralmaydi', async () => {
    const { ctx } = setup([
      noPhone(0, 'Birinchi'),
      ready({ index: 1, customer_name: 'Ikkinchi' }),
      noPhone(2, 'Uchinchi'),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('🛠 <b>1-buyurtma</b> — Birinchi');
    expect(Object.keys(buttons(ctx))).toContain('⏭ Keyingi buyurtma');

    await send(ctx, '90 111 11 11');
    expect(lastShown(ctx)).toContain('✅ 1-buyurtma tayyor.');
    expect(lastShown(ctx)).toContain('🛠 <b>3-buyurtma</b> — Uchinchi');
    // Oxirgi 🟠 — keyin o'tadigan buyurtma yo'q.
    expect(Object.keys(buttons(ctx))).not.toContain('⏭ Keyingi buyurtma');

    await send(ctx, '90 333 33 33');
    expect(lastShown(ctx)).toContain('✅ «Yaratish» — 3 ta tayyor buyurtma');
    expect(orders(ctx).map((o) => o.phone_number)).toEqual([
      '+998901111111',
      '+998900000001',
      '+998903333333',
    ]);
  });

  it('«⏭ Keyingi buyurtma» — o‘tkazilgani 🟠 qoladi va qayta so‘ralmaydi', async () => {
    const { ctx } = setup([noPhone(0, 'Birinchi'), noPhone(1, 'Ikkinchi')]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '⏭ Keyingi buyurtma');
    expect(lastShown(ctx)).toContain('🛠 <b>2-buyurtma</b> — Ikkinchi');
    expect(lastShown(ctx)).not.toContain('tayyor.');

    await send(ctx, '90 222 22 22');
    // 1-buyurtma o'tkazilgan — karta, unda 1 ta tayyor.
    expect(lastShown(ctx)).toContain('✅ «Yaratish» — 1 ta tayyor buyurtma');
    expect(orders(ctx)[0].phone_number).toBeNull();
  });

  it('nomzodsiz tuman — avval viloyat, keyin shu viloyat tumanlari; «🗺 Boshqa viloyat» ham ishlaydi', async () => {
    const { ctx, calls } = setup([
      ready({
        ready: false,
        issues: ['region_missing', 'district_missing'],
        region_id: null,
        region_name: null,
        district_id: null,
        district_name: null,
      }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('Yetishmayapti: tuman');
    expect(lastShown(ctx)).toContain('viloyatni tanlang');
    expect(calls.some((c) => c.path === '/region')).toBe(true);

    await press(ctx, 'Yangi viloyat');
    expect(lastShown(ctx)).toContain('🛠 <b>1-buyurtma</b>');
    expect(lastShown(ctx)).toContain('Yangi viloyat tumanlari');

    // Viloyat noto'g'ri — usta ichida qayta tanlash.
    await press(ctx, '🗺 Boshqa viloyat');
    await press(ctx, 'Test viloyat');
    expect(calls.some((c) => c.path === '/district?region_id=3')).toBe(true);
    await press(ctx, 'Tuman 3-2');

    expect(orders(ctx)[0]).toMatchObject({
      region_id: '3',
      district_id: '32',
    });
    expect(isCreatable(orders(ctx)[0])).toBe(true);
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');
  });

  it('mahsulotsiz buyurtma — katalogdan tanlanadi, keyin karta 🟢', async () => {
    const { ctx, calls } = setup([
      ready({ ready: false, issues: ['items_missing'], items: [] }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('Yetishmayapti: mahsulot');
    expect(calls.some((c) => c.path.startsWith('/product/my-products'))).toBe(
      true,
    );
    expect(Object.keys(buttons(ctx))).toEqual(
      expect.arrayContaining(['✅ Katalog krem', '📋 Boshqa tuzatish']),
    );

    await press(ctx, '✅ Katalog sovun');
    expect(orders(ctx)[0].items).toEqual([
      expect.objectContaining({ product_id: '902', quantity: 1 }),
    ]);
    expect(orders(ctx)[0].issues).toEqual([]);
    expect(lastShown(ctx)).toContain('🟢');
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');
  });

  it('«📋 Boshqa tuzatish» — ustadan chiqadi: buyurtmalar ro‘yxati 🟢/🟠 belgisi bilan', async () => {
    const { ctx } = setup([
      noPhone(0, 'Birinchi'),
      ready({ index: 1, customer_name: 'Ikkinchi' }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '📋 Boshqa tuzatish');
    expect(Object.keys(buttons(ctx))).toEqual([
      '1) 🟠 Birinchi',
      '2) 🟢 Ikkinchi',
      '↩️ Orqaga',
    ]);
    // Kutish bekor — keyingi matn telefon deb olinmaydi.
    await press(ctx, '2) 🟢 Ikkinchi');
    expect(lastShown(ctx)).toContain('2-buyurtma</b> — nimani tuzatamiz?');
  });

  it('«↩️ Orqaga» — karta qaytadi, kutish bekor (keyingi matn qiymat emas)', async () => {
    const { ctx } = setup([noPhone(0, 'Birinchi')]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '↩️ Orqaga');
    expect(lastShown(ctx)).toContain('📦 <b>Buyurtma</b> — Birinchi');
    const session = await ctx.sessions.load('40', 'elchi');
    expect(session.state?.ai_input).toBeUndefined();
  });

  it('hammasi 🟢 — «✏️ Tuzatish» avvalgidek maydonlar menyusi', async () => {
    const { ctx } = setup([ready()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('1-buyurtma</b> — nimani tuzatamiz?');
    expect(Object.keys(buttons(ctx))).toContain('👤 Ism');
  });
});
