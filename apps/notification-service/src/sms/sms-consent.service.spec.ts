import { createHmac } from 'crypto';
import {
  SmsConsentLockedError,
  SmsConsentService,
} from './sms-consent.service';
import { SmsConfigService } from './sms-config.service';

const SECRET = 'a3f9c1e7b2d4085f6e9a1c3b5d7f0e2a4c6b8d0f';
const DAY = 24 * 60 * 60 * 1000;

describe('SmsConsentService', () => {
  let repo: {
    find: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
  };
  const make = (env: Record<string, unknown> = {}) => {
    const all = {
      SMS_DLR_SECRET: SECRET,
      SMS_OPT_OUT_BASE_URL: 'https://api.elchipochta.uz/sms/stop',
      ...env,
    };
    const get = (key: string) => all[key as keyof typeof all];
    return new SmsConsentService(
      repo as never,
      new SmsConfigService({ get } as never),
      { get } as never,
    );
  };
  const now = new Date('2026-10-06T10:00:00Z');
  const row = (extra: Record<string, unknown>) => ({
    phone: '+998901111111',
    customer_id: '7',
    granted: true,
    revoked_at: null,
    granted_at: new Date(now.getTime() - DAY),
    ...extra,
  });

  beforeEach(() => {
    repo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn((v) => Promise.resolve(v)),
      create: jest.fn((v) => v),
    };
  });

  const check = async (
    rows: unknown[],
    recipient = { phone: '+998901111111', customer_id: '7' },
  ) => {
    repo.find.mockResolvedValue(rows);
    return make().partition([recipient], now);
  };

  it('no consent row (unknown) → BLOCKED (fail-closed, not fail-open)', async () => {
    expect((await check([])).blocked).toHaveLength(1);
  });

  it('valid consent → allowed', async () => {
    expect((await check([row({})])).allowed).toHaveLength(1);
  });

  it('revoked consent → blocked', async () => {
    expect((await check([row({ revoked_at: now })])).blocked).toHaveLength(1);
  });

  it('consent older than SMS_CONSENT_TTL_DAYS (365) → blocked', async () => {
    expect(
      (await check([row({ granted_at: new Date(now.getTime() - 400 * DAY) })]))
        .blocked,
    ).toHaveLength(1);
  });

  it('number re-issued to another customer → the old consent does not carry over', async () => {
    expect(
      (
        await check([row({ customer_id: '7' })], {
          phone: '+998901111111',
          customer_id: '99',
        })
      ).blocked,
    ).toHaveLength(1);
  });

  it('a customer-bound consent is not accepted for an unidentified recipient', async () => {
    expect(
      (
        await check([row({ customer_id: '7' })], {
          phone: '+998901111111',
          customer_id: null,
        })
      ).blocked,
    ).toHaveLength(1);
  });

  it('the LATEST record decides (a later revoke wins over an older grant)', async () => {
    const rows = [
      row({ revoked_at: now, granted_at: new Date(now.getTime() - 1000) }),
      row({}),
    ];
    expect((await check(rows)).blocked).toHaveLength(1);
  });

  it('(sVByLMnt) consent is looked up by the NORMALISED phone (+998XXXXXXXXX) whatever the input format', async () => {
    repo.find.mockResolvedValue([row({})]);
    const recipients = [
      { phone: '998901111111', customer_id: '7' },
      { phone: '90 111 11 11', customer_id: '7' },
    ];
    const { allowed, blocked } = await make().partition(recipients, now);
    expect(repo.find.mock.calls[0][0].where.phone.value).toEqual([
      '+998901111111',
    ]);
    // Asl obyektlar qaytadi (chaqiruvchi o'z maydonlarini yo'qotmaydi).
    expect(allowed).toEqual(recipients);
    expect(blocked).toEqual([]);
  });

  it('(sVByLMnt) a phone that does not normalise is BLOCKED and never queried', async () => {
    const { allowed, blocked } = await make().partition(
      [{ phone: '12345', customer_id: '7' }],
      now,
    );
    expect(allowed).toEqual([]);
    expect(blocked).toHaveLength(1);
    expect(repo.find).not.toHaveBeenCalled();
  });

  it('opt-out link: appended to the text, token round-trips, tampering is rejected', () => {
    const service = make();
    const text = service.appendOptOut('Chegirma 20%', '+998901111111');
    expect(text).toMatch(
      /^Chegirma 20%\nRad etish: https:\/\/api\.elchipochta\.uz\/sms\/stop\/[A-Za-z0-9_-]{22}$/,
    );
    const token = text!.split('/').pop()!;
    expect(service.verifyOptOutToken(token)).toBe('+998901111111');
    // Bitta belgi o'zgarsa — boshqa blok, belgi mos kelmaydi.
    const flipped = `${token[0] === 'A' ? 'B' : 'A'}${token.slice(1)}`;
    expect(service.verifyOptOutToken(flipped)).toBeNull();
    expect(service.verifyOptOutToken(`${token}x`)).toBeNull();
    expect(service.verifyOptOutToken('')).toBeNull();
  });

  it('2026-12-19 BE-11: havolada telefon raqami OCHIQ yo‘q; boshqa sir bilan token o‘tmaydi', () => {
    const token = make().optOutToken('+998901111111');
    expect(token).toHaveLength(22);
    expect(token).not.toMatch(/\d{7,}/);
    expect(token).not.toContain('998901111111');
    // Har raqamga — o'z tokeni; deterministik.
    expect(make().optOutToken('+998902222222')).not.toBe(token);
    expect(make().optOutToken('998901111111')).toBe(token);
    expect(
      make({ SMS_DLR_SECRET: 'boshqa-sir-0123456789abcdef' }).verifyOptOutToken(
        token,
      ),
    ).toBeNull();
  });

  it('BE-11: avval yuborilgan eski (v1 `<raqam>.<mac>`) havolalar ishlashda davom etadi', () => {
    const mac = createHmac('sha256', SECRET)
      .update('opt-out:998901111111')
      .digest('base64url')
      .slice(0, 16);
    const service = make();
    expect(service.verifyOptOutToken(`998901111111.${mac}`)).toBe(
      '+998901111111',
    );
    expect(service.verifyOptOutToken(`998902222222.${mac}`)).toBeNull();
  });

  describe('2026-12-19 BE-20: mijozning o‘zi chiqishi', () => {
    it('selfOptOut — faol rozilik bekor + belgi-qator (granted=false, veb-forma)', async () => {
      await make().selfOptOut('998901111111', now);
      expect(repo.update).toHaveBeenCalledWith(
        expect.objectContaining({ phone: '+998901111111', channel: 'sms' }),
        { revoked_at: now },
      );
      expect(repo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          phone: '+998901111111',
          granted: false,
          source: 'veb-forma',
          granted_at: now,
          revoked_at: now,
          evidence: { kind: 'self_opt_out', via: 'sms_link' },
        }),
      );
    });

    it('belgi-qator eng so‘nggi bo‘lsa reklama BLOKLANADI', async () => {
      const blocked = await check([
        row({
          granted: false,
          granted_at: now,
          revoked_at: now,
          evidence: { kind: 'self_opt_out' },
        }),
        row({ granted_at: new Date(now.getTime() - 2 * DAY) }),
      ]);
      expect(blocked.blocked).toHaveLength(1);
    });

    it('o‘zi chiqqan raqamga operator/buyurtma/shartnoma rozilik bera olmaydi (409)', async () => {
      repo.findOne.mockResolvedValue(
        row({
          granted: false,
          granted_at: now,
          revoked_at: now,
          evidence: { kind: 'self_opt_out' },
        }),
      );
      for (const source of ['operator', 'buyurtma', 'shartnoma']) {
        await expect(
          make().grant({ phone: '+998901111111', source }, now),
        ).rejects.toBeInstanceOf(SmsConsentLockedError);
      }
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('mijozning o‘zi (veb-forma) qayta yoqa oladi', async () => {
      repo.findOne.mockResolvedValue(
        row({ granted: false, evidence: { kind: 'self_opt_out' } }),
      );
      await make().grant({ phone: '+998901111111', source: 'veb-forma' }, now);
      expect(repo.save).toHaveBeenCalledWith(
        expect.objectContaining({ granted: true, source: 'veb-forma' }),
      );
    });

    it('oddiy bekor (operator revoke) qulf emas — operator qayta rozilik bera oladi', async () => {
      repo.findOne.mockResolvedValue(row({ revoked_at: now }));
      await make().grant({ phone: '+998901111111', source: 'operator' }, now);
      expect(repo.save).toHaveBeenCalled();
    });
  });

  it('opt-out not configured → null (caller blocks promo)', () => {
    expect(
      make({ SMS_OPT_OUT_BASE_URL: '' }).appendOptOut('x', '+998901111111'),
    ).toBeNull();
  });

  it('revoke normalises the number', async () => {
    await make().revoke('90 111 11 11');
    expect(repo.update.mock.calls[0][0]).toMatchObject({
      phone: '+998901111111',
      channel: 'sms',
    });
  });
});
