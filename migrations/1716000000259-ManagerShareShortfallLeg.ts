import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FpzBN1uK (2026-12-03) — ESKI MENEJER SOTUVLARIDA YETISHMAGAN FILIAL CHIQIMI.
 *
 * Muammo: menejer buyurtmani o'zi sotganda yig'ilgan pul uning ulushidan
 * (tarifidan) KAM bo'lsa — oldindan to'langan, 0 so'mlik yoki tarifdan arzon
 * sotuv — kod filial kassasiga hech narsa yozmasdi (`max(yig'ilgan − ulush,
 * 0)` = 0), daftar esa `branch_amount = yig'ilgan − ulush` (manfiy) ni
 * yozardi. Shu sabab filial kassasi «Qabul qilinishi kerak» dan aynan
 * `ulush − yig'ilgan` ga ko'p ko'rinardi (prod: 11-07 filial 9 +30 000,
 * 12-03 «Qashqadaryo Ramzi» +120 000). Kod tomoni (order-lifecycle
 * `resolveManagerSaleBranchCash`) endi bu farqni sotuvda filial kassasidan
 * CHIQIM qilib yozadi (kuryerdagi `courierExpense` kabi).
 *
 * Bu migratsiya HOZIR SOTILGAN eski menejer sotuvlariga o'sha chiqimni
 * yozadi:
 *  - jonli `sale` qatori (`is_deleted = false`), kuryersiz (`courier_id IS
 *    NULL`), filialli; buyurtma sotilgan holatda;
 *  - `branch_cashbox_amount = 0` (eski kod 0 yozgan), yig'ilgan < ulush;
 *  - shu sotuvdan keyin filial kassasida `sell`/`expense` qatori YO'Q.
 * Har biriga filial kassasidan `sell` CHIQIM (summa = ulush − yig'ilgan,
 * `dedup_epoch` = `fix-259:FpzBN1uK`) va buyurtma snapshoti
 * `branch_cashbox_amount = yig'ilgan − ulush` (manfiy) — keyingi rollback
 * uni aynan kirim qilib qaytaradi. Kassa qoldig'i (`balance`,
 * `balance_cash`) va qator `balance_after` ketma-ket hisoblanadi.
 *
 * Qayta yurgizish xavfsiz: tuzatilgan buyurtma snapshoti endi 0 emas.
 * Yozilganlar `finance_schema.manager_share_fix_259` jadvalida — down() shu
 * bo'yicha qaytaradi (qator `is_deleted`, kassaga summa qaytadi, snapshot 0).
 * Jadval/sxema yo'q muhitda o'tkazib yuboriladi.
 */
export const MANAGER_SHARE_SHORTFALL_UP_SQL = `
  DO $$
  DECLARE
    r record;
    cb record;
    fixed integer := 0;
    total numeric := 0;
  BEGIN
    IF to_regclass('"order_schema"."order_settlement"') IS NULL
       OR to_regclass('"order_schema"."orders"') IS NULL
       OR to_regclass('"finance_schema"."cashboxes"') IS NULL
       OR to_regclass('"finance_schema"."cashbox_history"') IS NULL THEN
      RETURN;
    END IF;

    CREATE TABLE IF NOT EXISTS "finance_schema"."manager_share_fix_259" (
      "history_id" bigint PRIMARY KEY,
      "order_id" bigint NOT NULL,
      "cashbox_id" bigint NOT NULL,
      "amount" numeric(20,2) NOT NULL,
      "fixed_at" timestamptz NOT NULL DEFAULT now()
    );

    FOR r IN
      SELECT o."id" AS order_id,
             cbx."id" AS cashbox_id,
             (o."courier_share"
               - COALESCE(o."sale_collectible_amount", o."total_price"))::numeric(20,2) AS amount
        FROM "order_schema"."order_settlement" s
        JOIN "order_schema"."orders" o ON o."id" = s."order_id"
        JOIN "finance_schema"."cashboxes" cbx
          ON cbx."user_id" = s."branch_id"
         AND cbx."cashbox_type" = 'branch'
         AND cbx."is_deleted" = false
       WHERE s."is_deleted" = false
         AND s."kind" = 'sale'
         AND s."courier_id" IS NULL
         AND s."branch_id" IS NOT NULL
         AND s."branch_amount" < 0
         AND o."status"::text IN ('sold', 'paid', 'partly_paid', 'closed')
         AND o."branch_cashbox_amount" = 0
         AND o."courier_share" IS NOT NULL
         AND o."courier_share"
               > COALESCE(o."sale_collectible_amount", o."total_price")
         AND NOT EXISTS (
           SELECT 1
             FROM "finance_schema"."cashbox_history" h
            WHERE h."cashbox_id" = cbx."id"
              AND h."source_id" = o."id"
              AND h."source_type" = 'sell'
              AND h."operation_type" = 'expense'
              AND h."is_deleted" = false
              AND h."createdAt" >= s."createdAt" - interval '1 minute'
         )
       ORDER BY cbx."id", o."id"
    LOOP
      UPDATE "finance_schema"."cashboxes"
         SET "balance" = "balance" - r.amount,
             "balance_cash" = "balance_cash" - r.amount,
             "updatedAt" = clock_timestamp()
       WHERE "id" = r.cashbox_id
      RETURNING "balance", "balance_cash", "balance_card" INTO cb;

      WITH ins AS (
        INSERT INTO "finance_schema"."cashbox_history"
          ("createdAt", "updatedAt", "operation_type", "cashbox_id",
           "source_type", "source_id", "amount", "balance_after",
           "payment_method", "comment", "created_by", "payment_date",
           "balance_cash_after", "balance_card_after", "dedup_epoch")
        VALUES
          (clock_timestamp(), clock_timestamp(), 'expense', r.cashbox_id,
           'sell', r.order_id, r.amount, cb."balance",
           'cash',
           'Tuzatish (FpzBN1uK): menejer ulushining yig''ilgan puldan oshgan qismi ' ||
             trunc(r.amount)::bigint::text || ' so''m filial kassasidan — eski sotuvda yozilmagan edi',
           NULL, clock_timestamp(),
           cb."balance_cash", cb."balance_card", 'fix-259:FpzBN1uK')
        RETURNING "id"
      )
      INSERT INTO "finance_schema"."manager_share_fix_259"
        ("history_id", "order_id", "cashbox_id", "amount")
      SELECT ins."id", r.order_id, r.cashbox_id, r.amount FROM ins;

      UPDATE "order_schema"."orders"
         SET "branch_cashbox_amount" = -r.amount
       WHERE "id" = r.order_id;

      fixed := fixed + 1;
      total := total + r.amount;
    END LOOP;

    RAISE NOTICE 'ManagerShareShortfallLeg: % ta menejer sotuvi tuzatildi, jami % so''m filial kassalaridan',
      fixed, total;
  END
  $$
`;

export const MANAGER_SHARE_SHORTFALL_DOWN_SQL = `
  DO $$
  DECLARE
    r record;
  BEGIN
    IF to_regclass('"finance_schema"."manager_share_fix_259"') IS NULL THEN
      RETURN;
    END IF;
    FOR r IN
      SELECT f.*
        FROM "finance_schema"."manager_share_fix_259" f
        JOIN "finance_schema"."cashbox_history" h ON h."id" = f."history_id"
       WHERE h."is_deleted" = false
       ORDER BY f."history_id" DESC
    LOOP
      UPDATE "finance_schema"."cashbox_history"
         SET "is_deleted" = true, "updatedAt" = clock_timestamp()
       WHERE "id" = r."history_id";
      UPDATE "finance_schema"."cashboxes"
         SET "balance" = "balance" + r."amount",
             "balance_cash" = "balance_cash" + r."amount",
             "updatedAt" = clock_timestamp()
       WHERE "id" = r."cashbox_id";
      UPDATE "order_schema"."orders"
         SET "branch_cashbox_amount" = 0
       WHERE "id" = r."order_id"
         AND "branch_cashbox_amount" = -r."amount";
    END LOOP;
    DROP TABLE "finance_schema"."manager_share_fix_259";
  END
  $$
`;

export class ManagerShareShortfallLeg1716000000259 implements MigrationInterface {
  name = 'ManagerShareShortfallLeg1716000000259';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(MANAGER_SHARE_SHORTFALL_UP_SQL);
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(MANAGER_SHARE_SHORTFALL_DOWN_SQL);
    await restore();
  }

  /** 245 dagi kabi: ochiq pul tranzaksiyasini uzoq kutmaydi (5 s). */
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
