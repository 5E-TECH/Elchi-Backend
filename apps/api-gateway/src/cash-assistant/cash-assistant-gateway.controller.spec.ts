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
  acceptsTransfer,
  counterpartySearchTerms,
  dashPair,
  fullNameFromText,
  inferMethodFromText,
  isNearNameMatch,
  isStrongNameMatch,
  NAME_SIMILARITY_MIN,
  nameSimilarity,
  ourReceiptSides,
  receiptChecks,
  resolveCounterpartyOperation,
  resolveTransferOperation,
} from './cash-assistant-gateway.controller';
import { setPdfRendererForTesting } from './pdf-receipt';
import { isPlaceOnly, someoneTook } from './plain-words';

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
    'finance.salary.list': () => ({ data: { rows: [] } }),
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

/** Faqat nom bo'yicha qidiruvlar (butun ro'yxat — `search` siz — emas). */
const searches = (mock: jest.Mock, cmd: string) =>
  calls(mock, cmd).filter(([, payload]) => payload.query.search);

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

  it('⭐ matn: AI ga kategoriya/karta ro`yxati; finance faqat o`qiladi; xarajatda nom topilmasa — not_found', async () => {
    const empty = () => ({ data: { items: [] } });
    const { controller, finance, identity, ai } = make({
      identity: {
        'identity.market.find_all': empty,
        'identity.courier.find_all': empty,
      },
      branch: { 'branch.find_all': empty },
    });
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
      counterparty_match: {
        kind: 'not_found',
        operation: 'expense',
        types: [],
      },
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
        'finance.salary.list',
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
    // Kontragent qidiruvi — faqat o'qish (market, kuryer, filial).
    expect(
      searches(identity.send, 'identity.market.find_all')[0][1].query,
    ).toMatchObject({ search: 'Baraka MChJ' });
    expect(calls(identity.send, 'identity.courier.find_all')).not.toHaveLength(
      0,
    );
  });

  it('⭐ «8810 firmaga … naqd berildi»: nom market ro`yxatida — xarajat → marketga to`lov (yo`nalish chiqim)', async () => {
    const precheckOps: string[] = [];
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          amount: 5_400_000,
          method: 'cash',
          category_id: null,
          counterparty_name: '8810',
          comment: null,
        }),
      identity: {
        'identity.market.find_all': () => ({
          data: { items: [{ id: '88', name: '8810' }] },
        }),
        // Telefon raqami bo'yicha topilgan kuryer — nomi mos emas.
        'identity.courier.find_all': () => ({
          data: { items: [{ id: '5', name: 'Jasur' }] },
        }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
      finance: {
        'finance.cash_assistant.precheck': (p: any) => {
          precheckOps.push(p.operation);
          return precheckOk;
        },
        'finance.cashbox.find_by_users': () => ({
          data: { items: [{ user_id: '88', balance: -1_200_000 }] },
        }),
      },
    });
    const res: any = await controller.parse(
      { user },
      { text: '8810 firmaga 5 mln 400 naqd berildi' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'market_payment',
      amount: 5_400_000,
      method: 'cash',
      category_id: null,
    });
    expect(res.data.counterparty_match).toEqual({
      kind: 'switched',
      operation: 'market_payment',
      types: ['market'],
    });
    // Yakuniy tur avval; boshqa turdagi (telefon bo'yicha) — keyin, `weak`
    // (nomi mos emas — bot o'zi tanlamaydi).
    expect(res.data.candidates).toEqual([
      { type: 'market', id: '88', name: '8810', balance: -1_200_000 },
      { type: 'courier', id: '5', name: 'Jasur', balance: null, weak: true },
    ]);
    // Takroriy amal tekshiruvi yakuniy amal bilan.
    expect(precheckOps).toEqual(['market_payment']);
  });

  it('⭐ xarajat + nom kuryerda — chiqim kirimga AYLANMAYDI (izoh); AI usulni bermasa — matndan «naqd»', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          method: null,
          category_id: null,
          counterparty_name: 'Jasur',
        }),
      identity: {
        'identity.market.find_all': () => ({ data: { items: [] } }),
        'identity.courier.find_all': () => ({
          data: { items: [{ id: '5', name: 'Jasur Aliyev' }] },
        }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'Jasurga 300 ming naqd berildi' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'expense',
      method: 'cash',
    });
    expect(res.data.counterparty_match).toEqual({
      kind: 'other_type',
      operation: 'expense',
      types: ['courier'],
    });
    expect(res.data.candidates).toEqual([
      { type: 'courier', id: '5', name: 'Jasur Aliyev', balance: null },
    ]);
  });

  it('kuryerdan qabul, nom filialda — filialdan qabul (ikkalasi kirim); o`z turida topilsa — boshqasi qidirilmaydi', async () => {
    const moved = make({
      ai: () =>
        okProposal({
          operation: 'courier_receive',
          category_id: null,
          counterparty_name: 'Chilonzor',
        }),
      identity: {
        'identity.courier.find_all': () => ({ data: { items: [] } }),
        'identity.market.find_all': () => ({ data: { items: [] } }),
      },
      branch: {
        'branch.find_all': () => ({
          data: { items: [{ id: '3', name: 'Chilonzor filiali' }] },
        }),
      },
    });
    const r1: any = await moved.controller.parse(
      { user },
      { text: 'Chilonzordan 900 ming' },
      undefined,
    );
    expect(r1.data.proposal.operation).toBe('branch_receive');
    expect(r1.data.counterparty_match).toMatchObject({ kind: 'switched' });

    const own = make({
      ai: () =>
        okProposal({
          operation: 'courier_receive',
          category_id: null,
          counterparty_name: 'Jasur',
        }),
      identity: {
        'identity.courier.find_all': () => ({
          data: { items: [{ id: '5', name: 'Jasur' }] },
        }),
      },
    });
    const r2: any = await own.controller.parse(
      { user },
      { text: 'Jasur 2 mln topshirdi' },
      undefined,
    );
    expect(r2.data.proposal.operation).toBe('courier_receive');
    expect(r2.data.counterparty_match).toBeNull();
    expect(
      searches(own.identity.send, 'identity.market.find_all'),
    ).toHaveLength(0);
    expect(searches(own.branch.send, 'branch.find_all')).toHaveLength(0);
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
    expect(searches(identity.send, 'identity.courier.find_all')[0][1]).toEqual({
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
      searches(market.identity.send, 'identity.market.find_all')[0][1].query,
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
    expect(searches(branch.branch.send, 'branch.find_all')[0][1].query).toEqual(
      {
        search: 'Chilonzor',
        page: 1,
        limit: 5,
        status: 'active',
      },
    );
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

describe('«Farg`ona - 8810» va xato yozilgan nom (ega 2026-12-17)', () => {
  it('dashPair: chapda kimdan, o`ngda market (raqam ham); summa va usul so`zlari tashlanadi', () => {
    expect(dashPair("Farg'ona - 8810 500 ming click")).toEqual({
      from: "Farg'ona",
      to: '8810',
    });
    expect(dashPair("500 ming Farg'ona → 8810")).toEqual({
      from: "Farg'ona",
      to: '8810',
    });
    expect(dashPair('Jasur->Alion 300k')).toEqual({
      from: 'Jasur',
      to: 'Alion',
    });
    expect(dashPair('Baraka MChJ ga ijara 2 mln')).toBeNull();
    expect(dashPair('500 - 300')).toBeNull();
  });

  it('nameSimilarity / isStrongNameMatch: tutuq belgisi, kirill, xato harf', () => {
    expect(isStrongNameMatch("Farg'ona", 'Fargʻona filiali')).toBe(true);
    expect(isStrongNameMatch('Фарғона', "Farg'ona")).toBe(true);
    expect(nameSimilarity('Fargona', 'Fargʻona filiali')).toBe(1);
    expect(nameSimilarity('Fargana', "Farg'ona")).toBeGreaterThanOrEqual(0.8);
    expect(nameSimilarity('Andjon', 'Andijon')).toBeGreaterThanOrEqual(0.8);
    expect(nameSimilarity('Jasr', 'Jasur Aliyev')).toBeGreaterThanOrEqual(0.6);
    expect(nameSimilarity('Toshkent', "Farg'ona")).toBeLessThan(0.6);
  });

  it('⭐ resolveTransferOperation: kimdan kuryer / filialda — o`sha qabul', () => {
    expect(
      resolveTransferOperation({
        operation: 'courier_receive',
        strong: ['branch'],
      }),
    ).toEqual({
      operation: 'branch_receive',
      match: {
        kind: 'switched',
        operation: 'branch_receive',
        types: ['branch'],
      },
    });
    expect(
      resolveTransferOperation({
        operation: 'branch_receive',
        strong: ['branch', 'market'],
      }),
    ).toEqual({ operation: 'branch_receive', match: null });
    // topilmadi — AI qabul turi; qabul bo'lmasa — kuryerdan qabul
    expect(
      resolveTransferOperation({ operation: 'market_payment', strong: [] }),
    ).toEqual({ operation: 'courier_receive', match: null });
    expect(
      resolveTransferOperation({
        operation: 'expense',
        strong: ['courier', 'branch'],
      }).match,
    ).toMatchObject({ kind: 'ambiguous', types: ['courier', 'branch'] });
  });

  it('⭐ parse «Farg`ona - 8810 500 ming click»: AI market_name bermasa — matndan, ro`yxat bilan tasdiqlanib; filialdan qabul + marketga o`tkazma', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'market_payment',
          amount: 500_000,
          method: 'card',
          category_id: null,
          counterparty_name: '8810',
          market_name: null,
          comment: null,
        }),
      identity: {
        'identity.market.find_all': (p: any) => ({
          data: {
            items:
              p.query.search === '8810' ? [{ id: '88', name: '8810' }] : [],
          },
        }),
        'identity.courier.find_all': () => ({ data: { items: [] } }),
      },
      branch: {
        'branch.find_all': (p: any) => ({
          data: {
            items: p.query.search
              ? []
              : [
                  { id: '3', name: 'Fargʻona filiali' },
                  { id: '4', name: 'Andijon filiali' },
                ],
          },
        }),
      },
    });
    const res: any = await controller.parse(
      { user },
      { text: "Farg'ona - 8810 500 ming click" },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'branch_receive',
      method: 'card_to_market',
      counterparty_name: "Farg'ona",
      market_name: '8810',
      category_id: null,
    });
    expect(res.data.candidates[0]).toEqual({
      type: 'branch',
      id: '3',
      name: 'Fargʻona filiali',
      balance: null,
    });
    expect(res.data.market_candidates).toEqual([
      { type: 'market', id: '88', name: '8810', balance: null },
    ]);
    expect(res.data.counterparty_match).toMatchObject({
      kind: 'switched',
      operation: 'branch_receive',
    });
  });

  it('juftlik ro`yxatda tasdiqlanmasa — AI natijasi o`zgarmaydi', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          category_id: '11',
          counterparty_name: 'Baraka',
          market_name: null,
        }),
      identity: {
        'identity.market.find_all': () => ({ data: { items: [] } }),
        'identity.courier.find_all': () => ({ data: { items: [] } }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'Baraka - ijara 2 mln naqd' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'expense',
      method: 'cash',
      market_name: null,
    });
    expect(res.data.market_candidates).toEqual([]);
  });

  it('⭐ candidates: xato nom («Fargona») — eng yaqin nomlar; qidiruvsiz — nom bo`yicha sahifa', async () => {
    const branches = [
      { id: '5', name: 'Toshkent' },
      { id: '3', name: 'Fargʻona filiali' },
      { id: '4', name: 'Andijon' },
    ];
    const { controller } = make({
      branch: {
        'branch.find_all': (p: any) => ({
          data: { items: p.query.search ? [] : branches },
        }),
      },
    });
    const fuzzy: any = await controller.candidates(
      { user },
      { type: 'branch', search: 'Fargonna' },
    );
    expect(fuzzy.data.items.map((i: any) => i.name)).toEqual([
      'Fargʻona filiali',
    ]);
    const list: any = await controller.candidates({ user }, { type: 'branch' });
    expect(list.data).toMatchObject({ page: 1, has_more: false });
    expect(list.data.items.map((i: any) => i.name)).toEqual([
      'Andijon',
      'Fargʻona filiali',
      'Toshkent',
    ]);
  });
});

describe('staging sinovi 2026-12-17: o`tkazma himoyasi va qisqargan nom', () => {
  const t = { text: "Farg'ona - 8810 500 ming click" };
  it('⭐ acceptsTransfer: faqat kimdan + qabul turi + card_to_market, «naqd» siz', () => {
    const ok = {
      ...t,
      operation: 'branch_receive' as const,
      method: 'card_to_market',
      counterparty_name: "Farg'ona",
      market_name: '8810',
    };
    expect(acceptsTransfer(ok)).toBe(true);
    // oddiy marketga to'lov — AI market_name ni ham to'ldirgan
    expect(
      acceptsTransfer({
        ...ok,
        operation: 'market_payment',
        method: 'cash',
        counterparty_name: 'eBaazar',
        market_name: 'eBaazar',
        text: 'eBaazar ga 15 ming naqd berdim',
      }),
    ).toBe(false);
    expect(acceptsTransfer({ ...ok, counterparty_name: null })).toBe(false);
    expect(acceptsTransfer({ ...ok, counterparty_name: '8810 firma' })).toBe(
      false,
    );
    expect(acceptsTransfer({ ...ok, method: 'card' })).toBe(false);
    expect(acceptsTransfer({ ...ok, operation: 'market_payment' })).toBe(false);
    expect(
      acceptsTransfer({ ...ok, text: "Farg'ona - 8810 500 ming naqd" }),
    ).toBe(false);
  });

  it('⭐ fullNameFromText: matndagi to`liq nom AI qisqartirganidan ustun', () => {
    const row = (name: string) => ({
      type: 'branch' as const,
      id: name,
      name,
      balance: null,
    });
    expect(
      fullNameFromText(
        'Chilonzor filiali (Bahodir) - eBaazar 20 ming click',
        [row('Bahodir'), row('Chilonzor filiali (Bahodir)')],
        'Bahodir',
      ),
    ).toBe('Chilonzor filiali (Bahodir)');
    expect(
      fullNameFromText(
        'Chilonzor filiali Bahodir dan 40 ming naqd oldim',
        [row('Chilonzor filiali (Bahodir)'), row('Chilonzor filiali (test)')],
        'Chilonzor',
      ),
    ).toBe('Chilonzor filiali (Bahodir)');
    expect(
      fullNameFromText(
        'TEST Claude Rizo Kuryer dan 50 ming naqd oldim',
        [row('TEST Claude Rizo Filial Kuryer'), row('TEST Claude Rizo Kuryer')],
        'Rizo',
      ),
    ).toBe('TEST Claude Rizo Kuryer');
    // qo'shimcha bilan: «Chilonzor filialidan»
    expect(
      fullNameFromText(
        'Chilonzor filialidan 40 ming oldim',
        [row('Chilonzor filiali'), row('Yunusobod filiali')],
        'Chilonzor',
      ),
    ).toBe('Chilonzor filiali');
    // matnda to'liq nom yo'q / AI nomi allaqachon to'liq — o'zgarmaydi
    expect(
      fullNameFromText(
        'Rizo dan 50 ming',
        [row('TEST Claude Rizo Kuryer')],
        'Rizo',
      ),
    ).toBeNull();
    expect(
      fullNameFromText('Bahodir dan 10 ming', [row('Bahodir')], 'Bahodir'),
    ).toBeNull();
  });

  it('⭐ parse «eBaazar ga 15 ming naqd berdim»: AI market_name bersa ham — oddiy marketga to`lov', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'market_payment',
          amount: 15_000,
          method: 'cash',
          category_id: null,
          counterparty_name: 'eBaazar',
          market_name: 'eBaazar',
          comment: null,
        }),
      identity: {
        'identity.market.find_all': () => ({
          data: { items: [{ id: '77', name: 'eBaazar' }] },
        }),
        'identity.courier.find_all': () => ({ data: { items: [] } }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'eBaazar ga 15 ming naqd berdim' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'market_payment',
      method: 'cash',
      counterparty_name: 'eBaazar',
      market_name: null,
    });
    expect(res.data.market_candidates).toEqual([]);
    expect(res.data.candidates[0]).toMatchObject({ type: 'market', id: '77' });
  });

  it('parse: AI «Bahodir» deb qisqartirsa — matndagi «Chilonzor filiali (Bahodir)»', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'branch_receive',
          amount: 20_000,
          method: 'card_to_market',
          category_id: null,
          counterparty_name: 'Bahodir',
          market_name: 'eBaazar',
          comment: null,
        }),
      identity: {
        'identity.market.find_all': () => ({
          data: { items: [{ id: '77', name: 'eBaazar' }] },
        }),
        'identity.courier.find_all': () => ({ data: { items: [] } }),
      },
      branch: {
        'branch.find_all': () => ({
          data: {
            items: [
              { id: '1', name: 'Bahodir' },
              { id: '2', name: 'Chilonzor filiali (Bahodir)' },
            ],
          },
        }),
      },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'Chilonzor filiali (Bahodir) - eBaazar 20 ming click' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'branch_receive',
      method: 'card_to_market',
      counterparty_name: 'Chilonzor filiali (Bahodir)',
      market_name: 'eBaazar',
    });
  });
});

describe('kontragent nomi → amal turi (ega 2026-12-17)', () => {
  it('isStrongNameMatch: yaxlit so`z, qo`shimchasiz, umumiy so`zsiz; telefon bo`yicha topilgani — mos emas', () => {
    expect(isStrongNameMatch('8810', '8810')).toBe(true);
    expect(isStrongNameMatch('8810 firmaga', '8810 Market')).toBe(true);
    expect(isStrongNameMatch('8810ga', '8810')).toBe(true);
    expect(isStrongNameMatch('Jasurdan', 'Jasur Aliyev')).toBe(true);
    expect(isStrongNameMatch('«Alion»', 'alion')).toBe(true);
    expect(isStrongNameMatch('8810', 'Jasur')).toBe(false);
    expect(isStrongNameMatch('Jas', 'Jasur')).toBe(false);
    expect(isStrongNameMatch('', 'Jasur')).toBe(false);
    expect(isStrongNameMatch('market', 'Alion market')).toBe(false);
  });

  it('⭐ (ega 2026-12-18) bo`sh joy farqi — bitta nom: «Baraka shop» = «Barakashop»', () => {
    expect(isStrongNameMatch('Baraka shop', 'Barakashop')).toBe(true);
    expect(isStrongNameMatch('Baraka shopga', 'Barakashop')).toBe(true);
    expect(isStrongNameMatch('Barakashopga', 'Baraka Shop')).toBe(true);
    expect(isStrongNameMatch('Барака шоп', 'Barakashop')).toBe(true);
    // Faqat boshi mos — boshqa nom bo'lishi mumkin (o'zi tanlamaydi).
    expect(isStrongNameMatch('Baraka MChJ', 'Barakashop')).toBe(false);
    expect(isStrongNameMatch('Baraka', 'Barakashop')).toBe(false);
    expect(isStrongNameMatch('Ali on', 'Alion market')).toBe(true);
    expect(isStrongNameMatch('A li', 'Ali')).toBe(false);
  });

  it('⭐ resolveCounterpartyOperation: yo`nalish saqlanadi', () => {
    const r = (
      operation: any,
      strong: any[],
      over: { category_id?: string | null; searched?: boolean } = {},
    ) =>
      resolveCounterpartyOperation({
        operation,
        category_id: over.category_id ?? null,
        strong,
        searched: over.searched ?? true,
      });
    // chiqim → chiqim
    expect(r('expense', ['market']).operation).toBe('market_payment');
    // AI kategoriya tanlagan xarajat — o'zgarmaydi, izoh
    expect(r('expense', ['market'], { category_id: '11' })).toEqual({
      operation: 'expense',
      match: { kind: 'other_type', operation: 'expense', types: ['market'] },
    });
    // chiqim kirimga aylanmaydi
    expect(r('expense', ['courier']).operation).toBe('expense');
    expect(r('expense', ['branch']).operation).toBe('expense');
    expect(r('market_payment', ['courier'])).toMatchObject({
      operation: 'market_payment',
      match: { kind: 'other_type' },
    });
    // kirim ↔ kirim
    expect(r('courier_receive', ['branch']).operation).toBe('branch_receive');
    expect(r('branch_receive', ['courier']).operation).toBe('courier_receive');
    // noma'lum — topilgan tur
    expect(r('unknown', ['courier']).operation).toBe('courier_receive');
    // bir nechta tur — o'zgarmaydi
    expect(r('expense', ['market', 'courier'])).toEqual({
      operation: 'expense',
      match: {
        kind: 'ambiguous',
        operation: 'expense',
        types: ['market', 'courier'],
      },
    });
    // o'z turida bor — izohsiz
    expect(r('market_payment', ['market', 'courier']).match).toBeNull();
    // topilmadi: faqat xarajatda va qidiruv xatosiz bo'lsa
    expect(r('expense', []).match).toEqual({
      kind: 'not_found',
      operation: 'expense',
      types: [],
    });
    expect(r('expense', [], { searched: false }).match).toBeNull();
    expect(r('market_payment', []).match).toBeNull();
  });

  it('inferMethodFromText: faqat bitta aniq so`z', () => {
    expect(inferMethodFromText('Ofis uchun suv 150 ming naqd', 'expense')).toBe(
      'cash',
    );
    expect(inferMethodFromText('Alionga kartadan 300k', 'market_payment')).toBe(
      'card',
    );
    expect(inferMethodFromText('click orqali', 'courier_receive')).toBe('card');
    expect(inferMethodFromText('kartadan naqd yechdim', 'expense')).toBeNull();
    expect(inferMethodFromText('naqd', 'card_convert')).toBeNull();
    expect(inferMethodFromText('ijara 2 mln', 'expense')).toBeNull();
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
    // bitta so'z — qo'shimchasiz o'zak oxirida
    expect(counterpartySearchTerms('Jasurdan')).toEqual(['Jasurdan', 'Jasur']);
    expect(counterpartySearchTerms('8810ga')).toEqual(['8810ga', '8810']);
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

describe('yaqin nom — kirill / harf xatosi (staging 2026-12-18)', () => {
  it('isNearNameMatch: kirill va bitta harf xatosi — ha; faqat boshi mos yoki qisqa — yo`q', () => {
    expect(isNearNameMatch('Эбазар', 'eBaazar')).toBe(true);
    expect(isNearNameMatch('Эбазарга', 'eBaazar')).toBe(true);
    expect(isNearNameMatch('ebazar', 'eBaazar Shop')).toBe(true);
    expect(isNearNameMatch('Andjon', 'Andijon filiali')).toBe(true);
    expect(isNearNameMatch('Jasr', 'Jasur Aliyev')).toBe(true);
    expect(isNearNameMatch('Ali', 'Alion')).toBe(false);
    expect(isNearNameMatch('Jas', 'Jasur')).toBe(false);
    expect(isNearNameMatch('qorovul', 'eBaazar')).toBe(false);
    expect(isNearNameMatch('Toshkent', "Farg'ona")).toBe(false);
    expect(isNearNameMatch('', 'eBaazar')).toBe(false);
  });

  it('⭐ resolveCounterpartyOperation: aniq mos yo`q — yaqin nom xuddi aniqdek, `near: true` bilan', () => {
    const r = (
      operation: any,
      strong: any[],
      near: any[],
      category_id: string | null = null,
    ) =>
      resolveCounterpartyOperation({
        operation,
        category_id,
        strong,
        near,
        searched: true,
      });
    expect(r('expense', [], ['market'])).toEqual({
      operation: 'market_payment',
      match: {
        kind: 'switched',
        operation: 'market_payment',
        types: ['market'],
        near: true,
      },
    });
    // kategoriya tanlangan xarajat — o'zgarmaydi, «topilmadi» emas
    expect(r('expense', [], ['market'], '11')).toEqual({
      operation: 'expense',
      match: {
        kind: 'other_type',
        operation: 'expense',
        types: ['market'],
        near: true,
      },
    });
    // chiqim kirimga aylanmaydi
    expect(r('expense', [], ['courier']).operation).toBe('expense');
    expect(r('expense', [], ['market', 'courier']).match).toMatchObject({
      kind: 'ambiguous',
      near: true,
    });
    // aniq mos bo'lsa — yaqin nom e'tiborga olinmaydi (bayroqsiz)
    expect(r('expense', ['courier'], ['market'])).toEqual({
      operation: 'expense',
      match: { kind: 'other_type', operation: 'expense', types: ['courier'] },
    });
    // (ega 2026-12-19) o'z turida yaqin — «… deb tushunildi» izohi
    expect(r('market_payment', [], ['market'])).toEqual({
      operation: 'market_payment',
      match: {
        kind: 'guessed',
        operation: 'market_payment',
        types: ['market'],
        near: true,
      },
    });
    expect(r('market_payment', ['market']).match).toBeNull();
    // hech narsa — avvalgidek not_found
    expect(r('expense', [], []).match).toEqual({
      kind: 'not_found',
      operation: 'expense',
      types: [],
    });
  });

  it('⭐ parse «Эбазарга ўн беш минг бердим»: market «eBaazar» — marketga to`lov, nomzod eBaazar', async () => {
    const markets = [
      { id: '77', name: 'eBaazar' },
      { id: '78', name: 'Barakashop' },
    ];
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          amount: 15_000,
          method: null,
          category_id: null,
          counterparty_name: 'Эбазар',
          comment: null,
        }),
      identity: {
        // Bazadagi ILIKE kirillni topmaydi — ro'yxatdan yaqin nom.
        'identity.market.find_all': (p: any) => ({
          data: { items: p?.query?.search ? [] : markets },
        }),
        'identity.courier.find_all': () => ({ data: { items: [] } }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'Эбазарга ўн беш минг бердим' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'market_payment',
      category_id: null,
      amount: 15_000,
    });
    expect(res.data.counterparty_match).toEqual({
      kind: 'switched',
      operation: 'market_payment',
      types: ['market'],
      near: true,
    });
    expect(res.data.candidates).toEqual([
      { type: 'market', id: '77', name: 'eBaazar', balance: null },
    ]);
  });
});

describe('egasining cheklari — hurmat so`zlari va o`xshash nomzod (staging 2026-12-18)', () => {
  it('⭐ «aka», «opa» — nom emas: «Ramzi aka» = «Ramzi Karimov»; «Kamol aka» ≠ «… Shodiyor aka»', () => {
    expect(isStrongNameMatch('Ramzi aka', 'Ramzi Karimov')).toBe(true);
    expect(isStrongNameMatch('Рамзи ака', 'Ramzi Karimov')).toBe(true);
    expect(isStrongNameMatch('Dilnoza opa', 'Dilnoza')).toBe(true);
    expect(
      isStrongNameMatch('Shodiyor aka', 'Toshkent shahar Shodiyor aka'),
    ).toBe(true);
    expect(isStrongNameMatch('Kamol aka', 'Toshkent shahar Shodiyor aka')).toBe(
      false,
    );
    expect(
      nameSimilarity('Kamol aka', 'Toshkent shahar Shodiyor aka'),
    ).toBeLessThan(NAME_SIMILARITY_MIN);
    expect(
      nameSimilarity('камол ака', 'Toshkent shahar Shodiyor aka'),
    ).toBeLessThan(NAME_SIMILARITY_MIN);
    expect(isNearNameMatch('Kamol aka', 'Toshkent shahar Shodiyor aka')).toBe(
      false,
    );
    // «aka» bilan boshlanadigan nom — o'chirilmaydi
    expect(isStrongNameMatch('Akademiya', 'Akademiya market')).toBe(true);
    expect(isStrongNameMatch('Akademiya', 'Shodiyor aka')).toBe(false);
    // faqat hurmat so'zi — hech kimga mos emas
    expect(isStrongNameMatch('aka', 'Toshkent shahar Shodiyor aka')).toBe(
      false,
    );
    // egasining izoh uslubi: «kim - qaysi market», defis bo'shliqsiz
    expect(dashPair('ramzi aka-5555')).toEqual({
      from: 'ramzi aka',
      to: '5555',
    });
    expect(dashPair('firdavs aka-mobimax')).toEqual({
      from: 'firdavs aka',
      to: 'mobimax',
    });
  });

  it('⭐ parse «25 млн камол ака»: filial «… Shodiyor aka» faqat «aka» bilan — nomzod EMAS', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'branch_receive',
          amount: 25_000_000,
          method: 'cash',
          category_id: null,
          counterparty_name: 'Kamol aka',
          comment: null,
        }),
      identity: {
        'identity.market.find_all': () => ({ data: { items: [] } }),
        'identity.courier.find_all': () => ({ data: { items: [] } }),
      },
      branch: {
        'branch.find_all': (p: any) => ({
          data: {
            items: p.query.search
              ? []
              : [
                  { id: '10', name: 'Toshkent shahar Shodiyor aka' },
                  { id: '11', name: 'Shahriyor Xorazm' },
                ],
          },
        }),
      },
    });
    const res: any = await controller.parse(
      { user },
      { text: '25 млн камол ака' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'branch_receive',
      amount: 25_000_000,
    });
    expect(res.data.candidates).toEqual([]);
  });

  it('⭐ o`xshash, lekin mos emas («Firdavs» ~ «Firdavsiy savdo», qidiruvda qisman «Ramziddin») — `weak: true`', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          amount: 1_696_000,
          method: 'card',
          category_id: null,
          counterparty_name: 'Firdavs',
          comment: null,
        }),
      identity: {
        'identity.market.find_all': (p: any) => ({
          data: {
            items: p?.query?.search
              ? []
              : [
                  { id: '9', name: 'Firdavsiy savdo' },
                  { id: '8', name: 'Barakashop' },
                ],
          },
        }),
        'identity.courier.find_all': (p: any) => ({
          data: {
            items:
              p?.query?.search === 'Ramzi'
                ? [{ id: '5', name: 'Ramziddin' }]
                : [],
          },
        }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'Firdavsga kartadan' },
      undefined,
    );
    expect(res.data.proposal.operation).toBe('expense');
    expect(res.data.candidates).toEqual([
      {
        type: 'market',
        id: '9',
        name: 'Firdavsiy savdo',
        balance: null,
        weak: true,
      },
    ]);
    // bot tahririda qidiruv: qisman mos — weak
    const partial: any = await controller.candidates({ user }, {
      type: 'courier',
      search: 'Ramzi',
    } as any);
    expect(partial.data.items).toEqual([
      {
        type: 'courier',
        id: '5',
        name: 'Ramziddin',
        balance: null,
        weak: true,
      },
    ]);
  });

  it('⭐ parse «ramzi aka-5555» (chek, summa chekda): kuryer «Ramzi Karimov» → market «5555» o`tkazma', async () => {
    const { controller } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          amount: null,
          method: 'card',
          category_id: null,
          counterparty_name: 'ramzi aka',
          market_name: null,
          comment: null,
        }),
      identity: {
        'identity.market.find_all': (p: any) => ({
          data: {
            items:
              p?.query?.search === '5555' ? [{ id: '55', name: '5555' }] : [],
          },
        }),
        'identity.courier.find_all': (p: any) => ({
          data: {
            items:
              p?.query?.search === 'ramzi'
                ? [{ id: '21', name: 'Ramzi Karimov' }]
                : [],
          },
        }),
      },
      branch: { 'branch.find_all': () => ({ data: { items: [] } }) },
    });
    const res: any = await controller.parse(
      { user },
      { text: 'ramzi aka-5555' },
      undefined,
    );
    expect(res.data.proposal).toMatchObject({
      operation: 'courier_receive',
      method: 'card_to_market',
      counterparty_name: 'ramzi aka',
      market_name: '5555',
      category_id: null,
    });
    expect(res.data.candidates[0]).toEqual({
      type: 'courier',
      id: '21',
      name: 'Ramzi Karimov',
      balance: null,
    });
    expect(res.data.market_candidates).toEqual([
      { type: 'market', id: '55', name: '5555', balance: null },
    ]);
  });
});

describe('PDF chek (ega 2026-12-18)', () => {
  afterEach(() => {
    setPdfRendererForTesting(null);
    setSharpForTesting(undefined);
  });
  // 1×1 PNG
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');

  it('⭐ PDF → 1-sahifa PNG: AI ga image/png, sha256 PNG dan; octet-stream ham; o`qilmasa — 400', async () => {
    setSharpForTesting(null);
    const rendered: Buffer[] = [];
    setPdfRendererForTesting((pdf) => {
      rendered.push(pdf);
      return Promise.resolve(PNG);
    });
    const { controller, ai } = make({
      ai: () =>
        okProposal({
          operation: 'expense',
          amount: null,
          method: 'card',
          category_id: '14',
          counterparty_name: null,
        }),
    });
    const res: any = await controller.parse(
      { user },
      { text: 'ofis ijarasi' },
      { buffer: PDF, mimetype: 'application/pdf', size: PDF.length },
    );
    expect(rendered).toEqual([PDF]);
    const payload = ai!.send.mock.calls[0][1] as any;
    expect(payload.media_type).toBe('image/png');
    expect(Buffer.from(payload.image_base64, 'base64').subarray(0, 4)).toEqual(
      PNG.subarray(0, 4),
    );
    expect(res.data.photo_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Telegram ba'zan turisiz (octet-stream) beradi — mazmuni PDF bo'lsa yetadi.
    await controller.parse(
      { user },
      { text: 'ofis ijarasi' },
      { buffer: PDF, mimetype: 'application/octet-stream', size: PDF.length },
    );
    expect(rendered).toHaveLength(2);

    setPdfRendererForTesting(() => Promise.resolve(null));
    await expect(
      controller.parse(
        { user },
        { text: 'ofis ijarasi' },
        { buffer: PDF, mimetype: 'application/pdf', size: PDF.length },
      ),
    ).rejects.toThrow("PDF chekni o'qib bo'lmadi");

    // (2026-12-18 staging sinovi) PDF deb e'lon qilingan, mazmuni boshqa —
    // «faqat rasm» emas, PDF o'qilmadi deb aytiladi.
    await expect(
      controller.parse(
        { user },
        { text: 'ofis ijarasi' },
        {
          buffer: Buffer.from('hello'),
          mimetype: 'application/pdf',
          size: 5,
        },
      ),
    ).rejects.toThrow("PDF chekni o'qib bo'lmadi");

    // Boshqa tur (masalan, .docx) — xabarda PDF ham bor.
    await expect(
      controller.parse(
        { user },
        { text: 'ofis ijarasi' },
        {
          buffer: Buffer.from('PK\x03\x04docx'),
          mimetype:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          size: 9,
        },
      ),
    ).rejects.toThrow('Faqat JPG, PNG, WebP rasm yoki PDF qabul qilinadi');
  });
});

describe('ovozli buyruq — transcribe (ega 2026-12-18)', () => {
  const ogg = () => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(3_000)]);
  const transcribeHandler = Object.getOwnPropertyDescriptor(
    CashAssistantGatewayController.prototype,
    'transcribe',
  )?.value as () => unknown;

  it('`required` belgisi — faqat yoqilgan bot tokeni (parse bilan bir xil)', () => {
    expect(new Reflector().get(BOT_CASHIER_ROUTE_KEY, transcribeHandler)).toBe(
      'required',
    );
  });

  it('⭐ ovoz ai-service’ga base64 bilan, matn qaytadi; hech narsa yozilmaydi', async () => {
    const t = make({
      ai: () => ({
        ok: true,
        text: 'Baraka MChJ ga ijara ikki million naqd',
        language: 'uzb',
        language_probability: 0.9,
        duration_seconds: 4,
        model: 'scribe_v2',
      }),
    });
    const audio = ogg();
    const res = await t.controller.transcribe(
      { user },
      {
        buffer: audio,
        mimetype: 'audio/ogg',
        size: audio.length,
      },
    );
    expect(res.data).toEqual({
      text: 'Baraka MChJ ga ijara ikki million naqd',
      language: 'uzb',
      duration_seconds: 4,
    });
    const [[pattern, payload]] = t.ai!.send.mock.calls as Array<[Pattern, any]>;
    expect(pattern).toEqual({ cmd: 'ai.speech.transcribe' });
    expect(payload).toMatchObject({
      audio_base64: audio.toString('base64'),
      mime: 'audio/ogg',
      requester: { id: '7', roles: ['admin'] },
    });
    expect(typeof payload.deadline_at).toBe('number');
    // Kassaga hech narsa yozilmaydi — faqat karta va xodim nomlari o'qiladi.
    expect(
      (t.finance.send.mock.calls as Array<[Pattern, any]>).map(([p]) => p.cmd),
    ).toEqual(['finance.cashbox.cards.list', 'finance.salary.list']);
  });

  it('`audio/ogg; codecs=opus` ham qabul qilinadi', async () => {
    const t = make({ ai: () => ({ ok: true, text: 'x', language: null }) });
    const audio = ogg();
    await t.controller.transcribe(
      { user },
      {
        buffer: audio,
        mimetype: 'audio/ogg; codecs=opus',
        size: audio.length,
      },
    );
    const payload = (t.ai!.send.mock.calls[0] as [Pattern, any])[1];
    expect(payload.mime).toBe('audio/ogg');
  });

  it.each([
    ['disabled', { ok: false, reason: 'disabled' }],
    ['invalid_audio', { ok: false, reason: 'invalid_audio' }],
  ])('AI %s — 200, `text: null` va `error`', async (reason, answer) => {
    const t = make({ ai: () => answer });
    const audio = ogg();
    const res = await t.controller.transcribe(
      { user },
      {
        buffer: audio,
        mimetype: 'audio/ogg',
        size: audio.length,
      },
    );
    expect(res.data).toEqual({ text: null, error: reason });
  });

  it('AI ulanmagan — disabled; RMQ xatosi — network', async () => {
    const audio = ogg();
    const file = { buffer: audio, mimetype: 'audio/ogg', size: audio.length };
    const none = make({ ai: null });
    expect((await none.controller.transcribe({ user }, file)).data).toEqual({
      text: null,
      error: 'disabled',
    });
    const broken = make({
      ai: () => {
        throw new Error('rmq');
      },
    });
    broken.ai!.send.mockImplementation(() =>
      throwError(() => new Error('rmq')),
    );
    expect((await broken.controller.transcribe({ user }, file)).data).toEqual({
      text: null,
      error: 'network',
    });
  });

  it('fayl yo‘q / ovoz emas — 400, AI chaqirilmaydi', async () => {
    const t = make({});
    await expect(t.controller.transcribe({ user }, undefined)).rejects.toThrow(
      'Ovozli xabar (audio) kerak',
    );
    await expect(
      t.controller.transcribe(
        { user },
        {
          buffer: jpeg(),
          mimetype: 'image/jpeg',
          size: 10,
        },
      ),
    ).rejects.toThrow('Faqat ovozli xabar qabul qilinadi');
    expect(t.ai!.send).not.toHaveBeenCalled();
  });
});

describe('qaysi karta (ega 2026-12-19) — parse', () => {
  const people = [
    ...cards,
    {
      id: '23',
      name: 'Kamola',
      last4: '7788',
      bank_name: null,
      is_default: false,
      is_active: true,
    },
  ];
  const listOf =
    (rows: Array<{ id: string; name: string }>) =>
    ({ query }: { query: { search?: string } }) => ({
      data: {
        items: rows.filter(
          (r) =>
            !query.search ||
            r.name.toLowerCase().includes(query.search.toLowerCase()),
        ),
      },
    });
  const run = async (
    text: string,
    ai: Record<string, unknown>,
    couriers: Array<{ id: string; name: string }> = [],
  ) => {
    const t = make({
      finance: {
        'finance.cashbox.cards.list': () => ({ data: { cards: people } }),
      },
      identity: {
        'identity.market.find_all': listOf([]),
        'identity.courier.find_all': listOf(couriers),
      },
      branch: { 'branch.find_all': listOf([]) },
      ai: () => okProposal(ai),
    });
    const res = await t.controller.parse({ user }, { text }, undefined);
    return { ...t, data: res.data };
  };

  it('⭐ AI o`zi tanlagan karta matnda yo`q — bo`shatiladi, sababi qaytadi', async () => {
    const { data } = await run('ijara 2 mln kartadan', {
      method: 'card',
      card_id: '21',
      counterparty_name: null,
    });
    expect(data.proposal?.card_id).toBeNull();
    expect(data.card_match).toEqual({
      card: { reason: 'unnamed', card_ids: ['21'] },
    });
    expect(data.name_conflict).toBeNull();
  });

  it('⭐ «Kamola kartasidan» — karta tanlanadi, «Kamola» firma deb yozilmaydi', async () => {
    const { data, identity } = await run('Kamola kartasidan 500 ming ijara', {
      method: null,
      card_id: '23',
      counterparty_name: 'Kamola',
    });
    expect(data.proposal).toMatchObject({
      operation: 'expense',
      method: 'card',
      card_id: '23',
      counterparty_name: null,
    });
    expect(data.card_match).toBeNull();
    expect(data.counterparty_match).toBeNull();
    expect(searches(identity.send, 'identity.market.find_all')).toEqual([]);
    expect(searches(identity.send, 'identity.courier.find_all')).toEqual([]);
  });

  it('⭐ «Kamoladan 500 ming oldim» — kuryer ham, karta ham bor → name_conflict', async () => {
    const ai = {
      operation: 'courier_receive',
      method: null,
      category_id: null,
      counterparty_name: 'Kamola',
      comment: null,
    };
    const couriers = [{ id: '31', name: 'Kamola Karimova' }];
    const { data } = await run('Kamoladan 500 ming oldim', ai, couriers);
    expect(data.name_conflict).toEqual({
      name: 'Kamola',
      direction: 'from',
      card_ids: ['23'],
      types: ['courier'],
    });
    // Odam ekani aytilgan — savol yo'q.
    const clear = await run('kuryer Kamoladan 500 ming oldim', ai, couriers);
    expect(clear.data.name_conflict).toBeNull();
  });

  it('⭐ «Kamoladan Humoga 500 ming» — AI o`tkazma dedi, shu nomli kuryer bor → so`raladi (nomzodi bilan)', async () => {
    const ai = {
      operation: 'card_transfer',
      method: null,
      category_id: null,
      counterparty_name: null,
      from_card_id: '23',
      to_card_id: '22',
    };
    const { data } = await run('Kamoladan Humoga 500 ming', ai, [
      { id: '31', name: 'Kamola Karimova' },
    ]);
    expect(data.proposal).toMatchObject({
      operation: 'card_transfer',
      from_card_id: '23',
      to_card_id: '22',
    });
    expect(data.name_conflict).toEqual({
      name: 'Kamola',
      direction: 'from',
      card_ids: ['23'],
      types: ['courier'],
    });
    expect(data.candidates).toEqual([
      { type: 'courier', id: '31', name: 'Kamola Karimova', balance: null },
    ]);
    // Shu nomli kuryer / filial yo'q — savolsiz.
    expect((await run('Kamoladan Humoga 500 ming', ai)).data).toMatchObject({
      name_conflict: null,
      card_match: null,
    });
  });
});

describe('ovozdan buzilgan nom (ega 2026-12-19): «youme» → «yumii», «yumee»', () => {
  const markets = [
    { id: '31', name: 'YOUME' },
    { id: '32', name: 'Barakashop' },
    { id: '33', name: 'Yomon narx' },
    { id: '34', name: 'eBaazar' },
  ];
  const couriers = [
    { id: '51', name: 'Fatxulla' },
    { id: '52', name: 'Umida' },
  ];
  const branches = [{ id: '3', name: "Farg'ona" }];
  /** Baza qidiruvi — oddiy qism-satr (haqiqiysi kabi). */
  const list = (rows: Array<{ id: string; name: string }>) => (p: any) => ({
    data: {
      items: p.query.search
        ? rows.filter((row) =>
            row.name.toLowerCase().includes(p.query.search.toLowerCase()),
          )
        : rows,
    },
  });
  const setup = (ai: Handler, over: Parameters<typeof make>[0] = {}) =>
    make({
      ai,
      identity: {
        'identity.market.find_all': list(markets),
        'identity.courier.find_all': list(couriers),
      },
      branch: { 'branch.find_all': list(branches) },
      ...over,
    });
  const aiSays = (over: Record<string, unknown>) => () =>
    okProposal({
      operation: 'market_payment',
      amount: 110_000,
      category_id: null,
      comment: null,
      ...over,
    });

  it.each(['yumii', 'yumee', 'yu mi', 'youmi', 'Юми'])(
    '⭐ «%s» — AI ro`yxatdan tanlamasa ham kod YOUME ni topadi',
    async (heard) => {
      const { controller } = setup(aiSays({ counterparty_name: heard }));
      const { data }: any = await controller.parse(
        { user },
        { text: `${heard} degan firmadan 110 ming ayir` },
        undefined,
      );
      const solid = data.candidates.filter((c: any) => !c.weak);
      expect(solid).toEqual([
        { type: 'market', id: '31', name: 'YOUME', balance: null },
      ]);
      expect(data.counterparty_match).toEqual({
        kind: 'guessed',
        operation: 'market_payment',
        types: ['market'],
        near: true,
      });
    },
  );

  it('⭐ AI «firma» uchun xarajat desa ham — market topilgani uchun marketga to`lov', async () => {
    const { controller } = setup(
      aiSays({ operation: 'expense', counterparty_name: 'yumii' }),
    );
    const { data }: any = await controller.parse(
      { user },
      { text: 'yumii firmaga 110 ming berdim' },
      undefined,
    );
    expect(data.proposal.operation).toBe('market_payment');
    expect(data.counterparty_match).toMatchObject({
      kind: 'switched',
      near: true,
    });
  });

  it('⭐ AI ga faqat o`xshash nomlar boradi (tur, id, nom); telefon va boshqa maydon yo`q', async () => {
    const { controller, ai } = setup(aiSays({ counterparty_name: 'yumii' }), {
      identity: {
        'identity.market.find_all': () => ({
          data: {
            items: markets.map((m) => ({
              ...m,
              phone_number: '+998901112233',
            })),
          },
        }),
        'identity.courier.find_all': list(couriers),
      },
    });
    await controller.parse(
      { user },
      { text: 'yumii degan firmadan 110 ming ayir' },
      undefined,
    );
    const payload = (ai!.send.mock.calls as Array<[Pattern, any]>)[0][1];
    expect(payload.names[0]).toEqual({
      type: 'market',
      id: '31',
      name: 'YOUME',
    });
    expect(payload.names.map((n: any) => n.name)).not.toContain('Fatxulla');
    expect(JSON.stringify(payload.names)).not.toContain('998');
  });

  it('⭐ AI ro`yxatdan tanlagani birinchi; talaffuzi uzoq bo`lsa — faqat taklif (`weak`)', async () => {
    const pick = { type: 'market', id: '31', name: 'YOUME' };
    const near = setup(
      aiSays({ counterparty_name: 'jumi', counterparty_ref: pick }),
    );
    const a: any = await near.controller.parse(
      { user },
      { text: 'jumiga 110 ming' },
      undefined,
    );
    expect(a.data.candidates[0]).toEqual({
      type: 'market',
      id: '31',
      name: 'YOUME',
      balance: null,
    });

    const far = setup(
      aiSays({ counterparty_name: 'Samandar', counterparty_ref: pick }),
    );
    const b: any = await far.controller.parse(
      { user },
      { text: 'Samandarga 110 ming' },
      undefined,
    );
    expect(b.data.candidates[0]).toMatchObject({ id: '31', weak: true });
    expect(b.data.counterparty_match).toBeNull();
  });

  it('⭐ aniq yozilgan nom AI tanlovidan ustun', async () => {
    const { controller } = setup(
      aiSays({
        counterparty_name: 'Barakashop',
        counterparty_ref: { type: 'market', id: '31', name: 'YOUME' },
      }),
    );
    const { data }: any = await controller.parse(
      { user },
      { text: 'Barakashopga 110 ming' },
      undefined,
    );
    expect(data.candidates.filter((c: any) => !c.weak)).toEqual([
      { type: 'market', id: '32', name: 'Barakashop', balance: null },
    ]);
    expect(data.counterparty_match).toBeNull();
  });

  it('talaffuzi bir xil ikki market — bot tanlamaydi (ikkalasi ishonchli, admin tanlaydi)', async () => {
    const { controller } = setup(aiSays({ counterparty_name: 'yumii' }), {
      identity: {
        'identity.market.find_all': list([
          ...markets,
          { id: '35', name: 'Yumee' },
        ]),
        'identity.courier.find_all': list(couriers),
      },
    });
    const { data }: any = await controller.parse(
      { user },
      { text: 'yumii ga 110 ming' },
      undefined,
    );
    expect(
      data.candidates.filter((c: any) => !c.weak).map((c: any) => c.id),
    ).toEqual(expect.arrayContaining(['31', '35']));
  });

  it('kuryer va filial nomi ham: «fathulladan», «fargana»', async () => {
    const courier = setup(
      aiSays({ operation: 'courier_receive', counterparty_name: 'fathulla' }),
    );
    const a: any = await courier.controller.parse(
      { user },
      { text: 'fathulladan 500 ming oldim' },
      undefined,
    );
    expect(a.data.candidates[0]).toMatchObject({ id: '51', name: 'Fatxulla' });
    expect(a.data.candidates[0].weak).toBeUndefined();

    const branch = setup(
      aiSays({ operation: 'courier_receive', counterparty_name: 'fargana' }),
    );
    const b: any = await branch.controller.parse(
      { user },
      { text: 'farganadan 500 ming oldim' },
      undefined,
    );
    expect(b.data.proposal.operation).toBe('branch_receive');
    expect(b.data.candidates[0]).toMatchObject({ type: 'branch', id: '3' });
  });

  it('⭐ ovoz: market, filial, kuryer, karta nomlari provayderga boradi; ro`yxat 1 daqiqa qayta so`ralmaydi', async () => {
    const t = setup(() => ({ ok: true, text: 'YOUME ga 110 ming' }));
    const send = () =>
      t.controller.transcribe(
        { user },
        {
          buffer: Buffer.concat([Buffer.from('OggS'), Buffer.alloc(2_000, 3)]),
          mimetype: 'audio/ogg',
          size: 2_004,
        },
      );
    await send();
    await send();
    const payload = (t.ai!.send.mock.calls as Array<[Pattern, any]>)[0][1];
    expect(payload.keyterms).toEqual(
      expect.arrayContaining(['YOUME', 'Fatxulla', "Farg'ona", 'Humo']),
    );
    expect(calls(t.identity.send, 'identity.market.find_all')).toHaveLength(1);
  });

  it('⭐ ro`yxat xizmati ishlamasa — ovoz ham, matn ham baribir ishlaydi', async () => {
    const t = setup(aiSays({ counterparty_name: 'yumii' }), {
      identity: {},
      branch: {},
    });
    const { data }: any = await t.controller.parse(
      { user },
      { text: 'yumii ga 110 ming' },
      undefined,
    );
    expect(data.proposal.operation).toBe('market_payment');
    expect(data.candidates).toEqual([]);
    const payload = (t.ai!.send.mock.calls as Array<[Pattern, any]>)[0][1];
    expect(payload.names).toEqual([]);
  });
});

describe('oddiy gap: maosh / avans va kundalik xarajat (ega 2026-12-19)', () => {
  const allCategories = [
    ...categories,
    {
      id: '14',
      name: 'Ovqatlanish',
      is_deleted: false,
      ledger_category: 'other',
    },
  ];
  const staff = [
    { user_id: '71', name: 'Shaxriyor', balance: 1_500_000 },
    { user_id: '72', name: 'Umida', balance: -50_000 },
    { user_id: '51', name: 'Fatxulla', balance: 0 },
    { user_id: '79', name: 'Eski xodim', balance: 10, is_deleted: true },
  ];
  const named = (rows: Array<{ id: string; name: string }>) => (p: any) => ({
    data: {
      items: p.query.search
        ? rows.filter((row) =>
            row.name.toLowerCase().includes(p.query.search.toLowerCase()),
          )
        : rows,
    },
  });
  const setup = (
    proposal: Record<string, unknown>,
    over: { markets?: Array<{ id: string; name: string }> } = {},
  ) =>
    make({
      ai: () =>
        okProposal({
          operation: 'expense',
          amount: 100_000,
          category_id: null,
          comment: null,
          counterparty_name: null,
          ...proposal,
        }),
      finance: {
        'finance.salary.list': () => ({ data: { rows: staff } }),
        'finance.cashbox.expense_categories.list': () => ({
          data: { items: allCategories },
        }),
      },
      identity: {
        'identity.market.find_all': named(
          over.markets ?? [{ id: '31', name: 'Magazin 24' }],
        ),
        'identity.courier.find_all': named([{ id: '51', name: 'Fatxulla' }]),
      },
      branch: { 'branch.find_all': named([{ id: '3', name: "Farg'ona" }]) },
    });
  const parse = async (
    t: ReturnType<typeof setup>,
    text: string,
  ): Promise<any> =>
    ((await t.controller.parse({ user }, { text }, undefined)) as any).data;
  const shaxriyor = {
    type: 'staff',
    id: '71',
    name: 'Shaxriyor',
    balance: 1_500_000,
  };

  it.each([
    [
      'Shaxriyorga 200 ming sum oyligidan berdim',
      { operation: 'salary_payment', counterparty_name: 'Shaxriyor' },
    ],
    // AI adashdi: «Xodimlar oyligi» xarajati deb oldi.
    [
      'Shaxriyorga 200 ming sum oyligidan berdim',
      { category_id: '13', counterparty_name: 'Shaxriyor' },
    ],
    // AI adashdi: boshqa kategoriya.
    [
      'shaxriyorga 100 ming avans',
      { category_id: '11', counterparty_name: 'shaxriyor' },
    ],
    // AI adashdi: marketga to'lov.
    [
      'shaxriyorga 100 ming avans',
      { operation: 'market_payment', counterparty_name: 'shaxriyor' },
    ],
    ['shaxriyorga 100 ming berdim', { counterparty_name: 'shaxriyor' }],
    // Egasi yozgan shakl («Shaxrior») va kirill.
    ['Shaxriorga 200 ming oyligidan', { counterparty_name: 'Shaxrior' }],
    ['Шахриёрга 100 минг аванс', { counterparty_name: 'Шахриёр' }],
  ])('⭐ «%s» → maosh / avans, xodim topiladi', async (text, proposal) => {
    const data = await parse(setup(proposal), text);
    expect(data.proposal).toMatchObject({
      operation: 'salary_payment',
      category_id: null,
    });
    expect(data.candidates.filter((c: any) => !c.weak)).toEqual([shaxriyor]);
  });

  it('⭐ (staging 2026-12-20) AI darrov «maosh» degan, oylik so`zi yo`q — kartada sababi aytiladi', async () => {
    const ai = { operation: 'salary_payment', counterparty_name: 'Shaxriyor' };
    const note = { kind: 'switched', types: ['staff'] };
    for (const text of [
      'Shaxriyorga 1000 so`m naqd berdim',
      'Shaxriyor 100 ming oldi',
    ]) {
      const data = await parse(setup(ai), text);
      expect(data.proposal.operation).toBe('salary_payment');
      expect(data.counterparty_match).toMatchObject(note);
    }
    // Oylik / avans aytilgan — taxmin emas, izoh kerak emas.
    const said = await parse(setup(ai), 'Shaxriyorga 100 ming avans');
    expect(said.counterparty_match).toBeNull();
  });

  it('⭐ maosh taxmin, nom marketda ham bor — «bir nechta ro`yxatda»; oylik aytilsa — jim', () => {
    const both = {
      operation: 'salary_payment' as const,
      category_id: null,
      strong: ['market', 'staff'] as const,
      searched: true,
    };
    expect(resolveCounterpartyOperation(both)).toEqual({
      operation: 'salary_payment',
      match: {
        kind: 'ambiguous',
        operation: 'salary_payment',
        types: ['market', 'staff'],
      },
    });
    expect(
      resolveCounterpartyOperation({ ...both, salary: true }).match,
    ).toBeNull();
  });

  it('⭐ «shaxriyor 100 ming oldi»: AI kuryerdan qabul desa ham — pul CHIQADI, kirim emas', async () => {
    const data = await parse(
      setup({ operation: 'courier_receive', counterparty_name: 'shaxriyor' }),
      'shaxriyor 100 ming oldi',
    );
    expect(data.proposal.operation).toBe('salary_payment');
    expect(data.candidates[0]).toEqual(shaxriyor);
  });

  it('⭐ kuryerdan olingan pul kirimligicha — kuryer maosh ro`yxatida bo`lsa ham', async () => {
    for (const text of [
      'Fatxulladan 100 ming oldim',
      'Fatxulla 100 ming topshirdi',
    ]) {
      const data = await parse(
        setup({ operation: 'courier_receive', counterparty_name: 'Fatxulla' }),
        text,
      );
      expect(data.proposal.operation).toBe('courier_receive');
      expect(data.candidates[0]).toMatchObject({ type: 'courier', id: '51' });
      expect(data.counterparty_match).toBeNull();
    }
  });

  it('⭐ «Fatxullaga 100 ming avans» — kuryerning maosh hisobi, qabul emas', async () => {
    const data = await parse(
      setup({ counterparty_name: 'Fatxulla' }),
      'Fatxullaga 100 ming avans berdim',
    );
    expect(data.proposal.operation).toBe('salary_payment');
    expect(data.candidates[0]).toMatchObject({ type: 'staff', id: '51' });
  });

  it('⭐ xodimga ish uchun berilgan pul — xarajat, maoshidan ayrilmaydi', async () => {
    const a = await parse(
      setup({ category_id: '12', counterparty_name: 'Shaxriyor' }),
      'Shaxriyorga benzinga 100 ming berdim',
    );
    expect(a.proposal).toMatchObject({
      operation: 'expense',
      category_id: '12',
    });
    expect(a.counterparty_match).toMatchObject({
      kind: 'other_type',
      types: ['staff'],
    });
    // AI kategoriya tanlay olmadi, lekin maqsad aytilgan.
    const b = await parse(
      setup({ counterparty_name: 'Shaxriyor' }),
      'Shaxriyorga skotch olishga 50 ming berdim',
    );
    expect(b.proposal.operation).toBe('expense');
  });

  it.each([
    'Kechki ovqat uchun 100 ming sum magazinga berdim',
    'ujin uchun 100 ming sum magazinga berdim',
  ])('⭐ «%s» — oddiy xarajat, «Magazin 24» marketi emas', async (text) => {
    for (const operation of ['expense', 'market_payment']) {
      const data = await parse(
        setup({
          operation,
          category_id: operation === 'expense' ? '14' : null,
          counterparty_name: 'magazin',
          comment: 'ujin',
        }),
        text,
      );
      expect(data.proposal).toMatchObject({
        operation: 'expense',
        counterparty_name: null,
        category_id: operation === 'expense' ? '14' : null,
      });
      expect(data.candidates).toEqual([]);
      expect(data.counterparty_match).toBeNull();
    }
  });

  it('«Magazin 24 ga 100 ming» — atoqli nom, market', async () => {
    const data = await parse(
      setup({ operation: 'market_payment', counterparty_name: 'Magazin 24' }),
      'Magazin 24 ga 100 ming berdim',
    );
    expect(data.proposal.operation).toBe('market_payment');
    expect(data.candidates[0]).toMatchObject({ type: 'market', id: '31' });
  });

  it('«oylik ijara» — maosh emas, xarajat', async () => {
    const data = await parse(
      setup({ category_id: '11', counterparty_name: 'Shaxriyor' }),
      'Shaxriyorga oylik ijara 2 mln berdim',
    );
    expect(data.proposal).toMatchObject({
      operation: 'expense',
      category_id: '11',
    });
  });

  it('⭐ «Umid» ≠ «Umida» — boshqa odam: o`zi tanlanmaydi, faqat taklif', async () => {
    const data = await parse(
      setup({ operation: 'salary_payment', counterparty_name: 'Umid' }),
      'Umidga 100 ming avans',
    );
    expect(data.candidates.filter((c: any) => !c.weak)).toEqual([]);
    expect(data.candidates[0]).toMatchObject({ id: '72', weak: true });
    expect(data.counterparty_match).toMatchObject({ kind: 'not_found' });
  });

  it('⭐ takror tekshiruvi faqat shu xodim bo`yicha (oylik kuni hammaga bir xil summa)', async () => {
    const t = setup({
      operation: 'salary_payment',
      counterparty_name: 'Shaxriyor',
    });
    await parse(t, 'Shaxriyorga 100 ming avans');
    const [[, payload]] = calls(
      t.finance.send,
      'finance.cash_assistant.precheck',
    );
    expect(payload).toMatchObject({
      operation: 'salary_payment',
      amounts: [100_000],
      source_user_ids: ['71'],
    });
    const x = setup({
      operation: 'salary_payment',
      counterparty_name: 'Qodirjon',
    });
    const data = await parse(x, 'Qodirjonga 100 ming avans');
    expect(data.counterparty_match).toMatchObject({ kind: 'not_found' });
    const [[, unknown]] = calls(
      x.finance.send,
      'finance.cash_assistant.precheck',
    );
    expect(unknown.amounts).toEqual([]);
  });

  it('⭐ AI va ovoz provayderiga xodimning faqat nomi boradi — maoshi emas; o`chirilgan xodim yo`q', async () => {
    const t = setup({ counterparty_name: 'Shaxriyor' });
    await parse(t, 'Shaxriyorga 100 ming berdim');
    const payload = (t.ai!.send.mock.calls as Array<[Pattern, any]>)[0][1];
    expect(payload.names).toContainEqual({
      type: 'staff',
      id: '71',
      name: 'Shaxriyor',
    });
    expect(JSON.stringify(payload)).not.toContain('1500000');
    expect(JSON.stringify(payload)).not.toContain('Eski xodim');
    const list = calls(t.finance.send, 'finance.salary.list')[0][1];
    expect(list).toEqual({
      scope: 'main',
      requester: { id: '7', roles: ['admin'] },
    });
  });

  it('⭐ candidates `staff`: qidiruv va ro`yxat, maosh hisobi bilan', async () => {
    const t = setup({});
    const found: any = await t.controller.candidates({ user }, {
      type: 'staff',
      search: 'shaxri',
    } as never);
    // Nomning bo'lagi — taklif, bot o'zi tanlamaydi.
    expect(found.data.items[0]).toEqual({ ...shaxriyor, weak: true });
    const page: any = await t.controller.candidates({ user }, {
      type: 'staff',
    } as never);
    expect(page.data.items.map((r: any) => r.name)).toEqual([
      'Fatxulla',
      'Shaxriyor',
      'Umida',
    ]);
  });
});

describe('plain-words', () => {
  it('someoneTook: kim kimdan oldi', () => {
    for (const yes of [
      'Shaxriyor 100 ming oldi',
      'shaxriyor oyligidan 100 ming oldi',
      'Шахриёр 100 минг олди',
      'Shaxriyor kassadan 100 ming oldi',
    ]) {
      expect([yes, someoneTook(yes)]).toEqual([yes, true]);
    }
    for (const no of [
      'Shaxriyordan 100 ming oldim',
      'Shaxriyordan 100 ming oldi',
      'Shaxriyor 100 ming berdi',
      'oldindan 100 ming berdim',
    ]) {
      expect([no, someoneTook(no)]).toEqual([no, false]);
    }
  });

  it('isPlaceOnly: umumiy joy nomi — ha, atoqli nom bilan — yo`q', () => {
    for (const yes of ['magazin', 'magazinga', "do'konga", 'bozor']) {
      expect([yes, isPlaceOnly(yes)]).toEqual([yes, true]);
    }
    for (const no of ['Magazin 24', 'Korzinka', 'Baraka magazin', '', null]) {
      expect([no, isPlaceOnly(no)]).toEqual([no, false]);
    }
  });
});
