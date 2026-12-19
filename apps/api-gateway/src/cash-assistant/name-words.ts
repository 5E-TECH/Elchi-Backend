/**
 * Nom so'zlari (kontragent va karta nomini matn bilan solishtirish uchun):
 * kirill → lotin, kelishik qo'shimchalari, umumiy va hurmat so'zlari.
 */

/** Qidiruvni buzadigan umumiy so'zlar («Jasur kuryer» → «Jasur»). */
export const GENERIC_WORDS_RE =
  /(?<![\p{L}\p{N}])(kuryer|kurier|courier|курьер|filial|филиал|branch|market|маркет|do['ʻ‘’]?kon|магазин|firma|фирма)\p{L}*/giu;

/** O'zbekcha kelishik/ko'plik qo'shimchasi («-ga», «-dan», «-ning»…) olib tashlanadi. */
const UZ_SUFFIX_RE = /(larga|lardan|larni|ning|dagi|dan|ga|ka|qa|ni|da)$/u;

export function uzStem(word: string): string | null {
  const stem = word.replace(UZ_SUFFIX_RE, '');
  return stem !== word && stem.length >= 3 ? stem : null;
}

/** Kirill → lotin (o'zbek): «Фарғона» → «fargona» (tutuq belgisi keyin olinadi). */
const CYRILLIC_TO_LATIN: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ғ: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'j',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  қ: 'q',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ў: 'o',
  ф: 'f',
  х: 'x',
  ҳ: 'h',
  ц: 's',
  ч: 'ch',
  ш: 'sh',
  щ: 'sh',
  ъ: '',
  ы: 'i',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/**
 * (staging 2026-12-18) Hurmat so'zlari — nom emas: «Kamol aka» «Toshkent
 * shahar Shodiyor aka» filialiga faqat «aka» bilan o'xshab qolardi (bot uni
 * o'zi tanlab qo'ygan), «Ramzi aka» esa «Ramzi Karimov» bilan aniq mos
 * kelmasdi. Kirill lotinga o'tkazilgach tekshiriladi («ака» → «aka»).
 */
export const HONORIFIC_WORD_RE =
  /^(aka|opa|uka|xola|amaki|domla|brat|bratan|hoji)(jon)?(ga|dan|ni|ning|lar|larga)?$/u;

/**
 * Nomni so'zlarga: kichik harf, kirill → lotin, tutuq belgisi variantlarisiz
 * («Farg'ona» = «Fargʻona» = «Fargona»), umumiy so'zlarsiz («market», «kuryer»…)
 * va hurmat so'zlarisiz («aka», «opa»…).
 */
export function nameWords(value: string, keepGeneric = false): string[] {
  const latin = value
    .toLowerCase()
    .replace(/[\u0400-\u04ff]/g, (ch) => CYRILLIC_TO_LATIN[ch] ?? ch)
    .replace(/[«»"'`ʻʼ‘’]/g, '');
  const words = (keepGeneric ? latin : latin.replace(GENERIC_WORDS_RE, ' '))
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return keepGeneric
    ? words
    : words.filter((word) => !HONORIFIC_WORD_RE.test(word));
}
