import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Elchi Tezkor (BE-03 PR-C) — dispatch ish vaqti holati
 * (`dispatch_schema.dispatch_runtime`, migratsiya 1716000000311): kalit →
 * jsonb. Kalitlar:
 *  - `heartbeat:j01|j02|j06|j07|j08` — fon ishi oxirgi marta yurgan payt
 *    (`{ at, ms, processed }`; J-35 sog'liq tekshiruvi o'qiydi);
 *  - `manual_mode` — qo'lda rejim ijarasi (DP-09) `{ until, reason, since }`;
 *  - `day_end:<YYYY-MM-DD>` — J-08 kun oxiri hisoboti (E-18).
 */
@Entity({ name: 'dispatch_runtime' })
export class DispatchRuntime {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  key!: string;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  value!: Record<string, unknown>;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
