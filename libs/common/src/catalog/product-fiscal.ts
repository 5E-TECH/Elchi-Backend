/**
 * Elchi Tezkor (BE-02 PR-C, TZ M-18 «Mening tovarlarim») — mahsulotning
 * fiskal maydonlari (chek qatori uchun). Hammasi IXTIYORIY: maydon
 * berilmasa — o'zgarmaydi; `null` / `''` — tozalanadi (`has_marking`
 * bundan mustasno — faqat boolean). DB cheklovlari — migratsiya
 * 1716000000306 (`CHK_products_mxik_code`, `CHK_products_vat_rate`).
 */

export const PRODUCT_MXIK_CODE_RE = /^\d{17}$/;
/** Soliq klassifikatori o'lchov birligi kodi (raqam/harf, ≤ 16). */
export const PRODUCT_UNIT_CODE_RE = /^[A-Za-z0-9._-]{1,16}$/;
export const PRODUCT_FISCAL_FIELDS = [
  'mxik_code',
  'unit_code',
  'vat_rate',
  'has_marking',
] as const;

export interface ProductFiscalInput {
  mxik_code?: unknown;
  unit_code?: unknown;
  vat_rate?: unknown;
  has_marking?: unknown;
}

export interface ProductFiscalPatch {
  mxik_code?: string | null;
  unit_code?: string | null;
  vat_rate?: number | null;
  has_marking?: boolean;
}

export type ProductFiscalCheck =
  | { ok: true; value: ProductFiscalPatch }
  | { ok: false; field: string; message: string };

const isBlank = (value: unknown): boolean =>
  value === null || (typeof value === 'string' && value.trim() === '');

/** RMQ'dan raqamli satr ham kelishi mumkin (multipart forma). */
export function checkProductFiscalFields(
  input: ProductFiscalInput | null | undefined,
): ProductFiscalCheck {
  const value: ProductFiscalPatch = {};
  const mxik = input?.mxik_code;
  if (mxik !== undefined) {
    if (isBlank(mxik)) {
      value.mxik_code = null;
    } else {
      const text =
        typeof mxik === 'string' || typeof mxik === 'number'
          ? String(mxik).trim()
          : '';
      if (!PRODUCT_MXIK_CODE_RE.test(text)) {
        return {
          ok: false,
          field: 'mxik_code',
          message: 'MXIK (IKPU) kodi — 17 ta raqam',
        };
      }
      value.mxik_code = text;
    }
  }
  const unit = input?.unit_code;
  if (unit !== undefined) {
    if (isBlank(unit)) {
      value.unit_code = null;
    } else {
      const text =
        typeof unit === 'string' || typeof unit === 'number'
          ? String(unit).trim()
          : '';
      if (!PRODUCT_UNIT_CODE_RE.test(text)) {
        return {
          ok: false,
          field: 'unit_code',
          message:
            "O'lchov birligi kodi — 1…16 belgi (raqam, lotin harf, . _ -)",
        };
      }
      value.unit_code = text;
    }
  }
  const vat = input?.vat_rate;
  if (vat !== undefined) {
    if (isBlank(vat)) {
      value.vat_rate = null;
    } else {
      const number =
        typeof vat === 'number'
          ? vat
          : typeof vat === 'string' &&
              /^\d{1,3}(?:\.\d{1,2})?$/.test(vat.trim())
            ? Number(vat.trim())
            : NaN;
      if (
        !Number.isFinite(number) ||
        number < 0 ||
        number > 100 ||
        Math.round(number * 100) !== number * 100
      ) {
        return {
          ok: false,
          field: 'vat_rate',
          message: 'QQS stavkasi — 0…100 (ko‘pi bilan 2 kasr)',
        };
      }
      value.vat_rate = number;
    }
  }
  const marking = input?.has_marking;
  if (marking !== undefined) {
    if (marking === true || marking === 'true') value.has_marking = true;
    else if (marking === false || marking === 'false')
      value.has_marking = false;
    else {
      return {
        ok: false,
        field: 'has_marking',
        message: 'has_marking — true yoki false',
      };
    }
  }
  return { ok: true, value };
}
