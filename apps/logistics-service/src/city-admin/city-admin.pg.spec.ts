/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { randomUUID } from 'node:crypto';
import { of, throwError, TimeoutError } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  ActivityLog,
  ActivityLogService,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_CITY_ADMIN_ERROR_CODES as CODES,
} from '@app/common';
import { CityFallbackDistance } from '../entities/city-fallback-distance.entity';
import { CityTariffVersion } from '../entities/city-tariff-version.entity';
import { District } from '../entities/district.entity';
import { Region } from '../entities/region.entity';
import { ServiceArea } from '../entities/service-area.entity';
import { CityPricingService } from '../city-pricing/city-pricing.service';
import { CityAdminService } from './city-admin.service';

/**
 * Elchi Tezkor (BE-02 PR-C) — admin: tarif taklifi → tasdiq → qo'llash
 * (advisory lock, `approval_id` bo'yicha idempotent, parallel qo'llash,
 * kelajak `effective_from`), xizmat hududi versiyasi va zaxira masofa
 * upsert'i (`ON CONFLICT`, `unnest`) — HAQIQIY Postgres'da.
 *
 * O'z vaqtinchalik bazasi (oxirida o'chiriladi); URI faqat ulanish uchun
 * (faqat lokal xost):
 *   DELIVERY_PRICING_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/elchi_e_test
 */
const pgUri = process.env.DELIVERY_PRICING_PG_TEST_URI;
const localHost = (() => {
  if (!pgUri) return false;
  return ['127.0.0.1', 'localhost'].includes(new URL(pgUri).hostname);
})();
const describePg = localHost ? describe : describe.skip;

const SCHEMA = 'logistics_schema';
const NOW = new Date('2026-12-23T07:00:00Z');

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
const ADMIN = { id: '7', roles: ['admin'] };
const SQUARE = {
  type: 'Polygon',
  coordinates: [
    [
      [69.1, 41.2],
      [69.4, 41.2],
      [69.4, 41.4],
      [69.1, 41.4],
      [69.1, 41.2],
    ],
  ],
};

describePg('Tezkor admin: tarif / hudud / zaxira masofa (pg)', () => {
  const dbName = `spec_cityadm_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  let admin: DataSource;
  let db: DataSource;
  let service: CityAdminService;
  let pricing: CityPricingService;
  let approvalSeq = 100;
  const finance = {
    send: jest.fn(() =>
      of({ statusCode: 201, data: { id: String(++approvalSeq) } }),
    ),
  };
  const districtIds: string[] = [];

  const errorOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      return (error as RpcException).getError() as Record<string, any>;
    }
    throw new Error('RpcException kutilgan edi');
  };
  const tariffRows = () =>
    db.query<
      Array<{
        id: string;
        version: number;
        status: string;
        approval_id: string | null;
      }>
    >(
      `SELECT id::text AS id, version, status, approval_id::text AS approval_id
         FROM "${SCHEMA}"."city_tariff_version" ORDER BY id`,
    );
  const proposeOk = async (extra: Record<string, unknown> = {}) => {
    const res: any = await service.propose({
      params: PARAMS,
      reason: 'Yangi tarif',
      requester: ADMIN,
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    return res.data as {
      tariff_version: { id: string; version: number; approval_id: string };
      approval: { id: string };
    };
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri!);
    url.pathname = `/${dbName}`;
    db = new DataSource({
      type: 'postgres',
      url: url.toString(),
      schema: SCHEMA,
      entities: [
        Region,
        District,
        CityTariffVersion,
        CityFallbackDistance,
        ServiceArea,
        ActivityLog,
      ],
      extra: { max: 6 },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
    await db.synchronize();
    const [region] = await db.query<Array<{ id: string }>>(
      `INSERT INTO "${SCHEMA}"."regions" ("name", "sato_code")
       VALUES ('Toshkent shahri', '1726') RETURNING id::text AS id`,
    );
    for (const name of ['Chilonzor', 'Yunusobod', 'Sergeli']) {
      const [row] = await db.query<Array<{ id: string }>>(
        `INSERT INTO "${SCHEMA}"."districts" ("name", "region_id")
         VALUES ($1, $2) RETURNING id::text AS id`,
        [name, region.id],
      );
      districtIds.push(row.id);
    }
    service = new CityAdminService(
      db,
      new ActivityLogService(
        db.getRepository(ActivityLog),
        'logistics-service',
      ),
      finance as never,
    );
    service.now = () => NOW;
    pricing = new CityPricingService(
      db.getRepository(CityTariffVersion),
      db.getRepository(CityFallbackDistance),
      db.getRepository(ServiceArea),
      db.getRepository(District),
      { route: jest.fn() } as never,
    );
  }, 90_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    if (db?.isInitialized) await db.destroy();
    if (!admin?.isInitialized) return;
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.destroy();
  });

  describe('tarif', () => {
    let firstId = '';
    let firstApproval = '';

    it('⭐ taklif: qoralama (pending, v1) + finance `tariff_change`; ikkinchisi — 409', async () => {
      const data = await proposeOk();
      firstId = data.tariff_version.id;
      firstApproval = data.approval.id;
      expect(data.tariff_version).toMatchObject({
        version: 1,
        status: 'pending',
        approval_id: firstApproval,
        is_active: false,
      });
      expect(finance.send).toHaveBeenCalledWith(
        { cmd: TEZKOR_APPROVAL_CMD.create },
        expect.objectContaining({
          kind: 'tariff_change',
          entity_type: 'city_tariff',
          entity_id: 'city_km',
          single_pending: true,
          payload: expect.objectContaining({
            tariff_version_id: firstId,
            version: 1,
            params: PARAMS,
            effective_from: null,
            base_tariff_version_id: null,
          }),
        }),
      );
      const err = await errorOf(
        service.propose({ params: PARAMS, reason: 'Yana', requester: ADMIN }),
      );
      expect(err).toMatchObject({
        statusCode: 409,
        code: CODES.TARIFF_PENDING_EXISTS,
        tariff_version_id: firstId,
        approval_id: firstApproval,
      });
      // Narx hali hisoblanmaydi — tasdiqlanmagan.
      expect(await pricing.activeTariff(NOW)).toBeNull();
    });

    it('⭐ qo‘llash: approved, effective_from = tasdiq vaqti; takror — idempotent; boshqa tasdiq — 409', async () => {
      const approvedAt = '2026-12-23T06:55:00.000Z';
      const res: any = await service.apply({
        approval_id: firstApproval,
        tariff_version_id: firstId,
        approved_at: approvedAt,
        approved_by: '8',
        requested_by: '7',
        effective_from: null,
      });
      expect(res.data).toMatchObject({
        status: 'approved',
        effective_from: approvedAt,
      });
      const again: any = await service.apply({
        approval_id: firstApproval,
        tariff_version_id: firstId,
        approved_at: approvedAt,
      });
      expect(again.data.idempotent).toBe(true);
      expect(
        await errorOf(
          service.apply({
            approval_id: '999',
            tariff_version_id: firstId,
            approved_at: approvedAt,
          }),
        ),
      ).toMatchObject({ statusCode: 409 });

      const active = await pricing.activeTariff(
        new Date('2026-12-23T07:06:00Z'),
      );
      expect(String(active?.id)).toBe(firstId);
      const audit = await db.query<
        Array<{ entity_type: string; action: string }>
      >(
        `SELECT entity_type, action FROM "${SCHEMA}"."activity_logs"
          WHERE entity_type = 'city_tariff_version' AND entity_id = $1`,
        [firstId],
      );
      expect(audit).toEqual([
        { entity_type: 'city_tariff_version', action: 'status_change' },
      ]);
    });

    it('⭐ kelajak `effective_from`: tasdiqdan keyin ham shu sanagacha eski tarif amalda (job’siz)', async () => {
      const future = '2027-01-01T00:00:00.000Z';
      const data = await proposeOk({ effective_from: future });
      expect(finance.send).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          payload: expect.objectContaining({
            effective_from: future,
            base_tariff_version_id: firstId,
          }),
        }),
      );
      await service.apply({
        approval_id: data.approval.id,
        tariff_version_id: data.tariff_version.id,
        approved_at: '2026-12-24T10:00:00.000Z',
        effective_from: future,
      });
      expect(
        String(
          (await pricing.activeTariff(new Date('2026-12-31T23:59:00Z')))?.id,
        ),
      ).toBe(firstId);
      expect(
        String(
          (await pricing.activeTariff(new Date('2027-01-01T00:00:01Z')))?.id,
        ),
      ).toBe(data.tariff_version.id);
      const list: any = await service.listTariffs({});
      const view = list.data.items.find(
        (item: any) => item.id === data.tariff_version.id,
      );
      expect(view).toMatchObject({ is_scheduled: true, is_active: false });
      expect(list.data.active_tariff_version_id).toBe(firstId);
    });

    it('⭐ rad etilsa — rejected; takror release idempotent; keyin kelgan apply narxni o‘zgartirmaydi', async () => {
      const data = await proposeOk();
      const versionId = data.tariff_version.id;
      const release = {
        approval_id: data.approval.id,
        tariff_version_id: versionId,
        status: 'rejected',
      };
      const res: any = await service.release(release);
      expect(res.data.status).toBe('rejected');
      const again: any = await service.release(release);
      expect(again.data.idempotent).toBe(true);
      const late: any = await service.apply({
        approval_id: data.approval.id,
        tariff_version_id: versionId,
        approved_at: NOW.toISOString(),
      });
      expect(late.data).toMatchObject({ status: 'rejected', applied: false });
    });

    it('⭐ parallel ikki apply (outbox takrori) — bitta natija, xatosiz', async () => {
      const data = await proposeOk();
      const input = {
        approval_id: data.approval.id,
        tariff_version_id: data.tariff_version.id,
        approved_at: '2026-12-23T08:00:00.000Z',
      };
      const results: any[] = await Promise.all([
        service.apply(input),
        service.apply(input),
      ]);
      expect(results.map((r) => r.data.status)).toEqual([
        'approved',
        'approved',
      ]);
      expect(results.filter((r) => r.data.idempotent)).toHaveLength(1);
      const rows = await tariffRows();
      expect(
        rows.filter((row) => row.approval_id === data.approval.id),
      ).toHaveLength(1);
    });

    it('moliya aniq rad etsa (409) — qoralama cancelled, xato qaytadi', async () => {
      finance.send.mockImplementationOnce(() =>
        throwError(() => ({
          statusCode: 409,
          message: 'ochiq so‘rov bor',
          code: 'APPROVAL_PENDING_EXISTS',
          approval_id: '5',
        })),
      );
      const err = await errorOf(
        service.propose({ params: PARAMS, reason: 'x', requester: ADMIN }),
      );
      expect(err).toMatchObject({
        statusCode: 409,
        code: 'APPROVAL_PENDING_EXISTS',
      });
      const rows = await tariffRows();
      expect(rows[rows.length - 1].status).toBe('cancelled');
    });

    it('⭐ moliya timeout — 503, qoralama qoladi; 2 daqiqadan keyin eskirgan deb yopiladi', async () => {
      finance.send.mockImplementationOnce(() =>
        throwError(() => new TimeoutError()),
      );
      const err = await errorOf(
        service.propose({ params: PARAMS, reason: 'x', requester: ADMIN }),
      );
      expect(err.statusCode).toBe(503);
      const orphan = (await tariffRows()).at(-1)!;
      expect(orphan).toMatchObject({ status: 'pending', approval_id: null });
      // Darhol — hali «ishlayapti» deb hisoblanadi.
      expect(
        await errorOf(
          service.propose({ params: PARAMS, reason: 'x', requester: ADMIN }),
        ),
      ).toMatchObject({ code: CODES.TARIFF_PENDING_EXISTS });
      service.now = () => new Date(Date.now() + 3 * 60_000);
      try {
        const data = await proposeOk();
        const rows = await tariffRows();
        expect(rows.find((row) => row.id === orphan.id)?.status).toBe(
          'cancelled',
        );
        expect(data.tariff_version.version).toBe(
          Math.max(...rows.map((r) => r.version)),
        );
      } finally {
        service.now = () => NOW;
      }
    });

    it('tasdiqlanmagan params bilan propose — 400 CITY_TARIFF_PARAMS_INVALID (bazaga hech narsa)', async () => {
      const before = (await tariffRows()).length;
      const err = await errorOf(
        service.propose({
          params: { ...PARAMS, unknown_key: 1 },
          reason: 'x',
          requester: ADMIN,
        }),
      );
      expect(err).toMatchObject({
        statusCode: 400,
        code: CODES.TARIFF_PARAMS_INVALID,
        field: 'unknown_key',
      });
      expect((await tariffRows()).length).toBe(before);
    });

    it('kalkulyator: qoralama params va mavjud versiya — computeCityFee', async () => {
      const draft: any = await service.calculate({
        params: PARAMS,
        distance_km: 5,
        size_class: 'M',
        service_level: 'standard',
      });
      // 15 000 + 2 km × 2 000 = 19 000; + M 5 000 = 24 000.
      expect(draft.data).toMatchObject({
        fee: 24_000,
        exceeds_max_distance: false,
      });
      const stored: any = await service.calculate({
        tariff_version_id: firstId,
        distance_km: 50,
      });
      expect(stored.data.exceeds_max_distance).toBe(true);
      expect(stored.data.breakdown.tariff_version_id).toBe(firstId);
    });
  });

  describe('xizmat hududi', () => {
    it('⭐ PUT: v1 faol; yana PUT — v1 o‘chadi, v2 faol; narx yangi hududni ko‘radi', async () => {
      const first: any = await service.putServiceArea({
        polygon: SQUARE,
        max_distance_km: 35,
        requester: ADMIN,
      });
      expect(first.data).toMatchObject({
        name: 'Toshkent',
        version: 1,
        is_active: true,
        max_distance_km: 35,
      });
      const second: any = await service.putServiceArea({
        polygon: { type: 'Feature', geometry: SQUARE },
        reason: 'Qayta chizildi',
        requester: ADMIN,
      });
      expect(second.data).toMatchObject({
        version: 2,
        is_active: true,
        max_distance_km: null,
      });
      const rows = await db.query<
        Array<{ version: number; is_active: boolean }>
      >(
        `SELECT version, is_active FROM "${SCHEMA}"."service_area" ORDER BY version`,
      );
      expect(rows).toEqual([
        { version: 1, is_active: false },
        { version: 2, is_active: true },
      ]);
      const view: any = await service.getServiceArea();
      expect(view.data.active).toHaveLength(1);
      expect(view.data.history[0].polygon).toBeUndefined();
    });

    it('noto‘g‘ri poligon — 400 CITY_SERVICE_AREA_INVALID, faol hudud o‘zgarmaydi', async () => {
      const err = await errorOf(
        service.putServiceArea({
          polygon: {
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
          requester: ADMIN,
        }),
      );
      expect(err).toMatchObject({
        statusCode: 400,
        code: CODES.SERVICE_AREA_INVALID,
      });
      const [{ n }] = await db.query<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM "${SCHEMA}"."service_area" WHERE is_active`,
      );
      expect(n).toBe(1);
    });
  });

  describe('zaxira masofa jadvali', () => {
    it('⭐ upsert (ON CONFLICT) + symmetric; o‘zgarmaganlar audit’ga tushmaydi', async () => {
      const [a, b, c] = districtIds;
      const first: any = await service.putFallbackDistances({
        items: [
          { from_district_id: a, to_district_id: b, distance_m: 5_000 },
          { from_district_id: a, to_district_id: c, distance_m: 9_000 },
        ],
        symmetric: true,
        requester: ADMIN,
      });
      expect(first.data).toEqual({ upserted: 4, changed: 4 });
      const second: any = await service.putFallbackDistances({
        items: [
          { from_district_id: a, to_district_id: b, distance_m: 5_500 },
          { from_district_id: a, to_district_id: c, distance_m: 9_000 },
        ],
        requester: ADMIN,
      });
      expect(second.data).toEqual({ upserted: 2, changed: 1 });
      const list: any = await service.listFallbackDistances({ district_id: b });
      expect(list.data.items).toEqual([
        expect.objectContaining({
          from_district_id: a,
          to_district_id: b,
          distance_m: 5_500,
          from_district_name: 'Chilonzor',
          to_district_name: 'Yunusobod',
        }),
        expect.objectContaining({
          from_district_id: b,
          to_district_id: a,
          distance_m: 5_000,
        }),
      ]);
      const [{ n }] = await db.query<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM "${SCHEMA}"."activity_logs" WHERE entity_type = 'city_fallback_distance'`,
      );
      expect(n).toBe(2);
    });

    it('noma’lum tuman — 400 CITY_DISTRICT_NOT_FOUND, hech narsa yozilmaydi', async () => {
      const err = await errorOf(
        service.putFallbackDistances({
          items: [
            {
              from_district_id: districtIds[0],
              to_district_id: '999999',
              distance_m: 1_000,
            },
          ],
          requester: ADMIN,
        }),
      );
      expect(err).toMatchObject({
        statusCode: 400,
        code: CODES.DISTRICT_NOT_FOUND,
        district_ids: ['999999'],
      });
    });
  });
});
