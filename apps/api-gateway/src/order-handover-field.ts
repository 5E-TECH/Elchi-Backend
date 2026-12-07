import { collectRows } from './order-rollback-field';

/**
 * Ega (2026-12-07) — buyurtma ro'yxati / tafsilotiga `handover` maydoni:
 * kuryer va menejer uchun market to'lovi o'rniga O'Z PULI — buyurtma puli
 * keyingi tomonga (kuryer → filial / HQ, filial → HQ) yetganmi, qisman yoki
 * hali yo'q. Hisob order-service'da (`order.handover.status`, FIFO bilan
 * AYNI), sahifaga BITTA so'rov.
 *
 *  • faqat kuryer, menejer, filial, superadmin, admin — boshqa rollarga
 *    maydon QO'SHILMAYDI (javob o'zgarmaydi);
 *  • order-service javob bermasa — `handover: null` (noma'lum; ro'yxat
 *    yiqilmaydi, FE belgini ko'rsatmaydi).
 */
type Send = (
  pattern: { cmd: string },
  data: Record<string, unknown>,
) => Promise<unknown>;

const HANDOVER_ROLES = new Set([
  'superadmin',
  'admin',
  'manager',
  'branch',
  'courier',
]);
const MAX_IDS = 200;

type HandoverUser =
  { sub?: string | number; roles?: unknown; branch_id?: unknown } | undefined;

/** Qator id → `handover` (`null` — noma'lum yoki sotuv qatori yo'q). */
export type HandoverDecisions = Map<string, unknown>;

const idOf = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

export function handoverRolesOf(user: HandoverUser): string[] {
  return (Array.isArray(user?.roles) ? user.roles : [])
    .map((role) => String(role).toLowerCase())
    .filter((role) => HANDOVER_ROLES.has(role));
}

/**
 * `handover` qiymatlarini so'raydi. Hech qachon reject bo'lmaydi. `null` —
 * maydon qo'shilmaydi (rol ko'rmaydi yoki qator yo'q).
 */
export async function fetchHandoverStatuses(
  payload: unknown,
  user: HandoverUser,
  branchId: string | null,
  send: Send,
): Promise<HandoverDecisions | null> {
  const { refs } = collectRows(payload);
  const roles = handoverRolesOf(user);
  if (!refs.length || !user?.sub || !roles.length) return null;
  const ids = [...new Set(refs.map((ref) => ref.id))];
  const decisions: HandoverDecisions = new Map(ids.map((id) => [id, null]));
  const requester = {
    id: String(user.sub),
    roles,
    branch_id: branchId || idOf(user.branch_id) || null,
  };
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += MAX_IDS) {
    chunks.push(ids.slice(i, i + MAX_IDS));
  }
  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const response = (await send(
          { cmd: 'order.handover.status' },
          { order_ids: chunk, requester },
        )) as {
          data?: { items?: Array<{ order_id?: unknown; handover?: unknown }> };
        } | null;
        for (const item of response?.data?.items ?? []) {
          const handover = item?.handover;
          decisions.set(
            String(item?.order_id),
            handover && typeof handover === 'object' ? handover : null,
          );
        }
      } catch {
        // Noma'lum — `handover: null`.
      }
    }),
  );
  return decisions;
}

/** `handover` maydonini qatorlarga yozadi (yangi obyektlar). */
export function applyHandoverStatuses<T>(
  payload: T,
  decisions: HandoverDecisions | null,
): T {
  if (!decisions) return payload;
  const { refs, rebuild } = collectRows(payload);
  if (!refs.length) return payload;
  const replaced = new Map<Record<string, unknown>, Record<string, unknown>>();
  for (const ref of refs) {
    replaced.set(ref.row, {
      ...ref.row,
      handover: decisions.get(ref.id) ?? null,
    });
  }
  return rebuild(replaced) as T;
}
