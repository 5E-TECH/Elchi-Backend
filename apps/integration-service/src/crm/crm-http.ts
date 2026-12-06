import { fetchPinned, SsrfBlockedError } from '@app/common';

/**
 * CRM API so'rovlari — barcha adapterlar uchun BITTA yo'l.
 *
 *  - SSRF: `fetchPinned` (tekshirilgan IP'ga ulanadi, redirect'ga
 *    ergashmaydi). Bitrix24 qutisi do'konning o'z domenida bo'lishi mumkin —
 *    manzil operator kiritgan qiymat.
 *  - Tezlik chegarasi: amoCRM 7 so'rov/soniya, Bitrix24 2 so'rov/soniya.
 *    Host bo'yicha navbat (`minIntervalMs`) — bitta jarayon ichida; bir
 *    nechta replika bo'lsa 429 qaytadi va quyidagi kutish ishlaydi.
 *  - 429 (amoCRM) va 503 `QUERY_LIMIT_EXCEEDED` (Bitrix24): `Retry-After`
 *    yoki 1s·urinish kutib, ko'pi bilan `maxRetries` marta qayta uriniladi.
 *
 * ⚠️ Xato xabarida MANZIL YO'Q: Bitrix24 havolasining o'zi sir
 * (`/rest/<user>/<kalit>/`), amoCRM kaliti esa sarlavhada.
 */

export type CrmHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface CrmHttpRequest {
  method: CrmHttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface CrmHttpResponse {
  status: number;
  data: unknown;
}

export type CrmFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface CrmHttpOptions {
  /** Shu host'ga ketma-ket so'rovlar orasidagi eng kam vaqt. */
  minIntervalMs: number;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: CrmFetch;
  sleep?: (ms: number) => Promise<void>;
  /** Dev/test: xususiy manzillarga ruxsat (`INTEGRATION_ALLOW_PRIVATE_HOSTS`). */
  allowPrivate?: boolean;
}

/** CRM javobi xato — `describeSyncFailure` `response` ni o'qiydi. */
export class CrmApiError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly response: {
    message: string;
    http_status: number | null;
    code: string | null;
    data: unknown;
  };

  constructor(
    message: string,
    status: number | null,
    code: string | null = null,
    data: unknown = null,
  ) {
    super(message);
    this.name = 'CrmApiError';
    this.status = status;
    this.code = code;
    this.response = { message, http_status: status, code, data };
  }

  /** Bitim / yozuv topilmadi. */
  get isNotFound(): boolean {
    return this.status === 404 || this.code === 'NOT_FOUND';
  }
}

/** Host bo'yicha keyingi bo'sh vaqt (jarayon bo'ylab umumiy). */
const nextSlotByHost = new Map<string, number>();

/** Testlar uchun: navbatni tozalash. */
export function resetCrmHttpThrottle(): void {
  nextSlotByHost.clear();
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class CrmHttpClient {
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: CrmFetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: CrmHttpOptions) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs);
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.timeoutMs = Math.min(
      Math.max(options.timeoutMs ?? 15_000, 1_000),
      60_000,
    );
    const allowPrivate = Boolean(options.allowPrivate);
    this.fetchImpl =
      options.fetch ??
      ((url, init) => fetchPinned(url, init, { allowPrivate }));
    this.sleep = options.sleep ?? defaultSleep;
  }

  private async takeSlot(url: string): Promise<void> {
    if (!this.minIntervalMs) return;
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      return;
    }
    const now = Date.now();
    const slot = Math.max(now, nextSlotByHost.get(host) ?? 0);
    nextSlotByHost.set(host, slot + this.minIntervalMs);
    if (slot > now) await this.sleep(slot - now);
  }

  async request(req: CrmHttpRequest): Promise<CrmHttpResponse> {
    for (let attempt = 0; ; attempt++) {
      await this.takeSlot(req.url);
      const response = await this.send(req);
      const rateLimited =
        response.status === 429 ||
        (response.status === 503 &&
          readProviderErrorCode(response.data) === 'QUERY_LIMIT_EXCEEDED');
      if (rateLimited && attempt < this.maxRetries) {
        await this.sleep(
          Math.min(response.retryAfterMs ?? 1_000 * (attempt + 1), 10_000),
        );
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        const code = readProviderErrorCode(response.data);
        throw new CrmApiError(
          readProviderErrorMessage(response.data) ??
            `CRM so'rovi ${response.status} bilan yiqildi`,
          response.status,
          code,
          truncateData(response.data),
        );
      }
      return { status: response.status, data: response.data };
    }
  }

  private async send(req: CrmHttpRequest): Promise<{
    status: number;
    data: unknown;
    retryAfterMs: number | null;
  }> {
    let res: Response;
    try {
      res = await this.fetchImpl(req.url, {
        method: req.method,
        headers: {
          Accept: 'application/json',
          ...(req.body === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
          ...(req.headers ?? {}),
        },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof SsrfBlockedError) {
        throw new CrmApiError(
          `CRM manzili taqiqlangan: ${error.message}`,
          null,
          'ssrf_blocked',
        );
      }
      const name = (error as { name?: string })?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new CrmApiError(
          `CRM ${Math.round(this.timeoutMs / 1000)} soniyada javob bermadi`,
          null,
          'timeout',
        );
      }
      throw new CrmApiError(
        "CRM'ga ulanib bo'lmadi (tarmoq xatosi)",
        null,
        'network',
      );
    }
    const text = await res.text().catch(() => '');
    let data: unknown = null;
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text.slice(0, 500);
      }
    }
    const retryAfter = Number(res.headers?.get?.('retry-after'));
    return {
      status: res.status,
      data,
      retryAfterMs:
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : null,
    };
  }
}

/** Bitrix24 `error`, amoCRM'da yo'q. */
function readProviderErrorCode(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const code = (data as { error?: unknown }).error;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

/**
 * Provayder xabari: Bitrix24 `error_description`, amoCRM `detail` / `title`
 * (`validation-errors` ichida maydon xatolari ham bo'lishi mumkin).
 */
function readProviderErrorMessage(data: unknown): string | null {
  if (typeof data === 'string') return data.trim().slice(0, 200) || null;
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  for (const key of ['error_description', 'detail', 'title', 'message']) {
    const v = d[key];
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200);
  }
  const code = readProviderErrorCode(data);
  return code;
}

function truncateData(data: unknown): unknown {
  if (data === null || data === undefined) return null;
  const s = typeof data === 'string' ? data : JSON.stringify(data);
  return s.length > 1000
    ? { truncated: true, preview: s.slice(0, 1000) }
    : data;
}
