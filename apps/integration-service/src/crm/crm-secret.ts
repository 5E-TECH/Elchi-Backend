import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'crypto';

/**
 * CRM sirlarini shifrlash — `IntegrationServiceService.encryptCredential` /
 * `decryptCredential` bilan AYNI format (`enc:<iv hex>:<shifrmatn hex>`,
 * AES-256-CBC, kalit — `INTEGRATION_CREDENTIAL_SECRET` ning SHA-256'i,
 * rotatsiyada `…_PREVIOUS`). Ikki joyda yozilgani ataylab: asosiy servis
 * 12 ming qatorli va unga yangi bog'liqlik qo'shilmasin; format bitta
 * bo'lgani uchun qiymatlar o'zaro o'qiladi (`crm-secret.spec.ts` qulflaydi).
 */
export class CrmSecretBox {
  private readonly primaryKey: Buffer;
  private readonly previousKey: Buffer | null;

  constructor(
    secret = process.env.INTEGRATION_CREDENTIAL_SECRET ?? '',
    previous = process.env.INTEGRATION_CREDENTIAL_SECRET_PREVIOUS ?? '',
  ) {
    this.primaryKey = createHash('sha256').update(secret).digest();
    this.previousKey = previous
      ? createHash('sha256').update(previous).digest()
      : null;
  }

  encrypt(value: string | null | undefined): string | null {
    if (!value) return null;
    if (value.startsWith('enc:')) return value;
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', this.primaryKey, iv);
    const encrypted = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return `enc:${iv.toString('hex')}:${encrypted.toString('hex')}`;
  }

  /**
   * Ochiq qiymat yoki `null`. ⚠️ Kalit mos kelmasa `null` (asosiy servisdagi
   * kabi shifrmatnni qaytarmaydi): shifrmatn bilan CRM'ga so'rov yuborish
   * yoki maxfiy havolani solishtirish ma'nosiz va xavfli.
   */
  decrypt(value: string | null | undefined): string | null {
    if (!value) return null;
    if (!value.startsWith('enc:')) return value;
    const [, ivHex, encryptedHex] = value.split(':');
    if (!ivHex || !encryptedHex) return null;
    const iv = Buffer.from(ivHex, 'hex');
    const encrypted = Buffer.from(encryptedHex, 'hex');
    for (const key of [this.primaryKey, this.previousKey]) {
      if (!key) continue;
      try {
        const decipher = createDecipheriv('aes-256-cbc', key, iv);
        return Buffer.concat([
          decipher.update(encrypted),
          decipher.final(),
        ]).toString('utf8');
      } catch {
        // keyingi kalit
      }
    }
    return null;
  }
}

/** Tasodifiy maxfiy havola kaliti (URL-xavfsiz, 32 belgi). */
export function generateCrmInboundToken(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * Doimiy vaqtli solishtirish. Uzunlik farqi ham vaqt bo'yicha sizib
 * chiqmasin — ikkalasi SHA-256 dan o'tkaziladi.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}
