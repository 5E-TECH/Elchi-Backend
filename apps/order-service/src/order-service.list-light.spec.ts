import { getMetadataArgsStorage } from 'typeorm';
import {
  LIGHT_ORDER_LIST_COLUMNS,
  OrderServiceService,
} from './order-service.service';
import { Order } from './entities/order.entity';

/**
 * `order.find_all` `light: true` — logistics pochta skan-qabuli uchun YENGIL qatorlar (prod 2026-12-03: har skanda
 * pochtaning 1000 tagacha to'liq qatori `items` + `branch` join'i bilan ikki marta o'qilardi — median 435 ms,
 * p95 1,15 s, haftasiga ~12 ta 504). Filtr, tartib va sahifalash o'zgarmaydi; faqat SELECT va join'lar.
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
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    clone: jest.fn(() => qb),
    getMany: jest.fn().mockResolvedValue([]),
    getCount: jest.fn().mockResolvedValue(0),
  };
  const orderRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
  const stub = {} as never;
  const service = new OrderServiceService(
    stub, // dataSource
    orderRepo as never,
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
    stub,
    { log: jest.fn() } as never, // activityLog
    stub,
  );
  return { service, qb };
}

describe('order.find_all — yengil qatorlar (light)', () => {
  it('ustunlar — Order entity’ning haqiqiy ustunlari (skan-qabul o‘qiydiganlari)', () => {
    const columns = new Set(
      getMetadataArgsStorage()
        // `id` / vaqt ustunlari ota-klassda (BaseEntity) — meros olinganlar ham.
        .columns.filter(
          (column) =>
            typeof column.target === 'function' &&
            (column.target === Order ||
              Order.prototype instanceof column.target),
        )
        .map((column) => column.propertyName),
    );
    expect(LIGHT_ORDER_LIST_COLUMNS).toEqual([
      'order.id',
      'order.status',
      'order.post_id',
      'order.return_requested',
      'order.return_reason',
      'order.branch_id',
      'order.holder_type',
      'order.holder_branch_id',
      'order.delivery_mode',
    ]);
    for (const path of LIGHT_ORDER_LIST_COLUMNS) {
      expect(columns.has(path.replace(/^order\./, ''))).toBe(true);
    }
  });

  it.each([true, 'true'])(
    '⭐ light=%p — faqat yengil ustunlar, items/branch join YO‘Q; filtr va hisob saqlanadi',
    async (light) => {
      const { service, qb } = setup();
      await service.findAll({
        post_id: '40',
        fetch_all: true,
        page: 1,
        limit: 100,
        light,
      });
      expect(qb.select).toHaveBeenCalledWith([...LIGHT_ORDER_LIST_COLUMNS]);
      expect(qb.leftJoinAndSelect).not.toHaveBeenCalled();
      expect(qb.getCount).toHaveBeenCalled();
      const whereSql = [...qb.where.mock.calls, ...qb.andWhere.mock.calls]
        .map((call) => String(call[0]))
        .join(' | ');
      expect(whereSql).toContain('post_id');
    },
  );

  it.each([undefined, false, 'false'])(
    'light=%p — avvalgidek to‘liq qator (items + branch)',
    async (light) => {
      const { service, qb } = setup();
      await service.findAll({ post_id: '40', light });
      expect(qb.leftJoinAndSelect).toHaveBeenCalledWith('order.items', 'items');
      expect(qb.select).not.toHaveBeenCalledWith([...LIGHT_ORDER_LIST_COLUMNS]);
    },
  );
});
