import { FinancialSource_type } from '../enums';

/**
 * BUYURTMA QO'SHIMCHA XARAJATI VA DAFTAR (ega 2026-12-06).
 *
 * Qo'shimcha xarajat kompaniya pulini o'zgartirmaydi: market kassasidan
 * (`for_market`) E ayriladi va pulni amalda sarflagan kuryer/filial
 * kassasidan ham E chiqim qilinadi — Umumiy balans (`current_situation`)
 * o'zgarmaydi. Ilgari baribir «Daftar» (`financial_balance_history`) ga −E
 * yozilardi (`sell_extra_cost` / `cancel_extra_cost`, rollback'da
 * `correction` + `rollback-extra:*`) va «Daftar qoldig'i» Umumiy balansdan
 * shu summa bilan past ko'rinardi (prod 2026-12-06: 115 ta, −3 428 000).
 *
 * Endi:
 *   • order-service bu yozuvlarni yubormaydi; finance-service eski koddan
 *     qolgan outbox xabarlarini ham yozmaydi (`isExtraCostLedgerEntry`).
 *   • O'tgan yozuvlar bitta tuzatish bilan neytrallanadi (migratsiya 268,
 *     `EXTRA_COST_NEUTRALIZE_LEDGER_PREFIX`).
 *   • P&L ularni avvalgidek hisoblamaydi (`pnlSql`), xarajat hisoboti esa
 *     qo'shimcha xarajatni kassa oyoqlaridan o'qiydi (`expense-report.ts`).
 */

/** Daftardagi eski qo'shimcha xarajat manbalari (yangi yozuv yo'q). */
export const EXTRA_COST_LEDGER_SOURCES: readonly FinancialSource_type[] =
  Object.freeze([
    FinancialSource_type.SELL_EXTRA_COST,
    FinancialSource_type.CANCEL_EXTRA_COST,
  ]);

/** Rollback'dagi qo'shimcha xarajat qaytarilishi (`correction`) kaliti. */
export const EXTRA_COST_ROLLBACK_LEDGER_PREFIX = 'rollback-extra:';

/** Eski qo'shimcha xarajat yozuvlarini neytrallagan tuzatish kaliti. */
export const EXTRA_COST_NEUTRALIZE_LEDGER_PREFIX = 'extra-cost-neutralize:';

/**
 * Pochta QOPLAGAN qo'shimcha xarajat (market sozlamasi
 * `extra_cost_paid_by_post`, ega 2026-12-24) — `correction` yozuvi: sotuv /
 * bekorda −E, rollbackda +E. Bu kompaniyaning HAQIQIY xarajati: sotuvchi
 * kassasidan E chiqadi, market kassasidan esa yechilmaydi. Shuning uchun
 * daftarga yoziladi, P&L da xarajat, hisobotda «Kuryer haqi».
 */
export const POST_EXTRA_COST_LEDGER_PREFIX = 'post-extra:';

/**
 * Rollback qo'shimcha xarajatni kassalarga qaytarganda yozadigan izohlar
 * (`correction` kirimi). Xarajat hisoboti market kassasidagi qaytarishni
 * aynan shu matn bo'yicha taniydi — matnni o'zgartirsangiz hisobot ham
 * o'zgaradi (eski qatorlar eski matn bilan qoladi).
 */
export const EXTRA_COST_ROLLBACK_COMMENT = {
  sold: "Qo'shimcha xarajat orqaga qaytarildi",
  cancelled:
    "Bekor qilingan buyurtmaga yozilgan qo'shimcha xarajat orqaga qaytarildi",
} as const;

export const EXTRA_COST_ROLLBACK_COMMENTS: readonly string[] = Object.freeze([
  EXTRA_COST_ROLLBACK_COMMENT.sold,
  EXTRA_COST_ROLLBACK_COMMENT.cancelled,
]);

/**
 * Daftarga endi yozilmaydigan qo'shimcha xarajat yozuvimi (sotuv/bekor
 * xarajati yoki uning rollback qaytarilishi).
 */
export function isExtraCostLedgerEntry(input: {
  source_type: string | null | undefined;
  dedup_key?: string | null;
}): boolean {
  const source = String(input.source_type ?? '');
  if ((EXTRA_COST_LEDGER_SOURCES as readonly string[]).includes(source)) {
    return true;
  }
  return (
    source === FinancialSource_type.CORRECTION &&
    String(input.dedup_key ?? '').startsWith(EXTRA_COST_ROLLBACK_LEDGER_PREFIX)
  );
}

/**
 * Daftar yozuvchilari bilan bir xil advisory qulf
 * (`FinanceServiceService.FBH_ADVISORY_LOCK_KEY`) — `balance_before/after`
 * zanjiri buzilmasin.
 */
export const FINANCIAL_BALANCE_ADVISORY_LOCK_KEY = 947_310_021;

/**
 * Eski qo'shimcha xarajat yozuvlarini neytrallash (migratsiya 274 va
 * finance-service ishga tushishi). Bitta SQL bayonot (DO bloki), idempotent:
 *
 *   qoldiq = SUM(amount) — tirik `sell_extra_cost`, `cancel_extra_cost`,
 *            `correction` + `rollback-extra:*` va avvalgi neytrallash qatorlari.
 *   qoldiq ≠ 0 bo'lsa — bitta `correction` (amount = −qoldiq), kalit
 *   `extra-cost-neutralize:<qamralgan qatorlarning eng katta id si>`;
 *   izohdagi son — oxirgi neytrallashdan keyin qo'shilgan qatorlar.
 *
 * Summa hardcode emas: deploy paytigacha yozilganlar ham qamraladi. Migratsiya
 * eski servislar hali ishlab turganda yuradi — shu oraliqda eski finance
 * yozib qo'ygan qator yangi finance ishga tushganda (`onModuleInit`) shu SQL
 * bilan neytrallanadi; qoldiq 0 bo'lsa hech narsa yozilmaydi.
 *
 * `table` — kod ichidan (sxema bilan) beriladi, foydalanuvchi matni kirmaydi.
 */
export function buildExtraCostNeutralizeSql(table: string): string {
  const quoted = table
    .split('.')
    .map((part) => `"${part.replace(/"/g, '')}"`)
    .join('.');
  const regclass = quoted.replace(/'/g, "''");
  const sources = EXTRA_COST_LEDGER_SOURCES.map((s) => `'${s}'`).join(', ');
  return `
  DO $$
  DECLARE
    residual numeric(20, 2);
    covered integer;
    last_id bigint;
    prior_id bigint;
    before_balance numeric(20, 2);
  BEGIN
    IF to_regclass('${regclass}') IS NULL THEN
      RETURN;
    END IF;

    PERFORM pg_advisory_xact_lock(${FINANCIAL_BALANCE_ADVISORY_LOCK_KEY}::bigint);

    -- Yangi qamralgan qatorlar soni (izoh uchun): oxirgi neytrallashdan keyingilari.
    SELECT COALESCE(MAX(l."id"), 0) INTO prior_id
      FROM ${quoted} l
     WHERE l."is_deleted" = false
       AND l."source_type"::text = '${FinancialSource_type.CORRECTION}'
       AND l."dedup_key" LIKE '${EXTRA_COST_NEUTRALIZE_LEDGER_PREFIX}%';

    SELECT COALESCE(SUM(l."amount"), 0),
           COUNT(*) FILTER (
             WHERE l."id" > prior_id
               AND l."dedup_key" NOT LIKE '${EXTRA_COST_NEUTRALIZE_LEDGER_PREFIX}%'
           ),
           MAX(l."id")
      INTO residual, covered, last_id
      FROM ${quoted} l
     WHERE l."is_deleted" = false
       AND (
         l."source_type"::text IN (${sources})
         OR (l."source_type"::text = '${FinancialSource_type.CORRECTION}'
             AND (l."dedup_key" LIKE '${EXTRA_COST_ROLLBACK_LEDGER_PREFIX}%'
               OR l."dedup_key" LIKE '${EXTRA_COST_NEUTRALIZE_LEDGER_PREFIX}%'))
       );

    IF residual = 0 THEN
      RETURN;
    END IF;

    SELECT l."balance_after" INTO before_balance
      FROM ${quoted} l
     WHERE l."is_deleted" = false
     ORDER BY l."id" DESC
     LIMIT 1;
    before_balance := COALESCE(before_balance, 0);

    INSERT INTO ${quoted}
      ("amount", "balance_before", "balance_after", "source_type", "dedup_key",
       "order_id", "related_user_id", "comment", "created_by", "expense_category")
    VALUES
      (-residual, before_balance, before_balance - residual,
       '${FinancialSource_type.CORRECTION}',
       '${EXTRA_COST_NEUTRALIZE_LEDGER_PREFIX}' || last_id::text,
       NULL, NULL,
       'Qo''shimcha xarajat izlari daftardan chiqarildi (' || covered::text
         || ' ta yozuv, ' || trunc(-residual)::bigint::text
         || ' so''m) — pul asosiy kassaga tegmagan: xarajat market va kuryer/filial kassalarida',
       NULL, NULL);

    RAISE NOTICE 'ExtraCostLedgerNeutralize: % ta yozuv, tuzatish % so''m', covered, -residual;
  END
  $$`;
}
