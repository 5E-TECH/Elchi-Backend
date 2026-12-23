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
    select: {
      ...RECEIPT_SELECT,
      product_id: true,
      product_name: true,
      quantity: true,
    },
    order: { id: 'ASC' },
  });
}

type ProductRef = {
  product_id?: string | number | null;
  product_name?: string | null;
  quantity?: number;
};

const idOf = (item: ProductRef): string => String(item.product_id ?? '');
const nameOf = (item: ProductRef): string =>
  String(item.product_name ?? '').trim();

/**
 * Ayni mahsulotmi: ikkalasida katalog id bo'lsa — faqat id; bittasi
 * katalogsiz bo'lsa (hamkor yangilashida katalog vaqtincha javob bermadi) —
 * nom bo'yicha, aks holda chek o'sha mahsulotda yo'qolardi.
 */
const sameProduct = (a: ProductRef, b: ProductRef): boolean =>
  idOf(a) && idOf(b)
    ? idOf(a) === idOf(b)
    : nameOf(a) !== '' && nameOf(a) === nameOf(b);

/**
 * Buyurtma qatorlari almashtirilganda (`updateFull` `items`) chek maydonisiz
 * kelgan qatorga ESKI qatordagi AYNI mahsulotniki ko'chadi: narx va kodlar
 * bir donaga tegishli, son o'zgarsa ham amal qiladi. Yangi mahsulot cheksiz
 * qoladi. Jami COD ga endi teng bo'lmasa buni o'quvchi
 * (`partnerReceiptProblem`) aytadi.
 *
 * Bir mahsulot ikki qatorda (har xil narx) bo'lsa: avval soni teng, keyin
 * hali olinmagan eski qator; ortiqcha yangi qator — birinchi mosini oladi.
 */
export function carryReceiptColumns<
  T extends ProductRef & Partial<ReceiptItemColumns>,
>(next: T[], previous: OrderItem[]): T[] {
  const free = new Set(previous.filter((row) => row.commitent_tin));
  if (!free.size) return next;
  const all = [...free];
  return next.map((item) => {
    if (item.commitent_tin) return item;
    const candidates = [...free].filter((row) => sameProduct(row, item));
    const match =
      candidates.find((row) => row.quantity === item.quantity) ??
      candidates[0] ??
      all.find((row) => sameProduct(row, item));
    if (!match) return item;
    free.delete(match);
    return { ...item, ...pickReceiptColumns(match) };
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
