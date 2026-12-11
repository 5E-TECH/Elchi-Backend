import { In } from 'typeorm';
import { Post_status } from '@app/common';

/**
 * HQ jo'natgan filial o'tkazmalari HQ xodimiga ko'rinadi (ega 2026-12-11,
 * «Ikkalasi ham» — pochta cheki bo'shlig'i, B qism).
 *
 * Muammo: HQ → filial o'tkazmasi (`dispatchPostToBranch`) pochtasining
 * `branch_id` si — MANZIL filial. Admin bo'lmagan so'rovchi faqat o'z
 * filiali pochtalarini ko'radi, shuning uchun HQ registratori va HQ menejeri
 * o'zlari jo'natgan pochtani «Eski» ro'yxatda ko'rmasdi, ochganda esa 403
 * olardi. Natijada «Menejer telefoni» bor pochta chekini chop eta olmasdi.
 *
 * Doira faqat shu bilan kengayadi:
 *  - so'rovchi — HQ filialiga biriktirilgan REGISTRATOR yoki MANAGER;
 *  - pochta — HQ jo'natgan o'tkazma: kuryersiz (`courier_id` '0' / bo'sh) va
 *    holati `sent` yoki `received`. Bunday pochtani faqat dispatch yaratadi
 *    (`logistics.post.receive_orders`, `assigned_post_status: SENT`), u esa
 *    faqat HQ'dan jo'natadi. «Qayerdan» qatori ham shu qoida bilan HQ
 *    (`findPostSenderBranch`).
 * Boshqa filialning o'z pochtalari (kuryerli, yangi, bekor) ochilmaydi.
 */
const HQ_TRANSFER_VIEWER_ROLES: ReadonlySet<string> = new Set([
  'registrator',
  'manager',
]);

const HQ_TRANSFER_STATUSES: readonly string[] = [
  Post_status.SENT,
  Post_status.RECEIVED,
];

/** Satr yoki son — matn (bo'sh joysiz); boshqa qiymat — ''. */
const textOf = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const normalizedRoles = (roles?: readonly unknown[] | null): string[] =>
  (roles ?? []).map((role) => textOf(role).toLowerCase());

/** So'rovchida HQ o'tkazmalarini ko'radigan rol (registrator / menejer) bormi. */
export function hasHqTransferViewerRole(
  roles?: readonly unknown[] | null,
): boolean {
  return normalizedRoles(roles).some((role) =>
    HQ_TRANSFER_VIEWER_ROLES.has(role),
  );
}

/** Pochta HQ jo'natgan filial o'tkazmasimi (kuryersiz, `sent` / `received`). */
export function isHqSentTransferPost(post: {
  courier_id?: unknown;
  status?: unknown;
}): boolean {
  const courierId = textOf(post?.courier_id);
  if (courierId && courierId !== '0') {
    return false;
  }
  return HQ_TRANSFER_STATUSES.includes(textOf(post?.status).toLowerCase());
}

/**
 * `GET /post` ro'yxati uchun HQ o'tkazmalari OR tarmog'i. `clause` — HQ
 * xodimining odatdagi sharti (o'z filiali + filtrlar); undan `branch_id`
 * olib tashlanadi (manzil — istalgan filial), `courier_id` va `status`
 * OXIRIDA qo'yiladi — hech bir filtr ularni almashtira olmaydi.
 *
 * `null` — tarmoq kerak emas:
 *  - holat filtri o'tkazma holati emas (`new`, `canceled`, …);
 *  - kuryer filtri berilgan (o'tkazma kuryersiz — boshqa kuryer pochtasi
 *    shu tarmoq orqali ochilib qolmasin).
 */
export function hqTransferListClause(
  clause: Record<string, unknown>,
  status: string,
): Record<string, unknown> | null {
  const requestedCourier = clause.courier_id;
  if (requestedCourier !== undefined && requestedCourier !== '0') {
    return null;
  }
  let statusCondition: unknown = In([...HQ_TRANSFER_STATUSES]);
  if (status) {
    if (!HQ_TRANSFER_STATUSES.includes(status)) {
      return null;
    }
    statusCondition = status;
  }
  const { branch_id: _ownBranch, ...rest } = clause;
  void _ownBranch;
  return { ...rest, courier_id: '0', status: statusCondition };
}
