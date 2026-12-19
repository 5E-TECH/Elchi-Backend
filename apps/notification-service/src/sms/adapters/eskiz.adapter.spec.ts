import { EskizAdapter, parseEskizTime } from './eskiz.adapter';
import { SmsProviderError } from '../sms.port';

const json = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }) as Response;

const input = {
  to: '+998901234567',
  text: 'Buyurtma #EL-100081 yetkazildi',
  messageClass: 'transactional' as const,
  clientMessageId: 'notif-15',
  callbackUrl:
    'https://api.elchipochta.uz/webhooks/sms/eskiz?cmid=notif-15&token=t',
};

describe('EskizAdapter', () => {
  const creds = { login: 'ops@elchi.uz', password: 'p', sender: 'ELCHI' };

  it('logs in once, sends with Bearer, Eskiz phone format (998..., no +) and our id + callback', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(json(200, { data: { token: 'tok-1' } }))
      .mockResolvedValueOnce(json(200, { id: 'esk-1', status: 'waiting' }))
      .mockResolvedValueOnce(json(200, { id: 'esk-2', status: 'waiting' }));
    const adapter = new EskizAdapter(
      creds,
      fetchMock as never,
      'https://eskiz.test/api',
    );

    const first = await adapter.send(input);
    await adapter.send({ ...input, clientMessageId: 'notif-16' });

    expect(first.providerMessageId).toBe('esk-1');
    expect(fetchMock).toHaveBeenCalledTimes(3); // login faqat bir marta (token keshi)
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://eskiz.test/api/message/sms/send');
    expect(init.headers.Authorization).toBe('Bearer tok-1');
    const body = init.body as URLSearchParams;
    expect(body.get('mobile_phone')).toBe('998901234567');
    expect(body.get('from')).toBe('ELCHI');
    expect(body.get('user_sms_id')).toBe('notif-15');
    expect(body.get('callback_url')).toContain('cmid=notif-15');
  });

  it('an expired token (401) triggers ONE re-login and the send succeeds', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(json(200, { data: { token: 'old' } }))
      .mockResolvedValueOnce(json(401, { message: 'Expired' }))
      .mockResolvedValueOnce(json(200, { data: { token: 'new' } }))
      .mockResolvedValueOnce(json(200, { id: 'esk-9' }));
    const adapter = new EskizAdapter(
      creds,
      fetchMock as never,
      'https://eskiz.test/api',
    );

    await expect(adapter.send(input)).resolves.toMatchObject({
      providerMessageId: 'esk-9',
    });
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer new');
  });

  it('5xx and 429 are retryable, 4xx are not', async () => {
    const make = (status: number) =>
      new EskizAdapter(
        creds,
        jest
          .fn()
          .mockResolvedValueOnce(json(200, { data: { token: 't' } }))
          .mockResolvedValueOnce(json(status, { message: 'x' })) as never,
        'https://eskiz.test/api',
      );
    const e500 = await make(503)
      .send(input)
      .catch((e: unknown) => e);
    const e429 = await make(429)
      .send(input)
      .catch((e: unknown) => e);
    const e400 = await make(400)
      .send(input)
      .catch((e: unknown) => e);
    expect(e500).toBeInstanceOf(SmsProviderError);
    expect((e500 as SmsProviderError).retryable).toBe(true);
    expect((e429 as SmsProviderError).retryable).toBe(true);
    expect((e400 as SmsProviderError).retryable).toBe(false);
  });

  it('a network failure is retryable', async () => {
    const adapter = new EskizAdapter(
      creds,
      jest.fn().mockRejectedValue(new Error('ECONNRESET')) as never,
      'https://eskiz.test/api',
    );
    await expect(adapter.send(input)).rejects.toMatchObject({
      retryable: true,
    });
  });

  describe('2026-12-19 tekshiruvi: xato turi (BE-5, BE-16)', () => {
    const afterLogin = (status: number, body: unknown) =>
      new EskizAdapter(
        creds,
        jest
          .fn()
          .mockResolvedValueOnce(json(200, { data: { token: 't' } }))
          .mockResolvedValueOnce(json(status, body)) as never,
        'https://eskiz.test/api',
      );
    const fail = (adapter: EskizAdapter) =>
      adapter.send(input).catch((e: unknown) => e as SmsProviderError);

    it('balans tugagan (4xx, matn bo‘yicha) — `account`: xabarning aybi emas, qayta urinadi', async () => {
      const ru = await fail(
        afterLogin(400, { message: 'Недостаточно средств на балансе' }),
      );
      const en = await fail(
        afterLogin(400, { message: 'Insufficient balance' }),
      );
      expect(ru).toMatchObject({ kind: 'account', retryable: true });
      expect(en).toMatchObject({ kind: 'account', retryable: true });
    });

    it('403 (ruxsat) — `account`', async () => {
      expect(await fail(afterLogin(403, { message: 'x' }))).toMatchObject({
        kind: 'account',
        retryable: true,
      });
    });

    it('qayta logindan keyin ham 401 — `account`', async () => {
      const adapter = new EskizAdapter(
        creds,
        jest
          .fn()
          .mockResolvedValueOnce(json(200, { data: { token: 'a' } }))
          .mockResolvedValueOnce(json(401, { message: 'Expired' }))
          .mockResolvedValueOnce(json(200, { data: { token: 'b' } }))
          .mockResolvedValueOnce(json(401, { message: 'Expired' })) as never,
        'https://eskiz.test/api',
      );
      expect(await fail(adapter)).toMatchObject({ kind: 'account' });
    });

    it('login rad etildi (parol xato) — `account`', async () => {
      const adapter = new EskizAdapter(
        creds,
        jest
          .fn()
          .mockResolvedValueOnce(
            json(401, { message: 'Incorrect email or password' }),
          ) as never,
        'https://eskiz.test/api',
      );
      expect(await fail(adapter)).toMatchObject({
        kind: 'account',
        retryable: true,
      });
    });

    it('noto‘g‘ri raqam (oddiy 4xx) — `message`, terminal', async () => {
      expect(
        await fail(afterLogin(400, { message: 'Invalid phone number' })),
      ).toMatchObject({ kind: 'message', retryable: false });
    });

    it('5xx — `transient`; ulanib bo‘lmadi — `transient`', async () => {
      expect(await fail(afterLogin(502, { message: 'x' }))).toMatchObject({
        kind: 'transient',
      });
      const offline = new EskizAdapter(
        creds,
        jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as never,
        'https://eskiz.test/api',
      );
      expect(await fail(offline)).toMatchObject({ kind: 'transient' });
    });

    it('javob 10 s kelmadi — `timeout` (SMS ketgan bo‘lishi mumkin)', async () => {
      jest.useFakeTimers();
      try {
        const fetchMock = jest
          .fn()
          .mockResolvedValueOnce(json(200, { data: { token: 't' } }))
          .mockImplementationOnce(
            (_url: string, init: RequestInit) =>
              new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () =>
                  reject(new Error('This operation was aborted')),
                );
              }),
          );
        const adapter = new EskizAdapter(
          creds,
          fetchMock as never,
          'https://eskiz.test/api',
        );
        const pending = fail(adapter);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(await pending).toMatchObject({
          kind: 'timeout',
          retryable: true,
        });
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('2026-12-19 BE-14: DLR dagi sms_count — haqiqiy bo‘lak soni (yaroqsiz bo‘lsa yo‘q)', () => {
    const adapter = new EskizAdapter(creds, jest.fn() as never);
    const parse = (sms_count: unknown) =>
      adapter.parseDeliveryReport({
        query: { cmid: 'notif-15' },
        body: { status: 'DELIVRD', sms_count },
      });
    expect(parse('2')).toMatchObject({ parts: 2 });
    expect(parse(3)).toMatchObject({ parts: 3 });
    expect(parse(undefined)).not.toHaveProperty('parts');
    expect(parse('0')).not.toHaveProperty('parts');
    expect(parse('abc')).not.toHaveProperty('parts');
  });

  it('DLR is matched by OUR id (cmid) and mapped to one vocabulary', () => {
    const adapter = new EskizAdapter(creds, jest.fn() as never);
    expect(
      adapter.parseDeliveryReport({
        query: { cmid: 'notif-15' },
        body: { status: 'DELIVRD', message_id: 'other-provider-id' },
      }),
    ).toMatchObject({
      clientMessageId: 'notif-15',
      status: 'delivered',
      providerStatus: 'DELIVRD',
    });
    expect(
      adapter.parseDeliveryReport({
        query: { cmid: 'x' },
        body: { status: 'UNDELIV' },
      })?.status,
    ).toBe('not_delivered');
    expect(
      adapter.parseDeliveryReport({ query: {}, body: { status: 'DELIVRD' } }),
    ).toBeNull();
    expect(
      adapter.parseDeliveryReport({
        query: { cmid: 'x' },
        body: { status: '???' },
      }),
    ).toBeNull();
  });

  it('(8auPBa1O) DLR status_date is Tashkent wall-clock time, not server-TZ time', () => {
    const adapter = new EskizAdapter(creds, jest.fn() as never);
    const at = (status_date: string) =>
      adapter.parseDeliveryReport({
        query: { cmid: 'x' },
        body: { status: 'DELIVRD', status_date },
      })?.at;
    // Eskiz "2026-10-14 10:17:30" — Toshkent 10:17 = 05:17Z.
    expect(at('2026-10-14 10:17:30')).toEqual(new Date('2026-10-14T05:17:30Z'));
    expect(at('2026-10-14T10:17')).toEqual(new Date('2026-10-14T05:17:00Z'));
    // Zona berilgan qiymat o'zgarishsiz.
    expect(at('2026-10-14T10:17:30Z')).toEqual(
      new Date('2026-10-14T10:17:30Z'),
    );
    expect(parseEskizTime('garbage')).toBeNull();
  });

  it('reads the balance', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(json(200, { data: { token: 't' } }))
      .mockResolvedValueOnce(json(200, { data: { balance: 15000 } }));
    await expect(
      new EskizAdapter(creds, fetchMock as never).getBalance(),
    ).resolves.toBe(15000);
  });
});
