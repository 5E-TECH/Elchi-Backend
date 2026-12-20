import { NotificationPriority } from '@app/common';
import {
  PUSH_DELIVER_PATTERN,
  PUSH_OUTBOX_TARGET,
  PushDeliveryService,
} from './push-delivery.service';

const row = (
  id: string,
  recipient: string,
  extra: Record<string, unknown> = {},
) =>
  ({
    id,
    recipient_id: recipient,
    title: `T${id}`,
    body: null,
    link: null,
    type: 'order.new',
    priority: NotificationPriority.NORMAL,
    group_key: null,
    delivery: { push: 'queued' },
    is_read: false,
    createdAt: new Date(),
    ...extra,
  }) as any;

describe('PushDeliveryService', () => {
  let notifications: any;
  let subscriptions: any;
  let webPush: any;
  let outbox: any;
  let smsDispatch: any;
  let service: PushDeliveryService;
  let dataSource: any;
  let patches: Array<{ ids: string[]; sql: string; patch?: unknown }>;

  beforeEach(() => {
    patches = [];
    const qb = () => {
      const state: any = { ids: [], sql: '', patch: undefined };
      const builder: any = {
        update: jest.fn(() => builder),
        set: jest.fn((values: any) => {
          state.sql = values.delivery();
          return builder;
        }),
        setParameter: jest.fn((_: string, value: string) => {
          state.patch = JSON.parse(value);
          return builder;
        }),
        whereInIds: jest.fn((ids: string[]) => {
          state.ids = ids;
          return builder;
        }),
        andWhere: jest.fn(() => builder),
        execute: jest.fn(() => {
          patches.push(state);
          return Promise.resolve({ affected: state.ids.length });
        }),
      };
      return builder;
    };
    notifications = {
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(qb),
    };
    // `claimRows`: navbatdagi qator `sending` ga o'tadi (haqiqiy SQL — pg spec).
    notifications.query = jest.fn(
      async (_sql: string, [ids, claim]: [string[], string]) => {
        for (const item of await notifications.find()) {
          if (!ids.includes(item.id) || item.delivery?.push !== 'queued')
            continue;
          item.delivery = {
            ...item.delivery,
            push: 'sending',
            push_claim: claim,
          };
        }
      },
    );
    subscriptions = { find: jest.fn().mockResolvedValue([]) };
    webPush = {
      enabled: true,
      sendToSubscriptions: jest.fn(),
    };
    outbox = { enqueue: jest.fn().mockResolvedValue({}) };
    smsDispatch = {
      contacts: jest.fn((ids: string[]) =>
        Promise.resolve(new Map(ids.map((id) => [id, { id }]))),
      ),
    };
    dataSource = {
      createQueryRunner: jest.fn(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue([{ locked: true }]),
        release: jest.fn().mockResolvedValue(undefined),
      })),
    };
    service = new PushDeliveryService(
      notifications,
      subscriptions,
      webPush,
      outbox,
      smsDispatch,
      dataSource,
    );
  });

  const patchFor = (id: string) =>
    patches.filter((p) => p.ids.includes(id) && p.patch).map((p) => p.patch);

  it('enqueues outbox events in chunks of 100 inside the caller transaction', async () => {
    const manager = { tx: true } as any;
    const ids = Array.from({ length: 250 }, (_, i) => String(i + 1));

    await service.enqueue(manager, ids);

    expect(outbox.enqueue).toHaveBeenCalledTimes(3);
    expect(outbox.enqueue).toHaveBeenNthCalledWith(
      1,
      PUSH_OUTBOX_TARGET,
      PUSH_DELIVER_PATTERN,
      {
        notification_ids: ids.slice(0, 100),
        queued_at: expect.any(String),
      },
      { manager },
    );
    expect(outbox.enqueue.mock.calls[2][2].notification_ids).toHaveLength(50);
  });

  it('writes sent / no_subscription / failed into delivery (DB, not just logs)', async () => {
    notifications.find.mockResolvedValue([
      row('1', '42'),
      row('2', '43'),
      row('3', '44'),
    ]);
    subscriptions.find.mockResolvedValue([
      { id: 's1', user_id: '42' },
      { id: 's3', user_id: '44' },
    ]);
    webPush.sendToSubscriptions.mockImplementation((subs: any[]) => {
      if (!subs.length)
        return Promise.resolve({ sent: 0, failed: 0, gone: 0, error: null });
      if (subs[0].id === 's1')
        return Promise.resolve({ sent: 1, failed: 0, gone: 0, error: null });
      return Promise.resolve({
        sent: 0,
        failed: 1,
        gone: 0,
        error: 'HTTP 500: oops',
      });
    });

    const res = await service.deliver({ notification_ids: ['1', '2', '3'] });

    expect(res).toEqual({
      processed: 3,
      sent: 1,
      no_subscription: 1,
      failed: 1,
    });
    expect(patchFor('1')[0]).toEqual(
      expect.objectContaining({
        push: 'sent',
        push_sent_at: expect.any(String),
        push_error: null,
      }),
    );
    expect(patchFor('2')[0]).toEqual({ push: 'no_subscription' });
    // `retryable` berilmagan (provayder 4xx kabi) — darhol yakuniy `failed`.
    expect(patchFor('3')[0]).toEqual({
      push: 'failed',
      push_error: 'HTTP 500: oops',
      push_attempts: 1,
    });
    // subscriptions are loaded once for all recipients, not per user
    expect(subscriptions.find).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: a retried event skips notifications already sent', async () => {
    notifications.find.mockResolvedValue([
      row('1', '42', { delivery: { push: 'sent' } }),
      row('2', '43'),
    ]);
    webPush.sendToSubscriptions.mockResolvedValue({
      sent: 0,
      failed: 0,
      gone: 0,
      error: null,
    });

    const res = await service.deliver({ notification_ids: ['1', '2'] });

    expect(res.processed).toBe(1);
    expect(webPush.sendToSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('CRITICAL without a successful push stays in the inbox only — no SMS escalation mark', async () => {
    notifications.find.mockResolvedValue([
      row('1', '42', { priority: NotificationPriority.CRITICAL }),
    ]);
    webPush.sendToSubscriptions.mockResolvedValue({
      sent: 0,
      failed: 0,
      gone: 0,
      error: null,
    });

    await service.deliver({ notification_ids: ['1'] });

    expect(patchFor('1')).toEqual([{ push: 'no_subscription' }]);
    expect(patches.some((p) => /escalat/.test(p.sql))).toBe(false);
  });

  it('o‘qilgan xabar telefonga yuborilmaydi (skipped / read)', async () => {
    notifications.find.mockResolvedValue([
      row('1', '42', { is_read: true }),
      row('2', '42'),
    ]);
    subscriptions.find.mockResolvedValue([{ id: 's1', user_id: '42' }]);
    webPush.sendToSubscriptions.mockResolvedValue({
      sent: 1,
      failed: 0,
      gone: 0,
      error: null,
    });

    const res = await service.deliver({ notification_ids: ['1', '2'] });

    expect(res).toMatchObject({ sent: 1, skipped_read: 1 });
    expect(patchFor('1')).toEqual([{ push: 'skipped', push_reason: 'read' }]);
    expect(webPush.sendToSubscriptions).toHaveBeenCalledTimes(1);
    expect(webPush.sendToSubscriptions.mock.calls[0][1].id).toBe('2');
  });

  it('nofaol va o‘chirilgan foydalanuvchiga push yo‘q (skipped / inactive)', async () => {
    notifications.find.mockResolvedValue([
      row('1', '42'),
      row('2', '43'),
      row('3', '44'),
    ]);
    subscriptions.find.mockResolvedValue(
      ['42', '43', '44'].map((id) => ({ id: `s${id}`, user_id: id })),
    );
    // 44 identity javobida yo'q — o'chirilgan.
    smsDispatch.contacts.mockResolvedValue(
      new Map([
        ['42', { id: '42', status: 'active' }],
        ['43', { id: '43', status: 'inactive' }],
      ]),
    );
    webPush.sendToSubscriptions.mockResolvedValue({
      sent: 1,
      failed: 0,
      gone: 0,
      error: null,
    });

    const res = await service.deliver({ notification_ids: ['1', '2', '3'] });

    expect(res).toMatchObject({ sent: 1, skipped_inactive: 2 });
    for (const id of ['2', '3']) {
      expect(patchFor(id)).toEqual([
        { push: 'skipped', push_reason: 'inactive' },
      ]);
    }
    expect(webPush.sendToSubscriptions).toHaveBeenCalledTimes(1);
  });

  describe('navbatda qolib ketgan eski push telefonga yog‘ilmaydi', () => {
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 60 * 60_000);

    beforeEach(() => {
      subscriptions.find.mockResolvedValue([{ id: 's1', user_id: '42' }]);
      webPush.sendToSubscriptions.mockResolvedValue({
        sent: 1,
        failed: 0,
        gone: 0,
        error: null,
      });
    });

    it('2 soatdan ko‘p kutgan hodisa — skipped / too_late', async () => {
      notifications.find.mockResolvedValue([
        row('1', '42', { createdAt: hoursAgo(3) }),
      ]);

      const res = await service.deliver({
        notification_ids: ['1'],
        queued_at: hoursAgo(3).toISOString(),
      });

      expect(res).toMatchObject({ sent: 0, skipped_late: 1 });
      expect(patchFor('1')).toEqual([
        { push: 'skipped', push_reason: 'too_late' },
      ]);
      expect(webPush.sendToSubscriptions).not.toHaveBeenCalled();
    });

    it('vaqtsiz eski hodisa — qator vaqti bo‘yicha', async () => {
      notifications.find.mockResolvedValue([
        row('1', '42', { createdAt: hoursAgo(5) }),
        row('2', '42', { createdAt: hoursAgo(1) }),
      ]);

      await service.deliver({ notification_ids: ['1', '2'] });

      expect(patchFor('1')[0]).toMatchObject({ push_reason: 'too_late' });
      expect(patchFor('2')[0]).toMatchObject({ push: 'sent' });
    });

    it('qatorga hozirgina yangi hodisa tushgan — eski hodisa uni «kechikdi» deb o‘chirmaydi', async () => {
      // Guruh qatori: yangi hodisa `createdAt` ni yangilagan, navbatdan esa
      // birinchi bo'lib 3 soat oldingisi keldi.
      notifications.find.mockResolvedValue([
        row('1', '42', { createdAt: new Date() }),
      ]);

      await service.deliver({
        notification_ids: ['1'],
        queued_at: hoursAgo(3).toISOString(),
      });

      expect(patchFor('1')[0]).toMatchObject({ push: 'sent' });
    });

    it('eski qatorga hozir qo‘yilgan push ketadi (navbat vaqti muhim)', async () => {
      notifications.find.mockResolvedValue([
        row('1', '42', { createdAt: hoursAgo(20) }),
      ]);

      await service.deliver({
        notification_ids: ['1'],
        queued_at: new Date().toISOString(),
      });

      expect(patchFor('1')[0]).toMatchObject({ push: 'sent' });
    });
  });

  it('marks push as failed (push_disabled) when VAPID is not configured', async () => {
    webPush.enabled = false;
    notifications.find.mockResolvedValue([row('1', '42')]);

    await service.deliver({ notification_ids: ['1'] });

    expect(patchFor('1')[0]).toEqual({
      push: 'failed',
      push_error: 'push_disabled',
    });
    expect(webPush.sendToSubscriptions).not.toHaveBeenCalled();
  });

  it('ignores an empty payload', async () => {
    expect(await service.deliver({})).toEqual({ processed: 0 });
    expect(notifications.find).not.toHaveBeenCalled();
  });

  it('qatorni hozir boshqa hodisa yuboryapti — ikkinchi push yo‘q, outbox keyin qayta uradi', async () => {
    notifications.find.mockResolvedValue([
      row('1', '42', { delivery: { push: 'sending', push_claim: 'boshqa' } }),
    ]);

    await expect(service.deliver({ notification_ids: ['1'] })).rejects.toThrow(
      /band/,
    );
    expect(webPush.sendToSubscriptions).not.toHaveBeenCalled();
    expect(patches).toHaveLength(0);
  });

  it('yuborishdan oldin baza xato bersa — qator navbatga qaytadi', async () => {
    notifications.find.mockResolvedValue([row('1', '42')]);
    subscriptions.find.mockRejectedValue(new Error('db down'));

    await expect(service.deliver({ notification_ids: ['1'] })).rejects.toThrow(
      'db down',
    );
    expect(patchFor('1')).toEqual([{ push: 'queued' }]);
  });

  it('retries a duplicate event when another replica holds its delivery lock', async () => {
    const runner = dataSource.createQueryRunner();
    runner.query.mockResolvedValueOnce([{ locked: false }]);
    dataSource.createQueryRunner.mockReturnValue(runner);
    await expect(service.deliver({ notification_ids: ['1'] })).rejects.toThrow(
      /boshqa ishchi/,
    );
    expect(notifications.find).not.toHaveBeenCalled();
    expect(webPush.sendToSubscriptions).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalled();
  });
});
