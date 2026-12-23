import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import {
  COURIER_LOCATION_PARTITION_DAYS_AHEAD,
  TEZKOR_DISPATCH_ERROR_CODES as CODES,
  TEZKOR_GPS_BATCH_MAX_POINTS,
  TEZKOR_GPS_RETENTION_DAYS_MAX,
  normalizeCourierLocationBatch,
  parseGpsRetentionDays,
  type CourierLocationPoint,
  type CourierLocationPointInput,
  type CourierLocationRejectReason,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { CourierLocation } from '../entities/courier-location.entity';
import { CourierShift } from '../entities/courier-shift.entity';
import { CourierState } from '../entities/courier-state.entity';
import { FraudSignal } from '../entities/fraud-signal.entity';
import {
  dispatchFail,
  quoteTablePath,
  requireId,
} from '../common/dispatch-fail';
import { DispatchExternalsService } from '../common/dispatch-externals.service';
import { DispatchSettingsService } from '../common/dispatch-settings.service';

export interface CourierLocationPayload {
  courier_id?: unknown;
  points?: unknown;
}

export interface PartitionMaintenanceResult {
  created: string[];
  dropped: string[];
  retention_days: number | null;
}

/** Signal tafsilotida saqlanadigan nuqtalar (ko'rib chiqish uchun). */
const SIGNAL_SAMPLE_POINTS = 5;

/** «bo'lim topilmadi» — `23514`, xabar `no partition of relation`. */
const isMissingPartition = (error: unknown): boolean => {
  const e = error as { code?: unknown; message?: unknown } | null;
  return (
    e?.code === '23514' &&
    typeof e.message === 'string' &&
    e.message.includes('no partition')
  );
};

/**
 * Elchi Tezkor (BE-03 PR-A) — GPS qabul qilish (K-10,
 * `dispatch.location.ingest`) va `courier_location` bo'limlari (J-29).
 *
 * Paket (≤ 20 nuqta) `normalizeCourierLocationBatch` bilan tekshiriladi:
 * tartibsiz kelgan nuqtalar saralanadi, takrorlar (PK) jim o'tkaziladi,
 * yomon nuqtalar sababi bilan sanaladi (ilova ularni qayta yubormaydi).
 * Soxta (`is_mock`) va imkonsiz sakrash nuqtalari trekka YOZILMAYDI —
 * `fraud_signal` (ochiq signal bittadan, takrorda `occurrences`) va
 * `courier_state.mock_suspected = true`; avtomatik jazo yo'q.
 *
 * Yozish: bitta ko'p qatorli INSERT (`unnest`) + bitta `courier_state`
 * UPDATE (eng yangi nuqta, `last_seen_at`). Smena ochiq bo'lmasa hech
 * narsa yozilmaydi (`rejected.no_shift`).
 */
@Injectable()
export class CourierLocationService {
  private readonly logger = new Logger(CourierLocationService.name);
  now = () => new Date();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly settings: DispatchSettingsService,
    private readonly externals: DispatchExternalsService,
  ) {}

  private table(entity: EntityTarget<ObjectLiteral>): string {
    return quoteTablePath(this.dataSource.getMetadata(entity).tablePath);
  }

  private schema(): string {
    const path = this.dataSource.getMetadata(CourierLocation).tablePath;
    const parts = path.split('.');
    if (parts.length > 1) return parts[0];
    const configured = (this.dataSource.options as { schema?: string }).schema;
    return configured || 'public';
  }

  async ingest(payload: CourierLocationPayload) {
    const courierId = requireId(payload?.courier_id, 'courier_id');
    const points = payload?.points;
    if (!Array.isArray(points) || points.length > TEZKOR_GPS_BATCH_MAX_POINTS) {
      dispatchFail(
        400,
        `points — 0…${TEZKOR_GPS_BATCH_MAX_POINTS} ta nuqta massivi bo'lishi kerak`,
        { code: CODES.INPUT_INVALID, field: 'points' },
      );
    }
    const now = this.now();
    const [state] = await this.dataSource.query<
      Array<{
        shift_id: string | null;
        work_state: string;
        lat: string | null;
        lng: string | null;
        last_gps_at: Date | null;
        started_at: Date | null;
        ended_at: Date | null;
      }>
    >(
      `SELECT s."shift_id"::text AS shift_id, s."work_state", s."lat", s."lng",
              s."last_gps_at", sh."started_at", sh."ended_at"
         FROM ${this.table(CourierState)} s
         LEFT JOIN ${this.table(CourierShift)} sh ON sh."id" = s."shift_id"
        WHERE s."courier_id" = $1`,
      [courierId],
    );
    if (!state?.shift_id || !state.started_at || state.ended_at) {
      return successRes(
        {
          accepted: 0,
          duplicates: 0,
          rejected: points.length > 0 ? { no_shift: points.length } : {},
          shift_open: false,
          server_time: now.toISOString(),
        },
        200,
        'Smena ochiq emas — nuqtalar yozilmadi',
      );
    }

    const settings = await this.settings.current();
    const last =
      state.last_gps_at && state.lat !== null && state.lng !== null
        ? {
            lat: Number(state.lat),
            lng: Number(state.lng),
            recorded_at: new Date(state.last_gps_at),
          }
        : null;
    const batch = normalizeCourierLocationBatch({
      points: points as CourierLocationPointInput[],
      now,
      shiftStartedAt: new Date(state.started_at),
      last,
      settings,
    });

    const inserted = await this.insertPoints(
      courierId,
      state.shift_id,
      batch.accepted,
    );
    const flagged = batch.mock.length > 0 || batch.jumps.length > 0;
    if (batch.mock.length > 0) {
      await this.raiseSignal(courierId, 'mock_location', {
        count: batch.mock.length,
        shift_id: state.shift_id,
        points: batch.mock.slice(-SIGNAL_SAMPLE_POINTS).map(this.sample),
      });
    }
    if (batch.jumps.length > 0) {
      await this.raiseSignal(courierId, 'impossible_jump', {
        count: batch.jumps.length,
        shift_id: state.shift_id,
        jumps: batch.jumps.slice(-SIGNAL_SAMPLE_POINTS).map((jump) => ({
          ...this.sample(jump.point),
          distance_m: jump.distance_m,
          speed_kmh: jump.speed_kmh,
        })),
      });
    }

    const newest = batch.accepted[batch.accepted.length - 1] ?? null;
    await this.dataSource.query(
      `UPDATE ${this.table(CourierState)} SET
         "last_seen_at" = $2,
         "mock_suspected" = "mock_suspected" OR $3,
         "lat" = CASE WHEN $4::timestamptz IS NOT NULL
                       AND ("last_gps_at" IS NULL OR "last_gps_at" < $4::timestamptz)
                      THEN $5::numeric ELSE "lat" END,
         "lng" = CASE WHEN $4::timestamptz IS NOT NULL
                       AND ("last_gps_at" IS NULL OR "last_gps_at" < $4::timestamptz)
                      THEN $6::numeric ELSE "lng" END,
         "accuracy_m" = CASE WHEN $4::timestamptz IS NOT NULL
                       AND ("last_gps_at" IS NULL OR "last_gps_at" < $4::timestamptz)
                      THEN $7::numeric ELSE "accuracy_m" END,
         "speed" = CASE WHEN $4::timestamptz IS NOT NULL
                       AND ("last_gps_at" IS NULL OR "last_gps_at" < $4::timestamptz)
                      THEN $8::numeric ELSE "speed" END,
         "battery" = CASE WHEN $4::timestamptz IS NOT NULL
                       AND ("last_gps_at" IS NULL OR "last_gps_at" < $4::timestamptz)
                       AND $9::smallint IS NOT NULL
                      THEN $9::smallint ELSE "battery" END,
         "last_gps_at" = CASE WHEN $4::timestamptz IS NOT NULL
                       AND ("last_gps_at" IS NULL OR "last_gps_at" < $4::timestamptz)
                      THEN $4::timestamptz ELSE "last_gps_at" END,
         "updated_at" = now()
       WHERE "courier_id" = $1`,
      [
        courierId,
        now,
        flagged,
        newest?.recorded_at ?? null,
        newest?.lat ?? null,
        newest?.lng ?? null,
        newest?.accuracy_m ?? null,
        newest?.speed ?? null,
        newest?.battery ?? null,
      ],
    );

    const rejected: Partial<Record<CourierLocationRejectReason, number>> = {
      ...batch.rejected,
    };
    return successRes(
      {
        accepted: inserted,
        duplicates: batch.accepted.length - inserted,
        rejected,
        shift_open: true,
        server_time: now.toISOString(),
      },
      200,
      'Nuqtalar qabul qilindi',
    );
  }

  private sample = (point: CourierLocationPoint) => ({
    recorded_at: point.recorded_at.toISOString(),
    lat: point.lat,
    lng: point.lng,
    accuracy_m: point.accuracy_m,
  });

  /** Bitta INSERT; bo'lim yo'q bo'lsa — bo'limlarni yaratib bir marta qayta. */
  private async insertPoints(
    courierId: string,
    shiftId: string,
    points: CourierLocationPoint[],
  ): Promise<number> {
    if (points.length === 0) return 0;
    const run = async () => {
      const rows = await this.dataSource.query<unknown[]>(
        `INSERT INTO ${this.table(CourierLocation)}
           ("courier_id", "recorded_at", "shift_id", "lat", "lng",
            "accuracy_m", "speed", "battery", "is_mock", "source")
         SELECT $1, t.recorded_at, $2, t.lat, t.lng, t.accuracy_m, t.speed,
                t.battery, false, t.source
           FROM unnest($3::timestamptz[], $4::numeric[], $5::numeric[],
                       $6::numeric[], $7::numeric[], $8::smallint[], $9::text[])
                AS t(recorded_at, lat, lng, accuracy_m, speed, battery, source)
         ON CONFLICT ("courier_id", "recorded_at") DO NOTHING
         RETURNING "recorded_at"`,
        [
          courierId,
          shiftId,
          points.map((p) => p.recorded_at.toISOString()),
          points.map((p) => p.lat),
          points.map((p) => p.lng),
          points.map((p) => p.accuracy_m),
          points.map((p) => p.speed),
          points.map((p) => p.battery),
          points.map((p) => p.source),
        ],
      );
      return rows.length;
    };
    try {
      return await run();
    } catch (error) {
      if (!isMissingPartition(error)) throw error;
      this.logger.warn(
        "courier_location bo'limi yo'q — bo'limlar yaratilmoqda (o'z-o'zini tiklash)",
      );
      await this.maintainPartitions({ dropExpired: false });
      return run();
    }
  }

  /** Ochiq signal bittadan: takrorda `occurrences` + `last_detected_at` + tafsilot. */
  private async raiseSignal(
    courierId: string,
    kind: 'mock_location' | 'impossible_jump',
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO ${this.table(FraudSignal)} AS f
         ("subject_type", "subject_id", "kind", "details")
       VALUES ('courier', $1, $2, $3::jsonb)
       ON CONFLICT ("subject_type", "subject_id", "kind", (COALESCE("order_id", 0)))
         WHERE "status" = 'open'
       DO UPDATE SET
         "occurrences" = f."occurrences" + 1,
         "last_detected_at" = now(),
         "details" = EXCLUDED."details"`,
      [courierId, kind, JSON.stringify(details)],
    );
  }

  /* ─── bo'limlar (J-29) ──────────────────────────────────────────────── */

  /**
   * `courier_location_maintain(days_ahead, retention, now)`. Saqlash
   * muddati — `tezkor_settings.storage.gps_retention_days` (sukut 90).
   * Sozlamani o'qib bo'lmasa yoki `dropExpired=false` — faqat yaratadi
   * (retention = maksimum): noto'g'ri muddat bilan tarix o'chib ketmasin.
   */
  async maintainPartitions(
    options: { dropExpired?: boolean; now?: Date } = {},
  ): Promise<PartitionMaintenanceResult> {
    let retention: number | null = null;
    if (options.dropExpired !== false) {
      const storage = await this.externals.tezkorSettingsStrict('storage');
      retention = storage.ok ? parseGpsRetentionDays(storage.payload) : null;
    }
    const rows = await this.dataSource.query<
      Array<{ action: string; partition_name: string }>
    >(
      `SELECT "action", "partition_name"
         FROM "${this.schema()}"."courier_location_maintain"($1, $2, $3)`,
      [
        COURIER_LOCATION_PARTITION_DAYS_AHEAD,
        retention ?? TEZKOR_GPS_RETENTION_DAYS_MAX,
        options.now ?? this.now(),
      ],
    );
    return {
      created: rows
        .filter((row) => row.action === 'created')
        .map((row) => row.partition_name),
      dropped: rows
        .filter((row) => row.action === 'dropped')
        .map((row) => row.partition_name),
      retention_days: retention,
    };
  }
}
