import {
  IsBoolean,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
} from 'class-validator';

export class UpdateDistrictDto {
  @IsNotEmpty()
  @IsNumberString()
  assigned_region!: string;

  /**
   * Tuman saqlangach HQ NEW pochtalaridagi shu tuman ochiq buyurtmalari
   * yangi xizmat viloyati pochtasiga ko'chiriladi (`rehomeOpenDistrictOrders`);
   * buyurtma viloyati o'zgarmaydi. Berilmasa — xizmat viloyati o'zgarganda
   * ko'chiriladi (prod 2026-12-06); `false` — ko'chirilmaydi; `true` —
   * viloyat o'zgarmasa ham.
   */
  @IsOptional()
  @IsBoolean()
  rehome_open_orders?: boolean;
}
