/**
 * CARRIER API SO'ROVLAR JURNALI — gateway ↔ integration-service kontrakti
 * (2026-12-03, ega: «kompaniya aslida nima yuborayotganini server logiga
 * kirmasdan ko'raylik»).
 *
 * Gateway akkaunti aniqlangan har Carrier API so'rovi tugagach (`/carrier/*`,
 * Olcha manzillari va `/auth/token`) BITTA `emit` yuboradi — javob kutilmaydi,
 * xato so'rovni sekinlashtirmaydi va yiqitmaydi. integration-service uni
 * `integration_schema.carrier_request_logs` ga yozadi (7 kun saqlanadi).
 *
 * ⚠️ SHAXSIY MA'LUMOT YO'Q: so'rov tanasi, telefon, ism, QR qiymati,
 * kalit/token HECH QACHON yozilmaydi — faqat yo'l NAQSHI (`/carrier/orders/:id/status`),
 * javob kodi, xato kodi va qisqa sabab (≤ 300 belgi, telefonga o'xshash
 * raqamlar yashiriladi).
 */

export const CARRIER_REQUEST_LOG_EVENT = 'integration.carrier.request_log';

export const CARRIER_REQUEST_KINDS = [
  'token',
  'qr',
  'status',
  'returns',
  'orders',
  'cashbox',
  'scan',
  'payment',
  'debt',
  'ping',
  'other',
] as const;

export type CarrierRequestKind = (typeof CARRIER_REQUEST_KINDS)[number];

export const CARRIER_REQUEST_LOG_MESSAGE_MAX = 300;
export const CARRIER_REQUEST_LOG_PATH_MAX = 200;
/** Jurnal saqlanish muddati (kun) — eskisi soatlik tozalanadi. */
export const CARRIER_REQUEST_LOG_RETENTION_DAYS = 7;

/** Gateway → integration-service hodisasi. */
export type CarrierRequestLogEvent = {
  carrier_account_id: string;
  kind: CarrierRequestKind;
  method: string;
  /** Yo'l naqshi (query'siz), masalan `/carrier/orders/:id/status`. */
  path: string;
  status_code: number;
  error_code: string | null;
  message: string | null;
  duration_ms: number;
  /** So'rov boshlangan vaqt (ISO) — navbat kechiksa ham to'g'ri vaqt. */
  at: string;
};

const KINDS: ReadonlySet<string> = new Set(CARRIER_REQUEST_KINDS);

export const isCarrierRequestKind = (
  value: unknown,
): value is CarrierRequestKind =>
  typeof value === 'string' && KINDS.has(value);

/**
 * Yo'l naqshidan amal turi. `/v1` prefiksi va `/carrier` prefiksi farq
 * qilmaydi (Olcha manzillari prefikssiz).
 */
export function carrierRequestKind(
  method: string,
  path: string,
): CarrierRequestKind {
  const clean = String(path ?? '')
    .split('?')[0]
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/^\/v\d+(?=\/)/, '')
    .replace(/^\/carrier(?=\/|$)/, '');
  const verb = String(method ?? '').toUpperCase();
  if (clean === '/auth/token') return 'token';
  if (clean === '/qrorder/find') return 'qr';
  if (clean === '/orderstatus/update') return 'status';
  if (/^\/orders\/[^/]+\/status$/.test(clean)) return 'status';
  if (clean === '/scan') return 'scan';
  if (clean === '/returns') return 'returns';
  if (clean === '/orders' && verb === 'GET') return 'orders';
  if (clean === '/cashbox') return 'cashbox';
  if (clean === '/payment/update') return 'payment';
  if (clean === '/debt/update') return 'debt';
  if (clean === '/ping') return 'ping';
  return 'other';
}

/**
 * Jurnal matni: bir qator, ≤ 300 belgi, telefonga o'xshash raqamlar
 * (9+ raqam, bo'sh joy/chiziq bilan ham) `***` bilan yashiriladi.
 * Bo'sh — `null`.
 */
export function sanitizeCarrierLogMessage(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const masked = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\+?\d(?:[\s()-]*\d){8,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim();
  if (!masked) {
    return null;
  }
  return masked.length > CARRIER_REQUEST_LOG_MESSAGE_MAX
    ? `${masked.slice(0, CARRIER_REQUEST_LOG_MESSAGE_MAX - 1)}…`
    : masked;
}
