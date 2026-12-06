-- Tuman boshqa viloyatga o'tkazilgach HQ'da QOTIB QOLGAN buyurtmalar
-- (prod 2026-12-06) — FAQAT O'QISH, shaxsiy ma'lumotsiz (mijoz ismi/telefoni yo'q).
--
-- Qotgan buyurtma: HQ'ning YANGI (status='new') pochtasida turibdi, lekin
-- tumanining xizmat viloyati (assigned_region ?? region_id) pochta viloyatidan
-- farqli. Bunday pochta eski viloyat filialiga ham (409
-- district_not_served_by_branch), yangi viloyat filialiga ham (LC-09)
-- jo'natilmaydi.
--
--   docker exec -i elchi-postgres sh -c \
--     'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -P pager=off -f -' \
--     < scripts/logistics/district-moved-stuck-orders.sql
--
-- Tuzatish: logistics reliz (fix/district-transfer-routing) chiqqach
-- «Yangi pochtalar» ochilganda o'zi ko'chiradi; undan oldin — har tuman uchun
-- POST /district/:id/rehome-open-orders (SUPERADMIN/ADMIN, idempotent).

\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo '== 1. Oxirgi 30 kunda viloyati o''zgartirilgan tumanlar (audit)'
SELECT l.created_at::timestamptz(0) AS qachon,
       l.entity_id AS tuman_id,
       d.name AS tuman,
       l.old_value ->> 'assigned_region' AS eski_assigned,
       l.new_value ->> 'assigned_region' AS yangi_assigned,
       d.region_id AS geografik_viloyat,
       l.user_id, l.user_role
FROM logistics_schema.activity_logs l
LEFT JOIN logistics_schema.districts d ON d.id::text = l.entity_id
WHERE l.entity_type = 'District'
  AND l.created_at > now() - interval '30 days'
  AND l.new_value ? 'assigned_region'
  AND (l.old_value ->> 'assigned_region') IS DISTINCT FROM (l.new_value ->> 'assigned_region')
ORDER BY l.created_at;

\echo '== 2. Qotgan buyurtmalar: YANGI pochtada, tuman xizmat viloyati ≠ pochta viloyati'
SELECT o.id AS buyurtma,
       o.status,
       o."createdAt"::timestamptz(0) AS yaratilgan,
       o.district_id AS tuman_id,
       d.name AS tuman,
       p.id AS pochta,
       p.region_id AS pochta_viloyati,
       COALESCE(d.assigned_region, d.region_id) AS xizmat_viloyati,
       o.region_id AS buyurtma_viloyati,
       o.holder_type, o.holder_branch_id,
       (COALESCE(o.courier_id::text, '0') <> '0'
         OR COALESCE(o.holder_courier_id::text, '0') <> '0') AS kuryerda,
       o.current_batch_id AS partiya,
       o.total_price
FROM order_schema.orders o
JOIN logistics_schema.posts p ON p.id = o.post_id
JOIN logistics_schema.districts d ON d.id = o.district_id
WHERE p.status = 'new'
  AND o.is_deleted = false
  AND COALESCE(d.assigned_region, d.region_id) <> p.region_id
ORDER BY o."createdAt";

\echo '== 3. Tuman bo''yicha jami (qaysi tumanlar uchun rehome kerak)'
SELECT o.district_id AS tuman_id,
       d.name AS tuman,
       p.region_id AS pochta_viloyati,
       COALESCE(d.assigned_region, d.region_id) AS xizmat_viloyati,
       count(*) AS jami,
       count(*) FILTER (WHERE o.status = 'received') AS qabul_qilingan,
       min(o."createdAt")::timestamptz(0) AS eng_eski,
       sum(o.total_price) AS summa
FROM order_schema.orders o
JOIN logistics_schema.posts p ON p.id = o.post_id
JOIN logistics_schema.districts d ON d.id = o.district_id
WHERE p.status = 'new'
  AND o.is_deleted = false
  AND COALESCE(d.assigned_region, d.region_id) <> p.region_id
GROUP BY 1, 2, 3, 4
ORDER BY jami DESC;

\echo '== 4. Shu tumanlarning boshqa ochiq buyurtmalari (pochtasiz yoki filial/yo''lda) — qo''shimcha tekshiruv'
SELECT o.status, o.holder_type, (o.post_id IS NULL) AS pochtasiz, count(*)
FROM order_schema.orders o
JOIN logistics_schema.districts d ON d.id = o.district_id
WHERE o.is_deleted = false
  AND d.assigned_region IS NOT NULL
  AND d.assigned_region <> d.region_id
  AND o.status IN ('new', 'received', 'on the road', 'waiting')
GROUP BY 1, 2, 3
ORDER BY 4 DESC;

ROLLBACK;
