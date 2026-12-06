/**
 * «TASHQI YETKAZUVCHI, 2-XIL» — order-service → integration-service hodisalari
 * (outbox, `emit` / fire-and-forget; 2026-12-03).
 *
 *  - `CARRIER_DISPATCH_COURIER_CHANGED_EVENT` — buyurtmaning `courier_id`
 *    o'zgardi (`OrderLifecycleService.updateFull` / `create`, o'sha
 *    tranzaksiyada). Kuryer 2-xil ulanishga bog'langan bo'lsa integration-
 *    service posilkani kompaniya API'siga jo'natish navbatiga qo'yadi; eski
 *    kuryer bog'langan bo'lsa — kompaniyaga bekor so'rovi.
 *  - `CARRIER_DISPATCH_ORDER_STATUS_EVENT` — buyurtma bekor / yopiq holatga
 *    o'tdi (`OrderCustodyService.createTrackingEvent`). Posilka 2-xil
 *    kompaniyada ochiq bo'lsa — bekor so'rovi.
 *
 * Ikkalasi ham faqat NAVBATGA yozadi — tarmoq chaqiruvi integration-service
 * ishchisida (`processDispatchQueue`).
 */
export const CARRIER_DISPATCH_COURIER_CHANGED_EVENT =
  'integration.dispatch.courier_changed';
export const CARRIER_DISPATCH_ORDER_STATUS_EVENT =
  'integration.dispatch.order_status';

/** Shu holatga o'tish — 2-xil kompaniyaga bekor so'rovi (agar posilka ochiq bo'lsa). */
export const CARRIER_DISPATCH_CANCEL_STATUSES: readonly string[] =
  Object.freeze([
    'cancelled',
    'cancelled (sent)',
    'closed',
    'returned_to_market',
  ]);

export type CarrierCourierChangedEvent = {
  order_id: string;
  courier_id: string | null;
  previous_courier_id: string | null;
  status: string | null;
};

export type CarrierOrderStatusEvent = {
  order_id: string;
  from_status: string | null;
  to_status: string;
};
