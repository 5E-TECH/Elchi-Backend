import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { CityTariffStatus } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — `city_km` tarifi VERSIYASI
 * (`logistics_schema.city_tariff_version`, migratsiya 1716000000306; AD-02).
 * O'zgarish — yangi versiya, 2 bosqichli tasdiq (`approval_id`, UNIQUE —
 * qo'llash idempotent). Amaldagi tarif = `approved` va `effective_from <=
 * now()` ichida eng so'nggi `effective_from` (teng bo'lsa katta `id`).
 *
 * `params` — tarif tarkibi (bazaviy narx va km, har km, minimal narx,
 * maksimal masofa, M/L ustamasi, tezkor koeffitsienti, COD komissiyasi —
 * pilotda 0, kutish, qaytarish, saqlash, kech bekor, chaqiruv, kuryer haqi
 * komponentlari, kafolatlangan minimum). Sxemasi — narx epikida (PR-B).
 */
@Entity({ name: 'city_tariff_version' })
@Index('UQ_city_tariff_version_version', ['version'], { unique: true })
@Index('UQ_city_tariff_version_approval', ['approval_id'], {
  unique: true,
  where: '"approval_id" IS NOT NULL',
})
@Index('IDX_city_tariff_version_current', ['effective_from', 'id'], {
  where: `"status" = 'approved'`,
})
export class CityTariffVersion {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'integer' })
  version!: number;

  @Column({ type: 'timestamptz' })
  effective_from!: Date;

  @Column({ type: 'jsonb' })
  params!: Record<string, unknown>;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: CityTariffStatus;

  /** finance `approval_request.id` (boshqa sxema, FK yo'q). */
  @Column({ type: 'bigint', nullable: true })
  approval_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;
}
