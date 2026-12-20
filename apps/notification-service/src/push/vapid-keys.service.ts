import { createECDH, createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { generateVAPIDKeys } from 'web-push';
import {
  SECRET_CIPHER_MIN_SECRET_LENGTH,
  SecretCipher,
  resolveAppEnv,
} from '@app/common';
import { WebPushVapidKey } from '../entities/web-push-vapid-key.entity';

/** HKDF `info` — integratsiya kredensiallarining kalitidan alohida kalit. */
export const VAPID_HKDF_INFO = 'elchi/web-push-vapid/v1';
/** Push xizmatlari muammo bo'lsa shu manzilga yozadi (env berilmasa). */
export const DEFAULT_VAPID_SUBJECT = 'mailto:admin@elchipochta.uz';
const CREATE_LOCK = 'notification.web_push.vapid';
/** Qulf kutish chegarasi — boshqa nusxa qotib qolsa ham servis ko'tarilsin. */
const LOCK_TIMEOUT_MS = 5_000;

/** Shifrmatn muhitga bog'langan: boshqa muhitga ko'chirilgan qator ochilmaydi. */
export const vapidKeyAad = (appEnv: string): string =>
  `elchi/${appEnv}/web_push_vapid_keys`;

/** Kalitning qisqa izi (`push_subscriptions.vapid_key_fp`), kalitning o'zi emas. */
export const vapidKeyFingerprint = (publicKey: string): string =>
  createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

/** Maxfiy kalit haqiqatan shu ochiq kalitnikimi — aks holda har push 403 oladi. */
export const isVapidPair = (publicKey: string, privateKey: string): boolean => {
  try {
    const curve = createECDH('prime256v1');
    curve.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    return curve.getPublicKey().equals(Buffer.from(publicKey, 'base64url'));
  } catch {
    return false;
  }
};

export interface VapidKeys {
  subject: string;
  publicKey: string;
  privateKey: string;
}

export type VapidKeysResult =
  | { status: 'ready'; keys: VapidKeys }
  /** Sozlama xato — qayta urinish foydasiz, push o'chiq (sabab logga yozilgan). */
  | { status: 'disabled' }
  /** Vaqtincha (baza) — keyinroq qayta urinish kerak. */
  | { status: 'retry'; reason: string };

/**
 * Serverning web push kaliti: env → baza → o'zi yaratadi.
 *
 * `load()` HECH QACHON xato tashlamaydi: kalit bilan nima bo'lsa ham servis
 * (ilova ichi, Telegram, SMS) ishlayveradi. Logga faqat sabab yoziladi —
 * kalit, sir va shifrmatn emas.
 */
@Injectable()
export class VapidKeysService {
  private readonly logger = new Logger(VapidKeysService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
  ) {}

  async load(): Promise<VapidKeysResult> {
    const publicKey = this.env('VAPID_PUBLIC_KEY');
    const privateKey = this.env('VAPID_PRIVATE_KEY');
    if (publicKey && privateKey) return this.fromEnv(publicKey, privateKey);
    if (publicKey || privateKey) {
      this.logger.warn(
        "VAPID_PUBLIC_KEY va VAPID_PRIVATE_KEY dan faqat bittasi berilgan — env e'tiborga olinmadi, kalit bazadan olinadi",
      );
    }

    const cipher = this.cipher();
    if (!cipher) return { status: 'disabled' };
    try {
      return await this.fromDatabase(cipher);
    } catch (error) {
      return {
        status: 'retry',
        reason: error instanceof Error ? error.message : 'unknown',
      };
    }
  }

  private async fromEnv(
    publicKey: string,
    privateKey: string,
  ): Promise<VapidKeysResult> {
    if (!isVapidPair(publicKey, privateKey)) {
      this.logger.error(
        "VAPID_PUBLIC_KEY va VAPID_PRIVATE_KEY bir-biriga mos emas — web push O'CHIQ",
      );
      return { status: 'disabled' };
    }
    // Baza kaliti bilan obuna bo'lganlar env kalitida o'lik: buni jim qoldirmaymiz.
    const stored = await this.active(this.dataSource.manager).catch(() => null);
    if (stored && stored.public_key !== publicKey) {
      this.logger.error(
        "Env'dagi VAPID kaliti bazadagidan farq qiladi — bazadagi kalit bilan ochilgan obunalarga push yetib bormaydi (qurilmalar ilova ochilganda qayta obuna bo'ladi)",
      );
    }
    return this.ready(publicKey, privateKey);
  }

  private async fromDatabase(cipher: SecretCipher): Promise<VapidKeysResult> {
    const aad = vapidKeyAad(resolveAppEnv());
    const row =
      (await this.active(this.dataSource.manager)) ??
      (await this.create(cipher, aad));

    let privateKey: string | null = null;
    try {
      privateKey = cipher.decrypt(row.private_key_enc, aad);
    } catch {
      privateKey = null;
    }
    if (!privateKey || !isVapidPair(row.public_key, privateKey)) {
      // Yangisini jim yaratmaymiz: hamma obuna bir zumda o'lardi.
      this.logger.error(
        "Bazadagi web push kaliti ochilmadi — web push O'CHIQ. INTEGRATION_CREDENTIAL_SECRET almashgan bo'lsa eskisini INTEGRATION_CREDENTIAL_SECRET_PREVIOUS ga qo'ying. Eski sir yo'qolgan bo'lsa web_push_vapid_keys qatoriga retired_at qo'yib servisni qayta ishga tushiring (hamma qurilma qayta obuna bo'ladi)",
      );
      return { status: 'disabled' };
    }

    if (cipher.needsReencrypt(row.private_key_enc, aad)) {
      await this.reencrypt(row, cipher.encrypt(privateKey, aad));
    }
    return this.ready(row.public_key, privateKey);
  }

  private active(manager: EntityManager): Promise<WebPushVapidKey | null> {
    return manager.getRepository(WebPushVapidKey).findOne({
      where: { app_env: resolveAppEnv(), retired_at: IsNull() },
    });
  }

  /**
   * Birinchi start. Ikki nusxa birga ko'tarilsa ikkinchisi qulfni kutadi va
   * birinchisi yozgan kalitni oladi (UNIQUE indeks — ikkinchi himoya).
   */
  private create(cipher: SecretCipher, aad: string): Promise<WebPushVapidKey> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        CREATE_LOCK,
      ]);
      const existing = await this.active(manager);
      if (existing) return existing;

      const keys = generateVAPIDKeys();
      await manager
        .createQueryBuilder()
        .insert()
        .into(WebPushVapidKey)
        .values({
          app_env: resolveAppEnv(),
          public_key: keys.publicKey,
          private_key_enc: cipher.encrypt(keys.privateKey, aad),
        })
        .orIgnore()
        .execute();
      const created = await this.active(manager);
      if (!created) throw new Error('web push kaliti saqlanmadi');
      this.logger.log('Yangi web push kaliti yaratildi va bazada saqlandi');
      return created;
    });
  }

  /** Sir almashtirilgan — yangi sir bilan qayta yozamiz (eskisi keyin olib tashlanadi). */
  private async reencrypt(row: WebPushVapidKey, encrypted: string) {
    try {
      await this.dataSource
        .getRepository(WebPushVapidKey)
        .update(
          { id: row.id, private_key_enc: row.private_key_enc },
          { private_key_enc: encrypted },
        );
      this.logger.log('Web push kaliti yangi sir bilan qayta shifrlandi');
    } catch (error) {
      // Kalit ochildi — push ishlaydi; keyingi startda yana urinamiz.
      this.logger.warn(
        `Web push kalitini qayta shifrlab bo'lmadi: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
    }
  }

  /**
   * Sir — integration-service bilan bitta (`env_file` umumiy). Atayin BITTA
   * manba: zaxira sir tartibi o'zgarsa kalit o'qilmay qolardi.
   */
  private cipher(): SecretCipher | null {
    const primary = this.env('INTEGRATION_CREDENTIAL_SECRET');
    if (!primary || primary.length < SECRET_CIPHER_MIN_SECRET_LENGTH) {
      this.logger.error(
        primary
          ? `INTEGRATION_CREDENTIAL_SECRET juda qisqa (kamida ${SECRET_CIPHER_MIN_SECRET_LENGTH} belgi) — web push O'CHIQ`
          : "INTEGRATION_CREDENTIAL_SECRET berilmagan — web push kaliti saqlanmaydi, web push O'CHIQ",
      );
      return null;
    }
    const previous = this.env('INTEGRATION_CREDENTIAL_SECRET_PREVIOUS');
    return new SecretCipher({
      primary,
      previous:
        previous.length >= SECRET_CIPHER_MIN_SECRET_LENGTH ? previous : null,
      info: VAPID_HKDF_INFO,
    });
  }

  private ready(publicKey: string, privateKey: string): VapidKeysResult {
    return {
      status: 'ready',
      keys: {
        subject: this.env('VAPID_SUBJECT') || DEFAULT_VAPID_SUBJECT,
        publicKey,
        privateKey,
      },
    };
  }

  private env(name: string): string {
    return this.config.get<string>(name)?.trim() ?? '';
  }
}
