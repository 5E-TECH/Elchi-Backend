import { BadRequestException } from '@nestjs/common';
import {
  CARRIER_COURIER_STATUS_DEFAULTS,
  CancelReason,
  type CarrierStatusMap,
  type CarrierStatusMapAction,
  Order_status,
  lookupCarrierStatusAction,
} from '@app/common';
import { CarrierOrderStatus } from './dto/carrier.swagger.dto';

/**
 * COURIER API — NATIJA, PUL VA QARZ (2026-12-03, Toshkent Pochta).
 *
 * Toshkent Pochta Elchi'ni sayt sifatida ko'radi va saytlar bilan qaysi API
 * orqali ishlasa, bizga ham o'shani yuboradi. Bu Olcha platformasining
 * «Courier API» si (Alion `api.test1.uz` ham shu dasturda):
 *
 *   POST /auth/token          — token (bizda bor)
 *   POST /qrorder/find        — QR bo'yicha buyurtma (bizda bor)
 *   POST /orderstatus/update  — { order_id, status }: 1 = Yetkazilmoqda,
 *                                7 = Kuryer qaytardi, 12 = Kuryer yetkazdi
 *   POST /payment/update      — { order_id, amount, paid_at }
 *   POST /debt/update         — { amount, date }
 *
 * Olcha'ning ochiq swagger'ida faqat birinchi ikkitasi ko'rsatilgan, shuning
 * uchun «sotildi / bekor» bizga hech qachon yetib kelmasdi (2-dekabr logi:
 * 163 skan, 0 natija). Ega qarori: kompaniya bizga xuddi biz saytlarga
 * yuborgandek yuboradi — format bir xil. Saytga ketadigan qiymatlar ham shu
 * (`completed`, `cancelled`, `returned`, `pending` yoki raqamlar).
 */

/** Natija kodi → Elchi amali. `ack` — qabul qilinadi, holat o'zgarmaydi. */
export type CourierStatusAction = CarrierOrderStatus | 'ack';

/**
 * Standart lug'at: Courier API raqamlari va Beepost so'zlari (saytlarga biz
 * yuboradigan qiymatlar bilan bir xil). Kalit kichik harfda. Bitta manba —
 * `libs/common/src/integration/carrier-status-map.ts` (admin paneli ham shu
 * ro'yxatni ko'rsatadi).
 *
 * `returned` — Beepost'da «sotilgan posilka qayta kutishga qaytdi»
 * (rollback): akkauntda «Rollback ruxsati» yoqilmagan bo'lsa rad etiladi.
 *
 * AKKAUNT LUG'ATI (2026-12-03): admin `PATCH /admin/carriers/:id
 * { status_map }` bilan o'z lug'atini saqlasa (`request.carrier.status_map`),
 * u standartni TO'LIQ almashtiradi; `null` — shu standart.
 */
export const COURIER_STATUS_DEFAULTS: CarrierStatusMap =
  CARRIER_COURIER_STATUS_DEFAULTS;

const TO_COURIER_ACTION: Readonly<
  Record<CarrierStatusMapAction, CourierStatusAction>
> = {
  sold: CarrierOrderStatus.SOLD,
  cancelled: CarrierOrderStatus.CANCELLED,
  rollback: CarrierOrderStatus.ROLLBACK,
  ack: 'ack',
};

/** Xato matnida ko'rsatiladigan qiymatlar soni (akkaunt lug'ati). */
const CUSTOM_HINT_MAX = 12;

export const COURIER_STATUS_HINT =
  '12 — kuryer yetkazdi, 7 — kuryer qaytardi, 1 — yetkazilmoqda ' +
  '(yoki: completed, cancelled, pending)';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const scalar = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

export type ParsedCourierStatus = {
  orderId: string;
  /** Lug'at kaliti (kichik harf). */
  key: string;
  /** Kompaniya yuborgan qiymat — javobda o'sha turda qaytadi. */
  raw: string | number;
};

/** `{ order_id, status }` tanasini o'qiydi; xato — 400 (Olcha shaklida). */
export function parseCourierStatusBody(body: unknown): ParsedCourierStatus {
  const data = isRecord(body) ? body : {};
  const orderId = scalar(data.order_id);
  const status = scalar(data.status);
  if (!orderId || !status) {
    throw new BadRequestException(
      `order_id va status majburiy (${COURIER_STATUS_HINT})`,
    );
  }
  const raw =
    typeof data.status === 'number' ? data.status : String(data.status).trim();
  return { orderId, key: status.toLowerCase(), raw };
}

/**
 * Akkaunt lug'ati bo'lsa — xato matnida o'sha qiymatlar (rollback qatorlari
 * ko'rsatilmaydi: ruxsat yashirin), aks holda standart izoh.
 */
function statusHint(dictionary: CarrierStatusMap | null): string {
  if (!dictionary) {
    return COURIER_STATUS_HINT;
  }
  const keys = Object.keys(dictionary).filter(
    (key) => dictionary[key] !== 'rollback',
  );
  const shown = keys.slice(0, CUSTOM_HINT_MAX).join(', ');
  return keys.length > CUSTOM_HINT_MAX
    ? `qabul qilinadi: ${shown}, …`
    : `qabul qilinadi: ${shown || '—'}`;
}

/**
 * Lug'atdan amal; topilmasa — 400 (jim tashlanmaydi). `dictionary` — akkaunt
 * lug'ati (`request.carrier.status_map`); `null`/berilmagan — standart.
 * Faqat lug'atning O'Z kalitlari (`constructor` kabi qiymat prototipdan amal
 * bo'lib qolmaydi).
 */
export function courierStatusAction(
  key: string,
  dictionary: CarrierStatusMap | null = null,
): CourierStatusAction {
  const action = lookupCarrierStatusAction(
    dictionary ?? COURIER_STATUS_DEFAULTS,
    key,
  );
  if (!action) {
    throw new BadRequestException(
      `status qiymati noma'lum: ${key.slice(0, 40)} (${statusHint(dictionary)})`,
    );
  }
  return TO_COURIER_ACTION[action];
}

/**
 * Bekor sababi: Courier API'da sabab yo'q («kuryer qaytardi»). Kompaniya
 * `reason` (Elchi kodi) yuborsa — o'sha, aks holda `OTHER`.
 */
export function courierCancelReason(body: unknown): CancelReason {
  const reason = scalar(isRecord(body) ? body.reason : '').toUpperCase();
  return (Object.values(CancelReason) as string[]).includes(reason)
    ? (reason as CancelReason)
    : CancelReason.OTHER;
}

const STATUS_NAME_UZ: Readonly<Record<string, string>> = {
  [Order_status.WAITING]: 'Yetkazilmoqda',
  [Order_status.WAITING_CUSTOMER]: 'Mijoz kutilmoqda',
  [Order_status.SOLD]: 'Kuryer yetkazdi',
  [Order_status.PAID]: 'Kuryer yetkazdi',
  [Order_status.PARTLY_PAID]: 'Kuryer yetkazdi',
  [Order_status.CANCELLED]: 'Kuryer qaytardi',
  [Order_status.CANCELLED_SENT]: 'Kuryer qaytardi',
  [Order_status.RETURNED_TO_MARKET]: 'Kuryer qaytardi',
};

/** Courier API raqami (javob uchun): 1 / 7 / 12. */
const COURIER_CODE: Readonly<Record<string, number>> = {
  [Order_status.WAITING]: 1,
  [Order_status.WAITING_CUSTOMER]: 1,
  [Order_status.SOLD]: 12,
  [Order_status.PAID]: 12,
  [Order_status.PARTLY_PAID]: 12,
  [Order_status.CANCELLED]: 7,
  [Order_status.CANCELLED_SENT]: 7,
  [Order_status.RETURNED_TO_MARKET]: 7,
};

export type CourierStatusResult = {
  success: true;
  msg: string;
  data: {
    order_id: number | string;
    old_status: number | string;
    new_status: number | string;
    old_status_name: string;
    new_status_name: string;
  };
};

export const COURIER_STATUS_OK_MSG =
  "Ma'lumot qabul qilindi. Buyurtma holati muvaffaqiyatli o'zgartirildi.";
export const COURIER_STATUS_SAME_MSG =
  "Ma'lumot qabul qilindi. Buyurtma allaqachon shu holatda.";
export const COURIER_STATUS_ACK_MSG =
  "Ma'lumot qabul qilindi. Buyurtma yetkazilmoqda.";

/**
 * Courier API javobi (`StatusUpdateResponse`). Raqam yuborilgan bo'lsa holat
 * kodlari ham raqam (1 / 7 / 12), so'z yuborilgan bo'lsa — Elchi holati.
 */
export function courierStatusResponse(input: {
  orderId: string;
  raw: string | number;
  before: string;
  after: string;
  msg: string;
}): CourierStatusResult {
  const numeric =
    typeof input.raw === 'number' || /^\d+$/.test(String(input.raw));
  const code = (status: string): number | string =>
    numeric ? (COURIER_CODE[status] ?? status) : status;
  const orderId = /^\d{1,15}$/.test(input.orderId)
    ? Number(input.orderId)
    : input.orderId;
  return {
    success: true,
    msg: input.msg,
    data: {
      order_id: orderId,
      old_status: code(input.before),
      new_status: code(input.after),
      old_status_name: STATUS_NAME_UZ[input.before] ?? input.before,
      new_status_name: STATUS_NAME_UZ[input.after] ?? input.after,
    },
  };
}

/**
 * `/payment/update` va `/debt/update` — QABUL QILINADI, PULGA TEGMAYDI.
 *
 * Elchi'da pul kuryer kassasi orqali hisoblanadi (kompaniya topshirganini
 * Elchi xodimi qabul qiladi). Kompaniyaning bildirishi faqat jurnalga
 * yoziladi: avtomatik kassaga yozish — kompaniya o'zi «topshirdim» deb pulni
 * yopib qo'yishi bo'lardi. 404 qaytarmaymiz — ularning tizimi xato
 * ko'rsatmasin.
 */
export const COURIER_INFO_ACK_MSG =
  "Ma'lumot qabul qilindi. Elchi'da pul kuryer kassasi orqali hisoblanadi.";

export function parseCourierPaymentBody(body: unknown): {
  orderId: string;
  amount: number;
  paidAt: string | null;
} {
  const data = isRecord(body) ? body : {};
  const orderId = scalar(data.order_id);
  const amountRaw = scalar(data.amount);
  const amount = Number(amountRaw);
  if (!orderId || !amountRaw || !Number.isFinite(amount) || amount < 0) {
    throw new BadRequestException('order_id va amount majburiy');
  }
  return { orderId, amount, paidAt: scalar(data.paid_at) || null };
}

export function parseCourierDebtBody(body: unknown): {
  amount: number;
  date: string | null;
} {
  const data = isRecord(body) ? body : {};
  const amountRaw = scalar(data.amount);
  const amount = Number(amountRaw);
  if (!amountRaw || !Number.isFinite(amount) || amount < 0) {
    throw new BadRequestException('amount majburiy');
  }
  return { amount, date: scalar(data.date) || null };
}
