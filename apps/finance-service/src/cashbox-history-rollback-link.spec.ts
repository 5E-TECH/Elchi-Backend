import { EXTRA_COST_ROLLBACK_COMMENT } from '@app/common/finance/extra-cost-ledger';
import {
  matchRollbackReversals,
  rollbackKindOf,
  type RollbackLinkRow,
} from './cashbox-history-rollback-link';
import { FinanceServiceService } from './finance-service.service';

const row = (
  id: string,
  source_type: string,
  operation_type: 'income' | 'expense',
  amount: number,
  iso: string,
  comment: string | null = null,
): RollbackLinkRow => ({
  id,
  source_type,
  operation_type,
  amount,
  comment,
  created_at: new Date(`${iso}+05:00`),
});

describe('cashbox-history-rollback-link (ega 2026-12-07, #7175)', () => {
  it('prod #7175 market kassasi: −765 000 qaytarish 01.12 dagi +765 000 sotuvni bekor qilgan', () => {
    const rows = [
      row(
        '6763',
        'sell',
        'income',
        765000,
        '2026-12-01T21:17:44',
        'Menejer tezkor amal orqali sotildi deb yakunladi',
      ),
      row(
        '8485',
        'correction',
        'expense',
        765000,
        '2026-12-03T19:52:06',
        '[ROLLBACK] Menejer tezkor amal orqali sotildi deb yakunladi',
      ),
      row(
        '8487',
        'sell',
        'income',
        365000,
        '2026-12-03T19:52:39',
        '!!! Buyurtma arzonroqqa sotildi!',
      ),
    ];
    const links = matchRollbackReversals(rows);
    expect([...links.entries()]).toEqual([['8485', '6763']]);
  });

  it("ikki marta sotib-qaytarish: har qaytarish o'zidan oldingi oxirgi sotuvni oladi", () => {
    const rows = [
      row('1', 'sell', 'income', 100, '2026-12-01T10:00:00'),
      row(
        '2',
        'correction',
        'expense',
        100,
        '2026-12-01T11:00:00',
        '[ROLLBACK]',
      ),
      row('3', 'sell', 'income', 80, '2026-12-01T12:00:00'),
      row(
        '4',
        'correction',
        'expense',
        80,
        '2026-12-01T13:00:00',
        '[ROLLBACK] x',
      ),
    ];
    expect(Object.fromEntries(matchRollbackReversals(rows))).toEqual({
      '2': '1',
      '4': '3',
    });
  });

  it("summa mos kelmasa — teskari yo'nalishdagi oxirgi ochiq asl qator", () => {
    const rows = [
      row('1', 'sell', 'income', 765000, '2026-12-01T10:00:00'),
      row(
        '2',
        'correction',
        'expense',
        700000,
        '2026-12-01T11:00:00',
        '[ROLLBACK]',
      ),
    ];
    expect(Object.fromEntries(matchRollbackReversals(rows))).toEqual({
      '2': '1',
    });
  });

  it("qo'shimcha xarajat qaytarilishi faqat extra_cost qatoriga bog'lanadi", () => {
    const rows = [
      row('1', 'sell', 'income', 300, '2026-12-01T10:00:00'),
      row('2', 'extra_cost', 'expense', 20, '2026-12-01T10:00:01'),
      row(
        '3',
        'correction',
        'income',
        20,
        '2026-12-02T10:00:00',
        EXTRA_COST_ROLLBACK_COMMENT.sold,
      ),
      row(
        '4',
        'correction',
        'expense',
        300,
        '2026-12-02T10:00:01',
        '[ROLLBACK]',
      ),
    ];
    expect(Object.fromEntries(matchRollbackReversals(rows))).toEqual({
      '3': '2',
      '4': '1',
    });
  });

  it("qo'lda tuzatish (izohsiz correction) qaytarish emas", () => {
    expect(
      rollbackKindOf({ source_type: 'correction', comment: 'Xato summa' }),
    ).toBeNull();
    expect(
      rollbackKindOf({ source_type: 'sell', comment: '[ROLLBACK] x' }),
    ).toBeNull();
    expect(
      rollbackKindOf({ source_type: 'correction', comment: ' [ROLLBACK] ' }),
    ).toBe('sale');
    const rows = [
      row('1', 'sell', 'income', 100, '2026-12-01T10:00:00'),
      row(
        '2',
        'correction',
        'expense',
        100,
        '2026-12-01T11:00:00',
        'Xato summa',
      ),
    ];
    expect(matchRollbackReversals(rows).size).toBe(0);
  });

  it("asl qatorsiz qaytarish (sotuv oyog'i boshqa kassada) — bog'lanmaydi", () => {
    const rows = [
      row(
        '2',
        'correction',
        'expense',
        100,
        '2026-12-01T11:00:00',
        '[ROLLBACK]',
      ),
      row('1', 'sell', 'income', 100, '2026-12-01T12:00:00'),
    ];
    expect(matchRollbackReversals(rows).size).toBe(0);
  });
});

describe('findHistoryById — rollback_of / reversed_by (#7175)', () => {
  const at = (iso: string) => new Date(`${iso}+05:00`);
  const rows = [
    {
      id: '6763',
      cashbox_id: '9',
      source_id: '7175',
      source_type: 'sell',
      operation_type: 'income',
      amount: '765000.00',
      balance_after: '21779000.00',
      comment: 'Menejer tezkor amal orqali sotildi deb yakunladi',
      createdAt: at('2026-12-01T21:17:44'),
    },
    {
      id: '8485',
      cashbox_id: '9',
      source_id: '7175',
      source_type: 'correction',
      operation_type: 'expense',
      amount: '765000.00',
      balance_after: '34434000.00',
      comment: '[ROLLBACK] Menejer tezkor amal orqali sotildi deb yakunladi',
      createdAt: at('2026-12-03T19:52:06'),
    },
    {
      id: '8487',
      cashbox_id: '9',
      source_id: '7175',
      source_type: 'sell',
      operation_type: 'income',
      amount: '365000.00',
      balance_after: '34799000.00',
      comment: '!!! Buyurtma arzonroqqa sotildi!',
      createdAt: at('2026-12-03T19:52:39'),
    },
  ];
  const make = () => {
    const self = Object.create(FinanceServiceService.prototype) as Record<
      string,
      unknown
    >;
    const find = jest.fn().mockResolvedValue(rows);
    self.historyRepo = { find };
    return { service: self as any, find };
  };

  it('qaytarish qatori → rollback_of: 01.12 dagi +765 000 sotuv', async () => {
    const { service, find } = make();
    const link = await service.rollbackLinkOf(rows[1]);
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { cashbox_id: '9', source_id: '7175', isDeleted: false },
      }),
    );
    expect(link).toEqual({
      rollback_of: expect.objectContaining({
        id: '6763',
        amount: 765000,
        balance_after: 21779000,
        source_type: 'sell',
      }),
    });
  });

  it("asl sotuv qatori → reversed_by: 03.12 dagi qaytarish; yangi sotuv — bog'lanmagan", async () => {
    const { service } = make();
    expect(await service.rollbackLinkOf(rows[0])).toEqual({
      reversed_by: expect.objectContaining({ id: '8485', amount: 765000 }),
    });
    expect(await service.rollbackLinkOf(rows[2])).toEqual({});
  });

  it("boshqa manbalar (market to'lovi) — so'rov yo'q", async () => {
    const { service, find } = make();
    expect(
      await service.rollbackLinkOf({
        ...rows[0],
        source_type: 'market_payment',
      }),
    ).toEqual({});
    expect(find).not.toHaveBeenCalled();
  });
});
