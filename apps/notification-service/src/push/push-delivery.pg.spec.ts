import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CreateNotifications1716000000008 } from '../../../../migrations/1716000000008-CreateNotifications';
import { CreatePushSubscriptions1716000000052 } from '../../../../migrations/1716000000052-CreatePushSubscriptions';
import { CreateNotificationDispatches1716000000084 } from '../../../../migrations/1716000000084-CreateNotificationDispatches';
import { WebPushVapidKeys1716000000304 } from '../../../../migrations/1716000000304-WebPushVapidKeys';
import { failureReasonCode } from '../campaign/campaign-report.service';
import { Notification } from '../entities/notification.entity';
import { PushSubscription } from '../entities/push-subscription.entity';
import { PushDeliveryService } from './push-delivery.service';

/**
 * HAQIQIY Postgres — bitta hodisa ikki marta kelsa ham BITTA push: qatorni
 * egallash (`queued → sending`) va natijani shartli yozish haqiqiy SQL bilan.
 *
 *   NOTIFICATION_PG_TEST_URI=postgres://postgres@127.0.0.1:55443/elchi_push_test \
 *     npx jest apps/notification-service/src/push/push-delivery.pg.spec.ts --runInBand
 */
const uri = process.env.NOTIFICATION_PG_TEST_URI;
const isLocal = (() => {
  if (!uri) return false;
  try {
    return ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname);
  } catch {
    return false;
  }
})();

const USER = '888000000001';
const OK = { sent: 1, failed: 0, gone: 0, error: null };

(isLocal ? describe : describe.skip)('push yetkazish — lokal PG', () => {
  let ds: DataSource;
  let webPush: {
    enabled: boolean;
    loading: boolean;
    sendToSubscriptions: jest.Mock;
  };
  let outbox: { enqueue: jest.Mock };
  let service: PushDeliveryService;

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url: uri,
      schema: 'notification_schema',
      entities: [Notification, PushSubscription],
    });
    await ds.initialize();
    const runner = ds.createQueryRunner();
    try {
      await new CreateNotifications1716000000008().up(runner);
      await new CreateNotificationDispatches1716000000084().up(runner);
      await new CreatePushSubscriptions1716000000052().up(runner);
      await new WebPushVapidKeys1716000000304().up(runner);
    } finally {
      await runner.release();
    }
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  const cleanUp = async () => {
    await ds.query(
      'DELETE FROM notification_schema.notifications WHERE recipient_id = $1',
      [USER],
    );
    await ds.query(
      'DELETE FROM notification_schema.push_subscriptions WHERE user_id = $1',
      [USER],
    );
  };

  afterAll(async () => {
    jest.restoreAllMocks();
    if (!ds?.isInitialized) return;
    await cleanUp();
    await ds.destroy();
  });

  beforeEach(async () => {
    await cleanUp();
    await ds.query(
      `INSERT INTO notification_schema.push_subscriptions (user_id, endpoint, p256dh, auth, platform)
       VALUES ($1, 'https://push.example/pg-1', 'p', 'a', 'android')`,
      [USER],
    );
    webPush = {
      enabled: true,
      loading: false,
      sendToSubscriptions: jest.fn().mockResolvedValue(OK),
    };
    outbox = { enqueue: jest.fn().mockResolvedValue(undefined) };
    service = new PushDeliveryService(
      ds.getRepository(Notification),
      ds.getRepository(PushSubscription),
      webPush as never,
      outbox as never,
      {
        contacts: (ids: string[]) =>
          Promise.resolve(
            new Map(ids.map((id) => [id, { id, status: 'active' }])),
          ),
      } as never,
      ds,
    );
  });

  const add = async (
    delivery: Record<string, unknown> = { push: 'queued' },
  ): Promise<string> => {
    const [{ id }]: Array<{ id: string }> = await ds.query(
      `INSERT INTO notification_schema.notifications
         (recipient_id, type, title, delivery, is_read)
       VALUES ($1, 'order.new', 'Sinov', $2, false) RETURNING id`,
      [USER, JSON.stringify({ in_app: 'sent', ...delivery })],
    );
    return id;
  };

  const deliveryOf = async (id: string): Promise<Record<string, unknown>> => {
    const [row]: Array<{ delivery: Record<string, unknown> }> = await ds.query(
      'SELECT delivery FROM notification_schema.notifications WHERE id = $1',
      [id],
    );
    return row.delivery;
  };

  it('yuborildi: holat `sent`, ichki belgilar qolmaydi, boshqa kanal holati joyida', async () => {
    const id = await add();
    await service.deliver({ notification_ids: [id] });

    expect(await deliveryOf(id)).toEqual({
      in_app: 'sent',
      push: 'sent',
      push_sent_at: expect.any(String),
      push_error: null,
    });
  });

  it('ertalabga surilib, keyin yiqilgan push — sababi «tinch vaqt» bo‘lib qolmaydi', async () => {
    const id = await add({
      push: 'queued',
      push_reason: 'quiet_hours',
      push_deferred_until: '2026-10-15T03:00:00.000Z',
    });
    webPush.sendToSubscriptions.mockResolvedValue({
      sent: 0,
      failed: 1,
      gone: 0,
      error: 'HTTP 413: too large',
      retryable: false,
    });
    await service.deliver({ notification_ids: [id], quiet_checked: true });

    const delivery = await deliveryOf(id);
    expect(delivery).toMatchObject({ push: 'failed' });
    expect(failureReasonCode('push', 'failed', delivery)).toBe(
      'payload_too_large',
    );
  });

  it('bir yo‘la ko‘p qator: hammasi belgilanadi, begona qatorga tegilmaydi', async () => {
    const ids = [await add(), await add(), await add()];
    const other = await add();
    await service.deliver({ notification_ids: ids });

    for (const id of ids) expect((await deliveryOf(id)).push).toBe('sent');
    expect(await deliveryOf(other)).toEqual({ in_app: 'sent', push: 'queued' });
  });

  it('bitta qator ikki xil hodisada birga kelsa — bitta push', async () => {
    const [a, b] = [await add(), await add()];
    webPush.sendToSubscriptions.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return OK;
    });

    // Ro'yxatlar har xil — advisory lock kaliti ham har xil.
    const settled = await Promise.allSettled([
      service.deliver({ notification_ids: [a] }),
      service.deliver({ notification_ids: [a, b] }),
    ]);

    const sentFor = webPush.sendToSubscriptions.mock.calls.map(
      ([, payload]: [unknown, { id: string }]) => payload.id,
    );
    expect(sentFor.sort()).toEqual([a, b].sort());
    // Band qatorni ko'rgan hodisa xato beradi — outbox keyinroq qayta uradi.
    expect(settled.some((s) => s.status === 'fulfilled')).toBe(true);
    await service.deliver({ notification_ids: [a, b] });
    expect(webPush.sendToSubscriptions).toHaveBeenCalledTimes(2);
    expect((await deliveryOf(a)).push).toBe('sent');
    expect((await deliveryOf(b)).push).toBe('sent');
  });

  it('yuborish paytida qatorga yangi hodisa tushsa — uning push‘i yo‘qolmaydi', async () => {
    const id = await add();
    webPush.sendToSubscriptions.mockImplementationOnce(async () => {
      // Guruhga yig'ilgan yangi hodisa: dispatch `delivery` ni qaytadan yozadi.
      await ds.query(
        `UPDATE notification_schema.notifications
            SET delivery = '{"in_app":"sent","push":"queued"}' WHERE id = $1`,
        [id],
      );
      return OK;
    });

    await service.deliver({ notification_ids: [id] });
    expect((await deliveryOf(id)).push).toBe('queued');
    await service.deliver({ notification_ids: [id] });

    expect(webPush.sendToSubscriptions).toHaveBeenCalledTimes(2);
    expect((await deliveryOf(id)).push).toBe('sent');
  });

  it('yuborayotgan jarayon o‘lgan: yangi bo‘lsa kutiladi, 2 daqiqadan eskisi qayta olinadi', async () => {
    const claimed = (minutesAgo: number) => ({
      push: 'sending',
      push_claim: 'olgan-jarayon',
      push_claimed_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    });
    const fresh = await add(claimed(1));
    const stale = await add(claimed(3));

    await expect(
      service.deliver({ notification_ids: [fresh] }),
    ).rejects.toThrow(/band/);
    expect(webPush.sendToSubscriptions).not.toHaveBeenCalled();

    await service.deliver({ notification_ids: [stale] });
    expect(webPush.sendToSubscriptions).toHaveBeenCalledTimes(1);
    expect((await deliveryOf(stale)).push).toBe('sent');
  });

  it('kechikkan va o‘qilgan qatorlar yuborilmaydi, sababi yoziladi', async () => {
    const late = await add();
    const read = await add();
    await ds.query(
      `UPDATE notification_schema.notifications SET "createdAt" = now() - interval '9 hours' WHERE id = $1`,
      [late],
    );
    await ds.query(
      'UPDATE notification_schema.notifications SET is_read = true WHERE id = $1',
      [read],
    );

    await service.deliver({ notification_ids: [late, read] });

    expect(webPush.sendToSubscriptions).not.toHaveBeenCalled();
    expect(await deliveryOf(late)).toEqual({
      in_app: 'sent',
      push: 'skipped',
      push_reason: 'too_late',
    });
    expect((await deliveryOf(read)).push_reason).toBe('read');
  });

  it('kalit hali olinmagan: qator navbatda qoladi va hodisa keyinroqqa qo‘yiladi', async () => {
    webPush.enabled = false;
    webPush.loading = true;
    const id = await add();

    await service.deliver({ notification_ids: [id] });
    expect(await deliveryOf(id)).toEqual({ in_app: 'sent', push: 'queued' });
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);

    webPush.enabled = true;
    webPush.loading = false;
    await service.deliver(outbox.enqueue.mock.calls[0][2]);
    expect((await deliveryOf(id)).push).toBe('sent');
  });
});
