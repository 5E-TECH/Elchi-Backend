import { Column, Entity, Index } from 'typeorm';
import { BaseEntity, numericTransformer, SalaryEntryKind } from '@app/common';

/**
 * Maosh hisobi daftari (mig 280, ega 2026-12-07): oylik hisoblandi (+),
 * to'landi (−), to'lov qaytarildi (+), superadmin tuzatishi (±).
 * Qatorlar o'zgartirilmaydi va o'chirilmaydi; qoldiq — `user_salaries`.
 */
@Entity({ name: 'salary_entries' })
@Index('IDX_salary_entries_user', ['user_id', 'id'])
export class SalaryEntry extends BaseEntity {
  @Column({ type: 'bigint' })
  user_id!: string;

  @Column({ type: 'varchar', length: 20 })
  kind!: SalaryEntryKind;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    transformer: numericTransformer,
  })
  amount!: number;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    transformer: numericTransformer,
  })
  balance_after!: number;

  @Column({ type: 'varchar', length: 7, nullable: true })
  period!: string | null;

  @Column({ type: 'date', nullable: true })
  period_start!: string | null;

  @Column({ type: 'date', nullable: true })
  period_end!: string | null;

  @Column({ type: 'int', nullable: true })
  worked_days!: number | null;

  @Column({ type: 'int', nullable: true })
  period_days!: number | null;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  rate!: number | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  payment_method!: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  cashbox_type!: string | null;

  @Column({ type: 'bigint', nullable: true })
  branch_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  cashbox_history_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  reverses_entry_id!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  comment!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by!: string | null;

  @Column({ type: 'varchar', length: 255, unique: true })
  dedup_key!: string;
}
