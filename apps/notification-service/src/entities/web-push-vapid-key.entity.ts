import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Serverning web push (VAPID) kaliti — migratsiya 1716000000304.
 *
 * `private_key_enc` — FAQAT shifrlangan (`SecretCipher`), ochiq ko'rinishi
 * hech qayerga yozilmaydi. Muhit (`app_env`) uchun faol qator bitta;
 * `retired_at` qo'yilsa keyingi startda yangi kalit yaratiladi va qurilmalar
 * ilova ochilganda qayta obuna bo'ladi.
 */
@Entity({ name: 'web_push_vapid_keys' })
@Index('UQ_WEB_PUSH_VAPID_ACTIVE', ['app_env'], {
  unique: true,
  where: '"retired_at" IS NULL',
})
export class WebPushVapidKey {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  app_env!: string;

  /** base64url, brauzerga beriladi (`applicationServerKey`). */
  @Column({ type: 'text' })
  public_key!: string;

  @Column({ type: 'text' })
  private_key_enc!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  created_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  retired_at!: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  retired_reason!: string | null;
}
