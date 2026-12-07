import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

/** `?archive=true` / `false` satrini boolean'ga (boshqa qiymat — 400). */
const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true'
    ? true
    : value === false || value === 'false'
      ? false
      : value;

/**
 * Query filters for the admin audit-log viewer (GET /activity-logs).
 * `service` narrows the fan-in to one schema (and makes pagination exact);
 * omitting it merges across all audited services.
 */
export class ActivityLogQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20, description: 'Max 100' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  @ApiPropertyOptional({
    description: 'Restrict to one service schema',
    enum: [
      'identity',
      'order',
      'finance',
      'branch',
      'integration',
      'logistics',
      'catalog',
      'investor',
      'notification',
      'ai',
    ],
  })
  @IsOptional()
  @IsString()
  service?: string;

  @ApiPropertyOptional({ example: 'Order', description: 'entity_type filter' })
  @IsOptional()
  @IsString()
  entity_type?: string;

  @ApiPropertyOptional({ example: '123' })
  @IsOptional()
  @IsString()
  entity_id?: string;

  @ApiPropertyOptional({ example: 'status_change' })
  @IsOptional()
  @IsString()
  action?: string;

  @ApiPropertyOptional({ description: 'Actor user id' })
  @IsOptional()
  @IsString()
  user_id?: string;

  @ApiPropertyOptional({ description: 'Actor role contains' })
  @IsOptional()
  @IsString()
  user_role?: string;

  @ApiPropertyOptional({ description: 'Correlation id' })
  @IsOptional()
  @IsString()
  trace_id?: string;

  @ApiPropertyOptional({
    description: 'created_at lower bound (ISO date or datetime)',
  })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({
    description: 'created_at upper bound (ISO date or datetime)',
  })
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({
    description:
      'Free-text across type/id/action/actor name/description (e.g. "bekor")',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    description:
      "Buyurtma ID («7175», «EL-107175») yoki telefon («+998 90 123 45 67») — shu buyurtma(lar)ga bog'liq barcha servislar qatorlari (kassa oyoqlari, pochta, sinxron). Telefon — mijozning asosiy/qo'shimcha raqami va buyurtmaning qo'shimcha raqami; eng yangi 200 ta buyurtma. Javobda `meta.related`.",
    example: '7175',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  order_ref?: string;

  @ApiPropertyOptional({
    description:
      "(8eYmt4NV) Keyset kursor — oldingi javobdagi `meta.next_cursor`. Berilsa `page` e'tiborsiz; istalgan chuqurlikda aniq.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  cursor?: string;

  @ApiPropertyOptional({
    description:
      "(i6Nyedea) `true` — ARXIV: saqlash muddati o'tib `activity_logs_archive` ga ko'chirilgan qatorlar (filtrlar, sahifalash, kursor AYNAN o'sha; qatorda `archived_at`, `archive_rule`). Berilmasa — joriy jurnal.",
    example: false,
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  archive?: boolean;
}
