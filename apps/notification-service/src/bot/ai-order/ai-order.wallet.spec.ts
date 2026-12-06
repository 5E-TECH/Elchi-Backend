import { Logger } from '@nestjs/common';
import {
  callbackUpdate,
  makeRouter,
  sentTexts,
  textUpdate,
} from '../testing/bot-kit-spec';
import { COMMAND_ROLE_DENIED_TEXT } from '../handlers/command-gate.handler';
import {
  AI_BALANCE_RETRY_TEXT,
  aiWalletStatusText,
  walletInfoOf,
  walletPreviewLine,
} from './ai-wallet-text';

/**
 * AI HAMYON — bot (ega 2026-12-06): rad xabarlari (balans yo'q, AI o'chiq,
 * kunlik limit), preview ostidagi balans / legacy qatori, «balans yetmadi»
 * dan keyin qoralama qoladi, `/ai` buyrug'i.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const ORDER_TEXT =
  'Ali Valiyev +998901234567 Andijon Asaka, Atir 50ml 2 ta, 150000';
const DRAFT = '11111111-2222-4333-8444-555555555555';

const preview = (index: number) => ({
  index,
  ready: true,
  issues: [],
  customer_name: 'Ali Valiyev',
  phone_number: '+99890123456' + String(index),
  extra_number: null,
  region_id: '3',
  region_name: 'Andijon',
  district_id: '12',
  district_name: 'Asaka',
  address: null,
  items: [
    { name: 'Atir', quantity: 1, product_id: '5', resolved_name: 'Atir' },
  ],
  total_price: 150000,
  where_deliver: 'address',
  comment: null,
  is_replacement: false,
  operator: null,
});

const wallet = (patch: Record<string, unknown> = {}) => ({
  mode: 'prepaid',
  effective_mode: 'prepaid',
  balance_uzs: 3000,
  price_uzs: 300,
  orders_left: 10,
  parses_today: 2,
  parse_limit_today: 30,
  legacy_cutoff_at: null,
  ...patch,
});

type Call = { tg: string; method: string; path: string; body: unknown };

function setup(opts: {
  parse?: unknown;
  confirm?: unknown;
  me?: unknown;
  role?: string;
}) {
  const calls: Call[] = [];
  const gateway = jest.fn(
    (tg: string, method: string, path: string, body: unknown) => {
      calls.push({ tg, method, path, body });
      if (path === '/orders/ai-parse') {
        return Promise.resolve({ status: 200, body: { data: opts.parse } });
      }
      if (path === '/orders/ai-confirm') {
        return Promise.resolve({ status: 200, body: { data: opts.confirm } });
      }
      if (path === '/ai-wallets/me') {
        return Promise.resolve({ status: 200, body: { data: opts.me } });
      }
      return Promise.resolve({ status: 404, body: null });
    },
  );
  const ctx = makeRouter({
    actor: {
      user_id: '40',
      role: opts.role ?? 'market_operator',
      status: 'active',
      market_id: '37',
      region_id: null,
    },
    gateway,
    aiOrder: true,
  });
  return { ctx, calls };
}

const settle = async <T>(ctx: ReturnType<typeof makeRouter>, p: Promise<T>) => {
  const result = await p;
  await ctx.aiService?.idle();
  return result;
};
const send = (ctx: ReturnType<typeof makeRouter>, text: string) =>
  settle(ctx, ctx.router.dispatch('elchi', textUpdate(text, { chatId: 40 })));
const press = (ctx: ReturnType<typeof makeRouter>, data: string) =>
  settle(
    ctx,
    ctx.router.dispatch(
      'elchi',
      callbackUpdate(data, { chatId: 40, fromId: 40 }),
    ),
  );

type Markup = {
  reply_markup?: {
    inline_keyboard: Array<
      Array<{ text: string; callback_data?: string; url?: string }>
    >;
  };
  text?: string;
};
const lastEdit = (ctx: ReturnType<typeof makeRouter>) =>
  (
    ctx.transport.editMessage.mock.calls.at(-1) as unknown as [
      string,
      string,
      Markup,
    ]
  )[2];
const buttons = (m: Markup) => (m.reply_markup?.inline_keyboard ?? []).flat();

describe('AI hamyon — bot', () => {
  it('balans yetmaydi — server matni 💳 bilan, «Qayta urinish» yo‘q, kabinet tugmasi bor', async () => {
    const { ctx } = setup({
      parse: {
        ok: false,
        reason: 'no_balance',
        message:
          'AI balansi yetarli emas (kerak: 300 so‘m, qoldi: 100 so‘m) — balansni to‘ldiring yoki buyurtmani qo‘lda yarating',
        wallet: wallet({ balance_uzs: 100, orders_left: 0 }),
      },
    });
    await send(ctx, ORDER_TEXT);
    const edit = lastEdit(ctx);
    expect(edit.text).toBe(
      '💳 AI balansi yetarli emas (kerak: 300 so‘m, qoldi: 100 so‘m) — balansni to‘ldiring yoki buyurtmani qo‘lda yarating',
    );
    const btns = buttons(edit);
    expect(btns.some((b) => b.text.includes('Qayta urinish'))).toBe(false);
    expect(btns.some((b) => b.text === '🌐 Kabinetda yaratish' && b.url)).toBe(
      true,
    );
    const [draft] = [...ctx.aiDrafts.rows.values()];
    expect(draft.status).toBe('failed');
  });

  it('AI o‘chiq — 🤖; kunlik limit — ⏳', async () => {
    const off = setup({
      parse: {
        ok: false,
        reason: 'market_disabled',
        message: 'Bu market uchun AI yoqilmagan — buyurtmani qo‘lda yarating',
      },
    });
    await send(off.ctx, ORDER_TEXT);
    expect(lastEdit(off.ctx).text).toMatch(/^🤖 Bu market uchun AI yoqilmagan/);
    const limit = setup({
      parse: {
        ok: false,
        reason: 'daily_limit',
        message: 'Bugungi AI tahlil limiti tugadi',
      },
    });
    await send(limit.ctx, ORDER_TEXT);
    expect(lastEdit(limit.ctx).text).toMatch(/^⏳ Bugungi AI tahlil limiti/);
  });

  it('preview ostida balans qatori (prepaid)', async () => {
    const { ctx } = setup({
      parse: {
        ok: true,
        draft_id: DRAFT,
        orders: [preview(0)],
        wallet: wallet(),
      },
    });
    await send(ctx, ORDER_TEXT);
    expect(lastEdit(ctx).text).toContain(
      "💳 AI balans: 3 000 so'm (≈10 ta buyurtma, har biri 300 so'm)",
    );
    const [draft] = [...ctx.aiDrafts.rows.values()];
    expect(draft.input.meta.wallet).toMatchObject({
      balance_uzs: 3000,
    });
  });

  it('legacy — «X dan pullik» ogohlantirishi', async () => {
    const { ctx } = setup({
      parse: {
        ok: true,
        draft_id: DRAFT,
        orders: [preview(0)],
        wallet: wallet({
          mode: 'legacy',
          effective_mode: 'legacy',
          orders_left: null,
          legacy_cutoff_at: '2026-12-31T19:00:00.000Z',
        }),
      },
    });
    await send(ctx, ORDER_TEXT);
    expect(lastEdit(ctx).text).toContain("ℹ️ AI 01.01.2027 dan pullik bo'ladi");
  });

  it('balans yetmadi (ai_balance_insufficient) — qoralama preview’da qoladi, «✅ Yaratish» bor, ko‘rsatma', async () => {
    const { ctx, calls } = setup({
      parse: {
        ok: true,
        draft_id: DRAFT,
        orders: [preview(0), preview(1)],
        wallet: wallet({ balance_uzs: 300, orders_left: 1 }),
      },
      confirm: {
        results: [
          { index: 0, ok: true, order_id: '81' },
          {
            index: 1,
            ok: false,
            code: 'ai_balance_insufficient',
            reason: 'AI balansi yetmadi (kerak: 300 so‘m, qoldi: 0 so‘m)',
          },
        ],
      },
    });
    await send(ctx, ORDER_TEXT);
    const create = buttons(lastEdit(ctx)).find((b) => b.text === '✅ Yaratish');
    await press(ctx, create!.callback_data!);
    expect(calls.filter((c) => c.path === '/orders/ai-confirm')).toHaveLength(
      1,
    );
    const after = lastEdit(ctx);
    expect(after.text).toContain(AI_BALANCE_RETRY_TEXT);
    const [draft] = [...ctx.aiDrafts.rows.values()];
    expect(draft.status).toBe('preview');
    expect(buttons(after).some((b) => b.text === '✅ Yaratish')).toBe(true);
  });

  it('/ai — market operatori o‘z AI hisobini ko‘radi (GET /ai-wallets/me, o‘z JWT)', async () => {
    const { ctx, calls } = setup({
      me: { ...wallet(), debt_limit_uzs: 500000 },
    });
    await ctx.router.dispatch('elchi', textUpdate('/ai', { chatId: 40 }));
    expect(calls.map((c) => [c.tg, c.method, c.path])).toEqual([
      ['40', 'GET', '/ai-wallets/me'],
    ]);
    const text = sentTexts(ctx).at(-1)!;
    expect(text).toContain("Rejim: oldindan to'lov");
    expect(text).toContain("Balans: 3 000 so'm (≈10 ta buyurtma)");
    expect(text).toContain('Bugungi tahlillar: 2 / 30');
  });

  it('/ai — kuryerga emas', async () => {
    const { ctx, calls } = setup({ me: wallet(), role: 'courier' });
    await ctx.router.dispatch('elchi', textUpdate('/ai', { chatId: 40 }));
    expect(sentTexts(ctx)).toEqual([COMMAND_ROLE_DENIED_TEXT]);
    expect(calls).toHaveLength(0);
  });
});

describe('ai-wallet-text', () => {
  it('walletInfoOf — noto‘g‘ri shakl null', () => {
    expect(walletInfoOf(null)).toBeNull();
    expect(walletInfoOf({ mode: 'x', effective_mode: 'prepaid' })).toBeNull();
    expect(walletInfoOf(wallet())).toMatchObject({ orders_left: 10 });
  });

  it('preview qatori: bepul — yo‘q; kassa; legacy sanasiz', () => {
    expect(
      walletPreviewLine(walletInfoOf(wallet({ price_uzs: 0 }))),
    ).toBeNull();
    expect(
      walletPreviewLine(
        walletInfoOf(wallet({ mode: 'cashbox', effective_mode: 'cashbox' })),
      ),
    ).toBe(
      "🧾 AI: har buyurtma 300 so'm — kun oxirida market kassasidan yechiladi",
    );
    expect(
      walletPreviewLine(
        walletInfoOf(wallet({ mode: 'legacy', effective_mode: 'legacy' })),
      ),
    ).toContain("ℹ️ AI tez orada pullik bo'ladi");
    expect(
      walletPreviewLine(walletInfoOf(wallet({ effective_mode: 'off' }))),
    ).toBeNull();
  });

  it('/ai matni: o‘chiq va kassa rejimi', () => {
    const off = aiWalletStatusText(
      walletInfoOf(wallet({ mode: 'off', effective_mode: 'off' }))!,
    );
    expect(off).toContain("Holat: o'chiq.");
    expect(off).not.toContain('Bugungi tahlillar');
    const cash = aiWalletStatusText(
      walletInfoOf(
        wallet({
          mode: 'cashbox',
          effective_mode: 'cashbox',
          unsettled_uzs: 1200,
          debt_limit_uzs: 500000,
        }),
      )!,
    );
    expect(cash).toContain('Rejim: kassadan yechish');
    expect(cash).toContain("Hali yechilmagan: 1 200 so'm");
    expect(cash).toContain("Qarz chegarasi: 500 000 so'm");
  });
});
