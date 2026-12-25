/**
 * Ega 2026-12-26 (EL-110850) — sotilgan / to'langan buyurtma «Bekor
 * qilindi»ga qaytarilganda «Posilka hozir qayerda?» (`parcel_place`).
 *
 * Prod hodisasi: superadmin «To'langan → Bekor» qaytardi, rollback egalikni
 * (holder) o'zgartirmadi — buyurtma sotgan filialda qoldi, posilka esa
 * Bosh ofisda edi. HQ «Marketga topshirish» ro'yxati (`findCancelledOrdersByMarket`:
 * `status = cancelled`, `holder_type = HQ`, `canceled_post_id IS NULL`) uni
 * ko'rmadi — registrator «Tezkor qabul» qilguncha.
 *
 * Bu yerda `updateFull` HAQIQIY (holder qayta hisobi, custody, tarix, finance
 * outbox) — `y2rarzlt-rollback-to-cancelled.spec.ts` bilan bir xil qurilma.
 */
import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import {
  Cashbox_type,
  ORDER_ROLLBACK_PARCEL_HQ_NOTE,
  Order_status,
  SettlementStatus,
  Where_deliver,
} from '@app/common';
import {
  OrderLifecycleService,
  ROLLBACK_PARCEL_HQ_TRACKING_ACTION,
} from './order-lifecycle.service';
import { Order, OrderHolderType } from '../entities/order.entity';
import { OrderExtraCostApproval } from '../entities/order-extra-cost-approval.entity';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { extraCostApprovalTable } from '../testing/extra-cost-kit-spec';
import { resolveCancelReturnStage } from '../cancel-return/cancel-return';

type Row = Record<string, unknown>;
type Enqueued = { target: string; cmd: string; payload: Row };
type Svc = OrderLifecycleService & Record<string, any>;

const HQ_ID = '1';
const SUPERADMIN = { id: '1', roles: ['superadmin'] };
const MANAGER = { id: '208', roles: ['manager'], branch_id: '14' };
const COURIER = { id: '289', roles: ['courier'], branch_id: '14' };

/**
 * Filial 14 menejeri sotgan, posilka filialda (EL-110850 shakli): holder
 * BRANCH 14, kuryer yo'q. 165 000 − tarif 30 000 = market 135 000.
 */
const BRANCH_SOLD: Row = {
  id: '10850',
  status: Order_status.PAID,
  post_id: '9001',
  market_id: '501',
  customer_id: '801',
  operator_id: null,
  total_price: 165000,
  paid_online_amount: 0,
  sale_collectible_amount: 165000,
  paid_amount: 135000,
  to_be_paid: 0,
  where_deliver: Where_deliver.CENTER,
  market_tariff: 30000,
  courier_tariff: 25000,
  courier_share: 25000,
  branch_share: 0,
  branch_cashbox_amount: 0,
  extra_cost: 0,
  branch_id: '14',
  holder_type: OrderHolderType.BRANCH,
  holder_branch_id: '14',
  holder_courier_id: null,
  courier_id: null,
  canceled_post_id: null,
  sold_at: '1759300000000',
  comment: null,
};

/** Kuryer 289 sotgan, posilka (va pul) kuryerda. */
const COURIER_SOLD: Row = {
  ...BRANCH_SOLD,
  id: '62',
  status: Order_status.SOLD,
  paid_amount: 0,
  to_be_paid: 135000,
  holder_type: OrderHolderType.COURIER,
  holder_branch_id: '14',
  holder_courier_id: '289',
  courier_id: '289',
};

const settlementOf = (order: Row): Row => ({
  order_id: order.id,
  status: SettlementStatus.PENDING,
  courier_id: order.courier_id ?? null,
  branch_id: '14',
  market_id: '501',
  courier_amount: order.courier_id ? 140000 : 0,
  branch_amount: 140000,
  market_amount: 135000,
  isDeleted: false,
});

function makeService(base: Row, orderOver: Row = {}) {
  const order: Row = { ...base, ...orderOver };
  const settlement = settlementOf(order);
  const legs: Row[] = [];
  const enqueued: Enqueued[] = [];
  const saved: Row[] = [];
  const tracking: Row[] = [];
  const custody: Row[] = [];
  const approvals = extraCostApprovalTable([]);
  const resetSettlement = jest.fn().mockResolvedValue(undefined);
  const activityLog = jest.fn().mockResolvedValue(undefined);

  const orderRepo = {
    findOne: jest.fn(() => Promise.resolve({ ...order })),
    save: jest.fn((row: Row) => {
      saved.push({ ...row });
      return Promise.resolve(row);
    }),
  };
  const manager = {
    getRepository: jest.fn((entity: unknown) =>
      entity === OrderExtraCostApproval
        ? approvals
        : entity === Order
          ? orderRepo
          : entity === OrderSettlement
            ? { findOne: jest.fn().mockResolvedValue(settlement) }
            : {},
    ),
  };
  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager,
  };

  const s = Object.create(OrderLifecycleService.prototype) as Svc;
  Object.assign(s, {
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
    orderSettlementRepo: {
      findOne: jest.fn().mockResolvedValue(settlement),
    },
    logisticsClient: {
      send: jest.fn(() =>
        of({ data: { id: '9001', courier_id: order.courier_id ?? null } }),
      ),
    },
    outbox: {
      enqueue: jest.fn((target: string, cmd: string, payload: Row) => {
        enqueued.push({ target, cmd, payload });
        return Promise.resolve();
      }),
    },
    activityLog: { log: activityLog },
    custody: {
      auditActor: jest.fn(() => ({})),
      toTrackingRole: jest.fn(() => 'superadmin'),
      createTrackingEvent: jest.fn((row: Row) => {
        tracking.push(row);
        return Promise.resolve();
      }),
      createCustodyEvent: jest.fn((row: Row) => {
        custody.push(row);
        return Promise.resolve();
      }),
    },
    lookup: {
      getMarketsByIds: jest
        .fn()
        .mockResolvedValue([
          { id: '501', tariff_center: 30000, tariff_home: 45000 },
        ]),
      getCouriersByIds: jest.fn((ids: string[]) =>
        Promise.resolve(
          ids.map((id) => ({ id, tariff_center: 25000, tariff_home: 35000 })),
        ),
      ),
      getUserById: jest.fn().mockResolvedValue(null),
      // Menejer huquqi (D3) va moliyaviy aktor (kuryersiz sotuv).
      getUserByIdStrict: jest.fn().mockResolvedValue({
        id: '208',
        can_sell_cancel: true,
        tariff_center: 0,
        tariff_home: 0,
      }),
      getBranchAssignmentByUserStrict: jest
        .fn()
        .mockResolvedValue({ branch_id: '14' }),
      getCashboxByUserStrict(
        this: { getCashboxByUser: (...a: unknown[]) => unknown },
        ...args: unknown[]
      ) {
        return this.getCashboxByUser(...args);
      },
      getCashboxByUser: jest.fn((userId: string, type: Cashbox_type) =>
        Promise.resolve({ id: `${type}-${userId}`, balance: 0 }),
      ),
      ensureBranchCashbox: jest.fn().mockResolvedValue(undefined),
      resolveSettlementBranchId: jest.fn().mockResolvedValue(null),
      getHqBranchId: jest.fn().mockResolvedValue(HQ_ID),
    },
    findById: jest.fn(() => Promise.resolve({ ...order })),
    updateCashboxBalance: jest.fn((leg: Row) => {
      legs.push(leg);
      return Promise.resolve();
    }),
    resetSettlementOnRollback: resetSettlement,
    mergePartialChildrenBack: jest.fn().mockResolvedValue(0),
    syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
    queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
    // Tarix nomlari (tizim nomidan) — RPC o'rniga.
    resolveBranchTrackingLabel: jest.fn((branchId?: string | null) =>
      Promise.resolve(
        branchId ? `Qoraqalpog'iston (QQ, ID: ${branchId})` : null,
      ),
    ),
    resolveUserTrackingName: jest.fn((userId?: string | null) =>
      Promise.resolve(userId ? 'Test Kuryer' : null),
    ),
  });

  return {
    s,
    legs,
    enqueued,
    saved,
    tracking,
    custody,
    queryRunner,
    resetSettlement,
    activityLog,
  };
}

/** Pul izi: kassa oyoqlari + finance/settlement outbox hodisalari. */
const moneyTrail = (h: ReturnType<typeof makeService>) => ({
  legs: h.legs.map((leg) => ({
    user_id: leg.user_id,
    cashbox_type: leg.cashbox_type,
    amount: leg.amount,
    operation_type: leg.operation_type,
    source_type: leg.source_type,
  })),
  finance: h.enqueued
    .filter((e) => e.target === 'FINANCE')
    .map((e) => ({ cmd: e.cmd, payload: e.payload })),
  resetSettlement: h.resetSettlement.mock.calls.map((call: unknown[]) =>
    call.slice(1),
  ),
});

/**
 * HQ «Marketga topshirish» ro'yxatining sharti — `findCancelledOrdersByMarket`
 * (`status: CANCELLED`, `canceled_post_unassigned: true`) + gateway'ning HQ
 * xodimi uchun `holder_type: HQ` (order-service.service.ts).
 */
const inHqMarketHandoverList = (row: Row) =>
  row.status === Order_status.CANCELLED &&
  row.holder_type === OrderHolderType.HQ &&
  (row.canceled_post_id === null || row.canceled_post_id === undefined);

const rollback = (
  h: ReturnType<typeof makeService>,
  requester: { id: string; roles: string[]; branch_id?: string },
  dto: Row,
  id = '10850',
) =>
  h.s.rollbackOrderToWaiting(requester, id, {
    target_status: 'cancelled',
    reason: 'mistake',
    ...dto,
  } as never);

describe('Rollback «Bekor qilindi» — posilka joyi (parcel_place)', () => {
  it('⭐ superadmin + `hq`: egalik shu tranzaksiyada HQ, custody va tarix yoziladi, buyurtma HQ marketga topshirish ro`yxatiga tushadi', async () => {
    const h = makeService(BRANCH_SOLD);

    const res = await rollback(h, SUPERADMIN, { parcel_place: 'hq' });

    expect(res).toMatchObject({
      statusCode: 200,
      data: { parcel_place: 'hq' },
    });
    expect(String((res as { message?: string }).message)).toContain(
      'Posilka Bosh ofisda deb belgilandi',
    );
    expect(h.queryRunner.commitTransaction).toHaveBeenCalled();
    expect(h.queryRunner.rollbackTransaction).not.toHaveBeenCalled();

    // Bitta yozuv: holat VA egalik birga (oraliq «Bekor · filialda» yo'q).
    expect(h.saved).toHaveLength(1);
    const after = h.saved[0];
    expect(after).toMatchObject({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
      branch_id: HQ_ID,
      courier_id: null,
      assigned_at: null,
      holder_type: OrderHolderType.HQ,
      holder_branch_id: null,
      holder_courier_id: null,
      last_handover_by: '1',
    });
    expect(after.last_handover_at).toBeInstanceOf(Date);
    expect(inHqMarketHandoverList(after)).toBe(true);
    // «Bekor · Bosh ofisda» bosqichi (ro'yxat va «Hozir kimda»).
    expect(resolveCancelReturnStage(after)).toBe('hq');

    // Custody: filial 14 → HQ, izoh bilan.
    expect(h.custody).toEqual([
      expect.objectContaining({
        order_id: '10850',
        from_holder_type: OrderHolderType.BRANCH,
        to_holder_type: OrderHolderType.HQ,
        from_branch_id: '14',
        to_branch_id: null,
        from_courier_id: null,
        to_courier_id: null,
        changed_by: '1',
        note: ORDER_ROLLBACK_PARCEL_HQ_NOTE,
      }),
    ]);

    // Tarix: holat qatori + «posilka Bosh ofisda» qatori.
    expect(h.tracking).toEqual([
      expect.objectContaining({
        from_status: Order_status.PAID,
        to_status: Order_status.CANCELLED,
      }),
      expect.objectContaining({
        from_status: Order_status.CANCELLED,
        to_status: Order_status.CANCELLED,
        action: ROLLBACK_PARCEL_HQ_TRACKING_ACTION,
        description:
          "Qaytarishda posilka Bosh ofisda deb belgilandi (oldin Qoraqalpog'iston (QQ, ID: 14) filialida edi)",
        old_value: {
          holder_type: OrderHolderType.BRANCH,
          holder_branch_id: '14',
          holder_courier_id: null,
        },
        new_value: {
          holder_type: OrderHolderType.HQ,
          holder_branch_id: null,
          holder_courier_id: null,
        },
        metadata: expect.objectContaining({
          source_type: OrderHolderType.BRANCH,
          source_branch_id: '14',
          via: 'rollback',
        }),
      }),
    ]);

    // Jurnal: tanlov yozildi.
    expect(h.activityLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'order.rollback',
        metadata: expect.objectContaining({
          rollback_target: 'cancelled',
          parcel_place: 'hq',
        }),
      }),
    );
  });

  it('⭐ pul o`zgarmaydi: `hq` va `current` kassa oyoqlari, finance hodisalari va settlement tozalashi AYNAN bir xil', async () => {
    for (const base of [BRANCH_SOLD, COURIER_SOLD]) {
      const toHq = makeService(base);
      const stay = makeService(base);
      const id = String(base.id);

      await rollback(toHq, SUPERADMIN, { parcel_place: 'hq' }, id);
      await rollback(stay, SUPERADMIN, { parcel_place: 'current' }, id);

      const hqTrail = moneyTrail(toHq);
      expect(hqTrail).toEqual(moneyTrail(stay));
      // Sotuv foydasi (30 000 − 25 000) qaytdi — ikkalasida ham bir marta.
      expect(
        hqTrail.finance.filter(
          (e) =>
            e.cmd === 'finance.financial_balance.record' &&
            String(e.payload.comment).includes('sell profit rollback'),
        ),
      ).toHaveLength(1);
    }
  });

  it('kuryerdagi posilka `hq` bilan: kuryer bo`shaydi, tarixda kuryer ismi', async () => {
    const h = makeService(COURIER_SOLD);

    await rollback(h, SUPERADMIN, { parcel_place: 'hq' }, '62');

    expect(h.saved[0]).toMatchObject({
      holder_type: OrderHolderType.HQ,
      holder_courier_id: null,
      courier_id: null,
      branch_id: HQ_ID,
    });
    expect(inHqMarketHandoverList(h.saved[0])).toBe(true);
    expect(h.custody).toEqual([
      expect.objectContaining({
        from_holder_type: OrderHolderType.COURIER,
        from_courier_id: '289',
        to_holder_type: OrderHolderType.HQ,
        note: ORDER_ROLLBACK_PARCEL_HQ_NOTE,
      }),
    ]);
    expect(h.tracking[1]).toMatchObject({
      action: ROLLBACK_PARCEL_HQ_TRACKING_ACTION,
      description:
        'Qaytarishda posilka Bosh ofisda deb belgilandi (oldin kuryer Test Kuryerda edi)',
      metadata: expect.objectContaining({
        source_type: 'COURIER',
        source_courier_id: '289',
      }),
    });
  });

  it.each([
    ['`current`', { parcel_place: 'current' }],
    ['berilmagan (eski mijoz, bot)', {}],
    ['katta harf `CURRENT`', { parcel_place: 'CURRENT' }],
  ])(
    '%s — hozirgidek: egalik o`zgarmaydi, custody va qo`shimcha tarix yo`q',
    async (_label, dto) => {
      const h = makeService(BRANCH_SOLD);

      const res = await rollback(h, SUPERADMIN, dto);

      expect(res).toMatchObject({
        statusCode: 200,
        data: { parcel_place: 'current' },
        message: 'Order CANCELLED holatiga qaytarildi',
      });
      expect(h.saved[0]).toMatchObject({
        status: Order_status.CANCELLED,
        branch_id: '14',
        holder_type: OrderHolderType.BRANCH,
        holder_branch_id: '14',
      });
      expect(h.custody).toEqual([]);
      expect(h.tracking).toHaveLength(1);
      expect(resolveCancelReturnStage(h.saved[0])).toBe('branch');
      // Filialdagi bekor HQ ro'yxatiga tushmaydi (avvalgidek).
      expect(inHqMarketHandoverList(h.saved[0])).toBe(false);
    },
  );

  it('kuryerda qolsa (`current`): kuryer va egalik o`zgarmaydi', async () => {
    const h = makeService(COURIER_SOLD);

    await rollback(h, SUPERADMIN, { parcel_place: 'current' }, '62');

    expect(h.saved[0]).toMatchObject({
      holder_type: OrderHolderType.COURIER,
      holder_courier_id: '289',
      courier_id: '289',
    });
    expect(h.custody).toEqual([]);
  });

  const expectRejected = async (
    promise: Promise<unknown>,
    expected: Row,
    h: ReturnType<typeof makeService>,
  ) => {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toMatchObject(expected);
    // Hech narsa yozilmadi.
    expect(h.saved).toEqual([]);
    expect(h.legs).toEqual([]);
    expect(h.queryRunner.startTransaction).not.toHaveBeenCalled();
  };

  it('menejer `hq` tanlay olmaydi — 400 SUPERADMIN_ONLY, hech narsa o`zgarmaydi', async () => {
    // Menejer o'z filiali kuryerining sotuvini (pul kuryerda) qaytara oladi
    // (D1) — rad faqat posilka joyi uchun.
    const h = makeService(COURIER_SOLD);

    await expectRejected(
      rollback(h, MANAGER, { parcel_place: 'hq' }, '62'),
      {
        statusCode: 400,
        code: 'SUPERADMIN_ONLY',
        message: 'Posilkani «Bosh ofisda» deb faqat superadmin belgilay oladi',
      },
      h,
    );
  });

  it('menejer `current` bilan qaytaradi (hozirgidek)', async () => {
    const h = makeService(COURIER_SOLD);

    await expect(
      rollback(h, MANAGER, { parcel_place: 'current' }, '62'),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(h.saved[0]).toMatchObject({
      status: Order_status.CANCELLED,
      holder_type: OrderHolderType.COURIER,
      holder_courier_id: '289',
    });
  });

  it('kuryer `hq` tanlay olmaydi — 400 SUPERADMIN_ONLY', async () => {
    const h = makeService(COURIER_SOLD);

    await expectRejected(
      rollback(h, COURIER, { parcel_place: 'hq' }, '62'),
      { statusCode: 400, code: 'SUPERADMIN_ONLY' },
      h,
    );
  });

  it('`hq` faqat «Bekor qilindi»da — `waiting` bilan 400 INVALID_TARGET', async () => {
    const h = makeService(BRANCH_SOLD);

    await expectRejected(
      rollback(h, SUPERADMIN, {
        target_status: 'waiting',
        parcel_place: 'hq',
      }),
      {
        statusCode: 400,
        code: 'INVALID_TARGET',
        message: 'Posilka joyi faqat «Bekor qilindi»ga qaytarishda tanlanadi',
      },
      h,
    );
  });

  it('noto`g`ri qiymat — 400 INVALID_TARGET', async () => {
    const h = makeService(BRANCH_SOLD);

    await expectRejected(
      rollback(h, SUPERADMIN, { parcel_place: 'market' }),
      { statusCode: 400, code: 'INVALID_TARGET' },
      h,
    );
  });

  it('HQ id aniqlanmasa — 503, hech narsa yozilmaydi', async () => {
    const h = makeService(BRANCH_SOLD);
    (h.s.lookup.getHqBranchId as jest.Mock).mockResolvedValue(null);

    await expectRejected(
      rollback(h, SUPERADMIN, { parcel_place: 'hq' }),
      { statusCode: 503 },
      h,
    );
  });

  it('⭐ Markaziy ombor buyurtmasi: ombor hook`i holatni `returned_to_market` qilsa ham sotuv foydasi qaytadi', async () => {
    const toHq = makeService(BRANCH_SOLD);
    const stay = makeService(BRANCH_SOLD);
    // `returnToWarehouse` (HQ'da bekor → Markaziy omborga) holatni o'zgartiradi.
    const warehouse = {
      onOrderWritten: jest.fn((ctx: { order: Row }) => {
        if (
          ctx.order.status === Order_status.CANCELLED &&
          ctx.order.holder_type === OrderHolderType.HQ
        ) {
          ctx.order.status = Order_status.RETURNED_TO_MARKET;
          ctx.order.holder_type = OrderHolderType.MARKET;
        }
        return Promise.resolve();
      }),
    };
    Object.assign(toHq.s, { orderWarehouse: warehouse });
    Object.assign(stay.s, { orderWarehouse: warehouse });

    await rollback(toHq, SUPERADMIN, { parcel_place: 'hq' });
    await rollback(stay, SUPERADMIN, { parcel_place: 'current' });

    expect(warehouse.onOrderWritten).toHaveBeenCalledTimes(2);
    expect(moneyTrail(toHq)).toEqual(moneyTrail(stay));
    expect(
      moneyTrail(toHq).finance.some((e) =>
        String(e.payload.comment).includes('sell profit rollback'),
      ),
    ).toBe(true);
  });
});
