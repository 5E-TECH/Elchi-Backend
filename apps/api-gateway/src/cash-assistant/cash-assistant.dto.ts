import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { CASH_INTENT_TEXT_MAX_CHARS } from '@app/common';

/** `POST /finance/cash-assistant/parse` — multipart matn maydoni. */
export class CashAssistantParseRequestDto {
  @ApiPropertyOptional({
    description:
      "Admin matni: kimga / kimdan qancha, naqd yoki karta (masalan «Baraka MChJ ga ijara 2 mln naqd»). Rasm bo'lsa — uning izohi; ≤ 1000 belgi.",
    maxLength: CASH_INTENT_TEXT_MAX_CHARS,
  })
  @IsOptional()
  @IsString()
  @MaxLength(CASH_INTENT_TEXT_MAX_CHARS)
  text?: string;
}

export class CashAssistantParseSwaggerDto extends CashAssistantParseRequestDto {
  @ApiProperty({
    type: 'string',
    format: 'binary',
    required: false,
    description:
      "Ixtiyoriy chek / o'tkazma skrinshoti: jpeg / png / webp yoki PDF (1-sahifasi o'qiladi), ≤ 5 MB. SAQLANMAYDI — faqat o'qiladi (biriktirish — tasdiqdan keyin `POST /finance/receipts`).",
  })
  photo?: unknown;
}

/** `POST /finance/cash-assistant/transcribe` — ovozli xabar (multipart). */
export class CashAssistantTranscribeSwaggerDto {
  @ApiProperty({
    type: 'string',
    format: 'binary',
    description:
      'Ovozli xabar: Telegram voice (`audio/ogg`, Opus) yoki ogg / mp3 / m4a / aac / webm / wav, ≤ 2 MB. SAQLANMAYDI — faqat matnga aylantiriladi.',
  })
  audio!: unknown;
}

/** `GET /finance/cash-assistant/candidates` — kontragentni nomi bilan qidirish. */
export class CashAssistantCandidatesQueryDto {
  @ApiProperty({ enum: ['market', 'courier', 'branch', 'staff'] })
  @IsIn(['market', 'courier', 'branch', 'staff'])
  type!: 'market' | 'courier' | 'branch' | 'staff';

  @ApiPropertyOptional({
    minLength: 2,
    maxLength: 60,
    example: 'Baraka',
    description: "Bo'lmasa — ro'yxat (`page` bo'yicha, sahifada 8 ta).",
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  search?: string;

  @ApiPropertyOptional({ minimum: 1, example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  page?: number;
}
