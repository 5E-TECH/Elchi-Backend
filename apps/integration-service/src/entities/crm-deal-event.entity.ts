import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { CrmDealEventStatus } from '../crm/crm.types';

/**
 * CRM BITIMLARI JURNALI (migratsiya 270) — CRM sahifasidagi «Bitim keldi /
 * Buyurtma yaratildi / O'tkazib yuborildi» va «Buyurtma bo'lmagan bitimlar».
 *
 * BITTA BITIM — BITTA QATOR (`UNIQUE (integration_id, deal_id)`), oxirgi
 * natija bilan. Nega hodisa boshiga emas: amoCRM/Bitrix24 bitta bitim uchun
 * har bosqich va maydon o'zgarishida xabar yuboradi; hodisa jurnali shishib,
 * «telefon bo'sh» deb o'tkazilgan bitim tuzatilib buyurtmaga aylangandan
 * keyin ham ro'yxatda qolardi.
 *
 * Qoidalar (`CrmService.recordOutcome`):
 *  - `created` qatori boshqa natija bilan USTIGA YOZILMAYDI (bitim keyin
 *    boshqa bosqichlarga o'tadi — bu buyurtmani bekor qilmaydi);
 *  - `skipped` qatori `ignored` bilan almashtirilmaydi (operator ko'rishi
 *    kerak bo'lgan muammo yo'qolmasin).
 *
 * Saqlanish — 30 kun (`updatedAt` bo'yicha, `CrmScheduler`). `BaseEntity`
 * EMAS: soft-delete yo'q, eskisi jismonan o'chiriladi.
 */
@Entity({ name: 'crm_deal_events' })
@Index('UQ_CRM_DEAL_EVENTS_INTEGRATION_DEAL', ['integration_id', 'deal_id'], {
  unique: true,
})
@Index('IDX_CRM_DEAL_EVENTS_INTEGRATION_STATUS', [
  'integration_id',
  'status',
  'updatedAt',
])
@Index('IDX_CRM_DEAL_EVENTS_UPDATED', ['updatedAt'])
export class CrmDealEvent {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ type: 'bigint' })
  integration_id!: string;

  @Column({ type: 'varchar', length: 64 })
  deal_id!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  deal_name!: string | null;

  @Column({ type: 'varchar', length: 16 })
  status!: CrmDealEventStatus;

  /** `CrmSkipReason` (o'tkazilgan / e'tiborsiz qolgan bitimda). */
  @Column({ type: 'varchar', length: 48, nullable: true })
  reason!: string | null;

  /** Qisqa izoh (≤ 300) — masalan «Tuman «Qibray» Elchi'da moslanmagan». */
  @Column({ type: 'varchar', length: 300, nullable: true })
  detail!: string | null;

  /** Tuzatish uchun kontekst: `{ district_value, field_ref }` kabi. */
  @Column({ type: 'jsonb', nullable: true })
  meta!: Record<string, unknown> | null;

  @Column({ type: 'bigint', nullable: true })
  order_id!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  stage_id!: string | null;

  /** Oxirgi hodisa turi: `add` | `status` | `update` | `reprocess` | `retry`. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  event!: string | null;

  /** Necha marta ishlandi (qayta urinish orasini hisoblash uchun). */
  @Column({ type: 'int', default: 1 })
  attempts!: number;
}
