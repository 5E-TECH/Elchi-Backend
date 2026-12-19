import { isNotNameWord } from './cash-assistant-gateway.controller';
import {
  SOUND_HINT_MIN,
  SOUND_MARGIN,
  bestScoreInText,
  isSoundMatch,
  soundKey,
  soundName,
  soundScore,
  textQueries,
} from './name-sound';

/**
 * (ega 2026-12-19) «youme degan firmadan 110 ming ayir» — ovozdan nom har
 * safar boshqacha yoziladi. Ro'yxat — ishdagi nomlarga o'xshash aralash nomlar.
 */
const NAMES = [
  'YOUME',
  'Barakashop',
  'Bormi_uz',
  'eBaazar',
  'Elchi market',
  'Genavita',
  'Rizo',
  'Alion',
  'Inhayat',
  '8810',
  'Meya',
  'Olcha',
  'Yumshoq uy',
  'Umid',
  'Mehr',
  'Mumin',
  'Jasur Aliyev',
  'Fatxulla',
  'Abdulgani',
  'Buxoro Kurier',
  "Farg'ona",
  'Andijon',
  'Namangan',
  'Beauty Shop',
  'Smart Home',
  'Golden Time',
  'Happy Baby',
  'City Market',
  'Uzum',
  'Yomon',
];

const ranked = (query: string) =>
  NAMES.map((name) => ({ name, score: soundScore(query, name) })).sort(
    (a, b) => b.score - a.score,
  );

describe('nom talaffuzi bo`yicha (ega 2026-12-19)', () => {
  it.each([
    ['yumii', 'YOUME'],
    ['yumee', 'YOUME'],
    ['yumi', 'YOUME'],
    ['youmi', 'YOUME'],
    ['yu mi', 'YOUME'],
    ['you me', 'YOUME'],
    ['yo me', 'YOUME'],
    ['yomi', 'YOUME'],
    ['yumidan', 'YOUME'],
    ['yumega', 'YOUME'],
    ['юми', 'YOUME'],
    ['i bazar', 'eBaazar'],
    ['ebazarga', 'eBaazar'],
    ['alyon', 'Alion'],
    ['in hayot', 'Inhayat'],
    ['genovita', 'Genavita'],
    ['hepi beybi', 'Happy Baby'],
    ['byuti shop', 'Beauty Shop'],
    ['golden taym', 'Golden Time'],
    ['smart xoum', 'Smart Home'],
    ['fathulla', 'Fatxulla'],
    ['abdugani', 'Abdulgani'],
    ['Фаргонадан', "Farg'ona"],
  ])('⭐ «%s» → %s: aniq g`olib', (heard, expected) => {
    const [first, second] = ranked(heard);
    expect(first.name).toBe(expected);
    expect(first.score - second.score).toBeGreaterThanOrEqual(SOUND_MARGIN);
    expect(isSoundMatch(heard, first.name)).toBe(true);
  });

  it.each([
    'ijara',
    'reklama',
    'benzin',
    'elektr',
    'internet',
    'suv',
    'arenda',
    'kommunal',
    'Ali',
    'tushlik',
  ])('oddiy so`z «%s» hech qaysi nomga mos deb olinmaydi', (word) => {
    expect(NAMES.filter((name) => isSoundMatch(word, name))).toEqual([]);
  });

  it('faqat boshi aytilgan boshqa nom mos emas: «Firdavs» ≠ «Firdavsiy savdo», «Umid» ≠ «Umida»', () => {
    expect(isSoundMatch('Firdavs', 'Firdavsiy savdo')).toBe(false);
    expect(isSoundMatch('Umid', 'Umida')).toBe(false);
    expect(isSoundMatch('Jasur', 'Jasur Aliyev')).toBe(true);
  });

  it('raqamli nom — faqat aynan: «8810» ≠ «8811»', () => {
    expect(soundScore('8810', '8810')).toBe(1);
    expect(soundScore('8810ga', 'Market 8810')).toBeGreaterThan(0.9);
    expect(soundScore('8811', '8810')).toBe(0);
    expect(soundScore('yumi', '8810')).toBe(0);
  });

  it('bo`sh qiymatlar yiqitmaydi', () => {
    expect(soundKey('')).toBe('');
    expect(soundScore(null, 'YOUME')).toBe(0);
    expect(soundScore('yumi', '')).toBe(0);
  });

  it('⭐ butun gapdan: nom topiladi, summa va amal so`zlari nom emas', () => {
    const queries = textQueries(
      "yu mi degan firmadan bir yuz o'n ming so'm ayir",
      isNotNameWord,
    );
    const hits = NAMES.filter(
      (name) => bestScoreInText(queries, soundName(name)) >= SOUND_HINT_MIN,
    );
    expect(hits[0]).toBe('YOUME');
    expect(textQueries("110 ming so'm naqd berdim", isNotNameWord)).toEqual([
      [expect.objectContaining({ form: '110', digits: true })],
    ]);
  });

  it('500 nom va uzun matn — tez (bot kutmaydi)', () => {
    const names = Array.from({ length: 500 }, (_, i) =>
      soundName(`${NAMES[i % NAMES.length]} savdo uyi ${i}`),
    );
    const queries = textQueries(
      Array.from({ length: 200 }, (_, i) => `so${i % 7}zlar nomlar`).join(' '),
      isNotNameWord,
    );
    const started = Date.now();
    for (const name of names) bestScoreInText(queries, name);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
