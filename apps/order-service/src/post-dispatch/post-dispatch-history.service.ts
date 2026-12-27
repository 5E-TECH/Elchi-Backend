import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import {
  POST_DISPATCH_REASON_MAX_LENGTH,
  POST_LEFT_BEHIND_REASON_LABELS,
  POST_TRACKING_ACTIONS,
  isPostLeftBehindReason,
  type PostLeftBehindReason,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { Order } from '../entities/order.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyService } from '../custody/order-custody.service';

/**
 * Bosh ofis pochtasini jo'natish — buyurtma TARIXI (Trello ZQ5cb1KC, 1-bosqich).
 *
 *  - `order.post_dispatch.annotate` (yozuv): jo'natishda pochtada qoldirilgan
 *    (sabab), skansiz tanlangan (superadmin sababi) va EL raqami qo'lda
 *    kiritilgan buyurtmalarga tarix qatori. Holat o'zgarmaydi (from = to) —
 *    bildirishnoma, Telegram karta va yetkazuvchi signali ketmaydi.
 *  - `order.post_left_behind.find` (o'qish): berilgan buyurtmalardan hozir
 *    «qolib ketgan»lari — oxirgi HAQIQIY holat o'zgarishidan keyingi
 *    `post_left_behind` qatorlari (birinchisi — «N kundan beri», oxirgisi —
 *    sabab). Buyurtma keyin jo'natilsa (holati o'zgaradi) — ro'yxatdan chiqadi.
 */

/** Bir so'rovdagi buyurtmalar (RMQ xabari hajmi; NEW pochtalar jami). */
export const POST_DISPATCH_HISTORY_MAX_IDS = 5000;
const QUERY_CHUNK = 1000;
const POSITIVE_ID = /^[1-9]\d{0,17}$/;

type AnnotateKind =
  | 'left_behind'
  | 'unscanned'
  | 'manual'
  | 'hq_unscanned_received';

/**
 * TC7: Bosh ofisda hozir qolib ketganlar jamlanmasi (bosh sahifa soni va
 * ish kuni almashganda eslatma).
 */
export type PostLeftBehindSummary = {
  /** Hozir qolib ketgan buyurtmalar soni. */
  count: number;
  /** Ular turgan pochtalar soni. */
  posts_count: number;
  /** Eng eski qoldirish (shu davrdagi birinchisi) — «N kundan beri». */
  oldest_left_at: string | null;
};

export type PostLeftBehindInfo = {
  order_id: string;
  /** Oxirgi qoldirish sababi (kod va matn) va izohi. */
  reason: PostLeftBehindReason | null;
  reason_label: string | null;
  note: string | null;
  /** Shu qoldiq davridagi birinchi qoldirish — «N kundan beri». */
  first_left_at: string;
  last_left_at: string;
  /** Necha marta qoldirildi (shu davrda). */
  times: number;
  left_by: string | null;
  post_id: string | null;
};

const canonicalId = (value: unknown): string | null => {
  const text =
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
          .trim()
          .replace(/^0+(?=\d)/, '')
      : '';
  return POSITIVE_ID.test(text) ? text : null;
};

const idList = (value: unknown): string[] =>
  Array.from(
    new Set(
      (Array.isArray(value) ? (value as unknown[]) : [])
        .map(canonicalId)
        .filter((id): id is string => Boolean(id)),
    ),
  );

const cleanText = (value: unknown): string | null => {
  const text =
    typeof value === 'string'
      ? value
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, POST_DISPATCH_REASON_MAX_LENGTH)
      : '';
  return text || null;
};

const badRequest = (message: string): never => {
  throw new RpcException({ statusCode: 400, message });
};

@Injectable()
export class PostDispatchHistoryService {
  private readonly logger = new Logger(PostDispatchHistoryService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderTracking)
    private readonly trackingRepo: Repository<OrderTracking>,
    private readonly custody: OrderCustodyService,
  ) {}

  async annotate(payload: Record<string, unknown> | null | undefined) {
    const postId = canonicalId(payload?.post_id);
    if (!postId) badRequest("post_id noto'g'ri");
    const requester = (payload?.requester ?? {}) as {
      id?: unknown;
      roles?: unknown;
    };
    const changedBy = canonicalId(requester.id) ?? 'system';
    const roles = Array.isArray(requester.roles)
      ? (requester.roles as unknown[]).filter(
          (role): role is string => typeof role === 'string',
        )
      : [];
    const rawDestination: unknown = payload?.destination;
    const destination =
      rawDestination && typeof rawDestination === 'object'
        ? (rawDestination as Record<string, unknown>)
        : null;
    const destinationMeta =
      destination &&
      (destination.kind === 'branch' || destination.kind === 'courier')
        ? { kind: destination.kind, id: canonicalId(destination.id) }
        : null;

    const leftBehindRaw = (payload?.left_behind ?? null) as Record<
      string,
      unknown
    > | null;
    const unscannedRaw = (payload?.unscanned ?? null) as Record<
      string,
      unknown
    > | null;
    const manualRaw = (payload?.manual ?? null) as Record<
      string,
      unknown
    > | null;
    const hqReceivedRaw = (payload?.hq_unscanned_received ?? null) as Record<
      string,
      unknown
    > | null;

    const leftBehindIds = idList(leftBehindRaw?.order_ids);
    const leftBehindReason = leftBehindRaw?.reason;
    if (leftBehindIds.length && !isPostLeftBehindReason(leftBehindReason)) {
      badRequest("left_behind.reason noto'g'ri");
    }
    const unscannedIds = idList(unscannedRaw?.order_ids);
    const unscannedReason = cleanText(unscannedRaw?.reason);
    if (unscannedIds.length && !unscannedReason) {
      badRequest('unscanned.reason majburiy');
    }
    const manualIds = idList(manualRaw?.order_ids);
    const hqReceivedIds = idList(hqReceivedRaw?.order_ids);
    const hqReceivedBranchName = cleanText(hqReceivedRaw?.branch_name);

    const entries: Array<{ orderId: string; kind: AnnotateKind }> = [
      ...leftBehindIds.map((orderId) => ({
        orderId,
        kind: 'left_behind' as const,
      })),
      ...unscannedIds.map((orderId) => ({
        orderId,
        kind: 'unscanned' as const,
      })),
      ...manualIds.map((orderId) => ({ orderId, kind: 'manual' as const })),
      ...hqReceivedIds.map((orderId) => ({
        orderId,
        kind: 'hq_unscanned_received' as const,
      })),
    ];
    if (!entries.length) {
      return successRes({ written: 0, missing_order_ids: [] });
    }
    if (entries.length > POST_DISPATCH_HISTORY_MAX_IDS) {
      badRequest(
        `Bir so'rovda ko'pi bilan ${POST_DISPATCH_HISTORY_MAX_IDS} ta yozuv`,
      );
    }

    const reason = isPostLeftBehindReason(leftBehindReason)
      ? leftBehindReason
      : null;
    const leftBehindLabel = reason
      ? POST_LEFT_BEHIND_REASON_LABELS[reason]
      : '';
    const leftBehindNote = cleanText(leftBehindRaw?.note);
    const trackingRole = this.custody.toTrackingRole(roles);

    const allIds = Array.from(new Set(entries.map((entry) => entry.orderId)));
    let written = 0;
    const missing: string[] = [];
    await this.dataSource.transaction(async (manager) => {
      const orders = await manager.getRepository(Order).find({
        where: { id: In(allIds) },
        select: ['id', 'status'],
      });
      const statusById = new Map(
        orders.map((order) => [String(order.id), order.status]),
      );
      const trackingRepo = manager.getRepository(OrderTracking);
      for (const entry of entries) {
        const status = statusById.get(entry.orderId);
        if (!status) {
          missing.push(entry.orderId);
          continue;
        }
        const base = {
          order_id: entry.orderId,
          from_status: status,
          to_status: status,
          changed_by: changedBy,
          changed_by_role: trackingRole,
        };
        if (entry.kind === 'left_behind') {
          await this.custody.createTrackingEvent(
            {
              ...base,
              action: POST_TRACKING_ACTIONS.LEFT_BEHIND,
              old_value: { status, post_id: postId },
              new_value: { status, post_id: postId },
              description:
                `Pochta #${postId} jo'natilganda Bosh ofisda qoldirildi: ${leftBehindLabel}` +
                (leftBehindNote ? ` — ${leftBehindNote}` : ''),
              metadata: {
                post_id: postId,
                reason,
                reason_label: leftBehindLabel,
                note: leftBehindNote,
                destination: destinationMeta,
              },
              note: leftBehindNote ?? leftBehindLabel,
              skip_notification: true,
            },
            trackingRepo,
          );
        } else if (entry.kind === 'unscanned') {
          await this.custody.createTrackingEvent(
            {
              ...base,
              action: POST_TRACKING_ACTIONS.UNSCANNED_SELECTED,
              description: `Bosh ofis jo'natishida skansiz tanlandi (superadmin): ${unscannedReason}`,
              metadata: {
                post_id: postId,
                reason: unscannedReason,
                destination: destinationMeta,
              },
              note: unscannedReason,
              skip_notification: true,
            },
            trackingRepo,
          );
        } else if (entry.kind === 'hq_unscanned_received') {
          await this.custody.createTrackingEvent(
            {
              ...base,
              action: POST_TRACKING_ACTIONS.HQ_UNSCANNED_RECEIVED,
              description:
                `Bosh ofis skanerlamagan: pochta #${postId} dan qolgan buyurtma ` +
                `filial qabulida skanerlanib olindi` +
                (hqReceivedBranchName ? ` (${hqReceivedBranchName})` : ''),
              metadata: {
                post_id: postId,
                destination: destinationMeta,
                branch_name: hqReceivedBranchName,
              },
              note: 'Bosh ofis skanerlamagan',
              skip_notification: true,
            },
            trackingRepo,
          );
        } else {
          await this.custody.createTrackingEvent(
            {
              ...base,
              action: POST_TRACKING_ACTIONS.MANUAL_ENTRY,
              description:
                "Bosh ofis jo'natishida QR o'qilmadi — EL raqami qo'lda kiritildi",
              metadata: { post_id: postId, destination: destinationMeta },
              note: "qo'lda",
              skip_notification: true,
            },
            trackingRepo,
          );
        }
        written += 1;
      }
    });
    if (missing.length) {
      this.logger.warn(
        `post_dispatch.annotate: pochta #${postId} — ${missing.length} ta buyurtma topilmadi (${missing.slice(0, 10).join(',')})`,
      );
    }
    return successRes({ written, missing_order_ids: missing });
  }

  async findLeftBehind(payload: { order_ids?: unknown } | null | undefined) {
    const ids = idList(payload?.order_ids);
    if (ids.length > POST_DISPATCH_HISTORY_MAX_IDS) {
      badRequest(
        `Bir so'rovda ko'pi bilan ${POST_DISPATCH_HISTORY_MAX_IDS} ta buyurtma`,
      );
    }
    const result: PostLeftBehindInfo[] = [];
    for (let start = 0; start < ids.length; start += QUERY_CHUNK) {
      result.push(
        ...(await this.findLeftBehindChunk(
          ids.slice(start, start + QUERY_CHUNK),
        )),
      );
    }
    return successRes(result);
  }

  /**
   * TC7: Bosh ofisda (`branch_id` = HQ) hozir qolib ketgan buyurtmalar —
   * soni, pochtalari va eng eskisi. Nomzodlar — `post_left_behind` qatori bor
   * HQ buyurtmalari (yangi tur, kam); «hozir» qoidasi `findLeftBehind` bilan
   * AYNI (oxirgi haqiqiy holat o'zgarishidan keyingi qoldirish).
   */
  async summarizeLeftBehind(
    payload: { hq_branch_id?: unknown } | null | undefined,
  ): Promise<PostLeftBehindSummary> {
    const hqBranchId = canonicalId(payload?.hq_branch_id);
    if (!hqBranchId) {
      return { count: 0, posts_count: 0, oldest_left_at: null };
    }
    const candidates = await this.trackingRepo
      .createQueryBuilder('t')
      .innerJoin(Order, 'o', 'o.id = t.order_id')
      .select('DISTINCT t.order_id', 'order_id')
      .where('t.action = :action', {
        action: POST_TRACKING_ACTIONS.LEFT_BEHIND,
      })
      .andWhere('o.branch_id = :hqBranchId', { hqBranchId })
      .andWhere('o.isDeleted = :isDeleted', { isDeleted: false })
      .getRawMany<{ order_id: string }>();
    const ids = idList(candidates.map((row) => row.order_id));
    const active: PostLeftBehindInfo[] = [];
    for (let start = 0; start < ids.length; start += QUERY_CHUNK) {
      active.push(
        ...(await this.findLeftBehindChunk(
          ids.slice(start, start + QUERY_CHUNK),
        )),
      );
    }
    const posts = new Set(
      active.map((row) => row.post_id).filter((id): id is string => !!id),
    );
    const oldest = active.reduce<string | null>(
      (min, row) =>
        !min || row.first_left_at < min ? row.first_left_at : min,
      null,
    );
    return {
      count: active.length,
      posts_count: posts.size,
      oldest_left_at: oldest,
    };
  }

  private async findLeftBehindChunk(
    ids: string[],
  ): Promise<PostLeftBehindInfo[]> {
    if (!ids.length) return [];
    const leftRows = await this.trackingRepo
      .createQueryBuilder('t')
      .select('t.order_id', 'order_id')
      .addSelect('t.created_at', 'created_at')
      .addSelect('t.metadata', 'metadata')
      .addSelect('t.changed_by', 'changed_by')
      .where('t.order_id IN (:...ids)', { ids })
      .andWhere('t.action = :action', {
        action: POST_TRACKING_ACTIONS.LEFT_BEHIND,
      })
      .orderBy('t.created_at', 'ASC')
      .getRawMany<{
        order_id: string;
        created_at: Date | string;
        metadata: Record<string, unknown> | null;
        changed_by: string | null;
      }>();
    if (!leftRows.length) return [];
    const leftOrderIds = Array.from(
      new Set(leftRows.map((row) => String(row.order_id))),
    );
    // Oxirgi HAQIQIY holat o'zgarishi (jo'natildi, qaytarildi …) — undan
    // oldingi qoldirishlar eski davrniki.
    const changeRows = await this.trackingRepo
      .createQueryBuilder('t')
      .select('t.order_id', 'order_id')
      .addSelect('MAX(t.created_at)', 'changed_at')
      .where('t.order_id IN (:...ids)', { ids: leftOrderIds })
      .andWhere('t.from_status IS DISTINCT FROM t.to_status')
      .groupBy('t.order_id')
      .getRawMany<{ order_id: string; changed_at: Date | string | null }>();
    const changedAt = new Map(
      changeRows.map((row) => [
        String(row.order_id),
        row.changed_at ? new Date(row.changed_at).getTime() : 0,
      ]),
    );

    const byOrder = new Map<string, PostLeftBehindInfo>();
    for (const row of leftRows) {
      const orderId = String(row.order_id);
      const at = new Date(row.created_at);
      if (Number.isNaN(at.getTime())) continue;
      if (at.getTime() <= (changedAt.get(orderId) ?? 0)) continue;
      const meta = row.metadata ?? {};
      const reason = isPostLeftBehindReason(meta.reason) ? meta.reason : null;
      const iso = at.toISOString();
      const current = byOrder.get(orderId);
      const info: PostLeftBehindInfo = {
        order_id: orderId,
        reason,
        reason_label: reason ? POST_LEFT_BEHIND_REASON_LABELS[reason] : null,
        note: cleanText(meta.note),
        first_left_at: current?.first_left_at ?? iso,
        last_left_at: iso,
        times: (current?.times ?? 0) + 1,
        left_by: row.changed_by ?? null,
        post_id: canonicalId(meta.post_id),
      };
      byOrder.set(orderId, info);
    }
    return [...byOrder.values()];
  }
}
