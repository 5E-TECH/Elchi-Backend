import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type {
  CityFeeBreakdown,
  CityPriceSource,
  CityServiceLevel,
  CitySizeClass,
} from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-B) — `quote_id`: narx snapshot'i + HMAC imzo
 * (server tomonda saqlanmaydi). Yaratishda imzo, muddat va kirish mosligi
 * tekshiriladi — do'kon narxni o'zgartira olmaydi, Yandex qayta
 * chaqirilmaydi, ko'rsatilgan narx qotiriladi (TZ M-04: «narx yaratilganda
 * qotiriladi»).
 *
 * Format: `q1.<base64url(JSON)>.<base64url(HMAC-SHA256)>`.
 */
export const CITY_QUOTE_TOKEN_PREFIX = 'q1';

export interface CityQuoteSnapshot {
  /** market_id */
  m: string;
  /** pickup_point_id */
  p: string;
  /** dropoff [lat, lng] (6 kasr) */
  d: [number, number];
  s: CitySizeClass;
  l: CityServiceLevel;
  /** Amal qilish muddati (epoch ms). */
  e: number;
  distance_m: number;
  price_source: CityPriceSource;
  price_needs_review: boolean;
  tariff_version_id: string;
  /** BE-03 PR-A: tuman pauzasi uchun (eski tokenlarda yo'q). */
  pickup_district_id?: string | null;
  dropoff_district_id: string | null;
  dropoff_region_id: string | null;
  /** COD komissiyasi yaratishda qayta hisoblanadi (tovar summasi o'zgarishi mumkin). */
  breakdown: CityFeeBreakdown;
}

export type CityQuoteVerifyFailure =
  'malformed' | 'bad_signature' | 'expired' | 'mismatch';

export type CityQuoteVerifyResult =
  | { ok: true; snapshot: CityQuoteSnapshot }
  | { ok: false; reason: CityQuoteVerifyFailure };

const b64 = (value: Buffer | string): string =>
  Buffer.from(value).toString('base64url');

/** Imzo kaliti: maxfiy qiymatdan (ACCESS_TOKEN_KEY / POSTGRES_URI) hosila. */
export function deriveCityQuoteKey(secret: string): Buffer {
  return createHash('sha256')
    .update(`elchi-tezkor-quote-v1:${secret}`)
    .digest();
}

export function signCityQuote(
  snapshot: CityQuoteSnapshot,
  key: Buffer,
): string {
  const body = b64(JSON.stringify(snapshot));
  const mac = createHmac('sha256', key).update(body).digest();
  return `${CITY_QUOTE_TOKEN_PREFIX}.${body}.${b64(mac)}`;
}

const sameCoord = (a: number, b: number): boolean => Math.abs(a - b) < 5e-7;

export function verifyCityQuote(
  token: string,
  key: Buffer,
  expected: {
    marketId: string;
    pickupPointId: string;
    dropoff: { lat: number; lng: number };
    sizeClass: CitySizeClass;
    serviceLevel: CityServiceLevel;
    now: number;
  },
): CityQuoteVerifyResult {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3 || parts[0] !== CITY_QUOTE_TOKEN_PREFIX) {
    return { ok: false, reason: 'malformed' };
  }
  const [, body, mac] = parts;
  const expectedMac = createHmac('sha256', key).update(body).digest();
  const givenMac = Buffer.from(mac, 'base64url');
  if (
    givenMac.length !== expectedMac.length ||
    !timingSafeEqual(givenMac, expectedMac)
  ) {
    return { ok: false, reason: 'bad_signature' };
  }
  let snapshot: CityQuoteSnapshot;
  try {
    snapshot = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as CityQuoteSnapshot;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!snapshot || typeof snapshot.e !== 'number' || !snapshot.breakdown) {
    return { ok: false, reason: 'malformed' };
  }
  if (snapshot.e < expected.now) return { ok: false, reason: 'expired' };
  if (
    snapshot.m !== expected.marketId ||
    snapshot.p !== expected.pickupPointId ||
    snapshot.s !== expected.sizeClass ||
    snapshot.l !== expected.serviceLevel ||
    !Array.isArray(snapshot.d) ||
    !sameCoord(snapshot.d[0], expected.dropoff.lat) ||
    !sameCoord(snapshot.d[1], expected.dropoff.lng)
  ) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true, snapshot };
}
