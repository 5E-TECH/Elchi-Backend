import { Logger } from '@nestjs/common';
import {
  callbackUpdate,
  makeFetch,
  makeRouter,
  makeTransport,
  sentBodies,
  shownTexts,
  telegramResponse,
  textUpdate,
} from '../testing/bot-kit-spec';
import {
  AI_DISTRICT_LOAD_FAILED_TEXT,
  AI_EDIT_ERRORS,
  AI_EDIT_PROMPTS,
} from './ai-order-edit';
import { type AiPreviewOrder } from './ai-preview';

/**
 * Chat tozaligi (ega 2026-12-08, Beepost kabi): bot so'roviga operator
 * yozgan javob (ism, telefon, narx, tuman / mahsulot nomi) qabul qilingach
 * o'chiriladi; xato / «topilmadi» izohlari keyingi javobda yoki tugma
 * bosilganda o'chadi; karta eng pastda bo'lsa joyida tahrirlanadi, aks
 * holda eski karta o'chiriladi va yangisi pastda chiqadi. Asl buyurtma
 * matni o'chirilmaydi. Barcha ma'lumot soxta.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const ORDER_TEXT = 'Mijoz 90 000 00 01 Test tuman, Namuna atir 2 ta, 150000';
const DRAFT_ID = '11111111-2222-4333-8444-5555555555d4';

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

/** Ism va telefon yo'q — usta ikkala qadamni so'raydi. */
const gappy = () =>
  ready({
    ready: false,
    issues: ['name_missing', 'phone_invalid'],
    customer_name: null,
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
const send = (ctx: Ctx, text: string, messageId?: number) =>
  settle(
    ctx,
    ctx.router.dispatch(
      'elchi',
      textUpdate(text, {
        chatId: 40,
        updateId: (updateSeq += 1),
        ...(messageId ? { messageId } : {}),
      }),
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

const cardId = (ctx: Ctx) =>
  Number([...ctx.aiDrafts.rows.values()][0].message_id);
const deleted = (ctx: Ctx): number[] =>
  (ctx.transport.deleteMessage as jest.Mock).mock.calls.map((call) =>
    Number(call[1]),
  );
const sends = (ctx: Ctx) => ctx.outbox.send.mock.calls.length;
const notes = (ctx: Ctx) =>
  ctx.sessions.states.get('40')?.ai_notes as number[] | undefined;

describe('chat tozaligi — operator javobi', () => {
  it('⭐ javob o‘chiriladi, karta eng pastda — joyida tahrirlanadi (yangi xabar yo‘q)', async () => {
    const { ctx } = setup([gappy()]);
    await send(ctx, ORDER_TEXT, 10);
    await press(ctx, '✏️ Tuzatish');
    const card = cardId(ctx);
    expect(lastShown(ctx)).toContain(AI_EDIT_PROMPTS.name);
    const before = sends(ctx);

    await send(ctx, 'Ali Valiyev', card + 1);
    expect(deleted(ctx)).toEqual([card + 1]);
    expect(sends(ctx)).toBe(before);
    expect(cardId(ctx)).toBe(card);
    expect(lastShown(ctx)).toContain(AI_EDIT_PROMPTS.phone);
    expect(orders(ctx)[0].customer_name).toBe('Ali Valiyev');
    // Asl buyurtma matni (10) o'chirilmadi.
    expect(deleted(ctx)).not.toContain(10);
  });

  it('karta ustida boshqa xabar bor — eski karta o‘chiriladi, yangisi pastda', async () => {
    const { ctx } = setup([gappy()]);
    await send(ctx, ORDER_TEXT, 10);
    await press(ctx, '✏️ Tuzatish');
    const card = cardId(ctx);
    const before = sends(ctx);

    await send(ctx, 'Ali Valiyev', card + 3);
    expect(deleted(ctx)).toEqual([card + 3, card]);
    expect(sends(ctx)).toBe(before + 1);
    expect(cardId(ctx)).not.toBe(card);
    expect(lastShown(ctx)).toContain(AI_EDIT_PROMPTS.phone);
  });

  it('noto‘g‘ri javob — izoh; keyingi javobda izoh va javoblar o‘chadi', async () => {
    const { ctx } = setup([gappy()]);
    await send(ctx, ORDER_TEXT, 10);
    await press(ctx, '✏️ Tuzatish');
    const card = cardId(ctx);

    await send(ctx, 'A', card + 1);
    expect(lastShown(ctx)).toBe(AI_EDIT_ERRORS.name);
    const [note] = notes(ctx) ?? [];
    expect(note).toBeGreaterThan(0);
    expect(deleted(ctx)).toEqual([card + 1]);

    await send(ctx, 'Ali Valiyev', card + 50);
    expect(deleted(ctx)).toEqual(
      expect.arrayContaining([card + 1, note, card + 50]),
    );
    expect(notes(ctx)).toBeUndefined();
    expect(orders(ctx)[0].customer_name).toBe('Ali Valiyev');
  });

  it('izoh (tumanlar ro‘yxati olinmadi) — tugma bosilganda o‘chadi', async () => {
    const { ctx } = setup([
      ready({
        ready: false,
        issues: ['region_missing', 'district_missing'],
        region_id: null,
        region_name: null,
        district_id: null,
        district_name: null,
      }),
    ]);
    await send(ctx, ORDER_TEXT, 10);
    await press(ctx, '✏️ Tuzatish');
    await send(ctx, 'Qwerty xyz', cardId(ctx) + 1);
    expect(lastShown(ctx)).toBe(AI_DISTRICT_LOAD_FAILED_TEXT);
    const [note] = notes(ctx) ?? [];
    expect(note).toBeGreaterThan(0);

    await press(ctx, '↩️ Orqaga');
    expect(deleted(ctx)).toContain(note);
    expect(notes(ctx)).toBeUndefined();
  });

  it('o‘chirib bo‘lmasa (eski / huquq yo‘q) — avvalgidek: eski kartaning tugmalari olinadi, yangisi pastda', async () => {
    const { ctx } = setup([gappy()]);
    (ctx.transport.deleteMessage as jest.Mock).mockResolvedValue(false);
    await send(ctx, ORDER_TEXT, 10);
    await press(ctx, '✏️ Tuzatish');
    const card = cardId(ctx);
    const before = sends(ctx);

    await send(ctx, 'Ali Valiyev', card + 1);
    expect(sends(ctx)).toBe(before + 1);
    expect(ctx.transport.editMessage).toHaveBeenLastCalledWith(
      '40',
      String(card),
      { reply_markup: { inline_keyboard: [] } },
    );
    expect(lastShown(ctx)).toContain(AI_EDIT_PROMPTS.phone);
  });
});

describe('BotTransportService.deleteMessage', () => {
  it('deleteMessage API; «not found» — true; boshqa xato — false', async () => {
    const fetchMock = makeFetch();
    const transport = makeTransport(fetchMock);
    await expect(transport.deleteMessage('40', 105)).resolves.toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/deleteMessage$/);
    expect(sentBodies(fetchMock)[0]).toEqual({
      chat_id: '40',
      message_id: 105,
    });

    fetchMock.mockResolvedValueOnce(
      telegramResponse(400, {
        ok: false,
        error_code: 400,
        description: 'Bad Request: message to delete not found',
      }),
    );
    await expect(transport.deleteMessage('40', 106)).resolves.toBe(true);

    fetchMock.mockResolvedValueOnce(
      telegramResponse(400, {
        ok: false,
        error_code: 400,
        description: "Bad Request: message can't be deleted",
      }),
    );
    await expect(transport.deleteMessage('40', 107)).resolves.toBe(false);
  });
});
