import { createDecipheriv, createHash, randomBytes } from 'crypto';
import { IntegrationServiceService } from './integration-service.service';

/**
 * `decryptCredential` — BEGONA KALIT AXLAT QAYTARMAYDI.
 *
 * Tarix (2026-12-08): BE #880 da `CrmSecretBox.decrypt` dagi kamchilik
 * tuzatildi; asosiy servisda xuddi shu kamchilik qolgan edi. AES-256-CBC
 * autentifikatsiyasiz — begona kalit bilan ~1/256 hollarda PKCS#7
 * to'ldirishi tasodifan to'g'ri chiqadi, `final()` xato bermaydi va
 * tasodifiy baytlar «ochiladi». Rotatsiyada yangi asosiy kalit eski
 * yozuvni shunday «ochib», `INTEGRATION_CREDENTIAL_SECRET_PREVIOUS` ga
 * navbat bermasdi: hamkor webhook sekreti, `api_key`/`password` jimgina
 * buzilardi (imzo 401, tashqi API'ga axlat kalit).
 *
 * Shartnoma O'ZGARMAYDI: format `enc:<iv>:<ct>`; ikkala kalit ham mos
 * kelmasa qiymat O'ZGARMAY qaytadi (`resolvePartnerWebhookSecret` `enc:`
 * prefiksiga qarab «sekret yo'q» deydi).
 */

const OLD = 's'.repeat(40);
const NEW = 'x'.repeat(40);
const sha = (s: string) => createHash('sha256').update(s).digest();

/** Servisning shu testga kerak xususiy a'zolari. */
type Svc = {
  logger: { warn: jest.Mock };
  encryptCredential(v: string): string;
  decryptCredential(v: string | null): string | null;
  resolvePartnerWebhookSecret(v: string | null): string | null;
};

function makeService(secret: string, previous?: string): Svc {
  const svc = Object.create(IntegrationServiceService.prototype) as Svc;
  Object.assign(svc, {
    logger: { warn: jest.fn() },
    primaryKey: sha(secret),
    previousKey: previous ? sha(previous) : null,
  });
  return svc;
}

/** Haqiqiy shifrlash/deshifrlash ishlatiladi — mock emas. */
const enc = (svc: Svc, v: string) => svc.encryptCredential(v);
const dec = (svc: Svc, v: string | null) => svc.decryptCredential(v);
const webhookSecret = (svc: Svc, v: string | null) =>
  svc.resolvePartnerWebhookSecret(v);

/** Xom CBC: shu kalit bilan to'ldirish (padding) xatosiz o'tadimi? */
function rawDecrypt(secret: string, value: string): Buffer | null {
  const [, ivHex, ctHex] = value.split(':');
  try {
    const d = createDecipheriv(
      'aes-256-cbc',
      sha(secret),
      Buffer.from(ivHex, 'hex'),
    );
    return Buffer.concat([d.update(Buffer.from(ctHex, 'hex')), d.final()]);
  } catch {
    return null;
  }
}

/**
 * OLD kalit bilan yozilgan 'hello'. NEW kalit bilan xom CBC bu qiymatni
 * XATOSIZ «ochadi» (to'ldirish tasodifan to'g'ri) — tuzatishgacha
 * `decryptCredential` aynan shu axlatni qaytarardi (`crm-secret.spec.ts`
 * dagi ayni vektor).
 */
const COLLIDING =
  'enc:ec5638e95eb8e7fe3f0facd108877d2a:618e53e3f36fb3069ae81a0e24048de9';

describe('decryptCredential — begona kalit axlat qaytarmaydi', () => {
  it('namuna haqiqatan to`ldirish tekshiruvini aldaydi (shart)', () => {
    const garbage = rawDecrypt(NEW, COLLIDING);
    expect(garbage).not.toBeNull();
    expect(garbage!.toString('utf8')).not.toBe('hello');
    expect(rawDecrypt(OLD, COLLIDING)!.toString('utf8')).toBe('hello');
  });

  it('⭐ rotatsiya: yangi asosiy kalit aldansa ham oldingi kalit bilan ochiladi', () => {
    const rotated = makeService(NEW, OLD);
    expect(dec(rotated, COLLIDING)).toBe('hello');
    // Oldingi kalit ishlatilgani logda ko'rinadi (qayta shifrlash uchun).
    expect(rotated.logger.warn).toHaveBeenCalledTimes(1);
    expect(webhookSecret(rotated, COLLIDING)).toBe('hello');
  });

  it('to`g`ri asosiy kalit — oldingi kalitsiz ham ochiladi, ogohlantirishsiz', () => {
    const svc = makeService(OLD);
    expect(dec(svc, COLLIDING)).toBe('hello');
    expect(svc.logger.warn).not.toHaveBeenCalled();
  });

  it('mos kalit yo`q — axlat emas, qiymat o`zgarmay qaytadi; webhook sekreti null', () => {
    const wrongOnly = makeService(NEW);
    expect(dec(wrongOnly, COLLIDING)).toBe(COLLIDING);
    expect(webhookSecret(wrongOnly, COLLIDING)).toBeNull();
    // Ikkala kalit ham begona (oldingi kalit ham boshqa) — ayni shartnoma.
    const bothWrong = makeService(NEW, 'q'.repeat(40));
    expect(dec(bothWrong, COLLIDING)).toBe(COLLIDING);
    expect(webhookSecret(bothWrong, COLLIDING)).toBeNull();
  });

  it('ko`p urinish: 5000 ta haqiqiy shakldagi sir rotatsiyada buzilmaydi', () => {
    const before = makeService(OLD);
    const rotated = makeService(NEW, OLD);
    const wrongOnly = makeService(NEW);
    // Haqiqiy shakllar: webhook sekreti, API kaliti, uzun parol.
    const shapes = [
      () => randomBytes(24).toString('base64url'),
      () => randomBytes(20).toString('hex'),
      () => `Parol-${randomBytes(12).toString('base64')}!`,
    ];
    let fooled = 0;
    for (let i = 0; i < 5000; i++) {
      const secret = shapes[i % shapes.length]();
      const stored = enc(before, secret);
      if (rawDecrypt(NEW, stored) !== null) fooled++;
      expect(dec(rotated, stored)).toBe(secret);
      expect(dec(wrongOnly, stored)).toBe(stored);
      expect(webhookSecret(wrongOnly, stored)).toBeNull();
    }
    // Tekshiruv bo'sh o'tmadi: ~1/256 × 5000 ≈ 20 holatda begona kalit
    // to'ldirishdan o'tdi (0 bo'lish ehtimoli ~3·10⁻⁹).
    expect(fooled).toBeGreaterThan(0);
  });
});

describe('decryptCredential — format va eski shartnoma o`zgarmadi', () => {
  it('shifrlash–ochish: Unicode, BOM, ko`p qatorli qiymat o`zgarmaydi', () => {
    const svc = makeService(OLD);
    for (const v of ['oʻzbek ✓ 🚚', '﻿bom', 'a\tb\r\nc', 'x']) {
      const stored = enc(svc, v);
      expect(stored).toMatch(/^enc:[0-9a-f]{32}:[0-9a-f]+$/);
      expect(dec(svc, stored)).toBe(v);
    }
  });

  it('shifrlanmagan, bo`sh va buzuq qiymatlar avvalgidek', () => {
    const svc = makeService(OLD);
    expect(dec(svc, null)).toBeNull();
    expect(dec(svc, '')).toBeNull();
    expect(dec(svc, 'plain-legacy')).toBe('plain-legacy');
    expect(dec(svc, 'enc:zz')).toBe('enc:zz');
    expect(dec(svc, 'enc:zz:zz')).toBe('enc:zz:zz');
  });
});
