import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  IsNotificationType,
  NotificationCategory,
  NotificationChannel,
  NotificationPriority,
} from '@app/common';

/**
 * (2026-12-19 tekshiruv FE-8) Qo'lda yuboriladigan bildirishnoma havolasi — faqat ilova ichidagi yo'l:
 * `/` bilan boshlanadi, keyin `/` yoki `\` emas (protokolsiz begona sayt), bo'shliqsiz. Frontend
 * `toInAppLink` bilan bir xil qoida.
 */
export const IN_APP_LINK = /^\/(?![/\\])\S*$/;

/**
 * (WIsb9Ytq) `scheduled_at` — ISO + ANIQ zona: brauzer mahalliy vaqti
 * zonasiz yuborilsa serverda boshqa zona deb o'qilardi (taqiq oynasi 5 soat
 * siljiydi). notification-service ham shuni tekshiradi (RMQ yo'li).
 */
export const SCHEDULED_AT_ZONE_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;
export const SCHEDULED_AT_ZONE_MESSAGE =
  "scheduled_at: vaqt zonasi bilan bo'lishi kerak (masalan 2026-10-20T09:00:00+05:00 yoki ...Z)";

const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true'
    ? true
    : value === false || value === 'false'
      ? false
      : value;

/**
 * (W8aerwL6) Mijoz segmenti — buyurtmalar bo'yicha (order-service). Faqat
 * mijozlarga qo'llanadi va `include_customers: true` bilan birga beriladi.
 */
export class AudienceSegmentDto {
  @ApiPropertyOptional({ example: '5', description: 'Buyurtma hududi' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  region_id?: string;

  @ApiPropertyOptional({ example: '41', description: 'Buyurtma tumani' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  district_id?: string;

  @ApiPropertyOptional({ example: '12', description: 'Market' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  market_id?: string;

  @ApiPropertyOptional({
    example: '2026-09-01',
    description: 'Oxirgi buyurtma shu sanadan keyin',
  })
  @IsOptional()
  @IsDateString()
  last_order_from?: string;

  @ApiPropertyOptional({
    example: '2026-10-01',
    description: 'Oxirgi buyurtma shu sanadan oldin ("uxlab qolgan" mijozlar)',
  })
  @IsOptional()
  @IsDateString()
  last_order_to?: string;

  @ApiPropertyOptional({ example: 2, description: 'Kamida shuncha buyurtma' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  min_orders?: number;

  /** (ebSV5oyP) Buyurtmalar soni oralig'i "dan–gacha" — yuqori chegara. */
  @ApiPropertyOptional({
    example: 10,
    description: "Ko'pi bilan shuncha buyurtma",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  max_orders?: number;
}

/** (W8aerwL6) Nishon maydonlari — dispatch, preview va kampaniya uchun umumiy. */
export class AudienceTargetFieldsDto {
  @ApiPropertyOptional({
    example: ['courier', 'superadmin'],
    description:
      "Rollar. `superadmin` ham bo'ladi; `customer` — faqat include_customers bilan",
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  roles?: string[];

  @ApiPropertyOptional({
    example: false,
    description: 'Barcha xodimlar (superadmin ham), mijozsiz',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  broadcast?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      'Mijozlarni ham nishonlash — segment YOKI confirm_all_customers bilan (aks holda 400)',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  include_customers?: boolean;

  @ApiPropertyOptional({
    example: false,
    description: 'Segmentsiz BARCHA mijozlarga — aniq tasdiq',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  confirm_all_customers?: boolean;

  @ApiPropertyOptional({ type: AudienceSegmentDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => AudienceSegmentDto)
  segment?: AudienceSegmentDto;
}

/** `POST /notifications/audience/preview` — hech narsa yuborilmaydi. */
export class AudiencePreviewRequestDto extends AudienceTargetFieldsDto {
  @ApiPropertyOptional({ example: '42' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  recipient_id?: string;

  @ApiPropertyOptional({ example: ['42', '43'] })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(5000)
  @Matches(/^\d+$/, { each: true })
  recipient_ids?: string[];

  /** (ebSV5oyP #6) 20 tagacha namuna, telefon MASKALANGAN (`***7434`). */
  @ApiPropertyOptional({
    example: true,
    description: '`sample`: ≤20 qator { id, role, phone: "***7434" }',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  with_sample?: boolean;

  /** (ebSV5oyP #7) Saqlangan segment sharti bilan sanash. */
  @ApiPropertyOptional({ example: '3' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  audience_segment_id?: string;
  /**
   * (9D1Gl9MS) Kampaniya kanallari — `sms` bo'lsa javobda `sms` bloki:
   * rozilik bo'yicha bo'linish va taxminiy narx (hech narsa yuborilmaydi).
   */
  @ApiPropertyOptional({
    enum: [
      NotificationChannel.IN_APP,
      NotificationChannel.REALTIME,
      NotificationChannel.PUSH,
      NotificationChannel.SMS,
    ],
    isArray: true,
    example: ['in_app', 'sms'],
  })
  @IsOptional()
  @IsArray()
  @IsIn(
    [
      NotificationChannel.IN_APP,
      NotificationChannel.REALTIME,
      NotificationChannel.PUSH,
      NotificationChannel.SMS,
    ],
    { each: true },
  )
  channels?: NotificationChannel[];

  /** (9D1Gl9MS) SMS bo'laklari/narxi uchun — kampaniya `title` (+ `body`). */
  @ApiPropertyOptional({ example: 'Yangi tarif' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  @ApiPropertyOptional({ example: '1-noyabrdan yangi tariflar amal qiladi.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  body?: string;
}

/**
 * `POST /notifications/audience/segments` (ebSV5oyP #7) — nishon SHARTI
 * nom bilan saqlanadi (aniq id'lar/telefonlar emas).
 */
export class CreateAudienceSegmentRequestDto extends AudienceTargetFieldsDto {
  @ApiProperty({ example: 'Toshkent — faol mijozlar (3–10 buyurtma)' })
  @IsString()
  @MaxLength(120)
  @Matches(/\S/)
  name!: string;

  @ApiPropertyOptional({ example: 'Oxirgi oyda buyurtma berganlar' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

/** (9D1Gl9MS) SMS ham — kampaniyada doim reklama (rozilik, 18:00–09:00, kvota). */
const CAMPAIGN_CHANNELS = [
  NotificationChannel.IN_APP,
  NotificationChannel.REALTIME,
  NotificationChannel.PUSH,
  NotificationChannel.SMS,
] as const;

/**
 * `POST /notifications/campaigns` (xHPdpj0W) — darhol 202 `{ campaign_id }`.
 * Idempotency-Key sarlavhasi (yoki `idempotency_key`) MAJBURIY.
 */
export class CreateNotificationCampaignRequestDto extends AudienceTargetFieldsDto {
  @ApiProperty({
    example: 'marketing.manual',
    description: 'GET /notifications/types katalogidan (yoki `x.` prefiksli)',
  })
  @IsString()
  @MaxLength(120)
  @IsNotificationType()
  type!: string;

  @ApiPropertyOptional({ enum: NotificationCategory })
  @IsOptional()
  @IsEnum(NotificationCategory)
  category?: NotificationCategory;

  @ApiPropertyOptional({ enum: NotificationPriority })
  @IsOptional()
  @IsEnum(NotificationPriority)
  priority?: NotificationPriority;

  @ApiProperty({ example: 'Yangi tarif' })
  @IsString()
  @MaxLength(255)
  title!: string;

  @ApiPropertyOptional({ example: '1-noyabrdan yangi tariflar amal qiladi.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  body?: string;

  @ApiPropertyOptional({ example: { promo: 'nov' } })
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;

  @ApiPropertyOptional({
    example: '/tariffs',
    description:
      "Faqat ilova ichidagi yo'l: `/` bilan boshlanadi, `//` yoki `/\\` emas, bo'shliqsiz (qo'ng'iroqcha va quti boshqasini ochmaydi).",
  })
  // Bo'sh satr — havolasiz (avvalgidek 400 emas).
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(512)
  // (2026-12-19 tekshiruv FE-8) `https://…` yoki `orders/1` — 404 yoki begona sayt. Ichki
  // servislar notification-service DTO'si orqali yuboradi — ular bu qoidaga tushmaydi.
  @Matches(IN_APP_LINK, {
    message: "Havola ilova ichidagi yo'l bo'lsin, masalan /orders",
  })
  link?: string;

  @ApiPropertyOptional({
    enum: CAMPAIGN_CHANNELS,
    isArray: true,
    example: ['in_app', 'realtime'],
    description:
      "in_app / realtime / push / sms. SMS — DOIM reklama: faqat roziligi borlarga (yo'q — sms: skipped, sms_reason: no_consent), 18:00–09:00 da yuborilmaydi (09:00 ga suriladi), bekor qilish havolasi qo'shiladi, kunlik kvota (SMS_DAILY_CAP); auditoriya SMS_MAX_FANOUT dan katta — 400; SMS o'chiq / opt-out sozlanmagan — 409",
  })
  @IsOptional()
  @IsArray()
  @IsIn(CAMPAIGN_CHANNELS, { each: true })
  channels?: NotificationChannel[];

  @ApiPropertyOptional({
    example: ['42', '43'],
    description:
      'Aniq ro‘yxat — roles/broadcast/include_customers bilan birga EMAS',
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(5000)
  @Matches(/^\d+$/, { each: true })
  recipient_ids?: string[];

  @ApiPropertyOptional({
    example: '2026-10-20T09:00:00+05:00',
    description:
      "Rejalashtirish (≤90 kun), ISO + ANIQ zona (Toshkent: +05:00 yoki Z). Zonasiz — 400. Berilmasa — darhol. Reklama (marketing) 18:00–09:00 (NOTIF_PROMO_QUIET_HOURS) oralig'iga tushsa — oyna tugashiga suriladi",
  })
  @IsOptional()
  @IsDateString()
  @Matches(SCHEDULED_AT_ZONE_RE, { message: SCHEDULED_AT_ZONE_MESSAGE })
  scheduled_at?: string;

  @ApiPropertyOptional({
    example: 'b4f1c2e0-campaign-1',
    description: 'Idempotency-Key sarlavhasi o‘rniga (sarlavha ustun)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotency_key?: string;
}

/**
 * (WIsb9Ytq) `GET /notifications/campaigns/schedule-policy` — DatePicker
 * uchun qoida va ixtiyoriy vaqt tekshiruvi (hech narsa yaratilmaydi).
 */
export class CampaignSchedulePolicyQueryDto {
  @ApiPropertyOptional({
    example: '2026-10-20T19:30:00+05:00',
    description: 'Tekshiriladigan vaqt (ISO + zona)',
  })
  @IsOptional()
  @IsDateString()
  @Matches(SCHEDULED_AT_ZONE_RE, { message: SCHEDULED_AT_ZONE_MESSAGE })
  scheduled_at?: string;

  @ApiPropertyOptional({
    example: 'marketing.manual',
    description: 'Tur — kategoriyasi katalogdan (marketing = reklama)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @IsNotificationType()
  type?: string;

  @ApiPropertyOptional({ enum: NotificationCategory })
  @IsOptional()
  @IsEnum(NotificationCategory)
  category?: NotificationCategory;
}

/** (H7kpCman) `GET .../campaigns/:id/undelivered` sahifasi. */
export class CampaignUndeliveredQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ListNotificationCampaignsQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    enum: ['draft', 'queued', 'running', 'done', 'failed', 'cancelled'],
  })
  @IsOptional()
  @IsIn(['draft', 'queued', 'running', 'done', 'failed', 'cancelled'])
  status?: string;

  @ApiPropertyOptional({
    enum: ['scheduled', 'sending', 'sent', 'failed', 'cancelled'],
    description:
      "(WIsb9Ytq) Ro'yxat holati: rejalashtirilgan / yuborilmoqda / yuborilgan / xato / bekor qilingan. `status` bilan birga emas",
  })
  @IsOptional()
  @IsIn(['scheduled', 'sending', 'sent', 'failed', 'cancelled'])
  state?: string;
}

/**
 * (fb4qy6bd) GET /notifications/campaigns (data.items[]) va
 * /campaigns/:id — rejalashtirish maydonlari (asosiylari; to'liq javobda
 * progress, holat va boshqa maydonlar ham bor).
 */
export class NotificationCampaignScheduleFieldsDto {
  @ApiProperty({ example: '7' })
  id!: string;

  @ApiProperty({
    enum: ['scheduled', 'sending', 'sent', 'failed', 'cancelled'],
    example: 'scheduled',
  })
  display_status!: string;

  @ApiProperty({
    nullable: true,
    example: '2026-10-21T04:00:00.000Z',
    description: 'Haqiqiy yuborish lahzasi (surilgan bo‘lsa — surilgani)',
  })
  scheduled_at!: string | null;

  @ApiProperty({ nullable: true, example: '2026-10-21T09:00:00+05:00' })
  scheduled_at_tashkent!: string | null;

  @ApiProperty({
    nullable: true,
    example: '2026-10-20T14:00:00.000Z',
    description:
      '(fb4qy6bd) Admin so‘ragan lahza: belgilangan vaqt (surilishdan OLDIN) yoki darhol bo‘lsa yaratilgan lahza. Eski kampaniyalarda null.',
  })
  requested_at!: string | null;

  @ApiProperty({ nullable: true, example: '2026-10-20T19:00:00+05:00' })
  requested_at_tashkent!: string | null;

  @ApiProperty({
    example: true,
    description:
      '(fb4qy6bd) Reklama tungi taqiq oynasi sababli scheduled_at surilganmi (eski kampaniyalarda false).',
  })
  quiet_hours_shifted!: boolean;

  @ApiProperty({ nullable: true, example: null })
  paused_until!: string | null;
}

/** (lkQiuyQu) Yetkazilmagan kanal: holat, xom sabab va sabab KODI. */
export class CampaignUndeliveredFailureDto {
  @ApiProperty({ example: 'push' })
  channel!: string;

  @ApiProperty({ example: 'failed' })
  status!: string;

  @ApiProperty({
    nullable: true,
    example: 'Received unexpected response code 410',
    description: 'Xom sabab (texnik matn) — UI da ko‘rsatilmaydi',
  })
  reason!: string | null;

  @ApiProperty({
    nullable: true,
    example: 'subscription_expired',
    description:
      "(lkQiuyQu) Sabab kodi — UI shu bo'yicha matn tanlaydi. Push: no_subscription, push_disabled, subscription_expired, payload_too_large, rate_limited, push_rejected, push_service_error, network_error, push_failed, online, quiet_hours, read, inactive, too_late, muted. Boshqa kanallar: `<kanal>_reason` kodi (bot_blocked, no_phone, ...) yoki null.",
  })
  reason_code!: string | null;
}

/** (lkQiuyQu) GET .../undelivered — `data.items[]` elementi. */
export class CampaignUndeliveredItemDto {
  @ApiProperty({
    example: '100',
    description: 'notifications.id / sms_outbox.id',
  })
  ref_id!: string;

  @ApiProperty({ nullable: true, example: '42' })
  recipient_id!: string | null;

  @ApiProperty({ nullable: true, example: 'Aziz Karimov' })
  name!: string | null;

  @ApiProperty({ nullable: true, example: 'courier' })
  role!: string | null;

  @ApiProperty({
    nullable: true,
    example: '***7434',
    description:
      '(lkQiuyQu) FAQAT maskalangan telefon (oxirgi 4 raqam) — bildirishnoma va SMS kampaniyasida; topilmasa null',
  })
  phone!: string | null;

  @ApiProperty({ type: [CampaignUndeliveredFailureDto] })
  failures!: CampaignUndeliveredFailureDto[];
}
