import { CityStatus } from './city-status';
import {
  CITY_STRAIGHT_LINE_COEFFICIENT_DEFAULT,
  computeCityCancelFee,
  computeCityFee,
  geoJsonContainsPoint,
  haversineMeters,
  parseCityTariffParams,
  readCityCancelPolicy,
  withCityCodCommission,
  type CityTariffPricing,
} from './city-pricing';

/**
 * Elchi Tezkor (BE-02 PR-B) — narx va bekor qilish haqi (sof funksiyalar).
 * Tarif raqamlari TESTDA quriladi — kodda/migratsiyada raqam yo'q.
 */
const PARAMS = {
  base_price: 15_000,
  base_km: 3,
  per_km: 2_000,
  min_price: 18_000,
  max_distance_km: 25,
  size_m_surcharge: 3_000,
  size_l_surcharge: 7_000,
  express_coefficient: 1.5,
  cod_commission_pct: 1,
  late_cancel_fee: 5_000,
  cancel_grace_minutes: 3,
  call_fee: 8_000,
};

const tariff = (patch: Record<string, unknown> = {}): CityTariffPricing => {
  const parsed = parseCityTariffParams({ ...PARAMS, ...patch });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
};

const fee = (
  t: CityTariffPricing,
  patch: Partial<Parameters<typeof computeCityFee>[1]> = {},
) =>
  computeCityFee(t, {
    tariffVersionId: '4',
    tariffVersion: 2,
    distanceM: 2_000,
    priceSource: 'yandex',
    sizeClass: 'S',
    serviceLevel: 'standard',
    codCommissionBase: 0,
    ...patch,
  });

describe('parseCityTariffParams', () => {
  it('to‘liq params — qiymat; straight_line_coefficient sukuti 1,4 (Q-14)', () => {
    const value = tariff();
    expect(value.base_price).toBe(15_000);
    expect(value.straight_line_coefficient).toBe(
      CITY_STRAIGHT_LINE_COEFFICIENT_DEFAULT,
    );
    expect(
      tariff({ straight_line_coefficient: 1.3 }).straight_line_coefficient,
    ).toBe(1.3);
  });

  it.each([
    [null, 'params'],
    [[], 'params'],
    [{ ...PARAMS, base_price: undefined }, 'base_price'],
    [{ ...PARAMS, per_km: -1 }, 'per_km'],
    [{ ...PARAMS, call_fee: '8000' }, 'call_fee'],
    [{ ...PARAMS, express_coefficient: 0.9 }, 'express_coefficient'],
    [{ ...PARAMS, cod_commission_pct: 101 }, 'cod_commission_pct'],
    [{ ...PARAMS, max_distance_km: 0 }, 'max_distance_km'],
    [
      { ...PARAMS, straight_line_coefficient: 0.5 },
      'straight_line_coefficient',
    ],
  ])('noto‘g‘ri params → field %#', (params, field) => {
    const parsed = parseCityTariffParams(params);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? null : parsed.field).toBe(field);
  });
});

describe('computeCityFee', () => {
  it('bazaviy masofa ichida — min_price qo‘llanadi', () => {
    const b = fee(tariff(), { distanceM: 2_000 });
    expect(b.extra_km).toBe(0);
    expect(b.distance_fee).toBe(15_000);
    expect(b.min_price_applied).toBe(true);
    expect(b.delivery_fee).toBe(18_000);
    expect(b.total).toBe(18_000);
  });

  it('har BOSHLANGAN km: 5,1 km → 3 km ortiqcha', () => {
    const b = fee(tariff(), { distanceM: 5_100 });
    expect(b.extra_km).toBe(3);
    expect(b.distance_fee).toBe(15_000 + 3 * 2_000);
    expect(b.min_price_applied).toBe(false);
    expect(b.delivery_fee).toBe(21_000);
  });

  it('aynan 5 km → 2 km ortiqcha (ortiqcha kasrsiz)', () => {
    expect(fee(tariff(), { distanceM: 5_000 }).extra_km).toBe(2);
  });

  it('o‘lcham ustamasi va tezkor koeffitsienti', () => {
    const b = fee(tariff(), {
      distanceM: 5_000,
      sizeClass: 'L',
      serviceLevel: 'express',
    });
    // 15 000 + 2×2 000 = 19 000; + L 7 000 = 26 000; ×1,5 = 39 000.
    expect(b.size_surcharge).toBe(7_000);
    expect(b.express_surcharge).toBe(13_000);
    expect(b.delivery_fee).toBe(39_000);
    expect(b.express_coefficient).toBe(1.5);
    expect(fee(tariff(), { sizeClass: 'M' }).size_surcharge).toBe(3_000);
  });

  it('COD komissiyasi tovar summasidan; total = yetkazish + komissiya; bekor shartlari qotiriladi', () => {
    const b = fee(tariff(), { codCommissionBase: 350_000 });
    expect(b.cod_commission).toBe(3_500);
    expect(b.total).toBe(18_000 + 3_500);
    expect(b.cancel_policy).toEqual({
      late_cancel_fee: 5_000,
      cancel_grace_minutes: 3,
      call_fee: 8_000,
    });
    expect(b.tariff_version_id).toBe('4');
  });

  it('withCityCodCommission — faqat komissiya va total o‘zgaradi', () => {
    const b = fee(tariff(), { codCommissionBase: 100_000 });
    const next = withCityCodCommission(b, 50_000);
    expect(next.cod_commission).toBe(500);
    expect(next.total).toBe(b.delivery_fee + 500);
    expect(next.delivery_fee).toBe(b.delivery_fee);
  });
});

describe('computeCityCancelFee (T-10)', () => {
  const policy = {
    late_cancel_fee: 5_000,
    cancel_grace_minutes: 3,
    call_fee: 8_000,
  };
  const now = new Date('2026-12-23T07:10:00Z');

  it.each([CityStatus.CREATED, CityStatus.SEARCHING, CityStatus.ESCALATED])(
    '%s — bepul (biriktirilmagan)',
    (status) => {
      expect(
        computeCityCancelFee(policy, { status, assignedAt: null, now }),
      ).toEqual({ fee: 0, rule: 'free_before_assign', grace_until: null });
    },
  );

  it('assigned: imtiyoz ichida bepul, chegarada ham; keyin — kech bekor haqi', () => {
    const inGrace = computeCityCancelFee(policy, {
      status: CityStatus.ASSIGNED,
      assignedAt: new Date('2026-12-23T07:07:00Z'),
      now,
    });
    expect(inGrace).toMatchObject({ fee: 0, rule: 'free_grace' });
    const late = computeCityCancelFee(policy, {
      status: CityStatus.ASSIGNED,
      assignedAt: new Date('2026-12-23T07:06:59Z'),
      now,
    });
    expect(late).toMatchObject({ fee: 5_000, rule: 'late_cancel' });
    expect(late?.grace_until).toBe('2026-12-23T07:09:59.000Z');
  });

  it('at_pickup — chaqiruv haqi; pickup_failed — bepul', () => {
    expect(
      computeCityCancelFee(policy, {
        status: CityStatus.AT_PICKUP,
        assignedAt: null,
        now,
      }),
    ).toMatchObject({ fee: 8_000, rule: 'call_fee' });
    expect(
      computeCityCancelFee(policy, {
        status: CityStatus.PICKUP_FAILED,
        assignedAt: null,
        now,
      }),
    ).toMatchObject({ fee: 0, rule: 'free_after_pickup_failed' });
  });

  it.each([CityStatus.PICKED_UP, CityStatus.DELIVERED, CityStatus.CANCELLED])(
    '%s — bekor qilib bo‘lmaydi (null)',
    (status) => {
      expect(
        computeCityCancelFee(policy, { status, assignedAt: null, now }),
      ).toBeNull();
    },
  );

  it('readCityCancelPolicy: fee_breakdown dan; buzuq — null', () => {
    expect(readCityCancelPolicy({ cancel_policy: policy })).toEqual(policy);
    expect(
      readCityCancelPolicy({ cancel_policy: { late_cancel_fee: '1' } }),
    ).toBeNull();
    expect(readCityCancelPolicy(null)).toBeNull();
  });
});

describe('geometriya', () => {
  it('haversine: Toshkent ichida ~ (Amir Temur xiyoboni → Chorsu ≈ 4 km)', () => {
    const d = haversineMeters(
      { lat: 41.311081, lng: 69.279737 },
      { lat: 41.326584, lng: 69.235153 },
    );
    expect(d).toBeGreaterThan(3_000);
    expect(d).toBeLessThan(4_500);
  });

  const square = {
    type: 'Polygon',
    coordinates: [
      [
        [69.0, 41.0],
        [69.5, 41.0],
        [69.5, 41.5],
        [69.0, 41.5],
        [69.0, 41.0],
      ],
      [
        [69.2, 41.2],
        [69.3, 41.2],
        [69.3, 41.3],
        [69.2, 41.3],
        [69.2, 41.2],
      ],
    ],
  };

  it('Polygon (teshik bilan), MultiPolygon, Feature, FeatureCollection', () => {
    expect(geoJsonContainsPoint(square, { lat: 41.1, lng: 69.1 })).toBe(true);
    expect(geoJsonContainsPoint(square, { lat: 41.25, lng: 69.25 })).toBe(
      false,
    );
    expect(geoJsonContainsPoint(square, { lat: 42, lng: 69.1 })).toBe(false);
    const multi = { type: 'MultiPolygon', coordinates: [square.coordinates] };
    expect(geoJsonContainsPoint(multi, { lat: 41.1, lng: 69.1 })).toBe(true);
    const feature = { type: 'Feature', geometry: square };
    expect(geoJsonContainsPoint(feature, { lat: 41.1, lng: 69.1 })).toBe(true);
    expect(
      geoJsonContainsPoint(
        { type: 'FeatureCollection', features: [feature] },
        { lat: 41.1, lng: 69.1 },
      ),
    ).toBe(true);
  });

  it('noma‘lum shakl — false (xavfsiz: hududdan tashqari)', () => {
    expect(geoJsonContainsPoint({ type: 'Point' }, { lat: 41, lng: 69 })).toBe(
      false,
    );
    expect(geoJsonContainsPoint(null, { lat: 41, lng: 69 })).toBe(false);
  });
});
