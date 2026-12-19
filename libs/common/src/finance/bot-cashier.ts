/**
 * Bot kassir yordamchisi (ega 2026-12-07) — admin Telegram botiga «kimga qancha
 * berdim» yozadi yoki chek rasmini tashlaydi → AI taklif → admin tasdiqlaydi →
 * bot MAVJUD kassa endpointini adminning o'z Telegram JWT'si bilan chaqiradi.
 *
 * Yoqish: `identity_schema.admins.bot_cashier_enabled` (faqat SUPERADMIN,
 * faqat admin/superadmin xodimga). Adminda kalit saytdagi AI yordamchi bilan
 * BITTA (ega 2026-12-19): `PATCH /ai/assistant/access` ikkalasini yozadi. Superadmin uchun sukut YOQIQ (ega
 * 2026-12-16, mig 295 + identity seed); admin uchun sukut o'chiq. Bot tokeni (`identity.auth.telegram_actor`)
 * shu holatni `BOT_CASHIER_CLAIM` claim'ida olib yuradi; gateway pul
 * endpointlarida Telegram tokeni bilan kelgan so'rovni shu claim'siz
 * o'tkazmaydi (`BotCashierGuard`) — bot kodi xato qilsa ham.
 */
import { Roles } from '../enums';

/** Telegram bot JWT claim'i: `true` — kassir yordamchisi yoqilgan. */
export const BOT_CASHIER_CLAIM = 'bot_cashier';

export const BOT_CASHIER_DISABLED_MESSAGE =
  'Telegram kassir yordamchisi sizga yoqilmagan — superadmin «AI yordamchi» → «Kirish huquqi» da yoqadi';

/**
 * Amalda yoqiqmi: bayroq TRUE va rol HOZIR admin/superadmin (rol keyin
 * o'zgartirilsa — bayroq o'z-o'zidan kuchsiz).
 */
export const isBotCashierUser = (user: {
  role?: unknown;
  bot_cashier_enabled?: unknown;
}): boolean =>
  user?.bot_cashier_enabled === true &&
  (user.role === Roles.ADMIN || user.role === Roles.SUPERADMIN);

/**
 * `finance.cash_assistant.precheck` — FAQAT O'QISH (gateway
 * `POST /finance/cash-assistant/parse` chaqiradi). Bot tasdiq kartochkasida
 * ogohlantirish va superadmin xabari (faqat shubhali holat — ega qarori 3)
 * shu natijaga tayanadi.
 */
export const FINANCE_CASH_ASSISTANT_PRECHECK =
  'finance.cash_assistant.precheck';

/** «Shunga o'xshash amal» oynasi — so'nggi shuncha soat. */
export const CASH_ASSISTANT_SIMILAR_HOURS = 24;
/** Ko'pi bilan shuncha o'xshash qator qaytadi. */
export const CASH_ASSISTANT_SIMILAR_LIMIT = 3;

export type CashAssistantOperation =
  | 'expense'
  | 'market_payment'
  | 'courier_receive'
  | 'branch_receive'
  | 'salary_payment'
  | 'card_transfer'
  | 'card_convert'
  | 'unknown';

export interface CashAssistantPrecheckRequest {
  operation: CashAssistantOperation;
  /** Tekshiriladigan summalar (yozilgan va chekdagi) — so'm, musbat. */
  amounts?: number[] | null;
  /** Chek rasmining sha256 (EXIF tozalangandan keyin — saqlanadigan fayl bilan bir xil). */
  file_sha256?: string | null;
  /** AI o'qigan tranzaksiya raqami (`sanitizeReference` dan o'tgan). */
  receipt_reference?: string | null;
  /**
   * (2026-12-19) Berilsa — «shunga o'xshash amal» faqat shu kontragentlar
   * bo'yicha. Maoshda kerak: oylik kuni hammaga bir xil summa to'lanadi.
   */
  source_user_ids?: string[] | null;
}

export interface CashAssistantSimilarRow {
  /** `history` — `cashbox_history`, `card_movement` — `cashbox_card_movements`. */
  kind: 'history' | 'card_movement';
  id: string;
  amount: number;
  created_at: string;
  source_user_id: string | null;
  created_by: string | null;
  comment: string | null;
}

export interface CashAssistantPrecheckResult {
  /** Shu rasm (sha256) bog'langan, qaytarilmagan chekda bor. */
  duplicate_photo: boolean;
  /** Shu tranzaksiya raqami `RECEIPT_DUPLICATE_REFERENCE_DAYS` ichida bor. */
  duplicate_reference: boolean;
  /** HQ asosiy kassada so'nggi 24 soatda shu turdagi, shu summali amallar. */
  similar_recent: CashAssistantSimilarRow[];
}
