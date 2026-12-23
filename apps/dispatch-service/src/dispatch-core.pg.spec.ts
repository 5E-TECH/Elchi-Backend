/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- spec mock'lari va xom SQL qatorlari */
import { RpcException } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import {
  DISPATCH_SETTINGS_DEFAULTS,
  type TezkorCourierProfileView,
} from '@app/common';
import {
  DISPATCH_TABLES_309,
  IDENTITY_TABLES_309,
  TezkorDispatchCore1716000000309,
} from '../../../migrations/1716000000309-TezkorDispatchCore';
import { TezkorDispatchOffers1716000000310 } from '../../../migrations/1716000000310-TezkorDispatchOffers';
import { TezkorDispatchJobs1716000000311 } from '../../../migrations/1716000000311-TezkorDispatchJobs';
import { DISPATCH_ENTITIES } from './entities';
import { CourierDevice } from '../../identity-service/src/entities/courier-device.entity';
import { CourierProfile } from '../../identity-service/src/entities/courier-profile.entity';
import type { DispatchExternalsService } from './common/dispatch-externals.service';
import { DispatchSettingsService } from './common/dispatch-settings.service';
import { CourierShiftService } from './courier/courier-shift.service';
import { CourierLocationService } from './courier/courier-location.service';
import { ServiceSwitchService } from './switch/service-switch.service';

/**
 * Elchi Tezkor BE-03 PR-A — migratsiya 1716000000309 va dispatch yadrosi
 * haqiqiy Postgres'da, o'z per-pid sxemalarida (dispatch / identity):
 *  • up() — jadvallar, cheklovlar, `courier_location` kunlik bo'limlari
 *    (kecha … bugun+3); qayta yurgizish xatosiz; entity ↔ jadval ustunlari;
 *  • `courier_location_maintain` — yaratish, saqlash muddati bo'yicha
 *    o'chirish, chegaralar;
 *  • smena: preflight → ochish → tanaffus (limit) → yopish; preflight
 *    talabi; faol buyurtma — 409;
 *  • GPS: bo'limlarga yozish, takror (PK), mock → `fraud_signal`
 *    (`occurrences`), `courier_state` yangilanishi, bo'lim yo'q — tiklash;
 *  • pauza: faol oyna, takroriy pauza 409, muddatli pauza, tugatish;
 *  • down() — hammasi o'chadi; up → down → up.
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

const DISPATCH = `m309_dispatch_${process.pid}`;
const IDENTITY = `m309_identity_${process.pid}`;

/** Ish vaqti ichida: 2026-12-23 12:00 Toshkent (smena qoidalari uchun). */
const SHIFT_NOW = new Date('2026-12-23T07:00:00Z');
const COURIER = '501';

const PROFILE: TezkorCourierProfileView = {
  courier_id: COURIER,
  exists: true,
  user_active: true,
  employment_type: 'self_employed',
  transport: 'bike',
  level: 1,
  cash_limit: 500_000,
  home_branch_id: '1',
  thermo_bag_approved: false,
  sanitary_valid_until: null,
  staff_liability_contract: false,
  application_status: 'approved',
  status: 'active',
  blocked_until: null,
  approved_at: '2026-12-01T00:00:00.000Z',
  approved_device_id: 'dev-0001',
};
const DEVICE = {
  device_id: 'dev-0001',
  app_version: '1.4.2',
  location_permission: 'always',
  gps_enabled: true,
  gps_accuracy_m: 10,
  notifications_enabled: true,
  battery_optimization_disabled: true,
  autostart_enabled: true,
  battery_pct: 80,
  is_charging: false,
  mock_location: false,
};

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};
const dataOf = <T = Record<string, any>>(res: unknown): T =>
  (res as { data: T }).data;

describePg('migratsiya 309 — Tezkor dispatch yadrosi', () => {
  let db: DataSource;
  let dispatchDb: DataSource;
  const migration = new TezkorDispatchCore1716000000309(DISPATCH, IDENTITY);
  // PR-B: 310 (outbox, dispatch_job ustunlari) — entity ↔ jadval tekshiruvi uchun.
  const migration310 = new TezkorDispatchOffers1716000000310(DISPATCH);
  // PR-C: 311 (dispatch_runtime, J-06 / J-02 ustunlari).
  const migration311 = new TezkorDispatchJobs1716000000311(DISPATCH);

  const run = async (direction: 'up' | 'down') => {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      if (direction === 'up') {
        await migration.up(runner);
        await migration310.up(runner);
        await migration311.up(runner);
      } else {
        await migration311.down(runner);
        await migration310.down(runner);
        await migration.down(runner);
      }
      await runner.commitTransaction();
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  };

  const columnsOf = async (schema: string, table: string) =>
    (
      await db.query<Array<{ column_name: string; is_nullable: 'YES' | 'NO' }>>(
        `SELECT column_name, is_nullable FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2`,
        [schema, table],
      )
    ).reduce<Record<string, boolean>>((acc, row) => {
      acc[row.column_name] = row.is_nullable === 'YES';
      return acc;
    }, {});

  const partitions = async () =>
    (
      await db.query<Array<{ name: string }>>(
        `SELECT c.relname AS name
           FROM pg_inherits i
           JOIN pg_class c ON c.oid = i.inhrelid
           JOIN pg_class p ON p.oid = i.inhparent
           JOIN pg_namespace n ON n.oid = p.relnamespace
          WHERE n.nspname = $1 AND p.relname = 'courier_location'
          ORDER BY c.relname`,
        [DISPATCH],
      )
    ).map((row) => row.name);

  const tashkentDay = (date: Date, offsetDays = 0) => {
    const shifted = new Date(
      date.getTime() + 5 * 3600_000 + offsetDays * 86_400_000,
    );
    return shifted.toISOString().slice(0, 10).replace(/-/g, '');
  };

  beforeAll(async () => {
    db = new DataSource({ type: 'postgres', url: uri, extra: { max: 4 } });
    await db.initialize();
    await db.query(`DROP SCHEMA IF EXISTS "${DISPATCH}" CASCADE`);
    await db.query(`DROP SCHEMA IF EXISTS "${IDENTITY}" CASCADE`);
  }, 60_000);

  afterAll(async () => {
    if (dispatchDb?.isInitialized) await dispatchDb.destroy();
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${DISPATCH}" CASCADE`);
      await db.query(`DROP SCHEMA IF EXISTS "${IDENTITY}" CASCADE`);
      await db.destroy();
    }
  });

  it('⭐ up(): jadvallar, bo‘limlar (kecha…bugun+3); qayta yurgizish xatosiz', async () => {
    await run('up');
    await run('up');
    for (const table of DISPATCH_TABLES_309) {
      const [{ reg }] = await db.query<Array<{ reg: string | null }>>(
        `SELECT to_regclass($1) AS reg`,
        [`"${DISPATCH}"."${table}"`],
      );
      expect(reg).not.toBeNull();
    }
    for (const table of IDENTITY_TABLES_309) {
      const [{ reg }] = await db.query<Array<{ reg: string | null }>>(
        `SELECT to_regclass($1) AS reg`,
        [`"${IDENTITY}"."${table}"`],
      );
      expect(reg).not.toBeNull();
    }
    const now = new Date();
    expect(await partitions()).toEqual(
      [-1, 0, 1, 2, 3].map((d) => `courier_location_p${tashkentDay(now, d)}`),
    );
  }, 60_000);

  it('entity ustunlari ↔ jadval ustunlari (nom, NULL)', async () => {
    const check = async (
      schema: string,
      entities: Array<new () => unknown>,
    ) => {
      const meta = new DataSource({
        type: 'postgres',
        url: uri,
        schema,
        entities,
      });
      await meta.initialize();
      try {
        for (const entity of entities) {
          const metadata = meta.getMetadata(entity);
          const table = await columnsOf(schema, metadata.tableName);
          const fromEntity = Object.fromEntries(
            metadata.columns.map((c) => [c.databaseName, c.isNullable]),
          );
          expect({ [metadata.tableName]: table }).toEqual({
            [metadata.tableName]: fromEntity,
          });
        }
      } finally {
        await meta.destroy();
      }
    };
    await check(DISPATCH, DISPATCH_ENTITIES);
    await check(IDENTITY, [CourierProfile, CourierDevice]);
  }, 60_000);

  it('cheklovlar: work_state ↔ shift_id, COD sabablari, pauza doirasi, qurilma', async () => {
    const state = `"${DISPATCH}"."courier_state"`;
    await expect(
      db.query(
        `INSERT INTO ${state} ("courier_id", "work_state") VALUES (1, 'online')`,
      ),
    ).rejects.toThrow(/CHK_courier_state_shift/);
    await expect(
      db.query(
        `INSERT INTO ${state} ("courier_id", "cod_block_reasons") VALUES (1, '{bad}')`,
      ),
    ).rejects.toThrow(/CHK_courier_state_cod_block_reasons/);
    await expect(
      db.query(
        `INSERT INTO "${DISPATCH}"."service_switch"
           ("scope", "reason_internal", "public_text_key", "started_by")
         VALUES ('district', 'sabab', 'temporary', 1)`,
      ),
    ).rejects.toThrow(/CHK_service_switch_district/);
    await expect(
      db.query(
        `INSERT INTO "${DISPATCH}"."service_switch"
           ("scope", "reason_internal", "public_text_key", "started_by")
         VALUES ('all', '  ', 'temporary', 1)`,
      ),
    ).rejects.toThrow(/CHK_service_switch_reason/);
    const device = `"${IDENTITY}"."courier_device"`;
    await db.query(
      `INSERT INTO ${device} ("courier_id", "device_id", "platform", "status", "decided_at")
       VALUES (9, 'a-1111', 'android', 'approved', now())`,
    );
    await expect(
      db.query(
        `INSERT INTO ${device} ("courier_id", "device_id", "platform", "status", "decided_at")
         VALUES (9, 'b-2222', 'ios', 'approved', now())`,
      ),
    ).rejects.toThrow(/UQ_courier_device_approved/);
    await expect(
      db.query(
        `INSERT INTO "${IDENTITY}"."courier_profile" ("courier_id", "application_status")
         VALUES (9, 'approved')`,
      ),
    ).rejects.toThrow(/CHK_courier_profile_approved/);
    await db.query(`DELETE FROM ${device}`);
  });

  it('⭐ courier_location_maintain: yaratish, saqlash muddati, chegaralar', async () => {
    const fn = `"${DISPATCH}"."courier_location_maintain"`;
    const future = new Date(Date.now() + 100 * 86_400_000);
    // 100 kundan keyin, saqlash 90 kun — hozirgi bo'limlar (≤ bugun+3) eski.
    const rows = await db.query<
      Array<{ action: string; partition_name: string }>
    >(`SELECT * FROM ${fn}(1, 90, $1)`, [future]);
    const created = rows.filter((r) => r.action === 'created');
    const dropped = rows.filter((r) => r.action === 'dropped');
    expect(created.map((r) => r.partition_name)).toEqual(
      [-1, 0, 1].map((d) => `courier_location_p${tashkentDay(future, d)}`),
    );
    expect(dropped).toHaveLength(5);
    // Ikkinchi chaqiruv — hech narsa (idempotent).
    expect(await db.query(`SELECT * FROM ${fn}(1, 90, $1)`, [future])).toEqual(
      [],
    );
    await expect(db.query(`SELECT * FROM ${fn}(1, 3)`)).rejects.toThrow(
      /retention_days/,
    );
    await expect(db.query(`SELECT * FROM ${fn}(40, 90)`)).rejects.toThrow(
      /days_ahead/,
    );
    // Hozirgi kunlar qayta yaratiladi; kelajakdagilar saqlash muddati ichida.
    await db.query(`SELECT * FROM ${fn}(3, 3650)`);
    expect((await partitions()).length).toBe(8);
    // Kun chegarasi — Toshkent yarim tuni.
    const today = `courier_location_p${tashkentDay(new Date())}`;
    const [{ bound }] = await db.query<Array<{ bound: string }>>(
      `SELECT pg_get_expr(c.relpartbound, c.oid) AS bound
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`,
      [DISPATCH, today],
    );
    // Sessiya vaqt zonasidan qat'i nazar: `FROM ('2026-12-22 19:00:00+00')`.
    const from = /FROM \('([^']+)'\)/.exec(bound)?.[1] ?? '';
    const iso = from.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
    expect(new Date(iso).getUTCHours()).toBe(19);
  });

  describe('servislar (haqiqiy SQL)', () => {
    let shifts: CourierShiftService;
    let locations: CourierLocationService;
    let switches: ServiceSwitchService;
    const externals = {
      courierProfile: jest.fn(async () => ({ ...PROFILE })),
      tezkorSettings: jest.fn(async () => ({
        pilot: { hq_couriers_only: false },
      })),
      tezkorSettingsStrict: jest.fn(async () => ({
        ok: true,
        payload: { gps_retention_days: 90 },
      })),
      hqBranchId: jest.fn(async () => '1'),
    };

    beforeAll(async () => {
      dispatchDb = new DataSource({
        type: 'postgres',
        url: uri,
        schema: DISPATCH,
        entities: DISPATCH_ENTITIES,
        extra: { max: 4 },
      });
      await dispatchDb.initialize();
      const settings = new DispatchSettingsService(dispatchDb);
      shifts = new CourierShiftService(
        dispatchDb,
        externals as unknown as DispatchExternalsService,
        settings,
      );
      shifts.now = () => SHIFT_NOW;
      locations = new CourierLocationService(
        dispatchDb,
        settings,
        externals as unknown as DispatchExternalsService,
      );
      switches = new ServiceSwitchService(dispatchDb);
    }, 60_000);

    const stateRow = async () =>
      (
        await db.query<Array<Record<string, any>>>(
          `SELECT * FROM "${DISPATCH}"."courier_state" WHERE "courier_id" = $1`,
          [COURIER],
        )
      )[0];

    it('dispatch_settings: faol versiya o‘qiladi, qatorsiz — sukut', async () => {
      const settings = new DispatchSettingsService(dispatchDb);
      expect(await settings.current()).toEqual(DISPATCH_SETTINGS_DEFAULTS);
      await db.query(
        `INSERT INTO "${DISPATCH}"."dispatch_settings" ("version", "payload", "is_active")
         VALUES (1, '{"break_max_per_day": 2}', true),
                (2, '{"break_max_per_day": 9}', false)`,
      );
      const fresh = new DispatchSettingsService(dispatchDb);
      expect((await fresh.current()).break_max_per_day).toBe(2);
    });

    it('⭐ smena: preflight talabi → preflight → ochish → takror ochish', async () => {
      // Preflight'siz — 409 SHIFT_PREFLIGHT_REQUIRED (missing).
      expect(
        await errorOf(
          shifts.start({ courier_id: COURIER, device_id: 'dev-0001' }),
        ),
      ).toMatchObject({
        statusCode: 409,
        code: 'SHIFT_PREFLIGHT_REQUIRED',
        reason: 'missing',
      });
      // Yiqilgan preflight (mock) → ochish 409 SHIFT_PREFLIGHT_FAILED.
      const bad = dataOf(
        await shifts.preflight({
          courier_id: COURIER,
          device: { ...DEVICE, mock_location: true },
        }),
      );
      expect(bad).toMatchObject({ ok: false, failed: ['mock_location'] });
      expect(
        await errorOf(
          shifts.start({ courier_id: COURIER, device_id: 'dev-0001' }),
        ),
      ).toMatchObject({
        code: 'SHIFT_PREFLIGHT_FAILED',
        failed: ['mock_location'],
      });
      // O'tgan preflight, boshqa qurilma — device_mismatch.
      expect(
        dataOf(await shifts.preflight({ courier_id: COURIER, device: DEVICE })),
      ).toMatchObject({ ok: true });
      expect(
        await errorOf(
          shifts.start({ courier_id: COURIER, device_id: 'dev-9999' }),
        ),
      ).toMatchObject({ reason: 'device_mismatch' });
      // Muddati o'tgan preflight.
      shifts.now = () => new Date(SHIFT_NOW.getTime() + 11 * 60_000);
      expect(
        await errorOf(
          shifts.start({ courier_id: COURIER, device_id: 'dev-0001' }),
        ),
      ).toMatchObject({ reason: 'expired' });
      shifts.now = () => SHIFT_NOW;

      const started = await shifts.start({
        courier_id: COURIER,
        device_id: 'dev-0001',
        app_version: '1.4.2',
      });
      expect(started).toMatchObject({ statusCode: 201 });
      expect(dataOf(started)).toMatchObject({
        work_state: 'online',
        already_open: false,
        shift: { id: expect.any(String) },
        breaks_left_today: 2,
      });
      const again = await shifts.start({
        courier_id: COURIER,
        device_id: 'dev-0001',
      });
      expect(dataOf(again)).toMatchObject({ already_open: true });
      const [{ n }] = await db.query<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM "${DISPATCH}"."courier_shift" WHERE "ended_at" IS NULL`,
      );
      expect(n).toBe(1);
      const state = await stateRow();
      expect(state).toMatchObject({
        work_state: 'online',
        device_id: 'dev-0001',
        mock_suspected: false,
      });
    });

    it('⭐ tanaffus: kunlik limit, tugatish, tanaffusda emas — 409', async () => {
      // dispatch_settings v1 — kuniga 2 ta (oldingi test).
      for (let i = 0; i < 2; i += 1) {
        expect(
          dataOf(await shifts.breakStart({ courier_id: COURIER })),
        ).toMatchObject({ work_state: 'break' });
        expect(
          await errorOf(shifts.breakStart({ courier_id: COURIER })),
        ).toMatchObject({
          code: 'COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED',
          from_state: 'break',
          event: 'break_start',
        });
        expect(
          dataOf(await shifts.breakEnd({ courier_id: COURIER })),
        ).toMatchObject({ work_state: 'online', break: null });
      }
      expect(
        await errorOf(shifts.breakStart({ courier_id: COURIER })),
      ).toMatchObject({
        statusCode: 409,
        code: 'BREAK_LIMIT_REACHED',
        used: 2,
        max_per_day: 2,
      });
      expect(
        await errorOf(shifts.breakEnd({ courier_id: COURIER })),
      ).toMatchObject({ code: 'BREAK_NOT_ACTIVE' });
      const breaks = await db.query<Array<{ end_reason: string }>>(
        `SELECT "end_reason" FROM "${DISPATCH}"."courier_shift_break" ORDER BY "id"`,
      );
      expect(breaks.map((b) => b.end_reason)).toEqual(['courier', 'courier']);
    });

    it('⭐ GPS: bo‘limlarga yozish, takror, mock → fraud_signal, holat', async () => {
      const now = new Date();
      locations.now = () => now;
      const at = (seconds: number) =>
        new Date(now.getTime() + seconds * 1000).toISOString();
      const point = (seconds: number, extra: Record<string, unknown> = {}) => ({
        lat: 41.311081,
        lng: 69.240562,
        accuracy_m: 8,
        battery: 70,
        device_time: at(seconds),
        ...extra,
      });
      const first = dataOf(
        await locations.ingest({
          courier_id: COURIER,
          points: [point(-20), point(-10), point(-5, { accuracy_m: 500 })],
        }),
      );
      expect(first).toMatchObject({
        accepted: 2,
        duplicates: 0,
        rejected: { low_accuracy: 1 },
        shift_open: true,
      });
      // Ayni paket qayta (tarmoq takrori) — hammasi takror, tartibsiz ham.
      const again = dataOf(
        await locations.ingest({
          courier_id: COURIER,
          points: [point(-10), point(-20)],
        }),
      );
      expect(again).toMatchObject({ accepted: 0, duplicates: 2 });
      const rows = await db.query<
        Array<{ partition: string; shift_id: string }>
      >(
        `SELECT tableoid::regclass::text AS partition, "shift_id"::text AS shift_id
           FROM "${DISPATCH}"."courier_location" WHERE "courier_id" = $1`,
        [COURIER],
      );
      expect(rows).toHaveLength(2);
      expect(rows[0].partition).toContain('courier_location_p');
      let state = await stateRow();
      expect(new Date(state.last_gps_at).toISOString()).toBe(at(-10));
      expect(Number(state.battery)).toBe(70);
      expect(state.mock_suspected).toBe(false);

      // Mock — trekka emas; signal, ikkinchi marta — occurrences = 2.
      for (let i = 0; i < 2; i += 1) {
        expect(
          dataOf(
            await locations.ingest({
              courier_id: COURIER,
              points: [point(-1 - i, { is_mock: true })],
            }),
          ),
        ).toMatchObject({ accepted: 0, rejected: { mock: 1 } });
      }
      const signals = await db.query<
        Array<{ kind: string; occurrences: number; status: string }>
      >(
        `SELECT "kind", "occurrences", "status" FROM "${DISPATCH}"."fraud_signal"
          WHERE "subject_type" = 'courier' AND "subject_id" = $1`,
        [COURIER],
      );
      expect(signals).toEqual([
        { kind: 'mock_location', occurrences: 2, status: 'open' },
      ]);
      state = await stateRow();
      expect(state.mock_suspected).toBe(true);
      // Eski nuqta holatni orqaga qaytarmaydi.
      await locations.ingest({
        courier_id: COURIER,
        points: [point(-600, { lat: 41.3 })],
      });
      state = await stateRow();
      expect(new Date(state.last_gps_at).toISOString()).toBe(at(-10));
    });

    it('GPS: bugungi bo‘lim yo‘q — o‘zi yaratadi va yozadi', async () => {
      const today = `courier_location_p${tashkentDay(new Date())}`;
      await db.query(`DROP TABLE "${DISPATCH}"."${today}"`);
      const now = new Date();
      locations.now = () => now;
      const res = dataOf(
        await locations.ingest({
          courier_id: COURIER,
          points: [
            {
              lat: 41.312,
              lng: 69.241,
              accuracy_m: 5,
              device_time: new Date(now.getTime() - 1000).toISOString(),
            },
          ],
        }),
      );
      expect(res).toMatchObject({ accepted: 1 });
      expect(await partitions()).toContain(today);
    });

    it('⭐ smena yopish: faol buyurtma — 409; yopilgach GPS yozilmaydi', async () => {
      await db.query(
        `UPDATE "${DISPATCH}"."courier_state" SET "active_city_orders" = 1, "work_state" = 'on_order'
          WHERE "courier_id" = $1`,
        [COURIER],
      );
      expect(await errorOf(shifts.end({ courier_id: COURIER }))).toMatchObject({
        statusCode: 409,
        code: 'ACTIVE_ORDERS_EXIST',
        count: 1,
      });
      await db.query(
        `UPDATE "${DISPATCH}"."courier_state" SET "active_city_orders" = 0, "work_state" = 'online',
                "cash_on_hand" = 120000
          WHERE "courier_id" = $1`,
        [COURIER],
      );
      shifts.now = () => new Date(SHIFT_NOW.getTime() + 3600_000);
      const ended = dataOf(await shifts.end({ courier_id: COURIER }));
      expect(ended).toMatchObject({
        work_state: 'offline',
        cash_on_hand: 120000,
        cash_reminder: expect.stringContaining('120000'),
      });
      expect(ended.online_seconds + ended.break_seconds).toBe(3600);
      expect(await errorOf(shifts.end({ courier_id: COURIER }))).toMatchObject({
        code: 'SHIFT_NOT_OPEN',
      });
      const state = await stateRow();
      expect(state).toMatchObject({
        work_state: 'offline',
        shift_id: null,
        last_preflight_ok: false,
      });
      expect(
        dataOf(
          await locations.ingest({
            courier_id: COURIER,
            points: [
              {
                lat: 41.312,
                lng: 69.241,
                device_time: new Date().toISOString(),
              },
            ],
          }),
        ),
      ).toMatchObject({ shift_open: false, rejected: { no_shift: 1 } });
      shifts.now = () => SHIFT_NOW;
    });

    it('⭐ pauza: faol oyna, takror 409, muddatli, tuman, tugatish', async () => {
      const requester = { id: '9', role: 'senior_dispatcher' };
      const all = dataOf(
        await switches.set({
          scope: 'all',
          reason_internal: 'Kuryerlar yetishmayapti',
          public_text_key: 'high_demand',
          requester,
        }),
      );
      expect(all).toMatchObject({ scope: 'all', active: true, ended_at: null });
      expect(
        await errorOf(
          switches.set({
            scope: 'all',
            reason_internal: 'Yana',
            public_text_key: 'temporary',
            requester,
          }),
        ),
      ).toMatchObject({
        statusCode: 409,
        code: 'SERVICE_SWITCH_ALREADY_ACTIVE',
        switch_id: all.id,
      });
      const timed = dataOf(
        await switches.set({
          scope: 'express',
          reason_internal: 'Yomg‘ir',
          public_text_key: 'weather',
          duration_minutes: 30,
          requester,
        }),
      );
      expect(new Date(timed.ended_at).getTime()).toBeGreaterThan(Date.now());
      await switches.set({
        scope: 'district',
        district_id: '12',
        reason_internal: 'Yo‘l yopiq',
        public_text_key: 'district_unavailable',
        requester,
      });
      // Boshqa tuman — mumkin; ayni tuman — 409.
      await switches.set({
        scope: 'district',
        district_id: '13',
        reason_internal: 'Yo‘l yopiq',
        public_text_key: 'district_unavailable',
        requester,
      });
      expect(
        await errorOf(
          switches.set({
            scope: 'district',
            district_id: '12',
            reason_internal: 'Takror',
            public_text_key: 'district_unavailable',
            requester,
          }),
        ),
      ).toMatchObject({ code: 'SERVICE_SWITCH_ALREADY_ACTIVE' });

      const active = dataOf<{ items: Array<Record<string, unknown>> }>(
        await switches.active(),
      ).items;
      expect(active.map((i) => i.scope)).toEqual([
        'all',
        'express',
        'district',
        'district',
      ]);
      expect(JSON.stringify(active)).not.toContain('reason_internal');

      // Muddati o'tgan (ended_at o'tmishda) — faol emas.
      await db.query(
        `UPDATE "${DISPATCH}"."service_switch"
            SET "started_at" = now() - interval '2 hours',
                "ended_at" = now() - interval '1 hour'
          WHERE "id" = $1`,
        [timed.id],
      );
      const cleared = dataOf(
        await switches.clear({ id: all.id, note: 'Yetarli', requester }),
      );
      expect(cleared).toMatchObject({
        active: false,
        ended_by: '9',
        end_note: 'Yetarli',
        already_ended: false,
      });
      expect(
        dataOf(await switches.clear({ id: all.id, requester })),
      ).toMatchObject({ already_ended: true });
      expect(
        await errorOf(switches.clear({ id: '999999', requester })),
      ).toMatchObject({ statusCode: 404, code: 'SERVICE_SWITCH_NOT_FOUND' });
      const after = dataOf<{ items: Array<Record<string, unknown>> }>(
        await switches.active(),
      ).items;
      expect(after.map((i) => i.district_id)).toEqual(['12', '13']);
      const list = dataOf<{ items: Array<Record<string, unknown>> }>(
        await switches.list({ status: 'all' }),
      ).items;
      expect(list).toHaveLength(4);
      expect(list[0]).toHaveProperty('reason_internal');
      // `all` pauza tugagach — yana yoqish mumkin.
      await switches.set({
        scope: 'all',
        reason_internal: 'Qayta',
        public_text_key: 'technical',
        requester,
      });
    });
  });

  it('⭐ down(): hammasi o‘chadi; up → down → up', async () => {
    if (dispatchDb?.isInitialized) await dispatchDb.destroy();
    await run('down');
    for (const table of [...DISPATCH_TABLES_309, ...IDENTITY_TABLES_309]) {
      const schema = (IDENTITY_TABLES_309 as readonly string[]).includes(table)
        ? IDENTITY
        : DISPATCH;
      const [{ reg }] = await db.query<Array<{ reg: string | null }>>(
        `SELECT to_regclass($1) AS reg`,
        [`"${schema}"."${table}"`],
      );
      expect(reg).toBeNull();
    }
    expect(await partitions()).toEqual([]);
    const [{ fn }] = await db.query<Array<{ fn: string | null }>>(
      `SELECT to_regprocedure($1) AS fn`,
      [
        `"${DISPATCH}".courier_location_maintain(integer, integer, timestamptz)`,
      ],
    );
    expect(fn).toBeNull();
    await run('up');
    await run('down');
  }, 60_000);
});
