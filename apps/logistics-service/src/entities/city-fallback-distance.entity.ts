import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * Elchi Tezkor (BE-02 PR-A) — Yandex marshruti ishlamaganda tuman → tuman
 * masofasi (`logistics_schema.city_fallback_distance`, migratsiya
 * 1716000000306; Q-14, AD-02). Bu ham bo'lmasa — to'g'ri chiziq ×
 * koeffitsient, narx `price_needs_review`. FK `districts` (CASCADE).
 */
@Entity({ name: 'city_fallback_distance' })
@Index('IDX_city_fallback_distance_to', ['to_district_id'])
export class CityFallbackDistance {
  @PrimaryColumn({ type: 'bigint' })
  from_district_id!: string;

  @PrimaryColumn({ type: 'bigint' })
  to_district_id!: string;

  /** Metr, > 0. */
  @Column({ type: 'integer' })
  distance_m!: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
