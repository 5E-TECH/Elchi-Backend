/**
 * Telegram Bot API turlari — faqat yadro ishlatadigan maydonlar.
 * (ZlpXb4Wh) Telegraf/nestjs-telegraf QO'SHILMAYDI — xom fetch transporti.
 */
export interface TelegramChat {
  id: number | string;
  /** 'private' | 'group' | 'supergroup' | 'channel' */
  type?: string;
  title?: string;
}

export interface TelegramUser {
  id: number | string;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramFile {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/** (2026-12-18) Ovozli xabar (`voice`, Opus/OGG) yoki audio fayl (`audio`). */
export interface TelegramVoice {
  file_id: string;
  file_unique_id?: string;
  /** Soniya. */
  duration?: number;
  mime_type?: string;
  file_size?: number;
  /** Faqat `audio` da. */
  file_name?: string;
}

export interface TelegramMessage {
  message_id?: number;
  chat?: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  /** (2026-12-19) Qaysi xabarga javob — kassir kartasini tuzatish uchun. */
  reply_to_message?: { message_id?: number };
  /** (BOT-3d) Callback kelgan xabarning tugmalari (natija tahririda qoldirish). */
  reply_markup?: InlineKeyboardMarkup;
  photo?: TelegramPhotoSize[];
  document?: TelegramFile;
  video?: TelegramFile;
  /** (2026-12-18) Ovozli xabar — kassir yordamchisi matnga aylantiradi. */
  voice?: TelegramVoice;
  audio?: TelegramVoice;
  /** (ysBqD9Nx) guruhga qo'shilgan a'zolar (servis xabari, matnsiz). */
  new_chat_members?: TelegramUser[];
  /** (BOT-3 #6) guruh supergroup'ga aylandi — yangi chat id (eski guruhda). */
  migrate_to_chat_id?: number;
  /**
   * Boshqa chatdan forward qilingan xabar (Bot API 7.0+ `forward_origin`;
   * eski maydonlar — `forward_date` / `forward_from*` / `forward_sender_name`).
   * Faqat «forward qilinganmi» belgisi uchun o'qiladi.
   */
  forward_origin?: { type?: string; date?: number };
  forward_date?: number;
  forward_from?: TelegramUser;
  forward_from_chat?: TelegramChat;
  forward_sender_name?: string;
  /** Albom (bir nechta rasm bitta yuborishda) — har rasm alohida update. */
  media_group_id?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  data?: string;
  from?: TelegramUser;
  message?: TelegramMessage;
}

export interface TelegramChatMemberUpdated {
  chat: TelegramChat;
  from?: TelegramUser;
  new_chat_member?: { status?: string; user?: TelegramUser };
  old_chat_member?: { status?: string; user?: TelegramUser };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  /** (2026-12-17) Tahrirlangan xabar — faqat kassir yordamchisi javob beradi. */
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  my_chat_member?: TelegramChatMemberUpdated;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  /**
   * (Bot API 9.4, 2026-02) Tugma rangi: `success` yashil, `danger` qizil,
   * `primary` ko'k. Eski Telegram ilovalari e'tiborsiz qoldiradi.
   */
  style?: 'primary' | 'success' | 'danger';
  url?: string;
  web_app?: { url: string };
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramBotIdentity {
  id: number;
  is_bot: boolean;
  username?: string;
}

/** Bot API parse_mode qiymatlari (`Markdown` — eski, lekin hamon qo'llanadi). */
export type TelegramParseMode = 'HTML' | 'MarkdownV2' | 'Markdown';
