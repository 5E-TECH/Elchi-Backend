import { createHash } from 'node:crypto';
import { SecretCipher } from '../crypto/secret-cipher';
import {
  CITY_LABEL_QR_PREFIX,
  CITY_PIN_CIPHER_INFO,
  CitySecretsKeyError,
  cityLabelQrPayload,
  cityOrderNumber,
  cityPinAad,
  cityPinMatches,
  deriveCityHandoverCode,
  deriveCitySecretsKey,
  deriveCityTrackingToken,
  generateCityLabelQrToken,
  generateCityPin,
  hashCityHandoverCode,
  hashCityTrackingToken,
  isCityTrackingTokenFormat,
  parseCityLabelQrPayload,
  registerCityCodeAttempt,
  verifyCityHandoverCode,
} from './city-secrets';

/**
 * Elchi Tezkor (BE-02 PR-C) — buyurtma sirlari: entropiya, xesh,
 * tekshiruv va urinishlar chegarasi (sof funksiyalar).
 */
describe('city-secrets', () => {
  const SECRET = 'spec-secret-0123456789abcdef-0123456789';
  const key = deriveCitySecretsKey(SECRET);
  const otherKey = deriveCitySecretsKey(`${SECRET}-other`);

  describe('kalit', () => {
    it.each([undefined, null, '', 'qisqa', ' '.repeat(40)])(
      'yo‘q / qisqa sir (%p) — xato',
      (secret) => {
        expect(() => deriveCitySecretsKey(secret as string)).toThrow(
          CitySecretsKeyError,
        );
      },
    );

    it('32 baytli kalit, sir bo‘yicha deterministik', () => {
      expect(key).toHaveLength(32);
      expect(deriveCitySecretsKey(SECRET).equals(key)).toBe(true);
      expect(otherKey.equals(key)).toBe(false);
    });
  });

  describe('kuzatish tokeni (128 bit)', () => {
    it('⭐ 22 belgi base64url = 16 bayt; buyurtmaga xos va barqaror', () => {
      const token = deriveCityTrackingToken(key, '101');
      expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(Buffer.from(token, 'base64url')).toHaveLength(16);
      expect(isCityTrackingTokenFormat(token)).toBe(true);
      expect(deriveCityTrackingToken(key, '101')).toBe(token);
      expect(deriveCityTrackingToken(key, '102')).not.toBe(token);
    });

    it('⭐ kalitsiz taxmin qilib bo‘lmaydi: boshqa kalit — boshqa token', () => {
      expect(deriveCityTrackingToken(otherKey, '101')).not.toBe(
        deriveCityTrackingToken(key, '101'),
      );
    });

    it('1000 ta buyurtma — takrorsiz, bitlar teng taqsimlangan', () => {
      const tokens = Array.from({ length: 1000 }, (_, i) =>
        deriveCityTrackingToken(key, String(i + 1)),
      );
      expect(new Set(tokens).size).toBe(1000);
      // Har bit ~50% (128 × 1000 = 128 000 bit) — tasodifiylik sanity.
      let ones = 0;
      for (const token of tokens) {
        for (const byte of Buffer.from(token, 'base64url')) {
          ones += byte.toString(2).split('1').length - 1;
        }
      }
      expect(ones / 128_000).toBeGreaterThan(0.48);
      expect(ones / 128_000).toBeLessThan(0.52);
    });

    it('bazada faqat sha256 xesh (token o‘zi emas)', () => {
      const token = deriveCityTrackingToken(key, '7');
      const hash = hashCityTrackingToken(token);
      expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).not.toContain(token);
    });

    it.each([null, 42, '', 'a'.repeat(21), 'a'.repeat(23), 'a+b/'.repeat(6)])(
      'noto‘g‘ri shakl (%p) — false',
      (value) => {
        expect(isCityTrackingTokenFormat(value)).toBe(false);
      },
    );

    it('noto‘g‘ri order_id — xato', () => {
      expect(() => deriveCityTrackingToken(key, '0')).toThrow();
      expect(() => deriveCityTrackingToken(key, 'abc')).toThrow();
    });
  });

  describe('topshirish kodi (4 raqam, xeshlangan)', () => {
    it('⭐ 4 raqam; xesh `h1:` + HMAC — kodning o‘zi xeshda yo‘q', () => {
      const code = deriveCityHandoverCode(key, '55');
      expect(code).toMatch(/^\d{4}$/);
      const hash = hashCityHandoverCode(key, '55', code);
      expect(hash).toMatch(/^h1:[0-9a-f]{64}$/);
      // Kalitsiz 10 000 variantni sanab topib bo'lmaydi: oddiy sha256 emas.
      expect(hash.slice(3)).not.toBe(
        createHash('sha256').update(code).digest('hex'),
      );
    });

    it('⭐ to‘g‘ri kod — true; boshqa kod / buyurtma / kalit — false', () => {
      const code = deriveCityHandoverCode(key, '55');
      const hash = hashCityHandoverCode(key, '55', code);
      expect(verifyCityHandoverCode(key, '55', code, hash)).toBe(true);
      expect(verifyCityHandoverCode(key, '55', ` ${code} `, hash)).toBe(true);
      const wrong = String((Number(code) + 1) % 10_000).padStart(4, '0');
      expect(verifyCityHandoverCode(key, '55', wrong, hash)).toBe(false);
      expect(verifyCityHandoverCode(key, '56', code, hash)).toBe(false);
      expect(verifyCityHandoverCode(otherKey, '55', code, hash)).toBe(false);
    });

    it.each([
      ['raqam emas', 'abcd'],
      ['3 raqam', '123'],
      ['5 raqam', '12345'],
      ['son turi', 1234],
      ['null', null],
    ])('kirish %s — false (xato emas)', (_name, input) => {
      const hash = hashCityHandoverCode(key, '55', '1234');
      expect(verifyCityHandoverCode(key, '55', input, hash)).toBe(false);
    });

    it('saqlangan xesh yo‘q / eski format — false', () => {
      expect(verifyCityHandoverCode(key, '55', '1234', null)).toBe(false);
      expect(verifyCityHandoverCode(key, '55', '1234', 'sha:abc')).toBe(false);
    });

    it('kodlar taqsimoti: 2000 buyurtmada 0000…9999 bo‘ylab', () => {
      const codes = Array.from({ length: 2000 }, (_, i) =>
        Number(deriveCityHandoverCode(key, String(i + 1))),
      );
      const buckets = new Array<number>(10).fill(0);
      for (const code of codes) buckets[Math.floor(code / 1000)] += 1;
      for (const count of buckets) {
        expect(count).toBeGreaterThan(120);
        expect(count).toBeLessThan(290);
      }
    });
  });

  describe('PIN (6 raqam, shifrlangan)', () => {
    it('⭐ 6 raqam, oson PIN (111111, 123456, 654321) chiqmaydi', () => {
      const sequence = [111_111, 123_456, 654_321, 42];
      let i = 0;
      const pin = generateCityPin(() => sequence[i++]);
      expect(pin).toBe('000042');
      for (let n = 0; n < 500; n++) {
        const random = generateCityPin();
        expect(random).toMatch(/^\d{6}$/);
        expect(['000000', '123456', '654321', '999999']).not.toContain(random);
      }
    });

    it('⭐ shifr AAD buyurtma va turga bog‘langan: ko‘chirilgan shifrmatn ochilmaydi', () => {
      const cipher = new SecretCipher({
        primary: SECRET,
        info: CITY_PIN_CIPHER_INFO,
      });
      const enc = cipher.encrypt('482915', cityPinAad('9', 'pickup'));
      expect(enc).not.toContain('482915');
      expect(cipher.decrypt(enc, cityPinAad('9', 'pickup'))).toBe('482915');
      expect(() => cipher.decrypt(enc, cityPinAad('10', 'pickup'))).toThrow();
      expect(() => cipher.decrypt(enc, cityPinAad('9', 'return'))).toThrow();
    });

    it('PIN solishtirish', () => {
      expect(cityPinMatches('482915', '482915')).toBe(true);
      expect(cityPinMatches(' 482915 ', '482915')).toBe(true);
      expect(cityPinMatches('482916', '482915')).toBe(false);
      expect(cityPinMatches('48291', '482915')).toBe(false);
      expect(cityPinMatches(482915, '482915')).toBe(false);
    });
  });

  describe('urinishlar chegarasi', () => {
    const now = new Date('2026-12-23T07:00:00Z');

    it('⭐ 5 ta xato → 5-chisida blok; keyin to‘g‘ri kod ham o‘tmaydi', () => {
      let state = { attempts: 0, blocked_at: null as Date | null };
      for (let i = 1; i <= 4; i++) {
        const { result, next } = registerCityCodeAttempt(state, false, 5, now);
        expect(result).toEqual({
          ok: false,
          reason: 'invalid',
          attempts: i,
          attempts_left: 5 - i,
          blocked_now: false,
        });
        state = next;
      }
      const fifth = registerCityCodeAttempt(state, false, 5, now);
      expect(fifth.result).toMatchObject({
        reason: 'invalid',
        attempts: 5,
        attempts_left: 0,
        blocked_now: true,
      });
      expect(fifth.next.blocked_at).toEqual(now);
      const after = registerCityCodeAttempt(fifth.next, true, 5, now);
      expect(after.result).toEqual({
        ok: false,
        reason: 'blocked',
        attempts: 5,
        attempts_left: 0,
      });
    });

    it('to‘g‘ri kod hisoblagichni o‘zgartirmaydi', () => {
      const { result, next } = registerCityCodeAttempt(
        { attempts: 2, blocked_at: null },
        true,
        5,
        now,
      );
      expect(result).toEqual({ ok: true, attempts: 2 });
      expect(next).toEqual({ attempts: 2, blocked_at: null });
    });

    it('chegaraga yetgan (blok vaqti yo‘q) holat ham blok', () => {
      const { result, next } = registerCityCodeAttempt(
        { attempts: 7, blocked_at: null },
        true,
        5,
        now,
      );
      expect(result).toMatchObject({ ok: false, reason: 'blocked' });
      expect(next.blocked_at).toEqual(now);
    });
  });

  describe('yorliq QR', () => {
    it('16 bayt token, `ETL1:` prefiksi, parse — aylanma', () => {
      const token = generateCityLabelQrToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(generateCityLabelQrToken()).not.toBe(token);
      const payload = cityLabelQrPayload(token);
      expect(payload.startsWith(CITY_LABEL_QR_PREFIX)).toBe(true);
      expect(parseCityLabelQrPayload(payload)).toBe(token);
      expect(parseCityLabelQrPayload(` ${payload} `)).toBe(token);
      expect(parseCityLabelQrPayload(token)).toBeNull();
      expect(parseCityLabelQrPayload('ETL1:short')).toBeNull();
      expect(parseCityLabelQrPayload(null)).toBeNull();
    });

    it('buyurtma raqami: ET-<id>', () => {
      expect(cityOrderNumber('1024')).toBe('ET-1024');
      expect(cityOrderNumber(7)).toBe('ET-7');
    });
  });
});
