import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import { SmsDuplicateError, SmsOutboxService } from './sms-outbox.service';
import type { SmsMessageClass, SmsSenderProfile } from './sms.port';

/**
 * (2026-12-19 tekshiruv BE-10) Yetkazilmagan SMS'lar: ro'yxat, raqam bo'yicha
 * qidiruv va bittasini QAYTA YUBORISH. Avval yiqilgan SMS faqat jadvalda
 * qolardi — admin uni ko'rmasdi ham, qayta yubora olmasdi ham (kampaniya
 * ichidagisidan boshqa).
 *
 * Sabab (`reason`) — `last_error` dan barqaror kod (frontend tarjima qiladi):
 * - `cancelled`       — kampaniya bekor qilingan;
 * - `no_consent`      — reklama uchun rozilik yo'q;
 * - `otp_expired`     — OTP muddati o'tdi (yuborilmagan);
 * - `maybe_delivered` — reklama: provayder javob bermadi, yetgan bo'lishi mumkin;
 * - `not_delivered`   — provayder qabul qildi, DLR rad etdi;
 * - `provider_error`  — provayder xatosi (urinishlar tugadi yoki akkaunt 24 soat tuzatilmadi).
 *
 * Qayta yuborish faqat xavfsiz holatda: OTP/parol (`security`) EMAS (kod
 * eskirgan, yangisini foydalanuvchi o'zi so'raydi), bekor qilingan, roziliksiz
 * va «yetgan bo'lishi mumkin» EMAS, 3 kundan eski EMAS, bir SMS — bir marta
 * (`client_message_id = retry:<id>`; qayta yuborilgani ham yiqilsa — o'zini
 * qayta yuborish mumkin). Kvota, kill-switch va reklama roziligi — odatdagi
 * `enqueue` qoidalari bilan.
 */
export type SmsUndeliveredReason =
  | 'cancelled'
  | 'no_consent'
  | 'otp_expired'
  | 'maybe_delivered'
  | 'not_delivered'
  | 'provider_error';

export type SmsNotRetryableReason =
  'security' | 'reason' | 'too_old' | 'already_retried';

export interface SmsUndeliveredItem {
  id: string;
  to: string;
  message_class: SmsMessageClass;
  template_code: string | null;
  /** `security` (OTP, parol) — null: kod hech qachon ko'rsatilmaydi. */
  text: string | null;
  reason: SmsUndeliveredReason;
  attempts: number;
  created_at: string;
  sent_at: string | null;
  campaign_id: string | null;
  notification_id: string | null;
  /** Shu SMS qayta yuborilgan bo'lsa — yangi qator id'si. */
  retried_id: string | null;
  retryable: boolean;
  not_retryable_reason: SmsNotRetryableReason | null;
}

export interface SmsUndeliveredQuery {
  from?: string;
  to?: string;
  search?: string;
  message_class?: string;
  page?: number | string;
  limit?: number | string;
}

export const SMS_RETRY_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const DEFAULT_RANGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 100;
const TEXT_PREVIEW = 300;
const MESSAGE_CLASSES: SmsMessageClass[] = [
  'transactional',
  'promo',
  'security',
];

export const smsUndeliveredReason = (
  lastError: string | null | undefined,
): SmsUndeliveredReason => {
  const error = lastError ?? '';
  if (error.startsWith('cancelled:')) return 'cancelled';
  if (error.includes("rozilik yo'q")) return 'no_consent';
  if (error.includes('OTP kodi muddati')) return 'otp_expired';
  if (error.includes('reklama qayta yuborilmaydi')) return 'maybe_delivered';
  if (error.startsWith('DLR:')) return 'not_delivered';
  return 'provider_error';
};

const RETRYABLE_REASONS: SmsUndeliveredReason[] = [
  'not_delivered',
  'provider_error',
];

export const smsNotRetryableReason = (
  row: {
    message_class: SmsMessageClass;
    reason: SmsUndeliveredReason;
    created_at: Date | string;
    retried_id: string | null;
  },
  now = new Date(),
): SmsNotRetryableReason | null => {
  if (row.message_class === 'security') return 'security';
  if (!RETRYABLE_REASONS.includes(row.reason)) return 'reason';
  if (row.retried_id) return 'already_retried';
  if (now.getTime() - new Date(row.created_at).getTime() > SMS_RETRY_MAX_AGE_MS)
    return 'too_old';
  return null;
};

const NOT_RETRYABLE_MESSAGE: Record<SmsNotRetryableReason, string> = {
  security:
    "Tasdiq kodi va parol SMS'i qayta yuborilmaydi — foydalanuvchi yangisini so'raydi",
  reason:
    "Bu SMS qayta yuborilmaydi (bekor qilingan, rozilik yo'q yoki yetgan bo'lishi mumkin)",
  too_old: 'SMS 3 kundan eski — qayta yuborilmaydi',
  already_retried: 'Bu SMS allaqachon qayta yuborilgan',
};

interface UndeliveredRow {
  id: string;
  to_phone: string;
  message_class: SmsMessageClass;
  template_code: string | null;
  text: string;
  redacted_text: string | null;
  last_error: string | null;
  attempts: number;
  created_at: Date;
  sent_at: Date | null;
  campaign_id: string | null;
  notification_id: string | null;
  customer_id: string | null;
  sender_profile: SmsSenderProfile;
  retried_id: string | null;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

const parseDate = (value: string | undefined, fallback: Date): Date => {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("from/to noto'g'ri");
  return date;
};

@Injectable()
export class SmsUndeliveredService {
  private readonly logger = new Logger(SmsUndeliveredService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly outbox: SmsOutboxService,
  ) {}

  private toItem(row: UndeliveredRow, now: Date): SmsUndeliveredItem {
    const reason = smsUndeliveredReason(row.last_error);
    const notRetryable = smsNotRetryableReason(
      {
        ...row,
        reason,
        retried_id: row.retried_id ? String(row.retried_id) : null,
      },
      now,
    );
    const text =
      row.message_class === 'security'
        ? null
        : (row.redacted_text ?? row.text).slice(0, TEXT_PREVIEW);
    return {
      id: String(row.id),
      to: row.to_phone,
      message_class: row.message_class,
      template_code: row.template_code,
      text,
      reason,
      attempts: Number(row.attempts),
      created_at: iso(row.created_at) as string,
      sent_at: iso(row.sent_at),
      campaign_id: row.campaign_id ? String(row.campaign_id) : null,
      notification_id: row.notification_id ? String(row.notification_id) : null,
      retried_id: row.retried_id ? String(row.retried_id) : null,
      retryable: notRetryable === null,
      not_retryable_reason: notRetryable,
    };
  }

  private readonly selectSql = `
    SELECT o."id", o."to_phone", o."message_class", o."template_code", o."text",
           o."redacted_text", o."last_error", o."attempts", o."created_at",
           o."sent_at", o."campaign_id", o."notification_id", o."customer_id",
           o."sender_profile", r."id" AS "retried_id"
      FROM "notification_schema"."sms_outbox" o
      LEFT JOIN "notification_schema"."sms_outbox" r
        ON r."client_message_id" = 'retry:' || o."id"::text`;

  async list(query: SmsUndeliveredQuery = {}, now = new Date()) {
    const to = parseDate(query.to, now);
    const from = parseDate(
      query.from,
      new Date(to.getTime() - DEFAULT_RANGE_MS),
    );
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, Math.floor(Number(query.limit) || 20)),
    );
    const params: unknown[] = [from, to];
    const where = [
      `o."status" = 'failed'`,
      `o."created_at" >= $1`,
      `o."created_at" < $2`,
    ];
    const digits = String(query.search ?? '').replace(/\D/g, '');
    if (digits.length >= 4) {
      params.push(`%${digits}%`);
      where.push(
        `regexp_replace(o."to_phone", '\\D', '', 'g') LIKE $${params.length}`,
      );
    }
    if (
      query.message_class &&
      MESSAGE_CLASSES.includes(query.message_class as SmsMessageClass)
    ) {
      params.push(query.message_class);
      where.push(`o."message_class" = $${params.length}`);
    }
    const whereSql = where.join(' AND ');
    const [countRow]: Array<{ total: number }> = await this.dataSource.query(
      `SELECT COUNT(*)::int AS "total" FROM "notification_schema"."sms_outbox" o WHERE ${whereSql}`,
      params,
    );
    const rows: UndeliveredRow[] = await this.dataSource.query(
      `${this.selectSql}
        WHERE ${whereSql}
        ORDER BY o."created_at" DESC, o."id" DESC
        LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      params,
    );
    const total = Number(countRow?.total ?? 0);
    return {
      items: rows.map((row) => this.toItem(row, now)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async retry(id: string, actorId?: string | null, now = new Date()) {
    if (!/^\d+$/.test(String(id ?? ''))) {
      throw new RpcException({ statusCode: 400, message: "SMS id noto'g'ri" });
    }
    const [row]: Array<UndeliveredRow & { status: string }> =
      await this.dataSource.query(
        `${this.selectSql.replace('SELECT o."id"', 'SELECT o."status", o."id"')}
          WHERE o."id" = $1`,
        [String(id)],
      );
    if (!row) {
      throw new RpcException({ statusCode: 404, message: 'SMS topilmadi' });
    }
    if (row.status !== 'failed') {
      throw new RpcException({
        statusCode: 409,
        message: 'Bu SMS yiqilmagan — qayta yuborish kerak emas',
      });
    }
    const item = this.toItem(row, now);
    if (item.not_retryable_reason) {
      throw new RpcException({
        statusCode: 409,
        message: NOT_RETRYABLE_MESSAGE[item.not_retryable_reason],
        reason: item.not_retryable_reason,
      });
    }
    try {
      const result = await this.outbox.enqueue(
        [
          {
            to: row.to_phone,
            customerId: row.customer_id,
            text: row.text,
            messageClass: row.message_class,
            templateCode: row.template_code,
            notificationId: row.notification_id,
            campaignId: row.campaign_id,
            senderProfile: row.sender_profile,
            clientMessageId: `retry:${row.id}`,
          },
        ],
        { now },
      );
      const queued = result.queued[0];
      if (!queued) {
        throw new RpcException({
          statusCode: 400,
          message: "Raqam noto'g'ri — SMS yuborib bo'lmaydi",
        });
      }
      this.logger.log(
        `SMS ${row.id} qayta yuborildi → ${queued.id} (foydalanuvchi ${actorId ?? '?'})`,
      );
      return {
        id: queued.id,
        retried_from: String(row.id),
        scheduled_at: iso(queued.scheduled_at),
        cost: queued.cost,
      };
    } catch (error) {
      if (error instanceof SmsDuplicateError) {
        throw new RpcException({
          statusCode: 409,
          message: NOT_RETRYABLE_MESSAGE.already_retried,
          reason: 'already_retried',
        });
      }
      throw error;
    }
  }
}
