import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { CarrierRequestKind } from '@app/common';

/**
 * CARRIER API SO'ROVLAR JURNALI (migratsiya 264) — kompaniya bizga nima
 * yuborganini admin panelda ko'rish uchun (7 kun).
 *
 * ⚠️ Shaxsiy ma'lumot YO'Q: tana, telefon, ism, QR, kalit yozilmaydi —
 * faqat yo'l naqshi, javob kodi va qisqa sabab
 * (`libs/common/src/integration/carrier-request-log.ts`).
 *
 * `BaseEntity` EMAS: jurnal qatori o'zgarmaydi va o'chirilmaydi (soft-delete
 * yo'q) — eskisi saqlanish muddati o'tgach jismonan o'chiriladi.
 */
@Entity({ name: 'carrier_request_logs' })
@Index('IDX_CARRIER_REQUEST_LOGS_ACCOUNT_CREATED', [
  'carrier_account_id',
  'createdAt',
])
@Index('IDX_CARRIER_REQUEST_LOGS_CREATED', ['createdAt'])
export class CarrierRequestLog {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @Column({ type: 'bigint' })
  carrier_account_id!: string;

  @Column({ type: 'varchar', length: 16 })
  kind!: CarrierRequestKind;

  @Column({ type: 'varchar', length: 10 })
  method!: string;

  @Column({ type: 'varchar', length: 200 })
  path!: string;

  @Column({ type: 'smallint' })
  status_code!: number;

  @Column({ type: 'varchar', length: 64, nullable: true })
  error_code!: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  message!: string | null;

  @Column({ type: 'integer', default: 0 })
  duration_ms!: number;
}
