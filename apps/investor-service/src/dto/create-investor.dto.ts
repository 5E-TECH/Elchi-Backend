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

export class CreateInvestorDto {
  @IsString()
  name!: string;

  @IsPhoneNumber('UZ')
  phone_number!: string;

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
  share_percent?: number;

  @IsOptional()
  @IsString()
  user_id?: string;

  /** Foyda asosi: 'net' — sof foydadan (sukut), 'gross' — daromaddan. */
  @IsOptional()
  @IsIn(['net', 'gross', 'fixed'])
  profit_basis?: 'net' | 'gross' | 'fixed';

  /** «Investorlik sanasi» — ulush shu kundan hisoblanadi (`YYYY-MM-DD`; bo'sh — bugun). */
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
