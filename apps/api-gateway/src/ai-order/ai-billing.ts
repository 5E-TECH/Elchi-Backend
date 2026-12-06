import {
  AI_WALLET_CONFIRM_CODES,
  AI_WALLET_DENY_MESSAGES,
  Roles as RoleEnum,
  type AiWalletDenyReason,
  type AiWalletGateResponse,
  type AiWalletState,
} from '@app/common';

/**
 * AI HAMYON — gateway yordamchilari (ega qarorlari 2026-12-06). Sof
 * funksiyalar, RPC chaqirmaydi. `AI_BILLING_ENABLED=true` bo'lsagina
 * ishlatiladi (`order-gateway.controller.ts`):
 *
 *  - ai-parse: pullik so'rovchi uchun `ai.wallet.gate` (Claude'dan OLDIN);
 *  - ai-confirm: har buyurtma — `reserve` → yaratish → `capture` | `refund`.
 *
 * PULLIK = market yoki market operatori. Elchi xodimlari (superadmin, admin,
 * registrator, menejer, filial) market nomidan ishlatsa — darvoza ham,
 * yechim ham YO'Q (ega: «xodim bepul», Beepost ham shunday).
 */

/** Hamyon RPC'lari (tez navbat) — qisqa; javob bo'lmasa FAIL-CLOSED. */
export const AI_WALLET_RPC_TIMEOUT_MS = 4_000;

const STAFF_ROLES: readonly string[] = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.REGISTRATOR,
  RoleEnum.MANAGER,
  RoleEnum.BRANCH,
];

export function isAiBillableRoles(roles: readonly string[]): boolean {
  if (roles.some((role) => STAFF_ROLES.includes(role))) return false;
  return (
    roles.includes(RoleEnum.MARKET) || roles.includes(RoleEnum.MARKET_OPERATOR)
  );
}

/** ai-parse javobidagi hamyon ma'lumoti (bot / FE ko'rsatadi). */
export interface AiWalletParseInfo {
  mode: AiWalletState['mode'];
  effective_mode: AiWalletState['effective_mode'];
  balance_uzs: number;
  price_uzs: number;
  orders_left: number | null;
  parses_today: number;
  parse_limit_today: number;
  legacy_cutoff_at: string | null;
}

export function walletParseInfo(state: AiWalletState): AiWalletParseInfo {
  return {
    mode: state.mode,
    effective_mode: state.effective_mode,
    balance_uzs: state.balance_uzs,
    price_uzs: state.price_uzs,
    orders_left: state.orders_left,
    parses_today: state.parses_today,
    parse_limit_today: state.parse_limit_today,
    legacy_cutoff_at: state.legacy_cutoff_at,
  };
}

/** «1 250 000» — bo'sh joy bilan minglar (so'm, butun). */
export function formatUzs(value: number): string {
  const n = Math.round(Number.isFinite(value) ? value : 0);
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** Rad sababi matni — `no_balance` da kerakli va qolgan summa bilan. */
export function walletDenyMessage(
  reason: AiWalletDenyReason,
  balance: number,
  price: number,
): string {
  if (reason === 'no_balance') {
    return `AI balansi yetarli emas (kerak: ${formatUzs(price)} so‘m, qoldi: ${formatUzs(balance)} so‘m) — balansni to‘ldiring yoki buyurtmani qo‘lda yarating`;
  }
  return AI_WALLET_DENY_MESSAGES[reason];
}

/** `ai.wallet.gate` rad javobi → ai-parse `{ok:false, reason, message, wallet, reset_at?}`. */
export function walletParseFailure(
  res: Extract<AiWalletGateResponse, { ok: false }>,
): {
  ok: false;
  reason: AiWalletDenyReason;
  message: string;
  wallet: AiWalletParseInfo;
  reset_at?: string;
} {
  return {
    ok: false,
    reason: res.reason,
    message: walletDenyMessage(
      res.reason,
      res.state.balance_uzs,
      res.state.price_uzs,
    ),
    wallet: walletParseInfo(res.state),
    ...(res.reason === 'daily_limit' && res.reset_at
      ? { reset_at: res.reset_at }
      : {}),
  };
}

/** `reserve` rad sababi → ai-confirm natija kodi va matni. */
export function walletConfirmFailure(
  reason: keyof typeof AI_WALLET_CONFIRM_CODES,
  balance: number,
  price: number,
): { code: (typeof AI_WALLET_CONFIRM_CODES)[typeof reason]; reason: string } {
  const code = AI_WALLET_CONFIRM_CODES[reason];
  if (reason === 'no_balance') {
    return {
      code,
      reason: `AI balansi yetmadi (kerak: ${formatUzs(price)} so‘m, qoldi: ${formatUzs(balance)} so‘m) — bu buyurtma yaratilmadi. Balansni to‘ldirib «Yaratish»ni qayta bosing`,
    };
  }
  return { code, reason: AI_WALLET_DENY_MESSAGES[reason] };
}

/**
 * ai-confirm natija kodlari, ular bo'lsa buyurtma ANIQ yaratilmagan —
 * band qilingan pul QAYTARILADI. Ro'yxatda yo'q kod (`timeout_unknown`,
 * `duplicate_in_progress`, noma'lum) — natija noma'lum: pul band holida
 * qoladi, tiklovchi (`AiWalletReconciler`) order-service'dan tekshiradi.
 * (Telegram bot `NOT_CREATED_CODES` bilan bir xil to'plam.)
 */
export const AI_DEFINITELY_NOT_CREATED_CODES: ReadonlySet<string> = new Set([
  'validation_unavailable',
  'not_started',
  'create_failed',
  'intake_closed',
  'duplicate_in_batch',
  'duplicate_recent',
  'district_not_found',
  'district_mismatch',
  'product_not_found',
  'product_foreign',
]);
