import { BranchType } from '@app/common';
import { OrderAnalyticsService } from './order-analytics.service';

const rmqSendMock = jest.fn();
jest.mock('@app/common', (): Record<string, unknown> => ({
  ...jest.requireActual<Record<string, unknown>>('@app/common'),
  rmqSend: (...args: unknown[]): unknown => rmqSendMock(...args),
}));

/**
 * (2026-12-24) «Top filiallar» bosh sahifa birinchi ochilganda «Ma'lumotni
 * yuklab bo'lmadi»: `getTopBranches` har filial uchun alohida
 * `branch.find_by_id` (branch-service'da 4 SQL + 2 logistics RPC) yuborardi.
 * Endi nomi/turi BITTA yengil `branch.tree` dan.
 */
describe('top_branches — filial nomlari bitta branch.tree dan', () => {
  const qb: Record<string, jest.Mock> = {};
  for (const method of [
    'where',
    'andWhere',
    'select',
    'addSelect',
    'setParameter',
    'groupBy',
  ]) {
    qb[method] = jest.fn(() => qb);
  }
  qb.getRawMany = jest.fn();
  const branchClient = { name: 'BRANCH' };
  const service = new OrderAnalyticsService(
    { createQueryBuilder: () => qb } as never,
    {} as never,
    {} as never,
    {} as never,
    branchClient as never,
    {} as never,
    {} as never,
  );

  const TREE = {
    statusCode: 200,
    data: [
      {
        id: '1',
        name: 'Toshkent HQ',
        code: 'HQ-TSHKNT',
        type: BranchType.HQ,
        children: [
          {
            id: '3',
            name: 'Samarqand filiali',
            code: 'SMQ',
            type: 'REGIONAL',
            children: [
              {
                id: '8',
                name: 'Urgut',
                code: 'URG',
                type: 'PICKUP',
                children: [],
              },
            ],
          },
          { id: '4', name: 'Andijon', code: 'AND', type: 'REGIONAL' },
        ],
      },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    rmqSendMock.mockReset();
  });

  it('⭐ 3 filial — 1 ta branch.tree, 0 ta branch.find_by_id; HQ chiqarilgan, ichki filial nomi bor', async () => {
    rmqSendMock.mockResolvedValue(TREE);
    qb.getRawMany.mockResolvedValue([
      { branch_id: '1', total_orders: '40', successful_orders: '40' },
      { branch_id: '3', total_orders: '10', successful_orders: '8' },
      { branch_id: '8', total_orders: '6', successful_orders: '3' },
    ]);

    const result = (await service.getTopBranches(
      10,
      undefined,
      '2026-12-01',
      '2026-12-24',
      1,
      true,
    )) as { items: Array<{ branch_id: string; name?: string }> };

    const cmds = (
      rmqSendMock.mock.calls as Array<[unknown, { cmd: string }]>
    ).map(([, pattern]) => pattern.cmd);
    expect(cmds).toEqual(['branch.tree']);
    expect(rmqSendMock.mock.calls[0][0]).toBe(branchClient);
    expect(result.items.map((row) => row.branch_id)).toEqual(['3', '8']);
    expect(JSON.stringify(result.items)).toContain('Urgut');
  });

  it('daraxt olinmasa — reyting yiqilmaydi (nomlar yo`q, eski find_by_id xatosi bilan bir xil)', async () => {
    rmqSendMock.mockRejectedValue(new Error('timeout'));
    qb.getRawMany.mockResolvedValue([
      { branch_id: '3', total_orders: '10', successful_orders: '8' },
    ]);
    const result = (await service.getTopBranches(
      10,
      undefined,
      '2026-12-01',
      '2026-12-24',
      1,
      true,
    )) as { items: Array<{ branch_id: string }> };
    expect(result.items.map((row) => row.branch_id)).toEqual(['3']);
  });
});
