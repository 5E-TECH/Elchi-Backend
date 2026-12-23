/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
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
  hashCityTrackingToken,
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
import { CityOrderDraftService } from './city-order-draft.service';
import { CityOrderLabelService } from './city-order-label.service';
import { CityOrderSecrets } from './city-order-secrets';
import { CityOrderTransitionService } from './city-order-transition.service';
import { CityOrderService } from './city-order.service';

/**
 * Elchi Tezkor (BE-02 PR-B) — yaratish va bekor qilish HAQIQIY Postgres'da
 * (migratsiya 306 cheklovlari va jurnal trigger'i bilan):
 *  - yaratish: `orders` (city, new) + `order_items` + `city_order`
 *    (searching, v2) + jurnal T-01/T-02 + dispatch outbox — BITTA tranzaksiya;
 *    oxirgi qadam yiqilsa hech narsa qolmaydi;
 *  - o'sha `request_id` bilan qayta (ketma-ket va parallel) — o'sha buyurtma;
 *  - bekor qilish (T-10): `orders.status` → cancelled, `closed_at`, jurnal,
 *    outbox; ikkinchi marta — 409; boshqa do'kon — 404;
 *  - qoralama yuborish — buyurtma va qoralama yopilishi bitta tranzaksiyada.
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
  'Tezkor buyurtma: yaratish (bitta tranzaksiya, takroriy so‘rov) va T-10 (pg)',
  () => {
    const dbName = `spec_city_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    let admin: DataSource;
    let db: DataSource;
    let service: CityOrderService;
    let drafts: CityOrderDraftService;
    let labels: CityOrderLabelService;
    let pointId = '';
    const SECRET = 'spec-access-key-0123456789abcdef-0123';
    const secrets = new CityOrderSecrets(SECRET);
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
    const count = async (table: string) =>
      Number(
        (await q(`SELECT count(*)::int AS n FROM "${ORDER}"."${table}"`))[0].n,
      );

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
            key === 'ACCESS_TOKEN_KEY' ? SECRET : undefined,
        } as unknown as ConfigService,
        logistics as never,
        identity as never,
      );
      service.now = () => NOW;
      drafts = new CityOrderDraftService(db, service);
      labels = new CityOrderLabelService(db, service);
    }, 90_000);

    afterAll(async () => {
      jest.restoreAllMocks();
      if (db?.isInitialized) await db.destroy();
      if (!admin?.isInitialized) return;
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    });

    it('⭐ yaratish: orders + order_items + city_order + jurnal + outbox — bitta tranzaksiyada', async () => {
      const res: any = await service.create(payload('idem:11:create-1'));
      expect(res.statusCode).toBe(201);
      const orderId = String(res.data.order_id);

      const [order] = await q(
        `SELECT status, delivery_mode, total_price::int AS total_price,
                market_tariff::int AS market_tariff, holder_type, customer_id::text AS customer_id
           FROM "${ORDER}"."orders" WHERE id = $1`,
        [orderId],
      );
      expect(order).toEqual({
        status: 'new',
        delivery_mode: 'city',
        total_price: 300_000,
        market_tariff: 19_000,
        holder_type: 'MARKET',
        customer_id: '0',
      });
      const items = await q(
        `SELECT mxik_code, quantity, line_total::int AS line_total
           FROM "${ORDER}"."order_items" WHERE order_id = $1`,
        [orderId],
      );
      expect(items).toEqual([
        { mxik_code: '06402001001000000', quantity: 2, line_total: 300_000 },
      ]);
      const [city] = await q(
        `SELECT city_status, version, cod_amount::int AS cod_amount, quoted_fee::int AS quoted_fee,
                recipient_phone, closed_at
           FROM "${ORDER}"."city_order" WHERE order_id = $1`,
        [orderId],
      );
      expect(city).toEqual({
        city_status: 'searching',
        version: 2,
        cod_amount: 300_000,
        quoted_fee: 19_000,
        recipient_phone: '+998901234567',
        closed_at: null,
      });
      const log = await q(
        `SELECT transition_id, from_status, to_status, actor_role
           FROM "${ORDER}"."city_order_status_log" WHERE order_id = $1 ORDER BY id`,
        [orderId],
      );
      expect(log).toEqual([
        {
          transition_id: 'T-01',
          from_status: null,
          to_status: 'created',
          actor_role: 'market',
        },
        {
          transition_id: 'T-02',
          from_status: 'created',
          to_status: 'searching',
          actor_role: 'system',
        },
      ]);
      const outbox = await q(
        `SELECT target, pattern, payload->>'order_id' AS order_id
           FROM "${ORDER}"."outbox_events" WHERE payload->>'order_id' = $1`,
        [orderId],
      );
      expect(outbox).toEqual([
        {
          target: 'DISPATCH',
          pattern: TEZKOR_CITY_ORDER_EVENTS.created,
          order_id: orderId,
        },
      ]);
    });

    it('⭐ o‘sha request_id — ketma-ket va parallel: o‘sha buyurtma, ikkinchi qator yo‘q', async () => {
      const before = await count('orders');
      const first: any = await service.create(payload('idem:11:create-2'));
      const again: any = await service.create(payload('idem:11:create-2'));
      expect(again.statusCode).toBe(200);
      expect(again.data.idempotent_replay).toBe(true);
      expect(again.data.order_id).toBe(first.data.order_id);

      const parallel: any[] = await Promise.all([
        service.create(payload('idem:11:create-3')),
        service.create(payload('idem:11:create-3')),
        service.create(payload('idem:11:create-3')),
      ]);
      expect(new Set(parallel.map((r) => String(r.data.order_id))).size).toBe(
        1,
      );
      expect(await count('orders')).toBe(before + 2);
      expect(
        parallel.filter((r) => r.data.idempotent_replay === true),
      ).toHaveLength(2);
    });

    it('⭐ oxirgi qadam yiqilsa — hech narsa qolmaydi (rollback)', async () => {
      const counts = async () =>
        Promise.all(
          [
            'orders',
            'order_items',
            'city_order',
            'city_order_status_log',
            'outbox_events',
          ].map(count),
        );
      const before = await counts();
      await expect(
        service.create(payload('idem:11:create-4'), {
          afterInsert: () => Promise.reject(new Error('oxirgi qadam')),
        }),
      ).rejects.toThrow('oxirgi qadam');
      expect(await counts()).toEqual(before);
    });

    it('⭐ T-10: orders.status cancelled, closed_at, jurnal sababi, outbox; qayta — 409', async () => {
      const created: any = await service.create(payload('idem:11:create-5'));
      const orderId = String(created.data.order_id);

      const preview: any = await service.cancelPreview({
        id: orderId,
        market_id: '11',
      });
      expect(preview.data).toMatchObject({
        cancellable: true,
        cancel_fee: 0,
        rule: 'free_before_assign',
        version: 2,
      });

      const res: any = await service.cancel({
        id: orderId,
        market_id: '11',
        requester: { id: '11', role: 'market' },
        reason_code: 'changed_mind',
        comment: 'Mijoz rad etdi',
        expected_version: 2,
        request_id: 'idem:11:cancel-5',
      });
      expect(res.data).toMatchObject({
        cancel_fee: 0,
        rule: 'free_before_assign',
      });

      const [row] = await q(
        `SELECT o.status, c.city_status, c.version, c.closed_at IS NOT NULL AS closed,
                c.cancel_fee::int AS cancel_fee, c.cancelled_reason, c.cancelled_by_role
           FROM "${ORDER}"."orders" o
           JOIN "${ORDER}"."city_order" c ON c.order_id = o.id
          WHERE o.id = $1`,
        [orderId],
      );
      expect(row).toEqual({
        status: 'cancelled',
        city_status: 'cancelled',
        version: 3,
        closed: true,
        cancel_fee: 0,
        cancelled_reason: 'changed_mind: Mijoz rad etdi',
        cancelled_by_role: 'market',
      });
      const [log] = await q(
        `SELECT transition_id, reason_code, comment FROM "${ORDER}"."city_order_status_log"
          WHERE order_id = $1 AND transition_id = 'T-10'`,
        [orderId],
      );
      expect(log).toEqual({
        transition_id: 'T-10',
        reason_code: 'changed_mind',
        comment: 'Mijoz rad etdi',
      });
      expect(
        await q(
          `SELECT pattern FROM "${ORDER}"."outbox_events" WHERE payload->>'order_id' = $1 ORDER BY id`,
          [orderId],
        ),
      ).toEqual([
        { pattern: TEZKOR_CITY_ORDER_EVENTS.created },
        { pattern: TEZKOR_CITY_ORDER_EVENTS.cancelled },
      ]);

      const again = await errorOf(
        service.cancel({
          id: orderId,
          market_id: '11',
          requester: { id: '11', role: 'market' },
          reason_code: 'changed_mind',
        }),
      );
      expect(again.statusCode).toBe(409);
    });

    it('⭐ boshqa do‘kon buyurtmasi — 404 (bekor ham, tafsilot ham), hech narsa o‘zgarmaydi', async () => {
      const created: any = await service.create(payload('idem:11:create-6'));
      const orderId = String(created.data.order_id);
      expect(
        await errorOf(
          service.cancel({
            id: orderId,
            market_id: '12',
            requester: { id: '12', role: 'market' },
            reason_code: 'changed_mind',
          }),
        ),
      ).toMatchObject({ statusCode: 404, code: 'CITY_ORDER_NOT_FOUND' });
      expect(
        await errorOf(service.get({ id: orderId, market_id: '12' })),
      ).toMatchObject({ statusCode: 404 });
      const [row] = await q(
        `SELECT status FROM "${ORDER}"."orders" WHERE id = $1`,
        [orderId],
      );
      expect(row.status).toBe('new');
    });

    it('qoralama yuborish: buyurtma yaratiladi va qoralama shu tranzaksiyada yopiladi', async () => {
      const draft: any = await drafts.create({
        market_id: '11',
        requester: { id: '11', role: 'market' },
        payload: validCityOrderInput({ pickup_point_id: pointId }),
      });
      const submitted: any = await drafts.submit({
        id: draft.data.id,
        market_id: '11',
        requester: { id: '11', role: 'market' },
        request_id: 'idem:11:draft-1',
      });
      expect(submitted.statusCode).toBe(201);
      const [row] = await q(
        `SELECT submitted_order_id::text AS submitted_order_id
           FROM "${ORDER}"."city_order_draft" WHERE id = $1`,
        [draft.data.id],
      );
      expect(row.submitted_order_id).toBe(String(submitted.data.order_id));
      expect(
        await errorOf(
          drafts.submit({
            id: draft.data.id,
            market_id: '11',
            request_id: 'idem:11:draft-2',
          }),
        ),
      ).toMatchObject({ code: 'CITY_DRAFT_ALREADY_SUBMITTED' });
    });

    /* ─── BE-02 PR-C: sirlar, yorliq, oluvchi qidiruvi ─── */

    /** Market 11 buyurtmasi; `market` — kerak bo'lsa boshqa do'konga ko'chiriladi. */
    const createFor = async (key: string, market = '11', phone?: string) => {
      const created: any = await service.create({
        ...payload(`idem:11:${key}`),
        order: validCityOrderInput({
          pickup_point_id: pointId,
          market_order_ref: `REF-${key}`,
          ...(phone ? { recipient: { name: `Oluvchi ${key}`, phone } } : {}),
        }),
      });
      expect(created.statusCode).toBe(201);
      const orderId = String(created.data.order_id);
      if (market !== '11') {
        await q(`UPDATE "${ORDER}"."orders" SET market_id = $2 WHERE id = $1`, [
          orderId,
          market,
        ]);
        await q(
          `UPDATE "${ORDER}"."city_order" SET market_id = $2 WHERE order_id = $1`,
          [orderId, market],
        );
      }
      return orderId;
    };

    it('⭐ sirlar: token xeshi (qayta hosil qilinadi), kod xeshi, PIN shifri, QR token — ochiq ma’lumotda yo‘q', async () => {
      const orderId = await createFor('secret-1');
      const [row] = await q(
        `SELECT tracking_token_hash, handover_code_hash, pickup_pin_enc,
                return_pin_enc, label_qr_token
           FROM "${ORDER}"."city_order" WHERE order_id = $1`,
        [orderId],
      );
      expect(row.tracking_token_hash).toBe(
        hashCityTrackingToken(secrets.trackingToken(orderId)),
      );
      expect(
        secrets.verifyHandoverCode(
          orderId,
          secrets.handoverCode(orderId),
          row.handover_code_hash,
        ),
      ).toBe(true);
      const pickupPin = secrets.decryptPin(
        orderId,
        'pickup',
        row.pickup_pin_enc,
      );
      const returnPin = secrets.decryptPin(
        orderId,
        'return',
        row.return_pin_enc,
      );
      expect(pickupPin).toMatch(/^\d{6}$/);
      expect(returnPin).toMatch(/^\d{6}$/);
      expect(row.pickup_pin_enc).not.toContain(pickupPin);
      expect(row.label_qr_token).toMatch(/^[A-Za-z0-9_-]{22}$/);

      const detail: any = await service.get({ id: orderId, market_id: '11' });
      const text = JSON.stringify(detail.data);
      for (const secret of [
        row.tracking_token_hash,
        row.handover_code_hash,
        row.pickup_pin_enc,
        secrets.handoverCode(orderId),
      ]) {
        expect(text).not.toContain(secret);
      }
    });

    it('⭐ topshirish kodi: 5 xato → blok (DB hisoblagichi), keyin to‘g‘ri kod ham o‘tmaydi', async () => {
      const orderId = await createFor('code-1');
      const code = secrets.handoverCode(orderId);
      const wrong = String((Number(code) + 1) % 10_000).padStart(4, '0');
      const attempt = (input: string) =>
        db.transaction((manager) =>
          secrets.attemptHandoverCode(manager, orderId, input, NOW),
        );
      // Parallel 4 ta xato — qator qulfi bilan hammasi sanaladi.
      const parallel = await Promise.all(
        Array.from({ length: 4 }, () => attempt(wrong)),
      );
      expect(parallel.map((r) => r?.ok)).toEqual([false, false, false, false]);
      const [mid] = await q(
        `SELECT handover_attempts, code_blocked_at FROM "${ORDER}"."city_order" WHERE order_id = $1`,
        [orderId],
      );
      expect(mid).toEqual({ handover_attempts: 4, code_blocked_at: null });
      expect(await attempt(wrong)).toMatchObject({
        ok: false,
        reason: 'invalid',
        blocked_now: true,
        attempts_left: 0,
      });
      expect(await attempt(code)).toMatchObject({
        ok: false,
        reason: 'blocked',
      });
      const [after] = await q(
        `SELECT handover_attempts, code_blocked_at FROM "${ORDER}"."city_order" WHERE order_id = $1`,
        [orderId],
      );
      expect(after.handover_attempts).toBe(5);
      expect(after.code_blocked_at).toEqual(NOW);
      // Yangi buyurtma — to'g'ri kod birinchi urinishda.
      const fresh = await createFor('code-2');
      expect(
        await db.transaction((manager) =>
          secrets.attemptHandoverCode(
            manager,
            fresh,
            secrets.handoverCode(fresh),
            NOW,
          ),
        ),
      ).toEqual({ ok: true, attempts: 0 });
    });

    it('⭐ yorliq ma’lumoti: o‘z buyurtmalari (tartib saqlanadi), begona / yo‘q id — 404 order_ids', async () => {
      const own1 = await createFor('label-1');
      const own2 = await createFor('label-2');
      const foreign = await createFor('label-3', '12');
      const res: any = await labels.labelData({
        market_id: '11',
        ids: [own2, own1, own2],
      });
      expect(res.data.map((row: any) => row.order_id)).toEqual([own2, own1]);
      const [label] = res.data;
      expect(label).toMatchObject({
        order_number: `ET-${own2}`,
        market_id: '11',
        market_order_ref: 'REF-label-2',
        recipient_name: 'Aziza',
        pickup_name: 'Do‘kon'.replace('‘', "'"),
        pickup_address: 'Chilonzor 1',
        size_class: 'S',
        cod_amount: 300_000,
      });
      expect(label.qr_payload).toMatch(/^ETL1:[A-Za-z0-9_-]{22}$/);
      expect(JSON.stringify(res.data)).not.toContain('+998');

      expect(
        await errorOf(
          labels.labelData({ market_id: '11', ids: [own1, foreign] }),
        ),
      ).toMatchObject({
        statusCode: 404,
        code: 'CITY_ORDER_NOT_FOUND',
        order_ids: [foreign],
      });
      expect(
        await errorOf(labels.labelData({ market_id: '12', ids: [own1] })),
      ).toMatchObject({ statusCode: 404, order_ids: [own1] });
      // 2+ marketli operator doirasi — ikkalasi ham.
      const both: any = await labels.labelData({
        market_ids: ['11', '12'],
        ids: [own1, foreign],
      });
      expect(both.data).toHaveLength(2);
      expect(
        await errorOf(labels.labelData({ market_id: '11', ids: [] })),
      ).toMatchObject({ statusCode: 400, field: 'ids' });
    });

    it('⭐ oluvchi qidiruvi: faqat o‘z do‘koni, oxirgi manzil birinchi, takrorsiz', async () => {
      const phone = '+998 93 555 44 33';
      await createFor('lookup-1', '11', phone);
      await createFor('lookup-2', '11', phone);
      await createFor('lookup-3', '12', phone);

      const own: any = await labels.recipientsLookup({
        market_id: '11',
        phone,
      });
      expect(own.data.found).toBe(true);
      expect(own.data.items.map((item: any) => item.recipient_name)).toEqual([
        'Oluvchi lookup-2',
        'Oluvchi lookup-1',
      ]);
      expect(own.data.items[0]).toMatchObject({
        dropoff_address: 'Chilonzor 9, 12-uy',
        recipient_lang: 'uz',
      });
      expect(JSON.stringify(own.data)).not.toContain('555');

      const other: any = await labels.recipientsLookup({
        market_id: '12',
        phone: '+998935554433',
      });
      expect(other.data.items.map((item: any) => item.recipient_name)).toEqual([
        'Oluvchi lookup-3',
      ]);
      const none: any = await labels.recipientsLookup({
        market_id: '13',
        phone,
      });
      expect(none.data).toEqual({ found: false, items: [] });
      expect(
        await errorOf(
          labels.recipientsLookup({ market_id: '11', phone: '123' }),
        ),
      ).toMatchObject({ statusCode: 400 });
    });
  },
);
