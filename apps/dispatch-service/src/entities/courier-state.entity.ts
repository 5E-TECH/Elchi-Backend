import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type {
  CourierCodBlockReason,
  CourierPreflightResult,
  CourierWorkState,
} from '@app/common';
import { accuracy, coord, money, speed } from './columns';

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryerning joriy holati
 * (`dispatch_schema.courier_state`, migratsiya 1716000000309). Har kuryerga
 * bitta qator (upsert). `work_state` faqat `@app/common`
 * `nextCourierWorkState` jadvali bo'yicha o'zgaradi. DB CHECK: smena
 * holatlarida `shift_id` bor, `offline` da yo'q; `break` da
 * `break_ends_at` bor.
 *
 * `active_*_orders`, `has_returning`, `pending_offer_id`,
 * `consecutive_unanswered` — PR-B (taklif/biriktirish) yuritadi;
 * `cash_on_hand` — finance hodisasi (`dispatch.courier_cash.changed`,
 * keyingi epik) keshi.
 */
@Entity({ name: 'courier_state' })
@Index('IDX_courier_state_available_geo', ['lat', 'lng'], {
  where: `"work_state" IN ('online', 'on_order') AND "lat" IS NOT NULL`,
})
@Index('IDX_courier_state_work_state', ['work_state', 'last_seen_at'])
@Index('IDX_courier_state_gps_alert', ['gps_alert_at'], {
  where: `"gps_alert_stage" > 0`,
})
export class CourierState {
  @PrimaryColumn({ type: 'bigint' })
  courier_id!: string;

  @Column({ type: 'varchar', length: 16, default: 'offline' })
  work_state!: CourierWorkState;

  @Column({ type: 'bigint', nullable: true })
  shift_id!: string | null;

  @Column({ ...coord, nullable: true })
  lat!: number | null;

  @Column({ ...coord, nullable: true })
  lng!: number | null;

  @Column({ ...accuracy, nullable: true })
  accuracy_m!: number | null;

  @Column({ ...speed, nullable: true })
  speed!: number | null;

  @Column({ type: 'smallint', nullable: true })
  battery!: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_seen_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_gps_at!: Date | null;

  @Column({ type: 'boolean', default: false })
  mock_suspected!: boolean;

  @Column({ type: 'integer', default: 0 })
  active_city_orders!: number;

  @Column({ type: 'integer', default: 0 })
  active_hub_orders!: number;

  @Column({ type: 'boolean', default: false })
  has_returning!: boolean;

  @Column({ ...money, default: 0 })
  cash_on_hand!: number;

  @Column({ type: 'timestamptz', nullable: true })
  cash_synced_at!: Date | null;

  @Column({ type: 'text', array: true, default: () => "'{}'" })
  cod_block_reasons!: CourierCodBlockReason[];

  @Column({ type: 'bigint', nullable: true })
  pending_offer_id!: string | null;

  @Column({ type: 'smallint', default: 0 })
  breaks_used_today!: number;

  /** `breaks_used_today` qaysi Toshkent kuniga tegishli. */
  @Column({ type: 'date', nullable: true })
  break_day!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  break_ends_at!: Date | null;

  @Column({ type: 'smallint', default: 0 })
  consecutive_unanswered!: number;

  @Column({ type: 'varchar', length: 128, nullable: true })
  device_id!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  app_version!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  last_preflight!: CourierPreflightResult | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_preflight_at!: Date | null;

  @Column({ type: 'boolean', default: false })
  last_preflight_ok!: boolean;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  state_changed_at!: Date;

  /* ─── 1716000000311 (PR-C): J-02 «aloqa yo'q» (E-05) ─── */

  /** 0 — yo'q, 1 — E-05 ogohlantirish, 2 — katta dispetcherga / buyurtma qaytarildi. */
  @Column({ type: 'smallint', default: 0 })
  gps_alert_stage!: number;

  @Column({ type: 'timestamptz', nullable: true })
  gps_alert_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  gps_alert_escalated_at!: Date | null;

  /** Dispetcher «ko'rdim» (bosqichni to'xtatmaydi — faqat panel belgisi). */
  @Column({ type: 'timestamptz', nullable: true })
  gps_alert_acked_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  gps_alert_acked_by!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
