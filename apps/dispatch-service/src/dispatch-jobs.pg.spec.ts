/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call -- spec mock'lari va xom SQL qatorlari */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import {
  OutboxEvent,
  OutboxService,
  TEZKOR_CITY_ORDER_CMD,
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
import { DispatchBackgroundService } from './jobs/dispatch-background.service';
import { DispatchRuntimeService } from './jobs/dispatch-runtime.service';
import { DispatchSystemService } from './jobs/dispatch-system.service';
import { DispatchAssignService } from './offers/dispatch-assign.service';
import { DispatchCandidateService } from './offers/dispatch-candidate.service';
import { DispatchEventsService } from './offers/dispatch-events.service';
import { DispatchJobService } from './offers/dispatch-job.service';
import { DispatchOfferService } from './offers/dispatch-offer.service';
import { YandexMatrixClient } from './offers/yandex-matrix.client';

/**
 * Elchi Tezkor BE-03 PR-C — fon ishlari HAQIQIY Postgres'da (migratsiyalar
 * 309 + 310 + 311, o'z per-pid sxemalari), soat almashtiriladi:
 *  • J-06: «Ko'rdim» muddati o'tgan biriktirish — bir marta eskalatsiya;
 *  • J-07: N ta javobsiz → avtomatik tanaffus (taklif `courier_unavailable`
 *    bilan olinadi), muddat tugashi;
 *  • J-08: 21:00 — bo'sh kuryerlar smenasi yopiladi, E-18 bir marta;
 *  • J-02: bo'sh — offline; band — ogohlantirish → eskalatsiya (tovar
 *    olinmagan buyurtma qidiruvga), GPS qaytdi — tiklash;
 *  • bitta ishchi (advisory qulf), qo'lda rejim (DP-09) va order tomonidagi
 *    qo'lda biriktirishni qabul qilish; dispetcher T-05.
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

const DISPATCH = `m311_dispatch_${process.pid}`;
const IDENTITY = `m311_identity_${process.pid}`;

/** 2026-12-23 12:00 Toshkent — ish vaqti ichida. */
const T0 = new Date('2026-12-23T07:00:00Z');
const PICKUP = { lat: 41.3, lng: 69.25 };
const MIN = 60_000;

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, any>;
  }
  throw new Error('RpcException kutilgan edi');
};

describePg('BE-03 PR-C — fon ishlari va qo‘lda rejim (pg)', () => {
  let admin: DataSource;
  let db: DataSource;
  let db2: DataSource;
  let clock = T0;
  let orderSeq = 7000;

  const externals = {
    courierProfile: jest.fn(
      async (id: string): Promise<TezkorCourierProfileView> => ({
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
      }),
    ),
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
    const ext = externals as unknown as DispatchExternalsService;
    const assign = new DispatchAssignService(events);
    const runtime = new DispatchRuntimeService(source, settings, config);
    const jobs = new DispatchJobService(
      source,
      ext,
      settings,
      assign,
      events,
      runtime,
    );
    const offers = new DispatchOfferService(
      source,
      settings,
      new DispatchCandidateService(ext, new YandexMatrixClient()),
      assign,
      events,
      ext,
    );
    const background = new DispatchBackgroundService(
      source,
      settings,
      ext,
      events,
      runtime,
    );
    const system = new DispatchSystemService(source, runtime, jobs, events);
    const now = () => clock;
    runtime.now = now;
    jobs.now = now;
    offers.now = now;
    background.now = now;
    system.now = now;
    return { settings, runtime, jobs, offers, background, system };
  };
  let svc: ReturnType<typeof build>;
  let svc2: ReturnType<typeof build>;

  const q = <T = Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.query<T[]>(sql, params);
  const t = (table: string) => `"${DISPATCH}"."${table}"`;
  const at = (ms: number) => new Date(T0.getTime() + ms);

  /** Smenadagi kuryer (`courier_shift` + `courier_state`). */
  const addCourier = async (
    id: string,
    state: Record<string, unknown> = {},
  ) => {
    const [shift] = await q<{ id: string }>(
      `INSERT INTO ${t('courier_shift')} ("courier_id", "started_at", "device_id")
       VALUES ($1, $2, $3) RETURNING "id"::text AS id`,
      [id, new Date(T0.getTime() - 60 * MIN), `dev-${id}`],
    );
    const workState = (state.work_state as string) ?? 'online';
    await q(
      `INSERT INTO ${t('courier_state')}
         ("courier_id", "work_state", "shift_id", "lat", "lng", "last_seen_at",
          "device_id", "cash_on_hand", "active_city_orders",
          "consecutive_unanswered", "break_ends_at", "state_changed_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        workState,
        shift.id,
        PICKUP.lat,
        PICKUP.lng,
        state.last_seen_at ?? clock,
        `dev-${id}`,
        state.cash_on_hand ?? 0,
        state.active_city_orders ?? 0,
        state.consecutive_unanswered ?? 0,
        state.break_ends_at ?? null,
        new Date(T0.getTime() - 60 * MIN),
      ],
    );
    if (workState === 'break') {
      await q(
        `INSERT INTO ${t('courier_shift_break')}
           ("shift_id", "courier_id", "kind", "started_at", "planned_end_at")
         VALUES ($1, $2, 'manual', $3, $4)`,
        [shift.id, id, new Date(clock.getTime() - MIN), state.break_ends_at],
      );
    }
    return shift.id;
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

  /** Ishni kuryerga biriktirilgan qiladi (kuryer `on_order`). */
  const assignJob = async (
    orderId: string,
    courierId: string,
    patch: { ackDueAt?: Date | null; assignedBy?: string } = {},
  ) => {
    await q(
      `UPDATE ${t('dispatch_job')} SET "status" = 'assigned',
          "assigned_courier_id" = $2, "assigned_at" = $3,
          "assigned_by" = $4, "assignment_ack_due_at" = $5,
          "next_action_at" = NULL
        WHERE "order_id" = $1`,
      [
        orderId,
        courierId,
        clock,
        patch.assignedBy ?? 'auto',
        patch.ackDueAt ?? null,
      ],
    );
    await q(
      `UPDATE ${t('courier_state')} SET "work_state" = 'on_order',
          "active_city_orders" = "active_city_orders" + 1
        WHERE "courier_id" = $1`,
      [courierId],
    );
  };

  const job = async (id: string) =>
    (
      await q(
        `SELECT *, "excluded_courier_ids"::text[] AS excluded FROM ${t('dispatch_job')} WHERE "order_id" = $1`,
        [id],
      )
    )[0];
  const state = async (id: string) =>
    (
      await q(
        `SELECT *, "shift_id"::text AS shift, "pending_offer_id"::text AS pending
           FROM ${t('courier_state')} WHERE "courier_id" = $1`,
        [id],
      )
    )[0];
  const shiftRow = async (shiftId: string) =>
    (
      await q(`SELECT * FROM ${t('courier_shift')} WHERE "id" = $1`, [shiftId])
    )[0];
  const outbox = (pattern: string, orderId?: string) =>
    q(
      `SELECT "target", "pattern", "payload" FROM ${t('outbox_events')}
        WHERE "pattern" = $1 ${orderId ? `AND "payload"->>'order_id' = $2` : ''}
        ORDER BY "id"`,
      orderId ? [pattern, orderId] : [pattern],
    );
  const pushes = (event: string) =>
    q<{ payload: any }>(
      `SELECT "payload" FROM ${t('outbox_events')}
        WHERE "pattern" = 'realtime.notify' AND "payload"->>'event' = $1
        ORDER BY "id"`,
      [event],
    ).then((rows) => rows.map((row) => row.payload));

  const resetWorld = async () => {
    await q(`DELETE FROM ${t('dispatch_offer')}`);
    await q(`DELETE FROM ${t('dispatch_job')}`);
    await q(`DELETE FROM ${t('courier_state')}`);
    await q(`DELETE FROM ${t('courier_shift_break')}`);
    await q(`DELETE FROM ${t('courier_shift')}`);
    await q(`DELETE FROM ${t('outbox_events')}`);
    await q(`DELETE FROM ${t('dispatch_runtime')}`);
    clock = T0;
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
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
    externals.tezkorSettings.mockClear();
  });

  /* ─── J-06 ───────────────────────────────────────────────────────────── */

  it('⭐ J-06: «Ko‘rdim» muddati o‘tdi — dispetcherlarga bir marta; bosilgan / muddati kelmagan — yo‘q', async () => {
    await addCourier('401');
    await addCourier('402');
    await addCourier('403');
    const late = await newJob();
    const acked = await newJob();
    const early = await newJob();
    await assignJob(late, '401', { ackDueAt: at(2 * MIN) });
    await assignJob(acked, '402', { ackDueAt: at(2 * MIN) });
    await q(
      `UPDATE ${t('dispatch_job')} SET "assignment_ack_at" = $2 WHERE "order_id" = $1`,
      [acked, at(MIN)],
    );
    await assignJob(early, '403', { ackDueAt: at(10 * MIN) });

    clock = at(MIN);
    expect(await svc.background.ackOverdue()).toEqual({ escalated: 0 });

    clock = at(3 * MIN);
    expect(await svc.background.ackOverdue()).toEqual({ escalated: 1 });
    expect((await job(late)).ack_escalated_at).toEqual(clock);
    expect((await job(acked)).ack_escalated_at).toBeNull();
    const pushed = await pushes(RT.jobAckOverdue);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].targets).toEqual(
      expect.arrayContaining([{ role: 'dispatcher' }]),
    );
    expect(pushed[0].payload).toMatchObject({
      order_id: late,
      courier_id: '401',
      overdue_seconds: 60,
    });

    // Idempotent: qayta yurish — yangi push yo'q.
    clock = at(4 * MIN);
    expect(await svc.background.ackOverdue()).toEqual({ escalated: 0 });
    expect(await pushes(RT.jobAckOverdue)).toHaveLength(1);

    // Dispetcher ro'yxati: `ack_overdue` filtri.
    const list = await svc.offers.list({ ack_overdue: true });
    expect(list.data.items.map((item: any) => item.order_id)).toEqual([late]);
  });

  /* ─── J-07 ───────────────────────────────────────────────────────────── */

  it('⭐ J-07: N javobsiz → tanaffus (taklif `courier_unavailable`), hisoblagich 0; muddat → online', async () => {
    await addCourier('411', { consecutive_unanswered: 3 });
    await addCourier('412', { consecutive_unanswered: 2 });
    const orderId = await newJob();
    const [offer] = await q<{ id: string }>(
      `INSERT INTO ${t('dispatch_offer')} ("order_id", "courier_id", "sent_at", "expires_at")
       VALUES ($1, '411', $2, $3) RETURNING "id"::text AS id`,
      [orderId, clock, at(MIN)],
    );
    await q(
      `UPDATE ${t('dispatch_job')} SET "status" = 'offered' WHERE "order_id" = $1`,
      [orderId],
    );
    await q(
      `UPDATE ${t('courier_state')} SET "pending_offer_id" = $1 WHERE "courier_id" = '411'`,
      [offer.id],
    );

    expect(await svc.background.autoBreak()).toEqual({ started: 1, ended: 0 });
    const s = await state('411');
    expect(s).toMatchObject({
      work_state: 'break',
      consecutive_unanswered: 0,
      pending: null,
    });
    expect(new Date(s.break_ends_at).getTime() - clock.getTime()).toBe(
      15 * MIN,
    );
    expect((await state('412')).work_state).toBe('online');
    const [breakRow] = await q(
      `SELECT * FROM ${t('courier_shift_break')} WHERE "courier_id" = '411'`,
    );
    expect(breakRow).toMatchObject({ kind: 'auto_unanswered', ended_at: null });
    const [offerRow] = await q(
      `SELECT "status" FROM ${t('dispatch_offer')} WHERE "id" = $1`,
      [offer.id],
    );
    expect(offerRow.status).toBe('cancelled');
    expect((await pushes(RT.offerWithdrawn))[0].payload).toMatchObject({
      offer_id: offer.id,
      order_id: orderId,
      reason: 'courier_unavailable',
    });
    expect((await pushes(RT.courierState))[0]).toMatchObject({
      targets: [{ user_id: '411' }],
      payload: {
        work_state: 'break',
        reason: 'auto_unanswered',
        unanswered: 3,
      },
    });

    // Takroriy yurish — hech narsa.
    expect(await svc.background.autoBreak()).toEqual({ started: 0, ended: 0 });

    clock = at(15 * MIN);
    expect(await svc.background.autoBreak()).toEqual({ started: 0, ended: 1 });
    expect(await state('411')).toMatchObject({
      work_state: 'online',
      break_ends_at: null,
    });
    const [closed] = await q(
      `SELECT * FROM ${t('courier_shift_break')} WHERE "courier_id" = '411'`,
    );
    expect(closed.end_reason).toBe('auto_timeout');
    expect((await pushes(RT.courierState)).at(-1).payload).toMatchObject({
      work_state: 'online',
      reason: 'break_timeout',
    });
  });

  /* ─── J-08 ───────────────────────────────────────────────────────────── */

  it('⭐ J-08: 21:00 — bo‘sh kuryerlar smenasi yopiladi, buyurtmalilar qoladi; E-18 bir marta', async () => {
    const freeShift = await addCourier('421');
    const breakShift = await addCourier('422', {
      work_state: 'break',
      break_ends_at: at(20 * MIN),
    });
    await addCourier('423');
    const searching = await newJob();
    const assigned = await newJob();
    await assignJob(assigned, '423');

    // 20:59 — hali emas.
    clock = new Date('2026-12-23T15:59:00Z');
    expect(await svc.background.dayEnd()).toEqual({
      due: false,
      date: '2026-12-23',
      closed: 0,
      report_created: false,
    });

    clock = new Date('2026-12-23T16:00:30Z');
    expect(await svc.background.dayEnd()).toEqual({
      due: true,
      date: '2026-12-23',
      closed: 2,
      report_created: true,
    });
    for (const [id, shiftId] of [
      ['421', freeShift],
      ['422', breakShift],
    ]) {
      expect(await state(id)).toMatchObject({
        work_state: 'offline',
        shift: null,
      });
      expect(await shiftRow(shiftId)).toMatchObject({
        end_reason: 'auto_day_end',
        ended_by: null,
      });
    }
    const [brk] = await q(
      `SELECT * FROM ${t('courier_shift_break')} WHERE "courier_id" = '422'`,
    );
    expect(brk.end_reason).toBe('shift_end');
    expect((await state('423')).work_state).toBe('on_order');

    const report = await svc.system.dayEndGet({ date: '2026-12-23' });
    expect(report.data).toMatchObject({ date: '2026-12-23', ready: true });
    expect(
      report.data.report.searching.map((row: any) => row.order_id),
    ).toEqual([searching]);
    expect(report.data.report.assigned).toEqual([
      expect.objectContaining({ order_id: assigned, courier_id: '423' }),
    ]);
    expect(
      report.data.report.couriers_with_orders.map((row: any) => row.courier_id),
    ).toEqual(['423']);
    expect(await pushes(RT.dayEnd)).toHaveLength(1);
    const reminders = (await pushes(RT.courierState)).filter(
      (row) => row.payload.reason === 'day_end_finish_orders',
    );
    expect(reminders).toEqual([
      expect.objectContaining({ targets: [{ user_id: '423' }] }),
    ]);

    // Qayta yurish (har daqiqa) — hech narsa takrorlanmaydi.
    clock = new Date('2026-12-23T16:05:00Z');
    expect(await svc.background.dayEnd()).toMatchObject({
      due: true,
      closed: 0,
      report_created: false,
    });
    expect(await pushes(RT.dayEnd)).toHaveLength(1);

    // Tun yarmidan keyin — hali kechagi kun (yangi hisobot yo'q).
    clock = new Date('2026-12-23T21:00:00Z');
    expect(await svc.background.dayEnd()).toMatchObject({
      due: true,
      date: '2026-12-23',
      report_created: false,
    });
  });

  /* ─── J-02 ───────────────────────────────────────────────────────────── */

  it('⭐ J-02: bo‘sh online — 5 daqiqa → offline; buyurtmali — ogohlantirish → 10 daqiqa → qidiruvga', async () => {
    const freeShift = await addCourier('431');
    await addCourier('432');
    await addCourier('433');
    const notPicked = await newJob();
    const picked = await newJob();
    await assignJob(notPicked, '432');
    await assignJob(picked, '432');

    clock = at(4 * MIN);
    expect(await svc.background.gpsSilence()).toMatchObject({
      offline: 0,
      alerted: 0,
    });

    // 433 signal yuborib turadi.
    clock = at(5 * MIN);
    await q(
      `UPDATE ${t('courier_state')} SET "last_seen_at" = $1 WHERE "courier_id" = '433'`,
      [clock],
    );
    expect(await svc.background.gpsSilence()).toEqual({
      offline: 1,
      alerted: 1,
      escalated: 0,
      released_orders: 0,
      restored: 0,
    });
    expect(await state('431')).toMatchObject({
      work_state: 'offline',
      shift: null,
    });
    expect((await shiftRow(freeShift)).end_reason).toBe('gps_lost');
    expect(await state('432')).toMatchObject({
      work_state: 'on_order',
      gps_alert_stage: 1,
    });
    expect((await state('433')).work_state).toBe('online');
    const alerts = await pushes(RT.gpsAlert);
    expect(alerts[0].payload).toMatchObject({
      stage: 'alert',
      courier_id: '432',
      active_orders: 2,
    });
    expect([...alerts[0].payload.order_ids].sort()).toEqual(
      [notPicked, picked].sort(),
    );

    // Panel ro'yxati va «ko'rdim».
    const list = await svc.system.gpsAlertList({});
    expect(list.data.items).toEqual([
      expect.objectContaining({ courier_id: '432', stage: 'alert' }),
    ]);
    const ack = await svc.system.gpsAlertAck({
      courier_id: '432',
      requester: { id: '90', roles: ['dispatcher'] },
    });
    expect(ack.data).toMatchObject({ courier_id: '432', stage: 'alert' });
    const missing = await errorOf(
      svc.system.gpsAlertAck({
        courier_id: '433',
        requester: { id: '90', roles: ['dispatcher'] },
      }),
    );
    expect(missing).toMatchObject({
      statusCode: 404,
      code: CODES.GPS_ALERT_NOT_FOUND,
    });

    // Ogohlantirishdan 10 daqiqa: buyurtma holatlari olinmasa — kutadi.
    clock = at(15 * MIN);
    externals.orderSnapshots.mockRejectedValueOnce(new Error('order down'));
    expect(await svc.background.gpsSilence()).toMatchObject({ escalated: 0 });

    externals.orderSnapshots.mockResolvedValueOnce([
      snapshotOf(notPicked, {
        city_status: 'assigned',
        assigned_courier_id: '432',
      }),
      snapshotOf(picked, {
        city_status: 'picked_up',
        assigned_courier_id: '432',
      }),
    ]);
    expect(await svc.background.gpsSilence()).toMatchObject({
      escalated: 1,
      released_orders: 1,
    });
    expect(await job(notPicked)).toMatchObject({
      status: 'searching',
      assigned_courier_id: null,
      excluded: ['432'],
    });
    expect((await job(picked)).status).toBe('assigned');
    expect(await state('432')).toMatchObject({
      work_state: 'on_order',
      active_city_orders: 1,
      gps_alert_stage: 2,
    });
    const [command] = await outbox(TEZKOR_CITY_ORDER_CMD.unassign, notPicked);
    expect(command.payload).toMatchObject({
      courier_id: '432',
      reason_code: 'gps_lost',
      actor: { id: null, role: 'system' },
    });
    expect((await pushes(RT.orderUnassigned))[0]).toMatchObject({
      targets: [{ user_id: '432' }],
      payload: { order_id: notPicked, reason: 'gps_lost' },
    });
    expect((await pushes(RT.gpsAlert)).at(-1).payload).toMatchObject({
      stage: 'escalated',
      released_order_ids: [notPicked],
      kept_order_ids: [picked],
      senior_required: true,
    });

    // GPS qaytdi — tiklash.
    clock = at(16 * MIN);
    await q(
      `UPDATE ${t('courier_state')} SET "last_seen_at" = $1 WHERE "courier_id" = '432'`,
      [clock],
    );
    expect(await svc.background.gpsSilence()).toMatchObject({ restored: 1 });
    expect(await state('432')).toMatchObject({
      gps_alert_stage: 0,
      gps_alert_at: null,
    });
    expect((await pushes(RT.gpsAlert)).at(-1).payload).toMatchObject({
      stage: 'restored',
      courier_id: '432',
      previous_stage: 2,
    });
  });

  it('J-02: tanaffusdagi jim kuryer offline qilinmaydi; qo‘lida naqd bo‘lsa — E-05', async () => {
    await addCourier('441', {
      work_state: 'break',
      break_ends_at: at(30 * MIN),
      cash_on_hand: 40_000,
    });
    await addCourier('442', {
      work_state: 'break',
      break_ends_at: at(30 * MIN),
    });
    clock = at(6 * MIN);
    expect(await svc.background.gpsSilence()).toMatchObject({
      offline: 0,
      alerted: 1,
    });
    expect(await state('442')).toMatchObject({
      work_state: 'break',
      gps_alert_stage: 0,
    });
    expect(await state('441')).toMatchObject({
      work_state: 'break',
      gps_alert_stage: 1,
    });
  });

  /* ─── bitta ishchi ───────────────────────────────────────────────────── */

  it('⭐ advisory qulf: ikki replika bir vaqtda — faqat bittasi ishlaydi', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const first = svc.runtime.runExclusive('j06', async () => {
      calls.push('a');
      await gate;
      return 'a';
    });
    // Birinchisi qulfni olishini kutamiz.
    for (let i = 0; i < 50 && !calls.length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(calls).toEqual(['a']);
    const second = await svc2.runtime.runExclusive('j06', async () => {
      calls.push('b');
      return 'b';
    });
    expect(second).toEqual({ ran: false });
    // Boshqa ish nomi — boshqa qulf.
    expect(await svc2.runtime.runExclusive('j07', async () => 'c')).toEqual({
      ran: true,
      result: 'c',
    });
    release();
    expect(await first).toEqual({ ran: true, result: 'a' });
    expect(await svc2.runtime.runExclusive('j06', async () => 'd')).toEqual({
      ran: true,
      result: 'd',
    });
    expect(calls).toEqual(['a']);
  });

  /* ─── J-35 / DP-09 ───────────────────────────────────────────────────── */

  it('⭐ qo‘lda rejim: yangi ish `manual`, o‘chirilganda — `auto` va darhol qidiruv; ijara tugashi', async () => {
    const before = await newJob();
    await svc.system.manualMode({
      on: true,
      lease_seconds: 60,
      reason: 'test',
    });
    const during = await newJob();
    expect((await job(before)).mode).toBe('auto');
    expect((await job(during)).mode).toBe('manual');
    expect((await svc.runtime.manualMode()).active).toBe(true);

    clock = at(30_000);
    const off = await svc.system.manualMode({ on: false });
    expect(off.data).toMatchObject({
      manual_mode: { active: false },
      resumed: 1,
    });
    expect(await job(during)).toMatchObject({ mode: 'auto' });
    expect((await job(during)).next_action_at).toEqual(clock);

    // Ijara yangilanmadi (gateway yo'q) — J-01 sverkasi o'zi qaytaradi.
    await svc.system.manualMode({ on: true, lease_seconds: 60 });
    const orphan = await newJob();
    expect((await job(orphan)).mode).toBe('manual');
    clock = at(60_000);
    expect(await svc.runtime.resumeIfLeaseExpired()).toBe(0);
    clock = at(91_000);
    expect(await svc.runtime.resumeIfLeaseExpired()).toBe(1);
    expect((await job(orphan)).mode).toBe('auto');
  });

  it('⭐ sog‘liq: J-01 yurak urishi yo‘q / eski — nosog‘; yangi — sog‘', async () => {
    const stale = await svc.system.health();
    expect(stale.data).toMatchObject({
      healthy: false,
      reasons: ['tick_stale'],
    });
    await svc.runtime.heartbeat('j01', { startedAt: clock, processed: 0 });
    const ok = await svc.system.health();
    expect(ok.data).toMatchObject({ healthy: true, reasons: [] });
    clock = at(31_000);
    expect((await svc.system.health()).data.reasons).toEqual(['tick_stale']);
  });

  it('⭐ order tomonidagi qo‘lda biriktirish (DP-09): ish `assigned`/`manual`, kuryer band; qayta — boshqa kuryer bo‘shatiladi', async () => {
    await addCourier('451');
    await addCourier('452');
    // Ish dispatch'da yo'q (dispatch o'chiq paytda ochilgan) — suratdan.
    orderSeq += 1;
    const orderId = String(orderSeq);
    const first = await svc.jobs.adoptAssigned({
      order_id: orderId,
      courier_id: '451',
      assigned_at: clock.toISOString(),
      actor: { id: '90', role: 'dispatcher' },
      snapshot: snapshotOf(orderId, { city_status: 'assigned' }),
    });
    expect(first).toMatchObject({ order_id: orderId, adopted: true });
    expect(await job(orderId)).toMatchObject({
      status: 'assigned',
      mode: 'manual',
      assigned_courier_id: '451',
      assigned_by: 'dispatcher',
    });
    expect(await state('451')).toMatchObject({
      work_state: 'on_order',
      active_city_orders: 1,
    });
    expect((await pushes(RT.orderAssigned))[0]).toMatchObject({
      targets: [{ user_id: '451' }],
      payload: { order_id: orderId, manual: true },
    });

    // Takroriy hodisa — o'zgarish yo'q.
    expect(
      await svc.jobs.adoptAssigned({ order_id: orderId, courier_id: '451' }),
    ).toMatchObject({ adopted: false, reason: 'already_assigned' });
    expect((await state('451')).active_city_orders).toBe(1);

    // Boshqa kuryerga qayta biriktirildi.
    expect(
      await svc.jobs.adoptAssigned({ order_id: orderId, courier_id: '452' }),
    ).toMatchObject({ adopted: true, previous_courier_id: '451' });
    expect(await state('451')).toMatchObject({
      work_state: 'online',
      active_city_orders: 0,
    });
    expect((await state('452')).active_city_orders).toBe(1);
    expect((await pushes(RT.orderUnassigned))[0]).toMatchObject({
      targets: [{ user_id: '451' }],
      payload: { order_id: orderId, reason: 'reassigned' },
    });
  });

  it('⭐ dispetcher T-05: tovar olinmagan — qidiruvga; olingan — 409 UNASSIGN_NOT_ALLOWED', async () => {
    await addCourier('461');
    const orderId = await newJob();
    await assignJob(orderId, '461', { ackDueAt: at(MIN) });
    const requester = { id: '90', roles: ['dispatcher'] };

    externals.orderSnapshots.mockResolvedValueOnce([
      snapshotOf(orderId, { city_status: 'picked_up' }),
    ]);
    const denied = await errorOf(
      svc.offers.unassign({ id: orderId, reason: 'no_ack', requester }),
    );
    expect(denied).toMatchObject({
      statusCode: 409,
      code: CODES.UNASSIGN_NOT_ALLOWED,
      city_status: 'picked_up',
    });
    const noComment = await errorOf(
      svc.offers.unassign({ id: orderId, reason: 'other', requester }),
    );
    expect(noComment.statusCode).toBe(400);

    externals.orderSnapshots.mockResolvedValueOnce([
      snapshotOf(orderId, { city_status: 'assigned' }),
    ]);
    const res = await svc.offers.unassign({
      id: orderId,
      reason: 'no_ack',
      requester,
    });
    expect(res.data).toMatchObject({
      order_id: orderId,
      status: 'searching',
      unassigned_courier_id: '461',
    });
    expect(await job(orderId)).toMatchObject({ excluded: ['461'] });
    expect(await state('461')).toMatchObject({
      work_state: 'online',
      active_city_orders: 0,
    });
    const [command] = await outbox(TEZKOR_CITY_ORDER_CMD.unassign, orderId);
    expect(command.payload).toMatchObject({
      courier_id: '461',
      reason_code: 'no_ack',
      actor: { id: '90', role: 'dispatcher' },
    });

    externals.orderSnapshots.mockResolvedValueOnce([
      snapshotOf(orderId, { city_status: 'assigned' }),
    ]);
    const again = await errorOf(
      svc.offers.unassign({ id: orderId, reason: 'no_ack', requester }),
    );
    expect(again).toMatchObject({
      statusCode: 409,
      code: CODES.ORDER_NOT_ASSIGNED,
    });
  });
});
