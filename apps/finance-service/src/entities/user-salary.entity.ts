import { Column, Entity, Index } from 'typeorm';
import { BaseEntity, numericTransformer } from '@app/common';

/**
 * Xodim maosh hisobi (Bepost modeli, 2026-12-07): `have_to_pay` — joriy
 * qoldiq (musbat — kompaniya xodimga qarz, manfiy — avans). Faqat
 * `SalaryService` yozadi (qulf ostida, `salary_entries` bilan birga).
 * `salary_amount` / `payment_day` — identity'dagi shartlarning oxirgi nusxasi.
 */
@Entity({ name: 'user_salaries' })
@Index('IDX_SALARY_USER', ['user_id'])
@Index('IDX_SALARY_PAYMENT_DAY', ['payment_day'])
export class UserSalary extends BaseEntity {
  @Column({ type: 'bigint', unique: true })
  user_id!: string;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  salary_amount!: number;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  have_to_pay!: number;

  @Column({ type: 'int', default: 1 })
  payment_day!: number;

  /** (2026-12-07, mig 280) Oxirgi hisoblangan davr `YYYY-MM` (ko'rsatish). */
  @Column({ type: 'varchar', length: 7, nullable: true })
  last_accrued_period!: string | null;

  /** (mig 280) Oylik shu kungacha hisoblangan (kirmaydi) — keyingi davr shu kundan. */
  @Column({ type: 'date', nullable: true })
  last_accrued_end!: string | null;

  /**
   * (mig 280) Hisob shu paytdan: undan oldin tugagan davrlar orqaga qarab
   * hisoblanmaydi (tizimdan tashqarida to'langan).
   */
  @Column({ type: 'timestamptz', nullable: true })
  accrual_start!: Date | null;
}
