import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import {
  AUTO_DISPATCH_CHECK_MS,
  AUTO_DISPATCH_RPC_TIMEOUT_MS,
  MANUAL_MODE_LEASE_SECONDS,
  Roles,
  TEZKOR_DISPATCH_SYSTEM_CMD,
  TEZKOR_SYSTEM_STATUS_EVENT,
  dispatchFlagOff,
  nextAutoDispatchState,
  type AutoDispatchTracker,
  type TezkorSystemStatusView,
} from '@app/common';
import { RealtimeGateway, roleRoom } from '../realtime/realtime.gateway';
import { isTezkorEnabled } from './tezkor-enabled.guard';

/** Holat push'ini oladigan rollar (`role:<rol>` xonalari). */
const STATUS_ROOMS = [
  Roles.DISPATCHER,
  Roles.SENIOR_DISPATCHER,
  Roles.ADMIN,
  Roles.SUPERADMIN,
] as const;

interface DispatchHealthData {
  healthy?: unknown;
  reasons?: unknown;
  tick_age_seconds?: unknown;
  lag_seconds?: unknown;
  manual_mode?: { active?: unknown; since?: unknown; until?: unknown };
}

const numOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const strOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/**
 * Elchi Tezkor (BE-03 PR-C) — J-35: dispatch-service sog'lig'i va qo'lda
 * rejim (DP-09). Gateway har 10 s da `dispatch.system.health` ni so'raydi
 * (3 s kutadi):
 *  - javob yo'q / `healthy: false` ketma-ket 2 marta → `auto_dispatch = off`
 *    (panelda «Avtomatik tanlash o'chiq»), dispetcherlarga
 *    `tezkor.system.status`; dispatch javob bersa — qo'lda rejim ijarasi
 *    (`dispatch.system.manual_mode`, 60 s, har tekshiruvda yangilanadi) —
 *    yangi ishlar `mode = manual`;
 *  - ketma-ket 2 marta sog' → `on`, `manual_mode { on: false }` (qo'lda
 *    ishlar qidiruvga, sverka), push.
 * `off` paytida `POST /tezkor/dispatch/jobs/:orderId/assign` order-service'ga
 * (`order.city.assign_manual`), ro'yxat — order navbatiga yo'naltiriladi.
 *
 * Gateway bitta nusxa (holat xotirada). `TEZKOR_ENABLED=false`,
 * `TEZKOR_HEALTH_MONITOR=off` yoki `NODE_ENV=test` — kuzatilmaydi
 * (`auto_dispatch` doim `on`).
 */
@Injectable()
export class TezkorSystemStatusService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(TezkorSystemStatusService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private tracker: AutoDispatchTracker = {
    state: 'on',
    failures: 0,
    successes: 0,
  };
  /** `on` ga qaytdi, lekin dispatch'ga `manual_mode off` hali yetmadi. */
  private resumePending = false;
  private changedAt: Date | null = null;
  private checkedAt: Date | null = null;
  private last: TezkorSystemStatusView['dispatch'] = {
    reachable: false,
    healthy: false,
    reasons: ['not_checked'],
    tick_age_seconds: null,
    lag_seconds: null,
    manual_mode: { active: false, since: null, until: null },
  };
  private monitorEnabled = false;
  now = () => new Date();

  constructor(
    @Inject('DISPATCH') private readonly dispatch: ClientProxy,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly realtime?: RealtimeGateway,
  ) {}

  onModuleInit(): void {
    const read = (key: string) =>
      this.config ? this.config.get<unknown>(key) : process.env[key];
    this.monitorEnabled =
      isTezkorEnabled(read('TEZKOR_ENABLED')) &&
      !dispatchFlagOff(read('TEZKOR_HEALTH_MONITOR'), read('NODE_ENV'));
    if (!this.monitorEnabled || this.timer) return;
    this.timer = setInterval(() => void this.check(), AUTO_DISPATCH_CHECK_MS);
    this.timer.unref?.();
    void this.check();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** `true` — qo'lda rejim: biriktirish / ro'yxat order-service orqali. */
  autoDispatchOff(): boolean {
    return this.monitorEnabled && this.tracker.state === 'off';
  }

  snapshot(): TezkorSystemStatusView {
    return {
      auto_dispatch: this.monitorEnabled ? this.tracker.state : 'on',
      changed_at: this.changedAt ? this.changedAt.toISOString() : null,
      checked_at: this.checkedAt ? this.checkedAt.toISOString() : null,
      dispatch: this.last,
      monitor_enabled: this.monitorEnabled,
    };
  }

  private async rpc<T>(cmd: string, payload: object): Promise<T> {
    return firstValueFrom(
      this.dispatch
        .send<T>({ cmd }, payload)
        .pipe(timeout(AUTO_DISPATCH_RPC_TIMEOUT_MS)),
    );
  }

  /** Bitta tekshiruv (spec'lar to'g'ridan-to'g'ri chaqiradi). */
  async check(): Promise<TezkorSystemStatusView> {
    if (this.inFlight) return this.snapshot();
    this.inFlight = true;
    try {
      let reachable = false;
      let data: DispatchHealthData | null = null;
      try {
        const res = await this.rpc<{ data?: DispatchHealthData }>(
          TEZKOR_DISPATCH_SYSTEM_CMD.health,
          {},
        );
        data = res?.data ?? null;
        reachable = Boolean(data);
      } catch (error) {
        this.logger.debug?.(
          `dispatch sog'lig'i olinmadi: ${(error as Error)?.message ?? 'xato'}`,
        );
      }
      const healthy = reachable && data?.healthy === true;
      this.checkedAt = this.now();
      this.last = {
        reachable,
        healthy,
        reasons: reachable
          ? Array.isArray(data?.reasons)
            ? data.reasons.map(String)
            : []
          : ['unreachable'],
        tick_age_seconds: numOrNull(data?.tick_age_seconds),
        lag_seconds: numOrNull(data?.lag_seconds),
        manual_mode: {
          active: data?.manual_mode?.active === true,
          since: strOrNull(data?.manual_mode?.since),
          until: strOrNull(data?.manual_mode?.until),
        },
      };
      const next = nextAutoDispatchState(this.tracker, healthy);
      this.tracker = {
        state: next.state,
        failures: next.failures,
        successes: next.successes,
      };
      if (next.changed) {
        this.changedAt = this.checkedAt;
        if (next.state === 'on') this.resumePending = true;
        this.logger.warn(
          next.state === 'off'
            ? `J-35: avtomatik tanlash O'CHIQ (qo'lda rejim, DP-09) — ${this.last.reasons.join(', ')}`
            : `J-35: avtomatik tanlash tiklandi`,
        );
      }
      await this.syncManualMode(reachable);
      if (next.changed) this.push();
      return this.snapshot();
    } finally {
      this.inFlight = false;
    }
  }

  /** dispatch'ga ijara (off) yoki tiklash (on); xato — keyingi tekshiruvda. */
  private async syncManualMode(reachable: boolean): Promise<void> {
    if (!reachable) return;
    try {
      if (this.tracker.state === 'off') {
        await this.rpc(TEZKOR_DISPATCH_SYSTEM_CMD.manualMode, {
          on: true,
          lease_seconds: MANUAL_MODE_LEASE_SECONDS,
          reason: `J-35: ${this.last.reasons.join(', ') || 'unhealthy'}`,
        });
      } else if (this.resumePending) {
        await this.rpc(TEZKOR_DISPATCH_SYSTEM_CMD.manualMode, { on: false });
        this.resumePending = false;
      }
    } catch (error) {
      this.logger.warn(
        `J-35: qo'lda rejim dispatch'ga yetmadi (${(error as Error)?.message ?? 'xato'}) — keyingi tekshiruvda`,
      );
    }
  }

  private push(): void {
    if (!this.realtime) return;
    const data = this.snapshot();
    try {
      this.realtime.pushToRooms(
        STATUS_ROOMS.map((role) => roleRoom(role)),
        TEZKOR_SYSTEM_STATUS_EVENT,
        data,
      );
    } catch (error) {
      this.logger.warn(
        `tezkor.system.status yuborilmadi: ${(error as Error)?.message ?? 'xato'}`,
      );
    }
  }
}
