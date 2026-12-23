import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

/**
 * ELCHI TEZKOR — BUYURTMA SIRLARI (BE-02 PR-C; TZ M-07, M-15, OL-01,
 * OL-05, K-04, K-06; dizayn «Xavfsizlik» → «Himoya qoidalari»).
 *
 * Sof funksiyalar (DB'siz). `city_order` ustunlari:
 *
 * | Sir | Ustun | Qanday saqlanadi |
 * | --- | --- | --- |
 * | Kuzatish tokeni (oluvchi sahifasi, 128 bit) | `tracking_token_hash` | `sha256(token)` hex. Token o'zi saqlanmaydi: server kalit bilan `order_id` dan QAYTA HOSIL qiladi (SMS / «Havolani olish» uchun) — baza o'g'irlansa ham tokenlar chiqmaydi |
 * | Topshirish kodi (4 raqam, oluvchida) | `handover_code_hash` | `h1:` + HMAC-SHA256(kalit, order_id:kod). Kod ham kalitdan hosil qilinadi (OL-05 «Kodni ko'rsatish», qayta yuborish) |
 * | Olish va qaytarish PIN'i (6 raqam) | `pickup_pin_enc`, `return_pin_enc` | AES-256-GCM (`SecretCipher`, AAD = buyurtma + tur) — qayta yuborish uchun ochiladi; kuryer almashsa o'zgarmaydi |
 * | Yorliq QR tokeni | `label_qr_token` | Ochiq (UNIQUE) — paketga bosiladi; boshqa buyurtma yorlig'i `409 LABEL_BELONGS_TO_OTHER_ORDER` (kuryer epigi) |
 *
 * Kalit — `TEZKOR_SECRETS_KEY` (bo'sh bo'lsa `ACCESS_TOKEN_KEY`), HKDF bilan
 * har maqsadga alohida. Kalit almashtirilsa: kuzatish havolalari ishlashda
 * davom etadi (xesh tokendan), lekin ochiq buyurtmalar uchun kod va token
 * QAYTA HOSIL QILINMAYDI — kalitni faol buyurtma yo'q paytda almashtiring.
 */

/** Kuzatish tokeni: 16 bayt = 128 bit (dizayn: «128 bitli token»). */
export const CITY_TRACKING_TOKEN_BYTES = 16;
/** base64url (paddingsiz) — 22 belgi. */
export const CITY_TRACKING_TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
/** Topshirish kodi — 4 raqam (dizayn). */
export const CITY_HANDOVER_CODE_DIGITS = 4;
/** Olish / qaytarish PIN'i — 6 raqam. */
export const CITY_PIN_DIGITS = 6;
/**
 * PIN urinishlari chegarasi — Q-27 tavsiyasi (5 xato → blok va
 * dispetcherga). Ega hali tasdiqlamagan; hisoblagich ustunlari va kuryer
 * endpointi — kuryer epigi (BE-04).
 */
export const CITY_PIN_ATTEMPTS_MAX_DEFAULT = 5;
/** Yorliq QR tokeni: 16 bayt, base64url (22 belgi; ustun varchar(64)). */
export const CITY_LABEL_QR_TOKEN_BYTES = 16;
/** Yorliqdagi QR matni: `ETL1:<token>` — kuryer ilovasi shu prefiksni taniydi. */
export const CITY_LABEL_QR_PREFIX = 'ETL1:';

/** `SecretCipher` (`libs/common/src/crypto`) uchun HKDF `info` — PIN'lar. */
export const CITY_PIN_CIPHER_INFO = 'elchi/tezkor/city-pin/v1';
const CITY_DERIVE_INFO = 'elchi/tezkor/city-secrets/v1';
/** Kalit manbai uchun eng kam uzunlik (`SecretCipher` bilan bir xil). */
export const CITY_SECRETS_MIN_SECRET_LENGTH = 32;

export type CityPinKind = 'pickup' | 'return';

export class CitySecretsKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CitySecretsKeyError';
  }
}

/** Master sir → HMAC kaliti (32 bayt). Qisqa / yo'q sir — xato. */
export function deriveCitySecretsKey(
  secret: string | null | undefined,
): Buffer {
  const trimmed = typeof secret === 'string' ? secret.trim() : '';
  if (trimmed.length < CITY_SECRETS_MIN_SECRET_LENGTH) {
    throw new CitySecretsKeyError(
      `Tezkor sir kaliti sozlanmagan yoki qisqa (kamida ${CITY_SECRETS_MIN_SECRET_LENGTH} belgi)`,
    );
  }
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(trimmed, 'utf8'),
      Buffer.alloc(0),
      CITY_DERIVE_INFO,
      32,
    ),
  );
}

const ORDER_ID_RE = /^[1-9]\d{0,18}$/;

function requireOrderId(orderId: string): string {
  const id = String(orderId ?? '');
  if (!ORDER_ID_RE.test(id)) {
    throw new Error(`city secrets: noto'g'ri order_id`);
  }
  return id;
}

const hmac = (key: Buffer, message: string): Buffer =>
  createHmac('sha256', key).update(message, 'utf8').digest();

/* ─── kuzatish tokeni ───────────────────────────────────────────────── */

/** Buyurtmaning kuzatish tokeni (128 bit, base64url) — kalitsiz taxmin qilib bo'lmaydi. */
export function deriveCityTrackingToken(key: Buffer, orderId: string): string {
  return hmac(key, `track:${requireOrderId(orderId)}`)
    .subarray(0, CITY_TRACKING_TOKEN_BYTES)
    .toString('base64url');
}

/** `tracking_token_hash` qiymati (sha256 hex, 64 belgi). */
export function hashCityTrackingToken(token: string): string {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

/** Ochiq yo'lga kelgan token shakli to'g'rimi (DB'ga bormasdan rad etish). */
export function isCityTrackingTokenFormat(value: unknown): value is string {
  return typeof value === 'string' && CITY_TRACKING_TOKEN_RE.test(value);
}

/* ─── topshirish kodi (4 raqam) ─────────────────────────────────────── */

/** Kalitdan hosil bo'lgan 4 xonali kod (har buyurtmaga o'zi, o'zgarmaydi). */
export function deriveCityHandoverCode(key: Buffer, orderId: string): string {
  const value = hmac(key, `handover:${requireOrderId(orderId)}`).readUInt32BE(
    0,
  );
  return String(value % 10 ** CITY_HANDOVER_CODE_DIGITS).padStart(
    CITY_HANDOVER_CODE_DIGITS,
    '0',
  );
}

/** `handover_code_hash`: `h1:` + HMAC hex (kalitsiz 10 000 variantni sanab bo'lmaydi). */
export function hashCityHandoverCode(
  key: Buffer,
  orderId: string,
  code: string,
): string {
  return `h1:${hmac(key, `handover-hash:${requireOrderId(orderId)}:${code}`).toString('hex')}`;
}

const HANDOVER_CODE_RE = new RegExp(`^\\d{${CITY_HANDOVER_CODE_DIGITS}}$`);

/** Kiritilgan kod saqlangan xeshga mosmi (vaqt bo'yicha teng solishtirish). */
export function verifyCityHandoverCode(
  key: Buffer,
  orderId: string,
  input: unknown,
  storedHash: string | null | undefined,
): boolean {
  if (typeof input !== 'string' || !HANDOVER_CODE_RE.test(input.trim())) {
    return false;
  }
  if (typeof storedHash !== 'string' || !storedHash.startsWith('h1:')) {
    return false;
  }
  const expected = Buffer.from(
    hashCityHandoverCode(key, orderId, input.trim()),
    'utf8',
  );
  const stored = Buffer.from(storedHash, 'utf8');
  return expected.length === stored.length && timingSafeEqual(expected, stored);
}

/* ─── PIN (6 raqam) ─────────────────────────────────────────────────── */

/** Juda oson PIN'lar (bir xil raqam, ketma-ketlik) — qayta tanlanadi. */
function isWeakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const digits = [...pin].map(Number);
  const step = digits[1] - digits[0];
  return (
    Math.abs(step) === 1 &&
    digits.every((digit, i) => i === 0 || digit - digits[i - 1] === step)
  );
}

/** Tasodifiy 6 xonali PIN (kriptografik `randomInt`). */
export function generateCityPin(
  random: (max: number) => number = (max) => randomInt(0, max),
): string {
  for (;;) {
    const pin = String(random(10 ** CITY_PIN_DIGITS)).padStart(
      CITY_PIN_DIGITS,
      '0',
    );
    if (!isWeakPin(pin)) return pin;
  }
}

/** PIN shifrmatni AAD'si — boshqa buyurtma / turga ko'chirilsa ochilmaydi. */
export function cityPinAad(orderId: string, kind: CityPinKind): string {
  return `elchi/tezkor/city_order/${requireOrderId(orderId)}/${kind}_pin`;
}

const PIN_RE = new RegExp(`^\\d{${CITY_PIN_DIGITS}}$`);

/** Kiritilgan PIN ochilgan PIN'ga tengmi (vaqt bo'yicha teng solishtirish). */
export function cityPinMatches(input: unknown, pin: string): boolean {
  if (typeof input !== 'string' || !PIN_RE.test(input.trim())) return false;
  const a = Buffer.from(input.trim(), 'utf8');
  const b = Buffer.from(String(pin), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ─── yorliq QR ─────────────────────────────────────────────────────── */

export function generateCityLabelQrToken(): string {
  return randomBytes(CITY_LABEL_QR_TOKEN_BYTES).toString('base64url');
}

export function cityLabelQrPayload(token: string): string {
  return `${CITY_LABEL_QR_PREFIX}${token}`;
}

/** QR matnidan token (prefiks va shakl to'g'ri bo'lsa), aks holda null. */
export function parseCityLabelQrPayload(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value.startsWith(CITY_LABEL_QR_PREFIX)) return null;
  const token = value.slice(CITY_LABEL_QR_PREFIX.length);
  return /^[A-Za-z0-9_-]{22}$/.test(token) ? token : null;
}

/** Ekranda / yorliqda buyurtma raqami: `ET-<order_id>`. */
export function cityOrderNumber(orderId: string | number): string {
  return `ET-${String(orderId)}`;
}

/* ─── urinishlar hisoblagichi (kod va PIN) ──────────────────────────── */

export interface CityCodeAttemptState {
  /** Shu paytgacha NOTO'G'RI urinishlar soni. */
  attempts: number;
  /** Blok vaqti (chegaraga yetgan) yoki null. */
  blocked_at: Date | null;
}

export type CityCodeAttemptResult =
  | { ok: true; attempts: number }
  | { ok: false; reason: 'blocked'; attempts: number; attempts_left: 0 }
  | {
      ok: false;
      reason: 'invalid';
      attempts: number;
      attempts_left: number;
      /** Shu urinish bilan blok tushdi (dispetcherga — E-13). */
      blocked_now: boolean;
    };

/**
 * Bitta urinishni qayd etadi (sof). Bloklangan — kod tekshirilmaydi ham.
 * To'g'ri kod hisoblagichni o'zgartirmaydi; noto'g'ri — +1, `max` ga
 * yetsa blok (`blocked_at = now`). `next` — DB'ga yoziladigan holat.
 */
export function registerCityCodeAttempt(
  state: CityCodeAttemptState,
  matched: boolean,
  max: number,
  now: Date,
): { result: CityCodeAttemptResult; next: CityCodeAttemptState } {
  const attempts = Math.max(0, Math.floor(Number(state.attempts) || 0));
  if (state.blocked_at || attempts >= max) {
    return {
      result: { ok: false, reason: 'blocked', attempts, attempts_left: 0 },
      next: { attempts, blocked_at: state.blocked_at ?? now },
    };
  }
  if (matched) {
    return {
      result: { ok: true, attempts },
      next: { attempts, blocked_at: null },
    };
  }
  const nextAttempts = attempts + 1;
  const blocked = nextAttempts >= max;
  return {
    result: {
      ok: false,
      reason: 'invalid',
      attempts: nextAttempts,
      attempts_left: Math.max(0, max - nextAttempts),
      blocked_now: blocked,
    },
    next: { attempts: nextAttempts, blocked_at: blocked ? now : null },
  };
}
