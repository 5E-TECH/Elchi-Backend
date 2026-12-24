import { AnalyticsServiceService } from './analytics-service.service';

const rmqSendMock = jest.fn();

jest.mock('@app/common', () => ({
  // Real Tashkent day helpers (SqVMuhKo): the service imports them from the
  // barrel, and dashboard ranges must be computed by the actual code.
  ...jest.requireActual('@app/common/time/tashkent-time'),
  // xhiXv3w3 — ish kuni helperlari (servis barrel'dan oladi).
  ...jest.requireActual('@app/common/time/business-day'),
  Order_status: {
    NEW: 'new',
    RECEIVED: 'received',
    ON_THE_ROAD: 'on_the_road',
    SOLD: 'sold',
    PAID: 'paid',
    PARTLY_PAID: 'partly_paid',
    CANCELLED: 'cancelled',
    CANCELLED_SENT: 'cancelled_sent',
    CLOSED: 'closed',
  },
  Roles: {
    SUPERADMIN: 'superadmin',
    ADMIN: 'admin',
    COURIER: 'courier',
    MARKET: 'market',
    MARKET_OPERATOR: 'market_operator',
    BRANCH: 'branch',
    MANAGER: 'manager',
    OPERATOR: 'operator',
    REGISTRATOR: 'registrator',
  },
  rmqSend: (...args: any[]) => rmqSendMock(...args),
}));

describe('AnalyticsServiceService', () => {
  let service: AnalyticsServiceService;

  beforeEach(() => {
    rmqSendMock.mockReset();
    service = new AnalyticsServiceService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('getDashboard returns courier-specific payload for courier role', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) =>
      Promise.resolve(
        pattern?.cmd === 'order.analytics.courier_stat'
          ? {
              data: {
                totalOrders: 7,
                soldOrders: 0,
                canceledOrders: 2,
                successRate: 0,
              },
            }
          : { data: { items: [], min_orders: 1, filtered_out: 0 } },
      ),
    );

    const res = await service.getDashboard(
      { id: 'u1', roles: ['courier'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.myStat).toEqual({
      totalOrders: 7,
      soldOrders: 0,
      canceledOrders: 2,
      successRate: 0,
    });
    expect(res.data.couriers).toEqual([
      {
        courier: { id: 'u1' },
        totalOrders: 7,
        soldOrders: 0,
        canceledOrders: 2,
        successRate: 0,
      },
    ]);
    expect(res.data.topCouriers).toEqual([]);
    // Kompaniya bo'yicha kuryer statistikasi (pul maydonlari bilan) kuryerga
    // so'ralmaydi; reyting esa (5tUEVG1B) pulsiz `top_couriers` dan.
    expect(
      rmqSendMock.mock.calls.some(
        ([, pattern]) => pattern?.cmd === 'order.analytics.courier_stats',
      ),
    ).toBe(false);
    expect(
      rmqSendMock.mock.calls.some(
        ([, pattern]) => pattern?.cmd === 'order.analytics.top_couriers',
      ),
    ).toBe(true);
  });

  it('getDashboard returns market-specific payload for market role', async () => {
    rmqSendMock
      .mockResolvedValueOnce({ data: { sold: 2 } })
      .mockResolvedValueOnce({ data: [{ id: 'm1' }] })
      .mockResolvedValueOnce({ data: [{ id: 'tm1' }] })
      .mockResolvedValueOnce({ data: [{ id: 'op1' }] });

    const res = await service.getDashboard(
      { id: 'm1', roles: ['market'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.myStat).toEqual({ sold: 2 });
    expect(res.data.topOperators).toEqual([{ id: 'op1' }]);
  });

  it('getDashboard general branch returns pcs-compatible payload', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) => {
      const cmd = pattern?.cmd;
      if (cmd === 'order.analytics.overview')
        return Promise.resolve({ data: { acceptedCount: 1 } });
      if (cmd === 'order.analytics.market_stats')
        return Promise.resolve({ data: [] });
      if (cmd === 'order.analytics.courier_stats')
        return Promise.resolve({ data: [] });
      if (cmd === 'order.analytics.top_markets')
        return Promise.resolve({ data: [] });
      if (cmd === 'order.analytics.top_couriers')
        return Promise.resolve({ data: [] });
      return Promise.resolve({ data: {} });
    });

    const res = await service.getDashboard(
      { id: 'admin', roles: ['superadmin'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.orders).toEqual({ acceptedCount: 1 });
    expect(res.data).not.toHaveProperty('activeCouriers');
    expect(res.data).not.toHaveProperty('newUsersCount');
  });

  it('getDashboard includes market and courier slices for all-time', async () => {
    rmqSendMock.mockResolvedValue({
      data: { acceptedCount: 100, soldAndPaid: 70, totalRevenue: 5000 },
    });

    const res = await service.getDashboard(
      { id: 'admin', roles: ['superadmin'] },
      { all: true },
    );

    expect(res.data.orders).toEqual({
      acceptedCount: 100,
      soldAndPaid: 70,
      totalRevenue: 5000,
    });
    expect(
      rmqSendMock.mock.calls.some(
        ([, pattern]) => pattern?.cmd === 'order.analytics.overview',
      ),
    ).toBe(true);
    expect(
      rmqSendMock.mock.calls.some(
        ([, pattern]) => pattern?.cmd === 'order.analytics.market_stats',
      ),
    ).toBe(true);
    expect(
      rmqSendMock.mock.calls.some(
        ([, pattern]) => pattern?.cmd === 'order.analytics.courier_stats',
      ),
    ).toBe(true);
  });

  it('removes all financial totals from registrator all-time dashboard', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) =>
      Promise.resolve(
        // 2026-11-04: dashboard filiali bazadan (branch.user.find_by_user).
        pattern?.cmd === 'branch.user.find_by_user'
          ? { data: { branch_id: '16' } }
          : {
              data: {
                acceptedCount: 100,
                soldAndPaid: 70,
                profit: 1200,
                totalRevenue: 5000,
                total_revenue: 5000,
              },
            },
      ),
    );

    const res = await service.getDashboard(
      { id: 'registrator-1', roles: ['registrator'], branch_id: '16' },
      { all: true },
    );

    expect(res.data.orders).toEqual({
      acceptedCount: 100,
      soldAndPaid: 70,
    });
  });

  it.each([
    ['today', '2026-06-10T19:00:00.000Z'],
    ['week', '2026-06-07T19:00:00.000Z'],
    ['month', '2026-05-31T19:00:00.000Z'],
  ])(
    'getDashboard resolves %s in Tashkent time',
    async (period, expectedStart) => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T10:00:00.000Z'));
      rmqSendMock.mockResolvedValue({ data: [] });

      await service.getDashboard(
        { id: 'admin', roles: ['superadmin'] },
        { period },
      );

      const overviewCall = rmqSendMock.mock.calls.find(
        ([, pattern]) => pattern?.cmd === 'order.analytics.overview',
      );
      expect(overviewCall?.[2]).toEqual({
        startDate: expectedStart,
        endDate: '2026-06-11T18:59:59.999Z',
      });
    },
  );

  // 2026-11-04: filial JWT `branch_id` dan EMAS, bazadan (branch_users) —
  // token eski filial (9) bilan berilgan, menejer hozir filial 16 da.
  it('uses DB branch assignment (not stale JWT branch_id) for manager branch dashboard', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-11T10:00:00.000Z'));
    const scopedCommands = new Set([
      'order.analytics.overview',
      'order.analytics.market_stats',
      'order.analytics.courier_stats',
      'order.analytics.top_markets',
      'order.analytics.top_couriers',
    ]);
    rmqSendMock.mockImplementation(
      (_client: any, pattern: any, payload: any) => {
        if (scopedCommands.has(pattern?.cmd)) {
          expect(payload.branch_id).toBe('16');
        }
        if (pattern?.cmd === 'branch.dashboard') {
          expect(payload.id).toBe('16');
          expect(payload.filter).toEqual(
            expect.objectContaining({
              period: 'today',
              startDate: '2026-06-10T19:00:00.000Z',
              endDate: '2026-06-11T18:59:59.999Z',
            }),
          );
          return Promise.resolve({ data: { branchId: '16' } });
        }
        if (pattern?.cmd === 'branch.user.find_by_user') {
          expect(payload.user_id).toBe('2');
          return Promise.resolve({ data: { branch_id: '16' } });
        }
        return Promise.resolve({ data: [] });
      },
    );

    const res = await service.getDashboard(
      { id: '2', roles: ['manager'], branch_id: '9' },
      { period: 'today' },
    );

    expect(res.data.branchDashboard).toEqual({ branchId: '16' });
    expect(
      rmqSendMock.mock.calls.filter(
        ([, pattern]) => pattern?.cmd === 'branch.user.find_by_user',
      ),
    ).toHaveLength(1);
  });

  it('keeps manager branch dashboard on all-time filter', async () => {
    rmqSendMock.mockImplementation(
      (_client: any, pattern: any, payload: any) => {
        if (pattern?.cmd === 'branch.dashboard') {
          expect(payload.id).toBe('16');
          expect(payload.filter).toEqual(
            expect.objectContaining({ all: true }),
          );
          return Promise.resolve({ data: { branchId: '16', all: true } });
        }
        if (pattern?.cmd === 'branch.user.find_by_user') {
          return Promise.resolve({ data: { branch_id: '16' } });
        }
        return Promise.resolve({ data: [] });
      },
    );

    const res = await service.getDashboard(
      { id: '2', roles: ['manager'], branch_id: '16' },
      { all: true },
    );

    expect(res.data.branchDashboard).toEqual({ branchId: '16', all: true });
  });

  it('getRevenueStats defaults invalid period to daily', async () => {
    rmqSendMock.mockImplementation(
      (_client: any, pattern: any, payload: any) => {
        if (pattern.cmd === 'order.analytics.revenue') {
          expect(payload.period).toBe('daily');
          return Promise.resolve({
            data: {
              data: [{ label: 'D1', revenue: 100 }],
              summary: { totalRevenue: 100 },
            },
          });
        }
        return Promise.resolve({ data: { balance: 1 } });
      },
    );

    const res = await service.getRevenueStats({ id: 'a', roles: ['admin'] }, {
      period: 'bad',
    } as any);

    expect(res.statusCode).toBe(200);
    expect(res.data.chart.labels).toEqual(['D1']);
  });

  it('getRevenueStats builds empty chart when revenue data is empty', async () => {
    rmqSendMock
      .mockResolvedValueOnce({ data: { data: [] } })
      .mockResolvedValueOnce({ data: { any: 1 } })
      .mockResolvedValueOnce({ data: { items: [] } });

    const res = await service.getRevenueStats(
      { id: 'a', roles: ['admin'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.chart.labels).toEqual([]);
    expect(res.data.chart.values).toEqual([]);
  });

  it('getKpiStats calculates KPI metrics', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) => {
      if (pattern.cmd === 'order.analytics.overview') {
        return Promise.resolve({
          data: { acceptedCount: 10, soldAndPaid: 5, cancelled: 2 },
        });
      }
      if (pattern.cmd === 'order.analytics.revenue') {
        return Promise.resolve({
          data: { summary: { totalRevenue: 1000 }, data: [] },
        });
      }
      if (pattern.cmd === 'order.analytics.courier_stats') {
        return Promise.resolve({
          data: [{ totalOrders: 4 }, { totalOrders: 6 }],
        });
      }
      if (pattern.cmd === 'order.analytics.top_markets') {
        return Promise.resolve({ data: [{ id: 'm1' }] });
      }
      if (pattern.cmd === 'order.find_all') {
        return Promise.resolve({ data: [], total: 0, page: 1, limit: 200 });
      }
      return Promise.resolve({ data: {} });
    });

    const res = await service.getKpiStats(
      { id: 'a', roles: ['admin'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.averageOrderValue).toBe(200);
    // (2026-12-24, ega) bekor ÷ (sotilgan + bekor) = 2 ÷ (5 + 2).
    expect(res.data.cancellationRate).toBe(28.57);
    expect(res.data.courierEfficiency).toBe(5);
  });

  describe('bekor qilish darajasi (2026-12-24, ega «Davrda nima bo`ldi»)', () => {
    it.each([
      // [sotilgan, bekor, kutilgan %]
      [2, 154, 98.72], // staging «Bugun»: bekor qabuldan ko'p — 100% dan oshmaydi
      [0, 3, 100],
      [5, 0, 0],
      [0, 0, 0],
      [-1, Number.NaN, 0],
    ])('sotilgan %p, bekor %p → %p%%', (sold, cancelled, expected) => {
      expect(AnalyticsServiceService.cancellationRateOf(sold, cancelled)).toBe(
        expected,
      );
    });

    it('⭐ KPI: bekor qabuldan ko`p bo`lsa ham daraja 0–100 (eski formula 3 080% berardi)', async () => {
      rmqSendMock.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'order.analytics.overview') {
          return Promise.resolve({
            data: { acceptedCount: 5, soldAndPaid: 0, cancelled: 154 },
          });
        }
        if (pattern.cmd === 'order.analytics.trend') {
          return Promise.resolve({
            previous: {
              from: '2026-12-22T19:00:00.000Z',
              to: '2026-12-23T18:59:59.999Z',
              acceptedCount: 5,
              soldAndPaid: 0,
              cancelled: 154,
            },
            series: [],
          });
        }
        return Promise.resolve({ data: {} });
      });

      const res = await service.getKpiStats(
        { id: 'a', roles: ['superadmin'] },
        { startDate: '2026-12-24', endDate: '2026-12-24' } as any,
      );

      expect(res.data.cancellationRate).toBe(100);
      expect(res.data.previous?.cancellationRate).toBe(100);
      expect(res.data.cancellationRate).toBeLessThanOrEqual(100);
    });
  });

  describe('revenue javobi shakli (faAfgvW1, tVAWnl9O)', () => {
    // order-service HAQIQATDA shunday qaytaradi: successRes o'ramisiz.
    const rawRevenue = {
      data: [
        {
          period: '2026-09-01',
          label: '2026-09-01',
          ordersCount: 1,
          revenue: 100,
        },
        {
          period: '2026-09-02',
          label: '2026-09-02',
          ordersCount: 2,
          revenue: 250,
        },
      ],
      summary: { totalRevenue: 350, totalOrders: 3, avgRevenue: 175 },
    };

    it('⭐ /analytics/revenue: data massiv, raqamli kalit yo`q, summary bor, chart = summary', async () => {
      rmqSendMock.mockImplementation((_c: any, pattern: any) =>
        Promise.resolve(
          pattern.cmd === 'order.analytics.revenue' ? rawRevenue : { data: {} },
        ),
      );

      const res: any = await service.getRevenueStats(
        { id: 'a', roles: ['admin'] },
        { period: 'daily' } as any,
      );

      expect(Array.isArray(res.data.data)).toBe(true);
      expect(Object.keys(res.data).some((k) => /^\d+$/.test(k))).toBe(false);
      expect(res.data.summary).toEqual(rawRevenue.summary);
      expect(res.data.chart.labels).toHaveLength(res.data.data.length);
      const chartSum = res.data.chart.values.reduce(
        (s: number, v: number) => s + v,
        0,
      );
      expect(chartSum).toBe(res.data.summary.totalRevenue);
    });

    const kpiWith = (overview: any, revenue: any) =>
      rmqSendMock.mockImplementation((_c: any, pattern: any) => {
        if (pattern.cmd === 'order.analytics.overview')
          return Promise.resolve(overview);
        if (pattern.cmd === 'order.analytics.revenue')
          return Promise.resolve(revenue);
        if (pattern.cmd === 'order.find_all') {
          return Promise.resolve({ data: [], total: 0, page: 1, limit: 200 });
        }
        return Promise.resolve({ data: [] });
      });

    it('⭐ KPI: xom {data,summary} — averageOrderValue 0 EMAS (summary zaxira)', async () => {
      kpiWith(
        { data: { acceptedCount: 10, soldAndPaid: 5, cancelled: 1 } },
        rawRevenue,
      );
      const res: any = await service.getKpiStats(
        { id: 'a', roles: ['admin'] },
        {} as any,
      );
      expect(res.data.averageOrderValue).toBe(70); // 350 / 5
    });

    it('⭐ KPI: overview.totalRevenue / soldAndPaid — dashboard bilan bir xil (166 840 000 / 41)', async () => {
      kpiWith(
        {
          data: {
            acceptedCount: 59,
            soldAndPaid: 41,
            cancelled: 18,
            totalRevenue: 166840000,
          },
        },
        rawRevenue.data, // eski klient: massiv
      );
      const res: any = await service.getKpiStats(
        { id: 'a', roles: ['admin'] },
        {} as any,
      );
      expect(
        Math.abs(res.data.averageOrderValue - 166840000 / 41),
      ).toBeLessThanOrEqual(1);
    });

    it('KPI: ma`lumot yo`q — 0, yiqilmaydi', async () => {
      kpiWith({ data: { acceptedCount: 0, soldAndPaid: 0 } }, null);
      const res: any = await service.getKpiStats(
        { id: 'a', roles: ['admin'] },
        {} as any,
      );
      expect(res.data.averageOrderValue).toBe(0);
    });
  });

  it('getKpiStats groups long all-time ranges yearly', async () => {
    rmqSendMock.mockResolvedValue({ data: [] });

    await service.getKpiStats({ id: 'a', roles: ['admin'] }, {
      startDate: '1970-01-01',
      endDate: '2026-06-20',
    } as any);

    expect(rmqSendMock).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: 'order.analytics.revenue' },
      expect.objectContaining({ period: 'yearly' }),
      { timeoutMs: 2500, retries: 0, deadlineMs: 2500 },
    );
  });

  it('getOrderReport returns status distribution object', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) => {
      if (pattern.cmd === 'order.analytics.overview')
        return Promise.resolve({ data: { acceptedCount: 1 } });
      if (pattern.cmd === 'order.analytics.top_markets')
        return Promise.resolve({ data: [] });
      if (pattern.cmd === 'order.find_all')
        return Promise.resolve({ data: [], total: 0, page: 1, limit: 200 });
      return Promise.resolve({ data: {} });
    });

    const res = await service.getOrderReport(
      { id: 'a', roles: ['admin'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.statusDistribution).toHaveProperty('new');
    expect(res.data.statusDistribution).toHaveProperty('sold');
  });

  it('getFinanceReport calculates net from histories', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) => {
      if (pattern.cmd === 'finance.cashbox.all_info') {
        return Promise.resolve({
          data: {
            allCashboxHistories: [
              {
                operation_type: 'income',
                amount: 300,
                createdAt: new Date().toISOString(),
              },
              {
                operation_type: 'expense',
                amount: 100,
                createdAt: new Date().toISOString(),
              },
            ],
          },
        });
      }
      if (pattern.cmd === 'finance.cashbox.financial_balance') {
        return Promise.resolve({
          data: {
            markets: { marketsTotalBalans: 11 },
            couriers: { couriersTotalBalanse: 7 },
          },
        });
      }
      return Promise.resolve({ data: {} });
    });

    const res = await service.getFinanceReport(
      { id: 'a', roles: ['admin'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.totalIncome).toBe(300);
    expect(res.data.totalOutcome).toBe(100);
    expect(res.data.net).toBe(200);
  });

  // Audit 2026-06-07: financial reports must reject non-admin roles (P0 leak fix).
  it.each([
    ['getFinanceReport'],
    ['getRevenueStats'],
    ['getKpiStats'],
    ['getOrderReport'],
  ])('%s forbids a non-admin requester (403)', async (method) => {
    const courier = { id: 'c1', roles: ['courier'] };

    await (service as any)
      [method](courier, {})
      .then(() => {
        throw new Error('expected 403');
      })

      .catch((e: any) => {
        expect(e?.getError?.()?.statusCode).toBe(403);
      });
    expect(rmqSendMock).not.toHaveBeenCalled();
  });

  it('financial reports allow an admin requester (no 403)', async () => {
    rmqSendMock.mockResolvedValue({ data: {} });
    const admin = { id: 'a', roles: ['admin'] };

    const res = await service.getFinanceReport(admin as any, {} as any);
    expect(res.statusCode).toBe(200);
  });

  it('getCourierReport filters only requester courier data', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) => {
      if (pattern.cmd === 'order.analytics.courier_stats') {
        return Promise.resolve({
          data: [
            {
              courier: { id: 'c1' },
              soldOrders: 2,
              totalOrders: 3,
              successRate: 66,
            },
          ],
        });
      }
      if (pattern.cmd === 'order.analytics.top_couriers') {
        return Promise.resolve({ data: [] });
      }
      if (pattern.cmd === 'order.analytics.courier_stat') {
        return Promise.resolve({ data: { profit: 500, canceledOrders: 1 } });
      }
      return Promise.resolve({ data: {} });
    });

    const res = await service.getCourierReport(
      { id: 'c1', roles: ['courier'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.items).toHaveLength(1);
    expect(res.data.items[0].courier.id).toBe('c1');
  });

  it('getCourierReport returns all items for non-courier requester', async () => {
    rmqSendMock.mockImplementation((_client: any, pattern: any) => {
      if (pattern.cmd === 'order.analytics.courier_stats') {
        return Promise.resolve({
          data: [
            {
              courier: { id: 'c1' },
              soldOrders: 2,
              totalOrders: 3,
              successRate: 66,
            },
          ],
        });
      }
      if (pattern.cmd === 'order.analytics.top_couriers') {
        return Promise.resolve({ data: [] });
      }
      if (pattern.cmd === 'order.analytics.courier_stat') {
        return Promise.resolve({ data: { profit: 500, canceledOrders: 1 } });
      }
      return Promise.resolve({ data: {} });
    });

    const res = await service.getCourierReport(
      { id: 'admin', roles: ['superadmin'] },
      {} as any,
    );

    expect(res.statusCode).toBe(200);
    expect(res.data.items.length).toBeGreaterThan(0);
  });

  // SqVMuhKo: the dashboard now reads its Tashkent day bounds from the shared
  // libs/common helper. Its output must stay exactly what it was.
  describe('Tashkent day bounds (SqVMuhKo)', () => {
    const superadmin = { id: 'admin', roles: ['superadmin'] };
    const overviewPayload = (): unknown =>
      (
        rmqSendMock.mock.calls as Array<
          [unknown, { cmd?: string } | undefined, unknown]
        >
      ).find(([, pattern]) => pattern?.cmd === 'order.analytics.overview')?.[2];

    it('sends the same single-day bounds that GET /orders now uses', async () => {
      rmqSendMock.mockResolvedValue({ data: [] });

      await service.getDashboard(superadmin, {
        startDate: '2026-10-01',
        endDate: '2026-10-01',
      });

      expect(overviewPayload()).toEqual({
        startDate: '2026-09-30T19:00:00.000Z',
        endDate: '2026-10-01T18:59:59.999Z',
      });
    });

    it('keeps the all-time range unchanged', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-01T10:00:00.000Z'));
      rmqSendMock.mockResolvedValue({ data: [] });

      await service.getDashboard(superadmin, { all: true });

      expect(overviewPayload()).toEqual({
        startDate: '1969-12-31T19:00:00.000Z',
        endDate: '2026-10-01T10:00:00.000Z',
        all: true,
      });
    });

    it.each([
      [
        'today',
        '2026-09-30T21:30:00.000Z',
        '2026-09-30T19:00:00.000Z',
        '2026-10-01T18:59:59.999Z',
      ],
      [
        'week',
        '2026-10-04T20:00:00.000Z',
        '2026-10-04T19:00:00.000Z',
        '2026-10-05T18:59:59.999Z',
      ],
      [
        'month',
        '2026-10-31T19:30:00.000Z',
        '2026-10-31T19:00:00.000Z',
        '2026-11-01T18:59:59.999Z',
      ],
    ])(
      'resolves %s at the 00:00-05:00 Tashkent edge (now %s)',
      async (period, now, expectedStart, expectedEnd) => {
        jest.useFakeTimers().setSystemTime(new Date(now));
        rmqSendMock.mockResolvedValue({ data: [] });

        await service.getDashboard(superadmin, { period });

        expect(overviewPayload()).toEqual({
          startDate: expectedStart,
          endDate: expectedEnd,
        });
      },
    );

    // Parity pins: the expected ranges were produced by the pre-SqVMuhKo
    // analytics code (garbage falls back to today, ISO passes through,
    // '2026-13-45' rolls over), so none of them may move.
    it.each([
      [
        { startDate: 'abc', endDate: '2026-10-01' },
        '2026-09-30T19:00:00.000Z',
        '2026-10-01T18:59:59.999Z',
      ],
      [
        {
          startDate: '2026-10-01T03:00:00.000Z',
          endDate: '2026-10-01T04:00:00.000Z',
        },
        '2026-10-01T03:00:00.000Z',
        '2026-10-01T04:00:00.000Z',
      ],
      [
        { startDate: '2026-10-01', endDate: '2026-10-02T04:00:00+05:00' },
        '2026-09-30T19:00:00.000Z',
        '2026-10-01T23:00:00.000Z',
      ],
      [
        { startDate: '2026-13-45', endDate: '2026-13-45' },
        '2027-02-13T19:00:00.000Z',
        '2027-02-14T18:59:59.999Z',
      ],
      [
        { startDate: ' 2026-09-30 ', endDate: '2026-10-01' },
        '2026-09-29T19:00:00.000Z',
        '2026-10-01T18:59:59.999Z',
      ],
      [
        { startDate: '2026-10-01' },
        '2026-09-30T19:00:00.000Z',
        '2026-10-01T18:59:59.999Z',
      ],
      [
        { period: 'WEEK' },
        '2026-09-27T19:00:00.000Z',
        '2026-10-01T18:59:59.999Z',
      ],
      [
        { period: 'bogus' },
        '2026-09-30T19:00:00.000Z',
        '2026-10-01T18:59:59.999Z',
      ],
    ])(
      'keeps the legacy range for %j',
      async (filter, expectedStart, expectedEnd) => {
        jest
          .useFakeTimers()
          .setSystemTime(new Date('2026-10-01T10:00:00.000Z'));
        rmqSendMock.mockResolvedValue({ data: [] });

        await service.getDashboard(superadmin, filter);

        expect(overviewPayload()).toEqual({
          startDate: expectedStart,
          endDate: expectedEnd,
        });
      },
    );
  });
});
