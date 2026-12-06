import { normGeo, normalizeUzPhone, regionAlias, simRatio } from '@app/common';
import type {
  CrmDeal,
  CrmFieldMap,
  CrmProvider,
  CrmSkipReason,
  CrmValue,
  StoredCrmConfig,
} from './crm.types';

/**
 * BITIM → BUYURTMA XARITASI (tarmoqsiz, sof funksiyalar).
 *
 * Tuman aniqlash tartibi (`resolveCrmDistrict`):
 *   1. `district_value_map` — operator bir marta moslagan qiymat (matn yoki
 *      ro'yxat id'si, katta-kichik harf va lotin/kirill farqisiz);
 *   2. SOATO kodi (`17xxxxx`) — Elchi tumanining `sato_code` i bilan;
 *   3. Nom — FAQAT aniq (normallashtirilgan) va YAGONA moslik. Ikki
 *      viloyatda bir xil nomli tuman bo'lsa — viloyat maydoni (`region`)
 *      bilan ajratiladi, ajralmasa aniqlanmagan.
 * ⚠️ Taxminiy (fuzzy) moslik buyurtma yaratishda ISHLATILMAYDI — faqat
 * «Moslashtirish» oynasidagi tavsiyada (`suggestDistrict`). Ega qoidasi
 * (2026-11-25): tuman aniqlanmasa buyurtma yaratilmaydi, taxmin qilinmaydi.
 * Raqamli ro'yxat id'si Elchi tuman id'si deb O'QILMAYDI (tasodifan mos
 * kelib, posilka begona tumanga ketardi).
 */

export interface ElchiDistrict {
  id: string;
  name: string;
  region_id: string | null;
  region_name: string | null;
  sato_code: string | null;
}

/** Provayder bo'yicha sukut xaritasi (operator tanlamagan maydonlar uchun). */
export const DEFAULT_FIELD_MAP: Record<CrmProvider, CrmFieldMap> = {
  amocrm: {
    customer_name: 'contact.name',
    phone: 'contact.PHONE',
    total_price: 'lead.price',
  },
  bitrix24: {
    customer_name: 'contact.FULL_NAME',
    phone: 'contact.PHONE',
    total_price: 'deal.OPPORTUNITY',
  },
};

export function effectiveFieldMap(cfg: StoredCrmConfig): CrmFieldMap {
  return { ...DEFAULT_FIELD_MAP[cfg.provider], ...(cfg.field_map ?? {}) };
}

/** Havola bo'yicha qiymat (`values` — ko'rinadigan matn). */
export function readCrmValue(deal: CrmDeal, ref?: string | null): CrmValue {
  if (!ref) return null;
  const value = deal.values[ref];
  return value === undefined ? null : value;
}

function asText(value: CrmValue): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

/**
 * Summa: `250000`, `"250 000"`, `"250000.00"`, `"250000|UZS"` (Bitrix24 pul
 * maydoni), `"1 250 000,50"`. Son bo'lmasa — `NaN` (sabab `price_invalid`).
 */
export function parseCrmPrice(value: CrmValue): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const text = String(value)
    .split('|')[0]
    .replace(/[\s\u00a0\u202f]/g, '')
    .replace(/(so'?m|sum|uzs|сум)$/i, '');
  if (!text) return null;
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(text)) return NaN;
  return Number(text.replace(',', '.'));
}

/** Pulni ko'rsatish: 250000 → «250 000». */
export function formatSom(amount: number): string {
  return Math.round(amount)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** Normallashtirilgan nom (bo'sh satr — solishtirilmaydi). */
function geoKey(value: string | null | undefined): string {
  return normGeo(value ?? '');
}

/** Viloyat qiymati bilan tuman viloyati mos keladimi (bo'sh — tekshirilmaydi). */
function regionMatches(region: string | null, d: ElchiDistrict): boolean {
  if (!region) return true;
  const alias = regionAlias(region);
  const distAlias = regionAlias(d.region_name ?? '');
  if (alias && distAlias) return alias === distAlias;
  return geoKey(region) === geoKey(d.region_name);
}

export interface DistrictResolution {
  district: ElchiDistrict | null;
  /** Qanday topildi — preview va jurnal uchun. */
  via: 'map' | 'sato' | 'name' | null;
  /** Bir xil nomli bir nechta tuman (viloyat bilan ham ajralmadi). */
  ambiguous?: boolean;
}

export function resolveCrmDistrict(input: {
  text: string | null;
  raw: string | null;
  region: string | null;
  valueMap: Record<string, string> | undefined;
  districts: ElchiDistrict[];
}): DistrictResolution {
  const { text, raw, region, districts } = input;
  const valueMap = input.valueMap ?? {};
  const byId = new Map(districts.map((d) => [d.id, d]));
  const fromMap = (id: string | undefined): DistrictResolution | null => {
    if (!id) return null;
    const found = byId.get(String(id));
    // Xaritadagi id Elchi'da yo'q (o'chirilgan) — aniqlanmagan.
    return found ? { district: found, via: 'map' } : null;
  };

  // 1. Operator xaritasi — avval aniq kalit, keyin normallashtirilgan.
  for (const key of [text, raw]) {
    if (key && Object.prototype.hasOwnProperty.call(valueMap, key)) {
      const hit = fromMap(valueMap[key]);
      if (hit) return hit;
    }
  }
  if (text) {
    const norm = geoKey(text);
    if (norm) {
      for (const [key, id] of Object.entries(valueMap)) {
        if (geoKey(key) === norm) {
          const hit = fromMap(id);
          if (hit) return hit;
        }
      }
    }
  }

  // 2. SOATO kodi.
  for (const key of [text, raw]) {
    if (key && /^17\d{5}$/.test(key)) {
      const found = districts.find((d) => d.sato_code === key);
      if (found) return { district: found, via: 'sato' };
    }
  }

  // 3. Aniq nom (yagona).
  if (text) {
    const norm = geoKey(text);
    if (norm) {
      let candidates = districts.filter((d) => geoKey(d.name) === norm);
      if (candidates.length > 1) {
        candidates = candidates.filter((d) => regionMatches(region, d));
      }
      if (candidates.length === 1) {
        return { district: candidates[0], via: 'name' };
      }
      if (candidates.length > 1) {
        return { district: null, via: null, ambiguous: true };
      }
    }
  }
  return { district: null, via: null };
}

/**
 * «Moslashtirish» tavsiyasi: avval aniq nom, bo'lmasa taxminiy (≥ 0.75 va
 * ikkinchisidan kamida 0.05 oldinda; «Qibrai» → «Qibray», «Чиланзарский» →
 * «Chilonzor»). Operator tasdiqlaydi — avtomatik yozilmaydi.
 */
export function suggestDistrict(
  value: string,
  districts: ElchiDistrict[],
): { district: ElchiDistrict | null; match: 'exact' | 'fuzzy' | null } {
  const exact = resolveCrmDistrict({
    text: value,
    raw: null,
    region: null,
    valueMap: {},
    districts,
  });
  if (exact.district) return { district: exact.district, match: 'exact' };
  const norm = geoKey(value);
  if (!norm || exact.ambiguous) return { district: null, match: null };
  const scored = districts
    .map((d) => ({ d, score: simRatio(norm, geoKey(d.name)) }))
    .sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (
    best &&
    best.score >= 0.75 &&
    (!second || best.score - second.score >= 0.05)
  ) {
    return { district: best.d, match: 'fuzzy' };
  }
  return { district: null, match: null };
}

export interface CrmOrderDraft {
  customer_name: string;
  phone: string | null;
  phone_raw: string | null;
  extra_phone: string | null;
  address: string | null;
  district_value: string | null;
  district_id: string | null;
  district_name: string | null;
  total_price: number | null;
  items: Array<{ name: string; quantity: number }> | string | null;
  comment: string | null;
}

export interface CrmDraftResult {
  draft: CrmOrderDraft;
  /** Bo'sh qolgan maydonlar (preview ogohlantirishi). */
  missing: string[];
  /** Birinchi to'suvchi sabab yoki `null` — buyurtma yaratish mumkin. */
  reason: CrmSkipReason | null;
  detail: string | null;
  meta: Record<string, unknown> | null;
}

/** Bitim + sozlama → buyurtma loyihasi (yaratmaydi). */
export function buildCrmOrderDraft(
  deal: CrmDeal,
  cfg: StoredCrmConfig,
  districts: ElchiDistrict[],
): CrmDraftResult {
  const map = effectiveFieldMap(cfg);
  const missing: string[] = [];

  const phoneRaw = asText(readCrmValue(deal, map.phone));
  const phone = phoneRaw ? normalizeUzPhone(phoneRaw) : null;
  const extraRaw = asText(readCrmValue(deal, map.extra_phone));
  const extraPhone = extraRaw ? (normalizeUzPhone(extraRaw) ?? null) : null;
  const customerName =
    asText(readCrmValue(deal, map.customer_name)) ??
    asText(deal.values['contact.name']) ??
    asText(deal.values['contact.FULL_NAME']) ??
    deal.name ??
    'CRM mijoz';
  const address = asText(readCrmValue(deal, map.address));
  const districtText = asText(readCrmValue(deal, map.district));
  const districtRaw = map.district
    ? asText(deal.raw[map.district] ?? null)
    : null;
  const regionText = asText(readCrmValue(deal, map.region));
  const priceValue = readCrmValue(deal, map.total_price);
  const price = parseCrmPrice(priceValue);
  const comment = asText(readCrmValue(deal, map.comment));
  const items =
    map.items === 'products'
      ? deal.products.map((p) => ({ name: p.name, quantity: p.quantity }))
      : asText(readCrmValue(deal, map.items));

  const resolution =
    districtText || districtRaw
      ? resolveCrmDistrict({
          text: districtText,
          raw: districtRaw,
          region: regionText,
          valueMap: cfg.district_value_map,
          districts,
        })
      : { district: null, via: null };

  if (!phoneRaw) missing.push('phone');
  if (!address) missing.push('address');
  if (!districtText && !districtRaw) missing.push('district');
  if (price === null) missing.push('total_price');
  if (!map.district) missing.push('field_map.district');

  const draft: CrmOrderDraft = {
    customer_name: customerName,
    phone,
    phone_raw: phoneRaw,
    extra_phone: extraPhone,
    address,
    district_value: districtText ?? districtRaw,
    district_id: resolution.district?.id ?? null,
    district_name: resolution.district?.name ?? null,
    total_price: price !== null && Number.isFinite(price) ? price : null,
    items: Array.isArray(items) ? (items.length ? items : null) : items,
    comment,
  };

  let reason: CrmSkipReason | null = null;
  let detail: string | null = null;
  let meta: Record<string, unknown> | null = null;
  if (!phoneRaw) {
    reason = 'phone_missing';
    detail = "Telefon bo'sh";
  } else if (!phone) {
    reason = 'phone_invalid';
    detail = `Telefon noto'g'ri: «${phoneRaw.slice(0, 40)}»`;
  } else if (!districtText && !districtRaw) {
    reason = 'district_missing';
    detail = "Tuman bo'sh";
  } else if (!resolution.district) {
    reason = 'district_unresolved';
    const shown = (districtText ?? districtRaw ?? '').slice(0, 80);
    detail = resolution.ambiguous
      ? `Tuman «${shown}» bir nechta viloyatda bor — moslashtiring`
      : `Tuman «${shown}» Elchi'da moslanmagan`;
    meta = {
      district_value: districtText ?? districtRaw,
      district_raw: districtRaw,
      field_ref: map.district ?? null,
    };
  } else if (price === null) {
    reason = 'price_missing';
    detail = "Summa bo'sh";
  } else if (!Number.isFinite(price) || price <= 0) {
    reason = 'price_invalid';
    detail = Number.isFinite(price)
      ? `Summa ${formatSom(price)}`
      : `Summa noto'g'ri: «${String(priceValue).slice(0, 40)}»`;
  }
  return { draft, missing, reason, detail, meta };
}

/**
 * `order.receive_external` uchun SUKUT kalitlaridagi obyekt (order-service
 * `options.normalized` — ulanishning `field_mapping` i e'tiborsiz). Viloyat
 * YUBORILMAYDI: order-service uni tumandan o'zi aniqlaydi.
 */
export function draftToExternalOrder(
  dealId: string,
  draft: CrmOrderDraft,
): Record<string, unknown> {
  return {
    id: dealId,
    full_name: draft.customer_name,
    phone: draft.phone,
    ...(draft.extra_phone ? { additional_phone: draft.extra_phone } : {}),
    address: draft.address,
    district: draft.district_id,
    total_price: draft.total_price,
    comment: draft.comment,
    items: draft.items ?? [],
  };
}
