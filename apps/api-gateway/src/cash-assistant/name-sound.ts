/**
 * (ega 2026-12-19) Nomni TALAFFUZI bo'yicha solishtirish. Ovozli xabar matnga
 * aylanganda nom har safar boshqacha yoziladi: «YOUME» → «yumii», «yumee»,
 * «yu mi». Harfma-harf (Levenshtein) bular uzoq (0.4), talaffuzi esa deyarli
 * bir xil: unlilar ko'p o'zgaradi, undoshlar kam.
 */
import { nameWords, uzStem } from './name-words';

/** Inglizcha / ruscha / o'zbekcha yozuv → bitta tovush. Tartib muhim. */
const SOUND_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Harf-raqam va tinish allaqachon ajratilgan (nameWords).
  [/tion/g, 'shn'],
  [/(?:sch|sh|sz)/g, 'S'],
  [/(?:tch|ch)/g, 'C'],
  [/(?:dzh|dj|zh)/g, 'j'],
  [/ph/g, 'f'],
  [/(?:kh|gh)/g, 'h'],
  [/th/g, 't'],
  [/ck/g, 'k'],
  [/(?:ts|tz)/g, 's'],
  [/qu/g, 'kv'],
  [/c(?=[eiy])/g, 's'],
  [/[cq]/g, 'k'],
  [/x/g, 'h'],
  [/w/g, 'v'],
  // «you», «yoo», «yuu» — «yu»; «ou», «oo» — «u»; «ee», «ea», «ie» — «i».
  [/(?:ou|oo|uu)/g, 'u'],
  [/(?:ee|ea|ie|ii)/g, 'i'],
  // «Meya», «Inhayat» da «y» unlilar orasida — o'zgarmaydi.
  [/(?:ey|iy|yi)(?![aeiou])/g, 'i'],
  [/(?:ai|ay|ei)(?![aeiou])/g, 'e'],
  [/(?:au|aw|oa)/g, 'o'],
  // So'z oxiridagi / undoshdan keyingi «y» — unli («City», «Baby»).
  [/(?<=[^aeiou])y(?![aeiou])/g, 'i'],
  // Ikkilangan harf — bitta tovush.
  [/(.)\1+/g, '$1'],
];

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

/** So'z (lotin, kichik harf) → tovushlar ketma-ketligi: «youme» → «yume». */
export function soundKey(word: string): string {
  let out = word.toLowerCase();
  for (const [re, to] of SOUND_RULES) out = out.replace(re, to);
  return out;
}

const pair = (a: string, b: string) => (a < b ? a + b : b + a);

/** O'zbekcha aytilishda almashib turadigan tovushlar (almashtirish narxi). */
const CLOSE = new Map<string, number>(
  (
    [
      ['e', 'i', 0.15],
      ['o', 'u', 0.15],
      ['a', 'o', 0.2],
      ['a', 'e', 0.25],
      ['i', 'y', 0.15],
      ['b', 'p', 0.35],
      ['d', 't', 0.35],
      ['g', 'k', 0.35],
      ['f', 'v', 0.35],
      ['b', 'v', 0.4],
      ['f', 'p', 0.4],
      ['s', 'z', 0.35],
      ['S', 's', 0.4],
      ['C', 'S', 0.4],
      ['C', 'j', 0.4],
      ['S', 'j', 0.45],
      ['j', 'z', 0.45],
      ['j', 'y', 0.4],
      ['h', 'k', 0.4],
      ['g', 'h', 0.4],
      ['m', 'n', 0.5],
      ['l', 'r', 0.6],
    ] as const
  ).map(([a, b, cost]) => [pair(a, b), cost] as const),
);

/** Unli — yarim og'irlik: so'zni undoshlar ajratadi. */
const weight = (ch: string): number => (VOWELS.has(ch) ? 0.5 : 1);
/** Tushib qolgan / qo'shilgan tovush narxi («h», «y» eshitilmay qoladi). */
const gap = (ch: string): number =>
  VOWELS.has(ch) ? 0.35 : ch === 'h' || ch === 'y' ? 0.5 : 1;

function replaceCost(a: string, b: string): number {
  if (a === b) return 0;
  const close = CLOSE.get(pair(a, b));
  if (close !== undefined) return close;
  return VOWELS.has(a) && VOWELS.has(b) ? 0.35 : 1;
}

/** Ikki tovush ketma-ketligi yaqinligi: 0..1. */
export function keySimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const total = (key: string) => [...key].reduce((s, ch) => s + weight(ch), 0);
  const [wa, wb] = [total(a), total(b)];
  const longest = Math.max(wa, wb);
  // Uzunligi juda farqli — hisoblamasdan (chegaradan baribir past).
  if (Math.abs(a.length - b.length) > 6) return 0;
  let prev = [0];
  for (let j = 1; j <= b.length; j += 1) prev[j] = prev[j - 1] + gap(b[j - 1]);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [prev[0] + gap(a[i - 1])];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(
        prev[j] + gap(a[i - 1]),
        next[j - 1] + gap(b[j - 1]),
        prev[j - 1] + replaceCost(a[i - 1], b[j - 1]),
      );
    }
    prev = next;
  }
  return Math.max(0, 1 - prev[b.length] / longest);
}

/** Nomdagi ketma-ket so'zlar (1–3 ta) birga: «you me» = «youme». */
function joinedRuns(words: readonly string[], max = 3): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    for (let n = 1; n <= max && i + n <= words.length; n += 1) {
      out.push(words.slice(i, i + n).join(''));
    }
  }
  return out;
}

/** Nomning faqat bir qismi aytilgan — to'liq nomdan biroz past. */
const PARTIAL = 0.95;

/** Ro'yxatdagi nom — bir marta tayyorlanadi (yuzlab nom tez solishtiriladi). */
export interface SoundName {
  words: string[];
  full: string;
  fullKey: string;
  /** Nomning bir qismi (1–3 so'z), raqamsizlari. */
  parts: Array<{ raw: string; key: string }>;
}

export function soundName(name: string): SoundName {
  const words = nameWords(name);
  const full = words.join('');
  return {
    words,
    full,
    fullKey: soundKey(full),
    parts: [...new Set(joinedRuns(words))]
      .filter((raw) => raw !== full && !/\d/.test(raw))
      .map((raw) => ({ raw, key: soundKey(raw) })),
  };
}

/** Aytilgan nom: qo'shimchali va qo'shimchasiz («yumiidan» → «yumii»). */
interface SoundQuery {
  form: string;
  key: string;
  digits: boolean;
}

function soundQuery(spoken: string): SoundQuery[] {
  const stem = uzStem(spoken);
  return (stem ? [spoken, stem] : [spoken]).map((form) => ({
    form,
    key: soundKey(form),
    digits: /\d/.test(form),
  }));
}

/**
 * `strict` — faqat BOSHI aytilgan nomlar hisobga olinmaydi: «Firdavs» —
 * «Firdavsiy savdo» emas (staging 2026-12-18), «Umid» — «Umida» emas.
 */
function scoreOf(
  query: readonly SoundQuery[],
  name: SoundName,
  strict = false,
): number {
  const longer = (raw: string, form: string) =>
    strict && raw !== form && raw.startsWith(form);
  let best = 0;
  for (const { form, key, digits } of query) {
    if (digits) {
      // Raqamli nom («8810») — faqat aynan.
      if (form === name.full) return 1;
      if (name.words.includes(form)) best = Math.max(best, PARTIAL);
      continue;
    }
    if (!longer(name.full, form)) {
      best = Math.max(best, keySimilarity(key, name.fullKey));
    }
    for (const part of name.parts) {
      if (longer(part.raw, form)) continue;
      best = Math.max(best, PARTIAL * keySimilarity(key, part.key));
    }
  }
  return best;
}

/**
 * Aytilgan nom (`query`) ro'yxatdagi nomga talaffuzi bo'yicha qanchalik yaqin:
 * 0..1. «yumii» ~ «YOUME» — 0.9 dan yuqori. Raqamli nom («8810») — faqat aynan.
 */
export function soundScore(
  query: string | null,
  name: string | SoundName,
): number {
  const spoken = nameWords(String(query ?? '')).join('');
  const target = typeof name === 'string' ? soundName(name) : name;
  if (!spoken || !target.full) return 0;
  return scoreOf(soundQuery(spoken), target);
}

/** Shundan yuqori — bir xil talaffuz (faqat unli yoki yaqin undosh farqi). */
export const SOUND_MATCH_MIN = 0.85;
/** Shundan yuqori — tanlash uchun ko'rsatishga arziydi. */
export const SOUND_SIMILAR_MIN = 0.7;
/** AI'ga beriladigan qisqa ro'yxat uchun (kengroq — tanlovni AI qiladi). */
export const SOUND_HINT_MIN = 0.6;
/** Birinchi nom ikkinchisidan shuncha oldinda bo'lsa — aniq g'olib. */
export const SOUND_MARGIN = 0.06;

/** Undosh tovushlar soni: «Ali» — 1 (juda qisqa, o'zi tanlanmaydi). */
const consonants = (value: string): number =>
  [...soundKey(value)].filter((ch) => /\p{L}/u.test(ch) && !VOWELS.has(ch))
    .length;

/** Talaffuzi bir xil deb olsa bo'ladimi (juda qisqa nomlar — yo'q). */
export function isSoundMatch(
  query: string | null,
  name: string | SoundName,
): boolean {
  const spoken = nameWords(String(query ?? '')).join('');
  if (/\d/.test(spoken) || spoken.length < 4 || consonants(spoken) < 2) {
    return false;
  }
  const target = typeof name === 'string' ? soundName(name) : name;
  return scoreOf(soundQuery(spoken), target, true) >= SOUND_MATCH_MIN;
}

/** Matndan olinadigan so'zlar chegarasi (uzun xabarda ham tez). */
const TEXT_WORDS_MAX = 40;

/**
 * Matndagi har 1–3 ketma-ket so'z — ehtimoliy nom («yu mi», «i bazar»).
 * `skip` — summa va amal so'zlari (nom emas, ular orqali ulanmaydi).
 */
export function textQueries(
  text: string,
  skip: (word: string) => boolean,
): SoundQuery[][] {
  const words = nameWords(text).slice(0, TEXT_WORDS_MAX * 3);
  const runs = new Set<string>();
  let used = 0;
  for (let i = 0; i < words.length && used < TEXT_WORDS_MAX; i += 1) {
    if (skip(words[i])) continue;
    used += 1;
    let run = '';
    for (let n = 0; n < 3 && i + n < words.length; n += 1) {
      if (skip(words[i + n])) break;
      run += words[i + n];
      if (run.length >= 3) runs.add(run);
    }
  }
  return [...runs].map(soundQuery);
}

/** Matnning shu nomga eng o'xshash joyi: 0..1. */
export function bestScoreInText(
  queries: readonly SoundQuery[][],
  name: SoundName,
): number {
  let best = 0;
  for (const query of queries) {
    best = Math.max(best, scoreOf(query, name));
    if (best === 1) break;
  }
  return best;
}
