import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FpzBN1uK davomi (2026-12-04) — 259 TUZATISH QATORLARI KURYER QATORIDEK KO'RINSIN.
 *
 * Dilshod: «manager sotsa ham huddi kurier nikidey bo'lishi kerak», «beepost da qandey bo'lsa huddi shundey».
 * Menejer 0 so'mga (yoki tarifidan arzon) sotganda filial kassasidagi chiqim kuryer va market qatorlari bilan
 * bir xil ko'rinishi kerak: manba «Sotuv», izoh «0 so'mlik mahsulot sotuvi» / «X so'mlik mahsulot sotuvi» /
 * «… qisman sotuvi», yaratuvchi — sotgan menejer. Kod tomoni (order-lifecycle) yangi sotuvlarni shunday yozadi.
 *
 * Migratsiya 259 eski sotuvlar uchun yozgan qatorlarda esa izoh «Tuzatish (FpzBN1uK): …» va yaratuvchi yo'q
 * (ro'yxatda kim sotgani, popupda «Qayerga» chiqmaydi). Bu migratsiya o'sha qatorlarning FAQAT `comment` va
 * `created_by` ini o'sha sotuvning market qatoridan oladi. Eski kod sotuv izohini hamma oyoqqa bir xil yozgan,
 * market tarifi esa menejer ulushini doim qoplaydi (`assertTariffCoversShares`), ya'ni market qatoridagi izoh
 * aynan yangi kod filial qatoriga yozadigan izoh. Market qatori — shu buyurtmaning `sell` qatorlaridan sotuv
 * vaqtiga (`manager_share_fix_259.sold_at`, mig 260) eng yaqini, tuzatishdan oldin yozilgani. Topilmasa izoh
 * yig'ilgan puldan tuziladi, yaratuvchi esa bo'sh qoladi.
 *
 * Summa, balanslar, `balance_after`, manba turi va jadvallarga TEGILMAYDI. Belgi saqlanadi: `dedup_epoch` =
 * `fix-259:FpzBN1uK` va `manager_share_fix_259` jadvali. Prod'da 259 → 260 → 267 bir deploy'da ketma-ket
 * yuradi, test/lokalda faqat shu migratsiya yuradi — natija bir xil. Qayta yurgizish xavfsiz: faqat hali
 * «Tuzatish (FpzBN1uK)» izohli qatorlar o'zgaradi. Jadval yo'q muhitda o'tkazib yuboriladi.
 */
export const MANAGER_SHARE_FIX_SALE_COMMENT_UP_SQL = `
  DO $$
  DECLARE
    updated integer;
  BEGIN
    IF to_regclass('"finance_schema"."manager_share_fix_259"') IS NULL
       OR to_regclass('"finance_schema"."cashbox_history"') IS NULL
       OR to_regclass('"finance_schema"."cashboxes"') IS NULL
       OR to_regclass('"order_schema"."orders"') IS NULL THEN
      RETURN;
    END IF;

    WITH src AS (
      SELECT h."id" AS history_id,
             mk."comment" AS market_comment,
             mk."created_by" AS seller_id,
             COALESCE(o."sale_collectible_amount", o."total_price") AS collectible,
             o."total_price" AS total_price
        FROM "finance_schema"."manager_share_fix_259" f
        JOIN "finance_schema"."cashbox_history" h ON h."id" = f."history_id"
        JOIN "order_schema"."orders" o ON o."id" = f."order_id"
        LEFT JOIN LATERAL (
          SELECT mh."comment", mh."created_by"
            FROM "finance_schema"."cashbox_history" mh
            JOIN "finance_schema"."cashboxes" mc ON mc."id" = mh."cashbox_id"
           WHERE mh."source_id" = f."order_id"
             AND mh."source_type" = 'sell'
             AND mh."is_deleted" = false
             AND mc."cashbox_type" = 'markets'
             AND mh."createdAt" <= h."createdAt"
           ORDER BY abs(extract(epoch FROM (mh."createdAt" - COALESCE(f."sold_at", h."createdAt")))),
                    mh."id" DESC
           LIMIT 1
        ) mk ON true
       WHERE h."comment" LIKE 'Tuzatish (FpzBN1uK)%'
    )
    UPDATE "finance_schema"."cashbox_history" h
       SET "comment" = CASE
             WHEN src.market_comment LIKE '%so''mlik%' THEN src.market_comment
             WHEN COALESCE(src.collectible, 0) = 0 AND COALESCE(src.total_price, 0) > 0 THEN
               trunc(src.total_price)::bigint::text ||
                 ' so''mlik buyurtma — mijoz oldindan to''lagan, naqd yig''ilmadi'
             ELSE trunc(COALESCE(src.collectible, 0))::bigint::text || ' so''mlik mahsulot sotuvi'
           END,
           "created_by" = COALESCE(h."created_by", src.seller_id)
      FROM src
     WHERE h."id" = src.history_id;

    GET DIAGNOSTICS updated = ROW_COUNT;
    RAISE NOTICE 'ManagerShareFixSaleComment: % ta 259 tuzatish qatori sotuv izohiga keltirildi', updated;
  END
  $$
`;

export const MANAGER_SHARE_FIX_SALE_COMMENT_DOWN_SQL = `
  DO $$
  BEGIN
    IF to_regclass('"finance_schema"."manager_share_fix_259"') IS NULL
       OR to_regclass('"finance_schema"."cashbox_history"') IS NULL THEN
      RETURN;
    END IF;
    UPDATE "finance_schema"."cashbox_history" h
       SET "comment" =
             'Tuzatish (FpzBN1uK): menejer ulushining yig''ilgan puldan oshgan qismi ' ||
             trunc(f."amount")::bigint::text || ' so''m filial kassasidan — eski sotuvda yozilmagan edi',
           "created_by" = NULL
      FROM "finance_schema"."manager_share_fix_259" f
     WHERE h."id" = f."history_id"
       AND h."dedup_epoch" = 'fix-259:FpzBN1uK'
       AND h."comment" NOT LIKE 'Tuzatish (FpzBN1uK)%';
  END
  $$
`;

export class ManagerShareFixSaleComment1716000000267 implements MigrationInterface {
  name = 'ManagerShareFixSaleComment1716000000267';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(MANAGER_SHARE_FIX_SALE_COMMENT_UP_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(MANAGER_SHARE_FIX_SALE_COMMENT_DOWN_SQL);
  }
}
