/**
 * wTu14ux7 — «QABUL VA YARATISH» KUNLIK HISOBI: bugun nechta buyurtma bor va
 * nechtasi qabul qilingan (ega 2026-12-01: «Qabul va yaratishda nechta
 * buyurtma bor va nechtasi qabul qilinganini ko'rsatsin»).
 *
 * Ta'riflar (karta wTu14ux7):
 *  - «Bugun» — JORIY ISH KUNI (`day_change_time`, xhiXv3w3). Kun almashganda
 *    «qabul qilindi» 0 dan boshlanadi.
 *  - `waiting` — hozirgi «Marketlar» ro'yxati (`GET /orders/markets/new` bilan
 *    AYNI shart): «Yangi», paketga kirmagan, o'chirilmagan — sanadan qat'i
 *    nazar (kechagi qabul qilinmaganlar ham).
 *  - `received` — shu ish kunida `new` → `received` bo'lgan buyurtmalar
 *    (qabul tugmasi, skan, tashqi posilka skani). Keyin yo'lga chiqqan,
 *    sotilgan yoki bekor qilingani ham sanaladi; o'chirilgani sanalmaydi;
 *    hozir yana «Yangi» bo'lgani (qabul qaytarilgan) — faqat `waiting` da.
 *    Filial paketi qabuli kirmaydi: paketdagi buyurtma ro'yxatda bo'lmagan.
 *  - `total` = `waiting` + `received`.
 */

/**
 * Filial paketi qabuli tracking `action`lari (`branch-transfer-batch.service`)
 * — bu buyurtmalar «Marketlar» ro'yxatidan o'tmagan, hisobga kirmaydi.
 * Oddiy qabul (`receiveNewOrders`) tracking'ida `action` bo'sh.
 */
export const INTAKE_PROGRESS_EXCLUDED_ACTIONS: readonly string[] = [
  'branch_batch_received',
  'branch_batch_received_by_scan',
];

export interface IntakeProgressCounts {
  total: number;
  received: number;
  waiting: number;
}

export interface IntakeProgressMarketRow extends IntakeProgressCounts {
  market_id: string;
}

export interface IntakeProgressResult {
  /** Joriy ish kuni sanasi (`YYYY-MM-DD`). */
  business_day: string;
  /** Ish kunining boshi / oxiri (UTC ISO). */
  day_start: string;
  day_end: string;
  totals: IntakeProgressCounts;
  markets: IntakeProgressMarketRow[];
}

/** SQL `getRawMany` qatori: `COUNT` Postgres'dan satr bo'lib keladi. */
export interface IntakeProgressRawRow {
  market_id: string | number | null;
  count: string | number | null;
}

const toCount = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
};

/**
 * Ikki guruhlangan so'rov natijasini market bo'yicha birlashtiradi. Tartib:
 * ko'p kutayotgan tepada (ro'yxatdagidek), keyin ko'p qabul qilingan, keyin
 * `market_id` — barqaror.
 */
export function mergeIntakeProgress(
  waitingRows: readonly IntakeProgressRawRow[],
  receivedRows: readonly IntakeProgressRawRow[],
): Pick<IntakeProgressResult, 'totals' | 'markets'> {
  const byMarket = new Map<string, IntakeProgressMarketRow>();
  const rowFor = (marketId: string) => {
    let row = byMarket.get(marketId);
    if (!row) {
      row = { market_id: marketId, total: 0, received: 0, waiting: 0 };
      byMarket.set(marketId, row);
    }
    return row;
  };
  for (const raw of waitingRows) {
    const marketId = String(raw.market_id ?? '').trim();
    const count = toCount(raw.count);
    if (!marketId || !count) continue;
    rowFor(marketId).waiting += count;
  }
  for (const raw of receivedRows) {
    const marketId = String(raw.market_id ?? '').trim();
    const count = toCount(raw.count);
    if (!marketId || !count) continue;
    rowFor(marketId).received += count;
  }

  const markets = [...byMarket.values()]
    .map((row) => ({ ...row, total: row.waiting + row.received }))
    .sort(
      (a, b) =>
        b.waiting - a.waiting ||
        b.received - a.received ||
        a.market_id.localeCompare(b.market_id, 'en', { numeric: true }),
    );
  const totals = markets.reduce<IntakeProgressCounts>(
    (acc, row) => ({
      total: acc.total + row.total,
      received: acc.received + row.received,
      waiting: acc.waiting + row.waiting,
    }),
    { total: 0, received: 0, waiting: 0 },
  );
  return { totals, markets };
}
