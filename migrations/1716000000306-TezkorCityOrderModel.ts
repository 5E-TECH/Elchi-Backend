import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor — shahar buyurtmasi modeli (BE-02 PR-A; texnik dizayn v0.2
 * «Ma'lumotlar modeli» + «Statuslar», 16 status / T-01…T-27). Faqat
 * QO'SHILADIGAN o'zgarishlar: hub (viloyat) oqimi va mavjud qatorlarning
 * ma'nosi o'zgarmaydi, hech bir mavjud qator qayta yozilmaydi.
 *
 * MAVJUD KATTA JADVALLAR (hammasi `lock_timeout` 5 s ichida — ochiq uzoq
 * tranzaksiya bo'lsa DDL navbatda turib yozuvlarni to'xtatmaydi, migratsiya
 * yiqiladi va qayta yurgiziladi):
 *
 * 1. `order_schema.orders` + `delivery_mode` varchar(8) NOT NULL DEFAULT
 *    'hub'. PG 11+ da doimiy sukutli ustun — faqat katalog yozuvi (jadval
 *    qayta yozilmaydi, skan yo'q). CHECK (`hub`, `city`) `NOT VALID` bilan:
 *    mavjud qatorlar tekshirilmaydi (hammasi sukut `hub`), yangi va
 *    o'zgargan qatorlarga to'liq amal qiladi — ACCESS EXCLUSIVE ostida
 *    to'liq skan bo'lmasin. Enum emas, varchar + CHECK — `orders` dagi
 *    so'nggi ustunlar uslubi (`fulfillment_source`, 153; `created_via`).
 *    Indeks: QISMAN `IDX_orders_delivery_mode_city (market_id, "createdAt")
 *    WHERE delivery_mode = 'city'` — hub filtri (≈100% qator) indeksdan
 *    foydalanmaydi, Tezkor qatorlari esa kichik. `CONCURRENTLY` YO'Q:
 *    production kutilgan migratsiyalarni BITTA tranzaksiyada yurgizadi
 *    (scripts/db-prepare.ts). Qurish `orders` ni bir marta skanerlaydi;
 *    qulf o'sha tranzaksiyada ALTER bilan allaqachon olingan. Lokal o'lchov
 *    (PG 15, 1,5 mln qator / 722 MB): ADD COLUMN 0,4 ms, CHECK NOT VALID
 *    0,7 ms, qisman indeks ~0,15 s (issiq kesh; sovuq diskda bir necha s).
 * 2. `order_schema.order_items` + `unit_price`, `line_total` numeric(20,2),
 *    `mxik_code` varchar(17), `unit_code` varchar(16), `vat_rate`
 *    numeric(5,2), `marking_code` varchar(128), `is_discount_line` boolean —
 *    hammasi NULL, sukutsiz (katalog yozuvi). CHECK'lar `NOT VALID`.
 * 3. `catalog_schema.products` + `mxik_code`, `unit_code`, `vat_rate` (NULL),
 *    `has_marking` boolean NOT NULL DEFAULT false (doimiy sukut). Jadval
 *    bo'lmasa — o'tkaziladi (141 naqshi).
 * 4. `logistics_schema.districts` + `polygon` jsonb NULL (GeoJSON, Q-12).
 *
 * YANGI JADVALLAR (bo'sh; FK faqat bir sxema ichida):
 *  - `order_schema.pickup_point` — do'kon olish nuqtalari (M-02).
 *  - `order_schema.city_order` — `orders` bilan 1:1 (PK = FK `order_id`),
 *    16 ta `city_status`, `version` (optimistik qulf), olish/topshirish,
 *    narx qotirmasi, sirlar (xesh / `_enc`), yetkazilmadi, bekor, kutish.
 *    `market_id` — `orders.market_id` nusxasi (o'zgarmaydi): do'kon
 *    ro'yxati va `(market_id, market_order_ref)` indeksi `orders` ga
 *    tegmasdan. CHECK: terminal status ⇔ `closed_at` bor.
 *  - `city_order_status_log` — faqat qo'shiladi (UPDATE/DELETE triggeri,
 *    143 `stock_movements` naqshi); UNIQUE (order_id, version).
 *  - `city_order_photo`, `city_order_call_log`, `city_order_change`,
 *    `city_order_request` (ochiq so'rov — (order_id, kind) bo'yicha bitta),
 *    `city_order_draft`.
 *  - `logistics_schema.city_tariff_version` (versiyali, 2 bosqichli),
 *    `city_fallback_distance` (tuman → tuman, Yandex ishlamaganda),
 *    `service_area` (xizmat hududi poligoni).
 *
 * Dizayndan farqlar (qaror): fayl ustunlari `file_key` varchar(1024)
 * (file-service obyektni MinIO kaliti bilan aniqlaydi, `file_id` yo'q);
 * `city_order_status_log` + `transition_id`, `version`; koordinatalar
 * numeric(9,6). Finance / dispatch / identity Tezkor jadvallari — keyingi
 * epiklarda.
 *
 * `IF NOT EXISTS` / mavjudlik tekshiruvi — qayta yurgizish xatosiz.
 *
 * down(): shu yerda yaratilgan jadvallar, trigger funksiyasi, indeks,
 * cheklovlar va ustunlar olib tashlanadi. `delivery_mode = 'city'` qator
 * bo'lsa — TO'XTAYDI: ustun o'chsa Tezkor buyurtmalari hub ro'yxatlariga
 * `new` holatida qo'shilib ketardi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export const CITY_STATUSES_306 = [
  'created',
  'searching',
  'escalated',
  'assigned',
  'at_pickup',
  'pickup_failed',
  'picked_up',
  'at_dropoff',
  'delivered',
  'failed',
  'returning',
  'returned',
  'in_storage',
  'cancelled',
  'lost',
  'replaced',
] as const;
export const CITY_TERMINAL_STATUSES_306 = [
  'delivered',
  'returned',
  'cancelled',
  'lost',
  'replaced',
] as const;
export const CITY_TRANSITION_IDS_306 = Array.from(
  { length: 27 },
  (_, index) => `T-${String(index + 1).padStart(2, '0')}`,
);
export const CITY_ACTOR_ROLES_306 = [
  'system',
  'market',
  'courier',
  'dispatcher',
  'senior_dispatcher',
  'finance',
  'branch_cashier',
] as const;

export const CITY_ORDER_ENUMS_306 = {
  delivery_mode: ['hub', 'city'],
  service_level: ['standard', 'express'],
  size_class: ['S', 'M', 'L'],
  pickup_kind: ['market_point', 'branch'],
  recipient_lang: ['uz', 'ru'],
  geo_source: ['pin', 'map_link', 'coords', 'geocoder'],
  payment_method: ['cash', 'prepaid', 'card_qr', 'online'],
  fee_payer: ['market', 'recipient'],
  price_source: ['yandex', 'fallback_table', 'straight_line', 'manual'],
  on_fail: ['return_same_day', 'retry_next_day'],
  received_by: ['recipient', 'other'],
  delivered_via: ['code', 'dispatcher_permission', 'dispatcher_phone'],
  fail_reason: [
    'no_answer',
    'wait_exceeded',
    'refused',
    'cannot_pay',
    'wrong_address',
    'amount_dispute',
    'damaged',
    'other_time',
    'safety',
    'other',
  ],
  fail_sub_reason: [
    'size_or_model',
    'quality_defect',
    'wrong_item',
    'price_differs',
    'changed_mind',
    'not_ordered',
    'open_check_denied',
  ],
  culprit: ['none', 'market', 'courier', 'elchi', 'recipient'],
  photo_kind: [
    'pickup_item',
    'pickup_package',
    'pickup_problem',
    'delivery',
    'fail',
    'return',
    'storage_in',
    'storage_out',
    'courier_takeover',
    'permission',
  ],
  call_source: ['app_tap', 'telephony'],
  change_kind: [
    'address',
    'pin',
    'phone',
    'name',
    'items',
    'cod_decrease',
    'size',
    'service_level',
    'note',
  ],
  change_status: ['applied', 'pending_market', 'rejected', 'expired'],
  request_kind: [
    'courier_not_found',
    'pickup_problem',
    'wait_or_return',
    'pin_far',
    'cancel_request',
    'cod_dispute',
    'storage_choice',
    'retry_confirm',
  ],
  request_channel: ['telegram', 'cabinet', 'dispatcher', 'default'],
  tariff_status: ['pending', 'approved', 'rejected', 'cancelled'],
} as const;

export const CITY_ORDER_TABLES_306 = [
  'pickup_point',
  'city_order',
  'city_order_status_log',
  'city_order_photo',
  'city_order_call_log',
  'city_order_change',
  'city_order_request',
  'city_order_draft',
] as const;
export const CITY_LOGISTICS_TABLES_306 = [
  'city_tariff_version',
  'city_fallback_distance',
  'service_area',
] as const;

const sqlIn = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(', ');

const E = CITY_ORDER_ENUMS_306;
const MONEY = 'numeric(20,2)';
const COORD = 'numeric(9,6)';

export class TezkorCityOrderModel1716000000306 implements MigrationInterface {
  name = 'TezkorCityOrderModel1716000000306';

  private readonly order: string;
  private readonly catalog: string;
  private readonly logistics: string;

  constructor(
    orderSchema = 'order_schema',
    catalogSchema = 'catalog_schema',
    logisticsSchema = 'logistics_schema',
  ) {
    for (const schema of [orderSchema, catalogSchema, logisticsSchema]) {
      if (!SCHEMA_NAME.test(schema)) {
        throw new Error(`TezkorCityOrderModel: noto'g'ri sxema: ${schema}`);
      }
    }
    this.order = orderSchema;
    this.catalog = catalogSchema;
    this.logistics = logisticsSchema;
  }

  private t(schema: string, table: string): string {
    return `"${schema}"."${table}"`;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await this.alterExistingTables(queryRunner);
    await this.createOrderTables(queryRunner);
    await this.createLogisticsTables(queryRunner);
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const orders = this.t(this.order, 'orders');
    const [{ city }] = (await queryRunner.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'orders'
            AND column_name = 'delivery_mode'
       ) AS city`,
      [this.order],
    )) as Array<{ city: boolean }>;
    if (city) {
      const [{ n }] = (await queryRunner.query(
        `SELECT count(*)::int AS n FROM ${orders} WHERE "delivery_mode" = 'city'`,
      )) as Array<{ n: number }>;
      if (n > 0) {
        throw new Error(
          `TezkorCityOrderModel down: ${n} ta Tezkor (delivery_mode = 'city') buyurtma bor — ustun o'chsa ular hub ro'yxatlariga qo'shilib ketadi. Avval ularni yoping/ko'chiring.`,
        );
      }
    }

    const restore = await this.lockTimeout(queryRunner);
    for (const table of [...CITY_LOGISTICS_TABLES_306].reverse()) {
      await queryRunner.query(
        `DROP TABLE IF EXISTS ${this.t(this.logistics, table)}`,
      );
    }
    for (const table of [...CITY_ORDER_TABLES_306].reverse()) {
      await queryRunner.query(
        `DROP TABLE IF EXISTS ${this.t(this.order, table)}`,
      );
    }
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS "${this.order}"."city_order_status_log_append_only"()`,
    );

    if (await this.tableExists(queryRunner, this.logistics, 'districts')) {
      await queryRunner.query(`
        ALTER TABLE ${this.t(this.logistics, 'districts')}
          DROP CONSTRAINT IF EXISTS "CHK_districts_polygon",
          DROP COLUMN IF EXISTS "polygon"
      `);
    }
    if (await this.tableExists(queryRunner, this.catalog, 'products')) {
      await queryRunner.query(`
        ALTER TABLE ${this.t(this.catalog, 'products')}
          DROP CONSTRAINT IF EXISTS "CHK_products_mxik_code",
          DROP CONSTRAINT IF EXISTS "CHK_products_vat_rate",
          DROP COLUMN IF EXISTS "has_marking",
          DROP COLUMN IF EXISTS "vat_rate",
          DROP COLUMN IF EXISTS "unit_code",
          DROP COLUMN IF EXISTS "mxik_code"
      `);
    }
    await queryRunner.query(`
      ALTER TABLE ${this.t(this.order, 'order_items')}
        DROP CONSTRAINT IF EXISTS "CHK_order_items_mxik_code",
        DROP CONSTRAINT IF EXISTS "CHK_order_items_vat_rate",
        DROP COLUMN IF EXISTS "is_discount_line",
        DROP COLUMN IF EXISTS "marking_code",
        DROP COLUMN IF EXISTS "vat_rate",
        DROP COLUMN IF EXISTS "unit_code",
        DROP COLUMN IF EXISTS "mxik_code",
        DROP COLUMN IF EXISTS "line_total",
        DROP COLUMN IF EXISTS "unit_price"
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.order}"."IDX_orders_delivery_mode_city"`,
    );
    await queryRunner.query(`
      ALTER TABLE ${orders}
        DROP CONSTRAINT IF EXISTS "CHK_orders_delivery_mode",
        DROP COLUMN IF EXISTS "delivery_mode"
    `);
    await restore();
  }

  /* ─── 1–4: mavjud jadvallar ─────────────────────────────────────────── */

  private async alterExistingTables(queryRunner: QueryRunner): Promise<void> {
    const orders = this.t(this.order, 'orders');
    await queryRunner.query(`
      ALTER TABLE ${orders}
        ADD COLUMN IF NOT EXISTS "delivery_mode" varchar(8) NOT NULL DEFAULT 'hub'
    `);
    await this.addCheckNotValid(
      queryRunner,
      this.order,
      'orders',
      'CHK_orders_delivery_mode',
      `"delivery_mode" IN (${sqlIn(E.delivery_mode)})`,
    );
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_orders_delivery_mode_city"
        ON ${orders} ("market_id", "createdAt")
        WHERE "delivery_mode" = 'city'
    `);

    await queryRunner.query(`
      ALTER TABLE ${this.t(this.order, 'order_items')}
        ADD COLUMN IF NOT EXISTS "unit_price" ${MONEY} NULL,
        ADD COLUMN IF NOT EXISTS "line_total" ${MONEY} NULL,
        ADD COLUMN IF NOT EXISTS "mxik_code" varchar(17) NULL,
        ADD COLUMN IF NOT EXISTS "unit_code" varchar(16) NULL,
        ADD COLUMN IF NOT EXISTS "vat_rate" numeric(5,2) NULL,
        ADD COLUMN IF NOT EXISTS "marking_code" varchar(128) NULL,
        ADD COLUMN IF NOT EXISTS "is_discount_line" boolean NULL
    `);
    await this.addCheckNotValid(
      queryRunner,
      this.order,
      'order_items',
      'CHK_order_items_vat_rate',
      `"vat_rate" IS NULL OR ("vat_rate" >= 0 AND "vat_rate" <= 100)`,
    );
    await this.addCheckNotValid(
      queryRunner,
      this.order,
      'order_items',
      'CHK_order_items_mxik_code',
      `"mxik_code" IS NULL OR "mxik_code" ~ '^[0-9]{17}$'`,
    );

    if (await this.tableExists(queryRunner, this.catalog, 'products')) {
      await queryRunner.query(`
        ALTER TABLE ${this.t(this.catalog, 'products')}
          ADD COLUMN IF NOT EXISTS "mxik_code" varchar(17) NULL,
          ADD COLUMN IF NOT EXISTS "unit_code" varchar(16) NULL,
          ADD COLUMN IF NOT EXISTS "vat_rate" numeric(5,2) NULL,
          ADD COLUMN IF NOT EXISTS "has_marking" boolean NOT NULL DEFAULT false
      `);
      await this.addCheckNotValid(
        queryRunner,
        this.catalog,
        'products',
        'CHK_products_vat_rate',
        `"vat_rate" IS NULL OR ("vat_rate" >= 0 AND "vat_rate" <= 100)`,
      );
      await this.addCheckNotValid(
        queryRunner,
        this.catalog,
        'products',
        'CHK_products_mxik_code',
        `"mxik_code" IS NULL OR "mxik_code" ~ '^[0-9]{17}$'`,
      );
    }

    if (await this.tableExists(queryRunner, this.logistics, 'districts')) {
      await queryRunner.query(`
        ALTER TABLE ${this.t(this.logistics, 'districts')}
          ADD COLUMN IF NOT EXISTS "polygon" jsonb NULL
      `);
      await this.addCheckNotValid(
        queryRunner,
        this.logistics,
        'districts',
        'CHK_districts_polygon',
        `"polygon" IS NULL OR jsonb_typeof("polygon") = 'object'`,
      );
    }
  }

  /* ─── order_schema yangi jadvallar ───────────────────────────────────── */

  private async createOrderTables(queryRunner: QueryRunner): Promise<void> {
    const orders = this.t(this.order, 'orders');
    const pickupPoint = this.t(this.order, 'pickup_point');
    const cityOrder = this.t(this.order, 'city_order');
    const statusLog = this.t(this.order, 'city_order_status_log');
    const photo = this.t(this.order, 'city_order_photo');
    const callLog = this.t(this.order, 'city_order_call_log');
    const change = this.t(this.order, 'city_order_change');
    const request = this.t(this.order, 'city_order_request');
    const draft = this.t(this.order, 'city_order_draft');
    const ix = (name: string) => `"${name}"`;

    // pickup_point — do'kon va ombor nuqtalari (M-02).
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${pickupPoint} (
        "id" BIGSERIAL PRIMARY KEY,
        "market_id" bigint NOT NULL,
        "name" varchar(128) NOT NULL,
        "address" varchar(500) NOT NULL,
        "lat" ${COORD} NOT NULL,
        "lng" ${COORD} NOT NULL,
        "landmark" varchar(500) NULL,
        "work_hours" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "contact_name" varchar(128) NULL,
        "contact_phone" varchar(20) NULL,
        "contact_tg_chat_id" varchar(64) NULL,
        "tg_linked_at" timestamptz NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "deleted_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_pickup_point_lat" CHECK ("lat" BETWEEN -90 AND 90),
        CONSTRAINT "CHK_pickup_point_lng" CHECK ("lng" BETWEEN -180 AND 180),
        CONSTRAINT "CHK_pickup_point_work_hours"
          CHECK (jsonb_typeof("work_hours") = 'object')
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_pickup_point_market')}
        ON ${pickupPoint} ("market_id") WHERE "deleted_at" IS NULL
    `);

    // city_order — orders bilan 1:1.
    const terminal = sqlIn(CITY_TERMINAL_STATUSES_306);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${cityOrder} (
        "order_id" bigint PRIMARY KEY
          CONSTRAINT "FK_city_order_order" REFERENCES ${orders} ("id") ON DELETE CASCADE,
        "market_id" bigint NOT NULL,
        -- Holat
        "city_status" varchar(16) NOT NULL DEFAULT 'created',
        "version" integer NOT NULL DEFAULT 1,
        "closed_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        -- Xizmat
        "service_level" varchar(16) NOT NULL DEFAULT 'standard',
        "size_class" varchar(1) NOT NULL,
        "is_food" boolean NOT NULL DEFAULT false,
        "is_fragile" boolean NOT NULL DEFAULT false,
        "keep_upright" boolean NOT NULL DEFAULT false,
        "can_open" boolean NOT NULL DEFAULT false,
        "courier_note" varchar(500) NULL,
        "market_order_ref" varchar(64) NULL,
        -- Olish
        "pickup_kind" varchar(16) NOT NULL DEFAULT 'market_point',
        "pickup_point_id" bigint NULL
          CONSTRAINT "FK_city_order_pickup_point" REFERENCES ${pickupPoint} ("id"),
        "pickup_branch_id" bigint NULL,
        "pickup_free_wait_until" timestamptz NULL,
        "pickup_waiting_fee" ${MONEY} NOT NULL DEFAULT 0,
        -- Oluvchi
        "recipient_name" varchar(128) NOT NULL,
        "recipient_phone" varchar(20) NOT NULL,
        "recipient_phone2" varchar(20) NULL,
        "recipient_lang" varchar(2) NOT NULL DEFAULT 'uz',
        "dropoff_lat" ${COORD} NOT NULL,
        "dropoff_lng" ${COORD} NOT NULL,
        "dropoff_address" varchar(500) NOT NULL,
        "dropoff_landmark" varchar(500) NULL,
        "entrance" varchar(16) NULL,
        "floor" varchar(16) NULL,
        "apartment" varchar(16) NULL,
        "intercom" varchar(32) NULL,
        "dropoff_district_id" bigint NULL,
        "geo_source" varchar(16) NOT NULL,
        -- To'lov
        "payment_method" varchar(16) NOT NULL,
        "fee_payer" varchar(16) NOT NULL,
        "cod_amount" ${MONEY} NOT NULL DEFAULT 0,
        "declared_value" ${MONEY} NOT NULL DEFAULT 0,
        "prohibited_confirmed_at" timestamptz NOT NULL,
        -- Narx
        "route_distance_m" integer NULL,
        "quoted_fee" ${MONEY} NOT NULL,
        "fee_breakdown" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "tariff_version_id" bigint NULL,
        "price_source" varchar(16) NOT NULL,
        "price_needs_review" boolean NOT NULL DEFAULT false,
        "price_reviewed_at" timestamptz NULL,
        -- Istisno siyosati
        "on_fail" varchar(16) NOT NULL DEFAULT 'return_same_day',
        "attempt_no" smallint NOT NULL DEFAULT 1,
        "replaced_order_id" bigint NULL
          CONSTRAINT "FK_city_order_replaced" REFERENCES ${cityOrder} ("order_id"),
        "retry_confirm_deadline_at" timestamptz NULL,
        "retry_confirmed_at" timestamptz NULL,
        "retry_confirmed_by" bigint NULL,
        -- Biriktirish
        "assigned_courier_id" bigint NULL,
        "assigned_at" timestamptz NULL,
        "assignment_ack_at" timestamptz NULL,
        "courier_earning_snapshot" jsonb NULL,
        "eta_pickup_at" timestamptz NULL,
        "eta_dropoff_at" timestamptz NULL,
        "sla_due_at" timestamptz NULL,
        -- Sirlar (faqat xesh yoki shifrlangan _enc)
        "tracking_token_hash" varchar(128) NOT NULL,
        "tracking_expires_at" timestamptz NULL,
        "handover_code_hash" varchar(128) NULL,
        "code_sent_at" timestamptz NULL,
        "code_resend_count" smallint NOT NULL DEFAULT 0,
        "handover_attempts" smallint NOT NULL DEFAULT 0,
        "code_blocked_at" timestamptz NULL,
        "pickup_pin_enc" text NULL,
        "return_pin_enc" text NULL,
        "label_qr_token" varchar(64) NULL,
        -- Topshirish
        "cash_confirmed_at" timestamptz NULL,
        "recipient_given_amount" ${MONEY} NULL,
        "cod_ack_at" timestamptz NULL,
        "received_by" varchar(16) NULL,
        "receiver_name" varchar(128) NULL,
        "receiver_relation" varchar(64) NULL,
        "delivered_at" timestamptz NULL,
        "delivered_via" varchar(32) NULL,
        "permission_id" bigint NULL,
        -- Yetkazilmadi
        "fail_reason" varchar(32) NULL,
        "fail_sub_reason" varchar(32) NULL,
        "fail_comment" text NULL,
        "failed_at" timestamptz NULL,
        "culprit" varchar(16) NULL,
        "fail_confirmed_by" bigint NULL,
        -- Qaytarish va saqlash
        "return_requested_at" timestamptz NULL,
        "returned_at" timestamptz NULL,
        "storage_item_id" bigint NULL,
        "lost_incident_id" bigint NULL,
        "lost_act_no" varchar(32) NULL,
        -- Bekor
        "cancelled_reason" text NULL,
        "cancelled_by_role" varchar(32) NULL,
        "cancel_fee" ${MONEY} NULL,
        -- Kutish (oluvchi)
        "free_wait_until" timestamptz NULL,
        "dropoff_waiting_fee" ${MONEY} NOT NULL DEFAULT 0,

        CONSTRAINT "CHK_city_order_status"
          CHECK ("city_status" IN (${sqlIn(CITY_STATUSES_306)})),
        CONSTRAINT "CHK_city_order_closed"
          CHECK (("city_status" IN (${terminal})) = ("closed_at" IS NOT NULL)),
        CONSTRAINT "CHK_city_order_version" CHECK ("version" > 0),
        CONSTRAINT "CHK_city_order_service_level"
          CHECK ("service_level" IN (${sqlIn(E.service_level)})),
        CONSTRAINT "CHK_city_order_size_class"
          CHECK ("size_class" IN (${sqlIn(E.size_class)})),
        CONSTRAINT "CHK_city_order_pickup_kind"
          CHECK ("pickup_kind" IN (${sqlIn(E.pickup_kind)})),
        CONSTRAINT "CHK_city_order_pickup_source" CHECK (
          ("pickup_kind" = 'market_point' AND "pickup_point_id" IS NOT NULL)
          OR ("pickup_kind" = 'branch' AND "pickup_branch_id" IS NOT NULL)
        ),
        CONSTRAINT "CHK_city_order_recipient_lang"
          CHECK ("recipient_lang" IN (${sqlIn(E.recipient_lang)})),
        CONSTRAINT "CHK_city_order_dropoff_lat" CHECK ("dropoff_lat" BETWEEN -90 AND 90),
        CONSTRAINT "CHK_city_order_dropoff_lng" CHECK ("dropoff_lng" BETWEEN -180 AND 180),
        CONSTRAINT "CHK_city_order_geo_source"
          CHECK ("geo_source" IN (${sqlIn(E.geo_source)})),
        CONSTRAINT "CHK_city_order_payment_method"
          CHECK ("payment_method" IN (${sqlIn(E.payment_method)})),
        CONSTRAINT "CHK_city_order_fee_payer"
          CHECK ("fee_payer" IN (${sqlIn(E.fee_payer)})),
        CONSTRAINT "CHK_city_order_money" CHECK (
          "cod_amount" >= 0 AND "declared_value" >= 0 AND "quoted_fee" >= 0
          AND "pickup_waiting_fee" >= 0 AND "dropoff_waiting_fee" >= 0
          AND ("cancel_fee" IS NULL OR "cancel_fee" >= 0)
          AND ("recipient_given_amount" IS NULL OR "recipient_given_amount" >= 0)
        ),
        CONSTRAINT "CHK_city_order_route_distance"
          CHECK ("route_distance_m" IS NULL OR "route_distance_m" >= 0),
        CONSTRAINT "CHK_city_order_fee_breakdown"
          CHECK (jsonb_typeof("fee_breakdown") = 'object'),
        CONSTRAINT "CHK_city_order_price_source"
          CHECK ("price_source" IN (${sqlIn(E.price_source)})),
        CONSTRAINT "CHK_city_order_on_fail"
          CHECK ("on_fail" IN (${sqlIn(E.on_fail)})),
        CONSTRAINT "CHK_city_order_attempt_no" CHECK ("attempt_no" >= 1),
        CONSTRAINT "CHK_city_order_not_self_replaced"
          CHECK ("replaced_order_id" IS NULL OR "replaced_order_id" <> "order_id"),
        CONSTRAINT "CHK_city_order_code_counters"
          CHECK ("code_resend_count" >= 0 AND "handover_attempts" >= 0),
        CONSTRAINT "CHK_city_order_received_by"
          CHECK ("received_by" IS NULL OR "received_by" IN (${sqlIn(E.received_by)})),
        CONSTRAINT "CHK_city_order_receiver_name"
          CHECK ("received_by" IS DISTINCT FROM 'other' OR "receiver_name" IS NOT NULL),
        CONSTRAINT "CHK_city_order_delivered_via"
          CHECK ("delivered_via" IS NULL OR "delivered_via" IN (${sqlIn(E.delivered_via)})),
        CONSTRAINT "CHK_city_order_fail_reason"
          CHECK ("fail_reason" IS NULL OR "fail_reason" IN (${sqlIn(E.fail_reason)})),
        CONSTRAINT "CHK_city_order_fail_sub_reason" CHECK (
          "fail_sub_reason" IS NULL
          OR ("fail_reason" IS NOT DISTINCT FROM 'refused'
              AND "fail_sub_reason" IN (${sqlIn(E.fail_sub_reason)}))
        ),
        CONSTRAINT "CHK_city_order_culprit"
          CHECK ("culprit" IS NULL OR "culprit" IN (${sqlIn(E.culprit)}))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_status_active')}
        ON ${cityOrder} ("city_status", "created_at") WHERE "closed_at" IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_courier_active')}
        ON ${cityOrder} ("assigned_courier_id")
        WHERE "closed_at" IS NULL AND "assigned_courier_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_replaced')}
        ON ${cityOrder} ("replaced_order_id") WHERE "replaced_order_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_market_ref')}
        ON ${cityOrder} ("market_id", "market_order_ref")
        WHERE "market_order_ref" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_market_created')}
        ON ${cityOrder} ("market_id", "created_at" DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_pickup_point')}
        ON ${cityOrder} ("pickup_point_id") WHERE "pickup_point_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${ix('UQ_city_order_tracking_token')}
        ON ${cityOrder} ("tracking_token_hash")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${ix('UQ_city_order_label_qr')}
        ON ${cityOrder} ("label_qr_token") WHERE "label_qr_token" IS NOT NULL
    `);

    // city_order_status_log — faqat qo'shiladi.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${statusLog} (
        "id" BIGSERIAL PRIMARY KEY,
        "order_id" bigint NOT NULL
          CONSTRAINT "FK_city_order_status_log_order" REFERENCES ${cityOrder} ("order_id"),
        "transition_id" varchar(8) NOT NULL,
        "from_status" varchar(16) NULL,
        "to_status" varchar(16) NOT NULL,
        "version" integer NOT NULL,
        "actor_id" bigint NULL,
        "actor_role" varchar(32) NOT NULL,
        "reason_code" varchar(64) NULL,
        "comment" text NULL,
        "lat" ${COORD} NULL,
        "lng" ${COORD} NULL,
        "accuracy_m" integer NULL,
        "device_time" timestamptz NULL,
        "request_id" varchar(64) NULL,
        "meta" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_city_order_status_log_transition"
          CHECK ("transition_id" IN (${sqlIn(CITY_TRANSITION_IDS_306)})),
        CONSTRAINT "CHK_city_order_status_log_from"
          CHECK ("from_status" IS NULL OR "from_status" IN (${sqlIn(CITY_STATUSES_306)})),
        CONSTRAINT "CHK_city_order_status_log_to"
          CHECK ("to_status" IN (${sqlIn(CITY_STATUSES_306)})),
        CONSTRAINT "CHK_city_order_status_log_actor"
          CHECK ("actor_role" IN (${sqlIn(CITY_ACTOR_ROLES_306)})),
        CONSTRAINT "CHK_city_order_status_log_version" CHECK ("version" > 0),
        CONSTRAINT "CHK_city_order_status_log_gps" CHECK (
          ("lat" IS NULL) = ("lng" IS NULL)
          AND ("lat" IS NULL OR ("lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180))
        ),
        CONSTRAINT "CHK_city_order_status_log_meta"
          CHECK (jsonb_typeof("meta") = 'object')
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${ix('UQ_city_order_status_log_version')}
        ON ${statusLog} ("order_id", "version")
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION "${this.order}"."city_order_status_log_append_only"()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'city_order_status_log faqat qo''shiladi (% taqiqlangan)', TG_OP
          USING ERRCODE = '55000';
      END
      $$
    `);
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS "TRG_city_order_status_log_append_only" ON ${statusLog}
    `);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_city_order_status_log_append_only"
        BEFORE UPDATE OR DELETE ON ${statusLog}
        FOR EACH ROW EXECUTE FUNCTION "${this.order}"."city_order_status_log_append_only"()
    `);

    // city_order_photo — fayl file-service'da (MinIO kaliti).
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${photo} (
        "id" BIGSERIAL PRIMARY KEY,
        "order_id" bigint NOT NULL
          CONSTRAINT "FK_city_order_photo_order" REFERENCES ${cityOrder} ("order_id") ON DELETE CASCADE,
        "kind" varchar(32) NOT NULL,
        "file_key" varchar(1024) NOT NULL,
        "courier_id" bigint NULL,
        "lat" ${COORD} NULL,
        "lng" ${COORD} NULL,
        "taken_at" timestamptz NULL,
        "uploaded_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_city_order_photo_kind"
          CHECK ("kind" IN (${sqlIn(E.photo_kind)}))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_photo_order')}
        ON ${photo} ("order_id", "kind")
    `);

    // city_order_call_log — 2-qo'ng'iroqdan keyin avtomatik SMS (E-09).
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${callLog} (
        "id" BIGSERIAL PRIMARY KEY,
        "order_id" bigint NOT NULL
          CONSTRAINT "FK_city_order_call_log_order" REFERENCES ${cityOrder} ("order_id") ON DELETE CASCADE,
        "courier_id" bigint NOT NULL,
        "tapped_at" timestamptz NOT NULL,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "source" varchar(16) NOT NULL,
        "duration_s" integer NULL,
        CONSTRAINT "CHK_city_order_call_log_source"
          CHECK ("source" IN (${sqlIn(E.call_source)})),
        CONSTRAINT "CHK_city_order_call_log_duration"
          CHECK ("duration_s" IS NULL OR "duration_s" >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_call_log_order')}
        ON ${callLog} ("order_id", "tapped_at")
    `);

    // city_order_change — tahrirlar, pin surish, narx qayta hisobi.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${change} (
        "id" BIGSERIAL PRIMARY KEY,
        "order_id" bigint NOT NULL
          CONSTRAINT "FK_city_order_change_order" REFERENCES ${cityOrder} ("order_id") ON DELETE CASCADE,
        "kind" varchar(16) NOT NULL,
        "old" jsonb NULL,
        "new" jsonb NULL,
        "price_delta" ${MONEY} NULL,
        "reason" text NULL,
        "actor_id" bigint NULL,
        "actor_role" varchar(32) NOT NULL,
        "status" varchar(16) NOT NULL,
        "decided_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_city_order_change_kind"
          CHECK ("kind" IN (${sqlIn(E.change_kind)})),
        CONSTRAINT "CHK_city_order_change_status"
          CHECK ("status" IN (${sqlIn(E.change_status)}))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_change_order')}
        ON ${change} ("order_id", "created_at")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_change_pending')}
        ON ${change} ("created_at") WHERE "status" = 'pending_market'
    `);

    // city_order_request — do'kon tanlovlari va «javob kelmasa» (J-05).
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${request} (
        "id" BIGSERIAL PRIMARY KEY,
        "order_id" bigint NOT NULL
          CONSTRAINT "FK_city_order_request_order" REFERENCES ${cityOrder} ("order_id") ON DELETE CASCADE,
        "kind" varchar(32) NOT NULL,
        "options" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "chosen" varchar(64) NULL,
        "chosen_by" bigint NULL,
        "channel" varchar(16) NULL,
        "deadline_at" timestamptz NULL,
        "default_action" varchar(64) NULL,
        "tg_message_ref" varchar(128) NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "resolved_at" timestamptz NULL,
        CONSTRAINT "CHK_city_order_request_kind"
          CHECK ("kind" IN (${sqlIn(E.request_kind)})),
        CONSTRAINT "CHK_city_order_request_channel"
          CHECK ("channel" IS NULL OR "channel" IN (${sqlIn(E.request_channel)})),
        CONSTRAINT "CHK_city_order_request_options"
          CHECK (jsonb_typeof("options") = 'array'),
        CONSTRAINT "CHK_city_order_request_resolved"
          CHECK ("resolved_at" IS NULL OR ("chosen" IS NOT NULL AND "channel" IS NOT NULL))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${ix('UQ_city_order_request_open')}
        ON ${request} ("order_id", "kind") WHERE "resolved_at" IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_request_deadline')}
        ON ${request} ("deadline_at")
        WHERE "resolved_at" IS NULL AND "deadline_at" IS NOT NULL
    `);

    // city_order_draft — qoralamalar (M-19), avtomatik yuborilmaydi.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${draft} (
        "id" BIGSERIAL PRIMARY KEY,
        "market_id" bigint NOT NULL,
        "payload" jsonb NOT NULL,
        "created_by" bigint NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "reminded_at" timestamptz NULL,
        "submitted_order_id" bigint NULL
          CONSTRAINT "FK_city_order_draft_submitted" REFERENCES ${cityOrder} ("order_id") ON DELETE SET NULL,
        CONSTRAINT "CHK_city_order_draft_payload"
          CHECK (jsonb_typeof("payload") = 'object')
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS ${ix('IDX_city_order_draft_market_open')}
        ON ${draft} ("market_id", "created_at") WHERE "submitted_order_id" IS NULL
    `);
  }

  /* ─── logistics_schema yangi jadvallar ───────────────────────────────── */

  private async createLogisticsTables(queryRunner: QueryRunner): Promise<void> {
    const tariff = this.t(this.logistics, 'city_tariff_version');
    const fallback = this.t(this.logistics, 'city_fallback_distance');
    const area = this.t(this.logistics, 'service_area');
    const districts = this.t(this.logistics, 'districts');
    const hasDistricts = await this.tableExists(
      queryRunner,
      this.logistics,
      'districts',
    );

    // city_tariff_version — `city_km` tarifi, versiyali, 2 bosqichli (AD-02).
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${tariff} (
        "id" BIGSERIAL PRIMARY KEY,
        "version" integer NOT NULL,
        "effective_from" timestamptz NOT NULL,
        "params" jsonb NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "approval_id" bigint NULL,
        "created_by" bigint NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_city_tariff_version_version" CHECK ("version" > 0),
        CONSTRAINT "CHK_city_tariff_version_status"
          CHECK ("status" IN (${sqlIn(E.tariff_status)})),
        CONSTRAINT "CHK_city_tariff_version_params"
          CHECK (jsonb_typeof("params") = 'object')
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_city_tariff_version_version"
        ON ${tariff} ("version")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_city_tariff_version_approval"
        ON ${tariff} ("approval_id") WHERE "approval_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_city_tariff_version_current"
        ON ${tariff} ("effective_from" DESC, "id" DESC) WHERE "status" = 'approved'
    `);

    // city_fallback_distance — Yandex ishlamaganda tuman → tuman masofasi (Q-14).
    const districtFk = (name: string) =>
      hasDistricts
        ? `CONSTRAINT "${name}" REFERENCES ${districts} ("id") ON DELETE CASCADE`
        : '';
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${fallback} (
        "from_district_id" bigint NOT NULL ${districtFk('FK_city_fallback_distance_from')},
        "to_district_id" bigint NOT NULL ${districtFk('FK_city_fallback_distance_to')},
        "distance_m" integer NOT NULL,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_city_fallback_distance" PRIMARY KEY ("from_district_id", "to_district_id"),
        CONSTRAINT "CHK_city_fallback_distance_m" CHECK ("distance_m" > 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_city_fallback_distance_to"
        ON ${fallback} ("to_district_id")
    `);

    // service_area — Tezkor xizmat hududi (GeoJSON poligon, AD-04, Q13).
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${area} (
        "id" BIGSERIAL PRIMARY KEY,
        "name" varchar(128) NOT NULL,
        "polygon" jsonb NOT NULL,
        "max_distance_km" numeric(6,2) NULL,
        "is_active" boolean NOT NULL DEFAULT false,
        "version" integer NOT NULL DEFAULT 1,
        "created_by" bigint NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_service_area_polygon" CHECK (jsonb_typeof("polygon") = 'object'),
        CONSTRAINT "CHK_service_area_max_distance"
          CHECK ("max_distance_km" IS NULL OR "max_distance_km" > 0),
        CONSTRAINT "CHK_service_area_version" CHECK ("version" > 0)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_service_area_name_version"
        ON ${area} ("name", "version")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_service_area_active"
        ON ${area} ("id") WHERE "is_active"
    `);
  }

  /* ─── yordamchilar ──────────────────────────────────────────────────── */

  private async tableExists(
    queryRunner: QueryRunner,
    schema: string,
    table: string,
  ): Promise<boolean> {
    const [{ reg }] = (await queryRunner.query(
      `SELECT to_regclass($1) AS reg`,
      [this.t(schema, table)],
    )) as Array<{ reg: string | null }>;
    return Boolean(reg);
  }

  /**
   * CHECK `NOT VALID` — mavjud qatorlar skan qilinmaydi (katta jadval
   * ACCESS EXCLUSIVE ostida). Yangi/o'zgargan qatorlarga to'liq amal qiladi.
   * Cheklov bor bo'lsa — o'tkaziladi.
   */
  private async addCheckNotValid(
    queryRunner: QueryRunner,
    schema: string,
    table: string,
    name: string,
    expression: string,
  ): Promise<void> {
    const [{ present }] = (await queryRunner.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname = $1 AND conrelid = to_regclass($2)
       ) AS present`,
      [name, this.t(schema, table)],
    )) as Array<{ present: boolean }>;
    if (present) return;
    await queryRunner.query(
      `ALTER TABLE ${this.t(schema, table)} ADD CONSTRAINT "${name}" CHECK (${expression}) NOT VALID`,
    );
  }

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
