import { In } from 'typeorm';
import { OrderServiceService } from './order-service.service';
import { OrderCustodyService } from './custody/order-custody.service';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { Order_status } from '@app/common';
import { OrderCreatedVia } from './entities/order.entity';

function createService() {
  const orderRepo = {
    create: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
    findOne: jest.fn(),
  };
  const orderItemRepo = {
    createQueryBuilder: jest.fn(),
    delete: jest.fn(),
  };
  const transferBatchItemRepo = {
    find: jest.fn().mockResolvedValue([]),
  };
  const trackingRepo = {
    create: jest.fn((payload) => payload),
    save: jest.fn(),
    find: jest.fn(),
    findAndCount: jest.fn(),
  };
  const orderCustodyEventRepo = {
    find: jest.fn().mockResolvedValue([]),
  };

  const qb = {
    insert: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue(undefined),
  };
  orderItemRepo.createQueryBuilder.mockReturnValue(qb);

  const settlementRepo: any = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((dto: any) => dto),
    save: jest.fn((row: any) => row),
    update: jest.fn().mockResolvedValue(undefined),
  };

  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      getRepository: jest.fn((entity: { name: string }) => {
        if (entity.name === 'Order') return orderRepo;
        if (entity.name === 'OrderItem') return orderItemRepo;
        // Kargo sotuvi settlement qatorini ochadi (audit M5).
        if (entity.name === 'OrderSettlement') return settlementRepo;
        return trackingRepo;
      }),
    },
  };

  const dataSource = {
    createQueryRunner: jest.fn(() => queryRunner),
  };

  const nullClient = { send: jest.fn() };
  const outbox = { enqueue: jest.fn() };
  // OrderServiceService konstruktori — 16 ta pozitsion bog'liqlik.
  const custody = new OrderCustodyService(
    trackingRepo as any,
    orderCustodyEventRepo as any,
  );
  const service = new OrderServiceService(
    dataSource as any, // dataSource
    orderRepo as any, // orderRepo
    orderItemRepo as any, // orderItemRepo
    trackingRepo as any, // orderTrackingRepo
    orderCustodyEventRepo as any, // orderCustodyEventRepo
    {} as any, // orderSettlementRepo
    {} as any, // transferBatchRepo
    transferBatchItemRepo as any, // transferBatchItemRepo
    {} as any, // transferBatchHistoryRepo
    nullClient as any, // searchClient
    nullClient as any, // identityClient
    nullClient as any, // logisticsClient
    nullClient as any, // catalogClient
    nullClient as any, // financeClient
    nullClient as any, // integrationClient
    nullClient as any, // branchClient
    nullClient as any, // fileClient
    outbox as any, // outbox
    {
      log: jest.fn().mockResolvedValue(undefined),
      logChange: jest.fn().mockResolvedValue(undefined),
    } as any, // activityLog
    {
      getHqBranchId: jest.fn().mockResolvedValue('1'),
      getMarketsByIds: jest.fn().mockResolvedValue([]),
      getCouriersByIds: jest.fn().mockResolvedValue([]),
      getUserById: jest.fn().mockResolvedValue(null),
      getCashboxByUser: jest.fn().mockResolvedValue(null),
      resolveBranchShare: jest.fn().mockResolvedValue(0),
      ensureBranchCashbox: jest.fn().mockResolvedValue(undefined),
      resolveSettlementBranchId: jest.fn().mockResolvedValue(null),
      getIntegrationById: jest.fn().mockResolvedValue(null),
      getDefaultDistrictId: jest.fn().mockResolvedValue(null),
      resolveDistrictId: jest.fn().mockResolvedValue(null),
    } as any, // lookup (OrderLookupService)
    custody, // OrderCustodyService
  );

  const lifecycle = new OrderLifecycleService(
    dataSource as any,
    // dataSource
    orderRepo as any,
    // orderRepo
    orderItemRepo as any,
    // orderItemRepo
    trackingRepo as any,
    // orderTrackingRepo
    orderCustodyEventRepo as any,
    // orderCustodyEventRepo
    {} as any,
    // orderSettlementRepo
    {} as any,
    // extraCostApprovalRepo
    transferBatchItemRepo as any,
    // transferBatchItemRepo
    nullClient as any,
    // identityClient
    nullClient as any,
    // logisticsClient
    nullClient as any,
    // financeClient
    nullClient as any,
    // integrationClient
    nullClient as any,
    // branchClient
    nullClient as any,
    // fileClient
    outbox as any,
    // outbox
    {
      log: jest.fn().mockResolvedValue(undefined),
      logChange: jest.fn().mockResolvedValue(undefined),
    } as any,
    // activityLog
    {
      getHqBranchId: jest.fn().mockResolvedValue('1'),
      getMarketsByIds: jest.fn().mockResolvedValue([]),
      getCouriersByIds: jest.fn().mockResolvedValue([]),
      getUserById: jest.fn().mockResolvedValue(null),
      getCashboxByUser: jest.fn().mockResolvedValue(null),
      resolveBranchShare: jest.fn().mockResolvedValue(0),
      ensureBranchCashbox: jest.fn().mockResolvedValue(undefined),
      resolveSettlementBranchId: jest.fn().mockResolvedValue(null),
      getIntegrationById: jest.fn().mockResolvedValue(null),
      getDefaultDistrictId: jest.fn().mockResolvedValue(null),
      resolveDistrictId: jest.fn().mockResolvedValue(null),
    } as any,
    // lookup (OrderLookupService),
    custody, // OrderCustodyService
  );

  jest
    .spyOn<any, any>(lifecycle as any, 'syncOrderToSearch')
    .mockResolvedValue(undefined);

  return {
    service,
    lifecycle,
    orderRepo,
    trackingRepo,
    orderCustodyEventRepo,
    transferBatchItemRepo,
    queryRunner,
    settlementRepo,
    outbox,
  };
}

/** IR2OHIiN: yaratishning majburiy mazmuni — mahsulot + tuman (viloyat bilan). */
const CREATE_CONTENT = {
  district_id: '12',
  region_id: '3',
  items: [{ product_id: '1', quantity: 1 }],
};

describe('Order tracking lifecycle', () => {
  it('returns newest tracking events with pagination metadata', async () => {
    const { service, trackingRepo } = createService();
    jest.spyOn(service, 'findById').mockResolvedValue({
      id: '100',
      status: Order_status.SOLD,
    } as any);
    jest
      .spyOn<any, any>(service as any, 'resolveTrackingActors')
      .mockResolvedValue(new Map());
    trackingRepo.find.mockResolvedValue([
      {
        id: 'event-2',
        order_id: '100',
        from_status: Order_status.WAITING,
        to_status: Order_status.SOLD,
        changed_by: '55',
        changed_by_role: 'courier',
        note: 'sold',
        created_at: new Date('2026-06-15T08:00:00.000Z'),
      },
    ]);

    const result = await service.getTrackingByOrderId('100', 2, 10);

    // getTrackingByOrderId now includes the parent order's events too, so it
    // queries with In([...ids]) rather than a single order_id.
    expect(trackingRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { order_id: In(['100']) },
        order: { created_at: 'DESC' },
      }),
    );
    expect(result).toMatchObject({
      total: 1,
      page: 2,
      limit: 10,
      data: [],
    });
  });

  it('allows canceled orders to be sent in a canceled post', () => {
    const { lifecycle } = createService();

    expect(
      (lifecycle as any).isValidStatusTransition(
        Order_status.CANCELLED,
        Order_status.CANCELLED_SENT,
      ),
    ).toBe(true);
  });

  it('create -> tracking created event', async () => {
    const { lifecycle, orderRepo, trackingRepo, queryRunner } = createService();

    const savedOrder = {
      id: '101',
      status: Order_status.NEW,
      product_quantity: 0,
    };
    orderRepo.create.mockReturnValue(savedOrder);
    orderRepo.save.mockResolvedValue(savedOrder);
    orderRepo.update.mockResolvedValue(undefined);
    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValue({ ...savedOrder, items: [] } as any);

    await lifecycle.create(
      {
        market_id: '1',
        customer_id: '2',
        // IR2OHIiN: mahsulot va tuman majburiy.
        ...CREATE_CONTENT,
      },
      // JWT branch_id — yangi kod order uchun branch_id'ni hal qilishni talab qiladi.
      { id: '900', roles: ['admin'], branch_id: '10' },
    );

    expect(queryRunner.startTransaction).toHaveBeenCalled();
    expect(queryRunner.commitTransaction).toHaveBeenCalled();
    expect(trackingRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: '101',
        from_status: null,
        to_status: Order_status.CREATED,
      }),
    );
  });

  it('update status -> tracking row added', async () => {
    const { lifecycle, orderRepo, trackingRepo } = createService();

    const baseOrder = {
      id: '202',
      status: Order_status.WAITING,
      market_id: '1',
      customer_id: '2',
      where_deliver: 'center',
      total_price: 100,
      to_be_paid: 0,
      paid_amount: 0,
      return_requested: false,
      comment: null,
      operator: null,
      post_id: null,
      canceled_post_id: null,
      sold_at: null,
      district_id: null,
      region_id: null,
      address: null,
      qr_code_token: null,
      external_id: null,
      source: 'internal',
      isDeleted: false,
    };

    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValueOnce({ ...baseOrder, items: [] } as any)
      .mockResolvedValueOnce({
        ...baseOrder,
        status: Order_status.SOLD,
        items: [],
      } as any);

    orderRepo.save.mockResolvedValue(undefined);

    await lifecycle.updateFull(
      '202',
      { status: Order_status.SOLD },
      { id: '55', roles: ['courier'], note: 'sold by courier' },
    );

    expect(trackingRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: '202',
        from_status: Order_status.WAITING,
        to_status: Order_status.SOLD,
        changed_by: '55',
        changed_by_role: 'courier',
      }),
    );
  });

  /**
   * SOTUV SNAPSHOTI ENTITY'GA YOZILADI.
   *
   * ⚠️ `sale_collectible_amount` va `extra_cost` DTO'da e'lon qilingan edi,
   * `sellOrder` ularni uzatardi ham — lekin `updateFull` ning `Object.assign`
   * bloki ularni ko'chirmasdi va qiymat jimgina yo'qolardi.
   *
   * Jonli E2E (BeePost↔Elchi, Andijon): hamkor API `collected_from_customer` ni
   * aynan `sale_collectible_amount` ustunidan oladi — u doim `null` bo'lgani
   * uchun BeePost paneli "Elchi bizga qarz: 0" deb turardi.
   */
  it('updateFull sale_collectible_amount va extra_cost ni entityga yozadi', async () => {
    const { lifecycle, orderRepo } = createService();
    jest.spyOn(lifecycle, 'findById').mockResolvedValue({
      id: 'snap-1',
      status: Order_status.SOLD,
      sale_collectible_amount: null,
      extra_cost: 0,
      items: [],
    } as any);
    orderRepo.save.mockResolvedValue(undefined);

    await lifecycle.updateFull('snap-1', {
      sale_collectible_amount: 375_000,
      extra_cost: 5_000,
    });

    expect(orderRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        sale_collectible_amount: 375_000,
        extra_cost: 5_000,
      }),
    );
  });

  /**
   * `0` — HAQIQIY qiymat. `??` ishlatilsa `0` o'tardi, lekin `null` eskisiga
   * almashardi; `typeof` darvozasi ikkalasini ham to'g'ri o'tkazadi.
   */
  it('updateFull sale_collectible_amount uchun null ni ham yozadi', async () => {
    const { lifecycle, orderRepo } = createService();
    jest.spyOn(lifecycle, 'findById').mockResolvedValue({
      id: 'snap-2',
      status: Order_status.SOLD,
      sale_collectible_amount: 120_000,
      extra_cost: 7_000,
      items: [],
    } as any);
    orderRepo.save.mockResolvedValue(undefined);

    await lifecycle.updateFull('snap-2', {
      sale_collectible_amount: null,
      extra_cost: 0,
    });

    expect(orderRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        sale_collectible_amount: null,
        extra_cost: 0,
      }),
    );
  });

  it('received order total_price cannot be edited', async () => {
    const { lifecycle } = createService();
    jest.spyOn(lifecycle, 'findById').mockResolvedValue({
      id: 'received-price',
      status: Order_status.RECEIVED,
      total_price: 1_000_000,
      items: [{ product_id: '1', quantity: 1 }],
    } as any);

    await expect(
      lifecycle.updateFull('received-price', { total_price: 1_100_000 }),
    ).rejects.toThrow(
      "Bosh ofis qabul qilgan buyurtmaning summasi va mahsulot sonini o'zgartirib bo'lmaydi",
    );
  });

  it('received order item quantity cannot be edited', async () => {
    const { lifecycle } = createService();
    jest.spyOn(lifecycle, 'findById').mockResolvedValue({
      id: 'received-items',
      status: Order_status.RECEIVED,
      total_price: 1_000_000,
      items: [{ product_id: '1', quantity: 1 }],
    } as any);

    await expect(
      lifecycle.updateFull('received-items', {
        items: [{ product_id: '1', quantity: 2 }],
      }),
    ).rejects.toThrow(
      "Bosh ofis qabul qilgan buyurtmaning summasi va mahsulot sonini o'zgartirib bo'lmaydi",
    );
  });

  it('order sent from HQ to branch cannot change address', async () => {
    const { lifecycle, transferBatchItemRepo } = createService();
    transferBatchItemRepo.find.mockResolvedValue([
      {
        sent_at: new Date(),
        batch: {
          isDeleted: false,
          direction: 'FORWARD',
          source_branch_id: '1',
          destination_branch_id: '13',
        },
      },
    ]);
    jest.spyOn(lifecycle, 'findById').mockResolvedValue({
      id: 'sent-address',
      status: Order_status.RECEIVED,
      customer_id: '44',
      where_deliver: 'center',
      district_id: '29',
      region_id: '3',
      address: 'Old address',
      total_price: 1_000_000,
      items: [{ product_id: '1', quantity: 1 }],
    } as any);

    await expect(
      lifecycle.updateFull('sent-address', { address: 'New address' }),
    ).rejects.toThrow(
      "Branchga jo'natilgan buyurtmaning manzili va mijozini o'zgartirib bo'lmaydi",
    );
  });

  it('order sent from HQ to branch cannot change customer', async () => {
    const { lifecycle, transferBatchItemRepo } = createService();
    transferBatchItemRepo.find.mockResolvedValue([
      {
        sent_at: new Date(),
        batch: {
          isDeleted: false,
          direction: 'FORWARD',
          source_branch_id: '1',
          destination_branch_id: '13',
        },
      },
    ]);
    jest.spyOn(lifecycle, 'findById').mockResolvedValue({
      id: 'sent-customer',
      status: Order_status.RECEIVED,
      customer_id: '44',
      where_deliver: 'center',
      district_id: '29',
      region_id: '3',
      address: 'Old address',
      total_price: 1_000_000,
      items: [{ product_id: '1', quantity: 1 }],
    } as any);

    await expect(
      lifecycle.updateFull('sent-customer', { customer_id: '45' }),
    ).rejects.toThrow(
      "Branchga jo'natilgan buyurtmaning manzili va mijozini o'zgartirib bo'lmaydi",
    );
  });

  it('closed -> final tracking exists', async () => {
    const { lifecycle, orderRepo, trackingRepo } = createService();

    const baseOrder = {
      id: '303',
      status: Order_status.WAITING,
      market_id: '1',
      customer_id: '2',
      where_deliver: 'center',
      total_price: 100,
      to_be_paid: 0,
      paid_amount: 0,
      return_requested: false,
      comment: null,
      operator: null,
      post_id: null,
      canceled_post_id: null,
      sold_at: null,
      district_id: null,
      region_id: null,
      address: null,
      qr_code_token: null,
      external_id: null,
      source: 'internal',
      isDeleted: false,
    };

    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValueOnce({ ...baseOrder, items: [] } as any)
      .mockResolvedValueOnce({
        ...baseOrder,
        status: Order_status.CLOSED,
        items: [],
      } as any);

    orderRepo.save.mockResolvedValue(undefined);

    await lifecycle.updateFull(
      '303',
      { status: Order_status.CLOSED },
      { id: '1', roles: ['admin'], note: 'closed manually' },
    );

    expect(trackingRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: '303',
        from_status: Order_status.WAITING,
        to_status: Order_status.CLOSED,
      }),
    );
  });

  it('create supports BRANCH source with branch/courier fields', async () => {
    const { lifecycle, orderRepo } = createService();

    orderRepo.create.mockImplementation((payload: any) => payload);
    orderRepo.save.mockImplementation((payload: any) => ({
      ...payload,
      id: '404',
    }));
    orderRepo.update.mockResolvedValue(undefined);
    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValue({ id: '404', items: [] } as any);

    await lifecycle.create(
      {
        market_id: '1',
        customer_id: '2',
        ...CREATE_CONTENT,
        source: 'branch' as any,
        branch_id: '22',
        current_batch_id: '33',
        courier_id: '44',
        assigned_at: '2026-04-25T10:30:00+05:00',
        return_reason: 'old return',
      },
      { id: '900', roles: ['admin'] },
    );

    expect(orderRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'branch',
        branch_id: '22',
        current_batch_id: '33',
        courier_id: '44',
        return_reason: 'old return',
      }),
    );
  });

  it('Celz3rKJ: create opts.createdVia=bot → created_via "bot"; opts yo`q → NULL', async () => {
    const { lifecycle, orderRepo } = createService();

    orderRepo.create.mockImplementation((payload: any) => payload);
    orderRepo.save.mockImplementation((payload: any) => ({
      ...payload,
      id: '405',
    }));
    orderRepo.update.mockResolvedValue(undefined);
    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValue({ id: '405', items: [] } as any);
    const dto = { market_id: '1', customer_id: '2', ...CREATE_CONTENT };
    const requester = { id: '400', roles: ['market_operator'] };

    await lifecycle.create(dto, requester, {
      createdVia: OrderCreatedVia.BOT,
    });
    expect(orderRepo.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ created_via: 'bot' }),
    );

    await lifecycle.create(dto, requester);
    expect(orderRepo.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ created_via: null }),
    );

    // DTO ichidagi created_via (soxta) e'tiborsiz — faqat opts dan.
    await lifecycle.create({ ...dto, created_via: 'bot' } as any, requester);
    expect(orderRepo.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ created_via: null }),
    );
  });

  it('normalizeUpdatePayload normalizes source and assigned_at', () => {
    const { service } = createService();

    const payload = service.normalizeUpdatePayload({
      source: 'BRANCH',
      status: 'WAITING_CUSTOMER',
      assigned_at: '2026-04-25T10:30:00+05:00',
    });

    expect(payload.source).toBe('branch');
    expect(payload.status).toBe('waiting_customer');
    expect(payload.assigned_at).toBeInstanceOf(Date);
  });
});

describe('markByProvider (status-only provider transition)', () => {
  /**
   * AUDIT M5. Ilgari bu yo'l ataylab "status-only" edi: marketga qarz
   * yozilmasdi, settlement qatori ochilmasdi, foyda ham hisoblanmasdi —
   * kargo orqali sotilgan buyurtmalar butunlay kassadan tashqarida qolardi.
   */
  it('sell → SOLD + marketga qarz + settlement qatori (PENDING)', async () => {
    const {
      lifecycle,
      orderRepo,
      trackingRepo,
      queryRunner,
      settlementRepo,
      outbox,
    } = createService();
    const order = {
      id: '500',
      status: Order_status.WAITING,
      sold_at: null,
      market_id: '7',
      total_price: 500000,
      market_tariff: 25000,
    };
    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValueOnce(order as any)
      .mockResolvedValueOnce({ ...order, status: Order_status.SOLD } as any);
    orderRepo.save.mockResolvedValue(order);
    // Q-B ko'rib chiqish (2): qulf ostida qayta o'qish — holat o'sha.
    orderRepo.findOne.mockResolvedValueOnce({ ...order });

    const res = await lifecycle.markByProvider({
      order_id: '500',
      action: 'sell',
      provider_slug: 'acme-cargo',
      external_ref: 'ACME-9',
    });

    expect(queryRunner.commitTransaction).toHaveBeenCalled();
    expect(orderRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: Order_status.SOLD }),
    );
    expect(trackingRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        to_status: Order_status.SOLD,
        changed_by_role: 'system',
      }),
    );
    expect(res.data).toMatchObject({ status: Order_status.SOLD });

    // Marketga qarz: 500 000 − 25 000.
    const marketLeg = outbox.enqueue.mock.calls.find(
      (call: any[]) =>
        call[1] === 'finance.cashbox.update_balance' &&
        call[2]?.cashbox_type === 'markets',
    );
    expect(marketLeg?.[2]).toEqual(
      expect.objectContaining({ amount: 475000, operation_type: 'income' }),
    );

    // Naqd kargoda — qator PENDING bo'lib turadi va remittance kelganda
    // BRANCH_SETTLED ga o'tadi.
    expect(settlementRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: '500',
        market_amount: 475000,
        status: 'pending',
      }),
    );
  });

  it('cancel → CANCELLED', async () => {
    const { lifecycle, orderRepo } = createService();
    const order = {
      id: '501',
      status: Order_status.ON_THE_ROAD,
      sold_at: null,
    };
    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValueOnce(order as any)
      .mockResolvedValueOnce({
        ...order,
        status: Order_status.CANCELLED,
      } as any);
    orderRepo.save.mockResolvedValue(order);
    // Q-B ko'rib chiqish (2): qulf ostida qayta o'qish — holat o'sha.
    orderRepo.findOne.mockResolvedValueOnce({ ...order });

    const res = await lifecycle.markByProvider({
      order_id: '501',
      action: 'cancel',
    });
    expect(orderRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: Order_status.CANCELLED }),
    );
    expect(res.data).toMatchObject({ status: Order_status.CANCELLED });
  });

  it('return → CLOSED', async () => {
    const { lifecycle, orderRepo } = createService();
    const order = { id: '502', status: Order_status.WAITING, sold_at: null };
    jest
      .spyOn(lifecycle, 'findById')
      .mockResolvedValueOnce(order as any)
      .mockResolvedValueOnce({ ...order, status: Order_status.CLOSED } as any);
    orderRepo.save.mockResolvedValue(order);
    // Q-B ko'rib chiqish (2): qulf ostida qayta o'qish — holat o'sha.
    orderRepo.findOne.mockResolvedValueOnce({ ...order });

    const res = await lifecycle.markByProvider({
      order_id: '502',
      action: 'return',
    });
    expect(orderRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: Order_status.CLOSED }),
    );
    expect(res.data).toMatchObject({ status: Order_status.CLOSED });
  });

  it('is idempotent — selling an already-sold order is a no-op', async () => {
    const { lifecycle, orderRepo, queryRunner } = createService();
    const order = { id: '503', status: Order_status.SOLD, sold_at: '123' };
    jest.spyOn(lifecycle, 'findById').mockResolvedValueOnce(order as any);

    const res = await lifecycle.markByProvider({
      order_id: '503',
      action: 'sell',
    });

    expect(res.data).toMatchObject({
      skipped: true,
      status: Order_status.SOLD,
    });
    expect(orderRepo.save).not.toHaveBeenCalled();
    expect(queryRunner.startTransaction).not.toHaveBeenCalled();
  });
});

describe("Buyurtma tarixi — jurnal bilan to'liq iz (ega 2026-12-07, #7175)", () => {
  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  const setup = () => {
    const ctx = createService();
    jest.spyOn(ctx.service, 'findById').mockResolvedValue({
      id: '7175',
      status: Order_status.SOLD,
    } as any);
    jest
      .spyOn<any, any>(ctx.service as any, 'resolveTrackingActors')
      .mockResolvedValue(new Map());
    ctx.trackingRepo.find.mockResolvedValue([
      {
        id: 'ps',
        order_id: '7175',
        from_status: Order_status.WAITING,
        to_status: Order_status.SOLD,
        changed_by: '2907',
        changed_by_role: 'manager',
        note: 'Order partly sold',
        created_at: new Date('2026-12-03T14:52:38.000Z'),
      },
    ]);
    const findByEntity = jest.fn().mockResolvedValue([
      {
        id: '91',
        entity_type: 'Order',
        entity_id: '7175',
        action: 'order.partly_sell',
        old_value: { status: 'waiting', total_price: 820000 },
        new_value: { status: 'sold', total_price: 420000 },
        metadata: { ip: '2a05:45c2::1', user_agent: ua },
        description: "Buyurtma #7175 qisman sotildi — 420 000 so'm",
        user_id: '2907',
        user_name: 'Ilhomjon',
        user_role: 'manager',
        trace_id: 't1',
        created_at: new Date('2026-12-03T14:52:38.400Z'),
      },
      {
        id: '90',
        entity_type: 'Order',
        entity_id: '7175',
        action: 'updated',
        old_value: { address: 'eski' },
        new_value: { address: 'jahon bozori' },
        metadata: { ip: '2a05:45c2::9', user_agent: ua },
        description: 'Buyurtma #7175 tahrirlandi',
        user_id: '32',
        user_name: 'Nozim',
        user_role: 'registrator',
        trace_id: 't0',
        created_at: new Date('2026-11-30T18:17:11.000Z'),
      },
    ]);
    (ctx.service as any).activityLog = { findByEntity };
    return { ...ctx, findByEntity };
  };

  it('admin (full): narx 820 000 → 420 000, IP/qurilma; tahrir alohida hodisa', async () => {
    const { service, findByEntity } = setup();
    const result: any = await service.getTrackingByOrderId(
      '7175',
      1,
      20,
      'full',
    );
    expect(findByEntity).toHaveBeenCalledWith('Order', '7175', 500);
    expect(result.total).toBe(2);
    const sale = result.data.find((e: any) => e.id === 'ps');
    expect(sale.audit.changes).toEqual([
      { field: 'total_price', old: 820000, new: 420000 },
    ]);
    expect(sale.audit.client).toEqual(
      expect.objectContaining({ ip: '2a05:45c2::1', user_agent: ua }),
    );
    const edit = result.data.find((e: any) => e.id === 'audit:90');
    expect(edit).toEqual(
      expect.objectContaining({
        event_type: 'audit',
        action: 'updated',
        description: 'Buyurtma #7175 tahrirlandi',
      }),
    );
    expect(edit.audit.changes).toEqual([
      { field: 'address', old: 'eski', new: 'jahon bozori' },
    ]);
  });

  it("xodim (staff): audit bor, IP/qurilma yo'q", async () => {
    const { service } = setup();
    const result: any = await service.getTrackingByOrderId(
      '7175',
      1,
      20,
      'staff',
    );
    const sale = result.data.find((e: any) => e.id === 'ps');
    expect(sale.audit.changes).toHaveLength(1);
    expect(sale.audit).not.toHaveProperty('client');
  });

  it("market/logist yoki eski gateway (audience yo'q) — jurnal o'qilmaydi, javob avvalgidek", async () => {
    const { service, findByEntity } = setup();
    const result: any = await service.getTrackingByOrderId('7175', 1, 20);
    expect(findByEntity).not.toHaveBeenCalled();
    expect(result.total).toBe(1);
    expect(result.data[0]).not.toHaveProperty('audit');
  });

  it("faqat pochta id'si o'zgargan tahrir — pochta o'zgarishi bilan ko'rinadi (gateway kartasi uchun); operator biriktirish — o'zgarishsiz ham bor", async () => {
    const { service, findByEntity } = setup();
    findByEntity.mockResolvedValue([
      {
        id: '95',
        entity_type: 'Order',
        entity_id: '7175',
        action: 'updated',
        old_value: null,
        new_value: { post_id: '119' },
        metadata: null,
        description: null,
        user_id: '1',
        user_name: 'Super Admin',
        user_role: 'superadmin',
        trace_id: 't5',
        created_at: new Date('2026-11-14T16:27:43.000Z'),
      },
      {
        id: '96',
        entity_type: 'Order',
        entity_id: '7175',
        action: 'order.operator_assigned',
        old_value: null,
        new_value: null,
        metadata: null,
        description: null,
        user_id: '1',
        user_name: 'Super Admin',
        user_role: 'superadmin',
        trace_id: 't6',
        created_at: new Date('2026-11-15T10:00:00.000Z'),
      },
    ]);
    const result: any = await service.getTrackingByOrderId(
      '7175',
      1,
      20,
      'full',
    );
    const ids = result.data.map((e: any) => e.id);
    expect(ids).toContain('audit:95');
    expect(ids).toContain('audit:96');
    const edit = result.data.find((e: any) => e.id === 'audit:95');
    expect(edit.audit.changes).toEqual([
      { field: 'post_id', old: null, new: '119' },
    ]);
  });

  it("jurnal o'qilmasa ham tarix chiqadi", async () => {
    const { service, findByEntity } = setup();
    findByEntity.mockRejectedValue(new Error('db down'));
    const result: any = await service.getTrackingByOrderId(
      '7175',
      1,
      20,
      'full',
    );
    expect(result.total).toBe(1);
    expect(result.data[0].audit).toBeNull();
  });
});
