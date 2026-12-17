import {
  ORDER_ROLLBACK_REASON_CODES,
  ORDER_ROLLBACK_REASON_MESSAGES,
  resolveOrderRollbackReason,
} from './order-rollback';

describe('resolveOrderRollbackReason (ega 2026-12-18)', () => {
  it('kod tanlanmagan / bo‘sh — «Qaytarish sababini tanlang»', () => {
    for (const reason of [undefined, null, '', '  ', 5]) {
      expect(resolveOrderRollbackReason({ reason })).toEqual({
        ok: false,
        message: ORDER_ROLLBACK_REASON_MESSAGES.required,
      });
    }
  });

  it('ro‘yxatda yo‘q kod — 400 matni', () => {
    expect(resolveOrderRollbackReason({ reason: 'whatever' })).toEqual({
      ok: false,
      message: ORDER_ROLLBACK_REASON_MESSAGES.invalid,
    });
  });

  it('ro‘yxatdagi kod — matn shu yorliq; izoh ixtiyoriy, bo‘shliqlar siqiladi', () => {
    expect(resolveOrderRollbackReason({ reason: 'mistake' })).toEqual({
      ok: true,
      reason: { code: 'mistake', comment: null, text: 'Adashib bosildi' },
    });
    expect(
      resolveOrderRollbackReason({
        reason: ' WRONG_AMOUNT ',
        reason_comment: '  narx   150 000 edi ',
      }),
    ).toEqual({
      ok: true,
      reason: {
        code: 'wrong_amount',
        comment: 'narx 150 000 edi',
        text: "Summa yoki mahsulot noto'g'ri kiritildi — narx 150 000 edi",
      },
    });
  });

  it('«Boshqa» — izoh majburiy (≥3 belgi), matn «Boshqa: …»', () => {
    for (const reason_comment of [undefined, '', '  ', 'ab']) {
      expect(
        resolveOrderRollbackReason({ reason: 'other', reason_comment }),
      ).toEqual({
        ok: false,
        message: ORDER_ROLLBACK_REASON_MESSAGES.commentRequired,
      });
    }
    expect(
      resolveOrderRollbackReason({
        reason: 'other',
        reason_comment: 'Mijoz ertaga oladi',
      }),
    ).toEqual({
      ok: true,
      reason: {
        code: 'other',
        comment: 'Mijoz ertaga oladi',
        text: 'Boshqa: Mijoz ertaga oladi',
      },
    });
  });

  it('izoh 300 belgidan uzun — rad', () => {
    expect(
      resolveOrderRollbackReason({
        reason: 'mistake',
        reason_comment: 'x'.repeat(301),
      }),
    ).toEqual({
      ok: false,
      message: ORDER_ROLLBACK_REASON_MESSAGES.commentTooLong,
    });
  });

  it('kodlar ro‘yxati (FE va bot shu kodlarni yuboradi)', () => {
    expect(ORDER_ROLLBACK_REASON_CODES).toEqual([
      'mistake',
      'wrong_order',
      'wrong_amount',
      'customer_changed_mind',
      'other',
    ]);
  });
});
