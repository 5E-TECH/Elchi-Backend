import { RpcException } from '@nestjs/microservices';
import {
  CITY_COURIER_NOTE_MAX,
  CITY_FEE_PAYERS,
  CITY_GEO_SOURCES,
  CITY_MAX_DECLARED_VALUE,
  CITY_ON_FAIL_POLICIES,
  CITY_PILOT_PAYMENT_METHODS,
  CITY_RECIPIENT_LANGS,
  CITY_SERVICE_LEVELS,
  CITY_SIZE_CLASSES,
  TEZKOR_CITY_ORDER_ERROR_CODES as CODES,
  normalizeUzPhone,
  type CityFeePayer,
  type CityGeoSource,
  type CityOnFailPolicy,
  type CityPaymentMethod,
  type CityRecipientLang,
  type CityServiceLevel,
  type CitySizeClass,
} from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon buyurtmasi kirishini tekshirish va
 * normallashtirish (sof funksiyalar). Gateway DTO (class-validator) birinchi
 * darvoza; bu yer — RMQ'dan to'g'ridan-to'g'ri kelgan va qoralamadan
 * yuborilgan (`draft_submit`) kirish uchun ham yagona qoida.
 */

export const CITY_ITEMS_MAX = 100;
export const CITY_ITEM_QUANTITY_MAX = 10_000;
export const CITY_COMMENT_MAX = 1_000;
export const CITY_MARKET_ORDER_REF_MAX = 64;
export const CITY_RECIPIENT_NAME_MAX = 128;
export const CITY_ADDRESS_MAX = 500;
export const CITY_CANCEL_REASON_MAX = 500;

export function cityFail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

export function cityBadInput(field: string, message?: string): never {
  return cityFail(400, message ?? `${field} noto'g'ri`, { field });
}

export interface CityItemInput {
  product_id?: unknown;
  name?: unknown;
  quantity?: unknown;
  unit_price?: unknown;
  mxik_code?: unknown;
  unit_code?: unknown;
  vat_rate?: unknown;
  marking_code?: unknown;
  is_discount_line?: unknown;
}

export interface CityOrderItem {
  product_id: string | null;
  product_name: string;
  quantity: number;
  unit_price: number;
  /** Chegirma qatorida manfiy. */
  line_total: number;
  mxik_code: string | null;
  unit_code: string | null;
  vat_rate: number | null;
  marking_code: string | null;
  is_discount_line: boolean;
}

/** `POST /tezkor/orders` / qoralama payload'i (xom). */
export interface CityOrderCreateInput {
  quote_id?: unknown;
  pickup_point_id?: unknown;
  service_level?: unknown;
  size_class?: unknown;
  is_food?: unknown;
  is_fragile?: unknown;
  keep_upright?: unknown;
  can_open?: unknown;
  courier_note?: unknown;
  market_order_ref?: unknown;
  comment?: unknown;
  recipient?: {
    name?: unknown;
    phone?: unknown;
    phone2?: unknown;
    lang?: unknown;
  } | null;
  dropoff?: {
    lat?: unknown;
    lng?: unknown;
    address?: unknown;
    landmark?: unknown;
    entrance?: unknown;
    floor?: unknown;
    apartment?: unknown;
    intercom?: unknown;
    geo_source?: unknown;
  } | null;
  payment_method?: unknown;
  fee_payer?: unknown;
  declared_value?: unknown;
  on_fail?: unknown;
  prohibited_confirmed?: unknown;
  items?: unknown;
}

export interface CityOrderCreateData {
  quote_id: string | null;
  pickup_point_id: string;
  service_level: CityServiceLevel;
  size_class: CitySizeClass;
  is_food: boolean;
  is_fragile: boolean;
  keep_upright: boolean;
  can_open: boolean;
  courier_note: string | null;
  market_order_ref: string | null;
  comment: string | null;
  recipient: {
    name: string;
    phone: string;
    phone2: string | null;
    lang: CityRecipientLang;
  };
  dropoff: {
    lat: number;
    lng: number;
    address: string;
    landmark: string | null;
    entrance: string | null;
    floor: string | null;
    apartment: string | null;
    intercom: string | null;
    geo_source: CityGeoSource;
  };
  payment_method: CityPaymentMethod;
  fee_payer: CityFeePayer;
  /** Faqat `prepaid` da kiritiladi; naqdda — tovar summasi. */
  declared_value: number | null;
  on_fail: CityOnFailPolicy;
  items: CityOrderItem[];
}

const ID_RE = /^[1-9]\d{0,18}$/;
const MXIK_RE = /^\d{17}$/;

export const isCityId = (value: unknown): value is string =>
  (typeof value === 'string' || typeof value === 'number') &&
  ID_RE.test(String(value));

export function cityId(value: unknown, field: string): string {
  if (!isCityId(value)) cityBadInput(field);
  return String(value);
}

export function cityText(
  value: unknown,
  field: string,
  max: number,
  required: true,
): string;
export function cityText(
  value: unknown,
  field: string,
  max: number,
  required?: false,
): string | null;
export function cityText(
  value: unknown,
  field: string,
  max: number,
  required = false,
): string | null {
  if (value === null || value === undefined) {
    return required ? cityBadInput(field, `${field} majburiy`) : null;
  }
  if (typeof value !== 'string') return cityBadInput(field);
  const text = value.trim();
  if (!text) {
    return required ? cityBadInput(field, `${field} majburiy`) : null;
  }
  if (text.length > max) {
    return cityBadInput(field, `${field} juda uzun (≤ ${max})`);
  }
  return text;
}

const bool = (value: unknown, field: string): boolean => {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') return cityBadInput(field);
  return value;
};

function oneOf<T extends string>(
  value: unknown,
  list: readonly T[],
  field: string,
  fallback?: T,
): T {
  if ((value === undefined || value === null) && fallback !== undefined) {
    return fallback;
  }
  if (
    typeof value !== 'string' ||
    !(list as readonly string[]).includes(value)
  ) {
    return cityBadInput(field);
  }
  return value as T;
}

/** So'm, 2 kasr: chekli, ≥ 0. */
export function cityMoney(value: unknown, field: string): number {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num) || num < 0) {
    return cityBadInput(field);
  }
  return Math.round(num * 100) / 100;
}

export function cityCoord(
  value: unknown,
  field: string,
  limit: number,
): number {
  const num = typeof value === 'string' ? Number(value) : value;
  if (
    typeof num !== 'number' ||
    !Number.isFinite(num) ||
    Math.abs(num) > limit
  ) {
    return cityBadInput(field);
  }
  return Math.round(num * 1e6) / 1e6;
}

export function cityPhone(value: unknown, field: string): string {
  const phone = normalizeUzPhone(value);
  if (!phone) return cityBadInput(field, `${field}: +998XXXXXXXXX`);
  return phone;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Tovar qatorlari (M-03): ≥ 1 oddiy qator; naqdda MXIK majburiy (chek). */
export function normalizeCityItems(
  raw: unknown,
  paymentMethod: CityPaymentMethod,
): CityOrderItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return cityBadInput('items', 'Kamida bitta tovar qatori kerak');
  }
  if (raw.length > CITY_ITEMS_MAX) {
    return cityBadInput('items', `Tovar qatorlari ≤ ${CITY_ITEMS_MAX}`);
  }
  const items = raw.map((value, index): CityOrderItem => {
    const item = (value ?? {}) as CityItemInput;
    const field = (name: string) => `items[${index}].${name}`;
    const isDiscount = bool(item.is_discount_line, field('is_discount_line'));
    const quantity = Number(item.quantity);
    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > CITY_ITEM_QUANTITY_MAX
    ) {
      cityBadInput(field('quantity'));
    }
    const unitPrice = cityMoney(item.unit_price, field('unit_price'));
    const rawMxik: unknown = item.mxik_code;
    const mxik =
      rawMxik === undefined || rawMxik === null || rawMxik === ''
        ? null
        : typeof rawMxik === 'string' || typeof rawMxik === 'number'
          ? String(rawMxik).trim()
          : cityBadInput(field('mxik_code'), 'MXIK kodi 17 raqam');
    if (mxik !== null && !MXIK_RE.test(mxik)) {
      cityBadInput(field('mxik_code'), 'MXIK kodi 17 raqam');
    }
    if (mxik === null && !isDiscount && paymentMethod === 'cash') {
      cityBadInput(
        field('mxik_code'),
        'Naqd to‘lovda MXIK kodi majburiy (chek)',
      );
    }
    let vatRate: number | null = null;
    if (item.vat_rate !== undefined && item.vat_rate !== null) {
      vatRate = cityMoney(item.vat_rate, field('vat_rate'));
      if (vatRate > 100) cityBadInput(field('vat_rate'));
    }
    const lineAbs = round2(quantity * unitPrice);
    return {
      product_id:
        item.product_id === undefined || item.product_id === null
          ? null
          : cityId(item.product_id, field('product_id')),
      product_name: cityText(item.name, field('name'), 255, true),
      quantity,
      unit_price: unitPrice,
      line_total: isDiscount ? -lineAbs : lineAbs,
      mxik_code: mxik,
      unit_code: cityText(item.unit_code, field('unit_code'), 16),
      vat_rate: vatRate,
      marking_code: cityText(item.marking_code, field('marking_code'), 128),
      is_discount_line: isDiscount,
    };
  });
  if (!items.some((item) => !item.is_discount_line)) {
    cityBadInput('items', 'Kamida bitta tovar (chegirma emas) qatori kerak');
  }
  if (cityItemsTotal(items) < 0) {
    cityBadInput('items', 'Chegirma tovar summasidan katta');
  }
  return items;
}

/** Tovar summasi (chegirmalar ayirilgan), so'm. */
export function cityItemsTotal(items: readonly CityOrderItem[]): number {
  return round2(items.reduce((sum, item) => sum + item.line_total, 0));
}

/** Kirish → toza ma'lumot. `prohibited_confirmed: true` majburiy. */
export function normalizeCityOrderCreate(
  input: CityOrderCreateInput | null | undefined,
): CityOrderCreateData {
  const source = input ?? {};
  const paymentMethod = oneOf(
    source.payment_method,
    CITY_PILOT_PAYMENT_METHODS,
    'payment_method',
  );
  if (source.prohibited_confirmed !== true) {
    cityBadInput(
      'prohibited_confirmed',
      'Taqiqlangan tovar yo‘qligini tasdiqlang',
    );
  }
  const recipient = source.recipient ?? {};
  const dropoff = source.dropoff ?? {};
  const phone = cityPhone(recipient.phone, 'recipient.phone');
  const phone2 =
    recipient.phone2 === undefined ||
    recipient.phone2 === null ||
    recipient.phone2 === ''
      ? null
      : cityPhone(recipient.phone2, 'recipient.phone2');
  let declared: number | null = null;
  if (source.declared_value !== undefined && source.declared_value !== null) {
    declared = cityMoney(source.declared_value, 'declared_value');
  }
  return {
    quote_id:
      typeof source.quote_id === 'string' && source.quote_id.trim()
        ? source.quote_id.trim()
        : null,
    pickup_point_id: cityId(source.pickup_point_id, 'pickup_point_id'),
    service_level: oneOf(
      source.service_level,
      CITY_SERVICE_LEVELS,
      'service_level',
      'standard',
    ),
    size_class: oneOf(source.size_class, CITY_SIZE_CLASSES, 'size_class'),
    is_food: bool(source.is_food, 'is_food'),
    is_fragile: bool(source.is_fragile, 'is_fragile'),
    keep_upright: bool(source.keep_upright, 'keep_upright'),
    can_open: bool(source.can_open, 'can_open'),
    courier_note: cityText(
      source.courier_note,
      'courier_note',
      CITY_COURIER_NOTE_MAX,
    ),
    market_order_ref: cityText(
      source.market_order_ref,
      'market_order_ref',
      CITY_MARKET_ORDER_REF_MAX,
    ),
    comment: cityText(source.comment, 'comment', CITY_COMMENT_MAX),
    recipient: {
      name: cityText(
        recipient.name,
        'recipient.name',
        CITY_RECIPIENT_NAME_MAX,
        true,
      ),
      phone,
      phone2,
      lang: oneOf(recipient.lang, CITY_RECIPIENT_LANGS, 'recipient.lang', 'uz'),
    },
    dropoff: {
      lat: cityCoord(dropoff.lat, 'dropoff.lat', 90),
      lng: cityCoord(dropoff.lng, 'dropoff.lng', 180),
      address: cityText(
        dropoff.address,
        'dropoff.address',
        CITY_ADDRESS_MAX,
        true,
      ),
      landmark: cityText(
        dropoff.landmark,
        'dropoff.landmark',
        CITY_ADDRESS_MAX,
      ),
      entrance: cityText(dropoff.entrance, 'dropoff.entrance', 16),
      floor: cityText(dropoff.floor, 'dropoff.floor', 16),
      apartment: cityText(dropoff.apartment, 'dropoff.apartment', 16),
      intercom: cityText(dropoff.intercom, 'dropoff.intercom', 32),
      geo_source: oneOf(
        dropoff.geo_source,
        CITY_GEO_SOURCES,
        'dropoff.geo_source',
        'pin',
      ),
    },
    payment_method: paymentMethod,
    fee_payer: oneOf(source.fee_payer, CITY_FEE_PAYERS, 'fee_payer'),
    declared_value: paymentMethod === 'prepaid' ? declared : null,
    on_fail: oneOf(
      source.on_fail,
      CITY_ON_FAIL_POLICIES,
      'on_fail',
      'return_same_day',
    ),
    items: normalizeCityItems(source.items, paymentMethod),
  };
}

/* ─── pul: COD, e'lon qilingan qiymat, limitlar ─────────────────────── */

export interface CityOrderMoney {
  goods_total: number;
  cod_amount: number;
  declared_value: number;
}

/**
 * - naqd: COD = tovar summasi (+ oluvchi to'lasa yetkazish haqi);
 *   e'lon qilingan qiymat = tovar summasi;
 * - oldindan to'langan: COD = oluvchi to'lasa yetkazish haqi, aks holda 0;
 *   e'lon qilingan qiymat — kiritilgani yoki tovar summasi.
 * COD va e'lon qilingan qiymat ≤ 5 000 000 (T-01).
 */
export function computeCityOrderMoney(input: {
  items: readonly CityOrderItem[];
  paymentMethod: CityPaymentMethod;
  feePayer: CityFeePayer;
  declaredValue: number | null;
  fee: number;
}): CityOrderMoney {
  const goods = cityItemsTotal(input.items);
  const recipientFee = input.feePayer === 'recipient' ? input.fee : 0;
  const cod =
    input.paymentMethod === 'cash'
      ? round2(goods + recipientFee)
      : recipientFee;
  const declared =
    input.paymentMethod === 'cash' ? goods : (input.declaredValue ?? goods);
  if (cod > CITY_MAX_DECLARED_VALUE) {
    cityFail(409, `COD ${CITY_MAX_DECLARED_VALUE} so‘mdan oshmasin`, {
      code: CODES.COD_LIMIT_EXCEEDED,
      max: CITY_MAX_DECLARED_VALUE,
    });
  }
  if (declared > CITY_MAX_DECLARED_VALUE) {
    cityFail(
      409,
      `E'lon qilingan qiymat ${CITY_MAX_DECLARED_VALUE} so‘mdan oshmasin`,
      {
        code: CODES.DECLARED_VALUE_LIMIT_EXCEEDED,
        max: CITY_MAX_DECLARED_VALUE,
      },
    );
  }
  return { goods_total: goods, cod_amount: cod, declared_value: declared };
}

/** COD komissiyasi asosi — naqdda tovar summasi, oldindan to'langanda 0. */
export const cityCodCommissionBase = (
  paymentMethod: CityPaymentMethod,
  items: readonly CityOrderItem[],
): number => (paymentMethod === 'cash' ? cityItemsTotal(items) : 0);
