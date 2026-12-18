import { rmqSend } from '@app/common';
import { Brackets } from 'typeorm';
import {
  OrderServiceService,
  orderIdCandidatesFromSearch,
  parseElOrderNumberSearch,
  parseOrderNumberSearch,
} from './order-service.service';

/**
 * BUYURTMALAR QIDIRUVI — buyurtma raqami va mijozlar chegarasi.
 *
 * ⚠️ Ilgari qidiruv faqat mijoz ismi/telefoni bo'yicha ishlardi: buyurtma
 * raqamini (id) yozsa hech narsa topilmasdi. Mijozlar ro'yxati esa 1000 tada
 * JIMGINA kesilardi.
 */

jest.mock('@app/common', () => ({
  ...jest.requireActual<Record<string, unknown>>('@app/common'),
  rmqSend: jest.fn(),
}));

const rmqSendMock = rmqSend as unknown as jest.Mock;

type ListResult = {
  data: unknown[];
  total: number;
  search_truncated: boolean;
};

type Cond = { sql: string; params?: Record<string, unknown> };

function setup() {
  const conds: Cond[] = [];
  const bracketConds: Cond[] = [];
  const capture = (target: Cond[]) =>
    jest.fn((sql: unknown, params?: Record<string, unknown>) => {
      if (sql instanceof Brackets) {
        const sub = {
          where: capture(bracketConds),
          orWhere: capture(bracketConds),
          andWhere: capture(bracketConds),
        };
        sql.whereFactory(sub as never);
        target.push({ sql: '<brackets>' });
      } else {
        target.push({ sql: String(sql), params });
      }
      return qb;
    });
  const qb: Record<string, jest.Mock> = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    setParameter: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: capture(conds),
    andWhere: capture(conds),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    clone: jest.fn(() => qb),
    getRawMany: jest.fn().mockResolvedValue([]),
    getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    getMany: jest.fn().mockResolvedValue([]),
    getCount: jest.fn().mockResolvedValue(0),
    getRawOne: jest.fn().mockResolvedValue({ count: '0' }),
  };
  const orderRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
  const custodyQb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getQuery: jest.fn().mockReturnValue('SELECT 1'),
  };

  const service = new OrderServiceService(
    {} as any, // dataSource
    orderRepo as any, // orderRepo
    {} as any, // orderItemRepo
    {} as any, // orderTrackingRepo
    { createQueryBuilder: jest.fn().mockReturnValue(custodyQb) } as any, // orderCustodyEventRepo
    {} as any, // orderSettlementRepo
    {} as any, // transferBatchRepo
    {} as any, // transferBatchItemRepo
    {} as any, // transferBatchHistoryRepo
    {} as any, // searchClient
    {} as any, // identityClient
    {} as any, // logisticsClient
    {} as any, // catalogClient
    {} as any, // financeClient
    {} as any, // integrationClient
    {} as any, // branchClient
    {} as any, // fileClient
    {} as any, // outbox
    { log: jest.fn() } as any, // activityLog
    {} as any, // lookup
  );
  jest.spyOn(service as any, 'enrichOrders').mockResolvedValue([]);
  return { service, conds, bracketConds, qb };
}

/** 2026-12-19: telefonga o'xshash 4+ raqam — buyurtmaning o'z qo'shimcha raqami ham (OR). */
const extraCond = (digits: string) => ({
  sql: "regexp_replace(order.extra_number, '[^0-9]', '', 'g') LIKE :search_extra_digits",
  params: { search_extra_digits: `%${digits}%` },
});

const customers = (count: number) => ({
  data: Array.from({ length: count }, (_, i) => ({ id: String(i + 1) })),
});

describe('parseOrderNumberSearch', () => {
  it('raqam -> buyurtma raqami', () => {
    expect(parseOrderNumberSearch('1251175')).toBe('1251175');
  });

  it.each([
    'Ali',
    '+998901234567',
    '12a',
    '#1251175',
    '1234567890123456789',
    '',
  ])('%p -> buyurtma raqami emas', (input) => {
    expect(parseOrderNumberSearch(input)).toBeNull();
  });
});

describe('findAllEnriched — qidiruv', () => {
  beforeEach(() => rmqSendMock.mockReset());

  it("mijoz topilmasa ham buyurtma raqami bo'yicha qidiradi (1251175)", async () => {
    const { service, conds, bracketConds } = setup();
    rmqSendMock.mockResolvedValue({ data: [] });

    const res = (await service.findAllEnriched({
      search: '1251175',
      page: 1,
      limit: 10,
    })) as ListResult;

    // Ilgari mijoz topilmasa darhol bo'sh ro'yxat qaytardi.
    expect(conds.some((c) => c.sql === '<brackets>')).toBe(true);
    // «EL-» siz 7 xonali raqam: ichki id va ko'rinadigan raqam (EL-1251175 → id 1151175) — OR (FoCaUF10).
    expect(bracketConds).toEqual([
      {
        sql: 'order.id IN (:...search_order_ids)',
        params: { search_order_ids: ['1251175', '1151175'] },
      },
      extraCond('1251175'),
    ]);
    expect(res.search_truncated).toBe(false);
  });

  it('raqam telefon/ism bilan ham mos kelsa — buyurtma raqami YOKI mijozlar (OR)', async () => {
    const { service, bracketConds } = setup();
    rmqSendMock.mockResolvedValue(customers(2));

    await service.findAllEnriched({ search: '1251175', page: 1, limit: 10 });

    expect(bracketConds).toEqual([
      {
        sql: 'order.id IN (:...search_order_ids)',
        params: { search_order_ids: ['1251175', '1151175'] },
      },
      {
        sql: 'order.customer_id IN (:...customer_ids)',
        params: { customer_ids: ['1', '2'] },
      },
      extraCond('1251175'),
    ]);
  });

  it("matnli qidiruv (ism) avvalgidek faqat mijozlar bo'yicha", async () => {
    const { service, conds } = setup();
    rmqSendMock.mockResolvedValue(customers(2));

    await service.findAllEnriched({
      search: 'Ali',
      status: 'waiting',
      page: 1,
      limit: 10,
    });

    expect(conds).toContainEqual({
      sql: 'order.customer_id IN (:...customer_ids)',
      params: { customer_ids: ['1', '2'] },
    });
    expect(
      conds.some(
        (c) => c.sql === '<brackets>' || c.sql.includes('search_order_id'),
      ),
    ).toBe(false);
  });

  it("matnli qidiruvda mijoz topilmasa bo'sh ro'yxat (regressiya)", async () => {
    const { service, conds } = setup();
    rmqSendMock.mockResolvedValue({ data: [] });

    const res = (await service.findAllEnriched({
      search: "Yo'qmijoz",
      page: 1,
      limit: 10,
    })) as ListResult;

    expect(res.total).toBe(0);
    expect(res.data).toEqual([]);
    expect(conds).toEqual([]);
  });

  it('1000 dan ortiq mijoz mos kelsa search_truncated=true va 1000 tasi ishlatiladi', async () => {
    const { service, conds } = setup();
    rmqSendMock.mockResolvedValue(customers(1001));

    const res = (await service.findAllEnriched({
      search: 'ali',
      page: 1,
      limit: 10,
    })) as ListResult;

    expect((rmqSendMock.mock.calls[0] as unknown[])[2]).toEqual({
      search: 'ali',
      limit: 1001,
      match_extra_number: true,
      partial_phone_digits: true,
    });
    expect(res.search_truncated).toBe(true);
    const used = conds.find((c) => c.params && 'customer_ids' in c.params)
      ?.params?.customer_ids as string[] | undefined;
    expect(used).toHaveLength(1000);
  });

  it('aynan 1000 ta mijozda search_truncated=false', async () => {
    const { service } = setup();
    rmqSendMock.mockResolvedValue(customers(1000));

    const res = (await service.findAllEnriched({
      search: 'ali',
      page: 1,
      limit: 10,
    })) as ListResult;

    expect(res.search_truncated).toBe(false);
  });

  /**
   * zfPNDCCr: telefon formatidan qat'i nazar — normallashtirish
   * identity `searchCustomers` da (user-service.phone-search.spec.ts);
   * bu yerda qidiruv matni identity'ga O'ZGARMAY boradi va topilgan mijoz
   * ('+998330991009', id=50) buyurtmalari filtrlanadi. Faqat raqamdan iborat
   * shakl buyurtma raqami ham bo'lishi mumkin — mijoz bilan OR.
   */
  it.each([
    ['0330991009', '0330991009'],
    ['+998 33 099 10 09', null],
    ['330991009', '330991009'],
    ['998330991009', '998330991009'],
  ])(
    "⭐ telefon %p → identity'ga xom matn, '+998330991009' mijoz buyurtmalari",
    async (search, orderNumber) => {
      const { service, conds, bracketConds } = setup();
      rmqSendMock.mockResolvedValue({ data: [{ id: '50' }] });

      await service.findAllEnriched({ search, page: 1, limit: 10 });

      expect((rmqSendMock.mock.calls[0] as unknown[])[1]).toEqual({
        cmd: 'identity.customer.search',
      });
      // FoCaUF10: buyurtmalar qidiruvi qo'shimcha raqam bo'yicha ham (ega qarori 2026-10-25).
      expect((rmqSendMock.mock.calls[0] as unknown[])[2]).toEqual({
        search,
        limit: 1001,
        match_extra_number: true,
        partial_phone_digits: true,
      });
      const customerCond = {
        sql: 'order.customer_id IN (:...customer_ids)',
        params: { customer_ids: ['50'] },
      };
      // Buyurtmaning o'z qo'shimcha raqami — normallashtirilgan milliy 9 raqam bilan (2026-12-19).
      if (orderNumber) {
        expect(bracketConds).toEqual([
          {
            sql: 'order.id = :search_order_id',
            params: { search_order_id: orderNumber },
          },
          customerCond,
          extraCond('330991009'),
        ]);
      } else {
        expect(bracketConds).toEqual([customerCond, extraCond('330991009')]);
      }
      expect(conds.some((c) => c.sql === '<brackets>')).toBe(true);
    },
  );

  it("qidiruvsiz so'rov identity'ga murojaat qilmaydi va ro'yxat to'liq qaytadi", async () => {
    const { service, conds } = setup();

    const res = (await service.findAllEnriched({
      page: 1,
      limit: 10,
    })) as ListResult;

    expect(rmqSendMock).not.toHaveBeenCalled();
    expect(
      conds.some(
        (c) => c.sql.includes('customer_id') || c.sql === '<brackets>',
      ),
    ).toBe(false);
    expect(res.search_truncated).toBe(false);
  });
});

/**
 * FoCaUF10 / rwAy8Qyk — ega qarori (2026-10-25): «EL-…» bilan qidirilsa FAQAT buyurtma id = N − 100000 (mijoz
 * qidiruvi yo'q); «EL-» siz — id + mijoz ismi + asosiy va qo'shimcha telefon. Mijoz doirasi (`customer_id`) qidiruvda
 * ham saqlanadi.
 */
describe('parseElOrderNumberSearch — «EL-…» (FoCaUF10)', () => {
  it.each([
    ['EL-100081', '81'],
    ['#EL-100081', '81'],
    ['№EL-100081', '81'],
    ['№ EL-100081', '81'],
    ['el 100081', '81'],
    ['el100081', '81'],
    ['  EL-1351138 ', '1251138'],
  ])('%p → id %p', (input, id) => {
    expect(parseElOrderNumberSearch(input)).toBe(id);
  });

  it.each(['EL-100000', 'EL-12', 'EL-99999'])(
    '%p — «EL-» raqami, lekin id chiqmaydi → null (hech narsa topilmaydi)',
    (input) => {
      expect(parseElOrderNumberSearch(input)).toBeNull();
    },
  );

  it.each(['Elmira', 'El Ali', '100081', '+998901234567', 'EL-', ''])(
    '%p — «EL-» raqami emas → undefined (odatdagi qidiruv)',
    (input) => {
      expect(parseElOrderNumberSearch(input)).toBeUndefined();
    },
  );
});

describe('orderIdCandidatesFromSearch — «EL-» siz raqam (FoCaUF10)', () => {
  it.each([
    ['100081', ['100081', '81']],
    ['1251175', ['1251175', '1151175']],
    ['81', ['81']],
    ['100000', ['100000']],
    // Telefon (9+ xona yoki 0 bilan) — ko'rinadigan raqam deb o'qilmaydi.
    ['330991009', ['330991009']],
    ['0330991', ['0330991']],
    ['Ali', []],
  ])('%p → %p', (input, ids) => {
    expect(orderIdCandidatesFromSearch(input)).toEqual(ids);
  });
});

describe("findAllEnriched — «EL-…» faqat ID bo'yicha (FoCaUF10)", () => {
  beforeEach(() => rmqSendMock.mockReset());

  it.each(['EL-100081', '#EL-100081', '№EL-100081', 'el 100081'])(
    "⭐ %p → identity chaqirilmaydi, shart faqat order.id = '81'",
    async (search) => {
      const { service, conds, bracketConds } = setup();

      await service.findAllEnriched({ search, page: 1, limit: 10 });

      expect(rmqSendMock).not.toHaveBeenCalled();
      expect(bracketConds).toEqual([
        {
          sql: 'order.id = :search_order_id',
          params: { search_order_id: '81' },
        },
      ]);
      expect(conds.some((c) => c.sql.includes('customer_ids'))).toBe(false);
    },
  );

  it("«EL-100000» (id chiqmaydi) → bo'sh ro'yxat, identity va baza so'ralmaydi", async () => {
    const { service, conds } = setup();

    const res = (await service.findAllEnriched({
      search: 'EL-100000',
      page: 1,
      limit: 10,
    })) as ListResult;

    expect(res.total).toBe(0);
    expect(res.data).toEqual([]);
    expect(rmqSendMock).not.toHaveBeenCalled();
    expect(conds).toEqual([]);
  });

  it("«EL-» siz matn — identity'ga match_extra_number: true (qo'shimcha telefon ham)", async () => {
    const { service } = setup();
    rmqSendMock.mockResolvedValue(customers(1));

    await service.findAllEnriched({ search: '903456744', page: 1, limit: 10 });

    expect((rmqSendMock.mock.calls[0] as unknown[])[2]).toEqual({
      search: '903456744',
      limit: 1001,
      match_extra_number: true,
      partial_phone_digits: true,
    });
  });

  it('⭐ XAVFSIZLIK: customer_id (mijoz doirasi) qidiruv bilan ham AND — boshqa mijozlar buyurtmasi sizmaydi', async () => {
    const { service, conds } = setup();
    rmqSendMock.mockResolvedValue(customers(2));

    await service.findAllEnriched({
      search: 'Ali',
      customer_id: '77',
      page: 1,
      limit: 10,
    } as never);

    expect(conds).toContainEqual({
      sql: 'order.customer_id = :customer_id',
      params: { customer_id: '77' },
    });
  });

  it('XAVFSIZLIK: «EL-…» + customer_id — id sharti va mijoz doirasi birga', async () => {
    const { service, conds, bracketConds } = setup();

    await service.findAllEnriched({
      search: 'EL-100081',
      customer_id: '77',
      page: 1,
      limit: 10,
    } as never);

    expect(bracketConds).toEqual([
      { sql: 'order.id = :search_order_id', params: { search_order_id: '81' } },
    ]);
    expect(conds).toContainEqual({
      sql: 'order.customer_id = :customer_id',
      params: { customer_id: '77' },
    });
  });
});

/**
 * Ega 2026-12-19: «mijoz qo'shimcha raqami bilan ham search ishlaydimi? … EL- shart emas qilish kerak, terilgan
 * raqamni ham telefon ham ID bo'yicha qidirib bersin». Staging'da «71104» (qo'shimcha raqam oxiri) «Natija
 * topilmadi» berardi, «71103» (asosiy raqam oxiri) esa topardi; «100653» o'nlab telefon mosliklari ostida qolib
 * ketishi mumkin edi.
 */
describe('findAllEnriched — qisman raqam, buyurtmaning qo`shimcha raqami va ID birinchi (2026-12-19)', () => {
  beforeEach(() => rmqSendMock.mockReset());

  it('⭐ «71104» — mijoz topilmasa ham bo`sh emas: id YOKI buyurtmaning qo`shimcha raqami', async () => {
    const { service, bracketConds } = setup();
    rmqSendMock.mockResolvedValue({ data: [] });

    const res = (await service.findAllEnriched({
      search: '71104',
      page: 1,
      limit: 10,
    })) as ListResult;

    expect(bracketConds).toEqual([
      {
        sql: 'order.id = :search_order_id',
        params: { search_order_id: '71104' },
      },
      extraCond('71104'),
    ]);
    expect(res.search_truncated).toBe(false);
  });

  it.each([
    ['77 11 04', '771104'],
    ['11-04', '1104'],
  ])(
    '%p — buyurtma qo`shimcha raqami raqamlari bilan (%p)',
    async (search, digits) => {
      const { service, bracketConds } = setup();
      rmqSendMock.mockResolvedValue(customers(1));

      await service.findAllEnriched({ search, page: 1, limit: 10 });

      expect(bracketConds).toEqual([
        {
          sql: 'order.customer_id IN (:...customer_ids)',
          params: { customer_ids: ['1'] },
        },
        extraCond(digits),
      ]);
    },
  );

  it.each(['104', 'Ali', 'EL-100653'])(
    '%p — buyurtma qo`shimcha raqami sharti yo`q (3 raqam, matn yoki «EL-»)',
    async (search) => {
      const { service, conds, bracketConds } = setup();
      rmqSendMock.mockResolvedValue(customers(1));

      await service.findAllEnriched({ search, page: 1, limit: 10 });

      expect(
        [...conds, ...bracketConds].some((c) => c.sql.includes('extra_number')),
      ).toBe(false);
    },
  );

  it('⭐ «100653» — raqami aynan mos buyurtma telefon mosliklaridan OLDIN (tartib)', async () => {
    const { service, qb } = setup();
    rmqSendMock.mockResolvedValue(customers(3));

    await service.findAllEnriched({ search: '100653', page: 1, limit: 10 });

    expect(qb.addSelect).toHaveBeenCalledWith(
      'CASE WHEN order.id IN (:...search_rank_ids) THEN 0 ELSE 1 END',
      'order_search_rank',
    );
    expect(qb.setParameter).toHaveBeenCalledWith('search_rank_ids', [
      '100653',
      '653',
    ]);
    expect(qb.orderBy).toHaveBeenCalledWith('order_search_rank', 'ASC');
    expect(qb.addOrderBy.mock.calls).toEqual([
      ['order.createdAt', 'DESC'],
      ['order.id', 'DESC'],
    ]);
  });

  it('foydalanuvchi o`zi saralasa (sort_by) — tartib o`zgarmaydi', async () => {
    const { service, qb } = setup();
    rmqSendMock.mockResolvedValue(customers(3));

    await service.findAllEnriched({
      search: '100653',
      sort_by: 'total_price',
      sort_dir: 'asc',
      page: 1,
      limit: 10,
    });

    expect(qb.setParameter).not.toHaveBeenCalled();
    expect(qb.orderBy).toHaveBeenCalledWith('order.total_price', 'ASC');
  });

  it('faqat ID bo`yicha qidiruv («EL-100653») va matn («Ali») — tartib odatdagidek', async () => {
    for (const search of ['EL-100653', 'Ali']) {
      const { service, qb } = setup();
      rmqSendMock.mockResolvedValue(customers(2));
      await service.findAllEnriched({ search, page: 1, limit: 10 });
      expect(qb.setParameter).not.toHaveBeenCalled();
      expect(qb.orderBy).toHaveBeenCalledWith('order.createdAt', 'DESC');
    }
  });
});
