import { Roles } from '../../enums';
import { COURIER_HOLD_DEADLINE_HOURS } from './courier-hold';

/**
 * «LIMITDAN OSHGANLAR» (ega 2026-12-23): bizning qo'limizda (kuryerda,
 * filialda, Bosh ofisda — pochtada ketayotgani ham) ruxsat etilgan muddatdan
 * ko'p turgan HAMMA ochiq buyurtma. «Kuryerdagi buyurtmalar» (onXzDc5n,
 * `courier_hold`) faqat kuryer qo'lidagini ko'rsatardi — ega: «filialdagilari
 * ham chiqishi kerak».
 *
 * `GET /orders?overdue=<soat>` (ro'yxat, Excel eksporti va holat sonlari bir
 * xil): qolgan filtrlar (market, filial, viloyat, kuryer, holat, sana,
 * qidiruv) bilan AND. `&holder=COURIER|BRANCH|HQ` — qayerda turgani.
 *
 * QAYSI BUYURTMA «OCHIQ»: custody egasi bizda (`holder_type` HQ / BRANCH /
 * COURIER — marketga topshirilgani `MARKET` kirmaydi), o'chirilmagan, holat
 * `OVERDUE_STATUSES` dan biri: qabul qilingan, yo'lda, kutilmoqda, mijoz
 * kutilmoqda, bekor (hali marketga topshirilmagan), bekor — jo'natilgan.
 * Yangi / yaratilgan (hali qabul qilinmagan — market qo'lida), sotilgan,
 * to'langan, yopilgan — YO'Q.
 *
 * SOAT QACHONDAN: `last_handover_at` — buyurtma hozirgi joyiga (kuryer,
 * filial, HQ) o'tgan payt: qabul, paket qabuli, kuryerga topshirish har
 * birida yangilanadi (kuryerdagi soat bilan bir xil manba). Bo'sh bo'lsa
 * (eski yozuv) — yaratilgan payt. Kalendar soat.
 *
 * MUDDAT: kodda yagona muddat — kuryer muddati 48 soat
 * (`COURIER_HOLD_DEADLINE_HOURS`); filial va HQ uchun alohida muddat yo'q,
 * shuning uchun «limit» hamma joyda 48 soat. Foydalanuvchi 24 / 48 / 72 soat
 * tanlaydi; boshqa qiymat — 400.
 */
export const ORDER_OVERDUE_HOURS = [24, 48, 72] as const;
export type OrderOverdueHours = (typeof ORDER_OVERDUE_HOURS)[number];

/** Sukut (FE tugmasi shu bilan ochadi) — kuryer muddati. */
export const ORDER_OVERDUE_DEFAULT_HOURS: OrderOverdueHours =
  COURIER_HOLD_DEADLINE_HOURS;

/** Qayerda turgani (`holder`): kuryerda / filialda / Bosh ofisda. */
export const ORDER_OVERDUE_HOLDERS = ['COURIER', 'BRANCH', 'HQ'] as const;
export type OrderOverdueHolder = (typeof ORDER_OVERDUE_HOLDERS)[number];

/** Ochiq (bizning qo'limizdagi) holatlar — DB ENUM qiymatlari. */
export const ORDER_OVERDUE_STATUSES = Object.freeze([
  'received',
  'on the road',
  'waiting',
  'waiting_customer',
  'cancelled',
  'cancelled (sent)',
] as const);

/**
 * Kim ko'radi (doira — GET /orders ning odatdagi doirasi): superadmin / admin —
 * hammasi; menejer — o'z filiali; logist — o'z viloyatlari; kuryer — o'zi;
 * market — o'z buyurtmalari. Registrator, operatorlar, investor, mijoz — 403.
 */
export const ORDER_OVERDUE_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.MANAGER,
  Roles.LOGIST,
  Roles.COURIER,
  Roles.MARKET,
]);

export const ORDER_OVERDUE_FORBIDDEN_MESSAGE =
  "Limitdan oshgan buyurtmalarni ko'rishga ruxsat yo'q";

export function canViewOrderOverdue(
  roles: readonly string[] | undefined,
): boolean {
  const list = (roles ?? []).map((role) => String(role).trim().toLowerCase());
  return ORDER_OVERDUE_ROLES.some((role) => list.includes(role));
}

const firstOf = (value: unknown): string => {
  const raw: unknown = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' || typeof raw === 'number'
    ? String(raw).trim()
    : '';
};

/**
 * `?overdue=` — bo'sh: filtr yo'q (`null`); `24` / `48` / `72` (ixtiyoriy
 * `h` qo'shimchasi bilan) — soat; boshqasi — `invalid` (gateway 400).
 */
export function parseOrderOverdueHours(value: unknown): {
  hours: OrderOverdueHours | null;
  invalid: boolean;
} {
  const text = firstOf(value).toLowerCase().replace(/h$/, '');
  if (!text) return { hours: null, invalid: false };
  const hours = Number(text);
  return /^\d+$/.test(text) &&
    (ORDER_OVERDUE_HOURS as readonly number[]).includes(hours)
    ? { hours: hours as OrderOverdueHours, invalid: false }
    : { hours: null, invalid: true };
}

/**
 * `?holder=` — bo'sh: hammasi; `COURIER` / `BRANCH` / `HQ` (katta-kichik
 * harf farqsiz, vergul bilan bir nechtasi); boshqasi — `invalid`.
 */
export function parseOrderOverdueHolders(value: unknown): {
  holders: OrderOverdueHolder[];
  invalid: string[];
} {
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((item) =>
      typeof item === 'string' || typeof item === 'number'
        ? String(item).split(',')
        : [],
    )
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  const holders: OrderOverdueHolder[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    if ((ORDER_OVERDUE_HOLDERS as readonly string[]).includes(part)) {
      if (!holders.includes(part as OrderOverdueHolder)) {
        holders.push(part as OrderOverdueHolder);
      }
    } else {
      invalid.push(part);
    }
  }
  return { holders, invalid };
}
