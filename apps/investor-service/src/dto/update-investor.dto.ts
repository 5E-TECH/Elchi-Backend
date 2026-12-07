import { Status } from '@app/common';
import {
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsPhoneNumber,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class UpdateInvestorDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsPhoneNumber('UZ')
  phone_number?: string;

  @IsOptional()
  @IsEnum(Status)
  status?: Status;

  @IsOptional()
  @IsString()
  description?: string;

  /** «Ulush (%)» — 0..100, ko'pi bilan 2 kasr. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  share_percent?: number | null;

  /**
   * vpKijXce: investor login (users.id) bilan bog'lash. `null` — bog'lanishni
   * uzish. Servis musbat butun son va takrorlanmasligini tekshiradi.
   */
  @IsOptional()
  @IsString()
  user_id?: string | null;

  /** Foyda asosi: 'net' — sof foydadan, 'gross' — daromaddan. */
  @IsOptional()
  @IsIn(['net', 'gross', 'fixed'])
  profit_basis?: 'net' | 'gross' | 'fixed';

  /** Ulush/asos o'zgarishi qaysi kundan (`YYYY-MM-DD`; bo'sh — bugun). */
  @IsOptional()
  @IsString()
  share_effective_from?: string;

  /** «Investorlik sanasi»ni tuzatish — birinchi shart boshi (`YYYY-MM-DD`). */
  @IsOptional()
  @IsString()
  share_started_at?: string;

  /** «Belgilangan oylik to'lov»: oyiga summa (so'm) — `monthly_percent` bilan bittasi. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  monthly_amount?: number | null;

  /** «Belgilangan oylik to'lov»: oyiga kiritilgan kapitalning foizi. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  monthly_percent?: number | null;

  /** Kelishuv tugash kuni (`YYYY-MM-DD`, inklyuziv); `null` — muddatsiz. */
  @IsOptional()
  @IsString()
  share_ends_at?: string | null;
}
