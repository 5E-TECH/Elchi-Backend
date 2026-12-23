import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import {
  TEZKOR_CITY_ORDER_ERROR_CODES as CODES,
  TEZKOR_DISPATCH_CMD,
  matchServiceSwitch,
  rmqSend,
  serviceSwitchPublicText,
  type CityServiceLevel,
  type ServiceSwitchActiveView,
} from '@app/common';
import { cityFail } from './city-order-input';

/** Faol pauzalar keshi — dispatch'ga har buyurtmada bormaslik uchun. */
export const CITY_PAUSE_CACHE_MS = 5_000;
/** dispatch javob bermasa eski kesh shuncha vaqt ishlatiladi. */
export const CITY_PAUSE_STALE_MS = 10 * 60_000;
/** Yaratishni osiltirmaslik: qisqa taym-aut, qayta urinishsiz. */
export const CITY_PAUSE_RPC_TIMEOUT_MS = 1_500;

/**
 * Elchi Tezkor (BE-03 PR-A) — yangi buyurtma yaratishda pauza kalitlari
 * (DP-07, `dispatch_schema.service_switch`) tekshiruvi.
 *
 * `dispatch.switch.active` (RPC, 1,5 s, qayta urinishsiz) natijasi 5 s
 * keshlanadi; bir vaqtdagi so'rovlar bitta RPC'ni kutadi.
 *
 * NOSOZLIKDA OCHIQ (fail-open): dispatch javob bermasa — oxirgi ma'lum
 * ro'yxat (10 daqiqagacha, `ended_at` o'tganlari chiqarib), u ham bo'lmasa
 * buyurtma YARATILADI va ogohlantirish yoziladi. Sabab: dispatch
 * ishlamaganda ham buyurtmalar qabul qilinib, qo'lda biriktiriladi (DP-09);
 * pauza — boshqaruv vositasi, xavfsizlik to'sig'i emas.
 *
 * Javob: 409 `SERVICE_PAUSED` (`scope`, `public_text_key`) va do'konga
 * UMUMIY matn; `reason_internal` order-service'ga umuman kelmaydi.
 */
@Injectable()
export class CityPauseGuard {
  private readonly logger = new Logger(CityPauseGuard.name);
  private cache: { at: number; items: ServiceSwitchActiveView[] } | null = null;
  private inflight: Promise<ServiceSwitchActiveView[]> | null = null;
  now = () => Date.now();

  constructor(@Inject('DISPATCH') private readonly dispatch: ClientProxy) {}

  async assertNotPaused(order: {
    service_level: CityServiceLevel;
    district_ids?: ReadonlyArray<string | null | undefined>;
  }): Promise<void> {
    const now = this.now();
    const active = (await this.activeSwitches()).filter(
      (item) => !item.ended_at || Date.parse(item.ended_at) > now,
    );
    const match = matchServiceSwitch(active, order);
    if (match) {
      cityFail(409, serviceSwitchPublicText(match.public_text_key), {
        code: CODES.SERVICE_PAUSED,
        scope: match.scope,
        public_text_key: match.public_text_key,
      });
    }
  }

  private async activeSwitches(): Promise<ServiceSwitchActiveView[]> {
    const now = this.now();
    if (this.cache && now - this.cache.at < CITY_PAUSE_CACHE_MS) {
      return this.cache.items;
    }
    if (!this.inflight) {
      this.inflight = this.fetch().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async fetch(): Promise<ServiceSwitchActiveView[]> {
    try {
      const res = await rmqSend<{ data?: { items?: unknown } }>(
        this.dispatch,
        { cmd: TEZKOR_DISPATCH_CMD.switchActive },
        {},
        {
          timeoutMs: CITY_PAUSE_RPC_TIMEOUT_MS,
          retries: 0,
          attachRequestId: false,
        },
      );
      const items = Array.isArray(res?.data?.items)
        ? (res.data.items as ServiceSwitchActiveView[])
        : [];
      this.cache = { at: this.now(), items };
      return items;
    } catch (error) {
      const stale =
        this.cache && this.now() - this.cache.at < CITY_PAUSE_STALE_MS
          ? this.cache.items
          : [];
      this.logger.warn(
        `Pauza kalitlari olinmadi (${
          (error as Error)?.message ?? String(error)
        }) — ${stale.length ? 'eski ro‘yxat' : 'pauza yo‘q deb'} davom etiladi (fail-open)`,
      );
      return stale;
    }
  }
}
