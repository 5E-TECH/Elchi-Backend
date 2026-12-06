import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * CRM ulagichlari (amoCRM / Kommo, Bitrix24) — ulash ustasi va CRM sahifasi.
 * To'liq oqim: `docs/public/CRM_GUIDE.md`, backend: `docs/BACKEND_MAP.md`.
 */

export class CrmConnectTestRequestDto {
  @ApiProperty({ enum: ['amocrm', 'bitrix24'] })
  @IsIn(['amocrm', 'bitrix24'])
  provider!: 'amocrm' | 'bitrix24';

  @ApiPropertyOptional({
    example: 'mebelsavdo.amocrm.ru',
    description:
      'amoCRM: akkaunt manzili (<subdomen>.amocrm.ru | .amocrm.com | .kommo.com). Bitrix24 uchun kerak emas.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  base_url?: string;

  @ApiPropertyOptional({
    example: 'https://firma.bitrix24.uz/rest/1/abc123def456/',
    description:
      'Bitrix24: kiruvchi webhook havolasi (`crm` ruxsati bilan). Sir — javobda qaytmaydi.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  webhook_url?: string;

  @ApiPropertyOptional({
    description:
      'amoCRM: shaxsiy integratsiyaning uzoq muddatli kaliti. Sir — javobda qaytmaydi.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  token?: string;

  @ApiPropertyOptional({
    example: '42',
    description:
      'Sozlamani tahrirlashda: kalit/havola kiritilmasa shu ulanishda saqlangani ishlatiladi.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9]{1,19}$/)
  integration_id?: string;
}

export class CrmPreviewRequestDto {
  @ApiPropertyOptional({
    example: '20431',
    description:
      "Bitim id'si. Berilmasa — yaratish bosqichidagi eng oxirgi bitim. Buyurtma YARATILMAYDI.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9]{1,20}$/)
  deal_id?: string;
}

export class CrmDistrictSuggestionsQueryDto {
  @ApiPropertyOptional({
    example: 'lead.cf.583921',
    description: 'Tuman maydoni havolasi. Berilmasa — `field_map.district`.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  field_ref?: string;
}

export class CrmDealEventsQueryDto {
  @ApiPropertyOptional({
    enum: ['skipped', 'created', 'ignored', 'pending', 'all'],
    description:
      "Sukut `skipped` — «Buyurtma bo'lmagan bitimlar». `ignored` — boshqa bosqich/voronka, dublikat.",
  })
  @IsOptional()
  @IsIn(['skipped', 'created', 'ignored', 'pending', 'all'])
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

/** Swagger misollari — javob shakllari (frontend uchun). */
export const CRM_CONNECT_TEST_EXAMPLE = {
  statusCode: 200,
  message: 'success',
  data: {
    ok: true,
    provider: 'amocrm',
    account_name: 'Mebel savdo',
    base_url: 'https://mebelsavdo.amocrm.ru',
    pipelines: [
      {
        id: '7482913',
        name: 'Onlayn savdo',
        stages: [
          { id: '61234501', name: 'Yangi', sort: 10 },
          { id: '61234502', name: 'Yetkazishga tayyor', sort: 20 },
          { id: '142', name: 'Yetkazildi', sort: 10000 },
        ],
      },
    ],
    error: null,
  },
};

export const CRM_FIELDS_EXAMPLE = {
  statusCode: 200,
  message: 'success',
  data: {
    provider: 'amocrm',
    fields: [
      { ref: 'lead.price', name: 'Byudjet', entity: 'deal', type: 'numeric' },
      {
        ref: 'lead.cf.583921',
        name: 'Tuman',
        entity: 'deal',
        type: 'select',
        enums: [
          { id: '1001', value: 'Chilonzor' },
          { id: '1002', value: 'Qibray' },
        ],
      },
      {
        ref: 'contact.PHONE',
        name: 'Telefon',
        entity: 'contact',
        type: 'multitext',
      },
      {
        ref: 'products',
        name: 'Mahsulotlar katalogi',
        entity: 'products',
        type: 'products',
      },
    ],
    suggested_field_map: {
      customer_name: 'contact.name',
      phone: 'contact.PHONE',
      total_price: 'lead.price',
      district: 'lead.cf.583921',
      items: 'products',
    },
    field_map: {},
  },
};

export const CRM_PREVIEW_EXAMPLE = {
  statusCode: 200,
  message: 'success',
  data: {
    deal: {
      id: '20431',
      name: 'Divan',
      url: 'https://mebelsavdo.amocrm.ru/leads/detail/20431',
      pipeline_id: '7482913',
      stage_id: '61234502',
      in_create_stage: true,
    },
    order_preview: {
      customer_name: 'Dilnoza Karimova',
      phone: '+998901234567',
      extra_phone: null,
      address: 'Chilonzor 7-kvartal',
      district_value: 'Chilonzor',
      district_id: '12',
      district_name: 'Chilonzor tumani',
      total_price: 250000,
      items: [{ name: 'Divan', quantity: 1 }],
      comment: null,
    },
    missing: [],
    reason: null,
    reason_text: null,
    detail: null,
  },
};

export const CRM_DEAL_EVENTS_EXAMPLE = {
  statusCode: 200,
  message: 'success',
  data: {
    items: [
      {
        id: '88',
        deal_id: '20418',
        deal_name: 'Yusupova D.',
        deal_url: 'https://mebelsavdo.amocrm.ru/leads/detail/20418',
        status: 'skipped',
        reason: 'district_unresolved',
        reason_text: "Tuman Elchi'da moslanmagan",
        detail: "Tuman «Qibray» Elchi'da moslanmagan",
        meta: {
          district_value: 'Qibray',
          district_raw: '1002',
          field_ref: 'lead.cf.583921',
        },
        order_id: null,
        stage_id: '61234502',
        attempts: 1,
        retryable: false,
        created_at: '2026-12-06T06:47:00.000Z',
        updated_at: '2026-12-06T06:47:00.000Z',
      },
    ],
    meta: { page: 1, limit: 20, total: 1, totalPages: 1 },
  },
};
