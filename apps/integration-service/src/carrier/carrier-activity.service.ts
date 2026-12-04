import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, MoreThanOrEqual, Repository } from 'typeorm';
import {
  CARRIER_REQUEST_KINDS,
  CARRIER_REQUEST_LOG_PATH_MAX,
  CARRIER_REQUEST_LOG_RETENTION_DAYS,
  type CarrierRequestKind,
  carrierRequestKind,
  isCarrierRequestKind,
  sanitizeCarrierLogMessage,
} from '@app/common';
import { CarrierAccount } from '../entities/carrier-account.entity';
import { CarrierRequestLog } from '../entities/carrier-request-log.entity';
import { errorRes, successRes } from '../../../../libs/common/helpers/response';
import { CarrierAdminNotifier } from './carrier-admin-notifier';

const DAY_MS = 86_400_000;
const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;
/** Gateway vaqti shundan ko'p farq qilsa — integration vaqti olinadi. */
const MAX_CLOCK_SKEW_MS = DAY_MS;
const INT32_MAX = 2_147_483_647;

/** Jurnal sahifasi. */
const REQUESTS_DEFAULT_LIMIT = 50;
const REQUESTS_MAX_LIMIT = 100;
const REQUESTS_MAX_PAGE = 10_000;

/** Tozalash: bir partiya va bir ishga tushishdagi partiyalar chegarasi. */
const PURGE_BATCH = 5000;
const PURGE_MAX_BATCHES = 20;

/** «Posilka olish» (natija kutiladigan) amallari. */
const SCAN_KINDS: readonly CarrierRequestKind[] = ['qr', 'scan'];

const BIGINT_MAX = 9223372036854775807n;
const isBigintId = (value: string): boolean =>
  /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= BIGINT_MAX;

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const tashkentDay = (now: Date): string =>
  new Date(now.getTime() + TASHKENT_OFFSET_MS).toISOString().slice(0, 10);

export type CarrierKindActivity = {
  count_24h: number;
  count_7d: number;
  errors_24h: number;
  errors_7d: number;
  last_request_at: string | null;
};

type ActivityRaw = {
  kind: string;
  count_24h: string | number | null;
  count_7d: string | number | null;
  errors_24h: string | number | null;
  errors_7d: string | number | null;
  last_request_at: Date | string | null;
};

const toCount = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
};

const toIso = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  const date =
    value instanceof Date
      ? value
      : typeof value === 'string' || typeof value === 'number'
        ? new Date(value)
        : null;
  if (!date) return null;
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const emptyKind = (): CarrierKindActivity => ({
  count_24h: 0,
  count_7d: 0,
  errors_24h: 0,
  errors_7d: 0,
  last_request_at: null,
});

/**
 * CARRIER API FAOLLIGI (2026-12-03, ega: «Toshkent Pochta muammosini bilish
 * uchun serverga kirib log o'qish shart emas»).
 *
 *  - `record` — gateway `emit` qilgan so'rov qatorini yozadi (hech qachon
 *    throw qilmaydi; noma'lum akkaunt — FK rad etadi, jim tashlanadi);
 *  - `listRequests` / `activity` — admin «So'rovlar» va «Umumiy» tablari;
 *  - `alertNoResults` — soatlik: 24 soatda QR/skan bor, natija (status) 0 →
 *    admin Telegram guruhiga akkaunt uchun KUNIGA BITTA xabar;
 *  - `purgeExpired` — 7 kundan eski qatorlar, bo'lib-bo'lib.
 */
@Injectable()
export class CarrierActivityService {
  private readonly logger = new Logger(CarrierActivityService.name);

  constructor(
    @InjectRepository(CarrierRequestLog)
    private readonly logRepo: Repository<CarrierRequestLog>,
    @InjectRepository(CarrierAccount)
    private readonly carrierRepo: Repository<CarrierAccount>,
    private readonly notifier: CarrierAdminNotifier,
  ) {}

  private badRequest(message: string): never {
    throw new RpcException(errorRes(message, 400));
  }

  private async assertAccount(raw: unknown): Promise<CarrierAccount> {
    const id = text(raw);
    if (!isBigintId(id)) {
      this.badRequest("id noto'g'ri");
    }
    const row = await this.carrierRepo.findOne({
      where: { id, isDeleted: false },
      select: {
        id: true,
        name: true,
        is_active: true,
        no_result_alert_on: true,
      },
    });
    if (!row) {
      throw new RpcException(errorRes('Carrier akkaunt topilmadi', 404));
    }
    return row;
  }

  /**
   * Gateway hodisasini yozadi. Yaroqsiz hodisa — `false` (yozilmaydi).
   * Xato HECH QACHON tashqariga chiqmaydi: jurnal — yordamchi ma'lumot.
   */
  async record(raw: unknown, now: Date = new Date()): Promise<boolean> {
    try {
      const e = isRecord(raw) ? raw : {};
      const accountId = text(e.carrier_account_id);
      const status = Number(e.status_code);
      const method = text(e.method).toUpperCase();
      if (
        !isBigintId(accountId) ||
        !Number.isInteger(status) ||
        status < 100 ||
        status > 599 ||
        !/^[A-Z]{1,10}$/.test(method)
      ) {
        return false;
      }
      const path =
        text(e.path).split('?')[0].slice(0, CARRIER_REQUEST_LOG_PATH_MAX) ||
        '/';
      const kind = isCarrierRequestKind(e.kind)
        ? e.kind
        : carrierRequestKind(method, path);
      const code = text(e.error_code);
      const duration = Number(e.duration_ms);
      const at = new Date(text(e.at));
      const createdAt =
        !Number.isNaN(at.getTime()) &&
        Math.abs(at.getTime() - now.getTime()) <= MAX_CLOCK_SKEW_MS
          ? at
          : now;
      await this.logRepo.insert({
        carrier_account_id: accountId,
        kind,
        method,
        path,
        status_code: status,
        error_code: /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : null,
        message: sanitizeCarrierLogMessage(e.message),
        duration_ms:
          Number.isFinite(duration) && duration > 0
            ? Math.min(Math.round(duration), INT32_MAX)
            : 0,
        createdAt,
      });
      return true;
    } catch (error) {
      const code =
        (error as { code?: string; driverError?: { code?: string } })?.code ??
        (error as { driverError?: { code?: string } })?.driverError?.code;
      // 23503 — akkaunt yo'q (masalan noto'g'ri `username` bilan token so'rovi).
      if (code !== '23503') {
        this.logger.warn(
          `carrier request log yozilmadi: ${
            (error as Error)?.message ?? String(error)
          }`,
        );
      }
      return false;
    }
  }

  /**
   * `GET /admin/carriers/:id/requests` — eng yangisi birinchi.
   * `only_errors` — javob kodi ≥ 400 (Olcha yo'llarida HTTP 200 ichidagi
   * 400/404 ham — gateway mantiqiy kodni yozadi). `kind` — amal turi.
   */
  async listRequests(input: {
    id?: unknown;
    page?: unknown;
    limit?: unknown;
    only_errors?: unknown;
    kind?: unknown;
  }) {
    const account = await this.assertAccount(input?.id);
    const pageRaw = text(input?.page);
    const limitRaw = text(input?.limit);
    const page = pageRaw ? Number(pageRaw) : 1;
    const limit = limitRaw ? Number(limitRaw) : REQUESTS_DEFAULT_LIMIT;
    if (!Number.isInteger(page) || page < 1 || page > REQUESTS_MAX_PAGE) {
      this.badRequest("page musbat butun son bo'lsin");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > REQUESTS_MAX_LIMIT) {
      this.badRequest(`limit 1–${REQUESTS_MAX_LIMIT} oralig'ida bo'lsin`);
    }
    const onlyErrorsRaw = text(input?.only_errors).toLowerCase();
    if (onlyErrorsRaw && !['true', '1', 'false', '0'].includes(onlyErrorsRaw)) {
      this.badRequest("only_errors true yoki false bo'lsin");
    }
    const onlyErrors =
      input?.only_errors === true ||
      onlyErrorsRaw === 'true' ||
      onlyErrorsRaw === '1';
    const kindRaw = text(input?.kind).toLowerCase();
    if (kindRaw && !isCarrierRequestKind(kindRaw)) {
      this.badRequest(
        `kind noto'g'ri — ${CARRIER_REQUEST_KINDS.join(', ')} dan biri`,
      );
    }

    const where: Record<string, unknown> = {
      carrier_account_id: String(account.id),
    };
    if (onlyErrors) where.status_code = MoreThanOrEqual(400);
    if (kindRaw) where.kind = kindRaw;

    const [rows, total] = await this.logRepo.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return successRes(
      {
        items: rows.map((row) => ({
          id: String(row.id),
          kind: row.kind,
          method: row.method,
          path: row.path,
          status_code: Number(row.status_code),
          error_code: row.error_code ?? null,
          message: row.message ?? null,
          duration_ms: Number(row.duration_ms ?? 0),
          createdAt: toIso(row.createdAt),
        })),
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
      200,
      'carrier requests',
    );
  }

  /**
   * `GET /admin/carriers/:id/activity` — har amal turi bo'yicha 24 soat va
   * 7 kun soni, xatolar (javob ≥ 400), oxirgi so'rov vaqti; umumiy jami va
   * `no_result_alert` (24 soatda QR/skan > 0, natija 0).
   */
  async activity(input: { id?: unknown }, now: Date = new Date()) {
    const account = await this.assertAccount(input?.id);
    const since24h = new Date(now.getTime() - DAY_MS);
    const since7d = new Date(
      now.getTime() - CARRIER_REQUEST_LOG_RETENTION_DAYS * DAY_MS,
    );
    const rows = await this.logRepo
      .createQueryBuilder('l')
      .select('l.kind', 'kind')
      .addSelect(
        `COUNT(*) FILTER (WHERE "l"."createdAt" >= :since24h)`,
        'count_24h',
      )
      .addSelect('COUNT(*)', 'count_7d')
      .addSelect(
        `COUNT(*) FILTER (WHERE "l"."status_code" >= 400 AND "l"."createdAt" >= :since24h)`,
        'errors_24h',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE "l"."status_code" >= 400)`,
        'errors_7d',
      )
      .addSelect('MAX("l"."createdAt")', 'last_request_at')
      .where('"l"."carrier_account_id" = :id', { id: String(account.id) })
      .andWhere('"l"."createdAt" >= :since7d', { since7d })
      .setParameter('since24h', since24h)
      .groupBy('l.kind')
      .getRawMany<ActivityRaw>();

    const kinds = Object.fromEntries(
      CARRIER_REQUEST_KINDS.map((kind) => [kind, emptyKind()]),
    ) as Record<CarrierRequestKind, CarrierKindActivity>;
    const total = emptyKind();
    for (const row of rows) {
      const kind: CarrierRequestKind = isCarrierRequestKind(row.kind)
        ? row.kind
        : 'other';
      const item = kinds[kind];
      const last = toIso(row.last_request_at);
      item.count_24h += toCount(row.count_24h);
      item.count_7d += toCount(row.count_7d);
      item.errors_24h += toCount(row.errors_24h);
      item.errors_7d += toCount(row.errors_7d);
      if (last && (!item.last_request_at || last > item.last_request_at)) {
        item.last_request_at = last;
      }
    }
    for (const item of Object.values(kinds)) {
      total.count_24h += item.count_24h;
      total.count_7d += item.count_7d;
      total.errors_24h += item.errors_24h;
      total.errors_7d += item.errors_7d;
      if (
        item.last_request_at &&
        (!total.last_request_at || item.last_request_at > total.last_request_at)
      ) {
        total.last_request_at = item.last_request_at;
      }
    }
    const scans24h = SCAN_KINDS.reduce(
      (sum, kind) => sum + kinds[kind].count_24h,
      0,
    );
    return successRes(
      {
        carrier_id: String(account.id),
        generated_at: now.toISOString(),
        window: {
          since_24h: since24h.toISOString(),
          since_7d: since7d.toISOString(),
        },
        kinds,
        total,
        no_result_alert: scans24h > 0 && kinds.status.count_24h === 0,
        no_result_alert_sent_on: account.no_result_alert_on ?? null,
      },
      200,
      'carrier activity',
    );
  }

  /**
   * «SKAN BOR, NATIJA YO'Q» (soatlik). Oxirgi 24 soatda `qr`/`scan` > 0 va
   * `status` = 0 bo'lgan FAOL akkaunt uchun admin Telegram guruhiga xabar —
   * akkaunt uchun Toshkent kuniga BITTA: `no_result_alert_on` shartli UPDATE
   * bilan «band qilinadi» (ikki replika ikki marta yubormaydi); yuborib
   * bo'lmasa belgi qaytariladi — keyingi soatda yana urinadi.
   */
  async alertNoResults(now: Date = new Date()): Promise<{
    candidates: number;
    alerted: string[];
    skipped?: 'not_configured';
  }> {
    if (!this.notifier.isConfigured()) {
      return { candidates: 0, alerted: [], skipped: 'not_configured' };
    }
    const since = new Date(now.getTime() - DAY_MS);
    const rows = await this.logRepo
      .createQueryBuilder('l')
      .select('l.carrier_account_id', 'carrier_account_id')
      .addSelect(
        `COUNT(*) FILTER (WHERE "l"."kind" IN (:...scanKinds))`,
        'scans',
      )
      .addSelect(`COUNT(*) FILTER (WHERE "l"."kind" = 'status')`, 'results')
      .where('"l"."createdAt" >= :since', { since })
      .setParameter('scanKinds', [...SCAN_KINDS])
      .groupBy('l.carrier_account_id')
      .getRawMany<{
        carrier_account_id: string;
        scans: string | number;
        results: string | number;
      }>();
    const candidates = rows.filter(
      (row) => toCount(row.scans) > 0 && toCount(row.results) === 0,
    );
    if (!candidates.length) {
      return { candidates: 0, alerted: [] };
    }

    const today = tashkentDay(now);
    const accounts = await this.carrierRepo.find({
      where: {
        id: In(candidates.map((row) => String(row.carrier_account_id))),
        isDeleted: false,
        is_active: true,
      },
      select: { id: true, name: true, no_result_alert_on: true },
    });
    const byId = new Map(accounts.map((row) => [String(row.id), row]));
    const alerted: string[] = [];
    for (const candidate of candidates) {
      const id = String(candidate.carrier_account_id);
      const account = byId.get(id);
      if (!account || account.no_result_alert_on === today) {
        continue;
      }
      if (!(await this.claimAlertDay(id, today))) {
        continue;
      }
      const sent = await this.notifier.send(
        noResultAlertMessage({
          id,
          name: account.name,
          scans: toCount(candidate.scans),
        }),
      );
      if (sent) {
        alerted.push(id);
        this.logger.warn(
          `carrier ${id} (${account.name}): 24 soatda ${toCount(candidate.scans)} skan, 0 natija — admin ogohlantirildi`,
        );
      } else {
        await this.releaseAlertDay(id, today, account.no_result_alert_on);
      }
    }
    return { candidates: candidates.length, alerted };
  }

  /** Bugungi ogohlantirishni atomik band qiladi (`updatedAt` o'zgarmaydi). */
  private async claimAlertDay(id: string, today: string): Promise<boolean> {
    const result = await this.carrierRepo
      .createQueryBuilder()
      .update(CarrierAccount)
      .set({
        no_result_alert_on: today,
        updatedAt: () => '"updatedAt"',
      })
      .where('id = :id', { id })
      .andWhere('is_deleted = false')
      .andWhere('is_active = true')
      .andWhere(
        '(no_result_alert_on IS NULL OR no_result_alert_on <> :today)',
        {
          today,
        },
      )
      .execute();
    return (result.affected ?? 0) > 0;
  }

  private async releaseAlertDay(
    id: string,
    today: string,
    previous: string | null,
  ): Promise<void> {
    await this.carrierRepo
      .createQueryBuilder()
      .update(CarrierAccount)
      .set({
        no_result_alert_on: previous ?? null,
        updatedAt: () => '"updatedAt"',
      })
      .where('id = :id', { id })
      .andWhere('no_result_alert_on = :today', { today })
      .execute()
      .catch(() => undefined);
  }

  /** 7 kundan eski jurnal qatorlari — partiyalab (bitta uzun DELETE yo'q). */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - CARRIER_REQUEST_LOG_RETENTION_DAYS * DAY_MS,
    );
    let deleted = 0;
    for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
      const rows = await this.logRepo.find({
        select: { id: true },
        where: { createdAt: LessThan(cutoff) },
        order: { id: 'ASC' },
        take: PURGE_BATCH,
      });
      if (!rows.length) break;
      const result = await this.logRepo.delete({
        id: In(rows.map((row) => String(row.id))),
      });
      deleted += result.affected ?? rows.length;
      if (rows.length < PURGE_BATCH) break;
    }
    return deleted;
  }
}

/** Telegram matni (sir yo'q: kalit, token, mijoz ma'lumoti chiqmaydi). */
export function noResultAlertMessage(input: {
  id: string;
  name: string;
  scans: number;
}): string {
  return (
    `Tashqi yetkazuvchi natija yubormayapti\n` +
    `Kompaniya: ${input.name} (#${input.id})\n` +
    `Oxirgi 24 soatda: ${input.scans} ta posilka olish (QR/skan), 0 ta natija («sotildi» yoki «bekor»).\n` +
    `Ularning tizimi natija yo'lini (POST /orderstatus/update) chaqirmayapti — posilkalar ularda «kutilmoqda» bo'lib qolmoqda. Kompaniya dasturchisiga yozing.\n` +
    `Batafsil: admin panel → Tashqi yetkazuvchilar → ${input.name} → So'rovlar`
  );
}
