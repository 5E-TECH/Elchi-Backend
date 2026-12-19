import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class GetFileUrlQueryDto {
  @ApiPropertyOptional({
    example: 3600,
    description: 'Signed URL expiration seconds (max 86400)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(86400)
  expires_in?: number;
}

export class GenerateQrRequestDto {
  @ApiProperty({ example: 'ORDER-12345' })
  @IsString()
  @MinLength(1)
  text!: string;

  @ApiPropertyOptional({ example: 'order-12345-qr.png' })
  @IsOptional()
  @IsString()
  file_name?: string;

  @ApiPropertyOptional({
    example: 'ORD-',
    enum: ['BTB-', 'BTR-', 'ORD-'],
    description: 'QR matni oldiga qo‘shiladigan prefix',
  })
  @IsOptional()
  @IsString()
  @IsIn(['BTB-', 'BTR-', 'ORD-'])
  prefix?: 'BTB-' | 'BTR-' | 'ORD-';

  @ApiPropertyOptional({ example: 'qr' })
  @IsOptional()
  @IsString()
  folder?: string;
}

export class GeneratePdfRequestDto {
  @ApiPropertyOptional({ example: 'Invoice #12345' })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiProperty({
    example: 'Customer: Ali Valiyev\nAmount: 120000\nStatus: paid',
  })
  @IsString()
  @MinLength(1)
  content!: string;

  @ApiPropertyOptional({ example: 'invoice-12345.pdf' })
  @IsOptional()
  @IsString()
  file_name?: string;

  @ApiPropertyOptional({ example: 'pdf' })
  @IsOptional()
  @IsString()
  folder?: string;
}

export class StartFileUploadRequestDto {
  @ApiProperty({ example: 'isbot.mp4' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  file_name!: string;

  @ApiProperty({
    enum: [
      'video/mp4',
      'video/quicktime',
      'video/webm',
      'image/jpeg',
      'image/png',
    ],
  })
  @IsString()
  @IsNotEmpty()
  mime_type!: string;

  @ApiProperty({ description: 'Fayl hajmi, bayt', example: 41943040 })
  @IsInt()
  @Min(1)
  size!: number;
}
