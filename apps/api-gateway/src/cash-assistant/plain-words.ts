import { nameWords, uzStem } from './name-words';

/**
 * (ega 2026-12-19) Admin oddiy gap bilan yozadi: «Shaxriyorga 200 ming
 * oyligidan berdim», «ujin uchun 100 ming magazinga berdim». AI amal turini
 * o'zi aniqlaydi; bu yerdagi so'zlar — AI adashganda ushlab qoladigan
 * qoidalar. Hech narsa yozmaydi.
 */

/**
 * Xodimning o'z haqi: oylik, maosh, ish haqi, avans (kirillda va ruscha ham).
 * «oylik ijara», «oylik internet» — davriy to'lov, maosh emas.
 */
const SALARY_WORD_RE =
  /(?<!\p{L})(oyli[gk](?!\s+(?:ijara|arenda|abonent|obuna|internet|svet|reklama|xizmat|to['ʻ’‘`]?lov))|maosh|ish\s*haq|avans|ойли[гк](?!\s+(?:ижара|аренда|интернет|тўлов))|маош|иш\s*ҳақ|аванс|зарплат|получк|zarplat)/iu;
export const hasSalaryWord = (text: string): boolean =>
  SALARY_WORD_RE.test(text);

const TOOK_RE =
  /(?<!\p{L})(oldi|olib\s*ketdi|олди|олиб\s*кетди|взяла?)(?!\p{L})/iu;
/** «Fatxulladan … oldi» — kimdandir olindi (kassa / karta / oyligidan — emas). */
const FROM_SOMEONE_RE =
  /(?<!\p{L})(?!kassa|karta|oyli|maosh|avans|касса|карта|ойли|маош|аванс)\p{L}{2,}(?:dan|дан)(?!\p{L})/iu;
/**
 * «Shaxriyor 100 ming oldi» — U bizdan oldi (pul chiqdi); «… oldim» va
 * «Fatxulladan oldi» — bizga keldi. AI buni kirim deb o'qisa, pul teskari
 * yo'nalishda yozilardi.
 */
export const someoneTook = (text: string): boolean =>
  TOOK_RE.test(text) && !FROM_SOMEONE_RE.test(text);

/** Pul nimaga berilgani aytilgan: «benzin uchun», «skotch olishga». */
const PURPOSE_RE =
  /(?<!\p{L})(uchun|учун|для|\p{L}{2,}(?:ishga|ишга))(?!\p{L})/iu;
export const hasPurpose = (text: string): boolean => PURPOSE_RE.test(text);

/** Joyning umumiy nomi (lotin, tutuq belgisisiz) — market ham, firma ham emas. */
const PLACE_WORDS: ReadonlySet<string> = new Set([
  'magazin',
  'dokon',
  'bozor',
  'supermarket',
  'oshxona',
  'kafe',
  'cafe',
  'restoran',
  'choyxona',
  'zapravka',
  'dorixona',
  'apteka',
]);

const isPlaceWord = (word: string): boolean =>
  PLACE_WORDS.has(word) || PLACE_WORDS.has(uzStem(word) ?? '');

/**
 * «magazinga» — faqat umumiy joy nomi, atoqli nom yo'q. Ro'yxatdan
 * qidirilsa «Magazin 24» nomli marketga tushib qolardi.
 */
export function isPlaceOnly(name: string | null): boolean {
  const words = nameWords(String(name ?? ''), true);
  return words.length > 0 && words.every(isPlaceWord);
}

/** Maqsad so'zlari — odam nomi emas («ujin» ~ «Umid» deb qidirilmasin). */
const PURPOSE_WORD_RE =
  /^(ujin|obed|tushlik|nonushta|kechki|ovqat|choy|non|suv|benzin|gaz|moyka|taksi|skotch|paket|quti|internet|telefon|ijara|arenda|svet|reklama|oyli[gk]|maosh|avans|ish|haqi?)(i|im)?(ga|dan|ni|ning|da)?$/u;
export const isPlainWord = (word: string): boolean =>
  isPlaceWord(word) || PURPOSE_WORD_RE.test(word);

/**
 * «Umid» ~ «Umida», «Komil» ~ «Komila»: bitta harf farq, lekin BOSHQA odam.
 * Yaqin nom deb o'zi tanlanmaydi — admin tugma bilan tanlaydi.
 */
export function isTwinName(query: string | null, name: string): boolean {
  const wanted = nameWords(String(query ?? '')).map((w) => [w, uzStem(w) ?? w]);
  const have = nameWords(name);
  return wanted.some(
    (forms) =>
      !forms.some((form) => have.includes(form)) &&
      forms.some((form) =>
        have.some((other) => other === `${form}a` || form === `${other}a`),
      ),
  );
}
