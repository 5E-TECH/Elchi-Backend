import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import {
  CrmSecretBox,
  generateCrmInboundToken,
  toSecretText,
} from './crm-secret';

/**
 * `CrmSecretBox` — asosiy servis (`IntegrationServiceService.
 * encryptCredential` / `decryptCredential`) bilan AYNI `enc:<iv>:<ct>`
 * formati va kalit rotatsiyasi.
 *
 * Tarix (2026-12-08, BE #879 CI): `crm-config.spec.ts` dagi format testi
 * tasodifan yiqildi. Sabab test emas — AES-CBC autentifikatsiyasiz va
 * begona kalit ~1/256 hollarda PKCS#7 tekshiruvidan o'tib, axlat matn
 * «ochilardi»; `decrypt` oldingi kalitga o'tmasdi.
 */

const OLD = 's'.repeat(40);
const NEW = 'x'.repeat(40);
const sha = (s: string) => createHash('sha256').update(s).digest();

/** Asosiy servisdagi `encryptCredential` ning aynan nusxasi. */
function mainServiceEncrypt(secret: string, value: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', sha(secret), iv);
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `enc:${iv.toString('hex')}:${ct.toString('hex')}`;
}

/** Asosiy servisdagi `decryptCredential` ning bitta kalitli yadrosi. */
function mainServiceDecrypt(secret: string, value: string): string {
  const [, ivHex, ctHex] = value.split(':');
  const decipher = createDecipheriv(
    'aes-256-cbc',
    sha(secret),
    Buffer.from(ivHex, 'hex'),
  );
  return Buffer.concat([
    decipher.update(Buffer.from(ctHex, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

/** Xom CBC: shu kalit bilan to'ldirish (padding) xatosiz o'tadimi? */
function paddingPasses(secret: string, value: string): boolean {
  try {
    mainServiceDecrypt(secret, value);
    return true;
  } catch {
    return false;
  }
}

describe('CrmSecretBox — format moslik', () => {
  it('qat`iy namuna: belgilangan IV bilan yozilgan qiymat o`qiladi', () => {
    // Formatni ikkala tomonda bir vaqtda o'zgartirib yuborsa ham ushlaydi.
    const golden =
      'enc:00112233445566778899aabbccddeeff:68501d0c108d3947394916bbf6e3b76a80d87e08b0564b454a64575f06364b16f9c7b619ba698dffe58976c639c3498b';
    expect(new CrmSecretBox(OLD).decrypt(golden)).toBe(
      'https://firma.bitrix24.uz/rest/1/abc123def456/',
    );
  });

  it('asosiy servis yozganini o`qiydi va aksincha', () => {
    const token = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.long-lived-token';
    const box = new CrmSecretBox(OLD);
    expect(box.decrypt(mainServiceEncrypt(OLD, token))).toBe(token);
    const enc = box.encrypt(token)!;
    expect(enc).toMatch(/^enc:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(mainServiceDecrypt(OLD, enc)).toBe(token);
  });

  it('Unicode va BOM o`zgarmay qaytadi; shifrlanmagan qiymat — o`zi', () => {
    const box = new CrmSecretBox(OLD);
    for (const v of ['oʻzbek ✓ 🚚', '﻿bom', 'a\tb\r\nc', 'x']) {
      expect(box.decrypt(box.encrypt(v))).toBe(v);
    }
    expect(box.decrypt('plain-legacy')).toBe('plain-legacy');
    expect(box.decrypt(null)).toBeNull();
    expect(box.decrypt('enc:zz')).toBeNull();
    expect(box.decrypt('enc:zz:zz')).toBeNull();
  });
});

describe('CrmSecretBox — begona kalit axlat qaytarmaydi', () => {
  /**
   * OLD kalit bilan yozilgan 'hello'. NEW kalit bilan xom CBC bu qiymatni
   * XATOSIZ «ochadi» (to'ldirish tasodifan `01`) — tuzatishgacha `decrypt`
   * aynan shu axlatni qaytarardi. Vektor 2026-12-08 da qidirib topilgan.
   */
  const COLLIDING =
    'enc:ec5638e95eb8e7fe3f0facd108877d2a:618e53e3f36fb3069ae81a0e24048de9';

  it('namuna haqiqatan to`ldirish tekshiruvini aldaydi (shart)', () => {
    expect(paddingPasses(NEW, COLLIDING)).toBe(true);
    expect(mainServiceDecrypt(NEW, COLLIDING)).not.toBe('hello');
  });

  it('rotatsiya: yangi asosiy kalit aldansa ham oldingi kalit bilan ochiladi', () => {
    expect(new CrmSecretBox(NEW, OLD).decrypt(COLLIDING)).toBe('hello');
    expect(new CrmSecretBox(OLD).decrypt(COLLIDING)).toBe('hello');
  });

  it('mos kalit yo`q — axlat emas, null', () => {
    expect(new CrmSecretBox(NEW).decrypt(COLLIDING)).toBeNull();
  });

  it('ko`p urinish: 5000 ta haqiqiy shakldagi sir, hech biri buzilmaydi', () => {
    const before = new CrmSecretBox(OLD);
    const rotated = new CrmSecretBox(NEW, OLD);
    const wrongOnly = new CrmSecretBox(NEW);
    let fooled = 0;
    for (let i = 0; i < 5000; i++) {
      const secret = generateCrmInboundToken();
      const enc = before.encrypt(secret)!;
      if (paddingPasses(NEW, enc)) fooled++;
      expect(rotated.decrypt(enc)).toBe(secret);
      expect(wrongOnly.decrypt(enc)).toBeNull();
    }
    // Tekshiruv bo'sh o'tmadi: ~1/256 × 5000 ≈ 20 holatda begona kalit
    // to'ldirishdan o'tdi (0 bo'lish ehtimoli ~3·10⁻⁹).
    expect(fooled).toBeGreaterThan(0);
  });
});

describe('toSecretText', () => {
  it('to`g`ri UTF-8 matn o`tadi', () => {
    expect(toSecretText(Buffer.from('abc-123_XYZ', 'utf8'))).toBe(
      'abc-123_XYZ',
    );
    expect(toSecretText(Buffer.from('oʻ 🚚', 'utf8'))).toBe('oʻ 🚚');
    expect(toSecretText(Buffer.from('﻿a', 'utf8'))).toBe('﻿a');
  });

  it('bo`sh, buzuq UTF-8 va boshqaruv belgilari rad etiladi', () => {
    expect(toSecretText(Buffer.alloc(0))).toBeNull();
    expect(toSecretText(Buffer.from([0x61, 0xff, 0x62]))).toBeNull();
    expect(toSecretText(Buffer.from([0x61, 0xc3]))).toBeNull();
    expect(toSecretText(Buffer.from('a\u0000b', 'utf8'))).toBeNull();
    expect(toSecretText(Buffer.from('a\u001bb', 'utf8'))).toBeNull();
    expect(toSecretText(Buffer.from('a\u007fb', 'utf8'))).toBeNull();
    expect(toSecretText(Buffer.from('a\u0085b', 'utf8'))).toBeNull();
  });
});
