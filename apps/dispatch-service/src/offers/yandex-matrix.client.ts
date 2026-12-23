import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const YANDEX_MATRIX_URL =
  'https://api.routing.yandex.net/v2/distancematrix';
/** Tanlash tick'i kutmasin: qisqa taym-aut, xatoda to'g'ri chiziq. */
export const YANDEX_MATRIX_TIMEOUT_MS = 1_500;
/** Dizayn: 60 s kesh. */
export const YANDEX_MATRIX_CACHE_MS = 60_000;
const CACHE_MAX = 2_000;

export interface MatrixPoint {
  lat: number;
  lng: number;
}

/** ~100 m katak — yaqin nuqtalar keshni bo'lishadi. */
const cell = (point: MatrixPoint) =>
  `${point.lat.toFixed(3)},${point.lng.toFixed(3)}`;

/**
 * Elchi Tezkor (BE-03 PR-B) — Yandex Distance Matrix: N kuryer → olish
 * nuqtasi yo'l ETA'si (s). Kalit — `YANDEX_ROUTER_API_KEY` (logistics bilan
 * bir xil); yo'q, xato yoki taym-aut → `null` (chaqiruvchi to'g'ri chiziq
 * ETA'sini ishlatadi). Kalit URL'da — xabar / stack LOGGA YOZILMAYDI.
 */
@Injectable()
export class YandexMatrixClient {
  private readonly logger = new Logger('YandexMatrix');
  private readonly cache = new Map<string, { at: number; seconds: number }>();
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => fetch(url, init);
  now = () => Date.now();

  constructor(@Optional() private readonly config?: ConfigService) {}

  private apiKey(): string {
    const raw = this.config?.get<unknown>('YANDEX_ROUTER_API_KEY');
    return typeof raw === 'string' ? raw.trim() : '';
  }

  isConfigured(): boolean {
    return this.apiKey().length > 0;
  }

  /** `origins[i]` → `destination` ETA (s) yoki `null` (butun so'rov). */
  async etaSeconds(
    origins: readonly MatrixPoint[],
    destination: MatrixPoint,
  ): Promise<Array<number | null> | null> {
    const key = this.apiKey();
    if (!key || !origins.length) return null;
    const now = this.now();
    const result: Array<number | null> = origins.map((origin) => {
      const hit = this.cache.get(`${cell(origin)}>${cell(destination)}`);
      return hit && now - hit.at < YANDEX_MATRIX_CACHE_MS ? hit.seconds : null;
    });
    const missing = origins
      .map((origin, index) => ({ origin, index }))
      .filter((item) => result[item.index] === null);
    if (!missing.length) return result;

    const url = new URL(YANDEX_MATRIX_URL);
    url.searchParams.set(
      'origins',
      missing.map(({ origin }) => `${origin.lat},${origin.lng}`).join('|'),
    );
    url.searchParams.set(
      'destinations',
      `${destination.lat},${destination.lng}`,
    );
    url.searchParams.set('mode', 'driving');
    url.searchParams.set('apikey', key);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      YANDEX_MATRIX_TIMEOUT_MS,
    );
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logger.warn(
          `Yandex Matrix HTTP ${response.status} — to'g'ri chiziq`,
        );
        return null;
      }
      const seconds = parseYandexMatrixDurations(
        await response.json(),
        missing.length,
      );
      if (!seconds) return null;
      if (this.cache.size > CACHE_MAX) this.cache.clear();
      missing.forEach(({ origin, index }, row) => {
        const value = seconds[row];
        result[index] = value;
        if (value !== null) {
          this.cache.set(`${cell(origin)}>${cell(destination)}`, {
            at: now,
            seconds: value,
          });
        }
      });
      return result;
    } catch (error) {
      this.logger.warn(
        `Yandex Matrix ${
          (error as { name?: string })?.name === 'AbortError'
            ? 'taym-aut'
            : 'xato'
        } — to'g'ri chiziq`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Javob: `{ rows: [{ elements: [{ status, duration: { value } }] }] }` —
 * har origin uchun bitta qator (bitta destination). Noto'g'ri shakl — null;
 * alohida element `OK` emas — shu nomzod uchun null.
 */
export function parseYandexMatrixDurations(
  body: unknown,
  expectedRows: number,
): Array<number | null> | null {
  const rows = (body as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows) || rows.length !== expectedRows) return null;
  return rows.map((row) => {
    const elements = (row as { elements?: unknown } | null)?.elements;
    const element = Array.isArray(elements)
      ? (elements[0] as
          { status?: unknown; duration?: { value?: unknown } } | undefined)
      : undefined;
    const value = element?.duration?.value;
    return element?.status === 'OK' &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0
      ? Math.round(value)
      : null;
  });
}
