import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI HAMYON (ega qarorlari 2026-12-06, Beepost modeli).
 *
 * - `ai_wallets` — market AI holati: rejim (`off` | `prepaid` | `cashbox` |
 *   `legacy`), oldindan to'lov balansi (`CHECK >= 0` — manfiyga tushmaydi),
 *   market bo'yicha kassa qarzi chegarasi va kunlik tahlil limiti (NULL —
 *   env sukuti), ogohlantirish belgilari. Qator yo'q = `off`.
 * - `ai_wallet_tx` — har o'zgarish jurnali. `charge` — `reserved` →
 *   `captured` | `refunded` (bitta qator, holati o'zgaradi);
 *   `idempotency_key` UNIQUE (`ai:<market>:<draft>:<idx>`) — ikki marta
 *   yechilmaydi. `balance_delta_uzs` — AI balansiga ta'siri (kassa/legacy
 *   yechimida 0). `settled_at`/`settlement_key` — kassa rejimining kunlik
 *   yechimi (keyingi PR).
 * - `ai_wallet_daily` — Toshkent kuni bo'yicha tahlil va yaratilgan
 *   buyurtmalar soni (kunlik tahlil limiti).
 * - `ai_billing_settings` — bitta qator: legacy bepul davr tugash sanasi
 *   (superadmin belgilaydi; NULL — sana yo'q, legacy ishlayveradi) va
 *   superadmin kunlik «kam balans» ro'yxati yuborilgan kun (replikalar
 *   orasida bir marta).
 *
 * BACKFILL: oxirgi 60 kunda AI ishlatgan (parse yoki AI buyurtma) marketlar
 * `legacy` rejimida yoziladi — reliz ularni to'xtatmaydi; qolganlari qatorsiz
 * (`off`). Hech qayerdan pul yechilmaydi. Qayta ishga tushirish xavfsiz.
 */
export class AiWallet1716000000272 implements MigrationInterface {
  name = 'AiWallet1716000000272';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS "ai_schema"`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_schema"."ai_wallets" (
        "market_id" bigint PRIMARY KEY,
        "mode" varchar(16) NOT NULL DEFAULT 'off',
        "balance_uzs" numeric(14,2) NOT NULL DEFAULT 0,
        "debt_limit_uzs" numeric(14,2) NULL,
        "parse_daily_limit" integer NULL,
        "low_balance_notified_at" timestamptz NULL,
        "empty_notified_at" timestamptz NULL,
        "mode_changed_at" timestamptz NULL,
        "mode_changed_by" bigint NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_AI_WALLET_MODE"
          CHECK ("mode" IN ('off', 'prepaid', 'cashbox', 'legacy')),
        CONSTRAINT "CHK_AI_WALLET_BALANCE" CHECK ("balance_uzs" >= 0),
        CONSTRAINT "CHK_AI_WALLET_DEBT_LIMIT"
          CHECK ("debt_limit_uzs" IS NULL OR "debt_limit_uzs" >= 0),
        CONSTRAINT "CHK_AI_WALLET_PARSE_LIMIT"
          CHECK ("parse_daily_limit" IS NULL OR "parse_daily_limit" >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_schema"."ai_wallet_tx" (
        "id" bigserial PRIMARY KEY,
        "market_id" bigint NOT NULL,
        "kind" varchar(16) NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'done',
        "billing_mode" varchar(16) NULL,
        "amount_uzs" numeric(14,2) NOT NULL DEFAULT 0,
        "balance_delta_uzs" numeric(14,2) NOT NULL DEFAULT 0,
        "balance_after_uzs" numeric(14,2) NULL,
        "idempotency_key" varchar(160) NULL,
        "order_id" bigint NULL,
        "draft_id" uuid NULL,
        "settlement_key" varchar(64) NULL,
        "settled_at" timestamptz NULL,
        "actor_id" bigint NULL,
        "note" varchar(500) NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_AI_WALLET_TX_KIND"
          CHECK ("kind" IN ('topup', 'charge', 'adjust', 'bonus', 'transfer_out')),
        CONSTRAINT "CHK_AI_WALLET_TX_STATUS"
          CHECK ("status" IN ('reserved', 'captured', 'refunded', 'done', 'pending')),
        CONSTRAINT "CHK_AI_WALLET_TX_BILLING"
          CHECK ("billing_mode" IS NULL OR "billing_mode" IN ('prepaid', 'cashbox', 'legacy')),
        CONSTRAINT "CHK_AI_WALLET_TX_AMOUNT" CHECK ("amount_uzs" >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_AI_WALLET_TX_KEY"
      ON "ai_schema"."ai_wallet_tx" ("idempotency_key")
      WHERE "idempotency_key" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_AI_WALLET_TX_MARKET_CREATED"
      ON "ai_schema"."ai_wallet_tx" ("market_id", "created_at" DESC)
    `);
    // Tiklovchi: natijasi noma'lum (band qilingan) yechimlar.
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_AI_WALLET_TX_RESERVED"
      ON "ai_schema"."ai_wallet_tx" ("created_at")
      WHERE "status" = 'reserved'
    `);
    // Kassa rejimining kunlik yechimi: hali kassaga o'tmagan yechimlar.
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_AI_WALLET_TX_CASHBOX_UNSETTLED"
      ON "ai_schema"."ai_wallet_tx" ("market_id", "created_at")
      WHERE "kind" = 'charge' AND "billing_mode" = 'cashbox'
        AND "status" = 'captured' AND "settled_at" IS NULL
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_schema"."ai_wallet_daily" (
        "market_id" bigint NOT NULL,
        "day" date NOT NULL,
        "parses" integer NOT NULL DEFAULT 0,
        "orders" integer NOT NULL DEFAULT 0,
        PRIMARY KEY ("market_id", "day")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_schema"."ai_billing_settings" (
        "id" smallint PRIMARY KEY DEFAULT 1,
        "legacy_cutoff_at" timestamptz NULL,
        "last_digest_day" date NULL,
        "updated_by" bigint NULL,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CHK_AI_BILLING_SETTINGS_SINGLE" CHECK ("id" = 1)
      )
    `);
    await queryRunner.query(`
      INSERT INTO "ai_schema"."ai_billing_settings" ("id") VALUES (1)
      ON CONFLICT ("id") DO NOTHING
    `);
    // Backfill: oxirgi 60 kunda AI ishlatganlar — legacy (bepul, sanagacha).
    await queryRunner.query(`
      INSERT INTO "ai_schema"."ai_wallets" ("market_id", "mode", "mode_changed_at")
      SELECT DISTINCT s."market_id", 'legacy', now()
        FROM (
          SELECT "market_id" FROM "ai_schema"."ai_order_draft"
           WHERE "created_at" >= now() - interval '60 days'
          UNION
          SELECT "market_id" FROM "ai_schema"."ai_usage_log"
           WHERE "market_id" IS NOT NULL
             AND "is_deleted" = false
             AND "request_area" <> 'internal'
             AND "createdAt" >= now() - interval '60 days'
        ) s
       WHERE s."market_id" IS NOT NULL
      ON CONFLICT ("market_id") DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "ai_schema"."ai_billing_settings"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "ai_schema"."ai_wallet_daily"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_schema"."ai_wallet_tx"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_schema"."ai_wallets"`);
  }
}
