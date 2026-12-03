import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { rmqSend } from '@app/common';

/**
 * Carrier ogohlantirishlari uchun admin Telegram guruhi — hamkor webhook
 * ogohlantirishlari (`IntegrationServiceService.sendAdminNotification`) bilan
 * AYNI kanal: `notification.send` → `NOTIFICATION_ADMIN_GROUP_ID`
 * (yoki `TELEGRAM_ADMIN_GROUP_ID`).
 *
 * Best-effort: guruh sozlanmagan yoki xizmat javob bermasa `false` — chaqiruvchi
 * ish oqimi hech qachon yiqilmaydi. Xabarda sir (kalit, token) bo'lmasin.
 */
@Injectable()
export class CarrierAdminNotifier {
  private readonly logger = new Logger(CarrierAdminNotifier.name);

  constructor(
    @Inject('NOTIFICATION') private readonly notificationClient: ClientProxy,
  ) {}

  groupId(): string {
    return (
      process.env.NOTIFICATION_ADMIN_GROUP_ID ||
      process.env.TELEGRAM_ADMIN_GROUP_ID ||
      ''
    );
  }

  /** Guruh sozlanganmi (sozlanmagan bo'lsa ogohlantirishni «band» qilmaymiz). */
  isConfigured(): boolean {
    return !!this.groupId();
  }

  async send(message: string): Promise<boolean> {
    const groupId = this.groupId();
    if (!groupId) {
      return false;
    }
    try {
      await rmqSend(
        this.notificationClient,
        { cmd: 'notification.send' },
        {
          group_id: groupId,
          message,
          token: process.env.TELEGRAM_BOT_TOKEN || undefined,
        },
        { timeoutMs: 5000, retries: 0 },
      );
      return true;
    } catch (error) {
      this.logger.warn(
        `carrier: admin Telegram xabari yuborilmadi: ${
          (error as Error)?.message ?? String(error)
        }`,
      );
      return false;
    }
  }
}
