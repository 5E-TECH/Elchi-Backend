import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { Interval } from '@nestjs/schedule';
import {
  BOT_CHECK_ERROR_TEXT_MAX,
  rmqSend,
  type BotCheckErrorKind,
} from '@app/common';
import {
  TELEGRAM_ALLOWED_UPDATES,
  resolveBotConfig,
  type BotRuntimeConfig,
} from './bot-config';
import { botLinkedUsers, botTokenHealthy } from './bot-metrics';
import { BotRouterService } from './bot-router.service';
import { BotSessionService } from './bot-session.service';
import {
  BotTransportService,
  TelegramApiError,
  redactToken,
} from './bot-transport.service';

/** Polling backoff: 3s → 6 → 12 → 24 → 48 → 60s (shift). */
export const POLL_BACKOFF_START_MS = 3_000;
export const POLL_BACKOFF_MAX_MS = 60_000;

export function pollBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(
    POLL_BACKOFF_START_MS * 2 ** (failures - 1),
    POLL_BACKOFF_MAX_MS,
  );
}

/**
 * (BOT-DIAG-BE) «Qayta tekshirish» getMe'ni shuncha kutadi — gateway
 * (`POST /health/notification-bot/recheck`, 5 s) dan qisqa: Telegram
 * javob bermasa ham superadmin 503 emas, `timeout` sababini oladi.
 */
export const BOT_RECHECK_GETME_TIMEOUT_MS = 3_500;

/** Davriy getMe tekshiruvi oralig'i. */
export const TOKEN_CHECK_INTERVAL_MS = 5 * 60_000;

/**
 * (2026-12-18, release #982/#986 staging rollback) getMe VAQTINCHALIK
 * xatosidan (tarmoq, timeout, 5xx, 429) keyin tez qayta urinish:
 * 5 → 10 → 20 → 30 → 30 → 30 → 30 s (jami 155 s). Deploy'da servis
 * boot'i gateway obrazi qurilishi (~70 s, CPU to'la) bilan ustma-ust
 * tushadi — urinishlar qurilishdan keyin ham davom etadi va readiness
 * darvozasi (~3 daq) ichida tiklanadi; 5 daqiqalik davriy tekshiruvni
 * kutmaydi. Muvaffaqiyatda to'xtaydi; 401/404 — urinish yo'q; 429 —
 * `retry_after` dan oldin emas. Readiness siyosati o'zgarmagan.
 */
export const TOKEN_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000,
];

const TIMEOUT_RE =
  /aborted due to timeout|timed? ?out|ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT/i;
const NETWORK_RE =
  /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|socket|network/i;

/**
 * (BOT-DIAG-BE) getMe xatosini turga ajratadi. `callTelegramApi` javob
 * kelmagan xatoni `status: 0` bilan o'raydi — u timeout yoki tarmoq.
 */
export function classifyTokenCheckError(error: unknown): {
  kind: BotCheckErrorKind;
  status: number | null;
} {
  if (error instanceof TelegramApiError) {
    if (error.kind === 'unauthorized') {
      return { kind: 'token_rejected', status: error.status };
    }
    if (error.status === 0) {
      return {
        kind: TIMEOUT_RE.test(error.description) ? 'timeout' : 'network',
        status: null,
      };
    }
    return { kind: 'telegram_error', status: error.status };
  }
  const { name, message, code } = (
    error && typeof error === 'object' ? error : {}
  ) as { name?: unknown; message?: unknown; code?: unknown };
  if (name === 'TimeoutError' || name === 'AbortError') {
    return { kind: 'timeout', status: null };
  }
  const text = `${typeof message === 'string' ? message : String(error)} ${
    typeof code === 'string' ? code : ''
  }`;
  if (NETWORK_RE.test(text)) return { kind: 'network', status: null };
  return { kind: 'unknown', status: null };
}

/** Matnni `max` belgigacha qisqartiradi (oxiriga «…»). */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export interface BotHealth {
  /** Token sozlanganmi (placeholder emas). */
  enabled: boolean;
  mode: BotRuntimeConfig['mode'];
  /** getMe natijasi: true/false; tekshirilmagan — null. */
  healthy: boolean | null;
  username: string | null;
  reason: string;
  /** (BOT-DIAG-BE) Oxirgi token tekshiruvi (ISO); hali bo'lmagan — null. */
  checked_at: string | null;
  /** Oxirgi tekshiruv xatosi turi; sog' yoki tekshirilmagan — null. */
  error_kind: BotCheckErrorKind | null;
  /** Telegram HTTP statusi (401, 429, 5xx …); javob kelmagan — null. */
  error_status: number | null;
  /** Qisqa sabab (≤ 200 belgi, token yashirilgan); sog' — null. */
  error_text: string | null;
  /** Token rad etilgan (401/404): qayta tekshiruv yo'q — yangi token + restart. */
  restart_required: boolean;
}

/** `notification.bot.recheck` javobidagi bot holati. */
export interface BotRecheckResult extends BotHealth {
  /** Shu so'rovda getMe yurgizildimi (token yo'q yoki rad etilgan — false). */
  rechecked: boolean;
}

/**
 * (Mvx0h1Fv #5 / bOMYoOtV #5 / 9HIaV80X #5) Bot hayot sikli:
 *  - startda `getMe`: 401/404 → bot UMUMAN ishga tushmaydi (webhook update'lar
 *    rad, polling yo'q), xato BIR marta loglanadi, `bot_token_healthy = 0`,
 *    readiness qizaradi (`notification.health` → `degraded`);
 *  - webhook rejimida getUpdates HECH QACHON chaqirilmaydi;
 *  - polling (zaxira, faqat leader): webhook o'rnatilgan bo'lsa ishga
 *    tushmaydi; xatoda 3s→60s eksponensial backoff, 401/404 da TO'XTAYDI;
 *    offset `telegram_sessions` da (restartdan keyin davom etadi).
 */
@Injectable()
export class BotRuntimeService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(BotRuntimeService.name);
  readonly config: BotRuntimeConfig;
  private healthy: boolean | null = null;
  private username: string | null = null;
  private stopReason: string | null = null;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private failures = 0;
  private tokenRejected = false;
  /** (BOT-DIAG-BE) Oxirgi tekshiruv natijasi (health() ga chiqadi). */
  private checkedAt: Date | null = null;
  private errorKind: BotCheckErrorKind | null = null;
  private errorStatus: number | null = null;
  private errorText: string | null = null;
  /**
   * Har getMe tekshiruviga tartib raqami (`checkSeq`) va holatni oxirgi
   * yozgan tekshiruv raqami (`appliedSeq`): davriy tekshiruv va «Qayta
   * tekshirish» ustma-ust tushsa, KECHROQ boshlangan tekshiruv natijasi
   * yozilgach eskisining kech kelgan natijasi uni bosib ketmaydi. Eskisi
   * BIRINCHI tugasa — u yoziladi (boot getMe natijasi yo'qolmaydi: aks
   * holda `healthy` null qolib `ready()` ni kutgan webhook update'lari rad
   * etilardi; ikki «Qayta tekshirish»ning birinchisi ham o'z natijasini
   * qaytaradi). Token rad etilgani (401/404) — har doim yoziladi.
   */
  private checkSeq = 0;
  private appliedSeq = 0;
  /** Birinchi getMe — webhook hodisalari shu tugashini kutadi. */
  private bootCheck: Promise<boolean> | null = null;
  /** Tez qayta urinish taymeri (getMe vaqtinchalik xatosidan keyin). */
  private tokenRetryTimer: NodeJS.Timeout | null = null;
  /** Shu uzilishda nechta tez urinish rejalashtirildi (muvaffaqiyatda 0). */
  private tokenRetryAttempt = 0;
  /** `onApplicationBootstrap` boot getMe'dan o'tdi. */
  private bootstrapped = false;
  /** Polling bir marta boshlanadi (boot yoki token tiklanganda). */
  private pollingStarted = false;
  private destroyed = false;
  private offset = 0;
  /** Sinovlarda almashtiriladi. */
  schedule: (fn: () => void, ms: number) => NodeJS.Timeout = (fn, ms) =>
    setTimeout(fn, ms);
  /** Sinovlarda almashtiriladi. */
  now: () => Date = () => new Date();

  constructor(
    configService: ConfigService,
    private readonly transport: BotTransportService,
    private readonly router: BotRouterService,
    private readonly sessions: BotSessionService,
    @Inject('IDENTITY') private readonly identity: ClientProxy,
  ) {
    this.config = resolveBotConfig((key) => configService.get(key));
    if (String(configService.get('ORDER_BOT_TOKEN') ?? '').trim()) {
      this.logger.warn(
        'ORDER_BOT_TOKEN endi ishlatilmaydi (ZlpXb4Wh: bitta bot, bitta token) — TELEGRAM_BOT_TOKEN ishlatiladi; ORDER_BOT_TOKEN ni .env dan olib tashlang',
      );
    }
  }

  health(): BotHealth {
    return {
      enabled: Boolean(this.config.token),
      mode: this.stopReason ? 'off' : this.config.mode,
      healthy: this.healthy,
      username: this.username,
      reason: this.stopReason ?? this.config.reason,
      checked_at: this.checkedAt ? this.checkedAt.toISOString() : null,
      error_kind: this.errorKind,
      error_status: this.errorStatus,
      error_text: this.errorText,
      restart_required: this.tokenRejected,
    };
  }

  /**
   * (BOT-DIAG-BE) «Qayta tekshirish» (`notification.bot.recheck`, faqat
   * superadmin): token rad etilmagan bo'lsa getMe HOZIR yurgiziladi va yangi
   * holat qaytadi. Rad etilgan (401/404) token qayta tekshirilmaydi —
   * `restart_required: true` (yangi token bilan restart kerak).
   */
  async recheck(
    timeoutMs: number = BOT_RECHECK_GETME_TIMEOUT_MS,
  ): Promise<BotRecheckResult> {
    if (!this.config.token || this.tokenRejected) {
      return { ...this.health(), rechecked: false };
    }
    await this.checkToken({ timeoutMs });
    return { ...this.health(), rechecked: true };
  }

  /** Readiness: token bor-u getMe o'tmagan — qizil. Token yo'q (off) — ta'sir yo'q. */
  isDegraded(): boolean {
    return Boolean(this.config.token) && this.healthy !== true;
  }

  /**
   * Webhook update'lari faqat webhook rejimida va token RAD ETILMAGAN bo'lsa
   * qabul qilinadi. getMe vaqtinchalik (tarmoq) xatosida update'lar
   * tashlanmaydi — javoblar outbox orqali qayta urinadi; readiness esa qizil.
   */
  acceptsWebhook(): boolean {
    return (
      this.config.mode === 'webhook' &&
      !this.tokenRejected &&
      this.healthy !== null
    );
  }

  /**
   * Birinchi token tekshiruvi tugashini kutadi (deploy paytida RMQ
   * iste'molchisi getMe dan oldin update olsa ham u tashlanmaydi).
   */
  ready(): Promise<boolean> {
    if (!this.config.token) return Promise.resolve(false);
    this.bootCheck ??= this.checkToken();
    return this.bootCheck;
  }

  async onApplicationBootstrap(): Promise<void> {
    this.logger.log(
      `Telegram bot: rejim=${this.config.mode} (${this.config.reason}), slug=${this.config.slug}`,
    );
    if (!this.config.token) {
      botTokenHealthy.set({ bot: this.config.slug }, 0);
      return;
    }
    await this.ready();
    this.bootstrapped = true;
    if (this.healthy && this.config.mode === 'polling') {
      await this.startPolling();
    }
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.stop();
  }

  /** Polling va tez qayta urinish taymerlarini to'xtatadi. */
  private stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.cancelTokenRetry();
  }

  private cancelTokenRetry(): void {
    if (this.tokenRetryTimer !== null) {
      clearTimeout(this.tokenRetryTimer);
      this.tokenRetryTimer = null;
    }
  }

  /**
   * getMe vaqtinchalik xatosidan keyin keyingi tez urinishni rejalashtiradi
   * (bittadan ortiq taymer yo'q). Urinishlar tugasa — davriy tekshiruv.
   */
  private scheduleTokenRetry(error: unknown): void {
    if (this.destroyed || this.tokenRejected) return;
    if (this.tokenRetryTimer !== null) return;
    if (this.tokenRetryAttempt >= TOKEN_RETRY_DELAYS_MS.length) {
      if (this.tokenRetryAttempt === TOKEN_RETRY_DELAYS_MS.length) {
        this.tokenRetryAttempt += 1;
        this.logger.warn(
          `getMe tez qayta urinishlari tugadi — keyingi tekshiruv ${TOKEN_CHECK_INTERVAL_MS / 60_000} daqiqada`,
        );
      }
      return;
    }
    const retryAfterMs =
      error instanceof TelegramApiError && error.retryAfterSec
        ? error.retryAfterSec * 1_000
        : 0;
    // 429 juda uzoq kutishni so'rasa — davriy tekshiruv yetarli.
    if (retryAfterMs >= TOKEN_CHECK_INTERVAL_MS) return;
    const delay = Math.max(
      TOKEN_RETRY_DELAYS_MS[this.tokenRetryAttempt],
      retryAfterMs,
    );
    this.tokenRetryAttempt += 1;
    this.logger.warn(
      `getMe qayta urinish ${this.tokenRetryAttempt}/${TOKEN_RETRY_DELAYS_MS.length} — ${delay / 1_000} s dan keyin`,
    );
    const timer = this.schedule(() => {
      this.tokenRetryTimer = null;
      void this.checkToken().catch(() => false);
    }, delay);
    // Jarayonni ushlab turmaydi (yopilishda kutilmaydi).
    (timer as { unref?: () => unknown } | null)?.unref?.();
    this.tokenRetryTimer = timer;
  }

  /**
   * getMe. Holat o'zgarganda BIR marta log. 401/404 — token buzuq: polling
   * to'xtaydi, webhook update'lari rad. Vaqtinchalik xato — `healthy=false`,
   * 5 → 10 → 20 → 30 → 30 → 30 → 30 s da tez qayta urinish
   * (`TOKEN_RETRY_DELAYS_MS`, jami 155 s), keyin davriy (5 daqiqa) tekshiruv.
   */
  @Interval('telegram-bot-token-check', TOKEN_CHECK_INTERVAL_MS)
  async checkToken(options: { timeoutMs?: number } = {}): Promise<boolean> {
    // Token rad etilgan (401/404) — qayta urinilmaydi, faqat restart (yangi token).
    if (!this.config.token || this.tokenRejected) return false;
    const seq = ++this.checkSeq;
    try {
      const me = await this.transport.getMe(options);
      // Kechroq boshlangan tekshiruv natijasi allaqachon yozilgan yoki token
      // shu orada rad etildi — bu (eski) natija holatni yozmaydi.
      if (seq < this.appliedSeq || this.tokenRejected) {
        return this.healthy === true;
      }
      this.appliedSeq = seq;
      const before = this.healthy;
      this.healthy = true;
      this.username = me?.username ?? null;
      this.recordCheck(null);
      this.cancelTokenRetry();
      this.tokenRetryAttempt = 0;
      if (before !== true) {
        this.logger.log(`Telegram bot tokeni sog' (@${this.username ?? '?'})`);
        // Boot getMe o'tmagan edi — polling (zaxira) token tiklangach boshlanadi.
        if (
          this.bootstrapped &&
          this.config.mode === 'polling' &&
          !this.destroyed
        ) {
          void this.startPolling();
        }
      }
    } catch (error) {
      const permanent =
        error instanceof TelegramApiError && error.kind === 'unauthorized';
      if (!permanent && (seq < this.appliedSeq || this.tokenRejected)) {
        return this.healthy === true;
      }
      this.appliedSeq = Math.max(this.appliedSeq, seq);
      const before = this.healthy;
      this.healthy = false;
      this.recordCheck(error);
      if (permanent) {
        this.tokenRejected = true;
        this.stopReason = `getMe ${error.status}: token buzuq — bot ishga tushmadi`;
        this.stop();
      }
      if (before !== false) {
        this.logger.error(
          `Telegram bot tokeni tekshiruvdan o'tmadi: ${this.transport.describe(error)}${permanent ? " — bot ishga tushmaydi (polling/webhook o'chiq), readiness qizil" : ''}`,
        );
      }
      if (!permanent) this.scheduleTokenRetry(error);
    }
    botTokenHealthy.set({ bot: this.config.slug }, this.healthy ? 1 : 0);
    return this.healthy === true;
  }

  /**
   * (BOT-DIAG-BE) Tekshiruv natijasini saqlaydi: muvaffaqiyat (`null`) —
   * xato maydonlari tozalanadi. Matn `transport.describe` dan, token
   * (`redactToken` — har qanday `bot<id>:<secret>` va aynan env tokeni)
   * yashirilgach 200 belgigacha qisqartiriladi (avval yashirish, keyin
   * kesish — tokenning bo'lagi ham qolmaydi).
   */
  private recordCheck(error: unknown): void {
    this.checkedAt = this.now();
    if (error === null) {
      this.errorKind = null;
      this.errorStatus = null;
      this.errorText = null;
      return;
    }
    const { kind, status } = classifyTokenCheckError(error);
    this.errorKind = kind;
    this.errorStatus = status;
    this.errorText = clip(
      redactToken(this.transport.describe(error), this.config.token),
      BOT_CHECK_ERROR_TEXT_MAX,
    );
  }

  /** (9HIaV80X #6) `bot_linked_users{role}` — identity'dan, 5 daqiqada. */
  @Interval('telegram-bot-linked-users', 5 * 60_000)
  async refreshLinkedUsers(): Promise<void> {
    try {
      const response = await rmqSend<{
        data?: Array<{ role: string; count: number }>;
      }>(
        this.identity,
        { cmd: 'identity.telegram.linked_counts' },
        {},
        { timeoutMs: 5_000, retries: 0 },
      );
      botLinkedUsers.reset();
      for (const row of response?.data ?? []) {
        botLinkedUsers.set({ role: String(row.role) }, Number(row.count) || 0);
      }
    } catch (error) {
      this.logger.debug(
        `bot_linked_users yangilanmadi: ${this.transport.describe(error)}`,
      );
    }
  }

  private async startPolling(): Promise<void> {
    if (this.pollingStarted) return;
    this.pollingStarted = true;
    try {
      const info = await this.transport.getWebhookInfo();
      if (info?.url) {
        this.stopReason =
          "webhook o'rnatilgan — polling ishga tushmaydi (ikki transport yonma-yon ishlamaydi)";
        this.logger.warn(this.stopReason);
        return;
      }
    } catch (error) {
      this.logger.warn(
        `getWebhookInfo: ${this.transport.describe(error)} — polling baribir boshlanadi`,
      );
    }
    this.offset = await this.sessions
      .getPollOffset(this.config.slug)
      .catch(() => 0);
    this.running = true;
    this.logger.log('Telegram bot polling (zaxira, leader) boshlandi');
    void this.pollOnce();
  }

  /** Bitta getUpdates sikli; keyingisini o'zi rejalashtiradi. */
  async pollOnce(): Promise<void> {
    if (!this.running) return;
    try {
      const updates = await this.transport.getUpdates(
        this.offset,
        TELEGRAM_ALLOWED_UPDATES,
      );
      this.failures = 0;
      if (!this.running) return;
      if (updates.length) {
        for (const update of updates) {
          this.offset = update.update_id + 1;
          // Ishlov kutilmaydi: per-chat navbat router ichida.
          void this.router.dispatch(this.config.slug, update);
        }
        await this.sessions
          .setPollOffset(this.config.slug, this.offset)
          .catch((error: unknown) =>
            this.logger.warn(
              `polling offset saqlanmadi: ${this.transport.describe(error)}`,
            ),
          );
      }
      this.next(200);
    } catch (error) {
      if (error instanceof TelegramApiError && error.kind === 'unauthorized') {
        this.healthy = false;
        this.tokenRejected = true;
        this.recordCheck(error);
        botTokenHealthy.set({ bot: this.config.slug }, 0);
        this.stopReason = `getUpdates ${error.status}: token buzuq — polling to'xtadi`;
        this.running = false;
        this.cancelTokenRetry();
        this.logger.error(this.stopReason);
        return;
      }
      this.failures += 1;
      const delay = pollBackoffMs(this.failures);
      if (this.failures === 1 || delay === POLL_BACKOFF_MAX_MS) {
        this.logger.error(
          `getUpdates xato (${this.failures}-marta, keyingisi ${delay / 1000}s dan keyin): ${this.transport.describe(error)}${error instanceof TelegramApiError && error.status === 409 ? " — 409 Conflict: boshqa nusxa polling qilyapti yoki webhook o'rnatilgan" : ''}`,
        );
      }
      this.next(delay);
    }
  }

  private next(delayMs: number): void {
    if (!this.running) return;
    this.timer = this.schedule(() => void this.pollOnce(), delayMs);
  }
}
