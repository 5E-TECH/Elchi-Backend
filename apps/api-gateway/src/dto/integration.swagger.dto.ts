import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  IsUrl,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { IsMoneyAmount } from './money.validators';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type IntegrationType = 'api' | 'webhook' | 'ftp';
type IntegrationStatus = 'active' | 'inactive';

export class CreateIntegrationRequestDto {
  @ApiProperty({ example: 'Ozar' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ example: 'ozar' })
  @IsOptional()
  @IsString()
  slug?: string;

  /**
   * ROL — integratsiya bizning oqimimizda NIMA QILADI.
   *
   * `type` (api/webhook/ftp) TRANSPORT, ya'ni "qanday gaplashamiz". Rol esa
   * boshqa savol va ilgari hech qayerda yozilmasdi: yetkazuvchi (bizdan
   * posilka oladi) va manba (bizga buyurtma beradi) bir xil ko'rinardi.
   *
   *   carrier — bizdan posilka oladi, yetkazadi, COD qarzdor (LDG, BeePost)
   *   source  — bizga buyurtma beradi (marketplace, do'kon, CRM)
   *   payment — pul tasdiqlaydi (Payme, Click, bank)
   *   mirror  — faqat o'qish uchun ko'zgu (Sheets, BI)
   */
  @ApiPropertyOptional({
    example: 'carrier',
    enum: ['carrier', 'source', 'payment', 'mirror'],
    description: 'Berilmasa `carrier` (mavjud ulanishlarning naqshi)',
  })
  @IsOptional()
  @IsIn(['carrier', 'source', 'payment', 'mirror'])
  role?: string;

  /**
   * TIZIM TURI — UI guruhlash va onboarding shabloni uchun.
   *
   * `role` bilan takrorlanmaydi: marketplace ham, CRM ham `source` roli,
   * lekin boshqacha ulanadi. Rol XULQNI, kategoriya QANDAY SOZLASHNI
   * belgilaydi.
   */
  @ApiPropertyOptional({
    example: 'cargo',
    enum: [
      'site',
      'marketplace',
      'crm',
      'cargo',
      'payment',
      'spreadsheet',
      'other',
    ],
  })
  @IsOptional()
  @IsIn([
    'site',
    'marketplace',
    'crm',
    'cargo',
    'payment',
    'spreadsheet',
    'other',
  ])
  category?: string;

  /**
   * ULANISH REJIMI.
   *   spec    — biz kontrakt e'lon qilamiz, ular bajaradi (kod yozilmaydi)
   *   adapter — biz ularga config-profil bilan moslashamiz
   */
  @ApiPropertyOptional({ example: 'adapter', enum: ['spec', 'adapter'] })
  @IsOptional()
  @IsIn(['spec', 'adapter'])
  integration_mode?: string;

  /*
    CRM ulagichi (`crm_config`, amoCRM / Bitrix24) bilan yaratishda quyidagi
    to'rttasi ixtiyoriy: manzil CRM sozlamasidan olinadi, kalit `crm_config`
    ichida. Berilsa — avvalgidek tekshiriladi.
  */
  @ApiProperty({
    example: 'api',
    enum: ['api', 'webhook', 'ftp'],
    description: '`crm_config` bilan — ixtiyoriy',
  })
  @ValidateIf(
    (o: CreateIntegrationRequestDto) => !o.crm_config || o.type !== undefined,
  )
  @IsIn(['api', 'webhook', 'ftp'])
  type!: IntegrationType;

  @ApiProperty({
    example: 'https://api.ozar.uz',
    description: '`crm_config` bilan — ixtiyoriy (CRM manzilidan olinadi)',
  })
  @ValidateIf(
    (o: CreateIntegrationRequestDto) =>
      !o.crm_config || o.base_url !== undefined,
  )
  @IsString()
  @IsUrl()
  base_url!: string;

  @ApiProperty({
    type: Object,
    example: { api_key: 'token_here', auth_type: 'api_key' },
    description: '`crm_config` bilan — ixtiyoriy',
  })
  @ValidateIf(
    (o: CreateIntegrationRequestDto) =>
      !o.crm_config || o.credentials !== undefined,
  )
  @IsObject()
  credentials!: Record<string, unknown>;

  @ApiProperty({
    example: 'active',
    enum: ['active', 'inactive'],
    description: '`crm_config` bilan — ixtiyoriy',
  })
  @ValidateIf(
    (o: CreateIntegrationRequestDto) => !o.crm_config || o.status !== undefined,
  )
  @IsIn(['active', 'inactive'])
  status!: IntegrationStatus;

  // legacy compatibility fields (can be omitted)
  @ApiPropertyOptional({ example: 'api_key', enum: ['api_key', 'login'] })
  @IsOptional()
  @IsString()
  auth_type?: 'api_key' | 'login';

  @ApiPropertyOptional({ example: 'token_here' })
  @IsOptional()
  @IsString()
  api_key?: string;

  @ApiPropertyOptional({ example: 'secret_here' })
  @IsOptional()
  @IsString()
  api_secret?: string;

  @ApiPropertyOptional({ example: 'https://api.example.uz/auth/token' })
  @IsOptional()
  @IsString()
  auth_url?: string;

  @ApiPropertyOptional({ example: 'CourierLogin' })
  @IsOptional()
  @IsString()
  username?: string;

  @ApiPropertyOptional({ example: 'StrongPassword123' })
  @IsOptional()
  @IsString()
  password?: string;

  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsString()
  market_id?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      "Kiruvchi webhook (DOZ6dtJn). false — hodisa jurnalga yoziladi, lekin qo'llanmaydi. Master (is_active) o'chiq bo'lsa ta'sir qilmaydi.",
  })
  @IsOptional()
  @IsBoolean()
  webhook_enabled?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      "Davriy solishtiruvchi (DOZ6dtJn) — ochiq posilka holatini tashuvchidan so'raydi. Master o'chiq bo'lsa ta'sir qilmaydi.",
  })
  @IsOptional()
  @IsBoolean()
  reconcile_enabled?: boolean;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  field_mapping?: Record<string, unknown>;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  status_mapping?: Record<string, unknown>;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  status_sync_config?: Record<string, unknown>;

  /* ═══════════════════════════════════════════════════════════════════════
     KIRUVCHI WEBHOOK VA JO'NATISH SOZLAMALARI

     ⚠️ BU MAYDONLAR ILGARI DTO'DA YO'Q EDI va bu jimgina o'lik funksiyaga
     olib kelgan: entity'da ustun bor, servis ularni O'QIYDI, lekin yozish
     yo'li yo'q edi. `main.ts` da `ValidationPipe({ whitelist: true,
     forbidNonWhitelisted: true })` turgani uchun:
       • UI'dan yuborilsa  → jimgina TASHLANADI
       • curl bilan        → 400 "property should not exist"

     Natijada uchta funksiya butunlay ishlamasdi: kiruvchi webhook
     (`webhook_secret` yo'q → 401 not_configured), posilka jo'natish
     (`dispatch_config` yo'q → 400), tashqi status xaritasi.

     ⚠️ `webhook_secret_previous` ATAYLAB YO'Q. U rotatsiya oynasi uchun va
     qo'lda to'ldirilmasligi kerak: yangi sekret qo'yilganda servis eskisini
     o'zi shu maydonga ko'chiradi. Uni ochish "eski sekretni qo'lda
     kiritish" imkonini berardi va bu himoyani zaiflashtiradi.

     ⚠️ Javobda bu sirlar QAYTMAYDI: `sanitizeIntegrationRow` ularni
     o'chiradi va faqat `has_webhook_secret` bayrog'ini beradi.
     ═══════════════════════════════════════════════════════════════════════ */

  @ApiPropertyOptional({
    description:
      "Kiruvchi webhook HMAC sekreti. Javobda QAYTMAYDI. Bo'sh satr — tozalash.",
  })
  @IsOptional()
  @IsString()
  webhook_secret?: string;

  @ApiPropertyOptional({
    example: 'x-signature',
    description: 'Imzo qaysi sarlavhada keladi (sukut: x-signature)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  webhook_signature_header?: string;

  @ApiPropertyOptional({
    example: 'sha256=',
    description: 'Imzo qiymati oldidagi prefiks (masalan `sha256=`)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  webhook_signature_prefix?: string;

  @ApiPropertyOptional({
    example: 'sha256',
    enum: ['sha256', 'sha512'],
    description: 'HMAC algoritmi',
  })
  @IsOptional()
  @IsIn(['sha256', 'sha512'])
  webhook_algorithm?: string;

  @ApiPropertyOptional({
    example: 'x-delivery-id',
    description:
      'Takroriy yetkazishni aniqlash uchun hodisa id sarlavhasi (replay guard)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  webhook_id_header?: string;

  @ApiPropertyOptional({
    type: Object,
    example: { delivered: 'sold', canceled: 'cancelled' },
    description: 'Ularning statusi → bizning statusimiz',
  })
  @IsOptional()
  @IsObject()
  inbound_status_mapping?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    example: { order_id: 'data.order.id', status: 'data.order.state' },
    description:
      "Kiruvchi webhook payload'ida posilkani va statusni qaysi yo'l bo'yicha topish",
  })
  @IsOptional()
  @IsObject()
  webhook_payload_paths?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    example: {
      enabled: true,
      deal_path: 'data.lead',
      funnel_path: 'pipeline_id',
      funnel_id: '7482913',
      stage_path: 'status_id',
      create_on_stages: ['142'],
    },
    description:
      'CRM voronkasidan buyurtma yaratish: qaysi voronka va BOSQICHDA ' +
      'bitim buyurtmaga aylanadi. Kamida bitta darvoza shart ' +
      '(`create_on_stages` yoki `create_on_events`) — darvozasiz CRM ' +
      '"bitim yaratildi" hodisasini manzil to\'lmasdan oldin yuboradi va ' +
      "chala buyurtma tug'ilardi.",
  })
  @IsOptional()
  @IsObject()
  inbound_order_config?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    example: {
      enabled: true,
      transaction_id_path: 'data.transaction.id',
      amount_path: 'data.amount',
      status_path: 'data.state',
      order_ref_path: 'data.account.order_id',
      order_ref_field: 'id',
      status_map: { succeeded: ['paid', '2'], failed: ['cancelled'] },
      amount_in_tiyin: true,
    },
    description:
      "Onlayn to'lov sozlamasi: tranzaksiya id, summa, holat va buyurtma " +
      "havolasi payload'da qayerda. `status_map` SHART — provayderlarning " +
      "holat qiymatlari boshqacha va taxmin qilib bo'lmaydi. " +
      '`amount_in_tiyin` — summa tiyinda kelsa (Payme/Click shunday).',
  })
  @IsOptional()
  @IsObject()
  payment_config?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    nullable: true,
    example: {
      provider: 'amocrm',
      base_url: 'mebelsavdo.amocrm.ru',
      token: '<uzoq muddatli kalit>',
      pipeline_id: '7482913',
      create_stage_id: '61234502',
      field_map: {
        customer_name: 'contact.name',
        phone: 'contact.PHONE',
        address: 'lead.cf.583920',
        district: 'lead.cf.583921',
        total_price: 'lead.price',
        items: 'products',
      },
      district_value_map: { Qibray: '45' },
      result_stage_map: {
        sold: '142',
        canceled: '143',
        rollback: '61234503',
        waiting: null,
      },
      add_note: true,
    },
    description:
      'CRM ulagichi (amoCRM / Kommo, Bitrix24). Qismlab birlashtiriladi: berilmagan kalit saqlanadi; ' +
      "`field_map` / `district_value_map` / `result_stage_map` da `null` yoki `''` — kalitni o'chiradi. " +
      'Bitrix24: `webhook_url` (+ `category_id`, `bitrix_application_token`). Sirlar (`token`, `webhook_url`, ' +
      '`bitrix_application_token`) shifrlanadi va javobda qaytmaydi (`has_*`). `rotate_inbound_token: true` — ' +
      "maxfiy havola kaliti yangilanadi (amoCRM webhookini qayta o'rnating). `null` — ulagichni olib tashlash. " +
      "Berilsa rol `source`, toifa `crm` bo'ladi.",
  })
  @IsOptional()
  @IsObject()
  crm_config?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: Object,
    example: {
      template: 'ldg',
      tenant_domain: 'elchi',
      sandbox: false,
      sender: {
        name: 'Elchi Pochta',
        phone: '+998712000000',
        region_soato: '1726',
        district_soato: '1726269',
        address: 'Chilonzor 9-kvartal, 12',
      },
      package_defaults: {
        weight_kg: 1,
        length_cm: 30,
        width_cm: 20,
        height_cm: 10,
        seats: 1,
      },
      payer_type: 'sender',
      auto_dispatch: true,
      auto_retry: true,
    },
    description:
      "Posilka jo'natish sozlamasi. `template`: `custom` (sukut — endpoint, " +
      'method, body_template, response_paths, ixtiyoriy `cancel`), `ldg` ' +
      '(LDG/FCargo: tenant_domain, sender, package_defaults, payer_type, sandbox), ' +
      '`elchi_standard` (docs/public/DISPATCH_API.md: sender, package_defaults, ' +
      'payer_type, sandbox, sandbox_api_url). `auto_dispatch` (sukut true) — ' +
      "bog'langan kuryerga biriktirilganda avtomatik jo'natish; `auto_retry` " +
      '(sukut true). Shablonli ulanishda tahrirlash mavjudining USTIGA yoziladi.',
  })
  @IsOptional()
  @IsObject()
  dispatch_config?: Record<string, unknown>;

  /**
   * 2-XIL YETKAZUVCHI KURYERI — mavjud HQ kuryeri (faol, HQ'da, Carrier API
   * akkauntiga bog'lanmagan). `courier` bilan birga berilmaydi. Tahrirlashda
   * `null` — uzish (avtomatik jo'natish to'xtaydi).
   */
  @ApiPropertyOptional({
    example: '604',
    nullable: true,
    description:
      "Mavjud HQ kuryeri id'si (bigint satr). `courier` bilan birga emas; PATCH'da null — uzish.",
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(19)
  courier_user_id?: string | null;

  /** Yangi HQ kuryeri: nom (ixtiyoriy), telefon, kompaniya haqi (uyga / markazga). */
  @ApiPropertyOptional({
    type: Object,
    example: {
      name: 'FCargo (LDG) kuryeri',
      phone: '+998971234567',
      tariff_home: 28000,
      tariff_center: 22000,
    },
    description:
      "Ulanish bilan birga YANGI HQ kuryeri (SMS yo'q, tarif = kompaniya haqi). " +
      '`courier_user_id` bilan birga emas.',
  })
  @IsOptional()
  @IsObject()
  courier?: Record<string, unknown>;
  @ApiPropertyOptional({ example: 'https://api.ozar.uz' })
  @IsOptional()
  @IsString()
  @IsUrl()
  api_url?: string;
}

export class UpdateIntegrationRequestDto {
  @ApiPropertyOptional({ example: 'Ozar Updated' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ example: 'ozar' })
  @IsOptional()
  @IsString()
  slug?: string;

  /**
   * ROL — integratsiya bizning oqimimizda NIMA QILADI.
   *
   * `type` (api/webhook/ftp) TRANSPORT, ya'ni "qanday gaplashamiz". Rol esa
   * boshqa savol va ilgari hech qayerda yozilmasdi: yetkazuvchi (bizdan
   * posilka oladi) va manba (bizga buyurtma beradi) bir xil ko'rinardi.
   *
   *   carrier — bizdan posilka oladi, yetkazadi, COD qarzdor (LDG, BeePost)
   *   source  — bizga buyurtma beradi (marketplace, do'kon, CRM)
   *   payment — pul tasdiqlaydi (Payme, Click, bank)
   *   mirror  — faqat o'qish uchun ko'zgu (Sheets, BI)
   */
  @ApiPropertyOptional({
    example: 'carrier',
    enum: ['carrier', 'source', 'payment', 'mirror'],
    description: 'Berilmasa `carrier` (mavjud ulanishlarning naqshi)',
  })
  @IsOptional()
  @IsIn(['carrier', 'source', 'payment', 'mirror'])
  role?: string;

  /**
   * TIZIM TURI — UI guruhlash va onboarding shabloni uchun.
   *
   * `role` bilan takrorlanmaydi: marketplace ham, CRM ham `source` roli,
   * lekin boshqacha ulanadi. Rol XULQNI, kategoriya QANDAY SOZLASHNI
   * belgilaydi.
   */
  @ApiPropertyOptional({
    example: 'cargo',
    enum: [
      'site',
      'marketplace',
      'crm',
      'cargo',
      'payment',
      'spreadsheet',
      'other',
    ],
  })
  @IsOptional()
  @IsIn([
    'site',
    'marketplace',
    'crm',
    'cargo',
    'payment',
    'spreadsheet',
    'other',
  ])
  category?: string;

  /**
   * ULANISH REJIMI.
   *   spec    — biz kontrakt e'lon qilamiz, ular bajaradi (kod yozilmaydi)
   *   adapter — biz ularga config-profil bilan moslashamiz
   */
  @ApiPropertyOptional({ example: 'adapter', enum: ['spec', 'adapter'] })
  @IsOptional()
  @IsIn(['spec', 'adapter'])
  integration_mode?: string;

  @ApiPropertyOptional({ example: 'api', enum: ['api', 'webhook', 'ftp'] })
  @IsOptional()
  @IsIn(['api', 'webhook', 'ftp'])
  type?: IntegrationType;

  @ApiPropertyOptional({ example: 'https://api.ozar.uz' })
  @IsOptional()
  @IsString()
  @IsUrl()
  base_url?: string;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  credentials?: Record<string, unknown>;

  @ApiPropertyOptional({ example: 'active', enum: ['active', 'inactive'] })
  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: IntegrationStatus;

  // legacy compatibility fields (can be omitted)
  @ApiPropertyOptional({ example: 'https://api.ozar.uz' })
  @IsOptional()
  @IsString()
  @IsUrl()
  api_url?: string;

  @ApiPropertyOptional({ example: 'api_key', enum: ['api_key', 'login'] })
  @IsOptional()
  @IsString()
  auth_type?: 'api_key' | 'login';

  @ApiPropertyOptional({ example: 'token_here' })
  @IsOptional()
  @IsString()
  api_key?: string;

  @ApiPropertyOptional({ example: 'secret_here' })
  @IsOptional()
  @IsString()
  api_secret?: string;

  @ApiPropertyOptional({ example: 'https://api.example.uz/auth/token' })
  @IsOptional()
  @IsString()
  auth_url?: string;

  @ApiPropertyOptional({ example: 'CourierLogin' })
  @IsOptional()
  @IsString()
  username?: string;

  @ApiPropertyOptional({ example: 'StrongPassword123' })
  @IsOptional()
  @IsString()
  password?: string;

  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsString()
  market_id?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      "Kiruvchi webhook (DOZ6dtJn). false — hodisa jurnalga yoziladi, lekin qo'llanmaydi. Master (is_active) o'chiq bo'lsa ta'sir qilmaydi.",
  })
  @IsOptional()
  @IsBoolean()
  webhook_enabled?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      "Davriy solishtiruvchi (DOZ6dtJn) — ochiq posilka holatini tashuvchidan so'raydi. Master o'chiq bo'lsa ta'sir qilmaydi.",
  })
  @IsOptional()
  @IsBoolean()
  reconcile_enabled?: boolean;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  field_mapping?: Record<string, unknown>;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  status_mapping?: Record<string, unknown>;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  status_sync_config?: Record<string, unknown>;

  /* ═══════════════════════════════════════════════════════════════════════
     KIRUVCHI WEBHOOK VA JO'NATISH SOZLAMALARI

     ⚠️ BU MAYDONLAR ILGARI DTO'DA YO'Q EDI va bu jimgina o'lik funksiyaga
     olib kelgan: entity'da ustun bor, servis ularni O'QIYDI, lekin yozish
     yo'li yo'q edi. `main.ts` da `ValidationPipe({ whitelist: true,
     forbidNonWhitelisted: true })` turgani uchun:
       • UI'dan yuborilsa  → jimgina TASHLANADI
       • curl bilan        → 400 "property should not exist"

     Natijada uchta funksiya butunlay ishlamasdi: kiruvchi webhook
     (`webhook_secret` yo'q → 401 not_configured), posilka jo'natish
     (`dispatch_config` yo'q → 400), tashqi status xaritasi.

     ⚠️ `webhook_secret_previous` ATAYLAB YO'Q. U rotatsiya oynasi uchun va
     qo'lda to'ldirilmasligi kerak: yangi sekret qo'yilganda servis eskisini
     o'zi shu maydonga ko'chiradi. Uni ochish "eski sekretni qo'lda
     kiritish" imkonini berardi va bu himoyani zaiflashtiradi.

     ⚠️ Javobda bu sirlar QAYTMAYDI: `sanitizeIntegrationRow` ularni
     o'chiradi va faqat `has_webhook_secret` bayrog'ini beradi.
     ═══════════════════════════════════════════════════════════════════════ */

  @ApiPropertyOptional({
    description:
      "Kiruvchi webhook HMAC sekreti. Javobda QAYTMAYDI. Bo'sh satr — tozalash.",
  })
  @IsOptional()
  @IsString()
  webhook_secret?: string;

  @ApiPropertyOptional({
    example: 'x-signature',
    description: 'Imzo qaysi sarlavhada keladi (sukut: x-signature)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  webhook_signature_header?: string;

  @ApiPropertyOptional({
    example: 'sha256=',
    description: 'Imzo qiymati oldidagi prefiks (masalan `sha256=`)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  webhook_signature_prefix?: string;

  @ApiPropertyOptional({
    example: 'sha256',
    enum: ['sha256', 'sha512'],
    description: 'HMAC algoritmi',
  })
  @IsOptional()
  @IsIn(['sha256', 'sha512'])
  webhook_algorithm?: string;

  @ApiPropertyOptional({
    example: 'x-delivery-id',
    description:
      'Takroriy yetkazishni aniqlash uchun hodisa id sarlavhasi (replay guard)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  webhook_id_header?: string;

  @ApiPropertyOptional({
    type: Object,
    example: { delivered: 'sold', canceled: 'cancelled' },
    description: 'Ularning statusi → bizning statusimiz',
  })
  @IsOptional()
  @IsObject()
  inbound_status_mapping?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    example: { order_id: 'data.order.id', status: 'data.order.state' },
    description:
      "Kiruvchi webhook payload'ida posilkani va statusni qaysi yo'l bo'yicha topish",
  })
  @IsOptional()
  @IsObject()
  webhook_payload_paths?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    example: {
      enabled: true,
      deal_path: 'data.lead',
      funnel_path: 'pipeline_id',
      funnel_id: '7482913',
      stage_path: 'status_id',
      create_on_stages: ['142'],
    },
    description:
      'CRM voronkasidan buyurtma yaratish: qaysi voronka va BOSQICHDA ' +
      'bitim buyurtmaga aylanadi. Kamida bitta darvoza shart ' +
      '(`create_on_stages` yoki `create_on_events`) — darvozasiz CRM ' +
      '"bitim yaratildi" hodisasini manzil to\'lmasdan oldin yuboradi va ' +
      "chala buyurtma tug'ilardi.",
  })
  @IsOptional()
  @IsObject()
  inbound_order_config?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    example: {
      enabled: true,
      transaction_id_path: 'data.transaction.id',
      amount_path: 'data.amount',
      status_path: 'data.state',
      order_ref_path: 'data.account.order_id',
      order_ref_field: 'id',
      status_map: { succeeded: ['paid', '2'], failed: ['cancelled'] },
      amount_in_tiyin: true,
    },
    description:
      "Onlayn to'lov sozlamasi: tranzaksiya id, summa, holat va buyurtma " +
      "havolasi payload'da qayerda. `status_map` SHART — provayderlarning " +
      "holat qiymatlari boshqacha va taxmin qilib bo'lmaydi. " +
      '`amount_in_tiyin` — summa tiyinda kelsa (Payme/Click shunday).',
  })
  @IsOptional()
  @IsObject()
  payment_config?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: Object,
    nullable: true,
    example: {
      provider: 'amocrm',
      base_url: 'mebelsavdo.amocrm.ru',
      token: '<uzoq muddatli kalit>',
      pipeline_id: '7482913',
      create_stage_id: '61234502',
      field_map: {
        customer_name: 'contact.name',
        phone: 'contact.PHONE',
        address: 'lead.cf.583920',
        district: 'lead.cf.583921',
        total_price: 'lead.price',
        items: 'products',
      },
      district_value_map: { Qibray: '45' },
      result_stage_map: {
        sold: '142',
        canceled: '143',
        rollback: '61234503',
        waiting: null,
      },
      add_note: true,
    },
    description:
      'CRM ulagichi (amoCRM / Kommo, Bitrix24). Qismlab birlashtiriladi: berilmagan kalit saqlanadi; ' +
      "`field_map` / `district_value_map` / `result_stage_map` da `null` yoki `''` — kalitni o'chiradi. " +
      'Bitrix24: `webhook_url` (+ `category_id`, `bitrix_application_token`). Sirlar (`token`, `webhook_url`, ' +
      '`bitrix_application_token`) shifrlanadi va javobda qaytmaydi (`has_*`). `rotate_inbound_token: true` — ' +
      "maxfiy havola kaliti yangilanadi (amoCRM webhookini qayta o'rnating). `null` — ulagichni olib tashlash. " +
      "Berilsa rol `source`, toifa `crm` bo'ladi.",
  })
  @IsOptional()
  @IsObject()
  crm_config?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: Object,
    example: {
      template: 'ldg',
      tenant_domain: 'elchi',
      sandbox: false,
      sender: {
        name: 'Elchi Pochta',
        phone: '+998712000000',
        region_soato: '1726',
        district_soato: '1726269',
        address: 'Chilonzor 9-kvartal, 12',
      },
      package_defaults: {
        weight_kg: 1,
        length_cm: 30,
        width_cm: 20,
        height_cm: 10,
        seats: 1,
      },
      payer_type: 'sender',
      auto_dispatch: true,
      auto_retry: true,
    },
    description:
      "Posilka jo'natish sozlamasi. `template`: `custom` (sukut — endpoint, " +
      'method, body_template, response_paths, ixtiyoriy `cancel`), `ldg` ' +
      '(LDG/FCargo: tenant_domain, sender, package_defaults, payer_type, sandbox), ' +
      '`elchi_standard` (docs/public/DISPATCH_API.md: sender, package_defaults, ' +
      'payer_type, sandbox, sandbox_api_url). `auto_dispatch` (sukut true) — ' +
      "bog'langan kuryerga biriktirilganda avtomatik jo'natish; `auto_retry` " +
      '(sukut true). Shablonli ulanishda tahrirlash mavjudining USTIGA yoziladi.',
  })
  @IsOptional()
  @IsObject()
  dispatch_config?: Record<string, unknown>;

  /**
   * 2-XIL YETKAZUVCHI KURYERI — mavjud HQ kuryeri (faol, HQ'da, Carrier API
   * akkauntiga bog'lanmagan). `courier` bilan birga berilmaydi. Tahrirlashda
   * `null` — uzish (avtomatik jo'natish to'xtaydi).
   */
  @ApiPropertyOptional({
    example: '604',
    nullable: true,
    description:
      "Mavjud HQ kuryeri id'si (bigint satr). `courier` bilan birga emas; PATCH'da null — uzish.",
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(19)
  courier_user_id?: string | null;

  /** Yangi HQ kuryeri: nom (ixtiyoriy), telefon, kompaniya haqi (uyga / markazga). */
  @ApiPropertyOptional({
    type: Object,
    example: {
      name: 'FCargo (LDG) kuryeri',
      phone: '+998971234567',
      tariff_home: 28000,
      tariff_center: 22000,
    },
    description:
      "Ulanish bilan birga YANGI HQ kuryeri (SMS yo'q, tarif = kompaniya haqi). " +
      '`courier_user_id` bilan birga emas.',
  })
  @IsOptional()
  @IsObject()
  courier?: Record<string, unknown>;
}

export class QrSearchRequestDto {
  @ApiProperty({ example: '1773976715517105' })
  @IsString()
  @IsNotEmpty()
  qr_code!: string;

  @ApiPropertyOptional({ example: '/qrorder/find' })
  @IsOptional()
  @IsString()
  endpoint?: string;

  @ApiPropertyOptional({
    example: 'POST',
    enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  })
  @IsOptional()
  @IsIn(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
  method?: HttpMethod;

  @ApiPropertyOptional({ example: 'qr_code' })
  @IsOptional()
  @IsString()
  qr_field?: string;

  @ApiPropertyOptional({ example: 'value.data' })
  @IsOptional()
  @IsString()
  response_path?: string;
}

export class ExternalRequestDto {
  @ApiPropertyOptional({ example: '/qrorder/find' })
  @IsOptional()
  @IsString()
  endpoint?: string;

  @ApiPropertyOptional({
    example: 'POST',
    enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  })
  @IsOptional()
  @IsIn(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
  method?: HttpMethod;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  body?: unknown;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  headers?: Record<string, string>;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  use_auth?: boolean;

  @ApiPropertyOptional({ example: 'value.data' })
  @IsOptional()
  @IsString()
  response_path?: string;

  @ValidateIf((dto: ExternalRequestDto) => !dto.endpoint)
  @IsOptional()
  @IsString()
  note?: string;
}

export class IntegrationHealthcheckRequestDto {
  @ApiPropertyOptional({ example: '/' })
  @IsOptional()
  @IsString()
  endpoint?: string;

  @ApiPropertyOptional({
    example: 'GET',
    enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  })
  @IsOptional()
  @IsIn(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
  method?: HttpMethod;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  use_auth?: boolean;

  @ApiPropertyOptional({ example: 8000 })
  @IsOptional()
  @IsInt()
  @Min(500)
  timeout_ms?: number;
}

export class CreateSyncQueueRequestDto {
  @ApiProperty({ example: '2' })
  @IsString()
  @IsNotEmpty()
  integration_id!: string;

  @ApiProperty({ example: 'order' })
  @IsString()
  @IsNotEmpty()
  entity_type!: string;

  @ApiProperty({ example: '123' })
  @IsString()
  @IsNotEmpty()
  entity_id!: string;

  @ApiProperty({ example: 'create', enum: ['create', 'update', 'delete'] })
  @IsIn(['create', 'update', 'delete'])
  action!: 'create' | 'update' | 'delete';

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  payload?: Record<string, unknown>;
}

export class FilterSyncHistoryQueryDto {
  @ApiPropertyOptional({ example: '2' })
  @IsOptional()
  @IsString()
  integration_id?: string;

  @ApiPropertyOptional({
    example: 'success',
    enum: ['pending', 'processing', 'success', 'failed'],
  })
  @IsOptional()
  @IsIn(['pending', 'processing', 'success', 'failed'])
  status?: 'pending' | 'processing' | 'success' | 'failed';

  @ApiPropertyOptional({ example: '2026-03-01' })
  @IsOptional()
  @IsString()
  from_date?: string;

  @ApiPropertyOptional({ example: '2026-03-31' })
  @IsOptional()
  @IsString()
  to_date?: string;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @IsInt()
  @Min(1)
  limit?: number;
}

export class StartSyncRequestDto {
  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @IsInt()
  @Min(1)
  limit?: number;
}

export class RetrySyncRequestDto {
  @ApiPropertyOptional({ example: '123' })
  @IsOptional()
  @IsString()
  queue_id?: string;
}

export class RetrySyncManyRequestDto {
  @ApiProperty({ example: ['12', '13'], type: [String] })
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  queue_ids!: string[];
}

export class SyncEventsQueryDto {
  @ApiPropertyOptional({
    enum: ['delivered', 'failed', 'queued', 'never_sent'],
    description:
      '`never_sent` — «Yuborilmagan eski»: navbatda umuman yozuvi yo‘q yakuniy (sotilgan / bekor) buyurtmalar. ' +
      'Qatorlar `id: null`, `status: never_sent`, qo‘shimcha `would_send` / `skip_reason`; javobda `blocked_reason`. ' +
      'Har filtrda `counts.never_sent` (order-service javob bermasa `null`).',
  })
  @IsOptional()
  @IsIn(['delivered', 'failed', 'queued', 'never_sent'])
  status?: string;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Sahifa (`page` ≥ 1, `limit` 1..100, sukut 20). */
export class IntegrationPageQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** `GET /integrations/:id/orders` — saytdan olingan buyurtmalar. */
export class SiteOrdersQueryDto extends IntegrationPageQueryDto {
  @ApiPropertyOptional({
    example: 'true',
    description:
      '`true` — faqat bugungi ish kunida olinganlar (Toshkent vaqti; `imported_orders.today` bilan bir xil).',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  today?: string;
}

/** `POST /integrations/:id/sync/never-sent/enqueue`. */
export class EnqueueNeverSentRequestDto {
  @ApiPropertyOptional({
    example: 1000,
    maximum: 1000,
    description:
      'Bitta chaqiruvda ko‘pi bilan shuncha buyurtma (sukut va yuqori chegara 1000). Qolgani javobdagi `remaining`.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;
}

/** «Yuborilmagan eski» qatori (`GET /integrations/:id/sync/never-sent`). */
export class NeverSentItemDto {
  @ApiProperty({ example: '58213' })
  order_id!: string;

  @ApiProperty({ example: 'EL-158213', nullable: true, type: String })
  order_number!: string | null;

  @ApiProperty({ example: 'LS-99701', description: 'Saytdagi buyurtma raqami' })
  external_order_id!: string;

  @ApiProperty({ example: 'paid', description: 'Elchi’dagi hozirgi holat' })
  status!: string;

  @ApiProperty({
    enum: ['sold', 'canceled'],
    description:
      'Saytga ketadigan hodisa: sotilgan / to‘langan → `sold` («To‘landi» saytga ketmaydi), bekor / qaytarilgan / yopilgan → `canceled` (bir marta)',
  })
  action!: string;

  @ApiProperty({
    example: 'completed',
    description: 'Saytga ketadigan qiymat (sayt status lug‘atidan)',
  })
  external_status!: string;

  @ApiProperty({
    example: '2026-12-01T10:00:00.000Z',
    nullable: true,
    type: String,
  })
  updated_at!: string | null;

  @ApiProperty({ example: true })
  would_send!: boolean;

  @ApiProperty({
    nullable: true,
    type: String,
    enum: ['inactive', 'disabled', 'no_endpoint', 'action_off', 'no_stage'],
    description:
      'Nega yuborilmaydi: ulanish o‘chiq, status yuborish o‘chiq, status yo‘li yo‘q, operator shu hodisani o‘chirgan (`skip_actions`), CRM bosqichi tanlanmagan',
  })
  skip_reason!: string | null;

  @ApiPropertyOptional({
    description:
      'Gateway qo‘shadi: mijoz, telefon, summa (`order.summary_by_ids`); javob bo‘lmasa `null`',
  })
  order?: Record<string, unknown> | null;
}

export class NeverSentListDto {
  @ApiProperty({ example: 37 })
  total!: number;

  @ApiProperty({ type: [NeverSentItemDto] })
  items!: NeverSentItemDto[];

  @ApiProperty({
    nullable: true,
    type: String,
    enum: ['inactive', 'disabled', 'no_endpoint'],
    description: 'Butun ulanish to‘silgan — navbatga qo‘shish 409 beradi',
  })
  blocked_reason!: string | null;

  @ApiProperty({ example: { page: 1, limit: 20, total: 37, totalPages: 2 } })
  meta!: Record<string, number>;
}

export class NeverSentListResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: 'success' })
  message!: string;

  @ApiProperty({ type: NeverSentListDto })
  data!: NeverSentListDto;
}

export class NeverSentEnqueueDto {
  @ApiProperty({ example: 35, description: 'Navbatga qo‘yilgan buyurtmalar' })
  queued!: number;

  @ApiProperty({
    example: { action_off: 2, no_stage: 0, already_queued: 0 },
    description:
      'Qo‘yilmaganlari: `action_off` — operator o‘chirgan hodisa, `no_stage` — CRM bosqichi yo‘q, `already_queued` — shu orada jonli hodisa yozilgan',
  })
  skipped!: Record<string, number>;

  @ApiProperty({
    example: 0,
    description: 'Chegara (1000) tufayli qolganlari — yana bosilsa qo‘yiladi',
  })
  remaining!: number;

  @ApiProperty({ example: 1000 })
  limit!: number;
}

export class NeverSentEnqueueResponseDto {
  @ApiProperty({ example: 200 })
  statusCode!: number;

  @ApiProperty({ example: '35 ta buyurtma navbatga qo‘yildi' })
  message!: string;

  @ApiProperty({ type: NeverSentEnqueueDto })
  data!: NeverSentEnqueueDto;
}

/** `GET /integrations/:id/dispatch-flow` — davr (kun). */
export class DispatchFlowQueryDto {
  @ApiPropertyOptional({
    example: 30,
    minimum: 1,
    maximum: 365,
    description: 'Sukut 30',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}

export class DispatchFlowDto {
  @ApiProperty({ example: 30 }) days!: number;
  @ApiProperty({ example: '2026-11-06T12:00:00.000Z' }) since!: string;
  @ApiProperty({
    example: 1240,
    description: 'Biriktirildi (davrdagi barcha raundlar)',
  })
  assigned!: number;
  @ApiProperty({ example: 1238, description: 'Kompaniyaga yuborildi' })
  sent!: number;
  @ApiProperty({ example: 1236, description: 'Kompaniya qabul qildi' })
  accepted!: number;
  @ApiProperty({ example: 1090, description: 'Yetkazildi' }) delivered!: number;
  @ApiProperty({ example: 98, description: 'Bekor / qaytarildi' })
  cancelled!: number;
}

export class DispatchFlowResponseDto {
  @ApiProperty({ example: 200 }) statusCode!: number;
  @ApiProperty({ example: 'success' }) message!: string;
  @ApiProperty({ type: DispatchFlowDto }) data!: DispatchFlowDto;
}

export class DispatchTestResultDto {
  @ApiProperty({
    example: true,
    description: 'Kompaniya posilkani qabul qildi va raqam qaytardi',
  })
  ok!: boolean;
  @ApiProperty({
    example: 201,
    nullable: true,
    type: Number,
    description: 'Kompaniya javob kodi (tarmoq xatosida `null`)',
  })
  http_status!: number | null;
  @ApiProperty({ example: 'FC-778812', nullable: true, type: String })
  tracking_number!: string | null;
  @ApiProperty({ example: '9912', nullable: true, type: String })
  external_ref!: string | null;
  @ApiProperty({ example: 'CREATED', nullable: true, type: String })
  provider_status!: string | null;
  @ApiProperty({
    example:
      '{"success":true,"data":{"order_id":9912,"tracking_number":"FC-778812"}}',
    nullable: true,
    type: String,
    description:
      'Javob parchasi (≤ 2000 belgi), kalit/token/sekret maydonlari `***`',
  })
  response_excerpt!: string | null;
  @ApiProperty({ example: null, nullable: true, type: String }) error!:
    string | null;
  @ApiProperty({ example: 'ldg', enum: ['ldg', 'elchi_standard'] })
  template!: string;
  @ApiProperty({ example: true }) sandbox!: boolean;
  @ApiProperty({
    example: {
      method: 'POST',
      url: 'https://sandbox.fcargo.uz/api/client/v1/orders',
      body: {},
    },
    description: 'Yuborilgan so‘rov (sarlavhalarsiz — kalit chiqmaydi)',
  })
  request!: Record<string, unknown>;
}

export class DispatchTestResponseDto {
  @ApiProperty({ example: 200 }) statusCode!: number;
  @ApiProperty({ example: 'sinov posilkasi qabul qilindi' }) message!: string;
  @ApiProperty({ type: DispatchTestResultDto }) data!: DispatchTestResultDto;
}

export class DispatchCarrierLinkDto {
  @ApiProperty({
    example: '312',
    description: 'Kuryer (user) id — `GET /couriers` dagi `id`',
  })
  courier_user_id!: string;
  @ApiProperty({ example: '14' }) integration_id!: string;
  @ApiProperty({ example: 'FCargo (LDG)' }) name!: string;
  @ApiProperty({ example: 'ldg', enum: ['ldg', 'elchi_standard', 'custom'] })
  template!: string;
  @ApiProperty({
    example: true,
    description: 'Biriktirilganda avtomatik jo‘natiladi',
  })
  auto_dispatch!: boolean;
}

export class DispatchCarrierLinksDto {
  @ApiProperty({ type: [DispatchCarrierLinkDto] })
  items!: DispatchCarrierLinkDto[];
}

export class DispatchCarrierLinksResponseDto {
  @ApiProperty({ example: 200 }) statusCode!: number;
  @ApiProperty({ example: 'dispatch carrier links' }) message!: string;
  @ApiProperty({ type: DispatchCarrierLinksDto })
  data!: DispatchCarrierLinksDto;
}

export class StatusTestRequestDto {
  @ApiProperty({ example: '104233', description: 'Saytdagi buyurtma ID' })
  @IsString()
  @MaxLength(100)
  external_order_id!: string;

  @ApiPropertyOptional({
    enum: ['waiting', 'sold', 'canceled', 'rollback', 'returned_to_market'],
    description:
      'Sukut: waiting («Kutilmoqda»). `returned_to_market` — «Marketga topshirildi» (sayt xaritasidagi qiymat)',
  })
  @IsOptional()
  @IsIn(['waiting', 'sold', 'canceled', 'rollback', 'returned_to_market'])
  action?: string;
}

export class RetryFailedShipmentsRequestDto {
  @ApiPropertyOptional({
    type: [String],
    example: ['58501', '58502'],
    description:
      "Faqat shu buyurtmalar (≤ 500). Berilmasa — ulanishdagi barcha yiqilgan jo'natish va bekor so'rovlari.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  order_ids?: string[];
}

export class DispatchShipmentRequestDto {
  @ApiProperty({
    example: '1001',
    description: 'Internal order id to dispatch',
  })
  @IsString()
  @IsNotEmpty()
  order_id!: string;

  @ApiPropertyOptional({
    description:
      'Flat context interpolated into the provider dispatch body_template ({{field}}). e.g. { customer_phone, total_price, idempotency_key }',
    example: { customer_phone: '+998901234567', total_price: '150000' },
  })
  @IsOptional()
  @IsObject()
  context?: Record<string, string>;
}

export class CreateRemittanceRequestDto {
  @ApiProperty({
    example: 1500000,
    description: 'Total amount the provider remitted',
  })
  // PR-D (S3): summa xom holda finance.cashbox.fill ga ketadi — 2 kasr va
  // chegara shu yerda (aks holda yozuv tushib, kassa fill rad etilardi).
  @IsMoneyAmount('amount', { coerce: false })
  amount!: number;

  @ApiPropertyOptional({ example: 'PAY-2026-06-04-001' })
  @IsOptional()
  @IsString()
  reference?: string;

  @ApiPropertyOptional({ example: 'Iyun oyi COD hisob-kitobi' })
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({
    type: [String],
    description:
      'Specific order ids to settle. Omit to settle pending receivables oldest-first up to amount.',
    example: ['1001', '1002'],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  order_ids?: string[];
}

/**
 * DxdZFdIk — kargo to'lovini bekor qilish. O'chirilmaydi: status=cancelled,
 * yopilgan qarz qatorlari PENDING ga qaytadi va MAIN kassadan teskari chiqim
 * yoziladi.
 */
export class CancelRemittanceRequestDto {
  @ApiPropertyOptional({
    example: "Summa xato kiritilgan (5 000 000 o'rniga 500 000)",
    description: 'Bekor qilish sababi (audit uchun)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      "Faqat ESKI (migratsiyadan oldingi) yozuvlar uchun: to'lov MAIN kassaga yozilgan-yozilmagani noma'lum bo'lsa (409), kassadan teskari chiqim qilinsinmi. Yangi yozuvlarda e'tiborsiz qoldiriladi — `cashbox_posted` bayrog'i ishlatiladi.",
  })
  @IsOptional()
  @IsBoolean()
  reverse_cashbox?: boolean;
}
