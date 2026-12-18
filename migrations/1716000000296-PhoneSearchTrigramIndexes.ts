import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Buyurtma / mijoz qidiruvi uchun trigram (GIN `gin_trgm_ops`) indekslari
 * (ega 2026-12-19: «terilgan raqamni ham telefon, ham ID bo'yicha qidirsin»).
 *
 * GET /orders `search` → identity `customer.search` (`identity_schema.admins`):
 *   name ILIKE '%…%' OR phone_number ILIKE '%…%'
 *   OR regexp_replace(phone_number, '[^0-9]', '', 'g') LIKE '%…%'
 *   OR regexp_replace(extra_number,  '[^0-9]', '', 'g') LIKE '%…%'
 * va order-service'da buyurtmaning o'z qo'shimcha raqami
 *   OR regexp_replace(orders.extra_number, '[^0-9]', '', 'g') LIKE '%…%'.
 * `%…%` ga B-tree yaramaydi — hammasi to'liq skan edi. Lokal o'lchov
 * (1 mln mijoz, 1,5 mln buyurtma, PG 15): ism ~335 ms, to'liq telefon
 * ~745 ms, qisman raqam (yangi, 4+ raqam) ~1050 ms → indekslar bilan
 * BitmapOr, 1–4 ms; buyurtmalar COUNT 153 ms → 0,6 ms.
 *
 * OR ning HAR tarmog'ida indeks bo'lishi shart (bittasi yo'q bo'lsa planner
 * butun jadvalni o'qiydi) — shuning uchun to'rttasi ham. Ifoda indeksi faqat
 * so'rovdagi ifoda AYNAN bir xil bo'lsa ishlatiladi: `uzPhoneDigitsLikeSql`
 * (`libs/common/src/ai-text/phone.ts`) bilan bir xil yozilgan — u o'zgarsa,
 * bu indekslar ham yangilanishi kerak. Qo'shimcha raqam indekslari qisman
 * (`WHERE extra_number IS NOT NULL`): `LIKE` NULL qatorni hech qachon
 * topmaydi, planner qisman indeksni baribir ishlatadi (pg spec tekshiradi).
 *
 * pg_trgm kengaytmasi 1714700000000-AddSearchTrigramIndexes da yoqilgan;
 * operator klassi kengaytma sxemasi bilan aniq yoziladi (062 dagi kabi).
 *
 * `CONCURRENTLY` yo'q: production kutilgan migratsiyalarni BITTA tranzaksiyada
 * yurgizadi (scripts/db-prepare.ts). ⚠️ Qurilish davomida `admins` / `orders`
 * ga yozish kutadi (SHARE qulf). Lokal: 1 mln mijozda to'rt indeks ~10–18 s
 * (ism uzunligiga bog'liq), buyurtmalar qisman indeksi 1,5 mln qatorda ~1,3 s.
 * `lock_timeout` 5 s (243/293 kabi): ochiq uzoq tranzaksiya bo'lsa DDL kutib
 * turmaydi — migratsiya yiqiladi, qayta yurgiziladi.
 *
 * Faqat indeks: ustun, ma'lumot yoki backfill yo'q. `IF NOT EXISTS` — qayta
 * yurgizish xatosiz. down(): indekslar o'chiriladi (pg_trgm ga tegilmaydi).
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export const PHONE_SEARCH_TRGM_INDEXES = {
  adminsName: 'IDX_ADMINS_NAME_TRGM',
  adminsPhone: 'IDX_ADMINS_PHONE_TRGM',
  adminsPhoneDigits: 'IDX_ADMINS_PHONE_DIGITS_TRGM',
  adminsExtraDigits: 'IDX_ADMINS_EXTRA_NUMBER_DIGITS_TRGM',
  ordersExtraDigits: 'IDX_ORDERS_EXTRA_NUMBER_DIGITS_TRGM',
} as const;

/** `uzPhoneDigitsLikeSql` dagi ifoda (ustun nomi bilan). */
const digitsOf = (column: string) =>
  `(regexp_replace("${column}", '[^0-9]', '', 'g'))`;

export class PhoneSearchTrigramIndexes1716000000296 implements MigrationInterface {
  name = 'PhoneSearchTrigramIndexes1716000000296';

  private readonly identity: string;
  private readonly order: string;

  constructor(
    identitySchema = 'identity_schema',
    orderSchema = 'order_schema',
  ) {
    for (const schema of [identitySchema, orderSchema]) {
      if (!SCHEMA_NAME.test(schema)) {
        throw new Error(
          `PhoneSearchTrigramIndexes: noto'g'ri sxema: ${schema}`,
        );
      }
    }
    this.identity = identitySchema;
    this.order = orderSchema;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const ext = (await queryRunner.query(
      `SELECT n.nspname AS schema
         FROM pg_extension e
         JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = 'pg_trgm'`,
    )) as Array<{ schema: string }>;
    const trgmSchema = ext[0]?.schema;
    if (!trgmSchema || !SCHEMA_NAME.test(trgmSchema)) {
      throw new Error(
        'pg_trgm kengaytmasi topilmadi — 1714700000000-AddSearchTrigramIndexes avval ishlashi kerak',
      );
    }
    const ops = `"${trgmSchema}".gin_trgm_ops`;
    const admins = `"${this.identity}"."admins"`;
    const orders = `"${this.order}"."orders"`;
    const i = PHONE_SEARCH_TRGM_INDEXES;

    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "${i.adminsName}" ON ${admins} USING gin ("name" ${ops})`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "${i.adminsPhone}" ON ${admins} USING gin ("phone_number" ${ops})`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "${i.adminsPhoneDigits}" ON ${admins} USING gin (${digitsOf('phone_number')} ${ops})`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "${i.adminsExtraDigits}" ON ${admins} USING gin (${digitsOf('extra_number')} ${ops}) WHERE "extra_number" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "${i.ordersExtraDigits}" ON ${orders} USING gin (${digitsOf('extra_number')} ${ops}) WHERE "extra_number" IS NOT NULL`,
    );
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const i = PHONE_SEARCH_TRGM_INDEXES;
    const restore = await this.lockTimeout(queryRunner);
    for (const name of [
      i.adminsName,
      i.adminsPhone,
      i.adminsPhoneDigits,
      i.adminsExtraDigits,
    ]) {
      await queryRunner.query(
        `DROP INDEX IF EXISTS "${this.identity}"."${name}"`,
      );
    }
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.order}"."${i.ordersExtraDigits}"`,
    );
    await restore();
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
