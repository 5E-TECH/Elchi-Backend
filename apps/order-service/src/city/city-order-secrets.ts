import type { ConfigService } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import {
  CITY_HANDOVER_ATTEMPTS_MAX,
  CITY_PIN_CIPHER_INFO,
  CITY_SECRETS_MIN_SECRET_LENGTH,
  SecretCipher,
  cityLabelQrPayload,
  cityPinAad,
  deriveCityHandoverCode,
  deriveCitySecretsKey,
  deriveCityTrackingToken,
  generateCityLabelQrToken,
  generateCityPin,
  hashCityHandoverCode,
  hashCityTrackingToken,
  registerCityCodeAttempt,
  verifyCityHandoverCode,
  type CityCodeAttemptResult,
  type CityPinKind,
} from '@app/common';
import { quoteTablePath } from '../cancel-return/cancel-return-waiting';
import { CityOrder } from '../entities/city-order.entity';

/** Yangi buyurtma uchun `city_order` ga yoziladigan sir ustunlari. */
export interface CityOrderSecretColumns {
  tracking_token_hash: string;
  handover_code_hash: string;
  pickup_pin_enc: string;
  return_pin_enc: string;
  label_qr_token: string;
}

export class CityOrderSecretsNotConfiguredError extends Error {
  constructor() {
    super(
      `TEZKOR_SECRETS_KEY (yoki ACCESS_TOKEN_KEY) kamida ${CITY_SECRETS_MIN_SECRET_LENGTH} belgi bo'lishi kerak`,
    );
    this.name = 'CityOrderSecretsNotConfiguredError';
  }
}

/**
 * Tezkor buyurtma sirlari (BE-02 PR-C) — sof funksiyalar
 * (`@app/common` `city-secrets`) ustida kalit bilan ishlaydigan qatlam.
 *
 * Kalit manbai: `TEZKOR_SECRETS_KEY`, bo'sh bo'lsa `ACCESS_TOKEN_KEY`
 * (umumiy `.env`; gateway/identity uni ≥ 32 belgi talab qiladi). Ikkisi
 * ham yo'q / qisqa — yaratish 503 (sirsiz buyurtma bazaga tushmasin).
 */
export class CityOrderSecrets {
  private readonly key: Buffer;
  private readonly cipher: SecretCipher;

  constructor(secret: string) {
    this.key = deriveCitySecretsKey(secret);
    this.cipher = new SecretCipher({
      primary: secret.trim(),
      info: CITY_PIN_CIPHER_INFO,
    });
  }

  /** Konfiguratsiyadan; kalit yo'q bo'lsa `CityOrderSecretsNotConfiguredError`. */
  static fromConfig(config: Pick<ConfigService, 'get'>): CityOrderSecrets {
    const secret = [
      config.get<string>('TEZKOR_SECRETS_KEY'),
      config.get<string>('ACCESS_TOKEN_KEY'),
    ].find(
      (value) =>
        typeof value === 'string' &&
        value.trim().length >= CITY_SECRETS_MIN_SECRET_LENGTH,
    );
    if (!secret) throw new CityOrderSecretsNotConfiguredError();
    return new CityOrderSecrets(secret);
  }

  /** Yangi buyurtma: token xeshi, kod xeshi, ikki PIN shifrmatni, QR tokeni. */
  forNewOrder(orderId: string): CityOrderSecretColumns {
    return {
      tracking_token_hash: hashCityTrackingToken(this.trackingToken(orderId)),
      handover_code_hash: hashCityHandoverCode(
        this.key,
        orderId,
        this.handoverCode(orderId),
      ),
      pickup_pin_enc: this.encryptPin(orderId, 'pickup', generateCityPin()),
      return_pin_enc: this.encryptPin(orderId, 'return', generateCityPin()),
      label_qr_token: generateCityLabelQrToken(),
    };
  }

  /** Oluvchi sahifasi tokeni (SMS / «Havolani olish» — BE-13). */
  trackingToken(orderId: string): string {
    return deriveCityTrackingToken(this.key, orderId);
  }

  /** Oluvchiga yuboriladigan 4 xonali kod (do'konga KO'RSATILMAYDI). */
  handoverCode(orderId: string): string {
    return deriveCityHandoverCode(this.key, orderId);
  }

  verifyHandoverCode(
    orderId: string,
    input: unknown,
    storedHash: string | null,
  ): boolean {
    return verifyCityHandoverCode(this.key, orderId, input, storedHash);
  }

  encryptPin(orderId: string, kind: CityPinKind, pin: string): string {
    return this.cipher.encrypt(pin, cityPinAad(orderId, kind));
  }

  /** PIN'ni ochish (qayta yuborish). Boshqa buyurtma shifrmatni — xato. */
  decryptPin(orderId: string, kind: CityPinKind, enc: string): string {
    return this.cipher.decrypt(enc, cityPinAad(orderId, kind));
  }

  labelQrPayload(token: string): string {
    return cityLabelQrPayload(token);
  }

  /**
   * Topshirish kodini tekshirish (kuryer endpointi — BE-04 shu metodni
   * chaqiradi). Qator `FOR UPDATE` bilan qulflanadi: parallel urinishlar
   * hisoblagichni chetlab o'ta olmaydi. Noto'g'ri kod — `handover_attempts`
   * +1, chegarada `code_blocked_at` (E-13: dispetcherga — chaqiruvchi).
   * Chaqiruvchi tranzaksiya ichida bo'lishi SHART.
   */
  async attemptHandoverCode(
    manager: EntityManager,
    orderId: string,
    input: unknown,
    now: Date,
    max = CITY_HANDOVER_ATTEMPTS_MAX,
  ): Promise<CityCodeAttemptResult | null> {
    const table = quoteTablePath(
      manager.connection.getMetadata(CityOrder).tablePath,
    );
    const rows = await manager.query<
      Array<{
        handover_code_hash: string | null;
        handover_attempts: number;
        code_blocked_at: Date | null;
      }>
    >(
      `SELECT handover_code_hash, handover_attempts, code_blocked_at
         FROM ${table} WHERE order_id = $1 FOR UPDATE`,
      [orderId],
    );
    const row = rows[0];
    if (!row) return null;
    const state = {
      attempts: Number(row.handover_attempts) || 0,
      blocked_at: row.code_blocked_at,
    };
    // Bloklangan bo'lsa kod hatto tekshirilmaydi.
    const matched =
      !state.blocked_at &&
      this.verifyHandoverCode(orderId, input, row.handover_code_hash);
    const { result, next } = registerCityCodeAttempt(state, matched, max, now);
    if (
      next.attempts !== state.attempts ||
      (next.blocked_at === null) !== (state.blocked_at === null)
    ) {
      await manager.query(
        `UPDATE ${table}
            SET handover_attempts = $2, code_blocked_at = $3, updated_at = now()
          WHERE order_id = $1`,
        [orderId, next.attempts, next.blocked_at],
      );
    }
    return result;
  }
}
