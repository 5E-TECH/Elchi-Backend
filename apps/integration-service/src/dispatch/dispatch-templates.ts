import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type {
  DispatchConfig,
  DispatchTemplate,
} from '../entities/external-integration.entity';

/**
 * «TASHQI YETKAZUVCHI, 2-XIL» SHABLONLARI (2026-12-03, ega tasdiqlagan dizayn
 * `carrier2-new`). Elchi posilkani kompaniya API'siga O'ZI jo'natadi,
 * kompaniya statusni webhook bilan qaytaradi.
 *
 *  - `ldg` — LDG / FCargo (`api.fcargo.uz`). BeePost'dagi ishlab turgan
 *    integratsiyadan ko'chirilgan (`server/src/api/ldg-cargo/`): so'rov
 *    tanasi, javob envelope'i, status lug'ati, `X-FCargo-Signature` imzosi.
 *  - `elchi_standard` — BIZNING kontrakt: kompaniya bizning hujjatimiz
 *    (`docs/public/DISPATCH_API.md`) bo'yicha qabul qiladi, moslash kerak emas.
 *  - `custom` — avvalgi umumiy `dispatch_config` (o'zgarmagan).
 *
 * Bu fayl SOF funksiyalar: tarmoq, baza va Nest yo'q — shablon mantig'i
 * alohida test qilinadi (`dispatch-templates.spec.ts`), servis faqat
 * natijani bajaradi.
 */

export const DISPATCH_TEMPLATES: readonly DispatchTemplate[] = Object.freeze([
  'custom',
  'ldg',
  'elchi_standard',
]);

/** LDG mijoz API bosh manzili (BeePost README: `api.fcargo.uz/api/client/v1`). */
export const LDG_DEFAULT_API_URL = 'https://api.fcargo.uz/api/client/v1';

/** Imzo vaqt tamg'asi chegarasi — eski (qayta yuborilgan) xabar rad etiladi. */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SEC = 300;

/** Sukut posilka o'lchami (BeePost LDG sozlamasi: 1 kg, 30×20×10, 1 joy). */
export const DEFAULT_PACKAGE = Object.freeze({
  weight_kg: 1,
  length_cm: 30,
  width_cm: 20,
  height_cm: 10,
  seats: 1,
});

export function dispatchTemplateOf(
  cfg: Pick<DispatchConfig, 'template'> | null | undefined,
): DispatchTemplate {
  const t = cfg?.template;
  return t === 'ldg' || t === 'elchi_standard' ? t : 'custom';
}

export function isTemplateIntegration(
  cfg: Pick<DispatchConfig, 'template'> | null | undefined,
): boolean {
  return dispatchTemplateOf(cfg) !== 'custom';
}

/** Shablon xatosi — sozlama/ma'lumot noto'g'ri (qayta urinish foyda bermaydi). */
export class DispatchConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DispatchConfigError';
  }
}

// ==================== Buyurtma → posilka ====================

/** Buyurtmadan (order.find_by_id_enriched) yig'ilgan, shablonlarga umumiy posilka. */
export type DispatchParcel = {
  order_id: string;
  order_number: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  extra_phone: string | null;
  address: string | null;
  region_soato: string | null;
  region_name: string | null;
  district_soato: string | null;
  district_name: string | null;
  /** `home` (uyga) | `center` (markazga / punktga). */
  delivery_type: 'home' | 'center';
  /** Mijozdan olinadigan naqd: `total_price − paid_online_amount` (≥ 0). */
  cod_amount: number | null;
  total_price: number | null;
  items: Array<{ name: string; quantity: number }>;
  comment: string | null;
  /** Elchi yorlig'idagi QR (`qr_code_token`) — kompaniya skanerlasa taniydi. */
  barcode: string | null;
};

const text = (value: unknown): string | null => {
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean'
  ) {
    return null;
  }
  const s = String(value).trim();
  return s ? s : null;
};

const finiteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Faqat haqiqiy SOATO: viloyat 4 xona, tuman 7 xona. */
const soato = (value: unknown, digits: 4 | 7): string | null => {
  const s = text(value);
  return s && new RegExp(`^\\d{${digits}}$`).test(s) ? s : null;
};

export function parcelFromOrder(
  orderId: string,
  order: Record<string, any> | null | undefined,
): DispatchParcel {
  const o = order ?? {};
  const customer = (o.customer ?? {}) as Record<string, any>;
  const region = (o.region ?? {}) as Record<string, any>;
  const district = (o.district ?? customer.district ?? {}) as Record<
    string,
    any
  >;
  const total = finiteNumber(o.total_price);
  const paidOnline = finiteNumber(o.paid_online_amount) ?? 0;
  const items = Array.isArray(o.items)
    ? (o.items as Array<Record<string, any>>)
        .map((i) => ({
          name: text(i.product_name ?? i.product?.name) ?? 'Mahsulot',
          quantity: Math.max(1, Math.trunc(finiteNumber(i.quantity) ?? 1)),
        }))
        .filter((i) => i.name)
    : [];
  return {
    order_id: String(orderId),
    order_number: text(o.order_number),
    customer_name: text(customer.name),
    customer_phone: text(customer.phone_number),
    extra_phone: text(customer.extra_number),
    address: text(o.address ?? customer.address),
    region_soato: soato(region.sato_code ?? region.soato_code, 4),
    region_name: text(region.name),
    district_soato: soato(district.sato_code ?? district.soato_code, 7),
    district_name: text(district.name),
    delivery_type:
      String(o.where_deliver ?? '').toLowerCase() === 'center'
        ? 'center'
        : 'home',
    // `total_price` yo'q bo'lsa COD O'YLAB TOPILMAYDI (null) — shablon rad etadi.
    cod_amount: total === null ? null : Math.max(total - paidOnline, 0),
    total_price: total,
    items,
    comment: text(o.comment),
    barcode: text(o.qr_code_token),
  };
}

/** «Telefon x2, Quloqchin x1» — 200 belgidan oshmaydi (LDG `description`). */
export function itemsDescription(items: DispatchParcel['items']): string {
  if (!items.length) return 'Buyurtma';
  const joined = items.map((i) => `${i.name} x${i.quantity}`).join(', ');
  return joined.length > 200 ? `${joined.slice(0, 197)}...` : joined;
}

// ==================== So'rovlar ====================

export type BuiltDispatchRequest = {
  method: 'GET' | 'POST';
  endpoint: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  /** Bosh manzil: sinov rejimida `sandbox_api_url` (berilgan bo'lsa). */
  base_url?: string | null;
};

export type TemplateSecrets = { api_key: string | null };

function requireText(value: unknown, what: string): string {
  const s = text(value);
  if (!s) throw new DispatchConfigError(`${what} yo'q`);
  return s;
}

function baseUrlFor(cfg: DispatchConfig): string | null {
  return cfg.sandbox && text(cfg.sandbox_api_url)
    ? text(cfg.sandbox_api_url)
    : null;
}

function packageOf(cfg: DispatchConfig) {
  const p = cfg.package_defaults ?? {};
  const pick = (v: unknown, d: number) => {
    const n = finiteNumber(v);
    return n !== null && n > 0 ? n : d;
  };
  return {
    weight_kg: pick(p.weight_kg, DEFAULT_PACKAGE.weight_kg),
    length_cm: pick(p.length_cm, DEFAULT_PACKAGE.length_cm),
    width_cm: pick(p.width_cm, DEFAULT_PACKAGE.width_cm),
    height_cm: pick(p.height_cm, DEFAULT_PACKAGE.height_cm),
    seats: Math.max(1, Math.trunc(pick(p.seats, DEFAULT_PACKAGE.seats))),
  };
}

function senderOf(cfg: DispatchConfig) {
  const s = cfg.sender ?? {};
  const region = soato(s.region_soato, 4);
  const district = soato(s.district_soato, 7);
  if (!text(s.name) || !text(s.phone) || !region || !district) {
    throw new DispatchConfigError(
      "Jo'natuvchi ma'lumoti to'liq emas (ism, telefon, viloyat va tuman SOATO, manzil) — ulanish sozlamasini to'ldiring",
    );
  }
  return {
    name: text(s.name)!,
    phone: text(s.phone)!,
    region_soato: region,
    district_soato: district,
    address: text(s.address) ?? '-',
    branch_id:
      typeof s.branch_id === 'number' && Number.isInteger(s.branch_id)
        ? s.branch_id
        : undefined,
  };
}

function requireReceiver(parcel: DispatchParcel) {
  if (!parcel.customer_phone) {
    throw new DispatchConfigError('Buyurtmada mijoz telefoni yo‘q');
  }
  if (!parcel.region_soato || !parcel.district_soato) {
    throw new DispatchConfigError(
      'Buyurtma viloyati/tumanining SOATO kodi yo‘q — kompaniya manzilni aniqlay olmaydi',
    );
  }
  if (parcel.cod_amount === null) {
    throw new DispatchConfigError(
      "Buyurtma summasi o'qilmadi — COD noma'lum bo'lsa posilka jo'natilmaydi",
    );
  }
}

/**
 * Posilka yaratish so'rovi. `custom` bu yerga kelmaydi (eski yo'l).
 * Ma'lumot/sozlama yetishmasa — `DispatchConfigError` (qayta urinilmaydi).
 */
export function buildCreateRequest(
  template: DispatchTemplate,
  cfg: DispatchConfig,
  parcel: DispatchParcel,
  idempotencyKey: string,
  secrets: TemplateSecrets,
): BuiltDispatchRequest {
  const apiKey = requireText(secrets.api_key, 'API kalit');
  requireReceiver(parcel);
  const pkg = packageOf(cfg);
  const payer = cfg.payer_type === 'receiver' ? 'receiver' : 'sender';

  if (template === 'ldg') {
    const tenant = requireText(cfg.tenant_domain, 'LDG tenant domeni');
    const sender = senderOf(cfg);
    const branch =
      sender.branch_id !== undefined ? { branch_id: sender.branch_id } : {};
    return {
      method: 'POST',
      endpoint: '/orders',
      base_url: baseUrlFor(cfg),
      headers: {
        'X-API-Key': apiKey,
        'X-Tenant-Domain': tenant,
        Accept: 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: {
        // LDG takrorda shu id bo'yicha "allaqachon bor" deydi va webhookda
        // `external_order_id` qilib qaytaradi — biz uni buyurtma id'si deb taniymiz.
        external_order_id: parcel.order_id,
        sender: {
          name: sender.name,
          phone: sender.phone,
          // ⚠️ SOATO SATR bo'lib ketadi ("1726"), son emas (LDG talabi).
          region_soato: sender.region_soato,
          district_soato: sender.district_soato,
          address: sender.address,
          ...branch,
        },
        receiver: {
          name: parcel.customer_name ?? 'Mijoz',
          phone: parcel.customer_phone,
          region_soato: parcel.region_soato,
          district_soato: parcel.district_soato,
          address: parcel.address ?? parcel.district_name ?? '-',
          ...branch,
        },
        package: {
          ...(parcel.barcode ? { barcode: parcel.barcode } : {}),
          weight: pkg.weight_kg,
          length: pkg.length_cm,
          width: pkg.width_cm,
          height: pkg.height_cm,
          seats: pkg.seats,
          description: itemsDescription(parcel.items),
          declared_value: parcel.total_price ?? 0,
        },
        payment: {
          payer_type: payer,
          // fix3c: kompaniya mijozdan AYNAN shuni oladi (onlayn to'langani
          // ayirilgan). BeePost `total_price` yuborardi — prepaid posilkada
          // mijozdan ikkinchi marta pul so'ralardi.
          cod_amount: parcel.cod_amount,
        },
        comment: parcel.comment ?? '',
      },
    };
  }

  // elchi_standard — docs/public/DISPATCH_API.md §3.
  const sender = cfg.sender ?? {};
  return {
    method: 'POST',
    endpoint: '/shipments',
    base_url: baseUrlFor(cfg),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Idempotency-Key': idempotencyKey,
      ...(cfg.sandbox ? { 'X-Elchi-Sandbox': '1' } : {}),
    },
    body: {
      order_id: parcel.order_id,
      order_number: parcel.order_number,
      idempotency_key: idempotencyKey,
      test: cfg.sandbox === true,
      receiver: {
        name: parcel.customer_name ?? 'Mijoz',
        phone: parcel.customer_phone,
        extra_phone: parcel.extra_phone,
        region: { soato: parcel.region_soato, name: parcel.region_name },
        district: { soato: parcel.district_soato, name: parcel.district_name },
        address: parcel.address,
        delivery_type: parcel.delivery_type,
      },
      sender: {
        name: text(sender.name),
        phone: text(sender.phone),
        region_soato: soato(sender.region_soato, 4),
        district_soato: soato(sender.district_soato, 7),
        address: text(sender.address),
      },
      cod_amount: parcel.cod_amount,
      declared_value: parcel.total_price,
      currency: 'UZS',
      payer,
      items: parcel.items,
      package: pkg,
      barcode: parcel.barcode,
      comment: parcel.comment,
    },
  };
}

export type ParsedCreateResponse = {
  external_ref: string | null;
  tracking_number: string | null;
  status: string | null;
  /** Kompaniya 2xx bilan rad etdi (LDG envelope `success: false`). */
  rejected?: string | null;
};

const refText = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

/** Javobdan kompaniya raqami / kuzatuv kodi (himoyaviy: ichma-ich shakllar ham). */
export function parseCreateResponse(
  template: DispatchTemplate,
  raw: unknown,
): ParsedCreateResponse {
  const env = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    any
  >;
  if (template === 'ldg' && env.success === false) {
    return {
      external_ref: null,
      tracking_number: null,
      status: null,
      rejected: text(env.message) ?? 'LDG xatolik qaytardi',
    };
  }
  const r = (
    env.data && typeof env.data === 'object' ? env.data : env
  ) as Record<string, any>;
  if (template === 'ldg') {
    // BeePost `applyLdgResponse`: tekis yoki `order`/`package` ichida.
    const id =
      r.order_id ?? r.id ?? r.package_id ?? r.order?.id ?? r.package?.id;
    return {
      external_ref: refText(id),
      tracking_number: refText(
        r.tracking_number ??
          r.tracking ??
          r.order?.tracking_number ??
          r.package?.tracking_number,
      ),
      status: refText(
        r.status?.code ??
          r.order?.status?.code ??
          (typeof r.status === 'string' ? r.status : null),
      ),
    };
  }
  return {
    external_ref: refText(r.external_ref ?? r.id),
    tracking_number: refText(r.tracking_number),
    status: refText(r.status),
  };
}

/** LDG "allaqachon bor" (dublikat) xatosi — qayta yaratilmaydi, webhook bog'laydi. */
export function isAlreadyExistsMessage(message: string): boolean {
  const m = String(message ?? '').toLowerCase();
  return (
    m.includes('already exists') ||
    m.includes('already_exists') ||
    m.includes('duplicate') ||
    m.includes('tracking_code')
  );
}

/**
 * Bekor so'rovi. `null` — shablon/sozlama bekor qilishni qo'llamaydi.
 * `custom` — faqat `dispatch_config.cancel.endpoint` berilgan bo'lsa.
 */
export function buildCancelRequest(
  template: DispatchTemplate,
  cfg: DispatchConfig,
  ref: {
    external_ref: string | null;
    tracking_number: string | null;
    order_id: string;
  },
  secrets: TemplateSecrets,
  reason: string,
): BuiltDispatchRequest | null {
  const externalRef = text(ref.external_ref);
  if (template === 'ldg') {
    if (!externalRef || !/^\d+$/.test(externalRef)) return null;
    return {
      method: 'POST',
      endpoint: `/orders/${externalRef}/cancel`,
      base_url: baseUrlFor(cfg),
      headers: {
        'X-API-Key': requireText(secrets.api_key, 'API kalit'),
        'X-Tenant-Domain': requireText(cfg.tenant_domain, 'LDG tenant domeni'),
        Accept: 'application/json',
      },
    };
  }
  if (template === 'elchi_standard') {
    if (!externalRef) return null;
    return {
      method: 'POST',
      endpoint: `/shipments/${encodeURIComponent(externalRef)}/cancel`,
      base_url: baseUrlFor(cfg),
      headers: {
        Authorization: `Bearer ${requireText(secrets.api_key, 'API kalit')}`,
        Accept: 'application/json',
        ...(cfg.sandbox ? { 'X-Elchi-Sandbox': '1' } : {}),
      },
      body: { order_id: ref.order_id, reason },
    };
  }
  return null;
}

/**
 * Solishtiruvchi (reconcile) uchun holat so'rovi. Shablonda u kodda:
 * operator `status_sync_config.status_query` yozishi shart emas.
 */
export function templateStatusQuery(
  template: DispatchTemplate,
  cfg: DispatchConfig,
  secrets: TemplateSecrets,
): {
  method: 'GET';
  endpoint: string;
  headers: Record<string, string>;
  status_path: string;
  base_url: string | null;
} | null {
  if (template === 'custom' || !text(secrets.api_key)) return null;
  if (template === 'ldg') {
    if (!text(cfg.tenant_domain)) return null;
    return {
      method: 'GET',
      endpoint: '/orders/{{external_ref}}',
      headers: {
        'X-API-Key': text(secrets.api_key)!,
        'X-Tenant-Domain': text(cfg.tenant_domain)!,
        Accept: 'application/json',
      },
      status_path: 'data.status.code',
      base_url: baseUrlFor(cfg),
    };
  }
  return {
    method: 'GET',
    endpoint: '/shipments/{{external_ref}}',
    headers: {
      Authorization: `Bearer ${text(secrets.api_key)}`,
      Accept: 'application/json',
      ...(cfg.sandbox ? { 'X-Elchi-Sandbox': '1' } : {}),
    },
    status_path: 'status',
    base_url: baseUrlFor(cfg),
  };
}

// ==================== Kiruvchi status ====================

export type InboundStatusMapping = Record<
  string,
  { status?: string; action?: string }
>;

/**
 * Sukut status lug'ati. `action`:
 *  - `receive` — kompaniya posilkani qabul qildi: Elchi'da `on the road` →
 *    `waiting` (bog'langan kuryer nomidan skan-qabul, Carrier API `scan` kabi);
 *  - `sell` — yetkazildi (sotuv, COD qarzi);
 *  - `cancel` — bekor (posilka hali kompaniyada);
 *  - `return_to_sender` — bekor va posilka bizga qaytmoqda: `cancel` +
 *    kuryer nomidan qaytarish pochtasi (`cancelled (sent)`).
 * CLOSED hech qachon yozilmaydi — u faqat skanerdan (BeePost invarianti).
 */
export function defaultInboundStatusMapping(
  template: DispatchTemplate,
): InboundStatusMapping | null {
  if (template === 'ldg') {
    const waiting = { status: 'waiting', action: 'receive' };
    return {
      CREATED: { status: 'on the road' },
      NEW: { status: 'on the road' },
      RECEIVED: waiting,
      IN_TRANSIT: waiting,
      OUT_FOR_DELIVERY: waiting,
      // LDG «Filialda» — kodi raqamli satr "8" (id 9 bilan adashtirmang).
      '8': waiting,
      DELIVERED: { status: 'sold', action: 'sell' },
      RETURNED: { status: 'cancelled (sent)', action: 'return_to_sender' },
      CANCELLED: { status: 'cancelled', action: 'cancel' },
    };
  }
  if (template === 'elchi_standard') {
    const waiting = { status: 'waiting', action: 'receive' };
    return {
      accepted: waiting,
      in_transit: waiting,
      out_for_delivery: waiting,
      delivered: { status: 'sold', action: 'sell' },
      returned: { status: 'cancelled (sent)', action: 'return_to_sender' },
      cancelled: { status: 'cancelled', action: 'cancel' },
    };
  }
  return null;
}

/** Elchi standarti status qiymatlari (hujjat va validatsiya uchun). */
export const ELCHI_STANDARD_STATUSES = Object.freeze([
  'accepted',
  'in_transit',
  'out_for_delivery',
  'delivered',
  'returned',
  'cancelled',
]);

/** Shablon webhook sarlavhalari (ko'rsatish va replay himoyasi uchun). */
export function defaultWebhookSettings(template: DispatchTemplate): {
  webhook_signature_header: string;
  webhook_id_header: string;
  webhook_algorithm: 'sha256';
  webhook_payload_paths: {
    external_ref: string;
    tracking_number: string;
    status: string;
    event: string;
  };
} | null {
  if (template === 'ldg') {
    return {
      webhook_signature_header: 'x-fcargo-signature',
      webhook_id_header: 'x-fcargo-delivery-id',
      webhook_algorithm: 'sha256',
      webhook_payload_paths: {
        external_ref: 'data.order_id',
        tracking_number: 'data.tracking_number',
        status: 'data.status.code',
        event: 'type',
      },
    };
  }
  if (template === 'elchi_standard') {
    return {
      webhook_signature_header: 'x-elchi-signature',
      webhook_id_header: 'x-elchi-delivery-id',
      webhook_algorithm: 'sha256',
      webhook_payload_paths: {
        external_ref: 'external_ref',
        tracking_number: 'tracking_number',
        status: 'status',
        event: 'event',
      },
    };
  }
  return null;
}

export type TemplateWebhookRef = {
  external_ref: string | null;
  tracking_number: string | null;
  /** Bizning buyurtma id'si (LDG `external_order_id`, Elchi standarti `order_id`). */
  order_id: string | null;
  status: string | null;
  event: string | null;
  /** Sinov xabari (`webhook.test`) — qabul qilinadi, qo'llanmaydi. */
  test: boolean;
};

/** Ob'ekt ichidan (BFS — eng yuza moslik) kalit bo'yicha qiymat (BeePost `findByKey`). */
function findByKey(
  root: unknown,
  key: string,
  predicate: (v: unknown) => boolean,
): unknown {
  if (!root || typeof root !== 'object') return undefined;
  const queue: unknown[] = [root];
  let guard = 0;
  while (queue.length && guard < 500) {
    guard += 1;
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object') continue;
    for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
      if (k === key && predicate(v)) return v;
      if (v && typeof v === 'object') queue.push(v);
    }
  }
  return undefined;
}

const isNumericRef = (v: unknown) =>
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && /^\d+$/.test(v));
const isNonEmptyString = (v: unknown) => typeof v === 'string' && v.length > 0;

export function extractTemplateWebhookRef(
  template: DispatchTemplate,
  parsed: Record<string, unknown> | null,
): TemplateWebhookRef {
  const empty: TemplateWebhookRef = {
    external_ref: null,
    tracking_number: null,
    order_id: null,
    status: null,
    event: null,
    test: false,
  };
  if (!parsed) return empty;
  if (template === 'ldg') {
    const event = text(parsed.type);
    const data = (
      parsed.data && typeof parsed.data === 'object' ? parsed.data : {}
    ) as Record<string, unknown>;
    // LDG maydonlarni har xil joylaydi (data.order_id, data.package.id …) —
    // BeePost `extractPackageRef` kabi chuqur qidiriladi. tenant/client
    // `data` dan tashqarida, ularning id'siga tegilmaydi.
    const idRaw =
      findByKey(data, 'order_id', isNumericRef) ??
      findByKey(data, 'package_id', isNumericRef) ??
      findByKey(data, 'id', isNumericRef);
    const statusObj = findByKey(
      data,
      'status',
      (v) => !!v && typeof v === 'object' && 'code' in v,
    ) as { code?: unknown } | undefined;
    const statusRaw =
      statusObj?.code ??
      findByKey(
        data,
        'status',
        (v) => isNonEmptyString(v) || typeof v === 'number',
      ) ??
      findByKey(data, 'status_code', isNonEmptyString);
    return {
      external_ref: refText(idRaw),
      tracking_number: refText(
        findByKey(data, 'tracking_number', isNonEmptyString),
      ),
      order_id: refText(findByKey(data, 'external_order_id', isNonEmptyString)),
      // "8" (Filialda) JSON'da son bo'lib ham kelishi mumkin.
      status: refText(statusRaw),
      event,
      test: event === 'webhook.test',
    };
  }
  if (template === 'elchi_standard') {
    const event = text(parsed.event);
    return {
      external_ref: refText(parsed.external_ref),
      tracking_number: refText(parsed.tracking_number),
      order_id: refText(parsed.order_id),
      status: refText(parsed.status)?.toLowerCase() ?? null,
      event,
      test: event === 'test' || event === 'webhook.test',
    };
  }
  return empty;
}

// ==================== Imzo ====================

export type TemplateSignatureResult = { valid: boolean; reason?: string };

function safeEqualHex(expectedHex: string, providedHex: string): boolean {
  const provided = providedHex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(provided) || provided.length !== expectedHex.length)
    return false;
  try {
    return timingSafeEqual(
      Buffer.from(expectedHex, 'hex'),
      Buffer.from(provided, 'hex'),
    );
  } catch {
    return false;
  }
}

function hmacHex(secret: string, base: Buffer): string {
  return createHmac('sha256', secret).update(base).digest('hex');
}

/** `t=…,d=…,v1=…,v2=…` (LDG `X-FCargo-Signature`). */
export function parseLdgSignatureHeader(header: string): {
  t?: string;
  d?: string;
  v1?: string;
  v2?: string;
} {
  const out: { t?: string; d?: string; v1?: string; v2?: string } = {};
  for (const part of String(header ?? '').split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't' || key === 'd' || key === 'v1' || key === 'v2') {
      out[key] = value;
    }
  }
  return out;
}

function withinTolerance(tRaw: string | undefined, nowMs: number): boolean {
  if (!tRaw || !/^\d{9,11}$/.test(tRaw)) return false;
  return (
    Math.abs(Math.floor(nowMs / 1000) - Number(tRaw)) <=
    WEBHOOK_TIMESTAMP_TOLERANCE_SEC
  );
}

/**
 * Shablon imzosini tekshirish.
 *
 *  - `ldg`: `X-FCargo-Signature: t=<unix>,d=<delivery_id>,v1=<hex>[,v2=<hex>]`,
 *    `base = "${t}.${d}.${rawBody}"`, HMAC-SHA256; `d` = `X-FCargo-Delivery-ID`,
 *    vaqt ±300 s (BeePost `verifyLdgSignature`). Joriy va (rotatsiya
 *    oynasidagi) eski sekret v1 va v2 ga qarshi sinaladi.
 *  - `elchi_standard`: `X-Elchi-Timestamp: <unix>`, `X-Elchi-Signature:
 *    <hex>` (ixtiyoriy `sha256=` prefiksi), `base = "${timestamp}.${rawBody}"`.
 */
export function verifyTemplateSignature(
  template: DispatchTemplate,
  input: {
    rawBody: Buffer;
    headers: Record<string, string>;
    secret: string;
    previousSecret?: string | null;
    nowMs?: number;
  },
): TemplateSignatureResult {
  const now = input.nowMs ?? Date.now();
  const secrets = [input.secret, input.previousSecret].filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  if (template === 'ldg') {
    const sig = parseLdgSignatureHeader(
      input.headers['x-fcargo-signature'] ?? '',
    );
    if (!sig.t || !sig.d || (!sig.v1 && !sig.v2)) {
      return { valid: false, reason: 'header_incomplete' };
    }
    const deliveryId = String(input.headers['x-fcargo-delivery-id'] ?? '');
    if (sig.d !== deliveryId) {
      return { valid: false, reason: 'delivery_id_mismatch' };
    }
    if (!withinTolerance(sig.t, now)) {
      return { valid: false, reason: 'timestamp_out_of_tolerance' };
    }
    const base = Buffer.concat([
      Buffer.from(`${sig.t}.${sig.d}.`, 'utf8'),
      input.rawBody,
    ]);
    for (const secret of secrets) {
      const expected = hmacHex(secret, base);
      if (
        (sig.v1 && safeEqualHex(expected, sig.v1)) ||
        (sig.v2 && safeEqualHex(expected, sig.v2))
      ) {
        return { valid: true };
      }
    }
    return { valid: false, reason: 'no_match' };
  }
  if (template === 'elchi_standard') {
    const ts = String(input.headers['x-elchi-timestamp'] ?? '').trim();
    let provided = String(input.headers['x-elchi-signature'] ?? '').trim();
    if (provided.toLowerCase().startsWith('sha256=')) {
      provided = provided.slice('sha256='.length);
    }
    if (!ts || !provided) {
      return { valid: false, reason: 'header_incomplete' };
    }
    if (!withinTolerance(ts, now)) {
      return { valid: false, reason: 'timestamp_out_of_tolerance' };
    }
    const base = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), input.rawBody]);
    for (const secret of secrets) {
      if (safeEqualHex(hmacHex(secret, base), provided)) {
        return { valid: true };
      }
    }
    return { valid: false, reason: 'no_match' };
  }
  return { valid: false, reason: 'not_a_template' };
}

/** Elchi standarti imzosi (hujjat misoli va testlar uchun). */
export function signElchiStandardWebhook(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  return hmacHex(
    secret,
    Buffer.concat([
      Buffer.from(`${timestamp}.`, 'utf8'),
      Buffer.from(rawBody, 'utf8'),
    ]),
  );
}

/** `whsec_` + 32 tasodifiy bayt (base64url). Faqat yaratishda bir marta ko'rsatiladi. */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

// ==================== Sozlama ====================

const URL_MAX = 500;

function optionalNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new DispatchConfigError(
      `${field} ${min}–${max} oralig'idagi son bo'lsin`,
    );
  }
  return n;
}

function optionalBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new DispatchConfigError(`${field} true/false bo'lsin`);
  }
  return value;
}

function optionalText(
  value: unknown,
  field: string,
  max: number,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new DispatchConfigError(`${field} satr bo'lsin`);
  }
  const s = String(value).trim();
  if (s.length > max) {
    throw new DispatchConfigError(`${field} ${max} belgidan oshmasin`);
  }
  return s || undefined;
}

function optionalSoato(
  value: unknown,
  field: string,
  digits: 4 | 7,
): string | undefined {
  const s = optionalText(value, field, 16);
  if (s === undefined) return undefined;
  if (!new RegExp(`^\\d{${digits}}$`).test(s)) {
    throw new DispatchConfigError(
      `${field} ${digits} xonali SOATO kod bo'lsin`,
    );
  }
  return s;
}

/**
 * Shablon sozlamasini tekshirib normallashtiradi (yaratish / tahrirlash).
 * `current` — tahrirlashda mavjud sozlama: shablonli ulanishda yangi qiymat
 * USTIGA yoziladi (`sender` / `package_defaults` ichma-ich), shunda UI faqat
 * o'zgargan katakni yubora oladi. `custom` — avvalgidek, faqat yangi kalitlar
 * (`template`, `auto_dispatch`, `auto_retry`, `cancel`) tekshiriladi.
 *
 * Xato — `DispatchConfigError` (chaqiruvchi 400 qiladi).
 */
export function normalizeDispatchConfig(
  raw: unknown,
  current?: DispatchConfig | null,
): DispatchConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DispatchConfigError("dispatch_config obyekt bo'lishi kerak");
  }
  const input = raw as Record<string, unknown>;
  const rawTemplate =
    input.template === undefined ? current?.template : input.template;
  if (
    rawTemplate !== undefined &&
    rawTemplate !== null &&
    !DISPATCH_TEMPLATES.includes(rawTemplate as DispatchTemplate)
  ) {
    throw new DispatchConfigError(
      `dispatch_config.template: ${DISPATCH_TEMPLATES.join(' | ')}`,
    );
  }
  const template = dispatchTemplateOf({
    template: (rawTemplate ?? undefined) as DispatchTemplate | undefined,
  });

  const autoDispatch = optionalBool(
    input.auto_dispatch,
    'dispatch_config.auto_dispatch',
  );
  const autoRetry = optionalBool(
    input.auto_retry,
    'dispatch_config.auto_retry',
  );

  if (template === 'custom') {
    const out: DispatchConfig = { ...(input as DispatchConfig) };
    if (input.template !== undefined) out.template = 'custom';
    if (autoDispatch !== undefined) out.auto_dispatch = autoDispatch;
    if (autoRetry !== undefined) out.auto_retry = autoRetry;
    if (input.cancel !== undefined && input.cancel !== null) {
      const c = input.cancel as Record<string, unknown>;
      if (typeof c !== 'object' || Array.isArray(c)) {
        throw new DispatchConfigError("dispatch_config.cancel obyekt bo'lsin");
      }
      out.cancel = {
        endpoint: optionalText(
          c.endpoint,
          'dispatch_config.cancel.endpoint',
          URL_MAX,
        ),
        method: optionalText(c.method, 'dispatch_config.cancel.method', 10),
        body_template:
          c.body_template && typeof c.body_template === 'object'
            ? (c.body_template as Record<string, unknown>)
            : undefined,
      };
    }
    return out;
  }

  const base: DispatchConfig =
    current && dispatchTemplateOf(current) === template ? { ...current } : {};
  const pick = <T>(next: T | undefined, prev: T | undefined) =>
    next === undefined ? prev : next;

  const senderIn =
    input.sender === undefined
      ? undefined
      : input.sender === null
        ? null
        : (input.sender as Record<string, unknown>);
  if (senderIn && (typeof senderIn !== 'object' || Array.isArray(senderIn))) {
    throw new DispatchConfigError("dispatch_config.sender obyekt bo'lsin");
  }
  const prevSender = base.sender ?? {};
  /**
   * Ixtiyoriy maydonni TOZALASH (tahrirlash): `null` yoki bo'sh satr —
   * qiymat o'chiriladi; kalit umuman berilmasa — saqlangani qoladi. Majburiy
   * maydonlar (ism, telefon, SOATO, tenant) tozalanmaydi — bo'sh qiymat
   * ularda «o'zgarmaydi» degani.
   */
  const cleared = (
    obj: Record<string, unknown> | null | undefined,
    key: string,
  ) => {
    if (!obj || !(key in obj)) return false;
    const value = obj[key];
    return value === null || (typeof value === 'string' && !value.trim());
  };
  const sender =
    senderIn === null
      ? undefined
      : senderIn === undefined
        ? base.sender
        : {
            name: pick(
              optionalText(senderIn.name, 'sender.name', 120),
              prevSender.name,
            ),
            phone: pick(
              optionalText(senderIn.phone, 'sender.phone', 32),
              prevSender.phone,
            ),
            region_soato: pick(
              optionalSoato(senderIn.region_soato, 'sender.region_soato', 4),
              prevSender.region_soato,
            ),
            district_soato: pick(
              optionalSoato(
                senderIn.district_soato,
                'sender.district_soato',
                7,
              ),
              prevSender.district_soato,
            ),
            address: cleared(senderIn, 'address')
              ? undefined
              : pick(
                  optionalText(senderIn.address, 'sender.address', 300),
                  prevSender.address,
                ),
            branch_id: cleared(senderIn, 'branch_id')
              ? undefined
              : pick(
                  optionalNumber(
                    senderIn.branch_id,
                    'sender.branch_id',
                    1,
                    1e9,
                  ),
                  prevSender.branch_id,
                ),
          };

  const pkgIn = input.package_defaults as Record<string, unknown> | undefined;
  if (
    pkgIn !== undefined &&
    pkgIn !== null &&
    (typeof pkgIn !== 'object' || Array.isArray(pkgIn))
  ) {
    throw new DispatchConfigError(
      "dispatch_config.package_defaults obyekt bo'lsin",
    );
  }
  const prevPkg = base.package_defaults ?? {};
  const packageDefaults = pkgIn
    ? {
        weight_kg: pick(
          optionalNumber(
            pkgIn.weight_kg,
            'package_defaults.weight_kg',
            0.01,
            1000,
          ),
          prevPkg.weight_kg,
        ),
        length_cm: pick(
          optionalNumber(
            pkgIn.length_cm,
            'package_defaults.length_cm',
            1,
            1000,
          ),
          prevPkg.length_cm,
        ),
        width_cm: pick(
          optionalNumber(pkgIn.width_cm, 'package_defaults.width_cm', 1, 1000),
          prevPkg.width_cm,
        ),
        height_cm: pick(
          optionalNumber(
            pkgIn.height_cm,
            'package_defaults.height_cm',
            1,
            1000,
          ),
          prevPkg.height_cm,
        ),
        seats: pick(
          optionalNumber(pkgIn.seats, 'package_defaults.seats', 1, 100),
          prevPkg.seats,
        ),
      }
    : base.package_defaults;

  const payerIn = input.payer_type;
  if (
    payerIn !== undefined &&
    payerIn !== null &&
    payerIn !== 'sender' &&
    payerIn !== 'receiver'
  ) {
    throw new DispatchConfigError(
      'dispatch_config.payer_type: sender | receiver',
    );
  }

  const out: DispatchConfig = {
    template,
    sandbox: pick(
      optionalBool(input.sandbox, 'dispatch_config.sandbox'),
      base.sandbox,
    ),
    sandbox_api_url: cleared(input, 'sandbox_api_url')
      ? undefined
      : pick(
          optionalText(
            input.sandbox_api_url,
            'dispatch_config.sandbox_api_url',
            URL_MAX,
          ),
          base.sandbox_api_url,
        ),
    tenant_domain:
      template === 'ldg'
        ? pick(
            optionalText(
              input.tenant_domain,
              'dispatch_config.tenant_domain',
              200,
            ),
            base.tenant_domain,
          )
        : undefined,
    sender,
    package_defaults: packageDefaults,
    payer_type: payerIn ?? base.payer_type ?? undefined,
    auto_dispatch: pick(autoDispatch, base.auto_dispatch),
    auto_retry: pick(autoRetry, base.auto_retry),
    timeout_ms: pick(
      optionalNumber(
        input.timeout_ms,
        'dispatch_config.timeout_ms',
        1000,
        60_000,
      ),
      base.timeout_ms,
    ),
  };
  // undefined kalitlar JSONB'ga yozilmasin.
  for (const key of Object.keys(out) as Array<keyof DispatchConfig>) {
    if (out[key] === undefined) delete out[key];
  }
  return out;
}

/** Avtomatik jo'natish yoqiqmi (sukut true — kuryer bog'langan bo'lsa). */
export function autoDispatchEnabled(cfg: DispatchConfig | null | undefined) {
  return cfg?.auto_dispatch !== false;
}

/** Avtomatik qayta urinish yoqiqmi (sukut true). */
export function autoRetryEnabled(cfg: DispatchConfig | null | undefined) {
  return cfg?.auto_retry !== false;
}

/**
 * «Tayyorlik» ro'yxati (dizayn `carrier2-detail`, BeePost LDG panelidagi
 * 6 band). Faqat bayroqlar — sekret qiymatlari qaytmaydi.
 */
export function readinessChecklist(row: {
  dispatch_config: DispatchConfig | null;
  has_api_key: boolean;
  has_webhook_secret: boolean;
  courier_user_id: string | null;
  is_active: boolean;
}): Array<{ key: string; ok: boolean }> {
  const cfg = row.dispatch_config ?? {};
  const template = dispatchTemplateOf(cfg);
  const s = cfg.sender ?? {};
  const senderOk =
    template === 'elchi_standard'
      ? Boolean(text(s.name) && text(s.phone))
      : Boolean(
          text(s.name) &&
          text(s.phone) &&
          soato(s.region_soato, 4) &&
          soato(s.district_soato, 7),
        );
  const items: Array<{ key: string; ok: boolean }> = [
    { key: 'api_key', ok: row.has_api_key },
  ];
  if (template === 'ldg') {
    items.push({ key: 'tenant_domain', ok: Boolean(text(cfg.tenant_domain)) });
  }
  items.push(
    { key: 'webhook_secret', ok: row.has_webhook_secret },
    { key: 'courier_linked', ok: Boolean(row.courier_user_id) },
    { key: 'sender', ok: senderOk },
    { key: 'active', ok: row.is_active },
  );
  return items;
}
