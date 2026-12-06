import { Order_status } from '@app/common';
import {
  IntegrationOrderViewsService,
  siteSyncActionForStatus,
} from './integration-order-views.service';

/**
 * Integratsiyalar sahifalari uchun yengil o'qishlar: SQL shartlari (doira) va
 * javob shakli. So'rov quruvchi soxta — chaqiruvlar yozib olinadi.
 */
type Row = Record<string, any>;

function harness(result: {
  many?: Row[];
  total?: number;
  raw?: Row | null;
  rawMany?: Row[];
}) {
  const calls: Array<[string, unknown, unknown?]> = [];
  const qb: Row = {};
  for (const name of [
    'select',
    'addSelect',
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'groupBy',
    'setParameters',
    'skip',
    'take',
  ]) {
    qb[name] = jest.fn((sql: unknown, params?: unknown, extra?: unknown) => {
      calls.push([name, sql, params ?? extra]);
      return qb;
    });
  }
  qb.getManyAndCount = jest
    .fn()
    .mockResolvedValue([result.many ?? [], result.total ?? 0]);
  qb.getMany = jest.fn().mockResolvedValue(result.many ?? []);
  qb.getRawOne = jest.fn().mockResolvedValue(result.raw ?? null);
  qb.getRawMany = jest.fn().mockResolvedValue(result.rawMany ?? []);
  const createQueryBuilder = jest.fn(() => qb);
  const svc = new IntegrationOrderViewsService({
    createQueryBuilder,
  } as never);
  const sql = () =>
    calls.map(([, s]) => s).filter((s) => typeof s === 'string');
  const param = (key: string) => {
    for (const [, , p] of calls) {
      if (p && typeof p === 'object' && key in (p as Row)) {
        return (p as Row)[key];
      }
    }
    for (const [name, p] of calls) {
      if (
        name === 'setParameters' &&
        p &&
        typeof p === 'object' &&
        key in (p as Row)
      ) {
        return (p as Row)[key];
      }
    }
    return undefined;
  };
  return { svc, calls, sql, param, qb, createQueryBuilder };
}

describe('siteSyncActionForStatus', () => {
  it.each([
    [Order_status.SOLD, 'sold'],
    // «To'landi» saytga ketmaydi, lekin to'langan buyurtma avval sotilgan.
    [Order_status.PAID, 'sold'],
    [Order_status.PARTLY_PAID, 'sold'],
    [Order_status.CANCELLED, 'canceled'],
    [Order_status.CANCELLED_SENT, 'canceled'],
    [Order_status.RETURNED_TO_MARKET, 'canceled'],
    [Order_status.CLOSED, 'canceled'],
    [Order_status.WAITING, null],
    [Order_status.NEW, null],
  ])('%s → %s', (status, action) => {
    expect(siteSyncActionForStatus(status)).toBe(action);
  });
});

describe('externalUnsynced — sayt «Yuborilmagan eski buyurtmalar»', () => {
  it('⭐ shu sayt, yakuniy holat, external_id bor, navbatdagilar chiqariladi', async () => {
    const h = harness({
      many: [
        {
          id: '58213',
          external_id: 'LS-99701',
          status: Order_status.PAID,
          updatedAt: new Date('2026-12-01T10:00:00Z'),
        },
      ],
      total: 37,
    });
    const res = await h.svc.externalUnsynced({
      slug: 'lidershop',
      exclude_ids: ['5', '5', 'x', 7],
      page: 2,
      limit: 10,
    });
    expect(res).toEqual({
      total: 37,
      items: [
        {
          order_id: '58213',
          order_number: 'EL-158213',
          external_id: 'LS-99701',
          status: Order_status.PAID,
          action: 'sold',
          updated_at: '2026-12-01T10:00:00.000Z',
        },
      ],
    });
    expect(h.param('operator')).toBe('external_lidershop');
    expect(h.param('source')).toBe('external');
    expect(h.param('statuses')).toEqual([
      Order_status.SOLD,
      Order_status.PAID,
      Order_status.PARTLY_PAID,
      Order_status.CANCELLED,
      Order_status.CANCELLED_SENT,
      Order_status.RETURNED_TO_MARKET,
      Order_status.CLOSED,
    ]);
    // Takror va noto'g'ri id tashlanadi.
    expect(h.param('exclude')).toEqual(['5', '7']);
    expect(h.sql()).toEqual(
      expect.arrayContaining([
        'order.isDeleted = false',
        "COALESCE(TRIM(order.external_id), '') <> ''",
        'NOT (order.id = ANY(:exclude::bigint[]))',
      ]),
    );
    expect(h.qb.skip).toHaveBeenCalledWith(10);
    expect(h.qb.take).toHaveBeenCalledWith(10);
  });

  it('`all` — sahifasiz, ko`pi bilan 1000 ta, eng eskisi birinchi', async () => {
    const h = harness({ many: [], total: 0 });
    await h.svc.externalUnsynced({ slug: 'alion', all: true, max: 5000 });
    expect(h.qb.take).toHaveBeenCalledWith(1000);
    expect(h.qb.skip).toHaveBeenCalledWith(0);
    expect(h.qb.orderBy).toHaveBeenCalledWith('order.id', 'ASC');
  });

  it('chiqariladigan yo`q — NOT ANY sharti qo`shilmaydi', async () => {
    const h = harness({ many: [], total: 0 });
    await h.svc.externalUnsynced({ slug: 'alion', exclude_ids: [] });
    expect(h.sql()).not.toContain('NOT (order.id = ANY(:exclude::bigint[]))');
  });

  it.each([undefined, '', '   ', 5])(
    'slug yo`q (%p) — so`rov ketmaydi',
    async (slug) => {
      const h = harness({});
      await expect(h.svc.externalUnsynced({ slug })).resolves.toEqual({
        total: 0,
        items: [],
      });
      expect(h.createQueryBuilder).not.toHaveBeenCalled();
    },
  );
});

describe('externalOrders — sayt «Olingan buyurtmalar»', () => {
  it('⭐ bugungi filtr ish kuni boshidan, eng yangisi birinchi', async () => {
    const h = harness({
      many: [
        {
          id: '58420',
          external_id: 'LS-99812',
          status: Order_status.SOLD,
          total_price: '250000',
          createdAt: new Date('2026-12-06T09:00:00Z'),
        },
      ],
      total: 31,
    });
    const res = await h.svc.externalOrders({
      slug: 'lidershop',
      today: 'true',
      limit: 500,
    });
    expect(res).toEqual({
      total: 31,
      page: 1,
      limit: 100,
      items: [
        {
          order_id: '58420',
          order_number: 'EL-158420',
          external_id: 'LS-99812',
          status: Order_status.SOLD,
          total_price: 250000,
          created_at: '2026-12-06T09:00:00.000Z',
        },
      ],
    });
    expect(h.sql()).toContain('order.createdAt >= :dayStart');
    expect(h.param('dayStart')).toBeInstanceOf(Date);
  });

  it('today berilmasa — sana sharti yo`q', async () => {
    const h = harness({ many: [], total: 0 });
    await h.svc.externalOrders({ slug: 'lidershop' });
    expect(h.sql()).not.toContain('order.createdAt >= :dayStart');
  });
});

describe('courierAssignedOpenIds — 2-xil navbat tekshiruvi', () => {
  it('⭐ faqat shu kuryer, «yo`lda», biriktirilgan vaqtdan keyin', async () => {
    const h = harness({ many: [{ id: '11' }, { id: '12' }] });
    const res = await h.svc.courierAssignedOpenIds({
      courier_id: '77',
      assigned_since: '2026-12-05T00:00:00.000Z',
      limit: 9999,
    });
    expect(res).toEqual({ ids: ['11', '12'] });
    expect(h.param('courierId')).toBe('77');
    expect(h.param('status')).toBe(Order_status.ON_THE_ROAD);
    expect(h.param('since')).toEqual(new Date('2026-12-05T00:00:00.000Z'));
    expect(h.qb.take).toHaveBeenCalledWith(500);
  });

  it.each(['0', '', 'abc', null])('kuryer yo`q (%p) — bo`sh', async (id) => {
    const h = harness({});
    await expect(
      h.svc.courierAssignedOpenIds({ courier_id: id }),
    ).resolves.toEqual({
      ids: [],
    });
    expect(h.createQueryBuilder).not.toHaveBeenCalled();
  });
});

describe('courierHeldSummary — 1-xil «Posilkalar» soni', () => {
  it('⭐ faol + qo`ldagi bekorlar, faollar summasi', async () => {
    const h = harness({
      raw: { active: '163', cancelled_held: '4', active_amount: '41200000' },
    });
    await expect(
      h.svc.courierHeldSummary({ courier_id: '5' }),
    ).resolves.toEqual({
      active: 163,
      cancelled_held: 4,
      total: 167,
      active_amount: 41200000,
    });
    expect(h.sql()).toContain("order.holder_type = 'COURIER'");
    expect(h.param('courierId')).toBe('5');
    expect(h.param('held')).toEqual([
      Order_status.ON_THE_ROAD,
      Order_status.WAITING,
      Order_status.WAITING_CUSTOMER,
      Order_status.CANCELLED,
    ]);
  });

  it('kuryer yo`q — nol, so`rovsiz', async () => {
    const h = harness({});
    await expect(h.svc.courierHeldSummary({})).resolves.toEqual({
      active: 0,
      cancelled_held: 0,
      total: 0,
      active_amount: 0,
    });
    expect(h.createQueryBuilder).not.toHaveBeenCalled();
  });
});

describe('marketFlowCounts — hamkor / marketplace sanoqlari', () => {
  it('⭐ market bo`yicha bugun, yo`lda, kutilmoqda; faqat hamkor posilkalari', async () => {
    const h = harness({
      rawMany: [
        { market_id: '9', today: '21', in_transit: '40', awaiting_intake: '3' },
      ],
    });
    await expect(
      h.svc.marketFlowCounts({ market_ids: ['9', '10', 'bad'] }),
    ).resolves.toEqual({
      items: [
        { market_id: '9', today: 21, in_transit: 40, awaiting_intake: 3 },
      ],
    });
    expect(h.param('marketIds')).toEqual(['9', '10']);
    expect(h.param('source')).toBe('external');
    expect(h.param('inTransit')).toEqual([
      Order_status.RECEIVED,
      Order_status.ON_THE_ROAD,
      Order_status.WAITING,
      Order_status.WAITING_CUSTOMER,
    ]);
    expect(h.param('awaiting')).toEqual([
      Order_status.CREATED,
      Order_status.NEW,
    ]);
    expect(h.param('dayStart')).toBeInstanceOf(Date);
  });

  it('market yo`q — so`rovsiz bo`sh', async () => {
    const h = harness({});
    await expect(h.svc.marketFlowCounts({ market_ids: [] })).resolves.toEqual({
      items: [],
    });
    expect(h.createQueryBuilder).not.toHaveBeenCalled();
  });
});
