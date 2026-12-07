import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity, numericTransformer } from '@app/common';
import { Status } from '@app/common';
import type { TermBasis } from '../investor-accrual';
import { Investment } from './investment.entity';
import { ProfitShare } from './profit-share.entity';

@Entity({ name: 'investors' })
@Index('IDX_INVESTOR_USER', ['user_id'])
@Index('IDX_INVESTOR_STATUS', ['status'])
@Index('UQ_INVESTOR_PHONE_ACTIVE', ['phone_number'], {
  unique: true,
  where: '"is_deleted" = false',
})
export class Investor extends BaseEntity {
  @Column({ type: 'bigint' })
  user_id!: string;

  @Column({ type: 'varchar' })
  name!: string;

  @Column({ type: 'varchar' })
  phone_number!: string;

  @Column({ type: 'enum', enum: Status, default: Status.ACTIVE })
  status!: Status;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  /**
   * «Ulush (%)» — 0..100 (migratsiya 1716000000209). NULL — kiritilmagan.
   * Kabinetdagi «Ulush» kartasi shuni ko'rsatadi.
   */
  @Column({
    type: 'numeric',
    precision: 5,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  share_percent!: number | null;

  /**
   * Joriy foyda asosi (migratsiya 1716000000256): 'net' — sof foydadan,
   * 'gross' — daromaddan. Tarix va hisob — `investor_share_terms` da; bu
   * ustun ochiq shartning nusxasi (ro'yxat va forma uchun).
   */
  @Column({ type: 'varchar', length: 8, default: 'net' })
  profit_basis!: TermBasis;

  /** Joriy shart nusxasi (`fixed`): oyiga summa (migratsiya 286). */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  monthly_amount!: number | null;

  /** Joriy shart nusxasi (`fixed`): oyiga kapital foizi. */
  @Column({
    type: 'numeric',
    precision: 5,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  monthly_percent!: number | null;

  /** Kelishuv tugash kuni (inklyuziv, `YYYY-MM-DD`); NULL — muddatsiz. */
  @Column({ type: 'date', nullable: true })
  share_ends_at!: string | null;

  @OneToMany(() => Investment, (investment) => investment.investor)
  investments!: Investment[];

  @OneToMany(() => ProfitShare, (profit) => profit.investor)
  profit_shares!: ProfitShare[];
}
