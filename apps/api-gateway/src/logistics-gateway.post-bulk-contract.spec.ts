import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { firstValueFrom, type Observable, of } from 'rxjs';
import {
  ReceiveCanceledPostRequestDto,
  ReceivePostScanRequestDto,
  ReturnRequestsActionRequestDto,
  SendCanceledOrdersRequestDto,
} from './dto/logistics.swagger.dto';
import { LogisticsGatewayController } from './logistics-gateway.controller';

/** Pochta ommaviy amallari — docs/pochta-2026-12-19/api-shartnoma.md §1–4, §6. */
describe('Pochta ommaviy amallari — gateway shartnomasi', () => {
  const setup = () => {
    const send: jest.Mock<
      Observable<unknown>,
      [{ cmd: string }, object]
    > = jest.fn(() => of({ statusCode: 200, data: [] }));
    const controller = new LogisticsGatewayController(
      { send } as never,
      { send: jest.fn() } as never,
    );
    return { controller, send };
  };
  const errorsOf = (type: new () => object, body: object) =>
    validateSync(plainToInstance(type, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }).flatMap((error) => Object.values(error.constraints ?? {}));

  it("GET /post/rejected: direction uzatiladi, noma'lumi — incoming", async () => {
    const { controller, send } = setup();
    const req = { user: { sub: '8', roles: ['manager'], branch_id: '10' } };
    for (const direction of ['outgoing', 'branches', undefined, 'boshqa']) {
      await firstValueFrom(controller.getRejectedPosts(direction, req));
    }
    expect(
      send.mock.calls.map(
        ([, payload]) => (payload as { direction: string }).direction,
      ),
    ).toEqual(['outgoing', 'branches', 'incoming', 'incoming']);
    expect(send).toHaveBeenLastCalledWith(
      { cmd: 'logistics.post.rejected' },
      expect.objectContaining({
        requester: { id: '8', roles: ['manager'], branch_id: '10' },
      }),
    );
  });

  it('GET /post/courier/rejected: with_received=true — qabul qilinganlari ham', async () => {
    const { controller, send } = setup();
    const req = { user: { sub: '7', roles: ['courier'] } };
    for (const value of ['true', undefined, 'false']) {
      await firstValueFrom(controller.getRejectedPostsForCourier(req, value));
    }
    expect(
      send.mock.calls.map(
        ([, payload]) => (payload as { with_received: boolean }).with_received,
      ),
    ).toEqual([true, false, false]);
  });

  it('GET /post/cancel/unsent-count: so‘rovchi bilan uzatiladi', async () => {
    const { controller, send } = setup();
    await controller.getUnsentCanceledCount({
      user: { sub: '8', roles: ['manager'], branch_id: '10' },
    });
    expect(send).toHaveBeenCalledWith(
      { cmd: 'logistics.post.cancel.unsent_count' },
      { requester: { id: '8', roles: ['manager'], branch_id: '10' } },
    );
  });

  it("tana: yangi maydonlar ixtiyoriy, bo'sh massiv mumkin, begona maydon va xato raqam — 400", () => {
    expect(errorsOf(ReceivePostScanRequestDto, { order_ids: ['1'] })).toEqual(
      [],
    );
    expect(
      errorsOf(ReceivePostScanRequestDto, {
        order_ids: ['1'],
        not_arrived_order_ids: [],
      }),
    ).toEqual([]);
    expect(
      errorsOf(ReceiveCanceledPostRequestDto, {
        order_ids: ['1'],
        return_order_ids: ['2'],
      }),
    ).toEqual([]);
    expect(errorsOf(SendCanceledOrdersRequestDto, { all: true })).toEqual([]);

    for (const type of [
      ReceiveCanceledPostRequestDto,
      ReceivePostScanRequestDto,
      ReturnRequestsActionRequestDto,
      SendCanceledOrdersRequestDto,
    ]) {
      expect(errorsOf(type, { order_ids: ['abc'] })).toEqual([
        "Buyurtma raqami noto'g'ri",
      ]);
      expect(errorsOf(type, { order_ids: ['1'], begona: 1 })).toHaveLength(1);
    }
    expect(
      errorsOf(ReceiveCanceledPostRequestDto, {
        order_ids: ['1'],
        return_order_ids: ['x'],
      }),
    ).toEqual(["Buyurtma raqami noto'g'ri"]);
  });

  it('javob 8 soniyadan oshsa ham kutiladi (60 s): qabul, qaytarish, so‘rovlar', async () => {
    jest.useFakeTimers();
    try {
      const { controller, send } = setup();
      const { timer } = jest.requireActual<typeof import('rxjs')>('rxjs');
      const { map } =
        jest.requireActual<typeof import('rxjs/operators')>('rxjs/operators');
      send.mockImplementation(() =>
        timer(30_000).pipe(map(() => ({ statusCode: 200, data: [] }))),
      );
      const req = { user: { sub: '8', roles: ['manager'], branch_id: '10' } };
      const dto = { order_ids: ['1'] };
      const calls = [
        firstValueFrom(controller.receivePost('5', dto, req)),
        controller.receiveCanceledPost('5', dto, req),
        controller.returnCanceledOrdersToSender('5', dto, req),
        controller.approveReturnRequests(dto, req),
        controller.rejectReturnRequests(dto, req),
      ];
      const settled = Promise.allSettled(calls);
      await jest.advanceTimersByTimeAsync(31_000);
      expect((await settled).map((result) => result.status)).toEqual(
        calls.map(() => 'fulfilled'),
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
