import type { CashIntentCardRef } from '@app/common';
import {
  cardLooksLikePerson,
  counterpartyLooksLikeCard,
  isCardNameOnly,
  resolveCards,
} from './card-match';

/**
 * (ega 2026-12-19) Kartalar odam nomi bilan ham ataladi: karta faqat matnda
 * yoki chekda aniq bo'lsa tanlanadi, aks holda bot so'raydi.
 */
const card = (
  id: string,
  name: string,
  over: Partial<CashIntentCardRef> = {},
): CashIntentCardRef => ({
  id,
  name,
  last4: null,
  bank_name: null,
  is_default: false,
  ...over,
});

const main = card('1', 'Asosiy karta', { last4: '1111', is_default: true });
const humo = card('2', 'Humo', { last4: '2222' });
const kamola = card('3', 'Kamola', { last4: '3333', bank_name: 'Kapitalbank' });
const kamola2 = card('4', 'Kamola', { last4: '4444', bank_name: 'Ipoteka' });
const shodiyor = card('5', 'Shodiyor aka karta', { last4: '5555' });
const base = [main, humo, kamola, shodiyor];

const resolve = (
  text: string,
  over: Partial<Parameters<typeof resolveCards>[0]> = {},
  picked: string | null = null,
) =>
  resolveCards({
    text,
    operation: 'expense',
    method: 'card',
    cards: base,
    picked: { card_id: picked, from_card_id: null, to_card_id: null },
    counterpartyNames: [],
    receiptLast4: { payer: null, recipient: null },
    ...over,
  });

describe('resolveCards — bitta kartali amal', () => {
  it.each([
    ['Kamola kartasidan 500 ming reklama', '3'],
    ['Kamolaning kartasidan 500 ming reklama', '3'],
    ['Камола картасидан 500 минг реклама', '3'],
    ['Shodiyor aka kartasidan 2 mln ijara', '5'],
    ['humodan 300 ming benzin', '2'],
    ['xumo kartadan 300 ming benzin', '2'],
    ['asosiy kartadan 300 ming benzin', '1'],
    ['2222 kartadan 300 ming benzin', '2'],
    ['*3333 dan 300 ming benzin', '3'],
  ])('⭐ «%s» — AI tanlagani matnda bor → qoladi', (text, id) => {
    const r = resolve(text, {}, id);
    expect(r.card_id).toBe(id);
    expect(r.match).toBeNull();
  });

  it('AI tanlamagan, lekin «Kamola kartasidan» aniq — to`ldiriladi', () => {
    expect(resolve('Kamola kartasidan 500 ming reklama').card_id).toBe('3');
    expect(resolve('3333 kartadan 500 ming reklama').card_id).toBe('3');
  });

  it('⭐ karta aytilmagan — AI taxmini olinmaydi (jimgina Asosiy karta yo`q)', () => {
    const r = resolve('kartadan 300 ming benzin', {}, '1');
    expect(r.card_id).toBeNull();
    expect(r.match).toEqual({ card: { reason: 'unnamed', card_ids: ['1'] } });
    expect(resolve('kartadan 300 ming benzin').match).toEqual({
      card: { reason: 'unnamed', card_ids: [] },
    });
  });

  it('⭐ tanilmagan nom («Kamol» ≠ «Kamola») — so`raladi', () => {
    const r = resolve('Kamol kartasidan 300 ming benzin', {}, '3');
    expect(r.card_id).toBeNull();
    expect(r.match?.card).toEqual({ reason: 'unnamed', card_ids: ['3'] });
  });

  it('⭐ bir nomda ikki karta — so`raladi; bank yoki 4 raqam ajratadi', () => {
    const cards = [...base, kamola2];
    const r = resolve('Kamola kartasidan 300 ming benzin', { cards }, '3');
    expect(r.card_id).toBeNull();
    expect(r.match).toEqual({
      card: { reason: 'ambiguous', card_ids: ['3', '4'] },
    });
    expect(
      resolve('Kamola ipoteka kartasidan 300 ming benzin', { cards }, '4')
        .card_id,
    ).toBe('4');
    expect(
      resolve('Kamola kapital bank kartasidan 300 ming', { cards }, '3')
        .card_id,
    ).toBe('3');
    expect(
      resolve('Kamola 4444 kartasidan 300 ming benzin', { cards }, '4').card_id,
    ).toBe('4');
  });

  it('nomi uzunroq mos karta ustun; qisqa nom aynan aytilsa — o`sha', () => {
    const both = card('6', 'Kamola Humo', { last4: '6666' });
    const cards = [main, humo, both];
    expect(
      resolve('kamola humodan 300 ming benzin', { cards }, '6').card_id,
    ).toBe('6');
    expect(resolve('humodan 300 ming benzin', { cards }, '2').card_id).toBe(
      '2',
    );
    // AI qisqasini tanlab qo'ysa ham matnda uzunroq nom bor — so'raladi.
    expect(
      resolve('kamola humodan 300 ming benzin', { cards }, '2').card_id,
    ).toBeNull();
  });

  it('summa raqami karta nomi / raqami deb olinmaydi', () => {
    const cards = [card('7', 'Humo 1'), card('8', 'Humo 2')];
    expect(
      resolve('humodan 2 mln ijara', { cards }, '8').match?.card,
    ).toMatchObject({ reason: 'ambiguous' });
    expect(resolve('humo 2 dan 5 mln ijara', { cards }, '8').card_id).toBe('8');
    expect(resolve("kartadan 3333 so'm ijara", {}, '3').card_id).toBeNull();
  });

  it('kontragent nomi karta deb olinmaydi («Kamolaga … kartadan»)', () => {
    const r = resolve(
      'Kamolaga 500 ming kartadan berdim',
      { counterpartyNames: ['Kamola'] },
      '3',
    );
    expect(r.card_id).toBeNull();
    expect(
      resolve(
        'Kamolaga 500 ming humodan berdim',
        { counterpartyNames: ['Kamola'] },
        '2',
      ).card_id,
    ).toBe('2');
  });

  it('bitta karta — savolsiz; ro`yxat bo`sh — o`zgarmaydi', () => {
    expect(resolve('kartadan 1 mln', { cards: [humo] }).card_id).toBe('2');
    const r = resolve('kartadan 1 mln', { cards: [] });
    expect(r).toMatchObject({ card_id: null, match: null });
  });

  it('⭐ davom xabari: «Tuzatish» dagi karta oldingisidan ustun', () => {
    const text = "Humodan 500 ming reklama\nTuzatish: yo'q, Kamola kartasidan";
    expect(resolve(text, {}, '3').card_id).toBe('3');
    // AI eskisini qoldirsa — so'raladi, jimgina yozilmaydi.
    expect(resolve(text, {}, '2').card_id).toBeNull();
    // Tuzatishda karta yo'q — oldingi xabardagisi.
    expect(
      resolve('Humodan 500 ming reklama\nTuzatish: 300 ming', {}, '2').card_id,
    ).toBe('2');
  });
});

describe('resolveCards — chek', () => {
  it('⭐ chekdagi kartamiz — tanlanadi (AI taxmini bilan farq qilsa ham)', () => {
    const r = resolve(
      'reklama',
      { receiptLast4: { payer: '2222', recipient: '9999' } },
      '1',
    );
    expect(r.card_id).toBe('2');
  });

  it('⭐ matnda boshqa karta aytilgan — so`raladi', () => {
    const r = resolve(
      'Kamola kartasidan reklama',
      { receiptLast4: { payer: '2222', recipient: null } },
      '3',
    );
    expect(r.card_id).toBeNull();
    expect(r.match).toEqual({
      card: { reason: 'receipt_conflict', card_ids: ['2', '3'] },
    });
  });

  it('kuryerdan qabul — oluvchi tomoni; naqd — chek kartasi olinmaydi', () => {
    const receiptLast4 = { payer: '1111', recipient: '3333' };
    expect(
      resolve('Jasurdan', { operation: 'courier_receive', receiptLast4 })
        .card_id,
    ).toBe('3');
    expect(
      resolve('ijara', { method: 'cash', receiptLast4 }).card_id,
    ).toBeNull();
  });
});

describe('resolveCards — o`tkazma', () => {
  const transfer = (text: string, from: string | null, to: string | null) =>
    resolve(text, {
      operation: 'card_transfer',
      method: null,
      picked: { card_id: null, from_card_id: from, to_card_id: to },
    });

  it('⭐ ikkalasi aytilgan — qoladi; biri aytilmagan — faqat o`sha so`raladi', () => {
    expect(transfer('Humodan Kamolaga 500 ming', '2', '3')).toEqual({
      card_id: null,
      from_card_id: '2',
      to_card_id: '3',
      match: null,
    });
    const r = transfer('Kamolaga 500 ming o`tkazdim', '1', '3');
    expect(r).toMatchObject({ from_card_id: null, to_card_id: '3' });
    expect(Object.keys(r.match ?? {})).toEqual(['from_card']);
  });
});

describe('nom — karta yoki odam', () => {
  it('«Kamola kartasidan … reklama» — «Kamola» firma emas', () => {
    expect(
      isCardNameOnly('Kamola kartasidan 500 ming reklama', 'Kamola', base),
    ).toBe(true);
    expect(isCardNameOnly('Kamolaga 500 ming kartadan', 'Kamola', base)).toBe(
      false,
    );
    expect(
      isCardNameOnly('Kamola kartasidan Kamolaga 500 ming', 'Kamola', base),
    ).toBe(false);
    expect(isCardNameOnly('Baraka kartasidan', 'Baraka', base)).toBe(false);
  });

  it.each([
    ['Kamoladan 500 ming oldim', ['3']],
    ['Kamola kartaga 500 ming tashladi', ['3']],
    ['Kamola kartasidan 500 ming tushdi', ['3']],
    // Odam ekani aniq — savol yo'q.
    ['kuryer Kamoladan 500 ming oldim', []],
    ['Kamoladan 500 ming naqd oldim', []],
    ['Kamoladan 500 ming click oldim', []],
    ['Kamoladan 500 ming kartaga tushdi', []],
    ['Kamoladan humo kartaga 500 ming tushdi', []],
  ])('⭐ kontragent o`qilgan: «%s» → %j', (text, ids) => {
    expect(
      counterpartyLooksLikeCard({
        text,
        name: 'Kamola',
        cards: base,
        cardId: null,
      }),
    ).toEqual(ids);
  });

  it('nom kartadan aniqroq yoki pul boshqa kartada — savol yo`q', () => {
    expect(
      counterpartyLooksLikeCard({
        text: 'Kamola Karimovadan 500 ming oldim',
        name: 'Kamola Karimova',
        cards: base,
        cardId: null,
      }),
    ).toEqual([]);
    expect(
      counterpartyLooksLikeCard({
        text: 'Kamoladan 500 ming humoga',
        name: 'Kamola',
        cards: base,
        cardId: '2',
      }),
    ).toEqual([]);
  });

  it('karta o`qilgan: «karta» so`zi yonida yo`q bo`lsa — nom tekshiriladi', () => {
    expect(cardLooksLikePerson('Kamoladan Humoga 500 ming', '3', base)).toBe(
      'Kamola',
    );
    expect(
      cardLooksLikePerson('Kamola kartasidan Humoga 500 ming', '3', base),
    ).toBeNull();
    // Brend nomi — odam emas.
    expect(
      cardLooksLikePerson('Humodan Kamolaga 500 ming', '2', base),
    ).toBeNull();
    expect(cardLooksLikePerson('kartadan 500 ming', '3', base)).toBeNull();
  });
});
