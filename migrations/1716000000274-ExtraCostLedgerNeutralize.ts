import { MigrationInterface, QueryRunner } from 'typeorm';
import { buildExtraCostNeutralizeSql } from '../libs/common/src/finance/extra-cost-ledger';

/**
 * Qo'shimcha xarajat «Daftar»dan chiqariladi (ega 2026-12-06: «Ha, to'xtat va
 * 3 428 000 ni tuzatish yozuvi bilan qaytar»).
 *
 * Buyurtma qo'shimcha xarajati kompaniya pulini o'zgartirmaydi (market kassasi
 * −E, kuryer/filial kassasi −E; Umumiy balans o'zgarmaydi), lekin daftarga −E
 * yozilib kelgan va «Daftar qoldig'i» Umumiy balansdan past ko'rinardi
 * (prod 2026-12-06: 115 ta yozuv, sof −3 428 000). Kod endi bunday yozuv
 * yozmaydi; bu migratsiya o'tgan yozuvlarni BITTA `correction` qatori bilan
 * neytrallaydi:
 *
 *   amount = −SUM(amount) — tirik `sell_extra_cost`, `cancel_extra_cost`,
 *            `correction` + `rollback-extra:*` (va avvalgi neytrallash).
 *
 * Summa ishga tushganda hisoblanadi (releasegacha qo'shilganlar ham kiradi),
 * yozuvchilar bilan bir xil advisory qulf ostida, zanjir davomi
 * (`balance_before` = oxirgi tirik qator). Eski qatorlarga TEGILMAYDI (tarix
 * saqlanadi). P&L bu qatorni hisoblamaydi (`pnlSql`, kalit
 * `extra-cost-neutralize:*`). Qayta yurgizish xavfsiz: qoldiq 0 bo'lsa hech
 * narsa yozilmaydi. Deploy oralig'ida eski servis yozib qo'ygan qatorni yangi
 * finance-service ishga tushganda xuddi shu SQL bilan neytrallaydi.
 *
 * `down` — tuzatish qatorlari soft-delete qilinmaydi (zanjir davom etib
 * ketgan); kerak bo'lsa teskari `correction` qo'lda yoziladi.
 */
export class ExtraCostLedgerNeutralize1716000000274 implements MigrationInterface {
  name = 'ExtraCostLedgerNeutralize1716000000274';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      buildExtraCostNeutralizeSql('finance_schema.financial_balance_history'),
    );
  }

  public async down(): Promise<void> {
    // Ataylab bo'sh — yuqoridagi izohga qarang.
  }
}
