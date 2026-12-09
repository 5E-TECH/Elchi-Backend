/**
 * T1 K1 (s6xY4f5C) — hamkor sotuvchisi ↔ MAVJUD Elchi marketi bog'lanishi
 * (`POST /admin/partners/:id/markets`). Xato javobidagi mashina kodlari
 * (`PUBLIC_ERROR_CODES` ga ham qo'shilgan) — 409.
 */
export const PARTNER_MARKET_ERROR_CODES = {
  /** Shu hamkorda bu `external_seller_id` allaqachon faol bog'langan. */
  SELLER_TAKEN: 'PARTNER_SELLER_TAKEN',
  /** Market boshqa hamkorning faol sotuvchisiga bog'langan. */
  MARKET_TAKEN: 'PARTNER_MARKET_TAKEN',
  /**
   * «Yangi market yaratish» rejimi: bu sotuvchi ilgari bog'langan, keyin
   * bog'lanishi yopilgan. Yangi market ochilmaydi (deterministik username
   * eski marketniki) — `elchi_market_id` (eski market) bilan «Mavjud
   * marketga» rejimida qayta bog'lanadi.
   */
  SELLER_DETACHED: 'PARTNER_SELLER_DETACHED',
} as const;

/**
 * qaytish-2 (Rizo qop auditi, 2026-12-09) — `POST /partner/shipments/:id/cancel`
 * ning mashina kodlari (409). Ilgari qabul qilingan / yo'ldagi posilkada
 * hamkor `order.cancel` ning ichki 400 «not in waiting status» matnini olardi
 * va nima qilishni bilmasdi. `status` — posilkaning joriy Elchi holati.
 */
export const PARTNER_SHIPMENT_CANCEL_ERROR_CODES = {
  /** Yetkazilgan (sold / paid / partly_paid) — bekor qilinmaydi. */
  DELIVERED: 'SHIPMENT_DELIVERED',
  /**
   * Elchi qabul qilgan va hozir hamkor bekor qila olmaydigan holatda
   * (received, on the road, waiting_customer, closed). Hamkor Elchi operatori
   * bilan bog'lanadi; posilka yetkazilmasa odatdagi qaytish zanjiri bilan
   * qaytadi.
   */
  NOT_CANCELLABLE: 'SHIPMENT_NOT_CANCELLABLE',
} as const;
