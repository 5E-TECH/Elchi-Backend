import { translit, type RawOrderExtraction } from '@app/common';

/**
 * ASL YOZUVNI TIKLASH (ega 2026-12-06/07): mijoz ma'lumoti tizimga matnda
 * QANDAY yozilgan bo'lsa SHUNDAY kiradi — kirillcha yozilgani kirillda,
 * lotincha yozilgani lotinda, bitta xabardagi har buyurtma o'z yozuvida
 * (masalan 4 ta buyurtma: 2 tasi kirill, 2 tasi lotin). Bot javoblari
 * lotinchada qoladi — bu faqat MA'LUMOT haqida.
 *
 * Model (prompt qoidasiga qaramay) ismni, manzilni yoki izohni boshqa
 * alifboga o'girib yuborishi mumkin («Феруза» → «Feruza»). Bu DETERMINISTIK
 * qatlam: modelning qiymati matndagi ketma-ket so'zlar bilan translit
 * kaliti bo'yicha AYNAN mos kelsa-yu, ALIFBOSI boshqa bo'lsa — matndagi asl
 * bo'lak olinadi. Alifbo bir xil bo'lsa (masalan model faqat bosh harfni
 * tuzatgan) — modelniki qoladi. Tarjima («пылесос» → «changyutgich») bu
 * yerda tiklanmaydi — uni prompt qoidasi yopadi.
 *
 * Tegmaydi: `region_name` / `district_name` (rasmiy lotin nom — tizim
 * qidiradi), telefonlar, narx, enum maydonlar.
 */

const CYRILLIC_RE = /[Ѐ-ӿ]/;
const LATIN_RE = /[A-Za-z]/;
/** So'z: harf / raqam va so'z ichidagi apostroflar (o'zbek lotini). */
const WORD_RE = /[\p{L}\p{N}]+(?:['ʻʼ‘’`][\p{L}\p{N}]+)*/gu;
/** Juda uzun qiymat (izoh) uchun oyna chegarasi. */
const MAX_WINDOW_WORDS = 60;

type Script = 'cyrl' | 'latn' | 'mixed' | 'none';

function scriptOf(value: string): Script {
  const cyr = CYRILLIC_RE.test(value);
  const lat = LATIN_RE.test(value);
  if (cyr && lat) return 'mixed';
  if (cyr) return 'cyrl';
  if (lat) return 'latn';
  return 'none';
}

/**
 * Taqqoslash kaliti: translit (kirill→lotin, apostrofsiz), so'ng o'zbek va
 * rus translit farqlari yumshatiladi — «Алиев» ↔ «Aliyev» (y), «Хабиб» ↔
 * «Habib» / «Xabib» / «Khabib» (kh = x = h). Almashtirish faqat ALIFBO farq
 * qilganda va barcha so'zlar ketma-ket mos kelganda bo'ladi.
 */
function wordKey(word: string): string {
  return translit(word)
    .replace(/kh/g, 'h')
    .replace(/x/g, 'h')
    .replace(/y/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

interface SourceWord {
  start: number;
  end: number;
  key: string;
}

function sourceWords(text: string): SourceWord[] {
  const out: SourceWord[] = [];
  for (const match of text.matchAll(WORD_RE)) {
    const start = match.index ?? 0;
    const key = wordKey(match[0]);
    if (key) out.push({ start, end: start + match[0].length, key });
  }
  return out;
}

/**
 * Bitta qiymat: matnda translit kaliti bo'yicha mos bo'lak bo'lsa va uning
 * alifbosi qiymatnikidan farq qilsa — asl bo'lak; aks holda qiymatning o'zi.
 */
export function restoreValue(
  text: string,
  value: string | null,
  words: SourceWord[] = sourceWords(text),
): string | null {
  if (typeof value !== 'string' || !value.trim()) return value;
  const valueScript = scriptOf(value);
  if (valueScript === 'none') return value;
  const keys = [...value.matchAll(WORD_RE)]
    .map((m) => wordKey(m[0]))
    .filter(Boolean);
  const n = keys.length;
  if (!n || n > MAX_WINDOW_WORDS || n > words.length) return value;
  for (let i = 0; i + n <= words.length; i += 1) {
    let same = true;
    for (let j = 0; j < n; j += 1) {
      if (words[i + j].key !== keys[j]) {
        same = false;
        break;
      }
    }
    if (!same) continue;
    const span = text.slice(words[i].start, words[i + n - 1].end);
    const spanScript = scriptOf(span);
    // Alifbo bir xil — model qiymati qoladi (bosh harf / tinish belgisi).
    if (spanScript === valueScript || spanScript === 'none') return value;
    return span;
  }
  return value;
}

/**
 * Har buyurtmaning matn maydonlari asl yozuvga qaytariladi (joyida). Faqat
 * matnda ikkala alifbo uchrasa yoki model qiymati matndagidan boshqa
 * alifboda bo'lsa ta'sir qiladi. Qaytaradi: tiklangan maydonlar soni (log).
 */
export function restoreOriginalScript(
  text: string,
  orders: RawOrderExtraction[],
): number {
  if (!text || (!CYRILLIC_RE.test(text) && !LATIN_RE.test(text))) return 0;
  const words = sourceWords(text);
  if (!words.length) return 0;
  let restored = 0;
  const fix = (value: string | null): string | null => {
    const next = restoreValue(text, value, words);
    if (next !== value) restored += 1;
    return next;
  };
  for (const order of orders) {
    order.customer_name = fix(order.customer_name);
    order.address = fix(order.address);
    order.full_address = fix(order.full_address);
    order.comment = fix(order.comment);
    order.operator = fix(order.operator);
    for (const item of order.items) {
      const name = fix(item.name);
      if (name) item.name = name;
    }
  }
  return restored;
}
