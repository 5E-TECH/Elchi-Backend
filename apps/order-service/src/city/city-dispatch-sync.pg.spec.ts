/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- spec: xom SQL qatorlari */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { randomUUID } from 'node:crypto';
import { of } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  OutboxEvent,
  OutboxService,
  TEZKOR_CITY_ORDER_EVENTS,
  type RmqService,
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
import { CityDispatchSyncController } from './city-dispatch-sync.controller';
import { CityDispatchSyncService } from './city-dispatch-sync.service';
import { CityOrderTransitionService } from './city-order-transition.service';
import { CityOrderService } from './city-order.service';

/**
 * Elchi Tezkor (BE-03 PR-B) — dispatch buyruqlari order tomonida HAQIQIY
 * Postgres'da (migratsiya 306, jurnal trigger'i, versiya):
 *  - `dispatch.city_order.created` — to'liq surat (koordinata, COD, oziq-ovqat);
 *  - suratlar RPC (ID bo'yicha / qidiruvdagilar ro'yxati, kursor);
 *  - T-03 eskalatsiya, T-04 biriktirish (takror — `already_assigned`, boshqa
 *    kuryer — `assigned_to_other`), «Ko'rdim», T-05 (sabab, maydonlar
 *    tozalanadi); bekor qilingan buyurtmaga biriktirish — dispatch'ga
 *    `cancelled` qayta yuboriladi; noto'g'ri buyruq — 400 (controller ACK).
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
  'Tezkor buyurtma: dispatch sinxroni (T-03/T-04/T-05, suratlar) (pg)',
  () => {
    const dbName = `spec_csync_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    let admin: DataSource;
    let db: DataSource;
    let service: CityOrderService;
    let sync: CityDispatchSyncService;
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
      const res: any = await service.create(payload(`idem:11:csync-${seq}`));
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

    it('⭐ created hodisasi — to‘liq surat; suratlar RPC (ID bo‘yicha va qidiruvdagilar)', async () => {
      const orderId = await createOrder();
      const [event] = await q(
        `SELECT target, payload FROM "${ORDER}"."outbox_events"
          WHERE pattern = $1 AND payload->>'order_id' = $2`,
        [TEZKOR_CITY_ORDER_EVENTS.created, orderId],
      );
      expect(event.target).toBe('DISPATCH');
      expect(event.payload).toMatchObject({
        order_id: orderId,
        market_id: '11',
        city_status: 'searching',
        service_level: 'standard',
        size_class: 'S',
        pickup_point_id: pointId,
        pickup_lat: 41.28,
        pickup_lng: 69.2,
        payment_method: 'cash',
        cod_amount: 300_000,
        is_food: false,
        distance_m: 5_000,
        delivery_fee: 19_000,
      });

      const byId: any = await sync.snapshots({ order_ids: [orderId] });
      expect(byId.data.items).toHaveLength(1);
      expect(byId.data.items[0]).toMatchObject({
        order_id: orderId,
        pickup_lat: 41.28,
        cod_amount: 300_000,
        assigned_courier_id: null,
      });
      const other = await createOrder();
      const page: any = await sync.snapshots({
        after_order_id: orderId,
        limit: 50,
      });
      expect(page.data.items.map((item: any) => item.order_id)).toContain(
        other,
      );
      expect(page.data.items.map((item: any) => item.order_id)).not.toContain(
        orderId,
      );
    });

    it('⭐ T-03 → T-04 → «Ko‘rdim» → T-05: holat, versiya, jurnal, maydonlar; takrorlar — applied:false', async () => {
      const orderId = await createOrder();
      expect(
        await sync.escalate({
          order_id: orderId,
          request_id: 'dispatch:escalate:1',
        }),
      ).toEqual({
        order_id: orderId,
        applied: true,
        city_status: 'escalated',
      });
      expect(await sync.escalate({ order_id: orderId })).toMatchObject({
        applied: false,
        reason: 'status_mismatch',
      });

      const command = {
        order_id: orderId,
        courier_id: '501',
        offer_id: '81',
        assigned_by: 'auto',
        actor: { id: '501', role: 'courier' },
        assigned_at: NOW.toISOString(),
        earning_snapshot: { currency: 'UZS', status: 'tariff_pending' },
        request_id: `dispatch:assign:${orderId}:offer:81`,
      };
      expect(await sync.assign(command)).toEqual({
        order_id: orderId,
        applied: true,
        city_status: 'assigned',
      });
      expect(await sync.assign(command)).toMatchObject({
        applied: false,
        reason: 'already_assigned',
      });
      expect(
        await sync.assign({ ...command, courier_id: '502' }),
      ).toMatchObject({
        applied: false,
        reason: 'assigned_to_other',
      });
      let row = await city(orderId);
      expect(row).toMatchObject({
        city_status: 'assigned',
        version: 4,
        courier: '501',
        assignment_ack_at: null,
        courier_earning_snapshot: { currency: 'UZS', status: 'tariff_pending' },
      });
      expect(new Date(row.assigned_at)).toEqual(NOW);

      expect(
        await sync.assignmentAck({ order_id: orderId, courier_id: '502' }),
      ).toMatchObject({ applied: false });
      await sync.assignmentAck({
        order_id: orderId,
        courier_id: '501',
        acked_at: NOW.toISOString(),
      });
      await sync.assignmentAck({
        order_id: orderId,
        courier_id: '501',
        acked_at: new Date().toISOString(),
      });
      expect(new Date((await city(orderId)).assignment_ack_at)).toEqual(NOW);

      expect(
        await sync.unassign({
          order_id: orderId,
          courier_id: '502',
          reason_code: 'personal',
        }),
      ).toMatchObject({ applied: false, reason: 'status_mismatch' });
      expect(
        await sync.unassign({
          order_id: orderId,
          courier_id: '501',
          reason_code: 'transport_broken',
          comment: 'Shina',
          actor: { id: '501', role: 'courier' },
        }),
      ).toEqual({ order_id: orderId, applied: true, city_status: 'searching' });
      row = await city(orderId);
      expect(row).toMatchObject({
        city_status: 'searching',
        version: 5,
        courier: null,
        assigned_at: null,
        assignment_ack_at: null,
        courier_earning_snapshot: null,
      });
      expect((await log(orderId)).slice(2)).toEqual([
        {
          transition_id: 'T-03',
          to_status: 'escalated',
          actor_role: 'system',
          actor_id: null,
          reason_code: 'courier_not_found',
        },
        {
          transition_id: 'T-04',
          to_status: 'assigned',
          actor_role: 'courier',
          actor_id: '501',
          reason_code: null,
        },
        {
          transition_id: 'T-05',
          to_status: 'searching',
          actor_role: 'courier',
          actor_id: '501',
          reason_code: 'transport_broken',
        },
      ]);
    });

    it('⭐ bekor qilingan buyurtmaga biriktirish — qo‘llanmaydi, dispatch’ga cancelled qayta yuboriladi', async () => {
      const orderId = await createOrder();
      await service.cancel({
        id: orderId,
        market_id: '11',
        requester: { id: '11', role: 'market' },
        reason_code: 'changed_mind',
        expected_version: 2,
        request_id: `idem:11:csync-cancel-${orderId}`,
      });
      expect(
        await sync.assign({
          order_id: orderId,
          courier_id: '501',
          actor: { id: null, role: 'system' },
        }),
      ).toMatchObject({
        applied: false,
        reason: 'status_mismatch',
        city_status: 'cancelled',
      });
      const resync = await q(
        `SELECT payload FROM "${ORDER}"."outbox_events"
          WHERE target = 'DISPATCH' AND pattern = $1 AND payload->>'order_id' = $2
          ORDER BY id`,
        [TEZKOR_CITY_ORDER_EVENTS.cancelled, orderId],
      );
      expect(resync.at(-1)!.payload).toMatchObject({
        order_id: orderId,
        resync: true,
      });
      expect((await city(orderId)).courier).toBeNull();
    });

    it('noto‘g‘ri buyruq — 400 (servis); controller ACK qilib applied:false qaytaradi', async () => {
      const error = await errorOf(
        sync.assign({ order_id: 'abc', courier_id: '1' }),
      );
      expect(error).toMatchObject({ statusCode: 400, field: 'order_id' });
      expect(
        (await errorOf(sync.unassign({ order_id: '1', courier_id: '1' })))
          .field,
      ).toBe('reason_code');

      const rmq = { ack: jest.fn(), nackForError: jest.fn() };
      const controller = new CityDispatchSyncController(
        rmq as unknown as RmqService,
        sync,
      );
      await expect(
        controller.assign({ order_id: 'abc', courier_id: '1' }, {} as never),
      ).resolves.toEqual({ applied: false, reason: 'invalid_payload' });
      expect(rmq.ack).toHaveBeenCalledTimes(1);
      expect(rmq.nackForError).not.toHaveBeenCalled();
    });
  },
);
