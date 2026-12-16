import type { RawOrderExtraction } from '@app/common';

/**
 * ALMASHTIRISH SIGNALI — deterministik himoya (ega 2026-12-16, EL-113477).
 *
 * Muammo: model `is_replacement=true` ni matnda almashtirish haqida hech narsa
 * bo'lmasa ham qo'yardi, order-service esa izohga `[ALMASHTIRISH]` yozardi.
 * Sabab — market shablonidagi «Qayta!!!», «Qayta xarid», «Кайта харид»
 * (mijoz YANA xarid qilyapti), model uni «qaytarib olib yangisini» deb
 * tushungan. Prod, 2026-11-16 — 2026-12-16: 12 152 AI buyurtmadan 56 tasiga
 * belgi tushgan, 44 tasi soxta (43 — «qayta», 1 — «Kafolat savdo markazi»
 * mo'ljali), birortasi ham eski buyurtmaga bog'lanmagan.
 *
 * Qoida: rasmsiz matnda almashtirish / nuqson / kafolat so'zining BIRORTASI
 * ham bo'lmasa — modelning `true` i bekor qilinadi. Ro'yxat ataylab KENG
 * (o'zak bo'yicha; lotin, kirill, ruscha va sheva: «alishtirish», «алштрш»):
 * u faqat «so'z umuman yo'q» holatini ushlaydi, haqiqiy almashtirishni
 * to'smaydi. So'z bor-u, baribir almashtirish bo'lmasa (mo'ljal nomi,
 * reklama shabloni) — bu prompt qoidasining ishi.
 *
 * Rasm bo'lsa qo'llanmaydi (so'z rasm ichida bo'lishi mumkin) — chaqiruvchi
 * faqat rasmsiz matn uchun chaqiradi.
 */
const REPLACEMENT_SIGNAL_RE = new RegExp(
  [
    // almashtirish / alishtirish va sheva yozuvlari
    'almash',
    'almsht',
    'alisht',
    'alsht',
    'alishib',
    'alishish',
    'алмаш',
    'алишт',
    'алшт',
    'алишиб',
    'алишиш',
    'замен',
    'обмен',
    'поменя',
    // nuqson
    'brak',
    'брак',
    'nosoz',
    'носоз',
    'buzuq',
    'бузуқ',
    'бузук',
    'buzil',
    'бузил',
    'ishlama',
    'ишлама',
    'defekt',
    'дефект',
    'неисправ',
    'не работает',
    'сломан',
    // kafolat
    'kafolat',
    'кафолат',
    'garant',
    'гарант',
    // «eskisi o'rniga», «qaytarib olib yangisini»
    "o['‘’ʻʼ`]?rniga",
    'ўрнига',
    'урнига',
    'eskisi',
    'эскиси',
    'qaytarib ol',
    'қайтариб ол',
    'кайтариб ол',
    'yangisiga',
    'янгисига',
  ].join('|'),
  'iu',
);

/** Matnda almashtirish / nuqson / kafolat haqida birorta so'z bormi. */
export function hasReplacementSignal(text: string): boolean {
  return typeof text === 'string' && REPLACEMENT_SIGNAL_RE.test(text);
}

/**
 * Matnda almashtirish signali yo'q bo'lsa — barcha buyurtmalarning
 * `is_replacement` i `false` qilinadi (joyida). Nechta buyurtma o'zgargani
 * qaytariladi (log uchun; PII yo'q).
 */
export function clearUnsignaledReplacements(
  text: string,
  orders: RawOrderExtraction[],
): number {
  if (hasReplacementSignal(text)) return 0;
  let cleared = 0;
  for (const order of orders) {
    if (order.is_replacement === true) {
      order.is_replacement = false;
      cleared++;
    }
  }
  return cleared;
}
