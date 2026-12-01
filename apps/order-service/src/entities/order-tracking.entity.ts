import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Order_status } from '@app/common';
import { Order } from './order.entity';

@Entity({ name: 'order_tracking' })
@Index('IDX_order_tracking_order_id_created_at', ['order_id', 'created_at'])
/**
 * wTu14ux7 — «Qabul va yaratish» kunlik hisobi: ish kunidagi `new` → `received`
 * yozuvlari (`getIntakeProgress`). Migratsiya 1716000000258.
 */
@Index('IDX_order_tracking_new_received_at', ['created_at'], {
  where: '"from_status" = \'new\' AND "to_status" = \'received\'',
})
export class OrderTracking {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'bigint' })
  order_id!: string;

  @ManyToOne(() => Order, (order) => order.tracking, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'order_id' })
  order!: Order;

  @Column({ type: 'enum', enum: Order_status, nullable: true })
  from_status!: Order_status | null;

  @Column({ type: 'enum', enum: Order_status })
  to_status!: Order_status;

  @Column({ type: 'varchar', length: 64, nullable: true })
  action!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  old_value!: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  new_value!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'varchar', length: 64 })
  changed_by!: string;

  @Column({ type: 'varchar', length: 32 })
  changed_by_role!: string;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  created_at!: Date;
}
