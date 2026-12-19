import { Logger } from '@nestjs/common';
import { SALARY_VIA_PAYOUT_MESSAGE } from '@app/common';
import {
  adminActor,
  callbackUpdate,
  editedUpdate,
  makeRouter,
  sentTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import {
  CASHIER_ALREADY_DONE_TEXT,
  CASHIER_EDIT_CLOSED_TEXT,
  CASHIER_EDIT_DONE_TEXT,
  CASHIER_EDIT_OPEN_TEXT,
  CASHIER_CORRECT_DONE_TEXT,
  CASHIER_CORRECT_MANY_TEXT,
  CASHIER_FOLLOW_UP_WINDOW_MIN,
  CASHIER_MERGED_TEXT,
  CASHIER_NOT_CASH_TEXT,
  CASHIER_NOT_ENABLED_TEXT,
  CASHIER_UNKNOWN_TEXT,
  CASHIER_VOICE_DISABLED_TEXT,
  CASHIER_VOICE_EMPTY_TEXT,
  CASHIER_VOICE_NOT_CASH_TEXT,
  CASHIER_VOICE_WORKING_TEXT,
  CASHIER_WORKING_TEXT,
  looksLikeCash,
} from './cashier.service';
import {
  CASHIER_VOICE_TOO_LONG_TEXT,
  cashierFileTooBigText,
} from './cashier.handler';
import { METHOD_LABELS, OPERATION_LABELS } from './cashier-text';
import { STAFF_AI_ORDER_TEXT } from '../ai-order/ai-order.handler';
import { STAFF_UNKNOWN_COMMAND_TEXT } from '../handlers/market.handler';

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — router orqali to'liq oqim:
 * matn / chek → «⏳» → fondagi tahlil → karta → ✅ → MAVJUD endpoint
 * (adminning tokeni, `Idempotency-Key`). Bot o'zi pul yozmaydi.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const CHAT = 70;

const parseData = (over: Record<string, unknown> = {}) => ({
  proposal: {
    operation: 'expense',
    amount: 2_000_000,
    method: 'cash',
    convert_direction: null,
    category_id: '3',
    card_id: null,
    from_card_id: null,
    to_card_id: null,
    counterparty_name: 'Baraka MChJ',
    comment: 'ijara',
    confidence: 0.9,
    ...((over.proposal as Record<string, unknown>) ?? {}),
  },
  ai_error: null,
  receipt: null,
  candidates: [],
  checks: {
    duplicate_photo: false,
    duplicate_reference: false,
    similar_recent: [],
    amount_mismatch: false,
    receipt_card_match: null,
    card_mismatch: false,
  },
  receipt_settings: {
    manual_expense: { photo_required: false },
    hq_transfer: { photo_required: false },
  },
  categories: [
    { id: '3', name: 'Ijara' },
    { id: '4', name: 'Kommunal' },
  ],
  cards: [
    {
      id: '11',
      name: 'Humo HQ',
      last4: '1234',
      bank_name: null,
      is_default: true,
    },
    {
      id: '12',
      name: 'Uzcard',
      last4: '5678',
      bank_name: null,
      is_default: false,
    },
  ],
  photo_sha256: null,
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'proposal')),
});

type Reply = { status: number; body: unknown };
type Route = (
  method: string,
  path: string,
  body: unknown,
  options: { idempotencyKey?: string } | undefined,
) => Promise<Reply> | Reply | undefined;

function setup(
  options: {
    parse?: Record<string, unknown>;
    route?: Route;
    actor?: ReturnType<typeof adminActor>;
    env?: Record<string, unknown>;
  } = {},
) {
  const gateway = jest.fn(
    async (
      _tg: string,
      method: string,
      path: string,
      body: unknown,
      opts?: { idempotencyKey?: string },
    ): Promise<Reply> => {
      const routed = await options.route?.(method, path, body, opts);
      if (routed) return routed;
      if (path === '/finance/cash-assistant/parse') {
        return { status: 200, body: { data: parseData(options.parse) } };
      }
      if (
        path.startsWith('/finance/cashbox/') ||
        path === '/finance/receipts'
      ) {
        return { status: 200, body: { data: { ok: true } } };
      }
      return { status: 404, body: null };
    },
  );
  const inbox = { dispatch: jest.fn(() => Promise.resolve({})) };
  const ctx = makeRouter({
    actor: options.actor ?? adminActor(String(CHAT)),
    gateway,
    inbox,
    cashier: true,
    env: options.env,
  });
  const calls = (pathPart: string) =>
    gateway.mock.calls.filter(([, , path]) => path.includes(pathPart));
  /** Oxirgi ko'rsatilgan karta (yangi xabar yoki tahrir) — matn va tugmalar. */
  const card = () => {
    const sends = ctx.outbox.send.mock.calls.map((call, i) => ({
      order: ctx.outbox.send.mock.invocationCallOrder[i],
      msg: call[0] as unknown as {
        text?: string;
        reply_markup?: {
          inline_keyboard: Array<
            Array<{ text: string; callback_data?: string }>
          >;
        };
      },
    }));
    const edits = ctx.transport.editMessage.mock.calls.map((call, i) => ({
      order: ctx.transport.editMessage.mock.invocationCallOrder[i],
      msg: (call as unknown[])[2] as {
        text?: string;
        reply_markup?: {
          inline_keyboard: Array<
            Array<{ text: string; callback_data?: string }>
          >;
        };
      },
    }));
    const last = [...sends, ...edits]
      .filter((e) => e.msg?.text)
      .sort((a, b) => a.order - b.order)
      .at(-1)!.msg;
    const flat = (last.reply_markup?.inline_keyboard ?? []).flat();
    const buttons: Record<string, string> = Object.fromEntries(
      flat.map((b) => [b.text, b.callback_data ?? '']),
    );
    // (2026-12-17) Tasdiqlash tugmasi aynan amalni yozadi («✅ To'lash: …») —
    // testlarda «✅ Tasdiqlash» nomi bilan ham topiladi.
    const confirm = flat.find((b) => b.text.startsWith('✅ '));
    if (confirm) buttons['✅ Tasdiqlash'] = confirm.callback_data ?? '';
    return {
      text: last.text ?? '',
      buttons,
      rows: (last.reply_markup?.inline_keyboard ?? []).map((row) =>
        row.map((b) => b.text),
      ),
      confirmText: confirm?.text ?? null,
      styles: Object.fromEntries(
        flat.map((b) => [b.text, (b as { style?: string }).style ?? '']),
      ),
    };
  };
  const send = async (text: string, updateId = 1) => {
    await ctx.router.dispatch(
      'elchi',
      textUpdate(text, { chatId: CHAT, updateId }),
    );
    await ctx.cashierService?.idle();
  };
  const press = async (label: string) => {
    const data = card().buttons[label];
    if (!data) {
      throw new Error(
        `tugma yo'q: ${label}; bor: ${Object.keys(card().buttons).join(' | ')}`,
      );
    }
    await ctx.router.dispatch('elchi', callbackUpdate(data, { chatId: CHAT }));
  };
  const draft = () => [...ctx.cashierDrafts.rows.values()][0];
  return { ctx, gateway, inbox, calls, card, send, press, draft };
}

describe('Bot kassir — oqim', () => {
  it('⭐ xarajat matni → «⏳» → karta → ✅ → PATCH /finance/cashbox/spend (Idempotency-Key, « · Telegram bot»)', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    expect(sentTexts(t.ctx)[0]).toBe(CASHIER_WORKING_TEXT);
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(1);
    const form = t.calls('/finance/cash-assistant/parse')[0][3] as FormData;
    expect(form.get('text')).toBe('Baraka MChJ ga ijara 2 mln naqd');
    const preview = t.card();
    expect(preview.text).toContain('2 000 000');
    expect(preview.text).toContain('Ijara');
    expect(preview.buttons['✅ Tasdiqlash']).toBeTruthy();
    // Tasdiqdan oldin hech qanday pul endpointi chaqirilmaydi.
    expect(t.calls('/finance/cashbox/')).toHaveLength(0);

    await t.press('✅ Tasdiqlash');
    const [call] = t.calls('/finance/cashbox/spend');
    expect(call[1]).toBe('PATCH');
    expect(call[3]).toEqual({
      amount: 2_000_000,
      type: 'cash',
      expense_category_id: '3',
      comment: 'Baraka MChJ — ijara · Telegram bot',
    });
    expect(call[4]).toMatchObject({
      idempotencyKey: `tgc:${t.draft().id}:0`,
    });
    expect(t.draft().status).toBe('done');
    expect(t.card().text).toContain('Kassaga yozildi');
    // Shubha yo'q — superadminga xabar yo'q (ega qarori 3).
    expect(t.inbox.dispatch).not.toHaveBeenCalled();
  });

  it('⭐ yoqilmagan admin — AI chaqirilmaydi, sababi va qayerda yoqilishi aytiladi («Tushunarsiz buyruq» emas)', async () => {
    const t = setup({ actor: adminActor(String(CHAT), { enabled: false }) });
    // 7+ raqamli summa ham buyurtma emas — telefon yo'q.
    for (const text of [
      'Baraka MChJ ga ijara 2 mln naqd',
      'Baraka MChJ ga 2 000 000 berdim',
      'kassada qancha pul bor',
    ]) {
      await t.send(text);
      expect(sentTexts(t.ctx).at(-1)).toBe(CASHIER_NOT_ENABLED_TEXT);
    }
    expect(CASHIER_NOT_ENABLED_TEXT).toContain('«Kirish huquqi»');
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
    expect(t.ctx.cashierDrafts.rows.size).toBe(0);
  });

  it('yoqilmagan admin — telefonli buyurtma matni va noma‘lum /buyruq avvalgidek', async () => {
    const t = setup({ actor: adminActor(String(CHAT), { enabled: false }) });
    await t.send('Ali +998 90 123 45 67 Buxoro, krossovka 350 000');
    expect(sentTexts(t.ctx).at(-1)).toBe(STAFF_AI_ORDER_TEXT);
    await t.send('/nimadir');
    expect(sentTexts(t.ctx).at(-1)).toBe(STAFF_UNKNOWN_COMMAND_TEXT);
  });

  it('yoqilmagan admin rasmi — kassir yoqilmagani ham, buyurtma ko‘rsatmasi ham aytiladi', async () => {
    const t = setup({ actor: adminActor(String(CHAT), { enabled: false }) });
    await t.ctx.router.dispatch('elchi', {
      update_id: 70,
      message: {
        message_id: 71,
        chat: { id: CHAT, type: 'private' },
        from: { id: CHAT },
        caption: 'ijara 2 mln',
        photo: [
          {
            file_id: 'p70',
            file_unique_id: 'u70',
            width: 800,
            height: 600,
            file_size: 90_000,
          },
        ],
      },
    });
    expect(sentTexts(t.ctx)).toEqual([
      `${CASHIER_NOT_ENABLED_TEXT}\n\n${STAFF_AI_ORDER_TEXT}`,
    ]);
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
  });

  it('menejer (admin emas) — avvalgi javob, kassir haqida aytilmaydi', async () => {
    const t = setup({
      actor: adminActor(String(CHAT), { role: 'manager', enabled: false }),
    });
    await t.send('kassada qancha pul bor');
    expect(sentTexts(t.ctx)).toEqual([STAFF_UNKNOWN_COMMAND_TEXT]);
  });

  it('⭐ market roli bayroq bilan ham kassir emas (faqat admin / superadmin)', async () => {
    const t = setup({
      actor: adminActor(String(CHAT), { role: 'market' }),
    });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
  });

  it('/start — yoqilgan adminga kassir ko‘rsatmasi; yoqilmaganga yo‘q', async () => {
    const on = setup();
    await on.send('/start');
    expect(sentTexts(on.ctx).at(-1)).toContain('Kassir yordamchisi');
    const off = setup({ actor: adminActor(String(CHAT), { enabled: false }) });
    await off.send('/start');
    expect(sentTexts(off.ctx).at(-1)).not.toContain('Kassir yordamchisi');
  });

  it('raqamsiz matn (salom, savol) — AI chaqirilmaydi, nima yozish kerakligi aytiladi', async () => {
    const t = setup();
    await t.send('qalaysiz, bugun ish qanday');
    expect(sentTexts(t.ctx)).toEqual([CASHIER_NOT_CASH_TEXT]);
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
  });

  it('⭐ ikki marta ✅ — pul endpointi BIR marta, ikkinchisiga «allaqachon yozilgan»', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    const ok = t.card().buttons['✅ Tasdiqlash'];
    await t.ctx.router.dispatch('elchi', callbackUpdate(ok, { chatId: CHAT }));
    await t.ctx.router.dispatch('elchi', callbackUpdate(ok, { chatId: CHAT }));
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(1);
    expect(sentTexts(t.ctx)).toContain(CASHIER_ALREADY_DONE_TEXT);
  });

  it('⭐ summa farqi (qaror 4): tanlanmaguncha ✅ yo‘q; «Chekdagi» → chek summasi yuboriladi va superadminga xabar', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card', card_id: '11' },
        receipt: {
          amount: 1_950_000,
          currency: 'UZS',
          date: null,
          recipient_name: null,
          recipient_card_last4: null,
          payer_name: null,
          payer_card_last4: '1234',
          bank: null,
          reference: null,
        },
      },
    });
    await t.send('Baraka MChJ ga ijara 2 mln kartadan');
    let preview = t.card();
    expect(preview.buttons['✅ Tasdiqlash']).toBeUndefined();
    expect(preview.buttons['🧾 Chekdagi: 1 950 000']).toBeTruthy();
    expect(preview.buttons['✍️ Men yozgan: 2 000 000']).toBeTruthy();
    await t.press('🧾 Chekdagi: 1 950 000');
    preview = t.card();
    expect(preview.text).toContain('1 950 000');
    await t.press('✅ Tasdiqlash');
    const [call] = t.calls('/finance/cashbox/spend');
    expect(call[3]).toMatchObject({ amount: 1_950_000, type: 'click' });
    expect(t.inbox.dispatch).toHaveBeenCalledTimes(1);
    const alert = (
      t.inbox.dispatch.mock.calls as unknown as Array<[Record<string, any>]>
    )[0][0];
    expect(alert).toMatchObject({
      type: 'finance.bot_cashier_alert',
      roles: ['superadmin'],
    });
    expect(alert.body).toContain('farq');
  });

  it('⭐ marketga to‘lov: bir nechta nomzod → tugma bilan tanlanadi → payment/market', async () => {
    const t = setup({
      parse: {
        proposal: {
          operation: 'market_payment',
          amount: 500_000,
          category_id: null,
          counterparty_name: 'Baraka',
          comment: null,
        },
        candidates: [
          { type: 'market', id: '21', name: 'Baraka Market', balance: -500000 },
          { type: 'market', id: '22', name: 'Baraka Savdo', balance: 0 },
        ],
      },
    });
    await t.send('Baraka marketga 500 ming naqd berdim');
    const preview = t.card();
    expect(preview.buttons['✅ Tasdiqlash']).toBeUndefined();
    await t.press('Baraka Savdo · 0');
    await t.press('✅ Tasdiqlash');
    const [call] = t.calls('/finance/cashbox/payment/market');
    expect(call[3]).toMatchObject({
      market_id: '22',
      amount: 500_000,
      payment_method: 'cash',
    });
  });

  it('⭐ «Farg`ona - 8810 500 ming click»: filialdan qabul, marketga o`tkazma — ikkala hisob; tasdiqlangan karta tafsiloti bilan qoladi', async () => {
    const t = setup({
      parse: {
        proposal: {
          operation: 'branch_receive',
          amount: 500_000,
          method: 'card_to_market',
          category_id: null,
          counterparty_name: "Farg'ona",
          market_name: '8810',
          comment: null,
        },
        candidates: [
          {
            type: 'branch',
            id: '3',
            name: 'Fargʻona filiali',
            balance: 900000,
          },
        ],
        market_candidates: [
          { type: 'market', id: '88', name: '8810', balance: -1200000 },
        ],
        counterparty_match: {
          kind: 'switched',
          operation: 'branch_receive',
          types: ['branch'],
        },
      },
    });
    await t.send("Farg'ona - 8810 500 ming click");
    const preview = t.card();
    expect(preview.text).toContain('Filial: Fargʻona filiali');
    expect(preview.text).toContain('Pul tushgan market: 8810');
    expect(preview.text).toContain(
      "Filial «Fargʻona filiali» hisobidan ayiriladi va «8810» marketiga to'langan deb yoziladi",
    );
    await t.press('✅ Tasdiqlash');
    const [call] = t.calls('/finance/cashbox/payment/branch-to-main');
    expect(call[3]).toMatchObject({
      branch_id: '3',
      market_id: '88',
      amount: 500_000,
      payment_method: 'click_to_market',
    });
    const done = t.card();
    expect(done.text).toContain('✅ <b>Kassaga yozildi</b>');
    expect(done.text).toContain("Usul: 🏪 Marketga o'tkazma");
    expect(done.text).toContain('Filial: Fargʻona filiali');
    expect(done.text).toContain('Pul tushgan market: 8810');
    expect(done.text).toMatch(/🕒 \d{2}\.\d{2}\.\d{4}/);
    expect(Object.keys(done.buttons)).toHaveLength(0);
  });

  it('⭐ filial nomi xato yozilsa — qayta yozdirmaydi: ro`yxat chiqadi, tugma bilan tanlanadi', async () => {
    const lists: string[] = [];
    const t = setup({
      parse: {
        proposal: {
          operation: 'branch_receive',
          amount: 900_000,
          method: 'cash',
          category_id: null,
          counterparty_name: 'Fargana',
          comment: null,
        },
        candidates: [],
      },
      route: (_m, path) => {
        if (!path.startsWith('/finance/cash-assistant/candidates')) return;
        if (path.includes('search=')) {
          return { status: 200, body: { data: { items: [] } } };
        }
        lists.push(path);
        return {
          status: 200,
          body: {
            data: {
              items: [
                { type: 'branch', id: '4', name: 'Andijon', balance: 0 },
                {
                  type: 'branch',
                  id: '3',
                  name: 'Fargʻona filiali',
                  balance: 900000,
                },
              ],
              page: 1,
              has_more: false,
            },
          },
        };
      },
    });
    await t.send('Farganadan 900 ming naqd');
    expect(t.card().buttons["📋 Ro'yxatdan tanlash"]).toBeDefined();
    await t.press('🔎 Filial nomini yozish');
    // nom so'ralganda ham ro'yxatdan tanlash tugmasi bor
    expect(t.card().text).toContain('Filial nomini yozing');
    expect(t.card().buttons["📋 Ro'yxatdan tanlash"]).toBeDefined();
    await t.send('Fargonna', 5);
    const list = t.card();
    expect(list.text).toContain("«Fargonna» topilmadi — ro'yxatdan tanlang");
    expect(list.text).toContain('📋 Filiallar (1-sahifa)');
    expect(lists[0]).toBe(
      '/finance/cash-assistant/candidates?type=branch&page=1',
    );
    await t.press('Fargʻona filiali · 900 000');
    expect(t.card().text).toContain('Filial: Fargʻona filiali');
    await t.press('✅ Tasdiqlash');
    expect(
      t.calls('/finance/cashbox/payment/branch-to-main')[0][3],
    ).toMatchObject({
      branch_id: '3',
      amount: 900_000,
      payment_method: 'cash',
    });
  });

  it('⭐ nom kutilganda yangi amal yozilsa — nom deb olinmaydi, yangi karta (chalkashmaydi)', async () => {
    const t = setup({
      parse: {
        proposal: {
          operation: 'market_payment',
          amount: 500_000,
          category_id: null,
          counterparty_name: 'Baraka',
        },
      },
    });
    await t.send('Baraka ga 500 ming naqd');
    await t.press('🔎 Market nomini yozish');
    await t.send("Farg'ona - 8810 300 ming click", 5);
    expect(t.ctx.cashierDrafts.rows.size).toBe(2);
    const parses = t.calls('/finance/cash-assistant/parse');
    expect(parses).toHaveLength(2);
  });

  it('⭐ bir xabarda 2 amal (har qatorda summa) — 2 alohida karta, har biri xabarga javob', async () => {
    const t = setup();
    await t.ctx.router.dispatch(
      'elchi',
      textUpdate("Farg'ona - 8810 500 ming\nAndijon - Alion 300 ming", {
        chatId: CHAT,
        updateId: 9,
        messageId: 77,
      }),
    );
    await t.ctx.cashierService?.idle();
    expect(t.ctx.cashierDrafts.rows.size).toBe(2);
    const texts = t
      .calls('/finance/cash-assistant/parse')
      .map(([, , , body]) => (body as FormData).get('text') as string);
    expect(texts.sort()).toEqual([
      'Andijon - Alion 300 ming',
      "Farg'ona - 8810 500 ming",
    ]);
    const working = t.ctx.outbox.send.mock.calls
      .map(([m]) => m as { text?: string; reply_to_message_id?: number })
      .filter((m) => m.text === CASHIER_WORKING_TEXT);
    expect(working).toHaveLength(2);
    expect(working.every((m) => m.reply_to_message_id === 77)).toBe(true);
  });

  it('⭐ server rad etdi (400) — karta qaytadi, server matni; keyingi urinish YANGI kalit bilan', async () => {
    let first = true;
    const t = setup({
      route: (_m, path) => {
        if (path === '/finance/cashbox/spend' && first) {
          first = false;
          return {
            status: 400,
            body: { message: 'Kassada mablag‘ yetarli emas' },
          };
        }
        return undefined;
      },
    });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('✅ Tasdiqlash');
    expect(t.draft().status).toBe('preview');
    expect(t.card().text).toContain('Kassada mablag‘ yetarli emas');
    expect(t.card().buttons['✏️ Tuzatish']).toBeTruthy();
    await t.press('✅ Tasdiqlash');
    const keys = t
      .calls('/finance/cashbox/spend')
      .map((c) => (c[4] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual([`tgc:${t.draft().id}:0`, `tgc:${t.draft().id}:1`]);
    expect(t.draft().status).toBe('done');
  });

  it('⭐ natija noma’lum (timeout) — tuzatish YOPIQ, «🔁 Qayta yuborish» AYNI kalit bilan', async () => {
    let first = true;
    const t = setup({
      route: (_m, path) => {
        if (path === '/finance/cashbox/spend' && first) {
          first = false;
          throw new Error('The operation was aborted due to timeout');
        }
        return undefined;
      },
    });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('✅ Tasdiqlash');
    const locked = t.card();
    expect(locked.text).toContain(CASHIER_UNKNOWN_TEXT.slice(0, 30));
    expect(Object.keys(locked.buttons)).toEqual([
      '🔁 Qayta yuborish',
      '❌ Yopish',
    ]);
    await t.press('🔁 Qayta yuborish');
    const keys = t
      .calls('/finance/cashbox/spend')
      .map((c) => (c[4] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual([`tgc:${t.draft().id}:0`, `tgc:${t.draft().id}:0`]);
    expect(t.draft().status).toBe('done');
  });

  it('✏️ summa yozib tuzatiladi («1,5 mln») — yangi karta pastda, shu summa yuboriladi', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('✏️ Tuzatish');
    await t.press('💰 Summa');
    expect(sentTexts(t.ctx).at(-1)).toContain('Summani yozing');
    await t.send('1,5 mln', 5);
    // Kiritish — yangi qoralama EMAS.
    expect(t.ctx.cashierDrafts.rows.size).toBe(1);
    expect(t.card().text).toContain('1 500 000');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/spend')[0][3]).toMatchObject({
      amount: 1_500_000,
    });
  });

  it('noto‘g‘ri summa — qayta so‘raladi, kutish davom etadi', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('✏️ Tuzatish');
    await t.press('💰 Summa');
    await t.send('ko‘proq', 5);
    expect(sentTexts(t.ctx).at(-1)).toContain('Summani tushunmadim');
    await t.send('700 ming', 6);
    expect(t.card().text).toContain('700 000');
  });

  it('❌ Bekor — kassaga hech narsa yozilmaydi', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('❌ Bekor');
    expect(t.draft().status).toBe('cancelled');
    expect(t.calls('/finance/cashbox/')).toHaveLength(0);
  });

  it('⭐ katta summa (≥ BOT_CASHIER_ALERT_AMOUNT) — superadminga xabar', async () => {
    const t = setup({ env: { BOT_CASHIER_ALERT_AMOUNT: '1000000' } });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('✅ Tasdiqlash');
    expect(t.inbox.dispatch).toHaveBeenCalledTimes(1);
    const alert = (
      t.inbox.dispatch.mock.calls as unknown as Array<[Record<string, any>]>
    )[0][0];
    expect(alert.body).toContain('katta summa');
    expect(alert.data).toMatchObject({
      amount: 2_000_000,
      operation: 'expense',
    });
  });

  it('⭐ chek rasmi + kartali xarajat (chek majburiy) — avval POST /finance/receipts, keyin spend receipt_id bilan', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card', card_id: '11' },
        receipt_settings: {
          manual_expense: { photo_required: true },
          hq_transfer: { photo_required: false },
        },
      },
      route: (_m, path) =>
        path === '/finance/receipts'
          ? { status: 201, body: { data: { receipt_id: '501' } } }
          : undefined,
    });
    await t.ctx.router.dispatch('elchi', {
      update_id: 9,
      message: {
        message_id: 3,
        chat: { id: CHAT, type: 'private' },
        from: { id: CHAT },
        caption: 'Baraka MChJ ijara kartadan',
        photo: [
          {
            file_id: 'ph1',
            file_unique_id: 'u1',
            width: 800,
            height: 600,
            file_size: 90_000,
          },
        ],
      },
    });
    await t.ctx.cashierService!.idle();
    const form = t.calls('/finance/cash-assistant/parse')[0][3] as FormData;
    expect(form.get('text')).toBe('Baraka MChJ ijara kartadan');
    expect(form.get('photo')).toBeTruthy();
    await t.press('✅ Tasdiqlash');
    const receipt = t.calls('/finance/receipts')[0][3] as FormData;
    expect(receipt.get('kind')).toBe('manual_expense');
    expect(t.calls('/finance/cashbox/spend')[0][3]).toMatchObject({
      type: 'click',
      card_id: '11',
      receipt_id: '501',
    });
    expect(t.draft().receipt_id).toBe('501');
  });

  it('chek majburiy, rasm yo‘q (faqat matn) — ✅ chiqmaydi, «chek rasmi» yetishmaydi', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card', card_id: '11' },
        receipt_settings: {
          manual_expense: { photo_required: true },
          hq_transfer: { photo_required: false },
        },
      },
    });
    await t.send('Baraka MChJ ga ijara 2 mln kartadan');
    expect(t.card().buttons['✅ Tasdiqlash']).toBeUndefined();
    expect(t.card().text).toContain('chek rasmi');
  });

  it('⭐ AI xatosi — «🔁 Qayta urinish» (qayta tahlil, yangi qoralama emas)', async () => {
    let fail = true;
    const t = setup({
      route: (_m, path) => {
        if (path === '/finance/cash-assistant/parse' && fail) {
          fail = false;
          throw new Error('network');
        }
        return undefined;
      },
    });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    expect(t.draft().status).toBe('failed');
    await t.press('🔁 Qayta urinish');
    await t.ctx.cashierService!.idle();
    expect(t.ctx.cashierDrafts.rows.size).toBe(1);
    expect(t.draft().status).toBe('preview');
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(2);
  });

  it('token yoqilmagan (403) — aniq matn, qayta urinish tugmasi yo‘q', async () => {
    const t = setup({
      route: (_m, path) =>
        path === '/finance/cash-assistant/parse'
          ? { status: 403, body: { message: 'Forbidden' } }
          : undefined,
    });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    expect(t.card().text).toContain('yoqilmagan');
    expect(t.card().buttons['🔁 Qayta urinish']).toBeUndefined();
  });
});

describe('Bot kassir — maosh kategoriyasi (xarajat qilib yozilmaydi)', () => {
  const categories = [
    { id: '3', name: 'Ijara', ledger_category: 'rent' },
    { id: '4', name: 'Kommunal', ledger_category: 'utilities' },
    { id: '5', name: 'Xodimlar oyligi', ledger_category: 'salary' },
  ];

  it('⭐ AI «oylik» ni maosh kategoriyasiga qo‘ysa — ✅ yo‘q, karta «Maosh / avans» ni aytadi; ro‘yxatda maosh yo‘q', async () => {
    const t = setup({
      parse: {
        proposal: {
          category_id: '5',
          amount: 3_000_000,
          counterparty_name: 'Alisher',
          comment: 'oylik',
        },
        categories,
      },
    });
    await t.send('Alisherga oylik 3 mln naqd');
    const preview = t.card();
    expect(preview.text).toContain('«💼 Maosh / avans» ni tanlang');
    expect(preview.buttons['✅ Tasdiqlash']).toBeUndefined();
    await t.press('🗂 Kategoriyani tanlash');
    const picker = t.card();
    expect(Object.keys(picker.buttons)).toEqual(
      expect.arrayContaining(['Ijara', 'Kommunal']),
    );
    expect(picker.buttons['Xodimlar oyligi']).toBeUndefined();
    expect(picker.text).toContain('(1/1)');
    expect(t.calls('/finance/cashbox/')).toHaveLength(0);
  });

  it('⭐ boshqa kategoriya tanlansa — oddiy xarajat sifatida yoziladi', async () => {
    const t = setup({
      parse: { proposal: { category_id: '5' }, categories },
    });
    await t.send('Baraka MChJ ga 2 mln naqd');
    await t.press('🗂 Kategoriyani tanlash');
    await t.press('Kommunal');
    expect(t.card().text).not.toContain('Maosh xarajat qilib yozilmaydi');
    await t.press('✅ Tasdiqlash');
    const [call] = t.calls('/finance/cashbox/spend');
    expect(call[3]).toMatchObject({ expense_category_id: '4' });
  });

  it('⭐ qoralama baribir maoshga qaragan (eski ✅ tugmasi) — tasdiqdan OLDIN aniq matn, pul endpointi chaqirilmaydi', async () => {
    const t = setup({ parse: { categories } });
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    expect(t.card().buttons['✅ Tasdiqlash']).toBeTruthy();
    const confirmData = t.card().buttons['✅ Tasdiqlash'];
    (t.draft().proposal as { category_id: string }).category_id = '5';
    await t.ctx.router.dispatch(
      'elchi',
      callbackUpdate(confirmData, { chatId: CHAT }),
    );
    const after = t.card();
    expect(after.text).toContain('Maosh xarajat qilib yozilmaydi');
    expect(after.text.split('Maosh xarajat qilib yozilmaydi')).toHaveLength(2);
    expect(after.buttons['✅ Tasdiqlash']).toBeUndefined();
    expect(after.buttons['🗂 Boshqa kategoriya']).toBeTruthy();
    expect(t.draft().status).toBe('preview');
    expect(t.calls('/finance/cashbox/')).toHaveLength(0);
  });

  it('server maosh sababi bilan rad etsa (belgisiz eski ro‘yxat) — server matni o‘rniga aniq yo‘l-yo‘riq', async () => {
    // Belgisiz ro'yxat (deploydan oldingi qoralama) — bot bilmaydi, server rad etadi.
    const t = setup({
      route: (_m, path) =>
        path === '/finance/cashbox/spend'
          ? { status: 400, body: { message: SALARY_VIA_PAYOUT_MESSAGE } }
          : undefined,
    });
    await t.send('Alisherga oylik 2 mln naqd');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(1);
    const text = t.card().text;
    expect(text).toContain('«💼 Maosh / avans» ni tanlang');
    expect(text).not.toContain('tuzatib qayta tasdiqlang');
    expect(t.draft().status).toBe('preview');
  });
});

describe('Bot kassir — rangli karta va bo‘shliqlar (ega 2026-12-17)', () => {
  const photoUpdate = (
    updateId: number,
    extra: Record<string, unknown> = {},
  ) => ({
    update_id: updateId,
    message: {
      message_id: 10 + updateId,
      chat: { id: CHAT, type: 'private' },
      from: { id: CHAT },
      photo: [
        {
          file_id: `ph${updateId}`,
          file_unique_id: `u${updateId}`,
          width: 800,
          height: 600,
          file_size: 90_000,
        },
      ],
      ...extra,
    },
  });

  it('⭐ tasdiq — alohida qatorda, yashil va AYNAN amal bilan; Bekor — qizil', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    const preview = t.card();
    expect(preview.text.split('\n')[0]).toBe('🟥🟥🟥 <b>Xarajat</b>');
    expect(preview.confirmText).toBe('✅ Xarajat yozish: 2 000 000 naqd');
    expect(preview.rows.at(-2)).toEqual([preview.confirmText]);
    expect(preview.rows.at(-1)).toEqual(['✏️ Tuzatish', '❌ Bekor']);
    expect(preview.styles[preview.confirmText!]).toBe('success');
    expect(preview.styles['❌ Bekor']).toBe('danger');
    expect(preview.styles['✏️ Tuzatish']).toBe('');
  });

  it('⭐ bekor qilingan karta — kulrang sarlavha, summa chizilgan', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('❌ Bekor');
    const text = t.card().text;
    expect(text).toContain('⬜⬜⬜ <b>Xarajat</b> — bekor qilindi');
    expect(text).toContain("<s>2 000 000 so'm</s>");
    expect(t.calls('/finance/cashbox/')).toHaveLength(0);
  });

  it('⭐ xabar tahrirlansa — «karta eski matn bo‘yicha»; yozilgandan keyin — «tahrir hisobga olinmaydi»', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    const confirmData = t.card().buttons['✅ Tasdiqlash'];
    const before = sentTexts(t.ctx).length;
    await t.ctx.router.dispatch(
      'elchi',
      editedUpdate('Baraka MChJ ga ijara 3 mln naqd', { chatId: CHAT }),
    );
    expect(sentTexts(t.ctx).slice(before)).toEqual([CASHIER_EDIT_OPEN_TEXT]);
    // Karta va qoralama o'zgarmagan — AI qayta chaqirilmaydi.
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(1);
    expect(t.draft().proposal.typed_amount).toBe(2_000_000);

    await t.ctx.router.dispatch(
      'elchi',
      callbackUpdate(confirmData, { chatId: CHAT }),
    );
    await t.ctx.router.dispatch(
      'elchi',
      editedUpdate('Baraka MChJ ga ijara 3 mln naqd', { chatId: CHAT }),
    );
    expect(sentTexts(t.ctx).at(-1)).toBe(CASHIER_EDIT_DONE_TEXT);
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(1);
  });

  it('bekor qilingan karta xabari tahrirlansa — «yangi xabar qilib yuboring»', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    await t.press('❌ Bekor');
    await t.ctx.router.dispatch(
      'elchi',
      editedUpdate('Baraka MChJ ga ijara 3 mln naqd', { chatId: CHAT }),
    );
    expect(sentTexts(t.ctx).at(-1)).toBe(CASHIER_EDIT_CLOSED_TEXT);
  });

  it('kassirga aloqasiz tahrir va guruhdagi tahrir — jim', async () => {
    const t = setup();
    await t.send('Baraka MChJ ga ijara 2 mln naqd');
    const before = sentTexts(t.ctx).length;
    await t.ctx.router.dispatch(
      'elchi',
      editedUpdate('salom', { chatId: CHAT, messageId: 99 }),
    );
    expect(
      await t.ctx.router.dispatch(
        'elchi',
        editedUpdate('2 mln', { chatId: -100500, chatType: 'supergroup' }),
      ),
    ).toBe('ignored');
    expect(sentTexts(t.ctx).length).toBe(before);
  });

  it('⭐ albomdagi izohsiz rasm — tahlil qilinadi, kartada «kim / summani tekshiring»', async () => {
    const t = setup();
    await t.ctx.router.dispatch(
      'elchi',
      photoUpdate(31, { media_group_id: 'g1' }),
    );
    await t.ctx.cashierService!.idle();
    expect(t.draft().input.album).toBe(true);
    const form = t.calls('/finance/cash-assistant/parse')[0][3] as FormData;
    expect(form.get('photo')).toBeTruthy();
    expect(form.get('text')).toBeNull();
    expect(t.card().text).toContain('Albomdagi rasm');
  });

  it('izohli rasm (albom bo‘lsa ham) — eslatma yo‘q', async () => {
    const t = setup();
    await t.ctx.router.dispatch(
      'elchi',
      photoUpdate(32, {
        media_group_id: 'g1',
        caption: 'Baraka MChJ ijara naqd',
      }),
    );
    await t.ctx.cashierService!.idle();
    expect(t.draft().input.album).toBeUndefined();
    expect(t.card().text).not.toContain('Albomdagi rasm');
  });

  it('⭐ summasiz xabar («eBaazarga pul berdim») — AI chaqiriladi, karta summani so‘raydi', async () => {
    const t = setup({
      parse: {
        proposal: {
          operation: 'market_payment',
          amount: null,
          category_id: null,
          counterparty_name: 'eBaazar',
        },
      },
    });
    await t.send('eBaazarga pul berdim');
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(1);
    const preview = t.card();
    expect(preview.text.split('\n')[0]).toBe("🟧🟧🟧 <b>Marketga to'lov</b>");
    expect(preview.text).toContain('yozilmagan');
    expect(preview.confirmText).toBeNull();
  });

  it.each([
    ['Эбазарга ўн беш минг бердим', true],
    ['eBaazarga o‘n besh mingni berdim', true],
    ['eBaazarga pul berdim', true],
    ['Rizodan pul oldim', true],
    ['ярим миллион бердим', true],
    // (2026-12-18) ovoz matni variantlari
    ['Baraka meh jegai jaraujun iki milyon soma nak verdim', true],
    ['ijara uchun ikki milyon', true],
    ['besh yuz so‘m', true],
    ['икки миллион сўм', true],
    ['Salom', false],
    ['Qandaysiz?', false],
    ['uyda qoldim', false],
  ])('looksLikeCash(«%s») = %s', (text, expected) => {
    expect(looksLikeCash(text)).toBe(expected);
  });
});

describe('Bot kassir — PDF chek (ega 2026-12-18)', () => {
  const docUpdate = (
    updateId: number,
    document: Record<string, unknown>,
    caption?: string,
  ) => ({
    update_id: updateId,
    message: {
      message_id: 40 + updateId,
      chat: { id: CHAT, type: 'private' },
      from: { id: CHAT },
      ...(caption ? { caption } : {}),
      document: { file_id: `doc${updateId}`, file_size: 120_000, ...document },
    },
  });

  it('⭐ PDF hujjat — tahlilga `receipt.pdf` (application/pdf); chek majburiy bo‘lsa shu PDF biriktiriladi', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card', card_id: '11' },
        receipt_settings: {
          manual_expense: { photo_required: true },
          hq_transfer: { photo_required: false },
        },
      },
      route: (_m, path) =>
        path === '/finance/receipts'
          ? { status: 201, body: { data: { receipt_id: '601' } } }
          : undefined,
    });
    await t.ctx.router.dispatch(
      'elchi',
      docUpdate(
        41,
        { mime_type: 'application/pdf', file_name: 'Click_chek.pdf' },
        'Baraka MChJ ijara kartadan',
      ),
    );
    await t.ctx.cashierService!.idle();
    expect(t.draft().input.file).toEqual({
      file_id: 'doc41',
      mime: 'application/pdf',
    });
    const form = t.calls('/finance/cash-assistant/parse')[0][3] as FormData;
    const sent = form.get('photo') as File;
    expect(sent.type).toBe('application/pdf');
    expect(sent.name).toBe('receipt.pdf');
    expect(t.card().text).toContain(
      'PDF chek (1-sahifasi rasm qilib) kassa amaliga biriktiriladi',
    );
    await t.press('✅ Tasdiqlash');
    const receipt = t.calls('/finance/receipts')[0][3] as FormData;
    expect((receipt.get('photo') as File).type).toBe('application/pdf');
    expect(t.calls('/finance/cashbox/spend')[0][3]).toMatchObject({
      receipt_id: '601',
    });
  });

  it('turisiz, lekin `.pdf` nomli hujjat — PDF; boshqa fayl (zip) — «SURAT yoki PDF» yo‘naltiruvi', async () => {
    const t = setup();
    await t.ctx.router.dispatch(
      'elchi',
      docUpdate(42, { file_name: 'chek.PDF' }, 'Baraka MChJ ijara kartadan'),
    );
    await t.ctx.cashierService!.idle();
    expect(t.draft().input.file.mime).toBe('application/pdf');

    const before = t.calls('/finance/cash-assistant/parse').length;
    await t.ctx.router.dispatch(
      'elchi',
      docUpdate(43, { mime_type: 'application/zip', file_name: 'a.zip' }),
    );
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(before);
    expect(sentTexts(t.ctx).at(-1)).toContain('SURAT yoki PDF');
  });

  it('⭐ (2026-12-18 staging sinovi) 6,1 MB PDF — hajmi aytiladi, AI chaqirilmaydi', async () => {
    const t = setup();
    await t.ctx.router.dispatch(
      'elchi',
      docUpdate(
        44,
        {
          mime_type: 'application/pdf',
          file_name: 'katta.pdf',
          file_size: 6_422_497,
        },
        'Ofis ijarasi',
      ),
    );
    await t.ctx.cashierService!.idle();
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
    expect(sentTexts(t.ctx).at(-1)).toBe(cashierFileTooBigText(6_422_497));
    expect(sentTexts(t.ctx).at(-1)).toContain('Fayl hajmi 6,1 MB');
    expect(sentTexts(t.ctx).at(-1)).toContain('5 MB gacha');
  });

  it('⭐ (2026-12-18 staging sinovi) «Tuzatish» menyusida ham «PDF chek» yozuvi qoladi', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card', card_id: '11' },
        receipt_settings: {
          manual_expense: { photo_required: true },
          hq_transfer: { photo_required: false },
        },
      },
    });
    await t.ctx.router.dispatch(
      'elchi',
      docUpdate(
        45,
        { mime_type: 'application/pdf', file_name: 'chek.pdf' },
        'Baraka MChJ ijara kartadan',
      ),
    );
    await t.ctx.cashierService!.idle();
    await t.press('✏️ Tuzatish');
    expect(t.card().text).toContain('Nimani tuzatamiz?');
    expect(t.card().text).toContain(
      'PDF chek (1-sahifasi rasm qilib) kassa amaliga biriktiriladi',
    );
    expect(t.card().text).not.toContain('Chek rasmi kassa amaliga');
  });
});

describe('Bot kassir — ovozli buyruq (ega 2026-12-18)', () => {
  const HEARD = 'Baraka MChJ ga ijara ikki million naqd';
  const voiceUpdate = (
    updateId: number,
    voice: Record<string, unknown> = {},
    kind: 'voice' | 'audio' = 'voice',
  ) => ({
    update_id: updateId,
    message: {
      message_id: 60 + updateId,
      chat: { id: CHAT, type: 'private' },
      from: { id: CHAT },
      [kind]: {
        file_id: `voice${updateId}`,
        duration: 4,
        mime_type: 'audio/ogg',
        file_size: 20_000,
        ...voice,
      },
    },
  });
  const heard = (data: Record<string, unknown>): Route => {
    return (_m, path) =>
      path === '/finance/cash-assistant/transcribe'
        ? { status: 200, body: { data } }
        : undefined;
  };

  it('⭐ ovoz → «🎙 tinglayapman» → matn → oddiy tahlil → karta «Eshitildi» → ✅ kassaga', async () => {
    const t = setup({
      route: heard({ text: HEARD, language: 'uzb', duration_seconds: 4 }),
    });
    await t.ctx.router.dispatch('elchi', voiceUpdate(81));
    await t.ctx.cashierService!.idle();
    expect(sentTexts(t.ctx)[0]).toBe(CASHIER_VOICE_WORKING_TEXT);
    // Ovoz gateway'ga multipart `audio` bo'lib ketadi.
    const [[, , , form]] = t.calls('/finance/cash-assistant/transcribe') as [
      [string, string, string, FormData],
    ];
    const audio = form.get('audio') as File;
    expect(audio.type).toBe('audio/ogg');
    expect(audio.size).toBeGreaterThan(0);
    // Tahlilga eshitilgan MATN beriladi (rasm yo'q).
    const parse = t.calls('/finance/cash-assistant/parse')[0][3] as FormData;
    expect(parse.get('text')).toBe(HEARD);
    expect(parse.get('photo')).toBeNull();
    expect(t.draft().input).toMatchObject({ text: HEARD, transcript: HEARD });
    expect(t.card().text).toContain(`🎙 <i>Eshitildi:</i> «${HEARD}»`);
    expect(t.card().text).toContain('2 000 000');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(1);
  });

  it('«Tuzatish» menyusida ham eshitilgan matn ko‘rinadi', async () => {
    const t = setup({ route: heard({ text: HEARD }) });
    await t.ctx.router.dispatch('elchi', voiceUpdate(82));
    await t.ctx.cashierService!.idle();
    await t.press('✏️ Tuzatish');
    expect(t.card().text).toContain('Nimani tuzatamiz?');
    expect(t.card().text).toContain('🎙 <i>Eshitildi:</i>');
  });

  it('⭐ tahlil yiqilsa — «🔁 Qayta urinish» ovozni QAYTA matnga aylantirmaydi', async () => {
    let parses = 0;
    const t = setup({
      route: (_m, path) => {
        if (path === '/finance/cash-assistant/transcribe') {
          return { status: 200, body: { data: { text: HEARD } } };
        }
        if (path === '/finance/cash-assistant/parse' && parses++ === 0) {
          return { status: 503, body: { message: 'band' } };
        }
        return undefined;
      },
    });
    await t.ctx.router.dispatch('elchi', voiceUpdate(83));
    await t.ctx.cashierService!.idle();
    expect(t.draft().status).toBe('failed');
    await t.press('🔁 Qayta urinish');
    await t.ctx.cashierService!.idle();
    expect(t.calls('/finance/cash-assistant/transcribe')).toHaveLength(1);
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(2);
    expect(t.card().text).toContain('🎙 <i>Eshitildi:</i>');
  });

  it('kalit yo‘q (disabled) — «ovozli buyruq yoqilmagan», tahlil yo‘q', async () => {
    const t = setup({ route: heard({ text: null, error: 'disabled' }) });
    await t.ctx.router.dispatch('elchi', voiceUpdate(84));
    await t.ctx.cashierService!.idle();
    expect(t.card().text).toBe(CASHIER_VOICE_DISABLED_TEXT);
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
    expect(t.draft().status).toBe('cancelled');
  });

  it('gap eshitilmadi — aniq javob, tahlil yo‘q', async () => {
    const t = setup({ route: heard({ text: '' }) });
    await t.ctx.router.dispatch('elchi', voiceUpdate(85));
    await t.ctx.cashierService!.idle();
    expect(t.card().text).toBe(CASHIER_VOICE_EMPTY_TEXT);
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
  });

  it('kassaga aloqasiz gap — eshitilgani ko‘rsatiladi, Claude chaqirilmaydi', async () => {
    const t = setup({ route: heard({ text: 'Salom, qalaysiz?' }) });
    await t.ctx.router.dispatch('elchi', voiceUpdate(86));
    await t.ctx.cashierService!.idle();
    expect(t.card().text).toBe(
      `🎙 Eshitildi: «Salom, qalaysiz?»\n\n${CASHIER_VOICE_NOT_CASH_TEXT}`,
    );
    expect(t.calls('/finance/cash-assistant/parse')).toHaveLength(0);
  });

  it('60 soniyadan uzun — qisqa aytish so‘raladi, hech narsa chaqirilmaydi', async () => {
    const t = setup();
    await t.ctx.router.dispatch('elchi', voiceUpdate(87, { duration: 75 }));
    await t.ctx.cashierService!.idle();
    expect(sentTexts(t.ctx).at(-1)).toBe(CASHIER_VOICE_TOO_LONG_TEXT);
    expect(t.calls('/finance/cash-assistant/transcribe')).toHaveLength(0);
  });

  it('audio fayl (m4a) ham qabul qilinadi', async () => {
    const t = setup({ route: heard({ text: HEARD }) });
    await t.ctx.router.dispatch(
      'elchi',
      voiceUpdate(
        88,
        { mime_type: 'audio/x-m4a', file_name: 'a.m4a' },
        'audio',
      ),
    );
    await t.ctx.cashierService!.idle();
    const form = t.calls(
      '/finance/cash-assistant/transcribe',
    )[0][3] as FormData;
    expect((form.get('audio') as File).type).toBe('audio/x-m4a');
  });

  it('kassir yoqilmagan admin ovozi — sababi aytiladi; boshqa rol — jim', async () => {
    const t = setup({ actor: adminActor(String(CHAT), { enabled: false }) });
    await t.ctx.router.dispatch('elchi', voiceUpdate(89));
    await t.ctx.cashierService!.idle();
    expect(sentTexts(t.ctx)).toEqual([CASHIER_NOT_ENABLED_TEXT]);
    expect(t.calls('/finance/cash-assistant/transcribe')).toHaveLength(0);

    const manager = setup({
      actor: adminActor(String(CHAT), { role: 'manager', enabled: false }),
    });
    await manager.ctx.router.dispatch('elchi', voiceUpdate(90));
    expect(sentTexts(manager.ctx)).toEqual([]);
  });
});

describe('Bot kassir — davom xabari ochiq kartani tuzatadi (ega 2026-12-18)', () => {
  /** Birlashgan matnda «Tuzatish: … Barakashop» — market to'lovi. */
  const followUpRoute: Route = (_m, path, body) => {
    if (path !== '/finance/cash-assistant/parse') return undefined;
    const text = String((body as FormData).get('text') ?? '');
    if (!/Barakashop|Baraka shop/i.test(text)) return undefined;
    const merged = text.includes('Tuzatish:');
    return {
      status: 200,
      body: {
        data: parseData({
          proposal: {
            operation: 'market_payment',
            amount: merged ? 2_230_000 : null,
            method: merged ? 'cash' : null,
            category_id: null,
            counterparty_name: 'Barakashop',
          },
          candidates: [
            { type: 'market', id: '77', name: 'Barakashop', balance: 0 },
          ],
        }),
      },
    };
  };
  const FIRST = 'Baraka MChJga 2 230 000 naqd berdim';
  const parseTexts = (t: ReturnType<typeof setup>) =>
    t
      .calls('/finance/cash-assistant/parse')
      .map(([, , , form]) => String((form as FormData).get('text')));
  const rows = (t: ReturnType<typeof setup>) => [
    ...t.ctx.cashierDrafts.rows.values(),
  ];

  it('⭐ summasiz «Barakashopga berdim» — oldingi karta yopiladi, yangi karta summasi bilan', async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    expect(rows(t)[0].status).toBe('preview');
    await t.send('Barakashopga berdim', 2);
    expect(parseTexts(t)).toEqual([
      FIRST,
      `${FIRST}\nTuzatish: Barakashopga berdim`,
    ]);
    const [first, second] = rows(t);
    expect(first.status).toBe('cancelled');
    expect(first.result).toMatchObject({ merged_into: second.id });
    expect(second.status).toBe('preview');
    expect(second.input.follow_up).toMatchObject({ of: first.id, text: FIRST });
    const edits = t.ctx.transport.editMessage.mock.calls.map(
      (call) => ((call as unknown[])[2] as { text: string }).text,
    );
    expect(edits.some((text) => text.includes(CASHIER_MERGED_TEXT))).toBe(true);
    expect(t.card().text).toContain(
      `↪️ <i>Oldingi xabar bilan birga:</i> «${FIRST}»`,
    );
    expect(t.card().text).toContain('2 230 000');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/payment/market')).toHaveLength(1);
  });

  it('⭐ karta tugma bilan tanlangan, keyin tuzatish xabari — karta yo`qolmaydi', async () => {
    const t = setup({ parse: { proposal: { method: 'card' } } });
    await t.send('ijara 2 mln kartadan', 1);
    await t.press('💳 Uzcard *5678');
    await t.send('dekabr ijarasi uchun berdim', 2);
    expect(rows(t)[1].input.follow_up).toMatchObject({ of: rows(t)[0].id });
    expect(t.card().text).toContain('Uzcard (*5678)');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(1);
    expect(t.calls('/finance/cashbox/spend')[0][3]).toMatchObject({
      card_id: '12',
    });
  });

  /** Admin xabari — kartaga / eski xabarga javob (reply). */
  const replyTo = async (
    t: ReturnType<typeof setup>,
    text: string,
    updateId: number,
    messageId: number,
  ) => {
    await t.ctx.router.dispatch('elchi', {
      update_id: updateId,
      message: {
        message_id: 900 + updateId,
        chat: { id: CHAT, type: 'private' },
        from: { id: CHAT },
        text,
        reply_to_message: { message_id: messageId },
      },
    });
    await t.ctx.cashierService!.idle();
  };

  it('⭐ «yo`q, 3 mln edi» — summali bo`lsa ham shu kartaga tuzatish', async () => {
    const t = setup();
    await t.send('ijara 2 mln naqd berdim', 1);
    await t.send("yo'q, 3 mln edi", 2);
    expect(parseTexts(t)[1]).toBe(
      "ijara 2 mln naqd berdim\nTuzatish: yo'q, 3 mln edi",
    );
    expect(rows(t).map((r) => r.status)).toEqual(['cancelled', 'preview']);
  });

  it('⭐ «yo`q, Barakashopga» — pul so`zisiz ham (karta ochiq bo`lsa)', async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    await t.send("yo'q, Barakashopga", 2);
    expect(parseTexts(t)[1]).toBe(`${FIRST}\nTuzatish: yo'q, Barakashopga`);
    expect(rows(t)[0].status).toBe('cancelled');
  });

  it('«yo`q, rahmat» yoki karta yo`q — AI chaqirilmaydi', async () => {
    const t = setup({ route: followUpRoute });
    await t.send("yo'q, Barakashopga", 1);
    await t.send(FIRST, 2);
    await t.send("yo'q, kerak emas", 3);
    expect(parseTexts(t)).toEqual([FIRST]);
  });

  it('⭐ oldingi amal yozib bo`lingan — «yo`q, 3 mln edi» yangi amal ochmaydi', async () => {
    const t = setup();
    await t.send('ijara 2 mln naqd berdim', 1);
    await t.press('✅ Tasdiqlash');
    expect(rows(t)[0].status).toBe('done');
    await t.send("yo'q, 3 mln edi", 2);
    expect(parseTexts(t)).toHaveLength(1);
    expect(rows(t)[1].status).toBe('cancelled');
    expect(t.card().text).toContain(CASHIER_CORRECT_DONE_TEXT);
  });

  it('⭐ ikkita ochiq karta — javob (reply) qilingani tuzatiladi, boshqasi qoladi', async () => {
    const t = setup();
    await t.send('ijara 2 mln naqd berdim', 1);
    await t.send('Kommunal 95 ming naqd', 2);
    const first = rows(t)[0];
    await replyTo(t, '3 mln', 3, Number(first.message_id));
    expect(parseTexts(t)[2]).toBe('ijara 2 mln naqd berdim\nTuzatish: 3 mln');
    expect(rows(t).map((r) => r.status)).toEqual([
      'cancelled',
      'preview',
      'preview',
    ]);
  });

  it('ikkita ochiq karta va «yo`q, …» — qaysi biri ekani so`raladi', async () => {
    const t = setup();
    await t.send('ijara 2 mln naqd berdim', 1);
    await t.send('Kommunal 95 ming naqd', 2);
    await t.send("yo'q, 3 mln edi", 3);
    expect(parseTexts(t)).toHaveLength(2);
    expect(t.card().text).toContain(CASHIER_CORRECT_MANY_TEXT);
    expect(rows(t).map((r) => r.status)).toEqual([
      'preview',
      'preview',
      'cancelled',
    ]);
  });

  it('yozilgan kartaga javob: to`liq yangi amal — yangi karta; «Barakashopga» — tushuntirish', async () => {
    const t = setup({ route: followUpRoute });
    await t.send('ijara 2 mln naqd berdim', 1);
    await t.press('✅ Tasdiqlash');
    const card = Number(rows(t)[0].message_id);
    await replyTo(t, 'Kommunal 95 ming naqd', 2, card);
    expect(parseTexts(t)[1]).toBe('Kommunal 95 ming naqd');
    await replyTo(t, 'Barakashopga', 3, card);
    expect(parseTexts(t)).toHaveLength(2);
    expect(t.card().text).toContain(CASHIER_CORRECT_DONE_TEXT);
  });

  it('ochiq kartaga «rahmat» deb javob — AI chaqirilmaydi, karta qoladi', async () => {
    const t = setup();
    await t.send('ijara 2 mln naqd berdim', 1);
    await replyTo(t, 'rahmat', 2, Number(rows(t)[0].message_id));
    expect(parseTexts(t)).toHaveLength(1);
    expect(rows(t)[0].status).toBe('preview');
  });

  it('javob boshqa xabarga — ochiq karta tegilmaydi, alohida karta', async () => {
    const t = setup();
    await t.send('ijara 2 mln naqd berdim', 1);
    await replyTo(t, 'Kommunal 95 ming naqd', 2, 777);
    expect(parseTexts(t)[1]).toBe('Kommunal 95 ming naqd');
    expect(rows(t)[0].status).toBe('preview');
  });

  it('⭐ ikki xabar ketma-ket tez — ikkinchisi birinchisi o`qilguncha kutadi', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const t = setup({
      route: (m, path, body, opts) => {
        const text = body instanceof FormData ? body.get('text') : null;
        return text === FIRST
          ? (gate.then(() => undefined) as never)
          : followUpRoute(m, path, body, opts);
      },
    });
    t.ctx.cashierService!.previousPollMs = 5;
    const dispatch = (text: string, id: number) =>
      t.ctx.router.dispatch('elchi', {
        update_id: id,
        message: {
          message_id: id,
          chat: { id: CHAT, type: 'private' },
          from: { id: CHAT },
          text,
        },
      });
    await dispatch(FIRST, 1);
    await dispatch('Barakashopga berdim', 2);
    setTimeout(release, 30);
    await t.ctx.cashierService!.idle();
    expect(parseTexts(t)[1]).toBe(`${FIRST}\nTuzatish: Barakashopga berdim`);
    expect(rows(t).map((r) => r.status)).toEqual(['cancelled', 'preview']);
  });

  it('summali yangi xabar — alohida amal (birlashtirilmaydi)', async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    await t.send('Barakashopga 500 ming berdim', 2);
    expect(parseTexts(t)[1]).toBe('Barakashopga 500 ming berdim');
    expect(rows(t).map((r) => r.status)).toEqual(['preview', 'preview']);
  });

  it('ikkita ochiq karta — qaysi biri noma’lum: birlashtirilmaydi', async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    await t.send('Kommunal 95 ming naqd', 2);
    await t.send('Barakashopga berdim', 3);
    expect(parseTexts(t)[2]).toBe('Barakashopga berdim');
    expect(rows(t).map((r) => r.status)).toEqual([
      'preview',
      'preview',
      'preview',
    ]);
  });

  it(`${CASHIER_FOLLOW_UP_WINDOW_MIN} daqiqadan eski karta — birlashtirilmaydi`, async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    rows(t)[0].created_at = new Date(
      Date.now() - (CASHIER_FOLLOW_UP_WINDOW_MIN + 1) * 60_000,
    );
    await t.send('Barakashopga berdim', 2);
    expect(parseTexts(t)[1]).toBe('Barakashopga berdim');
    expect(rows(t)[0].status).toBe('preview');
  });

  it('oldingi karta tasdiqlangan — birlashtirilmaydi (ikki marta yozilmaydi)', async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    await t.press('✅ Tasdiqlash');
    expect(rows(t)[0].status).toBe('done');
    await t.send('Barakashopga berdim', 2);
    expect(parseTexts(t)[1]).toBe('Barakashopga berdim');
    expect(rows(t)[0].status).toBe('done');
  });

  it('yozilgani noma’lum karta (javob kelmagan) — birlashtirilmaydi', async () => {
    const t = setup({ route: followUpRoute });
    await t.send(FIRST, 1);
    rows(t)[0].result = { attempt: 1, unknown: true };
    await t.send('Barakashopga berdim', 2);
    expect(parseTexts(t)[1]).toBe('Barakashopga berdim');
    expect(rows(t)[0].status).toBe('preview');
  });

  it('⭐ ovozli davom xabari ham — matnga aylangach birlashadi', async () => {
    const t = setup({
      route: (m, path, body, opts) =>
        path === '/finance/cash-assistant/transcribe'
          ? { status: 200, body: { data: { text: 'Baraka shopga berdim' } } }
          : followUpRoute(m, path, body, opts),
    });
    await t.send(FIRST, 1);
    await t.ctx.router.dispatch('elchi', {
      update_id: 2,
      message: {
        message_id: 62,
        chat: { id: CHAT, type: 'private' },
        from: { id: CHAT },
        voice: { file_id: 'v2', duration: 2, mime_type: 'audio/ogg' },
      },
    });
    await t.ctx.cashierService!.idle();
    expect(parseTexts(t)[1]).toBe(`${FIRST}\nTuzatish: Baraka shopga berdim`);
    expect(t.card().text).toContain('↪️ <i>Oldingi xabar bilan birga:</i>');
    expect(t.card().text).toContain(
      '🎙 <i>Eshitildi:</i> «Baraka shopga berdim»',
    );
    expect(rows(t)[0].status).toBe('cancelled');
  });

  it('oldingi kartaning cheki yangi kartaga o‘tadi (qayta o‘qiladi va biriktiriladi)', async () => {
    const t = setup({ route: followUpRoute });
    await t.ctx.router.dispatch('elchi', {
      update_id: 1,
      message: {
        message_id: 3,
        chat: { id: CHAT, type: 'private' },
        from: { id: CHAT },
        caption: FIRST,
        photo: [
          {
            file_id: 'ph1',
            file_unique_id: 'u1',
            width: 800,
            height: 600,
            file_size: 90_000,
          },
        ],
      },
    });
    await t.ctx.cashierService!.idle();
    await t.send('Barakashopga berdim', 2);
    const second = rows(t)[1];
    expect(second.input.file).toMatchObject({ file_id: 'ph1' });
    const form = t.calls('/finance/cash-assistant/parse')[1][3] as FormData;
    expect(form.get('photo')).toBeTruthy();
  });
});

describe('Bot kassir — qaysi karta (ega 2026-12-19)', () => {
  const people = [
    {
      id: '11',
      name: 'Asosiy karta',
      last4: '1234',
      bank_name: null,
      is_default: true,
    },
    {
      id: '12',
      name: 'Kamola',
      last4: '5678',
      bank_name: 'Kapitalbank',
      is_default: false,
    },
    {
      id: '13',
      name: 'Kamola',
      last4: '9012',
      bank_name: 'Ipoteka',
      is_default: false,
    },
  ];

  it('⭐ karta aytilmagan: ✅ yo`q, kartalar tugma bo`lib chiqadi; tanlangani yuboriladi', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card' },
        card_match: { card: { reason: 'unnamed', card_ids: [] } },
      },
    });
    await t.send('ijara 2 mln kartadan');
    const preview = t.card();
    expect(preview.buttons['✅ Tasdiqlash']).toBeUndefined();
    expect(preview.text).toContain('❓ qaysi karta? tanlang');
    expect(preview.text).not.toContain('Asosiy karta');
    expect(preview.text).toContain('Karta aytilmadi yoki tanilmadi');
    expect(preview.buttons['💳 Humo HQ *1234 ⭐']).toBeTruthy();
    await t.press('💳 Uzcard *5678');
    expect(t.card().text).toContain('Uzcard (*5678)');
    expect(t.card().text).not.toContain('Karta aytilmadi');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/spend')[0][3]).toMatchObject({
      type: 'click',
      card_id: '12',
    });
  });

  it('⭐ bir nomda ikki karta: ehtimoliylari oldinda, bank nomi bilan ajraladi', async () => {
    const t = setup({
      parse: {
        proposal: { method: 'card' },
        cards: people,
        card_match: { card: { reason: 'ambiguous', card_ids: ['12', '13'] } },
      },
    });
    await t.send('Kamola kartasidan ijara 2 mln');
    expect(t.card().text).toContain('bir nechta karta mos');
    expect(t.card().rows.slice(0, 3)).toEqual([
      ['💳 Kamola *5678 · Kapitalbank'],
      ['💳 Kamola *9012 · Ipoteka'],
      ['💳 Asosiy karta *1234 ⭐'],
    ]);
  });

  it('kartadan kartaga: avval «qaysi kartadan», keyin «qaysi kartaga» (o`sha karta chiqmaydi)', async () => {
    const t = setup({
      parse: {
        proposal: { operation: 'card_transfer', method: null },
        cards: people,
      },
    });
    await t.send('kartadan kartaga 500 ming');
    await t.press('📤 Kamola *5678 · Kapitalbank');
    expect(t.card().rows.slice(0, 2)).toEqual([
      ['📥 Asosiy karta *1234 ⭐'],
      ['📥 Kamola *9012 · Ipoteka'],
    ]);
    await t.press('📥 Asosiy karta *1234 ⭐');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/cards/transfer')[0][3]).toMatchObject({
      from_card_id: '12',
      to_card_id: '11',
    });
  });

  const conflictParse = {
    proposal: {
      operation: 'courier_receive',
      amount: 500_000,
      method: null,
      category_id: null,
      counterparty_name: 'Kamola',
      comment: null,
    },
    cards: people.slice(0, 2),
    candidates: [
      { type: 'courier', id: '31', name: 'Kamola Karimova', balance: 900_000 },
    ],
    name_conflict: {
      name: 'Kamola',
      direction: 'from',
      card_ids: ['12'],
      types: ['courier'],
    },
  };

  it('⭐ «Kamola» ham karta, ham kuryer: avval shu so`raladi; kuryer → kuryerdan qabul', async () => {
    const t = setup({ parse: conflictParse });
    await t.send('Kamoladan 500 ming oldim');
    const preview = t.card();
    expect(preview.text).toContain(
      '«Kamola» nomi kartalaringizda ham, kuryerlar ro',
    );
    expect(preview.rows).toEqual([
      ['💳 «Kamola» kartasi'],
      ['🛵 Kuryer «Kamola»'],
      ['✏️ Tuzatish', '❌ Bekor'],
    ]);
    await t.press('🛵 Kuryer «Kamola»');
    await t.press(METHOD_LABELS.cash);
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/cashbox/payment/courier')[0][3]).toMatchObject({
      courier_id: '31',
      amount: 500_000,
      payment_method: 'cash',
    });
  });

  it('⭐ «Kamola — karta»: amal turi so`raladi, karta va usul tayyor turadi', async () => {
    const t = setup({ parse: conflictParse });
    await t.send('Kamoladan 500 ming oldim');
    await t.press('💳 «Kamola» kartasi');
    await t.press(OPERATION_LABELS.expense);
    expect(t.card().text).toContain('Kamola (*5678)');
    expect(t.card().text).not.toContain('Kimga:');
    expect(t.card().text).toContain('xarajat kategoriyasi');
    expect(t.calls('/finance/cashbox/')).toHaveLength(0);
  });

  it('⭐ natijasi noma`lum (qayta yuborish) karta — yangi savol berilmaydi', async () => {
    let fail = true;
    const t = setup({
      parse: { proposal: { method: 'card' }, cards: [] },
      route: (_m, path) => {
        if (path !== '/finance/cashbox/spend' || !fail) return undefined;
        fail = false;
        throw new Error('timeout');
      },
    });
    await t.send('ijara 2 mln kartadan');
    await t.press('✅ Tasdiqlash');
    // Eski qoralama: kartalar bor, lekin karta tanlanmagan edi.
    (t.draft().parse as Record<string, unknown>).cards = people;
    await t.press('🔁 Qayta yuborish');
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(2);
    expect(t.draft().status).toBe('done');
  });
});

describe('Bot kassir — maosh / avans (ega 2026-12-19)', () => {
  const shaxriyor = {
    type: 'staff',
    id: '71',
    name: 'Shaxriyor',
    balance: 150_000,
  };
  const proposal = {
    operation: 'salary_payment',
    amount: 200_000,
    category_id: null,
    counterparty_name: 'Shaxriyor',
    comment: 'oyligidan',
  };
  const paid: Route = (_m, path) =>
    path === '/finance/salaries/pay'
      ? {
          status: 201,
          body: { data: { balance_after: -50_000, advance: true } },
        }
      : undefined;

  it('⭐ «Shaxriyorga 200 ming oyligidan berdim» → karta → ✅ → POST /finance/salaries/pay, yangi qoldiq', async () => {
    const t = setup({
      parse: { proposal, candidates: [shaxriyor] },
      route: paid,
    });
    await t.send('Shaxriyorga 200 ming sum oyligidan berdim');
    const preview = t.card();
    expect(preview.text.split('\n')[0]).toBe('🟫🟫🟫 <b>Maosh / avans</b>');
    expect(preview.text).toContain("50 000 so'm avans bo'ladi");
    expect(preview.confirmText).toContain('Maosh: Shaxriyor');
    expect(t.calls('/finance/salaries/pay')).toHaveLength(0);
    await t.press('✅ Tasdiqlash');
    const [call] = t.calls('/finance/salaries/pay');
    expect(call[1]).toBe('POST');
    expect(call[3]).toEqual({
      user_id: '71',
      amount: 200_000,
      method: 'cash',
      comment: 'oyligidan · Telegram bot',
    });
    expect(call[4]?.idempotencyKey).toMatch(/^tgc:/);
    expect(t.calls('/finance/cashbox/spend')).toHaveLength(0);
    expect(t.card().text).toContain("Endi: avans olgan 50 000 so'm");
  });

  it('⭐ xarajat deb o`qilsa — Tuzatish → Amal turi → Maosh / avans', async () => {
    const t = setup({
      parse: {
        proposal: { ...proposal, operation: 'expense', category_id: '4' },
        candidates: [shaxriyor],
      },
      route: paid,
    });
    await t.send('Shaxriyorga 200 ming berdim');
    await t.press('✏️ Tuzatish');
    await t.press('🔀 Amal turi');
    await t.press('💼 Maosh / avans');
    expect(t.card().text).toContain('Shaxriyor');
    await t.press('✅ Tasdiqlash');
    expect(t.calls('/finance/salaries/pay')).toHaveLength(1);
  });

  it('gap summasiz yoki raqam bilan — bot kassa amali deb qabul qiladi', () => {
    for (const text of [
      'Shaxriyorga 100 ming avans',
      'shaxriyor avans oldi',
      'Kechki ovqat uchun 100 ming sum magazinga berdim',
    ]) {
      expect([text, looksLikeCash(text)]).toEqual([text, true]);
    }
    expect(looksLikeCash('Salom, oyligim qachon')).toBe(false);
  });
});
