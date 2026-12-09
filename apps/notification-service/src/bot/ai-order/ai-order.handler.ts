import { Injectable } from '@nestjs/common';
import { AI_BOT_IMAGE_MAX_BYTES, AI_TEXT_MAX_CHARS, Roles } from '@app/common';
import type { TelegramBotAction } from '../../entities/telegram-bot-action.entity';
import { pickPhotoSize } from '../bot-media';
import type {
  BotActionHandler,
  BotContext,
  BotMessageHandler,
} from '../handlers/bot-context';
import type { TelegramMessage } from '../telegram.types';
import {
  AI_EXPIRED_TEXT,
  AI_HINT_TEXT,
  AI_ORDER_ACTIONS,
  AiOrderService,
  fixModeOf,
  looksLikeOrder,
} from './ai-order.service';

export { AI_HINT_TEXT, looksLikeOrder };

/** AI orqali buyurtma — market va market operatori (shaxsiy chatda). */
export const AI_ORDER_ROLES: readonly string[] = [
  Roles.MARKET,
  Roles.MARKET_OPERATOR,
];
/** WHMAIqyo: gateway ai-parse bilan bir xil turlar (JPEG/PNG/WebP). */
const AI_IMAGE_MIME = ['image/jpeg', 'image/png', 'image/webp'];

export const AI_MEDIA_TEXT =
  '📷 Rasmni SURAT sifatida yuboring — JPG/PNG/WebP, 2MB gacha. HEIC, katta fayl va boshqa formatlar qabul qilinmaydi (AI chaqirilmadi).';
export const AI_TEXT_TOO_LONG_TEXT = `✂️ Matn juda uzun (${AI_TEXT_MAX_CHARS} belgigacha) — qismlarga bo‘lib yuboring.`;

/** Boshqa chatdan forward qilingan xabar (yangi va eski Bot API maydonlari). */
export const isForwarded = (message?: TelegramMessage | null): boolean =>
  Boolean(
    message &&
    (message.forward_origin ||
      message.forward_date ||
      message.forward_from ||
      message.forward_from_chat ||
      message.forward_sender_name),
  );

/**
 * Market menyusi va Telegram ulangandan keyingi ko'rsatma (ega 2026-11-27: bot
 * orqali buyurtma imkoniyati hech qayerda aytilmagan, topilmagan edi).
 */
export const MARKET_AI_ORDER_HINT =
  "📝 <b>Yangi buyurtma:</b> mijoz ismi, telefoni, manzili, mahsulot va narxini yuboring — bitta xabarda, ketma-ket bir nechta xabarda yoki boshqa chatdan forward qilib (bir nechta buyurtma ham bo'ladi), yoki rasmini tashlang — AI buyurtmani tayyorlab, tasdiqlashga ko'rsatadi.";

/**
 * Telegram'i XODIM (market emas) akkauntiga ulangan odam buyurtma matni yoki
 * rasmini yubordi. Ilgari «Tushunarsiz buyruq … /status» chiqardi — `/status`
 * esa faqat market buyrug'i.
 */
export const STAFF_AI_ORDER_TEXT =
  "🛍️ Bot orqali buyurtmani faqat <b>market</b> yoki <b>market operatori</b> yaratadi. Bu Telegram xodim akkauntiga ulangan.\n\nMarket uchun: panelga market akkaunti bilan kiring → Profil → «Telegram'ni ulash».";

/** Kuryerning o'z oqimi bor (isbot rasmlari) — unga buyurtma ko'rsatmasi berilmaydi. */
const isStaffActor = (role: string) =>
  !AI_ORDER_ROLES.includes(role) && role !== Roles.COURIER;

/**
 * (e7KhaeOO) Market / operator shaxsiy chatda buyruq emas MATN yoki RASM
 * tashlaydi → AI preview. Buyruq reyestri yalang'och qoladi (BeePost
 * qarori). Bog'lanmagan chat va boshqa rollar — bu handlerga tushmaydi
 * (fail-closed). Ketma-ketlik — ChatSequencer (chat bo'yicha, DB qulfi,
 * ko'pi bilan `CHAT_QUEUE_MAX` navbat): draftlar ustma-ust yozilmaydi.
 */
@Injectable()
export class AiOrderHandler implements BotMessageHandler {
  constructor(private readonly ai: AiOrderService) {}

  private async marketActor(ctx: BotContext) {
    if (!ctx.isPrivate) return null;
    const actor = await ctx.actor();
    return actor && AI_ORDER_ROLES.includes(actor.role) ? actor : null;
  }

  async handle(ctx: BotContext): Promise<boolean> {
    const text = ctx.text;
    if (!text || text.startsWith('/')) return false;
    const actor = await this.marketActor(ctx);
    if (!actor) return false;
    // «🔎 Qidirish» dan keyin kutilgan matn (mahsulot nomi) — AI emas.
    if (await this.ai.handleInput(ctx, actor.user_id, text)) return true;
    if (text.length > AI_TEXT_MAX_CHARS) {
      await ctx.reply(AI_TEXT_TOO_LONG_TEXT);
      return true;
    }
    // Telefonsiz qism (forward qilingan buyurtmaning ism / manzil xabari,
    // bo'lib yuborilgan buyurtma) — yig'ishga jim qo'shiladi; yig'ilganda
    // ham telefon bo'lmasa ko'rsatma. Yig'ish o'chiq — avvalgidek darhol.
    const strong = looksLikeOrder(text);
    if (!strong && !this.ai.collectMs) {
      await ctx.reply(AI_HINT_TEXT);
      return true;
    }
    await this.ai.start(ctx, actor.user_id, { text }, actor.role, {
      strong: strong || isForwarded(ctx.update.message),
    });
    return true;
  }

  /**
   * Rasm: limit (AI_BOT_IMAGE_MAX_BYTES = 2MB — reliz-9 gacha ham shu)
   * ostidagi eng katta o'lcham; hujjat — faqat JPG/PNG/WebP ≤2MB. Gateway
   * xom rasmni 4 MB gacha qabul qiladi va o'zi kichraytiradi. Albom (bir
   * nechta rasm) va rasm + keyingi matn — yig'ish oynasida bitta qoralamaga
   * (ko'pi bilan `AI_COLLECT_MAX_FILES`); gateway chegarasi (20) ham amal qiladi.
   * HEIC / katta / boshqa format → yo'naltiruvchi matn, AI CHAQIRILMAYDI.
   */
  async handleMedia(ctx: BotContext): Promise<boolean> {
    const message = ctx.update.message;
    if (!message?.photo?.length && !message?.document) return false;
    const actor = await this.marketActor(ctx);
    if (!actor) {
      // Xodim buyurtma rasmini tashladi — jim qolmasin, kim yarata olishini aytamiz.
      const other = ctx.isPrivate ? await ctx.actor() : null;
      if (!other || !isStaffActor(other.role)) return false;
      await ctx.reply(STAFF_AI_ORDER_TEXT, { parse_mode: 'HTML' });
      return true;
    }
    const caption = (message.caption ?? '').trim().slice(0, AI_TEXT_MAX_CHARS);
    if (message.photo?.length) {
      const size = pickPhotoSize(message.photo, AI_BOT_IMAGE_MAX_BYTES);
      if (!size) {
        await ctx.reply(AI_MEDIA_TEXT);
        return true;
      }
      await this.ai.start(
        ctx,
        actor.user_id,
        {
          ...(caption ? { text: caption } : {}),
          files: [{ file_id: size.file_id, mime: 'image/jpeg' }],
        },
        actor.role,
      );
      return true;
    }
    const document = message.document!;
    const mime = String(document.mime_type ?? '').toLowerCase();
    if (
      !AI_IMAGE_MIME.includes(mime) ||
      (document.file_size ?? 0) > AI_BOT_IMAGE_MAX_BYTES
    ) {
      await ctx.reply(AI_MEDIA_TEXT);
      return true;
    }
    await this.ai.start(
      ctx,
      actor.user_id,
      {
        ...(caption ? { text: caption } : {}),
        files: [{ file_id: document.file_id, mime }],
      },
      actor.role,
    );
    return true;
  }
}

/**
 * Preview tugmalari: ✅ Yaratish / ✏️ Tuzatish / ❌ Bekor / 🔁 Qayta urinish;
 * AI ack: «Baribir yaratamanmi?» — ✅ Ha, yaratish / ↩️ Yo‘q, orqaga.
 */
@Injectable()
export class AiOrderActions {
  readonly handlers: BotActionHandler[];

  constructor(private readonly ai: AiOrderService) {
    const draftOf = (action: TelegramBotAction) => {
      const id = action.payload?.draft_id;
      return typeof id === 'string' ? id : '';
    };
    const privateOnly =
      (fn: (ctx: BotContext, draftId: string) => Promise<void>) =>
      async (ctx: BotContext, action: TelegramBotAction) => {
        if (!ctx.isPrivate) return;
        await fn(ctx, draftOf(action));
      };
    const withPayload =
      (
        fn: (
          ctx: BotContext,
          draftId: string,
          payload: Record<string, unknown>,
        ) => Promise<void>,
      ) =>
      async (ctx: BotContext, action: TelegramBotAction) => {
        if (!ctx.isPrivate) return;
        await fn(ctx, draftOf(action), action.payload ?? {});
      };
    this.handlers = [
      {
        action: AI_ORDER_ACTIONS.confirm,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.confirm(ctx, id)),
      },
      {
        action: AI_ORDER_ACTIONS.ack,
        expiredText: AI_EXPIRED_TEXT,
        // (AI ack B3) `acks` — oynada ko'rsatilgan buyurtmalar va kodlar.
        handle: async (ctx: BotContext, action: TelegramBotAction) => {
          if (!ctx.isPrivate) return;
          await this.ai.confirmAcked(
            ctx,
            draftOf(action),
            action.payload?.acks,
          );
        },
      },
      {
        action: AI_ORDER_ACTIONS.back,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.backFromAck(ctx, id)),
      },
      {
        action: AI_ORDER_ACTIONS.fix,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.editMenu(ctx, id)),
      },
      // «🛠» usta: keyingi buyurtmaga o'tish / ustadan chiqib tanlash.
      // Usta davomidagi tugmalar payload'ida `w: 1` (`fixModeOf`).
      {
        action: AI_ORDER_ACTIONS.fixNext,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.skipFix(ctx, id, p.o)),
      },
      {
        action: AI_ORDER_ACTIONS.fixAll,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.editChooser(ctx, id)),
      },
      {
        action: AI_ORDER_ACTIONS.cancel,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.close(ctx, id)),
      },
      // Kartalar guruhi xulosasi (id — guruh boshidagi karta).
      {
        action: AI_ORDER_ACTIONS.confirmAll,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.confirmAll(ctx, id)),
      },
      {
        action: AI_ORDER_ACTIONS.cancelAll,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.cancelAll(ctx, id)),
      },
      // Tuzatish: payload — buyurtma indeksi, maydon kaliti, item / ro'yxat o'rni.
      {
        action: AI_ORDER_ACTIONS.edit,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.editOrder(ctx, id, p.o)),
      },
      {
        action: AI_ORDER_ACTIONS.field,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.editField(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.district,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.openDistrict(ctx, id, p.o)),
      },
      {
        action: AI_ORDER_ACTIONS.districtPick,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.pickDistrict(ctx, id, p)),
      },
      // Kichik narx tasdig'i: payload — `{o, p, w?}`.
      {
        action: AI_ORDER_ACTIONS.priceOk,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.confirmPrice(ctx, id, p)),
      },
      // Yozilgan tuman nomi bo'yicha nomzodlar: payload — `{o, k, did, w?}`.
      {
        action: AI_ORDER_ACTIONS.placePick,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.pickPlace(ctx, id, p)),
      },
      // «🎧 Operator» (faqat market): payload — `{k, oid}` / `{k: -1}`.
      {
        action: AI_ORDER_ACTIONS.operator,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.openOperators(ctx, id)),
      },
      {
        action: AI_ORDER_ACTIONS.operatorPick,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.pickOperator(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.retry,
        expiredText: AI_EXPIRED_TEXT,
        handle: privateOnly((ctx, id) => this.ai.retry(ctx, id)),
      },
      // Katalogda topilmagan mahsulot: payload — faqat indekslar (o, i, s, k).
      {
        action: AI_ORDER_ACTIONS.item,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) =>
          this.ai.openItem(ctx, id, p.o, p.i),
        ),
      },
      {
        action: AI_ORDER_ACTIONS.pick,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.pickProduct(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.find,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) =>
          this.ai.startSearch(ctx, id, p.o, p.i, fixModeOf(p)),
        ),
      },
      {
        action: AI_ORDER_ACTIONS.keep,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) =>
          this.ai.keepName(ctx, id, p.o, p.i),
        ),
      },
      // Botda kabinetsiz tuzatish: yetkazish turi, viloyat, mahsulot qatorlari,
      // qidiruv / katalog sahifalari (payload — faqat indekslar va id'lar).
      {
        action: AI_ORDER_ACTIONS.deliver,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) =>
          this.ai.toggleDeliver(ctx, id, p.o),
        ),
      },
      {
        action: AI_ORDER_ACTIONS.region,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) =>
          this.ai.openRegions(ctx, id, p.o, fixModeOf(p)),
        ),
      },
      {
        action: AI_ORDER_ACTIONS.regionPick,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.pickRegion(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.itemMenu,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.openItemMenu(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.qty,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.changeQty(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.removeItem,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.removeItem(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.addItem,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.addItem(ctx, id, p.o)),
      },
      {
        action: AI_ORDER_ACTIONS.page,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) => this.ai.pageProducts(ctx, id, p)),
      },
      {
        action: AI_ORDER_ACTIONS.catalog,
        expiredText: AI_EXPIRED_TEXT,
        handle: withPayload((ctx, id, p) =>
          this.ai.browseCatalog(ctx, id, p.o, p.i, fixModeOf(p)),
        ),
      },
    ];
  }
}
