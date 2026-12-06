import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Min,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';

/**
 * T1 K1 (s6xY4f5C) — hamkor sotuvchisi ↔ mavjud Elchi marketi
 * (`/admin/partners/:id/markets`).
 */
const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Raqam yuborilsa ham qabul qilinadi (FE JSON'da son yuborishi mumkin). */
const digitsToString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : typeof value === 'string'
      ? value.trim()
      : value;

const isCreate = (o: object): boolean =>
  (o as { mode?: unknown }).mode === 'create';

/**
 * Maydon FAQAT bitta rejimda beriladi: ikkinchisida yuborilsa — 400
 * (aralash tana jimgina e'tiborsiz qolmasin).
 */
@ValidatorConstraint({ name: 'partnerMarketMode', async: false })
class PartnerMarketModeOnly implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const want = args.constraints[0] as 'link' | 'create';
    return want === 'create' ? isCreate(args.object) : !isCreate(args.object);
  }

  defaultMessage(args: ValidationArguments): string {
    const want = args.constraints[0] as string;
    return `${args.property} faqat mode='${want}' da beriladi`;
  }
}

/**
 * `POST /admin/partners/:id/markets`. Ikki rejim:
 *   • `link` (sukut) — sotuvchini MAVJUD marketga bog'lash: `elchi_market_id`;
 *   • `create` — sotuvchi uchun YANGI market: `name`, `phone`, ixtiyoriy
 *     `tariff_home` / `tariff_center` (Hamkor API `POST /partner/markets`
 *     bilan ayni yo'l).
 */
export class LinkPartnerMarketRequestDto {
  @ApiPropertyOptional({
    enum: ['link', 'create'],
    default: 'link',
    description:
      "`link` — mavjud marketga bog'lash; `create` — yangi market yaratish",
  })
  @IsOptional()
  @IsIn(['link', 'create'])
  mode?: 'link' | 'create';

  @ApiProperty({
    example: 'shop-9',
    description: 'Hamkor tomonidagi sotuvchi id (trim, 1..100 belgi)',
  })
  @Transform(trimString)
  @IsString()
  @Length(1, 100)
  external_seller_id!: string;

  @ApiPropertyOptional({
    example: '1234',
    description:
      'Elchi’dagi MAVJUD market id’si (faqat raqam). `link` da majburiy, ' +
      '`create` da berilmaydi.',
  })
  @ValidateIf((o: object, v: unknown) => !isCreate(o) || v !== undefined)
  @Validate(PartnerMarketModeOnly, ['link'])
  @Transform(digitsToString)
  @IsString()
  @Matches(/^\d{1,18}$/, { message: 'elchi_market_id faqat raqam' })
  elchi_market_id?: string;

  @ApiPropertyOptional({
    example: 'Uy jihozlari (EM)',
    description: 'Yangi market nomi (`create` da majburiy, 1..255)',
  })
  @ValidateIf((o: object, v: unknown) => isCreate(o) || v !== undefined)
  @Validate(PartnerMarketModeOnly, ['create'])
  @Transform(trimString)
  @IsString()
  @Length(1, 255)
  name?: string;

  @ApiPropertyOptional({
    example: '+998903001212',
    description: 'Yangi market telefoni (`create` da majburiy)',
  })
  @ValidateIf((o: object, v: unknown) => isCreate(o) || v !== undefined)
  @Validate(PartnerMarketModeOnly, ['create'])
  @Transform(trimString)
  @IsString()
  @Length(1, 32)
  phone?: string;

  @ApiPropertyOptional({
    example: 25000,
    description: 'Uyga yetkazish tarifi (so‘m, `create`; berilmasa 0)',
  })
  @ValidateIf((_o: object, v: unknown) => v !== undefined)
  @Validate(PartnerMarketModeOnly, ['create'])
  @IsNumber()
  @Min(0)
  tariff_home?: number;

  @ApiPropertyOptional({
    example: 15000,
    description: 'Punktgacha tarif (so‘m, `create`; berilmasa 0)',
  })
  @ValidateIf((_o: object, v: unknown) => v !== undefined)
  @Validate(PartnerMarketModeOnly, ['create'])
  @IsNumber()
  @Min(0)
  tariff_center?: number;
}

export class PartnerMarketLinkDto {
  @ApiProperty({ example: '12' })
  ref_id!: string;

  @ApiProperty({ example: 'shop-9' })
  external_seller_id!: string;

  @ApiProperty({ example: '1234' })
  elchi_market_id!: string;

  @ApiProperty({ type: Number, nullable: true, example: 30000 })
  tariff_home!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 20000 })
  tariff_center!: number | null;
}

export class PartnerMarketRowDto extends PartnerMarketLinkDto {
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Uy jihozlari',
    description:
      'Hamkor tomonidagi sotuvchi nomi (`POST /partner/markets` dagi `name`). ' +
      'Eski qatorlarda va «Mavjud marketga» bog‘langanda null — UI market ' +
      'nomini ko‘rsatadi.',
  })
  seller_name!: string | null;

  @ApiProperty({
    enum: ['linked', 'missing', 'unknown'],
    description:
      '`linked` — market bor; `missing` — market topilmadi (o‘chirilgan) = ' +
      'amalda bog‘lanmagan; `unknown` — identity javob bermadi',
  })
  market_status!: 'linked' | 'missing' | 'unknown';

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Market topilmasa (o‘chirilgan) — null',
  })
  market_name!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone_number!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  created_at!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 21,
    description:
      'Sotuvchilar jadvali «Bugun»: shu Elchi marketiga bugungi ish kunida hamkor API’si orqali kelgan posilkalar (Toshkent). order-service javob bermasa `null`',
  })
  today!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 40,
    description:
      'Yo‘lda: `received`, `on the road`, `waiting`, `waiting_customer`',
  })
  in_transit!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0,
    description: 'Hamkor yubordi, Elchi hali qabul qilmagan (`created`, `new`)',
  })
  awaiting_intake!: number | null;
}

export class PartnerMarketListResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'partner markets' })
  message!: string;

  @ApiProperty({ type: [PartnerMarketRowDto] })
  data!: PartnerMarketRowDto[];
}

/** `mode: 'create'` javobi — link javobiga qo'shimcha maydonlar. */
export class PartnerMarketCreatedDto extends PartnerMarketLinkDto {
  @ApiProperty({ type: String, nullable: true, example: 'Uy jihozlari (EM)' })
  seller_name!: string | null;

  @ApiProperty({ example: true })
  created_market!: boolean;
}

export class PartnerMarketLinkResponseDto {
  @ApiProperty({ example: 201 })
  statusCode!: number;

  @ApiProperty({
    example: 'partner market linked',
    description:
      "'partner market linked' | 'partner market link restored' | " +
      "'partner market created' (mode=create)",
  })
  message!: string;

  @ApiProperty({
    type: PartnerMarketCreatedDto,
    description:
      '`link` — `ref_id, external_seller_id, elchi_market_id, tariff_home, ' +
      'tariff_center`; `create` — yana `seller_name`, `created_market: true`',
  })
  data!: PartnerMarketCreatedDto;
}
