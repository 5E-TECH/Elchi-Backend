import { Agent } from 'node:https';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as webpush from 'web-push';
import { checkStagingOutbound, createPinnedLookup } from '@app/common';
import { PushSubscription } from '../entities/push-subscription.entity';
import { VapidKeysService, vapidKeyFingerprint } from './vapid-keys.service';

/** Brauzerga boradigan push matni (sw.js `push` hodisasi shuni o'qiydi). */
export interface PushPayload {
  id: string;
  title: string;
  body: string | null;
  link: string | null;
  type: string;
  priority: string;
  /** Bir xil teg — telefonda bitta bildirishnoma yangilanadi, ustma-ust tushmaydi. */
  tag: string;
}

export interface PushSendResult {
  /** Muvaffaqiyatli yetkazilgan obunalar soni. */
  sent: number;
  /** Provayder rad etgan (o'lik bo'lmagan) obunalar soni. */
  failed: number;
  /** O'chirib tashlangan o'lik obunalar soni (404/410 yoki eski kalitdagi). */
  gone: number;
  /** Birinchi xato matni (delivery.push_error uchun). */
  error: string | null;
  /**
   * (Jht84wGp TC6) Vaqtinchalik xato bormi — provayder 5xx / 429 yoki
   * tarmoq/timeout (status kodi yo'q). Bunday holatda qayta urinish bo'ladi;
   * 4xx (yaroqsiz payload, VAPID mos emas) — qayta urinish foydasiz.
   */
  retryable?: boolean;
  /**
   * (staging-safe) APP_ENV=staging: STAGING_PUSH_USER_ALLOWLIST da yo'q
   * foydalanuvchi obunalari — YUBORILMADI (`failed` ichida ham sanaladi,
   * `retryable=false`, `error` = `staging_blocked: …`).
   */
  staging_blocked?: number;
}

/** Vaqtinchalik (qayta urinsa o'tishi mumkin) provayder xatosi. */
export const isRetryablePushError = (error: unknown): boolean => {
  const statusCode = (error as { statusCode?: number })?.statusCode;
  return (
    typeof statusCode !== 'number' || statusCode >= 500 || statusCode === 429
  );
};

/** Bir partiyadagi parallel yuborishlar soni. */
const SEND_BATCH_SIZE = 100;
/** Partiyalar orasidagi pauza — provayder rate-limitiga hurmat. */
const BATCH_PAUSE_MS = 50;
/** Endpoint shuncha vaqt jim tursa ulanish uziladi. */
const SEND_TIMEOUT_MS = 5_000;
/**
 * Bitta so'rovning UMUMIY chegarasi (outbox javob muddatidan ancha kam).
 * Yuqoridagi faqat jimlikni o'lchaydi: endpointni foydalanuvchi brauzeri
 * beradi, javobni tomchilab cho'zgan manzil yetkazishni cheksiz ushlab, baza
 * ulanishini band qilib turardi.
 */
export const SEND_DEADLINE_MS = 8_000;
/** Qurilma oflayn bo'lsa provayder xabarni shuncha saqlaydi (sekund). */
const PUSH_TTL_SECONDS = 24 * 60 * 60;
/** Kalitni olib bo'lmasa (baza) shuncha vaqtdan keyin yana urinamiz. */
export const VAPID_RELOAD_MS = 60_000;
/** Push xizmati «kalit mos emas» deganda shu kodlardan birini qaytaradi. */
const KEY_REJECTED_STATUSES = [400, 401, 403];
/**
 * Muhimligi oddiy, lekin telefonga darhol chiqishi kerak bo'lgan turlar:
 * `normal` push'ni telefon quvvat tejash uchun kechiktirishi mumkin, kunlik
 * jamlanma esa kuniga bitta va vaqti bilan.
 */
const URGENT_TYPES: readonly string[] = ['order.cancel_daily_digest'];
/** Push matni ~4 KB chegarasidan oshmasin. */
const MAX_BODY_LENGTH = 1_000;
const MAX_ERROR_LENGTH = 500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const errorMessage = (error: unknown): string => {
  const err = error as { statusCode?: number; body?: string; message?: string };
  const parts = [
    err?.statusCode ? `HTTP ${err.statusCode}` : null,
    err?.body || err?.message || 'unknown',
  ].filter(Boolean);
  return parts.join(': ').slice(0, MAX_ERROR_LENGTH);
};

/**
 * `web-push` kutubxonasi ustidagi yupqa qatlam.
 *
 * Kalitni `VapidKeysService` beradi (env → baza → o'zi yaratadi). Startda
 * kutiladi: RMQ iste'molchilari undan keyin ochiladi. Baza javob bermasa
 * `loading` — push navbatda qoladi, har daqiqada qayta urinamiz; sozlama xato
 * bo'lsa push o'chiq, servis baribir ishlaydi. PRIVATE kalit hech qachon
 * javobga chiqmaydi (`publicKey` faqat public qismni beradi).
 */
@Injectable()
export class WebPushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebPushService.name);
  private vapidPublicKey: string | null = null;
  private keyFp: string | null = null;
  private keyPending = true;
  private reloadTimer?: NodeJS.Timeout;

  constructor(
    private readonly vapidKeys: VapidKeysService,
    @InjectRepository(PushSubscription)
    private readonly subscriptions: Repository<PushSubscription>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadKeys();
  }

  onModuleDestroy(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
  }

  private async loadKeys(): Promise<void> {
    const result = await this.vapidKeys.load();
    if (result.status === 'retry') {
      this.logger.error(
        `Web push kaliti hali olinmadi, ${VAPID_RELOAD_MS / 1000} s dan keyin qayta urinamiz: ${result.reason}`,
      );
      this.reloadTimer = setTimeout(
        () => void this.loadKeys(),
        VAPID_RELOAD_MS,
      );
      this.reloadTimer.unref();
      return;
    }
    this.keyPending = false;
    if (result.status === 'disabled') return;
    const { subject, publicKey, privateKey } = result.keys;
    try {
      webpush.setVapidDetails(subject, publicKey, privateKey);
      this.vapidPublicKey = publicKey;
      this.keyFp = vapidKeyFingerprint(publicKey);
      this.logger.log('Web push yoqildi (VAPID kalitlari yuklandi).');
    } catch (error) {
      this.logger.error(
        `VAPID kalitlari yaroqsiz — web push O'CHIQ: ${errorMessage(error)}`,
      );
    }
  }

  get enabled(): boolean {
    return this.vapidPublicKey !== null;
  }

  /** Kalit hali olinmagan, lekin olinadi — push navbatda kutsin. */
  get loading(): boolean {
    return this.keyPending;
  }

  /** Faqat PUBLIC kalit — frontend `applicationServerKey` uchun. */
  get publicKey(): string | null {
    return this.vapidPublicKey;
  }

  /** Hozirgi kalitning izi — `push_subscriptions.vapid_key_fp`. */
  get keyFingerprint(): string | null {
    return this.keyFp;
  }

  /** Foydalanuvchining barcha obunalariga yuboradi. */
  async sendToUser(
    userId: string,
    payload: PushPayload,
  ): Promise<PushSendResult> {
    const subs = await this.subscriptions.find({ where: { user_id: userId } });
    return this.sendToSubscriptions(subs, payload);
  }

  /**
   * Obunalarga PARTIYALAB parallel yuboradi (`Promise.allSettled`, 100 tadan).
   *
   * ⚠️ notification-inbox.service.ts dagi `pushRealtime` ketma-ket loop
   * naqshini NUSXALAMANG — u har qabul qiluvchini alohida kutadi.
   *
   * Natija DB'ga yoziladi: muvaffaqiyat → `last_used_at`; 404/410 yoki eski
   * kalitdagi obuna rad etildi → qator darhol o'chiriladi (qurilma ilova
   * ochilganda yangi kalit bilan qayta obuna bo'ladi); boshqa xato →
   * `last_error`, qator qoladi.
   */
  async sendToSubscriptions(
    subs: PushSubscription[],
    payload: PushPayload,
  ): Promise<PushSendResult> {
    const result: PushSendResult = { sent: 0, failed: 0, gone: 0, error: null };
    if (!this.enabled || !subs.length) return result;

    // (staging-safe) ENG PASTKI qatlam: `webpush.sendNotification` faqat
    // allowlist'dagi foydalanuvchi obunalariga. Bloklangan obuna DB'da
    // o'zgarmaydi (last_error yozilmaydi, o'chirilmaydi).
    let stagingReason: string | null = null;
    let stagingBlocked = 0;
    const targets = subs.filter((sub) => {
      const decision = checkStagingOutbound('push', sub.user_id);
      if (decision.allowed) return true;
      stagingBlocked += 1;
      stagingReason ??= decision.reason;
      return false;
    });
    if (stagingBlocked) {
      this.logger.warn(
        `Web push staging'da bloklandi: ${stagingBlocked} obuna — ${stagingReason}`,
      );
      if (!targets.length) {
        return {
          ...result,
          failed: stagingBlocked,
          error: stagingReason,
          retryable: false,
          staging_blocked: stagingBlocked,
        };
      }
    }

    const body = JSON.stringify({
      ...payload,
      body: payload.body ? payload.body.slice(0, MAX_BODY_LENGTH) : null,
    });
    const urgency: webpush.Urgency =
      payload.priority === 'high' ||
      payload.priority === 'critical' ||
      URGENT_TYPES.includes(payload.type)
        ? 'high'
        : 'normal';

    const okIds: string[] = [];
    const goneIds: string[] = [];
    let keyRejected = 0;
    const failures: Array<{ id: string; error: string; retryable: boolean }> =
      [];

    for (let start = 0; start < targets.length; start += SEND_BATCH_SIZE) {
      if (start > 0) await sleep(BATCH_PAUSE_MS);
      const batch = targets.slice(start, start + SEND_BATCH_SIZE);
      const settled = await Promise.allSettled(
        batch.map((sub) => this.sendOne(sub, body, urgency)),
      );
      settled.forEach((outcome, index) => {
        const sub = batch[index];
        if (outcome.status === 'fulfilled') {
          okIds.push(sub.id);
          return;
        }
        const statusCode = (outcome.reason as { statusCode?: number })
          ?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          goneIds.push(sub.id);
          return;
        }
        if (statusCode && KEY_REJECTED_STATUSES.includes(statusCode)) {
          if (sub.vapid_key_fp !== this.keyFp) {
            goneIds.push(sub.id);
            return;
          }
          if (statusCode !== 400) keyRejected += 1;
        }
        failures.push({
          id: sub.id,
          error: errorMessage(outcome.reason),
          retryable: isRetryablePushError(outcome.reason),
        });
      });
    }

    if (keyRejected) {
      this.logger.error(
        `Push xizmati serverning o'z kalitini rad etdi (${keyRejected} obuna) — VAPID kaliti yoki VAPID_SUBJECT noto'g'ri`,
      );
    }
    await this.recordOutcome(okIds, goneIds, failures);

    result.sent = okIds.length;
    result.gone = goneIds.length;
    result.failed = failures.length;
    result.error =
      failures[0]?.error ?? (goneIds.length ? 'subscription_gone' : null);
    result.retryable = failures.some((failure) => failure.retryable);
    if (stagingBlocked) result.staging_blocked = stagingBlocked;
    return result;
  }

  /**
   * Bitta qurilmaga so'rov. Endpoint'ni foydalanuvchi brauzeri beradi: ulanish
   * faqat tekshirilgan ochiq manzilga (nom obunadan keyin ichki IP'ga
   * ko'chirilsa ham). Agent har so'rovga alohida — muddat tugasa aynan shu
   * ulanish uziladi.
   */
  private async sendOne(
    sub: PushSubscription,
    body: string,
    urgency: webpush.Urgency,
  ): Promise<void> {
    const agent = new Agent({ lookup: createPinnedLookup() });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          body,
          {
            TTL: PUSH_TTL_SECONDS,
            urgency,
            timeout: SEND_TIMEOUT_MS,
            agent,
          },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Push xizmati javobi cho‘zildi (timeout)')),
            SEND_DEADLINE_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      agent.destroy();
    }
  }

  /**
   * Natijani obunalarga yozadi. Baza shu paytda javob bermasa xato YUTILADI:
   * push allaqachon ketgan — xato qaytsa yetkazish uni yana bir marta yuborardi.
   */
  private async recordOutcome(
    okIds: string[],
    goneIds: string[],
    failures: Array<{ id: string; error: string }>,
  ): Promise<void> {
    try {
      if (okIds.length) {
        await this.subscriptions.update(
          { id: In(okIds) },
          { last_used_at: new Date(), last_error: null },
        );
      }
      if (goneIds.length) {
        await this.subscriptions.delete({ id: In(goneIds) });
      }
      for (const failure of failures) {
        await this.subscriptions.update(
          { id: failure.id },
          { last_error: failure.error },
        );
      }
    } catch (error) {
      this.logger.warn(
        `Push natijasi obunalarga yozilmadi: ${errorMessage(error)}`,
      );
    }
  }
}
