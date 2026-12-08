import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'crypto';
import { TextDecoder } from 'util';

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
   *
   * ⚠️ `final()` xato bermagani kalit TO'G'RI degani EMAS. AES-CBC
   * autentifikatsiyasiz: begona kalit bilan ham ~1/256 hollarda PKCS#7
   * to'ldirishi to'g'ri chiqadi va tasodifiy baytlar «ochiladi». Avval shu
   * baytlar qaytarilardi — rotatsiyada asosiy kalit eski yozuvni «ochib»,
   * oldingi kalitga navbat bermasdi va CRM tokeni jimgina buzuq bo'lardi.
   * Endi natija `toSecretText` dan o'tmasa, keyingi kalit sinaladi.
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
      let bytes: Buffer;
      try {
        const decipher = createDecipheriv('aes-256-cbc', key, iv);
        bytes = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      } catch {
        continue; // to'ldirish buzuq — kalit begona
      }
      const text = toSecretText(bytes);
      if (text !== null) return text;
      // to'ldirish tasodifan to'g'ri chiqdi, matn esa axlat — keyingi kalit
    }
    return null;
  }
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Ochilgan baytlar haqiqiy sir matnimi — bo'lsa matn, bo'lmasa `null`.
 * Asosiy servisning `decryptCredential` i ham shuni ishlatadi (hamkor
 * webhook sekreti, integratsiya `api_key`/`password` — ular ham bir qatorli).
 *
 * `encrypt` ga faqat JS satri kiradi, demak to'g'ri kalit bilan ochilgan
 * baytlar HAR DOIM to'g'ri UTF-8 va bo'sh emas. CRM sirlari (token, webhook
 * havolasi, maxfiy kalit) bir qatorli va `trim` qilingan — boshqaruv
 * belgisi (C0/C1, `\t\n\r` dan tashqari) bo'lmaydi. Begona kalitning
 * tasodifiy baytlari to'ldirishdan HAM, shu tekshiruvdan HAM o'tishi amalda
 * imkonsiz (o'lchandi: tasodifiy bayt ~0,45 ehtimol bilan o'tadi): eng
 * qisqa (1 blok, ≤ 15 bayt) qiymatda ~1/256 × 10⁻⁵ ≈ 3·10⁻⁸, real CRM
 * sirlarida (≥ 32 belgi) 10⁻¹⁸ dan kichik.
 */
export function toSecretText(bytes: Buffer): string | null {
  if (bytes.length === 0) return null;
  let text: string;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch {
    return null;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const c0 = c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d;
    if (c0 || (c >= 0x7f && c <= 0x9f)) return null;
  }
  return text;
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
