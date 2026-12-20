import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { Interval } from '@nestjs/schedule';
import { DataSource, EntityManager, In } from 'typeorm';
import { ActivityLogService, rmqSend, cabinetBaseUrl } from '@app/common';
import { TelegramChat } from '../../entities/telegram-chat.entity';
import { TelegramOrderCard } from '../../entities/telegram-order-card.entity';
import { BotActionsService } from '../bot-actions.service';
import { BotPasswordChangeRequiredError } from '../bot-gateway.client';
import {
  BotOutboxService,
  isPermanentSendError,
  nextAttemptDelayMs,
} from '../bot-outbox.service';
import {
  BotTransportService,
  TelegramApiError,
} from '../bot-transport.service';
import { ChatLanes } from '../chat-lanes';
import { CourierService } from '../courier/courier.service';
import type { InlineKeyboardButton } from '../telegram.types';
import {
  GROUP_CONFIRM_ACTIONS,
  GROUP_CONFIRM_STATUS,
  GroupCardData,
  groupCardKeyboard,
  groupCardText,
} from './group-card';

/** order-service outbox hodisasi (OrderNotificationService.onStatusChange). */
export const TELEGRAM_ORDER_STATUS_PATTERN =
  'notification.telegram.order_status';

export interface OrderStatusEvent {
  order_id?: unknown;
  from_status?: unknown;
  to_status?: unknown;
  market_id?: unknown;
}

export interface CardSyncResult {
  sent: number;
  edited: number;
  revoked: number;
}

/** pg_advisory_xact_lock nomlar fazosi (buyurtma kartasi sinxroni). */
const CARD_LOCK_NS = 7421;
const CREATION_STATUSES = new Set(['created', 'new']);
/**
 * Tasdiq tugmasi umri: tasdiqlanmagan buyurtma avtomatik bekor bo'lmaydi
 * (ega 2026-12-09) — tugma uzoq yashaydi; muddati o'tsa kabinetdan.
 */
const GROUP_CONFIRM_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Vaqtinchalik xatoda (429, 5xx, order-service javobsiz) urinishlar soni. */
export const CARD_SYNC_MAX_ATTEMPTS = 10;
/** Ishchi bir vaqtda shuncha chatda ishlaydi. */
const WORKER_CHATS = 10;
/** Bitta aylanishda olinadigan chatlar. */
const DUE_CHATS = 200;
const MAX_PAUSE_MS = 5 * 60_000;

const rowsOf = <T>(result: unknown): T[] => {
  if (!Array.isArray(result)) return [];
  // pg UPDATE … RETURNING: TypeORM `query` → rows yoki [rows, count].
  if (Array.isArray(result[0])) return result[0] as T[];
  return result as T[];
};

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

/** Belgilangan karta. `version` — belgi qiymati (mikrosekund aniqligida). */
interface DueCard {
  order_id: string;
  chat_id: string;
  message_id: string | null;
  kind: string;
  actor_user_id: string | null;
  sync_attempts: number;
  version: string;
}

interface CardStep {
  outcome: 'sent' | 'edited' | 'revoked' | null;
  /** Guruh supergroup'ga aylangan bo'lsa — kartaning yangi chati. */
  chatId?: string;
  /** Shu chatga keyingi karta qancha vaqtdan keyin (429, xato). */
  retryInMs?: number;
}

const CARD_COLUMNS = `"order_id", "chat_id", "message_id", "kind", "actor_user_id",
                 "sync_attempts", "sync_requested_at"::text AS "version"`;

/**
 * Belgilangan karta. Hali yuborilmagani outbox'da bo'lsa kutadi: navbatdagisi
 * yuborilgach `message_id` bilan qaytadi, `sent` bo'lib `message_id` yozilmay
 * qolgani esa qayta yuborilmaydi (guruhda ikkinchi karta chiqmasin) — uni
 * `BotMaintenanceService` o'chiradi.
 */
const DUE_CARDS = `c."sync_requested_at" IS NOT NULL
              AND (c."message_id" IS NOT NULL
                   OR NOT EXISTS (
                        SELECT 1 FROM "notification_schema"."telegram_outbox" o
                         WHERE o."card_order_id" = c."order_id"
                           AND o."chat_id" = c."chat_id"
                           AND o."status" IN ('pending', 'sending', 'sent')))`;

/**
 * (h9newLsd #5 / ysBqD9Nx #3-#4) Buyurtma holati o'zgarganda Telegram
 * KARTALARI — yangi xabar emas, mavjud karta TAHRIRLANADI.
 *
 * Ikki qadam (2026-12-20: 83 ta karta birdan o'zgarganda umumiy RMQ navbati
 * ~7 daqiqa to'silgan edi):
 *  1. `sync` (hodisa) — kartalarni `sync_requested_at` bilan BELGILAYDI.
 *     Yaratilishda (null/created → created/new) market `create` guruhlariga
 *     (telegram_chats, faol) joy band qilinadi (`message_id` NULL) — har
 *     guruhga BITTA karta (buyurtma bo'yicha advisory lock).
 *  2. `processDue` (fon) — har chat o'z navbatida, Telegram chegarasi bilan:
 *     guruh kartasi yuboriladi / yangi ma'lumot bilan tahrirlanadi, kuryer
 *     kartasi kuryerning O'Z JWT'si bilan (`refreshCardForChat`). Ma'lumot
 *     navbati kelganda o'qiladi: ketma-ket hodisalardan faqat oxirgi holat.
 *
 * Guruhga yuborib bo'lmasa — faqat WARN: buyurtma oqimiga ta'sir YO'Q.
 * Har guruh xabari audit izida (`notification.tg_group_card`).
 */
@Injectable()
export class OrderCardSyncService implements OnModuleDestroy {
  private readonly logger = new Logger(OrderCardSyncService.name);
  /** (BOT-3 #4) Buyurtma bo'yicha navbat (jarayon ichidagi keyed mutex). */
  private readonly orderTails = new Map<string, Promise<void>>();
  private readonly lanes = new ChatLanes(WORKER_CHATS, () =>
    this.transport.now(),
  );
  private stopped = false;

  constructor(
    private readonly dataSource: DataSource,
    @Inject('ORDER') private readonly orders: ClientProxy,
    private readonly outbox: BotOutboxService,
    private readonly transport: BotTransportService,
    private readonly courier: CourierService,
    private readonly activityLog: ActivityLogService,
    private readonly config: ConfigService,
    @Optional() private readonly actions?: BotActionsService,
  ) {}

  onModuleDestroy() {
    this.stopped = true;
  }

  /**
   * Guruh kartasi tugmalari: `created` (market tasdig'ini kutayotgan bot
   * buyurtmasi) — «✅ Tasdiqlash» / «❌ Bekor qilish» (bosgan odam
   * `GroupConfirmActions` da tekshiriladi), keyin «Kabinetda ochish».
   */
  private async keyboardFor(
    chatId: string,
    data: GroupCardData,
  ): Promise<InlineKeyboardButton[][]> {
    const base = groupCardKeyboard(this.cabinetUrl, data.id);
    if (String(data.status) !== GROUP_CONFIRM_STATUS || !this.actions) {
      return base;
    }
    const button = (action: string) =>
      this.actions!.create({
        chatId,
        action,
        orderId: data.id,
        payload: { order_id: data.id },
        oneShot: false,
        ttlMs: GROUP_CONFIRM_TTL_MS,
      });
    return [
      [
        {
          text: '✅ Tasdiqlash',
          callback_data: await button(GROUP_CONFIRM_ACTIONS.confirm),
        },
        {
          text: '❌ Bekor qilish',
          callback_data: await button(GROUP_CONFIRM_ACTIONS.cancel),
        },
      ],
      ...base,
    ];
  }

  private get cabinetUrl(): string {
    return cabinetBaseUrl(this.config.get<string>('ELCHI_CABINET_URL'));
  }

  /**
   * Hodisa: buyurtma kartalarini belgilaydi. Telegram va order-service
   * chaqirilmaydi. Nechta karta navbatga tushganini qaytaradi.
   */
  async sync(event: OrderStatusEvent): Promise<{ queued: number }> {
    const orderId = text(event?.order_id);
    const toStatus = text(event?.to_status);
    if (!/^\d{1,20}$/.test(orderId) || !toStatus) return { queued: 0 };
    const fromStatus = text(event?.from_status);
    const marketId = text(event?.market_id);
    const creation =
      CREATION_STATUSES.has(toStatus) &&
      (!fromStatus || fromStatus === 'created') &&
      /^\d{1,20}$/.test(marketId);
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
        CARD_LOCK_NS,
        orderId,
      ]);
      const marked = await this.mark(manager, orderId);
      if (!creation) return { queued: marked.length };
      const groups = await manager.getRepository(TelegramChat).find({
        where: {
          owner_type: 'market',
          owner_id: marketId,
          scope: 'create',
          is_active: true,
          chat_type: In(['group', 'channel']),
        },
      });
      const taken = new Set(marked.map((card) => card.chat_id));
      const missing = [...new Set(groups.map((group) => group.chat_id))].filter(
        (chatId) => !taken.has(chatId),
      );
      for (const chatId of missing) {
        await manager.query(
          `INSERT INTO "notification_schema"."telegram_order_cards"
                  ("order_id", "chat_id", "message_id", "kind", "updated_at",
                   "sync_requested_at")
           VALUES ($1, $2, NULL, 'group', now(), clock_timestamp())
           ON CONFLICT ("order_id", "chat_id") DO NOTHING`,
          [orderId, chatId],
        );
      }
      return { queued: marked.length + missing.length };
    });
  }

  /**
   * Tugma bosilgandan keyin: shu buyurtma kartalari navbatsiz yangilanadi
   * (guruhda boshqa kartalar kutib turgan bo'lsa ham). O'tmagani belgisi
   * bilan qoladi — ishchi qayta uradi.
   */
  async resync(orderId: string): Promise<void> {
    const cards = await this.mark(this.dataSource, orderId);
    for (const card of cards) {
      // Yuborilmagan karta outbox'da bo'lishi mumkin — uni ishchi hal qiladi.
      if (card.message_id) await this.syncCard(card);
    }
  }

  private async mark(
    runner: Pick<EntityManager, 'query'>,
    orderId: string,
  ): Promise<DueCard[]> {
    return rowsOf<DueCard>(
      await runner.query(
        `UPDATE "notification_schema"."telegram_order_cards"
            SET "sync_requested_at" = clock_timestamp(), "sync_attempts" = 0
          WHERE "order_id" = $1
        RETURNING ${CARD_COLUMNS}`,
        [orderId],
      ),
    );
  }

  /** Fon ishchisi: belgilangan kartalar, har chat o'z navbatida. */
  @Interval('telegram-card-sync', 2_000)
  async processDue(): Promise<CardSyncResult> {
    const result: CardSyncResult = { sent: 0, edited: 0, revoked: 0 };
    if (this.stopped) return result;
    try {
      const chats = rowsOf<{ chat_id: string }>(
        await this.dataSource.query(
          `SELECT c."chat_id" FROM "notification_schema"."telegram_order_cards" c
            WHERE ${DUE_CARDS} AND c."chat_id" <> ALL($1::varchar[])
            GROUP BY c."chat_id"
            ORDER BY min(c."sync_requested_at")
            LIMIT ${DUE_CHATS}`,
          [this.lanes.unavailable()],
        ),
      );
      await this.lanes.run(
        chats.map((row) => row.chat_id),
        async (chatId) => {
          while (!this.stopped) {
            const delay = this.transport.backgroundDelayMs(chatId, 'edit');
            if (delay > 0) return this.lanes.pause(chatId, delay);
            const card = await this.nextCard(chatId);
            if (!card) return;
            const { outcome, retryInMs } = await this.syncCard(card);
            if (outcome) result[outcome] += 1;
            if (retryInMs) return this.lanes.pause(chatId, retryInMs);
          }
        },
        (chatId, error) =>
          this.logger.error(
            `karta ishchisi (chat ${chatId}): ${this.transport.describe(error)}`,
          ),
      );
    } catch (error) {
      this.logger.error(`karta ishchisi: ${this.transport.describe(error)}`);
    }
    return result;
  }

  /** Chatning navbatdagi kartasi; xato bergani navbat oxiriga tushadi. */
  private async nextCard(chatId: string): Promise<DueCard | null> {
    const [card] = rowsOf<DueCard>(
      await this.dataSource.query(
        `SELECT ${CARD_COLUMNS}
           FROM "notification_schema"."telegram_order_cards" c
          WHERE ${DUE_CARDS} AND c."chat_id" = $1
          ORDER BY c."sync_attempts", c."sync_requested_at"
          LIMIT 1`,
        [chatId],
      ),
    );
    return card ?? null;
  }

  /**
   * (BOT-3 #4) Bir buyurtma kartalari KETMA-KET: ishchi va `resync` bir
   * vaqtda kelsa, eski holat bilan yangisini bosib ketmasin. Har ish o'z
   * navbatida ma'lumotni QAYTA o'qiydi, ya'ni oxirgisi oxirgi holatni yozadi.
   * (Bitta notification-service jarayoni ichida.)
   */
  private serial<T>(orderId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.orderTails.get(orderId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.orderTails.set(orderId, tail);
    void tail.then(() => {
      if (this.orderTails.get(orderId) === tail) {
        this.orderTails.delete(orderId);
      }
    });
    return next;
  }

  /**
   * Bitta kartani joriy holatga keltiradi. Belgi faqat SHU versiyasi bilan
   * o'chadi: ishlash paytida kelgan hodisa yo'qolmaydi. Vaqtinchalik xatoda
   * belgi qoladi va `retryInMs` qaytadi.
   */
  private async syncCard(card: DueCard): Promise<CardStep> {
    try {
      const step = await this.serial(card.order_id, () =>
        card.kind === 'group'
          ? this.syncGroupCard(card)
          : this.syncCourier(card),
      );
      await this.unmark(card, step.chatId);
      return step;
    } catch (error) {
      const attempts = Number(card.sync_attempts) + 1;
      const where = `karta #${card.order_id} (${card.kind}, chat ${card.chat_id})`;
      if (
        isPermanentSendError(error) ||
        // Guruh supergroup'ga aylangan — eski xabarlar tahrirlanmaydi.
        (error instanceof TelegramApiError && error.kind === 'migrated') ||
        !this.transport.defaultToken ||
        attempts >= CARD_SYNC_MAX_ATTEMPTS
      ) {
        this.logger.warn(
          `${where} yangilanmadi: ${this.transport.describe(error)}`,
        );
        if (card.message_id) await this.unmark(card);
        else await this.releaseClaim(card.order_id, card.chat_id);
        return { outcome: null };
      }
      const retryInMs = Math.min(
        nextAttemptDelayMs(error, attempts - 1),
        MAX_PAUSE_MS,
      );
      this.logger.warn(
        `${where} kechikdi (${attempts}/${CARD_SYNC_MAX_ATTEMPTS}): ${this.transport.describe(error)}`,
      );
      await this.dataSource.query(
        `UPDATE "notification_schema"."telegram_order_cards"
            SET "sync_attempts" = "sync_attempts" + 1
          WHERE "order_id" = $1 AND "chat_id" = $2
            AND "sync_requested_at" = $3::timestamptz`,
        [card.order_id, card.chat_id, card.version],
      );
      return { outcome: null, retryInMs };
    }
  }

  private async unmark(card: DueCard, chatId = card.chat_id): Promise<void> {
    await this.dataSource.query(
      `UPDATE "notification_schema"."telegram_order_cards"
          SET "sync_requested_at" = NULL, "sync_attempts" = 0
        WHERE "order_id" = $1 AND "chat_id" = $2
          AND "sync_requested_at" = $3::timestamptz`,
      [card.order_id, chatId, card.version],
    );
  }

  private async syncCourier(card: DueCard): Promise<CardStep> {
    try {
      const outcome = await this.courier.refreshCardForChat(
        card.chat_id,
        card.order_id,
        card.actor_user_id ? String(card.actor_user_id) : null,
      );
      return { outcome: outcome === 'skipped' ? null : outcome };
    } catch (error) {
      if (!(error instanceof BotPasswordChangeRequiredError)) throw error;
      // Kuryer parolini almashtirmaguncha buyurtmani o'qib bo'lmaydi.
      this.logger.warn(
        `karta #${card.order_id} (courier, chat ${card.chat_id}): parol almashtirilmagan`,
      );
      return { outcome: null };
    }
  }

  /**
   * (BOT-2 #5) Guruh kartasi faqat guruh hamon FAOL va buyurtmaning O'Z
   * marketining `create` guruhi bo'lsa yuboriladi / tahrirlanadi: uzilgan,
   * nofaol qilingan yoki boshqa marketga o'tgan guruhga ma'lumot bormaydi
   * (egasi aniqlanmasa ham — fail-closed).
   */
  private async syncGroupCard(card: DueCard): Promise<CardStep> {
    const data = await this.fetchCard(card.order_id);
    const marketId = text(data?.market_id);
    const [group] = /^\d{1,20}$/.test(marketId)
      ? await this.dataSource.getRepository(TelegramChat).find({
          where: {
            chat_id: In([card.chat_id]),
            owner_type: 'market',
            owner_id: marketId,
            scope: 'create',
            is_active: true,
          },
        })
      : [];
    if (!data || !group) {
      if (!card.message_id) {
        await this.releaseClaim(card.order_id, card.chat_id);
      }
      return { outcome: null };
    }
    if (!card.message_id) return this.sendGroupCard(card.chat_id, data);
    await this.transport.editMessageOrThrow(
      card.chat_id,
      card.message_id,
      {
        text: groupCardText(data),
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: await this.keyboardFor(card.chat_id, data),
        },
      },
      1,
    );
    await this.dataSource
      .getRepository(TelegramOrderCard)
      .update(
        { order_id: card.order_id, chat_id: card.chat_id },
        { status: data.status, updated_at: new Date() },
      );
    await this.audit(card.order_id, card.chat_id, data, 'edited');
    return { outcome: 'edited' };
  }

  /**
   * order-service `order.telegram_card` (PII bayrog'i u yerda qo'llangan).
   * Buyurtma yo'q — `null`; javob kelmasa xato chaqiruvchiga (qayta uriniladi).
   */
  private async fetchCard(orderId: string): Promise<GroupCardData | null> {
    const res = await rmqSend<{ data?: GroupCardData | null }>(
      this.orders,
      { cmd: 'order.telegram_card' },
      { order_id: orderId },
      { timeoutMs: 8000, retries: 1 },
    );
    const data = res?.data;
    return data && text(data.id) && text(data.status) ? data : null;
  }

  /**
   * Guruhga karta (band qilingan joyga). Darhol yuborilsa — `message_id`
   * shu yerda yoziladi; navbatga tushsa (429/5xx) — outbox yuborganda O'ZI
   * yozadi (`card_order_id`); yuborib bo'lmasa — band qilish bo'shatiladi.
   */
  private async sendGroupCard(
    groupChatId: string,
    data: GroupCardData,
  ): Promise<CardStep> {
    const orderId = String(data.id);
    try {
      const sent = await this.outbox.send({
        chatId: groupChatId,
        text: groupCardText(data),
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: await this.keyboardFor(groupChatId, data),
        },
        source: 'bot.group_card',
        cardOrderId: orderId,
      });
      const messageId = sent.result?.message_id;
      // (BOT-3 #6) Guruh supergroup'ga aylangan bo'lsa — yangi id ostida:
      // band qilish qatori migrateChat'da yangi id'ga ko'chgan bo'ladi.
      const chatId = sent.chat_id ?? groupChatId;
      const delivered = sent.status === 'sent' && messageId;
      if (delivered || sent.status === 'queued') {
        await this.dataSource.getRepository(TelegramOrderCard).update(
          { order_id: orderId, chat_id: chatId },
          {
            ...(delivered ? { message_id: String(messageId) } : {}),
            status: data.status,
            updated_at: new Date(),
          },
        );
      } else {
        await this.releaseClaim(orderId, chatId);
      }
      await this.audit(orderId, chatId, data, 'sent', sent.status);
      return {
        outcome: sent.status === 'dead' ? null : 'sent',
        chatId,
        retryInMs: sent.retryInMs,
      };
    } catch (error) {
      // Guruhga yuborib bo'lmadi (bot chiqarilgan va h.k.) — buyurtma oqimiga
      // ta'sir yo'q; kanal holatini outbox/membership o'zi belgilaydi.
      this.logger.warn(
        `guruh kartasi #${orderId} (chat ${groupChatId}) yuborilmadi: ${this.transport.describe(error)}`,
      );
      await this.releaseClaim(orderId, groupChatId);
      return { outcome: null };
    }
  }

  /** Yuborilmagan band qilish qatorini bo'shatadi (guruhda bu karta yo'q). */
  private async releaseClaim(orderId: string, chatId: string): Promise<void> {
    await this.dataSource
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

  private async audit(
    orderId: string,
    chatId: string,
    data: GroupCardData,
    op: 'sent' | 'edited',
    delivery?: string,
  ): Promise<void> {
    await this.activityLog
      .log({
        entity_type: 'Order',
        entity_id: orderId,
        action: 'notification.tg_group_card',
        metadata: {
          op,
          chat_id: chatId,
          market_id: data.market_id ?? null,
          status: data.status,
          customer_pii: data.show_customer_pii !== false,
          ...(delivery ? { delivery } : {}),
        },
      })
      .catch(() => undefined);
  }
}
