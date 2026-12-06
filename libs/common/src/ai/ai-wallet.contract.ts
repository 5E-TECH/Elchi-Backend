/**
 * AI HAMYON (oldindan to'lov / kassadan yechish) — gateway ↔ ai-service
 * shartnomasi. Ega qarorlari 2026-12-06 (Beepost modeli):
 *
 *  - AI hammaga sukut bo'yicha O'CHIQ (`off`). Faqat SUPERADMIN yoqadi va
 *    rejim tanlaydi: `prepaid` (to'langan summa balansga, har YARATILGAN
 *    buyurtmadan atomik yechiladi) yoki `cashbox` (kun bo'yi yig'iladi,
 *    00:00 da market kassasidan bitta chiqim).
 *  - `legacy` — reliz paytida oxirgi 60 kunda AI ishlatgan marketlar:
 *    superadmin belgilagan sanagacha (`legacy_cutoff_at`) bepul, keyin `off`.
 *  - Narx: market `admins.ai_price_per_order` (NULL — global
 *    `AI_PRICE_PER_ORDER`, sukut 300); 0 — bepul.
 *  - Pul FAQAT yaratilgan buyurtmadan; tahlil bepul, lekin kunlik limitli.
 *  - Elchi xodimlari (superadmin/admin/registrator/menejer) market nomidan
 *    ishlatsa — darvoza ham, yechish ham YO'Q (gateway hal qiladi).
 *
 * Global kunlik $ shift (`AI_DAILY_USD_CAP`) avariya to'xtatgichi bo'lib
 * QOLADI — bu hamyon undan mustaqil.
 */

export const AI_WALLET_MODES = ['off', 'prepaid', 'cashbox', 'legacy'] as const;
export type AiWalletMode = (typeof AI_WALLET_MODES)[number];

/** Superadmin tanlay oladigan rejimlar (`legacy` faqat migratsiyadan). */
export const AI_WALLET_SETTABLE_MODES = ['off', 'prepaid', 'cashbox'] as const;
export type AiWalletSettableMode = (typeof AI_WALLET_SETTABLE_MODES)[number];

export const isAiWalletSettableMode = (
  value: unknown,
): value is AiWalletSettableMode =>
  typeof value === 'string' &&
  (AI_WALLET_SETTABLE_MODES as readonly string[]).includes(value);

/** Tahlil / yaratish rad etilish sabablari. */
export type AiWalletDenyReason =
  /** Market uchun AI yoqilmagan (yoki legacy muddati tugagan). */
  | 'market_disabled'
  /** Oldindan to'lov balansi narxdan kam. */
  | 'no_balance'
  /** Kassa rejimi: market qarzi chegaradan oshgan (PR-B). */
  | 'debt_limit'
  /** Kunlik tahlil limiti tugagan. */
  | 'daily_limit';

/** Jurnal yozuvi turi. */
export const AI_WALLET_TX_KINDS = [
  'topup',
  'charge',
  'adjust',
  'bonus',
  'transfer_out',
] as const;
export type AiWalletTxKind = (typeof AI_WALLET_TX_KINDS)[number];

/**
 * Holat: `charge` — `reserved` → `captured` | `refunded`; qolganlari `done`;
 * `transfer_out` — `pending` (kassaga hali o'tkazilmagan) → `done`.
 */
export type AiWalletTxStatus =
  'reserved' | 'captured' | 'refunded' | 'done' | 'pending';

/** Yechish paytidagi hisob rejimi (`charge` qatorida). */
export type AiWalletBillingMode = 'prepaid' | 'cashbox' | 'legacy';

// ─── RPC buyruqlari ───

export const AI_WALLET_CMD = {
  /** Tahlil darvozasi (tez navbat): ruxsat + kunlik hisoblagich +1. */
  gate: 'ai.wallet.gate',
  /** Market holati (o'qish, hisoblagichga tegmaydi). */
  state: 'ai.wallet.state',
  /** Yaratishdan OLDIN: pulni band qilish (idempotent kalit bilan). */
  reserve: 'ai.wallet.reserve',
  /** Yaratishdan KEYIN: `capture` (buyurtma bor) yoki `refund`. */
  finalize: 'ai.wallet.finalize',
  /** Superadmin: hamyonlar ro'yxati. */
  list: 'ai.wallet.admin.list',
  /** Superadmin / market: jurnal. */
  history: 'ai.wallet.history',
  setMode: 'ai.wallet.admin.set_mode',
  topup: 'ai.wallet.admin.topup',
  adjust: 'ai.wallet.admin.adjust',
  setLimits: 'ai.wallet.admin.set_limits',
  settingsGet: 'ai.wallet.settings.get',
  settingsUpdate: 'ai.wallet.settings.update',
} as const;

/** finance-service buyruqlari (faqat ai-service chaqiradi). */
export const AI_FEE_FINANCE_CMD = {
  /** «Kassadan» rejimi: kunlik AI haqi — market kassasidan chiqim. */
  settle: 'finance.ai_fee.settle',
  /** Oldindan to'lov → kassa: qolgan AI balansi market kassasiga kirim. */
  transfer: 'finance.ai_fee.transfer',
} as const;

/** Tez navbatga (`ai_fast_queue`) qo'shiladigan hamyon buyruqlari. */
export const AI_WALLET_FAST_PATTERNS = [
  AI_WALLET_CMD.gate,
  AI_WALLET_CMD.state,
  AI_WALLET_CMD.reserve,
  AI_WALLET_CMD.finalize,
] as const;

// ─── So'rov / javob turlari ───

export interface AiWalletGateRequest {
  market_id: string;
  /** Market narxi (`admins.ai_price_per_order`); null — global. */
  price_override: number | null;
}

/** Market AI holati (gate/state javobi, `ai-availability`, market sahifasi). */
export interface AiWalletState {
  market_id: string;
  /** Saqlangan rejim. */
  mode: AiWalletMode;
  /** Amaldagi rejim: legacy muddati o'tgan bo'lsa `off`. */
  effective_mode: AiWalletMode;
  /** Amaldagi narx (so'm, 0 — bepul). */
  price_uzs: number;
  /** Oldindan to'lov balansi (so'm). */
  balance_uzs: number;
  /** Shuncha buyurtmaga yetadi (prepaid, narx > 0); aks holda null. */
  orders_left: number | null;
  /** Bugungi tahlillar va limit. */
  parses_today: number;
  parse_limit_today: number;
  /** Kassa rejimi: market qarzi chegarasi (so'm). */
  debt_limit_uzs: number;
  /**
   * Kassa rejimi: market kassasi qoldig'i (musbat — HQ marketga qarzdor,
   * manfiy — market qarzdor); o'qib bo'lmasa yoki boshqa rejim — null.
   */
  cashbox_balance_uzs: number | null;
  /** Kassa rejimi: hali kassaga o'tmagan (bugungi va band) AI yechimlari. */
  unsettled_uzs: number;
  /** Legacy: bepul davr tugash sanasi (ISO) yoki null (sana belgilanmagan). */
  legacy_cutoff_at: string | null;
  /** Hozir tahlil mumkinmi va bo'lmasa nega. */
  can_parse: boolean;
  deny_reason: AiWalletDenyReason | null;
}

export type AiWalletGateResponse =
  | { ok: true; state: AiWalletState }
  | {
      ok: false;
      reason: AiWalletDenyReason;
      state: AiWalletState;
      /** `daily_limit` — keyingi Toshkent yarim tuni (ISO). */
      reset_at?: string;
    };

export interface AiWalletReserveRequest {
  /** `ai:<market>:<draft>:<idx>` — ai-confirm barqaror kaliti. */
  key: string;
  market_id: string;
  price_override: number | null;
  draft_id?: string | null;
  actor_id?: string | null;
}

export type AiWalletReserveResponse =
  | {
      ok: true;
      /** Takroriy kalit — avvalgi yozuv qaytarildi. */
      replay: boolean;
      status: AiWalletTxStatus;
      billing_mode: AiWalletBillingMode;
      amount_uzs: number;
      balance_uzs: number;
    }
  | {
      ok: false;
      reason: Exclude<AiWalletDenyReason, 'daily_limit'>;
      balance_uzs: number;
      price_uzs: number;
    };

export interface AiWalletFinalizeRequest {
  key: string;
  outcome: 'capture' | 'refund';
  /** `capture` da — yaratilgan buyurtma. */
  order_id?: string | null;
}

export interface AiWalletFinalizeResponse {
  /** Yozuv topildi va holat (endi yoki avval) yakunlangan. */
  ok: boolean;
  status: AiWalletTxStatus | null;
}

export interface AiWalletTxView {
  id: string;
  market_id: string;
  kind: AiWalletTxKind;
  status: AiWalletTxStatus;
  billing_mode: AiWalletBillingMode | null;
  amount_uzs: number;
  /** AI balansiga ta'siri (+ kirim, − chiqim, 0 — kassa/legacy). */
  balance_delta_uzs: number;
  balance_after_uzs: number | null;
  order_id: string | null;
  actor_id: string | null;
  note: string | null;
  created_at: string;
}

export interface AiWalletListItem {
  market_id: string;
  mode: AiWalletMode;
  effective_mode: AiWalletMode;
  balance_uzs: number;
  debt_limit_uzs: number | null;
  parse_daily_limit: number | null;
  /** Oxirgi 30 kunda yaratilgan (yechilgan) AI buyurtmalar. */
  orders_30d: number;
  /** Oxirgi 30 kunda yechilgan summa (so'm). */
  charged_30d_uzs: number;
  last_topup_at: string | null;
  updated_at: string | null;
}

export interface AiBillingSettings {
  legacy_cutoff_at: string | null;
  /** Env sukutlari (faqat ko'rish). */
  default_price_uzs: number;
  default_debt_limit_uzs: number;
  parse_daily_base: number;
  parse_daily_per_order: number;
  low_balance_orders: number;
}

// ─── Chegaralar ───

/** Bitta to'ldirish / tuzatish summasining yuqori chegarasi (so'm). */
export const AI_WALLET_AMOUNT_MAX_UZS = 1_000_000_000;
/** Izoh uzunligi. */
export const AI_WALLET_NOTE_MAX_CHARS = 500;
/** Kassa qarzi chegarasi sukuti (so'm) — ega 2026-12-06. */
export const AI_WALLET_DEBT_LIMIT_DEFAULT_UZS = 500_000;
/** Kunlik tahlil limiti: base + per_order × bugun yaratilgan. */
export const AI_PARSE_DAILY_BASE_DEFAULT = 30;
export const AI_PARSE_DAILY_PER_ORDER_DEFAULT = 3;
/** Kam balans: shuncha buyurtma narxidan kam qolganda ogohlantirish. */
export const AI_LOW_BALANCE_ORDERS_DEFAULT = 10;
/** Kunlik limit override yuqori chegarasi. */
export const AI_PARSE_DAILY_LIMIT_MAX = 100_000;

/** Botga va FE'ga — har rad sababi uchun o'zbekcha matn. */
export const AI_WALLET_DENY_MESSAGES: Readonly<
  Record<AiWalletDenyReason, string>
> = Object.freeze({
  market_disabled:
    'Bu market uchun AI yoqilmagan — buyurtmani qo‘lda yarating yoki administrator bilan bog‘laning',
  no_balance:
    'AI balansi yetarli emas — balansni to‘ldiring yoki buyurtmani qo‘lda yarating',
  debt_limit:
    'Market qarzi chegaradan oshgan — AI vaqtincha to‘xtatildi, buyurtmani qo‘lda yarating',
  daily_limit:
    'Bugungi AI tahlil limiti tugadi — ertaga qayta urinib ko‘ring yoki qo‘lda yarating',
});

/**
 * ai-confirm natija kodlari (gateway `AiConfirmFailureCode` ga qo'shiladi):
 * ikkalasi ham buyurtma ANIQ yaratilmaganini bildiradi.
 */
export const AI_WALLET_CONFIRM_CODES = {
  no_balance: 'ai_balance_insufficient',
  market_disabled: 'ai_disabled',
  debt_limit: 'ai_debt_limit',
} as const;
