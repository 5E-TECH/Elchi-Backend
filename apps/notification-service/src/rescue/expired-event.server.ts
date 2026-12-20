import { Logger } from '@nestjs/common';
import { ServerRMQ, type RmqOptions } from '@nestjs/microservices';
import { notificationRescuedTotal } from '../bot/bot-metrics';
import { TELEGRAM_ORDER_STATUS_PATTERN } from '../bot/cards/order-card-sync.service';

/**
 * Order / finance / logistics outbox'i shularni javob kutmasdan (`emit`)
 * yuboradi: navbatda muddati o'tsa yuboruvchi bilmaydi va xabar yo'qolardi.
 * Ikkalasi ham takrorga chidamli: dispatch — `notification_dispatch_keys`,
 * karta — joriy holat bo'yicha belgi.
 */
const RESCUED_PATTERNS: ReadonlySet<string> = new Set([
  'notification.dispatch',
  TELEGRAM_ORDER_STATUS_PATTERN,
]);

const LOG_EVERY_MS = 60_000;

interface DeadLetter {
  content: Buffer;
  properties?: {
    replyTo?: string;
    headers?: Record<string, unknown>;
  };
}

const cmdOf = (content: Buffer): string | null => {
  try {
    const { pattern } = JSON.parse(content.toString()) as {
      pattern?: { cmd?: unknown } | string;
    };
    const cmd = typeof pattern === 'string' ? pattern : pattern?.cmd;
    return typeof cmd === 'string' ? cmd : null;
  } catch {
    return null;
  }
};

/**
 * `notification_queue_rescue` iste'molchisi (`RmqService.setupRescueQueue`).
 * Umumiy navbatda 60 s (`RMQ_RPC_TTL_MS`) kutib qolgan yoki servis o'chiq
 * paytda eskirgan bildirishnoma hodisasi shu yerda o'z handler'i bilan
 * bajariladi (24 soat ichida). Vaqtinchalik xato bergani ham
 * (`RmqService.retryLater`) bir daqiqadan keyin shu navbatga tushadi.
 *
 * Qolgani jim tashlanadi (asl nusxasi DLQ'da turadi):
 *  - `replyTo` bor — so'ragan tomon xatoni allaqachon ko'rgan, kech bajarilgan
 *    amal (masalan qo'lda yuborish) kutilmagan bo'lardi;
 *  - rad etilgan (`rejected`) — handler uni ko'rib bo'lgan;
 *  - boshqa buyruqlar.
 */
export class ExpiredEventServer extends ServerRMQ {
  private readonly log = new Logger(ExpiredEventServer.name);
  private rescued = 0;
  private loggedAt = 0;

  constructor(options: Required<RmqOptions>['options']) {
    super(options);
  }

  /** Qayta bajariladigan buyruq nomi yoki `null`. */
  static rescuable(message: DeadLetter): string | null {
    const { replyTo, headers } = message.properties ?? {};
    if (replyTo) return null;
    const deaths = headers?.['x-death'] as Array<{ reason?: string }>;
    if (!Array.isArray(deaths) || deaths[0]?.reason !== 'expired') return null;
    const cmd = cmdOf(message.content);
    return cmd && RESCUED_PATTERNS.has(cmd) ? cmd : null;
  }

  override async handleMessage(
    ...[message, channel]: Parameters<ServerRMQ['handleMessage']>
  ): Promise<void> {
    if (!message) return;
    const cmd = ExpiredEventServer.rescuable(message as DeadLetter);
    if (!cmd) {
      (channel as { ack: (message: unknown) => void }).ack(message);
      return;
    }
    notificationRescuedTotal.inc({ pattern: cmd });
    this.rescued += 1;
    if (Date.now() - this.loggedAt >= LOG_EVERY_MS) {
      this.loggedAt = Date.now();
      this.log.warn(
        `eskirgan yoki qayta urinilayotgan bildirishnoma bajarilmoqda: ${cmd} (ishga tushgandan beri ${this.rescued} ta)`,
      );
    }
    return super.handleMessage(message, channel);
  }
}
