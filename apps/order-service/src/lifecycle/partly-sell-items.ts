import { RpcException } from '@nestjs/microservices';
import { pickReceiptColumns, type ReceiptItemColumns } from '@app/common';

/**
 * QISMAN SOTUV: so'rovdagi qatorlarni buyurtma qatorlariga moslash.
 *
 * ⚠️ Ilgari moslash FAQAT `product_id` bo'yicha edi. Hamkor (Partner API /
 * BeePost) posilkalarida mahsulot katalogda yo'q — `order_items.product_id`
 * null, nomi `product_name` da. Bunday buyurtmani qisman sotishning umuman
 * iloji yo'q edi ("Product not found in request: null").
 *
 * Endi qator avval `order_item_id` (buyurtma qatorining o'z id'si), keyin
 * eski usulda `product_id` bo'yicha topiladi. Xato xabarlari avvalgidek.
 */
export type PartlySellRequestItem = {
  order_item_id?: string | number | null;
  product_id?: string | number | null;
  quantity: number;
};

type ExistingOrderItem = {
  id: string;
  product_id: string | null;
  product_name?: string | null;
  quantity: number;
} & { [K in keyof ReceiptItemColumns]?: ReceiptItemColumns[K] | null };

/** Chek ustunlari (BE-135) — faqat hamkor chekli qatorda. */
export type PartlySellCancelledItem = {
  product_id: string | null;
  product_name: string | null;
  quantity: number;
} & Partial<ReceiptItemColumns>;

const fail = (statusCode: 400 | 404, message: string): never => {
  throw new RpcException({ statusCode, message });
};

const hasValue = (value: string | number | null | undefined) =>
  value !== null && value !== undefined && String(value) !== '';

export function matchPartlySellItems<T extends ExistingOrderItem>(
  existingItems: T[],
  requestItems: PartlySellRequestItem[],
): {
  matches: Array<{ item: T; quantity: number }>;
  cancelledItems: PartlySellCancelledItem[];
} {
  const findRequestItem = (item: T) =>
    requestItems.find(
      (requestItem) =>
        hasValue(requestItem.order_item_id) &&
        String(requestItem.order_item_id) === String(item.id),
    ) ??
    requestItems.find(
      (requestItem) =>
        item.product_id !== null &&
        hasValue(requestItem.product_id) &&
        String(requestItem.product_id) === String(item.product_id),
    );

  const matches = existingItems.map((item) => {
    const requestItem = findRequestItem(item);
    if (!requestItem) {
      return fail(404, `Product not found in request: ${item.product_id}`);
    }
    if (Number(requestItem.quantity) > Number(item.quantity)) {
      return fail(
        400,
        `Quantity cannot exceed original amount for product ${item.product_id}`,
      );
    }
    return { item, quantity: Number(requestItem.quantity) };
  });

  for (const requestItem of requestItems) {
    if (hasValue(requestItem.order_item_id)) {
      if (
        !existingItems.some(
          (item) => String(item.id) === String(requestItem.order_item_id),
        )
      ) {
        fail(
          404,
          `Order item not found in order: ${requestItem.order_item_id}`,
        );
      }
    } else if (
      !existingItems.some(
        (item) =>
          item.product_id !== null &&
          String(item.product_id) === String(requestItem.product_id),
      )
    ) {
      fail(404, `Product not found in order: ${requestItem.product_id}`);
    }
  }

  const cancelledItems = matches
    .filter(({ item, quantity }) => Number(item.quantity) - quantity > 0)
    .map(({ item, quantity }) => ({
      // Katalogsiz qatorda product_id null QOLADI va nomi saqlanadi (ilgari
      // "null" matni bigint ustunga yozilardi).
      product_id: item.product_id !== null ? String(item.product_id) : null,
      product_name:
        item.product_id === null ? (item.product_name ?? null) : null,
      quantity: Number(item.quantity) - quantity,
      ...pickReceiptColumns(item),
    }));

  return { matches, cancelledItems };
}

/** Mahsulot turi: katalog id'si, katalogsiz qatorda — nomi. */
const productKey = (item: ExistingOrderItem): string =>
  item.product_id !== null && item.product_id !== undefined
    ? `id:${String(item.product_id)}`
    : `name:${String(item.product_name ?? '')
        .trim()
        .toLowerCase()}`;

/**
 * Qisman sotuv HAQIQATAN arzonroqmi (ega, e2e 2026-12-16) — izohdagi
 * «!!! Buyurtma arzonroqqa sotildi!» faqat shunda yoziladi.
 *
 * Buyurtma qatorlarida birlik narxi YO'Q (faqat buyurtma summasi; hamkor
 * chekidagi `unit_price` — BE-135 — bu yerda ishlatilmaydi), shuning
 * uchun faqat aniq bilinadigan holatlarda «ha»:
 *  • narx tushirib sotuv (mahsulot soni o'zgarmagan, summa kam) — doim;
 *  • hamma qator bitta mahsulot turi — birlik narxi = summa / jami dona;
 *    sotilgan dona shu narxdan (1 so'm yaxlitlash bilan) arzon bo'lsa.
 * Har xil mahsulotli buyurtmada qaysi biri qancha turishi noma'lum — izoh
 * yozilmaydi (birlik narxida sotilgan bo'lishi mumkin; bekor qilingan qism
 * summasi bola buyurtmada baribir ko'rinadi).
 */
export function isPartlySoldCheaper(input: {
  priceCutOnly: boolean;
  price: number;
  oldTotalPrice: number;
  existingItems: ExistingOrderItem[];
  matches: Array<{ quantity: number }>;
}): boolean {
  const price = Number(input.price) || 0;
  const oldTotal = Number(input.oldTotalPrice) || 0;
  if (input.priceCutOnly) return price < oldTotal;
  const oldQty = input.existingItems.reduce(
    (sum, item) => sum + (Number(item.quantity) || 0),
    0,
  );
  const soldQty = input.matches.reduce(
    (sum, match) => sum + (Number(match.quantity) || 0),
    0,
  );
  if (oldQty <= 0 || soldQty <= 0 || oldTotal <= 0) return false;
  const kinds = new Set(input.existingItems.map(productKey));
  if (kinds.size !== 1) return false;
  const fairPrice = (oldTotal * soldQty) / oldQty;
  return price < fairPrice - 1;
}
