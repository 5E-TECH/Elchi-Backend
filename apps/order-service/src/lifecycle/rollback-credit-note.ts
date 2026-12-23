/**
 * Ega 2026-12-18 (qaytarish/topshirish 3-bosqich): «kassa tarixida aniq
 * kredit qatorlari».
 *
 * Pul allaqachon yuqoriga o'tgan buyurtma qaytarilsa, kassa oyoqlari teskari
 * yoziladi (`[ROLLBACK]` CORRECTION), qarshisiga esa DAFTAR qoldig'iga kredit
 * yoziladi (`order_settlement_carry`): kuryer topshirgan, filial HQ'ga
 * to'lagan, market oldindan olgan summa — naqd ko'chmaydi, keyingi
 * topshirish / to'lovdan ayriladi. Kredit kassa tarixida qator emas, shuning
 * uchun foydalanuvchi faqat «−120 000» ni ko'rardi va nima bo'lganini
 * tushunmasdi.
 *
 * Yangi pul qatori QO'SHILMAYDI (balans o'zgarmaydi, ega 2026-12-18 «Izohga
 * yozilsin»): o'sha tomonning «Tuzatish» qatori izohiga buyurtma raqami,
 * sabab va kredit matni yoziladi. Kim bosgani — qatorning `created_by` i
 * (kassa tarixida qator ostida ism bilan chiqadi).
 */
import { formatOrderNumber } from '@app/common';

export type RollbackCreditParty = 'courier' | 'branch' | 'market';

/**
 * «Tuzatish» qatori izohi: `[ROLLBACK] EL-100641 · Sabab: … · <buyurtma izohi>`.
 * `[ROLLBACK]` boshi O'ZGARMAYDI (finance `rollbackKindOf` va FE belgisi
 * `startsWith`/`includes` bilan taniydi). Kassa tarixida «Tuzatish» qatori
 * buyurtmaga bog'lanmaydi (`correction` — buyurtma manbasi emas), shuning
 * uchun raqam izohda.
 */
export function rollbackHistoryComment(input: {
  orderId: unknown;
  reasonText?: string | null;
  orderComment?: string | null;
}): string {
  const parts = [
    formatOrderNumber(input.orderId),
    input.reasonText?.trim() ? `Sabab: ${input.reasonText.trim()}` : '',
    input.orderComment?.trim() ?? '',
  ].filter(Boolean);
  return `[ROLLBACK] ${parts.join(' · ')}`.trim();
}

const money = (value: number) =>
  `${Math.round(Math.abs(value))
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;

/**
 * Qaytarish javobi xabaridagi summa: izohdagi bilan bir xil ajratilgan
 * («100 000 so'm»), lekin manfiy kredit ishorasi saqlanadi — bu matnda
 * «Qarz» so'zi yo'q.
 */
export const signedRollbackMoney = (value: number) =>
  `${Math.round(value) < 0 ? '-' : ''}${money(value)}`;

/** Kredit matni; summa 0 yoki noto'g'ri — `''` (izoh o'zgarmaydi). */
export function rollbackCreditNote(
  party: RollbackCreditParty,
  amount: number,
): string {
  const value = Number(amount);
  if (!Number.isFinite(value) || Math.round(Math.abs(value)) === 0) return '';
  switch (party) {
    case 'courier':
      return value > 0
        ? `Kredit ${money(value)}: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi`
        : `Qarz ${money(value)}: keyingi topshirishga qo'shiladi`;
    case 'branch':
      return value > 0
        ? `Kredit ${money(value)}: filial bu buyurtma bo'yicha to'lagan — keyingi to'lovdan ayriladi`
        : `Qarz ${money(value)}: keyingi to'lovga qo'shiladi`;
    case 'market':
      return value > 0
        ? `${money(value)} bu buyurtma uchun oldin olingan — keyingi to'lovdan ushlab qolinadi`
        : `${money(value)} keyingi to'lovga qo'shiladi`;
  }
}

/** `[ROLLBACK] …` izohi + kredit matni (` · ` bilan); matn bo'sh — izoh o'zi. */
export function withRollbackCreditNote(
  comment: string,
  party: RollbackCreditParty,
  amount: number,
): string {
  const note = rollbackCreditNote(party, amount);
  return note ? `${comment} · ${note}` : comment;
}

/**
 * Ega 2026-12-23 — ishlatilgan kechiktirilgan qo'shimcha xarajat krediti
 * teskari yozilganda qarz matni (`deferred-chain-rollback.ts`). Sabab bilan,
 * chunki bu qarz buyurtma pulidan emas, oldingi topshirishdagi E krediti
 * bilan bog'liq. Summa 0 yoki noto'g'ri — `''`.
 */
export function deferredExtraCostDebitNote(
  party: 'courier' | 'branch',
  amount: number,
): string {
  const value = Number(amount);
  if (!Number.isFinite(value) || Math.round(Math.abs(value)) === 0) return '';
  return party === 'courier'
    ? `Qarz ${money(value)}: qo'shimcha xarajat krediti oldingi topshirishda ishlatilgan — keyingi topshirishga qo'shiladi`
    : `Qarz ${money(value)}: qo'shimcha xarajat krediti bosh ofisga topshirishda ishlatilgan — keyingi to'lovga qo'shiladi`;
}

/** `[ROLLBACK] …` izohi + qo'shimcha xarajat qarzi matni. */
export function withDeferredExtraCostDebitNote(
  comment: string,
  party: 'courier' | 'branch',
  amount: number,
): string {
  const note = deferredExtraCostDebitNote(party, amount);
  return note ? `${comment} · ${note}` : comment;
}
