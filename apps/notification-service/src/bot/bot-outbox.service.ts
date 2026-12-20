import { botOutboxDeadTotal } from './bot-metrics';
import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { TelegramOutbox } from '../entities/telegram-outbox.entity';
import { resolveBotConfig } from './bot-config';
import {
  BotTransportService,
  TelegramApiError,
  assertCallbackDataFits,
} from './bot-transport.service';
import { BotChannelService } from './bot-channel.service';
import { ChatLanes } from './chat-lanes';
import {
  TelegramFilesService,
  mediaCaption,
} from '../telegram/telegram-files.service';
import type { InlineKeyboardMarkup, TelegramParseMode } from './telegram.types';

/** Sukut: 5 urinish, keyin dead-letter. */
export const OUTBOX_MAX_ATTEMPTS = 5;
/** `sending` holatida qolib ketgan qator (jarayon yiqildi) qayta olinadi. */
const STALE_SENDING_MS = 2 * 60_000;
/** Ishchi bir vaqtda shuncha chatga yuboradi. */
const WORKER_CHATS = 10;
/** Bitta aylanishda olinadigan chatlar. */
const DUE_CHATS = 200;
/** Vaqtinchalik xatodan keyin shu chatga qayta urinishgacha kutish. */
const CHAT_PAUSE_MS = 5_000;
const ERROR_MAX = 300;

export interface OutboxMessage {
  chatId: string;
  text: string;
  parse_mode?: TelegramParseMode;
  reply_markup?: InlineKeyboardMarkup;
  disable_web_page_preview?: boolean;
  /** (2026-12-17) Shu xabarga javob (iqtibos) — transport `reply_parameters`. */
  reply_to_message_id?: number;
  /** Kim yubordi (`notification.send`, `bot.reply`, …) — kuzatuv uchun. */
  source: string;
  maxAttempts?: number;
  /**
   * (BOT-3 #4) Guruh kartasi xabari — qaysi buyurtmaniki. Navbatga tushib
   * keyin yuborilsa, `telegram_order_cards.message_id` ni outbox o'zi
   * yozadi (kechikkan karta ham keyingi hodisada tahrirlanadi); dead —
   * band qilish qatori o'chiriladi.
   */
  cardOrderId?: string | null;

  /**
   * (2026-12-17) Kassir qoralamasining «⏳» xabari. Birinchi urinish yiqilib
   * keyin yuborilsa: qoralamada hali xabar yo'q — shu xabar bog'lanadi
   * (karta shuni tahrirlaydi); karta allaqachon alohida chiqqan bo'lsa —
   * kechikkan «⏳» o'chiriladi (chatda osilib qolmaydi).
   */
  cashierDraftId?: string | null;

  /**
   * (BOT-3c) Yakuniy natija (`sent` / `dead`) shu inbox qatorlarining
   * `delivery.telegram` iga yoziladi — `queued` / `retrying` jim qolmaydi.
   */
  notificationIds?: string[];

  /**
   * Chat chegarasi to'lgan bo'lsa kutmasdan navbatga qo'yish (`queued`,
   * ishchi yuboradi). Umumiy RMQ navbatidagi handler'lar uchun: band guruhni
   * kutib turgan so'rov boshqa bildirishnomalarning joyini egallamasin.
   */
  queueIfBusy?: boolean;
}

/** Matndan keyin boradigan fayllar (file-service kalitlari). */
export interface OutboxFiles {
  keys: string[];
  caption?: string | null;
}

const SEND_FILES = 'sendFiles';
/** Fayl servisi vaqtincha javob bermasa ~30 daqiqagacha kutiladi. */
const FILES_MAX_ATTEMPTS = 10;

type OutboxRow = {
  id: string;
  chat_id: string;
  method?: string;
  payload: Record<string, unknown>;
  retry_count: number;
  max_attempts: number;
  card_order_id?: string | null;
  notification_ids?: string[] | null;
  /** (BOT-3d) Ko'p bo'lakli xabarning allaqachon yetkazilgan bo'laklari. */
  parts_sent?: number | null;
};

export type OutboxSendStatus = 'sent' | 'queued' | 'dead';

export interface OutboxSendResult {
  id: string;
  status: OutboxSendStatus;
  error?: string;
  /** Telegram `sendMessage` natijasi (sent bo'lsa). */
  result?: { message_id?: number } | null;
  /**
   * (BOT-3 #6) Xabar yakunda qaysi chatga ketdi — guruh supergroup'ga
   * aylangan bo'lsa YANGI id (karta shu id ostida yoziladi).
   */
  chat_id?: string;
  /** Navbatda qoldi: shu chatga qancha vaqtdan keyin urinish mantiqli. */
  retryInMs?: number;
}

/** Keyingi urinish vaqti: 429 → `retry_after`, aks holda 5s × 2^n (≤10 daqiqa). */
export function nextAttemptDelayMs(error: unknown, retryCount: number): number {
  if (error instanceof TelegramApiError) {
    if (error.kind === 'rate_limited') {
      return Math.max(1, error.retryAfterSec ?? 1) * 1000;
    }
    if (error.kind === 'unauthorized') return 5 * 60_000;
  }
  return Math.min(5_000 * 2 ** retryCount, 10 * 60_000);
}

/** 403/400 — qayta urinish befoyda (dead-letter darhol). */
export function isPermanentSendError(error: unknown): boolean {
  return (
    error instanceof TelegramApiError &&
    (error.kind === 'blocked' || error.kind === 'bad_request')
  );
}

/**
 * (9HIaV80X #2-#3) Chiquvchi outbox. Xabar AVVAL `telegram_outbox` ga
 * yoziladi (`sending` — shu jarayon da'vo qilgan), so'ng darhol bir marta
 * yuboriladi:
 *  - muvaffaqiyat → `sent`;
 *  - 429 / 5xx / tarmoq → `pending`, `retry_count + 1`, `next_attempt_at`
 *    (429 da `retry_after`) — worker (har 2 s) qayta yuboradi; `max_attempts`
 *    tugasa `dead`;
 *  - 403 (bloklangan / chiqarilgan) va 400 → darhol `dead`, QAYTA URINILMAYDI;
 *    403 da kanal nofaol qilinadi (`BotChannelService`).
 * Servis yiqilsa ham xabar yo'qolmaydi: `sending` da qolgan qator 2 daqiqadan
 * keyin worker tomonidan qayta olinadi.
 */
@Injectable()
export class BotOutboxService implements OnModuleDestroy {
  private readonly logger = new Logger(BotOutboxService.name);
  private readonly botSlug: string;
  private readonly lanes = new ChatLanes(WORKER_CHATS, () =>
    this.transport.now(),
  );
  /** Hozir yuborilayotgan qatorlar — sekin bo'lsa ham «qotgan» emas. */
  private readonly inFlight = new Set<string>();
  /**
   * Telegram qabul qilgan, lekin `sent` deb yozilmagan (DB uzildi) qatorlar.
   * Yozilguncha `inFlight` da turadi — qayta yuborilmaydi.
   */
  private readonly unsaved = new Map<string, () => Promise<void>>();
  private stopped = false;

  constructor(
    @InjectRepository(TelegramOutbox)
    private readonly outbox: Repository<TelegramOutbox>,
    private readonly transport: BotTransportService,
    private readonly channels: BotChannelService,
    config: ConfigService,
    @Optional() private readonly files?: TelegramFilesService,
  ) {
    this.botSlug = resolveBotConfig((key) => config.get(key)).slug;
  }

  onModuleDestroy() {
    this.stopped = true;
  }

  /** Yozish + darhol bitta urinish. Throw qilmaydi (natija holatda). */
  async send(message: OutboxMessage): Promise<OutboxSendResult> {
    if (
      message.queueIfBusy &&
      this.transport.backgroundDelayMs(message.chatId) > 0
    ) {
      const queued = await this.insertRow(this.outbox, message, 'pending');
      return { id: queued.id, status: 'queued', chat_id: message.chatId };
    }
    const row = await this.insertRow(this.outbox, message, 'sending');
    return this.attempt(row);
  }

  /**
   * (BOT-3c) Chaqiruvchi TRANZAKSIYASI ichida navbatga (`pending`, darhol
   * muddati kelgan): rollback → xabar yo'q; commit'dan keyin servis yiqilsa
   * ham worker yuboradi. Commit'dan keyin `sendNow` bilan darhol urinish.
   */
  async enqueue(
    manager: EntityManager,
    message: OutboxMessage,
  ): Promise<string> {
    const row = await this.insertRow(
      manager.getRepository(TelegramOutbox),
      message,
      'pending',
    );
    return row.id;
  }

  /**
   * Fayllarni navbatga — `enqueue` qilingan matndan keyin (chat ichida tartib
   * `id` bo'yicha). Fayl yuborish paytida o'qiladi: servis o'chsa ham, fayl
   * servisi vaqtincha javob bermasa ham yo'qolmaydi.
   */
  async enqueueFiles(
    manager: EntityManager,
    chatId: string,
    files: OutboxFiles,
    source: string,
  ): Promise<string> {
    const inserted = await manager.getRepository(TelegramOutbox).insert({
      bot_slug: this.botSlug,
      chat_id: chatId,
      method: SEND_FILES,
      payload: { ...files } as never,
      status: 'pending',
      max_attempts: FILES_MAX_ATTEMPTS,
      source: source.slice(0, 48),
    });
    return String((inserted.identifiers[0] as { id: string }).id);
  }

  private async sendFiles(row: OutboxRow): Promise<{ message_id?: number }> {
    const { keys, caption } = row.payload as unknown as OutboxFiles;
    if (!this.files) throw new Error('fayl servisi ulanmagan');
    return this.files.withFiles(keys, async (files) => {
      if (!files.length) throw new Error("fayl o'qilmadi");
      const messageId = await this.transport.sendMedia(row.chat_id, files, {
        caption: mediaCaption(caption),
        parse_mode: 'HTML',
      });
      return messageId ? { message_id: messageId } : {};
    });
  }

  /**
   * (BOT-3c) `enqueue` qilingan qatorlarni darhol bir marta yuborish (worker
   * kutmasdan). Faqat hali urinilmagan `pending` qatorlar da'vo qilinadi —
   * worker allaqachon olgan yoki 429 dan keyin qayta urinish navbatidagi
   * qator takror yuborilmaydi (natija `queued`). Chegarasi to'lgan chat
   * kutilmaydi: qator `pending` qoladi, ishchi yuboradi.
   */
  async sendNow(ids: string[]): Promise<OutboxSendResult[]> {
    if (!ids.length) return [];
    const results: OutboxSendResult[] = [];
    try {
      const chats = rowsOf<{ chat_id: string }>(
        await this.outbox.query(
          `SELECT DISTINCT "chat_id" FROM "notification_schema"."telegram_outbox"
            WHERE "id" = ANY($1::bigint[]) AND "status" = 'pending'`,
          [ids],
        ),
      );
      for (const { chat_id: chatId } of chats) {
        if (this.transport.backgroundDelayMs(chatId) > 0) continue;
        const rows = rowsOf<OutboxRow>(
          await this.outbox.query(
            `UPDATE "notification_schema"."telegram_outbox"
                SET "status" = 'sending', "updated_at" = now()
              WHERE "id" = ANY($1::bigint[]) AND "chat_id" = $2
                AND "status" = 'pending' AND "retry_count" = 0
            RETURNING ${OUTBOX_COLUMNS}`,
            [ids, chatId],
          ),
        );
        // RETURNING tartibi kafolatlanmagan; fayl o'z matnidan keyin ketsin.
        rows.sort((a, b) => Number(a.id) - Number(b.id));
        for (const row of rows) {
          results.push(await this.attempt({ ...row, id: String(row.id) }));
        }
      }
    } catch (error) {
      this.logger.warn(
        `telegram_outbox sendNow: ${this.transport.describe(error)} — worker yuboradi`,
      );
    }
    const done = new Set(results.map((result) => result.id));
    for (const id of ids) {
      if (!done.has(String(id))) {
        results.push({ id: String(id), status: 'queued' });
      }
    }
    return results;
  }

  private async insertRow(
    repo: Repository<TelegramOutbox>,
    message: OutboxMessage,
    status: 'sending' | 'pending',
  ): Promise<OutboxRow> {
    // Dasturchi xatosi (64 baytdan uzun callback_data) navbatga tushmasin.
    assertCallbackDataFits(message.reply_markup);
    const payload: Record<string, unknown> = { text: message.text };
    if (message.parse_mode) payload.parse_mode = message.parse_mode;
    if (message.reply_markup) payload.reply_markup = message.reply_markup;
    if (message.disable_web_page_preview !== undefined) {
      payload.disable_web_page_preview = message.disable_web_page_preview;
    }
    if (message.reply_to_message_id) {
      payload.reply_to_message_id = message.reply_to_message_id;
    }
    if (message.cashierDraftId) {
      payload.cashier_draft_id = message.cashierDraftId;
    }
    const maxAttempts = Math.max(1, message.maxAttempts ?? OUTBOX_MAX_ATTEMPTS);
    const notificationIds = message.notificationIds?.length
      ? message.notificationIds.map(String)
      : null;
    const inserted = await repo.insert({
      bot_slug: this.botSlug,
      chat_id: message.chatId,
      method: 'sendMessage',
      payload: payload as never,
      status,
      retry_count: 0,
      max_attempts: maxAttempts,
      source: message.source.slice(0, 48),
      card_order_id: message.cardOrderId ?? null,
      ...(notificationIds ? { notification_ids: notificationIds } : {}),
    });
    const id = String(
      (inserted.identifiers[0] as { id?: string } | undefined)?.id ?? '',
    );
    return {
      id,
      chat_id: message.chatId,
      payload,
      retry_count: 0,
      max_attempts: maxAttempts,
      card_order_id: message.cardOrderId ?? null,
      notification_ids: notificationIds,
    };
  }

  /**
   * Worker: muddati kelgan `pending` va qolib ketgan `sending` qatorlar.
   * Har chat o'z navbatida: chegarasi to'lgan yoki 429 bergan guruh faqat
   * o'zini kechiktiradi. Yuborilgan (urinilgan) qatorlar sonini qaytaradi.
   */
  @Interval('telegram-outbox', 2_000)
  async processDue(): Promise<number> {
    if (this.stopped) return 0;
    let attempted = 0;
    try {
      await this.saveUnsaved();
      const chats = rowsOf<{ chat_id: string }>(
        await this.outbox.query(
          `SELECT "chat_id" FROM "notification_schema"."telegram_outbox"
            WHERE ${DUE_ROWS} AND "chat_id" <> ALL($3::varchar[])
            GROUP BY "chat_id"
            ORDER BY min("id")
            LIMIT ${DUE_CHATS}`,
          [STALE_SENDING_MS, [...this.inFlight], this.lanes.unavailable()],
        ),
      );
      await this.lanes.run(
        chats.map((row) => row.chat_id),
        async (chatId) => {
          for (;;) {
            const delay = this.transport.backgroundDelayMs(chatId);
            if (delay > 0) return this.lanes.pause(chatId, delay);
            const row = await this.claimNext(chatId);
            if (!row) return;
            const result = await this.attempt(row);
            attempted += 1;
            if (result.retryInMs) {
              return this.lanes.pause(chatId, result.retryInMs);
            }
          }
        },
        (chatId, error) =>
          this.logger.error(
            `telegram_outbox worker (chat ${chatId}): ${this.transport.describe(error)}`,
          ),
      );
    } catch (error) {
      this.logger.error(
        `telegram_outbox worker: ${this.transport.describe(error)}`,
      );
    }
    return attempted;
  }

  /** Chatning eng eski muddati kelgan qatori (`sending` qilib olinadi). */
  private async claimNext(chatId: string): Promise<OutboxRow | null> {
    if (this.stopped) return null;
    const [row] = rowsOf<OutboxRow>(
      await this.outbox.query(
        `UPDATE "notification_schema"."telegram_outbox"
            SET "status" = 'sending', "updated_at" = now()
          WHERE "id" = (
                SELECT "id" FROM "notification_schema"."telegram_outbox"
                 WHERE ${DUE_ROWS} AND "chat_id" = $3
                 ORDER BY "id"
                 LIMIT 1
                 FOR UPDATE SKIP LOCKED)
        RETURNING ${OUTBOX_COLUMNS}`,
        [STALE_SENDING_MS, [...this.inFlight], chatId],
      ),
    );
    return row ? { ...row, id: String(row.id) } : null;
  }

  private async attempt(row: OutboxRow): Promise<OutboxSendResult> {
    this.inFlight.add(row.id);
    try {
      return await this.deliver(row);
    } finally {
      if (!this.unsaved.has(row.id)) this.inFlight.delete(row.id);
    }
  }

  private async saveUnsaved(): Promise<void> {
    for (const [id, save] of [...this.unsaved]) {
      // Aylanishlar ustma-ust tushishi mumkin — bitta qator bir marta yozilsin.
      if (!this.unsaved.delete(id)) continue;
      try {
        await save();
      } catch (error) {
        this.unsaved.set(id, save);
        throw error;
      }
      this.inFlight.delete(id);
    }
  }

  private async sendText(
    row: OutboxRow,
  ): Promise<{ message_id?: number } | null> {
    const payload = row.payload as {
      text?: string;
      parse_mode?: TelegramParseMode;
      reply_markup?: InlineKeyboardMarkup;
      disable_web_page_preview?: boolean;
      reply_to_message_id?: number;
    };
    return (await this.transport.sendMessage(
      row.chat_id,
      String(payload.text ?? ''),
      {
        parse_mode: payload.parse_mode,
        reply_markup: payload.reply_markup,
        disable_web_page_preview: payload.disable_web_page_preview,
        ...(payload.reply_to_message_id
          ? { reply_to_message_id: payload.reply_to_message_id }
          : {}),
      },
      {
        // Outbox o'zi qayta uradi — so'rov ichida 60 s kutib turilmaydi.
        maxAttempts: 1,
        // (BOT-3d) Uzun xabar: yetkazilgan bo'laklar qayta yuborilmaydi.
        // Jarayon bo'lak yuborilgach, `parts_sent` yozilmasdan o'lsa — o'sha
        // bo'lak YANA ketadi: bitta takroriy bo'lak mumkin, bu QABUL QILINGAN
        // (yo'qolishidan yaxshiroq; sendMessage'da idempotent kalit yo'q).
        skipParts: Number(row.parts_sent ?? 0),
        onPartSent: async (sent) => {
          row.parts_sent = sent;
          await this.outbox
            .update(
              { id: row.id },
              { parts_sent: sent, updated_at: new Date() },
            )
            .catch((error: unknown) =>
              this.logger.warn(
                `telegram_outbox #${row.id}: parts_sent yozilmadi — ${this.transport.describe(error)}`,
              ),
            );
        },
      },
    )) as { message_id?: number } | null;
  }

  private async saveSent(
    row: OutboxRow,
    result: { message_id?: number } | null,
  ): Promise<void> {
    await this.outbox.update(
      { id: row.id },
      {
        status: 'sent',
        sent_at: new Date(),
        updated_at: new Date(),
        last_error: null,
        // (BOT-2 #4) Yuborilgan xabar matni (mijoz PII, summalar) bazada
        // saqlanmaydi — qator faqat holat / vaqt uchun qoladi.
        payload: {},
      },
    );
    const messageId = result?.message_id;
    if (row.card_order_id && messageId) {
      await this.recordCard(row.card_order_id, row.chat_id, messageId);
    }
    const draftId = row.payload.cashier_draft_id;
    if (typeof draftId === 'string' && messageId) {
      await this.recordCashierWorking(draftId, row.chat_id, messageId);
    }
    await this.settle(row.notification_ids, 'sent', null);
  }

  private async deliver(
    row: OutboxRow,
    migratedOnce = false,
  ): Promise<OutboxSendResult> {
    try {
      const result =
        row.method === SEND_FILES
          ? await this.sendFiles(row)
          : await this.sendText(row);
      const save = () => this.saveSent(row, result);
      await save().catch((error: unknown) => {
        this.unsaved.set(row.id, save);
        this.logger.error(
          `telegram_outbox #${row.id} yuborildi, holati yozilmadi: ${this.transport.describe(error)}`,
        );
      });
      return { id: row.id, status: 'sent', result, chat_id: row.chat_id };
    } catch (error) {
      const reason = this.transport.describe(error).slice(0, ERROR_MAX);
      // (BOT-3 #6) Guruh supergroup'ga aylangan — ulanish va navbat yangi
      // id'ga ko'chadi, shu xabar SHU urinishda yangi id'ga DARHOL qayta
      // yuboriladi (urinish hisoblanmaydi; natija chaqiruvchiga — masalan
      // guruh kartasining message_id si yoziladi). Faqat bir marta.
      if (
        !migratedOnce &&
        error instanceof TelegramApiError &&
        error.kind === 'migrated' &&
        error.migrateToChatId
      ) {
        const target = error.migrateToChatId;
        const moved = await this.channels
          .migrateChat(row.chat_id, target)
          .then(() => true)
          .catch((migrateError: unknown) => {
            this.logger.error(
              `guruh ko'chirilmadi (${row.chat_id} → ${target}): ${this.transport.describe(migrateError)}`,
            );
            return false;
          });
        if (moved) {
          const claimed = await this.outbox.update(
            { id: row.id, status: 'sending' },
            { chat_id: target, updated_at: new Date() },
          );
          // Qator endi bizniki emas (boshqa ishchi yakunlagan) — qayta
          // yuborilmaydi.
          if (!claimed?.affected) {
            return {
              id: row.id,
              status: 'queued',
              error: reason,
              chat_id: target,
            };
          }
          return this.deliver({ ...row, chat_id: target }, true);
        }
      }
      const retryCount = row.retry_count + 1;
      // Token umuman sozlanmagan — restartsiz tuzalmaydi: qayta urinilmaydi.
      const permanent =
        isPermanentSendError(error) || !this.transport.defaultToken;
      const dead = permanent || retryCount >= row.max_attempts;
      await this.outbox.update(
        { id: row.id },
        {
          status: dead ? 'dead' : 'pending',
          retry_count: retryCount,
          parts_sent: Number(row.parts_sent ?? 0),
          last_error: reason,
          next_attempt_at: new Date(
            Date.now() + nextAttemptDelayMs(error, row.retry_count),
          ),
          updated_at: new Date(),
        },
      );
      if (error instanceof TelegramApiError && error.kind === 'blocked') {
        await this.channels
          .markInactive(
            row.chat_id,
            this.botSlug,
            /chat not found/i.test(error.description)
              ? 'chat_not_found'
              : // Bot guruhdan chiqarilgan — huquq qaytsa ham o'zi yoqilmaydi
                // (egasi kod bilan qayta ulaydi); faqat huquq olingani —
                // `blocked_on_send`.
                /kicked|not a member|deactivated/i.test(error.description)
                ? 'kicked'
                : 'blocked_on_send',
          )
          .catch((markError: unknown) =>
            this.logger.error(
              `kanalni nofaol qilib bo'lmadi: ${this.transport.describe(markError)}`,
            ),
          );
      }
      if (dead && row.card_order_id) {
        await this.releaseCard(row.card_order_id, row.chat_id);
      }
      if (dead) {
        // (zDUUxyH2) yakuniy dead-letter — alohida counter (transport
        // urinishni `bot_send_total` ga allaqachon yozgan).
        botOutboxDeadTotal.inc();
        await this.settle(row.notification_ids, 'dead', reason);
        this.logger.warn(
          `telegram_outbox #${row.id} dead-letter (${retryCount} urinish, chat ${row.chat_id}): ${reason}`,
        );
      }
      return {
        id: row.id,
        status: dead ? 'dead' : 'queued',
        error: reason,
        chat_id: row.chat_id,
        ...(dead
          ? {}
          : {
              // 429 butun chatga tegishli; boshqa xato faqat shu xabarniki
              // bo'lishi mumkin — navbatdagisi uzoq kutib qolmasin.
              retryInMs: Math.min(
                nextAttemptDelayMs(error, 0),
                error instanceof TelegramApiError &&
                  error.kind === 'rate_limited'
                  ? Number.POSITIVE_INFINITY
                  : CHAT_PAUSE_MS,
              ),
            }),
      };
    }
  }

  /**
   * (2026-12-17) Kassir «⏳» xabari: qoralamada xabar yo'q bo'lsa — bog'lanadi;
   * bor bo'lsa (karta kechikish paytida alohida chiqqan) — bu xabar o'chiriladi.
   * Staging 2026-12-17: birinchi urinish yiqilib, «⏳» kartadan keyin chiqib
   * chatda osilib qolgan edi.
   */
  private async recordCashierWorking(
    draftId: string,
    chatId: string,
    messageId: number,
  ): Promise<void> {
    try {
      const bound = rowsOf<{ id: string }>(
        await this.outbox.query(
          `UPDATE "notification_schema"."telegram_cashier_drafts"
              SET "message_id" = $2, "updated_at" = now()
            WHERE "id" = $1 AND "message_id" IS NULL
          RETURNING "id"`,
          [draftId, String(messageId)],
        ),
      );
      if (bound.length) return;
      await this.transport.deleteMessage(chatId, messageId);
    } catch (error) {
      this.logger.warn(
        `kassir «⏳» xabari bog'lanmadi: ${this.transport.describe(error)}`,
      );
    }
  }

  /**
   * (BOT-3 #4) Guruh kartasi yuborildi — message_id yoziladi. Shu orada holat
   * o'zgargan bo'lsa (`sync_requested_at`), kartani `OrderCardSyncService`
   * ishchisi oxirgi holatga keltiradi.
   */
  private async recordCard(
    orderId: string,
    chatId: string,
    messageId: number,
  ): Promise<void> {
    try {
      await this.outbox.query(
        `UPDATE "notification_schema"."telegram_order_cards"
            SET "message_id" = $3, "updated_at" = now()
          WHERE "order_id" = $1 AND "chat_id" = $2 AND "message_id" IS NULL`,
        [orderId, chatId, String(messageId)],
      );
    } catch (error) {
      this.logger.warn(
        `karta #${orderId} message_id yozilmadi: ${this.transport.describe(error)}`,
      );
    }
  }

  /** (BOT-3 #4) Yuborib bo'lmagan karta — band qilish bo'shatiladi. */
  private async releaseCard(orderId: string, chatId: string): Promise<void> {
    await this.outbox
      .query(
        `DELETE FROM "notification_schema"."telegram_order_cards"
          WHERE "order_id" = $1 AND "chat_id" = $2 AND "message_id" IS NULL`,
        [orderId, chatId],
      )
      .catch((error: unknown) =>
        this.logger.warn(
          `karta #${orderId} band qilishi bo'shatilmadi (tozalovchi o'chiradi): ${this.transport.describe(error)}`,
        ),
      );
  }

  /**
   * (BOT-3c) Inbox qatorlarining yakuniy `delivery.telegram` i — faqat hali
   * oraliq holatda (`queued` / `retrying` / `sending`) bo'lganlari: bir
   * nechta guruhga relay'da birinchi yakun qoladi, yakunlangan qayta yozilmaydi.
   * Best-effort: xato — faqat log (xabar baribir ketgan / dead).
   */
  private async settle(
    notificationIds: string[] | null | undefined,
    outcome: 'sent' | 'dead',
    reason: string | null,
  ): Promise<void> {
    if (!notificationIds?.length) return;
    const patch =
      outcome === 'sent'
        ? { telegram: 'sent' }
        : {
            telegram: 'failed',
            telegram_error: (reason ?? 'telegram_failed').slice(0, 200),
          };
    try {
      await this.outbox.query(
        `UPDATE "notification_schema"."notifications"
            SET "delivery" = (COALESCE("delivery", '{}'::jsonb) - 'telegram_error') || $2::jsonb
          WHERE "id" = ANY($1::bigint[])
            AND "delivery"->>'telegram' IN ('queued', 'retrying', 'sending')`,
        [notificationIds, JSON.stringify(patch)],
      );
    } catch (error) {
      this.logger.error(
        `telegram_outbox: inbox holati yozilmadi (${notificationIds.length} qator): ${this.transport.describe(error)}`,
      );
    }
  }
}

/** Muddati kelgan qator ($1 — qotgan `sending` ms, $2 — shu jarayonda ketayotganlar). */
const DUE_ROWS = `(("status" = 'pending' AND "next_attempt_at" <= now())
                OR ("status" = 'sending'
                    AND "updated_at" < now() - ($1::int * interval '1 millisecond')
                    AND "id" <> ALL($2::bigint[])))`;

const OUTBOX_COLUMNS = `"id", "chat_id", "method", "payload", "retry_count", "max_attempts",
                  "card_order_id", "notification_ids", "parts_sent"`;

const rowsOf = <T>(result: unknown): T[] => {
  if (!Array.isArray(result)) return [];
  // pg UPDATE … RETURNING: TypeORM `query` → [rows, count].
  if (Array.isArray(result[0])) return result[0] as T[];
  return result as T[];
};
