import { Roles } from '../../enums';
import {
  CITY_STRAIGHT_LINE_COEFFICIENT_DEFAULT,
  type CityTariffPricing,
} from './city-pricing';

/**
 * ELCHI TEZKOR — ADMIN: TARIF, XIZMAT HUDUDI, ZAXIRA MASOFA (BE-02 PR-C;
 * TZ AD-02, AD-04; dizayn «API» → Admin).
 *
 * Egasi — logistics-service (`city_tariff_version`, `service_area`,
 * `city_fallback_distance`, migratsiya 1716000000306).
 *
 * Tarif — 2 bosqichli (huquqlar matritsasi: «Tarif … | admin | ha»):
 *   POST /tezkor/admin/tariffs (admin)
 *     → logistics `logistics.city.tariff.propose`: parametrlar tekshiriladi,
 *       `city_tariff_version(status = pending)` QORALAMA + finance
 *       `approval_request(kind = tariff_change, entity = shu versiya)`
 *   POST /tezkor/approvals/:id/approve (BOSHQA admin)
 *     → finance bajaruvchisi outbox → `logistics.city.tariff.apply`
 *       (`approval_id` bo'yicha idempotent) → `approved`, `effective_from`
 *       = max(so'ralgan sana, tasdiq vaqti). Kelajak sana uchun job kerak
 *       emas: amaldagi tarif so'rovi `effective_from <= now()`.
 *   rad / bekor → outbox `logistics.city.tariff.release` → `rejected` /
 *       `cancelled`.
 *
 * Xizmat hududi va zaxira masofa jadvali — dizaynda 2 bosqichli EMAS
 * (★ yo'q): admin / superadmin darhol o'zgartiradi, har o'zgarish
 * `activity_logs` ga (eski va yangi qiymat bilan).
 */

/** Tarif, hudud, masofa jadvalini KO'RA oladiganlar (moliya — o'qish). */
export const TEZKOR_CITY_ADMIN_READ_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.FINANCE,
]);
/** O'zgartira (tarifni — taklif qila) oladiganlar. */
export const TEZKOR_CITY_ADMIN_WRITE_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
]);

/**
 * `tariff_change` so'rovining obyekti: `entity_type = city_tariff`,
 * `entity_id = city_km` (tarif turi) — finance `single_pending` shu juftlik
 * bo'yicha qulflaydi, ya'ni BIR VAQTDA bitta tarif taklifi. Qoralama
 * versiya — `payload.tariff_version_id`.
 */
export const TEZKOR_CITY_TARIFF_ENTITY_TYPE = 'city_tariff';
export const TEZKOR_CITY_TARIFF_ENTITY_ID = 'city_km';

/** logistics-service RMQ buyruqlari (`logistics.city.*`). */
export const TEZKOR_CITY_ADMIN_CMD = {
  tariffList: 'logistics.city.tariff.list',
  tariffGet: 'logistics.city.tariff.get',
  /** Qoralama versiya + finance `tariff_change` so'rovi. */
  tariffPropose: 'logistics.city.tariff.propose',
  /** FAQAT finance outbox (tasdiqdan keyin). `approval_id` bo'yicha idempotent. */
  tariffApply: 'logistics.city.tariff.apply',
  /** FAQAT finance outbox (rad / bekor) — qoralama yopiladi. */
  tariffRelease: 'logistics.city.tariff.release',
  /** Kalkulyator (AD-02): qoralama yoki mavjud versiya bilan narx. */
  tariffCalculate: 'logistics.city.tariff.calculate',
  serviceAreaGet: 'logistics.city.service_area.get',
  serviceAreaPut: 'logistics.city.service_area.put',
  fallbackList: 'logistics.city.fallback_distance.list',
  fallbackPut: 'logistics.city.fallback_distance.put',
} as const;

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga ham kiritilgan). */
export const TEZKOR_CITY_ADMIN_ERROR_CODES = {
  /** 400 — tarif parametri noto'g'ri / noma'lum / yetishmaydi; `field`. */
  TARIFF_PARAMS_INVALID: 'CITY_TARIFF_PARAMS_INVALID',
  /** 404 — tarif versiyasi topilmadi. */
  TARIFF_NOT_FOUND: 'CITY_TARIFF_NOT_FOUND',
  /** 409 — tasdiq kutayotgan qoralama bor; `tariff_version_id`, `approval_id`. */
  TARIFF_PENDING_EXISTS: 'CITY_TARIFF_PENDING_EXISTS',
  /** 400 — xizmat hududi poligoni noto'g'ri; `field`. */
  SERVICE_AREA_INVALID: 'CITY_SERVICE_AREA_INVALID',
  /** 400 — zaxira masofa jadvali noto'g'ri; `field`, `index`. */
  FALLBACK_DISTANCE_INVALID: 'CITY_FALLBACK_DISTANCE_INVALID',
  /** 400 — tuman topilmadi; `district_ids`. */
  DISTRICT_NOT_FOUND: 'CITY_DISTRICT_NOT_FOUND',
} as const;

/* ─── tarif parametrlari (to'liq sxema) ─────────────────────────────── */

type ParamKind = 'money' | 'km' | 'minutes' | 'days' | 'pct' | 'coef';

interface ParamRule {
  kind: ParamKind;
  required: boolean;
  /** UI / xato matni uchun o'zbekcha nom. */
  label: string;
}

/**
 * `city_tariff_version.params` kalitlari (dizayn «Ma'lumotlar modeli» →
 * `city_tariff_version`, TZ «Tarif tarkibi»). Majburiylari — narx hisobi
 * (PR-B `parseCityTariffParams`); ixtiyoriylari keyingi epiklarda
 * o'qiladi (kutish, qaytarish, saqlash, yetkazilmagan, kuryer haqi,
 * kafolat). Noma'lum kalit — 400 (xato yozuv jim saqlanib qolmasin).
 */
export const CITY_TARIFF_PARAM_RULES: Readonly<Record<string, ParamRule>> =
  Object.freeze({
    base_price: { kind: 'money', required: true, label: 'Bazaviy narx' },
    base_km: { kind: 'km', required: true, label: 'Bazaviy masofa, km' },
    per_km: { kind: 'money', required: true, label: 'Har qo‘shimcha km' },
    min_price: { kind: 'money', required: true, label: 'Minimal narx' },
    max_distance_km: {
      kind: 'km',
      required: true,
      label: 'Maksimal masofa, km',
    },
    size_m_surcharge: { kind: 'money', required: true, label: 'M ustamasi' },
    size_l_surcharge: { kind: 'money', required: true, label: 'L ustamasi' },
    express_coefficient: {
      kind: 'coef',
      required: true,
      label: 'Tezkor koeffitsienti',
    },
    cod_commission_pct: {
      kind: 'pct',
      required: true,
      label: 'COD komissiyasi, %',
    },
    late_cancel_fee: {
      kind: 'money',
      required: true,
      label: 'Kech bekor qilish haqi',
    },
    cancel_grace_minutes: {
      kind: 'minutes',
      required: true,
      label: 'Imtiyozli bekor qilish, daqiqa',
    },
    call_fee: { kind: 'money', required: true, label: 'Chaqiruv haqi' },
    straight_line_coefficient: {
      kind: 'coef',
      required: false,
      label: 'To‘g‘ri chiziq koeffitsienti',
    },
    pickup_wait_free_minutes: {
      kind: 'minutes',
      required: false,
      label: 'Do‘konda bepul kutish, daqiqa',
    },
    pickup_wait_per_minute: {
      kind: 'money',
      required: false,
      label: 'Do‘konda kutish, daqiqasiga',
    },
    pickup_wait_max_minutes: {
      kind: 'minutes',
      required: false,
      label: 'Do‘konda pullik kutish, ko‘pi bilan daqiqa',
    },
    dropoff_wait_free_minutes: {
      kind: 'minutes',
      required: false,
      label: 'Oluvchida bepul kutish, daqiqa',
    },
    dropoff_wait_per_minute: {
      kind: 'money',
      required: false,
      label: 'Oluvchida kutish, daqiqasiga',
    },
    dropoff_wait_max_minutes: {
      kind: 'minutes',
      required: false,
      label: 'Oluvchida pullik kutish, ko‘pi bilan daqiqa',
    },
    return_fee: { kind: 'money', required: false, label: 'Qaytarish haqi' },
    storage_free_days: {
      kind: 'days',
      required: false,
      label: 'Filialda bepul saqlash, kun',
    },
    storage_fee_per_day: {
      kind: 'money',
      required: false,
      label: 'Saqlash, kunlik',
    },
    failed_delivery_pct: {
      kind: 'pct',
      required: false,
      label: 'Yetkazilmaganda yetkazish haqidan, %',
    },
    courier_base_fee: {
      kind: 'money',
      required: false,
      label: 'Kuryer haqi: bazaviy',
    },
    courier_per_km: {
      kind: 'money',
      required: false,
      label: 'Kuryer haqi: har km',
    },
    courier_empty_run_per_km: {
      kind: 'money',
      required: false,
      label: 'Kuryer haqi: bo‘sh yo‘l, har km',
    },
    courier_express_share_pct: {
      kind: 'pct',
      required: false,
      label: 'Kuryer ulushi: tezkor ustamasidan, %',
    },
    courier_wait_share_pct: {
      kind: 'pct',
      required: false,
      label: 'Kuryer ulushi: kutish haqidan, %',
    },
    courier_return_fee: {
      kind: 'money',
      required: false,
      label: 'Kuryer haqi: qaytarish',
    },
    courier_late_cancel_share_pct: {
      kind: 'pct',
      required: false,
      label: 'Kuryer ulushi: kech bekor qilishdan, %',
    },
    courier_call_share_pct: {
      kind: 'pct',
      required: false,
      label: 'Kuryer ulushi: chaqiruv haqidan, %',
    },
    courier_guaranteed_min_per_hour: {
      kind: 'money',
      required: false,
      label: 'Kafolatlangan minimum, so‘m/soat',
    },
  });

/** Pul qiymatining aqlli chegarasi (so'm) — xato raqam (qo'shimcha nol) ushlansin. */
export const CITY_TARIFF_MONEY_MAX = 10_000_000;
export const CITY_TARIFF_KM_MAX = 200;
export const CITY_TARIFF_MINUTES_MAX = 24 * 60;
export const CITY_TARIFF_DAYS_MAX = 365;
export const CITY_TARIFF_COEF_MAX = 10;

export type CityTariffParamsStrictCheck =
  | {
      ok: true;
      /** Saqlanadigan qiymat (faqat ma'lum kalitlar). */
      value: Record<string, number>;
      pricing: CityTariffPricing;
    }
  | { ok: false; field: string; message: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

/**
 * Tarif taklifi va qo'llashda to'liq tekshiruv: hamma majburiy kalit bor,
 * noma'lum kalit yo'q; pul 0…10 000 000 so'm (butun), km 0…200 (`max_distance_km`
 * > 0), daqiqa / kun — butun, % 0…100, koeffitsient 1…10. Mantiq:
 * `min_price ≤ max …` emas — `express_coefficient ≥ 1`,
 * `max_distance_km > base_km`.
 */
export function checkCityTariffParamsStrict(
  params: unknown,
): CityTariffParamsStrictCheck {
  if (!isPlainObject(params)) {
    return {
      ok: false,
      field: 'params',
      message: 'params obyekt bo‘lishi kerak',
    };
  }
  for (const key of Object.keys(params)) {
    if (!(key in CITY_TARIFF_PARAM_RULES)) {
      return {
        ok: false,
        field: key,
        message: `Noma’lum tarif parametri: «${key}»`,
      };
    }
  }
  const value: Record<string, number> = {};
  for (const [key, rule] of Object.entries(CITY_TARIFF_PARAM_RULES)) {
    const raw = params[key];
    if (raw === undefined || raw === null) {
      if (rule.required) {
        return {
          ok: false,
          field: key,
          message: `«${rule.label}» (${key}) majburiy`,
        };
      }
      continue;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      return {
        ok: false,
        field: key,
        message: `«${rule.label}» (${key}) manfiy bo‘lmagan son bo‘lishi kerak`,
      };
    }
    const fail = (message: string): CityTariffParamsStrictCheck => ({
      ok: false,
      field: key,
      message: `«${rule.label}» (${key}) ${message}`,
    });
    switch (rule.kind) {
      case 'money':
        if (!Number.isInteger(raw)) return fail('butun so‘m bo‘lishi kerak');
        if (raw > CITY_TARIFF_MONEY_MAX) {
          return fail(`${CITY_TARIFF_MONEY_MAX} so‘mdan oshmasin`);
        }
        break;
      case 'km':
        if (raw > CITY_TARIFF_KM_MAX) {
          return fail(`${CITY_TARIFF_KM_MAX} km dan oshmasin`);
        }
        break;
      case 'minutes':
        if (!Number.isInteger(raw) || raw > CITY_TARIFF_MINUTES_MAX) {
          return fail(
            `0…${CITY_TARIFF_MINUTES_MAX} butun daqiqa bo‘lishi kerak`,
          );
        }
        break;
      case 'days':
        if (!Number.isInteger(raw) || raw > CITY_TARIFF_DAYS_MAX) {
          return fail(`0…${CITY_TARIFF_DAYS_MAX} butun kun bo‘lishi kerak`);
        }
        break;
      case 'pct':
        if (raw > 100) return fail('0…100 oralig‘ida bo‘lishi kerak');
        break;
      case 'coef':
        if (raw < 1 || raw > CITY_TARIFF_COEF_MAX) {
          return fail(`1…${CITY_TARIFF_COEF_MAX} oralig‘ida bo‘lishi kerak`);
        }
        break;
    }
    value[key] = raw;
  }
  if (value.max_distance_km <= 0) {
    return {
      ok: false,
      field: 'max_distance_km',
      message: '«Maksimal masofa» (max_distance_km) 0 dan katta bo‘lishi kerak',
    };
  }
  if (value.max_distance_km < value.base_km) {
    return {
      ok: false,
      field: 'max_distance_km',
      message:
        '«Maksimal masofa» (max_distance_km) bazaviy masofadan (base_km) kam bo‘lmasin',
    };
  }
  const pricing: CityTariffPricing = {
    base_price: value.base_price,
    base_km: value.base_km,
    per_km: value.per_km,
    min_price: value.min_price,
    max_distance_km: value.max_distance_km,
    size_m_surcharge: value.size_m_surcharge,
    size_l_surcharge: value.size_l_surcharge,
    express_coefficient: value.express_coefficient,
    cod_commission_pct: value.cod_commission_pct,
    straight_line_coefficient:
      value.straight_line_coefficient ?? CITY_STRAIGHT_LINE_COEFFICIENT_DEFAULT,
    late_cancel_fee: value.late_cancel_fee,
    cancel_grace_minutes: value.cancel_grace_minutes,
    call_fee: value.call_fee,
  };
  return { ok: true, value, pricing };
}

/** `logistics.city.tariff.apply` / `.release` kirishi (finance outbox). */
export interface TezkorCityTariffDecisionInput {
  approval_id?: unknown;
  tariff_version_id?: unknown;
  /** `apply`: tasdiq vaqti (ISO). */
  approved_at?: unknown;
  /** `apply`: taklifda so'ralgan kuchga kirish vaqti (ISO) yoki null. */
  effective_from?: unknown;
  approved_by?: unknown;
  requested_by?: unknown;
  /** `release`: `rejected` | `cancelled`. */
  status?: unknown;
}

/** Kelajakdagi `effective_from` — ko'pi bilan shuncha kun oldin. */
export const CITY_TARIFF_EFFECTIVE_FROM_MAX_DAYS = 90;

/** `logistics.city.tariff.propose` kirishi (gateway → logistics). */
export interface TezkorCityTariffProposeInput {
  params?: unknown;
  /** ISO vaqt; bo'sh — tasdiqlangan zahoti. */
  effective_from?: unknown;
  reason?: unknown;
  requester?: { id: string; roles: string[] };
}

/** `logistics.city.tariff.calculate` kirishi (AD-02 kalkulyator). */
export interface TezkorCityTariffCalculateInput {
  /** Qoralama parametrlar (to'liq sxema) YOKI … */
  params?: unknown;
  /** … mavjud versiya id; ikkalasi ham yo'q — amaldagi tarif. */
  tariff_version_id?: unknown;
  distance_km?: unknown;
  size_class?: unknown;
  service_level?: unknown;
  /** Naqdda COD komissiyasi asosi (tovar summasi), so'm. */
  cod_amount?: unknown;
}

/* ─── xizmat hududi (GeoJSON) ───────────────────────────────────────── */

/** Bitta halqadagi nuqtalar chegarasi (o'z-o'zini kesish tekshiruvi O(n²)). */
export const CITY_SERVICE_AREA_RING_POINTS_MAX = 2_000;
/** Poligon JSON hajmi, bayt. */
export const CITY_SERVICE_AREA_MAX_BYTES = 512 * 1024;
export const CITY_SERVICE_AREA_NAME_MAX = 128;

export type CityPolygonGeometry =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] };

export type CityServiceAreaCheck =
  | { ok: true; value: CityPolygonGeometry }
  | { ok: false; field: string; message: string };

type Position = [number, number];

const samePoint = (a: Position, b: Position): boolean =>
  a[0] === b[0] && a[1] === b[1];

/** Ikki kesma kesishadimi (umumiy uch nuqtasiz qo'shni qirralar bundan tashqari). */
function segmentsIntersect(
  p1: Position,
  p2: Position,
  p3: Position,
  p4: Position,
): boolean {
  const cross = (o: Position, a: Position, b: Position) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const onSegment = (o: Position, a: Position, b: Position) =>
    Math.min(o[0], a[0]) <= b[0] &&
    b[0] <= Math.max(o[0], a[0]) &&
    Math.min(o[1], a[1]) <= b[1] &&
    b[1] <= Math.max(o[1], a[1]);
  const d1 = cross(p3, p4, p1);
  const d2 = cross(p3, p4, p2);
  const d3 = cross(p1, p2, p3);
  const d4 = cross(p1, p2, p4);
  if (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  ) {
    return true;
  }
  return (
    (d1 === 0 && onSegment(p3, p4, p1)) ||
    (d2 === 0 && onSegment(p3, p4, p2)) ||
    (d3 === 0 && onSegment(p1, p2, p3)) ||
    (d4 === 0 && onSegment(p1, p2, p4))
  );
}

function checkRing(
  raw: unknown,
  field: string,
):
  | { ok: true; ring: Position[] }
  | { ok: false; field: string; message: string } {
  if (!Array.isArray(raw) || raw.length < 4) {
    return {
      ok: false,
      field,
      message: 'halqada kamida 4 nuqta bo‘lishi kerak (birinchisi = oxirgisi)',
    };
  }
  if (raw.length > CITY_SERVICE_AREA_RING_POINTS_MAX + 1) {
    return {
      ok: false,
      field,
      message: `halqada ko‘pi bilan ${CITY_SERVICE_AREA_RING_POINTS_MAX} nuqta`,
    };
  }
  const ring: Position[] = [];
  for (let i = 0; i < raw.length; i++) {
    const point = raw[i] as unknown;
    if (
      !Array.isArray(point) ||
      point.length < 2 ||
      point.length > 3 ||
      typeof point[0] !== 'number' ||
      typeof point[1] !== 'number' ||
      !Number.isFinite(point[0]) ||
      !Number.isFinite(point[1]) ||
      Math.abs(point[0]) > 180 ||
      Math.abs(point[1]) > 90
    ) {
      return {
        ok: false,
        field: `${field}[${i}]`,
        message: 'nuqta [lng, lat] (−180…180, −90…90) bo‘lishi kerak',
      };
    }
    ring.push([point[0], point[1]]);
  }
  if (!samePoint(ring[0], ring[ring.length - 1])) {
    return {
      ok: false,
      field,
      message: 'halqa yopiq emas: birinchi va oxirgi nuqta bir xil bo‘lsin',
    };
  }
  const open = ring.slice(0, -1);
  const distinct = new Set(open.map((p) => `${p[0]},${p[1]}`));
  if (distinct.size < 3 || distinct.size !== open.length) {
    return {
      ok: false,
      field,
      message: 'halqada kamida 3 ta har xil nuqta, takrorsiz',
    };
  }
  let area2 = 0;
  for (let i = 0; i < open.length; i++) {
    const [x1, y1] = open[i];
    const [x2, y2] = open[(i + 1) % open.length];
    area2 += x1 * y2 - x2 * y1;
  }
  if (Math.abs(area2) < 1e-12) {
    return {
      ok: false,
      field,
      message: 'halqa yuzasi nol (nuqtalar bir chiziqda)',
    };
  }
  const n = open.length;
  for (let i = 0; i < n; i++) {
    const a1 = open[i];
    const a2 = open[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      // Qo'shni qirralar (umumiy uch) — tekshirilmaydi.
      if (j === i || (j + 1) % n === i || (i + 1) % n === j) continue;
      if (segmentsIntersect(a1, a2, open[j], open[(j + 1) % n])) {
        return {
          ok: false,
          field,
          message: `halqa o‘zini kesib o‘tadi (${i}- va ${j}-qirralar)`,
        };
      }
    }
  }
  return { ok: true, ring };
}

function ringContainsPoint(ring: Position[], point: Position): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > point[1] === yj > point[1]) continue;
    const x = ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi;
    if (point[0] < x) inside = !inside;
  }
  return inside;
}

function checkPolygonRings(
  raw: unknown,
  field: string,
):
  | { ok: true; rings: Position[][] }
  | { ok: false; field: string; message: string } {
  if (!Array.isArray(raw) || raw.length < 1) {
    return {
      ok: false,
      field,
      message: 'poligonda kamida tashqi halqa bo‘lsin',
    };
  }
  const rings: Position[][] = [];
  for (let i = 0; i < raw.length; i++) {
    const check = checkRing(raw[i], `${field}[${i}]`);
    if (!check.ok) return check;
    rings.push(check.ring);
  }
  const [outer, ...holes] = rings;
  for (let h = 0; h < holes.length; h++) {
    if (!holes[h].slice(0, -1).every((p) => ringContainsPoint(outer, p))) {
      return {
        ok: false,
        field: `${field}[${h + 1}]`,
        message: 'teshik (ichki halqa) tashqi halqa ichida bo‘lishi kerak',
      };
    }
  }
  return { ok: true, rings };
}

/**
 * Xizmat hududi poligoni (AD-04): GeoJSON `Polygon` yoki `MultiPolygon`
 * (yoki shunday `geometry` li `Feature`). Har halqa yopiq, ≥ 4 nuqta,
 * koordinatalar diapazonda, takrorsiz, nol yuzasiz, o'zini kesmaydi;
 * teshiklar tashqi halqa ichida. Qaytadi — normallashgan geometriya
 * (`[lng, lat]`, balandliksiz).
 */
export function checkCityServiceAreaGeoJson(
  input: unknown,
): CityServiceAreaCheck {
  let shape = input as {
    type?: unknown;
    coordinates?: unknown;
    geometry?: unknown;
  };
  if (!isPlainObject(shape)) {
    return {
      ok: false,
      field: 'polygon',
      message: 'polygon GeoJSON obyekt bo‘lsin',
    };
  }
  let serialized = '';
  try {
    serialized = JSON.stringify(shape);
  } catch {
    return { ok: false, field: 'polygon', message: 'polygon JSON emas' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > CITY_SERVICE_AREA_MAX_BYTES) {
    return {
      ok: false,
      field: 'polygon',
      message: `polygon ${CITY_SERVICE_AREA_MAX_BYTES} baytdan oshmasin`,
    };
  }
  if (shape.type === 'Feature') {
    shape = (shape.geometry ?? null) as typeof shape;
    if (!isPlainObject(shape)) {
      return { ok: false, field: 'polygon.geometry', message: 'geometry yo‘q' };
    }
  }
  if (shape.type === 'Polygon') {
    const check = checkPolygonRings(shape.coordinates, 'polygon.coordinates');
    if (!check.ok) return check;
    return { ok: true, value: { type: 'Polygon', coordinates: check.rings } };
  }
  if (shape.type === 'MultiPolygon') {
    if (!Array.isArray(shape.coordinates) || !shape.coordinates.length) {
      return {
        ok: false,
        field: 'polygon.coordinates',
        message: 'MultiPolygon da kamida bitta poligon bo‘lsin',
      };
    }
    const polygons: Position[][][] = [];
    for (let i = 0; i < shape.coordinates.length; i++) {
      const check = checkPolygonRings(
        shape.coordinates[i],
        `polygon.coordinates[${i}]`,
      );
      if (!check.ok) return check;
      polygons.push(check.rings);
    }
    return { ok: true, value: { type: 'MultiPolygon', coordinates: polygons } };
  }
  return {
    ok: false,
    field: 'polygon.type',
    message: 'Faqat Polygon yoki MultiPolygon (yoki shunday Feature)',
  };
}

/** `PUT /tezkor/admin/service-area` kirishi. */
export interface TezkorServiceAreaPutInput {
  name?: unknown;
  polygon?: unknown;
  max_distance_km?: unknown;
  reason?: unknown;
  requester?: { id: string; roles: string[] };
}

/* ─── zaxira masofa jadvali (Q-14) ──────────────────────────────────── */

export const CITY_FALLBACK_ITEMS_MAX = 5_000;
/** Tuman → tuman masofasi, metr: 1…200 km. */
export const CITY_FALLBACK_DISTANCE_M_MAX = 200_000;

export interface CityFallbackDistanceItem {
  from_district_id: string;
  to_district_id: string;
  distance_m: number;
}

export type CityFallbackDistancesCheck =
  | { ok: true; value: CityFallbackDistanceItem[] }
  | { ok: false; field: string; index: number | null; message: string };

const DISTRICT_ID_RE = /^[1-9]\d{0,18}$/;

/**
 * Ommaviy upsert kirishi: 1…5000 juftlik, `distance_m` butun 1…200 000,
 * takror juftlik yo'q. `symmetric: true` — teskari juftlik ham yoziladi
 * (agar ro'yxatda alohida berilmagan bo'lsa).
 */
export function checkCityFallbackDistances(
  items: unknown,
  symmetric = false,
): CityFallbackDistancesCheck {
  if (!Array.isArray(items) || !items.length) {
    return {
      ok: false,
      field: 'items',
      index: null,
      message: 'items — kamida bitta juftlik',
    };
  }
  if (items.length > CITY_FALLBACK_ITEMS_MAX) {
    return {
      ok: false,
      field: 'items',
      index: null,
      message: `ko‘pi bilan ${CITY_FALLBACK_ITEMS_MAX} juftlik`,
    };
  }
  const byPair = new Map<string, CityFallbackDistanceItem>();
  const idText = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Record<string, unknown> | null;
    const from = idText(item?.from_district_id);
    const to = idText(item?.to_district_id);
    const distance = item?.distance_m;
    if (!DISTRICT_ID_RE.test(from)) {
      return {
        ok: false,
        field: 'from_district_id',
        index: i,
        message: 'from_district_id noto‘g‘ri',
      };
    }
    if (!DISTRICT_ID_RE.test(to)) {
      return {
        ok: false,
        field: 'to_district_id',
        index: i,
        message: 'to_district_id noto‘g‘ri',
      };
    }
    if (
      typeof distance !== 'number' ||
      !Number.isInteger(distance) ||
      distance < 1 ||
      distance > CITY_FALLBACK_DISTANCE_M_MAX
    ) {
      return {
        ok: false,
        field: 'distance_m',
        index: i,
        message: `distance_m — 1…${CITY_FALLBACK_DISTANCE_M_MAX} butun metr`,
      };
    }
    const key = `${from}:${to}`;
    if (byPair.has(key)) {
      return {
        ok: false,
        field: 'items',
        index: i,
        message: `takror juftlik: ${from} → ${to}`,
      };
    }
    byPair.set(key, {
      from_district_id: from,
      to_district_id: to,
      distance_m: distance,
    });
  }
  if (symmetric) {
    for (const item of [...byPair.values()]) {
      const reverse = `${item.to_district_id}:${item.from_district_id}`;
      if (!byPair.has(reverse)) {
        byPair.set(reverse, {
          from_district_id: item.to_district_id,
          to_district_id: item.from_district_id,
          distance_m: item.distance_m,
        });
      }
    }
  }
  return { ok: true, value: [...byPair.values()] };
}

/** `PUT /tezkor/admin/fallback-distances` kirishi. */
export interface TezkorFallbackDistancesPutInput {
  items?: unknown;
  symmetric?: unknown;
  reason?: unknown;
  requester?: { id: string; roles: string[] };
}
