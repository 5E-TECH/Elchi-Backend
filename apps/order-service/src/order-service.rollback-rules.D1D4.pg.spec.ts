/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { randomUUID } from 'node:crypto';
import { defer, from, of } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  Cashbox_type,
  EXTRA_COST_ROLLBACK_COMMENT,
  IdempotencyKey,
  Order_status,
  OutboxEvent,
  OutboxService,
  PaymentMethod,
  SettlementStatus,
} from '@app/common';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { Branch } from './entities/branch.entity';
import { OrderSettlement } from './entities/order-settlement.entity';
import { OrderSettlementCarry } from './entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from './entities/order-settlement-branch-market-carry.entity';
import { OrderExtraCostApproval } from './entities/order-extra-cost-approval.entity';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { signedRollbackMoney } from './lifecycle/rollback-credit-note';
import { extraCostWithheldNote } from './lifecycle/extra-cost-withheld-note';
import { OrderSettlementService } from './settlement/order-settlement.service';
import { HandoverStatusService } from './settlement/handover-status.service';
import { FinanceServiceService } from '../../finance-service/src/finance-service.service';
import { Cashbox } from '../../finance-service/src/entities/cashbox.entity';
import { CashboxHistory } from '../../finance-service/src/entities/cashbox-history.entity';
import { FinancialBalanceHistory } from '../../finance-service/src/entities/financial-balance-history.entity';
import { Shift } from '../../finance-service/src/entities/shift.entity';
import { CashboxCard } from '../../finance-service/src/entities/cashbox-card.entity';
import { CashboxCardMovement } from '../../finance-service/src/entities/cashbox-card-movement.entity';

/**
 * Buyurtma rollback — ega qarorlari D1–D4 (2026-11-19), HAQIQIY Postgres.
 *
 * Zanjir to'liq: order-service sotuvi va rollbacki (haqiqiy tranzaksiya,
 * outbox), finance-service kassalari (kuryer → filial, filial → bosh ofis,
 * bosh ofis → market, menejer → market PR-C), settlement FIFO va (X, M) bo'g'ini.
 * Relay — outbox qatorlarini tartib bilan uzatadigan kichik sikl.
 *
 * Har qadamdan keyin pul invariantlari (`assertInvariants`):
 *  • har kassa balansi == o'z tarixi yig'indisi;
 *  • kuryer: kassa == Σ PENDING courier_amount − courier_to_branch qoldig'i;
 *  • market: kassa == Σ ochiq (market_amount − filial to'lagan) +
 *    hq_to_market qoldig'i (manfiy — market qarzi);
 *  • filial: kassa == Σ COURIER_SETTLED (branch_amount − filial to'lagan) −
 *    branch_to_hq qoldig'i (musbat — HQ'ga oldindan berilgan) + kuryer
 *    qoldig'i (kuryer filialga oldindan bergan naqd);
 *  • kompaniya: MAIN + filial + kuryer − market − Σ PENDING kuryer qarzi
 *    hamma qadamda bir xil «foyda» (tarif farqi) ga teng.
 * S1–S12 — orkestr ro'yxati (aktor, holat, kerakli natija).
 */
const uri = process.env.ORDER_ROLLBACK_RULES_PG_TEST_URI;
const describePg = uri ? describe : describe.skip;

type Row = Record<string, any>;

const HQ = '1';
const BRANCH = '15';
const OTHER_BRANCH = '16';
const MARKET_ID = '501';
const COURIER_ID = '301';
const COURIER = { id: COURIER_ID, roles: ['courier'], branch_id: BRANCH };
const MANAGER = { id: '208', roles: ['manager'], branch_id: BRANCH };
const OTHER_MANAGER = {
  id: '209',
  roles: ['manager'],
  branch_id: OTHER_BRANCH,
};
const NO_PERMISSION_MANAGER = {
  id: '210',
  roles: ['manager'],
  branch_id: BRANCH,
};
const SUPERADMIN = { id: '1', roles: ['superadmin'], branch_id: null };
const MARKET_TARIFF = 45000;
const COURIER_TARIFF = 30000;
const PRICE = 250000;
/** Har sotuv: market 205 000, kuryer 220 000 (filial sotuvida — filial). */
const MARKET_SHARE = PRICE - MARKET_TARIFF;
const COURIER_SHARE = PRICE - COURIER_TARIFF;
/** Ega 2026-12-18: kassa izohidagi summa yozuvi («220 000 so'm»). */
const soumText = (value: number) =>
  `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;
const COURIER_SHARE_TEXT = soumText(COURIER_SHARE);
const MARKET_SHARE_TEXT = soumText(MARKET_SHARE);

describePg('Rollback D1–D4 — haqiqiy Postgres (pg)', () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const orderSchema = `spec_rb_order_${suffix}`;
  const financeSchema = `spec_rb_fin_${suffix}`;
  let admin: DataSource;
  let orderDb: DataSource;
  let financeDb: DataSource;
  let lifecycle: OrderLifecycleService & Row;
  let settlement: OrderSettlementService;
  let handover: HandoverStatusService;
  let finance: FinanceServiceService;
  const financeAdvances: Row[] = [];
  const courierBranch = new Map<string, string>();
  const canSellCancel = new Map<string, boolean>();

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: uri });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${orderSchema}"`);
    await admin.query(`CREATE SCHEMA "${financeSchema}"`);
    await admin.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');

    orderDb = new DataSource({
      type: 'postgres',
      url: uri,
      schema: orderSchema,
      entities: [
        Order,
        OrderItem,
        OrderTracking,
        OrderCustodyEvent,
        Branch,
        OrderSettlement,
        OrderSettlementCarry,
        OrderSettlementBranchMarketCarry,
        OrderExtraCostApproval,
        OutboxEvent,
        IdempotencyKey,
      ],
      synchronize: true,
      extra: { max: 20 },
    });
    await orderDb.initialize();

    financeDb = new DataSource({
      type: 'postgres',
      url: uri,
      schema: financeSchema,
      entities: [
        Cashbox,
        CashboxHistory,
        FinancialBalanceHistory,
        OutboxEvent,
        Shift,
        CashboxCard,
        CashboxCardMovement,
      ],
      synchronize: true,
      extra: { max: 20 },
    });
    await financeDb.initialize();

    const lookup = {
      getHqBranchId: jest.fn().mockResolvedValue(HQ),
      getMarketsByIds: jest.fn().mockResolvedValue([
        {
          id: MARKET_ID,
          tariff_center: MARKET_TARIFF,
          tariff_home: 70000,
          expense_proof_conditions: [],
        },
      ]),
      getCouriersByIds: jest.fn((ids: string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id,
            tariff_center: COURIER_TARIFF,
            tariff_home: 50000,
            can_add_extra_cost: true,
            can_sell_cancel: true,
          })),
        ),
      ),
      getUserById: jest.fn((id: string) =>
        Promise.resolve({
          id,
          tariff_center: 0,
          tariff_home: 0,
          can_add_extra_cost: true,
          can_sell_cancel: canSellCancel.get(String(id)) ?? true,
        }),
      ),
      getUserByIdStrict: jest.fn((id: string) =>
        Promise.resolve({
          id,
          can_add_extra_cost: true,
          can_sell_cancel: canSellCancel.get(String(id)) ?? true,
        }),
      ),
      // WX-5 — rollback kassani qat'iy o'qiydi; mock oddiy o'qishga yo'naltiriladi.
      getCashboxByUserStrict(
        this: { getCashboxByUser: (...a: unknown[]) => unknown },
        ...args: unknown[]
      ) {
        return this.getCashboxByUser(...args);
      },
      getCashboxByUser: jest.fn(async (userId: string, type: Cashbox_type) =>
        financeDb.getRepository(Cashbox).findOne({
          where: { user_id: String(userId), cashbox_type: type },
        }),
      ),
      ensureBranchCashbox: jest.fn().mockResolvedValue(undefined),
      // OrderLookupService.resolveSettlementBranchId bilan AYNAN.
      resolveSettlementBranchId: jest.fn((order: Row) => {
        const branchId = String(
          order?.holder_branch_id ?? order?.branch_id ?? '',
        ).trim();
        return Promise.resolve(branchId && branchId !== HQ ? branchId : null);
      }),
      resolveBranchShare: jest.fn().mockResolvedValue(0),
      getBranchAssignmentByUser: jest.fn((id: string) =>
        Promise.resolve({ branch_id: courierBranch.get(String(id)) ?? BRANCH }),
      ),
      getBranchAssignmentByUserStrict: jest.fn((id: string) =>
        Promise.resolve({ branch_id: courierBranch.get(String(id)) ?? BRANCH }),
      ),
      getBranchIdsByUserIds: jest.fn((ids: string[]) =>
        Promise.resolve(
          new Map(ids.map((id) => [id, courierBranch.get(id) ?? BRANCH])),
        ),
      ),
    };

    settlement = new OrderSettlementService(
      orderDb,
      orderDb.getRepository(OrderSettlement),
      {} as never,
      lookup as never,
    );
    handover = new HandoverStatusService(orderDb, lookup as never);

    finance = new FinanceServiceService(
      financeDb.getRepository(Cashbox),
      financeDb.getRepository(CashboxHistory),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      financeDb.getRepository(FinancialBalanceHistory),
      financeDb,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      {
        // PR-C: menejer → market to'lovi ulushni order-service'dan o'qiydi.
        send: jest.fn((pattern: { cmd?: string }, payload: Row) => {
          if (pattern?.cmd === 'order.settlement.branch_market_share') {
            return defer(() =>
              from(settlement.getBranchMarketShare(payload as never)),
            );
          }
          return of({ statusCode: 200, data: {} });
        }),
      } as never,
      { send: jest.fn(() => of({})) } as never,
      { send: jest.fn(() => of({})) } as never,
      new OutboxService(financeDb.getRepository(OutboxEvent)),
    );
    jest
      .spyOn(finance as never, 'scheduleMarketPaymentFollowUp')
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(finance as never, 'tryPublishAdvanceNow')
      .mockResolvedValue(undefined as never);

    const instance = Object.create(
      OrderLifecycleService.prototype,
    ) as OrderLifecycleService & Row;
    Object.assign(instance, {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      dataSource: orderDb,
      orderRepo: orderDb.getRepository(Order),
      orderSettlementRepo: orderDb.getRepository(OrderSettlement),
      extraCostApprovalRepo: orderDb.getRepository(OrderExtraCostApproval),
      outbox: new OutboxService(orderDb.getRepository(OutboxEvent)),
      lookup,
      // Pochta 9001 — X kuryeri; 9002 — filial o'tkazma pochtasi (kuryersiz,
      // menejer sotuvi).
      // Rollback ruxsati — `find_by_ids` (massiv, prod 2026-12-07 #7855),
      // sotuv / endpoint — `find_by_id` (bitta qator).
      logisticsClient: {
        send: jest.fn((pattern: { cmd?: string } | undefined, payload: Row) => {
          const post = (id: string | undefined) => ({
            id: id ?? '9001',
            courier_id: id === '9002' ? null : COURIER_ID,
          });
          return of(
            pattern?.cmd === 'logistics.post.find_by_ids'
              ? {
                  data: ((payload?.ids as string[] | undefined) ?? []).map(
                    (id) => post(String(id)),
                  ),
                }
              : {
                  data: post(
                    payload?.id == null ? undefined : String(payload.id),
                  ),
                },
          );
        }),
      },
      custody: {
        createTrackingEvent: jest.fn(),
        createCustodyEvent: jest.fn(),
        toTrackingRole: jest.fn(() => 'courier'),
        auditActor: jest.fn(() => ({})),
      },
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
      enqueueFinanceOnStatusChange: jest.fn().mockResolvedValue(undefined),
      queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
      enforceOperationProof: jest.fn().mockResolvedValue([]),
      requestExtraCostApprovalIfNeeded: jest.fn().mockResolvedValue(null),
      shouldDeferExtraCost: jest.fn().mockReturnValue(false),
      mergePartialChildrenBack: jest.fn().mockResolvedValue(0),
    });
    lifecycle = instance;
  }, 60_000);

  afterAll(async () => {
    if (orderDb?.isInitialized) await orderDb.destroy();
    if (financeDb?.isInitialized) await financeDb.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${orderSchema}" CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS "${financeSchema}" CASCADE`);
      // `branch_schema` umumiy (boshqa spec'lar ham) — tushirilmaydi.
      await admin.destroy();
    }
  });

  const seedCashbox = (user_id: string, cashbox_type: Cashbox_type) =>
    financeDb.getRepository(Cashbox).save(
      financeDb.getRepository(Cashbox).create({
        user_id,
        cashbox_type,
        balance: 0,
        balance_cash: 0,
        balance_card: 0,
      }),
    );

  beforeEach(async () => {
    financeAdvances.length = 0;
    courierBranch.clear();
    canSellCancel.clear();
    canSellCancel.set(NO_PERMISSION_MANAGER.id, false);
    await orderDb.query(
      `TRUNCATE "${orderSchema}".orders, "${orderSchema}".order_settlement,
        "${orderSchema}".order_settlement_carry,
        "${orderSchema}".order_settlement_branch_market_carry,
        "${orderSchema}".order_extra_cost_approvals,
        "${orderSchema}".outbox_events,
        "${orderSchema}".idempotency_keys RESTART IDENTITY CASCADE`,
    );
    await financeDb.query(
      `TRUNCATE "${financeSchema}".cashbox_history,
        "${financeSchema}".financial_balance_history,
        "${financeSchema}".outbox_events,
        "${financeSchema}".cashboxes RESTART IDENTITY CASCADE`,
    );
    await seedCashbox('0', Cashbox_type.MAIN);
    await seedCashbox(MARKET_ID, Cashbox_type.FOR_MARKET);
    await seedCashbox(COURIER_ID, Cashbox_type.FOR_COURIER);
    await seedCashbox(BRANCH, Cashbox_type.BRANCH);
  });

  /** Kuryer qo'lidagi, filial X ga tegishli buyurtma. */
  const addOrder = (
    id: string,
    over: Partial<Record<string, unknown>> = {},
  ) => {
    const row = {
      id,
      market_id: MARKET_ID,
      customer_id: 801,
      status: 'waiting',
      source: 'internal',
      total_price: PRICE,
      where_deliver: 'center',
      holder_type: 'COURIER',
      holder_courier_id: COURIER_ID,
      holder_branch_id: BRANCH,
      courier_id: COURIER_ID,
      post_id: 9001,
      branch_id: BRANCH,
      home_branch_id: BRANCH,
      ...over,
    };
    const keys = Object.keys(row);
    return orderDb.query(
      `INSERT INTO "${orderSchema}".orders (${keys.map((k) => `"${k}"`).join(', ')})
       VALUES (${keys.map((_k, i) => `$${i + 1}`).join(', ')})`,
      keys.map((k) => (row as Row)[k]),
    );
  };

  /** order outbox → finance (kassa); finance outbox → order (FIFO). */
  const relay = async () => {
    for (let round = 0; round < 5; round += 1) {
      let moved = 0;
      const orderRows: Array<{ id: string; pattern: string; payload: Row }> =
        await orderDb.query(
          `SELECT id, pattern, payload FROM "${orderSchema}".outbox_events
           WHERE status = 'pending' ORDER BY id`,
        );
      for (const row of orderRows) {
        if (row.pattern === 'finance.cashbox.update_balance') {
          await finance.updateBalance(row.payload as never);
        } else if (row.pattern === 'finance.market.extra_cost_overage') {
          // E > market ulushi (net manfiy) — market oyog'i (−E) shu hodisa
          // ichida (`market_leg`), ortiqcha market FIFO'siga.
          await finance.scheduleExtraCostOverageSync(row.payload);
        }
        await orderDb.query(
          `UPDATE "${orderSchema}".outbox_events SET status = 'published' WHERE id = $1`,
          [row.id],
        );
        moved += 1;
      }
      const financeRows: Array<{ id: string; pattern: string; payload: Row }> =
        await financeDb.query(
          `SELECT id, pattern, payload FROM "${financeSchema}".outbox_events
           WHERE status = 'pending' ORDER BY id`,
        );
      for (const row of financeRows) {
        if (row.pattern === 'order.settlement.advance') {
          await settlement.advanceSettlement(row.payload as never);
        }
        await financeDb.query(
          `UPDATE "${financeSchema}".outbox_events SET status = 'published' WHERE id = $1`,
          [row.id],
        );
        moved += 1;
      }
      if (!moved) return;
    }
  };

  const balance = async (user_id: string, cashbox_type: Cashbox_type) =>
    Number(
      (
        await financeDb
          .getRepository(Cashbox)
          .findOneByOrFail({ user_id, cashbox_type })
      ).balance,
    );

  /** Ega 2026-12-18: kassaning shu buyurtma bo'yicha «Tuzatish» izohlari. */
  const correctionComments = async (
    orderId: string,
    user_id: string,
    cashbox_type: Cashbox_type,
  ): Promise<string[]> => {
    const cashbox = await financeDb
      .getRepository(Cashbox)
      .findOneByOrFail({ user_id, cashbox_type });
    const rows: Row[] = await financeDb.query(
      `SELECT comment FROM "${financeSchema}".cashbox_history
        WHERE source_type = 'correction' AND source_id = $1
          AND cashbox_id = $2 ORDER BY id`,
      [orderId, String(cashbox.id)],
    );
    return rows.map((row) => String(row.comment));
  };

  const carry = async (level: string, party: string) =>
    Number(
      (
        await orderDb.query(
          `SELECT COALESCE(SUM(amount), 0)::float8 AS s
             FROM "${orderSchema}".order_settlement_carry
            WHERE level = $1 AND party_id = $2`,
          [level, party],
        )
      )[0].s,
    );

  const saleRow = async (id: string) =>
    (
      await orderDb.query(
        `SELECT status::text AS status, courier_amount::float8 AS courier,
                branch_amount::float8 AS branch, market_amount::float8 AS market,
                market_paid_by_branch_amount::float8 AS paid_by_branch
           FROM "${orderSchema}".order_settlement
          WHERE order_id = $1 AND is_deleted = false AND kind = 'sale'`,
        [id],
      )
    )[0] as Row | undefined;

  const orderStatus = async (id: string) =>
    (
      await orderDb.query(
        `SELECT status FROM "${orderSchema}".orders WHERE id = $1`,
        [id],
      )
    )[0]?.status as string;

  /** Kompaniya holati (pulning saqlanishi): har qadamda doimiy bo'lishi kerak. */
  const snapshot = async () => ({
    main: await balance('0', Cashbox_type.MAIN),
    branch: await balance(BRANCH, Cashbox_type.BRANCH),
    courier: await balance(COURIER_ID, Cashbox_type.FOR_COURIER),
    market: await balance(MARKET_ID, Cashbox_type.FOR_MARKET),
    carries: {
      courier: await carry('courier_to_branch', COURIER_ID),
      branch: await carry('branch_to_hq', BRANCH),
      market: await carry('hq_to_market', MARKET_ID),
    },
  });

  const sumOf = async (sql: string, params: unknown[] = []) =>
    Number(
      (
        await orderDb.query(`SELECT COALESCE((${sql}), 0)::float8 AS s`, params)
      )[0].s,
    );

  const assertInvariants = async () => {
    // I1 — kassa == o'z tarixi.
    const drift: Row[] = await financeDb.query(
      `SELECT cb.user_id, cb.cashbox_type, cb.balance::float8 AS balance,
              COALESCE(SUM(CASE WHEN h.operation_type = 'income' THEN h.amount
                                ELSE -h.amount END), 0)::float8 AS history
         FROM "${financeSchema}".cashboxes cb
         LEFT JOIN "${financeSchema}".cashbox_history h ON h.cashbox_id = cb.id
        GROUP BY cb.id`,
    );
    for (const row of drift) {
      expect({ who: row.user_id, diff: row.balance - row.history }).toEqual({
        who: row.user_id,
        diff: 0,
      });
    }
    const s = await snapshot();
    // Kuryer.
    const courierOwed = await sumOf(
      `SELECT SUM(courier_amount) FROM "${orderSchema}".order_settlement
        WHERE is_deleted = false AND status = 'pending' AND courier_id = $1`,
      [COURIER_ID],
    );
    expect(s.courier).toBeCloseTo(courierOwed - s.carries.courier, 2);
    // Market.
    const marketOpen = await sumOf(
      `SELECT SUM(market_amount - market_paid_by_branch_amount)
         FROM "${orderSchema}".order_settlement
        WHERE is_deleted = false AND status <> 'market_settled' AND market_id = $1`,
      [MARKET_ID],
    );
    // B-1 — musbat `hq_to_market` qoldig'i: HQ marketga OLDINDAN bergan
    // (market oldindan olgan); (X, M) — filial marketga oldindan bergani.
    const branchMarketCarry = await sumOf(
      `SELECT SUM(amount) FROM "${orderSchema}".order_settlement_branch_market_carry
        WHERE market_id = $1`,
      [MARKET_ID],
    );
    expect(s.market).toBeCloseTo(
      marketOpen - s.carries.market - branchMarketCarry,
      2,
    );
    // Filial.
    const branchOwed = await sumOf(
      `SELECT SUM(branch_amount - market_paid_by_branch_amount)
         FROM "${orderSchema}".order_settlement
        WHERE is_deleted = false AND status = 'courier_settled' AND branch_id = $1`,
      [BRANCH],
    );
    // Kuryer qoldig'i (kredit) — kuryer filialga OLDINDAN bergan naqd: u
    // filial kassasida turibdi, kuryerning keyingi topshirig'idan ayiriladi.
    // RX-6 — (X, M) qoldig'i: filial marketga OLDINDAN bergan naqd.
    const branchMarketPrepaid = await sumOf(
      `SELECT SUM(amount) FROM "${orderSchema}".order_settlement_branch_market_carry
        WHERE branch_id = $1`,
      [BRANCH],
    );
    // 2026-11-27 — faqat SHU filialga bog'langan kuryer qoldig'i filial
    // kassasida turibdi; HQ kuryeri qoldig'i (`branch_id` NULL) — naqd MAIN'da.
    const courierCarryAtBranch = await sumOf(
      `SELECT SUM(amount) FROM "${orderSchema}".order_settlement_carry
        WHERE level = 'courier_to_branch' AND branch_id = $1`,
      [BRANCH],
    );
    expect(s.branch).toBeCloseTo(
      branchOwed -
        s.carries.branch +
        courierCarryAtBranch -
        branchMarketPrepaid,
      2,
    );
    // Ega 2026-12-07 — «Kassa tarkibi» HAR QADAMDA haqiqiy raqamlarga teng:
    // kuryer kassasi va menejer panelining «olinishi / berilishi kerak».
    const courierBd = (
      (await handover.courierBreakdown({ courier_id: COURIER_ID })) as Row
    ).data as Row;
    expect(courierBd.total).toBeCloseTo(s.courier, 2);
    const branchBd = (
      (await handover.branchBreakdown({
        branch_id: BRANCH,
        courier_ids: [COURIER_ID],
      })) as Row
    ).data as Row;
    const summary = (
      (await settlement.getBranchSettlementSummary({
        branch_id: BRANCH,
        courier_ids: [COURIER_ID],
      })) as Row
    ).data as Row;
    expect(branchBd.from_couriers.total).toBeCloseTo(
      summary.courier_receivable,
      2,
    );
    expect(branchBd.to_hq.total).toBeCloseTo(summary.branch_payable, 2);
    return s;
  };

  // ── Amallar ───────────────────────────────────────────────────────────────
  const sell = async (
    actor: Row,
    id: string,
    dto: Row = {},
    key = `sell-${id}`,
  ) => {
    await lifecycle.sellOrder(actor as never, id, dto, key);
    await relay();
    await assertInvariants();
  };
  const cancel = async (actor: Row, id: string, dto: Row = {}) => {
    await lifecycle.cancelOrder(
      actor as never,
      id,
      { comment: 'test', ...dto },
      `cancel-${id}`,
    );
    await relay();
  };
  const courierPays = async (amount: number, key: string) => {
    await finance.paymentsFromCourier({
      courier_id: COURIER_ID,
      amount,
      payment_method: PaymentMethod.CASH,
      created_by: MANAGER.id,
      receiver_user_id: BRANCH,
      receiver_cashbox_type: Cashbox_type.BRANCH,
      dedup_epoch: key,
    });
    await relay();
    await assertInvariants();
  };
  const branchPaysHq = async (amount: number, key: string) => {
    await finance.paymentFromBranchToMain({
      branch_id: BRANCH,
      amount,
      payment_method: PaymentMethod.CASH,
      created_by: MANAGER.id,
      dedup_epoch: key,
    });
    await relay();
    await assertInvariants();
  };
  const hqPaysMarket = async (amount: number, key: string) => {
    await finance.paymentsToMarket({
      market_id: MARKET_ID,
      amount,
      payment_method: PaymentMethod.CASH,
      created_by: SUPERADMIN.id,
      dedup_epoch: key,
    });
    await relay();
    await assertInvariants();
  };
  const managerPaysMarket = async (amount: number, key: string) => {
    await finance.paymentsToMarket({
      market_id: MARKET_ID,
      amount,
      payment_method: PaymentMethod.CASH,
      payer_cashbox_type: Cashbox_type.BRANCH,
      payer_user_id: BRANCH,
      created_by: MANAGER.id,
      dedup_epoch: key,
    });
    await relay();
    await assertInvariants();
  };
  const rollback = async (
    actor: Row,
    id: string,
    key: string,
    target?: 'waiting' | 'cancelled',
  ) => {
    // Ega 2026-12-18: sabab majburiy (gateway) — sayt yo'li kabi.
    const res = await lifecycle.rollbackOrderToWaiting(
      actor as never,
      id,
      { reason: 'mistake', ...(target ? { target_status: target } : {}) },
      key,
    );
    await relay();
    await assertInvariants();
    return res as { statusCode: number; message: string };
  };
  const rejection = async (actor: Row, id: string, key: string) => {
    const error = await lifecycle
      .rollbackOrderToWaiting(actor as never, id, undefined, key)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).not.toBeNull();
    return (error as { getError: () => Row }).getError();
  };
  /** Ro'yxat maydoni (`rollback`) — endpoint bilan AYNI qaror. */
  const listDecision = async (actor: Row, id: string) => {
    const res: Row = await lifecycle.rollbackEligibilityForIds(
      [id],
      actor as never,
    );
    return res.data.items[0] as Row;
  };

  /** Kompaniya «foydasi»: MAIN + filial + kuryer qo'lidagi − marketga qarz. */
  const equity = async () => {
    const s = await snapshot();
    return Math.round((s.main + s.branch + s.courier - s.market) * 100) / 100;
  };

  /** Ruxsat berilgan rollback: ro'yxat maydoni ham `allowed: true`. */
  const allowedRollback = async (
    actor: Row,
    id: string,
    key: string,
    target?: 'waiting' | 'cancelled',
  ) => {
    expect(await listDecision(actor, id)).toEqual({
      order_id: id,
      allowed: true,
      code: null,
      message: null,
    });
    return rollback(actor, id, key, target);
  };
  /** Rad etilgan rollback: endpoint kodi == ro'yxat kodi, hech narsa o'zgarmaydi. */
  const deniedRollback = async (
    actor: Row,
    id: string,
    code: string,
    status = 400,
  ) => {
    const before = { snap: await snapshot(), row: await saleRow(id) };
    const list = await listDecision(actor, id);
    const error = await rejection(actor, id, `rb-denied-${id}-${actor.id}`);
    expect(error).toMatchObject({ statusCode: status, code });
    expect(list).toMatchObject({
      allowed: false,
      code,
      message: error.message,
    });
    await relay();
    expect({ snap: await snapshot(), row: await saleRow(id) }).toEqual(before);
    return error;
  };

  describe('S1–S12 (orkestr ro`yxati)', () => {
    it('S1: kuryer sotdi, pul kuryerda — menejer qaytaradi; kassalar 0', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await allowedRollback(MANAGER, '7001', 'rb-s1');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await snapshot()).toEqual({
        main: 0,
        branch: 0,
        courier: 0,
        market: 0,
        carries: { courier: 0, branch: 0, market: 0 },
      });
    }, 60_000);

    it('⭐ (ega 2026-12-18) sabab: noto`g`ri — 400, hech narsa o`zgarmaydi; to`g`ri — kassa izohi va jurnalda', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      const before = await snapshot();
      const bad = await lifecycle
        .rollbackOrderToWaiting(
          MANAGER as never,
          '7001',
          { reason: 'other', reason_comment: ' ' },
          'rb-reason-bad',
        )
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect((bad as { getError: () => Row }).getError()).toEqual(
        expect.objectContaining({
          statusCode: 400,
          message: '«Boshqa» sababini yozing (kamida 3 belgi)',
        }),
      );
      expect(await orderStatus('7001')).toBe(Order_status.SOLD);
      expect(await snapshot()).toEqual(before);

      const log = (lifecycle as unknown as { activityLog: { log: jest.Mock } })
        .activityLog.log;
      log.mockClear();
      await lifecycle.rollbackOrderToWaiting(
        MANAGER,
        '7001',
        { reason: 'other', reason_comment: '  Mijoz   ertaga oladi ' },
        'rb-reason-ok',
      );
      await relay();
      await assertInvariants();
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      const comments: Row[] = await financeDb.query(
        `SELECT DISTINCT comment FROM "${financeSchema}".cashbox_history
          WHERE source_type = 'correction' AND source_id = '7001'`,
      );
      expect(comments.length).toBeGreaterThan(0);
      for (const row of comments) {
        expect(row.comment).toBe(
          '[ROLLBACK] EL-107001 · Sabab: Boshqa: Mijoz ertaga oladi',
        );
      }
      const rollbackLog = log.mock.calls
        .map(([entry]) => entry as Row)
        .find((entry) => entry.action === 'order.rollback');
      expect(rollbackLog?.metadata).toEqual(
        expect.objectContaining({
          reason: 'Boshqa: Mijoz ertaga oladi',
          reason_code: 'other',
          reason_comment: 'Mijoz ertaga oladi',
        }),
      );
    }, 60_000);

    it.each([
      ['menejer (D1)', MANAGER],
      ['superadmin (M6)', SUPERADMIN],
    ])(
      '⭐ S2: kuryer filialga topshirdi (COURIER_SETTLED) — %s qaytaradi, kuryerga kredit, naqd filialda qoladi',
      async (_label, actor) => {
        await addOrder('7001');
        await sell(COURIER, '7001');
        await courierPays(COURIER_SHARE, 'cp-s2');
        expect((await saleRow('7001'))?.status).toBe(
          SettlementStatus.COURIER_SETTLED,
        );
        await deniedRollback(COURIER, '7001', 'COURIER_REMITTED');

        const res = await allowedRollback(actor, '7001', 'rb-s2');
        expect(res.message).toContain(
          `Kuryer filialga topshirgan ${signedRollbackMoney(COURIER_SHARE)} uning keyingi topshirig'iga hisoblanadi`,
        );
        expect(await snapshot()).toEqual({
          main: 0,
          branch: COURIER_SHARE,
          courier: -COURIER_SHARE,
          market: 0,
          carries: { courier: COURIER_SHARE, branch: 0, market: 0 },
        });
        expect(await equity()).toBe(0);
        // Ega 2026-12-18: kredit kuryer «Tuzatish» qatori izohida aniq.
        expect(
          await correctionComments(
            '7001',
            COURIER_ID,
            Cashbox_type.FOR_COURIER,
          ),
        ).toEqual([
          `[ROLLBACK] EL-107001 · Sabab: Adashib bosildi · Kredit ${COURIER_SHARE_TEXT}: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi`,
        ]);
        // Filial va market — kredit yo'q, izoh avvalgidek.
        for (const comment of [
          ...(await correctionComments('7001', BRANCH, Cashbox_type.BRANCH)),
          ...(await correctionComments(
            '7001',
            MARKET_ID,
            Cashbox_type.FOR_MARKET,
          )),
        ]) {
          expect(comment).toBe('[ROLLBACK] EL-107001 · Sabab: Adashib bosildi');
        }

        // Qayta sotuv: kuryer yangi topshirig'ida kreditni ishlatadi.
        await sell(COURIER, '7001', {}, 'resell-s2');
        expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
        expect(await equity()).toBe(PRICE - MARKET_SHARE - COURIER_TARIFF);
      },
      60_000,
    );

    it('S3: menejer sotdi, posilka filialda — menejer qaytaradi', async () => {
      await addOrder('7001', {
        holder_type: 'BRANCH',
        holder_courier_id: null,
        courier_id: null,
        post_id: 9002,
      });
      await sell(MANAGER, '7001');
      await allowedRollback(MANAGER, '7001', 'rb-s3');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await equity()).toBe(0);
    }, 60_000);

    it('⭐ S4: menejer sotdi, filial HQ`ga to`ladi (BRANCH_SETTLED) — menejer 400 SUPERADMIN_ONLY, superadmin to`liq teskari', async () => {
      await addOrder('7001', {
        holder_type: 'BRANCH',
        holder_courier_id: null,
        courier_id: null,
        post_id: 9002,
      });
      await sell(MANAGER, '7001');
      const row = await saleRow('7001');
      const branchCash = await balance(BRANCH, Cashbox_type.BRANCH);
      await branchPaysHq(branchCash, 'bp-s4');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.BRANCH_SETTLED,
      );
      await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');

      const mainBefore = await balance('0', Cashbox_type.MAIN);
      await allowedRollback(SUPERADMIN, '7001', 'rb-s4');
      // Naqd ko'chmaydi: HQ'dagi pul joyida, filialga kredit (branch_amount).
      expect(await balance('0', Cashbox_type.MAIN)).toBe(mainBefore);
      expect(await carry('branch_to_hq', BRANCH)).toBe(row?.branch);
      expect(await carry('hq_to_market', MARKET_ID)).toBe(0);
      expect(await equity()).toBe(0);
    }, 60_000);

    it('S5: kuryer bekor qildi, posilka kuryerda — menejer qaytaradi (D4: o`z kuryeri)', async () => {
      await addOrder('7001');
      await cancel(COURIER, '7001');
      expect(await orderStatus('7001')).toBe(Order_status.CANCELLED);
      await allowedRollback(MANAGER, '7001', 'rb-s5');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
    }, 60_000);

    it('S7: boshqa filial menejeri — 400 NOT_OWN_BRANCH', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await deniedRollback(OTHER_MANAGER, '7001', 'NOT_OWN_BRANCH');
    }, 60_000);

    it('S8: kuryer sotdi — menejer `cancelled` ga qaytaradi', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await allowedRollback(MANAGER, '7001', 'rb-s8', 'cancelled');
      expect(await orderStatus('7001')).toBe(Order_status.CANCELLED);
      expect(await equity()).toBe(0);
    }, 60_000);

    it('⭐ S9: ikki sotuv, kuryer 220 000 topshirdi (A COURIER_SETTLED, B PENDING) — menejer ikkalasini qaytaradi', async () => {
      await addOrder('7001');
      await addOrder('7002');
      await sell(COURIER, '7001');
      await sell(COURIER, '7002');
      await courierPays(COURIER_SHARE, 'cp-s9');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.COURIER_SETTLED,
      );
      expect((await saleRow('7002'))?.status).toBe(SettlementStatus.PENDING);

      await allowedRollback(MANAGER, '7001', 'rb-s9-a');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(COURIER_SHARE);
      await allowedRollback(MANAGER, '7002', 'rb-s9-b');
      expect(await snapshot()).toEqual({
        main: 0,
        branch: COURIER_SHARE,
        courier: -COURIER_SHARE,
        market: 0,
        carries: { courier: COURIER_SHARE, branch: 0, market: 0 },
      });
      expect(await equity()).toBe(0);
    }, 60_000);

    it('S10: kuryer bekor qildi, posilkani filialga topshirdi — menejer qaytaradi', async () => {
      await addOrder('7001');
      await cancel(COURIER, '7001');
      await orderDb.query(
        `UPDATE "${orderSchema}".orders SET holder_type = 'BRANCH',
           holder_courier_id = NULL, holder_branch_id = $1 WHERE id = '7001'`,
        [BRANCH],
      );
      await allowedRollback(MANAGER, '7001', 'rb-s10');
    }, 60_000);

    it.each([
      ['DB holati `cancelled (sent)`', Order_status.CANCELLED_SENT],
      ['holati `cancelled`, lekin bekorlar pochtasida', Order_status.CANCELLED],
    ])(
      '⭐ S11: %s — menejer va kuryer 400 PARCEL_NOT_IN_BRANCH',
      async (_label, status) => {
        await addOrder('7001');
        await cancel(COURIER, '7001');
        await orderDb.query(
          `UPDATE "${orderSchema}".orders SET status = $1, canceled_post_id = 9100
            WHERE id = '7001'`,
          [status],
        );
        await deniedRollback(MANAGER, '7001', 'PARCEL_NOT_IN_BRANCH');
        await deniedRollback(COURIER, '7001', 'PARCEL_NOT_IN_BRANCH');
      },
      60_000,
    );

    it('⭐ S12: bekor posilka HQ`da (holder HQ, branch_id hali X) — menejer 400 PARCEL_NOT_IN_BRANCH, superadmin qaytaradi', async () => {
      await addOrder('7001');
      await cancel(COURIER, '7001');
      await orderDb.query(
        `UPDATE "${orderSchema}".orders SET holder_type = 'HQ',
           holder_courier_id = NULL, holder_branch_id = NULL, branch_id = $1
          WHERE id = '7001'`,
        [BRANCH],
      );
      await deniedRollback(MANAGER, '7001', 'PARCEL_NOT_IN_BRANCH');
      await allowedRollback(SUPERADMIN, '7001', 'rb-s12');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
    }, 60_000);
  });

  /**
   * Ega 2026-12-23 («rollback bilan boshqa muammo bo'lmasin»): «Tasdiqsiz»
   * market — kuryer qo'shimcha xarajat bilan bekor qildi (sotuv qatori
   * manfiy: kuryer krediti −E) va uni topshiriqda ishlatdi. Ilgari hech kim
   * qaytara olmasdi (REMITTED_CREDIT_ROW — T6 qo'lda tuzatish). Endi teskari
   * yozuv qoldiqqa QARZ bo'lib tushadi (kechiktirilgan E zanjiri kabi).
   */
  describe('S6 — manfiy (kredit) sotuv qatori ishlatilgan', () => {
    const XC = 10000;
    const XC_TEXT = soumText(XC);
    /** 7001 E bilan bekor, 7002 sotildi, kuryer hammasini topshirdi. */
    const cancelledCreditRemitted = async () => {
      await addOrder('7001');
      await addOrder('7002');
      await cancel(COURIER, '7001', { extraCost: XC });
      await relay();
      await sell(COURIER, '7002');
      const due = await balance(COURIER_ID, Cashbox_type.FOR_COURIER);
      await courierPays(due, 'cp-s6');
      expect(await saleRow('7001')).toMatchObject({
        status: SettlementStatus.COURIER_SETTLED,
        courier: -XC,
      });
    };

    it('⭐ S6: menejer qaytaradi (D1) — kuryerga +E qarz, keyingi topshirishda ushlanadi; kuryer o`zi — COURIER_REMITTED', async () => {
      await cancelledCreditRemitted();
      await deniedRollback(COURIER, '7001', 'COURIER_REMITTED');
      const equityBefore = await equity();
      const res = await allowedRollback(MANAGER, '7001', 'rb-s6');
      expect(res.message).toContain(
        `Kuryerga ${XC_TEXT} qarz yozildi — keyingi topshirig'iga qo'shiladi`,
      );
      expect(res.message).not.toContain('topshirgan');
      expect(res.message).not.toMatch(/[Mm]arket/);
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await saleRow('7001')).toBeUndefined();
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(-XC);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(XC);
      // Bekor qilishda foyda yo'q — kapital o'zgarmaydi.
      expect(await equity()).toBe(equityBefore);
      // Bekor qilishni qaytarishda kuryer kassasida faqat o'zgarmas «xarajat
      // qaytarildi» qatori (finance uni aniq tenglik bilan taniydi) — qarz
      // javob xabarida, faoliyat jurnalida va «Kassa tarkibi»dagi qoldiqda.
      expect(
        await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER),
      ).toEqual([EXTRA_COST_ROLLBACK_COMMENT.cancelled]);
      await courierPays(XC, 'cp-s6-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
    }, 60_000);

    it('⭐ S6: superadmin ham qaytaradi (D1) — xuddi shu qarz', async () => {
      await cancelledCreditRemitted();
      await allowedRollback(SUPERADMIN, '7001', 'rb-s6-sa');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(-XC);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(XC);
    }, 60_000);

    it('⭐ S6: qator bosh ofisga o`tgan (BRANCH_SETTLED) — superadmin qaytaradi: kuryerga va filialga −E qarz; menejer SUPERADMIN_ONLY', async () => {
      await cancelledCreditRemitted();
      await branchPaysHq(await balance(BRANCH, Cashbox_type.BRANCH), 'bp-s6');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.BRANCH_SETTLED,
      );
      const row = await saleRow('7001');
      await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');
      const equityBefore = await equity();
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-s6-bs');
      expect(res.message).toContain(`Kuryerga ${XC_TEXT} qarz yozildi`);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(-XC);
      expect(await carry('branch_to_hq', BRANCH)).toBe(Number(row?.branch));
      expect(await equity()).toBe(equityBefore);
      await courierPays(XC, 'cp-s6-bs-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
    }, 60_000);

    it('⭐ S6: qator market to`lovidan ham o`tgan (MARKET_SETTLED) — superadmin qaytaradi: kuryer, filial va market oyoqlari', async () => {
      await cancelledCreditRemitted();
      await branchPaysHq(
        await balance(BRANCH, Cashbox_type.BRANCH),
        'bp-s6-ms',
      );
      await hqPaysMarket(
        await balance(MARKET_ID, Cashbox_type.FOR_MARKET),
        'mp-s6-ms',
      );
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.MARKET_SETTLED,
      );
      const row = await saleRow('7001');
      const equityBefore = await equity();
      await allowedRollback(SUPERADMIN, '7001', 'rb-s6-ms');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(-XC);
      expect(await carry('branch_to_hq', BRANCH)).toBe(Number(row?.branch));
      expect(await carry('hq_to_market', MARKET_ID)).toBe(Number(row?.market));
      expect(await equity()).toBe(equityBefore);
    }, 60_000);

    it('⭐ S6: bosh ofis kuryeri (qator `branch_id` NULL) — superadmin qaytaradi: kuryerning HQ qoldig`iga −E qarz, filial qarzi yo`q', async () => {
      const hqOrder = {
        holder_branch_id: HQ,
        branch_id: HQ,
        home_branch_id: HQ,
      };
      const HQ_COURIER = { id: COURIER_ID, roles: ['courier'], branch_id: HQ };
      courierBranch.set(COURIER_ID, HQ);
      await addOrder('7001', hqOrder);
      await addOrder('7002', hqOrder);
      await cancel(HQ_COURIER, '7001', { extraCost: XC });
      await relay();
      await sell(HQ_COURIER, '7002');
      await finance.paymentsFromCourier({
        courier_id: COURIER_ID,
        amount: await balance(COURIER_ID, Cashbox_type.FOR_COURIER),
        payment_method: PaymentMethod.CASH,
        created_by: SUPERADMIN.id,
        dedup_epoch: 'cp-s6-hq',
      });
      await relay();
      await assertInvariants();
      expect(await saleRow('7001')).toMatchObject({
        status: SettlementStatus.BRANCH_SETTLED,
        courier: -XC,
      });
      const equityBefore = await equity();
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-s6-hq');
      expect(res.message).toContain(`Kuryerga ${XC_TEXT} qarz yozildi`);
      expect(res.message).not.toContain('Filialga');
      const [hqCarry] = await orderDb.query(
        `SELECT amount::float8 AS amount, branch_id
           FROM "${orderSchema}".order_settlement_carry
          WHERE level = 'courier_to_branch' AND party_id = $1`,
        [COURIER_ID],
      );
      expect(hqCarry).toEqual({ amount: -XC, branch_id: null });
      expect(await carry('branch_to_hq', BRANCH)).toBe(0);
      expect(await equity()).toBe(equityBefore);
    }, 60_000);
  });

  /**
   * Staging 2026-12-23 (EL-101460): sotuv/bekorda avtomatik yozilgan
   * «!!! … ushlab qolingan» qatori rollbackdan keyin `order.comment` da
   * qolib, qayta sotuv qatori izohida ham chiqardi. Rollback faqat shu
   * qatorni oladi; foydalanuvchi izohi (buyurtma va amal izohi) qoladi.
   */
  describe('Qaytarishda «ushlab qolingan» izohi tozalanadi', () => {
    const E = 10000;
    const NOTE = extraCostWithheldNote(E);
    const USER_NOTE = 'Mijoz kechqurun oladi';
    const orderComment = async (id: string) =>
      (
        await orderDb.query(
          `SELECT comment FROM "${orderSchema}".orders WHERE id = $1`,
          [id],
        )
      )[0]?.comment as string | null;
    const lastHistoryId = async () =>
      String(
        (
          await financeDb.query(
            `SELECT COALESCE(MAX(id), 0)::text AS id
               FROM "${financeSchema}".cashbox_history`,
          )
        )[0].id,
      );
    const historyCommentsSince = async (orderId: string, afterId: string) =>
      (
        await financeDb.query(
          `SELECT comment FROM "${financeSchema}".cashbox_history
            WHERE source_id = $1 AND id > $2::bigint ORDER BY id`,
          [orderId, afterId],
        )
      ).map((row: Row) => String(row.comment ?? ''));

    it('⭐ S6 (bekor + E, kredit topshirilgan): menejer qaytaradi — faqat avtomatik qator olinadi; qayta sotuvda na izohda, na kassa qatorida', async () => {
      await addOrder('7001', { comment: USER_NOTE });
      await addOrder('7002');
      await cancel(COURIER, '7001', { extraCost: E });
      expect(await orderComment('7001')).toBe(`${USER_NOTE}\ntest\n${NOTE}`);
      await sell(COURIER, '7002');
      await courierPays(
        await balance(COURIER_ID, Cashbox_type.FOR_COURIER),
        'cp-note-s6',
      );
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.COURIER_SETTLED,
      );

      await allowedRollback(MANAGER, '7001', 'rb-note-s6');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await orderComment('7001')).toBe(`${USER_NOTE}\ntest`);

      const since = await lastHistoryId();
      await sell(COURIER, '7001', {}, 'sell-7001-again');
      expect(await orderComment('7001')).toBe(`${USER_NOTE}\ntest`);
      const comments = await historyCommentsSince('7001', since);
      expect(comments.length).toBeGreaterThan(0);
      for (const comment of comments) {
        expect(comment).not.toContain('ushlab qolingan');
      }
    }, 60_000);

    it('sotuv + E (pul kuryerda): menejer `waiting` ga, qayta sotuvdan keyin `cancelled` ga qaytaradi — har safar qator olinadi, ikkilanmaydi', async () => {
      await addOrder('7001', { comment: USER_NOTE });
      await sell(COURIER, '7001', { extraCost: E, comment: 'Eshik oldida' });
      expect(await orderComment('7001')).toBe(
        `${USER_NOTE}\nEshik oldida\n${NOTE}`,
      );

      await allowedRollback(MANAGER, '7001', 'rb-note-w');
      expect(await orderComment('7001')).toBe(`${USER_NOTE}\nEshik oldida`);

      await sell(COURIER, '7001', { extraCost: E }, 'sell-7001-again');
      // Bitta qator — eskisi olib tashlangan, yangisi qo'shilgan.
      expect(await orderComment('7001')).toBe(
        `${USER_NOTE}\nEshik oldida\n${NOTE}`,
      );

      await allowedRollback(MANAGER, '7001', 'rb-note-c', 'cancelled');
      expect(await orderStatus('7001')).toBe(Order_status.CANCELLED);
      expect(await orderComment('7001')).toBe(`${USER_NOTE}\nEshik oldida`);
    }, 60_000);

    it('superadmin: sotuv + E, HQ marketga to`lagan (PAID) — qator olinadi; izohda faqat shu qator bo`lsa — bo`sh', async () => {
      await addOrder('7001', { comment: USER_NOTE });
      await addOrder('7002');
      await sell(COURIER, '7001', { extraCost: E });
      await sell(COURIER, '7002', { extraCost: E });
      expect(await orderComment('7002')).toBe(NOTE);
      await courierPays(
        await balance(COURIER_ID, Cashbox_type.FOR_COURIER),
        'cp-note-p',
      );
      await branchPaysHq(
        await balance(BRANCH, Cashbox_type.BRANCH),
        'bp-note-p',
      );
      await hqPaysMarket(
        await balance(MARKET_ID, Cashbox_type.FOR_MARKET),
        'mp-note-p',
      );
      // finance `writeOrderPayment` (bu harness'da order mijozi mock) —
      // HQ marketga to'lagach buyurtma PAID bo'ladi.
      await orderDb.query(
        `UPDATE "${orderSchema}".orders
            SET status = 'paid', paid_amount = to_be_paid
          WHERE id IN ('7001', '7002')`,
      );
      expect(await orderStatus('7001')).toBe(Order_status.PAID);

      await allowedRollback(SUPERADMIN, '7001', 'rb-note-p1');
      await allowedRollback(SUPERADMIN, '7002', 'rb-note-p2');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await orderComment('7001')).toBe(USER_NOTE);
      // `updateFull` `null` ni «o'zgarmasin» deb o'qiydi — bo'sh matn yoziladi.
      expect(await orderComment('7002')).toBe('');
    }, 60_000);
  });

  /**
   * Ega 2026-12-07 — «Topshirish» holati: kuryer / menejer / superadmin
   * ko'rinishi, qisman topshirish (FIFO) va bo'g'inlar bo'yicha bosqichlar.
   */
  describe('«Topshirish» holati (order.handover.status)', () => {
    const statusFor = async (actor: Row, ids: string[]) =>
      (
        (
          (await handover.statusForOrders({
            order_ids: ids,
            requester: actor,
          })) as Row
        ).data as Row
      ).items as Row[];
    const byId = (items: Row[]) =>
      Object.fromEntries(items.map((item) => [item.order_id, item.handover]));

    it('⭐ uch sotuv, kuryer 300 000 topshirdi: 1-si topshirilgan, 2-si qisman 80 000, 3-si ochiq; filial 100 000 HQ`ga — 1-si filialda qisman', async () => {
      for (const id of ['7001', '7002', '7003']) {
        await addOrder(id);
        await sell(COURIER, id);
      }
      await courierPays(300000, 'cp-hs');
      let items = byId(await statusFor(COURIER, ['7001', '7002', '7003']));
      expect(items['7001']).toEqual({
        courier: {
          to: 'branch',
          stage: 'handed',
          amount: COURIER_SHARE,
          handed: COURIER_SHARE,
          open: 0,
        },
        branch: null,
      });
      expect(items['7002']).toEqual({
        courier: {
          to: 'branch',
          stage: 'partial',
          amount: COURIER_SHARE,
          handed: 300000 - COURIER_SHARE,
          open: 2 * COURIER_SHARE - 300000,
        },
        branch: null,
      });
      expect(items['7003'].courier).toMatchObject({
        stage: 'open',
        handed: 0,
        open: COURIER_SHARE,
      });

      // Menejer: kuryer bo'g'ini + filial bo'g'ini.
      items = byId(await statusFor(MANAGER, ['7001', '7002', '7003']));
      expect(items['7001'].branch).toEqual({
        stage: 'open',
        amount: COURIER_SHARE,
        handed: 0,
        open: COURIER_SHARE,
        paid_to_market_by_branch: 0,
      });
      expect(items['7002'].branch).toMatchObject({ stage: 'at_courier' });
      expect(items['7002'].courier).toMatchObject({ stage: 'partial' });

      await branchPaysHq(100000, 'bp-hs');
      items = byId(await statusFor(MANAGER, ['7001']));
      expect(items['7001'].branch).toEqual({
        stage: 'partial',
        amount: COURIER_SHARE,
        handed: 100000,
        open: COURIER_SHARE - 100000,
        paid_to_market_by_branch: 0,
      });
      await branchPaysHq(COURIER_SHARE - 100000, 'bp-hs-2');
      items = byId(await statusFor(SUPERADMIN, ['7001', '7003']));
      expect(items['7001']).toMatchObject({
        courier: { stage: 'handed' },
        branch: { stage: 'handed', handed: COURIER_SHARE, open: 0 },
      });
      expect(items['7003']).toMatchObject({
        courier: { stage: 'open' },
        branch: { stage: 'at_courier' },
      });

      // Begona kuryer, boshqa filial menejeri, registrator — hech narsa.
      const stranger = { id: '399', roles: ['courier'], branch_id: BRANCH };
      for (const actor of [
        stranger,
        OTHER_MANAGER,
        { id: '605', roles: ['registrator'], branch_id: BRANCH },
      ]) {
        expect(
          (await statusFor(actor, ['7001', '7002'])).map((i) => i.handover),
        ).toEqual([null, null]);
      }
      // Sotilmagan buyurtma — null.
      await addOrder('7009');
      expect((await statusFor(SUPERADMIN, ['7009']))[0].handover).toBeNull();
    }, 60_000);

    it('rollback krediti qayta sotuvni qoplaydi — «covered» (keyingi topshirishda yopiladi), kassa tarkibi 0', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await courierPays(COURIER_SHARE, 'cp-hs-cov');
      await allowedRollback(MANAGER, '7001', 'rb-hs-cov');
      await sell(COURIER, '7001', {}, 'resell-hs-cov');
      const [item] = await statusFor(COURIER, ['7001']);
      expect(item.handover.courier).toEqual({
        to: 'branch',
        stage: 'covered',
        amount: COURIER_SHARE,
        handed: COURIER_SHARE,
        open: 0,
      });
      const bd = (
        (await handover.courierBreakdown({ courier_id: COURIER_ID })) as Row
      ).data as Row;
      expect(bd).toMatchObject({
        total: 0,
        carry: COURIER_SHARE,
        leftover: 0,
        debt: 0,
      });
      expect(bd.rows).toEqual([
        expect.objectContaining({
          order_id: '7001',
          order_number: 'EL-107001',
          stage: 'covered',
          amount: COURIER_SHARE,
          open: 0,
        }),
      ]);
    }, 60_000);

    it('HQ kuryeri: `to: hq`, topshirgach — handed; menejer ko`rmaydi', async () => {
      courierBranch.set(COURIER_ID, HQ);
      await addOrder('7001', {
        holder_branch_id: HQ,
        branch_id: HQ,
        home_branch_id: HQ,
      });
      const HQ_COURIER = { id: COURIER_ID, roles: ['courier'], branch_id: HQ };
      await sell(HQ_COURIER, '7001');
      expect((await statusFor(HQ_COURIER, ['7001']))[0].handover).toEqual({
        courier: {
          to: 'hq',
          stage: 'open',
          amount: COURIER_SHARE,
          handed: 0,
          open: COURIER_SHARE,
        },
        branch: null,
      });
      expect((await statusFor(MANAGER, ['7001']))[0].handover).toBeNull();
    }, 60_000);
  });

  describe('D2 — superadmin: HQ`ga o`tgan, market to`langan, filial marketga to`lagan', () => {
    it('⭐ MARKET_SETTLED (HQ marketga to`lagan): kuryer + filial kredit, market oldindan olgan (hq_to_market +=); HQ neti 0; menejer to`lovi chegarasi 0', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await courierPays(COURIER_SHARE, 'cp-ms');
      await branchPaysHq(COURIER_SHARE, 'bp-ms');
      await hqPaysMarket(MARKET_SHARE, 'mp-ms');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.MARKET_SETTLED,
      );
      for (const actor of [COURIER, MANAGER]) {
        await deniedRollback(actor, '7001', 'SUPERADMIN_ONLY');
      }

      const cashBefore = {
        main: await balance('0', Cashbox_type.MAIN),
        branch: await balance(BRANCH, Cashbox_type.BRANCH),
      };
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-ms');
      expect(res.message).toContain(
        `Filialga ${signedRollbackMoney(COURIER_SHARE)}`,
      );
      expect(res.message).toContain(
        `Market ${signedRollbackMoney(MARKET_SHARE)}`,
      );
      // Naqd ko'chmaydi (HQ va filial kassasi joyida).
      expect(await balance('0', Cashbox_type.MAIN)).toBe(cashBefore.main);
      expect(await balance(BRANCH, Cashbox_type.BRANCH)).toBe(
        cashBefore.branch,
      );
      expect(await snapshot()).toEqual({
        main: COURIER_SHARE - MARKET_SHARE,
        branch: 0,
        courier: -COURIER_SHARE,
        market: -MARKET_SHARE,
        carries: {
          courier: COURIER_SHARE,
          branch: COURIER_SHARE,
          market: MARKET_SHARE,
        },
      });
      // HQ neti: oldin +220 000 (filialdan) − 205 000 (marketga) = 15 000;
      // kelajakda −220 000 (filial krediti) + 205 000 (market oldindan olgan) → 0.
      const s = await snapshot();
      expect(s.main - s.carries.branch + s.carries.market).toBe(0);
      expect(await equity()).toBe(0);
      // Ega 2026-12-18: har tomonning «Tuzatish» qatorida o'z krediti/debeti.
      expect(
        await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER),
      ).toEqual([
        `[ROLLBACK] EL-107001 · Sabab: Adashib bosildi · Kredit ${COURIER_SHARE_TEXT}: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi`,
      ]);
      expect(
        await correctionComments('7001', MARKET_ID, Cashbox_type.FOR_MARKET),
      ).toEqual([
        `[ROLLBACK] EL-107001 · Sabab: Adashib bosildi · ${MARKET_SHARE_TEXT} bu buyurtma uchun oldin olingan — keyingi to'lovdan ushlab qolinadi`,
      ]);
      // Kuryer sotuvida filial kassasi oyog'i yo'q — filial krediti
      // (`branch_to_hq`) hozircha faqat daftarda (kassa tarixida qator yo'q).
      expect(
        await correctionComments('7001', BRANCH, Cashbox_type.BRANCH),
      ).toEqual([]);

      // S3 (orkestr): market qarzdor — menejer to'lovi chegarasi 0.
      await addOrder('7002');
      await sell(COURIER, '7002');
      // Kuryer krediti (220 000) yangi sotuvni to'liq qoplaydi — sof-nol yopish.
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
      await settlement.closeZeroCourierRows({
        courier_id: COURIER_ID,
        requester: { id: MANAGER.id, roles: MANAGER.roles },
      });
      await relay();
      await assertInvariants();
      // Kaskad: filial krediti (220 000) ham darhol qo'llandi — HQ'ga
      // qayta pul berilmaydi (rollback'dan oldin bergani hisoblandi); B-1 —
      // market oldindan olgan 205 000 ham qo'llanadi: HQ marketga qayta
      // to'lamaydi, qator MARKET_SETTLED.
      expect((await saleRow('7002'))?.status).toBe(
        SettlementStatus.MARKET_SETTLED,
      );
      expect(await carry('branch_to_hq', BRANCH)).toBe(0);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await carry('hq_to_market', MARKET_ID)).toBe(0);
      // Market kassasi: −205 000 + 205 000 = 0 → payable = min(ulush, 0) = 0.
      expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBe(0);
      await expect(managerPaysMarket(1, 'mm-ms-2')).rejects.toMatchObject({
        error: {
          statusCode: 400,
          message:
            "Summa to'lash mumkin bo'lgan summadan oshib ketdi (To'lash mumkin: 0 so'm)",
        },
      });
    }, 60_000);

    it('⭐ PR-C: kuryer topshirgan, filial marketga qisman P = 100 000 to`lagan (COURIER_SETTLED) — filial krediti P, market debeti P, kuryerga kredit', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await courierPays(COURIER_SHARE, 'cp-prc');
      await managerPaysMarket(100000, 'mm-prc');
      expect(await saleRow('7001')).toMatchObject({
        status: SettlementStatus.COURIER_SETTLED,
        paid_by_branch: 100000,
      });
      await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');

      await allowedRollback(SUPERADMIN, '7001', 'rb-prc');
      expect(await snapshot()).toEqual({
        main: 0,
        branch: COURIER_SHARE - 100000,
        courier: -COURIER_SHARE,
        market: -100000,
        carries: { courier: COURIER_SHARE, branch: 100000, market: 100000 },
      });
      expect(await equity()).toBe(0);
    }, 60_000);

    it('⭐ PR-C: filial marketga to`liq to`lab, qolganini HQ`ga bergan (MARKET_SETTLED) — filial krediti branch_amount, market debeti market_amount', async () => {
      await addOrder('7001');
      await sell(COURIER, '7001');
      await courierPays(COURIER_SHARE, 'cp-prc2');
      await managerPaysMarket(MARKET_SHARE, 'mm-prc2');
      await branchPaysHq(COURIER_SHARE - MARKET_SHARE, 'bp-prc2');
      expect(await saleRow('7001')).toMatchObject({
        status: SettlementStatus.MARKET_SETTLED,
        paid_by_branch: MARKET_SHARE,
      });

      await allowedRollback(SUPERADMIN, '7001', 'rb-prc2');
      expect(await snapshot()).toEqual({
        main: COURIER_SHARE - MARKET_SHARE,
        branch: 0,
        courier: -COURIER_SHARE,
        market: -MARKET_SHARE,
        carries: {
          courier: COURIER_SHARE,
          branch: COURIER_SHARE,
          market: MARKET_SHARE,
        },
      });
      expect(await equity()).toBe(0);
      // (X, M) qoldig'i tegilmaydi — manfiy (X, M) semantikasi yo'q.
      const [{ n }] = await orderDb.query(
        `SELECT count(*)::int AS n FROM "${orderSchema}".order_settlement_branch_market_carry
          WHERE amount <> 0`,
      );
      expect(n).toBe(0);
    }, 60_000);

    /**
     * 2026-11-27 (ega): Toshkent (HQ) kuryeri sotgan, pulni HQ'ga topshirgan,
     * HQ marketga to'lagan (buyurtma «To'landi») — superadmin «Kutilmoqda» ga
     * qaytara olmasdi (HQ qatorida `branch_id` NULL → CORRECTION_REQUIRED).
     */
    const hqOrder = {
      holder_branch_id: HQ,
      branch_id: HQ,
      home_branch_id: HQ,
    };
    const HQ_COURIER = { id: COURIER_ID, roles: ['courier'], branch_id: HQ };
    const hqCourierPays = async (amount: number, key: string) => {
      // HQ kuryeri — qabul qiluvchi MAIN (sukut).
      await finance.paymentsFromCourier({
        courier_id: COURIER_ID,
        amount,
        payment_method: PaymentMethod.CASH,
        created_by: SUPERADMIN.id,
        dedup_epoch: key,
      });
      await relay();
      await assertInvariants();
    };
    const markPaid = (id: string) =>
      // finance `writeOrderPayment` (bu harness'da order mijozi mock).
      orderDb.query(
        `UPDATE "${orderSchema}".orders
            SET status = 'paid', paid_amount = to_be_paid WHERE id = $1`,
        [id],
      );

    it('⭐ HQ kuryeri: sotdi → HQ`ga topshirdi → HQ marketga to`ladi (PAID) — superadmin qaytaradi: kuryerga HQ krediti, filial krediti yo`q, market oldindan olgan; HQ neti 0; qayta sotuvda kreditlar yopiladi', async () => {
      courierBranch.set(COURIER_ID, HQ);
      await addOrder('7001', hqOrder);
      await sell(HQ_COURIER, '7001');
      expect(await saleRow('7001')).toMatchObject({
        status: SettlementStatus.PENDING,
      });
      await hqCourierPays(COURIER_SHARE, 'cp-hq');
      // HQ sotuvi: filial bo'g'ini yo'q — darhol BRANCH_SETTLED.
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.BRANCH_SETTLED,
      );
      await hqPaysMarket(MARKET_SHARE, 'mp-hq');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.MARKET_SETTLED,
      );
      await markPaid('7001');

      // Kuryerga market to'lovi aytilmaydi.
      const courierError = await deniedRollback(
        HQ_COURIER,
        '7001',
        'SUPERADMIN_ONLY',
      );
      expect(courierError.message).not.toMatch(/market/i);

      const mainBefore = await balance('0', Cashbox_type.MAIN);
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-hq');
      expect(res.message).toContain(
        `Kuryer bosh ofisga topshirgan ${signedRollbackMoney(COURIER_SHARE)} uning keyingi topshirig'iga hisoblanadi`,
      );
      expect(res.message).toContain(
        `Market ${signedRollbackMoney(MARKET_SHARE)}`,
      );
      expect(res.message).not.toContain('Filialga');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      // SA PAID → WAITING: marketga qarz va sotuv snapshoti ham tozalanadi
      // (oddiy WAITING yo'lidagidek) — «Kutilmoqda» da eski summa qolmaydi.
      const [paidReset] = await orderDb.query(
        `SELECT to_be_paid::float AS to_be_paid, paid_amount::float AS paid_amount,
                sale_collectible_amount
           FROM "${orderSchema}".orders WHERE id = $1`,
        ['7001'],
      );
      expect(paidReset).toEqual({
        to_be_paid: 0,
        paid_amount: 0,
        sale_collectible_amount: null,
      });
      // Naqd ko'chmaydi: HQ kassasi joyida.
      expect(await balance('0', Cashbox_type.MAIN)).toBe(mainBefore);
      expect(await snapshot()).toEqual({
        main: COURIER_SHARE - MARKET_SHARE,
        branch: 0,
        courier: -COURIER_SHARE,
        market: -MARKET_SHARE,
        carries: { courier: COURIER_SHARE, branch: 0, market: MARKET_SHARE },
      });
      // Kredit HQ qoldig'ida (`branch_id` NULL) — FIFO HQ kuryeri kabi.
      const [{ branch_id: carryBranch }] = await orderDb.query(
        `SELECT branch_id FROM "${orderSchema}".order_settlement_carry
          WHERE level = 'courier_to_branch' AND party_id = $1`,
        [COURIER_ID],
      );
      expect(carryBranch).toBeNull();
      const [{ n: branchCarries }] = await orderDb.query(
        `SELECT count(*)::int AS n FROM "${orderSchema}".order_settlement_carry
          WHERE level = 'branch_to_hq'`,
      );
      expect(branchCarries).toBe(0);
      // HQ neti: oldin +220 000 (kuryerdan) − 205 000 (marketga) = 15 000;
      // kelajakda −220 000 (kuryer krediti) + 205 000 (market oldindan olgan).
      const s = await snapshot();
      expect(s.main - s.carries.courier + s.carries.market).toBe(0);
      expect(await equity()).toBe(0);

      // Qayta sotuv: kuryer krediti yangi sotuvni to'liq qoplaydi.
      await addOrder('7002', hqOrder);
      await sell(HQ_COURIER, '7002');
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
      await settlement.closeZeroCourierRows({
        courier_id: COURIER_ID,
        requester: { id: SUPERADMIN.id, roles: SUPERADMIN.roles },
      });
      await relay();
      await assertInvariants();
      // HQ'ga qayta pul berilmaydi, market oldindan olgani ham qo'llanadi.
      expect((await saleRow('7002'))?.status).toBe(
        SettlementStatus.MARKET_SETTLED,
      );
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await carry('hq_to_market', MARKET_ID)).toBe(0);
      expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBe(0);
      expect(await balance('0', Cashbox_type.MAIN)).toBe(mainBefore);
      expect(await equity()).toBe(COURIER_SHARE - MARKET_SHARE);
    }, 60_000);

    it('HQ kuryeri: HQ`ga topshirgan, market hali to`lanmagan (BRANCH_SETTLED, SOLD) — superadmin qaytaradi, market debeti yo`q', async () => {
      courierBranch.set(COURIER_ID, HQ);
      await addOrder('7001', hqOrder);
      await sell(HQ_COURIER, '7001');
      await hqCourierPays(COURIER_SHARE, 'cp-hq-bs');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.BRANCH_SETTLED,
      );
      await allowedRollback(SUPERADMIN, '7001', 'rb-hq-bs');
      expect(await snapshot()).toEqual({
        main: COURIER_SHARE,
        branch: 0,
        courier: -COURIER_SHARE,
        market: 0,
        carries: { courier: COURIER_SHARE, branch: 0, market: 0 },
      });
      expect(await equity()).toBe(0);
    }, 60_000);

    it('HQ kuryeri boshqa filialga o`tkazilgan — superadmin CORRECTION_REQUIRED, hech narsa o`zgarmaydi', async () => {
      courierBranch.set(COURIER_ID, HQ);
      await addOrder('7001', hqOrder);
      await sell(HQ_COURIER, '7001');
      await hqCourierPays(COURIER_SHARE, 'cp-hq-moved');
      courierBranch.set(COURIER_ID, BRANCH);
      const error = await deniedRollback(
        SUPERADMIN,
        '7001',
        'CORRECTION_REQUIRED',
      );
      expect(error.message).toContain('bosh ofis kuryeri emas');
    }, 60_000);

    it('HQ menejeri sotgan (kuryersiz), HQ marketga to`lagan — superadmin qaytaradi: faqat market oyog`i va market debeti', async () => {
      const HQ_MANAGER = { id: '211', roles: ['manager'], branch_id: HQ };
      await addOrder('7001', {
        ...hqOrder,
        holder_type: 'BRANCH',
        holder_courier_id: null,
        courier_id: null,
        post_id: 9002,
      });
      // HQ menejeri sotuvida naqd hech qaysi kassaga yozilmaydi (sotuv faqat
      // market oyog'ini yozadi) — HQ marketga to'lashi uchun MAIN'ga naqd.
      await finance.updateBalance({
        user_id: '0',
        cashbox_type: Cashbox_type.MAIN,
        amount: MARKET_SHARE,
        operation_type: 'income',
        source_type: 'correction',
        source_id: '7001',
        created_by: SUPERADMIN.id,
        comment: 'HQ menejeri sotuvi naqdi (test)',
        dedup_epoch: 'seed-main-hq-mgr',
      } as never);
      const equityBeforeSale = await equity();
      await sell(HQ_MANAGER, '7001');
      expect(await saleRow('7001')).toMatchObject({
        status: SettlementStatus.BRANCH_SETTLED,
      });
      await hqPaysMarket(MARKET_SHARE, 'mp-hq-mgr');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.MARKET_SETTLED,
      );
      await markPaid('7001');

      const mainBefore = await balance('0', Cashbox_type.MAIN);
      await allowedRollback(SUPERADMIN, '7001', 'rb-hq-mgr');
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await balance('0', Cashbox_type.MAIN)).toBe(mainBefore);
      expect(await carry('hq_to_market', MARKET_ID)).toBe(MARKET_SHARE);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBe(
        -MARKET_SHARE,
      );
      // Sotuv oldidagi holat: market oldindan olgan 205 000 — HQ to'lagan pul.
      expect(await equity()).toBe(equityBeforeSale);
    }, 60_000);
  });

  /**
   * B-2 — qaror tranzaksiyadan OLDIN; shu orada to'lov qatorni o'zgartiradi.
   * Rollback tranzaksiyasi ochilishidan oldin (`connect`) aralashuv bajariladi.
   */
  const rollbackWithInterleave = async (
    actor: Row,
    id: string,
    key: string,
    interleave: () => Promise<void>,
  ) => {
    // `DataSource.query` ham queryRunner ochadi — aralashuv faqat birinchi
    // `startTransaction` da (ya'ni rollback tranzaksiyasi, qarordan keyin).
    const ds = (lifecycle as unknown as { dataSource: DataSource }).dataSource;
    const original = ds.createQueryRunner.bind(ds);
    let fired = false;
    const spy = jest
      .spyOn(ds, 'createQueryRunner')
      .mockImplementation(
        (...args: Parameters<DataSource['createQueryRunner']>) => {
          const qr = original(...args);
          if (fired) return qr;
          const start = qr.startTransaction.bind(qr);
          qr.startTransaction = async (...startArgs) => {
            if (!fired) {
              fired = true;
              await interleave();
            }
            return start(...startArgs);
          };
          return qr;
        },
      );
    try {
      return await lifecycle
        .rollbackOrderToWaiting(actor as never, id, undefined, key)
        .then(
          () => null,
          (e: unknown) => (e as { getError: () => Row }).getError(),
        );
    } finally {
      spy.mockRestore();
      expect(fired).toBe(true);
    }
  };

  describe('B-2 — oddiy yo`l: qulf ostida qayta tekshiruv (STATE_CHANGED)', () => {
    it.each([1, 2, 3])(
      '⭐ RX-1 #%i: to`lov qarordan KEYIN, pochta so`rovi oynasida commit bo`ladi (hook`siz) — 400 STATE_CHANGED, kreditsiz o`chirish yo`q',
      async (round) => {
        await addOrder('7001');
        await sell(COURIER, '7001');
        expect((await saleRow('7001'))?.status).toBe(SettlementStatus.PENDING);
        // Menejer: qaror pochtasiz; endpointning pochta so'rovi (qarordan
        // keyin, tranzaksiyadan oldin) — shu oynada kuryer topshiradi.
        const send = (
          lifecycle as unknown as { logisticsClient: { send: jest.Mock } }
        ).logisticsClient.send;
        let paid = false;
        send.mockImplementationOnce((_pattern: unknown, payload: Row) =>
          defer(async () => {
            await courierPays(COURIER_SHARE, `cp-rx1-${round}`);
            paid = true;
            return {
              data: {
                id: String(payload?.id ?? '9001'),
                courier_id: COURIER_ID,
              },
            };
          }),
        );
        const error = await rejection(MANAGER, '7001', `rb-rx1-${round}`);
        expect(paid).toBe(true);
        expect(error).toMatchObject({ statusCode: 400, code: 'STATE_CHANGED' });
        await relay();
        await assertInvariants();
        expect(await orderStatus('7001')).toBe(Order_status.SOLD);
        expect((await saleRow('7001'))?.status).toBe(
          SettlementStatus.COURIER_SETTLED,
        );
        // Qayta urinish — D1 (kuryerga kredit).
        await allowedRollback(MANAGER, '7001', `rb-rx1-retry-${round}`);
        expect(await carry('courier_to_branch', COURIER_ID)).toBe(
          COURIER_SHARE,
        );
        expect(await equity()).toBe(0);
      },
      60_000,
    );

    it.each([1, 2, 3])(
      '⭐ #%i (a) kuryer sotdi (PENDING); qaror va tranzaksiya orasida kuryer topshirdi (COURIER_SETTLED) — 400 STATE_CHANGED, daftar mos',
      async (round) => {
        await addOrder('7001');
        await sell(COURIER, '7001');
        expect((await saleRow('7001'))?.status).toBe(SettlementStatus.PENDING);
        const error = await rollbackWithInterleave(
          MANAGER,
          '7001',
          `rb-b2a-${round}`,
          () => courierPays(COURIER_SHARE, `cp-b2a-${round}`),
        );
        expect(error).toMatchObject({ statusCode: 400, code: 'STATE_CHANGED' });
        await relay();
        await assertInvariants();
        expect(await orderStatus('7001')).toBe(Order_status.SOLD);
        expect((await saleRow('7001'))?.status).toBe(
          SettlementStatus.COURIER_SETTLED,
        );
        // Qayta urinish — yangi qaror (D1: kuryerga kredit) bilan o'tadi.
        await allowedRollback(MANAGER, '7001', `rb-b2a-retry-${round}`);
        expect(await carry('courier_to_branch', COURIER_ID)).toBe(
          COURIER_SHARE,
        );
        expect(await equity()).toBe(0);
      },
      60_000,
    );

    it.each([1, 2, 3])(
      '⭐ #%i (b) menejer sotdi (naqd filialda); orada filial HQ`ga to`ladi (BRANCH_SETTLED) — 400 STATE_CHANGED, daftar mos',
      async (round) => {
        await addOrder('7001', {
          holder_type: 'BRANCH',
          holder_courier_id: null,
          courier_id: null,
          post_id: 9002,
        });
        await sell(MANAGER, '7001');
        const before = await saleRow('7001');
        const amount = Number(
          (
            await orderDb.query(
              `SELECT branch_amount::float8 AS a FROM "${orderSchema}".order_settlement
                WHERE order_id = '7001' AND kind = 'sale' AND is_deleted = false`,
            )
          )[0].a,
        );
        const error = await rollbackWithInterleave(
          MANAGER,
          '7001',
          `rb-b2b-${round}`,
          () => branchPaysHq(amount, `bp-b2b-${round}`),
        );
        expect(error).toMatchObject({ statusCode: 400, code: 'STATE_CHANGED' });
        await relay();
        await assertInvariants();
        expect(await orderStatus('7001')).toBe(Order_status.SOLD);
        expect((await saleRow('7001'))?.status).toBe(
          SettlementStatus.BRANCH_SETTLED,
        );
        // Menejer sotuvi — naqd filialda (COURIER_SETTLED, kuryersiz).
        expect(before?.status).toBe(SettlementStatus.COURIER_SETTLED);
        // Endi menejerga — SUPERADMIN_ONLY (HQ'ga o'tgan).
        await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');
      },
      60_000,
    );

    /**
     * CI 2026-12-24 (run 51523344404, «poyga #1»): kuryer topshirgan qator
     * (COURIER_SETTLED, D1 / M6 yo'li) — qaror va tranzaksiya orasida filial
     * marketga to'lovi (PR-C, `market_paid_by_branch_amount`) shu qatorga
     * tushadi. Kreditni eski surat bilan yozish market oyog'ini yo'qotardi —
     * 400 STATE_CHANGED, hech narsa yozilmaydi. Qayta urinishda qator endi
     * PR-C: menejerga SUPERADMIN_ONLY, superadmin (D2) qaytaradi.
     */
    it.each([
      ['menejer', MANAGER],
      ['superadmin', SUPERADMIN],
    ] as Array<[string, Row]>)(
      '⭐ (c) %s: kuryer topshirgan (COURIER_SETTLED); orada filial marketga to`ladi (PR-C) — 400 STATE_CHANGED, daftar mos; keyin faqat superadmin',
      async (_label, actor) => {
        await addOrder('7001');
        await sell(COURIER, '7001');
        await courierPays(COURIER_SHARE, 'cp-b2c');
        const before = await saleRow('7001');
        expect(before).toMatchObject({
          status: SettlementStatus.COURIER_SETTLED,
          paid_by_branch: 0,
        });
        const error = await rollbackWithInterleave(
          actor,
          '7001',
          `rb-b2c-${String(actor.id)}`,
          () => managerPaysMarket(50000, 'mm-b2c'),
        );
        expect(error).toMatchObject({ statusCode: 400, code: 'STATE_CHANGED' });
        await relay();
        await assertInvariants();
        expect(await orderStatus('7001')).toBe(Order_status.SOLD);
        expect(await saleRow('7001')).toMatchObject({
          status: SettlementStatus.COURIER_SETTLED,
          paid_by_branch: 50000,
        });
        await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');
        await allowedRollback(SUPERADMIN, '7001', 'rb-b2c-retry');
        expect(await orderStatus('7001')).toBe(Order_status.WAITING);
        expect(await equity()).toBe(0);
      },
      60_000,
    );
  });

  it('⭐ B-3: migratsiya 246 konvertatsiya izidagi qator — superadmin CORRECTION_REQUIRED, menejer SUPERADMIN_ONLY', async () => {
    await addOrder('7001');
    await sell(COURIER, '7001');
    await courierPays(COURIER_SHARE, 'cp-b3');
    await managerPaysMarket(100000, 'mm-b3');
    const [{ id: saleId }] = await orderDb.query(
      `SELECT id FROM "${orderSchema}".order_settlement
        WHERE order_id = '7001' AND kind = 'sale' AND is_deleted = false`,
    );
    await orderDb.query(
      `CREATE TABLE "${orderSchema}".order_settlement_246_conversion (
         id BIGSERIAL PRIMARY KEY, kind varchar(32) NOT NULL,
         settlement_id bigint, amount numeric(14,2) NOT NULL DEFAULT 0)`,
    );
    try {
      await orderDb.query(
        `INSERT INTO "${orderSchema}".order_settlement_246_conversion (kind, settlement_id, amount)
         VALUES ('settlement_row', $1, 100000)`,
        [saleId],
      );
      await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');
      const error = await deniedRollback(
        SUPERADMIN,
        '7001',
        'CORRECTION_REQUIRED',
      );
      expect(error.message).toContain('migratsiya 246');
    } finally {
      await orderDb.query(
        `DROP TABLE "${orderSchema}".order_settlement_246_conversion`,
      );
    }
    // Izsiz — superadmin qaytaradi (D2).
    await allowedRollback(SUPERADMIN, '7001', 'rb-b3');
  }, 60_000);

  it('⭐ WX-4: menejer to`lovi (advance) yetkazilmay turib superadmin qaytaradi — to`lov (X, M) qoldig`iga tushadi; invariantlar (XM a`zosi bilan) saqlanadi', async () => {
    await addOrder('7001');
    await sell(COURIER, '7001');
    await courierPays(COURIER_SHARE, 'cp-wx4');
    // Finance to'lovi commit — order tomonga advance hali yetkazilmagan.
    await finance.paymentsToMarket({
      market_id: MARKET_ID,
      amount: 100000,
      payment_method: PaymentMethod.CASH,
      payer_cashbox_type: Cashbox_type.BRANCH,
      payer_user_id: BRANCH,
      created_by: MANAGER.id,
      dedup_epoch: 'mm-wx4',
    });
    // Rollback: relay avval rollback oyoqlarini, keyin advance'ni yetkazadi —
    // qator yo'q, to'lov (X, M) qoldig'iga.
    await allowedRollback(SUPERADMIN, '7001', 'rb-wx4');
    const [{ amount }] = await orderDb.query(
      `SELECT COALESCE(SUM(amount), 0)::float8 AS amount
         FROM "${orderSchema}".order_settlement_branch_market_carry
        WHERE branch_id = $1 AND market_id = $2`,
      [BRANCH, MARKET_ID],
    );
    expect(amount).toBe(100000);
    await assertInvariants();
    expect(await equity()).toBe(0);
    // Keyingi sotuv: (X, M) qoldig'i menejer to'lovi o'rnida qo'llanadi.
    await addOrder('7002');
    await sell(COURIER, '7002');
    await assertInvariants();
  }, 60_000);

  it('A-F6: kuryersiz bekor buyurtma, pul oyog`i yo`q — superadmin qaytaradi', async () => {
    await addOrder('7001', {
      status: 'cancelled',
      holder_type: 'BRANCH',
      holder_courier_id: null,
      courier_id: null,
      post_id: 9002,
    });
    await allowedRollback(SUPERADMIN, '7001', 'rb-af6');
    expect(await orderStatus('7001')).toBe(Order_status.WAITING);
    expect(await equity()).toBe(0);
  }, 60_000);

  it.each([1, 2, 3, 4, 5])(
    '⭐ poyga #%i: rollback ‖ kuryer to`lovi ‖ filial → bosh ofis ‖ bosh ofis → market ‖ menejer → market — deadlock yo`q, ikki marta yozilmaydi, invariantlar saqlanadi',
    async (round) => {
      for (const id of ['7001', '7002', '7003']) {
        await addOrder(id);
        await sell(COURIER, id);
      }
      await courierPays(COURIER_SHARE, `cp-race-${round}`);
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.COURIER_SETTLED,
      );

      const ops: Array<[string, () => Promise<unknown>]> = [
        [
          'rollback',
          () =>
            lifecycle.rollbackOrderToWaiting(
              round % 2 ? MANAGER : SUPERADMIN,
              '7001',
              undefined,
              `rb-race-${round}`,
            ),
        ],
        [
          'courier',
          () =>
            finance.paymentsFromCourier({
              courier_id: COURIER_ID,
              amount: COURIER_SHARE,
              payment_method: PaymentMethod.CASH,
              created_by: MANAGER.id,
              receiver_user_id: BRANCH,
              receiver_cashbox_type: Cashbox_type.BRANCH,
              dedup_epoch: `cp2-race-${round}`,
            }),
        ],
        [
          'branch_to_hq',
          () =>
            finance.paymentFromBranchToMain({
              branch_id: BRANCH,
              amount: 100000,
              payment_method: PaymentMethod.CASH,
              created_by: MANAGER.id,
              dedup_epoch: `bp-race-${round}`,
            }),
        ],
        [
          'hq_to_market',
          () =>
            finance.paymentsToMarket({
              market_id: MARKET_ID,
              amount: 50000,
              payment_method: PaymentMethod.CASH,
              created_by: SUPERADMIN.id,
              dedup_epoch: `mp-race-${round}`,
            }),
        ],
        [
          'manager_to_market',
          () =>
            finance.paymentsToMarket({
              market_id: MARKET_ID,
              amount: 50000,
              payment_method: PaymentMethod.CASH,
              payer_cashbox_type: Cashbox_type.BRANCH,
              payer_user_id: BRANCH,
              created_by: MANAGER.id,
              dedup_epoch: `mm-race-${round}`,
            }),
        ],
        // Daftar bo'g'inlari (outbox relay) ham parallel.
        ['relay', () => relay()],
      ];
      const results = await Promise.allSettled(ops.map(([, op]) => op()));
      const failures = results
        .map((result, index) => ({ name: ops[index][0], result }))
        .filter(
          (entry): entry is { name: string; result: PromiseRejectedResult } =>
            entry.result.status === 'rejected',
        )
        .map((entry) => {
          const reason = entry.result.reason as {
            getError?: () => Row;
            message?: string;
          };
          const payload = reason?.getError?.() ?? {};
          return {
            name: entry.name,
            status: payload.statusCode,
            code: payload.code as string | undefined,
            message: String(payload.message ?? reason?.message ?? ''),
          };
        });
      // Deadlock (40P01) yoki 500 yo'q — rad etilsa faqat biznes 400. Xato
      // chiqsa — `failures` (nom, kod, matn) to'liq ko'rinadi.
      expect(
        failures.filter(
          (failure) =>
            failure.status !== 400 || /deadlock/i.test(failure.message),
        ),
      ).toEqual([]);
      await relay();
      await assertInvariants();

      /**
       * CI 2026-12-24 (run 51523344404, «poyga #1»): parallel menejer →
       * market to'lovi (PR-C) relay orqali 7001 qatoriga rollbackdan OLDIN
       * tushishi mumkin (qaror va tranzaksiya orasida — STATE_CHANGED,
       * qarordan oldin — menejerga SUPERADMIN_ONLY). Bu to'g'ri rad: hech
       * narsa yozilmaydi, qator endi PR-C. Boshqa har qanday rad — xato.
       * Rad etilsa superadmin (D2) qaytaradi va tekshiruv shu kalit bilan
       * davom etadi.
       */
      let rollbackActor: Row = round % 2 ? MANAGER : SUPERADMIN;
      let rollbackKey = `rb-race-${round}`;
      const rollbackFailure = failures.find(
        (failure) => failure.name === 'rollback',
      );
      if (rollbackFailure) {
        expect(['STATE_CHANGED', 'SUPERADMIN_ONLY']).toContain(
          rollbackFailure.code,
        );
        expect(await orderStatus('7001')).toBe(Order_status.SOLD);
        expect((await saleRow('7001'))?.paid_by_branch).toBeGreaterThan(0);
        rollbackActor = SUPERADMIN;
        rollbackKey = `rb-race-${round}-retry`;
        await allowedRollback(rollbackActor, '7001', rollbackKey);
      }
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await saleRow('7001')).toBeUndefined();

      // Takroriy rollback (o'sha kalit) — ikkinchi marta yozilmaydi.
      const before = await snapshot();
      await expect(
        lifecycle.rollbackOrderToWaiting(
          rollbackActor as never,
          '7001',
          undefined,
          rollbackKey,
        ),
      ).rejects.toBeDefined();
      await relay();
      expect(await snapshot()).toEqual(before);
      await assertInvariants();
    },
    120_000,
  );

  it('⭐ ro`yxat (partiya, bitta so`rov) ≡ bitta buyurtma qarori ≡ endpoint — aralash holatlar, uch rol', async () => {
    // 7001 PENDING; 7002 COURIER_SETTLED; 7003 BRANCH_SETTLED (menejer sotuvi);
    // 7004 bekor, HQ'da; 7005 bekor, kuryerda; 7006 cancelled (sent).
    await addOrder('7003', {
      holder_type: 'BRANCH',
      holder_courier_id: null,
      courier_id: null,
      post_id: 9002,
    });
    await sell(MANAGER, '7003');
    await branchPaysHq(PRICE, 'bp-list');
    await addOrder('7001');
    await addOrder('7002');
    await sell(COURIER, '7002');
    await courierPays(COURIER_SHARE, 'cp-list');
    await sell(COURIER, '7001');
    for (const id of ['7004', '7005', '7006']) {
      await addOrder(id);
      await cancel(COURIER, id);
    }
    await orderDb.query(
      `UPDATE "${orderSchema}".orders SET holder_type = 'HQ', holder_courier_id = NULL,
         holder_branch_id = NULL, branch_id = $1 WHERE id = '7004'`,
      [BRANCH],
    );
    await orderDb.query(
      `UPDATE "${orderSchema}".orders SET status = 'cancelled (sent)', canceled_post_id = 9100
        WHERE id = '7006'`,
    );
    const ids = ['7001', '7002', '7003', '7004', '7005', '7006'];
    for (const actor of [MANAGER, SUPERADMIN, COURIER, NO_PERMISSION_MANAGER]) {
      const batch: Row = await lifecycle.rollbackEligibilityForIds(ids, actor);
      const byId = new Map(
        (batch.data.items as Row[]).map((item) => [item.order_id, item]),
      );
      for (const id of ids) {
        const single = await listDecision(actor, id);
        expect({ actor: actor.id, id, ...byId.get(id) }).toEqual({
          actor: actor.id,
          id,
          ...single,
        });
        // Endpoint bilan moslik: rad etilsa — AYNI kod va matn (hech narsa
        // yozilmaydi); ruxsat — endpoint ham ruxsat beradi (yozmasdan:
        // `listDecision` endpoint bilan bir xil yuklovchidan).
        if (!single.allowed) {
          const error = await rejection(actor, id, `rb-list-${actor.id}-${id}`);
          expect(error).toMatchObject({
            code: single.code,
            message: single.message,
          });
        }
      }
    }
    // Kutilgan qarorlar (menejer).
    const manager: Row = await lifecycle.rollbackEligibilityForIds(
      ids,
      MANAGER,
    );
    expect(
      Object.fromEntries(
        (manager.data.items as Row[]).map((item) => [
          item.order_id,
          item.allowed ? 'ok' : item.code,
        ]),
      ),
    ).toEqual({
      '7001': 'ok',
      '7002': 'ok',
      '7003': 'SUPERADMIN_ONLY',
      '7004': 'PARCEL_NOT_IN_BRANCH',
      '7005': 'ok',
      '7006': 'PARCEL_NOT_IN_BRANCH',
    });
  }, 120_000);

  it('D3: menejerda `can_sell_cancel` yo`q — 403 NO_PERMISSION (ro`yxat ham)', async () => {
    await addOrder('7001');
    await sell(COURIER, '7001');
    await deniedRollback(NO_PERMISSION_MANAGER, '7001', 'NO_PERMISSION', 403);
  }, 60_000);

  /**
   * Ega 2026-12-23 («Ha, tuzat»): «Tasdiq bilan» marketda kechiktirilgan
   * qo'shimcha xarajat (E) krediti BOSHQA buyurtma topshirig'ida ishlatilgan
   * bo'lsa ham buyurtma qaytariladi. Ishlatilgan zanjir qatori o'chadi, uning
   * o'rniga qoldiqqa qarz yoziladi: kuryer bo'g'ini — kuryerga −E, filial →
   * HQ bo'g'ini — filialga −E (`deferred-chain-rollback.ts`). Har qadamda
   * `assertInvariants` (kassa == daftar == «Kassa tarkibi» == branch_summary).
   */
  describe('Ega 2026-12-23 — ishlatilgan kechiktirilgan E zanjiri', () => {
    const E = 20000;
    const E_TEXT = soumText(E);
    const MARKET_OWNER = { id: MARKET_ID, roles: ['market'] };
    /** Bitta sotuv foydasi (tarif farqi): 220 000 − 205 000. */
    const PROFIT = COURIER_SHARE - MARKET_SHARE;
    const courierDebitNote =
      `Qarz ${E_TEXT}: qo'shimcha xarajat krediti oldingi topshirishda ` +
      "ishlatilgan — keyingi topshirishga qo'shiladi";
    let saved: Row;

    beforeEach(() => {
      // Haqiqiy kechiktirish qarori (market sukuti — «Tasdiq bilan»).
      saved = {
        // Saqlanadi va afterEach'da o'sha obyektga qaytariladi (chaqirilmaydi).
        // eslint-disable-next-line @typescript-eslint/unbound-method
        shouldDeferExtraCost: lifecycle.shouldDeferExtraCost,
        settlementService: lifecycle.settlementService,
        identityClient: lifecycle.identityClient,
      };
      delete lifecycle.shouldDeferExtraCost;
      Object.assign(lifecycle, {
        settlementService: settlement,
        identityClient: { send: jest.fn(() => of({ data: [] })) },
      });
    });
    afterEach(() => {
      Object.assign(lifecycle, saved);
    });

    const approve = async (orderId: string) => {
      const rows: Row[] = await orderDb.query(
        `SELECT id::text AS id FROM "${orderSchema}".order_extra_cost_approvals
          WHERE order_id = $1 AND mode = 'deferred' AND status = 'pending'`,
        [orderId],
      );
      expect(rows).toHaveLength(1);
      await lifecycle.approveExtraCostApproval(MARKET_OWNER, rows[0].id);
      await relay();
      await assertInvariants();
    };
    const approvalStatus = async (orderId: string) =>
      (
        await orderDb.query(
          `SELECT status FROM "${orderSchema}".order_extra_cost_approvals
            WHERE order_id = $1 ORDER BY id`,
          [orderId],
        )
      ).map((row: Row) => String(row.status));
    /** Buyurtmaning tirik hisob-kitob qatorlari: `tur:holat`. */
    const rowsOf = async (orderId: string) =>
      (
        await orderDb.query(
          `SELECT kind, status::text AS status
             FROM "${orderSchema}".order_settlement
            WHERE order_id = $1 AND is_deleted = false
            ORDER BY kind`,
          [orderId],
        )
      ).map((row: Row) => `${row.kind}:${row.status}`);

    /**
     * 7000 (E siz) va 7001 (E, kechiktirilgan) sotildi, market tasdiqladi;
     * kuryer 200 000 topshirdi — 7000 (220 000) sig'madi, 7001 ning zanjir
     * krediti (−E) tortildi. 7001 sotuv puli hali kuryerda (PENDING).
     */
    const chainUsedByCourier = async () => {
      await addOrder('7000');
      await addOrder('7001');
      await sell(COURIER, '7000');
      await sell(COURIER, '7001', { extraCost: E });
      expect(await approvalStatus('7001')).toEqual(['pending']);
      await approve('7001');
      await courierPays(COURIER_SHARE - E, 'cp-chain');
      expect(await rowsOf('7000')).toEqual(['sale:courier_settled']);
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
        'sale:pending',
      ]);
    };

    it('⭐ (a) kuryer: sotuv puli kuryerda, E krediti boshqa topshirishda ishlatilgan — kuryer o`zi qaytaradi, unga +E qarz; keyingi topshirishda ushlanadi', async () => {
      await chainUsedByCourier();
      // Menejer ham (o'z filiali, pul kuryerda) — ruxsat.
      expect(await listDecision(MANAGER, '7001')).toEqual({
        order_id: '7001',
        allowed: true,
        code: null,
        message: null,
      });
      const equityBefore = await equity();
      const res = await allowedRollback(COURIER, '7001', 'rb-a');
      expect(res.message).toContain(
        `kuryerga ${E_TEXT} qarz yozildi — keyingi topshirig'iga qo'shiladi`,
      );
      // Kuryer matnida market to'lovi tilga olinmaydi (ega 2026-11-27).
      expect(res.message).not.toMatch(/[Mm]arket/);
      expect(await approvalStatus('7001')).toEqual(['reversed']);
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await rowsOf('7001')).toEqual([]);
      // Kassa: 220 000 (7001) − 220 000 (sotuv qaytdi) + E (xarajat qaytdi).
      expect(await snapshot()).toEqual({
        main: 0,
        branch: COURIER_SHARE - E,
        courier: E,
        market: MARKET_SHARE,
        carries: { courier: -E, branch: 0, market: 0 },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
      expect(
        await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER),
      ).toEqual([
        EXTRA_COST_ROLLBACK_COMMENT.sold,
        `[ROLLBACK] EL-107001 · Sabab: Adashib bosildi · ${courierDebitNote}`,
      ]);

      // Qarz keyingi topshirishda ushlanadi: kuryer E ni topshiradi — 0.
      await courierPays(E, 'cp-a-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
      // Zanjirning qolgan qismi: filial → HQ → market (7000).
      await branchPaysHq(COURIER_SHARE, 'bp-a');
      await hqPaysMarket(MARKET_SHARE, 'mp-a');
      expect(await snapshot()).toEqual({
        main: PROFIT,
        branch: 0,
        courier: 0,
        market: 0,
        carries: { courier: 0, branch: 0, market: 0 },
      });
      // Qayta sotish odatdagidek (eski E yo'q); yangi so'rov — yangi kalit.
      await sell(COURIER, '7001', {}, 'sell-7001-again');
      expect(await rowsOf('7001')).toEqual(['sale:pending']);
    }, 60_000);

    it('⭐ (a′) bekor qilish + E: kredit boshqa topshirishda ishlatilgan — kuryer o`zi qaytaradi, +E qarz', async () => {
      await addOrder('7000');
      await addOrder('7001');
      await cancel(COURIER, '7001', { extraCost: E });
      await approve('7001');
      await sell(COURIER, '7000');
      await courierPays(COURIER_SHARE - E, 'cp-cancel');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
      ]);
      const res = await allowedRollback(COURIER, '7001', 'rb-cancel');
      expect(res.message).toContain(`kuryerga ${E_TEXT} qarz yozildi`);
      expect(await approvalStatus('7001')).toEqual(['reversed']);
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await rowsOf('7001')).toEqual([]);
      expect(await snapshot()).toEqual({
        main: 0,
        branch: COURIER_SHARE - E,
        courier: E,
        market: MARKET_SHARE,
        carries: { courier: -E, branch: 0, market: 0 },
      });
      await courierPays(E, 'cp-cancel-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
    }, 60_000);

    it('⭐ (b) superadmin: sotuv COURIER_SETTLED, E krediti alohida topshirishda ishlatilib filial → HQ ga ham o`tgan — kuryerga sotuv − E kredit, filialga −E qarz', async () => {
      await chainUsedByCourier();
      await courierPays(COURIER_SHARE, 'cp-b-sale');
      // Filial 200 000 berdi: 7000 (220 000) sig'madi — zanjirning filial
      // krediti (−E) tortildi; 7001 sotuvi filialda (COURIER_SETTLED).
      // Zanjirda market oyog'i 0 — kaskad uni darhol MARKET_SETTLED qiladi.
      await branchPaysHq(COURIER_SHARE - E, 'bp-b');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:market_settled',
        'extra_cost_market:branch_settled',
        'sale:courier_settled',
      ]);
      await deniedRollback(COURIER, '7001', 'COURIER_REMITTED');
      const equityBefore = await equity();
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-b');
      expect(res.message).toContain(
        `Kuryer filialga topshirgan ${signedRollbackMoney(COURIER_SHARE - E)}`,
      );
      expect(res.message).toContain(
        `Filialga ${E_TEXT} qarz yozildi — keyingi bosh ofis topshirig'iga qo'shiladi`,
      );
      expect(await rowsOf('7001')).toEqual([]);
      expect(await snapshot()).toEqual({
        main: COURIER_SHARE - E,
        branch: COURIER_SHARE,
        courier: -(COURIER_SHARE - E),
        market: MARKET_SHARE,
        carries: { courier: COURIER_SHARE - E, branch: -E, market: 0 },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
      expect(
        await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER),
      ).toEqual([
        EXTRA_COST_ROLLBACK_COMMENT.sold,
        `[ROLLBACK] EL-107001 · Sabab: Adashib bosildi · Kredit ${soumText(COURIER_SHARE - E)}: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi`,
      ]);
      // Filial qarzi keyingi bosh ofis topshirig'ida ushlanadi.
      await branchPaysHq(E, 'bp-b-debt');
      expect(await carry('branch_to_hq', BRANCH)).toBe(0);
      await hqPaysMarket(MARKET_SHARE, 'mp-b');
      expect(await snapshot()).toEqual({
        main: PROFIT,
        branch: COURIER_SHARE - E,
        courier: -(COURIER_SHARE - E),
        market: 0,
        carries: { courier: COURIER_SHARE - E, branch: 0, market: 0 },
      });
    }, 60_000);

    /** 7000 va 7001 to'liq topshirildi: kuryer → filial → HQ (BRANCH_SETTLED). */
    const chainAndSaleAtHq = async () => {
      await chainUsedByCourier();
      await courierPays(COURIER_SHARE, 'cp-c-sale');
      await branchPaysHq(2 * COURIER_SHARE - E, 'bp-c');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:market_settled',
        'extra_cost_market:branch_settled',
        'sale:branch_settled',
      ]);
    };

    it('⭐ (c) superadmin: sotuv BRANCH_SETTLED, E zanjiri HQ`ga o`tgan — kuryerga va filialga (sotuv − E) kredit; menejer/kuryer SUPERADMIN_ONLY', async () => {
      await chainAndSaleAtHq();
      for (const actor of [COURIER, MANAGER]) {
        await deniedRollback(actor, '7001', 'SUPERADMIN_ONLY');
      }
      const equityBefore = await equity();
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-c-bs');
      expect(res.message).toContain(
        `Filialga ${signedRollbackMoney(COURIER_SHARE - E)} keyingi bosh ofis topshirig'iga hisoblanadi`,
      );
      expect(await rowsOf('7001')).toEqual([]);
      expect(await snapshot()).toEqual({
        main: 2 * COURIER_SHARE - E,
        branch: 0,
        courier: -(COURIER_SHARE - E),
        market: MARKET_SHARE,
        carries: {
          courier: COURIER_SHARE - E,
          branch: COURIER_SHARE - E,
          market: 0,
        },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
    }, 60_000);

    it('⭐ (c′) superadmin: sotuv MARKET_SETTLED, E zanjiri va market qatori ham ishlatilgan — filial va HQ oyoqlari, market oldindan olgan', async () => {
      await chainAndSaleAtHq();
      // HQ marketga 7000 + 7001 − E ni to'ladi: market qatori (−E) ham tortildi.
      await hqPaysMarket(2 * MARKET_SHARE - E, 'mp-c');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:market_settled',
        'extra_cost_market:market_settled',
        'sale:market_settled',
      ]);
      const equityBefore = await equity();
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-c-ms');
      expect(res.message).toContain(
        `Filialga ${signedRollbackMoney(COURIER_SHARE - E)} keyingi bosh ofis topshirig'iga hisoblanadi`,
      );
      expect(res.message).toContain(
        `Market ${signedRollbackMoney(MARKET_SHARE)} oldindan olgan`,
      );
      // Ishlatilgan market qatori tarixda qoladi, +E teskari qatori ochiq.
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_market:market_settled',
        'extra_cost_reversal:branch_settled',
      ]);
      expect(await snapshot()).toEqual({
        main: 2 * COURIER_SHARE - E - (2 * MARKET_SHARE - E),
        branch: 0,
        courier: -(COURIER_SHARE - E),
        market: -(MARKET_SHARE - E),
        carries: {
          courier: COURIER_SHARE - E,
          branch: COURIER_SHARE - E,
          market: MARKET_SHARE,
        },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
      // HQ neti: −filial krediti + market oldindan olgani + ochiq +E = −foyda emas, 0.
      const s = await snapshot();
      expect(s.main - s.carries.branch + s.carries.market - E).toBe(PROFIT);
    }, 60_000);

    it('⭐ (d) qayta urinish: muvaffaqiyatli qaytarishdan keyin xuddi shu so`rov — 400, qarz ikki marta yozilmaydi', async () => {
      await chainUsedByCourier();
      await rollback(COURIER, '7001', 'rb-d-retry');
      const after = await snapshot();
      expect(after.carries.courier).toBe(-E);
      const error = await rejection(COURIER, '7001', 'rb-d-retry');
      expect(error).toMatchObject({ statusCode: 400 });
      await relay();
      expect(await snapshot()).toEqual(after);
      expect(await approvalStatus('7001')).toEqual(['reversed']);
    }, 60_000);

    it.each([
      [
        'kuryer topshirig`i zanjirni ishlatdi (PENDING → COURIER_SETTLED)',
        false,
      ],
      [
        'filial → HQ topshirig`i zanjirni o`tkazdi (COURIER_SETTLED → BRANCH_SETTLED)',
        true,
      ],
    ])(
      '⭐ (d) bir vaqtdagi FIFO: qaror va tranzaksiya orasida %s — 400 STATE_CHANGED, hech narsa yozilmaydi; qayta urinish o`tadi',
      async (_label, chainConsumedBefore) => {
        await addOrder('7000');
        await addOrder('7001');
        await sell(COURIER, '7000');
        await sell(COURIER, '7001', { extraCost: E });
        await approve('7001');
        if (chainConsumedBefore) {
          await courierPays(COURIER_SHARE - E, 'cp-d');
        }
        let between: Awaited<ReturnType<typeof snapshot>> | null = null;
        const error = await rollbackWithInterleave(
          COURIER,
          '7001',
          'rb-d-race',
          async () => {
            if (chainConsumedBefore) {
              await branchPaysHq(COURIER_SHARE - E, 'bp-d-race');
            } else {
              await courierPays(COURIER_SHARE - E, 'cp-d-race');
            }
            between = await snapshot();
          },
        );
        expect(error).toMatchObject({ statusCode: 400, code: 'STATE_CHANGED' });
        await relay();
        expect(await snapshot()).toEqual(between);
        expect(await approvalStatus('7001')).toEqual(['approved']);
        expect(await orderStatus('7001')).toBe(Order_status.SOLD);
        // Qayta urinish yangi holat bilan o'tadi.
        await allowedRollback(COURIER, '7001', 'rb-d-retry2');
        expect(await carry('courier_to_branch', COURIER_ID)).toBe(-E);
        expect(await carry('branch_to_hq', BRANCH)).toBe(
          chainConsumedBefore ? -E : 0,
        );
      },
      60_000,
    );

    it('kuryer boshqa filialga o`tkazilgan — qarzni yozib bo`lmaydi: hamma rolga CORRECTION_REQUIRED (kuryer/menejerga neytral matn), hech narsa o`zgarmaydi', async () => {
      await chainUsedByCourier();
      courierBranch.set(COURIER_ID, OTHER_BRANCH);
      // #1078 review: superadmin ham qaytara olmaydi — kuryer va menejerni
      // superadminga yo'naltirmaymiz (SUPERADMIN_ONLY emas).
      for (const actor of [COURIER, MANAGER]) {
        const error = await deniedRollback(
          actor,
          '7001',
          'CORRECTION_REQUIRED',
        );
        expect(error.message).toBe(
          "Bu buyurtmani avtomatik qaytarib bo'lmaydi — buxgalteriya tuzatishi kerak",
        );
      }
      const saError = await deniedRollback(
        SUPERADMIN,
        '7001',
        'CORRECTION_REQUIRED',
      );
      expect(saError.message).toMatch(/qo'shimcha xarajat qarzini/);
    }, 60_000);

    // ── #1078 review — yetishmagan holatlar ───────────────────────────────

    it('⭐ menejer haqiqatan qaytaradi (oddiy yo`l): sotuv puli kuryerda, zanjir ishlatilgan — kuryerga +E qarz, menejer matnida market yo`q', async () => {
      await chainUsedByCourier();
      const equityBefore = await equity();
      const res = await allowedRollback(MANAGER, '7001', 'rb-mgr-plain');
      expect(res.message).toContain(
        `kuryerga ${E_TEXT} qarz yozildi — keyingi topshirig'iga qo'shiladi`,
      );
      expect(res.message).not.toMatch(/[Mm]arket/);
      expect(await approvalStatus('7001')).toEqual(['reversed']);
      expect(await rowsOf('7001')).toEqual([]);
      expect(await snapshot()).toEqual({
        main: 0,
        branch: COURIER_SHARE - E,
        courier: E,
        market: MARKET_SHARE,
        carries: { courier: -E, branch: 0, market: 0 },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
      expect(
        await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER),
      ).toEqual([
        EXTRA_COST_ROLLBACK_COMMENT.sold,
        `[ROLLBACK] EL-107001 · Sabab: Adashib bosildi · ${courierDebitNote}`,
      ]);
      await courierPays(E, 'cp-mgr-plain-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
    }, 60_000);

    it('⭐ menejer D1: sotuv COURIER_SETTLED, zanjir kuryer bo`g`inida ishlatilgan — kuryerga (sotuv − E) kredit bitta yozuvda', async () => {
      await chainUsedByCourier();
      await courierPays(COURIER_SHARE, 'cp-d1-sale');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
        'sale:courier_settled',
      ]);
      await deniedRollback(COURIER, '7001', 'COURIER_REMITTED');
      const equityBefore = await equity();
      const res = await allowedRollback(MANAGER, '7001', 'rb-mgr-d1');
      expect(res.message).toContain(
        `Kuryer filialga topshirgan ${signedRollbackMoney(COURIER_SHARE - E)} uning keyingi topshirig'iga hisoblanadi`,
      );
      // Zanjir qarzi sotuv krediti bilan qo'shilgan — alohida qarz yo'q.
      expect(res.message).not.toContain('qarz yozildi');
      expect(res.message).not.toMatch(/[Mm]arket/);
      expect(await rowsOf('7001')).toEqual([]);
      expect(await snapshot()).toEqual({
        main: 0,
        branch: 2 * COURIER_SHARE - E,
        courier: -(COURIER_SHARE - E),
        market: MARKET_SHARE,
        carries: { courier: COURIER_SHARE - E, branch: 0, market: 0 },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
      expect(
        (
          await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER)
        ).at(-1),
      ).toContain(`Kredit ${soumText(COURIER_SHARE - E)}`);
    }, 60_000);

    it('⭐ HQ sotuvi (branch_id NULL): zanjir HQ kuryeri topshirig`ida ishlatilgan — kuryer qaytaradi, HQ qoldig`iga −E, filial qarzi yo`q', async () => {
      const hqOrder = {
        holder_branch_id: HQ,
        branch_id: HQ,
        home_branch_id: HQ,
      };
      const HQ_COURIER = { id: COURIER_ID, roles: ['courier'], branch_id: HQ };
      const hqCourierPays = async (amount: number, key: string) => {
        await finance.paymentsFromCourier({
          courier_id: COURIER_ID,
          amount,
          payment_method: PaymentMethod.CASH,
          created_by: SUPERADMIN.id,
          dedup_epoch: key,
        });
        await relay();
        await assertInvariants();
      };
      courierBranch.set(COURIER_ID, HQ);
      await addOrder('7000', hqOrder);
      await addOrder('7001', hqOrder);
      await sell(HQ_COURIER, '7000');
      await sell(HQ_COURIER, '7001', { extraCost: E });
      await approve('7001');
      await hqCourierPays(COURIER_SHARE - E, 'cp-hq-chain');
      const chainRow = await rowsOf('7001');
      expect(chainRow).toContain('sale:pending');
      expect(chainRow.find((r) => r.startsWith('extra_cost_chain:'))).not.toBe(
        'extra_cost_chain:pending',
      );
      const equityBefore = await equity();
      const res = await allowedRollback(HQ_COURIER, '7001', 'rb-hq-chain');
      expect(res.message).toContain(`kuryerga ${E_TEXT} qarz yozildi`);
      expect(res.message).not.toContain('Filialga');
      expect(await rowsOf('7001')).toEqual([]);
      const [hqCarry] = await orderDb.query(
        `SELECT amount::float8 AS amount, branch_id
           FROM "${orderSchema}".order_settlement_carry
          WHERE level = 'courier_to_branch' AND party_id = $1`,
        [COURIER_ID],
      );
      expect(hqCarry).toEqual({ amount: -E, branch_id: null });
      expect(await snapshot()).toEqual({
        main: COURIER_SHARE - E,
        branch: 0,
        courier: E,
        market: MARKET_SHARE,
        carries: { courier: -E, branch: 0, market: 0 },
      });
      expect(await equity()).toBe(equityBefore - PROFIT);
      await hqCourierPays(E, 'cp-hq-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      await hqPaysMarket(MARKET_SHARE, 'mp-hq-chain');
      expect(await snapshot()).toEqual({
        main: PROFIT,
        branch: 0,
        courier: 0,
        market: 0,
        carries: { courier: 0, branch: 0, market: 0 },
      });
    }, 60_000);

    /** Filial qo'lidagi, kuryersiz buyurtma (menejer sotadi / bekor qiladi). */
    const inBranch = {
      holder_type: 'BRANCH',
      holder_courier_id: null,
      courier_id: null,
      post_id: 9002,
    };

    it('⭐ filial to`lagan E (menejer sotuvi, start COURIER_SETTLED): zanjir filial → HQ topshirig`ida ishlatilgan — menejer qaytaradi, filialga −E qarz', async () => {
      await addOrder('7000', inBranch);
      await addOrder('7001', inBranch);
      await sell(MANAGER, '7000');
      await sell(MANAGER, '7001', { extraCost: E });
      await approve('7001');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
        'sale:courier_settled',
      ]);
      const row7000 = await saleRow('7000');
      await branchPaysHq(Number(row7000?.branch) - E, 'bp-branch-e');
      expect(await rowsOf('7000')).not.toContain('sale:courier_settled');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:market_settled',
        'extra_cost_market:branch_settled',
        'sale:courier_settled',
      ]);
      const row7001 = await saleRow('7001');
      const equityBefore = await equity();
      const res = await allowedRollback(MANAGER, '7001', 'rb-branch-e');
      expect(res.message).toContain(
        `Filialga ${E_TEXT} qarz yozildi — keyingi bosh ofis topshirig'iga qo'shiladi`,
      );
      expect(res.message).not.toContain('kuryerga');
      expect(await rowsOf('7001')).toEqual([]);
      expect(await carry('branch_to_hq', BRANCH)).toBe(-E);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(
        (await correctionComments('7001', BRANCH, Cashbox_type.BRANCH)).some(
          (comment) =>
            comment.includes(
              `Qarz ${E_TEXT}: qo'shimcha xarajat krediti bosh ofisga topshirishda ishlatilgan`,
            ),
        ),
      ).toBe(true);
      // Kapital: faqat 7001 sotuvining foydasi qaytadi (E neytral).
      expect(await equity()).toBe(
        equityBefore - (Number(row7001?.branch) - Number(row7001?.market)),
      );
      // Qarz filialning keyingi HQ to'lovida yopiladi.
      await branchPaysHq(E, 'bp-branch-e-debt');
      expect(await carry('branch_to_hq', BRANCH)).toBe(0);
    }, 60_000);

    it('⭐ menejer bekor qilgan + E, zanjir filial → HQ da ishlatilgan (BRANCH_SETTLED dan o`tgan) — menejer qaytaradi, filialga −E qarz', async () => {
      await addOrder('7000', inBranch);
      await addOrder('7001', inBranch);
      await cancel(MANAGER, '7001', { extraCost: E });
      await approve('7001');
      await sell(MANAGER, '7000');
      const row7000 = await saleRow('7000');
      await branchPaysHq(Number(row7000?.branch) - E, 'bp-cancel-e');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:market_settled',
        'extra_cost_market:branch_settled',
      ]);
      const res = await allowedRollback(MANAGER, '7001', 'rb-cancel-e');
      expect(res.message).toContain(
        `Filialga ${E_TEXT} qarz yozildi — keyingi bosh ofis topshirig'iga qo'shiladi`,
      );
      expect(await approvalStatus('7001')).toEqual(['reversed']);
      expect(await orderStatus('7001')).toBe(Order_status.WAITING);
      expect(await rowsOf('7001')).toEqual([]);
      expect(await carry('branch_to_hq', BRANCH)).toBe(-E);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      await branchPaysHq(E, 'bp-cancel-e-debt');
      expect(await carry('branch_to_hq', BRANCH)).toBe(0);
    }, 60_000);

    it('⭐ kuryerda shu filialda noldan farqli qoldiq bor (oldindan bergan kredit) — qarz unga qo`shiladi: +5 000 − E', async () => {
      const EXTRA = 5000;
      await addOrder('7000');
      await addOrder('7001');
      await sell(COURIER, '7000');
      await sell(COURIER, '7001', { extraCost: E });
      await approve('7001');
      // 7000 sig'madi — zanjir krediti tortildi; 5 000 ortiqcha → kredit.
      await courierPays(COURIER_SHARE - E + EXTRA, 'cp-extra');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
        'sale:pending',
      ]);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(EXTRA);
      const res = await allowedRollback(COURIER, '7001', 'rb-extra');
      expect(res.message).toContain(`kuryerga ${E_TEXT} qarz yozildi`);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(EXTRA - E);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(
        E - EXTRA,
      );
      await courierPays(E - EXTRA, 'cp-extra-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
    }, 60_000);

    it('⭐ manfiy kredit (sotuv kuryer ulushi < E): superadmin, sotuv COURIER_SETTLED — javobda «Kuryerga … qarz», kassa izohida «Qarz …» (ishora to`g`ri)', async () => {
      // Qo'shimcha xarajat limiti 20 000 (uy − markaz tarifi) — kuryer ulushi
      // undan kichik bo'lishi uchun narx 46 000 (market ulushi 1 000).
      const SMALL_PRICE = 46000;
      const SMALL_COURIER = SMALL_PRICE - COURIER_TARIFF; // 16 000
      const BIG_E = E;
      const NET = SMALL_COURIER - BIG_E; // −4 000
      await addOrder('7000');
      await addOrder('7001', { total_price: SMALL_PRICE });
      await sell(COURIER, '7000');
      await sell(COURIER, '7001', { extraCost: BIG_E });
      await approve('7001');
      await courierPays(COURIER_SHARE - BIG_E, 'cp-neg-chain');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
        'sale:pending',
      ]);
      await courierPays(SMALL_COURIER, 'cp-neg-sale');
      expect((await saleRow('7001'))?.status).toBe(
        SettlementStatus.COURIER_SETTLED,
      );
      // E > market ulushi — tasdiqda buyurtma PAID (net manfiy): kuryer va
      // menejer uchun avvalgi qoida (faqat superadmin).
      expect(await orderStatus('7001')).toBe(Order_status.PAID);
      await deniedRollback(MANAGER, '7001', 'SUPERADMIN_ONLY');
      const res = await allowedRollback(SUPERADMIN, '7001', 'rb-neg');
      expect(res.message).toContain(
        `Kuryerga ${soumText(-NET)} qarz yozildi — keyingi topshirig'iga qo'shiladi`,
      );
      expect(res.message).not.toContain('topshirgan -');
      expect(res.message).not.toContain('topshirgan');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(NET);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(-NET);
      expect(
        (
          await correctionComments('7001', COURIER_ID, Cashbox_type.FOR_COURIER)
        ).at(-1),
      ).toContain(`Qarz ${soumText(-NET)}: keyingi topshirishga qo'shiladi`);
      await courierPays(-NET, 'cp-neg-debt');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
    }, 60_000);

    it('⭐ qayta sotuvda yangi kechiktirilgan E, u ham ishlatilgan — ikkinchi qaytarish ham o`tadi (menejer D1), eski (reversed) so`rov qayta ishlanmaydi', async () => {
      await chainUsedByCourier();
      await allowedRollback(COURIER, '7001', 'rb-twice-1');
      await courierPays(E, 'cp-twice-debt-1');
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      await addOrder('7002');
      await sell(COURIER, '7002');
      await sell(COURIER, '7001', { extraCost: E }, 'sell-7001-again');
      expect(await approvalStatus('7001')).toEqual(['reversed', 'pending']);
      await approve('7001');
      // 7001 sotuv qatori qayta tiklangan (eski `createdAt`) — FIFO'da 7002
      // dan oldin: 200 000 + yangi zanjir krediti (−E) 7001 ni yopadi.
      await courierPays(COURIER_SHARE - E, 'cp-twice-chain-2');
      expect(await rowsOf('7001')).toEqual([
        'extra_cost_chain:courier_settled',
        'extra_cost_market:branch_settled',
        'sale:courier_settled',
      ]);
      expect(await rowsOf('7002')).toEqual(['sale:pending']);
      await deniedRollback(COURIER, '7001', 'COURIER_REMITTED');
      const equityBefore = await equity();
      const res = await allowedRollback(MANAGER, '7001', 'rb-twice-2');
      expect(res.message).toContain(
        `Kuryer filialga topshirgan ${signedRollbackMoney(COURIER_SHARE - E)} uning keyingi topshirig'iga hisoblanadi`,
      );
      expect(await approvalStatus('7001')).toEqual(['reversed', 'reversed']);
      expect(await rowsOf('7001')).toEqual([]);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(
        COURIER_SHARE - E,
      );
      // Kassa: Σ PENDING (7002) − kredit.
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(E);
      expect(await equity()).toBe(equityBefore - PROFIT);
      // Kredit 7002 ni yopadi: kuryer faqat E topshiradi.
      await courierPays(E, 'cp-twice-7002');
      expect(await rowsOf('7002')).toEqual(['sale:courier_settled']);
      expect(await carry('courier_to_branch', COURIER_ID)).toBe(0);
      expect(await balance(COURIER_ID, Cashbox_type.FOR_COURIER)).toBe(0);
    }, 60_000);
  });
});
