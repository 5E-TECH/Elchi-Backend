import { LEDGER_SOURCE_CATEGORY } from '@app/common/finance/expense-category';
import {
  EXTRA_COST_ROLLBACK_COMMENTS,
  POST_EXTRA_COST_LEDGER_PREFIX,
} from '@app/common/finance/extra-cost-ledger';
import {
  Cashbox_type,
  ExpenseCategory,
  FinancialSource_type,
  Operation_type,
  Source_type,
} from '@app/common/enums';

/**
 * ljVOuNz4 — xarajat kategoriyalari bo'yicha jamlama (Balans → Tahlil).
 * `GET /finance/financial-balance/expense-report`.
 *
 * Asos — P&L daftari; kassa jadvalidan faqat daftarga tushmagan qatorlar
 * qo'shiladi (IgR4FVsR dan oldingi qo'lda chiqimlar, `PATCH /cashbox/balance`).
 *
 *   • Kategoriya: `expense_category` bo'lsa o'zi, bo'lmasa juft kassa qatoridan
 *     (migratsiya 197 dan oldingi qo'lda chiqimlar: kassada kategoriya bor,
 *     daftar qatori NULL), bo'lmasa manbadan keladigan ma'no
 *     (`LEDGER_SOURCE_CATEGORY`), hech biri yo'q — «Kategoriyasiz», AYRIM
 *     (`uncategorized`), `other` ga qo'shilmaydi.
 *   • Kassalar orasidagi ko'chirishlar xarajat EMAS: kassa tomoni ruxsat
 *     ro'yxatida (`courier_payment`, `market_payment`, `branch_to_main` yo'q).
 *     Faqat MAIN va filial kassasi.
 *   • Buyurtma qo'shimcha xarajati («Kuryer haqi») — MARKET kassasidagi
 *     `extra_cost` chiqimidan (har xarajatga bitta oyoq, overage yo'lida ham),
 *     rollback qaytarishi (`correction` kirimi, izoh
 *     `EXTRA_COST_ROLLBACK_COMMENTS`) ayriladi. Daftar emas: 2026-12-06 dan
 *     qo'shimcha xarajat daftarga yozilmaydi, eski `sell_extra_cost` /
 *     `cancel_extra_cost` / `rollback-extra:*` va ularni neytrallagan
 *     tuzatish hisobotda SANALMAYDI (ikki marta bo'lmasin). Prod'da eski
 *     daftar yozuvlari market oyoqlari bilan birma-bir (115 = 115).
 *     Pochta qoplagani (`post-extra:*`) — daftardan, shu toifaga.
 *   • Qo'shaloq yozuv bir marta: kassa qatorining daftardagi jufti uchta kalit
 *     bilan topiladi — `cashbox-history:<id>` (qo'lda chiqim),
 *     `operator-payment:<source_id>` (operator to'lovi), `dedup_epoch` (investor
 *     to'lovi: ikkala qatorda ham `investor-profit:<id>`).
 *   • `salary` kategoriyasi va `salary` manbasi aralashmaydi: kassadan
 *     "Xodimlar oyligi" bilan chiqim ham, operator to'lovi ham juftlik
 *     qoidasi bilan bir marta sanaladi.
 *   • Daftardagi tuzatish (`correction`) xarajat emas.
 *   • (2026-12-07) «Maosh to'lash»: kassa + daftar (`cashbox-history:<id>`)
 *     yoki bank (faqat daftar) — bir marta; qaytarilgan to'lov (daftar +)
 *     maosh jamidan ayriladi; hamkor filial maoshi (daftarsiz) — sanalmaydi.
 */
export type ExpenseReportTables = {
  ledger: string;
  history: string;
  cashbox: string;
  categories: string;
};

export const EXPENSE_REPORT_LEDGER_SOURCES: readonly FinancialSource_type[] =
  Object.freeze([
    FinancialSource_type.MANUAL_EXPENSE,
    FinancialSource_type.BILLS,
    FinancialSource_type.SALARY,
  ]);

const quote = (tablePath: string) =>
  tablePath
    .split('.')
    .map((part) => `"${part.replace(/"/g, '')}"`)
    .join('.');

const SOURCES_SQL = EXPENSE_REPORT_LEDGER_SOURCES.map(
  (source) => `'${source}'`,
).join(', ');

const EXTRA_COST_ROLLBACK_COMMENTS_SQL = EXTRA_COST_ROLLBACK_COMMENTS.map(
  (comment) => `'${comment.replace(/'/g, "''")}'`,
).join(', ');

const SOURCE_CATEGORY_SQL = Object.entries(LEDGER_SOURCE_CATEGORY)
  .map(([source, category]) => `WHEN '${source}' THEN '${category}'`)
  .join(' ');

export function buildExpenseReportSql(
  tables: ExpenseReportTables,
  filter: { start?: Date | null; end?: Date | null },
) {
  const ledger = quote(tables.ledger);
  const history = quote(tables.history);
  const cashbox = quote(tables.cashbox);
  const categories = quote(tables.categories);

  // Ikkala SELECT ham ayni $1/$2 ni ishlatadi.
  const params: unknown[] = [];
  const conditions: Array<(column: string) => string> = [];
  if (filter.start) {
    params.push(filter.start);
    const ref = `$${params.length}`;
    conditions.push((column) => `AND ${column} >= ${ref}`);
  }
  if (filter.end) {
    params.push(filter.end);
    const ref = `$${params.length}`;
    conditions.push((column) => `AND ${column} <= ${ref}`);
  }
  const dateSql = (column: string) =>
    conditions.map((condition) => condition(column)).join(' ');

  const sql = `
    SELECT x.category, SUM(x.amount)::text AS total_amount,
      COUNT(*)::int AS transaction_count
    FROM (
      SELECT
        COALESCE(l."expense_category"::text,
          oc."ledger_category"::text,
          CASE WHEN o."expense_category_id" IS NOT NULL
            THEN '${ExpenseCategory.OTHER}' END,
          CASE l."source_type"::text
            ${SOURCE_CATEGORY_SQL}
          END) AS category,
        -l."amount" AS amount
      FROM ${ledger} l
      LEFT JOIN ${history} o ON o."id" =
        substring(l."dedup_key" from '^cashbox-history:([0-9]+)$')::bigint
      LEFT JOIN ${categories} oc ON oc."id" = o."expense_category_id"
      WHERE l."is_deleted" = false
        ${dateSql('l."createdAt"')}
        -- (2026-12-07) maosh to'lovi qaytarilsa (daftar +) — maosh
        -- xarajatidan ayriladi.
        AND (l."amount" < 0 OR l."source_type"::text = '${FinancialSource_type.SALARY}')
        AND l."source_type"::text IN (${SOURCES_SQL})
      UNION ALL
      SELECT
        COALESCE(c."ledger_category"::text,
          CASE WHEN k."expense_category_id" IS NOT NULL
            THEN '${ExpenseCategory.OTHER}' END,
          CASE WHEN k."source_type" = 'salary'
            THEN '${ExpenseCategory.SALARY}' END) AS category,
        k."amount" AS amount
      FROM ${history} k
      JOIN ${cashbox} b ON b."id" = k."cashbox_id"
      LEFT JOIN ${categories} c ON c."id" = k."expense_category_id"
      WHERE k."is_deleted" = false
        ${dateSql('k."createdAt"')}
        AND k."operation_type" = 'expense'
        AND k."source_type" IN ('manual_expense', 'bills', 'salary')
        AND b."cashbox_type" IN ('main', 'branch')
        -- (2026-12-07) Filial kassasidan maosh: o'zimizniki — daftar jufti
        -- bilan (yuqorida), hamkor filialniki — uning o'z puli, HQ xarajati
        -- emas.
        AND NOT (k."source_type" = 'salary' AND b."cashbox_type" = 'branch')
        AND NOT EXISTS (
          SELECT 1 FROM ${ledger} t
          WHERE t."is_deleted" = false
            AND t."order_id" IS NULL
            AND t."dedup_key" IN (
              'cashbox-history:' || k."id",
              'operator-payment:' || k."source_id",
              NULLIF(k."dedup_epoch", '')
            )
        )
      UNION ALL
      -- Pochta qoplagan qo'shimcha xarajat (market oyog'i yo'q).
      SELECT '${ExpenseCategory.COURIER_FEE}' AS category, -p."amount" AS amount
      FROM ${ledger} p
      WHERE p."is_deleted" = false
        ${dateSql('p."createdAt"')}
        AND p."source_type"::text = '${FinancialSource_type.CORRECTION}'
        AND p."dedup_key" LIKE '${POST_EXTRA_COST_LEDGER_PREFIX}%'
      UNION ALL
      SELECT '${ExpenseCategory.COURIER_FEE}' AS category,
        CASE WHEN k."operation_type" = '${Operation_type.EXPENSE}'
          THEN k."amount" ELSE -k."amount" END AS amount
      FROM ${history} k
      JOIN ${cashbox} b ON b."id" = k."cashbox_id"
      WHERE k."is_deleted" = false
        ${dateSql('k."createdAt"')}
        AND b."cashbox_type" = '${Cashbox_type.FOR_MARKET}'
        AND (
          (k."operation_type" = '${Operation_type.EXPENSE}'
            AND k."source_type" = '${Source_type.EXTRA_COST}')
          OR (k."operation_type" = '${Operation_type.INCOME}'
            AND k."source_type" = '${Source_type.CORRECTION}'
            AND k."comment" IN (${EXTRA_COST_ROLLBACK_COMMENTS_SQL}))
        )
    ) x
    GROUP BY x.category`;
  return { sql, params };
}

export type ExpenseReportRawRow = {
  category: string | null;
  /** ⚠️ `numeric` SATR bo'lib keladi (`"12" + "5"` xavfi). */
  total_amount: string | number | null;
  transaction_count: string | number | null;
};

const toTiyin = (value: unknown) => Math.round(Number(value ?? 0) * 100);
const fromTiyin = (value: number) => value / 100;
const percentage = (part: number, total: number) =>
  total !== 0 ? Math.round((part / total) * 10000) / 100 : 0;

/**
 * Xom guruhlar → javob. Summalar butun tiyinda qo'shiladi: kategoriya jamlari
 * yig'indisi `total_amount` ga aniq teng (float qoldig'isiz).
 */
export function aggregateExpenseReport(rows: readonly ExpenseReportRawRow[]) {
  const parsed = rows.map((row) => ({
    category: row.category,
    tiyin: toTiyin(row.total_amount),
    count: Number(row.transaction_count ?? 0),
  }));
  const total = parsed.reduce((acc, row) => acc + row.tiyin, 0);
  const uncategorized = parsed.find((row) => row.category === null);

  return {
    total_amount: fromTiyin(total),
    transaction_count: parsed.reduce((acc, row) => acc + row.count, 0),
    categories: parsed
      .filter((row) => row.category !== null)
      .sort((a, b) => b.tiyin - a.tiyin)
      .map((row) => ({
        category: row.category as string,
        total_amount: fromTiyin(row.tiyin),
        transaction_count: row.count,
        percentage: percentage(row.tiyin, total),
      })),
    uncategorized: {
      total_amount: fromTiyin(uncategorized?.tiyin ?? 0),
      transaction_count: uncategorized?.count ?? 0,
      percentage: percentage(uncategorized?.tiyin ?? 0, total),
    },
  };
}
