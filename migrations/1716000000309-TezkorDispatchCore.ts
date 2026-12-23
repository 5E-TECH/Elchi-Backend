import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor — dispatch yadrosi ma'lumotlar modeli (BE-03 PR-A; texnik
 * dizayn v0.2 «Yangi jadvallar — dispatch_schema / identity_schema»,
 * «Holatlar», «GPS va realtime», DP-07). Faqat QO'SHILADI: mavjud jadval
 * yoki qator o'zgarmaydi.
 *
 * `dispatch_schema` (1716000000305 yaratgan; FK faqat shu sxema ichida):
 *  - `courier_state` — har kuryerga bitta qator (upsert): ish holati
 *    (`offline`…`blocked`), oxirgi nuqta, faol buyurtmalar keshi, naqd
 *    keshi, COD bloki sabablari, tanaffus, oxirgi preflight.
 *  - `courier_shift` — smena; ochiq smena kuryerga bittadan (qisman UNIQUE).
 *  - `courier_shift_break` — tanaffuslar; ochiq tanaffus smenaga bittadan.
 *  - `courier_location` — GPS tarixi, `recorded_at` bo'yicha KUNLIK
 *    (Toshkent kuni) RANGE bo'limlar: `courier_location_pYYYYMMDD`. PK
 *    (courier_id, recorded_at) — takror nuqta `ON CONFLICT DO NOTHING`.
 *    DEFAULT bo'lim YO'Q (eski bo'limlarni butunligicha o'chirish uchun).
 *    Bo'limlarni `courier_location_maintain(days_ahead, retention_days,
 *    now)` boshqaradi: kecha … bugun + N kun bo'limlarini yaratadi,
 *    saqlash muddatidan (`tezkor_settings.storage.gps_retention_days`,
 *    sukut 90 kun, Q-18) eski bo'limlarni DROP qiladi. Har kuni dispatch
 *    cron'i (J-29) chaqiradi; migratsiya bir marta chaqiradi.
 *  - `dispatch_job`, `dispatch_offer` — PR-B (tanlash, taklif, biriktirish)
 *    va PR-C (qo'lda rejim) uchun; bu PR'da yozilmaydi.
 *  - `dispatch_settings` — versiyali sozlamalar (qator yo'q — kod sukuti).
 *  - `service_switch` — pauza kalitlari (DP-07): faol oyna
 *    `started_at <= now() < COALESCE(ended_at, 'infinity')`.
 *  - `fraud_signal` — soxta GPS / imkonsiz sakrash va boshqa signallar;
 *    ochiq signal (subject, kind, order) bo'yicha bittadan — takrorda
 *    `occurrences` oshadi.
 *  - `idempotency_keys` — `IdempotencyModule.forService()` jadvali
 *    (1713700000000 DDL'i; u faqat `order_schema` da yurgan).
 *
 * `identity_schema` (Tezkor kuryer profili hali yo'q edi — yaratiladi,
 * ariza / KYC / tasdiqlash mantiqi keyingi epikda):
 *  - `courier_profile` — `courier_id` PK (`admins.id`; FK YO'Q — mavjud
 *    foydalanuvchi o'chirish oqimlari buzilmasin). Shifrlangan maydonlar
 *    (`pinfl_enc`, `payout_card_enc`) — keyingi epik to'ldiradi.
 *  - `courier_device` — qurilmalar; tasdiqlangani kuryerga bittadan.
 *
 * `CONCURRENTLY` yo'q: production kutilgan migratsiyalarni BITTA
 * tranzaksiyada yurgizadi (scripts/db-prepare.ts); hamma jadval yangi va
 * bo'sh. `lock_timeout` 5 s. `IF NOT EXISTS` — qayta yurgizish xatosiz.
 *
 * down(): shu yerda yaratilgan hamma jadval (bo'limlari bilan) va funksiya
 * o'chiriladi. GPS tarixi, smenalar va kuryer profillari YO'QOLADI.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export const COURIER_WORK_STATES_309 = [
  'offline',
  'online',
  'on_order',
  'break',
  'emergency',
  'blocked',
] as const;
export const COURIER_COD_BLOCK_REASONS_309 = [
  'cash_not_handed',
  'overdue_debt',
  'open_discrepancy',
  'deposit_deficit',
  'deposit_incomplete',
  'no_liability_contract',
] as const;

export const DISPATCH_ENUMS_309 = {
  shift_end_reason: [
    'courier',
    'gps_lost',
    'dispatcher',
    'auto_day_end',
    'blocked',
  ],
  break_kind: ['manual', 'auto_unanswered', 'dispatcher'],
  break_end_reason: ['courier', 'auto_timeout', 'shift_end', 'dispatcher'],
  location_source: ['app', 'app_offline', 'sos'],
  job_status: ['searching', 'offered', 'assigned', 'cancelled', 'done'],
  job_mode: ['auto', 'manual'],
  assigned_by: ['auto', 'dispatcher'],
  offer_kind: ['auto', 'dispatcher'],
  offer_status: ['pending', 'accepted', 'rejected', 'expired', 'cancelled'],
  offer_reject_reason: ['far', 'too_big', 'too_much_cash', 'other'],
  switch_scope: ['all', 'express', 'district'],
  fraud_subject_type: ['courier', 'market', 'recipient_phone'],
  fraud_kind: [
    'mock_location',
    'impossible_jump',
    'recipient_eq_courier_or_market',
    'recipient_fail_count',
    'market_return_rate',
    'courier_no_answer_rate',
    'courier_codeless_rate',
  ],
  fraud_status: ['open', 'unfounded', 'confirmed'],
  fraud_action: ['none', 'hold_payment', 'block'],
  service_level: ['standard', 'express'],
  size_class: ['S', 'M', 'L'],
} as const;

export const IDENTITY_ENUMS_309 = {
  employment_type: ['staff', 'self_employed'],
  transport: ['foot', 'bike', 'moto', 'car'],
  self_employed_status: ['unknown', 'active', 'inactive'],
  application_status: [
    'draft',
    'submitted',
    'info_requested',
    'approved',
    'rejected',
  ],
  profile_status: ['active', 'blocked', 'terminated'],
  device_platform: ['android', 'ios'],
  device_status: ['pending', 'approved', 'rejected', 'revoked'],
} as const;

/** Yaratilish tartibi (down — teskari). */
export const DISPATCH_TABLES_309 = [
  'idempotency_keys',
  'courier_state',
  'courier_shift',
  'courier_shift_break',
  'courier_location',
  'dispatch_settings',
  'dispatch_job',
  'dispatch_offer',
  'service_switch',
  'fraud_signal',
] as const;
export const IDENTITY_TABLES_309 = [
  'courier_profile',
  'courier_device',
] as const;

export const COURIER_LOCATION_MAINTAIN_FN_309 = 'courier_location_maintain';
/** Migratsiya yaratadigan bo'limlar: bugun + shuncha kun. */
const INITIAL_DAYS_AHEAD = 3;
const INITIAL_RETENTION_DAYS = 90;

const sqlIn = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(', ');

const D = DISPATCH_ENUMS_309;
const I = IDENTITY_ENUMS_309;
const MONEY = 'numeric(20,2)';
const COORD = 'numeric(9,6)';

export class TezkorDispatchCore1716000000309 implements MigrationInterface {
  name = 'TezkorDispatchCore1716000000309';

  private readonly dispatch: string;
  private readonly identity: string;

  constructor(
    dispatchSchema = 'dispatch_schema',
    identitySchema = 'identity_schema',
  ) {
    for (const schema of [dispatchSchema, identitySchema]) {
      if (!SCHEMA_NAME.test(schema)) {
        throw new Error(`TezkorDispatchCore: noto'g'ri sxema: ${schema}`);
      }
    }
    this.dispatch = dispatchSchema;
    this.identity = identitySchema;
  }

  private t(schema: string, table: string): string {
    return `"${schema}"."${table}"`;
  }

  private d(table: string): string {
    return this.t(this.dispatch, table);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS "${this.dispatch}"`);
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS "${this.identity}"`);
    await this.createIdempotency(queryRunner);
    await this.createCourierTables(queryRunner);
    await this.createCourierLocation(queryRunner);
    await this.createDispatchTables(queryRunner);
    await this.createIdentityTables(queryRunner);
    await queryRunner.query(
      `SELECT * FROM "${this.dispatch}"."${COURIER_LOCATION_MAINTAIN_FN_309}"($1, $2)`,
      [INITIAL_DAYS_AHEAD, INITIAL_RETENTION_DAYS],
    );
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    for (const table of [...IDENTITY_TABLES_309].reverse()) {
      await queryRunner.query(
        `DROP TABLE IF EXISTS ${this.t(this.identity, table)}`,
      );
    }
    // Bo'limlangan jadval — DROP bo'limlarini ham o'chiradi.
    for (const table of [...DISPATCH_TABLES_309].reverse()) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${this.d(table)}`);
    }
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS "${this.dispatch}"."${COURIER_LOCATION_MAINTAIN_FN_309}"(integer, integer, timestamptz)`,
    );
    await restore();
  }

  /* ─── idempotency_keys (1713700000000 DDL'i) ───────────────────────── */

  private async createIdempotency(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('idempotency_keys')} (
        "id" BIGSERIAL PRIMARY KEY,
        "key" VARCHAR(200) NOT NULL,
        "pattern" VARCHAR(128) NOT NULL,
        "status" VARCHAR(20) NOT NULL DEFAULT 'in_progress',
        "response" JSONB,
        "error" JSONB,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "completed_at" TIMESTAMPTZ
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_IDEMPOTENCY_KEY_UNIQUE" ON ${this.d('idempotency_keys')} ("key")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_IDEMPOTENCY_PATTERN" ON ${this.d('idempotency_keys')} ("pattern")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_IDEMPOTENCY_CREATED" ON ${this.d('idempotency_keys')} ("created_at")`,
    );
  }

  /* ─── courier_state, courier_shift, courier_shift_break ────────────── */

  private async createCourierTables(queryRunner: QueryRunner): Promise<void> {
    const shiftStates = `'online', 'on_order', 'break', 'emergency'`;
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('courier_state')} (
        "courier_id" bigint PRIMARY KEY,
        "work_state" varchar(16) NOT NULL DEFAULT 'offline',
        "shift_id" bigint,
        "lat" ${COORD},
        "lng" ${COORD},
        "accuracy_m" numeric(7,2),
        "speed" numeric(6,2),
        "battery" smallint,
        "last_seen_at" timestamptz,
        "last_gps_at" timestamptz,
        "mock_suspected" boolean NOT NULL DEFAULT false,
        "active_city_orders" integer NOT NULL DEFAULT 0,
        "active_hub_orders" integer NOT NULL DEFAULT 0,
        "has_returning" boolean NOT NULL DEFAULT false,
        "cash_on_hand" ${MONEY} NOT NULL DEFAULT 0,
        "cash_synced_at" timestamptz,
        "cod_block_reasons" text[] NOT NULL DEFAULT '{}',
        "pending_offer_id" bigint,
        "breaks_used_today" smallint NOT NULL DEFAULT 0,
        "break_day" date,
        "break_ends_at" timestamptz,
        "consecutive_unanswered" smallint NOT NULL DEFAULT 0,
        "device_id" varchar(128),
        "app_version" varchar(32),
        "last_preflight" jsonb,
        "last_preflight_at" timestamptz,
        "last_preflight_ok" boolean NOT NULL DEFAULT false,
        "state_changed_at" timestamptz NOT NULL DEFAULT now(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_courier_state_work_state"
          CHECK ("work_state" IN (${sqlIn(COURIER_WORK_STATES_309)})),
        CONSTRAINT "CHK_courier_state_shift"
          CHECK (
            ("work_state" IN (${shiftStates}) AND "shift_id" IS NOT NULL)
            OR ("work_state" = 'offline' AND "shift_id" IS NULL)
            OR "work_state" = 'blocked'
          ),
        CONSTRAINT "CHK_courier_state_break"
          CHECK ("work_state" <> 'break' OR "break_ends_at" IS NOT NULL),
        CONSTRAINT "CHK_courier_state_coords"
          CHECK (
            ("lat" IS NULL AND "lng" IS NULL)
            OR ("lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180)
          ),
        CONSTRAINT "CHK_courier_state_battery"
          CHECK ("battery" IS NULL OR "battery" BETWEEN 0 AND 100),
        CONSTRAINT "CHK_courier_state_counters"
          CHECK (
            "active_city_orders" >= 0 AND "active_hub_orders" >= 0
            AND "breaks_used_today" >= 0 AND "consecutive_unanswered" >= 0
          ),
        CONSTRAINT "CHK_courier_state_cod_block_reasons"
          CHECK ("cod_block_reasons" <@ ARRAY[${sqlIn(COURIER_COD_BLOCK_REASONS_309)}]::text[])
      )
    `);
    // Tanlash (PR-B): ish holatidagi kuryerlar, koordinata kvadrati bo'yicha.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_state_available_geo"
         ON ${this.d('courier_state')} ("lat", "lng")
         WHERE "work_state" IN ('online', 'on_order') AND "lat" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_state_work_state"
         ON ${this.d('courier_state')} ("work_state", "last_seen_at")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('courier_shift')} (
        "id" BIGSERIAL PRIMARY KEY,
        "courier_id" bigint NOT NULL,
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "ended_at" timestamptz,
        "end_reason" varchar(16),
        "ended_by" bigint,
        "device_id" varchar(128) NOT NULL,
        "app_version" varchar(32),
        "preflight" jsonb NOT NULL DEFAULT '{}',
        "cash_at_start" ${MONEY} NOT NULL DEFAULT 0,
        "cash_at_end" ${MONEY},
        "online_seconds" integer NOT NULL DEFAULT 0,
        "break_seconds" integer NOT NULL DEFAULT 0,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_courier_shift_end_reason"
          CHECK ("end_reason" IS NULL OR "end_reason" IN (${sqlIn(D.shift_end_reason)})),
        CONSTRAINT "CHK_courier_shift_closed"
          CHECK (("ended_at" IS NULL) = ("end_reason" IS NULL)),
        CONSTRAINT "CHK_courier_shift_order"
          CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at"),
        CONSTRAINT "CHK_courier_shift_seconds"
          CHECK ("online_seconds" >= 0 AND "break_seconds" >= 0)
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_courier_shift_open"
         ON ${this.d('courier_shift')} ("courier_id") WHERE "ended_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_shift_courier_started"
         ON ${this.d('courier_shift')} ("courier_id", "started_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_shift_started"
         ON ${this.d('courier_shift')} ("started_at")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('courier_shift_break')} (
        "id" BIGSERIAL PRIMARY KEY,
        "shift_id" bigint NOT NULL
          REFERENCES ${this.d('courier_shift')} ("id") ON DELETE CASCADE,
        "courier_id" bigint NOT NULL,
        "kind" varchar(16) NOT NULL DEFAULT 'manual',
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "planned_end_at" timestamptz NOT NULL,
        "ended_at" timestamptz,
        "end_reason" varchar(16),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_courier_shift_break_kind"
          CHECK ("kind" IN (${sqlIn(D.break_kind)})),
        CONSTRAINT "CHK_courier_shift_break_end_reason"
          CHECK ("end_reason" IS NULL OR "end_reason" IN (${sqlIn(D.break_end_reason)})),
        CONSTRAINT "CHK_courier_shift_break_closed"
          CHECK (("ended_at" IS NULL) = ("end_reason" IS NULL)),
        CONSTRAINT "CHK_courier_shift_break_order"
          CHECK (
            "planned_end_at" > "started_at"
            AND ("ended_at" IS NULL OR "ended_at" >= "started_at")
          )
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_courier_shift_break_open"
         ON ${this.d('courier_shift_break')} ("shift_id") WHERE "ended_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_shift_break_courier_started"
         ON ${this.d('courier_shift_break')} ("courier_id", "started_at")`,
    );
    // J-07 (keyingi PR): muddati o'tgan ochiq tanaffuslar.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_shift_break_due"
         ON ${this.d('courier_shift_break')} ("planned_end_at") WHERE "ended_at" IS NULL`,
    );
  }

  /* ─── courier_location (kunlik bo'limlar) + boshqaruv funksiyasi ───── */

  private async createCourierLocation(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('courier_location')} (
        "courier_id" bigint NOT NULL,
        "recorded_at" timestamptz NOT NULL,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "shift_id" bigint,
        "lat" ${COORD} NOT NULL,
        "lng" ${COORD} NOT NULL,
        "accuracy_m" numeric(7,2),
        "speed" numeric(6,2),
        "battery" smallint,
        "is_mock" boolean NOT NULL DEFAULT false,
        "source" varchar(12) NOT NULL DEFAULT 'app',
        CONSTRAINT "PK_courier_location" PRIMARY KEY ("courier_id", "recorded_at"),
        CONSTRAINT "CHK_courier_location_source"
          CHECK ("source" IN (${sqlIn(D.location_source)})),
        CONSTRAINT "CHK_courier_location_coords"
          CHECK ("lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180),
        CONSTRAINT "CHK_courier_location_battery"
          CHECK ("battery" IS NULL OR "battery" BETWEEN 0 AND 100),
        CONSTRAINT "CHK_courier_location_accuracy"
          CHECK ("accuracy_m" IS NULL OR "accuracy_m" >= 0)
      ) PARTITION BY RANGE ("recorded_at")
    `);

    // Sxema nomi migratsiyada qotiriladi (SCHEMA_NAME bilan tekshirilgan).
    const schemaLiteral = `'${this.dispatch}'`;
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION "${this.dispatch}"."${COURIER_LOCATION_MAINTAIN_FN_309}"(
        p_days_ahead integer DEFAULT 3,
        p_retention_days integer DEFAULT 90,
        p_now timestamptz DEFAULT now()
      )
      RETURNS TABLE (action text, partition_name text, day date)
      LANGUAGE plpgsql
      AS $fn$
      DECLARE
        v_schema constant text := ${schemaLiteral};
        v_today date := (p_now AT TIME ZONE 'Asia/Tashkent')::date;
        v_cutoff date;
        v_day date;
        v_name text;
        r record;
      BEGIN
        IF p_days_ahead IS NULL OR p_days_ahead < 0 OR p_days_ahead > 31 THEN
          RAISE EXCEPTION 'courier_location_maintain: days_ahead 0..31 (berilgan: %)', p_days_ahead;
        END IF;
        IF p_retention_days IS NULL OR p_retention_days < 7 OR p_retention_days > 3650 THEN
          RAISE EXCEPTION 'courier_location_maintain: retention_days 7..3650 (berilgan: %)', p_retention_days;
        END IF;
        -- Bir vaqtda ikki chaqiruv (cron + qabul qilishdagi o'z-o'zini tiklash).
        PERFORM pg_advisory_xact_lock(hashtext(v_schema || '.courier_location_maintain'));
        PERFORM set_config('lock_timeout', '5s', true);

        -- Toshkent kuni [00:00, 24:00) — bitta bo'lim.
        FOR v_day IN
          SELECT generate_series(v_today - 1, v_today + p_days_ahead, interval '1 day')::date
        LOOP
          v_name := 'courier_location_p' || to_char(v_day, 'YYYYMMDD');
          IF to_regclass(format('%I.%I', v_schema, v_name)) IS NULL THEN
            EXECUTE format(
              'CREATE TABLE %I.%I PARTITION OF %I.courier_location FOR VALUES FROM (%L) TO (%L)',
              v_schema, v_name, v_schema,
              (v_day::timestamp AT TIME ZONE 'Asia/Tashkent'),
              ((v_day + 1)::timestamp AT TIME ZONE 'Asia/Tashkent')
            );
            action := 'created';
            partition_name := v_name;
            day := v_day;
            RETURN NEXT;
          END IF;
        END LOOP;

        -- Saqlash muddati: kun < bugun − retention — bo'lim butunligicha o'chadi.
        v_cutoff := v_today - p_retention_days;
        FOR r IN
          SELECT c.relname
            FROM pg_inherits i
            JOIN pg_class c ON c.oid = i.inhrelid
            JOIN pg_class p ON p.oid = i.inhparent
            JOIN pg_namespace n ON n.oid = p.relnamespace
           WHERE n.nspname = v_schema
             AND p.relname = 'courier_location'
             AND c.relname ~ '^courier_location_p[0-9]{8}$'
           ORDER BY c.relname
        LOOP
          v_day := to_date(substr(r.relname, 19), 'YYYYMMDD');
          IF v_day < v_cutoff THEN
            EXECUTE format('DROP TABLE %I.%I', v_schema, r.relname);
            action := 'dropped';
            partition_name := r.relname;
            day := v_day;
            RETURN NEXT;
          END IF;
        END LOOP;
      END
      $fn$
    `);
  }

  /* ─── dispatch_settings, dispatch_job, dispatch_offer, service_switch,
   *     fraud_signal ───────────────────────────────────────────────── */

  private async createDispatchTables(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('dispatch_settings')} (
        "id" BIGSERIAL PRIMARY KEY,
        "version" integer NOT NULL,
        "payload" jsonb NOT NULL DEFAULT '{}',
        "is_active" boolean NOT NULL DEFAULT false,
        "effective_from" timestamptz NOT NULL DEFAULT now(),
        "approval_id" bigint,
        "created_by" bigint,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_dispatch_settings_version" UNIQUE ("version"),
        CONSTRAINT "CHK_dispatch_settings_version" CHECK ("version" >= 1),
        CONSTRAINT "CHK_dispatch_settings_payload"
          CHECK (jsonb_typeof("payload") = 'object')
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('dispatch_job')} (
        "order_id" bigint PRIMARY KEY,
        "market_id" bigint NOT NULL,
        "priority" smallint NOT NULL DEFAULT 0,
        "status" varchar(16) NOT NULL DEFAULT 'searching',
        "mode" varchar(8) NOT NULL DEFAULT 'auto',
        "service_level" varchar(16) NOT NULL,
        "size_class" varchar(2) NOT NULL,
        "pickup_lat" ${COORD} NOT NULL,
        "pickup_lng" ${COORD} NOT NULL,
        "pickup_district_id" bigint,
        "dropoff_lat" ${COORD},
        "dropoff_lng" ${COORD},
        "dropoff_district_id" bigint,
        "cod_amount" ${MONEY} NOT NULL DEFAULT 0,
        "max_cash_exposure" ${MONEY} NOT NULL DEFAULT 0,
        "requires_thermo" boolean NOT NULL DEFAULT false,
        "attempt" integer NOT NULL DEFAULT 0,
        "radius_m" integer NOT NULL DEFAULT 3000,
        "next_action_at" timestamptz,
        "escalate_at" timestamptz,
        "escalated_at" timestamptz,
        "assigned_courier_id" bigint,
        "assigned_by" varchar(16),
        "assigned_at" timestamptz,
        "assignment_ack_due_at" timestamptz,
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_dispatch_job_status"
          CHECK ("status" IN (${sqlIn(D.job_status)})),
        CONSTRAINT "CHK_dispatch_job_mode" CHECK ("mode" IN (${sqlIn(D.job_mode)})),
        CONSTRAINT "CHK_dispatch_job_service_level"
          CHECK ("service_level" IN (${sqlIn(D.service_level)})),
        CONSTRAINT "CHK_dispatch_job_size_class"
          CHECK ("size_class" IN (${sqlIn(D.size_class)})),
        CONSTRAINT "CHK_dispatch_job_assigned_by"
          CHECK ("assigned_by" IS NULL OR "assigned_by" IN (${sqlIn(D.assigned_by)})),
        CONSTRAINT "CHK_dispatch_job_assigned"
          CHECK ("status" <> 'assigned' OR ("assigned_courier_id" IS NOT NULL AND "assigned_at" IS NOT NULL)),
        CONSTRAINT "CHK_dispatch_job_money"
          CHECK ("cod_amount" >= 0 AND "max_cash_exposure" >= 0),
        CONSTRAINT "CHK_dispatch_job_counters"
          CHECK ("attempt" >= 0 AND "radius_m" > 0 AND "version" >= 1)
      )
    `);
    // J-01: muddati kelgan ishlar (`SKIP LOCKED`).
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_dispatch_job_due"
         ON ${this.d('dispatch_job')} ("next_action_at")
         WHERE "status" IN ('searching', 'offered')`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_dispatch_job_assigned_courier"
         ON ${this.d('dispatch_job')} ("assigned_courier_id")
         WHERE "status" = 'assigned'`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('dispatch_offer')} (
        "id" BIGSERIAL PRIMARY KEY,
        "order_id" bigint NOT NULL
          REFERENCES ${this.d('dispatch_job')} ("order_id") ON DELETE CASCADE,
        "courier_id" bigint NOT NULL,
        "kind" varchar(16) NOT NULL DEFAULT 'auto',
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "attempt" integer NOT NULL DEFAULT 0,
        "sent_at" timestamptz NOT NULL DEFAULT now(),
        "expires_at" timestamptz NOT NULL,
        "responded_at" timestamptz,
        "score" jsonb,
        "earning_snapshot" jsonb,
        "reject_reason" varchar(16),
        "created_by" bigint,
        CONSTRAINT "CHK_dispatch_offer_kind" CHECK ("kind" IN (${sqlIn(D.offer_kind)})),
        CONSTRAINT "CHK_dispatch_offer_status"
          CHECK ("status" IN (${sqlIn(D.offer_status)})),
        CONSTRAINT "CHK_dispatch_offer_reject_reason"
          CHECK (
            "reject_reason" IS NULL
            OR ("status" = 'rejected' AND "reject_reason" IN (${sqlIn(D.offer_reject_reason)}))
          ),
        CONSTRAINT "CHK_dispatch_offer_expires" CHECK ("expires_at" > "sent_at"),
        CONSTRAINT "CHK_dispatch_offer_responded"
          CHECK ("status" IN ('pending', 'expired', 'cancelled') OR "responded_at" IS NOT NULL)
      )
    `);
    // Bir buyurtma bir vaqtda bitta kuryerga; kuryerda bitta ochiq taklif.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_dispatch_offer_pending_order"
         ON ${this.d('dispatch_offer')} ("order_id") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_dispatch_offer_pending_courier"
         ON ${this.d('dispatch_offer')} ("courier_id") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_dispatch_offer_courier_sent"
         ON ${this.d('dispatch_offer')} ("courier_id", "sent_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_dispatch_offer_order"
         ON ${this.d('dispatch_offer')} ("order_id", "sent_at" DESC)`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('service_switch')} (
        "id" BIGSERIAL PRIMARY KEY,
        "scope" varchar(16) NOT NULL,
        "district_id" bigint,
        "reason_internal" text NOT NULL,
        "public_text_key" varchar(64) NOT NULL,
        "started_by" bigint NOT NULL,
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "ended_by" bigint,
        "ended_at" timestamptz,
        "end_note" text,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_service_switch_scope"
          CHECK ("scope" IN (${sqlIn(D.switch_scope)})),
        CONSTRAINT "CHK_service_switch_district"
          CHECK (("scope" = 'district') = ("district_id" IS NOT NULL)),
        CONSTRAINT "CHK_service_switch_reason"
          CHECK (char_length(btrim("reason_internal")) BETWEEN 3 AND 1000),
        CONSTRAINT "CHK_service_switch_text_key"
          CHECK ("public_text_key" ~ '^[a-z][a-z0-9_]{1,63}$'),
        CONSTRAINT "CHK_service_switch_window"
          CHECK ("ended_at" IS NULL OR "ended_at" > "started_at")
      )
    `);
    // Faol pauzalar: ochiq (ended_at NULL) yoki rejalashtirilgan tugash.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_service_switch_window"
         ON ${this.d('service_switch')} ("ended_at", "started_at")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('fraud_signal')} (
        "id" BIGSERIAL PRIMARY KEY,
        "subject_type" varchar(20) NOT NULL,
        "subject_id" varchar(64) NOT NULL,
        "order_id" bigint,
        "kind" varchar(40) NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'open',
        "action" varchar(16) NOT NULL DEFAULT 'none',
        "details" jsonb NOT NULL DEFAULT '{}',
        "occurrences" integer NOT NULL DEFAULT 1,
        "detected_at" timestamptz NOT NULL DEFAULT now(),
        "last_detected_at" timestamptz NOT NULL DEFAULT now(),
        "reviewed_by" bigint,
        "reviewed_at" timestamptz,
        "review_note" text,
        CONSTRAINT "CHK_fraud_signal_subject_type"
          CHECK ("subject_type" IN (${sqlIn(D.fraud_subject_type)})),
        CONSTRAINT "CHK_fraud_signal_kind" CHECK ("kind" IN (${sqlIn(D.fraud_kind)})),
        CONSTRAINT "CHK_fraud_signal_status"
          CHECK ("status" IN (${sqlIn(D.fraud_status)})),
        CONSTRAINT "CHK_fraud_signal_action"
          CHECK ("action" IN (${sqlIn(D.fraud_action)})),
        CONSTRAINT "CHK_fraud_signal_reviewed"
          CHECK (("status" = 'open') = ("reviewed_at" IS NULL)),
        CONSTRAINT "CHK_fraud_signal_occurrences" CHECK ("occurrences" >= 1)
      )
    `);
    // Ochiq signal bittadan — takror `occurrences` + `last_detected_at`.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_fraud_signal_open"
         ON ${this.d('fraud_signal')} ("subject_type", "subject_id", "kind", (COALESCE("order_id", 0)))
         WHERE "status" = 'open'`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_fraud_signal_status_detected"
         ON ${this.d('fraud_signal')} ("status", "detected_at" DESC)`,
    );
  }

  /* ─── identity_schema: courier_profile, courier_device ─────────────── */

  private async createIdentityTables(queryRunner: QueryRunner): Promise<void> {
    const profile = this.t(this.identity, 'courier_profile');
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${profile} (
        "courier_id" bigint PRIMARY KEY,
        "employment_type" varchar(16),
        "transport" varchar(8),
        "level" smallint NOT NULL DEFAULT 1,
        "cash_limit" ${MONEY} NOT NULL DEFAULT 0,
        "home_branch_id" bigint,
        "thermo_bag_approved" boolean NOT NULL DEFAULT false,
        "sanitary_valid_until" date,
        "emergency_contact_name" varchar(128),
        "emergency_contact_phone" varchar(32),
        "pinfl_enc" text,
        "payout_card_enc" text,
        "payout_card_last4" varchar(4),
        "self_employed_status" varchar(16) NOT NULL DEFAULT 'unknown',
        "self_employed_checked_at" timestamptz,
        "staff_liability_contract" boolean NOT NULL DEFAULT false,
        "application_status" varchar(16) NOT NULL DEFAULT 'draft',
        "reject_reason" text,
        "approved_by" bigint,
        "approved_at" timestamptz,
        "status" varchar(16) NOT NULL DEFAULT 'active',
        "blocked_until" timestamptz,
        "block_reason" text,
        "guarantee_until" date,
        "acceptance_rate" numeric(5,2),
        "terminated_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_courier_profile_employment_type"
          CHECK ("employment_type" IS NULL OR "employment_type" IN (${sqlIn(I.employment_type)})),
        CONSTRAINT "CHK_courier_profile_transport"
          CHECK ("transport" IS NULL OR "transport" IN (${sqlIn(I.transport)})),
        CONSTRAINT "CHK_courier_profile_self_employed_status"
          CHECK ("self_employed_status" IN (${sqlIn(I.self_employed_status)})),
        CONSTRAINT "CHK_courier_profile_application_status"
          CHECK ("application_status" IN (${sqlIn(I.application_status)})),
        CONSTRAINT "CHK_courier_profile_status"
          CHECK ("status" IN (${sqlIn(I.profile_status)})),
        CONSTRAINT "CHK_courier_profile_approved"
          CHECK (
            "application_status" <> 'approved'
            OR ("approved_at" IS NOT NULL AND "employment_type" IS NOT NULL AND "transport" IS NOT NULL)
          ),
        CONSTRAINT "CHK_courier_profile_level" CHECK ("level" >= 1),
        CONSTRAINT "CHK_courier_profile_cash_limit" CHECK ("cash_limit" >= 0),
        CONSTRAINT "CHK_courier_profile_card_last4"
          CHECK ("payout_card_last4" IS NULL OR "payout_card_last4" ~ '^[0-9]{4}$'),
        CONSTRAINT "CHK_courier_profile_acceptance_rate"
          CHECK ("acceptance_rate" IS NULL OR "acceptance_rate" BETWEEN 0 AND 100)
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_profile_application_status"
         ON ${profile} ("application_status")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_profile_home_branch"
         ON ${profile} ("home_branch_id")`,
    );

    const device = this.t(this.identity, 'courier_device');
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${device} (
        "id" BIGSERIAL PRIMARY KEY,
        "courier_id" bigint NOT NULL,
        "device_id" varchar(128) NOT NULL,
        "platform" varchar(16) NOT NULL,
        "model" varchar(128),
        "os_version" varchar(32),
        "app_version" varchar(32),
        "fcm_token" text,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "requested_at" timestamptz NOT NULL DEFAULT now(),
        "decided_by" bigint,
        "decided_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_courier_device_courier_device" UNIQUE ("courier_id", "device_id"),
        CONSTRAINT "CHK_courier_device_platform"
          CHECK ("platform" IN (${sqlIn(I.device_platform)})),
        CONSTRAINT "CHK_courier_device_status"
          CHECK ("status" IN (${sqlIn(I.device_status)})),
        CONSTRAINT "CHK_courier_device_decided"
          CHECK ("status" = 'pending' OR "decided_at" IS NOT NULL)
      )
    `);
    // Bitta akkaunt — bitta faol (tasdiqlangan) qurilma.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_courier_device_approved"
         ON ${device} ("courier_id") WHERE "status" = 'approved'`,
    );
    // Bitta qurilma bir necha akkauntda (DP-08 signali).
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_device_device"
         ON ${device} ("device_id")`,
    );
  }

  /* ─── yordamchilar ──────────────────────────────────────────────────── */

  /** `lock_timeout` 5 s (tranzaksiya ichida, `is_local`); qaytaruvchi funksiya. */
  private async lockTimeout(
    queryRunner: QueryRunner,
  ): Promise<() => Promise<void>> {
    const [{ previous }] = (await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS previous`,
    )) as Array<{ previous: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    return async () => {
      await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
        previous,
      ]);
    };
  }
}
