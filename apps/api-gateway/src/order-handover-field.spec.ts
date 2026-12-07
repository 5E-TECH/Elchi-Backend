import {
  applyHandoverStatuses,
  fetchHandoverStatuses,
  handoverRolesOf,
} from './order-handover-field';

/** Ega 2026-12-07 — `handover` maydoni (ro'yxat / tafsilot). */
describe('order-handover-field', () => {
  const list = {
    statusCode: 200,
    data: [
      { id: '7001', status: 'sold' },
      { id: '7002', status: 'waiting' },
    ],
  };
  const handover = {
    courier: {
      to: 'branch',
      stage: 'partial',
      amount: 220000,
      handed: 80000,
      open: 140000,
    },
    branch: null,
  };

  it('rollar: kuryer / menejer / filial / superadmin / admin — ha; market, registrator — yo`q', () => {
    expect(handoverRolesOf({ sub: '1', roles: ['Courier'] })).toEqual([
      'courier',
    ]);
    expect(handoverRolesOf({ sub: '1', roles: ['market'] })).toEqual([]);
    expect(handoverRolesOf({ sub: '1', roles: ['registrator'] })).toEqual([]);
  });

  it('⭐ bitta so`rov, natija qatorlarga yoziladi; javobda yo`q id — null', async () => {
    const send = jest.fn().mockResolvedValue({
      data: { items: [{ order_id: '7001', handover }] },
    });
    const decisions = await fetchHandoverStatuses(
      list,
      { sub: '301', roles: ['courier'], branch_id: '15' },
      null,
      send,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      { cmd: 'order.handover.status' },
      {
        order_ids: ['7001', '7002'],
        requester: { id: '301', roles: ['courier'], branch_id: '15' },
      },
    );
    expect(applyHandoverStatuses(list, decisions)).toEqual({
      statusCode: 200,
      data: [
        { id: '7001', status: 'sold', handover },
        { id: '7002', status: 'waiting', handover: null },
      ],
    });
  });

  it('menejer filiali gateway aniqlagan filialdan (JWT da bo`lmasa)', async () => {
    const send = jest.fn().mockResolvedValue({ data: { items: [] } });
    await fetchHandoverStatuses(
      list,
      { sub: '208', roles: ['manager'] },
      '15',
      send,
    );
    expect(send.mock.calls[0][1]).toMatchObject({
      requester: { id: '208', roles: ['manager'], branch_id: '15' },
    });
  });

  it('order-service xatosi — `handover: null` (ro`yxat yiqilmaydi)', async () => {
    const send = jest.fn().mockRejectedValue(new Error('timeout'));
    const decisions = await fetchHandoverStatuses(
      list,
      { sub: '1', roles: ['superadmin'] },
      null,
      send,
    );
    expect(applyHandoverStatuses(list, decisions).data).toEqual([
      { id: '7001', status: 'sold', handover: null },
      { id: '7002', status: 'waiting', handover: null },
    ]);
  });

  it('market / foydalanuvchisiz — so`rov yo`q, javob o`zgarmaydi', async () => {
    const send = jest.fn();
    const decisions = await fetchHandoverStatuses(
      list,
      { sub: '37', roles: ['market'] },
      null,
      send,
    );
    expect(send).not.toHaveBeenCalled();
    expect(applyHandoverStatuses(list, decisions)).toBe(list);
  });

  it('200 dan ko`p id — bo`laklarga', async () => {
    const big = {
      data: Array.from({ length: 450 }, (_, i) => ({ id: String(i + 1) })),
    };
    const send = jest.fn().mockResolvedValue({ data: { items: [] } });
    await fetchHandoverStatuses(
      big,
      { sub: '1', roles: ['admin'] },
      null,
      send,
    );
    expect(send.mock.calls.map((call) => call[1].order_ids.length)).toEqual([
      200, 200, 50,
    ]);
  });
});
