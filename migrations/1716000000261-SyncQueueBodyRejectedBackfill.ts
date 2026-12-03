import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * MARKETPLACE STATUS YUBORISH — "YETKAZILDI" DEB YOZILGAN RAD ETILGANLAR
 * (2026-12-03, Integratsiyalar → Marketplace).
 *
 * Courier API (Lidershop, Alion; Olcha uslubi) xatoni ham HTTP 200 bilan,
 * tanada `{"success": false, "status": 400, "msg": ...}` qilib qaytaradi.
 * Navbat faqat HTTP kodiga qaragani uchun bunday javob "yetkazildi"
 * (`completed`) deb yozilgan: prod'da Lidershop'ning 789 qatorining HAMMASI
 * aslida `"order_id kiritilmagan"` bilan rad etilgan — birorta status
 * yetmagan, panel esa 100% ko'rsatgan. Kod endi bunday javobni xato deb
 * biladi (integration-service `partnerBodyRejection`); bu migratsiya eski
 * qatorlarni haqiqatga moslaydi:
 *
 *  1. `sync_queue`: `completed`/`success` + saqlangan javobda
 *     `success = false` → `permanently_failed`, `last_error` — hamkor sababi.
 *     Shundan keyin ulanish sahifasidagi «Yiqilganlarni qayta urinish» har
 *     buyurtmaning faqat OXIRGI holatini qayta yuboradi.
 *  2. `sync_history`: shu urinishlar `success` → `failed` (jurnal va
 *     metrika to'g'ri bo'lsin). Asl javob `result.response` ichida qoladi.
 *  3. `external_integrations.total_synced_orders` — tegilgan ulanishlarda
 *     haqiqatda yetkazilgan qatorlar soniga qayta sanaladi.
 *
 * Faqat tanasida `success = false` aniq yozilgan qatorlar. Qayta yurgizish
 * xavfsiz (ikkinchi marta mos qator qolmaydi). Jadval yo'q muhitda
 * o'tkazib yuboriladi.
 *
 * down(): no-op — "yetkazildi" holatiga qaytarish yolg'on ma'lumotni
 * tiklash bo'lardi.
 */
export const SYNC_QUEUE_BODY_REJECTED_BACKFILL_SQL = `
  DO $$
  DECLARE
    queue_fixed integer := 0;
    history_fixed integer := 0;
    touched bigint[] := ARRAY[]::bigint[];
    prefix constant text := 'hamkor rad etdi (javobda success=false): ';
  BEGIN
    IF to_regclass('"integration_schema"."sync_queue"') IS NULL THEN
      RAISE NOTICE 'SyncQueueBodyRejectedBackfill: sync_queue yo''q — o''tkazildi';
      RETURN;
    END IF;

    WITH fixed AS (
      UPDATE "integration_schema"."sync_queue" q
         SET "status" = 'permanently_failed',
             "last_error" = prefix || COALESCE(
               NULLIF(btrim(q."last_response"->'data'->'raw'->>'msg'), ''),
               NULLIF(btrim(q."last_response"->'data'->'raw'->>'message'), ''),
               NULLIF(btrim(q."last_response"->'data'->'raw'->>'error'), ''),
               left((q."last_response"->'data'->'raw')::text, 300)
             ),
             "synced_at" = NULL,
             "next_retry_at" = NULL
       WHERE q."status" IN ('completed', 'success')
         AND lower(q."last_response"->'data'->'raw'->>'success') = 'false'
       RETURNING q."integration_id"
    )
    SELECT count(*)::integer,
           COALESCE(array_agg(DISTINCT "integration_id"), ARRAY[]::bigint[])
      INTO queue_fixed, touched
      FROM fixed;

    IF to_regclass('"integration_schema"."sync_history"') IS NOT NULL THEN
      UPDATE "integration_schema"."sync_history" h
         SET "status" = 'failed',
             "synced_orders" = 0,
             "result" = jsonb_build_object(
               'error', prefix || COALESCE(
                 NULLIF(btrim(h."result"->'data'->'raw'->>'msg'), ''),
                 NULLIF(btrim(h."result"->'data'->'raw'->>'message'), ''),
                 NULLIF(btrim(h."result"->'data'->'raw'->>'error'), ''),
                 left((h."result"->'data'->'raw')::text, 300)
               ),
               'response', h."result"
             )
       WHERE h."status" = 'success'
         AND lower(h."result"->'data'->'raw'->>'success') = 'false';
      GET DIAGNOSTICS history_fixed = ROW_COUNT;
    END IF;

    IF cardinality(touched) > 0
       AND to_regclass('"integration_schema"."external_integrations"') IS NOT NULL THEN
      UPDATE "integration_schema"."external_integrations" i
         SET "total_synced_orders" = (
           SELECT count(*)
             FROM "integration_schema"."sync_queue" q
            WHERE q."integration_id" = i."id"
              AND q."is_deleted" = false
              AND q."status" IN ('completed', 'success')
         )
       WHERE i."id" = ANY(touched);
    END IF;

    RAISE NOTICE 'SyncQueueBodyRejectedBackfill: navbat % ta, jurnal % ta qator rad etilgan deb tuzatildi (ulanishlar: %)',
      queue_fixed, history_fixed, touched;
  END
  $$
`;

export class SyncQueueBodyRejectedBackfill1716000000261 implements MigrationInterface {
  name = 'SyncQueueBodyRejectedBackfill1716000000261';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(SYNC_QUEUE_BODY_REJECTED_BACKFILL_SQL);
  }

  public async down(): Promise<void> {
    // Ataylab bo'sh — yuqoridagi izohga qarang.
  }
}
