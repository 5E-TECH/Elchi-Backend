import { movementReason } from './movement-reason';

describe('movementReason (ega 2026-12-16: ombor tarixi)', () => {
  it.each([
    [
      { type: 'IN', ref_type: 'stock_in', ref_id: 'key-1' },
      { code: 'stock_in', label: 'Kirim', parent_order_id: null },
    ],
    [
      { type: 'ADJUST', ref_type: 'inventory', ref_id: 'inv-1' },
      { code: 'inventory', label: 'Inventarizatsiya', parent_order_id: null },
    ],
    [
      { type: 'ADJUST', ref_type: 'inventory', ref_id: 'remove:55' },
      { code: 'remove', label: "Ombordan o'chirildi", parent_order_id: null },
    ],
    [
      { type: 'OUT', ref_type: 'order', ref_id: '700' },
      {
        code: 'order_out',
        label: 'Buyurtma #700 ga chiqdi',
        parent_order_id: null,
      },
    ],
    [
      {
        type: 'RETURN',
        ref_type: 'order',
        ref_id: '710',
        idempotency_key: 'order:710:return:9:full',
      },
      {
        code: 'order_return',
        label: 'Bekor buyurtma #710 dan qaytdi',
        parent_order_id: null,
      },
    ],
    [
      {
        type: 'RETURN',
        ref_type: 'order',
        ref_id: '701',
        idempotency_key: 'order:700:return:9:child-order-701',
      },
      {
        code: 'partial_return',
        label: "Qisman sotuv qoldig'i #701 (ota #700) qaytdi",
        parent_order_id: '700',
      },
    ],
    [
      { type: 'RETURN', ref_type: 'order', ref_id: '710' },
      {
        code: 'order_return',
        label: 'Bekor buyurtma #710 dan qaytdi',
        parent_order_id: null,
      },
    ],
    [
      { type: 'RESERVE', ref_type: 'order', ref_id: '700' },
      { code: 'reserve', label: 'Band qilindi (#700)', parent_order_id: null },
    ],
    [
      { type: 'RELEASE', ref_type: 'order', ref_id: '700' },
      {
        code: 'release',
        label: "Band bo'shatildi (#700)",
        parent_order_id: null,
      },
    ],
    [
      { type: 'MOVE_OUT', ref_type: 'move', ref_id: '3' },
      { code: 'move', label: "Ko'chirish", parent_order_id: null },
    ],
    [
      { type: 'ADJUST', ref_type: null, ref_id: null },
      { code: 'other', label: 'Tuzatish', parent_order_id: null },
    ],
  ])('%j → %j', (row, expected) => {
    expect(movementReason(row)).toEqual(expected);
  });
});
