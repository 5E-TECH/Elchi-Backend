import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * HAMKOR SOTUVCHISINING NOMI (2026-12-03, «Marketplace'lar» → «Sotuvchilar»
 * tabi: «Ulardagi sotuvchi» ustuni).
 *
 * `POST /partner/markets` sotuvchi nomini (`name`) faqat market nomiga
 * ishlatardi — hamkor tomonidagi nom hech qayerda saqlanmasdi, market esa
 * keyin qayta nomlanishi mumkin. Endi `partner_market_refs.seller_name`
 * (NULL bo'lishi mumkin): market yaratilganda yoziladi, keyingi
 * `POST /partner/markets` chaqiruvi nom o'zgargan bo'lsa yangilaydi.
 *
 * Mavjud qatorlar NULL qoladi (backfill yo'q — nom boshqa servisda, market
 * nomi esa sotuvchi nomi emas). Admin ekrani NULL bo'lsa market nomini
 * ko'rsatadi. Jadval yo'q muhitda o'tkaziladi.
 */
export const PARTNER_MARKET_REF_SELLER_NAME_SQL = `
  DO $$
  BEGIN
    IF to_regclass('"integration_schema"."partner_market_refs"') IS NULL THEN
      RAISE NOTICE 'PartnerMarketRefSellerName: partner_market_refs yo''q — o''tkazildi';
      RETURN;
    END IF;
    ALTER TABLE "integration_schema"."partner_market_refs"
      ADD COLUMN IF NOT EXISTS "seller_name" varchar NULL;
  END
  $$
`;

export class PartnerMarketRefSellerName1716000000266
  implements MigrationInterface
{
  name = 'PartnerMarketRefSellerName1716000000266';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(PARTNER_MARKET_REF_SELLER_NAME_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('"integration_schema"."partner_market_refs"') IS NOT NULL THEN
          ALTER TABLE "integration_schema"."partner_market_refs"
            DROP COLUMN IF EXISTS "seller_name";
        END IF;
      END
      $$
    `);
  }
}
