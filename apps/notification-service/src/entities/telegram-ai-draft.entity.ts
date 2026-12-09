import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type TelegramAiDraftStatus =
  | 'parsing'
  | 'failed'
  | 'empty'
  | 'preview'
  | 'creating'
  | 'created'
  | 'cancelled';

/** Operator yuborgan kirish (rasm baytlari emas — faqat Telegram file_id). */
export interface TelegramAiDraftInput {
  text?: string;
  files?: Array<{ file_id: string; mime?: string | null }>;
  /** BOT ICHKI holati (AI chiqishi EMAS) — `TelegramAiDraftMeta`. */
  meta?: TelegramAiDraftMeta;
}

/**
 * Qoralama darajasidagi bot holati (`input` jsonb ichida — migratsiyasiz).
 * Faqat bot yozadi; ai-parse javobidan HECH QACHON to'ldirilmaydi.
 */
export interface TelegramAiDraftMeta {
  /** Qoralamani boshlagan aktor roli (`market` / `market_operator`). */
  role?: string;
  /** Market: tanlanadigan operatorlar (`GET /market-operators/selectable`). */
  operators?: Array<{ id: string; name: string }>;
  /** Marketdagi tanlanadigan operatorlar soni (ro'yxat cheklangan). */
  operators_total?: number;
  /** Odam «🎧 Operator» da tanlagan operator (faqat market). */
  operator_id?: string | null;
  operator_name?: string | null;
  /**
   * Server «Operator telefon raqami majburiy» dedi — keyingi «✅» aktor
   * profil raqamini `operator_phone` qilib yuboradi (bir marta qayta).
   */
  operator_phone_needed?: boolean;
  /**
   * Aktor profili keshi (`GET /auth/my-profile` muvaffaqiyatli bo'lsa,
   * qoralama bo'yicha): o'z raqami (normallashgan) va market sozlamasi
   * «raqam majburiy, doimiy raqam yo'q».
   */
  profile?: { phone: string | null; required: boolean } | null;
  /**
   * AI hamyon holati (ega 2026-12-06) — SERVER javobidan (`ai-parse`
   * `wallet`, LLM chiqishi emas): preview ostidagi balans / legacy qatori.
   * O'qishda `walletInfoOf` bilan tekshiriladi.
   */
  wallet?: Record<string, unknown> | null;
  /**
   * Ketma-ket xabarlarni yig'ish (forward / albom / bo'lib yuborilgan
   * buyurtma): `true` — qoralama hali yangi xabar qabul qiladi (ishchi
   * olganda o'chiriladi).
   */
  collecting?: boolean;
  /**
   * Yig'ilgan xabarlar: `u` — update_id (takrorni tanish), `m` — Telegram
   * message_id (tartib), `t` — xabar matni / izohi. `input.text` — shu
   * qismlarning `m` tartibidagi birikmasi.
   */
  parts?: TelegramAiDraftPart[];
  /**
   * Kartalar guruhi (ega 2026-12-09, Beepost kabi — har buyurtma alohida
   * karta, pastda umumiy xulosa): guruh boshidagi kartaning id'si. Bitta
   * qoralama = bitta buyurtma kartasi.
   */
  batch?: string;
  /** Guruh boshi (`id === batch`): xulosa xabarining message_id si. */
  summary_id?: string | null;
  /**
   * Karta chiqqan tahlildagi buyurtmalar soni («Buyurtma 2/3»). Bir nechta
   * buyurtmali tahlil bo'linganda qo'yiladi.
   */
  of?: number;
  /** Bir nechta buyurtmali tahlil boshi: undan chiqqan kartalar (o'zi birinchi). */
  cards?: string[];
  /**
   * Ega 2026-12-09: market bot guruhi ulangan — buyurtmalar guruhda
   * tasdiqlanguncha `created` (ai-confirm `await_group_confirm`).
   * «✅ Yaratish» paytida aniqlanadi.
   */
  group_confirm?: boolean;
}

/** Yig'ilgan bitta xabar (`TelegramAiDraftMeta.parts`). */
export interface TelegramAiDraftPart {
  u: number;
  m: number;
  t: string;
  /** Xabarda telefon raqami bor — alohida buyurtma, alohida tahlil. */
  p?: 1;
}

/**
 * (e7KhaeOO) Botdagi AI buyurtma qoralamasi (migratsiya 128). PII bo'lishi
 * mumkin — `expires_at` dan keyin o'chiriladi (BotMaintenanceService).
 */
@Entity({ name: 'telegram_ai_drafts' })
@Index('IDX_TELEGRAM_AI_DRAFTS_EXPIRES', ['expires_at'])
export class TelegramAiDraft {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'varchar', length: 64 })
  chat_id!: string;

  @Column({ type: 'bigint' })
  actor_user_id!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: TelegramAiDraftStatus;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  input!: TelegramAiDraftInput;

  @Column({ type: 'uuid', nullable: true })
  ai_draft_id!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  orders!: unknown[] | null;

  @Column({ type: 'jsonb', nullable: true })
  results!: unknown[] | null;

  @Column({ type: 'bigint', nullable: true })
  message_id!: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  error!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at!: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at!: Date;

  @Column({ type: 'timestamptz', default: () => "now() + interval '24 hours'" })
  expires_at!: Date;
  /**
   * (BOT-3b, migratsiya 1716000000190) Fondagi ishchi AI ishini (parse /
   * confirm) qachon oldi. NULL — navbatda; 2 daqiqadan eski — tiklanadi.
   */
  @Column({ type: 'timestamptz', nullable: true })
  worker_at!: Date | null;

  /**
   * (BOT-3b) Da'vo tokeni — yakuniy yozuv `WHERE worker_token = <o'zi>`:
   * qotgan deb tiklangan yoki qayta urinilgan ishning kech natijasi
   * tashlanadi.
   */
  @Column({ type: 'uuid', nullable: true })
  worker_token!: string | null;
}
