import {
  ArgumentMetadata,
  BadRequestException,
  Logger,
  ValidationPipe,
} from '@nestjs/common';
import { translateValidationMessages } from '@app/common';
import { CreatePartnerMarketRequestDto } from '../dto/partner-market.swagger.dto';
import {
  CreatePartnerShipmentRequestDto,
  PartnerShipmentsStatusRequestDto,
  UpdatePartnerShipmentRequestDto,
} from '../dto/partner-shipment.swagger.dto';

/**
 * (ZDweRm02) Hamkor API (`/partner/*`) DTO'lari tarjima qilinmaydi: matn —
 * tashqi shartnoma (`docs/public/MARKETPLACE_API.md` da
 * `property … should not exist` ochiq yozilgan). Yangi `/partner/*` DTO'si shu
 * ro'yxatga qo'shiladi — spec kontroller metadata'sidan tekshiradi. Ichki
 * `/admin/partners` DTO'lari ro'yxatda YO'Q: u yerda Elchi xodimi ishlaydi.
 */
const PARTNER_API_DTOS: ReadonlySet<unknown> = new Set([
  CreatePartnerMarketRequestDto,
  CreatePartnerShipmentRequestDto,
  PartnerShipmentsStatusRequestDto,
  UpdatePartnerShipmentRequestDto,
]);

/**
 * BE-135: hamkor posilkasi 400 olsa sababi LOGDA ham bo'lsin (umumiy filtr
 * 4xx ni yozmaydi). Marketplace chek maydonlari rad etilsa posilkani ularsiz
 * qayta yuboradi — logsiz chek ma'lumoti nega yo'qolgani bilinmasdi.
 */
const SHIPMENT_DTOS: ReadonlySet<unknown> = new Set([
  CreatePartnerShipmentRequestDto,
  UpdatePartnerShipmentRequestDto,
]);
const partnerLogger = new Logger('PartnerShipmentValidation');

/** Faqat maydon nomi va qoida matni — qiymat (telefon, STIR) yozilmaydi. */
function logRejectedShipment(value: unknown, error: BadRequestException): void {
  const { message } = error.getResponse() as { message?: string | string[] };
  const reasons = Array.isArray(message)
    ? message.join('; ')
    : (message ?? error.message);
  const orderId = (value as { external_order_id?: unknown } | null)
    ?.external_order_id;
  const order =
    typeof orderId === 'string'
      ? ` external_order_id=${JSON.stringify(orderId.slice(0, 64))}`
      : '';
  partnerLogger.warn(
    `Hamkor posilkasi rad etildi (400)${order}: ${reasons.slice(0, 1000)}`,
  );
}

export function shouldTranslateValidation(
  metatype: ArgumentMetadata['metatype'],
): boolean {
  return !PARTNER_API_DTOS.has(metatype);
}

/**
 * (ZDweRm02) Global ValidationPipe — class-validator'ning inglizcha xabarlari
 * o'zbekchaga (`translateValidationMessage`). Konvert O'ZGARMAYDI: 400
 * `BadRequestException`, `message: string[]` (AllExceptionsFilter ularni `. `
 * bilan qo'shadi), `error: 'Bad Request'`. DTO'dagi maxsus xabarlar saqlanadi.
 */
export class UzValidationPipe extends ValidationPipe {
  async transform(value: unknown, metadata: ArgumentMetadata) {
    try {
      return (await super.transform(value, metadata)) as unknown;
    } catch (error) {
      if (
        error instanceof BadRequestException &&
        SHIPMENT_DTOS.has(metadata.metatype)
      ) {
        logRejectedShipment(value, error);
      }
      if (
        error instanceof BadRequestException &&
        shouldTranslateValidation(metadata.metatype)
      ) {
        const response = error.getResponse();
        if (
          typeof response === 'object' &&
          response !== null &&
          Array.isArray((response as { message?: unknown }).message)
        ) {
          throw new BadRequestException({
            ...(response as Record<string, unknown>),
            message: translateValidationMessages(
              (response as { message: unknown[] }).message,
            ),
          });
        }
      }
      throw error;
    }
  }
}
