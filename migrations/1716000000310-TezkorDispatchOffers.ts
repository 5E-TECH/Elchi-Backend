import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Elchi Tezkor — tanlash, takliflar va biriktirish (BE-03 PR-B; texnik
 * dizayn v0.2 «dispatch-service» 3.2 – 3.6). Faqat QO'SHILADI.
 *
 * `dispatch_schema`:
 *  - `outbox_events` — dispatch outbox'i (1713800000000 DDL'i): T-04 / T-05
 *    / T-03 buyruqlari order-service'ga (`ORDER`, doimiy) va kuryer
 *    push'lari (`GATEWAY` / `realtime.notify`) dispatch tranzaksiyasi
 *    ichida yoziladi.
 *  - `dispatch_job` ga ustunlar:
 *      `pickup_point_id`, `payment_method`, `distance_m`, `delivery_fee` —
 *        buyurtma surati (taklif va daromad surati uchun);
 *      `excluded_courier_ids` — shu ishda qayta taklif qilinmaydigan
 *        kuryerlar (T-05 «Bajara olmayman», shtat kuryeri);
 *      `radius_attempts` — joriy radius bosqichidagi takliflar soni
 *        (3 → 5 → 8 km jadvali);
 *      `assignment_ack_at` — shtat kuryeri «Ko'rdim, boshladim»;
 *      `cash_override` — katta dispetcher naqd limitidan oshirgani (kim,
 *        sabab, summa) — audit;
 *      `cancelled_at`.
 *  - `dispatch_offer`: muddati o'tgan kutilayotgan takliflar uchun indeks.
 *
 * Hamma jadval PR-A'da yaratilgan va bo'sh (PR-A ularni yozmaydi) —
 * `ADD COLUMN` sukut bilan tez. `lock_timeout` 5 s. `IF NOT EXISTS` —
 * qayta yurgizish xatosiz.
 *
 * down(): ustunlar, indeks va `outbox_events` o'chadi (yuborilmagan
 * dispatch hodisalari YO'QOLADI).
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const MONEY = 'numeric(20,2)';

export const DISPATCH_JOB_COLUMNS_310 = [
  'pickup_point_id',
  'payment_method',
  'distance_m',
  'delivery_fee',
  'excluded_courier_ids',
  'radius_attempts',
  'assignment_ack_at',
  'cash_override',
  'cancelled_at',
] as const;

export class TezkorDispatchOffers1716000000310 implements MigrationInterface {
  name = 'TezkorDispatchOffers1716000000310';

  private readonly dispatch: string;

  constructor(dispatchSchema = 'dispatch_schema') {
    if (!SCHEMA_NAME.test(dispatchSchema)) {
      throw new Error(
        `TezkorDispatchOffers: noto'g'ri sxema: ${dispatchSchema}`,
      );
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
      CREATE TABLE IF NOT EXISTS ${this.d('outbox_events')} (
        "id" BIGSERIAL PRIMARY KEY,
        "target" VARCHAR(64) NOT NULL,
        "pattern" VARCHAR(128) NOT NULL,
        "payload" JSONB NOT NULL,
        "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
        "attempts" INTEGER NOT NULL DEFAULT 0,
        "last_error" TEXT,
        "scheduled_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "published_at" TIMESTAMPTZ,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_DISPATCH_OUTBOX_DUE"
         ON ${this.d('outbox_events')} ("status", "scheduled_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_DISPATCH_OUTBOX_TARGET"
         ON ${this.d('outbox_events')} ("target")`,
    );

    const job = this.d('dispatch_job');
    await queryRunner.query(`
      ALTER TABLE ${job}
        ADD COLUMN IF NOT EXISTS "pickup_point_id" bigint,
        ADD COLUMN IF NOT EXISTS "payment_method" varchar(16),
        ADD COLUMN IF NOT EXISTS "distance_m" integer,
        ADD COLUMN IF NOT EXISTS "delivery_fee" ${MONEY},
        ADD COLUMN IF NOT EXISTS "excluded_courier_ids" bigint[] NOT NULL DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS "radius_attempts" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "assignment_ack_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "cash_override" jsonb,
        ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz
    `);
    await queryRunner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
            JOIN pg_namespace n ON n.oid = c.connamespace
           WHERE n.nspname = '${this.dispatch}'
             AND c.conname = 'CHK_dispatch_job_radius_attempts'
        ) THEN
          ALTER TABLE ${job}
            ADD CONSTRAINT "CHK_dispatch_job_radius_attempts"
            CHECK ("radius_attempts" >= 0 AND ("distance_m" IS NULL OR "distance_m" >= 0));
        END IF;
      END $$
    `);
    // J-01: muddati o'tgan kutilayotgan takliflar (ish qulfidan tashqari tekshiruv).
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_dispatch_offer_pending_expires"
         ON ${this.d('dispatch_offer')} ("expires_at") WHERE "status" = 'pending'`,
    );
    await restore();
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const restore = await this.lockTimeout(queryRunner);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "${this.dispatch}"."IDX_dispatch_offer_pending_expires"`,
    );
    const job = this.d('dispatch_job');
    await queryRunner.query(
      `ALTER TABLE IF EXISTS ${job} DROP CONSTRAINT IF EXISTS "CHK_dispatch_job_radius_attempts"`,
    );
    for (const column of [...DISPATCH_JOB_COLUMNS_310].reverse()) {
      await queryRunner.query(
        `ALTER TABLE IF EXISTS ${job} DROP COLUMN IF EXISTS "${column}"`,
      );
    }
    await queryRunner.query(`DROP TABLE IF EXISTS ${this.d('outbox_events')}`);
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
