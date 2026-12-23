import { In, IsNull, Not, type Repository } from 'typeorm';
import {
  pickReceiptColumns,
  receiptLineOfRow,
  type PartnerReceiptLine,
  type ReceiptItemColumns,
} from '@app/common';
import type { OrderItem } from '../entities/order-item.entity';

/**
 * BE-135 (1-qism) — hamkor posilkasi qatorlaridagi fiskal chek ustunlari.
 *
 * `fiscal_name`, `package_code`, `commitent_tin`, `is_commission` —
 * `select: false` (optovik STIRi boshqa rol javoblariga chiqmasin), ya'ni
 * oddiy `find` ularni BERMAYDI. Qatorni ko'chiradigan yo'llar (tahrir,
 * qisman sotuvdagi bola, rollback) shu fayl orqali o'qib ko'chiradi — aks
 * holda chek ma'lumoti jimgina yo'qolardi. Chek HISOBI bu yerda yo'q.
 */

const RECEIPT_SELECT = {
  id: true,
  unit_price: true,
  mxik_code: true,
  fiscal_name: true,
  package_code: true,
  commitent_tin: true,
  is_commission: true,
} as const;

/**
 * Yuklangan qatorlarga chek ustunlarini qo'shadi (joyida). Chekli qator
 * bo'lmasa DB'ga bormaydi: `mxik_code` oddiy `find` da ham keladi va chekli
 * qatorda doim bor.
 */
export async function attachReceiptColumns(
  repo: Repository<OrderItem>,
  items: OrderItem[],
): Promise<void> {
  const ids = items
    .filter((item) => item.mxik_code)
    .map((item) => String(item.id));
  if (!ids.length) return;
  const rows = await repo.find({
    where: { id: In(ids), commitent_tin: Not(IsNull()) },
    select: RECEIPT_SELECT,
  });
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  for (const item of items) {
    Object.assign(item, pickReceiptColumns(byId.get(String(item.id))));
  }
}

/** Buyurtmaning chekli qatorlari (mahsulot havolasi bilan). */
export function loadReceiptItems(
  repo: Repository<OrderItem>,
  orderId: string,
): Promise<OrderItem[]> {
  return repo.find({
    where: { order_id: orderId, commitent_tin: Not(IsNull()) },
    select: { ...RECEIPT_SELECT, product_id: true, product_name: true },
    order: { id: 'ASC' },
  });
}

type ProductRef = {
  product_id?: string | number | null;
  product_name?: string | null;
};

const productKey = (item: ProductRef): string =>
  item.product_id !== null &&
  item.product_id !== undefined &&
  String(item.product_id) !== ''
    ? `p:${String(item.product_id)}`
    : `n:${String(item.product_name ?? '').trim()}`;

/**
 * Buyurtma qatorlari almashtirilganda (`updateFull` `items`) chek maydonisiz
 * kelgan qatorga ESKI qatordagi AYNI mahsulotniki ko'chadi: narx va kodlar
 * bir donaga tegishli, son o'zgarsa ham amal qiladi. Yangi mahsulot cheksiz
 * qoladi. Jami COD ga endi teng bo'lmasa buni o'quvchi
 * (`partnerReceiptProblem`) aytadi — bu yerda hech narsa o'chirilmaydi.
 */
export function carryReceiptColumns<
  T extends ProductRef & Partial<ReceiptItemColumns>,
>(next: T[], previous: OrderItem[]): T[] {
  const pool = new Map<string, Array<Partial<ReceiptItemColumns>>>();
  for (const item of previous) {
    const columns = pickReceiptColumns(item);
    if (!columns.commitent_tin) continue;
    const key = productKey(item);
    pool.set(key, [...(pool.get(key) ?? []), columns]);
  }
  if (!pool.size) return next;
  return next.map((item) => {
    if (item.commitent_tin) return item;
    const candidates = pool.get(productKey(item));
    if (!candidates) return item;
    // Bir mahsulot ikki qatorda (har xil narx) — tartib bo'yicha; ortiqcha
    // yangi qator oxirgisini oladi.
    const columns = candidates.length > 1 ? candidates.shift() : candidates[0];
    return { ...item, ...columns };
  });
}

/** `order.partner_receipt` javobi — FAQAT integration-service (Partner API). */
export interface PartnerReceiptView {
  order_id: string;
  delivery_price: number | null;
  items: Array<PartnerReceiptLine & { product_id: string | null }>;
}

export async function readPartnerReceiptItems(
  repo: Repository<OrderItem>,
  orderId: string,
): Promise<PartnerReceiptView['items']> {
  const rows = await repo.find({
    where: { order_id: orderId },
    select: {
      ...RECEIPT_SELECT,
      product_id: true,
      product_name: true,
      quantity: true,
    },
    order: { id: 'ASC' },
  });
  return rows.map((row) => ({
    product_id: row.product_id === null ? null : String(row.product_id),
    ...receiptLineOfRow(row),
  }));
}
