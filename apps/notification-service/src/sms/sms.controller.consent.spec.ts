import { RpcException } from '@nestjs/microservices';
import { SmsConsentLockedError } from './sms-consent.service';
import { SmsController } from './sms.controller';

/**
 * 2026-12-19 bildirishnoma/SMS tekshiruvi — BE-11 (havolani ochish obunadan
 * chiqarmaydi) va BE-20 (mijoz o'zi chiqqan raqamga operator rozilik bera
 * olmaydi → 409). RMQ konteksti va xizmatlar — mock.
 */
describe('SmsController — opt-out va rozilik (BE-11, BE-20)', () => {
  let consent: {
    verifyOptOutToken: jest.Mock;
    selfOptOut: jest.Mock;
    grant: jest.Mock;
  };
  const rmq = { ack: jest.fn(), nackForError: jest.fn() };
  const context = { getPattern: () => 'test' } as never;

  const make = () =>
    new SmsController(
      rmq as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      consent as never,
      {} as never,
      {} as never,
      {} as never,
    );

  beforeEach(() => {
    consent = {
      verifyOptOutToken: jest.fn().mockReturnValue('+998901111111'),
      selfOptOut: jest.fn().mockResolvedValue(undefined),
      grant: jest.fn(),
    };
  });

  it('dry_run (havolani ochish) — faqat tekshiradi, obunadan CHIQARMAYDI', async () => {
    await expect(
      make().optOut({ token: 't', dry_run: true }, context),
    ).resolves.toEqual({ valid: true });
    expect(consent.selfOptOut).not.toHaveBeenCalled();
  });

  it('tugma (dry_run yo‘q) — mijozning o‘zi chiqdi (belgi-qator bilan)', async () => {
    await expect(make().optOut({ token: 't' }, context)).resolves.toEqual({
      unsubscribed: true,
    });
    expect(consent.selfOptOut).toHaveBeenCalledWith('+998901111111');
  });

  it('noto‘g‘ri token — 404, hech narsa o‘zgarmaydi', async () => {
    consent.verifyOptOutToken.mockReturnValue(null);
    await expect(
      make().optOut({ token: 'bad', dry_run: true }, context),
    ).rejects.toBeInstanceOf(RpcException);
    expect(consent.selfOptOut).not.toHaveBeenCalled();
  });

  it('o‘zi chiqqan raqamga rozilik — 409 (400 emas)', async () => {
    consent.grant.mockRejectedValue(new SmsConsentLockedError('qulf'));
    const error = await make()
      .grantConsent({ phone: '+998901111111', source: 'operator' }, context)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toMatchObject({
      statusCode: 409,
    });
  });
});
