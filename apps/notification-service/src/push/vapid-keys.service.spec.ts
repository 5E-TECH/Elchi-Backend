import { Logger } from '@nestjs/common';
import { generateVAPIDKeys } from 'web-push';
import { SecretCipher } from '@app/common';
import {
  DEFAULT_VAPID_SUBJECT,
  isVapidPair,
  VAPID_HKDF_INFO,
  vapidKeyAad,
  vapidKeyFingerprint,
  VapidKeysService,
} from './vapid-keys.service';

// Faqat shu spec uchun, haqiqiy sir emas.
const SECRET = 'unit-test-secret-'.repeat(3);
const OLD_SECRET = 'unit-test-old-secret-'.repeat(3);
const AAD = vapidKeyAad('production');

const encrypt = (secret: string, value: string, aad = AAD) =>
  new SecretCipher({ primary: secret, info: VAPID_HKDF_INFO }).encrypt(
    value,
    aad,
  );

/** Kalit manbalari va log (yozuv oqimi — vapid-keys.pg.spec). */
describe('VapidKeysService', () => {
  const pair = generateVAPIDKeys();
  let row: Record<string, unknown> | null;
  let repo: { findOne: jest.Mock; update: jest.Mock };
  let dataSource: any;
  let logs: string[];
  let errors: string[];
  const env = process.env.APP_ENV;

  const build = (values: Record<string, string>) =>
    new VapidKeysService(
      { get: (key: string) => values[key] } as never,
      dataSource,
    );

  beforeEach(() => {
    process.env.APP_ENV = 'production';
    row = null;
    repo = {
      findOne: jest.fn(() => Promise.resolve(row)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    dataSource = {
      manager: { getRepository: () => repo },
      getRepository: () => repo,
      transaction: jest.fn(),
    };
    logs = [];
    errors = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((message: unknown) => {
          logs.push(String(message));
          if (level === 'error') errors.push(String(message));
        });
    }
  });

  afterEach(() => {
    if (env === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = env;
    jest.restoreAllMocks();
  });

  /** Hech bir log qatorida kalit yoki sir yo'q. */
  const expectNoSecretsLogged = () => {
    const text = logs.join('\n');
    expect(text).not.toContain(pair.privateKey);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(OLD_SECRET);
    if (row) expect(text).not.toContain(String(row.private_key_enc));
  };

  it('env juftligi ustun va bazaga yozilmaydi; subject berilmasa — sukut', async () => {
    const result = await build({
      VAPID_PUBLIC_KEY: pair.publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
    }).load();
    expect(result).toEqual({
      status: 'ready',
      keys: { ...pair, subject: DEFAULT_VAPID_SUBJECT },
    });
    expect(dataSource.transaction).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it('env kaliti bazadagidan farq qilsa — ERROR (eski obunalar o‘ladi), push ishlaydi', async () => {
    const other = generateVAPIDKeys();
    row = {
      id: '1',
      public_key: other.publicKey,
      private_key_enc: encrypt(SECRET, other.privateKey),
    };
    const result = await build({
      VAPID_PUBLIC_KEY: pair.publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
    }).load();
    expect(result.status).toBe('ready');
    expect(errors).toHaveLength(1);
    expectNoSecretsLogged();
  });

  it('env juftligi bir-biriga mos emas — push o‘chiq va ERROR', async () => {
    const result = await build({
      VAPID_PUBLIC_KEY: generateVAPIDKeys().publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
    }).load();
    expect(result).toEqual({ status: 'disabled' });
    expect(errors).toHaveLength(1);
    expectNoSecretsLogged();
  });

  it.each([
    ['yo‘q', {}],
    ['bo‘sh', { INTEGRATION_CREDENTIAL_SECRET: '' }],
    ['qisqa', { INTEGRATION_CREDENTIAL_SECRET: 'x'.repeat(31) }],
  ])(
    'sir %s — servis yiqilmaydi: disabled + ERROR, bazaga yozilmaydi',
    async (_name, values) => {
      const result = await build(values).load();
      expect(result).toEqual({ status: 'disabled' });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('INTEGRATION_CREDENTIAL_SECRET');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    },
  );

  it('bazadagi kalit ochiladi va qayta shifrlanmaydi', async () => {
    row = {
      id: '1',
      public_key: pair.publicKey,
      private_key_enc: encrypt(SECRET, pair.privateKey),
    };
    const result = await build({
      INTEGRATION_CREDENTIAL_SECRET: SECRET,
      VAPID_SUBJECT: 'https://elchipochta.uz',
    }).load();
    expect(result).toEqual({
      status: 'ready',
      keys: { ...pair, subject: 'https://elchipochta.uz' },
    });
    expect(repo.update).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
    expectNoSecretsLogged();
  });

  it('sir almashgan (eskisi PREVIOUS da) — kalit o‘sha, yangi sir bilan qayta yoziladi', async () => {
    row = {
      id: '1',
      public_key: pair.publicKey,
      private_key_enc: encrypt(OLD_SECRET, pair.privateKey),
    };
    const result = await build({
      INTEGRATION_CREDENTIAL_SECRET: SECRET,
      INTEGRATION_CREDENTIAL_SECRET_PREVIOUS: OLD_SECRET,
    }).load();
    expect(result).toMatchObject({ status: 'ready', keys: pair });
    const [where, patch] = repo.update.mock.calls[0];
    expect(where).toEqual({ id: '1', private_key_enc: row.private_key_enc });
    expect(
      new SecretCipher({ primary: SECRET, info: VAPID_HKDF_INFO }).decrypt(
        patch.private_key_enc,
        AAD,
      ),
    ).toBe(pair.privateKey);
    expectNoSecretsLogged();
  });

  it.each([
    ['boshqa sir', () => encrypt(OLD_SECRET, pair.privateKey), undefined],
    [
      'boshqa muhit (prod nusxasi)',
      () => encrypt(SECRET, pair.privateKey, vapidKeyAad('staging')),
      undefined,
    ],
    ['boshqa juftlik', () => encrypt(SECRET, pair.privateKey), 'other'],
    ['buzilgan matn', () => 'axlat', undefined],
  ])(
    'ochilmaydigan qator (%s) — disabled + ERROR, YANGI kalit yaratilmaydi',
    async (_name, enc, other) => {
      row = {
        id: '1',
        public_key: other ? generateVAPIDKeys().publicKey : pair.publicKey,
        private_key_enc: enc(),
      };
      const result = await build({
        INTEGRATION_CREDENTIAL_SECRET: SECRET,
      }).load();
      expect(result).toEqual({ status: 'disabled' });
      expect(errors).toHaveLength(1);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      expectNoSecretsLogged();
    },
  );

  it('baza javob bermasa — xato tashlanmaydi, `retry`', async () => {
    repo.findOne.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      build({ INTEGRATION_CREDENTIAL_SECRET: SECRET }).load(),
    ).resolves.toEqual({ status: 'retry', reason: 'ECONNREFUSED' });
  });

  it('iz va juftlik tekshiruvi', () => {
    expect(vapidKeyFingerprint(pair.publicKey)).toMatch(/^[0-9a-f]{16}$/);
    expect(isVapidPair(pair.publicKey, pair.privateKey)).toBe(true);
    expect(isVapidPair(pair.publicKey, '')).toBe(false);
    expect(isVapidPair('', pair.privateKey)).toBe(false);
  });
});
