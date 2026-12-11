/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { randomUUID } from 'node:crypto';
import { of } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  Cashbox_type,
  IdempotencyKey,
  Operation_type,
  Order_status,
  OutboxEvent,
  OutboxService,
  PaymentMethod,
  Source_type,
} from '@app/common';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { Branch } from '../entities/branch.entity';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from '../entities/order-settlement-branch-market-carry.entity';
import { OrderExtraCostApproval } from '../entities/order-extra-cost-approval.entity';
import { OrderLifecycleService } from './order-lifecycle.service';
import { PROVIDER_RETURN_NOTIFICATION_TYPE } from './provider-sale-reversal';
import { OrderSettlementService } from '../settlement/order-settlement.service';
import { FinanceServiceService } from '../../../finance-service/src/finance-service.service';
import { Cashbox } from '../../../finance-service/src/entities/cashbox.entity';
import { CashboxHistory } from '../../../finance-service/src/entities/cashbox-history.entity';
import { FinancialBalanceHistory } from '../../../finance-service/src/entities/financial-balance-history.entity';
import { Shift } from '../../../finance-service/src/entities/shift.entity';
import { CashboxCard } from '../../../finance-service/src/entities/cashbox-card.entity';
import { CashboxCardMovement } from '../../../finance-service/src/entities/cashbox-card-movement.entity';

/**
 * Q-B (ega 2026-12-09: «Elchi zarar ko'rmaydigan yechim», «hamma kargoga») —
 * kargo SOTGAN posilkani keyin «qaytdi» / «bekor» desa. HAQIQIY Postgres:
 * order-service kargo sotuvi va teskari yozuvi (haqiqiy tranzaksiya, outbox),
 * finance-service kassalari (FOR_MARKET, MAIN), bosh ofis → market to'lovi va
 * settlement FIFO.
 *
 * Holatlar (koordinator talabi — har biri alohida):
 *  1. oddiy — sotuv teskari, market kassasi 0, qator o'chdi, foyda qaytdi,
 *     hamkorga `cancelled`; qayta sotuv yana yoziladi (dedup yutmaydi);
 *  2. sotuvchiga to'langan — sotuv teskari, market kassasi −M (sotuvchi
 *     qarzi), superadminga xabar;
 *  3. kargo pulni topshirgan — TO'XTATILDI: holat, kassa, qator o'zgarmaydi,
 *     superadminga xabar;
 *  4. qisman sotuv — TO'XTATILDI.
 * Har qadamdan keyin: kassa == o'z tarixi; market kassasi == Σ ochiq
 * `market_amount` − `hq_to_market` qoldig'i (daftar ↔ kassa).
 */
const uri = process.env.ORDER_ROLLBACK_RULES_PG_TEST_URI;
const describePg = uri ? describe : describe.skip;

type Row = Record<string, any>;

const HQ = '1';
const MARKET_ID = '501';
const OPERATOR_ID = '77';
const MARKET_TARIFF = 45000;
const PRICE = 300000;
/** Kargo sotuvida marketga: yig'iladigan naqd − market tarifi. */
const MARKET_SHARE = PRICE - MARKET_TARIFF;

describePg('Q-B — kargo «qaytdi» sotilgan posilkada (pg)', () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const orderSchema = `spec_qb_order_${suffix}`;
  const financeSchema = `spec_qb_fin_${suffix}`;
  let admin: DataSource;
  let orderDb: DataSource;
  let financeDb: DataSource;
  let lifecycle: OrderLifecycleService & Row;
  let settlement: OrderSettlementService;
  let finance: FinanceServiceService;
  let partnerSync: jest.Mock;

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
      extra: { max: 10 },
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
      extra: { max: 10 },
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
    };

    settlement = new OrderSettlementService(
      orderDb,
      orderDb.getRepository(OrderSettlement),
      {} as never,
      lookup as never,
    );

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
      // Market to'lovi buyurtma holatini o'zi yozmaydi (pastda qo'lda).
      { send: jest.fn(() => of({ statusCode: 200, data: {} })) } as never,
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

    partnerSync = jest.fn().mockResolvedValue(undefined);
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
      custody: {
        createTrackingEvent: jest.fn(),
        auditActor: jest.fn(() => ({})),
      },
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
      queueExternalStatusSync: partnerSync,
    });
    lifecycle = instance;
  }, 60_000);

  afterAll(async () => {
    if (orderDb?.isInitialized) await orderDb.destroy();
    if (financeDb?.isInitialized) await financeDb.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${orderSchema}" CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS "${financeSchema}" CASCADE`);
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
    partnerSync.mockClear();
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
  });

  /** Kargoga berilgan buyurtma (kuryersiz, HQ). */
  const addOrder = (id: string, over: Row = {}) => {
    const row: Row = {
      id,
      market_id: MARKET_ID,
      customer_id: 801,
      status: 'waiting',
      source: 'internal',
      total_price: PRICE,
      where_deliver: 'center',
      branch_id: HQ,
      operator_id: OPERATOR_ID,
      ...over,
    };
    const keys = Object.keys(row);
    return orderDb.query(
      `INSERT INTO "${orderSchema}".orders (${keys.map((k) => `"${k}"`).join(', ')})
       VALUES (${keys.map((_k, i) => `$${i + 1}`).join(', ')})`,
      keys.map((k) => row[k]),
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

  const sumOrder = async (sql: string, params: unknown[] = []) =>
    Number(
      (
        await orderDb.query(`SELECT COALESCE((${sql}), 0)::float8 AS s`, params)
      )[0].s,
    );

  const orderRow = async (id: string): Promise<Row> =>
    (
      await orderDb.query(
        `SELECT status, sold_at, to_be_paid::float8 AS to_be_paid,
                paid_amount::float8 AS paid_amount,
                sale_collectible_amount::float8 AS collectible
           FROM "${orderSchema}".orders WHERE id = $1`,
        [id],
      )
    )[0];

  const saleRow = async (id: string): Promise<Row | undefined> =>
    (
      await orderDb.query(
        `SELECT status::text AS status, branch_amount::float8 AS branch,
                market_amount::float8 AS market
           FROM "${orderSchema}".order_settlement
          WHERE order_id = $1 AND is_deleted = false AND kind = 'sale'`,
        [id],
      )
    )[0];

  /** order-service outbox'idagi (relay tegmaydigan) hodisalar. */
  const outboxOf = async (pattern: string): Promise<Row[]> =>
    (
      await orderDb.query(
        `SELECT payload FROM "${orderSchema}".outbox_events
          WHERE pattern = $1 ORDER BY id`,
        [pattern],
      )
    ).map((row: Row) => row.payload as Row);

  const assertInvariants = async () => {
    // Kassa == o'z tarixi.
    const drift: Row[] = await financeDb.query(
      `SELECT cb.user_id, cb.balance::float8 AS balance,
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
    // Market: kassa == Σ ochiq market_amount − hq_to_market qoldig'i
    // (musbat qoldiq — HQ marketga oldindan bergan).
    const marketOpen = await sumOrder(
      `SELECT SUM(market_amount) FROM "${orderSchema}".order_settlement
        WHERE is_deleted = false AND status <> 'market_settled' AND market_id = $1`,
      [MARKET_ID],
    );
    const marketCarry = await sumOrder(
      `SELECT SUM(amount) FROM "${orderSchema}".order_settlement_carry
        WHERE level = 'hq_to_market' AND party_id = $1`,
      [MARKET_ID],
    );
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(
      marketOpen - marketCarry,
      2,
    );
  };

  const providerMark = async (
    id: string,
    action: 'sell' | 'cancel' | 'return',
    extra: Row = {},
  ) => {
    const res = (await lifecycle.markByProvider({
      order_id: id,
      action,
      provider_slug: 'fcargo-ldg',
      external_ref: `LDG-${id}`,
      ...extra,
    })) as { data: Row };
    await relay();
    await assertInvariants();
    return res.data;
  };

  const sellByProvider = async (id: string) => {
    const data = await providerMark(id, 'sell');
    expect(data.status).toBe(Order_status.SOLD);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(
      MARKET_SHARE,
      2,
    );
    expect(await saleRow(id)).toEqual({
      status: 'pending',
      branch: PRICE,
      market: MARKET_SHARE,
    });
  };

  /** HQ sotuvchiga to'laydi (MAIN → market) va buyurtma PAID bo'ladi. */
  const hqPaysSeller = async (id: string, amount: number) => {
    await finance.updateBalance({
      user_id: '0',
      cashbox_type: Cashbox_type.MAIN,
      amount: 1_000_000,
      operation_type: Operation_type.INCOME,
      source_type: Source_type.CORRECTION,
      payment_method: PaymentMethod.CASH,
      comment: 'test: HQ naqdi',
      dedup_epoch: `seed-main-${id}`,
    });
    await finance.paymentsToMarket({
      market_id: MARKET_ID,
      amount,
      payment_method: PaymentMethod.CASH,
      created_by: '1',
      dedup_epoch: `pay-${id}`,
    });
    await relay();
    // finance `applyPaymentToOrders` order-service'da shuni yozadi.
    await orderDb.query(
      `UPDATE "${orderSchema}".orders
          SET status = $2, paid_amount = to_be_paid WHERE id = $1`,
      [id, Order_status.PAID],
    );
    await assertInvariants();
  };

  const profitEntries = async () =>
    (await outboxOf('finance.financial_balance.record')).map((p) => ({
      amount: Number(p.amount),
      source_type: p.source_type,
    }));

  const providerReturnNotices = async () =>
    (await outboxOf('notification.dispatch')).filter(
      (p) => p.type === PROVIDER_RETURN_NOTIFICATION_TYPE,
    );

  it('1) oddiy: kargo sotdi → «qaytdi» — sotuv to‘liq teskari, hamkorga `cancelled`, qayta sotuv yoziladi', async () => {
    await addOrder('9101');
    await sellByProvider('9101');

    const data = await providerMark('9101', 'cancel');
    expect(data).toMatchObject({
      status: Order_status.CANCELLED,
      sale_reversed: true,
      seller_debt: 0,
    });
    // Kassa: market sotuv oyog'i aynan qaytdi.
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(0, 2);
    // Daftar: sotuv qatori yo'q.
    expect(await saleRow('9101')).toBeUndefined();
    // Buyurtma: sotuv snapshoti tozalandi.
    expect(await orderRow('9101')).toEqual({
      status: Order_status.CANCELLED,
      sold_at: null,
      to_be_paid: 0,
      paid_amount: 0,
      collectible: null,
    });
    // Foyda: +tarif sotuvda, −tarif teskarida; operator ulushi olib tashlandi.
    expect(await profitEntries()).toEqual([
      { amount: MARKET_TARIFF, source_type: 'sell_profit' },
      { amount: -MARKET_TARIFF, source_type: 'correction' },
    ]);
    expect(await outboxOf('finance.operator.earning.remove')).toEqual([
      expect.objectContaining({ order_id: '9101' }),
    ]);
    // Hamkorga: sold → cancelled.
    expect(partnerSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: '9101', status: Order_status.CANCELLED }),
      'canceled',
      Order_status.SOLD,
      Order_status.CANCELLED,
    );
    // Sotuvchi qarzdor emas — superadminga xabar yo'q.
    expect(await providerReturnNotices()).toEqual([]);

    // Takroriy «qaytdi» — idempotent, hech narsa yozilmaydi.
    const again = await providerMark('9101', 'cancel');
    expect(again.skipped).toBe(true);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(0, 2);

    // Qayta yuborildi va yana sotildi — kirim yangi sotuv tokeni bilan
    // yoziladi (eski `provider-sell:<id>` dedup uni yutmaydi).
    await orderDb.query(
      `UPDATE "${orderSchema}".orders SET status = 'waiting' WHERE id = $1`,
      ['9101'],
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sellByProvider('9101');
  });

  it('1b) oddiy: kargo «return» (CLOSED xaritasi) — sotuv teskari, holat `closed`', async () => {
    await addOrder('9105');
    await sellByProvider('9105');
    const data = await providerMark('9105', 'return');
    expect(data).toMatchObject({
      status: Order_status.CLOSED,
      sale_reversed: true,
    });
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(0, 2);
    expect(await saleRow('9105')).toBeUndefined();
    expect(await profitEntries()).toEqual([
      { amount: MARKET_TARIFF, source_type: 'sell_profit' },
      { amount: -MARKET_TARIFF, source_type: 'correction' },
    ]);
    expect(partnerSync).toHaveBeenCalledWith(
      expect.anything(),
      'canceled',
      Order_status.SOLD,
      Order_status.CLOSED,
    );
  });

  it('2) sotuvchiga to‘langan: sotuv teskari — market kassasi −M (sotuvchi qarzi), superadminga xabar', async () => {
    await addOrder('9102');
    await sellByProvider('9102');
    await hqPaysSeller('9102', MARKET_SHARE);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(0, 2);
    const mainAfterPay = await balance('0', Cashbox_type.MAIN);

    const data = await providerMark('9102', 'cancel');
    expect(data).toMatchObject({
      status: Order_status.CANCELLED,
      sale_reversed: true,
      seller_debt: MARKET_SHARE,
    });
    // Sotuvchi Elchi'ga qarz: keyingi to'lovidan ayiriladi.
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(
      -MARKET_SHARE,
      2,
    );
    // HQ naqdiga teskari yozuv tegmaydi (pul qayta chiqmaydi).
    expect(await balance('0', Cashbox_type.MAIN)).toBeCloseTo(mainAfterPay, 2);
    expect(await saleRow('9102')).toBeUndefined();
    expect(await orderRow('9102')).toMatchObject({
      status: Order_status.CANCELLED,
      paid_amount: 0,
      to_be_paid: 0,
    });
    const notices = await providerReturnNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      roles: ['superadmin'],
      group_key: 'order:9102:provider_return',
      title: "EL-109102: kargo qaytardi — sotuvchi qarzdor bo'ldi",
      data: {
        order_id: '9102',
        outcome: 'reversed_seller_debt',
        seller_debt: MARKET_SHARE,
      },
    });
    expect(partnerSync).toHaveBeenCalledWith(
      expect.anything(),
      'canceled',
      Order_status.PAID,
      Order_status.CANCELLED,
    );
  });

  it('3) kargo pulni topshirgan: TO‘XTATILDI — holat, kassa, qator o‘zgarmaydi; superadminga xabar', async () => {
    await addOrder('9103');
    await sellByProvider('9103');
    // Remittance: qator HQ'ga o'tdi (integration `provider_settled`).
    await settlement.markProviderSettledToHq({ order_ids: ['9103'] });
    const before = await orderRow('9103');

    for (const extra of [{}, { receivable_settled: true }]) {
      const data = await providerMark('9103', 'cancel', extra);
      expect(data).toMatchObject({
        status: Order_status.SOLD,
        refused: true,
        reason: 'provider_remitted',
      });
    }
    expect(await orderRow('9103')).toEqual(before);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(
      MARKET_SHARE,
      2,
    );
    expect((await saleRow('9103'))?.status).toBe('branch_settled');
    expect(await profitEntries()).toEqual([
      { amount: MARKET_TARIFF, source_type: 'sell_profit' },
    ]);
    expect(partnerSync).toHaveBeenCalledTimes(1); // faqat sotuv webhooki
    const notices = await providerReturnNotices();
    // Takroriy webhook — bitta guruh kaliti (inbox bitta qator).
    expect(notices.map((n) => n.group_key)).toEqual([
      'order:9103:provider_return',
      'order:9103:provider_return',
    ]);
    expect(notices[0]).toMatchObject({
      roles: ['superadmin'],
      title: 'EL-109103: kargo qaytardi — sotuv bekor qilinmadi',
      data: { outcome: 'blocked', block_reason: 'provider_remitted' },
    });
    expect(String(notices[0].body)).toContain(
      "Kargo bu posilka pulini Elchi'ga allaqachon topshirgan",
    );
    // Staging 2026-12-10: qarz yopilgan — «kargo qarzi ochiq» demaydi.
    expect(String(notices[0].body)).toContain(
      "kargo qarzi yopilgan — pul Elchi'da. Ko'rib chiqing.",
    );
    expect(String(notices[0].body)).not.toContain('kargo qarzi ochiq');
  });

  it('4) qisman sotuv: TO‘XTATILDI — hech narsa o‘zgarmaydi', async () => {
    await addOrder('9104');
    await sellByProvider('9104');
    // Qisman sotuvdan qolgan bola buyurtma.
    await addOrder('9199', {
      parent_order_id: '9104',
      status: 'cancelled',
      total_price: 50000,
    });
    const before = await orderRow('9104');

    const data = await providerMark('9104', 'cancel');
    expect(data).toMatchObject({
      status: Order_status.SOLD,
      refused: true,
      reason: 'partial_sale',
    });
    expect(await orderRow('9104')).toEqual(before);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(
      MARKET_SHARE,
      2,
    );
    expect((await saleRow('9104'))?.status).toBe('pending');
    const notices = await providerReturnNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].data).toMatchObject({
      outcome: 'blocked',
      block_reason: 'partial_sale',
    });
  });

  it('5) ko‘rib chiqish (2): parallel ikki «yetkazildi» — marketga BIR marta, bitta sotuv qatori', async () => {
    await addOrder('9106');
    const mark = () =>
      lifecycle.markByProvider({
        order_id: '9106',
        action: 'sell',
        provider_slug: 'fcargo-ldg',
        external_ref: 'LDG-9106',
      }) as Promise<{ data: Row }>;
    const results = await Promise.all([mark(), mark()]);
    await relay();
    await assertInvariants();

    expect(results.map((r) => r.data.status)).toEqual([
      Order_status.SOLD,
      Order_status.SOLD,
    ]);
    expect(results.filter((r) => r.data.skipped === true)).toHaveLength(1);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(
      MARKET_SHARE,
      2,
    );
    expect(
      await sumOrder(
        `SELECT COUNT(*) FROM "${orderSchema}".order_settlement
          WHERE order_id = $1 AND is_deleted = false`,
        ['9106'],
      ),
    ).toBe(1);
    expect(await profitEntries()).toEqual([
      { amount: MARKET_TARIFF, source_type: 'sell_profit' },
    ]);
  });

  it('6) ko‘rib chiqish (3): «qaytdi» dan keyin kechikkan «yetkazildi» — QAYTA SOTILMAYDI, superadminga xabar', async () => {
    await addOrder('9107');
    await sellByProvider('9107');
    await providerMark('9107', 'cancel');
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(0, 2);
    partnerSync.mockClear();

    const late = await providerMark('9107', 'sell');
    expect(late).toMatchObject({
      status: Order_status.CANCELLED,
      refused: true,
      reason: 'order_cancelled',
    });
    expect((await orderRow('9107')).status).toBe(Order_status.CANCELLED);
    expect(await balance(MARKET_ID, Cashbox_type.FOR_MARKET)).toBeCloseTo(0, 2);
    expect(await saleRow('9107')).toBeUndefined();
    expect(partnerSync).not.toHaveBeenCalled(); // hamkorga yana `sold` yo'q
    const notices = await providerReturnNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      title: 'EL-109107: kargo «yetkazildi» dedi — buyurtma bekor qilingan',
      data: { outcome: 'sell_refused', block_reason: 'order_cancelled' },
    });
  });
});
