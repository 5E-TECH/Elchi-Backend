import type { CityOrderCreateInput } from './city-order-input';

/** Gateway'dan keladigan aktor (JWT `sub`, rollar). */
export interface CityRequester {
  id?: string | number | null;
  roles?: string[] | null;
}

/**
 * Do'kon doirasi. Gateway TOKEN / a'zolikdan hal qiladi (tanadagi
 * `market_id` ga ishonilmaydi): yozish — bitta `market_id`; o'qish —
 * `market_id` yoki `market_ids` (2+ marketli operator).
 */
export interface CityScopePayload {
  market_id?: unknown;
  market_ids?: unknown;
  requester?: CityRequester | null;
  /** Gateway `Idempotency-Key` dan (`idem:<user>:<sha256>`). */
  request_id?: string;
}

export interface CityQuotePayload extends CityScopePayload {
  pickup_point_id?: unknown;
  dropoff?: { lat?: unknown; lng?: unknown } | null;
  size_class?: unknown;
  service_level?: unknown;
  payment_method?: unknown;
  /** Tovar summasi (naqdda COD komissiyasi asosi). */
  goods_total?: unknown;
}

export interface CityCreatePayload extends CityScopePayload {
  order?: CityOrderCreateInput | null;
}

export interface CityListPayload extends CityScopePayload {
  status?: unknown;
  from?: unknown;
  to?: unknown;
  search?: unknown;
  page?: unknown;
  limit?: unknown;
}

export interface CityOrderIdPayload extends CityScopePayload {
  id?: unknown;
}

export interface CityUpdatePayload extends CityOrderIdPayload {
  expected_version?: unknown;
  recipient?: {
    name?: unknown;
    phone?: unknown;
    phone2?: unknown;
    lang?: unknown;
  } | null;
  dropoff?: CityOrderCreateInput['dropoff'];
  courier_note?: unknown;
  comment?: unknown;
  items?: unknown;
  reason?: unknown;
}

export interface CityChangeDecisionPayload extends CityOrderIdPayload {
  change_id?: unknown;
}

export interface CityCancelPayload extends CityOrderIdPayload {
  expected_version?: unknown;
  reason_code?: unknown;
  comment?: unknown;
}
