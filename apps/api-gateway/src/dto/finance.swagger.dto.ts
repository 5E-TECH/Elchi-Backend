import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  IsMoneyAmount,
  IsMoneyNonNegative,
  IsMoneySigned,
  MONEY_MAX_NUMERIC_14_2,
} from './money.validators';
import {
  CASHBOX_RECEIPT_FILTER_STATUSES,
  CASHBOX_RECEIPT_KINDS,
  Cashbox_type,
  FinancialSource_type,
  Operation_type,
  PaymentMethod,
  Source_type,
} from '@app/common';
import { ExpenseCategory } from '@app/common/enums';

/**
 * KRN902pg — kassa tarixi «To'lov usuli» / «Karta» filtrlari (vergul bilan
 * bir nechta qiymat; takrorlangan parametr — `?payment_method=cash&payment_method=click`
 * — ham qabul qilinadi). Ma'no — finance `history-method-card.filter`.
 */
const PAYMENT_METHOD_FILTER_RE =
  /^(cash|click|click_to_market|none)(,(cash|click|click_to_market|none))*$/;
const CARD_FILTER_RE = /^(\d{1,18}|none)(,(\d{1,18}|none))*$/;
const joinQueryList = ({ value }: { value: unknown }) =>
  Array.isArray(value) ? value.join(',') : value;
const PAYMENT_METHOD_FILTER_MESSAGE =
  "payment_method noto'g'ri: cash, click, click_to_market yoki none (vergul bilan)";
const CARD_FILTER_MESSAGE =
  "card_id noto'g'ri: karta ID si yoki none (vergul bilan)";
const PAYMENT_METHOD_FILTER_DESCRIPTION =
  "(KRN902pg) To'lov usuli — vergul bilan bir nechta: `cash` (Naqd), `click` (O'tkazma / karta), " +
  "`click_to_market` (Marketga o'tkazma), `none` (usuli bo'sh qator). Qiymatlar o'zaro YOKI, boshqa filtrlar bilan VA; " +
  "`counts` / `pagination.total` filtrdan keyin. Noma'lum qiymat — 400. Faqat SA/admin/menejer/registrator " +
  "(kuryer, market — 403: filial oyog'i qatorida usul kuryerdan yashirilgan, 63HO6cBU).";
const CARD_FILTER_DESCRIPTION =
  "(KRN902pg) Karta — vergul bilan karta ID'lari (`GET /finance/cashbox/cards`) va/yoki `none` (kartasiz). " +
  'Qator kartasi tarix tafsilotidagi `card` bilan bir xil: asosiy kassa qatorining `card_id` si; `card_id` siz ' +
  '`click` qatori — Asosiy karta (Asosiy karta ID si tanlansa ular ham chiqadi); kuryer / market kassasi qatori — ' +
  "o'sha o'tkazmaning (`transfer_id`) asosiy kassa qatoridagi karta. Naqd, «Marketga o'tkazma» va filial kassasi — " +
  "`none`. Raqam yoki `none` bo'lmagan qiymat — 400. Rol cheklovi — `payment_method` dagidek.";

export class CreateCashboxRequestDto {
  @ApiProperty({ example: '12345' })
  @IsString()
  @Matches(/^\d+$/)
  user_id!: string;

  @ApiProperty({ enum: Cashbox_type, example: Cashbox_type.FOR_COURIER })
  @IsEnum(Cashbox_type)
  cashbox_type!: Cashbox_type;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @IsMoneySigned('balance')
  balance?: number;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @IsMoneySigned('balance_cash')
  balance_cash?: number;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @IsMoneySigned('balance_card')
  balance_card?: number;
}

export class FindCashboxByUserQueryDto {
  /** KRN902pg — «To'lov usuli» filtri. */
  @ApiPropertyOptional({
    example: 'cash,click',
    description: PAYMENT_METHOD_FILTER_DESCRIPTION,
  })
  @IsOptional()
  @Transform(joinQueryList)
  @IsString({ message: PAYMENT_METHOD_FILTER_MESSAGE })
  @Matches(PAYMENT_METHOD_FILTER_RE, { message: PAYMENT_METHOD_FILTER_MESSAGE })
  payment_method?: string;

  /** KRN902pg — «Karta» filtri. */
  @ApiPropertyOptional({
    example: '3,none',
    description: CARD_FILTER_DESCRIPTION,
  })
  @IsOptional()
  @Transform(joinQueryList)
  @IsString({ message: CARD_FILTER_MESSAGE })
  @Matches(CARD_FILTER_RE, { message: CARD_FILTER_MESSAGE })
  card_id?: string;

  @ApiPropertyOptional({ enum: Cashbox_type })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashbox_type?: Cashbox_type;

  @ApiPropertyOptional({
    example: 'courier_payment,market_payment,branch_to_main',
    description:
      'Comma-separated source_type list for cashbox history tabs. Omit for all history.',
  })
  @IsOptional()
  @IsString()
  sourceTypes?: string;

  @ApiPropertyOptional({
    example: 'sell,cancel,extra_cost,correction',
    description: 'Snake_case alias for sourceTypes',
  })
  @IsOptional()
  @IsString()
  source_types?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  with_history?: boolean;

  /**
   * FE-PAY-04 / C2: kassa sahifasidagi sana filtri. Ilgari DTO'da yo'q edi —
   * `forbidNonWhitelisted` 400 qaytarardi va sahifa bo'shab qolardi.
   */
  @ApiPropertyOptional({
    example: '2026-10-01',
    description:
      'Tarix boshlanishi: YYYY-MM-DD (Toshkent kuni 00:00) yoki to‘liq ISO',
  })
  @IsOptional()
  @IsString()
  fromDate?: string;

  @ApiPropertyOptional({
    example: '2026-10-01',
    description:
      'Tarix oxiri: YYYY-MM-DD (Toshkent kuni 23:59:59.999) yoki to‘liq ISO',
  })
  @IsOptional()
  @IsString()
  toDate?: string;

  @ApiPropertyOptional({
    example: 1,
    description: '0 yuborilsa pagination o‘chadi va hamma history qaytadi',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  page?: number;

  @ApiPropertyOptional({
    example: 20,
    description: '0 yuborilsa pagination o‘chadi va hamma history qaytadi',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  limit?: number;
}

/**
 * AG1Mlikw — `payment_reversal` faqat ichki tur: teskari qatorni
 * `PaymentCorrectionService` yozadi, `PATCH /finance/cashbox/balance` uni
 * 400 bilan rad etadi (finance-service `updateBalance` da ham shu qoida).
 * B824gOu5 — `pickup_fee` ham: faqat `POST /finance/pickup-visits`.
 * AI hamyon — `ai_fee`, `ai_balance_transfer`: faqat ai-service yozadi.
 * (2026-12-07) `salary` — faqat `POST /finance/salaries/pay`.
 */
const INTERNAL_ONLY_SOURCE_TYPES: readonly Source_type[] = [
  Source_type.PAYMENT_REVERSAL,
  Source_type.PICKUP_FEE,
  Source_type.AI_FEE,
  Source_type.AI_BALANCE_TRANSFER,
  // (2026-12-07) maosh — faqat «Maosh to'lash» (xodim hisobi bilan).
  Source_type.SALARY,
];
const MANUAL_BALANCE_SOURCE_TYPES = Object.values(Source_type).filter(
  (type) => !INTERNAL_ONLY_SOURCE_TYPES.includes(type),
);

export class UpdateCashboxBalanceRequestDto {
  @ApiPropertyOptional({ example: '1001' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  cashbox_id?: string;

  @ApiPropertyOptional({ example: '12345' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  user_id?: string;

  @ApiPropertyOptional({ enum: Cashbox_type })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashbox_type?: Cashbox_type;

  @ApiProperty({ example: 150000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiProperty({ enum: Operation_type, example: Operation_type.INCOME })
  @IsEnum(Operation_type)
  operation_type!: Operation_type;

  @ApiProperty({
    enum: MANUAL_BALANCE_SOURCE_TYPES,
    example: Source_type.COURIER_PAYMENT,
  })
  @IsIn(MANUAL_BALANCE_SOURCE_TYPES)
  source_type!: Source_type;

  @ApiPropertyOptional({ enum: PaymentMethod, example: PaymentMethod.CASH })
  @IsOptional()
  @IsEnum(PaymentMethod)
  payment_method?: PaymentMethod;

  @ApiPropertyOptional({ example: 'Izoh' })
  @IsOptional()
  @IsString()
  comment?: string;

  @ApiPropertyOptional({ example: '999' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  created_by?: string;

  @ApiPropertyOptional({ example: '777' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_id?: string;

  @ApiPropertyOptional({ example: '555' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_user_id?: string;

  @ApiPropertyOptional({ example: '2026-03-06T11:00:00Z' })
  @IsOptional()
  payment_date?: string;
}

export class FindHistoryQueryDto {
  /** KRN902pg — «To'lov usuli» filtri. */
  @ApiPropertyOptional({
    example: 'cash,click',
    description: PAYMENT_METHOD_FILTER_DESCRIPTION,
  })
  @IsOptional()
  @Transform(joinQueryList)
  @IsString({ message: PAYMENT_METHOD_FILTER_MESSAGE })
  @Matches(PAYMENT_METHOD_FILTER_RE, { message: PAYMENT_METHOD_FILTER_MESSAGE })
  payment_method?: string;

  /** KRN902pg — «Karta» filtri. */
  @ApiPropertyOptional({
    example: '3,none',
    description: CARD_FILTER_DESCRIPTION,
  })
  @IsOptional()
  @Transform(joinQueryList)
  @IsString({ message: CARD_FILTER_MESSAGE })
  @Matches(CARD_FILTER_RE, { message: CARD_FILTER_MESSAGE })
  card_id?: string;

  /** ljVOuNz4 — kassa xarajati kategoriyasi bo'yicha filtr. */
  @ApiPropertyOptional({
    example: '2',
    description:
      "(ljVOuNz4) Kassa xarajati kategoriyasi ID si (`GET /finance/cashbox/expense-categories`) yoki `none` — kategoriyasiz qo'lda chiqim (`manual_expense`, eski qatorlar). `counts` ham shu filtr bilan.",
  })
  @IsOptional()
  @Matches(/^(\d+|none)$/)
  expense_category_id?: string;

  /** T3 — «Chek holati» filtri (faqat SA/admin/menejer; boshqa rol → 403). */
  @ApiPropertyOptional({
    enum: CASHBOX_RECEIPT_FILTER_STATUSES,
    description:
      "(T3) Chek holati: AI holatlari yoki `none` — «Chek yo'q» (chek so'raladigan, lekin cheksiz: kategoriyali **karta (`click`)** qo'lda chiqimi; MAIN'ga click kuryer/filial o'tkazmasi). BE-C (2026-11-10): naqd qo'lda chiqim `none` ga KIRMAYDI (chek faqat karta chiqimida); eski naqd chiqimga bog'langan chek o'z AI holati bo'yicha avvalgidek topiladi. `counts` ham shu filtr bilan.",
  })
  @IsOptional()
  // Mock'langan `@app/common` (eski spec'lar) bilan ham yuklanadi.
  @IsIn(Array.from(CASHBOX_RECEIPT_FILTER_STATUSES ?? []))
  receipt_status?: string;

  @ApiPropertyOptional({ example: '1001' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  cashbox_id?: string;

  @ApiPropertyOptional({ example: '12345' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  user_id?: string;

  @ApiPropertyOptional({ enum: Cashbox_type, description: 'Snake_case filter' })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashbox_type?: Cashbox_type;

  @ApiPropertyOptional({
    enum: Cashbox_type,
    description: 'CamelCase filter alias',
  })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashboxType?: Cashbox_type;

  @ApiPropertyOptional({ enum: Operation_type })
  @IsOptional()
  @IsEnum(Operation_type)
  operation_type?: Operation_type;

  @ApiPropertyOptional({ enum: Source_type })
  @IsOptional()
  @IsEnum(Source_type)
  source_type?: Source_type;

  @ApiPropertyOptional({
    example: 'courier_payment,market_payment',
    description:
      'Comma-separated source_type list for tabs like all/payments/sales',
  })
  @IsOptional()
  @IsString()
  sourceTypes?: string;

  @ApiPropertyOptional({
    example: 'sell,cancel,extra_cost,correction',
    description: 'Snake_case alias for sourceTypes',
  })
  @IsOptional()
  @IsString()
  source_types?: string;

  @ApiPropertyOptional({ example: '777' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_id?: string;

  @ApiPropertyOptional({ example: '555' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_user_id?: string;

  @ApiPropertyOptional({
    example: '11',
    description:
      "2026-11-15 — filial bo'yicha manba: `source_user_id = <filial id>` va faqat filial yozadigan turlar (`branch_to_main` va uning teskari yozuvi `payment_reversal`). `source_user_id` da market/kuryer id'lari ham turadi, filial id'lari alohida sanaladi — filial tarixi uchun shu filtr ishlatilsin (id'si filialnikiga teng marketga to'lov aralashmaydi).",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_branch_id?: string;

  @ApiPropertyOptional({ example: '999' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  created_by?: string;

  @ApiPropertyOptional({ example: '2026-03-01T00:00:00Z' })
  @IsOptional()
  @IsString()
  from_date?: string;

  @ApiPropertyOptional({ example: '2026-03-07T23:59:59Z' })
  @IsOptional()
  @IsString()
  to_date?: string;

  @ApiPropertyOptional({
    example: 1,
    description: '0 yuborilsa pagination o‘chadi va hamma history qaytadi',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  page?: number;

  @ApiPropertyOptional({
    example: 20,
    description: '0 yuborilsa pagination o‘chadi va hamma history qaytadi',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  limit?: number;
}

export class OpenShiftRequestDto {
  /**
   * (kfdfYDik) E'tiborga olinmaydi — smenani ochgan odam JWT'dan
   * (`req.user.sub`) olinadi. Eski frontend yuborgani uchun qabul qilinadi.
   */
  @ApiPropertyOptional({
    example: '15',
    description: "E'tiborga olinmaydi — JWT foydalanuvchisi yoziladi",
    deprecated: true,
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  opened_by?: string;

  @ApiPropertyOptional({ example: 100000 })
  @IsOptional()
  @IsMoneySigned('opening_balance_cash')
  opening_balance_cash?: number;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @IsMoneySigned('opening_balance_card')
  opening_balance_card?: number;

  @ApiPropertyOptional({ example: 'Kunlik smena ochildi' })
  @IsOptional()
  @IsString()
  comment?: string;
}

/** (8OYPuz7J, ega S5) POST /finance/shift/close — sanalgan naqd yuborilmasa. */
export const CLOSING_BALANCE_CASH_REQUIRED_MESSAGE =
  'Sanalgan naqd summani kiriting (closing_balance_cash majburiy)';

export class CloseShiftRequestDto {
  @ApiPropertyOptional({ example: '12' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  shift_id?: string;

  @ApiPropertyOptional({ example: '15' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  opened_by?: string;

  /**
   * (kfdfYDik) E'tiborga olinmaydi — smenani yopgan odam JWT'dan
   * (`req.user.sub`) olinadi. Ilgari MAJBURIY edi va `{comment}` bilan
   * yopish har doim 400 qaytarardi.
   */
  @ApiPropertyOptional({
    example: '15',
    description: "E'tiborga olinmaydi — JWT foydalanuvchisi yoziladi",
    deprecated: true,
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  closed_by?: string;

  // (QTCUUgjA) Sanab topshirilgan summa: discrepancy_cash = sanalgan − kutilgan.
  // (8OYPuz7J, ega S5) Sanalgan NAQD MAJBURIY — yopish oynasini chetlab
  // o'tgan API chaqiruvi ham smenani sanalmagan naqd bilan yopolmaydi.
  @ApiProperty({
    example: 120000,
    description:
      'Sanab topshirilgan naqd (MAJBURIY, ega S5). discrepancy_cash = shu − expected_balance_cash',
  })
  @IsDefined({ message: CLOSING_BALANCE_CASH_REQUIRED_MESSAGE })
  @IsMoneyNonNegative('closing_balance_cash')
  closing_balance_cash!: number;

  @ApiPropertyOptional({
    example: 50000,
    description:
      "Sanab topshirilgan karta qoldig'i. Yuborilsa discrepancy_card hisoblanadi",
  })
  @IsOptional()
  @IsMoneyNonNegative('closing_balance_card')
  closing_balance_card?: number;

  @ApiPropertyOptional({ example: 'Smena yopildi' })
  @IsOptional()
  @IsString()
  comment?: string;

  @ApiPropertyOptional({
    type: () => [CloseShiftAccountRequestDto],
    description:
      "(kiZgTybn) Har karta / hisob qoldig'ini tasdiqlash. Shu kassa uchun tasdiqlash yoqilgan bo'lsa (ASOSIY kassa — `shift.account_check.enabled`, sukut true; FILIAL — `shift.account_check.branch_enabled`, sukut false; `GET /finance/shift/settings` → `account_check_enabled`) kassaning HAR faol kartasi uchun majburiy (aks holda 400 «Har karta qoldig'ini tasdiqlang: …»). Rasm majburiy kartada rasm yo'q — 400; farq ≠ 0, AI `mismatch` yoki kiritilgan qiymat rasmdagidan farqli — `comment` majburiy (400). AI natijasi `pending` bo'lsa yopish ~15 s gacha kutadi (`SHIFT_CLOSE_AI_WAIT_MS`, ega chegarasi 30 s), keyin baribir yopiladi.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CloseShiftAccountRequestDto)
  accounts?: CloseShiftAccountRequestDto[];
}

/** (kiZgTybn) POST /finance/shift/close — `accounts[]` qatori. */
export class CloseShiftAccountRequestDto {
  @ApiProperty({ example: '3', description: 'Kassa kartasi ID si' })
  @IsString()
  @Matches(/^\d+$/)
  card_id!: string;

  @ApiProperty({
    example: 1250000,
    description: "Kassir kiritgan qoldiq (so'm)",
  })
  @IsMoneyNonNegative('entered_balance')
  entered_balance!: number;

  @ApiPropertyOptional({
    example: 'shift-check-1730000000000-uuid-photo.jpg',
    description:
      'Ixtiyoriy: `POST /finance/shift/account-photo` qaytargan kalit (boshqa kalit — 400). Berilmasa — oxirgi yuklangan rasm.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  photo_file_key?: string;

  @ApiPropertyOptional({ example: 'Bank komissiyasi yechilgan' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

/** (kiZgTybn) POST /finance/shift/account-photo — multipart matn maydonlari. */
export class ShiftAccountPhotoRequestDto {
  @ApiProperty({ example: '3', description: 'Kassa kartasi ID si' })
  @IsString()
  @Matches(/^\d+$/)
  card_id!: string;

  @ApiPropertyOptional({
    example: '12',
    description: 'Smena ID si. Berilmasa — karta kassasining ochiq smenasi',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  shift_id?: string;

  @ApiPropertyOptional({
    example: 1250000,
    description: 'Qoralama: kassir kiritgan qoldiq (yopishda qayta yuboriladi)',
  })
  @IsOptional()
  @IsMoneyNonNegative('entered_balance')
  entered_balance?: number;

  @ApiPropertyOptional({ example: 'Izoh' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

/**
 * (kiZgTybn) Faqat Swagger uchun: `photo` fayl maydoni. `@Body()` da
 * ISHLATILMAYDI (fayl multer orqali keladi; whitelist uni rad etardi).
 */
export class ShiftAccountPhotoSwaggerDto extends ShiftAccountPhotoRequestDto {
  @ApiProperty({
    type: 'string',
    format: 'binary',
    description:
      'Qoldiq skrinshoti: jpeg / png / webp, ≤ 5 MB (EXIF tozalanadi)',
  })
  photo!: unknown;
}

/**
 * (BE-B) POST /finance/shift/:shift_id/accounts/:card_id/late-photo —
 * multipart matn maydonlari (avto-yopilgan ASOSIY kassa smenasiga karta
 * qoldig'i rasmini 24 soat ichida keyin yuklash).
 */
export class ShiftLatePhotoRequestDto {
  @ApiProperty({
    example: 1250000,
    description:
      "Karta qoldig'i (so'm), MAJBURIY, ≥ 0. Farq = shu qiymat − avto-yopish paytidagi snapshot `expected_balance`",
  })
  // Multipart — matn; bo'sh satr 0 ga aylanib ketmasin (yo'q deb hisoblanadi → 400).
  @Transform(({ value }: { value: unknown }) =>
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
      ? undefined
      : Number(value),
  )
  @IsMoneyNonNegative('entered_balance', { coerce: false })
  entered_balance!: number;

  @ApiPropertyOptional({
    example: 'Kassir yuklamagan — bank ilovasidan olindi',
    description:
      "Izoh (≤ 1000). Kiritilgan qoldiq snapshot'dan farq qilsa MAJBURIY (yopishdagi qoida)",
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

/**
 * (BE-B) Faqat Swagger uchun: `photo` fayl maydoni. `@Body()` da
 * ISHLATILMAYDI (fayl multer orqali keladi; whitelist uni rad etardi).
 */
export class ShiftLatePhotoSwaggerDto extends ShiftLatePhotoRequestDto {
  @ApiProperty({
    type: 'string',
    format: 'binary',
    description:
      'Qoldiq skrinshoti: jpeg / png / webp, ≤ 5 MB (EXIF tozalanadi)',
  })
  photo!: unknown;
}

/** (kiZgTybn) GET /finance/shift/settings — kassa doirasi. */
export class ShiftSettingsQueryDto {
  @ApiPropertyOptional({
    example: '0',
    description:
      "Kassa: '0' — asosiy (MAIN), aks holda filial ID si (faqat superadmin/admin; menejer — o'z filiali, registrator — '0')",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  cashbox_user_id?: string;
}

export class ShiftCardSettingRequestDto {
  @ApiProperty({ example: '3' })
  @IsString()
  @Matches(/^\d+$/)
  card_id!: string;

  @ApiPropertyOptional({
    example: false,
    description:
      "Smena yopishda shu kartaning qoldiq skrinshoti majburiy (MAIN kartalarida sukut true — `false` bilan kartama-karta o'chiriladi; `false` — AI ham o'chadi)",
  })
  @IsOptional()
  @IsBoolean()
  require_photo_on_shift_close?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      'Faqat rasm talab qilinganda yoqiladi (aks holda 400). MAIN kartalarida sukut true',
  })
  @IsOptional()
  @IsBoolean()
  ai_check_enabled?: boolean;
}

/** (y8Tqm9Ap) Smenani avtomatik yopish jadvali (qisman yangilanadi). */
export class ShiftAutoCloseSettingsRequestDto {
  @ApiPropertyOptional({
    example: true,
    description:
      "`shift.auto_close.enabled` (sukut false). O'chiq — hech bir smena avtomatik yopilmaydi",
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    example: ['14:00', '23:00'],
    description:
      "`shift.auto_close.times` — kuniga N marta, Toshkent vaqti `HH:MM` (1–12 ta; takrorlar olib tashlanadi, tartiblanadi). Sukut ['23:00']",
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, { each: true })
  times?: string[];

  @ApiPropertyOptional({
    example: 'main',
    enum: ['main', 'main+branches'],
    description:
      '`shift.auto_close.scope`: `main` — faqat asosiy kassa smenasi (sukut), `main+branches` — filial kassalari ham',
  })
  @IsOptional()
  @IsIn(['main', 'main+branches'])
  scope?: 'main' | 'main+branches';

  @ApiPropertyOptional({
    example: 15,
    description:
      '`shift.auto_close.warn_before_min` (sukut 15; 0 — ogohlantirishsiz): smenani ochgan xodimga yopishdan N daqiqa oldin in-app + Telegram',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(180)
  warn_before_min?: number;
}

/** (gWI4gYkw) Bitta qabul qiluvchi guruhi kanallari. */
export class ShiftReportChannelsRequestDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  telegram?: boolean;

  @ApiPropertyOptional({
    example: true,
    description: 'Tizim (ichki bildirishnoma)',
  })
  @IsOptional()
  @IsBoolean()
  in_app?: boolean;
}

export class ShiftReportRecipientsRequestDto {
  @ApiPropertyOptional({ type: () => ShiftReportChannelsRequestDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportChannelsRequestDto)
  superadmin?: ShiftReportChannelsRequestDto;

  @ApiPropertyOptional({ type: () => ShiftReportChannelsRequestDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportChannelsRequestDto)
  couriers?: ShiftReportChannelsRequestDto;

  @ApiPropertyOptional({ type: () => ShiftReportChannelsRequestDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportChannelsRequestDto)
  markets?: ShiftReportChannelsRequestDto;

  @ApiPropertyOptional({
    type: () => ShiftReportChannelsRequestDto,
    description:
      "Filial kassasi (asosiy kassa — HQ filiali): `telegram` — filial guruhiga yoki (filial «shaxsiy chat» tanlagan bo'lsa) menejerlarning shaxsiy chatiga; `in_app` — filial menejerlariga. Sukut: telegram true (faqat guruh ulanganda / shaxsiy chat tanlanganda ketadi), in_app false.",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportChannelsRequestDto)
  branches?: ShiftReportChannelsRequestDto;
}

/** (gWI4gYkw) Smena hisobotini kimlarga / qaysi kanal / qaysi formatda yuborish. */
export class ShiftReportSettingsRequestDto {
  @ApiPropertyOptional({
    type: () => ShiftReportRecipientsRequestDto,
    description:
      "`shift.report.recipients` — superadmin / couriers / markets / branches × telegram / in_app (sukut — hammasi false: hisobot yuborish O'CHIQ, superadmin yoqadi; istisno — `branches.telegram` true: faqat filial guruhi ulanganda ketadi)",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportRecipientsRequestDto)
  recipients?: ShiftReportRecipientsRequestDto;

  @ApiPropertyOptional({
    example: 'pdf',
    enum: ['pdf', 'xlsx'],
    description: '`shift.report.format` — superadmin ilovasi (sukut pdf)',
  })
  @IsOptional()
  @IsIn(['pdf', 'xlsx'])
  format?: 'pdf' | 'xlsx';
}

/** «Kun tartibi» (2026-11-11) — smenani jadval bo'yicha avtomatik OCHISH (qisman). */
export class ShiftAutoOpenSettingsRequestDto {
  @ApiPropertyOptional({
    example: true,
    description:
      "`shift.auto_open.enabled` (sukut false). Yoqiq — belgilangan vaqtda qamrovdagi kassada ochiq smena bo'lmasa tizim uni o'zi ochadi (`opened_by_system: true`, realtime `finance.shift.auto_opened`)",
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    example: ['09:00'],
    description:
      "`shift.auto_open.times` — kuniga N marta, Toshkent `HH:MM` (1–12 ta; takrorlar olib tashlanadi, tartiblanadi). Sukut ['09:00']. Yopish vaqtlari bilan bir xil vaqt — 400 `SHIFT_SCHEDULE_CONFLICT`",
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, { each: true })
  times?: string[];

  @ApiPropertyOptional({
    example: 'main',
    enum: ['main', 'main+branches'],
    description:
      '`shift.auto_open.scope`: `main` — faqat asosiy kassa (sukut), `main+branches` — filial kassalari ham',
  })
  @IsOptional()
  @IsIn(['main', 'main+branches'])
  scope?: 'main' | 'main+branches';
}

/** «Kun tartibi» (2026-11-11) — «Smena vaqtida ochilmadi / yopilmadi» xabari (qisman). */
export class ShiftLateAlertSettingsRequestDto {
  @ApiPropertyOptional({
    example: true,
    description:
      "`shift.late_alert.enabled` (sukut false). Yoqiq — ochish vaqtidan (`auto_open.times`) `grace_min` o'tib kassada smena ochilmagan, yoki yopish vaqtidan (`auto_close.times`) keyin smena hali ochiq bo'lsa superadminlarga xabar; tizimning avtomatik ochishi / yopishi xato bilan tugasa — darhol, sababi bilan. Kassa / smena × slot uchun bir marta",
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    example: 15,
    description: '`shift.late_alert.grace_min` — 0–180 daqiqa (sukut 15)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(180)
  grace_min?: number;

  @ApiPropertyOptional({
    type: () => ShiftReportChannelsRequestDto,
    description:
      '`shift.late_alert.channels` — `telegram` / `in_app` (sukut: faqat in_app). Yoqiq bo`lsa kamida bittasi — aks holda 400',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportChannelsRequestDto)
  channels?: ShiftReportChannelsRequestDto;
}

/** (kiZgTybn) PATCH /finance/shift/settings — FAQAT superadmin. */
export class UpdateShiftSettingsRequestDto {
  @ApiPropertyOptional({
    example: true,
    description:
      "ASOSIY (MAIN) kassa: `shift.account_check.enabled` (sukut **true**, BE-A): yoqiq — MAIN smenasini yopishda har faol karta uchun `accounts[]` majburiy (aks holda 400). Filial kassalariga ta'sir qilmaydi — ular uchun `branch_account_check_enabled`",
  })
  @IsOptional()
  @IsBoolean()
  account_check_enabled?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      "(BE-A) FILIAL kassalari: `shift.account_check.branch_enabled` (sukut **false**): o'chiq — filial smenasini yopishda `accounts[]` ixtiyoriy (avvalgi oqim); yoqiq — filialning har faol kartasi majburiy",
  })
  @IsOptional()
  @IsBoolean()
  branch_account_check_enabled?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      "Global `shift.photo.required` (sukut true) — master kalit: o'chiq bo'lsa hech bir kartada rasm majburiy emas; yoqiq — karta bo'yicha `require_photo_on_shift_close` hal qiladi (MAIN kartalarida sukut true, filial kartalarida false)",
  })
  @IsOptional()
  @IsBoolean()
  photo_required?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      "Global `shift.ai_check.enabled` (sukut **true**, BE-A) — master kalit: o'chiq bo'lsa AI chaqirilmaydi; yoqiq — karta bo'yicha `ai_check_enabled` hal qiladi (MAIN kartalarida sukut true, filial kartalarida false)",
  })
  @IsOptional()
  @IsBoolean()
  ai_check_enabled?: boolean;

  @ApiPropertyOptional({ type: () => [ShiftCardSettingRequestDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ShiftCardSettingRequestDto)
  cards?: ShiftCardSettingRequestDto[];

  @ApiPropertyOptional({
    type: () => ShiftAutoCloseSettingsRequestDto,
    description: '(y8Tqm9Ap) Avtomatik yopish jadvali',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftAutoCloseSettingsRequestDto)
  auto_close?: ShiftAutoCloseSettingsRequestDto;

  @ApiPropertyOptional({
    type: () => ShiftAutoOpenSettingsRequestDto,
    description: '«Kun tartibi» (2026-11-11) — avtomatik ochish jadvali',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftAutoOpenSettingsRequestDto)
  auto_open?: ShiftAutoOpenSettingsRequestDto;

  @ApiPropertyOptional({
    type: () => ShiftLateAlertSettingsRequestDto,
    description:
      '«Kun tartibi» (2026-11-11) — «Smena vaqtida ochilmadi / yopilmadi» superadminlarga',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftLateAlertSettingsRequestDto)
  late_alert?: ShiftLateAlertSettingsRequestDto;

  @ApiPropertyOptional({
    type: () => ShiftReportSettingsRequestDto,
    description: '(gWI4gYkw) Hisobot qabul qiluvchilari, kanallar va format',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ShiftReportSettingsRequestDto)
  report?: ShiftReportSettingsRequestDto;
}

/**
 * (32Sw3DfC) GET /finance/shift/current — superadmin/admin filial kassasi
 * sahifasida shu filial smenasini o'qiydi (FAQAT o'qish). Menejer — o'z
 * filiali yoki '0' (HQ asosiy kassa smenasi holati, faqat status).
 */
export class CurrentShiftQueryDto {
  @ApiPropertyOptional({
    example: '13',
    description:
      "Kassa: '0' — asosiy (MAIN), aks holda filial ID si. Superadmin/admin — istalgan filial (mavjud bo'lmasa 404); menejer — o'z filiali yoki '0' (faqat holat); registrator — faqat '0'. Boshqasi — 403",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  cashbox_user_id?: string;
}

export class FindShiftQueryDto {
  @ApiPropertyOptional({ example: '15' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  opened_by?: string;

  @ApiPropertyOptional({ enum: ['open', 'closed'], example: 'open' })
  @IsOptional()
  @IsString()
  status?: 'open' | 'closed';

  /**
   * (F7PWp6cK) Smena ochilgan vaqti (`opened_at`) bo'yicha. 'YYYY-MM-DD' —
   * Toshkent kunining boshidan (00:00:00.000 +05:00), kun kiradi; to'liq ISO
   * vaqt — aniq lahza (o'zgarishsiz).
   */
  @ApiPropertyOptional({
    example: '2026-10-01',
    description:
      "Davr boshi (opened_at). 'YYYY-MM-DD' — Toshkent kunining 00:00:00.000 (+05:00) dan, kun kiradi; to'liq ISO — aniq lahza",
  })
  @IsOptional()
  @IsString()
  from_date?: string;

  /**
   * (F7PWp6cK) 'YYYY-MM-DD' — Toshkent kunining oxirigacha (23:59:59.999
   * +05:00), kun KIRADI (ilgari UTC yarim tuni = Toshkent 05:00 edi).
   */
  @ApiPropertyOptional({
    example: '2026-10-07',
    description:
      "Davr oxiri (opened_at). 'YYYY-MM-DD' — Toshkent kunining 23:59:59.999 (+05:00) gacha, kun kiradi; to'liq ISO — aniq lahza",
  })
  @IsOptional()
  @IsString()
  to_date?: string;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number;

  /**
   * (8OYPuz7J, ega S3) Kassa bo'yicha filtr: '0' — markaziy MAIN, aks holda
   * filial ID si. Menejer — faqat o'z filiali (boshqa qiymat — 403).
   */
  @ApiPropertyOptional({
    example: '0',
    description:
      "Kassa: '0' — asosiy (MAIN), aks holda filial ID si. Menejer uchun o'z filiali majburlanadi (boshqasi — 403)",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  cashbox_user_id?: string;

  @ApiPropertyOptional({
    enum: ['opened_at', 'closed_at'],
    example: 'closed_at',
    description:
      'Saralash maydoni (sukut opened_at). closed_at — ochiq smenalar oxirida',
  })
  @IsOptional()
  @IsIn(['opened_at', 'closed_at'])
  sort_by?: 'opened_at' | 'closed_at';

  @ApiPropertyOptional({
    enum: ['asc', 'desc'],
    example: 'desc',
    description: "Saralash yo'nalishi (sukut desc)",
  })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_dir?: 'asc' | 'desc';
}

/**
 * (2026-12-07) «Maosh to'lash» — `POST /finance/salaries/pay`. Bepost oqimi:
 * xodim tanlanadi, summa uning maosh hisobidan ayriladi (qoldiqdan ortig'i —
 * avans, ruxsat). Kassa rolga qarab: superadmin/admin — Asosiy kassa,
 * menejer — o'z filiali kassasi; `bank` — kassasiz, faqat superadmin.
 */
export class PaySalaryRequestDto {
  @ApiProperty({ example: '3001' })
  @IsString()
  @Matches(/^\d+$/)
  user_id!: string;

  @ApiProperty({ example: 3000000 })
  @IsMoneyAmount('amount', { max: MONEY_MAX_NUMERIC_14_2 })
  amount!: number;

  @ApiProperty({ enum: ['cash', 'click', 'bank'] })
  @IsIn(['cash', 'click', 'bank'])
  method!: 'cash' | 'click' | 'bank';

  @ApiPropertyOptional({
    example: '12',
    description: 'Faqat click: nomli karta',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  card_id?: string;

  @ApiPropertyOptional({ example: 'Dekabr oyligi' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

/** (2026-12-07) `POST /finance/salaries/entries/:id/reverse` — superadmin. */
export class ReverseSalaryPaymentRequestDto {
  @ApiProperty({ example: "Noto'g'ri xodimga yozilgan" })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  comment!: string;
}

/** (2026-12-07) `POST /finance/salaries/adjust` — superadmin, pulsiz tuzatish. */
export class AdjustSalaryRequestDto {
  @ApiProperty({ example: '3001' })
  @IsString()
  @Matches(/^\d+$/)
  user_id!: string;

  @ApiProperty({
    example: 500000,
    description: '+ xodimga qo`shiladi (bonus), − ushlab qolinadi',
  })
  @IsMoneySigned('amount', { max: MONEY_MAX_NUMERIC_14_2 })
  amount!: number;

  @ApiProperty({ example: 'Noyabr bonusi' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  comment!: string;
}

/** (2026-12-07) `GET /finance/salaries`. */
export class ListSalariesQueryDto {
  @ApiPropertyOptional({ enum: ['main', 'branch'], default: 'main' })
  @IsOptional()
  @IsIn(['main', 'branch'])
  scope?: 'main' | 'branch';

  @ApiPropertyOptional({
    example: '4',
    description: 'scope=branch: superadmin/admin uchun; menejer — o`z filiali',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  branch_id?: string;
}

export class PaymentFromCourierRequestDto {
  /** T3 (QlLf33Ma) — `POST /finance/receipts` qoralamasi. */
  @ApiPropertyOptional({
    example: '41',
    description:
      "(T3) Chek qoralamasi ID si. Faqat superadmin/admin'ning HQ'ga `click` yoki `click_to_market` («Marketga o'tkazma», 2026-11-12) qabulida; `hq_transfer` chek rasmi yoqiq bo'lsa ikkalasida ham MAJBURIY (yo'q → 400 `RECEIPT_REQUIRED`), o'chiq — so'ralmaydi. Naqd yoki menejer qabuli + chek → 400 `RECEIPT_NOT_APPLICABLE`.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,18}$/)
  receipt_id?: string;

  @ApiProperty({ example: '1001' })
  @IsString()
  @Matches(/^\d+$/)
  courier_id!: string;

  @ApiProperty({ example: 250000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiPropertyOptional({
    enum: PaymentMethod,
    example: PaymentMethod.CASH,
    description:
      "63HO6cBU (P0) — superadmin/admin (HQ kuryeridan MAIN'ga) uchun MAJBURIY (yo'q → 400). MENEJER uchun YUBORILMAYDI: filial kassasi naqd/kartaga ajralmaydi, server o'zi `cash` yozadi (eski FE yuborgan `cash`/`click` e'tiborsiz; `click_to_market` → 400).",
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  payment_method?: PaymentMethod;

  @ApiPropertyOptional({ example: '2002' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  market_id?: string;

  @ApiPropertyOptional({ example: '2026-03-06T11:00:00Z' })
  @IsOptional()
  @IsString()
  payment_date?: string;

  @ApiPropertyOptional({ example: 'Courierdan tolov olindi' })
  @IsOptional()
  @IsString()
  comment?: string;

  // Zv3MLn0a — qabul qiluvchi kassa kartasi.
  @ApiPropertyOptional({
    example: '3',
    description:
      "Zv3MLn0a — pul QABUL QILUVCHI kassaning kartasi ID si (`GET /finance/cashbox/cards`, asosiy kassa). Faqat superadmin/admin'ning `click` qabulida (aks holda 400); berilmasa — Asosiy karta. 63HO6cBU: MENEJER yuborsa — e'tiborsiz (filial kassasida karta yo'q).",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  card_id?: string;

  /** @deprecated 63HO6cBU — filial kartasi yo'q; qabul qilinadi, e'tiborsiz. */
  @ApiPropertyOptional({
    example: '7',
    deprecated: true,
    description:
      "63HO6cBU (P0) — ESKIRGAN: filial kassasi naqd/kartaga ajralmaydi. Eski FE yuborsa 400 emas — jimgina e'tiborsiz.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  branch_card_id?: string;
}

/**
 * (2crjWf7v #4) Kuryerning kvitansiyaga javobi (bot tugmalari). FAQAT audit
 * yozuvi — kassaga ta'sir qilmaydi.
 */
export class CourierPaymentAckRequestDto {
  @ApiProperty({ enum: ['confirmed', 'disputed'], example: 'confirmed' })
  @IsIn(['confirmed', 'disputed'])
  ack!: 'confirmed' | 'disputed';

  @ApiPropertyOptional({ example: 'Summa kam yozilgan', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

export class PaymentToMarketRequestDto {
  @ApiProperty({ example: '2002' })
  @IsString()
  // 63HO6cBU (PR-C, B2) — boshida nolsiz musbat int8 ('0201' → 400).
  @Matches(/^[1-9]\d{0,17}$/, {
    message: "market_id — boshida nolsiz musbat raqamli ID bo'lishi kerak",
  })
  market_id!: string;

  @ApiProperty({ example: 500000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiPropertyOptional({
    enum: PaymentMethod,
    example: PaymentMethod.CASH,
    description:
      "Superadmin/admin uchun MAJBURIY (yo'q → 400). 63HO6cBU (PR-C): MENEJER yubormaydi — filial kassasi bitta jami, server `cash` yozadi (eski FE `cash`/`click` — e'tiborsiz, `click_to_market` → 400).",
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  payment_method?: PaymentMethod;

  @ApiPropertyOptional({ example: '2026-03-06T12:00:00Z' })
  @IsOptional()
  @IsString()
  payment_date?: string;

  @ApiPropertyOptional({ example: 'Marketga pul o‘tkazma' })
  @IsOptional()
  @IsString()
  comment?: string;

  // (3PE0B03q) Ilgari DTO'da yo'q edi → "property source_user_id should
  // not exist" (400) va to'lov o'tmasdi.
  @ApiPropertyOptional({
    example: '7',
    description:
      "O'tkazma manbasi (click): o'tkazmani qilgan xodim ID si. Faqat audit — tarixda `transfer_source_user_id` bo'lib saqlanadi; pul baribir asosiy kassaning balance_card idan yechiladi. Naqd (cash) to'lovda e'tiborga olinmaydi.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_user_id?: string;

  // 3PE0B03q — nomli karta (BeePost cashbox_card porti).
  @ApiPropertyOptional({
    example: '3',
    description:
      "Asosiy kassaning NOMLI kartasi ID si (`GET /finance/cashbox/cards`). Faqat `click` to'lovida; berilmasa — Asosiy karta. Nomli kartada mablag' yetmasa 400.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  card_id?: string;
}

export class PaymentBranchToMainRequestDto {
  /** T3 (QlLf33Ma) — `POST /finance/receipts` qoralamasi. */
  @ApiPropertyOptional({
    example: '41',
    description:
      "(T3) Chek qoralamasi ID si. `click` va `click_to_market` («Marketga o'tkazma», 2026-11-12) da; `hq_transfer` chek rasmi yoqiq bo'lsa ikkalasida ham MAJBURIY (yo'q → 400 `RECEIPT_REQUIRED`), o'chiq — so'ralmaydi. Naqd + chek → 400 `RECEIPT_NOT_APPLICABLE`.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,18}$/)
  receipt_id?: string;

  @ApiProperty({
    example: '13',
    description: 'Branch ID (branch cashboxdan yechiladi)',
  })
  @IsString()
  @Matches(/^\d+$/)
  branch_id!: string;

  @ApiProperty({ example: 250000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiProperty({ enum: PaymentMethod, example: PaymentMethod.CASH })
  @IsEnum(PaymentMethod)
  payment_method!: PaymentMethod;

  @ApiPropertyOptional({ example: '2026-03-06T11:00:00Z' })
  @IsOptional()
  @IsString()
  payment_date?: string;

  @ApiPropertyOptional({
    example: "Branch managerdan HQ main kassaga o'tkazma",
  })
  @IsOptional()
  @IsString()
  comment?: string;

  // (3PE0B03q) Ilgari DTO'da yo'q edi → 400 "property source_user_id should
  // not exist".
  @ApiPropertyOptional({
    example: '7',
    description:
      "O'tkazma manbasi (click): o'tkazmani qilgan xodim ID si. Faqat audit — tarixda `transfer_source_user_id` bo'lib saqlanadi; pul filial kassasining JAMI qoldig'idan (63HO6cBU) va asosiy kassaning balance_card idan harakatlanadi. Naqd (cash) to'lovda e'tiborga olinmaydi.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_user_id?: string;

  // 3PE0B03q — nomli karta (BeePost cashbox_card porti).
  @ApiPropertyOptional({
    example: '3',
    description:
      "Asosiy kassaning NOMLI kartasi ID si (`GET /finance/cashbox/cards`). Faqat `click` to'lovida; berilmasa — Asosiy karta. Nomli kartada mablag' yetmasa 400.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  card_id?: string;

  // Zv3MLn0a — filial oyog'i kartasi.
  @ApiPropertyOptional({
    example: '7',
    description:
      "63HO6cBU (P0) — ESKIRGAN: filial kassasi naqd/kartaga ajralmaydi, pul filialning JAMI qoldig'idan yechiladi. Yuborilsa — jimgina e'tiborsiz (400 emas).",
    deprecated: true,
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  branch_card_id?: string;

  // (2026-11-11, Dilshod) «Marketga o'tkazma» — filial pulni HQ'ga bermay,
  // to'g'ridan-to'g'ri marketga o'tkazgan.
  @ApiPropertyOptional({
    example: '2002',
    description:
      "«Marketga o'tkazma» (`payment_method: click_to_market`) da MAJBURIY (yo'q → 400): pul o'tkazilgan market ID si. Filial kassasi (jami) −X, asosiy kassa +X/−X (sof 0), market kassasi −X; daftar — `branch_to_hq` va `hq_to_market`. Boshqa usulda berilsa 400. Bu usulda HQ kartasi (`card_id` → 400) yo'q, `branch_card_id` e'tiborsiz; chek — «O'tkazma» bilan bir xil (`hq_transfer` sozlamasi, `receipt_id`). Filial «Kassa qarzga ishlaydi» yoqilgan bo'lsa filial kassasi minusga tushishi mumkin.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  market_id?: string;
}

export class MainCashboxFilterQueryDto {
  @ApiPropertyOptional({ example: '2026-03-01T00:00:00Z' })
  @IsOptional()
  @IsString()
  fromDate?: string;

  @ApiPropertyOptional({ example: '2026-03-07T23:59:59Z' })
  @IsOptional()
  @IsString()
  toDate?: string;

  @ApiPropertyOptional({
    example: 'courier_payment,market_payment',
    description:
      'Comma-separated source_type list. Omit for all history; use payment types for Oldi-berdi.',
  })
  @IsOptional()
  @IsString()
  sourceTypes?: string;

  @ApiPropertyOptional({
    example: 'sell,cancel,extra_cost,correction',
    description: 'Snake_case alias for sourceTypes',
  })
  @IsOptional()
  @IsString()
  source_types?: string;
}

export class CashboxAllInfoQueryDto {
  @ApiPropertyOptional({ enum: Operation_type })
  @IsOptional()
  @IsEnum(Operation_type)
  operationType?: Operation_type;

  @ApiPropertyOptional({ enum: Source_type })
  @IsOptional()
  @IsEnum(Source_type)
  sourceType?: Source_type;

  @ApiPropertyOptional({ example: '101' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  createdBy?: string;

  @ApiPropertyOptional({ enum: Cashbox_type })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashboxType?: Cashbox_type;

  @ApiPropertyOptional({ example: '2026-03-01T00:00:00Z' })
  @IsOptional()
  @IsString()
  fromDate?: string;

  @ApiPropertyOptional({ example: '2026-03-07T23:59:59Z' })
  @IsOptional()
  @IsString()
  toDate?: string;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number;
}

export class MainCashboxManualRequestDto {
  @ApiProperty({ example: 150000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiPropertyOptional({ enum: PaymentMethod, example: PaymentMethod.CASH })
  @IsOptional()
  @IsEnum(PaymentMethod)
  type?: PaymentMethod;

  @ApiPropertyOptional({ example: 'Manual operatsiya' })
  @IsOptional()
  @IsString()
  comment?: string;

  // 3PE0B03q / Zv3MLn0a — karta (BeePost cashbox_card porti).
  @ApiPropertyOptional({
    example: '3',
    description:
      "Kassa kartasi ID si (`GET /finance/cashbox/cards`): superadmin/admin — asosiy kassa kartasi, menejer — o'z filiali kassasi kartasi (boshqa kassa kartasi → 403). Faqat `click` to'lovida; berilmasa — Asosiy karta. Kartada mablag' yetmasa 400.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  card_id?: string;
}

/** (Elchi Pochta №1) Kategoriyasiz / noto'g'ri kategoriya bilan chiqim — 400 matni. */
export const SPEND_CATEGORY_REQUIRED_MESSAGE = 'Xarajat kategoriyasini tanlang';

/**
 * PATCH /finance/cashbox/spend — qo'lda chiqim. Kirim (`/cashbox/fill`)
 * kategoriya QABUL QILMAYDI (whitelist — 400).
 *
 * (Elchi Pochta №1, 2026-10-22) HTTP orqali chiqimda kategoriya MAJBURIY,
 * izoh (`comment`) ixtiyoriy. Majburiylik FAQAT shu DTO'da: finance-service
 * `finance.cashbox.spend` handleri kategoriyasiz ichki chiqimni ham qabul
 * qiladi (investor foyda to'lovi va boshqa servis→servis chaqiruvlari).
 */
export class MainCashboxSpendRequestDto extends MainCashboxManualRequestDto {
  /** T3 (QlLf33Ma) — `POST /finance/receipts` qoralamasi. */
  @ApiPropertyOptional({
    example: '41',
    description:
      "(T3) Chek qoralamasi ID si (`POST /finance/receipts`, `kind=manual_expense`). BE-C (ega 2026-11-10): chek FAQAT karta chiqimida — `type: \"click\"`. Karta: chek rasmi yoqiq bo'lsa MAJBURIY (yo'q → 400 `RECEIPT_REQUIRED`). Naqd (`type` yo'q / `cash`) yoki `click_to_market`: chek so'ralmaydi (rasm sozlamasi yoqiq bo'lsa ham), `receipt_id` yuborilsa → 400 `RECEIPT_NOT_APPLICABLE` «Bu operatsiyada chek qo'llanmaydi» (pul o'zgarmaydi). Boshqa xodimning cheki → 403 `RECEIPT_NOT_OWNER`, ishlatilgan → 409 `RECEIPT_ALREADY_USED`.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,18}$/)
  receipt_id?: string;

  // Elchi Pochta №1 — kassa xarajati kategoriyasi.
  @ApiProperty({
    example: '2',
    description:
      "MAJBURIY. Kassa xarajati kategoriyasi ID si (`GET /finance/cashbox/expense-categories`), raqamli satr. Yo'q, bo'sh yoki raqam emas → 400 «Xarajat kategoriyasini tanlang»; mavjud bo'lmagan / o'chirilgan → 400 «Xarajat kategoriyasi topilmadi yoki o'chirilgan — ro'yxatdan faol kategoriya tanlang». Tarix qatorida `expense_category_id` + `expense_category_name` bo'lib qaytadi. `comment` ixtiyoriy.",
  })
  // `Matches` satr bo'lmagan qiymatni ham rad etadi (IsString shu yerda) —
  // bitta qoida → 400 javobida bitta toza xabar (takrorsiz).
  @Matches(/^\d+$/, { message: SPEND_CATEGORY_REQUIRED_MESSAGE })
  expense_category_id!: string;
}

// ───────── Elchi Pochta №1 — kassa xarajatlari kategoriyalari (superadmin) ─────────

export class CreateCashboxExpenseCategoryRequestDto {
  @ApiProperty({ example: "Yoqilg'i" })
  @IsString()
  @Length(1, 100)
  name!: string;

  @ApiPropertyOptional({
    example: 'Benzin, gaz, dizel',
    description: 'Nimalar kiradi',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    example: 18,
    description: "Ro'yxatdagi o'rni (kichigi tepada). Berilmasa — oxiriga.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  sort_order?: number;
}

export class UpdateCashboxExpenseCategoryRequestDto {
  @ApiPropertyOptional({ example: "Yoqilg'i va moy" })
  @IsOptional()
  @IsString()
  @Length(1, 100)
  name?: string;

  @ApiPropertyOptional({
    example: 'Benzin, gaz, dizel, moy',
    nullable: true,
    description: "Nimalar kiradi; `null` yoki '' — tavsifni tozalash",
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  sort_order?: number;
}

// ───────── 3PE0B03q — asosiy kassa NOMLI kartalari (BeePost cashbox_card) ─────────

/** Zv3MLn0a — karta / hisob turi (finance `CashboxCardKind` bilan bir xil). */
export enum CashboxCardKindDto {
  VIRTUAL_CARD = 'virtual_card',
  PLASTIC_CARD = 'plastic_card',
  BANK_ACCOUNT = 'bank_account',
}

/** Zv3MLn0a — 4 raqamdan uzun / raqam bo'lmagan `last4` — 400 matni. */
export const CARD_LAST4_DTO_MESSAGE =
  "last4 — aniq 4 ta raqam (to'liq karta yoki hisob raqami qabul qilinmaydi)";

/**
 * Zv3MLn0a — karta tafsilotlari (yaratish va tahrirlashda umumiy). To'liq
 * karta (PAN) / hisob raqami QABUL QILINMAYDI — faqat `last4`.
 */
export class CashboxCardDetailsRequestDto {
  @ApiPropertyOptional({
    enum: CashboxCardKindDto,
    example: CashboxCardKindDto.VIRTUAL_CARD,
    description:
      'Turi: virtual_card (bank ilovasidagi karta), plastic_card (Uzcard/Humo/Visa), bank_account (korxona hisobi).',
  })
  @IsOptional()
  @IsEnum(CashboxCardKindDto)
  kind?: CashboxCardKindDto;

  @ApiPropertyOptional({ example: 'Agrobank', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_name?: string;

  @ApiPropertyOptional({
    example: 'Uzcard',
    maxLength: 30,
    description: '«Karta tizimi» (Uzcard, Humo, Visa …); hisob raqamida bo`sh.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  card_network?: string;

  @ApiPropertyOptional({
    example: '1234',
    description:
      "FAQAT oxirgi 4 raqam (`^\\d{4}$`). 4 raqamdan uzun qiymat (to'liq karta / hisob raqami) → 400. `''` — tozalash.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^(\d{4})?$/, { message: CARD_LAST4_DTO_MESSAGE })
  last4?: string;

  @ApiPropertyOptional({ example: 'Shodiyor Ergashev', maxLength: 150 })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  holder_name?: string;

  @ApiPropertyOptional({ example: 'Click to`lovlari uchun', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'Smena yopishda shu kartaning qoldiq skrinshoti talab qilinadi. FAQAT superadmin (admin → 403). `false` — AI tekshiruvi ham o`chadi. Yaratishda berilmasa (BE-A): ASOSIY kassa kartasi — true, filial kartasi — false.',
  })
  @IsOptional()
  @IsBoolean()
  require_photo_on_shift_close?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Skrinshot AI bilan tekshiriladi. FAQAT superadmin (admin → 403); faqat rasm talab qilinganda (aks holda 400). Yaratishda berilmasa (BE-A): ASOSIY kassa kartasi — true, filial kartasi — false.',
  })
  @IsOptional()
  @IsBoolean()
  ai_check_enabled?: boolean;
}

export class CreateCashboxCardRequestDto extends CashboxCardDetailsRequestDto {
  @ApiProperty({ example: 'Humo 8600' })
  @IsString()
  @Length(1, 100)
  name!: string;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sort_order?: number;

  @ApiPropertyOptional({
    example: '13',
    description:
      "Zv3MLn0a — filial (BRANCH) kassasiga karta: filial ID si. Berilmasa — asosiy (MAIN) kassa. Filial kassasi yo'q bo'lsa 404.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  branch_id?: string;

  @ApiPropertyOptional({
    example: false,
    description:
      '«Asosiy karta qilish»: yaratilgan karta darhol kassaning Asosiy kartasi bo`ladi (karta tanlanmagan to`lovlar shu kartaga). Eski Asosiy karta nomli bo`lib, qoldig`ini saqlaydi.',
  })
  @IsOptional()
  @IsBoolean()
  make_default?: boolean;
}

/**
 * Zv3MLn0a — PATCH /finance/cashbox/cards/:id: nom va tafsilotlar (hammasi
 * ixtiyoriy). Asosiy kartada ham ishlaydi; Asosiy kartaning NOMI o'zgarmaydi.
 */
export class UpdateCashboxCardRequestDto extends CashboxCardDetailsRequestDto {
  @ApiPropertyOptional({
    example: 'Uzcard 5614',
    description: 'Asosiy kartada nomni o`zgartirish → 400.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 100)
  name?: string;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sort_order?: number;
}

export class RenameCashboxCardRequestDto {
  @ApiProperty({ example: 'Uzcard 5614' })
  @IsString()
  @Length(1, 100)
  name!: string;
}

export class SetCashboxCardStatusRequestDto {
  @ApiProperty({
    example: false,
    description: 'false — arxivlash (balans 0 bo`lishi shart)',
  })
  @IsBoolean()
  is_active!: boolean;
}

export class TransferCashboxCardRequestDto {
  @ApiProperty({ example: '1', description: 'Manba karta ID' })
  @IsString()
  @Matches(/^\d+$/)
  from_card_id!: string;

  @ApiProperty({ example: '3', description: 'Maqsad karta ID' })
  @IsString()
  @Matches(/^\d+$/)
  to_card_id!: string;

  @ApiProperty({ example: 500000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiProperty({
    example: 'Humo kartaga o`tkazildi',
    description: 'Sabab (majburiy)',
  })
  @IsString()
  @Length(1, 1000)
  comment!: string;
}

export enum CashboxCardConvertType {
  CARD_TO_CASH = 'card_to_cash',
  CASH_TO_CARD = 'cash_to_card',
}

export class ConvertCashboxCardRequestDto {
  @ApiProperty({
    enum: CashboxCardConvertType,
    example: CashboxCardConvertType.CARD_TO_CASH,
  })
  @IsEnum(CashboxCardConvertType)
  type!: CashboxCardConvertType;

  @ApiProperty({ example: '3', description: 'Karta ID' })
  @IsString()
  @Matches(/^\d+$/)
  card_id!: string;

  @ApiProperty({ example: 500000 })
  @IsMoneyAmount('amount')
  amount!: number;

  @ApiProperty({
    example: 'Bankomatdan yechildi',
    description: 'Sabab (majburiy)',
  })
  @IsString()
  @Length(1, 1000)
  comment!: string;
}

/** cards1111 — o'chirilayotgan karta qoldig'i qayerga o'tadi. */
export enum CashboxCardDeleteMoveTo {
  CARD = 'card',
  CASH = 'cash',
}

/**
 * cards1111 — POST /finance/cashbox/cards/:id/delete (hammasi ixtiyoriy).
 * Qoldiq 0 — maydonlar e'tiborsiz; qoldiq > 0 — `move_to` majburiy
 * (finance 400), `card` da `to_card_id` ham.
 */
export class DeleteCashboxCardRequestDto {
  @ApiPropertyOptional({
    enum: CashboxCardDeleteMoveTo,
    example: CashboxCardDeleteMoveTo.CARD,
    description:
      "Kartada qoldiq bo'lsa majburiy: `card` — shu kassaning boshqa faol kartasiga (Asosiy karta ham bo'ladi), `cash` — naqd kassaga (balance_card −, balance_cash +). Qoldiq 0 bo'lsa e'tiborsiz.",
  })
  @IsOptional()
  @IsEnum(CashboxCardDeleteMoveTo)
  move_to?: CashboxCardDeleteMoveTo;

  @ApiPropertyOptional({
    example: '1',
    description:
      "Qoldiq o'tkaziladigan karta ID (`move_to: card` da majburiy; o'sha kartaning o'zi emas, shu kassada, faol).",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  to_card_id?: string;

  @ApiPropertyOptional({
    example: 'Karta yopildi',
    maxLength: 1000,
    description:
      'Harakat izohi. Berilmasa: `"<nom>" kartasi o\'chirildi — qoldiq o\'tkazildi`.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 1000)
  comment?: string;
}

export class RecordFinancialBalanceRequestDto {
  @ApiProperty({
    example: -50000,
    description:
      'Signed amount: positive = income, negative = expense. Match the sign to source_type.',
  })
  @IsMoneySigned('amount')
  amount!: number;

  @ApiProperty({
    enum: FinancialSource_type,
    example: FinancialSource_type.MANUAL_EXPENSE,
  })
  @IsEnum(FinancialSource_type)
  source_type!: FinancialSource_type;

  @ApiPropertyOptional({ example: '1001', description: 'Linked order id' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  order_id?: string;

  @ApiPropertyOptional({
    example: '7',
    description: 'Linked user id (market/courier/employee)',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  related_user_id?: string;

  @ApiPropertyOptional({ example: 'Ofis ijarasi' })
  @IsOptional()
  @IsString()
  comment?: string;

  /**
   * ljVOuNz4 — ro'yxat `IsIn` bilan bu yerda, manbaga qarab cheklov va
   * majburiylik controller'da (`resolveExpenseCategory`): u `source_type`
   * ga bog'liq va `FINANCIAL_ENTRY_CATEGORY_REQUIRED` kaliti bilan yoqiladi.
   */
  @ApiPropertyOptional({
    enum: ExpenseCategory,
    example: ExpenseCategory.RENT,
    description:
      "(ljVOuNz4) Xarajat kategoriyasi. `manual_expense` — 18 talik ro'yxat; `bills` — faqat `utilities`, `communication`, `rent`, `tax`, `bank_fee`, `other` (boshqasi → 400); `salary` — so'ralmaydi, avtomatik `salary`; `correction`, `manual_income` — so'ralmaydi, NULL. `FINANCIAL_ENTRY_CATEGORY_REQUIRED=on` bo'lsa `manual_expense` va `bills` da majburiy (yo'q → 400 «Xarajat kategoriyasini tanlang»).",
  })
  @IsOptional()
  @IsIn(Object.values(ExpenseCategory))
  expense_category?: ExpenseCategory;
}

// --- GET /finance/cashbox/hq-couriers (C1) — faqat javob hujjati ---

export class HqCourierCashboxDto {
  @ApiProperty({ example: '812' })
  id!: string;

  @ApiProperty({ example: 1250000 })
  balance!: number;

  @ApiProperty({ example: 1250000 })
  balance_cash!: number;

  @ApiProperty({ example: 0 })
  balance_card!: number;
}

export class HqCourierReceivableItemDto {
  @ApiProperty({ example: '263', description: 'Kuryer user id' })
  id!: string;

  @ApiProperty({
    example: 'Ali Valiyev',
    description:
      "Manba tartibi: identity (`identity.courier.find_by_ids`, bo'lsa) → branch_users qatori ma'lumoti (`row.user`) → ''. Soft-delete qilingan kuryerni identity bermaydi — uning qatori puli bor ekan ro'yxatda qoladi (odatda ''), naqdi C4 orqali qabul qilinadi",
  })
  name!: string;

  @ApiPropertyOptional({
    example: '+998901234567',
    nullable: true,
    description: 'identity → branch_users qatori → null',
  })
  phone_number!: string | null;

  @ApiProperty({
    example: 'active',
    description:
      "identity → branch_users qatori → ''. Bloklangan/nofaol kuryer ham ro'yxatda qoladi (puli bor)",
  })
  status!: string;

  @ApiProperty({
    example: 1250000,
    description: 'FOR_COURIER kassa balansi (> 0)',
  })
  balance!: number;

  @ApiProperty({ type: HqCourierCashboxDto })
  cashbox!: HqCourierCashboxDto;
}

export class HqCourierReceivablesDataDto {
  @ApiProperty({
    type: [HqCourierReceivableItemDto],
    description:
      "Faol HQ branch_users qatori (COURIER) bo'lgan, kassasi > 0 kuryerlar; balans bo'yicha kamayish tartibida",
  })
  items!: HqCourierReceivableItemDto[];

  @ApiProperty({ example: 1, description: 'items dagi kuryerlar soni' })
  total!: number;

  @ApiProperty({ example: '1' })
  hq_branch_id!: string;
}

export class HqCourierReceivablesResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'HQ kuryerlari (qabul qilinishi kerak)' })
  message!: string;

  @ApiProperty({ type: HqCourierReceivablesDataDto })
  data!: HqCourierReceivablesDataDto;
}

/**
 * qzjTMWPb — GET /finance/history/daily: kunlik kirim/chiqim agregati va kun
 * boshi / oxiri qoldig'i. Sana — faqat 'YYYY-MM-DD' (Toshkent kuni).
 */
export class HistoryDailyQueryDto {
  /** KRN902pg — «To'lov usuli» filtri. */
  @ApiPropertyOptional({
    example: 'cash,click',
    description: PAYMENT_METHOD_FILTER_DESCRIPTION,
  })
  @IsOptional()
  @Transform(joinQueryList)
  @IsString({ message: PAYMENT_METHOD_FILTER_MESSAGE })
  @Matches(PAYMENT_METHOD_FILTER_RE, { message: PAYMENT_METHOD_FILTER_MESSAGE })
  payment_method?: string;

  /** KRN902pg — «Karta» filtri. */
  @ApiPropertyOptional({
    example: '3,none',
    description: CARD_FILTER_DESCRIPTION,
  })
  @IsOptional()
  @Transform(joinQueryList)
  @IsString({ message: CARD_FILTER_MESSAGE })
  @Matches(CARD_FILTER_RE, { message: CARD_FILTER_MESSAGE })
  card_id?: string;

  @ApiPropertyOptional({
    example: '2026-10-01',
    description:
      'Toshkent kuni (YYYY-MM-DD). Berilmasa — to_date dan 13 kun oldin (oxirgi 14 kun). Oraliq ≤ 366 kun.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from_date?: string;

  @ApiPropertyOptional({
    example: '2026-10-08',
    description: 'Toshkent kuni (YYYY-MM-DD). Berilmasa — bugun.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to_date?: string;

  @ApiPropertyOptional({
    example: '2026-10-01',
    description: 'from_date aliasi',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fromDate?: string;

  @ApiPropertyOptional({ example: '2026-10-08', description: 'to_date aliasi' })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  toDate?: string;

  @ApiPropertyOptional({ example: '1001' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  cashbox_id?: string;

  @ApiPropertyOptional({ example: '12345' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  user_id?: string;

  @ApiPropertyOptional({ enum: Cashbox_type })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashbox_type?: Cashbox_type;

  @ApiPropertyOptional({
    enum: Cashbox_type,
    description: 'cashbox_type aliasi',
  })
  @IsOptional()
  @IsEnum(Cashbox_type)
  cashboxType?: Cashbox_type;

  @ApiPropertyOptional({ enum: Operation_type })
  @IsOptional()
  @IsEnum(Operation_type)
  operation_type?: Operation_type;

  @ApiPropertyOptional({ enum: Source_type })
  @IsOptional()
  @IsEnum(Source_type)
  source_type?: Source_type;

  @ApiPropertyOptional({ example: 'courier_payment,market_payment' })
  @IsOptional()
  @IsString()
  source_types?: string;

  @ApiPropertyOptional({ description: 'source_types aliasi' })
  @IsOptional()
  @IsString()
  sourceTypes?: string;

  @ApiPropertyOptional({ example: '555' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  source_user_id?: string;

  @ApiPropertyOptional({ example: '999' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  created_by?: string;
}

/** qzjTMWPb — GET /finance/financial-balance/daily. */
export class FinancialBalanceDailyQueryDto {
  @ApiPropertyOptional({
    example: '2026-10-01',
    description:
      'Toshkent kuni (YYYY-MM-DD). Berilmasa — to_date dan 13 kun oldin. Oraliq ≤ 366 kun.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from_date?: string;

  @ApiPropertyOptional({
    example: '2026-10-08',
    description: 'Berilmasa — bugun.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to_date?: string;

  @ApiPropertyOptional({
    example: '2026-10-01',
    description: 'from_date aliasi',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fromDate?: string;

  @ApiPropertyOptional({ example: '2026-10-08', description: 'to_date aliasi' })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  toDate?: string;
}

/** GET /finance/pnl — tizim bo'yicha daromad / xarajat / sof foyda (ega 2026-11-28). */
export class FinancePnlQueryDto {
  @ApiPropertyOptional({
    example: '2025-12-01',
    description:
      'Toshkent ish kuni (YYYY-MM-DD). Berilmasa — to_day oyi bilan 12 oy (11 oy oldingi oyning 1-kuni). Oraliq ≤ 3700 kun.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from_day?: string;

  @ApiPropertyOptional({
    example: '2026-11-28',
    description: 'Berilmasa — bugungi ish kuni.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to_day?: string;

  @ApiPropertyOptional({
    enum: ['month', 'day'],
    default: 'month',
    description: '`month` — `period` = `YYYY-MM`; `day` — `YYYY-MM-DD`.',
  })
  @IsOptional()
  @IsIn(['month', 'day'])
  granularity?: 'month' | 'day';
}

/** uzWcMR1C — GET /finance/cashbox/payments-meta. */
export class PaymentsMetaQueryDto {
  @ApiPropertyOptional({
    example: 3,
    description: 'Top marketlar soni (0–10, sukut 3); qolgani «Yana N ta».',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10)
  top?: number;
}

/** (T6) PATCH /finance/payment-corrections/settings — FAQAT superadmin. */
export class UpdatePaymentCorrectionSettingsRequestDto {
  @ApiProperty({
    example: 7,
    minimum: 1,
    maximum: 365,
    description:
      "To'lovni qaytarish / tuzatish muddati (kun): zanjirning birinchi to'lovidan `window_days × 24 soat`. Sukut 30.",
  })
  // AG1Mlikw: `@Type(() => Number)` EMAS — u `true` ni 1 ga aylantirardi.
  @IsInt()
  @Min(1)
  @Max(365)
  window_days!: number;
}

/** (T6) POST /finance/history/:id/reverse — FAQAT superadmin. */
export class ReversePaymentRequestDto {
  @ApiProperty({
    example: 'Kuryer pulni bermagan — xato bosilgan',
    minLength: 5,
    maxLength: 500,
    description:
      "Sabab (5…500 belgi). Jurnalda va kuryer/market tafsilotida ko'rinadi, bildirishnoma matnida YO'Q.",
  })
  @IsString()
  @Length(5, 500)
  reason!: string;
}

/** (T6) POST /finance/history/:id/correct-amount — FAQAT superadmin. */
export class CorrectPaymentAmountRequestDto extends ReversePaymentRequestDto {
  @ApiProperty({
    example: 450000,
    description:
      "Yangi summa (> 0, ko'pi bilan 2 kasr). Eskisiga teng — 409 SAME_AMOUNT; `max` dan katta — 409 AMOUNT_EXCEEDS.",
  })
  @IsMoneyAmount('new_amount')
  new_amount!: number;
}

/** (T3) Chek sozlamasi guruhi: «Chek rasmi majburiy» va «AI tahlili». */
export class ReceiptGroupSettingsRequestDto {
  @ApiPropertyOptional({
    example: true,
    description: "Chek rasmi majburiy. `false` — AI tahlili ham o'chadi",
  })
  @IsOptional()
  @IsBoolean()
  photo_required?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      'AI tahlili. Faqat chek rasmi yoqiq bo`lganda; aks holda 400 `RECEIPT_AI_REQUIRES_PHOTO`',
  })
  @IsOptional()
  @IsBoolean()
  ai_enabled?: boolean;
}

/** (T3) PATCH /finance/receipt-settings — FAQAT superadmin. */
export class UpdateReceiptSettingsRequestDto {
  @ApiPropertyOptional({ type: () => ReceiptGroupSettingsRequestDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ReceiptGroupSettingsRequestDto)
  manual_expense?: ReceiptGroupSettingsRequestDto;

  @ApiPropertyOptional({
    type: () => ReceiptGroupSettingsRequestDto,
    description: 'Kuryer → HQ va filial → HQ o`tkazmalari',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ReceiptGroupSettingsRequestDto)
  hq_transfer?: ReceiptGroupSettingsRequestDto;
}

/** (T3) POST /finance/receipts — chek rasmini yuklash (qoralama). */
export class UploadReceiptRequestDto {
  @ApiProperty({
    enum: CASHBOX_RECEIPT_KINDS,
    example: 'manual_expense',
    description:
      "Qaysi operatsiya uchun: qo'lda chiqim, kuryer → HQ yoki filial → HQ (menejer — faqat manual_expense)",
  })
  @IsIn(Array.from(CASHBOX_RECEIPT_KINDS ?? []))
  kind!: string;
}

/** (T3-4) GET /finance/receipts/summary — chek tekshiruvi xulosasi. */
export class ReceiptSummaryQueryDto {
  @ApiPropertyOptional({
    example: '2026-10-01',
    description:
      'Davr boshi, Toshkent sanasi YYYY-MM-DD (kiradi). Sukut — `to` oyining 1-kuni',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @ApiPropertyOptional({
    example: '2026-10-30',
    description:
      'Davr oxiri, Toshkent sanasi YYYY-MM-DD (kiradi). Sukut — bugun. Davr ≤ 366 kun',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;

  @ApiPropertyOptional({ enum: CASHBOX_RECEIPT_KINDS })
  @IsOptional()
  @IsIn(Array.from(CASHBOX_RECEIPT_KINDS ?? []))
  kind?: string;

  @ApiPropertyOptional({
    enum: CASHBOX_RECEIPT_FILTER_STATUSES,
    description:
      "`none` — chek so'raladigan, lekin cheksiz qator (BE-C: qo'lda chiqimdan faqat karta — `click`; naqd chiqim kirmaydi)",
  })
  @IsOptional()
  @IsIn(Array.from(CASHBOX_RECEIPT_FILTER_STATUSES ?? []))
  ai_status?: string;
}

export class UploadReceiptSwaggerDto extends UploadReceiptRequestDto {
  @ApiProperty({
    type: 'string',
    format: 'binary',
    description:
      "Chek rasmi: jpeg / png / webp, ≤ 5 MB (EXIF tozalanadi). PDF — 1-sahifasi PNG bo'lib saqlanadi",
  })
  photo!: unknown;
}
