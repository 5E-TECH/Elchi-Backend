import { Order_status } from '../../enums';
import {
  CANONICAL_SHIPMENT_STATUSES,
  StatusCatalogEntry,
  toStatusKey,
} from './status-catalog';

/**
 * HAMKOR TURI VA STATUS LUG'ATI (Integratsiyalar qayta dizayni, 3-bosqich,
 * 2026-12-03). Hamkor API'dan foydalanuvchi ikki xil hamkor bor:
 *
 *   `delivery_service` — «Biz yetkazamiz»: posilkani bizga topshiradigan
 *                        yetkazish xizmati (masalan Beepost);
 *   `marketplace`      — «Marketplace'lar»: ko'p sotuvchili maydon (masalan
 *                        Elchi Marketplace). Har sotuvchisi Elchi'da alohida
 *                        market.
 *
 * Ikkalasi bir xil Hamkor API (`/partner/*`) va bir xil `partners` jadvali —
 * tur faqat admin panelida qaysi tabda turishini belgilaydi.
 */
export const PARTNER_KINDS = ['delivery_service', 'marketplace'] as const;
export type PartnerKind = (typeof PARTNER_KINDS)[number];
export const DEFAULT_PARTNER_KIND: PartnerKind = 'delivery_service';

export const isPartnerKind = (value: unknown): value is PartnerKind =>
  typeof value === 'string' &&
  (PARTNER_KINDS as readonly string[]).includes(value);

/**
 * Chiquvchi `shipment.status_changed` webhookida HAQIQATAN yuboriladigan
 * `status` qiymatlari (order-service `resolveSyncAction` → shu kodlar;
 * docs/public/MARKETPLACE_API.md §6.5). Lug'at kalitlari FAQAT shulardan.
 *
 * `new`, `created` ATAYLAB YO'Q: ular webhook bo'lib ketmaydi — lug'atda
 * turishi operatorni «sozladim» deb chalg'itardi. `closed` 2026-12-09 dan
 * webhook bo'lib ketadi (tashqi yetkazib beruvchi «qaytdi» dedi —
 * order-service `markByProvider`), shu bois ro'yxatda.
 */
export const PARTNER_STATUS_MAP_CODES: readonly Order_status[] = Object.freeze([
  Order_status.RECEIVED,
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.RETURNED_TO_MARKET,
  Order_status.CLOSED,
]);

/** Admin ekrani uchun: kod, slug (`on_the_road`) va o'zbekcha ma'no. */
export const PARTNER_STATUS_MAP_CATALOG: readonly StatusCatalogEntry[] =
  Object.freeze(
    PARTNER_STATUS_MAP_CODES.map((code) =>
      CANONICAL_SHIPMENT_STATUSES.find((entry) => entry.code === code)!,
    ),
  );

/** Hamkor qiymatining eng katta uzunligi (belgi). */
export const PARTNER_STATUS_VALUE_MAX = 64;

export type PartnerStatusMap = Record<string, string>;

/**
 * Kalit sifatida ham haqiqiy kod (`on the road`), ham slug (`on_the_road`)
 * qabul qilinadi — dizayndagi jadval slug ko'rsatadi. Saqlanadigani HAR DOIM
 * kod: webhookdagi `status` maydoni aynan kod.
 */
const KEY_LOOKUP: ReadonlyMap<string, string> = new Map(
  PARTNER_STATUS_MAP_CODES.flatMap((code) => [
    [code, code] as const,
    [toStatusKey(code), code] as const,
  ]),
);

export type PartnerStatusMapResult =
  { ok: true; map: PartnerStatusMap | null } | { ok: false; message: string };

/**
 * Admin yuborgan lug'atni tekshiradi va saqlanadigan shaklga keltiradi.
 *
 *   - `null` / `undefined` / `{}` → `null` (lug'at yo'q = bugungi xatti-harakat);
 *   - kalit — faqat `PARTNER_STATUS_MAP_CODES` (yoki uning slug'i);
 *   - qiymat — satr yoki son, trim, 1..64 belgi; BO'SH qiymat qatori
 *     tashlab yuboriladi (ekranda «sozlanmagan» = bizning nom ketadi);
 *   - qiymatlar TAKRORLANMASIN: kiruvchi so'rovda ularning qiymatini bizning
 *     statusga qaytaramiz, takror qiymat qaysi statusga tegishli ekanini
 *     noaniq qiladi.
 */
export function normalizePartnerStatusMap(
  input: unknown,
): PartnerStatusMapResult {
  if (input === null || input === undefined) return { ok: true, map: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      message: 'status_map obyekt bo\'lishi kerak: { "<status>": "<qiymat>" }',
    };
  }
  const out: PartnerStatusMap = {};
  const owners = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(
    input as Record<string, unknown>,
  )) {
    const code = KEY_LOOKUP.get(String(rawKey).trim());
    if (!code) {
      return {
        ok: false,
        message:
          `status_map: noma'lum status «${rawKey}». Ruxsat etilgan: ` +
          PARTNER_STATUS_MAP_CODES.join(', '),
      };
    }
    if (rawValue === null || rawValue === undefined) continue;
    if (
      typeof rawValue !== 'string' &&
      !(typeof rawValue === 'number' && Number.isFinite(rawValue))
    ) {
      return {
        ok: false,
        message: `status_map: «${code}» qiymati satr yoki son bo'lishi kerak`,
      };
    }
    const value = String(rawValue).trim();
    if (!value) continue;
    if (value.length > PARTNER_STATUS_VALUE_MAX) {
      return {
        ok: false,
        message: `status_map: «${code}» qiymati ${PARTNER_STATUS_VALUE_MAX} belgidan oshmasin`,
      };
    }
    if (code in out) {
      // `on the road` va `on_the_road` birga yuborilgan.
      return {
        ok: false,
        message: `status_map: «${code}» ikki marta berilgan`,
      };
    }
    const owner = owners.get(value);
    if (owner) {
      return {
        ok: false,
        message: `status_map: «${value}» qiymati «${owner}» va «${code}» uchun takrorlangan — kiruvchi qiymatni bizning statusga aniq qaytarib bo'lmaydi`,
      };
    }
    owners.set(value, code);
    out[code] = value;
  }
  return { ok: true, map: Object.keys(out).length ? out : null };
}

/** Bazadan o'qilgan qiymat (jsonb) — obyekt bo'lmasa lug'at yo'q deb olinadi. */
const asMap = (map: unknown): PartnerStatusMap | null =>
  map && typeof map === 'object' && !Array.isArray(map)
    ? (map as PartnerStatusMap)
    : null;

/**
 * CHIQUVCHI: bizning status → hamkor qiymati. Lug'atda yozuv bo'lmasa `null`
 * (webhookka `partner_status` qo'shilmaydi — Beepost kabi lug'atsiz hamkor
 * uchun tana bayt-baytga o'zgarmaydi).
 */
export function toPartnerStatus(
  map: unknown,
  status: string | null | undefined,
): string | null {
  const dict = asMap(map);
  if (!dict || !status) return null;
  const value = dict[status];
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * KIRUVCHI: hamkor qiymati → bizning status. Lug'atda topilmasa qiymat
 * O'ZGARMASDAN qaytadi — keyingi tekshiruv bugungidek ishlaydi (noma'lum
 * qiymat o'sha xatoni oladi). Lug'at birinchi tekshiriladi: hamkor bizning
 * kod bilan bir xil so'zni boshqa ma'noda ishlatsa, uning ma'nosi ustun.
 */
export function fromPartnerStatus(map: unknown, value: unknown): unknown {
  const dict = asMap(map);
  if (!dict || (typeof value !== 'string' && typeof value !== 'number')) {
    return value;
  }
  const needle = String(value).trim();
  if (!needle) return value;
  for (const [code, theirs] of Object.entries(dict)) {
    if (typeof theirs === 'string' && theirs.trim() === needle) return code;
  }
  return value;
}
