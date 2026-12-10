import { BaseEntity } from '@app/common';
import { Column, Entity } from 'typeorm';

@Entity({ name: 'branches', schema: 'branch_schema' })
export class Branch extends BaseEntity {
  @Column({ type: 'varchar' })
  name!: string;

  /**
   * (mig 291) «Market pulini tasdiqlash muddati», soat — egasi branch-service,
   * order-service faqat o'qiydi (market «Tasdiqlangan summa»si,
   * `sale-amounts.ts`). NULL — sukut 48.
   */
  @Column({ type: 'int', nullable: true, default: null })
  sale_confirm_hours!: number | null;
}
