/**
 * Buyurtma tarixi (`GET /orders/:id/tracking`) — BeePost'dagidek to'liq iz
 * (ega 2026-12-07). `order_tracking` faqat holatni saqlaydi; KIM, eski→yangi
 * qiymatlar (narx 820 000 → 420 000, to'lanishi kerak…), IP va qurilma
 * `activity_logs` da (har amal yoziladi, `metadata.ip/user_agent/device_name`).
 * Bu modul ikkalasini birlashtiradi:
 *  - har tracking hodisasiga o'sha amalning jurnal qatori(lari) bog'lanadi
 *    (`audit` bloki);
 *  - tracking'da umuman yo'q amallar (manzil/narx tahriri, qo'shimcha xarajat
 *    tasdig'i, operator biriktirish…) alohida `event_type: 'audit'` hodisa.
 * Toza funksiyalar — DB yo'q (unit testlanadi).
 */

/** Jurnal qatorining kerakli qismi (`ActivityLog` entity'siga mos). */
export interface TrackingAuditLog {
  id: string | number;
  entity_id: string;
  action: string;
  old_value: Record<string, unknown> | null;
  new_value: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  description: string | null;
  user_id: string | null;
  user_name: string | null;
  user_role: string | null;
  trace_id: string | null;
  created_at: Date;
}

/** Juftlash uchun tracking hodisasining kaliti. */
export interface TrackingAuditAnchor {
  key: string;
  order_id: string;
  action: string;
  to_status: string | null;
  created_at_ms: number;
}

export interface TrackingAuditChange {
  field: string;
  old: unknown;
  new: unknown;
}

export interface TrackingAuditClient {
  ip: string | null;
  device_name: string | null;
  user_agent: string | null;
  request_source: string | null;
}

export interface TrackingAuditView {
  actions: string[];
  description: string | null;
  user_name: string | null;
  user_role: string | null;
  changes: TrackingAuditChange[];
  note: string | null;
  trace_id: string | null;
  log_ids: string[];
  /** IP/qurilma — faqat `audience: 'full'` (admin/superadmin). */
  client?: TrackingAuditClient | null;
}

/**
 * Kim ko'radi: `full` — admin/superadmin (IP/qurilma bilan), `staff` — boshqa
 * xodimlar (IP/qurilmasiz), `external` — market/logist (audit umuman yo'q,
 * avvalgi javob). Gateway rolga qarab beradi; berilmasa — `external`.
 */
export type TrackingAudience = 'full' | 'staff' | 'external';

export function normalizeTrackingAudience(value: unknown): TrackingAudience {
  return value === 'full' || value === 'staff' ? value : 'external';
}

/** Bir amalning tracking va jurnal qatorlari orasidagi eng katta farq. */
export const TRACKING_AUDIT_WINDOW_MS = 15_000;

/** Tracking amali → shu amalni yozadigan jurnal fe'llari. */
const PREFERRED_LOG_ACTIONS: Record<string, readonly string[]> = {
  created: ['created'],
  sold: ['order.sell'],
  partly_sold: ['order.partly_sell'],
  rollback: ['order.rollback'],
  cancelled: ['order.cancel'],
  // Universal qabul (pochtasiz): logistics `updateFull` bilan filial/kuryerni
  // HQ ga o'tkazadi — o'sha tahrir qatori shu skaner qatorining o'zgarishlari.
  // Aks holda alohida «buyurtmani tahrirladi» qatori logistics izohi bilan
  // chiqardi (staging 2026-12-22, EL-101445 / EL-101452).
  cancelled_hq_scan_received: ['updated'],
};

/**
 * O'zgarishlar ro'yxatida ko'rsatilmaydigan texnik maydonlar. Saqlovchi
 * (`holder_*`) — `branch_id` / `courier_id` ning takrori, partiya va manba —
 * ichki belgi: «Holder type: BRANCH» faqat chalkashtirardi (staging, 2026-12-08).
 * Market, mijoz, pochta, filial id'lari QOLADI — gateway ularni ochiladigan
 * karta qiladi (`old_ref` / `new_ref`, ega 2026-12-08).
 */
const NOISE_FIELDS = new Set([
  'status',
  'assigned_at',
  'updated_at',
  'updatedAt',
  'created_at',
  'createdAt',
  'holder_type',
  'holder_branch_id',
  'holder_courier_id',
  'current_batch_id',
  'fulfillment_source',
  'source',
  'return_requested',
]);

/**
 * `metadata` dagi summa/kontekst maydonlari ham o'zgarish sifatida ko'rinadi
 * (sotuvda `total_price` faqat metadata'da).
 */
const METADATA_VALUE_FIELDS = [
  'total_price',
  'extra_cost_refunded',
  'reversal_courier_id',
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const NUMERIC = /^-?\d+(?:\.\d+)?$/;

/** Jurnal qiymatini taqqoslash/saqlash shakliga (Date → ISO, numeric → son). */
export function normalizeAuditValue(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' && NUMERIC.test(v.trim())) return Number(v);
  return v;
}

/** `820000` va `'820000.00'` — bir xil; `null` va `undefined` — bir xil. */
export function sameAuditValue(a: unknown, b: unknown): boolean {
  return (
    JSON.stringify(normalizeAuditValue(a)) ===
    JSON.stringify(normalizeAuditValue(b))
  );
}

/**
 * Tahrir jurnali uchun o'tkazib yuboriladigan maydonlar: katta/massiv va
 * `select: false` ustun (BE-135 — eski qiymati yuklanmaydi, `null` yolg'on).
 */
const SNAPSHOT_SKIP = new Set([
  'items',
  'proof_files',
  'customer_delivery_price',
]);

/**
 * `updateFull` tahriri: dto'dagi va haqiqatan O'ZGARAYOTGAN maydonlarning
 * ESKI qiymatlari (jurnalda «oldin → keyin»). O'zgarmaganlar kiritilmaydi.
 */
export function snapshotEditedFields(
  order: object,
  dto: object,
): Record<string, unknown> {
  const current = order as Record<string, unknown>;
  const next = dto as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(next)) {
    if (SNAPSHOT_SKIP.has(key) || next[key] === undefined) continue;
    if (!(key in current)) continue;
    if (sameAuditValue(current[key], next[key])) continue;
    out[key] = normalizeAuditValue(current[key]);
  }
  return out;
}

const str = (v: unknown): string | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  return s ? s : null;
};

const statusOf = (log: TrackingAuditLog): string | null =>
  isRecord(log.new_value) ? str(log.new_value.status) : null;

function scoreLog(anchor: TrackingAuditAnchor, log: TrackingAuditLog): number {
  const preferred = PREFERRED_LOG_ACTIONS[anchor.action] ?? [];
  if (preferred.includes(log.action)) return 3;
  const status = statusOf(log);
  if (anchor.to_status && status === anchor.to_status) {
    return log.action === 'status_change' ? 2 : 1;
  }
  return 0;
}

/**
 * Har tracking hodisasiga jurnal qatorlarini bog'laydi. Har qator bitta
 * hodisaga; qolganlari — `unpaired` (tracking'da yo'q amallar).
 *
 * 1) Asosiy qator: barcha (hodisa, qator) juftlari ballga (fe'l > holat),
 *    so'ng vaqt farqiga ko'ra; har hodisa o'zining eng mos qatorini oladi.
 * 2) Qolgan qatorlar: avval o'zi mos keladigan (ball > 0) hodisaga, hech
 *    biriga mos kelmasa — asosiy qatori shu `trace_id` dagi hodisaga.
 *
 * Staging #504 (2026-12-08): filial «qabul qilish + qisman sotish» bitta
 * so'rovda (bitta trace) — avval birinchi hodisa trace'dagi hamma qatorni,
 * jumladan `order.partly_sell` ni ham o'ziga olib, «Qisman sotildi» narx
 * o'zgarishisiz qolardi.
 */
export function pairTrackingWithAudit(
  anchors: TrackingAuditAnchor[],
  logs: TrackingAuditLog[],
  windowMs: number = TRACKING_AUDIT_WINDOW_MS,
): { paired: Map<string, TrackingAuditLog[]>; unpaired: TrackingAuditLog[] } {
  const used = new Set<TrackingAuditLog>();
  const primary = new Map<string, TrackingAuditLog>();
  const groups = new Map<string, TrackingAuditLog[]>();
  const delta = (a: TrackingAuditAnchor, l: TrackingAuditLog) =>
    Math.abs(l.created_at.getTime() - a.created_at_ms);
  const near = (a: TrackingAuditAnchor, l: TrackingAuditLog) =>
    String(l.entity_id) === String(a.order_id) && delta(a, l) <= windowMs;

  const candidates: {
    anchor: TrackingAuditAnchor;
    log: TrackingAuditLog;
    score: number;
    delta: number;
  }[] = [];
  for (const anchor of anchors) {
    for (const log of logs) {
      if (!near(anchor, log)) continue;
      const score = scoreLog(anchor, log);
      if (score > 0) {
        candidates.push({ anchor, log, score, delta: delta(anchor, log) });
      }
    }
  }
  // Teng ball va vaqtda — eski hodisa oldin (sotildi → qaytarildi → yana
  // sotildi: har biri o'z vaqtidagi qatorni oladi).
  candidates.sort(
    (x, y) =>
      y.score - x.score ||
      x.delta - y.delta ||
      x.anchor.created_at_ms - y.anchor.created_at_ms,
  );
  for (const c of candidates) {
    if (primary.has(c.anchor.key) || used.has(c.log)) continue;
    primary.set(c.anchor.key, c.log);
    groups.set(c.anchor.key, [c.log]);
    used.add(c.log);
  }

  const withPrimary = anchors.filter((a) => primary.has(a.key));
  for (const log of logs) {
    if (used.has(log)) continue;
    let target: TrackingAuditAnchor | null = null;
    let targetScore = 0;
    let targetDelta = Infinity;
    for (const anchor of withPrimary) {
      if (!near(anchor, log)) continue;
      const score = scoreLog(anchor, log);
      const d = delta(anchor, log);
      if (score > targetScore || (score === targetScore && d < targetDelta)) {
        if (score === 0) {
          const head = primary.get(anchor.key);
          if (!head?.trace_id || head.trace_id !== log.trace_id) continue;
        }
        target = anchor;
        targetScore = score;
        targetDelta = d;
      }
    }
    if (!target) continue;
    used.add(log);
    groups.get(target.key)?.push(log);
  }

  const paired = new Map<string, TrackingAuditLog[]>();
  for (const [key, group] of groups) {
    group.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
    paired.set(key, group);
  }
  return { paired, unpaired: logs.filter((l) => !used.has(l)) };
}

/** Bir guruh jurnal qatoridan ko'rinish bloki. */
export function buildTrackingAuditView(
  logs: TrackingAuditLog[],
  audience: TrackingAudience,
  opts: { includeStatus?: boolean } = {},
): TrackingAuditView | null {
  if (!logs.length || audience === 'external') return null;
  const changes = new Map<string, TrackingAuditChange>();
  for (const log of logs) {
    const oldV = isRecord(log.old_value) ? log.old_value : {};
    const newV = isRecord(log.new_value) ? log.new_value : {};
    const keys = new Set([...Object.keys(oldV), ...Object.keys(newV)]);
    for (const field of keys) {
      if (
        NOISE_FIELDS.has(field) &&
        !(opts.includeStatus && field === 'status')
      )
        continue;
      const before = oldV[field];
      const after = newV[field];
      if (sameAuditValue(before, after)) continue;
      const prev = changes.get(field);
      changes.set(field, {
        field,
        // Birinchi qatorning «oldin»i, oxirgisining «keyin»i.
        old: prev ? prev.old : (before ?? null),
        new: field in newV ? (after ?? null) : prev ? prev.new : null,
      });
    }
    const meta = isRecord(log.metadata) ? log.metadata : {};
    for (const field of METADATA_VALUE_FIELDS) {
      if (
        changes.has(field) ||
        meta[field] === undefined ||
        meta[field] === null
      )
        continue;
      changes.set(field, { field, old: null, new: meta[field] });
    }
  }

  const first = logs[0];
  const pick = (f: (l: TrackingAuditLog) => string | null) => {
    for (const l of logs) {
      const v = f(l);
      if (v) return v;
    }
    return null;
  };
  const meta = (l: TrackingAuditLog) =>
    isRecord(l.metadata) ? l.metadata : ({} as Record<string, unknown>);

  const view: TrackingAuditView = {
    actions: [...new Set(logs.map((l) => l.action))],
    description: pick((l) => str(l.description)),
    user_name: pick((l) => str(l.user_name)),
    user_role: pick((l) => str(l.user_role)),
    changes: [...changes.values()],
    note: pick((l) => str(meta(l).note) ?? str(meta(l).reason)),
    trace_id: str(first.trace_id),
    log_ids: logs.map((l) => String(l.id)),
  };
  if (audience === 'full') {
    const ip = pick((l) => str(meta(l).ip));
    const device_name = pick((l) => str(meta(l).device_name));
    const user_agent = pick((l) => str(meta(l).user_agent));
    const request_source = pick((l) => str(meta(l).request_source));
    view.client =
      ip || device_name || user_agent || request_source
        ? { ip, device_name, user_agent, request_source }
        : null;
  }
  return view;
}
