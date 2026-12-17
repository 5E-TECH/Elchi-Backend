import { formatOrderNumber, Order_status } from '@app/common';

/**
 * SAYT SKANIDA DUBLIKAT TEKSHIRUVI (2026-12-17, ega shikoyati).
 *
 * «Tashqi saytlar» skan ekrani (Adosh, Alion …) qayta skanerlangan posilkani
 * «qo'shildi» deb ko'rsatardi: dedupe faqat ochiq ro'yxat ichida edi, bazaga
 * qaralmasdi. Endi har skanda shu tekshiruv chaqiriladi (BeePost
 * `check-duplicate` naqshi).
 *
 * Ega qarorlari (2026-12-17):
 *  - Q1: qabul qilingan buyurtmaning QR'i qayta skanerlansa — TO'SILADI;
 *  - Q2: telefon bo'yicha — yangi / qabul qilingan / yo'lda, oxirgi 7 kun;
 *  - Q3: bekor qilingan / qaytgan buyurtmaning QR'i — ogohlantiriladi va
 *    QABUL QILINMAYDI. Qat'iy qoida (ega, 2026-12-17): «har bir buyurtma
 *    boshdan oxirigacha yo olib berilishi yoki marketga qaytarilishi kerak»
 *    — eski QR arxivlanmaydi, shu QR bilan yangi buyurtma ochilmaydi.
 *    Texnik sabab ham bor: `qr_code_token` bazada noyob emas va skanerlar
 *    `findOne` bilan qidiradi — bir QR ikki buyurtmada bo'lsa, skaner
 *    tasodifiy birini topardi.
 */

export const DUPLICATE_CHECK_MAX_ITEMS = 50;
export const PHONE_MATCH_WINDOW_DAYS = 7;
export const PHONE_MATCH_LIMIT = 5;

/** Q2 — telefon tekshiruvi qamraydigan holatlar («yo'lda» — kuryer qo'lidagilar ham). */
export const PHONE_MATCH_STATUSES: readonly Order_status[] = [
  Order_status.NEW,
  Order_status.RECEIVED,
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
];

/** Q3 — bekor qilingan yoki marketga qaytgan. */
const CANCELLED_STATUSES: ReadonlySet<string> = new Set([
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.RETURNED_TO_MARKET,
]);

/** Hali qabul qilinmagan (import bo'lgan, skan-qabul uzilib qolgan). */
const PENDING_STATUSES: ReadonlySet<string> = new Set([
  Order_status.CREATED,
  Order_status.NEW,
]);

/**
 * - `ok` — bazada yo'q;
 * - `pending` — shu saytdan yaratilgan, hali qabul qilinmagan (normal holat,
 *   «Qabul qilish» uni qabul qiladi);
 * - `received` — allaqachon qabul qilingan (Q1: to'siladi);
 * - `cancelled` — avval bekor qilingan / qaytgan (Q3);
 * - `qr_taken` — QR boshqa market / manba buyurtmasiga band.
 */
export type ExternalDuplicateVerdict =
  'ok' | 'pending' | 'received' | 'cancelled' | 'qr_taken';

export interface ExternalDuplicateCheckItem {
  /** Frontend qatori kaliti — javobda o'zgarmay qaytadi. */
  key: string;
  qr_code?: string | null;
  external_id?: string | null;
  phone?: string | null;
  product_names?: string[] | null;
}

export interface DuplicateCandidateRow {
  id: string;
  status: string;
  market_id: string;
  operator: string | null;
  external_id: string | null;
  qr_code_token: string | null;
  createdAt: Date | string;
}

export interface DuplicateMatch {
  id: string;
  order_number: string | null;
  status: string;
  created_at: string | null;
  /** Shu sayt (`external_<slug>`) va shu market buyurtmasi. */
  same_source: boolean;
  /** `received` uchun: birinchi «qabul qilindi» yozuvi. */
  received_at?: string | null;
  received_by?: string | null;
}

export interface PhoneMatch {
  id: string;
  order_number: string | null;
  status: string;
  created_at: string | null;
  items: Array<{ name: string; quantity: number }>;
  /** Skanerlangan buyurtma bilan kamida bitta mahsulot nomi bir xil. */
  same_products: boolean;
}

export interface ExternalDuplicateCheckResult {
  key: string;
  verdict: ExternalDuplicateVerdict;
  match: DuplicateMatch | null;
  phone_matches: PhoneMatch[];
}

const isoOf = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const timeOf = (value: Date | string | null | undefined): number => {
  const iso = isoOf(value);
  return iso ? Date.parse(iso) : 0;
};

/** Mahsulot nomi solishtirish uchun: kichik harf, ortiqcha bo'shliqsiz. */
export const productKey = (name: string | null | undefined): string =>
  (name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Bitta skan uchun QR / sayt ID bo'yicha topilgan qatorlardan hukm.
 *
 * Shu manba qatori bo'lsa — o'shaniki (faol buyurtma bekor qilinganidan
 * ustun, keyin eng yangisi). Faqat begona qator QR bo'yicha topilsa —
 * `qr_taken`: import uni baribir `qr_code_conflict` bilan o'tkazib yuboradi.
 */
export function classifyDuplicate(
  rows: readonly DuplicateCandidateRow[],
  ctx: { operator: string; marketId: string },
): { verdict: ExternalDuplicateVerdict; row: DuplicateCandidateRow | null } {
  if (!rows.length) return { verdict: 'ok', row: null };

  const isSameSource = (row: DuplicateCandidateRow) =>
    row.operator === ctx.operator && String(row.market_id) === ctx.marketId;
  const own = rows.filter(isSameSource);
  if (!own.length) {
    const newest = [...rows].sort(
      (a, b) => timeOf(b.createdAt) - timeOf(a.createdAt),
    )[0];
    return { verdict: 'qr_taken', row: newest };
  }

  const ranked = [...own].sort((a, b) => {
    const aCancelled = CANCELLED_STATUSES.has(a.status) ? 1 : 0;
    const bCancelled = CANCELLED_STATUSES.has(b.status) ? 1 : 0;
    if (aCancelled !== bCancelled) return aCancelled - bCancelled;
    return timeOf(b.createdAt) - timeOf(a.createdAt);
  });
  const row = ranked[0];
  if (PENDING_STATUSES.has(row.status)) return { verdict: 'pending', row };
  if (CANCELLED_STATUSES.has(row.status)) return { verdict: 'cancelled', row };
  return { verdict: 'received', row };
}

export function toDuplicateMatch(
  row: DuplicateCandidateRow,
  ctx: { operator: string; marketId: string },
  received?: { at: Date | string | null; by: string | null } | null,
): DuplicateMatch {
  return {
    id: String(row.id),
    order_number: formatOrderNumber(row.id) ?? null,
    status: row.status,
    created_at: isoOf(row.createdAt),
    same_source:
      row.operator === ctx.operator && String(row.market_id) === ctx.marketId,
    ...(received
      ? { received_at: isoOf(received.at), received_by: received.by }
      : {}),
  };
}

export function toPhoneMatch(
  row: {
    id: string;
    status: string;
    createdAt: Date | string;
    items?: Array<{ product_name?: string | null; quantity?: number | null }>;
  },
  scannedProducts: readonly string[] | null | undefined,
): PhoneMatch {
  const items = (row.items ?? [])
    .map((item) => ({
      name: String(item.product_name ?? '').trim(),
      quantity: Number(item.quantity ?? 0) || 0,
    }))
    .filter((item) => item.name);
  const wanted = new Set(
    (scannedProducts ?? []).map(productKey).filter(Boolean),
  );
  return {
    id: String(row.id),
    order_number: formatOrderNumber(row.id) ?? null,
    status: row.status,
    created_at: isoOf(row.createdAt),
    items,
    same_products: items.some((item) => wanted.has(productKey(item.name))),
  };
}

/** Kiruvchi ro'yxatni tozalash: bo'sh kalit tashlanadi, satrlar kesiladi. */
export function normalizeDuplicateCheckItems(
  raw: unknown,
): ExternalDuplicateCheckItem[] {
  const list = Array.isArray(raw) ? raw : [];
  const text = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return list
    .map((entry): ExternalDuplicateCheckItem | null => {
      const item = (entry ?? {}) as Record<string, unknown>;
      const key = text(item.key);
      if (!key) return null;
      const names = Array.isArray(item.product_names)
        ? item.product_names.map(text).filter(Boolean).slice(0, 50)
        : [];
      return {
        key,
        qr_code: text(item.qr_code) || null,
        external_id: text(item.external_id) || null,
        phone: text(item.phone) || null,
        product_names: names,
      };
    })
    .filter((item): item is ExternalDuplicateCheckItem => item !== null);
}

/** Bir sayt importi qulfini kutish chegarasi (gateway 15 s ichida javob bersin). */
export const EXTERNAL_IMPORT_LOCK_WAIT_MS = 8000;
export const EXTERNAL_IMPORT_LOCK_POLL_MS = 150;
export const EXTERNAL_IMPORT_BUSY_MESSAGE =
  "Shu saytdan boshqa qabul hozir bajarilmoqda — birozdan keyin qayta urinib ko'ring";
