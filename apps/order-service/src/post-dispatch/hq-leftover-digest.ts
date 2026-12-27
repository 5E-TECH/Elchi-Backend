import {
  businessDayKey,
  businessDayStart,
  deterministicUuid,
  findNotificationType,
  renderNotificationGroupKey,
} from '@app/common';
import type { PostLeftBehindSummary } from './post-dispatch-history.service';

/**
 * BOSH OFISDA QOLIB KETGANLAR — KUNLIK ESLATMA (Trello ZQ5cb1KC, TC7).
 *
 * Ish kuni almashganda (sozlama `intake.day_change_time`, sukut 00:00) Bosh
 * ofisda hali qolib ketgan buyurtmalar bo'lsa — superadmin va Bosh ofis
 * registratorlariga BITTA jamlanma: «Bosh ofisda N ta buyurtma qolib ketgan».
 * Har buyurtmaga alohida xabar va eskalatsiya YO'Q (ega, 2026-12-20). N = 0 —
 * xabar yo'q. (Sukut — ega 2026-12-27 rejasi; ega o'zgartirishi mumkin.)
 *
 * Bu faylda faqat sof qoidalar (sozlama, vaqt oynasi, matn, payload).
 */

export const HQ_LEFTOVER_DIGEST_TYPE = 'logistics.hq_leftover_daily';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Yuborish oynasi: ish kuni boshidan shuncha keyin ham yuboriladi (xizmat
 * shu paytda qayta ishga tushayotgan bo'lsa). Keyin — yo'q (ertangi kun).
 */
export const HQ_LEFTOVER_DIGEST_SEND_WINDOW_MS = 2 * HOUR_MS;

export interface HqLeftoverDigestConfig {
  /** `HQ_LEFTOVER_DIGEST_ENABLED` — sukut YOQIQ; `false` — o'chiq. */
  enabled: boolean;
}

const textOf = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

/** Env'dan (har tikda o'qiladi). Yo'q yoki noto'g'ri qiymat — sukut (yoqiq). */
export function readHqLeftoverDigestConfig(
  get: (key: string) => unknown,
): HqLeftoverDigestConfig {
  const raw = get('HQ_LEFTOVER_DIGEST_ENABLED');
  if (typeof raw === 'boolean') return { enabled: raw };
  const text = textOf(raw).toLowerCase();
  return { enabled: !['false', '0', 'off', 'no'].includes(text) };
}

export interface HqLeftoverDigestSlot {
  /** Yangi ish kuni `YYYY-MM-DD` — takror himoyasining kaliti. */
  day: string;
  /** Ish kuni boshlangan lahza. */
  startedAt: Date;
}

/**
 * Hozir yangi ish kunining yuborish oynasidamizmi (kun boshidan 2 soat).
 * Ish kuni vaqti umumiy `BusinessDayModule` jadvalidan (sozlama o'zgarsa,
 * eslatma ham shu vaqtga ko'chadi).
 */
export function hqLeftoverDigestSlot(now: Date): HqLeftoverDigestSlot | null {
  const day = businessDayKey(now);
  const startedAt = businessDayStart(day);
  const late = now.getTime() - startedAt.getTime();
  if (late < 0 || late >= HQ_LEFTOVER_DIGEST_SEND_WINDOW_MS) return null;
  return { day, startedAt };
}

/** «3 kundan beri» — eng eski qoldirishdan beri to'liq kunlar (0 — «bugundan»). */
export function leftoverAgeDays(oldestLeftAt: string | null, now: Date) {
  if (!oldestLeftAt) return null;
  const at = new Date(oldestLeftAt).getTime();
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS));
}

export function buildHqLeftoverTitle(count: number): string {
  return `Bosh ofisda ${count} ta buyurtma qolib ketgan`;
}

/** Ilova matni — bitta gap: pochtalar soni va eng eskisi. */
export function buildHqLeftoverBody(
  summary: PostLeftBehindSummary,
  now: Date,
): string {
  const parts = [
    `${summary.count} ta buyurtma pochta jo'natilganda Bosh ofisda qoldirilgan` +
      (summary.posts_count > 0 ? ` (${summary.posts_count} ta pochtada)` : '') +
      '.',
  ];
  const age = leftoverAgeDays(summary.oldest_left_at, now);
  if (age !== null && age > 0) {
    parts.push(`Eng eskisi ${age} kundan beri turibdi.`);
  }
  parts.push("Ularni topib, keyingi pochta bilan jo'nating.");
  return parts.join(' ');
}

export interface HqLeftoverDigestPayload {
  type: typeof HQ_LEFTOVER_DIGEST_TYPE;
  category: string;
  priority: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  link: string;
  /**
   * Bosh ofis registratorlari (aniq id'lar). Bo'lmasa maydon YO'Q —
   * DTO bo'sh massivni rad etadi (`ArrayNotEmpty`).
   */
  recipient_ids?: string[];
  /** Superadminlar — rol auditoriyasi. */
  roles: string[];
  group_key?: string;
  channels: string[];
  client_request_id: string;
}

/**
 * BITTA `notification.dispatch` payload'i. N = 0 — `null` (xabar yo'q). PII
 * yo'q (faqat sonlar). `client_request_id` — ish kunidan barqaror: qayta ishga
 * tushish, ikkinchi replika yoki outbox takrori ikkinchi xabar bermaydi.
 */
export function buildHqLeftoverDigestPayload(
  summary: PostLeftBehindSummary,
  slot: HqLeftoverDigestSlot,
  registratorIds: readonly string[],
  now: Date,
): HqLeftoverDigestPayload | null {
  const entry = findNotificationType(HQ_LEFTOVER_DIGEST_TYPE);
  if (!entry || !(summary.count > 0)) return null;
  const recipients = Array.from(
    new Set(registratorIds.filter((id) => /^[1-9]\d*$/.test(id))),
  ).sort((a, b) => Number(a) - Number(b));
  const data: Record<string, unknown> = {
    day: slot.day,
    count: summary.count,
    posts_count: summary.posts_count,
    oldest_left_at: summary.oldest_left_at,
  };
  const groupKey = renderNotificationGroupKey(entry.group_key_pattern, data);
  return {
    type: HQ_LEFTOVER_DIGEST_TYPE,
    category: entry.category,
    priority: entry.priority,
    title: buildHqLeftoverTitle(summary.count),
    body: buildHqLeftoverBody(summary, now),
    data,
    link: '/mails',
    ...(recipients.length ? { recipient_ids: recipients } : {}),
    roles: ['superadmin'],
    ...(groupKey ? { group_key: groupKey } : {}),
    channels: [...entry.default_channels],
    client_request_id: deterministicUuid(`hq-leftover-daily:${slot.day}`),
  };
}
