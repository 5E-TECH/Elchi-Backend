import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
} from 'class-validator';
import {
  PARTNER_KINDS,
  PARTNER_STATUS_MAP_CODES,
  PARTNER_STATUS_VALUE_MAX,
} from '@app/common';

const KIND_DESCRIPTION =
  'Hamkor turi: `delivery_service` — «Biz yetkazamiz» (Beepost kabi), ' +
  "`marketplace` — «Marketplace'lar» (ko'p sotuvchi). API ikkalasi uchun " +
  'bir xil; faqat admin panelidagi tabni belgilaydi.';

export class CreatePartnerRequestDto {
  @ApiProperty({ example: 'Elchi Marketplace' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({
    enum: PARTNER_KINDS,
    default: 'delivery_service',
    description: KIND_DESCRIPTION,
  })
  @IsOptional()
  @IsIn(PARTNER_KINDS)
  kind?: string;

  @ApiPropertyOptional({
    example: 'https://marketplace.example.uz/webhooks/elchi',
  })
  @IsOptional()
  @IsUrl()
  webhook_url?: string;

  @ApiPropertyOptional({
    description:
      'Chiquvchi webhook HMAC sekret (AES bilan shifrlab saqlanadi). ' +
      'BERILMASA — avto yaratiladi (`whsec_…`) va yaratish javobida ' +
      '`webhook_secret` sifatida BIR MARTA qaytadi.',
  })
  @IsOptional()
  @IsString()
  webhook_secret?: string;

  /**
   * ⚠️ SANDBOX MAYDONLARI YARATISHDA HAM QABUL QILINADI.
   *
   * Ilgari ular faqat `UpdatePartnerRequestDto` da bor edi. Gateway'da
   * `whitelist: true, forbidNonWhitelisted: true` (`main.ts`), ya'ni usta
   * yaratish so'rovida sandbox manzilini yuborsa — 400. Operator
   * "Sandbox manzili" maydonini to'ldirib "Yakunlash" bosardi va butun
   * ulanish YARATILMASDI; xato sababi esa maydon nomi bo'lib, u UI'da
   * ko'rinmasdi.
   */
  @ApiPropertyOptional({
    example: 'https://dev.marketplace.example.uz/webhooks/elchi',
    description:
      'Sinov muhitining manzili. Nusxa yuborish `sandbox_enabled` kaliti ' +
      'bilan boshqariladi — manzilning o‘zi oqimni yoqmaydi.',
  })
  @IsOptional()
  @IsUrl()
  sandbox_webhook_url?: string;

  @ApiPropertyOptional({
    description:
      'Sinov muhitining ALOHIDA HMAC sekreti. Prodakshn sekreti sinov ' +
      'muhitiga yuborilmaydi.',
  })
  @IsOptional()
  @IsString()
  sandbox_webhook_secret?: string;

  @ApiPropertyOptional({ type: [String], example: ['203.0.113.10'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ip_allowlist?: string[];

  @ApiPropertyOptional({
    example: false,
    description:
      '«Kun tartibi» chegarasiga bo‘ysunmaydi (P0-3). Sukut `false`; ' +
      'keyin PATCH bilan ham o‘zgartiriladi.',
  })
  @IsOptional()
  @IsBoolean()
  intake_cutoff_exempt?: boolean;
}

/**
 * Hamkorni tahrirlash. Har bir maydon IXTIYORIY va semantikasi aniq:
 *   • berilmasa   — tegilmaydi;
 *   • bo'sh satr  — tozalanadi (webhook o'chadi).
 * `@IsUrl` bo'sh satrni rad etardi, shu bois `webhook_url` da u YO'Q —
 * manzilning haqiqiy tekshiruvi servisdagi SSRF guardida bajariladi.
 */
export class UpdatePartnerRequestDto {
  @ApiPropertyOptional({ example: 'BeePost' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ enum: PARTNER_KINDS, description: KIND_DESCRIPTION })
  @IsOptional()
  @IsIn(PARTNER_KINDS)
  kind?: string;

  /**
   * Ikki tomonlama status lug'ati — BUTUN lug'at almashtiriladi. Batafsil
   * tekshiruv servisda (`normalizePartnerStatusMap`): kalit faqat chiquvchi
   * statuslardan, qiymat 1..64 belgi, qiymatlar takrorlanmaydi → aks holda 400.
   */
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: {
      type: 'string',
      maxLength: PARTNER_STATUS_VALUE_MAX,
    },
    nullable: true,
    example: { sold: '5', cancelled: '7', on_the_road: '2' },
    description:
      'Status lug\'ati `{ "<bizning status>": "<ularning qiymati>" }`. ' +
      `Kalitlar: ${PARTNER_STATUS_MAP_CODES.join(', ')} (slug ham bo'ladi: ` +
      '`on_the_road`, `cancelled_sent`). Qiymat 1..64 belgi (son ham), ' +
      "bo'sh qiymat — «sozlanmagan» (qator olib tashlanadi), qiymatlar " +
      "takrorlanmasin. `null` yoki `{}` — lug'at o'chadi. Chiquvchi " +
      '`shipment.status_changed` da `partner_status` maydoni bo‘lib ketadi ' +
      '(`status` o‘zgarmaydi).',
  })
  @IsOptional()
  @IsObject()
  status_map?: Record<string, string | number> | null;

  @ApiPropertyOptional({
    example: 'https://beepost.example.uz/api/v1/elchi/webhook',
    description: "Bo'sh satr yuborilsa webhook O'CHIRILADI",
  })
  @IsOptional()
  @IsString()
  webhook_url?: string;

  @ApiPropertyOptional({
    description: "Chiquvchi webhook HMAC sekreti. Bo'sh satr — tozalash.",
  })
  @IsOptional()
  @IsString()
  webhook_secret?: string;

  /**
   * SANDBOX manzili — har bir chiquvchi hodisaning NUSXASI shu yerga ham
   * yuboriladi (`sandbox: true` bayrog'i bilan).
   *
   * Prodakshnda `webhook_url` haqiqiy qabul qiluvchiga qaratilgan va unga
   * tegib bo'lmaydi. Integratsiyani tekshirish uchun esa haqiqiy hodisalar
   * oqimini ko'rish kerak — sinov buyurtmasi yaratmasdan.
   *
   * Sandboxga yuborish "eng yaxshi harakat": xatosi asosiy yetkazishga
   * TA'SIR QILMAYDI va qayta urinilmaydi.
   */
  @ApiPropertyOptional({
    example: 'https://dev.beepost.example.uz/api/v1/elchi/webhook',
    description:
      "Sinov manzili — hodisa NUSXASI yuboriladi. Bo'sh satr — o'chirish. " +
      "Xatosi asosiy yetkazishga ta'sir qilmaydi.",
  })
  @IsOptional()
  @IsString()
  sandbox_webhook_url?: string;

  @ApiPropertyOptional({
    description:
      'Sandbox uchun alohida HMAC sekreti. Berilmasa ASOSIY sekret ' +
      "ishlatiladi. Bo'sh satr — tozalash.",
  })
  @IsOptional()
  @IsString()
  sandbox_webhook_secret?: string;

  /**
   * SANDBOX REJIMI — ANIQ KALIT.
   *
   * Ilgari sandbox'ni to'xtatish uchun MANZILNI o'chirish kerak bo'lardi,
   * keyin esa qaytadan yozish. Endi manzil saqlanib qoladi, oqim esa
   * kalit bilan boshqariladi.
   *
   * ⚠️ Yoqish uchun manzil VA alohida sandbox sekreti shart — aks holda
   * operator "yoqdim" deb o'ylab yurardi, nusxa esa ketmasdi.
   */
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  sandbox_enabled?: boolean;

  /**
   * KUNLIK CHEGARADAN OZOD (ega 2026-12-09, P0-3 — Rizo). Sukut `false`.
   */
  @ApiPropertyOptional({
    example: true,
    description:
      '«Kun tartibi» chegarasiga bo‘ysunmaydi: shu hamkorga bog‘langan ' +
      'marketlar uchun `POST /partner/shipments` `ORDER_INTAKE_CLOSED` ' +
      'olmaydi, qop skani esa `ORDER_RECEIVE_CLOSED` dan ozod (skandagi ' +
      'HAMMA posilka shunday marketlarniki bo‘lsa). ≤60 s ichida kuchga kiradi.',
  })
  @IsOptional()
  @IsBoolean()
  intake_cutoff_exempt?: boolean;

  @ApiPropertyOptional({ type: [String], example: ['203.0.113.10'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ip_allowlist?: string[];
}

export class SetPartnerActiveRequestDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  is_active!: boolean;
}

/** `GET /admin/partners/:id` — `status_map_catalog` qatori. */
export class PartnerStatusCatalogEntryDto {
  @ApiProperty({
    example: 'on the road',
    description: 'Lug‘at kaliti (webhookdagi `status`)',
  })
  code!: string;

  @ApiProperty({ example: 'on_the_road', description: 'Slug (i18n / URL)' })
  key!: string;

  @ApiProperty({ example: "Yo'lda — filiallar orasida" })
  meaning_uz!: string;
}

/**
 * «Bugun kelgan» / «Yo'lda» (dizayn `deliver`, `markets`) — hamkor
 * marketlariga hamkor API'si orqali kelgan posilkalar (order-service).
 */
export class PartnerParcelCountsDto {
  @ApiProperty({
    example: 86,
    description:
      'Bugungi ish kunida kelgan (yaratilgan) posilkalar — Toshkent vaqti',
  })
  today!: number;

  @ApiProperty({
    example: 412,
    description:
      'Yo‘lda — Elchi qo‘lida, yakunlanmagan: `received`, `on the road`, `waiting`, `waiting_customer`',
  })
  in_transit!: number;

  @ApiProperty({
    example: 3,
    description: 'Hamkor yubordi, Elchi hali qabul qilmagan: `created`, `new`',
  })
  awaiting_intake!: number;
}

/** `GET /admin/partners/:id` — sirlarsiz hamkor. */
export class PartnerDetailDto {
  @ApiProperty({ example: '3' })
  id!: string;

  @ApiProperty({ example: 'Elchi Marketplace' })
  name!: string;

  @ApiProperty({ enum: PARTNER_KINDS })
  kind!: string;

  @ApiProperty({ example: true })
  is_active!: boolean;

  @ApiProperty({ type: String, nullable: true })
  webhook_url!: string | null;

  @ApiProperty({ example: true })
  has_webhook_secret!: boolean;

  @ApiProperty({ type: String, nullable: true })
  sandbox_webhook_url!: string | null;

  @ApiProperty({ example: false })
  sandbox_enabled!: boolean;

  @ApiProperty({ example: false })
  has_sandbox_secret!: boolean;

  @ApiProperty({
    example: false,
    description: '«Kun tartibi» chegarasiga bo‘ysunmaydi (P0-3)',
  })
  intake_cutoff_exempt!: boolean;

  @ApiProperty({ type: [String], nullable: true })
  ip_allowlist!: string[] | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { sold: '5' },
    description: "Saqlangan lug'at; `{}` — lug'at yo'q",
  })
  status_map!: Record<string, string>;

  @ApiProperty({ type: [PartnerStatusCatalogEntryDto] })
  status_map_catalog!: PartnerStatusCatalogEntryDto[];

  @ApiProperty({ type: String, format: 'date-time' })
  created_at!: string;

  @ApiProperty({
    type: PartnerParcelCountsDto,
    nullable: true,
    description:
      'Posilka sanoqlari; order-service javob bermasa `null` (0 emas)',
  })
  parcels!: PartnerParcelCountsDto | null;
}

export class PartnerDetailResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'partner' })
  message!: string;

  @ApiProperty({ type: PartnerDetailDto })
  data!: PartnerDetailDto;
}

/** `GET /admin/partners/:id/balance` — bitta market qatori. */
export class PartnerBalanceMarketDto {
  @ApiProperty({ example: '12' })
  ref_id!: string;

  @ApiProperty({ example: 'seller_1182' })
  external_seller_id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Moda House' })
  seller_name!: string | null;

  @ApiProperty({ example: '500' })
  elchi_market_id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Moda House (EM)' })
  market_name!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 3400000,
    description:
      'FOR_MARKET kassasi qoldig‘i: musbat — biz marketga qarzdormiz, ' +
      'manfiy — market bizga. Finance javob bermasa null.',
  })
  balance!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 3400000 })
  we_owe!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 0 })
  they_owe!: number | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Hamkorga xabar qilingan oxirgi to‘lov (settlement.payment)',
  })
  last_payment_at!: string | null;

  @ApiProperty({ type: Number, nullable: true, example: 1250000 })
  last_payment_amount!: number | null;
}

export class PartnerBalanceTotalsDto {
  @ApiProperty({ example: 7 })
  markets!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 18400000,
    description: '«Biz ularga berishimiz kerak» — musbat qoldiqlar yig‘indisi',
  })
  we_owe!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 200000 })
  they_owe!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 18200000 })
  net!: number | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  last_payment_at!: string | null;
}

export class PartnerBalanceDto {
  @ApiProperty({ example: '3' })
  partner_id!: string;

  @ApiProperty({
    example: true,
    description: 'false — finance javob bermadi: balance/jami summalar null',
  })
  finance_available!: boolean;

  @ApiProperty({ type: PartnerBalanceTotalsDto })
  totals!: PartnerBalanceTotalsDto;

  @ApiProperty({ type: [PartnerBalanceMarketDto] })
  markets!: PartnerBalanceMarketDto[];
}

export class PartnerBalanceResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'partner balance' })
  message!: string;

  @ApiProperty({ type: PartnerBalanceDto })
  data!: PartnerBalanceDto;
}
