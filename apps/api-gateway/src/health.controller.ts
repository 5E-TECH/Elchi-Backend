import {
  Controller,
  Get,
  HttpStatus,
  Inject,
  Logger,
  Optional,
  Res,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import type { AiHealthState } from '@app/common';
import { Public } from './auth/public.decorator';
import { AiStatusPoller } from './ai/ai-status.poller';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';

/**
 * Ifpimq2x (N21) — `error` erkin matn, UI esa sababni tur bo'yicha ko'rsatadi:
 *   - `timeout` — servis PROBE_TIMEOUT_MS ichida javob bermadi;
 *   - `down` — RPC xatosi (ulanish/marshrut yo'q va h.k.);
 *   - `reported` — servis javob berdi, lekin o'zini `degraded`/`down` dedi;
 *   - `not_registered` — gateway'da bu servis mijozi yo'q.
 * Faqat yopiq ro'yxat — ichki tafsilot sizmaydi (@Public endpoint).
 *
 * (oFfOWGuo, xavfsizlik P2) `error` ham endi FAQAT holat matni
 * (`READINESS_ERROR_TEXT`; `reported` da — `reported degraded|down`):
 * ilgari RPC istisnosining xom `message` i
 * (masalan `connect ECONNREFUSED 172.18.0.5:5672`) @Public javobda
 * qaytardi. Xom matn faqat server logida (warn). Matnlar FE
 * `classifyProblem` (system-ops) bilan mos: /timeout/, /^reported/,
 * /not registered/.
 */
export const READINESS_ERROR_TEXT: Readonly<
  Record<Exclude<ServiceHealthErrorKind, 'reported'>, string>
> = {
  timeout: 'timeout',
  down: 'unavailable',
  not_registered: 'client not registered',
};

export type ServiceHealthErrorKind =
  'timeout' | 'down' | 'reported' | 'not_registered';

interface ServiceHealth {
  service: string;
  status: 'ok' | 'down' | 'unknown';
  latency_ms?: number;
  error?: string;
  /** Faqat status `ok` bo'lmaganda. */
  error_kind?: ServiceHealthErrorKind;
  /**
   * (BOT-3a) Faqat `NOTIFICATION` qatorida: Telegram bot navbati
   * (`NOTIFICATION_BOT`) tekshiruvi. Alohida xizmat qatori EMAS — navbat
   * ishlamasa NOTIFICATION qatori `down` (sabab shu yerdan).
   */
  bot_queue?: Omit<ServiceHealth, 'service' | 'bot_queue'>;
}

const SERVICE_HEALTH_PROBES: Array<{ token: string; cmd: string }> = [
  { token: 'IDENTITY', cmd: 'identity.health' },
  { token: 'ORDER', cmd: 'salom_ber_order' },
  { token: 'CATALOG', cmd: 'catalog.health' },
  { token: 'LOGISTICS', cmd: 'logistics.health' },
  { token: 'FINANCE', cmd: 'finance.health' },
  { token: 'NOTIFICATION', cmd: 'notification.health' },
  { token: 'INTEGRATION', cmd: 'integration.health' },
  { token: 'ANALYTICS', cmd: 'analytics.health' },
  { token: 'BRANCH', cmd: 'branch.health' },
  { token: 'INVESTOR', cmd: 'investor.health' },
  { token: 'FILE', cmd: 'file.health' },
  { token: 'C2C', cmd: 'c2c.health' },
  { token: 'SEARCH', cmd: 'search.health' },
  // AI buyurtma (ai-service, port 3024). ⚠️ Bu yerda FAQAT readiness — liveness
  // (`GET /health`) ai-service'ni kutmaydi, poller keshini o'qiydi.
  { token: 'AI', cmd: 'ai.health' },
  // Elchi Tezkor dispatch-service (port 3025, BE-01 PR-2). Readiness'ga kiradi:
  // deploy darvozasi (deploy.yml `readiness_gate`) uni ham kutadi.
  { token: 'DISPATCH', cmd: 'dispatch.health' },
];

const PROBE_TIMEOUT_MS = 1500;

@ApiTags('Health')
@SkipThrottle()
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);
  private readonly clients: Map<string, ClientProxy>;

  constructor(
    @Inject('IDENTITY') identityClient: ClientProxy,
    @Inject('ORDER') orderClient: ClientProxy,
    @Inject('CATALOG') catalogClient: ClientProxy,
    @Inject('LOGISTICS') logisticsClient: ClientProxy,
    @Inject('FINANCE') financeClient: ClientProxy,
    @Inject('NOTIFICATION') notificationClient: ClientProxy,
    @Inject('INTEGRATION') integrationClient: ClientProxy,
    @Inject('ANALYTICS') analyticsClient: ClientProxy,
    @Inject('BRANCH') branchClient: ClientProxy,
    @Inject('INVESTOR') investorClient: ClientProxy,
    @Inject('FILE') fileClient: ClientProxy,
    @Inject('C2C') c2cClient: ClientProxy,
    @Inject('SEARCH') searchClient: ClientProxy,
    // Ixtiyoriy (oxirida) — mavjud pozitsion konstruktor chaqiruvlari buzilmaydi.
    @Optional() @Inject('AI') aiClient?: ClientProxy,
    @Optional() private readonly aiStatus?: AiStatusPoller,
    @Optional()
    @Inject('NOTIFICATION_BOT')
    notificationBotClient?: ClientProxy,
    // Ixtiyoriy va OXIRIDA — mavjud pozitsion chaqiruvlar buzilmaydi. Modulda
    // har doim ro'yxatdan o'tgan; yo'q bo'lsa qator `not_registered`.
    @Optional() @Inject('DISPATCH') dispatchClient?: ClientProxy,
  ) {
    this.clients = new Map<string, ClientProxy>([
      ['IDENTITY', identityClient],
      ['ORDER', orderClient],
      ['CATALOG', catalogClient],
      ['LOGISTICS', logisticsClient],
      ['FINANCE', financeClient],
      ['NOTIFICATION', notificationClient],
      ['INTEGRATION', integrationClient],
      ['ANALYTICS', analyticsClient],
      ['BRANCH', branchClient],
      ['INVESTOR', investorClient],
      ['FILE', fileClient],
      ['C2C', c2cClient],
      ['SEARCH', searchClient],
    ]);
    if (aiClient) {
      this.clients.set('AI', aiClient);
    }
    if (notificationBotClient) {
      this.clients.set('NOTIFICATION_BOT', notificationBotClient);
    }
    if (dispatchClient) {
      this.clients.set('DISPATCH', dispatchClient);
    }
  }

  /**
   * Liveness — tez va faqat gateway'ning o'zi.
   *
   * ⚠️ `ai` maydoni (bVeyEuIR #2) AiStatusPoller KESHIDAN o'qiladi — bu
   * metod SINXRON va RMQ'ni HECH QACHON kutmaydi: ai-service sekinlashsa ham
   * gateway healthcheck'i yiqilmaydi. Qiymat: enabled | disabled |
   * cap_exceeded | unknown.
   */
  @Public()
  @Get()
  @ApiOperation({ summary: 'Liveness check — fast, gateway-only' })
  check(): {
    status: string;
    timestamp: string;
    service: string;
    ai: AiHealthState;
  } {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      service: 'api-gateway',
      ai: this.aiStatus?.getState() ?? 'unknown',
    };
  }

  /**
   * Readiness probe — pings every downstream service via RMQ in parallel.
   * Returns 200 only when all are reachable; 503 if any are down so that K8s
   * (or a load balancer) takes the gateway out of rotation.
   */
  @Public()
  @Get('readiness')
  @ApiOperation({
    summary: 'Readiness check — pings every downstream service',
    description:
      '`services[]`: `{service, status: ok|down|unknown, latency_ms?, error?, error_kind?}`. ' +
      'BOT-3a: `NOTIFICATION` qatorida `bot_queue` (Telegram bot navbati; ishlamasa qator `down`). ' +
      'Ifpimq2x: `error_kind` (faqat ok bo‘lmaganda) — `timeout` | `down` | `reported` | `not_registered`.',
  })
  async readiness(@Res({ passthrough: true }) res: Response) {
    // (BOT-3a) Telegram bot navbati: handler ikkala navbatda bor — javob
    // faqat notification-service shu navbatni tinglayotgan bo'lsa keladi.
    // Mijoz (ixtiyoriy) ro'yxatdan o'tmagan bo'lsa tekshirilmaydi.
    const [probes, botQueue] = await Promise.all([
      Promise.all(
        SERVICE_HEALTH_PROBES.map((probe) =>
          this.probeOne(probe.token, probe.cmd),
        ),
      ),
      this.clients.has('NOTIFICATION_BOT')
        ? this.probeOne('NOTIFICATION_BOT', 'notification.health')
        : Promise.resolve(undefined),
    ]);
    if (botQueue) {
      const notification = probes.find((p) => p.service === 'NOTIFICATION');
      if (notification) {
        const queue: ServiceHealth['bot_queue'] & object = {
          status: botQueue.status,
          latency_ms: botQueue.latency_ms,
          error: botQueue.error,
          error_kind: botQueue.error_kind,
        };
        notification.bot_queue = queue;
        if (notification.status === 'ok' && queue.status !== 'ok') {
          notification.status = queue.status;
          notification.error = queue.error;
          notification.error_kind = queue.error_kind;
        }
      }
    }

    const allOk = probes.every((p) => p.status === 'ok');
    res.status(allOk ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);

    return {
      status: allOk ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      services: probes,
    };
  }

  private async probeOne(token: string, cmd: string): Promise<ServiceHealth> {
    const client = this.clients.get(token);
    if (!client) {
      return {
        service: token,
        status: 'unknown',
        error: READINESS_ERROR_TEXT.not_registered,
        error_kind: 'not_registered',
      };
    }

    const startedAt = Date.now();
    try {
      const reply: unknown = await firstValueFrom(
        client.send({ cmd }, {}).pipe(timeout(PROBE_TIMEOUT_MS)),
      );
      // Servis javob berdi, lekin o'zini `degraded`/`down` deb bildirdi
      // (masalan notification-service: bot tokeni getMe'dan o'tmadi —
      // Mvx0h1Fv #5). Boshqa matnlar (`Hammasi chotki ishlayapti!`) — ok.
      const reported =
        reply && typeof reply === 'object'
          ? (reply as { status?: unknown }).status
          : undefined;
      if (reported === 'degraded' || reported === 'down') {
        return {
          service: token,
          status: 'down',
          latency_ms: Date.now() - startedAt,
          // Faqat servis o'zi bildirgan holat (`degraded` | `down`).
          error: `reported ${reported}`,
          error_kind: 'reported',
        };
      }
      return {
        service: token,
        status: 'ok',
        latency_ms: Date.now() - startedAt,
      };
    } catch (error) {
      const kind: ServiceHealthErrorKind =
        error instanceof TimeoutError ? 'timeout' : 'down';
      // Xom sabab faqat server logida (javobda emas — oFfOWGuo).
      this.logger.warn(
        `readiness ${token}: ${kind} — ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        service: token,
        status: 'down',
        latency_ms: Date.now() - startedAt,
        error: READINESS_ERROR_TEXT[kind],
        error_kind: kind,
      };
    }
  }
}
