import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { lookup } from 'node:dns/promises';
import {
  MAX_SUBSCRIPTIONS_PER_USER,
  PushSubscriptionService,
} from './push-subscription.service';

// Tarmoqsiz: nomlar shu yerda «yechiladi».
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
const dns = lookup as unknown as jest.Mock;

const validInput = {
  user_id: '42',
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  keys: { p256dh: 'BNcR', auth: 'tBHI' },
  user_agent: 'Mozilla/5.0',
  platform: 'android',
  is_standalone: false,
};

const rpcError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as {
      statusCode: number;
      message: string;
    };
  }
  throw new Error('expected an RpcException');
};

describe('PushSubscriptionService', () => {
  let repo: any;
  let qb: any;
  let webPush: any;
  let service: PushSubscriptionService;

  beforeEach(() => {
    dns.mockReset().mockResolvedValue([{ address: '142.250.1.95', family: 4 }]);
    qb = {
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orUpdate: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({}),
    };
    repo = {
      createQueryBuilder: jest.fn(() => qb),
      findOneOrFail: jest.fn().mockResolvedValue({
        id: '5',
        platform: 'android',
        is_standalone: false,
      }),
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    webPush = {
      enabled: true,
      publicKey: 'BPUBLIC',
      keyFingerprint: 'abcdef0123456789',
    };
    service = new PushSubscriptionService(repo, webPush);
  });

  it('public-key returns only the public key and the enabled flag', () => {
    expect(service.getPublicKey().data).toEqual({
      enabled: true,
      public_key: 'BPUBLIC',
    });
  });

  it('subscribe upserts by endpoint (same endpoint twice → same row, user_id refreshed)', async () => {
    const first = await service.subscribe(validInput);
    const second = await service.subscribe({ ...validInput, user_id: '77' });

    expect(first.data.id).toBe('5');
    expect(second.data.id).toBe('5');
    expect(qb.orUpdate).toHaveBeenCalledWith(
      expect.arrayContaining(['user_id', 'p256dh', 'auth', 'last_used_at']),
      ['endpoint'],
    );
    expect(qb.values).toHaveBeenLastCalledWith(
      expect.objectContaining({ user_id: '77', endpoint: validInput.endpoint }),
    );
  });

  it('obuna qaysi kalit bilan ochilgani saqlanadi (qayta obunada ham yangilanadi)', async () => {
    await service.subscribe(validInput);
    expect(qb.values.mock.calls[0][0].vapid_key_fp).toBe('abcdef0123456789');
    expect(qb.orUpdate.mock.calls[0][0]).toContain('vapid_key_fp');
  });

  describe('endpoint — server so‘rov yuboradigan manzil (SSRF)', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => warn.mockRestore());

    it.each([
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QGuQ',
      'https://wns2-par02p.notify.windows.com/w/?token=BQ',
      'https://fcm.googleapis.com:443/fcm/send/abc',
    ])('brauzer push xizmati qabul qilinadi: %s', async (endpoint) => {
      await expect(
        service.subscribe({ ...validInput, endpoint }),
      ).resolves.toMatchObject({ statusCode: 201 });
    });

    it.each([
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com:8443/x',
      'https://user:pass@fcm.googleapis.com/x',
      'https://127.0.0.1/x',
      'https://10.0.0.5/x',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/x',
      'file:///etc/passwd',
      'manzil emas',
    ])('rad etiladi (400), saqlanmaydi: %s', async (endpoint) => {
      const error = await rpcError(
        service.subscribe({ ...validInput, endpoint }),
      );
      expect(error.statusCode).toBe(400);
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it.each(['172.18.0.4', '127.0.0.1'])(
      'ichki IP‘ga (%s) yechiladigan nom — 400, javobda IP yo‘q',
      async (address) => {
        dns.mockResolvedValue([{ address, family: 4 }]);
        const error = await rpcError(
          service.subscribe({
            ...validInput,
            endpoint: 'https://evil.example/x',
          }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).not.toContain(address);
        expect(qb.execute).not.toHaveBeenCalled();
      },
    );
  });

  it('eng ko‘pi 10 qurilma: eng uzoq ishlatilmagani o‘chadi, hozirgisi doim qoladi', async () => {
    repo.find.mockResolvedValue([{ id: '1' }, { id: '2' }]);
    await service.subscribe(validInput);

    const query = repo.find.mock.calls[0][0];
    expect(query.where.user_id).toBe('42');
    expect(query.where.id).toMatchObject({ _type: 'not', _value: '5' });
    expect(query.skip).toBe(MAX_SUBSCRIPTIONS_PER_USER - 1);
    expect(repo.delete).toHaveBeenCalledWith({
      id: expect.objectContaining({ value: ['1', '2'] }),
    });
  });

  it('cuts user_agent to 256 characters instead of failing', async () => {
    await service.subscribe({ ...validInput, user_agent: 'x'.repeat(600) });
    expect(qb.values.mock.calls[0][0].user_agent).toHaveLength(256);
  });

  it('falls back to desktop for an unknown platform', async () => {
    await service.subscribe({ ...validInput, platform: 'windows-phone' });
    expect(qb.values.mock.calls[0][0].platform).toBe('desktop');
  });

  it('rejects a non-https endpoint and missing keys with 400', async () => {
    expect(
      (
        await rpcError(
          service.subscribe({ ...validInput, endpoint: 'http://x' }),
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await rpcError(
          service.subscribe({ ...validInput, keys: { p256dh: '', auth: 'a' } }),
        )
      ).statusCode,
    ).toBe(400);
    expect(qb.execute).not.toHaveBeenCalled();
  });

  it('answers 503 when web push is not configured on the server', async () => {
    webPush.enabled = false;
    expect((await rpcError(service.subscribe(validInput))).statusCode).toBe(
      503,
    );
  });

  it('unsubscribe deletes only the caller’s own endpoint', async () => {
    const res = await service.unsubscribe({
      user_id: '42',
      endpoint: validInput.endpoint,
    });
    expect(repo.delete).toHaveBeenCalledWith({
      user_id: '42',
      endpoint: validInput.endpoint,
    });
    expect(res.data).toEqual({ deleted: 1 });
  });

  it('another user’s (or an unknown) endpoint cannot be deleted → 404', async () => {
    repo.delete.mockResolvedValue({ affected: 0 });
    const error = await rpcError(
      service.unsubscribe({ user_id: '99', endpoint: validInput.endpoint }),
    );
    expect(error.statusCode).toBe(404);
  });
});
