import { of, throwError } from 'rxjs';
import { IntegrationServiceService } from './integration-service.service';

/**
 * HAMKOR / MARKETPLACE — «Bugun kelgan», «Yo'lda» (dizayn `deliver`,
 * `deliver-detail`, `markets`, `market-detail`): hamkor marketlari bo'yicha
 * order-service `order.market.flow_counts` yig'indisi; sotuvchi (Elchi
 * marketi) qatorida «Bugun». order-service javob bermasa — `null` (0 emas).
 */
type Row = Record<string, any>;

const REFS: Row[] = [
  {
    id: '1',
    partner_id: '7',
    elchi_market_id: '500',
    external_seller_id: 'a',
    isDeleted: false,
    createdAt: new Date('2026-10-02'),
  },
  {
    id: '2',
    partner_id: '7',
    elchi_market_id: '501',
    external_seller_id: 'b',
    isDeleted: false,
    createdAt: new Date('2026-10-01'),
  },
  {
    id: '3',
    partner_id: '8',
    elchi_market_id: '600',
    external_seller_id: 'c',
    isDeleted: false,
    createdAt: new Date('2026-10-01'),
  },
];

const FLOW: Row[] = [
  { market_id: '500', today: 21, in_transit: 300, awaiting_intake: 2 },
  { market_id: '501', today: 9, in_transit: 112, awaiting_intake: 0 },
  // 600 — posilkasi yo'q market ro'yxatda bo'lmaydi.
];

function build(opts: { orderDown?: boolean } = {}) {
  const orderSend = jest.fn(() =>
    opts.orderDown
      ? throwError(() => new Error('down'))
      : of({ statusCode: 200, data: { items: FLOW } }),
  );
  const svc = Object.create(IntegrationServiceService.prototype) as Row;
  Object.assign(svc, {
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    orderClient: { send: orderSend },
    identityClient: {
      send: jest.fn(() => of({ data: [{ id: '500', name: 'Moda' }] })),
    },
    partnerRepo: {
      find: jest.fn().mockResolvedValue([
        { id: '7', name: 'Beepost', kind: 'delivery_service', is_active: true },
        {
          id: '8',
          name: 'Elchi Marketplace',
          kind: 'marketplace',
          is_active: true,
        },
      ]),
      findOne: jest.fn(({ where }: Row) =>
        Promise.resolve(
          ['7', '8'].includes(String(where.id))
            ? { id: where.id, name: 'Beepost', is_active: true }
            : null,
        ),
      ),
    },
    partnerMarketRefRepo: {
      find: jest.fn(({ where }: Row) => {
        const ids: string[] = where.partner_id?._value
          ? where.partner_id._value.map(String)
          : [String(where.partner_id)];
        return Promise.resolve(
          REFS.filter((r) => ids.includes(r.partner_id) && !r.isDeleted),
        );
      }),
    },
    partnerWebhookOutboxRepo: {
      createQueryBuilder: () => {
        const qb: Row = {};
        for (const m of [
          'select',
          'addSelect',
          'where',
          'groupBy',
          'addGroupBy',
        ]) {
          qb[m] = () => qb;
        }
        qb.getRawMany = () => Promise.resolve([]);
        return qb;
      },
    },
  });
  return { svc, orderSend };
}

describe('hamkor posilka sanoqlari', () => {
  it('⭐ ro`yxat: har hamkorga bugun kelgan, yo`lda — marketlari yig`indisi, bitta so`rov', async () => {
    const { svc, orderSend } = build();
    const res = await svc.listPartners();
    expect(res.data.map((p: Row) => [p.id, p.parcels])).toEqual([
      ['7', { today: 30, in_transit: 412, awaiting_intake: 2 }],
      ['8', { today: 0, in_transit: 0, awaiting_intake: 0 }],
    ]);
    expect(orderSend).toHaveBeenCalledTimes(1);
    expect(orderSend).toHaveBeenCalledWith(
      { cmd: 'order.market.flow_counts' },
      { market_ids: ['500', '501', '600'] },
    );
  });

  it('tafsilot: shu hamkorning sanoqlari', async () => {
    const { svc } = build();
    const res = await svc.getPartner('7');
    expect(res.data.parcels).toEqual({
      today: 30,
      in_transit: 412,
      awaiting_intake: 2,
    });
  });

  it('⭐ sotuvchilar jadvali: har Elchi marketi uchun «Bugun»', async () => {
    const { svc } = build();
    const res = await svc.listPartnerMarkets('7');
    expect(
      res.data.map((r: Row) => [r.elchi_market_id, r.today, r.in_transit]),
    ).toEqual([
      ['500', 21, 300],
      ['501', 9, 112],
    ]);
  });

  it('⭐ order-service javob bermasa — `null` (0 emas), ro`yxat baribir qaytadi', async () => {
    const { svc } = build({ orderDown: true });
    const list = await svc.listPartners();
    expect(list.data.map((p: Row) => p.parcels)).toEqual([null, null]);
    const one = await svc.getPartner('7');
    expect(one.data.parcels).toBeNull();
    const markets = await svc.listPartnerMarkets('7');
    expect(markets.data.map((r: Row) => r.today)).toEqual([null, null]);
  });
});
