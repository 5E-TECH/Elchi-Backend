import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { lastValueFrom, timeout } from 'rxjs';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { NotificationPriority, OutboxService, Status } from '@app/common';
import { Notification } from '../entities/notification.entity';
import { PushSubscription } from '../entities/push-subscription.entity';
import {
  PushPayload,
  PushSendResult,
  WebPushService,
} from './web-push.service';
import { SmsDispatchService, UserContact } from '../sms/sms-dispatch.service';
import { pushSuppressedByPresence } from '../channels/resolve-channels';
import {
  quietWindowEnd,
  quietWindowFromContact,
} from '../preferences/quiet-hours';

/** Outbox hodisasi: notification-service o'z navbatiga yuboradi. */
export const PUSH_DELIVER_PATTERN = 'notification.push.deliver';
export const PUSH_OUTBOX_TARGET = 'NOTIFICATION';
/** Bitta outbox hodisasidagi bildirishnomalar soni (yetkazish partiyasi). */
export const PUSH_DELIVER_CHUNK = 100;
/**
 * (Jht84wGp TC6) Vaqtinchalik xato (5xx/429/tarmoq) bo'lsa jami urinishlar
 * soni. Har qayta urinish — YANGI outbox hodisasi `scheduledAt` bilan
 * (RMQ navbat TTL'iga tegilmaydi).
 */
export const PUSH_MAX_ATTEMPTS = 3;
const PUSH_RETRY_DELAYS_MS = [60_000, 5 * 60_000];
/**
 * Navbatda shundan uzoq turib qolgan push YUBORILMAYDI (inbox qatori qoladi):
 * server yoki kalit uzoq ishlamay turib tuzalganda yig'ilgan eski xabarlar
 * telefonga birdan (tunda ham) yog'ilmasin. Tinch soat bilan surilgani
 * surilgan vaqtidan hisoblanadi.
 */
export const PUSH_MAX_AGE_MS = 2 * 60 * 60_000;
/** Server kaliti hali olinmagan — hodisa shuncha vaqtdan keyin qayta keladi. */
const KEY_WAIT_MS = 5 * 60_000;
/** Yuborayotgan jarayon o'lgan bo'lsa qator shuncha vaqtdan keyin qayta olinadi. */
const STALE_SENDING_MS = 2 * 60_000;
/** Gateway onlaynlik so'rovi chegarasi — javob bo'lmasa oflayn deb hisoblanadi. */
const PRESENCE_TIMEOUT_MS = 1_500;
/** (7Ec56EIw #4) Gateway'da onlaynlik patterni (BOG'LIQLIK — gateway kartasi). */
export const PRESENCE_CHECK_PATTERN = 'realtime.presence.check';

/** `delivery.push` qiymatlari (`sending` — hozir yuborilmoqda). */
export type PushDeliveryState =
  'queued' | 'sending' | 'sent' | 'failed' | 'no_subscription' | 'skipped';

export interface PushDeliverInput {
  notification_ids?: string[];
  /** Nechanchi urinish (1 dan). */
  attempt?: number;
  /** Tinch soat tekshiruvi allaqachon o'tgan (ertalabga surilgan hodisa). */
  quiet_checked?: boolean;
  /** Navbatga qo'yilgan vaqt (ISO) — `PUSH_MAX_AGE_MS` shundan hisoblanadi. */
  queued_at?: string;
}

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
};

const idsOf = (rows: Notification[]) => rows.map((row) => row.id);

/** O'chirilgan foydalanuvchi identity javobida yo'q — unga ham yuborilmaydi. */
const isActive = (contact: UserContact | undefined): boolean =>
  !!contact && (contact.status ?? Status.ACTIVE) === (Status.ACTIVE as string);

/**
 * Push yetkazish (Jht84wGp). Dispatch faqat NAVBATGA qo'yadi (`enqueue`) va
 * javobini kutmaydi; yuborishni outbox → shu servisning `deliver` qiladi.
 *
 * Idempotent: faqat `delivery.push = 'queued'` qator BITTA so'rovda `sending`
 * ga o'tkazilib olinadi (`push_claim`) — outbox qayta ursa yoki ikki nusxa
 * birga ishlasa ham bitta hodisa uchun ikki push ketmaydi. Natija faqat shu
 * da'vo hali o'zimizniki bo'lsa yoziladi: yuborish paytida qatorga yangi
 * hodisa tushsa (yana `queued`), uning push'i yo'qolmaydi.
 */
@Injectable()
export class PushDeliveryService {
  private readonly logger = new Logger(PushDeliveryService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notifications: Repository<Notification>,
    @InjectRepository(PushSubscription)
    private readonly subscriptions: Repository<PushSubscription>,
    private readonly webPush: WebPushService,
    private readonly outbox: OutboxService,
    private readonly smsDispatch: SmsDispatchService,
    private readonly dataSource: DataSource,
    @Optional() private readonly config?: ConfigService,
    @Optional()
    @Inject('GATEWAY')
    private readonly gatewayClient?: ClientProxy,
  ) {}

  /**
   * Inbox qatorlari bilan BITTA tranzaksiyada navbatga qo'yadi (`manager`) —
   * dispatch rollback bo'lsa push ham ketmaydi.
   */
  async enqueue(
    manager: EntityManager,
    notificationIds: string[],
  ): Promise<void> {
    for (const ids of chunk(notificationIds, PUSH_DELIVER_CHUNK)) {
      await this.outbox.enqueue(
        PUSH_OUTBOX_TARGET,
        PUSH_DELIVER_PATTERN,
        { notification_ids: ids, queued_at: new Date().toISOString() },
        { manager },
      );
    }
  }

  async deliver(input: PushDeliverInput) {
    const ids = (input?.notification_ids ?? [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean);
    if (!ids.length) return { processed: 0 };

    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let locked = false;
    const lockKey = `notification.push.deliver:${[...ids].sort().join(',')}`;
    try {
      const [state] = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [lockKey],
      )) as Array<{ locked: boolean }>;
      locked = Boolean(state?.locked);
      if (!locked) throw new Error('Push yuborishni boshqa ishchi bajarmoqda');
      return await this.deliverLocked(ids, input ?? {});
    } finally {
      if (locked) {
        await runner
          .query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey])
          .catch(() => undefined);
      }
      await runner.release();
    }
  }

  private async deliverLocked(ids: string[], input: PushDeliverInput) {
    const claim = randomUUID();
    const { rows, busy } = await this.claimRows(ids, claim);
    let result: Record<string, number> = { processed: 0 };
    if (rows.length) {
      try {
        result = await this.deliverClaimed(rows, claim, input);
      } catch (error) {
        // Yakunlanmaganlari navbatga qaytadi — outbox shu hodisani qayta uradi.
        await this.patchDelivery(idsOf(rows), claim, { push: 'queued' }).catch(
          () => undefined,
        );
        throw error;
      }
    }
    if (busy) {
      // Boshqa hodisa yuboryapti yoki jarayon o'lgan: outbox keyinroq qayta
      // ursin, aks holda qator abadiy `sending` da qolardi.
      throw new Error(`Push yuborilmoqda: ${busy} ta qator band`);
    }
    return result;
  }

  /**
   * Navbatdagi qatorlarni atomik egallash. `STALE_SENDING_MS` dan beri
   * yuborilayotgani — egasi o'lgan, qayta olinadi (bir xil `tag`: telefonda
   * ikkinchi nusxa birinchisining o'rniga tushadi).
   */
  private async claimRows(
    ids: string[],
    claim: string,
  ): Promise<{ rows: Notification[]; busy: number }> {
    await this.notifications.query(
      `UPDATE "notification_schema"."notifications"
          SET "delivery" = "delivery" || jsonb_build_object(
                'push', 'sending', 'push_claim', $2::text, 'push_claimed_at', now())
        WHERE "id" = ANY($1::bigint[])
          AND "is_deleted" = false
          AND ("delivery"->>'push' = 'queued'
               OR ("delivery"->>'push' = 'sending'
                   AND ("delivery"->>'push_claimed_at')::timestamptz
                       < now() - ($3::int * interval '1 millisecond')))`,
      [ids, claim, STALE_SENDING_MS],
    );
    const found = await this.notifications.find({ where: { id: In(ids) } });
    const sending = found.filter((row) => row.delivery?.push === 'sending');
    const rows = sending.filter((row) => row.delivery?.push_claim === claim);
    return { rows, busy: sending.length - rows.length };
  }

  private async deliverClaimed(
    rows: Notification[],
    claim: string,
    input: PushDeliverInput,
  ): Promise<Record<string, number>> {
    const attempt =
      Number.isInteger(input.attempt) && Number(input.attempt) > 0
        ? Number(input.attempt)
        : 1;
    let pending = rows;
    const skip = async (skipped: Notification[], reason: string) => {
      if (!skipped.length) return;
      await this.patchDelivery(idsOf(skipped), claim, {
        push: 'skipped',
        push_reason: reason,
      });
      const gone = new Set(skipped);
      pending = pending.filter((row) => !gone.has(row));
    };

    // Ilovada allaqachon ochib o'qilgan — telefonga qayta chiqarilmaydi.
    const read = pending.filter((row) => row.is_read);
    await skip(read, 'read');
    const late = pending.filter((row) => this.isLate(row, input));
    await skip(late, 'too_late');
    if (late.length) {
      this.logger.warn(
        `Push kechikib qoldi — yuborilmadi, xabar ilovada: ${late.length} ta`,
      );
    }

    if (!this.webPush.enabled) {
      if (!this.webPush.loading) {
        await this.patchDelivery(idsOf(pending), claim, {
          push: 'failed',
          push_error: 'push_disabled',
        });
        return { processed: rows.length, sent: 0 };
      }
      await this.requeue(idsOf(pending), claim, {}, input, {
        attempt,
        scheduledAt: new Date(Date.now() + KEY_WAIT_MS),
      });
      return { processed: rows.length, sent: 0, waiting_key: pending.length };
    }

    // (7Ec56EIw #4) Onlayn (socket ulangan) + realtime so'ralgan — push emas.
    const online = await this.onlineSuppressed(pending);
    await skip(online, 'online');

    const recipientIds = [
      ...new Set(pending.map((row) => String(row.recipient_id))),
    ];
    const subs = recipientIds.length
      ? await this.subscriptions.find({
          where: { user_id: In(recipientIds) },
        })
      : [];
    const subsByUser = new Map<string, PushSubscription[]>();
    for (const sub of subs) {
      const key = String(sub.user_id);
      subsByUser.set(key, [...(subsByUser.get(key) ?? []), sub]);
    }

    // Obunasi borlarning holati va tinch soatlari (identity, bitta so'rov).
    const contacts = await this.contactsOf([...subsByUser.keys()]);
    const inactive = contacts
      ? pending.filter((row) => {
          const userId = String(row.recipient_id);
          return subsByUser.has(userId) && !isActive(contacts.get(userId));
        })
      : [];
    await skip(inactive, 'inactive');

    // (mP1WGG1W #6) Tinch soat — critical bo'lmagan push TASHLANMAYDI,
    // ertalabga (oyna oxiriga) outbox `scheduledAt` bilan suriladi.
    const deferred =
      input.quiet_checked || !contacts
        ? []
        : await this.deferForQuietHours(
            pending.filter((row) => subsByUser.has(String(row.recipient_id))),
            contacts,
            claim,
            attempt,
          );
    if (deferred.length) {
      const moved = new Set(deferred);
      pending = pending.filter((row) => !moved.has(row.id));
    }
    const skipped = {
      ...(read.length ? { skipped_read: read.length } : {}),
      ...(late.length ? { skipped_late: late.length } : {}),
      ...(online.length ? { skipped_online: online.length } : {}),
      ...(inactive.length ? { skipped_inactive: inactive.length } : {}),
      ...(deferred.length ? { deferred: deferred.length } : {}),
    };
    if (!pending.length) {
      return { processed: rows.length, sent: 0, ...skipped };
    }

    // Har bildirishnoma parallel; har biri o'z obunalariga partiyalab yuboradi.
    const settled = await Promise.allSettled(
      pending.map((row) =>
        this.webPush.sendToSubscriptions(
          subsByUser.get(String(row.recipient_id)) ?? [],
          this.toPayload(row),
        ),
      ),
    );

    const sentIds: string[] = [];
    const noSubIds: string[] = [];
    const failedByError = new Map<string, string[]>();
    const retryByError = new Map<string, string[]>();
    settled.forEach((outcome, index) => {
      const row = pending[index];
      const result: PushSendResult =
        outcome.status === 'fulfilled'
          ? outcome.value
          : {
              sent: 0,
              failed: 1,
              gone: 0,
              error:
                outcome.reason instanceof Error
                  ? outcome.reason.message
                  : 'unknown',
              retryable: true,
            };
      if (result.sent > 0) {
        sentIds.push(row.id);
      } else if (result.failed === 0) {
        // Obuna yo'q yoki hammasi 404/410 bo'lib o'chirildi.
        noSubIds.push(row.id);
      } else {
        const error = result.error ?? 'unknown';
        const target =
          result.retryable && attempt < PUSH_MAX_ATTEMPTS
            ? retryByError
            : failedByError;
        target.set(error, [...(target.get(error) ?? []), row.id]);
      }
    });

    await this.patchDelivery(sentIds, claim, {
      push: 'sent',
      push_sent_at: new Date().toISOString(),
      push_error: null,
    });
    await this.patchDelivery(noSubIds, claim, { push: 'no_subscription' });
    for (const [error, failedIds] of failedByError) {
      await this.patchDelivery(failedIds, claim, {
        push: 'failed',
        push_error: error,
        push_attempts: attempt,
      });
    }
    let retried = 0;
    for (const [error, retryIds] of retryByError) {
      retried += retryIds.length;
      await this.scheduleRetry(retryIds, claim, error, attempt, input);
    }

    return {
      processed: rows.length,
      sent: sentIds.length,
      no_subscription: noSubIds.length,
      failed: pending.length - sentIds.length - noSubIds.length - retried,
      ...(retried ? { retry: retried } : {}),
      ...skipped,
    };
  }

  /**
   * (Jht84wGp TC6) Vaqtinchalik xato — qator O'CHMAYDI (`last_error`
   * web-push.service'da), `delivery.push` yana `queued`, keyingi urinish —
   * yangi outbox hodisasi `scheduledAt` bilan. Holat va hodisa BITTA
   * tranzaksiyada (biri yozilib, ikkinchisi yo'qolmasin).
   */
  private async scheduleRetry(
    ids: string[],
    claim: string,
    error: string,
    attempt: number,
    input: PushDeliverInput,
  ) {
    const delay =
      PUSH_RETRY_DELAYS_MS[Math.min(attempt, PUSH_RETRY_DELAYS_MS.length) - 1];
    const scheduledAt = new Date(Date.now() + delay);
    await this.requeue(
      ids,
      claim,
      {
        push_error: error,
        push_attempts: attempt,
        push_retry_at: scheduledAt.toISOString(),
      },
      { ...input, quiet_checked: true },
      { attempt: attempt + 1, scheduledAt },
    );
  }

  /** Qatorlar yana `queued` va shu vaqtga yangi hodisa — BITTA tranzaksiyada. */
  private async requeue(
    ids: string[],
    claim: string,
    patch: Record<string, unknown>,
    input: Pick<PushDeliverInput, 'quiet_checked' | 'queued_at'>,
    next: { attempt: number; scheduledAt: Date },
  ) {
    if (!ids.length) return;
    await this.notifications.manager.transaction(async (manager) => {
      await this.patchDelivery(
        ids,
        claim,
        { push: 'queued', ...patch },
        manager,
      );
      for (const part of chunk(ids, PUSH_DELIVER_CHUNK)) {
        await this.outbox.enqueue(
          PUSH_OUTBOX_TARGET,
          PUSH_DELIVER_PATTERN,
          {
            notification_ids: part,
            attempt: next.attempt,
            ...(input.quiet_checked ? { quiet_checked: true } : {}),
            ...(input.queued_at ? { queued_at: input.queued_at } : {}),
          },
          { manager, scheduledAt: next.scheduledAt },
        );
      }
    });
  }

  /**
   * Navbatda `PUSH_MAX_AGE_MS` dan uzoq turdimi. Guruh qatoriga keyin tushgan
   * hodisa `createdAt` ni yangilaydi: eski hodisa uning push'ini «kechikdi»
   * deb o'chirib yubormasin — ikkalasidan YANGIROG'I hisoblanadi.
   */
  private isLate(row: Notification, input: PushDeliverInput): boolean {
    const freshest = Math.max(
      input.queued_at ? Date.parse(input.queued_at) || 0 : 0,
      row.createdAt?.getTime() ?? 0,
    );
    return Date.now() - freshest > PUSH_MAX_AGE_MS;
  }

  /**
   * Identity kontaktlari; javob bermasa `null` — push hozir yuboriladi
   * (fail-open: tunda push noqulay, lekin xabar yo'qolmaydi).
   */
  private async contactsOf(
    userIds: string[],
  ): Promise<Map<string, UserContact> | null> {
    if (!userIds.length) return new Map();
    try {
      return await this.smsDispatch.contacts(userIds);
    } catch (error) {
      this.logger.warn(
        `Foydalanuvchi holati va tinch soatlarini o'qib bo'lmadi (identity) — push hozir yuboriladi: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
      return null;
    }
  }

  /**
   * Tinch soatga tushgan (critical bo'lmagan) qatorlarni oyna oxiriga suradi.
   * Tinch soatlar — identity `user.settings` (`notifications.quiet_hours`).
   */
  private async deferForQuietHours(
    rows: Notification[],
    contacts: Map<string, UserContact>,
    claim: string,
    attempt: number,
  ): Promise<string[]> {
    const now = new Date();
    const byEnd = new Map<number, string[]>();
    for (const row of rows) {
      if (row.priority === NotificationPriority.CRITICAL) continue;
      const window = quietWindowFromContact(
        contacts.get(String(row.recipient_id)),
      );
      const end = window ? quietWindowEnd(now, window) : null;
      if (!end) continue;
      byEnd.set(end.getTime(), [...(byEnd.get(end.getTime()) ?? []), row.id]);
    }

    const deferred: string[] = [];
    for (const [endMs, ids] of byEnd) {
      const scheduledAt = new Date(endMs);
      const until = scheduledAt.toISOString();
      await this.requeue(
        ids,
        claim,
        { push_reason: 'quiet_hours', push_deferred_until: until },
        { quiet_checked: true, queued_at: until },
        { attempt, scheduledAt },
      );
      deferred.push(...ids);
    }
    return deferred;
  }

  /**
   * (7Ec56EIw #4) Onlayn foydalanuvchiga push yuborilmaydi (REALTIME ham
   * so'ralgan bo'lsa). Onlaynlik faqat gateway'da (`realtime.gateway.ts`
   * `online` Map) — `realtime.presence.check` RMQ patterni gateway kartasida;
   * u deploy qilinmaguncha NOTIF_PUSH_PRESENCE_CHECK=false (sukut) — tekshiruv
   * o'chiq, push hammaga ketadi. Javob bo'lmasa — oflayn (push ketadi).
   */
  private async onlineSuppressed(
    rows: Notification[],
  ): Promise<Notification[]> {
    if (!this.presenceCheckEnabled || !this.gatewayClient) return [];
    const withRealtime = rows.filter((row) =>
      pushSuppressedByPresence(row.channels, true),
    );
    if (!withRealtime.length) return [];
    const userIds = [
      ...new Set(withRealtime.map((row) => String(row.recipient_id))),
    ];
    try {
      const res = await lastValueFrom(
        this.gatewayClient
          .send<unknown>({ cmd: PRESENCE_CHECK_PATTERN }, { user_ids: userIds })
          .pipe(timeout(PRESENCE_TIMEOUT_MS)),
        { defaultValue: null },
      );
      const data = (res as { data?: unknown })?.data ?? res;
      const list = Array.isArray(data)
        ? data
        : ((data as { online?: unknown })?.online ?? []);
      const online = new Set(
        (Array.isArray(list) ? list : []).map((id) => String(id)),
      );
      return withRealtime.filter((row) =>
        pushSuppressedByPresence(
          row.channels,
          online.has(String(row.recipient_id)),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `Onlaynlikni tekshirib bo'lmadi — push yuboriladi: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
      return [];
    }
  }

  private get presenceCheckEnabled(): boolean {
    const raw = this.config?.get<unknown>('NOTIF_PUSH_PRESENCE_CHECK');
    return (
      raw === true ||
      (typeof raw === 'string' && raw.trim().toLowerCase() === 'true')
    );
  }

  /**
   * `delivery` JSONB'ga birlashtiradi (logga emas, DB'ga) va da'voni bo'shatadi.
   * Faqat qator HALI shu da'voda bo'lsa: oradan yangi hodisa tushgan bo'lsa
   * uning `queued` holati bosilmaydi. Oldingi sabab (`push_reason`) ham
   * o'chadi: aks holda tunda surilib, ertalab yiqilgan push hisobotda
   * «Tungi tinch vaqt» bo'lib qolardi.
   */
  private async patchDelivery(
    ids: string[],
    claim: string,
    patch: Record<string, unknown>,
    manager?: EntityManager,
  ) {
    if (!ids.length) return;
    const repo = manager
      ? manager.getRepository(Notification)
      : this.notifications;
    await repo
      .createQueryBuilder()
      .update(Notification)
      .set({
        delivery: () =>
          `("delivery" - 'push_claim' - 'push_claimed_at' - 'push_reason') || :patch::jsonb`,
      })
      .setParameter('patch', JSON.stringify(patch))
      .whereInIds(ids)
      .andWhere(
        `"delivery"->>'push' = 'sending' AND "delivery"->>'push_claim' = :claim`,
        { claim },
      )
      .execute();
  }

  private toPayload(row: Notification): PushPayload {
    return {
      id: String(row.id),
      title: row.title,
      body: row.body,
      link: row.link,
      type: row.type,
      priority: row.priority,
      tag: row.group_key ?? `notification-${row.id}`,
    };
  }
}
