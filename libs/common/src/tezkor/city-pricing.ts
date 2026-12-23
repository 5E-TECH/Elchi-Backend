import type {
  CityPriceSource,
  CityServiceLevel,
  CitySizeClass,
} from './city-order.contract';
import { CityStatus } from './city-status';

/**
 * ELCHI TEZKOR — NARX (BE-02 PR-B, TZ M-04, AD-02, «Tarif tarkibi»).
 *
 * Sof funksiyalar (DB'siz): tarif parametrlari (`city_tariff_version.params`)
 * tekshiruvi, yetkazish narxi, bekor qilish haqi (T-10), masofa va poligon
 * geometriyasi. logistics-service (`logistics.city.quote`) va order-service
 * (yaratish, tahrir, bekor) bir xil hisobni shu yerdan oladi.
 *
 * ⚠️ Tarif RAQAMLARI kodda YO'Q: ular faqat tasdiqlangan
 * `city_tariff_version.params` dan keladi (ega hali bermagan). Faol tarif
 * yo'q / params noto'g'ri — 409 `CITY_TARIFF_NOT_CONFIGURED`.
 */

/** Q-14 tavsiyasi: zaxira jadvalda juftlik yo'q — to'g'ri chiziq × 1,4. */
export const CITY_STRAIGHT_LINE_COEFFICIENT_DEFAULT = 1.4;

/** Narx (quote) amal qilish muddati — yaratishda qayta ishlatiladi. */
export const CITY_QUOTE_TTL_MS = 15 * 60 * 1000;

/** Yandex Router taym-auti (dizaynda [N] s — PR-B qarori). */
export const CITY_YANDEX_ROUTER_TIMEOUT_MS = 3_000;

/**
 * `city_tariff_version.params` dagi PR-B o'qiydigan kalitlar (so'm, km,
 * daqiqa). Qolgan kalitlar (kutish, qaytarish, saqlash, kuryer haqi
 * komponentlari …) keyingi epiklarda o'qiladi — bu yerda tekshirilmaydi.
 */
export interface CityTariffPricing {
  /** `base_km` gacha narx, so'm. */
  base_price: number;
  /** Bazaviy narx qamraydigan masofa, km (≥ 0). */
  base_km: number;
  /** `base_km` dan keyingi HAR BOSHLANGAN km, so'm. */
  per_km: number;
  /** Eng kam narx (o'lcham/tezkor ustamasidan oldin), so'm. */
  min_price: number;
  /** Eng uzoq yo'l masofasi, km — oshsa `DISTANCE_TOO_LONG`. */
  max_distance_km: number;
  /** M o'lcham ustamasi, so'm (S — 0). */
  size_m_surcharge: number;
  /** L o'lcham ustamasi, so'm. */
  size_l_surcharge: number;
  /** Tezkor (express) koeffitsienti, ≥ 1 (yetkazish narxiga ko'paytiriladi). */
  express_coefficient: number;
  /** COD komissiyasi, % (tovar summasidan; pilotda 0). */
  cod_commission_pct: number;
  /** Zaxira: to'g'ri chiziq × koeffitsient (≥ 1; yo'q — 1,4). */
  straight_line_coefficient: number;
  /** T-10: kech bekor qilish haqi (biriktirilgandan `cancel_grace_minutes` keyin), so'm. */
  late_cancel_fee: number;
  /** T-10: biriktirilgandan keyingi imtiyozli (bepul) bekor qilish, daqiqa. */
  cancel_grace_minutes: number;
  /** T-10 (`at_pickup`) / T-07 / T-08: chaqiruv haqi, so'm. */
  call_fee: number;
}

type NumericKey = Exclude<keyof CityTariffPricing, never>;

const REQUIRED_KEYS: readonly NumericKey[] = [
  'base_price',
  'base_km',
  'per_km',
  'min_price',
  'max_distance_km',
  'size_m_surcharge',
  'size_l_surcharge',
  'express_coefficient',
  'cod_commission_pct',
  'late_cancel_fee',
  'cancel_grace_minutes',
  'call_fee',
];

export type CityTariffParamsCheck =
  | { ok: true; value: CityTariffPricing }
  | { ok: false; field: string; message: string };

const isNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * `params` → narx kalitlari. Hammasi majburiy, chekli, ≥ 0;
 * `express_coefficient` ≥ 1, `cod_commission_pct` ≤ 100,
 * `max_distance_km` > 0, `straight_line_coefficient` ixtiyoriy (≥ 1).
 */
export function parseCityTariffParams(params: unknown): CityTariffParamsCheck {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, field: 'params', message: 'params obyekt emas' };
  }
  const source = params as Record<string, unknown>;
  const value: Partial<CityTariffPricing> = {};
  for (const key of REQUIRED_KEYS) {
    const item = source[key];
    if (!isNum(item) || item < 0) {
      return {
        ok: false,
        field: key,
        message: `«${key}» majburiy va manfiy bo'lmagan son bo'lishi kerak`,
      };
    }
    value[key] = item;
  }
  if ((value.express_coefficient ?? 0) < 1) {
    return {
      ok: false,
      field: 'express_coefficient',
      message: '«express_coefficient» ≥ 1 bo‘lishi kerak',
    };
  }
  if ((value.cod_commission_pct ?? 0) > 100) {
    return {
      ok: false,
      field: 'cod_commission_pct',
      message: '«cod_commission_pct» ≤ 100 bo‘lishi kerak',
    };
  }
  if ((value.max_distance_km ?? 0) <= 0) {
    return {
      ok: false,
      field: 'max_distance_km',
      message: '«max_distance_km» > 0 bo‘lishi kerak',
    };
  }
  const coefficient = source.straight_line_coefficient;
  if (coefficient === undefined || coefficient === null) {
    value.straight_line_coefficient = CITY_STRAIGHT_LINE_COEFFICIENT_DEFAULT;
  } else if (!isNum(coefficient) || coefficient < 1) {
    return {
      ok: false,
      field: 'straight_line_coefficient',
      message: '«straight_line_coefficient» ≥ 1 son bo‘lishi kerak',
    };
  } else {
    value.straight_line_coefficient = coefficient;
  }
  return { ok: true, value: value as CityTariffPricing };
}

/** Yaratishda qotiriladigan bekor qilish shartlari (`fee_breakdown.cancel_policy`). */
export interface CityCancelPolicy {
  late_cancel_fee: number;
  cancel_grace_minutes: number;
  call_fee: number;
}

export interface CityFeeBreakdown {
  tariff_version_id: string;
  tariff_version: number;
  distance_m: number;
  price_source: CityPriceSource;
  base_price: number;
  base_km: number;
  extra_km: number;
  per_km: number;
  distance_fee: number;
  min_price: number;
  min_price_applied: boolean;
  size_class: CitySizeClass;
  size_surcharge: number;
  service_level: CityServiceLevel;
  express_coefficient: number;
  express_surcharge: number;
  /** Yetkazish (tovarsiz) — o'lcham va tezkor ustamasi bilan. */
  delivery_fee: number;
  cod_commission_pct: number;
  cod_commission_base: number;
  cod_commission: number;
  /** `quoted_fee` — `delivery_fee + cod_commission`. */
  total: number;
  cancel_policy: CityCancelPolicy;
}

const roundSum = (value: number): number => Math.round(value);

/**
 * Yetkazish narxi (so'm, butun):
 *
 *   extra_km      = max(0, ⌈(masofa − base_km)⌉)        — har boshlangan km
 *   distance_fee  = base_price + extra_km × per_km
 *   delivery      = max(distance_fee, min_price) + o'lcham ustamasi
 *   tezkor        = round(delivery × express_coefficient) − delivery
 *   cod_commission= round(tovar COD × cod_commission_pct / 100)
 *   total         = delivery + tezkor + cod_commission
 *
 * `cod_commission_base` — tovar summasi (naqd to'lovda), yetkazish haqisiz.
 */
export function computeCityFee(
  tariff: CityTariffPricing,
  input: {
    tariffVersionId: string;
    tariffVersion: number;
    distanceM: number;
    priceSource: CityPriceSource;
    sizeClass: CitySizeClass;
    serviceLevel: CityServiceLevel;
    codCommissionBase: number;
  },
): CityFeeBreakdown {
  const distanceM = Math.max(0, Math.round(input.distanceM));
  const extraM = distanceM - tariff.base_km * 1000;
  const extraKm = extraM > 0 ? Math.ceil(extraM / 1000 - 1e-9) : 0;
  const distanceFee = roundSum(tariff.base_price + extraKm * tariff.per_km);
  const minApplied = distanceFee < tariff.min_price;
  const sizeSurcharge =
    input.sizeClass === 'L'
      ? tariff.size_l_surcharge
      : input.sizeClass === 'M'
        ? tariff.size_m_surcharge
        : 0;
  const delivery = roundSum(
    Math.max(distanceFee, tariff.min_price) + sizeSurcharge,
  );
  const expressSurcharge =
    input.serviceLevel === 'express'
      ? roundSum(delivery * tariff.express_coefficient) - delivery
      : 0;
  const deliveryFee = delivery + expressSurcharge;
  const base = Math.max(0, input.codCommissionBase);
  const codCommission = roundSum((base * tariff.cod_commission_pct) / 100);
  return {
    tariff_version_id: input.tariffVersionId,
    tariff_version: input.tariffVersion,
    distance_m: distanceM,
    price_source: input.priceSource,
    base_price: tariff.base_price,
    base_km: tariff.base_km,
    extra_km: extraKm,
    per_km: tariff.per_km,
    distance_fee: distanceFee,
    min_price: tariff.min_price,
    min_price_applied: minApplied,
    size_class: input.sizeClass,
    size_surcharge: sizeSurcharge,
    service_level: input.serviceLevel,
    express_coefficient:
      input.serviceLevel === 'express' ? tariff.express_coefficient : 1,
    express_surcharge: expressSurcharge,
    delivery_fee: deliveryFee,
    cod_commission_pct: tariff.cod_commission_pct,
    cod_commission_base: base,
    cod_commission: codCommission,
    total: deliveryFee + codCommission,
    cancel_policy: {
      late_cancel_fee: tariff.late_cancel_fee,
      cancel_grace_minutes: tariff.cancel_grace_minutes,
      call_fee: tariff.call_fee,
    },
  };
}

/**
 * Yaratishda tovar summasi quote'dagidan farq qilsa — faqat COD komissiyasi
 * qayta hisoblanadi (masofa, o'lcham, tezkor qotirilgan quote'dan).
 */
export function withCityCodCommission(
  breakdown: CityFeeBreakdown,
  codCommissionBase: number,
): CityFeeBreakdown {
  const base = Math.max(0, codCommissionBase);
  const codCommission = roundSum((base * breakdown.cod_commission_pct) / 100);
  return {
    ...breakdown,
    cod_commission_base: base,
    cod_commission: codCommission,
    total: breakdown.delivery_fee + codCommission,
  };
}

/* ─── T-10 bekor qilish haqi (nostandart #1–3) ─────────────────────────── */

export type CityCancelFeeRule =
  /** Kuryer hali biriktirilmagan (`created`, `searching`, `escalated`) — bepul. */
  | 'free_before_assign'
  /** Biriktirilgandan keyin imtiyozli daqiqalar ichida — bepul. */
  | 'free_grace'
  /** Imtiyozdan keyin (`assigned`) — kech bekor qilish haqi. */
  | 'late_cancel'
  /** Kuryer olish nuqtasida (`at_pickup`) — chaqiruv haqi. */
  | 'call_fee'
  /** `pickup_failed` — chaqiruv haqi T-08 da olingan, bekor bepul. */
  | 'free_after_pickup_failed';

export interface CityCancelFeeResult {
  fee: number;
  rule: CityCancelFeeRule;
  /** `free_grace` / `late_cancel` — imtiyoz tugaydigan vaqt (ISO). */
  grace_until: string | null;
}

/** T-10 dan bekor qilinadigan statuslar. */
export const CITY_CANCELLABLE_STATUSES: readonly CityStatus[] = Object.freeze([
  CityStatus.CREATED,
  CityStatus.SEARCHING,
  CityStatus.ESCALATED,
  CityStatus.ASSIGNED,
  CityStatus.AT_PICKUP,
  CityStatus.PICKUP_FAILED,
]);

/**
 * T-10 ushlanadigan summa. `null` — bu statusdan bekor qilib bo'lmaydi
 * (tovar olingan yoki yopilgan).
 */
export function computeCityCancelFee(
  policy: CityCancelPolicy,
  input: { status: CityStatus; assignedAt: Date | null; now: Date },
): CityCancelFeeResult | null {
  switch (input.status) {
    case CityStatus.CREATED:
    case CityStatus.SEARCHING:
    case CityStatus.ESCALATED:
      return { fee: 0, rule: 'free_before_assign', grace_until: null };
    case CityStatus.ASSIGNED: {
      const assigned = input.assignedAt ?? input.now;
      const graceUntil = new Date(
        assigned.getTime() + policy.cancel_grace_minutes * 60_000,
      );
      return input.now.getTime() <= graceUntil.getTime()
        ? { fee: 0, rule: 'free_grace', grace_until: graceUntil.toISOString() }
        : {
            fee: roundSum(policy.late_cancel_fee),
            rule: 'late_cancel',
            grace_until: graceUntil.toISOString(),
          };
    }
    case CityStatus.AT_PICKUP:
      return {
        fee: roundSum(policy.call_fee),
        rule: 'call_fee',
        grace_until: null,
      };
    case CityStatus.PICKUP_FAILED:
      return { fee: 0, rule: 'free_after_pickup_failed', grace_until: null };
    default:
      return null;
  }
}

/** `fee_breakdown.cancel_policy` (yaratishda qotirilgan) — o'qish. */
export function readCityCancelPolicy(
  breakdown: unknown,
): CityCancelPolicy | null {
  const policy = (breakdown as { cancel_policy?: unknown } | null)
    ?.cancel_policy as Record<string, unknown> | undefined;
  if (!policy || typeof policy !== 'object') return null;
  const { late_cancel_fee, cancel_grace_minutes, call_fee } = policy;
  if (
    !isNum(late_cancel_fee) ||
    !isNum(cancel_grace_minutes) ||
    !isNum(call_fee)
  ) {
    return null;
  }
  return { late_cancel_fee, cancel_grace_minutes, call_fee };
}

/* ─── geometriya (PostGIS'siz) ─────────────────────────────────────────── */

export interface CityPoint {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number): number => (deg * Math.PI) / 180;

/** Ikki nuqta orasidagi to'g'ri chiziq (haversine), metr. */
export function haversineMeters(a: CityPoint, b: CityPoint): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

type Ring = readonly (readonly number[])[];

/** Nur usuli; GeoJSON halqa — `[lng, lat]` juftliklari. */
function ringContains(ring: Ring, point: CityPoint): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (
      !isNum(xi) ||
      !isNum(yi) ||
      !isNum(xj) ||
      !isNum(yj) ||
      yi > point.lat === yj > point.lat
    ) {
      continue;
    }
    const x = ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (point.lng < x) inside = !inside;
  }
  return inside;
}

function polygonContains(rings: unknown, point: CityPoint): boolean {
  if (!Array.isArray(rings) || !rings.length) return false;
  const [outer, ...holes] = rings as Ring[];
  if (!Array.isArray(outer) || !ringContains(outer, point)) return false;
  return !holes.some(
    (hole) => Array.isArray(hole) && ringContains(hole, point),
  );
}

/**
 * GeoJSON (`Polygon`, `MultiPolygon`, `Feature`, `FeatureCollection`) nuqtani
 * o'z ichiga oladimi. Noma'lum shakl — `false` (xavfsiz: hududdan tashqari).
 */
export function geoJsonContainsPoint(
  geojson: unknown,
  point: CityPoint,
): boolean {
  const shape = geojson as {
    type?: unknown;
    coordinates?: unknown;
    geometry?: unknown;
    features?: unknown;
  } | null;
  if (!shape || typeof shape !== 'object') return false;
  switch (shape.type) {
    case 'Polygon':
      return polygonContains(shape.coordinates, point);
    case 'MultiPolygon':
      return (
        Array.isArray(shape.coordinates) &&
        shape.coordinates.some((polygon) => polygonContains(polygon, point))
      );
    case 'Feature':
      return geoJsonContainsPoint(shape.geometry, point);
    case 'FeatureCollection':
      return (
        Array.isArray(shape.features) &&
        shape.features.some((feature) => geoJsonContainsPoint(feature, point))
      );
    default:
      return false;
  }
}

/* ─── logistics.city.quote kontrakti ──────────────────────────────────── */

export interface CityQuoteRequest {
  pickup: CityPoint;
  dropoff: CityPoint;
  size_class: CitySizeClass;
  service_level: CityServiceLevel;
  /** COD komissiyasi asosi — tovar summasi (naqd), so'm. */
  cod_commission_base?: number;
}

export interface CityQuoteResult {
  distance_m: number;
  price_source: CityPriceSource;
  price_needs_review: boolean;
  tariff_version_id: string;
  tariff_version: number;
  fee: number;
  breakdown: CityFeeBreakdown;
  pickup_district_id: string | null;
  dropoff_district_id: string | null;
  dropoff_region_id: string | null;
  service_area_id: string;
}
