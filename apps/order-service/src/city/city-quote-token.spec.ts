import {
  deriveCityQuoteKey,
  signCityQuote,
  verifyCityQuote,
  type CityQuoteSnapshot,
} from './city-quote-token';

/** Elchi Tezkor (BE-02 PR-B) — imzolangan `quote_id` (M-04, narx qotiriladi). */
const KEY = deriveCityQuoteKey('spec-secret');
const NOW = Date.parse('2026-12-23T07:00:00Z');

const snapshot = (
  patch: Partial<CityQuoteSnapshot> = {},
): CityQuoteSnapshot => ({
  m: '11',
  p: '3',
  d: [41.311081, 69.240562],
  s: 'S',
  l: 'standard',
  e: NOW + 15 * 60_000,
  distance_m: 5_000,
  price_source: 'yandex',
  price_needs_review: false,
  tariff_version_id: '4',
  dropoff_district_id: '9',
  dropoff_region_id: '1',
  breakdown: { total: 20_000 } as CityQuoteSnapshot['breakdown'],
  ...patch,
});

const expected = {
  marketId: '11',
  pickupPointId: '3',
  dropoff: { lat: 41.311081, lng: 69.240562 },
  sizeClass: 'S' as const,
  serviceLevel: 'standard' as const,
  now: NOW,
};

describe('city quote token', () => {
  it('⭐ imzo → tekshiruv: snapshot qaytadi', () => {
    const token = signCityQuote(snapshot(), KEY);
    expect(token.startsWith('q1.')).toBe(true);
    const result = verifyCityQuote(token, KEY, expected);
    expect(result.ok && result.snapshot.breakdown.total).toBe(20_000);
  });

  it('⭐ narx o‘zgartirilgan (tana almashgan) — bad_signature', () => {
    const [prefix, , mac] = signCityQuote(snapshot(), KEY).split('.');
    const forged = Buffer.from(
      JSON.stringify(snapshot({ breakdown: { total: 1 } as never })),
    ).toString('base64url');
    expect(
      verifyCityQuote(`${prefix}.${forged}.${mac}`, KEY, expected),
    ).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(
      verifyCityQuote(
        signCityQuote(snapshot(), deriveCityQuoteKey('boshqa')),
        KEY,
        expected,
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('muddati o‘tgan — expired', () => {
    const token = signCityQuote(snapshot({ e: NOW - 1 }), KEY);
    expect(verifyCityQuote(token, KEY, expected)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it.each([
    [{ marketId: '12' }],
    [{ pickupPointId: '4' }],
    [{ sizeClass: 'L' as const }],
    [{ serviceLevel: 'express' as const }],
    [{ dropoff: { lat: 41.3111, lng: 69.240562 } }],
  ])('boshqa ma’lumotga tegishli — mismatch %#', (patch) => {
    const token = signCityQuote(snapshot(), KEY);
    expect(verifyCityQuote(token, KEY, { ...expected, ...patch })).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('buzuq format — malformed', () => {
    expect(verifyCityQuote('abc', KEY, expected)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(verifyCityQuote('q2.a.b', KEY, expected)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});
