/**
 * CY4FfGex — «Pochta → Rad etilgan → Tezkor qabul» (ega so'rovi 2026-12-03):
 * HQ xodimi istalgan buyurtmani skanerlaydi; bekor qilingan va FILIALDA turgan
 * bo'lsa — viloyati va qaytish pochtasiga solingan-solinmaganidan qat'i nazar —
 * HQ darhol qabul qiladi. Ega 2026-12-21: «kuryer qo'lida bo'lsa ham qabul
 * qilaversin» — kuryerdagi bekor ham (posilka HQ'da skanerlandi, demak shu
 * yerda).
 *
 * Bu faylda faqat sof qoida (DB/RPC yo'q): skanerlangan buyurtmaning holati va
 * egasiga qarab nima qilinadi. Bosqichlar order-service
 * `cancel-return/cancel-return.ts` (`resolveCancelReturnStage`) bilan bir xil:
 *
 *   «Bekor · filialda» — status `cancelled`, holder BRANCH (HQ emas), `post_id`
 *                        bor → `branch` (pochtasiz to'g'ridan-to'g'ri HQ qabuli);
 *   «Bekor · yo'lda»   — status `cancelled (sent)`, qaytish pochtasida → `post`
 *                        (pochta HQ'ga atalgan bo'lsa — o'sha pochtadan HQ
 *                        qabuli, pochta izchil qoladi; filialga atalgan — rad);
 *   «Bekor · kuryerda» — status `cancelled`, holder COURIER → `courier`
 *                        (kuryer filialga topshirmagan; HQ to'g'ridan-to'g'ri
 *                        oladi — kuryer HQ'ga pochta qilib jo'natib, HQ qabul
 *                        qilgandek natija, bir qadamda);
 *   «Bekor · HQ'da»    — `already` (idempotent: ikkinchi skan);
 *   marketga topshirilgan, yopilgan, bekor emas — rad (aniq sabab, hech narsa
 *                        o'zgarmaydi).
 */

/** Skan qarori. `reject` — 4xx: hech narsa yozilmaydi. */
export type HqScanReceiveDecision =
  | { kind: 'branch'; branchId: string }
  /** `branchId` — kuryerning egalik filiali (javobdagi nom uchun; yo'q — null). */
  | { kind: 'courier'; courierId: string; branchId: string | null }
  | { kind: 'post'; postId: string }
  | { kind: 'already' }
  | {
      kind: 'reject';
      statusCode: 400 | 409;
      reason: HqScanReceiveRejectReason;
      message: string;
    };

export type HqScanReceiveRejectReason =
  | 'order_not_cancelled'
  | 'cancelled_before_pickup'
  | 'cancelled_post_missing'
  | 'cancelled_in_transit_to_branch'
  | 'order_handed_to_market'
  | 'order_closed';

/** Qarorga kerak bo'lgan buyurtma maydonlari (`order.find_by_id` qatori). */
export interface HqScanReceiveOrderInput {
  status?: unknown;
  holder_type?: unknown;
  holder_branch_id?: unknown;
  holder_courier_id?: unknown;
  branch_id?: unknown;
  courier_id?: unknown;
  post_id?: unknown;
  canceled_post_id?: unknown;
}

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

/** `'0'` — tayinlanmagan sentinel, haqiqiy id emas. */
const realId = (value: unknown): string => {
  const id = text(value);
  return id && id !== '0' ? id : '';
};

const normalizeStatus = (value: unknown): string =>
  text(value)
    .toLowerCase()
    .replaceAll('_', ' ')
    .replace('canceled', 'cancelled');

/** Foydalanuvchiga ko'rinadigan holat nomi (FE `status.order.*` bilan bir xil). */
const STATUS_LABELS: Readonly<Record<string, string>> = {
  new: 'Yangi',
  created: 'Yaratilgan',
  received: 'Qabul qilindi',
  'on the road': "Yo'lda",
  waiting: 'Kutilmoqda',
  'waiting customer': 'Mijoz kutilmoqda',
  'partly paid': "Qisman to'langan",
  sold: 'Sotilgan',
  paid: "To'langan",
};

export const hqScanStatusLabel = (status: unknown): string =>
  STATUS_LABELS[normalizeStatus(status)] ?? (text(status) || "noma'lum");

/**
 * Skanerlangan buyurtma uchun qaror. `hqBranchId` — HQ filiali id'si (HQ
 * egaligini `holder_branch_id = HQ` bilan saqlagan eski qatorlar uchun ham).
 */
export function decideHqScanReceive(
  order: HqScanReceiveOrderInput,
  hqBranchId: string,
): HqScanReceiveDecision {
  const status = normalizeStatus(order.status);
  const holder = text(order.holder_type).toUpperCase();
  const hqId = text(hqBranchId);

  if (status === 'returned to market' || holder === 'MARKET') {
    return {
      kind: 'reject',
      statusCode: 400,
      reason: 'order_handed_to_market',
      message:
        'Buyurtma marketga topshirilgan (yoki omborga qaytgan) — bosh ofis qabul qila olmaydi',
    };
  }
  if (status === 'closed') {
    return {
      kind: 'reject',
      statusCode: 400,
      reason: 'order_closed',
      message: 'Buyurtma yopilgan — bosh ofis qabul qila olmaydi',
    };
  }

  if (status === 'cancelled (sent)' || status === 'cancelled sent') {
    const postId = realId(order.canceled_post_id);
    if (!postId) {
      return {
        kind: 'reject',
        statusCode: 409,
        reason: 'cancelled_post_missing',
        message:
          "Buyurtma qaytish pochtasida deb belgilangan, lekin pochtasi topilmadi — sahifani yangilab qayta urinib ko'ring",
      };
    }
    return { kind: 'post', postId };
  }

  if (status !== 'cancelled') {
    return {
      kind: 'reject',
      statusCode: 400,
      reason: 'order_not_cancelled',
      message: `Buyurtma bekor qilinmagan (holati: «${hqScanStatusLabel(order.status)}») — bu yerda faqat bekor qilingan buyurtma bosh ofisga qabul qilinadi`,
    };
  }

  const courierId =
    realId(order.holder_courier_id) || (holder ? '' : realId(order.courier_id));
  if (holder === 'COURIER' || (!holder && courierId)) {
    // Ega 2026-12-21: kuryer qo'lidagi bekor ham qabul qilinadi. Kuryer id'si
    // bo'lmasa (buzuq qator) — order-service qulf ostidagi tekshiruvi 409
    // beradi, hech narsa yozilmaydi.
    const courierBranchId =
      realId(order.holder_branch_id) || realId(order.branch_id);
    return {
      kind: 'courier',
      courierId: realId(order.holder_courier_id) || realId(order.courier_id),
      branchId:
        courierBranchId && courierBranchId !== hqId ? courierBranchId : null,
    };
  }

  const branchId = realId(order.holder_branch_id) || realId(order.branch_id);
  if (holder === 'HQ' || !branchId || (hqId && branchId === hqId)) {
    return { kind: 'already' };
  }

  if (!realId(order.post_id)) {
    return {
      kind: 'reject',
      statusCode: 400,
      reason: 'cancelled_before_pickup',
      message:
        'Buyurtma marketdan olinmasdan bekor qilingan — posilka filialga kelmagan, bosh ofis qabul qila olmaydi',
    };
  }

  return { kind: 'branch', branchId };
}

/** «Bekor · yo'lda» buyurtma pochtasi HQ'ga emas, filialga atalgan. */
export const IN_TRANSIT_TO_BRANCH_MESSAGE =
  "Buyurtma filialga ketayotgan qaytish pochtasida («Bekor · yo'lda») — filial qabul qilgach skanerlang";

/** Ikkinchi skan / shu orada boshqa xodim qabul qilgan. */
export const ALREADY_AT_HQ_MESSAGE =
  'Buyurtma allaqachon bosh ofisda qabul qilingan';
