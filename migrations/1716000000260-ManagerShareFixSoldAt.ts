import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * J2LZT8tG (2026-12-03) — 259 TUZATISHLARIGA SOTUV VAQTI (`sold_at`).
 *
 * Migratsiya 259 eski menejer sotuvlarida yozilmagan filial chiqimini migratsiya paytida yozdi. Tarix qatorlari
 * qayta yozilmaydi (smena, kunlik snapshot, kassa kunligi buzilmasin), lekin «Operatsiyadan keyingi balans»
 * sotuv bilan tuzatish orasidagi eski qatorlarda tuzatilgan qiymatni ko'rsatishi kerak (Dilshod: prod #8083
 * 1 110 000 emas, 990 000 = «Qabul qilinishi kerak»). Buning uchun finance-service har tuzatishning SOTUV
 * vaqtini bilishi kerak — `finance_schema.manager_share_fix_259.sold_at`
 * (`apps/finance-service/src/history-route/restated-balance.ts`).
 *
 * Qiymat: shu buyurtmaning kuryersiz `sale` hisob-kitob qatori — tuzatish yozilgan paytgacha yaratilganlarning
 * eng oxirgisi (keyin rollback/qayta sotilgan bo'lsa ham — tuzatish o'sha sotuvga tegishli). Topilmasa NULL
 * (qator qayta hisoblanmaydi). Pul ma'lumotiga tegmaydi. Jadval yo'q muhitda o'tkazib yuboriladi.
 */
export const MANAGER_SHARE_FIX_SOLD_AT_UP_SQL = `
  DO $$
  BEGIN
    IF to_regclass('"finance_schema"."manager_share_fix_259"') IS NULL THEN
      RETURN;
    END IF;
    ALTER TABLE "finance_schema"."manager_share_fix_259"
      ADD COLUMN IF NOT EXISTS "sold_at" timestamptz;
    IF to_regclass('"order_schema"."order_settlement"') IS NULL
       OR to_regclass('"finance_schema"."cashbox_history"') IS NULL THEN
      RETURN;
    END IF;
    UPDATE "finance_schema"."manager_share_fix_259" f
       SET "sold_at" = (
         SELECT s."createdAt"
           FROM "order_schema"."order_settlement" s
          WHERE s."order_id" = f."order_id"
            AND s."kind" = 'sale'
            AND s."courier_id" IS NULL
            AND s."createdAt" <= h."createdAt"
          ORDER BY s."createdAt" DESC, s."id" DESC
          LIMIT 1
       )
      FROM "finance_schema"."cashbox_history" h
     WHERE h."id" = f."history_id"
       AND f."sold_at" IS NULL;
  END
  $$
`;

export const MANAGER_SHARE_FIX_SOLD_AT_DOWN_SQL = `
  DO $$
  BEGIN
    IF to_regclass('"finance_schema"."manager_share_fix_259"') IS NULL THEN
      RETURN;
    END IF;
    ALTER TABLE "finance_schema"."manager_share_fix_259" DROP COLUMN IF EXISTS "sold_at";
  END
  $$
`;

export class ManagerShareFixSoldAt1716000000260 implements MigrationInterface {
  name = 'ManagerShareFixSoldAt1716000000260';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(MANAGER_SHARE_FIX_SOLD_AT_UP_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(MANAGER_SHARE_FIX_SOLD_AT_DOWN_SQL);
  }
}
