/**
 * QO'SHIMCHA XARAJAT IKKALA DAFTARGA HAM TUSHADI (kassa + order_settlement).
 *
 * ⚠️ NEGA. Qo'shimcha xarajat kuryer (yoki filial) kassasidan EXPENSE qilib
 * yechiladi, ya'ni kuryer topshiradigan naqd shuncha KAM bo'ladi. Ilgari
 * `order_settlement` bunga umuman tegmasdi: bekor qilingan buyurtmada qator
 * ochilmasdi, sotuvda esa faqat `market_amount` ayirilardi. Natijada FIFO
 * kassadagidan KO'P pul talab qilardi.
 *
 * Jonli E2E (BeePost↔Elchi, Andijon): kuryer kassasi +30 000 +110 000 +70 000
 * = 210 000, keyin bekor qilingan buyurtmadan −5 000 → qoldiq 205 000. Ledger
 * 210 000 talab qildi, uchinchi buyurtmaga AYNAN 5 000 so'm yetmadi va u
 * abadiy PENDING bo'lib qotib qoldi. FIFO tomoni
 * `order-service.settlement.spec.ts` da sinaladi; bu yerda daftarga YOZILADIGAN
 * summalar tekshiriladi.
 */
import { of } from 'rxjs';
import {
  Cashbox_type,
  Order_status,
  SettlementStatus,
  Where_deliver,
} from '@app/common';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { Order } from './entities/order.entity';
import { OrderSettlement } from './entities/order-settlement.entity';
import { OrderExtraCostApproval } from './entities/order-extra-cost-approval.entity';
import {
  extraCostApprovalTable,
  extraCostReplay,
} from './testing/extra-cost-kit-spec';

type SettlementRow = Record<string, unknown>;

const ORDER = {
  id: '7001',
  status: Order_status.WAITING,
  post_id: '9001',
  market_id: '501',
  total_price: 250000,
  paid_online_amount: 0,
  where_deliver: Where_deliver.CENTER,
  branch_id: '77',
  home_branch_id: '77',
  holder_branch_id: '77',
  comment: null,
} as unknown as Order;

/**
 * Faqat pul mantig'i kerak — RMQ/TypeORM qatlami eng kichik ko'rinishda
 * taqlid qilinadi (`order-service.online-payment.spec.ts` bilan bir uslub).
 * `recordSaleSettlement` ATAYLAB haqiqiy qoladi: tekshiriladigan narsa aynan
 * uning yozgan qatori.
 */
function makeService(
  opts: { isManager?: boolean; market?: Record<string, unknown> } = {},
) {
  const saved: SettlementRow[] = [];
  const cashboxLegs: Record<string, unknown>[] = [];

  const settlementRepo = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((row: SettlementRow) => row),
    save: jest.fn((row: SettlementRow) => {
      saved.push(row);
      return Promise.resolve(row);
    }),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };

  const tx = {
    getRepository: jest.fn((entity: unknown) =>
      entity === OrderExtraCostApproval
        ? extraCostApprovalTable()
        : entity === OrderSettlement
          ? settlementRepo
          : { update: jest.fn() },
    ),
  };
  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: tx,
  };

  const s = Object.create(
    OrderLifecycleService.prototype,
  ) as OrderLifecycleService & Record<string, any>;

  Object.assign(s, {
    dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
    logisticsClient: {
      send: jest.fn(() => of({ data: { id: '9001', courier_id: '301' } })),
    },
    outbox: { enqueue: jest.fn().mockResolvedValue(undefined) },
    activityLog: { log: jest.fn().mockResolvedValue(undefined) },
    custody: { auditActor: jest.fn(() => ({})) },
    orderItemRepo: { find: jest.fn().mockResolvedValue([]) },
    lookup: {
      getMarketsByIds: jest.fn().mockResolvedValue([
        {
          id: '501',
          tariff_center: 45000,
          tariff_home: 70000,
          expense_proof_conditions: [],
          ...opts.market,
        },
      ]),
      getCouriersByIds: jest.fn().mockResolvedValue([
        {
          id: '301',
          tariff_center: 30000,
          tariff_home: 50000,
          can_add_extra_cost: true,
          can_sell_cancel: true,
        },
      ]),
      getUserById: jest.fn().mockResolvedValue({
        id: '201',
        branch_id: '77',
        can_add_extra_cost: true,
        can_sell_cancel: true,
        tariff_center: 0,
        tariff_home: 0,
      }),
      getCashboxByUser: jest.fn((_id: string, type: Cashbox_type) =>
        Promise.resolve({ id: `${type}-cashbox`, balance: 0 }),
      ),
      ensureBranchCashbox: jest.fn().mockResolvedValue(undefined),
      resolveSettlementBranchId: jest.fn().mockResolvedValue('77'),
      resolveBranchShare: jest.fn().mockResolvedValue(0),
    },
    // Stublar: tekshirilayotgan mantiqdan tashqaridagi yo'llar.
    findById: jest.fn().mockResolvedValue(ORDER),
    enforceOperationProof: jest.fn().mockResolvedValue([]),
    requestExtraCostApprovalIfNeeded: jest.fn().mockResolvedValue(null),
    // (SPEC v2) «tasdiq kerak emas» — kechiktirilgan rejim ham yo'q
    // (bugungi darhol yozish yo'li qamraladi).
    shouldDeferExtraCost: jest.fn().mockReturnValue(false),
    lockWaitingOrder: jest.fn().mockResolvedValue(undefined),
    updateFull: jest.fn().mockResolvedValue(undefined),
    queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
    updateCashboxBalance: jest.fn((leg: Record<string, unknown>) => {
      cashboxLegs.push(leg);
      return Promise.resolve(undefined);
    }),
  });

  const requester = opts.isManager
    ? { id: '201', roles: ['manager'], branch_id: '77' }
    : { id: '301', roles: ['courier'], branch_id: '77' };

  return { s, requester, saved, cashboxLegs };
}

const row = (saved: SettlementRow[]): SettlementRow => {
  expect(saved).toHaveLength(1);
  return saved[0];
};

describe("sotuvda qo'shimcha xarajat daftardan ham ayiriladi", () => {
  it('⭐ kuryer to`lasa kuryer VA filial oyoqlari ham kamayadi', async () => {
    const { s, requester, saved, cashboxLegs } = makeService();

    await s.sellOrder(requester, '7001', {
      extraCost: 5000,
      extraCostApproved: true,
      comment: 'Yo`l xarajati',
    });

    // Kassa: kuryerdan 5 000 EXPENSE yozilgan — daftar ham shuni ko'rsin.
    expect(
      cashboxLegs.some(
        (leg) =>
          leg.cashbox_type === Cashbox_type.FOR_COURIER &&
          leg.source_type === 'extra_cost' &&
          leg.amount === 5000,
      ),
    ).toBe(true);

    const settlement = row(saved);
    // collectible 250 000, kuryer ulushi 30 000, xarajat 5 000.
    expect(settlement.courier_amount).toBe(215000);
    // branchNet 220 000 − 5 000: filial ham shuncha kam naqd ko'taradi.
    expect(settlement.branch_amount).toBe(215000);
    // market_amount ilgari ham ayirardi (audit M8) — o'zgarmadi.
    expect(settlement.market_amount).toBe(200000);
  });

  it('xarajat bo`lmasa summalar o`zgarmaydi (regressiya qo`riqchisi)', async () => {
    const { s, requester, saved } = makeService();

    await s.sellOrder(requester, '7001', { comment: 'Sotildi' });

    const settlement = row(saved);
    expect(settlement.courier_amount).toBe(220000);
    expect(settlement.branch_amount).toBe(220000);
    expect(settlement.market_amount).toBe(205000);
  });

  it('manager to`lasa kuryer oyog`i tegilmaydi, faqat filial oyog`i kamayadi', async () => {
    const { s, requester, saved } = makeService({ isManager: true });

    await s.sellOrder(requester, '7001', {
      extraCost: 5000,
      extraCostApproved: true,
    });

    const settlement = row(saved);
    // Manager sotuvida kuryer umuman yo'q — uning oyog'i tarifsiz qoladi.
    expect(settlement.courier_amount).toBe(250000);
    expect(settlement.branch_amount).toBe(245000);
    expect(settlement.market_amount).toBe(200000);
  });

  it("market tasdig'i o'chiq: tarifsiz menejer market tarifi chegarasidan oshirolmaydi, pul yozilmaydi", async () => {
    const { s, requester, saved, cashboxLegs } = makeService({
      isManager: true,
      market: { extra_cost_requires_approval: false },
    });

    await expect(
      // Market tarifi: uy 70 000 − markaz 45 000 = 25 000.
      s.sellOrder(requester, '7001', { extraCost: 25001 }),
    ).rejects.toBeDefined();

    expect(saved).toEqual([]);
    expect(cashboxLegs).toEqual([]);
  });
});

describe("bekor qilingan buyurtmaning qo'shimcha xarajati", () => {
  it('⭐ daftarga KREDIT qatori sifatida tushadi', async () => {
    const { s, requester, saved, cashboxLegs } = makeService();

    await s.cancelOrder(requester, '7001', {
      extraCost: 5000,
      extraCostApproved: true,
      comment: 'Mijoz olmadi',
    });

    // Kassadan 5 000 yechildi...
    expect(
      cashboxLegs.some(
        (leg) =>
          leg.cashbox_type === Cashbox_type.FOR_COURIER &&
          leg.source_type === 'extra_cost' &&
          leg.amount === 5000,
      ),
    ).toBe(true);

    // ...demak daftarda ham shuncha kredit turishi SHART: aks holda FIFO
    // kassadagidan 5 000 ko'p talab qilib buyurtmani qotirib qo'yardi.
    const settlement = row(saved);
    expect(settlement.order_id).toBe('7001');
    expect(settlement.courier_id).toBe('301');
    expect(settlement.branch_id).toBe('77');
    expect(settlement.courier_amount).toBe(-5000);
    expect(settlement.branch_amount).toBe(-5000);
    expect(settlement.market_amount).toBe(-5000);
    // Kredit hozircha kuryerda — u topshirganda zanjir bo'ylab ko'tariladi.
    expect(settlement.status).toBe(SettlementStatus.PENDING);
  });

  it('⭐ extra_cost buyurtma ENTITY`siga ham yoziladi (updateFull orqali)', async () => {
    // Regressiya: ilgari bekor yo'li xarajatni kassadan yechib, daftarga
    // yozardi, LEKIN order entity'siga `extra_cost`ni umuman yozmasdi —
    // shu bois GET /partner/shipments/:id 0 qaytarib, BeePost bekor
    // xarajatini ko'rmasdi. Jonli E2E (1251174/1251175) shuni ochgan.
    const { s, requester } = makeService();

    await s.cancelOrder(requester, '7001', {
      extraCost: 5000,
      extraCostApproved: true,
      comment: 'Mijoz olmadi',
    });

    expect((s as Record<string, jest.Mock>).updateFull).toHaveBeenCalledWith(
      '7001',
      expect.objectContaining({
        status: Order_status.CANCELLED,
        extra_cost: 5000,
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('xarajatsiz bekor qilishda daftarga hech narsa yozilmaydi', async () => {
    const { s, requester, saved } = makeService();

    await s.cancelOrder(requester, '7001', { comment: 'Mijoz olmadi' });

    expect(saved).toHaveLength(0);
    // extra_cost=0 bo'lsa ham updateFull chaqiriladi, 0 bilan (default bilan bir xil).
    expect((s as Record<string, jest.Mock>).updateFull).toHaveBeenCalledWith(
      '7001',
      expect.objectContaining({ extra_cost: 0 }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('manager to`lasa kredit filial bo`g`inida boshlanadi', async () => {
    const { s, requester, saved } = makeService({ isManager: true });

    await s.cancelOrder(
      requester,
      '7001',
      { extraCost: 5000, extraCostApproved: true },
      undefined,
      extraCostReplay(s),
    );

    const settlement = row(saved);
    expect(settlement.courier_id).toBeNull();
    expect(settlement.courier_amount).toBe(0);
    expect(settlement.branch_amount).toBe(-5000);
    // Kuryer bo'g'ini yo'q — naqd allaqachon filialda.
    expect(settlement.status).toBe(SettlementStatus.COURIER_SETTLED);
  });
});

/**
 * MENEJER SOTUVIDA NAQD FILIAL KASSASIGA TUSHADI (E2E 30-09).
 *
 * Audit M3 dan beri filial kassasi faqat kuryerdan pul qabul qilinganda
 * ko'payadi. Menejer o'zi sotganda kuryer yo'q — ilgari bu naqd filial
 * kassasiga umuman tushmasdi: 150 000 lik sotuvdan 140 000 ni HQ'ga
 * topshirishda `branch-to-main` "Naqd kassada yetarli mablag' yo'q" qaytardi.
 */
/** Harness stub'lariga bog'lanmagan (unbound) murojaat qilmaslik uchun. */
const mocksOf = (s: unknown) => s as Record<string, jest.Mock>;

describe('menejer sotuvi — naqd filial kassasida', () => {
  const branchLegs = (legs: Record<string, unknown>[]) =>
    legs.filter((leg) => leg.cashbox_type === Cashbox_type.BRANCH);

  it('⭐ menejer sotsa filial kassasiga yig`ilgan − ulush kirim bo`ladi va snapshot qilinadi', async () => {
    const { s, requester, cashboxLegs } = makeService({ isManager: true });

    await s.sellOrder(requester, '7001', { comment: 'Menejer sotdi' });

    const legs = branchLegs(cashboxLegs);
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({
      user_id: '77',
      operation_type: 'income',
      source_type: 'sell',
      source_id: '7001',
      // collectible 250 000 − menejer ulushi 0 (harness'da tarif 0).
      amount: 250000,
    });
    // Rollback AYNAN shu summani teskari qilishi uchun snapshot.
    expect(mocksOf(s).updateFull).toHaveBeenCalledWith(
      '7001',
      expect.objectContaining({ branch_cashbox_amount: 250000 }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('kirim qo`shimcha xarajat chiqimidan OLDIN yoziladi (filial kassasi manfiyga tushmaydi)', async () => {
    const { s, requester, cashboxLegs } = makeService({ isManager: true });

    await s.sellOrder(requester, '7001', {
      extraCost: 5000,
      extraCostApproved: true,
    });

    const legs = branchLegs(cashboxLegs);
    expect(legs.map((leg) => [leg.operation_type, leg.amount])).toEqual([
      ['income', 250000],
      ['expense', 5000],
    ]);
  });

  it('kuryer sotuvida filial kassasiga hech narsa yozilmaydi (audit M3 saqlanadi)', async () => {
    const { s, requester, cashboxLegs } = makeService();

    await s.sellOrder(requester, '7001', { comment: 'Sotildi' });

    expect(branchLegs(cashboxLegs)).toHaveLength(0);
    expect(mocksOf(s).updateFull).toHaveBeenCalledWith(
      '7001',
      expect.objectContaining({ branch_cashbox_amount: 0 }),
      expect.anything(),
      expect.anything(),
    );
  });

  /**
   * FpzBN1uK (2026-12-03, prod «Qashqadaryo Ramzi» +120 000): yig'ilgan pul
   * menejer ulushidan kam bo'lsa ilgari filial kassasiga HECH NARSA
   * yozilmasdi, daftar esa manfiy `branch_amount` yozardi — kassa «Qabul
   * qilinishi kerak» dan ko'p ko'rinardi. Endi yetmagan qism chiqim.
   */
  const withManagerTariff = (
    h: ReturnType<typeof makeService>,
    tariff: number,
    order: Record<string, unknown> = {},
  ) => {
    mocksOf(h.s.lookup).getUserById.mockResolvedValue({
      id: '201',
      branch_id: '77',
      can_add_extra_cost: true,
      can_sell_cancel: true,
      tariff_center: tariff,
      tariff_home: tariff,
    });
    mocksOf(h.s).findById.mockResolvedValue({ ...ORDER, ...order });
    return h;
  };
  const branchCashMinusLedger = (
    legs: Record<string, unknown>[],
    saved: SettlementRow[],
  ): number =>
    legs.reduce(
      (acc, leg) =>
        acc +
        (leg.operation_type === 'income' ? 1 : -1) * Number(leg.amount ?? 0),
      0,
    ) - Number(row(saved).branch_amount);

  it('⭐ FpzBN1uK: oldindan to`langan buyurtma (yig`ilgan 0) — menejer ulushi 40 000 filial kassasidan chiqim', async () => {
    const h = withManagerTariff(makeService({ isManager: true }), 40000, {
      paid_online_amount: 250000,
    });

    await h.s.sellOrder(h.requester, '7001', { comment: 'Menejer sotdi' });

    const legs = branchLegs(h.cashboxLegs);
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({
      user_id: '77',
      operation_type: 'expense',
      source_type: 'sell',
      source_id: '7001',
      amount: 40000,
    });
    // 2026-12-04: izoh kuryer / market oyog'i bilan BIR XIL (BeePost), yaratuvchi — sotgan menejer.
    const marketLeg = h.cashboxLegs.find(
      (leg) => leg.cashbox_type === Cashbox_type.FOR_MARKET,
    );
    expect(legs[0].comment).toBe(marketLeg?.comment);
    expect(String(legs[0].comment)).not.toContain('Menejer ulushi');
    expect(legs[0].created_by).toBe('201');
    // Rollback aynan teskari (kirim 40 000) qilishi uchun imzoli snapshot.
    expect(mocksOf(h.s).updateFull).toHaveBeenCalledWith(
      '7001',
      expect.objectContaining({ branch_cashbox_amount: -40000 }),
      expect.anything(),
      expect.anything(),
    );
    expect(row(h.saved).branch_amount).toBe(-40000);
    // Kassa = «Qabul qilinishi kerak» (farq 0).
    expect(branchCashMinusLedger(legs, h.saved)).toBe(0);
  });

  it('FpzBN1uK: tarifdan arzon (yig`ilgan 30 000 < ulush 40 000) — 10 000 chiqim, farq 0', async () => {
    const h = withManagerTariff(makeService({ isManager: true }), 40000, {
      total_price: 30000,
    });

    await h.s.sellOrder(h.requester, '7001', { comment: 'Arzon sotildi' });

    const legs = branchLegs(h.cashboxLegs);
    expect(legs.map((leg) => [leg.operation_type, leg.amount])).toEqual([
      ['expense', 10000],
    ]);
    // 2026-12-04: kuryer qatoridek — «30000 so'mlik mahsulot sotuvi» (market oyog'i bilan bir xil).
    expect(legs[0]).toMatchObject({
      source_type: 'sell',
      created_by: '201',
      comment: "30000 so'mlik mahsulot sotuvi",
    });
    expect(row(h.saved).branch_amount).toBe(-10000);
    expect(branchCashMinusLedger(legs, h.saved)).toBe(0);
  });

  it('FpzBN1uK: ulushdan ko`p yig`ilsa avvalgidek kirim (250 000 − 40 000), farq 0', async () => {
    const h = withManagerTariff(makeService({ isManager: true }), 40000);

    await h.s.sellOrder(h.requester, '7001', { comment: 'Menejer sotdi' });

    const legs = branchLegs(h.cashboxLegs);
    expect(legs.map((leg) => [leg.operation_type, leg.amount])).toEqual([
      ['income', 210000],
    ]);
    expect(branchCashMinusLedger(legs, h.saved)).toBe(0);
  });

  /**
   * FpzBN1uK davomi (2026-12-04, Dilshod: «manager sotsa ham huddi kurier nikidey bo'lishi kerak», «beepost da
   * qandey bo'lsa huddi shundey»). Menejerning filial qatori kuryer qatoridek: manba «Sotuv», izoh boshqa
   * oyoqlar bilan bir xil, yaratuvchi — sotgan menejer. «Arzon» sharti (`collectible < marketTariff`) BeePost
   * `kind` bilan teng: Elchi'da market tarifi kuryer/menejer ulushini doim qoplaydi (`assertTariffCoversShares`).
   */
  const legOf = (legs: Record<string, unknown>[], type: Cashbox_type) =>
    legs.filter((leg) => leg.cashbox_type === type);

  it('⭐ 0 so`mlik tovarni menejer sotsa: filial −40 000 va market −45 000, ikkalasida «0 so`mlik mahsulot sotuvi»', async () => {
    const h = withManagerTariff(makeService({ isManager: true }), 40000, {
      total_price: 0,
    });

    await h.s.sellOrder(h.requester, '7001', { comment: 'Menejer sotdi' });

    expect(legOf(h.cashboxLegs, Cashbox_type.BRANCH)).toEqual([
      expect.objectContaining({
        user_id: '77',
        operation_type: 'expense',
        source_type: 'sell',
        amount: 40000,
        created_by: '201',
        comment: "0 so'mlik mahsulot sotuvi",
      }),
    ]);
    expect(legOf(h.cashboxLegs, Cashbox_type.FOR_MARKET)).toEqual([
      expect.objectContaining({
        operation_type: 'expense',
        source_type: 'sell',
        amount: 45000,
        created_by: '201',
        comment: "0 so'mlik mahsulot sotuvi",
      }),
    ]);
    expect(legOf(h.cashboxLegs, Cashbox_type.FOR_COURIER)).toHaveLength(0);
    expect(branchCashMinusLedger(branchLegs(h.cashboxLegs), h.saved)).toBe(0);
  });

  it('0 so`mlik tovarni kuryer sotsa: kuryer −30 000, market −45 000, izoh bir xil (menejer qatori bilan ayni ko`rinish)', async () => {
    const { s, requester, cashboxLegs } = makeService();
    mocksOf(s).findById.mockResolvedValue({ ...ORDER, total_price: 0 });

    await s.sellOrder(requester, '7001', { comment: 'Sotildi' });

    expect(legOf(cashboxLegs, Cashbox_type.FOR_COURIER)).toEqual([
      expect.objectContaining({
        operation_type: 'expense',
        source_type: 'sell',
        amount: 30000,
        created_by: '301',
        comment: "0 so'mlik mahsulot sotuvi",
      }),
    ]);
    expect(legOf(cashboxLegs, Cashbox_type.FOR_MARKET)).toEqual([
      expect.objectContaining({
        operation_type: 'expense',
        amount: 45000,
        comment: "0 so'mlik mahsulot sotuvi",
      }),
    ]);
    expect(branchLegs(cashboxLegs)).toHaveLength(0);
  });

  it('tarifdan qimmat sotuvda izoh avvalgidek foydalanuvchiniki (regressiya qo`riqchisi)', async () => {
    const h = withManagerTariff(makeService({ isManager: true }), 40000);

    await h.s.sellOrder(h.requester, '7001', { comment: 'Menejer sotdi' });

    const comments = h.cashboxLegs.map((leg) => String(leg.comment));
    expect(comments.every((c) => !c.includes("so'mlik mahsulot"))).toBe(true);
    expect(new Set(comments).size).toBe(1);
  });

  it('HQ menejeri (filial yo`q) — filial kassasiga yozilmaydi', async () => {
    const { s, requester, cashboxLegs } = makeService({ isManager: true });
    s.lookup.resolveSettlementBranchId.mockResolvedValue(null);

    await s.sellOrder(requester, '7001', { comment: 'HQ menejeri sotdi' });

    expect(branchLegs(cashboxLegs)).toHaveLength(0);
  });
});
