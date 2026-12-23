import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer qurilmasi
 * (`identity_schema.courier_device`, migratsiya 1716000000309; DP-08).
 * Bitta akkaunt — bitta tasdiqlangan qurilma (`UQ_courier_device_approved`).
 * Ro'yxatdan o'tkazish (`POST /tezkor/courier/devices`) va tasdiqlash —
 * keyingi epik; hozircha ops qo'lda kiritadi. `fcm_token` — staging'da
 * tozalanadi.
 */
@Entity({ name: 'courier_device', schema: 'identity_schema' })
@Index('UQ_courier_device_courier_device', ['courier_id', 'device_id'], {
  unique: true,
})
@Index('UQ_courier_device_approved', ['courier_id'], {
  unique: true,
  where: `"status" = 'approved'`,
})
@Index('IDX_courier_device_device', ['device_id'])
export class CourierDevice {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  courier_id!: string;

  @Column({ type: 'varchar', length: 128 })
  device_id!: string;

  @Column({ type: 'varchar', length: 16 })
  platform!: 'android' | 'ios';

  @Column({ type: 'varchar', length: 128, nullable: true })
  model!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  os_version!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  app_version!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  fcm_token!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: 'pending' | 'approved' | 'rejected' | 'revoked';

  @Column({ type: 'timestamptz', default: () => 'now()' })
  requested_at!: Date;

  @Column({ type: 'bigint', nullable: true })
  decided_by!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  decided_at!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;
}
