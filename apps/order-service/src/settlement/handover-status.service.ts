import { Injectable, Logger, Optional } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DataSource, In } from 'typeorm';
import { formatOrderNumber, Roles, SettlementStatus } from '@app/common';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from '../entities/order-settlement-branch-market-carry.entity';
import { OrderLookupService } from '../lookup/order-lookup.service';
import { successRes } from '../../../../libs/common/helpers/response';
import { branchToHqLeg } from './order-settlement.service';
import {
  cashHandoverGroupOf,
  type CashHandoverFilter,
} from './cash-handover-filter';
import {
  coverageIdentityHolds,
  simulateCarryCoverage,
  type HandoverCoverage,
  type HandoverLedgerRow,
  type HandoverRowCoverage,
} from './handover-coverage';

/**
 * «TOPSHIRISH» HOLATI VA KASSA TARKIBI (ega, 2026-12-07) — FAQAT O'QISH.
 *
 * Kuryer va menejer uchun market to'lovi o'rniga o'z puli: qaysi buyurtma
 * puli keyingi tomonga yetgan, qaysi biri qisman, qaysi biri hali yo'q.
 *
 *  • Kuryer bo'g'ini (kuryer → filial; HQ kuryeri → HQ): sotuv qatori
 *    PENDING — kuryerda (qoldiq qoplashi `simulateCarryCoverage` bilan),
 *    COURIER_SETTLED va undan keyin — topshirilgan.
 *  • Filial bo'g'ini (filial → HQ): PENDING — pul hali kuryerda,
 *    COURIER_SETTLED — filialda (filial qoldig'i qoplashi), BRANCH_SETTLED /
 *    MARKET_SETTLED — HQ'ga topshirilgan.
 *
 * Kassa tarkibi yig'indilari AYNAN `getBranchSettlementSummary` (menejer
 * paneli: «olinishi kerak», «berilishi kerak») va kuryer kassasi invarianti
 * (kassa = Σ PENDING − qoldiq) formulalari bilan; mos kelishi PG spec'da
 * tekshiriladi. Har natija `coverageIdentityHolds` dan o'tadi — o'tmasa
 * javob berilmaydi (500), noto'g'ri raqam ko'rsatilmaydi.
 */

export type HandoverStage =
  /** Hali topshirilmagan. */
  | 'open'
  /** Oldindan topshirilgan pul qisman qoplaydi (FIFO navbatidagi qator). */
  | 'partial'
  /** Oldindan topshirilgan pul to'liq qoplaydi — keyingi topshirishda yopiladi. */
  | 'covered'
  /** Topshirilgan. */
  | 'handed'
  /** Topshiriladigan pul yo'q (0 yoki manfiy oyoq). */
  | 'nothing_due';

export interface HandoverLegView {
  stage: HandoverStage;
  /** Shu bo'g'indagi summa (so'm, ishorali). */
  amount: number;
  /** Topshirilgan yoki oldindan topshirilgan puldan qoplangan qism. */
  handed: number;
  /** Hali topshirilishi kerak bo'lgan qism. */
  open: number;
}

export interface OrderHandoverStatus {
  /** Kuryer → filial (`to: 'branch'`) yoki HQ kuryeri → HQ (`to: 'hq'`). */
  courier: (HandoverLegView & { to: 'branch' | 'hq' }) | null;
  /** Filial → HQ. Pul hali kuryerda bo'lsa — `at_courier`. */
  branch:
    | (Omit<HandoverLegView, 'stage'> & {
        stage: HandoverStage | 'at_courier';
        /** Filial marketga o'z kassasidan to'lagan qism (PR-C). */
        paid_to_market_by_branch: number;
      })
    | null;
}

export interface HandoverRequester {
  id?: string | number | null;
  roles?: unknown;
  branch_id?: string | number | null;
}

export interface BreakdownRow {
  settlement_id: string;
  order_id: string;
  order_number: string | null;
  kind: string;
  created_at: string;
  amount: number;
  handed: number;
  open: number;
  stage: HandoverStage | 'credit';
}

export interface CoverageSection {
  rows: BreakdownRow[];
  /** Oldindan topshirilgan qoldiq (musbat) yoki qarz (manfiy). */
  carry: number;
  /** Ochiq qatorlardan ortgan oldindan topshirilgan pul. */
  leftover: number;
  /** Manfiy qoldiqning yopilmagan qismi. */
  debt: number;
  /** Σ summa − qoldiq. */
  total: number;
}

const MAX_ORDER_IDS = 200;
/** Bitta bo'g'in tomoni uchun javobdagi qatorlar chegarasi (yig'indi to'liq). */
export const BREAKDOWN_ROW_LIMIT = 2000;

const tiyin = (value: unknown): number =>
  Math.round((Number(value ?? 0) || 0) * 100);
const som = (value: number): number => value / 100;
const norm = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const HANDED_COURIER: readonly string[] = [
  SettlementStatus.COURIER_SETTLED,
  SettlementStatus.BRANCH_SETTLED,
  SettlementStatus.MARKET_SETTLED,
];
const HANDED_BRANCH: readonly string[] = [
  SettlementStatus.BRANCH_SETTLED,
  SettlementStatus.MARKET_SETTLED,
];

type ViewerRole = 'admin' | 'manager' | 'courier' | null;

/** Kim qaysi bo'g'inni ko'radi. Ro'yxatda yo'q rol — hech narsa (fail-closed). */
export function handoverViewerRole(roles: unknown): ViewerRole {
  const list = (Array.isArray(roles) ? roles : [])
    .map((role) => String(role).trim().toLowerCase())
    .filter(Boolean);
  if (
    list.includes(String(Roles.SUPERADMIN)) ||
    list.includes(String(Roles.ADMIN))
  ) {
    return 'admin';
  }
  if (
    list.includes(String(Roles.MANAGER)) ||
    list.includes(String(Roles.BRANCH))
  ) {
    return 'manager';
  }
  if (list.includes(String(Roles.COURIER))) return 'courier';
  return null;
}

const stageOf = (item: HandoverRowCoverage): HandoverStage => {
  switch (item.state) {
    case 'covered':
      return 'covered';
    case 'partial':
      return 'partial';
    case 'open':
      return 'open';
    default:
      // 'zero', 'credit_used', 'credit_open' — topshiriladigan pul yo'q.
      return 'nothing_due';
  }
};

@Injectable()
export class HandoverStatusService {
  private readonly logger = new Logger(HandoverStatusService.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly lookup?: OrderLookupService,
  ) {}

  private unavailable(message: string): never {
    throw new RpcException({ statusCode: 503, message });
  }

  private async carryTablePresent(): Promise<boolean> {
    const schema =
      (this.dataSource.options as { schema?: string } | undefined)?.schema ||
      'public';
    const rows: Array<{ t: string | null }> = await this.dataSource.query(
      'SELECT to_regclass($1) AS t',
      [`${schema}.order_settlement_carry`],
    );
    return Boolean(rows?.[0]?.t);
  }

  /** Qoldiqlar (ishorali), qat'iy: baza xatosi — 503. */
  private async loadCarries(
    level: 'courier_to_branch' | 'branch_to_hq',
    partyIds: string[],
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!partyIds.length) return out;
    if (!(await this.carryTablePresent())) return out;
    const rows = await this.dataSource
      .getRepository(OrderSettlementCarry)
      .find({
        where: { level, party_id: In(partyIds), isDeleted: false },
      });
    for (const row of rows ?? []) {
      const key = String(row.party_id);
      out.set(key, (out.get(key) ?? 0) + (Number(row.amount) || 0));
    }
    return out;
  }

  /** Filial marketga oldindan to'lagan, qatorga bog'lanmagan qism (X, M). */
  private async branchMarketCarry(branchId: string): Promise<number> {
    const schema =
      (this.dataSource.options as { schema?: string } | undefined)?.schema ||
      'public';
    const [{ t }]: Array<{ t: string | null }> = await this.dataSource.query(
      'SELECT to_regclass($1) AS t',
      [`${schema}.order_settlement_branch_market_carry`],
    );
    if (!t) return 0;
    const rows = await this.dataSource
      .getRepository(OrderSettlementBranchMarketCarry)
      .find({ where: { branch_id: branchId, isDeleted: false } });
    return (rows ?? []).reduce(
      (sum, row) => sum + (Number(row.amount) || 0),
      0,
    );
  }

  private async hqBranchId(): Promise<string | null> {
    const id = String((await this.lookup?.getHqBranchId()) ?? '').trim();
    return id || null;
  }

  /** Kuryerlarning PENDING qatorlari (HAMMA turdagi — kassa ham shunday). */
  private async pendingCourierRows(
    courierIds: string[],
  ): Promise<OrderSettlement[]> {
    if (!courierIds.length) return [];
    return this.dataSource.getRepository(OrderSettlement).find({
      where: {
        courier_id: In(courierIds),
        status: SettlementStatus.PENDING,
        isDeleted: false,
      },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
  }

  /** Filialning qatorlari berilgan holatlarda (HAMMA turdagi). */
  private async branchRows(
    branchIds: string[],
    statuses: SettlementStatus[],
  ): Promise<OrderSettlement[]> {
    if (!branchIds.length) return [];
    return this.dataSource.getRepository(OrderSettlement).find({
      where: {
        branch_id: In(branchIds),
        status: In(statuses),
        isDeleted: false,
      },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
  }

  private coverage(
    rows: OrderSettlement[],
    leg: (row: OrderSettlement) => number,
    carry: number,
  ): HandoverCoverage {
    const ledger: HandoverLedgerRow[] = rows.map((row) => ({
      id: String(row.id),
      order_id: String(row.order_id ?? ''),
      createdAt: row.createdAt,
      leg: leg(row),
    }));
    const result = simulateCarryCoverage(ledger, carry);
    if (!coverageIdentityHolds(result)) {
      // Sof funksiya — bu yerga yetmasligi kerak; yetsa raqam ko'rsatilmaydi.
      this.logger.error(
        `handover coverage ayniyati buzildi: rows=${rows.length} carry=${carry}`,
      );
      throw new RpcException({
        statusCode: 500,
        message: "Topshirish holatini hisoblab bo'lmadi",
      });
    }
    return result;
  }

  // ── Buyurtmalar ro'yxati / tafsiloti: `handover` maydoni ─────────────────

  /**
   * RPC `order.handover.status` — id lar bo'yicha (≤ 200). Natija har id
   * uchun: `handover` yoki `null` (sotuv qatori yo'q / rol ko'rmaydi).
   */
  async statusForOrders(data: {
    order_ids?: unknown;
    requester?: HandoverRequester;
  }) {
    const ids = [
      ...new Set(
        (Array.isArray(data?.order_ids) ? data.order_ids : [])
          .map(norm)
          .filter((id) => /^\d{1,18}$/.test(id)),
      ),
    ].slice(0, MAX_ORDER_IDS);
    const role = handoverViewerRole(data?.requester?.roles);
    const requesterId = norm(data?.requester?.id);
    const requesterBranch = norm(data?.requester?.branch_id);
    const empty = () =>
      successRes(
        { items: ids.map((id) => ({ order_id: id, handover: null })) },
        200,
        'Handover status',
      );
    if (!ids.length || !role) return empty();

    try {
      const sales = await this.dataSource.getRepository(OrderSettlement).find({
        where: { order_id: In(ids), kind: 'sale', isDeleted: false },
      });
      const saleByOrder = new Map(
        (sales ?? []).map((row) => [String(row.order_id), row]),
      );

      // Kim nimani ko'radi.
      const showCourier = (row: OrderSettlement) =>
        Boolean(norm(row.courier_id)) &&
        (role === 'admin' ||
          (role === 'courier' && norm(row.courier_id) === requesterId) ||
          (role === 'manager' &&
            Boolean(requesterBranch) &&
            norm(row.branch_id) === requesterBranch));
      const showBranch = (row: OrderSettlement) =>
        Boolean(norm(row.branch_id)) &&
        (role === 'admin' ||
          (role === 'manager' &&
            Boolean(requesterBranch) &&
            norm(row.branch_id) === requesterBranch));

      // Qoplash faqat ochiq (PENDING / COURIER_SETTLED) qatorlar uchun kerak.
      const courierIds = [
        ...new Set(
          (sales ?? [])
            .filter(
              (row) =>
                row.status === SettlementStatus.PENDING && showCourier(row),
            )
            .map((row) => norm(row.courier_id)),
        ),
      ];
      const branchIds = [
        ...new Set(
          (sales ?? [])
            .filter(
              (row) =>
                row.status === SettlementStatus.COURIER_SETTLED &&
                showBranch(row),
            )
            .map((row) => norm(row.branch_id)),
        ),
      ];
      const [courierRows, courierCarry, branchOpenRows, branchCarry, hqId] =
        await Promise.all([
          this.pendingCourierRows(courierIds),
          this.loadCarries('courier_to_branch', courierIds),
          this.branchRows(branchIds, [SettlementStatus.COURIER_SETTLED]),
          this.loadCarries('branch_to_hq', branchIds),
          branchIds.length ? this.hqBranchId() : Promise.resolve(null),
        ]);

      const courierCoverage = new Map<string, HandoverRowCoverage>();
      for (const courierId of courierIds) {
        const result = this.coverage(
          courierRows.filter((row) => norm(row.courier_id) === courierId),
          (row) => Number(row.courier_amount ?? 0) || 0,
          courierCarry.get(courierId) ?? 0,
        );
        for (const item of result.rows) courierCoverage.set(item.id, item);
      }
      const branchCoverage = new Map<string, HandoverRowCoverage>();
      for (const branchId of branchIds) {
        // C10: HQ nomidagi `branch_to_hq` qoldig'i hisobga olinmaydi.
        const carry = branchId === hqId ? 0 : (branchCarry.get(branchId) ?? 0);
        const result = this.coverage(
          branchOpenRows.filter((row) => norm(row.branch_id) === branchId),
          (row) => branchToHqLeg(row),
          carry,
        );
        for (const item of result.rows) branchCoverage.set(item.id, item);
      }

      const items = ids.map((orderId) => {
        const sale = saleByOrder.get(orderId);
        if (!sale) return { order_id: orderId, handover: null };
        const handover: OrderHandoverStatus = {
          courier: null,
          branch: null,
        };
        if (showCourier(sale)) {
          const amount = som(tiyin(sale.courier_amount));
          const to: 'branch' | 'hq' = norm(sale.branch_id) ? 'branch' : 'hq';
          if (HANDED_COURIER.includes(String(sale.status))) {
            handover.courier = {
              to,
              stage: tiyin(amount) > 0 ? 'handed' : 'nothing_due',
              amount,
              handed: Math.max(amount, 0),
              open: 0,
            };
          } else {
            const item = courierCoverage.get(String(sale.id));
            handover.courier = item
              ? {
                  to,
                  stage: stageOf(item),
                  amount: item.leg,
                  handed: item.covered,
                  open: Math.max(item.open, 0),
                }
              : null;
          }
        }
        if (showBranch(sale)) {
          const amount = branchToHqLeg(sale);
          const paidByBranch = som(tiyin(sale.market_paid_by_branch_amount));
          if (sale.status === SettlementStatus.PENDING) {
            handover.branch = {
              stage: 'at_courier',
              amount,
              handed: 0,
              open: Math.max(amount, 0),
              paid_to_market_by_branch: paidByBranch,
            };
          } else if (HANDED_BRANCH.includes(String(sale.status))) {
            handover.branch = {
              stage: tiyin(amount) > 0 ? 'handed' : 'nothing_due',
              amount,
              handed: Math.max(amount, 0),
              open: 0,
              paid_to_market_by_branch: paidByBranch,
            };
          } else {
            const item = branchCoverage.get(String(sale.id));
            handover.branch = item
              ? {
                  stage: stageOf(item),
                  amount: item.leg,
                  handed: item.covered,
                  open: Math.max(item.open, 0),
                  paid_to_market_by_branch: paidByBranch,
                }
              : null;
          }
        }
        return {
          order_id: orderId,
          handover: handover.courier || handover.branch ? handover : null,
        };
      });
      return successRes({ items }, 200, 'Handover status');
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.logger.warn(
        `order.handover.status failed: ${(error as Error)?.message ?? error}`,
      );
      return this.unavailable(
        "Topshirish holatini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      );
    }
  }

  // ── Ro'yxat filtri «Pul holati»: ochiq / qisman ───────────────────────────

  /**
   * GET /orders `cash_handover=open|partial` — FIFO qoplashi kerak bo'lgan
   * guruhlar uchun buyurtma id'lari (belgi bilan AYNI bosqich:
   * `statusForOrders`). `handed` SQL bilan (`cashHandoverHandedSql`), bu
   * yerga kelmaydi. Faqat ochiq qatorlar (PENDING / COURIER_SETTLED) — ular
   * soni kassa tarkibi bilan bir xil tartibda (minglab emas, yuzlab).
   *
   * Xato — 503 (filtr jimgina bo'sh ro'yxat bermaydi).
   */
  async orderIdsForCashFilter(filter: CashHandoverFilter): Promise<string[]> {
    if (filter.stage === 'handed') return [];
    const { viewer } = filter;
    try {
      const repo = this.dataSource.getRepository(OrderSettlement);
      const candidates: OrderSettlement[] =
        viewer.role === 'courier'
          ? await repo.find({
              where: {
                kind: 'sale',
                isDeleted: false,
                courier_id: String(viewer.id),
                status: SettlementStatus.PENDING,
              },
            })
          : await repo.find({
              where: {
                kind: 'sale',
                isDeleted: false,
                status: In([
                  SettlementStatus.PENDING,
                  SettlementStatus.COURIER_SETTLED,
                ]),
                ...(viewer.role === 'manager'
                  ? { branch_id: String(viewer.branch_id) }
                  : {}),
              },
            });
      if (!candidates?.length) return [];

      // Kuryer FIFO — PENDING sotuv qatorining kuryerlari.
      const courierIds = [
        ...new Set(
          candidates
            .filter(
              (row) =>
                row.status === SettlementStatus.PENDING &&
                Boolean(norm(row.courier_id)),
            )
            .map((row) => norm(row.courier_id)),
        ),
      ];
      // Filial FIFO — faqat xodim ko'rinishida (kuryer filial bo'g'inini
      // ko'rmaydi).
      const branchIds =
        viewer.role === 'courier'
          ? []
          : [
              ...new Set(
                candidates
                  .filter(
                    (row) =>
                      row.status === SettlementStatus.COURIER_SETTLED &&
                      Boolean(norm(row.branch_id)),
                  )
                  .map((row) => norm(row.branch_id)),
              ),
            ];
      const [courierRows, courierCarry, branchOpenRows, branchCarry, hqId] =
        await Promise.all([
          this.pendingCourierRows(courierIds),
          this.loadCarries('courier_to_branch', courierIds),
          this.branchRows(branchIds, [SettlementStatus.COURIER_SETTLED]),
          this.loadCarries('branch_to_hq', branchIds),
          branchIds.length ? this.hqBranchId() : Promise.resolve(null),
        ]);
      const courierStage = new Map<string, HandoverStage>();
      for (const courierId of courierIds) {
        const result = this.coverage(
          courierRows.filter((row) => norm(row.courier_id) === courierId),
          (row) => Number(row.courier_amount ?? 0) || 0,
          courierCarry.get(courierId) ?? 0,
        );
        for (const item of result.rows) {
          courierStage.set(item.id, stageOf(item));
        }
      }
      const branchStage = new Map<string, HandoverStage>();
      for (const branchId of branchIds) {
        // C10: HQ nomidagi `branch_to_hq` qoldig'i hisobga olinmaydi.
        const carry = branchId === hqId ? 0 : (branchCarry.get(branchId) ?? 0);
        const result = this.coverage(
          branchOpenRows.filter((row) => norm(row.branch_id) === branchId),
          (row) => branchToHqLeg(row),
          carry,
        );
        for (const item of result.rows) {
          branchStage.set(item.id, stageOf(item));
        }
      }

      const ids: string[] = [];
      for (const row of candidates) {
        const id = String(row.id);
        let stage: string | null | undefined;
        if (viewer.role === 'courier') {
          stage = courierStage.get(id);
        } else if (row.status === SettlementStatus.PENDING) {
          // Pul hali kuryerda: kuryer bo'g'ini (belgi `staffCourier.*`);
          // kuryersiz filial qatori — «Pul kuryerda» (`at_courier`); ikkalasi
          // ham yo'q — belgi yo'q.
          stage = norm(row.courier_id)
            ? courierStage.get(id)
            : norm(row.branch_id)
              ? 'at_courier'
              : null;
        } else if (norm(row.branch_id)) {
          stage = branchStage.get(id);
        }
        if (cashHandoverGroupOf(stage) === filter.stage) {
          ids.push(String(row.order_id));
        }
      }
      return [...new Set(ids)];
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.logger.warn(
        `cash_handover filter failed: ${(error as Error)?.message ?? error}`,
      );
      return this.unavailable(
        "Pul holati filtrini qo'llab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      );
    }
  }

  // ── Kassa tarkibi ────────────────────────────────────────────────────────

  private section(
    rows: OrderSettlement[],
    leg: (row: OrderSettlement) => number,
    carry: number,
  ): CoverageSection {
    const result = this.coverage(rows, leg, carry);
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    return {
      rows: result.rows.slice(0, BREAKDOWN_ROW_LIMIT).map((item) => {
        const row = byId.get(item.id) as OrderSettlement;
        return {
          settlement_id: item.id,
          order_id: item.order_id,
          order_number: formatOrderNumber(item.order_id),
          kind: String(row.kind ?? 'sale'),
          created_at: new Date(row.createdAt).toISOString(),
          amount: item.leg,
          handed: item.covered,
          open: item.open,
          stage: item.leg < 0 ? 'credit' : stageOf(item),
        };
      }),
      carry: result.carry,
      leftover: result.leftover,
      debt: result.debt,
      total: result.total,
    };
  }

  /**
   * RPC `order.handover.courier_breakdown` — kuryer kassasi tarkibi: PENDING
   * qatorlari (FIFO tartibida, qoplash bilan) va qoldiq. `total` = kassa
   * invarianti (Σ PENDING − qoldiq); kassa bilan solishtirish — gateway'da.
   * Ruxsat (kim qaysi kuryerni ko'radi) — gateway'da.
   */
  async courierBreakdown(data: { courier_id?: unknown }) {
    const courierId = norm(data?.courier_id);
    if (!/^\d{1,18}$/.test(courierId)) {
      throw new RpcException({
        statusCode: 400,
        message: "courier_id raqam ko'rinishida bo'lishi kerak",
      });
    }
    try {
      const [rows, carries] = await Promise.all([
        this.pendingCourierRows([courierId]),
        this.loadCarries('courier_to_branch', [courierId]),
      ]);
      const section = this.section(
        rows,
        (row) => Number(row.courier_amount ?? 0) || 0,
        carries.get(courierId) ?? 0,
      );
      return successRes(
        {
          courier_id: courierId,
          ...section,
          row_count: rows.length,
          truncated: rows.length > BREAKDOWN_ROW_LIMIT,
        },
        200,
        'Courier cashbox breakdown',
      );
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.logger.warn(
        `order.handover.courier_breakdown failed (courier=${courierId}): ${(error as Error)?.message ?? error}`,
      );
      return this.unavailable(
        "Kassa tarkibini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      );
    }
  }

  /**
   * RPC `order.handover.branch_breakdown` — menejer paneli raqamlarining
   * tarkibi, `getBranchSettlementSummary` bilan AYNI formulalar:
   *  • `from_couriers.total` = `courier_receivable` (Σ kuryerlar PENDING −
   *    ularning qoldig'i), kuryer bo'yicha guruhlangan;
   *  • `to_hq.total` = `branch_payable`: pul kuryerda (PENDING oyoqlari) +
   *    filialda (COURIER_SETTLED, filial qoldig'i qoplashi bilan) − filial
   *    marketga oldindan to'lagan (X, M).
   */
  async branchBreakdown(data: { branch_id?: unknown; courier_ids?: unknown }) {
    const branchId = norm(data?.branch_id);
    if (!/^\d{1,18}$/.test(branchId)) {
      throw new RpcException({
        statusCode: 400,
        message: "branch_id raqam ko'rinishida bo'lishi kerak",
      });
    }
    const courierIds = [
      ...new Set(
        (Array.isArray(data?.courier_ids) ? data.courier_ids : [])
          .map(norm)
          .filter((id) => /^\d{1,18}$/.test(id)),
      ),
    ];
    try {
      const [
        courierRows,
        courierCarries,
        atCourier,
        atBranch,
        branchCarries,
        hqId,
        marketCarry,
      ] = await Promise.all([
        this.pendingCourierRows(courierIds),
        this.loadCarries('courier_to_branch', courierIds),
        this.branchRows([branchId], [SettlementStatus.PENDING]),
        this.branchRows([branchId], [SettlementStatus.COURIER_SETTLED]),
        this.loadCarries('branch_to_hq', [branchId]),
        this.hqBranchId(),
        this.branchMarketCarry(branchId),
      ]);

      const couriers = courierIds.map((courierId) => ({
        courier_id: courierId,
        ...this.section(
          courierRows.filter((row) => norm(row.courier_id) === courierId),
          (row) => Number(row.courier_amount ?? 0) || 0,
          courierCarries.get(courierId) ?? 0,
        ),
      }));
      const fromCouriersTiyin = couriers.reduce(
        (sum, item) => sum + tiyin(item.total),
        0,
      );

      // Pul hali kuryerda — qoldiq qoplamaydi (filial FIFO'si faqat
      // COURIER_SETTLED qatorlarni yopadi).
      const atCourierSection = this.section(
        atCourier,
        (row) => branchToHqLeg(row),
        0,
      );
      // C10: HQ nomidagi `branch_to_hq` qoldig'i hisobga olinmaydi.
      const branchCarry =
        branchId === hqId ? 0 : (branchCarries.get(branchId) ?? 0);
      const atBranchSection = this.section(
        atBranch,
        (row) => branchToHqLeg(row),
        branchCarry,
      );
      const toHqTiyin =
        tiyin(atCourierSection.total) +
        tiyin(atBranchSection.total) -
        tiyin(marketCarry);

      return successRes(
        {
          branch_id: branchId,
          from_couriers: {
            couriers,
            total: som(fromCouriersTiyin),
          },
          to_hq: {
            at_courier: atCourierSection,
            at_branch: atBranchSection,
            /** Filial marketga oldindan to'lagan, qatorga bog'lanmagan (X, M). */
            branch_market_prepaid: som(tiyin(marketCarry)),
            total: som(toHqTiyin),
          },
          truncated:
            courierRows.length > BREAKDOWN_ROW_LIMIT ||
            atCourier.length > BREAKDOWN_ROW_LIMIT ||
            atBranch.length > BREAKDOWN_ROW_LIMIT,
        },
        200,
        'Branch cashbox breakdown',
      );
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.logger.warn(
        `order.handover.branch_breakdown failed (branch=${branchId}): ${(error as Error)?.message ?? error}`,
      );
      return this.unavailable(
        "Kassa tarkibini o'qib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      );
    }
  }
}
