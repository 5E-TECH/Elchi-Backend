import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  SERVICE_SWITCH_DURATION_MAX_MINUTES,
  SERVICE_SWITCH_DURATION_MIN_MINUTES,
  SERVICE_SWITCH_PUBLIC_TEXT_KEYS,
  SERVICE_SWITCH_REASON_MAX,
  SERVICE_SWITCH_REASON_MIN,
  SERVICE_SWITCH_SCOPES,
  TEZKOR_DISPATCH_ERROR_CODES as CODES,
  isServiceSwitchPublicTextKey,
  serviceSwitchPublicText,
  type ServiceSwitchActiveView,
  type ServiceSwitchScope,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { ServiceSwitch } from '../entities/service-switch.entity';
import {
  dispatchFail,
  quoteTablePath,
  requireId,
} from '../common/dispatch-fail';

export interface SwitchRequester {
  id?: unknown;
  role?: unknown;
}

export interface SwitchListPayload {
  status?: unknown;
  limit?: unknown;
}

export interface SwitchSetPayload {
  scope?: unknown;
  district_id?: unknown;
  reason_internal?: unknown;
  public_text_key?: unknown;
  duration_minutes?: unknown;
  requester?: SwitchRequester;
  request_id?: string;
}

export interface SwitchClearPayload {
  id?: unknown;
  note?: unknown;
  requester?: SwitchRequester;
  request_id?: string;
}

interface SwitchRow {
  id: string;
  scope: ServiceSwitchScope;
  district_id: string | null;
  reason_internal: string;
  public_text_key: string;
  started_by: string;
  started_at: Date;
  ended_by: string | null;
  ended_at: Date | null;
  end_note: string | null;
  active: boolean;
}

const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;
const ACTIVE_WINDOW = `"started_at" <= now() AND (("ended_at" IS NULL) OR "ended_at" > now())`;

const iso = (value: Date | null): string | null =>
  value ? new Date(value).toISOString() : null;

/**
 * Elchi Tezkor (BE-03 PR-A) — pauza kalitlari (DP-07, `service_switch`).
 *
 *  - `scope`: `all` (butun xizmat), `express` (faqat tezkor), `district`
 *    (`district_id`). Faol oyna: `started_at <= now() < ended_at`
 *    (`ended_at` NULL — cheksiz). `duration_minutes` berilsa — `ended_at`
 *    oldindan yoziladi (o'zi tugaydi).
 *  - Bir scope'da (tuman — bitta tumanda) bitta faol pauza:
 *    `pg_advisory_xact_lock` ostida tekshiriladi, aks holda 409
 *    `SERVICE_SWITCH_ALREADY_ACTIVE` (`switch_id`).
 *  - `reason_internal` faqat xodimlarga (ro'yxat); order-service'ga
 *    (`dispatch.switch.active`) va do'konga — faqat `public_text_key`.
 *  - Yangi buyurtma yaratish (`SERVICE_PAUSED`) shu jadvaldan; yo'ldagi
 *    buyurtmalar davom etadi. Yangi `dispatch_job` ochmaslik — PR-B.
 */
@Injectable()
export class ServiceSwitchService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private table(): string {
    return quoteTablePath(this.dataSource.getMetadata(ServiceSwitch).tablePath);
  }

  private columns(): string {
    return `"id"::text AS id, "scope", "district_id"::text AS district_id,
            "reason_internal", "public_text_key", "started_by"::text AS started_by,
            "started_at", "ended_by"::text AS ended_by, "ended_at", "end_note",
            (${ACTIVE_WINDOW}) AS active`;
  }

  private view(row: SwitchRow) {
    return {
      id: row.id,
      scope: row.scope,
      district_id: row.district_id,
      reason_internal: row.reason_internal,
      public_text_key: row.public_text_key,
      public_text: serviceSwitchPublicText(row.public_text_key),
      started_by: row.started_by,
      started_at: iso(row.started_at),
      ended_by: row.ended_by,
      ended_at: iso(row.ended_at),
      end_note: row.end_note,
      active: Boolean(row.active),
    };
  }

  /** Xodimlar ro'yxati: `status=active` (sukut) yoki `all` (oxirgilari). */
  async list(payload: SwitchListPayload) {
    const status = payload?.status === 'all' ? 'all' : 'active';
    const rawLimit = Math.floor(Number(payload?.limit));
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, LIST_LIMIT_MAX)
        : LIST_LIMIT_DEFAULT;
    const rows = await this.dataSource.query<SwitchRow[]>(
      `SELECT ${this.columns()} FROM ${this.table()}
        ${status === 'active' ? `WHERE ${ACTIVE_WINDOW}` : ''}
        ORDER BY "started_at" DESC, "id" DESC
        LIMIT $1`,
      [limit],
    );
    return successRes(
      {
        items: rows.map((row) => this.view(row)),
        status,
        public_text_keys: SERVICE_SWITCH_PUBLIC_TEXT_KEYS,
      },
      200,
      'Pauza kalitlari',
    );
  }

  /** order-service uchun: faol pauzalar, ichki sababsiz. */
  async active() {
    const rows = await this.dataSource.query<SwitchRow[]>(
      `SELECT ${this.columns()} FROM ${this.table()}
        WHERE ${ACTIVE_WINDOW}
        ORDER BY "started_at" ASC, "id" ASC`,
    );
    const items: ServiceSwitchActiveView[] = rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      district_id: row.district_id,
      public_text_key: row.public_text_key,
      started_at: iso(row.started_at) ?? '',
      ended_at: iso(row.ended_at),
    }));
    return successRes(
      { items, checked_at: new Date().toISOString() },
      200,
      'Faol pauzalar',
    );
  }

  async set(payload: SwitchSetPayload) {
    const startedBy = requireId(payload?.requester?.id, 'requester.id');
    const scope = payload?.scope;
    if (
      typeof scope !== 'string' ||
      !(SERVICE_SWITCH_SCOPES as readonly string[]).includes(scope)
    ) {
      this.invalid('scope', 'scope — all, express yoki district');
    }
    const districtId =
      scope === 'district'
        ? requireId(payload?.district_id, 'district_id')
        : null;
    if (scope !== 'district' && payload?.district_id != null) {
      this.invalid('district_id', 'district_id faqat scope=district uchun');
    }
    const reason =
      typeof payload?.reason_internal === 'string'
        ? payload.reason_internal.trim()
        : '';
    if (
      reason.length < SERVICE_SWITCH_REASON_MIN ||
      reason.length > SERVICE_SWITCH_REASON_MAX
    ) {
      this.invalid(
        'reason_internal',
        `Ichki sabab majburiy (${SERVICE_SWITCH_REASON_MIN}–${SERVICE_SWITCH_REASON_MAX} belgi)`,
      );
    }
    const textKey = payload?.public_text_key;
    if (!isServiceSwitchPublicTextKey(textKey)) {
      this.invalid(
        'public_text_key',
        "public_text_key ruxsat etilgan ro'yxatda yo'q",
      );
    }
    let duration: number | null = null;
    if (payload?.duration_minutes != null) {
      const value = Number(payload.duration_minutes);
      if (
        !Number.isInteger(value) ||
        value < SERVICE_SWITCH_DURATION_MIN_MINUTES ||
        value > SERVICE_SWITCH_DURATION_MAX_MINUTES
      ) {
        this.invalid(
          'duration_minutes',
          `duration_minutes — ${SERVICE_SWITCH_DURATION_MIN_MINUTES}…${SERVICE_SWITCH_DURATION_MAX_MINUTES}`,
        );
      }
      duration = value;
    }

    const row = await this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `${this.table()}:set`,
      ]);
      const conflict = await manager.query<Array<{ id: string }>>(
        `SELECT "id"::text AS id FROM ${this.table()}
          WHERE ${ACTIVE_WINDOW} AND "scope" = $1
            AND ("district_id" IS NOT DISTINCT FROM $2::bigint)
          LIMIT 1`,
        [scope, districtId],
      );
      if (conflict[0]) {
        dispatchFail(409, 'Bu doirada faol pauza allaqachon bor', {
          code: CODES.SWITCH_ALREADY_ACTIVE,
          switch_id: conflict[0].id,
        });
      }
      const [created] = await manager.query<SwitchRow[]>(
        `INSERT INTO ${this.table()}
           ("scope", "district_id", "reason_internal", "public_text_key",
            "started_by", "started_at", "ended_at")
         VALUES ($1, $2, $3, $4, $5, now(),
                 CASE WHEN $6::int IS NULL THEN NULL
                      ELSE now() + make_interval(mins => $6::int) END)
         RETURNING ${this.columns()}`,
        [scope, districtId, reason, textKey, startedBy, duration],
      );
      return created;
    });
    return successRes(this.view(row), 201, 'Pauza yoqildi');
  }

  async clear(payload: SwitchClearPayload) {
    const id = requireId(payload?.id, 'id');
    const endedBy = requireId(payload?.requester?.id, 'requester.id');
    const note =
      typeof payload?.note === 'string' && payload.note.trim()
        ? payload.note.trim().slice(0, SERVICE_SWITCH_REASON_MAX)
        : null;
    const result = await this.dataSource.transaction(async (manager) => {
      const [row] = await manager.query<SwitchRow[]>(
        `SELECT ${this.columns()} FROM ${this.table()} WHERE "id" = $1 FOR UPDATE`,
        [id],
      );
      if (!row) {
        dispatchFail(404, 'Pauza topilmadi', { code: CODES.SWITCH_NOT_FOUND });
      }
      if (!row.active) return { row, already_ended: true };
      // TypeORM (postgres): UPDATE … RETURNING → `[rows, affected]`.
      const [[updated]] = await manager.query<[SwitchRow[], number]>(
        `UPDATE ${this.table()} SET
           "ended_at" = GREATEST(now(), "started_at" + interval '1 millisecond'),
           "ended_by" = $2, "end_note" = $3, "updated_at" = now()
         WHERE "id" = $1
         RETURNING ${this.columns()}`,
        [id, endedBy, note],
      );
      return { row: updated, already_ended: false };
    });
    return successRes(
      { ...this.view(result.row), already_ended: result.already_ended },
      200,
      result.already_ended ? 'Pauza allaqachon tugagan' : "Pauza o'chirildi",
    );
  }

  private invalid(field: string, message: string): never {
    dispatchFail(400, message, { code: CODES.INPUT_INVALID, field });
  }
}
