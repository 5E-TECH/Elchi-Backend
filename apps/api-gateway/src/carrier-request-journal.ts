import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Observable, catchError, throwError } from 'rxjs';
import {
  CARRIER_REQUEST_LOG_EVENT,
  CARRIER_REQUEST_LOG_PATH_MAX,
  type CarrierRequestLogEvent,
  carrierRequestKind,
  requestContext,
  sanitizeCarrierLogMessage,
} from '@app/common';

/**
 * CARRIER API SO'ROVLAR JURNALI — gateway tomoni (2026-12-03).
 *
 * Ega: «kompaniya aslida nima yuborayotganini server logiga kirmasdan
 * ko'raylik». Akkaunti ANIQLANGAN har Carrier API so'rovi tugagach BITTA
 * `emit` (`integration.carrier.request_log`) — integration-service
 * `carrier_request_logs` ga yozadi, admin «So'rovlar» tabida ko'radi.
 *
 * QACHON YOZILADI:
 *  - `CarrierApiKeyGuard` akkauntni topdi (kalit yoki imzosi to'g'ri token) —
 *    keyin 403 (faol emas / IP / kurier) bo'lsa ham;
 *  - `/auth/token` — `username` (akkaunt ID) raqam bo'lsa, parol xato
 *    bo'lsa ham (integration noma'lum akkauntni FK bilan tashlaydi);
 *  - noma'lum kalit / imzosiz token — HECH NARSA yozilmaydi.
 *
 * TRANSPORT: `res` ning `finish`/`close` hodisasida (javob yuborilgach)
 * `ClientProxy.emit` — javob kutilmaydi, xato yutiladi: jurnal so'rovni
 * sekinlashtirmaydi va yiqitmaydi. Javob kodi — MANTIQIY kod: Olcha yo'llari
 * 400/404 ni HTTP 200 ichida qaytaradi (`CarrierOlchaExceptionFilter`),
 * jurnalga 400/404 yoziladi (interceptor xatoni filtrdan OLDIN ushlaydi).
 *
 * ⚠️ SHAXSIY MA'LUMOT YO'Q: tana, telefon, ism, QR, kalit/token yozilmaydi —
 * yo'l NAQSHI (`/carrier/orders/:id/status`), kod, qisqa sabab (≤ 300,
 * telefonga o'xshash raqamlar `***`).
 */

const STATE = Symbol.for('elchi.carrier.request-journal');

type JournalError = {
  status: number;
  code: string | null;
  message: string | null;
};

type JournalState = {
  accountId: string | null;
  startedAt: number;
  traceId: string | null;
  error: JournalError | null;
  note: string | null;
  done: boolean;
  hooked: boolean;
};

type ResponseLike = {
  statusCode?: number;
  once?: (event: string, listener: () => void) => unknown;
};

type JournalRequest = {
  method?: string;
  path?: string;
  originalUrl?: string;
  url?: string;
  route?: { path?: unknown };
  res?: ResponseLike;
};

const BIGINT_ID_RE = /^[1-9]\d{0,18}$/;
/** Mijoz javobni kutmay ulanishni uzdi (nginx an'anasi). */
const CLIENT_CLOSED = 499;

const STATUS_TEXT: Readonly<Record<number, string>> = {
  401: 'Kirish rad etildi',
  403: 'Ruxsat yo‘q',
  404: 'Topilmadi',
  429: 'Limit oshdi (akkaunt uchun daqiqasiga 120 so‘rov)',
  499: 'Mijoz javobni kutmay ulanishni uzdi',
  503: 'Vaqtinchalik xato',
  504: 'Ichki xizmat vaqtida javob bermadi',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object';

function stateOf(req: unknown): JournalState | null {
  if (!isRecord(req)) return null;
  const holder = req as Record<symbol, JournalState | undefined>;
  if (!holder[STATE]) {
    holder[STATE] = {
      accountId: null,
      startedAt: Date.now(),
      traceId: requestContext.getTraceId() ?? null,
      error: null,
      note: null,
      done: false,
      hooked: false,
    };
  }
  return holder[STATE] ?? null;
}

const validStatus = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
};

const messageText = (value: unknown): string | null => {
  if (Array.isArray(value)) {
    const parts = value.filter((v): v is string => typeof v === 'string');
    return parts.length ? parts.join('. ') : null;
  }
  return typeof value === 'string' && value.trim() ? value : null;
};

const codeText = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value)
    ? value
    : null;

/**
 * Xatodan jurnal ma'lumoti — `AllExceptionsFilter` bilan bir xil qoida:
 * HttpException (kod + xabar + `code`), RPC xato obyekti
 * (`{statusCode, message, data.reason}`), rxjs timeout → 504, boshqasi 500.
 */
export function describeCarrierError(error: unknown): JournalError {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const body = isRecord(response) ? response : {};
    return {
      status: validStatus(error.getStatus()) ?? 500,
      code: codeText(body.code) ?? codeText(body.error_code),
      message:
        typeof response === 'string'
          ? response
          : (messageText(body.message) ?? error.message ?? null),
    };
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return {
      status: 504,
      code: null,
      message: 'Ichki xizmat vaqtida javob bermadi (timeout)',
    };
  }
  if (isRecord(error)) {
    const nested = isRecord(error.response) ? error.response : {};
    const data = isRecord(error.data) ? error.data : {};
    const status =
      validStatus(error.statusCode) ??
      validStatus(error.status) ??
      validStatus(nested.statusCode) ??
      500;
    return {
      status,
      code:
        codeText(error.code) ?? codeText(nested.code) ?? codeText(data.reason),
      message:
        messageText(error.message) ??
        messageText(nested.message) ??
        messageText(error.error) ??
        null,
    };
  }
  return { status: 500, code: null, message: null };
}

/**
 * Xatoni jurnalga belgilaydi (guard yoki interceptor). Birinchi xato
 * saqlanadi. `begin` chaqirilmagan bo'lsa — hech narsa yuborilmaydi.
 */
export function failCarrierRequest(req: unknown, error: unknown): void {
  try {
    const state = stateOf(req);
    if (!state || state.error) return;
    state.error = describeCarrierError(error);
    state.traceId = state.traceId ?? requestContext.getTraceId() ?? null;
  } catch {
    // Jurnal hech qachon so'rovni buzmaydi.
  }
}

/** Muvaffaqiyatli so'rov izohi (masalan `12 → sold`, `#58410 qabul qilindi`). */
export function noteCarrierRequest(req: unknown, note: string): void {
  try {
    const state = stateOf(req);
    if (state) state.note = note;
  } catch {
    // Jurnal hech qachon so'rovni buzmaydi.
  }
}

/** Express yo'l naqshi (query'siz); yo'q bo'lsa — raqamli segmentlar `:id`. */
function routePath(req: JournalRequest): string {
  const pattern = req.route?.path;
  const raw =
    typeof pattern === 'string' && pattern
      ? pattern
      : String(req.path ?? req.originalUrl ?? req.url ?? '/')
          .split('?')[0]
          .replace(/\/\d+(?=\/|$)/g, '/:id');
  const clean = raw.replace(/\/+$/, '') || '/';
  return clean.slice(0, CARRIER_REQUEST_LOG_PATH_MAX);
}

/**
 * Jurnal yozuvchisi. `begin` — akkaunt aniqlangach (guard / token handler);
 * javob tugagach o'zi `emit` qiladi (bir marta).
 */
@Injectable()
export class CarrierRequestJournal {
  private readonly logger = new Logger(CarrierRequestJournal.name);

  constructor(
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
  ) {}

  begin(req: unknown, accountId: unknown): void {
    try {
      const id =
        typeof accountId === 'string' || typeof accountId === 'number'
          ? String(accountId).trim()
          : '';
      if (!BIGINT_ID_RE.test(id)) return;
      const state = stateOf(req);
      if (!state) return;
      state.accountId = id;
      const res = (req as JournalRequest).res;
      if (state.hooked || !res || typeof res.once !== 'function') return;
      state.hooked = true;
      res.once('finish', () => this.flush(req as JournalRequest, false));
      res.once('close', () => this.flush(req as JournalRequest, true));
    } catch {
      // Jurnal hech qachon so'rovni buzmaydi.
    }
  }

  /** Bitta yozuv (`finish` yoki `close` — qaysi biri oldin). */
  flush(req: JournalRequest, closed: boolean): void {
    try {
      const state = stateOf(req);
      if (!state || state.done || !state.accountId) return;
      state.done = true;
      const httpStatus = validStatus(req.res?.statusCode);
      const finished =
        !closed ||
        (req.res as { writableFinished?: boolean })?.writableFinished === true;
      const status =
        state.error?.status ?? (finished ? (httpStatus ?? 200) : CLIENT_CLOSED);
      const method = String(req.method ?? 'GET').toUpperCase();
      const path = routePath(req);
      let message =
        state.error?.message ??
        (status >= 400 ? null : state.note) ??
        (status >= 400 ? (STATUS_TEXT[status] ?? null) : null);
      if (status >= 500 && state.traceId) {
        message = `${message ?? STATUS_TEXT[status] ?? 'Ichki xatolik'} (trace_id=${state.traceId})`;
      }
      const event: CarrierRequestLogEvent = {
        carrier_account_id: state.accountId,
        kind: carrierRequestKind(method, path),
        method,
        path,
        status_code: status,
        error_code: state.error?.code ?? null,
        message: sanitizeCarrierLogMessage(message),
        duration_ms: Math.max(0, Date.now() - state.startedAt),
        at: new Date(state.startedAt).toISOString(),
      };
      this.integrationClient
        .emit({ cmd: CARRIER_REQUEST_LOG_EVENT }, event)
        .subscribe({
          error: (error: unknown) =>
            this.logger.warn(
              `carrier request log yuborilmadi: ${
                (error as Error)?.message ?? String(error)
              }`,
            ),
        });
    } catch (error) {
      this.logger.warn(
        `carrier request log: ${(error as Error)?.message ?? String(error)}`,
      );
    }
  }
}

/**
 * Handler (va pipe) xatosini jurnalga belgilaydi va O'ZGARTIRMASDAN qayta
 * otadi — filtrlar (Olcha / umumiy) avvalgidek ishlaydi. DI'siz: akkaunt
 * aniqlanmagan so'rovda belgi shunchaki yuborilmaydi.
 */
@Injectable()
export class CarrierRequestJournalInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req: unknown = context.switchToHttp().getRequest();
    return next.handle().pipe(
      catchError((error: unknown) => {
        failCarrierRequest(req, error);
        return throwError(() => error);
      }),
    );
  }
}
