import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { CourierLocationSource } from '@app/common';
import { accuracy, coord, speed } from './columns';

/**
 * Elchi Tezkor (BE-03 PR-A) — GPS tarixi (`dispatch_schema.courier_location`,
 * migratsiya 1716000000309). `recorded_at` bo'yicha KUNLIK (Toshkent kuni)
 * RANGE bo'limlar `courier_location_pYYYYMMDD`; bo'limlarni
 * `courier_location_maintain()` yaratadi / saqlash muddatidan keyin
 * o'chiradi (J-29). PK (courier_id, recorded_at) — takror nuqta
 * `ON CONFLICT DO NOTHING`. Yozish faqat `CourierLocationService` dagi
 * bitta ko'p qatorli INSERT bilan (TypeORM `save` ishlatilmaydi).
 * Shaxsiy ma'lumot (GPS) — staging'da tozalanadi.
 */
@Entity({ name: 'courier_location' })
export class CourierLocation {
  @PrimaryColumn({ type: 'bigint' })
  courier_id!: string;

  @PrimaryColumn({ type: 'timestamptz' })
  recorded_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  received_at!: Date;

  @Column({ type: 'bigint', nullable: true })
  shift_id!: string | null;

  @Column(coord)
  lat!: number;

  @Column(coord)
  lng!: number;

  @Column({ ...accuracy, nullable: true })
  accuracy_m!: number | null;

  @Column({ ...speed, nullable: true })
  speed!: number | null;

  @Column({ type: 'smallint', nullable: true })
  battery!: number | null;

  @Column({ type: 'boolean', default: false })
  is_mock!: boolean;

  @Column({ type: 'varchar', length: 12, default: 'app' })
  source!: CourierLocationSource;
}
