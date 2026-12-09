import { Logger } from '@nestjs/common';
import {
  callbackUpdate,
  makeRouter,
  shownTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import type { BotActor } from '../bot-actor.service';
import {
  AI_GROUP_CONFIRM_LINE,
  AI_WORKING_TEXT,
  hasPhoneNumber,
} from './ai-order.service';
import {
  aiBatchCounts,
  aiBatchSummaryText,
  aiOrderCardText,
  type AiPreviewOrder,
} from './ai-preview';

/**
 * Har buyurtma alohida karta (ega 2026-12-09, Beepost kabi): AI bir
 * xabardan bir nechta buyurtma topsa — har biri o'z xabarida, o'z
 * tugmalari bilan («✅ Yaratish» faqat shu buyurtmani yaratadi); pastda
 * umumiy xulosa «📋 Jami / 🟢 / 🟠» va «✅ Hammasini yaratish (N)».
 * Telefonli keyingi xabar — alohida tahlil, kartalari shu guruhga qo'shiladi
 * (xulosa pastga ko'chadi). Barcha ma'lumot soxta.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const DRAFT_ID = '11111111-2222-4333-8444-5555555555c1';
const DRAFT_ID_2 = '11111111-2222-4333-8444-5555555555c2';
const TEXT_3 = 'Uchta buyurtma: Ali 90 000 00 01, Vali 90 000 00 02, Gani';
const TEXT_1 = 'Soli 90 000 00 04 Test tuman, atir 1 ta, 99000';

const order = (
  index: number,
  name: string,
  extra: Partial<AiPreviewOrder> = {},
): AiPreviewOrder => ({
  index,
  ready: true,
  issues: [],
  customer_name: name,
  phone_number: `+99890000000${index + 1}`,
  extra_number: null,
  region_id: '3',
  region_name: 'Test viloyat',
  district_id: '12',
  district_name: 'Test tuman',
  address: null,
  items: [{ name: 'Namuna atir', quantity: 1, product_id: '15' }],
  total_price: 150000 + index,
  where_deliver: 'address',
  comment: null,
  is_replacement: false,
  operator: null,
  checks: [],
  ...extra,
});

/** Telefon yo'q — 🟠, usta so'raydi. */
const gappy = (index: number, name: string) =>
  order(index, name, {
    ready: false,
    issues: ['phone_invalid'],
    phone_number: null,
  });

type GatewayCall = { path: string; body: any };

function setup(env: Record<string, unknown> = {}, actor?: BotActor) {
  const calls: GatewayCall[] = [];
  let created = 80;
  const gateway = jest.fn((_tg: string, _m: string, path: string, body) => {
    calls.push({ path, body });
    if (path === '/orders/ai-parse') {
      const text = (body as FormData).get('text');
      return Promise.resolve({
        status: 200,
        body: {
          data:
            text === TEXT_3
              ? {
                  ok: true,
                  draft_id: DRAFT_ID,
                  orders: [order(0, 'Ali'), order(1, 'Vali'), gappy(2, 'Gani')],
                }
              : {
                  ok: true,
                  draft_id: DRAFT_ID_2,
                  orders: [order(0, 'Soli')],
                },
        },
      });
    }
    if (path === '/orders/ai-confirm') {
      const { orders: sent, await_group_confirm: held } = body as {
        orders: unknown[];
        await_group_confirm?: boolean;
      };
      return Promise.resolve({
        status: 200,
        body: {
          data: {
            results: sent.map((_o, k) => ({
              index: k,
              ok: true,
              order_id: String((created += 1)),
              ...(held ? { awaiting_market_confirm: true } : {}),
            })),
          },
        },
      });
    }
    return Promise.resolve({ status: 404, body: null });
  });
  const ctx = makeRouter({
    actor: actor ?? {
      user_id: '40',
      role: 'market',
      status: 'active',
      market_id: '40',
      region_id: null,
    },
    gateway,
    aiOrder: true,
    env,
  });
  return { ctx, calls };
}

type Ctx = ReturnType<typeof makeRouter>;
type Markup = {
  inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
};

const settle = async (ctx: Ctx, p: Promise<unknown>) => {
  await p;
  await ctx.aiService?.idle();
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

/** Har xabarning oxirgi holati: message_id → matn va tugmalar. */
const messages = (ctx: Ctx) => {
  const events = [
    ...ctx.outbox.send.mock.calls.map((call, i) => ({
      order: ctx.outbox.send.mock.invocationCallOrder[i],
      id: 101 + i,
      text: (call[0] as { text?: string }).text ?? '',
      markup: (call[0] as { reply_markup?: Markup }).reply_markup,
    })),
    ...ctx.transport.editMessage.mock.calls.map((call, i) => ({
      order: ctx.transport.editMessage.mock.invocationCallOrder[i],
      id: Number(call[1]),
      text: (call[2] as { text?: string } | undefined)?.text,
      markup: (call[2] as { reply_markup?: Markup } | undefined)?.reply_markup,
    })),
  ].sort((a, b) => a.order - b.order);
  const deleted = new Set(
    (ctx.transport.deleteMessage as jest.Mock).mock.calls.map((c) =>
      Number(c[1]),
    ),
  );
  const state = new Map<number, { text: string; markup?: Markup }>();
  for (const e of events) {
    const prev = state.get(e.id);
    state.set(e.id, {
      text: e.text ?? prev?.text ?? '',
      markup: e.markup ?? prev?.markup,
    });
  }
  for (const id of deleted) state.delete(id);
  return state;
};
const labels = (markup?: Markup) =>
  (markup?.inline_keyboard ?? []).flat().map((b) => b.text);

/** Kartalar (qoralamalar) yaratilish tartibida. */
const cards = (ctx: Ctx) => [...ctx.aiDrafts.rows.values()];
const cardOf = (ctx: Ctx, name: string) =>
  cards(ctx).find(
    (d) => (d.orders as AiPreviewOrder[])?.[0]?.customer_name === name,
  )!;
const summaryId = (ctx: Ctx) =>
  Number(cards(ctx)[0].input?.meta?.summary_id ?? 0);

/** Berilgan xabardagi tugma (matn bo'yicha) — bosiladi. */
const pressOn = (ctx: Ctx, messageId: number, label: string) => {
  const button = (messages(ctx).get(messageId)?.markup?.inline_keyboard ?? [])
    .flat()
    .find((b) => b.text === label);
  if (!button?.callback_data) {
    throw new Error(
      `«${label}» yo'q (${messageId}): ${labels(messages(ctx).get(messageId)?.markup).join(' | ')}`,
    );
  }
  return settle(
    ctx,
    ctx.router.dispatch(
      'elchi',
      callbackUpdate(button.callback_data, { chatId: 40, fromId: 40 }),
    ),
  );
};
const confirms = (calls: GatewayCall[]) =>
  calls.filter((c) => c.path === '/orders/ai-confirm');

describe('har buyurtma alohida karta', () => {
  it('⭐ 3 ta buyurtmali xabar — 3 ta karta (har biri o‘z tugmalari) va pastda xulosa', async () => {
    const { ctx } = setup();
    await send(ctx, TEXT_3);

    expect(cards(ctx)).toHaveLength(3);
    const [a, b, c] = cards(ctx);
    expect(
      cards(ctx).map((d) => (d.orders as AiPreviewOrder[]).length),
    ).toEqual([1, 1, 1]);
    // ai-confirm kaliti uchun asl indeks saqlanadi.
    expect([a, b, c].map((d) => d.orders[0].index)).toEqual([0, 1, 2]);
    expect(new Set([a, b, c].map((d) => d.input.meta.batch))).toEqual(
      new Set([a.id]),
    );
    expect([a, b, c].map((d) => d.ai_draft_id)).toEqual([
      DRAFT_ID,
      DRAFT_ID,
      DRAFT_ID,
    ]);

    const shown = messages(ctx);
    // «⏳» xabari birinchi kartaga aylandi, qolganlari — yangi xabarlar.
    expect(shownTexts(ctx)[0]).toBe(AI_WORKING_TEXT);
    expect(Number(a.message_id)).toBe(101);
    const cardA = shown.get(Number(a.message_id))!;
    const cardC = shown.get(Number(c.message_id))!;
    expect(cardA.text).toContain('📦 <b>Buyurtma 1/3</b> — Ali');
    expect(cardA.text).toContain('🟢 Tayyor');
    expect(labels(cardA.markup)).toEqual(
      expect.arrayContaining(['✅ Yaratish', '✏️ Tuzatish', '🗑 Olib tashlash']),
    );
    expect(cardC.text).toContain('📦 <b>Buyurtma 3/3</b> — Gani');
    expect(cardC.text).toContain('📞 ❌ telefon yo‘q');
    expect(cardC.text).toContain('🟠 <b>Tuzatish kerak</b>');
    expect(labels(cardC.markup)).not.toContain('✅ Yaratish');

    // Xulosa — eng oxirgi xabar.
    const summary = shown.get(summaryId(ctx))!;
    expect(summaryId(ctx)).toBe(Math.max(...shown.keys()));
    expect(summary.text).toContain('📋 Jami: 3 ta buyurtma');
    expect(summary.text).toContain('🟢 Tayyor: 2');
    expect(summary.text).toContain('🟠 Tuzatish kerak: 1');
    expect(labels(summary.markup)).toEqual([
      '✅ Hammasini yaratish (2)',
      '❌ Hammasini bekor qilish',
    ]);
  });

  it('⭐ kartadagi «✅ Yaratish» — faqat SHU buyurtma yaratiladi, xulosa yangilanadi', async () => {
    const { ctx, calls } = setup();
    await send(ctx, TEXT_3);
    const vali = cardOf(ctx, 'Vali');
    await pressOn(ctx, Number(vali.message_id), '✅ Yaratish');

    expect(confirms(calls)).toHaveLength(1);
    const body = confirms(calls)[0].body;
    expect(body.orders).toHaveLength(1);
    expect(body.orders[0]).toEqual(
      expect.objectContaining({ draft_id: DRAFT_ID, ai_item_index: 1 }),
    );
    expect(cardOf(ctx, 'Vali').status).toBe('created');
    expect(cardOf(ctx, 'Ali').status).toBe('preview');
    const shown = messages(ctx);
    expect(shown.get(Number(vali.message_id))!.text).toMatch(
      /✅ 2\) Buyurtma .* yaratildi — Vali/,
    );
    const summary = shown.get(summaryId(ctx))!;
    expect(summary.text).toContain('✅ Yaratildi: 1');
    expect(summary.text).toContain('🟢 Tayyor: 1');
    expect(labels(summary.markup)).toContain('✅ Hammasini yaratish (1)');
  });

  it('⭐ «✅ Hammasini yaratish» — har tayyor karta o‘zicha yaratiladi, 🟠 tegilmaydi', async () => {
    const { ctx, calls } = setup();
    await send(ctx, TEXT_3);
    await pressOn(ctx, summaryId(ctx), '✅ Hammasini yaratish (2)');

    expect(confirms(calls)).toHaveLength(2);
    expect(
      confirms(calls).map((c) =>
        c.body.orders.map((o: any) => o.ai_item_index),
      ),
    ).toEqual([[0], [1]]);
    // Har karta o'z so'rov kaliti bilan.
    expect(new Set(confirms(calls).map((c) => c.body.request_id)).size).toBe(2);
    expect(cards(ctx).map((d) => d.status)).toEqual([
      'created',
      'created',
      'preview',
    ]);
    const summary = messages(ctx).get(summaryId(ctx))!;
    expect(summary.text).toContain('✅ Yaratildi: 2');
    expect(summary.text).toContain('🟠 Tuzatish kerak: 1');
    expect(labels(summary.markup)).toEqual(['❌ Hammasini bekor qilish']);
  });

  it('🟠 kartadagi «✏️ Tuzatish» — usta SHU kartada ochiladi', async () => {
    const { ctx } = setup();
    await send(ctx, TEXT_3);
    const gani = cardOf(ctx, 'Gani');
    const before = ctx.transport.editMessage.mock.calls.length;
    await pressOn(ctx, Number(gani.message_id), '✏️ Tuzatish');
    const edits = ctx.transport.editMessage.mock.calls.slice(before);
    const wizard = edits.find((c) =>
      String((c[2] as { text?: string })?.text ?? '').includes('🛠'),
    );
    expect(wizard).toBeDefined();
    expect(Number(wizard![1])).toBe(Number(gani.message_id));
  });

  it('«🗑 Olib tashlash» — faqat shu karta bekor, xulosada ko‘rinadi', async () => {
    const { ctx, calls } = setup();
    await send(ctx, TEXT_3);
    const gani = cardOf(ctx, 'Gani');
    await pressOn(ctx, Number(gani.message_id), '🗑 Olib tashlash');

    expect(cards(ctx).map((d) => d.status)).toEqual([
      'preview',
      'preview',
      'cancelled',
    ]);
    const shown = messages(ctx);
    expect(shown.get(Number(gani.message_id))!.text).toBe(
      '🗑 Buyurtma 3/3 — Gani olib tashlandi, yaratilmadi.',
    );
    const summary = shown.get(summaryId(ctx))!;
    expect(summary.text).toContain('🗑 Olib tashlandi: 1');
    expect(confirms(calls)).toHaveLength(0);
  });

  it('«❌ Hammasini bekor qilish» — ochiq kartalar bekor, yaratilgani tegilmaydi', async () => {
    const { ctx } = setup();
    await send(ctx, TEXT_3);
    await pressOn(ctx, Number(cardOf(ctx, 'Ali').message_id), '✅ Yaratish');
    await pressOn(ctx, summaryId(ctx), '❌ Hammasini bekor qilish');
    expect(cards(ctx).map((d) => d.status)).toEqual([
      'created',
      'cancelled',
      'cancelled',
    ]);
    const summary = messages(ctx).get(summaryId(ctx))!;
    expect(summary.text).toContain('✅ Yaratildi: 1');
    expect(summary.text).toContain('🗑 Olib tashlandi: 2');
    expect(labels(summary.markup)).toEqual([]);
  });

  it('⭐ keyingi xabar kartalari shu guruhga qo‘shiladi — xulosa pastga ko‘chadi', async () => {
    const { ctx } = setup();
    await send(ctx, TEXT_3);
    const oldSummary = summaryId(ctx);
    await send(ctx, TEXT_1);

    expect(cards(ctx)).toHaveLength(4);
    const soli = cardOf(ctx, 'Soli');
    expect(soli.input.meta.batch).toBe(cards(ctx)[0].id);
    // Yakka tahlil kartasi — raqamsiz, lekin guruhda: «🗑 Olib tashlash».
    const shown = messages(ctx);
    expect(shown.get(Number(soli.message_id))!.text).toContain(
      '📦 <b>Buyurtma</b> — Soli',
    );
    expect(labels(shown.get(Number(soli.message_id))!.markup)).toContain(
      '🗑 Olib tashlash',
    );
    // Eski xulosa o'chirildi, yangisi eng pastda.
    expect(
      (ctx.transport.deleteMessage as jest.Mock).mock.calls.map((c) =>
        Number(c[1]),
      ),
    ).toContain(oldSummary);
    expect(summaryId(ctx)).not.toBe(oldSummary);
    expect(summaryId(ctx)).toBe(Math.max(...shown.keys()));
    expect(shown.get(summaryId(ctx))!.text).toContain('📋 Jami: 4 ta buyurtma');
  });

  it('bitta buyurtma — bitta karta, xulosa yo‘q, «❌ Bekor»', async () => {
    const { ctx } = setup();
    await send(ctx, TEXT_1);
    expect(cards(ctx)).toHaveLength(1);
    expect(cards(ctx)[0].input.meta.summary_id).toBeUndefined();
    const shown = messages(ctx);
    expect(shown.size).toBe(1);
    const card = shown.get(Number(cards(ctx)[0].message_id))!;
    expect(card.text).toContain('📦 <b>Buyurtma</b> — Soli');
    expect(labels(card.markup)).toEqual(
      expect.arrayContaining(['✅ Yaratish', '✏️ Tuzatish', '❌ Bekor']),
    );
  });

  it('BOT_AI_ORDER_CARDS=0 — eski ko‘rinish: bitta ro‘yxat, bitta qoralama', async () => {
    const { ctx } = setup({ BOT_AI_ORDER_CARDS: '0' });
    await send(ctx, TEXT_3);
    expect(cards(ctx)).toHaveLength(1);
    expect((cards(ctx)[0].orders as AiPreviewOrder[]).length).toBe(3);
    expect(shownTexts(ctx).at(-1)).toContain('AI 3 ta buyurtma topdi');
  });
});

describe('ega 2026-12-09 — market bot guruhida tasdiq', () => {
  it('⭐ market guruhi ulangan — `await_group_confirm`, kartada «guruhga tasdiqlash uchun yuborildi»', async () => {
    const { ctx, calls } = setup();
    ctx.aiDrafts.groupMarkets.add('40');
    await send(ctx, TEXT_1);
    await pressOn(ctx, Number(cards(ctx)[0].message_id), '✅ Yaratish');

    expect(confirms(calls)).toHaveLength(1);
    expect(confirms(calls)[0].body.await_group_confirm).toBe(true);
    const card = messages(ctx).get(Number(cards(ctx)[0].message_id))!;
    expect(card.text).toMatch(/✅ 1\) Buyurtma .* yaratildi — Soli/);
    expect(card.text).toContain(AI_GROUP_CONFIRM_LINE);
  });

  it('⭐ market operatori — operator marketining guruhi tekshiriladi', async () => {
    const { ctx, calls } = setup(
      {},
      {
        user_id: '77',
        role: 'market_operator',
        status: 'active',
        market_id: '40',
        region_id: null,
      },
    );
    ctx.aiDrafts.groupMarkets.add('40');
    await send(ctx, TEXT_1);
    await pressOn(ctx, Number(cards(ctx)[0].message_id), '✅ Yaratish');

    expect(confirms(calls)[0].body.await_group_confirm).toBe(true);
  });

  it('guruh ulanmagan — avvalgidek: bayroqsiz, darhol Elchiga', async () => {
    const { ctx, calls } = setup();
    await send(ctx, TEXT_1);
    await pressOn(ctx, Number(cards(ctx)[0].message_id), '✅ Yaratish');

    expect(confirms(calls)[0].body.await_group_confirm).toBeUndefined();
    const card = messages(ctx).get(Number(cards(ctx)[0].message_id))!;
    expect(card.text).not.toContain(AI_GROUP_CONFIRM_LINE);
  });

  it('BOT_AI_GROUP_CONFIRM=0 — guruh ulangan bo‘lsa ham bayroqsiz (kill switch)', async () => {
    const { ctx, calls } = setup({ BOT_AI_GROUP_CONFIRM: '0' });
    ctx.aiDrafts.groupMarkets.add('40');
    await send(ctx, TEXT_1);
    await pressOn(ctx, Number(cards(ctx)[0].message_id), '✅ Yaratish');

    expect(confirms(calls)[0].body.await_group_confirm).toBeUndefined();
  });
});

describe('karta va xulosa matni', () => {
  it('karta: maydonlar alohida qatorda, yetishmagani «❌»', () => {
    const text = aiOrderCardText(
      order(1, 'Vali', {
        ready: false,
        issues: ['price_missing'],
        total_price: null,
      }),
      3,
    );
    expect(text.split('\n')).toEqual([
      '📦 <b>Buyurtma 2/3</b> — Vali',
      '📞 +998900000002',
      '📍 Test viloyat, Test tuman',
      '🛒 Namuna atir ×1',
      '💰 ❌ narx yo‘q · 🏠 manzilga',
      '',
      '━━━━━━━━━━━━',
      "🟠 <b>Tuzatish kerak</b>: narx yo'q",
      '«✏️ Tuzatish» ni bosing — bot yetishmaganini so‘raydi.',
    ]);
  });

  it('xulosa: nolga teng holatlar yozilmaydi', () => {
    const counts = aiBatchCounts([
      { status: 'created', results: [{ ok: true }] },
      { status: 'created', results: [{ ok: false }] },
      { status: 'preview', orders: [order(0, 'A')] },
      { status: 'preview', orders: [gappy(1, 'B')] },
      { status: 'cancelled' },
    ]);
    expect(aiBatchSummaryText(counts)).toBe(
      [
        '📋 Jami: 5 ta buyurtma',
        '✅ Yaratildi: 1',
        '🟢 Tayyor: 1',
        '🟠 Tuzatish kerak: 1',
        '🗑 Olib tashlandi: 1',
        '❌ Yaratilmadi: 1',
      ].join('\n'),
    );
  });

  it.each([
    ['+998 90 123 45 67', true],
    ['90 123 45 67', true],
    ['(90) 123-45-67', true],
    ['998901234567', true],
    ['Narx 1 500 000 so‘m', false],
    ['300 000', false],
    ['Andijon Asaka, 5-uy', false],
  ])('telefon raqami: %s → %s', (text, expected) => {
    expect(hasPhoneNumber(text)).toBe(expected);
  });
});
