import { SALARY_VIA_PAYOUT_MESSAGE } from '@app/common';
import {
  CASHIER_SALARY_TEXT,
  applyCarry,
  autoPick,
  carryOf,
  recordPicks,
  bannerLines,
  buildComment,
  buildOperationRequest,
  cancelledBanner,
  cardLook,
  confirmLabel,
  otherDayMention,
  overBalanceLine,
  effectiveAmount,
  categoriesOf,
  counterpartyMatchOf,
  counterpartyNote,
  formatSum,
  isCorrection,
  isSalaryCategory,
  isSalaryRejection,
  looksLikeNewOperation,
  missingFields,
  needsAmountChoice,
  parseReceiptDate,
  parseUzAmount,
  pickableCategories,
  proposalFromParse,
  parseFromResponse,
  receiptKindFor,
  renderDone,
  renderPreview,
  resolveNameConflict,
  splitOperations,
  suspicionReasons,
  warningLines,
  withOperation,
  type CashierParse,
  type CashierProposal,
} from './cashier-text';

const base = (over: Partial<CashierProposal> = {}): CashierProposal => ({
  operation: 'expense',
  typed_amount: 2_000_000,
  receipt_amount: null,
  amount_choice: null,
  manual_amount: null,
  method: 'cash',
  convert_direction: null,
  category_id: '3',
  card_id: null,
  from_card_id: null,
  to_card_id: null,
  counterparty: null,
  counterparty_query: 'Baraka MChJ',
  market: null,
  comment: 'ijara',
  ...over,
});

const parse = (over: Partial<CashierParse> = {}): CashierParse => ({
  ai_error: null,
  receipt: null,
  checks: null,
  candidates: [],
  categories: [{ id: '3', name: 'Ijara' }],
  cards: [
    {
      id: '11',
      name: 'Humo',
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
  receipt_settings: null,
  photo_sha256: null,
  confidence: null,
  ...over,
});

describe('parseUzAmount', () => {
  it.each([
    ['2 mln', 2_000_000],
    ['1,5 mln', 1_500_000],
    ['1.5 mln', 1_500_000],
    ['500 ming', 500_000],
    ['500k', 500_000],
    ['yarim million', 500_000],
    ['1 500 000', 1_500_000],
    ['1.500.000', 1_500_000],
    ["2000000 so'm", 2_000_000],
    ['2 mlrd', 2_000_000_000],
    ['150000,50', 150_000.5],
    ['1 500 ming', 1_500_000],
  ])('%s → %d', (input, expected) => {
    expect(parseUzAmount(input)).toBe(expected);
  });

  it.each(['', 'ko‘proq', '0', '-5', '12 34 5', 'mln'])(
    '%s → null',
    (input) => {
      expect(parseUzAmount(input)).toBeNull();
    },
  );
});

describe('summa tanlovi (ega qarori 4)', () => {
  it('chekdagi ≠ yozilgan — tanlanmaguncha summa yo‘q', () => {
    const p = base({ receipt_amount: 1_950_000 });
    expect(needsAmountChoice(p)).toBe(true);
    expect(effectiveAmount(p)).toBeNull();
    expect(missingFields(p, { hasPhoto: true, settings: null })).toContain(
      'amount_choice',
    );
    expect(effectiveAmount({ ...p, amount_choice: 'receipt' })).toBe(1_950_000);
    expect(effectiveAmount({ ...p, amount_choice: 'typed' })).toBe(2_000_000);
  });

  it('qo‘lda kiritilgan summa hammasidan ustun va tanlovni yopadi', () => {
    const p = base({ receipt_amount: 1_950_000, manual_amount: 1_000_000 });
    expect(needsAmountChoice(p)).toBe(false);
    expect(effectiveAmount(p)).toBe(1_000_000);
  });

  it('faqat chek summasi bo‘lsa — u ishlatiladi; 1 so‘mgacha farq — farq emas', () => {
    expect(
      effectiveAmount(base({ typed_amount: null, receipt_amount: 700 })),
    ).toBe(700);
    expect(needsAmountChoice(base({ receipt_amount: 2_000_000.5 }))).toBe(
      false,
    );
  });
});

describe('missingFields', () => {
  it('xarajat: kategoriya va usul shart', () => {
    expect(
      missingFields(base({ category_id: null, method: null }), {
        hasPhoto: false,
        settings: null,
      }),
    ).toEqual(['category', 'method']);
  });

  it('kuryerdan qabul «Marketga o‘tkazma» — market shart', () => {
    const p = base({
      operation: 'courier_receive',
      method: 'card_to_market',
      counterparty: { id: '9', title: 'Ali' },
    });
    expect(missingFields(p, { hasPhoto: false, settings: null })).toEqual([
      'market',
    ]);
  });

  it('kartadan kartaga: bir xil karta — «qaysi kartaga» yetishmaydi', () => {
    const p = base({
      operation: 'card_transfer',
      from_card_id: '11',
      to_card_id: '11',
    });
    expect(missingFields(p, { hasPhoto: false, settings: null })).toEqual([
      'to_card',
    ]);
  });

  it('chek majburiy (sozlama) va rasm yo‘q — «receipt»; naqdda — talab yo‘q', () => {
    const settings = { manual_expense: { photo_required: true } };
    expect(
      missingFields(base({ method: 'card' }), { hasPhoto: false, settings }),
    ).toEqual(['receipt']);
    expect(missingFields(base(), { hasPhoto: false, settings })).toEqual([]);
  });

  it('⭐ usul karta, qaysi biri noma`lum — «card»; bitta karta / ro`yxat yo`q / naqd — so`ralmaydi', () => {
    const { cards } = parse();
    const ctx = { hasPhoto: false, settings: null };
    for (const p of [
      base({ method: 'card' }),
      base({
        operation: 'market_payment',
        method: 'card',
        counterparty: { id: '1', title: 'M' },
      }),
    ]) {
      expect(missingFields(p, { ...ctx, cards })).toEqual(['card']);
      expect(missingFields({ ...p, card_id: '12' }, { ...ctx, cards })).toEqual(
        [],
      );
      expect(missingFields(p, { ...ctx, cards: cards.slice(0, 1) })).toEqual(
        [],
      );
      expect(missingFields(p, ctx)).toEqual([]);
    }
    expect(missingFields(base(), { ...ctx, cards })).toEqual([]);
  });

  it('karta yoki kuryer — o`tkazma kuryerdan qabulga aylanadi (ikkinchi karta qoladi)', () => {
    const conflict = {
      name: 'Kamola',
      direction: 'from' as const,
      card_ids: ['12'],
      types: ['courier' as const],
    };
    const p = base({
      operation: 'card_transfer',
      method: null,
      category_id: null,
      counterparty_query: null,
      from_card_id: '12',
      to_card_id: '11',
    });
    expect(
      missingFields(p, { hasPhoto: false, settings: null, conflict }),
    ).toEqual(['name_kind']);
    const who = resolveNameConflict(p, conflict, 'courier', [
      { type: 'courier', id: '31', name: 'Kamola', balance: 0 },
    ]);
    expect(who).toMatchObject({
      operation: 'courier_receive',
      method: 'card',
      card_id: '11',
      from_card_id: null,
      to_card_id: null,
      counterparty: { id: '31' },
    });
    expect(
      missingFields(who, { hasPhoto: false, settings: null, conflict }),
    ).toEqual([]);
    expect(resolveNameConflict(p, conflict, 'card', [])).toMatchObject({
      operation: 'card_transfer',
      from_card_id: '12',
      to_card_id: '11',
      name_checked: true,
    });
  });

  it('amal noma’lum — faqat «operation»', () => {
    expect(
      missingFields(base({ operation: 'unknown' }), {
        hasPhoto: false,
        settings: null,
      }),
    ).toEqual(['operation']);
  });
});

describe('buildOperationRequest — 6 ta MAVJUD endpoint', () => {
  it('xarajat (karta) → PATCH spend, card_id + receipt_id', () => {
    expect(
      buildOperationRequest(base({ method: 'card', card_id: '11' }), '501'),
    ).toEqual({
      method: 'PATCH',
      path: '/finance/cashbox/spend',
      body: {
        amount: 2_000_000,
        type: 'click',
        expense_category_id: '3',
        comment: 'Baraka MChJ — ijara · Telegram bot',
        card_id: '11',
        receipt_id: '501',
      },
    });
  });

  it('naqd xarajatga chek biriktirilmaydi (API 400 RECEIPT_NOT_APPLICABLE)', () => {
    const req = buildOperationRequest(base(), '501')!;
    expect(req.body).not.toHaveProperty('receipt_id');
  });

  it('marketga to‘lov → payment/market (chek yo‘q)', () => {
    const req = buildOperationRequest(
      base({
        operation: 'market_payment',
        counterparty: { id: '21', title: 'Baraka' },
        comment: null,
      }),
      '501',
    )!;
    expect(req.path).toBe('/finance/cashbox/payment/market');
    expect(req.body).toEqual({
      market_id: '21',
      amount: 2_000_000,
      payment_method: 'cash',
      comment: "Marketga to'lov · Telegram bot",
    });
  });

  it('kuryerdan «Marketga o‘tkazma» → payment/courier, market_id + receipt_id', () => {
    const req = buildOperationRequest(
      base({
        operation: 'courier_receive',
        method: 'card_to_market',
        counterparty: { id: '9', title: 'Ali' },
        market: { id: '21', title: 'Baraka' },
      }),
      '501',
    )!;
    expect(req.path).toBe('/finance/cashbox/payment/courier');
    expect(req.body).toMatchObject({
      courier_id: '9',
      payment_method: 'click_to_market',
      market_id: '21',
      receipt_id: '501',
    });
  });

  it('filialdan qabul → payment/branch-to-main', () => {
    const req = buildOperationRequest(
      base({
        operation: 'branch_receive',
        counterparty: { id: '4', title: 'Chilonzor' },
      }),
      null,
    )!;
    expect(req.path).toBe('/finance/cashbox/payment/branch-to-main');
    expect(req.body).toMatchObject({ branch_id: '4', payment_method: 'cash' });
  });

  it('kartadan kartaga va karta↔naqd (izoh majburiy — har doim bor)', () => {
    const transfer = buildOperationRequest(
      base({
        operation: 'card_transfer',
        from_card_id: '11',
        to_card_id: '12',
      }),
      null,
    )!;
    expect(transfer).toMatchObject({
      method: 'POST',
      path: '/finance/cashbox/cards/transfer',
      body: { from_card_id: '11', to_card_id: '12', amount: 2_000_000 },
    });
    expect(String(transfer.body.comment)).toMatch(/Telegram bot$/);
    const convert = buildOperationRequest(
      base({
        operation: 'card_convert',
        convert_direction: 'card_to_cash',
        card_id: '12',
        comment: null,
        counterparty_query: null,
      }),
      null,
    )!;
    expect(convert).toEqual({
      method: 'POST',
      path: '/finance/cashbox/cards/convert',
      body: {
        type: 'card_to_cash',
        card_id: '12',
        amount: 2_000_000,
        comment: 'Karta ↔ naqd · Telegram bot',
      },
    });
  });

  it('yetishmovchilik — null (tasdiq yuborilmaydi)', () => {
    expect(buildOperationRequest(base({ category_id: null }), null)).toBeNull();
    expect(
      buildOperationRequest(base({ receipt_amount: 1, typed_amount: 5 }), null),
    ).toBeNull();
  });

  it('chek turi: karta xarajati / kuryer / filial o‘tkazmasi; qolganida yo‘q', () => {
    expect(receiptKindFor(base({ method: 'card' }))).toBe('manual_expense');
    expect(
      receiptKindFor(base({ operation: 'courier_receive', method: 'card' })),
    ).toBe('courier_to_hq');
    expect(
      receiptKindFor(
        base({ operation: 'branch_receive', method: 'card_to_market' }),
      ),
    ).toBe('branch_to_hq');
    expect(
      receiptKindFor(base({ operation: 'market_payment', method: 'card' })),
    ).toBeNull();
  });
});

describe('izoh va karta matni', () => {
  it('izoh 250 belgidan oshmaydi va oxiri « · Telegram bot»', () => {
    const comment = buildComment(base({ comment: 'x'.repeat(400) }));
    expect(comment.length).toBeLessThanOrEqual(250);
    expect(comment.endsWith(' · Telegram bot')).toBe(true);
  });

  it('karta HTML-escape qilinadi (firma nomidagi <b> matn bo‘lib qoladi)', () => {
    const text = renderPreview({
      proposal: base({ counterparty_query: '<b>Firma</b> & Co' }),
      parse: parse(),
      hasPhoto: false,
    });
    expect(text).toContain('&lt;b&gt;Firma&lt;/b&gt; &amp; Co');
    expect(text).toContain('Hammasi to');
  });

  it('server xabari (eslatma) ham escape qilinadi — HTML karta buzilmaydi', () => {
    const text = renderPreview({
      proposal: base(),
      parse: parse(),
      hasPhoto: false,
      notice: '❌ amount must be < 1e15',
    });
    expect(text.startsWith('❌ amount must be &lt; 1e15')).toBe(true);
  });

  it('formatSum', () => {
    expect(formatSum(1_500_000)).toBe('1 500 000');
    expect(formatSum(1500.5)).toBe('1 500,50');
    expect(formatSum(null)).toBe('—');
  });
});

describe('shubhali holat sabablari (ega qarori 3)', () => {
  const now = new Date('2026-12-07T10:00:00Z');
  it('shubha yo‘q — bo‘sh', () => {
    expect(
      suspicionReasons({
        proposal: base(),
        parse: parse(),
        amount: 2_000_000,
        alertAmount: 10_000_000,
        now,
      }),
    ).toEqual([]);
  });

  it('takroriy chek, karta mos emas, 24 soatda o‘xshash, eski chek, katta summa', () => {
    const reasons = suspicionReasons({
      proposal: base(),
      parse: parse({
        receipt: {
          amount: 2_000_000,
          currency: 'UZS',
          date: '01.12.2026 18:40',
          recipient_name: null,
          recipient_card_last4: null,
          payer_name: null,
          payer_card_last4: null,
          bank: null,
          reference: null,
        },
        checks: {
          duplicate_photo: true,
          duplicate_reference: true,
          similar_recent: [
            {
              kind: 'history',
              id: '1',
              amount: 2_000_000,
              created_at: '2026-12-07T08:00:00Z',
              comment: null,
            },
          ],
          amount_mismatch: false,
          receipt_card_match: null,
          card_mismatch: true,
        },
      }),
      amount: 12_000_000,
      alertAmount: 10_000_000,
      now,
    });
    expect(reasons).toHaveLength(6);
  });

  it('chek sanasi formatlari', () => {
    expect(parseReceiptDate('06.12.2026 18:40')?.toISOString()).toBe(
      '2026-12-06T00:00:00.000Z',
    );
    expect(parseReceiptDate('2026-12-06')?.toISOString()).toBe(
      '2026-12-06T00:00:00.000Z',
    );
    expect(parseReceiptDate('06/12/26')?.toISOString()).toBe(
      '2026-12-06T00:00:00.000Z',
    );
    expect(parseReceiptDate('kecha')).toBeNull();
  });
});

describe('AI javobidan taklif', () => {
  it('ro‘yxatda yo‘q id lar tashlanadi; yagona nomzod avtomatik tanlanadi', () => {
    const data = {
      proposal: {
        operation: 'market_payment',
        amount: 500000,
        method: 'card_to_market',
        category_id: '999',
        card_id: '77',
        counterparty_name: 'Baraka',
      },
      candidates: [
        { type: 'market', id: '21', name: 'Baraka Market', balance: 0 },
      ],
      categories: [{ id: '3', name: 'Ijara' }],
      cards: [
        {
          id: '11',
          name: 'Humo',
          last4: '1234',
          bank_name: null,
          is_default: true,
        },
      ],
    };
    const parsed = parseFromResponse(data);
    const p = proposalFromParse(data, parsed);
    expect(p.category_id).toBeNull();
    expect(p.card_id).toBeNull();
    // Marketga to'lovda «Marketga o'tkazma» yo'q.
    expect(p.method).toBeNull();
    expect(p.counterparty).toEqual({
      id: '21',
      title: 'Baraka Market',
      balance: 0,
    });
  });

  it('bir nechta nomzod — faqat nomi AYNAN mos yagona bo‘lsa tanlanadi', () => {
    const data = {
      proposal: { operation: 'courier_receive', counterparty_name: 'Ali' },
      candidates: [
        { type: 'courier', id: '1', name: 'Ali', balance: null },
        { type: 'courier', id: '2', name: 'Alisher', balance: null },
      ],
    };
    const p = proposalFromParse(data, parseFromResponse(data));
    expect(p.counterparty?.id).toBe('1');
    const other = {
      ...data,
      proposal: { ...data.proposal, counterparty_name: 'Al' },
    };
    expect(
      proposalFromParse(other, parseFromResponse(other)).counterparty,
    ).toBeNull();
  });

  it('amal turi o‘zgarsa — mos kelmaydigan usul va kontragent tozalanadi', () => {
    const p = base({
      operation: 'courier_receive',
      method: 'card_to_market',
      counterparty: { id: '9', title: 'Ali' },
      market: { id: '21', title: 'Baraka' },
    });
    const next = withOperation(p, 'market_payment', []);
    expect(next.method).toBeNull();
    expect(next.counterparty).toBeNull();
    expect(next.market).toBeNull();
    expect(next.typed_amount).toBe(2_000_000);
  });
});

describe('kontragent nomi ro‘yxatda (ega 2026-12-17)', () => {
  const market8810 = {
    proposal: {
      operation: 'market_payment',
      amount: 5_400_000,
      method: 'cash',
      counterparty_name: '8810',
    },
    candidates: [
      { type: 'market', id: '88', name: '8810', balance: -1_200_000 },
      { type: 'courier', id: '5', name: 'Jasur', balance: null },
    ],
    counterparty_match: {
      kind: 'switched',
      operation: 'market_payment',
      types: ['market'],
    },
  };

  it('⭐ «8810 firmaga…»: marketga to‘lov, market avtomatik tanlanadi, kartada sabab', () => {
    const parsed = parseFromResponse(market8810);
    const p = proposalFromParse(market8810, parsed);
    expect(p.operation).toBe('market_payment');
    expect(p.counterparty).toEqual({
      id: '88',
      title: '8810',
      balance: -1_200_000,
    });
    const html = renderPreview({ proposal: p, parse: parsed, hasPhoto: false });
    expect(html).toContain("🟧🟧🟧 <b>Marketga to'lov</b>");
    expect(html).toContain('Market: 8810');
    expect(html).toContain(
      "«8810» marketlar ro'yxatida topildi — shuning uchun «Marketga to'lov».",
    );
    expect(html).toContain('✅ tugmani bosing');
  });

  it('admin amalni o‘zgartirsa — izoh yo‘q; boshqa turdagi nomzod tanlanadi', () => {
    const parsed = parseFromResponse(market8810);
    const p = proposalFromParse(market8810, parsed);
    const next = withOperation(
      { ...p, counterparty_query: 'Jasur' },
      'courier_receive',
      parsed.candidates,
    );
    expect(next.counterparty?.id).toBe('5');
    expect(counterpartyNote(next, parsed.counterparty_match)).toBeNull();
  });

  it('⭐ (ega 2026-12-18) topilmadi, lekin o‘xshash market bor — nomini aytish kifoya', () => {
    const p = base({ counterparty_query: 'Baraka MChJ' });
    const match = {
      kind: 'not_found' as const,
      operation: 'expense' as const,
      types: [],
    };
    expect(
      counterpartyNote(p, match, [
        {
          type: 'market',
          id: '77',
          name: 'Barakashop',
          balance: 0,
          weak: true,
        },
        { type: 'branch', id: '3', name: 'Baraka filial', balance: null },
      ]),
    ).toBe(
      "«Baraka MChJ» nomli market, kuryer, filial yoki xodim topilmadi — firma xarajati deb olindi. O'xshash: «Barakashop» (market). Shu bo'lsa — nomini yozing yoki ayting («Barakashopga berdim»), karta tuzatiladi.",
    );
  });

  it('topilmadi / boshqa ro‘yxatda / bir nechta — tushunarli izoh', () => {
    const p = base({ counterparty_query: '8810' });
    expect(
      counterpartyNote(p, {
        kind: 'not_found',
        operation: 'expense',
        types: [],
      }),
    ).toBe(
      "«8810» nomli market, kuryer, filial yoki xodim topilmadi — firma xarajati deb olindi. Market yoki xodim bo'lsa — ✏️ Tuzatish → 🔀 Amal turi.",
    );
    expect(
      counterpartyNote(base({ counterparty_query: 'Jasur' }), {
        kind: 'other_type',
        operation: 'expense',
        types: ['courier'],
      }),
    ).toBe(
      "«Jasur» kuryerlar ro'yxatida ham bor. Kuryer bilan amal bo'lsa — ✏️ Tuzatish → 🔀 Amal turi.",
    );
    expect(
      counterpartyNote(base({ counterparty_query: 'Alion' }), {
        kind: 'ambiguous',
        operation: 'expense',
        types: ['market', 'courier'],
      }),
    ).toContain("bir nechta ro'yxatda bor (market, kuryer)");
    // HTML kartada escape qilinadi
    const html = renderPreview({
      proposal: base({ counterparty_query: '<b>x</b>' }),
      parse: parse({
        counterparty_match: {
          kind: 'not_found',
          operation: 'expense',
          types: [],
        },
      }),
      hasPhoto: false,
    });
    expect(html).toContain('ℹ️ <i>«&lt;b&gt;x&lt;/b&gt;» nomli market');
  });

  it('counterpartyMatchOf: noto‘g‘ri qiymat — null; eski qoralama — izohsiz', () => {
    expect(counterpartyMatchOf(null)).toBeNull();
    expect(counterpartyMatchOf({ kind: 'x', operation: 'expense' })).toBeNull();
    expect(
      counterpartyMatchOf({
        kind: 'switched',
        operation: 'market_payment',
        types: ['market', 'nope'],
      }),
    ).toEqual({
      kind: 'switched',
      operation: 'market_payment',
      types: ['market'],
    });
    expect(counterpartyNote(base(), undefined)).toBeNull();
  });

  it('⭐ (staging 2026-12-20) «paket ro`yxatchiga 1000 so`m berdim» → maosh: «Maoshidan bo`lmasa…» izohi', () => {
    const data = {
      proposal: {
        operation: 'salary_payment',
        amount: 1_000,
        method: 'cash',
        counterparty_name: 'paket ro`yxatchi',
      },
      candidates: [
        { type: 'staff', id: '573', name: 'TEST Ro`yxatchi', balance: 0 },
      ],
      counterparty_match: {
        kind: 'switched',
        operation: 'salary_payment',
        types: ['staff'],
      },
    };
    const parsed = parseFromResponse(data);
    const p = proposalFromParse(data, parsed);
    expect(p.counterparty?.id).toBe('573');
    const html = renderPreview({ proposal: p, parse: parsed, hasPhoto: false });
    expect(html).toContain("ro'yxatida topildi");
    expect(html).toContain("Maoshidan bo'lmasa — ✏️ Tuzatish → 🔀 Amal turi.");
    // Admin amalni o'zgartirsa — izoh yo'q.
    expect(
      counterpartyNote(
        { ...p, operation: 'expense' },
        parsed.counterparty_match,
      ),
    ).toBeNull();
  });

  it('⭐ yaqin nom (staging 2026-12-18): «Эбазар» → eBaazar — «nomni tekshiring», «topildi» emas', () => {
    const data = {
      proposal: {
        operation: 'market_payment',
        amount: 15_000,
        method: null,
        counterparty_name: 'Эбазар',
      },
      candidates: [
        { type: 'market', id: '77', name: 'eBaazar', balance: -7_645_000 },
      ],
      counterparty_match: {
        kind: 'switched',
        operation: 'market_payment',
        types: ['market'],
        near: true,
      },
    };
    const parsed = parseFromResponse(data);
    expect(parsed.counterparty_match).toEqual({
      kind: 'switched',
      operation: 'market_payment',
      types: ['market'],
      near: true,
    });
    const p = proposalFromParse(data, parsed);
    expect(p.counterparty?.id).toBe('77');
    const html = renderPreview({ proposal: p, parse: parsed, hasPhoto: false });
    expect(html).toContain("🟧🟧🟧 <b>Marketga to'lov</b>");
    expect(html).toContain('Market: eBaazar');
    expect(html).toContain(
      "«Эбазар» — marketlar ro'yxatida yaqin nom bor (kirillda yoki xato yozilgan bo'lishi mumkin), shuning uchun «Marketga to'lov». Nomni tekshiring.",
    );
    expect(html).not.toContain('topilmadi');
    expect(
      counterpartyNote(base({ counterparty_query: 'Эбазар' }), {
        kind: 'other_type',
        operation: 'expense',
        types: ['market'],
        near: true,
      }),
    ).toBe(
      "«Эбазар» — marketlar ro'yxatida yaqin nom bor. Market bilan amal bo'lsa — ✏️ Tuzatish → 🔀 Amal turi.",
    );
    // `near` faqat `true` bo'lsa
    expect(
      counterpartyMatchOf({
        kind: 'switched',
        operation: 'market_payment',
        types: ['market'],
        near: 'yes',
      }),
    ).not.toHaveProperty('near');
  });
});

describe('bir nechta amal va tasdiqlangan karta (ega 2026-12-17)', () => {
  it('splitOperations: har qatorda summa bo‘lsa — bo‘linadi; summa bitta qatorda — yo‘q', () => {
    expect(
      splitOperations("Farg'ona - 8810 500 ming\nAndijon - Alion 300 ming"),
    ).toEqual(["Farg'ona - 8810 500 ming", 'Andijon - Alion 300 ming']);
    expect(splitOperations("Farg'ona - 8810\n500 ming click")).toEqual([
      "Farg'ona - 8810\n500 ming click",
    ]);
    expect(splitOperations('Baraka 1 500 000\nJasur 200000')).toHaveLength(2);
    expect(splitOperations('Ofis uchun suv 150 ming naqd')).toHaveLength(1);
  });

  it('looksLikeNewOperation: nom («8810», «Jasur Aliyev») — yo‘q; summa bilan — ha', () => {
    expect(looksLikeNewOperation('8810')).toBe(false);
    expect(looksLikeNewOperation('Jasur Aliyev')).toBe(false);
    expect(looksLikeNewOperation("Farg'ona - 8810 500 ming")).toBe(true);
    expect(looksLikeNewOperation('Alion 300000')).toBe(true);
  });

  it('⭐ «Marketga o‘tkazma»: market AI nomidan avtomatik, kartada ikkala hisob izohi', () => {
    const data = {
      proposal: {
        operation: 'courier_receive',
        amount: 300_000,
        method: 'card_to_market',
        counterparty_name: 'Jasur',
        market_name: 'Alion',
      },
      candidates: [{ type: 'courier', id: '5', name: 'Jasur', balance: 0 }],
      market_candidates: [
        { type: 'market', id: '8', name: 'Alion', balance: -50_000 },
        { type: 'courier', id: '9', name: 'notog‘ri tur', balance: 0 },
      ],
    };
    const parsed = parseFromResponse(data);
    expect(parsed.market_candidates).toHaveLength(1);
    const p = proposalFromParse(data, parsed);
    expect(p.market).toEqual({ id: '8', title: 'Alion', balance: -50_000 });
    const html = renderPreview({ proposal: p, parse: parsed, hasPhoto: false });
    expect(html).toContain('Pul tushgan market: Alion');
    expect(html).toContain(
      "Kuryer «Jasur» hisobidan ayiriladi va «Alion» marketiga to'langan deb yoziladi — ikkala hisobda ham.",
    );
    // market tanlanmagan — AI nomi bilan so'raladi
    const unpicked = proposalFromParse(data, {
      ...parsed,
      market_candidates: [],
    });
    expect(
      renderPreview({ proposal: unpicked, parse: parsed, hasPhoto: false }),
    ).toContain('Pul tushgan market: ❓ «Alion» — tanlang');
  });

  it('⭐ tasdiqlangan karta: usul, karta, firma, chek, vaqt (Toshkent)', () => {
    const html = renderDone({
      proposal: base({ method: 'card', card_id: '11' }),
      parse: parse(),
      amount: 2_000_000,
      receiptAttached: true,
      doneAt: new Date('2026-12-16T20:05:00Z'),
    });
    expect(html).toContain('Usul: 💳 Karta — Humo');
    expect(html).toContain('Kategoriya: Ijara');
    expect(html).toContain('Kimga: Baraka MChJ');
    expect(html).toContain('📎 Chek biriktirildi');
    expect(html).toContain('🕒 17.12.2026, 01:05');
  });
});

describe('maosh kategoriyasi (BE #863 — xarajat qilib yozilmaydi)', () => {
  const categories = [
    { id: '3', name: 'Ijara', ledger_category: 'rent' },
    { id: '5', name: 'Xodimlar oyligi', ledger_category: 'salary' },
    { id: '6', name: 'Boshqa' },
  ];

  it('gateway ro‘yxati: ledger_category saqlanadi, noto‘g‘ri qator tashlanadi', () => {
    expect(
      categoriesOf([
        { id: 3, name: 'Ijara', ledger_category: 'rent' },
        { id: '5', name: 'Xodimlar oyligi', ledger_category: 'salary' },
        { id: '6', name: 'Boshqa', ledger_category: null },
        { id: '7' },
        null,
      ]),
    ).toEqual(categories);
    expect(categoriesOf('x')).toEqual([]);
  });

  it('tanlov ro‘yxatida maosh yo‘q; belgisiz (eski) kategoriya maosh emas', () => {
    expect(pickableCategories(categories).map((c) => c.id)).toEqual(['3', '6']);
    expect(isSalaryCategory(categories, '5')).toBe(true);
    expect(isSalaryCategory(categories, '3')).toBe(false);
    expect(isSalaryCategory(categories, null)).toBe(false);
    expect(isSalaryCategory([{ id: '5', name: 'Xodimlar oyligi' }], '5')).toBe(
      false,
    );
  });

  it('⭐ AI maosh kategoriyasini tanlasa — taklif qilinmaydi, karta «Maosh / avans» ni aytadi, ✅ uchun kategoriya kerak', () => {
    const data = {
      proposal: {
        operation: 'expense',
        amount: 3_000_000,
        method: 'cash',
        category_id: '5',
        counterparty_name: 'Alisher',
      },
      categories,
    };
    const parsed = parseFromResponse(data);
    const p = proposalFromParse(data, parsed);
    expect(p.category_id).toBeNull();
    expect(p.salary_hint).toBe(true);
    expect(
      missingFields(p, {
        hasPhoto: false,
        settings: null,
        categories: parsed.categories,
      }),
    ).toEqual(['category']);
    const text = renderPreview({ proposal: p, parse: parsed, hasPhoto: false });
    expect(text).toContain('«💼 Maosh / avans» ni tanlang');
    // Boshqa kategoriya tanlangach — ogohlantirish yo'qoladi.
    const fixed = renderPreview({
      proposal: { ...p, category_id: '6' },
      parse: parsed,
      hasPhoto: false,
    });
    expect(fixed).not.toContain('Maosh xarajat qilib yozilmaydi');
  });

  it('oddiy kategoriya — salary_hint yo‘q (taklif o‘zgarmagan)', () => {
    const data = {
      proposal: { operation: 'expense', amount: 1000, category_id: '3' },
      categories,
    };
    const p = proposalFromParse(data, parseFromResponse(data));
    expect(p.category_id).toBe('3');
    expect(p).not.toHaveProperty('salary_hint');
  });

  it('⭐ qoralama baribir maoshga qaragan bo‘lsa — «salary» yetishmaydi (✅ yo‘q), karta sababini aytadi', () => {
    const p = base({ category_id: '5' });
    const pr = parse({ categories });
    expect(
      missingFields(p, {
        hasPhoto: false,
        settings: null,
        categories: pr.categories,
      }),
    ).toEqual(['salary']);
    const text = renderPreview({ proposal: p, parse: pr, hasPhoto: false });
    expect(text).toContain('Kategoriya: Xodimlar oyligi');
    expect(text).toContain('Maosh xarajat qilib yozilmaydi');
    expect(text).toContain('Yetishmaydi:</b> boshqa kategoriya');
    expect(text).not.toContain('✅ tugmani bosing');
    // Eslatma o'zi shu matn bo'lsa — ikki marta yozilmaydi.
    const once = renderPreview({
      proposal: p,
      parse: pr,
      hasPhoto: false,
      notice: CASHIER_SALARY_TEXT,
    });
    expect(once.split('Maosh xarajat qilib yozilmaydi')).toHaveLength(2);
  });

  it('server rad matni (SALARY_VIA_PAYOUT_MESSAGE) taniladi', () => {
    expect(isSalaryRejection(SALARY_VIA_PAYOUT_MESSAGE)).toBe(true);
    expect(isSalaryRejection('Kassada mablag‘ yetarli emas')).toBe(false);
    expect(isSalaryRejection('')).toBe(false);
  });
});

describe('rangli karta va aniq tasdiq tugmasi (ega 2026-12-17)', () => {
  it.each([
    [base(), '🟥', 'Xarajat', '−'],
    [base({ operation: 'market_payment' }), '🟧', "Marketga to'lov", '−'],
    [base({ operation: 'courier_receive' }), '🟩', 'Kuryerdan kirim', '+'],
    [
      base({ operation: 'branch_receive', method: 'card' }),
      '🟩',
      'Filialdan kirim',
      '+',
    ],
    [
      base({ operation: 'courier_receive', method: 'card_to_market' }),
      '🟦',
      "O'tkazma: kuryer → market",
      '',
    ],
    [
      base({ operation: 'branch_receive', method: 'card_to_market' }),
      '🟦',
      "O'tkazma: filial → market",
      '',
    ],
    [base({ operation: 'card_transfer' }), '🟪', 'Kartadan kartaga', ''],
    [
      base({ operation: 'card_convert', convert_direction: 'card_to_cash' }),
      '🟪',
      'Karta → naqd',
      '',
    ],
    [base({ operation: 'unknown' }), '⬜', 'Amal aniqlanmadi', ''],
  ])(
    '%#: rang va ishora bosh kassaga ta’sirga qarab',
    (p, mark, title, sign) => {
      expect(cardLook(p)).toMatchObject({ mark, title, sign });
    },
  );

  it('⭐ karta birinchi qatori — rangli sarlavha, ikkinchisi — ishorali summa va ta’sir', () => {
    const html = renderPreview({
      proposal: base(),
      parse: parse(),
      hasPhoto: false,
    });
    const [first, second] = html.split('\n');
    expect(first).toBe('🟥🟥🟥 <b>Xarajat</b>');
    expect(second).toBe("<b>− 2 000 000 so'm</b> — bosh kassadan chiqadi");
    expect(html).not.toContain('Amal:');
    expect(bannerLines(base({ operation: 'courier_receive' }), 50_000)[1]).toBe(
      "<b>+ 50 000 so'm</b> — bosh kassaga kiradi",
    );
    expect(
      bannerLines(
        base({ operation: 'courier_receive', method: 'card_to_market' }),
        20_000,
      )[1],
    ).toBe("<b>20 000 so'm</b> — bosh kassaga tegmaydi");
    // Summa yozilmagan — karta baribir chiqadi, summa so'raladi.
    expect(bannerLines(base(), null)[1]).toContain('yozilmagan');
  });

  it('⭐ tasdiq tugmasi AYNAN amalni yozadi', () => {
    const pr = parse();
    expect(confirmLabel(base(), pr)).toBe('✅ Xarajat yozish: 2 000 000 naqd');
    expect(
      confirmLabel(
        base({
          operation: 'market_payment',
          typed_amount: 15_000,
          counterparty: { id: '7', title: 'eBaazar', balance: -50_000 },
        }),
        pr,
      ),
    ).toBe("✅ To'lash: eBaazar — 15 000 naqd");
    expect(
      confirmLabel(
        base({
          operation: 'courier_receive',
          typed_amount: 50_000,
          method: 'card',
          counterparty: { id: '9', title: 'Rizo', balance: 0 },
        }),
        pr,
      ),
    ).toBe('✅ Qabul qilish: Rizo — 50 000 karta');
    expect(
      confirmLabel(
        base({
          operation: 'branch_receive',
          typed_amount: 20_000,
          method: 'card_to_market',
          counterparty: { id: '2', title: 'Chilonzor filiali', balance: 0 },
          market: { id: '7', title: 'eBaazar', balance: 0 },
        }),
        pr,
      ),
    ).toBe("✅ O'tkazish: Chilonzor f… → eBaazar 20 000");
    expect(
      confirmLabel(
        base({
          operation: 'card_transfer',
          typed_amount: 5_000,
          from_card_id: '11',
          to_card_id: '12',
        }),
        pr,
      ),
    ).toBe("✅ O'tkazish: Humo → Uzcard 5 000");
    expect(
      confirmLabel(
        base({
          operation: 'card_convert',
          typed_amount: 10_000,
          convert_direction: 'cash_to_card',
        }),
        pr,
      ),
    ).toBe('✅ Naqdni kartaga: 10 000');
  });

  it('bekor qilingan karta — kulrang, summa ustidan chiziq; taklifsiz — null', () => {
    expect(cancelledBanner(base())).toBe(
      "⬜⬜⬜ <b>Xarajat</b> — bekor qilindi\n<s>2 000 000 so'm</s>",
    );
    expect(cancelledBanner(null)).toBeNull();
  });

  it.each([
    ['kecha Baraka ga 2 mln naqd', 'kecha'],
    ['Kechagi ijara 2 mln', 'Kechagi'],
    ["o'tgan kuni eBaazarga 15 ming", "o'tgan kuni"],
    ['15-dekabr ijara 2 mln', '15-dekabr'],
    ['3 dekabrdagi ijara 2 mln', '3 dekabrdagi'],
    ['вчера эбазару 15 тыс', 'вчера'],
    ['кеча Эбазарга 15 минг', 'кеча'],
  ])('boshqa kun: «%s» → «%s»', (text, word) => {
    expect(otherDayMention(text)).toBe(word);
  });

  it.each([
    'kechasi qorovulga 200 ming',
    'Baraka ga ijara 2 mln',
    '2 marta 100 ming berdim',
    "o'tgan oyning qarzi 500 ming",
    '',
  ])('boshqa kun emas: «%s»', (text) => {
    expect(otherDayMention(text)).toBeNull();
  });

  it('⭐ «kecha» — ogohlantirish: amal BUGUNGI sana bilan yoziladi', () => {
    const html = renderPreview({
      proposal: base(),
      parse: parse(),
      hasPhoto: false,
      sourceText: 'kecha Baraka ga ijara 2 mln naqd',
    });
    expect(html).toContain('⚠️ <b>Diqqat:</b>');
    expect(html).toContain('BUGUNGI sana bilan yoziladi');
  });

  it('albomdagi izohsiz rasm — eslatma; chek qayerga ketishi aniq yoziladi', () => {
    const album = renderPreview({
      proposal: base({ operation: 'market_payment' }),
      parse: parse(),
      hasPhoto: true,
      album: true,
    });
    expect(album).toContain('Albomdagi rasm');
    expect(album).toContain("Chek faqat o'qildi — bu amal turida");
    const settings = {
      manual_expense: { photo_required: true },
      hq_transfer: { photo_required: false },
    };
    expect(
      renderPreview({
        proposal: base({ method: 'card', card_id: '11' }),
        parse: parse({ receipt_settings: settings }),
        hasPhoto: true,
      }),
    ).toContain('Chek rasmi kassa amaliga biriktiriladi');
    expect(
      renderPreview({
        proposal: base({
          operation: 'courier_receive',
          method: 'card',
          card_id: '11',
        }),
        parse: parse({ receipt_settings: settings }),
        hasPhoto: true,
      }),
    ).toContain('chek sozlamasi o‘chiq'.replace('‘', "'"));
  });

  it('natija kartasi ham rangli sarlavha bilan', () => {
    const html = renderDone({
      proposal: base(),
      parse: parse(),
      amount: 2_000_000,
    });
    expect(html.split('\n').slice(0, 3)).toEqual([
      '🟥🟥🟥 <b>Xarajat</b>',
      "<b>− 2 000 000 so'm</b> — bosh kassadan chiqadi",
      '✅ <b>Kassaga yozildi</b>',
    ]);
  });
});

describe('egasining cheklari (staging 2026-12-18) — o`xshash nomzod o`zi tanlanmaydi', () => {
  it('⭐ «25 млн камол ака»: yagona nomzod faqat o`xshash (`weak`) — filial tanlanmaydi, tasdiq yo`q', () => {
    const data = {
      proposal: {
        operation: 'branch_receive',
        amount: 25_000_000,
        method: 'cash',
        counterparty_name: 'Kamol aka',
      },
      candidates: [
        {
          type: 'branch',
          id: '10',
          name: 'Toshkent shahar Shodiyor aka',
          balance: 300_000,
          weak: true,
        },
      ],
    };
    const parsed = parseFromResponse(data);
    expect(parsed.candidates[0]).toMatchObject({ id: '10', weak: true });
    const p = proposalFromParse(data, parsed);
    expect(p.counterparty).toBeNull();
    expect(missingFields(p, { hasPhoto: false, settings: null })).toContain(
      'counterparty',
    );
    // bayroqsiz yagona nomzod — avvalgidek tanlanadi
    const strong = parseFromResponse({
      ...data,
      candidates: [{ ...data.candidates[0], weak: undefined }],
    });
    expect(proposalFromParse(data, strong).counterparty?.id).toBe('10');
  });

  it('⭐ (ega 2026-12-19) «yumii» → YOUME: o`xshashlari `weak` bo`lsa ham g`olib tanlanadi, kartada izoh', () => {
    const c = (id: string, name: string, weak?: true) => ({
      type: 'market' as const,
      id,
      name,
      balance: null,
      ...(weak ? { weak } : {}),
    });
    const rows = [c('31', 'YOUME'), c('33', 'Yomon narx', true)];
    expect(autoPick(rows, 'yumii')?.id).toBe('31');
    // Ikkitasi ham ishonchli — admin tanlaydi.
    expect(autoPick([c('31', 'YOUME'), c('35', 'Yumee')], 'yumii')).toBeNull();

    const match = counterpartyMatchOf({
      kind: 'guessed',
      operation: 'market_payment',
      types: ['market'],
      near: true,
    });
    const p = base({
      operation: 'market_payment',
      counterparty: { id: '31', title: 'YOUME', balance: null },
      counterparty_query: 'yumii',
    });
    expect(counterpartyNote(p, match, rows)).toBe(
      "«yumii» — «YOUME» deb tushunildi. Boshqa bo'lsa — nomini yozing yoki ayting.",
    );
    // Admin boshqasini tanladi — izoh yo'q.
    expect(
      counterpartyNote(
        { ...p, counterparty: { id: '33', title: 'Yomon narx' } },
        match,
        rows,
      ),
    ).toBeNull();
  });

  it('autoPick: `weak` faqat `true` bo`lsa; nomi aynan mos — tanlanadi', () => {
    const c = (over: Record<string, unknown> = {}) => ({
      type: 'courier' as const,
      id: '5',
      name: 'Ramziddin',
      balance: null,
      ...over,
    });
    expect(autoPick([c({ weak: true })], 'Ramzi')).toBeNull();
    expect(autoPick([c()], 'Ramzi')?.id).toBe('5');
    expect(
      parseFromResponse({ candidates: [c({ weak: 'yes' })] }).candidates[0],
    ).not.toHaveProperty('weak');
    expect(
      autoPick(
        [c({ weak: true }), c({ id: '6', name: 'Ramzi', weak: true })],
        'ramzi',
      )?.id,
    ).toBe('6');
  });
});

describe('(2026-12-18 staging sinovi) kartada oldindan ogohlantirish', () => {
  const now = new Date('2026-12-18T15:00:00Z');

  it('kuryer kassasidan ko`p summa — «qabul qilib bo`lmaydi»; teng yoki kam — yo`q', () => {
    const over = base({
      operation: 'courier_receive',
      typed_amount: 1_200_000,
      counterparty: { id: '7', title: 'Fatxulla', balance: 0 },
    });
    expect(overBalanceLine(over)).toBe(
      "Kuryer «Fatxulla» kassasida 0 — 1 200 000 qabul qilib bo'lmaydi (kassadagidan ko'p). Summani yoki kuryerni tekshiring",
    );
    expect(
      overBalanceLine({
        ...over,
        counterparty: { id: '7', title: 'Fatxulla', balance: 1_200_000 },
      }),
    ).toBeNull();
    // Kassa noma'lum — ogohlantirish yo'q.
    expect(
      overBalanceLine({ ...over, counterparty: { id: '7', title: 'F' } }),
    ).toBeNull();
  });

  it('market / filial — qoldiq qanchaga tushishi va «qarzga ishlamasa rad etiladi»', () => {
    expect(
      overBalanceLine(
        base({
          operation: 'market_payment',
          typed_amount: 500_000,
          counterparty: { id: '5', title: 'eBaazar', balance: -7_645_000 },
        }),
      ),
    ).toBe(
      "Market «eBaazar» kassasida −7 645 000 — summa undan ko'p, kassasi −8 145 000 bo'ladi. Market qarzga ishlamasa, server rad etadi",
    );
    expect(
      overBalanceLine(
        base({
          operation: 'branch_receive',
          typed_amount: 300_000,
          counterparty: { id: '3', title: 'Chilonzor', balance: 100_000 },
        }),
      ),
    ).toContain('Filial «Chilonzor» kassasida 100 000');
    // Xarajatda kontragent kassasi yo'q.
    expect(overBalanceLine(base())).toBeNull();
  });

  it('summa hali tanlanmagan (chek ≠ yozilgan) — kassa ogohlantirishi yo`q', () => {
    expect(
      overBalanceLine(
        base({
          operation: 'courier_receive',
          typed_amount: 400_000,
          receipt_amount: 420_000,
          counterparty: { id: '7', title: 'F', balance: 0 },
        }),
      ),
    ).toBeNull();
  });

  it('eski chek (3 kundan) kartada ko`rinadi; yangi chekda — yo`q', () => {
    const receipt = (date: string) =>
      parse({
        receipt: {
          amount: 2_500_000,
          currency: 'UZS',
          date,
          recipient_name: null,
          recipient_card_last4: null,
          payer_name: null,
          payer_card_last4: null,
          bank: null,
          reference: null,
        },
      });
    expect(warningLines(base(), receipt('10.12.2026'), now)).toEqual([
      'Chek sanasi (10.12.2026) 3 kundan eski — shu chek avval kiritilmaganini tekshiring',
    ]);
    expect(warningLines(base(), receipt('18.12.2026 13:20'), now)).toEqual([]);
    const html = renderPreview({
      proposal: base(),
      parse: receipt('10.12.2026'),
      hasPhoto: true,
      now,
    });
    expect(html).toContain('⚠️ <b>Diqqat:</b>');
    expect(html).toContain('3 kundan eski');
  });
});

describe('davom xabari — qo`lda tanlangani saqlanadi (2026-12-19)', () => {
  const ctx = () => parse({ categories: [{ id: '3', name: 'Ijara' }] });
  const picks = (prev: CashierProposal, next: CashierProposal) =>
    carryOf(recordPicks(prev, next, ctx()), ctx())!;

  it('⭐ tugma bilan tanlangan karta va yozilgan summa — yo`qolmaydi', () => {
    const read = base({ method: 'card' });
    const carry = picks(read, {
      ...read,
      card_id: '12',
      manual_amount: 300_000,
    });
    const p = applyCarry(read, carry, ctx(), "yo'q, dekabr ijarasi");
    expect(p).toMatchObject({ card_id: '12', manual_amount: 300_000 });
    // Ikkinchi davom xabari ham (zanjir).
    expect(applyCarry(read, carryOf(p, ctx())!, ctx(), 'xo`p')).toMatchObject({
      card_id: '12',
    });
  });

  it.each(["yo'q, boshqa kartadan", 'humodan edi', 'naqd berdim'])(
    '⭐ tuzatish karta / usul haqida («%s») — eski tanlov qaytarilmaydi',
    (own) => {
      const read = base({ method: 'card' });
      const carry = picks(read, { ...read, card_id: '12' });
      expect(applyCarry(read, carry, ctx(), own).card_id).toBeNull();
    },
  );

  it('bot karta haqida boshqa taxmin qildi — eski tanlov qaytarilmaydi', () => {
    const read = base({ method: 'card' });
    const carry = picks(read, { ...read, card_id: '12' });
    const other = {
      ...ctx(),
      card_match: { card: { reason: 'unnamed' as const, card_ids: ['11'] } },
    };
    expect(applyCarry(read, carry, other, 'Kamoldan').card_id).toBeNull();
  });

  it('⭐ kontragent: nom o`sha — tanlangani qoladi; tuzatishda boshqa nom — yangisi', () => {
    const read = base({
      operation: 'market_payment',
      category_id: null,
      counterparty_query: 'Baraka',
    });
    const market = { id: '22', title: 'Baraka Savdo', balance: 0 };
    const carry = picks(read, { ...read, counterparty: market });
    expect(
      applyCarry(read, carry, ctx(), "izohini to'g'irla").counterparty,
    ).toEqual(market);
    const fresh = {
      ...read,
      counterparty_query: 'Alion',
      counterparty: { id: '5', title: 'Alion' },
    };
    expect(
      applyCarry(fresh, carry, ctx(), 'Alionga').counterparty,
    ).toMatchObject({ id: '5' });
  });

  it('amal turi va yozib almashtirilgan nom — o`qilgani o`zgarmasa qoladi', () => {
    const read = base({ category_id: null });
    const carry = picks(read, {
      ...read,
      operation: 'market_payment',
      counterparty: { id: '7', title: 'Barakashop' },
      counterparty_query: 'Barakashop',
    });
    expect(applyCarry(read, carry, ctx(), 'bugun')).toMatchObject({
      operation: 'market_payment',
      counterparty: { id: '7' },
      counterparty_query: 'Barakashop',
    });
    const courier = { ...read, operation: 'courier_receive' as const };
    expect(applyCarry(courier, carry, ctx(), 'kuryerdan').operation).toBe(
      'courier_receive',
    );
  });

  it('⭐ tuzatishda yangi summa — qo`lda yozilgan eski summa qaytmaydi', () => {
    const read = base();
    const carry = picks(read, { ...read, manual_amount: 300_000 });
    const fresh = { ...read, typed_amount: 3_000_000 };
    expect(
      effectiveAmount(applyCarry(fresh, carry, ctx(), "yo'q, 3 mln edi")),
    ).toBe(3_000_000);
  });

  it('qo`lda yozilgan izoh — qoladi; «izohi …» deyilsa, yangisi', () => {
    const read = base();
    const typed = { ...read, comment: 'mening', manual_comment: 'mening' };
    const carry = picks(read, typed);
    const fresh = { ...read, comment: 'AI izohi' };
    expect(applyCarry(fresh, carry, ctx(), 'Barakaga').comment).toBe('mening');
    expect(applyCarry(fresh, carry, ctx(), "yo'q, izohi boshqa").comment).toBe(
      'AI izohi',
    );
  });

  it.each([
    ["yo'q, 3 mln edi", true],
    ['Yoq Barakashopga', true],
    ["to'g'risi naqd", true],
    ['xato, 500 ming', true],
    ['нет, 300 тысяч', true],
    ["yo'q", false],
    ["yo'q, kerak emas", false],
    ["yo'qotilgan tovar 200 ming", false],
    ['kartadan emas, naqd 500 ming berdim', false],
    ['xatolik jarimasi 50 ming', false],
  ])('isCorrection «%s» → %s', (text, expected) => {
    expect(isCorrection(text)).toBe(expected);
  });

  it('hech narsa tanlanmagan — olib o`tiladigan narsa yo`q', () => {
    expect(carryOf(base(), ctx())).toBeNull();
    expect(carryOf(null, null)).toBeNull();
  });
});

describe('maosh / avans (ega 2026-12-19)', () => {
  const salary = (over: Partial<CashierProposal> = {}) =>
    base({
      operation: 'salary_payment',
      typed_amount: 200_000,
      category_id: null,
      counterparty: {
        type: 'staff',
        id: '71',
        title: 'Shaxriyor',
        balance: 1_500_000,
      },
      counterparty_query: 'Shaxriyor',
      comment: 'oyligidan',
      ...over,
    });
  const ctx = { hasPhoto: false, settings: null };
  const view = (p: CashierProposal, sourceText?: string) =>
    renderPreview({ proposal: p, parse: parse(), hasPhoto: false, sourceText });

  it('⭐ so`rov — ilovadagi «Maosh to‘lash» yo`li; kategoriya so`ralmaydi, xodim shart', () => {
    expect(missingFields(salary(), ctx)).toEqual([]);
    expect(missingFields(salary({ counterparty: null }), ctx)).toEqual([
      'counterparty',
    ]);
    expect(buildOperationRequest(salary(), null)).toEqual({
      method: 'POST',
      path: '/finance/salaries/pay',
      body: {
        user_id: '71',
        amount: 200_000,
        method: 'cash',
        comment: 'oyligidan · Telegram bot',
      },
    });
    expect(
      buildOperationRequest(
        salary({ method: 'card', card_id: '11', comment: null }),
        null,
      )?.body,
    ).toMatchObject({
      method: 'click',
      card_id: '11',
      comment: 'maosh hisobidan · Telegram bot',
    });
  });

  it('⭐ karta: pul chiqadi, maosh qoldig`i va to`lovdan keyingi holat', () => {
    const text = view(salary());
    expect(text).toContain('🟫🟫🟫 <b>Maosh / avans</b>');
    expect(text).toContain('xodim maosh hisobidan ayriladi');
    expect(text).toContain("unga qarzimiz 1 500 000 so'm");
    expect(text).toContain(
      "To'lovdan keyin unga qarzimiz 1 300 000 so'm qoladi",
    );
    expect(confirmLabel(salary(), [])).toContain('Maosh: Shaxriyor');
  });

  it('⭐ qoldiqdan ko`p — xato emas, «avans bo`ladi» deb aytiladi', () => {
    const p = salary({ typed_amount: 2_000_000 });
    expect(view(p)).toContain("To'lovdan keyin 500 000 so'm avans bo'ladi");
    expect(overBalanceLine(p)).toBeNull();
    expect(view(salary({ typed_amount: 1_500_000 }))).toContain(
      "maosh hisobi 0 bo'ladi",
    );
  });

  it('⭐ «bonus» — maoshdan ayrilishi aytiladi', () => {
    expect(view(salary(), 'Shaxriyorga 200 ming bonus')).toContain(
      'maosh hisobidan AYRILADI',
    );
    expect(view(salary(), 'Shaxriyorga 200 ming avans')).not.toContain(
      'AYRILADI',
    );
  });

  it('⭐ yozilgach — xodimning yangi maosh hisobi', () => {
    const done = (salaryBalance: number) =>
      renderDone({
        proposal: salary(),
        parse: parse(),
        amount: 200_000,
        salaryBalance,
      });
    expect(done(1_300_000)).toContain("Endi: unga qarzimiz 1 300 000 so'm");
    expect(done(-100_000)).toContain("Endi: avans olgan 100 000 so'm");
  });

  it('⭐ xodim maosh ro`yxatida yo`q — sababi aytiladi', () => {
    const p = salary({ counterparty: null });
    const note = (match: CashierParse['counterparty_match']) =>
      counterpartyNote(p, match);
    expect(
      note({ kind: 'not_found', operation: 'salary_payment', types: [] }),
    ).toContain("maosh belgilanmagan yoki maoshini filial to'laydi");
    expect(
      note({
        kind: 'other_type',
        operation: 'salary_payment',
        types: ['courier'],
      }),
    ).toContain("kuryerlar ro'yxatida bor, lekin maosh ro'yxatida yo'q");
  });
});
