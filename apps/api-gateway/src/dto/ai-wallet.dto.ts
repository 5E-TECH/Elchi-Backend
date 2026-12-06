import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  AI_PARSE_DAILY_LIMIT_MAX,
  AI_WALLET_AMOUNT_MAX_UZS,
  AI_WALLET_NOTE_MAX_CHARS,
  AI_WALLET_SETTABLE_MODES,
} from '@app/common';

/** AI hamyon (ega 2026-12-06) — superadmin so'rovlari. */

export class AiWalletSetModeDto {
  @ApiProperty({
    enum: AI_WALLET_SETTABLE_MODES,
    description:
      "`off` — AI o'chiq; `prepaid` — oldindan to'lov (balansdan); `cashbox` — kun bo'yi yig'ilib 00:00 da market kassasidan. Oldindan to'lov → kassa: qolgan balans market kassasiga o'tadi.",
  })
  @IsIn(AI_WALLET_SETTABLE_MODES)
  mode!: string;

  @ApiPropertyOptional({ maxLength: AI_WALLET_NOTE_MAX_CHARS })
  @IsOptional()
  @IsString()
  @MaxLength(AI_WALLET_NOTE_MAX_CHARS)
  note?: string;
}

export class AiWalletTopupDto {
  @ApiProperty({
    example: 300000,
    description: "Market to'lagan summa (so'm), > 0",
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(AI_WALLET_AMOUNT_MAX_UZS)
  amount_uzs!: number;

  @ApiPropertyOptional({ maxLength: AI_WALLET_NOTE_MAX_CHARS })
  @IsOptional()
  @IsString()
  @MaxLength(AI_WALLET_NOTE_MAX_CHARS)
  note?: string;
}

export class AiWalletAdjustDto {
  @ApiProperty({
    example: -300,
    description:
      "Balansga ± tuzatish (so'm, 0 emas). Balans manfiy bo'lib qolsa 400.",
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-AI_WALLET_AMOUNT_MAX_UZS)
  @Max(AI_WALLET_AMOUNT_MAX_UZS)
  delta_uzs!: number;

  @ApiPropertyOptional({
    enum: ['adjust', 'bonus'],
    description: '`bonus` — faqat musbat, hisobotda alohida',
  })
  @IsOptional()
  @IsIn(['adjust', 'bonus'])
  kind?: 'adjust' | 'bonus';

  @ApiProperty({ maxLength: AI_WALLET_NOTE_MAX_CHARS })
  @IsString()
  @MaxLength(AI_WALLET_NOTE_MAX_CHARS)
  note!: string;
}

export class AiWalletLimitsDto {
  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    example: 500000,
    description:
      "Kassa rejimi: market qarzi shundan oshsa AI to'xtaydi (so'm). null — sukut (`AI_WALLET_DEBT_LIMIT_UZS`).",
  })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(AI_WALLET_AMOUNT_MAX_UZS)
  debt_limit_uzs?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    example: 100,
    description:
      'Kunlik tahlil limiti. null — sukut (bugun yaratilgan × 3 + 30).',
  })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(AI_PARSE_DAILY_LIMIT_MAX)
  parse_daily_limit?: number | null;
}

export class AiBillingSettingsDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '2027-01-01T00:00:00+05:00',
    description:
      "Legacy (reliz paytida AI ishlatgan) marketlar shu sanagacha bepul, keyin AI o'chadi. null — sana yo'q.",
  })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  @MaxLength(40)
  legacy_cutoff_at?: string | null;
}
