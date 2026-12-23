import {
  CITY_FALLBACK_DISTANCE_M_MAX,
  CITY_SERVICE_AREA_RING_POINTS_MAX,
  checkCityFallbackDistances,
  checkCityServiceAreaGeoJson,
  checkCityTariffParamsStrict,
} from './city-admin.contract';
import { geoJsonContainsPoint } from './city-pricing';

/** Elchi Tezkor (BE-02 PR-C) — tarif sxemasi, hudud poligoni, masofa jadvali. */
describe('city-admin.contract', () => {
  const PARAMS = {
    base_price: 15_000,
    base_km: 3,
    per_km: 2_000,
    min_price: 15_000,
    max_distance_km: 40,
    size_m_surcharge: 5_000,
    size_l_surcharge: 10_000,
    express_coefficient: 1.5,
    cod_commission_pct: 0,
    late_cancel_fee: 5_000,
    cancel_grace_minutes: 3,
    call_fee: 8_000,
  };

  describe('checkCityTariffParamsStrict', () => {
    it('⭐ to‘liq majburiy to‘plam — ok; narx uchun sukut koeffitsient 1,4', () => {
      const check = checkCityTariffParamsStrict(PARAMS);
      expect(check.ok).toBe(true);
      if (!check.ok) return;
      expect(check.value).toEqual(PARAMS);
      expect(check.pricing.straight_line_coefficient).toBe(1.4);
    });

    it('ixtiyoriy kalitlar (kutish, saqlash, kuryer ulushi) saqlanadi', () => {
      const check = checkCityTariffParamsStrict({
        ...PARAMS,
        straight_line_coefficient: 1.3,
        pickup_wait_free_minutes: 10,
        storage_free_days: 3,
        failed_delivery_pct: 50,
        courier_guaranteed_min_per_hour: 25_000,
      });
      expect(check.ok).toBe(true);
      if (!check.ok) return;
      expect(check.value.failed_delivery_pct).toBe(50);
      expect(check.pricing.straight_line_coefficient).toBe(1.3);
    });

    it.each([
      ['obyekt emas', [1], 'params'],
      ['null', null, 'params'],
      ['noma’lum kalit', { ...PARAMS, basePrice: 1 }, 'basePrice'],
      ['majburiy yo‘q', { ...PARAMS, per_km: undefined }, 'per_km'],
      ['manfiy', { ...PARAMS, call_fee: -1 }, 'call_fee'],
      ['satr', { ...PARAMS, base_price: '15000' }, 'base_price'],
      ['NaN', { ...PARAMS, base_price: Number.NaN }, 'base_price'],
      ['pul kasr', { ...PARAMS, per_km: 1999.5 }, 'per_km'],
      ['pul juda katta', { ...PARAMS, min_price: 10_000_001 }, 'min_price'],
      ['km > 200', { ...PARAMS, base_km: 201 }, 'base_km'],
      [
        'daqiqa kasr',
        { ...PARAMS, cancel_grace_minutes: 2.5 },
        'cancel_grace_minutes',
      ],
      ['% > 100', { ...PARAMS, cod_commission_pct: 101 }, 'cod_commission_pct'],
      [
        'koeffitsient < 1',
        { ...PARAMS, express_coefficient: 0.9 },
        'express_coefficient',
      ],
      ['max_distance 0', { ...PARAMS, max_distance_km: 0 }, 'max_distance_km'],
      [
        'max < base',
        { ...PARAMS, base_km: 10, max_distance_km: 5 },
        'max_distance_km',
      ],
      ['kun kasr', { ...PARAMS, storage_free_days: 1.5 }, 'storage_free_days'],
    ])('⭐ %s — rad, field=%s', (_name, params, field) => {
      const check = checkCityTariffParamsStrict(params);
      expect(check).toMatchObject({ ok: false, field });
    });
  });

  describe('checkCityServiceAreaGeoJson', () => {
    const square = [
      [69.1, 41.2],
      [69.4, 41.2],
      [69.4, 41.4],
      [69.1, 41.4],
      [69.1, 41.2],
    ];

    it('⭐ yopiq to‘rtburchak — ok; normallashgan geometriya narxda ishlaydi', () => {
      const check = checkCityServiceAreaGeoJson({
        type: 'Polygon',
        coordinates: [square],
      });
      expect(check.ok).toBe(true);
      if (!check.ok) return;
      expect(
        geoJsonContainsPoint(check.value as never, { lat: 41.3, lng: 69.25 }),
      ).toBe(true);
      expect(
        geoJsonContainsPoint(check.value as never, { lat: 41.5, lng: 69.25 }),
      ).toBe(false);
    });

    it('Feature va balandlikli nuqta — geometriyaga normallashadi', () => {
      const check = checkCityServiceAreaGeoJson({
        type: 'Feature',
        properties: { name: 'x' },
        geometry: {
          type: 'Polygon',
          coordinates: [square.map(([lng, lat]) => [lng, lat, 400])],
        },
      });
      expect(check).toEqual({
        ok: true,
        value: { type: 'Polygon', coordinates: [square] },
      });
    });

    it('MultiPolygon va ichki teshik — ok', () => {
      const hole = [
        [69.2, 41.25],
        [69.3, 41.25],
        [69.3, 41.35],
        [69.2, 41.35],
        [69.2, 41.25],
      ];
      const check = checkCityServiceAreaGeoJson({
        type: 'MultiPolygon',
        coordinates: [[square, hole]],
      });
      expect(check.ok).toBe(true);
    });

    it.each([
      ['obyekt emas', 'polygon', 'polygon'],
      [
        'tur noto‘g‘ri',
        { type: 'Point', coordinates: [69, 41] },
        'polygon.type',
      ],
      [
        'yopiq emas',
        { type: 'Polygon', coordinates: [square.slice(0, 4)] },
        'polygon.coordinates[0]',
      ],
      [
        '3 nuqta',
        {
          type: 'Polygon',
          coordinates: [
            [
              [69.1, 41.2],
              [69.4, 41.2],
              [69.1, 41.2],
            ],
          ],
        },
        'polygon.coordinates[0]',
      ],
      [
        'kenglik > 90',
        {
          type: 'Polygon',
          coordinates: [
            [
              [69.1, 91],
              [69.4, 41.2],
              [69.4, 41.4],
              [69.1, 91],
            ],
          ],
        },
        'polygon.coordinates[0][0]',
      ],
      [
        'o‘zini kesadi (kapalak)',
        {
          type: 'Polygon',
          coordinates: [
            [
              [69.1, 41.2],
              [69.4, 41.4],
              [69.4, 41.2],
              [69.1, 41.4],
              [69.1, 41.2],
            ],
          ],
        },
        'polygon.coordinates[0]',
      ],
      [
        'bir chiziqda (yuza 0)',
        {
          type: 'Polygon',
          coordinates: [
            [
              [69.1, 41.2],
              [69.2, 41.3],
              [69.3, 41.4],
              [69.1, 41.2],
            ],
          ],
        },
        'polygon.coordinates[0]',
      ],
      [
        'takror nuqta',
        {
          type: 'Polygon',
          coordinates: [
            [
              [69.1, 41.2],
              [69.4, 41.2],
              [69.4, 41.2],
              [69.1, 41.4],
              [69.1, 41.2],
            ],
          ],
        },
        'polygon.coordinates[0]',
      ],
      [
        'teshik tashqarida',
        {
          type: 'Polygon',
          coordinates: [
            square,
            [
              [70, 42],
              [70.1, 42],
              [70.1, 42.1],
              [70, 42],
            ],
          ],
        },
        'polygon.coordinates[1]',
      ],
      [
        'bo‘sh MultiPolygon',
        { type: 'MultiPolygon', coordinates: [] },
        'polygon.coordinates',
      ],
    ])('⭐ %s — rad (field %s)', (_name, polygon, field) => {
      const check = checkCityServiceAreaGeoJson(polygon);
      expect(check).toMatchObject({ ok: false, field });
    });

    it('juda ko‘p nuqta — rad', () => {
      const n = CITY_SERVICE_AREA_RING_POINTS_MAX + 5;
      const ring = Array.from({ length: n }, (_, i) => {
        const angle = (2 * Math.PI * i) / n;
        return [69.25 + 0.1 * Math.cos(angle), 41.3 + 0.1 * Math.sin(angle)];
      });
      ring.push(ring[0]);
      expect(
        checkCityServiceAreaGeoJson({ type: 'Polygon', coordinates: [ring] }),
      ).toMatchObject({ ok: false, field: 'polygon.coordinates[0]' });
    });
  });

  describe('checkCityFallbackDistances', () => {
    it('⭐ juftliklar va `symmetric` — teskarisi qo‘shiladi (berilgani ustun)', () => {
      const check = checkCityFallbackDistances(
        [
          { from_district_id: '1', to_district_id: '2', distance_m: 5_000 },
          { from_district_id: '2', to_district_id: '1', distance_m: 5_200 },
          { from_district_id: 1, to_district_id: 3, distance_m: 8_000 },
        ],
        true,
      );
      expect(check).toEqual({
        ok: true,
        value: [
          { from_district_id: '1', to_district_id: '2', distance_m: 5_000 },
          { from_district_id: '2', to_district_id: '1', distance_m: 5_200 },
          { from_district_id: '1', to_district_id: '3', distance_m: 8_000 },
          { from_district_id: '3', to_district_id: '1', distance_m: 8_000 },
        ],
      });
    });

    it.each([
      ['bo‘sh', [], 'items', null],
      [
        'from noto‘g‘ri',
        [{ from_district_id: '0', to_district_id: '2', distance_m: 1 }],
        'from_district_id',
        0,
      ],
      [
        'masofa 0',
        [{ from_district_id: '1', to_district_id: '2', distance_m: 0 }],
        'distance_m',
        0,
      ],
      [
        'masofa kasr',
        [{ from_district_id: '1', to_district_id: '2', distance_m: 1.5 }],
        'distance_m',
        0,
      ],
      [
        'masofa juda katta',
        [
          {
            from_district_id: '1',
            to_district_id: '2',
            distance_m: CITY_FALLBACK_DISTANCE_M_MAX + 1,
          },
        ],
        'distance_m',
        0,
      ],
      [
        'takror juftlik',
        [
          { from_district_id: '1', to_district_id: '2', distance_m: 1 },
          { from_district_id: '1', to_district_id: '2', distance_m: 2 },
        ],
        'items',
        1,
      ],
    ])('⭐ %s — rad', (_name, items, field, index) => {
      expect(checkCityFallbackDistances(items)).toMatchObject({
        ok: false,
        field,
        index,
      });
    });
  });
});
