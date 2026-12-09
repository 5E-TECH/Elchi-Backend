import { Logger } from '@nestjs/common';
import { makeRouter, shownTexts } from '../testing/bot-kit-spec';
import { AI_HINT_TEXT } from './ai-order.handler';
import {
  AI_COLLECT_MAX_FILES,
  AI_WORKING_TEXT,
  aiCollectedText,
  collectedText,
} from './ai-order.service';
import type { AiPreviewOrder } from './ai-preview';

/**
 * Ketma-ket xabarlarni bitta qoralamaga yig'ish (ega 2026-12-07: «boshqa
 * chatdan forward qilsa ham, bitta matnda yozsa ham bot tushunsin»).
 * Avval har forward xabari alohida tahlil qilinardi: telefonsiz qism
 * (ism / manzil) «📝 Buyurtma yaratish…» ko'rsatmasini olardi, telefonli
 * qism esa yolg'iz AI'ga ketardi — buyurtma bo'linib qolardi.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

/** Testda qisqa oyna (prod sukuti — 2 500 ms). */
const WINDOW_MS = '120';

const order = (index: number, name: string): AiPreviewOrder => ({
  index,
  ready: true,
  issues: [],
  customer_name: name,
  phone_number: '+998901234567',
  extra_number: null,
  region_id: '3',
  region_name: 'Andijon',
  district_id: '12',
  district_name: 'Asaka',
  address: 'Navoiy ko‘chasi 5',
  items: [
    {
      name: 'Atir 50ml',
      quantity: 2,
      product_id: '15',
      resolved_name: 'Atir 50ml',
    },
  ],
  total_price: 300000,
  where_deliver: 'address',
  comment: null,
  is_replacement: false,
  operator: null,
  checks: [],
});

type Call = { path: string; body: unknown };

function setup(
  env: Record<string, unknown> = { BOT_AI_COLLECT_MS: WINDOW_MS },
) {
  const calls: Call[] = [];
  const gateway = jest.fn(
    (_tg: string, _method: string, path: string, body: unknown) => {
      calls.push({ path, body });
      if (path === '/orders/ai-parse') {
        return Promise.resolve({
          status: 200,
          body: {
            data: {
              ok: true,
              draft_id: '11111111-2222-4333-8444-5555555555c1',
              orders: [order(0, 'Feruza')],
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
    env,
  });
  return { ctx, calls };
}

type Ctx = ReturnType<typeof makeRouter>;

let seq = 900;
const forwarded = { forward_origin: { type: 'hidden_user', date: 1 } };

/** Xabar yuboradi (yig'ish oynasi tugashini KUTMAYDI). */
const push = (
  ctx: Ctx,
  message: Record<string, unknown>,
  updateId = (seq += 1),
) =>
  ctx.router.dispatch('elchi', {
    update_id: updateId,
    message: {
      message_id: updateId,
      chat: { id: 40, type: 'private' },
      from: { id: 40 },
      ...message,
    },
  });

const parseCalls = (calls: Call[]) =>
  calls.filter((c) => c.path === '/orders/ai-parse');
const parsedText = (call: Call) => {
  const text = (call.body as FormData).get('text');
  return typeof text === 'string' ? text : '';
};
const parsedImages = (call: Call) =>
  (call.body as FormData).getAll('images').length;

describe('AI buyurtma — ketma-ket xabarlarni yig‘ish', () => {
  it('⭐ bitta buyurtma 3 ta forward xabarda (2 tasi telefonsiz) — bitta AI chaqiruvi, matn tartibda, ko‘rsatma YO‘Q', async () => {
    const { ctx, calls } = setup();
    await push(ctx, {
      ...forwarded,
      text: 'Feruza opa, atir 50ml 2 ta, 300 ming',
    });
    await push(ctx, { ...forwarded, text: '+998 90 123 45 67' });
    await push(ctx, { ...forwarded, text: 'Andijon Asaka, Navoiy ko‘chasi 5' });
    // Oyna hali yopilmagan — AI chaqirilmagan.
    expect(parseCalls(calls)).toHaveLength(0);
    await ctx.aiService!.idle();

    const parses = parseCalls(calls);
    expect(parses).toHaveLength(1);
    expect(parsedText(parses[0])).toBe(
      [
        'Feruza opa, atir 50ml 2 ta, 300 ming',
        '+998 90 123 45 67',
        'Andijon Asaka, Navoiy ko‘chasi 5',
      ].join('\n\n'),
    );
    const texts = shownTexts(ctx);
    expect(texts).not.toContain(AI_HINT_TEXT);
    // Bitta «⏳», keyin «3 ta xabar birga…», keyin karta.
    expect(texts.filter((t) => t === AI_WORKING_TEXT)).toHaveLength(1);
    expect(texts).toContain(aiCollectedText(3));
    expect(texts.at(-1)).toContain('Feruza');
    expect(ctx.aiDrafts.rows.size).toBe(1);
    const [draft] = [...ctx.aiDrafts.rows.values()];
    expect(draft.status).toBe('preview');
    expect(draft.input.meta.collecting).toBeUndefined();
    expect(draft.input.meta.parts).toHaveLength(3);
  });

  it('⭐ telefonli buyurtmalar alohida forward qilinsa — har biri alohida tahlil va karta (ega 2026-12-09)', async () => {
    const { ctx, calls } = setup();
    for (const [i, name] of ['Ali', 'Vali', 'Gani', 'Soli'].entries()) {
      await push(ctx, {
        ...forwarded,
        text: `${name} +99890123456${i} Toshkent Chilonzor, atir 1 ta 150000`,
      });
    }
    await ctx.aiService!.idle();
    const parses = parseCalls(calls);
    expect(parses).toHaveLength(4);
    expect(parses.map((p) => parsedText(p).split(' ')[0])).toEqual([
      'Ali',
      'Vali',
      'Gani',
      'Soli',
    ]);
    expect(shownTexts(ctx).filter((t) => t === AI_WORKING_TEXT)).toHaveLength(
      4,
    );
  });

  it('telefonli xabardan keyin telefonsiz bo‘lak — o‘sha buyurtmaga qo‘shiladi', async () => {
    const { ctx, calls } = setup();
    await push(ctx, { ...forwarded, text: 'Ali +998901234560, atir 1 ta' });
    await push(ctx, { ...forwarded, text: 'Toshkent Chilonzor, 150 000' });
    await push(ctx, { ...forwarded, text: 'Vali +998901234561, krem 2 ta' });
    await ctx.aiService!.idle();
    expect(parseCalls(calls).map(parsedText)).toEqual([
      'Ali +998901234560, atir 1 ta\n\nToshkent Chilonzor, 150 000',
      'Vali +998901234561, krem 2 ta',
    ]);
  });

  it('BOT_AI_ORDER_CARDS=0 (eski) — telefonli buyurtmalar ham bitta tahlilga yig‘iladi', async () => {
    const { ctx, calls } = setup({
      BOT_AI_COLLECT_MS: WINDOW_MS,
      BOT_AI_ORDER_CARDS: '0',
    });
    for (const [i, name] of ['Ali', 'Vali', 'Gani', 'Soli'].entries()) {
      await push(ctx, {
        ...forwarded,
        text: `${name} +99890123456${i} Toshkent Chilonzor, atir 1 ta 150000`,
      });
    }
    await ctx.aiService!.idle();
    const parses = parseCalls(calls);
    expect(parses).toHaveLength(1);
    expect(parsedText(parses[0]).split('\n\n')).toHaveLength(4);
    expect(shownTexts(ctx).filter((t) => t === AI_WORKING_TEXT)).toHaveLength(
      1,
    );
  });

  it('⭐ forward qilinmagan telefonsiz matn yolg‘iz — oynadan keyin ko‘rsatma, AI chaqirilmaydi', async () => {
    const { ctx, calls } = setup();
    await push(ctx, { text: 'Assalomu alaykum' });
    // «⏳» chiqmaydi (buyurtmaga o'xshamaydi).
    expect(shownTexts(ctx)).toEqual([]);
    await ctx.aiService!.idle();
    expect(parseCalls(calls)).toHaveLength(0);
    expect(shownTexts(ctx)).toEqual([AI_HINT_TEXT]);
    expect([...ctx.aiDrafts.rows.values()][0].status).toBe('empty');
  });

  it('telefonsiz matn, keyin telefon — «⏳» telefon kelganda, bitta tahlil', async () => {
    const { ctx, calls } = setup();
    await push(ctx, { text: 'Feruza opa atir 2 ta' });
    expect(shownTexts(ctx)).toEqual([]);
    await push(ctx, { text: '+998 90 123 45 67, Andijon Asaka' });
    expect(shownTexts(ctx)).toEqual([AI_WORKING_TEXT]);
    await ctx.aiService!.idle();
    const parses = parseCalls(calls);
    expect(parses).toHaveLength(1);
    expect(parsedText(parses[0])).toBe(
      'Feruza opa atir 2 ta\n\n+998 90 123 45 67, Andijon Asaka',
    );
  });

  it('⭐ albom (3 rasm) + izoh — bitta AI chaqiruvi, 3 ta rasm', async () => {
    const { ctx, calls } = setup();
    for (const fileId of ['a1', 'a2', 'a3']) {
      await push(ctx, {
        media_group_id: 'g1',
        ...(fileId === 'a1' ? { caption: 'Shu 3 ta buyurtma' } : {}),
        photo: [{ file_id: fileId, file_size: 200_000, width: 800 }],
      });
    }
    await ctx.aiService!.idle();
    const parses = parseCalls(calls);
    expect(parses).toHaveLength(1);
    expect(parsedImages(parses[0])).toBe(3);
    expect(parsedText(parses[0])).toBe('Shu 3 ta buyurtma');
    expect(
      ctx.transport.downloadFile.mock.calls.map((c) => (c as unknown[])[0]),
    ).toEqual(['a1', 'a2', 'a3']);
  });

  it(`rasmlar ${AI_COLLECT_MAX_FILES} tadan oshsa — keyingisi yangi qoralama`, async () => {
    const { ctx, calls } = setup();
    for (let i = 0; i <= AI_COLLECT_MAX_FILES; i += 1) {
      await push(ctx, {
        photo: [{ file_id: `p${i}`, file_size: 200_000, width: 800 }],
      });
    }
    await ctx.aiService!.idle();
    const parses = parseCalls(calls);
    // Ikki qoralama parallel ishlanadi — tartib muhim emas.
    expect(parses.map(parsedImages).sort((a, b) => b - a)).toEqual([
      AI_COLLECT_MAX_FILES,
      1,
    ]);
  });

  it('takror update (router qayta ishladi) va ayni matn ikki marta — bir marta qo‘shiladi', async () => {
    const { ctx, calls } = setup();
    await push(ctx, { text: 'Ali +998901234560 Chilonzor' }, 7001);
    await push(ctx, { text: 'Ali +998901234560 Chilonzor' }, 7001);
    await push(ctx, { text: 'Ali +998901234560 Chilonzor' }, 7002);
    await ctx.aiService!.idle();
    const parses = parseCalls(calls);
    expect(parses).toHaveLength(1);
    expect(parsedText(parses[0])).toBe('Ali +998901234560 Chilonzor');
  });

  it('oyna yopilgandan keyingi xabar — yangi qoralama (avvalgi tahlilga qo‘shilmaydi)', async () => {
    const { ctx, calls } = setup();
    await push(ctx, { text: 'Ali +998901234560 Chilonzor' });
    await ctx.aiService!.idle();
    await push(ctx, { text: 'Vali +998901234561 Yunusobod' });
    await ctx.aiService!.idle();
    expect(parseCalls(calls).map(parsedText)).toEqual([
      'Ali +998901234560 Chilonzor',
      'Vali +998901234561 Yunusobod',
    ]);
    expect(ctx.aiDrafts.rows.size).toBe(2);
  });

  it('yig‘ish o‘chiq (BOT_AI_COLLECT_MS=0) — avvalgidek: telefonsiz matn darhol ko‘rsatma, har xabar alohida', async () => {
    const { ctx, calls } = setup({ BOT_AI_COLLECT_MS: '0' });
    await push(ctx, { ...forwarded, text: 'Feruza opa, atir 2 ta' });
    expect(shownTexts(ctx)).toEqual([AI_HINT_TEXT]);
    await push(ctx, { ...forwarded, text: '+998 90 123 45 67' });
    await ctx.aiService!.idle();
    expect(parseCalls(calls).map(parsedText)).toEqual(['+998 90 123 45 67']);
  });
});

describe('collectedText', () => {
  it('Telegram tartibida (message_id), bo‘sh izohsiz', () => {
    expect(
      collectedText([
        { u: 3, m: 12, t: 'ikki' },
        { u: 1, m: 11, t: 'bir' },
        { u: 2, m: 13, t: '' },
        { u: 4, m: 14, t: 'uch' },
      ]),
    ).toBe('bir\n\nikki\n\nuch');
  });
});
