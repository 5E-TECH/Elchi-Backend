import type { ClientProxy } from '@nestjs/microservices';
import { asText } from './report-labels';
import { fetchBranchNames, fetchUserNames } from './report-names';

/**
 * Karta ko'chirmasi qatorlariga NOMLAR (2026-12-19, maket v3): kim kiritgan
 * (`created_by_user`), kimga/kimdan (`source_user` — market, kuryer yoki maosh
 * olgan xodim) va
 * filial (`source_branch` — filial → HQ o'tkazmasi va uni qaytargan qator).
 *
 * - Faqat `{ id, name }` qaytadi — telefon/login/holat (PII) uzatilmaydi.
 * - `source_party` ni finance-service qo'yadi: `branch` qatorining
 *   `source_user_id` si — FILIAL id si, u identity'ga YUBORILMAYDI (aks holda
 *   raqami mos kelgan begona odam ismi chiqardi).
 * - FAIL-OPEN: identity yoki branch javob bermasa qatorlar nomsiz (`null`)
 *   qaytadi, so'rov 200 bo'lib qoladi.
 */
export type LedgerNameRef = { id: string; name: string } | null;

export interface CardLedgerNames {
  userNames: Map<string, string>;
  branchNames: Map<string, string>;
}

type LedgerItem = Record<string, unknown>;

const partyOf = (row: LedgerItem): 'user' | 'branch' | null => {
  const party = asText(row.source_party);
  return party === 'user' || party === 'branch' ? party : null;
};

const sourceId = (row: LedgerItem): string => asText(row.source_user_id).trim();

export async function fetchCardLedgerNames(
  clients: {
    identity: ClientProxy | undefined;
    branch: ClientProxy | undefined;
  },
  requester: { id: string; roles: string[] },
  items: readonly LedgerItem[],
): Promise<CardLedgerNames> {
  const userIds: unknown[] = [];
  let needBranches = false;
  for (const row of items) {
    userIds.push(row.created_by);
    const party = partyOf(row);
    if (party === 'user') userIds.push(row.source_user_id);
    else if (party === 'branch' && sourceId(row)) needBranches = true;
  }
  const [userNames, branchNames] = await Promise.all([
    fetchUserNames(clients.identity, userIds),
    needBranches
      ? fetchBranchNames(clients.branch, requester)
      : Promise.resolve(new Map<string, string>()),
  ]);
  return { userNames, branchNames };
}

const ref = (id: string, names: ReadonlyMap<string, string>): LedgerNameRef => {
  const name = id ? names.get(id) : undefined;
  return name ? { id, name } : null;
};

/** Har qatorga `created_by_user`, `source_user`, `source_branch` (yoki `null`). */
export function attachCardLedgerNames<T extends LedgerItem>(
  items: readonly T[],
  names: CardLedgerNames,
): Array<
  T & {
    created_by_user: LedgerNameRef;
    source_user: LedgerNameRef;
    source_branch: LedgerNameRef;
  }
> {
  return items.map((row) => {
    const party = partyOf(row);
    return {
      ...row,
      created_by_user: ref(asText(row.created_by).trim(), names.userNames),
      source_user:
        party === 'user' ? ref(sourceId(row), names.userNames) : null,
      source_branch:
        party === 'branch' ? ref(sourceId(row), names.branchNames) : null,
    };
  });
}
