/**
 * SMS provayder porti (3fRbyadQ #1). Bu faylda provayderga BOG'LIQ hech narsa
 * yo'q — Eskiz, Play Mobile va boshqalar shu interfeysni amalga oshiradi.
 * Yetkazilganlik hisobotlari BIZNING `clientMessageId` bo'yicha moslanadi —
 * provayder id'siga tayanilmaydi (provayder almashsa eski DLR'lar ham topiladi).
 */

/** transactional — buyurtma holati; promo — reklama (rozilik + tungi taqiq); security — OTP. */
export type SmsMessageClass = 'transactional' | 'promo' | 'security';

export const SMS_MESSAGE_CLASSES: readonly SmsMessageClass[] = [
  'transactional',
  'promo',
  'security',
];

/** Alohida akkaunt/alfa-nom: OTP reklama bloki bilan birga o'lmasin (rkz0yBxr #7). */
export type SmsSenderProfile = 'default' | 'otp';

export const SMS_SENDER_PROFILES: readonly SmsSenderProfile[] = [
  'default',
  'otp',
];

export interface SmsSendInput {
  /** +998XXXXXXXXX (normallashtirilgan). Adapter o'z formatiga o'zi keltiradi. */
  to: string;
  text: string;
  messageClass: SmsMessageClass;
  /** BIZNING id — DLR shu bo'yicha moslanadi. */
  clientMessageId: string;
  /** DLR qaytadigan manzil (adapter qo'llab-quvvatlasa). */
  callbackUrl?: string | null;
}

export interface SmsSendResult {
  providerMessageId: string | null;
  acceptedAt: Date;
  /** Provayderning xom javobi (diagnostika uchun, qisqartiriladi). */
  raw?: unknown;
}

/** Yakuniy/oraliq yetkazish holatlari (provayderlararo yagona lug'at). */
export type SmsDlrStatus =
  | 'delivered'
  | 'transmitted'
  | 'not_delivered'
  | 'rejected'
  | 'failed'
  | 'expired';

export const SMS_DLR_FINAL_FAILURES: readonly SmsDlrStatus[] = [
  'not_delivered',
  'rejected',
  'failed',
  'expired',
];

/** (BE-17) Yakuniy DLR holatlari — bulardan keyin holat o'zgarmaydi. */
export const SMS_DLR_FINAL: readonly SmsDlrStatus[] = [
  'delivered',
  ...SMS_DLR_FINAL_FAILURES,
];

export interface SmsDeliveryReport {
  clientMessageId: string;
  status: SmsDlrStatus;
  /** Provayderning asl status matni (masalan "DELIVRD"). */
  providerStatus: string;
  at: Date;
  /**
   * (2026-12-19 BE-14) Provayder hisoblagan bo'laklar soni (Eskiz `sms_count`) —
   * bizning hisobdan farq qilsa narx shu bilan to'g'rilanadi. Bo'lmasa undefined.
   */
  parts?: number;
}

/**
 * Xato turi (2026-12-19 tekshiruvi BE-5/BE-16):
 * - `transient` — 5xx, 429, ulanib bo'lmadi: qayta urinish;
 * - `timeout` — so'rov ketdi, javob kelmadi: SMS yuborilgan bo'lishi MUMKIN
 *   (reklamada qayta yuborilmaydi — ikki marta pul va bezovta);
 * - `account` — login/parol, ruxsat, balans tugagan: xabarning aybi EMAS —
 *   qator yiqilmaydi, urinish sarflanmay keyinroqqa suriladi;
 * - `message` — shu xabarning o'zi rad etildi (noto'g'ri raqam, alfa-nom):
 *   terminal.
 */
export type SmsProviderErrorKind =
  'transient' | 'timeout' | 'account' | 'message';

/**
 * Provayder xatosi. `retryable=true` (5xx, tarmoq, 429) — qator qayta
 * urinishga qo'yiladi; `false` (noto'g'ri raqam, rad etilgan alfa-nom) —
 * darhol terminal. `kind` — aniqroq tur (yuqorida).
 */
export class SmsProviderError extends Error {
  readonly kind: SmsProviderErrorKind;

  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
    readonly response?: unknown,
    kind?: SmsProviderErrorKind,
  ) {
    super(message);
    this.name = 'SmsProviderError';
    this.kind = kind ?? (retryable ? 'transient' : 'message');
  }
}

/**
 * Hisob darajasidagi xato (balans tugagan, ruxsat yo'q) — provayder matnidan.
 * Eskiz/Play Mobile turli tilda yozadi; topilmasa — oddiy 4xx (`message`).
 */
const ACCOUNT_ERROR_TEXT =
  /balan|баланс|insufficient|недостаточно|yetarli emas|mablag|средств|not enough|limit exceeded|tarif|тариф|blocked account|account (is )?(blocked|disabled)|unauthori[sz]ed|forbidden/i;

export const isAccountErrorText = (text: string): boolean =>
  ACCOUNT_ERROR_TEXT.test(text);

export interface SmsPort {
  readonly provider: string;
  send(input: SmsSendInput): Promise<SmsSendResult>;
  /** Webhook tanasidan hisobot; tanimasa null. */
  parseDeliveryReport(payload: unknown): SmsDeliveryReport | null;
  /** Provayder balansi (so'm); qo'llab-quvvatlanmasa null. */
  getBalance(): Promise<number | null>;
}
