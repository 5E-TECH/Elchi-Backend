import { Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';

/**
 * Ega 2026-12-08: buyurtma tarixidagi o'zgarishlarda id'lar («Market: #55»,
 * «Pochta: #512») ochiladigan bo'lsin — market bo'lsa market ma'lumoti,
 * mijoz bo'lsa mijoz, pochta bo'lsa pochta.
 *
 * `audit.changes[]` ({ field, old, new }) ga `old_ref` / `new_ref` qo'shiladi:
 * id → qisqa ma'lumot kartasi. Sahifadagi BARCHA id'lar tur bo'yicha
 * yig'ilib, har tur uchun bitta batch so'rov (filial — cheklangan sikl).
 * Hammasi best-effort: servis javob bermasa qator xom id bilan qoladi.
 *
 * Kartada faqat UI'ga kerakli maydonlar — parol, token, `qr_code_token`
 * QAYTMAYDI. Rolga ko'ra yashirish (market telefoni kuryer/menejerga) —
 * `order-tracking-projection.ts` da, shu blokdan KEYIN.
 */

export type TrackingRefKind =
  | 'market'
  | 'customer'
  | 'courier'
  | 'user'
  | 'branch'
  | 'post'
  | 'district'
  | 'region';

export type TrackingRef = {
  kind: TrackingRefKind;
  id: string;
  name?: string | null;
  role?: string | null;
  status?: string | null;
  phone_number?: string | null;
  extra_number?: string | null;
  username?: string | null;
  address?: string | null;
  district_name?: string | null;
  region_name?: string | null;
  code?: string | null;
  type?: string | null;
  order_quantity?: number | null;
  post_total_price?: number | null;
  courier_id?: string | null;
  courier_name?: string | null;
  courier_phone?: string | null;
  created_at?: string | null;
};

/** Maydon nomi → id turi. Ro'yxatda yo'q maydon ochilmaydi. */
export const TRACKING_REF_KIND_BY_FIELD: Readonly<
  Record<string, TrackingRefKind>
> = {
  market_id: 'market',
  customer_id: 'customer',
  courier_id: 'courier',
  holder_courier_id: 'courier',
  reversal_courier_id: 'courier',
  operator_id: 'user',
  manager_id: 'user',
  user_id: 'user',
  created_by: 'user',
  assigned_by: 'user',
  branch_id: 'branch',
  home_branch_id: 'branch',
  holder_branch_id: 'branch',
  market_handover_branch_id: 'branch',
  source_branch_id: 'branch',
  destination_branch_id: 'branch',
  post_id: 'post',
  canceled_post_id: 'post',
  district_id: 'district',
  region_id: 'region',
};

export type TrackingRefClients = {
  identity?: ClientProxy | null;
  logistics?: ClientProxy | null;
  branch?: ClientProxy | null;
};

type Row = Record<string, unknown>;

const TIMEOUT_MS = 4000;
/** Filialda batch yo'q — sahifadagi farqli filiallar soni chegarasi. */
const MAX_BRANCH_LOOKUPS = 30;
/** Bitta turdagi farqli id'lar chegarasi (bitta batch so'rov). */
const MAX_IDS_PER_KIND = 200;

const logger = new Logger('TrackingAuditRefs');

const isRecord = (v: unknown): v is Row =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Faqat musbat butun son ko'rinishidagi id (bigint ustunlar). */
const toRefId = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return String(v);
  if (typeof v === 'string' && /^\d{1,19}$/.test(v.trim()) && v.trim() !== '0')
    return v.trim();
  return null;
};

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v : null;

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v)))
    return Number(v);
  return null;
};

/** Servis qatoridagi `id` (son yoki matn) — Map kaliti. */
const rowKey = (v: unknown): string | null =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint'
    ? String(v)
    : null;

const iso = (v: unknown): string | null => {
  if (v instanceof Date) return v.toISOString();
  return str(v);
};

/** Javob ichidan hodisalar massivi (`{ data: [] }` yoki xom massiv). */
const trackingEvents = (response: unknown): unknown[] | null => {
  if (Array.isArray(response)) return response as unknown[];
  if (isRecord(response) && Array.isArray(response.data))
    return response.data as unknown[];
  return null;
};

const items = (res: unknown): Row[] => {
  const data: unknown = isRecord(res)
    ? (res.data ?? res.items ?? [])
    : (res ?? []);
  const list: unknown =
    isRecord(data) && Array.isArray(data.items) ? data.items : data;
  return Array.isArray(list) ? list.filter(isRecord) : [];
};

async function send(
  client: ClientProxy | null | undefined,
  cmd: string,
  payload: unknown,
): Promise<unknown> {
  if (!client || typeof client.send !== 'function') return null;
  try {
    return await firstValueFrom(
      client.send({ cmd }, payload).pipe(timeout(TIMEOUT_MS)),
    );
  } catch (err: unknown) {
    logger.warn(`${cmd}: ${err instanceof Error ? err.message : 'javob yo’q'}`);
    return null;
  }
}

async function batch(
  client: ClientProxy | null | undefined,
  cmd: string,
  ids: Set<string>,
): Promise<Map<string, Row>> {
  const map = new Map<string, Row>();
  if (!ids.size) return map;
  const list = Array.from(ids).slice(0, MAX_IDS_PER_KIND);
  for (const row of items(await send(client, cmd, { ids: list }))) {
    const key = rowKey(row.id);
    if (key) map.set(key, row);
  }
  return map;
}

async function branchesById(
  client: ClientProxy | null | undefined,
  ids: Set<string>,
): Promise<Map<string, Row>> {
  const map = new Map<string, Row>();
  if (!ids.size) return map;
  const list = Array.from(ids).slice(0, MAX_BRANCH_LOOKUPS);
  const rows = await Promise.all(
    list.map((id) =>
      send(client, 'branch.find_by_id', {
        id,
        // branch.find_by_id so'rovchi doirasida qidiradi — ichki o'qish.
        requester: { id: 'system', roles: ['superadmin'] },
      }),
    ),
  );
  for (const res of rows) {
    const row: unknown = isRecord(res) && 'data' in res ? res.data : res;
    const key = isRecord(row) ? rowKey(row.id) : null;
    if (key && isRecord(row)) map.set(key, row);
  }
  return map;
}

type Collected = Record<TrackingRefKind, Set<string>>;

const emptyCollected = (): Collected => ({
  market: new Set(),
  customer: new Set(),
  courier: new Set(),
  user: new Set(),
  branch: new Set(),
  post: new Set(),
  district: new Set(),
  region: new Set(),
});

function collectIds(events: unknown[]): Collected {
  const ids = emptyCollected();
  for (const event of events) {
    if (!isRecord(event) || !isRecord(event.audit)) continue;
    const changes = event.audit.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      if (!isRecord(change)) continue;
      const kind = TRACKING_REF_KIND_BY_FIELD[String(change.field)];
      if (!kind) continue;
      for (const v of [change.old, change.new]) {
        const id = toRefId(v);
        if (id) ids[kind].add(id);
      }
    }
  }
  return ids;
}

/** Kartalar: `${kind}:${id}` → ma'lumot. */
async function resolveRefs(
  ids: Collected,
  clients: TrackingRefClients,
): Promise<Map<string, TrackingRef>> {
  // 1-bosqich: asosiy qatorlar (pochta kuryeri, manzil tumani — keyin).
  const [markets, customers, branches, posts] = await Promise.all([
    batch(clients.identity, 'identity.market.find_by_ids', ids.market),
    batch(clients.identity, 'identity.customer.find_by_ids', ids.customer),
    branchesById(clients.branch, ids.branch),
    batch(clients.logistics, 'logistics.post.find_by_ids', ids.post),
  ]);

  // 2-bosqich: foydalanuvchilar (pochta kuryeri ham), tuman va viloyat nomlari.
  const userIds = new Set([...ids.courier, ...ids.user]);
  const districtIds = new Set(ids.district);
  const regionIds = new Set(ids.region);
  for (const p of posts.values()) {
    const c = toRefId(p.courier_id);
    if (c) userIds.add(c);
    const r = toRefId(p.region_id);
    if (r) regionIds.add(r);
  }
  for (const row of [
    ...markets.values(),
    ...customers.values(),
    ...branches.values(),
  ]) {
    const d = toRefId(row.district_id);
    if (d) districtIds.add(d);
    const r = toRefId(row.region_id);
    if (r) regionIds.add(r);
  }
  const [users, districts, regions] = await Promise.all([
    batch(clients.identity, 'identity.user.find_by_ids', userIds),
    batch(clients.logistics, 'logistics.district.find_by_ids', districtIds),
    batch(clients.logistics, 'logistics.region.find_by_ids', regionIds),
  ]);

  const regionName = (row: Row): string | null => {
    const r = toRefId(row.region_id);
    const region = r ? regions.get(r) : undefined;
    if (region) return str(region.name);
    const d = toRefId(row.district_id);
    const district = d ? districts.get(d) : undefined;
    return district && isRecord(district.region)
      ? str(district.region.name)
      : null;
  };
  const districtName = (row: Row): string | null => {
    const d = toRefId(row.district_id);
    const district = d ? districts.get(d) : undefined;
    return district ? str(district.name) : null;
  };

  const out = new Map<string, TrackingRef>();
  const put = (ref: TrackingRef) => out.set(`${ref.kind}:${ref.id}`, ref);

  for (const [id, m] of markets)
    put({
      kind: 'market',
      id,
      name: str(m.name),
      role: str(m.role),
      status: str(m.status),
      phone_number: str(m.phone_number),
      extra_number: str(m.extra_number),
      username: str(m.username),
      address: str(m.address),
      district_name: districtName(m),
      region_name: regionName(m),
    });
  for (const [id, c] of customers)
    put({
      kind: 'customer',
      id,
      name: str(c.name),
      phone_number: str(c.phone_number),
      extra_number: str(c.extra_number),
      address: str(c.address),
      district_name: districtName(c),
      region_name: regionName(c),
    });
  for (const kind of ['courier', 'user'] as const)
    for (const id of ids[kind]) {
      const u = users.get(id);
      if (!u) continue;
      put({
        kind,
        id,
        name: str(u.name),
        role: str(u.role),
        status: str(u.status),
        phone_number: str(u.phone_number),
        username: str(u.username),
      });
    }
  for (const [id, b] of branches)
    put({
      kind: 'branch',
      id,
      name: str(b.name),
      code: str(b.code),
      type: str(b.type),
      status: str(b.status),
      phone_number: str(b.phone_number),
      address: str(b.address),
      district_name: districtName(b),
      region_name: regionName(b),
    });
  for (const [id, p] of posts) {
    const courierId = toRefId(p.courier_id);
    const courier = courierId ? users.get(courierId) : undefined;
    put({
      kind: 'post',
      id,
      status: str(p.status),
      order_quantity: num(p.order_quantity),
      post_total_price: num(p.post_total_price),
      courier_id: courierId,
      courier_name: courier ? str(courier.name) : null,
      courier_phone: courier ? str(courier.phone_number) : null,
      region_name: regionName(p),
      created_at: iso(p.created_at),
    });
  }
  for (const [id, d] of districts)
    if (ids.district.has(id))
      put({
        kind: 'district',
        id,
        name: str(d.name),
        region_name: isRecord(d.region) ? str(d.region.name) : null,
      });
  for (const [id, r] of regions)
    if (ids.region.has(id)) put({ kind: 'region', id, name: str(r.name) });
  return out;
}

/**
 * Tarix javobiga `old_ref` / `new_ref` qo'shadi. Ochiladigan id bo'lmasa
 * yoki hech biri topilmasa — ASL javob (mutatsiyasiz). Xato — ASL javob.
 */
export async function attachTrackingAuditRefs(
  response: unknown,
  clients: TrackingRefClients,
): Promise<unknown> {
  try {
    const events = trackingEvents(response);
    if (!events?.length) return response;
    const ids = collectIds(events);
    if (Object.values(ids).every((set) => !set.size)) return response;

    const refs = await resolveRefs(ids, clients);
    if (!refs.size) return response;

    const refFor = (field: unknown, value: unknown): TrackingRef | null => {
      const kind = TRACKING_REF_KIND_BY_FIELD[String(field)];
      const id = toRefId(value);
      return kind && id ? (refs.get(`${kind}:${id}`) ?? null) : null;
    };

    const next = events.map((event) => {
      if (!isRecord(event) || !isRecord(event.audit)) return event;
      const changes: unknown = event.audit.changes;
      if (!Array.isArray(changes)) return event;
      let changed = false;
      const nextChanges = (changes as unknown[]).map((change) => {
        if (!isRecord(change)) return change;
        const oldRef = refFor(change.field, change.old);
        const newRef = refFor(change.field, change.new);
        if (!oldRef && !newRef) return change;
        changed = true;
        return {
          ...change,
          ...(oldRef ? { old_ref: oldRef } : {}),
          ...(newRef ? { new_ref: newRef } : {}),
        };
      });
      return changed
        ? { ...event, audit: { ...event.audit, changes: nextChanges } }
        : event;
    });

    return Array.isArray(response)
      ? next
      : { ...(response as Row), data: next };
  } catch (err: unknown) {
    logger.warn(
      `tarix id kartalari: ${err instanceof Error ? err.message : 'xato'}`,
    );
    return response;
  }
}
