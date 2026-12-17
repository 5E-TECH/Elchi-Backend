import {
  rollbackCreditNote,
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
});
