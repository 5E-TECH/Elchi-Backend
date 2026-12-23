import { Order_status } from '@app/common';

/**
 * Order lifecycle state machine.
 *
 * Extracted from OrderServiceService (Audit: "order-service is a 10k-line god
 * object") so the transition rules are a single, pure, unit-testable source of
 * truth instead of being buried inside the service. Behaviour is identical to
 * the previous inline `isValidStatusTransition`.
 *
 * A `from` status maps to the set of statuses it may legally move to. A
 * same-status transition is always allowed (idempotent status writes).
 */
export const ORDER_STATUS_TRANSITIONS: Record<Order_status, Order_status[]> = {
  // Ega 2026-12-09: `created` — market tasdig'ini kutayotgan bot buyurtmasi.
  // Tasdiqsiz qabul yo'q (`created → received` yopildi): avval `new`.
  [Order_status.CREATED]: [Order_status.NEW, Order_status.CANCELLED],
  [Order_status.NEW]: [Order_status.RECEIVED, Order_status.CANCELLED],
  [Order_status.RECEIVED]: [
    Order_status.ON_THE_ROAD,
    Order_status.WAITING,
    Order_status.CANCELLED,
  ],
  [Order_status.ON_THE_ROAD]: [
    Order_status.WAITING,
    Order_status.WAITING_CUSTOMER,
    Order_status.CANCELLED,
  ],
  [Order_status.WAITING_CUSTOMER]: [
    Order_status.ON_THE_ROAD,
    Order_status.WAITING,
    Order_status.RETURNED_TO_MARKET,
    Order_status.CANCELLED,
  ],
  [Order_status.WAITING]: [
    Order_status.ON_THE_ROAD,
    Order_status.SOLD,
    Order_status.PARTLY_PAID,
    Order_status.PAID,
    Order_status.CANCELLED,
    Order_status.RETURNED_TO_MARKET,
    Order_status.CLOSED,
  ],
  // fix3b: SOLD → PARTLY_PAID — HQ marketga sotilgan buyurtma summasining
  // bir qismini to'laganda (finance `writeOrderPayment`, so'rovchisiz
  // `order.update_normalized`). Ilgari bu o'tish rad etilardi va finance
  // faqat `paid_amount` ni yozardi — holat SOLD da qolardi.
  [Order_status.SOLD]: [
    Order_status.PAID,
    Order_status.PARTLY_PAID,
    Order_status.WAITING,
    Order_status.CLOSED,
  ],
  [Order_status.PARTLY_PAID]: [
    Order_status.PAID,
    Order_status.WAITING,
    Order_status.CLOSED,
  ],
  [Order_status.PAID]: [Order_status.WAITING, Order_status.CLOSED],
  [Order_status.CANCELLED]: [
    Order_status.WAITING,
    Order_status.CANCELLED_SENT,
    Order_status.CLOSED,
    // F4 — bekor buyurtmani marketga topshirish ham RETURNED_TO_MARKET (ilgari
    // CLOSED edi; QR-siz yo'l RETURNED_TO_MARKET berardi -> ikki xil status).
    // Endi ikkala yo'l ham bir xil terminal holat.
    Order_status.RETURNED_TO_MARKET,
  ],
  [Order_status.RETURNED_TO_MARKET]: [],
  [Order_status.CANCELLED_SENT]: [Order_status.CANCELLED, Order_status.CLOSED],
  [Order_status.CLOSED]: [Order_status.WAITING],
};

/** True when `to` is a legal next status from `from` (same-status is allowed). */
export function isValidStatusTransition(
  from: Order_status,
  to: Order_status,
): boolean {
  if (from === to) return true;
  return ORDER_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Elchi Tezkor (BE-02 PR-B) — FAQAT hub (`delivery_mode = 'hub'`) buyurtmasi
 * o'ta oladigan qirralar. `new → received` — hub qabuli (HQ/filial skani,
 * hudud pochtasi): shahar (`city`) buyurtmasi unga O'TMAYDI — chaqiruvchi
 * (`order-lifecycle.service.ts` umumiy yangilash yo'li) 409
 * `CITY_ORDER_HUB_FLOW_FORBIDDEN` beradi.
 *
 * ⚠️ T-11 (shahar `new → waiting`, kuryer marketdan olib ketdi) bu jadvalga
 * ham, `ORDER_STATUS_TRANSITIONS` ga ham QO'SHILMAYDI: u keyingi PR'da
 * alohida `logistics.city.pickup` yo'li bilan keladi (`city_order` holati
 * 1:1). Bu yerda faqat hub qirrasi shaharga yopiladi.
 */
export const HUB_ONLY_STATUS_TRANSITIONS: Partial<
  Record<Order_status, Order_status[]>
> = {
  [Order_status.NEW]: [Order_status.RECEIVED],
};

/** `from → to` faqat hub buyurtmasiga ruxsat etilgan qirrami (same-status — yo'q). */
export function isHubOnlyStatusTransition(
  from: Order_status,
  to: Order_status,
): boolean {
  if (from === to) return false;
  return HUB_ONLY_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * y2RarzlT — FAQAT ROLLBACK (`POST /orders/rollback/:id`, `target_status:
 * cancelled | cancelled_sent`) uchun qo'shimcha o'tishlar.
 *
 * Rollback oynasi sotilgan / to'langan / qisman to'langan / yopilgan
 * buyurtma uchun «Kutilmoqda» va «Bekor qilish» ni taklif qiladi, rollback esa
 * CANCELLED ni `updateFull` orqali yozardi — umumiy mashinada bu qirralar yo'q,
 * shuning uchun «Bekor qilish» doim 400 «Invalid status transition: sold ->
 * cancelled» bilan qaytardi. Qirralar umumiy jadvalga QO'SHILMAYDI: oddiy
 * PATCH / sotuv / finance yo'llari sotilgan buyurtmani bekor qila olmaydi
 * (kassa oyoqlarini faqat rollback teskari yozadi).
 */
export const ORDER_ROLLBACK_EXTRA_TRANSITIONS: Partial<
  Record<Order_status, Order_status[]>
> = {
  [Order_status.SOLD]: [Order_status.CANCELLED],
  [Order_status.PAID]: [Order_status.CANCELLED],
  [Order_status.PARTLY_PAID]: [Order_status.CANCELLED],
  [Order_status.CLOSED]: [Order_status.CANCELLED],
};

/**
 * Rollback yo'lining tekshiruvi: umumiy mashina + rollbackka xos qirralar
 * (`ORDER_ROLLBACK_EXTRA_TRANSITIONS`). Faqat `rollbackOrderToWaiting` ishlatadi.
 */
export function isValidRollbackStatusTransition(
  from: Order_status,
  to: Order_status,
): boolean {
  if (isValidStatusTransition(from, to)) return true;
  return ORDER_ROLLBACK_EXTRA_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * T6-BE-3 — FAQAT superadmin marketga to'lovni QAYTARGANDA / summasini
 * tuzatganda (`order.payment_reversal.apply`, finance fon sinxroni):
 * to'langan buyurtmaning `paid_amount` i kamayadi va holati orqaga qaytadi.
 * Umumiy jadvalga QO'SHILMAYDI — oddiy PATCH / finance to'lov sinxroni
 * to'langan buyurtmani «to'lanmagan» qila olmasin.
 */
export const ORDER_PAYMENT_REVERSAL_EXTRA_TRANSITIONS: Partial<
  Record<Order_status, Order_status[]>
> = {
  [Order_status.PAID]: [Order_status.PARTLY_PAID, Order_status.SOLD],
  [Order_status.PARTLY_PAID]: [Order_status.SOLD],
};

/** To'lov qaytarilishi yo'lining tekshiruvi (umumiy mashina + yuqoridagi qirralar). */
export function isValidPaymentReversalStatusTransition(
  from: Order_status,
  to: Order_status,
): boolean {
  if (isValidStatusTransition(from, to)) return true;
  return ORDER_PAYMENT_REVERSAL_EXTRA_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * 2026-11-04 — FAQAT HQ «Qaytarish» tasdig'i, filial o'tkazmasi so'rovi
 * (logistics `approveReturnRequests`, `return_request_review.source:
 * 'branch_transfer'`): filialga kelmagan buyurtma HQ omboriga dispatch
 * oldidagi holatida (`received`, hudud NEW pochtasida) qaytadi — HQ uni
 * qayta jo'nata oladi (`dispatchPostToBranch` faqat `received` ni oladi).
 * Umumiy jadvalga QO'SHILMAYDI: oddiy PATCH yo'ldagi buyurtmani «qabul
 * qilingan» qila olmasin; ruxsat qulf ostidagi tekshiruv bilan birga.
 */
export const ORDER_TRANSFER_RETURN_EXTRA_TRANSITIONS: Partial<
  Record<Order_status, Order_status[]>
> = {
  [Order_status.ON_THE_ROAD]: [Order_status.RECEIVED],
};

/** Filial o'tkazmasi qaytarish tasdig'i yo'lining tekshiruvi (umumiy mashina + yuqoridagi qirra). */
export function isValidTransferReturnStatusTransition(
  from: Order_status,
  to: Order_status,
): boolean {
  if (isValidStatusTransition(from, to)) return true;
  return ORDER_TRANSFER_RETURN_EXTRA_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Hodisa 2026-12-12 (ega) — FAQAT HQ «Qaytarish» tasdig'i, KURYER so'rovi
 * (logistics `approveReturnRequests`, `return_request_review.source:
 * 'courier'`, yangi ushlovchi HQ): «kelmagan» buyurtma HQ omboriga dispatch
 * oldidagi holatida (`received`, xizmat viloyatining NEW pochtasida)
 * qaytadi — HQ uni pochta bilan qayta jo'natadi. Kuryer so'rovi 2026-12-04
 * dan `waiting` (eski qatorlar — `on the road`). Umumiy jadvalga
 * QO'SHILMAYDI: oddiy PATCH «Kutilmoqda» buyurtmani «qabul qilingan» qila
 * olmasin; ruxsat qulf ostidagi tekshiruv bilan birga.
 */
export const ORDER_COURIER_HQ_RETURN_EXTRA_TRANSITIONS: Partial<
  Record<Order_status, Order_status[]>
> = {
  [Order_status.ON_THE_ROAD]: [Order_status.RECEIVED],
  [Order_status.WAITING]: [Order_status.RECEIVED],
};

/** HQ kuryer qaytarish tasdig'i yo'lining tekshiruvi (umumiy mashina + yuqoridagi qirralar). */
export function isValidCourierHqReturnStatusTransition(
  from: Order_status,
  to: Order_status,
): boolean {
  if (isValidStatusTransition(from, to)) return true;
  return ORDER_COURIER_HQ_RETURN_EXTRA_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * The status a brand-new order is recorded under on the tracking timeline: NEW
 * is normalised to CREATED so the timeline starts from a stable initial state.
 */
export function mapInitialStatusForTracking(
  status: Order_status,
): Order_status {
  return status === Order_status.NEW ? Order_status.CREATED : status;
}
