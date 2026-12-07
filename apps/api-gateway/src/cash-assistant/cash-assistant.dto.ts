import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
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
      "Ixtiyoriy chek / o'tkazma skrinshoti: jpeg / png / webp, ≤ 5 MB. SAQLANMAYDI — faqat o'qiladi (biriktirish — tasdiqdan keyin `POST /finance/receipts`).",
  })
  photo?: unknown;
}

/** `GET /finance/cash-assistant/candidates` — kontragentni nomi bilan qidirish. */
export class CashAssistantCandidatesQueryDto {
  @ApiProperty({ enum: ['market', 'courier', 'branch'] })
  @IsIn(['market', 'courier', 'branch'])
  type!: 'market' | 'courier' | 'branch';

  @ApiProperty({ minLength: 2, maxLength: 60, example: 'Baraka' })
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  search!: string;
}
