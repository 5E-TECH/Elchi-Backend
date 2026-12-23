import {
  hasPartnerReceipt,
  partnerReceiptProblem,
  partnerReceiptTotal,
  pickReceiptColumns,
  receiptColumnsOfItem,
  receiptLineOfRow,
  samePartnerReceipt,
} from './partner-receipt';

/** BE-135 (1-qism) — hamkor chek ma'lumoti qoidasi. */
const line = (over: Record<string, unknown> = {}) => ({
  name: 'Quloqchin #12',
  quantity: 2,
  price: 100_000,
  fiscal: {
    name: 'Quloqchin',
    mxik_code: '06402001001000000',
    package_code: '1505012',
    commitent_tin: '301234567',
    commission: true,
  },
  ...over,
});
const receipt = (over: Record<string, unknown> = {}) => ({
  items: [line()],
  delivery_price: 25_000,
  ...over,
});

describe('BE-135 — partnerReceiptProblem', () => {
  it('to`liq va jami COD ga teng — muammo yo`q', () => {
    expect(partnerReceiptTotal(receipt())).toBe(225_000);
    expect(partnerReceiptProblem(receipt(), 225_000)).toBeNull();
  });

  it('0 so`mlik narx va yetkazish — haqiqiy qiymat', () => {
    const free = { items: [line({ price: 0 })], delivery_price: 0 };
    expect(hasPartnerReceipt(free)).toBe(true);
    expect(partnerReceiptProblem(free, 0)).toBeNull();
  });

  it('miqdor berilmasa 1 (posilka qoidasi bilan bir xil)', () => {
    const one = receipt({ items: [line({ quantity: undefined })] });
    expect(partnerReceiptProblem(one, 125_000)).toBeNull();
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['items yo`q', { items: undefined }, /items bo'sh/],
    ['delivery_price yo`q', { delivery_price: undefined }, /delivery_price/],
    [
      'bitta qatorda chek yo`q',
      { items: [line(), { name: 'B', quantity: 1 }] },
      /items\[1\]\.price yo'q/,
    ],
    [
      'narx bor, fiscal yo`q',
      { items: [line({ fiscal: null })] },
      /items\[0\]\.fiscal yo'q/,
    ],
    ['kasr narx', { items: [line({ price: 10.5 })] }, /price butun so'm/],
    ['cheksiz katta narx', { items: [line({ price: 1e300 })] }, /price butun/],
    [
      'nom faqat bo`shliq (qator jimgina tashlanardi)',
      { items: [line({ name: '  ' })] },
      /items\[0\]\.name bo'sh/,
    ],
  ])('%s — sababi aytiladi', (_name, over, pattern) => {
    expect(partnerReceiptProblem(receipt(over), 225_000)).toMatch(pattern);
  });

  it.each<[string, Record<string, unknown>]>([
    ['mxik_code', { mxik_code: '0640200100100000' }],
    ['package_code', { package_code: 'A12' }],
    ['commitent_tin', { commitent_tin: '30123456' }],
    ['commission', { commission: false }],
    ['name', { name: '' }],
  ])(
    'fiscal.%s noto`g`ri — xabarda maydon bor, QIYMAT yo`q',
    (field, broken) => {
      const items = [line({ fiscal: { ...line().fiscal, ...broken } })];
      const problem = partnerReceiptProblem(receipt({ items }), 225_000);
      expect(problem).toContain(`items[0].fiscal.${field}`);
      expect(problem).not.toMatch(/30123456|A12|0640200/);
    },
  );

  it('jami COD ga teng emas — ikkala summa aytiladi', () => {
    expect(partnerReceiptProblem(receipt(), 200_000)).toBe(
      'chek jami (225000) cod_amount (200000) ga teng emas',
    );
  });
});

describe('BE-135 — ustunlarga o`girish', () => {
  it('chek maydonisiz qator — {} (eski yuklama o`zgarmaydi)', () => {
    expect(receiptColumnsOfItem({ name: 'A', quantity: 1 })).toEqual({});
    expect(hasPartnerReceipt({ items: [{ name: 'A', quantity: 1 }] })).toBe(
      false,
    );
    expect(hasPartnerReceipt({ items: [{ price: null }] })).toBe(false);
  });

  it('⭐ Tezkor qatori (unit_price + mxik_code, komitentsiz) hamkor cheki EMAS', () => {
    expect(
      pickReceiptColumns({ unit_price: 5000, mxik_code: '06402001001000000' }),
    ).toEqual({});
  });

  it('so`rov → ustun → so`rov: qiymat yo`qolmaydi', () => {
    const columns = receiptColumnsOfItem(line());
    expect(columns).toEqual({
      unit_price: 100_000,
      mxik_code: '06402001001000000',
      fiscal_name: 'Quloqchin',
      package_code: '1505012',
      commitent_tin: '301234567',
      is_commission: true,
    });
    expect(
      receiptLineOfRow({
        ...columns,
        product_name: 'Quloqchin #12',
        quantity: 2,
      }),
    ).toEqual(line());
  });
});

describe('BE-135 — samePartnerReceipt (takroriy POST)', () => {
  const other = line({ price: 5_000, quantity: 1 });

  it('qatorlar tartibi farq hisoblanmaydi', () => {
    expect(
      samePartnerReceipt(
        receipt({ items: [line(), other] }),
        receipt({ items: [other, line()] }),
      ),
    ).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['narx', { items: [line({ price: 1 })] }],
    ['miqdor', { items: [line({ quantity: 3 })] }],
    ['yetkazish', { delivery_price: 0 }],
    [
      'STIR',
      {
        items: [
          line({ fiscal: { ...line().fiscal, commitent_tin: '1'.repeat(9) } }),
        ],
      },
    ],
  ])('%s farq qilsa — boshqa chek', (_name, over) => {
    expect(samePartnerReceipt(receipt(), receipt(over))).toBe(false);
  });
});
