import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { NotificationCategory, rmqSend } from '@app/common';
import { Notification } from '../entities/notification.entity';
import { SmsConfigService } from './sms-config.service';
import { SmsConsentService } from './sms-consent.service';
import { SmsBlockedError } from './sms-gate.service';
import { SmsDuplicateError, SmsOutboxService } from './sms-outbox.service';
import { SmsProviderRegistry } from './sms-provider.registry';
import { normalizeSmsPhone } from './sms-phone.util';
import { plainSmsText } from './sms-segments.util';

/**
 * `no_provider` (uFmUS86e) — SMS o'chirilgan (SMS_ENABLED=false) yoki provayder
 * akkaunti yo'q: so'ralgan kanal umuman ketmaydi, DB'da ham, javobda ham
 * shunday ko'rinadi (sabab `sms_reason` da).
 */
export type SmsChannelStatus =
  'queued' | 'partial' | 'skipped' | 'blocked' | 'no_provider';

export interface SmsChannelResult {
  sms: number;
  sms_status: SmsChannelStatus;
  sms_reason?: string;
  sms_skipped?: number;
}

export interface UserContact {
  id: string;
  phone_number: string | null;
  role: string | null;
  language: string | null;
  /** (rCFZAmOz) Shaxsiy Telegram chat id — bot orqali ulangan bo'lsa. */
  telegram_id?: string | null;
}

/**
 * SMS'ga sig'adigan qisqa matn — sarlavha + tana.
 * (2026-12-19 audit BE-12) Bildirishnoma → SMS matni: emoji va tipografik
 * belgilar tozalanadi (aks holda butun xabar UCS-2 — 70 belgi/bo'lak), uzunlik
 * 3 ta GSM-7 bo'lagi (459 belgi) bilan cheklanadi. Ilgari 640 belgi UCS-2 da
 * 10 bo'lakka yetardi.
 */
export const SMS_NOTIFICATION_MAX_CHARS = 459;
export const smsText = (row: Notification) => {
  const text = plainSmsText(
    [row.title, row.body].filter((part) => part && part.trim()).join(': '),
  );
  return text.length <= SMS_NOTIFICATION_MAX_CHARS
    ? text
    : `${text.slice(0, SMS_NOTIFICATION_MAX_CHARS - 3).trimEnd()}...`;
};

/**
 * Umumiy dispatch → SMS kanali (3fRbyadQ #6/#7) va CRITICAL push eskalatsiyasi
 * (Jht84wGp #8).
 */
@Injectable()
export class SmsDispatchService {
  private readonly logger = new Logger(SmsDispatchService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notifications: Repository<Notification>,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    private readonly config: SmsConfigService,
    private readonly outbox: SmsOutboxService,
    private readonly registry: SmsProviderRegistry,
    /** (9D1Gl9MS) Kampaniya SMS kanali — reklama rozilik darvozasi. */
    @Optional() private readonly consent?: SmsConsentService,
  ) {}

  /** SMS so'ralgan dispatch uchun OLDINDAN tekshiruv: fan-out XATO bo'lsin, kesilmasin. */
  assertFanout(recipients: number) {
    if (recipients > this.config.maxFanout) {
      throw new SmsBlockedError(
        'fanout_exceeded',
        `SMS qabul qiluvchilar soni ${recipients} — chegara ${this.config.maxFanout} (SMS_MAX_FANOUT). Dispatch yuborilmadi.`,
        { requested: recipients, max: this.config.maxFanout },
      );
    }
  }

  async contacts(ids: string[]): Promise<Map<string, UserContact>> {
    const map = new Map<string, UserContact>();
    if (!ids.length) return map;
    const res = await rmqSend<{ data?: UserContact[] } | UserContact[]>(
      this.identityClient,
      { cmd: 'identity.user.contacts_by_ids' },
      { ids },
    );
    const list = Array.isArray(res) ? res : (res?.data ?? []);
    for (const contact of list) map.set(String(contact.id), contact);
    return map;
  }

  /**
   * Inbox qatorlari uchun SMS navbatga (dispatch tranzaksiyasi ichida). Natija
   * har qatorning `delivery.sms` iga DB'da yoziladi — logga emas.
   */
  async queueForNotifications(
    rows: Notification[],
    manager: EntityManager,
    options: { messageClass?: 'promo' } = {},
  ): Promise<SmsChannelResult> {
    const ids = rows.map((row) => row.id);
    if (!this.config.enabled) {
      await this.patch(manager, ids, {
        sms: 'no_provider',
        sms_reason: 'sms_disabled',
      });
      return { sms: 0, sms_status: 'no_provider', sms_reason: 'sms_disabled' };
    }
    if (!(await this.registry.hasAccount('default'))) {
      await this.patch(manager, ids, {
        sms: 'no_provider',
        sms_reason: 'provider_not_configured',
      });
      return {
        sms: 0,
        sms_status: 'no_provider',
        sms_reason: 'provider_not_configured',
      };
    }

    const contacts = await this.contacts([
      ...new Set(rows.map((row) => String(row.recipient_id))),
    ]);
    const withPhone: Notification[] = [];
    const withoutPhone: string[] = [];
    for (const row of rows) {
      const phone = normalizeSmsPhone(
        contacts.get(String(row.recipient_id))?.phone_number,
      );
      if (phone) withPhone.push(row);
      else withoutPhone.push(row.id);
    }
    await this.patch(manager, withoutPhone, {
      sms: 'skipped',
      sms_reason: 'no_phone',
    });
    if (!withPhone.length) {
      return {
        sms: 0,
        sms_status: 'skipped',
        sms_reason: 'no_phone',
        sms_skipped: rows.length,
      };
    }

    // (2026-12-19 audit BE-4) Reklama sinfi QATOR bo'yicha: mijozga (segment
    // bo'yicha qo'lda yuborilgan xabar) yoki `marketing` kategoriyasidagi SMS
    // DOIM reklama — rozilik, bekor qilish havolasi va 18:00–09:00 taqiqi
    // bilan. Ilgari bu faqat kampaniya partiyasida edi: «Xabar yuborish»
    // formasidan `include_customers` + SMS mijozlarga roziliksiz ketardi.
    const forcedPromo = options.messageClass === 'promo';
    const isPromo = (row: Notification) =>
      forcedPromo ||
      row.recipient_role === 'customer' ||
      row.category === NotificationCategory.MARKETING;
    const promoRows = withPhone.filter(isPromo);
    const transactionalRows = withPhone.filter((row) => !isPromo(row));

    // (9D1Gl9MS) Reklama: roziligi yo'qlar — `skipped/no_consent` (butun
    // partiya yiqilmaydi); qolganlari darvozadan (enqueue o'zi ham qayta
    // tekshiradi — fail-closed). Mijoz roziligi customer_id bo'yicha ham.
    let sendablePromo: Notification[] = [];
    let noConsent: string[] = [];
    if (promoRows.length) {
      if (this.consent) {
        const { allowed } = await this.consent.partition(
          promoRows.map((row) => ({
            phone: contacts.get(String(row.recipient_id))?.phone_number ?? '',
            customer_id:
              row.recipient_role === 'customer'
                ? String(row.recipient_id)
                : null,
            row,
          })),
        );
        const allowedIds = new Set(allowed.map((item) => item.row.id));
        sendablePromo = promoRows.filter((row) => allowedIds.has(row.id));
        noConsent = promoRows
          .filter((row) => !allowedIds.has(row.id))
          .map((row) => row.id);
        await this.patch(manager, noConsent, {
          sms: 'skipped',
          sms_reason: 'no_consent',
        });
      } else {
        // Rozilik servisi yo'q — reklama FAIL-CLOSED (avvalgidek `blocked`).
        noConsent = promoRows.map((row) => row.id);
        await this.patch(manager, noConsent, {
          sms: 'blocked',
          sms_reason: 'no_consent',
        });
      }
    }

    const groups: Array<{ rows: Notification[]; promo: boolean }> = [
      { rows: transactionalRows, promo: false },
      { rows: sendablePromo, promo: true },
    ].filter((group) => group.rows.length > 0);

    let queued = 0;
    let skipped = withoutPhone.length + noConsent.length;
    let failure: { status: SmsChannelStatus; reason: string } | null = null;
    for (const group of groups) {
      const outcome = await this.enqueueGroup(
        group.rows,
        group.promo,
        contacts,
        manager,
      );
      queued += outcome.queued;
      if (outcome.status !== 'queued') {
        skipped += group.rows.length;
        failure ??= { status: outcome.status, reason: outcome.reason ?? '' };
      }
    }

    if (queued === 0) {
      if (failure) {
        return {
          sms: 0,
          sms_status: failure.status,
          sms_reason: failure.reason,
        };
      }
      if (promoRows.length && !this.consent) {
        return { sms: 0, sms_status: 'blocked', sms_reason: 'no_consent' };
      }
      return {
        sms: 0,
        sms_status: 'skipped',
        sms_reason: noConsent.length ? 'no_consent' : 'no_phone',
        sms_skipped: rows.length,
      };
    }
    return {
      sms: queued,
      sms_status: skipped ? 'partial' : 'queued',
      ...(skipped ? { sms_skipped: skipped } : {}),
    };
  }

  /** Bitta sinf (xizmat yoki reklama) qatorlarini navbatga qo'yadi. */
  private async enqueueGroup(
    rows: Notification[],
    promo: boolean,
    contacts: Map<string, UserContact>,
    manager: EntityManager,
  ): Promise<{ queued: number; status: SmsChannelStatus; reason?: string }> {
    try {
      const result = await this.outbox.enqueue(
        rows.map((row) => ({
          to: contacts.get(String(row.recipient_id))?.phone_number ?? '',
          customerId:
            promo && row.recipient_role === 'customer'
              ? String(row.recipient_id)
              : null,
          text: smsText(row),
          messageClass: promo ? ('promo' as const) : ('transactional' as const),
          notificationId: row.id,
          clientMessageId: `notif-${row.id}`,
        })),
        { manager },
      );
      await this.patch(
        manager,
        rows.map((row) => row.id),
        { sms: 'queued' },
      );
      return { queued: result.queued.length, status: 'queued' };
    } catch (error) {
      if (error instanceof SmsBlockedError) {
        await this.patch(
          manager,
          rows.map((row) => row.id),
          { sms: 'blocked', sms_reason: error.reason },
        );
        return { queued: 0, status: 'blocked', reason: error.reason };
      }
      if (error instanceof SmsDuplicateError) {
        return { queued: 0, status: 'skipped', reason: 'duplicate' };
      }
      throw error;
    }
  }

  /**
   * CRITICAL push yetmadi → SMS (Jht84wGp #8). ATIGI BIR MARTA: `escalated_at`
   * bo'sh qatorlar atomik belgilanadi (UPDATE ... WHERE ... RETURNING), shu
   * qatorlarga SMS; `client_message_id = esc-<id>` UNIQUE — qayta urinish
   * ikkinchi SMS yaratmaydi (pul).
   */
  async escalate(notificationIds: string[]): Promise<number> {
    if (!notificationIds.length || !this.config.enabled) return 0;
    return this.notifications.manager.transaction(async (manager) => {
      const claimResult: unknown = await manager.query(
        `UPDATE "notification_schema"."notifications"
          SET "delivery" = COALESCE("delivery", '{}'::jsonb)
                || jsonb_build_object('escalated_at', to_jsonb(NOW()))
        WHERE "id" = ANY($1::bigint[])
          AND ("delivery"->>'escalated_at') IS NULL
        RETURNING "id", "recipient_id", "title", "body"`,
        [notificationIds],
      );
      const claimed = (
        Array.isArray(claimResult) && Array.isArray(claimResult[0])
          ? claimResult[0]
          : claimResult
      ) as Notification[];
      if (!claimed.length) return 0;
      const contacts = await this.contacts([
        ...new Set(claimed.map((row) => String(row.recipient_id))),
      ]);
      const messages = claimed
        .map((row) => ({
          row,
          phone: normalizeSmsPhone(
            contacts.get(String(row.recipient_id))?.phone_number,
          ),
        }))
        .filter((item): item is { row: Notification; phone: string } =>
          Boolean(item.phone),
        );
      const withoutPhone = claimed
        .filter((row) => !messages.some((item) => item.row.id === row.id))
        .map((row) => String(row.id));
      await this.patch(manager, withoutPhone, {
        sms: 'skipped',
        sms_reason: 'no_phone',
      });
      if (!messages.length) return 0;
      const result = await this.outbox.enqueue(
        messages.map(({ row, phone }) => ({
          to: phone,
          text: smsText(row),
          messageClass: 'transactional' as const,
          notificationId: String(row.id),
          clientMessageId: `esc-${row.id}`,
        })),
        { manager },
      );
      await this.patch(
        manager,
        messages.map(({ row }) => String(row.id)),
        { sms: 'queued', escalation: 'sms' },
      );
      return result.queued.length;
    });
  }

  private async patch(
    manager: EntityManager,
    ids: string[],
    patch: Record<string, unknown>,
  ) {
    if (!ids.length) return;
    await manager
      .getRepository(Notification)
      .createQueryBuilder()
      .update(Notification)
      .set({
        delivery: () => `COALESCE("delivery", '{}'::jsonb) || :patch::jsonb`,
      })
      .setParameter('patch', JSON.stringify(patch))
      .whereInIds(ids)
      .execute();
  }
}
