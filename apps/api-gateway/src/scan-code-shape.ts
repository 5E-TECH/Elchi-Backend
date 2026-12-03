/**
 * QR 404 DIAGNOSTIKASI (prod o'lchovi 2026-12-03).
 *
 * Gateway logida `GET /orders/qr-code/:token` so'rovlarining 43% i 404 edi
 * va 111 marta 404 dan ~2 s keyin muvaffaqiyatli qabul kelgan («1-skan xato,
 * 2-skan ishlaydi»). Logda token yashirilgan (`sanitizeLogUrl`), shuning uchun
 * nima skanerlangani — kesilgan Elchi tokeni, marketplace yoki market yorlig'i,
 * mahsulot shtrix-kodi — noma'lum qolgan edi.
 *
 * Bu yerda faqat kodning SHAKLI aniqlanadi: uzunligi, turi va harf registri.
 * Kodning o'zi logga YOZILMAYDI (buyurtma tokeni — havola kaliti).
 * Elchi buyurtma tokeni — 24 belgili kichik hex (`generateCustomToken`).
 */
export const ORDER_TOKEN_LENGTH = 24;

export type ScanCodeKind =
  /** 24 hex — to'liq buyurtma tokeni ko'rinishi (o'chirilgan buyurtma yoki boshqa muhit yorlig'i). */
  | 'order_token'
  /** hex, 24 dan qisqa — kesilgan token (skaner boshini yoki oxirini yo'qotgan). */
  | 'hex_short'
  /** hex, 24 dan uzun — ikki skan qo'shilib ketgan. */
  | 'hex_long'
  /** faqat raqam — mahsulot shtrix-kodi (EAN), marketplace yoki buyurtma raqami. */
  | 'digits'
  /** harfli prefiks va «-»: `POST-`, `BTB-`, `BTR-`, `CANCEL-`, `MCR-` … */
  | 'prefixed'
  /** havola (boshqa sayt yoki eski yorliq). */
  | 'url'
  | 'other';

export interface ScanCodeShape {
  len: number;
  kind: ScanCodeKind;
  /** Faqat `prefixed`: prefiks harflari (katta harfda), masalan `POST`. */
  prefix?: string;
  letter_case: 'lower' | 'upper' | 'mixed' | 'none';
  has_space: boolean;
  /** ASCII bo'lmagan belgi (masalan kirill — klaviatura tartibi). */
  non_ascii: boolean;
}

const HEX = /^[0-9a-f]+$/i;
const DIGITS = /^\d+$/;
const PREFIXED = /^([A-Za-z]{2,10})-/;

export function describeScanCodeShape(raw: unknown): ScanCodeShape {
  const value = typeof raw === 'string' ? raw : '';
  const trimmed = value.trim();
  const letters = trimmed.replace(/[^A-Za-z]/g, '');
  const letterCase: ScanCodeShape['letter_case'] = !letters
    ? 'none'
    : letters === letters.toLowerCase()
      ? 'lower'
      : letters === letters.toUpperCase()
        ? 'upper'
        : 'mixed';

  const shape: ScanCodeShape = {
    len: value.length,
    kind: 'other',
    letter_case: letterCase,
    has_space: /\s/.test(value),
    non_ascii: /[^\x20-\x7e]/.test(value),
  };

  const prefixed = PREFIXED.exec(trimmed);
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('/')) {
    shape.kind = 'url';
  } else if (prefixed) {
    shape.kind = 'prefixed';
    shape.prefix = prefixed[1].toUpperCase();
  } else if (DIGITS.test(trimmed)) {
    shape.kind = 'digits';
  } else if (HEX.test(trimmed)) {
    shape.kind =
      trimmed.length === ORDER_TOKEN_LENGTH
        ? 'order_token'
        : trimmed.length < ORDER_TOKEN_LENGTH
          ? 'hex_short'
          : 'hex_long';
  }
  return shape;
}
