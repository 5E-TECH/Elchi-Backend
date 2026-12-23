import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import {
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_COURIER_PROFILE_CMD,
  TEZKOR_SETTINGS_CMD,
  rmqSend,
  type CityDispatchSnapshot,
  type TezkorCourierProfileView,
} from '@app/common';
import { rethrowRemote } from './dispatch-fail';

const PROFILE_TIMEOUT_MS = 3_000;
const SETTINGS_TIMEOUT_MS = 3_000;
const HQ_TIMEOUT_MS = 3_000;
const SNAPSHOT_TIMEOUT_MS = 5_000;
/** Tezkor sozlamalari keshi (pilot, calendar, storage). */
export const TEZKOR_SETTINGS_CACHE_MS = 30_000;
/** HQ filiali kamdan-kam o'zgaradi. */
export const HQ_BRANCH_CACHE_MS = 5 * 60_000;

type SettingsMap = Record<string, unknown>;

/**
 * Elchi Tezkor (BE-03 PR-A) — dispatch-service'ning boshqa servislarga
 * RPC'lari (identity profil, branch HQ, order `tezkor_settings`).
 * Sozlamalar va HQ keshlanadi; manba ishlamasa eski kesh ishlatiladi,
 * kesh yo'q bo'lsa sozlamalar — kod sukuti (`hq_couriers_only = true`,
 * ya'ni xavfsiz tomoni), HQ — 503.
 */
@Injectable()
export class DispatchExternalsService {
  private readonly logger = new Logger(DispatchExternalsService.name);
  private settings: { at: number; value: SettingsMap } | null = null;
  private hq: { at: number; value: string | null } | null = null;
  now = () => Date.now();

  constructor(
    @Inject('IDENTITY') private readonly identity: ClientProxy,
    @Inject('BRANCH') private readonly branch: ClientProxy,
    @Inject('ORDER') private readonly order: ClientProxy,
  ) {}

  async courierProfile(courierId: string): Promise<TezkorCourierProfileView> {
    try {
      return await rmqSend<TezkorCourierProfileView>(
        this.identity,
        { cmd: TEZKOR_COURIER_PROFILE_CMD.get },
        { courier_id: courierId },
        { timeoutMs: PROFILE_TIMEOUT_MS, retries: 1, attachRequestId: false },
      );
    } catch (error) {
      rethrowRemote(
        error,
        "Kuryer profili olinmadi — birozdan keyin qayta urinib ko'ring",
      );
    }
  }

  /** `tezkor_settings` guruhlari: `{ group: payload }` (manba yo'q — `{}`, kod sukuti). */
  async tezkorSettings(): Promise<SettingsMap> {
    return (await this.loadSettings()) ?? {};
  }

  /**
   * Bitta guruh — faqat haqiqatda o'qilgan qiymat (`ok: false` — manba
   * ishlamadi va kesh yo'q). Xavfli amallar (GPS tarixini o'chirish) uchun.
   */
  async tezkorSettingsStrict(
    group: string,
  ): Promise<{ ok: boolean; payload: unknown }> {
    const map = await this.loadSettings();
    return map
      ? { ok: true, payload: map[group] }
      : { ok: false, payload: null };
  }

  private async loadSettings(): Promise<SettingsMap | null> {
    const now = this.now();
    if (this.settings && now - this.settings.at < TEZKOR_SETTINGS_CACHE_MS) {
      return this.settings.value;
    }
    try {
      const res = await rmqSend<{
        data?: { items?: Array<{ group?: unknown; payload?: unknown }> };
      }>(
        this.order,
        { cmd: TEZKOR_SETTINGS_CMD.list },
        {},
        { timeoutMs: SETTINGS_TIMEOUT_MS, retries: 1, attachRequestId: false },
      );
      const value: SettingsMap = {};
      for (const item of res?.data?.items ?? []) {
        if (typeof item?.group === 'string') value[item.group] = item.payload;
      }
      this.settings = { at: now, value };
      return value;
    } catch (error) {
      this.logger.warn(
        `tezkor_settings olinmadi (${(error as Error)?.message ?? String(error)}) — ${
          this.settings ? 'eski kesh' : 'kod sukuti'
        }`,
      );
      return this.settings?.value ?? null;
    }
  }

  /** HQ filiali id'si (`branch.find_hq`); topilmasa — null. */
  /**
   * BE-03 PR-B: buyurtma suratlari (`order.city.dispatch_snapshots`) —
   * `order_ids` bo'yicha yoki `searching`/`escalated` ro'yxati (kursor).
   * Xato — chaqiruvchiga (sverka keyingi turda qayta urinadi).
   */
  async orderSnapshots(payload: {
    order_ids?: string[];
    after_order_id?: string | null;
    limit?: number;
  }): Promise<CityDispatchSnapshot[]> {
    const res = await rmqSend<{ data?: { items?: CityDispatchSnapshot[] } }>(
      this.order,
      { cmd: TEZKOR_CITY_ORDER_CMD.dispatchSnapshots },
      payload,
      { timeoutMs: SNAPSHOT_TIMEOUT_MS, retries: 1, attachRequestId: false },
    );
    return Array.isArray(res?.data?.items) ? res.data.items : [];
  }

  async hqBranchId(): Promise<string | null> {
    const now = this.now();
    if (this.hq && now - this.hq.at < HQ_BRANCH_CACHE_MS) return this.hq.value;
    try {
      const res = await rmqSend<{ data?: { id?: unknown } | null }>(
        this.branch,
        { cmd: 'branch.find_hq' },
        {},
        { timeoutMs: HQ_TIMEOUT_MS, retries: 1, attachRequestId: false },
      );
      const id = res?.data?.id;
      const value =
        typeof id === 'string' || typeof id === 'number' ? String(id) : null;
      this.hq = { at: now, value };
      return value;
    } catch (error) {
      if (this.hq) return this.hq.value;
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      if (status === 404) {
        this.hq = { at: now, value: null };
        return null;
      }
      rethrowRemote(
        error,
        "Filial ma'lumoti olinmadi — birozdan keyin qayta urinib ko'ring",
      );
    }
  }
}
