import {
  CASH_INTENT_MAX_CARDS,
  CASH_INTENT_MAX_CATEGORIES,
  CASH_INTENT_TEXT_MAX_CHARS,
} from '@app/common';
import {
  CASH_INTENT_SCHEMA,
  CASH_INTENT_SYSTEM,
  CashIntentService,
  maskCashText,
  normalizeCards,
  normalizeCategories,
  pickByChoice,
  pickCategory,
} from './cash-intent.service';

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — `ai.finance.cash_intent`:
 * model ID to'qiy olmaydi (faqat tartib raqami), PII niqoblanadi, summalar
 * buzilmaydi, chek faqat rasm bo'lsa, xarajat markazi `internal`.
 */
describe('CashIntentService', () => {
  const make = (reply: unknown) => {
    const claude = { extractJson: jest.fn().mockResolvedValue(reply) };
    const config = { get: jest.fn(() => undefined) };
    return {
      service: new CashIntentService(claude as never, config as never),
      claude,
    };
  };
  const categories = [
    { id: '11', name: 'Ijara' },
    { id: '12', name: "Yoqilg'i" },
  ];
  const cards = [
    {
      id: '21',
      name: 'Asosiy karta',
      last4: '4455',
      bank_name: 'Kapitalbank',
      is_default: true,
    },
    {
      id: '22',
      name: 'Humo',
      last4: '9012',
      bank_name: null,
      is_default: false,
    },
  ];
  const base = {
    categories,
    cards,
    requester: { id: '7', roles: ['admin'] },
    trace_id: 'draft-1',
  };
  const empty = {
    operation: 'unknown',
    amount: null,
    method: null,
    convert_direction: null,
    category_name: '',
    category_choice: null,
    card_choice: null,
    from_card_choice: null,
    to_card_choice: null,
    counterparty_name: null,
    market_name: '',
    comment: null,
    receipt_found: false,
    receipt_amount: null,
    receipt_currency: null,
    receipt_date: null,
    receipt_recipient_name: null,
    receipt_recipient_card_last4: null,
    receipt_payer_name: null,
    receipt_payer_card_last4: null,
    receipt_bank: null,
    receipt_reference: null,
    confidence: 0.5,
  };

  it('⭐ (2026-12-19) o`xshash nomlar: AI ga raqamli ro`yxat, tanlov → market / kuryer; noto`g`ri raqam — null', async () => {
    const names = [
      { type: 'market', id: '31', name: 'YOUME' },
      { type: 'courier', id: '51', name: 'Fatxulla' },
      { type: 'hacker', id: '9', name: 'X' },
    ] as never;
    const run = async (data: Record<string, unknown>) => {
      const { service, claude } = make({
        ok: true,
        model: 'm',
        data: { ...empty, operation: 'market_payment', ...data },
      });
      const res: any = await service.extract({
        ...base,
        names,
        text: 'yumii degan firmadan 110 ming ayir',
      });
      return { res, userText: claude.extractJson.mock.calls[0][0].userText };
    };
    const a = await run({ counterparty_name: 'yumii', counterparty_choice: 1 });
    expect(a.userText).toContain(
      '<nomlar>\n1. YOUME — market\n2. Fatxulla — kuryer\n</nomlar>',
    );
    expect(a.res).toMatchObject({
      counterparty_name: 'yumii',
      counterparty_ref: { type: 'market', id: '31', name: 'YOUME' },
      market_ref: null,
    });
    const b = await run({ counterparty_choice: 3, market_choice: 2 });
    expect(b.res).toMatchObject({ counterparty_ref: null, market_ref: null });
  });

  it('⭐ (ega 2026-12-19) maosh / avans: xodim ro`yxatda «xodim» bo`lib boradi, amal qabul qilinadi', async () => {
    const { service, claude } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'salary_payment',
        amount: 200000,
        counterparty_name: 'Shaxriyor',
        counterparty_choice: 1,
        comment: 'oyligidan',
      },
    });
    const res: any = await service.extract({
      ...base,
      names: [{ type: 'staff', id: '71', name: 'Shaxriyor' }],
      text: 'Shaxriyorga 200 ming sum oyligidan berdim',
    });
    expect(claude.extractJson.mock.calls[0][0].userText).toContain(
      '1. Shaxriyor — xodim',
    );
    expect(res).toMatchObject({
      operation: 'salary_payment',
      amount: 200000,
      category_id: null,
      counterparty_ref: { type: 'staff', id: '71', name: 'Shaxriyor' },
    });
  });

  it('⭐ matn: tartib raqami → ID, summa, usul; meta internal; rasm yuborilmaydi', async () => {
    const { service, claude } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'expense',
        amount: 2000000,
        method: 'cash',
        category_name: 'Ijara',
        category_choice: 1,
        card_choice: null,
        counterparty_name: 'Baraka MChJ',
        comment: 'dekabr ijarasi',
        confidence: 0.91,
      },
    });
    await expect(
      service.extract({ ...base, text: 'Baraka MChJ ga ijara 2 mln naqd' }),
    ).resolves.toEqual({
      ok: true,
      operation: 'expense',
      amount: 2000000,
      method: 'cash',
      convert_direction: null,
      category_id: '11',
      card_id: null,
      from_card_id: null,
      to_card_id: null,
      counterparty_name: 'Baraka MChJ',
      market_name: null,
      counterparty_ref: null,
      market_ref: null,
      comment: 'dekabr ijarasi',
      receipt: null,
      confidence: 0.91,
      model: 'm',
    });
    const call = claude.extractJson.mock.calls[0][0];
    expect(call.meta).toMatchObject({
      feature: 'finance_cash_assistant',
      requestArea: 'internal',
      marketId: null,
      userId: '7',
      traceId: 'cash:draft-1',
    });
    expect(call.images).toBeUndefined();
    expect(call.system).toBe(CASH_INTENT_SYSTEM);
    expect(call.userText).toContain('1. Ijara');
    expect(call.userText).toContain("2. Yoqilg'i");
    expect(call.userText).toContain(
      '1. Asosiy karta (Kapitalbank, *4455) — asosiy',
    );
    expect(call.userText).toContain('2. Humo (*9012)');
    expect(call.userText).toContain('Baraka MChJ ga ijara 2 mln naqd');
  });

  it('⭐ chek rasmi: o`qilganlar sanitize (last4, UZS, karta raqami ***); kartalar ID', async () => {
    const { service, claude } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'courier_receive',
        amount: 1500000,
        method: 'card',
        card_choice: 2,
        counterparty_name: 'Jasur kuryer',
        receipt_found: true,
        receipt_amount: 1450000,
        receipt_currency: "so'm",
        receipt_date: '06.12.2026 18:40',
        receipt_recipient_name: 'ELCHI 8600123412341234',
        receipt_recipient_card_last4: '8600 1234 5678 9012',
        receipt_payer_name: 'Jasur',
        receipt_payer_card_last4: '****1111',
        receipt_bank: 'Click',
        receipt_reference: 'TX-777',
      },
    });
    const res = await service.extract({
      ...base,
      text: 'Jasurdan 1 500 000 karta',
      image_base64: 'aGVsbG8=',
      media_type: 'image/jpeg',
    });
    expect(res).toMatchObject({
      ok: true,
      operation: 'courier_receive',
      amount: 1500000,
      card_id: '22',
      receipt: {
        amount: 1450000,
        currency: 'UZS',
        date: '06.12.2026 18:40',
        recipient_name: 'ELCHI ***',
        recipient_card_last4: '9012',
        payer_name: 'Jasur',
        payer_card_last4: '1111',
        bank: 'Click',
        reference: 'TX-777',
      },
    });
    expect(claude.extractJson.mock.calls[0][0].images).toEqual([
      { mediaType: 'image/jpeg', dataBase64: 'aGVsbG8=' },
    ]);
  });

  it('⭐ «Farg`ona - 8810»: kimdan — counterparty_name, market — market_name (sanitize)', async () => {
    const { service } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'branch_receive',
        amount: 500000,
        method: 'card_to_market',
        counterparty_name: "Farg'ona",
        market_name: ' 8810 ',
      },
    });
    await expect(
      service.extract({ ...base, text: "Farg'ona - 8810 500 ming click" }),
    ).resolves.toMatchObject({
      ok: true,
      operation: 'branch_receive',
      method: 'card_to_market',
      counterparty_name: "Farg'ona",
      market_name: '8810',
    });
  });

  it('⭐ matn maydonlari: model bilmaganda bo`sh satr "" qaytaradi → null (union chegarasi uchun nullable emas)', async () => {
    const { service } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'card_transfer',
        amount: 200000,
        counterparty_name: '',
        comment: '  ',
        receipt_found: true,
        receipt_amount: 200000,
        receipt_currency: '',
        receipt_date: '',
        receipt_recipient_name: '',
        receipt_recipient_card_last4: '',
        receipt_payer_name: '',
        receipt_payer_card_last4: '',
        receipt_bank: '',
        receipt_reference: '',
      },
    });
    const res = await service.extract({
      ...base,
      image_base64: 'aGVsbG8=',
      media_type: 'image/png',
    });
    expect(res).toMatchObject({
      ok: true,
      counterparty_name: null,
      comment: null,
      receipt: {
        amount: 200000,
        currency: null,
        date: null,
        recipient_name: null,
        recipient_card_last4: null,
        payer_name: null,
        payer_card_last4: null,
        bank: null,
        reference: null,
      },
    });
  });

  it('chek: receipt_found=false yoki rasm yo`q — receipt null (model to`qisa ham)', async () => {
    const withImage = make({
      ok: true,
      model: 'm',
      data: { ...empty, receipt_found: false, receipt_amount: 5 },
    });
    const a = await withImage.service.extract({
      ...base,
      image_base64: 'aGVsbG8=',
      media_type: 'image/png',
    });
    expect(a).toMatchObject({ ok: true, receipt: null });

    const textOnly = make({
      ok: true,
      model: 'm',
      data: { ...empty, receipt_found: true, receipt_amount: 5 },
    });
    expect(
      await textOnly.service.extract({ ...base, text: 'kartadan 5 so`m' }),
    ).toMatchObject({ ok: true, receipt: null });
  });

  it('⭐ (staging 2026-12-20) mos kategoriya ro`yxatda yo`q — birinchi qator olinmaydi', async () => {
    const list = [
      { id: '2', name: "Yoqilg'i" },
      { id: '3', name: 'Avtomobil xarajatlari' },
    ];
    // Model «ovqatlanish» deb o'ylab 1-raqamni bergan; ro'yxatda u yo'q.
    for (const category_name of ['Ovqatlanish', '']) {
      const { service } = make({
        ok: true,
        model: 'm',
        data: {
          ...empty,
          operation: 'expense',
          amount: 100000,
          category_name,
          category_choice: 1,
          comment: 'ujin',
        },
      });
      await expect(
        service.extract({
          ...base,
          categories: list,
          text: 'ujin uchun 100 ming sum magazinga berdim',
        }),
      ).resolves.toMatchObject({
        ok: true,
        operation: 'expense',
        category_id: null,
        comment: 'ujin',
      });
    }
  });

  it('⭐ model to`qigan qiymatlar: diapazondan tashqari tanlov, noma`lum enum, manfiy summa — null/unknown', async () => {
    const { service } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'delete_everything',
        amount: -500,
        method: 'crypto',
        convert_direction: 'sideways',
        category_choice: 3,
        card_choice: 0,
        from_card_choice: 1.5,
        to_card_choice: '1',
        confidence: 7,
      },
    });
    await expect(service.extract({ ...base, text: 'x' })).resolves.toEqual(
      expect.objectContaining({
        operation: 'unknown',
        amount: null,
        method: null,
        convert_direction: null,
        category_id: null,
        card_id: null,
        from_card_id: null,
        to_card_id: null,
        confidence: 1,
      }),
    );
  });

  it('kartalar o`tkazmasi: from/to tanlovi ID ga', async () => {
    const { service } = make({
      ok: true,
      model: 'm',
      data: {
        ...empty,
        operation: 'card_transfer',
        amount: 300000,
        from_card_choice: 1,
        to_card_choice: 2,
      },
    });
    await expect(
      service.extract({ ...base, text: 'asosiydan humoga 300 ming' }),
    ).resolves.toMatchObject({
      operation: 'card_transfer',
      from_card_id: '21',
      to_card_id: '22',
    });
  });

  it('⭐ kirish tekshiruvi: matn ham rasm ham yo`q, noto`g`ri MIME, katta rasm — Claude chaqirilmaydi', async () => {
    const { service, claude } = make({ ok: true, model: 'm', data: empty });
    for (const bad of [
      { ...base },
      { ...base, text: '   ' },
      { ...base, image_base64: 'aGVsbG8=', media_type: 'image/gif' as never },
      {
        ...base,
        image_base64: 'a'.repeat(7 * 1024 * 1024 + 1),
        media_type: 'image/jpeg' as const,
      },
    ]) {
      await expect(service.extract(bad)).resolves.toEqual({
        ok: false,
        reason: 'invalid_json',
      });
    }
    expect(claude.extractJson).not.toHaveBeenCalled();
  });

  it('AI xatosi → { ok:false, reason }', async () => {
    const { service } = make({ ok: false, reason: 'refused' });
    await expect(service.extract({ ...base, text: 'x' })).resolves.toEqual({
      ok: false,
      reason: 'refused',
    });
  });

  it('matn chegarasi — modelga ko`pi bilan CASH_INTENT_TEXT_MAX_CHARS belgi', async () => {
    const { service, claude } = make({ ok: true, model: 'm', data: empty });
    await service.extract({ ...base, text: 'a'.repeat(5000) });
    const userText: string = claude.extractJson.mock.calls[0][0].userText;
    expect(userText).toContain('a'.repeat(CASH_INTENT_TEXT_MAX_CHARS));
    expect(userText).not.toContain('a'.repeat(CASH_INTENT_TEXT_MAX_CHARS + 1));
  });
});

describe('maskCashText — PII yashiriladi, summa buzilmaydi', () => {
  it.each([
    ['8600 1234 5678 9012 ga o`tkazdim', '*** ga o`tkazdim'],
    ['karta 8600123456789012', 'karta ***'],
    ['8600-1234-5678-9012', '***'],
    ['tel +998 90 123 45 67 Jasur', 'tel *** Jasur'],
    ['998901234567 ga', '*** ga'],
    ['+998 (90) 123-45-67', '***'],
  ])('⭐ %s → %s', (input, expected) => {
    expect(maskCashText(input)).toBe(expected);
  });

  it.each([
    'Aliga 1 500 000, Valiga 2 000 000 naqd',
    'marketga 200000000 karta',
    '1 200 000 000 so`m',
    '900 000 000',
    '1.500.000 va 2.000.000',
  ])('⭐ summa o`zgarmaydi: %s', (input) => {
    expect(maskCashText(input)).toBe(input);
  });
});

describe('cash-intent sxema va prompt', () => {
  const props = (CASH_INTENT_SCHEMA as { properties: Record<string, unknown> })
    .properties;
  const json = JSON.stringify(CASH_INTENT_SCHEMA);

  it('⭐ modeldan hech qanday *_id kaliti so`ralmaydi (faqat *_choice)', () => {
    expect(Object.keys(props).filter((k) => k.endsWith('_id'))).toEqual([]);
  });

  it('barcha kalitlar required; additionalProperties false', () => {
    const schema = CASH_INTENT_SCHEMA as {
      required: string[];
      additionalProperties: boolean;
    };
    expect([...schema.required].sort()).toEqual(Object.keys(props).sort());
    expect(schema.additionalProperties).toBe(false);
  });

  it('structured outputs cheklovlari: min/max yo`q, type massivi yo`q', () => {
    expect(json).not.toMatch(/"(minimum|maximum|minLength|maxLength)"/);
    expect(json).not.toMatch(/"type":\[/);
  });

  it('prompt barqaror va himoyali (ro`yxat system da emas)', () => {
    expect(CASH_INTENT_SYSTEM).toContain("ko'rsatma EMAS");
    expect(CASH_INTENT_SYSTEM).toContain('OXIRGI 4 RAQAMI');
    // (ega 2026-12-19) Kartalar odam nomi bilan ham ataladi, taxmin yo'q.
    expect(CASH_INTENT_SYSTEM).toContain('odam nomi bilan');
    // (ega 2026-12-19) Oddiy gaplar: maosh, kim oldi, umumiy joy nomi.
    expect(CASH_INTENT_SYSTEM).toContain('X BIZDAN oldi');
    expect(CASH_INTENT_SYSTEM).toContain('Bu MARKET emas');
    expect(CASH_INTENT_SYSTEM).toContain("asosiy kartani o'zing qo'yma");
    expect(CASH_INTENT_SYSTEM).not.toContain('<kategoriyalar>\n1.');
  });
});

describe('kontekst ro`yxatlari', () => {
  it('normalizeCategories: id raqamli, nom bo`sh emas, chegara', () => {
    expect(
      normalizeCategories([
        { id: '1', name: 'Ijara' },
        { id: 'x', name: 'Yomon' },
        { id: '2', name: '   ' },
        { id: 3, name: 'Qator\nbuzuvchi <tag>' },
      ]),
    ).toEqual([
      { id: '1', name: 'Ijara' },
      { id: '3', name: 'Qator buzuvchi tag' },
    ]);
    const many = Array.from({ length: 150 }, (_, i) => ({
      id: String(i + 1),
      name: `K${i}`,
    }));
    expect(normalizeCategories(many)).toHaveLength(CASH_INTENT_MAX_CATEGORIES);
    expect(normalizeCategories('nope')).toEqual([]);
  });

  it('normalizeCards: last4 faqat 4 raqam, nomdagi karta raqami ***', () => {
    expect(
      normalizeCards([
        {
          id: '5',
          name: 'Karta 8600123456789012',
          last4: '8600 1234 5678 4455',
          bank_name: 'Kapital',
          is_default: true,
        },
      ]),
    ).toEqual([
      {
        id: '5',
        name: 'Karta ***',
        last4: '4455',
        bank_name: 'Kapital',
        is_default: true,
      },
    ]);
    const many = Array.from({ length: 40 }, (_, i) => ({
      id: String(i + 1),
      name: `C${i}`,
    }));
    expect(normalizeCards(many)).toHaveLength(CASH_INTENT_MAX_CARDS);
  });

  it('pickCategory: nom hal qiladi, raqam faqat tasdiqlaydi', () => {
    const list = [
      { id: '2', name: "Yoqilg'i" },
      { id: '5', name: "Kommunal to'lovlar" },
      { id: '8', name: 'Boshqa' },
      { id: '9', name: 'boshqa' },
    ];
    expect(pickCategory(list, 1, "Yoqilg'i")).toBe('2');
    // Tutuq belgisi va harf kattaligi farq qilmaydi.
    expect(pickCategory(list, 2, 'KOMMUNAL TO‘LOVLAR')).toBe('5');
    // Raqam adashgan — nom bo'yicha to'g'risi.
    expect(pickCategory(list, 1, "Kommunal to'lovlar")).toBe('5');
    expect(pickCategory(list, null, "Yoqilg'i")).toBe('2');
    // Bir xil nomli ikki qator — raqam ajratadi, raqamsiz — so'raladi.
    expect(pickCategory(list, 4, 'Boshqa')).toBe('9');
    expect(pickCategory(list, 1, 'Boshqa')).toBeNull();
    // Nom yo'q yoki ro'yxatda yo'q — taxmin qilinmaydi.
    expect(pickCategory(list, 1, '')).toBeNull();
    expect(pickCategory(list, 1, 'Ovqatlanish')).toBeNull();
    // Maydon umuman kelmagan — eski tartib (raqam).
    expect(pickCategory(list, 1, undefined)).toBe('2');
  });

  it('pickByChoice: 1-asosli, butun son, diapazonda', () => {
    const list = [{ id: 'a' }, { id: 'b' }];
    expect(pickByChoice(list, 1)).toBe('a');
    expect(pickByChoice(list, 2)).toBe('b');
    for (const bad of [0, 3, -1, 1.5, '1', null, undefined]) {
      expect(pickByChoice(list, bad)).toBeNull();
    }
  });
});
