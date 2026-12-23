import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type FraudSignalKind =
  | 'mock_location'
  | 'impossible_jump'
  | 'recipient_eq_courier_or_market'
  | 'recipient_fail_count'
  | 'market_return_rate'
  | 'courier_no_answer_rate'
  | 'courier_codeless_rate';

/**
 * Elchi Tezkor (BE-03 PR-A) — firibgarlik / GPS signali
 * (`dispatch_schema.fraud_signal`, migratsiya 1716000000309; DP-08, J-30).
 * Ochiq signal (subject, kind, order) bo'yicha bitta (`UQ_fraud_signal_open`,
 * ifoda indeksi — entity'da e'lon qilinmagan): takrorda `occurrences` va
 * `last_detected_at` yangilanadi. Avtomatik jazo YO'Q — dispetcher
 * `unfounded` / `confirmed` qiladi (keyingi PR).
 */
@Entity({ name: 'fraud_signal' })
@Index('IDX_fraud_signal_status_detected', ['status', 'detected_at'])
export class FraudSignal {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar', length: 20 })
  subject_type!: 'courier' | 'market' | 'recipient_phone';

  @Column({ type: 'varchar', length: 64 })
  subject_id!: string;

  @Column({ type: 'bigint', nullable: true })
  order_id!: string | null;

  @Column({ type: 'varchar', length: 40 })
  kind!: FraudSignalKind;

  @Column({ type: 'varchar', length: 16, default: 'open' })
  status!: 'open' | 'unfounded' | 'confirmed';

  @Column({ type: 'varchar', length: 16, default: 'none' })
  action!: 'none' | 'hold_payment' | 'block';

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  details!: Record<string, unknown>;

  @Column({ type: 'integer', default: 1 })
  occurrences!: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  detected_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  last_detected_at!: Date;

  @Column({ type: 'bigint', nullable: true })
  reviewed_by!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  reviewed_at!: Date | null;

  @Column({ type: 'text', nullable: true })
  review_note!: string | null;
}
