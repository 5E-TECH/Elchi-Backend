import { deterministicUuid, findNotificationType } from '@app/common';
import { orderDetailLink, orderNumberOf } from './order-notification.service';

/**
 * Ega 2026-12-18 (qaytarish/topshirish 3-bosqich): menejer kuryer QO'LIDAGI
 * buyurtmani kuryer nomidan sotdi (LC-04, `sellOrder` → `onBehalfCourierId`).
 * Naqd kuryer kassasiga yoziladi — kuryer buni bilishi shart: ilova ichi +
 * realtime + SHAXSIY Telegram (`users.telegram_id`; guruh nishoni berilmaydi
 * — notification-service DM qiladi, matni `title` + `body`).
 *
 *  - yakka sotuv — buyurtma boshiga bitta xabar (sotuv tranzaksiyasida outbox);
 *  - «Tezkor amal» (`POST /orders/bulk/sell`) — kuryer bo'yicha BITTA
 *    jamlangan xabar (gateway yakunda so'raydi), 20 ta DM emas.
 *
 * Summa — kuryer qo'lidagi NAQD (`sale_collectible_amount` = narx − onlayn
 * to'langani): kuryer kassasi aynan shu summa bilan hisoblanadi.
 *
 * PII yo'q: faqat buyurtma raqami, summa va menejer ismi.
 */
export const ORDER_SOLD_FOR_COURIER_TYPE = 'order.sold_for_courier';

/** Matnda eng ko'pi shuncha buyurtma raqami (qolgani «+N»). */
const MAX_NUMBERS = 30;

/** Kuryerning buyurtmalar ro'yxati (jamlangan xabar havolasi). */
export const SOLD_FOR_COURIER_LIST_LINK = '/orders';

export interface SoldForCourierNoticeInput {
  courier_id: string;
  manager_id: string;
  manager_name?: string | null;
  /** `amount` — buyurtmaning naqd summasi (`sale_collectible_amount`). */
  orders: ReadonlyArray<{ id: string; amount: unknown }>;
  /**
   * Barqaror kalit (`client_request_id`): yakka sotuvda — buyurtma + sotuv
   * epoch'i, «Tezkor amal» da — yakunlash kaliti + buyurtmalar. Outbox yoki
   * gateway qayta yuborsa ikkinchi xabar ketmaydi.
   */
  dedupe_key: string;
}

export interface SoldForCourierPayload {
  type: typeof ORDER_SOLD_FOR_COURIER_TYPE;
  category: string;
  priority: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  link: string;
  recipient_ids: string[];
  channels: string[];
  client_request_id: string;
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^\d+$/.test(value) && value !== '0';

const money = (value: number) =>
  `${Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;

const amountOf = (value: unknown) => {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? amount : 0;
};

const numberOf = (id: string) => orderNumberOf(id) || `#${id}`;

/** «EL-100001, EL-100002 (+3)» */
function numbersLine(ids: string[]): string {
  const shown = ids.slice(0, MAX_NUMBERS).map(numberOf).join(', ');
  return ids.length > MAX_NUMBERS
    ? `${shown} (+${ids.length - MAX_NUMBERS})`
    : shown;
}

/** `notification.dispatch` payload'i; kuryer / buyurtma yo'q — `null`. */
export function buildSoldForCourierPayload(
  input: SoldForCourierNoticeInput,
): SoldForCourierPayload | null {
  const entry = findNotificationType(ORDER_SOLD_FOR_COURIER_TYPE);
  const courierId = String(input.courier_id ?? '').trim();
  const byId = new Map<string, number>();
  for (const order of input.orders ?? []) {
    const id = String(order?.id ?? '').trim();
    if (isId(id) && !byId.has(id)) byId.set(id, amountOf(order.amount));
  }
  if (!entry || !isId(courierId) || !byId.size) return null;
  const ids = [...byId.keys()].sort((a, b) => Number(a) - Number(b));
  const total = [...byId.values()].reduce((sum, value) => sum + value, 0);
  const manager = String(input.manager_name ?? '').trim();
  const who = manager ? `Menejer ${manager}` : 'Menejer';
  const single = ids.length === 1;
  const title = single
    ? '💵 Buyurtma siz nomingizdan sotildi'
    : `💵 ${ids.length} ta buyurtma siz nomingizdan sotildi`;
  const cashLine =
    total > 0
      ? `Naqd${single ? '' : ' jami'}: ${money(total)} — kassangiz orqali hisoblandi, topshirishingiz kerak.`
      : "Naqd pul yo'q (mijoz onlayn to'lagan).";
  const body = [
    single
      ? `${who} ${numberOf(ids[0])} buyurtmani sizning nomingizdan sotdi.`
      : `${who} ${ids.length} ta buyurtmani sizning nomingizdan sotdi.`,
    cashLine,
    ...(single ? [] : [`Buyurtmalar: ${numbersLine(ids)}`]),
    "Xato bo'lsa, menejerga murojaat qiling.",
  ].join('\n');
  return {
    type: ORDER_SOLD_FOR_COURIER_TYPE,
    category: entry.category,
    priority: entry.priority,
    title,
    body,
    data: {
      audience: 'courier',
      courier_id: courierId,
      manager_id: isId(String(input.manager_id ?? ''))
        ? String(input.manager_id)
        : null,
      count: ids.length,
      order_ids: ids,
      order_numbers: ids.map((id) => orderNumberOf(id)),
      total,
      telegram_cabinet_link: true,
    },
    link: single ? orderDetailLink(ids[0]) : SOLD_FOR_COURIER_LIST_LINK,
    recipient_ids: [courierId],
    channels: [...entry.default_channels],
    client_request_id: deterministicUuid(
      `sold-for-courier:${courierId}:${input.dedupe_key}:${ids.join(',')}`,
    ),
  };
}
