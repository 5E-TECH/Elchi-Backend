import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Telefon raqam — MIJOZ va XODIM uchun ALOHIDA noyob (Rizo e2e, 2026-12-10).
 *
 * Muammo: `identity_schema.admins` da hamma rol bitta jadvalda va
 * `phone_number` BUTUN jadval bo'yicha noyob edi (`UQ_admins_phone_number`).
 * Kuryer / market / xodim raqami mijoz sifatida kelsa (POST /orders, bot,
 * hamkor posilkasi, sayt importi) `createCustomer` 409 «boshqa rolda
 * allaqachon mavjud» qaytarardi — buyurtma umuman ochilmasdi.
 *
 * Yangi qoida (BeePost bilan bir xil):
 *  - `UQ_admins_phone_customer` — `(phone_number) WHERE role = 'customer'
 *    AND NOT is_deleted`: mijoz bilan mijoz takrori avvalgidek taqiqlangan;
 *  - `UQ_admins_phone_staff` — `(phone_number) WHERE role <> 'customer'
 *    AND NOT is_deleted`: ikki xodim (kuryer + market va h.k.) bitta raqamda
 *    avvalgidek bo'la olmaydi;
 *  - `IDX_admins_phone_number` — oddiy (noyob EMAS) indeks: rolsiz qidiruv
 *    ham eski noyob indeksdagidek tez qoladi.
 * Eski butun-jadval noyob cheklov olib tashlanadi — nomi muhitga qarab farq
 * qilishi mumkin (baseline `UQ_admins_phone_number` indeksi yoki eski
 * synchronize'dan qolgan `UQ_<hash>` CONSTRAINT), shuning uchun katalogdan
 * topiladi: `admins` dagi FAQAT `(phone_number)` ustunli, shartsiz noyob
 * indeks(lar).
 *
 * `up` XAVFSIZ: avval ziddiyat tekshiriladi (o'chirilmagan qatorlar ichida
 * bir guruhda takror raqam — eski cheklov bor joyda bo'lishi mumkin emas;
 * bo'lsa migratsiya hech narsa o'zgartirmasdan to'xtaydi), indekslar
 * `IF NOT EXISTS` — qayta yurgizish xavfsiz.
 *
 * `down` faqat ma'lumotda ziddiyat YO'Q bo'lsa ishlaydi: yangi qoidadan
 * keyin bitta raqam mijozda ham, xodimda ham bo'lishi mumkin — butun-jadval
 * noyob indeksni qayta qurish imkonsiz. Bunday raqamlar bo'lsa `down` hech
 * narsa o'zgartirmasdan xato beradi (qator id'lari bilan, raqamsiz — PII).
 *
 * Prod'dan OLDIN tekshirish (0 qator kutiladi):
 *   SELECT phone_number, (role = 'customer') AS is_customer, count(*)
 *     FROM identity_schema.admins WHERE is_deleted = false
 *    GROUP BY 1, 2 HAVING count(*) > 1;
 */
export class AdminsPhoneCustomerStaffSplit1716000000291 implements MigrationInterface {
  name = 'AdminsPhoneCustomerStaffSplit1716000000291';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const conflicts: Array<{ ids: string[] }> = await queryRunner.query(`
      SELECT array_agg("id"::text ORDER BY "id") AS "ids"
        FROM "identity_schema"."admins"
       WHERE "is_deleted" = false
       GROUP BY "phone_number", ("role" = 'customer')
      HAVING count(*) > 1
       LIMIT 20
    `);
    if (conflicts.length > 0) {
      throw new Error(
        `AdminsPhoneCustomerStaffSplit: o'chirilmagan qatorlarda bir guruh ichida takror telefon bor — ` +
          `migratsiya to'xtatildi, hech narsa o'zgarmadi. Qator id'lari: ` +
          conflicts.map((row) => `[${row.ids.join(', ')}]`).join(' '),
      );
    }

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_admins_phone_customer"
        ON "identity_schema"."admins" ("phone_number")
        WHERE "role" = 'customer' AND "is_deleted" = false
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_admins_phone_staff"
        ON "identity_schema"."admins" ("phone_number")
        WHERE "role" <> 'customer' AND "is_deleted" = false
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_admins_phone_number"
        ON "identity_schema"."admins" ("phone_number")
    `);

    // Eski butun-jadval noyob cheklov(lar): FAQAT (phone_number) ustunli,
    // shartsiz, ifodasiz noyob indeks. CONSTRAINT bo'lsa — DROP CONSTRAINT.
    await queryRunner.query(`
      DO $$
      DECLARE r record;
      BEGIN
        FOR r IN
          SELECT ic.relname AS index_name, con.conname AS constraint_name
            FROM pg_index x
            JOIN pg_class t ON t.oid = x.indrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_class ic ON ic.oid = x.indexrelid
            JOIN pg_attribute a
              ON a.attrelid = t.oid AND a.attnum = x.indkey[0]
            LEFT JOIN pg_constraint con
              ON con.conindid = x.indexrelid AND con.contype = 'u'
           WHERE n.nspname = 'identity_schema'
             AND t.relname = 'admins'
             AND x.indisunique
             AND NOT x.indisprimary
             AND x.indnatts = 1
             AND x.indpred IS NULL
             AND x.indexprs IS NULL
             AND a.attname = 'phone_number'
        LOOP
          IF r.constraint_name IS NOT NULL THEN
            EXECUTE format(
              'ALTER TABLE "identity_schema"."admins" DROP CONSTRAINT %I',
              r.constraint_name
            );
          ELSE
            EXECUTE format('DROP INDEX "identity_schema".%I', r.index_name);
          END IF;
        END LOOP;
      END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Eski indeks BUTUN jadvalni (o'chirilganlarni ham) qamragan edi.
    const conflicts: Array<{ ids: string[] }> = await queryRunner.query(`
      SELECT array_agg("id"::text ORDER BY "id") AS "ids"
        FROM "identity_schema"."admins"
       GROUP BY "phone_number"
      HAVING count(*) > 1
       LIMIT 20
    `);
    if (conflicts.length > 0) {
      throw new Error(
        `AdminsPhoneCustomerStaffSplit down: bitta telefon bir nechta qatorda (masalan, mijoz va xodim) — ` +
          `butun-jadval noyob indeksni qaytarib bo'lmaydi, hech narsa o'zgarmadi. ` +
          `Avval bu qatorlarni qo'lda ajrating. Qator id'lari: ` +
          conflicts.map((row) => `[${row.ids.join(', ')}]`).join(' '),
      );
    }

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_admins_phone_number"
        ON "identity_schema"."admins" ("phone_number")
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "identity_schema"."IDX_admins_phone_number"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "identity_schema"."UQ_admins_phone_staff"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "identity_schema"."UQ_admins_phone_customer"`,
    );
  }
}
