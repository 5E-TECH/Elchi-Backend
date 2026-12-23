import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import {
  CONTACT_PATTERNS,
  Group_type,
  NotificationChannel,
  Order_status,
  resolveOrderDisplayStatus,
  OutboxService,
  escapeTelegramHtml,
  findNotificationType,
  formatContactPhone,
  isRetryableRmqError,
  normalizeUzPhone,
  renderNotificationGroupKey,
  rmqSend,
  formatOrderNumber,
  isHubOrder,
} from '@app/common';
import type { MyContacts } from '@app/common';
import { Order } from '../entities/order.entity';
import { CANCEL_REASON_UZ } from '../domain/cancel-reason';
import {
  buildSoldForCourierPayload,
  type SoldForCourierNoticeInput,
  type SoldForCourierPayload,
} from './sold-for-courier-notice';

/**
 * HODISA → BILDIRISHNOMA (OA16fdSq / ePpLHPX2) — order-service pilot.
 *
 * QAYERDAN CHAQIRILADI. Buyurtma holatining HAR bir o'zgarishi
 * `OrderCustodyService.createTrackingEvent` orqali kuzatuv qatorini yozadi
 * (lifecycle, transfer-batch, `updateFull` — hammasi). Bildirishnoma ham
 * aynan shu yagona nuqtadan, kuzatuv qatori bilan BITTA tranzaksiyada
 * (`repository.manager`) outbox'ga yoziladi. Kuryerga biriktirish
 * (`order.assigned_to_courier`) — `OrderLifecycleService.updateFull` /
 * `create` dan, `courier_id` o'zgargan tranzaksiyaning o'zida.
 *
 * ⚠️ FAQAT OUTBOX. To'g'ridan-to'g'ri `rmqSend('notification.dispatch')`
 * TAQIQ: biznes tranzaksiyasi rollback bo'lsa ham xabar ketib qolardi
 * ("buyurtmangiz sotildi" — aslida sotilmagan), sinxron chaqiruv esa
 * "Sotildi" tugmasini bildirishnomani kutishga majburlardi.
 *
 * ⚠️ FAIL-OPEN. notification-service ishlamasa buyurtma holati baribir
 * o'zgaradi: tranzaksiyada faqat `outbox_events` ga INSERT, yetkazishni
 * OutboxPublisher keyin (qayta urinish bilan) qiladi. Payload qurishdagi
 * kutilmagan xato ham biznes amalini yiqitmaydi (faqat WARN).
 *
 * ⚠️ TRANZAKSIYA ICHIDAGI RPC (TC11). Nishon (viloyat logisti) va Telegram
 * matni (mijoz, kuryer, mahsulot nomlari) boshqa servislardan olinadi —
 * bu chaqiruvlar DB tranzaksiyasi OCHIQ turganda bajariladi, shuning uchun:
 *   • region → logist xaritasi KESHDA (TTL 5 daq, eskirgani darhol
 *     qaytariladi, yangilash fonda — "Sotildi" uni kutmaydi);
 *   • har RPC — qisqa timeout (`NOTIFY_LOOKUP_TIMEOUT_MS`), qayta urinishsiz;
 *   • xato/timeout → o'sha servis `NOTIFY_LOOKUP_BACKOFF_MS` davomida
 *     so'ralmaydi (har hodisa timeout kutib turmasin) va bildirishnoma
 *     logistsiz / to'liq bo'lmagan matn bilan ketadi (fail-open);
 *   • mijoz/kuryer/mahsulot/market mas'uli faqat Telegram kanali bo'lgan
 *     turlar uchun so'raladi (hozir `order.cancelled`, `order.sold_cheaper`)
 *     — oddiy sotuvda umuman so'ralmaydi.
 *
 * (txZJQiCe) Market guruhiga kuryer TELEFONI chiqmaydi — «📞 Elchi
 * mas'ulingiz» (market mas'uli → sukut → zaxira, `identity.contacts.for_user`).
 *
 * PII: in_app `body` — faqat buyurtma raqami + holat (telefon/manzil YO'Q).
 * Mijoz ismi/telefoni, manzil va izoh faqat market Telegram guruhiga
 * ketadigan `telegram.text` da va HTML-escape qilingan (Elchi
 * `parse_mode: HTML`, BeePost Markdown edi).
 *
 * HAVOLA: `link` = `/orders/edit/{id}` (`orderDetailLink`) — frontendda
 * «Buyurtma tafsiloti» aynan shu marshrutda. Qo'ng'iroqcha, «Bildirishnomalar
 * qutisi» va push (sw.js `notificationclick`) ham shu `link` ni ochadi.
 */

export const NOTIFICATION_OUTBOX_TARGET = 'NOTIFICATION';
export const NOTIFICATION_DISPATCH_PATTERN = 'notification.dispatch';

/**
 * (h9newLsd #5 / ysBqD9Nx #4) Holat o'zgarishi → notification-service
 * Telegram kartalarini tahrirlaydi (outbox, fire-and-forget).
 */
export const TELEGRAM_ORDER_STATUS_PATTERN =
  'notification.telegram.order_status';

/** (ysBqD9Nx #3) Guruh kartasi ma'lumoti (order-service karta RPC javobi — controller). */
export interface OrderTelegramCard {
  id: string;
  order_number: string;
  market_id: string | null;
  status: Order_status;
  /** Ega 2026-12-16: «Omborga qaytdi» — `returned_to_warehouse`. */
  display_status: string;
  total_price: number;
  district_name: string | null;
  operator: string | null;
  show_customer_pii: boolean;
  customer_name: string | null;
  customer_phone: string | null;
}

/**
 * (ysBqD9Nx #3) Guruh uchun niqoblangan telefon: `+998 90 *** ** 12`.
 * O'zbek formatidan tashqari raqam — faqat oxirgi 2 raqam.
 */
export function maskPhoneForGroup(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '***';
  const tail = digits.slice(-2);
  if (digits.length === 12 && digits.startsWith('998')) {
    return `+998 ${digits.slice(3, 5)} *** ** ${tail}`;
  }
  return `*** ** ${tail}`;
}

/** (TC11) Boyitish RPC'si (logist, mijoz, kuryer, mahsulot) uchun muddat. */
export const NOTIFY_LOOKUP_TIMEOUT_MS = 800;
/** (TC11) Xato/timeout'dan keyin o'sha servis shuncha vaqt so'ralmaydi. */
export const NOTIFY_LOOKUP_BACKOFF_MS = 30_000;
/** (TC11) `regions.logist_id` xaritasi keshining yashash muddati. */
export const REGION_DIRECTORY_TTL_MS = 5 * 60_000;
/**
 * (txZJQiCe) Market «Elchi mas'ulingiz» raqamlari keshi (market bo'yicha).
 * Karta: mas'ul almashtirilgandan keyin yangi raqam ≤ 60 s ichida chiqadi.
 */
export const MARKET_CONTACTS_TTL_MS = 30_000;
/** Kesh hajmi chegarasi — eng eski yozuv tashlanadi. */
const MARKET_CONTACTS_CACHE_MAX = 1000;
/** Matndagi «Elchi mas'ulingiz» qatorlari chegarasi (rezolver ≤ 2 beradi). */
const TELEGRAM_MAX_CONTACT_LINES = 3;

/** Telegram xabari chegarasi (API 4096; DTO ham 4096). */
const TELEGRAM_TEXT_LIMIT = 4000;
const TELEGRAM_MAX_ITEMS = 20;

/** Pilot hodisalar — kalitlar `NOTIFICATION_TYPES` katalogida. */
export const ORDER_PILOT_NOTIFICATION_TYPES = [
  'order.created',
  'order.accepted',
  'order.on_way',
  'order.sold',
  // (ega 2026-11-07) Narx tushirib qisman sotuv — `order.sold` O'RNIGA
  // (`refineOrderNotificationType`), market Telegram guruhiga ham ketadi.
  'order.sold_cheaper',
  'order.cancelled',
  'order.returned',
  'order.not_accepted',
] as const;

export type OrderNotificationType =
  (typeof ORDER_PILOT_NOTIFICATION_TYPES)[number];

/** (ePpLHPX2) Kuryerga biriktirish — katalogdagi kalit aynan shu. */
export const ORDER_COURIER_ASSIGNED_TYPE = 'order.assigned_to_courier';

const SOLD_STATES: readonly Order_status[] = [
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
];

/**
 * Kuzatuv o'tishi → bildirishnoma turi. `null` — bildirishnoma yo'q (izoh,
 * rollback, ichki holatlar: WAITING, CANCELLED_SENT, CLOSED, …).
 */
export function resolveOrderNotificationType(
  from: Order_status | null | undefined,
  to: Order_status,
): OrderNotificationType | null {
  if (from === to) return null;
  if (!from) {
    return to === Order_status.CREATED || to === Order_status.NEW
      ? 'order.created'
      : null;
  }
  switch (to) {
    case Order_status.RECEIVED:
      return 'order.accepted';
    case Order_status.ON_THE_ROAD:
      return 'order.on_way';
    case Order_status.WAITING_CUSTOMER:
      // Kuryer yetkaza olmadi / mijoz qabul qilmadi (couldNotDeliverOrder).
      return from === Order_status.ON_THE_ROAD ? 'order.not_accepted' : null;
    case Order_status.SOLD:
    case Order_status.PAID:
    case Order_status.PARTLY_PAID:
      // SOLD → PAID (marketga to'lov) — sotuv EMAS, moliya hodisasi.
      return SOLD_STATES.includes(from) ? null : 'order.sold';
    case Order_status.CANCELLED:
      // CANCELLED_SENT → CANCELLED — qaytgan pochta qabul qilindi, yangi
      // bekor qilish emas.
      return from === Order_status.CANCELLED_SENT ? null : 'order.cancelled';
    case Order_status.RETURNED_TO_MARKET:
      return 'order.returned';
    default:
      return null;
  }
}

/**
 * Narx tushirib sotuvdan OLDINGI summa (`partly_sell_original_total_price`)
 * — yo'q / yaroqsiz bo'lsa `null`.
 */
export function originalTotalPriceOf(
  order: Partial<Pick<Order, 'partly_sell_original_total_price'>>,
): number | null {
  const raw = order.partly_sell_original_total_price;
  if (raw === null || typeof raw === 'undefined') return null;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : null;
}

/**
 * (ega 2026-11-07, BeePost'dagidek) Kuryer/menejer mahsulot sonini
 * kamaytirmasdan faqat narxni tushirib sotdi — `order.sold` o'rniga
 * `order.sold_cheaper` («Buyurtma arzonroq sotildi», market Telegram
 * guruhiga eski → yangi narx bilan). Belgi — `partly_sell_original_total_price`
 * (faqat shu sotuvda yoziladi, rollback tozalaydi). Ikkala xabar EMAS —
 * bittasi almashtiriladi. Boshqa turlar o'zgarmaydi.
 */
export function refineOrderNotificationType(
  type: OrderNotificationType,
  order: Partial<Pick<Order, 'partly_sell_original_total_price'>>,
): OrderNotificationType {
  return type === 'order.sold' && originalTotalPriceOf(order) !== null
    ? 'order.sold_cheaper'
    : type;
}

/**
 * (OA16fdSq) Bildirishnoma `link` i — frontend «Buyurtma tafsiloti» sahifasi
 * (`routes.tsx`: `orders` → `edit/:orderId`). Avval `/orders/{id}` edi — bunday
 * marshrut yo'q, bosilganda 404 «ROUTE TOPILMADI» chiqardi (2026-10-09 prod
 * testi). Push ham shu qiymatni oladi (`PushDeliveryService.toPayload`).
 */
export function orderDetailLink(orderId: string | number): string {
  return `/orders/edit/${encodeURIComponent(String(orderId))}`;
}

/** Mijozga ko'rinadigan raqam: "EL-" + (id + 100000) (formatOrderNumber bilan bir xil). */
export function orderNumberOf(id: string | number | null | undefined) {
  return formatOrderNumber(id) ?? '';
}

const TEXT: Record<OrderNotificationType, { title: string; status: string }> = {
  'order.created': { title: 'Yangi buyurtma', status: 'yaratildi' },
  'order.accepted': {
    title: 'Buyurtma qabul qilindi',
    status: 'omborga qabul qilindi',
  },
  'order.on_way': { title: "Buyurtma yo'lda", status: "yo'lga chiqdi" },
  'order.sold': { title: 'Buyurtma sotildi', status: 'sotildi' },
  'order.sold_cheaper': {
    title: 'Buyurtma arzonroq sotildi',
    status: 'arzonroq sotildi',
  },
  'order.cancelled': {
    title: 'Buyurtma bekor qilindi',
    status: 'bekor qilindi',
  },
  'order.returned': {
    title: 'Buyurtma qaytarildi',
    status: 'marketga qaytarildi',
  },
  'order.not_accepted': {
    title: 'Buyurtma yetkazilmadi',
    status: "mijozga yetkazib bo'lmadi",
  },
};

/** BeePost sarlavhasidagi belgi (`*❌ Buyurtma bekor qilindi!*`) — HTML'da ham shu. */
const ICON: Record<OrderNotificationType, string> = {
  'order.created': '🆕',
  'order.accepted': '📥',
  'order.on_way': '🚚',
  'order.sold': '✅',
  'order.sold_cheaper': '⚠️',
  'order.cancelled': '❌',
  'order.returned': '↩️',
  'order.not_accepted': '⚠️',
};

/** Telegram matnida «↩️ Sabab» ko'rsatiladigan turlar. */
const REASON_TYPES: ReadonlySet<OrderNotificationType> = new Set([
  'order.cancelled',
  'order.returned',
  'order.not_accepted',
]);

// `return_reason` (CancelReason) yorliqlari — `domain/cancel-reason.ts`
// (sabablar statistikasi bilan AYNI manba); noma'lum qiymat o'zicha (escape bilan).

const formatMoney = (value: unknown) => {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount)
    ? `${Math.round(amount)
        .toString()
        .replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`
    : '';
};

/** Toshkent vaqti (UTC+5, yozgi vaqt yo'q): `09.10.2026 14:05`. ICU'ga bog'liq emas. */
export function formatTashkentDateTime(value: unknown): string {
  const date =
    value instanceof Date
      ? value
      : typeof value === 'string' || typeof value === 'number'
        ? new Date(value)
        : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() + 5 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${pad(local.getUTCDate())}.${pad(local.getUTCMonth() + 1)}.` +
    `${local.getUTCFullYear()} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`
  );
}

/**
 * Xom qiymatni ESCAPE'DAN OLDIN qisqartiradi — escape'dan keyin kesilsa
 * `&amp;` yarmida uzilib Telegram "can't parse entities" bilan rad etardi.
 * Emoji (UTF-16 surrogate juftligi) yarmida ham kesilmaydi: yolg'iz surrogate
 * yaroqsiz UTF-8 bo'lib, Telegram xabarni rad etishi mumkin (OA16fdSq TC9).
 */
const clip = (value: unknown, max: number): string => {
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const head = clean.slice(0, max - 1);
  return `${/[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head}…`;
};

/** HTML-escape qilingan qiymat yoki `-` (BeePost: `${... || '-'}`). */
const field = (value: unknown, max = 200) => {
  const text = clip(value, max);
  return text ? escapeTelegramHtml(text) : '-';
};

/** Telegram matni uchun boyitilgan ma'lumot (boshqa servislardan, fail-open). */
export interface OrderTelegramDetails {
  customer?: { name?: string | null; phone_number?: string | null } | null;
  /**
   * (txZJQiCe) Faqat ism — kuryer telefoni market guruhiga HECH QACHON
   * chiqmaydi (QPq2C1co 2-qaror: market ↔ kuryer aloqasi uzilgan).
   */
  courier?: { name?: string | null } | null;
  /**
   * (txZJQiCe) «📞 Elchi mas'ulingiz» qatorlari — `GET /users/me/contacts`
   * bilan AYNI rezolver (`identity.contacts.for_user`, market user_id):
   * biriktirilgan mas'ul → sukut mas'ul → zaxira raqamlar. Bo'sh — qator yo'q.
   */
  responsible_contacts?: ReadonlyArray<{
    name?: string | null;
    phone: string;
  }> | null;
  region_name?: string | null;
  district_name?: string | null;
  items?: Array<{ name: string; quantity: number }>;
  /**
   * (BOT-2 #1) Market `tg_group_show_customer_pii` — guruh kartasidagidek.
   * `false` → ism yo'q, telefon niqoblangan, manzil faqat tuman. Berilmasa
   * (`undefined`) — to'liq ko'rinish (eski chaqiruvchilar).
   */
  show_customer_pii?: boolean;
}

type TelegramOrder = Pick<
  Order,
  'id' | 'total_price' | 'address' | 'comment' | 'return_reason'
> &
  Partial<
    Pick<Order, 'operator' | 'createdAt' | 'partly_sell_original_total_price'>
  >;

/**
 * Market Telegram guruhi uchun HTML matn — BeePost bekor qilish xabari
 * mazmuni (order.service.ts: mijoz ismi, telefoni, manzili, mahsulotlar,
 * narx, yaratilgan vaqt, kuryer, operator, izoh). BeePost `*qalin*`
 * (Markdown) → `<b>qalin</b>` (HTML). HAR foydalanuvchi qiymati
 * `escapeTelegramHtml` dan o'tadi; satrlar butunligicha qo'shiladi (teg yoki
 * entity yarmida kesilmaydi).
 */
export function buildOrderTelegramText(
  type: OrderNotificationType,
  order: TelegramOrder,
  details: OrderTelegramDetails = {},
): string {
  // (BOT-2 #1) Market sozlamasi o'chiq — guruh kartasi bilan bir xil
  // qoida: ism yo'q, telefon niqoblangan, manzil faqat tuman.
  const showPii = details.show_customer_pii !== false;
  const rawPhone = clip(details.customer?.phone_number, 40);
  const phone = rawPhone && !showPii ? maskPhoneForGroup(rawPhone) : rawPhone;
  const lines: string[] = [
    `${ICON[type]} <b>${escapeTelegramHtml(TEXT[type].title)}</b>`,
    `Buyurtma: <b>#${escapeTelegramHtml(orderNumberOf(order.id))}</b>`,
    '',
    ...(showPii
      ? [`👤 <b>Mijoz:</b> ${field(details.customer?.name, 120)}`]
      : []),
    `📞 <b>Telefon:</b> ${field(phone, 40)}`,
  ];
  const place = (
    showPii
      ? [details.region_name, details.district_name, order.address]
      : [details.district_name]
  )
    .map((part) => clip(part, 300))
    .filter(Boolean)
    .join(', ');
  lines.push(`📍 <b>Manzil:</b> ${field(place, 400)}`);

  const items = (details.items ?? []).filter(
    (item) => clip(item?.name, 120) && Number(item?.quantity) > 0,
  );
  if (items.length) {
    lines.push('', '📦 <b>Mahsulotlar:</b>');
    items.slice(0, TELEGRAM_MAX_ITEMS).forEach((item, index) => {
      lines.push(
        `   ${index + 1}. ${field(item.name, 120)} — ${Math.trunc(Number(item.quantity))} dona`,
      );
    });
    if (items.length > TELEGRAM_MAX_ITEMS) {
      lines.push(`   … yana ${items.length - TELEGRAM_MAX_ITEMS} ta`);
    }
  }

  lines.push('');
  const money = formatMoney(order.total_price);
  const originalTotal =
    type === 'order.sold_cheaper' ? originalTotalPriceOf(order) : null;
  if (originalTotal !== null) {
    // (ega 2026-11-07) Eski → yangi narx: market kuryer bilan kelishganini
    // guruhda ko'radi.
    const cut = Math.max(0, originalTotal - Number(order.total_price ?? 0));
    lines.push(
      `💰 <b>Asl narxi:</b> ${field(formatMoney(originalTotal), 40)}`,
      `💵 <b>Sotilgan narxi:</b> ${field(money, 40)}`,
      `📉 <b>Farqi:</b> ${field(`−${formatMoney(cut)}`, 40)}`,
    );
  } else {
    lines.push(`💰 <b>Narxi:</b> ${field(money, 40)}`);
  }
  const createdAt = formatTashkentDateTime(order.createdAt);
  if (createdAt) {
    lines.push(`🕒 <b>Yaratilgan vaqti:</b> ${escapeTelegramHtml(createdAt)}`);
  }

  // (txZJQiCe) «Kuryer bilan aloqa» o'rniga marketning Elchi mas'uli: har
  // raqam alohida qatorda; raqam yo'q — qator ham yo'q (kuryer raqami emas).
  const contactLines = (details.responsible_contacts ?? [])
    .map((contact) => ({
      name: clip(contact?.name, 120),
      phone: clip(formatContactPhone(contact?.phone), 40),
    }))
    .filter((contact) => contact.phone)
    .slice(0, TELEGRAM_MAX_CONTACT_LINES)
    .map(
      (contact) =>
        `📞 <b>Elchi mas'ulingiz:</b> ${
          contact.name ? `${escapeTelegramHtml(contact.name)} — ` : ''
        }${escapeTelegramHtml(contact.phone)}`,
    );
  lines.push(
    '',
    `🚚 <b>Kuryer:</b> ${field(details.courier?.name, 120)}`,
    ...contactLines,
    `👨‍💼 <b>Operator:</b> ${field(order.operator, 120)}`,
    '',
  );
  // Sabab faqat bekor/qaytarish/yetkazilmadi xabarlarida: `return_reason`
  // tozalanmaydi — avval qaytarish boshlangan buyurtma keyin arzonroq
  // sotilsa, «Sabab: Mijoz rad etdi» market guruhini chalg'itardi.
  if (order.return_reason && REASON_TYPES.has(type)) {
    const reason =
      CANCEL_REASON_UZ[String(order.return_reason)] ?? order.return_reason;
    lines.push(`↩️ <b>Sabab:</b> ${field(reason, 200)}`);
  }
  // (BOT-2) Izohga operatorlar ikkinchi telefon, mo'ljal, oluvchi ismini
  // yozadi — sozlama o'chiq bo'lsa PII sifatida chiqarilmaydi (guruh
  // kartasi ham izohni ko'rsatmaydi).
  if (showPii) {
    lines.push(`📝 <b>Izoh:</b> ${field(order.comment, 800)}`);
  }

  // Chegaradan oshsa — butun satrlar bo'yicha kesiladi (teg/entity buzilmaydi).
  let text = '';
  for (const line of lines) {
    const next = text ? `${text}\n${line}` : line;
    if (next.length > TELEGRAM_TEXT_LIMIT - 2) {
      text = `${text}\n…`;
      break;
    }
    text = next;
  }
  return text;
}

/** (txZJQiCe) Market guruhidagi «Elchi mas'ulingiz» qatori uchun aloqa. */
export interface MarketTelegramContact {
  name: string | null;
  phone: string;
}

const phoneKey = (phone: unknown): string => {
  const text =
    typeof phone === 'string' || typeof phone === 'number'
      ? String(phone).trim()
      : '';
  return normalizeUzPhone(text) ?? text;
};

/**
 * (txZJQiCe) `identity.contacts.for_user` (market user_id) javobidan
 * «Elchi mas'ulingiz» ro'yxati — `GET /users/me/contacts` bilan bir xil
 * tartib (biriktirilgan → sukut → zaxira; buni identity hal qiladi). Faqat
 * `kind: 'market_responsible'`; telefonsiz va takror raqam tashlanadi.
 * Yaroqsiz / boshqa turdagi javob — `[]` (qator chiqmaydi).
 */
export function marketContactsFromResponse(
  response: unknown,
): MarketTelegramContact[] {
  const data = (response as { data?: Partial<MyContacts> | null } | null)?.data;
  if (
    !data ||
    data.kind !== 'market_responsible' ||
    !Array.isArray(data.contacts)
  ) {
    return [];
  }
  const seen = new Set<string>();
  const result: MarketTelegramContact[] = [];
  for (const contact of data.contacts) {
    const phone =
      typeof contact?.phone === 'string' ? contact.phone.trim() : '';
    const key = phoneKey(phone);
    if (!phone || seen.has(key)) continue;
    seen.add(key);
    const name = typeof contact.name === 'string' ? contact.name.trim() : '';
    result.push({ name: name || null, phone });
  }
  return result.slice(0, TELEGRAM_MAX_CONTACT_LINES);
}

/**
 * (txZJQiCe) Kuryer telefoni market guruhiga hech qanday holatda chiqmaydi —
 * zaxira raqam sifatida xato kiritilgan bo'lsa ham shu yerda tashlanadi.
 */
export function withoutPhones(
  contacts: readonly MarketTelegramContact[],
  phones: ReadonlyArray<string | null | undefined>,
): MarketTelegramContact[] {
  const banned = new Set(phones.map(phoneKey).filter(Boolean));
  return contacts.filter((contact) => !banned.has(phoneKey(contact.phone)));
}

export interface OrderNotificationPayload {
  type: OrderNotificationType | typeof ORDER_COURIER_ASSIGNED_TYPE;
  category: string;
  priority: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  link: string;
  recipient_ids: string[];
  group_key?: string;
  channels: string[];
  telegram?: { market_id: string; group_type: Group_type; text: string };
}

/** Holat bildirishnomasi uchun tashqi kontekst (hammasi ixtiyoriy, fail-open). */
export interface OrderNotificationContext {
  /** Buyurtma viloyatining logisti (`regions.logist_id`). */
  logist_id?: string | null;
  /** Telegram matni uchun boyitish (faqat Telegram kanali bo'lgan turlarda). */
  telegram?: OrderTelegramDetails;
}

const isId = (value: unknown): value is string | number =>
  (typeof value === 'string' || typeof value === 'number') &&
  /^\d+$/.test(String(value)) &&
  String(value) !== '0';

const idOrNull = (value: unknown): string | null =>
  isId(value) ? String(value) : null;

/** Tur katalogda Telegram kanali bilan VA marketi bor — market guruhiga ketadi. */
export function orderTypeWantsTelegram(
  type: string,
  order: Pick<Order, 'market_id'>,
): boolean {
  const entry = findNotificationType(type);
  return Boolean(
    entry?.default_channels.includes(NotificationChannel.TELEGRAM) &&
    isId(order.market_id),
  );
}

/**
 * `notification.dispatch` payload'i. Nishon: buyurtma marketining useri
 * (`market_id`) + buyurtmani yaratgan operator (`operator_id`, bo'lsa) +
 * buyurtma viloyatining logisti (`context.logist_id`, bo'lsa) — butun
 * rollarga EMAS (har buyurtma hamma operator/logistga ketmasin).
 */
export function buildOrderNotificationPayload(
  type: OrderNotificationType,
  order: Pick<
    Order,
    | 'id'
    | 'market_id'
    | 'operator_id'
    | 'status'
    | 'total_price'
    | 'address'
    | 'comment'
    | 'return_reason'
  > &
    Partial<
      Pick<Order, 'operator' | 'createdAt' | 'partly_sell_original_total_price'>
    >,
  fromStatus: Order_status | null | undefined,
  context: OrderNotificationContext = {},
): OrderNotificationPayload | null {
  const entry = findNotificationType(type);
  const recipients = [order.market_id, order.operator_id, context.logist_id]
    .filter(isId)
    .map(String);
  const recipientIds = [...new Set(recipients)];
  if (!entry || !recipientIds.length) return null;

  const orderId = String(order.id);
  const orderNumber = orderNumberOf(order.id);
  const data: Record<string, unknown> = {
    order_id: orderId,
    order_number: orderNumber,
    status: order.status,
    from_status: fromStatus ?? null,
  };
  const groupKey = renderNotificationGroupKey(entry.group_key_pattern, data);
  const channels = [...entry.default_channels];
  const wantsTelegram = orderTypeWantsTelegram(type, order);

  return {
    type,
    category: entry.category,
    priority: entry.priority,
    title: TEXT[type].title,
    // in_app: faqat raqam + holat — telefon/manzil YO'Q (PII). Summa ham YO'Q:
    // bitta payload viloyat logistiga ham boradi, logist pul ko'rmaydi
    // (4BftLLnc). «Arzonroq sotildi» ning eski → yangi narxi faqat market
    // Telegram guruhi matnida (`buildOrderTelegramText`).
    body: `Buyurtma #${orderNumber || orderId} ${TEXT[type].status}.`,
    data,
    link: orderDetailLink(orderId),
    recipient_ids: recipientIds,
    ...(groupKey ? { group_key: groupKey } : {}),
    channels: wantsTelegram
      ? channels
      : channels.filter((channel) => channel !== NotificationChannel.TELEGRAM),
    ...(wantsTelegram
      ? {
          telegram: {
            market_id: String(order.market_id),
            // Bekor qilinganlar — marketning "cancel" guruhiga (BeePost
            // sendMessageToGroup(cancel) bilan bir xil).
            group_type:
              type === 'order.cancelled'
                ? Group_type.CANCEL
                : Group_type.CREATE,
            text: buildOrderTelegramText(type, order, context.telegram),
          },
        }
      : {}),
  };
}

/**
 * (ePpLHPX2) `order.assigned_to_courier` payload'i. Nishon: yangi kuryer +
 * buyurtma marketi. `null` — kuryer yo'q / `'0'` (biriktirilmagan pochta) /
 * o'zgarmagan (qayta saqlash bildirishnoma bermaydi).
 */
export function buildCourierAssignedPayload(
  order: Pick<Order, 'id' | 'market_id' | 'courier_id' | 'status'>,
  previousCourierId?: string | null,
): OrderNotificationPayload | null {
  const entry = findNotificationType(ORDER_COURIER_ASSIGNED_TYPE);
  const courierId = idOrNull(order.courier_id);
  if (!entry || !courierId || courierId === idOrNull(previousCourierId)) {
    return null;
  }
  const orderId = String(order.id);
  const orderNumber = orderNumberOf(order.id);
  const data: Record<string, unknown> = {
    order_id: orderId,
    order_number: orderNumber,
    courier_id: courierId,
    previous_courier_id: idOrNull(previousCourierId),
    status: order.status,
  };
  const groupKey = renderNotificationGroupKey(entry.group_key_pattern, data);
  return {
    type: ORDER_COURIER_ASSIGNED_TYPE,
    category: entry.category,
    priority: entry.priority,
    title: entry.label_uz,
    // PII yo'q: faqat buyurtma raqami.
    body: `Buyurtma #${orderNumber || orderId} kuryerga biriktirildi.`,
    data,
    link: orderDetailLink(orderId),
    recipient_ids: [
      ...new Set([courierId, order.market_id].filter(isId).map(String)),
    ],
    ...(groupKey ? { group_key: groupKey } : {}),
    channels: entry.default_channels.filter(
      (channel) => channel !== NotificationChannel.TELEGRAM,
    ),
  };
}

/**
 * `logistics.region.find_all` dan qurilgan xarita (keshlanadi).
 * `regionByDistrict` — tumanning XIZMAT viloyati (`assigned_region ??
 * region_id`): ko'chirilgan tuman buyurtmasi biriktirilgan viloyat
 * logistiga boradi, geografik viloyatnikiga emas.
 */
export interface RegionDirectory {
  logistByRegion: Map<string, string>;
  regionByDistrict: Map<string, string>;
  regionName: Map<string, string>;
  districtName: Map<string, string>;
}

type RegionRow = {
  id?: unknown;
  name?: unknown;
  logist_id?: unknown;
  districts?: Array<{
    id?: unknown;
    name?: unknown;
    assigned_region?: unknown;
  }> | null;
};

/** `successRes(rows)` yoki xom massiv → xarita; tanilmagan javob → `null`. */
export function buildRegionDirectory(
  response: unknown,
): RegionDirectory | null {
  const rows: unknown =
    response && typeof response === 'object' && 'data' in response
      ? (response as { data?: unknown }).data
      : response;
  if (!Array.isArray(rows)) return null;
  const directory: RegionDirectory = {
    logistByRegion: new Map(),
    regionByDistrict: new Map(),
    regionName: new Map(),
    districtName: new Map(),
  };
  for (const region of rows as RegionRow[]) {
    const regionId = idOrNull(region?.id);
    if (!regionId) continue;
    const name = clip(region.name, 120);
    if (name) directory.regionName.set(regionId, name);
    const logistId = idOrNull(region.logist_id);
    if (logistId) directory.logistByRegion.set(regionId, logistId);
    for (const district of Array.isArray(region.districts)
      ? region.districts
      : []) {
      const districtId = idOrNull(district?.id);
      if (!districtId) continue;
      // `districts` — geografik (har tuman bir marta, o'z viloyatida);
      // xizmat viloyati — `assigned_region`, bo'lmasa shu viloyat.
      directory.regionByDistrict.set(
        districtId,
        idOrNull(district.assigned_region) ?? regionId,
      );
      const districtName = clip(district.name, 120);
      if (districtName) directory.districtName.set(districtId, districtName);
    }
  }
  return directory;
}

/**
 * Buyurtma viloyati: `region_id`, bo'lmasa tumanning XIZMAT viloyati
 * (`assigned_region ?? region_id`, `buildRegionDirectory`).
 */
function regionOf(
  order: Pick<Order, 'region_id' | 'district_id'>,
  directory: RegionDirectory,
): string | null {
  return (
    idOrNull(order.region_id) ??
    (idOrNull(order.district_id)
      ? (directory.regionByDistrict.get(String(order.district_id)) ?? null)
      : null)
  );
}

export interface TrackingTransition {
  order_id: string;
  from_status: Order_status | null;
  to_status: Order_status;
}

type LookupTarget = 'logistics' | 'identity' | 'catalog';

type NamedUser = { id?: unknown; name?: string; phone_number?: string };

const firstOf = (response: unknown): NamedUser | null => {
  const rows = (response as { data?: unknown } | null)?.data;
  return Array.isArray(rows) && rows.length ? (rows[0] as NamedUser) : null;
};

@Injectable()
export class OrderNotificationService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrderNotificationService.name);
  private regionDirectory: {
    value: RegionDirectory;
    expiresAt: number;
  } | null = null;
  private regionDirectoryLoad: Promise<RegionDirectory | null> | null = null;
  private readonly lookupDownUntil = new Map<LookupTarget, number>();
  /** (txZJQiCe) market_id → «Elchi mas'ulingiz» (`MARKET_CONTACTS_TTL_MS`). */
  private readonly marketContacts = new Map<
    string,
    { value: MarketTelegramContact[]; expiresAt: number }
  >();

  constructor(
    private readonly outbox: OutboxService,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    // (OA16fdSq) Faqat O'QISH RPC'lari (logist xaritasi, Telegram matni).
    // Ixtiyoriy: ulanmagan bo'lsa bildirishnoma logistsiz/qisqa matn bilan.
    @Optional()
    @Inject('LOGISTICS')
    private readonly logisticsClient?: ClientProxy,
    @Optional()
    @Inject('IDENTITY')
    private readonly identityClient?: ClientProxy,
    @Optional()
    @Inject('CATALOG')
    private readonly catalogClient?: ClientProxy,
  ) {}

  /** Keshni oldindan isitish — birinchi "Sotildi" ham xaritani kutmasin. */
  onApplicationBootstrap(): void {
    void this.getRegionDirectory();
  }

  /**
   * Kuzatuv qatori yozilgandan keyin chaqiriladi. `manager` — kuzatuv
   * yozilgan tranzaksiya (bo'lsa): outbox qatori ham AYNAN shunda, ya'ni
   * rollback bo'lsa bildirishnoma ham yo'q.
   */
  async onStatusChange(
    transition: TrackingTransition,
    manager?: EntityManager,
  ): Promise<void> {
    const baseType = resolveOrderNotificationType(
      transition.from_status,
      transition.to_status,
    );
    if (!baseType) return;
    let type: OrderNotificationType = baseType;

    const inTransaction = Boolean(manager?.queryRunner?.isTransactionActive);
    try {
      const repo = manager ? manager.getRepository(Order) : this.orderRepo;
      // Telegram matni mahsulotlarni ham ko'rsatadi — faqat o'sha turlarda
      // `items` bilan (bitta JOIN), sotuvda oddiy o'qish.
      let order = await repo.findOne(
        this.typeMayUseTelegram(type)
          ? {
              where: { id: String(transition.order_id) },
              relations: ['items'],
            }
          : { where: { id: String(transition.order_id) } },
      );
      if (!order) return;
      /**
       * Rizo qopi (ega 2026-12-09): skanergacha yashirin hamkor posilkasi
       * haqida xodim/market/operator HECH NARSA olmaydi — «yangi buyurtma»
       * ham, qabul qilinmagan holda hamkor bekor qilsa «bekor qilindi» ham.
       * Qabul (skan) bayroqni shu tranzaksiyada OLDIN tushiradi — «qabul
       * qilindi» bildirishnomasi odatdagidek ketadi.
       */
      if (order.intake_hidden === true) return;
      // Elchi Tezkor (BE-02 PR-B): shahar buyurtmasi hub bildirishnomalarini
      // (market/xodim/Telegram) olmaydi — o'z oqimi `city_order` da.
      if (!isHubOrder(order)) return;
      // (ega 2026-11-07) Narx tushirib sotilgan — «arzonroq sotildi»
      // (Telegram bilan). Oddiy sotuv mahsulotlarsiz o'qiladi; bu kam uchraydi,
      // shuning uchun mahsulotlar faqat shu holda ikkinchi so'rov bilan.
      type = refineOrderNotificationType(type, order);
      if (type !== baseType && this.typeMayUseTelegram(type)) {
        order =
          (await repo.findOne({
            where: { id: String(transition.order_id) },
            relations: ['items'],
          })) ?? order;
      }

      let payload: OrderNotificationPayload | null = null;
      try {
        const context = await this.collectContext(type, order);
        payload = buildOrderNotificationPayload(
          type,
          order,
          transition.from_status,
          context,
        );
      } catch (err) {
        this.logger.warn(
          `order notification payload (${type}, order=${transition.order_id}) qurilmadi: ${
            err instanceof Error ? err.message : 'unknown'
          }`,
        );
      }
      if (!payload) return;

      await this.outbox.enqueue(
        NOTIFICATION_OUTBOX_TARGET,
        NOTIFICATION_DISPATCH_PATTERN,
        payload,
        manager ? { manager } : {},
      );
    } catch (err) {
      // Tranzaksiya ichida DB xatosi — Postgres tranzaksiyasi baribir
      // buzilgan, chaqiruvchi rollback qilsin. Tranzaksiyasiz yo'lda esa
      // bildirishnoma biznes amalini yiqitmaydi (fail-open).
      if (inTransaction) throw err;
      this.logger.warn(
        `order notification (${type}, order=${transition.order_id}) outbox'ga yozilmadi: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
    }
  }

  /**
   * (ysBqD9Nx #3) Market guruhi KARTASI uchun ma'lumot — notification-service
   * hodisani qayta ishlaganda (biznes tranzaksiyasidan TASHQARIDA) so'raydi.
   * Mijoz ismi/telefoni — market `tg_group_show_customer_pii` bayrog'iga
   * qarab (EGA QARORI: sukut yoqiq); o'chiq (yoki o'qib bo'lmasa) — ism
   * yo'q, telefon niqoblangan — xom PII order-service'dan chiqmaydi. To'liq manzil YO'Q
   * (faqat tuman). Lookup xatosi — o'sha maydon bo'sh (fail-open).
   */
  async telegramCardData(orderId: string): Promise<OrderTelegramCard | null> {
    const id = idOrNull(orderId);
    if (!id) return null;
    const order = await this.orderRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!order) return null;
    const customerId = idOrNull(order.customer_id);
    const marketId = idOrNull(order.market_id);
    const [directory, customerRes, marketRes] = await Promise.all([
      this.getRegionDirectory(),
      customerId
        ? this.lookup<unknown>(
            'identity',
            this.identityClient,
            'identity.customer.find_by_ids',
            { ids: [customerId] },
          )
        : null,
      marketId
        ? this.lookup<{ data?: { tg_group_show_customer_pii?: unknown } }>(
            'identity',
            this.identityClient,
            'identity.user.find_by_id',
            { id: marketId },
          )
        : null,
    ]);
    // Bayroq o'qilmasa (identity xatosi) — FAIL-CLOSED: niqoblanadi (o'chirgan
    // marketning mijoz telefoni guruhga chiqib ketmasin).
    const showPii = marketRes?.data
      ? marketRes.data.tg_group_show_customer_pii !== false
      : false;
    const customer = firstOf(customerRes);
    const districtId = idOrNull(order.district_id);
    const phone = clip(customer?.phone_number, 40);
    return {
      id,
      order_number: orderNumberOf(id),
      market_id: marketId,
      status: order.status,
      display_status: resolveOrderDisplayStatus(
        order.status,
        order.returned_to_warehouse_at,
      ),
      total_price: Number(order.total_price ?? 0),
      district_name: districtId
        ? (directory?.districtName.get(districtId) ?? null)
        : null,
      operator: clip(order.operator, 120) || null,
      show_customer_pii: showPii,
      customer_name: showPii ? clip(customer?.name, 120) || null : null,
      customer_phone: phone
        ? showPii
          ? phone
          : maskPhoneForGroup(phone)
        : null,
    };
  }

  /**
   * (ePpLHPX2) Buyurtma kuryerga biriktirildi — `courier_id` yozilgan
   * tranzaksiyaning o'zida (`manager`) outbox'ga. Kuryer o'zgarmagan yoki
   * olib tashlangan bo'lsa hech narsa yozilmaydi. RPC yo'q (buyurtma
   * xotirada) — biriktirish tugmasini sekinlashtirmaydi.
   */
  async onCourierAssigned(
    input: {
      order: Pick<Order, 'id' | 'market_id' | 'courier_id' | 'status'>;
      previous_courier_id?: string | null;
    },
    manager?: EntityManager,
  ): Promise<void> {
    let payload: OrderNotificationPayload | null = null;
    try {
      payload = buildCourierAssignedPayload(
        input.order,
        input.previous_courier_id,
      );
    } catch (err) {
      this.logger.warn(
        `courier notification payload (order=${String(input?.order?.id)}) qurilmadi: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
    }
    if (!payload) return;

    const inTransaction = Boolean(manager?.queryRunner?.isTransactionActive);
    try {
      await this.outbox.enqueue(
        NOTIFICATION_OUTBOX_TARGET,
        NOTIFICATION_DISPATCH_PATTERN,
        payload,
        manager ? { manager } : {},
      );
    } catch (err) {
      if (inTransaction) throw err;
      this.logger.warn(
        `courier notification (order=${String(input.order.id)}) outbox'ga yozilmadi: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
    }
  }

  /**
   * Ega 2026-12-18: menejer kuryer nomidan sotdi — kuryerga xabar
   * (`sold-for-courier-notice.ts`). `manager` berilsa — sotuv tranzaksiyasida
   * (rollback bo'lsa xabar ham yo'q); berilmasa («Tezkor amal» yakuni) —
   * fail-open, xato faqat WARN.
   */
  async onSoldForCourier(
    input: SoldForCourierNoticeInput,
    manager?: EntityManager,
  ): Promise<boolean> {
    let payload: SoldForCourierPayload | null = null;
    try {
      payload = buildSoldForCourierPayload(input);
    } catch (err) {
      this.logger.warn(
        `sold-for-courier payload (courier=${String(input?.courier_id)}) qurilmadi: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
    }
    if (!payload) return false;

    const inTransaction = Boolean(manager?.queryRunner?.isTransactionActive);
    try {
      await this.outbox.enqueue(
        NOTIFICATION_OUTBOX_TARGET,
        NOTIFICATION_DISPATCH_PATTERN,
        payload,
        manager ? { manager } : {},
      );
      return true;
    } catch (err) {
      if (inTransaction) throw err;
      this.logger.warn(
        `sold-for-courier (courier=${String(input.courier_id)}) outbox'ga yozilmadi: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
      return false;
    }
  }

  /**
   * `regions.logist_id` xaritasi (dzyVftBx). Yangi kesh — darhol; eskirgan —
   * darhol qaytariladi, yangilash fonda (stale-while-revalidate); kesh
   * umuman yo'q bo'lsagina `NOTIFY_LOOKUP_TIMEOUT_MS` gacha kutiladi.
   * Xato — `null` (logistsiz davom etiladi).
   */
  async getRegionDirectory(): Promise<RegionDirectory | null> {
    const cached = this.regionDirectory;
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const load = this.loadRegionDirectory();
    return cached ? cached.value : load;
  }

  /** Bir vaqtda faqat BITTA so'rov (single-flight). Hech qachon reject qilmaydi. */
  private loadRegionDirectory(): Promise<RegionDirectory | null> {
    if (!this.regionDirectoryLoad) {
      this.regionDirectoryLoad = this.lookup<unknown>(
        'logistics',
        this.logisticsClient,
        'logistics.region.find_all',
        {},
      )
        .then((response) => {
          const directory = response ? buildRegionDirectory(response) : null;
          if (directory) {
            this.regionDirectory = {
              value: directory,
              expiresAt: Date.now() + REGION_DIRECTORY_TTL_MS,
            };
          }
          return directory ?? this.regionDirectory?.value ?? null;
        })
        .catch(() => this.regionDirectory?.value ?? null)
        .finally(() => {
          this.regionDirectoryLoad = null;
        });
    }
    return this.regionDirectoryLoad;
  }

  private typeMayUseTelegram(type: OrderNotificationType): boolean {
    return Boolean(
      findNotificationType(type)?.default_channels.includes(
        NotificationChannel.TELEGRAM,
      ),
    );
  }

  /**
   * Nishon (logist) va Telegram matni uchun kontekst. Barcha RPC'lar
   * PARALLEL, har biri qisqa timeout bilan; birortasi yiqilsa o'sha qism
   * bo'sh qoladi. Mijoz/kuryer/mahsulot — faqat Telegram ketadigan turda.
   */
  private async collectContext(
    type: OrderNotificationType,
    order: Order,
  ): Promise<OrderNotificationContext> {
    const wantsTelegram = orderTypeWantsTelegram(type, order);
    const customerId = idOrNull(order.customer_id);
    const courierId =
      idOrNull(order.courier_id) ?? idOrNull(order.holder_courier_id);
    const items = Array.isArray(order.items) ? order.items : [];
    const missingProductIds = [
      ...new Set(
        items
          .filter((item) => !clip(item?.product_name, 120))
          .map((item) => idOrNull(item?.product_id))
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    const marketId = idOrNull(order.market_id);
    const [
      directory,
      customerRes,
      courierRes,
      productsRes,
      marketRes,
      responsibleContacts,
    ] = await Promise.all([
      this.getRegionDirectory(),
      wantsTelegram && customerId
        ? this.lookup<unknown>(
            'identity',
            this.identityClient,
            'identity.customer.find_by_ids',
            { ids: [customerId] },
          )
        : null,
      wantsTelegram && courierId
        ? this.lookup<unknown>(
            'identity',
            this.identityClient,
            'identity.courier.find_by_ids',
            { ids: [courierId] },
          )
        : null,
      wantsTelegram && missingProductIds.length
        ? this.lookup<unknown>(
            'catalog',
            this.catalogClient,
            'catalog.product.find_by_ids',
            { ids: missingProductIds },
          )
        : null,
      // (BOT-2 #1) guruhdagi mijoz PII sozlamasi — `telegramCardData` bilan bir xil.
      wantsTelegram && marketId
        ? this.lookup<{ data?: { tg_group_show_customer_pii?: unknown } }>(
            'identity',
            this.identityClient,
            'identity.user.find_by_id',
            { id: marketId },
          )
        : null,
      // (txZJQiCe) «Kuryer bilan aloqa» o'rniga — market mas'uli.
      wantsTelegram ? this.marketResponsibleContacts(marketId) : [],
    ]);

    const regionId = directory ? regionOf(order, directory) : null;
    const logistId = regionId
      ? (directory?.logistByRegion.get(regionId) ?? null)
      : null;
    if (!wantsTelegram) return { logist_id: logistId };

    const productRows = (productsRes as { data?: unknown } | null)?.data;
    const productNames = new Map<string, string>(
      (Array.isArray(productRows) ? productRows : [])
        .map((row: { id?: unknown; name?: unknown }) => [
          idOrNull(row?.id),
          clip(row?.name, 120),
        ])
        .filter((pair): pair is [string, string] =>
          Boolean(pair[0] && pair[1]),
        ),
    );
    const customer = firstOf(customerRes);
    const courier = firstOf(courierRes);
    const districtId = idOrNull(order.district_id);
    return {
      logist_id: logistId,
      telegram: {
        // O'qib bo'lmasa — FAIL-CLOSED (niqoblanadi), karta bilan bir xil.
        show_customer_pii: marketRes?.data
          ? marketRes.data.tg_group_show_customer_pii !== false
          : false,
        customer: customer
          ? { name: customer.name, phone_number: customer.phone_number }
          : null,
        // (txZJQiCe) Kuryerdan faqat ism — telefoni matnga uzatilmaydi.
        courier: courier ? { name: courier.name } : null,
        responsible_contacts: withoutPhones(responsibleContacts, [
          courier?.phone_number,
        ]),
        region_name: regionId
          ? (directory?.regionName.get(regionId) ?? null)
          : null,
        district_name: districtId
          ? (directory?.districtName.get(districtId) ?? null)
          : null,
        items: items.map((item) => {
          const productId = idOrNull(item?.product_id);
          return {
            name:
              clip(item?.product_name, 120) ||
              (productId ? productNames.get(productId) : undefined) ||
              (productId ? `Mahsulot #${productId}` : 'Mahsulot'),
            quantity: Number(item?.quantity ?? 1),
          };
        }),
      },
    };
  }

  /**
   * (txZJQiCe) Market «Elchi mas'ulingiz» raqamlari — `GET /users/me/contacts`
   * bilan AYNI rezolver (`identity.contacts.for_user`, market user_id).
   * Kesh — `MARKET_CONTACTS_TTL_MS`. Timeout `NOTIFY_LOOKUP_TIMEOUT_MS`
   * (≤ 3 s), qayta urinishsiz. Javob yo'q → `[]`: qator chiqmaydi, xabar
   * baribir ketadi. Transport xatosi (timeout/ulanish) — identity
   * `NOTIFY_LOOKUP_BACKOFF_MS` so'ralmaydi (boshqa identity lookup'lari
   * bilan bir xil); biznes xatosi (masalan, market o'chirilgan — 404) —
   * backoff yo'q, boshqa marketlar uchun so'rayveradi.
   */
  private async marketResponsibleContacts(
    marketId: string | null,
  ): Promise<MarketTelegramContact[]> {
    if (!marketId || !this.identityClient) return [];
    const cached = this.marketContacts.get(marketId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if ((this.lookupDownUntil.get('identity') ?? 0) > Date.now()) return [];
    try {
      const response = await rmqSend<unknown>(
        this.identityClient,
        { cmd: CONTACT_PATTERNS.MY_CONTACTS },
        { user_id: marketId },
        {
          timeoutMs: NOTIFY_LOOKUP_TIMEOUT_MS,
          retries: 0,
          attachRequestId: false,
        },
      );
      const value = marketContactsFromResponse(response);
      this.marketContacts.delete(marketId);
      if (this.marketContacts.size >= MARKET_CONTACTS_CACHE_MAX) {
        const [oldest] = this.marketContacts.keys();
        if (oldest !== undefined) this.marketContacts.delete(oldest);
      }
      this.marketContacts.set(marketId, {
        value,
        expiresAt: Date.now() + MARKET_CONTACTS_TTL_MS,
      });
      return value;
    } catch (err) {
      if (isRetryableRmqError(err)) {
        this.lookupDownUntil.set(
          'identity',
          Date.now() + NOTIFY_LOOKUP_BACKOFF_MS,
        );
      }
      const message = (err as { message?: unknown } | null)?.message;
      this.logger.warn(
        `${CONTACT_PATTERNS.MY_CONTACTS} (market=${marketId}, bildirishnoma uchun) javob bermadi — mas'ul qatorisiz: ${
          typeof message === 'string' ? message : 'unknown'
        }`,
      );
      return [];
    }
  }

  /**
   * Qisqa timeout'li, qayta urinishsiz o'qish RPC'si. Xato/timeout → `null`
   * va o'sha servis `NOTIFY_LOOKUP_BACKOFF_MS` davomida so'ralmaydi (har
   * hodisa tranzaksiyani timeout bilan ushlab turmasin).
   */
  private async lookup<T>(
    target: LookupTarget,
    client: ClientProxy | undefined,
    cmd: string,
    data: unknown,
  ): Promise<T | null> {
    if (!client) return null;
    if ((this.lookupDownUntil.get(target) ?? 0) > Date.now()) return null;
    try {
      return await rmqSend<T>(client, { cmd }, data, {
        timeoutMs: NOTIFY_LOOKUP_TIMEOUT_MS,
        retries: 0,
        attachRequestId: false,
      });
    } catch (err) {
      this.lookupDownUntil.set(target, Date.now() + NOTIFY_LOOKUP_BACKOFF_MS);
      this.logger.warn(
        `${cmd} (bildirishnoma uchun) javob bermadi — ${target} ${
          NOTIFY_LOOKUP_BACKOFF_MS / 1000
        } s so'ralmaydi: ${err instanceof Error ? err.message : 'unknown'}`,
      );
      return null;
    }
  }
}
