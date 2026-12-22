import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  TEZKOR_APPROVAL_KINDS,
  TEZKOR_APPROVAL_PAGE_LIMIT_MAX,
  TEZKOR_APPROVAL_REASON_MAX,
  TEZKOR_APPROVAL_REASON_MIN,
  TEZKOR_APPROVAL_STATUSES,
  TEZKOR_SETTINGS_GROUPS,
  type TezkorApprovalKind,
  type TezkorApprovalStatus,
  type TezkorSettingsGroup,
} from '@app/common';

/**
 * Elchi Tezkor (BE-01) — `/tezkor/approvals*` va `/tezkor/admin/settings*`
 * so'rov/javob DTO'lari. Global ValidationPipe `whitelist +
 * forbidNonWhitelisted` — noma'lum maydon 400.
 */

// ─── So'rovlar ───

export class TezkorApprovalListQueryDto {
  @ApiPropertyOptional({ enum: TEZKOR_APPROVAL_STATUSES, example: 'pending' })
  @IsOptional()
  @IsIn(TEZKOR_APPROVAL_STATUSES)
  status?: TezkorApprovalStatus;

  @ApiPropertyOptional({ enum: TEZKOR_APPROVAL_KINDS })
  @IsOptional()
  @IsIn(TEZKOR_APPROVAL_KINDS)
  kind?: TezkorApprovalKind;

  @ApiPropertyOptional({
    example: 'tezkor_settings',
    description: 'Obyekt turi (masalan `tezkor_settings`)',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{0,31}$/, { message: "entity_type noto'g'ri" })
  entity_type?: string;

  @ApiPropertyOptional({
    example: 'pilot',
    description: 'Obyekt id (sozlamada — guruh nomi)',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_.:-]{1,64}$/, { message: "entity_id noto'g'ri" })
  entity_id?: string;

  @ApiPropertyOptional({ example: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({
    example: 20,
    minimum: 1,
    maximum: TEZKOR_APPROVAL_PAGE_LIMIT_MAX,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(TEZKOR_APPROVAL_PAGE_LIMIT_MAX)
  limit?: number;
}

export class TezkorApprovalRejectRequestDto {
  @ApiProperty({
    example: "Cut-off vaqti bilan kelishilmagan — qayta ko'rib chiqing",
    minLength: TEZKOR_APPROVAL_REASON_MIN,
    maxLength: TEZKOR_APPROVAL_REASON_MAX,
  })
  @IsString()
  @MinLength(TEZKOR_APPROVAL_REASON_MIN, {
    message: `Rad etish sababi majburiy (kamida ${TEZKOR_APPROVAL_REASON_MIN} ta belgi)`,
  })
  @MaxLength(TEZKOR_APPROVAL_REASON_MAX)
  reason!: string;
}

export class TezkorSettingsProposeRequestDto {
  @ApiProperty({
    description:
      "Guruhning TO'LIQ yangi qiymati (qisman yangilash yo'q). `pilot` — `{ hq_couriers_only: boolean }`; boshqa guruhlar sxemasi o'z epiklarida.",
    example: { hq_couriers_only: true },
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  payload!: Record<string, unknown>;

  @ApiProperty({
    example: 'Pilot: filial kuryerlarini ham qo‘shamiz',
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

// ─── Javoblar ───

export class TezkorApprovalDto {
  @ApiProperty({ example: '12' })
  id!: string;

  @ApiProperty({ enum: TEZKOR_APPROVAL_KINDS, example: 'settings_change' })
  kind!: TezkorApprovalKind;

  @ApiProperty({ example: 'tezkor_settings' })
  entity_type!: string;

  @ApiProperty({ example: 'pilot' })
  entity_id!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: {
      group: 'pilot',
      payload: { hq_couriers_only: false },
      base_version: 1,
    },
  })
  payload!: Record<string, unknown>;

  @ApiProperty({ example: 'Pilot kengaytiriladi' })
  reason!: string;

  @ApiProperty({ enum: TEZKOR_APPROVAL_STATUSES, example: 'pending' })
  status!: TezkorApprovalStatus;

  @ApiProperty({ example: '7' })
  requested_by!: string;

  @ApiPropertyOptional({ nullable: true, example: 'Ali Valiyev' })
  requested_by_name?: string | null;

  @ApiProperty({ example: '2026-12-22T09:00:00.000Z' })
  requested_at!: string;

  @ApiProperty({ nullable: true, example: null })
  approved_by!: string | null;

  @ApiPropertyOptional({ nullable: true, example: null })
  approved_by_name?: string | null;

  @ApiProperty({ nullable: true, example: null })
  approved_at!: string | null;

  @ApiProperty({ nullable: true, example: null })
  reject_reason!: string | null;

  @ApiProperty({
    nullable: true,
    example: null,
    description: 'Yakuniy qarorni kim qildi (tasdiq, rad yoki bekor)',
  })
  decided_by!: string | null;

  @ApiPropertyOptional({ nullable: true, example: null })
  decided_by_name?: string | null;

  @ApiProperty({ nullable: true, example: null })
  decided_at!: string | null;

  @ApiPropertyOptional({
    example: true,
    description:
      "Faqat takroriy so'rovda: o'sha xodimning o'sha qarori allaqachon yozilgan, hech narsa o'zgarmadi",
  })
  idempotent?: boolean;
}

export class TezkorApprovalResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: "So'rov tasdiqlandi" })
  message!: string;

  @ApiProperty({ type: TezkorApprovalDto })
  data!: TezkorApprovalDto;
}

class TezkorPaginationDto {
  @ApiProperty({ example: 1 })
  total!: number;

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 20 })
  limit!: number;

  @ApiProperty({ example: 1 })
  totalPages!: number;
}

class TezkorApprovalListDataDto {
  @ApiProperty({ type: [TezkorApprovalDto] })
  items!: TezkorApprovalDto[];

  @ApiProperty({ type: TezkorPaginationDto })
  pagination!: TezkorPaginationDto;
}

export class TezkorApprovalListResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: "Tasdiq so'rovlari" })
  message!: string;

  @ApiProperty({ type: TezkorApprovalListDataDto })
  data!: TezkorApprovalListDataDto;
}

export class TezkorSettingsDto {
  @ApiProperty({ enum: TEZKOR_SETTINGS_GROUPS, example: 'pilot' })
  group!: TezkorSettingsGroup;

  @ApiProperty({ example: 1, description: '0 — qatori yo‘q (sukut qiymat)' })
  version!: number;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { hq_couriers_only: true },
  })
  payload!: Record<string, unknown>;

  @ApiProperty({ nullable: true, example: '2026-12-22T09:00:00.000Z' })
  effective_from!: string | null;

  @ApiProperty({ nullable: true, example: null })
  approval_id!: string | null;

  @ApiProperty({ nullable: true, example: null })
  created_by!: string | null;

  @ApiProperty({ nullable: true, example: '2026-12-22T09:00:00.000Z' })
  created_at!: string | null;

  @ApiProperty({ example: true })
  is_active!: boolean;

  @ApiProperty({
    example: false,
    description: 'true — bazada qator yo‘q, kod sukuti ko‘rsatilmoqda',
  })
  is_default!: boolean;
}

class TezkorSettingsListDataDto {
  @ApiProperty({ type: [TezkorSettingsDto] })
  items!: TezkorSettingsDto[];
}

export class TezkorSettingsListResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Tezkor sozlamalari' })
  message!: string;

  @ApiProperty({ type: TezkorSettingsListDataDto })
  data!: TezkorSettingsListDataDto;
}

class TezkorSettingsGroupDataDto {
  @ApiProperty({ enum: TEZKOR_SETTINGS_GROUPS, example: 'pilot' })
  group!: TezkorSettingsGroup;

  @ApiProperty({ type: TezkorSettingsDto })
  active!: TezkorSettingsDto;

  @ApiProperty({
    type: [TezkorSettingsDto],
    description: 'Versiyalar tarixi (yangisi birinchi)',
  })
  versions!: TezkorSettingsDto[];

  @ApiProperty({
    type: TezkorApprovalDto,
    nullable: true,
    description:
      "Shu guruh uchun tasdiq kutayotgan o'zgarish (yo'q yoki moliya xizmati javob bermasa — null)",
  })
  pending!: TezkorApprovalDto | null;
}

export class TezkorSettingsGroupResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Tezkor sozlamasi' })
  message!: string;

  @ApiProperty({ type: TezkorSettingsGroupDataDto })
  data!: TezkorSettingsGroupDataDto;
}
