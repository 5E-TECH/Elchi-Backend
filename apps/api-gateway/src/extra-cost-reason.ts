import { BadRequestException } from '@nestjs/common';

/** Sababning eng kam uzunligi — bo'sh joylarsiz belgilar. */
export const EXTRA_COST_REASON_MIN_LENGTH = 3;

export const EXTRA_COST_REASON_REQUIRED_MESSAGE =
  "Qo'shimcha xarajat sababini «Izoh» maydoniga yozing — market uni ko'radi";

/**
 * (ega 2026-12-17) Kuryer / menejer qo'shimcha xarajat yozsa sababi
 * (`comment`) MAJBURIY — market uni xabarda va «Qo'shimcha xarajatli
 * buyurtmalar» sahifasida ko'radi (tasdiq bilan ham, tasdiqsiz ham).
 * Prod tahlili: rad etishlarning ko'pi «nega yozilgani ko'rsatilmagan» edi.
 *
 * Gateway'da — amaldan (isbot yuklash, «Yo'lda» → avtomatik qabul) OLDIN.
 * Odam xarajatni faqat shu uchta yo'l orqali yozadi: carrier API va bot
 * `extraCost` yubormaydi; market tasdig'ini qayta ijro order-service ichida
 * (eski so'rov sababsiz bo'lishi mumkin) — bu yerdan o'tmaydi.
 * `multipart/form-data` da `extraCost` satr bo'lib keladi.
 */
export function assertExtraCostReason(dto: {
  extraCost?: unknown;
  comment?: unknown;
}): void {
  const extraCost = Math.trunc(Number(dto?.extraCost ?? 0)) || 0;
  if (!(extraCost > 0)) return;
  const reason =
    typeof dto?.comment === 'string' ? dto.comment.replace(/\s+/g, '') : '';
  if (reason.length < EXTRA_COST_REASON_MIN_LENGTH) {
    throw new BadRequestException(EXTRA_COST_REASON_REQUIRED_MESSAGE);
  }
}
