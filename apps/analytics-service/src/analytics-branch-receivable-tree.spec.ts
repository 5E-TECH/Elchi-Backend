import { AnalyticsServiceService } from './analytics-service.service';

const rmqSendMock = jest.fn();
jest.mock('@app/common', (): Record<string, unknown> => ({
  ...jest.requireActual<Record<string, unknown>>('@app/common'),
  rmqSend: (...args: unknown[]): unknown => rmqSendMock(...args),
}));

/**
 * (2026-12-24) Bosh sahifa «Kassa balansi»: filiallarning HQ'ga qarzi
 * (`branchReceivable`) endi og'ir `branch.find_all` (limit 1000 — xodimlar,
 * hududlar, kuryer balanslari va ichida yana settlement RPC) o'rniga
 * yengil `branch.tree` + finance javobidagi `branches.items` dan.
 * Natija `find_all.olinishi_kerak` bilan bir xil: faol, HQ bo'lmagan filial,
 * `max(amount, 0)`.
 */
const make = () => {
  const svc = new AnalyticsServiceService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  (svc as unknown as { logger: { warn: jest.Mock } }).logger = {
    warn: jest.fn(),
  };
  return svc;
};

const FINANCE = {
  statusCode: 200,
  data: {
    main: { balance: 1_000 },
    markets: { marketPayable: 300, marketsTotalBalans: -300 },
    branches: {
      items: [
        { branch_id: '1', amount: 999 }, // HQ — sanalmaydi
        { branch_id: '2', amount: 500 }, // faol hududiy
        { branch_id: '3', amount: -100 }, // HQ filialga qarzdor — 0
        { branch_id: '4', amount: 700 }, // nofaol — sanalmaydi
        { branch_id: '5', amount: 200 }, // ichki (2 ning bolasi), faol
        { branch_id: '9', amount: 50 }, // daraxtda yo'q (o'chirilgan) — sanalmaydi
      ],
    },
  },
};

const TREE = {
  statusCode: 200,
  message: 'Branch tree',
  data: [
    {
      id: '1',
      type: 'HQ',
      status: 'active',
      children: [
        {
          id: '2',
          type: 'REGIONAL',
          status: 'active',
          children: [
            { id: '5', type: 'PICKUP', status: 'active', children: [] },
          ],
        },
        { id: '3', type: 'REGIONAL', status: 'active', children: [] },
        { id: '4', type: 'HYBRID', status: 'inactive', children: [] },
      ],
    },
  ],
};

type Call = [unknown, { cmd: string }, unknown];
const cmds = () => (rmqSendMock.mock.calls as Call[]).map(([, p]) => p.cmd);

const respond = (overrides: Record<string, unknown> = {}) =>
  rmqSendMock
    .mockReset()
    .mockImplementation((_client: unknown, pattern: { cmd: string }) => {
      if (pattern.cmd in overrides) {
        const value = overrides[pattern.cmd];
        return value instanceof Error
          ? Promise.reject(value)
          : Promise.resolve(value);
      }
      const responses: Record<string, unknown> = {
        'order.analytics.revenue': {
          data: [{ period: '2026-12-24', revenue: 0, ordersCount: 0 }],
          summary: { totalRevenue: 0 },
        },
        'finance.cashbox.financial_balance': FINANCE,
        'branch.tree': TREE,
      };
      return Promise.resolve(responses[pattern.cmd] ?? null);
    });

const SA = { id: '1', roles: ['superadmin'] };

describe('analytics — filiallar qarzi yengil daraxtdan', () => {
  it('⭐ /analytics/revenue: branch.find_all chaqirilmaydi, qarz = faol hududiy filiallar max(amount, 0)', async () => {
    respond();
    const res = (await make().getRevenueStats(SA, {
      startDate: '2026-12-24',
      endDate: '2026-12-24',
    })) as {
      data: {
        finance: {
          currentSituation: number;
          branches: { branchReceivable: number };
          couriers: { couriersTotalBalanse: number };
        };
        failed_parts?: string[];
      };
    };

    expect(cmds()).not.toContain('branch.find_all');
    expect(cmds().filter((c) => c === 'branch.tree')).toHaveLength(1);
    // 500 (id 2) + 200 (id 5). HQ (1), manfiy (3), nofaol (4), daraxtda yo'q (9) — kirmaydi.
    expect(res.data.finance.branches.branchReceivable).toBe(700);
    expect(res.data.finance.couriers.couriersTotalBalanse).toBe(700);
    // main 1000 + 700 − marketga 300.
    expect(res.data.finance.currentSituation).toBe(1_400);
    expect(res.data.failed_parts ?? []).not.toContain('branches');
  });

  it('daraxt olinmasa — qarz 0 va `branches` failed_parts da (eski find_all xatosi bilan bir xil)', async () => {
    respond({ 'branch.tree': new Error('timeout') });
    const res = (await make().getRevenueStats(SA, {
      startDate: '2026-12-24',
      endDate: '2026-12-24',
    })) as {
      data: {
        finance: { branches: { branchReceivable: number } };
        failed_parts?: string[];
      };
    };
    expect(res.data.finance.branches.branchReceivable).toBe(0);
    expect(res.data.failed_parts).toContain('branches');
  });

  it('/analytics/finance-report ham xuddi shu hisob bilan (find_all yo`q)', async () => {
    respond();
    const res = (await make().getFinanceReport(SA, {
      startDate: '2026-12-01',
      endDate: '2026-12-24',
    })) as {
      data: {
        balances: {
          currentSituation: number;
          branches: { branchReceivable: number };
        };
      };
    };
    expect(cmds()).not.toContain('branch.find_all');
    expect(res.data.balances.branches.branchReceivable).toBe(700);
    expect(res.data.balances.currentSituation).toBe(1_400);
  });
});
