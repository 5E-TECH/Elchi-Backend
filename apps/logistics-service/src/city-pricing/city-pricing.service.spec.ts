import { RpcException } from '@nestjs/microservices';
import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { haversineMeters, type CityQuoteRequest } from '@app/common';
import { CityPricingService } from './city-pricing.service';
import {
  YANDEX_ROUTER_URL,
  YandexRouterClient,
  parseYandexRouteDistance,
} from './yandex-router.client';

/**
 * Elchi Tezkor (BE-02 PR-B) — `logistics.city.quote`: faol tarif, xizmat
 * hududi, masofa manbasi (Yandex → tuman jadvali → to'g'ri chiziq × 1,4).
 * Tarif raqamlari TESTDA quriladi.
 */
const PARAMS = {
  base_price: 15_000,
  base_km: 3,
  per_km: 2_000,
  min_price: 15_000,
  max_distance_km: 25,
  size_m_surcharge: 3_000,
  size_l_surcharge: 7_000,
  express_coefficient: 1.5,
  cod_commission_pct: 0,
  late_cancel_fee: 5_000,
  cancel_grace_minutes: 3,
  call_fee: 8_000,
};

const square = (lng0: number, lat0: number, size: number) => ({
  type: 'Polygon',
  coordinates: [
    [
      [lng0, lat0],
      [lng0 + size, lat0],
      [lng0 + size, lat0 + size],
      [lng0, lat0 + size],
      [lng0, lat0],
    ],
  ],
});

const TASHKENT = square(69.1, 41.2, 0.3);
const CHILONZOR = {
  id: '7',
  region_id: '1',
  polygon: square(69.1, 41.2, 0.15),
};
const YUNUSOBOD = {
  id: '9',
  region_id: '1',
  polygon: square(69.25, 41.35, 0.15),
};

const REQUEST: CityQuoteRequest = {
  pickup: { lat: 41.25, lng: 69.15 },
  dropoff: { lat: 41.4, lng: 69.3 },
  size_class: 'S',
  service_level: 'standard',
  cod_commission_base: 0,
};

function makeService(
  opts: {
    tariff?: Record<string, unknown> | null;
    areas?: Array<Record<string, unknown>>;
    fallback?: { distance_m: number } | null;
    routed?: number | null;
  } = {},
) {
  const tariffRow =
    opts.tariff === null
      ? null
      : { id: '4', version: 2, params: opts.tariff ?? PARAMS };
  const tariffQb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(tariffRow),
  };
  const districtQb = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([CHILONZOR, YUNUSOBOD]),
  };
  const fallbackRepo = {
    findOne: jest.fn().mockResolvedValue(opts.fallback ?? null),
  };
  const router = {
    distanceMeters: jest.fn().mockResolvedValue(opts.routed ?? null),
  } as unknown as YandexRouterClient;
  const service = new CityPricingService(
    { createQueryBuilder: () => tariffQb } as unknown as Repository<never>,
    fallbackRepo as unknown as Repository<never>,
    {
      find: jest.fn().mockResolvedValue(
        opts.areas ?? [
          {
            id: '1',
            polygon: TASHKENT,
            max_distance_km: null,
            is_active: true,
          },
        ],
      ),
    } as unknown as Repository<never>,
    { createQueryBuilder: () => districtQb } as unknown as Repository<never>,
    router,
  );
  return { service, fallbackRepo, router };
}

const rpcError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};

describe('CityPricingService.quote', () => {
  it('⭐ Yandex javob berdi — price_source yandex, tekshiruv kerak emas, tumanlar aniqlanadi', async () => {
    const { service, fallbackRepo } = makeService({ routed: 8_400 });
    const quote = await service.quote(REQUEST);
    expect(quote).toMatchObject({
      distance_m: 8_400,
      price_source: 'yandex',
      price_needs_review: false,
      tariff_version_id: '4',
      tariff_version: 2,
      pickup_district_id: '7',
      dropoff_district_id: '9',
      dropoff_region_id: '1',
      service_area_id: '1',
    });
    // 15 000 + ⌈5,4⌉ = 6 km × 2 000.
    expect(quote.fee).toBe(27_000);
    expect(fallbackRepo.findOne).not.toHaveBeenCalled();
  });

  it('⭐ Yandex yo‘q — tuman → tuman jadvali, price_needs_review', async () => {
    const { service, fallbackRepo } = makeService({
      routed: null,
      fallback: { distance_m: 9_000 },
    });
    const quote = await service.quote(REQUEST);
    expect(fallbackRepo.findOne).toHaveBeenCalledWith({
      where: { from_district_id: '7', to_district_id: '9' },
    });
    expect(quote).toMatchObject({
      distance_m: 9_000,
      price_source: 'fallback_table',
      price_needs_review: true,
    });
  });

  it('⭐ jadvalda juftlik yo‘q — to‘g‘ri chiziq × 1,4 (Q-14)', async () => {
    const { service } = makeService({ routed: null, fallback: null });
    const near = { ...REQUEST, dropoff: { lat: 41.36, lng: 69.26 } };
    const quote = await service.quote(near);
    expect(quote.price_source).toBe('straight_line');
    expect(quote.price_needs_review).toBe(true);
    const straight = Math.round(
      haversineMeters(near.pickup, near.dropoff) * 1.4,
    );
    expect(quote.distance_m).toBe(straight);
  });

  it('faol tarif yo‘q — 409 CITY_TARIFF_NOT_CONFIGURED', async () => {
    const { service } = makeService({ tariff: null });
    expect(await rpcError(service.quote(REQUEST))).toMatchObject({
      statusCode: 409,
      code: 'CITY_TARIFF_NOT_CONFIGURED',
      field: 'tariff',
    });
  });

  it('tarif params to‘liq emas — 409, field', async () => {
    const { service } = makeService({
      tariff: { ...PARAMS, per_km: undefined },
    });
    expect(await rpcError(service.quote(REQUEST))).toMatchObject({
      code: 'CITY_TARIFF_NOT_CONFIGURED',
      field: 'per_km',
    });
  });

  it('xizmat hududi sozlanmagan — 409 CITY_SERVICE_AREA_NOT_CONFIGURED', async () => {
    const { service } = makeService({ areas: [] });
    expect(await rpcError(service.quote(REQUEST))).toMatchObject({
      code: 'CITY_SERVICE_AREA_NOT_CONFIGURED',
    });
  });

  it('hududdan tashqari — 409 OUTSIDE_SERVICE_AREA (dropoff / pickup)', async () => {
    const { service } = makeService({ routed: 5_000 });
    expect(
      await rpcError(
        service.quote({ ...REQUEST, dropoff: { lat: 40.5, lng: 69.3 } }),
      ),
    ).toMatchObject({ code: 'OUTSIDE_SERVICE_AREA', field: 'dropoff' });
    expect(
      await rpcError(
        service.quote({ ...REQUEST, pickup: { lat: 40.5, lng: 69.3 } }),
      ),
    ).toMatchObject({ code: 'OUTSIDE_SERVICE_AREA', field: 'pickup' });
  });

  it('masofa chegaradan uzun (tarif yoki hudud max_distance_km) — 409 DISTANCE_TOO_LONG', async () => {
    const { service } = makeService({ routed: 26_000 });
    expect(await rpcError(service.quote(REQUEST))).toMatchObject({
      code: 'DISTANCE_TOO_LONG',
      distance_m: 26_000,
      max_distance_km: 25,
    });
    const area = makeService({
      routed: 12_000,
      areas: [
        { id: '1', polygon: TASHKENT, max_distance_km: '10', is_active: true },
      ],
    });
    expect(await rpcError(area.service.quote(REQUEST))).toMatchObject({
      code: 'DISTANCE_TOO_LONG',
      max_distance_km: 10,
    });
  });

  it('noto‘g‘ri kirish — 400 (field)', async () => {
    const { service } = makeService({ routed: 5_000 });
    expect(
      await rpcError(service.quote({ ...REQUEST, size_class: 'XL' as never })),
    ).toMatchObject({ statusCode: 400, field: 'size_class' });
    expect(
      await rpcError(
        service.quote({ ...REQUEST, dropoff: { lat: 91, lng: 69 } }),
      ),
    ).toMatchObject({ statusCode: 400, field: 'dropoff' });
  });
});

describe('YandexRouterClient', () => {
  const config = (key: string) =>
    ({ get: () => key }) as unknown as ConfigService;

  it('kalit yo‘q — fetch chaqirilmaydi, null', async () => {
    const client = new YandexRouterClient(config(''));
    client.fetchImpl = jest.fn();
    expect(client.isConfigured()).toBe(false);
    expect(
      await client.distanceMeters(
        { lat: 41, lng: 69 },
        { lat: 41.1, lng: 69.1 },
      ),
    ).toBeNull();
    expect(client.fetchImpl).not.toHaveBeenCalled();
  });

  it('javob → metr; URL waypoints lat,lon|lat,lon', async () => {
    const client = new YandexRouterClient(config('k-1'));
    client.fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          route: { legs: [{ steps: [{ length: 1200.4 }, { length: 800 }] }] },
        }),
    });
    expect(
      await client.distanceMeters(
        { lat: 41, lng: 69 },
        { lat: 41.1, lng: 69.1 },
      ),
    ).toBe(2_000);
    const calls = (client.fetchImpl as jest.Mock).mock.calls as Array<[string]>;
    const url = new URL(calls[0][0]);
    expect(`${url.origin}${url.pathname}`).toBe(YANDEX_ROUTER_URL);
    expect(url.searchParams.get('waypoints')).toBe('41,69|41.1,69.1');
    expect(url.searchParams.get('mode')).toBe('driving');
  });

  it('HTTP xato / tarmoq xatosi — null (zaxiraga o‘tiladi)', async () => {
    const client = new YandexRouterClient(config('k-1'));
    client.fetchImpl = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockRejectedValueOnce(
        Object.assign(new Error('x'), { name: 'AbortError' }),
      );
    const a = { lat: 41, lng: 69 };
    expect(await client.distanceMeters(a, a)).toBeNull();
    expect(await client.distanceMeters(a, a)).toBeNull();
  });

  it('parseYandexRouteDistance: shakl buzuq — null', () => {
    expect(parseYandexRouteDistance({})).toBeNull();
    expect(parseYandexRouteDistance({ route: { legs: [] } })).toBeNull();
    expect(
      parseYandexRouteDistance({
        route: { legs: [{ steps: [{ length: -1 }] }] },
      }),
    ).toBeNull();
    expect(
      parseYandexRouteDistance({
        route: { legs: [{ steps: [{ length: 0 }] }] },
      }),
    ).toBeNull();
  });
});
