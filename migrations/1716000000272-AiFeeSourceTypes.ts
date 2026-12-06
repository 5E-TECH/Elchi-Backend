import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI hamyon (ega 2026-12-06) — «kassadan yechish» rejimi uchun finance enum
 * qiymatlari (PickupVisits 198 naqshi, qayta yurgizish xavfsiz):
 *
 *  - `cashbox_history_source_type_enum` += `ai_fee` (market kassasi chiqimi —
 *    kunlik AI buyurtmalar haqi), `ai_balance_transfer` (oldindan to'lov →
 *    kassa: qolgan AI balansi market kassasiga kirim);
 *  - `financial_balance_history_source_type_enum` += `ai_fee` (P&L kirimi,
 *    yalpi daromad — `pnl.ts` GROSS_SOURCES).
 *
 * Faqat enum qiymati qo'shiladi; jadval va qatorlarga tegilmaydi. `down` —
 * PG enum qiymatini o'chirib bo'lmaydi (ishlatilmagan qiymat zararsiz).
 */
export class AiFeeSourceTypes1716000000272 implements MigrationInterface {
  name = 'AiFeeSourceTypes1716000000272';

  private async addEnumValue(
    queryRunner: QueryRunner,
    typeName: string,
    value: string,
  ): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regtype('"finance_schema"."${typeName}"') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM pg_enum e
            JOIN pg_type t ON t.oid = e.enumtypid
            JOIN pg_namespace n ON n.oid = t.typnamespace
            WHERE n.nspname = 'finance_schema'
              AND t.typname = '${typeName}'
              AND e.enumlabel = '${value}'
          ) THEN
          ALTER TYPE "finance_schema"."${typeName}" ADD VALUE '${value}';
        END IF;
      END $$;
    `);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.addEnumValue(
      queryRunner,
      'cashbox_history_source_type_enum',
      'ai_fee',
    );
    await this.addEnumValue(
      queryRunner,
      'cashbox_history_source_type_enum',
      'ai_balance_transfer',
    );
    await this.addEnumValue(
      queryRunner,
      'financial_balance_history_source_type_enum',
      'ai_fee',
    );
  }

  public async down(): Promise<void> {
    // PG enum qiymatini olib tashlash yo'q — ishlatilmagan qiymat zararsiz.
  }
}
