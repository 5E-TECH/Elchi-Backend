import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { TezkorApprovalKind, TezkorApprovalStatus } from '@app/common';

/**
 * Elchi Tezkor (BE-01) — umumiy 2 bosqichli tasdiq so'rovi
 * (`finance_schema.approval_request`, migratsiya 1716000000305).
 *
 * Holat: `pending` → `approved` | `rejected` | `cancelled` — yakuniy holat
 * qayta o'zgarmaydi. `approved_by <> requested_by` — DB CHECK
 * (`CHK_APPROVAL_REQUEST_NOT_SELF`). `decided_by` / `decided_at` — har
 * yakuniy o'tishda kim va qachon (tasdiq, rad, bekor). Qator o'chirilmaydi
 * (append-only audit; o'tishlar activity_logs'ga ham yoziladi).
 */
@Entity({ name: 'approval_request' })
@Index('IDX_APPROVAL_REQUEST_STATUS_KIND', ['status', 'kind'])
@Index('IDX_APPROVAL_REQUEST_ENTITY', ['entity_type', 'entity_id'])
export class ApprovalRequest {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar', length: 32 })
  kind!: TezkorApprovalKind;

  @Column({ type: 'varchar', length: 32 })
  entity_type!: string;

  @Column({ type: 'varchar', length: 64 })
  entity_id!: string;

  /** Bajaruvchiga kerak bo'lgan ma'lumot (masalan sozlamaning yangi qiymati). */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  payload!: Record<string, unknown>;

  @Column({ type: 'text' })
  reason!: string;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: TezkorApprovalStatus;

  @Column({ type: 'bigint' })
  requested_by!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  requested_at!: Date;

  @Column({ type: 'bigint', nullable: true })
  approved_by!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  approved_at!: Date | null;

  @Column({ type: 'text', nullable: true })
  reject_reason!: string | null;

  @Column({ type: 'bigint', nullable: true })
  decided_by!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  decided_at!: Date | null;
}
