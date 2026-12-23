import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { CityServiceLevel, CitySizeClass } from '@app/common';
import { coord, money } from './columns';

export type DispatchJobStatus =
  'searching' | 'offered' | 'assigned' | 'cancelled' | 'done';

/**
 * Elchi Tezkor (BE-03) — har Tezkor buyurtmaga bitta qidiruv ishi
 * (`dispatch_schema.dispatch_job`, migratsiyalar 1716000000309, 310). Barcha
 * taymerlar shu yerda (`next_action_at` + `SKIP LOCKED`, J-01).
 * PR-B: `dispatch.city_order.created` dan ochiladi (+ sverka), tanlash,
 * takliflar, biriktirish; qo'lda rejim (`mode = manual`) — PR-C.
 */
@Entity({ name: 'dispatch_job' })
@Index('IDX_dispatch_job_due', ['next_action_at'], {
  where: `"status" IN ('searching', 'offered')`,
})
@Index('IDX_dispatch_job_assigned_courier', ['assigned_courier_id'], {
  where: `"status" = 'assigned'`,
})
@Index('IDX_dispatch_job_ack_due', ['assignment_ack_due_at'], {
  where: `"status" = 'assigned' AND "assignment_ack_at" IS NULL AND "ack_escalated_at" IS NULL AND "assignment_ack_due_at" IS NOT NULL`,
})
export class DispatchJob {
  @PrimaryColumn({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'bigint' })
  market_id!: string;

  @Column({ type: 'smallint', default: 0 })
  priority!: number;

  @Column({ type: 'varchar', length: 16, default: 'searching' })
  status!: DispatchJobStatus;

  @Column({ type: 'varchar', length: 8, default: 'auto' })
  mode!: 'auto' | 'manual';

  @Column({ type: 'varchar', length: 16 })
  service_level!: CityServiceLevel;

  @Column({ type: 'varchar', length: 2 })
  size_class!: CitySizeClass;

  @Column(coord)
  pickup_lat!: number;

  @Column(coord)
  pickup_lng!: number;

  @Column({ type: 'bigint', nullable: true })
  pickup_district_id!: string | null;

  @Column({ ...coord, nullable: true })
  dropoff_lat!: number | null;

  @Column({ ...coord, nullable: true })
  dropoff_lng!: number | null;

  @Column({ type: 'bigint', nullable: true })
  dropoff_district_id!: string | null;

  @Column({ ...money, default: 0 })
  cod_amount!: number;

  /** max(COD, e'lon qilingan qiymat). */
  @Column({ ...money, default: 0 })
  max_cash_exposure!: number;

  @Column({ type: 'boolean', default: false })
  requires_thermo!: boolean;

  @Column({ type: 'integer', default: 0 })
  attempt!: number;

  @Column({ type: 'integer', default: 3000 })
  radius_m!: number;

  @Column({ type: 'timestamptz', nullable: true })
  next_action_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  escalate_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  escalated_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  assigned_courier_id!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  assigned_by!: 'auto' | 'dispatcher' | null;

  @Column({ type: 'timestamptz', nullable: true })
  assigned_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  assignment_ack_due_at!: Date | null;

  @Column({ type: 'integer', default: 1 })
  version!: number;

  /* ─── 1716000000310 (PR-B) ─── */

  @Column({ type: 'bigint', nullable: true })
  pickup_point_id!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  payment_method!: string | null;

  /** Yo'l masofasi (pickup → dropoff), m. */
  @Column({ type: 'integer', nullable: true })
  distance_m!: number | null;

  @Column({ ...money, nullable: true })
  delivery_fee!: number | null;

  /** Shu ishda qayta taklif qilinmaydi (T-05, shtat kuryeri). */
  @Column({ type: 'bigint', array: true, default: () => "'{}'" })
  excluded_courier_ids!: string[];

  /** Joriy radius bosqichidagi takliflar. */
  @Column({ type: 'integer', default: 0 })
  radius_attempts!: number;

  @Column({ type: 'timestamptz', nullable: true })
  assignment_ack_at!: Date | null;

  /** Katta dispetcher naqd limitidan oshirgani (audit). */
  @Column({ type: 'jsonb', nullable: true })
  cash_override!: Record<string, unknown> | null;

  @Column({ type: 'timestamptz', nullable: true })
  cancelled_at!: Date | null;

  /* ─── 1716000000311 (PR-C) ─── */

  /** J-06: «Ko'rdim, boshladim» bosilmadi — dispetcherga yuborilgan payt. */
  @Column({ type: 'timestamptz', nullable: true })
  ack_escalated_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
