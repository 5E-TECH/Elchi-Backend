import { Column, Entity, Index } from 'typeorm';
import { BaseEntity, numericTransformer } from '@app/common';
import { BranchOwnership, BranchType, Status } from '@app/common';

@Entity({ name: 'branches' })
@Index('IDX_BRANCH_STATUS', ['status'])
@Index('IDX_BRANCH_REGION', ['region_id'])
@Index('IDX_BRANCH_PARENT', ['parent_id'])
@Index('IDX_BRANCH_CODE_UNIQUE', ['code'], { unique: true })
export class Branch extends BaseEntity {
  @Column({ type: 'varchar' })
  name!: string;

  @Column({ type: 'varchar', nullable: true })
  address!: string | null;

  @Column({ type: 'varchar', nullable: true })
  phone_number!: string | null;

  @Column({ type: 'bigint', nullable: true })
  region_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  district_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  parent_id!: string | null;

  @Column({ type: 'enum', enum: BranchType, default: BranchType.PICKUP })
  type!: BranchType;

  @Column({ type: 'int', default: 0 })
  level!: number;

  @Column({ type: 'varchar', nullable: true })
  code!: string | null;
  @Column({ type: 'enum', enum: Status, default: Status.ACTIVE })
  status!: Status;

  @Column({ type: 'bigint', nullable: true })
  manager_id!: string | null;

  /**
   * Ownership model (see BranchOwnership). OWNED branches remit the full
   * collected amount to HQ (branchShare = 0); PARTNER branches keep
   * `per_order_share` per order and remit only HQ's portion. Defaults to OWNED.
   */
  @Column({
    type: 'enum',
    enum: BranchOwnership,
    default: BranchOwnership.OWNED,
  })
  ownership!: BranchOwnership;

  /**
   * Fixed per-order amount a PARTNER branch keeps from each sold order. Ignored
   * (treated as 0) for OWNED branches.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  per_order_share!: number;

  /**
   * Filial kassasi qarzga ishlaydimi (mig 217, sukut FALSE). TRUE — HQ
   * filialdan kassasidagidan ortiq qabul qila oladi: filial kassasi manfiyga
   * tushadi, ortig'i `branch_to_hq` qoldig'i — HQ filialga qarzdor. Faqat
   * admin/superadmin o'zgartiradi.
   */
  @Column({ type: 'boolean', default: false })
  cashbox_debt_enabled!: boolean;

  /**
   * (2026-12-11, mig 291) «Market pulini tasdiqlash muddati», soat: shu filial
   * SOTGAN buyurtma (`orders.branch_id`) puli market bosh sahifasida va HQ
   * market kartasida shuncha soatdan keyin «Tasdiqlangan». NULL — sukut 48.
   * HQ ham. Menejer panelidagi filialning o'z 24 soatiga bog'liq emas. Faqat
   * admin/superadmin o'zgartiradi.
   */
  @Column({ type: 'int', nullable: true, default: null })
  sale_confirm_hours!: number | null;
}
