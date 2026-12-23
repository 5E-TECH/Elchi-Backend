/**
 * ELCHI TEZKOR — YORLIQ VA OLUVCHI QIDIRUVI (BE-02 PR-C; TZ M-15, M-03).
 *
 * Yorliq (M-15): `GET /tezkor/orders/:id/label?format=` va ommaviy
 * `GET /tezkor/orders/labels?ids=&format=`. Ma'lumot — order-service
 * (`order.city.label_data`, do'kon doirasida, begona id — 404), PDF —
 * gateway (pdfkit + QR, Manrope/Noto shriftlari `@app/report-kit/pdf`).
 * Yorliqda: `ET-<id>` raqami, QR (`ETL1:<label_qr_token>`), oluvchi ismi,
 * olish → topshirish qisqa manzili va tumani, o'lcham, COD, do'kon raqami,
 * sana. Oluvchi telefoni va kodlar yorliqqa CHIQMAYDI (paket ustida
 * ochiq yotadi).
 *
 * Oluvchi qidiruvi (M-03): `GET /tezkor/recipients/lookup?phone=` — FAQAT
 * shu do'konning o'z Tezkor buyurtmalaridan: ism, oxirgi manzil, til.
 */

export const CITY_LABEL_FORMATS = ['a6', '58', '80'] as const;
export type CityLabelFormat = (typeof CITY_LABEL_FORMATS)[number];
export const CITY_LABEL_FORMAT_DEFAULT: CityLabelFormat = 'a6';
/** Ommaviy yorliq: bitta so'rovda ko'pi bilan. */
export const CITY_LABEL_BULK_MAX = 50;

export const isCityLabelFormat = (value: unknown): value is CityLabelFormat =>
  typeof value === 'string' &&
  (CITY_LABEL_FORMATS as readonly string[]).includes(value);

/** `order.city.label_data` javobining bitta elementi. */
export interface CityLabelData {
  order_id: string;
  /** `ET-<order_id>`. */
  order_number: string;
  /** QR matni (`ETL1:<token>`). */
  qr_payload: string;
  market_id: string;
  market_order_ref: string | null;
  recipient_name: string;
  dropoff_address: string;
  dropoff_district_id: string | null;
  pickup_name: string | null;
  pickup_address: string | null;
  size_class: string;
  service_level: string;
  cod_amount: number;
  created_at: string;
}

/** Qidiruv: telefon bo'yicha nechta oxirgi har xil oluvchi (ism + manzil). */
export const CITY_RECIPIENT_LOOKUP_LIMIT = 5;
/** Qidiruv faqat shuncha kunlik buyurtmalardan (eski manzil — eskirgan). */
export const CITY_RECIPIENT_LOOKUP_DAYS = 365;

export interface CityRecipientLookupItem {
  recipient_name: string;
  recipient_lang: string;
  dropoff_address: string;
  dropoff_landmark: string | null;
  entrance: string | null;
  floor: string | null;
  apartment: string | null;
  intercom: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  dropoff_district_id: string | null;
  last_order_at: string;
}
