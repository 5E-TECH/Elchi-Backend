import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsPhoneNumber,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateBy,
  ValidateIf,
  ValidateNested,
  type ValidationArguments,
} from 'class-validator';
import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  CARRIER_REQUEST_KINDS,
  CARRIER_STATUS_MAP_ACTIONS,
  CARRIER_STATUS_MAP_KEY_MAX_LENGTH,
  CARRIER_STATUS_MAP_MAX_ENTRIES,
  CancelReason,
  IP_ALLOWLIST_MAX_ENTRIES,
  Order_status,
} from '@app/common';

/**
 * Carrier API DTO'lari — tashqi yetkazuvchi kompaniya (`/carrier/*`) va
 * ularni boshqaruvchi admin (`/admin/carriers`).
 *
 * ⚠️ Maydon nomlari `docs/public/CARRIER_API.md` bilan kontrakt testida
 * (`carrier-api-docs-contract.spec.ts`) solishtiriladi — DTO o'zgarsa hujjat
 * ham o'zgarishi shart.
 *
 * Gateway `whitelist + forbidNonWhitelisted` (`main.ts`): ro'yxatda yo'q
 * maydon (masalan `extraCost`, `paidAmount`) → 400. Carrier API v1 da
 * qo'shimcha xarajat va marketga to'g'ridan-to'g'ri to'lov YO'Q — bu
 * ATAYLAB: qo'shimcha xarajat market tasdig'ini (202, kutish) talab qilishi
 * mumkin, tashqi tizim esa bunday kutish holatini ko'tarmaydi.
 */

/** multipart/form-data da raqam satr bo'lib keladi. */
const toNumber = ({ value }: { value: unknown }): unknown => {
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : value;
  }
  return value;
};

/** multipart/form-data da massiv JSON satr bo'lib keladi. */
const toJsonArray = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
};

/** "true"/"1" — true, "false"/"0" — false (multipart). */
const toBooleanFlag = ({ value }: { value: unknown }): unknown => {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
  }
  return value;
};

/** Postgres BIGINT id (yetakchi nolsiz). */
const BIGINT_ID_RE = /^[1-9]\d{0,18}$/;
/** Faqat sana (Toshkent kuni). */
const DATE_ONLY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const IP_ALLOWLIST_DOC =
  'Ruxsat etilgan manzillar: IPv4 (203.0.113.10), IPv4 diapazon (203.0.113.0/24) yoki ' +
  'IPv6 manzil (2001:db8::1). IPv6 diapazon qo‘llab-quvvatlanmaydi. Tushunilmagan yozuv — 400.';

// ===== Admin: /admin/carriers =====

/** Kompaniya haqi (tarif) chegarasi — kuryer profilidagi `tariff_*`. */
const CARRIER_TARIFF_MAX = 100_000_000;

/**
 * «Yangi kuryer yaratish» (2026-12-03): kuryer va carrier akkaunti BITTA
 * amalda — HQ filialida, kuryer profiliga kompaniya haqi (tarif) yoziladi.
 */
export class CreateCarrierCourierDto {
  @ApiPropertyOptional({
    example: 'Samarqand Ekspress kuryeri',
    description: 'Kuryer ismi. Berilmasa — «<kompaniya nomi> kuryeri».',
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @ApiProperty({
    example: '+998972140866',
    description:
      'Kuryer telefoni (O‘zbekiston raqami). Band bo‘lsa — 400 `data.reason = courier_phone_taken`.',
  })
  @IsPhoneNumber('UZ')
  phone!: string;

  @ApiProperty({
    example: 30000,
    description: 'Kompaniya haqi: uyga yetkazilgan har sotuv uchun (so‘m).',
  })
  @IsNumber()
  @Min(0)
  @Max(CARRIER_TARIFF_MAX)
  tariff_home!: number;

  @ApiProperty({
    example: 25000,
    description:
      'Kompaniya haqi: markazga (punktga) yetkazilgan har sotuv uchun (so‘m).',
  })
  @IsNumber()
  @Min(0)
  @Max(CARRIER_TARIFF_MAX)
  tariff_center!: number;
}

export class CreateCarrierAccountRequestDto {
  @ApiProperty({ example: 'BTS Express' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional({
    example: '55',
    description:
      'MAVJUD HQ kurieri user id (faol). Barcha Carrier API amallari shu kurier nomidan bajariladi; ' +
      'bitta kurier — bitta carrier. `courier` bilan BIRGA berilmaydi — aniq bittasi majburiy.',
  })
  @IsOptional()
  @IsString()
  @Matches(BIGINT_ID_RE, {
    message: 'courier_id musbat butun son (kurier user id) bo‘lishi kerak',
  })
  courier_id?: string;

  @ApiPropertyOptional({
    type: CreateCarrierCourierDto,
    description:
      'YANGI kuryer — akkaunt bilan birga HQ filialida yaratiladi (parol SMS yuborilmaydi: ' +
      'kompaniya Elchi’ga API kalit bilan ulanadi). `courier_id` bilan birga berilmaydi. ' +
      'Akkaunt yaratilmasa kuryer o‘chiriladi (yetim qolmaydi).',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => CreateCarrierCourierDto)
  courier?: CreateCarrierCourierDto;

  @ApiPropertyOptional({
    type: [String],
    example: ['203.0.113.10', '203.0.113.0/24', '2001:db8::1'],
    description: IP_ALLOWLIST_DOC,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(IP_ALLOWLIST_MAX_ENTRIES)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  ip_allowlist?: string[];
}

export class UpdateCarrierAccountRequestDto {
  @ApiPropertyOptional({ example: 'BTS Express' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({
    type: [String],
    example: ['203.0.113.10'],
    description: `${IP_ALLOWLIST_DOC} Bo‘sh massiv — IP cheklovi olib tashlanadi.`,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(IP_ALLOWLIST_MAX_ENTRIES)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  ip_allowlist?: string[];

  /**
   * ⚠️ ICHKI (faqat SUPERADMIN/ADMIN). Kompaniyaga berilgan hujjat va
   * `/carrier-docs` da rollback YASHIRIN — yoqishdan oldin
   * `docs/ops/carrier-rollback.md` ro'yxatini bajaring. Yaratishda
   * (`CreateCarrierAccountRequestDto`) maydon YO'Q — yangi akkaunt doim
   * `false` (berilsa 400 «bunday maydon qabul qilinmaydi»).
   */
  @ApiPropertyOptional({
    example: true,
    description:
      'Kompaniya `status: rollback` (yuborilgan sold/cancelled ni waiting ga qaytarish) yubora oladimi. ' +
      'Sukut false (yangi va mavjud akkauntlar). O‘chiq bo‘lsa rollback noma’lum status kabi 400 bilan rad etiladi. ' +
      'Keyingi so‘rovdan kuchga kiradi. Kompaniyaga berilgan hujjatda rollback ko‘rsatilmaydi.',
  })
  @IsOptional()
  @IsBoolean()
  rollback_enabled?: boolean;

  /**
   * Courier API status lug'ati (`POST /orderstatus/update`). Batafsil
   * tekshiruv integration-service'da (`parseCarrierStatusMap`): ≤ 50 qator,
   * kalit 1–32 belgi (kichik harfga), qiymat ruxsat etilgan amal.
   */
  @ApiPropertyOptional({
    type: 'object',
    nullable: true,
    additionalProperties: {
      type: 'string',
      enum: [...CARRIER_STATUS_MAP_ACTIONS],
    },
    example: {
      completed: 'sold',
      '12': 'sold',
      cancelled: 'cancelled',
      pending: 'ack',
    },
    description:
      `Status lug'ati: { "<ularning qiymati>": "sold" | "cancelled" | "rollback" | "ack" }. ` +
      `≤ ${CARRIER_STATUS_MAP_MAX_ENTRIES} qator, kalit 1–${CARRIER_STATUS_MAP_KEY_MAX_LENGTH} belgi (kichik harfga keltiriladi). ` +
      'Saqlangan lug‘at standartni TO‘LIQ almashtiradi; `null` yoki `{}` — standart lug‘at (`status_map_defaults`). ' +
      '`rollback` qatori faqat `rollback_enabled: true` akkauntda ishlaydi (aks holda noma’lum status kabi 400). ' +
      'Keyingi so‘rovdan kuchga kiradi.',
  })
  @IsOptional()
  @IsObject()
  status_map?: Record<string, string> | null;
}

export class SetCarrierActiveRequestDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  is_active!: boolean;
}

/** `GET /admin/carriers/:id/requests` filtrlari. */
export class CarrierRequestsQueryDto {
  @ApiPropertyOptional({ example: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @ApiPropertyOptional({ example: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description: 'Faqat xatolar (javob kodi ≥ 400).',
  })
  @IsOptional()
  @IsIn(['true', 'false', '1', '0'])
  only_errors?: string;

  @ApiPropertyOptional({ enum: [...CARRIER_REQUEST_KINDS] })
  @IsOptional()
  @IsIn([...CARRIER_REQUEST_KINDS])
  kind?: string;
}

/**
 * `GET /admin/carriers/:id/parcels` — akkaunt kuryerida HOZIR turgan
 * posilkalar. Holatlar: `on the road` (yoki `on_the_road`), `waiting`,
 * `waiting_customer`, `cancelled` — vergul bilan; berilmasa — hammasi.
 */
export const CARRIER_PARCEL_STATUSES = [
  'on the road',
  'waiting',
  'waiting_customer',
  'cancelled',
] as const;

export class CarrierParcelsQueryDto {
  @ApiPropertyOptional({ example: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @ApiPropertyOptional({ example: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    example: 'waiting,waiting_customer',
    description:
      'Vergul bilan: `on the road` (`on_the_road`), `waiting`, `waiting_customer`, `cancelled` (kuryer qo‘lidagi bekor, hali qaytarilmagan). Berilmasa — to‘rttasi ham.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  status?: string;
}

export class CarrierParcelsSummaryDto {
  @ApiProperty({
    example: 163,
    description: 'Faol: yo‘lda / kuryerda / mijozni kutmoqda',
  })
  active!: number;

  @ApiProperty({
    example: 4,
    description: 'Bekor qilingan, hali kuryer qo‘lida (qaytarilmagan)',
  })
  cancelled_held!: number;

  @ApiProperty({ example: 167, description: '`active + cancelled_held`' })
  total!: number;

  @ApiProperty({
    example: 41200000,
    description: 'Faol posilkalar summasi (so‘m, `total_price`)',
  })
  active_amount!: number;
}

export class CarrierParcelItemDto {
  @ApiProperty({ example: '58420' }) id!: string;
  @ApiProperty({ example: 'EL-158420', nullable: true, type: String })
  order_number!: string | null;
  @ApiProperty({ example: 'waiting' }) status!: string;
  @ApiProperty({ example: 250000 }) total_price!: number;
  @ApiProperty({
    example: 250000,
    description: 'Mijozdan naqd: total_price − paid_online_amount',
  })
  cod_amount!: number;
  @ApiProperty({ example: 'address', nullable: true, type: String })
  where_deliver!: string | null;
  @ApiProperty({
    example: { name: 'Karimov J.', phone_number: '+998901234567' },
    nullable: true,
  })
  customer!: { name: string | null; phone_number: string | null } | null;
  @ApiProperty({ example: { id: '1', name: 'Toshkent sh.' }, nullable: true })
  region!: { id: string; name: string | null } | null;
  @ApiProperty({ example: { id: '12', name: 'Chilonzor' }, nullable: true })
  district!: { id: string; name: string | null } | null;
  @ApiProperty({ example: { id: '9', name: 'Moda House' }, nullable: true })
  market!: { id: string; name: string | null } | null;
  @ApiProperty({
    example: '2026-12-05T09:12:00.000Z',
    nullable: true,
    type: String,
    description: 'Kuryer qo‘liga o‘tgan payt',
  })
  last_handover_at!: string | null;
  @ApiProperty({
    example: '2026-12-04T10:00:00.000Z',
    nullable: true,
    type: String,
  })
  created_at!: string | null;
}

export class CarrierParcelsPageDto {
  @ApiProperty({ type: [CarrierParcelItemDto] }) items!: CarrierParcelItemDto[];
  @ApiProperty({ example: 167, description: 'Filtr bo‘yicha jami' })
  total!: number;
  @ApiProperty({ example: 1 }) page!: number;
  @ApiProperty({ example: 50 }) limit!: number;
  @ApiProperty({
    type: CarrierParcelsSummaryDto,
    nullable: true,
    description:
      'Filtrsiz sanoq (tab nishoni va «Ulardagi N posilka»); olinmasa `null`',
  })
  summary!: CarrierParcelsSummaryDto | null;
}

export class CarrierParcelsResponseDto {
  @ApiProperty({ example: 200 }) statusCode!: number;
  @ApiProperty({ example: 'carrier parcels' }) message!: string;
  @ApiProperty({ type: CarrierParcelsPageDto }) data!: CarrierParcelsPageDto;
}

export class CarrierRequestLogItemDto {
  @ApiProperty({ example: '1024' }) id!: string;
  @ApiProperty({ enum: [...CARRIER_REQUEST_KINDS], example: 'status' })
  kind!: string;
  @ApiProperty({ example: 'POST' }) method!: string;
  @ApiProperty({
    example: '/orderstatus/update',
    description:
      'Yo‘l naqshi (query’siz), masalan `/carrier/orders/:id/status`.',
  })
  path!: string;
  @ApiProperty({
    example: 400,
    description:
      'Mantiqiy javob kodi (Olcha yo‘llarida HTTP 200 ichidagi 400/404 ham shu yerda 400/404). 499 — mijoz ulanishni uzdi.',
  })
  status_code!: number;
  @ApiPropertyOptional({ example: 'CARRIER_COURIER_INACTIVE', nullable: true })
  error_code!: string | null;
  @ApiPropertyOptional({
    example: "status qiymati noma'lum: delivered (12 — kuryer yetkazdi, …)",
    nullable: true,
    description: 'Sabab yoki izoh (≤ 300 belgi). Shaxsiy ma’lumot yozilmaydi.',
  })
  message!: string | null;
  @ApiProperty({ example: 182 }) duration_ms!: number;
  @ApiProperty({ example: '2026-12-03T09:12:03.000Z' }) createdAt!: string;
}

class CarrierPageMetaDto {
  @ApiProperty({ example: 1 }) page!: number;
  @ApiProperty({ example: 50 }) limit!: number;
  @ApiProperty({ example: 1128 }) total!: number;
  @ApiProperty({ example: 23 }) totalPages!: number;
}

class CarrierRequestLogPageDto {
  @ApiProperty({ type: [CarrierRequestLogItemDto] })
  items!: CarrierRequestLogItemDto[];
  @ApiProperty({ type: CarrierPageMetaDto }) meta!: CarrierPageMetaDto;
}

export class CarrierRequestLogPageResponseDto {
  @ApiProperty({ example: 200 }) statusCode!: number;
  @ApiProperty({ example: 'carrier requests' }) message!: string;
  @ApiProperty({ type: CarrierRequestLogPageDto })
  data!: CarrierRequestLogPageDto;
}

export class CarrierKindActivityDto {
  @ApiProperty({ example: 163 }) count_24h!: number;
  @ApiProperty({ example: 901 }) count_7d!: number;
  @ApiProperty({ example: 2 }) errors_24h!: number;
  @ApiProperty({ example: 4 }) errors_7d!: number;
  @ApiPropertyOptional({ example: '2026-12-03T09:52:08.000Z', nullable: true })
  last_request_at!: string | null;
}

class CarrierActivityWindowDto {
  @ApiProperty({ example: '2026-12-02T10:00:00.000Z' }) since_24h!: string;
  @ApiProperty({ example: '2026-11-26T10:00:00.000Z' }) since_7d!: string;
}

class CarrierActivityDto {
  @ApiProperty({ example: '1' }) carrier_id!: string;
  @ApiProperty({ example: '2026-12-03T10:00:00.000Z' }) generated_at!: string;
  @ApiProperty({ type: CarrierActivityWindowDto })
  window!: CarrierActivityWindowDto;
  @ApiProperty({
    type: 'object',
    description: `Har amal turi (${CARRIER_REQUEST_KINDS.join(', ')}) — hammasi doim bor (0 bilan).`,
    additionalProperties: {
      $ref: '#/components/schemas/CarrierKindActivityDto',
    },
  })
  kinds!: Record<string, CarrierKindActivityDto>;
  @ApiProperty({ type: CarrierKindActivityDto }) total!: CarrierKindActivityDto;
  @ApiProperty({
    example: true,
    description:
      '24 soatda QR/skan (`qr` + `scan`) > 0 va natija (`status`) = 0 — «Natija kelmayapti».',
  })
  no_result_alert!: boolean;
  @ApiPropertyOptional({
    example: '2026-12-03',
    nullable: true,
    description:
      'Oxirgi «natija yo‘q» Telegram ogohlantirishi yuborilgan Toshkent kuni.',
  })
  no_result_alert_sent_on!: string | null;
}

export class CarrierActivityResponseDto {
  @ApiProperty({ example: 200 }) statusCode!: number;
  @ApiProperty({ example: 'carrier activity' }) message!: string;
  @ApiProperty({ type: CarrierActivityDto }) data!: CarrierActivityDto;
}

// ===== Tashqi kompaniya: /carrier/* =====

export class CarrierScanRequestDto {
  @ApiProperty({
    example: 'a1b2c3d4e5',
    description:
      'Posilka yorlig‘idagi QR qiymati (buyurtmaning qr_code_token).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  qr_token!: string;
}

export enum CarrierOrderStatus {
  SOLD = 'sold',
  PARTLY_SOLD = 'partly_sold',
  CANCELLED = 'cancelled',
  /**
   * YASHIRIN (egasi, 2026-11-14): faqat `carrier_accounts.rollback_enabled`
   * yoqiq akkauntga ruxsat (`CarrierOrderStatusWithRollbackRequestDto`).
   * Swagger enum'i, misollar, xato xabarlari va `docs/public/*` da YO'Q —
   * `carrier-public-docs.no-rollback.spec.ts` qo'riqlaydi. Ichki qo'llanma:
   * `docs/ops/carrier-rollback.md`.
   */
  ROLLBACK = 'rollback',
}

/**
 * Kompaniyaga ko'rinadigan statuslar — Swagger enum'i va HAR QANDAY status
 * xato xabari faqat shularni sanaydi (rollback yoqiq akkauntda ham).
 */
export const CARRIER_PUBLIC_ORDER_STATUSES: readonly CarrierOrderStatus[] = [
  CarrierOrderStatus.SOLD,
  CarrierOrderStatus.PARTLY_SOLD,
  CarrierOrderStatus.CANCELLED,
];

/**
 * `status` xato xabari — class-validator `IsEnum`/`IsIn` bilan AYNI shakl
 * (`translateValidationMessage` → "status: quyidagilardan biri bo'lishi
 * kerak: sold, partly_sold, cancelled"). Rollback o'chiq akkaunt `rollback`
 * yuborsa ham, istalgan noto'g'ri qiymat (`sould`) ham — aynan shu matn.
 */
export const carrierStatusValidationMessage = (property = 'status'): string =>
  `${property} must be one of the following values: ${CARRIER_PUBLIC_ORDER_STATUSES.join(', ')}`;

/**
 * Ruxsat etilgan statuslar DTO KLASSIGA bog'liq: `CarrierOrderStatusRequestDto`
 * — faqat ochiq uchtasi, `CarrierOrderStatusWithRollbackRequestDto` (statik
 * `rollbackAllowed = true`) — rollback ham. Klassni `CarrierStatusBodyPipe`
 * akkauntning `rollback_enabled` iga qarab tanlaydi — shu bois o'chiq
 * akkauntning `rollback` i noma'lum qiymat bilan AYNAN bir xil tekshiriladi
 * (boshqa maydon xatolari bilan birga ham).
 */
const IsCarrierOrderStatus = (): PropertyDecorator =>
  ValidateBy({
    name: 'isCarrierOrderStatus',
    validator: {
      validate: (value: unknown, args?: ValidationArguments): boolean => {
        const ctor = (args?.object as { constructor?: unknown } | undefined)
          ?.constructor as { rollbackAllowed?: unknown } | undefined;
        // Rollback FAQAT akkaunt ruxsati bilan — kelajakda hujjatga qaytarilib
        // `CARRIER_PUBLIC_ORDER_STATUSES` ga qo'shilsa ham toggle chetlanmaydi.
        if (value === CarrierOrderStatus.ROLLBACK) {
          return ctor?.rollbackAllowed === true;
        }
        return (CARRIER_PUBLIC_ORDER_STATUSES as readonly unknown[]).includes(
          value,
        );
      },
      defaultMessage: (args?: ValidationArguments): string =>
        carrierStatusValidationMessage(args?.property),
    },
  });

export class CarrierPartlySoldItemDto {
  @ApiPropertyOptional({
    example: '5501',
    description:
      'Buyurtma qatori id (scan javobidagi items[].id). Tavsiya etiladi.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  order_item_id?: string;

  @ApiPropertyOptional({
    type: String,
    example: '1',
    nullable: true,
    description: 'Katalog mahsuloti id — order_item_id berilmasa majburiy.',
  })
  @ValidateIf((item: CarrierPartlySoldItemDto) => !item.order_item_id)
  @IsString()
  @IsNotEmpty()
  product_id?: string | null;

  @ApiProperty({
    type: 'integer',
    example: 1,
    minimum: 0,
    description: 'SOTILGAN dona soni (0 — bu qatordan hech narsa sotilmadi).',
  })
  @Transform(toNumber)
  @IsInt()
  @Min(0)
  quantity!: number;
}

/**
 * `POST /carrier/orders/{id}/status` tanasi — kompaniyaga ko'rinadigan
 * (Swagger) shakl: `status` faqat sold / partly_sold / cancelled.
 */
export class CarrierOrderStatusRequestDto {
  /** Rollback ruxsati — faqat `CarrierOrderStatusWithRollbackRequestDto` da. */
  static readonly rollbackAllowed: boolean = false;

  @ApiProperty({
    enum: CARRIER_PUBLIC_ORDER_STATUSES,
    example: CarrierOrderStatus.SOLD,
    description:
      '`sold` — to‘liq sotildi; `partly_sold` — qisman (items + total_price majburiy); ' +
      '`cancelled` — bekor (reason majburiy).',
  })
  @IsCarrierOrderStatus()
  status!: CarrierOrderStatus;

  @ApiPropertyOptional({ example: 'Mijoz qabul qildi', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @ApiPropertyOptional({
    enum: CancelReason,
    example: CancelReason.CUSTOMER_REFUSED,
    description:
      '`cancelled` uchun majburiy. `OTHER` bo‘lsa comment ham majburiy.',
  })
  @ValidateIf(
    (dto: CarrierOrderStatusRequestDto) =>
      dto.status === CarrierOrderStatus.CANCELLED,
  )
  @IsEnum(CancelReason)
  reason?: CancelReason;

  @ApiPropertyOptional({
    example: 150000,
    minimum: 0,
    description:
      '`partly_sold` uchun majburiy: mijoz OLGAN tovarlarning to‘liq qiymati (so‘m), ' +
      'oldindan onlayn to‘langan qism (paid_online_amount) HAM shu ichida. Buyurtma ' +
      'summasidan oshmaydi. Siz yig‘adigan naqd = max(total_price − paid_online_amount, 0).',
  })
  @ValidateIf(
    (dto: CarrierOrderStatusRequestDto) =>
      dto.status === CarrierOrderStatus.PARTLY_SOLD,
  )
  @Transform(toNumber)
  @IsNumber()
  @Min(0)
  total_price?: number;

  @ApiPropertyOptional({
    type: [CarrierPartlySoldItemDto],
    description:
      '`partly_sold` uchun majburiy: buyurtmaning HAR BIR qatori va undan sotilgan dona soni.',
  })
  @ValidateIf(
    (dto: CarrierOrderStatusRequestDto) =>
      dto.status === CarrierOrderStatus.PARTLY_SOLD,
  )
  /**
   * ⚠️ class-transformer `@Type` ni `@Transform` dan OLDIN qo'llaydi: multipart
   * JSON satri `@Type` dan satr bo'lib o'tadi va `@Transform` dan keyin oddiy
   * obyektlar qoladi — ichki validatsiya va `quantity` ning raqamga
   * aylanishi ishlamasdi. Shu bois klass nusxasi shu yerda yaratiladi.
   */
  @Transform(({ value }: { value: unknown }) => {
    /**
     * Multipart'da `items` uch xil keladi: bitta JSON-massiv satri,
     * takroriy qismlar (har biri JSON-obyekt satri — Swagger UI va OpenAPI
     * generatorlari shunday yuboradi) yoki bitta obyekt. Hammasi massivga.
     */
    const asItem = (v: unknown): unknown => {
      if (typeof v !== 'string') return v;
      try {
        return JSON.parse(v.trim()) as unknown;
      } catch {
        return v;
      }
    };
    let parsed = toJsonArray({ value });
    if (Array.isArray(parsed)) {
      parsed = parsed.flatMap((v: unknown) => {
        const item = asItem(v);
        return Array.isArray(item) ? (item as unknown[]) : [item];
      });
    } else if (typeof parsed === 'string') {
      const item = asItem(parsed);
      parsed =
        item && typeof item === 'object' && !Array.isArray(item)
          ? [item]
          : item;
    } else if (parsed && typeof parsed === 'object') {
      parsed = [parsed];
    }
    return Array.isArray(parsed)
      ? parsed.map((item: unknown) =>
          item instanceof CarrierPartlySoldItemDto ||
          !item ||
          typeof item !== 'object'
            ? item
            : plainToInstance(CarrierPartlySoldItemDto, item),
        )
      : parsed;
  })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => CarrierPartlySoldItemDto)
  items?: CarrierPartlySoldItemDto[];

  @ApiPropertyOptional({
    example: true,
    description:
      'Almashtirish buyurtmasi: eski mahsulot mijozdan olindi. Almashtirish buyurtmasini sotishda majburiy true.',
  })
  @IsOptional()
  @Transform(toBooleanFlag)
  @IsBoolean()
  old_item_collected?: boolean;
}

/**
 * Rollback YOQIQ akkaunt (`carrier_accounts.rollback_enabled = true`) uchun
 * — maydonlar AYNI, faqat `status: rollback` ham qabul qilinadi. Swagger'ga
 * kirmaydi (hech qayerda `@ApiBody`/`getSchemaPath` da ishlatilmaydi).
 */
export class CarrierOrderStatusWithRollbackRequestDto extends CarrierOrderStatusRequestDto {
  static override readonly rollbackAllowed: boolean = true;
}

/**
 * `POST /carrier/orders/{id}/status` — Swagger'dagi tayyor so'rov misollari
 * (`application/json` → `examples`, "Try it out" da ro'yxat bo'lib chiqadi).
 * Tartib va kalitlar — hujjatdagi ro'yxat tartibi.
 *
 * ⚠️ Har bir misol endpoint validatsiyasidan (global ValidationPipe +
 * kontroller tekshiruvlari + order-service qoidalari) o'tishi SHART —
 * `carrier-status-examples.spec.ts` tekshiradi. Kontrakt (maydon, qoida)
 * shu yerda O'ZGARMAYDI: bu faqat hujjat.
 */
export const CARRIER_STATUS_REQUEST_EXAMPLES = {
  sold: {
    summary: 'Sotildi',
    value: { status: CarrierOrderStatus.SOLD, comment: 'Mijoz qabul qildi' },
  },
  sold_exchange: {
    summary: 'Sotildi (almashtirish, eski tovar olindi)',
    value: { status: CarrierOrderStatus.SOLD, old_item_collected: true },
  },
  partly_sold: {
    summary: 'Qisman sotildi (har bir qator + sotilgan dona)',
    description:
      '2 qatorli buyurtma: 5501-qatordan 1 dona sotildi, 5502-qatordan hech narsa ' +
      '(`quantity: 0`). `items` da buyurtmaning HAR BIR qatori bo‘lishi shart. ' +
      '`total_price` — mijoz olgan tovarlar qiymati (onlayn to‘langan qism ham ichida).',
    value: {
      status: CarrierOrderStatus.PARTLY_SOLD,
      total_price: 150000,
      items: [
        { order_item_id: '5501', quantity: 1 },
        { order_item_id: '5502', quantity: 0 },
      ],
      comment: 'Mijoz faqat bittasini oldi',
    },
  },
  cancelled: {
    summary: 'Bekor qilindi (mijoz rad etdi)',
    value: {
      status: CarrierOrderStatus.CANCELLED,
      reason: CancelReason.CUSTOMER_REFUSED,
      comment: 'Mijoz rad etdi',
    },
  },
  cancelled_other: {
    summary: 'Bekor qilindi (boshqa sabab — izoh majburiy)',
    value: {
      status: CarrierOrderStatus.CANCELLED,
      reason: CancelReason.OTHER,
      comment: 'Mijoz boshqa shaharga ko‘chib ketgan',
    },
  },
} as const satisfies Record<
  string,
  { summary: string; description?: string; value: object }
>;

const CARRIER_LIST_STATUSES = Object.values(Order_status) as string[];

export class CarrierOrderListQueryDto {
  @ApiPropertyOptional({
    example: 'waiting,sold',
    description: `Vergul bilan ajratilgan holatlar: ${CARRIER_LIST_STATUSES.join(', ')}.`,
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({
    example: '2026-11-01',
    description:
      'Boshlanish kuni (YYYY-MM-DD, Toshkent vaqti, kun kiradi). Filtr BUYURTMA ' +
      'YARATILGAN sana bo‘yicha (biriktirilgan yoki sotilgan sana emas).',
  })
  @IsOptional()
  @Matches(DATE_ONLY_RE, { message: 'from YYYY-MM-DD bo‘lishi kerak' })
  from?: string;

  @ApiPropertyOptional({
    example: '2026-11-10',
    description:
      'Tugash kuni (YYYY-MM-DD, Toshkent vaqti, kun kiradi) — buyurtma yaratilgan sana.',
  })
  @IsOptional()
  @Matches(DATE_ONLY_RE, { message: 'to YYYY-MM-DD bo‘lishi kerak' })
  to?: string;

  @ApiPropertyOptional({ example: 1, minimum: 1 })
  @IsOptional()
  @Transform(toNumber)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 50, enum: [10, 25, 50, 100] })
  @IsOptional()
  @Transform(toNumber)
  @IsIn([10, 25, 50, 100])
  limit?: number;
}

export class CarrierCashboxQueryDto {
  @ApiPropertyOptional({
    example: '2026-11-01',
    description:
      'Tarix boshi (YYYY-MM-DD, Toshkent kuni). Berilmasa — `to` dan 29 kun oldin ' +
      '(ya’ni oxirgi 30 kun). Oraliq 92 kundan oshmaydi. Balansga ta’sir qilmaydi.',
  })
  @IsOptional()
  @Matches(DATE_ONLY_RE, { message: 'from YYYY-MM-DD bo‘lishi kerak' })
  from?: string;

  @ApiPropertyOptional({
    example: '2026-11-10',
    description: 'Tarix oxiri (YYYY-MM-DD, Toshkent kuni). Berilmasa — bugun.',
  })
  @IsOptional()
  @Matches(DATE_ONLY_RE, { message: 'to YYYY-MM-DD bo‘lishi kerak' })
  to?: string;
}

export class CarrierReturnRequestDto {
  @ApiProperty({
    type: [String],
    example: ['901', '905'],
    description:
      'Elchi filialiga qaytariladigan BEKOR QILINGAN posilkalar id’lari (sizda turgan, ' +
      'holati `cancelled`; qisman sotuvdan ajralgan qism ham). 1–50 ta.',
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @Matches(BIGINT_ID_RE, {
    each: true,
    message: 'order_ids — buyurtma id’lari',
  })
  order_ids!: string[];
}

/** Ichki: status listi uchun ruxsat etilgan qiymatlar. */
export const CARRIER_ORDER_LIST_STATUSES: readonly string[] =
  CARRIER_LIST_STATUSES;

// ===== Javob sxemalari (faqat Swagger hujjati uchun) =====
//
// ⚠️ Maydonlar `toCarrierOrderView` / `toCarrierCashboxView` bilan kontrakt
// testida solishtiriladi (`carrier-api-docs-contract.spec.ts`).

/** Viloyat / tuman — nom EMAS, rasmiy SOATO kodi (`toCarrierOrderView` → `geoRef`). */
export class CarrierGeoRefDto {
  @ApiProperty({ example: '2', description: 'Elchi ichki id' })
  id!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '1726294',
    description:
      'Rasmiy SOATO kodi (viloyat — 4 xona, tuman — 7 xona). null — bu hudud uchun kod ' +
      'Elchi’da yo‘q (id dan foydalaning).',
  })
  soato_code!: string | null;
}

export class CarrierReplacementDto {
  @ApiProperty({
    example: '880',
    description: 'Qaysi buyurtma o‘rniga (eski buyurtma id)',
  })
  of_order_id!: string;

  @ApiProperty({
    example: true,
    description:
      'true — sotishda old_item_collected: true SHART (eski mahsulotni oling)',
  })
  old_item_required!: boolean;
}

export class CarrierRefDto {
  @ApiProperty({ example: '7' })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Chilonzor' })
  name!: string | null;
}

export class CarrierCustomerDto {
  @ApiProperty({ type: String, nullable: true, example: 'Ali Valiyev' })
  name!: string | null;

  @ApiProperty({ type: String, nullable: true, example: '+998901112233' })
  phone_number!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  extra_number!: string | null;
}

export class CarrierOrderItemDto {
  @ApiProperty({
    example: '5501',
    description: 'Qator id — partly_sold da items[].order_item_id',
  })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: '1' })
  product_id!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Kurtka' })
  name!: string | null;

  @ApiProperty({ example: 2 })
  quantity!: number;
}

export class CarrierOrderDto {
  @ApiProperty({
    example: '900',
    description: 'POST /carrier/orders/{id}/status uchun',
  })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'E-900' })
  order_number!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'a1b2c3d4e5' })
  qr_token!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'Qisman sotuvdan ajralgan sotilmagan qism bo‘lsa — asl buyurtma',
  })
  parent_order_id!: string | null;

  @ApiProperty({ example: 'waiting', description: 'Elchi’dagi holat' })
  status!: string;

  @ApiProperty({ example: 200000, description: 'Buyurtma summasi, so‘m' })
  total_price!: number;

  @ApiProperty({ example: 50000, description: 'Oldindan onlayn to‘langan' })
  paid_online_amount!: number;

  @ApiProperty({
    example: 150000,
    description:
      'Mijozdan NAQD olinadigan summa = total_price − paid_online_amount',
  })
  cod_amount!: number;

  @ApiProperty({ type: String, nullable: true, example: 'address' })
  where_deliver!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Chilonzor 5, 12-uy' })
  address!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  comment!: string | null;

  @ApiProperty({ type: CarrierCustomerDto, nullable: true })
  customer!: CarrierCustomerDto | null;

  @ApiProperty({
    type: CarrierGeoRefDto,
    nullable: true,
    description: 'Viloyat — SOATO kodi bilan (nom yuborilmaydi)',
  })
  region!: CarrierGeoRefDto | null;

  @ApiProperty({
    type: CarrierGeoRefDto,
    nullable: true,
    description: 'Tuman — SOATO kodi bilan (nom yuborilmaydi)',
  })
  district!: CarrierGeoRefDto | null;

  @ApiProperty({
    type: CarrierRefDto,
    nullable: true,
    description: 'Sotuvchi',
  })
  market!: CarrierRefDto | null;

  @ApiProperty({
    type: () => CarrierReplacementDto,
    nullable: true,
    description:
      'Almashtirish buyurtmasi bo‘lsa — eski mahsulot mijozdan olinishi kerak; aks holda null',
  })
  replacement!: CarrierReplacementDto | null;

  @ApiProperty({ type: [CarrierOrderItemDto] })
  items!: CarrierOrderItemDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-11-09T10:00:00.000Z',
  })
  created_at!: string | null;
}

class CarrierEnvelopeDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'ok' })
  message!: string;
}

export class CarrierPingCarrierDto {
  @ApiProperty({ example: '3' })
  id!: string;

  @ApiProperty({ example: 'BTS Express' })
  name!: string;
}

export class CarrierPingDataDto {
  @ApiProperty({ example: true })
  authenticated!: boolean;

  @ApiProperty({ type: CarrierPingCarrierDto })
  carrier!: CarrierPingCarrierDto;
}

export class CarrierPingResponseDto extends CarrierEnvelopeDto {
  @ApiProperty({ type: CarrierPingDataDto })
  data!: CarrierPingDataDto;
}

export class CarrierScanDataDto {
  @ApiProperty({
    example: true,
    description: 'true — posilka shu skanda sizga qabul qilindi (waiting)',
  })
  received!: boolean;

  @ApiProperty({
    type: CarrierOrderDto,
    nullable: true,
    description:
      'Buyurtma. null (refreshed: false) — posilka QABUL QILINDI, lekin ma’lumotni hozir ' +
      'o‘qib bo‘lmadi: keyinroq qayta skanerlang (received: false bilan keladi — bu normal).',
  })
  order!: CarrierOrderDto | null;

  @ApiProperty({ example: true })
  refreshed!: boolean;
}

export class CarrierScanResponseDto extends CarrierEnvelopeDto {
  @ApiProperty({ type: CarrierScanDataDto })
  data!: CarrierScanDataDto;
}

export class CarrierStatusDataDto {
  @ApiProperty({
    type: CarrierOrderDto,
    nullable: true,
    description:
      'Yangilangan buyurtma. null — holat QABUL QILINDI, lekin yangilangan buyurtmani hozir ' +
      'o‘qib bo‘lmadi (refreshed: false): GET /carrier/orders bilan keyinroq oling, QAYTA YUBORMANG.',
  })
  order!: CarrierOrderDto | null;

  @ApiProperty({ example: true })
  refreshed!: boolean;
}

export class CarrierReturnDataDto {
  @ApiProperty({
    example: '77',
    description:
      'Qaytarish pochtasi id — posilkalarni Elchi filialiga shu bilan topshirasiz',
  })
  post_id!: string;

  @ApiProperty({ type: [String], example: ['901', '905'] })
  order_ids!: string[];
}

export class CarrierReturnResponseDto extends CarrierEnvelopeDto {
  @ApiProperty({ type: CarrierReturnDataDto })
  data!: CarrierReturnDataDto;
}

export class CarrierStatusResponseDto extends CarrierEnvelopeDto {
  @ApiProperty({ type: CarrierStatusDataDto })
  data!: CarrierStatusDataDto;
}

export class CarrierOrderListDataDto {
  @ApiProperty({ type: [CarrierOrderDto] })
  items!: CarrierOrderDto[];

  @ApiProperty({ example: 1 })
  total!: number;

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 50 })
  limit!: number;
}

export class CarrierOrderListResponseDto extends CarrierEnvelopeDto {
  @ApiProperty({ type: CarrierOrderListDataDto })
  data!: CarrierOrderListDataDto;
}

export class CarrierCashboxEntryDto {
  @ApiProperty({ example: '7001' })
  id!: string;

  @ApiProperty({
    enum: ['income', 'expense'],
    example: 'income',
    description: 'income — kirim, expense — chiqim',
  })
  type!: string;

  @ApiProperty({
    example: 'sell',
    description:
      'Manba: sell — sotuv, cancel — bekor, correction — tuzatish (Elchi operatori), ' +
      'courier_payment — Elchi’ga topshirilgan naqd, extra_cost, payment_reversal — to‘lov ' +
      'tuzatishi. Ro‘yxat OCHIQ — yangi qiymat paydo bo‘lishi mumkin.',
  })
  source_type!: string;

  @ApiProperty({
    example: 125000,
    description:
      'Doim musbat; yo‘nalish `type` da. `sell` qatori ham `expense` bo‘lishi mumkin ' +
      '(oldindan to‘langan buyurtma — Elchi sizga qarzdor).',
  })
  amount!: number;

  @ApiProperty({
    example: 125000,
    description: 'Shu harakatdan keyingi balans',
  })
  balance_after!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '900',
    description: 'Buyurtma bilan bog‘liq qatorda — buyurtma id',
  })
  order_id!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'cash' })
  payment_method!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  comment!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-11-09T12:30:00.000Z',
  })
  created_at!: string | null;
}

export class CarrierCashboxDataDto {
  @ApiProperty({
    example: '2026-10-12',
    description: 'Tarix oynasi boshi (Toshkent kuni)',
  })
  from!: string;

  @ApiProperty({
    example: '2026-11-10',
    description: 'Tarix oynasi oxiri (Toshkent kuni)',
  })
  to!: string;

  @ApiProperty({
    example: 125000,
    description: 'Joriy balans — Elchi’ga topshirilishi kerak bo‘lgan summa',
  })
  balance!: number;

  @ApiProperty({ example: 125000, description: 'Davrdagi jami kirim' })
  income!: number;

  @ApiProperty({ example: 0, description: 'Davrdagi jami chiqim' })
  outcome!: number;

  @ApiProperty({ type: [CarrierCashboxEntryDto] })
  history!: CarrierCashboxEntryDto[];
}

export class CarrierCashboxResponseDto extends CarrierEnvelopeDto {
  @ApiProperty({ type: CarrierCashboxDataDto })
  data!: CarrierCashboxDataDto;
}

export class CarrierErrorResponseDto {
  @ApiProperty({ example: 404 })
  statusCode!: number;

  @ApiProperty({ example: 'Buyurtma topilmadi yoki sizga biriktirilmagan' })
  message!: string;

  @ApiPropertyOptional({
    type: String,
    example: 'CARRIER_IDEMPOTENCY_KEY_STALE',
    description:
      'Mashina o‘qiydigan kod (bo‘lsa): CARRIER_IDEMPOTENCY_KEY_REQUIRED (400), ' +
      'CARRIER_COURIER_INACTIVE (403), CARRIER_IDEMPOTENCY_KEY_STALE (409 — yangi kalit), ' +
      'IDEMPOTENCY_IN_PROGRESS (409 — ayni kalit bilan kutib), IDEMPOTENCY_KEY_MISMATCH (422), ' +
      'CARRIER_KEY_CHECK_UNAVAILABLE / CARRIER_TEMPORARILY_UNAVAILABLE (503 — ayni kalit bilan). ' +
      'Qarorni matnga emas, statusCode + code ga qarab qiling.',
  })
  code?: string;

  @ApiPropertyOptional({
    example: 'eaff465b-4c89-4721-b7c8-30cf22fb403e',
    description: 'Muammo bo‘lganda Elchi jamoasiga yuboring',
  })
  trace_id?: string;
}

// ─────────────────────────────────────────────────────────────────────────
// OLCHA USLUBI (ega 2026-11-27) — https://api.olchamarket.uz/swagger dagi
// `AuthTokenRequest/Response` va `QrOrderRequest/Response` bilan AYNI maydonlar.
// So'rov tanasi global ValidationPipe'dan O'TMAYDI (xato Olcha shaklida
// bo'lsin): tekshiruv kontrollerda. Bu sinflar faqat Swagger uchun.
// ─────────────────────────────────────────────────────────────────────────

export class CarrierAuthTokenRequestDto {
  @ApiProperty({
    example: '3',
    description:
      'Login — carrier akkaunt ID raqami (Elchi operatori API kalit bilan birga beradi).',
  })
  username!: string;

  @ApiProperty({
    example: 'elc_…',
    format: 'password',
    description: 'Parol — carrier API kaliti (`elc_` bilan boshlanadi).',
  })
  password!: string;
}

export class CarrierAuthTokenResponseDto {
  @ApiProperty({
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
    description: 'JWT access token',
  })
  access_token!: string;

  @ApiProperty({ example: 'Bearer' })
  token_type!: string;

  @ApiProperty({
    example: 3600,
    description: 'Token amal qilish muddati (soniyalarda)',
  })
  expires_in!: number;
}

/** Olcha (Yii2) xato shakli: 401/403/429 va `/carrier/auth/token` xatolari. */
export class CarrierOlchaErrorDto {
  @ApiProperty({ example: 'Unauthorized' })
  name!: string;

  @ApiProperty({ example: 'Invalid username or password.' })
  message!: string;

  @ApiProperty({ example: 0, description: 'Olcha kabi doim 0' })
  code!: number;

  @ApiProperty({ example: 401 })
  status!: number;

  @ApiPropertyOptional({
    example: 'CARRIER_COURIER_INACTIVE',
    description: 'Elchi qo‘shimchasi: mashina o‘qiydigan kod (bo‘lsa)',
  })
  error_code?: string;

  @ApiPropertyOptional({
    example: 'eaff465b-4c89-4721-b7c8-30cf22fb403e',
    description:
      'Elchi qo‘shimchasi: muammo bo‘lganda Elchi jamoasiga yuboring',
  })
  trace_id?: string;
}

export class CarrierQrOrderRequestDto {
  @ApiProperty({
    example: '1737123456789123',
    description:
      'Posilka yorlig‘idagi QR qiymati (`/carrier/scan` dagi `qr_token` bilan bir xil).',
  })
  qr_code!: string;
}

export class CarrierQrOrderDataDto {
  @ApiProperty({ example: 12345 })
  id!: number;

  @ApiProperty({ example: 'Alisher Navoiy' })
  full_name!: string;

  @ApiProperty({ example: '998901234567' })
  phone!: string;

  @ApiProperty({
    example: '998909876543',
    description: 'Yo‘q bo‘lsa bo‘sh satr',
  })
  additional_phone!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 1726,
    description: 'Viloyat SOATO kodi (4 xona); noma’lum bo‘lsa null',
  })
  region!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 1726294,
    description: 'Tuman SOATO kodi (7 xona); noma’lum bo‘lsa null',
  })
  district!: number | null;

  @ApiProperty({ example: 'Chilonzor 10-kvartal, 5-uy' })
  address!: string;

  @ApiProperty({ example: 'Qo‘ng‘iroq qiling' })
  comment!: string;

  @ApiProperty({
    example: 0,
    description: 'Elchi’da doim 0 — yetkazish haqi total_price ichida',
  })
  delivery_price!: number;

  @ApiProperty({
    example: 250000,
    description: 'Mijozdan olinadigan naqd (onlayn to‘langan qism ayirilgan)',
  })
  total_price!: number;

  @ApiProperty({ example: 2 })
  total_count!: number;

  @ApiProperty({
    example: '2025-01-20 14:30:00',
    description: 'Toshkent vaqti',
  })
  created_at!: string;

  @ApiProperty({ example: "Mahsulot nomi x 2 = 250 000 so'm" })
  items!: string;

  @ApiProperty({
    example: 'waiting',
    description: 'Elchi qo‘shimchasi: buyurtma holati',
  })
  status!: string;

  @ApiProperty({
    example: 0,
    description: 'Elchi qo‘shimchasi: oldindan onlayn to‘langan qism (so‘m)',
  })
  paid_online_amount!: number;
}

export class CarrierQrOrderResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiProperty({ example: 'Buyurtma topildi' })
  msg!: string;

  @ApiProperty({ type: CarrierQrOrderDataDto })
  data!: CarrierQrOrderDataDto;
}

/** `qrorder/find` biznes-xatosi (HTTP 200 da 400/404, 5xx — o'z holati bilan). */
export class CarrierQrOrderFailDto {
  @ApiProperty({ example: false })
  success!: boolean;

  @ApiProperty({ example: 'Buyurtma topilmadi yoki sizga biriktirilmagan' })
  msg!: string;

  @ApiProperty({ example: 404, description: '400 | 404 | 503 | 504' })
  status!: number;

  @ApiPropertyOptional({ example: 'CARRIER_TEMPORARILY_UNAVAILABLE' })
  error_code?: string;

  @ApiPropertyOptional({ example: 'eaff465b-4c89-4721-b7c8-30cf22fb403e' })
  trace_id?: string;
}
