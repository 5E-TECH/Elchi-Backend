import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateIf,
} from 'class-validator';

export class CreateDistrictRequestDto {
  @ApiProperty({ example: 'Yangi Namangan' })
  @IsNotEmpty()
  @IsString()
  name!: string;

  @ApiProperty({ example: '1' })
  @IsNotEmpty()
  @IsNumberString()
  region_id!: string;

  @ApiProperty({
    example: '1712234',
    minLength: 7,
    maxLength: 7,
    pattern: '^\\d{7}$',
    description:
      "MAJBURIY. Tuman SOATO kodi — aniq 7 raqam (viloyat kodi 4 raqam); viloyatning SOATO kodi bilan boshlanadi va tizimda (boshqa tuman yoki viloyatda) takrorlanmaydi. Rasmiy ro'yxatda bo'lishi shart emas (yangi tumanlar).",
  })
  // Bo'sh joylar kesiladi: ' 1712234 ' ham qabul qilinadi.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsNotEmpty({ message: 'Tuman SOATO kodi majburiy' })
  @IsString()
  @Matches(/^\d{7}$/, {
    message: "Tuman SOATO kodi aniq 7 ta raqamdan iborat bo'lishi kerak",
  })
  sato_code!: string;
}

export class UpdateDistrictRequestDto {
  @ApiProperty({
    example: '1',
    type: String,
    description:
      "Tuman biriktiriladigan viloyat id'si. Raqam (7) ham, satr ('7') ham qabul qilinadi.",
  })
  // Avval faqat satr ('7') o'tardi: FE id'ni raqam (7) sifatida yuborsa
  // `@IsNumberString` 400 qaytarib, biriktirish jim ishlamay qolardi.
  @Transform(({ value }: { value: unknown }) => idToString(value))
  @IsNotEmpty()
  // Naqsh shu yerda: BIGINT_ID_PATTERN fayl pastida e'lon qilingan (TDZ).
  @Matches(/^\d{1,19}$/, {
    message: "assigned_region musbat butun son (viloyat id'si) bo'lishi kerak",
  })
  assigned_region!: string;

  // logistics `updateDistrict`: xizmat viloyati o'zgarsa (yoki aniq true) —
  // `logistics.district.rehome_open_orders` mantiqi chaqiriladi, natija
  // `data.rehome` da (alohida amal: POST /district/:id/rehome-open-orders).
  // Prod 2026-12-06: sukut endi «ko'chirish» — faqat aniq false o'chiradi.
  @ApiPropertyOptional({
    type: Boolean,
    example: true,
    description:
      "Viloyat o'zgargach HQ'dagi hali jo'natilmagan, boshqa viloyat YANGI pochtasida qolgan shu tuman buyurtmalari tumanning yangi (xizmat) viloyati YANGI pochtasiga ko'chiriladi; " +
      "natija javobning `data.rehome` maydonida (`POST /district/:id/rehome-open-orders` javobi bilan bir xil shakl). Buyurtma viloyati (`region_id`) o'zgarmaydi. " +
      "Sukut (berilmasa) — xizmat viloyati amalda o'zgarsa KO'CHIRILADI (aks holda ular hech qaysi filialga jo'natilmay HQ'da qotib qolardi). " +
      "`false` — ko'chirilmaydi; `true` — viloyat o'zgarmasa ham urinib ko'riladi.",
  })
  @IsOptional()
  @IsBoolean({ message: "rehome_open_orders true yoki false bo'lishi kerak" })
  rehome_open_orders?: boolean;
}

export class UpdateDistrictNameRequestDto {
  @ApiProperty({ example: 'Yangi Namangan' })
  @IsNotEmpty()
  @IsString()
  name!: string;
}

export class UpdateDistrictSatoCodeRequestDto {
  @ApiProperty({
    example: '1712234',
    minLength: 7,
    maxLength: 7,
    pattern: '^\\d{7}$',
    description:
      'Tuman SOATO kodi — aniq 7 raqam; tumanning geografik viloyati SOATO kodi bilan boshlanadi va tizimda (boshqa tuman yoki viloyatda) takrorlanmaydi.',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsNotEmpty({ message: 'Tuman SOATO kodi majburiy' })
  @IsString()
  @Matches(/^\d{7}$/, {
    message: "Tuman SOATO kodi aniq 7 ta raqamdan iborat bo'lishi kerak",
  })
  sato_code!: string;
}

/** oNAE3LW9 — tumanlarni birlashtirish: A dagi hamma narsa B ga ko'chadi. */
export class MergeDistrictRequestDto {
  @ApiProperty({
    example: '28',
    description: 'Qabul qiluvchi (qoladigan) tuman ID',
  })
  @IsNotEmpty()
  @IsString()
  @Matches(/^\d+$/)
  target_district_id!: string;
}

/**
 * Is1zvHN7 — tumanga bog'langan TIRIK (o'chirilmagan) yozuvlar soni:
 * `GET /district/:id/usage` javobi va `DELETE /district/:id` 400 `data.usage`.
 */
export class DistrictUsageCountsDto {
  @ApiProperty({ example: 5 })
  orders!: number;

  @ApiProperty({ example: 1, description: 'Mijoz/kuryer/market' })
  users!: number;

  @ApiProperty({ example: 0 })
  branches!: number;
}

export class DistrictUsageResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'success' })
  message!: string;

  @ApiProperty({ type: DistrictUsageCountsDto })
  data!: DistrictUsageCountsDto;
}

/** AF0fvJbw — xato javobidagi ixtiyoriy `data` (faqat reason/usage/details). */
export class DistrictInUseErrorDataDto {
  @ApiProperty({
    example: 'district_in_use',
    description: 'Mashina kodi (matnni emas, shuni tekshiring)',
  })
  reason!: string;

  @ApiPropertyOptional({
    example: { orders: 5, users: 1, branches: 0, transfer_batches: 0 },
    description: "Bog'langan tirik yozuvlar soni ({ kalit: son })",
    type: 'object',
    additionalProperties: { type: 'number' },
  })
  usage?: Record<string, number>;
}

/** AF0fvJbw — `DELETE /district/:id` 400: tuman ishlatilmoqda. */
export class DistrictInUseErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({
    example:
      "Bu tumanda 5 ta buyurtma, 1 ta foydalanuvchi (mijoz/kuryer/market) bor, shuning uchun uni o'chirib bo'lmaydi. Avval tumanlarni birlashtiring (bu tumanni boshqa tumanga qo'shing) yoki buyurtma va foydalanuvchilarni boshqa tumanga ko'chiring.",
  })
  message!: string;

  @ApiPropertyOptional({ type: DistrictInUseErrorDataDto })
  data?: DistrictInUseErrorDataDto;

  @ApiPropertyOptional({
    example: '7d0c2a4e-1b2f-4c3d-9e8f-0a1b2c3d4e5f',
    type: String,
  })
  trace_id?: string;
}

/** vsmpTweI — `POST /district/:id/merge` 200 javobi. */
export class DistrictMergeResultDto {
  @ApiProperty({ example: '173' })
  from_district_id!: string;

  @ApiProperty({ example: '28' })
  to_district_id!: string;

  @ApiProperty({
    type: DistrictUsageCountsDto,
    example: { orders: 130, users: 2, branches: 1 },
    description:
      "Ko'chirilgan JAMI (o'chirilganlar bilan) — tekshiruv shunga tayanadi",
  })
  moved!: DistrictUsageCountsDto;

  @ApiProperty({
    type: DistrictUsageCountsDto,
    example: { orders: 128, users: 2, branches: 1 },
    description:
      "vsmpTweI: ko'chirilganlardan faqat TIRIK (o'chirilmagan) lari — natija oynasidagi «Ko'chirildi» shu. Ko'chirish qadamining o'zi sanaydi (B oldin/keyin farqidan emas).",
  })
  moved_live!: DistrictUsageCountsDto;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      "B tumanning ko'chirishdan oldingi sanog'i (tirik + `deleted`)",
  })
  target_before!: Record<string, unknown>;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: "B tumanning keyingi sanog'i (tirik + `deleted`)",
  })
  target_after!: Record<string, unknown>;
}

export class DistrictMergeResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'District merged' })
  message!: string;

  @ApiProperty({ type: DistrictMergeResultDto })
  data!: DistrictMergeResultDto;
}

/** tf324cXN — birlashtirish tekshiruvidagi bitta nomuvofiqlik (JAMI: tirik + o'chirilgan). */
export class DistrictMergeMismatchDto {
  @ApiProperty({ enum: ['orders', 'users', 'branches'], example: 'orders' })
  kind!: 'orders' | 'users' | 'branches';

  @ApiProperty({
    enum: ['source', 'target'],
    example: 'target',
    description:
      "`source` — A (o'chiriladigan) tumanda qoldiq (kutilgan 0); `target` — B jami",
  })
  district!: 'source' | 'target';

  @ApiProperty({ example: 1254 })
  expected!: number;

  @ApiProperty({ example: 1255 })
  actual!: number;
}

/** tf324cXN — kompensatsiyadan keyin joyiga qaytmagan qatorlar (ID'larsiz; to'liq ro'yxat — activity log). */
export class DistrictMergeStrandedDto {
  @ApiProperty({ enum: ['orders', 'users', 'branches'], example: 'orders' })
  kind!: 'orders' | 'users' | 'branches';

  @ApiProperty({ example: '28', nullable: true, type: String })
  district_id!: string | null;

  @ApiProperty({
    example: 5,
    nullable: true,
    type: Number,
    description: "`null` — ID'lar noma'lum (javobi kelmagan bosqich)",
  })
  count!: number | null;
}

/** tf324cXN — `POST /district/:id/merge` xatosidagi `data.details`. */
export class DistrictMergeErrorDetailsDto {
  @ApiProperty({
    enum: [
      'count_mismatch',
      'remote_refused',
      'timeout',
      'invalid_response',
      'delete_failed',
    ],
    example: 'count_mismatch',
  })
  reason!: string;

  @ApiProperty({
    enum: ['orders', 'users', 'branches'],
    nullable: true,
    example: 'orders',
    description:
      'Qaysi qadam; `count_mismatch` da — birinchi nomuvofiqlik turi; `delete_failed` da `null`',
  })
  kind!: 'orders' | 'users' | 'branches' | null;

  @ApiPropertyOptional({
    example: 15000,
    description: 'Faqat `timeout` da — servis javobini kutish chegarasi (ms)',
  })
  timeout_ms?: number;

  @ApiPropertyOptional({
    type: [DistrictMergeMismatchDto],
    description: 'Faqat `count_mismatch` da',
  })
  mismatches?: DistrictMergeMismatchDto[];

  @ApiProperty({ example: '173' })
  from_district_id!: string;

  @ApiProperty({ example: '28' })
  to_district_id!: string;

  @ApiProperty({
    example: 128,
    description:
      "Z1c1sNPT: A tumanga QAYTARILGAN buyurtmalar soni (jami, o'chirilganlar bilan); boshlanmagan qadam — 0",
  })
  rolled_back_orders!: number;

  @ApiProperty({
    example: 2,
    description: 'Z1c1sNPT: A tumanga qaytarilgan foydalanuvchilar soni',
  })
  rolled_back_users!: number;

  @ApiProperty({
    example: 0,
    description: 'Z1c1sNPT: A tumanga qaytarilgan filiallar soni',
  })
  rolled_back_branches!: number;

  @ApiProperty({
    example: false,
    description:
      "`true` — kompensatsiya to'liq bo'lmadi, qo'lda tuzatish kerak (activity log: `district.merge_compensation_failed`)",
  })
  manual_fix!: boolean;

  @ApiPropertyOptional({
    type: [DistrictMergeStrandedDto],
    description: 'Faqat `manual_fix: true` da',
  })
  stranded?: DistrictMergeStrandedDto[];

  @ApiPropertyOptional({
    type: [String],
    example: ['7001', '7002'],
    description:
      "Z1c1sNPT: faqat `manual_fix: true` da — A ga QAYTMAGAN buyurtmalarning birinchi ≤10 ta ID'si (to'liq ro'yxat — activity log); ID'lar noma'lum bo'lsa yo'q",
  })
  stranded_order_ids?: string[];
}

export class DistrictMergeErrorDataDto {
  @ApiProperty({ example: 'count_mismatch' })
  reason!: string;

  @ApiProperty({ type: DistrictMergeErrorDetailsDto })
  details!: DistrictMergeErrorDetailsDto;
}

/** tf324cXN — `POST /district/:id/merge` 409/503: birlashtirish bekor qilindi. */
export class DistrictMergeErrorResponseDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({
    example:
      "Birlashtirish bekor qilindi: tekshiruv mos kelmadi — B tumandagi buyurtmalar soni 1255, kutilgan 1126 + 128 = 1254. Ko'chirilganlar A tumanga (#173) qaytarildi, tuman o'chirilmadi — qayta urinib ko'ring.",
  })
  message!: string;

  @ApiProperty({ type: DistrictMergeErrorDataDto })
  data!: DistrictMergeErrorDataDto;

  @ApiPropertyOptional({
    example: '7d0c2a4e-1b2f-4c3d-9e8f-0a1b2c3d4e5f',
    type: String,
  })
  trace_id?: string;
}

export class CreateRegionRequestDto {
  @ApiProperty({ example: 'Namangan' })
  @IsNotEmpty()
  @IsString()
  name!: string;

  @ApiProperty({ example: 'REG-05' })
  @IsNotEmpty()
  @IsString()
  sato_code!: string;
}

export class UpdateRegionRequestDto {
  @ApiProperty({ example: 'Namangan viloyati', required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ example: 'REG-05-NEW', required: false })
  @IsOptional()
  @IsString()
  sato_code?: string;
}

/**
 * (dzyVftBx) bigint id: raqam ham (42), satr ham ('42') qabul qilinadi va
 * satrga keltiriladi. Musbat butun son, ko'pi bilan 19 xona.
 */
const BIGINT_ID_PATTERN = /^\d{1,19}$/;
const idToString = (value: unknown): unknown => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value);
  }
  return typeof value === 'string' ? value.trim() : value;
};

/** (dzyVftBx) PATCH /region/:id/logist */
export class AssignRegionLogistRequestDto {
  @ApiProperty({
    example: '42',
    type: String,
    nullable: true,
    description:
      "LOGIST rolidagi faol foydalanuvchi id'si. `null` — viloyatdan logistni olib tashlash. Maydon MAJBURIY (yo'q bo'lsa 400).",
  })
  @Transform(({ value }: { value: unknown }) => idToString(value))
  @ValidateIf((_dto: unknown, value: unknown) => value !== null)
  @Matches(BIGINT_ID_PATTERN, {
    message: "logist_id musbat butun son (id) yoki null bo'lishi kerak",
  })
  logist_id!: string | null;
}

/** (dzyVftBx) POST /region/logist/bulk */
export class BulkAssignRegionLogistRequestDto {
  @ApiProperty({
    example: '42',
    type: String,
    nullable: true,
    description:
      "LOGIST id'si: `region_ids` dagi viloyatlar unga o'tadi, uning boshqa viloyatlaridan u olib tashlanadi (`region_ids: []` — hammasidan). `null` — faqat `region_ids` dagi viloyatlardan logist olinadi.",
  })
  @Transform(({ value }: { value: unknown }) => idToString(value))
  @ValidateIf((_dto: unknown, value: unknown) => value !== null)
  @Matches(BIGINT_ID_PATTERN, {
    message: "logist_id musbat butun son (id) yoki null bo'lishi kerak",
  })
  logist_id!: string | null;

  @ApiProperty({ example: ['1', '5', '9'], type: [String] })
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value) ? value.map(idToString) : value,
  )
  @IsArray()
  @ArrayMaxSize(200)
  @Matches(BIGINT_ID_PATTERN, {
    each: true,
    message: "region_ids faqat viloyat id'laridan iborat bo'lishi kerak",
  })
  region_ids!: string[];
}

/** kA70Rban + tveJKICY — `GET /post`, `/post/courier/old-posts` sahifasi. */
export class PostListPageDto {
  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
  })
  data!: Record<string, unknown>[];

  @ApiProperty({ example: 59, description: 'Filtr bo‘yicha jami pochtalar' })
  total!: number;

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 8 })
  totalPages!: number;

  @ApiProperty({ example: 8 })
  limit!: number;

  @ApiProperty({ example: false })
  limit_capped!: boolean;

  @ApiProperty({ example: 100 })
  max_limit!: number;

  @ApiProperty({
    example: 412,
    description:
      'tveJKICY: joriy filtr bo‘yicha (barcha sahifalar) pochtalardagi buyurtmalar jami (`order_quantity` yig‘indisi)',
  })
  orders_total!: number;

  @ApiProperty({
    example: 61800000,
    description:
      'tveJKICY: joriy filtr bo‘yicha (barcha sahifalar) pochta summalari jami (`post_total_price`), so‘m',
  })
  amount_total!: number;
}

export class PostListPageResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'All posts (paginated)' })
  message!: string;

  @ApiProperty({ type: PostListPageDto })
  data!: PostListPageDto;
}

/** 1mOjtOVC — pochta kuryeri (pochta chekidagi «haydovchi»). */
export class PostCourierRefDto {
  @ApiProperty({ example: '26' })
  id!: string;

  @ApiProperty({ example: 'TEST Kuryer', nullable: true, type: String })
  name!: string | null;

  @ApiProperty({ example: '+998901234567', nullable: true, type: String })
  phone_number!: string | null;
}

/**
 * 1mOjtOVC — `GET /post/:id` pochta cheki maydonlari (javob o'zgarmagan,
 * faqat `courier` QO'SHILDI).
 */
export class PostReceiptDto {
  @ApiProperty({ example: '11' })
  id!: string;

  @ApiProperty({
    example: '26',
    description: "Kuryer id; '0' — filial/hudud pochtasi (kuryersiz)",
  })
  courier_id!: string;

  @ApiProperty({
    type: PostCourierRefDto,
    nullable: true,
    description:
      '1mOjtOVC: haydovchi = pochta kuryeri `{ id, name, phone_number }`; kuryersiz pochta yoki identity javob bermasa — null',
  })
  courier!: PostCourierRefDto | null;

  @ApiPropertyOptional({
    example: 1250000,
    description: "Jami summa. LOGIST javobida YO'Q (Z3pUOxou)",
  })
  post_total_price?: number;

  @ApiProperty({ example: 12, description: 'Buyurtmalar soni' })
  order_quantity!: number;

  @ApiProperty({ example: 'PST-4KD9', nullable: true, type: String })
  qr_code_token!: string | null;

  @ApiProperty({ example: '5', nullable: true, type: String })
  region_id!: string | null;

  @ApiProperty({ example: '7', nullable: true, type: String })
  branch_id!: string | null;

  @ApiProperty({ example: 'sent' })
  status!: string;

  @ApiProperty({ example: '2026-10-26T09:15:00.000Z' })
  createdAt!: string;
}

export class PostReceiptResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Post found' })
  message!: string;

  @ApiProperty({ type: PostReceiptDto })
  data!: PostReceiptDto;
}

export class CreatePostRequestDto {
  @ApiProperty({ example: '1' })
  @IsNotEmpty()
  @IsNumberString()
  courier_id!: string;

  @ApiProperty({ example: 'QR123TOKEN456', required: false })
  @IsOptional()
  @IsString()
  qr_code_token?: string;

  @ApiProperty({ example: ['1', '2'], required: false, type: [String] })
  @IsOptional()
  @IsString({ each: true })
  orderIDs?: string[];
}

export class SendPostRequestDto {
  @ApiProperty({ type: [String], example: ['1', '2'] })
  @IsNotEmpty()
  @IsString({ each: true })
  orderIds!: string[];

  @ApiProperty({ example: '1' })
  @IsNotEmpty()
  @IsNumberString()
  courierId!: string;

  @ApiProperty({ example: "Post jo'natildi", required: false })
  @IsOptional()
  @IsString()
  description?: string;
}

export class ReassignPostRequestDto {
  @ApiProperty({ example: '1' })
  @IsNotEmpty()
  @IsNumberString()
  courierId!: string;
}

/** Musbat butun son (bigint) satri — "0", "-1", "1.5", "abc" rad etiladi. */
const POSITIVE_ID_STRING = /^[1-9]\d{0,18}$/;

const ORDER_ID_MESSAGE = "Buyurtma raqami noto'g'ri";

export class ReceivePostRequestDto {
  @ApiProperty({ type: [String], example: ['1', '2'] })
  @IsNotEmpty({ message: 'Buyurtmalar tanlanmagan' })
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, { each: true, message: ORDER_ID_MESSAGE })
  order_ids!: string[];
}

/** `POST post/cancel/receive/:id` tanasi. */
export class ReceiveCanceledPostRequestDto extends ReceivePostRequestDto {
  @ApiPropertyOptional({
    type: [String],
    example: ['3'],
    description:
      "Qabul qilinmagan (kelmagan) buyurtmalar: jo'natuvchining oddiy bekor ro'yxatiga qaytadi — kuryer jo'natgan bo'lsa kuryerga, filial jo'natgan bo'lsa filialga (holat `cancelled`, `cancel_unreceived` belgisi bilan). Na `order_ids`, na shu ro'yxatda bo'lgani pochtada kutadi (pochta ochiq). `order_ids: []` bilan ham yuborsa bo'ladi. Berilmasa: filialda — belgilanmaganlarning hammasi qaytadi, Bosh ofisda — pochtada qoladi",
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, { each: true, message: ORDER_ID_MESSAGE })
  return_order_ids?: string[];
}

/** Bitta jo'natishdagi eng ko'p buyurtma (tanlab jo'natishda). */
export const CANCELED_SEND_MAX_ORDERS = 1000;

/**
 * `POST post/cancel` tanasi: tanlangan buyurtmalar (`order_ids`) yoki
 * jo'natuvchi qo'lidagi barcha bekor buyurtmalar (`all: true`, 2026-12-19).
 */
export class SendCanceledOrdersRequestDto {
  @ApiPropertyOptional({
    type: [String],
    example: ['1', '2'],
    description: "Tanlangan buyurtmalar. `all: true` bo'lsa — shart emas",
  })
  @ValidateIf((dto: SendCanceledOrdersRequestDto) => dto.all !== true)
  @IsNotEmpty({ message: 'Buyurtmalar tanlanmagan' })
  @IsArray()
  @ArrayMaxSize(CANCELED_SEND_MAX_ORDERS, {
    message: `Bir martada ko'pi bilan ${CANCELED_SEND_MAX_ORDERS} ta buyurtma jo'natiladi`,
  })
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, { each: true, message: ORDER_ID_MESSAGE })
  order_ids?: string[];

  @ApiPropertyOptional({
    example: true,
    description:
      "Hammasini jo'natish: kuryer — qo'lidagi barcha bekor buyurtmalar (o'z filialiga), filial menejeri — filialda turgan barcha bekor buyurtmalar (Bosh ofisga). `order_ids` e'tiborga olinmaydi",
  })
  @IsOptional()
  @IsBoolean()
  all?: boolean;
}

/**
 * `PATCH post/receive/:id` tanasi (2026-11-07): `ReceivePostRequestDto` +
 * ixtiyoriy `scan`. FAQAT shu endpointda — `post/cancel` va
 * `post/cancel/receive/:id` eski DTO da qoladi (`scan` u yerda 400,
 * forbidNonWhitelisted).
 */
export class ReceivePostScanRequestDto extends ReceivePostRequestDto {
  @ApiPropertyOptional({
    example: true,
    description:
      "Skaner bilan qabul: `true` — faqat `order_ids` dagi buyurtmalar qabul qilinadi (odatda bitta skanlangan buyurtma), pochtadagi qolgan yo'ldagi buyurtmalarga TEGILMAYDI (qaytarish so'rovi qo'yilmaydi). Allaqachon «kutilmoqda» buyurtma — xato emas (`already_received_order_ids`). Pochtada yo'q buyurtma — 400 `data.reason = order_not_in_post`; yo'lda emas (sotilgan, bekor ...) — 400 `order_not_receivable`. Berilmasa yoki `false` — avvalgi qoida (tanlanganlar qabul, tanlanmagan yo'ldagilar qaytarishga).",
  })
  @IsOptional()
  @IsBoolean()
  scan?: boolean;

  @ApiPropertyOptional({
    type: [String],
    example: ['3'],
    description:
      "«Kelmagan» buyurtmalar: faqat shularga qaytarish so'rovi qo'yiladi, belgilanmagan qolganlariga tegilmaydi (pochta ochiq qoladi). Bo'sh massiv — hech biri «kelmagan» emas. Berilmasa — avvalgi qoida (belgilanmaganlarning hammasi «kelmagan»)",
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, { each: true, message: ORDER_ID_MESSAGE })
  not_arrived_order_ids?: string[];
}

export class ReceivePostFailureDto {
  @ApiProperty({ example: '101' })
  order_id!: string;

  @ApiProperty({ example: 'Buyurtma shu orada pochtadan chiqdi' })
  error!: string;
}

/** `PATCH post/receive/:id` javobi (skan maydonlari faqat `scan: true` da). */
export class ReceivePostResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'Buyurtma qabul qilindi' })
  message!: string;

  @ApiProperty({
    type: 'array',
    items: { type: 'object' },
    description:
      "Qabul qilingan buyurtmalar qatorlari (rol proyeksiyasi bilan). `scan: true` da — shu so'rovda yoki avval qabul qilinganlar.",
  })
  data!: Record<string, unknown>[];

  @ApiProperty({
    type: [ReceivePostFailureDto],
    description: 'Qabul qilinmagan buyurtmalar va sababi (diagnostika).',
  })
  failures!: ReceivePostFailureDto[];

  @ApiProperty({
    type: [String],
    example: [],
    description:
      'Tanlangan/skanlangan, lekin qabul qilinmagan buyurtmalar — FE ularni «qabul qilindi» deb yashirmasin.',
  })
  not_received_order_ids!: string[];

  @ApiPropertyOptional({
    type: [String],
    example: ['101'],
    description:
      "Faqat `scan: true`: shu so'rovda yo'ldan «kutilmoqda» ga o'tganlar.",
  })
  received_order_ids?: string[];

  @ApiPropertyOptional({
    type: [String],
    example: [],
    description:
      "Faqat `scan: true`: so'rovdan oldin allaqachon «kutilmoqda» bo'lganlar (yozuv yo'q, xato emas).",
  })
  already_received_order_ids?: string[];

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    example: 3,
    description:
      "Faqat `scan: true`: pochtada hamon yo'ldagi (yo'lda / mijoz kutilmoqda, qaytarish so'ralganlar ham) buyurtmalar soni; qayta tekshiruv yiqilsa `null`.",
  })
  remaining_count?: number | null;

  @ApiPropertyOptional({
    example: 'sent',
    description:
      "Faqat `scan: true`: pochtaning yangi holati (`sent` — yo'ldagi qoldi, `received` — to'liq qabul qilindi).",
  })
  post_status?: string;
}

export class ReturnRequestsActionRequestDto {
  @ApiProperty({ type: [String], example: ['1', '2'] })
  @IsNotEmpty({ message: 'Buyurtmalar tanlanmagan' })
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, { each: true, message: ORDER_ID_MESSAGE })
  order_ids!: string[];
}

export class PostIdRequestDto {
  @ApiProperty({ example: '1' })
  @IsNotEmpty()
  @IsNumberString()
  postId!: string;
}

/** JSON son kelsa satrga keltiriladi (`7` → `"7"`), qolgani o'zgarmaydi. */
const toIdString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'number' && Number.isFinite(value) ? String(value) : value;

/**
 * yokjwjXG — `POST /post/delete` (faqat superadmin): buyurtmalarni SHU
 * pochtadan o'chirish. Bekor qilish (`POST /post/cancel`) EMAS — buyurtma
 * tizimdan butunlay (soft-delete) o'chiriladi.
 */
export class DeletePostOrdersRequestDto {
  @ApiProperty({
    example: '88',
    description: "Pochta id'si (faqat `status = new` pochta)",
  })
  @Transform(toIdString)
  @IsString()
  @Matches(POSITIVE_ID_STRING, {
    message: "post_id musbat butun son bo'lishi kerak",
  })
  post_id!: string;

  @ApiProperty({
    type: [String],
    example: ['700', '701'],
    description:
      "O'chiriladigan buyurtmalar (1–100, takrorsiz). Hammasi-yoki-hech biri",
  })
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((item: unknown) => toIdString({ value: item }))
      : value,
  )
  @IsArray()
  @ArrayMinSize(1, { message: "order_ids bo'sh bo'lmasligi kerak" })
  @ArrayMaxSize(100, {
    message: "Bir so'rovda ko'pi bilan 100 ta buyurtma o'chiriladi",
  })
  @ArrayUnique({ message: 'order_ids takrorlanmasligi kerak' })
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, {
    each: true,
    message: "order_ids ichida faqat musbat butun son bo'ladi",
  })
  order_ids!: string[];

  @ApiProperty({
    example: "Market buyurtmani qaytarib oldi, posilka jo'natilmaydi",
    minLength: 3,
    maxLength: 500,
    description: "O'chirish sababi (jurnalga yoziladi)",
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(3, 500, { message: "Sabab 3–500 belgi bo'lishi kerak" })
  reason!: string;
}

/**
 * HQ «Filialga qaytarish» (`POST /post/cancel/return/:id`): bekor pochtaning
 * tanlangan buyurtmalari — kamida bitta, takrorsiz.
 */
export class ReturnCanceledOrdersRequestDto {
  @ApiProperty({
    type: [String],
    example: ['700', '701'],
    description:
      "Jo'natgan filialga qaytariladigan buyurtmalar; tanlanmaganlari pochtada qoladi",
  })
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((item: unknown) => toIdString({ value: item }))
      : value,
  )
  @IsArray()
  @ArrayMinSize(1, { message: 'Qaytarish uchun kamida bitta buyurtma tanlang' })
  @ArrayUnique({ message: 'order_ids takrorlanmasligi kerak' })
  @IsString({ each: true })
  @Matches(POSITIVE_ID_STRING, {
    each: true,
    message: "order_ids ichida faqat musbat butun son bo'ladi",
  })
  order_ids!: string[];
}

/**
 * CY4FfGex — «Rad etilgan → Tezkor qabul» (`POST /post/cancel/hq-receive`):
 * skanerlangan QR tokeni YOKI buyurtma id'si (raqamni qo'lda kiritish).
 * Ikkalasidan biri shart; `qr_token` berilsa u ustun.
 */
export class HqScanReceiveCanceledOrderRequestDto {
  @ApiPropertyOptional({
    example: 'f3b1c2d4e5',
    description:
      'Buyurtma QR tokeni (yorliqdagi QR — `/scan/<token>` ning oxiri)',
  })
  @ValidateIf(
    (dto: HqScanReceiveCanceledOrderRequestDto) =>
      dto.qr_token !== undefined || dto.order_id === undefined,
  )
  @IsString({ message: 'QR kod yoki buyurtma raqamini kiriting' })
  @Length(1, 200, { message: 'QR kod yoki buyurtma raqamini kiriting' })
  qr_token?: string;

  @ApiPropertyOptional({
    example: '81',
    description:
      "Buyurtma id'si (qo'lda kiritish; «EL-100081» — id 81). `qr_token` bo'lmasa shart",
  })
  @Transform(({ value }: { value: unknown }) =>
    value === undefined || value === null ? value : toIdString({ value }),
  )
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_STRING, {
    message: "order_id musbat butun son bo'lishi kerak",
  })
  order_id?: string;
}
