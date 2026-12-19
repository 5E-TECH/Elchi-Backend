import {
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';

export class ReceivePostDto {
  @IsNotEmpty()
  @IsArray()
  @IsString({ each: true })
  order_ids!: string[];

  /**
   * Skaner bilan qabul (2026-11-07): faqat `order_ids` qabul qilinadi,
   * pochtadagi qolgan yo'ldagilarga tegilmaydi. Faqat `PATCH post/receive/:id`
   * (gateway `ReceivePostScanRequestDto`); berilmasa — avvalgi bulk qoida.
   */
  @IsOptional()
  @IsBoolean()
  scan?: boolean;

  /**
   * Oddiy pochta (2026-12-19): «kelmagan» deb belgilanadigan buyurtmalar.
   * Berilsa (bo'sh massiv ham) — faqat shular; berilmasa — belgilanmaganlarning
   * hammasi (avvalgi qoida).
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  not_arrived_order_ids?: string[];

  /**
   * Filialda bekor pochta qabuli (2026-12-19): kuryerga qaytariladigan
   * buyurtmalar. Berilsa — faqat shular, qolgani pochtada kutadi; berilmasa —
   * belgilanmaganlarning hammasi qaytadi (avvalgi qoida).
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  return_order_ids?: string[];
}
