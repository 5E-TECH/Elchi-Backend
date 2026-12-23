import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import {
  numericTransformer,
  type CityChangeKind,
  type CityChangeStatus,
} from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — buyurtma tahrirlari, pin surish, narx qayta
 * hisobi (`order_schema.city_order_change`, migratsiya 1716000000306).
 * Status emas, lekin jurnal bo'ladigan amallar (M-14, OL-04, E-10, E-15).
 */
@Entity({ name: 'city_order_change' })
@Index('IDX_city_order_change_order', ['order_id', 'created_at'])
@Index('IDX_city_order_change_pending', ['created_at'], {
  where: `"status" = 'pending_market'`,
})
export class CityOrderChange {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'varchar', length: 16 })
  kind!: CityChangeKind;

  @Column({ name: 'old', type: 'jsonb', nullable: true })
  old!: Record<string, unknown> | null;

  @Column({ name: 'new', type: 'jsonb', nullable: true })
  new!: Record<string, unknown> | null;

  /** Narx farqi (manfiy bo'lishi mumkin). */
  @Column({
    type: 'numeric',
    precision: 20,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  price_delta!: number | null;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'bigint', nullable: true })
  actor_id!: string | null;

  @Column({ type: 'varchar', length: 32 })
  actor_role!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: CityChangeStatus;

  @Column({ type: 'timestamptz', nullable: true })
  decided_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;
}
