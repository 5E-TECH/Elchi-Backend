import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type CourierBreakKind = 'manual' | 'auto_unanswered' | 'dispatcher';
export type CourierBreakEndReason =
  'courier' | 'auto_timeout' | 'shift_end' | 'dispatcher';

/**
 * Elchi Tezkor (BE-03 PR-A) — smena tanaffusi
 * (`dispatch_schema.courier_shift_break`, migratsiya 1716000000309). Ochiq
 * tanaffus smenaga bitta (`UQ_courier_shift_break_open`). Kunlik limit
 * `kind = 'manual'` qatorlari bo'yicha (Toshkent kuni) hisoblanadi;
 * `planned_end_at` o'tganda avtomatik tugatish — J-07 (keyingi PR).
 */
@Entity({ name: 'courier_shift_break' })
@Index('UQ_courier_shift_break_open', ['shift_id'], {
  unique: true,
  where: '"ended_at" IS NULL',
})
@Index('IDX_courier_shift_break_courier_started', ['courier_id', 'started_at'])
@Index('IDX_courier_shift_break_due', ['planned_end_at'], {
  where: '"ended_at" IS NULL',
})
export class CourierShiftBreak {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  shift_id!: string;

  @Column({ type: 'bigint' })
  courier_id!: string;

  @Column({ type: 'varchar', length: 16, default: 'manual' })
  kind!: CourierBreakKind;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  started_at!: Date;

  @Column({ type: 'timestamptz' })
  planned_end_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  ended_at!: Date | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  end_reason!: CourierBreakEndReason | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;
}
