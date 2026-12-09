/**
 * Rizo (ega qarori 2026-12-09, «Ruxsat berish») — hamkor posilkasi tashqi
 * yetkazib beruvchiga (provayderga) berilganda ham hamkor webhook oladi.
 *
 * `markByProvider` `updateFull` dan o'tmaydi va ilgari `queueExternalStatusSync`
 * ni umuman chaqirmasdi: provayder `sell` / `cancel` / `return` qilgan posilka
 * hamkorga faqat `GET /partner/shipments/:id` orqali yetardi.
 *
 * Bu spec qulflaydi:
 *   1. commit'dan keyin `integration.partner.webhook.enqueue` — `new_status`
 *      `sold` / `cancelled` / `closed` (closed O'ZGARTIRILMAYDI);
 *   2. provayder sotuvida pul maydonlari SON (sotuv snapshotidan) — `GET`
 *      ishlatadigan `resolvePartnerMoneyFields` bilan bir xil;
 *   3. `cancel` / `closed` da pul maydonlari `null`;
 *   4. idempotent takror va to'xtatilgan bekor — webhook YO'Q;
 *   4a. Q-B: kargo sotgan posilkaga «qaytdi»/«bekor» — sotuv teskari yoziladi
 *       va `closed` / `cancelled` (pul null) ketadi;
 *   5. commit yiqilsa — webhook YO'Q.
 */
import { of } from 'rxjs';
import {
  Order_status,
  resolvePartnerMoneyFields,
  Where_deliver,
} from '@app/common';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { Order } from './entities/order.entity';
import { OrderSettlement } from './entities/order-settlement.entity';
import { OrderExtraCostApproval } from './entities/order-extra-cost-approval.entity';
import { extraCostApprovalTable } from './testing/extra-cost-kit-spec';

type Row = Record<string, unknown>;
type Svc = OrderLifecycleService & Record<string, any>;

const MARKET_TARIFF = 30000;
const MARKET = {
  id: '501',
  tariff_center: MARKET_TARIFF,
  tariff_home: 45000,
  expense_proof_conditions: [],
};

/** Rizo posilkasi — `createPartnerShipment` dagi kabi `to_be_paid` = COD. */
function parcel(status: Order_status, extra: Row = {}): Row {
  return {
    id: '8101',
    status,
    market_id: '501',
    customer_id: '801',
    total_price: 300000,
    paid_online_amount: 0,
    to_be_paid: 300000,
    paid_amount: 0,
    where_deliver: Where_deliver.CENTER,
    market_tariff: null,
    courier_tariff: null,
    courier_share: null,
    branch_share: null,
    branch_cashbox_amount: null,
    sale_collectible_amount: null,
    extra_cost: 0,
    branch_id: '22',
    post_id: null,
    sold_at: null,
    comment: null,
    external_id: 'RIZO-55123',
    operator: null,
    ...extra,
  };
}

function harness(
  order: Row,
  opts: { commitFails?: boolean; saleRows?: Row[] } = {},
) {
  const saved: Row[] = [];
  const settlementRepo = {
    findOne: jest.fn().mockResolvedValue(null),
    // Q-B: qulf ostidagi sotuv qatorlari (`reverseProviderSale`).
    find: jest.fn().mockResolvedValue(opts.saleRows ?? []),
    create: jest.fn((row: Row) => row),
    save: jest.fn((row: Row) => Promise.resolve(row)),
    update: jest.fn(),
  };
  const queryRunner = {
    isTransactionActive: true,
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: opts.commitFails
      ? jest.fn().mockRejectedValue(new Error('commit failed'))
      : jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      getRepository: jest.fn((entity: unknown) => {
        if (entity === OrderExtraCostApproval) {
          // Q-B: ochiq / tasdiqlangan xarajat so'rovlari soni.
          return Object.assign(extraCostApprovalTable(), {
            count: jest.fn().mockResolvedValue(0),
          });
        }
        if (entity === Order) {
          return {
            // Q-B: qulf ostidagi buyurtma va qisman sotuv bolalari.
            findOne: jest.fn(() => Promise.resolve({ ...order })),
            count: jest.fn().mockResolvedValue(0),
            merge: jest.fn((target: Row, patch: Row) =>
              Object.assign(target, patch),
            ),
            save: jest.fn((value: Row) => {
              saved.push({ ...value });
              return Promise.resolve(value);
            }),
          };
        }
        if (entity === OrderSettlement) return settlementRepo;
        return {};
      }),
    },
  };
  const integrationSend = jest.fn(() => of({ data: { ok: true } }));
  const updateCashboxBalance = jest.fn().mockResolvedValue(undefined);
  const s = Object.create(OrderLifecycleService.prototype) as Svc;
  Object.assign(s, {
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
    outbox: { enqueue: jest.fn().mockResolvedValue(undefined) },
    integrationClient: { send: integrationSend },
    activityLog: { log: jest.fn().mockResolvedValue(undefined) },
    custody: { createTrackingEvent: jest.fn().mockResolvedValue(undefined) },
    lookup: { getMarketsByIds: jest.fn().mockResolvedValue([MARKET]) },
    // Javob (`updated`) tranzaksiyada saqlangan holatni ko'radi.
    findById: jest.fn(() =>
      Promise.resolve({ ...(saved[saved.length - 1] ?? order) }),
    ),
    syncOrderToSearch: jest.fn().mockResolvedValue(undefined),
    updateCashboxBalance,
    // Q-B: sotuv qatorini o'chirish — haqiqiy SQL pg spec'da.
    resetSettlementOnRollback: jest.fn().mockResolvedValue(undefined),
    handleDbError: (e: unknown) => {
      throw e;
    },
  });
  const partnerCalls = () =>
    (integrationSend.mock.calls as unknown as [{ cmd: string }, Row][])
      .filter(
        ([pattern]) => pattern?.cmd === 'integration.partner.webhook.enqueue',
      )
      .map(([, payload]) => payload);
  return { s, saved, integrationSend, updateCashboxBalance, partnerCalls };
}

/** `void` bilan navbatga qo'yilgan RMQ chaqiruvi tugashini kutish. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const mark = async (
  h: ReturnType<typeof harness>,
  action: 'sell' | 'cancel' | 'return',
) => {
  const res = await h.s.markByProvider({
    order_id: '8101',
    action,
    provider_slug: 'ldg',
    external_ref: 'LDG-1',
  });
  await flush();
  return res;
};

describe('markByProvider — hamkor webhooki (Rizo, 2026-12-09)', () => {
  it('⭐ sell → `sold`, pul maydonlari SON (snapshotdan, GET bilan bir xil)', async () => {
    const h = harness(parcel(Order_status.WAITING));
    const res = await mark(h, 'sell');
    expect(res.data.status).toBe(Order_status.SOLD);

    const calls = h.partnerCalls();
    expect(calls).toHaveLength(1);
    const payload = calls[0];
    expect(payload).toMatchObject({
      order_id: '8101',
      external_order_id: 'RIZO-55123',
      action: 'sold',
      old_status: Order_status.WAITING,
      new_status: Order_status.SOLD,
      collected_from_customer: 300000,
      elchi_fee: MARKET_TARIFF,
      market_amount: 300000 - MARKET_TARIFF,
    });
    for (const key of [
      'collected_from_customer',
      'elchi_fee',
      'market_amount',
    ] as const) {
      expect(typeof payload[key]).toBe('number');
    }

    // GET /partner/shipments/:id AYNAN shu funksiyadan o'qiydi — saqlangan
    // buyurtmadan hisoblangan qiymat webhook bilan teng bo'lishi shart.
    const stored = h.saved[h.saved.length - 1];
    expect(stored.sold_at).toBeTruthy();
    expect(stored.sale_collectible_amount).toBe(300000);
    expect(stored.market_tariff).toBe(MARKET_TARIFF);
    expect(resolvePartnerMoneyFields(stored)).toEqual({
      collected_from_customer: payload.collected_from_customer,
      elchi_fee: payload.elchi_fee,
      market_amount: payload.market_amount,
    });
  });

  it('⭐ return → `closed` (o`zgarmasdan), pul maydonlari null', async () => {
    const h = harness(parcel(Order_status.WAITING));
    await mark(h, 'return');
    const calls = h.partnerCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      action: 'canceled',
      old_status: Order_status.WAITING,
      new_status: 'closed',
      collected_from_customer: null,
      elchi_fee: null,
      market_amount: null,
    });
  });

  it('cancel → `cancelled`, pul maydonlari null', async () => {
    const h = harness(parcel(Order_status.WAITING));
    await mark(h, 'cancel');
    const calls = h.partnerCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      action: 'canceled',
      new_status: Order_status.CANCELLED,
      collected_from_customer: null,
      elchi_fee: null,
      market_amount: null,
    });
  });

  /** Kargo sotuvi yozgan qator (kuryersiz, filialsiz, PENDING). */
  const providerSaleRow = (): Row => ({
    id: '1',
    order_id: '8101',
    kind: 'sale',
    status: 'pending',
    courier_id: null,
    branch_id: null,
    courier_amount: 0,
    branch_amount: 300000,
    market_amount: 300000 - MARKET_TARIFF,
    market_paid_by_branch_amount: 0,
    market_paid_by_branch_at: null,
  });
  const soldParcel = (status: Order_status = Order_status.SOLD) =>
    parcel(status, {
      sold_at: '1789203601000',
      sale_collectible_amount: 300000,
      market_tariff: MARKET_TARIFF,
      courier_share: 0,
      branch_share: 0,
      branch_cashbox_amount: 0,
      to_be_paid: 300000 - MARKET_TARIFF,
    });

  it('Q-B: SOLD → return — sotuv teskari yoziladi, `closed` old_status `sold`, pul null', async () => {
    const h = harness(soldParcel(), { saleRows: [providerSaleRow()] });
    const res = await mark(h, 'return');
    expect(res.data).toMatchObject({
      status: Order_status.CLOSED,
      sale_reversed: true,
    });
    expect(h.updateCashboxBalance).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: '501',
        cashbox_type: 'markets',
        operation_type: 'expense',
        amount: 300000 - MARKET_TARIFF,
        source_type: 'correction',
      }),
      expect.anything(),
    );
    expect(h.partnerCalls()).toEqual([
      expect.objectContaining({
        old_status: Order_status.SOLD,
        new_status: 'closed',
        collected_from_customer: null,
        elchi_fee: null,
        market_amount: null,
      }),
    ]);
  });

  it('Q-B: PAID → cancel — `cancelled` webhooki, pul maydonlari null', async () => {
    const h = harness(
      { ...soldParcel(Order_status.PAID), paid_amount: 300000 - MARKET_TARIFF },
      { saleRows: [providerSaleRow()] },
    );
    const res = await mark(h, 'cancel');
    expect(res.data).toMatchObject({
      status: Order_status.CANCELLED,
      sale_reversed: true,
      seller_debt: 300000 - MARKET_TARIFF,
    });
    expect(h.partnerCalls()).toEqual([
      expect.objectContaining({
        action: 'canceled',
        old_status: Order_status.PAID,
        new_status: Order_status.CANCELLED,
        collected_from_customer: null,
      }),
    ]);
  });

  it.each([
    ['sell', Order_status.SOLD],
    ['sell', Order_status.PAID],
    ['cancel', Order_status.CANCELLED],
    ['cancel', Order_status.CLOSED],
    ['return', Order_status.CLOSED],
  ] as const)(
    'idempotent takror (%s, holat %s) — webhook YO`Q',
    async (action, status) => {
      const h = harness(parcel(status));
      const res = await mark(h, action);
      expect(res.data.skipped).toBe(true);
      expect(h.integrationSend).not.toHaveBeenCalled();
    },
  );

  it('to`xtatilgan bekor (sotilgan posilka, sotuv qaydi yo`q) — webhook YO`Q', async () => {
    const h = harness(parcel(Order_status.SOLD));
    const res = await mark(h, 'cancel');
    expect(res.data.refused).toBe(true);
    expect(h.updateCashboxBalance).not.toHaveBeenCalled();
    expect(h.integrationSend).not.toHaveBeenCalled();
  });

  it('commit yiqilsa — webhook YO`Q', async () => {
    const h = harness(parcel(Order_status.WAITING), { commitFails: true });
    await expect(
      h.s.markByProvider({ order_id: '8101', action: 'sell' }),
    ).rejects.toThrow('commit failed');
    await flush();
    expect(h.integrationSend).not.toHaveBeenCalled();
  });

  it('hamkor navbati xatosi javobni yiqitmaydi', async () => {
    const h = harness(parcel(Order_status.WAITING));
    h.integrationSend.mockImplementation(() => {
      throw new Error('broker down');
    });
    const res = await mark(h, 'sell');
    expect(res.data.status).toBe(Order_status.SOLD);
  });
});
