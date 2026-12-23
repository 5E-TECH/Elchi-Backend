import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Elchi Tezkor (BE-03 PR-A) — dispatch sozlamalari, versiyali
 * (`dispatch_schema.dispatch_settings`, migratsiya 1716000000309; AD-03).
 * Amaldagisi — `is_active AND effective_from <= now()` ichida eng katta
 * `version`; qator yo'q — `DISPATCH_SETTINGS_DEFAULTS`. Yozish API'si va
 * 2 bosqichli tasdiq (`approval_request(settings_change)`) — keyingi PR.
 */
@Entity({ name: 'dispatch_settings' })
export class DispatchSettingsVersion {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'integer', unique: true })
  version!: number;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  payload!: Record<string, unknown>;

  @Column({ type: 'boolean', default: false })
  is_active!: boolean;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  effective_from!: Date;

  @Column({ type: 'bigint', nullable: true })
  approval_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;
}
