import { addDayKey } from '@app/common';

/**
 * INVESTOR ULUSHI HISOBI — sof funksiyalar (DB/RMQ yo'q).
 *
 * BeePost `investor-ledger.service` naqshi (ega 2026-11-28): har ISH KUNI
 * o'sha kunda amal qilgan ulush sharti bilan hisoblanadi:
 *
 *   kunlik ulush = round(asos × ulush% / 100)   (tiyinda)
 *   asos         = shart 'net' bo'lsa — o'sha kungi sof foyda
 *                  (daromad − xarajat), 'gross' bo'lsa — daromad.
 *
 * Shart boshlanishidan oldingi kunlar hisobga kirmaydi. ZARAR HAM BO'LISHILADI
 * (ega 2026-11-28 tasdiqladi, BeePost bilan bir xil): sof foyda manfiy kunda
 * ulush ham manfiy — investor zarar ulushini ko'taradi. Hisob chiziqli, ya'ni
 * kunlik yig'indi = davr sof foydasi × ulush%; jami manfiy bo'lsa (zarar
 * foydadan ko'p), keyingi foyda avval shu zararni qoplaydi. Yaxlitlash
 * simmetrik `Math.round`. Pul — tiyinlarda butun son (float drift yo'q).
 *
 * BELGILANGAN OYLIK TO'LOV (`fixed`, ega 2026-12-07): investor pul bergan,
 * unga har oy belgilangan summa (`monthly_amount`) yoki kiritilgan kapitalning
 * foizi (`monthly_percent`) to'lanadi. Foydaga bog'liq emas. Har TO'LIQ oy
 * o'tgach hisoblanadi: investorlik sanasi 1-noyabr bo'lsa — 1-dekabrda
 * birinchi oylik, 1-yanvarda ikkinchisi (oy oxiri qisqa bo'lsa — oxirgi kun).
 * Oylik summa o'sha oyning OXIRGI kunida amal qilgan shartdan olinadi.
 *
 * KELISHUV TUGASHI (`endDay`, inklyuziv, ixtiyoriy) — undan keyingi kunlar
 * ulushga kirmaydi, oylik esa faqat to'liq oy tugash kunigacha bo'lsa.
 */

/** Investor turi: sof foydadan ulush, daromaddan ulush, belgilangan oylik to'lov. */
export type TermBasis = 'net' | 'gross' | 'fixed';

export const TERM_BASES: readonly TermBasis[] = Object.freeze([
  'net',
  'gross',
  'fixed',
]);

export function isTermBasis(value: unknown): value is TermBasis {
  return value === 'net' || value === 'gross' || value === 'fixed';
}

export type ShareTermLike = {
  /** Ulush foizi (`net` / `gross`); `fixed` da `null`. */
  share_percent: number | null;
  profit_basis: TermBasis;
  /** `fixed`: oyiga summa (so'm) — `monthly_percent` bilan bittasi. */
  monthly_amount?: number | null;
  /** `fixed`: oyiga kiritilgan kapitalning foizi. */
  monthly_percent?: number | null;
  /** `YYYY-MM-DD`, inklyuziv. */
  effective_from: string;
  /** `YYYY-MM-DD`, eksklyuziv; `null` — ochiq. */
  effective_to: string | null;
};

export type AccrualOptions = {
  /** Kelishuv tugash kuni (inklyuziv); `null` — muddatsiz. */
  endDay?: string | null;
  /** Bugun (`YYYY-MM-DD`) — oylik to'lovlar shu kungacha. Berilmasa oylik hisoblanmaydi. */
  today?: string | null;
  /** Oylik to'lov kalendari boshi; sukut — birinchi shart boshi (investorlik sanasi). */
  anchorDay?: string | null;
  /** `day` oxiridagi kiritilgan kapital, tiyin — foizli oylik uchun. */
  capitalCentsAt?: (day: string) => number;
};

/** Oylik to'lov kalendari uchun hisoblashlar soni chegarasi (100 yil). */
const MAX_INSTALLMENTS = 1200;

const pad2 = (value: number) => String(value).padStart(2, '0');

/**
 * `day` ga `months` oy qo'shadi, kun oyda bo'lmasa — oyning oxirgi kuni:
 * `('2026-01-31', 1)` → `'2026-02-28'`. Har safar ASL sanadan sanaladi.
 */
export function addMonthsClamped(day: string, months: number): string {
  const total =
    Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1 + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const dayOfMonth = Math.min(Number(day.slice(8, 10)), lastDay);
  return `${String(year).padStart(4, '0')}-${pad2(month + 1)}-${pad2(dayOfMonth)}`;
}

/** `finance.pnl.series` (kunlik) bandi — so'mda. */
export type DailyPnlLike = {
  period: string;
  gross: number;
  net: number;
};

export type AccrualMonth = {
  /** `YYYY-MM`. */
  month: string;
  /** Investor amal qilgan kunlardagi asos (sof foyda yoki daromad), tiyin. */
  basisCents: number;
  /** Shu oyda hisoblangan ulush, tiyin. */
  accruedCents: number;
  /** Oyning oxirgi hisoblangan kunidagi ulush foizi; oylik to'lovda `null`. */
  sharePercent: number | null;
  profitBasis: TermBasis;
};

export type Accrual = {
  /** Xronologik (eski → yangi), faqat shart amal qilgan kun bo'lgan oylar. */
  months: AccrualMonth[];
  totalCents: number;
  totalBasisCents: number;
};

export function toCents(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** `day` ga amal qiladigan shart (oraliqlar kesishmaydi deb faraz qilinadi). */
export function termForDay<T extends ShareTermLike>(
  terms: readonly T[],
  day: string,
): T | null {
  for (const term of terms) {
    if (
      term.effective_from <= day &&
      (term.effective_to === null || day < term.effective_to)
    ) {
      return term;
    }
  }
  return null;
}

export function computeAccrual(
  terms: readonly ShareTermLike[],
  days: readonly DailyPnlLike[],
  options: AccrualOptions = {},
): Accrual {
  const byMonth = new Map<string, AccrualMonth>();
  let totalCents = 0;
  let totalBasisCents = 0;
  const endDay = options.endDay ?? null;
  const bucketOf = (month: string, term: ShareTermLike) => {
    const bucket = byMonth.get(month) ?? {
      month,
      basisCents: 0,
      accruedCents: 0,
      sharePercent: null,
      profitBasis: term.profit_basis,
    };
    bucket.profitBasis = term.profit_basis;
    bucket.sharePercent =
      term.profit_basis === 'fixed' ? null : Number(term.share_percent ?? 0);
    byMonth.set(month, bucket);
    return bucket;
  };

  // 1) Foydadan ulush — har ish kuni.
  const sorted = [...days].sort((a, b) => a.period.localeCompare(b.period));
  for (const day of sorted) {
    if (endDay && day.period > endDay) continue;
    const term = termForDay(terms, day.period);
    if (!term || term.profit_basis === 'fixed') continue;
    const basisCents = toCents(
      term.profit_basis === 'gross' ? day.gross : day.net,
    );
    const shareCents = Math.round(
      (basisCents * Number(term.share_percent ?? 0)) / 100,
    );
    const bucket = bucketOf(day.period.slice(0, 7), term);
    bucket.basisCents += basisCents;
    bucket.accruedCents += shareCents;
    totalCents += shareCents;
    totalBasisCents += basisCents;
  }

  // 2) Belgilangan oylik to'lov — har to'liq oy o'tgach.
  const firstStart = [...terms].map((term) => term.effective_from).sort()[0];
  const anchor = options.anchorDay ?? firstStart ?? null;
  if (
    options.today &&
    anchor &&
    terms.some((term) => term.profit_basis === 'fixed')
  ) {
    const lastAllowedDue = endDay ? addDayKey(endDay, 1) : null;
    for (let k = 1; k <= MAX_INSTALLMENTS; k += 1) {
      const due = addMonthsClamped(anchor, k);
      if (due > options.today) break;
      if (lastAllowedDue && due > lastAllowedDue) break;
      const lastDay = addDayKey(due, -1);
      const term = termForDay(terms, lastDay);
      if (!term || term.profit_basis !== 'fixed') continue;
      const cents =
        term.monthly_amount !== null && term.monthly_amount !== undefined
          ? toCents(term.monthly_amount)
          : Math.round(
              ((options.capitalCentsAt?.(lastDay) ?? 0) *
                Number(term.monthly_percent ?? 0)) /
                100,
            );
      const bucket = bucketOf(due.slice(0, 7), term);
      bucket.accruedCents += cents;
      totalCents += cents;
    }
  }

  return {
    months: [...byMonth.values()].sort((a, b) =>
      a.month.localeCompare(b.month),
    ),
    totalCents,
    totalBasisCents,
  };
}

/**
 * To'langan pulni oylarga taqsimlash (FIFO): eng eski oyning musbat ulushi
 * birinchi «yopiladi». Grafikdagi «To'langan» / «Kutilmoqda» bo'linmasi shu.
 * Zarar oyi (manfiy ulush) to'lov olmaydi. Ortiqcha to'lov hech qaysi oyga
 * tushmaydi (yig'indida «qoldiq» manfiy bo'lib ko'rinadi).
 */
export function allocatePaid(
  months: readonly { month: string; accruedCents: number }[],
  paidCents: number,
): Map<string, number> {
  const result = new Map<string, number>();
  let left = Math.max(0, paidCents);
  for (const row of months) {
    const take = row.accruedCents > 0 ? Math.min(left, row.accruedCents) : 0;
    result.set(row.month, take);
    left -= take;
  }
  return result;
}

// ─────────────────────── ulush shartini o'zgartirish ───────────────────────

export type TermRow = ShareTermLike & { id: string };

export type TermChange = {
  share_percent: number | null;
  profit_basis: TermBasis;
  monthly_amount: number | null;
  monthly_percent: number | null;
  effective_from: string;
};

const sameNumber = (a: unknown, b: unknown) =>
  (a === null || a === undefined) && (b === null || b === undefined)
    ? true
    : a !== null && a !== undefined && b !== null && b !== undefined
      ? Number(a) === Number(b)
      : false;

/** Shart qiymatlari (sanadan tashqari) — insert / patch uchun. */
const termValues = (change: TermChange) => ({
  share_percent: change.share_percent,
  profit_basis: change.profit_basis,
  monthly_amount: change.monthly_amount,
  monthly_percent: change.monthly_percent,
});

export type TermPlan =
  | { kind: 'noop' }
  | { kind: 'error'; message: string }
  | {
      kind: 'apply';
      /** Tartib bilan bajariladi (yopish — yangisini ochishdan OLDIN). */
      updates: Array<{ id: string; patch: Partial<ShareTermLike> }>;
      insert: Omit<ShareTermLike, 'effective_to'> | null;
    };

/**
 * Yangi shartni qo'llash rejasi (`terms` — o'chirilmagan, `effective_from`
 * bo'yicha o'sib boruvchi):
 *  - shart yo'q → yangi ochiq shart;
 *  - sana ochiq shart boshidan KEYIN → ochiq shart shu sanada yopiladi,
 *    yangisi ochiladi (o'tgan kunlar eski shart bilan qoladi);
 *  - sana ochiq shart boshiga teng yoki OLDIN → ochiq shart joyida
 *    tuzatiladi (xato kiritilgan foiz/asos/sanani to'g'rilash); oldingi
 *    yopiq shart bo'lsa, uning oxiri yangi boshga suriladi, lekin uning
 *    boshidan oldinga o'tib bo'lmaydi.
 */
export function planShareTermChange(
  terms: readonly TermRow[],
  change: TermChange,
): TermPlan {
  const open = terms.find((term) => term.effective_to === null) ?? null;
  const same = (term: ShareTermLike) =>
    term.profit_basis === change.profit_basis &&
    sameNumber(term.share_percent, change.share_percent) &&
    sameNumber(term.monthly_amount, change.monthly_amount) &&
    sameNumber(term.monthly_percent, change.monthly_percent);

  if (!open) {
    const last = terms[terms.length - 1];
    if (last?.effective_to && change.effective_from < last.effective_to) {
      return {
        kind: 'error',
        message: `Sana oldingi ulush davri tugagan kundan (${last.effective_to}) oldin bo'lmasligi kerak`,
      };
    }
    return {
      kind: 'apply',
      updates: [],
      insert: { ...termValues(change), effective_from: change.effective_from },
    };
  }

  if (change.effective_from > open.effective_from) {
    if (same(open)) return { kind: 'noop' };
    return {
      kind: 'apply',
      updates: [
        { id: open.id, patch: { effective_to: change.effective_from } },
      ],
      insert: { ...termValues(change), effective_from: change.effective_from },
    };
  }

  if (change.effective_from === open.effective_from && same(open)) {
    return { kind: 'noop' };
  }

  const index = terms.indexOf(open);
  const previous = index > 0 ? terms[index - 1] : null;
  if (previous && change.effective_from <= previous.effective_from) {
    return {
      kind: 'error',
      message: `Sana oldingi ulush davri boshlanishidan (${previous.effective_from}) keyin bo'lishi kerak`,
    };
  }
  const updates: Array<{ id: string; patch: Partial<ShareTermLike> }> = [];
  if (previous && change.effective_from !== open.effective_from) {
    updates.push({
      id: previous.id,
      patch: { effective_to: change.effective_from },
    });
  }
  updates.push({
    id: open.id,
    patch: { ...termValues(change), effective_from: change.effective_from },
  });
  return { kind: 'apply', updates, insert: null };
}

/**
 * «Investorlik sanasi»ni tuzatish — BIRINCHI shartning boshi (oldinga ham,
 * orqaga ham). Birinchi shart yopiq bo'lsa, yangi bosh uning oxiridan oldin
 * bo'lishi shart.
 */
export function planStartChange(
  terms: readonly TermRow[],
  startDay: string,
): TermPlan {
  const first = terms[0];
  if (!first) {
    return {
      kind: 'error',
      message: "Investorda ulush sharti yo'q — avval «Ulush (%)» ni kiriting",
    };
  }
  if (first.effective_to !== null && startDay >= first.effective_to) {
    return {
      kind: 'error',
      message: `Investorlik sanasi birinchi ulush davri tugashidan (${first.effective_to}) oldin bo'lishi kerak`,
    };
  }
  if (startDay === first.effective_from) return { kind: 'noop' };
  return {
    kind: 'apply',
    updates: [{ id: first.id, patch: { effective_from: startDay } }],
    insert: null,
  };
}
