import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * (Bot kassir yordamchisi, ega 2026-12-16) «Superadmin uchun bu narsa default
 * yoqiq bo'lishi kerak»: hozirgi barcha superadminlarga
 * `identity_schema.admins.bot_cashier_enabled = true`. Yangi superadmin
 * (identity seed'i — boshqa yaratish yo'li yo'q, rol katalogida
 * `create_endpoint: null`, `changeable: false`) ham yoqiq bilan yaratiladi.
 * Superadmin uni «Xodimlar → Ruxsatlar» da o'chira oladi; adminlar uchun
 * sukut o'zgarmaydi (o'chiq, superadmin yoqadi).
 *
 * Faqat `false` qatorlar yangilanadi — qayta yurgizish xatosiz va hech
 * narsani o'zgartirmaydi.
 */
export class SuperadminBotCashierDefault1716000000295 implements MigrationInterface {
  name = 'SuperadminBotCashierDefault1716000000295';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "identity_schema"."admins"
         SET "bot_cashier_enabled" = true
       WHERE "role" = 'superadmin'
         AND "bot_cashier_enabled" = false
    `);
  }

  public async down(): Promise<void> {
    // Ma'lumot migratsiyasi: qaysi superadmin oldin qo'lda yoqilgani
    // saqlanmagan — orqaga qaytarish ataylab yo'q (kerak bo'lsa UI'dan o'chiriladi).
  }
}
