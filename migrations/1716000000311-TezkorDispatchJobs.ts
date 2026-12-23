import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor — dispatch fon ishlari va qo'lda rejim (BE-03 PR-C; texnik
 * dizayn v0.2 «Fon ishlari» J-02 / J-06 / J-07 / J-08 / J-35, DP-09).
 * Faqat QO'SHILADI.
 *
 * `dispatch_schema`:
 *  - `dispatch_runtime` — kalit → jsonb: fon ishlarining yurak urishi
 *    (`heartbeat:j01` …), qo'lda rejim ijarasi (`manual_mode`), J-08 kun
 *    oxiri hisoboti (`day_end:<sana>`). Bir necha qator — PII yo'q.
 *  - `dispatch_job.ack_escalated_at` — J-06: shtat kuryeri «Ko'rdim,
 *    boshladim» ni bosmadi, dispetcherga bir marta yuborildi; qisman indeks
 *    (`assigned`, tasdiqlanmagan, hali yuborilmagan — `assignment_ack_due_at`).
 *  - `courier_state` — J-02 «aloqa yo'q» (E-05) ogohlantirishi:
 *    `gps_alert_stage` (0 — yo'q, 1 — E-05, 2 — katta dispetcherga /
 *    buyurtma qaytarildi), `gps_alert_at`, `gps_alert_escalated_at`,
 *    `gps_alert_acked_at`, `gps_alert_acked_by` (dispetcher «ko'rdim»).
 *    CHECK: bosqich 0..2, bosqich > 0 da `gps_alert_at` bor.
 *
 * Jadvallar PR-A/PR-B'da yaratilgan, kichik (kuryer soni / faol ishlar) —
 * `ADD COLUMN` sukut bilan tez. `lock_timeout` 5 s. `IF NOT EXISTS` — qayta
 * yurgizish xatosiz.
 *
 * down(): ustunlar, indekslar va `dispatch_runtime` o'chadi (yurak urishi
 * va qo'lda rejim ijarasi yo'qoladi — dispatch o'zi qayta yozadi).
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export const COURIER_STATE_COLUMNS_311 = [
  'gps_alert_stage',
  'gps_alert_at',
  'gps_alert_escalated_at',
  'gps_alert_acked_at',
  'gps_alert_acked_by',
] as const;

export class TezkorDispatchJobs1716000000311 implements MigrationInterface {
  name = 'TezkorDispatchJobs1716000000311';

  private readonly dispatch: string;

  constructor(dispatchSchema = 'dispatch_schema') {
    if (!SCHEMA_NAME.test(dispatchSchema)) {
      throw new Error(`TezkorDispatchJobs: noto'g'ri sxema: ${dispatchSchema}`);
    }
    this.dispatch = dispatchSchema;
  }

  private d(table: string): string {
    return `"${this.dispatch}"."${table}"`;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS "${this.dispatch}"`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ${this.d('dispatch_runtime')} (
        "key" varchar(64) PRIMARY KEY,
        "value" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    const job = this.d('dispatch_job');
    await queryRunner.query(
      `ALTER TABLE ${job} ADD COLUMN IF NOT EXISTS "ack_escalated_at" timestamptz`,
    );
    // J-06: muddati o'tgan tasdiqlanmagan shtat biriktirishlari.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_dispatch_job_ack_due"
         ON ${job} ("assignment_ack_due_at")
         WHERE "status" = 'assigned' AND "assignment_ack_at" IS NULL
           AND "ack_escalated_at" IS NULL AND "assignment_ack_due_at" IS NOT NULL`,
    );

    const state = this.d('courier_state');
    await queryRunner.query(`
      ALTER TABLE ${state}
        ADD COLUMN IF NOT EXISTS "gps_alert_stage" smallint NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "gps_alert_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "gps_alert_escalated_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "gps_alert_acked_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "gps_alert_acked_by" bigint
    `);
    await queryRunner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
            JOIN pg_namespace n ON n.oid = c.connamespace
           WHERE n.nspname = '${this.dispatch}'
             AND c.conname = 'CHK_courier_state_gps_alert'
        ) THEN
          ALTER TABLE ${state}
            ADD CONSTRAINT "CHK_courier_state_gps_alert"
            CHECK ("gps_alert_stage" BETWEEN 0 AND 2
                   AND ("gps_alert_stage" = 0 OR "gps_alert_at" IS NOT NULL));
        END IF;
      END $$
    `);
    // Panel ro'yxati (`GET /tezkor/dispatch/gps-alerts`) va J-02 tiklanish tekshiruvi.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_courier_state_gps_alert"
         ON ${state} ("gps_alert_at") WHERE "gps_alert_stage" > 0`,
    );
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    const state = this.d('courier_state');
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.dispatch}"."IDX_courier_state_gps_alert"`,
    );
    await queryRunner.query(
      `ALTER TABLE IF EXISTS ${state} DROP CONSTRAINT IF EXISTS "CHK_courier_state_gps_alert"`,
    );
    for (const column of [...COURIER_STATE_COLUMNS_311].reverse()) {
      await queryRunner.query(
        `ALTER TABLE IF EXISTS ${state} DROP COLUMN IF EXISTS "${column}"`,
      );
    }
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.dispatch}"."IDX_dispatch_job_ack_due"`,
    );
    await queryRunner.query(
      `ALTER TABLE IF EXISTS ${this.d('dispatch_job')} DROP COLUMN IF EXISTS "ack_escalated_at"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS ${this.d('dispatch_runtime')}`,
    );
    await restore();
  }

  private async lockTimeout(
    queryRunner: QueryRunner,
  ): Promise<() => Promise<void>> {
    const [{ previous }] = (await queryRunner.query(
      `SELECT current_setting('lock_timeout') AS previous`,
    )) as Array<{ previous: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '5s', true)`);
    return async () => {
      await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [
        previous,
      ]);
    };
  }
}
