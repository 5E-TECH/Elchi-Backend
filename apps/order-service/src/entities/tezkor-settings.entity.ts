import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { TezkorSettingsGroup } from '@app/common';

/**
 * Elchi Tezkor (BE-01) — deploy'siz sozlamalar
 * (`order_schema.tezkor_settings`, migratsiya 1716000000305).
 *
 * Har o'zgarish — YANGI versiya qatori (eski qator `is_active = false`
 * bo'lib tarixda qoladi). Guruhda bitta faol qator
 * (`UQ_TEZKOR_SETTINGS_ACTIVE`), `approval_id` UNIQUE — tasdiqni qo'llash
 * idempotent. `approval_id` / `created_by` NULL — tizim (migratsiya seed'i).
 */
@Entity({ name: 'tezkor_settings' })
@Index('UQ_TEZKOR_SETTINGS_ACTIVE', ['group'], {
  unique: true,
  where: '"is_active"',
})
@Index('UQ_TEZKOR_SETTINGS_GROUP_VERSION', ['group', 'version'], {
  unique: true,
})
@Index('UQ_TEZKOR_SETTINGS_APPROVAL', ['approval_id'], {
  unique: true,
  where: '"approval_id" IS NOT NULL',
})
export class TezkorSettings {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar', length: 32 })
  group!: TezkorSettingsGroup;

  @Column({ type: 'integer' })
  version!: number;

  @Column({ type: 'jsonb' })
  payload!: Record<string, unknown>;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  effective_from!: Date;

  @Column({ type: 'bigint', nullable: true })
  approval_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @Column({ type: 'boolean', default: false })
  is_active!: boolean;
}
