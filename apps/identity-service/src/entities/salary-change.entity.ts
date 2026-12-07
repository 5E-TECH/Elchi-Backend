import { Column, Entity, Index } from 'typeorm';
import { BaseEntity, numericTransformer, SalaryPayer } from '@app/common';

/**
 * Maosh shartlari o'zgarishi tarixi (migratsiya 279; ega 2026-12-07 —
 * «barcha xodimlar, adminlar ham, maosh o'zgarishi tarixi saqlansin»).
 *
 *  • `initial` — xodim maosh bilan yaratildi (yoki migratsiyadagi joriy
 *    maosh), `effective_from` = ishga kirgan sana;
 *  • `change` — superadmin maosh / to'lov kuni / to'lovchi / ishga kirgan
 *    sanani o'zgartirdi, `effective_from` = o'zgartirilgan kun (Toshkent).
 *
 * Oylik hisobi davr o'rtasidagi o'zgarishni shu jadvaldan oladi
 * (`identity.salary.recipients` → `salary_segments`). Qatorlar o'chirilmaydi.
 */
@Entity({ name: 'salary_changes', schema: 'identity_schema' })
@Index('IDX_salary_changes_user', ['user_id', 'effective_from', 'id'])
export class SalaryChange extends BaseEntity {
  @Column({ type: 'bigint' })
  user_id!: string;

  @Column({ type: 'varchar', length: 20 })
  kind!: 'initial' | 'change';

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  old_salary!: number | null;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  new_salary!: number | null;

  @Column({ type: 'int', nullable: true })
  old_payment_day!: number | null;

  @Column({ type: 'int', nullable: true })
  new_payment_day!: number | null;

  @Column({
    type: 'enum',
    enum: SalaryPayer,
    enumName: 'admins_salary_payer_enum',
    nullable: true,
  })
  old_payer!: SalaryPayer | null;

  @Column({
    type: 'enum',
    enum: SalaryPayer,
    enumName: 'admins_salary_payer_enum',
    nullable: true,
  })
  new_payer!: SalaryPayer | null;

  @Column({ type: 'date', nullable: true })
  old_hired_at!: string | null;

  @Column({ type: 'date', nullable: true })
  new_hired_at!: string | null;

  @Column({ type: 'date' })
  effective_from!: string;

  @Column({ type: 'bigint', nullable: true })
  changed_by!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason!: string | null;
}
