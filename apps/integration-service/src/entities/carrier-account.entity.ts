import { Column, Entity, Index } from 'typeorm';
import { BaseEntity, type CarrierStatusMap } from '@app/common';

/**
 * TASHQI YETKAZUVCHI (carrier) AKKAUNTI — Carrier API (`/carrier/*`) kaliti.
 *
 * Tashqi yetkazib beruvchi kompaniya Elchi'da BITTA KURIER sifatida ishlaydi:
 * bizning xodim buyurtmani shu kurierga biriktiradi, kompaniya posilka QR'ini
 * skanerlab `/carrier/*` orqali ma'lumot oladi va holatni yuboradi. Har so'rov
 * gateway'da `courier_user_id` nomidan (COURIER roli bilan) mavjud kurier
 * amallariga yo'naltiriladi — kassa, settlement va tracking oddiy kurierdagidek.
 *
 * ⚠️ PARTNER (`partners`) JADVALIDAN ATAYLAB ALOHIDA. Partner kaliti
 * buyurtma YARATADI (sun'iy SUPERADMIN requester bilan); carrier kaliti esa
 * faqat o'ziga biriktirilgan buyurtmalarni ko'radi. Bitta jadvalda bo'lsa,
 * carrier kaliti `/partner/*` ga ham o'tib ketish xavfi bo'lardi.
 *
 * Kalitning o'zi saqlanmaydi — faqat SHA-256 hash (parol kabi), yaratish va
 * rotatsiya javobida BIR MARTA ko'rsatiladi. Kontrakt: docs/public/CARRIER_API.md
 * (yashirin `rollback_enabled` — faqat ichki `docs/ops/carrier-rollback.md`).
 */
@Entity({ name: 'carrier_accounts' })
@Index('IDX_CARRIER_API_KEY_HASH', ['api_key_hash'], { unique: true })
@Index('IDX_CARRIER_ACTIVE', ['is_active'])
export class CarrierAccount extends BaseEntity {
  /** Tashqi kompaniya nomi (admin panel va audit uchun). */
  @Column({ type: 'varchar' })
  name!: string;

  /**
   * Bog'langan kurier — `identity_schema.admins.id` (role = courier).
   *
   * O'chirilmagan qatorlar orasida UNIQUE (migratsiyadagi qisman indeks
   * `IDX_CARRIER_COURIER_USER`): bitta kurier akkaunti ikki kompaniya
   * orasida bo'linmasin — aks holda biri ikkinchisining buyurtmasi va
   * kassasini ko'rardi.
   */
  @Column({ type: 'bigint' })
  courier_user_id!: string;

  /** API kalitning hash'i (kalitning o'zi saqlanmaydi). */
  @Column({ type: 'varchar', unique: true })
  api_key_hash!: string;

  /** Ixtiyoriy IP allowlist (bo'sh/null = cheklovsiz). */
  @Column({ type: 'jsonb', nullable: true })
  ip_allowlist!: string[] | null;

  @Column({ type: 'boolean', default: true })
  is_active!: boolean;

  /**
   * `POST /carrier/orders/:id/status` da `status: rollback` (yuborilgan
   * sold/cancelled ni `waiting` ga qaytarish) shu kompaniyaga ruxsatmi.
   *
   * SUKUT `false` (migratsiya 223, mavjud qatorlar ham): yangi kompaniyaga
   * ishonch paydo bo'lguncha rollback o'chiq — `rollback` NOMA'LUM status kabi
   * 400 bilan, hech qanday amalsiz rad etiladi. Admin `PATCH
   * /admin/carriers/:id { rollback_enabled }` bilan yoqadi. ⚠️ Kompaniyaga
   * berilgan hujjat va Swagger'da rollback YASHIRIN — yoqishdan oldin
   * `docs/ops/carrier-rollback.md` dagi ro'yxatni bajaring.
   */
  @Column({ type: 'boolean', default: false })
  rollback_enabled!: boolean;

  /**
   * Courier API «status lug'ati» (migratsiya 263): kompaniya qiymati (kichik
   * harf) → `sold | cancelled | rollback | ack`. `null` — standart lug'at
   * (`CARRIER_COURIER_STATUS_DEFAULTS`); saqlangan lug'at standartni TO'LIQ
   * almashtiradi. `rollback` qatori baribir `rollback_enabled` ni talab
   * qiladi. Har so'rovda qatordan o'qiladi (kesh yo'q).
   */
  @Column({ type: 'jsonb', nullable: true })
  status_map!: CarrierStatusMap | null;

  /**
   * «Skan bor, natija yo'q» Telegram ogohlantirishi yuborilgan Toshkent kuni
   * (`YYYY-MM-DD`) — kuniga bitta xabar (`CarrierActivityService`).
   */
  @Column({ type: 'date', nullable: true })
  no_result_alert_on!: string | null;
}
