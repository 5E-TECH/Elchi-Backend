import {
  Group_type,
  deterministicUuid,
  escapeTelegramHtml,
  findNotificationType,
  renderNotificationGroupKey,
  startOfTashkentDay,
} from '@app/common';

/**
 * KUNLIK BEKORLAR JAMLANMASI (ega, 2026-12-20: «Eskalatsiya degan narsa umuman
 * kerak emas, faqat marketlarga kuniga bir marta bugun kelgan jami bekor
 * buyurtmalari haqida push notification borsa yetarli»).
 *
 * Har kuni 20:00 (Toshkent, `CANCEL_DAILY_DIGEST_TIME`) da har marketga ko'pi
 * bilan BITTA xabar — ilova, push va marketning «bekor» Telegram guruhi:
 *   (a) oxirgi yugurishdan beri (kecha 20:00 — bugun 20:00) bekor bo'lganlar;
 *   (b) shu oraliqda ofis yoki filialga yetib kelgan bekorlar;
 *   (c) hozir olib ketishga tayyorlari, joylar bo'yicha.
 * (a) ham, (b) ham 0 bo'lsa — xabar yo'q.
 *
 * Ma'lumot oynasi REJA vaqtidan sanaladi (yugurgan paytdan emas): 20:07 dagi
 * bekor bugunga tushib qolmaydi va ertaga ikkinchi marta sanalmaydi.
 * Bu faylda faqat sof qoidalar (sozlama, vaqt, matn, payload).
 */

export const CANCEL_DAILY_DIGEST_TYPE = 'order.cancel_daily_digest';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const TASHKENT_OFFSET_MS = 5 * HOUR_MS;

/**
 * Yuborish oynasi: reja vaqtidan shuncha keyin ham yuboriladi (xizmat 20:00 da
 * qayta ishga tushayotgan bo'lsa). Keyin — yo'q: tunda push bezovta qilmasin.
 */
export const CANCEL_DAILY_DIGEST_SEND_WINDOW_MS = 2 * HOUR_MS;

/** Matnda eng ko'pi shuncha joy (qolgani «yana N joy»). */
const MAX_PLACES = 5;

export const CANCEL_DAILY_DIGEST_DEFAULTS = Object.freeze({
  enabled: true,
  time: '20:00',
});

export interface CancelDailyDigestConfig {
  /** `CANCEL_DAILY_DIGEST_ENABLED` — sukut YOQIQ; `false` — o'chiq. */
  enabled: boolean;
  /** `CANCEL_DAILY_DIGEST_TIME` (`HH:MM`, Toshkent) — kun boshidan daqiqa. */
  runMinute: number;
}

const textOf = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const flagOf = (value: unknown, fallback: boolean): boolean => {
  if (typeof value === 'boolean') return value;
  const raw = textOf(value).toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(raw)) return true;
  if (['false', '0', 'off', 'no'].includes(raw)) return false;
  return fallback;
};

const minutesOf = (hhmm: string): number | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
};

/** Env'dan (har tikda o'qiladi). Yo'q yoki noto'g'ri qiymat — sukut. */
export function readCancelDailyDigestConfig(
  get: (key: string) => unknown,
): CancelDailyDigestConfig {
  return {
    enabled: flagOf(
      get('CANCEL_DAILY_DIGEST_ENABLED'),
      CANCEL_DAILY_DIGEST_DEFAULTS.enabled,
    ),
    runMinute:
      minutesOf(textOf(get('CANCEL_DAILY_DIGEST_TIME'))) ??
      (minutesOf(CANCEL_DAILY_DIGEST_DEFAULTS.time) as number),
  };
}

export interface CancelDailyDigestSlot {
  /** Toshkent kuni `YYYY-MM-DD` — takror himoyasining kaliti. */
  day: string;
  /** Ma'lumot oynasi: `[from, to)`; `to` — reja vaqti. */
  from: Date;
  to: Date;
}

/** Toshkent kuni `YYYY-MM-DD`. */
const tashkentDay = (at: Date): string =>
  new Date(at.getTime() + TASHKENT_OFFSET_MS).toISOString().slice(0, 10);

/** Toshkent soati `HH:MM`. */
const tashkentTime = (at: Date): string =>
  new Date(at.getTime() + TASHKENT_OFFSET_MS).toISOString().slice(11, 16);

/**
 * Hozir yuborish oynasidamizmi. Kechki vaqt sozlansa (masalan 23:00) oyna yarim
 * tundan o'tadi — kun baribir reja vaqtiniki.
 */
export function cancelDailyDigestSlot(
  now: Date,
  config: CancelDailyDigestConfig,
): CancelDailyDigestSlot | null {
  const today = startOfTashkentDay(now).getTime();
  for (const dayStart of [today, today - DAY_MS]) {
    const runAt = dayStart + config.runMinute * MINUTE_MS;
    const late = now.getTime() - runAt;
    if (late < 0 || late >= CANCEL_DAILY_DIGEST_SEND_WINDOW_MS) continue;
    return {
      day: tashkentDay(new Date(runAt)),
      from: new Date(runAt - DAY_MS),
      to: new Date(runAt),
    };
  }
  return null;
}

export interface CancelDigestPlace {
  id: string | null;
  name: string;
  waiting: number;
}

/** Bitta market bo'yicha sonlar. */
export interface CancelDigestMarket {
  market_id: string;
  /** (a) oynada bekor bo'lgan. */
  cancelled: number;
  /** (b) oynada ofis/filialga yetib kelgan. */
  arrived: number;
  /** (c) hozir olib ketishga tayyor — joylar bo'yicha, ko'pi birinchi. */
  places: CancelDigestPlace[];
}

export interface CancelDailyDigestPayload {
  type: typeof CANCEL_DAILY_DIGEST_TYPE;
  category: string;
  priority: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  link: string;
  recipient_ids: string[];
  group_key?: string;
  channels: string[];
  telegram: { market_id: string; group_type: Group_type; text: string };
  client_request_id: string;
}

export const waitingTotal = (market: CancelDigestMarket): number =>
  market.places.reduce((sum, place) => sum + place.waiting, 0);

const titleOf = (market: CancelDigestMarket): string =>
  market.cancelled > 0
    ? `Bugungi bekorlar: ${market.cancelled} ta`
    : `Ofis yoki filialga ${market.arrived} ta bekor buyurtma keldi`;

/** «12 ta buyurtma bekor bo'ldi, 8 ta bekor buyurtma ofis yoki …» */
function eventsLine(market: CancelDigestMarket, slot: CancelDailyDigestSlot) {
  const parts: string[] = [];
  if (market.cancelled > 0) {
    parts.push(`${market.cancelled} ta buyurtma bekor bo'ldi`);
  }
  if (market.arrived > 0) {
    parts.push(
      `${market.arrived} ta bekor buyurtma ofis yoki filialga yetib keldi`,
    );
  }
  return `${parts.join(', ')} (kecha ${tashkentTime(slot.from)} dan beri).`;
}

/** Ilova va push matni — bitta abzats. */
export function buildCancelDigestBody(
  market: CancelDigestMarket,
  slot: CancelDailyDigestSlot,
): string {
  const total = waitingTotal(market);
  if (!total) return eventsLine(market, slot);
  const shown = market.places
    .slice(0, MAX_PLACES)
    .map((place) => `${place.name}: ${place.waiting}`);
  if (market.places.length > MAX_PLACES) {
    shown.push(`yana ${market.places.length - MAX_PLACES} joy`);
  }
  return `${eventsLine(market, slot)} Olib ketishga tayyor: ${total} ta (${shown.join(', ')}).`;
}

/** Market guruhi matni (HTML, `parse_mode: HTML`) — o'sha gap, joylar qatorma-qator. */
export function buildCancelDigestTelegramText(
  market: CancelDigestMarket,
  slot: CancelDailyDigestSlot,
): string {
  const total = waitingTotal(market);
  const lines = [
    `<b>${escapeTelegramHtml(titleOf(market))}</b>`,
    '',
    escapeTelegramHtml(eventsLine(market, slot)),
  ];
  if (total) {
    lines.push('', `Olib ketishga tayyor: <b>${total} ta</b>`);
    for (const place of market.places.slice(0, MAX_PLACES)) {
      lines.push(`• ${escapeTelegramHtml(place.name)}: ${place.waiting} ta`);
    }
    if (market.places.length > MAX_PLACES) {
      lines.push(`• yana ${market.places.length - MAX_PLACES} joy`);
    }
  }
  return lines.join('\n');
}

/**
 * Market bo'yicha BITTA `notification.dispatch` payload'i. Aytadigan gap
 * bo'lmasa (bugun bekor ham, kelgan posilka ham yo'q) — `null`. PII yo'q (faqat
 * sonlar va joy nomlari). `client_request_id` — market + kundan barqaror: qayta
 * ishga tushish, ikkinchi replika yoki outbox takrori ikkinchi xabar bermaydi
 * (notification-service dedup'i).
 */
export function buildCancelDailyDigestPayload(
  market: CancelDigestMarket,
  slot: CancelDailyDigestSlot,
): CancelDailyDigestPayload | null {
  const entry = findNotificationType(CANCEL_DAILY_DIGEST_TYPE);
  if (!entry || !/^[1-9]\d*$/.test(market.market_id)) return null;
  if (market.cancelled <= 0 && market.arrived <= 0) return null;
  const data: Record<string, unknown> = {
    market_id: market.market_id,
    day: slot.day,
    from: slot.from.toISOString(),
    to: slot.to.toISOString(),
    cancelled: market.cancelled,
    arrived: market.arrived,
    waiting: waitingTotal(market),
    places: market.places,
  };
  const groupKey = renderNotificationGroupKey(entry.group_key_pattern, data);
  return {
    type: CANCEL_DAILY_DIGEST_TYPE,
    category: entry.category,
    priority: entry.priority,
    title: titleOf(market),
    body: buildCancelDigestBody(market, slot),
    data,
    link: `/new-orders/cancelled/${market.market_id}`,
    recipient_ids: [market.market_id],
    ...(groupKey ? { group_key: groupKey } : {}),
    channels: [...entry.default_channels],
    telegram: {
      market_id: market.market_id,
      group_type: Group_type.CANCEL,
      text: buildCancelDigestTelegramText(market, slot),
    },
    client_request_id: deterministicUuid(
      `cancel-daily:${market.market_id}:${slot.day}`,
    ),
  };
}
