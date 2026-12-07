import { Source_type } from '@app/common';
import { EXTRA_COST_ROLLBACK_COMMENTS } from '@app/common/finance/extra-cost-ledger';

/**
 * Ega 2026-12-07 (#7175): kassa tarixidagi qaytarish (rollback) qatori qaysi
 * sotuvni bekor qilganini aytmasdi — «−765 000» 420 000 lik sotuv yonida
 * turib, noto'g'ri summadek ko'rinardi (aslida 01.12 dagi 820 000 lik sotuv).
 * Order-service qaytarish oyoqlarini `correction` + «[ROLLBACK] …» izohi
 * bilan yozadi, asl qatorga havola (`reverses_history_id`) yo'q — u ustun
 * to'lov tuzatishlariniki va boshqa o'quvchilar (chek, smena, tuzatish
 * qoidalari) uni «qaytarilgan» deb sanaydi, shuning uchun bu yerda TEGILMAYDI.
 *
 * Bog'lash O'QISHDA hisoblanadi (eski 118 ta qaytarishga ham ishlaydi): bitta
 * kassa + bitta buyurtma (`source_id`) qatorlari vaqt tartibida yuriladi; har
 * qaytarish o'zidan oldingi, hali qaytarilmagan, TESKARI yo'nalishdagi asl
 * qatorni oladi (avval aynan shu summalisini, bo'lmasa eng oxirgisini).
 * Toza funksiyalar — DB yo'q.
 */

export interface RollbackLinkRow {
  id: string;
  source_type: string;
  operation_type: string;
  amount: number;
  comment: string | null;
  created_at: Date;
}

export type RollbackKind = 'sale' | 'extra_cost';

const ROLLBACK_PREFIX = '[ROLLBACK]';

/** Qator order-service yozgan qaytarish oyog'imi va qaysi turdagi. */
export function rollbackKindOf(row: {
  source_type: string;
  comment: string | null;
}): RollbackKind | null {
  if (row.source_type !== String(Source_type.CORRECTION)) return null;
  const comment = String(row.comment ?? '').trim();
  if (comment.startsWith(ROLLBACK_PREFIX)) return 'sale';
  if (EXTRA_COST_ROLLBACK_COMMENTS.includes(comment)) return 'extra_cost';
  return null;
}

const ORIGINAL_SOURCES: Record<RollbackKind, readonly string[]> = {
  sale: [String(Source_type.SELL), String(Source_type.CANCEL)],
  extra_cost: [String(Source_type.EXTRA_COST)],
};

const ALL_ORIGINAL_SOURCES = new Set(Object.values(ORIGINAL_SOURCES).flat());

const byTime = (a: RollbackLinkRow, b: RollbackLinkRow): number => {
  const t = a.created_at.getTime() - b.created_at.getTime();
  if (t !== 0) return t;
  const ai = BigInt(/^\d+$/.test(a.id) ? a.id : '0');
  const bi = BigInt(/^\d+$/.test(b.id) ? b.id : '0');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
};

/**
 * Bitta kassa + bitta buyurtma qatorlari → `qaytarish id → asl qator id`.
 * Boshqa kassa/buyurtma qatorlari aralashmasligi chaqiruvchining ishi.
 */
export function matchRollbackReversals(
  rows: RollbackLinkRow[],
): Map<string, string> {
  const result = new Map<string, string>();
  const open: RollbackLinkRow[] = [];
  for (const row of [...rows].sort(byTime)) {
    const kind = rollbackKindOf(row);
    if (!kind) {
      if (ALL_ORIGINAL_SOURCES.has(row.source_type)) open.push(row);
      continue;
    }
    const sources = ORIGINAL_SOURCES[kind];
    let pickIndex = -1;
    for (let i = open.length - 1; i >= 0; i--) {
      const o = open[i];
      if (
        !sources.includes(o.source_type) ||
        o.operation_type === row.operation_type
      ) {
        continue;
      }
      if (pickIndex === -1) pickIndex = i;
      if (Number(o.amount) === Number(row.amount)) {
        pickIndex = i;
        break;
      }
    }
    if (pickIndex === -1) continue;
    result.set(row.id, open[pickIndex].id);
    open.splice(pickIndex, 1);
  }
  return result;
}
