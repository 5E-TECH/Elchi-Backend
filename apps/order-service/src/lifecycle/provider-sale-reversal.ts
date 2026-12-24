import { formatOrderNumber, Order_status, SettlementStatus } from '@app/common';

/**
 * Q-B (ega, 2026-12-09: «Elchi zarar ko'rmaydigan yechim», qamrov «hamma
 * kargoga») — kargo (tashqi yetkazib beruvchi) SOTILGAN posilkani keyin
 * «qaytdi» / «bekor» desa, sotuvni avtomatik bekor qilish QARORI.
 *
 * Avtomatik bekor faqat sotuv AYNAN kargo yo'li bilan yozilgan va pul hali
 * Elchi'ga kelmagan bo'lsa: sotuv qatori kuryersiz, filialsiz, PENDING,
 * summalari buyurtma snapshotiga mos. Shunda teskari yozuv to'liq aniq —
 * market kassasidagi sotuv oyog'i, hisob-kitob qatori, foyda va operator
 * ulushi qaytadi, kargo qarzi yopiladi va hech kim zarar ko'rmaydi.
 *
 * Qolgan hamma holat TO'XTATILADI (buyurtma sotilgan bo'lib qoladi, kargo
 * qarziga tegilmaydi — u avvalgi holatida qoladi) va superadminga
 * ko'rsatiladi — jimgina hech narsa o'zgarmaydi.
 */
export type ProviderSaleReversalBlock =
  /** Kargo pulni Elchi'ga topshirgan (qarz yopilgan yoki qator HQ'ga o'tgan). */
  | 'provider_remitted'
  /** Sotuv qaydi (`sold_at` / sotuv qatori) yo'q. */
  | 'no_sale_record'
  /** Sotuvni kuryer yoki filial yozgan — kargo sotuvi emas. */
  | 'not_provider_sale'
  /** Qisman sotuv izlari (bolalar yoki narx tushirilgan qisman sotuv). */
  | 'partial_sale'
  /** Qo'shimcha xarajat / sotuvda marketga berilgan to'lov / E qatorlari. */
  | 'extra_money'
  /** Sotuv qatori buyurtma snapshotiga mos kelmaydi. */
  | 'ledger_mismatch';

export const PROVIDER_SALE_REVERSAL_BLOCK_MESSAGES: Readonly<
  Record<ProviderSaleReversalBlock, string>
> = Object.freeze({
  provider_remitted:
    "Kargo bu posilka pulini Elchi'ga allaqachon topshirgan — sotuvni avtomatik bekor qilib bo'lmaydi (kargo bilan hisob-kitobni tuzatish kerak).",
  no_sale_record:
    "Buyurtmada sotuv qaydi yoki sotuv hisob-kitob qatori yo'q — sotuvni avtomatik bekor qilib bo'lmaydi.",
  not_provider_sale:
    "Buyurtmani kargo emas, kuryer yoki filial sotgan — sotuvni avtomatik bekor qilib bo'lmaydi.",
  partial_sale:
    "Buyurtma qisman sotilgan — sotuvni avtomatik bekor qilib bo'lmaydi.",
  extra_money:
    "Buyurtmada qo'shimcha xarajat yoki sotuvda marketga berilgan to'lov bor — sotuvni avtomatik bekor qilib bo'lmaydi.",
  ledger_mismatch:
    "Sotuv hisob-kitob qatori buyurtma summalariga mos kelmaydi — sotuvni avtomatik bekor qilib bo'lmaydi.",
});

export type ProviderSaleReversalInput = {
  order: {
    status: string;
    sold_at?: string | null;
    to_be_paid?: number | string | null;
    extra_cost?: number | string | null;
    post_extra_cost?: number | string | null;
    sale_market_paid_amount?: number | string | null;
    partly_sell_original_total_price?: number | string | null;
    sale_collectible_amount?: number | string | null;
  };
  /** Buyurtmaning `kind = 'sale'` hisob-kitob qatori (o'chirilmagan). */
  sale: {
    status: string;
    courier_id?: string | null;
    branch_id?: string | null;
    courier_amount?: number | string | null;
    branch_amount?: number | string | null;
    market_amount?: number | string | null;
    market_paid_by_branch_amount?: number | string | null;
    market_paid_by_branch_at?: Date | string | null;
  } | null;
  /** Sotuv qatoridan boshqa (E zanjiri / E market) o'chirilmagan qatorlar. */
  otherSettlementRows: number;
  /** Ochiq yoki tasdiqlangan qo'shimcha xarajat so'rovlari. */
  activeExtraCostApprovals: number;
  /** Qisman sotuvdan qolgan bola buyurtmalar soni. */
  partialChildren: number;
  /** integration-service: kargo qarzi (receivable) allaqachon SETTLED. */
  receivableSettled: boolean;
};

export type ProviderSaleReversalDecision =
  | {
      allowed: true;
      /**
       * Market kassasidagi sotuv oyog'i (ishorali): musbat — sotuvda KIRIM
       * yozilgan (teskarisi chiqim), manfiy — prepaid posilkada CHIQIM
       * yozilgan (teskarisi kirim). Manba — sotuv qatori (`market_amount`),
       * kargo sotuvi kassaga aynan shu summani yozadi.
       */
      marketAmount: number;
    }
  | { allowed: false; reason: ProviderSaleReversalBlock; message: string };

const SOLD_STATES: readonly string[] = [
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
];

const tiyin = (value: unknown): number =>
  Math.round((Number(value ?? 0) || 0) * 100);

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const block = (
  reason: ProviderSaleReversalBlock,
): ProviderSaleReversalDecision => ({
  allowed: false,
  reason,
  message: PROVIDER_SALE_REVERSAL_BLOCK_MESSAGES[reason],
});

/** Sof funksiya — tranzaksiya ichida qulf ostida o'qilgan qiymatlar bilan. */
export function evaluateProviderSaleReversal(
  input: ProviderSaleReversalInput,
): ProviderSaleReversalDecision {
  const { order, sale } = input;
  if (!SOLD_STATES.includes(String(order.status))) {
    return block('no_sale_record');
  }
  // Pul Elchi'da — birinchi tekshiruv: boshqa sabab bo'lsa ham asosiysi shu.
  if (
    input.receivableSettled ||
    (sale &&
      [
        SettlementStatus.BRANCH_SETTLED,
        SettlementStatus.MARKET_SETTLED,
      ].includes(sale.status as SettlementStatus))
  ) {
    return block('provider_remitted');
  }
  if (!text(order.sold_at) || !sale) {
    return block('no_sale_record');
  }
  if (text(sale.courier_id) || text(sale.branch_id)) {
    return block('not_provider_sale');
  }
  if (sale.status !== SettlementStatus.PENDING) {
    // COURIER_SETTLED — kargo qatori uchun bo'lishi mumkin emas.
    return block('ledger_mismatch');
  }
  if (
    input.partialChildren > 0 ||
    order.partly_sell_original_total_price != null
  ) {
    return block('partial_sale');
  }
  if (
    tiyin(order.extra_cost) > 0 ||
    tiyin(order.post_extra_cost) > 0 ||
    tiyin(order.sale_market_paid_amount) > 0 ||
    input.otherSettlementRows > 0 ||
    input.activeExtraCostApprovals > 0
  ) {
    return block('extra_money');
  }
  const marketAmount = Number(sale.market_amount ?? 0) || 0;
  if (
    order.sale_collectible_amount == null ||
    tiyin(sale.courier_amount) !== 0 ||
    tiyin(sale.market_paid_by_branch_amount) !== 0 ||
    sale.market_paid_by_branch_at != null ||
    tiyin(sale.branch_amount) !== tiyin(order.sale_collectible_amount) ||
    tiyin(order.to_be_paid) !== Math.max(tiyin(marketAmount), 0)
  ) {
    return block('ledger_mismatch');
  }
  return { allowed: true, marketAmount };
}

/** Superadmin bildirishnomasi (in-app + realtime + Telegram). */
export const PROVIDER_RETURN_NOTIFICATION_TYPE = 'order.provider_return_review';

const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  [Order_status.SOLD]: 'sotilgan',
  [Order_status.PAID]: "sotuvchiga to'langan",
  [Order_status.PARTLY_PAID]: "sotuvchiga qisman to'langan",
});

const providerName = (slug: unknown): string => text(slug) || 'Kargo';

const formatSomPlain = (value: number): string =>
  `${String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;

/**
 * To'xtatilganda kargo qarzi qanday holatda — SABABGA QARAB.
 *
 * integration-service rad etilgan amalda qarzga TEGMAYDI, ya'ni u avvalgi
 * holatida qoladi. Ilgari hamma sabab uchun «kargo qarzi ochiq» deyilardi —
 * `provider_remitted` da bu noto'g'ri edi: qarz YOPILGAN, pul Elchi'da
 * (staging, 2026-12-10). `provider_remitted` birinchi tekshiriladi, shuning
 * uchun qolgan sabablarda kargo pulni hali topshirmagan. Kuryer / filial
 * sotgan buyurtmada kargo qarzi umuman bo'lmasligi mumkin — «o'zgarmadi».
 */
const BLOCKED_RECEIVABLE_STATE: Readonly<
  Record<ProviderSaleReversalBlock, string>
> = Object.freeze({
  provider_remitted: "kargo qarzi yopilgan — pul Elchi'da",
  no_sale_record: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan',
  not_provider_sale: "kargo qarzi o'zgarmadi",
  partial_sale: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan',
  extra_money: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan',
  ledger_mismatch: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan',
});

/**
 * To'xtatilgan holat — buyurtma sotilgan bo'lib qoldi; kargo qarzi holati
 * sababga qarab (`BLOCKED_RECEIVABLE_STATE`).
 * Matn PR tanasida ham ko'rsatilgan (koordinator talabi).
 */
export function buildProviderReturnBlockedNotice(input: {
  orderId: string;
  status: string;
  providerSlug?: string | null;
  reason: ProviderSaleReversalBlock;
}): { title: string; body: string } {
  const number = formatOrderNumber(input.orderId) ?? `#${input.orderId}`;
  const status = STATUS_LABELS[input.status] ?? input.status;
  return {
    title: `${number}: kargo qaytardi — sotuv bekor qilinmadi`,
    body:
      `${providerName(input.providerSlug)} ${number} posilkasini «qaytdi» deb ` +
      `xabar berdi, lekin buyurtma ${status}. ` +
      `${PROVIDER_SALE_REVERSAL_BLOCK_MESSAGES[input.reason]} ` +
      `Buyurtma «${status}» holatida qoldi, ` +
      `${BLOCKED_RECEIVABLE_STATE[input.reason]}. Ko'rib chiqing.`,
  };
}

/**
 * Avtomatik bekor bo'ldi, lekin sotuvchiga oldin to'langan edi — summa
 * sotuvchi hisobida qarz bo'lib qoldi (keyingi to'lovidan ayiriladi).
 */
export function buildProviderReturnSellerDebtNotice(input: {
  orderId: string;
  providerSlug?: string | null;
  paidAmount: number;
}): { title: string; body: string } {
  const number = formatOrderNumber(input.orderId) ?? `#${input.orderId}`;
  return {
    title: `${number}: kargo qaytardi — sotuvchi qarzdor bo'ldi`,
    body:
      `${providerName(input.providerSlug)} ${number} posilkasini «qaytdi» deb ` +
      `xabar berdi. Sotuv avtomatik bekor qilindi, lekin sotuvchiga ` +
      `${formatSomPlain(input.paidAmount)} oldin to'langan edi — bu summa ` +
      `sotuvchi hisobida qarz bo'lib qoldi va keyingi to'lovidan ayiriladi.`,
  };
}

/**
 * Q-B ko'rib chiqish (3): kargo «yetkazildi» dedi, lekin buyurtma Elchi'da
 * allaqachon bekor / qaytarish zanjirida. Kargo sotuvi bunday buyurtmani
 * qayta SOTMAYDI (kechikkan webhook qaytgan posilkani «sotilgan» qilib,
 * marketga pul va hamkorga `sold` yozardi). Qayta jo'natilgan buyurtma bu
 * holatlarda bo'lmaydi.
 */
export const PROVIDER_SELL_REFUSED_STATUSES: readonly string[] = Object.freeze([
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
  Order_status.RETURNED_TO_MARKET,
]);

const CANCELLED_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze(
  {
    [Order_status.CANCELLED]: 'bekor qilingan',
    [Order_status.CANCELLED_SENT]: 'qaytarish pochtasida',
    [Order_status.CLOSED]: 'yopilgan',
    [Order_status.RETURNED_TO_MARKET]: 'sotuvchiga qaytarilgan',
  },
);

export function buildProviderSellRefusedNotice(input: {
  orderId: string;
  status: string;
  providerSlug?: string | null;
}): { title: string; body: string } {
  const number = formatOrderNumber(input.orderId) ?? `#${input.orderId}`;
  const status = CANCELLED_STATUS_LABELS[input.status] ?? input.status;
  return {
    title: `${number}: kargo «yetkazildi» dedi — buyurtma ${status}`,
    body:
      `${providerName(input.providerSlug)} ${number} posilkasini «yetkazildi» ` +
      `deb xabar berdi, lekin buyurtma Elchi'da ${status}. Sotuv avtomatik ` +
      `yozilmadi. Kargo bilan aniqlang: posilka haqiqatan yetkazilgan va pul ` +
      `kargoda bo'lsa, buyurtmani qo'lda tuzating.`,
  };
}
