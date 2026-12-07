import { Logger } from '@nestjs/common';
import {
  callbackUpdate,
  makeRouter,
  shownTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import { type AiPreviewOrder } from './ai-preview';
import {
  AI_PLACE_TYPE_HINT,
  matchPlaces,
  matchRegions,
  placeNotFoundText,
  placesFromResponse,
  type AiPlaceOption,
} from './ai-place-pick';
import { AI_PICK_TYPE_HINT } from './ai-product-pick';

/**
 * Tuman va mahsulotni YOZIB tanlash (ega 2026-12-07: «foydalanuvchi
 * ishlatishiga qulay bo'lsin», Beepost kabi — AI'siz). Tuman / viloyat
 * oynasi ochiq turganda «Chilonzor», «Чилонзор», «Toshkent Chilonzor» deb
 * yozish — darhol qo'yiladi (viloyati bilan); imlo xatosi — tugmalar;
 * viloyat nomi — o'sha viloyat tumanlari. Mahsulot oynasi ochiq turganda
 * yozilgan nom «🔎» ni bosmasdan qidiriladi. Ma'lumot — seed nomlari
 * (`regions-districts.data.ts`) uslubida; mijozlar soxta.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const ORDER_TEXT = 'Mijoz 90 000 00 01, Namuna atir 2 ta, 150000';
const DRAFT_ID = '11111111-2222-4333-8444-5555555555a7';

/** Seed'dagidek: viloyat nomi yalang'och, shu nomli tuman ham bor. */
const REGIONS: Array<{ id: string; name: string; districts: string[][] }> = [
  {
    id: '1',
    name: 'Toshkent shahri',
    districts: [
      ['101', 'Chilonzor'],
      ['102', 'Yunusobod'],
      ['103', 'Mirobod'],
    ],
  },
  {
    id: '2',
    name: 'Toshkent',
    districts: [
      ['201', 'Toshkent tumani'],
      ['202', 'Zangiota'],
    ],
  },
  {
    id: '3',
    name: 'Andijon ',
    districts: [
      ['301', 'Andijon'],
      ['302', 'Andijon shahri'],
      ['303', 'Yangiobod'],
    ],
  },
  { id: '4', name: 'Sirdaryo', districts: [['401', 'Mirzaobod']] },
  {
    id: '5',
    name: 'Samarqand',
    districts: [
      ['501', 'Samarqand'],
      ['502', 'Samarqand shahri'],
      ['503', 'Yangiobod'],
    ],
  },
];

const ALL_DISTRICTS = REGIONS.flatMap((r) =>
  r.districts.map(([id, name]) => ({
    id,
    name,
    region_id: r.id,
    region: { id: r.id, name: r.name },
  })),
);
const PLACES: AiPlaceOption[] = placesFromResponse({ data: ALL_DISTRICTS });

const ready = (extra: Partial<AiPreviewOrder> = {}): AiPreviewOrder => ({
  index: 0,
  ready: true,
  issues: [],
  customer_name: 'Test Mijoz',
  phone_number: '+998900000001',
  extra_number: null,
  region_id: '3',
  region_name: 'Andijon',
  district_id: '302',
  district_name: 'Andijon shahri',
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

/** Viloyat ham, tuman ham aniqlanmagan. */
const noPlace = (extra: Partial<AiPreviewOrder> = {}): AiPreviewOrder =>
  ready({
    ready: false,
    issues: ['region_missing', 'district_missing'],
    region_id: null,
    region_name: null,
    district_id: null,
    district_name: null,
    ...extra,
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
      if (path === '/district') {
        return Promise.resolve({ status: 200, body: { data: ALL_DISTRICTS } });
      }
      if (path.startsWith('/district?region_id=')) {
        const id = path.slice('/district?region_id='.length);
        return Promise.resolve({
          status: 200,
          body: {
            data: ALL_DISTRICTS.filter((d) => d.region_id === id).map(
              ({ id: did, name }) => ({ id: did, name }),
            ),
          },
        });
      }
      if (path === '/region') {
        return Promise.resolve({
          status: 200,
          body: { data: REGIONS.map(({ id, name }) => ({ id, name })) },
        });
      }
      if (path.startsWith('/product/my-products')) {
        const search = new URL(`http://x${path}`).searchParams.get('search');
        return Promise.resolve({
          status: 200,
          body: {
            data: [
              { id: '901', name: `${search ?? 'Katalog'} krem` },
              { id: '902', name: `${search ?? 'Katalog'} sovun` },
            ],
            total: 2,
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
const replies = (ctx: Ctx): string[] =>
  ctx.outbox.send.mock.calls.map(
    (call) => (call[0] as { text?: string }).text ?? '',
  );
const input = (ctx: Ctx) =>
  ctx.sessions.states.get('40')?.ai_input as
    { kind: string; o: number; i: number; w?: boolean } | undefined;
const confirmBody = (calls: GatewayCall[]) =>
  calls.find((c) => c.path === '/orders/ai-confirm')?.body as
    { orders: Array<Record<string, any>> } | undefined;
const ids = (list: AiPlaceOption[]) => list.map((p) => p.id);

describe('matchPlaces — yozilgan tuman nomi', () => {
  it('aniq nom (lotin / kirill / qo‘shimcha bilan) — darhol tanlanadi', () => {
    for (const q of [
      'chilonzor',
      'Чилонзор',
      'Chilonzor tumani',
      ' CHILONZOR ',
    ]) {
      expect(matchPlaces(q, PLACES).pick?.id).toBe('101');
    }
    expect(matchPlaces('Andijon shahri', PLACES).pick?.id).toBe('302');
    expect(matchPlaces('Toshkent tumani', PLACES).pick?.id).toBe('201');
  });

  it('viloyat bilan yozilgan («Toshkent Chilonzor», «Chilonzor, Toshkent shahri»)', () => {
    expect(matchPlaces('Toshkent Chilonzor', PLACES).pick?.id).toBe('101');
    expect(matchPlaces('Chilonzor, Toshkent shahri', PLACES).pick?.id).toBe(
      '101',
    );
  });

  it('imlo xatosi / boshi / rus shakli — faqat tugmalar (jimgina tanlanmaydi)', () => {
    const typo = matchPlaces('Yunusabad', PLACES);
    expect(typo.pick).toBeNull();
    expect(ids(typo.options)).toEqual(['102']);
    const prefix = matchPlaces('yunus', PLACES);
    expect(prefix.pick).toBeNull();
    expect(ids(prefix.options)).toEqual(['102']);
    const ru = matchPlaces('чиланзарский район', PLACES);
    expect(ru.pick).toBeNull();
    expect(ids(ru.options)).toContain('101');
    // Mirobod ↔ Mirzaobod: aniq yozilgani tanlanadi, xatoda — ikkalasi tugma.
    expect(matchPlaces('Mirobod', PLACES).pick?.id).toBe('103');
    const near = matchPlaces('Mirabod', PLACES);
    expect(near.pick).toBeNull();
    expect(ids(near.options)).toEqual(expect.arrayContaining(['103', '401']));
  });

  it('ikki viloyatda bir xil nom — buyurtma viloyatidagisi, bo‘lmasa tugmalar', () => {
    const both = matchPlaces('Yangiobod', PLACES);
    expect(both.pick).toBeNull();
    expect(ids(both.options).sort()).toEqual(['303', '503']);
    expect(matchPlaces('Yangiobod', PLACES, '5').pick?.id).toBe('503');
  });

  it('juda qisqa / mos kelmagan — hech narsa', () => {
    expect(matchPlaces('ch', PLACES)).toEqual({ pick: null, options: [] });
    expect(matchPlaces('Qwerty xyz', PLACES).options).toEqual([]);
  });
});

describe('matchRegions — yozilgan viloyat nomi', () => {
  it('viloyat nomi (qo‘shimcha bilan ham) — o‘sha viloyat', () => {
    expect(matchRegions('Samarqand', PLACES)).toEqual([
      { id: '5', name: 'Samarqand' },
    ]);
    expect(matchRegions('Samarqand viloyati', PLACES)).toEqual([
      { id: '5', name: 'Samarqand' },
    ]);
    // Bazada «Andijon» tumani ham bor — baribir viloyat (tumanlari ochiladi).
    expect(matchRegions('andijon', PLACES)).toEqual([
      { id: '3', name: 'Andijon' },
    ]);
    expect(matchRegions('Toshkent shahri', PLACES)).toEqual([
      { id: '1', name: 'Toshkent shahri' },
    ]);
  });

  it('yalang‘och «Toshkent» — shahar ham, viloyat ham; aynan tuman nomi — viloyat emas', () => {
    expect(ids(matchRegions('Toshkent', PLACES) as AiPlaceOption[])).toEqual([
      '1',
      '2',
    ]);
    expect(matchRegions('Samarqand shahri', PLACES)).toEqual([]);
    expect(matchRegions('Toshkent tumani', PLACES)).toEqual([]);
    expect(matchRegions('Chilonzor', PLACES)).toEqual([]);
  });
});

describe('bot — tumanni yozib tanlash', () => {
  it('⭐ usta: viloyat ham yo‘q — «Chilonzor» yozildi → viloyati bilan qo‘yildi, karta 🟢', async () => {
    const { ctx, calls } = setup([noPlace()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('Yetishmayapti: tuman');
    expect(lastShown(ctx)).toContain('tuman nomini yozib yuboring');
    expect(input(ctx)).toEqual(
      expect.objectContaining({ kind: 'place', o: 0, w: true }),
    );

    await send(ctx, 'Чилонзор');
    expect(orders(ctx)[0]).toEqual(
      expect.objectContaining({
        region_id: '1',
        region_name: 'Toshkent shahri',
        district_id: '101',
        district_name: 'Chilonzor',
      }),
    );
    expect(orders(ctx)[0].issues).toEqual([]);
    expect(input(ctx)).toBeUndefined();
    // AI qayta chaqirilmadi.
    expect(calls.filter((c) => c.path === '/orders/ai-parse')).toHaveLength(1);
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');

    await press(ctx, '✅ Yaratish');
    expect(confirmBody(calls)!.orders[0].district_id).toBe('101');
  });

  it('imlo xatosi — tugmalar; tanlansa qo‘yiladi; tumanlar ro‘yxati bir marta olinadi (kesh)', async () => {
    const { ctx, calls } = setup([noPlace()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await send(ctx, 'Yunusabad');
    expect(lastShown(ctx)).toContain('«Yunusabad» bo‘yicha topildi');
    expect(Object.keys(buttons(ctx))[0]).toBe('Toshkent shahri, Yunusobod');
    // Kutish davom etadi — boshqacha yozish mumkin.
    expect(input(ctx)).toEqual(expect.objectContaining({ kind: 'place' }));

    await send(ctx, 'yunus');
    expect(calls.filter((c) => c.path === '/district')).toHaveLength(1);
    await press(ctx, 'Toshkent shahri, Yunusobod');
    expect(orders(ctx)[0]).toEqual(
      expect.objectContaining({ region_id: '1', district_id: '102' }),
    );
    expect(orders(ctx)[0].place_options).toBeNull();
    expect(input(ctx)).toBeUndefined();
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');
  });

  it('viloyat nomi yozildi — o‘sha viloyat tumanlari ochiladi; noaniq «Toshkent» — viloyat tanlash', async () => {
    const { ctx, calls } = setup([noPlace()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');

    await send(ctx, 'Toshkent');
    expect(calls.some((c) => c.path === '/region')).toBe(true);
    expect(Object.keys(buttons(ctx))).toEqual(
      expect.arrayContaining(['Toshkent shahri', 'Toshkent']),
    );
    expect(lastShown(ctx)).toContain(AI_PLACE_TYPE_HINT);
    expect(input(ctx)).toEqual(expect.objectContaining({ kind: 'place' }));

    await send(ctx, 'Samarqand');
    expect(calls.some((c) => c.path === '/district?region_id=5')).toBe(true);
    expect(orders(ctx)[0].region_id).toBe('5');
    expect(Object.keys(buttons(ctx))).toEqual(
      expect.arrayContaining(['Samarqand shahri', 'Urgut'].slice(0, 1)),
    );
    await press(ctx, 'Samarqand shahri');
    expect(orders(ctx)[0]).toEqual(
      expect.objectContaining({ region_id: '5', district_id: '502' }),
    );
  });

  it('topilmadi — izoh, kutish davom etadi; telefonli matn — yangi buyurtma (AI)', async () => {
    const { ctx, calls } = setup([noPlace()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await send(ctx, 'Qwerty xyz');
    expect(replies(ctx).at(-1)).toBe(placeNotFoundText('Qwerty xyz'));
    expect(input(ctx)).toEqual(expect.objectContaining({ kind: 'place' }));

    await send(ctx, 'Ali 90 123 45 67 Chilonzor, atir 1 ta');
    expect(calls.filter((c) => c.path === '/orders/ai-parse')).toHaveLength(2);
  });

  it('oddiy tuzatish (📍 Tuman): AI nomzodlari bilan oyna ham yozishni qabul qiladi → karta', async () => {
    const { ctx } = setup([
      ready({
        ready: false,
        issues: ['district_missing'],
        district_id: null,
        district_name: null,
        district_candidates: [
          {
            id: '302',
            label: 'Andijon, Andijon shahri',
            region_name: 'Andijon',
          },
        ],
      }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, '📋 Boshqa tuzatish');
    await press(ctx, '📍 Tuman');
    expect(lastShown(ctx)).toContain(AI_PLACE_TYPE_HINT);
    expect(input(ctx)).toEqual(expect.objectContaining({ kind: 'place' }));
    expect(input(ctx)?.w).toBeUndefined();

    await send(ctx, 'Yangiobod');
    // Buyurtma viloyati (Andijon) — o'sha viloyatdagisi.
    expect(orders(ctx)[0]).toEqual(
      expect.objectContaining({ region_id: '3', district_id: '303' }),
    );
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');
  });
});

describe('bot — mahsulotni yozib qidirish («🔎» siz)', () => {
  it('⭐ tanlash oynasi ochiq — yozilgan nom qidiriladi, natijada yana boshqa nom yozish mumkin', async () => {
    const { ctx, calls } = setup([
      ready({
        ready: false,
        issues: ['item_unresolved'],
        items: [
          {
            name: 'Namuna atir',
            quantity: 2,
            product_id: null,
            unresolved: true,
            candidates: [{ id: '500', name: 'Namuna atir 1' }],
          },
        ],
      }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '❓ Namuna atir — tanlash');
    expect(lastShown(ctx)).toContain(AI_PICK_TYPE_HINT);
    expect(input(ctx)).toEqual(
      expect.objectContaining({ kind: 'search', o: 0, i: 0 }),
    );

    await send(ctx, 'atir');
    expect(
      calls.filter((c) => c.path.startsWith('/product/my-products')),
    ).toEqual([
      expect.objectContaining({
        path: '/product/my-products?search=atir&page=1&limit=8',
      }),
    ]);
    expect(lastShown(ctx)).toContain('«atir» bo‘yicha topildi');
    expect(lastShown(ctx)).toContain('boshqa nom yozing');

    await send(ctx, 'sovun');
    expect(lastShown(ctx)).toContain('«sovun» bo‘yicha topildi');
    await press(ctx, '✅ sovun krem');
    expect(orders(ctx)[0].items![0]).toEqual(
      expect.objectContaining({ product_id: '901' }),
    );
    expect(input(ctx)).toBeUndefined();
    // AI qayta chaqirilmadi.
    expect(calls.filter((c) => c.path === '/orders/ai-parse')).toHaveLength(1);
  });
});
