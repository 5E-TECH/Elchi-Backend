import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor Elchi'dan olib tashlandi (ega, 2026-12-24: «Elchini oldingi
 * holatiga qaytar, Tezkorni alohida loyiha qilib alohida repoga chiqar»).
 *
 * #1070, #1072, #1074, #1077, #1088 revert qilindi, ularning migratsiya
 * fayllari (1716000000305, 306, 308, 309) o'chirildi. Ular faqat staging'da
 * (`test`) ishlagan; production (`main`) ularni hech qachon ko'rmagan. Bu
 * migratsiya qolgan obyektlarni tozalaydi. Hamma qadam `IF EXISTS`: prod va
 * toza bazada o'chiradigan narsa yo'q.
 *
 * QOLADI (Elchi ishlatadi):
 *  - `order_schema.order_items` chek ustunlari: `unit_price`, `line_total`,
 *    `mxik_code`, `unit_code`, `vat_rate`, `marking_code`, `is_discount_line`
 *    va `CHK_order_items_vat_rate`, `CHK_order_items_mxik_code`. Ularni BE-135
 *    (#1092, migratsiya 312 — hamkor posilkasi cheki) ishlatadi. Ilgari 306
 *    yaratardi; endi shu yerda `IF NOT EXISTS` bilan yaratiladi (prod va toza
 *    baza uchun). CHECK'lar `NOT VALID` (306 naqshi).
 *  - Postgres enum qiymatlari (`admins.role`: dispatcher, senior_dispatcher,
 *    finance, support, branch_cashier, branch_head; `branch_users.role`:
 *    CASHIER, HEAD). Enum qiymatini o'chirish turni qayta qurishni talab
 *    qiladi (305 down() bilan bir xil yondashuv). Kod ularni ishlatmaydi.
 *
 * O'CHADI:
 *  1. `order_schema.orders`: `delivery_mode = 'city'` qatorlar (faqat
 *     staging sinov buyurtmalari) `is_deleted = true` — hub ro'yxatlariga
 *     tushmasin; keyin `IDX_orders_delivery_mode_city`,
 *     `CHK_orders_delivery_mode`, `delivery_mode` ustuni.
 *  2. `order_schema`: Tezkor jadvallari (`city_order*`, `pickup_point`,
 *     `tezkor_settings`) va `city_order_status_log_append_only()`.
 *  3. `logistics_schema`: `city_tariff_version`, `city_fallback_distance`,
 *     `service_area`; `districts.polygon` (+ CHECK).
 *  4. `catalog_schema.products`: `mxik_code`, `unit_code`, `vat_rate`,
 *     `has_marking` (+ CHECK'lar).
 *  5. `identity_schema`: `courier_profile`, `courier_device`;
 *     `admins.legal_form`, `admins.inn`.
 *  6. `finance_schema.approval_request`.
 *  7. `dispatch_schema` — butunlay (`CASCADE`: faqat Tezkor jadvallari,
 *     `courier_location` kunlik bo'limlari, `courier_location_maintain()`).
 *
 * Staging'dagi Tezkor sinov yozuvlari yo'qoladi (prod'da ular yo'q).
 * `lock_timeout` 5 s. Qayta yurgizish xatosiz.
 *
 * down(): Tezkor obyektlari QAYTA YARATILMAYDI (Tezkor yangi repoda);
 * `order_items` chek ustunlari ham qoladi — 312 (BE-135) ularsiz ishlamaydi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const MONEY = 'numeric(20,2)';

/** Bog'liqlik tartibida (avval bolalari). */
export const TEZKOR_ORDER_TABLES_313 = [
  'city_order_draft',
  'city_order_request',
  'city_order_change',
  'city_order_call_log',
  'city_order_photo',
  'city_order_status_log',
  'city_order',
  'pickup_point',
  'tezkor_settings',
] as const;
export const TEZKOR_LOGISTICS_TABLES_313 = [
  'service_area',
  'city_fallback_distance',
  'city_tariff_version',
] as const;
export const TEZKOR_IDENTITY_TABLES_313 = [
  'courier_device',
  'courier_profile',
] as const;

export class RemoveTezkor1716000000313 implements MigrationInterface {
  name = 'RemoveTezkor1716000000313';

  private readonly order: string;
  private readonly catalog: string;
  private readonly logistics: string;
  private readonly identity: string;
  private readonly finance: string;
  private readonly dispatch: string;

  constructor(
    schemas: {
      order?: string;
      catalog?: string;
      logistics?: string;
      identity?: string;
      finance?: string;
      dispatch?: string;
    } = {},
  ) {
    const pick = (value: string | undefined, fallback: string) => {
      const schema = value ?? fallback;
      if (!SCHEMA_NAME.test(schema)) {
        throw new Error(`RemoveTezkor: noto'g'ri sxema: ${schema}`);
      }
      return schema;
    };
    this.order = pick(schemas.order, 'order_schema');
    this.catalog = pick(schemas.catalog, 'catalog_schema');
    this.logistics = pick(schemas.logistics, 'logistics_schema');
    this.identity = pick(schemas.identity, 'identity_schema');
    this.finance = pick(schemas.finance, 'finance_schema');
    this.dispatch = pick(schemas.dispatch, 'dispatch_schema');
  }

  private t(schema: string, table: string): string {
    return `"${schema}"."${table}"`;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);

    // 0. BE-135 chek ustunlari — qoladi (yo'q bo'lsa yaratiladi).
    await this.ensureReceiptColumns(queryRunner);

    // 1. Tezkor jadvallari (orders ustunidan oldin — city_order FK).
    for (const table of TEZKOR_ORDER_TABLES_313) {
      await queryRunner.query(
        `DROP TABLE IF EXISTS ${this.t(this.order, table)}`,
      );
    }
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS "${this.order}"."city_order_status_log_append_only"()`,
    );
    for (const table of TEZKOR_LOGISTICS_TABLES_313) {
      await queryRunner.query(
        `DROP TABLE IF EXISTS ${this.t(this.logistics, table)}`,
      );
    }
    for (const table of TEZKOR_IDENTITY_TABLES_313) {
      await queryRunner.query(
        `DROP TABLE IF EXISTS ${this.t(this.identity, table)}`,
      );
    }
    await queryRunner.query(
      `DROP TABLE IF EXISTS ${this.t(this.finance, 'approval_request')}`,
    );
    await queryRunner.query(`DROP SCHEMA IF EXISTS "${this.dispatch}" CASCADE`);

    // 2. orders.delivery_mode — avval staging sinov buyurtmalari yashiriladi.
    const orders = this.t(this.order, 'orders');
    if (
      await this.columnExists(
        queryRunner,
        this.order,
        'orders',
        'delivery_mode',
      )
    ) {
      await queryRunner.query(
        `UPDATE ${orders} SET "is_deleted" = true WHERE "delivery_mode" = 'city' AND "is_deleted" = false`,
      );
    }
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.order}"."IDX_orders_delivery_mode_city"`,
    );
    if (await this.tableExists(queryRunner, this.order, 'orders')) {
      await queryRunner.query(`
        ALTER TABLE ${orders}
          DROP CONSTRAINT IF EXISTS "CHK_orders_delivery_mode",
          DROP COLUMN IF EXISTS "delivery_mode"
      `);
    }

    // 3. Mavjud jadvallarga qo'shilgan Tezkor ustunlari.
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
    if (await this.tableExists(queryRunner, this.identity, 'admins')) {
      await queryRunner.query(`
        ALTER TABLE ${this.t(this.identity, 'admins')}
          DROP COLUMN IF EXISTS "inn",
          DROP COLUMN IF EXISTS "legal_form"
      `);
    }

    await restore();
  }

  public async down(): Promise<void> {
    // Tezkor obyektlari qayta yaratilmaydi (Tezkor — alohida repo);
    // `order_items` chek ustunlari qoladi (312 / BE-135 ishlatadi).
  }

  /** BE-135 ishlatadigan `order_items` chek ustunlari (306 dagi bilan aynan). */
  private async ensureReceiptColumns(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.tableExists(queryRunner, this.order, 'order_items'))) {
      return;
    }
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
      'CHK_order_items_vat_rate',
      `"vat_rate" IS NULL OR ("vat_rate" >= 0 AND "vat_rate" <= 100)`,
    );
    await this.addCheckNotValid(
      queryRunner,
      'CHK_order_items_mxik_code',
      `"mxik_code" IS NULL OR "mxik_code" ~ '^[0-9]{17}$'`,
    );
  }

  private async addCheckNotValid(
    queryRunner: QueryRunner,
    name: string,
    expression: string,
  ): Promise<void> {
    const table = this.t(this.order, 'order_items');
    const [{ present }] = (await queryRunner.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname = $1 AND conrelid = to_regclass($2)
       ) AS present`,
      [name, table],
    )) as Array<{ present: boolean }>;
    if (present) return;
    await queryRunner.query(
      `ALTER TABLE ${table} ADD CONSTRAINT "${name}" CHECK (${expression}) NOT VALID`,
    );
  }

  private async tableExists(
    queryRunner: QueryRunner,
    schema: string,
    table: string,
  ): Promise<boolean> {
    const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
      this.t(schema, table),
    ])) as Array<{ t: string | null }>;
    return Boolean(t);
  }

  private async columnExists(
    queryRunner: QueryRunner,
    schema: string,
    table: string,
    column: string,
  ): Promise<boolean> {
    const [{ present }] = (await queryRunner.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
       ) AS present`,
      [schema, table, column],
    )) as Array<{ present: boolean }>;
    return present;
  }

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
