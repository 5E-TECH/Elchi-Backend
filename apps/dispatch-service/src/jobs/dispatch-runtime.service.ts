import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  dispatchFlagOff,
  dispatchHealthVerdict,
  type DispatchBackgroundJob,
} from '@app/common';
import { quoteTablePath } from '../common/dispatch-fail';
import { DispatchSettingsService } from '../common/dispatch-settings.service';
import { DispatchRuntime } from '../entities/dispatch-runtime.entity';
import { dispatchTables, returnedRows } from '../offers/dispatch-rows';

/** Qo'lda rejim ijarasi (`dispatch_runtime.manual_mode`). */
export interface ManualModeView {
  active: boolean;
  since: string | null;
  until: string | null;
  reason: string | null;
}

export const MANUAL_MODE_KEY = 'manual_mode';
/** Ijara chegarasi (gateway 60 s so'raydi; xato qiymat — qisqartiriladi). */
const MANUAL_LEASE_MAX_SECONDS = 3_600;
const REASON_MAX = 200;

const iso = (value: unknown): string | null => {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
};

/**
 * Elchi Tezkor (BE-03 PR-C) — dispatch ish vaqti holati
 * (`dispatch_runtime`):
 *  - fon ishlarining yurak urishi (J-35 sog'liq tekshiruvi o'qiydi);
 *  - bitta ishchi qulfi (`pg_try_advisory_lock`, alohida ulanishda —
 *    replikalar ko'p bo'lsa ham ish bir vaqtda bitta joyda);
 *  - qo'lda rejim ijarasi (DP-09): faol bo'lsa yangi ishlar
 *    `mode = manual` bilan ochiladi (J-01 ularga tegmaydi); o'chirilganda
 *    yoki ijara tugaganda `searching`/`offered` qo'lda ishlar avtomatikka
 *    qaytadi (`next_action_at = now`).
 */
@Injectable()
export class DispatchRuntimeService {
  private readonly logger = new Logger(DispatchRuntimeService.name);
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly settings: DispatchSettingsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private table(): string {
    return quoteTablePath(
      this.dataSource.getMetadata(DispatchRuntime).tablePath,
    );
  }

  /** J-01 shu replikada yoqilganmi (`DISPATCH_TICK=off`, `NODE_ENV=test` — yo'q). */
  tickEnabled(): boolean {
    const read = (key: string) =>
      this.config ? this.config.get<string>(key) : process.env[key];
    return !dispatchFlagOff(read('DISPATCH_TICK'), read('NODE_ENV'));
  }

  /* ─── bitta ishchi ─────────────────────────────────────────────────── */

  /**
   * `fn` faqat qulf olinganda ishlaydi (sessiya darajasidagi advisory
   * qulf alohida ulanishda; `fn` o'z tranzaksiyalarini ochadi). Kalit —
   * jadval yo'li + ish nomi (`hashtext`), sxemalar bir-biriga xalaqit
   * bermaydi.
   */
  async runExclusive<T>(
    job: DispatchBackgroundJob,
    fn: () => Promise<T>,
  ): Promise<{ ran: true; result: T } | { ran: false }> {
    const key = `${this.table()}:${job}`;
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      const [{ locked }] = (await runner.query(
        `SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS locked`,
        [key],
      )) as Array<{ locked: boolean }>;
      if (!locked) return { ran: false };
      try {
        return { ran: true, result: await fn() };
      } finally {
        await runner
          .query(`SELECT pg_advisory_unlock(hashtext($1)::bigint)`, [key])
          .catch(() => undefined);
      }
    } finally {
      await runner.release();
    }
  }

  /* ─── yurak urishi ─────────────────────────────────────────────────── */

  async heartbeat(
    job: DispatchBackgroundJob,
    info: { startedAt: Date; processed?: number; error?: string | null },
  ): Promise<void> {
    const now = this.now();
    await this.dataSource.query(
      `INSERT INTO ${this.table()} ("key", "value", "updated_at")
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT ("key") DO UPDATE
         SET "value" = EXCLUDED."value", "updated_at" = EXCLUDED."updated_at"`,
      [
        `heartbeat:${job}`,
        JSON.stringify({
          at: now.toISOString(),
          ms: Math.max(0, now.getTime() - info.startedAt.getTime()),
          processed: info.processed ?? 0,
          error: info.error ? info.error.slice(0, 200) : null,
        }),
        now,
      ],
    );
  }

  async heartbeats(): Promise<Record<string, Record<string, unknown>>> {
    const rows = await this.dataSource.query<
      Array<{ key: string; value: Record<string, unknown> }>
    >(
      `SELECT "key", "value" FROM ${this.table()} WHERE "key" LIKE 'heartbeat:%'`,
    );
    return Object.fromEntries(
      rows.map((row) => [row.key.slice('heartbeat:'.length), row.value]),
    );
  }

  /* ─── kalit → qiymat ───────────────────────────────────────────────── */

  async read(key: string): Promise<Record<string, unknown> | null> {
    const [row] = await this.dataSource.query<
      Array<{ value: Record<string, unknown> }>
    >(`SELECT "value" FROM ${this.table()} WHERE "key" = $1`, [key]);
    return row?.value ?? null;
  }

  /* ─── qo'lda rejim (DP-09) ─────────────────────────────────────────── */

  async manualMode(now = this.now()): Promise<ManualModeView> {
    const value = await this.read(MANUAL_MODE_KEY);
    const until = iso(value?.until);
    const active = until !== null && new Date(until).getTime() > now.getTime();
    return {
      active,
      since: active ? iso(value?.since) : null,
      until: active ? until : null,
      reason: active && typeof value?.reason === 'string' ? value.reason : null,
    };
  }

  /** Ijara: boshlanish vaqti saqlanadi, tugash — `now + lease`. */
  async enableManualMode(input: {
    leaseSeconds: number;
    reason: string | null;
  }): Promise<ManualModeView> {
    const now = this.now();
    const lease = Math.min(
      MANUAL_LEASE_MAX_SECONDS,
      Math.max(10, Math.floor(input.leaseSeconds) || 60),
    );
    const current = await this.manualMode(now);
    const value = {
      since:
        current.active && current.since ? current.since : now.toISOString(),
      until: new Date(now.getTime() + lease * 1000).toISOString(),
      reason: input.reason ? input.reason.slice(0, REASON_MAX) : null,
    };
    await this.dataSource.query(
      `INSERT INTO ${this.table()} ("key", "value", "updated_at")
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT ("key") DO UPDATE
         SET "value" = EXCLUDED."value", "updated_at" = EXCLUDED."updated_at"`,
      [MANUAL_MODE_KEY, JSON.stringify(value), now],
    );
    if (!current.active) {
      this.logger.warn(
        `Qo'lda rejim YOQILDI (DP-09): ${value.reason ?? 'sabab yo‘q'} — yangi ishlar mode=manual`,
      );
    }
    return { active: true, ...value };
  }

  /**
   * Qo'lda rejim o'chadi: ijara o'chiriladi, `searching`/`offered` qo'lda
   * ishlar avtomatikka (J-01 darhol oladi). Biriktirilgan qo'lda ishlar
   * (`assigned`, `mode = manual`) — tarix sifatida qoladi.
   */
  async disableManualMode(): Promise<{ resumed: number }> {
    const now = this.now();
    await this.dataSource.query(
      `DELETE FROM ${this.table()} WHERE "key" = $1`,
      [MANUAL_MODE_KEY],
    );
    const resumed = await this.resumeManualJobs(now);
    this.logger.log(
      `Qo'lda rejim o'chdi — ${resumed} ta ish avtomatik tanlashga qaytdi`,
    );
    return { resumed };
  }

  /** Ijara tugagan (gateway to'xtagan) — qo'lda ishlar avtomatikka. */
  async resumeIfLeaseExpired(): Promise<number> {
    const now = this.now();
    if ((await this.manualMode(now)).active) return 0;
    const resumed = await this.resumeManualJobs(now);
    if (resumed) {
      this.logger.warn(
        `Qo'lda rejim ijarasi tugagan — ${resumed} ta ish avtomatik tanlashga qaytdi`,
      );
    }
    return resumed;
  }

  private async resumeManualJobs(now: Date): Promise<number> {
    const tables = dispatchTables(this.dataSource.manager);
    const rows = returnedRows<{ order_id: string }>(
      await this.dataSource.query(
        `UPDATE ${tables.job} SET "mode" = 'auto', "next_action_at" = $1,
                "updated_at" = $1
          WHERE "mode" = 'manual' AND "status" IN ('searching', 'offered')
          RETURNING "order_id"::text AS order_id`,
        [now],
      ),
    );
    return rows.length;
  }

  /* ─── J-35 sog'liq ─────────────────────────────────────────────────── */

  async health() {
    const now = this.now();
    const settings = await this.settings.current();
    const tables = dispatchTables(this.dataSource.manager);
    const beats = await this.heartbeats();
    const [due] = await this.dataSource.query<
      Array<{ oldest: Date | null; searching: number; offered: number }>
    >(
      `SELECT min("next_action_at") FILTER (
                WHERE "mode" = 'auto' AND "next_action_at" <= $1) AS oldest,
              count(*) FILTER (WHERE "status" = 'searching')::int AS searching,
              count(*) FILTER (WHERE "status" = 'offered')::int AS offered
         FROM ${tables.job}
        WHERE "status" IN ('searching', 'offered')`,
      [now],
    );
    const [manualJobs] = await this.dataSource.query<Array<{ count: number }>>(
      `SELECT count(*)::int AS count FROM ${tables.job}
        WHERE "mode" = 'manual' AND "status" IN ('searching', 'offered')`,
    );
    const verdict = dispatchHealthVerdict({
      now,
      tickEnabled: this.tickEnabled(),
      tickHeartbeatAt: iso(beats.j01?.at),
      oldestDueAt: due?.oldest ?? null,
      settings,
    });
    const manual = await this.manualMode(now);
    return {
      ...verdict,
      checked_at: now.toISOString(),
      tick_enabled: this.tickEnabled(),
      manual_mode: manual,
      jobs: {
        searching: Number(due?.searching ?? 0),
        offered: Number(due?.offered ?? 0),
        manual_waiting: Number(manualJobs?.count ?? 0),
      },
      heartbeats: beats,
      yandex_router: String(
        (this.config
          ? this.config.get<string>('YANDEX_ROUTER_API_KEY')
          : process.env.YANDEX_ROUTER_API_KEY) ?? '',
      ).trim()
        ? 'configured'
        : 'not_configured',
    };
  }
}
