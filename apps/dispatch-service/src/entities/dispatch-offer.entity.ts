import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type DispatchOfferStatus =
  'pending' | 'accepted' | 'rejected' | 'expired' | 'cancelled';

/**
 * Elchi Tezkor (BE-03) — kuryerga taklif (`dispatch_schema.dispatch_offer`,
 * migratsiya 1716000000309; K-03). Bir buyurtma bir vaqtda bitta kuryerga,
 * kuryerda bitta ochiq taklif (qisman UNIQUE'lar). `earning_snapshot` —
 * taklifdagi daromad tarkibi (qotiriladi). PR-A faqat jadval; mantiq — PR-B.
 */
@Entity({ name: 'dispatch_offer' })
@Index('UQ_dispatch_offer_pending_order', ['order_id'], {
  unique: true,
  where: `"status" = 'pending'`,
})
@Index('UQ_dispatch_offer_pending_courier', ['courier_id'], {
  unique: true,
  where: `"status" = 'pending'`,
})
@Index('IDX_dispatch_offer_courier_sent', ['courier_id', 'sent_at'])
@Index('IDX_dispatch_offer_order', ['order_id', 'sent_at'])
export class DispatchOffer {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'bigint' })
  courier_id!: string;

  @Column({ type: 'varchar', length: 16, default: 'auto' })
  kind!: 'auto' | 'dispatcher';

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: DispatchOfferStatus;

  @Column({ type: 'integer', default: 0 })
  attempt!: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  sent_at!: Date;

  @Column({ type: 'timestamptz' })
  expires_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  responded_at!: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  score!: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  earning_snapshot!: Record<string, unknown> | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  reject_reason!: 'far' | 'too_big' | 'too_much_cash' | 'other' | null;

  @Column({ type: 'bigint', nullable: true })
  created_by!: string | null;
}
