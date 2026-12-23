import { RpcException } from '@nestjs/microservices';
import { TimeoutError } from 'rxjs';

/** Xato: `{ statusCode, message, data: null, code?, ...maydonlar }` (ochiq maydonlar — `PUBLIC_ERROR_CODES`). */
export function dispatchFail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

/** Boshqa servis xatosi: RpcException o'tadi, timeout — 503, `{statusCode}` — o'zgarmaydi. */
export function rethrowRemote(
  error: unknown,
  unavailableMessage: string,
): never {
  if (error instanceof RpcException) throw error;
  if (error instanceof TimeoutError) dispatchFail(503, unavailableMessage);
  const remote = error as { statusCode?: unknown } | null;
  if (
    remote &&
    typeof remote === 'object' &&
    typeof remote.statusCode === 'number'
  ) {
    throw new RpcException(remote);
  }
  dispatchFail(503, unavailableMessage);
}

/** Jadval yo'li (`"schema"."table"`) — metadata'dan, xom SQL uchun. */
export function quoteTablePath(path: string): string {
  return path
    .split('.')
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join('.');
}

const ID_RE = /^[1-9]\d{0,18}$/;

/** Musbat bigint id (satr) yoki 400. */
export function requireId(value: unknown, field: string): string {
  const id =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  if (!ID_RE.test(id)) {
    dispatchFail(400, `${field} noto'g'ri`, {
      code: 'TEZKOR_DISPATCH_INPUT_INVALID',
      field,
    });
  }
  return id;
}
