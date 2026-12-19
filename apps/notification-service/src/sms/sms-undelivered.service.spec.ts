import {
  SMS_RETRY_MAX_AGE_MS,
  smsNotRetryableReason,
  smsUndeliveredReason,
} from './sms-undelivered.service';

// 2026-12-19 tekshiruv BE-10: sabab kodi va qayta yuborish qoidasi.
describe('BE-10 — yetkazilmagan SMS sababi', () => {
  it.each([
    ['cancelled: campaign cancelled', 'cancelled'],
    ["Reklama uchun rozilik yo'q", 'no_consent'],
    ["OTP kodi muddati o'tdi — yuborilmadi", 'otp_expired'],
    [
      "timeout — reklama qayta yuborilmaydi (yetgan bo'lishi mumkin)",
      'maybe_delivered',
    ],
    ['DLR: REJECTED', 'not_delivered'],
    ['Eskiz 500: Internal error', 'provider_error'],
    [null, 'provider_error'],
  ])('%p → %s', (error, reason) => {
    expect(smsUndeliveredReason(error)).toBe(reason);
  });
});

describe('BE-10 — qayta yuborish mumkinmi', () => {
  const now = new Date('2026-12-19T10:00:00Z');
  const base = {
    message_class: 'transactional' as const,
    reason: 'not_delivered' as const,
    created_at: new Date('2026-12-19T08:00:00Z'),
    retried_id: null,
  };

  it('tranzaksion, DLR rad etgan, yangi — mumkin', () => {
    expect(smsNotRetryableReason(base, now)).toBeNull();
    expect(
      smsNotRetryableReason({ ...base, reason: 'provider_error' }, now),
    ).toBeNull();
  });

  it('OTP/parol — hech qachon', () => {
    expect(
      smsNotRetryableReason({ ...base, message_class: 'security' }, now),
    ).toBe('security');
  });

  it.each([
    'cancelled',
    'no_consent',
    'otp_expired',
    'maybe_delivered',
  ] as const)('%s — yo‘q', (reason) => {
    expect(smsNotRetryableReason({ ...base, reason }, now)).toBe('reason');
  });

  it('allaqachon qayta yuborilgan — yo‘q', () => {
    expect(smsNotRetryableReason({ ...base, retried_id: '9' }, now)).toBe(
      'already_retried',
    );
  });

  it('3 kundan eski — yo‘q', () => {
    expect(
      smsNotRetryableReason(
        {
          ...base,
          created_at: new Date(now.getTime() - SMS_RETRY_MAX_AGE_MS - 1000),
        },
        now,
      ),
    ).toBe('too_old');
  });
});
