import { Order_status, SettlementStatus } from '@app/common';
import {
  buildProviderReturnBlockedNotice,
  buildProviderReturnSellerDebtNotice,
  buildProviderSellRefusedNotice,
  PROVIDER_SALE_REVERSAL_BLOCK_MESSAGES,
  PROVIDER_SELL_REFUSED_STATUSES,
  evaluateProviderSaleReversal,
  type ProviderSaleReversalBlock,
  type ProviderSaleReversalInput,
} from './provider-sale-reversal';

/**
 * Q-B — kargo sotgan posilkaga «qaytdi»: avtomatik bekor qilish qarori
 * (sof funksiya). Haqiqiy pul zanjiri —
 * `provider-return-sale-reversal.pg.spec.ts`.
 */

const COLLECTIBLE = 300000;
const TARIFF = 30000;

function input(
  over: {
    order?: Partial<ProviderSaleReversalInput['order']>;
    sale?: Partial<NonNullable<ProviderSaleReversalInput['sale']>> | null;
  } & Partial<Omit<ProviderSaleReversalInput, 'order' | 'sale'>> = {},
): ProviderSaleReversalInput {
  const { order, sale, ...rest } = over;
  return {
    order: {
      status: Order_status.SOLD,
      sold_at: '1789203601000',
      to_be_paid: COLLECTIBLE - TARIFF,
      extra_cost: 0,
      sale_market_paid_amount: null,
      partly_sell_original_total_price: null,
      sale_collectible_amount: COLLECTIBLE,
      ...order,
    },
    sale:
      sale === null
        ? null
        : {
            status: SettlementStatus.PENDING,
            courier_id: null,
            branch_id: null,
            courier_amount: 0,
            branch_amount: COLLECTIBLE,
            market_amount: COLLECTIBLE - TARIFF,
            market_paid_by_branch_amount: 0,
            market_paid_by_branch_at: null,
            ...sale,
          },
    otherSettlementRows: 0,
    activeExtraCostApprovals: 0,
    partialChildren: 0,
    receivableSettled: false,
    ...rest,
  };
}

describe('evaluateProviderSaleReversal (Q-B)', () => {
  it.each([Order_status.SOLD, Order_status.PAID, Order_status.PARTLY_PAID])(
    '⭐ kargo sotuvi, pul topshirilmagan (%s) — ruxsat, market oyog‘i qatordan',
    (status) => {
      expect(
        evaluateProviderSaleReversal(input({ order: { status } })),
      ).toEqual({ allowed: true, marketAmount: COLLECTIBLE - TARIFF });
    },
  );

  it('prepaid posilka (market qarzi, manfiy oyoq) — ruxsat, ishorali summa', () => {
    expect(
      evaluateProviderSaleReversal(
        input({
          order: { sale_collectible_amount: 0, to_be_paid: 0 },
          sale: { branch_amount: 0, market_amount: -TARIFF },
        }),
      ),
    ).toEqual({ allowed: true, marketAmount: -TARIFF });
  });

  it.each([
    ['qarz SETTLED (integration)', input({ receivableSettled: true })],
    [
      'qator BRANCH_SETTLED (remittance)',
      input({ sale: { status: SettlementStatus.BRANCH_SETTLED } }),
    ],
    [
      'qator MARKET_SETTLED',
      input({ sale: { status: SettlementStatus.MARKET_SETTLED } }),
    ],
  ])('⭐ kargo pulni topshirgan: %s — to‘xtatiladi', (_label, value) => {
    expect(evaluateProviderSaleReversal(value)).toMatchObject({
      allowed: false,
      reason: 'provider_remitted',
    });
  });

  it.each([
    ['sotuv qatori yo‘q', input({ sale: null }), 'no_sale_record'],
    ['sold_at yo‘q', input({ order: { sold_at: null } }), 'no_sale_record'],
    [
      'holat sotilgan emas',
      input({ order: { status: Order_status.WAITING } }),
      'no_sale_record',
    ],
    [
      'kuryer sotgan',
      input({ sale: { courier_id: '301' } }),
      'not_provider_sale',
    ],
    [
      'filial sotgan',
      input({ sale: { branch_id: '15' } }),
      'not_provider_sale',
    ],
    ['qisman sotuv bolasi bor', input({ partialChildren: 1 }), 'partial_sale'],
    [
      'narx tushirilgan qisman sotuv',
      input({ order: { partly_sell_original_total_price: 350000 } }),
      'partial_sale',
    ],
    [
      'qo‘shimcha xarajat',
      input({ order: { extra_cost: 5000 } }),
      'extra_money',
    ],
    [
      'sotuvda marketga berilgan X',
      input({ order: { sale_market_paid_amount: 10000 } }),
      'extra_money',
    ],
    ['E qatorlari', input({ otherSettlementRows: 1 }), 'extra_money'],
    [
      'ochiq xarajat so‘rovi',
      input({ activeExtraCostApprovals: 1 }),
      'extra_money',
    ],
    [
      'COURIER_SETTLED qator',
      input({ sale: { status: SettlementStatus.COURIER_SETTLED } }),
      'ledger_mismatch',
    ],
    [
      'kuryer summasi 0 emas',
      input({ sale: { courier_amount: 1000 } }),
      'ledger_mismatch',
    ],
    [
      'qator summasi snapshotga mos emas',
      input({ sale: { branch_amount: COLLECTIBLE - 1 } }),
      'ledger_mismatch',
    ],
    [
      'to_be_paid market ulushiga mos emas',
      input({ order: { to_be_paid: 1 } }),
      'ledger_mismatch',
    ],
    [
      'snapshot yo‘q',
      input({ order: { sale_collectible_amount: null } }),
      'ledger_mismatch',
    ],
    [
      'filial marketga to‘lagan',
      input({ sale: { market_paid_by_branch_amount: 1000 } }),
      'ledger_mismatch',
    ],
  ])('%s — to‘xtatiladi (%#)', (_label, value, reason) => {
    expect(evaluateProviderSaleReversal(value)).toMatchObject({
      allowed: false,
      reason,
    });
  });
});

describe('Q-B superadmin bildirishnomalari matni', () => {
  it('to‘xtatilgan holat', () => {
    expect(
      buildProviderReturnBlockedNotice({
        orderId: '8101',
        status: Order_status.PAID,
        providerSlug: 'fcargo-ldg',
        reason: 'provider_remitted',
      }),
    ).toEqual({
      title: 'EL-108101: kargo qaytardi — sotuv bekor qilinmadi',
      body:
        "fcargo-ldg EL-108101 posilkasini «qaytdi» deb xabar berdi, lekin buyurtma sotuvchiga to'langan. " +
        "Kargo bu posilka pulini Elchi'ga allaqachon topshirgan — sotuvni avtomatik bekor qilib bo'lmaydi (kargo bilan hisob-kitobni tuzatish kerak). " +
        "Buyurtma «sotuvchiga to'langan» holatida qoldi, kargo qarzi yopilgan — pul Elchi'da. Ko'rib chiqing.",
    });
  });

  /**
   * Staging 2026-12-10: `provider_remitted` xabari «kargo qarzi ochiq» der
   * edi, aslida qarz yopilgan (pul Elchi'da). Har to'xtatish sababi o'z
   * jumlasini oladi — integration-service rad etilgan amalda qarzga tegmaydi.
   */
  const RECEIVABLE_CLAUSE: Record<ProviderSaleReversalBlock, string> = {
    provider_remitted: "kargo qarzi yopilgan — pul Elchi'da.",
    no_sale_record: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan.',
    not_provider_sale: "kargo qarzi o'zgarmadi.",
    partial_sale: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan.',
    extra_money: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan.',
    ledger_mismatch: 'kargo qarzi yopilmadi — kargo pulni hali topshirmagan.',
  };

  it('har to‘xtatish sababi uchun jumla bor (yangi sabab qo‘shilsa — shu yerga ham)', () => {
    expect(Object.keys(RECEIVABLE_CLAUSE).sort()).toEqual(
      Object.keys(PROVIDER_SALE_REVERSAL_BLOCK_MESSAGES).sort(),
    );
  });

  it.each(Object.entries(RECEIVABLE_CLAUSE))(
    '%s — kargo qarzi holati to‘g‘ri aytiladi',
    (reason, clause) => {
      const { body } = buildProviderReturnBlockedNotice({
        orderId: '8101',
        status: Order_status.SOLD,
        providerSlug: 'fcargo-ldg',
        reason: reason as ProviderSaleReversalBlock,
      });
      expect(body).toContain(
        PROVIDER_SALE_REVERSAL_BLOCK_MESSAGES[
          reason as ProviderSaleReversalBlock
        ],
      );
      const tail = `Buyurtma «sotilgan» holatida qoldi, ${clause} Ko'rib chiqing.`;
      expect(body.slice(-tail.length)).toBe(tail);
      expect(body).not.toContain('kargo qarzi ochiq');
    },
  );

  it('sotuvchi qarzdor bo‘lgan holat', () => {
    expect(
      buildProviderReturnSellerDebtNotice({
        orderId: '8101',
        providerSlug: 'fcargo-ldg',
        paidAmount: 270000,
      }),
    ).toEqual({
      title: "EL-108101: kargo qaytardi — sotuvchi qarzdor bo'ldi",
      body:
        'fcargo-ldg EL-108101 posilkasini «qaytdi» deb xabar berdi. Sotuv avtomatik bekor qilindi, ' +
        "lekin sotuvchiga 270 000 so'm oldin to'langan edi — bu summa sotuvchi hisobida qarz bo'lib qoldi " +
        "va keyingi to'lovidan ayiriladi.",
    });
  });
});

describe('Q-B ko‘rib chiqish (3) — bekor qilingan buyurtmaga «yetkazildi»', () => {
  it('rad etiladigan holatlar — bekor, qaytarish pochtasi, yopilgan, sotuvchiga qaytgan', () => {
    expect([...PROVIDER_SELL_REFUSED_STATUSES].sort()).toEqual(
      [
        Order_status.CANCELLED,
        Order_status.CANCELLED_SENT,
        Order_status.CLOSED,
        Order_status.RETURNED_TO_MARKET,
      ].sort(),
    );
    // Qayta jo'natilgan / yo'ldagi buyurtma sotiladi.
    expect(PROVIDER_SELL_REFUSED_STATUSES).not.toContain(Order_status.WAITING);
    expect(PROVIDER_SELL_REFUSED_STATUSES).not.toContain(
      Order_status.ON_THE_ROAD,
    );
  });

  it('superadmin matni', () => {
    expect(
      buildProviderSellRefusedNotice({
        orderId: '8101',
        status: Order_status.CANCELLED_SENT,
        providerSlug: 'fcargo-ldg',
      }),
    ).toEqual({
      title:
        'EL-108101: kargo «yetkazildi» dedi — buyurtma qaytarish pochtasida',
      body:
        "fcargo-ldg EL-108101 posilkasini «yetkazildi» deb xabar berdi, lekin buyurtma Elchi'da " +
        'qaytarish pochtasida. Sotuv avtomatik yozilmadi. Kargo bilan aniqlang: posilka haqiqatan ' +
        "yetkazilgan va pul kargoda bo'lsa, buyurtmani qo'lda tuzating.",
    });
  });
});
