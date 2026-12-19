import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { ActivityLogService, Roles } from '@app/common';
import { BotActionsService } from './bot-actions.service';
import {
  BOT_PASSWORD_CHANGE_TEXT,
  BotPasswordChangeRequiredError,
} from './bot-gateway.client';
import {
  BotActorService,
  BotIdentityUnavailableError,
  type BotActor,
} from './bot-actor.service';
import { resolveBotConfig } from './bot-config';
import { checkIncomingMedia } from './bot-media';
import { botUpdatesTotal } from './bot-metrics';
import { BotOutboxService } from './bot-outbox.service';
import { BotRateLimiterService } from './bot-rate-limiter.service';
import { BotSessionService, type BotSession } from './bot-session.service';
import { BotTransportService } from './bot-transport.service';
import { ChatSequencer } from './chat-sequencer';
import {
  BOT_ACTION_HANDLERS,
  type BotActionHandler,
  type BotContext,
  type BotMessageHandler,
} from './handlers/bot-context';
import { CommandGateHandler } from './handlers/command-gate.handler';
import {
  AiOrderHandler,
  STAFF_AI_ORDER_TEXT,
  looksLikeOrder,
} from './ai-order/ai-order.handler';
import { hasPhoneNumber } from './ai-order/ai-order.service';
import {
  CashierHandler,
  isCashierActor,
  isCashierOffActor,
} from './cashier/cashier.handler';
import {
  CASHIER_NOT_CASH_TEXT,
  CASHIER_NOT_ENABLED_TEXT,
} from './cashier/cashier.service';
import { CourierHandler } from './courier/courier.handler';
import { GroupHandler } from './handlers/group.handler';
import {
  MarketHandler,
  STAFF_UNKNOWN_COMMAND_TEXT,
  UNKNOWN_COMMAND_TEXT,
} from './handlers/market.handler';
import { MembershipHandler } from './handlers/membership.handler';
import { StartHandler } from './handlers/start.handler';
import type { TelegramUpdate } from './telegram.types';

/**
 * Tugma qatori yo'q: odatda muddati o'tib tozalangan (prune, >48 soat) eski
 * karta — Cp2v3ZJ7 TC12: "eskirgan" deb ANIQ aytiladi.
 */
export const ACTION_UNKNOWN_TEXT =
  '⌛ Bu tugma eskirgan — endi ishlamaydi. Menyuni qayta oching: /start';
export const ACTION_EXPIRED_TEXT =
  "⌛ Bu ro'yxat eskirgan — menyuni qayta oching: /start";
export const ACTION_CONSUMED_TEXT = '✔️ Bu amal allaqachon bajarilgan.';
export const ACTION_FOREIGN_TEXT = '🔒 Bu tugma siz uchun emas.';
/** (BOT-3d) Update ikki marta xato berdi — odam jim qolmasin. */
export const BOT_ERROR_TEXT =
  "⚠️ Xatolik yuz berdi — birozdan so'ng qayta urinib ko'ring.";
/** (BOT-3d) identity-service javob bermadi (odam bog'lanmagan EMAS). */
export const BOT_IDENTITY_UNAVAILABLE_TEXT =
  "⚠️ Tizim vaqtincha ishlamayapti — birozdan so'ng qayta urinib ko'ring.";
export const CHAT_QUEUE_FULL_TEXT =
  '⏳ Juda ko‘p xabar navbatda — oldingilari tugashini kuting.';

/**
 * Ulangan odamning tushunarsiz matni. Market — `/status` ko'rsatmasi (oddiy
 * matni AI'ga ketadi, bu yerga faqat noma'lum `/buyruq` tushadi). Xodim
 * buyurtmaga o'xshash matn yozsa — kim yarata olishi (ega 2026-11-27: admin
 * sinab «Tushunarsiz buyruq» olgan); kuryer va qolgani — umumiy menyu.
 *
 * `cashier` (admin / superadmin): `off` — kassir yordamchisi yoqilmagan,
 * sababi aytiladi (2026-12-19 prod: admin nima yozsa ham «Tushunarsiz
 * buyruq» olgan); `on` — yoqilgan, lekin matn pulga aloqasiz. Telefonli matn
 * — buyurtma; faqat katta summa («2 000 000 berdim») buyurtma EMAS.
 */
export function unknownTextReply(
  role: string,
  text: string,
  cashier?: 'on' | 'off',
): string {
  if (role === Roles.MARKET || role === Roles.MARKET_OPERATOR) {
    return UNKNOWN_COMMAND_TEXT;
  }
  if (cashier && !text.startsWith('/') && !hasPhoneNumber(text)) {
    return cashier === 'on' ? CASHIER_NOT_CASH_TEXT : CASHIER_NOT_ENABLED_TEXT;
  }
  if (role !== Roles.COURIER && !text.startsWith('/') && looksLikeOrder(text)) {
    return STAFF_AI_ORDER_TEXT;
  }
  return STAFF_UNKNOWN_COMMAND_TEXT;
}

const chatIdIsPrivate = (update: TelegramUpdate) =>
  (update.message?.chat?.type ?? update.callback_query?.message?.chat?.type) ===
  'private';

/** Shutdown'da navbatdagi ishlar shuncha kutiladi (docker stop 10 s dan kam). */
const DRAIN_TIMEOUT_MS = 8_000;

/**
 * (ZlpXb4Wh #4) Yagona kirish: update → handler. Ikkala transport (webhook
 * RMQ hodisasi va polling zaxirasi) shu yerga keladi:
 *  1. `botSlug` noto'g'ri → jim tashlanadi (log + 0 chiquvchi chaqiruv);
 *  2. `my_chat_member` → kanal holati;
 *  3. kiruvchi cheklov — chat bo'yicha 20/daqiqa, oshgani JIM tashlanadi;
 *  4. chat bo'yicha ketma-ket navbat (replikalararo qulf bilan);
 *  5. callback → `a:<id>` (holat DB'dan) / matn → handlerlar zanjiri.
 * Ishlov xatosi bir marta qayta urinadi, ikkinchisida tashlanadi (poison
 * update cheksiz aylanmaydi).
 */
@Injectable()
export class BotRouterService implements OnModuleDestroy {
  private readonly logger = new Logger(BotRouterService.name);
  readonly slug: string;
  private readonly sequencer: ChatSequencer;
  private readonly messageHandlers: BotMessageHandler[];
  private readonly actionHandlers = new Map<string, BotActionHandler>();

  constructor(
    config: ConfigService,
    private readonly limiter: BotRateLimiterService,
    private readonly sessions: BotSessionService,
    private readonly actions: BotActionsService,
    private readonly actors: BotActorService,
    private readonly outbox: BotOutboxService,
    private readonly transport: BotTransportService,
    private readonly activityLog: ActivityLogService,
    private readonly membership: MembershipHandler,
    start: StartHandler,
    private readonly group: GroupHandler,
    market: MarketHandler,
    gate: CommandGateHandler,
    private readonly courier: CourierHandler,
    @Optional() dataSource?: DataSource,
    @Optional()
    @Inject(BOT_ACTION_HANDLERS)
    actionHandlers?: BotActionHandler[],
    // (e7KhaeOO) market/operator matni yoki rasmi → AI preview. Ixtiyoriy:
    // eski spec'lar routerni usiz quradi.
    @Optional() private readonly aiOrder?: AiOrderHandler,
    // Bot kassir yordamchisi (yoqilgan admin): matn / chek → kassa amali.
    // AI-buyurtmadan OLDIN — aks holda adminning rasmi «faqat market» ga tushardi.
    @Optional() private readonly cashier?: CashierHandler,
  ) {
    this.slug = resolveBotConfig((key) => config.get(key)).slug;
    this.sequencer = new ChatSequencer(dataSource ?? null);
    // Tartib muhim: umumiy (start/link/id) → guruh → rol darvozasi
    // (3ZfiXuaW) → rol buyruqlari.
    this.messageHandlers = [
      start,
      group,
      gate,
      market,
      courier,
      ...(cashier ? [cashier] : []),
      ...(aiOrder ? [aiOrder] : []),
    ];
    for (const handler of actionHandlers ?? []) {
      this.actionHandlers.set(handler.action, handler);
    }
  }

  async onModuleDestroy(): Promise<void> {
    const drained = await this.sequencer.drain(DRAIN_TIMEOUT_MS);
    if (!drained) {
      this.logger.warn(
        `Bot shutdown: ${this.sequencer.size} ta chat navbati ${DRAIN_TIMEOUT_MS} ms ichida tugamadi`,
      );
    }
  }

  /**
   * Kirish nuqtasi. Hech qachon throw qilmaydi. Natija — kuzatuv/test uchun.
   */
  async dispatch(
    slug: string,
    update: TelegramUpdate,
  ): Promise<'ignored' | 'dropped' | 'done' | 'failed'> {
    if (String(slug ?? '').toLowerCase() !== this.slug) {
      botUpdatesTotal.inc({ bot: this.slug, type: 'dropped_slug' });
      this.logger.warn(
        `Telegram update noto'g'ri botSlug bilan keldi — jim tashlandi`,
      );
      return 'ignored';
    }
    if (!update || typeof update !== 'object') return 'ignored';

    if (update.my_chat_member) {
      botUpdatesTotal.inc({ bot: this.slug, type: 'my_chat_member' });
      try {
        await this.membership.handle(this.slug, update.my_chat_member);
        return 'done';
      } catch (error) {
        this.logger.error(`my_chat_member: ${this.transport.describe(error)}`);
        return 'failed';
      }
    }

    // (2026-12-17) Tahrirlangan xabar — faqat shaxsiy chatda, faqat kassir
    // yordamchisi javob beradi («karta eski matn bo'yicha»). Guruhlardagi
    // tahrirlar limit va navbatga tushmasdan jim tashlanadi.
    if (update.edited_message) {
      const edited = update.edited_message;
      if (edited.chat?.type !== 'private' || !this.cashier) return 'ignored';
      const editedChatId = String(edited.chat.id);
      const allowed = await this.limiter.inbound(editedChatId, true);
      if (!allowed.allowed) {
        botUpdatesTotal.inc({ bot: this.slug, type: 'dropped_rate' });
        return 'dropped';
      }
      botUpdatesTotal.inc({ bot: this.slug, type: 'edited_message' });
      return this.sequencer.run(editedChatId, async () => {
        try {
          await this.cashier!.handleEdited(
            this.buildContext(update, editedChatId),
          );
        } catch (error) {
          this.logger.warn(`edited_message: ${this.transport.describe(error)}`);
        }
      });
    }

    const chatId = chatIdOf(update);
    if (!chatId) return 'ignored';
    const type = update.callback_query ? 'callback_query' : 'message';

    const decision = await this.limiter.inbound(
      chatId,
      chatIdIsPrivate(update),
    );
    if (!decision.allowed) {
      // Javob YUBORILMAYDI — aks holda limitning o'zi amplifikator bo'ladi.
      botUpdatesTotal.inc({ bot: this.slug, type: 'dropped_rate' });
      return 'dropped';
    }
    botUpdatesTotal.inc({ bot: this.slug, type });

    const result = await this.sequencer.run(chatId, () =>
      this.processWithRetry(update, chatId),
    );
    if (result === 'dropped') {
      botUpdatesTotal.inc({ bot: this.slug, type: 'dropped_queue' });
      // (e7KhaeOO / BeePost MAX_QUEUE) shaxsiy chatga bitta tushuntirish —
      // navbatdan tashqari, to'g'ridan-to'g'ri outbox orqali.
      if (chatIdIsPrivate(update)) {
        await this.outbox
          .send({
            chatId,
            text: CHAT_QUEUE_FULL_TEXT,
            source: 'bot.queue_full',
          })
          .catch(() => undefined);
      }
    }
    return result;
  }

  private async processWithRetry(
    update: TelegramUpdate,
    chatId: string,
  ): Promise<void> {
    try {
      await this.process(update, chatId);
      return;
    } catch (error) {
      this.logger.warn(
        `Update ${update.update_id} xato, bir marta qayta urinish: ${this.transport.describe(error)}`,
      );
    }
    try {
      await this.process(update, chatId);
    } catch (error) {
      this.logger.error(
        `Update ${update.update_id} ikki marta xato — tashlandi: ${this.transport.describe(error)}`,
      );
      // (BOT-3d) Oxirgi xato — shaxsiy chatda odam jim qolmasin. Guruhga yo'q
      // (spam / ichki xato matni ko'rinmasin).
      if (chatIdIsPrivate(update)) {
        await this.outbox
          .send({ chatId, text: BOT_ERROR_TEXT, source: 'bot.error' })
          .catch(() => undefined);
      }
    }
  }

  private async process(update: TelegramUpdate, chatId: string): Promise<void> {
    const ctx = this.buildContext(update, chatId);
    try {
      await this.handleUpdate(ctx, update);
    } catch (error) {
      // (BOT-2 #2d) Qayta urinish befoyda — aniq ko'rsatma bilan javob.
      if (error instanceof BotPasswordChangeRequiredError) {
        await ctx.reply(BOT_PASSWORD_CHANGE_TEXT);
        return;
      }
      // (BOT-3d) identity ishlamayapti — «avval ulang» EMAS; qayta urinilmaydi.
      if (error instanceof BotIdentityUnavailableError) {
        if (ctx.isPrivate) await ctx.reply(BOT_IDENTITY_UNAVAILABLE_TEXT);
        return;
      }
      throw error;
    }
  }

  private async handleUpdate(
    ctx: BotContext,
    update: TelegramUpdate,
  ): Promise<void> {
    if (update.callback_query) {
      await this.handleCallback(ctx, update);
      return;
    }
    const message = update.message;
    if (!message) return;

    // (GL2GgtEc #4) media: 20MB dan katta / HEIC — aniq yo'naltiruv matni.
    // (z2FRwu2c) isbot rejimida — kuryer isboti sifatida qabul qilinadi.
    if (message.photo || message.document || message.video) {
      if (await this.courier.handleMedia(ctx)) return;
      // Yoqilgan admin cheki → kassir yordamchisi (5 MB, JPG/PNG/WebP).
      if (this.cashier && (await this.cashier.handleMedia(ctx))) return;
      // (e7KhaeOO) market/operator rasmi → AI (2MB, JPG/PNG/WebP; boshqasi — yo'naltiruv).
      if (this.aiOrder && (await this.aiOrder.handleMedia(ctx))) return;
      const media = checkIncomingMedia(message);
      if (!media.ok && media.reply) await ctx.reply(media.reply);
      return;
    }
    // (2026-12-18) Ovozli xabar — faqat yoqilgan kassir (matnga aylantiriladi);
    // yoqilmagan adminga sababi aytiladi, boshqalarga avvalgidek jim.
    if (message.voice || message.audio) {
      if (this.cashier) await this.cashier.handleVoice(ctx);
      return;
    }
    // (BOT-3 #6) guruh supergroup'ga aylandi — ulanish yangi id'ga ko'chadi.
    if (!ctx.isPrivate && message.migrate_to_chat_id) {
      await this.membership.migrate(
        ctx.chatId,
        String(message.migrate_to_chat_id),
      );
      return;
    }
    // (ysBqD9Nx) guruhga yangi a'zo — market ogohlantiriladi (servis xabari).
    if (!ctx.isPrivate && message.new_chat_members?.length) {
      await this.group.onNewMembers(ctx, message.new_chat_members);
      return;
    }
    if (!ctx.text) return;

    for (const handler of this.messageHandlers) {
      if (await handler.handle(ctx)) return;
    }
    // (3ZfiXuaW #1) FAIL-CLOSED: bog'lanmagan chatga faqat /start (ulash
    // ko'rsatmasi) javob beradi — tushunarsiz matnga jim.
    const actor = ctx.isPrivate ? await ctx.actor() : null;
    if (actor) {
      const cashier = !this.cashier
        ? undefined
        : isCashierActor(actor)
          ? 'on'
          : isCashierOffActor(actor)
            ? 'off'
            : undefined;
      await ctx.reply(unknownTextReply(actor.role, ctx.text, cashier), {
        parse_mode: 'HTML',
      });
    }
  }

  /**
   * `a:<action_id>`: spinner darhol o'chiriladi (15 s chegarasi), holat
   * DB'dan; aktor `callback_query.from.id` bo'yicha (chat bo'yicha EMAS).
   */
  private async handleCallback(
    ctx: BotContext,
    update: TelegramUpdate,
  ): Promise<void> {
    const callback = update.callback_query!;
    const lookup = await this.actions.lookup(callback.data);
    if (lookup.status !== 'ok') {
      const handler =
        lookup.status === 'unknown'
          ? undefined
          : this.actionHandlers.get(lookup.action.action);
      const text =
        lookup.status === 'consumed'
          ? ACTION_CONSUMED_TEXT
          : lookup.status === 'expired'
            ? (handler?.expiredText ?? ACTION_EXPIRED_TEXT)
            : ACTION_UNKNOWN_TEXT;
      await this.transport.answerCallbackQuery(callback.id, text);
      return;
    }
    const action = lookup.action;
    const handler = this.actionHandlers.get(action.action);
    if (action.actor_user_id) {
      // (BOT-3d) identity uzilsa — tugma aylanib qolmasin (guruhda ham javob).
      const actor = await ctx.actor().catch(async (error: unknown) => {
        if (error instanceof BotIdentityUnavailableError) {
          await this.transport.answerCallbackQuery(
            callback.id,
            BOT_IDENTITY_UNAVAILABLE_TEXT,
          );
        }
        throw error;
      });
      if (!actor || actor.user_id !== String(action.actor_user_id)) {
        await this.transport.answerCallbackQuery(
          callback.id,
          handler?.foreignText ?? ACTION_FOREIGN_TEXT,
        );
        return;
      }
    }
    if (!handler) {
      await this.transport.answerCallbackQuery(
        callback.id,
        ACTION_UNKNOWN_TEXT,
      );
      return;
    }
    if (action.one_shot && !(await this.actions.consume(action.action_id))) {
      await this.transport.answerCallbackQuery(
        callback.id,
        ACTION_CONSUMED_TEXT,
      );
      return;
    }
    // (BOT-3d) Spinner DARHOL (15 s chegarasi) — uzoq amal (65 s) ham
    // «query is too old» bermaydi; natija keyin xabar tahriri bilan.
    await (handler.ackText
      ? this.transport.answerCallbackQuery(callback.id, handler.ackText)
      : this.transport.answerCallbackQuery(callback.id));
    await this.activityLog.log({
      entity_type: action.order_id ? 'Order' : 'TelegramChat',
      entity_id: action.order_id ? String(action.order_id) : ctx.chatId,
      action: 'notification.tg_callback',
      user_id: (await ctx.actor())?.user_id ?? null,
      metadata: {
        chat_id: ctx.chatId,
        action: action.action,
        order_id: action.order_id ? String(action.order_id) : null,
      },
    });
    try {
      await handler.handle(ctx, action);
    } catch (error) {
      // (BOT-3d) Amal bajarilmadi — bir martalik tugma qayta ochiladi, faqat
      // takrorlash xavfsiz bo'lsa (deterministik kalit, backend dedupe).
      if (action.one_shot && handler.retrySafe) {
        await this.actions.release(action.action_id).catch(() => undefined);
      }
      throw error;
    }
  }

  private buildContext(update: TelegramUpdate, chatId: string): BotContext {
    const message =
      update.message ?? update.callback_query?.message ?? update.edited_message;
    const from =
      update.message?.from ??
      update.callback_query?.from ??
      update.edited_message?.from;
    const chatType = String(message?.chat?.type ?? 'private');
    let actorPromise: Promise<BotActor | null> | null = null;
    let sessionPromise: Promise<BotSession> | null = null;
    const fromId =
      from?.id === undefined || from?.id === null ? null : String(from.id);
    return {
      slug: this.slug,
      update,
      chatId,
      chatType,
      isPrivate: chatType === 'private',
      fromId,
      text: String(update.message?.text ?? '').trim(),
      actor: () => (actorPromise ??= this.actors.resolve(fromId)),
      session: () => (sessionPromise ??= this.sessions.load(chatId, this.slug)),
      reply: (text, extra) =>
        this.outbox.send({
          chatId,
          text,
          parse_mode: extra?.parse_mode,
          reply_markup: extra?.reply_markup,
          reply_to_message_id: extra?.reply_to_message_id,
          cashierDraftId: extra?.cashier_draft_id ?? null,
          source: 'bot.reply',
        }),
    };
  }
}

/** message.chat.id → callback_query.message.chat.id → callback_query.from.id. */
export function chatIdOf(update: TelegramUpdate): string | null {
  const id =
    update.message?.chat?.id ??
    update.callback_query?.message?.chat?.id ??
    update.callback_query?.from?.id;
  return id === undefined || id === null ? null : String(id);
}
