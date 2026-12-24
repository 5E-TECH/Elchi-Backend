import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Market tarifi sotuvchi ulushidan past bo'lgan MAVJUD marketlar uchun
 * vaqtinchalik qoplash (ega, 2026-12-24: «Hozirgi firmalar uchun
 * vaqtinchalik zararni Pochta qoplaydigan qilib qo'yish kerak va bundan
 * keyin bu narsaga yo'l qo'ymaslik kerak»).
 *
 * `identity_schema.admins.covered_loss_home` / `covered_loss_center` —
 * integer NOT NULL DEFAULT 0: har buyurtmada Pochta ko'pi bilan shuncha
 * zararni ko'taradi, sotuv o'tadi. Yangi marketda doim 0; market tarifi
 * o'zgartirilsa — 0 ga tushadi (identity `TariffLimitsService`).
 *
 * TO'LDIRISH: farq = faol sotuvchilarning eng katta tarifi − market tarifi
 * (musbat bo'lsa). Faol sotuvchi — menejer yoki ulush oladigan kuryer,
 * oxirgi 30 kunda kirgan / yaratilgan (`ACTIVE_SELLER_TARIFFS_SQL` bilan
 * bir xil qoida; migratsiya o'zgarmasligi uchun matn shu yerda takrorlangan).
 * Tarifi yo'q (NULL / 0) market qoplanmaydi.
 *
 * Qayta yurgizish xatosiz: ustun bor bo'lsa to'ldirish TAKRORLANMAYDI (aks
 * holda keyin 0 ga tushgan qoplash qaytib qolardi).
 *
 * down(): ustunlar o'chiriladi — qoplash yo'qoladi, sotuv yana to'siladi.
 */
export class MarketCoveredLoss1716000000314 implements MigrationInterface {
  name = 'MarketCoveredLoss1716000000314';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('identity_schema.admins') IS NULL THEN
          RETURN;
        END IF;
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'identity_schema' AND table_name = 'admins'
             AND column_name = 'covered_loss_home'
        ) THEN
          RETURN;
        END IF;

        ALTER TABLE "identity_schema"."admins"
          ADD COLUMN "covered_loss_home" integer NOT NULL DEFAULT 0,
          ADD COLUMN "covered_loss_center" integer NOT NULL DEFAULT 0;

        IF to_regclass('identity_schema.user_activity') IS NULL
           OR to_regclass('identity_schema.courier_regions') IS NULL THEN
          RETURN;
        END IF;

        WITH s AS (
          SELECT MAX(GREATEST(COALESCE(a."tariff_home", 0), COALESCE(r."home", 0))) AS "home",
                 MAX(GREATEST(COALESCE(a."tariff_center", 0), COALESCE(r."center", 0))) AS "center"
            FROM "identity_schema"."admins" a
            LEFT JOIN "identity_schema"."user_activity" ua ON ua."user_id" = a."id"
            LEFT JOIN (
              SELECT "courier_id", MAX("tariff_home") AS "home", MAX("tariff_center") AS "center"
                FROM "identity_schema"."courier_regions" GROUP BY "courier_id"
            ) r ON r."courier_id" = a."id" AND a."is_super_courier"
           WHERE a."role"::text IN ('manager', 'courier')
             AND NOT a."is_deleted"
             AND a."status"::text = 'active'
             AND (a."role"::text = 'manager' OR a."compensation_mode"::text <> 'salary_only')
             AND GREATEST(ua."last_seen_at", ua."last_login_at", a."createdAt")
                 > now() - interval '30 days'
        )
        UPDATE "identity_schema"."admins" m
           SET "covered_loss_home" = CASE WHEN m."tariff_home" > 0
                 THEN GREATEST(COALESCE(s."home", 0) - m."tariff_home", 0) ELSE 0 END,
               "covered_loss_center" = CASE WHEN m."tariff_center" > 0
                 THEN GREATEST(COALESCE(s."center", 0) - m."tariff_center", 0) ELSE 0 END
          FROM s
         WHERE m."role"::text = 'market' AND NOT m."is_deleted"
           AND (m."tariff_home" BETWEEN 1 AND COALESCE(s."home", 0) - 1
             OR m."tariff_center" BETWEEN 1 AND COALESCE(s."center", 0) - 1);
      END
      $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('identity_schema.admins') IS NULL THEN
          RETURN;
        END IF;
        ALTER TABLE "identity_schema"."admins"
          DROP COLUMN IF EXISTS "covered_loss_home",
          DROP COLUMN IF EXISTS "covered_loss_center";
      END
      $$
    `);
  }
}
