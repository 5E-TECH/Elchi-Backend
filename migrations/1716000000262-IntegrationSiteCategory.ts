import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * «SAYT» TOIFASI (2026-12-03, Integratsiyalar qayta dizayni).
 *
 * Tashqi saytlar (Alion, Inhayat, Lidershop, Donoxon…) hozir ikki xil
 * yozilgan: yangi ustadan — `role='source', category='marketplace'`,
 * eskilari — migratsiya 033 sukuti bilan `role='carrier', category='cargo'`.
 * Natijada Donoxon kabi saytlar «Tashqi tizimlar»da «buzilgan yetkazuvchi»
 * bo'lib ko'rinardi va ularga posilka jo'natishga ham ruxsat bor edi.
 *
 * Sayt belgilari (hammasi birga):
 *  - market bog'langan (`market_id`) — buyurtma saytdan olinadi;
 *  - CRM, to'lov yoki jadval EMAS (`category`, `role`);
 *  - posilka jo'natish sozlanmagan (`dispatch_config.endpoint` bo'sh) —
 *    haqiqiy yetkazuvchi emas;
 *  - CRM voronkasi yoqilmagan (`inbound_order_config.enabled`).
 * Shu qatorlar `role='source', category='site'` bo'ladi. Boshqa maydonlarga
 * (kalit, xarita, status sozlamasi) tegilmaydi.
 *
 * Qayta yurgizish xavfsiz. Ustun yoki jadval yo'q muhitda o'tkaziladi.
 * down(): saytlar `category='marketplace'` ga qaytadi (rol `source` qoladi —
 * avvalgi `carrier` sukuti xato edi).
 */
export const INTEGRATION_SITE_CATEGORY_SQL = `
  DO $$
  DECLARE
    moved integer := 0;
  BEGIN
    IF to_regclass('"integration_schema"."external_integrations"') IS NULL THEN
      RAISE NOTICE 'IntegrationSiteCategory: external_integrations yo''q — o''tkazildi';
      RETURN;
    END IF;

    UPDATE "integration_schema"."external_integrations" i
       SET "role" = 'source',
           "category" = 'site',
           "updatedAt" = now()
     WHERE i."is_deleted" = false
       AND i."market_id" IS NOT NULL
       AND COALESCE(i."category", 'other') NOT IN ('site', 'crm', 'payment', 'spreadsheet')
       AND COALESCE(i."role", 'carrier') NOT IN ('payment', 'mirror')
       AND COALESCE(btrim(i."dispatch_config"->>'endpoint'), '') = ''
       AND lower(COALESCE(i."inbound_order_config"->>'enabled', 'false')) <> 'true';
    GET DIAGNOSTICS moved = ROW_COUNT;

    RAISE NOTICE 'IntegrationSiteCategory: % ta ulanish «sayt» toifasiga o''tkazildi', moved;
  END
  $$
`;

export class IntegrationSiteCategory1716000000262 implements MigrationInterface {
  name = 'IntegrationSiteCategory1716000000262';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(INTEGRATION_SITE_CATEGORY_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"integration_schema"."external_integrations"') IS NOT NULL THEN
          UPDATE "integration_schema"."external_integrations"
             SET "category" = 'marketplace'
           WHERE "category" = 'site';
        END IF;
      END
      $$
    `);
  }
}
