import {
  AI_MAX_CANDIDATES,
  escapeTelegramHtml,
  normalizeUzPhone,
} from '@app/common';
import { formatSum } from '../courier/courier-cards';
import { AI_PLACE_TYPE_HINT, type AiPlaceOption } from './ai-place-pick';
import {
  activeChecks,
  type AiDistrictOption,
  type AiPreviewOrder,
  linkedReplacementId,
} from './ai-preview';

/**
 * Botdagi «✏️ Tuzatish»: ai-confirm DTO allaqachon qabul qiladigan
 * maydonlar — mijoz ismi, telefon, manzil, izoh, mahsulot soni — va tuman
 * (nomzodlar / viloyat tumanlari). Maydon tanlanadi → yangi qiymat matn
 * bilan → tekshiriladi → karta qayta chiziladi. Tugma payload'ida faqat
 * indekslar va maydon kaliti; qiymatlar qoralamada (`telegram_ai_drafts`).
 */

/** Matn bilan tuzatiladigan maydonlar (payload `f`). */
export const AI_EDIT_FIELDS = [
  'name',
  'phone',
  'address',
  'comment',
  'qty',
  // Buyurtma narxi (yetkazish bilan) — botda tuzatiladi, kabinetga o'tmasdan.
  'price',
] as const;
export type AiEditField = (typeof AI_EDIT_FIELDS)[number];

export const isEditField = (value: unknown): value is AiEditField =>
  typeof value === 'string' &&
  (AI_EDIT_FIELDS as readonly string[]).includes(value);

/** Tuman tanlash ro'yxati manbai: `c` — AI nomzodlari, `r` — viloyat tumanlari. */
export type AiDistrictSource = 'c' | 'r';

/** Viloyat tumanlari ro'yxatida ko'pi bilan shuncha tugma. */
export const AI_DISTRICT_MAX_OPTIONS = 40;
/** Kartadagi «📍 Tumanni tanlash» tugmalari soni. */
export const AI_DISTRICT_MAX_ENTRIES = 5;
/** Tuzatish menyusida mahsulot qatorlari (📦) tugmalari soni. */
export const AI_EDIT_MAX_ITEMS = 8;
/** Botda bitta buyurtmadagi mahsulot qatorlari chegarasi («➕» shundan keyin yo'q). */
export const AI_ADD_MAX_ITEMS = 10;

const NAME_MIN = 2;
const NAME_MAX = 120;
const ADDRESS_MIN = 3;
const ADDRESS_MAX = 255;
const COMMENT_MAX = 1000;
const QTY_MAX = 999;
/** Narx chegarasi (so'm) — gateway DTO bilan bir xil tartib. */
const PRICE_MAX = 1_000_000_000;

export const AI_EDIT_PROMPTS: Record<AiEditField, string> = {
  name: '👤 Mijozning ismini yozib yuboring.',
  phone: '📞 Mijoz telefonini yozib yuboring (masalan: 90 123 45 67).',
  address: '🏠 Manzilni yozib yuboring («-» — manzilni o‘chirish).',
  comment: '💬 Izohni yozib yuboring («-» — izohni o‘chirish).',
  qty: `🔢 Mahsulot sonini yozib yuboring (1–${QTY_MAX}).`,
  price:
    '💰 Buyurtmaning umumiy narxini yozing (yetkazish bilan), masalan: 150 000, 150 ming yoki 1,5 mln.',
};

export const AI_EDIT_ERRORS: Record<AiEditField, string> = {
  name: `✏️ Ism ${NAME_MIN}–${NAME_MAX} belgi va harf bilan bo‘lsin — qayta yozing.`,
  phone:
    '📞 Telefon noto‘g‘ri — O‘zbekiston raqamini yozing (masalan: 90 123 45 67).',
  address: `🏠 Manzil ${ADDRESS_MIN}–${ADDRESS_MAX} belgi bo‘lsin — qayta yozing.`,
  comment: `💬 Izoh ${COMMENT_MAX} belgidan oshmasin — qayta yozing.`,
  qty: `🔢 Son 1 dan ${QTY_MAX} gacha butun son bo‘lsin — qayta yozing.`,
  price:
    "💰 Narxni tushunmadim — so'mda yozing (masalan: 150 000, 150 ming, 1,5 mln).",
};

export const AI_DISTRICT_LOAD_FAILED_TEXT =
  '❌ Tumanlar ro‘yxatini olib bo‘lmadi — birozdan so‘ng qayta urinib ko‘ring.';

const clip = (value: unknown, max: number): string => {
  const text =
    typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
const html = (value: unknown, max = 120) =>
  escapeTelegramHtml(clip(value, max));

/**
 * Operator yozgan qiymatni tekshiradi. `ok: false` — xato matni (kutish
 * davom etadi). Telefon — repo'ning `normalizeUzPhone` (`+998XXXXXXXXX`).
 * Manzil / izoh: «-» — o'chirish (`null`).
 */
export function parseEditValue(
  field: AiEditField,
  input: string,
): { ok: true; value: string | number | null } | { ok: false; error: string } {
  const text = input.replace(/\s+/g, ' ').trim();
  const fail = { ok: false as const, error: AI_EDIT_ERRORS[field] };
  switch (field) {
    case 'name':
      return text.length >= NAME_MIN &&
        text.length <= NAME_MAX &&
        /\p{L}/u.test(text)
        ? { ok: true, value: text }
        : fail;
    case 'phone': {
      const phone = normalizeUzPhone(text);
      return phone ? { ok: true, value: phone } : fail;
    }
    case 'address':
      if (text === '-') return { ok: true, value: null };
      return text.length >= ADDRESS_MIN && text.length <= ADDRESS_MAX
        ? { ok: true, value: text }
        : fail;
    case 'comment':
      if (text === '-') return { ok: true, value: null };
      return text.length >= 1 && text.length <= COMMENT_MAX
        ? { ok: true, value: text }
        : fail;
    case 'qty': {
      if (!/^\d{1,3}$/.test(text)) return fail;
      const qty = Number(text);
      return qty >= 1 && qty <= QTY_MAX ? { ok: true, value: qty } : fail;
    }
    case 'price': {
      const price = parsePriceInput(text);
      return price === null ? fail : { ok: true, value: price };
    }
  }
}

/**
 * Operator yozgan narx (so'm, butun): «150000», «150 000», «150.000»,
 * «150 ming», «150k», «1,5 mln», «2 million», «150 000 so'm». 0 — mumkin
 * (bepul almashtirish va h.k.); manfiy, kasr so'm va 1 mlrd dan katta — yo'q.
 */
export function parsePriceInput(input: string): number | null {
  const text = input
    .toLowerCase()
    .replace(/so['ʻ‘’`]?m|сум|uzs/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const match = /^(\d+(?:[.,]\d+)?)\s*(ming|k|тыс|mln|million|млн)?$/.exec(
    text.replace(/(\d)[ .](?=\d{3}(?:\D|$))/g, '$1'),
  );
  if (!match) return null;
  const unit = match[2] ?? '';
  const base = Number(match[1].replace(',', '.'));
  const factor =
    unit === 'ming' || unit === 'k' || unit === 'тыс'
      ? 1_000
      : unit
        ? 1_000_000
        : 1;
  const value = Math.round(base * factor);
  if (!Number.isFinite(value) || value < 0 || value > PRICE_MAX) return null;
  // Birliksiz kasr (masalan «150,5») — so'mda kasr yo'q.
  if (!unit && !Number.isInteger(base)) return null;
  return value;
}

/** Maydon qiymatini kutish muddati (qidiruvdan qisqa). */
export const AI_EDIT_INPUT_TTL_MS = 5 * 60_000;

/**
 * Matnda O'zbekiston telefon raqami bormi: raqam guruhlarining har
 * ketma-ket bo'lagi repo'ning `normalizeUzPhone` bilan tekshiriladi
 * («Chilonzor 5 90 111 22 33» — «5» qo'shilib ketmaydi).
 */
export function containsUzPhone(text: string): boolean {
  for (const run of text.match(/\+?\d[\d\s\-()]*\d/g) ?? []) {
    const groups = run.match(/\d+/g) ?? [];
    for (let a = 0; a < groups.length; a += 1) {
      let digits = '';
      for (let b = a; b < groups.length; b += 1) {
        digits += groups[b];
        if (digits.length > 12) break;
        if (digits.length >= 9 && normalizeUzPhone(digits)) return true;
      }
    }
  }
  return false;
}

/**
 * Maydon qiymati kutilayotganda yangi buyurtma matni kelganmi (kutish
 * tugaydi, matn AI ga ketadi):
 *  - manzil / izoh: ko'p qatorli yoki ichida telefon raqami;
 *  - telefon: harf VA 7+ raqam yoki 40 belgidan uzun;
 *  - ism / soni: ko'p qatorli yoki 7+ raqam.
 */
export function endsEditInput(field: AiEditField, text: string): boolean {
  const trimmed = text.trim();
  const multiline = /\n/.test(trimmed);
  const digits = (trimmed.match(/\d/g) ?? []).length;
  switch (field) {
    case 'address':
    case 'comment':
      return multiline || containsUzPhone(trimmed);
    case 'phone':
      return (
        multiline ||
        trimmed.length > 40 ||
        (/\p{L}/u.test(trimmed) && digits >= 7)
      );
    case 'name':
    case 'qty':
      return multiline || digits >= 7;
    case 'price':
      // Narx ham 7+ raqamli bo'lishi mumkin — yangi buyurtma: ko'p qator yoki telefon.
      return multiline || containsUzPhone(trimmed);
  }
}

const withoutIssues = (order: AiPreviewOrder, drop: string[]) =>
  Array.isArray(order.issues)
    ? order.issues.filter((issue) => !drop.includes(issue))
    : order.issues;

/**
 * Tekshirilgan qiymatni buyurtmaga yozadi (yangi massiv). Tegishli
 * kamchilik (`name_missing` / `phone_invalid`) va eski qiymatga oid yumshoq
 * tekshiruv (`phone_is_market`, `same_phone_multi`, shu item `qty_check`)
 * olib tashlanadi. Buyurtma / item topilmasa — null.
 */
export function applyFieldEdit(
  orders: AiPreviewOrder[],
  orderIndex: number,
  field: AiEditField,
  itemIndex: number,
  value: string | number | null,
): AiPreviewOrder[] | null {
  const order = orders.find((o) => o.index === orderIndex);
  if (!order) return null;
  if (field === 'qty' && !order.items?.[itemIndex]) return null;
  return orders.map((o) => {
    const checks = Array.isArray(o.checks) ? o.checks : [];
    if (o.index !== orderIndex) {
      // Telefon o'zgardi — boshqa buyurtmadagi «shu telefon N-buyurtmada
      // ham bor» ogohlantirishi (N = tahrirlangan) endi eskirgan.
      return field === 'phone' &&
        checks.some(
          (c) =>
            c?.code === 'same_phone_multi' && c?.other_index === orderIndex,
        )
        ? {
            ...o,
            checks: checks.filter(
              (c) =>
                !(
                  c?.code === 'same_phone_multi' &&
                  c?.other_index === orderIndex
                ),
            ),
          }
        : o;
    }
    switch (field) {
      case 'name':
        return {
          ...o,
          customer_name: String(value),
          issues: withoutIssues(o, ['name_missing']),
        };
      case 'phone':
        return {
          ...o,
          phone_number: String(value),
          issues: withoutIssues(o, ['phone_invalid']),
          checks: checks.filter(
            (c) =>
              c?.code !== 'phone_is_market' && c?.code !== 'same_phone_multi',
          ),
        };
      case 'address':
        return { ...o, address: value === null ? null : String(value) };
      case 'comment':
        return { ...o, comment: value === null ? null : String(value) };
      case 'price':
        return {
          ...o,
          // AI ack: birinchi tahrirda AI narxi saqlanadi (server `edited_fields`).
          ai_total_price:
            o.ai_total_price !== undefined
              ? o.ai_total_price
              : typeof o.total_price === 'number'
                ? o.total_price
                : null,
          total_price: Number(value),
          issues: withoutIssues(o, ['price_missing', 'price_confirm']),
        };
      case 'qty':
        return {
          ...o,
          items: (o.items ?? []).map((item, i) =>
            i === itemIndex ? { ...item, quantity: Number(value) } : item,
          ),
          checks: checks.filter(
            (c) => !(c?.code === 'qty_check' && c?.item_index === itemIndex),
          ),
        };
    }
  });
}

/** Tuman id'si (raqam) — confirm `district_id` qoidasi. */
const districtId = (value: unknown): string | null => {
  const id = clip(value, 20);
  return /^\d{1,20}$/.test(id) ? id : null;
};

/** AI nomzodlari (`label` = "<viloyat>, <tuman>") → tanlanadigan tumanlar. */
export function districtCandidates(order: AiPreviewOrder): AiDistrictOption[] {
  const raw = Array.isArray(order.district_candidates)
    ? order.district_candidates
    : [];
  const out: AiDistrictOption[] = [];
  for (const c of raw) {
    const id = districtId(c?.id);
    const label = clip(c?.label, 120);
    if (!id || !label || out.some((o) => o.id === id)) continue;
    const name = label.includes(', ')
      ? label.slice(label.lastIndexOf(', ') + 2)
      : label;
    out.push({ id, name, region_name: clip(c?.region_name, 60) || null });
    if (out.length >= AI_MAX_CANDIDATES) break;
  }
  return out;
}

/** Saqlangan viloyat tumanlari (bot ichki `district_options`). */
export function storedDistrictOptions(
  order: AiPreviewOrder,
): AiDistrictOption[] {
  return districtOptionsOf(order.district_options);
}

/** `{ id, name }` ro'yxati — faqat to'g'ri shakldagilar, nom bo'yicha. */
export function districtOptionsOf(
  value: unknown,
  max: number = AI_DISTRICT_MAX_OPTIONS,
): AiDistrictOption[] {
  if (!Array.isArray(value)) return [];
  const out: AiDistrictOption[] = [];
  for (const raw of value) {
    const entry = raw as {
      id?: unknown;
      name?: unknown;
      region_name?: unknown;
    } | null;
    const id = districtId(entry?.id);
    const name = clip(entry?.name, 60);
    if (!id || !name || out.some((o) => o.id === id)) continue;
    out.push({
      id,
      name,
      region_name: clip(entry?.region_name, 60) || null,
    });
  }
  return out.slice(0, max);
}

/** `GET /district?region_id=` javobi (`successRes` — `data` massivi) → tumanlar. */
export function districtsFromResponse(
  body: unknown,
  regionName: string | null,
): { options: AiDistrictOption[]; total: number } {
  const data = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(data) ? data : [];
  const all = districtOptionsOf(
    list
      .map((d: { id?: unknown; name?: unknown }) => ({
        id: d?.id,
        name: d?.name,
        region_name: regionName,
      }))
      .sort((a, b) => clip(a.name, 60).localeCompare(clip(b.name, 60))),
    Number.POSITIVE_INFINITY,
  );
  return { options: all.slice(0, AI_DISTRICT_MAX_OPTIONS), total: all.length };
}

/** Tuman kerakmi: id yo'q yoki AI ikkilangan (tahrirdan keyin — yo'q). */
export function needsDistrict(order: AiPreviewOrder): boolean {
  return (
    !districtId(order.district_id) ||
    activeChecks(order).some((c) => c?.code === 'district_low_confidence')
  );
}

/**
 * Tuman tanlandi: `district_id` + ko'rsatish nomlari; birinchi tahrirda
 * AI taklifi `ai_district_id` ga saqlanadi (ack qoidasi uchun).
 * `district_missing` / `region_missing` olib tashlanadi.
 */
export function applyDistrictPick(
  orders: AiPreviewOrder[],
  orderIndex: number,
  option: AiDistrictOption,
): AiPreviewOrder[] {
  return orders.map((o) => {
    if (o.index !== orderIndex) return o;
    return {
      ...o,
      ai_district_id:
        o.ai_district_id !== undefined
          ? o.ai_district_id
          : districtId(o.district_id),
      district_id: option.id,
      district_name: option.name,
      ...(option.region_name ? { region_name: option.region_name } : {}),
      issues: withoutIssues(o, ['district_missing', 'region_missing']),
    };
  });
}

/**
 * Tuman nomi YOZIB tanlandi (`GET /district` dan, viloyati bilan): viloyat
 * ham, tuman ham yoziladi; birinchi tahrirda AI tumani `ai_district_id` ga
 * (AI ack qoidasi). Viloyat almashsa eski viloyat ro'yxatlari tozalanadi.
 */
export function applyPlacePick(
  orders: AiPreviewOrder[],
  orderIndex: number,
  place: AiPlaceOption,
): AiPreviewOrder[] | null {
  if (!orders.some((o) => o.index === orderIndex)) return null;
  return orders.map((o) => {
    if (o.index !== orderIndex) return o;
    const sameRegion = String(o.region_id ?? '') === place.region_id;
    return {
      ...o,
      ai_district_id:
        o.ai_district_id !== undefined
          ? o.ai_district_id
          : districtId(o.district_id),
      region_id: place.region_id,
      region_name: place.region_name ?? o.region_name ?? null,
      district_id: place.id,
      district_name: place.name,
      place_options: null,
      ...(sameRegion
        ? {}
        : {
            district_candidates: [],
            district_options: null,
            district_options_total: undefined,
          }),
      issues: withoutIssues(o, ['district_missing', 'region_missing']),
    };
  });
}

/** «✏️ Tuzatish» menyusining matni (HTML) — joriy qiymatlar bilan. */
export function editMenuText(order: AiPreviewOrder): string {
  const items = (order.items ?? [])
    .slice(0, 8)
    .map(
      (item) =>
        `${html(item.resolved_name || item.name, 60)} ×${Math.max(1, Math.trunc(Number(item.quantity ?? 1)))}`,
    )
    .join('; ');
  const place = [order.region_name, order.district_name]
    .map((part) => clip(part, 60))
    .filter(Boolean)
    .join(', ');
  return [
    `✏️ <b>${order.index + 1}-buyurtma</b> — nimani tuzatamiz?`,
    '',
    `👤 ${html(order.customer_name) || '—'}`,
    `📞 ${html(order.phone_number, 40) || '—'}`,
    `📍 ${escapeTelegramHtml(place || '—')}`,
    `🏠 ${html(order.address) || '—'}`,
    `📦 ${items || '—'}`,
    `💰 ${typeof order.total_price === 'number' ? escapeTelegramHtml(formatSum(order.total_price)) : '—'} · ${order.where_deliver === 'center' ? '🏢 markazga' : '🏠 uyga'}`,
    `💬 ${html(order.comment, 200) || '—'}`,
  ].join('\n');
}

// ─── «🛠» tuzatish ustasi: yetishmagan maydonlarni ketma-ket so'rash ───

/**
 * Usta qadamlari (Beepost tartibida): ism → telefon → manzil joyi (viloyat /
 * tuman) → narx → mahsulot. Faqat YARATISHNI TO'SADIGAN bo'shliqlar:
 * `item_unresolved` va AI ogohlantirishlari «✅ Yaratish» da hal bo'ladi —
 * usta ularni so'ramaydi. Kichik narx (`price_confirm`, 10 000 dan kam) —
 * narx qadami: to'g'risini yozish yoki «✅ Ha, … to'g'ri» (Beepost kabi).
 */
export type AiFixStep = 'name' | 'phone' | 'place' | 'price' | 'item';

export const AI_FIX_STEP_LABELS: Record<AiFixStep, string> = {
  name: 'ism',
  phone: 'telefon',
  place: 'tuman',
  price: 'narx',
  item: 'mahsulot',
};

/** Buyurtmada botda to'ldiriladigan bo'shliqlar (usta tartibida). */
export function fixSteps(order: AiPreviewOrder): AiFixStep[] {
  const issues = Array.isArray(order.issues) ? order.issues : [];
  const items = Array.isArray(order.items) ? order.items : [];
  const steps: AiFixStep[] = [];
  if (!clip(order.customer_name, 120) || issues.includes('name_missing')) {
    steps.push('name');
  }
  if (!clip(order.phone_number, 40) || issues.includes('phone_invalid')) {
    steps.push('phone');
  }
  if (
    !districtId(order.district_id) ||
    issues.includes('district_missing') ||
    issues.includes('region_missing')
  ) {
    steps.push('place');
  }
  // Bog'langan almashtirishda narx so'ralmaydi (bo'sh — 0, bepul almashtirish).
  const price = order.total_price;
  const hasPrice =
    typeof price === 'number' && Number.isFinite(price) && price >= 0;
  if (
    !linkedReplacementId(order) &&
    (!hasPrice ||
      issues.includes('price_missing') ||
      issues.includes('price_confirm'))
  ) {
    steps.push('price');
  }
  if (
    !items.length ||
    issues.includes('items_missing') ||
    items.some((item) => item?.pending_add === true)
  ) {
    steps.push('item');
  }
  return steps;
}

/**
 * Usta sarlavhasi (HTML): avvalgi buyurtma tayyor bo'lgan bo'lsa «✅ …»,
 * keyin «🛠 N-buyurtma — ism» va qolgan bo'shliqlar ro'yxati.
 */
export function fixHeader(
  order: AiPreviewOrder,
  steps: AiFixStep[],
  done?: number | null,
): string {
  const name = clip(order.customer_name, 40);
  return [
    ...(Number.isInteger(done)
      ? [`✅ ${(done as number) + 1}-buyurtma tayyor.`, '']
      : []),
    `🛠 <b>${order.index + 1}-buyurtma</b>${name ? ` — ${escapeTelegramHtml(name)}` : ''}`,
    `Yetishmayapti: ${steps
      .map((step) =>
        step === 'price' && smallPriceToConfirm(order) !== null
          ? 'narxni tasdiqlash'
          : AI_FIX_STEP_LABELS[step],
      )
      .join(', ')}`,
  ].join('\n');
}

/**
 * Tasdiq kutayotgan kichik narx (`price_confirm`, server chegarasi
 * `AI_PRICE_CONFIRM_THRESHOLD` — 10 000 so'm): AI «1 mln» ni 1 000 deb
 * o'qigan bo'lishi mumkin. Bog'langan almashtirishda so'ralmaydi.
 */
export function smallPriceToConfirm(order: AiPreviewOrder): number | null {
  const price = order.total_price;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    return null;
  }
  if (linkedReplacementId(order)) return null;
  const issues = Array.isArray(order.issues) ? order.issues : [];
  return issues.includes('price_confirm') ? price : null;
}

/** Usta: kichik narxni tekshirish qadami (HTML). */
export function priceCheckText(head: string, price: number): string {
  return [
    head,
    '',
    `💰 Narx <b>${escapeTelegramHtml(formatSum(price))}</b> — juda kichik (AI «1 mln» ni ${escapeTelegramHtml(formatSum(1000))} deb o‘qigan bo‘lishi mumkin).`,
    'To‘g‘ri narxni yozing (masalan: 150 000, 1,5 mln) yoki narx shu bo‘lsa — «✅» ni bosing.',
  ].join('\n');
}

/** «✅ Ha, … to'g'ri» tugmasi (oddiy matn). */
export const priceOkLabel = (price: number): string =>
  `✅ Ha, ${formatSum(price)} to‘g‘ri`;

/**
 * Operator kichik narxni tasdiqladi: `price_confirm` olinadi (narx
 * o'zgarmaydi). Tugma ko'rsatgan narx (`price`) hozirgisi bilan bir xil
 * bo'lmasa (eski tugma) — `null`.
 */
export function applyPriceConfirm(
  orders: AiPreviewOrder[],
  orderIndex: number,
  price: unknown,
): AiPreviewOrder[] | null {
  const order = orders.find((o) => o.index === orderIndex);
  if (!order || smallPriceToConfirm(order) === null) return null;
  if (order.total_price !== price) return null;
  return orders.map((o) =>
    o.index === orderIndex
      ? { ...o, issues: withoutIssues(o, ['price_confirm']) }
      : o,
  );
}

/** Ustaning matn bilan to'ldiriladigan qadami (ism / telefon / narx). */
export function fixPromptText(head: string, field: AiEditField): string {
  return `${head}\n\n${escapeTelegramHtml(AI_EDIT_PROMPTS[field])}`;
}

/**
 * Tuman tanlash oynasining matni (HTML): ⭐ — AI nomzodlari, ostida
 * viloyatning hamma tumanlari.
 */
export function districtPickerText(
  order: AiPreviewOrder,
  shown: { candidates: boolean; regional: boolean },
): string {
  const current = clip(order.district_name, 60);
  const region = escapeTelegramHtml(clip(order.region_name, 60) || 'Viloyat');
  // Ro'yxat chegarasidan (40) ortiq tumanlar — jim kesilmaydi.
  const hidden = shown.regional
    ? Math.trunc(Number(order.district_options_total) || 0) -
      storedDistrictOptions(order).length
    : 0;
  return [
    `📍 <b>${order.index + 1}-buyurtma</b> — tumanni tanlang.`,
    current ? `Hozir: ${escapeTelegramHtml(current)}` : 'Hozir: —',
    shown.candidates && shown.regional
      ? `⭐ — AI taklifi, pastda — ${region} tumanlari:`
      : shown.candidates
        ? '⭐ AI taklif qilgan tumanlar:'
        : `${region} tumanlari:`,
    ...(hidden > 0
      ? [`… yana ${hidden} ta — ro‘yxatda bo‘lmasa nomini yozing.`]
      : []),
    escapeTelegramHtml(AI_PLACE_TYPE_HINT),
  ].join('\n');
}

/** Qiymat kiritish so'rovi (qty — item nomi bilan). */
export function editPromptText(
  order: AiPreviewOrder,
  field: AiEditField,
  itemIndex: number,
): string {
  const head = `✏️ <b>${order.index + 1}-buyurtma</b>`;
  if (field === 'qty') {
    const item = order.items?.[itemIndex];
    return `${head}: «${html(item?.resolved_name || item?.name, 60) || 'Mahsulot'}»\n${escapeTelegramHtml(AI_EDIT_PROMPTS.qty)}\nBekor qilish — «↩️ Orqaga».`;
  }
  return `${head}\n${escapeTelegramHtml(AI_EDIT_PROMPTS[field])}\nBekor qilish — «↩️ Orqaga».`;
}

// ─── Yetkazish turi, viloyat, mahsulot qatorlari (botda kabinetsiz) ───

/** «🚚» — yetkazish turini almashtirish (uyga ↔ markazga). */
export function applyDeliverToggle(
  orders: AiPreviewOrder[],
  orderIndex: number,
): AiPreviewOrder[] | null {
  if (!orders.some((o) => o.index === orderIndex)) return null;
  return orders.map((o) =>
    o.index === orderIndex
      ? {
          ...o,
          where_deliver: o.where_deliver === 'center' ? 'address' : 'center',
        }
      : o,
  );
}

/** `GET /region` javobi → viloyatlar (`{ id, name }`, nom bo'yicha). */
export function regionsFromResponse(body: unknown): AiDistrictOption[] {
  const data = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(data)
    ? data
    : Array.isArray((data as { data?: unknown } | null)?.data)
      ? (data as { data: unknown[] }).data
      : [];
  return districtOptionsOf(
    list
      .map((r: { id?: unknown; name?: unknown }) => ({
        id: r?.id,
        name: r?.name,
        region_name: null,
      }))
      .sort((a, b) => clip(a.name, 60).localeCompare(clip(b.name, 60))),
    AI_REGION_MAX_OPTIONS,
  );
}

/** Viloyatlar soni (O'zbekiston — 14) dan biroz ko'p. */
export const AI_REGION_MAX_OPTIONS = 20;

/**
 * Viloyat tanlandi: viloyat yoziladi, tuman TOZALANADI (boshqa viloyat
 * tumani qolmasin) — keyin shu viloyat tumanlari ochiladi (AI nomzodlari
 * emas). Birinchi tahrirda AI tumani `ai_district_id` ga saqlanadi (AI ack
 * qoidasi).
 */
export function applyRegionPick(
  orders: AiPreviewOrder[],
  orderIndex: number,
  region: AiDistrictOption,
): AiPreviewOrder[] | null {
  if (!orders.some((o) => o.index === orderIndex)) return null;
  return orders.map((o) => {
    if (o.index !== orderIndex) return o;
    const sameRegion = String(o.region_id ?? '') === region.id;
    return {
      ...o,
      ai_district_id:
        o.ai_district_id !== undefined
          ? o.ai_district_id
          : districtId(o.district_id),
      region_id: region.id,
      region_name: region.name,
      ...(sameRegion
        ? // Viloyat ataylab tanlandi — tumanlar ro'yxati AI nomzodlari emas,
          // shu viloyatning hamma tumanlari bo'lsin (nomzodlar noto'g'ri edi).
          { district_candidates: [] }
        : {
            district_id: null,
            district_name: null,
            district_candidates: [],
            district_options: null,
            district_options_total: undefined,
            issues: [
              ...(withoutIssues(o, ['region_missing', 'district_missing']) ??
                []),
              'district_missing',
            ],
          }),
    };
  });
}

/** Mahsulot soni ±1 (1…999). */
export function applyQtyDelta(
  orders: AiPreviewOrder[],
  orderIndex: number,
  itemIndex: number,
  delta: number,
): AiPreviewOrder[] | null {
  const order = orders.find((o) => o.index === orderIndex);
  const item = order?.items?.[itemIndex];
  if (!item || !Number.isInteger(delta)) return null;
  const current = Math.max(1, Math.trunc(Number(item.quantity ?? 1)));
  const next = Math.min(QTY_MAX, Math.max(1, current + delta));
  if (next === current) return null;
  return applyFieldEdit(orders, orderIndex, 'qty', itemIndex, next);
}

/**
 * Mahsulot qatorini o'chirish (oxirgisi o'chirilmaydi). Indeksga bog'liq
 * yumshoq tekshiruvlar (`qty_check`, `duplicate_items`) shu buyurtmada
 * olib tashlanadi — indekslar siljiydi.
 */
export function applyRemoveItem(
  orders: AiPreviewOrder[],
  orderIndex: number,
  itemIndex: number,
): AiPreviewOrder[] | null {
  const order = orders.find((o) => o.index === orderIndex);
  const items = order?.items ?? [];
  if (!order || !items[itemIndex] || items.length <= 1) return null;
  return orders.map((o) => {
    if (o.index !== orderIndex) return o;
    const rest = items.filter((_, i) => i !== itemIndex);
    const checks = Array.isArray(o.checks) ? o.checks : [];
    return {
      ...o,
      items: rest,
      checks: checks.filter(
        (c) => c?.code !== 'qty_check' && c?.code !== 'duplicate_items',
      ),
      issues: rest.some((item) => !item.product_id && item.keep_name !== true)
        ? o.issues
        : withoutIssues(o, ['item_unresolved']),
    };
  });
}

/** Qo'shiladigan mahsulot qatori — hali tanlanmagan (`pending_add`). */
export const AI_ADD_ITEM_NAME = 'Yangi mahsulot';

/** «➕ Mahsulot qo'shish»: bo'sh qator, keyin katalogdan tanlanadi. */
export function applyAddItemPlaceholder(
  orders: AiPreviewOrder[],
  orderIndex: number,
): { orders: AiPreviewOrder[]; itemIndex: number } | null {
  const order = orders.find((o) => o.index === orderIndex);
  const items = order?.items ?? [];
  if (!order || items.length >= AI_ADD_MAX_ITEMS) return null;
  // Tanlanmagan qo'shilgan qator bo'lsa — yangisi ochilmaydi, o'shani tanlash.
  const pending = items.findIndex((item) => item.pending_add === true);
  if (pending >= 0) return { orders, itemIndex: pending };
  return {
    itemIndex: items.length,
    orders: orders.map((o) =>
      o.index === orderIndex
        ? {
            ...o,
            items: [
              ...items,
              {
                name: AI_ADD_ITEM_NAME,
                quantity: 1,
                product_id: null,
                resolved_name: null,
                unresolved: true,
                candidates: [],
                pending_add: true,
                added_manually: true,
              },
            ],
          }
        : o,
    ),
  };
}

export const AI_REGION_LOAD_FAILED_TEXT =
  '❌ Viloyatlar ro‘yxatini olib bo‘lmadi — birozdan so‘ng qayta urinib ko‘ring.';

/** Saqlangan viloyatlar (bot ichki `region_options`). */
export function regionsFromStored(order: AiPreviewOrder): AiDistrictOption[] {
  return districtOptionsOf(order.region_options, AI_REGION_MAX_OPTIONS);
}

/** Viloyat tanlash oynasining matni (HTML). */
export function regionPickerText(order: AiPreviewOrder): string {
  const current = clip(order.region_name, 60);
  return [
    `🗺 <b>${order.index + 1}-buyurtma</b> — viloyatni tanlang.`,
    current ? `Hozir: ${escapeTelegramHtml(current)}` : 'Hozir: —',
    'Viloyat almashsa, tuman qaytadan tanlanadi.',
    escapeTelegramHtml(AI_PLACE_TYPE_HINT),
  ].join('\n');
}

/** Mahsulot qatori menyusining matni (HTML). */
export function itemMenuText(
  order: AiPreviewOrder,
  item: NonNullable<AiPreviewOrder['items']>[number],
): string {
  const qty = Math.max(1, Math.trunc(Number(item.quantity ?? 1)));
  const shown = clip(item.resolved_name || item.name, 80) || 'Mahsulot';
  const ai = clip(item.name, 80);
  return [
    `📦 <b>${order.index + 1}-buyurtma</b>: ${escapeTelegramHtml(shown)} ×${qty}`,
    ...(item.product_id
      ? ai && ai !== shown
        ? [`AI o‘qigan: «${escapeTelegramHtml(ai)}»`]
        : []
      : ['⚠️ Katalogdagi mahsulot tanlanmagan']),
    'Sonini o‘zgartiring, boshqa mahsulotga almashtiring yoki qatorni o‘chiring.',
  ].join('\n');
}
