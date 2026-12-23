import { ExecutionContext, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientIpThrottlerGuard } from '../auth/client-ip-throttler.guard';

/** Alohida throttler nomi — global 'default' hisoblagichiga tegmaydi. */
export const TEZKOR_GPS_THROTTLER_NAME = 'tezkor-gps';
/** Har 15 s da 1 paket (4/min) + oflayn navbatni bo'shatish zaxirasi. */
export const TEZKOR_GPS_THROTTLE_LIMIT_DEFAULT = 40;
export const TEZKOR_GPS_THROTTLE_TTL_MS_DEFAULT = 60_000;

const MIN_TTL_MS = 1000;

/**
 * Elchi Tezkor (BE-03 PR-A) — `POST /tezkor/courier/locations` uchun
 * KURYER bo'yicha (JWT `sub`) rate limit; `UserThrottlerGuard` naqshi.
 * Global 60/route ham amalda qoladi. Hisoblagich jarayon xotirasida
 * (replika bo'yicha). Env: `TEZKOR_GPS_THROTTLE_LIMIT` /
 * `TEZKOR_GPS_THROTTLE_TTL_MS` (sukut 40 / 60000). Oshsa — 429.
 */
@Injectable()
export class TezkorGpsThrottlerGuard extends ClientIpThrottlerGuard {
  @Optional()
  @Inject(ConfigService)
  private readonly config?: ConfigService;

  canActivate(context: ExecutionContext): Promise<boolean> {
    const limit = this.readInt(
      'TEZKOR_GPS_THROTTLE_LIMIT',
      1,
      TEZKOR_GPS_THROTTLE_LIMIT_DEFAULT,
    );
    const ttl = this.readInt(
      'TEZKOR_GPS_THROTTLE_TTL_MS',
      MIN_TTL_MS,
      TEZKOR_GPS_THROTTLE_TTL_MS_DEFAULT,
    );
    return this.handleRequest({
      context,
      limit,
      ttl,
      blockDuration: ttl,
      throttler: { name: TEZKOR_GPS_THROTTLER_NAME, limit, ttl },
      getTracker: (req: Record<string, any>) => this.getTracker(req),
      generateKey: (ctx: ExecutionContext, tracker: string, name: string) =>
        this.generateKey(ctx, tracker, name),
    });
  }

  protected getTracker(req: Record<string, any>): Promise<string> {
    const rawSub = (req as { user?: { sub?: unknown } | null }).user?.sub;
    const sub =
      typeof rawSub === 'string' || typeof rawSub === 'number'
        ? String(rawSub).trim()
        : '';
    if (sub) return Promise.resolve(`courier-${sub}`);
    return super.getTracker(req);
  }

  private readInt(key: string, min: number, fallback: number): number {
    const raw = this.config?.get<unknown>(key);
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : NaN;
    return Number.isInteger(value) && value >= min ? value : fallback;
  }
}
