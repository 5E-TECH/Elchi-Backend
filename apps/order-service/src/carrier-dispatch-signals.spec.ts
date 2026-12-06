import {
  CARRIER_DISPATCH_COURIER_CHANGED_EVENT,
  CARRIER_DISPATCH_ORDER_STATUS_EVENT,
  Order_status,
} from '@app/common';
import { OrderCustodyService } from './custody/order-custody.service';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';

/**
 * «TASHQI YETKAZUVCHI, 2-XIL» signallari (2026-12-03).
 *
 * Buyurtmaga kuryer yozadigan YAGONA ikki nuqta — `updateFull` (barcha
 * `order.update` RPC'lari: logistics pochta jo'natish, kuryer almashtirish,
 * assign-to-courier, dispatch-to-courier, skan-biriktirish) va `create`.
 * Ikkalasi `signalCarrierCourierChange` ni chaqiradi; bu yerda uning qoidasi.
 * Bekor holatiga kirish — `createTrackingEvent` (har holat o'zgarishi).
 */

describe('signalCarrierCourierChange (updateFull / create)', () => {
  function lifecycle() {
    const s = Object.create(OrderLifecycleService.prototype) as Record<
      string,
      any
    >;
    s.outbox = { enqueue: jest.fn().mockResolvedValue({}) };
    return s;
  }
  const manager = { tag: 'tx' };

  it("kuryer o'zgardi — shu tranzaksiyada outbox (INTEGRATION)", async () => {
    const s = lifecycle();
    await s.signalCarrierCourierChange(
      { id: '58501', courier_id: '604', status: Order_status.ON_THE_ROAD },
      null,
      manager,
    );
    expect(s.outbox.enqueue).toHaveBeenCalledWith(
      'INTEGRATION',
      CARRIER_DISPATCH_COURIER_CHANGED_EVENT,
      {
        order_id: '58501',
        courier_id: '604',
        previous_courier_id: null,
        status: Order_status.ON_THE_ROAD,
      },
      { manager },
    );
  });

  it("kuryer olib tashlandi — previous bilan (bekor so'rovi uchun)", async () => {
    const s = lifecycle();
    await s.signalCarrierCourierChange(
      { id: '1', courier_id: null, status: Order_status.RECEIVED },
      '604',
      manager,
    );
    expect(s.outbox.enqueue.mock.calls[0][2]).toMatchObject({
      courier_id: null,
      previous_courier_id: '604',
    });
  });

  it("o'zgarmagan / '0' (kuryersiz pochta) — signal YO'Q", async () => {
    const s = lifecycle();
    await s.signalCarrierCourierChange(
      { id: '1', courier_id: '604', status: 'waiting' },
      '604',
      manager,
    );
    await s.signalCarrierCourierChange(
      { id: '1', courier_id: '0', status: 'new' },
      null,
      manager,
    );
    expect(s.outbox.enqueue).not.toHaveBeenCalled();
  });
});

describe('createTrackingEvent → bekor holati signali', () => {
  function custody() {
    const repo = {
      create: jest.fn((d: unknown) => d),
      save: jest.fn().mockResolvedValue({}),
      manager: { tag: 'tx' },
    };
    const outbox = { enqueue: jest.fn().mockResolvedValue({}) };
    const svc = new OrderCustodyService(
      repo as never,
      {} as never,
      undefined,
      undefined,
      outbox as never,
    );
    return { svc, repo, outbox };
  }
  const event = (from: Order_status | null, to: Order_status) => ({
    order_id: '58501',
    from_status: from,
    to_status: to,
    changed_by: '1',
    changed_by_role: 'manager',
  });

  it('bekor oilasiga KIRISH — outbox (shu tranzaksiya menejeri bilan)', async () => {
    const { svc, repo, outbox } = custody();
    await svc.createTrackingEvent(
      event(Order_status.WAITING, Order_status.CANCELLED),
      repo as never,
    );
    expect(outbox.enqueue).toHaveBeenCalledWith(
      'INTEGRATION',
      CARRIER_DISPATCH_ORDER_STATUS_EVENT,
      {
        order_id: '58501',
        from_status: Order_status.WAITING,
        to_status: Order_status.CANCELLED,
      },
      { manager: repo.manager },
    );
  });

  it.each([
    [Order_status.CANCELLED, Order_status.CANCELLED_SENT],
    [Order_status.WAITING, Order_status.SOLD],
    [Order_status.RECEIVED, Order_status.ON_THE_ROAD],
  ])('%s → %s — signal YO‘Q', async (from, to) => {
    const { svc, repo, outbox } = custody();
    await svc.createTrackingEvent(event(from, to), repo as never);
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('outbox yo‘q (eski spec konstruktori) — jim', async () => {
    const repo = {
      create: jest.fn((d: unknown) => d),
      save: jest.fn().mockResolvedValue({}),
    };
    const svc = new OrderCustodyService(repo as never, {} as never);
    await expect(
      svc.createTrackingEvent(
        event(Order_status.WAITING, Order_status.CANCELLED),
      ),
    ).resolves.toBeUndefined();
  });
});
