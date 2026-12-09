import { Injectable, Logger } from '@nestjs/common';
import { formatOrderNumber } from '@app/common';
import type { TelegramBotAction } from '../../entities/telegram-bot-action.entity';
import { BotGatewayClient, rethrowPasswordChange } from '../bot-gateway.client';
import { BotTransportService } from '../bot-transport.service';
import type { BotActionHandler, BotContext } from '../handlers/bot-context';
import { GROUP_CONFIRM_ACTIONS } from './group-card';
import { OrderCardSyncService } from './order-card-sync.service';

export const GROUP_CONFIRM_ONLY_MARKET_TEXT =
  '🔒 Buyurtmani faqat botga ulangan shu market egasi yoki operatori tasdiqlay oladi.';
export const GROUP_CONFIRM_DONE_TEXT =
  'ℹ️ Bu buyurtma allaqachon tasdiqlangan — Elchi qabulida.';
export const GROUP_CONFIRM_MISSING_TEXT =
  'ℹ️ Buyurtma topilmadi: bekor qilingan yoki boshqa marketniki.';
export const GROUP_CONFIRM_FAILED_TEXT =
  "❌ Bajarilmadi (aloqa xatosi) — qayta urinib ko'ring.";

const MARKET_ROLES = new Set(['market', 'market_operator']);

const str = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

interface ConfirmResultRow {
  order_id?: unknown;
  ok?: unknown;
  code?: unknown;
}

const firstResult = (body: unknown): ConfirmResultRow | null => {
  const data = (body as { data?: { results?: unknown } } | null)?.data;
  const rows = Array.isArray(data?.results) ? data.results : [];
  return (rows[0] as ConfirmResultRow | undefined) ?? null;
};

/**
 * Ega 2026-12-09 (BeePost kabi): bot buyurtmasi market guruhida
 * tasdiqlanguncha `created` — Elchi xodimlari ko'rmaydi. Guruh kartasidagi
 * «✅ Tasdiqlash» / «❌ Bekor qilish» ni faqat botga ulangan SHU market egasi
 * yoki operatori bosa oladi (ega tanlovi): bosgan odamning o'z JWT'si bilan
 * `POST /orders/market-confirm` — market doirasi va holat sharti serverda
 * (guruh va kabinet bir vaqtda bossa ham faqat bittasi o'tadi).
 * Tasdiqlangach karta holat hodisasi orqali yangilanadi (bu yerda ham darhol
 * qayta sinxron); bekor qilinganda buyurtma o'chiriladi — karta shu yerda
 * «bekor qilindi» ga aylanadi.
 */
@Injectable()
export class GroupConfirmActions {
  private readonly logger = new Logger(GroupConfirmActions.name);
  readonly handlers: BotActionHandler[];

  constructor(
    private readonly gateway: BotGatewayClient,
    private readonly transport: BotTransportService,
    private readonly cards: OrderCardSyncService,
  ) {
    this.handlers = [
      {
        action: GROUP_CONFIRM_ACTIONS.confirm,
        expiredText:
          '⌛ Tugma eskirgan — buyurtmani kabinetda («Tasdiqlanmagan») tasdiqlang.',
        handle: (ctx, action) => this.decide(ctx, action, 'confirm'),
      },
      {
        action: GROUP_CONFIRM_ACTIONS.cancel,
        expiredText:
          '⌛ Tugma eskirgan — buyurtmani kabinetda («Tasdiqlanmagan») bekor qiling.',
        handle: (ctx, action) => this.decide(ctx, action, 'cancel'),
      },
    ];
  }

  private async decide(
    ctx: BotContext,
    action: TelegramBotAction,
    decision: 'confirm' | 'cancel',
  ): Promise<void> {
    const orderId = str(action.order_id) || str(action.payload?.order_id);
    if (!/^\d{1,19}$/.test(orderId) || !ctx.fromId) return;
    const actor = await ctx.actor();
    if (!actor || !MARKET_ROLES.has(String(actor.role))) {
      await ctx.reply(GROUP_CONFIRM_ONLY_MARKET_TEXT);
      return;
    }
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        ctx.fromId,
        'POST',
        '/orders/market-confirm',
        { order_ids: [orderId], decision },
        { timeoutMs: 30_000 },
      );
    } catch (error) {
      rethrowPasswordChange(error);
      this.logger.warn(
        `guruh tasdig'i #${orderId} (${decision}): ${error instanceof Error ? error.message : 'error'}`,
      );
      await ctx.reply(GROUP_CONFIRM_FAILED_TEXT);
      return;
    }
    if (res.status === 403) {
      await ctx.reply(GROUP_CONFIRM_ONLY_MARKET_TEXT);
      return;
    }
    const row =
      res.status >= 200 && res.status < 300 ? firstResult(res.body) : null;
    if (!row) {
      await ctx.reply(GROUP_CONFIRM_FAILED_TEXT);
      return;
    }
    if (row.ok === true) {
      if (decision === 'confirm') {
        await this.resync(orderId);
      } else {
        await this.markCancelled(ctx, orderId);
      }
      return;
    }
    if (str(row.code) === 'not_pending') {
      // Allaqachon tasdiqlangan (kabinetda yoki boshqa odam) — karta yangilanadi.
      await this.resync(orderId);
      await ctx.reply(GROUP_CONFIRM_DONE_TEXT);
      return;
    }
    await ctx.reply(GROUP_CONFIRM_MISSING_TEXT);
  }

  private async resync(orderId: string): Promise<void> {
    await this.cards
      .resync(orderId)
      .catch((error: unknown) =>
        this.logger.warn(
          `karta #${orderId} qayta sinxronlanmadi: ${error instanceof Error ? error.message : 'error'}`,
        ),
      );
  }

  /** Bekor qilingan (o'chirilgan) buyurtma kartasi — tugmasiz yakuniy matn. */
  private async markCancelled(ctx: BotContext, orderId: string): Promise<void> {
    const messageId = ctx.update.callback_query?.message?.message_id;
    if (!messageId) return;
    const number = formatOrderNumber(orderId) ?? `#${orderId}`;
    await this.transport.editMessage(ctx.chatId, String(messageId), {
      text: `❌ <b>Buyurtma ${number}</b> — market bekor qildi, Elchiga yuborilmadi.`,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] },
    });
  }
}
