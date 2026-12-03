import type { EntityManager } from 'typeorm';

/**
 * J2LZT8tG (2026-12-03, Dilshod) — KECHIKKAN TUZATISHDAN KEYINGI «QAYTA HISOBLANGAN» QOLDIQ.
 *
 * Migratsiya 259 (FpzBN1uK) eski menejer sotuvlarida yozilmay qolgan filial chiqimini (menejer ulushining
 * yig'ilgan puldan oshgan qismi) MIGRATSIYA PAYTIDA yozadi — tarix qatorlari qayta yozilmaydi (smena, kunlik
 * snapshot va kassa kunligi buzilmasin). Natijada sotuv bilan tuzatish orasidagi eski qatorlarning
 * `balance_after` i o'sha summaga ko'p: masalan prod «Qashqadaryo Ramzi» #8083 1 110 000 ko'rsatadi, aslida
 * (chiqim sotuvda yozilganda) 990 000 = «Qabul qilinishi kerak» bo'lardi.
 *
 * Bu modul faqat KO'RSATISH uchun: shunday qatorga `restated_balance_after` = `balance_after` − (sotuvi shu
 * qatordan oldin, tuzatishi esa keyin yozilgan summalar). Pul ma'lumoti (kassa, tarix, kunlik jadvallar)
 * o'zgarmaydi. Sotuv vaqti — `manager_share_fix_259.sold_at` (migratsiya 260). Jadval yoki ustun yo'q, xato —
 * bo'sh (fail-open: qator avvalgidek `balance_after` bilan).
 */

export type RestatementFix = {
  cashbox_id: string;
  history_id: string;
  amount: number;
  sold_at: Date;
  fixed_at: Date;
};

type RowLike = {
  id: string | number;
  cashbox_id?: string | number | null;
  createdAt?: Date | string | null;
  balance_after?: unknown;
};

const time = (value: Date | string | null | undefined) => {
  if (value === null || value === undefined) return NaN;
  return (value instanceof Date ? value : new Date(value)).getTime();
};

const tiyin = (value: unknown) => Math.round(Number(value) * 100);

/**
 * Qator tuzatishdan oldinmi (tarix tartibi: `createdAt`, so'ng `id`).
 */
const isBeforeFix = (row: RowLike, rowTime: number, fix: RestatementFix) => {
  const fixTime = fix.fixed_at.getTime();
  if (rowTime !== fixTime) return rowTime < fixTime;
  return BigInt(String(row.id)) < BigInt(fix.history_id);
};

/**
 * Sof hisob: `qator id → qayta hisoblangan qoldiq` — faqat tuzatish ta'sir qilgan qatorlar uchun. Qator
 * tuzatishga tushadi: o'sha kassada, `createdAt >= sold_at` (sotuv shu qatordan oldin yoki bir vaqtda) va qator
 * tuzatish qatoridan oldin. Tuzatish qatorining o'zi — o'z `balance_after` i (allaqachon to'g'ri).
 */
export function computeRestatedBalances(
  rows: readonly RowLike[],
  fixes: readonly RestatementFix[],
): Map<string, number> {
  const out = new Map<string, number>();
  if (!fixes.length) return out;
  const byCashbox = new Map<string, RestatementFix[]>();
  for (const fix of fixes) {
    const list = byCashbox.get(fix.cashbox_id) ?? [];
    list.push(fix);
    byCashbox.set(fix.cashbox_id, list);
  }
  for (const row of rows) {
    if (!row || row.cashbox_id === null || row.cashbox_id === undefined)
      continue;
    const cashboxFixes = byCashbox.get(String(row.cashbox_id));
    if (!cashboxFixes) continue;
    const balance = Number(row.balance_after);
    const rowTime = time(row.createdAt);
    if (!Number.isFinite(balance) || !Number.isFinite(rowTime)) continue;
    let shift = 0;
    for (const fix of cashboxFixes) {
      if (String(row.id) === fix.history_id) continue;
      if (rowTime >= fix.sold_at.getTime() && isBeforeFix(row, rowTime, fix)) {
        shift += tiyin(fix.amount);
      }
    }
    if (shift !== 0) out.set(String(row.id), (tiyin(balance) - shift) / 100);
  }
  return out;
}

const FIX_TABLE = '"finance_schema"."manager_share_fix_259"';

/**
 * Sahifadagi kassalarning kechikkan tuzatishlari (bitta so'rov, kichik jadval). Jadval / `sold_at` ustuni
 * yo'q — bo'sh ro'yxat.
 */
export async function loadRestatementFixes(
  manager: EntityManager,
  cashboxIds: readonly string[],
): Promise<RestatementFix[]> {
  const ids = [...new Set(cashboxIds.filter((id) => /^\d+$/.test(id)))];
  if (!ids.length) return [];
  const [{ ready }] = await manager.query<Array<{ ready: boolean }>>(
    `SELECT to_regclass('${FIX_TABLE}') IS NOT NULL
            AND EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_schema = 'finance_schema'
                           AND table_name = 'manager_share_fix_259'
                           AND column_name = 'sold_at') AS ready`,
  );
  if (!ready) return [];
  const rows = await manager.query<
    Array<{
      cashbox_id: string;
      history_id: string;
      amount: string;
      sold_at: Date | string;
      fixed_at: Date | string;
    }>
  >(
    `SELECT f."cashbox_id"::text AS cashbox_id, f."history_id"::text AS history_id,
            f."amount"::text AS amount, f."sold_at" AS sold_at, h."createdAt" AS fixed_at
       FROM ${FIX_TABLE} f
       JOIN "finance_schema"."cashbox_history" h
         ON h."id" = f."history_id" AND h."is_deleted" = false
      WHERE f."cashbox_id" = ANY($1::bigint[])
        AND f."sold_at" IS NOT NULL`,
    [ids],
  );
  return rows.map((row) => ({
    cashbox_id: String(row.cashbox_id),
    history_id: String(row.history_id),
    amount: Number(row.amount),
    sold_at: row.sold_at instanceof Date ? row.sold_at : new Date(row.sold_at),
    fixed_at:
      row.fixed_at instanceof Date ? row.fixed_at : new Date(row.fixed_at),
  }));
}

/** Qatorlarga `restated_balance_after` qo'shadi (ta'sir qilinganlariga). */
export function withRestatedBalance<T extends { id: string | number }>(
  rows: readonly T[],
  restated: ReadonlyMap<string, number>,
): Array<T & { restated_balance_after?: number }> {
  if (!restated.size) return [...rows];
  return rows.map((row) => {
    const value = restated.get(String(row.id));
    return value === undefined
      ? row
      : { ...row, restated_balance_after: value };
  });
}
