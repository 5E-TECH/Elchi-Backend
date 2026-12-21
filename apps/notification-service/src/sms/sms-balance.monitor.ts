import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  NotificationCategory,
  endOfTashkentDay,
  startOfTashkentDay,
} from '@app/common';
import { NotificationInboxService } from '../notification-inbox.service';
import { SmsConfigService } from './sms-config.service';
import { SmsOutboxScheduler } from './sms-outbox.scheduler';
import { SmsOutboxService } from './sms-outbox.service';
import { SmsProviderRegistry } from './sms-provider.registry';
import {
  SMS_SENDER_PROFILES,
  SmsProviderError,
  SmsSenderProfile,
} from './sms.port';

type AlertType = 'sms.balance_low' | 'sms.account_error' | 'sms.dlr_missing';
type AlertResult = 'alerted' | 'already_alerted';

/**
 * DLR ogohlantirishi uchun eng kam namuna: shuncha SMS qabul qilingan-u, birortasiga
 * hisobot kelmagan bo'lsa — tasodif emas (webhook buzilgan).
 */
export const SMS_DLR_ALERT_MIN_ACCEPTED = 10;

const PROFILE_LABEL: Record<SmsSenderProfile, string> = {
  default: 'asosiy',
  otp: 'OTP',
};

const money = (value: number) => value.toLocaleString('uz-UZ');

/**
 * «SMS sozlamalari» sahifasi (FE `/notifications/sms`, `canSendNotifications`:
 * FAQAT superadmin va admin). Havola faqat shu rollarga beriladi —
 * `SMS_ALERT_RECIPIENT_IDS` dagi boshqa rol bu sahifani ocha olmaydi.
 */
export const SMS_SETTINGS_LINK = '/notifications/sms';

/** Ogohlantirishni oladigan rollar — havola faqat shularga. */
const SMS_ALERT_ROLES = ['superadmin', 'admin'];

/** `inbox.dispatch` javobidagi qator yozilgan qabul qiluvchilar. */
const dispatchedRecipientIds = (response: unknown): Set<string> => {
  const ids = (response as { data?: { recipient_ids?: unknown } } | null)?.data
    ?.recipient_ids;
  return new Set(Array.isArray(ids) ? ids.map((id) => String(id)) : []);
};

/**
 * SMS kuzatuvi (soatiga; scheduler `balanceCheck` orqali chaqiradi). Har bir
 * holat superadmin va admin inboxiga (havola — `/notifications/sms`) va
 * `SMS_ALERT_RECIPIENT_IDS` ga (havolasiz), Toshkent kuniga BIR marta:
 *
 * - `sms.balance_low` (8auPBa1O #7) — akkaunt balansi `SMS_BALANCE_ALERT_THRESHOLD`
 *   dan past. 2026-12-19 (BE-9): ikkala akkaunt (asosiy va OTP), ilgari faqat asosiy.
 * - `sms.account_error` (BE-9) — akkauntga ulanib bo'lmadi (login/parol, ruxsat)
 *   yoki akkaunt kiritilmagan-u, shu akkaunt orqali SMS navbatda kutib turibdi.
 *   Ilgari bu xato faqat logda qolardi. Akkaunt yo'q va navbat bo'sh — jim
 *   (SMS hali ishga tushirilmagan yoki OTP ataylab o'chiq).
 * - `sms.dlr_missing` (BE-8) — oxirgi sutkada provayder SMS'larni qabul qilgan,
 *   lekin birortasiga yetkazish hisoboti kelmagan (webhook manzili/tokeni).
 */
@Injectable()
export class SmsBalanceMonitor implements OnModuleInit {
  private readonly logger = new Logger(SmsBalanceMonitor.name);
  private readonly lastAlertDay = new Map<AlertType, number>();

  constructor(
    private readonly sms: SmsConfigService,
    private readonly config: ConfigService,
    private readonly registry: SmsProviderRegistry,
    private readonly scheduler: SmsOutboxScheduler,
    private readonly inbox: NotificationInboxService,
    private readonly outbox: SmsOutboxService,
  ) {}

  onModuleInit() {
    this.scheduler.balanceCheck = () => this.check();
  }

  async check(
    now = new Date(),
  ): Promise<'skipped' | 'ok' | 'alerted' | 'already_alerted'> {
    if (!this.sms.enabled) return 'skipped';
    const threshold = this.sms.balanceAlertThreshold;
    const low: Array<{
      profile: SmsSenderProfile;
      provider: string;
      balance: number;
    }> = [];
    const broken: Array<{ profile: SmsSenderProfile; reason: string }> = [];

    for (const profile of SMS_SENDER_PROFILES) {
      const adapter = await this.registry.resolve(profile);
      if (!adapter) {
        // Akkaunt kiritilmagani — faqat shu akkaunt orqali SMS KUTIB turgan
        // bo'lsa muammo. Prod'da SMS_ENABLED yoqiq, lekin akkaunt hali yo'q va
        // hech narsa navbatga tushmaydi — har kuni bo'sh CRITICAL yubormaylik.
        const waiting = await this.outbox.countWaiting(profile);
        if (waiting > 0) {
          broken.push({
            profile,
            reason: `akkaunt kiritilmagan, ${waiting} ta SMS navbatda`,
          });
        }
        continue;
      }
      let balance: number | null;
      try {
        balance = await adapter.getBalance();
      } catch (error) {
        if (error instanceof SmsProviderError && error.kind === 'account') {
          broken.push({ profile, reason: error.message });
        } else {
          // Tarmoq/5xx — vaqtinchalik; keyingi soatda yana tekshiriladi.
          this.logger.warn(
            `SMS balansi (${profile}) o'qilmadi: ${(error as Error).message}`,
          );
        }
        continue;
      }
      if (threshold !== null && balance !== null && balance < threshold) {
        low.push({ profile, provider: adapter.provider, balance });
      }
    }

    const results: AlertResult[] = [];
    if (broken.length) {
      results.push(
        await this.alertOnce(now, 'sms.account_error', {
          title: 'SMS akkaunti ishlamayapti',
          body: `${broken
            .map(
              ({ profile, reason }) => `${PROFILE_LABEL[profile]}: ${reason}`,
            )
            .join(
              '; ',
            )}. SMS'lar navbatda kutib turibdi — Sozlamalar → SMS akkauntini tekshiring (24 soatdan keyin bekor bo'ladi).`,
          data: { profiles: broken.map(({ profile }) => profile) },
        }),
      );
    }
    if (low.length && threshold !== null) {
      results.push(
        await this.alertOnce(now, 'sms.balance_low', {
          title: 'SMS balansi tugayapti',
          body: `${low
            .map(
              ({ profile, provider, balance }) =>
                `${provider} (${PROFILE_LABEL[profile]}) balansi: ${money(balance)} so'm`,
            )
            .join(
              '; ',
            )} (chegara ${money(threshold)}). To'ldirilmasa SMS va OTP to'xtaydi.`,
          data: {
            provider: low[0].provider,
            balance: Math.min(...low.map(({ balance }) => balance)),
            threshold,
            accounts: low,
          },
        }),
      );
    }

    const dlr = await this.outbox.dlrHealth(now);
    if (dlr.accepted >= SMS_DLR_ALERT_MIN_ACCEPTED && dlr.reported === 0) {
      results.push(
        await this.alertOnce(now, 'sms.dlr_missing', {
          title: 'SMS yetkazish hisobotlari kelmayapti',
          body: `Oxirgi sutkada provayder ${dlr.accepted} ta SMS'ni qabul qildi, lekin birortasiga yetkazish hisoboti kelmadi. Webhook manzili (SMS_DLR_CALLBACK_URL) yoki tokenini tekshiring — aks holda «yetkazildi» holati ko'rinmaydi.`,
          data: { accepted: dlr.accepted },
        }),
      );
    }

    if (results.includes('alerted')) return 'alerted';
    if (results.includes('already_alerted')) return 'already_alerted';
    return 'ok';
  }

  private async alertOnce(
    now: Date,
    type: AlertType,
    message: { title: string; body: string; data: Record<string, unknown> },
  ): Promise<AlertResult> {
    const day = startOfTashkentDay(now).getTime();
    if (this.lastAlertDay.get(type) === day) return 'already_alerted';
    // Toshkent sanasi 'YYYY-MM-DD': kun oxiri (18:59:59.999Z) UTC'da ham shu sana.
    const dayKey = endOfTashkentDay(now).toISOString().slice(0, 10);
    const recipientIds = String(
      this.config.get('SMS_ALERT_RECIPIENT_IDS') ?? '',
    )
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^\d+$/.test(id));
    const base = {
      type,
      category: NotificationCategory.SYSTEM,
      title: message.title,
      body: message.body,
      // (8auPBa1O TC13) Tur katalogda (libs/common notification-types) —
      // aks holda dispatch 400 bilan yiqilib, ogohlantirish umuman yetmasdi.
      group_key: `${type.replace('.', ':')}:${dayKey}`,
      data: { day: dayKey, ...message.data },
    };
    // Superadmin va admin — «SMS sozlamalari» havolasi bilan.
    const sent = dispatchedRecipientIds(
      await this.inbox.dispatch({
        ...base,
        roles: SMS_ALERT_ROLES,
        link: SMS_SETTINGS_LINK,
      }),
    );
    // `SMS_ALERT_RECIPIENT_IDS` — boshqa rol ham bo'lishi mumkin: havolasiz
    // (sahifa unga yopiq). Superadmin / admin bo'lib yuqorida olgan — qayta
    // yuborilmaydi (ikkinchi push va havolasiz qator bo'lmasin).
    const extra = recipientIds.filter((id) => !sent.has(id));
    if (extra.length) {
      try {
        await this.inbox.dispatch({ ...base, recipient_ids: extra });
      } catch (error) {
        // Asosiy auditoriya oldi — kun belgilanadi (ertaga qayta urinadi).
        this.logger.warn(
          `SMS ogohlantirishi (${type}) qo'shimcha qabul qiluvchilarga yuborilmadi: ${(error as Error).message}`,
        );
      }
    }
    this.lastAlertDay.set(type, day);
    this.logger.warn(`SMS ogohlantirishi (${type}): ${message.body}`);
    return 'alerted';
  }
}
