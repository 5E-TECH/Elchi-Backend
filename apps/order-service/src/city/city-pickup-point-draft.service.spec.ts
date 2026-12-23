/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { RpcException } from '@nestjs/microservices';
import type { DataSource, EntityManager } from 'typeorm';
import { CityOrderDraft } from '../entities/city-order-draft.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { CityOrderDraftService } from './city-order-draft.service';
import type { CityCreateHooks, CityOrderService } from './city-order.service';
import { CityPickupPointService } from './city-pickup-point.service';

/**
 * Elchi Tezkor (BE-02 PR-B) — olish nuqtalari (M-02) va qoralamalar (M-19):
 * faol buyurtmali nuqtani o'chirib bo'lmaydi; qoralama yuborish yaratish
 * oqimi orqali va shu tranzaksiyada yopiladi.
 */
const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};

const qbReturning = (row: unknown) => {
  const qb: Record<string, jest.Mock> = {};
  for (const key of [
    'where',
    'andWhere',
    'setLock',
    'orderBy',
    'addOrderBy',
    'skip',
    'take',
  ]) {
    qb[key] = jest.fn(() => qb);
  }
  qb.getOne = jest.fn().mockResolvedValue(row);
  qb.getMany = jest.fn().mockResolvedValue(row ? [row] : []);
  qb.getManyAndCount = jest
    .fn()
    .mockResolvedValue([row ? [row] : [], row ? 1 : 0]);
  return qb;
};

function managerWith(
  entity: unknown,
  row: unknown,
  activeOrders = 0,
): {
  manager: EntityManager;
  repo: Record<string, jest.Mock>;
  query: jest.Mock;
} {
  const qb = qbReturning(row);
  const repo = {
    createQueryBuilder: jest.fn(() => qb),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn((value: unknown) => value),
    save: jest.fn((value: Record<string, unknown>) =>
      Promise.resolve({ id: '3', ...value }),
    ),
  };
  const query = jest.fn().mockResolvedValue([{ count: String(activeOrders) }]);
  const manager = {
    getRepository: jest.fn((target: unknown) =>
      target === entity ? repo : undefined,
    ),
    query,
    connection: {
      getMetadata: () => ({ tablePath: 'order_schema.city_order' }),
    },
  } as unknown as EntityManager;
  return { manager, repo, query };
}

const dataSourceOf = (manager: EntityManager) =>
  ({
    manager,
    getRepository: manager.getRepository.bind(manager),
    transaction: jest.fn((cb: (m: EntityManager) => unknown) => cb(manager)),
  }) as unknown as DataSource;

const POINT = {
  id: '3',
  market_id: '11',
  name: 'Do‘kon',
  address: 'Chilonzor 1',
  lat: 41.28,
  lng: 69.2,
  is_active: true,
  deleted_at: null,
  work_hours: {},
};

describe('CityPickupPointService', () => {
  it('⭐ faol buyurtmasi bor nuqtani o‘chirish — 409 ACTIVE_ORDERS_EXIST (count)', async () => {
    const { manager, repo, query } = managerWith(PickupPoint, POINT, 2);
    const service = new CityPickupPointService(dataSourceOf(manager));
    expect(
      await errorOf(service.remove({ id: '3', market_id: '11' })),
    ).toMatchObject({ statusCode: 409, code: 'ACTIVE_ORDERS_EXIST', count: 2 });
    expect(query.mock.calls[0][0]).toContain('closed_at IS NULL');
    expect(query.mock.calls[0][1]).toEqual(['3']);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('⭐ faol buyurtmali nuqtani o‘chirib qo‘yish (is_active=false) — 409', async () => {
    const { manager, repo } = managerWith(PickupPoint, POINT, 1);
    const service = new CityPickupPointService(dataSourceOf(manager));
    expect(
      await errorOf(
        service.update({
          id: '3',
          market_id: '11',
          point: { is_active: false },
        }),
      ),
    ).toMatchObject({ code: 'ACTIVE_ORDERS_EXIST', count: 1 });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('buyurtmasiz — yumshoq o‘chirish (deleted_at, is_active=false)', async () => {
    const { manager, repo } = managerWith(PickupPoint, POINT, 0);
    const service = new CityPickupPointService(dataSourceOf(manager));
    const res: any = await service.remove({ id: '3', market_id: '11' });
    expect(res.data).toEqual({ id: '3', deleted: true });
    expect(repo.update).toHaveBeenCalledWith(
      { id: '3' },
      expect.objectContaining({
        is_active: false,
        deleted_at: expect.any(Date),
      }),
    );
  });

  it('boshqa do‘kon nuqtasi — 404 PICKUP_POINT_NOT_FOUND', async () => {
    const { manager } = managerWith(PickupPoint, null);
    const service = new CityPickupPointService(dataSourceOf(manager));
    expect(
      await errorOf(service.get({ id: '3', market_id: '12' })),
    ).toMatchObject({ statusCode: 404, code: 'PICKUP_POINT_NOT_FOUND' });
  });

  it('yaratish: telefon normallashadi, ish soati tekshiriladi', async () => {
    const { manager, repo } = managerWith(PickupPoint, POINT);
    const service = new CityPickupPointService(dataSourceOf(manager));
    const res: any = await service.create({
      market_id: '11',
      point: {
        name: 'Do‘kon',
        address: 'Chilonzor 1',
        lat: 41.28,
        lng: 69.2,
        contact_phone: '90 123 45 67',
        work_hours: { mon: { open: '09:00', close: '18:00' } },
      },
    });
    expect(res.statusCode).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        market_id: '11',
        contact_phone: '+998901234567',
        work_hours: { mon: { open: '09:00', close: '18:00' } },
        is_active: true,
      }),
    );
    expect(
      await errorOf(
        service.create({
          market_id: '11',
          point: {
            name: 'X',
            address: 'Y',
            lat: 41,
            lng: 69,
            work_hours: { mon: { open: '18:00', close: '09:00' } },
          },
        }),
      ),
    ).toMatchObject({ statusCode: 400, field: 'work_hours.mon' });
  });
});

describe('CityOrderDraftService', () => {
  const DRAFT = {
    id: '5',
    market_id: '11',
    payload: { pickup_point_id: '3', size_class: 'S' },
    created_by: '11',
    submitted_order_id: null,
  };

  const ordersStub = (create: jest.Mock) =>
    ({
      create,
      writeMarket: (p: { market_id?: unknown }) => String(p.market_id),
      readMarkets: (p: { market_id?: unknown }) => [String(p.market_id)],
    }) as unknown as CityOrderService;

  it('⭐ yuborish: yaratish oqimi; qoralama shu tranzaksiyada qulflanadi va yopiladi', async () => {
    const { manager, repo } = managerWith(CityOrderDraft, DRAFT);
    const create = jest.fn(async (payload: unknown, hooks: CityCreateHooks) => {
      await hooks.beforeInsert!(manager);
      await hooks.afterInsert!(manager, '77');
      return { statusCode: 201, data: { order_id: '77' }, payload };
    });
    const service = new CityOrderDraftService(
      dataSourceOf(manager),
      ordersStub(create),
    );
    const res: any = await service.submit({
      id: '5',
      market_id: '11',
      requester: { id: '11', role: 'market' },
      request_id: 'idem:11:abc',
      quote_id: ' q1.x.y ',
    });
    expect(res.data.order_id).toBe('77');
    expect(create.mock.calls[0][0]).toMatchObject({
      market_id: '11',
      request_id: 'idem:11:abc',
      order: { pickup_point_id: '3', size_class: 'S', quote_id: 'q1.x.y' },
    });
    const qb = repo.createQueryBuilder.mock.results[1].value;
    expect(qb.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(repo.update).toHaveBeenCalledWith(
      { id: '5' },
      expect.objectContaining({ submitted_order_id: '77' }),
    );
  });

  it('⭐ allaqachon yuborilgan — 409 CITY_DRAFT_ALREADY_SUBMITTED (order_id)', async () => {
    const { manager } = managerWith(CityOrderDraft, {
      ...DRAFT,
      submitted_order_id: '77',
    });
    const create = jest.fn();
    const service = new CityOrderDraftService(
      dataSourceOf(manager),
      ordersStub(create),
    );
    expect(
      await errorOf(service.submit({ id: '5', market_id: '11' })),
    ).toMatchObject({
      statusCode: 409,
      code: 'CITY_DRAFT_ALREADY_SUBMITTED',
      order_id: '77',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('boshqa do‘kon qoralamasi — 404 CITY_DRAFT_NOT_FOUND; payload obyekt emas — 400', async () => {
    const { manager } = managerWith(CityOrderDraft, null);
    const service = new CityOrderDraftService(
      dataSourceOf(manager),
      ordersStub(jest.fn()),
    );
    expect(
      await errorOf(service.get({ id: '5', market_id: '12' })),
    ).toMatchObject({ statusCode: 404, code: 'CITY_DRAFT_NOT_FOUND' });
    expect(
      await errorOf(
        service.create({
          market_id: '11',
          requester: { id: '11', role: 'market' },
          payload: [] as never,
        }),
      ),
    ).toMatchObject({ statusCode: 400, field: 'payload' });
  });

  it('yaratish: created_by so‘rovchidan', async () => {
    const { manager, repo } = managerWith(CityOrderDraft, DRAFT);
    const service = new CityOrderDraftService(
      dataSourceOf(manager),
      ordersStub(jest.fn()),
    );
    await service.create({
      market_id: '11',
      requester: { id: '42', role: 'market_operator' },
      payload: { size_class: 'M' },
    });
    expect(repo.create).toHaveBeenCalledWith({
      market_id: '11',
      payload: { size_class: 'M' },
      created_by: '42',
    });
  });
});
