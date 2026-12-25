/**
 * Buyurtma rollback (`POST /orders/rollback/:id`) — mashina o'qiydigan xato
 * kodlari va FE oynasida ko'rsatiladigan o'zbekcha matnlar (ega qarorlari
 * D1–D4, 2026-11-19).
 *
 * Bitta manba: `evaluateRollbackEligibility` (order-service) shu kodlarni
 * qaytaradi; endpoint ham, buyurtma ro'yxati / tafsilotidagi
 * `rollback: { allowed, code, message }` maydoni ham shu funksiyadan.
 */
export const ORDER_ROLLBACK_ERROR_CODES = {
  /** Rol rollback qila olmaydi (faqat superadmin, menejer, kuryer). */
  NOT_ALLOWED_ROLE: 'NOT_ALLOWED_ROLE',
  /** Buyurtma holati qaytariladigan holat emas. */
  STATUS_NOT_ROLLBACKABLE: 'STATUS_NOT_ROLLBACKABLE',
  /** Sotuv amali qaydi (`sold_at`) yo'q — kassa teskari yozilmaydi. */
  NO_SALE_RECORD: 'NO_SALE_RECORD',
  /** D3 — menejerda «sotish / bekor qilish» huquqi (`can_sell_cancel`) yo'q. */
  NO_PERMISSION: 'NO_PERMISSION',
  /** Menejer: buyurtma uning filialiga tegishli emas. */
  NOT_OWN_BRANCH: 'NOT_OWN_BRANCH',
  /** Kuryer: buyurtma unga biriktirilmagan. */
  NOT_OWN_ORDER: 'NOT_OWN_ORDER',
  /** D4 — bekor posilka filialdan / kuryerdan chiqib ketgan (jo'natilgan). */
  PARCEL_NOT_IN_BRANCH: 'PARCEL_NOT_IN_BRANCH',
  /** D2 — pul HQ'ga o'tgan / market to'langan / filial marketga to'lagan. */
  SUPERADMIN_ONLY: 'SUPERADMIN_ONLY',
  /** Kuryer pulni filialga topshirgan — kuryer o'zi qaytara olmaydi. */
  COURIER_REMITTED: 'COURIER_REMITTED',
  /** Daftar holati avtomatik teskari yozishga yaramaydi — buxgalteriya tuzatishi. */
  CORRECTION_REQUIRED: 'CORRECTION_REQUIRED',
  /** Qaror va yozish orasida holat o'zgardi (parallel to'lov / amal) — qayta urinish. */
  STATE_CHANGED: 'STATE_CHANGED',
  /** Noto'g'ri qaytarish maqsadi (`target_status`) yoki maqsad bu rolga yopiq. */
  INVALID_TARGET: 'INVALID_TARGET',
} as const;

export type OrderRollbackErrorCode =
  (typeof ORDER_ROLLBACK_ERROR_CODES)[keyof typeof ORDER_ROLLBACK_ERROR_CODES];

/** Har kod uchun standart matn (aniq sabab bo'lsa `message` uni almashtiradi). */
export const ORDER_ROLLBACK_MESSAGES: Record<OrderRollbackErrorCode, string> = {
  NOT_ALLOWED_ROLE:
    'Buyurtmani qaytarish faqat superadmin, menejer va kuryer uchun',
  STATUS_NOT_ROLLBACKABLE: 'Bu holatdagi buyurtmani qaytarib bo‘lmaydi',
  NO_SALE_RECORD:
    'Bu buyurtma sotish amali orqali sotilmagan (sotuv vaqti yo‘q) — rollback kassaga teskari yozuv qila olmaydi. Superadminga murojaat qiling',
  NO_PERMISSION:
    'Sizda buyurtmani sotish / bekor qilish huquqi yo‘q — qaytarish ham mumkin emas',
  NOT_OWN_BRANCH: 'Buyurtma sizning filialingizga tegishli emas',
  NOT_OWN_ORDER: 'Buyurtma sizga biriktirilmagan',
  PARCEL_NOT_IN_BRANCH:
    'Posilka filialdan jo‘natilgan (bekorlar paketi, pochta, bosh ofis yoki market) — qaytarib bo‘lmaydi',
  SUPERADMIN_ONLY: 'Faqat superadmin qaytara oladi',
  COURIER_REMITTED:
    'Pul filialga topshirilgan — buyurtmani menejer yoki superadmin qaytaradi',
  CORRECTION_REQUIRED:
    'Hisob-kitob holati avtomatik qaytarishga yaramaydi — buxgalteriya tuzatishi kerak',
  STATE_CHANGED: 'Rollback holati o‘zgargan — qayta urinib ko‘ring',
  INVALID_TARGET: 'Noto‘g‘ri qaytarish maqsadi',
};

/** Ro'yxat / tafsilotdagi `rollback` maydoni. */
export interface OrderRollbackEligibility {
  allowed: boolean;
  code: OrderRollbackErrorCode | null;
  message: string | null;
}

/**
 * Ega 2026-12-18 (qaytarish 3-bosqich): qaytarish SABABI MAJBURIY — yopiq
 * ro'yxat + «Boshqa» (matn majburiy). `POST /orders/rollback/:id` (sayt va
 * bot) `reason` kodini yuboradi; matn buyurtma tarixiga (jurnal `reason`)
 * va kassa tarixidagi qaytarish qatori izohiga yoziladi.
 *
 * Kargo (provayder) qaytarishi `order.rollback_waiting` ni to'g'ridan-to'g'ri
 * chaqiradi — u yerda sabab yo'q va talab qilinmaydi.
 */
export const ORDER_ROLLBACK_REASONS = {
  mistake: 'Adashib bosildi',
  wrong_order: "Boshqa buyurtma o'rniga bosildi",
  wrong_amount: "Summa yoki mahsulot noto'g'ri kiritildi",
  customer_changed_mind: "Mijoz fikrini o'zgartirdi",
  other: 'Boshqa',
} as const;

export type OrderRollbackReason = keyof typeof ORDER_ROLLBACK_REASONS;

export const ORDER_ROLLBACK_REASON_CODES = Object.keys(
  ORDER_ROLLBACK_REASONS,
) as OrderRollbackReason[];

/** «Boshqa» izohi: kamida / ko'pi bilan belgi (trim qilingan). */
export const ORDER_ROLLBACK_REASON_COMMENT_MIN = 3;
export const ORDER_ROLLBACK_REASON_COMMENT_MAX = 300;

export const ORDER_ROLLBACK_REASON_MESSAGES = {
  required: 'Qaytarish sababini tanlang',
  invalid: "Noto'g'ri qaytarish sababi",
  commentRequired: `«Boshqa» sababini yozing (kamida ${ORDER_ROLLBACK_REASON_COMMENT_MIN} belgi)`,
  commentTooLong: `Qaytarish izohi ${ORDER_ROLLBACK_REASON_COMMENT_MAX} belgidan oshmasin`,
} as const;

export interface ResolvedOrderRollbackReason {
  code: OrderRollbackReason;
  comment: string | null;
  /** Odam o'qiydigan matn: «Adashib bosildi», «Boshqa: …», «… — izoh». */
  text: string;
}

export type OrderRollbackReasonResult =
  | { ok: true; reason: ResolvedOrderRollbackReason }
  | { ok: false; message: string };

/**
 * `{ reason, reason_comment }` → tekshirilgan sabab. `reason` umuman yo'q —
 * `required` xatosi (chaqiruvchi sabab ixtiyoriy bo'lgan yo'lda buni o'zi
 * hal qiladi). Izoh har kodga ixtiyoriy, «Boshqa» da majburiy.
 */
export function resolveOrderRollbackReason(input: {
  reason?: unknown;
  reason_comment?: unknown;
}): OrderRollbackReasonResult {
  const raw =
    typeof input.reason === 'string' ? input.reason.trim().toLowerCase() : '';
  if (!raw) {
    return { ok: false, message: ORDER_ROLLBACK_REASON_MESSAGES.required };
  }
  if (!(ORDER_ROLLBACK_REASON_CODES as string[]).includes(raw)) {
    return { ok: false, message: ORDER_ROLLBACK_REASON_MESSAGES.invalid };
  }
  const code = raw as OrderRollbackReason;
  const comment =
    typeof input.reason_comment === 'string'
      ? input.reason_comment.replace(/\s+/g, ' ').trim()
      : '';
  if (comment.length > ORDER_ROLLBACK_REASON_COMMENT_MAX) {
    return {
      ok: false,
      message: ORDER_ROLLBACK_REASON_MESSAGES.commentTooLong,
    };
  }
  if (code === 'other' && comment.length < ORDER_ROLLBACK_REASON_COMMENT_MIN) {
    return {
      ok: false,
      message: ORDER_ROLLBACK_REASON_MESSAGES.commentRequired,
    };
  }
  const label = ORDER_ROLLBACK_REASONS[code];
  const text =
    code === 'other'
      ? `${label}: ${comment}`
      : comment
        ? `${label} — ${comment}`
        : label;
  return { ok: true, reason: { code, comment: comment || null, text } };
}

/**
 * Ega 2026-12-26 (EL-110850): sotilgan / to'langan buyurtma «Bekor
 * qilindi»ga qaytarilganda posilka HOZIR QAYERDA (`parcel_place`).
 *
 *   - `current` — hozirgi joyida qoladi (filial yoki kuryer; avvalgi
 *     xatti-harakat, sukut);
 *   - `hq` — posilka Bosh ofisda: holat yozilgan tranzaksiyada egalik HQ'ga
 *     o'tadi (Pochta → Rad etilgan → «Tezkor qabul» natijasi bilan bir xil),
 *     buyurtma darhol HQ «Marketga topshirish» ro'yxatiga tushadi.
 *
 * Faqat `target_status: cancelled` da ma'noli; `hq` ni faqat superadmin
 * tanlaydi (menejer / kuryer posilkani o'z qo'lidan Bosh ofisga «yozib»
 * yubora olmasin — u faqat skaner bilan qabulda o'tadi).
 */
export const ORDER_ROLLBACK_PARCEL_PLACES = ['current', 'hq'] as const;
export type OrderRollbackParcelPlace =
  (typeof ORDER_ROLLBACK_PARCEL_PLACES)[number];

export const ORDER_ROLLBACK_PARCEL_PLACE_MESSAGES = {
  invalid: "Noto'g'ri posilka joyi (ruxsat: current, hq)",
  cancelledOnly:
    'Posilka joyi faqat «Bekor qilindi»ga qaytarishda tanlanadi',
  superadminOnly: 'Posilkani «Bosh ofisda» deb faqat superadmin belgilay oladi',
} as const;

/**
 * Custody hodisasi va tarix qatori izohi (`hq` tanlanganda). Tarixdagi
 * tavsif shu jumladan boshlanadi.
 */
export const ORDER_ROLLBACK_PARCEL_HQ_NOTE =
  'Qaytarishda posilka Bosh ofisda deb belgilandi';

export type OrderRollbackParcelPlaceResult =
  | { ok: true; place: OrderRollbackParcelPlace }
  | { ok: false; message: string };

/**
 * `parcel_place` → tekshirilgan joy. Berilmagan (`undefined` / `null` / bo'sh)
 * — `current` (eski mijozlar, bot, kargo yo'li o'zgarmaydi). Katta-kichik harf
 * farqi yo'q.
 */
export function resolveOrderRollbackParcelPlace(
  value: unknown,
): OrderRollbackParcelPlaceResult {
  if (value === undefined || value === null) {
    return { ok: true, place: 'current' };
  }
  if (typeof value !== 'string') {
    return { ok: false, message: ORDER_ROLLBACK_PARCEL_PLACE_MESSAGES.invalid };
  }
  const raw = value.trim().toLowerCase();
  if (!raw) return { ok: true, place: 'current' };
  if (!(ORDER_ROLLBACK_PARCEL_PLACES as readonly string[]).includes(raw)) {
    return { ok: false, message: ORDER_ROLLBACK_PARCEL_PLACE_MESSAGES.invalid };
  }
  return { ok: true, place: raw as OrderRollbackParcelPlace };
}
