import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPhoneNumber,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsPasswordPolicy,
  PASSWORD_MODES,
  Roles,
  type PasswordMode,
} from '@app/common';

export class CreateAdminDto {
  @ApiProperty({ example: 'Admin User' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ example: '+998901234567' })
  @IsNotEmpty()
  @IsPhoneNumber('UZ')
  phone_number: string;

  /**
   * (aidsxJ2H) Faqat `password_mode: 'manual'` (yoki rejimsiz eski so'rov).
   * `generate_sms` da yuborilmaydi — parolni identity o'zi yaratadi.
   */
  @ApiPropertyOptional({ example: 'Kuchli-Parol-2026' })
  @IsOptional()
  @IsString()
  @IsPasswordPolicy(Roles.ADMIN)
  password?: string;

  /** (aidsxJ2H) `generate_sms` (sukut) | `manual` — `resolveCreatePassword`. */
  @IsOptional()
  @IsIn(PASSWORD_MODES)
  password_mode?: PasswordMode;

  /** (aidsxJ2H) Faqat `manual`: birinchi kirishda almashtirish majburiymi. */
  @IsOptional()
  @IsBoolean()
  must_change_password?: boolean;

  /** (2026-12-07) Faqat superadmin (0 dan katta); boshqalar — 0 / yubormaydi. */
  @ApiPropertyOptional({ example: 3000000, minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  salary?: number;

  @ApiPropertyOptional({
    example: 10,
    minimum: 1,
    maximum: 30,
    description: 'Payment day of month',
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(30)
  payment_day?: number;

  /** (2026-12-07) Ishga kirgan sana `YYYY-MM-DD` (kalendar); bo'lmasa — bugun. */
  @ApiPropertyOptional({ example: '2026-12-07' })
  @IsOptional()
  @IsString()
  hired_at?: string;

  /** (2026-12-07) Maoshni kim to'laydi (`hq` | `branch`); faqat superadmin. */
  @ApiPropertyOptional({ enum: ['hq', 'branch'], nullable: true })
  @IsOptional()
  salary_payer?: 'hq' | 'branch' | null;

  @ApiPropertyOptional({
    example: '1',
    description:
      'Branch ID. When set, identity-service will assign the new user to this branch as part of the create flow (atomic from the caller perspective).',
  })
  @IsOptional()
  @IsString()
  branch_id?: string;
}
