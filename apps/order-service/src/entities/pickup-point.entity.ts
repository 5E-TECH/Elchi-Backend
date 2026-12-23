import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { numericTransformer } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — do'kon va ombor olish nuqtalari
 * (`order_schema.pickup_point`, migratsiya 1716000000306; M-02).
 * `deleted_at` — yumshoq o'chirish; faol buyurtmasi bor nuqtani o'chirib
 * bo'lmaydi (PR-B tekshiradi, `IDX_city_order_pickup_point`).
 * `work_hours` — hafta kunlari bo'yicha JSON obyekt.
 */
@Entity({ name: 'pickup_point' })
@Index('IDX_pickup_point_market', ['market_id'], {
  where: '"deleted_at" IS NULL',
})
export class PickupPoint {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  market_id!: string;

  @Column({ type: 'varchar', length: 128 })
  name!: string;

  @Column({ type: 'varchar', length: 500 })
  address!: string;

  @Column({
    type: 'numeric',
    precision: 9,
    scale: 6,
    transformer: numericTransformer,
  })
  lat!: number;

  @Column({
    type: 'numeric',
    precision: 9,
    scale: 6,
    transformer: numericTransformer,
  })
  lng!: number;

  @Column({ type: 'varchar', length: 500, nullable: true })
  landmark!: string | null;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  work_hours!: Record<string, unknown>;

  @Column({ type: 'varchar', length: 128, nullable: true })
  contact_name!: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  contact_phone!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  contact_tg_chat_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  tg_linked_at!: Date | null;

  @Column({ type: 'boolean', default: true })
  is_active!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  deleted_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
