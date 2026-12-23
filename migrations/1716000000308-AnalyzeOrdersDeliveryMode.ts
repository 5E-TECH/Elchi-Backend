import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor (BE-02 PR-B) — `orders.delivery_mode` statistikasi.
 *
 * 1716000000306 ustunni `ADD COLUMN … NOT NULL DEFAULT 'hub'` bilan qo'shdi
 * (metadata-only, qatorlar qayta yozilmaydi). Bunday ustun uchun keyingi
 * ANALYZE'gacha `pg_statistic` qatori YO'Q — planner `delivery_mode = 'hub'`
 * ni ~0,5% tanlanuvchanlik deb baholaydi, haqiqatda esa 100%. PR-B hub
 * so'rovlariga (`GET /orders`, analitika, courier-hold cron, bekor
 * digest'i) shu shartni qo'shadi — statistikasiz planner hash join o'rniga
 * nested loop tanlab, so'rovlarni bir necha barobar sekinlashtiradi
 * (lokal: 300k buyurtma — 134 ms → 703 ms; ANALYZE'dan keyin tiklanadi).
 * Autoanalyze `orders` ning ~10% i o'zgarguncha ishlamaydi (soatlar–kunlar).
 *
 * Shuning uchun deploy'da migratsiyadan keyin servislar shart bilan
 * so'rov yuborishidan OLDIN faqat shu ustun tahlil qilinadi. Bitta ustunli
 * ANALYZE namuna (300 × default_statistics_target qator) o'qiydi — jadval
 * hajmidan qat'i nazar arzon, tranzaksiya ichida ruxsat etilgan, yozuvlarni
 * bloklamaydi (SHARE UPDATE EXCLUSIVE). Jadval bo'lmasa (bo'sh muhit) —
 * o'tkaziladi.
 *
 * Sxema o'zgarmaydi; down() — hech narsa (statistika zararsiz).
 */
const ORDERS = '"order_schema"."orders"';

export class AnalyzeOrdersDeliveryMode1716000000308 implements MigrationInterface {
  name = 'AnalyzeOrdersDeliveryMode1716000000308';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const [{ t }] = (await queryRunner.query(`SELECT to_regclass($1) AS t`, [
      ORDERS,
    ])) as Array<{ t: string | null }>;
    if (!t) return;
    await queryRunner.query(`ANALYZE ${ORDERS} ("delivery_mode")`);
  }

  public async down(): Promise<void> {
    // Statistika sxema emas — qaytariladigan narsa yo'q.
  }
}
