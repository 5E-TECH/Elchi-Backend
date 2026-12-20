import { Logger } from '@nestjs/common';
import { NotificationPriority, Order_status } from '@app/common';
import { buildOrderNotificationPayload } from '../../order-service/src/notification/order-notification.service';
import type { DispatchNotificationDto } from './dto/dispatch-notification.dto';
import { makeInbox } from './testing/inbox-kit-spec';

/**
 * (ega, 2026-12-20) «har bir buyurtma bo'yicha boradi va u boshqa
 * bildirishnomalar muhimligini yashirib qo'yayapti».
 *
 * Katalogdagi `inbox` rejimi: `none` — qator yo'q, `quiet` — qator darhol
 * o'qilgan, `row` — avvalgidek. `quiet` / `none` da realtime faqat SIGNAL
 * (`id` / `title` siz): ochiq ro'yxatlar yangilanadi, toast chiqmaydi.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const MARKET = '5';
const OPERATOR = '9';
const LOGIST = '77';

type OrderType = Parameters<typeof buildOrderNotificationPayload>[0];

/** order-service outbox'iga yoziladigan HAQIQIY payload. */
const orderEvent = (
  type: OrderType,
  id: number,
  status: Order_status,
  from: Order_status | null,
): DispatchNotificationDto =>
  ({
    ...buildOrderNotificationPayload(
      type,
      {
        id: String(id),
        market_id: MARKET,
        operator_id: OPERATOR,
        status,
        total_price: 150_000,
        comment: null,
        return_reason: null,
      } as never,
      from,
      { logist_id: LOGIST },
    )!,
    request_id: `req-${type}-${id}`,
  }) as unknown as DispatchNotificationDto;

type Emit = {
  event: string;
  user_id?: string;
  role?: string;
  broadcast?: boolean;
  payload: Record<string, unknown>;
};
const emitsOf = (h: ReturnType<typeof makeInbox>) =>
  (h.gatewayClient.emit.mock.calls as unknown as Array<[unknown, Emit]>).map(
    ([, message]) => message,
  );

describe('inbox: none — order.cancelled', () => {
  it('100 ta bekor: 0 inbox qatori; har qabul qiluvchiga id/title siz signal; Telegram «bekor» guruhiga har biri avvalgidek', async () => {
    const h = makeInbox();
    for (let id = 1; id <= 100; id += 1) {
      const event = orderEvent(
        'order.cancelled',
        id,
        Order_status.CANCELLED,
        Order_status.WAITING,
      );
      await h.service.dispatch(event);
    }

    expect(h.store.size).toBe(0);
    expect(h.txRepo.insert).not.toHaveBeenCalled();

    const emits = emitsOf(h);
    expect(emits).toHaveLength(300);
    for (const emit of emits) {
      expect(emit.event).toBe('notification:new');
      expect(emit.payload).toEqual({
        type: 'order.cancelled',
        category: 'order',
        priority: NotificationPriority.LOW,
      });
    }
    expect([...new Set(emits.map((emit) => emit.user_id))].sort()).toEqual([
      MARKET,
      LOGIST,
      OPERATOR,
    ]);

    // Marketning Telegram guruhidagi har buyurtma xabari QOLADI (ega qarori).
    expect(h.telegramService.enqueueGroupRelay).toHaveBeenCalledTimes(100);
    expect(h.telegramService.enqueueGroupRelay.mock.calls[0][1]).toMatchObject({
      market_id: MARKET,
      group_type: 'cancel',
    });
  });

  it('buyurtmaning mavjud qatori bor — matni yangilanadi, o‘qilgan holati va vaqti o‘zgarmaydi; yangi qator yo‘q', async () => {
    const h = makeInbox();
    await h.service.dispatch(
      orderEvent(
        'order.on_way',
        7,
        Order_status.ON_THE_ROAD,
        Order_status.RECEIVED,
      ),
    );
    expect(h.store.size).toBe(3);
    h.txRepo.update.mockClear();

    await h.service.dispatch(
      orderEvent(
        'order.cancelled',
        7,
        Order_status.CANCELLED,
        Order_status.WAITING,
      ),
    );

    expect(h.store.size).toBe(3);
    for (const row of h.store.values()) {
      expect(row).toMatchObject({ type: 'order.cancelled', is_read: true });
    }
    for (const [, patch] of h.txRepo.update.mock.calls) {
      expect(patch).not.toHaveProperty('is_read');
      expect(patch).not.toHaveProperty('read_at');
      expect(patch).not.toHaveProperty('createdAt');
    }
  });

  it('javob: 201, `dispatched: 0` va sababi aniq (xato emas)', async () => {
    const h = makeInbox();
    const res = await h.service.dispatch(
      orderEvent(
        'order.cancelled',
        7,
        Order_status.CANCELLED,
        Order_status.WAITING,
      ),
    );
    expect(res.statusCode).toBe(201);
    expect(res.data.dispatched).toBe(0);
    expect(res.message).toBe(
      'No inbox row for this type — signal and group channels only',
    );
  });
});

describe('inbox: quiet — buyurtmaning oddiy bosqichlari', () => {
  it('qator darhol o‘qilgan (is_read + read_at), realtime — faqat signal', async () => {
    const h = makeInbox();
    await h.service.dispatch(
      orderEvent(
        'order.sold',
        81,
        Order_status.SOLD,
        Order_status.WAITING_CUSTOMER,
      ),
    );
    const rows = [...h.store.values()];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.is_read).toBe(true);
      expect(row.read_at).toBeInstanceOf(Date);
      expect(row.delivery).toMatchObject({ realtime: 'emitted' });
    }
    for (const emit of emitsOf(h)) {
      expect(emit.payload).not.toHaveProperty('id');
      expect(emit.payload).not.toHaveProperty('title');
    }
  });

  it('keyingi bosqich qatorni tepaga chiqarmaydi: createdAt / is_read patch’da yo‘q, matn yangilanadi', async () => {
    const h = makeInbox();
    await h.service.dispatch(
      orderEvent('order.accepted', 81, Order_status.RECEIVED, Order_status.NEW),
    );
    await h.service.dispatch(
      orderEvent(
        'order.sold',
        81,
        Order_status.SOLD,
        Order_status.WAITING_CUSTOMER,
      ),
    );
    expect(h.store.size).toBe(3);
    expect(h.txRepo.update.mock.calls.length).toBeGreaterThan(0);
    for (const [, patch] of h.txRepo.update.mock.calls) {
      expect(patch).toMatchObject({ type: 'order.sold' });
      expect(patch).not.toHaveProperty('createdAt');
      expect(patch).not.toHaveProperty('is_read');
    }
  });

  it('o‘qilmagan muhim qator (arzonroq sotildi) keyingi jim bosqichda o‘qilmaganligicha qoladi', async () => {
    const h = makeInbox();
    await h.service.dispatch({
      type: 'order.sold_cheaper',
      title: 'Arzonroq sotildi',
      data: { order_id: '81' },
      recipient_ids: [MARKET],
      channels: ['in_app'],
    } as never);
    expect([...h.store.values()][0].is_read).toBe(false);
    await h.service.dispatch({
      type: 'order.sold',
      title: 'Sotildi',
      data: { order_id: '81' },
      recipient_ids: [MARKET],
      channels: ['in_app'],
    } as never);
    expect([...h.store.values()]).toEqual([
      expect.objectContaining({ type: 'order.sold', is_read: false }),
    ]);
  });
});

describe('inbox: row — o‘zgarmagan', () => {
  it('kunlik bekor jamlanmasi: o‘qilmagan qator va to‘liq realtime (toast uchun id + title)', async () => {
    const h = makeInbox();
    await h.service.dispatch({
      type: 'order.cancel_daily_digest',
      title: 'Bugungi bekorlar: 12 ta',
      data: { market_id: MARKET, day: '2026-12-20' },
      recipient_ids: [MARKET],
      channels: ['in_app', 'realtime'],
    } as never);
    const [row] = [...h.store.values()];
    expect(row).toMatchObject({
      is_read: false,
      group_key: `cancel_daily:${MARKET}:2026-12-20`,
    });
    expect(emitsOf(h)).toEqual([
      expect.objectContaining({
        user_id: MARKET,
        payload: expect.objectContaining({
          id: row.id,
          title: 'Bugungi bekorlar: 12 ta',
        }) as unknown,
      }),
    ]);
  });

  it('odam o‘zi yuborgan xabar (aktorli) — jim tur tanlansa ham oddiy qator: «yubordim, ko‘rinmadi» bo‘lmasin', async () => {
    const h = makeInbox();
    await h.service.dispatch({
      type: 'order.sold',
      title: 'Diqqat',
      data: { order_id: '81' },
      recipient_ids: [MARKET],
      channels: ['in_app'],
      requester: { id: '1', roles: ['superadmin'] },
    } as never);
    expect([...h.store.values()][0].is_read).toBe(false);
  });
});

describe('GET /notifications/types', () => {
  it('qator ochmaydigan (`none`) va yuborilmaydigan (`planned`) turlar sozlamada ko‘rinmaydi; `inbox` maydoni bor', () => {
    const { data } = makeInbox().service.listTypes() as unknown as {
      data: { items: Array<{ key: string; inbox: string }> };
    };
    const keys = data.items.map((item) => item.key);
    expect(keys).not.toContain('order.cancelled');
    expect(keys).not.toContain('order.cancel_return_escalated');
    expect(keys).not.toContain('order.cancel_return_reminder');
    expect(keys).toContain('order.cancel_daily_digest');
    expect(data.items.find((item) => item.key === 'order.sold')?.inbox).toBe(
      'quiet',
    );
  });
});
