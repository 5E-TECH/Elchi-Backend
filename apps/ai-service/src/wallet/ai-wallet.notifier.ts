import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import {
  NotificationCategory,
  NotificationChannel,
  NotificationPriority,
  rmqSend,
} from '@app/common';

const NOTIFY_TIMEOUT_MS = 3_000;
const IDENTITY_TIMEOUT_MS = 3_000;
/** Bitta marketga xabar oladigan operatorlar (faol) chegarasi. */
const MAX_OPERATORS = 50;

/** «1 250 000 so'm». */
export function sumText(value: number): string {
  const n = Math.round(Number.isFinite(value) ? value : 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}${String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;
}

/** «05.01.2027» (Toshkent). */
function tashkentDate(isoValue: string): string {
  const d = new Date(new Date(isoValue).getTime() + 5 * 60 * 60 * 1000);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
}

export type AiWalletMarketEvent =
  | { kind: 'topup'; amount: number; balance: number; price: number }
  | { kind: 'low_balance'; balance: number; price: number }
  | { kind: 'empty'; balance: number; price: number }
  | { kind: 'mode'; mode: 'off' | 'prepaid' | 'cashbox'; price: number }
  | { kind: 'legacy_cutoff'; cutoff: string };

/** Hodisa → sarlavha, matn, muhimlik (oddiy matn, PII yo'q). */
export function marketEventText(e: AiWalletMarketEvent): {
  type: string;
  title: string;
  body: string;
  priority: NotificationPriority;
} {
  const per = 'price' in e && e.price > 0 ? Math.floor(e.price) : 0;
  const left = (balance: number) =>
    per > 0 ? ` (≈${Math.floor(balance / per)} ta buyurtma)` : '';
  switch (e.kind) {
    case 'topup':
      return {
        type: 'ai.wallet.topup',
        title: "💳 AI balansi to'ldirildi",
        body: `Qo'shildi: ${sumText(e.amount)}. Hozirgi balans: ${sumText(e.balance)}${left(e.balance)}.`,
        priority: NotificationPriority.NORMAL,
      };
    case 'low_balance':
      return {
        type: 'ai.wallet.low_balance',
        title: '⚠️ AI balansi kam qoldi',
        body: `Qoldi: ${sumText(e.balance)}${left(e.balance)}. Balans tugasa AI orqali buyurtma to'xtaydi — to'ldirish uchun administrator bilan bog'laning.`,
        priority: NotificationPriority.HIGH,
      };
    case 'empty':
      return {
        type: 'ai.wallet.empty',
        title: '💳 AI balansi tugadi',
        body: `AI orqali buyurtma yaratish to'xtadi (qoldi: ${sumText(e.balance)}, har buyurtma ${sumText(e.price)}). Balansni to'ldiring yoki buyurtmani qo'lda yarating.`,
        priority: NotificationPriority.HIGH,
      };
    case 'mode':
      if (e.mode === 'off') {
        return {
          type: 'ai.wallet.mode',
          title: "🤖 AI o'chirildi",
          body: "AI orqali buyurtma yaratish o'chirildi. Buyurtmani qo'lda yaratishingiz mumkin.",
          priority: NotificationPriority.NORMAL,
        };
      }
      return {
        type: 'ai.wallet.mode',
        title: '🤖 AI yoqildi',
        body:
          e.mode === 'prepaid'
            ? `Rejim: oldindan to'lov. Har yaratilgan AI buyurtmadan ${sumText(e.price)} AI balansidan yechiladi. Balans: /ai`
            : `Rejim: kassadan yechish. Har yaratilgan AI buyurtma ${sumText(e.price)} — kun oxirida (00:00) market kassasidan bitta summa bo'lib yechiladi.`,
        priority: NotificationPriority.NORMAL,
      };
    case 'legacy_cutoff':
      return {
        type: 'ai.wallet.legacy_cutoff',
        title: "ℹ️ AI buyurtma pullik bo'ladi",
        body: `${tashkentDate(e.cutoff)} dan AI orqali buyurtma pullik bo'ladi. Davom ettirish uchun administrator bilan bog'laning — aks holda shu sanadan AI o'chadi. Holat: /ai`,
        priority: NotificationPriority.HIGH,
      };
  }
}

/**
 * AI hamyon bildirishnomalari (ega 2026-12-06): market va uning faol
 * operatorlariga — kabinet (in-app, realtime) va Telegram shaxsiy chati
 * (`notification.dispatch`, `channels` TELEGRAM, guruh nishonisiz → DM).
 * Superadminga — kunlik «kam balans» ro'yxati.
 *
 * ⚠️ Fire-and-forget: xato faqat WARN, pul oqimiga ta'sir qilmaydi;
 * `retries: 0` — ikki marta ketmasin («bir marta» kafolati DB belgilarida).
 */
@Injectable()
export class AiWalletNotifier {
  private readonly logger = new Logger(AiWalletNotifier.name);

  constructor(
    @Optional()
    @Inject('NOTIFICATION')
    private readonly notification?: ClientProxy,
    @Optional() @Inject('IDENTITY') private readonly identity?: ClientProxy,
  ) {}

  /** Market + faol operatorlari id'lari (operatorlarni olib bo'lmasa — faqat market). */
  private async recipients(marketId: string): Promise<string[]> {
    const ids = new Set<string>([marketId]);
    if (!this.identity) return [...ids];
    try {
      const response: unknown = await firstValueFrom(
        this.identity
          .send(
            { cmd: 'identity.market_operator.find_by_market' },
            {
              market_id: marketId,
              query: { status: 'active', page: 1, limit: MAX_OPERATORS },
            },
          )
          .pipe(timeout(IDENTITY_TIMEOUT_MS)),
      );
      const data = (response as { data?: unknown } | null)?.data;
      const rows = Array.isArray(data)
        ? data
        : Array.isArray((data as { data?: unknown } | null)?.data)
          ? (data as { data: unknown[] }).data
          : Array.isArray((data as { items?: unknown } | null)?.items)
            ? (data as { items: unknown[] }).items
            : [];
      for (const row of rows as Array<{ id?: unknown }>) {
        const id =
          typeof row?.id === 'string' || typeof row?.id === 'number'
            ? String(row.id)
            : '';
        if (/^\d{1,19}$/.test(id)) ids.add(id);
      }
    } catch (error) {
      this.logger.warn(
        `ai_wallet_notify: market ${marketId} operatorlari olinmadi — faqat marketga: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return [...ids];
  }

  async market(marketId: string, event: AiWalletMarketEvent): Promise<void> {
    if (!this.notification) return;
    const text = marketEventText(event);
    try {
      const recipientIds = await this.recipients(marketId);
      await rmqSend(
        this.notification,
        { cmd: 'notification.dispatch' },
        {
          recipient_ids: recipientIds,
          type: text.type,
          category: NotificationCategory.FINANCE,
          priority: text.priority,
          title: text.title,
          body: text.body,
          channels: [
            NotificationChannel.IN_APP,
            NotificationChannel.REALTIME,
            NotificationChannel.TELEGRAM,
          ],
          data: { market_id: marketId, kind: event.kind },
        },
        { timeoutMs: NOTIFY_TIMEOUT_MS, retries: 0 },
      );
    } catch (error) {
      this.logger.warn(
        `ai_wallet_notify_failed market=${marketId} kind=${event.kind}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Superadmin: kam / tugagan balansli marketlar (kuniga bir marta). */
  async superadminDigest(
    rows: Array<{ market_id: string; balance_uzs: number; empty: boolean }>,
  ): Promise<void> {
    if (!this.notification || !rows.length) return;
    const empty = rows.filter((r) => r.empty).length;
    const lines = rows
      .slice(0, 30)
      .map(
        (r) =>
          `#${r.market_id}: ${sumText(r.balance_uzs)}${r.empty ? ' — tugagan' : ''}`,
      );
    try {
      await rmqSend(
        this.notification,
        { cmd: 'notification.dispatch' },
        {
          roles: ['superadmin'],
          type: 'ai.wallet.digest',
          category: NotificationCategory.FINANCE,
          priority: NotificationPriority.NORMAL,
          title: `AI balansi: ${rows.length} ta marketda kam (${empty} tasida tugagan)`,
          body: [
            ...lines,
            ...(rows.length > 30 ? [`… yana ${rows.length - 30} ta`] : []),
          ].join('\n'),
          channels: [NotificationChannel.IN_APP, NotificationChannel.REALTIME],
          data: { markets: rows.slice(0, 100) },
        },
        { timeoutMs: NOTIFY_TIMEOUT_MS, retries: 0 },
      );
    } catch (error) {
      this.logger.warn(
        `ai_wallet_digest_failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
