/**
 * QISMAN SOTUV VA QOLGAN QISM — hamkor webhooki (E6 / holat-13, 2026-12-11).
 *
 * MUAMMO. Kuryer 3 ta moldan 2 tasini sotsa, Elchi qolgan 1 tasini alohida
 * BEKOR bola buyurtma qiladi (`parent_order_id`). Hamkorga faqat ota
 * posilkaning `sold` hodisasi kamaygan `total_price` bilan borardi — hamkor
 * buni «narx pasaydi — nomuvofiqlik» deb belgilardi, qolgan mol esa
 * qayerdaligini bilmasdi (bola buyurtmada `external_id` ham, hamkor ref'i
 * ham yo'q, shuning uchun uning bekor / qaytish hodisalari umuman
 * yuborilmasdi).
 *
 * YECHIM (faqat QO'SHIMCHA maydonlar — mavjud kontrakt o'zgarmaydi):
 *
 *  1. Qisman sotuv hodisasida (`shipment.status_changed`, `sold` / `paid` /
 *     `partly_paid`) — `partial_sale`, `original_total_price`, `sold_items`,
 *     `remaining_items`, `remaining_total_price`, `remaining_shipment_id`.
 *  2. Qolgan qism (bola buyurtma) holati o'zgarganda — YANGI hodisa turi
 *     `shipment.remainder_status_changed`, ota posilkaning hamkor ref'iga
 *     (`external_order_id` / `shipment_id`) bog'langan, bola id'si
 *     `remaining_shipment_id` da.
 *  3. Qisman sotuv orqaga qaytarilib qolgan qism ota posilkaga qo'shilsa —
 *     ayni hodisa `status: "merged"` bilan.
 *
 * ⚠️ NEGA ALOHIDA HODISA TURI. Bola hodisasini `shipment.status_changed`
 * bilan ota `external_order_id` ga yuborsak, hamkorning HOZIRGI kodi uni ota
 * posilka holati deb o'qib, SOTILGAN posilkani `cancelled` qilib yuborardi
 * (pul yozuvi bekor bo'lardi). Noma'lum `event` ni esa hamkorlar 200 bilan
 * e'tiborsiz qoldiradi (hujjat §6.5: «ro'yxatda yo'q narsani xato deb
 * hisoblamang») — ya'ni yangi tur eski qabul qiluvchini buzmaydi.
 *
 * Kontrakt: docs/public/MARKETPLACE_API.md §6.5.4.
 */

export const PARTNER_STATUS_EVENT = 'shipment.status_changed';
export const PARTNER_REMAINDER_EVENT = 'shipment.remainder_status_changed';
/** Qolgan qism ota posilkaga qaytib qo'shildi (qisman sotuv rollbacki). */
export const PARTNER_REMAINDER_MERGED_STATUS = 'merged';

/** Bir hodisadagi mahsulot qatorlari chegarasi — tana cheksiz o'smasin. */
const MAX_ITEMS = 200;
const MAX_NAME_LEN = 255;

/** order-service yuboradigan xom qator (Elchi katalog id'si bilan). */
export type PartnerItemInput = {
  product_id?: string | number | null;
  product_name?: string | null;
  quantity?: number | string | null;
};

/** Tozalangan qator (`normalizePartnerItems`). */
export type NormalizedPartnerItem = {
  product_id: string | null;
  product_name: string | null;
  quantity: number;
};

/** Hamkorga boradigan qator. */
export type PartnerWebhookItem = {
  /** Hamkor yuborgan mahsulot id'si; Elchi bog'lay olmasa `null` — `name` ga qarang. */
  external_product_id: string | null;
  name: string | null;
  quantity: number;
};

/** order-service `partial_sale` bo'lagi (`partlySellOrder`). */
export type PartialSaleInput = {
  original_total_price?: number | string | null;
  remaining_total_price?: number | string | null;
  remaining_order_id?: string | number | null;
  sold_items?: PartnerItemInput[] | null;
  remaining_items?: PartnerItemInput[] | null;
};

const finiteOr = (value: unknown, fallback: number): number => {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** Faqat satr / son — obyekt `[object Object]` bo'lib ketmasin. */
const textOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text ? text.slice(0, MAX_NAME_LEN) : null;
};

/** Xom qatorlarni tozalash: miqdori musbat butun son bo'lganlari qoladi. */
export function normalizePartnerItems(items: unknown): NormalizedPartnerItem[] {
  if (!Array.isArray(items)) return [];
  const out: NormalizedPartnerItem[] = [];
  for (const raw of items.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as PartnerItemInput;
    const quantity = Math.trunc(finiteOr(item.quantity, 0));
    if (quantity <= 0) continue;
    const productId = textOrNull(item.product_id);
    out.push({
      product_id: productId,
      product_name: textOrNull(item.product_name),
      quantity,
    });
  }
  return out;
}

/** Qatorlardagi barcha katalog id'lari (bitta so'rov bilan xaritalash uchun). */
export function collectProductIds(
  ...groups: NormalizedPartnerItem[][]
): string[] {
  const ids = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      if (item.product_id) ids.add(String(item.product_id));
    }
  }
  return [...ids];
}

/**
 * Elchi katalog id'si → hamkorning `external_product_id`.
 *
 * ⚠️ BITTA katalog mahsulotiga hamkorning BIR NECHTA id'si bog'langan
 * bo'lishi mumkin (nomi bir xil ikki mahsulot katalogda bitta yozuvga
 * tushadi — `resolveCatalogProductId`). Unda qaysi biri ekanini bilmaymiz:
 * taxmin yubormaymiz, `null` — hamkor `name` bo'yicha moslaydi.
 */
export function buildExternalProductIdMap(
  refs: Array<{ elchi_product_id: string; external_product_id: string }>,
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const ref of refs) {
    const key = String(ref.elchi_product_id);
    const external = String(ref.external_product_id);
    if (!map.has(key)) {
      map.set(key, external);
    } else if (map.get(key) !== external) {
      map.set(key, null);
    }
  }
  return map;
}

export function toPartnerItems(
  items: NormalizedPartnerItem[],
  externalIds: ReadonlyMap<string, string | null>,
): PartnerWebhookItem[] {
  return items.map((item) => ({
    external_product_id: item.product_id
      ? (externalIds.get(String(item.product_id)) ?? null)
      : null,
    name: item.product_name,
    quantity: item.quantity,
  }));
}

/**
 * Qisman sotuv hodisasiga QO'SHILADIGAN maydonlar (`shipment.status_changed`).
 *
 * `total_price` (mavjud maydon) — sotilgan qism summasi bo'lib qoladi;
 * `original_total_price = total_price + remaining_total_price`.
 * Narx tushirib sotuvda (mahsulot soni o'zgarmagan) `remaining_items` bo'sh,
 * `remaining_total_price` 0, `remaining_shipment_id` `null`.
 *
 * ⚠️ Mahsulot BOSHIGA narx yo'q: Hamkor API `items[]` narx qabul qilmaydi,
 * kuryer esa sotilgan qismning UMUMIY summasini kiritadi. Summa guruh
 * bo'yicha (`total_price` / `remaining_total_price`).
 */
export function buildPartialSaleFields(
  partial: PartialSaleInput,
  soldItems: PartnerWebhookItem[],
  remainingItems: PartnerWebhookItem[],
  soldTotal: number | undefined,
): Record<string, unknown> {
  const remainingTotal = Math.max(
    finiteOr(partial.remaining_total_price, 0),
    0,
  );
  const original = finiteOr(
    partial.original_total_price,
    finiteOr(soldTotal, 0) + remainingTotal,
  );
  const remainingId = textOrNull(partial.remaining_order_id);
  return {
    partial_sale: true,
    original_total_price: original,
    sold_items: soldItems,
    remaining_items: remainingItems,
    remaining_total_price: remainingTotal,
    remaining_shipment_id: remainingId,
  };
}
