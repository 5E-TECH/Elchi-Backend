import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import { OutboxService, rmqSend } from '@app/common';
import { OrderLookupService } from '../lookup/order-lookup.service';
import {
  NOTIFICATION_DISPATCH_PATTERN,
  NOTIFICATION_OUTBOX_TARGET,
} from '../notification/order-notification.service';
import {
  buildHqLeftoverDigestPayload,
  type HqLeftoverDigestSlot,
} from './hq-leftover-digest';
import { PostDispatchHistoryService } from './post-dispatch-history.service';

export const HQ_LEFTOVER_DIGEST_LOCK = 'order:hq_leftover_daily';

export interface HqLeftoverDigestResult {
  /** Qulf shu replikada olindi (yugurish bajarildi). */
  locked: boolean;
  /** Xabar navbatga qo'yildi. */
  sent: boolean;
  count: number;
}

const SYSTEM_REQUESTER = Object.freeze({
  id: 'system',
  roles: ['superadmin'],
});

type BranchUserRow = {
  user_id?: unknown;
  role?: unknown;
  user?: { id?: unknown; role?: unknown } | null;
};

/**
 * TC7 — ish kuni almashganda Bosh ofis qoldiqlari jamlanmasi (BITTA xabar).
 * Takrordan himoya: advisory qulf (bir replika) va kundan barqaror
 * `client_request_id` (notification-service dedup'i).
 */
@Injectable()
export class HqLeftoverDigestService {
  private readonly logger = new Logger(HqLeftoverDigestService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly history: PostDispatchHistoryService,
    private readonly outbox: OutboxService,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Optional() private readonly lookup?: OrderLookupService,
  ) {}

  async run(
    slot: HqLeftoverDigestSlot,
    now: Date = new Date(),
  ): Promise<HqLeftoverDigestResult> {
    // RPC'lar tranzaksiyadan OLDIN (qulf ushlab RPC kutilmasin).
    const hqBranchId = await Promise.resolve(this.lookup?.getHqBranchId())
      .then((id) => (id ? String(id) : null))
      .catch(() => null);
    if (!hqBranchId) {
      throw new Error('Bosh ofis aniqlanmadi (branch.find_hq)');
    }
    const summary = await this.history.summarizeLeftBehind({
      hq_branch_id: hqBranchId,
    });
    if (summary.count <= 0) {
      return { locked: true, sent: false, count: 0 };
    }
    const registratorIds = await this.hqRegistratorIds(hqBranchId);
    const payload = buildHqLeftoverDigestPayload(
      summary,
      slot,
      registratorIds,
      now,
    );
    if (!payload) return { locked: true, sent: false, count: summary.count };

    const result = await this.dataSource.transaction(async (manager) => {
      const [lock] = await manager.query<Array<{ locked?: boolean }>>(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS "locked"',
        [HQ_LEFTOVER_DIGEST_LOCK],
      );
      if (!lock?.locked) {
        return { locked: false, sent: false, count: summary.count };
      }
      await this.outbox.enqueue(
        NOTIFICATION_OUTBOX_TARGET,
        NOTIFICATION_DISPATCH_PATTERN,
        payload,
        { manager },
      );
      return { locked: true, sent: true, count: summary.count };
    });
    if (result.sent) {
      this.logger.log(
        `Bosh ofis qoldiqlari eslatmasi (${slot.day}): ${summary.count} ta, ` +
          `registratorlar ${registratorIds.length} ta + superadminlar`,
      );
    }
    return result;
  }

  /**
   * Bosh ofisga REGISTRATOR bo'lib biriktirilganlar. Javob bermasa —
   * bo'sh (xabar baribir superadminlarga ketadi).
   */
  private async hqRegistratorIds(hqBranchId: string): Promise<string[]> {
    try {
      const response = await rmqSend<{ data?: BranchUserRow[] }>(
        this.branchClient,
        { cmd: 'branch.user.find_by_branch' },
        { branch_id: hqBranchId, requester: SYSTEM_REQUESTER },
        { attachRequestId: false, retries: 1 },
      );
      const rows = Array.isArray(response?.data) ? response.data : [];
      return Array.from(
        new Set(
          rows
            .filter(
              (row) =>
                String((row?.role ?? '') as string).toLowerCase() ===
                'registrator',
            )
            .map((row) => String((row?.user_id ?? '') as string).trim())
            .filter((id) => /^[1-9]\d*$/.test(id)),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `Bosh ofis registratorlari olinmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }
}
