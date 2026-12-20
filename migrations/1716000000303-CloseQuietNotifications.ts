import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * O'qilmaganlar sonini tozalash (ega, 2026-12-20: «har bir buyurtma bo'yicha
 * boradi va u boshqa bildirishnomalar muhimligini yashirib qo'yayapti»).
 *
 * Quyidagi turlar endi o'qilmagan qator OCHMAYDI (katalog `inbox`: quiet /
 * none) yoki umuman yuborilmaydi (3 kunlik eslatma, 7 kunlik eskalatsiya).
 * Ularning eski o'qilmagan qatorlari o'qilgan deb belgilanadi — aks holda
 * qo'ng'iroqchada yuzlab eski son turib, yangi muhim xabar ko'rinmas edi.
 *
 * Hech narsa O'CHIRILMAYDI: qatorlar `/inbox` tarixida qoladi. Sxema
 * o'zgarmaydi. Faqat `is_read = false` qatorlar, id bo'yicha 5000 tadan:
 * bitta so'rov uzoq ishlab `statement_timeout` ga tushmaydi. `SKIP LOCKED` —
 * shu onda o'zgarayotgan qator kutilmaydi (foydalanuvchi uni o'zi o'qiyapti
 * yoki unga yangi holat yozilyapti). O'qish va yangi qator yozish to'xtamaydi.
 * Partiyalar qulfni ERTA BO'SHATMAYDI: prod'da `db-prepare` hamma kutayotgan
 * migratsiyani bitta tranzaksiyada yurgizadi. Shu paytda faqat aynan shu eski
 * qatorlarni o'zgartirish (o'qildi / o'chirish) tugashini kutadi (o'lchov:
 * 310 ming qator — 17 soniya).
 *
 * Ro'yxat ATAYLAB shu yerda takrorlangan (katalogdan import qilinmaydi):
 * migratsiya keyingi katalog o'zgarishiga qarab boshqacha ishlamasin.
 */
export const CLOSED_NOTIFICATION_TYPES: readonly string[] = [
  'order.cancel_return_escalated',
  'order.cancel_return_reminder',
  'order.cancelled',
  'order.created',
  'order.accepted',
  'order.on_way',
  'order.sold',
  'order.returned',
  'order.not_accepted',
  'order.assigned_to_courier',
];

const TABLE = '"notification_schema"."notifications"';
const BATCH = 5000;

export class CloseQuietNotifications1716000000303 implements MigrationInterface {
  name = 'CloseQuietNotifications1716000000303';

  constructor(private readonly batch: number = BATCH) {}

  public async up(queryRunner: QueryRunner): Promise<void> {
    const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
      TABLE,
    ])) as Array<{ t: string | null }>;
    if (!t) return;

    let after = '0';
    for (;;) {
      const [page] = (await queryRunner.query(
        `WITH due AS (
           SELECT "id"
             FROM ${TABLE}
            WHERE "is_read" = false
              AND "type" = ANY($1::text[])
              AND "id" > $2::bigint
            ORDER BY "id"
            LIMIT $3
            FOR UPDATE SKIP LOCKED
         ), closed AS (
           UPDATE ${TABLE} AS n
              SET "is_read" = true, "read_at" = now()
             FROM due
            WHERE n."id" = due."id"
           RETURNING n."id"
         )
         SELECT COUNT(*)::int AS count, MAX("id")::text AS last FROM closed`,
        [[...CLOSED_NOTIFICATION_TYPES], after, this.batch],
      )) as Array<{ count: number; last: string | null }>;
      if (!page?.last || page.count < this.batch) return;
      after = page.last;
    }
  }

  /** Qaysi qator o'zi o'qilmagan edi — saqlanmaydi, qaytarilmaydi. */
  public async down(): Promise<void> {}
}
