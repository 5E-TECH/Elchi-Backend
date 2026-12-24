import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import {
  ExpenseProofCondition,
  Status,
  Where_deliver,
  IsPasswordPolicy,
  Roles,
} from '@app/common';

export class UpdateMarketDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  phone_number?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  @IsPasswordPolicy(Roles.MARKET)
  password?: string;

  @IsOptional()
  @IsEnum(Status)
  status?: Status;

  @IsOptional()
  @IsNumber()
  @Min(0)
  tariff_home?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  tariff_center?: number;

  @IsOptional()
  @IsEnum(Where_deliver)
  default_tariff?: Where_deliver;

  @IsOptional()
  @IsBoolean()
  add_order?: boolean;

  @IsOptional()
  @IsBoolean()
  cancelled_handover_qr_required?: boolean;

  @IsOptional()
  @IsArray()
  @IsEnum(ExpenseProofCondition, { each: true })
  expense_proof_conditions?: ExpenseProofCondition[];

  /** w2bDrE3i: faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  extra_cost_enabled?: boolean;

  /** w2bDrE3i: faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  extra_cost_requires_approval?: boolean;

  /** Qo'shimcha xarajatni Pochta qoplaydi: faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  extra_cost_paid_by_post?: boolean;

  /** Market kassasi qarzga ishlaydimi: faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  cashbox_debt_enabled?: boolean;

  /** (2026-12-11) «Tasdiqlangan summa» ko'rinadimi: faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  sale_confirm_enabled?: boolean;

  /** (ysBqD9Nx) guruh kartasida mijoz PII: market o'zi (gateway — o'z id'si) yoki admin. */
  @IsOptional()
  @IsBoolean()
  tg_group_show_customer_pii?: boolean;

  /** VRyloH62: market o'zi (gateway — faqat o'z id'si) yoki admin. */
  @IsOptional()
  @IsBoolean()
  require_operator_phone?: boolean;

  /** hY7uacJu: «Ombordan buyurtma yaratish» — faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  can_order_from_warehouse?: boolean;

  /** KmWO9gTA: «Vazn va hajm bo'yicha narx» — faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  weight_volume_pricing?: boolean;

  /** VRyloH62: `+998XXXXXXXXX` ga keltiriladi; null/'' — o'chirish. */
  @IsOptional()
  @IsString()
  default_operator_phone?: string | null;

  /** (2026-11-12) «Qo'shimcha raqam» — chekda «Muammo bo'lsa»: faqat admin/superadmin. */
  @IsOptional()
  @IsBoolean()
  problem_phone_enabled?: boolean;

  /** `+998XXXXXXXXX` ga keltiriladi; null/'' — o'chirish (yoqiq bo'lsa — 400). */
  @IsOptional()
  @IsString()
  problem_phone?: string | null;
}
