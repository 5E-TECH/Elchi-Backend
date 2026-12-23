import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { numericTransformer } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — xizmat hududi
 * (`logistics_schema.service_area`, migratsiya 1716000000306; AD-04, Q13).
 * Pilot: butun Toshkent. Olish va topshirish nuqtasi faol hudud ichida
 * bo'lishi shart (PostGIS'siz — ilova poligon ichidaligini tekshiradi).
 * `polygon` — GeoJSON obyekt; `version` — o'zgarish tarixi (name, version
 * UNIQUE).
 */
@Entity({ name: 'service_area' })
@Index('UQ_service_area_name_version', ['name', 'version'], { unique: true })
@Index('IDX_service_area_active', ['id'], { where: '"is_active"' })
export class ServiceArea {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  name!: string;

  @Column({ type: 'jsonb' })
  polygon!: Record<string, unknown>;

  @Column({
    type: 'numeric',
    precision: 6,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  max_distance_km!: number | null;

  @Column({ type: 'boolean', default: false })
  is_active!: boolean;

  @Column({ type: 'integer', default: 1 })
  version!: number;

  @Column({ type: 'bigint', nullable: true })
  created_by!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
