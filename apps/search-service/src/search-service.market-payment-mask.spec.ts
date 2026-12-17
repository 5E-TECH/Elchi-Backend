/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import {
  masksMarketPaymentInSearch,
  SearchServiceService,
} from './search-service.service';

/**
 * Ega 2026-12-07 (rollback rejasi, 2-bosqich qoldig'i) — kuryer va filial
 * xodimi HQ marketga to'laganini KO'RMAYDI. Global qidiruvda `q=paid` bilan
 * esa kuryer o'z buyurtmalaridan qaysi biri marketga to'langanini ajratib
 * olardi: buyurtma hujjatining `content` i holatdan boshlanadi, `tags` da
 * holat bor. Bu rollar uchun moslash niqoblangan holat (`paid` /
 * `partly_paid` → `sold`) bilan; market va superadmin — avvalgidek.
 *
 * SQL ifoda lokal Postgres'da tekshirilgan; bu yerda — qaysi rolga qaysi
 * ifoda ketishi va uning JS'dagi aynan ma'nosi (`paid` → `sold`).
 */

function captureQClause(roles: string[], q = 'paid') {
  let clause: string | null = null;
  const qb: Record<string, any> = {};
  const chain = () => qb;
  Object.assign(qb, {
    where: chain,
    andWhere: (sql: string) => {
      if (sql.includes(':qLike')) clause = sql;
      return qb;
    },
    orderBy: chain,
    skip: chain,
    take: chain,
    getManyAndCount: async () => [[], 0],
  });
  const repo = { createQueryBuilder: jest.fn(() => qb) };
  const service = new SearchServiceService(repo as never);
  return service
    .query({ q, requester: { id: '26', roles } })
    .then(() => clause as string | null);
}

/** `MASKED_CONTENT_SQL` / `MASKED_TAGS_SQL` ning JS'dagi aynan ma'nosi. */
const maskContent = (source: string, content: string) =>
  source === 'order'
    ? content.replace(/^(partly_paid|paid)( |$)/, 'sold$2')
    : content;
const maskTags = (tags: string[]) =>
  tags.map((tag) => (tag === 'paid' || tag === 'partly_paid' ? 'sold' : tag));

describe('global qidiruv — kuryer / filial xodimiga market to‘lovi ko‘rinmaydi', () => {
  it.each([
    [['courier'], true],
    [['manager'], true],
    [['branch'], true],
    [['registrator'], true],
    [['superadmin'], false],
    [['admin'], false],
    [['market'], false],
    [['market_operator'], false],
    [['logist'], false],
    [['courier', 'superadmin'], false],
    [['manager', 'market'], false],
  ])('%j → niqob %s', (roles, expected) => {
    expect(masksMarketPaymentInSearch(roles)).toBe(expected);
  });

  it('kuryer: content va tags niqoblangan ifoda bilan solishtiriladi', async () => {
    const clause = await captureQClause(['courier']);
    expect(clause).toContain(
      "regexp_replace(doc.content, '^(partly_paid|paid)( |$)', 'sold\\2')",
    );
    expect(clause).toContain(
      "ANY(array_replace(array_replace(doc.tags, 'partly_paid', 'sold'), 'paid', 'sold'))",
    );
    expect(clause).not.toContain(' doc.content ILIKE');
  });

  it('superadmin va market: avvalgidek (asl content / tags)', async () => {
    for (const roles of [['superadmin'], ['market']]) {
      const clause = await captureQClause(roles);
      expect(clause).toContain('doc.content ILIKE :qLike');
      expect(clause).toContain(':qRaw = ANY(doc.tags)');
      expect(clause).not.toContain('regexp_replace(doc.content');
    }
  });

  it('niqob ma‘nosi: to‘langan buyurtma «paid» bilan topilmaydi, «sold» bilan topiladi', () => {
    const like = (needle: string, text: string) =>
      text.toLowerCase().includes(needle.toLowerCase());
    const paidOrder = {
      source: 'order',
      content: 'paid Chilonzor 5 7 50',
      tags: ['order', 'paid', 'address'],
    };
    const partly = {
      source: 'order',
      content: 'partly_paid Yunusobod',
      tags: ['order', 'partly_paid'],
    };
    for (const doc of [paidOrder, partly]) {
      const content = maskContent(doc.source, doc.content);
      const tags = maskTags(doc.tags);
      expect(like('paid', content) || tags.includes('paid')).toBe(false);
      expect(like('sold', content) && tags.includes('sold')).toBe(true);
    }
    // Manzil / izohdagi so'z o'zgarmaydi (faqat boshidagi holat).
    expect(maskContent('order', 'sold paid-uchastka')).toBe(
      'sold paid-uchastka',
    );
    // Buyurtma bo'lmagan hujjat — tegilmaydi.
    expect(maskContent('catalog', 'paid kurs')).toBe('paid kurs');
  });
});
