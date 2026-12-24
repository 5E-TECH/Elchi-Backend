import { RpcException } from '@nestjs/microservices';
import { OrderServiceService } from './order-service.service';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { OrderAnalyticsService } from './analytics/order-analytics.service';

describe('OrderServiceService filters', () => {
  function setup() {
    const qb = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      setParameter: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      // `findAll` hisobni join'lardan OLDIN nusxalaydi (Scale 1) — mock ham
      // shu naqshni qo'llab-quvvatlashi kerak.
      clone: jest.fn(() => qb),
      getRawMany: jest.fn().mockResolvedValue([]),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      getMany: jest.fn().mockResolvedValue([]),
      getCount: jest.fn().mockResolvedValue(0),
      getRawOne: jest.fn().mockResolvedValue({ count: '0' }),
    };

    const orderRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };

    const trackingQb = {
      innerJoin: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      // (l9NNdsCH) overview bekor soni + summasi bitta so'rovda.
      addSelect: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ count: '0' }),
    };
    const orderTrackingRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(trackingQb),
    };

    const custodyQb = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getQuery: jest.fn().mockReturnValue('SELECT 1'),
    };
    const orderCustodyEventRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(custodyQb),
    };

    // OrderServiceService konstruktori — 16 ta pozitsion bog'liqlik.
    const service = new OrderServiceService(
      {} as any, // dataSource
      orderRepo as any, // orderRepo
      {} as any, // orderItemRepo
      orderTrackingRepo as any, // orderTrackingRepo
      orderCustodyEventRepo as any, // orderCustodyEventRepo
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
      {
        log: jest.fn().mockResolvedValue(undefined),
        logChange: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({
          items: [],
          meta: { page: 1, limit: 50, total: 0, totalPages: 1 },
        }),
        findByEntity: jest.fn().mockResolvedValue([]),
        findByUser: jest.fn().mockResolvedValue([]),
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
    );

    const lifecycle = new OrderLifecycleService(
      {} as any,
      // dataSource
      orderRepo as any,
      // orderRepo
      {} as any,
      // orderItemRepo
      orderTrackingRepo as any,
      // orderTrackingRepo
      orderCustodyEventRepo as any,
      // orderCustodyEventRepo
      {} as any,
      // orderSettlementRepo
      {} as any,
      // extraCostApprovalRepo
      {} as any,
      // transferBatchItemRepo
      {} as any,
      // identityClient
      {} as any,
      // logisticsClient
      {} as any,
      // financeClient
      {} as any,
      // integrationClient
      {} as any,
      // branchClient
      {} as any,
      // fileClient
      {} as any,
      // outbox
      {
        log: jest.fn().mockResolvedValue(undefined),
        logChange: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({
          items: [],
          meta: { page: 1, limit: 50, total: 0, totalPages: 1 },
        }),
        findByEntity: jest.fn().mockResolvedValue([]),
        findByUser: jest.fn().mockResolvedValue([]),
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
      {} as any,
      // custody
    );

    // Read-only analytics methods now live in OrderAnalyticsService; it shares
    // the same order/tracking/custody repo mocks so the scope/count assertions
    // still exercise the real query-building logic.
    const analytics = new OrderAnalyticsService(
      orderRepo as any,
      orderTrackingRepo as any,
      orderCustodyEventRepo as any,
      {} as any, // identityClient
      {} as any, // branchClient
      {} as any, // logisticsClient
      {
        getMarketsByIds: jest.fn().mockResolvedValue([]),
        getCouriersByIds: jest.fn().mockResolvedValue([]),
      } as any, // lookup (OrderLookupService)
    );

    return { service, lifecycle, analytics, qb, trackingQb, custodyQb };
  }

  // 4BftLLnc — logist doirasi: gateway logistning viloyatlarini beradi.
  it('region_ids: faqat shu viloyatlar (bigint bo‘lmagan qiymat tashlanadi)', async () => {
    const { service, qb } = setup();

    await service.findAll({
      region_ids: ['5', '9', '9', 'x; DROP', ''],
      page: 1,
      limit: 10,
    } as any);

    expect(qb.andWhere).toHaveBeenCalledWith(
      'order.region_id IN (:...scoped_region_ids)',
      { scoped_region_ids: ['5', '9'] },
    );
    expect(qb.andWhere).not.toHaveBeenCalledWith('1 = 0');
  });

  it('3b (ega D5): market_ids — 2+ faol marketli operatorning hamma marketlari (yaroqsiz tashlanadi, takrorsiz)', async () => {
    const { service, qb } = setup();

    await service.findAll({
      market_ids: ['20', '10', '10', "1' OR '1'='1", ''],
      page: 1,
      limit: 10,
    });

    expect(qb.andWhere).toHaveBeenCalledWith(
      'order.market_id IN (:...scopedMarketIds)',
      { scopedMarketIds: ['20', '10'] },
    );
    const whereCalls = qb.andWhere.mock.calls.map((call) => call[0]);
    expect(whereCalls).not.toContain('order.market_id = :market_id');
    expect(whereCalls).not.toContain('1 = 0');
  });

  it('3b: market_id berilsa market_ids e’tiborsiz; bo‘sh / yaroqsiz market_ids — hech narsa (fail-closed)', async () => {
    const withId = setup();
    await withId.service.findAll({
      market_id: '10',
      market_ids: ['20'],
      page: 1,
      limit: 10,
    });
    const calls = withId.qb.andWhere.mock.calls.map((call) => call[0]);
    expect(calls).toContain('order.market_id = :market_id');
    expect(calls).not.toContain('order.market_id IN (:...scopedMarketIds)');

    for (const market_ids of [[], ['x']]) {
      const empty = setup();
      await empty.service.findAll({ market_ids, page: 1, limit: 10 });
      expect(empty.qb.andWhere).toHaveBeenCalledWith('1 = 0');
    }
  });

  it('region_ids: bo‘sh to‘plam — hech qanday qator (fail-closed)', async () => {
    const { service, qb } = setup();

    await service.findAll({ region_ids: [], page: 1, limit: 10 } as any);

    expect(qb.andWhere).toHaveBeenCalledWith('1 = 0');
  });

  it('region_ids berilmasa — filtr yo‘q (boshqa rollar o‘zgarmagan)', async () => {
    const { service, qb } = setup();

    await service.findAll({ region_id: '5', page: 1, limit: 10 } as any);

    const whereCalls = qb.andWhere.mock.calls.map((call) => call[0]);
    expect(whereCalls).toContain('order.region_id = :region_id');
    expect(whereCalls).not.toContain(
      'order.region_id IN (:...scoped_region_ids)',
    );
    expect(whereCalls).not.toContain('1 = 0');
  });

  it('filters by source=BRANCH and branch/home branch scope', async () => {
    const { service, qb } = setup();

    await service.findAll({
      source: 'BRANCH',
      branch_id: '123',
      page: 1,
      limit: 10,
    } as any);

    const whereCalls = qb.andWhere.mock.calls.map((call) => call[0]);
    expect(
      whereCalls.some((value) => typeof value === 'object' && value !== null),
    ).toBe(true);
    expect(qb.andWhere).toHaveBeenCalledWith('order.source = :source', {
      source: 'branch',
    });
  });

  it('filters manager canceled tab to branch-held unassigned orders', async () => {
    const { service, qb } = setup();

    await service.findAll({
      branch_id: '10',
      status: ['cancelled', 'cancelled (sent)'],
      holder_type: 'BRANCH',
      canceled_post_unassigned: true,
      page: 1,
      limit: 10,
    } as any);

    expect(qb.andWhere).toHaveBeenCalledWith('order.status IN (:...statuses)', {
      statuses: ['cancelled', 'cancelled (sent)'],
    });
    const whereCalls = qb.andWhere.mock.calls.map((call) => call[0]);
    expect(
      whereCalls.some((value) => typeof value === 'object' && value !== null),
    ).toBe(true);
    expect(qb.andWhere).toHaveBeenCalledWith(
      'order.holder_type = :holder_type',
      {
        holder_type: 'BRANCH',
      },
    );
    expect(qb.andWhere).toHaveBeenCalledWith('order.canceled_post_id IS NULL');
  });

  it('filters courier orders by current courier ownership only', async () => {
    const { service, qb } = setup();

    await service.findAll({
      status: ['cancelled'],
      courier_ids: ['77'],
      page: 1,
      limit: 10,
    });

    const courierScope = qb.andWhere.mock.calls.find(
      ([value]) => typeof value === 'object' && value !== null,
    );
    expect(courierScope).toBeDefined();

    const nested = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    courierScope?.[0]?.whereFactory?.(nested);
    expect(nested.where).toHaveBeenCalledWith(
      'order.courier_id IN (:...courier_ids)',
      { courier_ids: ['77'] },
    );
    expect(nested.orWhere).toHaveBeenCalledWith(
      'order.holder_courier_id IN (:...courier_ids)',
      { courier_ids: ['77'] },
    );
    expect(
      nested.orWhere.mock.calls.some(([value]) =>
        String(value).includes('order_custody_events'),
      ),
    ).toBe(false);
  });

  it('filters orders by delivery type', async () => {
    const { service, qb } = setup();

    await service.findAll({
      where_deliver: 'address' as any,
      page: 1,
      limit: 10,
    });

    expect(qb.andWhere).toHaveBeenCalledWith(
      'order.where_deliver = :where_deliver',
      { where_deliver: 'address' },
    );
  });

  it('includes courier custody history only when requested', async () => {
    const { service, qb } = setup();

    await service.findAll({
      status: ['cancelled'],
      courier_ids: ['77'],
      include_courier_history: true,
      page: 1,
      limit: 10,
    });

    const courierScope = qb.andWhere.mock.calls.find(
      ([value]) => typeof value === 'object' && value !== null,
    );
    const nested = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    courierScope?.[0]?.whereFactory?.(nested);

    expect(nested.orWhere).toHaveBeenCalledWith(
      expect.stringContaining(
        'FROM "order_schema"."order_custody_events" courier_history',
      ),
      { courier_ids: ['77'] },
    );
    expect(nested.orWhere).toHaveBeenCalledWith(
      expect.stringContaining('WHERE courier_history.order_id = "order"."id"'),
      { courier_ids: ['77'] },
    );
  });

  it('caps disable_pagination at 5000 rows and reports truncation', async () => {
    const { service, qb } = setup();
    qb.getCount.mockResolvedValue(5001);

    const result = await service.findAll({ disable_pagination: true });

    expect(qb.take).toHaveBeenCalledWith(5000);
    expect(qb.skip).not.toHaveBeenCalled();
    expect(result).toEqual({ data: [], total: 5001, truncated: true });
  });

  it('passes all=true through every dashboard SQL aggregate (uN1tjjGu)', async () => {
    const { analytics, qb } = setup();
    const from = '1970-01-01';
    const to = '2026-10-12';
    const rangeSpy = jest.spyOn(analytics as any, 'analyticsDateRange');

    await analytics.getMarketStats(from, to, undefined, true);
    await analytics.getCourierStats(from, to, undefined, true);
    await analytics.getTopMarkets(10, undefined, from, to, 1, true, true);
    await analytics.getTopCouriers(10, undefined, from, to, 1, true, true);
    await analytics.getTopBranches(10, undefined, from, to, 1, true, true);
    await analytics.getMarketStat('4', from, to, true);

    expect(rangeSpy).toHaveBeenCalledTimes(6);
    for (const call of rangeSpy.mock.calls) {
      expect(call).toEqual([from, to, true]);
    }
    // (uN1tjjGu) all=true ham 366 kunlik chegaradan o'tadi (audit C3): SQL'ga
    // 1970 yil EMAS, qisqartirilgan oyna boshi (12.10.2025 00:00 Toshkent)
    // ketadi.
    const dateParams = qb.andWhere.mock.calls.flatMap(([, params]) =>
      Object.values(params ?? {}).filter(
        (value): value is Date => value instanceof Date,
      ),
    );
    expect(dateParams.length).toBeGreaterThan(0);
    expect(
      dateParams.some(
        (value) => value.toISOString() === '1969-12-31T19:00:00.000Z',
      ),
    ).toBe(false);
    expect(
      dateParams.some(
        (value) => value.toISOString() === '2025-10-11T19:00:00.000Z',
      ),
    ).toBe(true);
  });

  it('propagates truncation through both enriched list responses', async () => {
    const { service, qb } = setup();
    qb.getCount.mockResolvedValue(5001);

    const all = await service.findAllEnriched({ disable_pagination: true });
    const market = await service.findNewByMarketEnriched('16');

    expect(all.truncated).toBe(true);
    expect(market.truncated).toBe(true);
  });

  it("kuryer «Bekor» tabi: filial / Bosh ofis qo'lidagi qoldiq sanalmaydi («Jami 1 ta» bo'sh ro'yxat ustida)", async () => {
    const { service, qb } = setup();

    await service.findAll({
      status: ['cancelled'],
      courier_ids: ['77'],
      holder_courier_ids: ['77'],
      courier_scope: 'any',
      courier_cancelled_tab: true,
    });

    const sqls: string[] = [];
    const nested: Record<string, jest.Mock> = {};
    for (const method of ['where', 'orWhere', 'andWhere']) {
      nested[method] = jest.fn((sql: unknown) => {
        sqls.push(String(sql));
        return nested;
      });
    }
    for (const [value] of qb.andWhere.mock.calls as Array<[any]>) {
      value?.whereFactory?.(nested);
    }
    expect(sqls.some((sql) => sql.includes("holder_type = 'COURIER'"))).toBe(
      true,
    );
    expect(sqls.some((sql) => sql.includes('parent_order_id'))).toBe(false);
  });

  it('uses one OR scope for courier, holder and post history with stable paging', async () => {
    const { service, qb } = setup();

    await service.findAll({
      status: ['cancelled'],
      courier_ids: ['77'],
      holder_courier_ids: ['77'],
      courier_scope: 'any',
      courier_post_history: true,
      courier_cancelled_tab: true,
      page: 2,
      limit: 10,
    });

    const scope = qb.andWhere.mock.calls.find(
      ([value]) =>
        typeof value === 'object' &&
        value !== null &&
        value.whereFactory?.toString().includes('courier_posts'),
    )?.[0];
    const nested = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    scope?.whereFactory?.(nested);
    expect(nested.where).toHaveBeenCalledWith(
      'order.courier_id IN (:...courier_ids)',
      { courier_ids: ['77'] },
    );
    expect(nested.orWhere).toHaveBeenCalledWith(
      'order.holder_courier_id IN (:...holder_courier_ids)',
      { holder_courier_ids: ['77'] },
    );
    expect(nested.orWhere).toHaveBeenCalledWith(
      expect.stringContaining('"logistics_schema"."posts" courier_posts'),
      { courier_ids: ['77'] },
    );
    const holderRule = qb.andWhere.mock.calls
      .map(([value]) => value)
      .filter((value) => value?.whereFactory)[1];
    const holderNested = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    holderRule.whereFactory(holderNested);
    expect(holderNested.where).toHaveBeenCalledWith(
      expect.stringContaining('order.holder_type IS NULL AND'),
      expect.anything(),
    );
    expect(holderNested.orWhere).toHaveBeenCalledWith(
      expect.stringContaining("NOT IN ('COURIER', 'BRANCH', 'HQ') AND"),
      expect.anything(),
    );
    expect(qb.skip).toHaveBeenCalledWith(10);
    expect(qb.take).toHaveBeenCalledWith(10);
    expect(qb.addOrderBy).toHaveBeenCalledWith('order.id', 'DESC');
  });

  it('caps NEW market orders requested without pagination', async () => {
    const { service, qb } = setup();

    const result = await service.findNewOrdersByMarket('16');

    expect(qb.andWhere).toHaveBeenCalledWith('order.market_id = :market_id', {
      market_id: '16',
    });
    expect(qb.andWhere).toHaveBeenCalledWith('order.status IN (:...statuses)', {
      statuses: ['new'],
    });
    expect(qb.andWhere).toHaveBeenCalledWith('order.current_batch_id IS NULL');
    expect(qb.skip).not.toHaveBeenCalled();
    expect(qb.take).toHaveBeenCalledWith(5000);
    expect(result).toEqual({ data: [], total: 0, truncated: false });
  });

  it('groups only unassigned CANCELLED orders held by the requested scope', async () => {
    const { service, qb } = setup();

    const result = await service.findCancelledMarkets({
      branch_id: '16',
      holder_type: 'BRANCH' as any,
    });

    expect(qb.andWhere).toHaveBeenCalledWith('order.status IN (:...statuses)', {
      statuses: ['cancelled'],
    });
    expect(qb.andWhere).toHaveBeenCalledWith(
      'order.holder_type = :holder_type',
      {
        holder_type: 'BRANCH',
      },
    );
    expect(qb.andWhere).toHaveBeenCalledWith(
      'order.holder_branch_id = :branch_id',
      {
        branch_id: '16',
      },
    );
    expect(qb.andWhere).toHaveBeenCalledWith('order.canceled_post_id IS NULL');
    expect(result).toEqual([]);
  });

  it('returns only received CANCELLED orders for a market handover list', async () => {
    const { service, qb } = setup();

    await service.findCancelledOrdersByMarket('16', {
      holder_type: 'HQ' as any,
    });

    expect(qb.andWhere).toHaveBeenCalledWith('order.market_id = :market_id', {
      market_id: '16',
    });
    expect(qb.andWhere).toHaveBeenCalledWith('order.status IN (:...statuses)', {
      statuses: ['cancelled'],
    });
    expect(qb.andWhere).toHaveBeenCalledWith('order.canceled_post_id IS NULL');
  });

  it('always deducts manager tariff from the amount payable to HQ', () => {
    const { lifecycle } = setup();

    const managerShare = (lifecycle as any).resolveSaleActorShare(
      true,
      { compensation_mode: 'salary_only' },
      50_000,
    );

    expect(managerShare).toBe(50_000);
  });

  it('scopes analytics to branch and includes courier-held branch orders', () => {
    const { analytics, qb } = setup();

    const result = (analytics as any).applyAnalyticsBranchScope(qb, '16');

    expect(result).toBe(qb);
    const analyticsScope = qb.andWhere.mock.calls.find(
      ([value]) =>
        typeof value === 'string' && value.includes('analyticsBranchId'),
    );
    expect(analyticsScope?.[0]).toContain('o.branch_id = :analyticsBranchId');
    expect(analyticsScope?.[0]).toContain(
      'o.holder_branch_id = :analyticsBranchId',
    );
    expect(analyticsScope?.[0]).toContain('EXISTS (SELECT 1)');
    expect(analyticsScope?.[1]).toEqual({ analyticsBranchId: '16' });
  });

  it('counts dashboard accepted orders from created orders', async () => {
    const { analytics, qb, trackingQb } = setup();
    const range = {
      start: new Date('2026-07-22T19:00:00.000Z'),
      end: new Date('2026-07-23T18:59:59.999Z'),
    };
    qb.getRawOne.mockResolvedValue({ count: '110', in_progress: '7' });

    const count = await (analytics as any).countDashboardAcceptedOrders(
      range,
      '16',
    );

    // (2026-12-24) «Jarayonda» — AYNI to'plam ichida hali faollar.
    expect(count).toEqual({ accepted: 110, inProgress: 7 });
    expect(qb.addSelect).toHaveBeenCalledWith(
      'COUNT(*) FILTER (WHERE o.status IN (:...dashboardActiveStatuses))',
      'in_progress',
    );
    expect(qb.andWhere).toHaveBeenCalledWith(
      'o.createdAt BETWEEN :start AND :end',
      range,
    );
    expect(trackingQb.andWhere).not.toHaveBeenCalledWith(
      't.action = :action',
      expect.anything(),
    );
  });

  it('excludes courier cancellations from branch dashboard cancelled totals', async () => {
    const { analytics, trackingQb } = setup();

    await (analytics as any).countHistoricallyCancelledOrders(
      {
        start: new Date('2026-07-22T19:00:00.000Z'),
        end: new Date('2026-07-23T18:59:59.999Z'),
      },
      '16',
    );

    expect(trackingQb.andWhere).toHaveBeenCalledWith(
      'LOWER(t.changed_by_role) != :courierRole',
      { courierRole: 'courier' },
    );
    expect(trackingQb.andWhere).toHaveBeenCalledWith(
      '(t.action IS NULL OR t.action NOT IN (:...postSettled))',
      {
        postSettled: ['cancelled_post_received', 'cancelled_post_unreceived'],
      },
    );
  });

  it('scopes courier dashboard totals by assignment date instead of update date', async () => {
    const { analytics, qb } = setup();

    jest
      .spyOn(analytics as any, 'getAllPostsForAnalytics')
      .mockResolvedValue([{ id: 'post-1', courier_id: '77' }]);
    // getCouriersByIds now lives in the injected OrderLookupService mock
    // (returns [] by default), so no local spy is needed.

    await analytics.getCourierStat(
      '77',
      '2026-07-01T00:00:00.000Z',
      '2026-07-31T23:59:59.999Z',
    );

    expect(qb.andWhere).toHaveBeenCalledWith(
      'COALESCE(o.assigned_at, o.createdAt) BETWEEN :start AND :end',
      expect.objectContaining({
        start: expect.any(Date),
        end: expect.any(Date),
      }),
    );
    expect(qb.andWhere).not.toHaveBeenCalledWith(
      'o.updatedAt BETWEEN :start AND :end',
      expect.anything(),
    );
  });

  /**
   * SCALE 1-BOSQICH. Analitika ilgari oynadagi HAR BIR buyurtmani JS
   * xotirasiga yuklardi (`getMany()`): kuniga 2 000 buyurtmada 180 kunlik
   * oyna ~360 ming qator. Endi bazadan bitta yig'indi qatori keladi.
   */
  /**
   * SCALE 1 — O'LCHOV ASOSIDA. `getManyAndCount()` join bo'lganda hisobni
   * `COUNT(DISTINCT order.id)` qilib quradi: 501 000 buyurtmali produksiya
   * bazasida bu **1 222 ms**, join'siz `COUNT(*)` esa **43 ms** (sahifaning
   * o'zi 74 ms). Ya'ni ro'yxat ekranining vaqtining 90% dan ko'pi faqat
   * "jami nechta" raqamiga ketardi.
   */
  describe('ro`yxat sahifalashi', () => {
    it('hisobni join`lardan OLDIN nusxalaydi', async () => {
      const { service, qb } = setup();

      await service.findAll({ page: 1, limit: 10 });

      // Nusxa olingan — ya'ni hisob alohida, join'siz qurilmadan ketadi.
      expect(qb.clone).toHaveBeenCalled();
      // Sahifa va hisob alohida bajariladi; birlashgan variant ishlatilmaydi.
      expect(qb.getMany).toHaveBeenCalled();
      expect(qb.getCount).toHaveBeenCalled();
      expect(qb.getManyAndCount).not.toHaveBeenCalled();
    });

    it('join`lar nusxa olingandan KEYIN qo`shiladi', async () => {
      const { service, qb } = setup();

      await service.findAll({ page: 1, limit: 10 });

      const cloneOrder = qb.clone.mock.invocationCallOrder[0];
      const joinOrders = qb.leftJoinAndSelect.mock.invocationCallOrder;
      // Barcha `leftJoinAndSelect` chaqiruvlari nusxadan keyin bo'lishi shart —
      // aks holda hisob yana join bilan ketadi va tuzatish ma'nosini yo'qotadi.
      for (const call of joinOrders) {
        expect(call).toBeGreaterThan(cloneOrder);
      }
    });
  });

  /**
   * SqVMuhKo. GET /orders sana filtri ilgari UTC kuni edi ('YYYY-MM-DD' — UTC
   * yarim tuni, oxiri server TZ'ida setHours): Toshkentda 00:00-05:00 da
   * yaratilgan buyurtma ro'yxatda oldingi kunga, dashboardda esa to'g'ri
   * kunga tushardi. Endi ikkalasi ham Toshkent kunini ishlatadi.
   */
  describe('sana filtri — Toshkent kuni (SqVMuhKo)', () => {
    const createdAtCalls = (qb: { andWhere: jest.Mock }) =>
      qb.andWhere.mock.calls.filter(
        ([sql]) => typeof sql === 'string' && sql.includes('order.createdAt'),
      );

    it('bir kun — dashboard bilan ayni Toshkent chegaralari (jami soni ham shu oynada)', async () => {
      const { service, qb } = setup();

      await service.findAll({
        start_day: '2026-10-01',
        end_day: '2026-10-01',
        page: 1,
        limit: 10,
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdAt >= :startDate',
        { startDate: new Date('2026-09-30T19:00:00.000Z') },
      );
      expect(qb.andWhere).toHaveBeenCalledWith('order.createdAt <= :endDate', {
        endDate: new Date('2026-10-01T18:59:59.999Z'),
      });
      // Sana sharti hisob nusxasidan OLDIN qo'shiladi — `total` ham shu
      // Toshkent kuni bo'yicha sanaladi.
      const cloneOrder = qb.clone.mock.invocationCallOrder[0];
      const dateCallOrders = qb.andWhere.mock.calls
        .map((call, index) => ({
          call,
          order: qb.andWhere.mock.invocationCallOrder[index],
        }))
        .filter(
          ({ call }) =>
            typeof call[0] === 'string' && call[0].includes('order.createdAt'),
        )
        .map(({ order }) => order);
      expect(dateCallOrders).toHaveLength(2);
      for (const order of dateCallOrders) {
        expect(order).toBeLessThan(cloneOrder);
      }
    });

    it('00:00-05:00 dagi buyurtma ayni kunga tushadi, ertangi tungi buyurtma esa tushmaydi', async () => {
      const { service, qb } = setup();

      await service.findAll({
        start_day: '2026-10-01',
        end_day: '2026-10-01',
        page: 1,
        limit: 10,
      });

      const [startCall, endCall] = createdAtCalls(qb);
      const start = (startCall[1] as { startDate: Date }).startDate.getTime();
      const end = (endCall[1] as { endDate: Date }).endDate.getTime();
      const inside = (value: string) => {
        const time = new Date(value).getTime();
        return time >= start && time <= end;
      };

      expect(inside('2026-10-01T02:30:00+05:00')).toBe(true);
      expect(inside('2026-10-01T06:00:00+05:00')).toBe(true);
      expect(inside('2026-10-02T03:00:00+05:00')).toBe(false);
      // Eski UTC oynasi [2026-10-01T00:00Z, 2026-10-01T23:59:59.999Z] uni
      // 1-oktabrga qo'shib yuborardi.
      expect(new Date('2026-10-02T03:00:00+05:00').getTime()).toBeLessThan(
        new Date('2026-10-01T23:59:59.999Z').getTime(),
      );
    });

    it("to'liq ISO qiymat o'zgarishsiz ishlatiladi (analytics order.find_all yo'li)", async () => {
      const { service, qb } = setup();

      await service.findAll({
        start_day: '2026-09-30T19:00:00.000Z',
        end_day: '2026-10-01T18:59:59.999Z',
        page: 1,
        limit: 10,
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdAt >= :startDate',
        { startDate: new Date('2026-09-30T19:00:00.000Z') },
      );
      expect(qb.andWhere).toHaveBeenCalledWith('order.createdAt <= :endDate', {
        endDate: new Date('2026-10-01T18:59:59.999Z'),
      });
    });

    it('oy va yil chegarasi', async () => {
      const yearEdge = setup();
      await yearEdge.service.findAll({
        start_day: '2026-12-31',
        end_day: '2027-01-01',
        page: 1,
        limit: 10,
      });
      expect(yearEdge.qb.andWhere).toHaveBeenCalledWith(
        'order.createdAt >= :startDate',
        { startDate: new Date('2026-12-30T19:00:00.000Z') },
      );
      expect(yearEdge.qb.andWhere).toHaveBeenCalledWith(
        'order.createdAt <= :endDate',
        { endDate: new Date('2027-01-01T18:59:59.999Z') },
      );

      const monthEnd = setup();
      await monthEnd.service.findAll({
        end_day: '2026-10-31',
        page: 1,
        limit: 10,
      });
      expect(createdAtCalls(monthEnd.qb)).toEqual([
        [
          'order.createdAt <= :endDate',
          { endDate: new Date('2026-10-31T18:59:59.999Z') },
        ],
      ]);
    });

    it('faqat start_day — yuqori chegara qo`yilmaydi', async () => {
      const { service, qb } = setup();

      await service.findAll({ start_day: '2026-10-01', page: 1, limit: 10 });

      expect(createdAtCalls(qb)).toEqual([
        [
          'order.createdAt >= :startDate',
          { startDate: new Date('2026-09-30T19:00:00.000Z') },
        ],
      ]);
    });

    it("yaroqsiz sana — avvalgidek 400, so'rov bazaga ketmaydi", async () => {
      const badStart = setup();
      const startError: unknown = await badStart.service
        .findAll({ start_day: 'abc', page: 1, limit: 10 })
        .catch((error: unknown) => error);
      expect(startError).toBeInstanceOf(RpcException);
      expect((startError as RpcException).getError()).toEqual({
        statusCode: 400,
        message: "start_day noto'g'ri sana formatida",
      });
      expect(badStart.qb.getMany).not.toHaveBeenCalled();

      const badEnd = setup();
      const endError: unknown = await badEnd.service
        .findAll({ end_day: '2026-13-45', page: 1, limit: 10 })
        .catch((error: unknown) => error);
      expect(endError).toBeInstanceOf(RpcException);
      expect((endError as RpcException).getError()).toEqual({
        statusCode: 400,
        message: "end_day noto'g'ri sana formatida",
      });
      expect(badEnd.qb.getMany).not.toHaveBeenCalled();
    });

    it("sana filtrisiz (barcha vaqt) — createdAt sharti yo'q, avvalgidek", async () => {
      const { service, qb } = setup();

      await service.findAll({ page: 1, limit: 10 });

      expect(createdAtCalls(qb)).toEqual([]);
    });

    it('GET /orders/external (`date` → start_day/end_day) ham Toshkent kuni', async () => {
      const { service, qb } = setup();

      await service.findAllExternal({
        start_day: '2026-10-01',
        end_day: '2026-10-01',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdAt >= :startDate',
        { startDate: new Date('2026-09-30T19:00:00.000Z') },
      );
      expect(qb.andWhere).toHaveBeenCalledWith('order.createdAt <= :endDate', {
        endDate: new Date('2026-10-01T18:59:59.999Z'),
      });
    });
  });

  describe('analitika agregatsiyasi bazada', () => {
    it('getOverviewStats buyurtma qatorlarini umuman yuklamaydi', async () => {
      const { analytics, qb } = setup();
      qb.getRawOne.mockResolvedValue({
        sold_count: '120',
        revenue: '54000000',
        profit: '3000000',
      });

      const res: any = await analytics.getOverviewStats(
        '2026-01-01',
        '2026-01-31',
      );

      expect(qb.getMany).not.toHaveBeenCalled();
      expect(res.soldAndPaid).toBe(120);
      expect(res.totalRevenue).toBe(54000000);
      expect(res.profit).toBe(3000000);
    });

    it('foyda daftardagi formuladan (snapshotlardan) olinadi', () => {
      const { analytics } = setup();
      const sql = (analytics.constructor as any).PROFIT_SQL as string;

      // sell_profit = market_tariff − courier_share − branch_share
      expect(sql).toContain('o.market_tariff');
      expect(sql).toContain('o.courier_share');
      expect(sql).toContain('o.branch_share');
    });

    it('daromad bandlari Toshkent kuni bo`yicha kesiladi', () => {
      const { analytics } = setup();
      const daily = (analytics as any).tashkentPeriodKeySql('daily') as string;
      const weekly = (analytics as any).tashkentPeriodKeySql(
        'weekly',
      ) as string;

      // Ilgari kun SERVER vaqtida (UTC) kesilardi, kalit esa Toshkentda
      // formatlanardi — ertalab 05:00 gacha sotilgan buyurtma oldingi kunga
      // tushardi.
      expect(daily).toContain("AT TIME ZONE 'Asia/Tashkent'");
      expect(daily).toContain("date_trunc('day'");
      expect(weekly).toContain("date_trunc('week'");
    });

    it('getRevenueStats bandlarni bazadan oladi', async () => {
      const { analytics, qb } = setup();
      qb.getRawMany.mockResolvedValue([
        { period_key: '2026-01-05', orders_count: '7', revenue: '3500000' },
      ]);

      const res: any = await analytics.getRevenueStats(
        '2026-01-01',
        '2026-01-31',
        'daily',
      );

      expect(qb.getMany).not.toHaveBeenCalled();
      expect(res.summary.totalOrders).toBe(7);
      expect(res.summary.totalRevenue).toBe(3500000);
      const filled = res.data.find((row: any) => row.ordersCount > 0);
      expect(filled.period).toBe('2026-01-05');
    });
  });

  // Audit (unbounded query): getRevenueStats/getMarketStat load individual
  // order rows for the range and aggregate in JS. analyticsDateRange must cap
  // the span so a pathologically-wide range can't pull the whole orders table.
  describe('analytics date-span cap', () => {
    const DAY = 24 * 60 * 60 * 1000;
    // To'liq kalendar yil sig'adi, lekin cheksiz oraliq hanuz kesiladi.
    const MAX_SPAN = 366 * DAY;

    const revenueSpanMs = (qb: any): number => {
      const call = qb.andWhere.mock.calls.find(
        (c: any[]) =>
          typeof c[0] === 'string' && c[0].includes('o.sold_at BETWEEN'),
      );
      expect(call).toBeDefined();
      const { startMs, endMs } = call[1];
      return Number(endMs) - Number(startMs);
    };

    it('clamps a 30-year revenue range to the max span', async () => {
      const { analytics, qb } = setup();
      await analytics.getRevenueStats('2000-01-01', '2030-01-01', 'monthly');
      const span = revenueSpanMs(qb);
      expect(span).toBeLessThanOrEqual(MAX_SPAN);
      // clamped to (approximately) the cap, not something tiny
      expect(span).toBeGreaterThan(MAX_SPAN - 2 * DAY);
    });

    it('leaves a normal 30-day range untouched', async () => {
      const { analytics, qb } = setup();
      await analytics.getRevenueStats('2026-01-01', '2026-01-31', 'daily');
      const span = revenueSpanMs(qb);
      // ~30 days (end is end-of-day, so a touch over 30*DAY) — well under cap
      expect(span).toBeGreaterThan(29 * DAY);
      expect(span).toBeLessThan(32 * DAY);
    });
  });
});
