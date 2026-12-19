import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — admin xabaridan kassa amali
 * QORALAMASI. `telegram_ai_drafts` dan ALOHIDA: AI-buyurtma ishchisi
 * `parsing`/`creating` qatorlarini turini tekshirmay oladi.
 *
 *  - `parsing` → (`failed`) | `preview` → `confirming` → `done`; `cancelled`.
 *    `preview → confirming` shartli UPDATE — ikki marta bosish bitta yozuv;
 *  - `input` — matn + Telegram `file_id` (rasm baytlari SAQLANMAYDI);
 *  - `parse` — gateway `POST /finance/cash-assistant/parse` javobi (chek,
 *    tekshiruvlar, nomzodlar, ro'yxatlar);
 *  - `proposal` — tahrirlanadigan joriy qiymatlar (tasdiqda shu yuboriladi);
 *  - `receipt_id` — yuklangan chek (qayta urinishda qayta yuklanmaydi).
 * `expires_at` (24 soat) dan keyin soatlik tozalashda o'chiriladi.
 */
export type TelegramCashierDraftStatus =
  'parsing' | 'failed' | 'preview' | 'confirming' | 'done' | 'cancelled';

export interface TelegramCashierDraftInput {
  text?: string;
  file?: { file_id: string; mime: string } | null;
  /** (2026-12-17) Adminning asl xabari — karta unga javob (iqtibos) bo'ladi. */
  message_id?: number;
  /** (2026-12-19) Admin shu xabarga javob qilib yozgan — o'sha karta tuzatiladi. */
  reply_to?: number;
  /**
   * (2026-12-17) Albomdagi izohsiz rasm — Telegram izohni faqat birinchi
   * rasmga qo'yadi; kartada «kim / summani tekshiring» eslatmasi.
   */
  album?: boolean;
  /** (2026-12-18) Ovozli buyruq — fonda matnga aylantiriladi. */
  voice?: { file_id: string; mime: string; duration: number } | null;
  /**
   * Ovozdan olingan matn (bir marta; qayta urinishda STT qayta chaqirilmaydi).
   * Saqlangach `text` ham shu — tahlil oddiy matn yo'li bilan ketadi.
   */
  transcript?: string;
  /**
   * (ega 2026-12-18) Summasiz davom xabari («Barakashopga berdim») — ochiq
   * kartaga tuzatish: oldingi xabar matni (va cheki) bilan birga tahlil
   * qilinadi, oldingi karta yopiladi. Qayta urinishda qayta qidirilmaydi.
   */
  follow_up?: {
    of: string;
    text: string;
    file: { file_id: string; mime: string } | null;
    /** Oldingi kartada qo'lda tanlanganlari (karta, summa, kim…). */
    carry?: object | null;
  } | null;
}

@Entity({ name: 'telegram_cashier_drafts' })
@Index('IDX_TELEGRAM_CASHIER_DRAFTS_EXPIRES', ['expires_at'])
@Index('IDX_TELEGRAM_CASHIER_DRAFTS_STATUS', ['status', 'updated_at'])
export class TelegramCashierDraft {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'varchar', length: 64 })
  chat_id!: string;

  @Column({ type: 'bigint' })
  actor_user_id!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: TelegramCashierDraftStatus;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  input!: TelegramCashierDraftInput;

  @Column({ type: 'jsonb', nullable: true })
  parse!: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  proposal!: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  result!: Record<string, unknown> | null;

  @Column({ type: 'bigint', nullable: true })
  receipt_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  message_id!: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  error!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  worker_at!: Date | null;

  /** Fondagi tahlil da'vosi: kech natija yangi urinish ustidan yozilmaydi. */
  @Column({ type: 'uuid', nullable: true })
  worker_token!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;

  @Column({ type: 'timestamptz', default: () => "now() + interval '24 hours'" })
  expires_at!: Date;
}
