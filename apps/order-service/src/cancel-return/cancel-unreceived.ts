/**
 * Bekor pochtada QABUL QILINMAGAN buyurtma (ega 2026-12-20, BeePost kabi):
 * qabul qiluvchi (filial yoki Bosh ofis) olmagan buyurtma jo'natuvchining
 * oddiy bekor ro'yxatiga qaytadi va u yerda qachon, qaysi pochtada, kim qabul
 * qilmagani ko'rinadi.
 */

/** Tracking: buyurtma bekor pochtada qabul qilinmadi — jo'natuvchiga qaytdi. */
export const CANCELLED_POST_UNRECEIVED_TRACKING_ACTION =
  'cancelled_post_unreceived';

/**
 * `cancelled (sent) → cancelled` o'tishi bo'lsa ham yangi bekor EMAS: bekor
 * pochta qabuli yoki qabul qilinmay qaytishi (statistika ularni sanamaydi).
 */
export const CANCELLED_POST_SETTLED_TRACKING_ACTIONS: readonly string[] = [
  'cancelled_post_received',
  CANCELLED_POST_UNRECEIVED_TRACKING_ACTION,
];

/** `orders.cancel_unreceived` ustuni. */
export interface CancelUnreceivedMark {
  /** ISO vaqt. */
  at: string;
  post_id: string;
  /** Buyurtma kimga qaytdi — shu ushlovchida turganda belgi amal qiladi. */
  holder_type: 'COURIER' | 'BRANCH';
  by_hq: boolean;
  by_branch_id: string | null;
  by_branch_name: string | null;
}

/** logistics `receiveCanceledPost` → `order.update` so'rovchisidagi bayroq. */
export interface CanceledPostUnreceived {
  post_id?: string | null;
  by_hq?: boolean;
  by_branch_id?: string | null;
  by_branch_name?: string | null;
  /** Filialga qaytganda — o'sha filial nomi (tarix qatori uchun). */
  to_branch_name?: string | null;
}

export function buildCancelUnreceivedMark(input: {
  at: Date;
  post_id: string;
  holder_type: string | null | undefined;
  by_hq: boolean;
  by_branch_id?: string | null;
  by_branch_name?: string | null;
}): CancelUnreceivedMark {
  return {
    at: input.at.toISOString(),
    post_id: input.post_id,
    holder_type: input.holder_type === 'COURIER' ? 'COURIER' : 'BRANCH',
    by_hq: input.by_hq,
    by_branch_id: String(input.by_branch_id ?? '').trim() || null,
    by_branch_name: String(input.by_branch_name ?? '').trim() || null,
  };
}

/** «Bosh ofis bekor pochtada qabul qilmadi — buyurtma kuryerga (Alisher) qaytdi». */
export function describeCancelUnreceived(input: {
  byHq: boolean;
  byBranchName: string | null;
  holderType: string | null | undefined;
  courierName: string | null;
  branchName: string | null;
}): string {
  const who = input.byHq ? 'Bosh ofis' : (input.byBranchName ?? 'Filial');
  const to =
    input.holderType === 'COURIER'
      ? input.courierName
        ? `kuryerga (${input.courierName})`
        : 'kuryerga'
      : input.branchName
        ? `filialga (${input.branchName})`
        : 'filialga';
  return `${who} bekor pochtada qabul qilmadi — buyurtma ${to} qaytdi`;
}
