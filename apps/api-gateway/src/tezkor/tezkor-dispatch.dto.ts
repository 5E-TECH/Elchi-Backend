import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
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
  COURIER_LOCATION_PERMISSIONS,
  SERVICE_SWITCH_DURATION_MAX_MINUTES,
  SERVICE_SWITCH_DURATION_MIN_MINUTES,
  SERVICE_SWITCH_PUBLIC_TEXT_KEYS,
  SERVICE_SWITCH_REASON_MAX,
  SERVICE_SWITCH_REASON_MIN,
  SERVICE_SWITCH_SCOPES,
  TEZKOR_GPS_BATCH_MAX_POINTS,
} from '@app/common';

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer ilovasi (smena, preflight, GPS) va
 * dispetcher paneli (pauza kalitlari) DTO'lari. Global ValidationPipe
 * `whitelist + forbidNonWhitelisted` — noma'lum maydon 400. `courier_id`
 * tanada YO'Q (tokendan).
 */

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const APP_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const ID_RE = /^[1-9]\d{0,18}$/;

// ─── kuryer: preflight va smena ───

export class TezkorCourierPreflightDto {
  @ApiProperty({
    example: 'a1b2c3d4e5f60718',
    description: 'Qurilma identifikatori (ilova bergan barqaror id)',
  })
  @IsString()
  @Matches(DEVICE_ID_RE, { message: "device_id noto'g'ri" })
  device_id!: string;

  @ApiProperty({ example: '1.4.2', description: 'Ilova versiyasi `x.y.z`' })
  @IsString()
  @Matches(APP_VERSION_RE, { message: 'app_version — x.y.z' })
  app_version!: string;

  @ApiProperty({ enum: COURIER_LOCATION_PERMISSIONS, example: 'always' })
  @IsIn(COURIER_LOCATION_PERMISSIONS)
  location_permission!: (typeof COURIER_LOCATION_PERMISSIONS)[number];

  @ApiProperty({ example: true })
  @IsBoolean()
  gps_enabled!: boolean;

  @ApiPropertyOptional({
    example: 12.5,
    nullable: true,
    description: 'Joriy GPS aniqligi, m (noma’lum — null)',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100_000)
  gps_accuracy_m?: number | null;

  @ApiProperty({ example: true })
  @IsBoolean()
  notifications_enabled!: boolean;

  @ApiProperty({
    example: true,
    description: 'Ilova batareya optimallashtirishdan chiqarilgan',
  })
  @IsBoolean()
  battery_optimization_disabled!: boolean;

  @ApiPropertyOptional({
    example: true,
    nullable: true,
    description: 'Avtoishga tushirish (faqat ogohlantirish)',
  })
  @IsOptional()
  @IsBoolean()
  autostart_enabled?: boolean | null;

  @ApiProperty({ example: 76, minimum: 0, maximum: 100 })
  @IsInt()
  @Min(0)
  @Max(100)
  battery_pct!: number;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  is_charging?: boolean;

  @ApiProperty({
    example: false,
    description: 'Ilova aniqlagan soxta joylashuv (mock)',
  })
  @IsBoolean()
  mock_location!: boolean;
}

export class TezkorCourierShiftStartDto {
  @ApiProperty({
    example: 'a1b2c3d4e5f60718',
    description: 'Preflight o‘tgan qurilma',
  })
  @IsString()
  @Matches(DEVICE_ID_RE, { message: "device_id noto'g'ri" })
  device_id!: string;

  @ApiPropertyOptional({ example: '1.4.2' })
  @IsOptional()
  @IsString()
  @Matches(APP_VERSION_RE, { message: 'app_version — x.y.z' })
  app_version?: string;
}

// ─── kuryer: GPS paket ───

/**
 * Nuqta tarkibi faqat turi bo'yicha tekshiriladi: chegaradan tashqari
 * qiymatlar (koordinata, aniqlik, vaqt) butun paketni 400 qilmaydi —
 * servis o'sha nuqtani `rejected` ga sanaydi, ilova uni tashlaydi.
 */
export class TezkorCourierLocationPointDto {
  @ApiProperty({ example: 41.311081 })
  @IsNumber()
  lat!: number;

  @ApiProperty({ example: 69.240562 })
  @IsNumber()
  lng!: number;

  @ApiPropertyOptional({ example: 8.5, description: 'Aniqlik, m' })
  @IsOptional()
  @IsNumber()
  accuracy_m?: number;

  @ApiPropertyOptional({ example: 4.2, description: 'Tezlik, m/s' })
  @IsOptional()
  @IsNumber()
  speed?: number;

  @ApiPropertyOptional({ example: 71, description: 'Batareya, %' })
  @IsOptional()
  @IsNumber()
  battery?: number;

  @ApiProperty({
    example: '2026-12-23T09:15:30.000Z',
    description: 'Qurilma vaqti (ISO 8601) — nuqta yozilgan lahza',
  })
  @IsISO8601({ strict: true })
  device_time!: string;

  @ApiPropertyOptional({
    example: false,
    description: 'Qurilma aniqlagan soxta joylashuv',
  })
  @IsOptional()
  @IsBoolean()
  is_mock?: boolean;

  @ApiPropertyOptional({
    example: false,
    description: 'Oflayn navbatdan qayta yuborilgan',
  })
  @IsOptional()
  @IsBoolean()
  offline?: boolean;
}

export class TezkorCourierLocationsDto {
  @ApiProperty({
    type: [TezkorCourierLocationPointDto],
    maxItems: TEZKOR_GPS_BATCH_MAX_POINTS,
    description: `≤ ${TEZKOR_GPS_BATCH_MAX_POINTS} ta nuqta (har 15 s; oflayn navbat — bir necha paket)`,
  })
  @IsArray()
  @ArrayMaxSize(TEZKOR_GPS_BATCH_MAX_POINTS)
  @ValidateNested({ each: true })
  @Type(() => TezkorCourierLocationPointDto)
  points!: TezkorCourierLocationPointDto[];
}

// ─── dispetcher: pauza kalitlari (DP-07) ───

export class TezkorSwitchListQueryDto {
  @ApiPropertyOptional({
    enum: ['active', 'all'],
    default: 'active',
    description: '`active` — hozir amaldagilar; `all` — oxirgilari',
  })
  @IsOptional()
  @IsIn(['active', 'all'])
  status?: 'active' | 'all';

  @ApiPropertyOptional({ example: 50, minimum: 1, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class TezkorSwitchCreateDto {
  @ApiProperty({ enum: SERVICE_SWITCH_SCOPES, example: 'all' })
  @IsIn(SERVICE_SWITCH_SCOPES)
  scope!: (typeof SERVICE_SWITCH_SCOPES)[number];

  @ApiPropertyOptional({
    example: '12',
    description: 'Faqat `scope = district` uchun majburiy',
  })
  @IsOptional()
  @IsString()
  @Matches(ID_RE, { message: "district_id musbat butun son bo'lishi kerak" })
  district_id?: string;

  @ApiProperty({
    example: 'Kuryerlar yetishmayapti — 30 daqiqaga',
    description: 'Ichki sabab (faqat xodimlarga; do‘konga ko‘rinmaydi)',
  })
  @IsString()
  @MinLength(SERVICE_SWITCH_REASON_MIN)
  @MaxLength(SERVICE_SWITCH_REASON_MAX)
  reason_internal!: string;

  @ApiProperty({
    enum: SERVICE_SWITCH_PUBLIC_TEXT_KEYS,
    example: 'high_demand',
    description: 'Do‘kon bannerida ko‘rinadigan umumiy matn kaliti',
  })
  @IsIn(SERVICE_SWITCH_PUBLIC_TEXT_KEYS)
  public_text_key!: string;

  @ApiPropertyOptional({
    example: 30,
    minimum: SERVICE_SWITCH_DURATION_MIN_MINUTES,
    maximum: SERVICE_SWITCH_DURATION_MAX_MINUTES,
    description: 'Berilsa — pauza shuncha daqiqadan keyin o‘zi tugaydi',
  })
  @IsOptional()
  @IsInt()
  @Min(SERVICE_SWITCH_DURATION_MIN_MINUTES)
  @Max(SERVICE_SWITCH_DURATION_MAX_MINUTES)
  duration_minutes?: number;
}

export class TezkorSwitchEndDto {
  @ApiPropertyOptional({ example: 'Kuryerlar yetarli' })
  @IsOptional()
  @IsString()
  @MaxLength(SERVICE_SWITCH_REASON_MAX)
  note?: string;
}
