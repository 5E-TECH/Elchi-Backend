import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import {
  numericTransformer,
  type CityActorRole,
  type CityStatus,
  type CityTransitionId,
} from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — `city_order` status jurnali
 * (`order_schema.city_order_status_log`, migratsiya 1716000000306).
 *
 * FAQAT QO'SHILADI: UPDATE/DELETE DB triggeri bilan taqiqlangan
 * (`TRG_city_order_status_log_append_only`). Har o'tish — bitta qator,
 * `version` = o'tishdan KEYINGI `city_order.version` (UNIQUE
 * (order_id, version) — bitta versiyaga bitta yozuv). T-01 — `from_status`
 * NULL, `version` 1. T-13 (kuryer almashishi) — `from = to = picked_up`.
 */
@Entity({ name: 'city_order_status_log' })
@Index('UQ_city_order_status_log_version', ['order_id', 'version'], {
  unique: true,
})
export class CityOrderStatusLog {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'varchar', length: 8 })
  transition_id!: CityTransitionId;

  @Column({ type: 'varchar', length: 16, nullable: true })
  from_status!: CityStatus | null;

  @Column({ type: 'varchar', length: 16 })
  to_status!: CityStatus;

  @Column({ type: 'integer' })
  version!: number;

  /** NULL — tizim (fon ishi). */
  @Column({ type: 'bigint', nullable: true })
  actor_id!: string | null;

  @Column({ type: 'varchar', length: 32 })
  actor_role!: CityActorRole;

  @Column({ type: 'varchar', length: 64, nullable: true })
  reason_code!: string | null;

  @Column({ type: 'text', nullable: true })
  comment!: string | null;

  @Column({
    type: 'numeric',
    precision: 9,
    scale: 6,
    nullable: true,
    transformer: numericTransformer,
  })
  lat!: number | null;

  @Column({
    type: 'numeric',
    precision: 9,
    scale: 6,
    nullable: true,
    transformer: numericTransformer,
  })
  lng!: number | null;

  @Column({ type: 'integer', nullable: true })
  accuracy_m!: number | null;

  /** Qurilma vaqti (oflayn navbatdan kelgan amal). */
  @Column({ type: 'timestamptz', nullable: true })
  device_time!: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  request_id!: string | null;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  meta!: Record<string, unknown>;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;
}
