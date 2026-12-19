import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  timingSafeEqual,
} from 'crypto';
import {
  CONSENT_SOURCES,
  ConsentSource,
  CustomerConsent,
} from '../entities/customer-consent.entity';
import { SmsConfigService } from './sms-config.service';
import { normalizeSmsPhone } from './sms-phone.util';

export interface ConsentRecipient {
  phone: string;
  customer_id?: string | null;
}

export interface GrantConsentInput {
  phone: string;
  customer_id?: string | null;
  source: string;
  evidence?: Record<string, unknown> | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** v1 token MAC uzunligi (faqat eski havolalarni tekshirish uchun). */
const LEGACY_TOKEN_LENGTH = 16;
/** v2 token blokining birinchi 8 bayti — soxta tokenni ajratadi. */
const OPT_OUT_MAGIC = Buffer.from('ELCHI-OO', 'ascii');

/**
 * Mijozning o'zi bergan/olgan qaror manbai: SMS'dagi havola sahifasi ham,
 * saytdagi forma ham — veb-forma (CHECK cheklovida yangi qiymat yo'q).
 */
const SELF_CONSENT_SOURCE: ConsentSource = 'veb-forma';
const SELF_OPT_OUT_KIND = 'self_opt_out';

const isSelfOptOut = (row: CustomerConsent) =>
  !row.granted &&
  (row.evidence as { kind?: unknown } | null)?.kind === SELF_OPT_OUT_KIND;

/** (BE-20) Mijoz o'zi chiqqan raqamga operator rozilik bera olmaydi → 409. */
export class SmsConsentLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmsConsentLockedError';
  }
}

/**
 * Reklama roziligi (sVByLMnt). Darvoza QAT'IY FAIL-CLOSED:
 * qator yo'q / granted=false / revoked_at / muddati o'tgan / raqam boshqa
 * mijozga o'tgan — hammasi "rozilik YO'Q". "Noma'lum = ruxsat" mantiqi yo'q.
 */
@Injectable()
export class SmsConsentService {
  constructor(
    @InjectRepository(CustomerConsent)
    private readonly repo: Repository<CustomerConsent>,
    private readonly sms: SmsConfigService,
    private readonly config: ConfigService,
  ) {}

  /** Rozilik amal qilish muddati (kun). Sukut 365 — eskirgan rozilik bilan reklama ketmaydi. */
  private get ttlDays(): number {
    const days = Number(this.config.get('SMS_CONSENT_TTL_DAYS'));
    return Number.isFinite(days) && days > 0 ? days : 365;
  }

  async partition<T extends ConsentRecipient>(
    recipients: T[],
    now = new Date(),
  ): Promise<{ allowed: T[]; blocked: T[] }> {
    // (sVByLMnt) Rozilik FAQAT normallashtirilgan raqam (+998XXXXXXXXX) bo'yicha
    // qidiriladi: grant() ham shunday saqlaydi. '998901234567' / '90 123 45 67'
    // kabi yozuv rozilikni "topmay" qolmasin; normallashmaydigan raqam — blok.
    const normalized = recipients.map((r) => normalizeSmsPhone(r.phone));
    const phones = [
      ...new Set(normalized.filter((p): p is string => p !== null)),
    ];
    const rows = phones.length
      ? await this.repo.find({
          where: { phone: In(phones), channel: 'sms' },
          order: { granted_at: 'DESC' },
        })
      : [];
    // Har raqam uchun ENG SO'NGGI yozuv hal qiladi.
    const latest = new Map<string, CustomerConsent>();
    for (const row of rows)
      if (!latest.has(row.phone)) latest.set(row.phone, row);

    const minGrantedAt = now.getTime() - this.ttlDays * DAY_MS;
    const allowed: T[] = [];
    const blocked: T[] = [];
    for (const [index, recipient] of recipients.entries()) {
      const phone = normalized[index];
      const consent = phone ? latest.get(phone) : undefined;
      const ok =
        !!consent &&
        consent.granted &&
        !consent.revoked_at &&
        consent.granted_at.getTime() >= minGrantedAt &&
        (!consent.customer_id ||
          (recipient.customer_id &&
            String(consent.customer_id) === String(recipient.customer_id)));
      (ok ? allowed : blocked).push(recipient);
    }
    return { allowed, blocked };
  }

  async grant(
    input: GrantConsentInput,
    now = new Date(),
  ): Promise<CustomerConsent> {
    const phone = normalizeSmsPhone(input.phone);
    if (!phone) throw new Error("Telefon raqami noto'g'ri");
    if (!CONSENT_SOURCES.includes(input.source as ConsentSource)) {
      throw new Error(
        `source quyidagilardan biri bo'lsin: ${CONSENT_SOURCES.join(', ')}`,
      );
    }
    // (2026-12-19 BE-20) Mijozning o'zi SMS'dagi havola orqali chiqqan bo'lsa,
    // operator/buyurtma/shartnoma yozuvi uni qayta yoqa olmaydi (eng so'nggi
    // yozuv hal qilardi — operator bosgan zahoti reklama yana ketardi).
    // Faqat mijozning o'zi (veb-forma) qayta rozilik bera oladi.
    if (input.source !== SELF_CONSENT_SOURCE) {
      const latest = await this.repo.findOne({
        where: { phone, channel: 'sms' },
        order: { granted_at: 'DESC' },
      });
      if (latest && isSelfOptOut(latest)) {
        throw new SmsConsentLockedError(
          `Mijozning o'zi ${latest.granted_at.toISOString().slice(0, 10)} da reklama SMS'laridan chiqqan — faqat mijozning o'zi (veb-forma) qayta yoqa oladi`,
        );
      }
    }
    return this.repo.save(
      this.repo.create({
        phone,
        customer_id: input.customer_id ?? null,
        channel: 'sms',
        granted: true,
        source: input.source as ConsentSource,
        granted_at: now,
        evidence: input.evidence ?? null,
        revoked_at: null,
      }),
    );
  }

  /**
   * (BE-20) Mijozning o'zi chiqdi (SMS'dagi havola): faol rozilik bekor
   * qilinadi VA belgi-qator yoziladi (granted=false). Belgi bo'lmasa, oldin
   * rozilik bo'lmagan raqamda chiqish hech qayerda qolmasdi va keyingi
   * operator rozilik bilan reklama yana ketardi.
   */
  async selfOptOut(rawPhone: string, now = new Date()): Promise<void> {
    const phone = normalizeSmsPhone(rawPhone);
    if (!phone) throw new Error("Telefon raqami noto'g'ri");
    await this.revoke(phone, now);
    await this.repo.save(
      this.repo.create({
        phone,
        customer_id: null,
        channel: 'sms',
        granted: false,
        source: SELF_CONSENT_SOURCE,
        granted_at: now,
        evidence: { kind: SELF_OPT_OUT_KIND, via: 'sms_link' },
        revoked_at: now,
      }),
    );
  }

  /** Raqam bo'yicha barcha faol rozilikni bekor qiladi. */
  async revoke(rawPhone: string, now = new Date()): Promise<number> {
    const phone = normalizeSmsPhone(rawPhone);
    if (!phone) throw new Error("Telefon raqami noto'g'ri");
    const result = await this.repo.update(
      { phone, channel: 'sms', revoked_at: IsNull() },
      { revoked_at: now },
    );
    return result.affected ?? 0;
  }

  // ==================== Opt-out (sVByLMnt #4) ====================

  /**
   * Raqamga bog'langan qisqa token — DB'da saqlanmaydi, sir bilan tekshiriladi.
   *
   * (2026-12-19 BE-11) v2: telefon raqami havolada OCHIQ turmaydi. 16 baytlik
   * blok = 8 bayt belgi + raqam (uint64), `SMS_DLR_SECRET` dan olingan kalit
   * bilan AES-128 (bitta blok) shifrlanadi → base64url 22 belgi (eski
   * `<raqam>.<mac>` 29 belgi edi — SMS ham qisqardi). Ochilgan blokda belgi
   * mos kelmasa — soxta (2^-64). Deterministik: bir raqamga bitta havola.
   */
  optOutToken(phone: string): string {
    const digits = phone.replace(/\D/g, '');
    if (!/^\d{9,15}$/.test(digits)) throw new Error("Telefon raqami noto'g'ri");
    const block = Buffer.alloc(16);
    OPT_OUT_MAGIC.copy(block, 0);
    block.writeBigUInt64BE(BigInt(digits), 8);
    const cipher = createCipheriv('aes-128-ecb', this.optOutKey(), null);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(block), cipher.final()]).toString(
      'base64url',
    );
  }

  /** Token to'g'ri bo'lsa normallashtirilgan raqam, aks holda null. */
  verifyOptOutToken(token: string): string | null {
    const value = String(token ?? '');
    if (value.includes('.')) return this.verifyLegacyOptOutToken(value);
    if (!/^[A-Za-z0-9_-]{22}$/.test(value)) return null;
    let block: Buffer;
    try {
      const decipher = createDecipheriv('aes-128-ecb', this.optOutKey(), null);
      decipher.setAutoPadding(false);
      block = Buffer.concat([
        decipher.update(Buffer.from(value, 'base64url')),
        decipher.final(),
      ]);
    } catch {
      return null;
    }
    if (block.length !== 16) return null;
    if (!timingSafeEqual(block.subarray(0, 8), OPT_OUT_MAGIC)) return null;
    return normalizeSmsPhone(block.readBigUInt64BE(8).toString());
  }

  private optOutKey(): Buffer {
    const secret = this.sms.dlrSecret;
    if (!secret) throw new Error('SMS_DLR_SECRET sozlanmagan');
    return createHmac('sha256', secret)
      .update('opt-out-key:v2')
      .digest()
      .subarray(0, 16);
  }

  /**
   * Eski (v1) token `<raqam>.<mac>` — avval yuborilgan SMS'lardagi havolalar
   * ishlashda davom etsin. Yangi havola faqat v2.
   */
  private verifyLegacyOptOutToken(token: string): string | null {
    const [digits, mac] = token.split('.');
    const phone = normalizeSmsPhone(digits);
    const secret = this.sms.dlrSecret;
    if (!phone || !mac || !secret) return null;
    const expected = createHmac('sha256', secret)
      .update(`opt-out:${phone.replace(/\D/g, '')}`)
      .digest('base64url')
      .slice(0, LEGACY_TOKEN_LENGTH);
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b) ? phone : null;
  }

  /** Reklama matniga bekor qilish ko'rsatmasi — belgi/bo'lak hisobiga KIRADI. */
  appendOptOut(text: string, phone: string): string | null {
    const base = this.sms.optOutBaseUrl;
    if (!base || !this.sms.dlrSecret) return null;
    return `${text}\nRad etish: ${base}/${this.optOutToken(phone)}`;
  }
}
