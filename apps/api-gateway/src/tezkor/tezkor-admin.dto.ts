import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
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
  CITY_CALENDAR_HOLIDAYS_MAX,
  CITY_FALLBACK_DISTANCE_M_MAX,
  CITY_FALLBACK_ITEMS_MAX,
  CITY_LABEL_FORMATS,
  CITY_SERVICE_AREA_NAME_MAX,
  CITY_SERVICE_LEVELS,
  CITY_SIZE_CLASSES,
  CITY_TARIFF_KM_MAX,
  CITY_TARIFF_STATUSES,
  TEZKOR_APPROVAL_REASON_MAX,
  TEZKOR_APPROVAL_REASON_MIN,
  type CityLabelFormat,
  type CityServiceLevel,
  type CitySizeClass,
  type CityTariffStatus,
} from '@app/common';
import { TezkorApprovalDto } from './tezkor.dto';
import { TezkorMarketQueryDto } from './tezkor-city.dto';

/**
 * Elchi Tezkor (BE-02 PR-C) — `/tezkor/admin/{tariffs,service-area,
 * fallback-distances,calendar,cutoff}`, yorliq va oluvchi qidiruvi DTO'lari.
 * Ma'noviy tekshiruv (tarif sxemasi, poligon, kalendar) — servisda
 * (`@app/common` `city-admin.contract`, `city-calendar`), bu yerda shakl.
 */

const ID_RE = /^[1-9]\d{0,18}$/;
const ID_MESSAGE = "id musbat butun son bo'lishi kerak";
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HHMM_MESSAGE = 'vaqt "HH:MM" ko‘rinishida (masalan "09:00")';

const TARIFF_PARAMS_EXAMPLE = {
  base_price: 15000,
  base_km: 3,
  per_km: 2000,
  min_price: 15000,
  max_distance_km: 40,
  size_m_surcharge: 5000,
  size_l_surcharge: 10000,
  express_coefficient: 1.5,
  cod_commission_pct: 0,
  late_cancel_fee: 5000,
  cancel_grace_minutes: 3,
  call_fee: 8000,
  straight_line_coefficient: 1.4,
  pickup_wait_free_minutes: 10,
  pickup_wait_per_minute: 500,
  pickup_wait_max_minutes: 30,
  dropoff_wait_free_minutes: 10,
  dropoff_wait_per_minute: 500,
  dropoff_wait_max_minutes: 30,
  return_fee: 10000,
  storage_free_days: 3,
  storage_fee_per_day: 2000,
  failed_delivery_pct: 50,
};

const TARIFF_PARAMS_DESCRIPTION =
  "Tarifning TO'LIQ parametrlari (qisman yangilash yo'q). Majburiy: `base_price`, `base_km`, `per_km`, `min_price`, `max_distance_km` (> 0, ≥ `base_km`), `size_m_surcharge`, `size_l_surcharge`, `express_coefficient` (1…10), `cod_commission_pct` (0…100), `late_cancel_fee`, `cancel_grace_minutes`, `call_fee`. Ixtiyoriy: `straight_line_coefficient` (1…10, sukut 1,4), kutish (`pickup_wait_*`, `dropoff_wait_*`: `_free_minutes`, `_per_minute`, `_max_minutes`), `return_fee`, `storage_free_days`, `storage_fee_per_day`, `failed_delivery_pct`, kuryer haqi (`courier_base_fee`, `courier_per_km`, `courier_empty_run_per_km`, `courier_express_share_pct`, `courier_wait_share_pct`, `courier_return_fee`, `courier_late_cancel_share_pct`, `courier_call_share_pct`, `courier_guaranteed_min_per_hour`). Pul — butun so'm 0…10 000 000; km 0…200; daqiqa/kun — butun; % 0…100. Noma'lum kalit — 400 `CITY_TARIFF_PARAMS_INVALID` (`field`).";

class TezkorReasonDto {
  @ApiProperty({
    example: 'Yanvardan yoqilg‘i narxi oshdi',
    minLength: TEZKOR_APPROVAL_REASON_MIN,
    maxLength: TEZKOR_APPROVAL_REASON_MAX,
  })
  @IsString()
  @MinLength(TEZKOR_APPROVAL_REASON_MIN, {
    message: `Sabab majburiy (kamida ${TEZKOR_APPROVAL_REASON_MIN} ta belgi)`,
  })
  @MaxLength(TEZKOR_APPROVAL_REASON_MAX)
  reason!: string;
}

// ─── tarif ───

export class TezkorTariffListQueryDto {
  @ApiPropertyOptional({ enum: CITY_TARIFF_STATUSES })
  @IsOptional()
  @IsIn(CITY_TARIFF_STATUSES)
  status?: CityTariffStatus;

  @ApiPropertyOptional({ example: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class TezkorTariffProposeRequestDto extends TezkorReasonDto {
  @ApiProperty({
    description: TARIFF_PARAMS_DESCRIPTION,
    example: TARIFF_PARAMS_EXAMPLE,
    type: 'object',
    additionalProperties: { type: 'number' },
  })
  @IsObject()
  params!: Record<string, unknown>;

  @ApiPropertyOptional({
    example: '2027-01-01T00:00:00+05:00',
    description:
      "Kuchga kirish vaqti (ISO, ko'pi bilan 90 kun keyin). Bo'sh — tasdiqlangan zahoti. Tasdiq bu vaqtdan kech bo'lsa — tasdiq vaqti.",
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  effective_from?: string;
}

export class TezkorTariffCalculateRequestDto {
  @ApiPropertyOptional({
    description:
      "Qoralama parametrlar (to'liq sxema, `POST /tezkor/admin/tariffs` bilan bir xil). Bo'sh bo'lsa — `tariff_version_id` yoki amaldagi tarif.",
    example: TARIFF_PARAMS_EXAMPLE,
    type: 'object',
    additionalProperties: { type: 'number' },
  })
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @ApiPropertyOptional({ example: '3', description: 'Mavjud versiya id' })
  @IsOptional()
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  tariff_version_id?: string;

  @ApiProperty({ example: 7.5, minimum: 0, maximum: CITY_TARIFF_KM_MAX })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(CITY_TARIFF_KM_MAX)
  distance_km!: number;

  @ApiPropertyOptional({ enum: CITY_SIZE_CLASSES, default: 'S' })
  @IsOptional()
  @IsIn(CITY_SIZE_CLASSES)
  size_class?: CitySizeClass;

  @ApiPropertyOptional({ enum: CITY_SERVICE_LEVELS, default: 'standard' })
  @IsOptional()
  @IsIn(CITY_SERVICE_LEVELS)
  service_level?: CityServiceLevel;

  @ApiPropertyOptional({
    example: 300000,
    description: 'Naqdda COD komissiyasi asosi (tovar summasi), so‘m',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  cod_amount?: number;
}

export class TezkorTariffVersionDto {
  @ApiProperty({ example: '3' })
  id!: string;

  @ApiProperty({ example: 3 })
  version!: number;

  @ApiProperty({ enum: CITY_TARIFF_STATUSES, example: 'pending' })
  status!: CityTariffStatus;

  @ApiProperty({ example: '2027-01-01T00:00:00.000Z' })
  effective_from!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'number' },
    example: TARIFF_PARAMS_EXAMPLE,
  })
  params!: Record<string, unknown>;

  @ApiPropertyOptional({ example: '12', nullable: true })
  approval_id!: string | null;

  @ApiPropertyOptional({ example: '5', nullable: true })
  created_by!: string | null;

  @ApiProperty({ example: '2026-12-23T07:00:00.000Z' })
  created_at!: string;

  @ApiProperty({ description: 'Hozir narx shu versiya bilan hisoblanadi' })
  is_active!: boolean;

  @ApiProperty({
    description: 'Tasdiqlangan, lekin `effective_from` hali kelmagan',
  })
  is_scheduled!: boolean;
}

class TezkorTariffListDataDto {
  @ApiPropertyOptional({ example: '2', nullable: true })
  active_tariff_version_id!: string | null;

  @ApiProperty({ type: [TezkorTariffVersionDto] })
  items!: TezkorTariffVersionDto[];
}

export class TezkorTariffListResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Tezkor tarif versiyalari' })
  message!: string;

  @ApiProperty({ type: TezkorTariffListDataDto })
  data!: TezkorTariffListDataDto;
}

export class TezkorTariffResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Tezkor tarif versiyasi' })
  message!: string;

  @ApiProperty({ type: TezkorTariffVersionDto })
  data!: TezkorTariffVersionDto;
}

class TezkorTariffProposeDataDto {
  @ApiProperty({ type: TezkorTariffVersionDto })
  tariff_version!: TezkorTariffVersionDto;

  @ApiProperty({ type: TezkorApprovalDto })
  approval!: TezkorApprovalDto;
}

export class TezkorTariffProposeResponseDto {
  @ApiProperty({ example: 201 })
  statusCode!: number;

  @ApiProperty({
    example: 'Tarif qoralamasi yaratildi — boshqa admin tasdiqlashi kerak',
  })
  message!: string;

  @ApiProperty({ type: TezkorTariffProposeDataDto })
  data!: TezkorTariffProposeDataDto;
}

class TezkorTariffCalculateDataDto {
  @ApiProperty({
    example: 24000,
    description: 'Jami (yetkazish + COD komissiyasi)',
  })
  fee!: number;

  @ApiProperty({ description: 'Masofa tarifdagi chegaradan uzun' })
  exceeds_max_distance!: boolean;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'Do‘kon narxidagi `breakdown` bilan bir xil tuzilma',
  })
  breakdown!: Record<string, unknown>;
}

export class TezkorTariffCalculateResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Tarif hisobi' })
  message!: string;

  @ApiProperty({ type: TezkorTariffCalculateDataDto })
  data!: TezkorTariffCalculateDataDto;
}

// ─── xizmat hududi ───

export class TezkorServiceAreaPutRequestDto {
  @ApiPropertyOptional({
    example: 'Toshkent',
    maxLength: CITY_SERVICE_AREA_NAME_MAX,
    description:
      'Hudud nomi (sukut «Toshkent»); shu nomdagi faol versiya almashadi',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(CITY_SERVICE_AREA_NAME_MAX)
  name?: string;

  @ApiProperty({
    description:
      "GeoJSON `Polygon` / `MultiPolygon` (yoki shunday `Feature`), `[lng, lat]`. Har halqa yopiq (birinchi = oxirgi), ≥ 4 nuqta, takrorsiz, o'zini kesmaydi, teshiklar tashqi halqa ichida; halqada ≤ 2000 nuqta, ≤ 512 KB. Xato — 400 `CITY_SERVICE_AREA_INVALID` (`field`).",
    example: {
      type: 'Polygon',
      coordinates: [
        [
          [69.1, 41.2],
          [69.4, 41.2],
          [69.4, 41.4],
          [69.1, 41.4],
          [69.1, 41.2],
        ],
      ],
    },
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  polygon!: Record<string, unknown>;

  @ApiPropertyOptional({
    example: 35,
    nullable: true,
    description:
      "Hudud bo'yicha masofa chegarasi, km (tarifdagidan kichigi amal qiladi)",
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.01)
  @Max(CITY_TARIFF_KM_MAX)
  max_distance_km?: number | null;

  @ApiPropertyOptional({ example: 'Sergeli qo‘shildi', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

// ─── zaxira masofa jadvali ───

export class TezkorFallbackDistanceItemDto {
  @ApiProperty({ example: '101' })
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  from_district_id!: string;

  @ApiProperty({ example: '105' })
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  to_district_id!: string;

  @ApiProperty({
    example: 8200,
    minimum: 1,
    maximum: CITY_FALLBACK_DISTANCE_M_MAX,
  })
  @IsInt()
  @Min(1)
  @Max(CITY_FALLBACK_DISTANCE_M_MAX)
  distance_m!: number;
}

export class TezkorFallbackDistancesPutRequestDto {
  @ApiProperty({
    type: [TezkorFallbackDistanceItemDto],
    description: `1…${CITY_FALLBACK_ITEMS_MAX} juftlik; takror juftlik — 400. Bor juftlik yangilanadi, yo'g'i qo'shiladi (o'chirish yo'q).`,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CITY_FALLBACK_ITEMS_MAX)
  @ValidateNested({ each: true })
  @Type(() => TezkorFallbackDistanceItemDto)
  items!: TezkorFallbackDistanceItemDto[];

  @ApiPropertyOptional({
    default: false,
    description:
      "true — teskari juftlik ham yoziladi (alohida berilmagan bo'lsa)",
  })
  @IsOptional()
  @IsBoolean()
  symmetric?: boolean;

  @ApiPropertyOptional({ example: 'Yandex o‘lchovidan', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class TezkorFallbackListQueryDto {
  @ApiPropertyOptional({
    example: '101',
    description: 'Shu tuman qatnashgan juftliklar',
  })
  @IsOptional()
  @IsString()
  @Matches(ID_RE, { message: ID_MESSAGE })
  district_id?: string;
}

// ─── kalendar va cut-off ───

export class TezkorCalendarDto {
  @ApiProperty({ example: '09:00', description: 'Ish boshlanishi (Toshkent)' })
  @IsString()
  @Matches(HHMM_RE, { message: HHMM_MESSAGE })
  work_start!: string;

  @ApiProperty({ example: '21:00', description: 'Ish tugashi (> work_start)' })
  @IsString()
  @Matches(HHMM_RE, { message: HHMM_MESSAGE })
  work_end!: string;

  @ApiProperty({
    example: [1, 2, 3, 4, 5, 6],
    type: [Number],
    description: '1 — dushanba … 7 — yakshanba; takrorsiz, kamida bitta',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  working_weekdays!: number[];

  @ApiProperty({
    example: ['2027-01-01', '2027-03-21'],
    type: [String],
    description: `Bayramlar "YYYY-MM-DD" (ko'pi bilan ${CITY_CALENDAR_HOLIDAYS_MAX}; bo'sh ro'yxat ham mumkin)`,
  })
  @IsArray()
  @ArrayMaxSize(CITY_CALENDAR_HOLIDAYS_MAX)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    each: true,
    message: 'sana "YYYY-MM-DD" ko‘rinishida',
  })
  holidays!: string[];
}

export class TezkorCalendarPutRequestDto extends TezkorReasonDto {
  @ApiProperty({ type: TezkorCalendarDto })
  @ValidateNested()
  @Type(() => TezkorCalendarDto)
  calendar!: TezkorCalendarDto;
}

export class TezkorCutoffDto {
  @ApiPropertyOptional({
    example: '18:00',
    nullable: true,
    description:
      'Standart buyurtma shu vaqtgacha (null — ish vaqti oxirigacha)',
  })
  @IsOptional()
  @IsString()
  @Matches(HHMM_RE, { message: HHMM_MESSAGE })
  standard_until?: string | null;

  @ApiPropertyOptional({
    example: '20:00',
    nullable: true,
    description: 'Tezkor buyurtma shu vaqtgacha (null — ish vaqti oxirigacha)',
  })
  @IsOptional()
  @IsString()
  @Matches(HHMM_RE, { message: HHMM_MESSAGE })
  express_until?: string | null;

  @ApiProperty({
    example: 60,
    minimum: 0,
    maximum: 1440,
    description: 'Olish nuqtasi kamida shuncha daqiqa ochiq bo‘lsin (standart)',
  })
  @IsInt()
  @Min(0)
  @Max(1440)
  standard_min_point_open_minutes!: number;

  @ApiPropertyOptional({
    example: 30,
    nullable: true,
    minimum: 0,
    maximum: 1440,
    description: 'Tezkor uchun (null — standart qiymati)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  express_min_point_open_minutes?: number | null;
}

export class TezkorCutoffPutRequestDto extends TezkorReasonDto {
  @ApiProperty({ type: TezkorCutoffDto })
  @ValidateNested()
  @Type(() => TezkorCutoffDto)
  cutoff!: TezkorCutoffDto;
}

// ─── yorliq va oluvchi qidiruvi ───

export class TezkorLabelQueryDto extends TezkorMarketQueryDto {
  @ApiPropertyOptional({
    enum: CITY_LABEL_FORMATS,
    default: 'a6',
    description: 'a6 — 105×148 mm; 58 / 80 — termoprinter lentasi kengligi, mm',
  })
  @IsOptional()
  @IsIn(CITY_LABEL_FORMATS, { message: 'format — a6, 58 yoki 80' })
  format?: CityLabelFormat;
}

export class TezkorLabelsQueryDto extends TezkorLabelQueryDto {
  @ApiProperty({
    example: '101,102,103',
    description: 'Vergul bilan buyurtma id’lari (ko‘pi bilan 50)',
  })
  @IsString()
  @Matches(/^[1-9]\d{0,18}(,[1-9]\d{0,18}){0,49}$/, {
    message: 'ids — vergul bilan 1…50 ta musbat id',
  })
  ids!: string;
}

export class TezkorRecipientLookupQueryDto extends TezkorMarketQueryDto {
  @ApiProperty({ example: '+998901234567' })
  @IsString()
  @MinLength(9)
  @MaxLength(20)
  phone!: string;
}

class TezkorRecipientLookupItemDto {
  @ApiProperty({ example: 'Aziza' })
  recipient_name!: string;

  @ApiProperty({ example: 'uz' })
  recipient_lang!: string;

  @ApiProperty({ example: 'Chilonzor 9-kvartal, 12-uy' })
  dropoff_address!: string;

  @ApiPropertyOptional({ nullable: true })
  dropoff_landmark!: string | null;

  @ApiPropertyOptional({ nullable: true })
  entrance!: string | null;

  @ApiPropertyOptional({ nullable: true })
  floor!: string | null;

  @ApiPropertyOptional({ nullable: true })
  apartment!: string | null;

  @ApiPropertyOptional({ nullable: true })
  intercom!: string | null;

  @ApiPropertyOptional({ example: 41.28, nullable: true })
  dropoff_lat!: number | null;

  @ApiPropertyOptional({ example: 69.2, nullable: true })
  dropoff_lng!: number | null;

  @ApiPropertyOptional({ example: '101', nullable: true })
  dropoff_district_id!: string | null;

  @ApiProperty({ example: '2026-12-20T09:15:00.000Z' })
  last_order_at!: string;
}

class TezkorRecipientLookupDataDto {
  @ApiProperty()
  found!: boolean;

  @ApiProperty({ type: [TezkorRecipientLookupItemDto] })
  items!: TezkorRecipientLookupItemDto[];
}

export class TezkorRecipientLookupResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Oldingi oluvchilar' })
  message!: string;

  @ApiProperty({ type: TezkorRecipientLookupDataDto })
  data!: TezkorRecipientLookupDataDto;
}

// ─── «Mening tovarlarim» (M-18) ───

export class TezkorProductListQueryDto extends TezkorMarketQueryDto {
  @ApiPropertyOptional({
    example: 'Pepsi',
    description: 'Nom / kod bo‘yicha qidiruv',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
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

export class TezkorProductFiscalPatchDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '06402001001000000',
    description: 'MXIK (IKPU) kodi — 17 ta raqam; `null` — tozalash',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{17}$/, { message: 'mxik_code — 17 ta raqam' })
  mxik_code?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '796',
    description: "O'lchov birligi kodi (≤ 16); `null` — tozalash",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,16}$/, {
    message: 'unit_code — 1…16 belgi (raqam, lotin harf, . _ -)',
  })
  unit_code?: string | null;

  @ApiPropertyOptional({
    example: 12,
    nullable: true,
    minimum: 0,
    maximum: 100,
    description: 'QQS stavkasi, %; `null` — tozalash',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  vat_rate?: number | null;

  @ApiPropertyOptional({ description: 'Markirovkali tovar' })
  @IsOptional()
  @IsBoolean()
  has_marking?: boolean;
}
