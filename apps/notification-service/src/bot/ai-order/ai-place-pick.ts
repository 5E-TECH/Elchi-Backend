import {
  escapeTelegramHtml,
  GEO_FUZZY_MIN,
  lightNorm,
  normGeo,
  simRatio,
} from '@app/common';

/**
 * Tumanni YOZIB tanlash (ega 2026-12-07: «foydalanuvchi ishlatishiga qulay
 * bo'lsin», Beepost kabi — AI'siz, ro'yxatdan fuzzy). Tuman / viloyat oynasi
 * ochiq turganda operator «Chilonzor», «чиланзар», «yunusobod» deb yozadi:
 * aniq mos kelsa — darhol qo'yiladi (viloyati bilan), bo'lmasa yaqinlari
 * tugma bo'lib chiqadi.
 *
 * Ro'yxat — `GET /district` (hamma tumanlar, viloyati bilan; operator JWT).
 * Taqqoslash — `@app/common` dagi geografik normalizatsiya (kirill → lotin,
 * «tumani / shahri / район» qo'shimchalari) va Levenshtein (`simRatio`).
 */

/** Tanlanadigan tuman (viloyati bilan). */
export interface AiPlaceOption {
  id: string;
  name: string;
  region_id: string;
  region_name: string | null;
}

/** Yozilgan nom bo'yicha ko'rsatiladigan tugmalar soni. */
export const AI_PLACE_MAX_OPTIONS = 6;
export const AI_PLACE_MIN_CHARS = 3;
export const AI_PLACE_MAX_CHARS = 100;

export const AI_PLACE_BAD_QUERY_TEXT = `📍 Tuman nomini ${AI_PLACE_MIN_CHARS}–${AI_PLACE_MAX_CHARS} belgida yozing (masalan: Chilonzor).`;
/** Tuman / viloyat oynasi ostidagi izoh. */
export const AI_PLACE_TYPE_HINT =
  '✍️ Yoki tuman nomini yozib yuboring (masalan: Chilonzor).';

const clip = (value: unknown, max: number): string => {
  const text =
    typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const numericId = (value: unknown): string | null => {
  const id = clip(value, 20);
  return /^\d{1,20}$/.test(id) ? id : null;
};

/** Faqat harf va raqam (bo'shliq / apostrof / tire farq qilmasin). */
const skeleton = (geo: string): string => geo.replace(/[^a-z0-9]+/g, '');
/** Qo'shimchalarsiz asos: «Chilonzor tumani» = «чиланзарский район» = «chilonzor». */
const baseKey = (value: string): string => skeleton(normGeo(value));
/** Qo'shimchalar bilan: «Andijon shahri» ≠ «Andijon tumani». */
const fullKey = (value: string): string => skeleton(lightNorm(value));

/** `{ id, name, region_id, region_name }` ro'yxati — faqat to'g'ri shakldagilar. */
export function placeOptionsOf(value: unknown): AiPlaceOption[] {
  if (!Array.isArray(value)) return [];
  const out: AiPlaceOption[] = [];
  for (const raw of value) {
    const entry = raw as Partial<AiPlaceOption> | null;
    const id = numericId(entry?.id);
    const regionId = numericId(entry?.region_id);
    const name = clip(entry?.name, 60);
    if (!id || !regionId || !name || out.some((o) => o.id === id)) continue;
    out.push({
      id,
      name,
      region_id: regionId,
      region_name: clip(entry?.region_name, 60) || null,
    });
  }
  return out;
}

/**
 * `GET /district` (hammasi, `successRes` — `data` massivi, har biri
 * `region` bilan) → tumanlar.
 */
export function placesFromResponse(body: unknown): AiPlaceOption[] {
  const data = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(data) ? data : [];
  return placeOptionsOf(
    list.map(
      (d: {
        id?: unknown;
        name?: unknown;
        region_id?: unknown;
        region?: { id?: unknown; name?: unknown } | null;
      }) => ({
        id: d?.id,
        name: d?.name,
        region_id: d?.region_id ?? d?.region?.id,
        region_name: d?.region?.name,
      }),
    ),
  );
}

/** Yozilgan nom → mos tumanlar. `pick` — bitta aniq moslik (darhol qo'yiladi). */
export interface AiPlaceMatch {
  pick: AiPlaceOption | null;
  options: AiPlaceOption[];
}

/**
 * Tuman nomini ro'yxatdan topadi:
 *  1) qo'shimchasi bilan aniq («Andijon shahri») yoki asosi aniq
 *     («chilonzor», «чиланзар») — bittasi bo'lsa `pick`;
 *  2) viloyat bilan yozilgan («Toshkent Chilonzor») — viloyat nomi olib
 *     tashlanib qayta;
 *  3) boshi («yunus» → Yunusobod) va imlo xatosi (`simRatio` ≥ 0.72) —
 *     faqat tugmalar (jimgina tanlanmaydi: Mirobod ↔ Mirzaobod).
 * Bir nechta aniq moslik (masalan «Oltinko'l» ikki viloyatda) — buyurtma
 * viloyatidagisi bo'lsa o'sha, aks holda tugmalar.
 */
export function matchPlaces(
  query: string,
  places: AiPlaceOption[],
  preferRegionId: string | null = null,
): AiPlaceMatch {
  const full = fullKey(query);
  const base = baseKey(query);
  if (base.length < AI_PLACE_MIN_CHARS) return { pick: null, options: [] };
  const scored: Array<{ place: AiPlaceOption; score: number }> = [];
  for (const place of places) {
    const name = baseKey(place.name);
    if (!name) continue;
    const region = place.region_name ? baseKey(place.region_name) : '';
    // «Toshkent Chilonzor» / «Chilonzor, Toshkent» — viloyat nomisiz qolgani.
    const rest =
      region && region !== base && base.includes(region)
        ? base.replace(region, '')
        : base;
    let score = 0;
    if (fullKey(place.name) === full) score = 1.01;
    else if (name === base || name === rest) score = 1;
    else if (name.length >= 4 && rest.includes(name)) score = 0.93;
    else if (rest.length >= 4 && name.startsWith(rest)) score = 0.9;
    else score = simRatio(rest, name);
    if (score >= GEO_FUZZY_MIN) scored.push({ place, score });
  }
  const preferred = (p: AiPlaceOption) =>
    preferRegionId !== null && p.region_id === preferRegionId ? 0 : 1;
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      preferred(a.place) - preferred(b.place) ||
      a.place.name.localeCompare(b.place.name),
  );
  const exact = scored.filter((s) => s.score >= 1);
  const top = exact.length ? exact[0].score : 0;
  const best = exact.filter((s) => s.score === top).map((s) => s.place);
  const inRegion = best.filter((p) => preferred(p) === 0);
  const pick =
    best.length === 1 ? best[0] : inRegion.length === 1 ? inRegion[0] : null;
  return {
    pick,
    options: scored.slice(0, AI_PLACE_MAX_OPTIONS).map((s) => s.place),
  };
}

/**
 * Yozilgan nom — viloyat nomimi («Samarqand», «Andijon viloyati», «Toshkent
 * shahri»). Bo'lsa — mos viloyat(lar); tuman qidirilmaydi (bazada viloyat
 * bilan bir xil nomli tuman bor: «Andijon» tumani — jimgina qo'yilmasin,
 * viloyat tumanlari ro'yxati ochiladi).
 *  - qo'shimchasiz («Toshkent») — asosi teng hamma viloyat (shahar ham,
 *    viloyat ham → tanlash);
 *  - qo'shimchali («Toshkent shahri») — avval aynan shu nomli viloyat;
 *    aynan shu nomli TUMAN bo'lsa («Samarqand shahri») — viloyat emas.
 */
export function matchRegions(
  query: string,
  places: AiPlaceOption[],
): Array<{ id: string; name: string }> {
  const full = fullKey(query);
  const base = baseKey(query);
  if (base.length < AI_PLACE_MIN_CHARS) return [];
  const regions = new Map<string, string>();
  for (const place of places) {
    if (place.region_name) regions.set(place.region_id, place.region_name);
  }
  const all = [...regions.entries()].map(([id, name]) => ({ id, name }));
  const named = all.filter((r) => baseKey(r.name) === base);
  if (!named.length || full === base) return named;
  const exact = all.filter((r) => fullKey(r.name) === full);
  if (exact.length) return exact;
  return places.some((p) => fullKey(p.name) === full) ? [] : named;
}

/** Tugma yorlig'i: «Toshkent shahri, Chilonzor». */
export const placeLabel = (place: AiPlaceOption): string =>
  [place.region_name, place.name].filter(Boolean).join(', ').slice(0, 60);

/** Yozilgan nom bo'yicha nomzodlar oynasi (HTML). */
export function placeOptionsText(orderIndex: number, query: string): string {
  return [
    `📍 <b>${orderIndex + 1}-buyurtma</b> — «${escapeTelegramHtml(clip(query, 60))}» bo‘yicha topildi, mosini tanlang.`,
    'Yo‘q bo‘lsa — boshqacha yozib yuboring.',
  ].join('\n');
}

/** Hech narsa topilmadi (kutish davom etadi). */
export const placeNotFoundText = (query: string): string =>
  `🤷 «${clip(query, 60)}» degan tuman topilmadi — boshqacha yozing (masalan: Chilonzor, Yunusobod) yoki ro‘yxatdan tanlang.`;
