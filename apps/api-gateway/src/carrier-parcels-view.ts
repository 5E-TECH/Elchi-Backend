import { formatOrderNumber } from '@app/common';
import { CARRIER_PARCEL_STATUSES } from './dto/carrier.swagger.dto';

/**
 * 1-XIL YETKAZUVCHI «POSILKALAR» TABI (dizayn `carrier1-detail`) — admin
 * ko'rinishi. Ichki buyurtma qatori qaytarilmaydi: aniq ro'yxat (allowlist),
 * yangi ichki maydon avtomatik chiqmaydi (`carrier-order-view.ts` bilan bir
 * qoida).
 */

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const str = (value: unknown): string | null => {
  if (typeof value === 'string') {
    const t = value.trim();
    return t ? t : null;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  return null;
};

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : str(value);

const ref = (value: unknown): { id: string; name: string | null } | null => {
  if (!isRow(value)) return null;
  const id = str(value.id);
  return id ? { id, name: str(value.name) } : null;
};

/**
 * `?status=` → holatlar ro'yxati. Bo'sh — hammasi (kuryer qo'lidagi to'rt
 * holat). Slug (`on_the_road`) ham qabul qilinadi. Noma'lum qiymat — `null`
 * (chaqiruvchi 400 beradi).
 */
export function parseCarrierParcelStatuses(raw: unknown): string[] | null {
  const parts = (typeof raw === 'string' ? raw : '')
    .split(',')
    .map((part) => part.trim().toLowerCase().replace(/_/g, ' '))
    .filter(Boolean)
    // `waiting customer` → `waiting_customer` (enum qiymati pastki chiziqli).
    .map((part) => (part === 'waiting customer' ? 'waiting_customer' : part));
  if (!parts.length) return [...CARRIER_PARCEL_STATUSES];
  const allowed = new Set<string>(CARRIER_PARCEL_STATUSES);
  if (parts.some((part) => !allowed.has(part))) return null;
  return [...new Set(parts)];
}

export type CarrierParcelView = {
  id: string;
  order_number: string | null;
  status: string;
  total_price: number;
  cod_amount: number;
  where_deliver: string | null;
  customer: { name: string | null; phone_number: string | null } | null;
  region: { id: string; name: string | null } | null;
  district: { id: string; name: string | null } | null;
  market: { id: string; name: string | null } | null;
  last_handover_at: string | null;
  created_at: string | null;
};

export function toCarrierParcelView(row: Row): CarrierParcelView {
  const customer = isRow(row.customer) ? row.customer : null;
  const total = num(row.total_price);
  return {
    id: str(row.id) ?? '',
    order_number: str(row.order_number) ?? formatOrderNumber(row.id),
    status: str(row.status) ?? '',
    total_price: total,
    cod_amount: Math.max(total - num(row.paid_online_amount), 0),
    where_deliver: str(row.where_deliver),
    customer: customer
      ? {
          name: str(customer.name),
          phone_number: str(customer.phone_number),
        }
      : null,
    region: ref(row.region),
    district: ref(row.district),
    market: ref(row.market),
    last_handover_at: iso(row.last_handover_at),
    created_at: iso(row.createdAt ?? row.created_at),
  };
}
