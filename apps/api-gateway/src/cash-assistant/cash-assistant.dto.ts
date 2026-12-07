import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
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
