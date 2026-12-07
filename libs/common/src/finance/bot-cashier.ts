/**
 * Bot kassir yordamchisi (ega 2026-12-07) — admin Telegram botiga «kimga qancha
 * berdim» yozadi yoki chek rasmini tashlaydi → AI taklif → admin tasdiqlaydi →
 * bot MAVJUD kassa endpointini adminning o'z Telegram JWT'si bilan chaqiradi.
 *
 * Yoqish: `identity_schema.admins.bot_cashier_enabled` (faqat SUPERADMIN,
 * faqat admin/superadmin xodimga). Bot tokeni (`identity.auth.telegram_actor`)
 * shu holatni `BOT_CASHIER_CLAIM` claim'ida olib yuradi; gateway pul
 * endpointlarida Telegram tokeni bilan kelgan so'rovni shu claim'siz
 * o'tkazmaydi (`BotCashierGuard`) — bot kodi xato qilsa ham.
 */
import { Roles } from '../enums';

/** Telegram bot JWT claim'i: `true` — kassir yordamchisi yoqilgan. */
export const BOT_CASHIER_CLAIM = 'bot_cashier';

export const BOT_CASHIER_DISABLED_MESSAGE =
  "Telegram kassir yordamchisi sizga yoqilmagan — superadmin «Xodimlar» bo'limida yoqadi";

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
