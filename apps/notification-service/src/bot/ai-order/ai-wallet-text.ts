import { formatSum } from '../courier/courier-cards';

/**
 * AI hamyon (ega 2026-12-06) — botdagi matnlar. Ma'lumot SERVERDAN
 * (`POST /orders/ai-parse` javobidagi `wallet`, `GET /ai-wallets/me`) —
 * bot o'zi hisoblamaydi. Barcha matn oddiy (HTML emas, `formatSum` raqam).
 */

export type AiWalletMode = 'off' | 'prepaid' | 'cashbox' | 'legacy';

/** ai-parse `wallet` / `GET /ai-wallets/me` dagi bot o'qiydigan maydonlar. */
export interface AiWalletInfo {
  mode: AiWalletMode;
  effective_mode: AiWalletMode;
  balance_uzs: number;
  price_uzs: number;
  orders_left: number | null;
  parses_today: number;
  parse_limit_today: number;
  legacy_cutoff_at: string | null;
  /** Faqat `/ai` javobida (kassa rejimi). */
  debt_limit_uzs?: number;
  cashbox_balance_uzs?: number | null;
  unsettled_uzs?: number;
}

const MODES: readonly AiWalletMode[] = ['off', 'prepaid', 'cashbox', 'legacy'];
const isMode = (value: unknown): value is AiWalletMode =>
  typeof value === 'string' && (MODES as readonly string[]).includes(value);
const n = (value: unknown): number => {
  const x = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(x) ? x : 0;
};

/** Ishonchsiz JSON → `AiWalletInfo` (shakli noto'g'ri bo'lsa null). */
export function walletInfoOf(value: unknown): AiWalletInfo | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== 'object') return null;
  if (!isMode(v.mode) || !isMode(v.effective_mode)) return null;
  const cutoff =
    typeof v.legacy_cutoff_at === 'string' &&
    !Number.isNaN(new Date(v.legacy_cutoff_at).getTime())
      ? v.legacy_cutoff_at
      : null;
  return {
    mode: v.mode,
    effective_mode: v.effective_mode,
    balance_uzs: n(v.balance_uzs),
    price_uzs: n(v.price_uzs),
    orders_left:
      v.orders_left === null || v.orders_left === undefined
        ? null
        : Math.max(0, Math.trunc(n(v.orders_left))),
    parses_today: Math.trunc(n(v.parses_today)),
    parse_limit_today: Math.trunc(n(v.parse_limit_today)),
    legacy_cutoff_at: cutoff,
    ...(v.debt_limit_uzs !== undefined
      ? { debt_limit_uzs: n(v.debt_limit_uzs) }
      : {}),
    ...(v.cashbox_balance_uzs !== undefined
      ? {
          cashbox_balance_uzs:
            v.cashbox_balance_uzs === null ? null : n(v.cashbox_balance_uzs),
        }
      : {}),
    ...(v.unsettled_uzs !== undefined
      ? { unsettled_uzs: n(v.unsettled_uzs) }
      : {}),
  };
}

/** «05.01.2027» — Toshkent sanasi. */
export function tashkentDate(isoValue: string): string {
  const d = new Date(new Date(isoValue).getTime() + 5 * 60 * 60 * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${d.getUTCFullYear()}`;
}

/**
 * Preview kartasi ostidagi bitta qator (yoki null — ko'rsatiladigan narsa
 * yo'q, masalan bepul market).
 */
export function walletPreviewLine(w: AiWalletInfo | null): string | null {
  if (!w) return null;
  const price = w.price_uzs;
  switch (w.effective_mode) {
    case 'prepaid':
      if (price <= 0) return null;
      return `💳 AI balans: ${formatSum(w.balance_uzs)} (≈${w.orders_left ?? Math.floor(w.balance_uzs / price)} ta buyurtma, har biri ${formatSum(price)})`;
    case 'cashbox':
      if (price <= 0) return null;
      return `🧾 AI: har buyurtma ${formatSum(price)} — kun oxirida market kassasidan yechiladi`;
    case 'legacy':
      return w.legacy_cutoff_at
        ? `ℹ️ AI ${tashkentDate(w.legacy_cutoff_at)} dan pullik bo'ladi (har buyurtma ${formatSum(price)}) — ulash uchun administrator bilan bog'laning`
        : `ℹ️ AI tez orada pullik bo'ladi (har buyurtma ${formatSum(price)}) — administrator bilan bog'laning`;
    default:
      return null;
  }
}

/** Tahlil rad etilgan sabab uchun emoji (matn serverniki). */
export const WALLET_DENY_EMOJI: Readonly<Record<string, string>> = {
  no_balance: '💳',
  market_disabled: '🤖',
  debt_limit: '💳',
  daily_limit: '⏳',
};

export const isWalletDenyReason = (reason: string): boolean =>
  Object.prototype.hasOwnProperty.call(WALLET_DENY_EMOJI, reason);

/** ai-confirm natijasi: balans yetmadi — to'ldirgach qayta bosish mumkin. */
export const AI_BALANCE_RETRY_TEXT =
  "💳 AI balansi yetmadi — ba'zi buyurtmalar yaratilmadi. Balansni to'ldirgach «✅ Yaratish» ni qayta bosing (yaratilganlari takrorlanmaydi).";

/** `/ai` buyrug'i javobi (oddiy matn). */
export function aiWalletStatusText(w: AiWalletInfo): string {
  const lines: string[] = ['🤖 AI orqali buyurtma'];
  const price = w.price_uzs;
  switch (w.effective_mode) {
    case 'off':
      lines.push(
        w.mode === 'legacy'
          ? "Holat: o'chiq — bepul davr tugagan."
          : "Holat: o'chiq.",
        "AI'ni yoqish uchun administrator bilan bog'laning. Buyurtmani qo'lda yaratishingiz mumkin.",
      );
      break;
    case 'prepaid':
      lines.push(
        "Rejim: oldindan to'lov",
        price > 0
          ? `Balans: ${formatSum(w.balance_uzs)} (≈${w.orders_left ?? 0} ta buyurtma)`
          : 'Narx: bepul',
        ...(price > 0 ? [`Har buyurtma: ${formatSum(price)}`] : []),
        ...(price > 0 && w.balance_uzs < price
          ? [
              "⚠️ Balans yetarli emas — to'ldirish uchun administrator bilan bog'laning.",
            ]
          : []),
      );
      break;
    case 'cashbox':
      lines.push(
        'Rejim: kassadan yechish (kuniga bir marta, 00:00 da)',
        `Har buyurtma: ${price > 0 ? formatSum(price) : 'bepul'}`,
        ...(w.unsettled_uzs !== undefined && w.unsettled_uzs > 0
          ? [`Hali yechilmagan: ${formatSum(w.unsettled_uzs)}`]
          : []),
        ...(w.debt_limit_uzs !== undefined
          ? [`Qarz chegarasi: ${formatSum(w.debt_limit_uzs)}`]
          : []),
      );
      break;
    case 'legacy':
      lines.push(
        'Holat: hozircha bepul',
        w.legacy_cutoff_at
          ? `${tashkentDate(w.legacy_cutoff_at)} dan pullik bo'ladi (har buyurtma ${formatSum(price)}).`
          : `Tez orada pullik bo'ladi (har buyurtma ${formatSum(price)}).`,
        "Davom ettirish uchun administrator bilan bog'laning.",
      );
      break;
  }
  if (w.effective_mode !== 'off') {
    lines.push(`Bugungi tahlillar: ${w.parses_today} / ${w.parse_limit_today}`);
  }
  return lines.join('\n');
}
