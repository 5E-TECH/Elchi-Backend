import { Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import type { BranchContactLoader } from './branch-contact';
import { withPostRecipientBranch } from './post-recipient-branch';

/**
 * Ega 2026-12-11 (pochta cheki, A — «Ikkalasi ham»): `POST
 * branches/posts/:postId/dispatch` javobiga buyurtmalar tushgan manzil
 * pochta(lar)ining chek ma'lumoti — `data.destination_posts`. FE «Jo'natish»
 * muvaffaqiyatli bo'lgach «Pochta cheki»ni shu ma'lumotdan darhol chiqaradi
 * («Menejer telefoni» bilan).
 *
 *  - Har pochta — `GET /post/orders/:id` detali bilan AYNI manba
 *    (`logistics.post.orders_by_post`, `view: 'current'`, «Qayerdan» bilan) va
 *    AYNI doira: so'rovchi — jo'natgan foydalanuvchining o'zi. Chek «Eski»dan
 *    qayta chiqarilgandagi bilan bir xil bo'ladi.
 *  - `recipient_branch` — `withPostRecipientBranch` (filial, menejeri).
 *  - Pul maydonlari yo'q: chekda summa yo'q (ega 2026-12-11).
 *  - `orders_count` — pochtadagi joriy buyurtmalar (bugun shu filialga
 *    jo'natilganlar bitta pochtaga yig'iladi — chek pochtaniki).
 *  - Pochtani o'qib bo'lmasa (timeout, 403, xizmat yo'q) — u ro'yxatga
 *    kirmaydi; jo'natish javobi baribir muvaffaqiyatli (dispatch allaqachon
 *    yozilgan). FE bunda chekni «Eski pochtalar»dan chiqarishni aytadi.
 */
export const DISPATCHED_POST_RECEIPT_TIMEOUT_MS = 8000;
/** Bitta jo'natish odatda bitta pochtaga tushadi; himoya chegarasi. */
const MAX_DISPATCHED_POSTS = 10;
const ID_PATTERN = /^\d{1,19}$/;

export interface DispatchedPostReceipt {
  id: string;
  status: unknown;
  courier_id: string | null;
  courier: unknown;
  qr_code_token: string | null;
  branch_id: string | null;
  branch: unknown;
  region_id: string | null;
  region: unknown;
  createdAt: unknown;
  orders_count: number;
  recipient_branch: unknown;
}

interface DispatchUser {
  sub?: string;
  roles?: string[];
  branch_id?: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const idOrNull = (value: unknown): string | null => {
  const text =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return ID_PATTERN.test(text) ? text : null;
};

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;

const logger = new Logger('DispatchedPostReceipts');

async function loadDispatchedPost(
  id: string,
  user: DispatchUser | undefined,
  logisticsClient: ClientProxy,
  loader: BranchContactLoader,
): Promise<DispatchedPostReceipt | null> {
  let response: unknown;
  try {
    response = await firstValueFrom(
      logisticsClient
        .send<unknown>(
          { cmd: 'logistics.post.orders_by_post' },
          {
            id,
            requester: {
              id: user?.sub,
              roles: user?.roles ?? [],
              branch_id: user?.branch_id ?? null,
            },
            with_sender_branch: true,
            view: 'current',
          },
        )
        .pipe(timeout(DISPATCHED_POST_RECEIPT_TIMEOUT_MS)),
    );
  } catch (error) {
    logger.warn(
      `Jo'natilgan pochta #${id} chek ma'lumoti olinmadi: ${(error as Error)?.message ?? String(error)}`,
    );
    return null;
  }
  const data = isRecord(response) ? response.data : null;
  const rawPost = isRecord(data) ? data.post : null;
  if (!isRecord(data) || !isRecord(rawPost)) {
    return null;
  }
  const withRecipient = await withPostRecipientBranch(
    { data: { post: rawPost } },
    user,
    loader,
  );
  const post = withRecipient.data.post;
  const orders = data.allOrdersByPostId;
  return {
    id: idOrNull(post.id) ?? id,
    status: post.status ?? null,
    courier_id: idOrNull(post.courier_id),
    courier: post.courier ?? null,
    qr_code_token: textOrNull(post.qr_code_token),
    branch_id: idOrNull(post.branch_id),
    branch: post.branch ?? null,
    region_id: idOrNull(post.region_id),
    region: post.region ?? null,
    createdAt: post.createdAt ?? null,
    orders_count: Array.isArray(orders)
      ? orders.length
      : Number(post.order_quantity ?? 0) || 0,
    recipient_branch: post.recipient_branch ?? null,
  };
}

/**
 * Dispatch javobiga `data.destination_posts` qo'shadi (additive). Javobda
 * `data.destination_post_ids` yo'q (eski branch-service) — javob o'zgarmaydi.
 */
export async function withDispatchedPostReceipts<T>(
  payload: T,
  user: DispatchUser | undefined,
  deps: { logisticsClient?: ClientProxy; loader: BranchContactLoader },
): Promise<T> {
  if (!isRecord(payload) || !isRecord(payload.data)) {
    return payload;
  }
  const rawIds = payload.data.destination_post_ids;
  if (!Array.isArray(rawIds)) {
    return payload;
  }
  const ids = [
    ...new Set(rawIds.map(idOrNull).filter((id): id is string => id !== null)),
  ].slice(0, MAX_DISPATCHED_POSTS);
  const { logisticsClient } = deps;
  const posts = logisticsClient
    ? (
        await Promise.all(
          ids.map((id) =>
            loadDispatchedPost(id, user, logisticsClient, deps.loader),
          ),
        )
      ).filter((post): post is DispatchedPostReceipt => post !== null)
    : [];
  return {
    ...payload,
    data: { ...payload.data, destination_posts: posts },
  };
}
