import { OrderServiceService } from './order-service.service';

/**
 * Elchi Tezkor (BE-02 PR-B) — hub himoyasi: `buildOrderListQuery` (find_all,
 * status-counts, market sahifalari, GET /orders/external — hammasi shu
 * qurilmadan) sukut bo'yicha FAQAT `delivery_mode = 'hub'` qatorlarni oladi.
 * `all` — ichki pul / pochta a'zolari o'qishlari (finance, logistics), `city`
 * — faqat Tezkor qatorlari. Haqiqiy Postgres isboti:
 * `order-service.list.pg.spec.ts` («Elchi Tezkor» holati).
 */
function setup() {
  const qb: Record<string, jest.Mock> = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    clone: jest.fn(() => qb),
    getMany: jest.fn().mockResolvedValue([]),
    getCount: jest.fn().mockResolvedValue(0),
    getRawMany: jest.fn().mockResolvedValue([]),
  };
  const orderRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
  const stub = {} as never;
  const service = new OrderServiceService(
    stub, // dataSource
    orderRepo as never,
    // 7 ta repo (orderItem … transferBatchHistory) va 8 ta RMQ mijozi.
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub, // outbox
    { log: jest.fn() } as never, // activityLog
    stub, // lookup
    stub, // custody
  );
  const whereSql = (): string[] =>
    [
      ...(qb.where.mock.calls as unknown[][]),
      ...(qb.andWhere.mock.calls as unknown[][]),
    ].map((call) => String(call[0]));
  return { service, qb, whereSql };
}

describe("Elchi Tezkor — hub ro'yxati shahar buyurtmasini ko'rmaydi", () => {
  it.each([undefined, '', 'hub', 'bogus', 42])(
    "⭐ delivery_mode=%p — sukut: faqat `order.delivery_mode = 'hub'`",
    async (mode) => {
      const { service, whereSql } = setup();
      await service.findAll({
        market_id: '7',
        ...(mode === undefined ? {} : { delivery_mode: mode as string }),
      });
      expect(whereSql()).toContain("order.delivery_mode = 'hub'");
      expect(whereSql()).not.toContain("order.delivery_mode = 'city'");
    },
  );

  it("⭐ delivery_mode='all' — rejim filtri yo'q (pul / pochta a'zolari)", async () => {
    const { service, whereSql } = setup();
    await service.findAll({ market_id: '7', delivery_mode: 'all' });
    expect(whereSql().some((sql) => sql.includes('delivery_mode'))).toBe(false);
  });

  it("delivery_mode='city' — faqat Tezkor qatorlari", async () => {
    const { service, whereSql } = setup();
    await service.findAll({ market_id: '7', delivery_mode: 'city' });
    expect(whereSql()).toContain("order.delivery_mode = 'city'");
    expect(whereSql()).not.toContain("order.delivery_mode = 'hub'");
  });

  it('light (logistics skan) ham sukut bo‘yicha hub', async () => {
    const { service, whereSql } = setup();
    await service.findAll({ post_id: '40', fetch_all: true, light: true });
    expect(whereSql()).toContain("order.delivery_mode = 'hub'");
  });

  it('⭐ «Marketlar» (yangi qabul) — shahar buyurtmasi sanalmaydi', async () => {
    const { service, whereSql } = setup();
    await service.findNewMarkets();
    expect(whereSql()).toContain("order.delivery_mode = 'hub'");
  });
});
