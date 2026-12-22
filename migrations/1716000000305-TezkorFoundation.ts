import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor — asos (BE-01, TZ v0.2: «Rollar», 3.1; texnik dizayn 4.12,
 * 3-migratsiya + 2.4/2.5 jadvallari). Faqat QO'SHILADIGAN o'zgarishlar —
 * hub (viloyat) oqimi va mavjud jadvallarning ma'nosi o'zgarmaydi.
 *
 * 1. Rollar (Q-03). `identity_schema.admins.role` Postgres ENUM'iga 6 qiymat:
 *    `dispatcher`, `senior_dispatcher`, `finance`, `support`,
 *    `branch_cashier`, `branch_head`; `branch_schema.branch_users.role`
 *    ENUM'iga `CASHIER`, `HEAD`. Enum turi nomi `pg_attribute` orqali
 *    aniqlanadi (060 naqshi) — nom o'zgargan muhitda ham ishlaydi.
 *    `ADD VALUE IF NOT EXISTS` — qayta ishga tushirish xavfsiz. Yangi
 *    qiymatlar shu migratsiyada ISHLATILMAYDI (Postgres bitta tranzaksiyada
 *    taqiqlaydi).
 *
 * 2. `identity_schema.admins` + `legal_form` varchar(16) NULL (`yatt`,
 *    `legal`, `individual` — pilotda `individual` ilova qatlamida rad
 *    etiladi), + `inn` varchar(9) NULL (STIR, 9 raqam). Ikkalasi NULL,
 *    sukutsiz — jadval qayta yozilmaydi; `lock_timeout` 5 s (300 kabi):
 *    `admins` ga ochiq uzoq tranzaksiya bo'lsa DDL navbatda turib, loginlarni
 *    to'xtatib qo'ymaydi.
 *
 * 3. `dispatch_schema` — bo'sh sxema (jadvallar dispatch-service epikida).
 *    `scripts/init-schemas.sql` / `db-prepare.ts` ham yaratadi.
 *
 * 4. `order_schema.tezkor_settings` — deploy'siz sozlamalar (AD-02…AD-05):
 *    versiyali, guruh bo'yicha BITTA faol qator (partial UNIQUE), o'zgarish
 *    faqat 2 bosqichli tasdiq bilan (`approval_id`, UNIQUE — qo'llash
 *    idempotent). SEED: `pilot` guruhining 1-versiyasi
 *    `{"hq_couriers_only": true}` (TZ 4.12; tizim yozuvi — `created_by`,
 *    `approval_id` NULL). Faqat guruhda qator YO'Q bo'lsa yoziladi.
 *    `dispatch` — hozircha qatorsiz (kod sukuti `{}`).
 *
 * 5. `finance_schema.approval_request` — umumiy 2 bosqichli tasdiq (Q-04):
 *    `kind` va `status` CHECK bilan; `approved_by <> requested_by` (CHECK —
 *    ilova tekshiruvidan tashqari ikkinchi qatlam); `decided_by`/`decided_at`
 *    — har yakuniy o'tishda kim va qachon (tasdiq, rad, bekor);
 *    indeks (status, kind) — navbat ekrani, (entity_type, entity_id) —
 *    obyekt bo'yicha ochiq so'rov.
 *
 * Yangi bo'sh jadvallar, NULL ustunlar — pulga tegmaydi, mavjud qatorlar
 * o'zgarmaydi. Qayta yurgizish xatosiz.
 *
 * down(): shu yerda yaratilgan jadvallar, ustunlar va sxema olib tashlanadi.
 * Enum qiymatlari QOLADI (060 / 010 / 017 bilan bir xil yondashuv: Postgres'da
 * enum qiymatini o'chirish turni qayta qurishni talab qiladi).
 */
const ADMINS = '"identity_schema"."admins"';
const SETTINGS = '"order_schema"."tezkor_settings"';
const APPROVALS = '"finance_schema"."approval_request"';

export const TEZKOR_ADMIN_ROLES = [
  'dispatcher',
  'senior_dispatcher',
  'finance',
  'support',
  'branch_cashier',
  'branch_head',
] as const;
export const TEZKOR_BRANCH_USER_ROLES = ['CASHIER', 'HEAD'] as const;

const SETTINGS_GROUPS = [
  'calendar',
  'cutoff',
  'cash_deadlines',
  'registry',
  'retry',
  'geofence',
  'control_thresholds',
  'sms',
  'storage',
  'pilot',
  'dispatch',
];
const APPROVAL_KINDS = [
  't1_paid',
  'day_close',
  'compensation',
  'rollback',
  'act_close',
  'tariff_change',
  'settings_change',
  'level_config',
  'deposit_deduction',
  'courier_payout',
  'click_payme',
];
const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

const sqlIn = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(', ');

/** `schema.table.column` ENUM turiga qiymatlar (060 naqshi, jadval bo'lmasa — o'tkaziladi). */
const addEnumValuesSql = (
  schema: string,
  table: string,
  column: string,
  values: readonly string[],
) => `
  DO $$
  DECLARE role_enum regtype;
  BEGIN
    SELECT a.atttypid::regtype
    INTO role_enum
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    WHERE n.nspname = '${schema}'
      AND c.relname = '${table}'
      AND a.attname = '${column}'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND t.typtype = 'e'
    LIMIT 1;

    IF role_enum IS NOT NULL THEN
      ${values
        .map(
          (value) =>
            `EXECUTE format('ALTER TYPE %s ADD VALUE IF NOT EXISTS %L', role_enum, '${value}');`,
        )
        .join('\n      ')}
    END IF;
  END $$;
`;

export class TezkorFoundation1716000000305 implements MigrationInterface {
  name = 'TezkorFoundation1716000000305';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Rollar.
    await queryRunner.query(
      addEnumValuesSql('identity_schema', 'admins', 'role', TEZKOR_ADMIN_ROLES),
    );
    await queryRunner.query(
      addEnumValuesSql(
        'branch_schema',
        'branch_users',
        'role',
        TEZKOR_BRANCH_USER_ROLES,
      ),
    );

    // 2. admins.legal_form / admins.inn (qisqa lock_timeout bilan).
    await this.withLockTimeout(queryRunner, async () => {
      const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
        ADMINS,
      ])) as Array<{ t: string | null }>;
      if (!t) return;
      await queryRunner.query(`
        ALTER TABLE ${ADMINS}
          ADD COLUMN IF NOT EXISTS "legal_form" varchar(16) NULL
            CONSTRAINT "CHK_ADMINS_LEGAL_FORM"
            CHECK ("legal_form" IS NULL OR "legal_form" IN ('yatt', 'legal', 'individual')),
          ADD COLUMN IF NOT EXISTS "inn" varchar(9) NULL
            CONSTRAINT "CHK_ADMINS_INN"
            CHECK ("inn" IS NULL OR "inn" ~ '^[0-9]{9}$')
      `);
    });

    // 3. dispatch_schema (jadvallar — keyingi epikda).
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS "dispatch_schema"`);

    // 4. order_schema.tezkor_settings.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${SETTINGS} (
        "id" BIGSERIAL PRIMARY KEY,
        "group" varchar(32) NOT NULL,
        "version" integer NOT NULL,
        "payload" jsonb NOT NULL,
        "effective_from" timestamptz NOT NULL DEFAULT now(),
        "approval_id" bigint NULL,
        "created_by" bigint NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "is_active" boolean NOT NULL DEFAULT false,
        CONSTRAINT "CHK_TEZKOR_SETTINGS_GROUP"
          CHECK ("group" IN (${sqlIn(SETTINGS_GROUPS)})),
        CONSTRAINT "CHK_TEZKOR_SETTINGS_VERSION" CHECK ("version" > 0),
        CONSTRAINT "CHK_TEZKOR_SETTINGS_PAYLOAD_OBJECT"
          CHECK (jsonb_typeof("payload") = 'object')
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_TEZKOR_SETTINGS_ACTIVE"
        ON ${SETTINGS} ("group") WHERE "is_active"
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_TEZKOR_SETTINGS_GROUP_VERSION"
        ON ${SETTINGS} ("group", "version")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_TEZKOR_SETTINGS_APPROVAL"
        ON ${SETTINGS} ("approval_id") WHERE "approval_id" IS NOT NULL
    `);
    // Seed: pilot 1-versiya (TZ 4.12) — guruhda qator bo'lmasa.
    await queryRunner.query(`
      INSERT INTO ${SETTINGS} ("group", "version", "payload", "is_active")
      SELECT 'pilot', 1, '{"hq_couriers_only": true}'::jsonb, true
      WHERE NOT EXISTS (SELECT 1 FROM ${SETTINGS} WHERE "group" = 'pilot')
    `);

    // 5. finance_schema.approval_request.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${APPROVALS} (
        "id" BIGSERIAL PRIMARY KEY,
        "kind" varchar(32) NOT NULL,
        "entity_type" varchar(32) NOT NULL,
        "entity_id" varchar(64) NOT NULL,
        "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "reason" text NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "requested_by" bigint NOT NULL,
        "requested_at" timestamptz NOT NULL DEFAULT now(),
        "approved_by" bigint NULL,
        "approved_at" timestamptz NULL,
        "reject_reason" text NULL,
        "decided_by" bigint NULL,
        "decided_at" timestamptz NULL,
        CONSTRAINT "CHK_APPROVAL_REQUEST_KIND"
          CHECK ("kind" IN (${sqlIn(APPROVAL_KINDS)})),
        CONSTRAINT "CHK_APPROVAL_REQUEST_STATUS"
          CHECK ("status" IN (${sqlIn(APPROVAL_STATUSES)})),
        CONSTRAINT "CHK_APPROVAL_REQUEST_NOT_SELF"
          CHECK ("approved_by" IS NULL OR "approved_by" <> "requested_by"),
        CONSTRAINT "CHK_APPROVAL_REQUEST_REASON"
          CHECK (length(btrim("reason")) > 0),
        CONSTRAINT "CHK_APPROVAL_REQUEST_APPROVED"
          CHECK ("status" <> 'approved' OR ("approved_by" IS NOT NULL AND "approved_at" IS NOT NULL))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_APPROVAL_REQUEST_STATUS_KIND"
        ON ${APPROVALS} ("status", "kind")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_APPROVAL_REQUEST_ENTITY"
        ON ${APPROVALS} ("entity_type", "entity_id")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ${APPROVALS}`);
    await queryRunner.query(`DROP TABLE IF EXISTS ${SETTINGS}`);
    // Bo'sh bo'lmasa (keyingi epik jadvallari) — xato: avval ularning down'i.
    await queryRunner.query(`DROP SCHEMA IF EXISTS "dispatch_schema"`);
    await this.withLockTimeout(queryRunner, async () => {
      const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
        ADMINS,
      ])) as Array<{ t: string | null }>;
      if (!t) return;
      await queryRunner.query(`
        ALTER TABLE ${ADMINS}
          DROP COLUMN IF EXISTS "inn",
          DROP COLUMN IF EXISTS "legal_form"
      `);
    });
    // Enum qiymatlari (6 ta rol, CASHIER/HEAD) olib tashlanmaydi — yuqoriga qarang.
  }

  private async withLockTimeout(
    queryRunner: QueryRunner,
    work: () => Promise<void>,
  ): Promise<void> {
    const [{ previous }] = (await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS previous`,
    )) as Array<{ previous: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    await work();
    await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
      previous,
    ]);
  }
}
