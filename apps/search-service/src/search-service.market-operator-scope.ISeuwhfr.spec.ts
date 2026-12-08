/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await, @typescript-eslint/no-implied-eval */
import { SearchServiceService } from './search-service.service';

/**
 * ISeuwhfr — global qidiruv (`search.query`): market operatori buyurtma
 * hujjatlarini BIRIKTIRILGAN MARKETI bo'yicha ko'radi. Ilgari doira faqat
 * so'rovchining o'z id si (market/kuryer/mijoz) edi — operator id si hech
 * qaysi buyurtmaning `market_id` si emas, natijada operator o'z marketining
 * buyurtmasini ham topmasdi.
 *
 * Buyurtma doirasi bandi (SQL) JS ifodaga o'giriladi va indeks hujjatlariga
 * qo'llanadi — qaysi hujjat CHIQISHI tekshiriladi. Noma'lum SQL bo'lagi —
 * xato (band o'zgarsa test uni ham yangilashni talab qiladi).
 */

type Doc = {
  id: string;
  source: string;
  type: string;
  sourceId: string;
  title: string;
  metadata: Record<string, unknown> | null;
};

const SCOPE_TOKENS: Array<[RegExp, string]> = [
  // 3b: 2+ faol marketli operator — `= ANY(:ids)`.
  [
    /doc\.metadata->>'(\w+)' = ANY\(:(\w+)\)/g,
    "p.$2.includes(doc.metadata?.['$1'] ?? null)",
  ],
  [/doc\.source <> :(\w+)/g, 'doc.source !== p.$1'],
  [/doc\.source = :(\w+)/g, 'doc.source === p.$1'],
  [/doc\.type = :(\w+)/g, 'doc.type === p.$1'],
  [/doc\.type IN \(:\.\.\.(\w+)\)/g, 'p.$1.includes(doc.type)'],
  [/doc\.source NOT IN \(:\.\.\.(\w+)\)/g, '!p.$1.includes(doc.source)'],
  [
    /doc\.metadata->>'(\w+)' = :(\w+)/g,
    "(doc.metadata?.['$1'] ?? null) === p.$2",
  ],
  [/:(\w+) <> ''/g, "p.$1 !== ''"],
  [/\bOR\b/g, '||'],
  [/\bAND\b/g, '&&'],
];

function compile(sql: string, params: Record<string, unknown>) {
  let js = sql.replace(/\s+/g, ' ');
  for (const [re, to] of SCOPE_TOKENS) js = js.replace(re, to);
  if (/:\w|->>|\bIN\b|ILIKE|ANY\(/.test(js)) {
    throw new Error(`noma'lum SQL bo'lagi: ${js}`);
  }
  const fn = new Function('doc', 'p', `return (${js});`) as (
    d: Doc,
    p: Record<string, unknown>,
  ) => boolean;
  return (doc: Doc) => fn(doc, params);
}

function setup(docs: Doc[]) {
  const filters: Array<(doc: Doc) => boolean> = [];
  const clauses: Array<{ sql: string; params: Record<string, unknown> }> = [];
  const qb: Record<string, any> = {};
  const chain = () => qb;
  Object.assign(qb, {
    where: chain,
    andWhere: (sql: string, params: Record<string, unknown> = {}) => {
      clauses.push({ sql, params });
      // isDeleted/type/q bandlari bu testda ishlatilmaydi.
      if (!/isDeleted|^doc\.type = :type$|qLike/.test(sql)) {
        filters.push(compile(sql, params));
      }
      return qb;
    },
    orderBy: chain,
    skip: chain,
    take: chain,
    getManyAndCount: async () => {
      const found = docs.filter((doc) => filters.every((f) => f(doc)));
      return [found, found.length];
    },
  });
  const repo = { createQueryBuilder: jest.fn(() => qb) };
  const service = new SearchServiceService(repo as never);
  return { service, clauses };
}

const order = (id: string, metadata: Record<string, unknown>): Doc => ({
  id: `doc-${id}`,
  source: 'order',
  type: 'order',
  sourceId: id,
  title: `Order #${id}`,
  metadata,
});

const DOCS: Doc[] = [
  order('101', { market_id: '7', customer_id: '50', courier_id: '30' }),
  order('102', { market_id: '7', customer_id: '51' }),
  order('201', { market_id: '8', customer_id: '52' }),
  order('202', { market_id: '8', courier_id: '40' }),
  {
    id: 'doc-p1',
    source: 'catalog',
    type: 'product',
    sourceId: '900',
    title: 'Telefon',
    metadata: { user_id: '7' },
  },
  {
    id: 'doc-p2',
    source: 'catalog',
    type: 'product',
    sourceId: '901',
    title: 'Planshet',
    metadata: { user_id: '8' },
  },
  {
    id: 'doc-post1',
    source: 'logistics',
    type: 'post',
    sourceId: '300',
    title: 'Post #300',
    metadata: { courier_id: '30', region_id: '5' },
  },
  {
    id: 'doc-post2',
    source: 'logistics',
    type: 'post',
    sourceId: '301',
    title: 'Post #301',
    metadata: { courier_id: '40', region_id: '5' },
  },
  {
    id: 'doc-r1',
    source: 'logistics',
    type: 'region',
    sourceId: '5',
    title: 'Toshkent',
    metadata: null,
  },
  {
    id: 'doc-u1',
    source: 'identity',
    type: 'customer',
    sourceId: '50',
    title: 'Ali',
    metadata: { phone_number: '+998901112233' },
  },
];

const ids = (res: any) =>
  (res.data.items as Doc[]).map((d) => d.sourceId).sort();

describe('search.query — market operatori doirasi (ISeuwhfr)', () => {
  it('⭐ operator (market #7) — faqat #7 buyurtmalari va mahsulotlari + viloyat nomlari; PII yo‘q', async () => {
    const { service } = setup(DOCS);
    const res = await service.query({
      requester: { id: '77', roles: ['market_operator'], market_id: '7' },
    });
    expect(ids(res)).toEqual(['101', '102', '5', '900']);
    // Imtiyozsiz proyeksiya — metadata/content yo'q.
    expect(res.data.items[0]).not.toHaveProperty('metadata');
  });

  it('boshqa market (#8) buyurtmasi operatorga chiqmaydi', async () => {
    const { service } = setup(DOCS);
    const res = await service.query({
      requester: { id: '77', roles: ['market_operator'], market_id: '7' },
    });
    expect(ids(res)).not.toContain('201');
    expect(ids(res)).not.toContain('202');
    // Boshqa market mahsuloti va kuryer pochtalari ham yo'q.
    expect(ids(res)).not.toContain('901');
    expect(ids(res)).not.toContain('300');
  });

  it('market biriktirilmagan / noto‘g‘ri market_id — buyurtma chiqmaydi (fail-closed)', async () => {
    for (const market_id of ['', null, undefined, "7' OR '1'='1", 'abc']) {
      const { service, clauses } = setup(DOCS);
      const res = await service.query({
        requester: { id: '77', roles: ['market_operator'], market_id },
      });
      expect(ids(res)).toEqual(['5']);
      expect(JSON.stringify(clauses)).not.toContain('operatorMarketIds');
    }
  });

  it('3b (ega D5): 2+ faol marketli operator — `market_ids` dagi HAMMA marketlar buyurtmalari, boshqasi yo`q; yaroqsiz id lar tashlanadi', async () => {
    const { service } = setup(DOCS);
    const res = await service.query({
      requester: {
        id: '77',
        roles: ['market_operator'],
        market_id: '999',
        market_ids: ['7', '8', "1' OR '1'='1", null],
      },
    });
    expect(ids(res)).toEqual(['101', '102', '201', '202', '5', '900', '901']);

    const one = setup(DOCS);
    const res2 = await one.service.query({
      requester: { id: '77', roles: ['market_operator'], market_ids: ['8'] },
    });
    expect(ids(res2)).toEqual(['201', '202', '5', '901']);

    // Bo'sh / hammasi yaroqsiz ro'yxat — `market_id` ga tushadi; u ham
    // bo'lmasa — buyurtma chiqmaydi.
    const empty = setup(DOCS);
    const res3 = await empty.service.query({
      requester: { id: '77', roles: ['market_operator'], market_ids: ['x'] },
    });
    expect(ids(res3)).toEqual(['5']);
  });

  it('market_id faqat market_operator rolida hisobga olinadi (market/kuryer — e’tiborsiz)', async () => {
    const market = setup(DOCS);
    const res = await market.service.query({
      requester: { id: '8', roles: ['market'], market_id: '7' },
    });
    expect(ids(res)).toEqual(['201', '202', '5', '901']);

    const courier = setup(DOCS);
    const res2 = await courier.service.query({
      requester: { id: '30', roles: ['courier'], market_id: '8' },
    });
    expect(ids(res2)).toEqual(['101', '300', '5']);
  });

  it('admin — doira yo‘q (o‘zgarmagan)', async () => {
    const { service, clauses } = setup(DOCS);
    const res = await service.query({
      requester: { id: '1', roles: ['admin'], market_id: '7' },
    });
    expect(ids(res)).toEqual([
      '101',
      '102',
      '201',
      '202',
      '300',
      '301',
      '5',
      '50',
      '900',
      '901',
    ]);
    expect(clauses.some((c) => c.sql.includes('ownOrderSource'))).toBe(false);
  });

  it('market (operator emas) — operator bandi qo‘shilmaydi', async () => {
    const { service, clauses } = setup(DOCS);
    await service.query({ requester: { id: '7', roles: ['market'] } });
    const scope = clauses.find((c) => c.sql.includes('ownOrderSource'));
    expect(scope?.params).toMatchObject({ ownOrderSource: 'order', rid: '7' });
    expect(scope?.params).not.toHaveProperty('operatorMarketIds');
    expect(scope?.sql).not.toContain('operatorMarketIds');
  });
});

/**
 * 2026-12-08 — global qidiruv har rolga «faqat o'zi ko'ra oladigani»: ilgari
 * imtiyozsiz rollarga buyurtmadan boshqa HAMMA hujjat ochiq edi (boshqa
 * marketlarning mahsulotlari, boshqa kuryerlarning pochtalari). Endi oq
 * ro'yxat: viloyat/tuman nomlari + o'z buyurtmasi/mahsuloti/pochtasi.
 */
describe('search.query — imtiyozsiz rollar oq ro‘yxati (2026-12-08)', () => {
  const EXTRA: Doc[] = [
    ...DOCS,
    {
      id: 'doc-d1',
      source: 'logistics',
      type: 'district',
      sourceId: '501',
      title: 'Chilonzor',
      metadata: { region_id: '5' },
    },
    // Oq ro'yxatda yo'q manba — hech kimga (imtiyozsiz) chiqmasin.
    {
      id: 'doc-x1',
      source: 'branch',
      type: 'branch',
      sourceId: '14',
      title: 'Filial 14',
      metadata: { market_id: '7', courier_id: '30', user_id: '7' },
    },
    // Buyurtma emas, lekin metadata'da shu id — endi ochilmaydi.
    {
      id: 'doc-x2',
      source: 'catalog',
      type: 'category',
      sourceId: '77',
      title: 'Kategoriya',
      metadata: { user_id: '7', market_id: '7' },
    },
  ];

  it('⛔ menejer / registrator / filial — faqat viloyat-tuman nomlari (buyurtmani ro‘yxatdan oladi)', async () => {
    for (const role of ['manager', 'registrator', 'branch']) {
      const { service } = setup(EXTRA);
      const res = await service.query({
        requester: { id: '9', roles: [role] },
      });
      expect(ids(res)).toEqual(['5', '501']);
    }
  });

  it('kuryer — o‘z buyurtmasi va o‘ziga biriktirilgan pochta; boshqa kuryer pochtasi, mahsulot yo‘q', async () => {
    const { service } = setup(EXTRA);
    const res = await service.query({
      requester: { id: '40', roles: ['courier'] },
    });
    expect(ids(res)).toEqual(['202', '301', '5', '501']);
  });

  it('market — o‘z buyurtmalari va mahsulotlari; begona market mahsuloti, pochta, boshqa manba yo‘q', async () => {
    const { service } = setup(EXTRA);
    const res = await service.query({
      requester: { id: '7', roles: ['market'] },
    });
    expect(ids(res)).toEqual(['101', '102', '5', '501', '900']);
  });

  it('mijoz — faqat o‘z buyurtmalari', async () => {
    const { service } = setup(EXTRA);
    const res = await service.query({
      requester: { id: '51', roles: ['customer'] },
    });
    expect(ids(res)).toEqual(['102', '5', '501']);
  });

  it('id yo‘q (buzuq token) — faqat geo nomlar (fail-closed)', async () => {
    for (const id of ['', undefined]) {
      const { service, clauses } = setup(EXTRA);
      const res = await service.query({
        requester: { id, roles: ['market', 'courier'] },
      });
      expect(ids(res)).toEqual(['5', '501']);
      expect(JSON.stringify(clauses)).not.toContain(':rid');
    }
  });

  it('exclude_source=order — buyurtma hujjatlari chiqmaydi (header ro‘yxatdan oladi); admin uchun ham', async () => {
    const market = setup(EXTRA);
    const res = await market.service.query({
      excludeSource: 'order',
      requester: { id: '7', roles: ['market'] },
    });
    expect(ids(res)).toEqual(['5', '501', '900']);

    const admin = setup(EXTRA);
    const res2 = await admin.service.query({
      excludeSource: ' order ',
      requester: { id: '1', roles: ['admin'] },
    });
    expect(ids(res2)).not.toContain('101');
    expect(ids(res2)).toContain('50');

    const none = setup(EXTRA);
    await none.service.query({
      excludeSource: '',
      requester: { id: '1', roles: ['admin'] },
    });
    expect(none.clauses.some((c) => c.sql.includes('excludeSource'))).toBe(
      false,
    );
  });
});
