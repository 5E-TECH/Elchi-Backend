import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  CITY_COURIER_NOTE_MAX,
  CITY_FEE_PAYERS,
  CITY_GEO_SOURCES,
  CITY_MAX_DECLARED_VALUE,
  CITY_ON_FAIL_POLICIES,
  CITY_PILOT_PAYMENT_METHODS,
  CITY_RECIPIENT_LANGS,
  CITY_SERVICE_LEVELS,
  CITY_SIZE_CLASSES,
  CITY_STATUSES,
  PICKUP_POINT_WEEKDAYS,
} from '@app/common';

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon kabineti DTO'lari (`/tezkor/quote`,
 * `/tezkor/orders*`, `/tezkor/pickup-points*`, `/tezkor/drafts*`).
 * Global ValidationPipe `whitelist + forbidNonWhitelisted` — noma'lum maydon
 * 400. `market_id` tanada YO'Q (tokendan); 2+ marketli operator — `?market_id=`.
 */

const ID_RE = /^[1-9]\d{0,18}$/;
const ID_MESSAGE = "id musbat butun son bo'lishi kerak";

// ─── umumiy ───

export class TezkorMarketQueryDto {
  @ApiPropertyOptional({
    example: '12',
    description: 'Faqat 2+ marketli operator: doira ICHIDAN market tanlovi',
  })
  @IsOptional()
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  market_id?: string;
}

export class TezkorPointDto {
  @ApiProperty({ example: 41.311081 })
  @Type(() => Number)
  @IsLatitude()
  lat!: number;

  @ApiProperty({ example: 69.240562 })
  @Type(() => Number)
  @IsLongitude()
  lng!: number;
}

export class TezkorDropoffDto extends TezkorPointDto {
  @ApiProperty({ example: 'Chilonzor 9-kvartal, 12-uy' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  address!: string;

  @ApiPropertyOptional({ example: 'Makro yonida' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  landmark?: string;

  @ApiPropertyOptional({ example: '2' })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  entrance?: string;

  @ApiPropertyOptional({ example: '5' })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  floor?: string;

  @ApiPropertyOptional({ example: '27' })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  apartment?: string;

  @ApiPropertyOptional({ example: '27K' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  intercom?: string;

  @ApiPropertyOptional({ enum: CITY_GEO_SOURCES, default: 'pin' })
  @IsOptional()
  @IsIn(CITY_GEO_SOURCES)
  geo_source?: (typeof CITY_GEO_SOURCES)[number];
}

export class TezkorRecipientDto {
  @ApiProperty({ example: 'Aziza' })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  name!: string;

  @ApiProperty({ example: '+998901234567' })
  @IsString()
  @MaxLength(32)
  phone!: string;

  @ApiPropertyOptional({ example: '+998931234567' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone2?: string;

  @ApiPropertyOptional({ enum: CITY_RECIPIENT_LANGS, default: 'uz' })
  @IsOptional()
  @IsIn(CITY_RECIPIENT_LANGS)
  lang?: (typeof CITY_RECIPIENT_LANGS)[number];
}

export class TezkorRecipientPatchDto {
  @ApiPropertyOptional({ example: 'Aziza' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  name?: string;

  @ApiPropertyOptional({ example: '+998901234567' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @ApiPropertyOptional({
    example: '+998931234567',
    nullable: true,
    description: "Bo'sh satr — o'chirish",
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone2?: string;

  @ApiPropertyOptional({ enum: CITY_RECIPIENT_LANGS })
  @IsOptional()
  @IsIn(CITY_RECIPIENT_LANGS)
  lang?: (typeof CITY_RECIPIENT_LANGS)[number];
}

export class TezkorOrderItemDto {
  @ApiPropertyOptional({ example: '501', description: 'catalog mahsulot id' })
  @IsOptional()
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  product_id?: string;

  @ApiProperty({ example: 'Krossovka Nike, 42' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name!: string;

  @ApiProperty({ example: 1, minimum: 1, maximum: 10000 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  quantity!: number;

  @ApiProperty({ example: 350000, description: "Dona narxi, so'm" })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(CITY_MAX_DECLARED_VALUE)
  unit_price!: number;

  @ApiPropertyOptional({
    example: '06402001001000000',
    description:
      'MXIK (17 raqam). Naqd to‘lovda tovar qatori uchun majburiy (chek)',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{17}$/, { message: 'MXIK kodi 17 raqam' })
  mxik_code?: string;

  @ApiPropertyOptional({ example: '796', description: "O'lchov birligi kodi" })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  unit_code?: string;

  @ApiPropertyOptional({ example: 12, description: 'QQS, %' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  vat_rate?: number;

  @ApiPropertyOptional({ description: 'Markirovka kodi' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  marking_code?: string;

  @ApiPropertyOptional({
    default: false,
    description: 'Chegirma qatori (summa ayiriladi)',
  })
  @IsOptional()
  @IsBoolean()
  is_discount_line?: boolean;
}

// ─── narx ───

export class TezkorQuoteRequestDto {
  @ApiProperty({ example: '3', description: "Do'konning olish nuqtasi" })
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  pickup_point_id!: string;

  @ApiProperty({ type: TezkorPointDto })
  @ValidateNested()
  @Type(() => TezkorPointDto)
  dropoff!: TezkorPointDto;

  @ApiProperty({ enum: CITY_SIZE_CLASSES })
  @IsIn(CITY_SIZE_CLASSES)
  size_class!: (typeof CITY_SIZE_CLASSES)[number];

  @ApiPropertyOptional({ enum: CITY_SERVICE_LEVELS, default: 'standard' })
  @IsOptional()
  @IsIn(CITY_SERVICE_LEVELS)
  service_level?: (typeof CITY_SERVICE_LEVELS)[number];

  @ApiPropertyOptional({ enum: CITY_PILOT_PAYMENT_METHODS, default: 'cash' })
  @IsOptional()
  @IsIn(CITY_PILOT_PAYMENT_METHODS)
  payment_method?: 'cash' | 'prepaid';

  @ApiPropertyOptional({
    example: 350000,
    description: "Tovar summasi (naqdda COD komissiyasi asosi), so'm",
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  goods_total?: number;
}

// ─── buyurtma ───

export class TezkorCityOrderCreateDto {
  @ApiPropertyOptional({
    description:
      "`POST /tezkor/quote` javobidagi `quote_id` (15 daqiqa). Berilsa narx shu qotiriladi; eskirgan / mos emas — 409 `CITY_QUOTE_EXPIRED`. Berilmasa narx shu so'rovda hisoblanadi.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  quote_id?: string;

  @ApiProperty({ example: '3' })
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  pickup_point_id!: string;

  @ApiPropertyOptional({ enum: CITY_SERVICE_LEVELS, default: 'standard' })
  @IsOptional()
  @IsIn(CITY_SERVICE_LEVELS)
  service_level?: (typeof CITY_SERVICE_LEVELS)[number];

  @ApiProperty({ enum: CITY_SIZE_CLASSES })
  @IsIn(CITY_SIZE_CLASSES)
  size_class!: (typeof CITY_SIZE_CLASSES)[number];

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  is_food?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  is_fragile?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  keep_upright?: boolean;

  @ApiPropertyOptional({ default: false, description: 'Ochib ko‘rish mumkin' })
  @IsOptional()
  @IsBoolean()
  can_open?: boolean;

  @ApiPropertyOptional({ maxLength: CITY_COURIER_NOTE_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(CITY_COURIER_NOTE_MAX)
  courier_note?: string;

  @ApiPropertyOptional({ example: 'SH-1024', description: "Do'kondagi raqam" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  market_order_ref?: string;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @ApiProperty({ type: TezkorRecipientDto })
  @ValidateNested()
  @Type(() => TezkorRecipientDto)
  recipient!: TezkorRecipientDto;

  @ApiProperty({ type: TezkorDropoffDto })
  @ValidateNested()
  @Type(() => TezkorDropoffDto)
  dropoff!: TezkorDropoffDto;

  @ApiProperty({ enum: CITY_PILOT_PAYMENT_METHODS })
  @IsIn(CITY_PILOT_PAYMENT_METHODS)
  payment_method!: 'cash' | 'prepaid';

  @ApiProperty({ enum: CITY_FEE_PAYERS })
  @IsIn(CITY_FEE_PAYERS)
  fee_payer!: (typeof CITY_FEE_PAYERS)[number];

  @ApiPropertyOptional({
    example: 350000,
    description:
      "Faqat `prepaid`: e'lon qilingan qiymat (≤ 5 000 000). Naqdda — tovar summasi.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  declared_value?: number;

  @ApiPropertyOptional({
    enum: CITY_ON_FAIL_POLICIES,
    default: 'return_same_day',
  })
  @IsOptional()
  @IsIn(CITY_ON_FAIL_POLICIES)
  on_fail?: (typeof CITY_ON_FAIL_POLICIES)[number];

  @ApiProperty({
    example: true,
    description: 'Taqiqlangan tovar yo‘qligini tasdiqlash (majburiy `true`)',
  })
  @Equals(true, { message: 'Taqiqlangan tovar yo‘qligini tasdiqlang' })
  prohibited_confirmed!: true;

  @ApiProperty({ type: [TezkorOrderItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => TezkorOrderItemDto)
  items!: TezkorOrderItemDto[];
}

export class TezkorCityOrderListQueryDto extends TezkorMarketQueryDto {
  @ApiPropertyOptional({
    example: 'searching,assigned',
    description: `city_status (vergul bilan bir nechta): ${CITY_STATUSES.join(', ')}`,
  })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  status?: string;

  @ApiPropertyOptional({
    example: '2026-12-01',
    description: 'Toshkent sanasi',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from: YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to: YYYY-MM-DD' })
  to?: string;

  @ApiPropertyOptional({
    description:
      "Qidiruv: buyurtma raqami, oluvchi telefoni / ismi, do'kon raqami",
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  search?: string;

  @ApiPropertyOptional({ example: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class TezkorCityOrderUpdateDto {
  @ApiPropertyOptional({
    example: 2,
    description: "Ko'rilgan `version` (optimistik qulf); mos emas — 409",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expected_version?: number;

  @ApiPropertyOptional({ type: TezkorRecipientPatchDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => TezkorRecipientPatchDto)
  recipient?: TezkorRecipientPatchDto;

  @ApiPropertyOptional({
    type: TezkorDropoffDto,
    description:
      "Manzil (faqat tovar olinguncha). Narx o'zgarsa — `pending_change` (do'kon tasdiqlaydi)",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => TezkorDropoffDto)
  dropoff?: TezkorDropoffDto;

  @ApiPropertyOptional({ maxLength: CITY_COURIER_NOTE_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(CITY_COURIER_NOTE_MAX)
  courier_note?: string;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @ApiPropertyOptional({
    type: [TezkorOrderItemDto],
    description:
      'Tovar qatorlari (to‘liq ro‘yxat). Tovar olingach — faqat COD kamayadi (oshsa 400)',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => TezkorOrderItemDto)
  items?: TezkorOrderItemDto[];

  @ApiPropertyOptional({ maxLength: 1000, description: 'Tahrir sababi' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class TezkorCityOrderCancelDto {
  @ApiProperty({
    example: 'recipient_refused',
    description: 'Sabab kodi (majburiy)',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  reason_code!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;

  @ApiPropertyOptional({ example: 3 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expected_version?: number;
}

// ─── olish nuqtalari ───

export class TezkorPickupPointCreateDto {
  @ApiProperty({ example: 'Chilonzor filiali' })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  name!: string;

  @ApiProperty({ example: 'Chilonzor 1-kvartal, 5-uy' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  address!: string;

  @ApiProperty({ example: 41.285 })
  @Type(() => Number)
  @IsLatitude()
  lat!: number;

  @ApiProperty({ example: 69.204 })
  @Type(() => Number)
  @IsLongitude()
  lng!: number;

  @ApiPropertyOptional({ example: 'Korzinka yonida' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  landmark?: string;

  @ApiPropertyOptional({
    example: { mon: { open: '09:00', close: '18:00' }, sun: null },
    description: `Kunlar: ${PICKUP_POINT_WEEKDAYS.join(', ')}; \`null\` / yo'q — yopiq. Bo'sh obyekt — soat ko'rsatilmagan.`,
  })
  @IsOptional()
  @IsObject()
  work_hours?: Record<string, unknown>;

  @ApiPropertyOptional({ example: 'Javohir' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  contact_name?: string;

  @ApiPropertyOptional({ example: '+998901112233' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  contact_phone?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class TezkorPickupPointUpdateDto {
  @ApiPropertyOptional({ example: 'Chilonzor filiali' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional({ description: '`lng` bilan birga' })
  @IsOptional()
  @Type(() => Number)
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional({ description: '`lat` bilan birga' })
  @IsOptional()
  @Type(() => Number)
  @IsLongitude()
  lng?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  landmark?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  work_hours?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(128)
  contact_name?: string;

  @ApiPropertyOptional({ description: "Bo'sh satr — o'chirish" })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  contact_phone?: string;

  @ApiPropertyOptional({
    description:
      "`false` — o'chirib qo'yish (faol buyurtma bo'lsa 409 `ACTIVE_ORDERS_EXIST`)",
  })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class TezkorPickupPointListQueryDto extends TezkorMarketQueryDto {
  @ApiPropertyOptional({
    default: false,
    description: "O'chirib qo'yilganlar ham",
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}

// ─── qoralamalar ───

export class TezkorDraftBodyDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      "Qoralama — `POST /tezkor/orders` tanasining istalgan qismi (≤ 32 KB). Yuborishda (`submit`) to'liq tekshiriladi.",
  })
  @IsObject()
  payload!: Record<string, unknown>;
}

export class TezkorDraftSubmitDto {
  @ApiPropertyOptional({
    description: 'Yangi `quote_id` (qoralamadagini almashtiradi)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  quote_id?: string;
}

export class TezkorDraftListQueryDto extends TezkorMarketQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
