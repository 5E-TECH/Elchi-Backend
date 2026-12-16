import type { RawOrderExtraction } from '@app/common';
import {
  clearUnsignaledReplacements,
  hasReplacementSignal,
} from './replacement-signal';

/**
 * EL-113477 (ega 2026-12-16): matnda almashtirish so'zi yo'q bo'lsa
 * `is_replacement` bekor. Iboralar prod'dagi 56 holatdan olingan shakllar
 * (ism/telefon/manzilsiz).
 */

/** Market shabloni — prod'dagi xabarlar shu ko'rinishda (PII o'rniga sintetik). */
const TEMPLATE = [
  'Malika',
  '[TEL_1]',
  'Narxi: 750 ming',
  "Manzil: Farg'ona vil Quva",
  'Mahsulot: krem 2upk',
  'Izoh: Uygacha yetkazilsin',
  "Jo'natuvchi: krem.uz",
  'Mutaxassis: Nodira',
].join('\n');

function order(isReplacement: boolean): RawOrderExtraction {
  return {
    customer_name: 'Malika',
    phone_number: '[TEL_1]',
    extra_number: null,
    region_name: "Farg'ona",
    district_name: 'Quva',
    address: null,
    full_address: null,
    items: [{ name: 'krem', quantity: 2 }],
    total_price: 750000,
    comment: null,
    where_deliver: 'address',
    is_replacement: isReplacement,
    operator: 'Nodira',
    warnings: [],
  };
}

describe('hasReplacementSignal — «qayta» (takroriy xarid) almashtirish EMAS', () => {
  it.each([
    ['Qayta!!!', `Qayta!!!\n${TEMPLATE}`],
    ['Qayta xarid!', `Qayta xarid!\n${TEMPLATE}`],
    ['qayta harid', `qayta harid\n${TEMPLATE}`],
    ['Кайта харид', `Кайта харид\n${TEMPLATE}`],
    ['Қайта харид', `Қайта харид\n${TEMPLATE}`],
    ['qayta chiqarish', `${TEMPLATE}\nqayta chiqariw`],
    ['кайта чкарш', `Aziz [TEL_1] Torm 99 кайта чкарш`],
    ['повтор', `повтор\n${TEMPLATE}`],
    ['oddiy shablon', TEMPLATE],
  ])('%s → signal yo‘q', (_label, text) => {
    expect(hasReplacementSignal(text)).toBe(false);
  });

  it('bo‘sh / matn bo‘lmagan qiymat → signal yo‘q', () => {
    expect(hasReplacementSignal('')).toBe(false);
    expect(hasReplacementSignal(undefined as unknown as string)).toBe(false);
  });
});

describe('hasReplacementSignal — haqiqiy almashtirish so‘zlari saqlanadi', () => {
  it.each([
    'almashtirish',
    'Almashtirib bering',
    'Alishtirish',
    'Alishtrishga',
    'naushnik alishtirishga',
    'Повербанк 40минталига алштрш кере',
    'алмаштириб беринг',
    "1 dona brakni o'rniga",
    'ratsiya brakni o’rniga',
    'eskisi oʻrniga yangisi',
    'Брак чиқди',
    'nosoz ekan',
    'buzuq chiqdi',
    'buzilib qoldi',
    'ishlamayapti',
    'ишламаяпти',
    'kafolat bo‘yicha',
    'кафолат',
    'гарантия',
    'замена товара',
    'обмен',
    'eskisini olib keling',
    'qaytarib olib yangisini bering',
    'yangisiga almashtiring',
  ])('%s → signal bor', (text) => {
    expect(hasReplacementSignal(`${TEMPLATE}\n${text}`)).toBe(true);
  });
});

describe('clearUnsignaledReplacements', () => {
  it('signal yo‘q → hamma true bekor, soni qaytadi; false o‘zgarmaydi', () => {
    const orders = [order(true), order(false), order(true)];
    expect(clearUnsignaledReplacements(`Qayta!!!\n${TEMPLATE}`, orders)).toBe(
      2,
    );
    expect(orders.map((o) => o.is_replacement)).toEqual([false, false, false]);
  });

  it('signal bor → modelning javobi o‘zgarmaydi (qaysi buyurtma — prompt ishi)', () => {
    const orders = [order(true), order(false)];
    expect(
      clearUnsignaledReplacements(
        `${TEMPLATE}\nnaushnik brak, almashtirib bering`,
        orders,
      ),
    ).toBe(0);
    expect(orders.map((o) => o.is_replacement)).toEqual([true, false]);
  });
});
