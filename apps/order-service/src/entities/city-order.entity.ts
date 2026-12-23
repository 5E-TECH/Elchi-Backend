import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import {
  numericTransformer,
  type CityCulprit,
  type CityDeliveredVia,
  type CityFailReason,
  type CityFailSubReason,
  type CityFeePayer,
  type CityGeoSource,
  type CityOnFailPolicy,
  type CityPaymentMethod,
  type CityPickupKind,
  type CityPriceSource,
  type CityReceivedBy,
  type CityRecipientLang,
  type CityServiceLevel,
  type CitySizeClass,
  type CityStatus,
} from '@app/common';

const money = {
  type: 'numeric' as const,
  precision: 20,
  scale: 2,
  transformer: numericTransformer,
};
const coord = {
  type: 'numeric' as const,
  precision: 9,
  scale: 6,
  transformer: numericTransformer,
};

/**
 * Elchi Tezkor (BE-02 PR-A) — shahar buyurtmasi (`order_schema.city_order`,
 * migratsiya 1716000000306). `orders` bilan 1:1 (PK = `order_id`, FK
 * CASCADE); `orders.delivery_mode = 'city'`.
 *
 * `city_status` (16 ta, `@app/common` `CityStatus`) faqat
 * `CityOrderTransitionService` orqali o'zgaradi: `version` optimistik qulf,
 * har o'tish `city_order_status_log` ga. Terminal status ⇔ `closed_at`
 * (DB CHECK). Sirlar faqat xesh (`*_hash`) yoki shifrlangan (`*_enc`).
 *
 * `market_id` — `orders.market_id` nusxasi (yaratishda yoziladi,
 * o'zgarmaydi). `replaced_order_id` — qayta yetkazishda YANGI buyurtma R
 * eski buyurtmani ko'rsatadi (≠ `orders.replacement_of_order_id`, u
 * mahsulot almashtirish oqimi).
 */
@Entity({ name: 'city_order' })
@Index('IDX_city_order_status_active', ['city_status', 'created_at'], {
  where: '"closed_at" IS NULL',
})
@Index('IDX_city_order_courier_active', ['assigned_courier_id'], {
  where: '"closed_at" IS NULL AND "assigned_courier_id" IS NOT NULL',
})
@Index('IDX_city_order_replaced', ['replaced_order_id'], {
  where: '"replaced_order_id" IS NOT NULL',
})
@Index('IDX_city_order_market_ref', ['market_id', 'market_order_ref'], {
  where: '"market_order_ref" IS NOT NULL',
})
@Index('IDX_city_order_market_created', ['market_id', 'created_at'])
@Index('IDX_city_order_pickup_point', ['pickup_point_id'], {
  where: '"pickup_point_id" IS NOT NULL',
})
@Index('UQ_city_order_tracking_token', ['tracking_token_hash'], {
  unique: true,
})
@Index('UQ_city_order_label_qr', ['label_qr_token'], {
  unique: true,
  where: '"label_qr_token" IS NOT NULL',
})
export class CityOrder {
  @PrimaryColumn({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'bigint' })
  market_id!: string;

  /* Holat */
  @Column({ type: 'varchar', length: 16, default: 'created' })
  city_status!: CityStatus;

  @Column({ type: 'integer', default: 1 })
  version!: number;

  @Column({ type: 'timestamptz', nullable: true })
  closed_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;

  /* Xizmat */
  @Column({ type: 'varchar', length: 16, default: 'standard' })
  service_level!: CityServiceLevel;

  @Column({ type: 'varchar', length: 1 })
  size_class!: CitySizeClass;

  @Column({ type: 'boolean', default: false })
  is_food!: boolean;

  @Column({ type: 'boolean', default: false })
  is_fragile!: boolean;

  @Column({ type: 'boolean', default: false })
  keep_upright!: boolean;

  @Column({ type: 'boolean', default: false })
  can_open!: boolean;

  @Column({ type: 'varchar', length: 500, nullable: true })
  courier_note!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  market_order_ref!: string | null;

  /* Olish */
  @Column({ type: 'varchar', length: 16, default: 'market_point' })
  pickup_kind!: CityPickupKind;

  @Column({ type: 'bigint', nullable: true })
  pickup_point_id!: string | null;

  /** branch-service filial id (boshqa sxema, FK yo'q). */
  @Column({ type: 'bigint', nullable: true })
  pickup_branch_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  pickup_free_wait_until!: Date | null;

  @Column({ ...money, default: 0 })
  pickup_waiting_fee!: number;

  /* Oluvchi */
  @Column({ type: 'varchar', length: 128 })
  recipient_name!: string;

  @Column({ type: 'varchar', length: 20 })
  recipient_phone!: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  recipient_phone2!: string | null;

  @Column({ type: 'varchar', length: 2, default: 'uz' })
  recipient_lang!: CityRecipientLang;

  @Column(coord)
  dropoff_lat!: number;

  @Column(coord)
  dropoff_lng!: number;

  @Column({ type: 'varchar', length: 500 })
  dropoff_address!: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  dropoff_landmark!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  entrance!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  floor!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  apartment!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  intercom!: string | null;

  /** logistics `districts.id` (boshqa sxema, FK yo'q). */
  @Column({ type: 'bigint', nullable: true })
  dropoff_district_id!: string | null;

  @Column({ type: 'varchar', length: 16 })
  geo_source!: CityGeoSource;

  /* To'lov */
  @Column({ type: 'varchar', length: 16 })
  payment_method!: CityPaymentMethod;

  @Column({ type: 'varchar', length: 16 })
  fee_payer!: CityFeePayer;

  /** Tovar qatorlari + oluvchi to'lasa haq. */
  @Column({ ...money, default: 0 })
  cod_amount!: number;

  @Column({ ...money, default: 0 })
  declared_value!: number;

  @Column({ type: 'timestamptz' })
  prohibited_confirmed_at!: Date;

  /* Narx (yaratilganda qotiriladi) */
  @Column({ type: 'integer', nullable: true })
  route_distance_m!: number | null;

  @Column(money)
  quoted_fee!: number;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  fee_breakdown!: Record<string, unknown>;

  /** logistics `city_tariff_version.id` (boshqa sxema, FK yo'q). */
  @Column({ type: 'bigint', nullable: true })
  tariff_version_id!: string | null;

  @Column({ type: 'varchar', length: 16 })
  price_source!: CityPriceSource;

  @Column({ type: 'boolean', default: false })
  price_needs_review!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  price_reviewed_at!: Date | null;

  /* Istisno siyosati */
  @Column({ type: 'varchar', length: 16, default: 'return_same_day' })
  on_fail!: CityOnFailPolicy;

  @Column({ type: 'smallint', default: 1 })
  attempt_no!: number;

  @Column({ type: 'bigint', nullable: true })
  replaced_order_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  retry_confirm_deadline_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  retry_confirmed_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  retry_confirmed_by!: string | null;

  /* Biriktirish (`orders.courier_id` olishgacha NULL) */
  @Column({ type: 'bigint', nullable: true })
  assigned_courier_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  assigned_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  assignment_ack_at!: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  courier_earning_snapshot!: Record<string, unknown> | null;

  @Column({ type: 'timestamptz', nullable: true })
  eta_pickup_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  eta_dropoff_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  sla_due_at!: Date | null;

  /* Sirlar */
  @Column({ type: 'varchar', length: 128 })
  tracking_token_hash!: string;

  @Column({ type: 'timestamptz', nullable: true })
  tracking_expires_at!: Date | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  handover_code_hash!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  code_sent_at!: Date | null;

  @Column({ type: 'smallint', default: 0 })
  code_resend_count!: number;

  @Column({ type: 'smallint', default: 0 })
  handover_attempts!: number;

  @Column({ type: 'timestamptz', nullable: true })
  code_blocked_at!: Date | null;

  @Column({ type: 'text', nullable: true })
  pickup_pin_enc!: string | null;

  @Column({ type: 'text', nullable: true })
  return_pin_enc!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  label_qr_token!: string | null;

  /* Topshirish */
  @Column({ type: 'timestamptz', nullable: true })
  cash_confirmed_at!: Date | null;

  @Column({ ...money, nullable: true })
  recipient_given_amount!: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  cod_ack_at!: Date | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  received_by!: CityReceivedBy | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  receiver_name!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  receiver_relation!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  delivered_at!: Date | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  delivered_via!: CityDeliveredVia | null;

  @Column({ type: 'bigint', nullable: true })
  permission_id!: string | null;

  /* Yetkazilmadi */
  @Column({ type: 'varchar', length: 32, nullable: true })
  fail_reason!: CityFailReason | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  fail_sub_reason!: CityFailSubReason | null;

  @Column({ type: 'text', nullable: true })
  fail_comment!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  failed_at!: Date | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  culprit!: CityCulprit | null;

  @Column({ type: 'bigint', nullable: true })
  fail_confirmed_by!: string | null;

  /* Qaytarish va saqlash */
  @Column({ type: 'timestamptz', nullable: true })
  return_requested_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  returned_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  storage_item_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  lost_incident_id!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  lost_act_no!: string | null;

  /* Bekor */
  @Column({ type: 'text', nullable: true })
  cancelled_reason!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  cancelled_by_role!: string | null;

  @Column({ ...money, nullable: true })
  cancel_fee!: number | null;

  /* Kutish (oluvchi) */
  @Column({ type: 'timestamptz', nullable: true })
  free_wait_until!: Date | null;

  @Column({ ...money, default: 0 })
  dropoff_waiting_fee!: number;
}
