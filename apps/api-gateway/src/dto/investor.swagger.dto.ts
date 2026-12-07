import {
  Status,
  IsPasswordPolicy,
  Roles,
  PASSWORD_MODES,
  type PasswordMode,
} from '@app/common';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsPhoneNumber,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
} from 'class-validator';
import {
  IsMoneyAmount,
  IsMoneyNonNegative,
  MONEY_MAX_NUMERIC_14_2,
} from './money.validators';

/** vpKijXce: users.id — musbat butun son (raqam yoki satr qabul qilinadi). */
const LINKED_USER_ID_RE = /^[1-9]\d{0,18}$/;
const toIdString = ({ value }: { value: unknown }) =>
  typeof value === 'number' ? String(value) : value;

/** Ulush sanasi — Toshkent kuni `YYYY-MM-DD`. */
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROFIT_BASIS_VALUES = ['net', 'gross', 'fixed'];

export class CreateInvestorDto {
  @ApiProperty()
  @IsString()
  name!: string;

  @ApiProperty({ example: '+998901234567' })
  @IsPhoneNumber('UZ')
  phone_number!: string;

  @ApiPropertyOptional({ enum: Status, default: Status.ACTIVE })
  @IsOptional()
  @IsEnum(Status)
  status?: Status;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  /**
   * vpKijXce: investor login qiladigan foydalanuvchi (users.id, rol =
   * investor). `GET /investors/me` investorni shu orqali topadi. Ilgari bu
   * maydon gateway'da yo'q edi (forbidNonWhitelisted → 400) — natijada hech
   * bir investor login bilan bog'lanmagan (user_id = '0').
   */
  @ApiPropertyOptional({ example: '25', description: 'users.id (investor)' })
  @IsOptional()
  @Transform(toIdString)
  @IsString()
  @Matches(LINKED_USER_ID_RE, { message: 'user_id must be a positive integer' })
  user_id?: string;

  @ApiPropertyOptional({
    example: 5,
    minimum: 0,
    maximum: 100,
    description: "«Ulush (%)» — 0..100, ko'pi bilan 2 kasr",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  share_percent?: number;

  @ApiPropertyOptional({
    enum: ['net', 'gross', 'fixed'],
    default: 'net',
    description:
      "Foyda asosi: 'net' — sof foydadan (daromad − xarajatlar), 'gross' — daromaddan (xarajat ayrilmaydi)",
  })
  @IsOptional()
  @IsIn(PROFIT_BASIS_VALUES)
  profit_basis?: 'net' | 'gross' | 'fixed';

  @ApiPropertyOptional({
    example: '2026-11-01',
    description:
      "«Investorlik sanasi» — ulush shu kundan hisoblanadi (Toshkent, `YYYY-MM-DD`; bo'sh — bugun). Kelajak sanasi — 400",
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, {
    message: "share_started_at 'YYYY-MM-DD' bo'lishi kerak",
  })
  share_started_at?: string;

  @ApiPropertyOptional({
    example: 5000000,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov» (`profit_basis: fixed`): oyiga summa (so'm). `monthly_percent` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MONEY_MAX_NUMERIC_14_2)
  monthly_amount?: number | null;

  @ApiPropertyOptional({
    example: 3,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov»: oyiga kiritilgan kapitalning foizi (0 < x ≤ 100). `monthly_amount` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  monthly_percent?: number | null;

  @ApiPropertyOptional({
    example: '2027-11-01',
    nullable: true,
    description:
      'Kelishuv tugash kuni (`YYYY-MM-DD`, inklyuziv; kelajak mumkin). `null` — muddatsiz',
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, { message: "share_ends_at 'YYYY-MM-DD' bo'lishi kerak" })
  share_ends_at?: string | null;
}

export class UpdateInvestorDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsPhoneNumber('UZ')
  phone_number?: string;

  @ApiPropertyOptional({ enum: Status })
  @IsOptional()
  @IsEnum(Status)
  status?: Status;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  /** vpKijXce: login bilan bog'lash; `null` — bog'lanishni uzish. */
  @ApiPropertyOptional({
    example: '25',
    nullable: true,
    description: 'users.id (investor); null — uzish',
  })
  @IsOptional()
  @Transform(toIdString)
  @IsString()
  @Matches(LINKED_USER_ID_RE, { message: 'user_id must be a positive integer' })
  user_id?: string | null;

  @ApiPropertyOptional({
    example: 5,
    minimum: 0,
    maximum: 100,
    type: Number,
    nullable: true,
    description: "«Ulush (%)» — 0..100, ko'pi bilan 2 kasr (null — tozalash)",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  share_percent?: number | null;

  @ApiPropertyOptional({
    enum: ['net', 'gross', 'fixed'],
    description:
      "Foyda asosi: 'net' — sof foydadan, 'gross' — daromaddan. Yangi shart `share_effective_from` (sukut bugun) dan",
  })
  @IsOptional()
  @IsIn(PROFIT_BASIS_VALUES)
  profit_basis?: 'net' | 'gross' | 'fixed';

  @ApiPropertyOptional({
    example: '2026-12-01',
    description:
      "Ulush/asos o'zgarishi qaysi kundan (`YYYY-MM-DD`; bo'sh — bugun). O'tgan kunlar eski shart bilan qoladi",
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, {
    message: "share_effective_from 'YYYY-MM-DD' bo'lishi kerak",
  })
  share_effective_from?: string;

  @ApiPropertyOptional({
    example: '2026-11-01',
    description:
      '«Investorlik sanasi»ni tuzatish — birinchi ulush shartining boshi (`YYYY-MM-DD`)',
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, {
    message: "share_started_at 'YYYY-MM-DD' bo'lishi kerak",
  })
  share_started_at?: string;

  @ApiPropertyOptional({
    example: 5000000,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov» (`profit_basis: fixed`): oyiga summa (so'm). `monthly_percent` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MONEY_MAX_NUMERIC_14_2)
  monthly_amount?: number | null;

  @ApiPropertyOptional({
    example: 3,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov»: oyiga kiritilgan kapitalning foizi (0 < x ≤ 100). `monthly_amount` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  monthly_percent?: number | null;

  @ApiPropertyOptional({
    example: '2027-11-01',
    nullable: true,
    description:
      'Kelishuv tugash kuni (`YYYY-MM-DD`, inklyuziv; kelajak mumkin). `null` — muddatsiz',
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, { message: "share_ends_at 'YYYY-MM-DD' bo'lishi kerak" })
  share_ends_at?: string | null;
}

/** PUT /investors/:id/share-terms — «shu sanadan boshlab ulush X%, asos Y». */
export class SetInvestorShareTermsDto {
  @ApiPropertyOptional({
    example: 10,
    minimum: 0,
    maximum: 100,
    description:
      'Ulush foizi — `net` / `gross` turida majburiy, `fixed` da berilmaydi',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  share_percent?: number;

  @ApiPropertyOptional({
    enum: ['net', 'gross', 'fixed'],
    description:
      "Foyda asosi: 'net' — sof foydadan, 'gross' — daromaddan. Bo'sh — joriy asos",
  })
  @IsOptional()
  @IsIn(PROFIT_BASIS_VALUES)
  profit_basis?: 'net' | 'gross' | 'fixed';

  @ApiPropertyOptional({
    example: '2026-11-01',
    description:
      "Qaysi kundan (`YYYY-MM-DD`, bo'sh — bugun). Joriy shart boshidan keyin — yangi versiya (o'tgan kunlar o'zgarmaydi); teng yoki oldin — joriy shart tuzatiladi",
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, {
    message: "effective_from 'YYYY-MM-DD' bo'lishi kerak",
  })
  effective_from?: string;

  @ApiPropertyOptional({
    example: 5000000,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov» (`profit_basis: fixed`): oyiga summa (so'm). `monthly_percent` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MONEY_MAX_NUMERIC_14_2)
  monthly_amount?: number | null;

  @ApiPropertyOptional({
    example: 3,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov»: oyiga kiritilgan kapitalning foizi (0 < x ≤ 100). `monthly_amount` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  monthly_percent?: number | null;

  @ApiPropertyOptional({
    example: '2027-11-01',
    nullable: true,
    description:
      'Kelishuv tugash kuni (`YYYY-MM-DD`, inklyuziv; kelajak mumkin). `null` — muddatsiz',
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, { message: "ends_at 'YYYY-MM-DD' bo'lishi kerak" })
  ends_at?: string | null;

  @ApiPropertyOptional({ description: 'Izoh (ixtiyoriy)' })
  @IsOptional()
  @IsString()
  note?: string;
}

export class CreateInvestmentDto {
  @ApiProperty()
  @IsString()
  investor_id!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branch_id?: string;

  @ApiProperty({ minimum: 0.01 })
  @IsMoneyAmount('amount', { coerce: false, max: MONEY_MAX_NUMERIC_14_2 })
  amount!: number;

  @ApiProperty({ example: '2026-03-25T00:00:00.000Z' })
  @IsDateString()
  invested_at!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}

export class UpdateInvestmentDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  investor_id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branch_id?: string;

  @ApiPropertyOptional({ minimum: 0.01 })
  @IsOptional()
  @IsMoneyAmount('amount', { coerce: false, max: MONEY_MAX_NUMERIC_14_2 })
  amount?: number;

  @ApiPropertyOptional({ example: '2026-03-25T00:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  invested_at?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}

export class CreateProfitShareDto {
  @ApiProperty()
  @IsString()
  investor_id!: string;

  @ApiProperty({ minimum: 0 })
  @IsMoneyNonNegative('amount', { coerce: false, max: MONEY_MAX_NUMERIC_14_2 })
  amount!: number;

  @ApiProperty({ minimum: 0, maximum: 100 })
  @IsNumber()
  @Min(0)
  @Max(100)
  percentage!: number;

  @ApiProperty({ example: '2026-03-01T00:00:00.000Z' })
  @IsDateString()
  period_start!: string;

  @ApiProperty({ example: '2026-03-31T23:59:59.999Z' })
  @IsDateString()
  period_end!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}

export class CalculateProfitDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  investor_id?: string;

  @ApiProperty({ example: '2026-03-01T00:00:00.000Z' })
  @IsDateString()
  period_start!: string;

  @ApiProperty({ example: '2026-03-31T23:59:59.999Z' })
  @IsDateString()
  period_end!: string;

  @ApiProperty({ minimum: 0, maximum: 100 })
  @IsNumber()
  @Min(0)
  @Max(100)
  percentage!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}

/**
 * vpKijXce: ichki yo'llar (`POST /investors/:investor_id/investments|profits`)
 * — investor yo'ldan olinadi, body'da `investor_id` SHART EMAS. Berilsa yo'l
 * bilan bir xil bo'lishi kerak (aks holda 400, gateway `pathInvestorId`).
 */
export class CreateInvestorInvestmentDto extends OmitType(CreateInvestmentDto, [
  'investor_id',
] as const) {
  @ApiPropertyOptional({
    description: 'Berilsa yo‘ldagi investor_id bilan bir xil',
  })
  @IsOptional()
  @IsString()
  investor_id?: string;
}

export class CreateInvestorProfitShareDto extends OmitType(
  CreateProfitShareDto,
  ['investor_id'] as const,
) {
  @ApiPropertyOptional({
    description: 'Berilsa yo‘ldagi investor_id bilan bir xil',
  })
  @IsOptional()
  @IsString()
  investor_id?: string;
}

/**
 * vpKijXce: investor LOGINI (identity, rol = investor) — BeePost
 * `POST /users/investor` naqshi: faqat kirish uchun (ism, telefon, parol),
 * maosh/kassa yo'q. Gateway shu telefondagi investor yozuvini loginga
 * bog'laydi (yo'q bo'lsa — yaratadi), javob `data.investor` da; `/investors/me`
 * shu bog'lanish orqali topiladi.
 *
 * Parol — boshqa rollardagi kabi (aidsxJ2H): `generate_sms` (sukut) yoki
 * `manual`. `password_mode` siz, `password` bilan kelgan eski so'rov — `manual`.
 */
export class CreateInvestorUserRequestDto {
  @ApiProperty({ example: 'Investor Ismi' })
  @IsString()
  @MinLength(2)
  name!: string;

  @ApiProperty({ example: '+998901234567' })
  @IsPhoneNumber('UZ')
  phone_number!: string;

  @ApiPropertyOptional({
    example: 'Kuchli-Parol-2026',
    minLength: 8,
    description:
      "Faqat `password_mode: 'manual'` da (yoki `password_mode` yuborilmagan eski so'rovda). Kamida 6 belgi: 1 ta katta harf, 1 ta kichik harf va 1 ta raqam; oddiy parollar taqiqlangan",
  })
  @IsOptional()
  @IsString()
  @IsPasswordPolicy(Roles.INVESTOR)
  password?: string;

  @ApiPropertyOptional({
    enum: PASSWORD_MODES,
    default: 'generate_sms',
    description:
      '`generate_sms` (sukut) — tizim parol yaratadi va SMS qiladi, `password` yuborilmaydi; `manual` — `password` majburiy.',
  })
  @IsOptional()
  @IsIn(PASSWORD_MODES)
  password_mode?: PasswordMode;

  @ApiPropertyOptional({
    example: true,
    description:
      'Faqat `manual` da: birinchi kirishda parolni almashtirish majburiy. `generate_sms` da doim true.',
  })
  @IsOptional()
  @IsBoolean()
  must_change_password?: boolean;
  @ApiPropertyOptional({
    example: 5,
    minimum: 0,
    maximum: 100,
    description: "«Ulush (%)» — 0..100, ko'pi bilan 2 kasr",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  share_percent?: number;

  @ApiPropertyOptional({
    enum: ['net', 'gross', 'fixed'],
    default: 'net',
    description:
      "Foyda asosi: 'net' — sof foydadan (daromad − xarajatlar), 'gross' — daromaddan (xarajat ayrilmaydi)",
  })
  @IsOptional()
  @IsIn(PROFIT_BASIS_VALUES)
  profit_basis?: 'net' | 'gross' | 'fixed';

  @ApiPropertyOptional({
    example: '2026-11-01',
    description:
      "«Investorlik sanasi» — ulush shu kundan hisoblanadi (Toshkent, `YYYY-MM-DD`; bo'sh — bugun). Kelajak sanasi — 400",
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, {
    message: "share_started_at 'YYYY-MM-DD' bo'lishi kerak",
  })
  share_started_at?: string;

  @ApiPropertyOptional({
    example: 5000000,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov» (`profit_basis: fixed`): oyiga summa (so'm). `monthly_percent` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MONEY_MAX_NUMERIC_14_2)
  monthly_amount?: number | null;

  @ApiPropertyOptional({
    example: 3,
    nullable: true,
    description:
      "«Belgilangan oylik to'lov»: oyiga kiritilgan kapitalning foizi (0 < x ≤ 100). `monthly_amount` bilan aynan bittasi",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  monthly_percent?: number | null;

  @ApiPropertyOptional({
    example: '2027-11-01',
    nullable: true,
    description:
      'Kelishuv tugash kuni (`YYYY-MM-DD`, inklyuziv; kelajak mumkin). `null` — muddatsiz',
  })
  @IsOptional()
  @Matches(DAY_KEY_RE, { message: "share_ends_at 'YYYY-MM-DD' bo'lishi kerak" })
  share_ends_at?: string | null;
}

/** POST /investors/:id/payouts — investorga to'lov (Asosiy kassadan). */
export class PayInvestorDto {
  @ApiProperty({ example: 5000000, minimum: 0.01 })
  @IsMoneyAmount('amount', { coerce: false, max: MONEY_MAX_NUMERIC_14_2 })
  amount!: number;

  @ApiPropertyOptional({ example: 'Dekabr oyi uchun', maxLength: 500 })
  @IsOptional()
  @IsString()
  comment?: string;
}
