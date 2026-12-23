import { SettlementStatus } from '@app/common';
import {
  deferredChainDebitBlocker,
  deferredChainRowDebits,
  sumDeferredChainLedger,
} from './deferred-chain-rollback';

/**
 * Ega 2026-12-23 — ishlatilgan kechiktirilgan E zanjirining teskari yozuvi
 * (toza funksiyalar). To'liq oqim `order-service.rollback-rules.D1D4.pg.spec`
 * va `order-service.extra-cost-deferred.pg.spec` da.
 */
describe('deferred-chain-rollback', () => {
  const row = (
    status: SettlementStatus,
    over: Partial<{
      courier_id: string | null;
      branch_id: string | null;
      courier_amount: number;
      branch_amount: number;
    }> = {},
  ) => ({
    status,
    courier_id: '301',
    branch_id: '77',
    courier_amount: -20000,
    branch_amount: -20000,
    ...over,
  });

  describe('deferredChainRowDebits', () => {
    it('boshlang`ich holatda — qarz yo`q', () => {
      expect(
        deferredChainRowDebits(
          row(SettlementStatus.PENDING),
          SettlementStatus.PENDING,
        ),
      ).toEqual({ courier: null, branch: null });
    });

    it('kuryer bo`g`inidan o`tgan — faqat kuryer qarzi', () => {
      expect(
        deferredChainRowDebits(
          row(SettlementStatus.COURIER_SETTLED),
          SettlementStatus.PENDING,
        ),
      ).toEqual({
        courier: { courierId: '301', branchId: '77', amount: -20000 },
        branch: null,
      });
    });

    it('filial bo`g`inidan ham o`tgan — kuryer + filial qarzi', () => {
      expect(
        deferredChainRowDebits(
          row(SettlementStatus.MARKET_SETTLED),
          SettlementStatus.PENDING,
        ),
      ).toEqual({
        courier: { courierId: '301', branchId: '77', amount: -20000 },
        branch: { branchId: '77', amount: -20000 },
      });
    });

    it('filial/menejer sotuvi (start COURIER_SETTLED) — faqat filial qarzi', () => {
      expect(
        deferredChainRowDebits(
          row(SettlementStatus.BRANCH_SETTLED, { courier_amount: 0 }),
          SettlementStatus.COURIER_SETTLED,
        ),
      ).toEqual({ courier: null, branch: { branchId: '77', amount: -20000 } });
    });

    it('HQ kuryeri (branch_id yo`q) — filial bo`g`ini yo`q', () => {
      expect(
        deferredChainRowDebits(
          row(SettlementStatus.MARKET_SETTLED, { branch_id: null }),
          SettlementStatus.PENDING,
        ),
      ).toEqual({
        courier: { courierId: '301', branchId: '', amount: -20000 },
        branch: null,
      });
    });

    it.each([
      [
        'holat boshlang`ichdan orqada',
        row(SettlementStatus.PENDING),
        SettlementStatus.COURIER_SETTLED,
      ],
      ['noma`lum holat', row('weird' as SettlementStatus), 'pending'],
      [
        'musbat oyoq',
        row(SettlementStatus.COURIER_SETTLED, { courier_amount: 5 }),
        SettlementStatus.PENDING,
      ],
      [
        'kuryersiz kuryer oyog`i',
        row(SettlementStatus.COURIER_SETTLED, { courier_id: null }),
        SettlementStatus.PENDING,
      ],
    ])('%s — null (avtomatik emas)', (_name, r, start) => {
      expect(deferredChainRowDebits(r, start)).toBeNull();
    });
  });

  it('sumDeferredChainLedger — tiyinda jamlaydi, nollarni tashlaydi', () => {
    expect(
      sumDeferredChainLedger([
        {
          courier: { courierId: '301', branchId: '77', amount: -0.1 },
          branch: { branchId: '77', amount: -0.2 },
        },
        {
          courier: { courierId: '301', branchId: '77', amount: -0.2 },
          branch: null,
        },
        {
          courier: { courierId: '302', branchId: '77', amount: 0 },
          branch: { branchId: '78', amount: 0 },
        },
      ]),
    ).toEqual({
      courierDebits: [{ courierId: '301', branchId: '77', amount: -0.3 }],
      branchDebits: [{ branchId: '77', amount: -0.2 }],
    });
  });

  describe('deferredChainDebitBlocker', () => {
    const base = {
      debits: [{ courierId: '301', branchId: '77', amount: -20000 }],
      courierBranchOf: () => '77',
      courierCarryOf: () => ({ branchId: '77', amount: 5000 }),
      hqBranchId: '1',
      carryTablePresent: true,
    };

    it('shu filialda — to`siq yo`q', () => {
      expect(deferredChainDebitBlocker(base)).toBeNull();
    });

    it('qarz yo`q — to`siq yo`q', () => {
      expect(
        deferredChainDebitBlocker({
          ...base,
          carryTablePresent: false,
          debits: [],
        }),
      ).toBeNull();
    });

    it.each([
      [
        'qoldiq jadvali yo`q',
        { carryTablePresent: false },
        /jadvali topilmadi/,
      ],
      [
        'kuryer boshqa filialda',
        { courierBranchOf: () => '78' },
        /boshqa filialda/,
      ],
      [
        'kuryerda boshqa filial qoldig`i',
        { courierCarryOf: () => ({ branchId: '78', amount: -1 }) },
        /boshqa filialga tegishli qoldiq/,
      ],
      [
        'qator bosh ofisga yozilgan',
        {
          debits: [{ courierId: '301', branchId: '1', amount: -20000 }],
          courierBranchOf: () => '1',
        },
        /bosh ofisga yozilgan/,
      ],
      [
        'HQ kuryeri endi HQ emas',
        {
          debits: [{ courierId: '301', branchId: '', amount: -20000 }],
          courierBranchOf: () => '77',
        },
        /bosh ofis kuryeri emas/,
      ],
    ])('%s — rad', (_name, over, message) => {
      const blocker = deferredChainDebitBlocker({ ...base, ...over });
      expect(blocker).toMatch(message);
      // Kuryer va menejer ham ko'radi — market to'lovi tilga olinmaydi.
      expect(blocker).not.toMatch(/market/i);
    });

    it('boshqa filialdagi NOL qoldiq to`smaydi', () => {
      expect(
        deferredChainDebitBlocker({
          ...base,
          courierCarryOf: () => ({ branchId: '78', amount: 0 }),
        }),
      ).toBeNull();
    });

    it('HQ kuryeri HQ da — to`siq yo`q', () => {
      expect(
        deferredChainDebitBlocker({
          ...base,
          debits: [{ courierId: '301', branchId: '', amount: -20000 }],
          courierBranchOf: () => '1',
          courierCarryOf: () => ({ branchId: null, amount: -100 }),
        }),
      ).toBeNull();
    });
  });
});
