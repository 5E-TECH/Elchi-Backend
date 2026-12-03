/**
 * CARRIER «STATUS LUG'ATI» (Courier API natijasi, 2026-12-03).
 *
 * Tashqi yetkazuvchi (masalan Toshkent Pochta) `POST /orderstatus/update
 * { order_id, status }` da O'Z qiymatini yuboradi (`12`, `completed`,
 * `DELIVERED` …). Lug'at shu qiymatni (kichik harfda) Elchi amaliga
 * aylantiradi:
 *
 *   sold      — `order.sell`  (kuryer yetkazdi)
 *   cancelled — `order.cancel` (kuryer qaytardi)
 *   rollback  — `order.rollback_waiting` (YASHIRIN: akkauntda rollback
 *               ruxsati yoqilmagan bo'lsa ish vaqtida rad etiladi)
 *   ack       — qabul qilinadi, holat o'zgarmaydi (yetkazilmoqda)
 *
 * Har akkaunt o'z lug'atini oladi (`carrier_accounts.status_map`, migratsiya
 * 263). `null` — standart lug'at (`CARRIER_COURIER_STATUS_DEFAULTS`). Saqlangan
 * lug'at standartni TO'LIQ ALMASHTIRADI (qo'shmaydi): admin panel jadvalni
 * standart qiymatlar bilan ochadi va butun jadvalni saqlaydi — ro'yxatda
 * nima ko'rinsa, aynan o'sha ishlaydi.
 *
 * Bir manba: integration-service (admin `PATCH /admin/carriers/:id` tekshiruvi)
 * va gateway (`CarrierApiKeyGuard` principal'i, `courierStatusUpdate`).
 */

export const CARRIER_STATUS_MAP_ACTIONS = [
  'sold',
  'cancelled',
  'rollback',
  'ack',
] as const;

export type CarrierStatusMapAction =
  (typeof CARRIER_STATUS_MAP_ACTIONS)[number];

export type CarrierStatusMap = Readonly<Record<string, CarrierStatusMapAction>>;

/** Lug'atdagi qatorlar chegarasi. */
export const CARRIER_STATUS_MAP_MAX_ENTRIES = 50;
/** Kalit (ularning qiymati) uzunligi — trim va kichik harfdan keyin. */
export const CARRIER_STATUS_MAP_KEY_MAX_LENGTH = 32;

/**
 * Standart lug'at: Courier API raqamlari va Beepost so'zlari (saytlarga biz
 * yuboradigan qiymatlar bilan bir xil). Kalit kichik harfda.
 *
 * `returned` — «sotilgan posilka qayta kutishga qaytdi» (rollback): akkauntda
 * rollback ruxsati yoqilmagan bo'lsa rad etiladi.
 */
export const CARRIER_COURIER_STATUS_DEFAULTS: CarrierStatusMap = Object.freeze({
  '12': 'sold',
  '7': 'cancelled',
  '1': 'ack',
  completed: 'sold',
  delivered: 'sold',
  sold: 'sold',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  returned: 'rollback',
  pending: 'ack',
  waiting: 'ack',
});

const ACTIONS: ReadonlySet<string> = new Set(CARRIER_STATUS_MAP_ACTIONS);
// Boshqaruv belgilari (yangi qator, tab, NUL …) kalitda bo'lmasin.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

/** Kalitni Courier API tanasidagi kabi kanonik shaklga keltiradi. */
export const normalizeCarrierStatusKey = (key: string): string =>
  key.trim().toLowerCase();

/**
 * ADMIN TEKSHIRUVI (qat'iy): `null` — standart lug'at; obyekt — har kalit
 * 1–32 belgi (trim + kichik harf), qiymat ruxsat etilgan amal, ≤ 50 qator,
 * kanonik shaklda takrorlanmaydi. Bo'sh obyekt `null` ga aylanadi (bo'sh
 * lug'at hamma natijani rad etardi — standartga qaytamiz).
 *
 * Xato bo'lsa `errors` bo'sh emas, `map` — `null`.
 */
export function parseCarrierStatusMap(value: unknown): {
  map: CarrierStatusMap | null;
  errors: string[];
} {
  if (value === null) {
    return { map: null, errors: [] };
  }
  if (!isPlainObject(value)) {
    return {
      map: null,
      errors: [
        'status_map obyekt bo\'lishi kerak: { "ularning qiymati": "sold|cancelled|rollback|ack" } yoki null (standart lug\'at)',
      ],
    };
  }
  const entries = Object.entries(value);
  const errors: string[] = [];
  if (entries.length > CARRIER_STATUS_MAP_MAX_ENTRIES) {
    errors.push(
      `status_map ${CARRIER_STATUS_MAP_MAX_ENTRIES} ta qatordan oshmasin`,
    );
    return { map: null, errors };
  }
  // `Map` — `__proto__` / `constructor` kabi kalitlar prototipga tegmasin.
  const map = new Map<string, CarrierStatusMapAction>();
  for (const [rawKey, rawAction] of entries) {
    const key = normalizeCarrierStatusKey(rawKey);
    if (!key || key.length > CARRIER_STATUS_MAP_KEY_MAX_LENGTH) {
      errors.push(
        `status_map kaliti 1–${CARRIER_STATUS_MAP_KEY_MAX_LENGTH} belgi bo'lsin: "${rawKey.slice(0, 40)}"`,
      );
      continue;
    }
    if (CONTROL_CHARS.test(key)) {
      errors.push(`status_map kalitida boshqaruv belgisi bor: "${key}"`);
      continue;
    }
    if (typeof rawAction !== 'string' || !ACTIONS.has(rawAction)) {
      errors.push(
        `status_map["${key}"] noto'g'ri: ${CARRIER_STATUS_MAP_ACTIONS.join(', ')} dan biri bo'lsin`,
      );
      continue;
    }
    if (map.has(key)) {
      errors.push(
        `status_map da "${key}" takrorlangan (katta-kichik harf farqsiz)`,
      );
      continue;
    }
    map.set(key, rawAction as CarrierStatusMapAction);
  }
  if (errors.length) {
    return { map: null, errors };
  }
  return {
    map: map.size ? Object.freeze(Object.fromEntries(map)) : null,
    errors: [],
  };
}

/**
 * ISH VAQTIDAGI O'QISH (yumshoq, gateway principal'i): bazadan kelgan qiymat
 * yaroqsiz bo'lsa — yaroqsiz qatorlar tashlanadi; hech narsa qolmasa `null`
 * (standart lug'at). Hech qachon throw qilmaydi: lug'at buzilgani uchun
 * kompaniyaning BARCHA so'rovlari yiqilmasin.
 */
export function sanitizeCarrierStatusMap(
  value: unknown,
): CarrierStatusMap | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const map = new Map<string, CarrierStatusMapAction>();
  for (const [rawKey, rawAction] of Object.entries(value)) {
    if (map.size >= CARRIER_STATUS_MAP_MAX_ENTRIES) break;
    const key = normalizeCarrierStatusKey(rawKey);
    if (
      !key ||
      key.length > CARRIER_STATUS_MAP_KEY_MAX_LENGTH ||
      CONTROL_CHARS.test(key) ||
      typeof rawAction !== 'string' ||
      !ACTIONS.has(rawAction) ||
      map.has(key)
    ) {
      continue;
    }
    map.set(key, rawAction as CarrierStatusMapAction);
  }
  return map.size ? Object.freeze(Object.fromEntries(map)) : null;
}

/**
 * Lug'atdan amal (faqat O'Z kalitlari: `constructor`, `__proto__` kabi
 * qiymatlar prototipdan amal bo'lib qolmasin). Topilmasa `null`.
 */
export function lookupCarrierStatusAction(
  dictionary: CarrierStatusMap,
  key: string,
): CarrierStatusMapAction | null {
  if (!Object.prototype.hasOwnProperty.call(dictionary, key)) {
    return null;
  }
  const action = dictionary[key];
  return typeof action === 'string' && ACTIONS.has(action) ? action : null;
}
