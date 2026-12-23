import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  EntityManager,
  EntityMetadata,
  ObjectLiteral,
  Repository,
} from 'typeorm';
import { OutboxEvent, type ActivityLogInput } from '@app/common';
import { Order } from '../entities/order.entity';
import type { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';

/**
 * To'plam yozuvi (staging 2026-12-22: bekor pochtadan 150 ta qabul — 11 s,
 * shundan 10,6 s order-service'da har buyurtma alohida tranzaksiyada
 * yozilishi). `updateFull` mantig'i o'zgarmaydi — faqat ma'lumotlar bazasi
 * bilan ishlash to'plamga yig'iladi:
 *
 * - hamma buyurtma bitta so'rov bilan qulflanadi va yuklanadi;
 * - `updateFull` har buyurtmani xotirada o'zgartiradi; uning `manager` orqali
 *   o'qishi (qulf ostidagi tekshiruv, bildirishnoma hook'i) xotiradagi
 *   holatni oladi;
 * - `save` lar yig'iladi: buyurtmalar bitta UPDATE, tracking / custody /
 *   outbox / jurnal har biri bitta ko'p qatorli INSERT, hammasi bitta
 *   tranzaksiyada.
 *
 * Kutilmagan har qanday murojaat (`manager.query`, boshqa jadvalga yozish,
 * `branch` munosabatini o'qish …) `OrderBatchUnsupportedError` — to'plam
 * bekor qilinadi va chaqiruvchi eski yo'lga (har buyurtma alohida) qaytadi.
 */
export class OrderBatchUnsupportedError extends Error {
  constructor(what: string) {
    super(`to'plam yozuvi qo'llamaydi: ${what}`);
    this.name = 'OrderBatchUnsupportedError';
  }
}

/** Joriy `updateFull` chaqiruvi to'plamdagi qaysi buyurtma uchun. */
export interface OrderBatchSlot {
  readonly scope: OrderBatchWriteScope;
  readonly id: string;
}

export const orderBatchWrite = new AsyncLocalStorage<OrderBatchSlot>();

/** To'plamdagi bitta buyurtmaning yozuvlari — muvaffaqiyatli bo'lsagina qo'shiladi. */
interface SlotWrites {
  saved: Order | null;
  tracking: OrderTracking[];
  custody: OrderCustodyEvent[];
  outbox: OutboxEvent[];
  activity: ActivityLogInput | null;
  afterCommit: Array<() => void>;
}

const emptyWrites = (): SlotWrites => ({
  saved: null,
  tracking: [],
  custody: [],
  outbox: [],
  activity: null,
  afterCommit: [],
});

const INSERT_CHUNK = 500;

/** Buyurtma repozitoriysida ruxsat etilgan, DB'ga tegmaydigan usullar. */
const REPO_PURE_METHODS = new Set([
  'create',
  'merge',
  'hasId',
  'getId',
  'metadata',
  'target',
  'manager',
  'queryRunner',
]);

/** Boshqa jadvallardan o'qish — tranzaksiya ichida to'g'ridan-to'g'ri. */
const REPO_READ_METHODS = new Set([
  'find',
  'findBy',
  'findOne',
  'findOneBy',
  'findAndCount',
  'findAndCountBy',
  'count',
  'countBy',
  'exist',
  'exists',
  'existsBy',
]);

/** `manager` ning DB'ga tegmaydigan xossalari. */
const MANAGER_PASS_THROUGH = new Set([
  'connection',
  'queryRunner',
  '@instanceof',
]);

const cloneValue = (value: unknown): unknown => {
  if (value instanceof Date) return new Date(value.getTime());
  if (value && typeof value === 'object') return structuredClone(value);
  return value;
};

/** Ikki holatni solishtirish uchun DB ko'rinishi (driver qiymati). */
const serialize = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }
  return null;
};

const whereId = (options: unknown): string | null => {
  const where = (options as { where?: unknown } | null)?.where;
  if (!where || typeof where !== 'object' || Array.isArray(where)) return null;
  const keys = Object.keys(where).filter(
    (key) => (where as Record<string, unknown>)[key] !== undefined,
  );
  const allowed = keys.every((key) => key === 'id' || key === 'isDeleted');
  const id = (where as { id?: unknown }).id;
  if (!allowed || (typeof id !== 'string' && typeof id !== 'number')) {
    return null;
  }
  if (
    keys.includes('isDeleted') &&
    (where as { isDeleted?: unknown }).isDeleted !== false
  ) {
    return null;
  }
  return String(id);
};

const relationNames = (options: unknown): string[] => {
  const relations = (options as { relations?: unknown } | null)?.relations;
  if (!relations) return [];
  if (Array.isArray(relations)) return relations.map(String);
  if (typeof relations === 'object') {
    return Object.entries(relations)
      .filter(([, on]) => Boolean(on))
      .map(([name]) => name);
  }
  return typeof relations === 'string' ? [relations] : [];
};

export class OrderBatchWriteScope {
  private readonly originals = new Map<string, Order>();
  private readonly current = new Map<string, Order>();
  private readonly items = new Map<string, OrderItem[]>();
  private readonly branches = new Map<string, unknown>();
  private readonly slots = new Map<string, SlotWrites>();
  private readonly done: SlotWrites[] = [];
  readonly manager: EntityManager;

  constructor(
    private readonly realManager: EntityManager,
    rows: Order[],
  ) {
    for (const row of rows) {
      const id = String(row.id);
      this.items.set(
        id,
        (row.items ?? []).map((item) => ({ ...item })),
      );
      this.branches.set(id, row.branch ? { ...row.branch } : null);
      this.originals.set(id, this.cloneOrder(row));
      this.current.set(id, this.cloneOrder(row));
    }
    this.manager = this.createManager();
  }

  has(id: string): boolean {
    return this.current.has(id);
  }

  /** `findById` o'rnida: `updateFull` o'zgartiradigan alohida nusxa. */
  takeOrder(id: string): Order {
    const state = this.current.get(id);
    if (!state) throw new OrderBatchUnsupportedError(`buyurtma #${id} yo'q`);
    const order = this.cloneOrder(state);
    order.items = this.cloneItems(id);
    order.branch = cloneValue(this.branches.get(id)) as Order['branch'];
    return order;
  }

  begin(id: string): void {
    this.slots.set(id, emptyWrites());
  }

  /** Buyurtma muvaffaqiyatli: yozuvlari to'plamga, holati keyingi o'qishlarga. */
  commit(id: string): void {
    const writes = this.slots.get(id);
    this.slots.delete(id);
    if (!writes) return;
    if (writes.saved) this.current.set(id, writes.saved);
    this.done.push(writes);
  }

  /** Buyurtma rad etildi: hech narsasi yozilmaydi. */
  discard(id: string): void {
    this.slots.delete(id);
  }

  recordActivity(id: string, input: ActivityLogInput): void {
    this.slot(id).activity = input;
  }

  recordAfterCommit(id: string, run: () => void): void {
    this.slot(id).afterCommit.push(run);
  }

  get writtenCount(): number {
    return this.done.filter((writes) => writes.saved).length;
  }

  /** Hamma yig'ilgan yozuv — bitta tranzaksiyada (chaqiruvchi ochgan). */
  async flush(
    writeActivity: (
      manager: EntityManager,
      inputs: ActivityLogInput[],
    ) => Promise<void>,
  ): Promise<void> {
    await this.flushOrders();
    await this.insertAll(
      OrderTracking,
      this.done.flatMap((writes) => writes.tracking),
    );
    await this.insertAll(
      OrderCustodyEvent,
      this.done.flatMap((writes) => writes.custody),
    );
    await this.insertAll(
      OutboxEvent,
      this.done.flatMap((writes) => writes.outbox),
    );
    const activity = this.done.flatMap((writes) =>
      writes.activity ? [writes.activity] : [],
    );
    if (activity.length) await writeActivity(this.realManager, activity);
  }

  /** Tranzaksiya yopilgach (hamkor sinxroni) — eski yo'ldagi kabi. */
  runAfterCommit(): void {
    for (const writes of this.done) {
      for (const run of writes.afterCommit) run();
    }
  }

  // ── ichki ───────────────────────────────────────────────────────────────

  private slot(id: string): SlotWrites {
    const writes = this.slots.get(id);
    if (!writes) {
      throw new OrderBatchUnsupportedError(`buyurtma #${id} ochiq emas`);
    }
    return writes;
  }

  private activeSlot(): { id: string; writes: SlotWrites } {
    const store = orderBatchWrite.getStore();
    if (!store || store.scope !== this) {
      throw new OrderBatchUnsupportedError('to‘plamdan tashqari yozuv');
    }
    return { id: store.id, writes: this.slot(store.id) };
  }

  private cloneOrder(source: Order): Order {
    const order = new Order();
    for (const [key, value] of Object.entries(source)) {
      if (key === 'display_status' || key === 'items' || key === 'branch') {
        continue;
      }
      (order as unknown as Record<string, unknown>)[key] = cloneValue(value);
    }
    // `@AfterLoad` getter'i (yuklangan buyurtmadagi kabi).
    const afterLoad = (
      Order.prototype as unknown as {
        computeDisplayStatus?: (this: Order) => void;
      }
    ).computeDisplayStatus;
    afterLoad?.call(order);
    return order;
  }

  private cloneItems(id: string): OrderItem[] {
    return (this.items.get(id) ?? []).map((item) => ({ ...item }));
  }

  /** O'qish: joriy buyurtmaning saqlangani, bo'lmasa to'plamdagi holat. */
  private readOrder(id: string, relations: string[]): Order {
    if (relations.some((name) => name !== 'items')) {
      throw new OrderBatchUnsupportedError(
        `buyurtma munosabati: ${relations.join(', ')}`,
      );
    }
    const store = orderBatchWrite.getStore();
    const saved =
      store?.scope === this && store.id === id
        ? (this.slots.get(id)?.saved ?? null)
        : null;
    const state = saved ?? this.current.get(id);
    if (!state) throw new OrderBatchUnsupportedError(`buyurtma #${id} yo'q`);
    const order = this.cloneOrder(state);
    if (relations.includes('items')) order.items = this.cloneItems(id);
    return order;
  }

  private createManager(): EntityManager {
    const real = this.realManager;
    const repos = new Map<unknown, unknown>();
    const managerProxy: EntityManager = new Proxy(real, {
      get: (target, prop) => {
        if (prop === 'getRepository') {
          return (entity: unknown) => {
            if (!repos.has(entity)) {
              repos.set(entity, this.createRepository(entity, managerProxy));
            }
            return repos.get(entity);
          };
        }
        if (typeof prop === 'symbol' || MANAGER_PASS_THROUGH.has(prop)) {
          return Reflect.get(target, prop, target) as unknown;
        }
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        return () => {
          throw new OrderBatchUnsupportedError(`manager.${prop}`);
        };
      },
    });
    return managerProxy;
  }

  private createRepository(
    entity: unknown,
    managerProxy: EntityManager,
  ): Repository<ObjectLiteral> {
    const real = this.realManager.getRepository(
      entity as typeof Order,
    ) as unknown as Repository<ObjectLiteral>;
    const collected =
      entity === OrderTracking
        ? 'tracking'
        : entity === OrderCustodyEvent
          ? 'custody'
          : entity === OutboxEvent
            ? 'outbox'
            : null;
    const isOrder = entity === Order;
    return new Proxy(real, {
      get: (target, prop) => {
        if (prop === 'manager') return managerProxy;
        if (typeof prop === 'symbol') {
          return Reflect.get(target, prop, target) as unknown;
        }
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (prop === 'save' && (isOrder || collected)) {
          return (row: unknown) =>
            Promise.resolve().then(() => {
              if (Array.isArray(row)) {
                throw new OrderBatchUnsupportedError(`${String(prop)}([])`);
              }
              const { id, writes } = this.activeSlot();
              if (isOrder) {
                if (String((row as Order).id) !== id) {
                  throw new OrderBatchUnsupportedError(
                    `boshqa buyurtmani saqlash (#${String((row as Order).id)})`,
                  );
                }
                writes.saved = this.cloneOrder(row as Order);
              } else if (collected === 'tracking') {
                writes.tracking.push(row as OrderTracking);
              } else if (collected === 'custody') {
                writes.custody.push(row as OrderCustodyEvent);
              } else {
                writes.outbox.push(row as OutboxEvent);
              }
              return row;
            });
        }
        if (isOrder && (prop === 'findOne' || prop === 'find')) {
          return (options: unknown) =>
            Promise.resolve().then(() => {
              const id = whereId(options);
              if (id !== null && this.has(id)) {
                const order = this.readOrder(id, relationNames(options));
                return prop === 'find' ? [order] : order;
              }
              if (id === null) {
                throw new OrderBatchUnsupportedError(`Order.${prop}(…)`);
              }
              // To'plamdan tashqari buyurtma — tranzaksiya ichida DB'dan.
              return bound(options);
            });
        }
        if (REPO_PURE_METHODS.has(prop)) return bound;
        if (!isOrder && !collected && REPO_READ_METHODS.has(prop)) {
          return bound;
        }
        return () => {
          throw new OrderBatchUnsupportedError(
            `${real.metadata.name}.${String(prop)}`,
          );
        };
      },
    });
  }

  private async insertAll<T extends ObjectLiteral>(
    entity: new () => T,
    rows: T[],
  ): Promise<void> {
    const repo = this.realManager.getRepository<T>(entity);
    for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
      await repo.insert(rows.slice(start, start + INSERT_CHUNK));
    }
  }

  /**
   * O'zgargan ustunlar — bitta `UPDATE … FROM jsonb_array_elements`. TypeORM
   * `save` kabi faqat o'zgarganlari va `updatedAt`.
   */
  private async flushOrders(): Promise<void> {
    const metadata = this.realManager.connection.getMetadata(Order);
    const columns = metadata.columns.filter(
      (column) =>
        !column.isPrimary &&
        !column.isVirtual &&
        !column.isCreateDate &&
        !column.isUpdateDate &&
        !column.isVersion &&
        !column.isDeleteDate &&
        column.propertyPath === column.propertyName,
    );
    const driver = this.realManager.connection.driver;
    const dbValue = (column: (typeof columns)[number], order: Order) => {
      const raw = (order as unknown as Record<string, unknown>)[
        column.propertyName
      ];
      if (raw === undefined) return undefined;
      return driver.preparePersistentValue(raw, column) as unknown;
    };

    const changed = new Map<string, (typeof columns)[number]>();
    const rows: Array<{ id: string; order: Order }> = [];
    for (const writes of this.done) {
      const saved = writes.saved;
      if (!saved) continue;
      const id = String(saved.id);
      const original = this.originals.get(id);
      if (!original) {
        throw new OrderBatchUnsupportedError(`asl holat yo'q #${id}`);
      }
      let any = false;
      for (const column of columns) {
        const next = dbValue(column, saved);
        if (next === undefined) continue;
        if (serialize(dbValue(column, original)) === serialize(next)) continue;
        if (column.isArray) {
          throw new OrderBatchUnsupportedError(
            `massiv ustun ${column.databaseName}`,
          );
        }
        changed.set(column.databaseName, column);
        any = true;
      }
      if (any) rows.push({ id, order: saved });
    }
    if (!rows.length || !changed.size) return;

    const types = await this.columnTypes(metadata);
    const sets: string[] = [];
    for (const [name] of changed) {
      const type = types.get(name);
      if (!type || type.endsWith('[]')) {
        throw new OrderBatchUnsupportedError(`ustun turi ${name}: ${type}`);
      }
      sets.push(`${driver.escape(name)} = (r->>${quote(name)})::${type}`);
    }
    const updateDate = metadata.updateDateColumn;
    if (updateDate) {
      sets.push(
        `${driver.escape(updateDate.databaseName)} = CURRENT_TIMESTAMP`,
      );
    }
    const payload = rows.map(({ id, order }) => {
      const row: Record<string, string | null> = { id };
      for (const [name, column] of changed) {
        row[name] = serialize(dbValue(column, order));
      }
      return row;
    });
    const table = metadata.schema
      ? `${driver.escape(metadata.schema)}.${driver.escape(metadata.tableName)}`
      : driver.escape(metadata.tableName);
    const primary = metadata.primaryColumns[0];
    const result: unknown = await this.realManager.query(
      `UPDATE ${table} AS o SET ${sets.join(', ')}
         FROM jsonb_array_elements($1::jsonb) AS r
        WHERE o.${driver.escape(primary.databaseName)} = (r->>'id')::bigint`,
      [JSON.stringify(payload)],
    );
    const affected = Array.isArray(result) ? Number(result[1]) : NaN;
    if (Number.isFinite(affected) && affected !== rows.length) {
      throw new OrderBatchUnsupportedError(
        `UPDATE ${affected}/${rows.length} qator`,
      );
    }
  }

  private async columnTypes(
    metadata: EntityMetadata,
  ): Promise<Map<string, string>> {
    const cached = columnTypeCache.get(metadata.tablePath);
    if (cached) return cached;
    const regclass = metadata.schema
      ? `"${metadata.schema}"."${metadata.tableName}"`
      : `"${metadata.tableName}"`;
    const rows: Array<{ name: string; type: string }> =
      await this.realManager.query(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_attribute a
          WHERE a.attrelid = to_regclass($1)
            AND a.attnum > 0 AND NOT a.attisdropped`,
        [regclass],
      );
    const types = new Map(rows.map((row) => [row.name, row.type]));
    columnTypeCache.set(metadata.tablePath, types);
    return types;
  }
}

const columnTypeCache = new Map<string, Map<string, string>>();

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
