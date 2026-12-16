-- Ombor auditi 2026-12-12 (№1, №2, №5): qotgan bandlar — FAQAT O'QISH (dry-run).
--
-- Nima uchun: PR «qotgan bandlar» gacha quyidagi holatlarda catalog bandi
-- (`catalog_schema.stock_reservations.status = 'RESERVED'`) abadiy qolardi va
-- «Mavjud» qoldiqni kamaytirib turardi:
--   №1  ombor buyurtmasi filialda / HQ'da KURYERSIZ sotildi (menejer) — chiqim yo'q;
--   №2  bekor qilindi: uy filialida — omborga qaytmadi; boshqa filialda — chiqim yo'q;
--   №5  menejer qisman sotuvining bolasi (qolgan qism) uy filialida — qaytmadi.
-- Tuzatishdan keyin bu holatlar avtomatik yopiladi; bu so'rov faqat ESKI
-- (tuzatishgacha qotgan) qatorlarni ko'rsatadi.
--
-- Qoida: prod'da sessiyalar o'zi ishga tushirmaydi — koordinator ega ruxsati
-- bilan. So'rov hech narsa yozmaydi (READ ONLY tranzaksiya, oxirida ROLLBACK).
-- 2026-12-12 holati: prod'da band 0 ta, ombordan buyurtma 0 ta — natija bo'sh
-- kutiladi, backfill kerak emas. Bo'sh bo'lmasa — bir martalik tuzatish
-- alohida ish (ega qarori), bu fayl uni QILMAYDI.
--
-- Ishga tushirish (bitta bazada `order_schema` va `catalog_schema`):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/ops/warehouse-stuck-reservations-dry-run.sql

BEGIN READ ONLY;

-- 1) RESERVED band, lekin buyurtma sotilgan / bekor / yopilgan / o'chirilgan /
--    umuman yo'q. `kerakli_amal` — tuzatish qanday bo'lishi kerakligi (taxmin):
--      OUT     — tovar mijozga yoki marketga ketgan (sotuv; uydan tashqarida bekor);
--      RETURN  — tovar ombor filialida (uy filialida bekor turibdi) → band bo'shaydi;
--      RELEASE — buyurtma o'chirilgan / yo'q / jo'natilmasdan bekor.
WITH reserved AS (
  SELECT r.order_id,
         r.warehouse_id,
         count(*)                AS qatorlar,
         sum(r.qty)              AS dona,
         min(r."createdAt")      AS band_vaqti
    FROM catalog_schema.stock_reservations r
   WHERE r.status = 'RESERVED'
   GROUP BY r.order_id, r.warehouse_id
)
SELECT rs.order_id,
       rs.warehouse_id,
       rs.qatorlar,
       rs.dona,
       rs.band_vaqti,
       o.status::text            AS buyurtma_holati,
       o.is_deleted              AS ochirilgan,
       o.holder_type::text       AS egasi,
       o.holder_branch_id,
       o.home_branch_id,
       o."updatedAt"             AS oxirgi_ozgarish,
       CASE
         WHEN o.id IS NULL OR o.is_deleted                                THEN 'RELEASE'
         WHEN o.status::text IN ('sold', 'paid', 'partly_paid')           THEN 'OUT'
         -- Omborga qaytib yopilgan (RETURN outbox'da qolgan) yoki marketga
         -- topshirilgan (OUT kerak) — custody tarixi va outbox'ni ko'ring.
         WHEN o.status::text = 'returned_to_market'                       THEN 'RETURN yoki OUT — tekshirish'
         WHEN o.status::text IN ('cancelled', 'cancelled (sent)', 'closed')
              AND o.holder_type::text = 'BRANCH'
              AND o.holder_branch_id = o.home_branch_id                   THEN 'RETURN'
         -- HQ'da turibdi: Markaziy ombor buyurtmasi (uy = HQ) bo'lsa RETURN,
         -- viloyat ombori buyurtmasi bo'lsa OUT (uydan tashqarida).
         WHEN o.status::text IN ('cancelled', 'cancelled (sent)', 'closed')
              AND o.holder_type::text = 'HQ'                              THEN 'uy HQ bo''lsa RETURN, aks holda OUT'
         WHEN o.status::text IN ('cancelled', 'cancelled (sent)', 'closed')
                                                                          THEN 'OUT'
         ELSE 'jonli — tegilmaydi'
       END                        AS kerakli_amal
  FROM reserved rs
  LEFT JOIN order_schema.orders o ON o.id = rs.order_id
 WHERE o.id IS NULL
    OR o.is_deleted
    OR o.status::text IN ('sold', 'paid', 'partly_paid',
                          'cancelled', 'cancelled (sent)',
                          'returned_to_market', 'closed')
 ORDER BY kerakli_amal, rs.band_vaqti;

-- 2) №5: qisman sotuv bolasi (qolgan qism) uy filialida `cancelled` bo'lib
--    turibdi — omborga qaytmagan. Bolaning o'z bandi yo'q (band otada),
--    shuning uchun 1-so'rovda chiqmaydi. Marketga topshirib bo'lmaydi (409).
SELECT c.id                       AS bola_id,
       c.parent_order_id          AS ota_id,
       c.warehouse_id,
       c.home_branch_id,
       c.holder_type::text        AS egasi,
       c.holder_branch_id,
       c."createdAt"              AS yaratilgan,
       (SELECT coalesce(sum(i.quantity), 0)
          FROM order_schema.order_items i
         WHERE i.order_id = c.id) AS dona
  FROM order_schema.orders c
 WHERE c.fulfillment_source = 'WAREHOUSE'
   AND c.parent_order_id IS NOT NULL
   AND c.is_deleted = false
   AND c.status::text = 'cancelled'
   AND (
         (c.holder_type::text = 'BRANCH' AND c.holder_branch_id = c.home_branch_id)
      OR c.holder_type::text = 'HQ'
       )
 ORDER BY c."createdAt";

-- 3) Qisqa yig'indi: qancha band qotgan va «Mavjud» dan qancha dona yeyilgan.
SELECT r.warehouse_id,
       count(DISTINCT r.order_id) AS buyurtmalar,
       sum(r.qty)                 AS band_dona
  FROM catalog_schema.stock_reservations r
  LEFT JOIN order_schema.orders o ON o.id = r.order_id
 WHERE r.status = 'RESERVED'
   AND (o.id IS NULL
        OR o.is_deleted
        OR o.status::text IN ('sold', 'paid', 'partly_paid',
                              'cancelled', 'cancelled (sent)',
                              'returned_to_market', 'closed'))
 GROUP BY r.warehouse_id
 ORDER BY r.warehouse_id;

ROLLBACK;
