/**
 * HAMKOR POSILKASINING FISKAL CHEK MA'LUMOTI (BE-135, 1-qism) — yagona qoida.
 *
 * Gateway DTO'si (format), integration-service (to'liqlik va jami = COD) va
 * order-service (`order_items` ustunlari) SHU fayldan o'qiydi. Bu qism faqat
 * QABUL QILADI va SAQLAYDI: chek chiqarish (kassa provayderi) — 2-qism, bu
 * yerda chek hisobi yo'q. Pul mantig'i (total_price, to_be_paid, tarif,
 * daftar) bu maydonlarni O'QIMAYDI.
 *
 * Kontrakt: docs/public/MARKETPLACE_API.md §5.2 «Fiskal chek maydonlari».
 */

/** MXIK (IKPU) — `CHK_order_items_mxik_code` bilan bir xil. */
export const RECEIPT_MXIK_RE = /^\d{17}$/;
/**
 * Qadoq kodi (tasnif.soliq.uz «упаковка») — faqat raqam, 1–20 belgi.
 * ⚠️ `order_items.unit_code` (o'lchov birligi, Tezkor) bilan BIR NARSA EMAS:
 * chekda ikkalasi alohida maydon, shuning uchun alohida ustunda saqlanadi.
 */
export const RECEIPT_PACKAGE_CODE_RE = /^\d{1,20}$/;
/** Komitent (optovik) STIRi — yuridik shaxs, 9 raqam. */
export const RECEIPT_TIN_RE = /^\d{9}$/;
/** `order_items.fiscal_name` — varchar(255). */
export const RECEIPT_NAME_MAX = 255;

/** So'rovdagi `items[].fiscal`. */
export interface PartnerItemFiscal {
  /** Chekdagi tovar nomi. */
  name?: unknown;
  mxik_code?: unknown;
  package_code?: unknown;
  commitent_tin?: unknown;
  /** Komissioner belgisi — hozircha faqat `true`. */
  commission?: unknown;
}

/** So'rovdagi `items[]` dan chekka tegishli qism. */
export interface PartnerReceiptLine {
  name?: unknown;
  quantity?: unknown;
  /** Bir dona sotuv narxi, butun so'm. */
  price?: unknown;
  fiscal?: PartnerItemFiscal | null;
}

export interface PartnerReceiptInput {
  items?: readonly PartnerReceiptLine[] | null;
  /** Mijoz to'laydigan yetkazish, butun so'm. */
  delivery_price?: unknown;
}

/**
 * `order_items` dagi chek ustunlari. `unit_price` va `mxik_code` Tezkor bilan
 * umumiy (migratsiya 306), qolgani — 312.
 */
export interface ReceiptItemColumns {
  unit_price: number;
  mxik_code: string;
  fiscal_name: string;
  package_code: string;
  commitent_tin: string;
  is_commission: boolean;
}

const isGiven = (value: unknown): boolean =>
  value !== null && value !== undefined;

const isWholeSum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const matches = (value: unknown, re: RegExp): value is string =>
  typeof value === 'string' && re.test(value);

/** So'rovda chek maydonlaridan BIRORTASI bormi (yo'q — eski so'rov, tegilmaydi). */
export function hasPartnerReceipt(input: PartnerReceiptInput): boolean {
  return (
    isGiven(input.delivery_price) ||
    (input.items ?? []).some(
      (item) => isGiven(item?.price) || isGiven(item?.fiscal),
    )
  );
}

/** Σ(price × quantity) + delivery_price; to'liq bo'lmasa `null`. */
export function partnerReceiptTotal(input: PartnerReceiptInput): number | null {
  if (!isWholeSum(input.delivery_price)) return null;
  let total = input.delivery_price;
  for (const item of input.items ?? []) {
    const quantity = Number(item?.quantity ?? 1);
    if (!isWholeSum(item?.price) || !Number.isFinite(quantity)) return null;
    total += item.price * quantity;
  }
  return total;
}

/**
 * Chek ma'lumotining NIMASI noto'g'ri (`null` — to'liq va jami COD ga teng).
 *
 * [taklif] Maydonlar to'plam bo'lib keladi: birortasi yuborilsa — hamma qatorda
 * `price` + `fiscal` va `delivery_price` bo'lishi, jami esa COD ga teng
 * bo'lishi shart. Matnda qiymat (STIR) yozilmaydi — u logga ham tushadi.
 */
export function partnerReceiptProblem(
  input: PartnerReceiptInput,
  codAmount: number,
): string | null {
  const items = input.items ?? [];
  if (!items.length) return "items bo'sh";
  for (const [index, item] of items.entries()) {
    const at = `items[${index}]`;
    if (typeof item?.name !== 'string' || !item.name.trim()) {
      return `${at}.name bo'sh`;
    }
    if (!isGiven(item.price)) return `${at}.price yo'q`;
    if (!isWholeSum(item.price)) {
      return `${at}.price butun so'm bo'lishi kerak (0 yoki katta)`;
    }
    const fiscal = item.fiscal;
    if (!fiscal) return `${at}.fiscal yo'q`;
    const name = typeof fiscal.name === 'string' ? fiscal.name.trim() : '';
    if (!name || name.length > RECEIPT_NAME_MAX) {
      return `${at}.fiscal.name 1–${RECEIPT_NAME_MAX} belgi bo'lishi kerak`;
    }
    if (!matches(fiscal.mxik_code, RECEIPT_MXIK_RE)) {
      return `${at}.fiscal.mxik_code 17 ta raqam bo'lishi kerak`;
    }
    if (!matches(fiscal.package_code, RECEIPT_PACKAGE_CODE_RE)) {
      return `${at}.fiscal.package_code 1–20 ta raqam bo'lishi kerak`;
    }
    if (!matches(fiscal.commitent_tin, RECEIPT_TIN_RE)) {
      return `${at}.fiscal.commitent_tin (STIR) 9 ta raqam bo'lishi kerak`;
    }
    if (fiscal.commission !== true) {
      return `${at}.fiscal.commission true bo'lishi kerak`;
    }
  }
  if (!isGiven(input.delivery_price)) {
    return "delivery_price yo'q (yetkazish bepul bo'lsa 0 yuboring)";
  }
  if (!isWholeSum(input.delivery_price)) {
    return "delivery_price butun so'm bo'lishi kerak (0 yoki katta)";
  }
  const total = partnerReceiptTotal(input);
  if (total === null || Math.abs(total - codAmount) > 0.005) {
    return `chek jami (${total ?? '—'}) cod_amount (${codAmount}) ga teng emas`;
  }
  return null;
}

/**
 * `items[]` qatori → `order_items` chek ustunlari. Chek maydonisiz qatorda
 * `{}`: eski so'rovning `order.create` yuklamasi bayt-baytga avvalgidek (TC3).
 * Qator oldindan `partnerReceiptProblem` dan o'tgan bo'ladi.
 */
export function receiptColumnsOfItem(
  item: PartnerReceiptLine | null | undefined,
): Partial<ReceiptItemColumns> {
  const fiscal = item?.fiscal;
  if (!fiscal || !isGiven(item?.price)) return {};
  return {
    unit_price: Number(item.price),
    mxik_code: String(fiscal.mxik_code),
    fiscal_name: String(fiscal.name).trim(),
    package_code: String(fiscal.package_code),
    commitent_tin: String(fiscal.commitent_tin),
    is_commission: fiscal.commission === true,
  };
}

type StoredReceiptColumns = {
  [K in keyof ReceiptItemColumns]?: ReceiptItemColumns[K] | null;
};

/**
 * Qatordagi chek ustunlari (yozish / nusxalash uchun); hamkor cheki bo'lmagan
 * qatorda `{}`. Belgi — `commitent_tin`: `unit_price` / `mxik_code` ni Tezkor
 * ham yozadi, uning qatorlari bu yo'lga TUSHMASLIGI kerak.
 */
export function pickReceiptColumns(
  row: StoredReceiptColumns | null | undefined,
): Partial<ReceiptItemColumns> {
  if (!row?.commitent_tin) return {};
  return {
    unit_price: Number(row.unit_price ?? 0),
    mxik_code: String(row.mxik_code ?? ''),
    fiscal_name: String(row.fiscal_name ?? ''),
    package_code: String(row.package_code ?? ''),
    commitent_tin: String(row.commitent_tin),
    is_commission: row.is_commission === true,
  };
}

/** Saqlangan qator → so'rov shakli (GET javobi, takror so'rovni solishtirish). */
export function receiptLineOfRow(
  row: StoredReceiptColumns & {
    product_name?: string | null;
    quantity?: number | null;
  },
): PartnerReceiptLine {
  const columns = pickReceiptColumns(row);
  const has = columns.commitent_tin !== undefined;
  return {
    name: row.product_name || columns.fiscal_name || null,
    quantity: Number(row.quantity ?? 0),
    price: has ? columns.unit_price : null,
    fiscal: has
      ? {
          name: columns.fiscal_name,
          mxik_code: columns.mxik_code,
          package_code: columns.package_code,
          commitent_tin: columns.commitent_tin,
          commission: columns.is_commission,
        }
      : null,
  };
}

/**
 * Ikki chek ma'lumoti bir xilmi (takroriy POST). Qatorlar tartibi va
 * `items[].name` hisobga olinmaydi.
 */
export function samePartnerReceipt(
  a: PartnerReceiptInput,
  b: PartnerReceiptInput,
): boolean {
  const canonical = (input: PartnerReceiptInput) =>
    JSON.stringify([
      input.delivery_price ?? null,
      (input.items ?? [])
        .map((item) => {
          const f = item?.fiscal;
          return JSON.stringify([
            Number(item?.quantity ?? 1),
            item?.price ?? null,
            typeof f?.name === 'string' ? f.name.trim() : null,
            f?.mxik_code ?? null,
            f?.package_code ?? null,
            f?.commitent_tin ?? null,
            f?.commission ?? null,
          ]);
        })
        .sort(),
    ]);
  return canonical(a) === canonical(b);
}
