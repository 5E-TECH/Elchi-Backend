import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { numericTransformer, type CityPhotoKind } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — buyurtma suratlari
 * (`order_schema.city_order_photo`, migratsiya 1716000000306). Fayl —
 * file-service'da; `file_key` — MinIO obyekt kaliti (dizayndagi `file_id`).
 */
@Entity({ name: 'city_order_photo' })
@Index('IDX_city_order_photo_order', ['order_id', 'kind'])
export class CityOrderPhoto {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'varchar', length: 32 })
  kind!: CityPhotoKind;

  @Column({ type: 'varchar', length: 1024 })
  file_key!: string;

  @Column({ type: 'bigint', nullable: true })
  courier_id!: string | null;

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

  @Column({ type: 'timestamptz', nullable: true })
  taken_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  uploaded_at!: Date;
}
