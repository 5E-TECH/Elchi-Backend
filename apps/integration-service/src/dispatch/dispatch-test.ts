import type { DispatchConfig } from '../entities/external-integration.entity';
import type { DispatchParcel } from './dispatch-templates';

/**
 * «SINOV POSILKASI BILAN TEKSHIRISH» (dizayn `carrier2-new` 6-belgi): sinov
 * rejimida kompaniyaga BITTA sintetik posilka yuborib, javob va kuzatuv
 * raqamini ko'rsatish. Elchi buyurtmasi YARATILMAYDI, hech narsa saqlanmaydi.
 *
 * Bu fayl sof funksiyalar (tarmoq, baza yo'q): sintetik posilka, «sinov
 * manzili asosiysi bilan bir xilmi» tekshiruvi va javob parchasini sirsiz
 * qilish. Tarmoq — `IntegrationServiceService.testDispatchParcel`.
 */

/** Sinov posilkasi raqami prefiksi — kompaniya tomonida ham ajralib tursin. */
export const DISPATCH_TEST_ORDER_PREFIX = 'elchi-test-';

/** Javob parchasi (UI ga) — shuncha belgidan oshmaydi. */
export const DISPATCH_TEST_EXCERPT_MAX = 2000;

const text = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const s = String(value).trim();
  return s ? s : null;
};

/**
 * Sintetik posilka. Qabul qiluvchi — jo'natuvchining o'zi (telefon va
 * SOATO): sinov serverida ham manzil haqiqiy ko'rinsin, begona odamga
 * hech narsa bormasin. COD 0 — pul yig'ilmaydi.
 */
export function buildTestParcel(
  cfg: DispatchConfig,
  nowMs = Date.now(),
): DispatchParcel {
  const sender = cfg.sender ?? {};
  const id = `${DISPATCH_TEST_ORDER_PREFIX}${nowMs.toString(36)}`;
  return {
    order_id: id,
    order_number: id,
    customer_name: 'Elchi sinov posilkasi',
    customer_phone: text(sender.phone),
    extra_phone: null,
    address: text(sender.address) ?? 'Sinov manzili',
    region_soato: text(sender.region_soato),
    region_name: null,
    district_soato: text(sender.district_soato),
    district_name: null,
    delivery_type: 'home',
    cod_amount: 0,
    total_price: 1000,
    items: [{ name: 'Sinov posilkasi', quantity: 1 }],
    comment: 'Elchi sinov posilkasi — yetkazilmaydi, bekor qiling',
    barcode: null,
  };
}

/** `https://a.uz/x` → `https://a.uz` (kichik harf, sukut port olib tashlanadi). */
function originOf(url: string | null | undefined): string | null {
  const raw = text(url);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Sinov manzili asosiy (prod) API bilan bir xil xostdami. Bir xil bo'lsa
 * «sinov» posilkasi haqiqiy kompaniyaga ketardi — rad etiladi.
 */
export function isSameOrigin(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = originOf(a);
  const right = originOf(b);
  return !!left && !!right && left === right;
}

const SECRET_KEY_RE =
  /(api[_-]?key|apikey|token|secret|password|passwd|authorization|signature)/i;

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[…]';
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((v) => redactDeep(v, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? '***' : redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Javob parchasi SIRSIZ: kalit/token/sekret nomli maydonlar `***`, yuborilgan
 * kalitning o'zi (kompaniya aks ettirsa) ham `***`; ≤ 2000 belgi.
 */
export function redactedExcerpt(
  raw: string,
  secrets: ReadonlyArray<string | null | undefined>,
  max = DISPATCH_TEST_EXCERPT_MAX,
): string {
  let body = raw ?? '';
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === 'object') {
      body = JSON.stringify(redactDeep(parsed));
    }
  } catch {
    // JSON emas — matn sifatida.
  }
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      body = body.split(secret).join('***');
    }
  }
  return body.length > max ? `${body.slice(0, max - 1)}…` : body;
}
