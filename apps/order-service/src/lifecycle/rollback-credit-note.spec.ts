import {
  rollbackCreditNote,
  rollbackHistoryComment,
  signedRollbackMoney,
  withRollbackCreditNote,
} from './rollback-credit-note';

/**
 * Ega 2026-12-18: qaytarishda daftarga yozilgan kredit kassa tarixidagi
 * «Tuzatish» qatori izohida aniq summa bilan ko'rinadi.
 */
describe('rollbackCreditNote — kassa tarixidagi kredit matni', () => {
  it('⭐ kuryer: topshirgan pul — kredit, keyingi topshirishdan ayriladi', () => {
    expect(rollbackCreditNote('courier', 220000)).toBe(
      "Kredit 220 000 so'm: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi",
    );
  });

  it('⭐ filial va market', () => {
    expect(rollbackCreditNote('branch', 15000)).toBe(
      "Kredit 15 000 so'm: filial bu buyurtma bo'yicha to'lagan — keyingi to'lovdan ayriladi",
    );
    expect(rollbackCreditNote('market', 205000)).toBe(
      "205 000 so'm bu buyurtma uchun oldin olingan — keyingi to'lovdan ushlab qolinadi",
    );
  });

  it('manfiy summa (sotuvda tarif narxdan katta bo`lgan) — qarz yo`nalishi', () => {
    expect(rollbackCreditNote('courier', -5000)).toBe(
      "Qarz 5 000 so'm: keyingi topshirishga qo'shiladi",
    );
    expect(rollbackCreditNote('branch', -5000)).toBe(
      "Qarz 5 000 so'm: keyingi to'lovga qo'shiladi",
    );
    expect(rollbackCreditNote('market', -5000)).toBe(
      "5 000 so'm keyingi to'lovga qo'shiladi",
    );
  });

  it('qaytarish xabaridagi summa: ajratilgan, manfiy ishora saqlanadi', () => {
    expect(signedRollbackMoney(100000)).toBe("100 000 so'm");
    expect(signedRollbackMoney(1250000)).toBe("1 250 000 so'm");
    expect(signedRollbackMoney(-5000)).toBe("-5 000 so'm");
    expect(signedRollbackMoney(0)).toBe("0 so'm");
    expect(signedRollbackMoney(-0.4)).toBe("0 so'm");
  });

  it('0 / noto`g`ri summa — matn yo`q, izoh o`zgarmaydi', () => {
    expect(rollbackCreditNote('courier', 0)).toBe('');
    expect(rollbackCreditNote('courier', 0.4)).toBe('');
    expect(rollbackCreditNote('courier', Number.NaN)).toBe('');
    expect(withRollbackCreditNote('[ROLLBACK] Sabab: X', 'courier', 0)).toBe(
      '[ROLLBACK] Sabab: X',
    );
  });

  it('`[ROLLBACK]` boshi saqlanadi (finance bog`lash va FE belgisi shundan)', () => {
    const comment = withRollbackCreditNote(
      '[ROLLBACK] Sabab: Adashib bosildi',
      'courier',
      1000,
    );
    expect(comment.startsWith('[ROLLBACK]')).toBe(true);
    expect(comment).toBe(
      "[ROLLBACK] Sabab: Adashib bosildi · Kredit 1 000 so'm: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi",
    );
  });

  it('⭐ ega «Izohga yozilsin»: izohda buyurtma raqami, sabab va buyurtma izohi', () => {
    expect(
      rollbackHistoryComment({
        orderId: 641,
        reasonText: 'Adashib bosildi',
        orderComment: null,
      }),
    ).toBe('[ROLLBACK] EL-100641 · Sabab: Adashib bosildi');
    expect(
      rollbackHistoryComment({
        orderId: '641',
        reasonText: 'Boshqa: mijoz ertaga oladi',
        orderComment: ' Eshik oldida ',
      }),
    ).toBe(
      '[ROLLBACK] EL-100641 · Sabab: Boshqa: mijoz ertaga oladi · Eshik oldida',
    );
    // Sababsiz (eski chaqiruv) va raqamsiz — bo'sh bo'laklar tashlanadi.
    expect(rollbackHistoryComment({ orderId: 641 })).toBe(
      '[ROLLBACK] EL-100641',
    );
    expect(rollbackHistoryComment({ orderId: null, orderComment: 'x' })).toBe(
      '[ROLLBACK] x',
    );
    expect(
      withRollbackCreditNote(
        rollbackHistoryComment({ orderId: 641, reasonText: 'Adashib bosildi' }),
        'courier',
        120000,
      ),
    ).toBe(
      "[ROLLBACK] EL-100641 · Sabab: Adashib bosildi · Kredit 120 000 so'm: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi",
    );
  });
});
