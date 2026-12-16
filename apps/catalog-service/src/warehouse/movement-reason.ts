/**
 * Ombor tarixi (ega 2026-12-16: «qachon qancha kirim, qancha chiqim, qaysi
 * buyurtmaga nechta mahsulot ketdi va qaysi bekor buyurtmadan nechta kirib
 * keldi — bir ko'rishda»): `stock_movements` qatorining odam o'qiydigan
 * sababi.
 *
 * Manba — jurnalning o'zi (yangi ustun yo'q):
 *   - `type` + `ref_type` (stock_in / inventory / order / move);
 *   - inventarizatsiya qatoridagi `ref_id = remove:{row}` — ombordan o'chirish;
 *   - buyurtma qaytishining idempotency kaliti `order:{ota}:return:{row}:…` —
 *     `ref_id` (hfkhYrGk: qisman sotuv bolasi) otadan farq qilsa, bu qisman
 *     sotuvning qolgan qismi.
 */
export const MOVEMENT_REASON_CODES = [
  'stock_in',
  'inventory',
  'remove',
  'order_out',
  'order_return',
  'partial_return',
  'reserve',
  'release',
  'move',
  'other',
] as const;

export type MovementReasonCode = (typeof MOVEMENT_REASON_CODES)[number];

/** Qoldiqni (on_hand) o'zgartiradigan turlar — `physical=true` filtri. */
export const PHYSICAL_MOVEMENT_TYPES = ['IN', 'OUT', 'RETURN', 'ADJUST'];

export interface MovementReasonSource {
  type: string;
  ref_type: string | null;
  ref_id: string | null;
  idempotency_key?: string | null;
}

export interface MovementReason {
  code: MovementReasonCode;
  label: string;
  parent_order_id: string | null;
}

const RETURN_KEY = /^order:(\d{1,19}):return:/;

const TYPE_LABEL: Record<string, string> = {
  IN: 'Kirim',
  OUT: 'Chiqim',
  RETURN: 'Qaytish',
  ADJUST: 'Tuzatish',
  RESERVE: 'Band qilindi',
  RELEASE: "Band bo'shatildi",
};

export function movementReason(row: MovementReasonSource): MovementReason {
  const type = String(row.type ?? '').toUpperCase();
  const refType = row.ref_type ?? null;
  const refId = row.ref_id ? String(row.ref_id) : null;
  const reason = (
    code: MovementReasonCode,
    label: string,
    parent: string | null = null,
  ): MovementReason => ({ code, label, parent_order_id: parent });

  if (refType === 'move') return reason('move', "Ko'chirish");
  if (type === 'IN' && refType === 'stock_in')
    return reason('stock_in', 'Kirim');
  if (type === 'ADJUST' && refType === 'inventory') {
    return refId?.startsWith('remove:')
      ? reason('remove', "Ombordan o'chirildi")
      : reason('inventory', 'Inventarizatsiya');
  }
  if (refType === 'order' && refId) {
    if (type === 'OUT')
      return reason('order_out', `Buyurtma #${refId} ga chiqdi`);
    if (type === 'RESERVE')
      return reason('reserve', `Band qilindi (#${refId})`);
    if (type === 'RELEASE') {
      return reason('release', `Band bo'shatildi (#${refId})`);
    }
    if (type === 'RETURN') {
      const parent = RETURN_KEY.exec(String(row.idempotency_key ?? ''))?.[1];
      if (parent && parent !== refId) {
        return reason(
          'partial_return',
          `Qisman sotuv qoldig'i #${refId} (ota #${parent}) qaytdi`,
          parent,
        );
      }
      return reason('order_return', `Bekor buyurtma #${refId} dan qaytdi`);
    }
  }
  return reason('other', TYPE_LABEL[type] ?? type);
}
