import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  DISPATCH_DECLINE_REASONS,
  DISPATCH_OFFER_REJECT_REASONS,
} from '@app/common';

const ID_RE = /^[1-9]\d{0,18}$/;
const JOB_STATUSES = [
  'searching',
  'offered',
  'assigned',
  'cancelled',
  'done',
] as const;

/** `POST /tezkor/courier/offers/:id/reject`. */
export class TezkorOfferRejectDto {
  @ApiPropertyOptional({
    enum: DISPATCH_OFFER_REJECT_REASONS,
    example: 'far',
    description: 'Ixtiyoriy; yo‘q — `other`',
  })
  @IsOptional()
  @IsIn(DISPATCH_OFFER_REJECT_REASONS)
  reason?: (typeof DISPATCH_OFFER_REJECT_REASONS)[number];
}

/** `POST /tezkor/courier/orders/:id/decline` (T-05). */
export class TezkorOrderDeclineDto {
  @ApiProperty({ enum: DISPATCH_DECLINE_REASONS, example: 'transport_broken' })
  @IsIn(DISPATCH_DECLINE_REASONS)
  reason!: (typeof DISPATCH_DECLINE_REASONS)[number];

  @ApiPropertyOptional({ example: 'Shina teshildi', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

/** `GET /tezkor/dispatch/jobs`. */
export class TezkorDispatchJobListQueryDto {
  @ApiPropertyOptional({
    enum: JOB_STATUSES,
    description: 'Yo‘q — faollari (searching, offered, assigned)',
  })
  @IsOptional()
  @IsIn(JOB_STATUSES)
  status?: (typeof JOB_STATUSES)[number];

  @ApiPropertyOptional({
    type: Boolean,
    description: '`true` — faqat eskalatsiya bo‘lganlar (T-03)',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' || value === true
      ? true
      : value === 'false' || value === false
        ? false
        : value,
  )
  @IsBoolean()
  escalated?: boolean;

  @ApiPropertyOptional({ example: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** `POST /tezkor/dispatch/jobs/:orderId/assign`. */
export class TezkorDispatchAssignDto {
  @ApiProperty({ example: '305', description: 'Kuryer (`admins.id`)' })
  @IsString()
  @Matches(ID_RE, { message: "courier_id musbat butun son bo'lishi kerak" })
  courier_id!: string;

  @ApiPropertyOptional({
    example: 'Kuryer kassaga yo‘lda, mijoz kutmoqda',
    minLength: 5,
    maxLength: 500,
    description:
      'Naqd limitidan oshirish sababi — faqat katta dispetcher / admin; limitning ≤ `cash_override_max_pct` % igacha (`dispatch_settings`). Yo‘q bo‘lsa limit oshganda 409 `TEZKOR_CASH_LIMIT_EXCEEDED`.',
  })
  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  cash_override_reason?: string;
}
