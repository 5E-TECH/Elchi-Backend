import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CITY_YANDEX_ROUTER_TIMEOUT_MS, type CityPoint } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-B) — Yandex Router (Routing API) yo'l masofasi.
 *
 * Kalit `YANDEX_ROUTER_API_KEY` (ixtiyoriy; bo'sh — Yandex chaqirilmaydi,
 * narx zaxira yo'ldan). Taym-aut, xato, kutilmagan javob — `null`
 * (chaqiruvchi zaxiraga o'tadi, narx `price_needs_review`).
 *
 * ⚠️ Javob shakli (`route.legs[].steps[].length`, metr) — Routing API v2
 * hujjatiga ko'ra; haqiqiy kalit bilan tekshirilmagan (Q-20 litsenziya ochiq).
 * Shakl boshqacha bo'lsa — `null`, ya'ni xavfsiz zaxira.
 */
export const YANDEX_ROUTER_URL = 'https://api.routing.yandex.net/v2/route';

@Injectable()
export class YandexRouterClient {
  private readonly logger = new Logger('YandexRouter');
  /** Testlarda almashtiriladi. */
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => fetch(url, init);

  constructor(private readonly config: ConfigService) {}

  private apiKey(): string {
    const raw = this.config.get<unknown>('YANDEX_ROUTER_API_KEY');
    return typeof raw === 'string' ? raw.trim() : '';
  }

  isConfigured(): boolean {
    return this.apiKey().length > 0;
  }

  /** Avtomobil yo'li masofasi, metr; mumkin bo'lmasa — `null`. */
  async distanceMeters(from: CityPoint, to: CityPoint): Promise<number | null> {
    const key = this.apiKey();
    if (!key) return null;
    const url = new URL(YANDEX_ROUTER_URL);
    url.searchParams.set(
      'waypoints',
      `${from.lat},${from.lng}|${to.lat},${to.lng}`,
    );
    url.searchParams.set('mode', 'driving');
    url.searchParams.set('apikey', key);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      CITY_YANDEX_ROUTER_TIMEOUT_MS,
    );
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logger.warn(`Yandex Router HTTP ${response.status} — zaxira`);
        return null;
      }
      return parseYandexRouteDistance(await response.json());
    } catch (error) {
      // Kalit URL'da — xabar/stack LOGGA YOZILMAYDI.
      this.logger.warn(
        `Yandex Router ${
          (error as { name?: string })?.name === 'AbortError'
            ? 'taym-aut'
            : 'xato'
        } — zaxira`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** `route.legs[].steps[].length` yig'indisi (metr); shakl noto'g'ri — `null`. */
export function parseYandexRouteDistance(body: unknown): number | null {
  const legs = (body as { route?: { legs?: unknown } } | null)?.route?.legs;
  if (!Array.isArray(legs) || !legs.length) return null;
  let total = 0;
  for (const leg of legs) {
    const steps = (leg as { steps?: unknown } | null)?.steps;
    if (!Array.isArray(steps)) return null;
    for (const step of steps) {
      const length = (step as { length?: unknown } | null)?.length;
      if (
        typeof length !== 'number' ||
        !Number.isFinite(length) ||
        length < 0
      ) {
        return null;
      }
      total += length;
    }
  }
  return total > 0 ? Math.round(total) : null;
}
