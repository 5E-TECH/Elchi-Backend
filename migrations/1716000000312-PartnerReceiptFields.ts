import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BE-135 (1-qism) — hamkor posilkasining fiskal chek maydonlari
 * (`POST /partner/shipments`: `items[].fiscal`, `delivery_price`).
 *
 *  - `order_schema.order_items` + `fiscal_name` varchar(255), `package_code`
 *    varchar(20), `commitent_tin` varchar(9), `is_commission` boolean. Narx va
 *    MXIK uchun 306 dagi `unit_price` / `mxik_code` ishlatiladi. Qadoq kodi
 *    `unit_code` ga YOZILMAYDI: u — o'lchov birligi, chekda alohida maydon.
 *  - `order_schema.orders` + `customer_delivery_price` numeric(14,2) — mijoz
 *    to'laydigan yetkazish (pul hisobiga kirmaydi).
 *
 * Hammasi NULL, sukutsiz — faqat katalog yozuvi (jadval qayta yozilmaydi,
 * backfill yo'q). CHECK'lar `NOT VALID`: mavjud qatorlar skan qilinmaydi,
 * yangi qatorlarga to'liq amal qiladi (306 naqshi). `lock_timeout` 5 s.
 * `IF NOT EXISTS` / mavjudlik tekshiruvi — qayta yurgizish xatosiz.
 *
 * 1716000000310 va 311 ochiq PR'larda band (Tezkor dispatch), shuning uchun 312.
 *
 * down(): shu ustunlar (cheklovlari bilan) o'chadi — saqlangan chek
 * ma'lumoti YO'QOLADI; 306 ustunlariga tegilmaydi.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class PartnerReceiptFields1716000000312 implements MigrationInterface {
  name = 'PartnerReceiptFields1716000000312';

  private readonly orders: string;
  private readonly items: string;

  constructor(schema = 'order_schema') {
    if (!SCHEMA_NAME.test(schema)) {
      throw new Error(`PartnerReceiptFields: noto'g'ri sxema: ${schema}`);
    }
    this.orders = `"${schema}"."orders"`;
    this.items = `"${schema}"."order_items"`;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.withLockTimeout(queryRunner, async () => {
      // Qulf tartibi ilovadagidek: avval `orders`, keyin `order_items`.
      await queryRunner.query(`
        ALTER TABLE ${this.orders}
          ADD COLUMN IF NOT EXISTS "customer_delivery_price" numeric(14,2) NULL
      `);
      await queryRunner.query(`
        ALTER TABLE ${this.items}
          ADD COLUMN IF NOT EXISTS "fiscal_name" varchar(255) NULL,
          ADD COLUMN IF NOT EXISTS "package_code" varchar(20) NULL,
          ADD COLUMN IF NOT EXISTS "commitent_tin" varchar(9) NULL,
          ADD COLUMN IF NOT EXISTS "is_commission" boolean NULL
      `);
      await this.addCheckNotValid(
        queryRunner,
        'CHK_order_items_package_code',
        `"package_code" IS NULL OR "package_code" ~ '^[0-9]{1,20}$'`,
      );
      await this.addCheckNotValid(
        queryRunner,
        'CHK_order_items_commitent_tin',
        `"commitent_tin" IS NULL OR "commitent_tin" ~ '^[0-9]{9}$'`,
      );
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.withLockTimeout(queryRunner, async () => {
      await queryRunner.query(`
        ALTER TABLE ${this.orders}
          DROP COLUMN IF EXISTS "customer_delivery_price"
      `);
      await queryRunner.query(`
        ALTER TABLE ${this.items}
          DROP CONSTRAINT IF EXISTS "CHK_order_items_commitent_tin",
          DROP CONSTRAINT IF EXISTS "CHK_order_items_package_code",
          DROP COLUMN IF EXISTS "is_commission",
          DROP COLUMN IF EXISTS "commitent_tin",
          DROP COLUMN IF EXISTS "package_code",
          DROP COLUMN IF EXISTS "fiscal_name"
      `);
    });
  }

  private async addCheckNotValid(
    queryRunner: QueryRunner,
    name: string,
    expression: string,
  ): Promise<void> {
    const [{ present }] = (await queryRunner.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname = $1 AND conrelid = to_regclass($2)
       ) AS present`,
      [name, this.items],
    )) as Array<{ present: boolean }>;
    if (present) return;
    await queryRunner.query(
      `ALTER TABLE ${this.items} ADD CONSTRAINT "${name}" CHECK (${expression}) NOT VALID`,
    );
  }

  /** `lock_timeout` 5 s (tranzaksiya ichida), keyin avvalgi qiymat. */
  private async withLockTimeout(
    queryRunner: QueryRunner,
    run: () => Promise<void>,
  ): Promise<void> {
    const [{ previous }] = (await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS previous`,
    )) as Array<{ previous: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    await run();
    await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
      previous,
    ]);
  }
}
