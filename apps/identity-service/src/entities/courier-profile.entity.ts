import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { numericTransformer } from '@app/common';

/**
 * Elchi Tezkor (BE-03 PR-A) — Tezkor kuryer profili
 * (`identity_schema.courier_profile`, migratsiya 1716000000309). `courier_id`
 * = `admins.id` (FK yo'q). dispatch-service va qo'lda rejim (DP-09)
 * `identity.courier_profile.get` bilan o'qiydi.
 *
 * Ariza, KYC, tasdiqlash va qurilma oqimlari — keyingi epik (6); hozircha
 * qatorlarni ops qo'lda kiritadi. `pinfl_enc`, `payout_card_enc`,
 * favqulodda kontakt — shaxsiy ma'lumot: RPC javobiga CHIQMAYDI, staging'da
 * tozalanadi.
 */
@Entity({ name: 'courier_profile', schema: 'identity_schema' })
@Index('IDX_courier_profile_application_status', ['application_status'])
@Index('IDX_courier_profile_home_branch', ['home_branch_id'])
export class CourierProfile {
  @PrimaryColumn({ type: 'bigint' })
  courier_id!: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  employment_type!: 'staff' | 'self_employed' | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  transport!: 'foot' | 'bike' | 'moto' | 'car' | null;

  @Column({ type: 'smallint', default: 1 })
  level!: number;

  @Column({
    type: 'numeric',
    precision: 20,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  cash_limit!: number;

  @Column({ type: 'bigint', nullable: true })
  home_branch_id!: string | null;

  @Column({ type: 'boolean', default: false })
  thermo_bag_approved!: boolean;

  @Column({ type: 'date', nullable: true })
  sanitary_valid_until!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  emergency_contact_name!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  emergency_contact_phone!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  pinfl_enc!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  payout_card_enc!: string | null;

  @Column({ type: 'varchar', length: 4, nullable: true })
  payout_card_last4!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'unknown' })
  self_employed_status!: 'unknown' | 'active' | 'inactive';

  @Column({ type: 'timestamptz', nullable: true })
  self_employed_checked_at!: Date | null;

  @Column({ type: 'boolean', default: false })
  staff_liability_contract!: boolean;

  @Column({ type: 'varchar', length: 16, default: 'draft' })
  application_status!:
    'draft' | 'submitted' | 'info_requested' | 'approved' | 'rejected';

  @Column({ type: 'text', nullable: true })
  reject_reason!: string | null;

  @Column({ type: 'bigint', nullable: true })
  approved_by!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  approved_at!: Date | null;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: 'active' | 'blocked' | 'terminated';

  @Column({ type: 'timestamptz', nullable: true })
  blocked_until!: Date | null;

  @Column({ type: 'text', nullable: true })
  block_reason!: string | null;

  @Column({ type: 'date', nullable: true })
  guarantee_until!: string | null;

  @Column({
    type: 'numeric',
    precision: 5,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  acceptance_rate!: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  terminated_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
