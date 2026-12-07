import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BOT_CASHIER_CLAIM, BOT_CASHIER_DISABLED_MESSAGE } from '@app/common';

export const BOT_CASHIER_ROUTE_KEY = 'botCashierRoute';

/**
 * (Bot kassir yordamchisi) Kassa pul endpointi: kabinet (veb) tokeniga TA'SIR
 * QILMAYDI; Telegram tokeni (`auth: 'telegram'`) bilan kelgan so'rov faqat
 * admin/superadmin va `bot_cashier` claim'i bilan o'tadi. Bot kodi xato qilsa
 * ham, superadmin yoqmagan odam botdan kassaga pul yoza olmaydi.
 */
export const BotCashierWhenTelegram = () =>
  SetMetadata(BOT_CASHIER_ROUTE_KEY, 'when_telegram');

/**
 * (Bot kassir yordamchisi) Faqat bot uchun endpoint (`/finance/cash-assistant/*`):
 * HAR QANDAY tokendan `auth: 'telegram'` + admin/superadmin + `bot_cashier`
 * claim talab qilinadi — kabinet (veb) tokeni ham 403 (AI xarajati faqat
 * superadmin yoqqan botdan).
 */
export const BotCashierRequired = () =>
  SetMetadata(BOT_CASHIER_ROUTE_KEY, 'required');

const PRIVILEGED_ROLES = new Set(['superadmin', 'admin']);

/**
 * Global APP_GUARD — `JwtAuthGuard` dan KEYIN (`req.user` tayyor). Belgisiz
 * route — tegilmaydi; `when_telegram` — Telegram bo'lmagan token tegilmaydi;
 * `required` — faqat yoqilgan bot tokeni.
 */
@Injectable()
export class BotCashierGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const mode = this.reflector.getAllAndOverride<string | undefined>(
      BOT_CASHIER_ROUTE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!mode) return true;
    const user = context.switchToHttp().getRequest<{
      user?: Record<string, unknown> | null;
    }>()?.user;
    if (mode !== 'required' && user?.auth !== 'telegram') return true;
    if (user?.auth === 'telegram' && isBotCashierToken(user)) return true;
    throw new ForbiddenException({
      statusCode: 403,
      message: BOT_CASHIER_DISABLED_MESSAGE,
    });
  }
}

/** Telegram tokeni: admin/superadmin roli va `bot_cashier: true` claim'i. */
export function isBotCashierToken(
  user: Record<string, unknown> | null | undefined,
): boolean {
  if (!user || user[BOT_CASHIER_CLAIM] !== true) return false;
  const roles = Array.isArray(user.roles) ? user.roles : [];
  return roles.some(
    (role) =>
      typeof role === 'string' && PRIVILEGED_ROLES.has(role.toLowerCase()),
  );
}
