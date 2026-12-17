import { SettlementStatus } from '@app/common';

/**
 * «PUL HOLATI» FILTRI (rollback rejasi, 2-bosqich qoldig'i; ega 2026-12-07
 * «Topshirish» holati) — GET /orders va tab sonlari:
 *   • `open`    — topshirilmagan (belgi: «Pul sizda», «Pul kuryerda»,
 *                 «Filialda — bosh ofisga topshirilmagan»);
 *   • `partial` — qisman yoki oldindan topshirilgan puldan yopiladi
 *                 (belgining ko'k rangi: `partial` + `covered`);
 *   • `handed`  — topshirilgan (yashil: «Filialga / Bosh ofisga topshirilgan»).
 * «Topshiriladigan pul yo'q» (`nothing_due`) hech biriga kirmaydi.
 *
 * Guruh FE belgisi (`cashHandoverBadge`) qaysi bo'g'inni ko'rsatsa, o'sha
 * bo'g'in bo'yicha — ro'yxatdagi rang va filtr hech qachon ajralmaydi:
 *   • kuryer — o'z bo'g'ini (kuryer → filial / HQ);
 *   • menejer / filial / superadmin — eng ilg'or bo'g'in: filial qatori bo'lsa
 *     filial → HQ (pul hali kuryerda bo'lsa — kuryer bo'g'ini), HQ kuryeri
 *     sotuvida (`branch_id` NULL, faqat superadmin) — kuryer bo'g'ini.
 */
export const CASH_HANDOVER_FILTERS = ['open', 'partial', 'handed'] as const;
export type CashHandoverFilterStage = (typeof CASH_HANDOVER_FILTERS)[number];

export type CashHandoverViewerRole = 'admin' | 'manager' | 'courier';

export interface CashHandoverFilter {
  stage: CashHandoverFilterStage;
  viewer: {
    role: CashHandoverViewerRole;
    /** Kuryer — o'zi. */
    id?: string | null;
    /** Menejer / filial — o'z filiali. */
    branch_id?: string | null;
  };
}

/** Belgi bosqichi → filtr guruhi (`null` — hech biriga kirmaydi). */
export function cashHandoverGroupOf(
  stage: string | null | undefined,
): CashHandoverFilterStage | null {
  switch (stage) {
    case 'open':
    case 'at_courier':
      return 'open';
    case 'partial':
    case 'covered':
      return 'partial';
    case 'handed':
      return 'handed';
    default:
      return null;
  }
}

const DIGITS = /^\d{1,18}$/;
const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

/**
 * Filtrni tekshiradi: noto'g'ri bosqich, rol yoki doirasiz (kuryer id'siz,
 * menejer filialisiz) — `null` (chaqiruvchi hech narsa qaytarmaydi).
 */
export function normalizeCashHandoverFilter(
  raw: unknown,
): CashHandoverFilter | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { stage?: unknown; viewer?: unknown };
  const stage = text(value.stage).toLowerCase();
  if (!(CASH_HANDOVER_FILTERS as readonly string[]).includes(stage)) {
    return null;
  }
  const viewer = (value.viewer ?? {}) as {
    role?: unknown;
    id?: unknown;
    branch_id?: unknown;
  };
  const role = text(viewer.role).toLowerCase();
  if (role === 'courier') {
    const id = text(viewer.id);
    return DIGITS.test(id)
      ? { stage: stage as CashHandoverFilterStage, viewer: { role, id } }
      : null;
  }
  if (role === 'manager') {
    const branchId = text(viewer.branch_id);
    return DIGITS.test(branchId)
      ? {
          stage: stage as CashHandoverFilterStage,
          viewer: { role, branch_id: branchId },
        }
      : null;
  }
  if (role === 'admin') {
    return { stage: stage as CashHandoverFilterStage, viewer: { role } };
  }
  return null;
}

const HANDED_COURIER_SQL = [
  SettlementStatus.COURIER_SETTLED,
  SettlementStatus.BRANCH_SETTLED,
  SettlementStatus.MARKET_SETTLED,
]
  .map((status) => `'${status}'`)
  .join(', ');
const HANDED_BRANCH_SQL = [
  SettlementStatus.BRANCH_SETTLED,
  SettlementStatus.MARKET_SETTLED,
]
  .map((status) => `'${status}'`)
  .join(', ');

/**
 * `handed` — SQL (`EXISTS` sotuv qatori), FIFO kerak emas: topshirilgan
 * qatorlar holatidan aniq. `alias` — buyurtma aliasi, `table` — to'liq
 * qo'shtirnoqli `order_settlement` yo'li. Holatlar enum doimiylari
 * (foydalanuvchi kiritmasi emas); id/filial — parametr.
 */
export function cashHandoverHandedSql(
  filter: CashHandoverFilter,
  table: string,
  alias = 'order',
): { sql: string; params: Record<string, unknown> } {
  const base =
    `EXISTS (SELECT 1 FROM ${table} "cash_sale" ` +
    `WHERE "cash_sale"."order_id" = "${alias}"."id" ` +
    `AND "cash_sale"."kind" = 'sale' AND "cash_sale"."is_deleted" = false AND `;
  const courierHanded =
    `"cash_sale"."status" IN (${HANDED_COURIER_SQL}) ` +
    `AND "cash_sale"."courier_amount" > 0`;
  const branchHanded =
    `"cash_sale"."status" IN (${HANDED_BRANCH_SQL}) ` +
    `AND ("cash_sale"."branch_amount" - "cash_sale"."market_paid_by_branch_amount") > 0`;
  const { viewer } = filter;
  if (viewer.role === 'courier') {
    return {
      sql: `${base}"cash_sale"."courier_id" = :cashHandoverCourierId AND ${courierHanded})`,
      params: { cashHandoverCourierId: viewer.id },
    };
  }
  if (viewer.role === 'manager') {
    return {
      sql: `${base}"cash_sale"."branch_id" = :cashHandoverBranchId AND ${branchHanded})`,
      params: { cashHandoverBranchId: viewer.branch_id },
    };
  }
  return {
    sql:
      `${base}(("cash_sale"."branch_id" IS NOT NULL AND ${branchHanded}) ` +
      `OR ("cash_sale"."branch_id" IS NULL AND ${courierHanded})))`,
    params: {},
  };
}
