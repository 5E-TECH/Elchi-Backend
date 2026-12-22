import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** `TEZKOR_ENABLED` qiymati (Joi boolean yoki xom satr) — `true` mi. */
export function isTezkorEnabled(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return false;
  return ['true', '1', 'yes'].includes(raw.trim().toLowerCase());
}

/**
 * Elchi Tezkor bayrog'i (BE-01, TZ 4.12): `TEZKOR_ENABLED=false` (sukut) —
 * BARCHA `/tezkor/*` marshrutlari 404, xuddi marshrut umuman yo'qdek (Nest'ning
 * o'z «Cannot GET …» matni bilan). Orqaga qaytish — bayroqni o'chirish
 * (faqat api-gateway qayta yaratiladi). Global `JwtAuthGuard` undan OLDIN
 * ishlaydi: tokensiz so'rov baribir 401.
 */
@Injectable()
export class TezkorEnabledGuard implements CanActivate {
  constructor(@Optional() private readonly config?: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    if (isTezkorEnabled(this.config?.get<unknown>('TEZKOR_ENABLED'))) {
      return true;
    }
    const request = context
      .switchToHttp()
      .getRequest<{ method?: string; originalUrl?: string; url?: string }>();
    const path = String(request?.originalUrl ?? request?.url ?? '').split(
      '?',
    )[0];
    throw new NotFoundException(
      `Cannot ${String(request?.method ?? 'GET')} ${path}`,
    );
  }
}
