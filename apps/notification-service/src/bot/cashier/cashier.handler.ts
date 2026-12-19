import { Injectable } from '@nestjs/common';
import {
  CASH_INTENT_TEXT_MAX_CHARS,
  Roles,
  SPEECH_AUDIO_MAX_BYTES,
  SPEECH_MAX_SECONDS,
  normalizeSpeechMime,
} from '@app/common';
import type { TelegramBotAction } from '../../entities/telegram-bot-action.entity';
import type { BotActor } from '../bot-actor.service';
import { pickPhotoSize } from '../bot-media';
import { STAFF_AI_ORDER_TEXT } from '../ai-order/ai-order.handler';
import { hasPhoneNumber } from '../ai-order/ai-order.service';
import { splitOperations } from './cashier-text';
import type {
  BotActionHandler,
  BotContext,
  BotMessageHandler,
} from '../handlers/bot-context';
import {
  CASHIER_ACTIONS,
  CASHIER_EXPIRED_TEXT,
  CASHIER_IMAGE_MAX_BYTES,
  CASHIER_NOT_ENABLED_TEXT,
  CashierService,
  looksLikeCash,
} from './cashier.service';

/** Bot kassir yordamchisi — faqat admin / superadmin (superadmin yoqqan bo'lsa). */
export const CASHIER_ROLES: readonly string[] = [Roles.ADMIN, Roles.SUPERADMIN];
/** (ega 2026-12-18) PDF chek ham — gateway 1-sahifasini rasmga aylantiradi. */
const CASHIER_FILE_MIME = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
];

export const CASHIER_MEDIA_TEXT =
  '📷 Chekni SURAT yoki PDF qilib yuboring — JPG/PNG/WebP/PDF, 5 MB gacha.';
/**
 * (2026-12-18 staging sinovi) Turi to'g'ri, lekin 5 MB dan katta — umumiy
 * «JPG/PNG/WebP/PDF, 5 MB gacha» matni sababni aytmasdi.
 */
export const cashierFileTooBigText = (bytes: number): string =>
  `📎 Fayl hajmi ${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB — chek ${Math.round(CASHIER_IMAGE_MAX_BYTES / 1024 / 1024)} MB gacha bo'lishi kerak. Chekni SURAT (skrinshot) qilib yoki kichikroq PDF yuboring.`;
/** (ega 2026-12-18) Ovozli buyruq chegaralari. */
export const CASHIER_VOICE_TOO_LONG_TEXT = `🎙 Ovozli xabar ${SPEECH_MAX_SECONDS} soniyagacha bo'lsin — bitta amalni qisqa ayting (bir nechta amal bo'lsa, har birini alohida yuboring).`;
export const CASHIER_VOICE_TYPE_TEXT =
  '🎙 Bu audio turini o‘qib bo‘lmaydi — Telegram’da mikrofon tugmasini bosib ovozli xabar yuboring yoki matn yozing.';
export const CASHIER_TEXT_TOO_LONG_TEXT = `✂️ Matn juda uzun (${CASH_INTENT_TEXT_MAX_CHARS} belgigacha) — qisqartirib yuboring.`;

/** Yoqilgan kassir: shaxsiy chat, admin/superadmin, `bot_cashier_enabled`. */
export const isCashierActor = (actor: BotActor | null): actor is BotActor =>
  Boolean(
    actor &&
    CASHIER_ROLES.includes(actor.role) &&
    actor.bot_cashier_enabled === true,
  );

/**
 * Admin / superadmin, lekin kassir yordamchisi yoqilmagan. (2026-12-19, prod
 * shikoyati) Bunday adminning pul xabariga bot «Tushunarsiz buyruq» derdi,
 * ovoziga esa jim edi — sababi aytilmagani uchun bot buzilgandek ko'ringan.
 */
export const isCashierOffActor = (actor: BotActor | null): actor is BotActor =>
  Boolean(
    actor && CASHIER_ROLES.includes(actor.role) && !isCashierActor(actor),
  );

/**
 * Admin shaxsiy chatda MATN (raqam yoki summa so'zi bilan) yoki chek RASMI
 * tashlaydi → «⏳» → tasdiq kartasi. Router zanjirida AI-buyurtmadan OLDIN
 * (aks holda adminning rasmi «faqat market» javobiga tushardi). Yoqilmagan
 * admin — «yoqilmagan» javobi (matnga — router `unknownTextReply`); boshqa
 * rollar bu handlerga tushmaydi (oldingidek).
 */
@Injectable()
export class CashierHandler implements BotMessageHandler {
  constructor(private readonly cashier: CashierService) {}

  private async cashierActor(ctx: BotContext): Promise<BotActor | null> {
    if (!ctx.isPrivate) return null;
    const actor = await ctx.actor();
    return isCashierActor(actor) ? actor : null;
  }

  /** Yoqilmagan admin (shaxsiy chat) — sababi va qayerda yoqilishi aytiladi. */
  private async replyIfOff(ctx: BotContext, suffix = ''): Promise<boolean> {
    if (!ctx.isPrivate || !isCashierOffActor(await ctx.actor())) return false;
    await ctx.reply(`${CASHIER_NOT_ENABLED_TEXT}${suffix}`, {
      parse_mode: 'HTML',
    });
    return true;
  }

  async handle(ctx: BotContext): Promise<boolean> {
    const text = ctx.text;
    if (!text || text.startsWith('/')) return false;
    const actor = await this.cashierActor(ctx);
    if (!actor) return false;
    // «✍️ Summani yozish» va h.k. dan keyin kutilgan matn — AI emas.
    if (await this.cashier.handleInput(ctx, actor.user_id, text)) return true;
    // Salom / savol — AI chaqirilmaydi (pul va vaqt), odatdagi javob.
    // «Yo'q, Barakashopga» / kartaga javob — pul so'zisiz ham tuzatish.
    const replyTo = ctx.update.message?.reply_to_message?.message_id;
    if (
      !looksLikeCash(text) &&
      !(await this.cashier.correctsCard({
        chatId: ctx.chatId,
        actorId: actor.user_id,
        text,
        replyTo,
      }))
    ) {
      return false;
    }
    if (text.length > CASH_INTENT_TEXT_MAX_CHARS) {
      await ctx.reply(CASHIER_TEXT_TOO_LONG_TEXT);
      return true;
    }
    // (ega 2026-12-17) Bir xabarda bir nechta amal (har qatorda summa) —
    // har biri alohida karta, chalkashmaydi.
    const parts = splitOperations(text);
    for (const [index, part] of parts.entries()) {
      await this.cashier.start(ctx, actor.user_id, { text: part }, index);
    }
    return true;
  }

  /**
   * Chek rasmi (izohi — «kimdan kimga»): eng katta ≤ 5 MB o'lcham; hujjat —
   * faqat JPG/PNG/WebP/PDF ≤ 5 MB. Katta fayl — hajmi aytiladi; boshqa tur —
   * yo'naltiruvchi matn. Ikkalasida ham AI chaqirilmaydi.
   */
  async handleMedia(ctx: BotContext): Promise<boolean> {
    const message = ctx.update.message;
    if (!message?.photo?.length && !message?.document) return false;
    const actor = await this.cashierActor(ctx);
    if (!actor) {
      // Rasm chek ham, buyurtma ham bo'lishi mumkin — ikkalasi aytiladi;
      // izohida telefon bo'lsa — buyurtma (javobi AI-buyurtma handlerida).
      if (hasPhoneNumber(message.caption ?? '')) return false;
      return this.replyIfOff(ctx, `\n\n${STAFF_AI_ORDER_TEXT}`);
    }
    const caption = (message.caption ?? '')
      .trim()
      .slice(0, CASH_INTENT_TEXT_MAX_CHARS);
    let file: { file_id: string; mime: string } | null = null;
    let tooBig: number | null = null;
    if (message.photo?.length) {
      const size = pickPhotoSize(message.photo, CASHIER_IMAGE_MAX_BYTES);
      if (size) file = { file_id: size.file_id, mime: 'image/jpeg' };
    } else {
      const document = message.document!;
      const declared = String(document.mime_type ?? '').toLowerCase();
      // Ba'zi ilovalar PDF ni turisiz yuboradi — fayl nomi bo'yicha.
      const mime =
        !CASHIER_FILE_MIME.includes(declared) &&
        /\.pdf$/i.test(String(document.file_name ?? ''))
          ? 'application/pdf'
          : declared;
      const bytes = Number(document.file_size ?? 0);
      if (CASHIER_FILE_MIME.includes(mime)) {
        if (bytes <= CASHIER_IMAGE_MAX_BYTES) {
          file = { file_id: document.file_id, mime };
        } else {
          tooBig = bytes;
        }
      }
    }
    if (!file) {
      await ctx.reply(
        tooBig !== null ? cashierFileTooBigText(tooBig) : CASHIER_MEDIA_TEXT,
      );
      return true;
    }
    await this.cashier.start(ctx, actor.user_id, {
      ...(caption ? { text: caption } : {}),
      file,
      // Albomdagi izohsiz rasm — izoh boshqa (birinchi) rasmda qolgan.
      ...(message.media_group_id && !caption ? { album: true } : {}),
    });
    return true;
  }

  /**
   * (ega 2026-12-18) Ovozli buyruq: Telegram ovozi (yoki audio fayl) ≤ 60 s,
   * ≤ 2 MB → «⏳» → fonda matnga aylantiriladi → oddiy matn tahlili →
   * karta (eshitilgan matn bilan). Yoqilmagan adminga — sababi aytiladi,
   * ovoz yuklanmaydi; boshqa rollarga — jim (avvalgidek).
   */
  async handleVoice(ctx: BotContext): Promise<boolean> {
    const message = ctx.update.message;
    const voice = message?.voice ?? message?.audio;
    if (!voice?.file_id) return false;
    const actor = await this.cashierActor(ctx);
    if (!actor) return this.replyIfOff(ctx);
    // Telegram ovozida tur yo'q bo'lsa ham — OGG/Opus.
    const mime = normalizeSpeechMime(
      voice.mime_type ?? (message?.voice ? 'audio/ogg' : ''),
    );
    if (!mime) {
      await ctx.reply(CASHIER_VOICE_TYPE_TEXT);
      return true;
    }
    const seconds = Number(voice.duration ?? 0);
    if (
      seconds > SPEECH_MAX_SECONDS ||
      Number(voice.file_size ?? 0) > SPEECH_AUDIO_MAX_BYTES
    ) {
      await ctx.reply(CASHIER_VOICE_TOO_LONG_TEXT);
      return true;
    }
    await this.cashier.start(ctx, actor.user_id, {
      voice: {
        file_id: voice.file_id,
        mime,
        duration: Number.isFinite(seconds) ? seconds : 0,
      },
    });
    return true;
  }

  /**
   * (2026-12-17) Yuborilgan xabar tahrirlandi — kassir kartasi bo'lsa,
   * «karta eski matn bo'yicha» (yoki «allaqachon yozilgan») deb javob.
   */
  async handleEdited(ctx: BotContext): Promise<void> {
    const edited = ctx.update.edited_message;
    if (!edited) return;
    const actor = await this.cashierActor(ctx);
    if (!actor) return;
    await this.cashier.handleEdited(ctx, Number(edited.message_id));
  }
}

/**
 * Karta tugmalari: ✅ Tasdiqlash / ✏️ Tuzatish / ❌ Bekor / 🔁 Qayta urinish,
 * ro'yxatlar va nomzodlar. Payload — faqat qoralama id, maydon kaliti va
 * qiymat id'si (PII yo'q).
 */
@Injectable()
export class CashierActions {
  readonly handlers: BotActionHandler[];

  constructor(private readonly cashier: CashierService) {
    const draftOf = (action: TelegramBotAction) => {
      const id = action.payload?.draft_id;
      return typeof id === 'string' ? id : '';
    };
    const on =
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
        action: CASHIER_ACTIONS.confirm,
        expiredText: CASHIER_EXPIRED_TEXT,
        ackText: '⏳ Kassaga yozilmoqda…',
        handle: on((ctx, id) => this.cashier.confirm(ctx, id)),
      },
      {
        action: CASHIER_ACTIONS.cancel,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id) => this.cashier.cancel(ctx, id)),
      },
      {
        action: CASHIER_ACTIONS.edit,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id, p) => this.cashier.editMenu(ctx, id, p.f, p.v)),
      },
      {
        action: CASHIER_ACTIONS.set,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id, p) => this.cashier.setField(ctx, id, p.f, p.v)),
      },
      {
        action: CASHIER_ACTIONS.pick,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id, p) => this.cashier.pick(ctx, id, p.f, p.v)),
      },
      {
        action: CASHIER_ACTIONS.input,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id, p) => this.cashier.startInput(ctx, id, p.f)),
      },
      {
        action: CASHIER_ACTIONS.back,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id) => this.cashier.back(ctx, id)),
      },
      {
        action: CASHIER_ACTIONS.retry,
        expiredText: CASHIER_EXPIRED_TEXT,
        handle: on((ctx, id) => this.cashier.retry(ctx, id)),
      },
    ];
  }
}
