import { IsArray, IsBoolean, IsOptional, IsString } from 'class-validator';

/**
 * Bekor buyurtmalarni qaytarish pochtasiga jo'natish (`POST post/cancel`):
 * tanlanganlari (`order_ids`) yoki jo'natuvchi qo'lidagi hammasi (`all`).
 */
export class SendCanceledOrdersDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  order_ids?: string[];

  @IsOptional()
  @IsBoolean()
  all?: boolean;
}
