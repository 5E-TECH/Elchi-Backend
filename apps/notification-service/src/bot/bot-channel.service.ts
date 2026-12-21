import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ActivityLogService, NotificationCategory } from '@app/common';
import { TelegramMarket } from '../entities/telegram-market.entity';
import { NotificationInboxService } from '../notification-inbox.service';
import { BotSessionService } from './bot-session.service';
import { BranchTelegramService } from '../telegram/branch-telegram.service';

export type ChannelInactiveReason =
  'kicked' | 'left' | 'blocked_on_send' | 'chat_not_found';

/** Market kabinetidagi «Telegram guruhi» kartasi (FE `ProfilePage`, `MarketTelegramGroupsCard`). */
export const MARKET_TELEGRAM_GROUPS_LINK = '/profile';

/** Barcha market guruhlari ro'yxati (FE `/notifications/telegram-groups`, superadmin va admin). */
export const ADMIN_TELEGRAM_GROUPS_LINK = '/notifications/telegram-groups';

/**
 * (9HIaV80X #1) Kanal holati: bot guruhdan chiqarilsa / foydalanuvchi botni
 * bloklasa tizim abadiy urinavermaydi.
 *  - guruh → `telegram_markets.is_active = false` + activity log + admin
 *    inbox'iga `telegram.channel_inactive`;
 *  - shaxsiy chat → `telegram_blocked_chats` (BOT-3c: MUDDATSIZ; ilgari 24
 *    soatlik sessiyada edi) — qayta `member` yoki `/start` da o'chadi.
 * Guruh qayta faollashtirilishi faqat admin orqali (PATCH /notifications/:id).
 */
@Injectable()
export class BotChannelService {
  private readonly logger = new Logger(BotChannelService.name);

  constructor(
    @InjectRepository(TelegramMarket)
    private readonly markets: Repository<TelegramMarket>,
    private readonly sessions: BotSessionService,
    private readonly activityLog: ActivityLogService,
    private readonly moduleRef: ModuleRef,
  ) {}

  static isGroupChat(chatId: string): boolean {
    return String(chatId).startsWith('-');
  }

  async markInactive(
    chatId: string,
    botSlug: string,
    reason: ChannelInactiveReason,
  ): Promise<{ deactivated: number }> {
    if (!BotChannelService.isGroupChat(chatId)) {
      await this.markets.query(
        `INSERT INTO "notification_schema"."telegram_blocked_chats"
                ("chat_id", "reason", "blocked_at")
         VALUES ($1, $2, now())
         ON CONFLICT ("chat_id") DO UPDATE
            SET "reason" = EXCLUDED."reason", "blocked_at" = EXCLUDED."blocked_at"`,
        [chatId, reason],
      );
      await this.activityLog.log({
        entity_type: 'TelegramChat',
        entity_id: chatId,
        action: 'notification.tg_channel_inactive',
        metadata: { reason, chat_type: 'private' },
      });
      return { deactivated: 0 };
    }

    // (G085w5Qr) Sabab va vaqt qatorning o'zida ham saqlanadi — jadval
    // («Bot guruhdan chiqarilgan…») va market holati endpointi shuni o'qiydi.
    const rows: Array<{ id: string; market_id: string }> =
      await this.markets.query(
        `UPDATE "notification_schema"."telegram_markets"
            SET "is_active" = false, "inactive_reason" = $2,
                "inactive_at" = now(), "updatedAt" = now()
          WHERE "group_id" = $1 AND "is_deleted" = false
            AND ("is_active" = true
                 -- (BOT-3 #6) huquq olingani uchun nofaol guruhdan bot
                 -- keyin chiqarilsa — sabab aniqlanadi (o'zi qayta
                 -- yoqilmasin; egasi kod bilan qayta ulaydi).
                 OR ($2 IN ('kicked', 'left')
                     AND "inactive_reason" = 'blocked_on_send'))
        RETURNING "id", "market_id"`,
        [chatId, reason],
      );
    const changed = Array.isArray(rows[0]) ? (rows[0] as typeof rows) : rows;
    // Filial kassasi guruhi (`telegram_chats`, owner_type='branch') ham.
    const branchRows = await this.branchTelegram()
      ?.markInactive(chatId, reason)
      .catch((error: unknown) => {
        this.logger.warn(
          `filial guruhi ${chatId} nofaol qilinmadi: ${error instanceof Error ? error.message : String(error)}`,
        );
        return 0;
      });
    for (const row of changed) {
      await this.activityLog.log({
        entity_type: 'TelegramMarket',
        entity_id: String(row.id),
        action: 'notification.tg_channel_inactive',
        metadata: {
          reason,
          group_id: chatId,
          market_id: String(row.market_id),
        },
      });
    }
    if (changed.length) {
      this.logger.warn(
        `Telegram guruh ${chatId}: bot ${reason} — ${changed.length} ta ulanish nofaol qilindi`,
      );
      await this.alertAdmins(chatId, reason, changed);
    }
    return { deactivated: changed.length + (branchRows ?? 0) };
  }

  /** Filial guruhi xizmati — DI halqasisiz, spec'larda bo'lmasligi mumkin. */
  private branchTelegram(): BranchTelegramService | null {
    try {
      const service: unknown = this.moduleRef.get(BranchTelegramService, {
        strict: false,
      });
      return service instanceof BranchTelegramService ? service : null;
    } catch {
      return null;
    }
  }

  /**
   * (BOT-3 #6) Guruh supergroup'ga aylandi (`migrate_to_chat_id` — Telegram
   * javobida yoki kiruvchi servis xabarida): ulanish (`telegram_markets.
   * group_id`, trigger `telegram_chats` ni ham), navbatdagi xabarlar va
   * kartalar YANGI chat id'ga ko'chadi. Avval xabar `dead` bo'lardi, guruh
   * esa «faol» ko'rinib, hech narsa yetib bormasdi. Idempotent.
   */
  async migrateChat(
    oldChatId: string,
    newChatId: string,
  ): Promise<{ markets: number; outbox: number }> {
    if (!oldChatId || !newChatId || oldChatId === newChatId) {
      return { markets: 0, outbox: 0 };
    }
    const changed = <T>(result: unknown): T[] =>
      Array.isArray(result) && Array.isArray(result[0])
        ? (result[0] as T[])
        : Array.isArray(result)
          ? (result as T[])
          : [];
    const markets = changed<{ id: string; market_id: string }>(
      await this.markets.query(
        `UPDATE "notification_schema"."telegram_markets"
            SET "group_id" = $2, "updatedAt" = now()
          WHERE "group_id" = $1 AND "is_deleted" = false
        RETURNING "id", "market_id"`,
        [oldChatId, newChatId],
      ),
    );
    // Navbatdagi (`pending`) xabarlar yangi id'ga va darhol muddati keladi.
    // `sending` — boshqa urinish ICHIDA (masalan throttle kutishida): faqat
    // `chat_id` yangilanadi, holatiga TEGILMAYDI — u o'z urinishini o'zi
    // yakunlaydi (aks holda ikkinchi ishchi ham olib, xabar ikki marta ketardi).
    const outbox = changed<{ id: string }>(
      await this.markets.query(
        `UPDATE "notification_schema"."telegram_outbox"
            SET "chat_id" = $2,
                "next_attempt_at" = CASE WHEN "status" = 'pending' THEN now() ELSE "next_attempt_at" END,
                "updated_at" = CASE WHEN "status" = 'pending' THEN now() ELSE "updated_at" END
          WHERE "chat_id" = $1 AND "status" IN ('pending', 'sending')
        RETURNING "id"`,
        [oldChatId, newChatId],
      ),
    );
    // Eski (oddiy guruh) kartalari supergroup'da tahrirlanmaydi (message_id
    // yaroqsiz) — o'chiriladi: keyingi holatda kerak bo'lsa yangi karta.
    // Hali yuborilmagan band qilishlar (message_id NULL, BOT-3 #4) —
    // xabar yangi id'ga ketadi, shuning uchun qator ham ko'chadi.
    await this.markets.query(
      `DELETE FROM "notification_schema"."telegram_order_cards"
        WHERE "chat_id" = $1 AND "message_id" IS NOT NULL`,
      [oldChatId],
    );
    await this.markets.query(
      `UPDATE "notification_schema"."telegram_order_cards" c
          SET "chat_id" = $2
        WHERE c."chat_id" = $1 AND c."message_id" IS NULL
          AND NOT EXISTS (
                SELECT 1 FROM "notification_schema"."telegram_order_cards" n
                 WHERE n."order_id" = c."order_id" AND n."chat_id" = $2)`,
      [oldChatId, newChatId],
    );
    for (const row of markets) {
      await this.activityLog.log({
        entity_type: 'TelegramMarket',
        entity_id: String(row.id),
        action: 'notification.tg_group_migrated',
        metadata: {
          from_group_id: oldChatId,
          to_group_id: newChatId,
          market_id: String(row.market_id),
        },
      });
    }
    await this.branchTelegram()
      ?.migrate(oldChatId, newChatId)
      .catch((error: unknown) =>
        this.logger.warn(
          `filial guruhi ${oldChatId} ko'chirilmadi: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    if (markets.length || outbox.length) {
      this.logger.warn(
        `Telegram guruh ${oldChatId} supergroup'ga aylandi → ${newChatId}: ${markets.length} ulanish, ${outbox.length} navbatdagi xabar ko'chirildi`,
      );
    }
    return { markets: markets.length, outbox: outbox.length };
  }

  /**
   * Bot qayta `member` / `administrator`:
   *  - shaxsiy chat (`/start` ham) — blok olib tashlanadi (eski sessiya belgisi ham);
   *  - guruh — faqat huquq olingani uchun (`blocked_on_send`, «not enough
   *    rights») nofaol bo'lgan ulanish qayta FAOL (huquq qaytdi). Chiqarilgan
   *    (`kicked` / `left`) ulanish avvalgidek admin / qayta ulash orqali.
   */
  async markActive(chatId: string, botSlug: string): Promise<void> {
    if (BotChannelService.isGroupChat(chatId)) {
      await this.reactivateGroup(chatId);
      return;
    }
    // Bir marta qayta urinish: yo'qolgan blok olib tashlash odamni DM'dan
    // uzib qo'yadi (zaxira — 30 kunlik sinov, TelegramDmService).
    const unblock = () =>
      this.markets.query<unknown>(
        `DELETE FROM "notification_schema"."telegram_blocked_chats"
          WHERE "chat_id" = $1
        RETURNING "chat_id"`,
        [chatId],
      );
    const deleted: unknown = await unblock().catch(() => unblock());
    const rows = Array.isArray(deleted)
      ? Array.isArray(deleted[0])
        ? (deleted[0] as unknown[])
        : deleted
      : [];
    const session = await this.sessions.load(chatId, botSlug);
    if (session.state.blocked_at) {
      await this.sessions.update(chatId, botSlug, (current) => {
        const state = { ...current.state };
        delete state.blocked_at;
        return { state };
      });
    }
    if (!rows.length && !session.state.blocked_at) return;
    await this.activityLog.log({
      entity_type: 'TelegramChat',
      entity_id: chatId,
      action: 'notification.tg_channel_active',
      metadata: { chat_type: 'private' },
    });
  }

  private async reactivateGroup(chatId: string): Promise<void> {
    await this.branchTelegram()
      ?.reactivate(chatId)
      .catch((error: unknown) =>
        this.logger.warn(
          `filial guruhi ${chatId} qayta yoqilmadi: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    const rows = await this.markets.query(
      `UPDATE "notification_schema"."telegram_markets"
          SET "is_active" = true, "inactive_reason" = NULL,
              "inactive_at" = NULL, "updatedAt" = now()
        WHERE "group_id" = $1 AND "is_deleted" = false AND "is_active" = false
          AND "inactive_reason" = 'blocked_on_send'
      RETURNING "id", "market_id"`,
      [chatId],
    );
    const changed = (
      Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : rows
    ) as Array<{ id: string; market_id: string }>;
    for (const row of Array.isArray(changed) ? changed : []) {
      await this.activityLog.log({
        entity_type: 'TelegramMarket',
        entity_id: String(row.id),
        action: 'notification.tg_channel_active',
        metadata: { group_id: chatId, market_id: String(row.market_id) },
      });
    }
    if (Array.isArray(changed) && changed.length) {
      this.logger.log(
        `Telegram guruh ${chatId}: bot huquqi qaytdi — ${changed.length} ta ulanish qayta faol`,
      );
    }
  }

  private async alertAdmins(
    chatId: string,
    reason: ChannelInactiveReason,
    rows: Array<{ id: string; market_id: string }>,
  ): Promise<void> {
    try {
      // NotificationInboxService → NotificationServiceService → outbox →
      // shu servis: DI halqasi bo'lmasligi uchun chaqiruv paytida olinadi.
      const inbox = this.moduleRef.get(NotificationInboxService, {
        strict: false,
      });
      const markets = [...new Set(rows.map((row) => String(row.market_id)))];
      await inbox.dispatch({
        type: 'telegram.channel_inactive',
        category: NotificationCategory.SYSTEM,
        title: 'Telegram guruhi nofaol',
        body: `Bot guruhdan chiqarildi yoki bloklandi (${reason}). Marketlar: ${markets.join(', ')}. Guruhni qayta ulang (Bildirishnomalar → Telegram guruhlari).`,
        roles: ['admin', 'superadmin'],
        // «Bildirishnomalar → Telegram guruhlari» (FE `canViewNotifications`:
        // superadmin va admin — aynan shu qabul qiluvchilar).
        link: ADMIN_TELEGRAM_GROUPS_LINK,
        group_key: `telegram:channel_inactive:${chatId}`,
        data: { chat_id: chatId, market_ids: markets, reason },
      } as never);
    } catch (error) {
      this.logger.error(
        `telegram.channel_inactive admin xabari yuborilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await this.alertMarkets(chatId, reason, rows);
  }

  /**
   * (BOT-3 #6) Market EGASIGA ham (in-app + shaxsiy Telegram): guruhga
   * kartalar endi bormaydi. Huquq olingan bo'lsa — qaytarilgach o'zi qayta
   * yoqiladi; chiqarilgan bo'lsa — botni qo'shib, kabinetdan qayta ulash.
   */
  private async alertMarkets(
    chatId: string,
    reason: ChannelInactiveReason,
    rows: Array<{ id: string; market_id: string }>,
  ): Promise<void> {
    try {
      const inbox = this.moduleRef.get(NotificationInboxService, {
        strict: false,
      });
      const markets = [...new Set(rows.map((row) => String(row.market_id)))];
      await inbox.dispatch({
        type: 'telegram.market_channel_inactive',
        category: NotificationCategory.SYSTEM,
        title: 'Telegram guruhingiz nofaol',
        body:
          reason === 'blocked_on_send'
            ? "Bot guruhga xabar yubora olmayapti (huquqi olingan). Botga xabar yuborish huquqini qaytaring — odatda guruh bir necha daqiqada o'zi qayta yoqiladi; yoqilmasa — kabinetdan guruhni qayta ulang yoki adminga yozing."
            : "Bot guruhdan chiqarilgan — buyurtma kartalari guruhga bormaydi. Botni guruhga qo'shing va kabinetdan guruhni qayta ulang.",
        recipient_ids: markets,
        // «Profil» → «Telegram guruhi» kartasi (market o'z guruhini qayta
        // ulaydi); `/profile` hamma rolga ochiq, kartani market ko'radi.
        link: MARKET_TELEGRAM_GROUPS_LINK,
        group_key: `telegram:market_channel_inactive:${chatId}`,
        data: { chat_id: chatId, reason },
      });
    } catch (error) {
      this.logger.error(
        `telegram.market_channel_inactive xabari yuborilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
