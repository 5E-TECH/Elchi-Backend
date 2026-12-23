import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { ServiceSwitchScope } from '@app/common';

/**
 * Elchi Tezkor (BE-03 PR-A) — pauza kaliti (`dispatch_schema.service_switch`,
 * migratsiya 1716000000309; DP-07). Faol oyna:
 * `started_at <= now() < COALESCE(ended_at, 'infinity')` — `ended_at`
 * oldindan (muddatli pauza) yoki qo'lda tugatilganda yoziladi.
 * `reason_internal` FAQAT xodimlarga; do'konga — `public_text_key` umumiy
 * matni (ega qarori 2026-12-22).
 */
@Entity({ name: 'service_switch' })
@Index('IDX_service_switch_window', ['ended_at', 'started_at'])
export class ServiceSwitch {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  scope!: ServiceSwitchScope;

  @Column({ type: 'bigint', nullable: true })
  district_id!: string | null;

  @Column({ type: 'text' })
  reason_internal!: string;

  @Column({ type: 'varchar', length: 64 })
  public_text_key!: string;

  @Column({ type: 'bigint' })
  started_by!: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  started_at!: Date;

  @Column({ type: 'bigint', nullable: true })
  ended_by!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  ended_at!: Date | null;

  @Column({ type: 'text', nullable: true })
  end_note!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
