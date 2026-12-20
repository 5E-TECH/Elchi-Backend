import type { EntityManager } from 'typeorm';
import { cancelReturnStageSql } from './cancel-return';

/**
 * Ofis yoki filialda marketni KUTAYOTGAN bekor posilkalar — SQL bo'laklari va
 * joy nomlari (kunlik jamlanma, `cancel-daily-digest.service.ts`).
 */

/** `"schema"."table"` — TypeORM `metadata.tablePath` dan. */
export const quoteTablePath = (tablePath: string): string =>
  tablePath
    .split('.')
    .map((part) => `"${part.replace(/"/g, '')}"`)
    .join('.');

/**
 * Kutayotgan bekor (BG1 `hq` | `branch` bosqichi, ombor buyurtmasi emas — u
 * marketga emas, omborga qaytadi; o'chirilmagan) — SQL sharti. `alias` —
 * so'rov aliasi.
 */
export function cancelReturnAwaitingSql(alias = 'o'): string {
  return (
    `(${cancelReturnStageSql('hq', alias)} OR ${cancelReturnStageSql('branch', alias)})` +
    ` AND ${alias}.fulfillment_source IS DISTINCT FROM 'WAREHOUSE'` +
    ` AND ${alias}.is_deleted = false AND ${alias}.deleted_at IS NULL`
  );
}

/**
 * BG1 `received_at` (joyda qachondan beri) — SQL ifodasi: oxirgi
 * `cancelled_post_received` hodisasi va custody vaqtining (`last_handover_at`)
 * kattasi; `GREATEST` NULL'ni e'tiborsiz qoldiradi — ikkalasi ham bo'lmasa
 * NULL (vaqtni taxmin qilmaymiz).
 */
export function cancelReturnReceivedAtSql(
  trackingTable: string,
  alias = 'o',
): string {
  return (
    `GREATEST(${alias}.last_handover_at, (SELECT MAX(t.created_at) FROM ${trackingTable} t` +
    ` WHERE t.order_id = ${alias}.id AND t.action = 'cancelled_post_received'))`
  );
}

/** Filial (HQ ham) nomlari — `branch_schema.branches` (jadval bo'lmasa bo'sh). */
export async function loadBranchNames(
  manager: EntityManager,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const unique = [...new Set(ids)];
  if (!unique.length) return result;
  const [table] = await manager.query<Array<{ ok?: boolean }>>(
    `SELECT to_regclass('"branch_schema"."branches"') IS NOT NULL AS "ok"`,
  );
  if (!table?.ok) return result;
  const rows = await manager.query<Array<{ id: unknown; name: unknown }>>(
    `SELECT "id"::text AS "id", "name"
       FROM "branch_schema"."branches"
      WHERE "id" = ANY($1::bigint[])`,
    [unique],
  );
  for (const row of rows ?? []) {
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    if (name) result.set(String(row.id), name);
  }
  return result;
}
