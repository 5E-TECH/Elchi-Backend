import {
  SmsBlockedError,
  SmsGateService,
  smsQuotaStream,
  tashkentMinuteOfDay,
} from './sms-gate.service';
import { SmsConfigService } from './sms-config.service';

const config = (env: Record<string, unknown>) =>
  new SmsConfigService({ get: (key: string) => env[key] } as never);

/** Toshkent devor vaqti → UTC Date (Toshkent = UTC+5, yozgi vaqt yo'q). */
const tashkent = (iso: string) => new Date(`${iso}+05:00`);

describe('SmsGateService', () => {
  let outbox: { count: jest.Mock };
  const gate = (env: Record<string, unknown>) =>
    new SmsGateService(config(env), outbox as never);

  beforeEach(() => {
    outbox = { count: jest.fn().mockResolvedValue(0) };
  });

  it('kill-switch: SMS_ENABLED=false → blocked with a clear reason, nothing counted', async () => {
    await expect(gate({}).assertCanEnqueue(1)).rejects.toMatchObject({
      reason: 'sms_disabled',
    });
    expect(outbox.count).not.toHaveBeenCalled();
  });

  it('SMS_MAX_FANOUT applies (not MAX_FANOUT=5000) and is an ERROR, not a silent cut', async () => {
    const error = await gate({ SMS_ENABLED: 'true', SMS_MAX_FANOUT: '200' })
      .assertCanEnqueue(201)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SmsBlockedError);
    expect(error).toMatchObject({
      reason: 'fanout_exceeded',
      details: { requested: 201, max: 200 },
    });
  });

  it('daily cap is fail-closed and counted from the start of the Tashkent day', async () => {
    outbox.count.mockResolvedValue(499);
    const now = tashkent('2026-10-06T02:00:00');
    const g = gate({ SMS_ENABLED: 'true', SMS_DAILY_CAP: '500' });
    await expect(g.assertCanEnqueue(1, now)).resolves.toBeUndefined();
    await expect(g.assertCanEnqueue(2, now)).rejects.toMatchObject({
      reason: 'daily_cap_exceeded',
    });
    const where = outbox.count.mock.calls[0][0].where[0].created_at;
    // Toshkent 00:00 = UTC 19:00 oldingi kun — UTC yarim tuni EMAS.
    expect(where.value).toEqual(new Date('2026-10-05T19:00:00Z'));
  });

  describe('2026-12-19 BE-7', () => {
    const now = tashkent('2026-10-06T12:00:00');
    const usedBy = (general: number, promo: number) =>
      outbox.count.mockImplementation(
        ({ where }: { where: Array<{ message_class: unknown }> }) =>
          Promise.resolve(where[0].message_class === 'promo' ? promo : general),
      );

    it('provayderga YETMAGAN yiqilgan qatorlar kvotani yemaydi (status≠failed YOKI sent_at bor)', async () => {
      await gate({ SMS_ENABLED: 'true' }).usedToday(now);
      const where = outbox.count.mock.calls[0][0].where;
      expect(where).toHaveLength(2);
      expect(where[0].status).toMatchObject({ type: 'not', value: 'failed' });
      expect(where[1].sent_at).toMatchObject({ type: 'not' });
      expect(where[1].sent_at.child).toMatchObject({ type: 'isNull' });
    });

    it('reklama umumiy kvotaning yarmidan oshmaydi (sukut) — buyurtma SMS’lariga joy qoladi', async () => {
      usedBy(5, 5);
      const g = gate({ SMS_ENABLED: 'true', SMS_DAILY_CAP: '10' });
      const error = await g
        .assertCanEnqueue(1, now, undefined, 'general', 1)
        .catch((e: unknown) => e);
      expect(error).toMatchObject({
        reason: 'daily_cap_exceeded',
        details: { used: 5, requested: 1, cap: 5, stream: 'promo' },
      });
      expect((error as Error).message).toContain('SMS_PROMO_DAILY_CAP');
      // Xizmat SMS'i (promo yo'q) — o'tadi.
      await expect(
        g.assertCanEnqueue(1, now, undefined, 'general', 0),
      ).resolves.toBeUndefined();
    });

    it('SMS_PROMO_DAILY_CAP sozlansa — o‘sha, lekin umumiy kvotadan katta emas', () => {
      expect(
        config({ SMS_DAILY_CAP: '10', SMS_PROMO_DAILY_CAP: '8' }).promoDailyCap,
      ).toBe(8);
      expect(
        config({ SMS_DAILY_CAP: '10', SMS_PROMO_DAILY_CAP: '50' })
          .promoDailyCap,
      ).toBe(10);
      expect(config({}).promoDailyCap).toBe(250);
    });
  });

  describe('rkz0yBxr — OTP alohida kvota oqimi', () => {
    it('security sinfi `otp` oqimiga, qolganlari `general` ga tushadi', () => {
      expect(smsQuotaStream('security')).toBe('otp');
      expect(smsQuotaStream('promo')).toBe('general');
      expect(smsQuotaStream('transactional')).toBe('general');
    });

    it('umumiy kvota OTP qatorlarini SANAMAYDI, OTP kvotasi faqat OTP ni sanaydi', async () => {
      const g = gate({ SMS_ENABLED: 'true' });
      await g.usedToday(new Date(), undefined, 'general');
      await g.usedToday(new Date(), undefined, 'otp');
      const general = outbox.count.mock.calls[0][0].where[0].message_class;
      const otp = outbox.count.mock.calls[1][0].where[0].message_class;
      // Not(In(['security'])) va In(['security']).
      expect(general.type).toBe('not');
      expect(general.child.type).toBe('in');
      expect(general.value).toEqual(['security']);
      expect(otp.type).toBe('in');
      expect(otp.value).toEqual(['security']);
    });

    it('umumiy kvota to‘la (500/500) — OTP o‘z chegarasi (SMS_OTP_DAILY_CAP) bilan o‘tadi', async () => {
      const g = gate({
        SMS_ENABLED: 'true',
        SMS_DAILY_CAP: '500',
        SMS_OTP_DAILY_CAP: '50',
      });
      outbox.count.mockImplementation(({ where }) =>
        Promise.resolve(where[0].message_class.type === 'not' ? 500 : 49),
      );
      await expect(
        g.assertCanEnqueue(1, new Date(), undefined, 'general'),
      ).rejects.toMatchObject({ reason: 'daily_cap_exceeded' });
      await expect(
        g.assertCanEnqueue(1, new Date(), undefined, 'otp'),
      ).resolves.toBeUndefined();
      await expect(
        g.assertCanEnqueue(2, new Date(), undefined, 'otp'),
      ).rejects.toMatchObject({
        reason: 'daily_cap_exceeded',
        details: { stream: 'otp', cap: 50, used: 49 },
      });
    });

    it('SMS_OTP_DAILY_CAP berilmasa sukut 500 (umumiy kvotadan mustaqil)', () => {
      const g = gate({ SMS_ENABLED: 'true', SMS_DAILY_CAP: '3' });
      expect(g.dailyCapFor('otp')).toBe(500);
      expect(g.dailyCapFor('general')).toBe(3);
    });
  });

  it('Tashkent minute-of-day uses the fixed +5 offset', () => {
    expect(tashkentMinuteOfDay(tashkent('2026-10-06T19:00:00'))).toBe(19 * 60);
    expect(tashkentMinuteOfDay(tashkent('2026-10-06T00:30:00'))).toBe(30);
  });

  describe('promo quiet window (18:00–09:00 Tashkent)', () => {
    const g = () => gate({ SMS_ENABLED: 'true' });

    it('promo at 19:00 is moved (not dropped) to 09:00 next day', () => {
      expect(g().scheduleFor('promo', tashkent('2026-10-06T19:00:00'))).toEqual(
        tashkent('2026-10-07T09:00:00'),
      );
    });

    it('promo at 03:00 goes out at 09:00 the same day', () => {
      expect(g().scheduleFor('promo', tashkent('2026-10-07T03:00:00'))).toEqual(
        tashkent('2026-10-07T09:00:00'),
      );
    });

    it('promo at 10:00 goes right away', () => {
      const now = tashkent('2026-10-06T10:00:00');
      expect(g().scheduleFor('promo', now)).toEqual(now);
    });

    it('transactional and security (OTP) ignore the window — night OTP works', () => {
      const night = tashkent('2026-10-06T23:30:00');
      expect(g().scheduleFor('transactional', night)).toEqual(night);
      expect(g().scheduleFor('security', night)).toEqual(night);
    });

    it('the window is configurable (NOTIF_PROMO_QUIET_HOURS)', () => {
      const custom = gate({
        SMS_ENABLED: 'true',
        NOTIF_PROMO_QUIET_HOURS: '21:00-08:00',
      });
      const at2030 = tashkent('2026-10-06T20:30:00');
      expect(custom.scheduleFor('promo', at2030)).toEqual(at2030);
      expect(
        custom.scheduleFor('promo', tashkent('2026-10-06T21:30:00')),
      ).toEqual(tashkent('2026-10-07T08:00:00'));
    });
  });
});
