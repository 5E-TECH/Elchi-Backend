import type {
  CrmDeal,
  CrmField,
  CrmPipeline,
  CrmProvider,
} from './crm.types';

/**
 * CRM ADAPTERI — provayderga xos hamma narsa shu interfeys ortida.
 *
 * Xaritalash, dublikat to'sig'i, buyurtma yaratish va natija qaytarish
 * qoidalari `CrmService` da (provayderdan mustaqil). Yangi CRM qo'shish yoki
 * mavjudining API tafsilotini o'zgartirish — faqat adapter fayli.
 */
export interface CrmAdapter {
  readonly provider: CrmProvider;

  /** Ulanishni sinash: hisob nomi (amoCRM akkaunti / Bitrix24 portali). */
  getAccount(): Promise<{ name: string }>;

  /** Voronkalar (Bitrix24'da yo'nalishlar) va ularning bosqichlari. */
  listPipelines(): Promise<CrmPipeline[]>;

  /** Bitim va kontakt maydonlari (+ `products`). */
  listFields(): Promise<CrmField[]>;

  /** Bitimni kontakt va mahsulotlari bilan o'qiydi. Yo'q bo'lsa — 404 xato. */
  getDeal(dealId: string): Promise<CrmDeal>;

  /** Shu bosqichdagi eng oxirgi (yangilangan) bitim id'si yoki `null`. */
  findLatestDealId(
    pipelineId: string | null,
    stageId: string,
  ): Promise<string | null>;

  /** Bitimni bosqichga o'tkazadi. */
  moveDeal(
    dealId: string,
    stageId: string,
    pipelineId: string | null,
  ): Promise<void>;

  /** Bitimga izoh (amoCRM — note, Bitrix24 — timeline comment). */
  addNote(dealId: string, text: string): Promise<void>;

  /**
   * Webhookni CRM'da o'rnatish. `false` — provayder buni API orqali qilishga
   * ruxsat bermaydi (Bitrix24: chiquvchi webhook faqat UI'da qo'lda).
   */
  installWebhook(destination: string): Promise<boolean>;
  uninstallWebhook(destination: string): Promise<boolean>;
}

/** Adapter yaratish uchun ochiq (deshifrlangan) ma'lumot. */
export interface CrmAdapterCredentials {
  provider: CrmProvider;
  base_url: string;
  /** amoCRM uzoq muddatli kalit. */
  token?: string | null;
  /** Bitrix24 kiruvchi webhook havolasi. */
  webhook_url?: string | null;
}

/** Qatorning bir qismi sifatida o'qiladigan qiymatni matnga keltiradi. */
export function crmText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const t = value.trim();
    return t ? t : null;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

/** `{a:{0:x,1:y}}` (form) va `[x,y]` (JSON) — ikkalasi ham ro'yxat. */
export function crmList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}
