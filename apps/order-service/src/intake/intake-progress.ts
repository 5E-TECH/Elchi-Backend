import {
  addDayKey,
  businessDayEnd,
  businessDayKey,
  businessDayStart,
  isDayKey,
} from '@app/common';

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
 *  - `received_amount` — shu qabul qilinganlar summasi (`total_price`).
 *  - `total` = `waiting` + `received`.
 *
 * rW9GHdyU (ega 2026-12-26: «qaysi kuni bizga nima topshirganini ko'rib
 * bo'lmaydi») — KUNLAR BO'YICHA TARIX: `start_day` / `end_day` berilsa
 * `received` shu ish kunlari oralig'idan; `waiting` — baribir HOZIRGI ro'yxat.
 * Qabul qilingan buyurtmalarning o'zi — `GET /orders/markets/:id/received`,
 * AYNI so'rovdan (`intakeReceivedQuery`), sonlar doim teng.
 *  - Bir buyurtma oraliqda ikki marta qabul qilingan bo'lsa (filial paketi
 *    bekor bo'lib «Yangi» ga qaytgan) — bitta qator, OXIRGI qabul vaqti bilan.
 *    Ikki xil kunda qabul qilingani har ikki kunda ko'rinadi.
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
  /** Qabul qilinganlar summasi (`total_price` yig'indisi). */
  received_amount: number;
}

export interface IntakeProgressMarketRow extends IntakeProgressCounts {
  market_id: string;
}

export interface IntakeProgressResult {
  /** Joriy ish kuni sanasi (`YYYY-MM-DD`). */
  business_day: string;
  /** `received` hisoblangan kunlar (`YYYY-MM-DD`); sukut — ikkalasi joriy ish kuni. */
  start_day: string;
  end_day: string;
  /** Shu kunlar oynasining boshi / oxiri (UTC ISO). */
  day_start: string;
  day_end: string;
  totals: IntakeProgressCounts;
  markets: IntakeProgressMarketRow[];
}

/** SQL `getRawMany` qatori: `COUNT` Postgres'dan satr bo'lib keladi. */
export interface IntakeProgressRawRow {
  market_id: string | number | null;
  count: string | number | null;
  /** Faqat qabul qilinganlar so'rovida: `SUM(total_price)`. */
  amount?: string | number | null;
}

/** Bir so'rovda ko'riladigan eng ko'p ish kuni (bir yil). */
export const INTAKE_HISTORY_MAX_DAYS = 366;

export interface IntakeDayRange {
  /** Joriy ish kuni. */
  business_day: string;
  start_day: string;
  end_day: string;
  start: Date;
  end: Date;
}

/**
 * `start_day` / `end_day` → ish kunlari oynasi (`day_change_time`, xhiXv3w3).
 * Ikkalasi bo'sh — joriy ish kuni; bittasi berilsa — faqat o'sha kun.
 * Noto'g'ri qiymat — `{ error }` (chaqiruvchi 400 qaytaradi).
 */
export function resolveIntakeDayRange(
  days: { start_day?: unknown; end_day?: unknown },
  now: Date,
): IntakeDayRange | { error: string } {
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim() : '';
  const today = businessDayKey(now);
  const rawStart = text(days.start_day);
  const rawEnd = text(days.end_day);
  const startDay = rawStart || rawEnd || today;
  const endDay = rawEnd || rawStart || today;
  if (!isDayKey(startDay)) {
    return { error: "start_day noto'g'ri (YYYY-MM-DD)" };
  }
  if (!isDayKey(endDay)) {
    return { error: "end_day noto'g'ri (YYYY-MM-DD)" };
  }
  if (startDay > endDay) {
    return { error: "start_day end_day dan keyin bo'lishi mumkin emas" };
  }
  if (addDayKey(startDay, INTAKE_HISTORY_MAX_DAYS - 1) < endDay) {
    return {
      error: `Oraliq ko'pi bilan ${INTAKE_HISTORY_MAX_DAYS} kun bo'lishi mumkin`,
    };
  }
  return {
    business_day: today,
    start_day: startDay,
    end_day: endDay,
    start: businessDayStart(startDay),
    end: businessDayEnd(endDay),
  };
}

/**
 * Buyurtma QABUL QILINGAN filial (SQL, `order` — `orders` aliasi).
 *
 * ⚠️ `orders.branch_id` yaramaydi: u HOZIR qayerda ekanini bildiradi. Pochta
 * filialga jo'natilsa / filial qabul qilsa, `branch_id` o'sha filialga
 * o'tadi — HQ ro'yxatchisining kechagi qabullari o'zidan yo'qolib, viloyat
 * menejerida chiqib qolardi. Qabul (`receiveNewOrders`) esa faqat
 * `branch_id` = yaratilgan joy bo'lganda o'tadi, ya'ni qabul joyi =
 * yaratilgan joy:
 *  - oddiy buyurtma — `home_branch_id` (yaratishda bir marta yoziladi);
 *  - ombor buyurtmasida `home_branch_id` — ombor filiali, yaratilgan joy emas:
 *    joy birinchi saqlash hodisasidan (`Initial custody assigned`) olinadi,
 *    HQ'da — `:intake_hq_branch_id`.
 */
export const INTAKE_RECEIVED_BRANCH_SQL = `COALESCE(
  CASE WHEN "order"."fulfillment_source" = 'WAREHOUSE' THEN (
    SELECT CASE WHEN intake_custody.to_holder_type = 'BRANCH'
                THEN intake_custody.to_branch_id
                ELSE CAST(:intake_hq_branch_id AS bigint) END
    FROM "order_schema"."order_custody_events" intake_custody
    WHERE intake_custody.order_id = "order"."id"
    ORDER BY intake_custody.created_at ASC
    LIMIT 1
  ) END,
  "order"."home_branch_id",
  "order"."branch_id"
)`;

/** «Qabul qilingan» ro'yxati qatorining xom SQL ko'rinishi. */
export interface IntakeReceivedRawRow {
  id: string | number;
  market_id: string | number | null;
  status: string;
  returned_to_warehouse_at: Date | string | null;
  total_price: string | number | null;
  product_quantity: string | number | null;
  where_deliver: string | null;
  customer_id: string | number | null;
  district_id: string | number | null;
  region_id: string | number | null;
  received_at: Date | string;
  received_by: string | null;
  received_by_role: string | null;
}

/** `GET /orders/markets/:id/received` qatori. */
export interface IntakeReceivedOrder {
  id: string;
  order_number: string;
  market_id: string | null;
  /** Buyurtmaning HOZIRGI holati. */
  status: string;
  display_status: string;
  returned_to_warehouse_at: Date | string | null;
  total_price: number;
  product_quantity: number;
  where_deliver: string | null;
  customer: {
    id: string;
    name: string | null;
    phone_number: string | null;
  } | null;
  district: { id: string; name: string | null } | null;
  region: { id: string; name: string | null } | null;
  /** Qabul qilingan vaqt (UTC ISO). */
  received_at: string;
  /** Kim qabul qilgan; tizim (hamkor) qabuli — `null`. */
  received_by: { id: string; name: string | null; role: string | null } | null;
}

export interface IntakeReceivedResult {
  market_id: string;
  business_day: string;
  start_day: string;
  end_day: string;
  data: IntakeReceivedOrder[];
  total: number;
  page: number;
  limit: number;
  /** Butun oraliq bo'yicha (sahifadan qat'i nazar). */
  totals: { orders: number; amount: number };
}

export const INTAKE_RECEIVED_DEFAULT_LIMIT = 50;
export const INTAKE_RECEIVED_MAX_LIMIT = 100;

const toCount = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
};

/** SQL `SUM` (satr) → son. */
export const toIntakeAmount = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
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
      row = {
        market_id: marketId,
        total: 0,
        received: 0,
        waiting: 0,
        received_amount: 0,
      };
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
    const row = rowFor(marketId);
    row.received += count;
    row.received_amount += toIntakeAmount(raw.amount);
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
      received_amount: acc.received_amount + row.received_amount,
    }),
    { total: 0, received: 0, waiting: 0, received_amount: 0 },
  );
  return { totals, markets };
}
