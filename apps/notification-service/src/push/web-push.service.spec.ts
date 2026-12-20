import { Logger } from '@nestjs/common';
import { vapidKeyFingerprint, VapidKeysResult } from './vapid-keys.service';
import {
  SEND_DEADLINE_MS,
  VAPID_RELOAD_MS,
  WebPushService,
} from './web-push.service';

const sendNotification = jest.fn();
const setVapidDetails = jest.fn();

jest.mock('web-push', () => ({
  sendNotification: (...args: unknown[]) => sendNotification(...args),
  setVapidDetails: (...args: unknown[]) => setVapidDetails(...args),
}));

const KEYS = {
  publicKey: 'BPUBLIC-key-for-tests',
  privateKey: 'private-key-for-tests',
  subject: 'mailto:admin@elchipochta.uz',
};
const READY: VapidKeysResult = { status: 'ready', keys: KEYS };

const sub = (
  id: string,
  endpoint = `https://push.example/${id}`,
  vapid_key_fp: string | null = vapidKeyFingerprint(KEYS.publicKey),
) =>
  ({
    id,
    user_id: '42',
    endpoint,
    p256dh: 'p',
    auth: 'a',
    vapid_key_fp,
  }) as any;

/** web-push WebPushError kabi: Error + statusCode + body. */
const pushError = (statusCode: number, body: string) =>
  Object.assign(new Error(body), { statusCode, body });

const payload = {
  id: '1',
  title: 'Yangi buyurtma',
  body: '#EL-100081',
  link: '/orders/1',
  type: 'order.new',
  priority: 'normal',
  tag: 'notification-1',
};

describe('WebPushService', () => {
  let repo: any;

  const build = async (...results: VapidKeysResult[]) => {
    const load = jest.fn();
    results.forEach((result) => load.mockResolvedValueOnce(result));
    const service = new WebPushService({ load } as any, repo);
    await service.onModuleInit();
    return service;
  };

  beforeEach(() => {
    sendNotification.mockReset();
    setVapidDetails.mockReset();
    repo = {
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
  });

  it('stays up but disabled when there is no usable key', async () => {
    const service = await build({ status: 'disabled' });

    expect(service.enabled).toBe(false);
    expect(service.loading).toBe(false);
    expect(service.publicKey).toBeNull();
    expect(await service.sendToSubscriptions([sub('1')], payload)).toEqual({
      sent: 0,
      failed: 0,
      gone: 0,
      error: null,
    });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('exposes only the PUBLIC key', async () => {
    const service = await build(READY);
    expect(service.enabled).toBe(true);
    expect(service.publicKey).toBe(KEYS.publicKey);
    expect(JSON.stringify(service.publicKey)).not.toContain(KEYS.privateKey);
    expect(setVapidDetails).toHaveBeenCalledWith(
      KEYS.subject,
      KEYS.publicKey,
      KEYS.privateKey,
    );
  });

  it('baza startda javob bermasa: `loading`, keyin o‘zi qayta urinib yoqiladi', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      const service = await build(
        { status: 'retry', reason: 'connection refused' },
        READY,
      );
      expect(service.enabled).toBe(false);
      expect(service.loading).toBe(true);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('connection refused'),
      );

      await jest.advanceTimersByTimeAsync(VAPID_RELOAD_MS);
      expect(service.enabled).toBe(true);
      expect(service.loading).toBe(false);
    } finally {
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  it('servis to‘xtasa qayta urinish taymeri ham o‘chadi', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      const service = await build({ status: 'retry', reason: 'x' });
      expect(jest.getTimerCount()).toBe(1);
      service.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  it('disables push when the VAPID keys are rejected', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    setVapidDetails.mockImplementation(() => {
      throw new Error('Vapid public key should be 65 bytes long when decoded.');
    });
    const service = await build(READY);
    expect(service.enabled).toBe(false);
    expect(service.loading).toBe(false);
    error.mockRestore();
  });

  it('records success, deletes 404/410 subscriptions at once and keeps others with last_error', async () => {
    const service = await build(READY);
    sendNotification.mockImplementation((target: { endpoint: string }) => {
      if (target.endpoint.endsWith('/gone'))
        return Promise.reject(pushError(410, 'expired'));
      if (target.endpoint.endsWith('/missing'))
        return Promise.reject(pushError(404, 'not found'));
      if (target.endpoint.endsWith('/down'))
        return Promise.reject(pushError(500, 'oops'));
      return Promise.resolve({ statusCode: 201 });
    });

    const result = await service.sendToSubscriptions(
      [
        sub('1'),
        sub('2', 'https://push.example/gone'),
        sub('3', 'https://push.example/missing'),
        sub('4', 'https://push.example/down'),
      ],
      payload,
    );

    expect(result).toEqual({
      sent: 1,
      gone: 2,
      failed: 1,
      error: 'HTTP 500: oops',
      retryable: true,
    });
    expect(repo.update).toHaveBeenCalledWith(
      { id: expect.objectContaining({ value: ['1'] }) },
      { last_used_at: expect.any(Date), last_error: null },
    );
    expect(repo.delete).toHaveBeenCalledWith({
      id: expect.objectContaining({ value: ['2', '3'] }),
    });
    expect(repo.update).toHaveBeenCalledWith(
      { id: '4' },
      { last_error: 'HTTP 500: oops' },
    );
  });

  it('sends the payload with TTL/urgency/timeout and marks high & critical as urgent', async () => {
    const service = await build(READY);
    sendNotification.mockResolvedValue({ statusCode: 201 });

    await service.sendToSubscriptions([sub('1')], {
      ...payload,
      priority: 'critical',
    });

    const [target, body, options] = sendNotification.mock.calls[0];
    expect(target).toEqual({
      endpoint: 'https://push.example/1',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(JSON.parse(body)).toEqual(
      expect.objectContaining({ title: 'Yangi buyurtma', link: '/orders/1' }),
    );
    expect(options).toEqual(
      expect.objectContaining({ TTL: 86400, urgency: 'high', timeout: 5000 }),
    );
  });

  it.each([
    ['normal', 'order.new', 'normal'],
    ['high', 'order.new', 'high'],
    ['critical', 'order.new', 'high'],
    ['normal', 'order.cancel_daily_digest', 'high'],
    ['low', 'order.new', 'normal'],
  ])('urgency: %s / %s → %s', async (priority, type, urgency) => {
    const service = await build(READY);
    sendNotification.mockResolvedValue({ statusCode: 201 });
    await service.sendToSubscriptions([sub('1')], {
      ...payload,
      priority,
      type,
    });
    expect(sendNotification.mock.calls[0][2].urgency).toBe(urgency);
  });

  describe('push xizmati kalitni rad etdi', () => {
    let error: jest.SpyInstance;
    beforeEach(() => {
      error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    });
    afterEach(() => error.mockRestore());

    it.each([400, 401, 403])(
      'HTTP %s: eski kalitdagi obuna o‘chadi — qurilma qayta obuna bo‘ladi',
      async (status) => {
        const service = await build(READY);
        sendNotification.mockRejectedValue(pushError(status, 'bad key'));

        const result = await service.sendToSubscriptions(
          [
            sub('1', undefined, vapidKeyFingerprint('eski-kalit')),
            sub('2', undefined, null),
          ],
          payload,
        );

        expect(result).toMatchObject({
          sent: 0,
          gone: 2,
          failed: 0,
          error: 'subscription_gone',
          retryable: false,
        });
        expect(repo.delete).toHaveBeenCalledWith({
          id: expect.objectContaining({ value: ['1', '2'] }),
        });
        expect(error).not.toHaveBeenCalled();
      },
    );

    it('hozirgi kalitdagi obuna o‘chmaydi: ERROR log va last_error', async () => {
      const service = await build(READY);
      sendNotification.mockRejectedValue(pushError(403, 'BadJwtToken'));

      const result = await service.sendToSubscriptions([sub('1')], payload);

      expect(result).toMatchObject({ failed: 1, gone: 0, retryable: false });
      expect(repo.delete).not.toHaveBeenCalled();
      expect(repo.update).toHaveBeenCalledWith(
        { id: '1' },
        { last_error: 'HTTP 403: BadJwtToken' },
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('VAPID_SUBJECT'),
      );
    });
  });

  it('natijani yozib bo‘lmasa ham xato qaytmaydi — ketgan push ikkinchi marta yuborilmaydi', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const service = await build(READY);
    sendNotification.mockResolvedValue({ statusCode: 201 });
    repo.update.mockRejectedValue(new Error('db down'));

    await expect(
      service.sendToSubscriptions([sub('1')], payload),
    ).resolves.toMatchObject({ sent: 1, failed: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
    warn.mockRestore();
  });

  it('javobni cheksiz cho‘zgan endpoint umumiy muddatda uziladi, boshqa qurilma kutib qolmaydi', async () => {
    const service = await build(READY);
    jest.useFakeTimers();
    try {
      sendNotification
        .mockReturnValueOnce(new Promise(() => undefined))
        .mockResolvedValueOnce({ statusCode: 201 });

      const pending = service.sendToSubscriptions(
        [sub('1'), sub('2')],
        payload,
      );
      const [{ agent: stuck }, { agent: other }] =
        sendNotification.mock.calls.map(
          (call) => call[2] as { agent: { destroy: () => void } },
        );
      // Har so'rovga alohida agent: uzish boshqasiga tegmaydi.
      expect(stuck).not.toBe(other);
      const destroy = jest.spyOn(stuck, 'destroy');

      await jest.advanceTimersByTimeAsync(SEND_DEADLINE_MS);
      await expect(pending).resolves.toMatchObject({
        sent: 1,
        failed: 1,
        error: expect.stringMatching(/timeout/),
        retryable: true,
      });
      expect(destroy).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends in parallel batches of 100 (not one by one)', async () => {
    const service = await build(READY);
    let inFlight = 0;
    let peak = 0;
    sendNotification.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { statusCode: 201 };
    });

    const subs = Array.from({ length: 150 }, (_, i) => sub(String(i + 1)));
    const result = await service.sendToSubscriptions(subs, payload);

    expect(result.sent).toBe(150);
    expect(peak).toBe(100);
  });

  it('sendToUser loads that user’s subscriptions', async () => {
    const service = await build(READY);
    repo.find.mockResolvedValue([sub('1')]);
    sendNotification.mockResolvedValue({ statusCode: 201 });

    const result = await service.sendToUser('42', payload);

    expect(repo.find).toHaveBeenCalledWith({ where: { user_id: '42' } });
    expect(result.sent).toBe(1);
  });
});
