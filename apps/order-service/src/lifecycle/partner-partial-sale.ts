/**
 * E6 / holat-13 (2026-12-11) — qisman sotuv va qolgan qism hamkor webhooki
 * uchun order-service tomonidagi ma'lumot.
 *
 * Kuryer 3 ta moldan 2 tasini sotsa, Elchi qolgan 1 tasini alohida BEKOR
 * bola buyurtma qiladi (`parent_order_id`). Hamkor (Rizo) buni bilishi uchun
 * order-service integration-service'ga quyidagilarni uzatadi:
 *
 *  - ota posilka sotuv hodisasida `partial_sale` (sotilgan / qolgan
 *    mahsulotlar, asl va qolgan summa, bola id'si);
 *  - bola buyurtma holati o'zgarganda `remainder_of_order_id` (hamkor ref'i
 *    bor OTA buyurtma) va `remainder_items`;
 *  - rollbackda bola ota buyurtmaga qo'shilsa — `merged` hodisasi.
 *
 * Mahsulot qatorlari Elchi katalog id'si (`product_id`) va nomi bilan
 * ketadi; hamkorning `external_product_id` siga integration-service
 * o'giradi (`partner_product_refs`). Kontrakt: MARKETPLACE_API.md §6.5.4.
 */

export type PartnerSaleItem = {
  product_id: string | null;
  product_name: string | null;
  quantity: number;
};

/** `integration.partner.webhook.enqueue` dagi `partial_sale` bo'lagi. */
export type PartnerPartialSale = {
  /** Qisman sotuvdan OLDINGI buyurtma summasi. */
  original_total_price: number;
  /** Qolgan qism (bola buyurtma) summasi; narx tushirib sotuvda 0. */
  remaining_total_price: number;
  /** Qolgan qism buyurtmasi; narx tushirib sotuvda `null` (bola yo'q). */
  remaining_order_id: string | null;
  sold_items: PartnerSaleItem[];
  remaining_items: PartnerSaleItem[];
};

/** Rollbackda ota buyurtmaga qo'shilgan bola (`merged` hodisasi uchun). */
export type MergedPartialChild = {
  id: string;
  /** Qo'shilishdan OLDINGI holati (`cancelled` / `waiting`). */
  status: string;
  total_price: number;
  extra_cost: number;
  paid_amount: number;
  qr_code_token: string | null;
  parent_order_id: string | null;
  items: PartnerSaleItem[];
};

type MatchedItem = {
  item: {
    product_id: string | null;
    product_name?: string | null;
    quantity: number;
  };
  /** Sotilgan miqdor (so'rovdagi). */
  quantity: number;
};

/** Faqat satr / son — obyekt `[object Object]` bo'lib ketmasin. */
const textOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text ? text : null;
};

/**
 * Moslangan qatorlardan sotilgan va qolgan qism.
 *
 * ⚠️ `partlySellOrder` tranzaksiyasi `item.quantity` ni sotilgan miqdorga
 * O'ZGARTIRADI — shuning uchun bu funksiya tranzaksiyadan OLDIN chaqiriladi
 * (asl miqdor shu yerda o'qiladi).
 *
 * Bola buyurtma qatorida katalog mahsuloti nomi saqlanmaydi
 * (`matchPartlySellItems`), shu bois nom OTA qatordan olinadi.
 */
export function splitPartlySellItems(matches: MatchedItem[]): {
  sold_items: PartnerSaleItem[];
  remaining_items: PartnerSaleItem[];
} {
  const sold_items: PartnerSaleItem[] = [];
  const remaining_items: PartnerSaleItem[] = [];
  for (const { item, quantity } of matches) {
    const original = Number(item.quantity ?? 0);
    const soldQty = Math.max(Number(quantity ?? 0), 0);
    const remainingQty = Math.max(original - soldQty, 0);
    const base = {
      product_id: textOrNull(item.product_id),
      product_name: textOrNull(item.product_name),
    };
    if (soldQty > 0) sold_items.push({ ...base, quantity: soldQty });
    if (remainingQty > 0) {
      remaining_items.push({ ...base, quantity: remainingQty });
    }
  }
  return { sold_items, remaining_items };
}

/**
 * Bola (qolgan qism) qatorlari — nomi bo'sh bo'lsa ota buyurtmaning ayni
 * mahsulot qatoridan olinadi (katalog mahsulotida bola qatori nomsiz).
 */
export function remainderItemsWithNames(
  childItems: Array<{
    product_id?: string | number | null;
    product_name?: string | null;
    quantity?: number | null;
  }>,
  parentItems: Array<{
    product_id?: string | number | null;
    product_name?: string | null;
  }>,
): PartnerSaleItem[] {
  const parentNameByProduct = new Map<string, string>();
  for (const item of parentItems) {
    const productId = textOrNull(item.product_id);
    const name = textOrNull(item.product_name);
    if (productId && name && !parentNameByProduct.has(productId)) {
      parentNameByProduct.set(productId, name);
    }
  }
  const out: PartnerSaleItem[] = [];
  for (const item of childItems) {
    const quantity = Number(item.quantity ?? 0);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    const productId = textOrNull(item.product_id);
    out.push({
      product_id: productId,
      product_name:
        textOrNull(item.product_name) ??
        (productId ? (parentNameByProduct.get(productId) ?? null) : null),
      quantity,
    });
  }
  return out;
}

/**
 * Tirik QOLGAN QISM — hamkor `GET /partner/shipments/:id` uchun
 * (`order.partner_remainders`). Pul maydonlari qolgan qism webhooki
 * (`queuePartnerRemainderSync`) bilan AYNI manbadan
 * (`resolvePartnerMoneyFields`) — tortib olish va webhook ajralmasin.
 */
export type PartnerRemainderView = {
  id: string;
  /** Qaysi buyurtmadan ajralgan: bola — asl posilka, nabira — bola. */
  parent_order_id: string | null;
  status: string;
  total_price: number;
  extra_cost: number;
  paid_amount: number;
  collected_from_customer: number | null;
  elchi_fee: number | null;
  market_amount: number | null;
  qr_code_token: string | null;
  items: PartnerSaleItem[];
};

/**
 * Qolgan qism qatorlari: nom bo'sh bo'lsa zanjirdagi (asl posilka, bola,
 * nabira) ayni katalog mahsulotining nomli qatoridan olinadi.
 */
export function remainderItemsFromRows(
  orderId: string,
  itemRows: Array<{
    order_id?: string | number | null;
    product_id?: string | number | null;
    product_name?: string | null;
    quantity?: number | null;
  }>,
): PartnerSaleItem[] {
  return remainderItemsWithNames(
    itemRows.filter((row) => String(row.order_id) === orderId),
    itemRows,
  );
}
