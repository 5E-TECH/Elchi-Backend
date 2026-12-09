/**
 * HAMKOR POSILKASI SKANERGACHA YASHIRIN (ega 2026-12-09, Rizo qopi) —
 * `orders.intake_hidden` (order.entity izohi, migratsiya 1716000000290).
 *
 * Xodim/market ko'radigan HAR ro'yxat, son, qidiruv, eksport, dashboard va
 * hisobot so'rovi shu shartni qo'shadi. Bitta joyda — shart yozilishi
 * ajralib ketmasin.
 *
 * ⚠️ QO'SHILMAYDIGAN joylar (yashirin posilka TOPILISHI shart): skan yo'llari
 * (`receive-by-scan`, `/scan/:token`, QR lookup, qop a'zolari), Partner API
 * o'qishlari (hamkor shipment GET, solishtiruv), hamkor bekor qilishi,
 * `findActivePartnerOrderId`, webhook/outbox va idempotentlik takrorlari,
 * hudud/filial o'chirish himoyalari (`countGeoUsage`, `branchCanDelete`).
 */
export function intakeVisibleSql(alias: string): string {
  return `${alias}.intake_hidden = false`;
}

/**
 * Qabul (NEW → RECEIVED) shartli UPDATE'idagi `createdAt` qiymati: faqat
 * SHU PAYTDA yashirin bo'lgan qator skan vaqtini oladi (ega: ro'yxat va
 * hisobotdagi sana — skan kuni, o'tgan kunlar hisoboti keyin o'zgarmaydi),
 * oddiy buyurtma o'z sanasini saqlaydi.
 *
 * Postgres `SET` ifodalarini ESKI qator qiymatlari bilan hisoblaydi — ya'ni
 * shu UPDATE `intake_hidden = false` ni ham yozsa-da, `CASE` eski `true` ni
 * ko'radi. `now()` — tranzaksiya boshlangan vaqt (qabul vaqti).
 */
export const INTAKE_RECEIVED_CREATED_AT_SQL =
  'CASE WHEN "intake_hidden" THEN now() ELSE "createdAt" END';
