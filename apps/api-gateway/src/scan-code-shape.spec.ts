import { describeScanCodeShape } from './scan-code-shape';

/**
 * QR 404 diagnostikasi (prod o'lchovi 2026-12-03): logga kodning o'zi emas,
 * faqat shakli yoziladi — kesilgan token, begona yorliq yoki shtrix-kodni
 * ajratish uchun.
 */
describe('describeScanCodeShape', () => {
  const TOKEN = '3c9d1e0a7b2f4c6d8e0a1b2c';

  it('24 hex — to`liq buyurtma tokeni ko`rinishi', () => {
    expect(describeScanCodeShape(TOKEN)).toEqual({
      len: 24,
      kind: 'order_token',
      letter_case: 'lower',
      has_space: false,
      non_ascii: false,
    });
    expect(describeScanCodeShape(TOKEN.toUpperCase())).toMatchObject({
      kind: 'order_token',
      letter_case: 'upper',
    });
  });

  it('kesilgan token — hex_short, ikki skan qo`shilgani — hex_long', () => {
    expect(describeScanCodeShape(TOKEN.slice(7))).toMatchObject({
      len: 17,
      kind: 'hex_short',
    });
    expect(describeScanCodeShape(TOKEN + TOKEN)).toMatchObject({
      len: 48,
      kind: 'hex_long',
    });
  });

  it('faqat raqam (EAN, marketplace raqami) — digits, registr yo`q', () => {
    expect(describeScanCodeShape('4780001234567')).toMatchObject({
      len: 13,
      kind: 'digits',
      letter_case: 'none',
    });
  });

  it('prefiksli kod — prefiks harflari yoziladi, qolgani yo`q', () => {
    const shape = describeScanCodeShape('POST-ab12cd34ef56gh78ij');
    expect(shape).toMatchObject({ kind: 'prefixed', prefix: 'POST' });
    expect(JSON.stringify(shape)).not.toContain('ab12');
  });

  it('havola, bo`sh joy va kirill belgilar', () => {
    expect(describeScanCodeShape('https://shop.uz/p/48213')).toMatchObject({
      kind: 'url',
    });
    expect(describeScanCodeShape(' 3c9d ')).toMatchObject({
      has_space: true,
      kind: 'hex_short',
    });
    expect(describeScanCodeShape('сфв123')).toMatchObject({
      kind: 'other',
      non_ascii: true,
      letter_case: 'none',
    });
  });

  it('string bo`lmagan qiymat — bo`sh shakl, xato tashlamaydi', () => {
    expect(describeScanCodeShape(undefined)).toMatchObject({
      len: 0,
      kind: 'other',
    });
  });
});
