/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment -- spec: xom SQL qatorlari */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { randomUUID } from 'node:crypto';
import { of, throwError } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  OutboxEvent,
  OutboxService,
  TEZKOR_CITY_ORDER_EVENTS,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
  type TezkorCourierProfileView,
} from '@app/common';
import { TezkorCityOrderModel1716000000306 } from '../../../../migrations/1716000000306-TezkorCityOrderModel';
import { Branch } from '../entities/branch.entity';
import { CityOrder } from '../entities/city-order.entity';
import { CityOrderCallLog } from '../entities/city-order-call-log.entity';
import { CityOrderChange } from '../entities/city-order-change.entity';
import { CityOrderDraft } from '../entities/city-order-draft.entity';
import { CityOrderPhoto } from '../entities/city-order-photo.entity';
import { CityOrderRequest } from '../entities/city-order-request.entity';
import { CityOrderStatusLog } from '../entities/city-order-status-log.entity';
import { Order } from '../entities/order.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { TezkorSettings } from '../entities/tezkor-settings.entity';
import { validCityOrderInput } from './city-order-test-helpers';
import { CityDispatchSyncService } from './city-dispatch-sync.service';
import { CityManualAssignService } from './city-manual-assign.service';
import { CityOrderTransitionService } from './city-order-transition.service';
import { CityOrderService } from './city-order.service';

/**
 * Elchi Tezkor (BE-03 PR-C) — qo'lda rejim (DP-09): dispatch ishlamaganda
 * dispetcher biriktirishi order-service'da HAQIQIY Postgres'da
 * (migratsiya 306, jurnal trigger'i, versiya):
 *  - T-04 (`dispatcher` aktori, `meta.manual_mode`), `assigned_courier_id`,
 *    dispatch'ga `dispatch.city_order.assigned` (outbox, to'liq surat);
 *  - takror — `already_assigned` (ikkinchi hodisa yo'q); boshqa kuryer —
 *    409 `TEZKOR_JOB_NOT_SEARCHING`;
 *  - identity profili bilan tekshiruv (tasdiqlanmagan — 409
 *    `TEZKOR_COURIER_NOT_ELIGIBLE`, naqd limiti — 409
 *    `TEZKOR_CASH_LIMIT_EXCEEDED`), identity javob bermasa — 503;
 *  - qo'lda rejim navbati (`source: order`).
 *
 * O'z vaqtinchalik bazasi (oxirida o'chiriladi); URI faqat ulanish uchun,
 * faqat lokal `/elchi_e_test`:
 *   ORDER_WAREHOUSE_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/elchi_e_test
 */
const uri = process.env.ORDER_WAREHOUSE_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_e_test'
  );
})();

const ORDER = 'order_schema';
// 2026-12-23 (chorshanba) 12:00 Toshkent — sukut ish vaqti ichida.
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
  cod_commission_pct: 0,
  cod_commission_base: 300_000,
  cod_commission: 0,
  total: 19_000,
  cancel_policy: {
    late_cancel_fee: 5_000,
    cancel_grace_minutes: 3,
    call_fee: 8_000,
  },
};

(localTestDatabase ? describe : describe.skip)(
  'Tezkor buyurtma: qo‘lda rejim — biriktirish order-service’da (DP-09) (pg)',
  () => {
    const dbName = `spec_cmanual_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    let admin: DataSource;
    let db: DataSource;
    let service: CityOrderService;
    let sync: CityDispatchSyncService;
    let manual: CityManualAssignService;
    const profiles = new Map<string, Partial<TezkorCourierProfileView>>();
    let identityDown = false;
    const couriers = {
      send: jest.fn((_pattern: unknown, data: { courier_id: string }) =>
        identityDown
          ? throwError(() => new Error('identity down'))
          : of({
              courier_id: data.courier_id,
              exists: true,
              user_active: true,
              employment_type: 'self_employed',
              transport: 'bike',
              level: 1,
              cash_limit: 1_000_000,
              home_branch_id: '1',
              thermo_bag_approved: false,
              sanitary_valid_until: null,
              staff_liability_contract: false,
              application_status: 'approved',
              status: 'active',
              blocked_until: null,
              approved_at: '2026-12-01T00:00:00.000Z',
              approved_device_id: `dev-${data.courier_id}`,
              ...profiles.get(data.courier_id),
            }),
      ),
    };
    const branches = { send: jest.fn(() => of({ data: { id: '1' } })) };
    let pointId = '';
    const logistics = {
      send: jest.fn(() =>
        of({
          fee: 19_000,
          breakdown: BREAKDOWN,
          distance_m: 5_000,
          price_source: 'yandex',
          price_needs_review: false,
          tariff_version_id: '4',
          tariff_version: 2,
          pickup_district_id: null,
          dropoff_district_id: null,
          dropoff_region_id: null,
          service_area_id: '1',
        }),
      ),
    };
    const identity = {
      send: jest.fn(() =>
        of({ market_id: '11', legal_form: 'yatt', inn: '123456789' }),
      ),
    };
    const q = <T = Record<string, any>>(sql: string, params: unknown[] = []) =>
      db.query<T[]>(sql, params);

    const payload = (requestId: string | null, market = '11') => ({
      market_id: market,
      requester: { id: market, role: 'market' as const },
      request_id: requestId ?? undefined,
      order: validCityOrderInput({ pickup_point_id: pointId }),
    });

    const errorOf = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        expect(error).toBeInstanceOf(RpcException);
        return (error as RpcException).getError() as Record<string, unknown>;
      }
      throw new Error('RpcException kutilgan edi');
    };

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      admin = new DataSource({ type: 'postgres', url: uri });
      await admin.initialize();
      await admin.query(`CREATE DATABASE "${dbName}"`);
      const url = new URL(uri!);
      url.pathname = `/${dbName}`;

      // 1) Mavjud (hub) jadvallar — entity'dan; 2) Tezkor jadvallari —
      // migratsiya 306 (CHECK'lar, jurnal trigger'i, qisman indekslar).
      const base = new DataSource({
        type: 'postgres',
        url: url.toString(),
        schema: ORDER,
        entities: [
          Order,
          OrderItem,
          OrderTracking,
          OrderCustodyEvent,
          Branch,
          OutboxEvent,
          TezkorSettings,
        ],
      });
      await base.initialize();
      for (const schema of [
        ORDER,
        'branch_schema',
        'catalog_schema',
        'logistics_schema',
      ]) {
        await base.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      }
      await base.synchronize();
      const runner = base.createQueryRunner();
      await runner.connect();
      try {
        await new TezkorCityOrderModel1716000000306().up(runner);
      } finally {
        await runner.release();
      }
      await base.destroy();

      db = new DataSource({
        type: 'postgres',
        url: url.toString(),
        schema: ORDER,
        entities: [
          Order,
          OrderItem,
          OrderTracking,
          OrderCustodyEvent,
          Branch,
          OutboxEvent,
          TezkorSettings,
          CityOrder,
          CityOrderStatusLog,
          CityOrderChange,
          CityOrderDraft,
          CityOrderPhoto,
          CityOrderCallLog,
          CityOrderRequest,
          PickupPoint,
        ],
        extra: { max: 6 },
      });
      await db.initialize();
      const [point] = await q<{ id: string }>(
        `INSERT INTO "${ORDER}"."pickup_point" (market_id, name, address, lat, lng)
         VALUES (11, 'Do''kon', 'Chilonzor 1', 41.28, 69.2) RETURNING id::text AS id`,
      );
      pointId = point.id;

      service = new CityOrderService(
        db,
        new CityOrderTransitionService(db),
        new OutboxService(db.getRepository(OutboxEvent)),
        {
          get: (key: string) =>
            key === 'ACCESS_TOKEN_KEY' ? 'spec-access-key' : undefined,
        } as unknown as ConfigService,
        logistics as never,
        identity as never,
      );
      service.now = () => NOW;
      sync = new CityDispatchSyncService(
        db,
        new CityOrderTransitionService(db),
        new OutboxService(db.getRepository(OutboxEvent)),
      );
      manual = new CityManualAssignService(
        db,
        new CityOrderTransitionService(db),
        new OutboxService(db.getRepository(OutboxEvent)),
        sync,
        couriers as never,
        branches as never,
      );
      manual.now = () => NOW;
    }, 90_000);

    afterAll(async () => {
      jest.restoreAllMocks();
      if (db?.isInitialized) await db.destroy();
      if (!admin?.isInitialized) return;
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    });

    let seq = 0;
    const createOrder = async () => {
      seq += 1;
      const res: any = await service.create(payload(`idem:11:cmanual-${seq}`));
      return String(res.data.order_id);
    };
    const city = async (orderId: string) =>
      (
        await q(
          `SELECT city_status, version, assigned_courier_id::text AS courier,
                  assigned_at, assignment_ack_at, courier_earning_snapshot
             FROM "${ORDER}"."city_order" WHERE order_id = $1`,
          [orderId],
        )
      )[0];
    const log = (orderId: string) =>
      q(
        `SELECT transition_id, to_status, actor_role, actor_id::text AS actor_id, reason_code
           FROM "${ORDER}"."city_order_status_log" WHERE order_id = $1 ORDER BY id`,
        [orderId],
      );

    const dispatcher = { id: '90', roles: ['dispatcher'] };
    const assigned = (orderId: string) =>
      q(
        `SELECT payload FROM "${ORDER}"."outbox_events"
          WHERE pattern = $1 AND payload->>'order_id' = $2 ORDER BY id`,
        [TEZKOR_CITY_ORDER_EVENTS.assigned, orderId],
      );

    beforeEach(() => {
      profiles.clear();
      identityDown = false;
    });

    it('⭐ T-04 dispetcher (qo‘lda rejim): holat, jurnal meta, dispatch’ga hodisa; takror — already_assigned', async () => {
      const orderId = await createOrder();
      const res: any = await manual.assignManual({
        order_id: orderId,
        courier_id: '501',
        requester: dispatcher,
        request_id: 'idem:90:manual-1',
      });
      expect(res.data).toMatchObject({
        order_id: orderId,
        status: 'assigned',
        mode: 'manual',
        assigned_courier_id: '501',
        already_assigned: false,
        unchecked: ['shift', 'gps', 'cash_on_hand', 'finance_cod_block'],
      });
      expect(await city(orderId)).toMatchObject({
        city_status: 'assigned',
        courier: '501',
        assignment_ack_at: null,
      });
      expect((await city(orderId)).courier_earning_snapshot).toBeTruthy();
      const [entry] = (await log(orderId)).filter(
        (row: any) => row.transition_id === 'T-04',
      );
      expect(entry).toMatchObject({
        to_status: 'assigned',
        actor_role: 'dispatcher',
        actor_id: '90',
      });
      const [meta] = await q(
        `SELECT meta FROM "${ORDER}"."city_order_status_log"
          WHERE order_id = $1 AND transition_id = 'T-04'`,
        [orderId],
      );
      expect(meta.meta).toMatchObject({
        courier_id: '501',
        assigned_by: 'dispatcher',
        manual_mode: true,
      });
      const events = await assigned(orderId);
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        order_id: orderId,
        courier_id: '501',
        actor: { id: '90', role: 'dispatcher' },
        snapshot: { order_id: orderId, city_status: 'assigned' },
      });

      const again: any = await manual.assignManual({
        order_id: orderId,
        courier_id: '501',
        requester: dispatcher,
      });
      expect(again.data.already_assigned).toBe(true);
      expect(await assigned(orderId)).toHaveLength(1);

      const other = await errorOf(
        manual.assignManual({
          order_id: orderId,
          courier_id: '502',
          requester: dispatcher,
        }),
      );
      expect(other).toMatchObject({
        statusCode: 409,
        code: CODES.JOB_NOT_SEARCHING,
        status: 'assigned',
      });
    });

    it('⭐ profil tekshiruvi: tasdiqlanmagan — 409 reasons; naqd limiti — 409; identity yo‘q — 503; kuryer roli — 403', async () => {
      const orderId = await createOrder();
      profiles.set('511', { application_status: 'pending' });
      const pending = await errorOf(
        manual.assignManual({
          order_id: orderId,
          courier_id: '511',
          requester: dispatcher,
        }),
      );
      expect(pending).toMatchObject({
        statusCode: 409,
        code: CODES.COURIER_NOT_ELIGIBLE,
      });
      expect(pending.reasons).toEqual(
        expect.arrayContaining(['profile_not_approved']),
      );

      // Buyurtma COD 300 000 — limit 100 000.
      profiles.set('512', { cash_limit: 100_000 });
      const cash = await errorOf(
        manual.assignManual({
          order_id: orderId,
          courier_id: '512',
          requester: dispatcher,
        }),
      );
      expect(cash).toMatchObject({
        statusCode: 409,
        code: CODES.CASH_LIMIT_EXCEEDED,
        cash_limit: 100_000,
      });

      identityDown = true;
      const down = await errorOf(
        manual.assignManual({
          order_id: orderId,
          courier_id: '513',
          requester: dispatcher,
        }),
      );
      expect(down.statusCode).toBe(503);
      identityDown = false;

      const forbidden = await errorOf(
        manual.assignManual({
          order_id: orderId,
          courier_id: '513',
          requester: { id: '513', roles: ['courier'] },
        }),
      );
      expect(forbidden.statusCode).toBe(403);
      expect((await city(orderId)).city_status).toBe('searching');
      expect(await assigned(orderId)).toHaveLength(0);
    });

    it('qo‘lda rejim navbati — qidiruvdagilar, eng eskisi oldin, `source: order`', async () => {
      const first = await createOrder();
      const second = await createOrder();
      const res: any = await manual.manualQueue({ limit: 100 });
      const ids = res.data.items.map((item: any) => item.order_id);
      expect(res.data.source).toBe('order');
      expect(ids.indexOf(first)).toBeLessThan(ids.indexOf(second));
      expect(
        res.data.items.find((item: any) => item.order_id === first),
      ).toMatchObject({
        status: 'searching',
        mode: 'manual',
        cod_amount: 300_000,
      });
    });
  },
);
