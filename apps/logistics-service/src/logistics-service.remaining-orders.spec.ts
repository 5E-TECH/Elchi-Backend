import { of, throwError, type Observable } from 'rxjs';
import { Post_status } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';

/**
 * Yo'ldagi pochta kartasidagi qoldiq (2026-12-20). `order_quantity` —
 * jo'natilgandagi jami; filial 26 tadan 15 tasini olgach ham karta «26 ta»
 * ko'rsatardi. Endi SENT pochtada `remaining_count` / `remaining_total_price`.
 */
type Row = Record<string, any>;

const build = (posts: Row[], totals: () => Observable<unknown>) => {
  const totalsQb: Row = {
    getRawOne: jest.fn(() =>
      Promise.resolve({ orders_total: '0', amount_total: '0' }),
    ),
  };
  for (const key of ['setFindOptions', 'select', 'addSelect']) {
    totalsQb[key] = jest.fn(() => totalsQb);
  }
  const orderClient = {
    send: jest.fn((pattern: { cmd: string }) =>
      pattern.cmd === 'order.post_totals' ? totals() : of({ data: [] }),
    ),
  };
  const service = new LogisticsServiceService(
    {
      find: jest.fn(() => Promise.resolve(posts)),
      findAndCount: jest.fn(() => Promise.resolve([posts, posts.length])),
      createQueryBuilder: jest.fn(() => totalsQb),
    } as any,
    {} as any,
    {} as any,
    orderClient as any,
    { send: jest.fn(() => of({ data: null })) } as any,
    { send: jest.fn(() => of({ data: [] })) } as any,
    { send: jest.fn(() => of({})) } as any,
    { log: jest.fn() } as any,
  );
  jest.spyOn(service as any, 'resolveScopedBranchId').mockResolvedValue('50');
  jest
    .spyOn(service as any, 'repairSentPostBranchAssignments')
    .mockResolvedValue(undefined);
  const totalsCalls = () =>
    orderClient.send.mock.calls.filter(
      ([pattern]) => pattern.cmd === 'order.post_totals',
    );
  return { service, totalsCalls };
};

const MANAGER = { id: '10', roles: ['manager'] };
const post = (id: string, status: Post_status, order_quantity = 26): Row => ({
  id,
  status,
  courier_id: '0',
  branch_id: '50',
  order_quantity,
  post_total_price: 1_300_000,
});
const pick = (row: Row) => [
  row.id,
  row.order_quantity,
  row.remaining_count,
  row.remaining_total_price,
];

describe("yo'ldagi pochtadagi qoldiq", () => {
  it("⭐ GET /post: SENT — yo'lda qolgani, qabul qilingani — null; bitta so'rov", async () => {
    const { service, totalsCalls } = build(
      [
        post('257', Post_status.SENT),
        post('258', Post_status.SENT, 3),
        post('240', Post_status.RECEIVED),
      ],
      () => of({ data: [{ post_id: '257', count: 11, total: 550_000 }] }),
    );

    const res: any = await service.findAllPosts(1, 10, {}, MANAGER);

    expect(res.data.data.map(pick)).toEqual([
      ['257', 26, 11, 550_000],
      // Yo'lda hech narsa qolmagan — 0 (jami son emas).
      ['258', 3, 0, 0],
      ['240', 26, null, null],
    ]);
    expect(totalsCalls()).toEqual([
      [
        { cmd: 'order.post_totals' },
        { kind: 'on_the_road', post_ids: ['257', '258'] },
      ],
    ]);
  });

  it("SENT pochta yo'q — order-service so'ralmaydi", async () => {
    const { service, totalsCalls } = build(
      [post('240', Post_status.RECEIVED)],
      () => of({ data: [] }),
    );
    await service.findAllPosts(1, 10, {}, MANAGER);
    expect(totalsCalls()).toEqual([]);
  });

  it("kuryer ro'yxati (post/on-the-road) ham qoldiqni beradi", async () => {
    const { service } = build([post('31', Post_status.SENT, 10)], () =>
      of({ data: [{ post_id: '31', count: 4, total: 200_000 }] }),
    );
    const res: any = await service.onTheRoadPosts({
      id: '319',
      roles: ['courier'],
    });
    expect(res.data.map(pick)).toEqual([['31', 10, 4, 200_000]]);
  });

  it("order-service javob bermasa ro'yxat baribir ochiladi, qoldiq — null", async () => {
    const { service } = build([post('257', Post_status.SENT)], () =>
      throwError(() => new Error('timeout')),
    );
    const res: any = await service.findAllPosts(1, 10, {}, MANAGER);
    expect(res.data.data.map(pick)).toEqual([['257', 26, null, null]]);
  });
});
