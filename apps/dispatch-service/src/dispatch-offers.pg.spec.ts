/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- spec mock'lari va xom SQL qatorlari */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import {
  OutboxEvent,
  OutboxService,
  TEZKOR_CITY_ORDER_CMD,
  buildDispatchEarningSnapshot,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
  TEZKOR_DISPATCH_REALTIME_EVENTS as RT,
  type CityDispatchSnapshot,
  type TezkorCourierProfileView,
} from '@app/common';
import { TezkorDispatchCore1716000000309 } from '../../../migrations/1716000000309-TezkorDispatchCore';
import { TezkorDispatchOffers1716000000310 } from '../../../migrations/1716000000310-TezkorDispatchOffers';
import { TezkorDispatchJobs1716000000311 } from '../../../migrations/1716000000311-TezkorDispatchJobs';
import { DISPATCH_ENTITIES } from './entities';
import type { DispatchExternalsService } from './common/dispatch-externals.service';
import { DispatchSettingsService } from './common/dispatch-settings.service';
import { DispatchAssignService } from './offers/dispatch-assign.service';
import { DispatchCandidateService } from './offers/dispatch-candidate.service';
import { DispatchEventsService } from './offers/dispatch-events.service';
import { DispatchJobService } from './offers/dispatch-job.service';
import { DispatchOfferService } from './offers/dispatch-offer.service';
import { DispatchTickService } from './offers/dispatch-tick.service';
import { dispatchTables, lockJob, occupyCourier } from './offers/dispatch-rows';
import { YandexMatrixClient } from './offers/yandex-matrix.client';

/**
 * Elchi Tezkor BE-03 PR-B — tanlash, takliflar va biriktirish HAQIQIY
 * Postgres'da (migratsiyalar 309 + 310, o'z per-pid sxemalari):
 *  • ish ochish idempotent (takroriy hodisa, eski hodisa → surat RPC, sverka);
 *  • J-01: eng yaxshi nomzodga taklif, muddat → keyingi nomzod, radius
 *    jadvali, T-03 eskalatsiya, shtat kuryeri (taklifsiz + «Ko'rdim»);
 *  • T-05 «Bajara olmayman», qo'lda biriktirish qoidalari, COD bloki;
 *  • poygalar: ikki qabul — bittasi yutadi; muddatdan keyin qabul; bekor
 *    qilingandan keyin qabul; qabul ↔ bekor parallel; ikki J-01 ishchisi
 *    (`SKIP LOCKED`) — ikki marta taklif yo'q.
 *
 * Faqat lokal `/elchi_e_test`:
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
const describePg = localTestDatabase ? describe : describe.skip;

const DISPATCH = `m310_dispatch_${process.pid}`;
const IDENTITY = `m310_identity_${process.pid}`;

/** 2026-12-23 12:00 Toshkent — ish vaqti ichida. */
const T0 = new Date('2026-12-23T07:00:00Z');
const PICKUP = { lat: 41.3, lng: 69.25 };
/** ~1 km shimolga (kenglik bo'yicha). */
const north = (km: number) => ({
  lat: PICKUP.lat + km / 111.32,
  lng: PICKUP.lng,
});

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, any>;
  }
  throw new Error('RpcException kutilgan edi');
};

describePg('BE-03 PR-B — takliflar va biriktirish (pg)', () => {
  let admin: DataSource;
  let db: DataSource;
  let db2: DataSource;
  let clock = T0;
  let orderSeq = 1000;

  const profiles = new Map<string, TezkorCourierProfileView>();
  const externals = {
    courierProfile: jest.fn(async (id: string) => {
      const profile = profiles.get(id);
      if (!profile) throw new Error('profil yo‘q');
      return profile;
    }),
    tezkorSettings: jest.fn(async () => ({
      pilot: { hq_couriers_only: false },
    })),
    hqBranchId: jest.fn(async () => '1'),
    orderSnapshots: jest.fn(async (): Promise<CityDispatchSnapshot[]> => []),
  };
  const config = {
    get: (key: string) =>
      key === 'RABBITMQ_GATEWAY_QUEUE' ? 'gateway_queue' : undefined,
  } as unknown as ConfigService;

  const build = (source: DataSource) => {
    const settings = new DispatchSettingsService(source);
    const events = new DispatchEventsService(
      new OutboxService(source.getRepository(OutboxEvent)),
      config,
    );
    const candidates = new DispatchCandidateService(
      externals as unknown as DispatchExternalsService,
      new YandexMatrixClient(),
    );
    const assign = new DispatchAssignService(events);
    const jobs = new DispatchJobService(
      source,
      externals as unknown as DispatchExternalsService,
      settings,
      assign,
      events,
    );
    const tick = new DispatchTickService(
      source,
      settings,
      candidates,
      assign,
      jobs,
      events,
    );
    const offers = new DispatchOfferService(
      source,
      settings,
      candidates,
      assign,
      events,
    );
    const now = () => clock;
    tick.now = now;
    jobs.now = now;
    offers.now = now;
    return { settings, jobs, tick, offers, assign };
  };
  let svc: ReturnType<typeof build>;
  let svc2: ReturnType<typeof build>;

  const q = <T = Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.query<T[]>(sql, params);
  const t = (table: string) => `"${DISPATCH}"."${table}"`;

  /** Soat siljiydi; smenadagi kuryerlar GPS yuborib turadi. */
  const setClock = async (at: Date) => {
    clock = at;
    await q(
      `UPDATE ${t('courier_state')} SET "last_seen_at" = $1 WHERE "shift_id" IS NOT NULL`,
      [at],
    );
  };
  const later = (seconds: number) =>
    setClock(new Date(clock.getTime() + seconds * 1000));

  const profileOf = (
    id: string,
    patch: Partial<TezkorCourierProfileView> = {},
  ): TezkorCourierProfileView => ({
    courier_id: id,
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
    approved_device_id: `dev-${id}`,
    ...patch,
  });

  const addCourier = async (
    id: string,
    km: number,
    patch: Partial<TezkorCourierProfileView> = {},
    state: Record<string, unknown> = {},
  ) => {
    profiles.set(id, profileOf(id, patch));
    const point = north(km);
    await q(
      `INSERT INTO ${t('courier_state')}
         ("courier_id", "work_state", "shift_id", "lat", "lng", "last_seen_at",
          "device_id", "cash_on_hand", "cod_block_reasons")
       VALUES ($1, 'online', $2, $3, $4, $5, $6, $7, $8::text[])`,
      [
        id,
        Number(id) + 9000,
        point.lat,
        point.lng,
        clock,
        `dev-${id}`,
        state.cash_on_hand ?? 0,
        state.cod_block_reasons ?? [],
      ],
    );
  };

  const snapshotOf = (
    orderId: string,
    patch: Partial<CityDispatchSnapshot> = {},
  ): CityDispatchSnapshot => ({
    order_id: orderId,
    market_id: '11',
    city_status: 'searching',
    service_level: 'standard',
    size_class: 'S',
    pickup_point_id: '3',
    pickup_lat: PICKUP.lat,
    pickup_lng: PICKUP.lng,
    pickup_district_id: null,
    dropoff_lat: 41.32,
    dropoff_lng: 69.27,
    dropoff_district_id: '9',
    payment_method: 'prepaid',
    fee_payer: 'market',
    cod_amount: 0,
    declared_value: 100_000,
    is_food: false,
    distance_m: 3_000,
    delivery_fee: 19_000,
    created_at: clock.toISOString(),
    ...patch,
  });

  const newJob = async (patch: Partial<CityDispatchSnapshot> = {}) => {
    orderSeq += 1;
    const id = String(orderSeq);
    const result = await svc.jobs.createFromEvent(snapshotOf(id, patch));
    expect(result.created).toBe(true);
    return id;
  };

  const job = async (id: string) =>
    (
      await q(
        `SELECT *, "excluded_courier_ids"::text[] AS excluded FROM ${t('dispatch_job')} WHERE "order_id" = $1`,
        [id],
      )
    )[0];
  const pendingOffers = (orderId?: string) =>
    q(
      `SELECT "id"::text AS id, "courier_id"::text AS courier_id, "order_id"::text AS order_id, "kind"
         FROM ${t('dispatch_offer')}
        WHERE "status" = 'pending' ${orderId ? 'AND "order_id" = $1' : ''}
        ORDER BY "id"`,
      orderId ? [orderId] : [],
    );
  const state = async (id: string) =>
    (
      await q(
        `SELECT *, "pending_offer_id"::text AS pending FROM ${t('courier_state')} WHERE "courier_id" = $1`,
        [id],
      )
    )[0];
  const outbox = (pattern: string, orderId?: string) =>
    q(
      `SELECT "target", "pattern", "payload" FROM ${t('outbox_events')}
        WHERE "pattern" = $1 ${orderId ? `AND "payload"->>'order_id' = $2` : ''}
        ORDER BY "id"`,
      orderId ? [pattern, orderId] : [pattern],
    );
  const pushes = (event: string, orderId?: string) =>
    q(
      `SELECT "payload" FROM ${t('outbox_events')}
        WHERE "pattern" = 'realtime.notify' AND "payload"->>'event' = $1
          ${orderId ? `AND "payload"->'payload'->>'order_id' = $2` : ''}
        ORDER BY "id"`,
      orderId ? [event, orderId] : [event],
    );
  /** Faqat shu ish qayta ishlansin — boshqalarining muddatini uzoqqa suradi. */
  const focus = async (orderId: string) => {
    await q(
      `UPDATE ${t('dispatch_job')} SET "next_action_at" = '2100-01-01'
        WHERE "order_id" <> $1 AND "status" IN ('searching', 'offered')`,
      [orderId],
    );
    await q(
      `UPDATE ${t('dispatch_job')} SET "next_action_at" = $2 WHERE "order_id" = $1`,
      [orderId, clock],
    );
  };
  const resetWorld = async () => {
    await q(`DELETE FROM ${t('dispatch_offer')}`);
    await q(`DELETE FROM ${t('dispatch_job')}`);
    await q(`DELETE FROM ${t('courier_state')}`);
    await q(`DELETE FROM ${t('outbox_events')}`);
    profiles.clear();
    await setClock(T0);
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    admin = new DataSource({ type: 'postgres', url: uri });
    await admin.initialize();
    await admin.query(`DROP SCHEMA IF EXISTS "${DISPATCH}" CASCADE`);
    await admin.query(`DROP SCHEMA IF EXISTS "${IDENTITY}" CASCADE`);
    const runner = admin.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await new TezkorDispatchCore1716000000309(DISPATCH, IDENTITY).up(runner);
      await new TezkorDispatchOffers1716000000310(DISPATCH).up(runner);
      await new TezkorDispatchJobs1716000000311(DISPATCH).up(runner);
      await runner.commitTransaction();
    } finally {
      await runner.release();
    }
    const source = () =>
      new DataSource({
        type: 'postgres',
        url: uri,
        schema: DISPATCH,
        entities: [...DISPATCH_ENTITIES, OutboxEvent],
        extra: { max: 6 },
      });
    db = source();
    db2 = source();
    await db.initialize();
    await db2.initialize();
    svc = build(db);
    svc2 = build(db2);
  }, 90_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    if (db?.isInitialized) await db.destroy();
    if (db2?.isInitialized) await db2.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${DISPATCH}" CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS "${IDENTITY}" CASCADE`);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    await resetWorld();
    externals.orderSnapshots.mockReset();
    externals.orderSnapshots.mockResolvedValue([]);
  });

  /* ─── ish ochish ─────────────────────────────────────────────────────── */

  it('⭐ ish ochish idempotent: takroriy hodisa, eski hodisa → surat RPC, bekor holat — ochilmaydi, sverka', async () => {
    const snap = snapshotOf('5001', {
      service_level: 'express',
      is_food: true,
      cod_amount: 30_000,
      declared_value: 20_000,
      payment_method: 'cash',
    });
    expect(await svc.jobs.createFromEvent(snap)).toEqual({
      created: true,
      order_id: '5001',
    });
    expect(await svc.jobs.createFromEvent(snap)).toEqual({
      created: false,
      order_id: '5001',
      reason: 'exists',
    });
    const row = await job('5001');
    expect(row).toMatchObject({
      status: 'searching',
      priority: 1,
      requires_thermo: true,
      radius_m: 3000,
      payment_method: 'cash',
    });
    expect(Number(row.max_cash_exposure)).toBe(30_000);
    expect(new Date(row.escalate_at).getTime() - T0.getTime()).toBe(5 * 60_000);

    // Eski hodisa (faqat order_id) → RPC'dan surat; bekor qilingan — ochilmaydi.
    externals.orderSnapshots.mockResolvedValueOnce([snapshotOf('5002')]);
    expect(await svc.jobs.createFromEvent({ order_id: '5002' })).toMatchObject({
      created: true,
    });
    expect(externals.orderSnapshots).toHaveBeenCalledWith({
      order_ids: ['5002'],
    });
    externals.orderSnapshots.mockResolvedValueOnce([
      snapshotOf('5003', { city_status: 'cancelled' }),
    ]);
    expect(await svc.jobs.createFromEvent({ order_id: '5003' })).toMatchObject({
      created: false,
      reason: 'not_searching',
    });

    // Sverka: yo'qolgan hodisa (5004) ochiladi, mavjudlari o'zgarmaydi;
    // buyurtmasi bekor qilingan faol ish (5002) yopiladi.
    await q(`UPDATE ${t('dispatch_job')} SET "updated_at" = $1`, [
      new Date(T0.getTime() - 60_000),
    ]);
    externals.orderSnapshots.mockImplementation(async (payload?: any) =>
      payload?.order_ids
        ? (payload.order_ids as string[]).map((id) =>
            snapshotOf(id, {
              city_status: id === '5002' ? 'cancelled' : 'searching',
            }),
          )
        : [snapshotOf('5001'), snapshotOf('5004')],
    );
    expect(await svc.jobs.reconcile()).toEqual({
      created: 1,
      cancelled: 1,
      adopted: 0,
    });
    expect((await job('5004')).status).toBe('searching');
    expect((await job('5002')).status).toBe('cancelled');
    const [{ n }] = await q(
      `SELECT count(*)::int AS n FROM ${t('dispatch_job')}`,
    );
    expect(n).toBe(3);
  });

  /* ─── J-01 ───────────────────────────────────────────────────────────── */

  it('⭐ J-01: eng yaqin kuryerga taklif (push, daromad surati); muddat o‘tdi → keyingi nomzod, birinchisi qayta olmaydi', async () => {
    await addCourier('701', 2);
    await addCourier('702', 1);
    await addCourier('703', 20); // radiusdan juda uzoq
    const id = await newJob();

    expect(await svc.tick.processNext(await svc.settings.current())).toEqual({
      order_id: id,
      outcome: 'offered',
    });
    let [offer] = await pendingOffers(id);
    expect(offer).toMatchObject({ courier_id: '702', kind: 'auto' });
    expect((await state('702')).pending).toBe(offer.id);
    const row = await job(id);
    expect(row).toMatchObject({
      status: 'offered',
      attempt: 1,
      radius_attempts: 1,
    });
    expect(new Date(row.next_action_at).getTime()).toBe(T0.getTime() + 30_000);
    const [push] = await pushes(RT.offerNew, id);
    expect(push.payload).toMatchObject({
      event: RT.offerNew,
      targets: [{ user_id: '702' }],
      payload: { offer_id: offer.id, order_id: id, kind: 'auto' },
    });
    const view: any = await svc.offers.current({ courier_id: '702' });
    expect(view.data.offer).toMatchObject({
      offer_id: offer.id,
      seconds_left: 30,
      dropoff: { district_id: '9' },
      earning: { status: 'tariff_pending', route_distance_m: 3000 },
    });
    expect(view.data.offer.dropoff.lat).toBeUndefined();

    // Muddat ichida — hech narsa o'zgarmaydi.
    await later(10);
    expect(await svc.tick.processNext(await svc.settings.current())).toBeNull();

    // Muddat o'tdi → `expired`, push, keyingi nomzod (701).
    await later(21);
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      outcome: 'offered',
    });
    [offer] = await pendingOffers(id);
    expect(offer.courier_id).toBe('701');
    expect(await state('702')).toMatchObject({
      pending: null,
      consecutive_unanswered: 1,
    });
    expect(await pushes(RT.offerWithdrawn, id)).toHaveLength(1);

    // 701 ham javob bermadi → 702 qayta olmaydi, 703 radiusdan tashqarida.
    await later(31);
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      outcome: 'no_candidates',
    });
    expect(await pendingOffers(id)).toHaveLength(0);
    expect(await job(id)).toMatchObject({
      status: 'searching',
      radius_m: 8000,
    });
  });

  it('⭐ radius: nomzod yo‘q — darhol 5 km; 3 urinishdan keyin keyingi bosqich', async () => {
    await addCourier('711', 4);
    const far = await newJob();
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      order_id: far,
      outcome: 'offered',
    });
    expect(await job(far)).toMatchObject({
      radius_m: 5000,
      radius_attempts: 1,
    });

    await resetWorld();
    for (const id of ['721', '722', '723', '724'])
      await addCourier(id, 1 + Number(id.slice(2)) / 10);
    const near = await newJob();
    const settings = await svc.settings.current();
    const radii: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      expect(await svc.tick.processNext(settings)).toMatchObject({
        outcome: 'offered',
      });
      radii.push((await job(near)).radius_m);
      await later(31);
    }
    expect(radii).toEqual([3000, 3000, 3000, 5000]);
  });

  it('⭐ T-03: chegarada eskalatsiya (bir marta), radius 8 km, order-service buyrug‘i, qidiruv davom etadi', async () => {
    await addCourier('731', 1);
    const id = await newJob({ service_level: 'express' });
    await setClock(new Date(T0.getTime() + 5 * 60_000));
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      outcome: 'offered',
    });
    const row = await job(id);
    expect(new Date(row.escalated_at)).toEqual(clock);
    expect(row.radius_m).toBe(8000);
    const commands = await outbox(TEZKOR_CITY_ORDER_CMD.escalate, id);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ target: 'ORDER' });
    expect(commands[0].payload).toMatchObject({
      order_id: id,
      reason_code: 'courier_not_found',
    });
    expect(await pushes(RT.jobEscalated, id)).toHaveLength(1);
    expect(await pendingOffers(id)).toHaveLength(1);

    await later(31);
    await svc.tick.processNext(await svc.settings.current());
    expect(await outbox(TEZKOR_CITY_ORDER_CMD.escalate, id)).toHaveLength(1);
  });

  it('⭐ shtat kuryeri: taklifsiz biriktirish, «Ko‘rdim» muddati; ack idempotent; T-05 — qidiruvga, qayta taklif yo‘q', async () => {
    await addCourier('741', 1, { employment_type: 'staff' });
    await addCourier('742', 2);
    const id = await newJob();
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      outcome: 'assigned',
    });
    const row = await job(id);
    expect(row).toMatchObject({ status: 'assigned', assigned_by: 'auto' });
    expect(String(row.assigned_courier_id)).toBe('741');
    expect(new Date(row.assignment_ack_due_at).getTime()).toBe(
      T0.getTime() + 60_000,
    );
    expect(await state('741')).toMatchObject({
      work_state: 'on_order',
      active_city_orders: 1,
    });
    const [assign] = await outbox(TEZKOR_CITY_ORDER_CMD.assign, id);
    expect(assign.payload).toMatchObject({
      courier_id: '741',
      offer_id: null,
      assigned_by: 'auto',
      actor: { id: null, role: 'system' },
    });
    expect(await pushes(RT.orderAssigned, id)).toHaveLength(1);
    const current: any = await svc.offers.current({ courier_id: '741' });
    expect(current.data).toMatchObject({
      offer: null,
      assignments: [{ order_id: id, acked_at: null }],
    });

    const ack: any = await svc.offers.ack({ courier_id: '741', id });
    await later(5);
    const again: any = await svc.offers.ack({ courier_id: '741', id });
    expect(again.data.acked_at).toBe(ack.data.acked_at);
    expect(await outbox(TEZKOR_CITY_ORDER_CMD.assignmentAck, id)).toHaveLength(
      1,
    );
    expect(
      (await errorOf(svc.offers.ack({ courier_id: '742', id }))).code,
    ).toBe(CODES.ORDER_NOT_ASSIGNED);

    // T-05: sabab majburiy.
    expect(
      (await errorOf(svc.offers.decline({ courier_id: '741', id, reason: '' })))
        .field,
    ).toBe('reason');
    await svc.offers.decline({
      courier_id: '741',
      id,
      reason: 'transport_broken',
    });
    const after = await job(id);
    expect(after).toMatchObject({
      status: 'searching',
      assigned_courier_id: null,
    });
    expect(after.excluded).toEqual(['741']);
    expect(await state('741')).toMatchObject({
      work_state: 'online',
      active_city_orders: 0,
    });
    const [unassign] = await outbox(TEZKOR_CITY_ORDER_CMD.unassign, id);
    expect(unassign.payload).toMatchObject({
      courier_id: '741',
      reason_code: 'transport_broken',
      actor: { id: '741', role: 'courier' },
    });
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      outcome: 'offered',
    });
    expect((await pendingOffers(id))[0].courier_id).toBe('742');
  });

  it('⭐ qabul (T-04): kuryer band, order-service buyrug‘i; takror — o‘sha javob; rad etish → keyingi tur', async () => {
    await addCourier('751', 1);
    await addCourier('752', 2);
    const id = await newJob({ payment_method: 'cash', cod_amount: 50_000 });
    await svc.tick.processNext(await svc.settings.current());
    const [offer] = await pendingOffers(id);

    // Rad etish: 751 chiqadi, ish qidiruvga, darhol keyingi nomzod.
    const rejected: any = await svc.offers.reject({
      courier_id: '751',
      id: offer.id,
      reason: 'far',
    });
    expect(rejected.data).toMatchObject({
      status: 'rejected',
      reject_reason: 'far',
    });
    expect((await state('751')).pending).toBeNull();
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({ outcome: 'offered' });
    const [second] = await pendingOffers(id);
    expect(second.courier_id).toBe('752');

    const accepted: any = await svc.offers.accept({
      courier_id: '752',
      id: second.id,
    });
    expect(accepted.data).toMatchObject({ order_id: id, status: 'accepted' });
    const replay: any = await svc.offers.accept({
      courier_id: '752',
      id: second.id,
    });
    expect(replay.data.status).toBe('accepted');
    expect(await state('752')).toMatchObject({
      work_state: 'on_order',
      active_city_orders: 1,
      pending: null,
    });
    expect(await job(id)).toMatchObject({
      status: 'assigned',
      assigned_by: 'auto',
    });
    const commands = await outbox(TEZKOR_CITY_ORDER_CMD.assign, id);
    expect(commands).toHaveLength(1);
    expect(commands[0].payload).toMatchObject({
      courier_id: '752',
      offer_id: second.id,
      actor: { id: '752', role: 'courier' },
    });
    // Boshqa kuryer — 404.
    expect(
      (await errorOf(svc.offers.accept({ courier_id: '751', id: second.id })))
        .code,
    ).toBe(CODES.OFFER_NOT_FOUND);
  });

  /* ─── poygalar ───────────────────────────────────────────────────────── */

  it('⭐ poyga: ikki kuryer bir vaqtda — faqat amaldagi taklif egasi yutadi; o‘sha taklif ikki marta — bitta biriktirish', async () => {
    await addCourier('761', 1);
    await addCourier('762', 2);
    const id = await newJob();
    await svc.tick.processNext(await svc.settings.current());
    const [stale] = await pendingOffers(id);
    expect(stale.courier_id).toBe('761');
    // Dispetcher 762 ga qayta berdi — 761 taklifi olib qo'yiladi.
    await svc.offers.assignManual({
      id,
      courier_id: '762',
      requester: { id: '90', roles: ['dispatcher'] },
    });
    const [fresh] = await pendingOffers(id);
    expect(fresh).toMatchObject({ courier_id: '762', kind: 'dispatcher' });

    const results = await Promise.allSettled([
      svc.offers.accept({ courier_id: '761', id: stale.id }),
      svc2.offers.accept({ courier_id: '762', id: fresh.id }),
      svc2.offers.accept({ courier_id: '762', id: fresh.id }),
    ]);
    expect(results[0].status).toBe('rejected');
    expect(
      ((results[0] as PromiseRejectedResult).reason as RpcException).getError(),
    ).toMatchObject({ code: CODES.OFFER_EXPIRED });
    expect(results[1].status).toBe('fulfilled');
    expect(results[2].status).toBe('fulfilled');
    expect(await job(id)).toMatchObject({
      status: 'assigned',
      assigned_by: 'dispatcher',
    });
    expect(String((await job(id)).assigned_courier_id)).toBe('762');
    expect(await state('762')).toMatchObject({ active_city_orders: 1 });
    expect(await state('761')).toMatchObject({
      active_city_orders: 0,
      pending: null,
    });
    expect(await outbox(TEZKOR_CITY_ORDER_CMD.assign, id)).toHaveLength(1);
    // Kechikkan 761 — endi boshqa kuryer olgan.
    expect(
      (await errorOf(svc.offers.accept({ courier_id: '761', id: stale.id })))
        .code,
    ).toBe(CODES.OFFER_ALREADY_TAKEN);
  });

  it('⭐ poyga: muddatdan keyin qabul — OFFER_EXPIRED; bekor qilingandan keyin — JOB_NOT_SEARCHING', async () => {
    await addCourier('771', 1);
    const id = await newJob();
    await svc.tick.processNext(await svc.settings.current());
    const [offer] = await pendingOffers(id);
    await later(30);
    expect(
      (await errorOf(svc.offers.accept({ courier_id: '771', id: offer.id })))
        .code,
    ).toBe(CODES.OFFER_EXPIRED);
    expect(await state('771')).toMatchObject({ active_city_orders: 0 });
    // J-01 muddati o'tgan taklifni yopadi — kuryer yana bo'sh.
    expect(
      await svc.tick.processNext(await svc.settings.current()),
    ).toMatchObject({
      order_id: id,
      outcome: 'no_candidates',
    });
    expect((await state('771')).pending).toBeNull();

    const id2 = await newJob();
    await focus(id2);
    await svc.tick.processNext(await svc.settings.current());
    const [offer2] = await pendingOffers(id2);
    expect(offer2.courier_id).toBe('771');
    await svc.jobs.cancelFromEvent({ order_id: id2 });
    expect(await pushes(RT.offerWithdrawn, id2)).toHaveLength(1);
    expect((await state('771')).pending).toBeNull();
    const error = await errorOf(
      svc.offers.accept({ courier_id: '771', id: offer2.id }),
    );
    expect(error).toMatchObject({
      code: CODES.JOB_NOT_SEARCHING,
      status: 'cancelled',
    });
  });

  it('⭐ poyga: qabul ↔ bekor parallel — oxirida ish bekor, kuryer bo‘sh', async () => {
    for (let round = 0; round < 3; round += 1) {
      await resetWorld();
      await addCourier('781', 1);
      const id = await newJob();
      await svc.tick.processNext(await svc.settings.current());
      const [offer] = await pendingOffers(id);
      await Promise.allSettled([
        svc.offers.accept({ courier_id: '781', id: offer.id }),
        svc2.jobs.cancelFromEvent({ order_id: id }),
      ]);
      expect(await job(id)).toMatchObject({ status: 'cancelled' });
      expect(await state('781')).toMatchObject({
        active_city_orders: 0,
        work_state: 'online',
        pending: null,
      });
    }
  });

  it('⭐ ikki J-01 ishchisi (SKIP LOCKED): kuryerga ikki taklif yo‘q, ishga bittadan ortiq yo‘q', async () => {
    for (const id of ['791', '792', '793'])
      await addCourier(id, 1 + Number(id.slice(2)) / 10);
    const jobs: string[] = [];
    for (let i = 0; i < 6; i += 1) jobs.push(await newJob());
    await Promise.all([svc.tick.tick(), svc2.tick.tick(), svc.tick.tick()]);
    const pending = await pendingOffers();
    expect(pending).toHaveLength(3);
    expect(new Set(pending.map((row) => row.courier_id)).size).toBe(3);
    expect(new Set(pending.map((row) => row.order_id)).size).toBe(3);
    for (const id of ['791', '792', '793']) {
      const own = pending.find((row) => row.courier_id === id)!;
      expect((await state(id)).pending).toBe(own.id);
    }
    const searching = await q(
      `SELECT count(*)::int AS n FROM ${t('dispatch_job')} WHERE "status" = 'searching'`,
    );
    expect(searching[0].n).toBe(3);
  });

  it('⭐ shartli UPDATE’lar: kuryer bandligi va ochiq taklif ikkinchi marta olinmaydi', async () => {
    await addCourier('821', 1);
    const id = await newJob();
    const id2 = await newJob();
    await db.transaction(async (manager) => {
      const tables = dispatchTables(manager);
      const occupy = () =>
        occupyCourier(manager, tables, {
          courierId: '821',
          maxActive: 1,
          now: clock,
        });
      expect(await occupy()).toBe(true);
      expect(await occupy()).toBe(false);
      await manager.query(
        `UPDATE ${tables.state} SET "active_city_orders" = 0, "work_state" = 'online' WHERE "courier_id" = '821'`,
      );
      const offer = async (orderId: string) => {
        const job = (await lockJob(manager, tables, orderId))!;
        return svc.assign.createOffer(manager, tables, job, {
          courierId: '821',
          kind: 'auto',
          ttlSeconds: 30,
          now: clock,
          score: null,
          earning: buildDispatchEarningSnapshot({
            job: {
              ...snapshotOf(orderId),
              requires_thermo: false,
              max_cash_exposure: 0,
              excluded_courier_ids: [],
            } as never,
            pickupDistanceM: 1000,
          }),
          createdBy: null,
        });
      };
      expect(await offer(id)).not.toBeNull();
      expect(await offer(id2)).toBeNull();
    });
    expect(await pendingOffers()).toHaveLength(1);
    expect((await job(id2)).status).toBe('searching');
  });

  it('⭐ poyga: ikki dispetcher bir shtat kuryerini ikki buyurtmaga — faqat bittasi', async () => {
    await addCourier('831', 1, { employment_type: 'staff' });
    const a = await newJob();
    const b = await newJob();
    const dispatcher = { id: '90', roles: ['dispatcher'] };
    const results = await Promise.allSettled([
      svc.offers.assignManual({
        id: a,
        courier_id: '831',
        requester: dispatcher,
      }),
      svc2.offers.assignManual({
        id: b,
        courier_id: '831',
        requester: dispatcher,
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult;
    expect((failed.reason as RpcException).getError()).toMatchObject({
      code: CODES.COURIER_NOT_ELIGIBLE,
      reasons: ['busy'],
    });
    expect(await state('831')).toMatchObject({ active_city_orders: 1 });
    expect(await outbox(TEZKOR_CITY_ORDER_CMD.assign)).toHaveLength(1);
  });

  /* ─── dispetcher va COD bloki ────────────────────────────────────────── */

  it('⭐ qo‘lda biriktirish: COD bloki va transport — hech kim; naqd limiti — faqat katta dispetcher (sabab, ≤ 20%); shtat — darhol', async () => {
    await addCourier('801', 9, {}, { cod_block_reasons: ['deposit_deficit'] });
    await addCourier('802', 9, { cash_limit: 100_000 });
    await addCourier('803', 9, {
      employment_type: 'staff',
      staff_liability_contract: true,
    });
    await addCourier('804', 9, { transport: 'foot' });
    const id = await newJob({
      payment_method: 'cash',
      cod_amount: 110_000,
      declared_value: 110_000,
      size_class: 'M',
    });
    const dispatcher = { id: '90', roles: ['dispatcher'] };
    const senior = { id: '91', roles: ['senior_dispatcher'] };

    expect(
      await errorOf(
        svc.offers.assignManual({
          id,
          courier_id: '801',
          requester: { id: '92', roles: ['superadmin'] },
          cash_override_reason: 'shoshilinch',
        }),
      ),
    ).toMatchObject({ statusCode: 409, code: CODES.COD_BLOCKED });
    expect(
      await errorOf(
        svc.offers.assignManual({ id, courier_id: '804', requester: senior }),
      ),
    ).toMatchObject({
      statusCode: 409,
      code: CODES.TRANSPORT_SIZE_MISMATCH,
      transport: 'foot',
      size_class: 'M',
    });
    expect(
      await errorOf(
        svc.offers.assignManual({
          id,
          courier_id: '802',
          requester: dispatcher,
        }),
      ),
    ).toMatchObject({
      statusCode: 409,
      code: CODES.CASH_LIMIT_EXCEEDED,
      cash_limit: 100_000,
    });
    expect(
      await errorOf(
        svc.offers.assignManual({
          id,
          courier_id: '802',
          requester: dispatcher,
          cash_override_reason: 'kassaga ketyapti',
        }),
      ),
    ).toMatchObject({ statusCode: 403, code: CODES.CASH_OVERRIDE_FORBIDDEN });

    // 110 000 ≤ 100 000 × 1,2 — katta dispetcher, sabab bilan; radius (9 km) chetlab o'tiladi.
    const offered: any = await svc.offers.assignManual({
      id,
      courier_id: '802',
      requester: senior,
      cash_override_reason: 'kassaga ketyapti',
    });
    expect(offered.data).toMatchObject({
      outcome: 'offered',
      status: 'offered',
    });
    expect(offered.data.cash_override).toMatchObject({
      by: '91',
      reason: 'kassaga ketyapti',
    });
    expect(offered.data.offers[0]).toMatchObject({
      courier_id: '802',
      kind: 'dispatcher',
      created_by: '91',
    });

    // Shtat kuryeriga — darhol (802 taklifi olib qo'yiladi).
    const assigned: any = await svc.offers.assignManual({
      id,
      courier_id: '803',
      requester: dispatcher,
    });
    expect(assigned.data).toMatchObject({
      outcome: 'assigned',
      status: 'assigned',
      assigned_by: 'dispatcher',
    });
    expect((await state('802')).pending).toBeNull();
    const [cmd] = await outbox(TEZKOR_CITY_ORDER_CMD.assign, id);
    expect(cmd.payload).toMatchObject({
      courier_id: '803',
      actor: { id: '90', role: 'dispatcher' },
    });
    expect(
      await errorOf(
        svc.offers.assignManual({ id, courier_id: '802', requester: senior }),
      ),
    ).toMatchObject({
      statusCode: 409,
      code: CODES.JOB_NOT_SEARCHING,
      status: 'assigned',
    });

    const list: any = await svc.offers.list({ status: 'assigned' });
    expect(list.data.meta.total).toBe(1);
    expect(list.data.items[0]).toMatchObject({ order_id: id, offers_count: 1 });
  });

  it('⭐ COD bloki hodisasi: to‘liq to‘plam / bitta sabab; naqd buyurtma bloklanganga taklif qilinmaydi', async () => {
    await addCourier('811', 1);
    await addCourier('812', 2);
    const res: any = await svc.offers.codBlockChanged({
      courier_id: '811',
      reason: 'deposit_deficit',
      blocked: true,
    });
    expect(res.data.cod_block_reasons).toEqual(['deposit_deficit']);
    expect(
      (
        await errorOf(
          svc.offers.codBlockChanged({ courier_id: '811', reasons: ['nope'] }),
        )
      ).field,
    ).toBe('reasons');

    const id = await newJob({ payment_method: 'cash', cod_amount: 40_000 });
    await svc.tick.processNext(await svc.settings.current());
    expect((await pendingOffers(id))[0].courier_id).toBe('812');

    await svc.offers.codBlockChanged({ courier_id: '811', reasons: [] });
    expect((await state('811')).cod_block_reasons).toEqual([]);
  });
});
