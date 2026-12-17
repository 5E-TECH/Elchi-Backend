import {
  Cashbox_type,
  Operation_type,
  PaymentMethod,
  Source_type,
} from '@app/common';
import {
  classifyTransfer,
  type HistoryWithCashbox,
} from './payment-correction/payment-correction.rules';
import {
  buildMarketTransferView,
  marketTransferIds,
} from './cashbox-history-market-transfer';

/**
 * (2026-12-17, Dilshod) «Marketga o'tkazma» tafsilotida qarshi tomon:
 * filial / kuryer oyog'ida — qaysi marketga, market oyog'ida — kimdan tushdi.
 */
describe('market_transfer — «Marketga o`tkazma» qarshi tomoni', () => {
  const BOX = {
    main: { id: '1', user_id: '0', cashbox_type: Cashbox_type.MAIN },
    branch: { id: '2', user_id: '15', cashbox_type: Cashbox_type.BRANCH },
    courier: { id: '3', user_id: '26', cashbox_type: Cashbox_type.FOR_COURIER },
    market: { id: '4', user_id: '201', cashbox_type: Cashbox_type.FOR_MARKET },
  };
  type Box = keyof typeof BOX;
  const leg = (
    id: string,
    box: Box,
    op: Operation_type,
    source: Source_type,
    method = PaymentMethod.CLICK_TO_MARKET,
    amount = 250_000,
  ) =>
    ({
      id,
      transfer_id: 't-1',
      amount,
      payment_method: method,
      operation_type: op,
      source_type: source,
      cashbox_id: BOX[box].id,
      cashbox: BOX[box],
    }) as unknown as HistoryWithCashbox;

  const { INCOME, EXPENSE } = Operation_type;
  const { BRANCH_TO_MAIN, COURIER_PAYMENT, MARKET_PAYMENT } = Source_type;

  /** C — filial → MAIN (iz) → market (HQ / bot yozgan). */
  const branchClick = [
    leg('10', 'branch', EXPENSE, BRANCH_TO_MAIN),
    leg('11', 'main', INCOME, BRANCH_TO_MAIN),
    leg('12', 'main', EXPENSE, MARKET_PAYMENT),
    leg('13', 'market', EXPENSE, MARKET_PAYMENT),
  ];
  /** Kuryer → MAIN → market (HQ yozgan). */
  const courierClick = [
    leg('20', 'courier', EXPENSE, COURIER_PAYMENT),
    leg('21', 'main', INCOME, COURIER_PAYMENT),
    leg('22', 'main', EXPENSE, MARKET_PAYMENT),
    leg('23', 'market', EXPENSE, MARKET_PAYMENT),
  ];
  /** A — kuryer → filial → market (menejer yozgan). */
  const courierClickBranch = [
    leg('30', 'courier', EXPENSE, COURIER_PAYMENT),
    leg('31', 'branch', INCOME, COURIER_PAYMENT),
    leg('32', 'branch', EXPENSE, MARKET_PAYMENT),
    leg('33', 'market', EXPENSE, MARKET_PAYMENT),
  ];

  const lookup = {
    users: new Map([
      ['201', { name: 'Baraka Shop', phone_number: '+998901234567' }],
      ['26', { name: 'Jasur Tursunov', phone_number: '+998904121855' }],
    ]),
    branch: {
      name: 'Buxoro filiali',
      phone_number: null,
      manager: {
        id: '15001',
        name: 'Akmal Karimov',
        phone_number: '+998915551234',
      },
    },
  };

  const view = (legs: HistoryWithCashbox[], id: string) => {
    const ids = marketTransferIds(classifyTransfer(legs), id);
    return ids ? buildMarketTransferView(ids, lookup) : null;
  };

  it('⭐ C (filial → market): filial oyog`i — payer, market oyog`i — market; ikkalasida bir xil summa, market va filial + menejer', () => {
    const payer = view(branchClick, '10');
    const market = view(branchClick, '13');
    const expected = {
      variant: 'branch_click_market',
      amount: 250_000,
      market: { id: '201', name: 'Baraka Shop', phone_number: '+998901234567' },
      from: {
        kind: 'branch',
        id: '15',
        name: 'Buxoro filiali',
        phone_number: null,
        manager: {
          id: '15001',
          name: 'Akmal Karimov',
          phone_number: '+998915551234',
        },
        via_branch: null,
      },
    };
    expect(payer).toEqual({ ...expected, leg: 'payer' });
    expect(market).toEqual({ ...expected, leg: 'market' });
    // MAIN ning +X / −X — oraliq iz.
    expect(view(branchClick, '11')?.leg).toBe('trace');
    expect(view(branchClick, '12')?.leg).toBe('trace');
  });

  it('kuryer → MAIN → market: kuryer oyog`i — payer, market oyog`ida kuryer (telefoni bilan), filialsiz', () => {
    expect(view(courierClick, '20')).toEqual({
      variant: 'courier_click',
      leg: 'payer',
      amount: 250_000,
      market: { id: '201', name: 'Baraka Shop', phone_number: '+998901234567' },
      from: {
        kind: 'courier',
        id: '26',
        name: 'Jasur Tursunov',
        phone_number: '+998904121855',
        manager: null,
        via_branch: null,
      },
    });
    expect(view(courierClick, '23')?.leg).toBe('market');
  });

  it('A (kuryer → filial → market): market oyog`ida kuryer + «filial orqali»; filialning +X/−X — trace', () => {
    expect(view(courierClickBranch, '33')).toMatchObject({
      variant: 'courier_click_branch',
      leg: 'market',
      from: {
        kind: 'courier',
        id: '26',
        name: 'Jasur Tursunov',
        via_branch: { id: '15', name: 'Buxoro filiali' },
      },
    });
    expect(view(courierClickBranch, '30')?.leg).toBe('payer');
    expect(view(courierClickBranch, '31')?.leg).toBe('trace');
    expect(view(courierClickBranch, '32')?.leg).toBe('trace');
  });

  it('nomlar topilmasa — `null` (id saqlanadi), filial kontakti yo`q — menejer `null`', () => {
    const ids = marketTransferIds(classifyTransfer(branchClick), '13')!;
    expect(
      buildMarketTransferView(ids, { users: new Map(), branch: null }),
    ).toEqual({
      variant: 'branch_click_market',
      leg: 'market',
      amount: 250_000,
      market: { id: '201', name: null, phone_number: null },
      from: {
        kind: 'branch',
        id: '15',
        name: null,
        phone_number: null,
        manager: null,
        via_branch: null,
      },
    });
  });

  it('«Marketga o`tkazma» emas (naqd kuryer to`lovi, oddiy marketga to`lov) yoki buzilgan guruh — null', () => {
    const cashCourier = [
      leg('40', 'courier', EXPENSE, COURIER_PAYMENT, PaymentMethod.CASH),
      leg('41', 'main', INCOME, COURIER_PAYMENT, PaymentMethod.CASH),
    ];
    expect(marketTransferIds(classifyTransfer(cashCourier), '40')).toBeNull();
    const plainMarket = [
      leg('50', 'main', EXPENSE, MARKET_PAYMENT, PaymentMethod.CLICK),
      leg('51', 'market', EXPENSE, MARKET_PAYMENT, PaymentMethod.CLICK),
    ];
    expect(marketTransferIds(classifyTransfer(plainMarket), '51')).toBeNull();
    // Summasi farq qilgan oyoq — shakl yo'q.
    const broken = branchClick.map<HistoryWithCashbox>((row, index) =>
      index === 3 ? { ...row, amount: 1 } : row,
    );
    expect(marketTransferIds(classifyTransfer(broken), '13')).toBeNull();
    expect(marketTransferIds(null, '13')).toBeNull();
  });
});
