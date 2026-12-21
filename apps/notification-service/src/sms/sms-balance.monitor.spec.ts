import {
  NotificationPriority,
  isKnownNotificationType,
  resolveNotificationDefaults,
} from '@app/common';
import { SMS_SETTINGS_LINK, SmsBalanceMonitor } from './sms-balance.monitor';
import { SmsConfigService } from './sms-config.service';
import { SmsProviderError } from './sms.port';

/**
 * 8auPBa1O #7 / TC13 — provayder balansi chegaradan tushsa admin inboxiga
 * HIGH (2026-12-20: ilgari CRITICAL). `inbox.dispatch` mock'i dispatch'ning HAQIQIY reyestr darvozasini
 * takrorlaydi (notification-inbox.service.ts: `isKnownNotificationType` —
 * katalogda yo'q tur → 400). Real SMS/provayder yo'q: adapter soxta.
 */
const tashkent = (iso: string) => new Date(`${iso}+05:00`);

describe('SmsBalanceMonitor (8auPBa1O TC13)', () => {
  let env: Record<string, unknown>;
  let adapter: { provider: string; getBalance: jest.Mock };
  let otpAdapter: { provider: string; getBalance: jest.Mock } | null;
  let dispatched: Array<Record<string, any>>;
  let inbox: { dispatch: jest.Mock };
  /** Rol (superadmin + admin) dispatch'i qator yozgan id'lar — sukut: env'dagi 7 va 8 ham admin. */
  let roleRecipients: string[];
  let outbox: { dlrHealth: jest.Mock; countWaiting: jest.Mock };

  const make = () => {
    const config = { get: (key: string) => env[key] };
    return new SmsBalanceMonitor(
      new SmsConfigService(config as never),
      config as never,
      {
        resolve: jest.fn((profile: string) =>
          Promise.resolve(profile === 'otp' ? otpAdapter : adapter),
        ),
      } as never,
      {} as never,
      inbox as never,
      outbox as never,
    );
  };

  beforeEach(() => {
    env = {
      SMS_ENABLED: 'true',
      SMS_BALANCE_ALERT_THRESHOLD: '50000',
      SMS_ALERT_RECIPIENT_IDS: '7, 8,abc',
    };
    adapter = {
      provider: 'eskiz',
      getBalance: jest.fn().mockResolvedValue(12_000),
    };
    // OTP akkaunti sukut bo'yicha yo'q (ataylab o'chiq bo'lishi mumkin).
    otpAdapter = null;
    outbox = {
      dlrHealth: jest.fn().mockResolvedValue({ accepted: 0, reported: 0 }),
      countWaiting: jest.fn().mockResolvedValue(0),
    };
    dispatched = [];
    roleRecipients = ['1', '7', '8'];
    inbox = {
      dispatch: jest.fn((dto: Record<string, any>) => {
        if (!isKnownNotificationType(dto.type)) {
          return Promise.reject(
            new Error(`400: unknown notification type ${dto.type}`),
          );
        }
        dispatched.push(dto);
        // Haqiqiy javob shakli: successRes({ recipient_ids, … }).
        return Promise.resolve({
          statusCode: 201,
          data: {
            recipient_ids: dto.roles ? roleRecipients : dto.recipient_ids,
          },
        });
      }),
    };
  });

  it('balans chegaradan past → admin inboxiga HIGH (tur katalogda — dispatch 400 bermaydi)', async () => {
    const now = tashkent('2026-10-14T10:00:00');
    expect(await make().check(now)).toBe('alerted');
    expect(dispatched).toHaveLength(1);
    const [dto] = dispatched;
    expect(dto).toMatchObject({
      type: 'sms.balance_low',
      // 2026-12-19 BE-9: superadmin ham (ilgari faqat admin).
      roles: ['superadmin', 'admin'],
      // Bosilganda — «SMS sozlamalari» (faqat superadmin / admin ochadi).
      link: '/notifications/sms',
      group_key: 'sms:balance_low:2026-10-14',
      data: { day: '2026-10-14', balance: 12_000, threshold: 50_000 },
    });
    // 7 va 8 — admin, rol dispatch'ida olgan: ikkinchi marta yuborilmaydi.
    expect(dto).not.toHaveProperty('recipient_ids');
    expect(dto.body).toContain('eskiz');
    // Ustuvorlik va kanallar — katalogdan (yuboruvchi qattiq yozmaydi).
    expect(dto).not.toHaveProperty('priority');
    expect(
      resolveNotificationDefaults({ type: 'sms.balance_low' }).priority,
    ).toBe(NotificationPriority.HIGH);
  });

  it('SMS_ALERT_RECIPIENT_IDS da boshqa rol — havolasiz alohida dispatch (sahifa unga yopiq), admin takrorlanmaydi', async () => {
    // 7 — admin (rol dispatch'ida oldi), 8 — boshqa rol.
    roleRecipients = ['1', '7'];
    expect(await make().check(tashkent('2026-10-14T10:00:00'))).toBe(
      'alerted',
    );
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]).toMatchObject({
      roles: ['superadmin', 'admin'],
      link: SMS_SETTINGS_LINK,
    });
    expect(dispatched[1]).toMatchObject({
      type: 'sms.balance_low',
      recipient_ids: ['8'],
      group_key: 'sms:balance_low:2026-10-14',
    });
    expect(dispatched[1]).not.toHaveProperty('link');
    expect(dispatched[1]).not.toHaveProperty('roles');
  });

  it('qo‘shimcha qabul qiluvchiga yuborilmasa ham kun belgilanadi (asosiy auditoriya oldi)', async () => {
    roleRecipients = ['1'];
    inbox.dispatch
      .mockImplementationOnce((dto: Record<string, any>) => {
        dispatched.push(dto);
        return Promise.resolve({ data: { recipient_ids: ['1'] } });
      })
      .mockRejectedValueOnce(new Error('400: not found'));
    const monitor = make();
    const now = tashkent('2026-10-14T10:00:00');
    expect(await monitor.check(now)).toBe('alerted');
    expect(await monitor.check(now)).toBe('already_alerted');
  });

  it('Toshkent kuniga BIR marta: o‘sha kun qayta tekshiruv — already_alerted, ertasi — yana', async () => {
    const monitor = make();
    expect(await monitor.check(tashkent('2026-10-14T10:00:00'))).toBe(
      'alerted',
    );
    expect(await monitor.check(tashkent('2026-10-14T23:30:00'))).toBe(
      'already_alerted',
    );
    // Toshkent 00:10 = UTC 19:10 (oldingi sana) — baribir YANGI Toshkent kuni.
    expect(await monitor.check(tashkent('2026-10-15T00:10:00'))).toBe(
      'alerted',
    );
    expect(dispatched.map((dto) => dto.group_key)).toEqual([
      'sms:balance_low:2026-10-14',
      'sms:balance_low:2026-10-15',
    ]);
  });

  it('balans yetarli → ogohlantirish yo‘q', async () => {
    adapter.getBalance.mockResolvedValue(50_000);
    expect(await make().check()).toBe('ok');
    expect(inbox.dispatch).not.toHaveBeenCalled();
  });

  it('SMS o‘chiq → tekshirilmaydi (provayderga so‘rov ham yo‘q)', async () => {
    env.SMS_ENABLED = 'false';
    expect(await make().check()).toBe('skipped');
    expect(adapter.getBalance).not.toHaveBeenCalled();
  });

  it('chegara sozlanmagan → balans solishtirilmaydi, lekin akkaunt ishlashi tekshiriladi', async () => {
    env.SMS_BALANCE_ALERT_THRESHOLD = '';
    expect(await make().check()).toBe('ok');
    expect(adapter.getBalance).toHaveBeenCalled();
    expect(inbox.dispatch).not.toHaveBeenCalled();
  });

  describe('2026-12-19 tekshiruvi (BE-8, BE-9)', () => {
    const now = tashkent('2026-10-14T10:00:00');

    it('OTP akkaunti ham tekshiriladi: ikkalasi past bo‘lsa — bitta ogohlantirishda ikkalasi', async () => {
      otpAdapter = {
        provider: 'eskiz',
        getBalance: jest.fn().mockResolvedValue(3_000),
      };
      expect(await make().check(now)).toBe('alerted');
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0].body).toContain('asosiy');
      expect(dispatched[0].body).toContain('OTP');
      expect(dispatched[0].data).toMatchObject({ balance: 3_000 });
    });

    it('faqat OTP akkaunti past — baribir ogohlantiriladi (ilgari ko‘rilmasdi)', async () => {
      adapter.getBalance.mockResolvedValue(900_000);
      otpAdapter = {
        provider: 'eskiz',
        getBalance: jest.fn().mockResolvedValue(3_000),
      };
      expect(await make().check(now)).toBe('alerted');
      expect(dispatched[0].body).toMatch(/OTP\) balansi: 3/);
    });

    it('login/parol xato (`account`) → sms.account_error, logda qolib ketmaydi', async () => {
      adapter.getBalance.mockRejectedValue(
        new SmsProviderError(
          'Eskiz login: "Incorrect email or password"',
          true,
          401,
          undefined,
          'account',
        ),
      );
      expect(await make().check(now)).toBe('alerted');
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        type: 'sms.account_error',
        roles: ['superadmin', 'admin'],
        link: SMS_SETTINGS_LINK,
        group_key: 'sms:account_error:2026-10-14',
      });
      expect(dispatched[0].body).toContain('Incorrect email or password');
    });

    it('akkaunt kiritilmagan, lekin navbat bo‘sh (prod: SMS yoqiq, akkaunt yo‘q) — jim', async () => {
      adapter = null as never;
      expect(await make().check(now)).toBe('ok');
      expect(outbox.countWaiting).toHaveBeenCalledWith('default');
      expect(outbox.countWaiting).toHaveBeenCalledWith('otp');
      expect(inbox.dispatch).not.toHaveBeenCalled();
    });

    it('akkaunt kiritilmagan va SMS navbatda kutyapti → sms.account_error (OTP ham)', async () => {
      adapter = null as never;
      outbox.countWaiting.mockImplementation((profile: string) =>
        Promise.resolve(profile === 'otp' ? 2 : 5),
      );
      expect(await make().check(now)).toBe('alerted');
      expect(dispatched.map((dto) => dto.type)).toEqual(['sms.account_error']);
      expect(dispatched[0].body).toContain(
        'asosiy: akkaunt kiritilmagan, 5 ta SMS navbatda',
      );
      expect(dispatched[0].body).toContain(
        'OTP: akkaunt kiritilmagan, 2 ta SMS navbatda',
      );
      expect(dispatched[0].data).toMatchObject({
        profiles: ['default', 'otp'],
      });
    });

    it('vaqtinchalik xato (5xx/tarmoq) — ogohlantirish yo‘q, keyingi soatda yana', async () => {
      adapter.getBalance.mockRejectedValue(
        new SmsProviderError('Eskiz: HTTP 502', true, 502),
      );
      expect(await make().check(now)).toBe('ok');
      expect(inbox.dispatch).not.toHaveBeenCalled();
    });

    it('DLR kelmayapti (≥10 qabul qilingan, 0 hisobot) → sms.dlr_missing', async () => {
      adapter.getBalance.mockResolvedValue(900_000);
      outbox.dlrHealth.mockResolvedValue({ accepted: 25, reported: 0 });
      expect(await make().check(now)).toBe('alerted');
      expect(outbox.dlrHealth).toHaveBeenCalledWith(now);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        type: 'sms.dlr_missing',
        link: SMS_SETTINGS_LINK,
        group_key: 'sms:dlr_missing:2026-10-14',
        data: { accepted: 25 },
      });
    });

    it('DLR: kam namuna yoki hech bo‘lmasa bitta hisobot bor — ogohlantirish yo‘q', async () => {
      adapter.getBalance.mockResolvedValue(900_000);
      outbox.dlrHealth.mockResolvedValue({ accepted: 9, reported: 0 });
      expect(await make().check(now)).toBe('ok');
      outbox.dlrHealth.mockResolvedValue({ accepted: 300, reported: 1 });
      expect(await make().check(now)).toBe('ok');
      expect(inbox.dispatch).not.toHaveBeenCalled();
    });

    it('har tur kuniga bir martadan, bir-biriga xalal bermaydi', async () => {
      outbox.dlrHealth.mockResolvedValue({ accepted: 25, reported: 0 });
      const monitor = make();
      expect(await monitor.check(now)).toBe('alerted');
      expect(dispatched.map((dto) => dto.type)).toEqual([
        'sms.balance_low',
        'sms.dlr_missing',
      ]);
      expect(await monitor.check(tashkent('2026-10-14T18:00:00'))).toBe(
        'already_alerted',
      );
      expect(dispatched).toHaveLength(2);
    });

    it('yangi turlar katalogda: HIGH / NORMAL', () => {
      expect(
        resolveNotificationDefaults({ type: 'sms.account_error' }).priority,
      ).toBe(NotificationPriority.HIGH);
      expect(
        resolveNotificationDefaults({ type: 'sms.dlr_missing' }).priority,
      ).toBe(NotificationPriority.NORMAL);
    });
  });

  it('dispatch yiqilsa kun "ogohlantirilgan" deb belgilanmaydi — keyingi tekshiruv qayta urinadi', async () => {
    inbox.dispatch.mockRejectedValueOnce(new Error('rmq down'));
    const monitor = make();
    const now = tashkent('2026-10-14T10:00:00');
    await expect(monitor.check(now)).rejects.toThrow('rmq down');
    expect(await monitor.check(now)).toBe('alerted');
  });
});
