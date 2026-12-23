import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { CityRequestChannel, CityRequestKind } from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-A) — do'konning tanlovlari va «javob kelmasa»
 * qoidasi (`order_schema.city_order_request`, migratsiya 1716000000306;
 * J-05). Bitta buyurtmada bir turdagi OCHIQ so'rov bitta
 * (`UQ_city_order_request_open`). Yopilganda `chosen` + `channel` majburiy.
 */
@Entity({ name: 'city_order_request' })
@Index('UQ_city_order_request_open', ['order_id', 'kind'], {
  unique: true,
  where: '"resolved_at" IS NULL',
})
@Index('IDX_city_order_request_deadline', ['deadline_at'], {
  where: '"resolved_at" IS NULL AND "deadline_at" IS NOT NULL',
})
export class CityOrderRequest {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'varchar', length: 32 })
  kind!: CityRequestKind;

  /** Tugmalar ro'yxati (JSON massiv). */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  options!: unknown[];

  @Column({ type: 'varchar', length: 64, nullable: true })
  chosen!: string | null;

  @Column({ type: 'bigint', nullable: true })
  chosen_by!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  channel!: CityRequestChannel | null;

  @Column({ type: 'timestamptz', nullable: true })
  deadline_at!: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  default_action!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  tg_message_ref!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  resolved_at!: Date | null;
}
