import { Logger } from '@nestjs/common';
import {
  AI_LEGACY_LIST_ENV,
  callbackUpdate,
  makeRouter,
  shownTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import {
  applyPriceConfirm,
  fixSteps,
  priceOkLabel,
  smallPriceToConfirm,
} from './ai-order-edit';
import { type AiPreviewOrder, isCreatable } from './ai-preview';

/**
 * Kichik narx tasdig'i (ega 2026-12-08, Beepost kabi): server 10 000
 * so'mdan kam narxga `price_confirm` qo'yadi — AI «1 mln» ni 1 000 deb
 * o'qigan bo'lishi mumkin. Avval bot uni «✅ Yaratish» da jim yaratardi;
 * endi buyurtma 🟠, usta narxni so'raydi: to'g'risini yozish yoki
 * «✅ Ha, … to'g'ri». Barcha ma'lumot soxta.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const ORDER_TEXT = 'Mijoz 90 000 00 01 Test tuman, Namuna atir 2 ta, 1000';
const DRAFT_ID = '11111111-2222-4333-8444-5555555555c3';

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

/** Server 10 000 dan kam narxga `price_confirm` qo'yadi. */
const small = (extra: Partial<AiPreviewOrder> = {}): AiPreviewOrder =>
  ready({
    ready: false,
    issues: ['price_confirm'],
    total_price: 1000,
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

describe('kichik narx — yordamchilar', () => {
  it('tasdiqlanmagan kichik narx — 🟠, usta qadami «narx»', () => {
    expect(smallPriceToConfirm(small())).toBe(1000);
    expect(isCreatable(small())).toBe(false);
    expect(fixSteps(small())).toEqual(['price']);
    expect(smallPriceToConfirm(ready())).toBeNull();
    expect(priceOkLabel(1000)).toBe("✅ Ha, 1 000 so'm to‘g‘ri");
  });

  it('0 so‘m (bepul) ham tasdiqlanadi; bog‘langan almashtirishda so‘ralmaydi', () => {
    const free = small({ total_price: 0 });
    expect(smallPriceToConfirm(free)).toBe(0);
    const [ok] = applyPriceConfirm([free], 0, 0)!;
    expect(ok.issues).toEqual([]);
    expect(isCreatable(ok)).toBe(true);

    const linked = small({
      is_replacement: true,
      replacement_lookup: 'found',
      replaced_order_id: '77',
    });
    expect(smallPriceToConfirm(linked)).toBeNull();
    expect(fixSteps(linked)).toEqual([]);
    expect(isCreatable(linked)).toBe(true);
  });

  it('eski tugma: narx o‘zgargan bo‘lsa tasdiq yozilmaydi', () => {
    expect(applyPriceConfirm([small()], 0, 5000)).toBeNull();
    expect(applyPriceConfirm([small()], 1, 1000)).toBeNull();
    expect(applyPriceConfirm([ready()], 0, 150000)).toBeNull();
  });
});

describe('bot — kichik narx tasdig‘i', () => {
  it('⭐ kartada 🟠 va «✅ Yaratish» yo‘q; usta «✅ Ha, 1 000 so‘m to‘g‘ri» → 🟢, shu narx bilan yaratiladi', async () => {
    const { ctx, calls } = setup([small()]);
    await send(ctx, ORDER_TEXT);
    expect(lastShown(ctx)).toContain('🟠');
    expect(lastShown(ctx)).toContain('narx juda kichik — tasdiqlang');
    expect(Object.keys(buttons(ctx))).not.toContain('✅ Yaratish');

    await press(ctx, '✏️ Tuzatish');
    expect(lastShown(ctx)).toContain('Yetishmayapti: narxni tasdiqlash');
    expect(lastShown(ctx)).toContain("Narx <b>1 000 so'm</b> — juda kichik");
    expect(Object.keys(buttons(ctx))).toEqual([
      "✅ Ha, 1 000 so'm to‘g‘ri",
      '📋 Boshqa tuzatish',
      '↩️ Orqaga',
    ]);

    await press(ctx, "✅ Ha, 1 000 so'm to‘g‘ri");
    expect(orders(ctx)[0].issues).toEqual([]);
    expect(orders(ctx)[0].total_price).toBe(1000);
    expect(lastShown(ctx)).toContain('🟢');
    await press(ctx, '✅ Yaratish');
    expect(confirmBody(calls)!.orders[0].total_price).toBe(1000);
  });

  it('to‘g‘ri narx yozildi («1 mln») — narx o‘zgaradi, 🟢', async () => {
    const { ctx, calls } = setup([small()]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await send(ctx, '1 mln');
    expect(orders(ctx)[0]).toEqual(
      expect.objectContaining({
        total_price: 1_000_000,
        ai_total_price: 1000,
        issues: [],
      }),
    );
    // AI qayta chaqirilmadi.
    expect(calls.filter((c) => c.path === '/orders/ai-parse')).toHaveLength(1);
    await press(ctx, '✅ Yaratish');
    expect(confirmBody(calls)!.orders[0].total_price).toBe(1_000_000);
  });

  it('ikki buyurtma — 1-si tasdiqlansa usta 2-siga o‘tadi', async () => {
    const { ctx } = setup([
      small(),
      small({ index: 1, customer_name: 'Ikkinchi Mijoz', total_price: 500 }),
    ]);
    await send(ctx, ORDER_TEXT);
    await press(ctx, '✏️ Tuzatish');
    await press(ctx, "✅ Ha, 1 000 so'm to‘g‘ri");
    expect(lastShown(ctx)).toContain('✅ 1-buyurtma tayyor.');
    expect(lastShown(ctx)).toContain('🛠 <b>2-buyurtma</b> — Ikkinchi Mijoz');
    expect(Object.keys(buttons(ctx))).toContain("✅ Ha, 500 so'm to‘g‘ri");
    await press(ctx, "✅ Ha, 500 so'm to‘g‘ri");
    expect(orders(ctx).map((o) => o.issues)).toEqual([[], []]);
    expect(Object.keys(buttons(ctx))).toContain('✅ Yaratish');
  });
});
