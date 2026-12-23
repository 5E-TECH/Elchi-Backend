import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { money } from './columns';

export type CourierShiftEndReason =
  'courier' | 'gps_lost' | 'dispatcher' | 'auto_day_end' | 'blocked';

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer smenasi (`dispatch_schema.courier_shift`,
 * migratsiya 1716000000309). Ochiq smena kuryerga bitta
 * (`UQ_courier_shift_open`). `preflight` — smena ochilgandagi tekshiruvlar
 * nusxasi (K-14). `online_seconds` / `break_seconds` — yopilganda hisoblanadi
 * (kafolat hisobi, MO-08).
 */
@Entity({ name: 'courier_shift' })
@Index('UQ_courier_shift_open', ['courier_id'], {
  unique: true,
  where: '"ended_at" IS NULL',
})
@Index('IDX_courier_shift_courier_started', ['courier_id', 'started_at'])
@Index('IDX_courier_shift_started', ['started_at'])
export class CourierShift {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  courier_id!: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  started_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  ended_at!: Date | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  end_reason!: CourierShiftEndReason | null;

  @Column({ type: 'bigint', nullable: true })
  ended_by!: string | null;

  @Column({ type: 'varchar', length: 128 })
  device_id!: string;

  @Column({ type: 'varchar', length: 32, nullable: true })
  app_version!: string | null;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  preflight!: Record<string, unknown>;

  @Column({ ...money, default: 0 })
  cash_at_start!: number;

  @Column({ ...money, nullable: true })
  cash_at_end!: number | null;

  @Column({ type: 'integer', default: 0 })
  online_seconds!: number;

  @Column({ type: 'integer', default: 0 })
  break_seconds!: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
