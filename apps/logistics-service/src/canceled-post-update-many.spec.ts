import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { NEVER, of, throwError } from 'rxjs';
import { LogisticsServiceService } from './logistics-service.service';

/**
 * Bekor pochta qabuli / «kelmadi» qaytarishi — buyurtmalar order-service'ga
 * 100 talik `order.update_many` bilan (staging 2026-12-22: 150 ta 9,75 s,
 * har buyurtmaga alohida `order.update` edi). Natija eski yo'l bilan bir xil
 * shaklda: `fulfilled` yoki `rejected` (RpcException).
 */
describe('updateOrdersInBatches (order.update_many)', () => {
  const makeService = (send: jest.Mock) =>
    new LogisticsServiceService(
      {} as any,
      {} as any,
      {} as any,
      { send } as any,
      {} as any,
      {} as any,
      {} as any,
      { log: jest.fn() } as any,
    );
  const ids = (count: number) =>
    Array.from({ length: count }, (_, i) => String(1000 + i));
  const run = (service: LogisticsServiceService, orderIds: string[]) =>
    (service as any).updateOrdersInBatches(
      orderIds,
      { status: 'cancelled', canceled_post_id: null },
      {
        id: '578',
        roles: ['manager'],
        canceled_post_guard: { post_id: '328' },
      },
    ) as Promise<PromiseSettledResult<void>[]>;
  const errorOf = (result: PromiseSettledResult<void>) =>
    ((result as PromiseRejectedResult).reason as RpcException).getError();

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('⭐ 250 ta — 3 ta so‘rov (100 + 100 + 50), har buyurtmaga alohida order.update yo‘q', async () => {
    const send = jest.fn((_pattern: { cmd: string }, payload: any) =>
      of({
        statusCode: 200,
        data: {
          results: payload.ids.map((id: string) => ({ id, ok: true })),
        },
      }),
    );
    const results = await run(makeService(send), ids(250));

    expect(send.mock.calls.map(([pattern]) => pattern.cmd)).toEqual([
      'order.update_many',
      'order.update_many',
      'order.update_many',
    ]);
    expect(send.mock.calls.map(([, payload]) => payload.ids.length)).toEqual([
      100, 100, 50,
    ]);
    expect(send.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        dto: { status: 'cancelled', canceled_post_id: null },
        requester: expect.objectContaining({
          canceled_post_guard: { post_id: '328' },
        }),
      }),
    );
    expect(results).toHaveLength(250);
    expect(results.every((row) => row.status === 'fulfilled')).toBe(true);
  });

  it('rad javobi (409 + reason) o‘zicha; javobda yo‘q buyurtma — 502 (natija noma‘lum)', async () => {
    const send = jest.fn(() =>
      of({
        data: {
          results: [
            { id: '1000', ok: true },
            {
              id: '1001',
              ok: false,
              error: {
                statusCode: 409,
                message: "Buyurtma EL-101001 shu orada o'zgardi",
                reason: 'canceled_post_conflict',
              },
            },
          ],
        },
      }),
    );
    const results = await run(makeService(send), ids(3));

    expect(results[0].status).toBe('fulfilled');
    expect(errorOf(results[1])).toEqual({
      statusCode: 409,
      message: "Buyurtma EL-101001 shu orada o'zgardi",
      reason: 'canceled_post_conflict',
    });
    expect(errorOf(results[2])).toMatchObject({ statusCode: 502 });
  });

  it('order-service hali eski (handler yo‘q) — o‘sha to‘plam eski yo‘l bilan', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const send = jest.fn((pattern: { cmd: string }) =>
      pattern.cmd === 'order.update_many'
        ? throwError(() => ({
            status: 'error',
            message:
              'There is no matching message handler defined in the remote service.',
          }))
        : of({ statusCode: 200 }),
    );
    const results = await run(makeService(send), ids(3));

    expect(send.mock.calls.map(([pattern]) => pattern.cmd)).toEqual([
      'order.update_many',
      'order.update',
      'order.update',
      'order.update',
    ]);
    expect(results.every((row) => row.status === 'fulfilled')).toBe(true);
    // Jimgina emas: logda qaysi yo'l ishlagani ko'rinadi.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('order.update_many topilmadi'),
    );
  });

  describe('bekor jo‘natish — har buyurtma o‘z tekshiruvi bilan', () => {
    const guard = (id: string) => ({
      status: 'cancelled',
      canceled_post_id: null,
      holder_type: 'COURIER',
      holder_courier_id: '7',
      holder_branch_id: id === '1000' ? '6' : '1',
    });
    const runGuarded = (service: LogisticsServiceService, orderIds: string[]) =>
      (service as any).updateOrdersInBatches(
        orderIds,
        { status: 'cancelled (sent)', canceled_post_id: '55' },
        { id: '7', roles: ['courier'], note: 'Canceled post created' },
        new Map(orderIds.map((id) => [id, guard(id)])),
      ) as Promise<PromiseSettledResult<void>[]>;

    it('⭐ alohida buyruq, har buyurtmaning tekshiruvi `per_order` da', async () => {
      const send = jest.fn((_pattern: { cmd: string }, payload: any) =>
        of({
          data: {
            results: payload.ids.map((id: string) => ({ id, ok: true })),
          },
        }),
      );
      const results = await runGuarded(makeService(send), ids(2));

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toEqual({
        cmd: 'order.update_many_guarded',
      });
      expect(send.mock.calls[0][1]).toEqual({
        ids: ['1000', '1001'],
        dto: { status: 'cancelled (sent)', canceled_post_id: '55' },
        requester: {
          id: '7',
          roles: ['courier'],
          note: 'Canceled post created',
        },
        per_order: {
          '1000': { canceled_send_guard: guard('1000') },
          '1001': { canceled_send_guard: guard('1001') },
        },
      });
      expect(results.every((row) => row.status === 'fulfilled')).toBe(true);
    });

    it('eski order-service (buyruq yo‘q) — har buyurtma O‘Z tekshiruvi bilan alohida', async () => {
      const send = jest.fn((pattern: { cmd: string }) =>
        pattern.cmd === 'order.update_many_guarded'
          ? throwError(() => ({
              status: 'error',
              message:
                'There is no matching message handler defined in the remote service.',
            }))
          : of({ statusCode: 200 }),
      );
      const results = await runGuarded(makeService(send), ids(2));

      expect(send.mock.calls.slice(1)).toEqual([
        [
          { cmd: 'order.update' },
          expect.objectContaining({
            id: '1000',
            requester: expect.objectContaining({
              canceled_send_guard: guard('1000'),
            }),
          }),
        ],
        [
          { cmd: 'order.update' },
          expect.objectContaining({
            id: '1001',
            requester: expect.objectContaining({
              canceled_send_guard: guard('1001'),
            }),
          }),
        ],
      ]);
      expect(results.every((row) => row.status === 'fulfilled')).toBe(true);
    });
  });

  it('javob kechiksa — to‘plamdagi hammasi 502 (keyin qayta o‘qiladi), keyingi to‘plam davom etadi', async () => {
    jest.useFakeTimers();
    try {
      let call = 0;
      const send = jest.fn((_pattern: { cmd: string }, payload: any) => {
        call += 1;
        return call === 1
          ? NEVER
          : of({
              data: {
                results: payload.ids.map((id: string) => ({ id, ok: true })),
              },
            });
      });
      const pending = run(makeService(send), ids(120));
      // 100 talik to'plam chegarasi: 5 s + 100 × 100 ms = 15 s.
      await jest.advanceTimersByTimeAsync(15_001);
      const results = await pending;

      expect(
        results.slice(0, 100).every((row) => row.status === 'rejected'),
      ).toBe(true);
      expect(errorOf(results[0])).toMatchObject({ statusCode: 502 });
      expect(
        results.slice(100).every((row) => row.status === 'fulfilled'),
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
