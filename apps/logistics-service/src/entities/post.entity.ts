import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity, numericTransformer } from '@app/common';
import { Post_status } from '@app/common';
import { Region } from './region.entity';

@Entity({ name: 'posts' })
@Index('IDX_POST_STATUS', ['status'])
@Index('IDX_POST_COURIER', ['courier_id'])
@Index('IDX_POST_REGION', ['region_id'])
@Index('IDX_POST_BRANCH', ['branch_id'])
@Index('IDX_POST_SOURCE_BRANCH', ['source_branch_id'], {
  where: '"source_branch_id" IS NOT NULL',
})
// YfrqN70i/kA70Rban — server tomonda sahifalash/sana filtri (migratsiya 1716000000092).
@Index('IDX_POST_CREATED_AT', ['createdAt'])
export class Post extends BaseEntity {
  @Column({ type: 'bigint' })
  courier_id!: string;

  // numeric(14,2) — matches order.total_price (which feeds this aggregate) so
  // the batch total stays exact. numericTransformer keeps the JS field a number.
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  post_total_price!: number;

  @Column({ type: 'int', default: 0 })
  order_quantity!: number;

  @Column({ type: 'varchar', nullable: true })
  qr_code_token!: string | null;

  @Column({ type: 'bigint', nullable: true })
  region_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  branch_id!: string | null;

  /** Bekor pochtani JO'NATGAN filial (`branch_id` — manzil). Eski qatorlarda bo'sh. */
  @Column({ type: 'bigint', nullable: true })
  source_branch_id!: string | null;

  /** Qabul qiluvchi olmagan buyurtmalar pochtasi: qaysi pochtadan qaytgan. */
  @Column({ type: 'bigint', nullable: true })
  returned_from_post_id!: string | null;

  /**
   * Bekor pochtada qabul qilinmay jo'natuvchiga qaytgan buyurtmalar (ega
   * 2026-12-20) — pochta yopilgach ham ko'rinadi. Migratsiya 1716000000300.
   */
  @Column({ type: 'jsonb', nullable: true })
  unreceived_orders!: Array<{ order_id: string; at: string }> | null;

  @ManyToOne(() => Region, { nullable: true })
  @JoinColumn({ name: 'region_id' })
  region!: Region | null;

  @Column({ type: 'enum', enum: Post_status, default: Post_status.NEW })
  status!: Post_status;
}
