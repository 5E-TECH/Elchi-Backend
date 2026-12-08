import 'reflect-metadata';
import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of, throwError } from 'rxjs';
import { BOT_CASHIER_DISABLED_MESSAGE } from '@app/common';
import { setSharpForTesting } from '../ai-order/ai-image-resize';
import {
  BOT_CASHIER_ROUTE_KEY,
  BotCashierGuard,
} from '../auth/bot-cashier.guard';
import {
  CashAssistantGatewayController,
  counterpartySearchTerms,
  ourReceiptSides,
  receiptChecks,
} from './cash-assistant-gateway.controller';

/**
 * Bot kassir yordamchisi — `POST /finance/cash-assistant/parse`:
 *   - faqat yoqilgan bot tokeni (veb tokeni ham 403);
 *   - HECH NARSA YOZMAYDI (finance'ga faqat o'qish so'rovlari);
 *   - chek: summa farqi, kartamiz mosligi, takroriy chek (precheck);
 *   - kontragent nomzodlari qoldiq bilan.
 */
type Pattern = { cmd: string };
type Handler = (payload: any) => unknown;

const user = {
  sub: '7',
  roles: ['admin'],
  auth: 'telegram',
  bot_cashier: true,
};

const categories = [
  { id: '11', name: 'Ijara', is_deleted: false, ledger_category: 'rent' },
  { id: '12', name: "Yoqilg'i", is_deleted: false },
  {
    id: '13',
    name: 'Xodimlar oyligi',
    is_deleted: false,
    ledger_category: 'salary',
  },
];
const cards = [
  {
    id: '21',
    name: 'Asosiy',
    last4: '4455',
    bank_name: 'Kapitalbank',
    is_default: true,
    is_active: true,
  },
  {
    id: '22',
    name: 'Humo',
    last4: '9012',
    bank_name: null,
    is_default: false,
    is_active: true,
  },
];

const okProposal = (over: Record<string, unknown> = {}) => ({
  ok: true,
  operation: 'expense',
  amount: 2_000_000,
  method: 'cash',
  convert_direction: null,
  category_id: '11',
  card_id: null,
  from_card_id: null,
  to_card_id: null,
  counterparty_name: 'Baraka MChJ',
  comment: 'ijara',
  receipt: null,
  confidence: 0.9,
  model: 'm',
  ...over,
});

const precheckOk = {
  duplicate_photo: false,
  duplicate_reference: false,
  similar_recent: [],
};

function make(handlers: {
  finance?: Record<string, Handler>;
  identity?: Record<string, Handler>;
  branch?: Record<string, Handler>;
  ai?: Handler | null;
}) {
  const client = (map: Record<string, Handler> = {}) => ({
    send: jest.fn((pattern: Pattern, payload: unknown) => {
      const fn = map[pattern.cmd];
      if (!fn) return throwError(() => new Error(`kutilmagan ${pattern.cmd}`));
      try {
        return of(fn(payload));
      } catch (error) {
        return throwError(() => error);
      }
    }),
  });
  const finance = client({
    'finance.cashbox.expense_categories.list': () => ({
      data: { items: categories },
    }),
    'finance.cashbox.cards.list': () => ({ data: { cards } }),
    'finance.receipt.settings.get': () => ({
      data: {
        manual_expense: { photo_required: true, ai_enabled: true },
        hq_transfer: { photo_required: true, ai_enabled: true },
      },
    }),
    'finance.cash_assistant.precheck': () => precheckOk,
    'finance.cashbox.find_by_users': () => ({ data: { items: [] } }),
    ...handlers.finance,
  });
  const identity = client(handlers.identity);
  const branch = client(handlers.branch);
  const ai =
    handlers.ai === null
      ? undefined
      : {
          send: jest.fn((_p: Pattern, payload: unknown) =>
            of((handlers.ai ?? (() => okProposal()))(payload)),
          ),
        };
  const controller = new CashAssistantGatewayController(
    finance as never,
    identity as never,
    branch as never,
    ai as never,
  );
  return { controller, finance, identity, branch, ai };
}

const calls = (mock: jest.Mock, cmd: string) =>
  (mock.mock.calls as Array<[Pattern, any]>).filter(([p]) => p.cmd === cmd);

// JPEG: SOI + APP1(EXIF, GPS) + SOS + EOI.
const jpeg = () => {
  const exif = Buffer.from('Exif\0\0GPS 41.31N');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(exif.length + 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
    len,
    exif,
    Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0x09, 0x09, 0xff, 0xd9]),
  ]);
};

/** Prototip metodi (bog'lanmagan) — faqat metadata o'qish uchun. */
const parseHandler = Object.getOwnPropertyDescriptor(
  CashAssistantGatewayController.prototype,
  'parse',
)?.value as () => unknown;

describe('CashAssistantGatewayController — himoya', () => {
  const reflector = new Reflector();
  const guard = new BotCashierGuard(reflector);
  const ctx = (u: Record<string, unknown>) =>
    ({
      getType: () => 'http',
      getHandler: () => parseHandler,
      getClass: () => CashAssistantGatewayController,
      switchToHttp: () => ({ getRequest: () => ({ user: u }) }),
    }) as unknown as ExecutionContext;

  it('parse — `required` belgisi', () => {
    expect(reflector.get(BOT_CASHIER_ROUTE_KEY, parseHandler)).toBe('required');
  });

  it('⭐ yoqilgan admin / superadmin bot tokeni — o`tadi', () => {
    expect(guard.canActivate(ctx(user))).toBe(true);
    expect(guard.canActivate(ctx({ ...user, roles: ['superadmin'] }))).toBe(
      true,
    );
  });

  it.each([
    ['veb (kabinet) tokeni', { sub: '7', roles: ['admin'] }],
    [
      'veb tokeni claim bilan (soxta)',
      { sub: '7', roles: ['admin'], bot_cashier: true },
    ],
    ['bot tokeni claim`siz', { ...user, bot_cashier: undefined }],
    ['kuryer bot tokeni claim bilan', { ...user, roles: ['courier'] }],
  ])('⭐ %s — 403', (_label, u) => {
    expect(() => guard.canActivate(ctx(u))).toThrow(ForbiddenException);
    try {
      guard.canActivate(ctx(u));
    } catch (error) {
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        message: BOT_CASHIER_DISABLED_MESSAGE,
      });
    }
  });
});

describe('CashAssistantGatewayController — parse', () => {
  afterEach(() => setSharpForTesting(undefined));

  it('⭐ matn: AI ga kategoriya/karta ro`yxati; xarajatda nomzod qidiruvi yo`q; finance faqat o`qiladi', async () => {
    const { controller, finance, identity, ai } = make({});
    const res: any = await controller.parse(
      { user },
      { text: 'Baraka MChJ ga ijara 2 mln naqd' },
      undefined,
    );
    expect(res.data).toMatchObject({
      proposal: {
        operation: 'expense',
        amount: 2_000_000,
        category_id: '11',
        counterparty_name: 'Baraka MChJ',
      },
      ai_error: null,
      receipt: null,
      candidates: [],
      checks: {
        duplicate_photo: false,
        amount_mismatch: false,
        card_mismatch: false,
      },
      receipt_settings: { manual_expense: { photo_required: true } },
      photo_sha256: null,
    });
    expect(res.data.proposal).not.toHaveProperty('ok');
    expect(res.data.proposal).not.toHaveProperty('model');
    // ledger_category botga boradi: `salary` ni bot tanlovdan chiqaradi
    // («Maosh to'lash» — faqat ilovada).
    expect(res.data.categories).toEqual([
      { id: '11', name: 'Ijara', ledger_category: 'rent' },
      { id: '12', name: "Yoqilg'i", ledger_category: null },
      { id: '13', name: 'Xodimlar oyligi', ledger_category: 'salary' },
    ]);
    const payload = ai!.send.mock.calls[0][1] as any;
    expect(ai!.send.mock.calls[0][0]).toEqual({
      cmd: 'ai.finance.cash_intent',
    });
    expect(payload).toMatchObject({
      text: 'Baraka MChJ ga ijara 2 mln naqd',
      requester: { id: '7', roles: ['admin'] },
    });
    expect(payload.cards[0]).toEqual({
      id: '21',
      name: 'Asosiy',
      last4: '4455',
      bank_name: 'Kapitalbank',
      is_default: true,
    });
    expect(payload.image_base64).toBeUndefined();
    // Faqat o'qish: yozuvchi pattern yo'q.
    const cmds = (finance.send.mock.calls as Array<[Pattern]>).map(
      ([p]) => p.cmd,
    );
    expect(new Set(cmds)).toEqual(
      new Set([
        'finance.cashbox.expense_categories.list',
        'finance.cashbox.cards.list',
        'finance.receipt.settings.get',
        'finance.cash_assistant.precheck',
      ]),
    );
    expect(
      calls(finance.send, 'finance.cash_assistant.precheck')[0][1],
    ).toEqual({
      operation: 'expense',
      amounts: [2_000_000],
      file_sha256: null,
      receipt_reference: null,
    });
    expect(identity.send).not.toHaveBeenCalled();
  });

  it('⭐ chek rasmi: sha256 (EXIF tozalangan), summa farqi, kartamiz mos → card_id to`ldiriladi; kuryer nomzodlari qoldiq bilan', async () => {
    setSharpForTesting(null);
    const { controller, finance, identity, ai } = make({
      ai: () =>
        okProposal({
          operation: 'courier_receive',
          amount: 1_500_000,
          method: 'card',
          category_id: null,
          counterparty_name: 'Jasur kuryer',
          receipt: {
            amount: 1_450_000,
            currency: 'UZS',
            date: '06.12.2026 18:40',
            recipient_name: 'ELCHI',
            recipient_card_last4: '9012',
            payer_name: 'Jasur',
            payer_card_last4: '1111',
            bank: 'Click',
            reference: 'TX-777',
          },
        }),
      identity: {
        'identity.courier.find_all': () => ({
          data: {
            items: [
              { id: '55', name: 'Jasur Aliyev', phone_number: '+998901112233' },
              { id: '56', name: 'Jasur Karimov' },
            ],
          },
        }),
      },
      finance: {
        'finance.cashbox.find_by_users': () => ({
          data: {
            items: [
              { user_id: '55', balance: 3_200_000, cashbox_type: 'couriers' },
            ],
          },
        }),
        'finance.cash_assistant.precheck': () => ({
          ...precheckOk,
          duplicate_reference: true,
        }),
      },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'Jasurdan 1 500 000 karta' },
      { buffer: jpeg(), mimetype: 'image/jpeg', size: 40 },
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'courier_receive',
      card_id: '22',
    });
    expect(res.data.receipt).toMatchObject({ amount: 1_450_000 });
    expect(res.data.checks).toMatchObject({
      amount_mismatch: true,
      receipt_card_match: { side: 'recipient', card_id: '22' },
      card_mismatch: false,
      duplicate_reference: true,
    });
    expect(res.data.candidates).toEqual([
      { type: 'courier', id: '55', name: 'Jasur Aliyev', balance: 3_200_000 },
      { type: 'courier', id: '56', name: 'Jasur Karimov', balance: null },
    ]);
    // «kuryer» so'zi qidiruvdan olib tashlanadi; ≤ 5.
    expect(calls(identity.send, 'identity.courier.find_all')[0][1]).toEqual({
      query: { search: 'Jasur', page: 1, limit: 5 },
    });
    expect(calls(finance.send, 'finance.cashbox.find_by_users')[0][1]).toEqual({
      user_ids: ['55', '56'],
      cashbox_type: 'couriers',
    });
    const sha: string = res.data.photo_sha256;
    expect(sha).toMatch(/^[a-f0-9]{64}$/);
    const pre = calls(finance.send, 'finance.cash_assistant.precheck')[0][1];
    expect(pre).toEqual({
      operation: 'courier_receive',
      amounts: [1_500_000, 1_450_000],
      file_sha256: sha,
      receipt_reference: 'TX-777',
    });
    // AI ga EXIF'siz rasm boradi.
    const image = Buffer.from(
      (ai!.send.mock.calls[0][1] as any).image_base64,
      'base64',
    );
    expect(image.includes(Buffer.from('GPS'))).toBe(false);
  });

  it('marketga to`lov — market qidiruvi; filialdan qabul — branch.find_all (faol)', async () => {
    const market = make({
      ai: () =>
        okProposal({
          operation: 'market_payment',
          counterparty_name: 'Alion market',
        }),
      identity: {
        'identity.market.find_all': () => ({
          data: { items: [{ id: '8', name: 'Alion' }] },
        }),
      },
    });
    const r1: any = await market.controller.parse(
      { user },
      { text: 'Alionga 300 ming' },
      undefined,
    );
    expect(r1.data.candidates).toEqual([
      { type: 'market', id: '8', name: 'Alion', balance: null },
    ]);
    expect(
      calls(market.identity.send, 'identity.market.find_all')[0][1].query,
    ).toMatchObject({ search: 'Alion' });

    const branch = make({
      ai: () =>
        okProposal({
          operation: 'branch_receive',
          counterparty_name: 'Chilonzor filiali',
        }),
      branch: {
        'branch.find_all': () => ({
          data: { items: [{ id: '3', name: 'Chilonzor' }] },
        }),
      },
    });
    const r2: any = await branch.controller.parse(
      { user },
      { text: 'Chilonzor filialidan 900 ming' },
      undefined,
    );
    expect(r2.data.candidates).toEqual([
      { type: 'branch', id: '3', name: 'Chilonzor', balance: null },
    ]);
    expect(calls(branch.branch.send, 'branch.find_all')[0][1].query).toEqual({
      search: 'Chilonzor',
      page: 1,
      limit: 5,
      status: 'active',
    });
  });

  it('nomzod topilmasa — uzun so`z bilan ikkinchi urinish; qidiruv xatosi — bo`sh ro`yxat', async () => {
    const searches: string[] = [];
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'market_payment',
          counterparty_name: 'Super Baraka',
        }),
      identity: {
        'identity.market.find_all': (p: any) => {
          searches.push(p.query.search);
          return { data: { items: [] } };
        },
      },
    });
    const res: any = await controller.parse({ user }, { text: 'x' }, undefined);
    expect(searches).toEqual(['Super Baraka', 'Baraka']);
    expect(res.data.candidates).toEqual([]);

    const failing = make({
      ai: () => okProposal({ operation: 'market_payment' }),
      identity: {
        'identity.market.find_all': () => {
          throw new Error('down');
        },
      },
    });
    await expect(
      failing.controller.parse({ user }, { text: 'x' }, undefined),
    ).resolves.toMatchObject({ data: { candidates: [] } });
  });

  it('⭐ AI xatosi — proposal null + ai_error; precheck / qidiruv chaqirilmaydi', async () => {
    const { controller, finance } = make({
      ai: () => ({ ok: false, reason: 'refused' }),
    });
    const res: any = await controller.parse({ user }, { text: 'x' }, undefined);
    expect(res.data).toMatchObject({
      proposal: null,
      ai_error: 'refused',
      checks: null,
    });
    expect(calls(finance.send, 'finance.cash_assistant.precheck')).toHaveLength(
      0,
    );
  });

  it('AI ulanmagan — disabled; precheck xatosi — ogohlantirishsiz davom etadi', async () => {
    const noAi = make({ ai: null });
    await expect(
      noAi.controller.parse({ user }, { text: 'x' }, undefined),
    ).resolves.toMatchObject({ data: { ai_error: 'disabled' } });

    const broken = make({
      finance: {
        'finance.cash_assistant.precheck': () => {
          throw new Error('down');
        },
      },
    });
    await expect(
      broken.controller.parse({ user }, { text: 'x' }, undefined),
    ).resolves.toMatchObject({
      data: {
        checks: {
          duplicate_photo: false,
          duplicate_reference: false,
          similar_recent: [],
        },
      },
    });
  });

  it.each([
    ['matn ham rasm ham yo`q', { text: '  ' }, undefined],
    [
      'gif',
      { text: 'x' },
      { buffer: Buffer.from('GIF89a......'), mimetype: 'image/gif' },
    ],
    [
      '.jpg nomli pdf',
      { text: 'x' },
      { buffer: Buffer.from('%PDF-1.4 fake'), mimetype: 'image/jpeg' },
    ],
    [
      '5 MB dan katta',
      { text: 'x' },
      {
        buffer: Buffer.concat([jpeg(), Buffer.alloc(5 * 1024 * 1024)]),
        mimetype: 'image/jpeg',
      },
    ],
  ])('⭐ %s — 400, AI chaqirilmaydi', async (_label, dto, photo) => {
    const { controller, ai } = make({});
    await expect(
      controller.parse({ user }, dto, photo as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(ai!.send).not.toHaveBeenCalled();
  });
});

describe('CashAssistantGatewayController — candidates (bot tahririda qidiruv)', () => {
  const candidatesHandler = Object.getOwnPropertyDescriptor(
    CashAssistantGatewayController.prototype,
    'candidates',
  )?.value as () => unknown;

  it('⭐ `required` belgisi — faqat yoqilgan bot tokeni', () => {
    expect(new Reflector().get(BOT_CASHIER_ROUTE_KEY, candidatesHandler)).toBe(
      'required',
    );
  });

  it('⭐ kuryer qidiruvi qoldiq bilan; xato — bo`sh ro`yxat; hech narsa yozilmaydi', async () => {
    const { controller, finance } = make({
      identity: {
        'identity.courier.find_all': () => ({
          data: { items: [{ id: '9', name: 'Ali Valiyev' }] },
        }),
      },
      finance: {
        'finance.cashbox.find_by_users': () => ({
          data: { items: [{ user_id: '9', balance: 120000 }] },
        }),
      },
    });
    const res: any = await controller.candidates(
      { user },
      { type: 'courier', search: 'Ali' },
    );
    expect(res.data.items).toEqual([
      { type: 'courier', id: '9', name: 'Ali Valiyev', balance: 120000 },
    ]);
    const cmds = (finance.send.mock.calls as Array<[Pattern]>).map(
      ([p]) => p.cmd,
    );
    expect(cmds).toEqual(['finance.cashbox.find_by_users']);

    const failing = make({
      identity: {
        'identity.market.find_all': () => {
          throw new Error('identity down');
        },
      },
    });
    const empty: any = await failing.controller.candidates(
      { user },
      { type: 'market', search: 'Baraka' },
    );
    expect(empty.data.items).toEqual([]);
  });
});

describe('cash-assistant yordamchi funksiyalar', () => {
  it('counterpartySearchTerms', () => {
    expect(counterpartySearchTerms('Jasur kuryer')).toEqual(['Jasur']);
    expect(counterpartySearchTerms('Chilonzor filiali')).toEqual(['Chilonzor']);
    expect(counterpartySearchTerms("Alion do'koni")).toEqual(['Alion']);
    expect(counterpartySearchTerms('Super Baraka')).toEqual([
      'Super Baraka',
      'Baraka',
    ]);
    expect(counterpartySearchTerms('kuryer')).toEqual(['kuryer']);
    expect(counterpartySearchTerms('50%_off')).toEqual(['50 off', 'off']);
    expect(counterpartySearchTerms(null)).toEqual([]);
  });

  it('ourReceiptSides', () => {
    expect(ourReceiptSides('courier_receive', 'card')).toEqual(['recipient']);
    expect(ourReceiptSides('branch_receive', null)).toEqual(['recipient']);
    expect(ourReceiptSides('expense', 'card')).toEqual(['payer']);
    expect(ourReceiptSides('market_payment', 'card')).toEqual(['payer']);
    expect(ourReceiptSides('card_transfer', null)).toEqual([
      'payer',
      'recipient',
    ]);
    expect(ourReceiptSides('courier_receive', 'card_to_market')).toEqual([]);
    expect(ourReceiptSides('expense', 'cash')).toEqual([]);
    expect(ourReceiptSides('card_convert', null)).toEqual([]);
  });

  const receipt = (over: Record<string, unknown> = {}) =>
    ({
      amount: 100,
      currency: 'UZS',
      date: null,
      recipient_name: null,
      recipient_card_last4: null,
      payer_name: null,
      payer_card_last4: null,
      bank: null,
      reference: null,
      ...over,
    }) as never;
  const refs = cards.map(({ id, name, last4, bank_name, is_default }) => ({
    id,
    name,
    last4,
    bank_name,
    is_default,
  }));

  it('⭐ summa farqi: > 1 so`m; bittasi yo`q — farq yo`q', () => {
    const base = { operation: 'expense' as const, method: 'card', cards: refs };
    expect(
      receiptChecks({ ...base, amount: 101, receipt: receipt() })
        .amount_mismatch,
    ).toBe(false);
    expect(
      receiptChecks({ ...base, amount: 102, receipt: receipt() })
        .amount_mismatch,
    ).toBe(true);
    expect(
      receiptChecks({ ...base, amount: null, receipt: receipt() })
        .amount_mismatch,
    ).toBe(false);
    expect(
      receiptChecks({ ...base, amount: 5, receipt: null }).amount_mismatch,
    ).toBe(false);
  });

  it('⭐ kartamiz: to`lovda — to`lovchi; mos emas — card_mismatch', () => {
    expect(
      receiptChecks({
        operation: 'expense',
        method: 'card',
        amount: 100,
        receipt: receipt({ payer_card_last4: '4455' }),
        cards: refs,
      }),
    ).toMatchObject({
      receipt_card_match: { side: 'payer', card_id: '21' },
      card_mismatch: false,
    });
    expect(
      receiptChecks({
        operation: 'courier_receive',
        method: 'card',
        amount: 100,
        receipt: receipt({ recipient_card_last4: '0000' }),
        cards: refs,
      }),
    ).toMatchObject({ receipt_card_match: null, card_mismatch: true });
    // Marketga o'tkazma — HQ kartasi bilan solishtirilmaydi.
    expect(
      receiptChecks({
        operation: 'courier_receive',
        method: 'card_to_market',
        amount: 100,
        receipt: receipt({ recipient_card_last4: '0000' }),
        cards: refs,
      }),
    ).toMatchObject({ card_mismatch: false });
    // HQ kartalarida last4 yo'q — tekshirib bo'lmaydi.
    expect(
      receiptChecks({
        operation: 'courier_receive',
        method: 'card',
        amount: 100,
        receipt: receipt({ recipient_card_last4: '0000' }),
        cards: refs.map((c) => ({ ...c, last4: null })),
      }),
    ).toMatchObject({ card_mismatch: false });
  });
});
