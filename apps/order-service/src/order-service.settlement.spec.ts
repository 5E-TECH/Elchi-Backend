import { RpcException } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OrderSettlementService } from './settlement/order-settlement.service';
import { OrderLookupService } from './lookup/order-lookup.service';
import { SettlementStatus } from '@app/common';
import { OrderSettlement } from './entities/order-settlement.entity';
import { OrderSettlementCarry } from './entities/order-settlement-carry.entity';

/**
 * FIFO settlement allocation: a lump-sum payment settles the oldest unsettled
 * orders whole, advances their settlement status, and posts cashbox movements
 * (captured here via the outbox mock). Whole-order allocation — an order is only
 * settled when the remaining lump-sum covers its full leg amount.
 */
/** `advanceSettlement` javobining tekshiriladigan qismi. */
type AdvanceResult = {
  data: { settled_order_ids: string[]; allocated: number; leftover: number };
};

describe('OrderSettlementService settlement (FIFO)', () => {
  function makeService(rows: Partial<OrderSettlement>[]) {
    // Mutable in-memory settlement rows.
    const store = rows.map((r, i) => ({
      id: String(i + 1),
      status: SettlementStatus.PENDING,
      courier_amount: 0,
      branch_amount: 0,
      market_amount: 0,
      isDeleted: false,
      ...r,
    })) as OrderSettlement[];

    const settlementRepo = {
      find: jest.fn((opts: any) => {
        const where = opts?.where ?? {};
        return store
          .filter((row) =>
            Object.entries(where).every(([k, v]) => (row as any)[k] === v),
          )
          .sort((a, b) => Number(a.id) - Number(b.id));
      }),
      update: jest.fn((criteria: any, patch: any) => {
        const row = store.find((r) => r.id === criteria.id);
        if (row) Object.assign(row, patch);
        return { affected: row ? 1 : 0 };
      }),
      createQueryBuilder: jest.fn(),
    };

    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager: {
        getRepository: jest.fn(() => settlementRepo),
      },
    };

    const outbox = { enqueue: jest.fn() };

    // OrderSettlementService(dataSource, orderSettlementRepo, financeClient).
    // The FIFO advance path is state-only, so financeClient is never touched.
    const service = new OrderSettlementService(
      { createQueryRunner: jest.fn(() => queryRunner) } as any, // dataSource
      settlementRepo as any, // orderSettlementRepo
      {} as any, // financeClient
    );

    return { service, store, outbox, settlementRepo };
  }

  // The live settlement path is the STATE-ONLY advance: the finance payment
  // endpoints move the cashbox, then enqueue order.settlement.advance via the
  // outbox (Faza 2a). The advance runs the same FIFO allocation but posts NO
  // cashbox legs. The legacy cashbox-posting settle* path is retired (Faza 2b).
  it('advance courier→branch settles oldest orders whole until the lump-sum runs out (state-only)', async () => {
    const { service, store, outbox } = makeService([
      { order_id: '101', courier_id: '7', branch_id: '10', courier_amount: 60 },
      { order_id: '102', courier_id: '7', branch_id: '10', courier_amount: 50 },
      { order_id: '103', courier_id: '7', branch_id: '10', courier_amount: 40 },
    ]);

    const res: any = await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 120,
      requester_id: '1',
    });

    // 60 + 50 = 110 settled (whole orders); 40 doesn't fit in remaining 10.
    expect(res.data.settled_order_ids).toEqual(['101', '102']);
    expect(res.data.allocated).toBe(110);
    expect(res.data.leftover).toBe(10);
    expect(store[0].status).toBe(SettlementStatus.COURIER_SETTLED);
    expect(store[1].status).toBe(SettlementStatus.COURIER_SETTLED);
    expect(store[2].status).toBe(SettlementStatus.PENDING);
    // State-only: the cashbox was already moved by the finance payment path.
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  /**
   * HQ sotuvida filial bo'g'ini YO'Q: kuryer naqdni to'g'ridan-to'g'ri HQ'ga
   * topshiradi. Ilgari bunday qatorlar `COURIER_SETTLED` da qotib qolardi va
   * `hq_to_market` (u `BRANCH_SETTLED` dan boshlanadi) ularni hech qachon
   * ko'rmasdi — ya'ni HQ sotuvlari uchun marketga hisob-kitob ledgeri abadiy
   * ochiq turardi (audit M1).
   */
  it('filialsiz (HQ) buyurtma kuryer topshirganda darhol BRANCH_SETTLED bo`ladi', async () => {
    const { service, store } = makeService([
      { order_id: '301', courier_id: '7', branch_id: null, courier_amount: 60 },
      { order_id: '302', courier_id: '7', branch_id: '10', courier_amount: 40 },
    ]);

    const res: any = await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 100,
      requester_id: '1',
    });

    expect(res.data.settled_order_ids).toEqual(['301', '302']);
    // Filialsiz — pul allaqachon HQ'da.
    expect(store[0].status).toBe(SettlementStatus.BRANCH_SETTLED);
    // Filialli — hali filialda, HQ'ga topshirilishi kerak.
    expect(store[1].status).toBe(SettlementStatus.COURIER_SETTLED);
  });

  it('WX-2: market ulushi 0 bo`lgan qator branch→HQ da darhol MARKET_SETTLED (bosh ofis → market da osilib qolmaydi); ulushli qator — BRANCH_SETTLED', async () => {
    const { service, store } = makeService([
      {
        order_id: '211',
        branch_id: '10',
        branch_amount: 30,
        market_amount: 0,
        status: SettlementStatus.COURIER_SETTLED,
      },
      {
        order_id: '212',
        branch_id: '10',
        branch_amount: 30,
        market_amount: 0.001,
        status: SettlementStatus.COURIER_SETTLED,
      },
      {
        order_id: '213',
        branch_id: '10',
        branch_amount: 30,
        market_amount: 25,
        status: SettlementStatus.COURIER_SETTLED,
      },
      // X737-5: kechiktirilgan E zanjir qatori (filial −E, market 0) — kredit.
      {
        order_id: '214',
        kind: 'extra_cost_chain',
        branch_id: '10',
        branch_amount: -5,
        market_amount: 0,
        status: SettlementStatus.COURIER_SETTLED,
      },
    ]);

    const res: any = await service.advanceSettlement({
      level: 'branch_to_hq',
      match_value: '10',
      amount: 85,
      requester_id: '1',
    });

    expect([...res.data.settled_order_ids].sort()).toEqual([
      '211',
      '212',
      '213',
      '214',
    ]);
    // 0 va tiyindan kichik (money2 → 0) — MARKET_SETTLED.
    expect(store[0].status).toBe(SettlementStatus.MARKET_SETTLED);
    expect(store[1].status).toBe(SettlementStatus.MARKET_SETTLED);
    expect(store[2].status).toBe(SettlementStatus.BRANCH_SETTLED);
    expect(store[3].status).toBe(SettlementStatus.MARKET_SETTLED);
    // X737-5: bosh ofis → market bosqichi ham (0 so'm) yopilgan deb belgilanadi.
    for (const index of [0, 1, 3]) {
      expect(store[index].hq_to_market_at).toBeInstanceOf(Date);
      expect(store[index].hq_to_market_by).toBe('1');
      expect(store[index].branch_to_hq_at).toBeInstanceOf(Date);
    }
    expect(store[2].hq_to_market_at ?? null).toBeNull();
  });

  it('advance branch→HQ only advances COURIER_SETTLED orders (state-only)', async () => {
    const { service, store, outbox } = makeService([
      {
        order_id: '201',
        branch_id: '10',
        branch_amount: 30,
        // WX-2: market ulushi > 0 (0 bo'lsa branch_to_hq darhol MARKET_SETTLED).
        market_amount: 20,
        status: SettlementStatus.COURIER_SETTLED,
      },
      {
        order_id: '202',
        branch_id: '10',
        branch_amount: 30,
        status: SettlementStatus.PENDING, // not yet courier-settled → skipped
      },
    ]);

    const res: any = await service.advanceSettlement({
      level: 'branch_to_hq',
      match_value: '10',
      amount: 100,
      requester_id: '1',
    });

    expect(res.data.settled_order_ids).toEqual(['201']);
    expect(store[0].status).toBe(SettlementStatus.BRANCH_SETTLED);
    // 202 was only PENDING (courier hasn't settled it) → untouched by branch→HQ.
    expect(store[1].status).toBe(SettlementStatus.PENDING);
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('strict FIFO: does NOT skip an older non-fitting order to settle a newer one', async () => {
    const { service, store } = makeService([
      { order_id: '101', courier_id: '7', courier_amount: 100 }, // oldest, too big
      { order_id: '102', courier_id: '7', courier_amount: 30 }, // newer, would fit
    ]);

    const res: any = await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 50, // covers 102 but NOT the older 101
      requester_id: '1',
    });

    // Strict oldest-first: 101 doesn't fit → STOP. 102 must NOT leapfrog it.
    expect(res.data.settled_order_ids).toEqual([]);
    expect(res.data.allocated).toBe(0);
    expect(res.data.leftover).toBe(50);
    expect(store[0].status).toBe(SettlementStatus.PENDING);
    expect(store[1].status).toBe(SettlementStatus.PENDING);
  });

  /**
   * ⭐ JONLI HOLAT (BeePost↔Elchi E2E, Andijon) — QO'SHIMCHA XARAJAT KREDITI.
   *
   * Kuryer kassasi: +30 000 +110 000 +70 000 = 210 000 kirim, so'ng BEKOR
   * qilingan buyurtmaga yozilgan −5 000 qo'shimcha xarajat → qoldiq 205 000.
   * Ledger esa 210 000 talab qilardi: FIFO birinchi ikkitasini yopib,
   * uchinchisiga AYNAN 5 000 so'm yetmay to'xtardi va buyurtma abadiy
   * PENDING bo'lib qotib qolardi. Endi bekor qilingan buyurtma daftarga
   * MANFIY (kredit) qator sifatida tushadi va lump-sum ustiga qo'shiladi.
   */
  it('⭐ bekor qilingan buyurtmaning extra_cost krediti FIFO`ni qotirmaydi', async () => {
    const { service, store } = makeService([
      {
        order_id: '401',
        courier_id: '7',
        branch_id: '10',
        courier_amount: 30000,
      },
      {
        order_id: '402',
        courier_id: '7',
        branch_id: '10',
        courier_amount: 110000,
      },
      {
        order_id: '403',
        courier_id: '7',
        branch_id: '10',
        courier_amount: 70000,
      },
      // Bekor qilingan buyurtma — faqat kredit oyog'i, eng OXIRGI qator.
      {
        order_id: '404',
        courier_id: '7',
        branch_id: '10',
        courier_amount: -5000,
      },
    ]);

    const res = (await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 205000, // kuryer kassasidagi haqiqiy qoldiq
      requester_id: '1',
    })) as AdvanceResult;

    // Uchala sotuv ham yopiladi; kredit kerak bo'lgan payt (403 dan oldin)
    // tortiladi, shuning uchun ro'yxatda 404 aynan 403 dan oldin turadi.
    expect(res.data.settled_order_ids).toEqual(['401', '402', '404', '403']);
    expect(res.data.allocated).toBe(205000);
    expect(res.data.leftover).toBe(0);
    for (const row of store) {
      expect(row.status).toBe(SettlementStatus.COURIER_SETTLED);
    }
  });

  /**
   * Kredit KECHIKTIRIB tortiladi: qisman to'lovda kerak bo'lmasa PENDING
   * bo'lib qoladi va keyingi to'lovda ishlatiladi. Aks holda u yo'qolib
   * ketadigan `leftover` ichida yonib ketardi va FIFO yana qotib qolardi.
   */
  it('kredit faqat KERAK bo`lganda sarflanadi (qisman to`lovda yonib ketmaydi)', async () => {
    const { service, store } = makeService([
      { order_id: '501', courier_id: '7', courier_amount: 100 },
      { order_id: '502', courier_id: '7', courier_amount: 50 },
      { order_id: '503', courier_id: '7', courier_amount: -20 },
    ]);

    const first = (await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 100,
      requester_id: '1',
    })) as AdvanceResult;
    expect(first.data.settled_order_ids).toEqual(['501']);
    // Kredit hali ishlatilmadi — 502 sig'masa ham u PENDING bo'lib qoladi.
    expect(store[2].status).toBe(SettlementStatus.PENDING);

    const second = (await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 30, // kassada qolgan haqiqiy summa (150 − 20 − 100)
      requester_id: '1',
    })) as AdvanceResult;
    expect(second.data.settled_order_ids).toEqual(['503', '502']);
    expect(second.data.allocated).toBe(30);
    // Filialsiz (HQ) qatorlar — kuryer topshirishi bilan darhol HQ'da.
    expect(store[1].status).toBe(SettlementStatus.BRANCH_SETTLED);
    expect(store[2].status).toBe(SettlementStatus.BRANCH_SETTLED);
  });

  it('kredit yetmasa hech narsa o`zgarmaydi — kredit sarflanmay qoladi', async () => {
    const { service, store } = makeService([
      { order_id: '601', courier_id: '7', courier_amount: 100 },
      { order_id: '602', courier_id: '7', courier_amount: -20 },
    ]);

    const res = (await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 50, // 50 + 20 = 70 < 100
      requester_id: '1',
    })) as AdvanceResult;

    expect(res.data.settled_order_ids).toEqual([]);
    expect(res.data.allocated).toBe(0);
    expect(store[0].status).toBe(SettlementStatus.PENDING);
    expect(store[1].status).toBe(SettlementStatus.PENDING);
  });

  it('legacy cashbox-posting settle* path is retired (throws) so it cannot double-debit', () => {
    const { service } = makeService([]);
    expect(() => service.settleCourierToBranch()).toThrow();
    expect(() => service.settleBranchToHq()).toThrow();
    expect(() => service.settleHqToMarket()).toThrow();
  });

  it('kargo qatorini zanjirdan ajratib provider_held da qaytaradi', async () => {
    const { service, settlementRepo } = makeService([]);
    const makeQb = (rows: any[]) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });
    settlementRepo.createQueryBuilder
      .mockReturnValueOnce(
        makeQb([
          { branch_id: '10', amount: '150000', provider_held: '0' },
          { branch_id: null, amount: '290000', provider_held: '200000' },
        ]),
      )
      .mockReturnValueOnce(makeQb([]));

    const response: any = await service.getFinancialBalanceSettlementSummary();

    expect(response.data.chain_receivable).toBe(240000);
    expect(response.data.hq_receivable).toBe(90000);
    expect(response.data.provider_held).toBe(200000);
  });

  it('summarizes the whole chain receivable — HQ rows (branch_id NULL) included', async () => {
    const { service, settlementRepo } = makeService([]);
    const makeQb = (rows: any[]) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });
    const branchQb = makeQb([
      { branch_id: '10', amount: '150000' },
      { branch_id: '11', amount: '50000' },
      // HQ sotuvi: `resolveSettlementBranchId` null qaytaradi. Ilgari bu qator
      // `branch_id IS NOT NULL` filtri bilan qirqilardi va HQ kuryerlaridagi
      // pul kompaniya holatidan butunlay tushib qolardi (audit M1).
      { branch_id: null, amount: '90000' },
    ]);
    const marketQb = makeQb([
      { market_id: '20', amount: '120000' },
      { market_id: '21', amount: '30000' },
    ]);
    settlementRepo.createQueryBuilder
      .mockReturnValueOnce(branchQb)
      .mockReturnValueOnce(marketQb);

    const response: any = await service.getFinancialBalanceSettlementSummary();

    expect(response.data).toEqual({
      chain_receivable: 290000,
      branch_receivable: 200000,
      hq_receivable: 90000,
      market_payable: 150000,
      branches: [
        { branch_id: '10', amount: 150000 },
        { branch_id: '11', amount: 50000 },
      ],
      markets: [
        { market_id: '20', amount: 120000 },
        { market_id: '21', amount: 30000 },
      ],
    });
    // Filtr olib tashlangani tasdiqlanadi: endi branch_id bo'yicha shart yo'q.
    expect(branchQb.andWhere).not.toHaveBeenCalledWith(
      'settlement.branch_id IS NOT NULL',
    );
    expect(branchQb.andWhere).toHaveBeenCalledWith(
      'settlement.status IN (:...statuses)',
      {
        statuses: [SettlementStatus.PENDING, SettlementStatus.COURIER_SETTLED],
      },
    );
    expect(marketQb.andWhere).toHaveBeenCalledWith(
      'settlement.status IN (:...statuses)',
      {
        statuses: [
          SettlementStatus.PENDING,
          SettlementStatus.COURIER_SETTLED,
          SettlementStatus.BRANCH_SETTLED,
        ],
      },
    );
  });
});

/**
 * TAQSIMLANMAGAN QOLDIQ SAQLANADI (`order_settlement_carry`) — E2E 30-09.
 *
 * Filial 760 000 topshirdi, FIFO butun buyurtmalarni yopdi (235 000 + 140 000
 * + 290 000 = 665 000), navbatdagi 235 000 lik buyurtma sig'madi. Ilgari
 * qolgan 95 000 tashlab yuborilardi: balans uni ham MAIN'da, ham zanjir
 * qarzida sanab +95 000 soxta holat ko'rsatdi, buyurtma esa abadiy qotdi.
 */
describe('OrderSettlementService — taqsimlanmagan qoldiq (carry)', () => {
  /**
   * `lookup` — HQ id manbasi (OrderLookupService.getHqBranchId). Berilmasa
   * servis 3 argument bilan quriladi (HQ noma'lum, C10 dan oldingi tartib).
   */
  function makeCarryService(
    rows: Partial<OrderSettlement>[],
    carries: Partial<OrderSettlementCarry>[] = [],
    lookup?: { getHqBranchId: jest.Mock },
  ) {
    const store = rows.map((r, i) => ({
      id: String(i + 1),
      status: SettlementStatus.PENDING,
      courier_amount: 0,
      branch_amount: 0,
      market_amount: 0,
      isDeleted: false,
      ...r,
    })) as OrderSettlement[];
    const carryStore = carries.map((c, i) => ({
      id: String(i + 1),
      branch_id: null,
      amount: 0,
      isDeleted: false,
      ...c,
    })) as OrderSettlementCarry[];

    const matches = (row: any, where: any) =>
      Object.entries(where ?? {}).every(([k, v]) => row[k] === v);

    const settlementRepo = {
      find: jest.fn((opts: any) =>
        store
          .filter((row) => matches(row, opts?.where))
          .sort((a, b) => Number(a.id) - Number(b.id)),
      ),
      findOne: jest.fn(
        (opts: any) => store.find((row) => matches(row, opts?.where)) ?? null,
      ),
      update: jest.fn((criteria: any, patch: any) => {
        const row = store.find((r) => r.id === criteria.id);
        if (row) Object.assign(row, patch);
        return { affected: row ? 1 : 0 };
      }),
      createQueryBuilder: jest.fn(),
    };

    const carryRepo = {
      createQueryBuilder: jest.fn(() => {
        let values: any = null;
        const qb: any = {
          insert: () => qb,
          values: (v: any) => {
            values = v;
            return qb;
          },
          orIgnore: () => qb,
          execute: () => {
            const exists = carryStore.some(
              (c) => c.level === values.level && c.party_id === values.party_id,
            );
            if (!exists) {
              carryStore.push({
                id: String(carryStore.length + 1),
                isDeleted: false,
                ...values,
              });
            }
            return Promise.resolve({});
          },
        };
        return qb;
      }),
      findOne: jest.fn(
        (opts: any) => carryStore.find((c) => matches(c, opts?.where)) ?? null,
      ),
      find: jest.fn((opts: any) =>
        carryStore.filter((c) => matches(c, opts?.where)),
      ),
      update: jest.fn((criteria: any, patch: any) => {
        const row = carryStore.find((c) => c.id === criteria.id);
        if (row) Object.assign(row, patch);
        return { affected: row ? 1 : 0 };
      }),
    };

    const repoFor = (entity: unknown) =>
      entity === OrderSettlementCarry ? carryRepo : settlementRepo;
    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager: { getRepository: jest.fn(repoFor) },
    };
    const dataSource = {
      options: { schema: 'order_schema' },
      createQueryRunner: jest.fn(() => queryRunner),
      query: jest.fn().mockResolvedValue([{ t: 'order_settlement_carry' }]),
      getRepository: jest.fn(repoFor),
    };

    const service = new OrderSettlementService(
      dataSource as any,
      settlementRepo as any,
      {} as any,
      lookup as any,
    );
    const carryOf = (level: string, party: string) =>
      Number(
        carryStore.find((c) => c.level === level && c.party_id === party)
          ?.amount ?? 0,
      );
    return {
      service,
      store,
      carryStore,
      carryOf,
      settlementRepo,
      carryRepo,
      dataSource,
    };
  }

  /** HQ = '1' deb javob beradigan OrderLookupService dubli. */
  const hqLookup = (hqId: string | null = '1') => ({
    getHqBranchId: jest.fn().mockResolvedValue(hqId),
  });

  const e2eBranchRows = (): Partial<OrderSettlement>[] => [
    {
      order_id: 'O1',
      branch_id: '14',
      market_id: '191',
      status: SettlementStatus.COURIER_SETTLED,
      branch_amount: 235000,
    },
    {
      order_id: 'O3',
      branch_id: '14',
      market_id: '191',
      status: SettlementStatus.COURIER_SETTLED,
      branch_amount: 140000,
    },
    {
      order_id: 'O6',
      branch_id: '14',
      market_id: '191',
      status: SettlementStatus.COURIER_SETTLED,
      branch_amount: 290000,
    },
    {
      order_id: 'O5',
      branch_id: '14',
      market_id: '191',
      status: SettlementStatus.COURIER_SETTLED,
      branch_amount: 235000,
      // WX-2: market ulushi > 0 (0 bo'lsa branch_to_hq darhol MARKET_SETTLED).
      market_amount: 200000,
    },
  ];

  it('⭐ E2E: 760 000 dan 95 000 qoldiq SAQLANADI va keyingi to`lovda O5 ni yopadi', async () => {
    const { service, store, carryOf } = makeCarryService(e2eBranchRows());

    const first = (await service.advanceSettlement({
      level: 'branch_to_hq',
      match_value: '14',
      amount: 760000,
    })) as any;
    expect(first.data.settled_order_ids).toEqual(['O1', 'O3', 'O6']);
    expect(first.data.allocated).toBe(665000);
    expect(first.data.leftover).toBe(95000);
    expect(carryOf('branch_to_hq', '14')).toBe(95000);
    expect(store[3].status).toBe(SettlementStatus.COURIER_SETTLED);
    // Ichki kaskad ma'lumoti javobga chiqmaydi.
    expect(first.data.touched).toBeUndefined();

    // Menejer qolgan 140 000 ni topshiradi: 140 000 + 95 000 = 235 000.
    const second = (await service.advanceSettlement({
      level: 'branch_to_hq',
      match_value: '14',
      amount: 140000,
    })) as any;
    expect(second.data.settled_order_ids).toEqual(['O5']);
    expect(store[3].status).toBe(SettlementStatus.BRANCH_SETTLED);
    expect(carryOf('branch_to_hq', '14')).toBe(0);
  });

  it('qoldiq bitta tomonga bog`liq — boshqa filialning to`loviga qo`shilmaydi', async () => {
    const { service, carryOf } = makeCarryService(
      [
        {
          order_id: 'X1',
          branch_id: '15',
          status: SettlementStatus.COURIER_SETTLED,
          branch_amount: 100000,
        },
      ],
      [{ level: 'branch_to_hq', party_id: '14', amount: 95000 }],
    );

    const res = (await service.advanceSettlement({
      level: 'branch_to_hq',
      match_value: '15',
      amount: 50000,
    })) as any;
    expect(res.data.settled_order_ids).toEqual([]);
    expect(carryOf('branch_to_hq', '14')).toBe(95000);
    expect(carryOf('branch_to_hq', '15')).toBe(50000);
  });

  it('⭐ kaskad: filial oldinroq topshirgan qoldiq kuryer pul bergan zahoti qo`llanadi', async () => {
    const { service, store, carryOf } = makeCarryService(
      [
        {
          order_id: 'K1',
          courier_id: '199',
          branch_id: '14',
          market_id: '191',
          courier_amount: 235000,
          branch_amount: 235000,
          // WX-2: market ulushi > 0 (0 bo'lsa branch_to_hq darhol MARKET_SETTLED).
          market_amount: 200000,
        },
      ],
      [{ level: 'branch_to_hq', party_id: '14', amount: 235000 }],
    );

    await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '199',
      amount: 235000,
    });

    // Kuryer → filial, keyin filialning kutib turgan qoldig'i bilan → HQ.
    expect(store[0].status).toBe(SettlementStatus.BRANCH_SETTLED);
    expect(carryOf('branch_to_hq', '14')).toBe(0);
    expect(carryOf('courier_to_branch', '199')).toBe(0);
  });

  it('kuryer qoldig`iga kuryerning filiali yoziladi (HQ kuryerida NULL)', async () => {
    const { service, carryStore } = makeCarryService([
      {
        order_id: 'H1',
        courier_id: '7',
        branch_id: null,
        courier_amount: 60000,
      },
      {
        order_id: 'B1',
        courier_id: '8',
        branch_id: '14',
        courier_amount: 60000,
      },
    ]);

    await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '7',
      amount: 20000,
    });
    await service.advanceSettlement({
      level: 'courier_to_branch',
      match_value: '8',
      amount: 20000,
    });

    const byParty = (p: string) => carryStore.find((c) => c.party_id === p);
    expect(byParty('7')).toMatchObject({ amount: 20000, branch_id: null });
    expect(byParty('8')).toMatchObject({ amount: 20000, branch_id: '14' });
  });

  it('⭐ moliyaviy balans qoldiqni AYIRADI (filial va HQ kuryeri; filial kuryeri emas)', async () => {
    const { service, settlementRepo } = makeCarryService(
      [],
      [
        { level: 'branch_to_hq', party_id: '14', amount: 95000 },
        {
          level: 'courier_to_branch',
          party_id: '7',
          branch_id: null,
          amount: 50000,
        },
        {
          level: 'courier_to_branch',
          party_id: '8',
          branch_id: '14',
          amount: 30000,
        },
        { level: 'hq_to_market', party_id: '191', amount: 220000 },
      ],
    );
    const makeQb = (rows: any[]) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });
    settlementRepo.createQueryBuilder
      .mockReturnValueOnce(
        makeQb([
          { branch_id: '14', amount: '235000' },
          { branch_id: null, amount: '90000' },
        ]),
      )
      .mockReturnValueOnce(makeQb([{ market_id: '191', amount: '220000' }]));

    const response: any = await service.getFinancialBalanceSettlementSummary();

    // Filial: 235 000 − 95 000; HQ: 90 000 − 50 000 (HQ kuryeri). Filial
    // kuryerining 30 000 qoldig'i zanjirga tegmaydi — naqd hali filialda.
    expect(response.data.branches).toEqual([
      { branch_id: '14', amount: 140000 },
    ]);
    expect(response.data.hq_receivable).toBe(40000);
    expect(response.data.chain_receivable).toBe(180000);
    expect(response.data.market_payable).toBe(0);
  });

  it('menejer paneli: berilishi/olinishi kerak qoldiqni hisobga oladi', async () => {
    const { service, settlementRepo } = makeCarryService(
      [],
      [
        { level: 'branch_to_hq', party_id: '14', amount: 95000 },
        {
          level: 'courier_to_branch',
          party_id: '199',
          branch_id: '14',
          amount: 30000,
        },
      ],
    );
    const qbWith = (amount: string) => ({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ amount }),
    });
    settlementRepo.createQueryBuilder
      .mockReturnValueOnce(qbWith('235000'))
      .mockReturnValueOnce(qbWith('100000'));

    const response: any = await service.getBranchSettlementSummary({
      branch_id: '14',
      courier_ids: ['199'],
    });

    expect(response.data.branch_payable).toBe(140000);
    expect(response.data.courier_receivable).toBe(70000);
  });

  it('jadval yo`q bo`lsa (migratsiya ishlamagan) — eski tartib, xato yo`q', async () => {
    const { service, store } = makeCarryService(e2eBranchRows());
    (service as any).dataSource.query = jest
      .fn()
      .mockResolvedValue([{ t: null }]);

    const res = (await service.advanceSettlement({
      level: 'branch_to_hq',
      match_value: '14',
      amount: 760000,
    })) as any;
    expect(res.data.settled_order_ids).toEqual(['O1', 'O3', 'O6']);
    expect(res.data.leftover).toBe(95000);
    expect(store[3].status).toBe(SettlementStatus.COURIER_SETTLED);
  });

  /**
   * C10 — 2026-09-30 REGRESSIYASI. HQ sotuvlarida `branch_id` NULL yoziladi,
   * shuning uchun HQ'ning 'branch' kassasidan (eski HQ menejeri) qilingan
   * branch-to-main FIFO'da hech narsani yopmaydi va BUTUN summa HQ nomiga
   * `branch_to_hq` qoldig'i bo'lib yozilardi. Yig'indilar uni filial qarzidan
   * ayirib, moliyaviy balansni sun'iy og'dirardi.
   */
  describe('C10 — HQ nomidagi `branch_to_hq` qoldig`i', () => {
    it('DI: HQ manbai (OrderLookupService) Nest konteynerida inject qilinadi', async () => {
      const lookup = hqLookup('1');
      const moduleRef = await Test.createTestingModule({
        providers: [
          OrderSettlementService,
          { provide: DataSource, useValue: {} },
          { provide: getRepositoryToken(OrderSettlement), useValue: {} },
          { provide: 'FINANCE', useValue: {} },
          { provide: OrderLookupService, useValue: lookup },
        ],
      }).compile();

      const service = moduleRef.get(OrderSettlementService);

      expect((service as any).lookup).toBe(lookup);
    });

    it('HQ tomoniga qoldiq SAQLANMAYDI: qoldiqdan oldingidek leftover qaytadi', async () => {
      const lookup = hqLookup('1');
      const { service, carryStore, carryRepo } = makeCarryService(
        [],
        [],
        lookup,
      );

      const res = (await service.advanceSettlement({
        level: 'branch_to_hq',
        match_value: '1',
        amount: 500000,
      })) as any;

      expect(res.data).toEqual({
        settled_order_ids: [],
        allocated: 0,
        leftover: 500000,
      });
      // Qoldiq qatori na yaratiladi, na yangilanadi.
      expect(carryStore).toHaveLength(0);
      expect(carryRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(carryRepo.update).not.toHaveBeenCalled();
      expect(lookup.getHqBranchId).toHaveBeenCalled();
    });

    it('HQ nomidagi ESKI qoldiq to`lovga qo`shilmaydi va o`zgarmaydi; FIFO esa ishlaydi', async () => {
      const { service, store, carryOf } = makeCarryService(
        [
          {
            // HQ id bilan yozilgan qator (sotuv paytida HQ aniqlanmagan).
            order_id: 'Q1',
            branch_id: '1',
            market_id: '191',
            status: SettlementStatus.COURIER_SETTLED,
            branch_amount: 450000,
            // WX-2: market ulushi > 0 (0 bo'lsa branch_to_hq darhol MARKET_SETTLED).
            market_amount: 400000,
          },
        ],
        [{ level: 'branch_to_hq', party_id: '1', amount: 300000 }],
        hqLookup('1'),
      );

      // Eski tartibda 200 000 + 300 000 qoldiq Q1 ni yopardi.
      const first = (await service.advanceSettlement({
        level: 'branch_to_hq',
        match_value: '1',
        amount: 200000,
      })) as any;
      expect(first.data.settled_order_ids).toEqual([]);
      expect(first.data.leftover).toBe(200000);
      expect(store[0].status).toBe(SettlementStatus.COURIER_SETTLED);
      expect(carryOf('branch_to_hq', '1')).toBe(300000);

      // Butun qatorni qoplagan to'lov uni odatdagidek yopadi, ortig'i
      // qoldiq bo'lib saqlanmaydi.
      const second = (await service.advanceSettlement({
        level: 'branch_to_hq',
        match_value: '1',
        amount: 500000,
      })) as any;
      expect(second.data.settled_order_ids).toEqual(['Q1']);
      expect(second.data.allocated).toBe(450000);
      expect(second.data.leftover).toBe(50000);
      expect(store[0].status).toBe(SettlementStatus.BRANCH_SETTLED);
      expect(carryOf('branch_to_hq', '1')).toBe(300000);
    });

    it('oddiy filial qoldig`i HQ aniqlangan holatda ham saqlanadi (regressiya yo`q)', async () => {
      const { service, carryOf } = makeCarryService(
        e2eBranchRows(),
        [],
        hqLookup('1'),
      );

      const res = (await service.advanceSettlement({
        level: 'branch_to_hq',
        match_value: '14',
        amount: 760000,
      })) as any;

      expect(res.data.leftover).toBe(95000);
      expect(carryOf('branch_to_hq', '14')).toBe(95000);
    });

    it.each([
      ['null qaytardi', { getHqBranchId: jest.fn().mockResolvedValue(null) }],
      [
        'xato berdi',
        { getHqBranchId: jest.fn().mockRejectedValue(new Error('down')) },
      ],
      ['lookup yo`q', undefined],
    ])(
      'HQ aniqlanmasa (%s) — tomon HQ deb taxmin qilinmaydi, qoldiq avvalgidek saqlanadi',
      async (_label, lookup) => {
        const { service, carryOf } = makeCarryService([], [], lookup);

        const res = (await service.advanceSettlement({
          level: 'branch_to_hq',
          match_value: '1',
          amount: 500000,
        })) as any;

        expect(res.data.leftover).toBe(500000);
        expect(carryOf('branch_to_hq', '1')).toBe(500000);
      },
    );

    it('HQ so`rovi osilib qolsa — 3 s dan keyin "noma`lum" deb davom etadi (advance to`xtab qolmaydi)', async () => {
      jest.useFakeTimers();
      try {
        const { service, carryOf } = makeCarryService([], [], {
          // Sovuq kesh + branch-service javob bermayapti.
          getHqBranchId: jest.fn(() => new Promise<string>(() => undefined)),
        });

        const pending = service.advanceSettlement({
          level: 'branch_to_hq',
          match_value: '1',
          amount: 500000,
        });
        await jest.advanceTimersByTimeAsync(3000);
        const res = (await pending) as any;

        expect(res.data.leftover).toBe(500000);
        expect(carryOf('branch_to_hq', '1')).toBe(500000);
      } finally {
        jest.useRealTimers();
      }
    });

    it('kaskad: kuryer to`lovi HQ nomidagi eski qoldiqni qo`llamaydi', async () => {
      const { service, store, carryOf } = makeCarryService(
        [
          {
            order_id: 'K9',
            courier_id: '263',
            branch_id: '1',
            market_id: '191',
            courier_amount: 235000,
            branch_amount: 235000,
          },
        ],
        [{ level: 'branch_to_hq', party_id: '1', amount: 235000 }],
        hqLookup('1'),
      );

      await service.advanceSettlement({
        level: 'courier_to_branch',
        match_value: '263',
        amount: 235000,
      });

      // Filial '14' bo'lganda bu qator BRANCH_SETTLED bo'lardi (yuqoridagi
      // kaskad testi); HQ nomidagi qoldiq esa haqiqiy naqd emas.
      expect(store[0].status).toBe(SettlementStatus.COURIER_SETTLED);
      expect(carryOf('branch_to_hq', '1')).toBe(235000);
    });

    const makeSummaryQb = (rows: any[]) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });
    const hqAndBranchCarries = [
      { level: 'branch_to_hq', party_id: '14', amount: 95000 },
      { level: 'branch_to_hq', party_id: '1', amount: 400000 },
    ];

    it('moliyaviy balans HQ nomidagi qoldiqni hisobga olmaydi', async () => {
      const lookup = hqLookup('1');
      const { service, settlementRepo } = makeCarryService(
        [],
        hqAndBranchCarries,
        lookup,
      );
      settlementRepo.createQueryBuilder
        .mockReturnValueOnce(
          makeSummaryQb([
            { branch_id: '14', amount: '235000' },
            { branch_id: null, amount: '90000' },
          ]),
        )
        .mockReturnValueOnce(makeSummaryQb([]));

      const response: any =
        await service.getFinancialBalanceSettlementSummary();

      // Ilgari: branches ga { branch_id: '1', amount: -400000 } qo'shilib,
      // branch_receivable −260 000 bo'lardi.
      expect(response.data.branches).toEqual([
        { branch_id: '14', amount: 140000 },
      ]);
      expect(response.data.branch_receivable).toBe(140000);
      expect(response.data.hq_receivable).toBe(90000);
      expect(response.data.chain_receivable).toBe(230000);
      expect(lookup.getHqBranchId).toHaveBeenCalled();
    });

    it('moliyaviy balans: HQ aniqlanmasa qoldiq avvalgidek ayiriladi', async () => {
      const { service, settlementRepo } = makeCarryService(
        [],
        hqAndBranchCarries,
        hqLookup(null),
      );
      settlementRepo.createQueryBuilder
        .mockReturnValueOnce(
          makeSummaryQb([{ branch_id: '14', amount: '235000' }]),
        )
        .mockReturnValueOnce(makeSummaryQb([]));

      const response: any =
        await service.getFinancialBalanceSettlementSummary();

      expect(response.data.branches).toEqual([
        { branch_id: '14', amount: 140000 },
        { branch_id: '1', amount: -400000 },
      ]);
    });

    it('moliyaviy balans: `branch_to_hq` qoldig`i bo`lmasa HQ so`ralmaydi', async () => {
      const lookup = hqLookup('1');
      const { service, settlementRepo } = makeCarryService(
        [],
        [{ level: 'hq_to_market', party_id: '191', amount: 1000 }],
        lookup,
      );
      settlementRepo.createQueryBuilder
        .mockReturnValueOnce(makeSummaryQb([]))
        .mockReturnValueOnce(makeSummaryQb([]));

      await service.getFinancialBalanceSettlementSummary();

      expect(lookup.getHqBranchId).not.toHaveBeenCalled();
    });

    it('filial yig`indisi: HQ o`z qoldig`ini ayirmaydi, oddiy filial ayiradi', async () => {
      const { service, settlementRepo } = makeCarryService(
        [],
        hqAndBranchCarries,
        hqLookup('1'),
      );
      const qbWith = (amount: string) => ({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ amount }),
      });
      // courier_ids bo'sh — har chaqiruvda faqat filial summasi so'raladi.
      settlementRepo.createQueryBuilder
        .mockReturnValueOnce(qbWith('50000'))
        .mockReturnValueOnce(qbWith('235000'));

      const hq: any = await service.getBranchSettlementSummary({
        branch_id: '1',
        courier_ids: [],
      });
      const branch: any = await service.getBranchSettlementSummary({
        branch_id: '14',
        courier_ids: [],
      });

      expect(hq.data.branch_payable).toBe(50000);
      expect(branch.data.branch_payable).toBe(140000);
    });
  });

  /**
   * B4 — `order.settlement.courier_scope`. Superadmin/admin kuryerdan pulni
   * MAIN'ga olishidan oldin gateway kuryerda filialga tegishli PENDING qator
   * yo'qligini shu bilan tekshiradi (aks holda FIFO filial qatorini
   * COURIER_SETTLED qiladi, naqd esa MAIN'da bo'ladi).
   */
  describe('B4 — kuryer savdosi HQ / filial kesimida', () => {
    const makeScopeQb = (rows: any[]) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });
    const zeros = {
      hq_pending_count: 0,
      hq_pending_amount: 0,
      branch_pending_count: 0,
      branch_pending_amount: 0,
      branch_ids: [],
      carry_amount: 0,
    };

    it('bitta GROUP BY: faqat PENDING va o`chirilmagan qatorlar, HQ/filial ajratiladi, qoldiq qo`shiladi', async () => {
      const { service, settlementRepo } = makeCarryService(
        [],
        [
          {
            level: 'courier_to_branch',
            party_id: '263',
            branch_id: null,
            amount: 15000,
          },
          // Boshqa kuryer va boshqa bo'g'in qoldiqlari hisobga kirmaydi.
          { level: 'courier_to_branch', party_id: '999', amount: 70000 },
          { level: 'branch_to_hq', party_id: '263', amount: 5000 },
        ],
      );
      const qb = makeScopeQb([
        { branch_id: null, count: '3', amount: '240000' },
        { branch_id: '15', count: '2', amount: '90000' },
        // Kredit (manfiy oyoq) — summa ishorali, qirqilmaydi.
        { branch_id: '16', count: '1', amount: '-5000' },
      ]);
      settlementRepo.createQueryBuilder.mockReturnValueOnce(qb);

      const res: any = await service.getCourierSettlementScope({
        courier_id: '263',
      });

      expect(res.data).toEqual({
        hq_pending_count: 3,
        hq_pending_amount: 240000,
        branch_pending_count: 3,
        branch_pending_amount: 85000,
        branch_ids: ['15', '16'],
        carry_amount: 15000,
      });
      expect(settlementRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(qb.where).toHaveBeenCalledWith(
        'settlement.isDeleted = :isDeleted',
        { isDeleted: false },
      );
      expect(qb.andWhere).toHaveBeenCalledWith('settlement.status = :status', {
        status: SettlementStatus.PENDING,
      });
      expect(qb.andWhere).toHaveBeenCalledWith(
        'settlement.courier_id = :courierId',
        { courierId: '263' },
      );
      expect(qb.addSelect).toHaveBeenCalledWith(
        'COALESCE(SUM(settlement.courier_amount), 0)',
        'amount',
      );
      expect(qb.groupBy).toHaveBeenCalledWith('settlement.branch_id');
      expect(qb.groupBy).toHaveBeenCalledTimes(1);
    });

    it('faqat HQ qatorlari — filial qismi nol (superadmin qabul qila oladi)', async () => {
      const { service, settlementRepo } = makeCarryService([]);
      settlementRepo.createQueryBuilder.mockReturnValueOnce(
        makeScopeQb([{ branch_id: null, count: '2', amount: '150000' }]),
      );

      const res: any = await service.getCourierSettlementScope({
        courier_id: '263',
      });

      expect(res.data).toEqual({
        ...zeros,
        hq_pending_count: 2,
        hq_pending_amount: 150000,
      });
    });

    it('bo`sh id — nollar, so`rov yuborilmaydi', async () => {
      const { service, settlementRepo } = makeCarryService([]);

      const res: any = await service.getCourierSettlementScope({
        courier_id: '  ',
      });

      expect(res.data).toEqual(zeros);
      expect(settlementRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('raqam bo`lmagan id — 400, so`rov yuborilmaydi', async () => {
      const { service, settlementRepo } = makeCarryService([]);

      const error = await service
        .getCourierSettlementScope({ courier_id: 'abc' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toMatchObject({
        statusCode: 400,
      });
      expect(settlementRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('qoldiq jadvali yo`q bo`lsa — carry 0, xato yo`q', async () => {
      const { service, settlementRepo, dataSource } = makeCarryService(
        [],
        [{ level: 'courier_to_branch', party_id: '263', amount: 15000 }],
      );
      dataSource.query.mockResolvedValue([{ t: null }]);
      settlementRepo.createQueryBuilder.mockReturnValueOnce(makeScopeQb([]));

      const res: any = await service.getCourierSettlementScope({
        courier_id: '263',
      });

      expect(res.data).toEqual(zeros);
    });
  });
});
