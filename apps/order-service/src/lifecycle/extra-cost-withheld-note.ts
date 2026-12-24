/**
 * Sotuv yoki bekor qilishda qo'shimcha xarajat (E) darhol ushlansa,
 * `generateSaleComment` buyurtma izohiga (`order.comment`) avtomatik qator
 * qo'shadi: «!!! Bu buyurtmadan qo'shimcha N miqdorda pul ushlab qolingan».
 *
 * Staging 2026-12-23 (EL-101460): buyurtma qaytarilgach (rollback) E kassaga
 * qaytadi va `extra_cost` 0 bo'ladi, lekin bu qator izohda qolardi. Keyingi
 * sotuvda u yangi sotuv qatori izohida ham chiqardi — pul ushlanmagan bo'lsa
 * ham. Endi rollback faqat shu avtomatik qatorni olib tashlaydi; foydalanuvchi
 * yozgan izoh qoladi.
 *
 * Matn va uni taniydigan naqsh bitta faylda: biri o'zgarsa, ikkinchisi ham.
 */
const PREFIX = "!!! Bu buyurtmadan qo'shimcha ";
const SUFFIX = ' miqdorda pul ushlab qolingan';

export const extraCostWithheldNote = (amount: number) =>
  `${PREFIX}${amount}${SUFFIX}`;

const POST_PREFIX = "!!! Qo'shimcha xarajat ";
const POST_SUFFIX = ' — pochta qopladi';

/** Xarajatni Pochta qoplagan (`extra_cost_paid_by_post`) — marketdan ushlanmagan. */
export const postExtraCostNote = (amount: number) =>
  `${POST_PREFIX}${amount}${POST_SUFFIX}`;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WITHHELD_NOTE_LINE = new RegExp(
  `^(?:${escape(PREFIX)}[0-9][0-9.,]*${escape(SUFFIX)}` +
    `|${escape(POST_PREFIX)}[0-9][0-9.,]*${escape(POST_SUFFIX)})$`,
);

/**
 * Izohdan avtomatik «ushlab qolingan» qatorlarini olib tashlaydi (bir necha
 * sotuv/bekordan qolgan bo'lsa — hammasini). Boshqa qatorlar o'z tartibida va
 * o'z ko'rinishida qoladi. Hech narsa olinmasa — o'sha qiymat qaytadi
 * (chaqiruvchi o'zgarish bor-yo'qligini `!==` bilan biladi); hamma narsa
 * olinsa — `null` (sotuvdagi `finalComment || null` bilan bir xil).
 */
export function stripExtraCostWithheldNote(
  comment: string | null | undefined,
): string | null | undefined {
  if (!comment) return comment;
  const lines = comment.split('\n');
  const kept = lines.filter((line) => !WITHHELD_NOTE_LINE.test(line.trim()));
  if (kept.length === lines.length) return comment;
  const result = kept.join('\n').trim();
  return result || null;
}
