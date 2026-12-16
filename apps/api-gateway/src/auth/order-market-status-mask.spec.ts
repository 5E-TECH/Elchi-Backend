import {
  expandMaskedStatusFilter,
  maskMarketPaymentStatus,
  maskSettlementView,
  maskTrackingEvents,
  shouldMaskMarketPayment,
} from './order-market-status-mask';
import { projectOrderPayloadForRoles } from './order-role-projection';

/**
 * Ega (2026-12-07): market to'lovi (paid / partly_paid) kuryer va filial
 * xodimlariga ko'rinmaydi — ular uchun `sold`.
 */
describe('order-market-status-mask', () => {
  const order = (status: string, extra: Record<string, unknown> = {}) => ({
    id: '7001',
    market_id: '501',
    total_price: 250000,
    status,
    payment_status: 'paid',
    ...extra,
  });

  it.each([
    [['courier'], true],
    [['manager'], true],
    [['branch'], true],
    [['registrator'], true],
    [['superadmin'], false],
    [['admin'], false],
    [['market'], false],
    [['market_operator'], false],
    [['manager', 'superadmin'], false],
    [['courier', 'market'], false],
    [['logist'], false],
    [[], false],
  ])('shouldMaskMarketPayment(%j) = %s', (roles, expected) => {
    expect(shouldMaskMarketPayment(roles)).toBe(expected);
  });

  it('⭐ buyurtma qatori: paid / partly_paid → sold; payment_status (mijoz onlayn to`lovi) tegilmaydi', () => {
    const payload = {
      statusCode: 200,
      data: [
        order('paid'),
        order('partly_paid'),
        order('sold'),
        order('waiting'),
      ],
    };
    const out = maskMarketPaymentStatus(['manager'], payload);
    expect(out.data.map((row) => row.status)).toEqual([
      'sold',
      'sold',
      'sold',
      'waiting',
    ]);
    expect(out.data.every((row) => row.payment_status === 'paid')).toBe(true);
  });

  it('⭐ ega 2026-12-16: `display_status` ham niqoblanadi (paid → sold); `returned_to_warehouse` tegilmaydi', () => {
    const payload = {
      data: [
        order('paid', { display_status: 'paid' }),
        order('returned_to_market', {
          display_status: 'returned_to_warehouse',
        }),
      ],
    };
    const out = maskMarketPaymentStatus(['courier'], payload);
    expect(out.data.map((row) => row.display_status)).toEqual([
      'sold',
      'returned_to_warehouse',
    ]);
    expect(maskMarketPaymentStatus(['admin'], payload)).toBe(payload);
  });

  it('buyurtma bo`lmagan obyektning `status` i (pochta, tasdiq) tegilmaydi; order_status / from/to istalgan joyda', () => {
    const payload = {
      data: {
        post: { id: '9', status: 'paid' },
        items: [{ id: '1', order_status: 'partly_paid', status: 'approved' }],
        history: [{ from_status: 'sold', to_status: 'paid' }],
      },
    };
    const out = maskMarketPaymentStatus(['courier'], payload);
    expect(out.data.post.status).toBe('paid');
    expect(out.data.items[0]).toEqual({
      id: '1',
      order_status: 'sold',
      status: 'approved',
    });
    expect(out.data.history[0]).toEqual({
      from_status: 'sold',
      to_status: 'sold',
    });
  });

  it('niqoblanmaydigan rol — ASL javob (havola ham o`sha)', () => {
    const payload = { data: [order('paid')] };
    expect(maskMarketPaymentStatus(['superadmin'], payload)).toBe(payload);
    expect(maskMarketPaymentStatus(['market'], payload)).toBe(payload);
  });

  it('o`zgarish yo`q — ASL havola (copy-on-write)', () => {
    const payload = { data: [order('sold')] };
    expect(maskMarketPaymentStatus(['courier'], payload)).toBe(payload);
  });

  it('⭐ rol proyeksiyasi (ro`yxat/tafsilot/QR/skan) ham niqoblaydi', () => {
    const out = projectOrderPayloadForRoles(['courier'], {
      data: order('paid', { to_be_paid: 80000, paid_amount: 80000 }),
    }) as { data: Record<string, unknown> };
    expect(out.data.status).toBe('sold');
    expect(out.data).not.toHaveProperty('to_be_paid');
    expect(out.data).not.toHaveProperty('paid_amount');
    const sa = projectOrderPayloadForRoles(['superadmin'], {
      data: order('paid'),
    }) as { data: Record<string, unknown> };
    expect(sa.data.status).toBe('paid');
  });

  it.each([
    [['sold'], ['sold', 'paid', 'partly_paid']],
    [['paid'], ['paid', 'sold', 'partly_paid']],
    [['waiting'], ['waiting']],
    [
      ['waiting', 'partly_paid'],
      ['waiting', 'partly_paid', 'sold', 'paid'],
    ],
  ])('filtr (menejer) %j → %j', (input, expected) => {
    expect(expandMaskedStatusFilter(['manager'], input)?.sort()).toEqual(
      expected.sort(),
    );
  });

  it('filtr: superadmin va bo`sh — o`zgarmaydi', () => {
    expect(expandMaskedStatusFilter(['superadmin'], ['sold'])).toEqual([
      'sold',
    ]);
    expect(expandMaskedStatusFilter(['manager'], undefined)).toBeUndefined();
  });

  it('⭐ tracking: sold → paid (HQ marketga to`ladi) va to`lov qaytarilishi olib tashlanadi; sotuvda to`langan — «sotildi»', () => {
    const events = {
      data: [
        {
          action: 'sold',
          from_status: 'waiting',
          to_status: 'sold',
          description: 'Buyurtma sotildi',
        },
        {
          action: 'paid',
          from_status: 'sold',
          to_status: 'paid',
          description: "Buyurtma to'landi",
        },
        {
          action: 'partly_paid',
          from_status: 'paid',
          to_status: 'partly_paid',
          description: 'Buyurtma qisman sotildi',
        },
        {
          action: 'paid',
          from_status: 'waiting',
          to_status: 'paid',
          description: "Buyurtma to'landi",
          old_value: { status: 'waiting' },
          new_value: { status: 'paid' },
        },
        {
          action: 'rollback',
          from_status: 'paid',
          to_status: 'waiting',
          description: 'Rollback',
        },
      ],
    };
    const out = maskTrackingEvents(['courier'], events);
    expect(out.data).toEqual([
      events.data[0],
      {
        action: 'sold',
        from_status: 'waiting',
        to_status: 'sold',
        description: 'Buyurtma sotildi',
        old_value: { status: 'waiting' },
        new_value: { status: 'sold' },
      },
      {
        action: 'rollback',
        from_status: 'sold',
        to_status: 'waiting',
        description: 'Rollback',
      },
    ]);
    expect(maskTrackingEvents(['superadmin'], events)).toBe(events);
  });

  it('settlement ko`rinishi: market_settled → branch_settled, bosh ofis → market vaqti yo`q', () => {
    const view = {
      data: {
        status: 'market_settled',
        branch_to_hq_at: '2026-12-07T10:00:00Z',
        hq_to_market_at: '2026-12-07T11:00:00Z',
        hq_to_market_by: '1',
        extra_rows: [{ status: 'market_settled', hq_to_market_at: 'x' }],
      },
    };
    expect(maskSettlementView(['manager'], view)).toEqual({
      data: {
        status: 'branch_settled',
        branch_to_hq_at: '2026-12-07T10:00:00Z',
        extra_rows: [{ status: 'branch_settled' }],
      },
    });
    expect(maskSettlementView(['admin'], view)).toBe(view);
  });
});
