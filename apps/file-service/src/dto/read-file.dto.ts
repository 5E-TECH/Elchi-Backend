import { IsInt, IsOptional, IsString, Min, MinLength } from 'class-validator';

export class ReadFileDto {
  @IsString()
  @MinLength(1)
  key!: string;

  /** Faqat shu bo'lagi; berilmasa — butun fayl. */
  @IsOptional()
  @IsInt()
  @Min(1)
  length?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;

  /** Oldingi bo'lak `etag` i — fayl almashgan bo'lsa 409. */
  @IsOptional()
  @IsString()
  etag?: string;
}
