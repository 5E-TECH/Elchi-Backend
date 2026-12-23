/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { RpcException } from '@nestjs/microservices';
import type { ConfigService } from '@nestjs/config';
import { of, throwError } from 'rxjs';
import type { DataSource } from 'typeorm';
import {
  CityStatus,
  TEZKOR_CITY_LOGISTICS_CMD,
  TEZKOR_IDENTITY_CMD,
  type OutboxService,
} from '@app/common';
import { CityOrder } from '../entities/city-order.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { TezkorSettings } from '../entities/tezkor-settings.entity';
import { validCityOrderInput } from './city-order-test-helpers';
import type { CityOrderTransitionService } from './city-order-transition.service';
import { CityOrderService } from './city-order.service';
import { CityPauseGuard } from './city-pause.guard';
import { deriveCityQuoteKey, signCityQuote } from './city-quote-token';

/**
 * Elchi Tezkor (BE-02 PR-B) — `CityOrderService` (DB'siz): narx, yaratish
 * guard'lari (pauza, rekvizit, ish vaqti, eskirgan narx) tranzaksiyadan
 * OLDIN, bekor qilish shartlari, ro'yxat doirasi. Yaratish/bekor qilishning
 * o'zi (bitta tranzaksiya, takroriy so'rov) — `city-order.pg.spec.ts`.
 */
const SECRET = 'spec-access-key';
// 2026-12-23 (chorshanba) 12:00 Toshkent.
const NOW = new Date('2026-12-23T07:00:00Z');

const BREAKDOWN = {
  tariff_version_id: '4',
  tariff_version: 2,
  distance_m: 5_000,
  price_source: 'yandex',
  base_price: 15_000,
  base_km: 3,
  per_km: 2_000,
  extra_km: 2,
  distance_fee: 19_000,
  min_price: 15_000,
  min_price_applied: false,
  size_class: 'S',
  size_surcharge: 0,
  service_level: 'standard',
  express_coefficient: 1,
  express_surcharge: 0,
  delivery_fee: 19_000,
  cod_commission_pct: 1,
  cod_commission_base: 300_000,
  cod_commission: 3_000,
  total: 22_000,
  cancel_policy: {
    late_cancel_fee: 5_000,
    cancel_grace_minutes: 3,
    call_fee: 8_000,
  },
};

const QUOTE_RESULT = {
  fee: 22_000,
  breakdown: BREAKDOWN,
  distance_m: 5_000,
  price_source: 'yandex',
  price_needs_review: false,
  tariff_version_id: '4',
  tariff_version: 2,
  pickup_district_id: '7',
  dropoff_district_id: '9',
  dropoff_region_id: '1',
  service_area_id: '1',
};

const POINT = {
  id: '3',
  market_id: '11',
  lat: '41.28',
  lng: '69.2',
  is_active: true,
  deleted_at: null,
  work_hours: {},
};

function setup(
  opts: {
    point?: Record<string, unknown> | null;
    settings?: Array<{ group: string; payload: Record<string, unknown> }>;
    requisites?: Record<string, unknown>;
    cityRow?: Record<string, unknown> | null;
    /** BE-03 PR-A: `dispatch.switch.active` javobi (faol pauzalar). */
    switches?: Array<Record<string, unknown>>;
  } = {},
) {
  const pointRepo = {
    findOne: jest
      .fn()
      .mockResolvedValue(opts.point === undefined ? POINT : opts.point),
  };
  const listQb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
  };
  const cityRepo = {
    findOne: jest.fn().mockResolvedValue(opts.cityRow ?? null),
    createQueryBuilder: jest.fn(() => listQb),
  };
  const settingsRepo = {
    find: jest.fn().mockResolvedValue(opts.settings ?? []),
  };
  const repos = new Map<unknown, unknown>([
    [PickupPoint, pointRepo],
    [CityOrder, cityRepo],
    [TezkorSettings, settingsRepo],
  ]);
  const manager = {
    getRepository: jest.fn((entity: unknown) => repos.get(entity)),
    query: jest.fn().mockResolvedValue([]),
    connection: {
      getMetadata: () => ({ tablePath: 'order_schema.city_order' }),
    },
  };
  const transaction = jest.fn();
  const dataSource = {
    manager,
    getRepository: manager.getRepository,
    transaction,
  } as unknown as DataSource;
  const logistics = { send: jest.fn(() => of(QUOTE_RESULT)) };
  const identity = {
    send: jest.fn(() =>
      of(
        opts.requisites ?? {
          market_id: '11',
          legal_form: 'yatt',
          inn: '123456789',
        },
      ),
    ),
  };
  const config = {
    get: (key: string) => (key === 'ACCESS_TOKEN_KEY' ? SECRET : undefined),
  } as unknown as ConfigService;
  const transitions = {
    apply: jest.fn(),
    logCreated: jest.fn(),
  } as unknown as CityOrderTransitionService;
  const outbox = { enqueue: jest.fn() } as unknown as OutboxService;
  const dispatch = {
    send: jest.fn(() =>
      of({ statusCode: 200, data: { items: opts.switches ?? [] } }),
    ),
  };
  const pauseGuard = new CityPauseGuard(dispatch as never);
  pauseGuard.now = () => NOW.getTime();
  const service = new CityOrderService(
    dataSource,
    transitions,
    outbox,
    config,
    logistics as never,
    identity as never,
    pauseGuard,
  );
  service.now = () => NOW;
  return {
    service,
    logistics,
    identity,
    dispatch,
    transaction,
    listQb,
    pointRepo,
    cityRepo,
  };
}

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};

const createPayload = (patch: Record<string, unknown> = {}) => ({
  market_id: '11',
  requester: { id: '11', role: 'market' },
  order: validCityOrderInput(patch),
});

describe('CityOrderService.quote', () => {
  it('⭐ logistics narxi → imzolangan quote_id, 15 daqiqa', async () => {
    const { service, logistics } = setup();
    const res: any = await service.quote({
      market_id: '11',
      pickup_point_id: '3',
      dropoff: { lat: 41.31, lng: 69.24 },
      size_class: 'S',
      goods_total: 300_000,
    });
    expect(logistics.send).toHaveBeenCalledWith(
      { cmd: TEZKOR_CITY_LOGISTICS_CMD.quote },
      {
        pickup: { lat: 41.28, lng: 69.2 },
        dropoff: { lat: 41.31, lng: 69.24 },
        size_class: 'S',
        service_level: 'standard',
        cod_commission_base: 300_000,
      },
    );
    expect(res.data).toMatchObject({
      fee: 22_000,
      price_source: 'yandex',
      price_needs_review: false,
      expires_at: '2026-12-23T07:15:00.000Z',
    });
    expect(res.data.quote_id).toMatch(/^q1\./);
  });

  it('boshqa do‘kon nuqtasi — 404 PICKUP_POINT_NOT_FOUND; o‘chirilgan — 409', async () => {
    const missing = setup({ point: null });
    expect(
      await errorOf(
        missing.service.quote({
          market_id: '11',
          pickup_point_id: '3',
          dropoff: { lat: 41.31, lng: 69.24 },
          size_class: 'S',
        }),
      ),
    ).toMatchObject({ statusCode: 404, code: 'PICKUP_POINT_NOT_FOUND' });
    expect(missing.pointRepo.findOne).toHaveBeenCalledWith({
      where: { id: '3', market_id: '11' },
    });
    const inactive = setup({ point: { ...POINT, is_active: false } });
    expect(
      await errorOf(
        inactive.service.quote({
          market_id: '11',
          pickup_point_id: '3',
          dropoff: { lat: 41.31, lng: 69.24 },
          size_class: 'S',
        }),
      ),
    ).toMatchObject({ statusCode: 409, code: 'PICKUP_POINT_INACTIVE' });
  });

  it('logistics xatosi (tarif yo‘q) — kod o‘zgarmay qaytadi', async () => {
    const { service, logistics } = setup();
    logistics.send.mockReturnValueOnce(
      throwError(() => ({
        statusCode: 409,
        message: 'Tarif yo‘q',
        code: 'CITY_TARIFF_NOT_CONFIGURED',
        field: 'tariff',
      })),
    );
    expect(
      await errorOf(
        service.quote({
          market_id: '11',
          pickup_point_id: '3',
          dropoff: { lat: 41.31, lng: 69.24 },
          size_class: 'S',
        }),
      ),
    ).toMatchObject({ statusCode: 409, code: 'CITY_TARIFF_NOT_CONFIGURED' });
  });
});

describe('CityOrderService.create — guard’lar tranzaksiyadan oldin', () => {
  it('⭐ pauza (service_switch) — 409 SERVICE_PAUSED, umumiy matn (scope all / express)', async () => {
    const all = setup({
      switches: [
        {
          id: '1',
          scope: 'all',
          district_id: null,
          public_text_key: 'weather',
          started_at: '2026-12-23T06:00:00.000Z',
          ended_at: null,
        },
      ],
    });
    const error = await errorOf(all.service.create(createPayload()));
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'SERVICE_PAUSED',
      scope: 'all',
      public_text_key: 'weather',
    });
    // Ichki sabab order-service'ga umuman kelmaydi; matn — umumiy.
    expect(JSON.stringify(error)).not.toContain('reason_internal');
    expect(error.message).toContain('Ob-havo');
    expect(all.transaction).not.toHaveBeenCalled();
    expect(all.logistics.send).not.toHaveBeenCalled();

    const express = setup({
      switches: [
        {
          id: '2',
          scope: 'express',
          district_id: null,
          public_text_key: 'high_demand',
          started_at: '2026-12-23T06:00:00.000Z',
          ended_at: null,
        },
      ],
    });
    expect(
      await errorOf(
        express.service.create(createPayload({ service_level: 'express' })),
      ),
    ).toMatchObject({ scope: 'express' });
    // Standart pauzada emas — keyingi qadamga o'tadi (logistics chaqiriladi).
    express.transaction.mockRejectedValueOnce(new Error('tx'));
    await expect(express.service.create(createPayload())).rejects.toThrow('tx');
  });

  it('⭐ tuman pauzasi — olish yoki topshirish tumani (narxdan keyin)', async () => {
    const district = (id: string) =>
      setup({
        switches: [
          {
            id: '3',
            scope: 'district',
            district_id: id,
            public_text_key: 'district_unavailable',
            started_at: '2026-12-23T06:00:00.000Z',
            ended_at: null,
          },
        ],
      });
    // QUOTE_RESULT: olish tumani 7, topshirish tumani 9.
    for (const id of ['7', '9']) {
      const ctx = district(id);
      expect(await errorOf(ctx.service.create(createPayload()))).toMatchObject({
        statusCode: 409,
        code: 'SERVICE_PAUSED',
        scope: 'district',
        public_text_key: 'district_unavailable',
      });
      expect(ctx.logistics.send).toHaveBeenCalled();
      expect(ctx.transaction).not.toHaveBeenCalled();
    }
    const other = district('42');
    other.transaction.mockRejectedValueOnce(new Error('tx'));
    await expect(other.service.create(createPayload())).rejects.toThrow('tx');
  });

  it('pauza tugagan (ended_at o‘tgan) — yaratiladi; legacy tezkor_settings.dispatch e’tiborsiz', async () => {
    const ctx = setup({
      settings: [{ group: 'dispatch', payload: { service_paused: true } }],
      switches: [
        {
          id: '4',
          scope: 'all',
          district_id: null,
          public_text_key: 'temporary',
          started_at: '2026-12-23T05:00:00.000Z',
          ended_at: '2026-12-23T06:00:00.000Z',
        },
      ],
    });
    ctx.transaction.mockRejectedValueOnce(new Error('tx'));
    await expect(ctx.service.create(createPayload())).rejects.toThrow('tx');
  });

  it('⭐ dispatch javob bermasa — fail-open (buyurtma yaratiladi)', async () => {
    const ctx = setup();
    ctx.dispatch.send.mockReturnValue(
      throwError(() => new Error('dispatch down')),
    );
    ctx.transaction.mockRejectedValueOnce(new Error('tx'));
    await expect(ctx.service.create(createPayload())).rejects.toThrow('tx');
  });

  it('⭐ rekvizit to‘ldirilmagan — 409 MARKET_REQUISITES_PENDING (field)', async () => {
    const noForm = setup({
      requisites: { legal_form: null, inn: '123456789' },
    });
    expect(await errorOf(noForm.service.create(createPayload()))).toMatchObject(
      {
        code: 'MARKET_REQUISITES_PENDING',
        field: 'legal_form',
      },
    );
    expect(noForm.identity.send).toHaveBeenCalledWith(
      { cmd: TEZKOR_IDENTITY_CMD.marketRequisites },
      { market_id: '11' },
    );
    const badInn = setup({ requisites: { legal_form: 'legal', inn: '12345' } });
    expect(await errorOf(badInn.service.create(createPayload()))).toMatchObject(
      {
        field: 'inn',
      },
    );
    expect(badInn.transaction).not.toHaveBeenCalled();
  });

  it('⭐ cut-off o‘tgan — 409 TEZKOR_CUTOFF_PASSED, draft_allowed', async () => {
    const { service, transaction, logistics } = setup({
      settings: [{ group: 'cutoff', payload: { standard_until: '11:00' } }],
    });
    expect(await errorOf(service.create(createPayload()))).toMatchObject({
      statusCode: 409,
      code: 'TEZKOR_CUTOFF_PASSED',
      reason: 'cutoff',
      draft_allowed: true,
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(logistics.send).not.toHaveBeenCalled();
  });

  it('olish nuqtasi yopiq — 409 PICKUP_POINT_CLOSED', async () => {
    const { service } = setup({
      point: {
        ...POINT,
        work_hours: { wed: { open: '09:00', close: '13:00' } },
      },
    });
    expect(await errorOf(service.create(createPayload()))).toMatchObject({
      code: 'PICKUP_POINT_CLOSED',
      reason: 'point_closes_soon',
    });
  });

  it('⭐ quote_id: buzilgan / eskirgan / boshqa manzil — 409 CITY_QUOTE_EXPIRED', async () => {
    const key = deriveCityQuoteKey(SECRET);
    const input = validCityOrderInput();
    const snapshot = {
      m: '11',
      p: '3',
      d: [input.dropoff.lat, input.dropoff.lng] as [number, number],
      s: 'S' as const,
      l: 'standard' as const,
      e: NOW.getTime() - 1,
      distance_m: 5_000,
      price_source: 'yandex' as const,
      price_needs_review: false,
      tariff_version_id: '4',
      dropoff_district_id: '9',
      dropoff_region_id: '1',
      breakdown: BREAKDOWN as never,
    };
    const expired = setup();
    expect(
      await errorOf(
        expired.service.create(
          createPayload({ quote_id: signCityQuote(snapshot, key) }),
        ),
      ),
    ).toMatchObject({ code: 'CITY_QUOTE_EXPIRED', reason: 'expired' });
    const other = setup();
    expect(
      await errorOf(
        other.service.create(
          createPayload({
            quote_id: signCityQuote(
              { ...snapshot, e: NOW.getTime() + 60_000, m: '12' },
              key,
            ),
          }),
        ),
      ),
    ).toMatchObject({ reason: 'mismatch' });
    expect(other.transaction).not.toHaveBeenCalled();
    expect(other.logistics.send).not.toHaveBeenCalled();
  });

  it('COD > 5 mln — 409 COD_LIMIT_EXCEEDED, tranzaksiya yo‘q', async () => {
    const { service, transaction } = setup();
    expect(
      await errorOf(
        service.create(
          createPayload({
            items: [
              {
                name: 'TV',
                quantity: 2,
                unit_price: 2_600_000,
                mxik_code: '06402001001000000',
              },
            ],
          }),
        ),
      ),
    ).toMatchObject({ code: 'COD_LIMIT_EXCEEDED', max: 5_000_000 });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('market_id yo‘q (gateway bermagan) — 400', async () => {
    const { service } = setup();
    expect(
      await errorOf(service.create({ order: validCityOrderInput() })),
    ).toMatchObject({ statusCode: 400, field: 'market_id' });
  });
});

describe('CityOrderService.cancelPreview / list', () => {
  const row = (patch: Record<string, unknown> = {}) => ({
    order_id: '5',
    market_id: '11',
    city_status: CityStatus.ASSIGNED,
    version: 3,
    assigned_at: new Date(NOW.getTime() - 10 * 60_000),
    fee_breakdown: BREAKDOWN,
    ...patch,
  });

  it('⭐ assigned, imtiyoz o‘tgan — kech bekor haqi (qotirilgan tarifdan)', async () => {
    const { service, cityRepo } = setup({ cityRow: row() });
    const res: any = await service.cancelPreview({ id: '5', market_id: '11' });
    expect(res.data).toMatchObject({
      order_id: '5',
      cancellable: true,
      cancel_fee: 5_000,
      rule: 'late_cancel',
      version: 3,
    });
    expect(cityRepo.findOne.mock.calls[0][0].where.order_id).toBe('5');
  });

  it('olib ketilgan — cancellable false', async () => {
    const { service } = setup({
      cityRow: row({ city_status: CityStatus.PICKED_UP }),
    });
    const res: any = await service.cancelPreview({ id: '5', market_id: '11' });
    expect(res.data).toMatchObject({ cancellable: false, cancel_fee: null });
  });

  it('⭐ boshqa do‘kon buyurtmasi — 404 CITY_ORDER_NOT_FOUND', async () => {
    const { service } = setup({ cityRow: null });
    expect(
      await errorOf(service.cancelPreview({ id: '5', market_id: '12' })),
    ).toMatchObject({ statusCode: 404, code: 'CITY_ORDER_NOT_FOUND' });
  });

  it('ro‘yxat faqat berilgan marketlar; status filtri tekshiriladi', async () => {
    const { service, listQb } = setup();
    await service.list({
      market_ids: ['11', '12', '11'],
      status: 'searching,assigned',
    });
    expect(listQb.where).toHaveBeenCalledWith(
      'co.market_id IN (:...marketIds)',
      {
        marketIds: ['11', '12'],
      },
    );
    expect(listQb.andWhere).toHaveBeenCalledWith(
      'co.city_status IN (:...statuses)',
      { statuses: ['searching', 'assigned'] },
    );
    expect(
      await errorOf(service.list({ market_id: '11', status: 'flying' })),
    ).toMatchObject({ statusCode: 400, field: 'status' });
  });
});
