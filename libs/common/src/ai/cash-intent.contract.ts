import type { AiParseReason } from './claude.types';
import type { AiRequester } from './order-extract.contract';
import type { AiReceiptMediaType } from './receipt-extract.contract';

/**
 * `ai.finance.cash_intent` RMQ kontrakti (Bot kassir yordamchisi, ega
 * 2026-12-07) — api-gateway → ai-service. Admin botga yozgan matn (va
 * ixtiyoriy chek rasmi) dan kassa amali TAKLIFI: qaysi amal, summa, usul,
 * kategoriya / karta (ro'yxatdagi TARTIB RAQAMI — model ID to'qiy olmaydi),
 * kontragent nomi, izoh va chekdan o'qilganlar.
 *
 * Hech narsa yozmaydi — faqat taklif; pulni admin tasdiqlagach bot MAVJUD
 * endpoint orqali yozadi. ⚠️ PII: kartadan FAQAT oxirgi 4 raqam, matndagi
 * karta raqami va +998 telefon modelga niqoblangan (`***`) holda boradi; rasm va matn
 * logga yozilmaydi. Xarajat `AI_DAILY_USD_CAP` ga kiradi (`internal`).
 */
export const AI_CASH_INTENT_PATTERN = 'ai.finance.cash_intent';

/** Bot kassir yordamchisi qila oladigan amallar (+ `unknown`). */
export const CASH_INTENT_OPERATIONS = [
  'expense',
  'market_payment',
  'courier_receive',
  'branch_receive',
  'salary_payment',
  'card_transfer',
  'card_convert',
  'unknown',
] as const;
export type CashIntentOperation = (typeof CASH_INTENT_OPERATIONS)[number];

/** `card_to_market` — pul to'g'ridan-to'g'ri market kartasiga o'tkazilgan. */
export const CASH_INTENT_METHODS = ['cash', 'card', 'card_to_market'] as const;
export type CashIntentMethod = (typeof CASH_INTENT_METHODS)[number];

export const CASH_INTENT_CONVERT_DIRECTIONS = [
  'card_to_cash',
  'cash_to_card',
] as const;
export type CashIntentConvertDirection =
  (typeof CASH_INTENT_CONVERT_DIRECTIONS)[number];

/** Admin matni chegarasi (gateway ham shu bilan tekshiradi). */
export const CASH_INTENT_TEXT_MAX_CHARS = 1000;
/** Kontekst ro'yxatlari chegarasi (prompt hajmi). */
export const CASH_INTENT_MAX_CATEGORIES = 100;
export const CASH_INTENT_MAX_CARDS = 30;

export interface CashIntentCategoryRef {
  id: string;
  name: string;
  /**
   * (2026-12-08) Daftar kategoriyasi (`ExpenseCategory`). Gateway botga
   * beradi: `salary` («Xodimlar oyligi») bot orqali chiqim qilinmaydi —
   * `salary_payment` amali bilan (xodim tanlanadi). AI xizmati o'qimaydi.
   */
  ledger_category?: string | null;
}

export interface CashIntentCardRef {
  id: string;
  name: string;
  last4: string | null;
  bank_name: string | null;
  is_default: boolean;
}

/** AI'ga beriladigan o'xshash nomlar soni (matndagi nomga eng yaqinlari). */
export const CASH_INTENT_MAX_NAMES = 30;
export const CASH_INTENT_NAME_TYPES = [
  'market',
  'courier',
  'branch',
  'staff',
] as const;
export type CashIntentNameType = (typeof CASH_INTENT_NAME_TYPES)[number];

/**
 * (ega 2026-12-19) Matndagi nomga TALAFFUZI o'xshash market / kuryer / filial /
 * xodim (`staff` — maoshini bosh ofis to'laydiganlar) (ovozdan «YOUME» →
 * «yumii»). Faqat nom — telefon, maosh va boshqa ma'lumot yo'q.
 */
export interface CashIntentNameRef {
  type: CashIntentNameType;
  id: string;
  name: string;
}

export interface AiCashIntentRequest {
  /** Admin matni (yoki rasm izohi); rasm bo'lsa bo'sh bo'lishi mumkin. */
  text?: string | null;
  image_base64?: string | null;
  media_type?: AiReceiptMediaType | null;
  /** HQ xarajat kategoriyalari (o'chirilmaganlar). */
  categories: CashIntentCategoryRef[];
  /** HQ asosiy kassa kartalari (faollari). */
  cards: CashIntentCardRef[];
  /** Matnga o'xshash nomlar (gateway tanlaydi); bo'lmasa — AI nomni o'zi yozadi. */
  names?: CashIntentNameRef[];
  requester: AiRequester;
  /** Kuzatuv uchun (bot qoralama id'si va h.k.) — ≤ 80 belgi. */
  trace_id?: string | null;
  /** Epoch ms — eskirgan xabar Anthropic'ga bormaydi. */
  deadline_at?: number;
}

/** Chek rasmidan o'qilganlar (kartadan FAQAT 4 raqam). */
export interface AiCashIntentReceipt {
  amount: number | null;
  currency: string | null;
  date: string | null;
  recipient_name: string | null;
  recipient_card_last4: string | null;
  payer_name: string | null;
  payer_card_last4: string | null;
  bank: string | null;
  reference: string | null;
}

export type AiCashIntentResponse =
  | {
      ok: true;
      operation: CashIntentOperation;
      /** Admin MATNIDA aytilgan summa (so'm) yoki null (chek summasi — `receipt.amount`). */
      amount: number | null;
      method: CashIntentMethod | null;
      convert_direction: CashIntentConvertDirection | null;
      /** Ro'yxatdagi ID (model tanlagan tartib raqamidan kod yechgan) yoki null. */
      category_id: string | null;
      card_id: string | null;
      from_card_id: string | null;
      to_card_id: string | null;
      /** Firma / market / kuryer / filial / xodim nomi — matnda yozilganidek. */
      counterparty_name: string | null;
      /**
       * (2026-12-17) «Marketga o'tkazma»: kuryer / filial pulni to'g'ridan-
       * to'g'ri MARKET kartasiga o'tkazgan — o'sha market nomi («Farg'ona -
       * 8810» → «8810»). Aks holda null.
       */
      market_name: string | null;
      /** (2026-12-19) `names` dan tanlangan kontragent / market yoki null. */
      counterparty_ref?: CashIntentNameRef | null;
      market_ref?: CashIntentNameRef | null;
      comment: string | null;
      /** Rasm yo'q yoki chek emas — null. */
      receipt: AiCashIntentReceipt | null;
      /** 0..1 */
      confidence: number | null;
      model: string;
    }
  | {
      ok: false;
      reason: AiParseReason | 'too_large' | 'image_decode_failed';
    };
