import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Elchi Tezkor (BE-02 PR-A) — buyurtma qoralamalari
 * (`order_schema.city_order_draft`, migratsiya 1716000000306; M-19).
 * Ish vaqtidan tashqarida yaratilgan buyurtma qoralama bo'lib qoladi —
 * AVTOMATIK yuborilmaydi; J-18 09:00 da eslatadi. Yuborilgach
 * `submitted_order_id`.
 */
@Entity({ name: 'city_order_draft' })
@Index('IDX_city_order_draft_market_open', ['market_id', 'created_at'], {
  where: '"submitted_order_id" IS NULL',
})
export class CityOrderDraft {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  market_id!: string;

  @Column({ type: 'jsonb' })
  payload!: Record<string, unknown>;

  @Column({ type: 'bigint' })
  created_by!: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  reminded_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  submitted_order_id!: string | null;
}
