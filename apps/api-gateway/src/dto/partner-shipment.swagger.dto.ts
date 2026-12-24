import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  normalizeUzPhone,
  PRODUCT_WEIGHT_KG_DECIMALS,
  PRODUCT_WEIGHT_KG_MAX,
  PRODUCT_WEIGHT_KG_MIN,
  RECEIPT_MXIK_RE,
  RECEIPT_NAME_MAX,
  RECEIPT_PACKAGE_CODE_RE,
  RECEIPT_TIN_RE,
} from '@app/common';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  Equals,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { DimensionField, MaxDecimals } from './delivery-pricing.swagger.dto';

/** BE-135: chek maydonlari to'plam bo'lib keladi (integration-service tekshiradi). */
const RECEIPT_SET_NOTE =
  "Fiskal chek uchun. Chek maydonlari TO'PLAM: hamma qatorda `price` va " +
  '`fiscal`, buyurtmada `delivery_price`; Σ(price × quantity) + ' +
  "delivery_price = cod_amount bo'lmasa — 400.";

const trimText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Mijoz to'laydigan yetkazish (POST va PATCH da bir xil). */
const DeliveryPriceField = () =>
  applyDecorators(
    ApiPropertyOptional({
      type: Number,
      minimum: 0,
      example: 25000,
      description: `Mijoz to'laydigan yetkazish, butun so'm (0 — bepul). \`cod_amount\` ichida, pul hisobini o'zgartirmaydi. ${RECEIPT_SET_NOTE}`,
    }),
    IsOptional(),
    IsInt({ message: "delivery_price butun so'm bo'lishi kerak" }),
    Min(0, { message: "delivery_price manfiy bo'lmasligi kerak" }),
  );

const ITEM_MEASURE_NOTE =
  "Yuborilsa `external_product_id` bo'yicha yaratilgan mahsulotga yoziladi.";

export class ShipmentCustomerDto {
  @ApiProperty({ example: 'Ali Valiyev' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  /**
   * ⚠️ TELEFON NORMALLASHTIRILADI (zfPNDCCr).
   *
   * Ilgari faqat `@IsString()` edi: "not-a-phone" ham o'tardi, mijoz esa
   * telefon bo'yicha XOM satrda idempotent bo'lgani uchun bitta odam
   * formatiga qarab ("998900000001", "900000001", "+998 90 000 00 01") Elchida
   * uch xil mijozga bo'linardi. Endi qabul qilinadigan har shakl kanonik
   * `+998XXXXXXXXX` ga keltiriladi, yaroqsizi 400.
   */
  @ApiProperty({
    example: '+998901234567',
    description:
      "O'zbekiston raqami. Qabul qilinadi: +998XXXXXXXXX, 998XXXXXXXXX, " +
      '0XXXXXXXXX, XXXXXXXXX (probel/qavs/defis bilan ham) — Elchi ' +
      '+998XXXXXXXXX ga keltiradi.',
  })
  @Transform(({ value }) => normalizeUzPhone(value) ?? value)
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+998\d{9}$/, {
    message: "phone noto'g'ri — +998XXXXXXXXX formatidagi raqam kerak",
  })
  phone!: string;
}

/** Fiskal chek qatori (BE-135) — komissiya tovari, komitent — optovik. */
export class ShipmentItemFiscalDto {
  @ApiProperty({
    example: 'Simsiz quloqchin',
    maxLength: RECEIPT_NAME_MAX,
    description: 'Chekdagi tovar nomi',
  })
  @Transform(trimText)
  @IsString({ message: "name (chekdagi nom) matn bo'lishi kerak" })
  @IsNotEmpty({ message: "name (chekdagi nom) bo'sh bo'lmasligi kerak" })
  @MaxLength(RECEIPT_NAME_MAX, {
    message: `name (chekdagi nom) ${RECEIPT_NAME_MAX} belgidan oshmasligi kerak`,
  })
  name!: string;

  @ApiProperty({
    example: '06402001001000000',
    pattern: RECEIPT_MXIK_RE.source,
    description: 'MXIK (IKPU) kodi — 17 raqam, SATR',
  })
  @Matches(RECEIPT_MXIK_RE, {
    message: "mxik_code 17 ta raqamdan iborat satr bo'lishi kerak",
  })
  mxik_code!: string;

  @ApiProperty({
    example: '1505012',
    pattern: RECEIPT_PACKAGE_CODE_RE.source,
    description: 'Qadoq kodi (soliq klassifikatori) — 1–20 raqam, SATR',
  })
  @Matches(RECEIPT_PACKAGE_CODE_RE, {
    message: "package_code 1–20 ta raqamdan iborat satr bo'lishi kerak",
  })
  package_code!: string;

  @ApiProperty({
    example: '301234567',
    pattern: RECEIPT_TIN_RE.source,
    description: 'Komitent (optovik) STIRi — 9 raqam, SATR',
  })
  @Matches(RECEIPT_TIN_RE, {
    message: "commitent_tin (STIR) 9 ta raqamdan iborat satr bo'lishi kerak",
  })
  commitent_tin!: string;

  @ApiProperty({
    type: Boolean,
    enum: [true],
    example: true,
    description: 'Komissioner belgisi — hozircha faqat `true`',
  })
  @Equals(true, { message: "commission true bo'lishi kerak" })
  commission!: boolean;
}

export class ShipmentItemDto {
  @ApiProperty({ example: 'Kitob' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ example: 2, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  quantity?: number;

  /**
   * Hamkor tizimidagi mahsulot id.
   *
   * Berilsa, Elchi shu id bo'yicha katalogdan mahsulotni topadi — yo'q bo'lsa
   * AVTOMATIK yaratadi, bor bo'lsa qayta ishlatadi. Shu orqali hamkor
   * mahsulotlari hisobot va qidiruvda ko'rinadi.
   *
   * NOM bo'yicha bog'lanmaydi: nom o'zgaruvchan, va nom bo'yicha bog'lansa
   * hamkor nomni tuzatgan zahoti katalogda dublikat paydo bo'lardi.
   *
   * Berilmasa, eski xulq saqlanadi: nom faqat matn bo'lib yoziladi.
   */
  @ApiPropertyOptional({
    description:
      'Hamkor tizimidagi mahsulot id — katalog bog‘lanishi shu bo‘yicha (nom bo‘yicha emas)',
    example: 'a3f1c8e2-7b44-4d91-9f02-1c5e6d8a4b30',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  external_product_id?: string;

  /**
   * 6tGZzupr: o'lchov IXTIYORIY — eski hamkor so'rovi o'zgarishsiz o'tadi.
   * Yuborilgani avtomatik mahsulotga yoziladi; yuborilmasa posilka baribir
   * qabul qilinadi, mahsulot «o'lchov kutilmoqda» bo'lib qoladi.
   */
  @ApiPropertyOptional({
    type: Number,
    minimum: PRODUCT_WEIGHT_KG_MIN,
    maximum: PRODUCT_WEIGHT_KG_MAX,
    example: 1.2,
    description: `Og'irlik, kg (ko'pi bilan ${PRODUCT_WEIGHT_KG_DECIMALS} kasr). ${ITEM_MEASURE_NOTE}`,
  })
  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: 'weight_kg — 0 dan katta son (kg)' },
  )
  @MaxDecimals(
    PRODUCT_WEIGHT_KG_DECIMALS,
    `weight_kg — ko'pi bilan ${PRODUCT_WEIGHT_KG_DECIMALS} kasrli son (kg)`,
  )
  @Min(PRODUCT_WEIGHT_KG_MIN, {
    message: "weight_kg 0 dan katta bo'lishi kerak",
  })
  @Max(PRODUCT_WEIGHT_KG_MAX, {
    message: `weight_kg ${PRODUCT_WEIGHT_KG_MAX} kg dan oshmasligi kerak`,
  })
  weight_kg?: number;

  @DimensionField('length_cm', 'Uzunlik', 30, ITEM_MEASURE_NOTE)
  length_cm?: number;

  @DimensionField('width_cm', 'Kenglik', 22, ITEM_MEASURE_NOTE)
  width_cm?: number;

  @DimensionField('height_cm', 'Balandlik', 15, ITEM_MEASURE_NOTE)
  height_cm?: number;

  /** BE-135: IXTIYORIY — chek maydonlarisiz eski so'rov o'zgarishsiz o'tadi. */
  @ApiPropertyOptional({
    type: Number,
    minimum: 0,
    example: 425000,
    description: `Bir dona sotuv narxi, butun so'm. ${RECEIPT_SET_NOTE}`,
  })
  @IsOptional()
  @IsInt({ message: "price butun so'm bo'lishi kerak" })
  @Min(0, { message: "price manfiy bo'lmasligi kerak" })
  price?: number;

  @ApiPropertyOptional({
    type: ShipmentItemFiscalDto,
    description: RECEIPT_SET_NOTE,
  })
  @IsOptional()
  @IsObject({ message: "fiscal obyekt bo'lishi kerak" })
  @ValidateNested()
  @Type(() => ShipmentItemFiscalDto)
  fiscal?: ShipmentItemFiscalDto;
}

/** `POST /partner/shipments` — kontrakt: docs/public/MARKETPLACE_API.md §5.2. */
export class CreatePartnerShipmentRequestDto {
  @ApiProperty({ description: 'Marketplace buyurtma id (idempotency kaliti)' })
  @IsString()
  @IsNotEmpty()
  external_order_id!: string;

  @ApiProperty({ description: 'Sotuvchining Elchi market id (§3.2)' })
  @IsString()
  @IsNotEmpty()
  elchi_market_id!: string;

  @ApiProperty({ type: ShipmentCustomerDto })
  @IsObject()
  @ValidateNested()
  @Type(() => ShipmentCustomerDto)
  customer!: ShipmentCustomerDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  region_id?: string;

  @ApiProperty({ description: 'Tuman id (customer uchun majburiy)' })
  @IsString()
  @IsNotEmpty()
  district_id!: string;

  @ApiPropertyOptional({ enum: ['center', 'address'], default: 'center' })
  @IsOptional()
  @IsIn(['center', 'address'])
  where_deliver?: string;

  @ApiPropertyOptional({ type: [ShipmentItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ShipmentItemDto)
  items?: ShipmentItemDto[];

  @ApiProperty({
    example: 0,
    description: '0 = prepaid (online), >0 = COD (kuryer yig‘adi)',
  })
  @IsNumber()
  @Min(0)
  cod_amount!: number;

  @ApiPropertyOptional({ description: 'Buyurtma qiymati (total_price uchun)' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  subtotal?: number;

  @DeliveryPriceField()
  delivery_price?: number;

  @ApiPropertyOptional({
    example: 'a1b2c3d4e5f6a1b2c3d4e5f6',
    description:
      "Hamkor YORLIG'IDAGI QR qiymati. Berilsa Elchi shu tokenni buyurtmaga " +
      "yozadi va posilkani skanerlash ishlaydi. Berilmasa Elchi o'z tokenini " +
      "yaratadi va hamkor yorlig'i skanerda TOPILMAYDI.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,128}$/, {
    message:
      'label_token 8-128 belgidan iborat bo‘lishi va faqat harf/raqam/_/- ' +
      'saqlashi kerak',
  })
  label_token?: string;

  /**
   * KIRUVCHI QOP (batch) — bitta qopda ketayotgan posilkalar guruhi.
   *
   * ⚠️ BU MAYDONLAR SHU YERDA E'LON QILINISHI SHART. Gateway
   * `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` bilan
   * ishlaydi — DTO da yo'q maydon 400 bilan RAD ETILADI. Men aynan shu
   * tuzoqqa tushdim: maydonlarni ichki servis tipiga qo'shdim-u DTO ga
   * qo'shmadim, va butun jo'natish yo'li "property batch_ref should not
   * exist" bilan yiqildi.
   *
   * `batch_label_token` — QOP USTIDAGI QR. Elchi operatori uni bitta marta
   * skanerlaganda qopdagi BARCHA posilka qabul qilinadi.
   */
  @ApiPropertyOptional({
    description:
      "Hamkor tomonidagi qop/pochta id'si — kiruvchi ekranda guruhlash uchun.",
    example: 'post-77',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  batch_ref?: string;

  @ApiPropertyOptional({
    description:
      'QOP USTIDAGI QR token. Elchi operatori bitta skan bilan butun qopni ' +
      'qabul qiladi. Formati `label_token` bilan bir xil.',
    example: 'BAG-2026-0915-77',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,128}$/, {
    message:
      'batch_label_token 8-128 belgidan iborat bo‘lishi va faqat ' +
      'harf/raqam/_/- saqlashi kerak',
  })
  batch_label_token?: string;

  @ApiPropertyOptional({
    description:
      'Shu qopda ketayotgan posilka soni — HAMKOR aytgan son. Elchi uni ' +
      'o‘zi sanagan son bilan solishtiradi (qop to‘liq yetib keldimi).',
    example: 12,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  batch_size?: number;

  @ApiPropertyOptional({
    description:
      'Operator izohi — Elchi kuryeri yetkazishda ko‘radi (TzuuOKI3).',
    example: 'Eshik kodi 1234; faqat ertalab',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

/**
 * `PATCH /partner/shipments/:id` — yuborilgan posilkani YANGILASH (Fnu6PRya).
 *
 * Ilgari yangilash yo'li umuman yo'q edi: takroriy `POST` idempotent bo'lib
 * birinchi narx/manzilni abadiy muzlatardi va hamkorda o'zgargan narx kuryerga
 * hech qachon yetmasdi. Barcha maydon ixtiyoriy — faqat yuborilgani o'zgaradi.
 *
 * Qoidalar Elchi'ning ichki tahrir qoidalari bilan AYNI:
 *   • narx (`cod_amount`/`subtotal`) va `items` — faqat posilka Elchi'da
 *     QABUL QILINMAGUNCHA (`created`/`new`), aks holda 409;
 *   • manzil — filialga jo'natilmaguncha;
 *   • yakuniy holatdagi (sotilgan/bekor/qaytarilgan) posilka — 409.
 */
export class UpdatePartnerShipmentRequestDto {
  @ApiPropertyOptional({
    example: 180000,
    description: "Kuryer yig'adigan summa (0 = to'liq prepaid)",
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  cod_amount?: number;

  @ApiPropertyOptional({ description: 'Buyurtma qiymati (total_price)' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  subtotal?: number;

  @DeliveryPriceField()
  delivery_price?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  region_id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  district_id?: string;

  @ApiPropertyOptional({ enum: ['center', 'address'] })
  @IsOptional()
  @IsIn(['center', 'address'])
  where_deliver?: string;

  @ApiPropertyOptional({ type: [ShipmentItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ShipmentItemDto)
  items?: ShipmentItemDto[];

  @ApiPropertyOptional({ example: 'Eshik kodi 1234' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

/** `POST /partner/shipments/status` — ko'p posilka holati bitta so'rovda (M4ViM9jz). */
export class PartnerShipmentsStatusRequestDto {
  @ApiProperty({
    type: [String],
    example: ['1251133', '0bc26034-fe57-4175-81ef-0d9990e84834'],
    description:
      'shipment_id yoki external_order_id — 100 tagacha. Javob elementlari GET /partner/shipments/:id bilan bir xil.',
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  shipment_ids!: string[];
}
