import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { CityCallSource } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — kuryerning oluvchiga qo'ng'iroqlari
 * (`order_schema.city_order_call_log`, migratsiya 1716000000306).
 * «Javob bermadi» sharti (≥ 3 qo'ng'iroq, oralig'i ≥ 2 daqiqa) va
 * 2-qo'ng'iroqdan keyingi avtomatik SMS (E-09) shu jadvaldan.
 */
@Entity({ name: 'city_order_call_log' })
@Index('IDX_city_order_call_log_order', ['order_id', 'tapped_at'])
export class CityOrderCallLog {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'bigint' })
  courier_id!: string;

  /** Qurilmadagi bosish vaqti. */
  @Column({ type: 'timestamptz' })
  tapped_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  received_at!: Date;

  @Column({ type: 'varchar', length: 16 })
  source!: CityCallSource;

  @Column({ type: 'integer', nullable: true })
  duration_s!: number | null;
}
