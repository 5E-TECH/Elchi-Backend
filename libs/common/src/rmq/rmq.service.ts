import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  RmqContext,
  RmqOptions,
  RpcException,
  Transport,
} from '@nestjs/microservices';
import * as amqplib from 'amqplib';

/** (BOT-3a) Bootstrap'dagi AMQP ulanish (TCP + handshake) chegarasi. */
export const RMQ_BOOTSTRAP_CONNECT_TIMEOUT_MS = 5_000;
/** (BOT-3a) `ensureQueue` umumiy chegarasi — listen'ni cheksiz to'smasin. */
export const RMQ_ENSURE_QUEUE_TIMEOUT_MS = 15_000;

/**
 * `<navbat>_rescue` dagi xabar yashash muddati. ⚠️ Mavjud navbat argumentini
 * RabbitMQ o'zgartirmaydi: qiymatni almashtirish uchun avval navbat
 * o'chiriladi (`setupRescueQueue` aks holda xato beradi).
 */
export const RMQ_RESCUE_TTL_MS = 24 * 60 * 60_000;
/** Qutqarish — fon ishi: asosiy navbatdan kam joy oladi. */
const RMQ_RESCUE_PREFETCH = 5;

/**
 * Vaqtinchalik xato (`retryLater`): har daqiqada, ~30 daqiqagacha. Bu ham
 * navbat argumenti — o'zgartirilsa avval eski `<navbat>_retry` o'chiriladi.
 */
export const RMQ_RETRY_DELAY_MS = 60_000;
export const RMQ_RETRY_MAX = 30;
export const RMQ_RETRY_HEADER = 'x-elchi-retry';

interface RetryMessage {
  content: Buffer;
  properties: { replyTo?: string; headers?: Record<string, unknown> };
}

/** Nest iste'molchisining kanali (tasdiqli). */
interface RetryChannel {
  assertQueue(queue: string, options: object): Promise<unknown>;
  sendToQueue(
    queue: string,
    content: Buffer,
    options: object,
    done: (failure: Error | null) => void,
  ): boolean;
}

interface RetryQueue {
  queue: string;
  options: {
    durable: true;
    messageTtl: number;
    deadLetterExchange: string;
    deadLetterRoutingKey: string;
  };
  dlq: string;
}

/** Kutsa tuzalishi mumkin: 5xx yoki kutilmagan xato (DB, tarmoq). */
function isTransientError(error: unknown): boolean {
  if (!(error instanceof RpcException)) return true;
  const body = error.getError() as { statusCode?: unknown } | string;
  return typeof body === 'object' && Number(body?.statusCode) >= 500;
}

/**
 * DLX'siz, saqlanmaydigan navbatlar (AI kalit/model sozlamasi, be-brief
 * §6.1). Bu navbatdagi xabarda muhrlangan kalit konverti bo'lishi mumkin —
 * u DLQ'da yoki diskda (persistent) QOLMASLIGI kerak: TTL tugasa xabar
 * shunchaki yo'qoladi, gateway 504 oladi (= hech narsa o'zgarmadi).
 *
 * `durable: true` faqat navbat METADATASI (broker qayta ishga tushganda
 * navbat qoladi), xabarlar `persistent: false`.
 */
export interface RmqNoDlxQueueProfile {
  /** Navbat nomi env berilmasa. */
  defaultName: string;
  messageTtl: number;
  prefetch: number;
}

export const RMQ_NO_DLX_QUEUES: Readonly<Record<string, RmqNoDlxQueueProfile>> =
  Object.freeze({
    AI_CONFIG: {
      defaultName: 'ai_config_queue',
      messageTtl: 8000,
      prefetch: 4,
    },
  });

export function rmqNoDlxProfile(queueId: string): RmqNoDlxQueueProfile | null {
  return Object.prototype.hasOwnProperty.call(RMQ_NO_DLX_QUEUES, queueId)
    ? RMQ_NO_DLX_QUEUES[queueId]
    : null;
}

export interface NackOptions {
  requeue?: boolean;
}

@Injectable()
export class RmqService {
  private readonly logger = new Logger(RmqService.name);
  private readonly retryQueues = new Map<string, RetryQueue>();

  constructor(private readonly configService: ConfigService) {}

  private getQueueNames(queueId: string): {
    main: string;
    dlq: string;
    dlx: string;
  } {
    const main =
      this.configService.get<string>(`RABBITMQ_${queueId}_QUEUE`) ||
      rmqNoDlxProfile(queueId)?.defaultName ||
      this.configService.get<string>(`RABBITMQ_${queueId}_QUEUE`)!;
    return {
      main,
      dlq: `${main}_dlq`,
      dlx: `${main}_dlx`,
    };
  }

  /**
   * Idempotent DLQ topology setup. Call once on service startup before
   * connectMicroservice. Asserts: DLX (direct), DLQ (durable), and binding.
   *
   * ⚠️ SHU YERDA MAVJUD NAVBAT ARGUMENTLARI HAM TEKSHIRILADI.
   *
   * NEGA. 2026-09-14 da produksiya TO'LIQ TO'XTADI: `RMQ_RPC_TTL_MS` sukuti
   * 10 000 dan 60 000 ga o'zgartirildi, RabbitMQ esa MAVJUD navbatning
   * argumentini o'zgartirishga ruxsat bermaydi —
   * `PRECONDITION_FAILED: inequivalent arg 'x-message-ttl'`. NestJS RMQ
   * transporti navbatni o'zi e'lon qiladi, xato esa KANAL darajasida
   * yuzaga keladi va jurnalga TUSHMAYDI: 14 ta servis ham "Up" ko'rinadi,
   * birortasida iste'molchi yo'q, har bir so'rov 504 bilan tugaydi. Ya'ni
   * eng yomon nosozlik turi — belgisiz.
   *
   * Endi startda navbat argumentlari ataylab tekshiriladi va nomuvofiqlik
   * ANIQ xato + tuzatish buyrug'i bilan jurnalga yoziladi. Bu tekshiruv
   * nosozlikni to'sa olmaydi (navbatni e'lon qilish baribir transportning
   * ishi), lekin sababni bir zumda ko'rsatadi.
   */
  async setupDlqTopology(queueId: string): Promise<void> {
    const url = this.configService.get<string>('RABBITMQ_URI')!;
    const { main, dlq, dlx } = this.getQueueNames(queueId);
    if (rmqNoDlxProfile(queueId)) {
      // DLX/DLQ YO'Q (ataylab) — faqat argumentlar mosligi tekshiriladi.
      await this.assertMainQueueArgsMatch(url, queueId, main);
      return;
    }
    const connection = await this.connect(url);
    const channel = await connection.createChannel();
    try {
      await channel.assertExchange(dlx, 'direct', { durable: true });
      await channel.assertQueue(dlq, { durable: true });
      await channel.bindQueue(dlq, dlx, dlq);
      this.logger.log(
        `DLQ topology ready for ${queueId}: main=${main}, dlx=${dlx}, dlq=${dlq}`,
      );
    } finally {
      await channel.close();
      await connection.close();
    }

    await this.assertMainQueueArgsMatch(url, queueId, main);
  }

  /**
   * (BOT-3a) Navbatni PUBLISHER tomonida ham e'lon qilish — iste'molchi
   * (`getOptions`) bilan AYNI argumentlar (`mainQueueArguments`), ya'ni
   * ekvivalent va idempotent. Mijozlar `noAssert: true` (RmqModule): navbat
   * hali yo'q paytda (yangi navbat, deploy tartibi, tozalangan broker)
   * yuborilgan xabarni RabbitMQ JIM tashlab yuboradi — publisher bootstrap'ida
   * shu chaqiriladi. Xato — faqat log (servis ishga tushaveradi).
   */
  async ensureQueue(
    queueId: string,
    timeoutMs = RMQ_ENSURE_QUEUE_TIMEOUT_MS,
  ): Promise<void> {
    const { main } = this.getQueueNames(queueId);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${timeoutMs} ms ichida tugamadi`)),
        timeoutMs,
      );
      timer.unref?.();
    });
    try {
      await Promise.race([this.declareMainQueue(queueId, main), timeout]);
      this.logger.log(`Queue ensured for ${queueId}: ${main}`);
    } catch (error) {
      this.logger.warn(
        `Navbat e'lon qilinmadi (${main}): ${(error as Error)?.message ?? String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `<navbat>_rescue` — asosiy navbatda muddati o'tgan xabarlarning NUSXASI
   * (mavjud DLX'ga ikkinchi bog'lanish, DLQ o'zgarmaydi). Ulangan paytdan
   * boshlab tushganlari keladi: DLQ'dagi eski xabarlarga tegilmaydi.
   *
   * Navbat shu yerda e'lon qilinadi: argument yoki ruxsat xatosi shu chaqiruvda
   * ko'rinadi, Nest transportida esa u servis ishga tushishini osiltirardi.
   * Qaysi xabar qayta bajarilishini iste'molchi hal qiladi.
   *
   * `<navbat>_retry` ham shu yerda: `retryLater` qo'ygan xabar muddati o'tgach
   * (`retryDelayMs`) qutqarish navbatiga tushadi va yana bajariladi.
   */
  async setupRescueQueue(
    queueId: string,
    retryDelayMs = RMQ_RETRY_DELAY_MS,
  ): Promise<RmqOptions> {
    const url = this.configService.get<string>('RABBITMQ_URI')!;
    const { main, dlq, dlx } = this.getQueueNames(queueId);
    const queue = `${main}_rescue`;
    const queueOptions = { durable: true, messageTtl: RMQ_RESCUE_TTL_MS };
    const retry: RetryQueue = {
      queue: `${main}_retry`,
      options: {
        durable: true,
        messageTtl: retryDelayMs,
        deadLetterExchange: '',
        deadLetterRoutingKey: queue,
      },
      dlq,
    };
    const connection = await this.connect(url);
    try {
      const channel = await connection.createChannel();
      channel.on('error', () => undefined);
      await channel.assertExchange(dlx, 'direct', { durable: true });
      await channel.assertQueue(queue, queueOptions);
      await channel.bindQueue(queue, dlx, dlq);
      await channel.assertQueue(retry.queue, retry.options);
      await channel.close().catch(() => undefined);
    } finally {
      await connection.close().catch(() => undefined);
    }
    this.retryQueues.set(queueId, retry);
    return {
      transport: Transport.RMQ,
      options: {
        urls: [url],
        queue,
        queueOptions,
        // Broker tozalansa qayta ulanishda bog'lanish ham tiklanadi.
        exchange: dlx,
        exchangeType: 'direct',
        routingKey: dlq,
        socketOptions: { connectionOptions: { noDelay: true } },
        prefetchCount: RMQ_RESCUE_PREFETCH,
        isGlobalPrefetchCount: false,
        noAck: false,
        persistent: true,
      },
    };
  }

  private async declareMainQueue(queueId: string, main: string) {
    await this.setupDlqTopology(queueId);
    const url = this.configService.get<string>('RABBITMQ_URI')!;
    const connection = await this.connect(url);
    try {
      const channel = await connection.createChannel();
      channel.on('error', () => undefined);
      await channel.assertQueue(main, {
        durable: true,
        ...this.mainQueueArguments(queueId),
      });
      await channel.close().catch(() => undefined);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  /**
   * (BOT-3a) Bootstrap ulanishi: handshake chegarasi + ulanish `error`
   * tinglovchisi — osilgan broker listen'ni cheksiz to'smaydi, CONNECTION_FORCED
   * kabi xato jarayonni uncaught `error` bilan yiqitmaydi.
   */
  private async connect(url: string) {
    const connection = await amqplib.connect(url, {
      timeout: RMQ_BOOTSTRAP_CONNECT_TIMEOUT_MS,
    });
    connection.on('error', (error: unknown) =>
      this.logger.warn(
        `RabbitMQ bootstrap ulanishi: ${(error as Error)?.message ?? String(error)}`,
      ),
    );
    return connection;
  }

  /**
   * Mavjud asosiy navbat argumentlari kod kutayotgani bilan mos keladimi.
   *
   * Tekshiruv ALOHIDA kanalda bajariladi: `assertQueue` nomuvofiqlikda
   * kanalni yopadi, ya'ni uni DLQ o'rnatilishi bilan bitta kanalda
   * qilib bo'lmaydi.
   */
  private async assertMainQueueArgsMatch(
    url: string,
    queueId: string,
    main: string,
  ): Promise<void> {
    const expected = this.mainQueueArguments(queueId);
    const connection = await this.connect(url);
    const channel = await connection.createChannel();

    // Kanal xatosi ulanishni yiqitmasligi uchun — biz uni O'ZIMIZ hal qilamiz.
    channel.on('error', () => undefined);

    try {
      await channel.checkQueue(main);
    } catch {
      // Navbat hali yo'q — transport uni to'g'ri argumentlar bilan yaratadi.
      await connection.close().catch(() => undefined);
      return;
    }

    try {
      const verifyChannel = await connection.createChannel();
      verifyChannel.on('error', () => undefined);
      await verifyChannel.assertQueue(main, {
        durable: true,
        ...expected,
      });
      await verifyChannel.close().catch(() => undefined);
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.logger.error(
        `⚠️ NAVBAT ARGUMENTLARI MOS EMAS: '${main}'.\n` +
          `   ${message}\n` +
          `   Sabab: kodda navbat argumenti o'zgargan, RabbitMQ esa MAVJUD ` +
          `navbatni qayta e'lon qilishga ruxsat bermaydi.\n` +
          `   Oqibati: bu servis navbatga ULANA OLMAYDI — iste'molchi ` +
          `bo'lmaydi va so'rovlar 504 bilan tugaydi.\n` +
          `   Tuzatish (navbat BO'SH ekanini tekshirib): ` +
          `docker exec elchi-rabbitmq rabbitmqctl delete_queue ${main}`,
      );
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  /**
   * Asosiy navbatning argumentlari — `getOptions` bilan BITTA manbadan.
   * Ikki joyda takrorlansa, ular jimgina ajralib ketadi va aynan shu
   * nomuvofiqlik produksiyani to'xtatadi.
   */
  private mainQueueArguments(queueId: string): {
    messageTtl: number;
    deadLetterExchange?: string;
    deadLetterRoutingKey?: string;
  } {
    const noDlx = rmqNoDlxProfile(queueId);
    if (noDlx) return { messageTtl: noDlx.messageTtl };
    const { dlq, dlx } = this.getQueueNames(queueId);
    return {
      messageTtl: this.resolveTtlMs(),
      deadLetterExchange: dlx,
      deadLetterRoutingKey: dlq,
    };
  }

  /**
   * Navbatdagi xabarning yashash muddati (audit C5).
   *
   * ⚠️ BU QIYMATNI O'ZGARTIRISH — INFRATUZILMA O'ZGARISHI, ODDIY DEPLOY EMAS.
   * RabbitMQ mavjud navbatning argumentini o'zgartirishga ruxsat bermaydi;
   * o'zgartirilsa har bir servis navbatga ulana olmay qoladi (2026-09-14
   * produksiya to'xtashi aynan shundan bo'lgan). Yangi qiymatga o'tish
   * tartibi: navbatlar BO'SH ekaniga ishonch hosil qiling →
   * `rabbitmqctl delete_queue <navbat>` → servislarni qayta ishga tushiring.
   *
   * NEGA 60 000. 10 sekund navbatda KUTISH vaqtini cheklardi: iste'molchi
   * band bo'lsa xabar kechikmasdan DLQ'ga tushardi, ya'ni yuk oshganda tizim
   * sekinlashmasdan YO'QOTA boshlardi. 60 s — RPC timeout'laridan (5–10 s)
   * ancha katta, normal ishda hech qachon tegmaydi.
   */
  private resolveTtlMs(): number {
    const ttl = Number(
      this.configService.get<string>('RMQ_RPC_TTL_MS') ?? 60000,
    );
    return Number.isFinite(ttl) && ttl > 0 ? ttl : 60000;
  }

  getOptions(queueId: string, noAck = false): RmqOptions {
    // TTL bitta manbadan (`resolveTtlMs`) — startdagi tekshiruv ham,
    // transport ham aynan bir xil qiymatni ishlatishi SHART, aks holda
    // ular jimgina ajralib ketadi va navbat e'loni yiqiladi.
    const ttl = this.resolveTtlMs();
    // Per-consumer prefetch: bound how many unacked messages a single service
    // instance holds (Scale NOW-1). With prefetch UNSET (NestJS default 0 =
    // unlimited) a burst shovels unbounded messages into one Node event loop,
    // inflating per-message latency past the 5s/8s RPC timeouts and triggering
    // retry storms; a finite window turns the queue into real backpressure.
    // Money-safe: messages are still individually acked/nacked (noAck=false) and
    // every handler is idempotent (request_id + the cashbox UNIQUE dedup index),
    // so a redelivery from the bounded window can never double-post.
    const prefetch = Number(
      this.configService.get<string>('RMQ_PREFETCH') ?? 20,
    );
    const { main, dlq, dlx } = this.getQueueNames(queueId);
    const noDlx = rmqNoDlxProfile(queueId);
    if (noDlx) {
      return {
        transport: Transport.RMQ,
        options: {
          urls: [this.configService.get<string>('RABBITMQ_URI')!],
          queue: main,
          socketOptions: { connectionOptions: { noDelay: true } },
          prefetchCount: noDlx.prefetch,
          isGlobalPrefetchCount: false,
          // DLX YO'Q: rad etilgan/eskirgan xabar DLQ'ga tushmaydi.
          queueOptions: { durable: true, ...this.mainQueueArguments(queueId) },
          noAck,
          persistent: false,
        },
      };
    }

    return {
      transport: Transport.RMQ,
      options: {
        urls: [this.configService.get<string>('RABBITMQ_URI')!],
        queue: main,
        /**
         * ⚠️ TCP_NODELAY — har bir RMQ borib-kelishidan ~43 ms olib
         * tashlaydi. Produksiyada o'lchangan: 45,4 ms → 2,6 ms (17×).
         * Sabab: Nagle algoritmi + delayed ACK kichik AMQP kadrini ~40 ms
         * ushlab turadi. Mijoz tomoni `rmq.module.ts` da, izoh ham o'sha
         * yerda batafsil.
         */
        socketOptions: {
          connectionOptions: { noDelay: true },
        },
        prefetchCount:
          Number.isFinite(prefetch) && prefetch > 0 ? prefetch : 20,
        isGlobalPrefetchCount: false,
        queueOptions: {
          durable: true,
          messageTtl: ttl,
          deadLetterExchange: dlx,
          deadLetterRoutingKey: dlq,
        },
        noAck,
        persistent: true,
      },
    };
  }

  ack(context: RmqContext) {
    const channel = context.getChannelRef();
    const originalMessage = context.getMessage();
    channel.ack(originalMessage);
  }

  /**
   * Default behavior: requeue=false → message dead-lettered to DLQ
   * (configured via deadLetterExchange in queueOptions).
   * Pass { requeue: true } for transient retries.
   */
  nack(context: RmqContext, options: NackOptions = {}) {
    const channel = context.getChannelRef();
    const originalMessage = context.getMessage();
    const requeue = options.requeue === true;
    channel.nack(originalMessage, false, requeue);
  }

  /**
   * Smart nack: chooses requeue strategy based on error type and redelivery flag.
   * - RpcException (validation / business rule) → DLQ immediately
   * - Other errors (transient): first failure → requeue once; if already redelivered → DLQ
   */
  nackForError(context: RmqContext, error: unknown) {
    const message = context.getMessage();
    const wasRedelivered = message?.fields?.redelivered === true;

    if (error instanceof RpcException) {
      this.nack(context, { requeue: false });
      return;
    }

    if (wasRedelivered) {
      this.logger.warn(
        `Message redelivered and failed again, sending to DLQ: ${(error as Error)?.message}`,
      );
      this.nack(context, { requeue: false });
      return;
    }

    /**
     * ⚠️ JAVOB KUTILAYOTGAN SO'ROV (RPC, `replyTo` bor) QAYTA NAVBATGA QO'YILMAYDI
     * (skan auditi 2026-11-28).
     *
     * So'ragan tomon xato javobini ALLAQACHON oldi (yoki timeout bilan voz
     * kechdi). Qayta navbatga qo'yilgan xabar millisekundlar ichida yana
     * bajarilardi — javobini hech kim kutmaydi, lekin yozuvi (masalan skan-qabul)
     * orqada commit bo'lardi: operator xato ko'rardi, ikkinchi skan esa
     * «allaqachon» olardi; sekin paytda bu yuklamani ham ikkilantirardi.
     * Qayta urinishni chaqiruvchi o'zi qiladi (`rmqSend` / foydalanuvchi). Event
     * (`emit`, `replyTo` yo'q) — avvalgidek bir marta qayta urinadi.
     */
    if (message?.properties?.replyTo) {
      this.logger.warn(
        `RPC request failed (caller already answered), not requeueing: ${(error as Error)?.message}`,
      );
      this.nack(context, { requeue: false });
      return;
    }

    this.logger.warn(
      `Transient error, requeueing for one retry: ${(error as Error)?.message}`,
    );
    this.nack(context, { requeue: true });
  }

  /**
   * Javob kutilmaydigan hodisa vaqtinchalik xato bilan tugadi — xabar
   * `<navbat>_retry` ga o'tadi va keyinroq yana bajariladi. `false` — bu yo'l
   * mos emas (javob kutilyapti, xato doimiy, navbat tayyor emas): chaqiruvchi
   * odatdagidek `nackForError` qiladi.
   *
   * Faqat takrorga chidamli handler'lar uchun. Urinishlar tugasa xabar DLQ'da.
   */
  async retryLater(
    context: RmqContext,
    queueId: string,
    error: unknown,
  ): Promise<boolean> {
    const retry = this.retryQueues.get(queueId);
    const message = context.getMessage() as RetryMessage;
    if (!retry || message.properties.replyTo || !isTransientError(error)) {
      return false;
    }
    const headers = message.properties.headers ?? {};
    const attempt = Number(headers[RMQ_RETRY_HEADER] ?? 0) + 1;
    const exhausted = attempt > RMQ_RETRY_MAX;
    const reason = (error as Error)?.message ?? String(error);
    try {
      const channel = context.getChannelRef() as RetryChannel;
      // Yo'q navbatga yuborilgan xabarni broker jim tashlab yuboradi.
      if (!exhausted) await channel.assertQueue(retry.queue, retry.options);
      await new Promise<void>((resolve, reject) =>
        channel.sendToQueue(
          exhausted ? retry.dlq : retry.queue,
          message.content,
          {
            persistent: true,
            headers: {
              ...Object.fromEntries(
                Object.entries(headers).filter(
                  ([name]) => !/^x-(first-|last-)?death/.test(name),
                ),
              ),
              [RMQ_RETRY_HEADER]: attempt,
            },
          },
          (failure) => (failure ? reject(failure) : resolve()),
        ),
      );
    } catch (failure) {
      this.logger.error(
        `qayta urinish navbatiga qo'yilmadi (${retry.queue}): ${(failure as Error)?.message}`,
      );
      return false;
    }
    this.ack(context);
    this.logger.warn(
      exhausted
        ? `${RMQ_RETRY_MAX} urinishdan keyin ham bajarilmadi — DLQ'ga: ${reason}`
        : `vaqtinchalik xato, qayta urinish ${attempt}/${RMQ_RETRY_MAX}: ${reason}`,
    );
    return true;
  }
}
